#pragma once

// Why updating a mannequin over the air did not work, told from what the hub saw: the
// node's own error, and whether (and why) it restarted in the middle.
//
// Pure logic, no Arduino dependency.

#include <cstdint>

#include "protocol.h"

namespace tr::diag {

enum class OtaCause : uint8_t {
  None,        // it worked
  PowerLoss,   // its power went away: plug, cable, adapter
  Brownout,    // its supply dipped
  Crash,
  Hang,        // watchdog
  Restarted,   // some other restart
  NoReply,     // went silent and has not come back
  Stalled,     // silent for a while, but it never restarted: radio
  JoinFailed,  // could not join the hub Wi-Fi
  ApFull,      // ... because phones took every place on it
  Download,    // the transfer was refused or cut
  FlashWrite,
  Checksum,
  NoSpace,
  RolledBack,  // installed, but the new firmware did not survive its first start
  NotBack,     // installed, then never seen again
  TooSlow,
};

struct OtaEvidence {
  bool newBuild = false;   // it runs the wanted firmware now: nothing else matters
  bool installed = false;  // it said the image was in place
  bool restarted = false;  // it said Hello after the job was sent
  uint8_t resetReason = 0;  // esp_reset_reason_t, from that Hello
  bool online = false;      // it is being heard now
  bool timedOut = false;    // still making progress when the time ran out
  proto::OtaError error = proto::OtaError::None;  // what the node reported
  uint8_t apClients = 0;    // on the hub Wi-Fi when it failed
  uint8_t apMax = 0;
};

OtaCause otaCause(const OtaEvidence& e);
const char* toString(OtaCause c);  // key used in the incident log
const char* describe(OtaCause c);  // Thai, for the admin page
// Worth sending the job again?
bool canRetry(OtaCause c);

}  // namespace tr::diag
