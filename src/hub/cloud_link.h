#pragma once

// Mirrors the game to Firebase Realtime Database over the shop Wi-Fi so the
// public web page (GitHub Pages) can show it live (phase 1: view only).
//
// Runs on its own low-priority task on core 0: HTTPS calls take 100-1000 ms
// and must never delay the app task, which handles hits on core 1. The app
// task only hands over JSON strings (latest state wins; events and results
// are queued), so nothing here touches game state.
//
// Database layout (see firebase/database.rules.json):
//   /live/hello      hello message (game settings for the setup page)
//   /live/state      latest state message, /live/state_at = server time it was written
//   /live/events/eN  last 16 events, each with a "seq" number
//   /live/result     latest result message
//   /live/seen       server time of the last upload or heartbeat (hub online?)
//   /games/gNNNNNN   every finished game, a history.jsonl line without the money
//   /sales/gNNNNNN   what was paid for it: {charged, price, prices[]} (admins only)
//   /admin/status    hub health for developers: fw, heap, nodes, OTA, storage (admins only)
//   /admin/q/<id>    commands an admin sent from the public site; the hub runs and deletes them
//   /admin/q/_now    server time of the hub's last upload (to drop stale commands)
//   /admin/incidents/iNNN  the last 200 problems (incident_log.h; admins only)
//   /admin/log/<id>  what each command did (the hub's replies)

#include <Arduino.h>
#include <ArduinoJson.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>

#include <atomic>
#include <deque>
#include <utility>
#include <vector>

#include "hub_settings.h"

class HTTPClient;
class NetworkClientSecure;

namespace tr::hub {

class CloudLink {
 public:
  struct Status {
    bool enabled = false;
    bool wifi = false;       // joined the shop Wi-Fi
    int8_t rssi = 0;
    String ip;
    bool authed = false;     // signed in to Firebase
    uint32_t lastOkAgoS = 0; // seconds since the last successful upload (0 = never)
    bool everOk = false;
    uint32_t uploads = 0;
    uint16_t pendingResults = 0;
    uint32_t freeHeap = 0;
    String error;            // last problem, Thai, for the admin page
  };

  // Starts the upload task when cloud.enabled. Wi-Fi (STA) is started by main.cpp.
  void begin(const CloudSettings& settings);
  bool enabled() const { return enabled_; }

  // Called from the app task. Cheap: copies the string and returns.
  void publishHello(const String& json);
  void publishState(const String& json);
  void publishEvent(const String& json);
  void publishResult(uint32_t id, const String& historyLine, const String& resultMessage);
  // Any other path to write with the next upload, e.g. a member's history index
  // ("members/<key>/games/g000123" = true) or a deletion ("members/<key>" = null).
  void publishPath(const String& path, const String& json);
  // Deletes these games (and what was paid for them) from the cloud, including any
  // still waiting to go up. A member's index entry is a publishPath(..., "null").
  void deleteGames(const std::vector<uint32_t>& ids);

  Status status();
  // 802.11 reason code of the last time the hub lost the shop Wi-Fi (0 = none yet).
  static uint8_t disconnectReason();

  // Remote admin (public site, admins only, see firebase/database.rules.json).
  struct RemoteCommand {
    String id;    // Firebase push id
    String json;  // {"t":"ota_install", ...}
  };
  // App task: the next command an admin sent, if any.
  bool takeCommand(RemoteCommand& out);
  // App task: what a command did, written to /admin/log/<id>.
  void publishLog(const String& id, const String& json);
  // App task: the whole /admin/status object (latest wins).
  void publishAdminStatus(const String& json);
  // Admin "clear cloud data" from the range's own admin page (phones there have no
  // internet, so the hub does it). Done with the next upload, before anything newer.
  static constexpr uint8_t kWipeGames = 1;  // /games, /sales, /members, /live/result
  static constexpr uint8_t kWipeLog = 2;    // /admin/log
  void requestWipe(uint8_t what);

  // A command arrived recently: commands and status are exchanged every few seconds
  // instead of every heartbeat, so a developer can work interactively.
  bool devSession() const;

  // Called from the app task every tick. While a game runs, a lost shop Wi-Fi is not
  // retried: a retry may scan other channels and drop the phones and the mannequins.
  void setGameActive(bool active) { gameActive_.store(active); }

 private:
  static constexpr size_t kEventSlots = 16;
  static constexpr size_t kMaxPendingResults = 30;
  static constexpr size_t kMaxPendingPaths = 100;  // a deletion of 20 games is up to 80
  static constexpr uint32_t kHeartbeatMs = 30000;
  static constexpr uint32_t kTokenRefreshMs = 50UL * 60UL * 1000UL;  // ID tokens last 60 min

  static void taskEntry(void* arg);
  void run();
  bool signIn();
  bool upload(const String& body);
  bool pollCommands(HTTPClient& http, NetworkClientSecure& tls);
  bool sendWipe(HTTPClient& http, NetworkClientSecure& tls, uint8_t what);
  void setError(const String& e);

  bool enabled_ = false;
  std::atomic<bool> gameActive_{false};
  CloudSettings cfg_;
  SemaphoreHandle_t mutex_ = nullptr;

  // Shared with the app task (guarded by mutex_).
  String hello_;
  String state_;
  bool helloDirty_ = false;
  bool stateDirty_ = false;
  std::deque<std::pair<uint32_t, String>> events_;  // (seq, json) not yet uploaded
  uint32_t eventSeq_ = 0;
  std::deque<std::pair<uint32_t, String>> results_; // (game id, history line)
  std::deque<std::pair<String, String>> paths_;     // (path, json) not yet uploaded
  std::deque<RemoteCommand> commands_;              // fetched, not yet taken by the app task
  String adminStatus_;
  bool adminStatusDirty_ = false;
  std::atomic<uint32_t> lastCommandMs_{0};          // 0 = never
  std::atomic<uint8_t> wipe_{0};                    // kWipe* still to do
  String resultMsg_;
  bool resultDirty_ = false;
  Status status_;

  // Upload task only.
  String idToken_;
  uint32_t tokenAtMs_ = 0;
  uint32_t lastOkMs_ = 0;
  uint32_t lastPollMs_ = 0;
  bool nowSent_ = false;  // /admin/q/_now went out with the last upload
};

}  // namespace tr::hub
