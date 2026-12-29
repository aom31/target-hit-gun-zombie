#include "crosstalk_test.h"

#include <algorithm>

namespace tr::hub {

namespace {
constexpr uint8_t kNoiseFactor = 4;
constexpr uint8_t kHitShareX10 = 4;  // threshold at 40% of the weakest real strike
constexpr uint16_t kMinThreshold = 30;
constexpr uint16_t kMaxThreshold = 4000;
}  // namespace

void CrosstalkTest::start(uint8_t nodeId, uint8_t shotsPerZone) {
  active_ = true;
  done_ = false;
  nodeId_ = nodeId;
  zone_ = 0;
  shot_ = 0;
  shotsPerZone_ = shotsPerZone == 0 ? 1 : std::min(shotsPerZone, kMaxShots);
  count_.fill(0);
}

bool CrosstalkTest::record(const std::array<uint16_t, kZoneCount>& peaks) {
  if (!active_) return false;
  peaks_[zone_][count_[zone_]++] = peaks;

  if (++shot_ < shotsPerZone_) return false;
  shot_ = 0;
  if (++zone_ >= kZoneCount) {
    zone_ = kZoneCount - 1;
    active_ = false;
    done_ = true;
  }
  return true;
}

CrosstalkReport CrosstalkTest::report(const std::array<uint16_t, kZoneCount>& noise) const {
  CrosstalkReport r;
  for (uint8_t z = 0; z < kZoneCount; ++z) {
    const uint8_t n = count_[z];
    if (n == 0) continue;
    std::array<uint16_t, kMaxShots> struck{};
    for (uint8_t i = 0; i < n; ++i) struck[i] = peaks_[z][i][z];
    std::sort(struck.begin(), struck.begin() + n);
    const uint16_t strayBelow = struck[n / 2] / kStrayDiv;

    std::array<uint32_t, kZoneCount> sum{};
    uint8_t kept = 0;  // never 0: the median itself is kept
    for (uint8_t i = 0; i < n; ++i) {
      const auto& shot = peaks_[z][i];
      if (shot[z] < strayBelow) continue;
      for (uint8_t ch = 0; ch < kZoneCount; ++ch) sum[ch] += shot[ch];
      r.minHit[z] = kept == 0 ? shot[z] : std::min(r.minHit[z], shot[z]);
      ++kept;
    }
    for (uint8_t ch = 0; ch < kZoneCount; ++ch) r.avg[z][ch] = static_cast<uint16_t>(sum[ch] / kept);
  }
  for (uint8_t ch = 0; ch < kZoneCount; ++ch) {
    const uint32_t fromNoise = static_cast<uint32_t>(noise[ch]) * kNoiseFactor;
    const uint32_t fromHits = static_cast<uint32_t>(r.minHit[ch]) * kHitShareX10 / 10;
    uint32_t t = std::max<uint32_t>(fromNoise, fromHits);
    t = std::max<uint32_t>(t, kMinThreshold);
    r.suggested[ch] = static_cast<uint16_t>(std::min<uint32_t>(t, kMaxThreshold));

    uint16_t strongestNeighbour = 1;
    for (uint8_t other = 0; other < kZoneCount; ++other) {
      if (other != ch) strongestNeighbour = std::max(strongestNeighbour, r.avg[ch][other]);
    }
    const uint32_t ratio = static_cast<uint32_t>(r.avg[ch][ch]) * 10 / strongestNeighbour;
    r.ratioX10[ch] = static_cast<uint16_t>(std::min<uint32_t>(ratio, 999));
  }
  return r;
}

}  // namespace tr::hub
