#pragma once

// The hub's brain. A single FreeRTOS task owns all game and node state; the
// radio and web callbacks only push events into its queue, so nothing here
// needs locks. It implements GameListener to turn engine decisions into LED
// commands and phone messages.

#include <Arduino.h>
#include <ArduinoJson.h>

#include <array>
#include <deque>
#include <vector>

#include "cloud_link.h"
#include "crosstalk_test.h"
#include "game_engine.h"
#include "history_store.h"
#include "hub_link.h"
#include "hub_settings.h"
#include "incident_log.h"
#include "link_log.h"
#include "member_store.h"
#include "orders.h"
#include "ota_manager.h"
#include "node_registry.h"
#include "sd_archive.h"
#include "sensor_health.h"
#include "status_lights.h"
#include "web_server.h"

namespace tr::hub {

class App : public game::GameListener {
 public:
  App();
  bool begin(const HubSettings& settings, bool storageOk);

  // GameListener (called on the app task from inside the engine).
  void setLaneLeds(uint8_t lane, uint8_t zoneMask, const LedSteady& steady, LedColor flash,
                   uint16_t flashMs) override;
  void onGameEvent(const game::GameEvent& event) override;
  void onGameFinished(const game::GameResult& result) override;

 private:
  enum class WebEventKind : uint8_t { Connect, Disconnect, Text, RestoreUploaded, PayImageUploaded };
  struct WebEvent {
    WebEventKind kind;
    uint32_t clientId;
    uint16_t len;
    char text[WebServer::kMaxMessage];
  };

  static void taskEntry(void* arg);
  void run();
  void postWeb(WebEventKind kind, uint32_t clientId, const char* text, size_t len);
  void handleWeb(const WebEvent& e, uint32_t nowMs);
  void tick(uint32_t nowMs);

  // Phone commands.
  void onCommand(uint32_t client, JsonObjectConst cmd, uint32_t nowMs);
  void onAdminCommand(uint32_t client, const char* type, JsonObjectConst cmd, uint32_t nowMs);
  void startGame(uint32_t client, JsonObjectConst cmd, uint32_t nowMs);
  // Reads mode, players, guns and play time from a start/order command and prices it.
  // Replies with the reason and returns false if the request is not valid.
  bool priceRequest(uint32_t client, JsonObjectConst cmd, game::StartRequest& req);
  bool launchGame(uint32_t client, game::StartRequest req, uint32_t nowMs);
  // Paused game -> saved as stopped (with its payment), then the same game again for free.
  void restartGame(uint32_t client, JsonObjectConst cmd, uint32_t nowMs);
  bool isStaff(uint32_t client, JsonObjectConst cmd) const;  // signed in, or sent any staff-level PIN
  Role roleOf(uint32_t client) const;                         // None if not signed in
  void onOrderCommand(uint32_t client, const char* type, JsonObjectConst cmd, uint32_t nowMs);
  void onMemberCommand(uint32_t client, const char* type, JsonObjectConst cmd, uint32_t nowMs);
  void onMemberAdminCommand(uint32_t client, const char* type, JsonObjectConst cmd);
  bool saveMembers(uint32_t client);
  void forgetMemberInCloud(const game::Member& m);
  Order* findOrder(uint32_t id);
  void broadcastOrders(uint32_t nowMs);
  void expireOrders(uint32_t nowMs);
  // The payment picture changed (uploaded or deleted): tell every phone.
  void payImageChanged(uint32_t version);
  bool laneNodesOnline() const;  // every mannequin in the current game is online
  bool isAdmin(uint32_t client) const;  // signed in at any level
  void reply(uint32_t client, const String& msg);
  // An error sent to a phone on the range, kept for developers (/admin/status "problems").
  void noteProblem(uint32_t client, const String& reply);
  // What the hub was doing, for a developer reading a log entry later.
  void addContext(JsonObject o, uint32_t nowMs) const;
  void toAdmins(const String& msg);
  bool persist(uint32_t client);
  void publishAdminData();
  void sendStorageStatus();
  void restoreBackup();

  // Remote admin from the public site (CloudLink /admin): a signed-in admin's commands
  // run as this pseudo client, limited to checking, updating and testing.
  static constexpr uint32_t kCloudClient = 0xFFFFFFFFu;
  void runCloudCommands(uint32_t nowMs);
  void publishAdminStatus(uint32_t nowMs);
  // New internet settings sent from the public site are on trial after the restart: if the
  // hub can't get online with them, it goes back to the ones that worked (nobody could
  // reach it to put them right otherwise).
  bool keepCloudSettings();
  void tickCloudTrial(uint32_t nowMs);

  // Node traffic.
  void onHello(uint8_t node, const proto::HelloMsg& m);
  void welcome(uint8_t node);
  void onHit(uint8_t node, const proto::HitMsg& m, uint32_t nowMs);
  void onHeartbeat(uint8_t node, const proto::HeartbeatMsg& m, int8_t rssi);
  void onPeaks(uint8_t node, const proto::PeaksMsg& m);
  void tickOta(uint32_t nowMs);
  void pushConfig(uint8_t node);
  uint16_t nodeThreshold(uint8_t node, uint8_t zone) const;  // what the node should use
  // A node that missed its settings (radio trouble, or away when they were saved) would
  // keep the old ones until it restarts: send them again.
  void reconcileConfig(uint8_t node, uint32_t nowMs);
  void pushDesiredLeds(uint8_t node, uint8_t zoneMask);
  void nodeLeds(uint8_t node, uint8_t zoneMask, const LedSteady& steady, LedColor flash = LedColor::Off,
                uint16_t flashMs = 0);
  void setTuning(uint8_t node, bool on);
  // A node tuning (or not) against the hub's wish: put it right. A node left in tuning
  // mode reports shots as readings, so nothing a player hits scores.
  void reconcileTuning(uint8_t node, bool nodeTuning, uint32_t nowMs);

  // Remote diagnosis: sensor health, the latest shots, and incidents for /admin/incidents.
  void noteShot(uint8_t node, uint8_t zone, const uint16_t* peaks, bool tuning, uint32_t nowMs);
  void feedHealth(uint8_t node, uint32_t nowMs);
  void watchHealth(uint32_t nowMs);  // once a second: reports what changed
  void forgetHealth(uint8_t node);   // its settings or calibration changed
  String shotsJson(uint32_t nowMs) const;
  // Before a remote change: kept in the command's log entry so the page can undo it.
  void keepPrevious(uint32_t client, uint8_t node);

  // Crosstalk calibration.
  void startCrosstalk(uint32_t client, uint8_t node, uint8_t shots);
  void stopCrosstalk();
  void lightCrosstalkZone();

  // real: they went silent (logged in linkLog_); false: test mode ended.
  void onNodesDropped(uint8_t dropped, uint32_t nowMs, bool real = true);
  // Once a second: the radio's channel and the shop Wi-Fi link, for linkLog_.
  void watchRadio(uint32_t nowMs);
  void sendLinkLog();
  void broadcastState(uint32_t nowMs, bool changed);
  uint64_t epochNow(uint32_t nowMs) const;
  const char* busyReason() const;

  HubSettings settings_;
  game::GameEngine engine_;
  NodeRegistry registry_;
  HubLink link_;
  WebServer web_;
  CloudLink cloud_;
  OtaManager ota_;
  uint32_t otaRev_ = 0;
  uint8_t otaNode_ = 0;  // the mannequin being updated: its lights are dimmed
  uint32_t lastOtaMs_ = 0;
  HistoryStore history_;
  SdArchive archive_;
  StatusLights lights_;
  CrosstalkTest crosstalk_;
  CrosstalkReport lastReport_;
  bool hasReport_ = false;

  // Radio frames come from the Wi-Fi task, web events from async_tcp; separate
  // queues keep the 1 KB web buffer off the Wi-Fi task's small stack.
  QueueHandle_t radioQueue_ = nullptr;
  QueueHandle_t webQueue_ = nullptr;
  HubLink::RawFrame rxFrame_;  // receive buffers live here, not on the task stack
  WebEvent rxWeb_;
  struct AdminSession {
    uint32_t client;
    Role role;
  };
  std::vector<AdminSession> admins_;  // phones signed in on the admin page
  std::vector<Order> orders_;
  MemberStore members_;
  uint32_t nextOrderId_ = 1;
  uint32_t lastOrderSweepMs_ = 0;
  uint8_t tuningMask_ = 0;  // bit n = node n in live tuning mode
  std::array<uint32_t, kLaneCount> tuneWrongSinceMs_{};  // 0 = the node agrees with tuningMask_
  std::array<uint32_t, kLaneCount> configWrongSinceMs_{};  // 0 = the node has its settings
  uint8_t tuneReported_ = 0;       // bit n = this episode is in the incident log
  uint32_t remoteTuneOffAtMs_ = 0; // tuning started from the public site ends by itself; 0 = none
  diag::SensorHealth health_;
  IncidentLog incidents_;
  bool bootReported_ = false;
  uint32_t lastHealthMs_ = 0;
  uint32_t lastActiveMs_ = 0;      // last tick with a game on
  bool everActive_ = false;
  struct Down {
    bool down = false;
    uint32_t atMs = 0;
    uint32_t backMs = 0;
  };
  std::array<Down, kLaneCount> down_{};
  struct Shot {
    uint32_t atMs = 0;
    uint8_t node = 0, zone = 0;
    bool tuning = false, game = false;
    std::array<uint16_t, kZoneCount> peaks{};
  };
  static constexpr size_t kMaxShots = 20;
  std::deque<Shot> shots_;         // newest last
  uint32_t shotSeq_ = 0;
  bool storageOk_ = true;
  bool radioOk_ = true;
  uint32_t lastBroadcastRev_ = 0;
  uint32_t lastBroadcastMs_ = 0;
  uint32_t lastNodesMs_ = 0;
  uint32_t lastStorageMs_ = 0;
  uint32_t nodesRev_ = 0;
  uint32_t broadcastNodesRev_ = 0;
  int64_t epochOffsetMs_ = 0;
  bool hasClock_ = false;
  uint32_t rebootAtMs_ = 0;
  game::StartRequest currentReq_;  // what the game in progress was started with (for a restart)
  bool interrupted_ = false;       // the game in progress was paused by a mannequin dropping
  const char* pauseReason_ = nullptr;  // why staff paused it, for the screens: "gun" or "ammo"
  bool restarting_ = false;        // the game being saved now is stopped for a restart
  String cloudPrev_;               // what the running cloud command replaced (JSON)
  std::vector<String> cloudReplies_;  // what the running cloud command replied
  // The last errors phones on the range were sent, newest last. /admin/log only holds
  // commands sent from the public site, so a problem at the shop shows up only here.
  struct Problem {
    uint64_t epochMs = 0;  // 0 = the hub had no clock yet
    uint32_t upS = 0;
    String cmd, args, role, code, msg, game;
    uint32_t heap = 0;
  };
  static constexpr size_t kMaxProblems = 12;
  std::vector<Problem> problems_;
  uint32_t problemsTotal_ = 0;
  const JsonObjectConst* phoneCmd_ = nullptr;  // the phone command being handled, if any
  uint32_t lastAdminStatusMs_ = 0;
  LinkLog linkLog_;
  uint32_t sentLinkRev_ = 0;
  uint32_t lastRadioCheckMs_ = 0;
  uint8_t radioChannel_ = 0;
  uint8_t channelCandidate_ = 0;  // a new channel seen once, not yet taken
  bool routerUp_ = false;
  bool adminStatusDue_ = true;
  String memberQuery_;       // what a developer searches members for; empty = the latest ones
  bool cloudTrial_ = false;  // running on internet settings that have not worked yet
  uint32_t lastTrialCheckMs_ = 0;
};

}  // namespace tr::hub
