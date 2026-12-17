#include "hub_settings.h"

#include "storage.h"

namespace tr::hub {

namespace {
constexpr const char* kPath = "/settings.json";
constexpr const char* kTempPath = "/settings.tmp";
constexpr int kSchema = 1;
constexpr const char* kOrderNames[] = {"RGB", "GRB", "BRG", "RBG", "GBR", "BGR"};

template <size_t N, typename T>
bool readArray(JsonArrayConst in, std::array<T, N>& out, long lo, long hi) {
  if (in.isNull() || in.size() != N) return false;
  std::array<T, N> tmp{};
  for (size_t i = 0; i < N; ++i) {
    if (!in[i].is<long>()) return false;
    const long v = in[i].as<long>();
    if (v < lo || v > hi) return false;
    tmp[i] = static_cast<T>(v);
  }
  out = tmp;
  return true;
}

bool inRange(JsonVariantConst v, long lo, long hi) {
  return v.is<long>() && v.as<long>() >= lo && v.as<long>() <= hi;
}
}  // namespace

const char* colorOrderName(ColorOrder o) {
  const uint8_t i = static_cast<uint8_t>(o);
  return i < static_cast<uint8_t>(ColorOrder::Count) ? kOrderNames[i] : "RGB";
}

bool parseColorOrder(const char* s, ColorOrder& out) {
  if (s == nullptr) return false;
  for (uint8_t i = 0; i < static_cast<uint8_t>(ColorOrder::Count); ++i) {
    if (strcmp(s, kOrderNames[i]) == 0) {
      out = static_cast<ColorOrder>(i);
      return true;
    }
  }
  return false;
}

void HubSettings::toJson(JsonObject out, bool includeSecrets) const {
  out["schema"] = kSchema;

  JsonObject w = out["wifi"].to<JsonObject>();
  w["ssid"] = wifi.ssid;
  w["channel"] = wifi.channel;
  if (includeSecrets) {
    w["password"] = wifi.password;
    JsonObject p = out["pins"].to<JsonObject>();
    p["staff"] = pins.staff;
    p["manager"] = pins.manager;
    p["director"] = pins.director;
    out["member_secret"] = memberSecret;
  }

  JsonObject c = out["cloud"].to<JsonObject>();
  c["enabled"] = cloud.enabled;
  c["ssid"] = cloud.ssid;
  c["email"] = cloud.email;
  if (includeSecrets) {
    c["password"] = cloud.password;
    c["secret"] = cloud.secret;
  } else {
    c["has_password"] = cloud.password.length() > 0;
    c["has_secret"] = cloud.secret.length() > 0;
  }

  JsonObject g = out["game"].to<JsonObject>();
  JsonArray pts = g["zone_points"].to<JsonArray>();
  for (uint8_t p : game.zonePoints) pts.add(p);
  g["wrong_penalty"] = game.wrongPenalty;
  g["grace_ms"] = game.graceMs;
  g["ready_check"] = game.readyCheck;
  g["reload_break_ms"] = game.reloadBreakMs;
  JsonArray diff = g["difficulty"].to<JsonArray>();
  for (const auto& d : game.difficulty) {
    JsonObject o = diff.add<JsonObject>();
    o["active_ms"] = d.activeMs;
    o["targets_per_min"] = d.targetsPerMin;
  }
  hardRandomToJson(g["hard_random"].to<JsonObject>(), game.hardRandom);

  pricingToJson(out["pricing"].to<JsonObject>(), pricing);

  JsonObject h = out["hardware"].to<JsonObject>();
  h["lockout_ms"] = hardware.lockoutMs;
  h["arbiter_ms"] = hardware.arbiterWindowMs;
  h["brightness"] = hardware.brightness;
  h["color_order"] = colorOrderName(hardware.colorOrder);
  h["led_khz"] = hardware.ledProtocol == LedProtocol::Khz400 ? 400 : 800;
  h["volume"] = hardware.volume;
  h["hit_tracks"] = hardware.hitTracks;

  JsonArray n = out["nodes"].to<JsonArray>();
  for (const NodeTuning& t : nodes) {
    JsonObject o = n.add<JsonObject>();
    JsonArray thr = o["threshold"].to<JsonArray>();
    for (uint16_t v : t.threshold) thr.add(v);
    o["zones_enabled"] = t.zonesEnabled;
  }
}

bool HubSettings::applyGame(JsonObjectConst in, String& error) {
  game::GameSettings next = game;
  if (!readArray(in["zone_points"].as<JsonArrayConst>(), next.zonePoints, 0, 100)) {
    error = "คะแนนโซนต้องเป็นตัวเลข 0–100 จำนวน 5 ค่า";
    return false;
  }
  if (!inRange(in["wrong_penalty"], 0, 100)) {
    error = "คะแนนที่หักต้องอยู่ระหว่าง 0–100";
    return false;
  }
  next.wrongPenalty = in["wrong_penalty"].as<uint8_t>();
  if (!in["grace_ms"].isNull()) {
    if (!inRange(in["grace_ms"], 0, 1000)) {
      error = "ช่วงผ่อนผันต้องอยู่ระหว่าง 0–1000 ms";
      return false;
    }
    next.graceMs = in["grace_ms"].as<uint32_t>();
  }
  // Saved before the ready check existed: keep what is set (on by default).
  if (!in["ready_check"].isNull()) next.readyCheck = in["ready_check"].as<bool>();
  if (!in["reload_break_ms"].isNull()) {
    if (!inRange(in["reload_break_ms"], 0, game::kMaxReloadBreakMs)) {
      error = "พักเปลี่ยนแม็กต้องอยู่ระหว่าง 0–15000 ms";
      return false;
    }
    next.reloadBreakMs = in["reload_break_ms"].as<uint32_t>();
  }
  JsonArrayConst diff = in["difficulty"].as<JsonArrayConst>();
  if (diff.size() != game::kDifficultyCount) {
    error = "ต้องมีค่าความยาก 3 ระดับ";
    return false;
  }
  constexpr size_t kHard = static_cast<size_t>(game::Difficulty::Hard);
  for (size_t i = 0; i < game::kDifficultyCount; ++i) {
    JsonObjectConst d = diff[i].as<JsonObjectConst>();
    if (d["targets_per_min"].isNull()) {
      // Saved by firmware from before the fixed pace (it had gap_min_ms/gap_max_ms):
      // keep this level's current values rather than drop the whole game section.
      continue;
    }
    if (i == kHard) {
      // Hard lights at random: only its pace is read here; how long a target stays lit
      // comes from hard_random below.
      if (!inRange(d["targets_per_min"], game::kMinTargetsPerMin, game::kMaxTargetsPerMin)) {
        error = String("จำนวนเป้าต่อนาทีต้องอยู่ระหว่าง ") + game::kMinTargetsPerMin + "–" + game::kMaxTargetsPerMin;
        return false;
      }
      next.difficulty[i].targetsPerMin = d["targets_per_min"].as<uint16_t>();
      continue;
    }
    if (!inRange(d["active_ms"], 300, 20000)) {
      error = "เวลาไฟติดต้องอยู่ระหว่าง 300–20000 ms";
      return false;
    }
    if (!inRange(d["targets_per_min"], game::kMinTargetsPerMin, game::kMaxTargetsPerMin)) {
      error = String("จำนวนเป้าต่อนาทีต้องอยู่ระหว่าง ") + game::kMinTargetsPerMin + "–" + game::kMaxTargetsPerMin;
      return false;
    }
    game::DifficultyTiming t;
    t.activeMs = d["active_ms"].as<uint32_t>();
    t.targetsPerMin = d["targets_per_min"].as<uint16_t>();
    if (!t.isValid()) {
      error = String("ระดับที่ ") + (i + 1) + ": ไฟติดนานเกินไปสำหรับ " + t.targetsPerMin +
              " เป้า/นาที (ต้องดับก่อนเป้าถัดไปอย่างน้อย 1 วินาที ไฟติดได้ไม่เกิน " +
              (t.slotMs() - game::kMinGapMs) + " ms)";
      return false;
    }
    next.difficulty[i] = t;
  }
  game::DifficultyTiming& hard = next.difficulty[kHard];
  if (hard.slotMs() < 300 + game::kMinGapMs) {
    error = "จำนวนเป้าต่อนาทีของระดับยากมากเกินไป (ต้องมีเวลาเป้าละอย่างน้อย 1.3 วินาที รวมไฟดับ 1 วินาที)";
    return false;
  }
  JsonObjectConst hr = in["hard_random"].as<JsonObjectConst>();
  if (hr.isNull()) {
    // Saved before random hard: the default ranges, cut to fit the saved hard pace so an
    // old settings file still loads with the same number of targets.
    next.hardRandom = next.hardRandom.fittedTo(hard);
  } else {
    game::RandomLights r;
    if (!inRange(hr["min_ms"], 300, 20000) || !inRange(hr["max_ms"], 300, 20000) || !inRange(hr["pair_min_ms"], 300, 20000) ||
        !inRange(hr["pair_pct"], 0, 100)) {
      error = "ไฟสุ่มระดับยาก: เวลาต้องอยู่ระหว่าง 300–20000 ms และโอกาสติด 2 ดวงต้องอยู่ระหว่าง 0–100%";
      return false;
    }
    r.minMs = hr["min_ms"].as<uint32_t>();
    r.maxMs = hr["max_ms"].as<uint32_t>();
    r.pairMinMs = hr["pair_min_ms"].as<uint32_t>();
    r.pairPct = hr["pair_pct"].as<uint8_t>();
    if (r.minMs > r.maxMs) {
      error = "ไฟสุ่มระดับยาก: เวลาติดต่ำสุดต้องไม่มากกว่าสูงสุด";
      return false;
    }
    if (!r.isValid(hard)) {
      error = String("ไฟสุ่มระดับยาก: ช่วงเวลานานเกินไปสำหรับ ") + hard.targetsPerMin + " เป้า/นาที (แต่ละเป้ามีเวลา " +
              hard.slotMs() + " ms รวมไฟดับ 1 วินาที แต่ช่วงที่ตั้งต้องใช้ถึง " + r.perTargetMs() +
              " ms) ลดเวลาติดสูงสุด / เวลาติดตอนติด 2 ดวง หรือลดจำนวนเป้าต่อนาทีของระดับยาก";
      return false;
    }
    next.hardRandom = r;
  }
  hard.activeMs = next.hardRandom.maxMs;  // the longest a hard target stays lit
  if (!next.isValid()) {
    error = "ค่ากติกาไม่ถูกต้อง";
    return false;
  }
  game = next;
  return true;
}

void hardRandomToJson(JsonObject out, const game::RandomLights& r) {
  out["min_ms"] = r.minMs;
  out["max_ms"] = r.maxMs;
  out["pair_min_ms"] = r.pairMinMs;
  out["pair_pct"] = r.pairPct;
}

void pricingToJson(JsonObject out, const game::PriceList& p) {
  out["enabled"] = p.enabled;
  JsonArray d = out["durations_s"].to<JsonArray>();
  for (uint16_t s : p.durationsS) d.add(s);
  out["trial_s"] = p.trialDurationS;
  out["trial_price"] = p.trialPrice;
  out["ipsc_price"] = p.ipscPrice;
  out["promptpay"] = p.promptpayId.c_str();
  out["payee"] = p.payeeName.c_str();
  out["cash"] = p.acceptCash;
  out["pay_image"] = p.payImageVer;  // 0 = none; phones load /pay-image?v=N
  JsonArray guns = out["guns"].to<JsonArray>();
  for (const game::Gun& g : p.guns) {
    JsonObject o = guns.add<JsonObject>();
    o["name"] = g.name.c_str();
    o["kind"] = game::toString(g.kind);
    o["note"] = g.note.c_str();
    o["power"] = game::toString(g.power);
    o["mag_rounds"] = g.magRounds;
    JsonArray prices = o["prices"].to<JsonArray>();
    for (uint32_t v : g.prices) prices.add(v);
  }
}

bool HubSettings::applyPricing(JsonObjectConst in, String& error) {
  if (in.isNull()) {
    error = "ไม่มีข้อมูลราคา";
    return false;
  }
  game::PriceList next;
  next.enabled = in["enabled"] | false;
  next.durationsS.clear();
  for (JsonVariantConst v : in["durations_s"].as<JsonArrayConst>()) {
    if (!inRange(v, game::kMinDurationS, game::kMaxDurationS)) {
      error = "เวลาเล่นต้องอยู่ระหว่าง 10–600 วินาที";
      return false;
    }
    next.durationsS.push_back(v.as<uint16_t>());
  }
  if (!inRange(in["trial_s"], game::kMinDurationS, game::kMaxDurationS) ||
      !inRange(in["trial_price"], 0, game::kMaxPrice)) {
    error = "ค่าทดลองเล่นไม่ถูกต้อง";
    return false;
  }
  next.trialDurationS = in["trial_s"].as<uint16_t>();
  next.trialPrice = in["trial_price"].as<uint32_t>();
  // Settings and backups from before IPSC was sold have no IPSC price: keep the current one.
  if (in["ipsc_price"].isNull()) {
    next.ipscPrice = pricing.ipscPrice;
  } else if (!inRange(in["ipsc_price"], 0, game::kMaxPrice)) {
    error = "ราคาโหมด IPSC ไม่ถูกต้อง";
    return false;
  } else {
    next.ipscPrice = in["ipsc_price"].as<uint32_t>();
  }
  next.promptpayId = String(in["promptpay"] | "").c_str();
  next.payeeName = String(in["payee"] | "").c_str();
  next.acceptCash = in["cash"] | true;
  next.payImageVer = pricing.payImageVer;  // the file on the hub decides, not the phone
  for (JsonObjectConst g : in["guns"].as<JsonArrayConst>()) {
    game::Gun gun;
    gun.name = String(g["name"] | "").c_str();
    gun.note = String(g["note"] | "").c_str();
    if (!game::parseGunKind(g["kind"] | "", gun.kind)) {
      error = "ประเภทปืนต้องเป็น ปืนยาว ปืนสั้น หรือปืนไฟฟ้า";
      return false;
    }
    // Saved before power and magazine size were asked: what a gun of its kind usually is.
    game::fillGunDefaults(gun);
    if (!g["power"].isNull() && !game::parseGunPower(g["power"] | "", gun.power)) {
      error = "ระบบปืนต้องเป็น แบตเตอรี่ แก๊ส หรือสปริง";
      return false;
    }
    if (!g["mag_rounds"].isNull()) {
      if (!inRange(g["mag_rounds"], 1, game::kMaxMagRounds)) {
        error = "แม็กต้องจุ 1–500 นัด";
        return false;
      }
      gun.magRounds = g["mag_rounds"].as<uint16_t>();
    }
    for (JsonVariantConst v : g["prices"].as<JsonArrayConst>()) {
      if (!inRange(v, 0, game::kMaxPrice)) {
        error = "ราคาต้องเป็นตัวเลข 0–100000 บาท";
        return false;
      }
      gun.prices.push_back(v.as<uint32_t>());
    }
    next.guns.push_back(gun);
    if (next.guns.size() > game::kMaxGuns) break;  // validate() reports it
  }
  if (const char* why = next.validate()) {
    error = why;
    return false;
  }
  pricing = next;
  return true;
}

bool HubSettings::applyHardware(JsonObjectConst in, String& error) {
  HardwareSettings next = hardware;
  if (!inRange(in["lockout_ms"], 20, 1000) || !inRange(in["arbiter_ms"], 2, 30) || !inRange(in["brightness"], 10, 255)) {
    error = "ค่า lockout / arbiter / ความสว่าง อยู่นอกช่วงที่รับได้";
    return false;
  }
  if (!parseColorOrder(in["color_order"].as<const char*>(), next.colorOrder)) {
    error = "ลำดับสีไม่ถูกต้อง";
    return false;
  }
  const long khz = in["led_khz"].as<long>();
  if (khz != 400 && khz != 800) {
    error = "ความเร็ว LED ต้องเป็น 400 หรือ 800 kHz";
    return false;
  }
  next.lockoutMs = in["lockout_ms"].as<uint16_t>();
  next.arbiterWindowMs = in["arbiter_ms"].as<uint8_t>();
  next.brightness = in["brightness"].as<uint8_t>();
  // Sound fields are optional so settings saved by older firmware still load.
  if (!in["volume"].isNull()) {
    if (!inRange(in["volume"], 0, kMaxVolume)) {
      error = "ความดังต้องอยู่ระหว่าง 0–30";
      return false;
    }
    next.volume = in["volume"].as<uint8_t>();
  }
  if (!in["hit_tracks"].isNull()) {
    if (!inRange(in["hit_tracks"], 1, kMaxHitTracks)) {
      error = "จำนวนไฟล์เสียงต้องอยู่ระหว่าง 1–20";
      return false;
    }
    next.hitTracks = in["hit_tracks"].as<uint8_t>();
  }
  next.ledProtocol = khz == 400 ? LedProtocol::Khz400 : LedProtocol::Khz800;
  hardware = next;
  return true;
}

bool HubSettings::applyNodeTuning(uint8_t lane, JsonObjectConst in, String& error) {
  if (lane >= kLaneCount) {
    error = "ไม่มีหุ่นหมายเลขนี้";
    return false;
  }
  NodeTuning next = nodes[lane];
  if (!readArray(in["threshold"].as<JsonArrayConst>(), next.threshold, 10, 4095)) {
    error = "threshold ต้องเป็นตัวเลข 10–4095 จำนวน 5 ค่า";
    return false;
  }
  if (!in["zones_enabled"].isNull()) {
    if (!inRange(in["zones_enabled"], 1, kAllZonesMask)) {
      error = "ต้องเปิดใช้อย่างน้อย 1 โซน";
      return false;
    }
    next.zonesEnabled = in["zones_enabled"].as<uint8_t>();
  }
  nodes[lane] = next;
  return true;
}

bool HubSettings::applyNodeZones(uint8_t lane, JsonObjectConst in, String& error) {
  if (lane >= kLaneCount) {
    error = "ไม่มีหุ่นหมายเลขนี้";
    return false;
  }
  if (!inRange(in["zones_enabled"], 1, kAllZonesMask)) {
    error = "ต้องเลือกจุดที่ให้ยิงอย่างน้อย 1 จุด";
    return false;
  }
  nodes[lane].zonesEnabled = in["zones_enabled"].as<uint8_t>();
  return true;
}

bool HubSettings::applyWifi(JsonObjectConst in, String& error) {
  const String ssid = in["ssid"].as<String>();
  const String pass = in["password"].as<String>();
  if (ssid.length() < 1 || ssid.length() > 31) {
    error = "ชื่อ WiFi ต้องยาว 1–31 ตัวอักษร";
    return false;
  }
  if (pass.length() < 8 || pass.length() > 63) {
    error = "รหัส WiFi ต้องยาว 8–63 ตัวอักษร";
    return false;
  }
  if (!inRange(in["channel"], 1, 13)) {
    error = "ช่อง WiFi ต้องอยู่ระหว่าง 1–13";
    return false;
  }
  wifi.ssid = ssid;
  wifi.password = pass;
  wifi.channel = in["channel"].as<uint8_t>();
  return true;
}

bool HubSettings::applyCloud(JsonObjectConst in, String& error) {
  if (in.isNull()) {
    error = "ไม่มีค่า cloud";
    return false;
  }
  CloudSettings next = cloud;
  next.enabled = in["enabled"] | false;
  next.ssid = in["ssid"] | "";
  next.email = in["email"] | "";
  next.ssid.trim();
  next.email.trim();
  const String pass = in["password"] | "";
  const String secret = in["secret"] | "";
  if (pass.length() > 0) next.password = pass;
  if (secret.length() > 0) next.secret = secret;
  if (in["clear_password"] | false) next.password = "";
  if (next.ssid.length() > 32) {
    error = "ชื่อ WiFi ร้านยาวเกิน 32 ตัวอักษร";
    return false;
  }
  if (next.password.length() > 0 && (next.password.length() < 8 || next.password.length() > 63)) {
    error = "รหัส WiFi ร้านต้องยาว 8–63 ตัวอักษร (หรือเว้นว่างถ้าไม่มีรหัส)";
    return false;
  }
  if (next.enabled) {
    if (next.ssid.length() == 0) {
      error = "ใส่ชื่อ WiFi ร้านก่อนเปิดใช้";
      return false;
    }
    if (next.email.indexOf('@') < 1 || next.secret.length() < 6) {
      error = "ใส่อีเมลและรหัสผ่าน (6 ตัวขึ้นไป) ของบัญชี hub ใน Firebase ก่อนเปิดใช้";
      return false;
    }
  }
  if (next.email.length() > 96 || next.secret.length() > 96) {
    error = "อีเมลหรือรหัสผ่านยาวเกินไป";
    return false;
  }
  cloud = next;
  return true;
}

namespace {
bool validPin(const String& pin, String& error) {
  if (pin.length() < 4 || pin.length() > 8) {
    error = "PIN ต้องยาว 4–8 ตัว";
    return false;
  }
  for (char c : pin) {
    if (c < '0' || c > '9') {
      error = "PIN ต้องเป็นตัวเลขเท่านั้น";
      return false;
    }
  }
  return true;
}
}  // namespace

bool HubSettings::applyPins(JsonObjectConst in, String& error) {
  StaffPins next = pins;
  const struct {
    const char* key;
    String* pin;
  } fields[] = {{"staff", &next.staff}, {"manager", &next.manager}, {"director", &next.director}};
  for (const auto& f : fields) {
    const String v = in[f.key] | "";
    if (v.length() == 0) continue;
    if (!validPin(v, error)) return false;
    *f.pin = v;
  }
  if (next.staff == next.manager || next.staff == next.director || next.manager == next.director) {
    error = "PIN ของพนักงาน ผู้จัดการ และเจ้าของต้องไม่ซ้ำกัน";
    return false;
  }
  pins = next;
  return true;
}

Role HubSettings::roleForPin(const String& pin) const {
  if (pin.length() == 0) return Role::None;
  if (pin == pins.director) return Role::Director;
  if (pin == pins.manager) return Role::Manager;
  if (pin == pins.staff) return Role::Staff;
  return Role::None;
}

bool HubSettings::applyAll(JsonObjectConst root, bool strict, String& error) {
  if (root.isNull() || root["schema"].as<int>() != kSchema) {
    error = "ไฟล์ตั้งค่าไม่ใช่รุ่นที่ระบบนี้อ่านได้";
    return false;
  }
  HubSettings next = *this;
  String e;
  // Each step either succeeds, is skipped (lenient) or aborts with its section name (strict).
  auto step = [&](bool ok, const char* section) {
    if (ok || !strict) return true;
    error = String(section) + ": " + e;
    return false;
  };
  if (!step(next.applyWifi(root["wifi"], e), "WiFi")) return false;
  if (!root["pins"].isNull()) {
    if (!step(next.applyPins(root["pins"], e), "PIN")) return false;
  } else if (!root["admin_pin"].isNull()) {
    // Settings and backups from before staff levels had one admin PIN. A PIN the owner
    // chose stays theirs (now the director's); the old default gives way to the new one.
    const String old = root["admin_pin"].as<String>();
    if (old != "1234") {
      JsonDocument d;
      d["director"] = old;
      if (!step(next.applyPins(d.as<JsonObjectConst>(), e), "PIN")) return false;
    }
  }
  if (!root["member_secret"].isNull()) next.memberSecret = root["member_secret"].as<String>();
  if (!step(next.applyGame(root["game"], e), "กติกาเกม")) return false;
  if (!step(next.applyHardware(root["hardware"], e), "ฮาร์ดแวร์")) return false;
  // Optional: settings and backups made before prices existed have no "pricing" section.
  if (!root["pricing"].isNull() && !step(next.applyPricing(root["pricing"], e), "ราคา")) return false;
  // Optional: backups made before the cloud uplink existed have no "cloud" section.
  if (!root["cloud"].isNull() && !step(next.applyCloud(root["cloud"], e), "Cloud")) return false;
  JsonArrayConst n = root["nodes"].as<JsonArrayConst>();
  e = "ข้อมูลหุ่นไม่ครบ";
  if (!step(n.size() == kLaneCount, "หุ่น")) return false;
  for (uint8_t i = 0; i < kLaneCount && i < n.size(); ++i) {
    if (!step(next.applyNodeTuning(i, n[i], e), "หุ่น")) return false;
  }
  *this = next;
  return true;
}

bool HubSettings::load() {
  File f = storage::data().open(kPath, "r");
  if (!f) return false;
  JsonDocument doc;
  const DeserializationError err = deserializeJson(doc, f);
  f.close();
  if (err) return false;
  // Lenient: one bad section doesn't discard the rest.
  String ignored;
  return applyAll(doc.as<JsonObjectConst>(), false, ignored);
}

bool HubSettings::save() const {
  JsonDocument doc;
  toJson(doc.to<JsonObject>(), true);
  // Write to a temp file then rename, so a power cut never leaves a half-written file.
  File f = storage::data().open(kTempPath, "w");
  if (!f) return false;
  const bool ok = serializeJson(doc, f) > 0;
  f.close();
  if (!ok) return false;
  return storage::replaceFile(kTempPath, kPath);
}

}  // namespace tr::hub
