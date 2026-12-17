#pragma once

// Over-the-air updates for the hub and the mannequins.
//
// CI publishes manifest.json + hub.bin + web.bin + node.bin on every push to main
// (see .github/workflows/release.yml). The hub checks the manifest over the shop
// Wi-Fi now and then and tells the admin page when a newer build is out. Nothing
// is installed until staff tap Install, and only while no game is running:
//
//   1. mannequins: the hub downloads node.bin into its data partition, then asks
//      each mannequin in turn to fetch it over the hub's own Wi-Fi (node_ota.cpp);
//   2. hub firmware: streamed into the spare app slot (A/B, the running one is untouched);
//   3. web UI: downloaded to the data partition, checked, then copied over the
//      web partition;
//   4. restart. A new hub firmware is kept only once it has run healthy for a
//      minute; a crash before that boots the previous one again (confirmBoot).
//      The build being tried is written to kTryPath first, so the firmware that
//      ends up running after a rollback can tell the admin page what happened
//      (the web UI stays the new one: the page then locks itself until fixed).
//
// Every download is checked against the SHA-256 in the manifest before it is used.
// Downloads run on this class's own low-priority task; the app task only trades
// small messages with it (node requests and node progress), so a game is never held up.

#include <Arduino.h>
#include <freertos/FreeRTOS.h>

#include <atomic>
#include <functional>
#include <mutex>

#include "protocol.h"
#include "system_config.h"

namespace tr::hub {

class OtaManager {
 public:
  static constexpr const char* kNodePath = "/ota-node.bin";  // on the data partition, served to the mannequins
  static constexpr const char* kWebPath = "/ota-web.bin";
  // "<build being tried>\n<why it failed, Thai, optional>": see confirmBoot().
  static constexpr const char* kTryPath = "/ota-try.txt";

  enum class Phase : uint8_t { Idle, Checking, Installing, Restarting };

  struct NodeView {
    bool online = false;
    uint32_t build = 0;
    bool updating = false;
    uint8_t percent = 0;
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
  Status status() const;
  uint32_t revision() const { return revision_.load(); }

  // App task: what the mannequins report.
  void setNode(uint8_t node, bool online, uint32_t build);
  void onNodeStatus(uint8_t node, const proto::OtaStatusMsg& m);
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

  static void taskEntry(void* arg);
  void run();
  bool check();
  void install();
  bool updateNodes(const Manifest& m);
  bool updateNode(uint8_t node, uint32_t build);
  // One try; "" = done. `retry`: worth sending the job again.
  String updateNodeOnce(uint8_t node, uint32_t build, uint8_t attempt, bool& retry);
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
  std::atomic<uint32_t> revision_{0};
  std::atomic<uint8_t> nodeRequest_{0};
  bool supported_ = false;
  uint32_t webBuild_ = 0;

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
  uint32_t nodeReportMs_[kLaneCount] = {};
};

}  // namespace tr::hub
