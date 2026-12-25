#include "node_ota.h"

#include <HTTPClient.h>
#include <Update.h>
#include <WiFi.h>
#include <esp_ota_ops.h>
#include <esp_task_wdt.h>

#include <algorithm>
#include <atomic>

namespace tr::node::ota {

namespace {

using proto::OtaError;
using proto::OtaState;

constexpr uint32_t kJoinTimeoutMs = 20000;
constexpr uint32_t kConnectTimeoutMs = 5000;
constexpr uint32_t kReadTimeoutMs = 8000;    // no bytes for this long = the download stalled
static_assert(kConnectTimeoutMs + kReadTimeoutMs <= kMaxBlockMs, "the watchdog would fire during a slow reply");
constexpr uint8_t kMaxTries = 5;             // connections in a row that got nowhere
constexpr uint8_t kMaxConnections = 20;      // in all: a link this bad is given back to the hub
constexpr uint32_t kRetryPauseMs = 1000;
constexpr uint32_t kVerifyWindowMs = 300000; // a new firmware must reach the hub within 5 min
constexpr size_t kChunk = 1460;

std::atomic<uint8_t> gWifiReason{0};  // why the Wi-Fi last dropped (written by the event task)

void leaveWifi() {
  WiFi.disconnect(false, true);  // drop the hub AP and forget it; ESP-NOW stays up
}

int16_t wifiDetail() {
  const uint8_t r = gWifiReason.load();
  return r == 0 ? 0 : static_cast<int16_t>(proto::kOtaDetailWifi + r);
}

// Keeps the radio, lights and watchdog going for `ms`.
void idle(uint32_t ms, uint8_t pct, const Progress& progress) {
  const uint32_t start = millis();
  while (millis() - start < ms) {
    progress(OtaState::Joining, pct);
    esp_task_wdt_reset();
    delay(20);
  }
}

bool join(const Job& job, uint8_t pct, const Progress& progress) {
  WiFi.persistent(false);  // never write the hub's password to flash
  WiFi.setAutoReconnect(false);
  gWifiReason = 0;
  WiFi.begin(job.ssid, job.pass[0] != '\0' ? job.pass : nullptr, job.channel, job.bssid, true);
  const uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED) {
    if (millis() - start > kJoinTimeoutMs) return false;
    idle(100, pct, progress);
  }
  gWifiReason = 0;
  return true;
}

uint8_t percentOf(size_t done, size_t size) { return static_cast<uint8_t>(static_cast<uint64_t>(done) * 100 / size); }

bool startWriting(const Job& job) { return Update.begin(job.size, U_FLASH) && Update.setMD5(job.md5); }

// One connection: fetches from `done` on. error None = everything has arrived.
// `gone`: the hub has no file for us any more, so trying again is pointless.
Failure fetch(const Job& job, size_t& done, bool& gone, const Progress& progress) {
  HTTPClient http;
  http.setConnectTimeout(kConnectTimeoutMs);
  http.setTimeout(kReadTimeoutMs);
  http.useHTTP10(true);
  String url = String("http://") + WiFi.gatewayIP().toString() + "/ota/node.bin";
  if (done > 0) url += String("?from=") + static_cast<unsigned long>(done);
  if (!http.begin(url)) return {OtaError::Http, 0};
  const int code = http.GET();
  esp_task_wdt_reset();
  if (code != HTTP_CODE_OK) {
    http.end();
    gone = code == HTTP_CODE_NOT_FOUND;
    // The Wi-Fi reason says more than "connection refused" when the Wi-Fi itself dropped.
    const int16_t wifi = WiFi.status() == WL_CONNECTED ? 0 : wifiDetail();
    return {OtaError::Http, wifi != 0 ? wifi : static_cast<int16_t>(code)};
  }
  const int size = http.getSize();
  if (done > 0 && size == static_cast<int>(job.size)) {
    // An older hub: it sent the file from the start, so start writing again too.
    Update.abort();
    done = 0;
    if (!startWriting(job)) {
      http.end();
      return {OtaError::Write, 0};
    }
  } else if (size != static_cast<int>(job.size - done)) {
    http.end();
    return {OtaError::Http, static_cast<int16_t>(code)};
  }

  NetworkClient* stream = http.getStreamPtr();
  static uint8_t buf[kChunk];
  uint8_t lastPct = 255;
  uint32_t lastByteMs = millis();
  Failure result;
  while (done < job.size) {
    const size_t avail = stream->available();
    if (avail == 0) {
      if (!stream->connected() || millis() - lastByteMs > kReadTimeoutMs) {
        result = {OtaError::Http, wifiDetail()};
        break;
      }
      progress(OtaState::Downloading, percentOf(done, job.size));
      esp_task_wdt_reset();
      delay(2);
      continue;
    }
    const size_t want = std::min<size_t>(std::min<size_t>(avail, sizeof(buf)), job.size - done);
    const int got = stream->readBytes(buf, want);
    if (got <= 0) continue;
    lastByteMs = millis();
    if (Update.write(buf, static_cast<size_t>(got)) != static_cast<size_t>(got)) {
      result = {OtaError::Write, static_cast<int16_t>(Update.getError())};
      break;
    }
    done += static_cast<size_t>(got);
    const uint8_t pct = percentOf(done, job.size);
    if (pct != lastPct) {
      lastPct = pct;
      progress(OtaState::Downloading, pct);
    }
    esp_task_wdt_reset();
  }
  http.end();
  return result;
}

}  // namespace

Failure run(const Job& job, const Progress& progress) {
  const esp_partition_t* next = esp_ota_get_next_update_partition(nullptr);
  if (next == nullptr || job.size == 0 || job.size > next->size) return {OtaError::NoSpace, 0};

  static bool listening = false;
  if (!listening) {
    listening = true;
    WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t info) { gWifiReason = info.wifi_sta_disconnected.reason; },
                 ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  }

  if (!startWriting(job)) {
    Update.abort();
    return {OtaError::Write, 0};
  }

  size_t done = 0;
  uint8_t tries = 0;  // since the last connection that brought anything
  Failure failure;
  for (uint8_t connection = 1;; ++connection) {
    const size_t before = done;
    bool gone = false;
    progress(OtaState::Joining, percentOf(done, job.size));
    if (WiFi.status() == WL_CONNECTED || join(job, percentOf(done, job.size), progress)) {
      failure = fetch(job, done, gone, progress);
    } else {
      failure = {OtaError::Join, wifiDetail()};
    }
    if (failure.error == OtaError::None) break;
    tries = done > before ? 1 : tries + 1;
    Serial.printf("# OTA: cut at %lu/%lu bytes (error %u, detail %d), try %u\n", static_cast<unsigned long>(done),
                  static_cast<unsigned long>(job.size), static_cast<unsigned>(failure.error), failure.detail, tries);
    leaveWifi();
    if (failure.error == OtaError::Write || gone || tries >= kMaxTries || connection >= kMaxConnections) {
      Update.abort();
      return failure;
    }
    idle(kRetryPauseMs, percentOf(done, job.size), progress);
  }

  if (!Update.end()) {  // checks the MD5 and the image, then makes it the boot slot
    leaveWifi();
    const uint8_t code = Update.getError();
    return {code == UPDATE_ERROR_MD5 ? OtaError::Checksum : OtaError::Write, static_cast<int16_t>(code)};
  }

  // Say so a few times: the status frame is fire-and-forget.
  for (uint8_t i = 0; i < 5; ++i) {
    progress(OtaState::Done, 100);
    esp_task_wdt_reset();
    delay(60);
  }
  leaveWifi();
  delay(100);
  ESP.restart();
  return {};  // not reached
}

void confirmBoot(bool registered, uint32_t nowMs) {
  static bool checked = false;
  static bool pending = false;
  if (!checked) {
    checked = true;
    esp_ota_img_states_t state;
    pending = esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) == ESP_OK &&
              state == ESP_OTA_IMG_PENDING_VERIFY;
    if (pending) Serial.println("# new firmware: waiting to reach the hub before keeping it");
  }
  if (!pending) return;
  if (registered) {
    esp_ota_mark_app_valid_cancel_rollback();
    pending = false;
    Serial.println("# new firmware confirmed");
  } else if (nowMs > kVerifyWindowMs) {
    Serial.println("# new firmware never reached the hub: going back to the previous one");
    esp_ota_mark_app_invalid_rollback_and_reboot();
  }
}

}  // namespace tr::node::ota

// Arduino would otherwise accept a fresh update as soon as it boots; confirmBoot()
// decides instead, once the node has proved it can talk to the hub.
extern "C" bool verifyRollbackLater() { return true; }
