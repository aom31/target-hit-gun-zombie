#pragma once

// The mannequin firmware the hub is handing out (http://<hub>/ota/node.bin).
//
// Kept in PSRAM while the mannequins update: reading it from flash made the replies
// slow, and firmware before the resumable download restarts when a reply takes 5 s.
// Without PSRAM (the old hub) it is read from the file.

#include <ESPAsyncWebServer.h>

namespace tr::hub::node_image {

// OTA task: start / stop handing out the file at `path` on the data partition.
bool stage(const char* path);
void drop();

// Web server task. `?from=<byte>` continues a download that was cut.
void serve(AsyncWebServerRequest* req);

}  // namespace tr::hub::node_image
