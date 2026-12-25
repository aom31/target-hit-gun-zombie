#include "sensor_health.h"

#include <algorithm>
#include <cstring>

namespace tr::diag {

using L = HealthLimits;

namespace {

constexpr ZoneState kAllStates[] = {ZoneState::Unknown, ZoneState::Ok,    ZoneState::Weak, ZoneState::Silent,
                                    ZoneState::Noisy,   ZoneState::Stuck, ZoneState::Off};

void bump(uint16_t& v) {
  if (v < UINT16_MAX) ++v;
}

}  // namespace

const char* toString(ZoneState s) {
  switch (s) {
    case ZoneState::Unknown: return "unknown";
    case ZoneState::Ok: return "ok";
    case ZoneState::Weak: return "weak";
    case ZoneState::Silent: return "silent";
    case ZoneState::Noisy: return "noisy";
    case ZoneState::Stuck: return "stuck";
    case ZoneState::Off: return "off";
  }
  return "unknown";
}

bool parseZoneState(const char* s, ZoneState& out) {
  if (s == nullptr) return false;
  for (ZoneState z : kAllStates) {
    if (std::strcmp(s, toString(z)) == 0) {
      out = z;
      return true;
    }
  }
  return false;
}

void SensorHealth::remember(Zone& z, uint16_t hits, uint16_t weak) {
  z.pub.hits = static_cast<uint16_t>(z.pub.hits + hits);
  z.pub.weak = static_cast<uint16_t>(z.pub.weak + std::min<uint16_t>(weak, L::kHistory));
  // Halving forgets old evidence, so a repaired sensor recovers by being used.
  while (z.pub.hits + z.pub.weak > L::kHistory) {
    z.pub.hits /= 2;
    z.pub.weak /= 2;
  }
}

void SensorHealth::onShot(uint8_t node, uint8_t zone, const std::array<uint16_t, kZoneCount>& peaks,
                          ShotSource source, uint32_t nowMs) {
  if (!isMannequinNodeId(node) || zone >= kZoneCount) return;
  Node& n = nodes_[index(node)];
  // Tuning triggers just above the noise: only a strike that would have scored is evidence.
  if (source == ShotSource::Tuning && (!n.beatSeen || peaks[zone] < n.beat.threshold[zone])) return;

  for (uint8_t ch = 0; ch < kZoneCount; ++ch) {
    Zone& z = n.zones[ch];
    if (ch == zone) {
      z.pub.unfelt = 0;
      z.pub.missStreak = 0;
      z.othersSinceHit = 0;
      continue;
    }
    bump(z.othersSinceHit);
    const uint32_t alive = std::max<uint32_t>(static_cast<uint32_t>(n.beat.noise[ch]) * L::kAliveNoiseFactor, L::kAliveFloor);
    if (peaks[ch] >= alive) {
      z.pub.unfelt = 0;
    } else {
      bump(z.pub.unfelt);
    }
  }

  Zone& hit = n.zones[zone];
  if (source == ShotSource::Idle) {
    if (hit.pub.idleHits == 0 || nowMs - hit.idleStartMs > L::kIdleWindowMs) {
      hit.idleStartMs = nowMs;
      hit.pub.idleHits = 0;
    }
    bump(hit.pub.idleHits);
    if (hit.pub.idleHits >= L::kIdleHits) {
      hit.noisyHeld = true;
      hit.noisyAtMs = nowMs;
    }
    if (hit.stuckHits == 0 || nowMs - hit.stuckStartMs > L::kStuckWindowMs) {
      hit.stuckStartMs = nowMs;
      hit.stuckHits = 0;
    }
    bump(hit.stuckHits);
    if (hit.stuckHits >= L::kStuckHits) {
      hit.stuckHeld = true;
      hit.stuckAtMs = nowMs;
    }
  } else {
    remember(hit, 1, 0);
  }
  evaluate(n, nowMs);
}

void SensorHealth::onMiss(uint8_t node, uint8_t zone) {
  if (!isMannequinNodeId(node) || zone >= kZoneCount) return;
  bump(nodes_[index(node)].zones[zone].pub.missStreak);  // judged with the next heartbeat
}

void SensorHealth::onBeat(uint8_t node, const Beat& beat, uint32_t nowMs) {
  if (!isMannequinNodeId(node)) return;
  Node& n = nodes_[index(node)];
  for (uint8_t ch = 0; ch < kZoneCount; ++ch) {
    Zone& z = n.zones[ch];
    if (beat.hasWeak) {
      // The node counts since it started; the first value seen may be old news.
      const uint16_t now = beat.weakCount[ch];
      const uint16_t added = !n.weakSeen ? 0 : now >= z.lastWeakCount ? static_cast<uint16_t>(now - z.lastWeakCount) : now;
      z.lastWeakCount = now;
      if (added > 0) {
        z.pub.unfelt = 0;  // it felt something
        remember(z, 0, added);
      }
    }
    const bool loud = beat.noise[ch] > beat.threshold[ch] / 4;
    const bool rail = beat.baseline[ch] >= L::kBaselineMax;
    z.loudBeats = loud ? static_cast<uint8_t>(std::min<int>(z.loudBeats + 1, L::kSustainedBeats)) : 0;
    z.railBeats = rail ? static_cast<uint8_t>(std::min<int>(z.railBeats + 1, L::kSustainedBeats)) : 0;
  }
  n.weakSeen = beat.hasWeak;
  n.beat = beat;
  n.beatSeen = true;
  evaluate(n, nowMs);
}

void SensorHealth::reset(uint8_t node) {
  if (!isMannequinNodeId(node)) return;
  Node& n = nodes_[index(node)];
  for (Zone& z : n.zones) {
    const uint16_t weakCount = z.lastWeakCount;
    z = Zone{};
    z.lastWeakCount = weakCount;
  }
}

void SensorHealth::evaluate(Node& n, uint32_t nowMs) {
  for (uint8_t ch = 0; ch < kZoneCount; ++ch) {
    Zone& z = n.zones[ch];
    ZoneHealth& p = z.pub;
    if (z.noisyHeld && nowMs - z.noisyAtMs > L::kHoldMs) z.noisyHeld = false;
    if (z.stuckHeld && nowMs - z.stuckAtMs > L::kHoldMs) z.stuckHeld = false;
    if (p.idleHits > 0 && nowMs - z.idleStartMs > L::kIdleWindowMs && !z.noisyHeld) p.idleHits = 0;

    const bool rail = z.railBeats >= L::kSustainedBeats;
    const bool loud = z.loudBeats >= L::kSustainedBeats;
    const bool unfelt = p.unfelt >= L::kSilentShots;
    const bool missed = p.missStreak >= L::kMissStreak && z.othersSinceHit >= L::kMissStreak;
    const bool wasWeak = p.state == ZoneState::Weak;
    // Easier to stay weak than to become it, so the state does not flicker.
    const bool weak = wasWeak ? p.weak >= 3 && p.weak * 2 > p.hits : p.weak >= L::kWeakMin && p.weak > p.hits;

    if (n.beatSeen && (n.beat.enabled & (1u << ch)) == 0) {
      p.state = ZoneState::Off;
      p.sure = true;
    } else if (rail || z.stuckHeld) {
      p.state = ZoneState::Stuck;
      p.sure = true;
    } else if (loud || z.noisyHeld) {
      p.state = ZoneState::Noisy;
      p.sure = loud;
    } else if (weak) {
      // Before Silent: a sensor that feels weak strikes is not dead.
      p.state = ZoneState::Weak;
      p.sure = p.weak >= 2 * L::kWeakMin;
    } else if (unfelt || missed) {
      p.state = ZoneState::Silent;
      p.sure = unfelt && missed;
    } else {
      p.state = p.hits >= L::kOkHits ? ZoneState::Ok : ZoneState::Unknown;
      p.sure = p.state == ZoneState::Ok;
    }
  }
}

}  // namespace tr::diag
