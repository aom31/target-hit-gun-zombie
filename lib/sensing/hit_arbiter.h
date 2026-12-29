#pragma once

// Turns raw ADC frames from the five piezo channels into zone hits.
//
// One BB strikes one zone, but the impact rings through the whole mannequin.
// When any channel crosses its threshold the arbiter opens a short window,
// collects the peak of every channel, and awards the hit to the channel with
// the largest peak relative to its own threshold. The whole mannequin is then
// locked out until the signal settles. No Arduino dependencies.

#include <array>
#include <cstdint>

#include "system_config.h"

namespace tr::sensing {

struct ArbiterConfig {
  std::array<uint16_t, kZoneCount> threshold{{kDefaultThreshold, kDefaultThreshold, kDefaultThreshold,
                                              kDefaultThreshold, kDefaultThreshold}};
  uint16_t lockoutMs = kDefaultLockoutMs;
  uint8_t windowMs = kDefaultArbiterWindowMs;
};

struct Detection {
  uint8_t zone = 0;
  uint8_t suppressedMask = 0;  // other channels that also crossed their threshold
  std::array<uint16_t, kZoneCount> peaks{};
  uint32_t atUs = 0;
};

class HitArbiter {
 public:
  static constexpr uint16_t kTuneFloor = 25;   // minimum trigger level in tuning mode
  static constexpr uint8_t kTuneNoiseFactor = 4;
  static constexpr uint32_t kMaxSettleUs = 250000;
  static constexpr uint32_t kRebaseUs = 50000;       // the end of a settle that never went quiet
  // A channel above half its threshold most of the time is a fault (loose wire picking up
  // hum), not shots: it is left out so it can't block the other four, until it calms down.
  static constexpr uint16_t kLoudWindow = 2000;      // frames: 1 s at 2 kHz
  static constexpr uint16_t kLoudMuteFrames = 1200;  // 60 %; even full auto stays well below
  static constexpr uint16_t kLoudClearFrames = 200;  // 10 %
  static constexpr uint16_t kWeakFloor = 40;       // a weak strike is at least this,
  static constexpr uint8_t kWeakNoiseFactor = 8;   // this many times the noise,
  static constexpr uint8_t kWeakThresholdDiv = 4;  // and a quarter of the threshold
  static constexpr uint32_t kWeakQuietUs = 20000;  // quiet needed before the next one counts

  void configure(const ArbiterConfig& cfg) { cfg_ = cfg; }
  const ArbiterConfig& config() const { return cfg_; }

  // Tuning mode triggers just above the noise floor so weak hits are visible.
  void setTuning(bool on) { tuning_ = on; }
  bool tuning() const { return tuning_; }

  // Averages the next `samples` frames into a fresh baseline. Don't touch the target meanwhile.
  void startCalibration(uint16_t samples);
  bool calibrated() const { return calibrated_; }
  bool calibrating() const { return calRemaining_ > 0; }

  // Ignore input until this time (used right after the zone lights change).
  void guardUntil(uint32_t us) { guardUntilUs_ = us; }

  // Feed one frame (one sample per channel). Returns true when a hit is decided.
  bool process(const std::array<uint16_t, kZoneCount>& raw, uint32_t nowUs, Detection& out);

  uint16_t baseline(uint8_t ch) const { return static_cast<uint16_t>(baseline_[ch] + 0.5f); }
  uint16_t noise(uint8_t ch) const { return static_cast<uint16_t>(noise_[ch] + 0.5f); }
  uint16_t trigger(uint8_t ch) const;
  // Left out of hits as faulty (see kLoudWindow). Tuning mode still shows it.
  bool muted(uint8_t ch) const { return muted_[ch]; }

  // Strikes that were felt but stayed below the threshold: never hits, only counted so
  // a "shot but not scored" complaint can be told apart from a dead sensor.
  uint16_t weakCount(uint8_t ch) const { return weakCount_[ch]; }
  uint16_t weakPeak(uint8_t ch) const { return weakPeak_[ch]; }  // the latest one

 private:
  enum class Phase : uint8_t { Idle, Capture, Settle };

  static bool reached(uint32_t now, uint32_t t) { return static_cast<int32_t>(now - t) >= 0; }
  uint16_t weakLevel(uint8_t ch) const;
  void trackWeak(const std::array<uint16_t, kZoneCount>& delta, uint32_t nowUs);
  void holdWeak(uint32_t untilUs);
  void trackLoud(const std::array<uint16_t, kZoneCount>& delta);
  void adapt(const std::array<uint16_t, kZoneCount>& raw, const std::array<uint16_t, kZoneCount>& delta);

  ArbiterConfig cfg_;
  Phase phase_ = Phase::Idle;
  bool tuning_ = false;
  bool calibrated_ = false;
  uint16_t calRemaining_ = 0;
  uint16_t calTotal_ = 0;
  std::array<uint32_t, kZoneCount> calSum_{};
  std::array<float, kZoneCount> baseline_{};
  std::array<float, kZoneCount> noise_{};
  std::array<uint16_t, kZoneCount> peaks_{};
  uint32_t captureEndsUs_ = 0;
  uint32_t lockoutEndsUs_ = 0;
  uint32_t detectedAtUs_ = 0;
  uint32_t guardUntilUs_ = 0;
  uint8_t quietFrames_ = 0;
  std::array<uint32_t, kZoneCount> rebaseSum_{};
  uint16_t rebaseFrames_ = 0;
  std::array<uint16_t, kZoneCount> loudFrames_{};
  uint16_t windowFrames_ = 0;
  std::array<bool, kZoneCount> muted_{};

  // Weak strikes: bookkeeping only, never read by the hit decision above.
  std::array<uint16_t, kZoneCount> weakCount_{};
  std::array<uint16_t, kZoneCount> weakPeak_{};
  std::array<uint16_t, kZoneCount> weakPeaks_{};  // of the one being captured
  bool weakActive_ = false;
  bool weakHeld_ = false;
  uint32_t weakEndsUs_ = 0;
  uint32_t weakHoldUs_ = 0;
};

}  // namespace tr::sensing
