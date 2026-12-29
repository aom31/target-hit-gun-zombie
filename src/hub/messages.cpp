#include "messages.h"

#include "channel_survey.h"
#include "cloud_config.h"

namespace tr::hub::msg {

using namespace tr::game;

namespace {

String serialize(const JsonDocument& doc) {
  String out;
  serializeJson(doc, out);
  return out;
}

void player(JsonObject o, const PlayerStats& p) {
  o["name"] = p.name;
  o["score"] = p.score;
  o["hits"] = p.hits;
  o["misses"] = p.misses;
  o["wrong"] = p.wrong;
  o["accuracy_pct"] = static_cast<unsigned>(p.accuracy() * 100.0f + 0.5f);
  o["rt_avg_ms"] = p.rtAvgMs();
  o["rt_best_ms"] = p.rtBestMs;
  JsonArray zh = o["zone_hits"].to<JsonArray>();
  JsonArray zp = o["zone_points"].to<JsonArray>();
  for (uint8_t z = 0; z < kZoneCount; ++z) {
    zh.add(p.zoneHits[z]);
    zp.add(p.zonePoints[z]);
  }
}

void gameSettings(JsonObject g, const GameSettings& s) {
  JsonArray pts = g["zone_points"].to<JsonArray>();
  for (uint8_t p : s.zonePoints) pts.add(p);
  g["wrong_penalty"] = s.wrongPenalty;
  g["countdown_ms"] = s.countdownMs;
  g["ready_check"] = s.readyCheck;
  g["reload_break_ms"] = s.reloadBreakMs;
  JsonArray diff = g["difficulty"].to<JsonArray>();
  for (const auto& d : s.difficulty) {
    JsonObject o = diff.add<JsonObject>();
    o["active_ms"] = d.activeMs;
    o["targets_per_min"] = d.targetsPerMin;
  }
  // How the hard level lights (always at random): the setup page shows the ranges.
  hardRandomToJson(g["hard_random"].to<JsonObject>(), s.hardRandom);
}

// Zones each mannequin plays (bit z = zone z), so every screen can grey out the rest.
void laneZones(JsonDocument& doc, const HubSettings& s) {
  JsonArray a = doc["lane_zones"].to<JsonArray>();
  for (const NodeTuning& n : s.nodes) a.add(n.zonesEnabled);
}

template <typename T>
void array5(JsonObject o, const char* key, const T& values) {
  JsonArray a = o[key].to<JsonArray>();
  for (uint8_t z = 0; z < kZoneCount; ++z) a.add(values[z]);
}

}  // namespace

String hello(const HubSettings& s, bool admin) {
  JsonDocument doc;
  doc["t"] = "hello";
  doc["fw"] = kFirmwareVersion;
  // The page compares this with its own build.txt and locks itself when they differ
  // (a hub firmware rolled back under a new web UI). Hubs before this send none.
  doc["build"] = kFirmwareBuild;
  doc["admin"] = admin;
  doc["zones"] = kZoneCount;
  doc["lanes"] = kLaneCount;
  // With the cloud uplink on, result-card QR codes point at the public page so
  // players can open their card on mobile data after leaving the hub Wi-Fi.
  if (s.cloud.enabled) doc["public_url"] = cloud::kPublicUrl;
  gameSettings(doc["game"].to<JsonObject>(), s.game);
  pricingToJson(doc["pricing"].to<JsonObject>(), s.pricing);
  laneZones(doc, s);
  return serialize(doc);
}

String publicConfig(const HubSettings& s) {
  JsonDocument doc;
  doc["t"] = "config";
  gameSettings(doc["game"].to<JsonObject>(), s.game);
  pricingToJson(doc["pricing"].to<JsonObject>(), s.pricing);
  laneZones(doc, s);
  return serialize(doc);
}

String state(const GameSnapshot& g, uint32_t nowMs, const NodeRegistry& nodes, const char* busy, bool interrupted,
             const char* pauseReason) {
  JsonDocument doc;
  doc["t"] = "state";
  doc["rev"] = g.revision;
  doc["now"] = nowMs;
  if (busy != nullptr) {
    doc["busy"] = busy;
  } else {
    doc["busy"] = nullptr;
  }

  JsonObject game = doc["game"].to<JsonObject>();
  game["state"] = toString(g.state);
  game["run"] = g.run;
  if (g.state == GameState::Paused) {
    game["interrupted"] = interrupted;
    if (pauseReason != nullptr) game["pause_reason"] = pauseReason;
  }
  game["mode"] = static_cast<uint8_t>(g.mode);
  game["difficulty"] = static_cast<uint8_t>(g.difficulty);
  game["duration_s"] = g.durationS;
  game["countdown_ends_at"] = g.countdownEndsAt;
  if (g.reloadBreaks > 0) {
    game["reloads"] = g.reloadBreaks;
    game["reloads_done"] = g.reloadsDone;
  }
  if (g.reload != ReloadPhase::None) {
    // pending: the last targets before the break; break: change magazines until reload_ends_at.
    game["reload"] = g.reload == ReloadPhase::Break ? "break" : "pending";
    if (g.reload == ReloadPhase::Break) game["reload_ends_at"] = g.reloadEndsAt;
  }
  if (g.waitingReady) {
    game["ready_wait"] = true;
    game["ready_mask"] = g.readyMask;
  }
  game["ends_at"] = g.endsAt;
  game["remaining_ms"] = g.remainingMs;
  game["targets"] = g.targets;
  game["targets_shown"] = g.targetsShown;
  if (g.mode == GameMode::Ipsc) {
    // The phones run the stopwatch from started_at; elapsed_ms is what it reads now.
    game["started_at"] = g.startedAt;
    game["elapsed_ms"] = g.elapsedMs;
  }
  JsonArray players = game["players"].to<JsonArray>();
  for (uint8_t p = 0; p < g.playerCount; ++p) player(players.add<JsonObject>(), g.players[p]);
  JsonArray lanes = game["lanes"].to<JsonArray>();
  for (const LaneView& l : g.lanes) {
    JsonObject o = lanes.add<JsonObject>();
    o["in_use"] = l.inUse;
    o["phase"] = toString(l.phase);
    o["target"] = l.target;
    o["player"] = l.player;
    o["lit"] = l.litMask;
    o["tapped"] = l.tapMask;
    if (l.readyZone >= 0) o["ready_zone"] = l.readyZone;
  }

  JsonArray n = doc["nodes"].to<JsonArray>();
  for (uint8_t id = 1; id <= kLaneCount; ++id) {
    const NodeStatus& s = nodes.node(id);
    JsonObject o = n.add<JsonObject>();
    o["id"] = id;
    o["online"] = s.online;
    o["sim"] = s.simulated;
    o["rssi"] = s.rssi;
  }
  return serialize(doc);
}

String event(const GameEvent& e) {
  JsonDocument doc;
  doc["t"] = "event";
  doc["kind"] = toString(e.kind);
  doc["lane"] = e.lane;
  doc["zone"] = e.zone;
  doc["player"] = e.player;
  doc["points"] = e.points;
  doc["rt_ms"] = e.rtMs;
  doc["late"] = e.late;
  doc["at_ms"] = e.atMs;
  return serialize(doc);
}

void result(JsonObject o, const GameResult& r, uint32_t id, uint64_t epochMs) {
  o["id"] = id;
  o["ts"] = epochMs;
  o["mode"] = toString(r.mode);
  o["difficulty"] = toString(r.difficulty);
  o["duration_s"] = r.durationS;
  o["ended"] = toString(r.reason);
  o["targets"] = r.targets;
  o["targets_shown"] = r.targetsShown;
  o["winner"] = r.winner;
  JsonArray players = o["players"].to<JsonArray>();
  for (uint8_t p = 0; p < r.playerCount; ++p) {
    JsonObject po = players.add<JsonObject>();
    player(po, r.players[p]);
    if (!r.sale.gun[p].empty()) po["gun"] = r.sale.gun[p].c_str();
    // Kept right before "price" so "member":N, is always followed by a comma (member-games filter).
    if (r.sale.member[p] != 0) po["member"] = r.sale.member[p];
    po["price"] = r.sale.price[p];
  }
  // What was paid: summed per day/month on the history page.
  o["charged"] = r.sale.charged;
  if (r.sale.charged && r.sale.pay != game::PayMethod::Unknown) o["pay"] = game::toString(r.sale.pay);
  o["trial"] = r.sale.trial;
  if (r.sale.free) o["free"] = true;
  if (r.sale.test) o["test"] = true;
  if (r.sale.refGame != 0) o["ref"] = r.sale.refGame;  // restarted for free: the game that was paid for
  o["price"] = r.sale.total;
  if (r.mode == GameMode::Ipsc) {
    // Every round that landed: [mannequin lane, zone, round 1|2, ms since the start signal].
    o["elapsed_ms"] = r.elapsedMs;
    JsonArray shots = o["shots"].to<JsonArray>();
    for (uint8_t i = 0; i < r.shotCount; ++i) {
      JsonArray s = shots.add<JsonArray>();
      s.add(r.shots[i].lane);
      s.add(r.shots[i].zone);
      s.add(r.shots[i].round);
      s.add(r.shots[i].atMs);
    }
  }
}

String orders(const std::vector<Order>& list, uint32_t nowMs) {
  JsonDocument doc;
  doc["t"] = "orders";
  JsonArray arr = doc["orders"].to<JsonArray>();
  for (const Order& o : list) {
    JsonObject j = arr.add<JsonObject>();
    j["id"] = o.id;
    j["paid"] = o.paid;
    // Customer's choice before payment; what staff took after.
    const game::PayMethod how = o.paid ? o.req.sale.pay : o.want;
    if (how != game::PayMethod::Unknown) j["pay"] = game::toString(how);
    j["age_s"] = (nowMs - o.createdMs) / 1000;
    j["mode"] = static_cast<uint8_t>(o.req.mode);
    j["duration_s"] = o.req.durationS;
    j["difficulty"] = static_cast<uint8_t>(o.req.difficulty);
    j["targets"] = game::targetCount(o.req.durationS, o.req.timing);
    j["trial"] = o.req.sale.trial;
    j["total"] = o.req.sale.total;
    JsonArray players = j["players"].to<JsonArray>();
    const uint8_t count = o.req.mode == GameMode::Duel ? 2 : 1;
    for (uint8_t p = 0; p < count; ++p) {
      JsonObject po = players.add<JsonObject>();
      po["name"] = o.req.names[p].c_str();
      po["gun"] = o.req.sale.gun[p].c_str();
      po["price"] = o.req.sale.price[p];
    }
  }
  return serialize(doc);
}

String member(const game::Member& m, const String& token) {
  JsonDocument doc;
  doc["t"] = "member";
  JsonObject o = doc["member"].to<JsonObject>();
  o["id"] = m.id;
  o["no"] = game::memberNo(m.id).c_str();  // running member number, as shown to them
  o["name"] = m.name.c_str();
  o["token"] = token;
  o["key"] = m.key.c_str();
  return serialize(doc);
}

String memberInvalid(uint32_t id) {
  JsonDocument doc;
  doc["t"] = "member_invalid";
  doc["id"] = id;
  return serialize(doc);
}

String memberList(const std::vector<const game::Member*>& list) {
  JsonDocument doc;
  doc["t"] = "members";
  JsonArray arr = doc["members"].to<JsonArray>();
  for (const game::Member* m : list) {
    JsonObject o = arr.add<JsonObject>();
    o["id"] = m->id;
    o["no"] = game::memberNo(m->id).c_str();
    o["name"] = m->name.c_str();
    o["last4"] = m->last4.c_str();
    o["ts"] = m->createdTs;
  }
  return serialize(doc);
}

String cloudMembers(const std::vector<const game::Member*>& list, size_t total, const String& query) {
  JsonDocument doc;
  doc["total"] = total;
  doc["q"] = query;
  JsonArray arr = doc["list"].to<JsonArray>();
  for (const game::Member* m : list) {
    JsonObject o = arr.add<JsonObject>();
    o["id"] = m->id;
    o["no"] = game::memberNo(m->id).c_str();
    o["name"] = m->name.c_str();
    o["phone"] = !m->last4.empty();
    o["ts"] = m->createdTs;
  }
  return serialize(doc);
}

String memberSuggest(const char* typed, const std::vector<const game::Member*>& list) {
  JsonDocument doc;
  doc["t"] = "member_suggest";
  doc["q"] = typed;
  JsonArray arr = doc["members"].to<JsonArray>();
  for (const game::Member* m : list) {
    JsonObject o = arr.add<JsonObject>();
    o["id"] = m->id;
    o["name"] = m->name.c_str();
  }
  return serialize(doc);
}

String orderCreated(const Order& o) {
  JsonDocument doc;
  doc["t"] = "order_created";
  doc["id"] = o.id;
  doc["token"] = o.token;
  return serialize(doc);
}

String historyCleared() { return "{\"t\":\"history_cleared\"}"; }

String gamesDeleted(const std::vector<uint32_t>& ids) {
  JsonDocument doc;
  doc["t"] = "games_deleted";
  JsonArray a = doc["ids"].to<JsonArray>();
  for (uint32_t id : ids) a.add(id);
  String out;
  serializeJson(doc, out);
  return out;
}

void splitSale(JsonObject game, JsonObject sale) {
  sale["charged"] = game["charged"] | false;
  sale["price"] = game["price"] | 0UL;
  if (!game["pay"].isNull()) sale["pay"] = game["pay"];
  JsonArray prices = sale["prices"].to<JsonArray>();
  for (JsonObject p : game["players"].as<JsonArray>()) {
    prices.add(p["price"] | 0UL);
    p.remove("price");
  }
  game.remove("charged");
  game.remove("price");
  game.remove("pay");
}

String resultMessage(const GameResult& r, uint32_t id, uint64_t epochMs) {
  JsonDocument doc;
  doc["t"] = "result";
  result(doc["game"].to<JsonObject>(), r, id, epochMs);
  return serialize(doc);
}

String nodesDetail(const NodeRegistry& nodes, const HubSettings& s) {
  JsonDocument doc;
  doc["t"] = "nodes";
  JsonArray arr = doc["nodes"].to<JsonArray>();
  for (uint8_t id = 1; id <= kLaneCount; ++id) {
    const NodeStatus& n = nodes.node(id);
    JsonObject o = arr.add<JsonObject>();
    o["id"] = id;
    o["online"] = n.online;
    o["sim"] = n.simulated;
    o["seen"] = n.everSeen;
    o["rssi"] = n.rssi;
    o["rssi_raw"] = n.rssiRaw;
    o["rssi_min"] = NodeRegistry::recentRssiMin(n);
    o["rssi_max"] = NodeRegistry::recentRssiMax(n);
    o["gap_ms"] = NodeRegistry::recentGapMs(n);
    o["drops"] = n.drops;
    o["uptime_s"] = n.uptimeS;
    o["hits"] = n.hitCount;
    o["fw"] = String(n.fw[0]) + "." + n.fw[1] + "." + n.fw[2];
    o["build"] = n.build;
    o["tuning"] = (n.flags & proto::kFlagTuning) != 0;
    o["calibrated"] = (n.flags & proto::kFlagCalibrated) != 0;
    array5(o, "baseline", n.baseline);
    array5(o, "noise", n.noise);
    if (n.flags & proto::kFlagWeakStats) {
      array5(o, "weak", n.weakCount);
      array5(o, "weak_peak", n.weakPeak);
    }
    array5(o, "threshold", s.nodes[nodeIdToLane(id)].threshold);
    o["zones_enabled"] = s.nodes[nodeIdToLane(id)].zonesEnabled;
  }
  // The radio's surroundings (channel_survey.h): why links drop with no wall in the way.
  const ChannelSurvey& cs = channelSurvey();
  if (cs.done) {
    JsonObject radio = doc["radio"].to<JsonObject>();
    radio["channel"] = cs.current;
    radio["forced"] = cs.forced;
    JsonArray count = radio["count"].to<JsonArray>();
    JsonArray strongest = radio["strongest"].to<JsonArray>();
    for (uint8_t ch = 1; ch <= 13; ++ch) {
      count.add(cs.count[ch]);
      strongest.add(cs.strongest[ch]);
    }
  }
  return serialize(doc);
}

String peaks(uint8_t nodeId, uint8_t zone, const uint16_t* values, bool fromHit) {
  JsonDocument doc;
  doc["t"] = "peaks";
  doc["node"] = nodeId;
  doc["zone"] = zone;
  doc["source"] = fromHit ? "hit" : "tune";
  JsonArray a = doc["peaks"].to<JsonArray>();
  for (uint8_t z = 0; z < kZoneCount; ++z) a.add(values[z]);
  return serialize(doc);
}

String crosstalk(const CrosstalkTest& t, const CrosstalkReport* report) {
  JsonDocument doc;
  doc["t"] = "crosstalk";
  doc["node"] = t.nodeId();
  doc["active"] = t.active();
  doc["done"] = t.done();
  doc["zone"] = t.zone();
  doc["shot"] = t.shot();
  doc["shots_per_zone"] = t.shotsPerZone();
  if (report != nullptr) {
    JsonArray m = doc["matrix"].to<JsonArray>();
    for (const auto& row : report->avg) {
      JsonArray r = m.add<JsonArray>();
      for (uint16_t v : row) r.add(v);
    }
    JsonArray sug = doc["suggested"].to<JsonArray>();
    JsonArray ratio = doc["ratio_x10"].to<JsonArray>();
    JsonArray minHit = doc["min_hit"].to<JsonArray>();
    for (uint8_t z = 0; z < kZoneCount; ++z) {
      sug.add(report->suggested[z]);
      ratio.add(report->ratioX10[z]);
      minHit.add(report->minHit[z]);
    }
  }
  return serialize(doc);
}

String ota(const OtaManager::Status& s) {
  JsonDocument doc;
  doc["t"] = "ota";
  doc["supported"] = s.supported;
  doc["wifi"] = s.wifi;
  doc["checked"] = s.checked;
  doc["checked_ago_s"] = s.checkedAgoS;
  doc["hub_build"] = s.hubBuild;
  doc["web_build"] = s.webBuild;
  doc["latest"] = s.latestBuild;
  doc["commit"] = s.commit;
  doc["message"] = s.message;
  doc["date"] = s.date;
  static const char* const phases[] = {"idle", "checking", "installing", "restarting"};
  doc["phase"] = phases[static_cast<uint8_t>(s.phase)];
  doc["step"] = s.step;
  doc["percent"] = s.percent;
  doc["error"] = s.error;
  doc["notice"] = s.notice;
  doc["rollback_build"] = s.rollbackBuild;
  doc["rollback_reason"] = s.rollbackReason;
  JsonArray nodes = doc["nodes"].to<JsonArray>();
  for (uint8_t i = 0; i < kLaneCount; ++i) {
    JsonObject o = nodes.add<JsonObject>();
    o["id"] = laneToNodeId(i);
    o["online"] = s.nodes[i].online;
    o["build"] = s.nodes[i].build;
    o["updating"] = s.nodes[i].updating;
    o["percent"] = s.nodes[i].percent;
    if (s.nodes[i].failed != diag::OtaCause::None) {
      JsonObject f = o["failed"].to<JsonObject>();
      f["cause"] = diag::toString(s.nodes[i].failed);
      f["text"] = diag::describe(s.nodes[i].failed);
      f["percent"] = s.nodes[i].failedPercent;
      f["attempts"] = s.nodes[i].attempts;
    }
  }
  return serialize(doc);
}

String sensorHealth(const diag::SensorHealth& h, const NodeRegistry& nodes) {
  JsonDocument doc;
  JsonArray arr = doc.to<JsonArray>();
  for (uint8_t id = 1; id <= kLaneCount; ++id) {
    JsonObject o = arr.add<JsonObject>();
    o["id"] = id;
    o["weak_known"] = (nodes.node(id).flags & proto::kFlagWeakStats) != 0;
    JsonArray zones = o["zones"].to<JsonArray>();
    for (uint8_t z = 0; z < kZoneCount; ++z) {
      const diag::ZoneHealth& s = h.zone(id, z);
      JsonObject e = zones.add<JsonObject>();
      e["state"] = diag::toString(s.state);
      e["sure"] = s.sure;
      e["hits"] = s.hits;
      e["weak"] = s.weak;
      e["unfelt"] = s.unfelt;
      e["missed"] = s.missStreak;
      e["idle"] = s.idleHits;
    }
  }
  return serialize(doc);
}

String hardware(const HubSettings& s) {
  JsonDocument all;
  s.toJson(all.to<JsonObject>(), false);
  JsonDocument doc;
  doc.set(all["hardware"]);
  return serialize(doc);
}

String settings(const HubSettings& s) {
  JsonDocument doc;
  doc["t"] = "settings";
  JsonObject out = doc["settings"].to<JsonObject>();
  s.toJson(out, false);
  // Only sent to authenticated admins: the join-game poster prints this as a Wi-Fi QR.
  out["wifi"]["password"] = s.wifi.password;
  return serialize(doc);
}

String cloudSettings(const HubSettings& s) {
  JsonDocument doc;
  s.toJson(doc.to<JsonObject>(), false);
  return serialize(doc);
}

String storageStatus(const tr::hub::storage::Usage& flash, uint16_t games, uint16_t maxGames, const SdArchive::Status& sd) {
  JsonDocument doc;
  doc["t"] = "storage";
  JsonObject f = doc["flash"].to<JsonObject>();
  f["used"] = flash.used;
  f["total"] = flash.total;
  f["games"] = games;
  f["max_games"] = maxGames;
  JsonObject c = doc["sd"].to<JsonObject>();
  c["mounted"] = sd.mounted;
  c["last_id"] = sd.lastId;
  c["written"] = sd.written;
  c["file_bytes"] = sd.fileBytes;
  c["free_bytes"] = sd.freeBytes;
  c["total_bytes"] = sd.totalBytes;
  if (sd.error.length() > 0) c["error"] = sd.error;
  return serialize(doc);
}

String authResult(uint8_t role) {
  JsonDocument doc;
  doc["t"] = "auth";
  doc["ok"] = role > 0;
  doc["role"] = role;
  return serialize(doc);
}

String linkLog(const LinkLog& log, uint32_t nowMs, int64_t epochOffsetMs) {
  JsonDocument doc;
  doc["t"] = "link_log";
  JsonArray arr = doc["items"].to<JsonArray>();
  for (size_t i = 0; i < log.size(); ++i) {
    const LinkEntry& e = log.at(i);
    JsonObject o = arr.add<JsonObject>();
    o["ago_s"] = (nowMs - e.atMs) / 1000;
    if (epochOffsetMs != 0) o["at"] = epochOffsetMs + static_cast<int64_t>(e.atMs);
    if (e.hubEvent) {
      o["hub"] = toString(e.kind);
      o["a"] = e.a;
      o["b"] = e.b;
      continue;
    }
    o["node"] = e.node;
    if (e.backMs != 0) o["down_s"] = (e.backMs - e.atMs) / 1000.0f;
    o["rssi"] = e.rssi;
    o["rssi_min"] = e.rssiMin;
    o["node_rssi"] = e.nodeRssi;
    o["ch"] = e.channel;
    o["crowd"] = e.crowd;
    o["game"] = e.game;
    o["reboot"] = e.rebooted;
    o["reset"] = e.resetReason;
    o["cause"] = toString(LinkLog::cause(e));
  }
  return serialize(doc);
}

String cloudStatus(const CloudLink::Status& s) {
  JsonDocument doc;
  doc["t"] = "cloud";
  doc["enabled"] = s.enabled;
  doc["wifi"] = s.wifi;
  doc["rssi"] = s.rssi;
  doc["ip"] = s.ip;
  doc["authed"] = s.authed;
  doc["ever_ok"] = s.everOk;
  doc["last_ok_ago_s"] = s.lastOkAgoS;
  doc["uploads"] = s.uploads;
  doc["pending_results"] = s.pendingResults;
  doc["free_heap"] = s.freeHeap;
  doc["error"] = s.error;
  doc["public_url"] = cloud::kPublicUrl;
  return serialize(doc);
}

String error(const char* code, const String& message) {
  JsonDocument doc;
  doc["t"] = "error";
  doc["code"] = code;
  doc["msg"] = message;
  return serialize(doc);
}

String ok(const char* what, const String& message) {
  JsonDocument doc;
  doc["t"] = "ok";
  doc["what"] = what;
  if (message.length() > 0) doc["msg"] = message;
  return serialize(doc);
}

}  // namespace tr::hub::msg
