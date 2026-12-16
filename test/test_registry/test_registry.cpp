// Mannequin liveness and signal on the hub: smoothing, drop timeout, link stats.
#include <unity.h>

#include "../../src/hub/node_registry.cpp"  // hub source, no Arduino dependency

using namespace tr;
using namespace tr::hub;

namespace {

proto::HeartbeatMsg beat() { return proto::HeartbeatMsg{}; }

}  // namespace

void setUp() {}
void tearDown() {}

void test_rssi_is_smoothed_not_jumping() {
  NodeRegistry r;
  r.onHeartbeat(1, beat(), -55, 0);
  TEST_ASSERT_EQUAL_INT8(-55, r.node(1).rssi);  // the first reading is taken as is
  // One bad frame moves the shown value a little, not 15 dB.
  r.onHeartbeat(1, beat(), -70, 500);
  TEST_ASSERT_INT_WITHIN(3, -57, r.node(1).rssi);
  TEST_ASSERT_EQUAL_INT8(-70, r.node(1).rssiRaw);
  // A real, lasting change is followed within a few seconds.
  for (uint32_t t = 1000; t <= 10000; t += 500) r.onHeartbeat(1, beat(), -70, t);
  TEST_ASSERT_INT_WITHIN(2, -70, r.node(1).rssi);
}

void test_short_silence_does_not_drop() {
  NodeRegistry r;
  r.onHeartbeat(1, beat(), -50, 0);
  // 3.5 s without a frame: several heartbeats lost, still online.
  TEST_ASSERT_EQUAL_UINT8(0, r.refresh(3500));
  TEST_ASSERT_TRUE(r.node(1).online);
}

void test_long_silence_drops_and_counts() {
  NodeRegistry r;
  r.onHeartbeat(1, beat(), -50, 0);
  TEST_ASSERT_EQUAL_UINT8(1u << 1, r.refresh(proto::kLinkTimeoutMs + 1));
  TEST_ASSERT_FALSE(r.node(1).online);
  TEST_ASSERT_EQUAL_UINT16(1, r.node(1).drops);
  TEST_ASSERT_TRUE(NodeRegistry::recentGapMs(r.node(1)) > proto::kLinkTimeoutMs);
  // Back with any frame; the average starts afresh instead of dragging the old value.
  r.onHeartbeat(1, beat(), -40, 6000);
  TEST_ASSERT_TRUE(r.node(1).online);
  TEST_ASSERT_EQUAL_INT8(-40, r.node(1).rssi);
}

void test_any_frame_keeps_it_alive() {
  NodeRegistry r;
  r.onHeartbeat(1, beat(), -50, 0);
  r.touch(1, 3000);  // a hit or an ack, no heartbeat
  TEST_ASSERT_EQUAL_UINT8(0, r.refresh(6000));
  TEST_ASSERT_TRUE(r.node(1).online);
}

void test_gap_and_range_are_reported_for_the_last_minute() {
  NodeRegistry r;
  r.refresh(0);
  r.onHeartbeat(1, beat(), -50, 0);
  r.onHeartbeat(1, beat(), -62, 1800);  // a 1.8 s hole
  r.onHeartbeat(1, beat(), -45, 2300);
  TEST_ASSERT_EQUAL_UINT32(1800, NodeRegistry::recentGapMs(r.node(1)));
  TEST_ASSERT_EQUAL_INT8(-62, NodeRegistry::recentRssiMin(r.node(1)));
  TEST_ASSERT_EQUAL_INT8(-45, NodeRegistry::recentRssiMax(r.node(1)));
  // Still shown a minute later (previous window)...
  for (uint32_t t = 2800; t <= 60000; t += 500) r.onHeartbeat(1, beat(), -50, t);
  r.refresh(60000);
  TEST_ASSERT_EQUAL_UINT32(1800, NodeRegistry::recentGapMs(r.node(1)));
  // ...and gone after two quiet minutes.
  for (uint32_t t = 60300; t <= 121000; t += 500) r.onHeartbeat(1, beat(), -50, t);
  r.refresh(121000);
  TEST_ASSERT_EQUAL_UINT32(500, NodeRegistry::recentGapMs(r.node(1)));
}

int main(int, char**) {
  UNITY_BEGIN();
  RUN_TEST(test_rssi_is_smoothed_not_jumping);
  RUN_TEST(test_short_silence_does_not_drop);
  RUN_TEST(test_long_silence_drops_and_counts);
  RUN_TEST(test_any_frame_keeps_it_alive);
  RUN_TEST(test_gap_and_range_are_reported_for_the_last_minute);
  return UNITY_END();
}
