#pragma once

// Over-the-air update of a mannequin, driven by the hub.
//
// The node has no internet: the hub downloads node.bin from the cloud and serves
// it on its own Wi-Fi. On an Ota message the node joins that Wi-Fi as a station
// (the hub's ESP-NOW address is its access point, already on our channel, so
// ESP-NOW keeps working), streams http://<hub>/ota/node.bin into the spare app
// slot, checks the MD5 and restarts into it.
//
// The new firmware starts "pending": it must register with the hub within
// kVerifyWindowMs or the bootloader goes back to the previous version (see
// confirmBoot). A failed download leaves the running firmware untouched.

#include <Arduino.h>

#include <functional>

#include "protocol.h"

namespace tr::node::ota {

struct Job {
  uint32_t size = 0;
  char md5[33] = {};
  char ssid[33] = {};
  char pass[65] = {};
  uint8_t bssid[6] = {};
  uint8_t channel = 0;
};

// Called while the update runs: report progress and keep the radio serviced.
using Progress = std::function<void(proto::OtaState state, uint8_t percent)>;

// Blocks until done. Restarts the board on success; returns the reason on failure
// (Wi-Fi is left disconnected again so ESP-NOW carries on as before).
proto::OtaError run(const Job& job, const Progress& progress);

// Call from loop(). While the running firmware is a fresh, unconfirmed update:
// marks it good once `registered` (the hub accepted our Hello), or rolls back
// to the previous firmware if that has not happened in time.
void confirmBoot(bool registered, uint32_t nowMs);

}  // namespace tr::node::ota
