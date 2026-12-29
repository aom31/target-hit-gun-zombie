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
  // fillGunDefaults (lib/game/pricing.cpp).
  const gunDefaults = (kind) =>
    kind === 'electric' ? { power: 'battery', mag_rounds: 120 } : kind === 'short' ? { power: 'gas', mag_rounds: 20 } : { power: 'gas', mag_rounds: 30 };

  // shop (optional, `?demo=shop` from the public site): the real range's game rules,
  // price list and zones (its /live/hello) and its public games, so a developer can play
  // through what customers see there. Nothing is sent back: it all stays in this tab.
  function create({ toast, shop = null }) {
    const settings = {
      schema: 1,
      wifi: { ssid: 'TARGET-RANGE', password: 'targetrange', channel: 1 },
      game: {
        zone_points: [5, 2, 3, 4, 4],
        wrong_penalty: 0,
        grace_ms: 150,
        countdown_ms: 5000,
        ready_check: true,
        reload_break_ms: 5000,
        difficulty: [
          { active_ms: 2500, targets_per_min: 15 },
          { active_ms: 1800, targets_per_min: 20 },
          { active_ms: 1500, targets_per_min: 24 }, // hard: lit at random (hard_random); active_ms = max_ms
        ],
        // How the hard level lights (as lib/game/game_types.h RandomLights).
        hard_random: { min_ms: 500, max_ms: 1500, pair_min_ms: 1500, pair_pct: 30 },
      },
      // Demo shows the paid flow: any staff-level PIN (1111 / 1212 / 1922) confirms payment.
      pricing: {
        enabled: true,
        durations_s: [30, 60, 90, 120],
        trial_s: 30,
        trial_price: 50,
        ipsc_price: 100,
        promptpay: '0812345678', // sample number for the demo QR
        payee: 'สนามยิงเป้า (ตัวอย่าง)',
        cash: true,
        pay_image: 0, // upload one on the admin page; the demo keeps it as pay_image_url
        guns: [
          { name: 'AR GBB', kind: 'long', note: 'ต้องเปลี่ยนแม็ก', power: 'gas', mag_rounds: 30, prices: [100, 150, 200, 250] },
          { name: 'AR AEG', kind: 'electric', note: 'ปืนไฟฟ้า ไม่ต้องเปลี่ยนแม็ก', power: 'battery', mag_rounds: 120, prices: [80, 120, 160, 200] },
          { name: 'ปืนสั้น GBB', kind: 'short', note: 'ต้องเปลี่ยนแม็ก', power: 'gas', mag_rounds: 20, prices: [60, 100, 140, 180] },
        ],
      },
      hardware: { lockout_ms: 60, arbiter_ms: 8, brightness: 255, color_order: 'RGB', led_khz: 800 },
      nodes: [
        { threshold: [300, 300, 300, 300, 300], zones_enabled: 31 },
        { threshold: [300, 300, 300, 300, 300], zones_enabled: 31 },
      ],
    };
    if (shop?.hello) applyShop(settings, shop.hello);
    const timing = { countdown: settings.game.countdown_ms || 5000, feedbackHit: 300, feedbackMiss: 150 };
    // IPSC counts down 6 s like the hub (kIpscCountdownMs): its range commands need it.
    const countdownFor = (mode) => (mode === 3 ? 6000 : timing.countdown);
    const online = [true, true];
    const tuning = [false, false];
    // Staff levels, as the hub (src/hub/app.cpp requiredRole): 1 staff, 2 manager, 3 director.
    const pins = { staff: '1111', manager: '1212', director: '1922' };
    const roleFor = (p) => (p == null || p === '' ? 0 : p === pins.director ? 3 : p === pins.manager ? 2 : p === pins.staff ? 1 : 0);
    const STAFF_CMDS = ['get_settings', 'member_search', 'identify', 'calibrate', 'reboot_node', 'tune', 'crosstalk_start', 'crosstalk_cancel'];
    const MANAGER_CMDS = ['member_reset_pin', 'member_delete_admin', 'save_zones', 'save_node', 'apply_suggested', 'led_test', 'sim_nodes'];
    const requiredRole = (t) => (STAFF_CMDS.includes(t) ? 1 : MANAGER_CMDS.includes(t) ? 2 : 3);
    const ROLE_NAMES = ['', 'พนักงาน', 'ผู้จัดการ', 'เจ้าของ'];
    let role = 0;
    let admin = false;
    let listener = () => {};
    let bot = false;
    let rev = 1;
    let lastSent = 0;
    let lastSentRev = 0;
    const history = shop?.games?.length ? shop.games : sampleHistory();

    // ---------------------------------------------------------------- engine (port of GameEngine)

    const g = {
      state: 'idle', mode: 1, difficulty: 1, duration: 60,
      countdownEndsAt: 0, endsAt: 0, pausedAt: 0,
      players: [], lanes: [], last: null,
    };

    const emit = (m) => setTimeout(() => listener(m), 0);
    // The pace the game was sold with (fixed at pricing time, as the hub does).
    const diff = () => g.pace ?? settings.game.difficulty[g.difficulty];
    const targetCount = (seconds, pace) => Math.floor((seconds * pace.targets_per_min) / 60);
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
      // IPSC test speed: no time or level, a fixed price per player whatever the gun.
      const ipsc = mode === 3;
      const count = mode === 2 ? 2 : 1;
      const pr = settings.pricing;
      const trial = !ipsc && pr.enabled && !!cmd.trial;
      const guns = cmd.guns ?? [];
      const column = pr.durations_s.indexOf(cmd.duration_s);
      if (!ipsc && !trial && column < 0) return error('bad_duration', 'เวลาเล่นนี้ไม่มีในรายการราคา'), null;
      if (pr.guns.length && Array.from({ length: count }, (_, i) => guns[i]).some((gi) => !(gi >= 0 && gi < pr.guns.length))) {
        return error('no_gun', 'เลือกปืนก่อนเริ่มเกม'), null;
      }
      const each = Array.from({ length: count }, (_, i) =>
        ipsc ? pr.ipsc_price ?? 0 : trial ? pr.trial_price : pr.guns[guns[i]]?.prices[column] ?? 0,
      );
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
        difficulty: Math.min(2, Math.max(0, cmd.difficulty ?? 1)),
        pace: ipsc ? null : { ...settings.game.difficulty[Math.min(2, Math.max(0, cmd.difficulty ?? 1))] },
        duration: ipsc ? 0 : trial ? pr.trial_s : cmd.duration_s ?? 60,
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
      // As the hub: solo/IPSC play on whichever mannequins are online; duel needs both.
      const duel = cmd.order != null ? orders.find((x) => x.id === cmd.order)?.req.mode === 2 : cmd.mode === 2 && !cmd.test;
      if (duel && !online.every(Boolean)) return error('node_offline', `หุ่น ${online.indexOf(false) + 1} ยังไม่ออนไลน์`);
      if (!online.some(Boolean)) return error('no_lanes', 'ยังไม่มีหุ่นออนไลน์');
      let req;
      if (cmd.order != null) {
        const o = orders.find((x) => x.id === cmd.order);
        if (!o) return error('order_gone', 'ไม่พบรายการนี้ (ถูกยกเลิกหรือหมดเวลา)');
        if (!admin && cmd.token !== o.token) return error('order_token', 'เริ่มเกมได้จากเครื่องที่สั่งรายการนี้เท่านั้น');
        if (!o.paid) return error('order_unpaid', 'รอพนักงานยืนยันการรับเงินก่อน');
        if (duelZones(o.req.mode) === 0) return duelZonesError();
        req = o.req;
        orders.splice(orders.indexOf(o), 1);
        emitOrders();
      } else if (cmd.test) {
        // Admin hardware test: IPSC, never priced, saved or ranked (as the hub).
        if (!admin) return error('auth_required', 'ต้องใส่ PIN ผู้ดูแลก่อน');
        req = {
          memberIds: [0], mode: 3, count: 1, difficulty: 1, pace: null, duration: 0, names: ['TEST'],
          sale: { charged: false, trial: false, price: 0, each: [0], guns: [''], test: true },
        };
      } else {
        req = priceRequest(cmd);
        if (!req) return;
        if (duelZones(req.mode) === 0) return duelZonesError();
        if (cmd.free) {
          // Owner's free play: any mode, nothing charged.
          if (role !== 3) return error('forbidden', 'เล่นฟรีได้เฉพาะเจ้าของ (PIN ระดับเจ้าของ)');
          req.sale = { ...req.sale, charged: false, trial: false, free: true, price: 0, each: req.sale.each.map(() => 0) };
        } else if (settings.pricing.enabled && !admin && !roleFor(cmd.pin)) {
          return error('payment_required', 'ชำระเงินที่หน้าชำระเงินก่อน หรือให้พนักงานเริ่มเกม');
        }
      }
      launch(req);
    }

    // Starts a game from a priced request (also a free restart, as the hub's launchGame).
    function launch(req) {
      g.req = req;
      g.interrupted = false;
      g.run = (g.run ?? 0) + 1;
      g.sale = req.sale;
      g.memberIds = req.memberIds;
      g.mode = req.mode;
      g.difficulty = req.difficulty;
      g.duration = req.duration;
      g.pace = req.pace;
      const bits = (m) => [0, 1, 2, 3, 4].filter((z) => m & (1 << z)).length;
      // IPSC: one target per zone in play, on every mannequin in play.
      g.targets =
        g.mode === 3 ? settings.nodes.reduce((n, nd, l) => n + (online[l] ? bits(nd.zones_enabled) : 0), 0) : targetCount(g.duration, g.pace);
      g.slotMs = g.mode === 3 ? 0 : (g.duration * 1000) / g.targets;
      g.slotsLit = 0;
      g.shots = [];
      g.botAt = 0;
      g.pauseReason = null;
      // One reload break per magazine change the guns need (the most any player needs),
      // up to 3, spread over the targets (as GameEngine::start).
      const breakMs = settings.game.reload_break_ms ?? 5000;
      const mags = (req.sale?.guns ?? []).slice(0, req.names.length).map((name) => {
        const gun = settings.pricing.guns.find((x) => x.name === name);
        if (!gun?.mag_rounds) return 1;
        const rounds = Math.min(0xffff, Math.floor((g.targets * 3 + 1) / 2) + 5);
        return Math.max(1, Math.ceil(rounds / gun.mag_rounds));
      });
      g.reloadBreaks = g.mode === 3 || !breakMs ? 0 : Math.min(3, Math.max(0, ...mags.map((m) => m - 1)));
      g.reloadsDone = 0;
      g.reload = null;
      g.reloadFrom = 0;
      g.reloadEndsAt = 0;
      // Hard always lights at random, in ranges fitted to the pace it was sold with (as GameEngine::start).
      g.random = g.mode !== 3 && g.difficulty === 2;
      g.rl = g.random ? fittedTo(settings.game.hard_random, g.pace) : null;
      g.players = req.names.map(newPlayer);
      g.lanes = Array.from({ length: LANES }, (_, l) => ({
        // As the hub's useLane: the mannequins online at the start (a duel needs both).
        inUse: Boolean(online[l]),
        player: g.mode === 2 ? l : 0, phase: 'inactive', on: [], lastZone: -1, phaseEndsAt: 0, prev: {},
        mask: g.mode === 2 ? duelZones(2) : settings.nodes[l].zones_enabled,
      }));
      g.state = 'countdown';
      g.endsAt = 0;
      // As GameEngine::start: the ready zone is the head if in play, else the first zone
      // in play; the countdown waits for the ready shots (not IPSC).
      g.lanes.forEach((l) => (l.readyZone = [0, 1, 2, 3, 4].find((z) => l.mask & (1 << z)) ?? -1));
      g.readyMask = 0;
      g.waitReady = settings.game.ready_check !== false && g.mode !== 3;
      g.countdownEndsAt = g.waitReady ? 0 : now() + countdownFor(g.mode);
      g.botReadyAt = 0;
      rev++;
    }

    // A round on a ready zone (GameEngine::readyHit): duel waits for both players, solo
    // for either mannequin.
    function readyHit(li, zone, t) {
      const lane = g.lanes[li];
      if (!lane?.inUse || lane.readyZone !== zone || g.readyMask & (1 << li)) return;
      g.readyMask |= 1 << li;
      const all = g.lanes.every((l, i) => !l.inUse || g.readyMask & (1 << i));
      if (g.mode !== 2 || all) return beginCountdown(t);
      rev++;
    }

    function beginCountdown(t) {
      g.waitReady = false;
      g.countdownEndsAt = t + countdownFor(g.mode);
      rev++;
    }

    // Paused game: saved as stopped (with its payment), then the same game again for
    // free, pointing back to the paid game (port of the hub's App::restartGame).
    function restart(cmd) {
      if (g.state !== 'paused') return error('not_paused', 'เริ่มเล่นใหม่ได้เมื่อเกมหยุดชั่วคราวเท่านั้น');
      if (!g.interrupted && !admin && !roleFor(cmd.pin)) {
        return error('restart_staff', 'พักเกมเอง ต้องให้พนักงานใส่ PIN เพื่อเริ่มเล่นใหม่ฟรี');
      }
      const up = online.filter(Boolean).length;
      if (up === 0 || (g.mode === 2 && up < LANES)) {
        return error('node_offline', g.mode === 2 ? 'โหมดดวลต้องรอหุ่นกลับมาออนไลน์ครบ 2 ตัวก่อน' : 'รอหุ่นกลับมาออนไลน์อย่างน้อย 1 ตัวก่อน');
      }
      const req = g.req;
      const paidId = (history.at(-1)?.id ?? 0) + 1;
      g.restarting = true;
      finish('stopped');
      g.restarting = false;
      const sale = req.sale.test
        ? req.sale
        : { ...req.sale, charged: false, free: false, pay: undefined, price: 0, each: req.sale.each.map(() => 0), ref: req.sale.ref || paidId };
      launch({ ...req, sale });
    }

    // ---------------------------------------------------------------- members (port of the hub's)

    const members = [];
    const nameKey = (n) => String(n).trim().replace(/\s+/g, ' ').toLowerCase();
    const fails = new Map();
    // Running member number, as game::memberNo: ids count up and are never reused.
    const memberNo = (id) => `M${String(id).padStart(5, '0')}`;
    const parseNo = (q) => Number(/^\s*[Mm#]?(\d{1,9})\s*$/.exec(q ?? '')?.[1] ?? 0);
    // Above every member id in the shop's games, so a test member is never taken for a real one.
    let nextMemberId = 1 + history.reduce((m, gm) => Math.max(m, ...gm.players.map((p) => p.member ?? 0)), 0);
    const memberMsg = (m) => ({ t: 'member', member: { id: m.id, no: memberNo(m.id), name: m.name, token: m.token, key: m.key } });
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
          const m = { id: nextMemberId++, name, pin: cmd.pin, last4: cmd.last4 ?? '', ts: Date.now(), token: newToken(),
            key: Array.from({ length: 32 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('') };
          members.push(m);
          emit(memberMsg(m));
          return ok('member_register', `สมัครสมาชิกแล้ว รหัสสมาชิก ${memberNo(m.id)} ยินดีต้อนรับ ${m.name}`);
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
        case 'member_suggest': {
          // As MemberBook::suggest: names starting with the text first, never the whole list.
          const q = nameKey(cmd.q ?? '');
          const at = (m) => nameKey(m.name).indexOf(q);
          const list = q ? [...members.filter((m) => at(m) === 0), ...members.filter((m) => at(m) > 0)].slice(0, 6) : [];
          return emit({ t: 'member_suggest', q: cmd.q ?? '', members: list.map(({ id, name }) => ({ id, name })) });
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
          if (role < requiredRole(cmd.t)) return error('forbidden', `ต้องเป็น${ROLE_NAMES[requiredRole(cmd.t)]}ขึ้นไปจึงทำได้`);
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
          const no = parseNo(cmd.q);
          const list = [...members.filter((x) => x.id === no), ...members.filter((x) => x.id !== no && (!q || nameKey(x.name).includes(q)))];
          return emit({ t: 'members', members: list.map((x) => ({ id: x.id, no: memberNo(x.id), name: x.name, last4: x.last4, ts: x.ts })) });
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
          id: o.id, paid: o.paid, ...((o.paid ? o.req.sale.pay : o.want) ? { pay: o.paid ? o.req.sale.pay : o.want } : {}), age_s: Math.round((Date.now() - o.created) / 1000), mode: o.req.mode,
          duration_s: o.req.duration, difficulty: o.req.difficulty, targets: o.req.pace ? targetCount(o.req.duration, o.req.pace) : 0,
          trial: o.req.sale.trial, total: o.req.sale.price,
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
        // One unpaid order per phone (like the hub): the phone's previous one is replaced.
        const prev = orders.find((x) => x.id === cmd.replace);
        if (prev && !prev.paid && prev.token === cmd.replace_token) orders.splice(orders.indexOf(prev), 1);
        const order = { id: nextOrder++, token: Math.floor(Math.random() * 2 ** 31) + 1, paid: false, created: Date.now(), req };
        orders.push(order);
        emit({ t: 'order_created', id: order.id, token: order.token });
        return emitOrders();
      }
      if (!o) return error('order_gone', 'ไม่พบรายการนี้ (ถูกยกเลิกหรือหมดเวลา)');
      const staff = admin || roleFor(cmd.pin) > 0;
      if (cmd.t === 'order_want') {
        if (o.paid || !(staff || cmd.token === o.token) || !['cash', 'transfer'].includes(cmd.method)) return;
        o.want = cmd.method;
        return emitOrders();
      }
      if (cmd.t === 'order_paid') {
        if (!staff) return error('payment_pin', 'PIN พนักงานไม่ถูกต้อง');
        o.paid = true;
        o.req.sale.pay = ['cash', 'transfer'].includes(cmd.method) ? cmd.method : '';
        ok('order_paid', 'ยืนยันรับเงินแล้ว ผู้เล่นกด START ได้เลย');
        return emitOrders();
      }
      if (!(staff || (cmd.token === o.token && !o.paid))) return error('order_paid', 'รายการนี้จ่ายเงินแล้ว ให้พนักงานยกเลิก');
      orders.splice(orders.indexOf(o), 1);
      ok('order_cancel', 'ยกเลิกรายการแล้ว');
      emitOrders();
    }

    const laneZones = () => settings.nodes.map((n) => n.zones_enabled);
    // Duel plays only the zones both mannequins have, so both get the same targets (as the hub).
    const duelZones = (mode) => (mode === 2 ? settings.nodes.reduce((m, n) => m & n.zones_enabled, 0b11111) : -1);
    const duelZonesError = () =>
      error('duel_no_common_zone', 'โหมดดวลต้องมีจุดยิงที่เปิดตรงกันบนหุ่นทั้ง 2 ตัวอย่างน้อย 1 จุด');

    const bitCount = (m) => [0, 1, 2, 3, 4].filter((z) => m & (1 << z)).length;
    // avoid: a zone already lit this turn (the second of two).
    function nextZone(lane, avoid = -1) {
      const mask = avoid >= 0 ? lane.mask & ~(1 << avoid) : lane.mask;
      // Skip the last zone only with 3+ zones; with 2 that would be a predictable A, B, A, B.
      const prev = bitCount(mask) >= 3 && lane.lastZone >= 0 ? lane.lastZone : undefined;
      const options = [];
      for (let z = 0; z < ZONES; z++) if (mask & (1 << z) && z !== prev) options.push(z);
      return options[Math.floor(Math.random() * options.length)];
    }

    // RandomLights (lib/game/game_types.h): the longest a target can take with its 1 s dark
    // spell (a pair shares one), and whether the pace leaves that much per target.
    const pairMax = (r) => r.pair_min_ms + (r.max_ms - r.min_ms);
    const perTarget = (r) => Math.max(r.max_ms + 1000, r.pair_pct ? Math.ceil((pairMax(r) + 1000) / 2) : 0);
    // Port of HubSettings::applyGame's checks, in the same order and words.
    function gameRulesError(game) {
      const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
      if (!Array.isArray(game.zone_points) || game.zone_points.length !== ZONES || !game.zone_points.every((v) => int(v, 0, 100))) {
        return 'คะแนนโซนต้องเป็นตัวเลข 0–100 จำนวน 5 ค่า';
      }
      if (!int(game.wrong_penalty, 0, 100)) return 'คะแนนที่หักต้องอยู่ระหว่าง 0–100';
      if (game.grace_ms != null && !int(game.grace_ms, 0, 1000)) return 'ช่วงผ่อนผันต้องอยู่ระหว่าง 0–1000 ms';
      if (game.reload_break_ms != null && !int(game.reload_break_ms, 0, 15000)) return 'พักเปลี่ยนแม็กต้องอยู่ระหว่าง 0–15000 ms';
      if (!Array.isArray(game.difficulty) || game.difficulty.length !== 3) return 'ต้องมีค่าความยาก 3 ระดับ';
      for (let i = 0; i < 3; i++) {
        const d = game.difficulty[i];
        if (i !== 2 && !int(d.active_ms, 300, 20000)) return 'เวลาไฟติดต้องอยู่ระหว่าง 300–20000 ms';
        if (!int(d.targets_per_min, 6, 40)) return 'จำนวนเป้าต่อนาทีต้องอยู่ระหว่าง 6–40';
        const slot = Math.floor(60000 / d.targets_per_min);
        if (i !== 2 && slot < d.active_ms + 1000) {
          return `ระดับที่ ${i + 1}: ไฟติดนานเกินไปสำหรับ ${d.targets_per_min} เป้า/นาที (ต้องดับก่อนเป้าถัดไปอย่างน้อย 1 วินาที ไฟติดได้ไม่เกิน ${slot - 1000} ms)`;
        }
      }
      const hard = game.difficulty[2];
      if (Math.floor(60000 / hard.targets_per_min) < 1300) {
        return 'จำนวนเป้าต่อนาทีของระดับยากมากเกินไป (ต้องมีเวลาเป้าละอย่างน้อย 1.3 วินาที รวมไฟดับ 1 วินาที)';
      }
      const r = game.hard_random;
      if (r == null) return '';  // an older page: the hub keeps its ranges, fitted to the pace
      if (!int(r.min_ms, 300, 20000) || !int(r.max_ms, 300, 20000) || !int(r.pair_min_ms, 300, 20000) || !int(r.pair_pct, 0, 100)) {
        return 'ไฟสุ่มระดับยาก: เวลาต้องอยู่ระหว่าง 300–20000 ms และโอกาสติด 2 ดวงต้องอยู่ระหว่าง 0–100%';
      }
      if (r.min_ms > r.max_ms) return 'ไฟสุ่มระดับยาก: เวลาติดต่ำสุดต้องไม่มากกว่าสูงสุด';
      if (!randomFits(r, hard)) {
        return `ไฟสุ่มระดับยาก: ช่วงเวลานานเกินไปสำหรับ ${hard.targets_per_min} เป้า/นาที (แต่ละเป้ามีเวลา ${Math.floor(60000 / hard.targets_per_min)} ms รวมไฟดับ 1 วินาที แต่ช่วงที่ตั้งต้องใช้ถึง ${perTarget(r)} ms) ลดเวลาติดสูงสุด / เวลาติดตอนติด 2 ดวง หรือลดจำนวนเป้าต่อนาทีของระดับยาก`;
      }
      return '';
    }

    // RandomLights::fittedTo: the ranges cut down until they fit the pace.
    function fittedTo(hr, pace) {
      const r = { ...hr };
      const slot = Math.floor(60000 / pace.targets_per_min);
      if (slot < 1300) return r;
      if (r.max_ms + 1000 > slot) r.max_ms = slot - 1000;
      r.max_ms = Math.max(300, r.max_ms);
      r.min_ms = Math.max(300, Math.min(r.min_ms, r.max_ms));
      const pairMaxLimit = 2 * slot - 1000;
      if (pairMax(r) > pairMaxLimit) r.pair_min_ms = pairMaxLimit - (r.max_ms - r.min_ms);
      r.pair_min_ms = Math.max(300, r.pair_min_ms);
      r.pair_pct = Math.min(100, r.pair_pct);
      return r;
    }
    const randomFits = (r, pace) =>
      r.min_ms >= 300 && r.min_ms <= r.max_ms && r.max_ms <= 20000 && r.pair_min_ms >= 300 && pairMax(r) <= 20000 &&
      r.pair_pct >= 0 && r.pair_pct <= 100 && Boolean(pace) && Math.floor(60000 / pace.targets_per_min) >= perTarget(r);

    function enterGap(lane) {
      lane.phase = 'gap';
      lane.on = [];
      rev++;
    }

    // Fixed pace (as the hub): the game is cut into equal slots and each slot lights one
    // target (solo / IPSC: on one mannequin) or one per player together (duel). The
    // count depends only on level and time; the light comes on somewhere early in the
    // slot and is out at least 1 s before the next one.
    function scheduleSlot() {
      const latest = Math.max(0, g.slotMs - diff().active_ms - 1000);
      g.nextLightAt = g.runStart + g.slotsLit * g.slotMs + rand(0, Math.floor(latest));
    }

    function lightSlot(t) {
      const used = g.lanes.filter((l) => l.inUse);
      if (!used.length) return;
      if (g.mode === 2) {
        // Duel (as the hub): the same zone on both mannequins, lit for the same time.
        const zone = nextZone(used[0]);
        used.forEach((l) => enterActive(l, t, zone, diff().active_ms));
      } else {
        const lane = used[rand(0, used.length - 1)];
        enterActive(lane, t, nextZone(lane), diff().active_ms);
      }
      g.slotsLit++;
      scheduleSlot();
    }

    // Hard at random (port of GameEngine::lightRandom): one or two targets a turn, each lit
    // for its own random time; a duel gets the same zones and times on both mannequins.
    function lightRandom(t) {
      const r = g.rl;
      const left = g.targets - g.slotsLit;
      const used = g.lanes.filter((l) => l.inUse);
      if (!used.length) return;
      const places = g.mode === 2 ? bitCount(used[0].mask) : used.reduce((n, l) => n + bitCount(l.mask), 0);
      const pair = left >= 2 && places >= 2 && rand(0, 99) < r.pair_pct;
      const litFor = () => (pair ? rand(r.pair_min_ms, pairMax(r)) : rand(r.min_ms, r.max_ms));
      const first = litFor();
      const second = pair ? litFor() : 0;
      if (g.mode === 2) {
        const a = nextZone(used[0]);
        const b = pair ? nextZone(used[0], a) : -1;
        used.forEach((l) => {
          enterActive(l, t, a, first);
          if (b >= 0) enterActive(l, t, b, second);
        });
      } else {
        const la = used[rand(0, used.length - 1)];
        const a = nextZone(la);
        enterActive(la, t, a, first);
        if (pair) {
          let lb = used[rand(0, used.length - 1)];
          // This mannequin has no other zone: the second goes on the other one.
          if (lb === la && bitCount(la.mask) < 2) lb = used.find((l) => l !== la);
          enterActive(lb, t, nextZone(lb, lb === la ? a : -1), second);
        }
      }
      g.slotsLit += pair ? 2 : 1;
      // As the engine: planned from when this turn was due, so late ticks don't add up
      // (a stall over 0.5 s is taken from now so turns never overlap).
      scheduleRandom((t - g.nextLightAt <= 500 ? g.nextLightAt : t) + Math.max(first, second));
    }

    // The next turn: 1 s dark at least, plus a random wait from the time to spare after
    // keeping back the slowest time for every target still to come (as the hub).
    function scheduleRandom(turnOutAt) {
      const left = g.targets - g.slotsLit;
      const earliest = turnOutAt + 1000;
      if (left <= 0) return;
      const spare = g.endsAt - earliest - left * perTarget(g.rl);
      const turns = Math.floor((left * 100) / (100 + g.rl.pair_pct));
      const share = turns > 1 ? Math.floor((spare * 2) / turns) : spare;
      g.nextLightAt = earliest + (spare > 0 ? rand(0, Math.min(share, spare)) : 0);
    }

    function enterActive(lane, t, zone, litMs) {
      const target = { zone, litAt: t, endsAt: t + litMs, botAt: 0, botZone: -1 };
      lane.on.push(target);
      lane.lastZone = zone;
      lane.phase = 'active';
      if (bot) scheduleBot(target, t);
      rev++;
    }

    // A lit target was hit or went out; the lane shows feedback once its last one is done.
    function targetDone(lane, target, t, hit) {
      lane.on = lane.on.filter((x) => x !== target);
      lane.prev[target.zone] = { litAt: target.litAt, changedAt: t, wasMiss: !hit };
      if (!lane.on.length) {
        lane.phase = hit ? 'feedback_hit' : 'feedback_miss';
        lane.phaseEndsAt = t + (hit ? timing.feedbackHit : timing.feedbackMiss);
      }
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
    }

    // IPSC (port of GameEngine::ipscHit): two rounds put a lit target out; the last one ends the run.
    function ipscHit(laneIdx, zone, t) {
      const lane = g.lanes[laneIdx];
      const bit = 1 << zone;
      if (!(lane.lit & bit)) return;
      const second = Boolean(lane.tapped & bit);
      const at = Math.max(0, Math.round(t - g.runStart));
      g.shots.push([laneIdx, zone, second ? 2 : 1, at]);
      emit({ t: 'event', kind: second ? 'hit' : 'tap', lane: laneIdx, zone, player: 0, points: 0, rt_ms: 0, late: false, at_ms: at });
      if (!second) {
        lane.tapped |= bit;
      } else {
        lane.tapped &= ~bit;
        lane.lit &= ~bit;
        if (!lane.lit) lane.phase = 'gap';
        g.players[0].hits++;
        g.players[0].zoneHits[zone]++;
        g.slotsLit++;
      }
      rev++;
      if (g.slotsLit >= g.targets) finish('finished');
    }

    // Demo bot in IPSC: finishes a double tap fast, then moves to another lit target.
    function ipscBot(t) {
      const lit = [];
      g.lanes.forEach((l, li) => [0, 1, 2, 3, 4].forEach((z) => l.lit & (1 << z) && lit.push([li, z, Boolean(l.tapped & (1 << z))])));
      if (!lit.length) return;
      const [li, z, tapped] = lit.find((x) => x[2]) ?? lit[rand(0, lit.length - 1)];
      ipscHit(li, z, t);
      g.botAt = t + (tapped ? rand(450, 900) : rand(180, 320));
    }

    function onHit(laneIdx, zone, t) {
      if (g.state === 'countdown' && g.waitReady) return readyHit(laneIdx, zone, t);
      if (g.state !== 'running') return;
      if (g.reload === 'break') return; // changing magazines: rounds fired now don't count
      const lane = g.lanes[laneIdx];
      if (!lane?.inUse) return;
      if (!(lane.mask & (1 << zone))) return;  // zone not in play on this mannequin: noise only
      if (g.mode === 3) return ipscHit(laneIdx, zone, t);
      const target = lane.phase === 'active' ? lane.on.find((x) => x.zone === zone) : null;
      if (target) {
        scoreHit(laneIdx, zone, Math.max(0, Math.round(t - target.litAt)), false);
        targetDone(lane, target, t, true);
        return;
      }
      const prev = lane.prev[zone];
      if (prev) {
        if (prev.wasMiss && t - prev.changedAt <= settings.game.grace_ms) {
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
      g.waitReady = false;
      g.reload = null;
      g.lanes.forEach((l) => {
        l.phase = 'inactive';
        l.on = [];
      });
      let winner = -1;
      if (g.mode === 2) {
        const [a, b] = g.players;
        if (a.score !== b.score) winner = a.score > b.score ? 0 : 1;
        else if (a.hits !== b.hits) winner = a.hits > b.hits ? 0 : 1;
      }
      g.state = 'finished';
      let ipsc = {};
      if (g.mode === 3) {
        // IPSC: targets left standing, the run's time and every shot (as the hub).
        g.players[0].misses = g.targets - g.slotsLit;
        g.elapsed = g.shots.reduce((m, s) => Math.max(m, s[3]), 0);
        ipsc = { elapsed_ms: g.elapsed, shots: g.shots.map((s) => [...s]) };
      }
      const test = !!g.sale?.test;
      const id = test ? 0 : (history.at(-1)?.id ?? 0) + 1;
      g.last = {
        id, ts: Date.now(), mode: g.mode === 2 ? 'duel' : g.mode === 3 ? 'ipsc' : 'solo', difficulty: DIFF_KEYS[g.difficulty],
        duration_s: g.duration, ended: reason, winner, targets: g.targets, targets_shown: g.slotsLit,
        players: g.players.map((p, i) => ({
          ...playerJson(p),
          ...(g.sale?.guns[i] ? { gun: g.sale.guns[i] } : {}),
          ...(g.memberIds?.[i] ? { member: g.memberIds[i] } : {}),
          price: g.sale?.each[i] ?? 0,
        })),
        charged: !!g.sale?.charged, ...(g.sale?.charged && g.sale?.pay ? { pay: g.sale.pay } : {}), ...(g.sale?.free ? { free: true } : {}),
        trial: !!g.sale?.trial, price: g.sale?.price ?? 0,
        ...ipsc,
        ...(test ? { test: true } : {}),
        ...(g.sale?.ref ? { ref: g.sale.ref } : {}),
        ...(g.restarting ? { restarted: true } : {}),
      };
      if (!test) history.push(g.last);
      rev++;
      emit({ t: 'result', game: g.last });
    }

    function tick() {
      const t = now();
      if (g.state === 'countdown' && g.waitReady) {
        if (bot) readyBot(t);
      } else if (g.state === 'countdown' && t >= g.countdownEndsAt && g.mode === 3) {
        // IPSC start signal: every target lights at once.
        g.state = 'running';
        g.runStart = t;
        g.endsAt = t + 300000;
        g.lanes.forEach((l) => {
          l.on = [];
          l.tapped = 0;
          if (!l.inUse) return; // a mannequin not in play stays dark (as the hub)
          l.phase = 'active';
          l.lit = l.mask;
        });
        if (bot) g.botAt = t + rand(500, 900);
        rev++;
      } else if (g.state === 'running' && g.mode === 3) {
        if (t >= g.endsAt) return finish('stopped');
        if (bot && g.botAt && t >= g.botAt) ipscBot(t);
        else if (bot && !g.botAt) g.botAt = t + rand(300, 700);
      } else if (g.state === 'countdown' && t >= g.countdownEndsAt) {
        g.state = 'running';
        g.endsAt = t + g.duration * 1000;
        g.runStart = t;
        g.lanes.forEach((l) => l.inUse && enterGap(l));
        if (g.random) scheduleRandom(t - 1000);
        else scheduleSlot();
        rev++;
      } else if (g.state === 'running' && g.reload === 'break') {
        if (t >= g.reloadEndsAt) endReload(t);
      } else if (g.state === 'running') {
        if ((g.reload ? g.reloadFrom : t) >= g.endsAt) return finish('finished');
        g.lanes.forEach((lane, idx) => {
          if (!lane.inUse) return;
          if (lane.phase === 'active') {
            for (const target of [...lane.on]) {
              if (bot && target.botAt && t >= target.botAt) {
                target.botAt = 0;
                onHit(idx, target.botZone, t);
              }
            }
            // Each lit target goes out on its own time.
            for (const target of [...lane.on]) {
              if (t < target.endsAt) continue;
              g.players[lane.player].misses++;
              emit({ t: 'event', kind: 'miss', lane: idx, zone: target.zone, player: lane.player, points: 0, rt_ms: 0, late: false });
              targetDone(lane, target, t, false);
            }
            return;
          }
          if (lane.phase.startsWith('feedback') && t >= lane.phaseEndsAt) enterGap(lane);
        });
        if (g.reload === 'pending') {
          // The last targets before the break go out on their own time; then the break.
          if (!g.lanes.some((l) => l.inUse && l.phase === 'active')) {
            g.reload = 'break';
            g.reloadEndsAt = t + settings.game.reload_break_ms;
            rev++;
          }
        } else if (g.slotsLit < g.targets && t >= g.nextLightAt && reloadDue()) {
          g.reload = 'pending';
          g.reloadFrom = t;
          rev++;
        } else if (g.slotsLit < g.targets && t >= g.nextLightAt) (g.random ? lightRandom : lightSlot)(t);
      }
      if (rev !== lastSentRev || t - lastSent > 1000) sendState();
    }

    // Break k (from 1) comes once k/(breaks+1) of the targets have been lit.
    function reloadDue() {
      if (g.reloadsDone >= g.reloadBreaks) return false;
      return g.slotsLit >= Math.floor((g.targets * (g.reloadsDone + 1)) / (g.reloadBreaks + 1));
    }

    // Back to the game: what is still to come moves on by the time the clock stood
    // still (GameEngine::endReload). No grace carries over the break.
    function endReload(t) {
      const shift = t - g.reloadFrom;
      g.endsAt += shift;
      g.runStart += shift;
      g.nextLightAt += shift;
      g.lanes.forEach((l) => l.inUse && (l.phaseEndsAt += shift));
      g.reload = null;
      g.reloadEndsAt = 0;
      g.reloadsDone++;
      rev++;
    }

    // The bot says ready a moment after the start, one mannequin at a time.
    function readyBot(t) {
      if (!g.botReadyAt) g.botReadyAt = t + rand(1200, 2200);
      if (t < g.botReadyAt) return;
      g.botReadyAt = t + rand(500, 1200);
      const li = g.lanes.findIndex((l, i) => l.inUse && !(g.readyMask & (1 << i)));
      if (li >= 0) readyHit(li, g.lanes[li].readyZone, t);
    }

    function scheduleBot(target, t) {
      const roll = Math.random();
      if (roll < 0.12) return; // too slow this time
      target.botAt = t + rand(Math.min(450, target.endsAt - t - 100), Math.min(target.endsAt - t - 100, 1800));
      target.botZone = roll < 0.88 ? target.zone : (target.zone + rand(1, 4)) % ZONES;
    }

    function snapshot() {
      const t = now();
      let remaining = 0;
      // A reload break stops the clock where it stood.
      if (g.state === 'running') remaining = Math.max(0, g.endsAt - (g.reload ? g.reloadFrom : t));
      else if (g.state === 'paused') remaining = g.endsAt ? g.endsAt - (g.reload ? g.reloadFrom : g.pausedAt) : g.duration * 1000;
      else if (g.state === 'countdown') remaining = g.duration * 1000;
      return {
        t: 'state', rev, now: t, busy: xt.active ? 'tuning' : null,
        game: {
          state: g.state, run: g.run ?? 0, mode: g.mode, difficulty: g.difficulty, duration_s: g.duration,
          ...(g.state === 'paused' ? { interrupted: !!g.interrupted, ...(g.pauseReason ? { pause_reason: g.pauseReason } : {}) } : {}),
          ...(g.reloadBreaks ? { reloads: g.reloadBreaks, reloads_done: g.reloadsDone } : {}),
          ...((g.state === 'running' || g.state === 'paused') && g.reload
            ? { reload: g.reload, ...(g.reload === 'break' ? { reload_ends_at: g.reloadEndsAt } : {}) }
            : {}),
          countdown_ends_at: g.countdownEndsAt, ends_at: g.endsAt, remaining_ms: remaining,
          ...(waitingReady() ? { ready_wait: true, ready_mask: g.readyMask } : {}),
          targets: g.targets ?? 0, targets_shown: g.slotsLit ?? 0,
          ...(g.mode === 3
            ? {
                started_at: g.runStart ?? 0,
                elapsed_ms:
                  g.state === 'running' ? t - g.runStart : g.state === 'paused' && g.endsAt ? g.pausedAt - g.runStart : g.state === 'finished' ? g.elapsed ?? 0 : 0,
              }
            : {}),
          players: g.players.map(playerJson),
          lanes: (g.lanes.length ? g.lanes : [{}, {}]).map((l) => ({
            in_use: l.inUse ?? true,
            phase: l.phase ?? 'inactive', target: l.on?.[0]?.zone ?? -1, player: l.player ?? 0,
            lit: g.mode === 3 ? l.lit ?? 0 : l.phase === 'active' ? (l.on ?? []).reduce((m, x) => m | (1 << x.zone), 0) : 0,
            tapped: l.tapped ?? 0,
            ...(waitingReady() && l.inUse && l.readyZone >= 0 ? { ready_zone: l.readyZone } : {}),
          })),
        },
        nodes: online.map((on, i) => ({ id: i + 1, online: on, rssi: -44 - i * 6 })),
      };
    }

    function waitingReady() {
      return (g.state === 'countdown' || g.state === 'paused') && !g.endsAt && Boolean(g.waitReady);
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
      // As App::laneNodesOnline: only the mannequins this game uses must be back.
      if (g.lanes.some((l, i) => l.inUse && !online[i])) return error('node_offline', 'รอให้หุ่นที่ใช้ในเกมนี้กลับมาออนไลน์ก่อน');
      const t = now();
      if (!g.endsAt) {
        // Still waiting for ready (who was ready stays ready), or count down again.
        g.state = 'countdown';
        if (!g.waitReady) g.countdownEndsAt = t + countdownFor(g.mode);
        g.botReadyAt = 0;
      } else {
        const shift = t - g.pausedAt;
        if (g.reload) {
          g.reloadFrom += shift;
          if (g.reload === 'break') g.reloadEndsAt += shift;
        }
        g.pauseReason = null;
        g.endsAt += shift;
        g.runStart += shift;
        g.nextLightAt += shift;
        if (g.botAt) g.botAt += shift;
        g.lanes.forEach((l) => {
          l.phaseEndsAt += shift;
          (l.on ?? []).forEach((x) => {
            x.litAt += shift;
            x.endsAt += shift;
            if (x.botAt) x.botAt += shift;
          });
          Object.values(l.prev ?? {}).forEach((p) => {
            p.changedAt += shift;
            p.litAt += shift;
          });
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
          // link stats (real hub: node_registry.h); mannequin 2 shows a shaky link for the UI
          rssi_raw: -44 - i * 6 + rand(-6, 6), rssi_min: -52 - i * 10, rssi_max: -40 - i * 4,
          gap_ms: i ? 2600 : 520, drops: i ? 3 : 0,
        })),
        // channel survey (real hub: channel_survey.h): channel 1 crowded, 11 quiet
        radio: { channel: 1, forced: false, count: [5, 1, 2, 0, 0, 3, 1, 0, 0, 0, 1, 0, 0], strongest: [-48, -80, -71, 0, 0, -66, -85, 0, 0, 0, -88, 0, 0] },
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
          role = roleFor(cmd.pin);
          admin = role > 0;
          emit({ t: 'auth', ok: admin, role });
          if (admin) {
            emit({ t: 'settings', settings });
            emit(nodesDetail());
            emit(storageMsg());
          }
          return;
        case 'logout':
          role = 0;
          admin = false;
          return emit({ t: 'auth', ok: false, role: 0 });
        case 'start': return start(cmd);
        case 'order':
        case 'order_paid':
        case 'order_cancel':
        case 'order_want':
          return orderCommand(cmd);
        case 'member_register':
        case 'member_login':
        case 'member_suggest':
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
        case 'pause':
          g.pauseReason = null;
          return pause();
        case 'pause_reason':
          if (g.state !== 'paused') return;
          g.pauseReason = ['gun', 'ammo'].includes(cmd.reason) ? cmd.reason : null;
          rev++;
          return;
        case 'resume': return resume();
        case 'ready_go':
          if (g.state === 'countdown' && g.waitReady) beginCountdown(now());
          return;
        case 'restart': return restart(cmd);
        case 'reset':
          if (g.state === 'finished') { g.state = 'idle'; rev++; }
          return;
        case 'sim_hit':
          // The demo lets anyone tap to shoot; on the real hub this needs the admin PIN
          // (or test mode with simulated mannequins).
          if (g.state !== 'running' && !(g.state === 'countdown' && g.waitReady)) return error('not_running', 'ยังไม่ได้เริ่มเกม');
          return onHit(cmd.node - 1, cmd.zone, now());
      }
      if (!admin) return error('auth_required', 'ต้องใส่ PIN ผู้ดูแลก่อน');
      if (role < requiredRole(cmd.t)) return error('forbidden', `ต้องเป็น${ROLE_NAMES[requiredRole(cmd.t)]}ขึ้นไปจึงทำได้`);
      switch (cmd.t) {
        case 'get_settings': return emit({ t: 'settings', settings });
        case 'ota_check':
          return emit({ t: 'ota', supported: true, wifi: true, checked: true, checked_ago_s: 0, hub_build: 105, web_build: 105, latest: 105,
            commit: 'demo', message: '(จำลอง) ไม่มีเวอร์ชันใหม่', date: '', phase: 'idle', step: '', percent: 0, error: '', notice: '',
            nodes: [1, 2].map((id) => ({ id, online: online[id - 1], build: 105, updating: false, percent: 0 })) });
        case 'ota_install': return toast('(จำลอง) ไม่มีอะไรต้องติดตั้ง');
        case 'led_test': return toast(`(จำลอง) ไฟโซน ${cmd.zone + 1} ของหุ่น ${cmd.node} ติดสีเขียว 2 วินาที`);
        case 'identify':
        case 'calibrate':
        case 'reboot_node':
          if (['countdown', 'running'].includes(g.state)) return error('busy', 'กำลังเล่นอยู่ กดพักเกมก่อน');
          if (cmd.t === 'calibrate') return ok('calibrate', `(จำลอง) หุ่น ${cmd.node} calibrate แล้ว`);
          if (cmd.t === 'reboot_node') return ok('reboot_node', `(จำลอง) รีสตาร์ทหุ่น ${cmd.node}`);
          return ok('identify', `(จำลอง) หุ่น ${cmd.node} กระพริบไฟ`);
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
          {
            // As the hub: a level saved without targets_per_min (old firmware) keeps its values.
            cmd.game.difficulty = cmd.game.difficulty?.map?.((d, i) => (d?.targets_per_min == null ? settings.game.difficulty[i] : d)) ?? cmd.game.difficulty;
            const why = gameRulesError(cmd.game);
            if (why) return error('invalid', why);
          }
          {
            const hr = cmd.game.hard_random ?? fittedTo(settings.game.hard_random, cmd.game.difficulty[2]);
            settings.game = {
              ...settings.game,
              ...cmd.game,
              hard_random: { min_ms: hr.min_ms, max_ms: hr.max_ms, pair_min_ms: hr.pair_min_ms, pair_pct: hr.pair_pct },
              // As the hub: hard's fixed time is the longest random light.
              difficulty: cmd.game.difficulty.map((d, i) => (i === 2 ? { ...d, active_ms: hr.max_ms } : d)),
            };
          }
          emit({ t: 'config', game: settings.game, pricing: settings.pricing, lane_zones: laneZones() });
          emit({ t: 'settings', settings });
          return ok('save_game', 'บันทึกค่าเกมแล้ว');
        case 'save_pricing': {
          if (['countdown', 'running', 'paused'].includes(g.state)) return error('busy', 'แก้ราคาได้เฉพาะตอนไม่มีเกม');
          const np = cmd.pricing;
          if (!np.durations_s.length || np.guns.some((x) => !x.name)) return error('invalid', 'ชื่อปืนต้องไม่ว่าง และต้องมีเวลาเล่นอย่างน้อย 1 แบบ');
          if (np.enabled && !np.guns.length) return error('invalid', 'เปิดระบบรับเงินต้องมีปืนอย่างน้อย 1 รายการ');
          // As HubSettings::applyPricing: power and magazine size (a gun without them gets its kind's).
          for (const gun of np.guns) {
            Object.assign(gun, { ...gunDefaults(gun.kind), ...gun });
            if (!['battery', 'gas', 'spring'].includes(gun.power)) return error('invalid', 'ระบบปืนต้องเป็น แบตเตอรี่ แก๊ส หรือสปริง');
            if (!(Number.isInteger(gun.mag_rounds) && gun.mag_rounds >= 1 && gun.mag_rounds <= 500)) return error('invalid', 'แม็กต้องจุ 1–500 นัด');
          }
          // The picture is not part of the form (as on the hub).
          settings.pricing = { ...np, pay_image: settings.pricing.pay_image, pay_image_url: settings.pricing.pay_image_url };
          emit({ t: 'config', game: settings.game, pricing: settings.pricing, lane_zones: laneZones() });
          emit({ t: 'settings', settings });
          return ok('save_pricing', 'บันทึกราคาและรายการปืนแล้ว');
        }
        case 'pay_image_demo': // the demo's stand-in for POST /api/pay-image
        case 'pay_image_delete': {
          const url = cmd.t === 'pay_image_demo' ? String(cmd.url ?? '') : '';
          settings.pricing = { ...settings.pricing, pay_image: url ? Date.now() : 0, pay_image_url: url };
          emit({ t: 'config', game: settings.game, pricing: settings.pricing, lane_zones: laneZones() });
          emit({ t: 'settings', settings });
          return url ? ok('pay_image', 'บันทึกรูปรับเงินแล้ว') : ok('pay_image_delete', 'ลบรูปรับเงินแล้ว');
        }
        case 'save_hardware':
          settings.hardware = { ...settings.hardware, ...cmd.hardware };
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
          settings.wifi = { ...cmd.wifi, password: cmd.wifi.password || settings.wifi.password }; // blank: keep it
          emit({ t: 'settings', settings });
          return ok('save_wifi', 'บันทึกแล้ว รีสตาร์ท hub เพื่อใช้ค่า WiFi ใหม่');
        case 'set_pins': {
          const next = { ...pins };
          for (const k of ['staff', 'manager', 'director']) {
            const v = String(cmd.pins?.[k] ?? '');
            if (!v) continue;
            if (!/^\d{4,8}$/.test(v)) return error('invalid', 'PIN ต้องเป็นตัวเลข 4–8 หลัก');
            next[k] = v;
          }
          if (new Set(Object.values(next)).size < 3) return error('invalid', 'PIN ของพนักงาน ผู้จัดการ และเจ้าของต้องไม่ซ้ำกัน');
          Object.assign(pins, next);
          return ok('set_pins', 'เปลี่ยน PIN แล้ว');
        }
        case 'delete_games': {
          // As the hub: up to 20 at a time, gone from every list (board, SD and cloud).
          const ids = [...new Set((cmd.ids ?? []).map(Number).filter((id) => id > 0))].sort((a, b) => a - b);
          if (!ids.length) return error('bad_request', 'ยังไม่ได้เลือกเกม');
          if (ids.length > 20) return error('bad_request', 'ลบได้ครั้งละไม่เกิน 20 เกม');
          for (let i = history.length - 1; i >= 0; i--) if (ids.includes(history[i].id)) history.splice(i, 1);
          ok('delete_games', `ลบ ${ids.length} เกมแล้ว`);
          return emit({ t: 'games_deleted', ids });
        }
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
        <button class="btn small" type="button" id="demo-drop"></button>
        ${shop ? `<a class="btn small" href="./" id="demo-exit"></a>` : ''}`;
      const label = () => {
        document.getElementById('demo-hint').innerHTML = shop
          ? t('<b>ทดสอบแบบสนามจริง</b> (จำลอง ใช้ราคาและค่าเกมของร้าน ไม่มีผลกับสนามจริง) · แตะโซนบนหุ่นในหน้าเกมเพื่อยิง · PIN พนักงาน 1111 · ผู้จัดการ 1212 · เจ้าของ 1922')
          : t('<b>โหมดทดลอง</b> · แตะโซนบนหุ่นในหน้าเกมเพื่อยิง · PIN พนักงาน 1111 · ผู้จัดการ 1212 · เจ้าของ 1922');
        document.getElementById('demo-bot').textContent = bot ? t('บอทยิง: เปิด') : t('บอทยิง: ปิด');
        document.getElementById('demo-drop').textContent = online[1] ? t('ทำให้หุ่น 2 หลุด') : t('ให้หุ่น 2 กลับมา');
        const exit = document.getElementById('demo-exit');
        if (exit) exit.textContent = t('ออกจากโหมดทดสอบ');
      };
      label();
      window.addEventListener('langchange', label);
      document.getElementById('demo-bot').addEventListener('click', () => {
        bot = !bot;
        label();
        if (bot) g.lanes.forEach((l) => l.phase === 'active' && (l.on ?? []).forEach((x) => scheduleBot(x, now())));
      });
      document.getElementById('demo-drop').addEventListener('click', () => {
        online[1] = !online[1];
        label();
        // As App::onNodesDropped: only a mannequin in this game interrupts it.
        const inGame = ['running', 'countdown', 'paused'].includes(g.state) && g.lanes[1]?.inUse;
        if (!online[1] && inGame) g.interrupted = true;
        if (!online[1] && inGame && g.state !== 'paused') {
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

  // The shop's settings over the demo defaults. The hub's hello has no grace time, Wi-Fi
  // or sensor values (the defaults stay) and its payment picture is on the hub only.
  function applyShop(settings, hello) {
    const game = hello.game ?? {};
    if (Array.isArray(game.zone_points) && game.zone_points.length === ZONES) settings.game.zone_points = [...game.zone_points];
    if (typeof game.wrong_penalty === 'number') settings.game.wrong_penalty = game.wrong_penalty;
    if (game.countdown_ms > 0) settings.game.countdown_ms = game.countdown_ms;
    if (typeof game.ready_check === 'boolean') settings.game.ready_check = game.ready_check;
    if (Number.isInteger(game.reload_break_ms)) settings.game.reload_break_ms = game.reload_break_ms;
    if (Array.isArray(game.difficulty) && game.difficulty.length === 3) {
      settings.game.difficulty = game.difficulty.map((d) => ({ active_ms: d.active_ms, targets_per_min: d.targets_per_min }));
    }
    // A hub from before random hard sends none: the defaults (fitted to its pace at start).
    if (game.hard_random && typeof game.hard_random.max_ms === 'number') {
      const { min_ms, max_ms, pair_min_ms, pair_pct } = game.hard_random;
      settings.game.hard_random = { min_ms, max_ms, pair_min_ms, pair_pct };
    }
    if (hello.pricing && Array.isArray(hello.pricing.durations_s)) {
      settings.pricing = { ...settings.pricing, ...hello.pricing, pay_image: 0, pay_image_url: '' };
      // A hub from before power and magazine size: what each gun's kind usually is.
      settings.pricing.guns = (settings.pricing.guns ?? []).map((gun) => ({ ...gunDefaults(gun.kind), ...gun }));
    }
    (hello.lane_zones ?? []).slice(0, LANES).forEach((mask, i) => {
      if (mask >= 1 && mask <= 31) settings.nodes[i].zones_enabled = mask;
    });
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
      const targets = Math.floor((duration / 60) * [15, 20, 24][difficulty]);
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
        charged: true, pay: id % 3 === 0 ? 'cash' : 'transfer', trial: false, price: price * players.length,
      });
    }
    // ?demo&many=2000: that many more players this week, to try the long boards.
    const many = Math.min(5000, Number(new URLSearchParams(location.search).get('many')) || 0);
    for (let k = 0; k < many; k++) {
      const p = player(`${window.I18N?.lang === 'en' ? 'Player' : 'ผู้เล่น'} ${k + 1}`, 60, 1);
      Object.assign(p, { gun: 'AR GBB', price: 150 });
      games.push({
        id: games.length + 1, ts: Date.now() - rnd(1, 3000) * 60000, mode: 'solo', difficulty: 'normal', duration_s: 60,
        ended: 'finished', winner: -1, players: [p], charged: true, pay: 'cash', trial: false, price: 150,
      });
    }
    return games;
  }

  window.TargetRangeDemo = { create };
})();
