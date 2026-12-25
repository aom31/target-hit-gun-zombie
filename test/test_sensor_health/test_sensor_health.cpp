// Which piezo is in trouble, judged from ordinary shots (lib/diag/sensor_health.h).
#include <unity.h>

#include "sensor_health.h"

using namespace tr;
using namespace tr::diag;

namespace {

SensorHealth* h;
uint32_t now;
Beat base;

using Peaks = std::array<uint16_t, kZoneCount>;

void beat(int n = 1) {
  while (n-- > 0) {
    now += 500;
    h->onBeat(1, base, now);
  }
}

// A real strike: every other channel feels a tenth of it, except `dead`.
void shoot(uint8_t zone, int dead = -1, ShotSource src = ShotSource::Game, uint32_t gapMs = 1500) {
  Peaks p;
  p.fill(120);
  p[zone] = 1200;
  if (dead >= 0) p[dead] = 1;
  now += gapMs;
  h->onShot(1, zone, p, src, now);
}

ZoneState state(uint8_t z) { return h->zone(1, z).state; }

}  // namespace

void setUp() {
  h = new SensorHealth();
  now = 1000;
  base = Beat{};
  base.noise.fill(3);
  base.threshold.fill(300);
  base.hasWeak = true;
  beat(2);
}
void tearDown() { delete h; }

void test_nothing_is_known_before_shots() {
  beat(100);
  for (uint8_t z = 0; z < kZoneCount; ++z) TEST_ASSERT_TRUE(state(z) == ZoneState::Unknown);
}

void test_healthy_mannequin_raises_nothing() {
  for (int i = 0; i < 300; ++i) {
    shoot(static_cast<uint8_t>(i % kZoneCount));
    if (i % 4 == 0) h->onMiss(1, static_cast<uint8_t>((i / 4) % kZoneCount));
    beat();
    for (uint8_t z = 0; z < kZoneCount; ++z) TEST_ASSERT_FALSE(isBad(state(z)));
  }
  for (uint8_t z = 0; z < kZoneCount; ++z) TEST_ASSERT_TRUE(state(z) == ZoneState::Ok);
}

void test_resting_at_zero_is_not_a_fault() {
  base.baseline.fill(0);
  base.noise.fill(0);
  beat(200);
  TEST_ASSERT_FALSE(isBad(state(0)));
}

void test_channel_that_feels_nothing_is_silent() {
  for (int i = 0; i < 29; ++i) shoot(i % 2, 4);
  TEST_ASSERT_FALSE(isBad(state(4)));
  shoot(0, 4);
  TEST_ASSERT_TRUE(state(4) == ZoneState::Silent);
  TEST_ASSERT_FALSE(h->zone(1, 4).sure);
  for (int i = 0; i < 8; ++i) h->onMiss(1, 4);
  beat();
  TEST_ASSERT_TRUE(h->zone(1, 4).sure);
  TEST_ASSERT_FALSE(isBad(state(2)));  // not hit either, but it feels the others
  shoot(4);  // repaired
  TEST_ASSERT_FALSE(isBad(state(4)));
}

void test_misses_count_only_while_others_are_hit() {
  for (int i = 0; i < 20; ++i) h->onMiss(1, 3);
  beat();
  TEST_ASSERT_FALSE(isBad(state(3)));  // nobody is hitting anything
  for (int i = 0; i < 8; ++i) shoot(0);
  TEST_ASSERT_TRUE(state(3) == ZoneState::Silent);
  TEST_ASSERT_FALSE(h->zone(1, 3).sure);
}

void test_strikes_below_threshold_are_weak() {
  base.weakCount[2] = 5;
  beat();
  TEST_ASSERT_TRUE(state(2) == ZoneState::Weak);
  for (int i = 0; i < 60; ++i) shoot(2);  // threshold lowered: hits outnumber them again
  TEST_ASSERT_TRUE(state(2) == ZoneState::Ok);
}

void test_weak_counts_from_before_the_hub_started_are_ignored() {
  delete h;
  h = new SensorHealth();
  base.weakCount[2] = 500;
  beat(3);
  TEST_ASSERT_FALSE(isBad(state(2)));
  base.weakCount[2] = 2;  // the node restarted and counted two
  beat();
  TEST_ASSERT_EQUAL_UINT16(2, h->zone(1, 2).weak);
}

void test_hits_without_a_game_are_noise() {
  for (int i = 0; i < 4; ++i) shoot(1, -1, ShotSource::Idle, 9000);
  TEST_ASSERT_FALSE(isBad(state(1)));
  shoot(1, -1, ShotSource::Idle, 9000);
  TEST_ASSERT_TRUE(state(1) == ZoneState::Noisy);
  now += HealthLimits::kHoldMs + 1000;
  beat();
  TEST_ASSERT_FALSE(isBad(state(1)));
}

void test_loud_channel_is_noisy() {
  base.noise[3] = 90;
  beat(19);
  TEST_ASSERT_FALSE(isBad(state(3)));
  beat();
  TEST_ASSERT_TRUE(state(3) == ZoneState::Noisy);
  TEST_ASSERT_TRUE(h->zone(1, 3).sure);
}

void test_non_stop_triggering_is_stuck() {
  for (int i = 0; i < 20; ++i) shoot(0, -1, ShotSource::Idle, 310);
  TEST_ASSERT_TRUE(state(0) == ZoneState::Stuck);
  h->reset(1);
  beat();
  TEST_ASSERT_FALSE(isBad(state(0)));
}

void test_fast_fire_in_a_game_is_not_stuck() {
  for (int i = 0; i < 60; ++i) shoot(0, -1, ShotSource::Game, 80);
  TEST_ASSERT_TRUE(state(0) == ZoneState::Ok);
}

void test_baseline_at_the_top_is_stuck() {
  base.baseline[4] = 4000;
  beat(20);
  TEST_ASSERT_TRUE(state(4) == ZoneState::Stuck);
}

void test_zone_switched_off_is_off() {
  base.enabled = 0b01111;
  base.noise[4] = 900;
  beat(50);
  TEST_ASSERT_TRUE(state(4) == ZoneState::Off);
}

void test_weak_tuning_taps_prove_nothing() {
  Peaks p;
  p.fill(0);
  p[0] = 100;
  for (int i = 0; i < 50; ++i) h->onShot(1, 0, p, ShotSource::Tuning, now += 1000);
  beat();
  TEST_ASSERT_TRUE(state(1) == ZoneState::Unknown);
}

int main(int, char**) {
  UNITY_BEGIN();
  RUN_TEST(test_nothing_is_known_before_shots);
  RUN_TEST(test_healthy_mannequin_raises_nothing);
  RUN_TEST(test_resting_at_zero_is_not_a_fault);
  RUN_TEST(test_channel_that_feels_nothing_is_silent);
  RUN_TEST(test_misses_count_only_while_others_are_hit);
  RUN_TEST(test_strikes_below_threshold_are_weak);
  RUN_TEST(test_weak_counts_from_before_the_hub_started_are_ignored);
  RUN_TEST(test_hits_without_a_game_are_noise);
  RUN_TEST(test_loud_channel_is_noisy);
  RUN_TEST(test_non_stop_triggering_is_stuck);
  RUN_TEST(test_fast_fire_in_a_game_is_not_stuck);
  RUN_TEST(test_baseline_at_the_top_is_stuck);
  RUN_TEST(test_zone_switched_off_is_off);
  RUN_TEST(test_weak_tuning_taps_prove_nothing);
  return UNITY_END();
}
