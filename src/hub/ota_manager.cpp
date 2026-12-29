#include "ota_manager.h"

#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <LittleFS.h>
#include <NetworkClientSecure.h>
#include <Update.h>
#include <WiFi.h>
#include <esp_ota_ops.h>
#include <esp_partition.h>
#include <mbedtls/sha256.h>

#include <memory>

#include "cloud_config.h"
#include "hub_settings.h"
#include "node_image.h"
#include "storage.h"
#include "web_activity.h"

namespace tr::hub {

namespace {

constexpr uint32_t kTaskStack = 16384;  // a TLS handshake needs most of it
constexpr UBaseType_t kTaskPriority = 1;  // below the app task (3)
constexpr BaseType_t kCore = 0;           // the app task has core 1
constexpr uint32_t kFirstCheckMs = 90000;           // after joining the shop Wi-Fi
constexpr uint32_t kCheckEveryMs = 6UL * 3600 * 1000;
constexpr uint32_t kRetryCheckMs = 10UL * 60 * 1000;  // after a failed check
constexpr uint32_t kRepairWaitMs = 60000;             // a game is on: look again after this
constexpr uint32_t kHttpTimeoutMs = 15000;
constexpr uint32_t kNodeTimeoutMs = 6UL * 60 * 1000;  // one try: join, download (with resumes), flash
constexpr uint32_t kNodeSilentMs = 20000;            // no progress for this long = stuck
constexpr uint32_t kNodeRejoinMs = 60000;            // back online with the new build
constexpr uint8_t kNodeAttempts = 5;                 // a mannequin that drops mid-download gets the job again
constexpr uint32_t kResumableBuild = 116;            // older mannequins start again from 0% when cut...
constexpr uint8_t kOldNodeAttempts = 10;             // ...so they get more tries
constexpr uint32_t kWifiWaitMs = 60000;              // shop Wi-Fi lost while the mannequins updated
constexpr uint32_t kNodeSettleMs = 3000;             // online this long before the retry is sent
constexpr uint8_t kMaxRollbacks = 2;                 // a firmware that won't start won't start on try 5 either
constexpr size_t kMaxIncidents = 24;
constexpr uint32_t kHealthyAfterMs = 60000;
constexpr size_t kChunk = 4096;
constexpr const char* kWebLabel = "spiffs";

String hex(const uint8_t* d, size_t n) {
  static const char* digits = "0123456789abcdef";
  String s;
  s.reserve(n * 2);
  for (size_t i = 0; i < n; ++i) {
    s += digits[d[i] >> 4];
    s += digits[d[i] & 0x0F];
  }
  return s;
}

class Sha256 {
 public:
  Sha256() {
    mbedtls_sha256_init(&ctx_);
    mbedtls_sha256_starts(&ctx_, 0);
  }
  ~Sha256() { mbedtls_sha256_free(&ctx_); }
  void update(const uint8_t* d, size_t n) { mbedtls_sha256_update(&ctx_, d, n); }
  String finish() {
    uint8_t out[32];
    mbedtls_sha256_finish(&ctx_, out);
    return hex(out, sizeof(out));
  }

 private:
  mbedtls_sha256_context ctx_;
};

}  // namespace

void OtaManager::begin() {
  const esp_partition_t* running = esp_ota_get_running_partition();
  const esp_partition_t* next = esp_ota_get_next_update_partition(nullptr);
  supported_ = next != nullptr && running != nullptr && next->address != running->address;
  webBuild_ = readWebBuild();
  clearLeftovers();
  detectRollback();
  loadReport();
  Serial.printf("# OTA: hub build %lu, web build %lu, %s\n", static_cast<unsigned long>(kFirmwareBuild),
                static_cast<unsigned long>(webBuild_), supported_ ? "ready" : "no spare app slot (USB updates only)");
  // A board that can't install (the old 4 MB hub) doesn't spend RAM on TLS checks either.
  if (!supported_) return;
  xTaskCreatePinnedToCore(taskEntry, "ota", kTaskStack, this, kTaskPriority, &task_, kCore);
}

void OtaManager::clearLeftovers() {
  fs::FS& fs = storage::data();
  if (fs.exists(kNodePath)) fs.remove(kNodePath);
  if (!fs.exists(kWebPath)) return;
  // installWeb() removes this file only once the web partition is written and checked, so
  // the web UI may be incomplete even if its first page is there. Empty the file (at 2 MB
  // it leaves no room to download again) but keep it: it marks the web UI as suspect
  // until an install succeeds, also across more restarts.
  webSuspect_ = true;
  webBuild_ = 0;  // so the admin page offers the install
  fs.open(kWebPath, "w").close();
  Serial.println("# OTA: the last web UI install was cut short, it will be installed again");
}

uint32_t OtaManager::readWebBuild() {
  File f = storage::web().open("/www/build.txt", "r");
  if (!f) return 0;  // a web UI from before OTA
  const uint32_t b = static_cast<uint32_t>(f.readString().toInt());
  f.close();
  return b;
}

namespace {

// Why a trial firmware never got kept, read from how this boot started (the
// bootloader rolls back without resetting again, so the reason is the crash's).
const char* rollbackCause() {
  switch (esp_reset_reason()) {
    case ESP_RST_PANIC: return "เฟิร์มแวร์ใหม่ crash";
    case ESP_RST_INT_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_WDT: return "เฟิร์มแวร์ใหม่ค้าง (watchdog)";
    case ESP_RST_BROWNOUT: return "ไฟตก (brownout)";
    case ESP_RST_POWERON: return "ไฟดับหรือถอดปลั๊กภายใน 1 นาทีแรก";
    case ESP_RST_SW: return "hub ถูกรีสตาร์ทภายใน 1 นาทีแรก";
    default: return "ไม่ทราบสาเหตุ";
  }
}

}  // namespace

void OtaManager::detectRollback() {
  File f = storage::data().open(kTryPath, "r");
  if (!f) return;
  const uint32_t tried = static_cast<uint32_t>(f.readStringUntil('\n').toInt());
  String why = f.readStringUntil('\n');
  f.close();
  why.trim();

  esp_ota_img_states_t state;
  const bool onTrial = esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) == ESP_OK &&
                       state == ESP_OTA_IMG_PENDING_VERIFY;
  if (onTrial && tried <= kFirmwareBuild) return;  // this is the build on trial: confirmBoot decides
  // A rollback leaves the tried slot marked invalid. A USB flash resets that, so a
  // board flashed by hand after a failed update reports nothing.
  if (tried > kFirmwareBuild && esp_ota_get_last_invalid_partition() != nullptr) {
    rollbackBuild_ = tried;
    rollbackReason_ = why.length() ? why : String(rollbackCause());
    error_ = String("เฟิร์มแวร์ hub #") + tried + " ทำงานไม่ผ่านใน 1 นาทีแรก จึงย้อนกลับมาใช้ #" + kFirmwareBuild +
             " (" + rollbackReason_ + ") กดติดตั้งอีกครั้ง หรือเสียบสายอัปเดต";
    Serial.printf("# OTA: build %lu was rolled back: %s\n", static_cast<unsigned long>(tried), rollbackReason_.c_str());
    return;  // kept until the next install, so it survives restarts
  }
  storage::data().remove(kTryPath);  // stale
}

void OtaManager::clearRollback() {
  rollbackBuild_ = 0;
  rollbackReason_ = "";
  storage::data().remove(kTryPath);
}

void OtaManager::requestCheck() {
  checkRequested_ = true;
  if (task_ != nullptr) xTaskNotifyGive(task_);
}

bool OtaManager::requestInstall(String& why) {
  std::lock_guard<std::mutex> lock(mutex_);
  if (!supported_) {
    why = "บอร์ด hub นี้ไม่มีพื้นที่สำหรับอัปเดตไร้สาย";
  } else if (phase_.load() != Phase::Idle) {
    why = "กำลังตรวจสอบหรืออัปเดตอยู่";
  } else if (!manifest_.ok) {
    why = "ยังไม่ได้ตรวจสอบเวอร์ชันล่าสุด";
  } else if (WiFi.status() != WL_CONNECTED) {
    why = "hub ยังไม่ได้ต่อ WiFi ร้าน";
  } else {
    installRequested_ = true;
    phase_ = Phase::Installing;  // claimed now, so the app sees busy() straight away
    error_ = "";
    notice_ = "";
    for (NodeView& n : nodes_) n.failed = diag::OtaCause::None;
    reportDirty_ = true;
    clearRollback();
    bump();
    if (task_ != nullptr) xTaskNotifyGive(task_);
    return true;
  }
  return false;
}

OtaManager::Status OtaManager::status() const {
  Status s;
  s.supported = supported_;
  s.wifi = WiFi.status() == WL_CONNECTED;
  s.hubBuild = kFirmwareBuild;
  s.webBuild = webBuild_;
  s.phase = phase_.load();
  std::lock_guard<std::mutex> lock(mutex_);
  s.checked = manifest_.ok;
  s.checkedAgoS = manifest_.ok ? (millis() - checkedAtMs_) / 1000 : 0;
  s.latestBuild = manifest_.build;
  s.commit = manifest_.commit;
  s.message = manifest_.message;
  s.date = manifest_.date;
  s.step = step_;
  s.percent = percent_;
  s.error = error_;
  s.notice = notice_;
  s.rollbackBuild = rollbackBuild_;
  s.rollbackReason = rollbackReason_;
  for (uint8_t i = 0; i < kLaneCount; ++i) s.nodes[i] = nodes_[i];
  return s;
}

void OtaManager::setNode(uint8_t node, bool online, uint32_t build, int8_t rssi) {
  if (!isMannequinNodeId(node)) return;
  std::lock_guard<std::mutex> lock(mutex_);
  NodeView& n = nodes_[nodeIdToLane(node)];
  n.rssi = rssi;
  if (n.failed != diag::OtaCause::None && online && build >= n.wanted) {
    n.failed = diag::OtaCause::None;  // it has it after all (late, or over USB)
    reportDirty_ = true;
    bump();
  }
  if (n.online == online && n.build == build) return;
  n.online = online;
  n.build = build;
  bump();
}

void OtaManager::onNodeStatus(uint8_t node, const proto::OtaStatusMsg& m) {
  if (!isMannequinNodeId(node)) return;
  const uint8_t i = nodeIdToLane(node);
  std::lock_guard<std::mutex> lock(mutex_);
  nodeState_[i] = m.state;
  nodeError_[i] = m.error;
  nodeDetail_[i] = m.detail;
  nodeReportMs_[i] = millis();
  // A failure report carries 0: keep how far it had got.
  if (m.state != proto::OtaState::Failed && nodes_[i].percent != m.percent) {
    nodes_[i].percent = m.percent;
    bump();
  }
}

void OtaManager::onNodeHello(uint8_t node, uint32_t build, uint8_t resetReason) {
  if (!isMannequinNodeId(node)) return;
  const uint8_t i = nodeIdToLane(node);
  std::lock_guard<std::mutex> lock(mutex_);
  nodes_[i].online = true;
  nodes_[i].build = build;  // together with the count, or a try could see one without the other
  nodeReset_[i] = resetReason;
  ++nodeHellos_[i];
}

bool OtaManager::takeIncident(String& json) {
  if (busy()) return false;
  std::lock_guard<std::mutex> lock(mutex_);
  if (incidents_.empty()) return false;
  json = incidents_.front();
  incidents_.erase(incidents_.begin());
  reportDirty_ = true;
  return true;
}

void OtaManager::loadReport() {
  File f = storage::data().open(kReportPath, "r");
  if (!f) return;
  JsonDocument doc;
  const DeserializationError err = deserializeJson(doc, f);
  f.close();
  if (err) return;
  std::lock_guard<std::mutex> lock(mutex_);
  for (JsonObjectConst o : doc["failed"].as<JsonArrayConst>()) {
    const uint8_t node = o["node"] | 0;
    const uint8_t cause = o["cause"] | 0;
    if (!isMannequinNodeId(node) || cause > static_cast<uint8_t>(diag::OtaCause::TooSlow)) continue;
    NodeView& n = nodes_[nodeIdToLane(node)];
    n.failed = static_cast<diag::OtaCause>(cause);
    n.failedPercent = o["percent"] | 0;
    n.attempts = o["attempts"] | 0;
    n.wanted = o["wanted"] | 0UL;
  }
  for (JsonVariantConst v : doc["incidents"].as<JsonArrayConst>()) {
    if (incidents_.size() < kMaxIncidents) incidents_.push_back(v.as<String>());
  }
}

void OtaManager::saveReport() {
  reportDirty_ = false;
  JsonDocument doc;
  bool any = false;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    for (uint8_t i = 0; i < kLaneCount; ++i) {
      const NodeView& n = nodes_[i];
      if (n.failed == diag::OtaCause::None) continue;
      JsonObject o = doc["failed"].add<JsonObject>();
      o["node"] = laneToNodeId(i);
      o["cause"] = static_cast<uint8_t>(n.failed);
      o["percent"] = n.failedPercent;
      o["attempts"] = n.attempts;
      o["wanted"] = n.wanted;
      any = true;
    }
    for (const String& s : incidents_) {
      doc["incidents"].add(s);
      any = true;
    }
  }
  if (!any) {
    if (storage::data().exists(kReportPath)) storage::data().remove(kReportPath);
    return;
  }
  File f = storage::data().open(kReportPath, "w");
  if (!f) return;
  serializeJson(doc, f);
  f.close();
}

void OtaManager::noteAttempt(uint8_t node, uint8_t attempt, diag::OtaCause cause, uint8_t apClients) {
  const uint8_t i = nodeIdToLane(node);
  JsonDocument e;
  e["kind"] = "ota_node";
  e["node"] = node;
  e["attempt"] = attempt;
  e["cause"] = diag::toString(cause);
  e["clients"] = apClients;
  std::lock_guard<std::mutex> lock(mutex_);
  e["percent"] = nodes_[i].percent;
  e["node_build"] = nodes_[i].build;
  e["rssi"] = nodes_[i].rssi;
  e["target"] = manifest_.build;
  if (nodeDetail_[i] != 0) e["detail"] = nodeDetail_[i];
  String json;
  serializeJson(e, json);
  Serial.printf("# OTA: %s\n", json.c_str());
  if (incidents_.size() >= kMaxIncidents) incidents_.erase(incidents_.begin());
  incidents_.push_back(json);
  reportDirty_ = true;
}

void OtaManager::noteInstall(const char* result, uint32_t build, uint8_t left) {
  JsonDocument e;
  e["kind"] = "ota";
  e["result"] = result;
  e["target"] = build;
  e["from"] = kFirmwareBuild;  // `build` is the one that uploads this, perhaps the new one
  e["left"] = left;
  std::lock_guard<std::mutex> lock(mutex_);
  if (error_.length()) e["error"] = error_;
  String json;
  serializeJson(e, json);
  if (incidents_.size() >= kMaxIncidents) incidents_.erase(incidents_.begin());
  incidents_.push_back(json);
  reportDirty_ = true;
}

uint8_t OtaManager::takeNodeRequest() { return nodeRequest_.exchange(0); }

void OtaManager::nodeImage(uint32_t& build, uint32_t& size, char (&md5)[33]) const {
  std::lock_guard<std::mutex> lock(mutex_);
  build = manifest_.build;
  size = manifest_.node.size;
  memset(md5, 0, sizeof(md5));
  strncpy(md5, manifest_.node.md5.c_str(), sizeof(md5) - 1);
}

void OtaManager::confirmBoot(bool storageOk, bool radioOk, uint32_t nowMs) {
  static bool checked = false;
  static bool pending = false;
  if (!checked) {
    checked = true;
    esp_ota_img_states_t state;
    pending = esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) == ESP_OK &&
              state == ESP_OTA_IMG_PENDING_VERIFY;
    if (pending) Serial.println("# OTA: new hub firmware on trial for a minute");
  }
  if (!pending || nowMs < kHealthyAfterMs) return;
  pending = false;
  if (storageOk && radioOk) {
    esp_ota_mark_app_valid_cancel_rollback();
    storage::data().remove(kTryPath);
    Serial.println("# OTA: new hub firmware kept");
  } else {
    // Leave the reason for the firmware we go back to (best effort: storage may be the problem).
    if (File f = storage::data().open(kTryPath, "w")) {
      f.printf("%lu\n%s\n", static_cast<unsigned long>(kFirmwareBuild),
               !radioOk ? "เฟิร์มแวร์ใหม่เปิดวิทยุคุยกับหุ่นไม่ได้" : "เฟิร์มแวร์ใหม่บันทึกข้อมูลลงบอร์ดไม่ได้");
      f.close();
    }
    Serial.println("# OTA: new hub firmware unhealthy, going back to the previous one");
    esp_ota_mark_app_invalid_rollback_and_reboot();
  }
}

void OtaManager::setStep(const String& step, uint8_t percent) {
  {
    std::lock_guard<std::mutex> lock(mutex_);
    step_ = step;
    percent_ = percent;
  }
  Serial.printf("# OTA: %s\n", step.c_str());
  bump();
}

void OtaManager::setPercent(uint8_t percent) {
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (percent_ == percent) return;
    percent_ = percent;
  }
  bump();
}

void OtaManager::fail(const String& error) {
  {
    std::lock_guard<std::mutex> lock(mutex_);
    error_ = error;
    step_ = "";
    percent_ = 0;
  }
  Serial.printf("# OTA failed: %s\n", error.c_str());
  bump();
}

void OtaManager::taskEntry(void* arg) { static_cast<OtaManager*>(arg)->run(); }

void OtaManager::run() {
  uint32_t nextCheckMs = 0;  // 0 = not scheduled yet (waiting for Wi-Fi)
  for (;;) {
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(1000));
    const uint32_t nowMs = millis();
    const bool wifi = WiFi.status() == WL_CONNECTED;
    if (reportDirty_.load()) saveReport();

    if (installRequested_.exchange(false)) {
      install();
      nextCheckMs = millis() + kRetryCheckMs;
      continue;
    }
    if (!wifi) {
      nextCheckMs = 0;
      if (checkRequested_.exchange(false)) fail("hub ยังไม่ได้ต่อ WiFi ร้าน (เปิดได้ที่หัวข้อดูออนไลน์)");
      continue;
    }
    if (nextCheckMs == 0) nextCheckMs = nowMs + kFirstCheckMs;
    const bool due = static_cast<int32_t>(nowMs - nextCheckMs) >= 0;
    if (checkRequested_.exchange(false) || due) {
      const bool ok = check();
      nextCheckMs = millis() + (ok ? kCheckEveryMs : kRetryCheckMs);
      Manifest m;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        m = manifest_;
      }
      // A web UI wiped by an interrupted update repairs itself as soon as it can. One that
      // may only be incomplete waits for a manifest that matches this firmware: a newer web
      // UI would lock the page.
      const bool repair = !storage::webReady() || (webSuspect_ && m.build == kFirmwareBuild);
      if (ok && repair && gameActive_.load()) {
        nextCheckMs = millis() + kRepairWaitMs;
      } else if (ok && supported_ && repair && phase_.load() == Phase::Idle) {
        phase_ = Phase::Installing;
        bump();
        if (installWeb(m.web)) {
          phase_ = Phase::Restarting;
          setStep("ติดตั้งหน้าเว็บแล้ว กำลังรีสตาร์ท");
          delay(2000);
          ESP.restart();
        }
        phase_ = Phase::Idle;
        bump();
      }
    }
  }
}

bool OtaManager::check() {
  if (phase_.load() != Phase::Idle) return false;
  phase_ = Phase::Checking;
  bump();
  NetworkClientSecure tls;
  tls.setCACert(cloud::kRootCa);
  HTTPClient http;
  http.setTimeout(kHttpTimeoutMs);
  http.useHTTP10(true);  // plain Content-Length body: no chunk headers mixed into the firmware
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
  const String url = String(cloud::kOtaBaseUrl) + "manifest.json?b=" + kFirmwareBuild;
  bool ok = false;
  String error;
  if (!http.begin(tls, url)) {
    error = "เปิดการเชื่อมต่อไม่ได้";
  } else {
    const int code = http.GET();
    if (code != HTTP_CODE_OK) {
      error = code == HTTP_CODE_NOT_FOUND ? String("ยังไม่มีเวอร์ชันที่เผยแพร่ (deploy main ก่อน)")
                                          : String("ตรวจเวอร์ชันไม่สำเร็จ: ") + HTTPClient::errorToString(code);
    } else {
      JsonDocument doc;
      Manifest m;
      if (deserializeJson(doc, http.getString()) == DeserializationError::Ok && doc["build"].is<uint32_t>()) {
        m.build = doc["build"];
        m.commit = doc["commit"] | "";
        m.message = doc["message"] | "";
        m.date = doc["date"] | "";
        auto part = [&](const char* key, Part& p) {
          JsonObjectConst o = doc[key];
          p.url = String(cloud::kOtaBaseUrl) + (o["url"] | "");
          p.size = o["size"] | 0;
          p.sha256 = o["sha256"] | "";
          p.md5 = o["md5"] | "";
          return p.size > 0 && p.sha256.length() == 64;
        };
        m.ok = part("hub", m.hub) && part("web", m.web) && part("node", m.node) && m.node.md5.length() == 32;
      }
      if (m.ok) {
        std::lock_guard<std::mutex> lock(mutex_);
        manifest_ = m;
        checkedAtMs_ = millis();
        error_ = "";
        ok = true;
      } else {
        error = "ไฟล์เวอร์ชันล่าสุดอ่านไม่ได้";
      }
    }
    http.end();
  }
  phase_ = Phase::Idle;
  if (!ok) {
    fail(error);
  } else {
    Serial.printf("# OTA: latest build %lu (%s)\n", static_cast<unsigned long>(manifest_.build), manifest_.commit.c_str());
    bump();
  }
  return ok;
}

void OtaManager::install() {
  Manifest m;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    m = manifest_;
  }
  phase_ = Phase::Installing;
  bump();

  const bool hubNeeds = kFirmwareBuild < m.build;
  const bool webNeeds = webBuild_ < m.build || !storage::webReady();
  uint8_t left = 0;
  // Mannequins that could not be updated don't stop the rest: the new hub build is often
  // the very thing that gets them through next time.
  bool ok = updateNodes(m, left);
  saveReport();  // the steps below can restart the hub

  // The cloud task held off rejoining while the mannequins downloaded: give it time now.
  if (ok && (hubNeeds || webNeeds) && WiFi.status() != WL_CONNECTED) {
    setStep("รอ hub ต่อ WiFi ร้าน");
    for (const uint32_t start = millis(); WiFi.status() != WL_CONNECTED && millis() - start < kWifiWaitMs;) delay(250);
  }

  // The hub last: it serves the mannequins their file, and restarts at the end.
  if (ok && hubNeeds) ok = installHub(m.hub);
  if (ok && webNeeds) {
    ok = installWeb(m.web);
    // Don't boot a new firmware against the old web UI: stay on the running one.
    if (!ok && hubNeeds) esp_ota_set_boot_partition(esp_ota_get_running_partition());
  }

  if (ok && hubNeeds) {
    // Read back after a rollback by whichever firmware runs then (detectRollback).
    if (File f = storage::data().open(kTryPath, "w")) {
      f.printf("%lu\n", static_cast<unsigned long>(m.build));
      f.close();
    }
  }
  noteInstall(!ok ? "failed" : left != 0 ? "partial" : "ok", m.build, left);
  saveReport();
  if (ok && (hubNeeds || webNeeds)) {
    phase_ = Phase::Restarting;
    setStep("ติดตั้งเสร็จ กำลังรีสตาร์ท hub", 100);
    delay(3000);  // let the admin page hear it
    ESP.restart();
  }
  if (ok && left == 0) setStep("อัปเดตครบแล้ว", 100);
  else if (ok) setStep("");  // the page lists the mannequins left behind
  phase_ = Phase::Idle;
  bump();
}

bool OtaManager::updateNodes(const Manifest& m, uint8_t& left) {
  uint8_t todo[kLaneCount];
  uint8_t count = 0;
  String preOta, offline;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    for (uint8_t i = 0; i < kLaneCount; ++i) {
      const NodeView& n = nodes_[i];
      const String id = String(i + 1);
      if (!n.online) {
        offline += (offline.length() ? ", " : "") + id;
      } else if (n.build >= m.build) {
        continue;
      } else if (n.build == 0) {
        preOta += (preOta.length() ? ", " : "") + id;  // firmware from before OTA can't take it
      } else {
        todo[count++] = laneToNodeId(i);
      }
    }
    notice_ = "";
    if (preOta.length()) notice_ += "หุ่น " + preOta + " ยังเป็นเฟิร์มแวร์รุ่นก่อน OTA ต้องเสียบสายอัปเดตครั้งแรก ";
    if (offline.length()) notice_ += "หุ่น " + offline + " ไม่ออนไลน์ จึงข้ามไป กดติดตั้งอีกครั้งเมื่อหุ่นออนไลน์";
  }
  if (count == 0) return true;

  if (!downloadToFile(m.node, kNodePath, "ดาวน์โหลดเฟิร์มแวร์หุ่น")) return false;
  if (!node_image::stage(kNodePath)) {
    storage::data().remove(kNodePath);
    fail("เปิดไฟล์เฟิร์มแวร์หุ่นที่ดาวน์โหลดไว้ไม่ได้");
    return false;
  }
  for (uint8_t k = 0; k < count; ++k) {
    updatingNode_ = todo[k];
    if (!updateNode(todo[k], m.build)) ++left;
    updatingNode_ = 0;
  }
  node_image::drop();
  storage::data().remove(kNodePath);
  return true;
}

bool OtaManager::updateNode(uint8_t node, uint32_t build) {
  // A mannequin that drops off mid-download (Wi-Fi blip, power dip) still runs its old
  // firmware: wait for it to come back and send it the job again.
  const uint8_t i = nodeIdToLane(node);
  const String who = String("หุ่น ") + node;
  uint8_t rollbacks = 0;
  uint8_t attempts;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    attempts = nodes_[i].build < kResumableBuild ? kOldNodeAttempts : kNodeAttempts;
  }
  for (uint8_t attempt = 1;; ++attempt) {
    uint16_t hellosBefore;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      hellosBefore = nodeHellos_[i];
    }
    diag::OtaEvidence e = tryNode(node, build, attempt, attempts);
    e.apMax = kMaxApClients;
    e.apClients = static_cast<uint8_t>(WiFi.softAPgetStationNum());
    bool back = true;
    if (!e.newBuild) {
      const diag::OtaCause soFar = diag::otaCause(e);
      if (attempt < attempts && soFar != diag::OtaCause::NoSpace) {
        setStep(who + ": " + diag::describe(soFar) + " รอหุ่นกลับมาแล้วลองใหม่ (" + (attempt + 1) + "/" + attempts + ")");
      }
      // Wait even after the last try: only its Hello tells why it went away.
      if (soFar != diag::OtaCause::NoSpace) back = waitForNode(node, build);
      std::lock_guard<std::mutex> lock(mutex_);
      e.newBuild = nodes_[i].build >= build;
      e.restarted = nodeHellos_[i] != hellosBefore;
      e.resetReason = nodeReset_[i];
      e.online = nodes_[i].online;
    }
    const diag::OtaCause cause = diag::otaCause(e);
    noteAttempt(node, attempt, cause, e.apClients);
    if (cause == diag::OtaCause::RolledBack) ++rollbacks;
    const bool again = back && attempt < attempts && rollbacks < kMaxRollbacks && diag::canRetry(cause);
    if (again) continue;

    std::lock_guard<std::mutex> lock(mutex_);
    NodeView& n = nodes_[i];
    n.updating = false;
    n.failed = cause;
    n.failedPercent = n.percent;
    n.attempts = attempt;
    n.wanted = build;
    reportDirty_ = true;
    bump();
    return cause == diag::OtaCause::None;
  }
}

bool OtaManager::waitForNode(uint8_t node, uint32_t build) {
  const uint8_t i = nodeIdToLane(node);
  const uint32_t start = millis();
  uint32_t onlineSince = 0;
  for (;;) {
    delay(250);
    bool online;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      online = nodes_[i].online;
      if (online && nodes_[i].build >= build) return true;
    }
    const uint32_t now = millis();
    // Settled: right after a restart it is still saying Hello.
    if (!online) onlineSince = 0;
    else if (onlineSince == 0) onlineSince = now | 1u;
    if (onlineSince != 0 && static_cast<int32_t>(now - onlineSince) >= static_cast<int32_t>(kNodeSettleMs)) return true;
    if (now - start > kNodeRejoinMs) return false;
  }
}

diag::OtaEvidence OtaManager::tryNode(uint8_t node, uint32_t build, uint8_t attempt, uint8_t attempts) {
  const uint8_t i = nodeIdToLane(node);
  const String who = String("หุ่น ") + node;
  uint16_t hellos;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    nodeState_[i] = proto::OtaState::Joining;
    nodeError_[i] = proto::OtaError::None;
    nodeDetail_[i] = 0;
    nodeReportMs_[i] = millis();
    hellos = nodeHellos_[i];
    nodes_[i].updating = true;
    nodes_[i].percent = 0;
  }
  setStep("อัปเดต" + who + (attempt == 1 ? String() : String(" (ครั้งที่ ") + attempt + "/" + attempts + ")"));
  nodeRequest_ = node;  // the app task sends the OtaMsg

  const uint32_t start = millis();
  diag::OtaEvidence e;
  for (;;) {
    delay(250);
    proto::OtaState state;
    uint32_t lastReport;
    uint8_t pct;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      state = nodeState_[i];
      e.error = nodeError_[i];
      lastReport = nodeReportMs_[i];
      pct = nodes_[i].percent;
      e.online = nodes_[i].online;
      e.newBuild = e.online && nodes_[i].build >= build;
      e.restarted = nodeHellos_[i] != hellos;
      e.resetReason = nodeReset_[i];
    }
    const uint32_t now = millis();
    setPercent(pct);
    // What it runs now decides, not what it said: its "done" report can get lost.
    if (e.newBuild || e.restarted) {
      if (!e.newBuild && state == proto::OtaState::Done) e.installed = true;
      return e;
    }
    if (state == proto::OtaState::Failed) return e;
    if (state == proto::OtaState::Done) {
      if (!e.installed) {
        e.installed = true;
        setStep(who + " ติดตั้งแล้ว รอเปิดเครื่องใหม่", 100);
      }
      if (now - lastReport > kNodeRejoinMs) return e;
    } else if (now - lastReport > kNodeSilentMs) {
      return e;
    } else if (now - start > kNodeTimeoutMs) {
      e.timedOut = true;
      return e;
    }
  }
}

bool OtaManager::download(const Part& p, const char* step,
                          const std::function<bool(const uint8_t*, size_t)>& sink) {
  setStep(step);
  NetworkClientSecure tls;
  tls.setCACert(cloud::kRootCa);
  HTTPClient http;
  http.setTimeout(kHttpTimeoutMs);
  http.useHTTP10(true);  // plain Content-Length body: no chunk headers mixed into the firmware
  if (!http.begin(tls, p.url)) {
    fail(String(step) + ": เปิดการเชื่อมต่อไม่ได้");
    return false;
  }
  const int code = http.GET();
  if (code != HTTP_CODE_OK || http.getSize() != static_cast<int>(p.size)) {
    fail(String(step) + ": ดาวน์โหลดไม่สำเร็จ (" + (code == HTTP_CODE_OK ? String("ขนาดไม่ตรง") : HTTPClient::errorToString(code)) + ")");
    http.end();
    return false;
  }
  NetworkClient* stream = http.getStreamPtr();
  std::unique_ptr<uint8_t[]> buf(new (std::nothrow) uint8_t[kChunk]);
  if (!buf) {
    fail(String(step) + ": หน่วยความจำไม่พอ");
    http.end();
    return false;
  }
  Sha256 sha;
  size_t done = 0;
  uint32_t lastByteMs = millis();
  while (done < p.size) {
    const size_t avail = stream->available();
    if (avail == 0) {
      if (!stream->connected() || millis() - lastByteMs > kHttpTimeoutMs) break;
      delay(5);
      continue;
    }
    const int got = stream->readBytes(buf.get(), std::min<size_t>(std::min<size_t>(avail, kChunk), p.size - done));
    if (got <= 0) continue;
    lastByteMs = millis();
    sha.update(buf.get(), static_cast<size_t>(got));
    if (!sink(buf.get(), static_cast<size_t>(got))) {
      http.end();
      fail(String(step) + ": เขียนลงหน่วยความจำไม่สำเร็จ");
      return false;
    }
    done += static_cast<size_t>(got);
    setPercent(static_cast<uint8_t>(done * 100 / p.size));
  }
  http.end();
  if (done != p.size) {
    fail(String(step) + ": การดาวน์โหลดขาดกลางทาง");
    return false;
  }
  if (sha.finish() != p.sha256) {
    fail(String(step) + ": ไฟล์ไม่ตรงกับที่เผยแพร่ (checksum ผิด)");
    return false;
  }
  return true;
}

bool OtaManager::downloadToFile(const Part& p, const char* path, const char* step) {
  fs::FS& fs = storage::data();
  if (fs.exists(path)) fs.remove(path);  // an earlier try must not count against the space
  const storage::Usage u = storage::dataUsage();
  if (u.total < u.used + p.size + 64 * 1024) {
    fail(String(step) + ": พื้นที่ในบอร์ดไม่พอ");
    return false;
  }
  File f = fs.open(path, "w");
  if (!f) {
    fail(String(step) + ": เปิดไฟล์ชั่วคราวไม่ได้");
    return false;
  }
  const bool ok = download(p, step, [&](const uint8_t* d, size_t n) { return f.write(d, n) == n; });
  f.close();
  if (!ok) fs.remove(path);
  return ok;
}

bool OtaManager::installHub(const Part& p) {
  if (!Update.begin(p.size, U_FLASH)) {
    fail("เริ่มเขียนเฟิร์มแวร์ hub ไม่ได้");
    return false;
  }
  const bool ok = download(p, "ดาวน์โหลดเฟิร์มแวร์ hub",
                           [](const uint8_t* d, size_t n) { return Update.write(const_cast<uint8_t*>(d), n) == n; });
  if (!ok) {
    Update.abort();
    return false;
  }
  if (!Update.end()) {  // checks the image and makes it the next boot
    fail(String("เฟิร์มแวร์ hub ใช้ไม่ได้: ") + Update.errorString());
    return false;
  }
  return true;
}

bool OtaManager::installWeb(const Part& p) {
  if (!downloadToFile(p, kWebPath, "ดาวน์โหลดหน้าเว็บ")) {
    if (webSuspect_) storage::data().open(kWebPath, "w").close();  // still suspect after a restart
    return false;
  }
  const bool ok = writeWebPartition(kWebPath, p);
  storage::data().remove(kWebPath);
  return ok;
}

bool OtaManager::writeWebPartition(const char* path, const Part& p) {
  const esp_partition_t* part =
      esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, kWebLabel);
  if (part == nullptr || p.size > part->size) {
    fail("ไม่พบพื้นที่หน้าเว็บ หรือไฟล์ใหญ่เกิน");
    return false;
  }
  File f = storage::data().open(path, "r");
  if (!f || f.size() != p.size) {
    fail("ไฟล์หน้าเว็บที่ดาวน์โหลดไว้หายไป");
    return false;
  }
  setStep("ติดตั้งหน้าเว็บ (ห้ามปิดเครื่อง)");
  // From here until the restart the web UI is gone: phones get a short "updating" page.
  gWebLocked = true;
  delay(500);  // let requests in flight finish
  LittleFS.end();

  // The image is trimmed of its trailing free space: erase all, then write what we have.
  bool ok = esp_partition_erase_range(part, 0, part->size) == ESP_OK;
  std::unique_ptr<uint8_t[]> buf(new (std::nothrow) uint8_t[kChunk]);
  ok = ok && buf;
  Sha256 sha;
  size_t off = 0;
  while (ok && off < p.size) {
    const size_t n = f.read(buf.get(), std::min<size_t>(kChunk, p.size - off));
    if (n == 0) {
      ok = false;
      break;
    }
    ok = esp_partition_write(part, off, buf.get(), n) == ESP_OK;
    off += n;
    setPercent(static_cast<uint8_t>(off * 100 / p.size));
  }
  f.close();
  // Read it back: what is in flash now must be exactly what was published.
  for (size_t at = 0; ok && at < p.size;) {
    const size_t n = std::min<size_t>(kChunk, p.size - at);
    ok = esp_partition_read(part, at, buf.get(), n) == ESP_OK;
    if (ok) sha.update(buf.get(), n);
    at += n;
  }
  if (ok && sha.finish() != p.sha256) ok = false;
  if (!ok) {
    // The restart that follows retries it (see run(): a missing web UI repairs itself).
    fail("เขียนหน้าเว็บไม่สำเร็จ hub จะลองใหม่เองหลังรีสตาร์ท");
    uint8_t left = 0;
    for (const NodeView& n : status().nodes) left += n.failed != diag::OtaCause::None;
    noteInstall("failed", status().latestBuild, left);
    saveReport();
    phase_ = Phase::Restarting;
    delay(2000);
    ESP.restart();
  }
  return true;
}

}  // namespace tr::hub

// Arduino would otherwise accept a fresh update as soon as it boots; the app's
// OtaManager::confirmBoot() decides instead, after a minute of healthy running.
extern "C" bool verifyRollbackLater() { return true; }
