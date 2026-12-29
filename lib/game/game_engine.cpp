#include "game_engine.h"

#include <algorithm>

#include "pricing.h"

namespace tr::game {

namespace {

constexpr LedSteady kOff{};
constexpr LedSteady kTargetLook{LedColor::Green, LedFx::Solid, 0};
constexpr LedSteady kCountdownLook{LedColor::White, LedFx::Blink, 500};
constexpr LedSteady kPausedLook{LedColor::Yellow, LedFx::Blink, 1000};
constexpr LedSteady kReadyLook{LedColor::Yellow, LedFx::Blink, 400};  // shoot me when ready
constexpr LedSteady kReadyDoneLook{LedColor::Green, LedFx::Solid, 0};  // this player is ready
constexpr LedSteady kReloadLook{LedColor::Cyan, LedFx::Blink, 500};    // change magazines
constexpr uint16_t kTapFlashMs = 120;  // IPSC first hit: brief blue, then the target stays lit

uint8_t zoneBit(uint8_t zone) { return static_cast<uint8_t>(1u << zone); }

uint8_t zoneCount(uint8_t mask) {
  uint8_t n = 0;
  for (uint8_t z = 0; z < kZoneCount; ++z) n += (mask >> z) & 1u;
  return n;
}

bool validName(const std::string& name) { return !name.empty() && name.size() <= kMaxNameBytes; }

}  // namespace

uint8_t GameEngine::Lane::litZones() const {
  uint8_t mask = 0;
  for (const LitTarget& t : lit) {
    if (t.zone >= 0) mask |= zoneBit(static_cast<uint8_t>(t.zone));
  }
  return mask;
}

int8_t GameEngine::Lane::firstLit() const {
  for (const LitTarget& t : lit) {
    if (t.zone >= 0) return t.zone;
  }
  return -1;
}

GameEngine::GameEngine(GameListener& listener) : listener_(listener) {}

bool GameEngine::setSettings(const GameSettings& settings) {
  if (isActive() || !settings.isValid()) return false;
  settings_ = settings;
  bump();
  return true;
}

bool GameEngine::isActive() const {
  return state_ == GameState::Countdown || state_ == GameState::Running || state_ == GameState::Paused;
}

StartError GameEngine::start(const StartRequest& req, uint32_t nowMs) {
  if (isActive()) return StartError::Busy;
  if (req.mode != GameMode::Solo && req.mode != GameMode::Duel && req.mode != GameMode::Ipsc) {
    return StartError::BadMode;
  }
  const bool ipsc = req.mode == GameMode::Ipsc;
  // IPSC has no play time and no level: it lasts until every target is cleared.
  Difficulty difficulty = Difficulty::Normal;
  DifficultyTiming timing;
  uint16_t targets = 0;
  if (!ipsc) {
    if (req.durationS < kMinDurationS || req.durationS > kMaxDurationS) return StartError::BadDuration;
    if (static_cast<uint8_t>(req.difficulty) >= kDifficultyCount) return StartError::BadDifficulty;
    difficulty = req.difficulty;
    timing = req.timing.targetsPerMin != 0 ? req.timing : settings_.difficulty[static_cast<uint8_t>(difficulty)];
    if (!timing.isValid()) return StartError::BadDifficulty;
    targets = targetCount(req.durationS, timing);
    if (targets == 0) return StartError::BadDuration;
  }

  const uint8_t playerCount = req.mode == GameMode::Duel ? 2 : 1;
  for (uint8_t p = 0; p < playerCount; ++p) {
    if (!validName(req.names[p])) return StartError::BadName;
  }
  uint8_t lanesUsed = 0;
  for (uint8_t l = 0; l < kLaneCount; ++l) {
    if (!req.useLane[l]) continue;
    ++lanesUsed;
    if ((req.zoneMask[l] & kAllZonesMask) == 0) return StartError::NoZones;
  }
  if (lanesUsed == 0) return StartError::NoLanes;
  if (ipsc) {
    // One target per zone in play, on every mannequin in play.
    for (uint8_t l = 0; l < kLaneCount; ++l) {
      if (req.useLane[l]) targets += zoneCount(req.zoneMask[l] & kAllZonesMask);
    }
  }
  if (req.mode == GameMode::Duel && lanesUsed < kLaneCount) return StartError::DuelNeedsBoth;
  // Duel plays only the zones both mannequins have, so both players shoot for the
  // same set of zones (and the same points) even though each draws its own order.
  const uint8_t duelMask = req.zoneMask[0] & req.zoneMask[1] & kAllZonesMask;
  if (req.mode == GameMode::Duel && duelMask == 0) return StartError::DuelNoCommonZone;

  mode_ = req.mode;
  difficulty_ = difficulty;
  timing_ = timing;
  // Hard always lights at random, in ranges that fit the pace this game was sold with
  // (the admin may have changed the level since the order was paid).
  random_ = !ipsc && difficulty == Difficulty::Hard;
  randomLights_ = settings_.hardRandom.fittedTo(timing);
  targetCount_ = targets;
  slotsLit_ = 0;
  // Spread the targets evenly over the whole game; never faster than the level's pace.
  slotMs_ = ipsc ? 0 : static_cast<uint32_t>(req.durationS) * 1000u / targets;
  sale_ = req.sale;
  durationS_ = ipsc ? 0 : req.durationS;
  // One break per magazine change the guns need (the most any player needs), spread
  // evenly over the targets. Players carry spare rounds (roundsFor) for misses.
  reloadBreaks_ = 0;
  if (!ipsc && settings_.reloadBreakMs > 0) {
    for (uint8_t p = 0; p < playerCount; ++p) {
      if (req.magRounds[p] == 0) continue;
      const uint16_t mags = magsFor(roundsFor(targets, false), req.magRounds[p]);
      reloadBreaks_ = static_cast<uint8_t>(std::max<uint16_t>(reloadBreaks_, std::min<uint16_t>(mags - 1, kMaxReloadBreaks)));
    }
  }
  reloadsDone_ = 0;
  reload_ = ReloadPhase::None;
  reloadFrom_ = 0;
  reloadEndsAt_ = 0;
  shotCount_ = 0;
  playerCount_ = playerCount;
  for (uint8_t p = 0; p < kMaxPlayers; ++p) {
    players_[p] = PlayerStats{};
    if (p < playerCount) players_[p].name = req.names[p];
  }

  // Solo: every mannequin draws its own zones. Duel: one draw lights the same zone on
  // both (see lightSlot), so both players get identical targets at the same moment.
  for (uint8_t l = 0; l < kLaneCount; ++l) {
    Lane& lane = lanes_[l];
    lane = Lane{};
    lane.inUse = req.useLane[l];
    lane.player = req.mode == GameMode::Duel ? l : 0;
    lane.zoneMask = req.mode == GameMode::Duel ? duelMask : req.zoneMask[l] & kAllZonesMask;
    lane.rng.reseed(req.seed * 2654435761u + l * 40503u);
  }
  paceRng_.reseed(req.seed);

  state_ = GameState::Countdown;
  ++run_;
  endsAt_ = 0;
  // The ready zone: the head if this mannequin plays it, else its first zone in play.
  for (uint8_t l = 0; l < kLaneCount; ++l) {
    const uint8_t mask = lanes_[l].zoneMask;
    readyZone_[l] = -1;
    for (uint8_t z = 0; z < kZoneCount && readyZone_[l] < 0; ++z) {
      if (mask & zoneBit(z)) readyZone_[l] = static_cast<int8_t>(z);
    }
  }
  readyMask_ = 0;
  waitReady_ = settings_.readyCheck && !ipsc;
  if (waitReady_) {
    countdownEndsAt_ = 0;
    showReady();
  } else {
    countdownEndsAt_ = nowMs + countdownMs();
    allLanesLeds(kCountdownLook);
  }
  bump();
  return StartError::None;
}

// Waiting for ready: each mannequin in play blinks its ready zone; a player who shot
// theirs sees it steady green.
void GameEngine::showReady() {
  allLanesLeds(kOff);
  for (uint8_t l = 0; l < kLaneCount; ++l) {
    if (!lanes_[l].inUse || readyZone_[l] < 0) continue;
    const bool ready = readyMask_ & zoneBit(l);
    listener_.setLaneLeds(l, zoneBit(static_cast<uint8_t>(readyZone_[l])), ready ? kReadyDoneLook : kReadyLook, LedColor::Off, 0);
  }
}

// A round on a ready zone. Duel: each player says ready on their own mannequin and the
// countdown waits for both. Solo: one player, so any mannequin's ready zone will do.
void GameEngine::readyHit(uint8_t l, uint8_t zone, uint32_t nowMs) {
  if (!lanes_[l].inUse || readyZone_[l] != static_cast<int8_t>(zone) || (readyMask_ & zoneBit(l))) return;
  readyMask_ |= zoneBit(l);
  bool all = true;
  for (uint8_t k = 0; k < kLaneCount; ++k) {
    if (lanes_[k].inUse && !(readyMask_ & zoneBit(k))) all = false;
  }
  if (mode_ != GameMode::Duel || all) {
    beginCountdown(nowMs);
    return;
  }
  showReady();
  bump();
}

// Break k (from 1) comes once k/(breaks+1) of the targets have been lit.
bool GameEngine::reloadDue() const {
  if (reloadsDone_ >= reloadBreaks_) return false;
  const uint32_t after = static_cast<uint32_t>(targetCount_) * (reloadsDone_ + 1u) / (reloadBreaks_ + 1u);
  return slotsLit_ >= after;
}

// The clock stops now (the next target was due); targets still lit play out first.
void GameEngine::startReload(uint32_t nowMs) {
  reload_ = ReloadPhase::Pending;
  reloadFrom_ = nowMs;
  bump();
}

// Back to the game: everything still to come moves on by the time the clock stood still,
// as on resume. The targets before the break are done, so no grace carries over it.
void GameEngine::endReload(uint32_t nowMs) {
  const uint32_t shift = nowMs - reloadFrom_;
  endsAt_ += shift;
  runStartMs_ += shift;
  nextLightAt_ += shift;
  for (Lane& lane : lanes_) {
    if (lane.inUse) lane.phaseEndsAt += shift;
  }
  reload_ = ReloadPhase::None;
  reloadEndsAt_ = 0;
  ++reloadsDone_;
  allLanesLeds(kOff);
  bump();
}

bool GameEngine::startCountdown(uint32_t nowMs) {
  if (!waitingReady()) return false;
  beginCountdown(nowMs);
  return true;
}

void GameEngine::beginCountdown(uint32_t nowMs) {
  waitReady_ = false;
  countdownEndsAt_ = nowMs + countdownMs();
  allLanesLeds(kCountdownLook);
  bump();
}

void GameEngine::stop(uint32_t nowMs) {
  if (isActive()) {
    finish(EndReason::Stopped, nowMs);
  } else if (state_ == GameState::Finished) {
    reset();
  }
}

void GameEngine::reset() {
  if (isActive()) return;
  state_ = GameState::Idle;
  shotCount_ = 0;
  for (Lane& lane : lanes_) lane = Lane{};
  bump();
}

void GameEngine::pause(uint32_t nowMs) {
  if (state_ != GameState::Running && state_ != GameState::Countdown) return;
  // A countdown that gets interrupted simply restarts on resume.
  pausedAt_ = nowMs;
  state_ = GameState::Paused;
  allLanesLeds(kPausedLook);
  bump();
}

bool GameEngine::resume(uint32_t nowMs) {
  if (state_ != GameState::Paused) return false;
  if (endsAt_ == 0) {
    // Paused before the start: still waiting for ready (who was ready stays ready), or
    // count down again.
    state_ = GameState::Countdown;
    if (waitReady_) {
      showReady();
    } else {
      countdownEndsAt_ = nowMs + countdownMs();
      allLanesLeds(kCountdownLook);
    }
    bump();
    return true;
  }

  const uint32_t shift = nowMs - pausedAt_;
  endsAt_ += shift;
  runStartMs_ += shift;
  nextLightAt_ += shift;
  if (reload_ != ReloadPhase::None) {
    reloadFrom_ += shift;
    if (reload_ == ReloadPhase::Break) reloadEndsAt_ += shift;
  }
  for (Lane& lane : lanes_) {
    if (!lane.inUse) continue;
    lane.phaseEndsAt += shift;
    for (LitTarget& t : lane.lit) {
      t.litAt += shift;
      t.endsAt += shift;
    }
    for (PreviousTarget& p : lane.prev) {
      p.changedAt += shift;
      p.litAt += shift;
    }
  }
  state_ = GameState::Running;
  allLanesLeds(reload_ == ReloadPhase::Break ? kReloadLook : kOff);
  for (uint8_t l = 0; l < kLaneCount; ++l) {
    const Lane& lane = lanes_[l];
    if (!lane.inUse) continue;
    if (mode_ == GameMode::Ipsc) {
      if (lane.litMask != 0) listener_.setLaneLeds(l, lane.litMask, kTargetLook, LedColor::Off, 0);
    } else if (lane.phase == LanePhase::Active && lane.litZones() != 0) {
      listener_.setLaneLeds(l, lane.litZones(), kTargetLook, LedColor::Off, 0);
    }
  }
  bump();
  return true;
}

void GameEngine::tick(uint32_t nowMs) {
  switch (state_) {
    case GameState::Countdown:
      if (waitReady_) break;  // the countdown begins with the ready shots (or staff)
      if (reached(nowMs, countdownEndsAt_)) {
        state_ = GameState::Running;
        runStartMs_ = nowMs;
        allLanesLeds(kOff);
        if (mode_ == GameMode::Ipsc) {
          // The start signal: every target lights at once and the clock runs.
          endsAt_ = nowMs + kIpscMaxMs;
          lightAllIpsc();
        } else {
          endsAt_ = nowMs + static_cast<uint32_t>(durationS_) * 1000u;
          for (uint8_t l = 0; l < kLaneCount; ++l) {
            if (lanes_[l].inUse) enterGap(l);
          }
          if (random_) {
            scheduleRandom(nowMs - kMinGapMs);  // as if a turn had just gone out
          } else {
            scheduleSlot();
          }
        }
        bump();
      }
      break;

    case GameState::Running:
      if (reload_ == ReloadPhase::Break) {
        if (reached(nowMs, reloadEndsAt_)) endReload(nowMs);
        break;
      }
      if (reached(clockAt(nowMs), endsAt_)) {
        // IPSC's limit is only a safety net: a run that hits it was not completed.
        finish(mode_ == GameMode::Ipsc ? EndReason::Stopped : EndReason::Finished, nowMs);
        return;
      }
      if (mode_ == GameMode::Ipsc) break;  // targets go out only when shot
      for (uint8_t l = 0; l < kLaneCount; ++l) {
        Lane& lane = lanes_[l];
        if (!lane.inUse) continue;
        if (lane.phase == LanePhase::Active) {
          // Each lit target goes out on its own time (two at once may not go out together).
          for (uint8_t k = 0; k < kMaxLitAtOnce; ++k) {
            if (lane.lit[k].zone >= 0 && reached(nowMs, lane.lit[k].endsAt)) expireTarget(l, k, nowMs);
          }
          continue;
        }
        if (!reached(nowMs, lane.phaseEndsAt)) continue;
        switch (lane.phase) {
          case LanePhase::Active:
            break;
          case LanePhase::FeedbackHit:
          case LanePhase::FeedbackMiss:
            enterGap(l);
            break;
          case LanePhase::Gap:       // waits for the next slot, see lightSlot
          case LanePhase::Inactive:
            break;
        }
      }
      if (reload_ == ReloadPhase::Pending) {
        // The last targets before the break go out on their own time; then the break.
        bool lit = false;
        for (const Lane& lane : lanes_) lit = lit || (lane.inUse && lane.phase == LanePhase::Active);
        if (!lit) {
          reload_ = ReloadPhase::Break;
          reloadEndsAt_ = nowMs + settings_.reloadBreakMs;
          allLanesLeds(kReloadLook);
          bump();
        }
        break;
      }
      if (slotsLit_ < targetCount_ && reached(nowMs, nextLightAt_) && reloadDue()) {
        startReload(nowMs);
        break;
      }
      if (slotsLit_ < targetCount_ && reached(nowMs, nextLightAt_)) {
        if (random_) {
          lightRandom(nowMs);
        } else {
          lightSlot(nowMs);
        }
      }
      break;

    case GameState::Idle:
    case GameState::Paused:
    case GameState::Finished:
      break;
  }
}

void GameEngine::onHit(uint8_t laneIndex, uint8_t zone, uint32_t hitMs, uint32_t nowMs) {
  if (laneIndex >= kLaneCount || zone >= kZoneCount) return;
  if (waitingReady()) return readyHit(laneIndex, zone, nowMs);
  if (state_ != GameState::Running) return;
  // Changing magazines: rounds fired to clear or check a gun don't count either way.
  if (reload_ == ReloadPhase::Break) return;
  Lane& lane = lanes_[laneIndex];
  if (!lane.inUse) return;
  // A zone this mannequin doesn't use (no piezo wired, or switched off by the admin)
  // can only report noise: it neither scores nor counts as a wrong shot.
  if ((lane.zoneMask & zoneBit(zone)) == 0) return;
  if (mode_ == GameMode::Ipsc) return ipscHit(laneIndex, zone, hitMs);

  if (lane.phase == LanePhase::Active) {
    for (uint8_t k = 0; k < kMaxLitAtOnce; ++k) {
      const LitTarget& t = lane.lit[k];
      if (t.zone != static_cast<int8_t>(zone)) continue;
      if (static_cast<int32_t>(hitMs - t.litAt) < 0) {
        // Struck while the zone was still dark; only the report came after it lit. A
        // wrong shot like any other on a dark zone, and the target stays lit.
        scoreWrong(laneIndex, zone);
        bump();
        return;
      }
      const uint32_t rt = hitMs - t.litAt;
      scoreHit(laneIndex, zone, rt, false);
      targetDone(laneIndex, k, nowMs, true);
      return;
    }
  }

  PreviousTarget& prev = lane.prev[zone];
  if (prev.valid) {
    const int32_t sinceChange = static_cast<int32_t>(hitMs - prev.changedAt);
    if (prev.wasMiss && sinceChange <= static_cast<int32_t>(settings_.graceMs)) {
      // The BB was in flight when the target timed out: turn the miss into a hit.
      PlayerStats& stats = players_[lane.player];
      if (stats.misses > 0) --stats.misses;
      const uint32_t rt = static_cast<int32_t>(hitMs - prev.litAt) > 0 ? hitMs - prev.litAt : 0;
      scoreHit(laneIndex, zone, rt, true);
      prev.wasMiss = false;
      laneZoneOff(laneIndex, zoneBit(zone), LedColor::Blue, settings_.feedbackHitMs);
      bump();
      return;
    }
    if (!prev.wasMiss &&
        static_cast<int32_t>(nowMs - prev.changedAt) <=
            static_cast<int32_t>(settings_.feedbackHitMs + settings_.graceMs)) {
      // Follow-up rounds of a burst on a zone that was just scored: neither reward nor punish.
      return;
    }
  }

  scoreWrong(laneIndex, zone);
  laneZoneOff(laneIndex, zoneBit(zone), LedColor::Red, settings_.wrongFlashMs);
  bump();
}

GameSnapshot GameEngine::snapshot(uint32_t nowMs) const {
  GameSnapshot s;
  s.state = state_;
  s.mode = mode_;
  s.difficulty = difficulty_;
  s.durationS = durationS_;
  s.countdownEndsAt = countdownEndsAt_;
  s.reloadBreaks = reloadBreaks_;
  s.reloadsDone = reloadsDone_;
  if (state_ == GameState::Running || state_ == GameState::Paused) {
    s.reload = reload_;
    s.reloadEndsAt = reload_ == ReloadPhase::Break ? reloadEndsAt_ : 0;
  }
  s.waitingReady = (state_ == GameState::Countdown || state_ == GameState::Paused) && endsAt_ == 0 && waitReady_;
  s.readyMask = readyMask_;
  s.endsAt = endsAt_;
  s.playerCount = playerCount_;
  s.targets = targetCount_;
  s.targetsShown = slotsLit_;
  s.players = players_;
  s.revision = revision_;
  s.run = run_;
  if (mode_ == GameMode::Ipsc) {
    s.startedAt = runStartMs_;
    if (state_ == GameState::Running) {
      s.elapsedMs = nowMs - runStartMs_;
    } else if (state_ == GameState::Paused && endsAt_ != 0) {
      s.elapsedMs = pausedAt_ - runStartMs_;
    } else if (state_ == GameState::Finished) {
      s.elapsedMs = lastResult_.elapsedMs;
    }
  }

  switch (state_) {
    case GameState::Countdown:
      s.remainingMs = static_cast<uint32_t>(durationS_) * 1000u;
      break;
    case GameState::Running:
      s.remainingMs = reached(clockAt(nowMs), endsAt_) ? 0 : endsAt_ - clockAt(nowMs);
      break;
    case GameState::Paused:
      s.remainingMs = endsAt_ == 0 ? static_cast<uint32_t>(durationS_) * 1000u
                                   : (reached(clockAt(pausedAt_), endsAt_) ? 0 : endsAt_ - clockAt(pausedAt_));
      break;
    default:
      s.remainingMs = 0;
  }

  for (uint8_t l = 0; l < kLaneCount; ++l) {
    s.lanes[l].inUse = lanes_[l].inUse;
    s.lanes[l].phase = lanes_[l].phase;
    s.lanes[l].target = mode_ == GameMode::Ipsc ? -1 : lanes_[l].firstLit();
    s.lanes[l].player = lanes_[l].player;
    s.lanes[l].tapMask = lanes_[l].tapMask;
    s.lanes[l].readyZone = s.waitingReady && lanes_[l].inUse ? readyZone_[l] : -1;
    s.lanes[l].litMask = mode_ == GameMode::Ipsc ? lanes_[l].litMask
                         : lanes_[l].phase == LanePhase::Active ? lanes_[l].litZones() : 0;
  }
  return s;
}

void GameEngine::enterGap(uint8_t l) {
  Lane& lane = lanes_[l];
  lane.phase = LanePhase::Gap;
  lane.lit = {};
  bump();
}

void GameEngine::scheduleSlot() {
  // The light comes on somewhere in the first part of the slot, so players can't
  // count the beat, yet it always goes out kMinGapMs before the next slot begins.
  const uint32_t slotStart = runStartMs_ + static_cast<uint32_t>(slotsLit_) * slotMs_;
  const uint32_t latest = slotMs_ - timing_.activeMs - kMinGapMs;  // isValid() keeps this >= 0
  nextLightAt_ = slotStart + paceRng_.range(0, latest);
}

void GameEngine::lightSlot(uint32_t nowMs) {
  if (mode_ == GameMode::Duel) {
    // One target per player, lit together on the same zone and for the same time, so
    // both race for exactly the same targets. Both lanes share the zone mask and the
    // previous zone, so the first lane's draw is valid for both.
    int8_t zone = -1;
    for (uint8_t l = 0; l < kLaneCount; ++l) {
      if (!lanes_[l].inUse) continue;
      if (zone < 0) zone = static_cast<int8_t>(pickZone(lanes_[l]));
      enterActive(l, static_cast<uint8_t>(zone), nowMs, timing().activeMs);
    }
  } else {
    // One player: one target at a time, on any mannequin in play.
    uint8_t inUse[kLaneCount];
    uint8_t n = 0;
    for (uint8_t l = 0; l < kLaneCount; ++l) {
      if (lanes_[l].inUse) inUse[n++] = l;
    }
    if (n > 0) {
      const uint8_t l = inUse[paceRng_.next() % n];
      enterActive(l, pickZone(lanes_[l]), nowMs, timing().activeMs);
    }
  }
  ++slotsLit_;
  scheduleSlot();
}

void GameEngine::lightRandom(uint32_t nowMs) {
  const RandomLights& r = randomLights_;
  const uint32_t left = static_cast<uint32_t>(targetCount_ - slotsLit_);
  uint8_t inUse[kLaneCount];
  uint8_t n = 0;
  for (uint8_t l = 0; l < kLaneCount; ++l) {
    if (lanes_[l].inUse) inUse[n++] = l;
  }
  if (n == 0) return;
  // Places a target can light: in a duel one lane stands for both (same zones on each).
  uint8_t places = 0;
  for (uint8_t i = 0; i < (mode_ == GameMode::Duel ? 1 : n); ++i) places += zoneCount(lanes_[inUse[i]].zoneMask);
  const bool pair = left >= 2 && places >= 2 && paceRng_.range(0, 99) < r.pairPct;
  const auto litFor = [&]() { return pair ? paceRng_.range(r.pairMinMs, r.pairMaxMs()) : paceRng_.range(r.minMs, r.maxMs); };
  const uint32_t first = litFor();
  const uint32_t second = pair ? litFor() : 0;

  if (mode_ == GameMode::Duel) {
    // Both players get the same zones for the same times, so they race on equal terms.
    Lane& lead = lanes_[inUse[0]];
    const uint8_t a = pickZone(lead);
    const int8_t b = pair ? static_cast<int8_t>(pickZone(lead, static_cast<int8_t>(a))) : -1;
    for (uint8_t i = 0; i < n; ++i) {
      enterActive(inUse[i], a, nowMs, first);
      if (b >= 0) enterActive(inUse[i], static_cast<uint8_t>(b), nowMs, second);
    }
  } else {
    // One player: the two targets may share a mannequin or be one on each.
    const uint8_t la = inUse[paceRng_.next() % n];
    const uint8_t a = pickZone(lanes_[la]);
    enterActive(la, a, nowMs, first);
    if (pair) {
      uint8_t lb = inUse[paceRng_.next() % n];
      // This mannequin has no other zone: the second goes on the other one.
      if (lb == la && zoneCount(lanes_[la].zoneMask) < 2) lb = inUse[0] == la ? inUse[1] : inUse[0];
      enterActive(lb, pickZone(lanes_[lb], lb == la ? static_cast<int8_t>(a) : -1), nowMs, second);
    }
  }
  slotsLit_ = static_cast<uint16_t>(slotsLit_ + (pair ? 2 : 1));
  // Plan the next turn from when this one was due, not from this (late) tick: else every
  // late tick pushes all later turns back and, with ranges at the pace's limit, the last
  // paid target no longer fits. A tick's lateness only trims this one dark spell, as on
  // the fixed levels; a long stall is taken from now so turns can never overlap.
  const uint32_t late = nowMs - nextLightAt_;
  const uint32_t dueAt = late <= kMaxCatchUpMs ? nextLightAt_ : nowMs;
  scheduleRandom(dueAt + (first > second ? first : second));
}

// The next turn of random lights: at least kMinGapMs after this one is out, plus a random
// wait taken from the time to spare. What is kept back always fits the targets still to
// come at their slowest (RandomLights::perTargetMs), so the game never runs out of time.
void GameEngine::scheduleRandom(uint32_t turnOutAt) {
  const uint32_t left = static_cast<uint32_t>(targetCount_ - slotsLit_);
  const uint32_t earliest = turnOutAt + kMinGapMs;
  if (left == 0) return;
  const int64_t spare = static_cast<int64_t>(static_cast<int32_t>(endsAt_ - earliest)) -
                        static_cast<int64_t>(left) * randomLights_.perTargetMs();
  uint32_t wait = 0;
  if (spare > 0) {
    // Turns still to come (a pair is two targets): spread the spare time over them.
    const uint32_t turns = left * 100u / (100u + randomLights_.pairPct);
    const int64_t share = turns > 1 ? spare * 2 / turns : spare;
    wait = paceRng_.range(0, static_cast<uint32_t>(share < spare ? share : spare));
  }
  nextLightAt_ = earliest + wait;
}

// avoid: a zone already lit this turn (the second of two), never picked again.
uint8_t GameEngine::pickZone(Lane& lane, int8_t avoid) {
  uint8_t mask = lane.zoneMask;
  if (avoid >= 0) mask &= static_cast<uint8_t>(~zoneBit(static_cast<uint8_t>(avoid)));
  // With three or more zones the last one is skipped so the light visibly moves.
  // With two, skipping it would make the order a fixed A, B, A, B that players can
  // predict, so either zone may come next.
  const bool skipPrevious = zoneCount(mask) >= 3 && lane.lastZone >= 0;

  uint8_t candidates[kZoneCount];
  uint8_t count = 0;
  for (uint8_t z = 0; z < kZoneCount; ++z) {
    if ((mask & zoneBit(z)) == 0) continue;
    if (skipPrevious && lane.lastZone == static_cast<int8_t>(z)) continue;
    candidates[count++] = z;
  }
  if (count == 0) return static_cast<uint8_t>(lane.lastZone < 0 ? 0 : lane.lastZone);  // callers make sure there is a zone
  return candidates[lane.rng.next() % count];
}

void GameEngine::enterActive(uint8_t l, uint8_t zone, uint32_t nowMs, uint32_t litMs) {
  Lane& lane = lanes_[l];
  for (LitTarget& t : lane.lit) {
    if (t.zone >= 0) continue;
    t = LitTarget{static_cast<int8_t>(zone), nowMs, nowMs + litMs};
    lane.phase = LanePhase::Active;
    lane.lastZone = static_cast<int8_t>(zone);
    listener_.setLaneLeds(l, zoneBit(zone), kTargetLook, LedColor::Off, 0);
    bump();
    return;
  }
}

// A lit target was hit or went out. The lane shows feedback once its last one is done.
void GameEngine::targetDone(uint8_t l, uint8_t slot, uint32_t nowMs, bool hit) {
  Lane& lane = lanes_[l];
  const LitTarget t = lane.lit[slot];
  const uint8_t zone = static_cast<uint8_t>(t.zone);
  lane.lit[slot] = LitTarget{};
  lane.prev[zone] = PreviousTarget{true, t.litAt, nowMs, !hit};
  if (hit) {
    laneZoneOff(l, zoneBit(zone), LedColor::Blue, settings_.feedbackHitMs);
  } else {
    laneZoneOff(l, zoneBit(zone), LedColor::Off, 0);
  }
  if (lane.litZones() == 0) {
    lane.phase = hit ? LanePhase::FeedbackHit : LanePhase::FeedbackMiss;
    lane.phaseEndsAt = nowMs + (hit ? settings_.feedbackHitMs : settings_.feedbackMissMs);
  }
  bump();
}

void GameEngine::expireTarget(uint8_t l, uint8_t slot, uint32_t nowMs) {
  Lane& lane = lanes_[l];
  const uint8_t zone = static_cast<uint8_t>(lane.lit[slot].zone);
  PlayerStats& stats = players_[lane.player];
  ++stats.misses;
  targetDone(l, slot, nowMs, false);

  GameEvent ev;
  ev.kind = EventKind::Miss;
  ev.lane = l;
  ev.zone = zone;
  ev.player = lane.player;
  listener_.onGameEvent(ev);
  bump();
}

void GameEngine::scoreHit(uint8_t l, uint8_t zone, uint32_t rtMs, bool late) {
  const Lane& lane = lanes_[l];
  PlayerStats& stats = players_[lane.player];
  const int16_t points = settings_.zonePoints[zone];
  stats.score += points;
  ++stats.hits;
  ++stats.zoneHits[zone];
  stats.zonePoints[zone] += points;
  stats.rtSumMs += rtMs;
  if (stats.hits == 1 || rtMs < stats.rtBestMs) stats.rtBestMs = rtMs;

  GameEvent ev;
  ev.kind = EventKind::Hit;
  ev.lane = l;
  ev.zone = zone;
  ev.player = lane.player;
  ev.points = points;
  ev.rtMs = rtMs;
  ev.late = late;
  listener_.onGameEvent(ev);
}

void GameEngine::scoreWrong(uint8_t l, uint8_t zone) {
  const Lane& lane = lanes_[l];
  PlayerStats& stats = players_[lane.player];
  const int16_t penalty = settings_.wrongPenalty;
  stats.score -= penalty;
  ++stats.wrong;

  GameEvent ev;
  ev.kind = EventKind::Wrong;
  ev.lane = l;
  ev.zone = zone;
  ev.player = lane.player;
  ev.points = static_cast<int16_t>(-penalty);
  listener_.onGameEvent(ev);
}

void GameEngine::lightAllIpsc() {
  for (uint8_t l = 0; l < kLaneCount; ++l) {
    Lane& lane = lanes_[l];
    if (!lane.inUse) continue;
    lane.phase = LanePhase::Active;
    lane.lit = {};
    lane.litMask = lane.zoneMask;
    lane.tapMask = 0;
    listener_.setLaneLeds(l, lane.litMask, kTargetLook, LedColor::Off, 0);
  }
}

void GameEngine::ipscHit(uint8_t l, uint8_t zone, uint32_t hitMs) {
  Lane& lane = lanes_[l];
  const uint8_t bit = zoneBit(zone);
  // A target that is already out: extra rounds neither count nor punish.
  if ((lane.litMask & bit) == 0) return;
  // Struck before the start signal, reported after it.
  if (static_cast<int32_t>(hitMs - runStartMs_) < 0) return;

  const bool second = (lane.tapMask & bit) != 0;
  const uint32_t at = hitMs - runStartMs_;
  if (shotCount_ < kMaxIpscShots) shots_[shotCount_++] = IpscShot{l, zone, static_cast<uint8_t>(second ? 2 : 1), at};

  GameEvent ev;
  ev.kind = second ? EventKind::Hit : EventKind::Tap;
  ev.lane = l;
  ev.zone = zone;
  ev.player = lane.player;
  ev.atMs = at;
  if (!second) {
    // First round: acknowledge it and keep the target lit for the second.
    lane.tapMask |= bit;
    listener_.setLaneLeds(l, bit, kTargetLook, LedColor::Blue, kTapFlashMs);
    listener_.onGameEvent(ev);
    bump();
    return;
  }

  lane.tapMask &= static_cast<uint8_t>(~bit);
  lane.litMask &= static_cast<uint8_t>(~bit);
  if (lane.litMask == 0) lane.phase = LanePhase::Gap;
  PlayerStats& stats = players_[lane.player];
  ++stats.hits;
  ++stats.zoneHits[zone];
  ++slotsLit_;  // cleared so far
  laneZoneOff(l, bit, LedColor::Blue, settings_.feedbackHitMs);
  listener_.onGameEvent(ev);
  bump();
  if (slotsLit_ >= targetCount_) finish(EndReason::Finished, hitMs);
}

uint32_t GameEngine::lastShotMs() const {
  // Rounds from the two mannequins can arrive slightly out of order: take the latest.
  uint32_t last = 0;
  for (uint8_t i = 0; i < shotCount_; ++i) last = shots_[i].atMs > last ? shots_[i].atMs : last;
  return last;
}

void GameEngine::finish(EndReason reason, uint32_t nowMs) {
  (void)nowMs;
  waitReady_ = false;
  reload_ = ReloadPhase::None;
  if (reason == EndReason::Finished) {
    allLanesLeds(kOff, LedColor::White, static_cast<uint16_t>(settings_.finishFlashMs));
  } else {
    allLanesLeds(kOff);
  }
  for (Lane& lane : lanes_) {
    lane.phase = LanePhase::Inactive;
    lane.lit = {};
  }

  GameResult r;
  r.mode = mode_;
  r.difficulty = difficulty_;
  r.durationS = durationS_;
  r.reason = reason;
  r.playerCount = playerCount_;
  r.targets = targetCount_;
  r.targetsShown = slotsLit_;
  r.players = players_;
  r.winner = -1;
  r.sale = sale_;
  if (mode_ == GameMode::Ipsc) {
    r.elapsedMs = lastShotMs();
    r.shotCount = shotCount_;
    r.shots = shots_;
    r.players[0].misses = static_cast<uint16_t>(targetCount_ - slotsLit_);  // targets left standing
  }
  if (mode_ == GameMode::Duel) {
    const PlayerStats& a = players_[0];
    const PlayerStats& b = players_[1];
    if (a.score != b.score) {
      r.winner = a.score > b.score ? 0 : 1;
    } else if (a.hits != b.hits) {
      r.winner = a.hits > b.hits ? 0 : 1;
    }
  }

  state_ = GameState::Finished;
  lastResult_ = r;
  bump();
  listener_.onGameFinished(r);
}

void GameEngine::allLanesLeds(const LedSteady& steady, LedColor flash, uint16_t flashMs) {
  for (uint8_t l = 0; l < kLaneCount; ++l) {
    const Lane& lane = lanes_[l];
    if (!lane.inUse) continue;
    // Only the zones in play blink; the unused ones stay dark so players aren't misled.
    listener_.setLaneLeds(l, lane.zoneMask, steady, flash, flashMs);
    const uint8_t unused = kAllZonesMask & static_cast<uint8_t>(~lane.zoneMask);
    if (unused != 0) listener_.setLaneLeds(l, unused, kOff, LedColor::Off, 0);
  }
}

void GameEngine::laneZoneOff(uint8_t l, uint8_t zoneMask, LedColor flash, uint32_t flashMs) {
  listener_.setLaneLeds(l, zoneMask, kOff, flash, static_cast<uint16_t>(flashMs));
}

const char* toString(GameState s) {
  switch (s) {
    case GameState::Idle: return "idle";
    case GameState::Countdown: return "countdown";
    case GameState::Running: return "running";
    case GameState::Paused: return "paused";
    case GameState::Finished: return "finished";
  }
  return "?";
}

const char* toString(GameMode m) {
  switch (m) {
    case GameMode::Solo: return "solo";
    case GameMode::Duel: return "duel";
    case GameMode::Ipsc: return "ipsc";
  }
  return "?";
}

const char* toString(Difficulty d) {
  switch (d) {
    case Difficulty::Easy: return "easy";
    case Difficulty::Normal: return "normal";
    case Difficulty::Hard: return "hard";
  }
  return "?";
}

const char* toString(LanePhase p) {
  switch (p) {
    case LanePhase::Inactive: return "inactive";
    case LanePhase::Gap: return "gap";
    case LanePhase::Active: return "active";
    case LanePhase::FeedbackHit: return "feedback_hit";
    case LanePhase::FeedbackMiss: return "feedback_miss";
  }
  return "?";
}

const char* toString(EventKind k) {
  switch (k) {
    case EventKind::Hit: return "hit";
    case EventKind::Miss: return "miss";
    case EventKind::Wrong: return "wrong";
    case EventKind::Tap: return "tap";
  }
  return "?";
}

const char* toString(EndReason r) { return r == EndReason::Stopped ? "stopped" : "finished"; }

const char* toString(StartError e) {
  switch (e) {
    case StartError::None: return "none";
    case StartError::Busy: return "busy";
    case StartError::BadMode: return "bad_mode";
    case StartError::BadDuration: return "bad_duration";
    case StartError::BadDifficulty: return "bad_difficulty";
    case StartError::BadName: return "bad_name";
    case StartError::NoZones: return "no_zones";
    case StartError::NoLanes: return "no_lanes";
    case StartError::DuelNeedsBoth: return "duel_needs_both";
    case StartError::DuelNoCommonZone: return "duel_no_common_zone";
  }
  return "?";
}

}  // namespace tr::game
