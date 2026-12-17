#pragma once

// Plain data types for the game engine. No Arduino dependencies.

#include <array>
#include <cstdint>
#include <string>

#include "led_types.h"
#include "system_config.h"

namespace tr::game {

enum class GameState : uint8_t { Idle, Countdown, Running, Paused, Finished };
// Ipsc: "IPSC test speed": at the start signal every zone in play lights at once, each
// needs two hits (a double tap) to go out, and the game ends when the last one does.
// The result is the time of every shot, so the shooter can see total time and the
// splits. Sold (a fixed price per player), saved and ranked (fastest time) like the others.
enum class GameMode : uint8_t { Solo = 1, Duel = 2, Ipsc = 3 };
enum class Difficulty : uint8_t { Easy = 0, Normal = 1, Hard = 2 };
enum class LanePhase : uint8_t { Inactive, Gap, Active, FeedbackHit, FeedbackMiss };
// Tap: first hit of an IPSC double tap; the target stays lit for the second one
// (the second one is a Hit).
enum class EventKind : uint8_t { Hit, Miss, Wrong, Tap };
enum class EndReason : uint8_t { Finished, Stopped };

constexpr uint8_t kDifficultyCount = 3;
constexpr uint8_t kMaxPlayers = 2;
constexpr size_t kMaxNameBytes = 48;  // UTF-8 bytes (Thai is 3 bytes per character)
constexpr uint16_t kMinDurationS = 10;
constexpr uint16_t kMaxDurationS = 600;
// Players need at least a second between targets to re-aim; shorter gaps feel unfair.
constexpr uint32_t kMinGapMs = 1000;
constexpr uint16_t kMinTargetsPerMin = 6;
constexpr uint16_t kMaxTargetsPerMin = 40;
// IPSC: every zone of every mannequin takes two rounds, so a game has at most this many shots.
constexpr uint8_t kMaxIpscShots = kLaneCount * kZoneCount * 2;
// IPSC has no play time; a run nobody finishes is stopped after this long.
constexpr uint32_t kIpscMaxMs = 300000;
// IPSC counts down longer than the other modes: the range commands in
// web/sounds/ipsc-start.mp3 ("Shooter", "Are you ready", "Stand by", 1 s apart) start
// 5.24 s before its beep, which must all fit in the countdown.
constexpr uint32_t kIpscCountdownMs = 6000;

// A level sets a fixed pace, so the number of targets depends only on the level and
// the play time, never on how fast anyone shoots: that is what the customer pays for.
struct DifficultyTiming {
  uint32_t activeMs = 0;       // how long a target stays lit
  uint16_t targetsPerMin = 0;  // pace: one target every 60000 / targetsPerMin ms

  uint32_t slotMs() const { return targetsPerMin == 0 ? 0 : 60000u / targetsPerMin; }
  bool isValid() const {
    if (activeMs < 300 || activeMs > 20000) return false;
    if (targetsPerMin < kMinTargetsPerMin || targetsPerMin > kMaxTargetsPerMin) return false;
    // The target must go out at least kMinGapMs before the next one may light.
    return slotMs() >= activeMs + kMinGapMs;
  }
};

// At most this many targets are lit at once (per player in a duel).
constexpr uint8_t kMaxLitAtOnce = 2;
// Random hard: a turn lit up to this late is planned from when it was due (see lightRandom).
constexpr uint32_t kMaxCatchUpMs = 500;

// How the hard level lights (always): each turn lights one or two zones at the same
// moment, each stays lit for its own random time, and the next turn comes after a random
// dark spell (never shorter than kMinGapMs). The number of targets is still what the
// level's pace sells, so every game of a length has the same targets and boards stay
// fair: only when, where and for how long change, so the shooter can't read the rhythm.
struct RandomLights {
  uint32_t minMs = 500;       // one target alone: lit for a random time in [minMs, maxMs]
  uint32_t maxMs = 1500;
  uint32_t pairMinMs = 1500;  // two at once: each lit at least this long (same spread as one)
  uint8_t pairPct = 30;       // chance that a turn lights two targets

  uint32_t pairMaxMs() const { return pairMinMs + (maxMs - minMs); }
  // The most time a target can take, its dark spell included (a pair shares one dark
  // spell). The level's pace must leave this much per target.
  uint32_t perTargetMs() const {
    const uint32_t single = maxMs + kMinGapMs;
    const uint32_t pair = pairPct == 0 ? 0 : (pairMaxMs() + kMinGapMs + 1) / 2;
    return single > pair ? single : pair;
  }
  bool isValid(const DifficultyTiming& pace) const {
    if (minMs < 300 || minMs > maxMs || maxMs > 20000) return false;
    if (pairMinMs < 300 || pairMaxMs() > 20000 || pairPct > 100) return false;
    return pace.slotMs() >= perTargetMs();
  }
  // These ranges cut down until they fit the pace (unchanged if they already do). For a
  // paid order whose pace was fixed before the admin changed the ranges, and for a
  // settings file from before random hard. A valid pace always leaves room: its slot is
  // at least 300 + kMinGapMs ms (DifficultyTiming::isValid).
  RandomLights fittedTo(const DifficultyTiming& pace) const {
    RandomLights r = *this;
    const uint32_t slot = pace.slotMs();
    if (slot < 300 + kMinGapMs) return r;  // invalid pace: start() rejects it anyway
    if (r.maxMs + kMinGapMs > slot) r.maxMs = slot - kMinGapMs;
    if (r.maxMs < 300) r.maxMs = 300;
    if (r.minMs > r.maxMs) r.minMs = r.maxMs;
    if (r.minMs < 300) r.minMs = 300;
    // A pair: (pairMax + gap + 1) / 2 <= slot (perTargetMs), i.e. pairMax <= 2 * slot - gap.
    const uint32_t pairMaxLimit = 2 * slot - kMinGapMs;
    if (r.pairMaxMs() > pairMaxLimit) r.pairMinMs = pairMaxLimit - (r.maxMs - r.minMs);
    if (r.pairMinMs < 300) r.pairMinMs = 300;
    if (r.pairPct > 100) r.pairPct = 100;
    return r;
  }
};

// Targets in a game: per player in a duel, in total for solo (spread over whichever
// mannequins are in play). IPSC has one target per zone in play instead.
inline uint16_t targetCount(uint16_t durationS, const DifficultyTiming& t) {
  return static_cast<uint16_t>(static_cast<uint32_t>(durationS) * t.targetsPerMin / 60u);
}

// Reload breaks: at most this many in one game, each at most kMaxReloadBreakMs.
constexpr uint8_t kMaxReloadBreaks = 3;
constexpr uint32_t kMaxReloadBreakMs = 15000;

struct GameSettings {
  std::array<uint8_t, kZoneCount> zonePoints{{5, 2, 3, 4, 4}};
  uint8_t wrongPenalty = 0;
  std::array<DifficultyTiming, kDifficultyCount> difficulty{{
      {2500, 15},  // easy:   30 s = 7 targets,  60 s = 15
      {1800, 20},  // normal: 30 s = 10 targets, 60 s = 20
      {1500, 24},  // hard:   30 s = 12 targets, 60 s = 24; lit at random, see hardRandom
  }};
  // Hard only: how it lights. Hard's activeMs above is kept equal to hardRandom.maxMs
  // (the longest a target stays lit) by whoever sets them (hub settings, admin form).
  RandomLights hardRandom;
  uint32_t countdownMs = 5000;  // matches the length of the phone's countdown sound
  // Before the countdown, each player shoots their mannequin's ready zone (the head) to
  // say gun, mags and gas are ready; staff can start without it. Not IPSC (it has its
  // own range calls).
  bool readyCheck = true;
  // A gun whose magazines can't hold a whole game gets breaks to change them: no target
  // lights and the clock stops for this long (0 = no breaks). Not IPSC.
  uint32_t reloadBreakMs = 5000;
  uint32_t graceMs = 150;
  uint32_t feedbackHitMs = 300;
  uint32_t feedbackMissMs = 150;
  uint32_t wrongFlashMs = 200;
  uint32_t finishFlashMs = 1500;

  bool isValid() const {
    for (uint8_t p : zonePoints) {
      if (p > 100) return false;
    }
    if (wrongPenalty > 100) return false;
    for (const auto& d : difficulty) {
      if (!d.isValid()) return false;
    }
    if (!hardRandom.isValid(difficulty[static_cast<uint8_t>(Difficulty::Hard)])) return false;
    return graceMs <= 1000 && countdownMs <= 10000 && reloadBreakMs <= kMaxReloadBreakMs;
  }
};

// How a paid game was paid. Unknown: paid before this was recorded, or a staff
// direct start.
enum class PayMethod : uint8_t { Unknown = 0, Transfer = 1, Cash = 2 };

// What the player paid for, carried from start to the saved result. The engine
// never reads it; the hub prices the game (see pricing.h).
struct Sale {
  bool charged = false;  // staff confirmed payment (pricing was on)
  PayMethod pay = PayMethod::Unknown;  // what staff confirmed: money transfer or cash
  bool trial = false;    // fixed-price trial package
  bool free = false;     // the director started it without charging (charged stays false)
  bool test = false;     // hardware test from the admin page: never priced, saved or ranked
  // A game started over after an interruption: the id of the game that was paid for
  // (saved as stopped, with the money). This one is not charged again. 0 = not a restart.
  uint32_t refGame = 0;
  uint32_t total = 0;    // baht
  std::array<uint32_t, kMaxPlayers> price{};  // baht per player
  std::array<std::string, kMaxPlayers> gun;   // gun name per player, empty if none chosen
  std::array<uint32_t, kMaxPlayers> member{}; // member id per player, 0 = guest (see members.h)
};

struct StartRequest {
  GameMode mode = GameMode::Solo;
  Difficulty difficulty = Difficulty::Normal;
  uint16_t durationS = 60;
  std::array<std::string, kMaxPlayers> names;
  std::array<uint8_t, kLaneCount> zoneMask{{kAllZonesMask, kAllZonesMask}};  // zones allowed per lane
  // Mannequins that take part. Solo can run on any one of them (the other is
  // missing or broken); duel needs both.
  std::array<bool, kLaneCount> useLane{{true, true}};
  Sale sale;
  // Pace fixed when the game was priced, so a paid order plays what was sold even if
  // the admin changes the levels meanwhile. targetsPerMin 0 = use the current settings.
  DifficultyTiming timing;
  // Rounds a magazine of each player's gun holds (PriceList), 0 = not known: decides
  // the reload breaks (see GameSettings::reloadBreakMs).
  std::array<uint16_t, kMaxPlayers> magRounds{};
  uint32_t seed = 1;
};

enum class ReloadPhase : uint8_t { None, Pending, Break };

enum class StartError : uint8_t { None, Busy, BadMode, BadDuration, BadDifficulty, BadName, NoZones, NoLanes, DuelNeedsBoth,
                                     DuelNoCommonZone };

struct PlayerStats {
  std::string name;
  int32_t score = 0;
  uint16_t hits = 0;
  uint16_t misses = 0;
  uint16_t wrong = 0;
  uint32_t rtSumMs = 0;
  uint32_t rtBestMs = 0;
  std::array<uint16_t, kZoneCount> zoneHits{};
  std::array<int32_t, kZoneCount> zonePoints{};

  // Share of shots that landed on the lit zone.
  float accuracy() const {
    const uint32_t shots = static_cast<uint32_t>(hits) + wrong;
    return shots == 0 ? 0.0f : static_cast<float>(hits) / static_cast<float>(shots);
  }
  uint32_t rtAvgMs() const { return hits == 0 ? 0 : rtSumMs / hits; }
};

struct LaneView {
  bool inUse = false;
  LanePhase phase = LanePhase::Inactive;
  int8_t target = -1;
  uint8_t player = 0;
  uint8_t litMask = 0;  // zones lit now (IPSC lights several at once)
  uint8_t tapMask = 0;  // IPSC: lit zones that already took their first round
  int8_t readyZone = -1;  // waiting for ready: the zone to shoot on this mannequin
};

// IPSC: one round that landed on a lit target, timed from the start signal.
struct IpscShot {
  uint8_t lane = 0;
  uint8_t zone = 0;
  uint8_t round = 1;  // 1 = first of the double tap, 2 = second (the target goes out)
  uint32_t atMs = 0;
};

struct GameSnapshot {
  GameState state = GameState::Idle;
  GameMode mode = GameMode::Solo;
  Difficulty difficulty = Difficulty::Normal;
  uint16_t durationS = 0;
  uint32_t countdownEndsAt = 0;  // 0 while waiting for ready
  bool waitingReady = false;     // countdown not begun: players shoot their ready zone first
  uint8_t readyMask = 0;         // lanes whose player shot their ready zone
  uint32_t endsAt = 0;
  uint32_t remainingMs = 0;
  // Reload breaks: Pending = no new targets until the lit ones are done; Break = change
  // magazines until reloadEndsAt. The clock stands still through both.
  ReloadPhase reload = ReloadPhase::None;
  uint32_t reloadEndsAt = 0;
  uint8_t reloadBreaks = 0;  // in this game
  uint8_t reloadsDone = 0;
  uint8_t playerCount = 0;
  uint16_t targets = 0;       // targets this game will show (per player in a duel)
  uint16_t targetsShown = 0;  // lit so far (IPSC: cleared so far)
  uint32_t startedAt = 0;     // IPSC: hub millis() of the start signal (moves on resume)
  uint32_t elapsedMs = 0;     // IPSC: time since the start signal (frozen while paused)
  std::array<PlayerStats, kMaxPlayers> players;
  std::array<LaneView, kLaneCount> lanes;
  uint32_t revision = 0;
  uint32_t run = 0;  // changes with every start, so screens can tell a restarted game from the old one
};

struct GameEvent {
  EventKind kind = EventKind::Hit;
  uint8_t lane = 0;
  uint8_t zone = 0;
  uint8_t player = 0;
  int16_t points = 0;
  uint32_t rtMs = 0;
  bool late = false;  // accepted inside the grace window after the target went out
  uint32_t atMs = 0;  // IPSC: time of the shot since the start signal
};

struct GameResult {
  GameMode mode = GameMode::Solo;
  Difficulty difficulty = Difficulty::Normal;
  uint16_t durationS = 0;
  EndReason reason = EndReason::Finished;
  uint8_t playerCount = 0;
  uint16_t targets = 0;       // what was sold (per player in a duel)
  uint16_t targetsShown = 0;  // fewer only when the game was stopped early
  std::array<PlayerStats, kMaxPlayers> players;
  int8_t winner = -1;  // duel only; -1 for solo or a draw
  Sale sale;
  // IPSC: every round that landed, in the order the hub got them, and the time of the
  // last one (the total time when every target was cleared).
  uint32_t elapsedMs = 0;
  uint8_t shotCount = 0;
  std::array<IpscShot, kMaxIpscShots> shots{};
};

// Implemented by the hub to turn engine decisions into radio commands and UI messages.
class GameListener {
 public:
  virtual ~GameListener() = default;
  virtual void setLaneLeds(uint8_t lane, uint8_t zoneMask, const LedSteady& steady, LedColor flashColor,
                           uint16_t flashMs) = 0;
  virtual void onGameEvent(const GameEvent& event) = 0;
  virtual void onGameFinished(const GameResult& result) = 0;
};

const char* toString(GameState s);
const char* toString(GameMode m);
const char* toString(Difficulty d);
const char* toString(LanePhase p);
const char* toString(EventKind k);
const char* toString(EndReason r);
const char* toString(StartError e);

}  // namespace tr::game
