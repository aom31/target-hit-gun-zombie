#pragma once

// Tells which piezo is in trouble, from the shots people fire anyway.
//
// A dead piezo reads the same as a quiet healthy one, so no single reading proves
// anything. The evidence used instead:
//   - every hit carries the peaks of all five channels, and a strike rings through the
//     whole mannequin: a channel that never feels its neighbours' strikes is suspect;
//   - a target that times out again and again while other zones are being hit;
//   - strikes felt but below the threshold (counted by the node, HitArbiter);
//   - hits while no game is on, and hits repeating at the lockout rate.
// These are likelihoods: `sure` is set only when the evidence leaves little doubt.
//
// Pure logic, no Arduino dependency; time is passed in.

#include <array>
#include <cstdint>

#include "system_config.h"

namespace tr::diag {

enum class ZoneState : uint8_t {
  Unknown,  // not enough shots yet
  Ok,
  Weak,     // felt, but mostly below the threshold
  Silent,   // feels nothing: piezo or wire dead, or nobody can hit it
  Noisy,    // hits nobody fired, or noise close to the threshold
  Stuck,    // triggers non-stop or sits at the top of the range: blocks the whole mannequin
  Off,      // switched off by the admin
};
const char* toString(ZoneState s);
bool parseZoneState(const char* s, ZoneState& out);
inline bool isBad(ZoneState s) {
  return s == ZoneState::Weak || s == ZoneState::Silent || s == ZoneState::Noisy || s == ZoneState::Stuck;
}

// First guesses, to be adjusted with what the range reports.
struct HealthLimits {
  static constexpr uint16_t kSilentShots = 30;    // strikes elsewhere that this channel never felt
  static constexpr uint8_t kAliveNoiseFactor = 6; // "felt" = this many times its noise,
  static constexpr uint16_t kAliveFloor = 15;     // and at least this
  static constexpr uint16_t kMissStreak = 8;      // targets missed in a row while others are hit
  static constexpr uint16_t kWeakMin = 5;
  static constexpr uint16_t kHistory = 40;        // hits + weak strikes remembered (then halved)
  static constexpr uint16_t kOkHits = 3;
  static constexpr uint16_t kIdleHits = 5;        // hits in a minute with no game on
  static constexpr uint32_t kIdleWindowMs = 60000;
  static constexpr uint16_t kStuckHits = 20;      // in 10 s with no game on: nobody shoots like that
  static constexpr uint32_t kStuckWindowMs = 10000;
  static constexpr uint16_t kBaselineMax = 3800;  // resting near the top of the 12-bit range
  static constexpr uint8_t kSustainedBeats = 20;  // ~10 s of heartbeats
  static constexpr uint32_t kHoldMs = 10UL * 60000;  // noisy/stuck stay shown this long
};

enum class ShotSource : uint8_t { Game, Idle, Tuning };

struct Beat {
  std::array<uint16_t, kZoneCount> baseline{};
  std::array<uint16_t, kZoneCount> noise{};
  std::array<uint16_t, kZoneCount> threshold{};  // the configured ones, not the muted ones
  std::array<uint16_t, kZoneCount> weakCount{};
  uint8_t enabled = kAllZonesMask;
  bool hasWeak = false;  // the node's firmware counts weak strikes
};

struct ZoneHealth {
  ZoneState state = ZoneState::Unknown;
  bool sure = false;
  uint16_t hits = 0;        // recent real hits
  uint16_t weak = 0;        // recent weak strikes
  uint16_t unfelt = 0;      // strikes elsewhere since this channel last felt anything
  uint16_t missStreak = 0;  // targets missed since its last hit
  uint16_t idleHits = 0;    // hits with no game on, in the last window
};

class SensorHealth {
 public:
  void onShot(uint8_t node, uint8_t zone, const std::array<uint16_t, kZoneCount>& peaks, ShotSource source,
              uint32_t nowMs);
  void onMiss(uint8_t node, uint8_t zone);
  void onBeat(uint8_t node, const Beat& beat, uint32_t nowMs);
  // Settings or calibration changed: the old evidence no longer applies.
  void reset(uint8_t node);

  const ZoneHealth& zone(uint8_t node, uint8_t z) const { return nodes_[index(node)].zones[z].pub; }

 private:
  struct Zone {
    ZoneHealth pub;
    uint16_t othersSinceHit = 0;
    uint32_t idleStartMs = 0;
    uint32_t stuckStartMs = 0;
    uint16_t stuckHits = 0;
    bool noisyHeld = false, stuckHeld = false;
    uint32_t noisyAtMs = 0, stuckAtMs = 0;
    uint8_t loudBeats = 0, railBeats = 0;
    uint16_t lastWeakCount = 0;
  };
  struct Node {
    std::array<Zone, kZoneCount> zones;
    Beat beat;
    bool beatSeen = false;
    bool weakSeen = false;  // lastWeakCount is valid
  };

  static uint8_t index(uint8_t node) { return isMannequinNodeId(node) ? nodeIdToLane(node) : 0; }
  static void remember(Zone& z, uint16_t hits, uint16_t weak);
  void evaluate(Node& n, uint32_t nowMs);

  std::array<Node, kLaneCount> nodes_;
};

}  // namespace tr::diag
