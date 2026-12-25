#include <unity.h>

#include <cstring>

#include "protocol.h"

using namespace tr;
using namespace tr::proto;

void setUp() {}
void tearDown() {}

// A Hello from firmware older than OTA has no build field: the hub must still
// accept it (as build 0), or a mannequin not yet updated would never come online.
void test_old_hello_without_build_is_build_zero() {
  HelloMsg sent = {};
  fillHeader(sent.h, MsgType::Hello, 2, 7);
  sent.fwMajor = 1;
  sent.zoneCount = kZoneCount;
  sent.build = 0xDEADBEEF;  // not on the wire below
  HelloMsg got;
  TEST_ASSERT_TRUE(decodeHello(reinterpret_cast<const uint8_t*>(&sent), sizeof(HelloMsg) - sizeof(uint32_t), got));
  TEST_ASSERT_EQUAL_UINT32(0, got.build);
  TEST_ASSERT_EQUAL_UINT8(1, got.fwMajor);
  TEST_ASSERT_EQUAL_UINT8(kZoneCount, got.zoneCount);
}

void test_new_hello_carries_build() {
  HelloMsg sent = {};
  fillHeader(sent.h, MsgType::Hello, 1, 1);
  sent.build = 123;
  HelloMsg got;
  TEST_ASSERT_TRUE(decodeHello(reinterpret_cast<const uint8_t*>(&sent), sizeof(sent), got));
  TEST_ASSERT_EQUAL_UINT32(123, got.build);
}

void test_truncated_hello_is_rejected() {
  uint8_t raw[sizeof(HelloMsg)] = {};
  HelloMsg got;
  TEST_ASSERT_FALSE(decodeHello(raw, sizeof(HelloMsg) - sizeof(uint32_t) - 1, got));
}

void test_ota_messages_fit_a_frame_and_need_ack() {
  TEST_ASSERT_TRUE(sizeof(OtaMsg) <= kMaxFrame);
  TEST_ASSERT_TRUE(requiresAck(MsgType::Ota));
  TEST_ASSERT_FALSE(requiresAck(MsgType::OtaStatus));
}

// A mannequin not updated yet sends a heartbeat without the weak-strike fields.
void test_old_and_new_heartbeats_are_accepted() {
  HeartbeatMsg sent = {};
  fillHeader(sent.h, MsgType::Heartbeat, 1, 3);
  sent.hitCount = 42;
  sent.weakCount[4] = 7;
  const uint8_t* raw = reinterpret_cast<const uint8_t*>(&sent);
  constexpr size_t kOld = sizeof(HeartbeatMsg) - 2 * kZoneCount * sizeof(uint16_t);
  HeartbeatMsg got;
  TEST_ASSERT_TRUE(decodeHeartbeat(raw, kOld, got));
  TEST_ASSERT_EQUAL_UINT32(42, got.hitCount);
  TEST_ASSERT_EQUAL_UINT16(0, got.weakCount[4]);
  TEST_ASSERT_TRUE(decodeHeartbeat(raw, sizeof(sent), got));
  TEST_ASSERT_EQUAL_UINT16(7, got.weakCount[4]);
  TEST_ASSERT_FALSE(decodeHeartbeat(raw, kOld - 1, got));
}

void test_old_and_new_ota_reports_are_accepted() {
  OtaStatusMsg sent = {};
  fillHeader(sent.h, MsgType::OtaStatus, 1, 3);
  sent.state = OtaState::Failed;
  sent.error = OtaError::Http;
  sent.detail = -11;
  const uint8_t* raw = reinterpret_cast<const uint8_t*>(&sent);
  constexpr size_t kOld = sizeof(OtaStatusMsg) - sizeof(int16_t);
  OtaStatusMsg got;
  TEST_ASSERT_TRUE(decodeOtaStatus(raw, kOld, got));
  TEST_ASSERT_TRUE(got.error == OtaError::Http);
  TEST_ASSERT_EQUAL_INT16(0, got.detail);
  TEST_ASSERT_TRUE(decodeOtaStatus(raw, sizeof(sent), got));
  TEST_ASSERT_EQUAL_INT16(-11, got.detail);
  TEST_ASSERT_FALSE(decodeOtaStatus(raw, kOld - 1, got));
  // A hub from before `detail` reads the start of the longer report as it always did.
  TEST_ASSERT_EQUAL_UINT32(sizeof(Header) + 3, kOld);
}

int main() {
  UNITY_BEGIN();
  RUN_TEST(test_old_hello_without_build_is_build_zero);
  RUN_TEST(test_new_hello_carries_build);
  RUN_TEST(test_truncated_hello_is_rejected);
  RUN_TEST(test_ota_messages_fit_a_frame_and_need_ack);
  RUN_TEST(test_old_and_new_heartbeats_are_accepted);
  RUN_TEST(test_old_and_new_ota_reports_are_accepted);
  return UNITY_END();
}
