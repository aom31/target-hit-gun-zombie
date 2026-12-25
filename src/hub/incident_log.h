#pragma once

// Problems worth looking back at (a sensor going bad, a mannequin dropping, the hub
// restarting), kept in the cloud at /admin/incidents for a developer who is not at the
// range. The hub only remembers where the ring stands and what it already reported, in
// /diag.json, so a restart neither overwrites the newest entries nor repeats them.
//
// App task only.

#include <Arduino.h>
#include <ArduinoJson.h>

#include <array>

#include "cloud_link.h"
#include "sensor_health.h"
#include "system_config.h"

namespace tr::hub {

class IncidentLog {
 public:
  static constexpr uint32_t kSlots = 200;  // i000..i199, then the oldest is overwritten

  void load();
  // Writes to flash at most once a minute, and only after a change.
  void tick(uint32_t nowMs);

  // Fills in the time and queues the entry for upload. epochMs 0 = no clock: the
  // database's own time is used.
  void add(CloudLink& cloud, JsonDocument& entry, uint64_t epochMs);

  // The last state reported for a zone (survives a restart).
  diag::ZoneState reported(uint8_t node, uint8_t zone) const { return reported_[nodeIdToLane(node)][zone]; }
  void setReported(uint8_t node, uint8_t zone, diag::ZoneState s);

 private:
  void save();

  uint32_t seq_ = 0;
  std::array<std::array<diag::ZoneState, kZoneCount>, kLaneCount> reported_{};
  bool dirty_ = false;
  uint32_t savedAtMs_ = 0;
};

}  // namespace tr::hub
