#pragma once

// Which Wi-Fi channels are crowded around the hub, scanned once at boot.
//
// The hub's own Wi-Fi and the mannequins' ESP-NOW share one 2.4 GHz channel. Other
// networks on or next to it (a channel overlaps the two either side) take airtime and
// cause lost frames: a mannequin then flickers online/offline even right next to the
// hub. The admin page shows this so staff can move the hub to a quieter channel.

#include <cstdint>

namespace tr::hub {

struct ChannelSurvey {
  bool done = false;
  bool forced = false;     // the channel follows the shop router (cloud on): can't be changed here
  uint8_t current = 0;     // the channel the hub is on
  uint8_t count[14] = {};  // networks heard per channel (index 1..13)
  int8_t strongest[14] = {};  // dBm of the strongest one per channel, 0 = none

  // Networks on `ch` or within two channels of it (they overlap), as the admin page counts.
  uint8_t near(uint8_t ch) const {
    unsigned n = 0;
    for (int c = ch - 2; c <= ch + 2; ++c) {
      if (c >= 1 && c <= 13) n += count[c];
    }
    return n > 255 ? 255 : static_cast<uint8_t>(n);
  }
};

// Needs the station interface on (WIFI_AP_STA or WIFI_STA). Takes about 1.5 s.
void surveyChannels(bool forced);
void setSurveyChannel(uint8_t channel);
const ChannelSurvey& channelSurvey();

}  // namespace tr::hub
