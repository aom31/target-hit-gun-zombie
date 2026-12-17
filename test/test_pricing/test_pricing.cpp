#include <unity.h>

#include "pricing.h"

using namespace tr::game;

namespace {

PriceList menu() {
  PriceList list;
  list.enabled = true;
  list.durationsS = {30, 60, 90};
  list.trialDurationS = 20;
  list.trialPrice = 50;
  list.ipscPrice = 70;
  list.guns = {
      {"AR GBB", GunKind::Long, "ต้องเปลี่ยนแม็ก", {100, 150, 200}},
      {"AR AEG", GunKind::Electric, "", {80, 120, 160}},
  };
  return list;
}

}  // namespace

void setUp() {}
void tearDown() {}

void test_price_comes_from_the_gun_and_time_cell() {
  QuoteRequest r;
  r.durationS = 60;
  r.gun[0] = 1;
  const Quote q = quote(menu(), r);
  TEST_ASSERT_EQUAL(static_cast<int>(QuoteError::None), static_cast<int>(q.error));
  TEST_ASSERT_EQUAL_UINT16(60, q.durationS);
  TEST_ASSERT_EQUAL_UINT32(120, q.total);
}

void test_duel_adds_each_players_gun() {
  QuoteRequest r;
  r.durationS = 90;
  r.players = 2;
  r.gun = {0, 1};
  const Quote q = quote(menu(), r);
  TEST_ASSERT_EQUAL_UINT32(200, q.price[0]);
  TEST_ASSERT_EQUAL_UINT32(160, q.price[1]);
  TEST_ASSERT_EQUAL_UINT32(360, q.total);
}

void test_trial_is_one_price_and_its_own_time() {
  QuoteRequest r;
  r.trial = true;
  r.durationS = 90;  // ignored
  r.gun[0] = 0;
  const Quote q = quote(menu(), r);
  TEST_ASSERT_EQUAL_UINT16(20, q.durationS);
  TEST_ASSERT_EQUAL_UINT32(50, q.total);
}

void test_ipsc_is_a_fixed_price_per_player_with_no_time() {
  QuoteRequest r;
  r.ipsc = true;
  r.durationS = 45;  // ignored: not on the menu, IPSC has no play time
  r.gun[0] = 1;
  Quote q = quote(menu(), r);
  TEST_ASSERT_EQUAL(static_cast<int>(QuoteError::None), static_cast<int>(q.error));
  TEST_ASSERT_EQUAL_UINT16(0, q.durationS);
  TEST_ASSERT_EQUAL_UINT32(70, q.price[0]);
  TEST_ASSERT_EQUAL_UINT32(70, q.total);
  r.gun[0] = -1;  // the gun is still needed, so the history shows what was used
  q = quote(menu(), r);
  TEST_ASSERT_EQUAL(static_cast<int>(QuoteError::NoGun), static_cast<int>(q.error));
}

void test_rejects_unknown_time_and_missing_gun() {
  QuoteRequest r;
  r.durationS = 45;
  r.gun[0] = 0;
  TEST_ASSERT_EQUAL(static_cast<int>(QuoteError::BadDuration), static_cast<int>(quote(menu(), r).error));

  r.durationS = 30;
  r.gun[0] = -1;
  TEST_ASSERT_EQUAL(static_cast<int>(QuoteError::NoGun), static_cast<int>(quote(menu(), r).error));

  r.gun[0] = 7;
  TEST_ASSERT_EQUAL(static_cast<int>(QuoteError::BadGun), static_cast<int>(quote(menu(), r).error));
}

void test_no_guns_configured_is_free_and_needs_no_gun() {
  PriceList list;  // pricing off, no guns
  QuoteRequest r;
  r.durationS = 60;
  const Quote q = quote(list, r);
  TEST_ASSERT_EQUAL(static_cast<int>(QuoteError::None), static_cast<int>(q.error));
  TEST_ASSERT_EQUAL_UINT32(0, q.total);
}

void test_validation() {
  TEST_ASSERT_NULL(menu().validate());
  TEST_ASSERT_NULL(defaultPriceList().validate());

  PriceList p = menu();
  p.durationsS = {60, 30, 90};
  TEST_ASSERT_NOT_NULL(p.validate());  // not ascending

  p = menu();
  p.guns[0].prices = {100, 150};
  TEST_ASSERT_NOT_NULL(p.validate());  // a price missing

  p = menu();
  p.guns.clear();
  TEST_ASSERT_NOT_NULL(p.validate());  // pricing on but nothing to sell

  p = menu();
  p.guns[1].name = "";
  TEST_ASSERT_NOT_NULL(p.validate());

  p = menu();
  p.promptpayId = "0812345678";
  TEST_ASSERT_NULL(p.validate());
  p.promptpayId = "1234567890123";
  TEST_ASSERT_NULL(p.validate());
  p.promptpayId = "081-234-5678";
  TEST_ASSERT_NOT_NULL(p.validate());  // digits only
  p.promptpayId = "08123";
  TEST_ASSERT_NOT_NULL(p.validate());
}

// Each gun says what drives it and how many rounds a magazine holds.
void test_gun_power_and_magazine() {
  PriceList p = menu();
  p.guns[0].magRounds = 0;
  TEST_ASSERT_NOT_NULL(p.validate());
  p.guns[0].magRounds = kMaxMagRounds + 1;
  TEST_ASSERT_NOT_NULL(p.validate());
  p.guns[0].magRounds = 1;
  TEST_ASSERT_NULL(p.validate());

  // Guns saved before these were asked get what their kind usually is.
  Gun aeg{"AEG", GunKind::Electric, "", {}};
  fillGunDefaults(aeg);
  TEST_ASSERT_EQUAL(static_cast<int>(GunPower::Battery), static_cast<int>(aeg.power));
  TEST_ASSERT_EQUAL_UINT16(120, aeg.magRounds);
  Gun pistol{"Glock", GunKind::Short, "", {}};
  fillGunDefaults(pistol);
  TEST_ASSERT_EQUAL(static_cast<int>(GunPower::Gas), static_cast<int>(pistol.power));
  TEST_ASSERT_EQUAL_UINT16(20, pistol.magRounds);
  for (const Gun& g : defaultPriceList().guns) TEST_ASSERT_TRUE(g.magRounds >= 1);

  GunPower power = GunPower::Battery;
  for (GunPower x : {GunPower::Battery, GunPower::Gas, GunPower::Spring}) {
    TEST_ASSERT_TRUE(parseGunPower(toString(x), power));
    TEST_ASSERT_EQUAL(static_cast<int>(x), static_cast<int>(power));
  }
  TEST_ASSERT_FALSE(parseGunPower("nitro", power));
  TEST_ASSERT_FALSE(parseGunPower(nullptr, power));
}

// How much to load: 1.5 rounds a target (IPSC: two hits each) and 5 spare.
void test_rounds_and_magazines_to_prepare() {
  TEST_ASSERT_EQUAL_UINT16(41, roundsFor(24, false));  // hard 60 s
  TEST_ASSERT_EQUAL_UINT16(20, roundsFor(10, false));  // normal 30 s
  TEST_ASSERT_EQUAL_UINT16(35, roundsFor(10, true));   // IPSC, 10 targets x 2 hits
  TEST_ASSERT_EQUAL_UINT16(5, roundsFor(0, false));
  TEST_ASSERT_EQUAL_UINT16(0xFFFF, roundsFor(0xFFFF, true));

  TEST_ASSERT_EQUAL_UINT16(3, magsFor(41, 20));  // pistol: 20 + 20 + 1
  TEST_ASSERT_EQUAL_UINT16(2, magsFor(41, 30));
  TEST_ASSERT_EQUAL_UINT16(1, magsFor(41, 120));  // AEG mid-cap
  TEST_ASSERT_EQUAL_UINT16(1, magsFor(40, 40));
  TEST_ASSERT_EQUAL_UINT16(1, magsFor(0, 30));
  TEST_ASSERT_EQUAL_UINT16(41, magsFor(41, 0));
}

void test_pay_method_round_trips() {
  PayMethod m = PayMethod::Unknown;
  TEST_ASSERT_TRUE(parsePayMethod("cash", m));
  TEST_ASSERT_EQUAL(static_cast<int>(PayMethod::Cash), static_cast<int>(m));
  TEST_ASSERT_EQUAL_STRING("cash", toString(m));
  TEST_ASSERT_TRUE(parsePayMethod("transfer", m));
  TEST_ASSERT_EQUAL_STRING("transfer", toString(m));
  TEST_ASSERT_FALSE(parsePayMethod("card", m));
  TEST_ASSERT_FALSE(parsePayMethod(nullptr, m));
  TEST_ASSERT_EQUAL(static_cast<int>(PayMethod::Transfer), static_cast<int>(m));  // unchanged on failure
  TEST_ASSERT_EQUAL_STRING("", toString(PayMethod::Unknown));
}

int main(int, char**) {
  UNITY_BEGIN();
  RUN_TEST(test_price_comes_from_the_gun_and_time_cell);
  RUN_TEST(test_duel_adds_each_players_gun);
  RUN_TEST(test_trial_is_one_price_and_its_own_time);
  RUN_TEST(test_ipsc_is_a_fixed_price_per_player_with_no_time);
  RUN_TEST(test_rejects_unknown_time_and_missing_gun);
  RUN_TEST(test_no_guns_configured_is_free_and_needs_no_gun);
  RUN_TEST(test_validation);
  RUN_TEST(test_gun_power_and_magazine);
  RUN_TEST(test_rounds_and_magazines_to_prepare);
  RUN_TEST(test_pay_method_round_trips);
  return UNITY_END();
}
