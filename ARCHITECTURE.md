# Target Range: สถาปัตยกรรมระบบ

ระบบนับคะแนนยิงหุ่น ประกอบด้วย **hub** หนึ่งตัว (ESP32-S3) ที่ต่อกับ **หุ่น (node)** หลายตัว (ESP32) ผ่าน ESP-NOW และมือถือที่ต่อ Wi-Fi ของ hub เพื่อตั้งเกม ดูคะแนน และจัดการร้าน

รายละเอียดขั้นตอนการ build, flash และ deploy แบบเต็มอยู่ใน [internal/NOTES.md](internal/NOTES.md) และ [internal/system.md](internal/system.md)

## 1. Stack

| ชั้น | เทคโนโลยี |
|---|---|
| Firmware | C++17, Arduino framework บน ESP32 ผ่าน PlatformIO (espressif32 8.0.0) และ FreeRTOS |
| บอร์ด | **Hub** ใช้ ESP32-S3 N16R8 (flash 16MB, PSRAM 8MB) ส่วน **หุ่น** ใช้ ESP32 รุ่นธรรมดา |
| สื่อสารระหว่างบอร์ด | ESP-NOW (โปรโตคอลไบนารีที่เขียนเอง มี ack/retry) |
| Hub ↔ มือถือ | Wi-Fi AP + captive portal DNS, ESPAsyncWebServer, WebSocket `/ws`, ArduinoJson 7 |
| เก็บข้อมูล | LittleFS 2 พาร์ทิชัน, microSD (ไม่บังคับ), NVS บนหุ่น |
| หน้าเว็บมือถือ | Vanilla JS ไม่มี framework, CSS + Tailwind CSS v4 (prefix `tw:`), Lucide Icons, SweetAlert2, i18n, ฟอนต์ Kanit, ไลบรารี qrcode (ทุกไลบรารีอยู่ใน `web/vendor/` เพราะมือถือที่ต่อ Wi-Fi ของ hub ไม่มีเน็ต ห้ามใช้ CDN) |
| Cloud | Firebase Realtime DB (live view), Firebase Hosting (ไฟล์ OTA), GitHub Pages (demo และหน้า public) |
| เครื่องมือ | Python scripts ใน `tools/`, Makefile, Unity test (env `native` รันบนเครื่อง dev) |
| CI | GitHub Actions: `ci.yml` (test + build), `release.yml` (ปล่อย OTA), `pages.yml`, CodeQL |

## 2. Build environments ([platformio.ini](platformio.ini))

| env | ใช้ทำอะไร | source |
|---|---|---|
| `node` | firmware หุ่น | `src/node/` |
| `hub_s3` | hub ที่ใช้งานจริง (ESP32-S3) | `src/hub/` |
| `hub` | hub บอร์ดเก่า (classic ESP32) เก็บไว้เป็นตัวสำรอง | `src/hub/` |
| `bench` | ทดสอบหุ่นเดี่ยว ไม่ใช้วิทยุ พิมพ์ค่า peak ของ piezo ออก serial | `src/bench/` |
| `native` | unit test ของ logic ที่ไม่ผูกกับ Arduino | `test/` |

## 3. โครงสร้างโฟลเดอร์

```
lib/                 โค้ดใช้ร่วม แยกจากฮาร์ดแวร์ (test ได้บนเครื่อง dev)
  shared/            protocol.h (ESP-NOW wire format), system_config.h, led_types.h
  game/              game_engine (กติกา), game_types, members, pricing, xorshift (PRNG)
  sensing/           hit_arbiter (ตัดสินว่ากระสุนโดนโซนไหน)
  tuning/            crosstalk_test (calibrate เซ็นเซอร์)
  esp_node_io/       ไดรเวอร์ฮาร์ดแวร์ของหุ่น: sensor_task, zone_leds, pixel_strip, mp3_player, node_pins
src/
  hub/               firmware hub
  node/              firmware หุ่น
  bench/             firmware ทดสอบ
web/                 UI มือถือ (build ลง data/www เป็นไฟล์ .gz)
test/                unit tests 6 ชุด (game, members, pricing, protocol, sensing, tuning)
tools/               build_web.py, fw_version.py, make_ota.py, สคริปต์สร้างเสียง
firebase/            database.rules.json
internal/            เอกสาร: NOTES.md, system.md, deploy_cloud.md, Test_hardware_scenario.md
dashboard_new_v2/    Flask dashboard ตัวเก่า (ใช้คู่กับ bench)
legacy/              โค้ดรุ่นแรก
```

## 4. การทำงานแต่ละส่วน

### 4.1 หุ่น (Node): `src/node/` และ `lib/esp_node_io/`

| ไฟล์ | หน้าที่ |
|---|---|
| [src/node/main.cpp](src/node/main.cpp) | จุดเริ่ม ใช้ loop รวมเซ็นเซอร์ ไฟ เสียง และลิงก์เข้าด้วยกัน |
| [lib/esp_node_io/sensor_task.cpp](lib/esp_node_io/sensor_task.cpp) | FreeRTOS task อ่าน piezo 5 ช่องด้วยอัตราคงที่ (ใช้ ADC1 อย่างเดียว เพราะ ADC2 ใช้ไม่ได้ตอนเปิดวิทยุ) แล้วส่งค่าให้ hit arbiter |
| [lib/sensing/hit_arbiter.cpp](lib/sensing/hit_arbiter.cpp) | เมื่อช่องใดเกิน threshold จะเปิดหน้าต่างเวลาสั้นๆ เก็บ peak ทุกช่อง แล้วให้คะแนนช่องที่ peak สูงสุดเมื่อเทียบกับ threshold ของช่องนั้นเอง จากนั้น lockout ทั้งตัวจนสัญญาณนิ่ง |
| [lib/esp_node_io/zone_leds.cpp](lib/esp_node_io/zone_leds.cpp) | state machine ของไฟแต่ละโซน: off / solid / blink / flash และ overlay "กำลังหา hub", "identify" |
| [lib/esp_node_io/pixel_strip.cpp](lib/esp_node_io/pixel_strip.cpp) | ไดรเวอร์ WS2811/WS2812 ผ่าน RMT |
| [lib/esp_node_io/mp3_player.cpp](lib/esp_node_io/mp3_player.cpp) | คุม DFPlayer Mini (เล่นเสียงตอนโดนยิง) |
| [src/node/node_link.cpp](src/node/node_link.cpp) | หา hub จาก beacon (hop channel ถ้าจำเป็น) แล้วส่ง Hello, Hit (มี ack + retry) และ Heartbeat |
| [src/node/node_settings.cpp](src/node/node_settings.cpp) | เก็บค่าจูนไว้ใน NVS โดยถือค่าจาก hub เป็นหลัก (hub ส่ง Config ทุกครั้งที่หุ่น join) |
| [src/node/node_ota.cpp](src/node/node_ota.cpp) | OTA: เกาะ Wi-Fi ของ hub แล้วโหลด `node.bin` ลง A/B slot (สายขาดก็โหลดต่อจากจุดเดิม) และเช็ค MD5 ถ้าบูตใหม่แล้วไม่ register กับ hub ทันเวลาจะ rollback |
| [lib/esp_node_io/node_pins.h](lib/esp_node_io/node_pins.h) | การต่อขาของหุ่น |

### 4.2 Hub: `src/hub/`

| ไฟล์ | หน้าที่ |
|---|---|
| [main.cpp](src/hub/main.cpp) | ตั้ง Wi-Fi AP 192.168.4.1 (รับมือถือได้สูงสุด 6 เครื่อง) และย้าย buffer TLS ของ mbedTLS ไปไว้ใน PSRAM |
| [app.cpp](src/hub/app.cpp) | ไฟล์หลักของ hub มี task `app` บน core 1 เป็นเจ้าของ state ทั้งหมดแต่ผู้เดียว callback ของวิทยุและเว็บแค่ push event เข้า queue จึงไม่ต้องใช้ lock และ implement `GameListener` เพื่อแปลงผลจาก engine เป็นคำสั่งไฟและข้อความส่งไปมือถือ |
| [lib/game/game_engine.cpp](lib/game/game_engine.cpp) | กติกาเกม ไม่ผูกกับฮาร์ดแวร์ หุ่นแต่ละตัวเป็น lane วนสถานะ GAP → ACTIVE → FEEDBACK มีโหมด solo, duel และ IPSC · ระดับยากเป็น "ไฟสุ่ม" เสมอ (`RandomLights` ใน [game_types.h](lib/game/game_types.h)): ติดทีละ 1 หรือ 2 ดวงพร้อมกัน แต่ละดวงติดนานสุ่มในช่วงที่ตั้ง ตอนติดคู่แต่ละดวงติดไม่ต่ำกว่าค่าที่ตั้ง จังหวะไฟถัดไปก็สุ่ม แต่จำนวนเป้าต่อเกมเท่าเดิม (ทุกโซนติดพร้อมกัน ต้องยิง 2 นัดต่อโซน จบเมื่อดับครบ คิดเงิน บันทึกประวัติ และจัดอันดับด้วยเวลาที่เร็วที่สุด แยกตามจำนวนเป้า) |
| [hub_link.cpp](src/hub/hub_link.cpp) | ฝั่ง ESP-NOW ของ hub: ส่ง beacon, จำ MAC ของหุ่นจาก Hello, ส่งคำสั่งไปหาหุ่นแต่ละตัวทีละคำสั่งตามลำดับ |
| [node_registry.cpp](src/hub/node_registry.cpp) | เก็บสถานะว่าหุ่นแต่ละตัวยัง online ไหม และไฟควรเป็นสีอะไร เพื่อซ่อมกรณีคำสั่งไฟหาย |
| [web_server.cpp](src/hub/web_server.cpp) | HTTP, WebSocket และ captive DNS มี endpoint `/history.jsonl`, `/export.csv`, `/api/archive.*`, `/api/backup`, `/api/restore`, `/pay-image`, `/api/pay-image` |
| [messages.cpp](src/hub/messages.cpp) | สร้าง JSON ที่ hub ส่งไปมือถือ **ต้องแก้ให้ตรงกับ `web/app.js` เสมอ** |
| [hub_settings.cpp](src/hub/hub_settings.cpp) | ค่าที่ operator ปรับได้ เก็บใน `/settings.json` |
| [hub_settings.cpp](src/hub/hub_settings.cpp) `Role`, [app.cpp](src/hub/app.cpp) `requiredRole` | ระดับผู้ดูแล 3 ระดับ แยกด้วย PIN: **พนักงาน** (ค่าเริ่มต้น 1111) รับชำระเงิน ค้นหาสมาชิก ดูสถานะหุ่น กระพริบไฟ/calibrate/รีสตาร์ทหุ่น ดูค่าจูนและทดสอบ crosstalk · **ผู้จัดการ** (1212) + ลบสมาชิก/ตั้ง PIN สมาชิก ตั้งจุดยิง แก้ threshold ทดสอบไฟและยิงจำลอง · **เจ้าของ** (1922) ทุกอย่าง รวมราคา กติกา ระบบ PIN ลบประวัติ ล้างข้อมูล รายงานยอดขาย สำรอง/กู้คืน และเริ่มเกมฟรี (`start` + `free`) ได้ทุกโหมด hub ตรวจสิทธิ์ทุกคำสั่ง หน้าเว็บแค่ซ่อนสิ่งที่ทำไม่ได้ เปลี่ยน PIN ได้เฉพาะเจ้าของ (`set_pins`) |
| [member_store.cpp](src/hub/member_store.cpp), [lib/game/members.cpp](lib/game/members.cpp) | สมาชิก: PIN 4 หลักเก็บเป็น SHA-256 มือถือถือ token (HMAC) แทน PIN เมื่อเปลี่ยน PIN token เก่าทั้งหมดจะใช้ไม่ได้ |
| [lib/game/pricing.cpp](lib/game/pricing.cpp), [orders.h](src/hub/orders.h) | ราคาและออเดอร์: hub เป็นคนคิดราคา ลูกค้าเลือกจ่ายผ่าน PromptPay QR, รูปรับเงินที่ admin อัปโหลด (`/pay-image`) หรือเงินสด แล้ว staff ยืนยันว่ารับเป็นเงินโอนหรือเงินสด (บันทึกเป็น `pay` ในผลเกม) ลูกค้าจึงกด START ได้ (มือถือแต่ละเครื่องมีรายการรอชำระได้ 1 รายการ: สั่งใหม่จะส่ง `replace` + `replace_token` ให้ hub ลบรายการเดิมที่ยังไม่จ่าย ถ้ามีรายการจ่ายแล้วรอเล่น มือถือจะพาไปหน้า START แทนการสั่งเพิ่ม และพนักงานกด "เริ่มเกม" รายการที่จ่ายแล้วจากหน้า admin ได้) โหมด IPSC คิดราคาคงที่ต่อคนต่อรอบ (`ipsc_price`) ไม่ขึ้นกับปืน ส่วนเกมทดสอบจากหน้า admin (`start` + `test`) ไม่คิดเงินและไม่บันทึก · เกมที่หยุดชั่วคราวกด `restart` ได้: เกมเดิมบันทึกเป็น stopped พร้อมเงินที่จ่าย (`restarted: true`) แล้วเริ่มเกมเดิมใหม่ไม่คิดเงิน บันทึก `ref` = id เกมที่จ่ายเงิน ถ้าหยุดเพราะหุ่นหลุด ใครก็กดได้ ถ้าพักเกมเองต้องใช้ PIN พนักงาน |
| [history_store.cpp](src/hub/history_store.cpp) | ประวัติ 300 เกมล่าสุดใน `/history.jsonl` บน flash |
| [sd_archive.cpp](src/hub/sd_archive.cpp) | เก็บทุกเกมลง microSD (`/target-range/games.jsonl`) แบบ best-effort ใน task แยกบน core 0 |
| [cloud_link.cpp](src/hub/cloud_link.cpp) | ส่งข้อมูลขึ้น Firebase Realtime DB ใน task `cloud` บน core 0 และหยุดชั่วคราวตอนมีมือถือกำลังโหลดหน้าเว็บ (ดู [web_activity.h](src/hub/web_activity.h)) |
| [ota_manager.cpp](src/hub/ota_manager.cpp) | เช็ค manifest เป็นระยะ แล้วรอ admin กด Install (และต้องไม่มีเกมกำลังเล่น) โดยติดตั้งตามลำดับ หุ่น → firmware hub → web UI หุ่นที่อัปเดตไม่ผ่านไม่ทำให้ส่วนอื่นหยุด สาเหตุเก็บใน `/ota-report.json` และส่งเข้าประวัติปัญหาหลังติดตั้งจบ |
| [node_image.cpp](src/hub/node_image.cpp) | แจก `node.bin` ให้หุ่นจาก PSRAM และให้โหลดต่อจากจุดที่ขาดด้วย `?from=<byte>` |
| [storage.cpp](src/hub/storage.cpp) | mount 2 พาร์ทิชัน LittleFS: `userdata` สำหรับ settings/history (ไม่โดนลบตอน `uploadfs`) และ `spiffs` สำหรับไฟล์เว็บ |
| [status_lights.cpp](src/hub/status_lights.cpp) | ไฟ LED หน้ากล่อง: เขียว พร้อม, เหลือง รอ, แดง มีปัญหา |
| [cloud_config.h](src/hub/cloud_config.h) | ค่า Firebase และ root CA ต้องตั้งให้ตรงกับ `web/cloud-config.js` |

**การแบ่ง task:** `app` อยู่ core 1 ส่วน `cloud`, `sd`, `ota` อยู่ core 0 และมี priority ต่ำ งาน HTTPS หรือ SD ที่ช้าจึงไม่ทำให้การนับ hit สะดุด

**Flash layout ของ hub S3** ([partitions_hub_s3.csv](partitions_hub_s3.csv)): app 4MB × 2 (A/B สำหรับ OTA), `userdata` 4MB, `spiffs` (เว็บ) 2MB, coredump

### 4.3 หน้าเว็บมือถือ: `web/`

| ไฟล์ | หน้าที่ |
|---|---|
| [app.js](web/app.js) | IIFE ก้อนเดียว แบ่ง section ด้วย comment `// ----` (ดูรายการด้านล่าง) |
| [demo.js](web/demo.js) | จำลอง hub ในเบราว์เซอร์ เปิดด้วย `?demo` หรือ `make demo` (ไม่ถูกใส่ลง hub) |
| [i18n.js](web/i18n.js) | ข้อความหลายภาษา |
| [cloud-config.js](web/cloud-config.js) | ค่า Firebase ฝั่งมือถือ ต้องตั้งให้ตรงกับ `src/hub/cloud_config.h` |
| [tools/build_web.py](tools/build_web.py) | gzip ไฟล์ลง `data/www` ตอน build env hub |
| [web/vendor/](web/vendor) | ไลบรารีที่ commit ไว้: `tailwind.css` (เฉพาะ class `tw:` ที่ใช้), `lucide-icons.js` (เฉพาะไอคอนที่ใช้), `sweetalert2.min.js`, `qrcode.js` สร้างใหม่ด้วย `make vendor` ([tools/web-vendor/](tools/web-vendor)) หลังเพิ่ม class `tw:` หรือไอคอนใหม่ |

แนวทางเขียน UI:
- **Tailwind** ใช้ utility แบบ prefix `tw:` (เช่น `tw:flex tw:gap-2`) ไม่มี preflight และอยู่ใน CSS layer จึงแพ้กฎใน `app.css` บน element เดียวกัน: ใช้ Tailwind กับ layout/spacing ของ element ใหม่ ส่วน component เดิม (`.btn`, `.card`, `.panel`, input) ยังอยู่ใน `app.css`
- **ไอคอน** ใช้ `icon('ชื่อ Lucide')` ไอคอนที่เลือกผ่านตัวแปรต้องเพิ่มใน `ICON_ALIAS`
- **กล่องถาม** ใช้ `Dialog.confirm / prompt / typed` (SweetAlert2) แทน `window.confirm/prompt`

section ใน `app.js`:
- **ส่วนพื้นฐาน:** constants, helpers, sound/vibration, transport (WebSocket), state, rankings, messages from the hub, chrome (top bar/tab bar), router
- **views:** home, setup, pay, play, game detail (result), ranking, challenge, history/players, sales report, big screen, my history, result card image, join poster, backup/restore, admin

### 4.4 Protocol ESP-NOW: [lib/shared/protocol.h](lib/shared/protocol.h)

- ทุก frame ขึ้นต้นด้วย `Header`
- ข้อความ: Beacon, Hello, Hit, Heartbeat, Peaks, Led, Config, Sound, Ota, OtaStatus, Command, Ack
- ข้อความที่เปลี่ยน state (Hello, Hit, Led, Config, Command) ต้องมี ack/retry และฝั่งรับตัดตัวซ้ำด้วยคู่ `(nodeId, seq)`
- Beacon, Heartbeat และ Peaks ส่งแบบไม่ต้องรอ ack
- Heartbeat มีจำนวนนัดที่เบากว่า threshold (`weakCount`, `weakPeak`) ต่อท้าย หุ่นรุ่นเก่าส่งมาแบบสั้น จึงต้องอ่านด้วย `decodeHeartbeat()`
- **hub ใหม่ต้องคุยกับหุ่นรุ่นเก่าได้เสมอ** เพราะ hub อัปเดตได้แม้หุ่นอัปเดตไม่ผ่าน จึงเพิ่ม field ได้เฉพาะท้าย struct พร้อม decoder ที่รับแบบสั้น (`decodeHello`, `decodeHeartbeat`, `decodeOtaStatus`) และห้ามเปลี่ยน `kVersion` โดยไม่มีแผนย้าย
- `kSystemId` ใน [system_config.h](lib/shared/system_config.h) ต้องตรงกันทั้ง hub และหุ่น (ถ้ามีสนามสองชุดใกล้กันให้ตั้งค่าต่างกัน)

### 4.5 ดูและแก้ปัญหาจากระยะไกล

หน้าผู้ดูแลบนเว็บ public (ล็อกอินบัญชีที่มี role `admin`) อ่าน `/admin/status` และส่งคำสั่งผ่าน `/admin/q`

| ส่วน | หน้าที่ |
|---|---|
| [lib/diag/sensor_health.h](lib/diag/sensor_health.h) | เดาจากการยิงจริงว่าโซนไหน `weak`, `silent`, `noisy` หรือ `stuck` เกณฑ์ทั้งหมดอยู่ใน `HealthLimits` |
| [src/hub/incident_log.h](src/hub/incident_log.h) | บันทึกปัญหาลง `/admin/incidents/i000`–`i199` แบบวนทับ และจำสิ่งที่รายงานแล้วใน `/diag.json` |
| [lib/diag/ota_cause.h](lib/diag/ota_cause.h) | แยกสาเหตุที่อัปเดตหุ่นไม่สำเร็จ เช่น ไฟตก โปรแกรมค้าง WiFi เต็ม บันทึกทุกครั้งที่ลองเป็น `ota_node` และผลรวมเป็น `ota` |
| `App::reconcileTuning` | ปิดโหมดจูนที่ค้างบนหุ่น เพราะระหว่างค้างจะยิงแล้วไม่นับคะแนน |
| `cloudAllowed()` ใน [app.cpp](src/hub/app.cpp) | คำสั่งที่สั่งจากเว็บได้ ราคา กติกา PIN สมาชิก และ WiFi ทำได้เฉพาะบน WiFi สนาม |

- ห้ามส่ง `msg::settings()` กลับไปหาคำสั่งจากเว็บ เพราะมีรหัส WiFi สนามและคำตอบถูกเก็บใน `/admin/log`
- แก้ `firebase/database.rules.json` แล้วต้อง deploy เอง (`firebase deploy --only database`) ก่อนอัปเดต hub เพราะ CI ไม่ได้ทำให้

## 5. Flow หลักของเกม

1. มือถือต่อ Wi-Fi ของ hub แล้ว captive portal เปิดหน้าเว็บ (WebSocket `/ws`)
2. ตั้งค่าเกม จ่ายเงิน (ถ้าเปิดระบบราคา) แล้วกด START ไปที่ `App` ซึ่งส่งต่อให้ `GameEngine`
3. Engine สั่งไฟเป้า ส่งผ่าน `HubLink` ด้วย ESP-NOW ไปถึงหุ่น ซึ่งแสดงไฟด้วย `ZoneLeds`
4. ยิงโดน: piezo → `HitArbiter` → `NodeLink` ส่ง Hit กลับ hub → Engine คิดคะแนน → `messages` ส่งไปมือถือ และ `CloudLink` ส่งขึ้น Firebase
5. จบเกม: บันทึกลง `history.jsonl` บน flash และลง SD แล้วมือถือแสดงผลพร้อม QR การ์ดผลลัพธ์

## 6. Build, Test, Deploy ([Makefile](Makefile))

| คำสั่ง | ทำอะไร |
|---|---|
| `make test` | รัน unit test บนเครื่อง dev |
| `make build` | คอมไพล์ทุก env |
| `make flash-hub` | แฟลช firmware และเว็บของ hub (history และ settings ยังอยู่) |
| `make flash-web` | แฟลชเฉพาะเว็บ |
| `make flash-node` | แฟลชหุ่น |
| `make flash-bench` | แฟลช firmware ทดสอบ |
| `make demo` | เปิด UI กับ hub จำลองที่ `http://localhost:8000/web/?demo` |
| `make backup PIN=xxxx` | ดึง backup จาก hub ผ่าน Wi-Fi (PIN เจ้าของ) |
| `make vendor` | สร้าง `web/vendor/` ใหม่ (Tailwind, Lucide, SweetAlert2) ต้องมี Node.js |
| `make erase-hub` | **ระวัง:** ล้าง flash ทั้งหมดของ hub รวม history และ settings |

**OTA:** push ขึ้น `main` แล้ว `release.yml` จะ build, ตั้ง `FW_BUILD`, รัน `make_ota.py` และขึ้น Firebase Hosting ให้ hub เห็นอัปเดตเอง

## 7. แนวทางการเขียนโค้ด

- **แยก logic ออกจากฮาร์ดแวร์:** ทุกอย่างใน `lib/game`, `lib/sensing`, `lib/shared`, `lib/tuning` ห้ามพึ่ง Arduino เพื่อให้ test บน env `native` ได้ (เช่นเวลาส่งเป็น `millis` เข้าไป, hash function ใช้การ inject)
- **Single-owner task + event queue:** state ของ hub มีเจ้าของคนเดียวคือ task `app` จึงไม่ต้องใช้ mutex
- **Best-effort ของที่ช้า:** cloud, SD และ OTA อยู่ใน task แยก ถ้าล้มก็ไม่กระทบเกม
- **Hub ถือ state ตัวจริง:** หุ่นกับมือถือแค่แสดงผลและส่งคำสั่ง ราคาก็ให้ hub คิดเท่านั้น
- **ไฟล์ที่ต้องแก้คู่กัน:** `src/hub/messages.cpp` ↔ `web/app.js` และ `src/hub/cloud_config.h` ↔ `web/cloud-config.js`
- ใช้ namespace `tr::` / `tr::hub` และทุกไฟล์ header มี comment หัวไฟล์อธิบายหน้าที่ไว้
