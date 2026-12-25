// Mannequin node firmware: piezo sensing + zone lights, controlled by the hub.

#include <Arduino.h>
#include <esp_task_wdt.h>
#include <esp_timer.h>

#include <algorithm>

#include "mp3_player.h"
#include "node_link.h"
#include "node_ota.h"
#include "node_pins.h"
#include "node_settings.h"
#include "sensor_task.h"
#include "zone_leds.h"

using namespace tr;

namespace {

constexpr uint32_t kLedGuardUs = 3000;       // ignore piezo input right after the lights change
constexpr uint32_t kCalibrationWaitMs = 2000;
constexpr uint32_t kIdentifyMs = 3000;
constexpr uint32_t kWatchdogS = 5;
constexpr uint32_t kOtaWatchdogS = 30;       // an update waits on the network for longer
constexpr uint8_t kOtaBrightness = 10;
constexpr uint32_t kSelfTestStepMs = 300;

node::NodeSettings settings;
io::ZoneLeds leds;
io::SensorTask sensor;
io::Mp3Player player;
node::NodeLink radio;
uint8_t nodeId = 1;
bool configured = false;
bool rebootRequested = false;
bool otaRequested = false;
node::ota::Job otaJob;

uint8_t readNodeId() {
  pinMode(pins::kNodeIdJumper, INPUT_PULLUP);
  delay(5);
  return digitalRead(pins::kNodeIdJumper) == LOW ? 2 : 1;
}

void applyHardwareSettings() {
  leds.configure(settings.brightness, settings.colorOrder, settings.ledProtocol);
  sensor.configure(settings.arbiterConfig());
  player.setVolume(settings.volume);
}

void fillHeartbeat(proto::HeartbeatMsg& m) {
  const io::SensorStats s = sensor.stats();
  for (uint8_t z = 0; z < kZoneCount; ++z) {
    m.baseline[z] = s.baseline[z];
    m.noise[z] = s.noise[z];
    m.threshold[z] = settings.threshold[z];
    m.weakCount[z] = s.weakCount[z];
    m.weakPeak[z] = s.weakPeak[z];
    m.ledState[z] = leds.steady()[z].packed();
  }
  m.flags = static_cast<uint8_t>((s.tuning ? proto::kFlagTuning : 0) | (s.calibrated ? proto::kFlagCalibrated : 0) |
                                 (configured ? proto::kFlagConfigured : 0) | proto::kFlagWeakStats);
  m.hitCount = s.detections;
}

void onCommand(proto::CommandOp op) {
  switch (op) {
    case proto::CommandOp::Calibrate:
      sensor.requestCalibration();
      break;
    case proto::CommandOp::TuneOn:
      sensor.setTuning(true);
      break;
    case proto::CommandOp::TuneOff:
      sensor.setTuning(false);
      break;
    case proto::CommandOp::Identify:
      leds.setOverlay(io::ZoneLeds::Overlay::Identify, millis() + kIdentifyMs);
      break;
    case proto::CommandOp::Reboot:
      rebootRequested = true;  // after the ack has gone out
      break;
  }
}

// Power-on light test: every zone shows red, green, blue, then white. Shows at a
// glance that the data wire, pixel timing and colour order are right, without a hub.
void ledSelfTest() {
  const LedColor steps[] = {LedColor::Red, LedColor::Green, LedColor::Blue, LedColor::White};
  static const char* const names[] = {"red", "green", "blue", "white"};
  leds.setOverlay(io::ZoneLeds::Overlay::Boot);
  for (uint8_t i = 0; i < 4; ++i) {
    leds.setBootColor(steps[i]);
    leds.render(millis());
    Serial.printf("# LED self-test %s: %s\n", names[i], leds.lastShowOk() ? "sent" : "SEND FAILED");
    delay(kSelfTestStepMs);
  }
  leds.setOverlay(io::ZoneLeds::Overlay::None);
  leds.render(millis());
}

void setWatchdog(uint32_t seconds) {
  esp_task_wdt_config_t wdt = {};
  wdt.timeout_ms = seconds * 1000;
  wdt.trigger_panic = true;
  esp_task_wdt_reconfigure(&wdt);
}

// Runs an update the hub asked for. One zone shows a dim magenta while it runs: Wi-Fi
// and flash writes already load the supply, so the lights and the piezo sampling
// (2 kHz on this same core) step aside.
void runOta() {
  otaRequested = false;
  Serial.printf("# OTA: updating from the hub (%lu bytes)\n", static_cast<unsigned long>(otaJob.size));
  static_assert(kOtaWatchdogS * 1000 > 2 * node::ota::kMaxBlockMs, "the watchdog would cut a slow download");
  setWatchdog(kOtaWatchdogS);
  sensor.pause();
  radio.holdChannel(true);
  leds.configure(std::min(settings.brightness, kOtaBrightness), settings.colorOrder, settings.ledProtocol);
  leds.setOverlay(io::ZoneLeds::Overlay::Updating);
  uint32_t lastSentMs = 0;
  uint8_t lastPct = 255;
  const node::ota::Failure failure = node::ota::run(otaJob, [&](proto::OtaState state, uint8_t pct) {
    const uint32_t nowMs = millis();
    radio.poll(nowMs);  // keep heartbeats going so the hub keeps us listed
    leds.render(nowMs);
    if (pct != lastPct || nowMs - lastSentMs >= 500 || state == proto::OtaState::Done) {
      lastPct = pct;
      lastSentMs = nowMs;
      radio.sendOtaStatus(state, pct, proto::OtaError::None);
    }
  });
  // Only failures get here: success restarts the board.
  Serial.printf("# OTA failed, error %u (%d); still running the old firmware\n", static_cast<unsigned>(failure.error),
                failure.detail);
  for (uint8_t i = 0; i < 3; ++i) {
    radio.sendOtaStatus(proto::OtaState::Failed, 0, failure.error, failure.detail);
    delay(50);
  }
  leds.setOverlay(io::ZoneLeds::Overlay::None);
  applyHardwareSettings();
  radio.holdChannel(false);
  sensor.resume();
  esp_task_wdt_reset();
  setWatchdog(kWatchdogS);
}

void updateOverlay(uint32_t nowMs) {
  const auto current = leds.overlay();
  if (current == io::ZoneLeds::Overlay::Identify) return;
  if (!radio.everPaired()) {
    leds.setOverlay(io::ZoneLeds::Overlay::Searching);
  } else if (!radio.linkUp(nowMs)) {
    // Never leave a target lit when the hub is gone: players would shoot at nothing.
    if (current != io::ZoneLeds::Overlay::LinkLost) leds.allOff(nowMs);
    leds.setOverlay(io::ZoneLeds::Overlay::LinkLost);
  } else {
    leds.setOverlay(io::ZoneLeds::Overlay::None);
  }
}

}  // namespace

void setup() {
  Serial.begin(115200);
  pinMode(pins::kOnboardLed, OUTPUT);
  nodeId = readNodeId();
  Serial.printf("# Target Range node %u, firmware %s build %lu\n", nodeId, kFirmwareVersion,
                static_cast<unsigned long>(kFirmwareBuild));

  settings.load();
  const bool ledsReady = leds.begin(pins::kPixelData, pins::kPixelsPerZone, settings.ledProtocol);
  leds.configure(settings.brightness, settings.colorOrder, settings.ledProtocol);
  Serial.printf("# LED data GPIO%u: %s, %s, order %u, brightness %u\n", pins::kPixelData,
                ledsReady ? "RMT ready" : "RMT INIT FAILED",
                settings.ledProtocol == LedProtocol::Khz400 ? "400 kHz" : "800 kHz",
                static_cast<unsigned>(settings.colorOrder), settings.brightness);
  ledSelfTest();  // before the sensor starts, so the light changes can't upset its calibration
  leds.onFrameSent([] { sensor.guardFor(kLedGuardUs); });
  player.begin(Serial2, pins::kMp3Rx, pins::kMp3Tx);
  player.setVolume(settings.volume);

  // Calibrates the piezo baseline on start-up: keep the mannequin still for half a second.
  if (!sensor.begin(pins::kPiezo, settings.arbiterConfig())) {
    Serial.println("# sensor task failed to start");
  }
  const uint32_t calStart = millis();
  while (!sensor.stats().calibrated && millis() - calStart < kCalibrationWaitMs) delay(20);

  node::NodeLink::Handlers h;
  h.onLed = [](const proto::LedMsg& m) {
    leds.apply(m.zoneMask, LedSteady{m.color, m.fx, m.periodMs}, m.flashColor, m.flashMs, millis());
  };
  h.onConfig = [](const proto::ConfigMsg& m) {
    if (!settings.applyFrom(m)) return;
    settings.save();
    applyHardwareSettings();
    configured = true;
  };
  h.onCommand = onCommand;
  h.onSound = [](const proto::SoundMsg& m) { player.play(m.folder, m.track); };
  h.onOta = [](const proto::OtaMsg& m) {
    if (otaRequested) return;
    otaJob = node::ota::Job{};
    otaJob.size = m.size;
    memcpy(otaJob.md5, m.md5, sizeof(otaJob.md5) - 1);
    memcpy(otaJob.ssid, m.ssid, sizeof(otaJob.ssid) - 1);
    memcpy(otaJob.pass, m.pass, sizeof(otaJob.pass) - 1);
    memcpy(otaJob.bssid, radio.hubMac(), sizeof(otaJob.bssid));
    otaJob.channel = radio.channel();
    otaRequested = true;  // runs from loop(), outside the radio handler
  };
  h.fillHeartbeat = fillHeartbeat;
  if (!radio.begin(nodeId, h)) Serial.println("# ESP-NOW init failed");

  setWatchdog(kWatchdogS);
  esp_task_wdt_add(nullptr);
  Serial.println("# ready");
}

void loop() {
  const uint32_t nowMs = millis();
  radio.poll(nowMs);

  sensing::Detection d;
  const bool tuning = sensor.stats().tuning;
  while (sensor.nextDetection(d)) {
    const uint32_t nowUs = static_cast<uint32_t>(esp_timer_get_time());
    const uint32_t agoMs = (nowUs - d.atUs) / 1000;
    if (tuning) {
      radio.sendPeaks(d);
    } else {
      radio.sendHit(d, agoMs, nowMs);
    }
    Serial.printf("{\"event\":\"HIT\",\"target_id\":%u,\"zone_id\":%u,\"peaks\":[%u,%u,%u,%u,%u]}\n", nodeId,
                  d.zone + 1, d.peaks[0], d.peaks[1], d.peaks[2], d.peaks[3], d.peaks[4]);
  }

  player.poll(nowMs);
  node::ota::confirmBoot(radio.registered(), nowMs);
  if (otaRequested) runOta();
  updateOverlay(nowMs);
  leds.render(nowMs);
  digitalWrite(pins::kOnboardLed, radio.linkUp(nowMs) ? HIGH : LOW);
  esp_task_wdt_reset();

  if (rebootRequested) {
    delay(100);
    ESP.restart();
  }
  delay(2);
}
