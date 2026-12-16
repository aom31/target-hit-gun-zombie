#include "channel_survey.h"

#include <WiFi.h>

namespace tr::hub {

namespace {
ChannelSurvey gSurvey;
constexpr uint32_t kDwellMs = 120;  // per channel: 13 channels in ~1.6 s
}  // namespace

void surveyChannels(bool forced) {
  gSurvey = ChannelSurvey{};
  gSurvey.forced = forced;
  const int16_t n = WiFi.scanNetworks(false, true, false, kDwellMs);
  for (int16_t i = 0; i < n; ++i) {
    const int32_t ch = WiFi.channel(i);
    if (ch < 1 || ch > 13) continue;
    ++gSurvey.count[ch];
    const int8_t rssi = static_cast<int8_t>(WiFi.RSSI(i));
    if (gSurvey.strongest[ch] == 0 || rssi > gSurvey.strongest[ch]) gSurvey.strongest[ch] = rssi;
  }
  WiFi.scanDelete();
  gSurvey.done = n >= 0;
  Serial.printf("# channel survey: %d networks (1:%u 6:%u 11:%u)\n", n, gSurvey.count[1], gSurvey.count[6],
                gSurvey.count[11]);
}

void setSurveyChannel(uint8_t channel) { gSurvey.current = channel; }

const ChannelSurvey& channelSurvey() { return gSurvey; }

}  // namespace tr::hub
