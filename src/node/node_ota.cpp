#include "node_ota.h"

#include <HTTPClient.h>
#include <algorithm>
#include <Update.h>
#include <WiFi.h>
#include <esp_ota_ops.h>
#include <esp_task_wdt.h>

namespace tr::node::ota {

namespace {

using proto::OtaError;
using proto::OtaState;

constexpr uint32_t kJoinTimeoutMs = 20000;
constexpr uint32_t kReadTimeoutMs = 10000;   // no bytes for this long = the download stalled
constexpr uint32_t kVerifyWindowMs = 300000; // a new firmware must reach the hub within 5 min
constexpr size_t kChunk = 1460;

void leaveWifi() {
  WiFi.disconnect(false, true);  // drop the hub AP and forget it; ESP-NOW stays up
}

bool join(const Job& job, const Progress& progress) {
  WiFi.persistent(false);  // never write the hub's password to flash
  WiFi.setAutoReconnect(false);
  WiFi.begin(job.ssid, job.pass[0] != '\0' ? job.pass : nullptr, job.channel, job.bssid, true);
  const uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED) {
    if (millis() - start > kJoinTimeoutMs) return false;
    progress(OtaState::Joining, 0);
    esp_task_wdt_reset();
    delay(100);
  }
  return true;
}

}  // namespace

OtaError run(const Job& job, const Progress& progress) {
  const esp_partition_t* next = esp_ota_get_next_update_partition(nullptr);
  if (next == nullptr || job.size == 0 || job.size > next->size) return OtaError::NoSpace;

  progress(OtaState::Joining, 0);
  if (!join(job, progress)) {
    leaveWifi();
    return OtaError::Join;
  }

  HTTPClient http;
  http.setTimeout(kReadTimeoutMs);
  http.useHTTP10(true);
  const String url = String("http://") + WiFi.gatewayIP().toString() + "/ota/node.bin";
  if (!http.begin(url) || http.GET() != HTTP_CODE_OK || http.getSize() != static_cast<int>(job.size)) {
    http.end();
    leaveWifi();
    return OtaError::Http;
  }

  if (!Update.begin(job.size, U_FLASH) || !Update.setMD5(job.md5)) {
    Update.abort();
    http.end();
    leaveWifi();
    return OtaError::Write;
  }

  NetworkClient* stream = http.getStreamPtr();
  static uint8_t buf[kChunk];
  size_t done = 0;
  uint8_t lastPct = 255;
  uint32_t lastByteMs = millis();
  OtaError err = OtaError::None;
  while (done < job.size) {
    const size_t avail = stream->available();
    if (avail == 0) {
      if (!stream->connected() || millis() - lastByteMs > kReadTimeoutMs) {
        err = OtaError::Http;
        break;
      }
      progress(OtaState::Downloading, lastPct == 255 ? 0 : lastPct);
      esp_task_wdt_reset();
      delay(2);
      continue;
    }
    const size_t want = std::min<size_t>(std::min<size_t>(avail, sizeof(buf)), job.size - done);
    const int got = stream->readBytes(buf, want);
    if (got <= 0) continue;
    lastByteMs = millis();
    if (Update.write(buf, static_cast<size_t>(got)) != static_cast<size_t>(got)) {
      err = OtaError::Write;
      break;
    }
    done += static_cast<size_t>(got);
    const uint8_t pct = static_cast<uint8_t>(done * 100 / job.size);
    if (pct != lastPct) {
      lastPct = pct;
      progress(OtaState::Downloading, pct);
    }
    esp_task_wdt_reset();
  }
  http.end();

  if (err != OtaError::None) {
    Update.abort();
    leaveWifi();
    return err;
  }
  if (!Update.end()) {  // checks the MD5 and the image, then makes it the boot slot
    leaveWifi();
    return Update.getError() == UPDATE_ERROR_MD5 ? OtaError::Checksum : OtaError::Write;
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
  return OtaError::None;  // not reached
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
