// Why a mannequin lost the hub: the incident log and its likely cause.
#include <unity.h>

#include "../../src/hub/link_log.cpp"      // hub source, no Arduino dependency
#include "../../src/hub/node_registry.cpp"

using namespace tr;
using namespace tr::hub;

namespace {

constexpr uint8_t kBrownout = 9;
constexpr uint8_t kPanic = 4;
constexpr uint8_t kPowerOn = 1;
constexpr uint8_t kSoftware = 3;

// A node last heard at `lastSeenMs` with this signal (smoothed and worst of the minute).
NodeStatus seen(uint32_t lastSeenMs, int8_t rssi, int8_t rssiMin) {
  NodeStatus n;
  n.online = true;
  n.everSeen = true;
  n.lastSeenMs = lastSeenMs;
  n.rssi = rssi;
  n.rssiMin = rssiMin;
  return n;
}

DropCause lastCause(const LinkLog& log) { return LinkLog::cause(log.at(log.size() - 1)); }

}  // namespace

void setUp() {}
void tearDown() {}

void test_still_offline_is_ongoing() {
  LinkLog log;
  log.onDrop(1, seen(10000, -60, -65), 14000, false, 6, 0);
  TEST_ASSERT_EQUAL(1, log.size());
  TEST_ASSERT_EQUAL(static_cast<int>(DropCause::Ongoing), static_cast<int>(lastCause(log)));
}

void test_weak_signal_before_the_drop() {
  LinkLog log;
  log.onDrop(1, seen(10000, -72, -86), 14000, true, 6, 0);
  log.onBeat(1, 20000, 600, -70);  // up 600 s: it never restarted
  const LinkEntry& e = log.at(0);
  TEST_ASSERT_FALSE(e.rebooted);
  TEST_ASSERT_TRUE(e.game);
  TEST_ASSERT_EQUAL_UINT32(20000, e.backMs);
  TEST_ASSERT_EQUAL(static_cast<int>(DropCause::WeakSignal), static_cast<int>(lastCause(log)));
}

void test_weak_downlink_counts_too() {
  LinkLog log;
  log.onBeat(2, 1000, 100, -84);  // the node reports it hears the hub at -84
  log.onDrop(2, seen(10000, -60, -64), 14000, false, 6, 0);
  log.onBeat(2, 20000, 120, -60);
  TEST_ASSERT_EQUAL(static_cast<int>(DropCause::WeakSignal), static_cast<int>(lastCause(log)));
}

void test_good_signal_crowded_channel_vs_quiet() {
  LinkLog log;
  log.onDrop(1, seen(10000, -55, -60), 14000, false, 7, 5);
  log.onBeat(1, 16000, 600, -55);
  TEST_ASSERT_EQUAL(static_cast<int>(DropCause::Crowded), static_cast<int>(lastCause(log)));
  log.onDrop(1, seen(30000, -55, -60), 34000, false, 11, 1);
  log.onBeat(1, 36000, 630, -55);
  TEST_ASSERT_EQUAL(static_cast<int>(DropCause::Brief), static_cast<int>(lastCause(log)));
}

void test_restart_seen_from_uptime_then_reason_from_hello() {
  LinkLog log;
  log.onDrop(1, seen(100000, -55, -60), 104000, true, 6, 0);
  log.onBeat(1, 110000, 3, -55);  // up 3 s after 10 s of silence: it restarted
  TEST_ASSERT_TRUE(log.at(0).rebooted);
  log.onHello(1, kBrownout, 110200, true, true);  // the Hello comes just after
  TEST_ASSERT_EQUAL(1, log.size());
  TEST_ASSERT_EQUAL(static_cast<int>(DropCause::Brownout), static_cast<int>(lastCause(log)));
}

void test_hello_before_first_heartbeat() {
  LinkLog log;
  log.onDrop(2, seen(100000, -55, -60), 104000, false, 6, 0);
  log.onHello(2, kPanic, 108000, false, true);
  log.onBeat(2, 108100, 1, -55);  // does not open or change anything
  TEST_ASSERT_EQUAL(1, log.size());
  TEST_ASSERT_EQUAL_UINT32(108000, log.at(0).backMs);
  TEST_ASSERT_EQUAL(static_cast<int>(DropCause::Crash), static_cast<int>(lastCause(log)));
}

void test_restart_faster_than_the_timeout_is_logged() {
  LinkLog log;
  log.onHello(1, kPowerOn, 50000, true, true);
  TEST_ASSERT_EQUAL(1, log.size());
  TEST_ASSERT_TRUE(log.at(0).rebooted);
  TEST_ASSERT_EQUAL(static_cast<int>(DropCause::PowerOff), static_cast<int>(lastCause(log)));
  log.onHello(1, kSoftware, 90000, true, true);
  TEST_ASSERT_EQUAL(static_cast<int>(DropCause::Restarted), static_cast<int>(lastCause(log)));
}

void test_first_contact_is_not_an_incident() {
  LinkLog log;
  log.onHello(1, kPowerOn, 2000, false, false);
  TEST_ASSERT_EQUAL(0, log.size());
}

void test_hub_channel_move_explains_drops_either_order() {
  LinkLog log;
  // Channel moves first, the node goes silent right after.
  log.onHubEvent(HubEventKind::Channel, 20000, 7, 11);
  log.onDrop(1, seen(21000, -55, -60), 25000, false, 11, 0);
  log.onBeat(1, 30000, 900, -55);
  TEST_ASSERT_EQUAL(static_cast<int>(DropCause::HubRadio), static_cast<int>(lastCause(log)));
  // Node silent first, the hub notices it lost the router a few seconds later.
  log.onDrop(2, seen(100000, -55, -60), 104000, false, 11, 0);
  log.onHubEvent(HubEventKind::RouterLost, 106000, 200);
  log.onBeat(2, 110000, 900, -55);
  TEST_ASSERT_TRUE(log.at(log.size() - 2).hubRadio);
  // Long after: unrelated.
  log.onDrop(2, seen(300000, -55, -60), 304000, false, 11, 0);
  log.onBeat(2, 306000, 1100, -55);
  TEST_ASSERT_EQUAL(static_cast<int>(DropCause::Brief), static_cast<int>(lastCause(log)));
}

void test_hub_boot_is_not_a_radio_event() {
  LinkLog log;
  log.onHubEvent(HubEventKind::Boot, 100, 1);
  log.onDrop(1, seen(5000, -55, -60), 9000, false, 6, 0);
  log.onBeat(1, 10000, 600, -55);
  TEST_ASSERT_EQUAL(static_cast<int>(DropCause::Brief), static_cast<int>(lastCause(log)));
}

void test_keeps_the_newest() {
  LinkLog log;
  for (uint32_t i = 0; i < LinkLog::kKeep + 5; ++i) log.onHubEvent(HubEventKind::Channel, i * 100000, 1, 6);
  TEST_ASSERT_EQUAL(LinkLog::kKeep, log.size());
  TEST_ASSERT_EQUAL_UINT32(5 * 100000, log.at(0).atMs);
  TEST_ASSERT_EQUAL_UINT32((LinkLog::kKeep + 4) * 100000, log.at(log.size() - 1).atMs);
}

int main() {
  UNITY_BEGIN();
  RUN_TEST(test_still_offline_is_ongoing);
  RUN_TEST(test_weak_signal_before_the_drop);
  RUN_TEST(test_weak_downlink_counts_too);
  RUN_TEST(test_good_signal_crowded_channel_vs_quiet);
  RUN_TEST(test_restart_seen_from_uptime_then_reason_from_hello);
  RUN_TEST(test_hello_before_first_heartbeat);
  RUN_TEST(test_restart_faster_than_the_timeout_is_logged);
  RUN_TEST(test_first_contact_is_not_an_incident);
  RUN_TEST(test_hub_channel_move_explains_drops_either_order);
  RUN_TEST(test_hub_boot_is_not_a_radio_event);
  RUN_TEST(test_keeps_the_newest);
  return UNITY_END();
}
