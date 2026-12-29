#include "app.h"

#include <esp_random.h>
#include <esp_system.h>
#include <WiFi.h>
#include <esp_wifi.h>

#include <algorithm>

#include "channel_survey.h"
#include "hub_pins.h"
#include "messages.h"
#include "storage.h"

namespace tr::hub {

using namespace tr::game;

namespace {

constexpr size_t kMembersShown = 30;                  // on the developer page, as at the shop
constexpr uint32_t kRemoteRebootMs = 6000;            // let the command's log reach Firebase first
constexpr uint32_t kCloudTrialMs = 5UL * 60 * 1000;   // new internet settings must get online by then
constexpr const char* kCloudPrevPath = "/cloud-prev.json";
constexpr const char* kCloudRevertedPath = "/cloud-reverted";
constexpr uint8_t kOtaBrightness = 10;  // while a mannequin updates
constexpr uint8_t kRadioQueueDepth = 32;
constexpr uint8_t kWebQueueDepth = 12;
constexpr uint32_t kTaskStack = 12288;
constexpr UBaseType_t kTaskPriority = 3;
constexpr uint32_t kStateMinIntervalMs = 50;
constexpr uint32_t kStateKeepaliveMs = 1000;
constexpr uint32_t kNodesIntervalMs = 1000;
constexpr uint32_t kStorageIntervalMs = 5000;
constexpr uint32_t kRestoreRebootMs = 2000;
constexpr const char* kBackupMagic = "target-range-backup";
constexpr size_t kMaxNameChars = 16;
constexpr uint16_t kLedTestMs = 2000;
constexpr size_t kMaxDeleteGames = 20;  // per delete_games: keeps the cloud upload queue in bounds

constexpr uint32_t kRemoteTuneMs = 10UL * 60000;    // tuning from the public site, at most
constexpr uint32_t kTuneRetryMs = 2000;
constexpr uint32_t kConfigRetryMs = 2000;
constexpr uint32_t kAfterGameMs = 15000;  // stray shots right after a game are not sensor noise
constexpr uint32_t kBackSettleMs = 5000;  // let a returning node's Hello tell why it was gone

constexpr LedSteady kOff{};
constexpr LedSteady kCrosstalkTarget{LedColor::Cyan, LedFx::Solid, 0};

// Trims, drops control characters and limits to kMaxNameChars UTF-8 code points.
String cleanName(const char* raw, uint8_t index) {
  String in = raw == nullptr ? String() : String(raw);
  in.trim();
  String out;
  size_t chars = 0;
  for (size_t i = 0; i < in.length() && chars < kMaxNameChars;) {
    const uint8_t c = static_cast<uint8_t>(in[i]);
    const size_t width = c < 0x80 ? 1 : (c >> 5) == 0x6 ? 2 : (c >> 4) == 0xE ? 3 : (c >> 3) == 0x1E ? 4 : 1;
    if (c >= 0x20 && c != 0x7F && i + width <= in.length()) {
      out += in.substring(i, i + width);
      ++chars;
    }
    i += width;
  }
  (void)index;  // names are required now: an empty one is refused by priceRequest
  return out;
}

String startErrorText(StartError e) {
  switch (e) {
    case StartError::Busy: return "มีเกมกำลังเล่นอยู่";
    case StartError::BadMode: return "โหมดเกมไม่ถูกต้อง";
    case StartError::BadDuration: return "เวลาเกมต้องอยู่ระหว่าง 10–600 วินาที";
    case StartError::BadDifficulty: return "ระดับความยากไม่ถูกต้อง";
    case StartError::BadName: return "ชื่อผู้เล่นไม่ถูกต้อง";
    case StartError::NoZones: return "หุ่นต้องเปิดใช้อย่างน้อย 1 โซน";
    case StartError::NoLanes: return "ยังไม่มีหุ่นออนไลน์";
    case StartError::DuelNeedsBoth: return "โหมดดวลต้องใช้หุ่นทั้ง 2 ตัว";
    case StartError::DuelNoCommonZone: return "โหมดดวลต้องมีจุดยิงที่เปิดตรงกันบนหุ่นทั้ง 2 ตัวอย่างน้อย 1 จุด";
    case StartError::None: break;
  }
  return "";
}

bool validNode(JsonObjectConst cmd, uint8_t& node) {
  const long n = cmd["node"] | 0L;
  if (!isMannequinNodeId(static_cast<uint8_t>(n)) || n < 1) return false;
  node = static_cast<uint8_t>(n);
  return true;
}

}  // namespace

App::App() : engine_(*this) {}

bool App::begin(const HubSettings& settings, bool storageOk) {
  settings_ = settings;
  storageOk_ = storageOk;
  engine_.setSettings(settings_.game);

  lights_.begin(pins::kStatusGreen, pins::kStatusYellow, pins::kStatusRed);
  history_.begin();
  // Mount the SD archive before the first game so ids continue after the
  // newest archived game, even on a fresh board with an old card.
  archive_.begin(pins::kSdSck, pins::kSdMiso, pins::kSdMosi, pins::kSdCs);
  history_.reserveIdsThrough(archive_.lastId());
  storage::data().remove(WebServer::kRestorePath);  // leftover from an interrupted restore
  storage::data().remove(WebServer::kPayImageTemp);
  // The payment picture is a file, not a setting: its size stands in for a version at boot.
  if (File f = storage::data().open(WebServer::kPayImagePath, "r")) {
    settings_.pricing.payImageVer = static_cast<uint32_t>(f.size()) | 1u;
    f.close();
  }

  // Members: the token secret is made once and kept in settings (and backups).
  if (settings_.memberSecret.length() < 32) {
    settings_.memberSecret = MemberStore::randomHex(32);
    if (storageOk_) settings_.save();
  }
  members_.setSecret(settings_.memberSecret);
  members_.load();

  if (storageOk_) incidents_.load();

  radioQueue_ = xQueueCreate(kRadioQueueDepth, sizeof(HubLink::RawFrame));
  webQueue_ = xQueueCreate(kWebQueueDepth, sizeof(WebEvent));
  if (radioQueue_ == nullptr || webQueue_ == nullptr) return false;

  HubLink::Handlers h;
  h.onHello = [this](uint8_t node, const proto::HelloMsg& m) { onHello(node, m); };
  h.onHit = [this](uint8_t node, const proto::HitMsg& m, uint32_t nowMs) { onHit(node, m, nowMs); };
  h.onHeartbeat = [this](uint8_t node, const proto::HeartbeatMsg& m, int8_t rssi) { onHeartbeat(node, m, rssi); };
  h.onSeen = [this](uint8_t node) {
    const bool wasOnline = registry_.node(node).online;
    registry_.touch(node, millis());
    if (!wasOnline) ++nodesRev_;
  };
  h.onAdopt = [this](uint8_t node) {
    registry_.node(node).simulated = false;
    registry_.touch(node, millis());
    welcome(node);
  };
  h.onPeaks = [this](uint8_t node, const proto::PeaksMsg& m) { onPeaks(node, m); };
  h.onOtaStatus = [this](uint8_t node, const proto::OtaStatusMsg& m) { ota_.onNodeStatus(node, m); };
  // Both callbacks run on other tasks and must never block them.
  radioOk_ = link_.begin(
      settings_.wifi.channel, [this](const HubLink::RawFrame& f) { xQueueSend(radioQueue_, &f, 0); }, h);
  radioChannel_ = settings_.wifi.channel;
  linkLog_.onHubEvent(HubEventKind::Boot, millis(), static_cast<int16_t>(esp_reset_reason()));

  WebServer::Callbacks cb;
  cb.onConnect = [this](uint32_t id) { postWeb(WebEventKind::Connect, id, nullptr, 0); };
  cb.onDisconnect = [this](uint32_t id) { postWeb(WebEventKind::Disconnect, id, nullptr, 0); };
  cb.onText = [this](uint32_t id, const char* text, size_t len) { postWeb(WebEventKind::Text, id, text, len); };
  cb.onRestoreUploaded = [this]() { postWeb(WebEventKind::RestoreUploaded, 0, nullptr, 0); };
  cb.onPayImageUploaded = [this]() { postWeb(WebEventKind::PayImageUploaded, 0, nullptr, 0); };
  web_.begin(archive_, std::move(cb));
  publishAdminData();
  cloud_.begin(settings_.cloud);
  cloud_.publishHello(msg::hello(settings_, false));
  cloudTrial_ = storageOk_ && settings_.cloud.enabled && storage::data().exists(kCloudPrevPath);
  if (storageOk_ && storage::data().exists(kCloudRevertedPath)) {
    storage::data().remove(kCloudRevertedPath);
    JsonDocument e;
    e["kind"] = "cloud_reverted";
    incidents_.add(cloud_, e, 0);
  }
  ota_.begin();

  return xTaskCreatePinnedToCore(taskEntry, "app", kTaskStack, this, kTaskPriority, nullptr, 1) == pdPASS;
}

void App::postWeb(WebEventKind kind, uint32_t clientId, const char* text, size_t len) {
  static WebEvent scratch;  // only the async_tcp task posts, so one buffer is enough
  scratch.kind = kind;
  scratch.clientId = clientId;
  scratch.len = static_cast<uint16_t>(len);
  if (text != nullptr) memcpy(scratch.text, text, len);
  scratch.text[len] = '\0';
  xQueueSend(webQueue_, &scratch, 0);
}

void App::taskEntry(void* arg) { static_cast<App*>(arg)->run(); }

void App::run() {
  for (;;) {
    // Radio traffic is latency sensitive (hits): wait on it, then sweep web events.
    if (xQueueReceive(radioQueue_, &rxFrame_, pdMS_TO_TICKS(4)) == pdTRUE) {
      link_.handleFrame(rxFrame_, millis());
      for (uint8_t i = 0; i < 8 && xQueueReceive(radioQueue_, &rxFrame_, 0) == pdTRUE; ++i) {
        link_.handleFrame(rxFrame_, millis());
      }
    }
    for (uint8_t i = 0; i < 4 && xQueueReceive(webQueue_, &rxWeb_, 0) == pdTRUE; ++i) handleWeb(rxWeb_, millis());
    tick(millis());
  }
}

void App::handleWeb(const WebEvent& e, uint32_t nowMs) {
  switch (e.kind) {
    case WebEventKind::Connect:
      reply(e.clientId, msg::hello(settings_, false));
      reply(e.clientId, msg::state(engine_.snapshot(nowMs), nowMs, registry_, busyReason(), interrupted_, pauseReason_));
      if (engine_.state() == GameState::Finished) {
        const bool test = engine_.lastResult().sale.test;  // never saved, so no id
        reply(e.clientId, msg::resultMessage(engine_.lastResult(), test ? 0 : history_.nextId() - 1, 0));
      }
      reply(e.clientId, msg::orders(orders_, nowMs));
      break;
    case WebEventKind::Disconnect:
      admins_.erase(std::remove_if(admins_.begin(), admins_.end(),
                                   [&](const AdminSession& a) { return a.client == e.clientId; }),
                    admins_.end());
      break;
    case WebEventKind::RestoreUploaded:
      restoreBackup();
      break;
    case WebEventKind::PayImageUploaded:
      payImageChanged(esp_random() | 1u);
      break;
    case WebEventKind::Text: {
      JsonDocument doc;
      if (deserializeJson(doc, e.text, e.len) != DeserializationError::Ok || !doc["t"].is<const char*>()) {
        reply(e.clientId, msg::error("bad_json", "รูปแบบคำสั่งไม่ถูกต้อง"));
        break;
      }
      const JsonObjectConst cmd = doc.as<JsonObjectConst>();
      phoneCmd_ = &cmd;
      onCommand(e.clientId, cmd, nowMs);
      phoneCmd_ = nullptr;
      break;
    }
  }
}

void App::tick(uint32_t nowMs) {
  link_.poll(nowMs, static_cast<uint8_t>(engine_.state()));

  onNodesDropped(registry_.refresh(nowMs), nowMs);
  watchRadio(nowMs);

  engine_.tick(nowMs);
  // Rejoining the shop Wi-Fi scans every channel, which would also cut a mannequin's download.
  cloud_.setGameActive(engine_.isActive() || ota_.updatingNode() != 0);
  ota_.setGameActive(engine_.isActive());
  if (engine_.isActive()) {
    lastActiveMs_ = nowMs;
    everActive_ = true;
  }
  watchHealth(nowMs);
  web_.loop(nowMs);

  if (!storageOk_ || !radioOk_) {
    lights_.set(StatusLights::Mode::Fault);
  } else {
    lights_.set(registry_.allOnline() ? StatusLights::Mode::Ready : StatusLights::Mode::WaitingForNodes);
  }
  lights_.update(nowMs);
  tickOta(nowMs);
  runCloudCommands(nowMs);
  tickCloudTrial(nowMs);
  publishAdminStatus(nowMs);

  const bool changed = engine_.revision() != lastBroadcastRev_ || nodesRev_ != broadcastNodesRev_;
  if ((changed && nowMs - lastBroadcastMs_ >= kStateMinIntervalMs) || nowMs - lastBroadcastMs_ >= kStateKeepaliveMs) {
    broadcastState(nowMs, changed);
  }
  if (!admins_.empty() && nowMs - lastNodesMs_ >= kNodesIntervalMs) {
    lastNodesMs_ = nowMs;
    toAdmins(msg::nodesDetail(registry_, settings_));
    toAdmins(msg::cloudStatus(cloud_.status()));
    if (linkLog_.revision() != sentLinkRev_) sendLinkLog();
  }
  if (!admins_.empty() && nowMs - lastStorageMs_ >= kStorageIntervalMs) {
    lastStorageMs_ = nowMs;
    sendStorageStatus();
  }
  if (nowMs - lastOrderSweepMs_ >= 5000) {
    lastOrderSweepMs_ = nowMs;
    expireOrders(nowMs);
  }
  // A card fitted after boot may hold newer games than flash: never reuse their ids.
  history_.reserveIdsThrough(archive_.lastId());

  if (rebootAtMs_ != 0 && static_cast<int32_t>(nowMs - rebootAtMs_) >= 0) ESP.restart();
}

void App::onNodesDropped(uint8_t dropped, uint32_t nowMs, bool real) {
  if (dropped == 0) return;
  ++nodesRev_;
  for (uint8_t node = 1; node <= kLaneCount; ++node) {
    if ((dropped & (1u << node)) == 0) continue;
    if (real) {
      const bool inGame = engine_.isActive() && engine_.laneInUse(nodeIdToLane(node));
      down_[nodeIdToLane(node)] = Down{true, nowMs, 0};
      linkLog_.onDrop(node, registry_.node(node), nowMs, inGame, radioChannel_, channelSurvey().near(radioChannel_));
      Serial.printf("# node %u offline (rssi %d, min %d)\n", node, registry_.node(node).rssi,
                    NodeRegistry::recentRssiMin(registry_.node(node)));
    }
    link_.forget(node);
    if (engine_.isActive() && engine_.laneInUse(nodeIdToLane(node))) {
      // An interruption the players didn't cause: anyone may restart the game for free.
      interrupted_ = true;
      ++nodesRev_;
      if (engine_.state() != GameState::Paused) {
        engine_.pause(nowMs);
        web_.broadcast(msg::error("node_offline", String("หุ่น ") + node + " ขาดการเชื่อมต่อ เกมหยุดชั่วคราว"));
      }
    }
    if (crosstalk_.active() && crosstalk_.nodeId() == node) stopCrosstalk();
  }
}

void App::watchRadio(uint32_t nowMs) {
  if (nowMs - lastRadioCheckMs_ < 1000) return;
  lastRadioCheckMs_ = nowMs;
  // With the cloud on, the radio follows the shop router: if the router changes channel
  // (its "auto channel") the hub's Wi-Fi and the mannequins' link move with it.
  uint8_t primary = 0;
  wifi_second_chan_t second = WIFI_SECOND_CHAN_NONE;
  const bool moved = esp_wifi_get_channel(&primary, &second) == ESP_OK && primary != 0 && primary != radioChannel_;
  // Twice in a row: a scan (shop Wi-Fi reconnect) passes through every channel, and the
  // beacons tell the mannequins to follow this one.
  const bool settled = moved && primary == channelCandidate_;
  channelCandidate_ = moved ? primary : 0;
  // Until it is settled the beacons carry channel 0, which the mannequins ignore: the
  // old channel may already be wrong, and a passing scan channel never was right.
  link_.setChannel(moved ? 0 : radioChannel_);
  if (settled) {
    channelCandidate_ = 0;
    Serial.printf("# radio moved from channel %u to %u\n", radioChannel_, primary);
    linkLog_.onHubEvent(HubEventKind::Channel, nowMs, radioChannel_, primary);
    radioChannel_ = primary;
    link_.setChannel(primary);
    setSurveyChannel(primary);
  }
  if (!cloud_.enabled()) return;
  const bool up = WiFi.status() == WL_CONNECTED;
  if (up == routerUp_) return;
  routerUp_ = up;
  if (up) {
    linkLog_.onHubEvent(HubEventKind::RouterJoined, nowMs, radioChannel_);
  } else {
    linkLog_.onHubEvent(HubEventKind::RouterLost, nowMs, CloudLink::disconnectReason());
  }
}

void App::sendLinkLog() {
  sentLinkRev_ = linkLog_.revision();
  toAdmins(msg::linkLog(linkLog_, millis(), hasClock_ ? epochOffsetMs_ : 0));
}

void App::broadcastState(uint32_t nowMs, bool changed) {
  lastBroadcastMs_ = nowMs;
  lastBroadcastRev_ = engine_.revision();
  broadcastNodesRev_ = nodesRev_;
  const String json = msg::state(engine_.snapshot(nowMs), nowMs, registry_, busyReason(), interrupted_, pauseReason_);
  web_.broadcast(json);
  web_.publishState(json);
  // Phones on the hub Wi-Fi get a keepalive every second; the cloud copy only on
  // real changes (it carries its own timestamp), which keeps Firebase traffic low.
  if (changed) cloud_.publishState(json);
}

const char* App::busyReason() const {
  if (ota_.busy()) return "updating";
  return crosstalk_.active() ? "tuning" : nullptr;
}

void App::tickOta(uint32_t nowMs) {
  ota_.confirmBoot(storageOk_, radioOk_, nowMs);
  for (uint8_t node = 1; node <= kLaneCount; ++node) {
    const NodeStatus& n = registry_.node(node);
    ota_.setNode(node, n.online && !n.simulated, n.build, n.rssi);
  }
  // Dim the lights of the mannequin that is updating (its supply also feeds Wi-Fi and
  // flash writes), and give the last one its brightness back. Before the job itself.
  if (const uint8_t node = ota_.updatingNode(); node != otaNode_) {
    const uint8_t before = otaNode_;
    otaNode_ = node;
    link_.setBusyBeacons(node != 0);
    if (before != 0) pushConfig(before);
    if (node != 0) pushConfig(node);
  }
  String incident;
  while (ota_.takeIncident(incident)) {
    JsonDocument e;
    if (deserializeJson(e, incident) == DeserializationError::Ok) incidents_.add(cloud_, e, epochNow(nowMs));
  }
  // The install wants a mannequin updated: hand it the file details and our Wi-Fi.
  if (const uint8_t node = ota_.takeNodeRequest()) {
    proto::OtaMsg m = {};
    ota_.nodeImage(m.build, m.size, m.md5);
    strncpy(m.ssid, settings_.wifi.ssid.c_str(), sizeof(m.ssid) - 1);
    strncpy(m.pass, settings_.wifi.password.c_str(), sizeof(m.pass) - 1);
    link_.sendOta(node, m);
  }
  if (ota_.revision() != otaRev_ && nowMs - lastOtaMs_ >= 300 && !admins_.empty()) {
    otaRev_ = ota_.revision();
    lastOtaMs_ = nowMs;
    toAdmins(msg::ota(ota_.status()));
  }
}

uint64_t App::epochNow(uint32_t nowMs) const {
  return hasClock_ ? static_cast<uint64_t>(epochOffsetMs_ + static_cast<int64_t>(nowMs)) : 0;
}

Role App::roleOf(uint32_t client) const {
  // The public site's admins are the owners (Firebase admin role); cloudAllowed() still limits them.
  if (client == kCloudClient) return Role::Director;
  for (const AdminSession& a : admins_) {
    if (a.client == client) return a.role;
  }
  return Role::None;
}

bool App::isAdmin(uint32_t client) const { return roleOf(client) != Role::None; }

namespace {

// The lowest level that may run an admin command. Anything not listed is the director's.
Role requiredRole(const char* type) {
  static const char* const kStaff[] = {
      "get_settings", "member_search", "identify", "calibrate", "reboot_node", "tune", "crosstalk_start", "crosstalk_cancel",
  };
  static const char* const kManager[] = {
      "member_reset_pin", "member_delete_admin", "save_zones", "save_node", "apply_suggested", "led_test", "sim_nodes",
  };
  for (const char* t : kStaff) {
    if (strcmp(type, t) == 0) return Role::Staff;
  }
  for (const char* t : kManager) {
    if (strcmp(type, t) == 0) return Role::Manager;
  }
  return Role::Director;
}

const char* roleName(Role r) {
  switch (r) {
    case Role::Staff: return "พนักงาน";
    case Role::Manager: return "ผู้จัดการ";
    case Role::Director: return "เจ้าของ";
    case Role::None: break;
  }
  return "";
}

}  // namespace

void App::reply(uint32_t client, const String& m) {
  if (client == kCloudClient) {
    if (cloudReplies_.size() < 8) cloudReplies_.push_back(m);
  } else {
    if (m.startsWith("{\"t\":\"error\"")) noteProblem(client, m);
    web_.sendTo(client, m);
  }
}

namespace {

// What an admin may do from the public site: look, update, restart, test, and set up the
// whole system (sensors, lights, Wi-Fi, PINs, internet). What the shop sells stays on the
// range's own Wi-Fi: prices, guns, payment, game rules, orders and changing members. The
// public site shows prices, rules and members read only.
bool cloudAllowed(const char* type) {
  static const char* const kAllowed[] = {
      "status", "ota_check", "ota_install", "reboot_hub", "reboot_node", "identify", "led_test", "calibrate",
      "sim_nodes", "save_node", "save_zones", "save_hardware", "tune", "crosstalk_start", "crosstalk_cancel",
      "apply_suggested", "save_wifi", "save_cloud", "set_pins", "member_search", "start", "ready_go", "stop", "pause", "pause_reason", "resume", "reset", "sim_hit", "clear_history", "delete_games", "factory_reset",
  };
  for (const char* t : kAllowed) {
    if (strcmp(type, t) == 0) return true;
  }
  return false;
}

// A command's arguments for the developer log: secrets masked, kept short.
String logArgs(JsonObjectConst cmd) {
  static const char* const kSkip[] = {"t", "by", "at", "epoch_ms"};
  // Whole objects that hold passwords, and fields that identify a customer (last4 is
  // what staff check before resetting a member PIN; q may be a phone number).
  static const char* const kHidden[] = {"wifi", "cloud", "last4", "q"};
  // Any key containing these is a secret, whatever the command calls it (pin, new_pin, ap_password...).
  static const char* const kSecretPart[] = {"pin", "pass", "secret", "token", "key"};
  JsonDocument out;
  for (JsonPairConst kv : cmd) {
    const char* k = kv.key().c_str();
    bool skip = false, secret = false;
    for (const char* x : kSkip) skip = skip || strcmp(k, x) == 0;
    for (const char* x : kHidden) secret = secret || strcmp(k, x) == 0;
    for (const char* x : kSecretPart) secret = secret || strstr(k, x) != nullptr;
    if (skip) continue;
    if (secret) {
      out[k] = "***";
    } else {
      out[k] = kv.value();
    }
  }
  if (out.isNull()) return "";
  String s;
  serializeJson(out, s);
  if (s.length() > 200) {
    // Cut on a character boundary: half a Thai letter is invalid UTF-8 and the cloud rejects the write.
    unsigned cut = 197;
    while (cut > 0 && (static_cast<uint8_t>(s[cut]) & 0xC0) == 0x80) --cut;
    s = s.substring(0, cut) + "...";
  }
  return s;
}

const char* resetReason() {
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "poweron";
    case ESP_RST_SW: return "software";
    case ESP_RST_PANIC: return "panic";
    case ESP_RST_INT_WDT: return "int_wdt";
    case ESP_RST_TASK_WDT: return "task_wdt";
    case ESP_RST_WDT: return "wdt";
    case ESP_RST_BROWNOUT: return "brownout";
    case ESP_RST_DEEPSLEEP: return "deepsleep";
    default: return "other";
  }
}

}  // namespace

void App::runCloudCommands(uint32_t nowMs) {
  CloudLink::RemoteCommand c;
  for (uint8_t i = 0; i < 2 && cloud_.takeCommand(c); ++i) {
    JsonDocument doc;
    const bool parsed = deserializeJson(doc, c.json) == DeserializationError::Ok && doc["t"].is<const char*>();
    const char* type = parsed ? doc["t"].as<const char*>() : "?";
    cloudReplies_.clear();
    cloudPrev_ = "";
    bool ok = true;
    if (!parsed || !cloudAllowed(type)) {
      ok = false;
      reply(kCloudClient, msg::error("not_allowed", String("คำสั่ง ") + type + " สั่งจากเว็บไม่ได้ ทำได้บน WiFi สนามเท่านั้น"));
    } else if (strcmp(type, "status") != 0) {
      onCommand(kCloudClient, doc.as<JsonObjectConst>(), nowMs);
      if (strcmp(type, "reboot_hub") == 0) rebootAtMs_ = nowMs + 6000;  // let the log reach Firebase first
    }
    Serial.printf("# cloud: ran web command %s (%s)\n", type, c.id.c_str());
    adminStatusDue_ = true;
    if (strcmp(type, "status") == 0) continue;  // just wakes up the dev session: no log entry

    JsonDocument entry;
    entry["t"] = type;  // a refused one too: the developer needs to see what was tried
    entry["done"][".sv"] = "timestamp";
    if (parsed) {
      if (doc["at"].is<double>()) entry["at"] = doc["at"];  // when it was sent: done - at = waiting time
      if (doc["by"].is<const char*>()) entry["by"] = doc["by"];
      const String args = logArgs(doc.as<JsonObjectConst>());
      if (args.length()) entry["args"] = args;
    }
    addContext(entry["ctx"].to<JsonObject>(), nowMs);
    JsonArray replies = entry["replies"].to<JsonArray>();
    for (const String& r : cloudReplies_) {
      replies.add(serialized(r));
      if (r.startsWith("{\"t\":\"error\"")) ok = false;
    }
    entry["ok"] = ok;
    if (ok && cloudPrev_.length()) entry["prev"] = serialized(cloudPrev_);
    String log;
    serializeJson(entry, log);
    cloud_.publishLog(c.id, log);
    cloudReplies_.clear();
  }
}

void App::addContext(JsonObject o, uint32_t nowMs) const {
  o["build"] = kFirmwareBuild;
  o["up_s"] = nowMs / 1000;
  o["heap"] = ESP.getFreeHeap();
  o["game"] = toString(engine_.state());
  if (const char* busy = busyReason()) o["busy"] = busy;
  o["admins"] = admins_.size();
}

void App::noteProblem(uint32_t client, const String& reply) {
  const uint32_t nowMs = millis();
  ++problemsTotal_;
  if (problems_.size() >= kMaxProblems) problems_.erase(problems_.begin());
  Problem p;
  p.epochMs = epochNow(nowMs);
  p.upS = nowMs / 1000;
  p.cmd = phoneCmd_ ? String((*phoneCmd_)["t"] | "?") : String("-");
  if (phoneCmd_) p.args = logArgs(*phoneCmd_);
  const Role r = roleOf(client);
  p.role = r == Role::None ? "ลูกค้า" : roleName(r);
  JsonDocument d;
  if (deserializeJson(d, reply) == DeserializationError::Ok) {
    p.code = d["code"] | "";
    p.msg = d["msg"] | "";
  }
  p.game = toString(engine_.state());
  p.heap = ESP.getFreeHeap();
  problems_.push_back(std::move(p));
  if (cloud_.devSession()) adminStatusDue_ = true;  // a developer is watching: show it now
}

// Hub health for developers at /admin/status (admins only): the same messages the
// admin page gets on the range's Wi-Fi, plus memory and uptime.
void App::publishAdminStatus(uint32_t nowMs) {
  if (!cloud_.enabled()) return;
  const uint32_t gap = cloud_.devSession() ? 5000 : 60000;
  if (!adminStatusDue_ && nowMs - lastAdminStatusMs_ < gap) return;
  if (adminStatusDue_ && nowMs - lastAdminStatusMs_ < 1000) return;  // a burst of commands
  adminStatusDue_ = false;
  lastAdminStatusMs_ = nowMs;

  JsonDocument sys;
  sys["fw"] = kFirmwareVersion;
  sys["build"] = kFirmwareBuild;
  sys["uptime_s"] = nowMs / 1000;
  sys["reset"] = resetReason();
  sys["heap"] = ESP.getFreeHeap();
  sys["heap_min"] = ESP.getMinFreeHeap();
  sys["heap_block"] = ESP.getMaxAllocHeap();
  sys["psram"] = ESP.getFreePsram();
  sys["storage_ok"] = storageOk_;
  sys["radio_ok"] = radioOk_;
  sys["admins"] = admins_.size();
  sys["clock"] = hasClock_;
  String sysJson;
  serializeJson(sys, sysJson);

  String s = "{\"at\":{\".sv\":\"timestamp\"},\"sys\":" + sysJson;
  s += ",\"nodes\":" + msg::nodesDetail(registry_, settings_);
  s += ",\"health\":" + msg::sensorHealth(health_, registry_);
  s += ",\"shots\":" + shotsJson(nowMs);
  s += ",\"hardware\":" + msg::hardware(settings_);
  s += ",\"settings\":" + msg::cloudSettings(settings_);
  if (crosstalk_.active() || crosstalk_.done()) {
    s += ",\"crosstalk\":" + msg::crosstalk(crosstalk_, hasReport_ ? &lastReport_ : nullptr);
  }
  if (!cloud_.devSession()) memberQuery_ = "";  // the developer left: back to the latest members
  s += ",\"members\":" + msg::cloudMembers(members_.book().search(memberQuery_.c_str(), kMembersShown),
                                            members_.book().all().size(), memberQuery_);
  s += ",\"ota\":" + msg::ota(ota_.status());
  s += ",\"cloud\":" + msg::cloudStatus(cloud_.status());
  s += ",\"link_log\":" + msg::linkLog(linkLog_, nowMs, hasClock_ ? epochOffsetMs_ : 0);
  s += ",\"storage\":" +
       msg::storageStatus(storage::dataUsage(), history_.count(), HistoryStore::kKeep, archive_.status());
  {
    JsonDocument pd;
    JsonArray arr = pd.to<JsonArray>();
    for (const Problem& p : problems_) {
      JsonObject o = arr.add<JsonObject>();
      if (p.epochMs) o["at"] = p.epochMs;
      o["up_s"] = p.upS;
      o["cmd"] = p.cmd;
      if (p.args.length()) o["args"] = p.args;
      o["role"] = p.role;
      o["code"] = p.code;
      o["msg"] = p.msg;
      o["game"] = p.game;
      o["heap"] = p.heap;
    }
    String pj;
    serializeJson(pd, pj);
    s += ",\"problems\":" + pj + ",\"problems_total\":" + String(problemsTotal_);
  }
  s += "}";
  cloud_.publishAdminStatus(s);
}

bool App::keepCloudSettings() {
  fs::FS& fs = storage::data();
  // Saved twice before the restart: the first copy is the one known to work.
  if (fs.exists(kCloudPrevPath) && !cloudTrial_) return true;
  JsonDocument doc;
  doc["enabled"] = settings_.cloud.enabled;
  doc["ssid"] = settings_.cloud.ssid;
  doc["password"] = settings_.cloud.password;
  doc["clear_password"] = settings_.cloud.password.length() == 0;  // an open network
  doc["email"] = settings_.cloud.email;
  doc["secret"] = settings_.cloud.secret;
  File f = fs.open(kCloudPrevPath, "w");
  if (!f) return false;
  const size_t want = measureJson(doc);
  const bool ok = serializeJson(doc, f) == want;
  f.close();
  if (!ok) fs.remove(kCloudPrevPath);
  cloudTrial_ = false;  // the next start is the trial; this run is on settings that work
  return ok;
}

void App::tickCloudTrial(uint32_t nowMs) {
  if (!cloudTrial_ || nowMs - lastTrialCheckMs_ < 1000) return;
  lastTrialCheckMs_ = nowMs;
  fs::FS& fs = storage::data();
  if (cloud_.status().everOk) {
    cloudTrial_ = false;
    fs.remove(kCloudPrevPath);
    Serial.println("# cloud: the new internet settings work");
    return;
  }
  if (nowMs < kCloudTrialMs || engine_.isActive() || ota_.busy() || rebootAtMs_ != 0) return;
  cloudTrial_ = false;
  JsonDocument doc;
  File f = fs.open(kCloudPrevPath, "r");
  const bool read = f && deserializeJson(doc, f) == DeserializationError::Ok;
  if (f) f.close();
  fs.remove(kCloudPrevPath);
  String error;
  if (!read || !settings_.applyCloud(doc.as<JsonObjectConst>(), error) || !settings_.save()) {
    Serial.printf("# cloud: could not go back to the previous internet settings %s\n", error.c_str());
    return;
  }
  if (File mark = fs.open(kCloudRevertedPath, "w")) {
    mark.print("1");
    mark.close();
  }
  Serial.println("# cloud: the new internet settings never got online, going back to the previous ones");
  rebootAtMs_ = nowMs + 500;
}

void App::toAdmins(const String& m) {
  for (const AdminSession& a : admins_) web_.sendTo(a.client, m);
}

bool App::persist(uint32_t client) {
  publishAdminData();
  adminStatusDue_ = true;  // the developer page shows the settings as they are now
  if (settings_.save()) return true;
  reply(client, msg::error("storage", "บันทึกค่าลงหน่วยความจำไม่สำเร็จ"));
  return false;
}

void App::publishAdminData() {
  JsonDocument doc;
  settings_.toJson(doc.to<JsonObject>(), true);
  String json;
  serializeJson(doc, json);
  web_.publishAdmin(settings_.pins.director, json);  // backup, restore, payment picture: director only
}

void App::sendStorageStatus() {
  toAdmins(msg::storageStatus(storage::dataUsage(), history_.count(), HistoryStore::kKeep, archive_.status()));
}

void App::restoreBackup() {
  // Runs on the app task, which owns settings and history. The upload was
  // written to kRestorePath by the web server and its PIN already checked.
  fs::FS& fs = storage::data();
  String error;
  File f = fs.open(WebServer::kRestorePath, "r");
  if (engine_.isActive() || crosstalk_.active()) {
    error = "หยุดเกมหรือการจูนก่อนกู้คืน";
  } else if (!f) {
    error = "ไม่พบไฟล์ที่อัปโหลด";
  } else {
    JsonDocument doc;
    const String header = f.readStringUntil('\n');
    HubSettings restored = settings_;
    uint16_t games = 0;
    if (deserializeJson(doc, header) != DeserializationError::Ok || doc["t"] != kBackupMagic ||
        doc["v"].as<int>() != 1) {
      error = "ไม่ใช่ไฟล์สำรองของ Zombie Blaster";
    } else if (!restored.applyAll(doc["settings"].as<JsonObjectConst>(), true, error)) {
      error = "ค่าตั้งในไฟล์ไม่ถูกต้อง: " + error;
    } else if (!doc["member_store"].isNull() &&
               !(members_.replaceFrom(doc["member_store"]["members"].as<JsonArrayConst>(), doc["member_store"]["next"] | 0UL) &&
                 members_.save())) {
      error = "กู้ข้อมูลสมาชิกไม่สำเร็จ";
    } else if (history_.replaceFrom(f, games, error)) {
      // History is already replaced, so always reboot: everything (Wi-Fi, engine,
      // node configs) then comes up from what is actually on flash.
      rebootAtMs_ = millis() + kRestoreRebootMs;
      fs.remove(kCloudPrevPath);  // it belongs to the settings being replaced
      if (restored.save()) {
        toAdmins(msg::ok("restore", String("กู้คืนแล้ว: ประวัติ ") + games + " เกม และค่าตั้งทั้งหมด hub จะรีสตาร์ท"));
      } else {
        error = "กู้ประวัติแล้ว แต่บันทึกค่าตั้งไม่สำเร็จ hub จะรีสตาร์ทด้วยค่าตั้งเดิม";
      }
    }
  }
  if (f) f.close();
  fs.remove(WebServer::kRestorePath);
  if (error.length() > 0) toAdmins(msg::error("restore", "กู้คืนไม่สำเร็จ: " + error));
}

// ---------------------------------------------------------------- commands

void App::onCommand(uint32_t client, JsonObjectConst cmd, uint32_t nowMs) {
  const char* type = cmd["t"];

  if (strcmp(type, "time") == 0) {
    // Phones know the wall-clock time; the hub has no RTC. Used to stamp history.
    const double epoch = cmd["epoch_ms"] | 0.0;
    if (epoch > 1.6e12) {
      epochOffsetMs_ = static_cast<int64_t>(epoch) - static_cast<int64_t>(nowMs);
      hasClock_ = true;
    }
  } else if (strcmp(type, "auth") == 0) {
    const Role role = settings_.roleForPin(cmd["pin"] | "");
    const bool ok = role != Role::None;
    admins_.erase(std::remove_if(admins_.begin(), admins_.end(), [client](const AdminSession& a) { return a.client == client; }),
                  admins_.end());
    if (ok) admins_.push_back({client, role});
    reply(client, msg::authResult(static_cast<uint8_t>(role)));
    if (ok) {
      reply(client, msg::settings(settings_));
      reply(client, msg::nodesDetail(registry_, settings_));
      reply(client, msg::storageStatus(storage::dataUsage(), history_.count(), HistoryStore::kKeep, archive_.status()));
      reply(client, msg::cloudStatus(cloud_.status()));
      reply(client, msg::ota(ota_.status()));
      reply(client, msg::linkLog(linkLog_, nowMs, hasClock_ ? epochOffsetMs_ : 0));
    }
  } else if (strcmp(type, "logout") == 0) {
    admins_.erase(std::remove_if(admins_.begin(), admins_.end(), [client](const AdminSession& a) { return a.client == client; }),
                  admins_.end());
    reply(client, msg::authResult(0));
  } else if (strncmp(type, "member_", 7) == 0 && strcmp(type, "member_search") != 0 &&
             strcmp(type, "member_reset_pin") != 0 && strcmp(type, "member_delete_admin") != 0) {
    onMemberCommand(client, type, cmd, nowMs);
  } else if (strcmp(type, "order") == 0 || strcmp(type, "order_paid") == 0 || strcmp(type, "order_cancel") == 0 ||
             strcmp(type, "order_want") == 0) {
    onOrderCommand(client, type, cmd, nowMs);
  } else if (strcmp(type, "start") == 0) {
    startGame(client, cmd, nowMs);
  } else if (strcmp(type, "pause") == 0) {
    engine_.pause(nowMs);
    pauseReason_ = nullptr;
  } else if (strcmp(type, "pause_reason") == 0) {
    // Paused: say why on every screen (the gun jammed, the players are refilling).
    if (engine_.state() != GameState::Paused) return;
    const char* r = cmd["reason"] | "";
    pauseReason_ = strcmp(r, "gun") == 0 ? "gun" : strcmp(r, "ammo") == 0 ? "ammo" : nullptr;
    ++nodesRev_;
  } else if (strcmp(type, "ready_go") == 0) {
    // Waiting for the ready shots: start the countdown without them (whoever pressed START).
    engine_.startCountdown(nowMs);
  } else if (strcmp(type, "restart") == 0) {
    restartGame(client, cmd, nowMs);
  } else if (strcmp(type, "stop") == 0) {
    engine_.stop(nowMs);
  } else if (strcmp(type, "resume") == 0) {
    if (!laneNodesOnline()) {
      reply(client, msg::error("node_offline", "รอให้หุ่นที่ใช้ในเกมนี้กลับมาออนไลน์ก่อน"));
    } else if (engine_.resume(nowMs)) {
      pauseReason_ = nullptr;
    }
  } else if (strcmp(type, "reset") == 0) {
    engine_.reset();
  } else if (strcmp(type, "sim_hit") == 0) {
    // Tap-to-shoot: managers and up always; everyone when the mannequin is simulated (test mode).
    uint8_t node = 0;
    const long zone = cmd["zone"] | -1L;
    if (!validNode(cmd, node) || zone < 0 || zone >= kZoneCount) return;
    if (roleOf(client) < Role::Manager && !registry_.node(node).simulated) {
      return reply(client, msg::error("auth_required", "ยิงจำลองได้เฉพาะผู้จัดการขึ้นไป"));
    }
    if (engine_.state() != GameState::Running && !engine_.waitingReady()) {
      return reply(client, msg::error("not_running", "ยังไม่ได้เริ่มเกม"));
    }
    engine_.onHit(nodeIdToLane(node), static_cast<uint8_t>(zone), nowMs, nowMs);
  } else if (isAdmin(client)) {
    onAdminCommand(client, type, cmd, nowMs);
  } else {
    reply(client, msg::error("auth_required", "ต้องใส่ PIN ผู้ดูแลก่อน"));
  }
}

bool App::laneNodesOnline() const {
  for (uint8_t node = 1; node <= kLaneCount; ++node) {
    if (engine_.laneInUse(nodeIdToLane(node)) && !registry_.node(node).online) return false;
  }
  return true;
}

void App::startGame(uint32_t client, JsonObjectConst cmd, uint32_t nowMs) {
  if (!cmd["order"].isNull()) {
    // A paid order: play exactly what was paid for.
    Order* o = findOrder(cmd["order"] | 0UL);
    if (o == nullptr) return reply(client, msg::error("order_gone", "ไม่พบรายการนี้ (ถูกยกเลิกหรือหมดเวลา)"));
    if (!isAdmin(client) && (cmd["token"] | 0UL) != o->token) {
      return reply(client, msg::error("order_token", "เริ่มเกมได้จากเครื่องที่สั่งรายการนี้เท่านั้น"));
    }
    if (!o->paid) return reply(client, msg::error("order_unpaid", "รอพนักงานยืนยันการรับเงินก่อน"));
    const uint32_t id = o->id;
    if (launchGame(client, o->req, nowMs)) {
      orders_.erase(std::remove_if(orders_.begin(), orders_.end(), [id](const Order& x) { return x.id == id; }),
                    orders_.end());
      broadcastOrders(nowMs);
    }
    return;
  }

  StartRequest req;
  if (cmd["test"] | false) {
    // Hardware test from the admin page: an IPSC run that is never priced, saved or ranked.
    if (!isAdmin(client)) return reply(client, msg::error("auth_required", "ต้องใส่ PIN ผู้ดูแลก่อน"));
    req.mode = GameMode::Ipsc;
    req.names[0] = "TEST";
    req.sale.test = true;
    launchGame(client, req, nowMs);
    return;
  }
  if (!priceRequest(client, cmd, req)) return;
  if (cmd["free"] | false) {
    // Owner's free play: any mode, nothing charged, marked in the history.
    if (roleOf(client) != Role::Director) {
      return reply(client, msg::error("forbidden", "เล่นฟรีได้เฉพาะเจ้าของ (PIN ระดับเจ้าของ)"));
    }
    req.sale.charged = false;
    req.sale.trial = false;
    req.sale.free = true;
    req.sale.total = 0;
    req.sale.price.fill(0);
  } else if (settings_.pricing.enabled && !isStaff(client, cmd)) {
    // With pricing on, customers pay through an order; only staff start a game directly.
    return reply(client, msg::error("payment_required", "ชำระเงินที่หน้าชำระเงินก่อน หรือให้พนักงานเริ่มเกม"));
  }
  launchGame(client, req, nowMs);
}

bool App::isStaff(uint32_t client, JsonObjectConst cmd) const {
  return isAdmin(client) || (!cmd["pin"].isNull() && settings_.roleForPin(cmd["pin"] | "") != Role::None);
}

bool App::priceRequest(uint32_t client, JsonObjectConst cmd, StartRequest& req) {
  const int mode = cmd["mode"] | 1;
  req.mode = mode == 2 ? GameMode::Duel : mode == 3 ? GameMode::Ipsc : GameMode::Solo;
  // IPSC test speed has no play time or level: it runs until every target is cleared,
  // and costs a fixed price per player (no trial).
  const bool ipsc = req.mode == GameMode::Ipsc;
  if (!ipsc) {
    req.difficulty = static_cast<Difficulty>(cmd["difficulty"] | 1);
    req.durationS = cmd["duration_s"] | 60;
    // Fix the pace now: an order plays the number of targets it was sold with.
    const uint8_t level = static_cast<uint8_t>(req.difficulty);
    if (level < game::kDifficultyCount) req.timing = settings_.game.difficulty[level];
  }

  // Price the game here, never on the phone.
  const game::PriceList& prices = settings_.pricing;
  const bool trial = !ipsc && prices.enabled && (cmd["trial"] | false);
  game::QuoteRequest q;
  q.durationS = req.durationS;
  q.trial = trial;
  q.ipsc = ipsc;
  q.players = req.mode == GameMode::Duel ? 2 : 1;
  JsonArrayConst guns = cmd["guns"].as<JsonArrayConst>();
  for (uint8_t p = 0; p < kMaxPlayers; ++p) q.gun[p] = p < guns.size() ? guns[p].as<int>() : -1;
  if (prices.enabled || !prices.guns.empty()) {
    const game::Quote quote = game::quote(prices, q);
    switch (quote.error) {
      case game::QuoteError::BadDuration:
        reply(client, msg::error("bad_duration", "เวลาเล่นนี้ไม่มีในรายการราคา"));
        return false;
      case game::QuoteError::NoGun:
        reply(client, msg::error("no_gun", "เลือกปืนก่อนเริ่มเกม"));
        return false;
      case game::QuoteError::BadGun:
        reply(client, msg::error("bad_gun", "ไม่พบปืนที่เลือก รีเฟรชหน้าเว็บแล้วลองใหม่"));
        return false;
      case game::QuoteError::None:
        break;
    }
    req.durationS = quote.durationS;
    req.sale.charged = prices.enabled;
    req.sale.trial = trial;
    req.sale.total = prices.enabled ? quote.total : 0;
    for (uint8_t p = 0; p < q.players; ++p) {
      if (prices.enabled) req.sale.price[p] = quote.price[p];
      if (q.gun[p] >= 0 && q.gun[p] < static_cast<int>(prices.guns.size())) req.sale.gun[p] = prices.guns[q.gun[p]].name;
    }
  }
  // Each player is a guest name, or {member, token} from a phone that signed in.
  JsonArrayConst players = cmd["players"].as<JsonArrayConst>();
  for (uint8_t p = 0; p < q.players; ++p) {
    JsonVariantConst v = players[p];
    if (v.is<JsonObjectConst>()) {
      const game::Member* m = members_.fromToken(v["member"] | 0UL, v["token"] | static_cast<const char*>(nullptr));
      if (m == nullptr) {
        reply(client, msg::error("member_token", "บัญชีสมาชิกในเครื่องนี้หมดอายุ เข้าสู่ระบบใหม่"));
        return false;
      }
      if (p > 0 && req.sale.member[0] == m->id) {
        reply(client, msg::error("member_twice", "ผู้เล่นทั้งสองเป็นสมาชิกคนเดียวกันไม่ได้"));
        return false;
      }
      req.names[p] = m->name;
      req.sale.member[p] = m->id;
      continue;
    }
    const String name = cleanName(v.as<const char*>(), p);
    if (name.length() == 0) {
      reply(client, msg::error("no_name", "กรอกชื่อผู้เล่นก่อนเริ่มเกม"));
      return false;
    }
    // Members' names are theirs: a guest can't play (and rank) under one.
    if (members_.book().findByName(name.c_str()) != nullptr) {
      reply(client, msg::error("member_name", String("ชื่อ \"") + name + "\" เป็นชื่อสมาชิก เข้าสู่ระบบสมาชิกหรือใช้ชื่ออื่น"));
      return false;
    }
    req.names[p] = name.c_str();
  }
  return true;
}

bool App::launchGame(uint32_t client, StartRequest req, uint32_t nowMs) {
  if (ota_.busy()) {
    reply(client, msg::error("busy", "กำลังอัปเดตระบบ รอสักครู่"));
    return false;
  }
  if (crosstalk_.active()) {
    reply(client, msg::error("busy", "กำลังจูนเซนเซอร์อยู่"));
    return false;
  }
  // Solo/IPSC play on whichever mannequins are online, so the game still runs when
  // one is missing or broken. Duel needs both.
  for (uint8_t node = 1; node <= kLaneCount; ++node) {
    const bool online = registry_.node(node).online;
    if (!online && req.mode == GameMode::Duel) {
      reply(client, msg::error("node_offline", String("หุ่น ") + node + " ยังไม่ออนไลน์"));
      return false;
    }
    req.useLane[nodeIdToLane(node)] = online;
  }
  for (uint8_t l = 0; l < kLaneCount; ++l) req.zoneMask[l] = settings_.nodes[l].zonesEnabled;
  req.seed = esp_random();
  // Each player's magazine, from the gun they chose: decides the reload breaks.
  for (uint8_t p = 0; p < kMaxPlayers; ++p) {
    req.magRounds[p] = 0;
    for (const game::Gun& gun : settings_.pricing.guns) {
      if (!req.sale.gun[p].empty() && gun.name == req.sale.gun[p]) req.magRounds[p] = gun.magRounds;
    }
  }

  for (uint8_t node = 1; node <= kLaneCount; ++node) {
    if (tuningMask_ & (1u << node)) setTuning(node, false);
  }
  const StartError err = engine_.start(req, nowMs);
  if (err != StartError::None) {
    reply(client, msg::error(toString(err), startErrorText(err)));
    return false;
  }
  currentReq_ = req;
  interrupted_ = false;
  pauseReason_ = nullptr;
  return true;
}

void App::restartGame(uint32_t client, JsonObjectConst cmd, uint32_t nowMs) {
  if (engine_.state() != GameState::Paused) {
    return reply(client, msg::error("not_paused", "เริ่มเล่นใหม่ได้เมื่อเกมหยุดชั่วคราวเท่านั้น"));
  }
  // A mannequin dropping is not the players' doing; a pause they made themselves needs
  // staff, or a bad run could be paused and replayed for free.
  if (!interrupted_ && !isStaff(client, cmd)) {
    return reply(client, msg::error("restart_staff", "พักเกมเอง ต้องให้พนักงานใส่ PIN เพื่อเริ่มเล่นใหม่ฟรี"));
  }
  // Check before stopping anything: the new game must be able to start.
  uint8_t online = 0;
  for (uint8_t node = 1; node <= kLaneCount; ++node) online += registry_.node(node).online ? 1 : 0;
  if (online == 0 || (currentReq_.mode == GameMode::Duel && online < kLaneCount)) {
    return reply(client, msg::error("node_offline", currentReq_.mode == GameMode::Duel
                                                        ? "โหมดดวลต้องรอหุ่นกลับมาออนไลน์ครบ 2 ตัวก่อน"
                                                        : "รอหุ่นกลับมาออนไลน์อย่างน้อย 1 ตัวก่อน"));
  }

  StartRequest req = currentReq_;
  // The interrupted game is saved as stopped with its payment, under this id.
  const uint32_t paidId = history_.nextId();
  restarting_ = true;
  engine_.stop(nowMs);
  restarting_ = false;
  if (!req.sale.test) {
    // Same players and rules, nothing charged again; points back to the game that was
    // paid for (the first one, if this is a restart of a restart).
    if (req.sale.refGame == 0) req.sale.refGame = paidId;
    req.sale.charged = false;
    req.sale.free = false;
    req.sale.pay = game::PayMethod::Unknown;
    req.sale.total = 0;
    req.sale.price.fill(0);
  }
  if (!launchGame(client, req, nowMs)) {
    if (req.sale.test) return;
    // Keep what was paid for: a paid order staff (or this phone) can start later.
    Order o;
    o.id = nextOrderId_++;
    o.token = esp_random() | 1u;
    o.createdMs = nowMs;
    o.paid = true;
    o.req = req;
    if (orders_.size() >= kMaxOrders) {
      auto oldest = std::find_if(orders_.begin(), orders_.end(), [](const Order& x) { return !x.paid; });
      if (oldest != orders_.end()) orders_.erase(oldest);
    }
    orders_.push_back(o);
    broadcastOrders(nowMs);
    reply(client, msg::error("restart_failed", String("เริ่มใหม่ไม่สำเร็จ เก็บไว้เป็นรายการ #") + o.id +
                                                   " (จ่ายแล้ว) ให้พนักงานกดเริ่มจากหน้าผู้ดูแล"));
  }
}

// ---------------------------------------------------------------- paid orders

Order* App::findOrder(uint32_t id) {
  for (Order& o : orders_) {
    if (o.id == id) return &o;
  }
  return nullptr;
}

void App::broadcastOrders(uint32_t nowMs) { web_.broadcast(msg::orders(orders_, nowMs)); }

void App::expireOrders(uint32_t nowMs) {
  const size_t before = orders_.size();
  orders_.erase(std::remove_if(orders_.begin(), orders_.end(),
                               [nowMs](const Order& o) { return !o.paid && nowMs - o.createdMs > kUnpaidOrderTtlMs; }),
                orders_.end());
  if (orders_.size() != before) broadcastOrders(nowMs);
}

void App::onOrderCommand(uint32_t client, const char* type, JsonObjectConst cmd, uint32_t nowMs) {
  if (strcmp(type, "order") == 0) {
    if (!settings_.pricing.enabled) return reply(client, msg::error("pricing_off", "ระบบราคาปิดอยู่ กด START ได้เลย"));
    Order o;
    if (!priceRequest(client, cmd, o.req)) return;
    // One unpaid order per phone: a customer who goes back and picks another game
    // replaces the order they placed before, so staff never see a pile of stale ones.
    // A paid order is money taken and is never replaced this way.
    if (Order* prev = findOrder(cmd["replace"] | 0UL)) {
      if (!prev->paid && (cmd["replace_token"] | 0UL) == prev->token) {
        const uint32_t prevId = prev->id;
        orders_.erase(std::remove_if(orders_.begin(), orders_.end(), [prevId](const Order& x) { return x.id == prevId; }),
                      orders_.end());
      }
    }
    if (orders_.size() >= kMaxOrders) {
      // Make room by dropping the oldest unpaid order; paid ones are money taken.
      auto oldest = std::find_if(orders_.begin(), orders_.end(), [](const Order& x) { return !x.paid; });
      if (oldest == orders_.end()) return reply(client, msg::error("orders_full", "มีรายการที่จ่ายแล้วรอเล่นเต็มแล้ว"));
      orders_.erase(oldest);
    }
    o.id = nextOrderId_++;
    o.token = esp_random() | 1u;
    o.createdMs = nowMs;
    orders_.push_back(o);
    reply(client, msg::orderCreated(o));
    broadcastOrders(nowMs);
  } else if (strcmp(type, "order_paid") == 0) {
    Order* o = findOrder(cmd["id"] | 0UL);
    if (o == nullptr) return reply(client, msg::error("order_gone", "ไม่พบรายการนี้ (ถูกยกเลิกหรือหมดเวลา)"));
    if (!isStaff(client, cmd)) return reply(client, msg::error("payment_pin", "PIN พนักงานไม่ถูกต้อง"));
    // How the money came in, for the takings by cash / transfer. Older pages send none.
    game::PayMethod how = game::PayMethod::Unknown;
    game::parsePayMethod(cmd["method"] | "", how);
    o->paid = true;
    o->req.sale.pay = how;
    reply(client, msg::ok(type, "ยืนยันรับเงินแล้ว ผู้เล่นกด START ได้เลย"));
    broadcastOrders(nowMs);
  } else if (strcmp(type, "order_want") == 0) {
    // The customer picked how they will pay (so staff know to expect cash).
    Order* o = findOrder(cmd["id"] | 0UL);
    if (o == nullptr || o->paid) return;
    if ((cmd["token"] | 0UL) != o->token && !isStaff(client, cmd)) return;
    game::PayMethod how = game::PayMethod::Unknown;
    if (!game::parsePayMethod(cmd["method"] | "", how) || how == o->want) return;
    o->want = how;
    broadcastOrders(nowMs);
  } else if (strcmp(type, "order_cancel") == 0) {
    Order* o = findOrder(cmd["id"] | 0UL);
    if (o == nullptr) return;
    const bool owner = (cmd["token"] | 0UL) == o->token;
    // A customer may drop an unpaid order; a paid one needs staff (it means a refund).
    if (!(isStaff(client, cmd) || (owner && !o->paid))) {
      return reply(client, msg::error("order_paid", "รายการนี้จ่ายเงินแล้ว ให้พนักงานยกเลิก"));
    }
    const uint32_t id = o->id;
    orders_.erase(std::remove_if(orders_.begin(), orders_.end(), [id](const Order& x) { return x.id == id; }),
                  orders_.end());
    reply(client, msg::ok(type, "ยกเลิกรายการแล้ว"));
    broadcastOrders(nowMs);
  }
}

void App::payImageChanged(uint32_t version) {
  settings_.pricing.payImageVer = version;
  toAdmins(msg::settings(settings_));
  web_.broadcast(msg::publicConfig(settings_));
  cloud_.publishHello(msg::hello(settings_, false));
}

// ---------------------------------------------------------------- members

bool App::saveMembers(uint32_t client) {
  adminStatusDue_ = true;  // the developer page lists them
  if (members_.save()) return true;
  reply(client, msg::error("storage", "บันทึกข้อมูลสมาชิกไม่สำเร็จ"));
  return false;
}

void App::forgetMemberInCloud(const game::Member& m) { cloud_.publishPath(String("members/") + m.key.c_str(), "null"); }

void App::onMemberCommand(uint32_t client, const char* type, JsonObjectConst cmd, uint32_t nowMs) {
  game::MemberBook& book = members_.book();
  if (strcmp(type, "member_register") == 0) {
    if (!(cmd["consent"] | false)) {
      return reply(client, msg::error("consent", "ติ๊กยินยอมให้เก็บข้อมูลก่อนสมัครสมาชิก"));
    }
    uint32_t id = 0;
    const game::MemberError e =
        book.add(cmd["name"] | "", cmd["pin"] | "", cmd["last4"] | "", MemberStore::randomHex(8).c_str(),
                 MemberStore::randomHex(16).c_str(), epochNow(nowMs), id);
    switch (e) {
      case game::MemberError::None:
        break;
      case game::MemberError::NameTaken:
        return reply(client, msg::error("member_taken", "ชื่อนี้มีสมาชิกใช้แล้ว ใช้ชื่ออื่น หรือเข้าสู่ระบบ"));
      case game::MemberError::BadPin:
        return reply(client, msg::error("member_pin", "PIN ต้องเป็นตัวเลข 4 หลัก"));
      case game::MemberError::BadLast4:
        return reply(client, msg::error("member_last4", "เบอร์ต้องเป็นตัวเลข 4 หลักท้าย หรือเว้นว่าง"));
      case game::MemberError::Full:
        return reply(client, msg::error("member_full", "สมาชิกเต็มแล้ว ติดต่อพนักงาน"));
      default:
        return reply(client, msg::error("member_name", "กรอกชื่อ (ไม่เกิน 16 ตัวอักษร)"));
    }
    if (!saveMembers(client)) {
      book.remove(id);
      return;
    }
    const game::Member* m = book.find(id);
    reply(client, msg::member(*m, members_.tokenFor(*m)));
    reply(client, msg::ok(type, String("สมัครสมาชิกแล้ว รหัสสมาชิก ") + game::memberNo(m->id).c_str() + " ยินดีต้อนรับ " + m->name.c_str()));
  } else if (strcmp(type, "member_login") == 0) {
    const std::string key = game::nameKey(cmd["name"] | "");
    if (members_.limiter().locked(key, nowMs)) {
      return reply(client, msg::error("member_locked", "ใส่ PIN ผิดหลายครั้ง รอ 5 นาทีแล้วลองใหม่ หรือให้พนักงานรีเซ็ต PIN"));
    }
    const game::Member* m = book.findByName(cmd["name"] | "");
    if (m == nullptr || !book.checkPin(*m, cmd["pin"] | "")) {
      members_.limiter().fail(key, nowMs);
      return reply(client, msg::error("member_login", "ชื่อหรือ PIN ไม่ถูกต้อง"));
    }
    members_.limiter().succeed(key);
    reply(client, msg::member(*m, members_.tokenFor(*m)));
  } else if (strcmp(type, "member_suggest") == 0) {
    const char* typed = cmd["q"] | "";
    reply(client, msg::memberSuggest(typed, book.suggest(typed, 6)));
  } else if (strcmp(type, "member_check") == 0) {
    // A phone checks the members it remembers; stale ones are dropped there.
    const uint32_t id = cmd["id"] | 0UL;
    const game::Member* m = members_.fromToken(id, cmd["token"] | static_cast<const char*>(nullptr));
    reply(client, m != nullptr ? msg::member(*m, members_.tokenFor(*m)) : msg::memberInvalid(id));
  } else if (strcmp(type, "member_delete") == 0) {
    const uint32_t id = cmd["id"] | 0UL;
    const game::Member* m = members_.fromToken(id, cmd["token"] | static_cast<const char*>(nullptr));
    if (m == nullptr) return reply(client, msg::memberInvalid(id));
    forgetMemberInCloud(*m);
    book.remove(id);
    if (saveMembers(client)) {
      reply(client, msg::memberInvalid(id));
      reply(client, msg::ok(type, "ลบบัญชีสมาชิกแล้ว"));
    }
  }
}

void App::onMemberAdminCommand(uint32_t client, const char* type, JsonObjectConst cmd) {
  game::MemberBook& book = members_.book();
  if (strcmp(type, "member_search") == 0 && client == kCloudClient) {
    // The result goes out with the status, which is overwritten: the command log would
    // keep customers' names.
    memberQuery_ = String(cmd["q"] | "").substring(0, game::kMaxMemberNameBytes);
    return reply(client, msg::ok(type, String("พบสมาชิก ") + book.search(memberQuery_.c_str(), kMembersShown).size() + " คน"));
  }
  if (strcmp(type, "member_search") == 0) {
    reply(client, msg::memberList(book.search(cmd["q"] | "", 30)));
    return;
  }
  const uint32_t id = cmd["id"] | 0UL;
  const game::Member* m = book.find(id);
  if (m == nullptr) return reply(client, msg::error("member_gone", "ไม่พบสมาชิกนี้"));
  if (strcmp(type, "member_reset_pin") == 0) {
    if (book.resetPin(id, cmd["pin"] | "", MemberStore::randomHex(8).c_str()) != game::MemberError::None) {
      return reply(client, msg::error("member_pin", "PIN ต้องเป็นตัวเลข 4 หลัก"));
    }
    members_.limiter().succeed(game::nameKey(m->name));
    if (saveMembers(client)) reply(client, msg::ok(type, String("ตั้ง PIN ใหม่ให้ ") + m->name.c_str() + " แล้ว"));
  } else if (strcmp(type, "member_delete_admin") == 0) {
    const String name = m->name.c_str();
    forgetMemberInCloud(*m);
    book.remove(id);
    if (saveMembers(client)) reply(client, msg::ok(type, "ลบสมาชิก " + name + " แล้ว"));
  }
  reply(client, msg::memberList(book.search(cmd["q"] | "", 30)));
}

void App::onAdminCommand(uint32_t client, const char* type, JsonObjectConst cmd, uint32_t nowMs) {
  uint8_t node = 0;
  const bool idle = !engine_.isActive();
  String error;

  const Role need = requiredRole(type);
  if (roleOf(client) < need) {
    return reply(client, msg::error("forbidden", String("ต้องเป็น") + roleName(need) + "ขึ้นไปจึงทำได้"));
  }

  if (strcmp(type, "member_search") == 0 || strcmp(type, "member_reset_pin") == 0 ||
      strcmp(type, "member_delete_admin") == 0) {
    onMemberAdminCommand(client, type, cmd);
  } else if (strcmp(type, "get_settings") == 0) {
    reply(client, msg::settings(settings_));
  } else if (strcmp(type, "ota_check") == 0) {
    ota_.requestCheck();
    reply(client, msg::ota(ota_.status()));
  } else if (strcmp(type, "ota_install") == 0) {
    if (!idle || crosstalk_.active()) return reply(client, msg::error("busy", "อัปเดตได้เฉพาะตอนไม่มีเกมและไม่ได้จูนอยู่"));
    if (!ota_.requestInstall(error)) return reply(client, msg::error("ota", error));
    reply(client, msg::ota(ota_.status()));
  } else if (strcmp(type, "led_test") == 0) {
    const long zone = cmd["zone"] | -1L;
    if (!validNode(cmd, node) || zone < 0 || zone >= kZoneCount || !idle) {
      reply(client, msg::error("bad_request", "ทดสอบไฟได้เฉพาะตอนไม่มีเกม"));
      return;
    }
    nodeLeds(node, static_cast<uint8_t>(1u << zone), kOff, LedColor::Green, kLedTestMs);
  } else if (strcmp(type, "identify") == 0 || strcmp(type, "calibrate") == 0 || strcmp(type, "reboot_node") == 0) {
    if (!validNode(cmd, node)) return reply(client, msg::error("bad_request", "ไม่มีหุ่นหมายเลขนี้"));
    // They stop the sensors or cover the target lights. A paused game is the time to do it.
    if (!idle && engine_.state() != GameState::Paused) {
      return reply(client, msg::error("busy", "กำลังเล่นอยู่ กดพักเกมก่อน"));
    }
    const proto::CommandOp op = strcmp(type, "identify") == 0    ? proto::CommandOp::Identify
                                : strcmp(type, "calibrate") == 0 ? proto::CommandOp::Calibrate
                                                                 : proto::CommandOp::Reboot;
    link_.sendCommand(node, op);
    if (op == proto::CommandOp::Calibrate) forgetHealth(node);
    reply(client, msg::ok(type));
  } else if (strcmp(type, "tune") == 0) {
    if (!validNode(cmd, node) || !idle) return reply(client, msg::error("bad_request", "จูนได้เฉพาะตอนไม่มีเกม"));
    if (client == kCloudClient && !registry_.node(node).online) {
      return reply(client, msg::error("node_offline", String("หุ่น ") + node + " ยังไม่ออนไลน์"));
    }
    setTuning(node, cmd["on"] | false);
    remoteTuneOffAtMs_ = client == kCloudClient && tuningMask_ != 0 ? (nowMs + kRemoteTuneMs) | 1u : 0;
    if (client == kCloudClient) reply(client, msg::ok(type, cmd["on"] | false ? "เปิดโหมดจูนแล้ว ปิดเองใน 10 นาที" : "ปิดโหมดจูนแล้ว"));
  } else if (strcmp(type, "crosstalk_start") == 0) {
    if (!validNode(cmd, node) || !idle) return reply(client, msg::error("bad_request", "ทดสอบได้เฉพาะตอนไม่มีเกม"));
    startCrosstalk(client, node, static_cast<uint8_t>(constrain(cmd["shots"] | 5, 1, 20)));
    remoteTuneOffAtMs_ = 0;
    if (client == kCloudClient && crosstalk_.active()) {
      remoteTuneOffAtMs_ = (nowMs + kRemoteTuneMs) | 1u;
      reply(client, msg::ok(type, "เริ่มทดสอบแล้ว ให้คนที่สนามยิงโซนที่ไฟติด"));
    }
  } else if (strcmp(type, "crosstalk_cancel") == 0) {
    stopCrosstalk();
    remoteTuneOffAtMs_ = 0;
  } else if (strcmp(type, "apply_suggested") == 0) {
    if (!validNode(cmd, node) || !hasReport_ || crosstalk_.nodeId() != node) {
      return reply(client, msg::error("bad_request", "ยังไม่มีผลทดสอบของหุ่นนี้"));
    }
    keepPrevious(client, node);
    settings_.nodes[nodeIdToLane(node)].threshold = lastReport_.suggested;
    if (persist(client)) {
      pushConfig(node);
      forgetHealth(node);
      reply(client, msg::ok(type, "ใช้ค่า threshold ที่แนะนำแล้ว"));
      // settings() holds the range's Wi-Fi password: never into the cloud's command log.
      if (client != kCloudClient) reply(client, msg::settings(settings_));
    }
  } else if (strcmp(type, "sim_nodes") == 0) {
    if (cmd["on"] | false) {
      const uint8_t n = registry_.simulateMissing(nowMs);
      ++nodesRev_;
      reply(client, msg::ok(type, n == 0 ? String("หุ่นทุกตัวออนไลน์อยู่แล้ว ไม่ต้องจำลอง")
                                         : String("เปิดโหมดทดสอบ: จำลองหุ่น ") + n + " ตัว ทุกเครื่องแตะโซนเพื่อยิงได้"));
    } else {
      onNodesDropped(registry_.clearSimulated(), nowMs, false);
      reply(client, msg::ok(type, "ปิดโหมดทดสอบแล้ว"));
    }
    toAdmins(msg::nodesDetail(registry_, settings_));
  } else if (strcmp(type, "save_game") == 0) {
    if (!idle) return reply(client, msg::error("busy", "แก้ค่าเกมได้เฉพาะตอนไม่มีเกม"));
    if (!settings_.applyGame(cmd["game"], error)) return reply(client, msg::error("invalid", error));
    engine_.setSettings(settings_.game);
    if (persist(client)) {
      reply(client, msg::ok(type, "บันทึกค่าเกมแล้ว"));
      web_.broadcast(msg::publicConfig(settings_));
      cloud_.publishHello(msg::hello(settings_, false));
    }
  } else if (strcmp(type, "pay_image_delete") == 0) {
    storage::data().remove(WebServer::kPayImagePath);
    payImageChanged(0);
    reply(client, msg::ok(type, "ลบรูปรับเงินแล้ว"));
  } else if (strcmp(type, "save_pricing") == 0) {
    if (!idle) return reply(client, msg::error("busy", "แก้ราคาได้เฉพาะตอนไม่มีเกม"));
    if (!settings_.applyPricing(cmd["pricing"], error)) return reply(client, msg::error("invalid", error));
    if (persist(client)) {
      reply(client, msg::ok(type, "บันทึกราคาและรายการปืนแล้ว"));
      web_.broadcast(msg::publicConfig(settings_));
      cloud_.publishHello(msg::hello(settings_, false));
    }
  } else if (strcmp(type, "save_hardware") == 0) {
    if (client == kCloudClient && !idle) return reply(client, msg::error("busy", "แก้ค่าจากเว็บได้เฉพาะตอนไม่มีเกม"));
    keepPrevious(client, 0);
    if (!settings_.applyHardware(cmd["hardware"], error)) return reply(client, msg::error("invalid", error));
    if (persist(client)) {
      for (uint8_t n = 1; n <= kLaneCount; ++n) pushConfig(n);
      reply(client, msg::ok(type, "บันทึกและส่งค่าไปที่หุ่นแล้ว"));
    }
  } else if (strcmp(type, "save_node") == 0) {
    if (!validNode(cmd, node)) return reply(client, msg::error("bad_request", "ไม่มีหุ่นหมายเลขนี้"));
    if (client == kCloudClient && !idle) return reply(client, msg::error("busy", "แก้ค่าจากเว็บได้เฉพาะตอนไม่มีเกม"));
    keepPrevious(client, node);
    const uint8_t zonesBefore = settings_.nodes[nodeIdToLane(node)].zonesEnabled;
    if (!settings_.applyNodeTuning(nodeIdToLane(node), cmd, error)) return reply(client, msg::error("invalid", error));
    if (persist(client)) {
      pushConfig(node);
      forgetHealth(node);
      if (settings_.nodes[nodeIdToLane(node)].zonesEnabled != zonesBefore) web_.broadcast(msg::publicConfig(settings_));
      reply(client, msg::ok(type, String("บันทึก threshold หุ่น ") + node + " แล้ว"));
    }
  } else if (strcmp(type, "save_zones") == 0) {
    if (!validNode(cmd, node)) return reply(client, msg::error("bad_request", "ไม่มีหุ่นหมายเลขนี้"));
    if (!idle) return reply(client, msg::error("busy", "เปลี่ยนจุดที่ให้ยิงได้เฉพาะตอนไม่มีเกม"));
    keepPrevious(client, node);
    if (!settings_.applyNodeZones(nodeIdToLane(node), cmd, error)) return reply(client, msg::error("invalid", error));
    if (persist(client)) {
      pushConfig(node);
      reply(client, msg::ok(type, String("บันทึกจุดที่ให้ยิงของหุ่น ") + node + " แล้ว"));
      forgetHealth(node);
      if (client != kCloudClient) reply(client, msg::settings(settings_));  // has the Wi-Fi password
      web_.broadcast(msg::publicConfig(settings_));
    }
  } else if (strcmp(type, "save_wifi") == 0) {
    const bool remote = client == kCloudClient;
    if (remote && !idle) return reply(client, msg::error("busy", "แก้ค่าจากเว็บได้เฉพาะตอนไม่มีเกม"));
    JsonDocument wifi;
    wifi.set(cmd["wifi"]);
    if (String(wifi["password"] | "").length() == 0) wifi["password"] = settings_.wifi.password;  // left blank: keep it
    if (!settings_.applyWifi(wifi.as<JsonObjectConst>(), error)) return reply(client, msg::error("invalid", error));
    if (persist(client)) {
      reply(client, msg::ok(type, remote ? "บันทึก WiFi สนามแล้ว hub กำลังรีสตาร์ท" : "บันทึกแล้ว รีสตาร์ท hub เพื่อใช้ค่า WiFi ใหม่"));
      if (remote) rebootAtMs_ = nowMs + kRemoteRebootMs;
    }
  } else if (strcmp(type, "save_cloud") == 0) {
    if (client == kCloudClient) {
      if (!idle) return reply(client, msg::error("busy", "แก้ค่าจากเว็บได้เฉพาะตอนไม่มีเกม"));
      if (!(cmd["cloud"]["enabled"] | false)) {
        return reply(client, msg::error("invalid", "ปิดอินเทอร์เน็ตจากเว็บไม่ได้ เพราะจะสั่ง hub จากเว็บไม่ได้อีก"));
      }
      const CloudSettings before = settings_.cloud;
      if (!settings_.applyCloud(cmd["cloud"], error)) return reply(client, msg::error("invalid", error));
      const CloudSettings next = settings_.cloud;
      settings_.cloud = before;
      if (!keepCloudSettings()) return reply(client, msg::error("storage", "เก็บค่าเดิมไว้ย้อนกลับไม่ได้ จึงไม่เปลี่ยน"));
      settings_.cloud = next;
      if (!persist(client)) {
        settings_.cloud = before;
        return;
      }
      reply(client, msg::ok(type, "บันทึกแล้ว hub กำลังรีสตาร์ทเพื่อลองค่าใหม่ ถ้าออนไลน์ไม่ได้ใน 5 นาที จะกลับไปใช้ค่าเดิมเอง"));
      rebootAtMs_ = nowMs + kRemoteRebootMs;
      return;
    }
    if (!settings_.applyCloud(cmd["cloud"], error)) return reply(client, msg::error("invalid", error));
    if (persist(client)) {
      cloudTrial_ = false;  // set by hand at the range: nothing to go back to
      storage::data().remove(kCloudPrevPath);
      reply(client, msg::ok(type, "บันทึกแล้ว รีสตาร์ท hub เพื่อเชื่อมต่อ WiFi ร้านและ Firebase"));
      reply(client, msg::settings(settings_));
    }
  } else if (strcmp(type, "set_pins") == 0 || strcmp(type, "set_pin") == 0) {
    // set_pin: older admin pages, one PIN = the director's.
    JsonDocument d;
    if (strcmp(type, "set_pin") == 0) d["director"] = cmd["pin"] | "";
    JsonObjectConst in = strcmp(type, "set_pin") == 0 ? d.as<JsonObjectConst>() : cmd["pins"].as<JsonObjectConst>();
    const StaffPins before = settings_.pins;
    if (!settings_.applyPins(in, error)) return reply(client, msg::error("invalid", error));
    if (persist(client)) {
      // Other phones signed in with a PIN that just changed must sign in again.
      auto changed = [&](Role r) {
        const StaffPins& now = settings_.pins;
        return r == Role::Staff ? before.staff != now.staff
               : r == Role::Manager ? before.manager != now.manager
                                    : before.director != now.director;
      };
      for (auto it = admins_.begin(); it != admins_.end();) {
        if (it->client != client && changed(it->role)) {
          web_.sendTo(it->client, msg::authResult(0));
          it = admins_.erase(it);
        } else {
          ++it;
        }
      }
      reply(client, msg::ok(type, "เปลี่ยน PIN แล้ว"));
    }
  } else if (strcmp(type, "reboot_hub") == 0) {
    reply(client, msg::ok(type, "กำลังรีสตาร์ท hub"));
    rebootAtMs_ = nowMs + 500;
  } else if (strcmp(type, "clear_history") == 0) {
    // The board's games and takings only: the SD archive is the permanent record.
    if (!idle) return reply(client, msg::error("busy", "ล้างประวัติได้เฉพาะตอนไม่มีเกม"));
    if (!history_.clear()) return reply(client, msg::error("storage", "ล้างประวัติไม่สำเร็จ"));
    Serial.println("# admin: board history cleared");
    reply(client, msg::ok(type, "ล้างประวัติเกมในบอร์ดแล้ว (SD card ไม่ถูกลบ)"));
    web_.broadcast(msg::historyCleared());
    sendStorageStatus();
  } else if (strcmp(type, "delete_games") == 0) {
    // Chosen games, everywhere they are kept: the board, the SD card and the cloud.
    std::vector<uint32_t> ids;
    for (JsonVariantConst v : cmd["ids"].as<JsonArrayConst>()) {
      const uint32_t id = v | 0UL;
      if (id > 0) ids.push_back(id);
    }
    std::sort(ids.begin(), ids.end());
    ids.erase(std::unique(ids.begin(), ids.end()), ids.end());
    if (ids.empty()) return reply(client, msg::error("bad_request", "ยังไม่ได้เลือกเกม"));
    if (ids.size() > kMaxDeleteGames) {
      return reply(client, msg::error("bad_request", String("ลบได้ครั้งละไม่เกิน ") + kMaxDeleteGames + " เกม"));
    }
    std::vector<std::pair<uint32_t, uint32_t>> played;  // (game id, member id)
    if (storageOk_ && history_.remove(ids, played) < 0) {
      return reply(client, msg::error("storage", "ลบเกมในบอร์ดไม่สำเร็จ"));
    }
    const bool card = archive_.status().mounted;
    archive_.remove(ids);
    cloud_.deleteGames(ids);
    for (const auto& gm : played) {
      const game::Member* m = members_.book().find(gm.second);
      if (m == nullptr) continue;
      char gameKey[12];
      snprintf(gameKey, sizeof(gameKey), "g%06lu", static_cast<unsigned long>(gm.first));
      cloud_.publishPath(String("members/") + m->key.c_str() + "/games/" + gameKey, "null");
    }
    Serial.printf("# admin: deleted %u game(s)\n", static_cast<unsigned>(ids.size()));
    reply(client, msg::ok(type, String("ลบ ") + ids.size() + " เกมแล้ว" +
                                    (card ? "" : " (ไม่พบ SD card: เกมที่อยู่บนการ์ดยังไม่ถูกลบ)")));
    web_.broadcast(msg::gamesDeleted(ids));
    sendStorageStatus();
  } else if (strcmp(type, "factory_reset") == 0) {
    // Settings (Wi-Fi, PIN, prices, payment picture, tuning, cloud login), members and the board's games.
    // The SD archive and the id floor stay, so game ids never repeat.
    // From the public site nobody may be at the range: keep the hub's Wi-Fi and its
    // internet login so it comes back online (and reachable) after the restart.
    if (!idle) return reply(client, msg::error("busy", "รีเซ็ตได้เฉพาะตอนไม่มีเกม"));
    fs::FS& fs = storage::data();
    history_.clear();
    fs.remove(MemberStore::kPath);
    fs.remove(kCloudPrevPath);
    fs.remove(WebServer::kPayImagePath);
    const bool remote = client == kCloudClient;
    if (remote) {
      HubSettings fresh;
      fresh.wifi = settings_.wifi;
      fresh.cloud = settings_.cloud;
      if (!fresh.save()) return reply(client, msg::error("storage", "บันทึกค่าเริ่มต้นไม่สำเร็จ"));
    } else {
      fs.remove("/settings.json");  // hub_settings.cpp kPath
    }
    Serial.printf("# admin: factory reset%s, restarting\n", remote ? " (kept Wi-Fi and internet)" : "");
    reply(client, msg::ok(type, remote ? "รีเซ็ตแล้ว (คง WiFi และการต่อเน็ตไว้) PIN กลับเป็นค่าเริ่มต้น (เจ้าของ 1922) hub จะรีสตาร์ท"
                                       : "รีเซ็ตเป็นค่าโรงงานแล้ว hub จะรีสตาร์ท ต่อ WiFi TARGET-RANGE รหัส targetrange PIN เจ้าของ 1922"));
    rebootAtMs_ = nowMs + (remote ? 6000 : 1500);
  } else if (strcmp(type, "cloud_wipe") == 0) {
    // From the range's admin page: the phone there has no internet, so the hub clears it.
    if (!cloud_.enabled()) return reply(client, msg::error("cloud_off", "ยังไม่ได้เปิดอินเทอร์เน็ต (หัวข้อดูสดผ่านเว็บ)"));
    const char* what = cmd["what"] | "";
    const uint8_t mask = strcmp(what, "games") == 0 ? CloudLink::kWipeGames
                         : strcmp(what, "log") == 0 ? CloudLink::kWipeLog
                                                    : 0;
    if (mask == 0) return reply(client, msg::error("bad_request", "ไม่รู้ว่าจะล้างอะไร"));
    cloud_.requestWipe(mask);
    reply(client, msg::ok(type, mask == CloudLink::kWipeGames
                                    ? "สั่งล้างประวัติบน cloud แล้ว จะลบภายในไม่กี่วินาทีเมื่อ hub ต่อเน็ตได้"
                                    : "สั่งล้าง log คำสั่งบน cloud แล้ว"));
  } else {
    reply(client, msg::error("unknown", String("ไม่รู้จักคำสั่ง ") + type));
  }
}

// ---------------------------------------------------------------- node traffic

void App::onHello(uint8_t node, const proto::HelloMsg& m) {
  const uint32_t nowMs = millis();
  const NodeStatus& before = registry_.node(node);
  // Taken in from heartbeats after the hub restarted: this Hello is its first since
  // then, not a mannequin restart (that would log a false "power off").
  const bool known = before.everSeen && !before.simulated && before.helloSeen;
  linkLog_.onHello(node, m.resetReason, nowMs, before.online, known);
  registry_.onHello(node, m, nowMs);
  ota_.onNodeHello(node, m.build, m.resetReason);
  welcome(node);
}

// A node that (re)joined: give it its settings and the lights it should show.
void App::welcome(uint8_t node) {
  ++nodesRev_;
  pushConfig(node);
  pushDesiredLeds(node, kAllZonesMask);
  if (tuningMask_ & (1u << node)) link_.sendCommand(node, proto::CommandOp::TuneOn);
  // A node that rebooted mid-game is caught by the heartbeat timeout; nothing else to do here.
}

void App::onHit(uint8_t node, const proto::HitMsg& m, uint32_t nowMs) {
  registry_.touch(node, nowMs);
  if (m.zone >= kZoneCount) return;
  if (!admins_.empty()) toAdmins(msg::peaks(node, m.zone, m.peaks, true));
  noteShot(node, m.zone, m.peaks, false, nowMs);
  if (crosstalk_.active()) return;  // tuning works on Peaks frames
  engine_.onHit(nodeIdToLane(node), m.zone, nowMs - m.ageMs, nowMs);
}

void App::onHeartbeat(uint8_t node, const proto::HeartbeatMsg& m, int8_t rssi) {
  const bool wasOnline = registry_.node(node).online;
  const uint8_t repair = registry_.onHeartbeat(node, m, rssi, millis());
  linkLog_.onBeat(node, millis(), m.uptimeS, m.rssi);
  if (!wasOnline) ++nodesRev_;
  if (repair != 0) pushDesiredLeds(node, repair);
  reconcileTuning(node, (m.flags & proto::kFlagTuning) != 0, millis());
  reconcileConfig(node, millis());
  feedHealth(node, millis());
}

void App::reconcileTuning(uint8_t node, bool nodeTuning, uint32_t nowMs) {
  const uint8_t lane = nodeIdToLane(node);
  const uint8_t bit = static_cast<uint8_t>(1u << node);
  const bool wanted = (tuningMask_ & bit) != 0;
  if (nodeTuning == wanted) {
    tuneWrongSinceMs_[lane] = 0;
    tuneReported_ &= static_cast<uint8_t>(~bit);
    return;
  }
  // A command just sent takes a moment to show in the heartbeats.
  if (tuneWrongSinceMs_[lane] == 0) tuneWrongSinceMs_[lane] = nowMs | 1u;
  if (static_cast<int32_t>(nowMs - tuneWrongSinceMs_[lane]) < static_cast<int32_t>(kTuneRetryMs)) return;
  tuneWrongSinceMs_[lane] = nowMs | 1u;
  link_.sendCommand(node, wanted ? proto::CommandOp::TuneOn : proto::CommandOp::TuneOff);
  if (wanted || (tuneReported_ & bit)) return;
  tuneReported_ |= bit;
  JsonDocument e;
  e["kind"] = "tuning_stuck";
  e["node"] = node;
  e["game"] = engine_.isActive();
  incidents_.add(cloud_, e, epochNow(nowMs));
}

void App::reconcileConfig(uint8_t node, uint32_t nowMs) {
  uint32_t& since = configWrongSinceMs_[nodeIdToLane(node)];
  bool wrong = link_.configUnconfirmed(node);
  for (uint8_t z = 0; z < kZoneCount; ++z) wrong = wrong || registry_.node(node).threshold[z] != nodeThreshold(node, z);
  if (!wrong || node == otaNode_) {  // an updating node restarts and gets its settings then
    since = 0;
    return;
  }
  // Settings just sent take a moment to show in the heartbeats.
  if (since == 0) since = nowMs | 1u;
  if (static_cast<int32_t>(nowMs - since) < static_cast<int32_t>(kConfigRetryMs)) return;
  since = nowMs | 1u;
  Serial.printf("# node %u: settings missing, sending them again\n", node);
  pushConfig(node);
}

// ---------------------------------------------------------------- remote diagnosis

void App::noteShot(uint8_t node, uint8_t zone, const uint16_t* peaks, bool tuning, uint32_t nowMs) {
  Shot s;
  s.atMs = nowMs;
  s.node = node;
  s.zone = zone;
  s.tuning = tuning;
  s.game = engine_.isActive();
  for (uint8_t z = 0; z < kZoneCount; ++z) s.peaks[z] = peaks[z];
  shots_.push_back(s);
  if (shots_.size() > kMaxShots) shots_.pop_front();
  ++shotSeq_;
  const bool stray = !s.game && everActive_ && nowMs - lastActiveMs_ < kAfterGameMs;
  if (stray && !tuning) return;  // still shooting as the game ends
  health_.onShot(node, zone, s.peaks,
                 tuning ? diag::ShotSource::Tuning : s.game ? diag::ShotSource::Game : diag::ShotSource::Idle, nowMs);
}

void App::feedHealth(uint8_t node, uint32_t nowMs) {
  const NodeStatus& n = registry_.node(node);
  const NodeTuning& t = settings_.nodes[nodeIdToLane(node)];
  diag::Beat b;
  b.baseline = n.baseline;
  b.noise = n.noise;
  b.threshold = t.threshold;
  b.weakCount = n.weakCount;
  b.enabled = t.zonesEnabled;
  b.hasWeak = (n.flags & proto::kFlagWeakStats) != 0;
  health_.onBeat(node, b, nowMs);
}

void App::forgetHealth(uint8_t node) {
  health_.reset(node);
  // If the same fault comes back after this fix, it is reported again.
  for (uint8_t z = 0; z < kZoneCount; ++z) incidents_.setReported(node, z, diag::ZoneState::Unknown);
}

void App::watchHealth(uint32_t nowMs) {
  if (remoteTuneOffAtMs_ != 0 && static_cast<int32_t>(nowMs - remoteTuneOffAtMs_) >= 0) {
    remoteTuneOffAtMs_ = 0;
    if (crosstalk_.active()) stopCrosstalk();
    for (uint8_t node = 1; node <= kLaneCount; ++node) {
      if (tuningMask_ & (1u << node)) setTuning(node, false);
    }
  }
  if (nowMs - lastHealthMs_ < 1000) return;
  lastHealthMs_ = nowMs;

  if (!bootReported_) {
    bootReported_ = true;
    JsonDocument e;
    e["kind"] = "hub_boot";
    e["reset"] = resetReason();
    incidents_.add(cloud_, e, epochNow(nowMs));
  }

  for (uint8_t node = 1; node <= kLaneCount; ++node) {
    const NodeStatus& n = registry_.node(node);
    Down& d = down_[nodeIdToLane(node)];
    if (d.down && !n.online) d.backMs = 0;
    if (d.down && n.online && !n.simulated) {
      if (d.backMs == 0) d.backMs = nowMs | 1u;
      if (nowMs - d.backMs >= kBackSettleMs) {
        // One entry per drop, written once it is back and the cause is known.
        d.down = false;
        JsonDocument e;
        e["kind"] = "node_drop";
        e["node"] = node;
        for (size_t i = linkLog_.size(); i-- > 0;) {
          const LinkEntry& l = linkLog_.at(i);
          if (l.hubEvent || l.node != node) continue;
          e["cause"] = toString(LinkLog::cause(l));
          e["rssi"] = l.rssi;
          e["game"] = l.game;
          if (l.backMs != 0) e["down_s"] = (l.backMs - l.atMs) / 1000;
          break;
        }
        incidents_.add(cloud_, e, epochNow(nowMs));
      }
    }

    if (!n.online || n.simulated) continue;
    for (uint8_t z = 0; z < kZoneCount; ++z) {
      const diag::ZoneHealth& h = health_.zone(node, z);
      const diag::ZoneState was = incidents_.reported(node, z);
      if (h.state == was || h.state == diag::ZoneState::Unknown) continue;
      incidents_.setReported(node, z, h.state);
      // Worth an entry: a fault, or a zone known to be bad working again.
      if (!diag::isBad(h.state) && !(diag::isBad(was) && h.state == diag::ZoneState::Ok)) continue;
      JsonDocument e;
      e["kind"] = "sensor";
      e["node"] = node;
      e["zone"] = z;
      e["state"] = diag::toString(h.state);
      e["was"] = diag::toString(was);
      e["sure"] = h.sure;
      e["game"] = engine_.isActive();
      e["hits"] = h.hits;
      e["weak"] = h.weak;
      e["unfelt"] = h.unfelt;
      e["missed"] = h.missStreak;
      e["idle"] = h.idleHits;
      e["noise"] = n.noise[z];
      e["baseline"] = n.baseline[z];
      e["weak_peak"] = n.weakPeak[z];
      e["threshold"] = settings_.nodes[nodeIdToLane(node)].threshold[z];
      e["node_build"] = n.build;
      incidents_.add(cloud_, e, epochNow(nowMs));
      if (cloud_.devSession()) adminStatusDue_ = true;
    }
  }
  if (storageOk_) incidents_.tick(nowMs);
}

String App::shotsJson(uint32_t nowMs) const {
  JsonDocument doc;
  doc["seq"] = shotSeq_;
  JsonArray items = doc["items"].to<JsonArray>();
  for (const Shot& s : shots_) {
    JsonObject o = items.add<JsonObject>();
    o["ago_ms"] = nowMs - s.atMs;
    o["node"] = s.node;
    o["zone"] = s.zone;
    o["tune"] = s.tuning;
    o["game"] = s.game;
    JsonArray p = o["peaks"].to<JsonArray>();
    for (uint16_t v : s.peaks) p.add(v);
  }
  String out;
  serializeJson(doc, out);
  return out;
}

void App::keepPrevious(uint32_t client, uint8_t node) {
  if (client != kCloudClient) return;
  JsonDocument doc;
  if (node == 0) {
    doc["hardware"] = serialized(msg::hardware(settings_));
  } else {
    const NodeTuning& t = settings_.nodes[nodeIdToLane(node)];
    doc["node"] = node;
    JsonArray thr = doc["threshold"].to<JsonArray>();
    for (uint16_t v : t.threshold) thr.add(v);
    doc["zones_enabled"] = t.zonesEnabled;
  }
  cloudPrev_ = "";
  serializeJson(doc, cloudPrev_);
}

void App::onPeaks(uint8_t node, const proto::PeaksMsg& m) {
  if (m.zone >= kZoneCount) return;
  toAdmins(msg::peaks(node, m.zone, m.peaks, false));
  noteShot(node, m.zone, m.peaks, true, millis());
  if (!crosstalk_.active() || crosstalk_.nodeId() != node) return;

  std::array<uint16_t, kZoneCount> peaks{};
  for (uint8_t z = 0; z < kZoneCount; ++z) peaks[z] = m.peaks[z];
  const uint8_t struck = crosstalk_.zone();
  const bool advanced = crosstalk_.record(peaks);
  nodeLeds(node, static_cast<uint8_t>(1u << struck), advanced ? kOff : kCrosstalkTarget, LedColor::Blue, 150);

  if (crosstalk_.done()) {
    lastReport_ = crosstalk_.report(registry_.node(node).noise);
    hasReport_ = true;
    setTuning(node, false);
    nodeLeds(node, kAllZonesMask, kOff, LedColor::Green, 1000);
    toAdmins(msg::crosstalk(crosstalk_, &lastReport_));
    ++nodesRev_;
    return;
  }
  if (advanced) lightCrosstalkZone();
  toAdmins(msg::crosstalk(crosstalk_, nullptr));
}

uint16_t App::nodeThreshold(uint8_t node, uint8_t zone) const {
  const NodeTuning& t = settings_.nodes[nodeIdToLane(node)];
  // An unused zone may have no piezo wired: its floating input must not open the
  // arbiter window or win it over a real hit, so it gets the highest threshold the
  // ADC allows. Tuning mode ignores thresholds, so it can still be tested.
  return (t.zonesEnabled & (1u << zone)) ? t.threshold[zone] : kMutedThreshold;
}

void App::pushConfig(uint8_t node) {
  proto::ConfigMsg c = {};
  for (uint8_t z = 0; z < kZoneCount; ++z) c.threshold[z] = nodeThreshold(node, z);
  c.lockoutMs = settings_.hardware.lockoutMs;
  c.arbiterWindowMs = settings_.hardware.arbiterWindowMs;
  c.brightness = node == otaNode_ ? std::min(settings_.hardware.brightness, kOtaBrightness)
                                  : settings_.hardware.brightness;
  c.colorOrder = settings_.hardware.colorOrder;
  c.ledProtocol = settings_.hardware.ledProtocol;
  c.volume = settings_.hardware.volume;
  link_.sendConfig(node, c);
}

void App::pushDesiredLeds(uint8_t node, uint8_t zoneMask) {
  // Group zones that share a look so the node gets as few commands as possible.
  const NodeStatus& n = registry_.node(node);
  uint8_t remaining = zoneMask & kAllZonesMask;
  while (remaining != 0) {
    uint8_t first = 0;
    while ((remaining & (1u << first)) == 0) ++first;
    const LedSteady look = n.desired[first];
    uint8_t group = 0;
    for (uint8_t z = first; z < kZoneCount; ++z) {
      if ((remaining & (1u << z)) && n.desired[z].sameLook(look)) group |= static_cast<uint8_t>(1u << z);
    }
    link_.sendLed(node, group, look, LedColor::Off, 0);
    remaining &= static_cast<uint8_t>(~group);
  }
}

void App::nodeLeds(uint8_t node, uint8_t zoneMask, const LedSteady& steady, LedColor flash, uint16_t flashMs) {
  registry_.setDesired(node, zoneMask, steady);
  if (registry_.node(node).online) link_.sendLed(node, zoneMask, steady, flash, flashMs);
}

void App::setTuning(uint8_t node, bool on) {
  if (on) {
    tuningMask_ |= static_cast<uint8_t>(1u << node);
  } else {
    tuningMask_ &= static_cast<uint8_t>(~(1u << node));
  }
  tuneWrongSinceMs_[nodeIdToLane(node)] = 0;
  link_.sendCommand(node, on ? proto::CommandOp::TuneOn : proto::CommandOp::TuneOff);
}

void App::startCrosstalk(uint32_t client, uint8_t node, uint8_t shots) {
  if (!registry_.node(node).online) {
    reply(client, msg::error("node_offline", String("หุ่น ") + node + " ยังไม่ออนไลน์"));
    return;
  }
  if (crosstalk_.active()) stopCrosstalk();
  crosstalk_.start(node, shots);
  hasReport_ = false;
  setTuning(node, true);
  lightCrosstalkZone();
  ++nodesRev_;
  toAdmins(msg::crosstalk(crosstalk_, nullptr));
}

void App::stopCrosstalk() {
  const uint8_t node = crosstalk_.nodeId();
  crosstalk_.cancel();
  setTuning(node, false);
  nodeLeds(node, kAllZonesMask, kOff);
  ++nodesRev_;
  toAdmins(msg::crosstalk(crosstalk_, nullptr));
}

void App::lightCrosstalkZone() {
  const uint8_t node = crosstalk_.nodeId();
  const uint8_t zoneBit = static_cast<uint8_t>(1u << crosstalk_.zone());
  nodeLeds(node, static_cast<uint8_t>(kAllZonesMask & ~zoneBit), kOff);
  nodeLeds(node, zoneBit, kCrosstalkTarget);
}

// ---------------------------------------------------------------- GameListener

void App::setLaneLeds(uint8_t lane, uint8_t zoneMask, const LedSteady& steady, LedColor flash, uint16_t flashMs) {
  nodeLeds(laneToNodeId(lane), zoneMask, steady, flash, flashMs);
}

void App::onGameEvent(const GameEvent& event) {
  // Hit sounds play on the big screen (web/sounds/hits/); the mannequins have no speaker.
  if (event.kind == EventKind::Miss && !registry_.node(laneToNodeId(event.lane)).simulated) {
    health_.onMiss(laneToNodeId(event.lane), event.zone);
  }
  const String json = msg::event(event);
  web_.broadcast(json);
  cloud_.publishEvent(json);
}

void App::onGameFinished(const GameResult& result) {
  const uint64_t ts = epochNow(millis());
  if (result.sale.test) {
    // Hardware test: the summary goes to the screens only, never to the history, the
    // SD archive, the takings or the cloud.
    web_.broadcast(msg::resultMessage(result, 0, ts));
    return;
  }
  const uint32_t id = history_.nextId();
  JsonDocument doc;
  msg::result(doc.to<JsonObject>(), result, id, ts);
  // Stopped by an interruption and played again (the new game has "ref" = this id).
  if (restarting_) doc["restarted"] = true;
  String line;
  serializeJson(doc, line);
  if (storageOk_ && !history_.append(line)) {
    web_.broadcast(msg::error("storage", "บันทึกประวัติไม่สำเร็จ"));
  }
  archive_.submit(line);
  {
    // The screens get exactly what was saved (including "restarted").
    JsonDocument m;
    m["t"] = "result";
    m["game"] = doc.as<JsonObject>();
    String message;
    serializeJson(m, message);
    web_.broadcast(message);
  }
  char gameKey[12];
  snprintf(gameKey, sizeof(gameKey), "g%06lu", static_cast<unsigned long>(id));
  if (cloud_.enabled()) {
    // /games and /live are public: what was paid goes to /sales/gNNNNNN (admins only).
    JsonDocument sale;
    msg::splitSale(doc.as<JsonObject>(), sale.to<JsonObject>());
    JsonDocument pub;
    pub["t"] = "result";
    pub["game"] = doc.as<JsonObject>();
    String publicLine, publicMessage, saleJson;
    serializeJson(doc, publicLine);
    serializeJson(pub, publicMessage);
    serializeJson(sale, saleJson);
    cloud_.publishResult(id, publicLine, publicMessage);
    cloud_.publishPath(String("sales/") + gameKey, saleJson);
  }
  // Members' "view from home" index: /members/<key>/games/g000123 = true.
  for (uint8_t p = 0; p < result.playerCount; ++p) {
    const game::Member* m = members_.book().find(result.sale.member[p]);
    if (m == nullptr) continue;
    const String base = String("members/") + m->key.c_str();
    cloud_.publishPath(base + "/games/" + gameKey, "true");
    JsonDocument name;
    name.set(m->name.c_str());
    String nameJson;
    serializeJson(name, nameJson);
    cloud_.publishPath(base + "/name", nameJson);
  }
}

}  // namespace tr::hub
