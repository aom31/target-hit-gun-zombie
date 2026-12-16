#pragma once

// Why mannequins lose the hub: a short history the admin page shows, so staff can
// tell a customer what went wrong and what to change.
//
// Each time a mannequin goes offline the hub keeps what it knew just before (signal
// both ways, the channel and how crowded it is, whether a game was on). When the
// mannequin comes back, its uptime and Hello tell whether it restarted and why (power
// lost, power dipped, crashed). Hub-side radio events (the hub moved channel with the
// shop router, lost or rejoined the router, booted) go in the same timeline, since they
// drop every mannequin at once. cause() turns an incident into one likely reason; the
// page words it and says what to do.
//
// RAM only: a hub restart starts a new history (its boot is the first entry).
// No Arduino dependency, so the native tests build it.

#include <array>
#include <cstddef>
#include <cstdint>

#include "node_registry.h"

namespace tr::hub {

enum class DropCause : uint8_t {
  Ongoing,      // still offline: no power, or out of reach
  PowerOff,     // it restarted from power-on: unplugged, switched off, loose connector
  Brownout,     // it restarted because its supply dipped
  Crash,        // it restarted after a crash or a hang (watchdog)
  Restarted,    // it restarted on purpose (update, restart command)
  HubRadio,     // the hub moved channel or rejoined the shop router at the same time
  WeakSignal,   // the signal was weak just before
  Crowded,      // good signal, but the channel is shared with many other networks
  Brief,        // good signal, quiet channel: a short blockage or interference
};

const char* toString(DropCause c);

enum class HubEventKind : uint8_t {
  Boot,          // the hub started (a = its reset reason, ESP-IDF numbering)
  Channel,       // the hub's radio moved channel (a = from, b = to)
  RouterLost,    // the hub lost the shop Wi-Fi (a = 802.11 reason code)
  RouterJoined,  // the hub (re)joined the shop Wi-Fi (a = channel)
};

const char* toString(HubEventKind k);

struct LinkEntry {
  bool hubEvent = false;  // false: a mannequin's incident
  uint32_t atMs = 0;      // hub time: the mannequin's last frame, or the hub event
  // Incident
  uint8_t node = 0;
  uint32_t backMs = 0;     // first heartbeat again, 0 = still offline
  int8_t rssi = 0;         // hub hears node, smoothed, just before
  int8_t rssiMin = 0;      // worst reading in the last minute or so
  int8_t nodeRssi = 0;     // node hears hub (the node's own report), just before
  uint8_t channel = 0;     // hub channel at the time
  uint8_t crowd = 0;       // other networks on or next to that channel (boot scan)
  bool game = false;       // a game was on
  bool rebooted = false;
  uint8_t resetReason = 0; // the node's, ESP-IDF numbering; 0 = not known (yet)
  bool hubRadio = false;   // a hub radio event within kNearMs
  // Hub event
  HubEventKind kind = HubEventKind::Boot;
  int16_t a = 0, b = 0;
};

class LinkLog {
 public:
  static constexpr size_t kKeep = 40;
  // A hub radio event this close to a mannequin's silence explains it.
  static constexpr uint32_t kNearMs = 15000;
  // Thresholds behind cause(), shared with the page's wording.
  static constexpr int8_t kWeakDbm = -80;      // any single reading this low
  static constexpr int8_t kWeakAvgDbm = -75;   // or the smoothed one this low
  static constexpr uint8_t kCrowded = 4;

  // The hub saw `node` go silent (registry state is from before the drop).
  void onDrop(uint8_t node, const NodeStatus& n, uint32_t nowMs, bool game, uint8_t channel, uint8_t crowd);
  // Every heartbeat: closes the node's open incident, telling a restart from uptime.
  void onBeat(uint8_t node, uint32_t nowMs, uint32_t uptimeS, int8_t nodeRssi);
  // A Hello: the node booted. `wasOnline`: the hub had not noticed it go away (a fast
  // restart). `known`: the hub had heard it before (not the hub's own first contact).
  void onHello(uint8_t node, uint8_t resetReason, uint32_t nowMs, bool wasOnline, bool known);
  void onHubEvent(HubEventKind kind, uint32_t nowMs, int16_t a = 0, int16_t b = 0);

  static DropCause cause(const LinkEntry& e);

  // Oldest first.
  size_t size() const { return count_; }
  const LinkEntry& at(size_t i) const { return entries_[(head_ + kKeep - count_ + i) % kKeep]; }
  uint32_t revision() const { return rev_; }

 private:
  LinkEntry& push();
  LinkEntry* openIncident(uint8_t node);
  LinkEntry* lastIncident(uint8_t node);

  std::array<LinkEntry, kKeep> entries_{};
  size_t head_ = 0;  // next slot to write
  size_t count_ = 0;
  uint32_t rev_ = 0;
  uint32_t lastHubRadioMs_ = 0;
  bool anyHubRadio_ = false;
  std::array<int8_t, kLaneCount + 1> nodeRssi_{};  // by node id, the node's last report
};

}  // namespace tr::hub
