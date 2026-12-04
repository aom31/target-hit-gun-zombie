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

int main() {
  UNITY_BEGIN();
  RUN_TEST(test_old_hello_without_build_is_build_zero);
  RUN_TEST(test_new_hello_carries_build);
  RUN_TEST(test_truncated_hello_is_rejected);
  RUN_TEST(test_ota_messages_fit_a_frame_and_need_ack);
  return UNITY_END();
}
