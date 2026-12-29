#pragma once

// Over-the-air updates for the hub and the mannequins.
//
// CI publishes manifest.json + hub.bin + web.bin + node.bin on every push to main
// (see .github/workflows/release.yml). The hub checks the manifest over the shop
// Wi-Fi now and then and tells the admin page when a newer build is out. Nothing
// is installed until staff tap Install, and only while no game is running:
//
//   1. mannequins: the hub downloads node.bin into its data partition, then asks
//      each mannequin in turn to fetch it over the hub's own Wi-Fi (node_ota.cpp).
//      One that can't be updated never holds up the rest: it keeps its old firmware,
//      which this hub must still be able to talk to, and the page says why;
//   2. hub firmware: streamed into the spare app slot (A/B, the running one is untouched);
//   3. web UI: downloaded to the data partition, checked, then copied over the
//      web partition;
//   4. restart. A new hub firmware is kept only once it has run healthy for a
//      minute; a crash before that boots the previous one again (confirmBoot).
//      The build being tried is written to kTryPath first, so the firmware that
//      ends up running after a rollback can tell the admin page what happened
//      (the web UI stays the new one: the page then locks itself until fixed).
//
// What happened to each mannequin is kept in kReportPath, because step 4 restarts the
// hub: the page still says which one was left behind, and every attempt goes to the
// incident log afterwards (takeIncident).
//
// Every download is checked against the SHA-256 in the manifest before it is used.
// Downloads run on this class's own low-priority task; the app task only trades
// small messages with it (node requests and node progress), so a game is never held up.

#include <Arduino.h>
#include <freertos/FreeRTOS.h>

#include <atomic>
#include <functional>
#include <mutex>
#include <vector>

#include "ota_cause.h"
#include "protocol.h"
#include "system_config.h"

namespace tr::hub {

class OtaManager {
 public:
  static constexpr const char* kNodePath = "/ota-node.bin";  // on the data partition, served to the mannequins
  static constexpr const char* kWebPath = "/ota-web.bin";
  // "<build being tried>\n<why it failed, Thai, optional>": see confirmBoot().
  static constexpr const char* kTryPath = "/ota-try.txt";
  static constexpr const char* kReportPath = "/ota-report.json";

  enum class Phase : uint8_t { Idle, Checking, Installing, Restarting };

  struct NodeView {
    bool online = false;
    uint32_t build = 0;
    int8_t rssi = 0;
    bool updating = false;
    uint8_t percent = 0;
    // The last install could not update it (None = fine).
    diag::OtaCause failed = diag::OtaCause::None;
    uint8_t failedPercent = 0;
    uint8_t attempts = 0;
    uint32_t wanted = 0;  // the build it should have got
  };

  struct Status {
    bool supported = false;   // the board has a second app slot
    bool wifi = false;        // on the shop Wi-Fi (needed to download)
    bool checked = false;     // a manifest has been read
    uint32_t checkedAgoS = 0;
    uint32_t hubBuild = 0;
    uint32_t webBuild = 0;
    uint32_t latestBuild = 0;
    String commit;            // of the latest build
    String message;
    String date;
    Phase phase = Phase::Idle;
    String step;              // Thai: what is happening now
    uint8_t percent = 0;
    String error;             // Thai: the last failure, empty when fine
    String notice;            // Thai: something to know that is not an error
    uint32_t rollbackBuild = 0;  // a hub build that was installed but rolled back (0 = none)
    String rollbackReason;       // Thai: why
    NodeView nodes[kLaneCount];
  };

  void begin();
  void requestCheck();
  // App task, game idle. False + reason (Thai) when it can't start.
  bool requestInstall(String& why);
  bool busy() const { return phase_.load() == Phase::Installing || phase_.load() == Phase::Restarting; }
  // App task, every tick: the web UI never repairs itself (which restarts the hub) mid-game.
  void setGameActive(bool on) { gameActive_ = on; }
  Status status() const;
  uint32_t revision() const { return revision_.load(); }

  // App task: what the mannequins report.
  void setNode(uint8_t node, bool online, uint32_t build, int8_t rssi);
  void onNodeStatus(uint8_t node, const proto::OtaStatusMsg& m);
  // A mannequin (re)started and introduced itself.
  void onNodeHello(uint8_t node, uint32_t build, uint8_t resetReason);
  // The mannequin being updated, retries included (0 = none).
  uint8_t updatingNode() const { return updatingNode_.load(); }
  // The next thing worth keeping in the incident log, as JSON. Nothing while an install
  // runs: the hub may restart before it is uploaded.
  bool takeIncident(String& json);
  // App task: the mannequin the install wants updated now (0 = none). The app
  // sends it an OtaMsg built from nodeImage().
  uint8_t takeNodeRequest();
  void nodeImage(uint32_t& build, uint32_t& size, char (&md5)[33]) const;

  // App task, every tick: keeps a freshly installed hub firmware once it has run
  // healthy for a minute, or goes back to the previous one.
  void confirmBoot(bool storageOk, bool radioOk, uint32_t nowMs);

 private:
  struct Part {
    String url;
    uint32_t size = 0;
    String sha256;
    String md5;
  };
  struct Manifest {
    bool ok = false;
    uint32_t build = 0;
    String commit, message, date;
    Part hub, web, node;
  };

  // Power cut mid-install: frees what the download left behind and notes a web UI that
  // may be half written.
  void clearLeftovers();
  static void taskEntry(void* arg);
  void run();
  bool check();
  void install();
  // False only when their file could not be fetched; `left` counts those not updated.
  bool updateNodes(const Manifest& m, uint8_t& left);
  bool updateNode(uint8_t node, uint32_t build);
  // One try, up to the moment it works or stops working.
  diag::OtaEvidence tryNode(uint8_t node, uint32_t build, uint8_t attempt, uint8_t attempts);
  // Waits for a mannequin that failed to be back and settled. True = it can be tried again.
  bool waitForNode(uint8_t node, uint32_t build);
  void noteAttempt(uint8_t node, uint8_t attempt, diag::OtaCause cause, uint8_t apClients);
  void noteInstall(const char* result, uint32_t build, uint8_t left);
  void loadReport();
  void saveReport();
  bool installHub(const Part& p);
  bool installWeb(const Part& p);
  bool download(const Part& p, const char* step, const std::function<bool(const uint8_t*, size_t)>& sink);
  bool downloadToFile(const Part& p, const char* path, const char* step);
  bool writeWebPartition(const char* path, const Part& p);

  void setStep(const String& step, uint8_t percent = 0);
  void setPercent(uint8_t percent);
  void fail(const String& error);
  void bump() { revision_.fetch_add(1); }
  static uint32_t readWebBuild();
  void detectRollback();
  void clearRollback();

  TaskHandle_t task_ = nullptr;
  std::atomic<Phase> phase_{Phase::Idle};
  std::atomic<bool> checkRequested_{false};
  std::atomic<bool> installRequested_{false};
  std::atomic<bool> gameActive_{false};
  std::atomic<uint32_t> revision_{0};
  std::atomic<uint8_t> nodeRequest_{0};
  std::atomic<uint8_t> updatingNode_{0};
  std::atomic<bool> reportDirty_{false};
  bool supported_ = false;
  uint32_t webBuild_ = 0;
  bool webSuspect_ = false;  // its install was cut short (kWebPath was still there at boot)

  mutable std::mutex mutex_;  // guards everything below
  Manifest manifest_;
  uint32_t checkedAtMs_ = 0;
  String step_;
  uint8_t percent_ = 0;
  String error_;
  String notice_;
  uint32_t rollbackBuild_ = 0;
  String rollbackReason_;
  NodeView nodes_[kLaneCount];
  // Latest progress report per mannequin.
  proto::OtaState nodeState_[kLaneCount] = {};
  proto::OtaError nodeError_[kLaneCount] = {};
  int16_t nodeDetail_[kLaneCount] = {};
  uint32_t nodeReportMs_[kLaneCount] = {};
  uint16_t nodeHellos_[kLaneCount] = {};
  uint8_t nodeReset_[kLaneCount] = {};  // reset reason in its latest Hello
  std::vector<String> incidents_;       // JSON objects, oldest first
};

}  // namespace tr::hub
