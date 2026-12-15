#include "web_server.h"

#include "member_store.h"

#include <ArduinoJson.h>
#include <WiFi.h>

#include <algorithm>
#include <cstring>
#include <memory>

#include "history_store.h"
#include "ota_manager.h"
#include "storage.h"
#include "system_config.h"
#include "web_activity.h"

namespace tr::hub {

namespace {
constexpr uint16_t kDnsPort = 53;
constexpr uint32_t kCleanupMs = 1000;
constexpr uint8_t kMaxBadPins = 5;
constexpr uint32_t kPinLockoutMs = 60000;
constexpr const char* kBom = "\xEF\xBB\xBF";  // so Excel reads Thai names correctly

// URLs phones and computers probe to detect a captive portal; answering with a
// redirect makes the OS pop up the game page right after joining the Wi-Fi. Once
// a device has opened the game they get the "internet OK" answer instead (see
// answerProbe), otherwise the OS keeps popping the page up again on every re-check.
constexpr const char* kProbePaths[] = {
    "/generate_204", "/gen_204",       "/hotspot-detect.html", "/library/test/success.html",
    "/connecttest.txt", "/ncsi.txt",   "/success.txt",         "/canonical.html",
    "/redirect",     "/fwlink",
};

String portalUrl() { return String("http://") + WiFi.softAPIP().toString() + "/"; }

// Streams `prefix`, then every line of `file` passed through `transform`, as a
// chunked response. Only one line is held in RAM at a time, so multi-megabyte
// SD archives download fine.
struct LineStream {
  using Transform = void (*)(const String& line, String& out);

  String pending;
  size_t pos = 0;
  File file;
  Transform transform = nullptr;
  String match;  // when set, only lines containing it are sent

  size_t fill(uint8_t* buf, size_t maxLen) {
    size_t n = 0;
    while (n < maxLen) {
      if (pos >= pending.length()) {
        pending = "";
        pos = 0;
        if (!file || !file.available()) break;
        const String line = file.readStringUntil('\n');
        if (line.length() < 2) continue;
        if (match.length() > 0 && line.indexOf(match) < 0) continue;
        if (transform != nullptr) {
          transform(line, pending);
        } else {
          pending = line;
          pending += '\n';
        }
        continue;
      }
      const size_t take = std::min(maxLen - n, pending.length() - pos);
      memcpy(buf + n, pending.c_str() + pos, take);
      n += take;
      pos += take;
    }
    return n;
  }
};

void sendLines(AsyncWebServerRequest* req, const char* contentType, const char* filename, String prefix, File file,
               LineStream::Transform transform, String match = String()) {
  auto stream = std::make_shared<LineStream>();
  stream->pending = std::move(prefix);
  stream->file = file;
  stream->transform = transform;
  stream->match = std::move(match);
  AsyncWebServerResponse* res = req->beginChunkedResponse(
      contentType, [stream](uint8_t* buf, size_t maxLen, size_t) -> size_t { return stream->fill(buf, maxLen); });
  res->addHeader("Cache-Control", "no-store");
  if (filename != nullptr) res->addHeader("Content-Disposition", String("attachment; filename=\"") + filename + "\"");
  req->send(res);
}

void sendJsonError(AsyncWebServerRequest* req, int code, const String& msg) {
  JsonDocument doc;
  doc["ok"] = false;
  doc["msg"] = msg;
  String out;
  serializeJson(doc, out);
  req->send(code, "application/json", out);
}
}  // namespace

void WebServer::begin(SdArchive& archive, Callbacks callbacks) {
  archive_ = &archive;
  cb_ = std::move(callbacks);

  ws_.onEvent([this](AsyncWebSocket*, AsyncWebSocketClient* client, AwsEventType type, void* arg, uint8_t* data,
                     size_t len) { handleWs(client, type, arg, data, len); });
  server_.addHandler(&ws_);

  server_.on("/api/state", HTTP_GET, [this](AsyncWebServerRequest* req) {
    std::lock_guard<std::mutex> lock(stateMutex_);
    AsyncWebServerResponse* res = req->beginResponse(200, "application/json", stateJson_);
    res->addHeader("Cache-Control", "no-store");
    req->send(res);
  });

  // Every HTTP request, and every phone joining the hub Wi-Fi, tells the cloud
  // upload to free its TLS memory for a while (see web_activity.h).
  server_.addMiddleware([](AsyncWebServerRequest* req, ArMiddlewareNext next) {
    noteWebActivity();
    if (gWebLocked.load()) {
      AsyncWebServerResponse* res = req->beginResponse(
          503, "text/html; charset=utf-8",
          "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'>"
          "<meta http-equiv=refresh content=10><body style='font:18px sans-serif;text-align:center;padding:40px'>"
          "<h2>กำลังอัปเดตระบบ</h2><p>ห้ามปิดเครื่อง hub · หน้านี้จะโหลดใหม่เอง</p>");
      res->addHeader("Retry-After", "10");
      req->send(res);
      return;
    }
    next();
  });
  WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t) { noteWebActivity(); },
               ARDUINO_EVENT_WIFI_AP_STACONNECTED);
  WiFi.onEvent(
      [this](arduino_event_id_t, arduino_event_info_t info) {
        portalLease(info.wifi_ap_staipassigned.ip.addr, info.wifi_ap_staipassigned.mac);
      },
      ARDUINO_EVENT_WIFI_AP_STAIPASSIGNED);

  addDataRoutes();
  addCaptivePortalRoutes();

  server_.serveStatic("/", storage::web(), "/www/").setDefaultFile("index.html").setCacheControl("no-cache");

  server_.onNotFound([this](AsyncWebServerRequest* req) {
    // Anything addressed to another host is a captive-portal probe: send it to the game.
    if (req->host() != WiFi.softAPIP().toString()) {
      answerProbe(req);
    } else {
      req->send(404, "text/plain", "Not found");
    }
  });

  dns_.setErrorReplyCode(DNSReplyCode::NoError);
  dns_.start(kDnsPort, "*", WiFi.softAPIP());
  server_.begin();
}

void WebServer::addDataRoutes() {
  // Over-the-air update of the mannequins: they join the hub Wi-Fi and fetch this.
  server_.on("/ota/node.bin", HTTP_GET, [](AsyncWebServerRequest* req) {
    if (!storage::data().exists(OtaManager::kNodePath)) return req->send(404, "text/plain", "no update staged");
    req->send(storage::data(), OtaManager::kNodePath, "application/octet-stream");
  });

  server_.on("/history.jsonl", HTTP_GET, [](AsyncWebServerRequest* req) {
    sendLines(req, "text/plain; charset=utf-8", nullptr, String(), storage::data().open(HistoryStore::kPath, "r"),
              nullptr);
  });

  server_.on("/export.csv", HTTP_GET, [](AsyncWebServerRequest* req) {
    sendLines(req, "text/csv; charset=utf-8", "target-range-history.csv", String(kBom) + HistoryStore::csvHeader(),
              storage::data().open(HistoryStore::kPath, "r"), HistoryStore::appendCsvRows);
  });

  server_.on("/api/archive.jsonl", HTTP_GET, [this](AsyncWebServerRequest* req) {
    if (!archive_->status().mounted) return sendJsonError(req, 503, "ไม่พบ SD card");
    sendLines(req, "application/x-ndjson", "target-range-archive.jsonl", String(),
              archive_->fs().open(SdArchive::kPath, FILE_READ), nullptr);
  });

  server_.on("/api/archive.csv", HTTP_GET, [this](AsyncWebServerRequest* req) {
    if (!archive_->status().mounted) return sendJsonError(req, 503, "ไม่พบ SD card");
    sendLines(req, "text/csv; charset=utf-8", "target-range-archive.csv", String(kBom) + HistoryStore::csvHeader(),
              archive_->fs().open(SdArchive::kPath, FILE_READ), HistoryStore::appendCsvRows);
  });

  // One member's games: every game from the SD archive when there is a card, else the
  // board's recent history. Game lines are not secret (/history.jsonl is open too).
  server_.on("/api/member-games", HTTP_GET, [this](AsyncWebServerRequest* req) {
    const long id = req->hasParam("id") ? req->getParam("id")->value().toInt() : 0;
    if (id <= 0) return sendJsonError(req, 400, "ไม่มีรหัสสมาชิก");
    const String match = String("\"member\":") + id + ",";
    if (archive_->status().mounted) {
      sendLines(req, "application/x-ndjson", nullptr, String(), archive_->fs().open(SdArchive::kPath, FILE_READ), nullptr,
                match);
    } else {
      sendLines(req, "application/x-ndjson", nullptr, String(), storage::data().open(HistoryStore::kPath, "r"), nullptr,
                match);
    }
  });

  server_.on("/api/backup", HTTP_GET, [this](AsyncWebServerRequest* req) {
    if (checkPin(req)) sendBackup(req);
  });

  server_.on(
      "/api/restore", HTTP_POST, [this](AsyncWebServerRequest* req) { restoreDone(req); }, nullptr,
      [this](AsyncWebServerRequest* req, uint8_t* data, size_t len, size_t index, size_t total) {
        restoreChunk(req, data, len, index, total);
      });

  // The payment picture is public: customers see it on the pay page.
  server_.on("/pay-image", HTTP_GET, [](AsyncWebServerRequest* req) {
    if (!storage::data().exists(kPayImagePath)) return req->send(404, "text/plain", "no payment picture");
    AsyncWebServerResponse* res = req->beginResponse(storage::data(), kPayImagePath, "image/jpeg");
    res->addHeader("Cache-Control", "no-cache");
    res->addHeader("X-Content-Type-Options", "nosniff");
    req->send(res);
  });

  server_.on(
      "/api/pay-image", HTTP_POST, [this](AsyncWebServerRequest* req) { payImageDone(req); }, nullptr,
      [this](AsyncWebServerRequest* req, uint8_t* data, size_t len, size_t index, size_t total) {
        payImageChunk(req, data, len, index, total);
      });
}

void WebServer::payImageChunk(AsyncWebServerRequest* req, uint8_t* data, size_t len, size_t index, size_t total) {
  if (index == 0) {
    if (payImageFile_) payImageFile_.close();  // an earlier upload that never finished
    payImageReq_ = req;
    payImageOk_ = false;
    payImageError_ = "";
    if (lockedUntilMs_ != 0 && static_cast<int32_t>(lockedUntilMs_ - millis()) > 0) {
      payImageError_ = "ใส่ PIN ผิดหลายครั้ง รอ 1 นาทีแล้วลองใหม่";
      return;
    }
    if (total == 0 || total > kMaxPayImageBytes) {
      payImageError_ = "รูปใหญ่เกินไป (ไม่เกิน 300 KB)";
      return;
    }
    // JPEG only: the file is served from the hub's own address, so never store
    // anything a browser could run.
    if (len < 3 || data[0] != 0xFF || data[1] != 0xD8 || data[2] != 0xFF) {
      payImageError_ = "ต้องเป็นรูป JPEG";
      return;
    }
    const storage::Usage u = storage::dataUsage();
    if (u.total - u.used < total + 32 * 1024) {
      payImageError_ = "พื้นที่ในบอร์ดไม่พอ";
      return;
    }
    payImageFile_ = storage::data().open(kPayImageTemp, "w");
    if (!payImageFile_) {
      payImageError_ = "เปิดไฟล์ชั่วคราวไม่ได้";
      return;
    }
    payImageOk_ = true;
  }
  if (req != payImageReq_ || !payImageOk_) return;
  if (payImageFile_.write(data, len) != len) {
    payImageOk_ = false;
    payImageError_ = "บันทึกรูปไม่สำเร็จ";
  }
}

void WebServer::payImageDone(AsyncWebServerRequest* req) {
  // PIN is checked last so a wrong PIN still counts towards the lockout.
  if (req != payImageReq_) return sendJsonError(req, 400, "ไม่ได้รับรูป");
  payImageReq_ = nullptr;
  if (payImageFile_) payImageFile_.close();
  if (!payImageOk_) {
    storage::data().remove(kPayImageTemp);
    return sendJsonError(req, 400, payImageError_);
  }
  if (!checkPin(req)) {
    storage::data().remove(kPayImageTemp);
    return;
  }
  if (!storage::replaceFile(kPayImageTemp, kPayImagePath)) {
    storage::data().remove(kPayImageTemp);
    return sendJsonError(req, 500, "บันทึกรูปไม่สำเร็จ");
  }
  if (cb_.onPayImageUploaded) cb_.onPayImageUploaded();
  req->send(200, "application/json", "{\"ok\":true,\"msg\":\"บันทึกรูปรับเงินแล้ว\"}");
}

bool WebServer::checkPin(AsyncWebServerRequest* req) {
  const uint32_t nowMs = millis();
  if (lockedUntilMs_ != 0 && static_cast<int32_t>(lockedUntilMs_ - nowMs) > 0) {
    sendJsonError(req, 429, "ใส่ PIN ผิดหลายครั้ง รอ 1 นาทีแล้วลองใหม่");
    return false;
  }
  const String pin = req->hasParam("pin") ? req->getParam("pin")->value() : String();
  bool ok;
  {
    std::lock_guard<std::mutex> lock(adminMutex_);
    ok = adminPin_.length() > 0 && pin == adminPin_;
  }
  if (ok) {
    badPins_ = 0;
    return true;
  }
  if (++badPins_ >= kMaxBadPins) {
    badPins_ = 0;
    lockedUntilMs_ = nowMs + kPinLockoutMs;
  }
  sendJsonError(req, 403, "PIN ไม่ถูกต้อง");
  return false;
}

void WebServer::sendBackup(AsyncWebServerRequest* req) {
  // Line 1: header with full settings; then the history lines verbatim.
  String header;
  {
    std::lock_guard<std::mutex> lock(adminMutex_);
    header.reserve(settingsJson_.length() + 96);
    header = "{\"t\":\"target-range-backup\",\"v\":1,\"fw\":\"";
    header += kFirmwareVersion;
    header += "\",\"settings\":";
    header += settingsJson_;
  }
  // Members ride in the header too: {"members":[...]} straight from the file.
  File members = storage::data().open(MemberStore::kPath, "r");
  if (members) {
    header += ",\"member_store\":";
    header += members.readString();
    members.close();
  }
  header += "}\n";
  sendLines(req, "application/x-ndjson", "target-range-backup.jsonl", header,
            storage::data().open(HistoryStore::kPath, "r"), nullptr);
}

void WebServer::restoreChunk(AsyncWebServerRequest* req, uint8_t* data, size_t len, size_t index, size_t total) {
  if (index == 0) {
    if (restoreFile_) restoreFile_.close();  // an earlier upload that never finished
    restoreReq_ = req;
    restoreOk_ = false;
    restoreError_ = "";
    if (lockedUntilMs_ != 0 && static_cast<int32_t>(lockedUntilMs_ - millis()) > 0) {
      restoreError_ = "ใส่ PIN ผิดหลายครั้ง รอ 1 นาทีแล้วลองใหม่";
      return;
    }
    if (total == 0 || total > kMaxRestoreBytes) {
      restoreError_ = "ไฟล์ใหญ่เกินไป หรือไม่ใช่ไฟล์สำรองของระบบนี้";
      return;
    }
    const storage::Usage u = storage::dataUsage();
    if (u.total - u.used < total * 2 + 16 * 1024) {  // upload + rewritten history
      restoreError_ = "พื้นที่ในบอร์ดไม่พอสำหรับกู้คืน";
      return;
    }
    restoreFile_ = storage::data().open(kRestorePath, "w");
    if (!restoreFile_) {
      restoreError_ = "เปิดไฟล์ชั่วคราวไม่ได้";
      return;
    }
    restoreOk_ = true;
  }
  if (req != restoreReq_ || !restoreOk_) return;
  if (restoreFile_.write(data, len) != len) {
    restoreOk_ = false;
    restoreError_ = "เขียนไฟล์ชั่วคราวไม่สำเร็จ";
  }
}

void WebServer::restoreDone(AsyncWebServerRequest* req) {
  // PIN is checked last so a wrong PIN still counts towards the lockout.
  if (req != restoreReq_) return sendJsonError(req, 400, "ไม่ได้รับไฟล์");
  restoreReq_ = nullptr;
  if (restoreFile_) restoreFile_.close();
  if (!restoreOk_) {
    storage::data().remove(kRestorePath);
    return sendJsonError(req, 400, restoreError_);
  }
  if (!checkPin(req)) {
    storage::data().remove(kRestorePath);
    return;
  }
  if (cb_.onRestoreUploaded) cb_.onRestoreUploaded();
  req->send(202, "application/json", "{\"ok\":true,\"msg\":\"ได้รับไฟล์แล้ว กำลังตรวจสอบ\"}");
}

void WebServer::addCaptivePortalRoutes() {
  for (const char* path : kProbePaths) {
    server_.on(path, HTTP_ANY, [this](AsyncWebServerRequest* req) { answerProbe(req); });
  }
}

void WebServer::answerProbe(AsyncWebServerRequest* req) {
  if (!portalDone(req->client()->remoteIP())) {
    req->redirect(portalUrl());
    return;
  }
  // The exact answer each OS expects when the internet works.
  const String& url = req->url();
  if (url == "/hotspot-detect.html" || url == "/library/test/success.html") {  // Apple
    req->send(200, "text/html", "<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>");
  } else if (url == "/connecttest.txt") {  // Windows 10/11
    req->send(200, "text/plain", "Microsoft Connect Test");
  } else if (url == "/ncsi.txt") {  // older Windows
    req->send(200, "text/plain", "Microsoft NCSI");
  } else if (url == "/success.txt") {  // Firefox
    req->send(200, "text/plain", "success\n");
  } else if (url == "/canonical.html") {  // Firefox
    req->send(200, "text/html",
              "<meta http-equiv=\"refresh\" content=\"0;url=https://support.mozilla.org/kb/captive-portal\"/>");
  } else {  // Android / ChromeOS generate_204, and anything else
    req->send(204);
  }
}

void WebServer::portalOpened(uint32_t ip) {
  std::lock_guard<std::mutex> lock(portalMutex_);
  for (PortalClient& c : portal_) {
    if (c.ip == ip) {
      c.done = true;
      return;
    }
  }
  // Not seen by DHCP (e.g. after a hub restart): remember it without a MAC.
  for (PortalClient& c : portal_) {
    if (c.ip == 0) {
      c.ip = ip;
      c.done = true;
      return;
    }
  }
  portal_[0] = PortalClient{};  // table full (more devices than leases): reuse a slot
  portal_[0].ip = ip;
  portal_[0].done = true;
}

void WebServer::portalLease(uint32_t ip, const uint8_t* mac) {
  std::lock_guard<std::mutex> lock(portalMutex_);
  PortalClient* slot = nullptr;
  for (PortalClient& c : portal_) {
    if (c.ip == ip) slot = &c;
  }
  if (slot) {
    // The same device coming back keeps its state; a new device on this IP starts over.
    const bool known = std::any_of(slot->mac, slot->mac + 6, [](uint8_t b) { return b != 0; });
    if (known && memcmp(slot->mac, mac, 6) != 0) slot->done = false;
    memcpy(slot->mac, mac, 6);
    return;
  }
  for (PortalClient& c : portal_) {
    if (c.ip == 0) {
      slot = &c;
      break;
    }
  }
  if (!slot) {
    // Full: drop a device that never opened the game, else the first slot.
    slot = &portal_[0];
    for (PortalClient& c : portal_) {
      if (!c.done) {
        slot = &c;
        break;
      }
    }
  }
  *slot = PortalClient{};
  slot->ip = ip;
  memcpy(slot->mac, mac, 6);
}

bool WebServer::portalDone(uint32_t ip) {
  std::lock_guard<std::mutex> lock(portalMutex_);
  for (const PortalClient& c : portal_) {
    if (c.ip == ip) return c.done;
  }
  return false;
}

void WebServer::handleWs(AsyncWebSocketClient* client, AwsEventType type, void* arg, uint8_t* data, size_t len) {
  switch (type) {
    case WS_EVT_CONNECT:
      portalOpened(client->remoteIP());
      if (cb_.onConnect) cb_.onConnect(client->id());
      break;
    case WS_EVT_DISCONNECT:
      if (cb_.onDisconnect) cb_.onDisconnect(client->id());
      break;
    case WS_EVT_DATA: {
      const AwsFrameInfo* info = static_cast<const AwsFrameInfo*>(arg);
      // Commands are small; fragmented or oversized frames are rejected outright.
      if (info->final && info->index == 0 && info->len == len && info->opcode == WS_TEXT && len < kMaxMessage) {
        if (cb_.onText) cb_.onText(client->id(), reinterpret_cast<const char*>(data), len);
      } else {
        client->text("{\"t\":\"error\",\"code\":\"too_large\",\"msg\":\"ข้อความยาวเกินไป\"}");
      }
      break;
    }
    default:
      break;
  }
}

void WebServer::loop(uint32_t nowMs) {
  dns_.processNextRequest();
  if (nowMs - lastCleanupMs_ >= kCleanupMs) {
    lastCleanupMs_ = nowMs;
    ws_.cleanupClients();
  }
}

void WebServer::broadcast(const String& msg) {
  if (ws_.count() > 0) ws_.textAll(msg);
}

void WebServer::sendTo(uint32_t clientId, const String& msg) { ws_.text(clientId, msg); }

void WebServer::publishState(const String& json) {
  std::lock_guard<std::mutex> lock(stateMutex_);
  stateJson_ = json;
}

void WebServer::publishAdmin(const String& pin, const String& settingsJson) {
  std::lock_guard<std::mutex> lock(adminMutex_);
  adminPin_ = pin;
  settingsJson_ = settingsJson;
}

}  // namespace tr::hub
