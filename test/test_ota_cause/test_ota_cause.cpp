// Why a mannequin update failed (lib/diag/ota_cause.h).
#include <unity.h>

#include <cstring>

#include "ota_cause.h"

using namespace tr;
using namespace tr::diag;

void setUp() {}
void tearDown() {}

namespace {
void expect(OtaCause want, const OtaEvidence& e) { TEST_ASSERT_EQUAL_STRING(toString(want), toString(otaCause(e))); }
}  // namespace

void test_running_the_new_build_is_success_whatever_else_was_seen() {
  OtaEvidence e;
  e.newBuild = true;
  e.restarted = true;
  e.resetReason = 9;
  e.error = proto::OtaError::Http;
  expect(OtaCause::None, e);
  TEST_ASSERT_FALSE(canRetry(OtaCause::None));
}

void test_restart_in_the_middle_names_the_reset() {
  const struct { uint8_t reason; OtaCause want; } cases[] = {
      {1, OtaCause::PowerLoss}, {9, OtaCause::Brownout},  {14, OtaCause::Brownout}, {4, OtaCause::Crash},
      {15, OtaCause::Crash},    {5, OtaCause::Hang},      {6, OtaCause::Hang},      {7, OtaCause::Hang},
      {3, OtaCause::Restarted}, {0, OtaCause::Restarted},
  };
  for (const auto& c : cases) {
    OtaEvidence e;
    e.restarted = true;
    e.online = true;
    e.resetReason = c.reason;
    expect(c.want, e);
    TEST_ASSERT_TRUE(canRetry(c.want));
  }
}

void test_old_build_after_installing_is_a_rollback() {
  OtaEvidence e;
  e.installed = true;
  expect(OtaCause::NotBack, e);
  TEST_ASSERT_FALSE(canRetry(OtaCause::NotBack));
  e.restarted = true;
  e.resetReason = 4;
  expect(OtaCause::RolledBack, e);
}

void test_node_errors() {
  OtaEvidence e;
  e.online = true;
  e.error = proto::OtaError::Http;
  expect(OtaCause::Download, e);
  e.error = proto::OtaError::Write;
  expect(OtaCause::FlashWrite, e);
  e.error = proto::OtaError::Checksum;
  expect(OtaCause::Checksum, e);
  e.error = proto::OtaError::NoSpace;
  expect(OtaCause::NoSpace, e);
  TEST_ASSERT_FALSE(canRetry(OtaCause::NoSpace));
}

void test_join_failure_tells_a_full_wifi_from_a_weak_one() {
  OtaEvidence e;
  e.error = proto::OtaError::Join;
  e.apMax = 8;
  e.apClients = 7;
  expect(OtaCause::JoinFailed, e);
  e.apClients = 8;
  expect(OtaCause::ApFull, e);
}

void test_silence() {
  OtaEvidence e;
  expect(OtaCause::NoReply, e);
  e.online = true;
  expect(OtaCause::Stalled, e);
  e.timedOut = true;
  expect(OtaCause::TooSlow, e);
}

void test_every_cause_has_its_own_key_and_text() {
  constexpr uint8_t kLast = static_cast<uint8_t>(OtaCause::TooSlow);
  for (uint8_t i = 0; i <= kLast; ++i) {
    for (uint8_t j = 0; j < i; ++j) {
      TEST_ASSERT_TRUE(std::strcmp(toString(static_cast<OtaCause>(i)), toString(static_cast<OtaCause>(j))) != 0);
      TEST_ASSERT_TRUE(std::strcmp(describe(static_cast<OtaCause>(i)), describe(static_cast<OtaCause>(j))) != 0);
    }
  }
}

int main() {
  UNITY_BEGIN();
  RUN_TEST(test_running_the_new_build_is_success_whatever_else_was_seen);
  RUN_TEST(test_restart_in_the_middle_names_the_reset);
  RUN_TEST(test_old_build_after_installing_is_a_rollback);
  RUN_TEST(test_node_errors);
  RUN_TEST(test_join_failure_tells_a_full_wifi_from_a_weak_one);
  RUN_TEST(test_silence);
  RUN_TEST(test_every_cause_has_its_own_key_and_text);
  return UNITY_END();
}
