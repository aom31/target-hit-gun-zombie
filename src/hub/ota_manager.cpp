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
constexpr uint32_t kHttpTimeoutMs = 15000;
constexpr uint32_t kNodeTimeoutMs = 4UL * 60 * 1000;  // one mannequin: join, download, flash
constexpr uint32_t kNodeSilentMs = 20000;            // no progress for this long = stuck
constexpr uint32_t kNodeRejoinMs = 60000;            // back online with the new build
constexpr uint8_t kNodeAttempts = 3;                 // a mannequin that drops mid-download gets the job again
constexpr uint32_t kNodeSettleMs = 3000;             // online this long before the retry is sent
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

const char* nodeErrorText(proto::OtaError e) {
  switch (e) {
    case proto::OtaError::Busy: return "หุ่นกำลังอัปเดตอยู่แล้ว";
    case proto::OtaError::NoSpace: return "หุ่นไม่มีที่ว่างสำหรับเฟิร์มแวร์ใหม่ (ต้องเสียบสายแฟลชตาราง partition ใหม่)";
    case proto::OtaError::Join: return "หุ่นต่อ WiFi ของ hub ไม่ได้ (มือถือต่อเต็มหรือสัญญาณอ่อน?)";
    case proto::OtaError::Http: return "หุ่นดาวน์โหลดจาก hub ไม่สำเร็จ";
    case proto::OtaError::Write: return "หุ่นเขียนเฟิร์มแวร์ไม่สำเร็จ";
    case proto::OtaError::Checksum: return "ไฟล์ที่หุ่นได้รับเสียหาย";
    case proto::OtaError::None: break;
  }
  return "ไม่ทราบสาเหตุ";
}

}  // namespace

void OtaManager::begin() {
  const esp_partition_t* running = esp_ota_get_running_partition();
  const esp_partition_t* next = esp_ota_get_next_update_partition(nullptr);
  supported_ = next != nullptr && running != nullptr && next->address != running->address;
  webBuild_ = readWebBuild();
  detectRollback();
  Serial.printf("# OTA: hub build %lu, web build %lu, %s\n", static_cast<unsigned long>(kFirmwareBuild),
                static_cast<unsigned long>(webBuild_), supported_ ? "ready" : "no spare app slot (USB updates only)");
  // A board that can't install (the old 4 MB hub) doesn't spend RAM on TLS checks either.
  if (!supported_) return;
  xTaskCreatePinnedToCore(taskEntry, "ota", kTaskStack, this, kTaskPriority, &task_, kCore);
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

void OtaManager::setNode(uint8_t node, bool online, uint32_t build) {
  if (!isMannequinNodeId(node)) return;
  std::lock_guard<std::mutex> lock(mutex_);
  NodeView& n = nodes_[nodeIdToLane(node)];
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
  nodeReportMs_[i] = millis();
  if (nodes_[i].percent != m.percent) {
    nodes_[i].percent = m.percent;
    bump();
  }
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
      // A web UI wiped by an interrupted update repairs itself as soon as it can.
      if (ok && supported_ && !storage::webReady() && phase_.load() == Phase::Idle) {
        Manifest m;
        {
          std::lock_guard<std::mutex> lock(mutex_);
          m = manifest_;
        }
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
  bool ok = updateNodes(m);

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
  if (ok && (hubNeeds || webNeeds)) {
    phase_ = Phase::Restarting;
    setStep("ติดตั้งเสร็จ กำลังรีสตาร์ท hub", 100);
    delay(3000);  // let the admin page hear it
    ESP.restart();
  }
  if (ok) setStep("อัปเดตครบแล้ว", 100);
  phase_ = Phase::Idle;
  bump();
}

bool OtaManager::updateNodes(const Manifest& m) {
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
  bool ok = true;
  for (uint8_t k = 0; k < count && ok; ++k) ok = updateNode(todo[k], m.build);
  storage::data().remove(kNodePath);
  return ok;
}

bool OtaManager::updateNode(uint8_t node, uint32_t build) {
  // A mannequin that drops off mid-download (Wi-Fi blip, power dip) still runs its old
  // firmware: wait for it to come back and send it the job again, rather than ending the
  // whole install (which also left the hub and the remaining mannequins un-updated).
  const uint8_t i = nodeIdToLane(node);
  for (uint8_t attempt = 1;; ++attempt) {
    bool retry = false;
    const String error = updateNodeOnce(node, build, attempt, retry);
    if (error.length() == 0) return true;
    Serial.printf("# OTA: node %u attempt %u failed: %s\n", node, attempt, error.c_str());
    if (!retry || attempt >= kNodeAttempts) {
      fail(attempt > 1 ? error + " (ลองแล้ว " + attempt + " ครั้ง)" : error);
      return false;
    }
    setStep(String("หุ่น ") + node + " หลุดระหว่างอัปเดต รอหุ่นกลับมาแล้วลองใหม่ (" + (attempt + 1) + "/" +
            kNodeAttempts + ")");
    // Back online, and settled: right after a restart it is still saying Hello.
    const uint32_t waitStart = millis();
    uint32_t onlineSince = 0;
    for (;;) {
      delay(250);
      bool online;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        online = nodes_[i].online;
      }
      const uint32_t now = millis();
      if (!online) onlineSince = 0;
      else if (onlineSince == 0) onlineSince = now;
      if (onlineSince != 0 && now - onlineSince >= kNodeSettleMs) break;
      if (now - waitStart > kNodeRejoinMs) {
        fail(error + " และหุ่นไม่กลับมาออนไลน์ให้ลองใหม่");
        return false;
      }
    }
  }
}

String OtaManager::updateNodeOnce(uint8_t node, uint32_t build, uint8_t attempt, bool& retry) {
  const uint8_t i = nodeIdToLane(node);
  {
    std::lock_guard<std::mutex> lock(mutex_);
    nodeState_[i] = proto::OtaState::Joining;
    nodeError_[i] = proto::OtaError::None;
    nodeReportMs_[i] = millis();
    nodes_[i].updating = true;
    nodes_[i].percent = 0;
  }
  setStep(attempt == 1 ? String("อัปเดตหุ่น ") + node
                       : String("อัปเดตหุ่น ") + node + " (ครั้งที่ " + attempt + "/" + kNodeAttempts + ")");
  nodeRequest_ = node;  // the app task sends the OtaMsg

  const uint32_t start = millis();
  String error;
  bool done = false;
  retry = true;
  while (error.length() == 0) {
    delay(250);
    proto::OtaState state;
    proto::OtaError err;
    uint32_t lastReport, nodeBuild;
    bool online;
    uint8_t pct;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      state = nodeState_[i];
      err = nodeError_[i];
      lastReport = nodeReportMs_[i];
      nodeBuild = nodes_[i].build;
      online = nodes_[i].online;
      pct = nodes_[i].percent;
    }
    const uint32_t now = millis();
    setPercent(pct);
    if (state == proto::OtaState::Failed) {
      error = String("หุ่น ") + node + ": " + nodeErrorText(err);
      // No room for the image will not change on a second try.
      retry = err != proto::OtaError::NoSpace;
    } else if (state == proto::OtaState::Done) {
      if (!done) {
        done = true;
        setStep(String("หุ่น ") + node + " ติดตั้งแล้ว รอเปิดเครื่องใหม่", 100);
      }
      if (online && nodeBuild >= build) break;  // back with the new firmware
      if (now - lastReport > kNodeRejoinMs) {
        // Flashed but not back: sending the job again cannot help.
        error = String("หุ่น ") + node + " ไม่กลับมาออนไลน์หลังอัปเดต";
        retry = false;
      }
    } else if (now - lastReport > kNodeSilentMs) {
      error = String("หุ่น ") + node + " ไม่ตอบระหว่างอัปเดต (หุ่นยังเป็นเฟิร์มแวร์เดิม)";
    } else if (now - start > kNodeTimeoutMs) {
      error = String("หุ่น ") + node + " อัปเดตนานเกินไป";
    }
  }
  {
    std::lock_guard<std::mutex> lock(mutex_);
    nodes_[i].updating = false;
  }
  return error;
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
  const storage::Usage u = storage::dataUsage();
  if (u.total < u.used + p.size + 64 * 1024) {
    fail(String(step) + ": พื้นที่ในบอร์ดไม่พอ");
    return false;
  }
  fs::FS& fs = storage::data();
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
  if (!downloadToFile(p, kWebPath, "ดาวน์โหลดหน้าเว็บ")) return false;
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
