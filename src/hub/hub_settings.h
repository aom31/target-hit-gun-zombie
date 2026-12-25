#pragma once

// Everything the operator can change, persisted as /settings.json on the data partition.

#include <sdkconfig.h>
#include <ArduinoJson.h>

#include <array>

#include "game_types.h"
#include "led_types.h"
#include "pricing.h"
#include "system_config.h"

namespace tr::hub {

// Devices on the hub's own Wi-Fi at once: phones, plus a mannequin while it updates.
#if CONFIG_IDF_TARGET_ESP32S3
constexpr uint8_t kMaxApClients = 8;
#else
constexpr uint8_t kMaxApClients = 6;
#endif

struct NodeTuning {
  std::array<uint16_t, kZoneCount> threshold{{kDefaultThreshold, kDefaultThreshold, kDefaultThreshold,
                                              kDefaultThreshold, kDefaultThreshold}};
  uint8_t zonesEnabled = kAllZonesMask;  // switch off a zone whose light or sensor is broken
};

struct HardwareSettings {
  uint16_t lockoutMs = kDefaultLockoutMs;
  uint8_t arbiterWindowMs = kDefaultArbiterWindowMs;
  uint8_t brightness = kDefaultBrightness;
  ColorOrder colorOrder = ColorOrder::RGB;
  LedProtocol ledProtocol = LedProtocol::Khz800;
  uint8_t volume = kDefaultVolume;  // mannequin speaker, 0..30
  uint8_t hitTracks = 5;            // hit sounds on the mannequin card: sd-card/01/001..005.mp3
};

struct WifiSettings {
  String ssid = "TARGET-RANGE";
  String password = "targetrange";
  uint8_t channel = kDefaultWifiChannel;
};

// Internet uplink (phase 1): the hub joins the shop Wi-Fi and mirrors the game to Firebase.
struct CloudSettings {
  bool enabled = false;
  String ssid;      // shop Wi-Fi, 2.4 GHz
  String password;  // shop Wi-Fi password (empty = open network)
  String email;     // the hub's Firebase Auth account
  String secret;    // its password; never sent to phones
  bool routerFound = true;  // runtime only (boot scan result), never saved
};

// Who signed in on the admin page, by the PIN they used. Each level can do
// everything the level below can (see App::requiredRole for the full list):
//   Staff     run the shop: payments, members (look up), mannequin status, sensor view, crosstalk test
//   Manager   + delete members / reset their PIN, shooting zones, thresholds, light test and simulated hits
//   Director  everything: prices, rules, hardware, data, updates, internet, Wi-Fi, PINs, free play
enum class Role : uint8_t { None = 0, Staff = 1, Manager = 2, Director = 3 };

struct StaffPins {
  String staff = "1111";
  String manager = "1212";
  String director = "1922";
};

struct HubSettings {
  WifiSettings wifi;
  CloudSettings cloud;
  StaffPins pins;  // only the director changes them
  String memberSecret;  // signs member tokens (member_store.h); random on first boot, never sent to phones
  game::GameSettings game;
  game::PriceList pricing = game::defaultPriceList();  // guns, play times, prices
  HardwareSettings hardware;
  std::array<NodeTuning, kLaneCount> nodes;

  bool load();        // false if the file is missing or invalid (defaults stay in place)
  bool save() const;

  // Applies a whole settings object (as written by toJson with secrets).
  // strict: every section must be present and valid, else nothing changes.
  // lenient: bad sections are skipped and keep their current values.
  bool applyAll(JsonObjectConst root, bool strict, String& error);

  void toJson(JsonObject out, bool includeSecrets) const;
  // Each apply* validates first and changes nothing on error; `error` explains why.
  bool applyGame(JsonObjectConst in, String& error);
  bool applyPricing(JsonObjectConst in, String& error);
  bool applyHardware(JsonObjectConst in, String& error);
  bool applyNodeTuning(uint8_t lane, JsonObjectConst in, String& error);
  // Which zones (piezos) this mannequin plays: at least one, any combination.
  bool applyNodeZones(uint8_t lane, JsonObjectConst in, String& error);
  bool applyWifi(JsonObjectConst in, String& error);
  // Any of {staff, manager, director}; an empty or missing one keeps its PIN.
  // Every PIN is 4–8 digits and the three must differ (a PIN tells the level).
  bool applyPins(JsonObjectConst in, String& error);
  Role roleForPin(const String& pin) const;
  // Empty password/secret keeps the stored one, so the admin form never has to show it.
  bool applyCloud(JsonObjectConst in, String& error);
};

// The price list as phones and the admin page see it (no secrets in it).
void pricingToJson(JsonObject out, const game::PriceList& p);
// The hard level's random lights, as settings.json and the phones see them.
void hardRandomToJson(JsonObject out, const game::RandomLights& r);

const char* colorOrderName(ColorOrder o);
bool parseColorOrder(const char* s, ColorOrder& out);

}  // namespace tr::hub
