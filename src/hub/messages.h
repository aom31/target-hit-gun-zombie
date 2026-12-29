#pragma once

// JSON messages sent from the hub to the phones (WebSocket protocol, hub -> client).
// The client side lives in web/app.js; keep both in sync.

#include <Arduino.h>
#include <ArduinoJson.h>

#include "cloud_link.h"
#include "crosstalk_test.h"
#include "game_types.h"
#include "hub_settings.h"
#include "link_log.h"
#include "node_registry.h"
#include "member_store.h"
#include "orders.h"
#include "ota_manager.h"
#include "sensor_health.h"
#include "sd_archive.h"
#include "storage.h"

namespace tr::hub::msg {

String hello(const HubSettings& s, bool admin);
String publicConfig(const HubSettings& s);
// interrupted: the game was paused because a mannequin dropped, so anyone may restart it.
String state(const game::GameSnapshot& g, uint32_t nowMs, const NodeRegistry& nodes, const char* busy,
             bool interrupted = false, const char* pauseReason = nullptr);
String event(const game::GameEvent& e);
void result(JsonObject out, const game::GameResult& r, uint32_t id, uint64_t epochMs);
String resultMessage(const game::GameResult& r, uint32_t id, uint64_t epochMs);
// To every phone: the board's history was cleared (reload it).
String historyCleared();
// To every phone: these games were deleted (drop them from every list).
String gamesDeleted(const std::vector<uint32_t>& ids);
// For the cloud: moves what was paid (charged, price, each player's price) out of a
// result() object into `sale`, so the public copy has no money (sale goes to /sales).
void splitSale(JsonObject game, JsonObject sale);
// Every open order (no tokens): customers watch theirs, staff confirm payment.
String orders(const std::vector<Order>& list, uint32_t nowMs);
// To the phone that placed it: the token lets it start the game after payment.
String orderCreated(const Order& o);
// To the phone that signed in: what it keeps to play as this member (never the PIN).
String member(const game::Member& m, const String& token);
// A token the phone kept is no longer valid (PIN changed or account deleted).
String memberInvalid(uint32_t id);
// Admin search results.
String memberList(const std::vector<const game::Member*>& list);
// For the developer page (/admin/status), read only: whether a member gave a phone number,
// not its digits. Those are only for the shop, to check who asks for a new PIN.
String cloudMembers(const std::vector<const game::Member*>& list, size_t total, const String& query);
// To any phone typing a player name: ids and names only (both already on the boards).
String memberSuggest(const char* typed, const std::vector<const game::Member*>& list);
String nodesDetail(const NodeRegistry& nodes, const HubSettings& s);
// Why mannequins lost the hub, newest last (link_log.h). epochOffsetMs: hub time to
// wall clock, 0 = the hub has no clock yet (entries then carry only ago_s).
String linkLog(const LinkLog& log, uint32_t nowMs, int64_t epochOffsetMs);
String peaks(uint8_t nodeId, uint8_t zone, const uint16_t* peaks, bool fromHit);
String crosstalk(const CrosstalkTest& t, const CrosstalkReport* report);
// Which piezos look broken and why (sensor_health.h), for developers.
String sensorHealth(const diag::SensorHealth& h, const NodeRegistry& nodes);
// The hardware section alone (no Wi-Fi password in it, unlike settings()).
String hardware(const HubSettings& s);
String settings(const HubSettings& s);
// The same settings for /admin/status: no Wi-Fi password, PIN or other secret in it.
String cloudSettings(const HubSettings& s);
// Over-the-air update: versions, what is happening, the last problem (admins only).
String ota(const OtaManager::Status& s);
String storageStatus(const tr::hub::storage::Usage& flash, uint16_t games, uint16_t maxGames, const SdArchive::Status& sd);
// role: 0 = wrong PIN / signed out, 1 staff, 2 manager, 3 director.
String authResult(uint8_t role);
String cloudStatus(const CloudLink::Status& s);
String error(const char* code, const String& message);
String ok(const char* what, const String& message = String());

}  // namespace tr::hub::msg
