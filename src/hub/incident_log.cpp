#include "incident_log.h"

#include "storage.h"

namespace tr::hub {

namespace {
constexpr const char* kPath = "/diag.json";
constexpr const char* kTempPath = "/diag.tmp";
constexpr uint32_t kSaveEveryMs = 60000;
// Entries added after the last save are not in the saved number: skip past them.
constexpr uint32_t kSeqSkip = 5;
}  // namespace

void IncidentLog::load() {
  File f = storage::data().open(kPath, "r");
  if (!f) return;
  JsonDocument doc;
  const DeserializationError err = deserializeJson(doc, f);
  f.close();
  if (err) return;
  seq_ = (doc["seq"] | 0UL) + kSeqSkip;
  for (uint8_t l = 0; l < kLaneCount; ++l) {
    for (uint8_t z = 0; z < kZoneCount; ++z) {
      diag::ZoneState s;
      if (diag::parseZoneState(doc["zones"][l][z].as<const char*>(), s)) reported_[l][z] = s;
    }
  }
}

void IncidentLog::save() {
  JsonDocument doc;
  doc["seq"] = seq_;
  for (uint8_t l = 0; l < kLaneCount; ++l) {
    for (uint8_t z = 0; z < kZoneCount; ++z) doc["zones"][l][z] = diag::toString(reported_[l][z]);
  }
  File f = storage::data().open(kTempPath, "w");
  if (!f) return;
  const bool ok = serializeJson(doc, f) > 0;
  f.close();
  if (ok) storage::replaceFile(kTempPath, kPath);
}

void IncidentLog::tick(uint32_t nowMs) {
  if (!dirty_ || nowMs - savedAtMs_ < kSaveEveryMs) return;
  savedAtMs_ = nowMs;
  dirty_ = false;
  save();
}

void IncidentLog::setReported(uint8_t node, uint8_t zone, diag::ZoneState s) {
  diag::ZoneState& r = reported_[nodeIdToLane(node)][zone];
  if (r == s) return;
  r = s;
  dirty_ = true;
}

void IncidentLog::add(CloudLink& cloud, JsonDocument& entry, uint64_t epochMs) {
  entry["n"] = seq_;
  if (epochMs != 0) {
    entry["at"] = epochMs;
  } else {
    entry["at"][".sv"] = "timestamp";
  }
  entry["build"] = kFirmwareBuild;
  String json;
  serializeJson(entry, json);
  char path[32];
  snprintf(path, sizeof(path), "admin/incidents/i%03lu", static_cast<unsigned long>(seq_ % kSlots));
  Serial.printf("# incident: %s\n", json.c_str());
  cloud.publishPath(path, json);
  ++seq_;
  dirty_ = true;
}

}  // namespace tr::hub
