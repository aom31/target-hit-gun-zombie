#pragma once

// What a game costs: a price table of gun x play time, plus a fixed-price trial and a
// fixed price per player for an IPSC run (it has no play time).
// The hub owns the table (admin page) and prices every game itself, so a phone can
// never send its own price. No Arduino dependencies.

#include <array>
#include <cstdint>
#include <string>
#include <vector>

#include "game_types.h"

namespace tr::game {

enum class GunKind : uint8_t { Long = 0, Short = 1, Electric = 2 };
// What drives it: a battery (AEG), gas (GBB: refill between games) or a spring.
enum class GunPower : uint8_t { Battery = 0, Gas = 1, Spring = 2 };

constexpr uint8_t kMaxGuns = 12;
constexpr uint8_t kMaxDurations = 6;
constexpr uint32_t kMaxPrice = 100000;  // baht
constexpr size_t kMaxGunNameBytes = 48;  // UTF-8 (Thai is 3 bytes per character)
constexpr size_t kMaxGunNoteBytes = 90;
constexpr size_t kMaxPayeeBytes = 90;
constexpr uint16_t kMaxMagRounds = 500;  // a drum mag; 1 = single shot

struct Gun {
  std::string name;               // e.g. "AR GBB"
  GunKind kind = GunKind::Long;
  std::string note;               // e.g. "ต้องเปลี่ยนแม็ก" for gas blowback
  std::vector<uint32_t> prices;   // baht, one per PriceList::durationsS entry
  GunPower power = GunPower::Gas;
  uint16_t magRounds = 30;        // rounds one magazine holds (1..kMaxMagRounds)
};

// What a gun of this kind usually is, for guns saved before power and magazine size
// were asked: electric = AEG with a 120-round mag, long = gas rifle 30, short = gas pistol 20.
void fillGunDefaults(Gun& gun);

struct PriceList {
  bool enabled = false;  // on: show prices and need a staff PIN (payment received) to start
  std::vector<uint16_t> durationsS{30, 60, 90, 120};  // play times on offer, ascending
  std::vector<Gun> guns;
  uint16_t trialDurationS = 30;  // trial package: same price whatever the gun
  uint32_t trialPrice = 50;
  uint32_t ipscPrice = 100;  // IPSC test speed: per player per run, whatever the gun
  // Where customers pay: the phones draw a PromptPay QR for the exact amount.
  // Digits only: mobile (10), national/tax ID (13) or e-wallet (15). Empty = no QR.
  std::string promptpayId;
  std::string payeeName;  // shown under the QR so the customer sees who they pay
  bool acceptCash = true;  // customers may choose to pay staff in cash
  // A payment picture the admin uploaded (shop QR, bank account): a file on the hub,
  // not part of the settings. 0 = none, else changes with every upload (cache buster).
  // Kept by the hub at runtime; never read from a phone or a backup.
  uint32_t payImageVer = 0;

  // nullptr when valid, else why not (Thai, shown on the admin page).
  const char* validate() const;
  int durationIndex(uint16_t seconds) const;  // -1 if not on offer
};

// The three example guns from the customer brief; prices start at 0 for the admin to fill.
PriceList defaultPriceList();

enum class QuoteError : uint8_t { None, BadDuration, NoGun, BadGun };

struct QuoteRequest {
  uint16_t durationS = 0;  // ignored for a trial and IPSC
  bool trial = false;
  bool ipsc = false;  // IPSC run: PriceList::ipscPrice per player, no play time
  uint8_t players = 1;
  std::array<int, kMaxPlayers> gun{{-1, -1}};  // index into PriceList::guns, -1 = none
};

struct Quote {
  QuoteError error = QuoteError::None;
  uint16_t durationS = 0;  // what the game will actually run for (0 for IPSC)
  uint32_t total = 0;
  std::array<uint32_t, kMaxPlayers> price{};
};

// Each player pays for their own gun. With guns configured, every player must pick
// one (also in a trial, so the history shows what was used).
Quote quote(const PriceList& list, const QuoteRequest& req);

const char* toString(GunKind k);
bool parseGunKind(const char* s, GunKind& out);
// Rounds a player should load for a game: each target hit once (IPSC: twice), half as
// many again for rounds that miss, and kSpareRounds more. Staff prepare this before the start.
constexpr uint16_t kSpareRounds = 5;
uint16_t roundsFor(uint16_t targets, bool ipsc);
// Magazines that hold that many rounds (at least 1). magRounds 0 counts as 1.
uint16_t magsFor(uint16_t rounds, uint16_t magRounds);

// "battery" / "gas" / "spring".
const char* toString(GunPower p);
bool parseGunPower(const char* s, GunPower& out);
// "transfer" / "cash" ("" for Unknown).
const char* toString(PayMethod m);
bool parsePayMethod(const char* s, PayMethod& out);

}  // namespace tr::game
