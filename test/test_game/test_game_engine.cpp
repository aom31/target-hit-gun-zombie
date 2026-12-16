#include <unity.h>

#include <vector>

#include "game_engine.h"

using namespace tr;
using namespace tr::game;

namespace {

struct LedCall {
  uint8_t lane;
  uint8_t zoneMask;
  LedSteady steady;
  LedColor flash;
  uint16_t flashMs;
};

class RecordingListener : public GameListener {
 public:
  void setLaneLeds(uint8_t lane, uint8_t zoneMask, const LedSteady& steady, LedColor flash,
                   uint16_t flashMs) override {
    leds.push_back({lane, zoneMask, steady, flash, flashMs});
  }
  void onGameEvent(const GameEvent& e) override { events.push_back(e); }
  void onGameFinished(const GameResult& r) override {
    results.push_back(r);
  }

  std::vector<LedCall> leds;
  std::vector<GameEvent> events;
  std::vector<GameResult> results;
};

const uint32_t kCountdown = GameSettings{}.countdownMs;

RecordingListener* listener;
GameEngine* engine;

StartRequest soloRequest(uint16_t durationS = 30) {
  StartRequest r;
  r.mode = GameMode::Solo;
  r.difficulty = Difficulty::Normal;
  r.durationS = durationS;
  r.names[0] = "Ploy";
  r.useLane[1] = false;  // one mannequin unless a test says otherwise
  r.seed = 1234;
  return r;
}

StartRequest duelRequest() {
  StartRequest r = soloRequest();
  r.mode = GameMode::Duel;
  r.names[1] = "Beam";
  r.useLane[1] = true;
  return r;
}

// Advances the engine in 10 ms ticks, like the hub's game task.
uint32_t runUntil(uint32_t from, uint32_t to) {
  for (uint32_t t = from; t <= to; t += 10) engine->tick(t);
  return to;
}

// Starts a game at t=0 and runs through the countdown into the first lit targets.
uint32_t startAndLightBoth(const StartRequest& req) {
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::None), static_cast<int>(engine->start(req, 0)));
  uint32_t t = runUntil(0, kCountdown);
  TEST_ASSERT_EQUAL(static_cast<int>(GameState::Running), static_cast<int>(engine->state()));
  while (engine->snapshot(t).lanes[0].phase != LanePhase::Active ||
         engine->snapshot(t).lanes[1].phase != LanePhase::Active) {
    t += 10;
    engine->tick(t);
    TEST_ASSERT_TRUE_MESSAGE(t < 10000, "targets never lit");
  }
  return t;
}

// Starts a one-mannequin game at t=0 and runs until lane 0 has its first lit target.
uint32_t startAndLight(const StartRequest& req) {
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::None), static_cast<int>(engine->start(req, 0)));
  uint32_t t = runUntil(0, kCountdown);
  while (engine->snapshot(t).lanes[0].phase != LanePhase::Active) {
    t += 10;
    engine->tick(t);
    TEST_ASSERT_TRUE_MESSAGE(t < 10000, "target never lit");
  }
  return t;
}

// Plays a whole game, counting every target that lights. hitAfterMs < 0: never shoots.
struct PlayedGame {
  std::vector<std::pair<uint8_t, int8_t>> targets;  // (lane, zone) in lighting order
  bool overlapped = false;                          // two lanes lit at once
};
PlayedGame playWholeGame(const StartRequest& req, int32_t hitAfterMs) {
  PlayedGame g;
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::None), static_cast<int>(engine->start(req, 0)));
  LanePhase was[kLaneCount] = {LanePhase::Inactive, LanePhase::Inactive};
  uint32_t litAt[kLaneCount] = {0, 0};
  for (uint32_t t = 0; engine->state() != GameState::Finished; t += 10) {
    engine->tick(t);
    const auto s = engine->snapshot(t);
    uint8_t active = 0;
    for (uint8_t l = 0; l < kLaneCount; ++l) {
      const auto& lane = s.lanes[l];
      if (lane.phase == LanePhase::Active) {
        ++active;
        if (was[l] != LanePhase::Active) {
          g.targets.push_back({l, lane.target});
          litAt[l] = t;
        }
        if (hitAfterMs >= 0 && t - litAt[l] >= static_cast<uint32_t>(hitAfterMs)) {
          engine->onHit(l, static_cast<uint8_t>(lane.target), t, t);
        }
      }
      was[l] = engine->snapshot(t).lanes[l].phase;
    }
    if (req.mode != GameMode::Duel && active > 1) g.overlapped = true;
  }
  return g;
}

StartRequest ipscRequest() {
  StartRequest r = soloRequest();
  r.mode = GameMode::Ipsc;
  r.durationS = 0;  // ignored: IPSC runs until every target is cleared
  r.zoneMask[0] = 0b00011;
  r.zoneMask[1] = 0b00100;
  r.useLane[1] = true;
  r.sale.charged = true;
  r.sale.total = 100;
  r.sale.price[0] = 100;
  r.sale.gun[0] = "AR GBB";
  return r;
}

// Starts an IPSC run at t=0 and returns the time of the start signal.
uint32_t startIpsc(const StartRequest& req) {
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::None), static_cast<int>(engine->start(req, 0)));
  // IPSC counts down longer than the other modes (its range commands), and not before.
  runUntil(0, kIpscCountdownMs - 100);
  TEST_ASSERT_EQUAL(static_cast<int>(GameState::Countdown), static_cast<int>(engine->state()));
  const uint32_t t = runUntil(kIpscCountdownMs - 100, kIpscCountdownMs);
  TEST_ASSERT_EQUAL(static_cast<int>(GameState::Running), static_cast<int>(engine->state()));
  return t;
}

}  // namespace

void setUp() {
  listener = new RecordingListener();
  engine = new GameEngine(*listener);
}

void tearDown() {
  delete engine;
  delete listener;
}

void test_rejects_invalid_requests() {
  StartRequest r = soloRequest();
  r.durationS = 5;
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::BadDuration), static_cast<int>(engine->start(r, 0)));

  r = soloRequest();
  r.names[0] = "";
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::BadName), static_cast<int>(engine->start(r, 0)));

  r = duelRequest();
  r.names[1] = "";
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::BadName), static_cast<int>(engine->start(r, 0)));

  r = soloRequest();
  r.useLane[1] = true;
  r.zoneMask[1] = 0;
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::NoZones), static_cast<int>(engine->start(r, 0)));
  TEST_ASSERT_EQUAL(static_cast<int>(GameState::Idle), static_cast<int>(engine->state()));
}

void test_rejects_start_while_active() {
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::None), static_cast<int>(engine->start(soloRequest(), 0)));
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::Busy), static_cast<int>(engine->start(soloRequest(), 10)));
}

void test_countdown_then_running_with_blinking_lights() {
  engine->start(soloRequest(), 0);
  TEST_ASSERT_EQUAL(static_cast<int>(GameState::Countdown), static_cast<int>(engine->state()));
  TEST_ASSERT_FALSE(listener->leds.empty());
  TEST_ASSERT_EQUAL(static_cast<int>(LedFx::Blink), static_cast<int>(listener->leds.front().steady.fx));
  runUntil(0, kCountdown - 10);
  TEST_ASSERT_EQUAL(static_cast<int>(GameState::Countdown), static_cast<int>(engine->state()));
  engine->tick(kCountdown);
  TEST_ASSERT_EQUAL(static_cast<int>(GameState::Running), static_cast<int>(engine->state()));
  TEST_ASSERT_EQUAL_UINT32(30000, engine->snapshot(kCountdown).remainingMs);
}

void test_hit_on_lit_zone_scores_zone_points() {
  engine->start(soloRequest(), 0);
  uint32_t t = runUntil(0, kCountdown);
  while (engine->snapshot(t).lanes[0].phase != LanePhase::Active) engine->tick(t += 10);
  const auto snap = engine->snapshot(t);  // t is the moment lane 0 lit
  const uint8_t zone = static_cast<uint8_t>(snap.lanes[0].target);
  const auto& points = engine->settings().zonePoints;

  engine->onHit(0, zone, t + 400, t + 410);

  const auto after = engine->snapshot(t + 410);
  TEST_ASSERT_EQUAL_INT32(points[zone], after.players[0].score);
  TEST_ASSERT_EQUAL_UINT16(1, after.players[0].hits);
  TEST_ASSERT_EQUAL_UINT32(400, after.players[0].rtBestMs);
  TEST_ASSERT_EQUAL(static_cast<int>(LanePhase::FeedbackHit), static_cast<int>(after.lanes[0].phase));
  TEST_ASSERT_EQUAL(static_cast<int>(EventKind::Hit), static_cast<int>(listener->events.back().kind));
  const LedCall& led = listener->leds.back();
  TEST_ASSERT_EQUAL(static_cast<int>(LedColor::Blue), static_cast<int>(led.flash));
  TEST_ASSERT_EQUAL(static_cast<int>(LedFx::Off), static_cast<int>(led.steady.fx));
}

void test_hit_on_unlit_zone_is_wrong_and_scores_nothing() {
  uint32_t t = startAndLight(soloRequest());
  const uint8_t target = static_cast<uint8_t>(engine->snapshot(t).lanes[0].target);
  const uint8_t other = static_cast<uint8_t>((target + 1) % kZoneCount);

  engine->onHit(0, other, t + 100, t + 110);

  const auto s = engine->snapshot(t + 110);
  TEST_ASSERT_EQUAL_INT32(0, s.players[0].score);
  TEST_ASSERT_EQUAL_UINT16(1, s.players[0].wrong);
  TEST_ASSERT_EQUAL(static_cast<int>(LanePhase::Active), static_cast<int>(s.lanes[0].phase));
  TEST_ASSERT_EQUAL(static_cast<int>(EventKind::Wrong), static_cast<int>(listener->events.back().kind));
  TEST_ASSERT_EQUAL(static_cast<int>(LedColor::Red), static_cast<int>(listener->leds.back().flash));
}

void test_wrong_penalty_is_applied_when_configured() {
  GameSettings s;
  s.wrongPenalty = 2;
  TEST_ASSERT_TRUE(engine->setSettings(s));
  uint32_t t = startAndLight(soloRequest());
  const uint8_t target = static_cast<uint8_t>(engine->snapshot(t).lanes[0].target);
  engine->onHit(0, static_cast<uint8_t>((target + 2) % kZoneCount), t, t);
  TEST_ASSERT_EQUAL_INT32(-2, engine->snapshot(t).players[0].score);
}

void test_target_times_out_as_miss() {
  uint32_t t = startAndLight(soloRequest());
  const uint32_t active = engine->settings().difficulty[1].activeMs;
  runUntil(t, t + active + 10);
  const auto s = engine->snapshot(t + active + 10);
  TEST_ASSERT_TRUE(s.players[0].misses >= 1);
  bool sawMiss = false;
  for (const auto& e : listener->events) sawMiss |= e.kind == EventKind::Miss;
  TEST_ASSERT_TRUE(sawMiss);
}

void test_late_hit_inside_grace_converts_miss() {
  uint32_t t = startAndLight(soloRequest());
  const uint8_t zone = static_cast<uint8_t>(engine->snapshot(t).lanes[0].target);
  const uint32_t expiry = t + engine->settings().difficulty[1].activeMs;
  // Expire only lane 0's target by ticking exactly to its deadline.
  engine->tick(expiry);
  auto s = engine->snapshot(expiry);
  const uint16_t missesBefore = s.players[0].misses;
  TEST_ASSERT_TRUE(missesBefore >= 1);

  engine->onHit(0, zone, expiry + 100, expiry + 120);

  s = engine->snapshot(expiry + 120);
  TEST_ASSERT_EQUAL_UINT16(missesBefore - 1, s.players[0].misses);
  TEST_ASSERT_EQUAL_UINT16(1, s.players[0].hits);
  TEST_ASSERT_TRUE(listener->events.back().late);
}

void test_hit_after_grace_counts_as_wrong() {
  uint32_t t = startAndLight(soloRequest());
  const uint8_t zone = static_cast<uint8_t>(engine->snapshot(t).lanes[0].target);
  const uint32_t expiry = t + engine->settings().difficulty[1].activeMs;
  engine->tick(expiry);
  engine->onHit(0, zone, expiry + 400, expiry + 400);
  const auto s = engine->snapshot(expiry + 400);
  TEST_ASSERT_EQUAL_UINT16(0, s.players[0].hits);
  TEST_ASSERT_EQUAL_UINT16(1, s.players[0].wrong);
}

void test_burst_follow_up_on_scored_zone_is_ignored() {
  uint32_t t = startAndLight(soloRequest());
  const uint8_t zone = static_cast<uint8_t>(engine->snapshot(t).lanes[0].target);
  engine->onHit(0, zone, t + 200, t + 200);
  engine->onHit(0, zone, t + 260, t + 260);
  engine->onHit(0, zone, t + 320, t + 320);
  const auto s = engine->snapshot(t + 320);
  TEST_ASSERT_EQUAL_UINT16(1, s.players[0].hits);
  TEST_ASSERT_EQUAL_UINT16(0, s.players[0].wrong);
}

void test_next_target_never_repeats_previous_zone() {
  uint32_t t = startAndLight(soloRequest(120));
  int8_t last = engine->snapshot(t).lanes[0].target;
  int changes = 0;
  for (uint32_t now = t; now < t + 100000 && changes < 40; now += 10) {
    engine->tick(now);
    const auto lane = engine->snapshot(now).lanes[0];
    if (lane.phase == LanePhase::Active && lane.target != last && lane.target >= 0) {
      TEST_ASSERT_NOT_EQUAL(last, lane.target);
      last = lane.target;
      ++changes;
    }
    if (lane.phase == LanePhase::Active && lane.target >= 0) {
      engine->onHit(0, static_cast<uint8_t>(lane.target), now, now);
    }
  }
  TEST_ASSERT_TRUE(changes >= 20);
}

void test_zone_mask_limits_targets() {
  StartRequest r = soloRequest(120);
  r.zoneMask[0] = 0b00101;  // zones 0 and 2 only
  uint32_t t = startAndLight(r);
  for (uint32_t now = t; now < t + 60000; now += 10) {
    engine->tick(now);
    const auto lane = engine->snapshot(now).lanes[0];
    if (lane.phase == LanePhase::Active) {
      TEST_ASSERT_TRUE(lane.target == 0 || lane.target == 2);
    }
  }
}

void test_duel_gives_both_players_the_same_number_of_targets() {
  StartRequest r = duelRequest();
  r.durationS = 120;
  uint32_t t = startAndLightBoth(r);
  std::vector<int8_t> seq[2];
  uint32_t litAt[2] = {0, 0};
  LanePhase was[2] = {LanePhase::Gap, LanePhase::Gap};
  for (uint32_t now = t; now < t + 100000; now += 10) {
    engine->tick(now);
    const auto snap = engine->snapshot(now);
    for (uint8_t l = 0; l < 2; ++l) {
      const auto& lane = snap.lanes[l];
      if (lane.phase == LanePhase::Active && was[l] != LanePhase::Active) {
        seq[l].push_back(lane.target);
        litAt[l] = now;
        // Player 1 hits at once; player 2 never does, so every target times out.
        if (l == 0) engine->onHit(0, static_cast<uint8_t>(lane.target), now + 100, now + 100);
      }
      was[l] = engine->snapshot(now).lanes[l].phase;
    }
    // A new round lights both mannequins together, and each count stays level.
    if (!seq[0].empty() && seq[0].size() == seq[1].size()) TEST_ASSERT_EQUAL_UINT32(litAt[0], litAt[1]);
    TEST_ASSERT_TRUE(seq[0].size() == seq[1].size());
  }
  TEST_ASSERT_TRUE(seq[0].size() >= 20);
  // Both players get the same zone every round, whether they hit or miss.
  for (size_t i = 0; i < seq[0].size(); ++i) TEST_ASSERT_EQUAL_INT8(seq[0][i], seq[1][i]);
  // ...and the zones still move around.
  size_t moved = 0;
  for (size_t i = 1; i < seq[0].size(); ++i) moved += seq[0][i] != seq[0][i - 1];
  TEST_ASSERT_TRUE(moved > 0);
  const auto s = engine->snapshot(t + 100000);
  // Player 2's last target may still be lit: it isn't a miss yet.
  const uint16_t stillLit = s.lanes[1].phase == LanePhase::Active ? 1 : 0;
  TEST_ASSERT_EQUAL_UINT16(seq[0].size(), s.players[0].hits);
  TEST_ASSERT_EQUAL_UINT16(seq[1].size(), s.players[1].misses + stillLit);
  TEST_ASSERT_EQUAL_UINT16(s.targetsShown, seq[0].size());
}

void test_duel_uses_shared_zones_when_masks_differ() {
  StartRequest r = duelRequest();
  r.durationS = 120;
  r.zoneMask[0] = 0b00111;
  r.zoneMask[1] = 0b01110;  // shared: zones 1 and 2
  uint32_t t = startAndLightBoth(r);
  std::vector<int8_t> seq[2];
  for (uint32_t now = t; now < t + 60000; now += 10) {
    engine->tick(now);
    const auto snap = engine->snapshot(now);
    for (uint8_t l = 0; l < 2; ++l) {
      const auto& lane = snap.lanes[l];
      if (lane.phase != LanePhase::Active) continue;
      TEST_ASSERT_TRUE(lane.target == 1 || lane.target == 2);
      seq[l].push_back(lane.target);
      engine->onHit(l, static_cast<uint8_t>(lane.target), now + (l == 0 ? 0 : 300), now + (l == 0 ? 0 : 300));
    }
  }
  TEST_ASSERT_TRUE(seq[0].size() >= 10);
  // Zones only one mannequin has stay dark during the countdown flash too.
  for (const auto& c : listener->leds) {
    if (c.steady.fx == LedFx::Blink) TEST_ASSERT_EQUAL_UINT8(0b00110, c.zoneMask);
  }
}

void test_duel_with_no_common_zone_is_rejected() {
  StartRequest r = duelRequest();
  r.zoneMask[0] = 0b00011;
  r.zoneMask[1] = 0b01100;
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::DuelNoCommonZone), static_cast<int>(engine->start(r, 0)));
  TEST_ASSERT_EQUAL(static_cast<int>(GameState::Idle), static_cast<int>(engine->state()));

  // Solo doesn't care: each mannequin plays its own zones.
  r.mode = GameMode::Solo;
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::None), static_cast<int>(engine->start(r, 0)));
}

void test_two_zones_are_not_a_fixed_alternation() {
  StartRequest r = soloRequest(600);
  r.zoneMask[0] = 0b00011;
  r.useLane[1] = false;
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::None), static_cast<int>(engine->start(r, 0)));
  uint32_t t = runUntil(0, kCountdown);
  std::vector<int8_t> seq;
  for (uint32_t now = t; now < t + 120000 && seq.size() < 40; now += 10) {
    engine->tick(now);
    const auto lane = engine->snapshot(now).lanes[0];
    if (lane.phase != LanePhase::Active) continue;
    seq.push_back(lane.target);
    engine->onHit(0, static_cast<uint8_t>(lane.target), now, now);
  }
  TEST_ASSERT_TRUE(seq.size() >= 30);
  int repeats = 0;
  for (size_t i = 1; i < seq.size(); ++i) {
    TEST_ASSERT_TRUE(seq[i] == 0 || seq[i] == 1);
    if (seq[i] == seq[i - 1]) ++repeats;
  }
  TEST_ASSERT_TRUE_MESSAGE(repeats > 0, "two zones should not strictly alternate");
}

void test_duel_scores_go_to_lane_owner_and_winner_is_decided() {
  uint32_t t = startAndLightBoth(duelRequest());
  const auto s = engine->snapshot(t);
  engine->onHit(1, static_cast<uint8_t>(s.lanes[1].target), t + 100, t + 100);
  TEST_ASSERT_EQUAL_INT32(0, engine->snapshot(t + 100).players[0].score);
  TEST_ASSERT_TRUE(engine->snapshot(t + 100).players[1].score > 0);

  runUntil(t, kCountdown + 30000 + 10);
  TEST_ASSERT_EQUAL(static_cast<int>(GameState::Finished), static_cast<int>(engine->state()));
  TEST_ASSERT_EQUAL(1, static_cast<int>(listener->results.size()));
  TEST_ASSERT_EQUAL_INT8(1, listener->results[0].winner);
  TEST_ASSERT_EQUAL(static_cast<int>(EndReason::Finished), static_cast<int>(listener->results[0].reason));
}

// One player on two mannequins: one target at a time, spread over both, and the
// same total as on one mannequin.
void test_solo_on_two_mannequins_lights_one_target_at_a_time() {
  StartRequest r = soloRequest(60);
  r.useLane[1] = true;
  const PlayedGame g = playWholeGame(r, 300);
  TEST_ASSERT_FALSE(g.overlapped);
  TEST_ASSERT_EQUAL(20, static_cast<int>(g.targets.size()));  // normal: 20 a minute
  int onLane1 = 0;
  for (const auto& tg : g.targets) onLane1 += tg.first;
  TEST_ASSERT_TRUE(onLane1 > 0 && onLane1 < 20);
  TEST_ASSERT_EQUAL_UINT16(20, listener->results.back().players[0].hits);
  TEST_ASSERT_EQUAL_UINT8(1, listener->results.back().playerCount);
}

void test_solo_on_one_mannequin_leaves_the_other_dark() {
  StartRequest r = soloRequest();
  r.useLane[1] = false;
  r.zoneMask[1] = 0;  // an unused lane's zones don't matter
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::None), static_cast<int>(engine->start(r, 0)));
  TEST_ASSERT_TRUE(engine->laneInUse(0));
  TEST_ASSERT_FALSE(engine->laneInUse(1));

  uint32_t t = runUntil(0, kCountdown + 20000);
  const auto s = engine->snapshot(t);
  TEST_ASSERT_TRUE(s.lanes[0].inUse);
  TEST_ASSERT_FALSE(s.lanes[1].inUse);
  TEST_ASSERT_EQUAL(static_cast<int>(LanePhase::Inactive), static_cast<int>(s.lanes[1].phase));
  for (const auto& c : listener->leds) TEST_ASSERT_EQUAL_UINT8(0, c.lane);
  // Targets ran on lane 0 only: every miss belongs to it, none came from the dark lane.
  TEST_ASSERT_TRUE(s.players[0].misses > 0);

  engine->onHit(1, 0, t, t);  // a stray hit on the unused mannequin scores nothing
  TEST_ASSERT_EQUAL_UINT16(0, engine->snapshot(t).players[0].wrong);
}

void test_start_needs_a_lane_and_duel_needs_both() {
  StartRequest r = soloRequest();
  r.useLane = {false, false};
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::NoLanes), static_cast<int>(engine->start(r, 0)));

  r = duelRequest();
  r.useLane[0] = false;
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::DuelNeedsBoth), static_cast<int>(engine->start(r, 0)));
  TEST_ASSERT_EQUAL(static_cast<int>(GameState::Idle), static_cast<int>(engine->state()));
}

void test_pause_freezes_clock_and_resume_relights_target() {
  uint32_t t = startAndLight(soloRequest());
  const uint32_t remaining = engine->snapshot(t).remainingMs;
  const int8_t target = engine->snapshot(t).lanes[0].target;

  engine->pause(t);
  runUntil(t, t + 5000);
  TEST_ASSERT_EQUAL_UINT32(remaining, engine->snapshot(t + 5000).remainingMs);
  engine->onHit(0, static_cast<uint8_t>(target), t + 5000, t + 5000);
  TEST_ASSERT_EQUAL_UINT16(0, engine->snapshot(t + 5000).players[0].hits);

  listener->leds.clear();
  TEST_ASSERT_TRUE(engine->resume(t + 5000));
  TEST_ASSERT_EQUAL_UINT32(remaining, engine->snapshot(t + 5000).remainingMs);
  bool relit = false;
  for (const auto& c : listener->leds) {
    relit |= c.lane == 0 && c.zoneMask == (1u << target) && c.steady.color == LedColor::Green;
  }
  TEST_ASSERT_TRUE(relit);
}

void test_stop_ends_game_as_stopped_then_resets() {
  startAndLight(soloRequest());
  engine->stop(5000);
  TEST_ASSERT_EQUAL(static_cast<int>(GameState::Finished), static_cast<int>(engine->state()));
  TEST_ASSERT_EQUAL(static_cast<int>(EndReason::Stopped), static_cast<int>(listener->results.back().reason));
  engine->stop(5100);
  TEST_ASSERT_EQUAL(static_cast<int>(GameState::Idle), static_cast<int>(engine->state()));
}

// Mannequin 1 wired for body + right arm only, mannequin 2 for the head only.
void test_each_mannequin_plays_only_its_own_zones() {
  StartRequest req = soloRequest(120);
  req.useLane[1] = true;
  req.zoneMask[0] = (1u << 1) | (1u << 4);
  req.zoneMask[1] = 1u << 0;
  const PlayedGame g = playWholeGame(req, 200);
  for (const auto& tg : g.targets) {
    if (tg.first == 0) TEST_ASSERT_TRUE(tg.second == 1 || tg.second == 4);
    if (tg.first == 1) TEST_ASSERT_EQUAL_INT8(0, tg.second);
  }
  const PlayerStats p = listener->results.back().players[0];
  TEST_ASSERT_EQUAL_UINT16(g.targets.size(), p.hits);
  TEST_ASSERT_EQUAL_UINT16(0, p.zoneHits[2]);
  TEST_ASSERT_EQUAL_UINT16(0, p.zoneHits[3]);

  // Noise on an unwired piezo neither scores nor counts as a wrong shot.
  StartRequest again = req;
  engine->reset();
  uint32_t t = startAndLight(again);
  engine->onHit(0, 2, t, t);
  engine->onHit(1, 3, t, t);
  TEST_ASSERT_EQUAL_UINT16(0, engine->snapshot(t).players[0].wrong);
}

// The countdown blinks only the zones in play; the rest are switched off.
void test_countdown_lights_only_zones_in_play() {
  StartRequest req = soloRequest();
  req.useLane[1] = true;
  req.zoneMask[1] = 1u << 0;
  engine->start(req, 0);
  bool sawLane1Head = false, sawLane1RestOff = false;
  for (const LedCall& c : listener->leds) {
    if (c.lane != 1) continue;
    if (c.zoneMask == (1u << 0) && c.steady.color == LedColor::White) sawLane1Head = true;
    if (c.zoneMask == (kAllZonesMask & ~1u) && c.steady.color == LedColor::Off) sawLane1RestOff = true;
  }
  TEST_ASSERT_TRUE(sawLane1Head);
  TEST_ASSERT_TRUE(sawLane1RestOff);
}

void test_hits_ignored_when_not_running() {
  engine->onHit(0, 1, 0, 0);
  engine->start(soloRequest(), 0);
  engine->onHit(0, 1, 100, 100);  // still counting down
  TEST_ASSERT_EQUAL_UINT16(0, engine->snapshot(100).players[0].wrong);
  TEST_ASSERT_TRUE(listener->events.empty());
}

void test_settings_locked_during_game_and_validated() {
  GameSettings bad;
  bad.difficulty[0].targetsPerMin = 40;  // a target every 1.5 s can't stay lit 2.5 s
  TEST_ASSERT_FALSE(engine->setSettings(bad));
  bad = GameSettings{};
  bad.difficulty[1].targetsPerMin = 0;
  TEST_ASSERT_FALSE(engine->setSettings(bad));
  engine->start(soloRequest(), 0);
  TEST_ASSERT_FALSE(engine->setSettings(GameSettings{}));
}

void test_gap_between_targets_is_at_least_one_second() {
  for (const auto& d : engine->settings().difficulty) TEST_ASSERT_TRUE(d.slotMs() >= d.activeMs + kMinGapMs);
  GameSettings s;
  s.difficulty[2].activeMs = 2000;  // 24 a minute = 2.5 s each: 2 s lit leaves only 0.5 s
  TEST_ASSERT_FALSE(engine->setSettings(s));

  // Measure real gaps on the hardest level, target out -> next target lit, missing every one.
  StartRequest r = soloRequest(120);
  r.difficulty = Difficulty::Hard;
  r.useLane[1] = true;
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::None), static_cast<int>(engine->start(r, 0)));
  uint32_t offAt = 0;
  bool anyLit = false;
  int gaps = 0;
  for (uint32_t now = 0; engine->state() != GameState::Finished; now += 10) {
    const bool wasLit = anyLit;
    engine->tick(now);
    const auto s2 = engine->snapshot(now);
    anyLit = s2.lanes[0].phase == LanePhase::Active || s2.lanes[1].phase == LanePhase::Active;
    if (wasLit && !anyLit) offAt = now;
    if (!wasLit && anyLit && offAt != 0) {
      TEST_ASSERT_TRUE(now - offAt >= kMinGapMs);
      ++gaps;
    }
  }
  TEST_ASSERT_EQUAL(47, gaps);  // 48 targets in 120 s, 47 gaps between them
}

// What the customer buys: the level and the play time decide the number of targets,
// however fast or slow the shooting.
void test_target_count_is_fixed_by_level_and_time() {
  struct Case { GameMode mode; Difficulty level; uint16_t seconds; int expected; };
  const Case cases[] = {
      {GameMode::Solo, Difficulty::Easy, 30, 7},    {GameMode::Solo, Difficulty::Easy, 60, 15},
      {GameMode::Solo, Difficulty::Normal, 30, 10}, {GameMode::Solo, Difficulty::Hard, 60, 24},
  };
  for (const Case& c : cases) {
    for (int32_t hitAfter : {-1, 100, 900}) {  // never shoots, very fast, slow
      tearDown();
      setUp();
      StartRequest r = soloRequest(c.seconds);
      r.durationS = c.seconds;
      r.difficulty = c.level;
      const PlayedGame g = playWholeGame(r, hitAfter);
      TEST_ASSERT_EQUAL(c.expected, static_cast<int>(g.targets.size()));
      TEST_ASSERT_EQUAL_UINT16(c.expected, listener->results.back().targets);
      TEST_ASSERT_EQUAL_UINT16(c.expected, listener->results.back().targetsShown);
      const PlayerStats& p = listener->results.back().players[0];
      TEST_ASSERT_EQUAL(c.expected, p.hits + p.misses);
    }
  }
}

// A paid order keeps the pace it was sold with, even if the admin changes the level.
void test_pace_from_the_order_wins_over_settings() {
  StartRequest r = soloRequest(30);
  r.timing.activeMs = 1000;
  r.timing.targetsPerMin = 30;
  const PlayedGame g = playWholeGame(r, 200);
  TEST_ASSERT_EQUAL(15, static_cast<int>(g.targets.size()));

  tearDown();
  setUp();
  r.timing.activeMs = 3000;  // invalid at 30 a minute
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::BadDifficulty), static_cast<int>(engine->start(r, 0)));
}

void test_accuracy_and_average_reaction_time() {
  PlayerStats p;
  p.hits = 3;
  p.wrong = 1;
  p.rtSumMs = 1500;
  TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.75f, p.accuracy());
  TEST_ASSERT_EQUAL_UINT32(500, p.rtAvgMs());
}

int countKind(EventKind k) {
  int n = 0;
  for (const auto& e : listener->events) n += e.kind == k ? 1 : 0;
  return n;
}

void test_ipsc_lights_every_zone_in_play_at_the_start_signal() {
  const uint32_t t = startIpsc(ipscRequest());
  const auto s = engine->snapshot(t);
  TEST_ASSERT_EQUAL_UINT16(3, s.targets);  // 2 zones on mannequin 1 + 1 on mannequin 2
  TEST_ASSERT_EQUAL_UINT8(0b00011, s.lanes[0].litMask);
  TEST_ASSERT_EQUAL_UINT8(0b00100, s.lanes[1].litMask);
  TEST_ASSERT_EQUAL_UINT32(t, s.startedAt);
  TEST_ASSERT_EQUAL_UINT16(0, s.durationS);
  // Nothing goes out on its own, however long the shooter takes.
  runUntil(t, t + 60000);
  TEST_ASSERT_EQUAL_UINT8(0b00011, engine->snapshot(t + 60000).lanes[0].litMask);
  TEST_ASSERT_EQUAL_UINT32(60000, engine->snapshot(t + 60000).elapsedMs);
}

void test_ipsc_target_goes_out_only_after_two_hits() {
  const uint32_t t = startIpsc(ipscRequest());
  engine->onHit(0, 1, t + 400, t + 400);
  auto s = engine->snapshot(t + 400);
  TEST_ASSERT_EQUAL_UINT8(0b00011, s.lanes[0].litMask);  // still lit
  TEST_ASSERT_EQUAL_UINT8(0b00010, s.lanes[0].tapMask);
  TEST_ASSERT_EQUAL(1, countKind(EventKind::Tap));

  engine->onHit(0, 1, t + 650, t + 650);
  s = engine->snapshot(t + 650);
  TEST_ASSERT_EQUAL_UINT8(0b00001, s.lanes[0].litMask);
  TEST_ASSERT_EQUAL_UINT8(0, s.lanes[0].tapMask);
  TEST_ASSERT_EQUAL_UINT16(1, s.targetsShown);
  TEST_ASSERT_EQUAL(1, countKind(EventKind::Hit));
  TEST_ASSERT_EQUAL_UINT32(250, listener->events.back().atMs - listener->events[0].atMs);

  // Rounds on a target that is out, or on a zone not in play, change nothing.
  engine->onHit(0, 1, t + 700, t + 700);
  engine->onHit(0, 4, t + 710, t + 710);
  TEST_ASSERT_EQUAL(2, static_cast<int>(listener->events.size()));
  TEST_ASSERT_EQUAL_UINT16(0, engine->snapshot(t + 710).players[0].wrong);
}

void test_ipsc_ends_on_the_last_target_with_every_shot_timed() {
  const uint32_t t = startIpsc(ipscRequest());
  engine->onHit(0, 0, t + 800, t + 800);
  engine->onHit(0, 0, t + 1000, t + 1000);
  engine->onHit(1, 2, t + 1900, t + 1900);
  engine->onHit(0, 1, t + 2600, t + 2600);
  engine->onHit(1, 2, t + 2100, t + 2700);  // arrived late over the radio, fired earlier
  TEST_ASSERT_EQUAL(static_cast<int>(GameState::Running), static_cast<int>(engine->state()));
  engine->onHit(0, 1, t + 2800, t + 2800);

  TEST_ASSERT_EQUAL(static_cast<int>(GameState::Finished), static_cast<int>(engine->state()));
  TEST_ASSERT_EQUAL(1, static_cast<int>(listener->results.size()));
  const GameResult& r = listener->results[0];
  TEST_ASSERT_EQUAL(static_cast<int>(EndReason::Finished), static_cast<int>(r.reason));
  TEST_ASSERT_EQUAL_UINT32(2800, r.elapsedMs);
  TEST_ASSERT_EQUAL_UINT8(6, r.shotCount);
  TEST_ASSERT_EQUAL_UINT32(800, r.shots[0].atMs);
  TEST_ASSERT_EQUAL_UINT8(1, r.shots[0].round);
  TEST_ASSERT_EQUAL_UINT8(2, r.shots[1].round);
  TEST_ASSERT_EQUAL_UINT8(1, r.shots[2].lane);
  TEST_ASSERT_EQUAL_UINT8(2, r.shots[2].zone);
  TEST_ASSERT_EQUAL_UINT16(3, r.players[0].hits);
  TEST_ASSERT_EQUAL_UINT16(0, r.players[0].misses);
  // Sold like the other modes: what was paid is in the result.
  TEST_ASSERT_TRUE(r.sale.charged);
  TEST_ASSERT_EQUAL_UINT32(100, r.sale.total);
  TEST_ASSERT_EQUAL_STRING("AR GBB", r.sale.gun[0].c_str());
}

void test_ipsc_pause_freezes_the_clock_and_relights_what_is_left() {
  const uint32_t t = startIpsc(ipscRequest());
  engine->onHit(0, 0, t + 500, t + 500);
  engine->onHit(0, 0, t + 700, t + 700);
  engine->pause(t + 1000);
  TEST_ASSERT_EQUAL_UINT32(1000, engine->snapshot(t + 9000).elapsedMs);
  listener->leds.clear();
  TEST_ASSERT_TRUE(engine->resume(t + 9000));
  TEST_ASSERT_EQUAL_UINT32(1000, engine->snapshot(t + 9000).elapsedMs);
  bool relit0 = false;
  for (const auto& c : listener->leds) {
    if (c.lane == 0 && c.steady.color == LedColor::Green) relit0 = c.zoneMask == 0b00010;
  }
  TEST_ASSERT_TRUE(relit0);
  engine->onHit(0, 1, t + 9200, t + 9200);
  TEST_ASSERT_EQUAL_UINT32(1200, listener->events.back().atMs);
}

void test_ipsc_stopped_early_counts_targets_left() {
  const uint32_t t = startIpsc(ipscRequest());
  engine->onHit(1, 2, t + 500, t + 500);
  engine->onHit(1, 2, t + 700, t + 700);
  engine->stop(t + 3000);
  const GameResult& r = listener->results.back();
  TEST_ASSERT_EQUAL(static_cast<int>(EndReason::Stopped), static_cast<int>(r.reason));
  TEST_ASSERT_EQUAL_UINT16(1, r.players[0].hits);
  TEST_ASSERT_EQUAL_UINT16(2, r.players[0].misses);
  TEST_ASSERT_EQUAL_UINT8(2, r.shotCount);
}

void test_restart_is_a_new_run_that_points_to_the_paid_game() {
  StartRequest r = soloRequest();
  r.sale.charged = true;
  r.sale.total = 150;
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::None), static_cast<int>(engine->start(r, 0)));
  const uint32_t firstRun = engine->snapshot(0).run;
  engine->pause(100);
  engine->stop(200);  // the interrupted game: saved as stopped, with its payment
  TEST_ASSERT_TRUE(listener->results.back().sale.charged);
  TEST_ASSERT_EQUAL(static_cast<int>(EndReason::Stopped), static_cast<int>(listener->results.back().reason));

  r.sale.charged = false;
  r.sale.total = 0;
  r.sale.refGame = 41;
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::None), static_cast<int>(engine->start(r, 300)));
  TEST_ASSERT_NOT_EQUAL(firstRun, engine->snapshot(300).run);
  engine->stop(400);
  TEST_ASSERT_FALSE(listener->results.back().sale.charged);
  TEST_ASSERT_EQUAL_UINT32(41, listener->results.back().sale.refGame);
}

void test_sale_is_carried_into_the_result() {
  StartRequest r = soloRequest();
  r.sale.charged = true;
  r.sale.total = 150;
  r.sale.price[0] = 150;
  r.sale.gun[0] = "AR GBB";
  TEST_ASSERT_EQUAL(static_cast<int>(StartError::None), static_cast<int>(engine->start(r, 0)));
  engine->stop(100);
  TEST_ASSERT_EQUAL(1, static_cast<int>(listener->results.size()));
  TEST_ASSERT_TRUE(listener->results[0].sale.charged);
  TEST_ASSERT_EQUAL_UINT32(150, listener->results[0].sale.total);
  TEST_ASSERT_EQUAL_STRING("AR GBB", listener->results[0].sale.gun[0].c_str());
}

int main(int, char**) {
  UNITY_BEGIN();
  RUN_TEST(test_rejects_invalid_requests);
  RUN_TEST(test_rejects_start_while_active);
  RUN_TEST(test_countdown_then_running_with_blinking_lights);
  RUN_TEST(test_hit_on_lit_zone_scores_zone_points);
  RUN_TEST(test_hit_on_unlit_zone_is_wrong_and_scores_nothing);
  RUN_TEST(test_wrong_penalty_is_applied_when_configured);
  RUN_TEST(test_target_times_out_as_miss);
  RUN_TEST(test_late_hit_inside_grace_converts_miss);
  RUN_TEST(test_hit_after_grace_counts_as_wrong);
  RUN_TEST(test_burst_follow_up_on_scored_zone_is_ignored);
  RUN_TEST(test_next_target_never_repeats_previous_zone);
  RUN_TEST(test_zone_mask_limits_targets);
  RUN_TEST(test_duel_gives_both_players_the_same_number_of_targets);
  RUN_TEST(test_duel_uses_shared_zones_when_masks_differ);
  RUN_TEST(test_duel_with_no_common_zone_is_rejected);
  RUN_TEST(test_two_zones_are_not_a_fixed_alternation);
  RUN_TEST(test_duel_scores_go_to_lane_owner_and_winner_is_decided);
  RUN_TEST(test_solo_on_two_mannequins_lights_one_target_at_a_time);
  RUN_TEST(test_solo_on_one_mannequin_leaves_the_other_dark);
  RUN_TEST(test_start_needs_a_lane_and_duel_needs_both);
  RUN_TEST(test_pause_freezes_clock_and_resume_relights_target);
  RUN_TEST(test_stop_ends_game_as_stopped_then_resets);
  RUN_TEST(test_hits_ignored_when_not_running);
  RUN_TEST(test_each_mannequin_plays_only_its_own_zones);
  RUN_TEST(test_countdown_lights_only_zones_in_play);
  RUN_TEST(test_settings_locked_during_game_and_validated);
  RUN_TEST(test_gap_between_targets_is_at_least_one_second);
  RUN_TEST(test_target_count_is_fixed_by_level_and_time);
  RUN_TEST(test_pace_from_the_order_wins_over_settings);
  RUN_TEST(test_accuracy_and_average_reaction_time);
  RUN_TEST(test_ipsc_lights_every_zone_in_play_at_the_start_signal);
  RUN_TEST(test_ipsc_target_goes_out_only_after_two_hits);
  RUN_TEST(test_ipsc_ends_on_the_last_target_with_every_shot_timed);
  RUN_TEST(test_ipsc_pause_freezes_the_clock_and_relights_what_is_left);
  RUN_TEST(test_ipsc_stopped_early_counts_targets_left);
  RUN_TEST(test_restart_is_a_new_run_that_points_to_the_paid_game);
  RUN_TEST(test_sale_is_carried_into_the_result);
  return UNITY_END();
}
