#include "sd_archive.h"

#include <SD.h>
#include <driver/gpio.h>

#include <algorithm>

#include "history_store.h"
#include "storage.h"

namespace tr::hub {

namespace {
constexpr uint32_t kSpiHz = 4000000;  // conservative: long jumpers, cheap modules
constexpr uint8_t kQueueDepth = 8;
constexpr uint32_t kTaskStack = 6144;
constexpr UBaseType_t kTaskPriority = 1;  // below the app task (3)
constexpr uint32_t kRetryMs = 5000;       // mount attempts while no card
constexpr uint32_t kProbeMs = 10000;      // health check while mounted
constexpr size_t kTailBytes = 4096;       // enough to hold the last line

uint32_t idOf(const char* line) {
  uint32_t id = 0;
  return HistoryStore::parseLine(String(line), id) ? id : 0;
}
}  // namespace

void SdArchive::begin(uint8_t sck, uint8_t miso, uint8_t mosi, uint8_t cs) {
  cs_ = cs;
  spi_.begin(sck, miso, mosi, cs);
  // The card's DO line must idle high; cheap modules often have no pull-up on it.
  gpio_pullup_en(static_cast<gpio_num_t>(miso));
  queue_ = xQueueCreate(kQueueDepth, sizeof(char*));
  if (mount()) {
    readLastId();
  } else {
    // Said once at boot; the background task keeps retrying every few seconds.
    Serial.printf("# SD archive: no card (CS %u, SCK %u, MOSI %u, MISO %u), retrying in the background\n", cs, sck,
                  mosi, miso);

  }
  if (queue_ == nullptr ||
      xTaskCreatePinnedToCore(taskEntry, "sd", kTaskStack, this, kTaskPriority, nullptr, 0) != pdPASS) {
    setError("เริ่มงานบันทึก SD ไม่ได้");
  }
}

void SdArchive::submit(const String& line) {
  if (queue_ == nullptr) return;
  char* copy = strdup(line.c_str());
  if (copy == nullptr) return;
  if (xQueueSend(queue_, &copy, 0) != pdTRUE) free(copy);  // backfill picks it up later
}

void SdArchive::remove(const std::vector<uint32_t>& ids) {
  // Rides the game queue as "-12,15,40" so it is applied in order with new games.
  String line = "-";
  for (size_t i = 0; i < ids.size(); ++i) {
    if (i > 0) line += ',';
    line += ids[i];
  }
  submit(line);
}

SdArchive::Status SdArchive::status() const {
  std::lock_guard<std::mutex> lock(mutex_);
  Status s = status_;
  s.mounted = mounted_.load();
  s.lastId = lastId_.load();
  return s;
}

fs::FS& SdArchive::fs() { return SD; }

void SdArchive::setError(const String& e) {
  std::lock_guard<std::mutex> lock(mutex_);
  status_.error = e;
}

void SdArchive::taskEntry(void* arg) { static_cast<SdArchive*>(arg)->run(); }

void SdArchive::run() {
  // A card that mounted in begin() may have missed games from before it was fitted.
  if (mounted_) backfill();
  uint32_t lastCheckMs = millis();
  for (;;) {
    char* line = nullptr;
    const bool got = xQueueReceive(queue_, &line, pdMS_TO_TICKS(1000)) == pdTRUE;
    const uint32_t nowMs = millis();

    const bool deletion = got && line[0] == '-';

    if (!mounted_ && (got || nowMs - lastCheckMs >= kRetryMs)) {
      lastCheckMs = nowMs;
      if (mount()) {
        readLastId();
        backfill();  // covers `line` too: it is already in flash history
        if (deletion) removeIds(line + 1);
      }
    } else if (mounted_ && deletion) {
      removeIds(line + 1);
    } else if (mounted_ && got) {
      const uint32_t id = idOf(line);
      if (id > lastId_) write(line, id);
      refreshSpace();
    } else if (mounted_ && nowMs - lastCheckMs >= kProbeMs) {
      lastCheckMs = nowMs;
      File dir = SD.open(kDir);
      if (!dir) unmount("ถอดการ์ดออก หรือการ์ดอ่านไม่ได้");
    }
    free(line);
  }
}

bool SdArchive::mount() {
  if (!SD.begin(cs_, spi_, kSpiHz, "/sd", 4, false)) {
    SD.end();
    const String why = probe();
    if (why != lastProbe_) {  // the task retries every few seconds: say each new finding once
      lastProbe_ = why;
      Serial.printf("# SD archive: %s\n", why.c_str());
    }
    setError(why);
    return false;
  }
  lastProbe_ = "";
  if (!SD.exists(kDir) && !SD.mkdir(kDir)) {
    SD.end();
    setError("สร้างโฟลเดอร์บนการ์ดไม่ได้ (การ์ดป้องกันการเขียน?)");
    return false;
  }
  // A deletion cut off by power: with the archive gone the temp copy is complete
  // (removeIds() deletes kPath only after closing it), otherwise it is half written.
  if (SD.exists(kTempPath)) {
    if (SD.exists(kPath)) {
      SD.remove(kTempPath);
    } else {
      SD.rename(kTempPath, kPath);
    }
  }
  mounted_ = true;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    status_.error = "";
    status_.totalBytes = SD.totalBytes();
  }
  refreshSpace();
  Serial.printf("# SD archive mounted, %llu MB\n", SD.cardSize() / (1024ull * 1024ull));
  return true;
}

String SdArchive::probe() {
  // Speak to the card by hand: 80 idle clocks, then CMD0 (GO_IDLE_STATE). A live
  // card answers 0x01. What comes back tells wiring/power apart from formatting.
  pinMode(cs_, OUTPUT);
  digitalWrite(cs_, HIGH);
  spi_.beginTransaction(SPISettings(400000, MSBFIRST, SPI_MODE0));
  for (uint8_t i = 0; i < 10; ++i) spi_.transfer(0xFF);
  digitalWrite(cs_, LOW);
  const uint8_t cmd0[] = {0x40, 0x00, 0x00, 0x00, 0x00, 0x95};
  for (uint8_t b : cmd0) spi_.transfer(b);
  uint8_t r = 0xFF;
  for (uint8_t i = 0; i < 10 && r == 0xFF; ++i) r = spi_.transfer(0xFF);
  digitalWrite(cs_, HIGH);
  spi_.transfer(0xFF);
  spi_.endTransaction();

  const String code = String("CMD0 0x") + (r < 0x10 ? "0" : "") + String(r, HEX);
  if (r == 0x01) {
    return "การ์ดตอบแล้ว แต่เปิดระบบไฟล์ไม่ได้: ฟอร์แมตการ์ดเป็น FAT32 (MS-DOS FAT, MBR) แล้วเสียบใหม่ (" + code + ")";
  }
  if (r == 0x00) {
    return "ขา MISO/DO (GPIO13) ค้างเป็น LOW: สายช็อต GND, ต่อผิดขา หรือ MOSI/MISO สลับกัน (" + code + ")";
  }
  if (r == 0xFF) {
    return "การ์ดไม่ตอบเลย: ตรวจไฟเลี้ยงโมดูล (โมดูลที่มี AMS1117 ต้องใช้ 5V), สาย CS=10 MOSI/DI=11 "
           "SCK=12 MISO/DO=13 และเสียบการ์ดให้สุด (" + code + ")";
  }
  return "สัญญาณจากการ์ดเพี้ยน: สายหลวม ยาวเกินไป หรือ MOSI/MISO สลับกัน (" + code + ")";
}

void SdArchive::unmount(const char* why) {
  SD.end();
  mounted_ = false;
  setError(why);
  Serial.printf("# SD archive: %s\n", why);
}

void SdArchive::readLastId() {
  File f = SD.open(kPath, FILE_READ);
  if (!f) return;  // new card: nothing archived yet
  const size_t size = f.size();
  f.seek(size > kTailBytes ? size - kTailBytes : 0);
  // The last complete, valid line wins; a torn final line (power cut) is skipped.
  uint32_t last = 0;
  while (f.available()) {
    const String line = f.readStringUntil('\n');
    uint32_t id = 0;
    if (HistoryStore::parseLine(line, id)) last = id;
  }
  f.close();
  if (last > lastId_) lastId_ = last;
}

void SdArchive::backfill() {
  File f = storage::data().open(HistoryStore::kPath, "r");
  if (!f) return;
  uint32_t added = 0;
  while (f.available() && mounted_) {
    const String line = f.readStringUntil('\n');
    uint32_t id = 0;
    if (!HistoryStore::parseLine(line, id) || id <= lastId_) continue;
    if (!write(line.c_str(), id)) break;
    ++added;
  }
  f.close();
  if (added > 0) Serial.printf("# SD archive: copied %lu games from flash\n", static_cast<unsigned long>(added));
  refreshSpace();
}

void SdArchive::removeIds(const char* list) {
  std::vector<uint32_t> ids;
  for (const char* p = list; *p;) {
    const uint32_t id = strtoul(p, const_cast<char**>(&p), 10);
    if (id > 0) ids.push_back(id);
    if (*p == ',') ++p;
    else if (*p) break;
  }
  if (ids.empty()) return;
  std::sort(ids.begin(), ids.end());

  // FAT has no atomic replace: write the kept games to a temp file, then delete the
  // archive and rename (mount() finishes the job if power is cut in between).
  File in = SD.open(kPath, FILE_READ);
  if (!in) return;  // nothing archived yet
  File out = SD.open(kTempPath, FILE_WRITE);
  if (!out) {
    in.close();
    setError("ลบเกมบนการ์ดไม่สำเร็จ (สร้างไฟล์ชั่วคราวไม่ได้)");
    return;
  }
  uint32_t removed = 0;
  bool ok = true;
  while (in.available()) {
    const String line = in.readStringUntil('\n');
    uint32_t id = 0;
    if (HistoryStore::parseLine(line, id) && std::binary_search(ids.begin(), ids.end(), id)) {
      ++removed;
      continue;
    }
    if (line.length() == 0) continue;
    if (out.print(line) != line.length() || out.print('\n') != 1) {
      ok = false;
      break;
    }
  }
  in.close();
  out.close();
  if (!ok) {
    SD.remove(kTempPath);
    setError("ลบเกมบนการ์ดไม่สำเร็จ (การ์ดเต็ม?)");
    return;
  }
  if (removed == 0) {
    SD.remove(kTempPath);
    return;
  }
  if (!SD.remove(kPath) || !SD.rename(kTempPath, kPath)) {
    unmount("ลบเกมบนการ์ดไม่สำเร็จ (การ์ดถูกถอด?)");
    return;
  }
  Serial.printf("# SD archive: deleted %lu games\n", static_cast<unsigned long>(removed));
  refreshSpace();
}

bool SdArchive::write(const char* line, uint32_t id) {
  // Open-append-close per game: FAT is not power-safe, so keep the window tiny.
  File f = SD.open(kPath, FILE_APPEND);
  const size_t len = strlen(line);
  const bool ok = f && f.write(reinterpret_cast<const uint8_t*>(line), len) == len && f.write('\n') == 1;
  if (f) f.close();
  if (!ok) {
    unmount("เขียนลงการ์ดไม่สำเร็จ (การ์ดเต็มหรือถูกถอด)");
    return false;
  }
  lastId_ = id;
  std::lock_guard<std::mutex> lock(mutex_);
  ++status_.written;
  return true;
}

void SdArchive::refreshSpace() {
  if (!mounted_) return;
  File f = SD.open(kPath, FILE_READ);
  const uint64_t fileBytes = f ? f.size() : 0;
  if (f) f.close();
  const uint64_t used = SD.usedBytes();
  std::lock_guard<std::mutex> lock(mutex_);
  status_.fileBytes = fileBytes;
  status_.freeBytes = status_.totalBytes > used ? status_.totalBytes - used : 0;
}

}  // namespace tr::hub
