#include "node_image.h"

#include <esp_heap_caps.h>

#include <algorithm>
#include <cstring>
#include <memory>
#include <mutex>

#include "storage.h"

namespace tr::hub::node_image {

namespace {

// AsyncTCP hangs up after 5 s without an ACK, which a few lost packets in a row are
// enough for. Mannequins wait 8-10 s, and older ones start again from 0% when cut.
constexpr uint32_t kAckTimeoutMs = 12000;

struct Image {
  uint8_t* ram = nullptr;  // null: read from the file
  size_t size = 0;
  String path;
  ~Image() { heap_caps_free(ram); }
};

std::mutex gMutex;
std::shared_ptr<const Image> gImage;  // a download in progress keeps its own reference

}  // namespace

bool stage(const char* path) {
  File f = storage::data().open(path, "r");
  if (!f || f.size() == 0) return false;
  auto image = std::make_shared<Image>();
  image->path = path;
  image->size = f.size();
  image->ram = static_cast<uint8_t*>(heap_caps_malloc(image->size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (image->ram != nullptr) {
    size_t off = 0;
    while (off < image->size) {
      const size_t n = f.read(image->ram + off, std::min<size_t>(4096, image->size - off));
      if (n == 0) break;
      off += n;
    }
    if (off != image->size) {
      heap_caps_free(image->ram);
      image->ram = nullptr;
    }
  }
  f.close();
  Serial.printf("# OTA: mannequin firmware served from %s\n", image->ram != nullptr ? "PSRAM" : "flash");
  std::lock_guard<std::mutex> lock(gMutex);
  gImage = image;
  return true;
}

void drop() {
  std::lock_guard<std::mutex> lock(gMutex);
  gImage.reset();
}

void serve(AsyncWebServerRequest* req) {
  std::shared_ptr<const Image> image;
  {
    std::lock_guard<std::mutex> lock(gMutex);
    image = gImage;
  }
  if (!image) return req->send(404, "text/plain", "no update staged");
  size_t from = 0;
  if (req->hasParam("from")) from = strtoul(req->getParam("from")->value().c_str(), nullptr, 10);
  if (from >= image->size) return req->send(416, "text/plain", "past the end");

  req->client()->setAckTimeout(kAckTimeoutMs);
  const size_t len = image->size - from;
  if (image->ram != nullptr) {
    req->send("application/octet-stream", len, [image, from, len](uint8_t* buf, size_t maxLen, size_t index) -> size_t {
      if (index >= len) return 0;
      const size_t n = std::min(maxLen, len - index);
      memcpy(buf, image->ram + from + index, n);
      return n;
    });
    return;
  }
  auto file = std::make_shared<File>(storage::data().open(image->path, "r"));
  if (!*file || !file->seek(from)) return req->send(500, "text/plain", "cannot read the update");
  req->send("application/octet-stream", len, [file, len](uint8_t* buf, size_t maxLen, size_t index) -> size_t {
    return index >= len ? 0 : file->read(buf, std::min(maxLen, len - index));
  });
}

}  // namespace tr::hub::node_image
