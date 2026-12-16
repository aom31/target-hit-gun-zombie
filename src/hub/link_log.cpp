#include "link_log.h"

namespace tr::hub {

namespace {

// esp_reset_reason_t values (ESP-IDF 5), spelled out so this file needs no ESP-IDF.
enum : uint8_t {
  kRstUnknown = 0,
  kRstPowerOn = 1,
  kRstExt = 2,
  kRstSw = 3,
  kRstPanic = 4,
  kRstIntWdt = 5,
  kRstTaskWdt = 6,
  kRstWdt = 7,
  kRstBrownout = 9,
  kRstUsb = 11,
  kRstJtag = 12,
  kRstPwrGlitch = 14,
  kRstCpuLockup = 15,
};

// A node up for less time than it was silent restarted while it was away. The slack
// covers heartbeat timing and the uptime's whole seconds.
constexpr uint32_t kRebootSlackMs = 2000;
// A Hello this soon after a node came back belongs to that incident (it may arrive
// after the first heartbeat).
constexpr uint32_t kHelloAfterBackMs = 15000;

bool near(uint32_t a, uint32_t b, uint32_t window) {
  const uint32_t d = a > b ? a - b : b - a;
  return d <= window;
}

}  // namespace

const char* toString(DropCause c) {
  switch (c) {
    case DropCause::Ongoing: return "ongoing";
    case DropCause::PowerOff: return "power_off";
    case DropCause::Brownout: return "brownout";
    case DropCause::Crash: return "crash";
    case DropCause::Restarted: return "restarted";
    case DropCause::HubRadio: return "hub_radio";
    case DropCause::WeakSignal: return "weak_signal";
    case DropCause::Crowded: return "crowded";
    case DropCause::Brief: return "brief";
  }
  return "brief";
}

const char* toString(HubEventKind k) {
  switch (k) {
    case HubEventKind::Boot: return "boot";
    case HubEventKind::Channel: return "channel";
    case HubEventKind::RouterLost: return "router_lost";
    case HubEventKind::RouterJoined: return "router_joined";
  }
  return "boot";
}

LinkEntry& LinkLog::push() {
  LinkEntry& e = entries_[head_];
  e = LinkEntry{};
  head_ = (head_ + 1) % kKeep;
  if (count_ < kKeep) ++count_;
  ++rev_;
  return e;
}

LinkEntry* LinkLog::openIncident(uint8_t node) {
  LinkEntry* e = lastIncident(node);
  return e != nullptr && e->backMs == 0 ? e : nullptr;
}

LinkEntry* LinkLog::lastIncident(uint8_t node) {
  for (size_t i = count_; i-- > 0;) {
    LinkEntry& e = entries_[(head_ + kKeep - count_ + i) % kKeep];
    if (!e.hubEvent && e.node == node) return &e;
  }
  return nullptr;
}

void LinkLog::onDrop(uint8_t node, const NodeStatus& n, uint32_t nowMs, bool game, uint8_t channel, uint8_t crowd) {
  (void)nowMs;
  LinkEntry& e = push();
  e.node = node;
  e.atMs = n.lastSeenMs;
  e.rssi = n.rssi;
  e.rssiMin = NodeRegistry::recentRssiMin(n);
  e.nodeRssi = node <= kLaneCount ? nodeRssi_[node] : 0;
  e.channel = channel;
  e.crowd = crowd;
  e.game = game;
  e.hubRadio = anyHubRadio_ && near(e.atMs, lastHubRadioMs_, kNearMs);
}

void LinkLog::onBeat(uint8_t node, uint32_t nowMs, uint32_t uptimeS, int8_t nodeRssi) {
  if (node <= kLaneCount && nodeRssi != 0) nodeRssi_[node] = nodeRssi;
  LinkEntry* e = openIncident(node);
  if (e == nullptr) return;
  e->backMs = nowMs;
  if (uptimeS * 1000ULL + kRebootSlackMs < static_cast<uint64_t>(nowMs - e->atMs)) e->rebooted = true;
  ++rev_;
}

void LinkLog::onHello(uint8_t node, uint8_t resetReason, uint32_t nowMs, bool wasOnline, bool known) {
  if (!known) return;  // the hub's first contact with it since the hub started
  LinkEntry* e = lastIncident(node);
  if (e != nullptr && (e->backMs == 0 || nowMs - e->backMs <= kHelloAfterBackMs)) {
    e->rebooted = true;
    e->resetReason = resetReason;
    if (e->backMs == 0) e->backMs = nowMs;
    ++rev_;
    return;
  }
  if (!wasOnline) return;
  // Restarted faster than the hub's timeout: it never showed as offline.
  LinkEntry& f = push();
  f.node = node;
  f.atMs = nowMs;
  f.backMs = nowMs;
  f.nodeRssi = node <= kLaneCount ? nodeRssi_[node] : 0;
  f.rebooted = true;
  f.resetReason = resetReason;
}

void LinkLog::onHubEvent(HubEventKind kind, uint32_t nowMs, int16_t a, int16_t b) {
  LinkEntry& e = push();
  e.hubEvent = true;
  e.atMs = nowMs;
  e.kind = kind;
  e.a = a;
  e.b = b;
  if (kind == HubEventKind::Boot) return;
  anyHubRadio_ = true;
  lastHubRadioMs_ = nowMs;
  // Mannequins that went silent shortly before this were taken down by it.
  for (size_t i = 0; i < count_; ++i) {
    LinkEntry& x = entries_[(head_ + kKeep - count_ + i) % kKeep];
    if (!x.hubEvent && near(x.atMs, nowMs, kNearMs)) x.hubRadio = true;
  }
}

DropCause LinkLog::cause(const LinkEntry& e) {
  if (e.rebooted) {
    switch (e.resetReason) {
      case kRstBrownout:
      case kRstPwrGlitch: return DropCause::Brownout;
      case kRstPanic:
      case kRstIntWdt:
      case kRstTaskWdt:
      case kRstWdt:
      case kRstCpuLockup: return DropCause::Crash;
      case kRstSw:
      case kRstUsb:
      case kRstJtag: return DropCause::Restarted;
      case kRstUnknown:
      case kRstPowerOn:
      case kRstExt:
      default: return DropCause::PowerOff;
    }
  }
  if (e.backMs == 0) return DropCause::Ongoing;
  if (e.hubRadio) return DropCause::HubRadio;
  const bool weak = (e.rssiMin != 0 && e.rssiMin <= kWeakDbm) || (e.rssi != 0 && e.rssi <= kWeakAvgDbm) ||
                    (e.nodeRssi != 0 && e.nodeRssi <= kWeakDbm);
  if (weak) return DropCause::WeakSignal;
  if (e.crowd >= kCrowded) return DropCause::Crowded;
  return DropCause::Brief;
}

}  // namespace tr::hub
