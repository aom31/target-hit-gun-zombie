/* In-browser stand-in for the hub, used by `index.html?demo`.
 *
 * Speaks the same WebSocket message protocol as src/hub (messages.cpp) and
 * runs a JavaScript port of lib/game/game_engine.cpp, so the whole phone UI
 * can be built and tested on a laptop before any hardware exists.
 * Not deployed to the hub (tools/build_web.py skips it).
 */
(() => {
  'use strict';

  const ZONES = 5;
  const LANES = 2;
  const t = (th, vars) => (window.I18N ? window.I18N.t(th, vars) : th);
  const DIFF_KEYS = ['easy', 'normal', 'hard'];
  const now = () => performance.now();
  const rand = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));

  function create({ toast }) {
    const settings = {
      schema: 1,
      wifi: { ssid: 'TARGET-RANGE', password: 'targetrange', channel: 1 },
      game: {
        zone_points: [5, 2, 3, 4, 4],
        wrong_penalty: 0,
        grace_ms: 150,
        countdown_ms: 5000,
        difficulty: [
          { active_ms: 4000, gap_min_ms: 1500, gap_max_ms: 2500 },
          { active_ms: 2500, gap_min_ms: 1000, gap_max_ms: 1800 },
          { active_ms: 1500, gap_min_ms: 1000, gap_max_ms: 1400 },
        ],
      },
      // Demo shows the paid flow: staff PIN 1234 confirms payment.
      pricing: {
        enabled: true,
        durations_s: [30, 60, 90, 120],
        trial_s: 30,
        trial_price: 50,
        promptpay: '0812345678', // sample number for the demo QR
        payee: 'สนามยิงเป้า (ตัวอย่าง)',
        guns: [
          { name: 'AR GBB', kind: 'long', note: 'ต้องเปลี่ยนแม็ก', prices: [100, 150, 200, 250] },
          { name: 'AR AEG', kind: 'electric', note: 'ปืนไฟฟ้า ไม่ต้องเปลี่ยนแม็ก', prices: [80, 120, 160, 200] },
          { name: 'ปืนสั้น GBB', kind: 'short', note: 'ต้องเปลี่ยนแม็ก', prices: [60, 100, 140, 180] },
        ],
      },
      hardware: { lockout_ms: 60, arbiter_ms: 8, brightness: 255, color_order: 'RGB', led_khz: 800, volume: 25, hit_tracks: 5 },
      nodes: [
        { threshold: [300, 300, 300, 300, 300], zones_enabled: 31 },
        { threshold: [300, 300, 300, 300, 300], zones_enabled: 31 },
      ],
    };
    const timing = { countdown: 5000, feedbackHit: 300, feedbackMiss: 150 };
    const online = [true, true];
    const tuning = [false, false];
    let pin = '1234';
    let admin = false;
    let listener = () => {};
    let bot = false;
    let rev = 1;
    let lastSent = 0;
    let lastSentRev = 0;
    const history = sampleHistory();

    // ---------------------------------------------------------------- engine (port of GameEngine)

    const g = {
      state: 'idle', mode: 1, difficulty: 1, duration: 60,
      countdownEndsAt: 0, endsAt: 0, pausedAt: 0,
      players: [], lanes: [], last: null,
    };

    const emit = (m) => setTimeout(() => listener(m), 0);
    const diff = () => settings.game.difficulty[g.difficulty];
    const newPlayer = (name) => ({
      name, score: 0, hits: 0, misses: 0, wrong: 0, rtSum: 0, rtBest: 0,
      zoneHits: [0, 0, 0, 0, 0], zonePoints: [0, 0, 0, 0, 0],
    });

    function playerJson(p) {
      const shots = p.hits + p.wrong;
      return {
        name: p.name, score: p.score, hits: p.hits, misses: p.misses, wrong: p.wrong,
        accuracy_pct: shots ? Math.round((p.hits / shots) * 100) : 0,
        rt_avg_ms: p.hits ? Math.round(p.rtSum / p.hits) : 0,
        rt_best_ms: p.rtBest,
        zone_hits: [...p.zoneHits], zone_points: [...p.zonePoints],
      };
    }

    // Prices a start/order command like the hub (src/hub/app.cpp priceRequest).
    // Returns the frozen game request, or null after replying with the reason.
    function priceRequest(cmd) {
      const mode = cmd.mode === 2 ? 2 : cmd.mode === 3 ? 3 : 1;
      const count = mode === 2 ? 2 : 1;
      const pr = settings.pricing;
      const trial = pr.enabled && !!cmd.trial;
      const guns = cmd.guns ?? [];
      const column = pr.durations_s.indexOf(cmd.duration_s);
      if (!trial && column < 0) return error('bad_duration', 'เวลาเล่นนี้ไม่มีในรายการราคา'), null;
      if (pr.guns.length && Array.from({ length: count }, (_, i) => guns[i]).some((gi) => !(gi >= 0 && gi < pr.guns.length))) {
        return error('no_gun', 'เลือกปืนก่อนเริ่มเกม'), null;
      }
      const each = Array.from({ length: count }, (_, i) => (trial ? pr.trial_price : pr.guns[guns[i]]?.prices[column] ?? 0));
      // Players: guest names, or { member, token } (port of the hub's priceRequest).
      const names = [];
      const memberIds = [];
      for (let i = 0; i < count; i++) {
        const p = (cmd.players ?? [])[i];
        if (p && typeof p === 'object') {
          const m = members.find((x) => x.id === p.member && x.token === p.token);
          if (!m) return error('member_token', 'บัญชีสมาชิกในเครื่องนี้หมดอายุ เข้าสู่ระบบใหม่'), null;
          if (memberIds.includes(m.id)) return error('member_twice', 'ผู้เล่นทั้งสองเป็นสมาชิกคนเดียวกันไม่ได้'), null;
          names.push(m.name);
          memberIds.push(m.id);
          continue;
        }
        const name = String(p ?? '').trim().replace(/\s+/g, ' ').slice(0, 16);
        if (!name) return error('no_name', 'กรอกชื่อผู้เล่นก่อนเริ่มเกม'), null;
        if (members.some((x) => nameKey(x.name) === nameKey(name))) {
          return error('member_name', `ชื่อ "${name}" เป็นชื่อสมาชิก เข้าสู่ระบบสมาชิกหรือใช้ชื่ออื่น`), null;
        }
        names.push(name);
        memberIds.push(0);
      }
      return {
        memberIds,
        mode,
        count,
        difficulty: mode === 3 ? 2 : Math.min(2, Math.max(0, cmd.difficulty ?? 1)),
        duration: trial ? pr.trial_s : cmd.duration_s ?? 60,
        names,
        sale: {
          charged: pr.enabled, trial,
          price: pr.enabled ? each.reduce((a, b) => a + b, 0) : 0,
          each: pr.enabled ? each : each.map(() => 0),
          guns: Array.from({ length: count }, (_, i) => pr.guns[guns[i]]?.name ?? ''),
        },
      };
    }

    function start(cmd) {
      if (['countdown', 'running', 'paused'].includes(g.state)) return error('busy', 'มีเกมกำลังเล่นอยู่');
      if (!online.every(Boolean)) return error('node_offline', `หุ่น ${online.indexOf(false) + 1} ยังไม่ออนไลน์`);
      let req;
      if (cmd.order != null) {
        const o = orders.find((x) => x.id === cmd.order);
        if (!o) return error('order_gone', 'ไม่พบรายการนี้ (ถูกยกเลิกหรือหมดเวลา)');
        if (!admin && cmd.token !== o.token) return error('order_token', 'เริ่มเกมได้จากเครื่องที่สั่งรายการนี้เท่านั้น');
        if (!o.paid) return error('order_unpaid', 'รอพนักงานยืนยันการรับเงินก่อน');
        req = o.req;
        orders.splice(orders.indexOf(o), 1);
        emitOrders();
      } else {
        req = priceRequest(cmd);
        if (!req) return;
        if (settings.pricing.enabled && !admin && cmd.pin !== pin) {
          return error('payment_required', 'ชำระเงินที่หน้าชำระเงินก่อน หรือให้พนักงานเริ่มเกม');
        }
      }
      g.sale = req.sale;
      g.memberIds = req.memberIds;
      g.mode = req.mode;
      g.difficulty = req.difficulty;
      g.duration = req.duration;
      g.players = req.names.map(newPlayer);
      g.lanes = Array.from({ length: LANES }, (_, l) => ({
        player: g.mode === 2 ? l : 0, phase: 'inactive', target: -1, litAt: 0, phaseEndsAt: 0, prev: null,
        mask: settings.nodes[l].zones_enabled, botAt: 0, botZone: -1,
      }));
      // Duel fairness: both lanes draw from the same pre-made sequence.
      g.sequence = [];
      g.state = 'countdown';
      g.countdownEndsAt = now() + timing.countdown;
      g.endsAt = 0;
      rev++;
    }

    // ---------------------------------------------------------------- members (port of the hub's)

    const members = [];
    const nameKey = (n) => String(n).trim().replace(/\s+/g, ' ').toLowerCase();
    const fails = new Map();
    const memberMsg = (m) => ({ t: 'member', member: { id: m.id, name: m.name, token: m.token, key: m.key } });
    const newToken = () => Math.random().toString(16).slice(2, 18);
    function memberCommand(cmd) {
      const find = () => members.find((x) => x.id === cmd.id && x.token === cmd.token);
      switch (cmd.t) {
        case 'member_register': {
          const name = String(cmd.name ?? '').trim().replace(/\s+/g, ' ');
          if (!cmd.consent) return error('consent', 'ติ๊กยินยอมให้เก็บข้อมูลก่อนสมัครสมาชิก');
          if (!name || name.length > 16) return error('member_name', 'กรอกชื่อ (ไม่เกิน 16 ตัวอักษร)');
          if (!/^\d{4}$/.test(cmd.pin ?? '')) return error('member_pin', 'PIN ต้องเป็นตัวเลข 4 หลัก');
          if (members.some((x) => nameKey(x.name) === nameKey(name))) return error('member_taken', 'ชื่อนี้มีสมาชิกใช้แล้ว ใช้ชื่ออื่น หรือเข้าสู่ระบบ');
          const m = { id: members.length + 1, name, pin: cmd.pin, last4: cmd.last4 ?? '', ts: Date.now(), token: newToken(),
            key: Array.from({ length: 32 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('') };
          members.push(m);
          emit(memberMsg(m));
          return ok('member_register', `สมัครสมาชิกแล้ว ยินดีต้อนรับ ${m.name}`);
        }
        case 'member_login': {
          const k = nameKey(cmd.name ?? '');
          const f = fails.get(k) ?? { n: 0, until: 0 };
          if (f.until > Date.now()) return error('member_locked', 'ใส่ PIN ผิดหลายครั้ง รอ 5 นาทีแล้วลองใหม่ หรือให้พนักงานรีเซ็ต PIN');
          const m = members.find((x) => nameKey(x.name) === k);
          if (!m || m.pin !== cmd.pin) {
            f.n += 1;
            if (f.n >= 5) Object.assign(f, { n: 0, until: Date.now() + 5 * 60 * 1000 });
            fails.set(k, f);
            return error('member_login', 'ชื่อหรือ PIN ไม่ถูกต้อง');
          }
          fails.delete(k);
          return emit(memberMsg(m));
        }
        case 'member_check': {
          const m = find();
          return emit(m ? memberMsg(m) : { t: 'member_invalid', id: cmd.id });
        }
        case 'member_delete': {
          const m = find();
          if (m) members.splice(members.indexOf(m), 1);
          emit({ t: 'member_invalid', id: cmd.id });
          return m && ok('member_delete', 'ลบบัญชีสมาชิกแล้ว');
        }
        default: {
          if (!admin) return error('auth_required', 'ต้องใส่ PIN ผู้ดูแลก่อน');
          const m = members.find((x) => x.id === cmd.id);
          if (cmd.t === 'member_reset_pin' && m) {
            m.pin = cmd.pin;
            m.token = newToken(); // old tokens stop working, like pinVer on the hub
            ok(cmd.t, `ตั้ง PIN ใหม่ให้ ${m.name} แล้ว`);
          } else if (cmd.t === 'member_delete_admin' && m) {
            members.splice(members.indexOf(m), 1);
            ok(cmd.t, `ลบสมาชิก ${m.name} แล้ว`);
          }
          const q = nameKey(cmd.q ?? '');
          return emit({ t: 'members', members: members.filter((x) => !q || nameKey(x.name).includes(q))
            .map((x) => ({ id: x.id, name: x.name, last4: x.last4, ts: x.ts })) });
        }
      }
    }

    // ---------------------------------------------------------------- paid orders (port of the hub's)

    const orders = [];
    let nextOrder = 1;
    function emitOrders() {
      emit({
        t: 'orders',
        orders: orders.map((o) => ({
          id: o.id, paid: o.paid, age_s: Math.round((Date.now() - o.created) / 1000), mode: o.req.mode,
          duration_s: o.req.duration, trial: o.req.sale.trial, total: o.req.sale.price,
          players: o.req.names.map((name, i) => ({ name, gun: o.req.sale.guns[i], price: o.req.sale.each[i] })),
        })),
      });
    }
    function orderCommand(cmd) {
      const o = orders.find((x) => x.id === cmd.id);
      if (cmd.t === 'order') {
        if (!settings.pricing.enabled) return error('pricing_off', 'ระบบราคาปิดอยู่ กด START ได้เลย');
        const req = priceRequest(cmd);
        if (!req) return;
        const order = { id: nextOrder++, token: Math.floor(Math.random() * 2 ** 31) + 1, paid: false, created: Date.now(), req };
        orders.push(order);
        emit({ t: 'order_created', id: order.id, token: order.token });
        return emitOrders();
      }
      if (!o) return error('order_gone', 'ไม่พบรายการนี้ (ถูกยกเลิกหรือหมดเวลา)');
      const staff = admin || (cmd.pin != null && cmd.pin === pin);
      if (cmd.t === 'order_paid') {
        if (!staff) return error('payment_pin', 'PIN พนักงานไม่ถูกต้อง');
        o.paid = true;
        ok('order_paid', 'ยืนยันรับเงินแล้ว ผู้เล่นกด START ได้เลย');
        return emitOrders();
      }
      if (!(staff || (cmd.token === o.token && !o.paid))) return error('order_paid', 'รายการนี้จ่ายเงินแล้ว ให้พนักงานยกเลิก');
      orders.splice(orders.indexOf(o), 1);
      ok('order_cancel', 'ยกเลิกรายการแล้ว');
      emitOrders();
    }

    const laneZones = () => settings.nodes.map((n) => n.zones_enabled);

    function nextZone(lane, index) {
      const prev = lane.prev?.zone;
      const pick = () => {
        const options = [];
        for (let z = 0; z < ZONES; z++) if (lane.mask & (1 << z) && z !== prev) options.push(z);
        if (!options.length) for (let z = 0; z < ZONES; z++) if (lane.mask & (1 << z)) options.push(z);
        return options[Math.floor(Math.random() * options.length)];
      };
      if (g.mode !== 2) return pick();
      while (g.sequence.length <= index) g.sequence.push(null);
      const shared = g.sequence[index];
      // Mannequins set to different zones can't share a target; that lane picks its own.
      if (shared != null && !(lane.mask & (1 << shared))) return pick();
      if (shared == null || shared === prev) g.sequence[index] = pick();
      return g.sequence[index];
    }

    function enterGap(lane, t) {
      lane.phase = 'gap';
      lane.target = -1;
      lane.phaseEndsAt = t + rand(diff().gap_min_ms, diff().gap_max_ms);
      rev++;
    }

    function enterActive(lane, t) {
      lane.count = (lane.count ?? 0) + 1;
      lane.target = nextZone(lane, lane.count);
      lane.phase = 'active';
      lane.taps = 0;
      lane.litAt = t;
      lane.phaseEndsAt = t + diff().active_ms;
      if (bot) scheduleBot(lane, t);
      rev++;
    }

    function scoreHit(laneIdx, zone, rt, late) {
      const lane = g.lanes[laneIdx];
      const p = g.players[lane.player];
      const pts = settings.game.zone_points[zone];
      p.score += pts;
      p.hits++;
      p.zoneHits[zone]++;
      p.zonePoints[zone] += pts;
      p.rtSum += rt;
      if (p.hits === 1 || rt < p.rtBest) p.rtBest = rt;
      emit({ t: 'event', kind: 'hit', lane: laneIdx, zone, player: lane.player, points: pts, rt_ms: rt, late });
      speaker(laneIdx);
    }

    function onHit(laneIdx, zone, t) {
      if (g.state !== 'running') return;
      const lane = g.lanes[laneIdx];
      if (!(lane.mask & (1 << zone))) return;  // zone not in play on this mannequin: noise only
      if (lane.phase === 'active' && zone === lane.target) {
        if (g.mode === 3 && !lane.taps) {
          // IPSC double tap: the first round keeps the target lit.
          lane.taps = 1;
          emit({ t: 'event', kind: 'tap', lane: laneIdx, zone, player: lane.player, points: 0, rt_ms: 0, late: false });
          if (bot) lane.botAt = t + rand(180, 320);
          rev++;
          return;
        }
        scoreHit(laneIdx, zone, Math.max(0, Math.round(t - lane.litAt)), false);
        lane.prev = { zone, litAt: lane.litAt, changedAt: t, wasMiss: false };
        lane.phase = 'feedback_hit';
        lane.target = -1;
        lane.phaseEndsAt = t + timing.feedbackHit;
        rev++;
        return;
      }
      const prev = lane.prev;
      if (prev && zone === prev.zone) {
        if (prev.wasMiss && t - prev.changedAt <= settings.game.grace_ms) {
          if (g.mode === 3 && !prev.taps) {
            prev.taps = 1;
            emit({ t: 'event', kind: 'tap', lane: laneIdx, zone, player: lane.player, points: 0, rt_ms: 0, late: true });
            return;
          }
          g.players[lane.player].misses--;
          scoreHit(laneIdx, zone, Math.round(t - prev.litAt), true);
          prev.wasMiss = false;
          rev++;
          return;
        }
        if (!prev.wasMiss && t - prev.changedAt <= timing.feedbackHit + settings.game.grace_ms) return;
      }
      const p = g.players[lane.player];
      p.wrong++;
      p.score -= settings.game.wrong_penalty;
      emit({ t: 'event', kind: 'wrong', lane: laneIdx, zone, player: lane.player, points: -settings.game.wrong_penalty, rt_ms: 0, late: false });
      rev++;
    }

    function finish(reason) {
      g.lanes.forEach((l) => {
        l.phase = 'inactive';
        l.target = -1;
      });
      let winner = -1;
      if (g.mode === 2) {
        const [a, b] = g.players;
        if (a.score !== b.score) winner = a.score > b.score ? 0 : 1;
        else if (a.hits !== b.hits) winner = a.hits > b.hits ? 0 : 1;
      }
      g.state = 'finished';
      const id = (history.at(-1)?.id ?? 0) + 1;
      g.last = {
        id, ts: Date.now(), mode: g.mode === 2 ? 'duel' : g.mode === 3 ? 'ipsc' : 'solo', difficulty: DIFF_KEYS[g.difficulty],
        duration_s: g.duration, ended: reason, winner,
        players: g.players.map((p, i) => ({
          ...playerJson(p),
          ...(g.sale?.guns[i] ? { gun: g.sale.guns[i] } : {}),
          ...(g.memberIds?.[i] ? { member: g.memberIds[i] } : {}),
          price: g.sale?.each[i] ?? 0,
        })),
        charged: !!g.sale?.charged, trial: !!g.sale?.trial, price: g.sale?.price ?? 0,
      };
      history.push(g.last);
      rev++;
      emit({ t: 'result', game: g.last });
    }

    function tick() {
      const t = now();
      if (g.state === 'countdown' && t >= g.countdownEndsAt) {
        g.state = 'running';
        g.endsAt = t + g.duration * 1000;
        g.lanes.forEach((l) => enterGap(l, t));
        rev++;
      } else if (g.state === 'running') {
        if (t >= g.endsAt) return finish('finished');
        g.lanes.forEach((lane, idx) => {
          if (bot && lane.phase === 'active' && lane.botAt && t >= lane.botAt) {
            lane.botAt = 0;
            onHit(idx, lane.botZone, t);
          }
          if (t < lane.phaseEndsAt) return;
          if (lane.phase === 'gap') enterActive(lane, t);
          else if (lane.phase === 'active') {
            g.players[lane.player].misses++;
            lane.prev = { zone: lane.target, litAt: lane.litAt, changedAt: t, wasMiss: true, taps: lane.taps ?? 0 };
            emit({ t: 'event', kind: 'miss', lane: idx, zone: lane.target, player: lane.player, points: 0, rt_ms: 0, late: false });
            lane.phase = 'feedback_miss';
            lane.target = -1;
            lane.phaseEndsAt = t + timing.feedbackMiss;
            rev++;
          } else if (lane.phase.startsWith('feedback')) enterGap(lane, t);
        });
      }
      if (rev !== lastSentRev || t - lastSent > 1000) sendState();
    }

    function scheduleBot(lane, t) {
      const roll = Math.random();
      if (roll < 0.12) return; // too slow this time
      lane.botAt = t + rand(450, Math.min(diff().active_ms - 100, 1800));
      lane.botZone = roll < 0.88 ? lane.target : (lane.target + rand(1, 4)) % ZONES;
    }

    function snapshot() {
      const t = now();
      let remaining = 0;
      if (g.state === 'running') remaining = Math.max(0, g.endsAt - t);
      else if (g.state === 'paused') remaining = g.endsAt ? g.endsAt - g.pausedAt : g.duration * 1000;
      else if (g.state === 'countdown') remaining = g.duration * 1000;
      return {
        t: 'state', rev, now: t, busy: xt.active ? 'tuning' : null,
        game: {
          state: g.state, mode: g.mode, difficulty: g.difficulty, duration_s: g.duration,
          countdown_ends_at: g.countdownEndsAt, ends_at: g.endsAt, remaining_ms: remaining,
          players: g.players.map(playerJson),
          lanes: (g.lanes.length ? g.lanes : [{}, {}]).map((l) => ({ phase: l.phase ?? 'inactive', target: l.target ?? -1, player: l.player ?? 0 })),
        },
        nodes: online.map((on, i) => ({ id: i + 1, online: on, rssi: -44 - i * 6 })),
      };
    }

    function sendState() {
      lastSent = now();
      lastSentRev = rev;
      emit(snapshot());
    }

    function pause() {
      if (g.state !== 'running' && g.state !== 'countdown') return;
      g.pausedAt = now();
      g.state = 'paused';
      rev++;
    }

    function resume() {
      if (g.state !== 'paused') return;
      if (!online.every(Boolean)) return error('node_offline', 'รอให้หุ่นทั้งสองออนไลน์ก่อน');
      const t = now();
      if (!g.endsAt) {
        g.state = 'countdown';
        g.countdownEndsAt = t + timing.countdown;
      } else {
        const shift = t - g.pausedAt;
        g.endsAt += shift;
        g.lanes.forEach((l) => {
          l.phaseEndsAt += shift;
          l.litAt += shift;
          if (l.prev) l.prev.changedAt += shift;
          if (l.botAt) l.botAt += shift;
        });
        g.state = 'running';
      }
      rev++;
    }

    // ---------------------------------------------------------------- admin simulation

    const xt = { active: false, done: false, node: 1, zone: 0, shot: 0, shots: 5, sums: null, timer: 0 };

    function nodesDetail() {
      return {
        t: 'nodes',
        nodes: online.map((on, i) => ({
          id: i + 1, online: on, seen: true, rssi: -44 - i * 6, uptime_s: Math.floor(now() / 1000), hits: 0,
          fw: '1.0.0', tuning: tuning[i], calibrated: true,
          baseline: [12, 9, 15, 11, 8].map((v) => v + rand(0, 2)),
          noise: [6, 5, 7, 6, 5].map((v) => v + rand(0, 2)),
          threshold: settings.nodes[i].threshold, zones_enabled: settings.nodes[i].zones_enabled,
        })),
      };
    }

    function fakePeaks(struck) {
      return Array.from({ length: ZONES }, (_, ch) => (ch === struck ? rand(900, 1700) : rand(40, 260)));
    }

    function crosstalkMsg(withReport) {
      const m = { t: 'crosstalk', node: xt.node, active: xt.active, done: xt.done, zone: xt.zone, shot: xt.shot, shots_per_zone: xt.shots };
      if (withReport) {
        m.matrix = xt.sums.map((row) => row.map((v) => Math.round(v / xt.shots)));
        m.min_hit = xt.minHit;
        m.suggested = m.matrix.map((_, ch) => Math.max(30, Math.round(xt.minHit[ch] * 0.4)));
        m.ratio_x10 = m.matrix.map((row, z) => Math.min(999, Math.round((row[z] * 10) / Math.max(1, ...row.filter((_, c) => c !== z)))));
        xt.report = m;
      }
      return m;
    }

    function crosstalkStep() {
      if (!xt.active) return;
      const peaks = fakePeaks(xt.zone);
      emit({ t: 'peaks', node: xt.node, zone: xt.zone, source: 'tune', peaks });
      peaks.forEach((v, ch) => (xt.sums[xt.zone][ch] += v));
      xt.minHit[xt.zone] = xt.minHit[xt.zone] ? Math.min(xt.minHit[xt.zone], peaks[xt.zone]) : peaks[xt.zone];
      if (++xt.shot >= xt.shots) {
        xt.shot = 0;
        if (++xt.zone >= ZONES) {
          xt.zone = ZONES - 1;
          xt.active = false;
          xt.done = true;
          tuning[xt.node - 1] = false;
          rev++;
          return emit(crosstalkMsg(true));
        }
      }
      emit(crosstalkMsg(false));
      xt.timer = setTimeout(crosstalkStep, 650);
    }

    function storageMsg() {
      const games = Math.min(300, history.length);
      return {
        t: 'storage',
        flash: { used: 48 * 1024 + games * 700, total: 896 * 1024, games, max_games: 300 },
        sd: { mounted: true, last_id: history.at(-1)?.id ?? 0, written: 0, file_bytes: history.length * 700, free_bytes: 7.4 * 2 ** 30, total_bytes: 7.4 * 2 ** 30 },
      };
    }

    // Stands in for each mannequin's DFPlayer. The sounds (sd-card/01/NNN.mp3,
    // served from the project root by `make demo`) are decoded into memory once,
    // so every scoring hit plays at once with no network round trip. Like the
    // real module, a new hit on the same mannequin cuts its previous sound;
    // the two mannequins have separate speakers.
    const speakerState = { ctx: null, buffers: new Map(), playing: [null, null] };

    function speakerContext() {
      try {
        speakerState.ctx ??= new (window.AudioContext || window.webkitAudioContext)();
        if (speakerState.ctx.state === 'suspended') speakerState.ctx.resume();
      } catch {
        speakerState.ctx = null;
      }
      return speakerState.ctx;
    }

    function loadSpeakerSounds() {
      const ctx = speakerContext();
      if (!ctx) return;
      for (let track = 1; track <= settings.hardware.hit_tracks; track++) {
        if (speakerState.buffers.has(track)) continue;
        speakerState.buffers.set(track, null); // loading
        fetch(`../sd-card/01/${String(track).padStart(3, '0')}.mp3`)
          .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(r.status))))
          .then((data) => ctx.decodeAudioData(data))
          .then((buf) => speakerState.buffers.set(track, buf))
          .catch(() => speakerState.buffers.delete(track)); // retried on the next unlock
      }
    }

    // Browsers only allow audio after a user gesture: unlock and preload on the first tap.
    ['pointerdown', 'keydown'].forEach((type) =>
      window.addEventListener(type, loadSpeakerSounds, { capture: true, passive: true }),
    );

    function speaker(laneIdx = 0) {
      const ctx = speakerContext();
      if (!ctx) return;
      const ready = [...speakerState.buffers.entries()].filter(([t, b]) => b && t <= settings.hardware.hit_tracks);
      if (ready.length === 0) return loadSpeakerSounds();
      const [, buffer] = ready[rand(0, ready.length - 1)];
      try {
        speakerState.playing[laneIdx]?.stop();
      } catch {
        /* already finished */
      }
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      gain.gain.value = Math.min(1, settings.hardware.volume / 30);
      source.buffer = buffer;
      source.connect(gain).connect(ctx.destination);
      source.start();
      speakerState.playing[laneIdx] = source;
    }

    function error(code, msg) {
      emit({ t: 'error', code, msg });
    }
    function ok(what, msg) {
      emit({ t: 'ok', what, msg });
    }

    // ---------------------------------------------------------------- commands

    function handle(cmd) {
      switch (cmd.t) {
        case 'time': return;
        case 'auth':
          admin = cmd.pin === pin;
          emit({ t: 'auth', ok: admin });
          if (admin) {
            emit({ t: 'settings', settings });
            emit(nodesDetail());
            emit(storageMsg());
          }
          return;
        case 'start': return start(cmd);
        case 'order':
        case 'order_paid':
        case 'order_cancel':
          return orderCommand(cmd);
        case 'member_register':
        case 'member_login':
        case 'member_check':
        case 'member_delete':
        case 'member_search':
        case 'member_reset_pin':
        case 'member_delete_admin':
          return memberCommand(cmd);
        case 'stop':
          if (['countdown', 'running', 'paused'].includes(g.state)) finish('stopped');
          else if (g.state === 'finished') { g.state = 'idle'; rev++; }
          return;
        case 'resume': return resume();
        case 'reset':
          if (g.state === 'finished') { g.state = 'idle'; rev++; }
          return;
        case 'sim_hit':
          // The demo lets anyone tap to shoot; on the real hub this needs the admin PIN
          // (or test mode with simulated mannequins).
          if (g.state !== 'running') return error('not_running', 'ยังไม่ได้เริ่มเกม');
          return onHit(cmd.node - 1, cmd.zone, now());
      }
      if (!admin) return error('auth_required', 'ต้องใส่ PIN ผู้ดูแลก่อน');
      switch (cmd.t) {
        case 'get_settings': return emit({ t: 'settings', settings });
        case 'led_test': return toast(`(จำลอง) ไฟโซน ${cmd.zone + 1} ของหุ่น ${cmd.node} ติดสีเขียว 2 วินาที`);
        case 'identify': return ok('identify', `(จำลอง) หุ่น ${cmd.node} กระพริบไฟ`);
        case 'sound_test':
          speaker(cmd.node - 1);
          return ok('sound_test', `(จำลอง) หุ่น ${cmd.node} เล่นเสียงยิงโดน`);
        case 'calibrate': return ok('calibrate', `(จำลอง) หุ่น ${cmd.node} calibrate แล้ว`);
        case 'reboot_node': return ok('reboot_node', `(จำลอง) รีสตาร์ทหุ่น ${cmd.node}`);
        case 'tune':
          tuning[cmd.node - 1] = Boolean(cmd.on);
          emit(nodesDetail());
          if (cmd.on) emit({ t: 'peaks', node: cmd.node, zone: 1, source: 'tune', peaks: fakePeaks(1) });
          return;
        case 'crosstalk_start':
          clearTimeout(xt.timer);
          Object.assign(xt, {
            active: true, done: false, node: cmd.node, zone: 0, shot: 0, shots: cmd.shots ?? 5,
            sums: Array.from({ length: ZONES }, () => Array(ZONES).fill(0)), minHit: Array(ZONES).fill(0),
          });
          tuning[cmd.node - 1] = true;
          rev++;
          emit(crosstalkMsg(false));
          xt.timer = setTimeout(crosstalkStep, 900);
          return;
        case 'crosstalk_cancel':
          clearTimeout(xt.timer);
          xt.active = false;
          xt.done = false;
          tuning[xt.node - 1] = false;
          rev++;
          return emit(crosstalkMsg(false));
        case 'apply_suggested':
          if (!xt.report) return error('bad_request', 'ยังไม่มีผลทดสอบของหุ่นนี้');
          settings.nodes[xt.node - 1].threshold = xt.report.suggested;
          emit({ t: 'settings', settings });
          return ok('apply_suggested', 'ใช้ค่า threshold ที่แนะนำแล้ว');
        case 'save_game':
          if (['countdown', 'running', 'paused'].includes(g.state)) return error('busy', 'แก้ค่าเกมได้เฉพาะตอนไม่มีเกม');
          if (cmd.game.difficulty.some((d) => d.gap_min_ms < 1000 || d.gap_max_ms < d.gap_min_ms)) {
            return error('invalid', 'เวลาพักต้องไม่ต่ำกว่า 1000 ms (1 วินาที)');
          }
          settings.game = { ...settings.game, ...cmd.game };
          emit({ t: 'config', game: settings.game, pricing: settings.pricing, lane_zones: laneZones() });
          emit({ t: 'settings', settings });
          return ok('save_game', 'บันทึกค่าเกมแล้ว');
        case 'save_pricing': {
          if (['countdown', 'running', 'paused'].includes(g.state)) return error('busy', 'แก้ราคาได้เฉพาะตอนไม่มีเกม');
          const np = cmd.pricing;
          if (!np.durations_s.length || np.guns.some((x) => !x.name)) return error('invalid', 'ชื่อปืนต้องไม่ว่าง และต้องมีเวลาเล่นอย่างน้อย 1 แบบ');
          if (np.enabled && !np.guns.length) return error('invalid', 'เปิดระบบรับเงินต้องมีปืนอย่างน้อย 1 รายการ');
          settings.pricing = np;
          emit({ t: 'config', game: settings.game, pricing: settings.pricing, lane_zones: laneZones() });
          emit({ t: 'settings', settings });
          return ok('save_pricing', 'บันทึกราคาและรายการปืนแล้ว');
        }
        case 'save_hardware':
          settings.hardware = cmd.hardware;
          loadSpeakerSounds();
          emit({ t: 'settings', settings });
          return ok('save_hardware', 'บันทึกและส่งค่าไปที่หุ่นแล้ว');
        case 'save_zones':
          if (['countdown', 'running', 'paused'].includes(g.state)) return error('busy', 'เปลี่ยนจุดที่ให้ยิงได้เฉพาะตอนไม่มีเกม');
          if (!(cmd.zones_enabled >= 1 && cmd.zones_enabled <= 31)) return error('invalid', 'ต้องเลือกจุดที่ให้ยิงอย่างน้อย 1 จุด');
          settings.nodes[cmd.node - 1].zones_enabled = cmd.zones_enabled;
          emit({ t: 'settings', settings });
          emit({ t: 'config', game: settings.game, pricing: settings.pricing, lane_zones: laneZones() });
          return ok('save_zones', `บันทึกจุดที่ให้ยิงของหุ่น ${cmd.node} แล้ว`);
        case 'save_node':
          settings.nodes[cmd.node - 1].threshold = cmd.threshold;
          emit({ t: 'settings', settings });
          return ok('save_node', `บันทึก threshold หุ่น ${cmd.node} แล้ว`);
        case 'save_wifi':
          settings.wifi = { ...cmd.wifi };
          emit({ t: 'settings', settings });
          return ok('save_wifi', 'บันทึกแล้ว รีสตาร์ท hub เพื่อใช้ค่า WiFi ใหม่');
        case 'set_pin':
          pin = cmd.pin;
          return ok('set_pin', 'เปลี่ยน PIN แล้ว');
        case 'reboot_hub': return ok('reboot_hub', '(จำลอง) รีสตาร์ท hub');
        case 'sim_nodes': return ok('sim_nodes', '(จำลอง) หุ่นในโหมดทดลองออนไลน์อยู่แล้ว');
        case 'save_cloud': return ok('save_cloud', '(จำลอง) บันทึกค่าอินเทอร์เน็ตแล้ว');
        default: return error('unknown', `ไม่รู้จักคำสั่ง ${cmd.t}`);
      }
    }

    // ---------------------------------------------------------------- demo control bar

    function mountBar() {
      const bar = document.getElementById('demo-bar');
      bar.hidden = false;
      document.body.classList.add('demo');
      bar.innerHTML = `
        <span class="hint" id="demo-hint"></span>
        <button class="btn small" type="button" id="demo-bot"></button>
        <button class="btn small" type="button" id="demo-drop"></button>`;
      const label = () => {
        document.getElementById('demo-hint').innerHTML = t('<b>โหมดทดลอง</b> · แตะโซนบนหุ่นในหน้าเกมเพื่อยิง · PIN ผู้ดูแล 1234');
        document.getElementById('demo-bot').textContent = bot ? t('บอทยิง: เปิด') : t('บอทยิง: ปิด');
        document.getElementById('demo-drop').textContent = online[1] ? t('ทำให้หุ่น 2 หลุด') : t('ให้หุ่น 2 กลับมา');
      };
      label();
      window.addEventListener('langchange', label);
      document.getElementById('demo-bot').addEventListener('click', () => {
        bot = !bot;
        label();
        if (bot) g.lanes.forEach((l) => l.phase === 'active' && scheduleBot(l, now()));
      });
      document.getElementById('demo-drop').addEventListener('click', () => {
        online[1] = !online[1];
        label();
        if (!online[1] && ['running', 'countdown'].includes(g.state)) {
          pause();
          error('node_offline', 'หุ่น 2 ขาดการเชื่อมต่อ เกมหยุดชั่วคราว');
        }
        rev++;
      });
    }

    return {
      connect(onMessage, onStatus) {
        listener = onMessage;
        mountBar();
        setTimeout(() => {
          onStatus(true);
          emit({ t: 'hello', fw: '1.0.0-demo', admin: false, zones: ZONES, lanes: LANES, game: settings.game, pricing: settings.pricing, lane_zones: laneZones() });
          sendState();
          emitOrders();
        }, 150);
        setInterval(tick, 10);
        setInterval(() => admin && emit(nodesDetail()), 1000);
      },
      send(obj) {
        handle(JSON.parse(JSON.stringify(obj)));
        return true;
      },
      async history() {
        return JSON.parse(JSON.stringify(history));
      },
      async memberGames(m) {
        return { name: m.name, games: JSON.parse(JSON.stringify(history.filter((gm) => gm.players.some((p) => p.member === m.id)))) };
      },
    };
  }

  // Clearly-labelled example games so the ranking and history screens aren't empty in the demo.
  function sampleHistory() {
    const names = window.I18N?.lang === 'en'
      ? ['Sample Ton', 'Sample Fah', 'Sample Boss', 'Sample Mind', 'Sample Jay', 'Sample Pla', 'Sample Keng']
      : ['ตัวอย่าง ต้น', 'ตัวอย่าง ฟ้า', 'ตัวอย่าง บอส', 'ตัวอย่าง มายด์', 'ตัวอย่าง เจ', 'ตัวอย่าง ปลา', 'ตัวอย่าง เก่ง'];
    let seed = 7;
    const rnd = (lo, hi) => {
      seed = (seed * 9301 + 49297) % 233280;
      return lo + Math.floor((seed / 233280) * (hi - lo + 1));
    };
    const player = (name, duration, difficulty) => {
      const targets = Math.round((duration / 60) * [16, 22, 26][difficulty]);
      const hits = rnd(Math.round(targets * 0.45), targets - 1);
      const misses = targets - hits;
      const wrong = rnd(0, 5);
      const zoneHits = [0, 0, 0, 0, 0];
      for (let i = 0; i < hits; i++) zoneHits[rnd(0, 4)]++;
      const pts = [5, 2, 3, 4, 4];
      const zonePoints = zoneHits.map((h, z) => h * pts[z]);
      const rt = rnd(520, 1400);
      return {
        name, score: zonePoints.reduce((a, b) => a + b, 0), hits, misses, wrong,
        accuracy_pct: Math.round((hits / Math.max(1, hits + wrong)) * 100),
        rt_avg_ms: rt, rt_best_ms: Math.round(rt * 0.55), zone_hits: zoneHits, zone_points: zonePoints,
      };
    };
    const day = 24 * 3600 * 1000;
    const games = [];
    for (let id = 1; id <= 18; id++) {
      const duel = id % 4 === 0;
      const difficulty = [1, 1, 0, 2, 1, 2][id % 6];
      const duration = [60, 60, 30, 60, 90, 60][id % 6];
      const a = names[rnd(0, names.length - 1)];
      let b = names[rnd(0, names.length - 1)];
      if (b === a) b = names[(names.indexOf(a) + 1) % names.length];
      const players = duel ? [player(a, duration, difficulty), player(b, duration, difficulty)] : [player(a, duration, difficulty)];
      const winner = duel ? (players[0].score === players[1].score ? -1 : players[0].score > players[1].score ? 0 : 1) : -1;
      // Sample takings for the history summary: AR GBB at the demo price list.
      const price = { 30: 100, 60: 150, 90: 200 }[duration] ?? 0;
      players.forEach((p) => Object.assign(p, { gun: 'AR GBB', price }));
      games.push({
        id, ts: Date.now() - (19 - id) * 0.4 * day, mode: duel ? 'duel' : 'solo', difficulty: ['easy', 'normal', 'hard'][difficulty],
        duration_s: duration, ended: id === 7 ? 'stopped' : 'finished', winner, players,
        charged: true, trial: false, price: price * players.length,
      });
    }
    return games;
  }

  window.TargetRangeDemo = { create };
})();
