/* Target Range phone UI.
 *
 * Talks to the hub over one WebSocket (/ws). The hub owns all game state and
 * pushes it here; this file only renders it and sends commands. Message
 * formats are defined in src/hub/messages.cpp — keep both sides in sync.
 *
 * Open with ?demo to run against an in-browser simulated hub (web/demo.js).
 */
(() => {
  'use strict';

  // ------------------------------------------------------------------ constants

  // Zone 3 is both legs: two plates that light together, either one scores.
  const ZONES = ['หัว', 'อก', 'ขา', 'ไหล่', 'แขน'];
  const GUN_KINDS = { long: 'ปืนยาว', short: 'ปืนสั้น', electric: 'ปืนไฟฟ้า' };
  const GUN_POWERS = { battery: 'แบตเตอรี่', gas: 'แก๊ส', spring: 'สปริง' };
  const MAX_MAG_ROUNDS = 500; // kMaxMagRounds (lib/game/pricing.h)
  // fillGunDefaults (lib/game/pricing.cpp): a gun from a hub that does not send these yet.
  const gunDefaults = (kind) =>
    kind === 'electric' ? { power: 'battery', mag_rounds: 120 } : kind === 'short' ? { power: 'gas', mag_rounds: 20 } : { power: 'gas', mag_rounds: 30 };
  const gunSpec = (g) => ({ ...gunDefaults(g?.kind), ...(g?.power ? { power: g.power } : {}), ...(g?.mag_rounds ? { mag_rounds: g.mag_rounds } : {}) });
  // roundsFor / magsFor (lib/game/pricing.cpp): 1.5 rounds a target (IPSC: 2 hits each) + 5 spare.
  const roundsFor = (targets, ipsc) => Math.floor((targets * (ipsc ? 2 : 1) * 3 + 1) / 2) + 5;
  const magsFor = (rounds, mag) => Math.max(1, Math.ceil(rounds / Math.max(1, mag)));
  // What a player should load for a game with this gun. null: no gun or no target count.
  const ammoPlan = (gun, targets, ipsc) => {
    if (!gun || !targets) return null;
    const spec = gunSpec(gun);
    const rounds = roundsFor(targets, ipsc);
    const mags = magsFor(rounds, spec.mag_rounds);
    return { rounds, mags, mag: spec.mag_rounds, power: spec.power, swaps: mags - 1 };
  };
  // Why staff paused a game (hub App::pauseReason_).
  const PAUSE_REASONS = { gun: 'ปืนมีปัญหา', ammo: 'เติมกระสุน/แก๊ส' };
  const POWER_CHECK = { gas: 'เติมแก๊สให้เต็มทุกแม็ก', battery: 'ชาร์จแบตให้เต็ม', spring: 'ลองยิงก่อน 1 นัด' };
  const ammoText = (a) =>
    `${t('เตรียม ~{r} นัด · {m} แม็ก (แม็กละ {n})', { r: a.rounds, m: a.mags, n: a.mag })} · ${
      a.swaps ? t('เปลี่ยนแม็ก {n} ครั้ง', { n: a.swaps }) : t('แม็กเดียวพอ')
    }`;
  // Game mode "IPSC test speed": every zone lights at once, two hits put one out, the
  // run ends when all are out. Sold, saved and ranked like the others, by fastest time.
  const IPSC = 3;
  const MAX_RELOAD_BREAKS = 3; // kMaxReloadBreaks in lib/game/game_types.h
  // Ranking page: the season-points board (every mode together) in place of a game mode.
  const POINTS = 0;
  const PERIODS = ['day', 'week', 'month', 'all'];
  // Targets a game shows (per player in a duel): the level's pace times the play
  // time, whatever the shooting speed. Same formula as targetCount() in lib/game/game_types.h.
  const targetCount = (level, seconds) => {
    const d = S.hello?.game?.difficulty?.[level];
    return d?.targets_per_min ? Math.floor((seconds * d.targets_per_min) / 60) : 0;
  };
  const DIFFICULTY = ['ง่าย', 'ปานกลาง', 'ยาก'];
  const DIFFICULTY_KEYS = ['easy', 'normal', 'hard'];
  const DURATIONS = [30, 60, 90, 120];
  const LANES = 2;
  const QUERY = new URLSearchParams(location.search);
  const DEMO = QUERY.has('demo');
  // ?demo=shop: the simulated hub with the real range's settings and games, opened by a
  // developer from the public site to play through what customers do (see boot below).
  const SHOP_SIM = DEMO && QUERY.get('demo') === 'shop';
  // Live view over the internet (phase 1, read only): GitHub Pages, or ?cloud anywhere.
  // Live view over the internet (phase 1, read only): on the public site (the domain in
  // web/cloud-config.js publicUrl, or any github.io address), or ?cloud anywhere.
  const PUBLIC_HOST = (() => {
    try {
      return new URL(window.TR_CLOUD?.publicUrl ?? '').hostname;
    } catch {
      return '';
    }
  })();
  const isAllowedGithubIoHost = (hostname) => {
    const host = String(hostname ?? '').toLowerCase();
    if (host === 'github.io') return true;
    const parts = host.split('.');
    return parts.length === 3 && parts[1] === 'github' && parts[2] === 'io';
  };
  // The public site (or ?cloud): the live view, and there the simulator is for developers only.
  const PUBLIC_SITE =
    Boolean(window.TR_CLOUD) &&
    (QUERY.has('cloud') || location.hostname === PUBLIC_HOST || isAllowedGithubIoHost(location.hostname));
  const CLOUD = !DEMO && PUBLIC_SITE;
  const FEED_LENGTH = 6;
  const FLASH_MS = { hit: 350, wrong: 250, tap: 150 };
  const HOLD_TO_STOP_MS = 900;
  const COLOR_ORDERS = ['RGB', 'GRB', 'BRG', 'RBG', 'GBR', 'BGR'];
  const MIN_GAP_MS = 1000; // lib/game/game_types.h kMinGapMs
  const MIN_TARGETS_PER_MIN = 6; // kMinTargetsPerMin
  const MAX_TARGETS_PER_MIN = 40; // kMaxTargetsPerMin
  const HARD = 2; // Difficulty::Hard: always lit at random (hard_random)

  // Admin rules form: under each level, the targets every play time on the price list
  // gives, or why the values can't be saved.
  // The hard level's random lights from the rules form (seconds in the form, ms on the wire).
  function readHardRandom() {
    const ms = (id) => Math.round(Number(document.getElementById(id)?.value) * 1000);
    return {
      min_ms: ms('hr-min'),
      max_ms: ms('hr-max'),
      pair_min_ms: ms('hr-pair'),
      pair_pct: Number(document.getElementById('hr-pct')?.value),
    };
  }
  // Same check as RandomLights::isValid (lib/game/game_types.h): the hard pace must leave
  // each target its longest time plus the 1 s dark spell (a pair shares one dark spell).
  function showHardRandomPreview() {
    const out = document.getElementById('hr-preview');
    if (!out) return;
    const r = readHardRandom();
    const tpm = Number(document.getElementById('tpm-2')?.value);
    const slot = tpm > 0 ? Math.floor(60000 / tpm) : 0;
    const pairMax = r.pair_min_ms + (r.max_ms - r.min_ms);
    const need = Math.max(r.max_ms + MIN_GAP_MS, r.pair_pct ? Math.ceil((pairMax + MIN_GAP_MS) / 2) : 0);
    const s = (ms) => (ms / 1000).toFixed(1);
    if (!(r.min_ms >= 300 && r.max_ms <= 20000 && r.pair_min_ms >= 300 && r.pair_pct >= 0 && r.pair_pct <= 100)) {
      out.textContent = 'เวลาต้องอยู่ระหว่าง 0.3–20 วินาที และโอกาสติด 2 ดวงต้องอยู่ระหว่าง 0–100%';
    } else if (r.min_ms > r.max_ms) {
      out.textContent = 'เวลาติดต่ำสุดต้องไม่มากกว่าสูงสุด';
    } else if (pairMax > 20000) {
      out.textContent = 'ตอนติด 2 ดวง ไฟติดนานได้ไม่เกิน 20 วินาที';
    } else if (need > slot) {
      out.textContent = `นานเกินไป: ระดับยาก ${tpm} เป้า/นาที ให้เวลาเป้าละ ${s(slot)} วิ (รวมไฟดับ 1 วิ) แต่ค่านี้ต้องใช้ ${s(need)} วิ · ลดเวลาติดสูงสุด, เวลาตอนติด 2 ดวง หรือลดเป้าต่อนาทีของระดับยาก`;
    } else {
      out.textContent = `ดวงเดียว: ติด ${s(r.min_ms)}–${s(r.max_ms)} วิ · ${r.pair_pct ? `2 ดวงพร้อมกัน (โอกาส ${r.pair_pct}%): แต่ละดวงติด ${s(r.pair_min_ms)}–${s(pairMax)} วิ และดับไม่พร้อมกัน` : 'ไม่ติด 2 ดวงพร้อมกัน'}`;
    }
  }

  function showPacePreview() {
    showHardRandomPreview();
    [0, 1, 2].forEach((i) => {
      const out = document.getElementById(`pace-${i}`);
      if (!out) return;
      const tpm = Number(document.getElementById(`tpm-${i}`)?.value);
      // Hard: the longest random light stands in for the fixed time (the hub keeps them equal).
      const active = i === HARD ? readHardRandom().max_ms : Number(document.getElementById(`act-${i}`)?.value);
      const maxActive = tpm > 0 ? Math.floor(60000 / tpm) - MIN_GAP_MS : 0;
      if (!(tpm >= MIN_TARGETS_PER_MIN && tpm <= MAX_TARGETS_PER_MIN)) {
        out.textContent = `เป้าต่อนาทีต้องอยู่ระหว่าง ${MIN_TARGETS_PER_MIN}–${MAX_TARGETS_PER_MIN}`;
      } else if (active > maxActive) {
        out.textContent = `ไฟติดนานเกินไป: ที่ ${tpm} เป้า/นาที ไฟติดได้ไม่เกิน ${maxActive} ms`;
      } else {
        const durations = S.settings?.pricing?.durations_s ?? S.hello?.pricing?.durations_s ?? [30, 60];
        out.textContent = durations.map((sec) => `${sec} วิ = ${Math.floor((sec * tpm) / 60)} เป้า`).join(' · ');
      }
    });
  }

  // ------------------------------------------------------------------ helpers

  const { t, tHub, playerName } = window.I18N;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  // Trusted UI text (from t()) with each space-separated phrase kept whole, so Thai lines
  // break between phrases, not inside a word. A number stays with the word after it, and
  // a "·" with the phrase before it. CSS: .ph.
  const phrases = (s) => {
    const out = [];
    for (const w of String(s).split(' ')) {
      const prev = out.at(-1);
      if (prev != null && (/^[\d.,–-]+$/.test(prev.split(' ').at(-1)) || /^[·›]$/.test(w))) out[out.length - 1] = `${prev} ${w}`;
      else out.push(w);
    }
    return out.map((w) => `<span class="ph">${w}</span>`).join(' ');
  };
  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const fmtClock = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const secs = (ms) => (ms / 1000).toFixed(1); // 1500 -> "1.5"
  const fmtSeconds = (ms) => (ms ? t('{s} วิ', { s: (ms / 1000).toFixed(2) }) : '–');
  // How good a mannequin's radio link is, from the hub's numbers (smoothed dBm, the last
  // minute's range and longest silence, drops since the hub started), with what to do.
  // Mannequin link stats come from the hub, or from the cloud for remote status, and go
  // into HTML: keep the numeric fields numbers so nothing else can ride along.
  const num = (v) => (v == null || v === '' ? v : Number.isFinite(Number(v)) ? Number(v) : null);
  const NODE_NUMS = ['id', 'rssi', 'rssi_raw', 'rssi_min', 'rssi_max', 'gap_ms', 'drops'];
  const cleanNodes = (list) =>
    (Array.isArray(list) ? list : []).map((n) => {
      const o = { ...n };
      for (const k of NODE_NUMS) if (k in o) o[k] = num(o[k]);
      return o;
    });
  // The hub's settings from the cloud. Firebase drops empty lists, and what goes into the
  // page as a number is made one.
  const cleanSettings = (s) => {
    const list = (v) => (Array.isArray(v) ? v : Object.values(v ?? {}));
    const p = s.pricing ?? {};
    const g = s.game ?? {};
    return {
      ...s,
      wifi: s.wifi ?? {},
      hardware: s.hardware ?? {},
      pricing: {
        ...p,
        durations_s: list(p.durations_s).map(num),
        guns: list(p.guns).map((x) => ({ ...x, mag_rounds: num(x.mag_rounds), prices: list(x.prices).map(num) })),
      },
      game: { ...g, zone_points: list(g.zone_points).map(num), difficulty: list(g.difficulty) },
      nodes: list(s.nodes).map((n) => ({ threshold: five(n.threshold), zones_enabled: num(n.zones_enabled) })),
    };
  };
  const cleanRadio = (r) =>
    r && Array.isArray(r.count)
      ? { ...r, channel: num(r.channel), count: r.count.map(num), strongest: (r.strongest ?? []).map(num) }
      : null;
  // Why updating a mannequin failed: keys from lib/diag/ota_cause.cpp.
  const OTA_CAUSES = {
    power_off: 'ไฟเข้าหุ่นขาด',
    brownout: 'ไฟเลี้ยงหุ่นตก',
    crash: 'โปรแกรมในหุ่นล้ม',
    hang: 'โปรแกรมในหุ่นค้าง (watchdog)',
    restarted: 'หุ่นรีสตาร์ทกลางทาง',
    no_reply: 'หุ่นเงียบไปและไม่กลับมา',
    stalled: 'สัญญาณขาดช่วง',
    join: 'ต่อ WiFi ของ hub ไม่ได้',
    ap_full: 'WiFi ของ hub เต็ม',
    download: 'การส่งไฟล์ขาดกลางทาง',
    flash_write: 'เขียนเฟิร์มแวร์ไม่สำเร็จ',
    checksum: 'ไฟล์ที่ได้รับเสียหาย',
    no_space: 'ไม่มีที่ว่าง ต้องเสียบสายแฟลช',
    rolled_back: 'เฟิร์มแวร์ใหม่เริ่มไม่ผ่าน ย้อนกลับเวอร์ชันเดิม',
    not_back: 'ติดตั้งแล้วแต่ไม่กลับมาออนไลน์',
    too_slow: 'ใช้เวลานานเกินไป',
  };

  // Why a mannequin lost the hub (hub: link_log.h). The hub sends a cause code; the
  // words and the fix live here. Unknown codes are dropped, never shown as given.
  const LINK_CAUSES = {
    ongoing: { tag: 'bad', label: 'ยังไม่กลับมา', fix: 'เช็คว่าหุ่นมีไฟเข้า (ไฟโซนติด) ปลั๊กและอะแดปเตอร์เสียบแน่น ถ้าไฟติดแต่ยังไม่กลับ ให้ย้าย hub เข้าใกล้หุ่น' },
    power_off: { tag: 'bad', label: 'ไฟดับ / ปลั๊กหลุด', fix: 'หุ่นดับแล้วติดใหม่: เช็คปลั๊ก สายไฟ ขั้วต่อหลวม หรือมีคนปิดสวิตช์หรือถอดปลั๊ก' },
    brownout: { tag: 'bad', label: 'ไฟเลี้ยงหุ่นตก', fix: 'อะแดปเตอร์จ่ายไฟไม่พอ หรือสายยาวหรือเล็กเกินไป: เปลี่ยนเป็นอะแดปเตอร์ 5V อย่างน้อย 2A ใช้สายสั้นและหนา' },
    crash: { tag: 'bad', label: 'โปรแกรมหุ่นค้าง', fix: 'หุ่นค้างแล้วรีสตาร์ทเอง: แจ้งทีมงานพร้อมเวลาที่เกิด และอัปเดต firmware ล่าสุด' },
    restarted: { tag: 'ok', label: 'รีสตาร์ทโดยระบบ', fix: 'เกิดจากการอัปเดตหรือกดรีสตาร์ท ไม่ใช่ปัญหา' },
    hub_radio: { tag: 'warn', label: 'Router ร้านย้ายช่อง / hub หลุดจาก WiFi ร้าน', fix: 'ตั้งช่อง 2.4 GHz ใน router ร้านแบบตายตัว (1, 6 หรือ 11) ปิด Auto channel แล้วรีสตาร์ท hub' },
    weak_signal: { tag: 'warn', label: 'สัญญาณอ่อน', fix: 'ย้าย hub ให้ใกล้หุ่นหรือวางสูงขึ้น อย่าให้มีผนัง โลหะ หรือคนบังระหว่าง hub กับหุ่น' },
    crowded: { tag: 'warn', label: 'WiFi อื่นรบกวน (ช่องแน่น)', fix: 'ตั้ง router ร้านไปช่องที่ว่างกว่า (1, 6 หรือ 11) ความกว้าง 20 MHz และให้ลูกค้าใช้ WiFi 5 GHz' },
    brief: { tag: 'warn', label: 'สัญญาณขาดชั่วครู่', fix: 'สัญญาณดีแต่ขาดไปช่วงสั้น ๆ: มักมีคนหรือของมาบัง หรือเครื่องใช้ไฟฟ้าอยู่ใกล้หุ่น ถ้าเกิดกับหุ่นตัวเดียวบ่อย ๆ ให้ลองสลับตำแหน่งหุ่น' },
  };
  // ESP-IDF reset reasons of the hub itself (its "boot" entry).
  const HUB_BOOT = { 1: 'เสียบไฟ / ไฟดับแล้วติด', 3: 'สั่งรีสตาร์ทหรืออัปเดต', 4: 'โปรแกรมค้าง', 5: 'โปรแกรมค้าง', 6: 'โปรแกรมค้าง', 7: 'โปรแกรมค้าง', 9: 'ไฟเลี้ยงตก', 14: 'ไฟกระตุก', 15: 'โปรแกรมค้าง' };
  // What the hub makes of each piezo (lib/diag/sensor_health.h): the state code comes from
  // the hub, the words and the fix live here. Unknown codes show as "not known yet".
  const SENSOR_STATES = {
    ok: { tag: 'ok', label: 'ปกติ', fix: '' },
    weak: { tag: 'warn', label: 'สัญญาณอ่อน', fix: 'ยิงโดนแต่แรงไม่ถึง threshold: ลด threshold ของโซนนี้ ถ้ายังอ่อนให้คนที่สนามเช็คว่า piezo ติดแน่นกับแผ่นและกาวไม่ร่อน' },
    silent: { tag: 'bad', label: 'ไม่ตอบสนอง', fix: 'ให้คนที่สนามเคาะโซนนี้ในโหมดจูน ถ้าไม่มีสัญญาณแปลว่าสายหรือ piezo ขาด ปิดโซนให้ร้านเล่นต่อได้จนกว่าจะซ่อม' },
    noisy: { tag: 'warn', label: 'รวน', fix: 'มีสัญญาณทั้งที่ไม่มีใครยิง และทำให้โซนอื่นนับตกได้: เพิ่ม threshold หรือปิดโซน แล้วเช็คสายชีลด์และกราวด์' },
    stuck: { tag: 'bad', label: 'ค้าง', fix: 'สัญญาณค้างจนหุ่นทั้งตัวนับไม่ได้: กด Calibrate ขณะไม่มีใครแตะหุ่น ถ้าไม่หายให้ปิดโซนนี้' },
    off: { tag: '', label: 'ปิดอยู่', fix: 'โซนนี้ปิดไว้ เกมจะไม่ใช้โซนนี้เป็นเป้า' },
    unknown: { tag: '', label: 'ข้อมูลยังไม่พอ', fix: 'ยังมีการยิงไม่พอให้ตัดสิน รอให้มีเกม หรือเปิดโหมดจูนแล้วให้คนที่สนามเคาะโซนนี้' },
  };
  const sensorState = (k) => (Object.hasOwn(SENSOR_STATES, k ?? '') ? k : 'unknown');
  const five = (a) => ZONES.map((_, i) => num(a?.[i]) ?? 0);
  // RTDB hands back a sparse array as an object: take the values either way.
  const cleanHealth = (list) =>
    Object.values(list ?? {}).map((n) => ({
      id: num(n?.id),
      weak_known: n?.weak_known === true,
      zones: ZONES.map((_, i) => {
        const z = n?.zones?.[i] ?? {};
        const o = { state: sensorState(z.state), sure: z.sure === true };
        for (const k of ['hits', 'weak', 'unfelt', 'missed', 'idle']) o[k] = num(z[k]) ?? 0;
        return o;
      }),
    }));
  const cleanShots = (s) =>
    Object.values(s?.items ?? {}).map((x) => ({
      ago_ms: num(x?.ago_ms) ?? 0, node: num(x?.node), zone: num(x?.zone) ?? 0, tune: x?.tune === true, game: x?.game === true, peaks: five(x?.peaks),
    }));
  const cleanCrosstalk = (x) =>
    x && {
      node: num(x.node), active: x.active === true, done: x.done === true, zone: num(x.zone) ?? 0, shot: num(x.shot) ?? 0,
      shots_per_zone: num(x.shots_per_zone) ?? 0,
      ...(x.matrix ? { matrix: ZONES.map((_, i) => five(x.matrix[i])), suggested: five(x.suggested), ratio_x10: five(x.ratio_x10) } : {}),
    };

  const LINK_NUMS = ['ago_s', 'at', 'a', 'b', 'node', 'down_s', 'rssi', 'rssi_min', 'node_rssi', 'ch', 'crowd', 'reset'];
  const HUB_EVENTS = ['boot', 'channel', 'router_lost', 'router_joined'];
  const cleanLinkLog = (items) =>
    (Array.isArray(items) ? items : [])
      .map((x) => {
        const o = { hub: HUB_EVENTS.includes(x?.hub) ? x.hub : null, cause: x?.cause in LINK_CAUSES ? x.cause : null };
        for (const k of LINK_NUMS) if (x?.[k] != null) o[k] = num(x[k]);
        o.game = x?.game === true;
        o.reboot = x?.reboot === true;
        return o;
      })
      .filter((o) => o.hub || (o.cause && o.node));

  function linkQuality(n) {
    const rssi = n.rssi ?? 0;
    const tooClose = rssi > -35;
    const signal = !rssi ? '' : tooClose ? 'warn' : rssi >= -67 ? 'ok' : rssi >= -78 ? 'warn' : 'bad';
    const label = !rssi ? '' : tooClose ? 'แรงเกินไป' : rssi >= -67 ? 'ดี' : rssi >= -78 ? 'พอใช้' : 'อ่อน';
    const known = n.gap_ms != null;
    const gapS = (n.gap_ms ?? 0) / 1000;
    const stable = known && n.online ? gapS < 2 : null; // heartbeats every 0.5 s: a 2 s hole is 3 lost in a row
    const stats = known
      ? `1 นาทีล่าสุด: ${n.rssi_min || '-'} ถึง ${n.rssi_max || '-'} dBm · เงียบนานสุด ${gapS.toFixed(1)} วิ · หลุด ${n.drops} ครั้งตั้งแต่ hub เปิด`
      : '';
    const advice = [];
    if (n.online && tooClose) advice.push('หุ่นอยู่ใกล้ hub เกินไป สัญญาณแรงเกินทำให้รับข้อมูลผิดพลาดได้ ควรห่างอย่างน้อย 1–2 เมตร');
    if (n.online && rssi && rssi < -78) advice.push('สัญญาณอ่อน: ย้าย hub ให้ใกล้ขึ้นหรือสูงขึ้น อย่าให้มีโลหะหรือผนังบังระหว่าง hub กับหุ่น');
    if (known && (gapS >= 2 || n.drops > 0) && rssi >= -67 && !tooClose) {
      advice.push('สัญญาณแรงดีแต่ยังขาดเป็นช่วง: มักเกิดจาก WiFi อื่นในช่องเดียวกัน ดูหัวข้อ "ช่อง WiFi ของ hub" ด้านบน');
    }
    return { signal, label, stable, stats, advice };
  }
  const fmtUptime = (s) => (s >= 3600 ? `${Math.floor(s / 3600)} ชม. ${Math.floor((s % 3600) / 60)} น.` : `${Math.floor(s / 60)} น. ${s % 60} วิ`);
  const fmtDate = (ts) =>
    ts ? new Date(ts).toLocaleString(window.I18N.locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  const modeName = (m) =>
    m === 2 || m === 'duel' ? t('ดวล 2 คน') : m === IPSC || m === 'ipsc' ? 'IPSC test speed' : t('เล่นคนเดียว');
  const periodName = (p) => t({ day: 'วันนี้', week: 'สัปดาห์นี้', month: 'เดือนนี้', all: 'ตลอดกาล' }[p] ?? 'ตลอดกาล');
  // IPSC times: seconds with hundredths, minutes added past one minute.
  const fmtStopwatch = (ms) => {
    const v = Math.max(0, ms || 0) / 1000;
    return v < 60 ? v.toFixed(2) : `${Math.floor(v / 60)}:${(v % 60).toFixed(2).padStart(5, '0')}`;
  };
  const fmtSplit = (ms) => t('{s} วิ', { s: fmtStopwatch(ms) });
  const bits = (mask) => {
    let n = 0;
    for (let z = 0; z < 5; z++) n += (mask >> z) & 1;
    return n;
  };
  // Guns, play times and prices, set on the admin page and sent by the hub.
  const pricing = () => S.hello?.pricing ?? null;
  const pricingOn = () => Boolean(pricing()?.enabled);
  const gunList = () => pricing()?.guns ?? [];
  const durationsOffered = () => (pricing()?.durations_s?.length ? pricing().durations_s : DURATIONS);
  // Staff levels: the hub tells the level from the PIN and enforces it; the pages only
  // hide what a level cannot do (src/hub/app.cpp requiredRole).
  const ROLE = { staff: 1, manager: 2, director: 3 };
  const ROLE_NAMES = ['', 'พนักงาน', 'ผู้จัดการ', 'เจ้าของ'];
  const ROLE_ICONS = ['', 'user-round', 'user-cog', 'crown']; // Lucide
  // Badge colours per level (Tailwind, see tools/web-vendor/tailwind.css).
  const ROLE_TONES = ['', 'tw:text-ice tw:border-ice/50', 'tw:text-toxic tw:border-toxic/50', 'tw:text-gold tw:border-gold/55'];
  const ROLE_SUMMARY = [
    '',
    'รับเงินจากลูกค้า ค้นหาสมาชิก ดูว่าหุ่นพร้อมใช้ไหม',
    'ทำได้เหมือนพนักงาน + ตั้ง PIN ใหม่/ลบสมาชิก เลือกจุดที่ให้ยิง ปรับความไวเซนเซอร์ ทดสอบไฟ',
    'ทำได้ทุกอย่าง: ตั้งราคาและกติกา ตั้งค่าระบบ เปลี่ยน PIN ล้างข้อมูล และเล่นฟรีทุกโหมด',
  ];
  const roleBadge = (r) =>
    `<span class="tw:inline-flex tw:w-fit tw:items-center tw:gap-1.5 tw:rounded-full tw:border tw:px-3 tw:py-1 tw:text-lg tw:font-extrabold ${ROLE_TONES[r]}">${icon(
      ROLE_ICONS[r],
    )} ${ROLE_NAMES[r]}</span>`;
  const ROLE_HINTS = [
    '',
    'คุณทำได้: รับเงินจากลูกค้า ค้นหาสมาชิก ดูสถานะหุ่น สั่งหุ่นกระพริบไฟ/รีสตาร์ท และทดสอบเซนเซอร์',
    'คุณทำได้: งานหน้าร้านและดูแลหุ่นทั้งหมด รวมถึงตั้ง PIN ใหม่/ลบสมาชิก เลือกจุดที่ให้ยิง ปรับความไวเซนเซอร์ ทดสอบไฟ',
    'คุณทำได้ทุกอย่าง: ราคา กติกา ตั้งค่าระบบ PIN สำรอง/ล้างข้อมูล และเล่นฟรี',
  ];
  const baht = (n) => `${Number(n || 0).toLocaleString('th-TH')} ${t('บาท')}`;
  // Where a paying customer is: 1 choose, 2 pay, 3 play.
  const steps = (at) =>
    `<ol class="steps">${[t('เลือกเกม'), t('ชำระเงิน'), t('เริ่มเล่น')]
      .map((label, i) => `<li class="${i + 1 < at ? 'done' : i + 1 === at ? 'on' : ''}"><span>${i + 1}</span>${label}</li>`)
      .join('')}</ol>`;

  // Thai QR (PromptPay) payload for an exact amount: EMVCo TLV + CRC-16/CCITT-FALSE.
  // Matches the reference vectors of github.com/dtinth/promptpay-qr.
  const PromptPay = {
    tlv: (id, v) => id + String(v.length).padStart(2, '0') + v,
    crc16(s) {
      let crc = 0xffff;
      for (let i = 0; i < s.length; i++) {
        crc ^= s.charCodeAt(i) << 8;
        for (let j = 0; j < 8; j++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
      }
      return crc.toString(16).toUpperCase().padStart(4, '0');
    },
    payload(id, amount) {
      const digits = String(id).replace(/\D/g, '');
      const type = digits.length >= 15 ? '03' : digits.length >= 13 ? '02' : '01'; // e-wallet, ID/tax ID, mobile
      const target = type === '01' ? ('0000000000000' + digits.replace(/^0/, '66')).slice(-13) : digits;
      const data =
        this.tlv('00', '01') +
        this.tlv('01', amount ? '12' : '11') +
        this.tlv('29', this.tlv('00', 'A000000677010111') + this.tlv(type, target)) +
        this.tlv('58', 'TH') +
        this.tlv('53', '764') +
        (amount ? this.tlv('54', Number(amount).toFixed(2)) : '') +
        '6304';
      return data + this.crc16(data);
    },
  };
  const difficultyName = (d) => {
    const th = DIFFICULTY[typeof d === 'number' ? d : DIFFICULTY_KEYS.indexOf(d)];
    return th ? t(th) : '';
  };
  const zoneName = (z) => t(ZONES[z] ?? '');
  const nameOf = (p) => esc(playerName(p?.name ?? ''));
  // On boards: members carry a star, so a guest using the same name is told apart.
  const starName = (p) => `${p?.member ? '⭐ ' : ''}${nameOf(p)}`;

  // The demo keeps its own copy: on the public site it shares the browser's storage with
  // the live view, and a test member or rival list must not replace the real ones.
  const STORE = DEMO ? 'tr.demo.' : 'tr.';
  const saved = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem(`${STORE}${key}`);
        return v == null ? fallback : JSON.parse(v);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(`${STORE}${key}`, JSON.stringify(value));
      } catch {
        /* private mode: settings just won't be remembered */
      }
    },
  };

  function toast(text, kind = '') {
    if (!text) return;
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = text;
    $('#toasts').append(el);
    setTimeout(() => el.remove(), kind === 'bad' ? 4500 : 2800);
  }

  // ------------------------------------------------------------------ sound, vibration, wake lock

  const Sound = {
    ctx: null,
    unlock() {
      try {
        this.ctx ??= new (window.AudioContext || window.webkitAudioContext)();
        if (this.ctx.state === 'suspended') this.ctx.resume();
      } catch {
        this.ctx = null;
      }
      IpscStart.primeOnce(); // screens that watch IPSC (not only the START phone) play the file too
    },
    beep(freq, ms, volume = 0.25) {
      if (!this.ctx || !S.soundOn) return;
      const t = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.frequency.value = freq;
      osc.type = 'square';
      gain.gain.setValueAtTime(volume, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + ms / 1000);
      osc.connect(gain).connect(this.ctx.destination);
      osc.start(t);
      osc.stop(t + ms / 1000);
    },
    tick() { this.beep(660, 120); },
    go() { this.beep(990, 380); },
    hit() { this.beep(1320, 90, 0.18); },
    wrong() { this.beep(200, 180, 0.22); },
    end() {
      this.beep(880, 160);
      setTimeout(() => this.beep(880, 160), 220);
      setTimeout(() => this.beep(1320, 420), 440);
    },
    // IPSC is a sport, so it gets range sounds instead of the zombie ones: the ring of a
    // steel plate on a hit. Its start signal is a file (IpscStart).
    steel(cleared) {
      if (!this.ctx || !S.soundOn) return;
      const ctx = this.ctx;
      const t0 = ctx.currentTime;
      const base = cleared ? 1180 : 940;
      const out = ctx.createGain();
      out.gain.value = 0.22;
      out.connect(ctx.destination);
      // Inharmonic partials, like a struck plate, each dying away at its own rate.
      [[1, 1, 0.55], [2.76, 0.5, 0.35], [5.4, 0.25, 0.2], [8.93, 0.12, 0.12]].forEach(([ratio, level, decay]) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = base * ratio;
        gain.gain.setValueAtTime(level, t0);
        gain.gain.exponentialRampToValueAtTime(0.0005, t0 + decay);
        osc.connect(gain).connect(out);
        osc.start(t0);
        osc.stop(t0 + decay);
      });
    },
  };

  // IPSC range commands, shown on screen like a Range Officer's calls before the start
  // signal: "Shooter", "Are you ready", "Stand by", 1 s apart, then the long beep (the
  // hub's countdown ends, the game starts and the clock runs). Each is shown this long
  // before the end of the countdown. All IPSC start sound is web/sounds/ipsc-start.mp3
  // (IpscStart), whose recorded calls start about these times before its beep.
  const RANGE_CALLS = [
    { text: 'Shooter', before: 5300 },
    { text: 'Are you ready', before: 3750 },
    { text: 'Stand by', before: 1900 },
  ];

  const vibrate = (ms) => {
    try {
      navigator.vibrate?.(ms);
    } catch {
      /* not supported */
    }
  };

  let wakeLock = null;
  async function keepAwake(on) {
    try {
      if (on && !wakeLock && navigator.wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => (wakeLock = null));
      } else if (!on && wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      }
    } catch {
      wakeLock = null;
    }
  }

  // The countdown sound file plays only on the phone that pressed START. Browsers
  // only allow audio started from a tap, so the START tap "primes" the element and
  // playback begins once the hub confirms the countdown, seeked to stay in sync.
  // If the file can't play, the synthesized beeps in Sound take over.
  const Countdown = {
    el: null,
    primed: null,
    ready: false,
    prime() {
      this.el ??= $('#countdown-audio');
      this.ready = false;
      const el = this.el;
      if (!el) {
        this.primed = Promise.resolve(false);
        return;
      }
      el.muted = true;
      this.primed = Promise.resolve(el.play())
        .then(() => {
          el.pause();
          el.currentTime = 0;
          el.muted = false;
          return (this.ready = true);
        })
        .catch(() => {
          el.muted = false;
          return (this.ready = false);
        });
      IpscStart.prime(); // same tap: the IPSC start signal is a file too
    },
    async start(offsetMs) {
      if (!S.soundOn || !(await (this.primed ?? Promise.resolve(false)))) return;
      try {
        this.el.currentTime = Math.max(0, offsetMs / 1000);
        await this.el.play();
      } catch {
        this.ready = false;
      }
    },
    stop() {
      this.ready = false;
      try {
        this.el?.pause();
        if (this.el) this.el.currentTime = 0;
      } catch {
        /* nothing playing */
      }
    },
  };

  // IPSC start sound, the only one IPSC has: web/sounds/ipsc-start.mp3
  // (tools/make_ipsc_start.py, or a recording with the range commands), its long beep
  // IPSC_BEEP_AT_S into the file. Played like countdown.mp3 through an <audio> element
  // primed by a tap, because a media element still plays where Web Audio stays silent
  // (iPhone silent switch, the Wi-Fi sign-in window). Started so the beep lands when the
  // hub's countdown ends.
  // Where the start beep begins in the recorded file (measured: the beep's attack). If the
  // file is replaced, measure again: a wrong value shifts every IPSC time by the error.
  // The hub counts IPSC down 6 s (kIpscCountdownMs), so playback starts 0.18 s in.
  const IPSC_BEEP_AT_S = 6.178;
  const IpscStart = {
    el: null,
    primed: null,
    ready: false,
    timer: 0,
    // The first tap anywhere: so a phone or big screen that only watches can play it too.
    primeOnce() {
      if (!this.primed) this.prime();
    },
    prime() {
      this.el ??= $('#ipsc-audio');
      this.ready = false;
      const el = this.el;
      if (!el) {
        this.primed = Promise.resolve(false);
        return;
      }
      el.muted = true;
      this.primed = Promise.resolve(el.play())
        .then(() => {
          el.pause();
          el.currentTime = 0;
          el.muted = false;
          return (this.ready = true);
        })
        .catch(() => {
          el.muted = false;
          return (this.ready = false);
        });
    },
    // remainingMs: until the hub's countdown ends (the beep's moment).
    async start(remainingMs) {
      if (!S.soundOn || !(await (this.primed ?? Promise.resolve(false)))) return;
      const at = IPSC_BEEP_AT_S - remainingMs / 1000;
      const play = (from) => {
        try {
          this.el.currentTime = Math.max(0, from);
          this.el.play().catch(() => (this.ready = false));
        } catch {
          this.ready = false;
        }
      };
      clearTimeout(this.timer);
      // A countdown longer than the file's lead-in: wait, then play from the start.
      if (at < 0) this.timer = setTimeout(() => play(0), -at * 1000);
      else play(at);
    },
    stop() {
      clearTimeout(this.timer);
      this.ready = false;
      try {
        this.el?.pause();
        if (this.el) this.el.currentTime = 0;
      } catch {
        /* nothing playing */
      }
    },
  };

  // Background music: on every screen showing the game (phones and the big screen),
  // from the moment shooting starts until the game ends, unless that device has its
  // sound turned off (button on the play screen, S.soundOn). Put the file at
  // web/sounds/bgm.mp3; it loops, so a short track is fine. No file = silence.
  // Browsers only allow audio after a tap on the page, so the first tap unlocks it.
  const Music = {
    el: null,
    want: false,
    volume: 0.6,
    unlock() {
      if (!S.soundOn || this.el) return;
      const el = new Audio('sounds/bgm.mp3');
      el.loop = true;
      el.volume = this.volume;
      this.el = el;
      el.muted = true;
      Promise.resolve(el.play())
        .then(() => {
          if (!this.want) {
            el.pause();
            el.currentTime = 0;
          }
          el.muted = false;
        })
        .catch(() => (el.muted = false));
    },
    // Playing exactly while this device shows a running game with sound on.
    sync() {
      // IPSC is a sport mode: no zombie music.
      const here = S.soundOn && route() === 'play' && S.game?.mode !== IPSC;
      const state = S.game?.state;
      if (here && state === 'running') {
        this.want = true;
        if (this.el?.paused) this.el.play().catch(() => {});
      } else if (here && state === 'paused') {
        this.want = false;
        this.el?.pause();
      } else {
        this.want = false;
        if (this.el && (!this.el.paused || this.el.currentTime)) {
          this.el.pause();
          this.el.currentTime = 0;
        }
      }
    },
  };

  // Scored-hit sounds: on every screen showing the game with sound on (the mannequins
  // have no speaker), on top of the music. A random file from web/sounds/hits/ each hit (with 3+ files, never the
  // same one twice in a row). Decoded into memory once so a hit plays with no network delay; a new hit
  // on a mannequin cuts that mannequin's previous sound.
  const HitSound = {
    MAX_TRACKS: 20,
    volume: 1,
    buffers: new Map(), // track -> AudioBuffer
    playing: [],
    last: 0,
    loading: false,
    url: (track) => `sounds/hits/${String(track).padStart(3, '0')}.mp3`,
    // How many files there are (001, 002, … with no gaps): sounds/hits/hits.json, kept in
    // step with the files by tools/hit_sounds.py. null: no list (a web UI from before it).
    async count() {
      try {
        const r = await fetch('sounds/hits/hits.json', { cache: 'no-cache' });
        const n = r.ok ? (await r.json()).count : null;
        return Number.isInteger(n) ? clamp(n, 0, this.MAX_TRACKS) : null;
      } catch {
        return null;
      }
    },
    async preload() {
      const ctx = Sound.ctx;
      if (!S.soundOn || !ctx || this.loading || this.buffers.size) return;
      this.loading = true;
      const listed = await this.count();
      // Without the list: load until the first missing file (the browser logs that 404).
      for (let track = 1; track <= (listed ?? this.MAX_TRACKS); track++) {
        try {
          const r = await fetch(this.url(track));
          if (!r.ok) break;
          this.buffers.set(track, await ctx.decodeAudioData(await r.arrayBuffer()));
        } catch {
          if (listed == null) break;
        }
      }
      this.loading = false;
    },
    play(lane) {
      const ctx = Sound.ctx;
      if (!ctx) return;
      if (!this.buffers.size) return void this.preload();
      const tracks = [...this.buffers.keys()];
      // Skip the last one only with 3+ files; with 2 that would be a fixed A, B, A, B.
      const pool = tracks.length >= 3 ? tracks.filter((n) => n !== this.last) : tracks;
      this.last = pool[Math.floor(Math.random() * pool.length)];
      const buffer = this.buffers.get(this.last);
      try {
        this.playing[lane]?.stop();
      } catch {
        /* already finished */
      }
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      gain.gain.value = this.volume;
      source.buffer = buffer;
      source.connect(gain).connect(ctx.destination);
      source.start();
      this.playing[lane] = source;
    },
    stopAll() {
      this.playing.forEach((src) => {
        try {
          src?.stop();
        } catch {
          /* already finished */
        }
      });
      this.playing = [];
    },
  };

  // ------------------------------------------------------------------ transport

  class HubSocket {
    constructor(url) {
      this.url = url;
      this.ws = null;
      this.delay = 500;
      this.lastMsg = 0;
    }
    connect(onMessage, onStatus) {
      // The hub sends the game state at least once a second. A socket that stays quiet
      // longer is dead even if the browser never noticed (Wi-Fi dropped and came back,
      // phone slept): drop it and connect again instead of showing a frozen screen.
      // close() on a dead socket can take a minute to fire onclose, so we don't wait for it.
      const STALE_MS = 5000;
      let retry = null;
      const reconnect = (ws) => {
        if (ws !== this.ws) return; // an old socket, already replaced
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try {
          ws.close();
        } catch {
          /* already closed */
        }
        this.ws = null;
        onStatus(false);
        clearTimeout(retry);
        retry = setTimeout(open, this.delay);
        this.delay = Math.min(this.delay * 2, 4000);
      };
      const check = () => {
        const ws = this.ws;
        if (!ws) return;
        const quiet = Date.now() - this.lastMsg > STALE_MS;
        // OPEN but silent, or a connect that never completes (half-joined Wi-Fi).
        if (quiet && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) reconnect(ws);
      };
      setInterval(check, 1000);
      document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && check());
      const open = () => {
        const ws = new WebSocket(this.url);
        this.ws = ws;
        this.lastMsg = Date.now(); // the connect itself gets STALE_MS too
        ws.onopen = () => {
          this.delay = 500;
          this.lastMsg = Date.now();
          onStatus(true);
        };
        ws.onmessage = (ev) => {
          this.lastMsg = Date.now();
          try {
            onMessage(JSON.parse(ev.data));
          } catch (err) {
            console.warn('bad message', err);
          }
        };
        ws.onclose = () => reconnect(ws);
        ws.onerror = () => reconnect(ws);
      };
      open();
    }
    send(obj) {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(obj));
        return true;
      }
      toast(t('ยังไม่ได้เชื่อมต่อ hub'), 'bad');
      return false;
    }
    async history() {
      const res = await fetch('/history.jsonl', { cache: 'no-store' });
      if (!res.ok) throw new Error(res.statusText);
      return (await res.text())
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
    }

    // Every game of one member: from the SD archive when the hub has a card.
    async memberGames(m) {
      const res = await fetch(`/api/member-games?id=${m.id}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(res.statusText);
      const games = (await res.text())
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
      return { name: m.name, games };
    }
  }

  // Read-only mirror of the hub through Firebase Realtime Database (REST streaming,
  // no SDK). The hub writes /live (see src/hub/cloud_link.h); this turns it back into
  // the same messages the hub sends over its WebSocket, so the views don't care.
  class CloudHub {
    constructor(cfg) {
      this.db = cfg.dbUrl.replace(/\/$/, '');
      this.offlineAfterMs = cfg.offlineAfterMs;
      this.tree = null;
      this.ready = false;
      this.lastSeq = 0;
      this.sent = {};
      this.online = null;
    }
    connect(onMessage, onStatus) {
      this.onMessage = onMessage;
      this.onStatus = onStatus;
      const es = new EventSource(`${this.db}/live.json`);
      const handle = (merge) => (ev) => {
        try {
          const { path, data } = JSON.parse(ev.data);
          this.apply(path, data, merge);
          this.dispatch();
        } catch (err) {
          console.warn('bad cloud message', err);
        }
      };
      es.addEventListener('put', handle(false));
      es.addEventListener('patch', handle(true));
      es.onerror = () => this.setOnline(false); // EventSource reconnects by itself
      setInterval(() => this.setOnline(this.alive()), 5000);
    }
    apply(path, data, merge) {
      const base = String(path || '/').split('/').filter(Boolean);
      const setAt = (parts, value) => {
        if (!parts.length) {
          this.tree = value;
          return;
        }
        if (this.tree === null || typeof this.tree !== 'object') this.tree = {};
        let o = this.tree;
        for (const p of parts.slice(0, -1)) {
          if (o[p] === null || typeof o[p] !== 'object') o[p] = {};
          o = o[p];
        }
        const last = parts[parts.length - 1];
        if (value === null) delete o[last];
        else o[last] = value;
      };
      if (merge && data && typeof data === 'object') {
        for (const [k, v] of Object.entries(data)) setAt([...base, ...k.split('/').filter(Boolean)], v);
      } else {
        setAt(base, data);
      }
    }
    alive() {
      const seen = this.tree?.seen;
      return typeof seen === 'number' && Date.now() - seen < this.offlineAfterMs;
    }
    setOnline(on) {
      if (on === this.online) return;
      this.online = on;
      this.onStatus(on);
    }
    dispatch() {
      const live = this.tree ?? {};
      this.setOnline(this.alive());
      if (live.hello && live.hello !== this.sent.hello) {
        this.sent.hello = live.hello;
        this.onMessage(live.hello);
      }
      if (live.state && live.state !== this.sent.state) {
        this.sent.state = live.state;
        // state.now is the hub clock when it was written; age it by the time it spent in the cloud.
        const age = typeof live.state_at === 'number' ? Math.max(0, Date.now() - live.state_at) : 0;
        this.onMessage({ ...live.state, now: live.state.now + age });
      }
      const events = Object.values(live.events ?? {})
        .filter((e) => e && e.seq > this.lastSeq)
        .sort((a, b) => a.seq - b.seq);
      for (const e of events) {
        this.lastSeq = e.seq;
        if (this.ready) this.onMessage(e); // don't replay old hits when the page opens
      }
      const result = live.result;
      if (result?.game && result.game.id !== this.sent.resultId) {
        this.sent.resultId = result.game.id;
        if (this.ready || live.state?.game?.state === 'finished') this.onMessage(result);
      }
      this.ready = true;
    }
    send(obj) {
      if (obj.t === 'time' || obj.t === 'auth') return false;
      toast(t('หน้านี้ดูสดอย่างเดียว เริ่มหรือหยุดเกมได้ที่สนาม'), 'bad');
      return false;
    }
    async history() {
      const res = await fetch(`${this.db}/games.json`, { cache: 'no-store' });
      if (!res.ok) throw new Error(res.statusText);
      const data = await res.json();
      const games = Object.values(data ?? {})
        .filter((g) => g && typeof g.id === 'number')
        .sort((a, b) => a.id - b.id);
      return S.admin ? this.withSales(games) : games;
    }

    // What was paid is not in the public /games: admins read /sales/gNNNNNN and put it
    // back where the hub's own history has it (charged, price, each player's price).
    async withSales(games) {
      try {
        const token = await CloudAuth.token();
        const res = await fetch(`${this.db}/sales.json?auth=${encodeURIComponent(token)}`, { cache: 'no-store' });
        if (!res.ok) throw new Error(res.statusText);
        const sales = (await res.json()) ?? {};
        for (const g of games) {
          const sale = sales[`g${String(g.id).padStart(6, '0')}`];
          if (!sale) continue;
          g.charged = !!sale.charged;
          g.price = sale.price ?? 0;
          if (sale.pay) g.pay = sale.pay;
          g.players.forEach((p, i) => (p.price = sale.prices?.[i] ?? 0));
        }
      } catch (err) {
        console.warn('sales', err);
        toast(t('โหลดยอดขายไม่ได้ ลองเข้าสู่ระบบใหม่'), 'bad');
      }
      return games;
    }

    // A member's games from home: /members/<key> lists their game ids (only someone
    // with the private link knows the key), the games themselves are public.
    async memberGames(m) {
      const res = await fetch(`${this.db}/members/${encodeURIComponent(m.key)}.json`, { cache: 'no-store' });
      if (!res.ok) throw new Error(res.statusText);
      const entry = await res.json();
      if (!entry) throw new Error('not found');
      const ids = Object.keys(entry.games ?? {}).sort().slice(-300);
      const games = await Promise.all(
        ids.map((gid) =>
          fetch(`${this.db}/games/${gid}.json`)
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null),
        ),
      );
      return { name: entry.name ?? '', games: games.filter((g) => g && typeof g.id === 'number') };
    }
  }

  // Admin sign-in on the public site: a Firebase Auth email/password account whose
  // /roles/<uid> is "admin" (set by hand in the Firebase console, like the hub's "hub").
  // Firebase checks the password, so nothing secret lives in this file. The cloud admin
  // page only reads (status, sales report): settings stay on the hub's own Wi-Fi.
  const CloudAuth = {
    async post(url, body) {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error?.message ?? res.statusText);
      return data;
    },
    async isAdmin(uid, idToken) {
      const res = await fetch(`${hub.db}/roles/${encodeURIComponent(uid)}.json?auth=${encodeURIComponent(idToken)}`, { cache: 'no-store' });
      return res.ok && (await res.json()) === 'admin';
    },
    idToken: '',
    expires: 0,
    async accept(uid, idToken, refresh, email, expiresIn) {
      if (!(await this.isAdmin(uid, idToken))) throw new Error('NOT_ADMIN');
      saved.set('cloudAdmin', { email, refresh });
      this.idToken = idToken;
      this.expires = Date.now() + (Number(expiresIn) || 3600) * 1000 - 60000;
      S.admin = true;
      S.role = ROLE.director; // the public site's admins are the owners
      S.history = null; // reload with the sales (admins only)
    },
    // A valid ID token for admin-only reads (they last an hour).
    async token() {
      if (this.idToken && Date.now() < this.expires) return this.idToken;
      await this.refresh();
      return this.idToken;
    },
    async refresh() {
      const s = saved.get('cloudAdmin', null);
      if (!s?.refresh) throw new Error('signed out');
      const key = encodeURIComponent(window.TR_CLOUD?.apiKey ?? '');
      const r = await this.post(`https://securetoken.googleapis.com/v1/token?key=${key}`, {
        grant_type: 'refresh_token',
        refresh_token: s.refresh,
      });
      await this.accept(r.user_id, r.id_token, r.refresh_token, s.email, r.expires_in);
    },
    async signIn(email, password) {
      const key = encodeURIComponent(window.TR_CLOUD?.apiKey ?? '');
      const r = await this.post(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${key}`, {
        email,
        password,
        returnSecureToken: true,
      });
      await this.accept(r.localId, r.idToken, r.refreshToken, email, r.expiresIn);
    },
    // Signed in before on this phone: get a fresh token from the saved refresh token.
    async restore() {
      const s = saved.get('cloudAdmin', null);
      if (!s?.refresh) return;
      try {
        await this.refresh();
        if (['admin', 'report', 'history'].includes(route())) render();
      } catch {
        saved.set('cloudAdmin', { email: s.email });
      }
    },
    // Admin-only database REST call (/admin, /sales).
    async db(path, opts = {}, query = '') {
      const token = await this.token();
      const res = await fetch(`${hub.db}/${path}.json?auth=${encodeURIComponent(token)}${query}`, { cache: 'no-store', ...opts });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
    // A command for the hub (/admin/q): it picks it up with its next heartbeat (≤30 s),
    // then every few seconds for 10 minutes. See CloudLink::pollCommands.
    async command(t, args = {}) {
      const email = saved.get('cloudAdmin', null)?.email ?? '';
      return this.db('admin/q', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...args, t, by: email, at: { '.sv': 'timestamp' } }),
      });
    },
    signOut() {
      saved.set('cloudAdmin', { email: saved.get('cloudAdmin', null)?.email ?? '' });
      this.idToken = '';
      S.admin = false;
      S.role = 0;
      S.history = null;
      S.settings = null;
      Admin.devStatus = null;
      render();
    },
    message(err) {
      const code = String(err?.message ?? '');
      if (code === 'NOT_ADMIN') return 'บัญชีนี้ไม่มีสิทธิ์ผู้ดูแล';
      if (code.startsWith('TOO_MANY_ATTEMPTS')) return 'ลองผิดหลายครั้งเกินไป รอสักครู่แล้วลองใหม่';
      if (/INVALID|EMAIL_NOT_FOUND|MISSING_PASSWORD|USER_DISABLED/.test(code)) return 'อีเมลหรือรหัสผ่านไม่ถูกต้อง';
      return 'เข้าสู่ระบบไม่สำเร็จ ตรวจการเชื่อมต่ออินเทอร์เน็ต';
    },
  };

  // ------------------------------------------------------------------ state

  // Games an admin deleted this session. The hub deletes them from the board at once,
  // from the SD card and the cloud a little later: keep them out of every list meanwhile.
  const Deleted = new Set();
  const notDeleted = (g) => !Deleted.has(g.id);

  const S = {
    connected: false,
    hello: null,
    game: null,
    nodes: [],
    busy: null,
    offset: 0,
    result: null,
    admin: false, // signed in on the admin page (any level)
    role: 0,      // 1 staff, 2 manager, 3 director (see ROLE)
    pin: null,
    settings: null,
    nodesDetail: [],
    radio: null, // the hub's boot-time Wi-Fi channel survey (with the "nodes" message)
    linkLog: [], // why mannequins lost the hub, oldest first ("link_log" message)
    linkLogAt: 0, // when it arrived (its ago_s count from then)
    storage: null,      // flash + SD card status (admin only)
    ota: null,          // over-the-air update status (admin only)
    cloud: null,        // internet uplink status (admin only)
    crosstalk: null,
    peaks: {},
    feed: [],
    ipscShots: [],      // IPSC rounds seen live: { lane, zone, at } (ms since the start signal)
    flashes: {},
    combos: [],         // per player: { streak, best } for the game being watched
    simTap: false,
    startedHere: false, // this phone pressed START: it plays the countdown sound
    tuneNode: 1,
    history: null,      // finished games from the hub (history.jsonl), oldest first
    historyLoading: null,
    challenge: null,    // { score, name, category } the player is trying to beat
    ranking: saved.get('ranking', null),
    members: saved.get('members', []), // members signed in on this phone: [{ id, name, token, key }]
    kiosk: saved.get('kiosk', false), // big screen at the range (#screen)
    soundOn: saved.get('sound', true), // game sounds on this device (button on the play screen)
    lastNames: saved.get('names', ['', '']), // names of the last game started here ("you" on the boards)
    memberSlot: null,   // player slot waiting for a sign-in/sign-up answer
    orders: [],         // open paid-game orders from the hub
    ordersSeen: false,  // the first orders list has arrived (don't announce what was already there)
    myOrder: saved.get('myOrder', null), // { id, token } of the order this phone placed
    setup: {
      mode: 1,
      trial: false,
      who: [null, null], // member id per player slot, null = guest
      guns: saved.get('guns', [-1, -1]),
      names: ['', ''], // typed anew for every game (see clearPlayers)
      duration: saved.get('duration', 60),
      difficulty: saved.get('difficulty', 1),
    },
  };

  let hub = null;
  const hubNow = () => performance.now() + S.offset;
  const allOnline = () => S.nodes.length === LANES && S.nodes.every((n) => n.online);
  const onlineIds = () => S.nodes.filter((n) => n.online).map((n) => n.id);
  const offlineIds = () => [1, 2].filter((id) => !onlineIds().includes(id));
  // A mannequin sits out a game when the hub left it out at start (solo with one offline).
  const laneUsed = (lane) => S.game?.lanes?.[lane]?.in_use !== false;
  // Zones a mannequin plays (bit z = zone z), set per mannequin on the admin page.
  const laneZones = (lane) => S.settings?.nodes?.[lane]?.zones_enabled ?? S.hello?.lane_zones?.[lane] ?? (1 << ZONES.length) - 1;
  const gameNodesOnline = () => [0, 1].every((l) => !laneUsed(l) || onlineIds().includes(l + 1));
  const anySim = () => S.nodes.some((n) => n.sim);
  // Tap-to-shoot on a lane: demo, admin with the toggle, or anyone while that mannequin is simulated.
  const canTap = (lane) => DEMO || (can(ROLE.manager) && S.simTap) || !!S.nodes.find((n) => n.id === lane + 1)?.sim;
  const gameActive = () => ['countdown', 'running', 'paused'].includes(S.game?.state);
  // ------------------------------------------------------------------ version lock
  // The web UI and the hub firmware are installed together, but a new hub firmware that
  // fails its first minute is rolled back while the new web UI stays. The page would then
  // send commands the old firmware does not know, or knows with other meanings. So the page
  // compares its own build (build.txt, written by tools/build_web.py) with the firmware's
  // (hello.build; firmware from before this check sends none = older) and locks itself:
  // customers see a "waiting for the update" screen, the owner can still sign in and install.
  const VersionLock = {
    pageBuild: 0, // build.txt as it was when this page loaded (0 = unknown: never lock)
    // Still usable while locked: signing in, and what fixes it.
    ALLOWED: new Set(['time', 'auth', 'logout', 'ota_check', 'ota_install', 'reboot_hub', 'get_settings']),
    lastToast: 0,
    async fetchBuild() {
      try {
        const r = await fetch('build.txt', { cache: 'no-store' });
        return r.ok ? parseInt(await r.text(), 10) || 0 : 0;
      } catch {
        return 0;
      }
    },
    async load() {
      if (DEMO || CLOUD) return;
      for (let i = 0; i < 5 && !this.pageBuild; i++) {
        this.pageBuild = await this.fetchBuild();
        if (!this.pageBuild) await new Promise((r) => setTimeout(r, 2000));
      }
      this.sync();
    },
    hubBuild: () => S.hello?.build ?? 0,
    active() {
      return !DEMO && !CLOUD && this.pageBuild > 0 && !!S.hello && this.hubBuild() !== this.pageBuild;
    },
    async onHello() {
      // A phone that kept this page open through an update holds the old page: reload it.
      if (this.pageBuild && this.hubBuild() !== this.pageBuild) {
        const now = await this.fetchBuild();
        if (now && now !== this.pageBuild) return location.reload();
      }
      this.sync();
    },
    blocks(obj) {
      if (!this.active() || this.ALLOWED.has(obj.t)) return false;
      if (Date.now() - this.lastToast > 3000) {
        this.lastToast = Date.now();
        toast(t('ระบบรออัปเดตให้ครบก่อน ตอนนี้ยังใช้งานไม่ได้'), 'bad');
      }
      return true;
    },
    sync() {
      const box = $('#version-lock');
      if (!box) return;
      const on = this.active();
      document.body.classList.toggle('version-locked', on);
      box.hidden = !on;
      if (!on) {
        box.innerHTML = '';
        return;
      }
      const fw = this.hubBuild();
      const o = S.ota;
      const builds = `${t('หน้าเว็บ')} #${esc(this.pageBuild)} · ${t('เฟิร์มแวร์ hub')} ${fw ? `#${esc(fw)}` : t('รุ่นเก่า')}`;
      const rolledBack = o?.rollback_build
        ? `<p class="vl-why">${t('เฟิร์มแวร์ใหม่')} #${esc(o.rollback_build)} ${t('ถูกย้อนกลับอัตโนมัติ')}: ${esc(o.rollback_reason || '')}</p>`
        : '';
      if (route() !== 'admin') {
        box.className = 'version-lock full';
        box.innerHTML = `
          <div class="vl-card" role="alertdialog" aria-labelledby="vl-title">
            ${icon('lock')}
            <h2 id="vl-title">${t('ระบบกำลังรออัปเดตให้ครบ')}</h2>
            <p>${t('หน้าเว็บกับเฟิร์มแวร์ hub เป็นคนละเวอร์ชัน จึงปิดการใช้งานไว้ก่อน เพื่อไม่ให้เกมหรือการชำระเงินทำงานผิดพลาด')}</p>
            <p class="muted small">${builds}</p>
            <p><b>${t('กรุณาแจ้งเจ้าของร้าน')}</b></p>
            <button class="btn ghost small" id="vl-admin">${t('สำหรับเจ้าของร้าน: ไปหน้าอัปเดต')}</button>
          </div>`;
        $('#vl-admin', box).addEventListener('click', () => go('admin'));
        return;
      }
      // On the admin page: a banner, so the owner can sign in and reinstall.
      const working = o?.phase === 'installing' || o?.phase === 'restarting';
      const canInstall = can(ROLE.director) && o?.supported && o?.checked && o.latest > fw && o.phase === 'idle';
      box.className = 'version-lock banner';
      box.innerHTML = `
        <div class="vl-card">
          <b>${icon('lock')} ${t('เวอร์ชันไม่ตรงกัน ลูกค้าใช้งานไม่ได้จนกว่าจะอัปเดตครบ')}</b>
          <p class="small">${builds}</p>
          ${rolledBack}
          <p class="small muted">${
            !S.admin
              ? t('เข้าสู่ระบบด้วย PIN เจ้าของด้านล่าง แล้วกดติดตั้งอีกครั้ง')
              : working
                ? `${esc(o.step || t('กำลังติดตั้ง'))}${o.percent ? ` ${o.percent}%` : ''}`
                : t('หลัง hub รีสตาร์ท ปล่อยไว้อย่างน้อย 1 นาที ห้ามถอดปลั๊กหรือกดรีสตาร์ท ถ้าติดตั้งแล้วยังขึ้นแบบนี้ ให้ติดต่อผู้ติดตั้งระบบเพื่ออัปเดตผ่านสาย USB')
          }</p>
          ${S.admin ? `<div class="row">
            <button class="btn danger small" id="vl-install" ${canInstall ? '' : 'disabled'}>${t('ติดตั้งเฟิร์มแวร์ hub อีกครั้ง')}</button>
            <button class="btn ghost small" id="vl-check" ${working ? 'disabled' : ''}>${t('ตรวจเวอร์ชัน')}</button>
          </div>` : ''}
        </div>`;
      $('#vl-install', box)?.addEventListener('click', () =>
        Dialog.confirm(t('ติดตั้งเฟิร์มแวร์ hub อีกครั้ง?'), { text: t('hub จะรีสตาร์ท หลังจากนั้นปล่อยไว้ 1 นาที ห้ามปิดเครื่อง'), ok: t('ติดตั้ง') }).then(
          (yes) => yes && send({ t: 'ota_install' }),
        ),
      );
      $('#vl-check', box)?.addEventListener('click', () => send({ t: 'ota_check' }));
    },
  };
  const send = (obj) => (VersionLock.blocks(obj) ? false : hub?.send(obj));
  const can = (level) => S.admin && S.role >= level;
  const myOrder = () => (S.myOrder ? S.orders.find((o) => o.id === S.myOrder.id) ?? null : null);
  const memberById = (id) => S.members.find((m) => m.id === id) ?? null;
  // A member's running number as they see it ("M00012"): from the hub, or worked out the
  // same way as game::memberNo for members remembered before the hub sent it.
  const memberNo = (m) => m?.no ?? (m?.id ? `M${String(m.id).padStart(5, '0')}` : '');
  function saveMembers() {
    saved.set('members', S.members.map(({ id, no, name, token, key }) => ({ id, no, name, token, key })));
  }
  function onMember(m) {
    S.lastMember = m; // a sign-up's "ok" that follows shows this member's number
    const i = S.members.findIndex((x) => x.id === m.id);
    if (i >= 0) S.members[i] = m;
    else S.members.push(m);
    saveMembers();
    if (S.memberSlot != null) {
      S.setup.who[S.memberSlot] = m.id;
      S.memberSlot = null;
      toast(t('สวัสดี {name} · เกมนี้จะบันทึกในประวัติของคุณ', { name: m.name }), 'ok');
      if (route() === 'setup') render();
    }
  }
  // Opening the setup page starts with nobody filled in: phones are shared, and the last
  // player's name must not end up on the next one's game.
  function clearPlayers() {
    S.setup.names = ['', ''];
    S.setup.who = [null, null];
    S.memberSlot = null;
  }
  function onMemberInvalid(id) {
    S.members = S.members.filter((m) => m.id !== id);
    saveMembers();
    S.setup.who = S.setup.who.map((w) => (w === id ? null : w));
    if (route() === 'setup' || route() === 'me') render();
  }
  function clearMyOrder() {
    S.myOrder = null;
    saved.set('myOrder', null);
  }

  function onOrders(list) {
    const known = new Set(S.orders.map((o) => o.id));
    const wasPaid = myOrder()?.paid ?? false;
    S.orders = list;
    // Staff just confirmed this phone's money: bring the customer to its START button,
    // wherever they wandered off to (home, ranking…) while waiting.
    const mine = myOrder();
    if (mine?.paid && !wasPaid && S.ordersSeen) {
      toast(t('ได้รับเงินแล้ว กด START ได้เลย'), 'ok');
      vibrate([80, 40, 80]);
      if (route() !== 'pay' && !gameActive()) go('pay');
    }
    if (S.myOrder?.pending && list.some((o) => o.id === S.myOrder.id)) delete S.myOrder.pending;
    // Played (staff may have started it), cancelled or expired: forget it, except on the
    // pay page, which tells the customer what happened.
    if (S.myOrder && !S.myOrder.pending && !mine && route() !== 'pay') clearMyOrder();
    // Staff phones get a nudge when a customer is waiting to pay.
    const fresh = list.filter((o) => !o.paid && !known.has(o.id));
    if (S.admin && S.ordersSeen && fresh.length && !(S.myOrder && fresh[0].id === S.myOrder.id)) {
      toast(`มีรายการรอยืนยันรับเงิน #${fresh[0].id} · ${baht(fresh[0].total)}`);
      Sound.tick();
      vibrate([60, 60, 60]);
    }
    S.ordersSeen = true;
    if (route() === 'pay') Views.pay.update();
    if (route() === 'admin') Admin.renderOrders();
    if (route() === 'admin') Admin.renderStatus();
    syncOrderDock();
  }

  // ------------------------------------------------------------------ rankings and stats

  // Games only compete with games played under the same rules.
  // IPSC runs rank by time (lower is better), only against runs with the same number of
  // targets: "ipsc|<targets>". The other modes rank by score: "mode|level|seconds".
  const Stats = {
    modeKey: (m) => (m === 2 || m === 'duel' ? 'duel' : m === IPSC || m === 'ipsc' ? 'ipsc' : 'solo'),
    diffKey: (d) => (typeof d === 'number' ? DIFFICULTY_KEYS[d] : d),
    category(mode, difficulty, duration, targets) {
      if (this.modeKey(mode) === 'ipsc') return `ipsc|${targets}`;
      return `${this.modeKey(mode)}|${this.diffKey(difficulty)}|${duration}`;
    },
    categoryOf(g) {
      return this.category(g.mode, g.difficulty, g.duration_s, g.targets);
    },
    timed: (category) => String(category).startsWith('ipsc|'),
    categoryLabel(key) {
      const [mode, diff, dur] = key.split('|');
      if (mode === 'ipsc') return `IPSC test speed · ${t('{n} เป้า', { n: diff })}`;
      return `${modeName(mode)} · ${difficultyName(diff)} · ${t('{s} วิ', { s: dur })}`;
    },
    // One row per player per finished game. IPSC rows carry the run's time (time_ms).
    entries(history = S.history ?? []) {
      const rows = [];
      for (const g of history) {
        if (g.ended !== 'finished') continue;
        const time = g.mode === 'ipsc' ? { time_ms: g.elapsed_ms } : {};
        g.players.forEach((p, i) =>
          rows.push({ ...p, ...time, id: g.id, ts: g.ts, player: i, category: this.categoryOf(g), won: g.winner === i }),
        );
      }
      return rows;
    },
    // A player of a game as a board row (adds the IPSC time).
    rowOf(g, p) {
      return g.mode === 'ipsc' || g.mode === IPSC ? { ...p, time_ms: g.elapsed_ms } : p;
    },
    // Negative when a is better than b.
    compare(a, b) {
      if (a.time_ms != null || b.time_ms != null) return (a.time_ms ?? Infinity) - (b.time_ms ?? Infinity) || a.id - b.id;
      return b.score - a.score || b.accuracy_pct - a.accuracy_pct || a.rt_avg_ms - b.rt_avg_ms || a.id - b.id;
    },
    // Strictly better result (a score or an IPSC time); equal is not better.
    beats(a, b) {
      if (a.time_ms != null || b.time_ms != null) return (a.time_ms ?? Infinity) < (b.time_ms ?? Infinity);
      return a.score > b.score;
    },
    // How the result reads: "1234" points or "12.34" seconds.
    value: (r) => (r.time_ms != null ? fmtStopwatch(r.time_ms) : String(r.score)),
    valueText: (r) => (r.time_ms != null ? fmtSplit(r.time_ms) : t('{score} แต้ม', { score: r.score })),
    // How far a is from b, readable: "+12 แต้ม" / "0.53 วิ".
    gap(a, b) {
      if (a.time_ms != null || b.time_ms != null) return fmtSplit(Math.abs((a.time_ms ?? 0) - (b.time_ms ?? 0)));
      return t('{score} แต้ม', { score: Math.abs(a.score - b.score) });
    },
    board(category, history) {
      return this.entries(history)
        .filter((r) => r.category === category)
        .sort((a, b) => this.compare(a, b));
    },
    // Where a result would land on a board (1-based); ties rank together.
    rankFor(board, row, exceptId) {
      return 1 + board.filter((r) => this.beats(r, row) && r.id !== exceptId).length;
    },
    grade(p) {
      const targets = p.hits + p.misses;
      const hitRate = targets ? p.hits / targets : 0;
      const value = 0.6 * hitRate + 0.4 * (p.accuracy_pct / 100);
      if (p.hits === 0) return 'D';
      return value >= 0.9 ? 'S' : value >= 0.78 ? 'A' : value >= 0.62 ? 'B' : value >= 0.45 ? 'C' : 'D';
    },
    personalBest(row, category, exceptId) {
      const mine = this.board(category).filter((r) => this.who(r) === this.who(row) && r.id !== exceptId);
      return mine[0] ?? null;
    },
    players() {
      const by = new Map();
      for (const r of this.entries()) {
        const p = by.get(this.who(r)) ?? { name: r.name, member: r.member, games: 0, best: null, hits: 0, shots: 0, wins: 0, last: 0 };
        p.games += 1;
        p.hits += r.hits;
        p.shots += r.hits + r.wrong;
        p.wins += r.won ? 1 : 0;
        p.last = Math.max(p.last, r.ts || r.id);
        // Best by points; an IPSC-only player shows their best time.
        if (!p.best || (p.best.time_ms != null && r.time_ms == null) || ((p.best.time_ms == null) === (r.time_ms == null) && this.beats(r, p.best))) {
          p.best = r;
        }
        by.set(this.who(r), p);
      }
      return [...by.values()].sort((a, b) => (a.best.time_ms != null) - (b.best.time_ms != null) || this.compare(a.best, b.best));
    },
    // Boards by period, so a newcomer has a board they can top: today, this week (from
    // Monday), this month, or all time. By the game's local date; games with no clock
    // (ts 0) only count all time.
    periodStart(period, now = Date.now()) {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      if (period === 'week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
      else if (period === 'month') d.setDate(1);
      else if (period !== 'day') return 0;
      return d.getTime();
    },
    inPeriod(r, period) {
      return !period || period === 'all' || (Boolean(r.ts) && r.ts >= this.periodStart(period));
    },
    // Who a row belongs to: one line per person on a board. A member is their account,
    // whatever name a guest types; guests are told apart by name only.
    nameKey: (r) => `n:${String(r.name ?? '').trim().toLowerCase()}`,
    who(r) {
      return r.member ? `m:${r.member}` : this.nameKey(r);
    },
    // Board filter "members only": prize boards a guest can't sneak onto with a name.
    membersOnly: (rows, on) => (on ? rows.filter((r) => r.member) : rows),
    // Each person's best row (rows sorted best first).
    bestEach(rows) {
      const seen = new Set();
      return rows.filter((r) => !seen.has(this.who(r)) && seen.add(this.who(r)));
    },
    periodBoard(category, period, history) {
      return this.bestEach(this.board(category, history).filter((r) => this.inPeriod(r, period)));
    },
    // Season points: one board for every mode. Playing earns them, playing well earns
    // more (rankInfoHtml and levelLadderHtml show the same on the ranking page).
    points(r) {
      if (r.category && this.timed(r.category)) return 20; // an IPSC run is only saved as finished when every target is out
      const bonus = { S: 15, A: 10, B: 6, C: 3, D: 0 }[this.grade(r)] ?? 0;
      return 10 + bonus + (r.won ? 5 : 0);
    },
    pointsBoard(period, history) {
      const by = new Map();
      for (const r of this.entries(history)) {
        if (!this.inPeriod(r, period)) continue;
        const k = this.who(r);
        const p = by.get(k) ?? { name: r.name, member: r.member, points: 0, games: 0, last: r };
        p.points += this.points(r);
        p.games += 1;
        if (r.id > p.last.id) p.last = r;
        by.set(k, p);
      }
      return [...by.values()].sort((a, b) => b.points - a.points || b.games - a.games || a.last.id - b.last.id);
    },
    categories() {
      const counts = new Map();
      for (const r of this.entries()) counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
      return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([key]) => key);
    },
    async load(force = false) {
      if (S.history && !force) return S.history;
      S.historyLoading ??= hub
        .history()
        .then((h) => (S.history = h.filter(notDeleted)))
        .catch(() => (S.history ??= []))
        .finally(() => (S.historyLoading = null));
      return S.historyLoading;
    },
  };

  // ------------------------------------------------------------------ messages from the hub

  function onMessage(m) {
    switch (m.t) {
      case 'hello':
        S.hello = m;
        VersionLock.onHello();
        send({ t: 'time', epoch_ms: Date.now() });
        if (S.pin) send({ t: 'auth', pin: S.pin });
        // Drop members whose token went stale (PIN reset, account deleted).
        if (!CLOUD) S.members.forEach((mb) => send({ t: 'member_check', id: mb.id, token: mb.token }));
        Stats.load();
        if (route() === 'home') Views.home.refreshMeta();
        break;
      case 'config':
        if (S.hello) {
          S.hello.game = m.game;
          S.hello.pricing = m.pricing;
          if (m.lane_zones) S.hello.lane_zones = m.lane_zones;
        }
        if (route() === 'setup') render();
        if (route() === 'home') Views.home.refreshMeta();
        if (route() === 'pay') Views.pay.update(); // payment options or picture changed
        break;
      case 'state':
        onState(m);
        break;
      case 'event':
        onEvent(m);
        break;
      case 'result':
        onResult(m.game);
        break;
      case 'nodes':
        S.nodesDetail = cleanNodes(m.nodes);
        S.radio = cleanRadio(m.radio);
        if (route() === 'admin') Admin.updateNodes();
        break;
      case 'link_log':
        S.linkLog = cleanLinkLog(m.items);
        S.linkLogAt = Date.now();
        if (route() === 'admin') Admin.updateNodes();
        break;
      case 'peaks':
        S.peaks[m.node] = { ...m, at: performance.now() };
        if (route() === 'admin') Admin.updateBars();
        break;
      case 'crosstalk':
        S.crosstalk = m;
        if (route() === 'admin') Admin.updateCrosstalk();
        break;
      case 'cloud':
        S.cloud = m;
        if (route() === 'admin') Admin.updateCloud();
        if (route() === 'admin') Admin.renderStatus();
        break;
      case 'ota':
        S.ota = m;
        if (route() === 'admin') Admin.updateOta();
        VersionLock.sync();
        break;
      case 'storage':
        S.storage = m;
        if (route() === 'admin') Admin.updateStorage();
        if (route() === 'admin') Admin.renderStatus();
        break;
      case 'settings':
        S.settings = m.settings;
        if (route() === 'poster') render();
        if (route() === 'admin') Admin.fillForms();
        break;
      case 'auth': {
        const was = S.admin;
        S.admin = m.ok;
        // Hubs from before staff levels send no role: their one PIN could do everything.
        S.role = m.ok ? m.role ?? ROLE.director : 0;
        if (!m.ok) {
          S.pin = null;
          // A logout, or another phone changed this PIN.
          toast(was ? t('ออกจากระบบแล้ว') : t('PIN ไม่ถูกต้อง'), was ? '' : 'bad');
        } else if (!was) {
          toast(`เข้าสู่ระบบเป็น${ROLE_NAMES[S.role]}`, 'ok');
        }
        if (['admin', 'poster', 'setup', 'history', 'game', 'report'].includes(route())) render();
        VersionLock.sync();
        break;
      }
      case 'error':
        S.orderSentAt = 0; // a refused order can be placed again right away
        if (m.code?.startsWith('member_') || m.code === 'consent') S.memberSlot = null;
        // A stale sign-in: re-check them all so the hub drops the stale ones (member_invalid).
        if (m.code === 'member_token') S.members.forEach((mb) => send({ t: 'member_check', id: mb.id, token: mb.token }));
        if (S.startedHere && S.game?.state !== 'countdown') {
          // START was refused (e.g. a mannequin offline): silence the primed countdown.
          S.startedHere = false;
          Countdown.stop();
        }
        toast(tHub(m.msg) || m.code, 'bad');
        break;
      case 'ok':
        if (m.what === 'member_register' && S.lastMember) {
          // Their running number, big, so they can note it down (staff find them by it).
          const no = memberNo(S.lastMember);
          Dialog.info(
            t('สมัครสมาชิกสำเร็จ'),
            `<p>${t('ยินดีต้อนรับ {name}', { name: esc(S.lastMember.name) })}</p>
             <p class="member-no-big num">${esc(no)}</p>
             <p class="muted small">${t('นี่คือรหัสสมาชิกของคุณ แจ้งรหัสนี้กับพนักงานได้เมื่อลืม PIN หรือให้ช่วยค้นหาบัญชี')}</p>`,
          );
          break;
        }
        // Staff confirmed the money on this phone, for this phone's order: onOrders says so.
        if (m.what === 'order_paid' && S.myOrder) break;
        if (m.msg) toast(tHub(m.msg), 'ok');
        break;
      case 'games_deleted':
        for (const id of m.ids ?? []) Deleted.add(id);
        S.history = S.history?.filter(notDeleted) ?? null;
        if (Sales.data) Sales.data.rows = Sales.data.rows.filter(notDeleted);
        if (route() === 'game' && Deleted.has(Number(hashParts()[1]))) go('history');
        else if (['home', 'history', 'report', 'ranking', 'challenge', 'players', 'screen', 'me'].includes(route())) render();
        break;
      case 'history_cleared':
        S.history = null;
        Sales.data = null;
        if (['home', 'history', 'report', 'ranking', 'challenge', 'players', 'screen'].includes(route())) render();
        break;
      case 'orders':
        onOrders(m.orders ?? []);
        break;
      case 'member':
        onMember(m.member);
        break;
      case 'member_invalid':
        onMemberInvalid(m.id);
        break;
      case 'member_suggest':
        if (route() === 'setup') Views.setup.onSuggest(m);
        break;
      case 'members':
        if (route() === 'admin') Admin.renderMembers(m.members ?? []);
        break;
      case 'order_created':
        S.orderSentAt = 0;
        saved.set('myOrder', { id: m.id, token: m.token });
        // pending: the hub's updated order list is still on its way.
        S.myOrder = { id: m.id, token: m.token, pending: true };
        go('pay');
        break;
      default:
        break;
    }
  }

  async function onResult(game) {
    if (game.restarted) {
      // Saved as stopped and started again: the play screen carries on with the new run.
      await Stats.load(true);
      return;
    }
    const watching = route() === 'play' || route() === 'result';
    S.result = game;
    keepAwake(false);
    if (watching && game.ended === 'finished') Sound.end();
    if (game.test) {
      // The admin's hardware test is never saved: nothing to reload.
      if (watching) go('result');
      return;
    }
    // The hub has already appended this game to history.jsonl: reload for fresh ranks.
    await Stats.load(true);
    if (!S.history.some((g) => g.id === game.id)) S.history.push(game);
    if (watching) go('result');
  }

  function onState(m) {
    // Clock sync: the hub's millis() against our performance.now().
    S.offset = m.now - performance.now();
    const prev = S.game?.state;
    S.lastRun = S.game?.run;
    S.game = m.game;
    S.nodes = m.nodes;
    S.busy = m.busy;
    updateChrome();

    const now = m.game.state;
    if (now !== prev) {
      if (now === 'countdown' || now === 'running' || now === 'paused') {
        // A restart goes straight from paused to a new countdown: the run id tells.
        if (prev == null || prev === 'idle' || prev === 'finished' || S.lastRun !== m.game.run) {
          S.feed = [];
          S.ipscShots = [];
          S.combos = (m.game.players ?? []).map(() => ({ streak: 0, best: 0 }));
          Stats.load();
        }
        keepAwake(true);
        // A customer still paying stays on the payment screen while someone else plays.
        const paying = route() === 'pay' && myOrder() && !S.startedHere;
        if (route() !== 'play' && !paying) go('play');
        if (S.startedHere) clearMyOrder();
      }
      if (now === 'idle' && route() === 'play') go('home');
      const ipsc = m.game.mode === IPSC;
      // IPSC: the only start sound is web/sounds/ipsc-start.mp3, on every screen showing
      // the game, started so its long beep lands when the hub starts the clock (the
      // range commands show as text, Play.frame).
      if (now === 'countdown' && ipsc && (S.startedHere || route() === 'play')) IpscStart.start(m.game.countdown_ends_at - hubNow());
      if (now === 'running' && prev === 'countdown' && ipsc) S.startedHere = false; // the file keeps playing its beep
      if (prev === 'countdown' && now !== 'countdown' && now !== 'running') IpscStart.stop();
      if (now === 'running' && prev === 'countdown' && S.startedHere && !ipsc) {
        if (!Countdown.ready) Sound.go();
        S.startedHere = false; // the file keeps playing its start beep
      }
      if (now !== 'countdown' && now !== 'running' && prev === 'countdown') {
        Countdown.stop();
        S.startedHere = false;
      }
    }
    // The countdown file plays from when the hub starts counting: right after START, or
    // once the players shot their ready zones (ready_wait) — however long that took.
    const cdKey = now === 'countdown' && !m.game.ready_wait ? `${m.game.run}:${m.game.countdown_ends_at}` : null;
    if (cdKey && cdKey !== S.countdownKey && S.startedHere && m.game.mode !== IPSC) {
      const total = S.hello?.game?.countdown_ms ?? 5000;
      Countdown.start(total - (m.game.countdown_ends_at - hubNow()));
    }
    S.countdownKey = cdKey;
    Music.sync();
    if (route() === 'pay') Views.pay.updateStart();
    if (route() === 'admin') Admin.renderStatus();
    if (route() === 'play') Play.update();
    else if (route() === 'setup' || route() === 'home') updateStartAvailability();
  }

  function onEvent(e) {
    if (S.game?.mode === IPSC) return onIpscEvent(e);
    const names = S.game?.players ?? [];
    const who = S.game?.mode === 2 ? `${playerName(names[e.player]?.name ?? '')} · ` : '';
    const combo = (S.combos[e.player] ??= { streak: 0, best: 0 });
    let text = '';
    if (e.kind === 'hit') {
      combo.streak += 1;
      combo.best = Math.max(combo.best, combo.streak);
      text = `+${e.points} ${zoneName(e.zone)}`;
      // A random hit sound file instead of the beep, once loaded.
      if (S.soundOn && route() === 'play' && HitSound.buffers.size) HitSound.play(e.lane);
      else Sound.hit();
      vibrate(40);
    } else if (e.kind === 'tap') {
      // IPSC: first round landed, the target waits for the second.
      text = t('นัดแรก {z} ยิงซ้ำ!', { z: zoneName(e.zone) });
      Sound.tick();
      vibrate(20);
    } else if (e.kind === 'wrong') {
      combo.streak = 0;
      text = e.points < 0 ? t('{p} ผิดจุด ({z})', { p: e.points, z: zoneName(e.zone) }) : t('ผิดจุด ({z})', { z: zoneName(e.zone) });
      Sound.wrong();
    } else {
      combo.streak = 0;
      text = t('หลุดเป้า ({z})', { z: zoneName(e.zone) });
    }
    S.feed.unshift({ kind: e.kind, text: who + text, rt: e.kind === 'hit' ? e.rt_ms : null, lane: e.lane });
    S.feed.length = Math.min(S.feed.length, FEED_LENGTH);
    if (e.kind !== 'miss') {
      S.flashes[`${e.lane}:${e.zone}`] = { kind: e.kind, until: performance.now() + FLASH_MS[e.kind] };
    }
    if (route() === 'play') {
      Play.onEvent(e);
      Play.onAnyEvent(e);
    }
  }

  // IPSC: each round that lands rings like steel; the feed shows its time and split.
  function onIpscEvent(e) {
    if (e.kind !== 'tap' && e.kind !== 'hit') return;
    const prev = S.ipscShots.reduce((m, s) => Math.max(m, s.at), -1);
    S.ipscShots.push({ lane: e.lane, zone: e.zone, at: e.at_ms });
    const split = prev < 0 ? null : e.at_ms - prev;
    const where = `${t('หุ่น {n}', { n: e.lane + 1 })} · ${zoneName(e.zone)}`;
    const text = e.kind === 'hit' ? t('นัด 2 {w} · ไฟดับ', { w: where }) : t('นัด 1 {w}', { w: where });
    const extra = `${fmtStopwatch(e.at_ms)}${split != null ? ` (+${fmtStopwatch(split)})` : ''}`;
    Sound.steel(e.kind === 'hit');
    vibrate(e.kind === 'hit' ? 40 : 20);
    S.feed.unshift({ kind: e.kind, text, rt: null, extra, lane: e.lane });
    S.feed.length = Math.min(S.feed.length, FEED_LENGTH);
    S.flashes[`${e.lane}:${e.zone}`] = { kind: e.kind, until: performance.now() + FLASH_MS[e.kind] };
    if (route() === 'play') Play.update();
  }

  // ------------------------------------------------------------------ chrome (top bar, banner, tab bar)

  function updateChrome() {
    const pill = $('#conn-pill');
    if (DEMO) {
      pill.textContent = t(SHOP_SIM ? 'ทดสอบสนาม' : 'โหมดทดลอง');
      pill.className = 'pill ok';
    } else if (CLOUD) {
      pill.textContent = S.connected ? t('ดูสด') : t('สนามออฟไลน์');
      pill.className = `pill ${S.connected ? 'ok' : 'bad'}`;
    } else {
      pill.textContent = S.connected ? t('ออนไลน์') : t('ขาดการเชื่อมต่อ');
      pill.className = `pill ${S.connected ? 'ok' : 'bad'}`;
    }
    for (let id = 1; id <= LANES; id++) {
      const node = S.nodes.find((n) => n.id === id);
      const dot = $(`#node-${id}`);
      dot.className = `node-dot ${node?.sim ? 'sim' : node?.online ? 'on' : 'off'}`;
      dot.title = t('หุ่น {n}: {s}', { n: id, s: t(node?.sim ? 'จำลอง (โหมดทดสอบ)' : node?.online ? 'ออนไลน์' : 'ไม่ออนไลน์') });
    }
    const banner = $('#banner');
    if (!S.connected) {
      banner.textContent = CLOUD
        ? t('สนามยังไม่ออนไลน์ หน้านี้จะอัปเดตเองเมื่อ hub ต่อเน็ต')
        : t('กำลังเชื่อมต่อ hub… ตรวจว่ามือถือต่อ WiFi ของสนามอยู่');
      banner.className = 'banner bad';
      banner.hidden = false;
    } else if (S.busy === 'updating') {
      banner.textContent = t('กำลังอัปเดตระบบ ยังเริ่มเกมไม่ได้ ห้ามปิดเครื่อง');
      banner.className = 'banner';
      banner.hidden = false;
    } else if (S.busy === 'tuning') {
      banner.textContent = t('กำลังจูนเซนเซอร์ ยังเริ่มเกมไม่ได้');
      banner.className = 'banner';
      banner.hidden = false;
    } else if (anySim()) {
      const ids = S.nodes.filter((n) => n.sim).map((n) => n.id).join(', ');
      banner.textContent = t('โหมดทดสอบ: หุ่น {ids} เป็นหุ่นจำลอง แตะโซนบนรูปหุ่นเพื่อยิง', { ids });
      banner.className = 'banner';
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }
  }

  function onStatus(connected) {
    S.connected = connected;
    if (!connected && !CLOUD) {
      S.admin = false; // cloud admin is a Firebase login, not the hub link
      S.role = 0;
    }
    updateChrome();
    if (connected && route() === 'admin') render();
  }

  // ------------------------------------------------------------------ router

  // Routes look like #ranking or #game/12; the part after "/" is the parameter.
  const hashParts = () => (location.hash || '#home').slice(1).split('?')[0].split('/');
  const route = () => hashParts()[0] || 'home';
  const routeParam = () => decodeURIComponent(hashParts().slice(1).join('/'));
  const go = (name) => {
    if (location.hash === `#${name}`) render();
    else location.hash = `#${name}`;
  };

  const TABS = {
    home: 'home', setup: 'home', pay: 'home', result: 'home', ranking: 'ranking', challenge: 'challenge',
    history: 'history', players: 'history', me: 'history', game: 'history', card: 'history', report: 'history', dare: 'challenge',
  };

  const Views = {};
  function render() {
    // The big screen shows its own idle page instead of the phone home page.
    const name = S.kiosk && route() === 'home' ? 'screen' : route();
    document.body.classList.toggle('kiosk', S.kiosk);
    const view = Views[name] ?? Views.home;
    const main = $('#view');
    if (name === 'setup' && document.body.dataset.route !== 'setup') clearPlayers();
    main.innerHTML = view.html();
    view.mount?.(main);
    window.scrollTo(0, 0);
    if (name !== 'play') $('#countdown').hidden = true;
    document.body.dataset.route = name;
    Music.sync(); // stops when leaving the play screen
    $$('#tabbar a').forEach((a) => a.classList.toggle('on', a.dataset.tab === TABS[name]));
    VersionLock.sync();
    syncOrderDock();
  }

  // This phone's open order rides above the tab bar on the browsing pages, like an
  // ongoing order in a delivery app: seen from every page, in thumb reach, and the top of
  // each page stays the page's own. Not where the order is already the subject (pay), where
  // a bottom bar of its own sits (setup), nor in the game, the big screen or staff pages.
  const DOCK_ROUTES = new Set(['home', 'ranking', 'challenge', 'dare', 'history', 'players', 'me', 'game', 'card', 'result']);
  function syncOrderDock() {
    const dock = $('#order-dock');
    if (!dock) return;
    const html = !S.kiosk && DOCK_ROUTES.has(document.body.dataset.route) ? orderNotice() : '';
    const show = Boolean(html);
    if (show && dock.innerHTML !== html) dock.innerHTML = html;
    if (dock.hidden === show) dock.hidden = !show;
    document.body.classList.toggle('has-dock', show);
    // The demo's own bar sits where the dock would; stand on top of it.
    const bar = document.body.classList.contains('demo') && $('.demo-bar');
    if (bar) dock.style.setProperty('--demo-h', `${bar.offsetHeight}px`);
  }

  // ------------------------------------------------------------------ shared widgets

  // Line icons (24x24, stroke = currentColor), shapes adapted from Lucide (ISC licence).
  // Icons are Lucide (https://lucide.dev/icons), from web/vendor/lucide-icons.js: only the
  // icons used here are bundled. icon() takes a Lucide name, or one of the short names
  // below. tools/web-vendor/build.mjs bundles every icon name written literally in an icon call, plus all of
  // this list, so an icon picked through a variable must be listed here. New icon: `make vendor`.
  const ICON_ALIAS = {
    // chosen at runtime (staff levels, admin tabs)
    'user-round': 'user-round',
    'user-cog': 'user-cog',
    store: 'store',
    crosshair: 'crosshair',
    tags: 'tags',
    settings: 'settings',
    // short names
    target: 'target',
    swords: 'swords',
    trophy: 'trophy',
    flame: 'flame',
    history: 'history',
    chevron: 'chevron-right',
    up: 'chevron-up',
    bolt: 'zap',
    crown: 'crown',
    skull: 'skull',
    x: 'x',
    trash: 'trash-2',
    sound: 'volume-2',
    mute: 'volume-x',
    clock: 'clock',
    download: 'download',
    share: 'share-2',
    replay: 'rotate-ccw',
  };
  const svgAttrs = (attrs) => Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(' ');
  const icon = (name, cls = '') => {
    const node = window.LUCIDE_ICONS?.[ICON_ALIAS[name] ?? name] ?? [];
    return `<svg class="ico ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${node
      .map(([tag, attrs]) => `<${tag} ${svgAttrs(attrs)}/>`)
      .join('')}</svg>`;
  };

  // Dialogs: SweetAlert2 (web/vendor/sweetalert2.min.js) in the app's look. If it did not
  // load, the browser's own confirm/prompt stand in, so a question is never skipped.
  const Dialog = {
    swal(opts) {
      const danger = opts.danger;
      return window.Swal.fire({
        theme: 'dark',
        buttonsStyling: false,
        reverseButtons: true,
        focusCancel: Boolean(danger),
        showCancelButton: true,
        cancelButtonText: t('ยกเลิก'),
        ...opts,
        customClass: {
          popup: 'swal-app',
          title: 'swal-app-title',
          htmlContainer: 'swal-app-text',
          confirmButton: `btn ${danger ? 'danger' : 'primary'}`,
          cancelButton: 'btn ghost',
          input: 'swal-app-input',
          validationMessage: 'swal-app-error',
        },
      });
    },
    // true when the person confirms.
    async confirm(title, { text = '', html = '', ok = t('ตกลง'), danger = false, kind = danger ? 'warning' : 'question' } = {}) {
      if (!window.Swal) return window.confirm?.([title, text].filter(Boolean).join('\n')) !== false;
      const r = await this.swal({ title, ...(html ? { html } : { text }), icon: kind, confirmButtonText: ok, danger });
      return r.isConfirmed;
    },
    // The text entered, or null when cancelled. check(value) returns an error message or ''.
    async prompt(title, { text = '', input = 'text', value = '', ok = t('ตกลง'), danger = false, attrs = {}, check } = {}) {
      if (!window.Swal) {
        const v = window.prompt?.([title, text].filter(Boolean).join('\n'), value);
        return v == null || (check && check(v.trim())) ? null : v.trim();
      }
      const r = await this.swal({
        title,
        text,
        input,
        inputValue: value,
        inputAttributes: { autocomplete: 'off', ...attrs },
        confirmButtonText: ok,
        danger,
        inputValidator: (v) => (check ? check(String(v ?? '').trim()) || null : null),
      });
      return r.isConfirmed ? String(r.value ?? '').trim() : null;
    },
    // A message with one button.
    async info(title, html) {
      if (!window.Swal) {
        // alert() shows plain text: let the browser turn the HTML into text (inert document, nothing runs).
        const text = new DOMParser().parseFromString(String(html ?? ''), 'text/html').body.textContent;
        return window.alert?.(`${title}\n${text}`);
      }
      await this.swal({ title, html, icon: 'info', showCancelButton: false, confirmButtonText: t('เข้าใจแล้ว') });
    },
    // Destructive: the person types a word to confirm, not just a tap.
    async typed(title, word, text = '') {
      const v = await this.prompt(title, {
        text: `${text ? `${text} · ` : ''}ย้อนกลับไม่ได้ · พิมพ์คำว่า "${word}" เพื่อยืนยัน`,
        ok: 'ยืนยัน',
        danger: true,
        attrs: { placeholder: word },
        check: (x) => (x === word ? '' : `พิมพ์ "${word}" ให้ตรง`),
      });
      return v === word;
    },
  };

  // Front view, as the shooter sees it (matches the hardware wiring sheet).
  // Plates per zone: rects (zone 3 has one per leg), label spots, and the reticle centre.
  const ZONE_SHAPES = [
    { rects: [{ x: 76, y: 10, w: 48, h: 54, rx: 22 }], labels: [[100, 41]], c: [100, 37] },
    { rects: [{ x: 56, y: 74, w: 88, h: 70, rx: 8 }], labels: [[100, 113]], c: [100, 109] },
    {
      rects: [
        { x: 58, y: 152, w: 38, h: 102, rx: 10 },
        { x: 104, y: 152, w: 38, h: 102, rx: 10 },
      ],
      labels: [[77, 207], [123, 207]],
      c: [100, 203],
    },
    { rects: [{ x: 18, y: 74, w: 32, h: 124, rx: 12 }], labels: [[34, 140]], c: [34, 136] },
    { rects: [{ x: 150, y: 74, w: 32, h: 124, rx: 12 }], labels: [[166, 140]], c: [166, 136] },
  ];

  const zoneCenter = (z) => ({ x: ZONE_SHAPES[z].c[0], y: ZONE_SHAPES[z].c[1] });

  function figureSvg(lane) {
    // Each plate shows what a hit there is worth (players read "+5", not a zone number).
    const points = S.hello?.game?.zone_points ?? [];
    const zones = ZONE_SHAPES.map(
      (z, i) =>
        z.rects
          .map((r) => `<rect class="zone" data-lane="${lane}" data-zone="${i}" x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="${r.rx}"/>`)
          .join('') +
        (points[i] != null ? z.labels.map(([x, y]) => `<text class="zl" x="${x}" y="${y}" text-anchor="middle">+${points[i]}</text>`).join('') : ''),
    ).join('');
    // Plywood silhouette with the five floating plates on top, plus a lock-on reticle.
    return `<svg viewBox="0 0 200 262" role="img" aria-label="${t('หุ่น {n}', { n: lane + 1 })}">
      <defs><linearGradient id="wood-${lane}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4a3f2c"/><stop offset="1" stop-color="#2b241a"/></linearGradient></defs>
      <path class="wood" fill="url(#wood-${lane})" d="M100 2c19 0 34 15 34 34 0 11-5 21-13 27h23c11 0 20 3 28 9l12 6c5 3 8 8 8 14v108c0 6-4 10-10 10h-24v12H42v-12H18c-6 0-10-4-10-10V92c0-6 3-11 8-14l12-6c8-6 17-9 28-9h23c-8-6-13-16-13-27C66 17 81 2 100 2z"/>
      <rect class="wood" x="54" y="196" width="46" height="64" rx="8" fill="url(#wood-${lane})"/>
      <rect class="wood" x="100" y="196" width="46" height="64" rx="8" fill="url(#wood-${lane})"/>
      ${zones}
      <g class="reticle" id="ret-${lane}"><circle r="19"/><circle r="3" class="dot"/><path d="M0-27v10M0 17v10M-27 0h10M17 0h10"/></g>
    </svg>`;
  }

  // A photo from the phone as a JPEG small enough for the hub (payment picture):
  // longest side at most maxSide, lowering the quality until it fits maxBytes.
  // A phone joining the hub's Wi-Fi opens this page by itself in the OS "sign in to
  // Wi-Fi" window (iOS Captive Network Assistant, Android captive portal login): the hub
  // is a captive portal. That window cannot pick files, a tap on a file input does
  // nothing at all, so uploads need a real browser. Detection is a best guess from the
  // user agent (those windows are bare web views); the hint is shown either way.
  const CAPTIVE_WINDOW = (() => {
    const ua = navigator.userAgent;
    const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    if (ios) return !/Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS|Line\/|FBAN|FBAV|Instagram/.test(ua);
    return /Android/.test(ua) && /; wv\)/.test(ua) && !/Line\/|FBAN|FBAV|Instagram/.test(ua);
  })();
  function captiveHint() {
    const url = esc(DEMO ? location.host : '192.168.4.1');
    return CAPTIVE_WINDOW
      ? `<p class="small captive-hint bad">${t('หน้านี้เปิดอยู่ในหน้าต่างลงชื่อเข้าใช้ WiFi ซึ่งเลือกรูปหรือไฟล์ไม่ได้')} ${t('ให้ปิดหน้าต่างนี้ เปิด Safari หรือ Chrome แล้วพิมพ์')} <code>${url}</code></p>`
      : `<p class="muted small captive-hint">${t('กดแล้วไม่มีหน้าต่างเลือกรูปหรือไฟล์? ให้เปิดหน้านี้ใน Safari หรือ Chrome ที่')} <code>${url}</code> ${t('(หน้าต่างลงชื่อเข้าใช้ WiFi เลือกไฟล์ไม่ได้)')}</p>`;
  }

  // "Add to Home Screen": an icon that opens this page like an app. Chrome/Edge offer a
  // one-tap install only on https (the public site); on the hub (plain http) every
  // browser can still make a shortcut from its own menu, so we say where that is.
  const Install = {
    prompt: null, // Chrome's beforeinstallprompt, when it offers one
    standalone: () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true,
    available() {
      return !this.standalone() && !S.kiosk;
    },
    async run() {
      if (this.prompt) {
        const p = this.prompt;
        this.prompt = null;
        p.prompt();
        const { outcome } = await p.userChoice;
        if (outcome === 'accepted') toast(t('เพิ่มไอคอนแล้ว'), 'ok');
        return;
      }
      if (CAPTIVE_WINDOW) {
        return Dialog.info(t('เปิดใน Safari หรือ Chrome ก่อน'), `${t('หน้าต่างลงชื่อเข้าใช้ WiFi เพิ่มไอคอนไม่ได้ ให้เปิด Safari หรือ Chrome แล้วพิมพ์')} <b>${esc(location.host)}</b>`);
      }
      const ua = navigator.userAgent;
      const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
      const android = /Android/.test(ua);
      const steps = ios
        ? /CriOS|FxiOS|EdgiOS/.test(ua)
          ? t('กดปุ่ม <b>แชร์</b> (สี่เหลี่ยมมีลูกศรขึ้น) ที่แถบที่อยู่ แล้วเลือก <b>เพิ่มไปยังหน้าจอโฮม</b>')
          : t('ใน Safari กดปุ่ม <b>แชร์</b> (สี่เหลี่ยมมีลูกศรขึ้น) แล้วเลือก <b>เพิ่มไปยังหน้าจอโฮม</b> กด <b>เพิ่ม</b>')
        : android
          ? t('ใน Chrome กดเมนู <b>⋮</b> มุมขวาบน แล้วเลือก <b>เพิ่มลงในหน้าจอหลัก</b> (หรือ <b>ติดตั้งแอป</b>) กด <b>เพิ่ม</b>')
          : t('Chrome / Edge: กดเมนู <b>⋮</b> หรือ <b>…</b> แล้วเลือก <b>แคสต์ บันทึก และแชร์ → สร้างทางลัด</b> (Edge: <b>แอป → ติดตั้งเว็บไซต์นี้เป็นแอป</b>) ติ๊ก <b>เปิดเป็นหน้าต่าง</b> · Safari บน Mac: เมนู <b>ไฟล์ → เพิ่มไปที่ Dock</b>');
      const note = location.protocol === 'http:'
        ? `<p class="small muted" style="margin-top:10px">${t('ไอคอนนี้เปิดหน้าเกมของสนาม เครื่องต้องต่อ WiFi ของสนามอยู่จึงจะใช้ได้')}</p>`
        : '';
      return Dialog.info(t('เพิ่มไอคอนลงหน้าจอ'), `<p>${steps}</p>${note}`);
    },
  };
  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault(); // ours is the button on the home page
    Install.prompt = ev;
  });

  async function shrinkToJpeg(file, maxSide, maxBytes) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((ok, bad) => {
        const i = new Image();
        i.onload = () => ok(i);
        i.onerror = bad;
        i.src = url;
      });
      const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * scale));
      c.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const g = c.getContext('2d');
      g.fillStyle = '#fff'; // transparent PNGs: QR codes need a light background
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(img, 0, 0, c.width, c.height);
      for (const q of [0.92, 0.85, 0.75, 0.65, 0.5]) {
        const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', q));
        if (blob && blob.size <= maxBytes) return blob;
      }
      throw new Error('too big');
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // Plain SVG QR code, generated offline by vendor/qrcode.js.
  function qrSvg(text, size = 200) {
    if (typeof window.qrcode !== 'function') return '';
    const qr = window.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const quiet = 2;
    let d = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + quiet} ${r + quiet}h1v1h-1z`;
    }
    const total = n + quiet * 2;
    return `<svg class="qr" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${total}" height="${total}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
  }

  // On the hub Wi-Fi with the cloud uplink on, the QR opens the public page so the card
  // still loads after the player switches back to mobile data.
  // Result-card QR that works on mobile data: the link carries the result itself to
  // the public site (GitHub Pages), which draws the card. No hub Wi-Fi and no cloud
  // upload needed; the data sits in the #fragment, which is never sent to a server.
  const CardLink = {
    encode(g) {
      const st = g.players.map((_, i) => standing(g, i));
      const c = {
        v: 1, i: g.id, t: g.ts || 0, m: g.mode, d: g.difficulty, s: g.duration_s, e: g.ended === 'finished' ? 1 : 0, w: g.winner,
        p: g.players.map((p, i) => [
          p.name, p.score, p.hits, p.misses, p.wrong, p.accuracy_pct, p.rt_avg_ms, p.rt_best_ms,
          p.zone_hits, p.zone_points, p.gun || '', st[i].rank, st[i].total, st[i].record ? 1 : 0,
        ]),
        // IPSC: the run's time, the targets and every shot.
        ...(g.mode === 'ipsc' ? { x: g.elapsed_ms, n: g.targets, k: g.shots ?? [] } : {}),
      };
      let bin = '';
      new TextEncoder().encode(JSON.stringify(c)).forEach((b) => (bin += String.fromCharCode(b)));
      return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    },
    decode(s) {
      try {
        const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
        const c = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0))));
        if (c.v !== 1 || !Array.isArray(c.p)) return null;
        return {
          id: c.i, ts: c.t, mode: c.m, difficulty: c.d, duration_s: c.s, ended: c.e ? 'finished' : 'stopped', winner: c.w,
          players: c.p.map((a) => ({
            name: a[0], score: a[1], hits: a[2], misses: a[3], wrong: a[4], accuracy_pct: a[5], rt_avg_ms: a[6], rt_best_ms: a[7],
            zone_hits: a[8], zone_points: a[9], ...(a[10] ? { gun: a[10] } : {}),
          })),
          standings: c.p.map((a) => ({ rank: a[11], total: a[12], record: Boolean(a[13]) })),
          ...(c.m === 'ipsc' ? { elapsed_ms: c.x, targets: c.n, shots: c.k ?? [] } : {}),
        };
      } catch {
        return null;
      }
    },
    publicBase: () => S.hello?.public_url ?? window.TR_CLOUD?.publicUrl ?? '',
    url(g) {
      const base = this.publicBase();
      return base ? `${base}#r/${this.encode(g)}` : `${location.href.split('#')[0]}#card/${g.id}`;
    },
  };
  // "I scored 1240, beat that": a link a player sends a friend (LINE, any chat). Like the
  // card QR, the result rides in the link (#dare/<data>), so it opens on the public site
  // over mobile data; at the range (hub Wi-Fi) the same link sets up the challenge.
  const Dare = {
    encode(row) {
      const d = { v: 1, c: row.category, n: row.name, s: row.score ?? 0, ...(row.time_ms != null ? { x: row.time_ms } : {}), i: row.id ?? 0 };
      let bin = '';
      new TextEncoder().encode(JSON.stringify(d)).forEach((b) => (bin += String.fromCharCode(b)));
      return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    },
    decode(s) {
      try {
        const bin = atob(String(s).replace(/-/g, '+').replace(/_/g, '/'));
        const d = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0))));
        if (d.v !== 1 || typeof d.c !== 'string' || !/^(solo|duel)\|(easy|normal|hard)\|\d+$|^ipsc\|\d+$/.test(d.c)) return null;
        return { category: d.c, name: String(d.n ?? '').slice(0, 32), score: Number(d.s) || 0, ...(d.x != null ? { time_ms: Number(d.x) || 0 } : {}), id: Number(d.i) || 0 };
      } catch {
        return null;
      }
    },
    url(row) {
      const base = CardLink.publicBase() || location.href.split('#')[0];
      return `${base}#dare/${this.encode(row)}`;
    },
    // The row to send from a finished game: the winner of a duel, else the player.
    rowOf(g) {
      if (g.ended !== 'finished' || g.test || !g.id) return null;
      const i = g.winner >= 0 ? g.winner : g.players.reduce((b, p, k) => (Stats.compare(Stats.rowOf(g, p), Stats.rowOf(g, g.players[b])) < 0 ? k : b), 0);
      return { ...Stats.rowOf(g, g.players[i]), name: g.players[i].name, category: Stats.categoryOf(g), id: g.id };
    },
    text(row) {
      return t('{name} ท้าคุณ! ทำได้ {score} ใน {mode} ที่ ZOMBIE BLASTER กล้ารับคำท้าไหม?', {
        name: playerName(row.name),
        score: Stats.valueText(row),
        mode: Stats.categoryLabel(row.category),
      });
    },
    // The phone's share sheet (LINE, Messenger…); without one, LINE or copy the link.
    async share(row) {
      const url = this.url(row);
      const text = this.text(row);
      if (navigator.share) {
        try {
          await navigator.share({ title: 'ZOMBIE BLASTER', text, url });
          return;
        } catch (err) {
          if (err?.name === 'AbortError') return;
        }
      }
      const line = `https://line.me/R/share?text=${encodeURIComponent(`${text} ${url}`)}`;
      Dialog.info(
        t('ส่งคำท้าให้เพื่อน'),
        `<p>${esc(text)}</p><p><a class="btn primary" href="${esc(line)}" target="_blank" rel="noopener">${t('ส่งทาง LINE')}</a></p>
         <input class="swal-app-input" readonly value="${esc(url)}" onclick="this.select()">`,
      );
    },
  };
  const dareButton = (g) => (Dare.rowOf(g) ? `<button class="btn ghost block" type="button" id="dare-btn">${icon('share')} ${t('ส่งคำท้าให้เพื่อน')}</button>` : '');
  function bindDare(root, g) {
    $('#dare-btn', root)?.addEventListener('click', () => Dare.share(Dare.rowOf(g)));
  }

  // Result cards this phone has opened (scanned from the big screen, or from its own result
  // page), kept in the browser. On the public site this is how a guest, member or not,
  // finds their cards again from home: History > My cards (#me). Each entry is the card
  // link's data, so it opens without the hub or the cloud.
  const CardBook = {
    MAX: 60,
    list() {
      return saved
        .get('cards', [])
        .filter((c) => c && typeof c.d === 'string')
        .map((c) => ({ ...c, g: CardLink.decode(c.d) }))
        .filter((c) => c.g);
    },
    // Newest first; the same game opened twice stays one entry.
    add(g, data = CardLink.encode(g)) {
      if (!g?.id) return;
      const key = `${g.id}|${g.ts || 0}`;
      const rest = saved.get('cards', []).filter((c) => c && `${c.id}|${c.ts || 0}` !== key);
      saved.set('cards', [{ id: g.id, ts: g.ts || 0, d: data }, ...rest].slice(0, this.MAX));
    },
    remove(id, ts) {
      saved.set('cards', saved.get('cards', []).filter((c) => !(c && c.id === id && (c.ts || 0) === (ts || 0))));
    },
    html() {
      const cards = this.list();
      const head = `<div class="row"><b>${icon('download')} ${t('การ์ดของฉัน')}</b><span class="spacer"></span>${
        cards.length ? `<span class="muted small">${t('{n} ใบ', { n: cards.length })}</span>` : ''
      }</div>`;
      if (!cards.length) {
        return `<div class="panel stack-sm">${head}<p class="muted small">${t(
          'เล่นจบแล้วสแกน QR บนจอกลางสนาม การ์ดผลการเล่นจะเก็บไว้ที่นี่ในมือถือเครื่องนี้ กลับบ้านแล้วเปิดดูได้อีก',
        )}</p></div>`;
      }
      return `<div class="panel stack-sm">${head}
        <div class="game-list">${cards
          .map(({ g, d }) => {
            const who = g.players
              .map((p) => {
                const r = Stats.rowOf(g, p);
                return `<span>${nameOf(p)} <b class="num">${Stats.value(r)}</b>${r.time_ms != null ? ` ${t('วิ')}` : ''}</span>`;
              })
              .join('');
            return `<a class="panel game-row" href="#r/${d}">
              <div class="row"><b>${gameNo(g)}${Stats.categoryLabel(Stats.categoryOf(g))}</b><span class="spacer"></span><span class="muted small">${fmtDate(g.ts)}</span></div>
              <div class="players">${who}</div>
            </a>`;
          })
          .join('')}</div>
        <p class="muted small">${t('การ์ดเก็บไว้ในเบราว์เซอร์ของมือถือเครื่องนี้ ถ้าล้างข้อมูลเบราว์เซอร์การ์ดจะหายไป บันทึกรูปเก็บไว้ด้วยก็ได้')}</p>
      </div>`;
    },
  };

  const gradeBadge = (g, size = '') => `<span class="grade grade-${g} ${size}">${g}</span>`;
  const medallion = (g) => `<span class="medallion m-${g}">${gradeBadge(g, 'lg')}</span>`;
  const confetti = () =>
    `<div class="confetti" aria-hidden="true">${Array.from({ length: 28 }, (_, i) => {
      const colors = ['#7cff4f', '#ffd34f', '#4fd8ff', '#ff3d3d', '#ffffff'];
      return `<i style="left:${(i * 37) % 100}%;background:${colors[i % 5]};animation-delay:${(i % 7) * 0.12}s;animation-duration:${2.2 + (i % 5) * 0.35}s"></i>`;
    }).join('')}</div>`;
  const rankChip = (rank) => `<span class="rank-chip ${rank <= 3 ? `top${rank}` : ''}">#${rank}</span>`;
  const loading = () => `<div class="panel"><p class="muted">${t('กำลังโหลด…')}</p></div>`;

  function currentCategory() {
    const st = S.setup;
    if (st.mode === IPSC) return Stats.category(IPSC, 0, 0, ipscTargetCount());
    const duration = st.trial && pricingOn() ? pricing().trial_s : st.duration;
    return Stats.category(st.mode, st.difficulty, duration);
  }

  // Board, rank and records for one player of one game.
  function standing(game, playerIndex) {
    const p = Stats.rowOf(game, game.players[playerIndex]);
    const category = Stats.categoryOf(game);
    // A card opened from a QR link carries the rank it had at the range.
    const carried = game.standings?.[playerIndex];
    if (carried) return { p, category, rank: carried.rank, total: carried.total, record: carried.record, pb: null, grade: Stats.grade(p) };
    // Everyone else on the board, the other player of this same game included (a duel's
    // loser is not first because of the winner), whether or not history has this game yet.
    const mates = game.ended === 'finished' ? game.players.map((q, i) => ({ ...Stats.rowOf(game, q), id: game.id, player: i })) : [];
    const others = Stats.board(category)
      .filter((r) => r.id !== game.id)
      .concat(mates.filter((r) => r.player !== playerIndex));
    const rank = 1 + others.filter((r) => Stats.beats(r, p)).length;
    const pb = Stats.personalBest(p, category, game.id);
    return { p, category, rank, total: others.length + 1, record: rank === 1 && others.length > 0, pb, grade: Stats.grade(p) };
  }

  function setChallenge(row) {
    const [mode, diff, duration] = row.category.split('|');
    S.challenge = { score: row.score, time_ms: row.time_ms, name: row.name, category: row.category };
    if (mode === 'ipsc') {
      // An IPSC run lights whatever zones are on: nothing else to choose.
      S.setup.mode = IPSC;
    } else {
      S.setup.mode = mode === 'duel' ? 2 : 1;
      S.setup.difficulty = DIFFICULTY_KEYS.indexOf(diff);
      S.setup.duration = Number(duration);
    }
    go('setup');
  }

  // Levels and badges: a reason to come back. Levels follow lifetime season points
  // (Stats.points), badges are milestones worked out from the games themselves, so
  // nothing new is stored anywhere. Lifetime = the history this page has (the hub keeps
  // the last 300 games, a member's own page reads their whole archive).
  const Progress = {
    LEVELS: [
      { min: 0, name: 'Rookie', tone: 'rookie' },
      { min: 100, name: 'Bronze', tone: 'bronze' },
      { min: 300, name: 'Silver', tone: 'silver' },
      { min: 700, name: 'Gold', tone: 'gold' },
      { min: 1500, name: 'Platinum', tone: 'platinum' },
      { min: 3000, name: 'Legend', tone: 'legend' },
    ],
    level(points) {
      let idx = 0;
      this.LEVELS.forEach((l, i) => points >= l.min && (idx = i));
      const lv = this.LEVELS[idx];
      const next = this.LEVELS[idx + 1] ?? null;
      const pct = next ? Math.round(((points - lv.min) / (next.min - lv.min)) * 100) : 100;
      return { ...lv, idx, points, next, toNext: next ? next.min - points : 0, pct };
    },
    // Each badge: emoji, name, how to get it, and a test on one person's rows (finished games).
    BADGES: [
      { id: 'first', icon: '🎯', name: 'เกมแรก', how: 'เล่นจบเกมแรก', test: (rows) => rows.length >= 1 },
      { id: 'regular', icon: '📅', name: 'ขาประจำ', how: 'มาเล่น 5 วัน', test: (rows) => new Set(rows.filter((r) => r.ts).map((r) => new Date(r.ts).toDateString())).size >= 5 },
      { id: 'veteran', icon: '🎖️', name: 'มือเก๋า', how: 'เล่นจบ 20 เกม', test: (rows) => rows.length >= 20 },
      { id: 'sharp', icon: '🦅', name: 'ตาเหยี่ยว', how: 'แม่น 95% ขึ้นไป ยิงโดน 15 ครั้งขึ้นไปในเกมเดียว', test: (rows) => rows.some((r) => r.time_ms == null && r.accuracy_pct >= 95 && r.hits >= 15) },
      { id: 'grade-s', icon: '⭐', name: 'เกรด S', how: 'ได้เกรด S', test: (rows) => rows.some((r) => r.time_ms == null && Stats.grade(r) === 'S') },
      { id: 'head', icon: '💀', name: 'เฮดช็อต', how: 'ยิงโดนหัว 10 ครั้งในเกมเดียว', test: (rows) => rows.some((r) => (r.zone_hits?.[0] ?? 0) >= 10) },
      { id: 'duelist', icon: '⚔️', name: 'นักดวล', how: 'ชนะดวล 5 ครั้ง', test: (rows) => rows.filter((r) => r.won && r.category.startsWith('duel|')).length >= 5 },
      { id: 'hard', icon: '🔥', name: 'สายโหด', how: 'ได้เกรด A ขึ้นไปในระดับยาก', test: (rows) => rows.some((r) => r.category.includes('|hard|') && ['S', 'A'].includes(Stats.grade(r))) },
      { id: 'all-modes', icon: '🧭', name: 'ครบทุกโหมด', how: 'เล่นจบครบ เล่นคนเดียว ดวล และ IPSC', test: (rows) => ['solo|', 'duel|', 'ipsc|'].every((m) => rows.some((r) => r.category.startsWith(m))) },
      { id: 'record', icon: '🏆', name: 'เจ้าของสถิติ', how: 'เคยทำสถิติอันดับ 1 ของโหมด', test: (rows) => rows.some((r) => r.record) },
    ],
    // One person's rows, each marked .record when it beat every earlier game of its board.
    rowsOf(key, history) {
      const all = Stats.entries(history);
      return all
        .filter((r) => Stats.who(r) === key)
        .map((r) => {
          const earlier = all.filter((o) => o.category === r.category && o.id < r.id);
          return { ...r, record: earlier.length > 0 && earlier.every((o) => Stats.beats(r, o)) };
        });
    },
    badges(rows) {
      return this.BADGES.filter((b) => b.test(rows));
    },
    // A player of a finished game: points it earned, level before and after, badges it unlocked.
    ofGame(g, i, history = S.history ?? []) {
      if (g.ended !== 'finished' || g.test || !g.id) return null;
      const rows = this.rowsOf(Stats.who(g.players[i]), history);
      const before = rows.filter((r) => r.id < g.id);
      const upTo = rows.filter((r) => r.id <= g.id);
      const row = upTo.find((r) => r.id === g.id && r.player === i);
      if (!row) return null;
      const sum = (list) => list.reduce((n, r) => n + Stats.points(r), 0);
      const had = new Set(this.badges(before).map((b) => b.id));
      return {
        earned: Stats.points(row),
        was: this.level(sum(before)),
        now: this.level(sum(upTo)),
        fresh: this.badges(upTo).filter((b) => !had.has(b.id)),
      };
    },
  };
  // "Somebody passed you": members signed in on this phone (or one who opened their
  // "view from home" link) get a notice on the home page when someone has pushed them down
  // an all-time board since their last visit, with a button to win the place back.
  // Each drop shows once: the ranks seen are saved on this phone.
  const Rivals = {
    members() {
      return CLOUD ? [saved.get('cloudMember', null)].filter((m) => m?.id) : S.members;
    },
    ranks(memberId) {
      const out = {};
      for (const cat of Stats.categories()) {
        const i = Stats.periodBoard(cat, 'all').findIndex((r) => r.member === memberId);
        if (i >= 0) out[cat] = i + 1;
      }
      return out;
    },
    news: [], // shown until the page closes (the home page re-renders often)
    // Adds the drops since the last check to news (and remembers the ranks now).
    check() {
      const seen = saved.get('rivals', {});
      const lastId = Math.max(0, ...(S.history ?? []).map((g) => g.id));
      const news = [];
      for (const m of this.members()) {
        const now = this.ranks(m.id);
        const was = seen[m.id];
        for (const [cat, rank] of Object.entries(was ? now : {})) {
          const before = was.ranks[cat];
          if (!before || rank <= before) continue;
          // Who did it: the newest game above them played since the last check.
          const above = Stats.periodBoard(cat, 'all').slice(0, rank - 1).filter((r) => r.member !== m.id && r.id > was.last);
          const passer = above.sort((a, b) => b.id - a.id)[0];
          if (passer) news.push({ member: m, category: cat, from: before, to: rank, passer });
        }
        seen[m.id] = { ranks: now, last: lastId };
      }
      saved.set('rivals', seen);
      this.news = [...news, ...this.news].slice(0, 3);
      return this.news;
    },
    html(news) {
      if (!news.length) return '';
      return `<div class="panel rivals stack-sm">
        <span class="eyebrow">${icon('swords')} ${t('มีคนแซงคุณ!')}</span>
        ${news
          .slice(0, 3)
          .map(
            (n, i) => `<div class="row rival">
              <span><b>${nameOf(n.passer)}</b> ${t('แซง {name} ใน {mode}', { name: esc(n.member.name), mode: Stats.categoryLabel(n.category) })}
                <small class="muted">${t('จาก #{a} เป็น #{b}', { a: n.from, b: n.to })} · ${Stats.valueText(n.passer)}</small></span>
              <span class="spacer"></span>
              ${CLOUD ? '' : `<button class="btn small primary" type="button" data-rival="${i}">${icon('flame')} ${t('เอาคืน')}</button>`}
            </div>`,
          )
          .join('')}
        ${CLOUD ? `<p class="muted small">${t('ไปที่สนามแล้วเอาอันดับคืนมา!')}</p>` : ''}
      </div>`;
    },
  };
  // Each level's emblem: a shield in the level's colour (currentColor, from .lv-<tone>) with
  // a mark that grows with the level: 1, 2, 3 chevrons, a star, a gem, a crown with wings.
  const EMBLEM_MARKS = {
    rookie: '<path d="M15 21l9 6 9-6"/>',
    bronze: '<path d="M15 17l9 6 9-6M15 25l9 6 9-6"/>',
    silver: '<path d="M15 14l9 6 9-6M15 21l9 6 9-6M15 28l9 6 9-6"/>',
    gold: '<path class="em-fill" d="M24 12.5l3.3 6.8 7.4 1-5.4 5.2 1.3 7.4L24 29.4l-6.6 3.5 1.3-7.4-5.4-5.2 7.4-1z"/>',
    platinum: '<path class="em-fill" d="M16 19l4-6h8l4 6-8 14z"/><path d="M16 19h16M20 13l4 6 4-6M24 19v14"/>',
    legend:
      '<path class="em-fill" d="M15 30l-1.5-12 5.5 5 5-8 5 8 5.5-5L33 30z"/><path d="M15 34h18"/>' +
      '<path class="em-wing" d="M6 14c-4 6-3 14 3 19M42 14c4 6 3 14-3 19M3 20c0 5 2 9 5 11M45 20c0 5-2 9-5 11"/>',
  };
  const levelEmblem = (lv, cls = '') =>
    `<svg class="lv-emblem lv-${lv.tone} ${cls}" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path class="em-shield" d="M24 4l16 6v11c0 10.5-6.8 18.5-16 23-9.2-4.5-16-12.5-16-23V10z"/>
      <path class="em-shine" d="M24 8.5l12 4.5v3"/>
      ${EMBLEM_MARKS[lv.tone] ?? ''}</svg>`;
  // The level's name; with its small emblem unless the big one is already next to it.
  const levelChip = (lv, emblem = true) =>
    `<span class="level-chip lv-${lv.tone}">${emblem ? levelEmblem(lv, 'sm') : ''}${lv.name}</span>`;
  const levelBar = (lv) =>
    `<div class="level-bar"><i style="width:${lv.pct}%"></i></div><span class="muted small">${
      lv.next ? t('อีก {n} แต้มถึง {level}', { n: lv.toNext, level: lv.next.name }) : t('ระดับสูงสุดแล้ว')
    }</span>`;
  // Every level, the points it takes, and where this person stands (lv: their level, or
  // null for someone the page doesn't know). Levels count lifetime points: they never reset,
  // unlike the weekly and monthly boards.
  function levelLadderHtml(lv) {
    const L = Progress.LEVELS;
    const rows = L.map((l, i) => {
      const next = L[i + 1];
      const range = next ? t('{a}–{b} แต้ม', { a: l.min, b: next.min - 1 }) : t('{a} แต้มขึ้นไป', { a: l.min });
      let state = '';
      let cls = '';
      if (lv) {
        if (i < lv.idx) {
          state = `<span class="lad-state done">✓ ${t('ผ่านแล้ว')}</span>`;
          cls = 'done';
        } else if (i === lv.idx) {
          state = `<span class="lad-state here">${t('คุณอยู่ตรงนี้')} · <b class="num">${lv.points}</b></span>`;
          cls = 'here';
        } else state = `<span class="lad-state">${t('อีก {n} แต้ม', { n: l.min - lv.points })}</span>`;
      }
      return `<li class="${cls}"><span class="lad-badge">${levelEmblem(l, 'md')}${levelChip(l, false)}</span><span class="lad-range num">${range}</span>${state}
        ${cls === 'here' && lv.next ? `<div class="lad-bar">${levelBar(lv)}</div>` : ''}</li>`;
    }).join('');
    return `<ol class="level-ladder">${rows}</ol>
      <div class="lad-how stack-sm">
        <b>${t('เก็บแต้มยังไง')}</b>
        <ul class="lad-points">
          <li><b class="num">+10</b><span>${t('เล่นจบ 1 เกม')}</span></li>
          <li><b class="num">+15 / +10 / +6 / +3</b><span>${t('โบนัสเกรด S / A / B / C')}</span></li>
          <li><b class="num">+5</b><span>${t('ชนะดวล')}</span></li>
          <li><b class="num">20</b><span>${t('IPSC เคลียร์ครบทุกเป้า')}</span></li>
        </ul>
        <p class="muted small">${t('ระดับนับจากแต้มสะสมตลอดกาล ไม่รีเซ็ต ส่วนอันดับรายวัน/สัปดาห์/เดือนเริ่มนับใหม่ทุกรอบ · เกมที่หยุดก่อนหมดเวลาไม่ได้แต้ม')}</p>
      </div>`;
  }
  // Top of the ranking page, seen on arrival: how season points come (Stats.points), the
  // levels lifetime points lead to, and this phone's player on them. Open for the full ladder.
  const rankInfoHtml = (lv) => `<details class="panel rk-info">
      <summary>
        <div class="ri-row">
          <span class="ri-label">${icon('flame')} ${t('แต้มสะสม')}</span>
          <span class="ri-chips">
            <span class="pt">${t('จบเกม')} <b>+10</b></span>
            <span class="pt g-s">S <b>+15</b></span><span class="pt g-a">A <b>+10</b></span><span class="pt g-b">B <b>+6</b></span><span class="pt g-c">C <b>+3</b></span>
            <span class="pt duel">${t('ชนะดวล')} <b>+5</b></span>
            <span class="pt ipsc">IPSC <b>20</b></span>
          </span>
        </div>
        <div class="ri-row">
          <span class="ri-label">${icon('trophy')} ${t('ระดับ')}</span>
          <span class="ri-levels">${Progress.LEVELS.map(
            (l, i) => `<span class="${lv && lv.idx === i ? 'here' : ''}" title="${l.name}">${levelEmblem(l, 'md')}<em>${l.name}</em><small class="num">${l.min}</small></span>`,
          ).join('')}</span>
        </div>
        ${lv ? `<div class="ri-me">${levelChip(lv)}<span>${t('คุณมี {n} แต้ม', { n: lv.points })}</span>${levelBar(lv)}</div>` : ''}
        <span class="ri-more">${t('แตะดูรายละเอียด')} ›</span>
      </summary>
      ${levelLadderHtml(lv)}
    </details>`;
  // Folded: one row of every level with its points; open for the full ladder.
  const levelLadderBox = (lv, open = false) => `<details class="panel level-box" ${open ? 'open' : ''}>
      <summary><span class="lad-sum-title">${icon('trophy')} ${t('ระดับผู้เล่น')}</span>
        <span class="lad-strip">${Progress.LEVELS.map((l) => `<span>${levelEmblem(l, 'md')}${levelChip(l, false)}<small class="num">${l.min}</small></span>`).join('')}</span>
        <span class="lad-more muted small">${t('แตะดูว่าต้องได้กี่แต้ม')}</span></summary>
      ${levelLadderHtml(lv)}
    </details>`;
  const badgeHtml = (b, on = true) =>
    `<span class="badge-item ${on ? '' : 'locked'}" title="${esc(t(b.how))}"><span class="badge-ico">${b.icon}</span><b>${t(b.name)}</b><small>${t(b.how)}</small></span>`;

  // What a player of a finished game should aim for next: the person just above them on
  // this week's board, or the all-time record once they top the week. Their own best this
  // week counts, so they are never told to overtake themselves.
  function nextGoal(g, i) {
    if (g.ended !== 'finished' || g.test || !g.id) return null;
    const category = Stats.categoryOf(g);
    const me = { ...Stats.rowOf(g, g.players[i]), id: g.id };
    const key = Stats.who(me);
    const week = Stats.periodBoard(category, 'week');
    const mine = week.find((r) => Stats.who(r) === key);
    const best = mine && Stats.beats(mine, me) ? mine : me;
    const others = week.filter((r) => Stats.who(r) !== key);
    const rank = 1 + others.filter((r) => Stats.beats(r, best)).length;
    const timed = best.time_ms != null;
    const gap = (above) => (timed ? Stats.gap(best, above) : t('{n} แต้ม', { n: above.score - best.score + 1 }));
    if (rank > 1) {
      const above = others[rank - 2];
      return {
        above,
        text: t(timed ? 'เร็วขึ้นอีก {gap} จะแซง {name} ขึ้นอันดับ {rank} สัปดาห์นี้' : 'อีก {gap} จะแซง {name} ขึ้นอันดับ {rank} สัปดาห์นี้', {
          gap: gap(above),
          name: nameOf(above),
          rank: rank - 1,
        }),
      };
    }
    const record = Stats.board(category).find((r) => Stats.who(r) !== key);
    if (record && Stats.beats(record, best)) {
      return {
        above: record,
        text: t(timed ? 'อันดับ 1 สัปดาห์นี้! เร็วขึ้นอีก {gap} จะทำลายสถิติตลอดกาลของ {name}' : 'อันดับ 1 สัปดาห์นี้! อีก {gap} จะทำลายสถิติตลอดกาลของ {name}', {
          gap: gap(record),
          name: nameOf(record),
        }),
      };
    }
    return { above: null, text: phrases(t('คุณคือเจ้าของสถิติตลอดกาล 👑 รักษาไว้ให้ได้')) };
  }

  // The setup that plays a game again: same players, same rules.
  function replaySetup(g) {
    return {
      mode: g.mode === 'duel' ? 2 : g.mode === 'ipsc' ? IPSC : 1,
      names: g.players.map((p) => p.name),
      who: g.players.map((p) => (memberById(p.member) ? p.member : null)),
      ...(g.mode === 'ipsc' ? {} : { difficulty: DIFFICULTY_KEYS.indexOf(g.difficulty), duration: g.duration_s }),
    };
  }
  // "Play again · 150 THB": the price on the button, when the guns are already chosen.
  function replayPrice(g) {
    if (!pricingOn() || can(ROLE.director)) return '';
    const st = { ...S.setup, ...replaySetup(g) };
    const players = st.mode === 2 ? 2 : 1;
    if (gunList().length && st.guns.slice(0, players).some((x) => x < 0 || x == null)) return '';
    const q = quoteSetup(st);
    return q.total > 0 ? ` · ${baht(q.total)}` : '';
  }

  // ------------------------------------------------------------------ views: home

  Views.home = {
    html() {
      const active = gameActive();
      // What concerns this customer now comes first, above the logo: their game, their
      // payment, who just overtook them.
      return `
        <div class="home-alerts">
          ${active ? `<a class="btn primary huge block pulse" href="#play">${t('กลับไปที่เกม')}</a>` : ''}
          <div id="rivals"></div>
        </div>
        <section class="hero">
          <svg class="hero-reticle" viewBox="0 0 200 200" aria-hidden="true">
            <circle cx="100" cy="100" r="92" class="r1"/><circle cx="100" cy="100" r="64" class="r2"/><circle cx="100" cy="100" r="34" class="r3"/>
            <path d="M100 0v40M100 160v40M0 100h40M160 100h40" class="r2"/><circle cx="100" cy="100" r="6" class="dot"/>
          </svg>
          <span class="eyebrow">${icon('skull')} TARGET SHOOTING CHALLENGE</span>
          <h1 class="title">ZOMBIE<br><em>BLASTER</em></h1>
          <p class="tagline">${phrases(t('ไฟขึ้นตรงไหน ยิงตรงนั้น · ยิ่งไว ยิ่งแม่น ยิ่งขึ้นอันดับ'))}</p>
        </section>
        <div class="mode-grid">
          <button class="mode" data-mode="1" type="button">
            <span class="mode-badge">${icon('target')}</span>
            <span class="mode-text"><small>SOLO</small><b>${t('เล่นคนเดียว')}</b><span>${phrases(t('ยิงหุ่นทั้ง 2 ตัว เป้าขึ้นพร้อมกันได้ 2 จุด'))}</span>${modeMeta(1)}</span>
            ${icon('chevron', 'go')}
          </button>
          <button class="mode duel" data-mode="2" type="button">
            <span class="mode-badge">${icon('swords')}</span>
            <span class="mode-text"><small>VERSUS</small><b>${t('ดวล 2 คน')}</b><span>${phrases(t('คนละหุ่น เป้าขึ้นพร้อมกัน จุดเดียวกัน ใครแต้มสูงกว่าชนะ'))}</span>${modeMeta(2)}</span>
            ${icon('chevron', 'go')}
          </button>
          <button class="mode ipsc" data-mode="${IPSC}" type="button">
            <span class="mode-badge">${icon('clock')}</span>
            <span class="mode-text"><small>SPORT</small><b>IPSC test speed</b><span>${phrases(t('ไฟติดทุกจุดพร้อมกัน ยิงโดน 2 นัดไฟดับ · จับเวลาทุกนัด · ใครเร็วสุดขึ้นอันดับ'))}</span>${modeMeta(IPSC)}</span>
            ${icon('chevron', 'go')}
          </button>
        </div>
        <p class="hint status-pill" id="node-hint"></p>
        <div id="how-to-box">${CLOUD ? '' : howToHtml()}</div>
        <div id="home-record">${loading()}</div>
        <div class="links">
          ${Install.available() ? `<button class="btn ghost small" type="button" id="install-icon">${t('เพิ่มไอคอนลงหน้าจอ')}</button>` : ''}
          <a class="btn ghost small" href="#admin">${t('ผู้ดูแลระบบ')}</a>
        </div>`;
    },
    // The price list arrives with the hub's hello: fill in what depends on it.
    refreshMeta() {
      $$('.mode[data-mode]').forEach((b) => {
        const meta = $('.mode-meta', b);
        if (meta) meta.outerHTML = modeMeta(Number(b.dataset.mode));
      });
      const how = $('#how-to-box');
      if (how && !CLOUD) how.innerHTML = howToHtml();
    },
    async mount(root) {
      $('#install-icon', root)?.addEventListener('click', () => Install.run());
      $$('.mode', root).forEach((b) =>
        b.addEventListener('click', () => {
          S.setup.mode = Number(b.dataset.mode);
          S.challenge = null;
          go('setup');
        }),
      );
      updateStartAvailability();
      await Stats.load();
      if (route() !== 'home') return;
      const news = Rivals.check();
      const rivals = $('#rivals', root);
      rivals.innerHTML = Rivals.html(news);
      rivals.addEventListener('click', (ev) => {
        const i = ev.target.closest('[data-rival]')?.dataset.rival;
        if (i != null) setChallenge(news[Number(i)].passer);
      });
      const cats = Stats.categories();
      const category = cats.includes(currentCategory()) ? currentCategory() : cats[0];
      const box = $('#home-record', root);
      if (!category) {
        box.innerHTML = `<div class="panel record-panel"><b>${t('ยังไม่มีสถิติ')}</b><p class="muted">${t('เล่นเกมแรกแล้วชื่อคุณจะขึ้นเป็นอันดับ 1')}</p></div>`;
        return;
      }
      // This week's board: a fresh start every Monday. All time until someone plays this week.
      const week = Stats.periodBoard(category, 'week');
      const period = week.length ? 'week' : 'all';
      const top = (week.length ? week : Stats.periodBoard(category, 'all')).slice(0, 3);
      box.innerHTML = `
        <div class="panel record-panel">
          <div class="row"><span class="eyebrow">TOP 3 · ${periodName(period)}</span><span class="spacer"></span><span class="muted small">${Stats.categoryLabel(category)}</span></div>
          <ol class="mini-board">${top
            .map((r, i) => `<li><a href="#game/${r.id}">${rankChip(i + 1)}<span class="nm">${nameOf(r)}</span><b class="num">${Stats.value(r)}</b></a></li>`)
            .join('')}</ol>
          <div class="row">
            <button class="btn primary" type="button" id="beat-top">${icon('flame')} ${t('ท้าชิงอันดับ 1')}</button>
            <a class="btn ghost" href="#ranking">${t('ดูอันดับทั้งหมด')}</a>
          </div>
        </div>`;
      $('#beat-top', root).addEventListener('click', () => setChallenge(top[0]));
    },
  };

  // Under each mode on the home page: who plays, how long, and the lowest price.
  // Home: this phone's open order as a small ticket (what, how much, where it stands) that
  // leads back to the pay page. Empty when there is none.
  function orderNotice() {
    const o = myOrder();
    if (!o) return '';
    const ico = o.mode === IPSC ? 'clock' : o.mode === 2 ? 'swords' : 'target';
    const what = o.mode === IPSC ? modeName(o.mode) : `${modeName(o.mode)} · ${t('{s} วิ', { s: o.duration_s })}`;
    return `<a class="order-ticket ${o.paid ? 'paid' : 'due'}" href="#pay">
        <span class="ot-ico">${icon(ico)}</span>
        <span class="ot-text">
          <span class="ot-state"><i></i>${o.paid ? t('จ่ายแล้ว · รอพนักงานเริ่มเกม') : t('รอชำระเงิน')}</span>
          <b>${what}</b>
        </span>
        <span class="ot-go"><b class="num">${baht(o.total)}</b><small>${o.paid ? t('ดูรายการ') : t('ไปจ่าย')} ›</small></span>
      </a>`;
  }

  function modeMeta(mode) {
    const p = pricingOn() ? pricing() : null;
    const durs = durationsOffered();
    const bits = [];
    if (mode === IPSC) {
      bits.push(t('1 คน'), t('จับเวลา'));
      if (p?.ipsc_price) bits.push(t('{p}/รอบ', { p: baht(p.ipsc_price) }));
    } else {
      bits.push(mode === 2 ? t('2 คน') : t('1 คน'), t('{a}–{b} วิ', { a: Math.min(...durs), b: Math.max(...durs) }));
      const prices = (p?.guns ?? []).flatMap((g) => g.prices ?? []).filter((v) => v > 0);
      if (prices.length) bits.push(t(mode === 2 ? 'เริ่มคนละ {p}' : 'เริ่ม {p}', { p: baht(Math.min(...prices)) }));
    }
    return `<em class="mode-meta">${bits.map(esc).join(' · ')}</em>`;
  }

  // First time at the range: the whole visit in three steps.
  function howToHtml() {
    const items = [
      ['target', t('เลือกโหมด ปืน และเวลา')],
      pricingOn() ? ['store', t('จ่ายเงินกับพนักงาน')] : ['user-round', t('ใส่ชื่อผู้เล่น')],
      ['crosshair', t('ยิงหัวหุ่นเมื่อพร้อม แล้วลุย!')],
    ];
    return `<ol class="how-to" aria-label="${t('วิธีเล่น')}">${items
      .map(([ic, text], i) => `<li><span class="how-no">${i + 1}</span>${icon(ic)}<span>${text}</span></li>`)
      .join('')}</ol>`;
  }

  function updateStartAvailability() {
    const hint = $('#node-hint');
    const duel = route() === 'setup' && S.setup.mode === 2;
    const reason = CLOUD
      ? t('หน้านี้ดูสดอย่างเดียว เริ่มเกมได้ที่สนาม')
      : !S.connected
      ? t('ยังไม่ได้เชื่อมต่อ hub')
      : S.busy === 'updating'
        ? t('กำลังอัปเดตระบบ')
      : S.busy === 'tuning'
        ? t('กำลังจูนเซนเซอร์อยู่')
        : (duel ? !allOnline() : onlineIds().length === 0)
          ? t('รอหุ่น {ids} เชื่อมต่อ…', { ids: offlineIds().join(', ') || '1, 2' })
          : gameActive()
            ? t('มีเกมกำลังเล่นอยู่')
            : '';
    if (hint) {
      // Solo runs on the mannequins that are online; say which one is sitting out.
      hint.textContent =
        reason ||
        (allOnline()
          ? t('หุ่นทั้ง 2 ตัวพร้อมแล้ว')
          : t('เล่นคนเดียวได้ด้วยหุ่น {ids} (หุ่น {off} ไม่ออนไลน์)', { ids: onlineIds().join(', '), off: offlineIds().join(', ') }));
      hint.classList.toggle('ok', !reason && allOnline());
    }
    const start = $('#start-btn');
    if (start) {
      start.disabled = Boolean(reason);
      $('#start-why').textContent = reason;
    }
    const ipscTargets = $('#ipsc-targets');
    if (ipscTargets) ipscTargets.textContent = ipscTargetsText();
  }

  // IPSC setup: the targets a run will light, on the mannequins online now (the same
  // count the hub will use, so it picks the board the run will rank on).
  function ipscTargetCount() {
    return onlineIds().reduce((n, id) => n + bits(laneZones(id - 1)), 0);
  }
  function ipscTargetsText() {
    const lanes = onlineIds().map((id) => id - 1);
    if (!lanes.length) return '';
    const targets = ipscTargetCount();
    return t('{n} เป้า · {shots} นัด · หุ่น {ids}', { n: targets, shots: targets * 2, ids: lanes.map((l) => l + 1).join(', ') });
  }

  // ------------------------------------------------------------------ views: setup

  Views.setup = {
    html() {
      const st = S.setup;
      const ipsc = st.mode === IPSC;
      const diff = S.hello?.game?.difficulty ?? [];
      const guns = gunList();
      const owner = pricingOn() && can(ROLE.director);
      const free = owner && Boolean(st.free);
      const paid = pricingOn() && !free;
      const offered = durationsOffered();
      if (!offered.includes(st.duration)) st.duration = offered.includes(60) ? 60 : offered[0];
      if (!paid || ipsc) st.trial = false;
      const ownerPanel = owner
        ? `<div class="tw:grid tw:gap-1 tw:rounded-app tw:border tw:border-gold/45 tw:bg-panel tw:p-4">
            <label class="toggle tw:text-gold"><input type="checkbox" id="free-play" ${free ? 'checked' : ''}> ${icon('crown')} ${t('เล่นฟรี ไม่คิดเงิน (เจ้าของ)')}</label>
            <p class="muted small tw:m-0">${free ? t('เริ่มเกมได้ทันที ไม่ผ่านหน้าชำระเงิน บันทึกในประวัติว่าเล่นฟรี') : t('ปิดอยู่: คิดเงินตามปกติ')}</p>
          </div>`
        : '';
      st.guns = st.guns.map((g) => (g >= 0 && g < guns.length ? g : -1));
      const players = st.mode === 2 ? 2 : 1;
      // Choosing a gun never changes time or score; it sets the price and goes in the history.
      const gunSpecText = (g) =>
        [t(GUN_KINDS[g.kind] ?? ''), t(GUN_POWERS[g.power] ?? ''), g.mag_rounds ? t('แม็ก {n} นัด', { n: g.mag_rounds }) : '']
          .filter(Boolean)
          .join(' · ');
      const gunChips = (i) =>
        guns.length
          ? `<span class="field-title gun-title">${t('เลือกปืน')}</span>
             <div class="chips gun-chips" data-player="${i}">${guns
               .map(
                 (g, gi) => `<button class="chip gun" type="button" data-v="${gi}" aria-pressed="${st.guns[i] === gi}">
                   <span class="gc-check" aria-hidden="true">✓</span>
                   <b>${esc(g.name)}</b><small>${esc(gunSpecText(g))}</small>${g.note ? `<small class="gc-note">${esc(g.note)}</small>` : ''}
                   ${paid ? `<span class="gc-price num" data-gun="${gi}"></span>` : ''}</button>`,
               )
               .join('')}</div><p class="gun-hint small" data-player="${i}" hidden></p>`
          : '';
      st.who = st.who.map((w) => (memberById(w) ? w : null));
      // A guest types a name; a member signs in once and this phone remembers them.
      const nameField = (i) => {
        const m = memberById(st.who[i]);
        const title = st.mode === 2 ? t('ผู้เล่น {n} · หุ่น {n}', { n: i + 1 }) : t('ผู้เล่น');
        const others = S.members.filter((k) => !st.who.includes(k.id));
        const body = m
          ? `<div class="member-on"><span>⭐ <b>${esc(m.name)}</b> <small class="muted num">${esc(memberNo(m))}</small> <small class="muted">${t('สมาชิก · บันทึกประวัติให้')}</small></span>
               <button class="btn ghost small" type="button" data-act="guest" data-slot="${i}">${t('เปลี่ยน')}</button></div>`
          : `<div class="name-box">
               <input type="text" id="name-${i}" class="name-input" data-slot="${i}" maxlength="16" autocomplete="off"
                 role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="name-suggest-${i}"
                 value="${esc(st.names[i] ?? '')}" placeholder="${t('ชื่อผู้เล่น (บังคับ ขึ้นในตารางอันดับ)')}">
               <div class="name-suggest" id="name-suggest-${i}" role="listbox" aria-label="${t('สมาชิกที่ชื่อตรงกับที่พิมพ์')}" hidden></div>
             </div>
             <p class="small name-taken" id="name-taken-${i}" hidden></p>
             ${
               others.length
                 ? `<div class="chips compact">${others
                     .map((k) => `<button class="chip member" type="button" data-act="use" data-slot="${i}" data-member="${k.id}">⭐ ${esc(k.name)}</button>`)
                     .join('')}</div>`
                 : ''
             }
             <div class="member-actions small">
               <span>⭐</span>
               <button class="link-btn" type="button" data-act="login" data-slot="${i}">${t('เข้าสู่ระบบสมาชิก')}</button>
               <span class="muted">·</span>
               <button class="link-btn" type="button" data-act="register" data-slot="${i}">${t('สมัครสมาชิก')}</button>
               <span class="muted">${t('(ไม่บังคับ เก็บประวัติให้)')}</span>
             </div>
             <div class="member-form stack" id="member-form-${i}" hidden></div>`;
        return `<div class="player-slot stack">${st.mode === 2 ? `<span class="field-title">${title}</span>` : ''}${body}${gunChips(i)}</div>`;
      };
      const title = ipsc ? 'IPSC test speed' : st.mode === 2 ? t('ดวล 2 คน') : t('เล่นคนเดียว');
      // IPSC has no play time or level: it runs until every target is out.
      const rulesPanel = ipsc
        ? `<div class="panel stack ipsc-rules">
            <h2 class="sec"><i class="sec-no">2</i>${t('กติกา')}</h2>
            <ol class="rules">
              <li>${t('กด START แล้วฟังคำสั่ง Shooter → Are you ready → Stand by จากนั้นเสียงบี๊บยาว ไฟจะติดพร้อมกันทุกจุดที่เปิดใช้ และเริ่มจับเวลาทันที')}</li>
              <li>${t('ยิงโดน 2 นัดในเป้าเดียวกัน ไฟเป้านั้นจึงดับ')}</li>
              <li>${t('จบเมื่อเป้าสุดท้ายดับ แล้วสรุปเวลารวม และเวลาห่างของแต่ละนัด แต่ละเป้า')}</li>
              <li>${t('ยิ่งเร็วยิ่งขึ้นอันดับ (เทียบกับรอบที่มีจำนวนเป้าเท่ากัน)')}</li>
            </ol>
            <p class="hint"><b id="ipsc-targets"></b></p>
            <p class="record-line" id="record-line"></p>
          </div>`
        : `<div class="panel stack">
            <h2 class="sec"><i class="sec-no">2</i>${t('เวลาเกม')}</h2>
            <div class="chips dur-chips" id="durations">
              ${offered
                .map(
                  (d) =>
                    `<button class="chip" type="button" data-v="${d}" aria-pressed="${!st.trial && d === st.duration}"><b>${t('{s} วิ', { s: d })}</b>${
                      paid ? `<small class="dur-price" data-d="${d}"></small>` : ''
                    }</button>`,
                )
                .join('')}
              ${
                paid
                  ? `<button class="chip trial" type="button" id="trial-chip" aria-pressed="${st.trial}"><b>${t('ทดลองเล่น {s} วิ', { s: pricing().trial_s })}</b><small class="dur-price" data-d="trial"></small></button>`
                  : ''
              }
            </div>
          </div>
          <div class="panel stack">
            <h2 class="sec"><i class="sec-no">3</i>${t('ความยาก')}</h2>
            <div class="chips diff-cards" id="difficulty">
              ${DIFFICULTY.map(
                (label, i) =>
                  `<button class="chip diff-${i}" type="button" data-v="${i}" aria-pressed="${i === st.difficulty}"><b>${t(label)}</b>${
                    diff[i] ? `<small id="diff-info-${i}"></small>` : ''
                  }</button>`,
              ).join('')}
            </div>
            <p class="record-line" id="record-line"></p>
          </div>`;
      return `
        <a class="back-link" href="#home"><span aria-hidden="true">‹</span> ${t('เลือกโหมดอื่น')}</a>
        <h1 class="page-title">${title}</h1>
        ${paid ? steps(1) : ''}
        <div class="stack">
          <div id="challenge-box"></div>
          ${ownerPanel}
          <div class="panel stack" id="players-panel">
            <h2 class="sec"><i class="sec-no">1</i>${guns.length ? t('ผู้เล่นและปืน') : t('ผู้เล่น')}</h2>
            ${Array.from({ length: players }, (_, i) => nameField(i)).join('<hr class="sep">')}
          </div>
          ${rulesPanel}
          ${
            paid
              ? `<div class="panel stack price-panel">
            <h2>${t('สรุปราคา')}</h2>
            <div id="price-lines"></div>
            <p class="muted small">${t('จ่ายเงินที่หน้าถัดไป เมื่อพนักงานยืนยันรับเงิน ปุ่ม START จะขึ้นให้กด')}</p>
          </div>`
              : ''
          }
          <div class="setup-bar" id="setup-bar">
            <div class="sb-sum">
              <b class="num" id="sb-total"></b>
              <small id="sb-what"></small>
              <small class="sb-why" id="start-why"></small>
            </div>
            <button class="btn primary" id="start-btn" type="button">${paid ? t('ไปหน้าชำระเงิน') : free ? `START · ${t('ฟรี')}` : 'START'} ${icon('chevron')}</button>
          </div>
        </div>`;
    },
    // What each level gives for the chosen play time, so the customer sees it before paying.
    // Under each player's gun: how much to load for this game and how often to change mags.
    showGunHints(root) {
      const st = S.setup;
      const ipsc = st.mode === IPSC;
      const guns = gunList();
      const targets = ipsc ? ipscTargetCount() : targetCount(st.difficulty, st.trial ? pricing()?.trial_s ?? st.duration : st.duration);
      $$('.gun-hint', root).forEach((el) => {
        const plan = ammoPlan(guns[st.guns[Number(el.dataset.player)]], targets, ipsc);
        el.innerHTML = plan ? `${icon('target')} ${ammoText(plan)}` : '';
        el.hidden = !plan;
      });
    },
    showTargets(root) {
      const st = S.setup;
      if (st.mode === IPSC) return;
      const seconds = st.trial ? pricing().trial_s : st.duration;
      const diff = S.hello?.game?.difficulty ?? [];
      diff.forEach((d, i) => {
        const el = $(`#diff-info-${i}`, root);
        // Hard lights at random (a hub from before that sends no hard_random: its fixed time).
        const hr = i === HARD ? S.hello?.game?.hard_random : null;
        if (el) {
          const facts = [t('{n} เป้า', { n: targetCount(i, seconds) })];
          if (hr) {
            facts.push(t('ไฟสุ่ม {a}–{b} วิ', { a: secs(hr.min_ms), b: secs(hr.max_ms) }));
            if (hr.pair_pct > 0) facts.push(t('ติดพร้อมกัน 2 ดวง'));
          } else {
            facts.push(t('ไฟติด {s} วิ', { s: secs(d.active_ms) }));
          }
          el.innerHTML = facts.map((f) => `<span>${esc(f)}</span>`).join('');
        }
      });
    },
    mount(root) {
      const refresh = () => {
        this.showTargets(root);
        this.refreshRecord(root);
        this.showGunHints(root);
        this.refreshBar(root);
      };
      this.showGunHints(root);
      const pick = (groupId, key) =>
        $(`#${groupId}`, root)?.addEventListener('click', (ev) => {
          const chip = ev.target.closest('.chip');
          if (!chip) return;
          S.setup[key] = Number(chip.dataset.v);
          $$(`#${groupId} .chip`, root).forEach((c) => c.setAttribute('aria-pressed', String(c === chip)));
          refresh();
        });
      $('#durations', root)?.addEventListener('click', (ev) => {
        const chip = ev.target.closest('.chip');
        if (!chip) return;
        if (chip.id === 'trial-chip') {
          S.setup.trial = true;
        } else {
          S.setup.trial = false;
          S.setup.duration = Number(chip.dataset.v);
        }
        $$('#durations .chip', root).forEach((c) => c.setAttribute('aria-pressed', String(c === chip)));
        refresh();
      });
      pick('difficulty', 'difficulty');
      $$('.gun-chips', root).forEach((box) =>
        box.addEventListener('click', (ev) => {
          const chip = ev.target.closest('.chip');
          if (!chip) return;
          S.setup.guns[Number(box.dataset.player)] = Number(chip.dataset.v);
          $$('.chip', box).forEach((c) => c.setAttribute('aria-pressed', String(c === chip)));
          refresh();
        }),
      );
      $('#start-btn', root).addEventListener('click', startGame);
      $('#free-play', root)?.addEventListener('change', (ev) => {
        S.setup.free = ev.target.checked;
        render();
      });
      const panel = $('#players-panel', root);
      panel.addEventListener('input', (ev) => {
        if (!ev.target.classList.contains('name-input')) return;
        S.setup.names[Number(ev.target.dataset.slot)] = ev.target.value;
        this.checkName(ev.target);
        this.askSuggest(ev.target);
      });
      panel.addEventListener('keydown', (ev) => ev.target.classList.contains('name-input') && this.onSuggestKey(ev));
      // Pressing a suggestion must not blur the box first: that would close the list.
      panel.addEventListener('mousedown', (ev) => ev.target.closest('.name-suggest') && ev.preventDefault());
      panel.addEventListener('focusout', (ev) => ev.target.classList.contains('name-input') && this.closeSuggest(ev.target));
      $$('.name-input', root).forEach((el) => this.checkName(el));
      panel.addEventListener('click', (ev) => this.onMemberClick(ev, root));
      $('#challenge-box', root).addEventListener('click', (ev) => {
        if (ev.target.id !== 'drop-challenge') return;
        S.challenge = null;
        refresh();
      });
      updateStartAvailability();
      this.refreshPrice(root);
      this.showTargets(root);
      this.refreshBar(root);
      Stats.load().then(() => {
        refresh();
        $$('.name-input', root).forEach((el) => this.checkName(el));
      });
    },
    onMemberClick(ev, root) {
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      const slot = Number(btn.dataset.slot);
      const st = S.setup;
      const form = $(`#member-form-${slot}`, root);
      const act = btn.dataset.act;
      if (act === 'use') {
        st.who[slot] = Number(btn.dataset.member);
        render();
      } else if (act === 'pick') {
        // A suggested member: signed in on this phone plays right away, else their PIN first.
        const id = Number(btn.dataset.member);
        if (memberById(id)) {
          st.who[slot] = id;
          return render();
        }
        const input = $(`#name-${slot}`, root);
        input.value = btn.dataset.name;
        st.names[slot] = btn.dataset.name;
        this.closeSuggest(input);
        this.checkName(input);
        $(`[data-act="login"][data-slot="${slot}"]`, root).click();
        $('.m-pin', form).focus();
      } else if (act === 'guest') {
        st.who[slot] = null;
        render();
      } else if (act === 'login') {
        form.hidden = false;
        form.innerHTML = `
          <input type="text" class="m-name" maxlength="16" autocomplete="off" placeholder="${t('ชื่อสมาชิก')}" value="${esc(st.names[slot] ?? '')}">
          <input type="password" class="m-pin" inputmode="numeric" maxlength="4" autocomplete="off" placeholder="PIN 4 ${t('หลัก')}">
          <button class="btn primary small" type="button" data-act="do-login" data-slot="${slot}">${t('เข้าสู่ระบบ')}</button>`;
        $('.m-name', form).focus();
      } else if (act === 'register') {
        form.hidden = false;
        form.innerHTML = `
          <input type="text" class="m-name" maxlength="16" autocomplete="off" placeholder="${t('ชื่อสมาชิก (ขึ้นในตารางอันดับ)')}" value="${esc(st.names[slot] ?? '')}">
          <input type="password" class="m-pin" inputmode="numeric" maxlength="4" autocomplete="off" placeholder="${t('ตั้ง PIN 4 หลัก')}">
          <input type="password" class="m-pin2" inputmode="numeric" maxlength="4" autocomplete="off" placeholder="${t('ใส่ PIN อีกครั้ง')}">
          <input type="text" class="m-last4" inputmode="numeric" maxlength="4" autocomplete="off" placeholder="${t('4 หลักท้ายเบอร์มือถือ (ไม่บังคับ ใช้ตอนลืม PIN)')}">
          <label class="toggle small"><input type="checkbox" class="m-consent">
            ${t('ยินยอมให้ร้านเก็บชื่อ, PIN (แบบเข้ารหัส) และ 4 หลักท้ายเบอร์ (ถ้ากรอก) เพื่อบันทึกประวัติการเล่นของฉัน ลบบัญชีได้ทุกเมื่อที่หน้าประวัติของฉัน')}</label>
          <button class="btn primary small" type="button" data-act="do-register" data-slot="${slot}">${t('สมัครสมาชิก')}</button>`;
        $('.m-name', form).focus();
      } else if (act === 'do-login' || act === 'do-register') {
        const name = $('.m-name', form).value.trim();
        const pin = $('.m-pin', form).value.trim();
        if (!name) return toast(t('กรอกชื่อสมาชิก'), 'bad');
        if (!/^\d{4}$/.test(pin)) return toast(t('PIN ต้องเป็นตัวเลข 4 หลัก'), 'bad');
        S.memberSlot = slot;
        if (act === 'do-login') return send({ t: 'member_login', name, pin });
        if ($('.m-pin2', form).value.trim() !== pin) {
          S.memberSlot = null;
          return toast(t('PIN ทั้งสองช่องไม่ตรงกัน'), 'bad');
        }
        const last4 = $('.m-last4', form).value.trim();
        if (last4 && !/^\d{4}$/.test(last4)) {
          S.memberSlot = null;
          return toast(t('เบอร์ต้องเป็นตัวเลข 4 หลักท้าย หรือเว้นว่าง'), 'bad');
        }
        send({ t: 'member_register', name, pin, last4, consent: $('.m-consent', form).checked });
      }
    },
    refreshRecord(root) {
      if (route() !== 'setup') return;
      this.refreshPrice(root);
      const category = currentCategory();
      const top = Stats.board(category)[0];
      $('#record-line', root).innerHTML = top
        ? t('🏆 สถิติโหมดนี้: <b>{score}</b> โดย {name}', { score: Stats.valueText(top), name: nameOf(top) })
        : t('ยังไม่มีใครเล่นโหมดนี้ เล่นก่อนได้อันดับ 1 ทันที');
      const c = S.challenge;
      const goal = c && c.time_ms != null ? t('ทำเวลาให้เร็วกว่า {time}', { time: fmtSplit(c.time_ms) }) : c ? t('ทำให้ได้มากกว่า {score} แต้ม', { score: c.score }) : '';
      $('#challenge-box', root).innerHTML =
        c && c.category === category
          ? `<div class="panel challenge-panel"><span class="eyebrow">${icon('flame')} CHALLENGE</span>
               <b>${goal}</b><span class="muted">${t('สถิติของ {name}', { name: nameOf(c) })}</span>
               <button class="btn ghost small" type="button" id="drop-challenge">${t('ยกเลิกการท้าทาย')}</button></div>`
          : '';
    },
  };

  // A guest typing a member's name: still allowed (it is only a name), but say that this
  // game will count as a guest's, and that signing in is how it counts for the member.
  Views.setup.checkName = function (input) {
    const out = $(`#name-taken-${input.dataset.slot}`);
    if (!out) return;
    const key = Stats.nameKey({ name: input.value });
    const taken = Boolean(input.value.trim()) && Stats.entries().some((r) => r.member && Stats.nameKey(r) === key);
    out.hidden = !taken;
    out.textContent = taken
      ? t('ชื่อนี้เป็นของสมาชิก ⭐ ถ้าเป็นคุณ กด "เข้าสู่ระบบสมาชิก" เกมนี้จะได้นับในอันดับและประวัติของคุณ ถ้าเล่นแบบแขก จะขึ้นเป็นคนละคน')
      : '';
  };

  // Member names under the box while typing. The hub looks them up (it has everyone, also
  // members who never played); an answer to older text is dropped.
  Views.setup.askSuggest = function (input) {
    clearTimeout(this.suggestTimer);
    const q = input.value.trim();
    if (!q || CLOUD || !S.connected || VersionLock.active()) return this.closeSuggest(input);
    this.suggestTimer = setTimeout(() => {
      this.suggestSlot = Number(input.dataset.slot);
      send({ t: 'member_suggest', q });
    }, 200);
  };
  Views.setup.onSuggest = function (m) {
    const slot = this.suggestSlot;
    const input = $(`#name-${slot}`);
    if (!input || document.activeElement !== input || input.value.trim() !== m.q) return;
    // Not the member already playing in the other slot.
    const list = (m.members ?? []).filter((k) => !S.setup.who.includes(k.id));
    if (!list.length) return this.closeSuggest(input);
    const box = $(`#name-suggest-${slot}`);
    box.innerHTML = list
      .map(
        (k, i) => `<button type="button" role="option" id="name-opt-${slot}-${i}" tabindex="-1" aria-selected="false" data-act="pick" data-slot="${slot}"
          data-member="${k.id}" data-name="${esc(k.name)}"><b>⭐ ${esc(k.name)}</b><small>${memberById(k.id) ? t('แตะเพื่อเลือก') : t('แตะแล้วใส่ PIN')}</small></button>`,
      )
      .join('');
    box.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    input.removeAttribute('aria-activedescendant');
  };
  Views.setup.closeSuggest = function (input) {
    clearTimeout(this.suggestTimer);
    const box = $(`#name-suggest-${input.dataset.slot}`);
    if (box) box.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  };
  Views.setup.onSuggestKey = function (ev) {
    const input = ev.target;
    const box = $(`#name-suggest-${input.dataset.slot}`);
    if (!box || box.hidden || ev.isComposing) return;
    const options = $$('button', box);
    const at = options.findIndex((o) => o.classList.contains('on'));
    if (ev.key === 'Escape') {
      this.closeSuggest(input);
    } else if (ev.key === 'Enter' && at >= 0) {
      ev.preventDefault();
      options[at].click();
    } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const down = ev.key === 'ArrowDown';
      const next = at < 0 ? (down ? 0 : options.length - 1) : (at + (down ? 1 : -1) + options.length) % options.length;
      options.forEach((o, i) => {
        o.classList.toggle('on', i === next);
        o.setAttribute('aria-selected', String(i === next));
      });
      input.setAttribute('aria-activedescendant', options[next].id);
      options[next].scrollIntoView({ block: 'nearest' });
    }
  };

  // What the setup screen would cost, per player and in total (the hub prices it again).
  function quoteSetup(st = S.setup) {
    const p = pricing();
    const players = st.mode === 2 ? 2 : 1;
    const column = p.durations_s.indexOf(st.duration);
    const lines = [];
    let total = 0;
    const ipsc = st.mode === IPSC;
    for (let i = 0; i < players; i++) {
      const gun = p.guns[st.guns[i]];
      // IPSC: one price per player whatever the gun (the gun still goes in the history).
      const price = ipsc ? p.ipsc_price ?? 0 : st.trial ? p.trial_price : gun && column >= 0 ? gun.prices[column] ?? 0 : 0;
      total += price;
      lines.push({ gun, price });
    }
    return { seconds: st.trial ? p.trial_s : st.duration, lines, total, players, ipsc };
  }

  Views.setup.refreshPrice = function (root) {
    const box = $('#price-lines', root);
    if (!box || !pricingOn()) return;
    const q = quoteSetup();
    const what = q.ipsc ? t('IPSC 1 รอบ') : S.setup.trial ? t('ทดลองเล่น {s} วิ', { s: q.seconds }) : t('{s} วิ', { s: q.seconds });
    box.innerHTML = `<ul class="price-lines">${q.lines
      .map(
        (l, i) => `<li><span>${q.players > 1 ? `${t('ผู้เล่น {n}', { n: i + 1 })} · ` : ''}${
          l.gun ? esc(l.gun.name) : `<em class="muted">${t('ยังไม่ได้เลือกปืน')}</em>`
        } · ${what}</span><b class="num">${baht(l.price)}</b></li>`,
      )
      .join('')}</ul><div class="price-total"><span>${t('รวม')}</span><b class="num">${baht(q.total)}</b></div>`;
    // Each gun card: what that gun costs for the play time picked.
    const p = pricing();
    const column = p.durations_s.indexOf(S.setup.duration);
    const gunPrice = (g) => (q.ipsc ? p.ipsc_price ?? 0 : S.setup.trial ? p.trial_price : column >= 0 ? g.prices[column] ?? 0 : 0);
    $$('.gc-price', root).forEach((el) => {
      const g = p.guns[Number(el.dataset.gun)];
      el.textContent = g ? baht(gunPrice(g)) : '';
    });
    // Each play time: the total for the guns picked, or the lowest it can be.
    $$('.dur-price', root).forEach((el) => {
      const d = el.dataset.d;
      const col = d === 'trial' ? -1 : p.durations_s.indexOf(Number(d));
      const per = (gi) => {
        if (d === 'trial') return p.trial_price ?? 0;
        const g = p.guns[gi];
        return g ? g.prices[col] ?? 0 : null;
      };
      const chosen = Array.from({ length: q.players }, (_, i) => per(S.setup.guns[i]));
      if (chosen.every((v) => v != null)) {
        el.textContent = baht(chosen.reduce((a, b) => a + b, 0));
      } else {
        const cheapest = Math.min(...p.guns.map((g) => g.prices[col] ?? Infinity));
        el.textContent = Number.isFinite(cheapest) ? t('จาก {p}', { p: baht(cheapest * q.players) }) : '';
      }
    });
  };

  // The bar that stays at the bottom: the total (or what will be played) next to the button.
  Views.setup.refreshBar = function (root) {
    const st = S.setup;
    const total = $('#sb-total', root);
    if (!total) return;
    const free = pricingOn() && can(ROLE.director) && Boolean(st.free);
    const paid = pricingOn() && !free;
    const ipsc = st.mode === IPSC;
    const players = st.mode === 2 ? 2 : 1;
    const seconds = st.trial && paid ? pricing().trial_s : st.duration;
    const what = ipsc ? ipscTargetsText() || 'IPSC' : `${t('{s} วิ', { s: seconds })} · ${t(DIFFICULTY[st.difficulty] ?? '')}`;
    const missingGun = gunList().length > 0 && st.guns.slice(0, players).some((g) => g < 0);
    if (paid) {
      const q = quoteSetup();
      total.textContent = missingGun ? t('เลือกปืนก่อน') : baht(q.total);
      total.classList.toggle('muted', missingGun);
    } else {
      total.textContent = free ? t('เล่นฟรี') : players === 2 ? t('ดวล 2 คน') : ipsc ? 'IPSC' : t('เล่นคนเดียว');
      total.classList.remove('muted');
    }
    $('#sb-what', root).textContent = what;
  };

  // Shows the customer which field is missing: scroll to it and shake it.
  function flagInvalid(el) {
    if (!el) return;
    el.classList.remove('invalid');
    void el.offsetWidth;
    el.classList.add('invalid');
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (el.tagName === 'INPUT') el.focus({ preventScroll: true });
    setTimeout(() => el.classList.remove('invalid'), 2500);
  }

  function startGame() {
    const st = S.setup;
    for (let i = 0; i < 2; i++) {
      const input = $(`#name-${i}`);
      if (input) st.names[i] = input.value.trim();
    }
    const players = st.mode === 2 ? 2 : 1;
    // Each player: a member this phone signed in ({ member, token }), or a guest name.
    const who = Array.from({ length: players }, (_, i) => {
      const m = memberById(st.who[i]);
      return m ? { member: m.id, token: m.token } : (st.names[i] ?? '').trim();
    });
    if (who.some((p) => p === '')) {
      flagInvalid($(`#name-${who.indexOf('')}`));
      toast(t('กรอกชื่อผู้เล่นก่อนเริ่มเกม'), 'bad');
      return;
    }
    const guns = gunList().length ? st.guns.slice(0, players) : [];
    if (guns.some((g) => g < 0)) {
      flagInvalid($(`.gun-chips[data-player="${guns.findIndex((g) => g < 0)}"]`));
      toast(t('เลือกปืนก่อนเริ่มเกม'), 'bad');
      return;
    }
    saved.set('guns', st.guns);
    S.lastNames = [...st.names];
    saved.set('names', S.lastNames);
    const free = pricingOn() && can(ROLE.director) && Boolean(st.free);
    const trial = pricingOn() && st.trial && !free && st.mode !== IPSC;
    const request = {
      mode: st.mode,
      difficulty: st.difficulty,
      duration_s: trial ? pricing().trial_s : st.duration,
      players: who,
      guns,
      trial,
      ...(free ? { free: true } : {}),
    };
    if (pricingOn() && !free) {
      // Paid play: the hub prices it and holds it as an order until staff confirm the money.
      const mine = myOrder();
      if (mine?.paid) {
        // Already paid for a game: play that one first, never a second order on top.
        toast(t('มีเกมที่จ่ายเงินแล้วรอเล่นอยู่ กด START ได้เลย'), 'bad');
        go('pay');
        return;
      }
      // A double tap (or a slow hub) must not place two orders.
      if (Date.now() - (S.orderSentAt ?? 0) < 4000) return;
      S.orderSentAt = Date.now();
      // One unpaid order per phone: the new pick replaces the one this phone placed before.
      const replace = S.myOrder ? { replace: S.myOrder.id, replace_token: S.myOrder.token } : {};
      send({ t: 'order', ...request, ...replace });
      return;
    }
    saved.set('duration', st.duration);
    saved.set('difficulty', st.difficulty);
    Sound.unlock();
    Countdown.prime();
    S.startedHere = true;
    keepAwake(true);
    send({ t: 'start', ...request });
  }

  // ------------------------------------------------------------------ views: pay

  // How customers can pay, from the price settings: PromptPay QR for the exact amount,
  // the shop's own payment picture (uploaded by the admin), cash to staff.
  const payImageUrl = (p) => (DEMO ? p.pay_image_url ?? '' : `/pay-image?v=${p.pay_image}`);
  function payOptions(p) {
    return [
      p.promptpay ? ['promptpay', t('พร้อมเพย์')] : null,
      p.pay_image ? ['image', p.promptpay ? t('QR ของร้าน') : t('โอน / สแกน QR')] : null,
      p.cash !== false ? ['cash', t('เงินสด')] : null,
    ].filter(Boolean);
  }
  // What staff saw the money come in as: everything but cash is a transfer.
  const payMethodOf = (option) => (option === 'cash' ? 'cash' : 'transfer');
  const payName = (m) => (m === 'cash' ? 'เงินสด' : m === 'transfer' ? 'โอน' : 'ไม่ระบุ');

  // Customer side of a paid game: amount + how to pay (QR / picture / cash), wait for
  // staff to confirm the money, then START. The hub keeps the order, so a reload comes back here.
  // What each player loads before the start: rounds, magazines and the one check their
  // gun needs. rows: [{ name, gun }] with gun the price list's gun (or null).
  function prepHtml(rows, targets, ipsc) {
    const items = rows
      .map((r) => ({ ...r, plan: ammoPlan(r.gun, targets, ipsc) }))
      .filter((r) => r.plan)
      .map(
        (r) => `<li><b>${rows.length > 1 ? `${esc(r.name)} · ` : ''}${esc(r.gun.name)}</b><span>${ammoText(r.plan)}</span>
          <small>✓ ${t(POWER_CHECK[r.plan.power] ?? '')}</small></li>`,
      )
      .join('');
    if (!items) return '';
    // As GameEngine::start: one break per magazine change, up to MAX_RELOAD_BREAKS.
    const breakMs = S.hello?.game?.reload_break_ms ?? 5000;
    const swaps = Math.max(0, ...rows.map((r) => ammoPlan(r.gun, targets, ipsc)?.swaps ?? 0));
    const breaks = ipsc || !breakMs ? 0 : Math.min(MAX_RELOAD_BREAKS, swaps);
    return `<div class="panel stack prep">
      <span class="eyebrow">${icon('target')} ${t('เตรียมปืนก่อนเริ่ม')}</span>
      <ul class="prep-list">${items}</ul>
      ${breaks ? `<p class="prep-break">${icon('clock')} ${t('ระหว่างเกมมีพักเปลี่ยนแม็ก {n} ครั้ง ครั้งละ {s} วินาที เวลาเกมหยุดรอ', { n: breaks, s: Math.round(breakMs / 1000) })}</p>` : ''}
      <p class="muted small">${t('คิดจาก {n} เป้า{x} เผื่อยิงพลาดครึ่งหนึ่ง และสำรอง 5 นัด', { n: targets, x: ipsc ? t(' (เป้าละ 2 นัด)') : '' })}</p>
    </div>`;
  }
  const orderPrepHtml = (o) => {
    const guns = pricing()?.guns ?? [];
    const rows = (o.players ?? []).map((pl) => ({ name: pl.name, gun: guns.find((g) => g.name === pl.gun) ?? null }));
    return prepHtml(rows, o.mode === IPSC ? ipscTargetCount() : o.targets, o.mode === IPSC);
  };

  Views.pay = {
    choice: null, // { id, option } the customer's pick for their current order
    html() {
      return `<h1 class="page-title">${t('ชำระเงิน')}</h1><div id="pay-steps">${steps(2)}</div><div id="pay-body" class="stack">${loading()}</div>
        <a class="btn ghost block" href="#home">${t('กลับหน้าแรก')}</a>`;
    },
    mount(root) {
      $('#pay-body', root).addEventListener('click', (ev) => this.onClick(ev));
      this.update();
    },
    option(o, options) {
      const keys = options.map(([k]) => k);
      if (this.choice?.id === o.id && keys.includes(this.choice.option)) return this.choice.option;
      // After a reload: what this customer already told staff, else the first way on offer.
      if (o.pay === 'cash' && keys.includes('cash')) return 'cash';
      return keys[0] ?? null;
    },
    howToPay(o, p, option) {
      const payee = p.payee ? `<br><b>${esc(p.payee)}</b>` : '';
      switch (option) {
        case 'promptpay':
          return `<div class="pay-qr">${qrSvg(PromptPay.payload(p.promptpay, o.total), 240)}</div>
             <p class="muted small center">${t('สแกนจ่ายด้วยแอปธนาคาร (พร้อมเพย์)')}${payee}</p>`;
        case 'image':
          return `<div class="pay-qr"><img class="pay-img" src="${esc(payImageUrl(p))}" alt="${t('รูปสำหรับชำระเงิน')}"></div>
             <p class="muted small center">${t('สแกนหรือโอนตามรูป ยอด {amount}', { amount: baht(o.total) })}${payee}</p>`;
        case 'cash':
          return `<div class="pay-cash" aria-hidden="true">💵</div>
             <p class="center"><b>${t('จ่ายเงินสด {amount} ที่พนักงาน', { amount: baht(o.total) })}</b></p>`;
        default:
          return `<p class="muted center">${t('ชำระเงินที่พนักงาน')}</p>`;
      }
    },
    update() {
      const box = $('#pay-body');
      if (!box) return;
      const o = myOrder();
      if (!o) {
        // Not known yet, or just started (the hub drops a played order).
        if (!S.ordersSeen || S.myOrder?.pending || S.startedHere) return;
        box.innerHTML = `<div class="panel stack"><p>${S.myOrder ? t('รายการนี้ถูกยกเลิกหรือหมดเวลาแล้ว') : t('ยังไม่มีรายการที่ต้องชำระ')}</p>
          <a class="btn primary block" href="#home">${t('เลือกโหมดใหม่')}</a></div>`;
        clearMyOrder();
        return;
      }
      const p = pricing() ?? {};
      const what =
        o.mode === IPSC
          ? t('IPSC 1 รอบ')
          : `${o.trial ? t('ทดลองเล่น {s} วิ', { s: o.duration_s }) : t('{s} วิ', { s: o.duration_s })}${
              o.targets ? ` · ${t('{n} เป้า', { n: o.targets })}` : ''
            }`;
      const lines = `<ul class="price-lines">${o.players
        .map(
          (pl) => `<li><span>${o.players.length > 1 ? `${esc(pl.name)} · ` : ''}${pl.gun ? `${esc(pl.gun)} · ` : ''}${what}</span>
            <b class="num">${baht(pl.price)}</b></li>`,
        )
        .join('')}</ul>`;
      const head = `<div class="row"><span class="eyebrow">${modeName(o.mode)}</span><span class="spacer"></span>
        <span class="tag ${o.paid ? 'ok' : 'warn'}">${o.paid ? t('ได้รับเงินแล้ว') : t('รอชำระเงิน')} · #${o.id}</span></div>`;
      if (!o.paid) {
        const options = payOptions(p);
        const option = this.option(o, options);
        const tabs =
          options.length > 1
            ? `<div class="chips pay-tabs" role="group" aria-label="${t('วิธีชำระเงิน')}">${options
                .map(([k, label]) => `<button class="chip" type="button" data-pay-option="${k}" aria-pressed="${k === option}">${label}</button>`)
                .join('')}</div>`
            : '';
        // Staff confirm with how the money came in; the customer's pick goes first.
        const cashFirst = option === 'cash';
        const confirm = (cls) =>
          [
            `<button class="btn ${cashFirst ? '' : cls} block" type="button" data-act="paid" data-method="transfer">${t('ได้รับเงินโอนแล้ว')}</button>`,
            `<button class="btn ${cashFirst ? cls : ''} block" type="button" data-act="paid" data-method="cash">${t('ได้รับเงินสดแล้ว')}</button>`,
          ][cashFirst ? 'reverse' : 'slice']().join('');
        box.innerHTML = `
          <div class="panel stack pay-card">
            ${head}
            <div class="pay-amount num">${baht(o.total)}</div>
            ${tabs}
            ${this.howToPay(o, p, option)}
            ${lines}
            <p class="hint center">${
              option === 'cash'
                ? t('จ่ายเงินสดกับพนักงาน เมื่อพนักงานยืนยันรับเงิน ปุ่ม START จะขึ้นที่หน้านี้')
                : t('จ่ายแล้วแจ้งพนักงาน เมื่อพนักงานยืนยันรับเงิน ปุ่ม START จะขึ้นที่หน้านี้')
            }</p>
          </div>
          ${orderPrepHtml(o)}
          <div class="panel stack">
            ${
              S.admin
                ? confirm('primary')
                : `<details><summary class="muted small">${t('สำหรับพนักงาน: ยืนยันรับเงินที่เครื่องนี้')}</summary>
                    <div class="stack" style="margin-top:8px">
                      <input type="password" id="pay-pin" inputmode="numeric" maxlength="8" placeholder="PIN" autocomplete="off">
                      ${confirm('primary')}
                    </div></details>`
            }
            <button class="btn ghost block" type="button" data-act="cancel">${t('ยกเลิกรายการ')}</button>
          </div>`;
      } else {
        $('#pay-steps').innerHTML = steps(3);
        box.innerHTML = `
          <div class="panel stack pay-card paid">
            ${head}
            <div class="paid-mark" aria-hidden="true">✓</div>
            <div class="pay-amount num">${baht(o.total)}</div>
            ${lines}
          </div>
          ${orderPrepHtml(o)}
          <div class="setup-bar pay-bar">
            <div class="sb-sum">
              <b>${t('ชำระแล้ว พร้อมเล่น!')}</b>
              <small>${t('เตรียมปืนให้พร้อม แล้วกด START')}</small>
              <small class="sb-why" id="pay-why"></small>
            </div>
            <button class="btn primary pulse" id="pay-start" type="button" data-act="start">START</button>
          </div>`;
        this.updateStart();
      }
    },
    updateStart() {
      const btn = $('#pay-start');
      if (!btn) return;
      const o = myOrder();
      const duel = o?.mode === 2;
      const reason = !S.connected
        ? t('ยังไม่ได้เชื่อมต่อ hub')
        : gameActive()
          ? t('มีเกมกำลังเล่นอยู่ รอเกมจบแล้วกด START')
          : S.busy === 'updating'
            ? t('กำลังอัปเดตระบบ')
          : S.busy === 'tuning'
            ? t('กำลังจูนเซนเซอร์อยู่')
            : (duel ? !allOnline() : onlineIds().length === 0)
              ? t('รอหุ่น {ids} เชื่อมต่อ…', { ids: offlineIds().join(', ') || '1, 2' })
              : '';
      btn.disabled = Boolean(reason);
      $('#pay-why').textContent = reason;
    },
    onClick(ev) {
      const o = myOrder();
      const tab = ev.target.closest('[data-pay-option]');
      if (tab && o && !o.paid) {
        const option = tab.dataset.payOption;
        this.choice = { id: o.id, option };
        // Tell staff what to expect (cash or a transfer) on their order list.
        const method = payMethodOf(option);
        if (method !== o.pay) send({ t: 'order_want', id: o.id, token: S.myOrder.token, method });
        this.update();
        return;
      }
      const btn = ev.target.closest('[data-act]');
      const act = btn?.dataset.act;
      if (!act || !o) return;
      if (act === 'paid') {
        const pin = $('#pay-pin')?.value.trim() ?? '';
        if (!S.admin && !pin) {
          toast(t('ใส่ PIN พนักงานเพื่อยืนยันว่ารับเงินแล้ว'), 'bad');
          return;
        }
        send({ t: 'order_paid', id: o.id, method: btn.dataset.method, ...(pin ? { pin } : {}) });
        if ($('#pay-pin')) $('#pay-pin').value = '';
      } else if (act === 'cancel') {
        const token = S.myOrder.token;
        Dialog.confirm(t('ยกเลิกรายการนี้?'), { ok: t('ยกเลิกรายการ'), danger: true }).then(
          (yes) => yes && send({ t: 'order_cancel', id: o.id, token }),
        );
      } else if (act === 'start') {
        Sound.unlock();
        Countdown.prime();
        S.startedHere = true;
        keepAwake(true);
        send({ t: 'start', order: o.id, token: S.myOrder.token });
      }
    },
  };

  // ------------------------------------------------------------------ views: play

  const Play = {
    lastCountdown: null,
    callKey: null, // IPSC range calls: which countdown they belong to
    callNext: 0, // and how many of RANGE_CALLS have been called
    raf: 0,
    html() {
      if (S.kiosk) return Arena.html();
      return `
        <div class="hud">
          <button class="sound-btn" id="sound-btn" type="button"></button>
          <div class="clock num" id="clock">0:00</div>
          <div class="muted small num" id="target-count"></div>
          <div class="time-bar"><i id="time-fill"></i></div>
        </div>
        ${this.pausedHtml()}
        <div id="challenge-bar"></div>
        <div class="scoreboard" id="scoreboard"></div>
        ${this.figuresHtml()}
        <ul class="feed" id="feed"></ul>
        ${this.holdHtml()}
        <div class="combo-pop" id="combo-pop" aria-hidden="true"></div>`;
    },
    pausedHtml() {
      return `<div class="panel paused-panel stack" id="paused" hidden>
          <b id="paused-title">${t('เกมหยุดชั่วคราว')}</b>
          <span class="muted small" id="paused-why"></span>
          <div class="row pause-reasons" id="pause-reasons" ${CLOUD || S.kiosk ? 'hidden' : ''}>
            ${Object.entries(PAUSE_REASONS).map(([k, v]) => `<button class="chip" type="button" data-reason="${k}">${t(v)}</button>`).join('')}
          </div>
          <button class="btn primary block" id="resume-btn" type="button" ${CLOUD ? 'hidden' : ''}>${t('เล่นต่อ')}</button>
          <div class="stack-sm" id="restart-box" ${CLOUD ? 'hidden' : ''}>
            <input type="password" id="restart-pin" inputmode="numeric" maxlength="8" placeholder="${t('PIN พนักงาน')}" autocomplete="off" hidden>
            <button class="btn block" id="restart-btn" type="button">${icon('replay')} ${t('เริ่มเล่นใหม่ (ไม่คิดเงิน)')}</button>
            <span class="muted small" id="restart-why"></span>
          </div>
        </div>`;
    },
    // extra: more inside the box (the big screen's hit pop-up layer).
    figuresHtml(extra = '') {
      return `<div class="figures" id="figures">
          ${[0, 1].map((l) => `<div class="panel figure" data-lane="${l}"><div class="label" id="fig-label-${l}">${t('หุ่น {n}', { n: l + 1 })}</div>${figureSvg(l)}<div class="target-call" id="call-${l}" aria-live="polite"></div></div>`).join('')}
          ${extra}
        </div>`;
    },
    holdHtml() {
      return `<button class="btn block hold" id="stop-btn" type="button" ${CLOUD ? 'hidden' : ''}><span class="fill"></span><span class="label">${t('กดค้างเพื่อพักเกม')}</span></button>`;
    },
    mount(root) {
      $('#resume-btn', root).addEventListener('click', () => send({ t: 'resume' }));
      // Why the game stopped, for every screen (tap again to clear).
      $('#pause-reasons', root)?.addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-reason]');
        if (b) send({ t: 'pause_reason', reason: b.dataset.reason === S.game?.pause_reason ? '' : b.dataset.reason });
      });
      $('#restart-btn', root).addEventListener('click', () => this.restart());
      this.showSound();
      $('#sound-btn', root).addEventListener('click', () => {
        S.soundOn = !S.soundOn;
        saved.set('sound', S.soundOn);
        this.showSound();
        if (S.soundOn) {
          // This tap is the gesture browsers need before they play audio.
          Sound.unlock();
          Music.unlock();
          HitSound.preload();
        } else {
          HitSound.stopAll();
        }
        Music.sync();
      });
      // Running: holding pauses the game. Paused: holding ends it (resume is the button above).
      this.bindHold($('#stop-btn', root), () => send({ t: Play.pausable() ? 'pause' : 'stop' }));
      $('#figures', root).addEventListener('click', (ev) => {
        const zone = ev.target.closest('.zone');
        if (!zone || !canTap(Number(zone.dataset.lane))) return;
        send({ t: 'sim_hit', node: Number(zone.dataset.lane) + 1, zone: Number(zone.dataset.zone) });
      });
      this.update();
      cancelAnimationFrame(this.raf);
      const loop = () => {
        if (route() !== 'play') return;
        this.frame();
        this.raf = requestAnimationFrame(loop);
      };
      this.raf = requestAnimationFrame(loop);
    },
    // Paused game: save it as stopped and play it again from the start, not charged again.
    async restart() {
      const free = S.game?.interrupted || S.admin;
      const input = $('#restart-pin');
      const pin = input?.value.trim() ?? '';
      if (!free && !pin) {
        input.hidden = false;
        input.focus();
        toast(t('พักเกมเอง ต้องให้พนักงานใส่ PIN เพื่อเริ่มเล่นใหม่ฟรี'), 'bad');
        return;
      }
      const ok = await Dialog.confirm(t('เริ่มเกมนี้ใหม่ตั้งแต่ต้น? เกมเดิมจะบันทึกว่าหยุด เกมใหม่ไม่คิดเงินเพิ่ม'), {
        ok: t('เริ่มเล่นใหม่'),
      });
      if (!ok) return;
      Sound.unlock();
      Countdown.prime();
      S.startedHere = true;
      keepAwake(true);
      send({ t: 'restart', ...(pin ? { pin } : {}) });
      if (input) input.value = '';
    },
    showSound() {
      const btn = $('#sound-btn');
      if (!btn) return;
      btn.innerHTML = icon(S.soundOn ? 'sound' : 'mute');
      btn.setAttribute('aria-pressed', String(S.soundOn));
      btn.setAttribute('aria-label', S.soundOn ? t('ปิดเสียง') : t('เปิดเสียง'));
      btn.title = btn.getAttribute('aria-label');
    },
    pausable() {
      return ['running', 'countdown'].includes(S.game?.state);
    },
    // Before the countdown: each player shoots their mannequin's ready zone (the head) once
    // gun, magazines and gas are ready. Duel waits for both; solo for either mannequin.
    showReady(g) {
      const box = $('#cd-ready');
      const lanes = (g.lanes ?? []).map((l, i) => ({ ...l, i })).filter((l) => l.in_use && l.ready_zone != null);
      const key = `${g.run}:${g.ready_mask}:${lanes.map((l) => `${l.i}${l.ready_zone}`).join()}:${S.kiosk}:${window.I18N.lang}`;
      if (!box || key === this.readyKey) return;
      this.readyKey = key;
      const duel = g.mode === 2;
      const done = (i) => Boolean(g.ready_mask & (1 << i));
      const zones = [...new Set(lanes.map((l) => l.ready_zone))];
      const what = zones.length === 1 ? zoneName(zones[0]) : t('เป้าที่กะพริบ');
      const rows = duel
        ? lanes.map((l) => {
            const ok = done(l.i);
            return `<li class="${ok ? 'ok' : ''}"><b>${nameOf(g.players?.[l.player])}</b><em>${t('หุ่น {n}', { n: l.i + 1 })} · ${zoneName(l.ready_zone)}</em><strong>${ok ? `✓ ${t('พร้อม')}` : t('รอ…')}</strong></li>`;
          })
        : [
            `<li><b>${nameOf(g.players?.[0])}</b><em>${
              lanes.length === 1
                ? t('หุ่น {n}', { n: lanes[0].i + 1 })
                : zones.length === 1
                  ? t('หุ่นตัวไหนก็ได้')
                  : lanes.map((l) => `${t('หุ่น {n}', { n: l.i + 1 })} · ${zoneName(l.ready_zone)}`).join(` ${t('หรือ')} `)
            }</em><strong>${t('รอ…')}</strong></li>`,
          ];
      const staff = !CLOUD && !S.kiosk;
      box.innerHTML = `
        <h2>${t('ยิง{z}หุ่นเมื่อพร้อม', { z: what })}</h2>
        <p class="cd-ready-check">${t('แม็กใส่กระสุนเต็ม · แก๊ส/แบตพร้อม · ใส่แว่นแล้ว')}</p>
        <ul>${rows.join('')}</ul>
        <p class="muted small">${duel ? t('นับถอยหลังเมื่อพร้อมครบทุกคน') : t('ยิงแล้วนับถอยหลัง {n} วินาที', { n: Math.round((S.hello?.game?.countdown_ms ?? 5000) / 1000) })}</p>
        ${staff ? `<div class="row"><button class="btn primary" id="ready-go" type="button">${icon('zap')} ${t('เริ่มเลย ไม่ต้องรอ')}</button><button class="btn" id="ready-pause" type="button">${t('พักเกม')}</button></div>` : ''}`;
    },
    bindHold(btn, action) {
      let timer = 0;
      const fill = $('.fill', btn);
      const cancel = () => {
        clearTimeout(timer);
        fill.style.transition = 'none';
        fill.style.width = '0';
      };
      btn.addEventListener('pointerdown', () => {
        fill.style.transition = `width ${HOLD_TO_STOP_MS}ms linear`;
        fill.style.width = '100%';
        timer = setTimeout(() => {
          cancel();
          action();
        }, HOLD_TO_STOP_MS);
      });
      ['pointerup', 'pointerleave', 'pointercancel'].forEach((e) => btn.addEventListener(e, cancel));
    },
    // Live position on this week's board (each person once, not counting the player's own
    // earlier games), and what it takes to climb.
    climb(p) {
      const g = S.game;
      const score = p.score;
      // The live state has names only (no member id): leave out rows with this name.
      const board = Stats.periodBoard(Stats.categoryOf(g), 'week').filter((r) => Stats.nameKey(r) !== Stats.nameKey(p));
      if (!board.length) return { rank: 1, text: t('อันดับ 1 สัปดาห์นี้') };
      const rank = Stats.rankFor(board, { score });
      if (rank === 1) return { rank, text: score > board[0].score ? t('นำอันดับ 1 สัปดาห์นี้!') : t('เสมออันดับ 1') };
      const above = board[rank - 2];
      return { rank, text: t('อีก {n} แต้ม แซง {name}', { n: above.score - score + 1, name: nameOf(above) }) };
    },
    // IPSC: a stopwatch instead of a score, and the last splits.
    ipscBoard(g) {
      const top = Stats.board(Stats.categoryOf(g))[0];
      const shots = [...S.ipscShots].sort((a, b) => a.at - b.at);
      const last = shots.length >= 2 ? shots.at(-1).at - shots.at(-2).at : null;
      return `
        <div class="panel score-card ipsc-live">
          <div class="row"><span class="eyebrow">IPSC TEST SPEED</span><span class="spacer"></span><span class="name">${
            g.players?.[0]?.name && g.players[0].name !== 'IPSC' ? nameOf(g.players[0]) : ''
          }</span></div>
          <div class="stats"><span>${t('เคลียร์ {a}/{b} เป้า', { a: g.targets_shown ?? 0, b: g.targets ?? 0 })}</span><span>${t('{n} นัด', {
            n: shots.length,
          })}</span>${last != null ? `<span>${t('ห่างนัดล่าสุด {s}', { s: fmtSplit(last) })}</span>` : ''}</div>
          ${top ? `<div class="climb">${icon('crown')}${t('สถิติ {time} โดย {name}', { time: fmtSplit(top.time_ms), name: nameOf(top) })}</div>` : ''}
        </div>`;
    },
    update() {
      const g = S.game;
      if (!g || !$('#figures')) return;
      const duel = g.mode === 2;
      const ipsc = g.mode === IPSC;

      if (S.kiosk) Arena.update(g);
      else $('#scoreboard').innerHTML = ipsc ? this.ipscBoard(g) : (g.players ?? [])
        .map((p, i) => {
          const c = this.climb(p);
          const combo = S.combos[i]?.streak ?? 0;
          return `
          <div class="panel score-card ${duel ? `lane-${i}` : ''}" id="score-${i}">
            <div class="row"><span class="name">${nameOf(p)}</span><span class="spacer"></span>${rankChip(c.rank)}</div>
            <div class="score num">${p.score}</div>
            <div class="climb">${c.rank > 1 ? icon('up') : icon('crown')}${c.text}</div>
            <div class="stats"><span>${t('โดน {n}', { n: p.hits })}</span><span>${t('หลุด {n}', { n: p.misses })}</span><span>${t('ผิด {n}', { n: p.wrong })}</span>${combo >= 2 ? `<span class="combo">COMBO ×${combo}</span>` : ''}</div>
          </div>`;
        })
        .join('');

      const c = S.challenge;
      const bar = $('#challenge-bar');
      if (ipsc && c && c.time_ms != null && c.category === Stats.categoryOf(g)) {
        // IPSC: the time to beat; the result screen says whether it was.
        bar.innerHTML = `<div class="panel challenge-run">
          <div class="row"><b>${t('ท้าชิง {name}', { name: nameOf(c) })}</b><span class="spacer"></span><span class="num">${t('ต้องเร็วกว่า {time}', { time: fmtSplit(c.time_ms) })}</span></div></div>`;
      } else if (!ipsc && c && c.category === Stats.category(g.mode, g.difficulty, g.duration_s)) {
        const best = Math.max(0, ...(g.players ?? []).map((p) => p.score));
        const pct = clamp((best / (c.score + 1)) * 100, 0, 100);
        const beaten = best > c.score;
        bar.innerHTML = `<div class="panel challenge-run ${beaten ? 'won' : ''}">
          <div class="row"><b>${beaten ? t('ทำลายสถิติแล้ว! 🔥') : t('ท้าชิง {name} · {score} แต้ม', { name: nameOf(c), score: c.score })}</b><span class="spacer"></span><span class="num">${beaten ? `+${best - c.score}` : t('อีก {n}', { n: c.score + 1 - best })}</span></div>
          <div class="progress"><i style="width:${pct}%"></i></div></div>`;
      } else {
        bar.innerHTML = '';
      }

      for (let l = 0; l < LANES; l++) {
        const label = $(`#fig-label-${l}`);
        if (label) label.textContent = duel ? `${playerName(g.players?.[l]?.name ?? '')} · ${t('หุ่น {n}', { n: l + 1 })}` : t('หุ่น {n}', { n: l + 1 });
      }
      $$('.figure').forEach((f) => f.classList.toggle('tappable', canTap(Number(f.dataset.lane))));
      const live = gameActive() || g.state === 'finished';
      $$('.figure').forEach((f) => f.classList.toggle('unused', live && !laneUsed(Number(f.dataset.lane))));
      $('#figures').classList.toggle('single', live && [0, 1].some((l) => !laneUsed(l)));

      const paused = g.state === 'paused';
      $('#paused').hidden = !paused;
      const hold = $('#stop-btn');
      const pausable = this.pausable();
      hold.classList.toggle('danger', !pausable);
      $('.label', hold).textContent = pausable ? t('กดค้างเพื่อพักเกม') : t('กดค้างเพื่อจบเกม');
      if (paused) {
        const reason = PAUSE_REASONS[g.pause_reason];
        $('#paused-title').textContent = reason ? t(reason) : t('เกมหยุดชั่วคราว');
        $$('#pause-reasons [data-reason]').forEach((b) => b.classList.toggle('on', b.dataset.reason === g.pause_reason));
        $('#paused-why').textContent = !gameNodesOnline()
          ? t('รอหุ่นกลับมาออนไลน์…')
          : reason
            ? t('เวลาเกมหยุดรอ ไม่เสียเวลาเล่น · กดเล่นต่อเมื่อพร้อม')
            : t('กดเล่นต่อเมื่อพร้อม');
        $('#resume-btn').disabled = !gameNodesOnline();
        // Restart: needs at least one mannequin (both for a duel), and a staff PIN when
        // the players paused it themselves.
        const online = onlineIds().length;
        const canRun = g.mode === 2 ? online >= LANES : online > 0;
        $('#restart-btn').disabled = !canRun;
        $('#restart-pin').hidden = Boolean(g.interrupted || S.admin) || $('#restart-pin').hidden;
        $('#restart-why').textContent = !canRun
          ? g.mode === 2
            ? t('โหมดดวลต้องรอหุ่นกลับมาออนไลน์ครบ 2 ตัว')
            : t('รอหุ่นกลับมาออนไลน์อย่างน้อย 1 ตัว')
          : g.interrupted
            ? t('หุ่นสัญญาณหลุด เริ่มเกมนี้ใหม่ได้ฟรี เกมเดิมจะบันทึกว่าหยุด')
            : t('พักเกมเอง: ต้องให้พนักงานใส่ PIN เพื่อเริ่มใหม่ฟรี');
      }
      $('#feed').innerHTML = S.feed
        .map((f) => `<li class="${f.kind}">${icon(f.kind === 'hit' ? 'bolt' : f.kind === 'wrong' ? 'x' : 'clock')}<b>${esc(f.text)}</b><span class="num">${f.rt != null ? fmtSeconds(f.rt) : esc(f.extra ?? '')}</span></li>`)
        .join('');
      this.frame();
    },
    onEvent(e) {
      this.update();
      if (e.kind !== 'hit') return;
      const card = $(`#score-${e.player}`);
      card?.classList.remove('bump');
      void card?.offsetWidth;
      card?.classList.add('bump');
      const streak = S.combos[e.player]?.streak ?? 0;
      if (streak >= 3) {
        const pop = $('#combo-pop');
        pop.textContent = streak >= 10 ? `UNSTOPPABLE ×${streak}` : streak >= 5 ? `ON FIRE ×${streak}` : `COMBO ×${streak}`;
        pop.classList.remove('show');
        void pop.offsetWidth;
        pop.classList.add('show');
      }
    },
    // Every event (hits and misses alike) for the big screen's pop-ups.
    onAnyEvent(e) {
      if (S.kiosk) Arena.onEvent(e);
    },
    frame() {
      const g = S.game;
      if (!g) return;
      const now = hubNow();

      const ipsc = g.mode === IPSC;
      let remaining = g.remaining_ms;
      // A reload break stops the clock: the hub's remaining_ms is where it stands.
      if (g.state === 'running' && !g.reload) remaining = g.ends_at - now;
      // IPSC counts up from the start signal; the bar fills as targets go out.
      const elapsed = g.state === 'running' && g.started_at != null ? now - g.started_at : g.elapsed_ms ?? 0;
      const clock = $('#clock');
      if (clock) {
        clock.textContent = ipsc ? fmtStopwatch(g.state === 'countdown' ? 0 : elapsed) : fmtClock(remaining);
        clock.classList.toggle('low', !ipsc && g.state === 'running' && remaining < 10000);
        $('#time-fill').style.width = ipsc
          ? `${g.targets ? clamp(((g.targets_shown ?? 0) / g.targets) * 100, 0, 100) : 0}%`
          : `${clamp((remaining / (g.duration_s * 1000)) * 100, 0, 100)}%`;
      }
      if (S.kiosk) Arena.frame(g, remaining);
      const count = $('#target-count');
      if (count && g.state === 'running' && g.reload === 'pending') {
        count.textContent = t('เป้าถัดไปหลังเปลี่ยนแม็ก');
      } else if (count) {
        count.textContent = !g.targets
          ? ''
          : ipsc
            ? t('เคลียร์ {a}/{b} เป้า', { a: g.targets_shown ?? 0, b: g.targets })
            : t('เป้า {a}/{b}', { a: g.targets_shown ?? 0, b: g.targets });
      }

      const overlay = $('#countdown');
      overlay.classList.toggle('ipsc', ipsc);
      const waiting = g.state === 'countdown' && Boolean(g.ready_wait);
      const reloading = g.state === 'running' && g.reload === 'break';
      overlay.classList.toggle('ready', waiting);
      overlay.classList.toggle('reload', reloading);
      const label = $('.cd-label', overlay);
      const labelText = reloading ? t('เปลี่ยนแม็ก!') : t('เตรียมพร้อม');
      if (label && label.textContent !== labelText) label.textContent = labelText;
      if (reloading) {
        overlay.hidden = false;
        const n = Math.max(1, Math.ceil((g.reload_ends_at - now) / 1000));
        if (n !== this.lastCountdown) {
          this.lastCountdown = n;
          const num = $('#countdown-num');
          num.textContent = n;
          num.style.animation = 'none';
          void num.offsetWidth;
          num.style.animation = '';
          if (S.soundOn && n <= 3) Sound.tick();
        }
      } else if (waiting) {
        overlay.hidden = false;
        this.lastCountdown = null;
        this.showReady(g);
      } else if (g.state === 'countdown' && ipsc) {
        overlay.hidden = false;
        const left = g.countdown_ends_at - now;
        // A new countdown (or one restarted after a pause) starts the calls over.
        const key = `${g.run}:${g.countdown_ends_at}`;
        if (key !== this.callKey) {
          this.callKey = key;
          this.callNext = 0;
          this.lastCountdown = null;
        }
        while (this.callNext < RANGE_CALLS.length && left <= RANGE_CALLS[this.callNext].before) this.callNext++;
        const text = RANGE_CALLS[this.callNext - 1]?.text ?? '';
        if (text !== this.lastCountdown) {
          this.lastCountdown = text;
          const num = $('#countdown-num');
          num.textContent = text;
          num.style.animation = 'none';
          void num.offsetWidth;
          num.style.animation = '';
        }
      } else if (g.state === 'countdown') {
        const n = Math.max(1, Math.ceil((g.countdown_ends_at - now) / 1000));
        overlay.hidden = false;
        if (n !== this.lastCountdown) {
          this.lastCountdown = n;
          const num = $('#countdown-num');
          num.textContent = n;
          num.style.animation = 'none';
          void num.offsetWidth;
          num.style.animation = '';
          if (S.startedHere && !Countdown.ready && !ipsc) Sound.tick();
        }
      } else {
        overlay.hidden = true;
        this.lastCountdown = null;
      }

      const nowPerf = performance.now(); // not `t`: that would shadow the translator used above
      $$('#figures .zone').forEach((el) => {
        const lane = Number(el.dataset.lane);
        const zone = Number(el.dataset.zone);
        const flash = S.flashes[`${lane}:${zone}`];
        const l = g.lanes?.[lane];
        // Every mode: the hub's lit mask (the hard level can light two zones at once).
        const lit = g.state === 'running' && Boolean(l?.lit & (1 << zone));
        const flashing = flash && flash.until > nowPerf ? flash.kind : null;
        // IPSC: a first round stays lit (gold) and waits for the second.
        const tapped = ipsc && lit && (flashing === 'tap' || Boolean(l?.tapped & (1 << zone)));
        el.classList.toggle('lit', lit && (!flashing || tapped));
        el.classList.toggle('tapped', tapped);
        el.classList.toggle('hit', flashing === 'hit');
        el.classList.toggle('wrong', flashing === 'wrong');
        el.classList.toggle('disabled', !(laneZones(lane) & (1 << zone)));
      });
      for (let lane = 0; lane < LANES; lane++) {
        const ret = $(`#ret-${lane}`);
        if (!ret) continue;
        const l = g.lanes?.[lane];
        const litZones = !ipsc && g.state === 'running' ? [0, 1, 2, 3, 4].filter((z) => l?.lit & (1 << z)) : [];
        const on = litZones.length > 0;
        if (on) {
          const c = zoneCenter(litZones[0]);
          ret.setAttribute('transform', `translate(${c.x} ${c.y})`);
        }
        ret.classList.toggle('on', on);
        // Name of the lit spot under the mannequin, readable from across the range.
        const call = $(`#call-${lane}`);
        if (call) {
          const left = ipsc && g.state === 'running' && laneUsed(lane) ? bits(l?.lit ?? 0) : 0;
          const text = on ? litZones.map((z) => `${z + 1} · ${zoneName(z)}`).join(' + ') : left ? t('เหลือ {n} เป้า', { n: left }) : '';
          if (call.textContent !== text) call.textContent = text;
          call.classList.toggle('on', on || left > 0);
        }
      }
    },
  };
  Views.play = Play;

  // ------------------------------------------------------------------ big screen while a game runs

  // The range's TV during a game, styled like a game broadcast: the players' cards and
  // the clock across the top, the mannequins big in the middle, each hit or miss popping
  // up on the spot it hit, the last 10 seconds in red, overtakes and lead changes called
  // out. Display only: scores come from the hub as on every phone.
  const AR_LIGHTNING_MS = 500; // a hit this fast after the light: LIGHTNING
  const AR_QUICK_MS = 800; // this fast: QUICK
  const AR_POPS_MAX = 8; // pop-ups on screen at once (a burst of hits stays readable)
  const Arena = {
    run: null, // the game these call-outs belong to (its run number)
    ranks: [], // each player's last live rank this week (overtake call-outs)
    leader: null, // duel: who leads (-1 level, null not known yet: no call-out on opening mid-game)
    calls: new Set(), // one-off call-outs already made this run
    lastTick: 0, // the last of the final 5 seconds beeped

    html() {
      return `<div class="arena">
        <div class="ar-flash" id="ar-flash" aria-hidden="true"></div>
        <div class="ar-top">
          <div class="ar-slot" id="ar-left"></div>
          <div class="ar-clock hud">
            <div class="ar-mode" id="ar-mode"></div>
            <div class="clock num" id="clock">0:00</div>
            <div class="time-bar"><i id="time-fill"></i></div>
            <div class="ar-count num" id="target-count"></div>
            <button class="sound-btn" id="sound-btn" type="button"></button>
          </div>
          <div class="ar-slot" id="ar-right"></div>
        </div>
        <div class="ar-tug" id="ar-tug" hidden aria-hidden="true"><i id="ar-tug-0"></i><b>VS</b><i id="ar-tug-1"></i></div>
        ${Play.pausedHtml()}
        <div id="challenge-bar"></div>
        ${Play.figuresHtml('<div class="ar-pops" id="ar-pops" aria-hidden="true"></div>')}
        <ul class="feed ar-feed" id="feed"></ul>
        <div class="ar-call" id="ar-call" aria-live="polite"></div>
        ${Play.holdHtml()}
        <div class="combo-pop" id="combo-pop" aria-hidden="true"></div>
      </div>`;
    },

    reset(g) {
      this.run = g.run;
      this.ranks = [];
      this.leader = null;
      this.calls.clear();
      this.lastTick = 0;
      $('#ar-pops')?.replaceChildren();
    },

    update(g) {
      if (g.run !== this.run) this.reset(g);
      const duel = g.mode === 2;
      const ipsc = g.mode === IPSC;
      const players = g.players ?? [];
      const running = g.state === 'running';
      $('#ar-mode').textContent = Stats.categoryLabel(Stats.categoryOf(g));

      if (ipsc) {
        $('#ar-left').innerHTML = Play.ipscBoard(g);
        $('#ar-right').innerHTML = this.boardCard(g, null);
      } else {
        const lead = duel && players.length === 2 && players[0].score !== players[1].score ? (players[0].score > players[1].score ? 0 : 1) : -1;
        const cards = players.map((p, i) => this.playerCard(g, p, i, lead === i));
        $('#ar-left').innerHTML = cards[0] ?? '';
        $('#ar-right').innerHTML = duel ? cards[1] ?? '' : players[0] ? this.boardCard(g, players[0]) : '';
        if (duel && running && this.leader !== null && lead >= 0 && lead !== this.leader) {
          this.say(t('{name} ขึ้นนำ!', { name: nameOf(players[lead]) }), lead === 0 ? 'lane-0' : 'lane-1');
        }
        // A level score keeps who led last, so a draw and back is no new lead.
        if (lead >= 0 || this.leader === null) this.leader = lead;
      }

      const tug = $('#ar-tug');
      tug.hidden = !duel || players.length < 2;
      if (!tug.hidden) {
        // How far each side pulls: the score share, never quite all of it.
        const [a, b] = players.map((p) => Math.max(0, p.score) + 2);
        $('#ar-tug-0').style.flexGrow = String(a / (a + b));
        $('#ar-tug-1').style.flexGrow = String(b / (a + b));
      }
    },

    // One player's card: big score, live rank this week, combo, hits/misses/wrong.
    playerCard(g, p, i, lead) {
      const duel = g.mode === 2;
      const c = Play.climb(p);
      if (g.state === 'running' && this.ranks[i] != null && c.rank < this.ranks[i]) {
        this.say(t('{name} ขึ้นอันดับ {n}!', { name: nameOf(p), n: c.rank }), 'up');
      }
      this.ranks[i] = c.rank;
      const combo = S.combos[i]?.streak ?? 0;
      const pips = Array.from({ length: 10 }, (_, k) => `<i class="${k < combo % 10 || (combo >= 10 && combo % 10 === 0) ? 'on' : ''}"></i>`).join('');
      return `<div class="panel ar-card ${duel ? `lane-${i}` : 'solo'} ${lead ? 'lead' : ''}" id="score-${i}">
        <div class="ar-who"><span class="ar-name">${p.member ? '⭐ ' : ''}${nameOf(p)}</span>${rankChip(c.rank)}</div>
        <div class="ar-score num">${p.score}</div>
        <div class="ar-combo ${combo >= 2 ? 'on' : ''} ${combo >= 5 ? 'fire' : ''}"><span class="ar-pips">${pips}</span><b>${combo >= 2 ? `COMBO ×${combo}` : 'COMBO'}</b></div>
        <div class="ar-stats">
          <span class="h">${icon('bolt')}<b class="num">${p.hits}</b>${t('โดน')}</span>
          <span class="m">${icon('clock')}<b class="num">${p.misses}</b>${t('หลุด')}</span>
          <span class="w">${icon('x')}<b class="num">${p.wrong}</b>${t('ผิด')}</span>
        </div>
        <div class="ar-climb">${c.rank > 1 ? icon('up') : icon('crown')}${c.text}</div>
      </div>`;
    },

    // This week's board for the game's category with the player slotted in live, and how
    // far it is to pass the next one up. you null (IPSC): the board alone.
    boardCard(g, you) {
      const cat = Stats.categoryOf(g);
      const others = (period) => Stats.periodBoard(cat, period).filter((r) => !you || Stats.nameKey(r) !== Stats.nameKey(you));
      // Nobody this week yet: the all-time records are still something to chase.
      const period = others('week').length ? 'week' : 'all';
      const board = others(period);
      const rows = board.map((r) => ({ row: r }));
      let rank = 0;
      if (you) {
        rank = board.length ? Stats.rankFor(board, { score: you.score }) : 1;
        rows.splice(rank - 1, 0, { row: you, you: true });
      }
      const show = rank > 5 ? [0, 1, 2, -1, rank - 2, rank - 1] : rows.slice(0, 5).map((_, i) => i);
      const above = you && rank > 1 ? board[rank - 2] : null;
      const value = (r, mine) => (mine ? String(r.score) : Stats.value(r));
      const list = show
        .map((i) => {
          if (i < 0) return '<li class="gap">⋯</li>';
          const { row, you: mine } = rows[i];
          return `<li class="${mine ? 'you' : ''}">${rankChip(i + 1)}<span class="nm">${mine ? `${nameOf(row)} <small>LIVE</small>` : nameOf(row)}</span><b class="num">${value(row, mine)}</b></li>`;
        })
        .join('');
      const next = !you
        ? ''
        : above
          ? `<div class="ar-next">${icon('up')}${t('อีก {n} แต้ม แซง {name}', { n: above.score - you.score + 1, name: nameOf(above) })}</div>
             <div class="progress"><i style="width:${clamp((Math.max(0, you.score) / (above.score + 1)) * 100, 0, 100)}%"></i></div>`
          : `<div class="ar-next top">${icon('crown')}${board.length ? (period === 'week' ? t('นำอันดับ 1 สัปดาห์นี้!') : t('นำสถิติตลอดกาล!')) : t('ยังไม่มีใครในตาราง ทำสถิติแรกเลย!')}</div>`;
      return `<div class="panel ar-card ar-beat">
        <span class="eyebrow">${icon('trophy')} LIVE RANK · ${periodName(period)}</span>
        ${list ? `<ol class="ar-board">${list}</ol>` : `<p class="muted">${t('ยังไม่มีสถิติสัปดาห์นี้')}</p>`}
        ${next}
      </div>`;
    },

    // A pop-up where the round hit (or where the target went out unshot).
    onEvent(e) {
      const layer = $('#ar-pops');
      const zone = $(`#figures .zone[data-lane="${e.lane}"][data-zone="${e.zone}"]`);
      if (!layer || !zone) return;
      const box = layer.getBoundingClientRect();
      const z = zone.getBoundingClientRect();
      const tags = [];
      let main;
      let sub;
      if (e.kind === 'hit') {
        main = `+${e.points}`;
        if (e.zone === 0) tags.push('HEADSHOT');
        if (e.rt_ms != null && e.rt_ms <= AR_LIGHTNING_MS) tags.push('LIGHTNING');
        else if (e.rt_ms != null && e.rt_ms <= AR_QUICK_MS) tags.push('QUICK');
        sub = tags.join(' · ') || zoneName(e.zone);
      } else if (e.kind === 'wrong') {
        main = e.points < 0 ? String(e.points) : '✕';
        sub = t('ผิดจุด');
      } else if (e.kind === 'miss') {
        main = 'MISS';
        sub = zoneName(e.zone);
      } else return;
      while (layer.childElementCount >= AR_POPS_MAX) layer.firstElementChild.remove();
      const pop = document.createElement('div');
      pop.className = `ar-pop ${e.kind} ${tags.length ? 'big' : ''}`;
      pop.style.left = `${z.left - box.left + z.width / 2}px`;
      pop.style.top = `${z.top - box.top + z.height / 2}px`;
      pop.innerHTML = `<b>${esc(main)}</b><span>${esc(sub)}</span>${e.kind === 'hit' && e.rt_ms != null ? `<small class="num">${fmtSeconds(e.rt_ms)}</small>` : ''}`;
      pop.addEventListener('animationend', () => pop.remove());
      layer.append(pop);
      const flash = $('#ar-flash');
      flash.className = `ar-flash ${e.kind}`;
      void flash.offsetWidth;
      flash.classList.add('go');
    },

    // Every frame: the last 10 seconds (red, beeps for the final 5) and the last target.
    frame(g, remaining) {
      if (g.run !== this.run) this.reset(g);
      const running = g.state === 'running';
      const timed = running && g.mode !== IPSC;
      const final = timed && remaining > 0 && remaining <= 10000;
      document.body.classList.toggle('ar-final', final);
      if (final && !this.calls.has('final')) {
        this.calls.add('final');
        this.say(t('10 วินาทีสุดท้าย!'), 'final');
      }
      const sec = Math.ceil(remaining / 1000);
      if (final && sec <= 5 && sec !== this.lastTick) {
        this.lastTick = sec;
        Sound.tick();
      }
      if (timed && g.targets && (g.targets_shown ?? 0) >= g.targets && !this.calls.has('last')) {
        this.calls.add('last');
        this.say(t('เป้าสุดท้าย!'), 'final');
      }
    },

    // A call-out across the middle of the screen.
    say(text, kind = '') {
      const el = $('#ar-call');
      if (!el) return;
      el.className = `ar-call ${kind}`;
      el.innerHTML = text;
      void el.offsetWidth;
      el.classList.add('show');
    },
  };

  // ------------------------------------------------------------------ game detail (result, history entry)

  // A restarted game points back to the game that was paid for, and the other way round.
  function refNote(g) {
    if (g.ref) return ` · <a href="#game/${g.ref}">${t('เล่นใหม่ไม่คิดเงิน · อ้างอิงเกม #{id}', { id: g.ref })}</a>`;
    if (g.restarted) {
      const next = replayOf(g);
      return next
        ? ` · <a href="#game/${next}">${t('หยุดเพราะขัดข้อง · เล่นใหม่ที่เกม #{id}', { id: next })}</a>`
        : ` · ${t('หยุดเพราะขัดข้อง · เริ่มเล่นใหม่แล้ว')}`;
    }
    return '';
  }

  // Result page: per player, what to aim for next, the points this game earned, the level
  // and any badge it unlocked.
  function afterGameHtml(g) {
    return g.players
      .map((p, i) => {
        const goal = nextGoal(g, i);
        const pr = Progress.ofGame(g, i);
        if (!goal && !pr) return '';
        const who = g.players.length > 1 ? `${nameOf(p)} · ` : '';
        return `<div class="panel next-goal stack-sm">
          ${goal ? `<span class="eyebrow">${icon('target')} ${t('เป้าหมายต่อไป')}</span><b class="goal-text">${who}${goal.text}</b>` : ''}
          ${
            pr
              ? `<div class="row level-row">${levelEmblem(pr.now, `lg ${pr.now.idx > pr.was.idx ? 'em-up' : ''}`)}${levelChip(pr.now, false)}<span class="tag good">+${pr.earned} ${t('แต้มสะสม')}</span>${
                  pr.now.idx > pr.was.idx ? '<span class="tag hot">LEVEL UP!</span>' : ''
                }</div>${levelBar(pr.now)}`
              : ''
          }
          ${
            pr?.fresh.length
              ? `<span class="eyebrow">${t('ปลดล็อกเหรียญใหม่!')}</span><div class="badge-shelf">${pr.fresh.map((b) => badgeHtml(b)).join('')}</div>`
              : ''
          }
        </div>`;
      })
      .join('');
  }
  // The "challenge" button after a game: the closest person to beat (winner first in a duel).
  function chaseGoal(g) {
    const order = g.players.map((_, i) => i).sort((a, b) => (b === g.winner) - (a === g.winner));
    for (const i of order) {
      const goal = nextGoal(g, i);
      if (goal?.above) return goal;
    }
    return null;
  }
  const chaseButton = (g) => {
    const goal = chaseGoal(g);
    return goal
      ? `<button class="btn" type="button" id="chase-btn">${icon('flame')} ${t('ท้าชิงกับ {name}', { name: nameOf(goal.above) })}</button>`
      : `<a class="btn" href="#challenge">${icon('flame')} ${t('ท้าทาย')}</a>`;
  };

  function gameDetailHtml(g, live) {
    if (g.mode === 'ipsc') return ipscResultHtml(g, live);
    const duel = g.mode === 'duel';
    const meta = `${Stats.categoryLabel(Stats.categoryOf(g))}${g.ts ? ` · ${fmtDate(g.ts)}` : ''}${g.trial ? ` · ${t('ทดลองเล่น')}` : ''}${
      can(ROLE.director) && g.charged ? ` · ${t('ชำระ {p}', { p: baht(g.price) })}` : ''
    }${refNote(g)}`;
    const winner =
      duel && g.ended === 'finished'
        ? `<div class="winner-banner">${icon('crown', 'crown')}<span class="eyebrow">WINNER</span><b>${g.winner >= 0 ? nameOf(g.players[g.winner]) : t('เสมอ!')}</b></div>`
        : '';

    let challenge = '';
    const c = live ? S.challenge : null;
    if (c && c.category === Stats.categoryOf(g) && g.ended === 'finished') {
      const best = Math.max(...g.players.map((p) => p.score));
      challenge =
        best > c.score
          ? `<div class="panel challenge-panel won"><span class="eyebrow">${icon('trophy')} CHALLENGE CLEAR</span><b>${t('ชนะสถิติของ {name} แล้ว! (+{n})', { name: nameOf(c), n: best - c.score })}</b></div>`
          : `<div class="panel challenge-panel"><span class="eyebrow">${icon('flame')} CHALLENGE</span><b>${t('ขาดอีก {n} แต้ม จะชนะ {name}', { n: c.score + 1 - best, name: nameOf(c) })}</b></div>`;
    }

    let celebrate = false;
    const cards = g.players
      .map((p, i) => {
        const s = standing(g, i);
        const maxPts = Math.max(1, ...p.zone_points.map((v) => Math.abs(v)));
        const combo = live ? S.combos[i]?.best : null;
        let badge = '';
        if (g.ended !== 'finished') badge = `<span class="tag">${t('ไม่นับอันดับ (หยุดก่อนหมดเวลา)')}</span>`;
        else if (s.record) {
          badge = `<span class="tag hot">${icon('flame')} ${t('สถิติใหม่ อันดับ 1!')}</span>`;
          celebrate = live;
        }
        else if (s.pb && p.score > s.pb.score) badge = `<span class="tag good">${t('ทำลายสถิติตัวเอง +{n}', { n: p.score - s.pb.score })}</span>`;
        else if (s.pb) badge = `<span class="tag">${t('สถิติตัวเอง {n}', { n: s.pb.score })}</span>`;
        return `
          <div class="panel result-card ${duel ? `lane-${i}` : ''} ${g.winner === i ? 'is-winner' : ''}">
            <div class="row">
              <div><div class="name">${p.member ? '⭐ ' : ''}${nameOf(p)}</div>${badge}
                ${p.gun || (can(ROLE.director) && g.charged) ? `<div class="muted small">${[p.gun ? t('ปืน {g}', { g: esc(p.gun) }) : '', can(ROLE.director) && g.charged ? baht(p.price) : '']
                  .filter(Boolean)
                  .join(' · ')}</div>` : ''}</div>
              <span class="spacer"></span>${medallion(s.grade)}
            </div>
            <div class="row baseline">
              <div class="big-score num">${p.score}</div><span class="muted">${t('แต้ม')}</span>
              <span class="spacer"></span>
              ${g.ended === 'finished' ? `<div class="rank-big">${rankChip(s.rank)}<span class="muted small">${t('จาก {n}', { n: s.total })}</span></div>` : ''}
            </div>
            <div class="kv">
              <div><b>${p.hits}</b><span>${t('ยิงโดน')}</span></div>
              <div><b>${p.misses}</b><span>${t('หลุดเป้า')}</span></div>
              <div><b>${p.wrong}</b><span>${t('ผิดจุด')}</span></div>
              <div><b>${p.accuracy_pct}%</b><span>${t('ความแม่น')}</span></div>
              <div><b>${fmtSeconds(p.rt_avg_ms)}</b><span>${t('เวลาเฉลี่ย')}</span></div>
              <div><b>${combo ? `×${combo}` : fmtSeconds(p.rt_best_ms)}</b><span>${combo ? t('คอมโบสูงสุด') : t('เร็วที่สุด')}</span></div>
            </div>
            <div class="zone-bars">
              ${ZONES.map(
                (z, zi) => `<div class="zone-bar"><span>${t(z)}</span><span class="track"><i style="width:${(Math.max(0, p.zone_points[zi]) / maxPts) * 100}%"></i></span><span class="v num">${t('{n} นัด', { n: p.zone_hits[zi] })} · <b>${p.zone_points[zi]}</b> ${t('แต้ม')}</span></div>`,
              ).join('')}
            </div>
          </div>`;
      })
      .join('');

    const actions = live
      ? `<button class="btn primary huge block" id="again-btn" type="button">${icon('replay')} ${t('เล่นซ้ำ')}${replayPrice(g)}</button>
         <div class="row two-btn">
           ${chaseButton(g)}
           <a class="btn" href="#ranking">${t('ดูอันดับ')}</a>
         </div>
         ${dareButton(g)}
         <button class="btn ghost block" id="home-btn" type="button">${t('หน้าแรก')}</button>`
      : `${dareButton(g)}<div class="row two-btn"><a class="btn" href="#history">${t('ประวัติทั้งหมด')}</a><a class="btn" href="#ranking">${t('อันดับ')}</a></div>`;

    return `
      <h1 class="page-title">${live ? `${t('สรุปผล')}${g.id ? ` · ${t('เกม #{id}', { id: g.id })}` : ''}` : t('เกม #{id}', { id: g.id })}</h1>
      <p class="muted">${meta}</p>
      ${celebrate ? confetti() : ''}
      <div class="stack">
        ${winner}${challenge}
        <div class="result-grid">${cards}</div>
        ${live ? afterGameHtml(g) : ''}
        ${cardQrPanel(g)}
        ${actions}
      </div>`;
  }

  // The QR for the shareable result card.
  function cardQrPanel(g) {
    return `<div class="panel qr-panel">
          ${qrSvg(CardLink.url(g), S.kiosk ? 420 : 168)}
          <div class="stack-sm">
            <b>${t('สแกนรับการ์ดผลการเล่น')}</b>
            <span class="muted small">${
              CardLink.publicBase()
                ? t('ปิด WiFi สนามแล้วสแกนด้วยเน็ตมือถือ จะได้รูปสรุปผลไว้เก็บหรือแชร์ · หรือกด "เปิดการ์ดในเครื่องนี้"')
                : t('ใช้มือถือที่ต่อ WiFi สนามสแกน QR นี้ จะได้รูปสรุปผลเกมนี้ไว้เก็บหรือแชร์')
            }</span>
            <a class="btn small open-here" href="#card/${g.id}">${t('เปิดการ์ดในเครื่องนี้')}</a>
          </div>
        </div>`;
  }

  // IPSC: the rounds in time order, each with its split, paired into targets.
  function ipscAnalysis(g) {
    const shots = (g.shots ?? [])
      .map(([lane, zone, round, at]) => ({ lane, zone, round, at }))
      .sort((a, b) => a.at - b.at);
    shots.forEach((s, i) => (s.split = i ? s.at - shots[i - 1].at : s.at));
    const targets = [];
    const open = new Map();
    for (const s of shots) {
      const key = `${s.lane}:${s.zone}`;
      if (s.round === 1) {
        const tg = { lane: s.lane, zone: s.zone, first: s, second: null };
        open.set(key, tg);
        targets.push(tg);
      } else if (open.has(key)) {
        open.get(key).second = s;
        open.delete(key);
      }
    }
    // Moving on: from the round that put the previous target out to this target's first round.
    let lastOut = null;
    for (const tg of targets) {
      tg.pair = tg.second ? tg.second.at - tg.first.at : null;
      tg.move = lastOut != null ? tg.first.at - lastOut : null;
      if (tg.second) lastOut = tg.second.at;
    }
    const pairs = targets.map((tg) => tg.pair).filter((v) => v != null);
    const moves = targets.map((tg) => tg.move).filter((v) => v != null && v >= 0);
    const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
    return {
      shots,
      targets,
      first: shots[0]?.at ?? null,
      avgSplit: shots.length > 1 ? (shots.at(-1).at - shots[0].at) / (shots.length - 1) : null,
      bestPair: pairs.length ? Math.min(...pairs) : null,
      avgPair: avg(pairs),
      avgMove: avg(moves),
    };
  }

  function ipscResultHtml(g, live) {
    const a = ipscAnalysis(g);
    const p = g.players?.[0] ?? { hits: 0, misses: 0 };
    const total = p.hits + p.misses;
    const name = p.name && p.name !== 'IPSC' ? `${p.member ? '⭐ ' : ''}${nameOf(p)}` : '';
    const done = g.ended === 'finished';
    // Ranked by time against runs with the same number of targets; a stopped run is not.
    const s = standing(g, 0);
    const row = Stats.rowOf(g, p);
    let badge = '';
    let celebrate = false;
    if (g.test) badge = `<span class="tag">${t('เกมทดสอบ · ไม่บันทึก ไม่ลงอันดับ')}</span>`;
    else if (!done) badge = `<span class="tag">${t('ไม่นับอันดับ (หยุดก่อนครบ)')}</span>`;
    else if (s.record) {
      badge = `<span class="tag hot">${icon('flame')} ${t('สถิติใหม่ อันดับ 1!')}</span>`;
      celebrate = live;
    } else if (s.pb && Stats.beats(row, s.pb)) badge = `<span class="tag good">${t('ทำลายสถิติตัวเอง เร็วขึ้น {n}', { n: Stats.gap(row, s.pb) })}</span>`;
    else if (s.pb) badge = `<span class="tag">${t('สถิติตัวเอง {n}', { n: fmtSplit(s.pb.time_ms) })}</span>`;
    let challenge = '';
    const c = live ? S.challenge : null;
    if (c && c.time_ms != null && c.category === Stats.categoryOf(g) && done && !g.test) {
      challenge = Stats.beats(row, c)
        ? `<div class="panel challenge-panel won"><span class="eyebrow">${icon('trophy')} CHALLENGE CLEAR</span><b>${t('ชนะสถิติของ {name} แล้ว! (เร็วกว่า {n})', { name: nameOf(c), n: Stats.gap(row, c) })}</b></div>`
        : `<div class="panel challenge-panel"><span class="eyebrow">${icon('flame')} CHALLENGE</span><b>${t('ช้ากว่า {name} อยู่ {n}', { n: Stats.gap(row, c), name: nameOf(c) })}</b></div>`;
    }
    const paid = can(ROLE.director) && g.charged ? baht(p.price) : '';
    const meta = [
      Stats.categoryLabel(Stats.categoryOf(g)),
      name,
      p.gun ? t('ปืน {g}', { g: esc(p.gun) }) : '',
      g.ts ? fmtDate(g.ts) : '',
      g.free ? t('เล่นฟรี') : '',
      paid ? t('ชำระ {p}', { p: paid }) : '',
    ].filter(Boolean);
    const refLine = refNote(g);
    const maxSplit = Math.max(1, ...a.shots.slice(1).map((s) => s.split));
    const where = (s) => `${t('หุ่น {n}', { n: s.lane + 1 })} · ${zoneName(s.zone)}`;
    const v = (ms) => (ms == null ? '–' : fmtSplit(ms));
    return `
      <h1 class="page-title">${live ? `${t('สรุปผล')}${g.id ? ` · ${t('เกม #{id}', { id: g.id })}` : ''}` : t('เกม #{id}', { id: g.id })} · IPSC test speed</h1>
      <p class="muted">${meta.join(' · ')}${refLine}</p>
      ${celebrate ? confetti() : ''}
      <div class="stack">
        ${challenge}
        <div class="panel ipsc-total">
          <div class="row"><span class="eyebrow">${icon('clock')} ${t('เวลารวม (จากสัญญาณถึงนัดสุดท้าย)')}</span><span class="spacer"></span>${
            done && !g.test ? `<div class="rank-big">${rankChip(s.rank)}<span class="muted small">${t('จาก {n}', { n: s.total })}</span></div>` : ''
          }</div>
          <div class="ipsc-time num">${fmtStopwatch(g.elapsed_ms)}<small>${t('วิ')}</small></div>
          <div class="row">${badge}
            <span class="tag ${done ? 'good' : ''}">${done ? t('เคลียร์ครบ {n} เป้า', { n: total }) : t('หยุดก่อนครบ · เคลียร์ {a}/{b} เป้า', { a: p.hits, b: total })}</span>
            <span class="muted small">${t('{n} นัด', { n: a.shots.length })}</span>
          </div>
          <div class="kv">
            <div><b>${v(a.first)}</b><span>${t('นัดแรก (จากสัญญาณ)')}</span></div>
            <div><b>${v(a.avgSplit)}</b><span>${t('ห่างเฉลี่ยต่อนัด')}</span></div>
            <div><b>${v(a.bestPair)}</b><span>${t('ดับเบิลแทปเร็วสุด')}</span></div>
            <div><b>${v(a.avgPair)}</b><span>${t('ดับเบิลแทปเฉลี่ย')}</span></div>
            <div><b>${v(a.avgMove)}</b><span>${t('ย้ายเป้าเฉลี่ย')}</span></div>
            <div><b>${p.hits}/${total}</b><span>${t('เป้าที่เคลียร์')}</span></div>
          </div>
        </div>
        <div class="panel stack-sm">
          <h2>${t('แต่ละเป้า')}</h2>
          <p class="muted small">${t('ดับเบิลแทป = ห่างระหว่างนัด 1 กับนัด 2 ในเป้าเดียวกัน · ย้ายเป้า = จากนัดที่ดับเป้าก่อนหน้าถึงนัดแรกของเป้านี้')}</p>
          <div class="table-wrap"><table class="ipsc-table">
            <thead><tr><th>#</th><th>${t('เป้า')}</th><th>${t('นัด 1')}</th><th>${t('นัด 2')}</th><th>${t('ดับเบิลแทป')}</th><th>${t('ย้ายเป้า')}</th></tr></thead>
            <tbody>${a.targets
              .map(
                (tg, i) => `<tr class="${tg.second ? '' : 'open'}"><td>${i + 1}</td><td>${where(tg)}</td><td class="num">${fmtStopwatch(tg.first.at)}</td>
                  <td class="num">${tg.second ? fmtStopwatch(tg.second.at) : '–'}</td><td class="num">${v(tg.pair)}</td><td class="num">${v(tg.move)}</td></tr>`,
              )
              .join('')}</tbody>
          </table></div>
        </div>
        <div class="panel stack-sm">
          <h2>${t('แต่ละนัด')}</h2>
          <div class="table-wrap"><table class="ipsc-table">
            <thead><tr><th>${t('นัด')}</th><th>${t('เวลา')}</th><th>${t('ห่างจากนัดก่อน')}</th><th>${t('เป้า')}</th></tr></thead>
            <tbody>${a.shots
              .map(
                (s, i) => `<tr><td>${i + 1}</td><td class="num">${fmtStopwatch(s.at)}</td>
                  <td class="num split">${i ? `<i style="width:${Math.round((s.split / maxSplit) * 100)}%"></i>+${fmtStopwatch(s.split)}` : `<span class="muted">${t('จากสัญญาณ')}</span> ${fmtStopwatch(s.at)}`}</td>
                  <td class="where">${where(s)}<br><span class="muted small">${t('นัด {r}', { r: s.round })}</span></td></tr>`,
              )
              .join('')}</tbody>
          </table></div>
        </div>
        ${live && !g.test ? afterGameHtml(g) : ''}
        ${g.id ? cardQrPanel(g) : ''}
        ${
          live && g.test
            ? `<button class="btn ghost block" id="home-btn" type="button">${t('หน้าแรก')}</button>`
            : live
            ? `<button class="btn primary huge block" id="again-btn" type="button">${icon('replay')} ${t('ยิงอีกครั้ง')}${replayPrice(g)}</button>
               <div class="row two-btn">
                 ${chaseButton(g)}
                 <a class="btn" href="#ranking">${t('ดูอันดับ')}</a>
               </div>
               ${dareButton(g)}
               <button class="btn ghost block" id="home-btn" type="button">${t('หน้าแรก')}</button>`
            : `${dareButton(g)}<div class="row two-btn"><a class="btn" href="#history">${t('ประวัติทั้งหมด')}</a><a class="btn" href="#ranking">${t('อันดับ')}</a></div>`
        }
      </div>`;
  }

  // The big screen in the middle of the range after a game: big numbers to read from the
  // firing line, and the card QR large enough to scan from a few steps away. The phone
  // page's buttons are not here: nobody touches the screen. Back to the idle boards after
  // SCREEN_RESULT_MS (Views.result.mount).
  const SCREEN_RESULT_MS = 120000;
  function screenResultHtml(g) {
    const ipsc = g.mode === 'ipsc';
    const duel = g.mode === 'duel';
    const done = g.ended === 'finished';
    let celebrate = false;
    const players = g.players
      .map((p, i) => {
        const s = standing(g, i);
        let rank;
        if (g.test) rank = `<span class="tag">${t('เกมทดสอบ · ไม่บันทึก ไม่ลงอันดับ')}</span>`;
        else if (!done) rank = `<span class="tag">${t('ไม่นับอันดับ (หยุดก่อนหมดเวลา)')}</span>`;
        else if (s.record) {
          rank = `<span class="tag hot sr-record">${icon('flame')} ${t('สถิติใหม่ อันดับ 1!')}</span>`;
          celebrate = true;
        } else rank = `<div class="rank-big">${rankChip(s.rank)}<span class="muted">${t('จาก {n}', { n: s.total })}</span></div>`;
        const total = p.hits + p.misses;
        const stats = ipsc
          ? [[`${p.hits}/${total}`, t('เป้าที่เคลียร์')], [(g.shots ?? []).length, t('นัด')]]
          : [[p.hits, t('ยิงโดน')], [`${p.accuracy_pct}%`, t('ความแม่น')], [fmtSeconds(p.rt_avg_ms), t('เวลาเฉลี่ย')]];
        const winner = duel && done && g.winner === i;
        return `<div class="panel sr-player ${duel ? `lane-${i}` : ''} ${winner ? 'is-winner' : ''}">
          ${winner ? `<span class="eyebrow sr-crown">${icon('crown')} WINNER</span>` : ''}
          <div class="row"><b class="sr-name">${p.member ? '⭐ ' : ''}${nameOf(p)}</b><span class="spacer"></span>${ipsc ? '' : medallion(s.grade)}</div>
          <div class="sr-score num">${ipsc ? fmtStopwatch(g.elapsed_ms) : `<span class="sr-count" data-to="${p.score}">${p.score}</span>`}<small>${ipsc ? t('วิ') : t('แต้ม')}</small></div>
          ${rank}
          <div class="sr-stats">${stats.map(([v, label]) => `<div><b class="num">${v}</b><span>${label}</span></div>`).join('')}</div>
        </div>`;
      })
      .join('');
    const tie = duel && done && g.winner < 0 ? `<div class="winner-banner">${icon('crown', 'crown')}<b>${t('เสมอ!')}</b></div>` : '';
    const onData = Boolean(CardLink.publicBase());
    const qr =
      g.id && !g.test
        ? `<div class="panel sr-qr">
             ${qrSvg(CardLink.url(g), 520)}
             <b>${t('สแกนรับการ์ดผลการเล่น')}</b>
             <ol class="sr-steps">
               <li>${onData ? t('ปิด WiFi สนาม ใช้เน็ตมือถือ') : t('ใช้มือถือที่ต่อ WiFi สนาม')}</li>
               <li>${t('เปิดกล้องมือถือ สแกน QR นี้')}</li>
               <li>${t('บันทึกรูป · แชร์ท้าเพื่อน')}</li>
               ${onData ? `<li>${t('กลับบ้านแล้วเปิดดูได้อีกที่ ประวัติ › การ์ดของฉัน')}</li>` : ''}
             </ol>
           </div>`
        : '';
    return `<div class="screen-result">
      ${celebrate ? confetti() : ''}
      <div class="sr-head">
        <span class="eyebrow">${icon('target')} ${done ? 'GAME OVER' : t('หยุดเกม')}${g.id ? ` · ${t('เกม #{id}', { id: g.id })}` : ''}</span>
        <h1 class="page-title">${t('สรุปผล')}</h1>
        <p class="muted">${Stats.categoryLabel(Stats.categoryOf(g))}</p>
      </div>
      <div class="sr-body ${qr ? '' : 'no-qr'}">
        <div class="sr-players ${duel ? 'duel' : ''}">${tie}${players}</div>
        ${qr}
      </div>
      <div class="sr-timer" aria-hidden="true"><i style="animation-duration:${SCREEN_RESULT_MS}ms"></i></div>
    </div>`;
  }

  const SR_COUNT_MS = 1400; // the big screen's score counting up from 0
  Views.result = {
    // Big screen: each score runs up from 0 like a game's tally, then the grade lands.
    countUp(root) {
      const els = $$('.sr-count', root);
      if (!els.length || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      const start = performance.now();
      const step = (now) => {
        const k = Math.min(1, (now - start) / SR_COUNT_MS);
        const ease = 1 - (1 - k) ** 3;
        els.forEach((el) => (el.textContent = String(Math.round(Number(el.dataset.to) * ease))));
        if (k < 1 && els[0].isConnected) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    },
    html() {
      if (!S.result) return `<h1 class="page-title">${t('ยังไม่มีผลการเล่น')}</h1><a class="btn primary" href="#home">${t('หน้าแรก')}</a>`;
      if (S.kiosk) return screenResultHtml(S.result);
      const mine = S.result.players.map((p) => memberById(p.member)).filter(Boolean);
      return (
        gameDetailHtml(S.result, true) +
        mine.map((m) => `<a class="btn ghost block" href="#me/${m.id}">⭐ ${t('ประวัติของ {name}', { name: esc(m.name) })}</a>`).join('')
      );
    },
    mount(root) {
      const g = S.result;
      if (!g) return;
      if (S.kiosk) {
        // Big screen: leave the card QR up for 2 minutes, then back to the idle screen.
        clearTimeout(this.backTimer);
        this.backTimer = setTimeout(() => route() === 'result' && go('screen'), SCREEN_RESULT_MS);
        this.countUp(root);
      }
      $('#again-btn', root)?.addEventListener('click', () => {
        // Same players, same rules, straight back into the countdown (or the payment page).
        Object.assign(S.setup, replaySetup(g));
        startGame();
      });
      bindDare(root, g);
      $('#chase-btn', root)?.addEventListener('click', () => {
        const goal = chaseGoal(g);
        if (goal?.above) setChallenge(goal.above);
      });
      $('#home-btn', root)?.addEventListener('click', () => {
        send({ t: 'reset' });
        S.challenge = null;
        go('home');
      });
    },
  };

  Views.game = {
    html: loading,
    async mount(root) {
      await Stats.load(true);
      if (route() !== 'game') return;
      const g = S.history.find((x) => String(x.id) === routeParam()) ?? Sales.data?.rows.find((x) => String(x.id) === routeParam());
      root.innerHTML = g ? gameDetailHtml(g, false) : `<h1 class="page-title">${t('ไม่พบเกมนี้')}</h1><a class="btn" href="#history">${t('ประวัติ')}</a>`;
      if (g) bindDare(root, g);
      if (!g || !can(ROLE.director)) return;
      root.insertAdjacentHTML('beforeend', `<button class="btn ghost block delete-toggle" type="button" id="g-delete">${icon('trash')} ลบเกมนี้ (ผู้ดูแล)</button>`);
      $('#g-delete', root).addEventListener('click', async () => {
        if (await GameDelete.run([g])) go('history');
      });
    },
  };

  // ------------------------------------------------------------------ views: ranking

  // Ranking: a season leaderboard. Period tabs with the time left before the board
  // resets, mode cards, a podium, rows with level and the gap to the row above, and a bar
  // pinned at the bottom with where you stand (members signed in here, or the last name
  // typed on this phone) and what it takes to climb.
  Views.ranking = {
    filter() {
      const f = S.ranking ?? { mode: S.setup.mode, difficulty: S.setup.difficulty, duration: S.setup.duration };
      return { period: 'week', ...f };
    },
    // IPSC boards are per number of targets: the counts that have runs, plus today's setup.
    ipscCounts() {
      const counts = new Set(Stats.categories().filter((c) => Stats.timed(c)).map((c) => Number(c.split('|')[1])));
      const now = ipscTargetCount();
      if (now) counts.add(now);
      return [...counts].sort((a, b) => a - b);
    },
    category(f) {
      if (f.mode !== IPSC) return Stats.category(f.mode, f.difficulty, f.duration);
      const counts = this.ipscCounts();
      const n = counts.includes(f.targets) ? f.targets : counts.includes(ipscTargetCount()) ? ipscTargetCount() : counts[0] ?? 0;
      return Stats.category(IPSC, 0, 0, n);
    },
    // When the period's board starts over.
    resetsAt(period) {
      const start = new Date(Stats.periodStart(period));
      if (period === 'day') start.setDate(start.getDate() + 1);
      else if (period === 'week') start.setDate(start.getDate() + 7);
      else if (period === 'month') start.setMonth(start.getMonth() + 1);
      else return 0;
      return start.getTime();
    },
    resetText(period) {
      const at = this.resetsAt(period);
      if (!at) return t('สถิติตลอดกาล ไม่มีรีเซ็ต');
      const mins = Math.max(1, Math.round((at - Date.now()) / 60000));
      const d = Math.floor(mins / 1440);
      const h = Math.floor((mins % 1440) / 60);
      const left = d ? t('{d} วัน {h} ชม.', { d, h }) : h ? t('{h} ชม. {m} นาที', { h, m: mins % 60 }) : t('{m} นาที', { m: mins });
      return t('เริ่มใหม่ในอีก {left}', { left });
    },
    // Who "you" are on this phone: members signed in here, else the last name typed.
    mine() {
      const keys = new Set(S.members.map((m) => `m:${m.id}`));
      const name = (S.lastNames?.[0] ?? '').trim();
      if (name) keys.add(Stats.nameKey({ name }));
      return keys;
    },
    html() {
      const f = this.filter();
      const seg = (group, items, value, cls = '') =>
        `<div class="rk-seg ${cls}" data-group="${group}">${items
          .map(([v, label]) => `<button class="chip" type="button" data-v="${v}" aria-pressed="${v === value}">${label}</button>`)
          .join('')}</div>`;
      const modes = [
        [POINTS, 'trophy', t('แต้มสะสม'), t('รวมทุกโหมด')],
        [1, 'target', t('เล่นคนเดียว'), 'SOLO'],
        [2, 'swords', t('ดวล 2 คน'), 'VERSUS'],
        [IPSC, 'clock', 'IPSC', t('จับเวลา')],
      ];
      return `
        <section class="rk-hero">
          <span class="eyebrow">${icon('trophy')} SEASON · ${periodName(f.period)}</span>
          <h1 class="rk-title">${t('อันดับ')}</h1>
          <span class="rk-reset">${icon('clock')} ${this.resetText(f.period)}</span>
          ${seg('period', PERIODS.map((p) => [p, periodName(p)]), f.period, 'rk-tabs')}
        </section>
        <div id="rk-levels">${rankInfoHtml(null)}</div>
        <div class="rk-modes" data-group="mode">${modes
          .map(
            ([v, ic, label, sub]) => `<button class="rk-mode ${v === POINTS ? 'points' : ''}" type="button" data-v="${v}" aria-pressed="${v === f.mode}">
              ${icon(ic)}<b>${label}</b><small>${sub}</small></button>`,
          )
          .join('')}</div>
        <div class="rk-sub" id="rank-filters">
          ${
            f.mode === POINTS
              ? ''
              : f.mode === IPSC
                ? seg('targets', this.ipscCounts().map((n) => [n, t('{n} เป้า', { n })]), Number(this.category(f).split('|')[1]))
                : `${seg('difficulty', DIFFICULTY.map((d, i) => [i, t(d)]), f.difficulty)}
                   ${seg('duration', DURATIONS.map((d) => [d, t('{s} วิ', { s: d })]), f.duration)}`
          }
          <div class="rk-seg" data-group="members"><button class="chip member" type="button" data-v="${f.members ? 0 : 1}" aria-pressed="${Boolean(f.members)}">⭐ ${t('เฉพาะสมาชิก')}</button></div>
        </div>
        <div id="rk-me"></div>
        <div id="board">${loading()}</div>`;
    },
    async mount(root) {
      // The IPSC target counts come from the history.
      if (this.filter().mode === IPSC && !S.history) Stats.load().then(() => route() === 'ranking' && render());
      // Rebuilt on every render (#view itself is not: no listener on root).
      const onPick = (ev) => {
        const chip = ev.target.closest('[data-group] [data-v], [data-period]');
        if (!chip) return;
        const f = this.filter();
        if (chip.dataset.period) f.period = chip.dataset.period;
        else {
          const group = chip.closest('[data-group]').dataset.group;
          f[group] = group === 'period' ? chip.dataset.v : group === 'members' ? chip.dataset.v === '1' : Number(chip.dataset.v);
        }
        S.ranking = f;
        saved.set('ranking', f);
        render();
      };
      for (const sel of ['.rk-hero', '.rk-modes', '#rank-filters', '#board']) $(sel, root).addEventListener('click', onPick);
      // A long board: find a name, see more, jump to your own place.
      this.q = '';
      this.shown = RK_PAGE;
      $('#board', root).addEventListener('input', (ev) => {
        if (ev.target.id !== 'rk-q') return;
        this.q = ev.target.value;
        this.drawRows(root);
      });
      $('#board', root).addEventListener('click', (ev) => {
        if (ev.target.closest('#rk-more')) {
          this.shown += RK_PAGE;
          this.drawRows(root);
        }
      });
      $('#rk-me', root).addEventListener('click', (ev) => {
        if (!ev.target.closest('#rk-find-me')) return;
        $('#board .rk-list li.me', root)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
      await Stats.load();
      if (route() !== 'ranking') return;
      const f = this.filter();
      // Lifetime points give each player's level chip.
      this.levels = new Map(Stats.pointsBoard('all').map((p) => [Stats.who(p), Progress.level(p.points)]));
      // Which levels there are and the points each takes, with this phone's player on it.
      const myLevel = [...this.mine()].map((k) => this.levels.get(k)).find(Boolean) ?? null;
      if (myLevel) $('#rk-levels', root).innerHTML = rankInfoHtml(myLevel);
      if (f.mode === POINTS) return this.drawPoints(root, f);
      const category = this.category(f);
      const board = Stats.membersOnly(Stats.periodBoard(category, f.period), f.members);
      const allTime = f.period === 'all' ? null : Stats.membersOnly(Stats.board(category), f.members)[0];
      const box = $('#board', root);
      if (!board.length) {
        box.innerHTML = this.empty(
          allTime ? t('{period} ยังไม่มีใครเล่นโหมดนี้', { period: periodName(f.period) }) : t('ยังไม่มีใครเล่นโหมดนี้'),
          allTime ? `<button class="btn ghost" type="button" data-period="all">${t('ดูอันดับตลอดกาล')}</button>` : '',
          f,
        );
        return;
      }
      const timed = board[0].time_ms != null;
      box.innerHTML = `
        ${this.podium(board, { href: (r) => `#game/${r.id}`, value: (r) => Stats.value(r), unit: () => (timed ? t('วิ') : t('แต้ม')) })}
        <button class="btn primary block rk-beat" type="button" id="beat-1">${icon('flame')} ${t('ท้าชิงอันดับ 1 · {score}', { score: Stats.valueText(board[0]) })}</button>
        ${
          allTime && board[0] !== allTime && Stats.beats(allTime, board[0])
            ? `<a class="rk-record" href="#game/${allTime.id}">${icon('crown')}<span>${t('สถิติตลอดกาล {score} โดย {name}', {
                score: Stats.valueText(allTime),
                name: starName(allTime),
              })}</span></a>`
            : ''
        }
        ${this.rows(board, {
          href: (r) => `#game/${r.id}`,
          value: (r) => Stats.value(r),
          sub: (r) => whenNo(r),
          gap: (r, above) => (timed ? `+${fmtStopwatch(r.time_ms - above.time_ms)}` : `−${above.score - r.score}`),
          extra: (r) => (timed ? '' : gradeBadge(Stats.grade(r), 'sm')),
        })}
        <p class="muted small rk-foot">${t('{period} · แสดงผลดีที่สุดของแต่ละคน', { period: periodName(f.period) })}</p>${this.membersNote(f)}`;
      this.drawRows(root);
      $('#beat-1', root).addEventListener('click', () => setChallenge(board[0]));
      this.drawMe(root, board, {
        gap: (me, above) => (timed ? t('เร็วขึ้นอีก {gap}', { gap: Stats.gap(me, above) }) : t('อีก {n} แต้ม', { n: above.score - me.score + 1 })),
        challenge: true,
      });
    },
    // Season points: every mode on one board.
    drawPoints(root, f) {
      const board = Stats.membersOnly(Stats.pointsBoard(f.period), f.members);
      const box = $('#board', root);
      if (!board.length) {
        box.innerHTML = this.empty(t('{period} ยังไม่มีใครเก็บแต้ม', { period: periodName(f.period) }), '', f);
        return;
      }
      box.innerHTML = `
        ${this.podium(board, { href: (p) => `#game/${p.last.id}`, value: (p) => p.points, unit: () => t('แต้ม') })}
        ${this.rows(board, {
          href: (p) => `#game/${p.last.id}`,
          value: (p) => p.points,
          sub: (p) => t('{n} เกม', { n: p.games }),
          gap: (p, above) => `−${above.points - p.points}`,
          extra: () => '',
        })}
        ${this.membersNote(f)}`;
      this.drawRows(root);
      this.drawMe(root, board, { gap: (me, above) => t('อีก {n} แต้ม', { n: above.points - me.points + 1 }), challenge: false });
    },
    empty(title, more, f) {
      return `<div class="panel rk-empty stack-sm">${icon('trophy')}<b>${title}</b>
        <p class="muted">${t('ไปเล่นเป็นคนแรก แล้วชื่อคุณจะอยู่บนสุด')}</p>
        <div class="row"><a class="btn primary" href="#home">${t('เล่นเลย')}</a>${more}</div>${this.membersNote(f)}</div>`;
    },
    // Members only: why, and how a guest gets on the board.
    membersNote(f) {
      return f.members
        ? `<p class="muted small">⭐ ${t('อันดับนี้นับเฉพาะสมาชิก ชื่อที่แขกพิมพ์เองจึงแอบอ้างไม่ได้ สมัครสมาชิกฟรีที่หน้าเลือกโหมด')}</p>`
        : '';
    },
    // A round badge with the player's initial, coloured from their name.
    avatar(r) {
      const name = playerName(r.name ?? '').trim();
      let hue = 0;
      for (const ch of name) hue = (hue * 31 + ch.codePointAt(0)) % 360;
      return `<span class="rk-avatar" style="--hue:${hue}">${esc([...name][0] ?? '?')}</span>`;
    },
    levelOf(r) {
      const lv = this.levels?.get(Stats.who(r));
      return lv ? levelChip(lv) : '';
    },
    // Second, first, third: the usual podium order.
    podium(board, { href, value, unit }) {
      const mine = this.mine();
      return `<div class="rk-podium">${[board[1], board[0], board[2]]
        .map((r, i) => {
          const place = [2, 1, 3][i];
          if (!r) return `<span class="rk-step step-${place} empty"><em>${place}</em></span>`;
          return `<a class="rk-step step-${place} ${mine.has(Stats.who(r)) ? 'me' : ''}" href="${href(r)}">
              ${place === 1 ? `<span class="rk-crown">${icon('crown')}</span>` : ''}
              ${this.avatar(r)}
              <b class="nm">${starName(r)}</b>${this.levelOf(r)}
              <span class="pts num">${value(r)}</span><span class="muted small">${unit(r)}</span>
              <span class="rk-base"><em>${place}</em></span></a>`;
        })
        .join('')}</div>`;
    },
    // Fourth place on (the podium has the first three). Drawn into #rk-rows by drawRows:
    // a page at a time, a name search over the whole board, and your own place with the
    // players around it even when it is far down a board of thousands.
    rows(board, opts) {
      this.rowArgs = { board, opts };
      if (board.length <= 3) return '';
      return `<div class="rk-rows">
          ${board.length > 10 ? `<input type="search" id="rk-q" class="rk-q" autocomplete="off" placeholder="${t('ค้นหาชื่อในอันดับ ({n} คน)', { n: board.length })}" value="${esc(this.q ?? '')}">` : ''}
          <div id="rk-rows"></div>
        </div>`;
    },
    rowHtml(r, i, { href, value, sub, gap, extra }, board, mine) {
      const tier = i < 10 ? 'elite' : '';
      return `<li class="${tier} ${mine.has(Stats.who(r)) ? 'me' : ''}"><a href="${href(r)}">
          <span class="rk-rank num">${i + 1}</span>${this.avatar(r)}
          <span class="nm">${starName(r)}<small>${this.levelOf(r)} ${sub(r)}</small></span>
          ${extra(r)}<span class="rk-val"><b class="num pts">${value(r)}</b>${i > 0 ? `<small class="rk-gap num">${gap(r, board[i - 1])}</small>` : ''}</span></a></li>`;
    },
    drawRows(root) {
      const box = $('#rk-rows', root);
      if (!box || !this.rowArgs) return;
      const { board, opts } = this.rowArgs;
      const mine = this.mine();
      const q = (this.q ?? '').trim().toLowerCase();
      let items;
      if (q) {
        items = board.map((_, i) => i).filter((i) => playerName(board[i].name ?? '').toLowerCase().includes(q)).slice(0, RK_PAGE);
      } else {
        const end = Math.min(board.length, this.shown ?? RK_PAGE);
        items = [];
        for (let i = 3; i < end; i++) items.push(i);
        // Your place beyond this page: a gap, then you with two either side.
        const me = board.findIndex((r) => mine.has(Stats.who(r)));
        if (me >= end) {
          items.push('gap');
          for (let i = Math.max(end, me - 2); i <= Math.min(board.length - 1, me + 2); i++) items.push(i);
        }
      }
      const list = items
        .map((i) => (i === 'gap' ? `<li class="rk-gap-row" aria-hidden="true">⋮</li>` : this.rowHtml(board[i], i, opts, board, mine)))
        .join('');
      const end = Math.min(board.length, this.shown ?? RK_PAGE);
      box.innerHTML = q && !items.length
        ? `<p class="muted center">${t('ไม่พบชื่อนี้ในอันดับ')}</p>`
        : `<ol class="rk-list">${list}</ol>${
            !q && board.length > end
              ? `<button class="btn ghost block" type="button" id="rk-more">${t('ดูอันดับ {a}–{b}', { a: end + 1, b: Math.min(board.length, end + RK_PAGE) })}</button>`
              : ''
          }`;
    },
    // Pinned bar: where you stand and the gap to the next place.
    drawMe(root, board, { gap, challenge }) {
      const box = $('#rk-me', root);
      const mine = this.mine();
      const i = board.findIndex((r) => mine.has(Stats.who(r)));
      if (i < 0) {
        box.innerHTML = mine.size
          ? `<div class="rk-me-bar"><span>${t('คุณยังไม่อยู่ในอันดับนี้')}</span><span class="spacer"></span><a class="btn primary small" href="#home">${t('เล่นเลย')}</a></div>`
          : '';
        return;
      }
      const me = board[i];
      const above = board[i - 1];
      box.innerHTML = `<div class="rk-me-bar">
          <button class="rk-rank num" type="button" id="rk-find-me" title="${t('ดูตำแหน่งของฉันในตาราง')}">${i + 1}<small>/${board.length}</small></button>
          <span class="nm"><b>${t('คุณ')} · ${starName(me)} ${this.levelOf(me)}</b><small>${
            above ? t('{gap} จะแซง {name}', { gap: gap(me, above), name: starName(above) }) : t('คุณคืออันดับ 1! 👑')
          }</small></span>
          <span class="spacer"></span>
          ${
            challenge && above
              ? `<button class="btn primary small" type="button" id="rk-chase">${icon('flame')} ${t('ท้าชิง #{n}', { n: i })}</button>`
              : `<a class="btn primary small" href="#home">${t('เล่นเลย')}</a>`
          }
        </div>`;
      $('#rk-chase', box)?.addEventListener('click', () => setChallenge(above));
    },
  };

  const RK_PAGE = 50; // ranking rows drawn at a time

  // ------------------------------------------------------------------ views: challenge

  Views.challenge = {
    html() {
      return `
        <h1 class="page-title">${t('ท้าทาย')}</h1>
        <p class="muted">${icon('flame')} ${t('เลือกสถิติที่อยากล้ม แล้วเล่นกติกาเดียวกันทันที')}</p>
        <div id="challenges" class="stack">${loading()}</div>`;
    },
    async mount(root) {
      await Stats.load();
      if (route() !== 'challenge') return;
      const cats = Stats.categories();
      const box = $('#challenges', root);
      if (!cats.length) {
        box.innerHTML = `<div class="panel"><b>${t('ยังไม่มีสถิติให้ท้าทาย')}</b><p class="muted">${t('เล่นเกมแรกเพื่อสร้างสถิติ')}</p><a class="btn primary" href="#home">${t('เล่นเลย')}</a></div>`;
        return;
      }
      const targets = [];
      box.innerHTML = cats
        .map((cat) => {
          const board = Stats.board(cat);
          const picks = [0, 2, 9].filter((i) => board[i]);
          return `
            <div class="panel challenge-cat">
              <div class="row"><b>${Stats.categoryLabel(cat)}</b><span class="spacer"></span><span class="muted small">${t('{n} เกม', { n: board.length })}</span></div>
              <div class="record-holder">${rankChip(1)}<span class="nm">${esc(board[0].name)}</span><span class="pts num">${Stats.value(board[0])}</span>${
                Stats.timed(cat) ? '' : gradeBadge(Stats.grade(board[0]), 'sm')
              }</div>
              <div class="row">${picks
                .map((i) => {
                  targets.push(board[i]);
                  return `<button class="btn ${i === 0 ? 'primary' : ''} small" type="button" data-target="${targets.length - 1}">${t('ท้าชิงอันดับ {n} · {score}', { n: i + 1, score: Stats.valueText(board[i]) })}</button>`;
                })
                .join('')}</div>
            </div>`;
        })
        .join('');
      box.addEventListener('click', (ev) => {
        const idx = ev.target.closest('[data-target]')?.dataset.target;
        if (idx != null) setChallenge(targets[Number(idx)]);
      });
    },
  };

  // ------------------------------------------------------------------ views: history and players

  const historyTabs = (active) => `
    <div class="chips compact history-tabs">
      <a class="chip" href="#history" aria-pressed="${active === 'history'}">${t('เกมล่าสุด')}</a>
      <a class="chip" href="#players" aria-pressed="${active === 'players'}">${t('ผู้เล่นทั้งหมด')}</a>
      <a class="chip" href="#me" aria-pressed="${active === 'me'}">⭐ ${t('ประวัติของฉัน')}</a>
    </div>`;

  // Every game for the staff views (report, full history): the SD card archive when
  // there is one, else the board's last 300.
  const Sales = {
    data: null,
    async load() {
      if (!DEMO && !CLOUD) {
        try {
          const res = await fetch('/api/archive.jsonl');
          if (res.ok) {
            const rows = (await res.text())
              .split('\n')
              .map((l) => {
                try {
                  return l.trim() ? JSON.parse(l) : null;
                } catch {
                  return null;
                }
              })
              .filter(Boolean);
            if (rows.length) return (this.data = { rows: rows.filter(notDeleted), source: 'sd' });
          }
        } catch {
          /* no card: fall back to the board's history */
        }
      }
      return (this.data = { rows: S.history ?? [], source: 'board' });
    },
  };

  // The game that replaced a game stopped for a restart: the next one pointing to the
  // same paid game (restarts of restarts all point to the first, paid one).
  function replayOf(g) {
    const paid = g.ref || g.id;
    const list = [...(S.history ?? []), ...(Sales.data?.rows ?? [])];
    return list.filter((x) => x.ref === paid && x.id > g.id).sort((a, b) => a.id - b.id)[0]?.id ?? null;
  }

  // Every game shows its number, so "#12" in a reference can be found in the list.
  const gameNo = (g) => (g.id ? `<span class="game-no num">#${g.id}</span> ` : '');
  const whenNo = (g) => `${fmtDate(g.ts) ? `${fmtDate(g.ts)} · ` : ''}#${g.id}`;

  // Shared look of one game in a list: mode, when, every player's numbers, gun,
  // member star, and (staff only) what was paid.
  function gameRowHtml(g, opts = {}) {
    const tags = [
      g.trial ? `<span class="tag">${t('ทดลองเล่น')}</span>` : '',
      g.free ? `<span class="tag">👑 ${t('เล่นฟรี')}</span>` : '',
      g.restarted
        ? `<span class="tag warn">${
            replayOf(g) ? t('หยุดเพราะขัดข้อง · เล่นใหม่ที่เกม #{id}', { id: replayOf(g) }) : t('หยุดเพราะขัดข้อง · เริ่มเล่นใหม่แล้ว')
          }</span>`
        : g.ended === 'stopped'
          ? `<span class="tag">${t('หยุดก่อนหมดเวลา')}</span>`
          : '',
      g.ref ? `<span class="tag">${icon('replay')} ${t('เล่นใหม่ไม่คิดเงิน · อ้างอิงเกม #{id}', { id: g.ref })}</span>` : '',
      opts.money && g.charged ? `<span class="tag good">${baht(g.price)}${g.pay ? ` · ${payName(g.pay)}` : ''}</span>` : '',
    ].join('');
    const picked = opts.pick?.has(g.id);
    const open = opts.pick
      ? `<label class="pick-row${picked ? ' picked' : ''}"><input type="checkbox" class="pick-box" data-pick="${g.id}"${picked ? ' checked' : ''} aria-label="เลือกเกม #${g.id}"><div class="panel game-row">`
      : `<a class="panel game-row" href="#game/${g.id}">`;
    return `${open}
      <div class="row"><b>${gameNo(g)}${Stats.categoryLabel(Stats.categoryOf(g))}</b><span class="spacer"></span><span class="muted small">${fmtDate(g.ts)}</span></div>
      ${tags ? `<div class="row tags">${tags}</div>` : ''}
      <div class="hp-list">${g.players
        .map(
          (p, i) => `<div class="hp-line">
            <span class="nm">${g.winner === i ? '👑 ' : ''}${p.member ? '⭐ ' : ''}${nameOf(p)}</span>
            ${
              g.mode === 'ipsc'
                ? `<b class="num">${fmtSplit(g.elapsed_ms)}</b>
            <span class="muted small">${t('เคลียร์ {a}/{b} เป้า', { a: p.hits, b: p.hits + p.misses })}`
                : `<b class="num">${p.score}</b>${gradeBadge(Stats.grade(p), 'sm')}
            <span class="muted small">${t('โดน {h} · หลุด {m} · ผิด {w} · แม่น {a}%', { h: p.hits, m: p.misses, w: p.wrong, a: p.accuracy_pct })}`
            }${
              p.gun ? ` · ${esc(p.gun)}` : ''
            }</span>
          </div>`,
        )
        .join('')}</div>
    ${opts.pick ? '</div></label>' : '</a>'}`;
  }

  // Filters for lists of games: free text (player name), mode, date range.
  const GameFilter = {
    modes: [
      ['all', 'ทั้งหมด'],
      ['solo', 'เล่นคนเดียว'],
      ['duel', 'ดวล 2 คน'],
    ],
    html(f, idPrefix) {
      return `<div class="panel stack filter-panel">
        <input type="search" id="${idPrefix}-q" placeholder="${t('ค้นหาชื่อผู้เล่น')}" value="${esc(f.q ?? '')}" autocomplete="off">
        <div class="chips compact" id="${idPrefix}-mode">${this.modes
          .map(([k, label]) => `<button class="chip" type="button" data-v="${k}" aria-pressed="${(f.mode ?? 'all') === k}">${t(label)}</button>`)
          .join('')}</div>
        <details class="date-range" ${f.from || f.to ? 'open' : ''}>
          <summary>${icon('clock')} ${t('เลือกช่วงวันที่')}</summary>
          <div class="grid-2">
            <label class="field small">${t('ตั้งแต่วันที่')}<input type="date" id="${idPrefix}-from" value="${f.from ?? ''}"></label>
            <label class="field small">${t('ถึงวันที่')}<input type="date" id="${idPrefix}-to" value="${f.to ?? ''}"></label>
          </div>
        </details>
      </div>`;
    },
    bind(root, f, idPrefix, onChange) {
      $(`#${idPrefix}-q`, root).addEventListener('input', (ev) => {
        f.q = ev.target.value;
        onChange();
      });
      $(`#${idPrefix}-mode`, root).addEventListener('click', (ev) => {
        const chip = ev.target.closest('.chip');
        if (!chip) return;
        f.mode = chip.dataset.v;
        $$(`#${idPrefix}-mode .chip`, root).forEach((c) => c.setAttribute('aria-pressed', String(c === chip)));
        onChange();
      });
      for (const k of ['from', 'to']) {
        $(`#${idPrefix}-${k}`, root).addEventListener('change', (ev) => {
          f[k] = ev.target.value;
          onChange();
        });
      }
    },
    apply(games, f) {
      const q = (f.q ?? '').trim().toLowerCase();
      const from = f.from ? dayMs(f.from) : null;
      const to = f.to ? dayMs(f.to) + 86400000 : null;
      return games.filter(
        (g) =>
          (!f.mode || f.mode === 'all' || Stats.modeKey(g.mode) === f.mode) &&
          (!q || g.players.some((p) => String(p.name).toLowerCase().includes(q))) &&
          (from == null || (g.ts && g.ts >= from)) &&
          (to == null || (g.ts && g.ts < to)),
      );
    },
  };
  // "YYYY-MM-DD" (a date input) -> local midnight in ms.
  const dayMs = (v) => {
    const [y, m, d] = v.split('-').map(Number);
    return new Date(y, m - 1, d).getTime();
  };
  const dayInput = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  // Deleting games (admins): from the history list (pick several) or one game's page.
  // The hub deletes them from the board, the SD card and the cloud.
  const GameDelete = {
    MAX: 20, // per delete, the hub's kMaxDeleteGames

    // A confirmation sheet that shows exactly what goes: when, mode, players, takings.
    confirm(games) {
      const money = games.reduce((sum, g) => sum + (g.charged ? Number(g.price) || 0 : 0), 0);
      const rows = [...games]
        .sort((a, b) => b.id - a.id)
        .map(
          (g) => `<li><div class="row"><b>${gameNo(g)}${Stats.categoryLabel(Stats.categoryOf(g))}</b><span class="spacer"></span><span class="muted small">${
            fmtDate(g.ts)
          }</span></div><span class="muted small">${g.players.map((p) => `${nameOf(p)} ${Stats.value(Stats.rowOf(g, p))}`).join(' · ')}${
            g.charged ? ` · ${baht(g.price)}` : ''
          }</span></li>`,
        )
        .join('');
      return Dialog.confirm(`ลบ ${games.length} เกม?`, {
        html: `<ul class="confirm-list">${rows}</ul>
          <p class="muted small">ลบออกจากบอร์ด SD card และ cloud${money ? ` ยอดขาย <b class="warn-text">${baht(money)}</b> จะหายจากรายงานด้วย` : ''} ย้อนกลับไม่ได้</p>`,
        ok: 'ลบถาวร',
        danger: true,
      });
    },

    // Asks, then sends. True once the command is on its way.
    async run(games) {
      if (!games.length || !(await this.confirm(games))) return false;
      const ids = games.map((g) => g.id).sort((a, b) => a - b);
      if (!CLOUD) return send({ t: 'delete_games', ids }); // the hub answers with games_deleted
      // From the public site the hub picks the command up from the cloud.
      try {
        await CloudAuth.command('delete_games', { ids });
      } catch (err) {
        toast(`ส่งคำสั่งไม่ได้ (${err.message})`, 'bad');
        return false;
      }
      toast(`ส่งคำสั่งลบ ${ids.length} เกมแล้ว hub จะลบเมื่อออนไลน์`, 'ok');
      for (const id of ids) Deleted.add(id);
      S.history = S.history?.filter(notDeleted) ?? null;
      return true;
    },
  };

  Views.history = {
    filter: { mode: 'all' },
    shown: 60,
    picking: false,     // admin: tapping a row selects it for deleting
    picked: new Set(),
    html() {
      return `<h1 class="page-title">${t('ประวัติการเล่น')}</h1>${historyTabs('history')}
        ${can(ROLE.director) ? `<a class="btn block" href="#report">${icon('history')} รายงานยอดขายและสรุปเกม (ผู้ดูแล)</a>` : ''}
        ${GameFilter.html(this.filter, 'h')}
        <div class="row list-head">
          <p class="muted small" id="h-count"></p><span class="spacer"></span>
          ${can(ROLE.director) ? `<button class="btn ghost small delete-toggle" type="button" id="h-pick">${icon('trash')} เลือกเพื่อลบ</button>` : ''}
        </div>
        <div class="panel delete-bar" id="h-delete-bar" hidden>
          <div class="row">
            <span><b id="h-picked"></b> <span class="muted small" id="h-picked-hint"></span></span><span class="spacer"></span>
            <button class="linklike" type="button" id="h-pick-all"></button>
          </div>
          <div class="grid-2">
            <button class="btn ghost" type="button" id="h-pick-cancel">${icon('x')} ยกเลิก</button>
            <button class="btn danger" type="button" id="h-delete" disabled>ลบ</button>
          </div>
        </div>
        <div id="history-body">${loading()}</div>
        ${DEMO || CLOUD ? '' : `<div class="links"><a class="btn ghost small" href="/export.csv" download>${t('ดาวน์โหลด CSV')}</a></div>`}`;
    },
    async mount(root) {
      this.shown = 60;
      this.picking = false;
      this.picked.clear();
      $('#h-pick', root)?.addEventListener('click', () => this.setPicking(root, true));
      $('#h-pick-cancel', root).addEventListener('click', () => this.setPicking(root, false));
      $('#h-pick-all', root).addEventListener('click', () => this.pickAll(root));
      $('#h-delete', root).addEventListener('click', async () => {
        const games = (this.games ?? []).filter((g) => this.picked.has(g.id));
        if (!(await GameDelete.run(games))) return;
        if (CLOUD) this.games = this.games.filter(notDeleted);
        this.setPicking(root, false);
      });
      $('#history-body', root).addEventListener('change', (ev) => {
        const box = ev.target.closest('[data-pick]');
        if (!box) return;
        const id = Number(box.dataset.pick);
        if (box.checked) this.picked.add(id);
        else this.picked.delete(id);
        box.closest('.pick-row').classList.toggle('picked', box.checked);
        this.updateDeleteBar(root);
      });
      GameFilter.bind(root, this.filter, 'h', () => {
        this.shown = 60;
        this.draw(root);
      });
      $('#history-body', root).addEventListener('click', (ev) => {
        if (ev.target.id !== 'h-more') return;
        ev.preventDefault();
        this.shown += 60;
        this.draw(root);
      });
      await Stats.load(true);
      if (route() !== 'history') return;
      // Staff see every game from the SD card; everyone else the board's recent history.
      this.games = can(ROLE.director) && !CLOUD ? (await Sales.load()).rows : S.history;
      if (route() !== 'history') return;
      this.draw(root);
    },
    // The games the filters show, newest first.
    visible() {
      return GameFilter.apply([...(this.games ?? [])].sort((a, b) => b.id - a.id), this.filter);
    },
    draw(root) {
      const games = this.visible();
      $('#h-count', root).textContent = t('{n} เกม', { n: games.length });
      $('#history-body', root).innerHTML = games.length
        ? `<div class="game-list" id="h-list">${games
            .slice(0, this.shown)
            .map((g) => gameRowHtml(g, { money: can(ROLE.director), pick: can(ROLE.director) && this.picking ? this.picked : null }))
            .join('')}</div>${
            games.length > this.shown ? `<button class="btn ghost block" type="button" id="h-more">${t('แสดงเพิ่ม')}</button>` : ''
          }`
        : `<div class="panel"><p class="muted">${t('ไม่พบเกมตามที่เลือก')}</p></div>`;
      this.updateDeleteBar(root);
    },
    setPicking(root, on) {
      this.picking = on;
      this.picked.clear();
      this.draw(root);
      if (on) $('#h-delete-bar', root).scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    },
    // The games shown, up to the limit; again to clear.
    pickAll(root) {
      const shown = this.visible().slice(0, this.shown);
      if (this.picked.size && (this.picked.size >= GameDelete.MAX || shown.every((g) => this.picked.has(g.id)))) {
        this.picked.clear();
      } else {
        for (const g of shown) {
          if (this.picked.size >= GameDelete.MAX) break;
          this.picked.add(g.id);
        }
      }
      this.draw(root);
    },
    updateDeleteBar(root) {
      const on = can(ROLE.director) && this.picking;
      const n = this.picked.size;
      const full = n >= GameDelete.MAX;
      $('#h-delete-bar', root).hidden = !on;
      const toggle = $('#h-pick', root);
      if (toggle) toggle.hidden = on;
      if (!on) return;
      // At the limit the rows not picked are locked (and look it).
      $('#h-list', root)?.classList.toggle('full', full);
      $$('[data-pick]', root).forEach((b) => (b.disabled = full && !b.checked));
      $('#h-picked', root).textContent = n ? `เลือกแล้ว ${n} เกม` : 'แตะเกมที่ต้องการลบ';
      $('#h-picked-hint', root).textContent = full ? `(ครบ ${GameDelete.MAX} แล้ว ลบชุดนี้ก่อน)` : `(ได้ครั้งละไม่เกิน ${GameDelete.MAX})`;
      const shown = this.visible().slice(0, this.shown);
      const all = n > 0 && (full || shown.every((g) => this.picked.has(g.id)));
      $('#h-pick-all', root).textContent = all ? 'ไม่เลือกเลย' : `เลือก${shown.length > GameDelete.MAX ? ` ${GameDelete.MAX} เกมแรก` : 'ทั้งหมด'}`;
      const del = $('#h-delete', root);
      del.disabled = n === 0;
      del.innerHTML = `${icon('trash')} ลบ${n ? ` ${n} เกม` : ''}`;
    },
  };

  // ------------------------------------------------------------------ views: sales report (staff)

  // Pick a period on the calendar; see takings, games and what sold, then export it.
  const Report = {
    presets: [
      ['today', 'วันนี้'],
      ['yesterday', 'เมื่อวาน'],
      ['7d', '7 วันล่าสุด'],
      ['month', 'เดือนนี้'],
      ['lastMonth', 'เดือนที่แล้ว'],
      ['all', 'ทั้งหมด'],
    ],
    // [from, to) in ms for a preset; null bounds = open.
    rangeOf(preset) {
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const day = 86400000;
      switch (preset) {
        case 'today': return [today, today + day];
        case 'yesterday': return [today - day, today];
        case '7d': return [today - 6 * day, today + day];
        case 'month': return [new Date(now.getFullYear(), now.getMonth(), 1).getTime(), new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime()];
        case 'lastMonth': return [new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime(), new Date(now.getFullYear(), now.getMonth(), 1).getTime()];
        default: return [null, null];
      }
    },
    summarize(games) {
      const sum = { revenue: 0, games: games.length, paid: 0, trials: 0, free: 0, players: 0, stopped: 0, members: new Set(), cash: 0, transfer: 0 };
      const byDay = new Map();
      const byMode = new Map();
      const byGun = new Map();
      const byTime = new Map();
      const byPay = new Map();
      const add = (map, key, f) => {
        const v = map.get(key) ?? { games: 0, plays: 0, revenue: 0 };
        f(v);
        map.set(key, v);
      };
      for (const g of games) {
        const money = g.charged ? g.price ?? 0 : 0;
        sum.revenue += money;
        if (g.charged) sum.paid += 1;
        if (g.charged && (g.pay === 'cash' || g.pay === 'transfer')) sum[g.pay] += money;
        if (g.charged) add(byPay, g.pay || '', (v) => ((v.games += 1), (v.revenue += money)));
        if (g.trial) sum.trials += 1;
        if (g.free) sum.free += 1;
        if (g.ended === 'stopped') sum.stopped += 1;
        sum.players += g.players.length;
        g.players.forEach((p) => p.member && sum.members.add(p.member));
        add(byDay, g.ts ? dayInput(g.ts) : '', (v) => ((v.games += 1), (v.revenue += money), (v.trials = (v.trials ?? 0) + (g.trial ? 1 : 0))));
        add(byMode, Stats.modeKey(g.mode), (v) => ((v.games += 1), (v.revenue += money)));
        add(byTime, g.mode === 'ipsc' ? 'ipsc' : g.trial ? 'trial' : String(g.duration_s), (v) => ((v.games += 1), (v.revenue += money)));
        for (const p of g.players) {
          add(byGun, p.gun || '', (v) => ((v.plays += 1), (v.revenue += g.charged ? p.price ?? 0 : 0)));
        }
      }
      return { sum, byDay, byMode, byGun, byTime, byPay };
    },
    csv(games) {
      const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const rows = [['game', 'date', 'time', 'mode', 'difficulty', 'duration_s', 'trial', 'ended', 'player', 'member', 'gun', 'score', 'hits', 'misses', 'wrong', 'accuracy_pct', 'ipsc_time_s', 'paid_baht', 'pay_method', 'ref_game', 'restarted']];
      for (const g of games) {
        const d = g.ts ? new Date(g.ts) : null;
        g.players.forEach((p) =>
          rows.push([
            g.id, d ? dayInput(g.ts) : '', d ? d.toTimeString().slice(0, 5) : '', g.mode, g.difficulty, g.duration_s,
            g.trial ? 'yes' : '', g.ended, p.name, p.member ? 'yes' : '', p.gun ?? '', p.score, p.hits, p.misses, p.wrong,
            p.accuracy_pct, g.mode === 'ipsc' ? ((g.elapsed_ms ?? 0) / 1000).toFixed(2) : '', g.charged ? p.price ?? 0 : 0, g.charged ? g.pay ?? '' : '', g.ref ?? '', g.restarted ? 'yes' : '',
          ]),
        );
      }
      return '﻿' + rows.map((r) => r.map(q).join(',')).join('\r\n');
    },
  };

  Views.report = {
    preset: saved.get('reportPreset', 'today'),
    from: '',
    to: '',
    html() {
      if (!can(ROLE.director)) {
        return `<h1 class="page-title">รายงานยอดขาย</h1><div class="panel stack"><p>สำหรับเจ้าของเท่านั้น (PIN ระดับเจ้าของ)</p><a class="btn primary" href="#admin">ไปหน้าผู้ดูแล</a></div>`;
      }
      return `<h1 class="page-title">รายงานยอดขาย</h1>
        <div class="panel stack">
          <div class="chips compact" id="rp-presets">${Report.presets
            .map(([k, label]) => `<button class="chip" type="button" data-v="${k}" aria-pressed="${this.preset === k}">${label}</button>`)
            .join('')}</div>
          <div class="grid-2">
            <label class="field small">ตั้งแต่วันที่<input type="date" id="rp-from"></label>
            <label class="field small">ถึงวันที่<input type="date" id="rp-to"></label>
          </div>
        </div>
        <div id="rp-body" class="stack">${loading()}</div>`;
    },
    async mount(root) {
      if (!can(ROLE.director)) return;
      const setPreset = (k) => {
        this.preset = k;
        saved.set('reportPreset', k);
        const [a, b] = Report.rangeOf(k);
        this.from = a == null ? '' : dayInput(a);
        this.to = b == null ? '' : dayInput(b - 1);
        $('#rp-from', root).value = this.from;
        $('#rp-to', root).value = this.to;
        $$('#rp-presets .chip', root).forEach((c) => c.setAttribute('aria-pressed', String(c.dataset.v === k)));
        this.draw(root);
      };
      $('#rp-presets', root).addEventListener('click', (ev) => {
        const chip = ev.target.closest('.chip');
        if (chip) setPreset(chip.dataset.v);
      });
      for (const k of ['from', 'to']) {
        $(`#rp-${k}`, root).addEventListener('change', (ev) => {
          this[k] = ev.target.value;
          this.preset = 'custom';
          $$('#rp-presets .chip', root).forEach((c) => c.setAttribute('aria-pressed', 'false'));
          this.draw(root);
        });
      }
      $('#rp-body', root).addEventListener('click', (ev) => {
        if (ev.target.closest('#rp-csv')) this.download();
      });
      await Stats.load(true);
      this.data = await Sales.load();
      if (route() !== 'report') return;
      setPreset(this.preset === 'custom' ? 'today' : this.preset);
    },
    inRange() {
      const from = this.from ? dayMs(this.from) : null;
      const to = this.to ? dayMs(this.to) + 86400000 : null;
      return (this.data?.rows ?? []).filter((g) => (from == null || (g.ts && g.ts >= from)) && (to == null || (g.ts && g.ts < to)));
    },
    download() {
      const blob = new Blob([Report.csv(this.inRange())], { type: 'text/csv;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `target-range-report-${this.from || 'all'}_${this.to || 'all'}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    },
    draw(root) {
      const box = $('#rp-body', root);
      if (!box || !this.data) return;
      const games = this.inRange().sort((a, b) => b.id - a.id);
      const { sum, byDay, byMode, byGun, byTime, byPay } = Report.summarize(games);
      const table = (title, head, rows) =>
        rows.length
          ? `<div class="panel stack"><h2>${title}</h2><div class="table-wrap"><table class="sales-table">
              <thead><tr>${head.map((h, i) => `<th class="${i ? 'n' : ''}">${h}</th>`).join('')}</tr></thead>
              <tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td class="${i ? 'n' : ''}">${c}</td>`).join('')}</tr>`).join('')}</tbody>
            </table></div></div>`
          : '';
      const sorted = (map, by) => [...map.entries()].sort(by ?? ((a, b) => b[1].revenue - a[1].revenue || b[1].games - a[1].games));
      const avg = sum.paid ? Math.round(sum.revenue / sum.paid) : 0;
      box.innerHTML = `
        <div class="kpis">
          <div class="kpi money"><span>ยอดเงินรวม</span><b class="num">${baht(sum.revenue)}</b></div>
          <div class="kpi"><span>💵 เงินสด</span><b class="num">${baht(sum.cash)}</b></div>
          <div class="kpi"><span>โอน / QR</span><b class="num">${baht(sum.transfer)}</b></div>
          <div class="kpi"><span>จำนวนเกม</span><b class="num">${sum.games}</b></div>
          <div class="kpi"><span>ผู้เล่น (คน-ครั้ง)</span><b class="num">${sum.players}</b></div>
          <div class="kpi"><span>เฉลี่ยต่อเกมที่จ่ายเงิน</span><b class="num">${baht(avg)}</b></div>
          <div class="kpi"><span>ทดลองเล่น</span><b class="num">${sum.trials}</b></div>
          <div class="kpi"><span>👑 เล่นฟรี (เจ้าของ)</span><b class="num">${sum.free}</b></div>
          <div class="kpi"><span>สมาชิกที่มาเล่น</span><b class="num">${sum.members.size}</b></div>
        </div>
        ${
          games.length
            ? ''
            : '<div class="panel"><p class="muted">ไม่มีเกมในช่วงนี้</p></div>'
        }
        ${table('รายวัน', ['วัน', 'เกม', 'ทดลอง', 'ยอดเงิน'],
          sorted(byDay, (a, b) => b[0].localeCompare(a[0])).map(([k, v]) => [k ? fmtDay(k) : 'ไม่ทราบวันที่', v.games, v.trials ?? 0, baht(v.revenue)]))}
        ${table('ตามวิธีชำระเงิน', ['วิธีชำระ', 'เกม', 'ยอดเงิน'], sorted(byPay).map(([k, v]) => [payName(k), v.games, baht(v.revenue)]))}
        ${table('ตามโหมด', ['โหมด', 'เกม', 'ยอดเงิน'], sorted(byMode).map(([k, v]) => [modeName(k), v.games, baht(v.revenue)]))}
        ${table('ตามปืน', ['ปืน', 'ผู้เล่นใช้', 'ยอดเงิน'], sorted(byGun).map(([k, v]) => [k ? esc(k) : 'ไม่ได้เลือกปืน', v.plays, baht(v.revenue)]))}
        ${table('ตามเวลาเล่น', ['เวลาเล่น', 'เกม', 'ยอดเงิน'],
          sorted(byTime).map(([k, v]) => [k === 'trial' ? 'ทดลองเล่น' : k === 'ipsc' ? 'IPSC' : `${k} วิ`, v.games, baht(v.revenue)]))}
        ${
          games.length
            ? `<div class="panel stack"><div class="row"><h2>เกมในช่วงนี้</h2><span class="spacer"></span>
                 <button class="btn small" type="button" id="rp-csv">${icon('download')} ดาวน์โหลด CSV</button></div>
                 <div class="game-list">${games.slice(0, 50).map((g) => gameRowHtml(g, { money: true })).join('')}</div>
                 ${games.length > 50 ? `<p class="muted small">แสดง 50 เกมล่าสุดจาก ${games.length} เกม · ทั้งหมดอยู่ในไฟล์ CSV</p>` : ''}
               </div>`
            : ''
        }
        <p class="muted small">${
          this.data.source === 'sd' ? 'ข้อมูลจาก SD card (ทุกเกม)' : 'ข้อมูลจาก 300 เกมล่าสุดในบอร์ด ใส่ SD card เพื่อเก็บทุกเกม'
        } · ยอดเงินนับเฉพาะเกมที่ยืนยันรับเงินแล้ว · วันเวลาตามมือถือที่เปิดหน้าเว็บตอนเล่น</p>`;
    },
  };
  const fmtDay = (v) => new Date(dayMs(v)).toLocaleDateString('th-TH', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });

  Views.players = {
    html() {
      return `<h1 class="page-title">${t('ผู้เล่น')}</h1>${historyTabs('players')}<div id="players-body">${loading()}</div>`;
    },
    async mount(root) {
      await Stats.load();
      if (route() !== 'players') return;
      this.players = Stats.players();
      this.shown = RK_PAGE;
      this.q = '';
      const body = $('#players-body', root);
      if (!this.players.length) {
        body.innerHTML = `<div class="panel"><p class="muted">${t('ยังไม่มีผู้เล่น')}</p></div>`;
        return;
      }
      const mine = Views.ranking.mine();
      const me = this.players.findIndex((p) => mine.has(Stats.who(p)));
      body.innerHTML = `
        ${me >= 0 ? `<div class="rk-me-bar"><span class="rk-rank num">${me + 1}<small>/${this.players.length}</small></span><span class="nm"><b>${t('คุณ')} · ${starName(this.players[me])}</b><small>${t('{n} เกม', { n: this.players[me].games })}</small></span></div>` : ''}
        ${this.players.length > 10 ? `<input type="search" id="pl-q" class="rk-q" autocomplete="off" placeholder="${t('ค้นหาชื่อ ({n} คน)', { n: this.players.length })}">` : ''}
        <div id="pl-list"></div>
        <p class="muted small">${t('เรียงตามคะแนนสูงสุดของแต่ละคน (ทุกโหมดรวมกัน) แตะชื่อเพื่อดูเกมที่ดีที่สุด')}</p>`;
      $('#pl-q', root)?.addEventListener('input', (ev) => {
        this.q = ev.target.value;
        this.draw(root);
      });
      body.addEventListener('click', (ev) => {
        if (!ev.target.closest('#pl-more')) return;
        this.shown += RK_PAGE;
        this.draw(root);
      });
      this.draw(root);
    },
    draw(root) {
      const q = (this.q ?? '').trim().toLowerCase();
      const mine = Views.ranking.mine();
      const rows = this.players.map((p, i) => ({ p, i })).filter(({ p }) => !q || playerName(p.name ?? '').toLowerCase().includes(q));
      const shown = rows.slice(0, q ? RK_PAGE : this.shown);
      $('#pl-list', root).innerHTML = shown.length
        ? `<ol class="board-list">${shown
            .map(
              ({ p, i }) => `<li class="${mine.has(Stats.who(p)) ? 'me' : ''}"><a href="#game/${p.best.id}">${rankChip(i + 1)}
                <span class="nm">${starName(p)}<small>${t('{n} เกม', { n: p.games })} · ${t('แม่น {n}%', { n: p.shots ? Math.round((p.hits / p.shots) * 100) : 0 })}${p.wins ? ` · ${t('ชนะ {n}', { n: p.wins })}` : ''}</small></span>
                <span class="num pts">${Stats.value(p.best)}</span></a></li>`,
            )
            .join('')}</ol>${
            !q && rows.length > shown.length
              ? `<button class="btn ghost block" type="button" id="pl-more">${t('ดูเพิ่มอีก {n} คน', { n: Math.min(RK_PAGE, rows.length - shown.length) })}</button>`
              : ''
          }`
        : `<p class="muted center">${t('ไม่พบชื่อนี้')}</p>`;
    },
  };

  // ------------------------------------------------------------------ views: big screen

  // A tablet or TV on the range Wi-Fi. Idle, it plays like an arcade cabinet's attract
  // mode: a mannequin lighting up and being shot, the score to beat, the boards taking
  // turns, the ranks to climb and the last games running past, so people walking by want
  // a go (staff take the money and start it). When a game starts it follows the play
  // screen (Arena), then shows the result with a big card QR that customers scan.
  const ATTRACT_LANE = 2; // the attract mannequin's ids must not clash with the play screen's lanes 0 and 1
  const ATTRACT_SHOT_MS = 1500; // one light + shot of the attract mannequin
  const SLIDE_MS = 9000;
  Views.screen = {
    html() {
      const join = `${location.origin}${location.pathname}`;
      const w = S.settings?.wifi;
      const slides = this.slides();
      const beat = this.beat();
      const modes = [
        ['target', 'SOLO', t('เล่นคนเดียว'), t('ยิงให้ไว ไต่อันดับ')],
        ['flame', 'DUEL', t('ดวล 2 คน'), t('เป้าเดียวกัน ใครไวกว่าชนะ')],
        ['clock', 'IPSC', 'IPSC test speed', t('เคลียร์ทุกเป้า จับเวลา')],
      ];
      return `<div class="attract">
        <section class="at-main">
          <div class="at-head">
            <span class="eyebrow">${icon('skull')} TARGET SHOOTING CHALLENGE</span>
            <h1 class="title at-title">ZOMBIE <em>BLASTER</em></h1>
          </div>
          <div class="at-stage">
            <div class="at-fig figure">${figureSvg(ATTRACT_LANE)}<div class="ar-pops" id="at-pops" aria-hidden="true"></div></div>
            <div class="at-info">
              <div class="at-beat">
                <span class="eyebrow">${icon('flame')} SCORE TO BEAT</span>
                ${
                  beat
                    ? `<b class="num">${Stats.value(beat.row)}</b>
                       <span class="at-beat-who">${icon('crown')}${nameOf(beat.row)}</span>
                       <small>${Stats.categoryLabel(beat.cat)} · ${periodName(beat.period)}</small>`
                    : `<b>${t('ว่างอยู่!')}</b><small>${t('ยังไม่มีใครทำสถิติ เป็นคนแรกเลย')}</small>`
                }
              </div>
              <div class="at-modes">${modes
                .map(([ic, tag, name, sub]) => `<div class="at-mode">${icon(ic)}<span><small>${tag}</small><b>${name}</b><span>${sub}</span></span></div>`)
                .join('')}</div>
            </div>
          </div>
          <div class="at-cta"><b>${t('พร้อมยิงหรือยัง?')}</b><span>${t('แจ้งพนักงานเพื่อเริ่มเล่น')}</span></div>
        </section>
        <aside class="at-aside">
          <div class="panel at-board">
            <div id="screen-board" class="screen-board">${slides[0]}</div>
            ${slides.length > 1 ? `<div class="screen-dots" id="screen-dots">${slides.map((_, i) => `<i class="${i ? '' : 'on'}"></i>`).join('')}</div>` : ''}
            <div class="at-slide-bar"><i id="at-slide-fill" style="animation-duration:${SLIDE_MS}ms"></i></div>
          </div>
          <div class="panel at-levels">
            <span class="eyebrow">${icon('trophy')} ${t('เล่นสะสมแต้ม ไต่แรงก์')}</span>
            <div class="at-lv">${Progress.LEVELS.map((l) => `<span>${levelEmblem(l, 'md')}<b>${l.name}</b><small class="num">${l.min}+</small></span>`).join('')}</div>
          </div>
          <div class="panel at-how">
            <span class="eyebrow">${icon('target')} ${t('วิธีเล่น')}</span>
            <ol>
              <li><b>1</b><span>${t('แจ้งพนักงาน เลือกโหมด ชำระเงิน')}</span></li>
              <li><b>2</b><span>${t('ไฟติดตรงไหน ยิงตรงนั้น ยิ่งไวยิ่งได้แต้ม')}</span></li>
              <li><b>3</b><span>${t('สแกน QR บนจอนี้ รับการ์ดผล แชร์ท้าเพื่อน')}</span></li>
            </ol>
          </div>
          <div class="panel at-join">
            ${w?.password ? `<div class="screen-qr">${qrSvg(wifiQrText(w.ssid, w.password), 160)}<b>${t('① สแกนต่อ WiFi')}</b><span>${esc(w.ssid)}</span></div>` : ''}
            <div class="screen-qr">${qrSvg(join, 160)}<b>${w?.password ? t('② สแกนเปิดเกม') : t('สแกนเปิดเกม')}</b><span>${esc(join)}</span></div>
            <p class="small">${t('ดูเกมสด อันดับ และการ์ดผลคะแนนบนมือถือ')}</p>
          </div>
        </aside>
        ${this.tickerHtml()}
        <button class="linklike at-exit" id="screen-exit" type="button">${t('ออกจากโหมดจอ')}</button>
      </div>`;
    },
    mount(root) {
      S.kiosk = true;
      saved.set('kiosk', true);
      document.body.classList.add('kiosk');
      keepAwake(true);
      root.addEventListener('click', () => document.documentElement.requestFullscreen?.().catch(() => {}), { once: true });
      $('#screen-exit', root).addEventListener('click', (ev) => {
        ev.stopPropagation();
        S.kiosk = false;
        saved.set('kiosk', false);
        document.body.classList.remove('kiosk');
        document.exitFullscreen?.().catch(() => {});
        go('home');
      });
      // The big screen's idle page also shows on #home (render() swaps it in).
      const idle = () => document.body.dataset.route === 'screen';
      // Idle: the boards take turns, so people walking past see names and want theirs up.
      clearInterval(this.timer);
      let at = 0;
      this.timer = setInterval(() => {
        if (!idle()) return clearInterval(this.timer);
        const slides = this.slides();
        at = (at + 1) % slides.length;
        const board = $('#screen-board');
        if (board) board.innerHTML = slides[at];
        $$('#screen-dots i').forEach((d, i) => d.classList.toggle('on', i === at));
        const fill = $('#at-slide-fill');
        if (fill) {
          fill.style.animation = 'none';
          void fill.offsetWidth;
          fill.style.animation = '';
        }
      }, SLIDE_MS);
      // The attract mannequin: a spot lights, gets shot, the points pop up.
      clearInterval(this.shotTimer);
      this.shotTimer = setInterval(() => {
        if (!idle()) return clearInterval(this.shotTimer);
        this.attractShot();
      }, ATTRACT_SHOT_MS);
      if (!S.history) Stats.load().then(() => idle() && render());
    },
    attractShot() {
      const zone = Math.floor(Math.random() * ZONES.length);
      const plates = $$(`.at-fig .zone[data-zone="${zone}"]`);
      const ret = $(`#ret-${ATTRACT_LANE}`);
      if (!plates.length || !ret) return;
      const c = zoneCenter(zone);
      ret.setAttribute('transform', `translate(${c.x} ${c.y})`);
      ret.classList.add('on');
      plates.forEach((p) => p.classList.add('lit'));
      setTimeout(() => {
        plates.forEach((p) => p.classList.replace('lit', 'hit'));
        ret.classList.remove('on');
        const layer = $('#at-pops');
        if (layer) {
          const box = layer.getBoundingClientRect();
          const z = plates[0].getBoundingClientRect();
          const points = S.hello?.game?.zone_points?.[zone];
          const pop = document.createElement('div');
          pop.className = `ar-pop hit ${zone === 0 ? 'big' : ''}`;
          pop.style.left = `${z.left - box.left + z.width / 2}px`;
          pop.style.top = `${z.top - box.top + z.height / 2}px`;
          pop.innerHTML = `<b>${points != null ? `+${points}` : '✓'}</b><span>${zone === 0 ? 'HEADSHOT' : esc(zoneName(zone))}</span>`;
          pop.addEventListener('animationend', () => pop.remove());
          layer.replaceChildren(pop);
        }
        setTimeout(() => plates.forEach((p) => p.classList.remove('hit')), 350);
      }, 300 + Math.random() * 500);
    },
    // The best result of this week on the most played board (all time if the week has
    // none yet): what the next player has to beat.
    beat() {
      const cats = Stats.categories().filter((c) => !Stats.timed(c));
      for (const period of ['week', 'all']) {
        for (const cat of cats) {
          const row = Stats.periodBoard(cat, period)[0];
          if (row) return { cat, row, period };
        }
      }
      return null;
    },
    // The last finished games running along the bottom, best player of each.
    tickerHtml() {
      const games = (S.history ?? []).filter((g) => g.ended === 'finished' && !g.test).slice(-12).reverse();
      const items = games
        .map((g) => {
          const best = g.players.map((p) => Stats.rowOf(g, p)).sort((a, b) => Stats.compare(a, b))[0];
          if (!best) return '';
          const grade = best.time_ms == null ? gradeBadge(Stats.grade(best)) : '';
          return `<span class="at-tick">${grade}<b>${nameOf(best)}</b><span class="num">${Stats.valueText(best)}</span><small>${Stats.categoryLabel(Stats.categoryOf(g))}</small></span>`;
        })
        .join('');
      if (!items) return '';
      // Twice in a row so the loop has no gap; the speed stays the same however many.
      return `<div class="at-ticker" aria-hidden="true"><div class="at-track" style="animation-duration:${games.length * 6}s">${items}${items}</div></div>`;
    },
    SLIDE_TOP: 5,
    // What the idle screen cycles through: today's king, this week's points, this week's
    // top of the most played board, and the last game.
    slides() {
      const list = (rows, value) =>
        `<ol class="mini-board">${rows.map((r, i) => `<li>${rankChip(i + 1)}<span class="nm">${nameOf(r)}</span><b class="num">${value(r)}</b></li>`).join('')}</ol>`;
      const out = [];
      const today = Stats.pointsBoard('day').slice(0, this.SLIDE_TOP);
      out.push(
        today.length
          ? `<h2>${icon('crown')} ${t('เจ้าแห่งวันนี้: {name}', { name: nameOf(today[0]) })}</h2><p class="muted small">${t('อันดับวันนี้')} · ${t('แต้มสะสม')}</p>${list(today, (p) => p.points)}`
          : `<h2>${t('อันดับวันนี้')}</h2><p class="muted">${t('ยังไม่มีเกมวันนี้ เป็นคนแรกเลย!')}</p>`,
      );
      const week = Stats.pointsBoard('week').slice(0, this.SLIDE_TOP);
      if (week.length) out.push(`<h2>${icon('trophy')} ${t('แต้มสะสม')} · ${periodName('week')}</h2>${list(week, (p) => p.points)}`);
      const cat = Stats.categories().find((c) => Stats.periodBoard(c, 'week').length);
      if (cat) {
        const top = Stats.periodBoard(cat, 'week').slice(0, 3);
        out.push(`<h2>${icon('flame')} TOP 3 · ${periodName('week')}</h2><p class="muted small">${Stats.categoryLabel(cat)}</p>${list(top, (r) => Stats.value(r))}`);
      }
      const last = (S.history ?? []).filter((g) => g.ended === 'finished').at(-1);
      if (last) {
        out.push(`<h2>${icon('history')} ${t('เกมที่เพิ่งจบ')}</h2><p class="muted small">${Stats.categoryLabel(Stats.categoryOf(last))}</p>${list(
          last.players.map((p) => ({ ...Stats.rowOf(last, p), id: last.id })).sort((a, b) => Stats.compare(a, b)),
          (r) => Stats.value(r),
        )}`);
      }
      return out;
    },
  };

  // ------------------------------------------------------------------ views: my history

  // A member's own games. At the range: members this phone signed in (#me/<id>).
  // From home (cloud): the private link #me/<key>, which the page then remembers.
  Views.me = {
    html() {
      // From home the cards this phone scanned come first: guests have nothing else.
      return `<h1 class="page-title">${t('ประวัติของฉัน')}</h1>${historyTabs('me')}<div class="stack">${CLOUD ? CardBook.html() : ''}<div id="me-body" class="stack">${loading()}</div></div>`;
    },
    async mount(root) {
      const box = $('#me-body', root);
      let who;
      if (CLOUD) {
        const key = routeParam() || saved.get('cloudMember', null)?.key;
        if (!key) {
          box.innerHTML = `<div class="panel stack-sm"><b>⭐ ${t('สมาชิก')}</b><p class="muted small">${t('เปิดลิงก์ "ดูจากบ้าน" จากหน้าประวัติของฉันที่สนาม แล้วหน้านี้จะจำไว้ให้')}</p></div>`;
          return;
        }
        who = { key };
      } else {
        if (!S.members.length) {
          box.innerHTML = `<div class="panel stack"><p>${t('ยังไม่ได้เข้าสู่ระบบสมาชิกในเครื่องนี้')}</p>
            <p class="muted small">${t('กด "เข้าสู่ระบบสมาชิก" หรือ "สมัครสมาชิก" ที่หน้าเลือกโหมด แล้วประวัติจะอยู่ที่นี่')}</p>
            <a class="btn primary block" href="#home">${t('ไปเลือกโหมด')}</a></div>`;
          return;
        }
        who = memberById(Number(routeParam())) ?? S.members[0];
      }
      let data;
      try {
        data = await hub.memberGames(who);
        data.games = data.games.filter(notDeleted);
      } catch {
        if (route() !== 'me') return;
        box.innerHTML = `<div class="panel"><p class="muted">${t('โหลดประวัติไม่สำเร็จ ตรวจการเชื่อมต่อแล้วลองใหม่')}</p></div>`;
        return;
      }
      await Stats.load(); // for "record" badges, which compare with everyone's games
      if (route() !== 'me') return;
      const name = data.name || who.name || '';
      if (CLOUD) {
        // The member id (in their games) lets the home page say when someone passes them.
        const id = data.games.flatMap((g) => g.players).find((p) => p.member && p.name === name)?.member ?? null;
        saved.set('cloudMember', { key: who.key, name, id });
      }
      box.innerHTML = this.body(who, name, data.games);
      box.addEventListener('click', (ev) => this.onClick(ev, who));
    },
    body(who, name, list) {
      const games = [...list].sort((a, b) => b.id - a.id);
      const mine = (g) => g.players.find((p) => (who.id ? p.member === who.id : p.name === name)) ?? g.players[0];
      const days = new Set(games.filter((g) => g.ts).map((g) => new Date(g.ts).toDateString())).size;
      const best = new Map();
      const guns = new Map();
      for (const g of games) {
        const p = Stats.rowOf(g, mine(g));
        const cat = Stats.categoryOf(g);
        if (g.ended === 'finished' && (!best.has(cat) || Stats.beats(p, best.get(cat)))) best.set(cat, { ...p, id: g.id });
        if (p.gun) guns.set(p.gun, (guns.get(p.gun) ?? 0) + 1);
      }
      const favGun = [...guns.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      // Level and badges from this member's own games (their whole archive).
      const rows = Stats.entries(games).filter((r) => (who.id ? r.member === who.id : r.name === name));
      const records = new Set(
        rows.length ? Progress.rowsOf(Stats.who(rows[0]), S.history ?? []).filter((r) => r.record).map((r) => r.id) : [],
      );
      const lv = Progress.level(rows.reduce((n, r) => n + Stats.points(r), 0));
      const have = new Set(Progress.badges(rows.map((r) => ({ ...r, record: records.has(r.id) }))).map((b) => b.id));
      const progress = `<div class="panel stack-sm">
          <div class="row level-row">${levelEmblem(lv, 'lg')}<div class="stack-sm">${levelChip(lv, false)}<span><b class="num">${lv.points}</b> <span class="muted">${t('แต้มสะสม')}</span></span></div></div>
          ${levelBar(lv)}
          <span class="eyebrow">${t('เหรียญ {n}/{total}', { n: have.size, total: Progress.BADGES.length })}</span>
          <div class="badge-shelf">${Progress.BADGES.map((b) => badgeHtml(b, have.has(b.id))).join('')}</div>
        </div>
        ${levelLadderBox(lv)}`;
      const switcher =
        !CLOUD && S.members.length > 1
          ? `<div class="chips compact">${S.members
              .map((m) => `<a class="chip" href="#me/${m.id}" aria-pressed="${m.id === who.id}">⭐ ${esc(m.name)}</a>`)
              .join('')}</div>`
          : '';
      const homeBase = CLOUD ? location.href.split('#')[0] : S.hello?.public_url;
      const homeLink = who.key && homeBase ? `${homeBase}#me/${who.key}` : '';
      const share = CLOUD
        ? `<p class="muted small">${t('หน้านี้จำลิงก์ของคุณไว้แล้ว เก็บลิงก์ไว้เป็นความลับ ใครได้ลิงก์ก็ดูประวัตินี้ได้')}</p>`
        : homeLink
          ? `<div class="panel stack center"><b>${t('ดูประวัติจากบ้าน')}</b>${qrSvg(homeLink, 180)}
               <button class="btn small" type="button" data-act="copy" data-link="${esc(homeLink)}">${t('คัดลอกลิงก์')}</button>
               <p class="muted small">${t('สแกนหรือเก็บลิงก์นี้ไว้ เปิดจากเน็ตมือถือที่ไหนก็ได้ ใครได้ลิงก์ก็ดูประวัตินี้ได้ เก็บไว้เป็นความลับ')}</p></div>`
          : `<p class="muted small">${t('ดูจากบ้านได้เมื่อร้านเปิดระบบดูออนไลน์')}</p>`;
      const actions = CLOUD
        ? ''
        : `<div class="row"><button class="btn ghost small" type="button" data-act="logout">${t('ออกจากระบบในเครื่องนี้')}</button>
             <button class="btn ghost small danger-text" type="button" data-act="delete">${t('ลบบัญชีของฉัน')}</button></div>`;
      return `
        ${switcher}
        <div class="panel stack">
          <div class="row"><b class="me-name">⭐ ${esc(name)}</b><span class="spacer"></span>${
            // From home the page knows the member by their link; the id was saved on load.
            ((id) => (id ? `<span class="tag num" title="${t('รหัสสมาชิก')}">${esc(memberNo(memberById(id) ?? { id }))}</span>` : ''))(
              who.id ?? (CLOUD ? saved.get('cloudMember', null)?.id : null),
            )
          }</div>
          <div class="me-stats">
            <div><b class="num">${games.length}</b><span>${t('เกม')}</span></div>
            <div><b class="num">${days}</b><span>${t('วันที่มาเล่น')}</span></div>
            <div><b>${favGun ? esc(favGun) : '-'}</b><span>${t('ปืนที่ใช้บ่อย')}</span></div>
          </div>
          ${
            best.size
              ? `<ul class="price-lines">${[...best.entries()]
                  .map(([cat, b]) => `<li><a href="#game/${b.id}">${Stats.categoryLabel(cat)}</a><b class="num">${Stats.value(b)}</b></li>`)
                  .join('')}</ul>`
              : ''
          }
        </div>
        ${progress}
        ${share}
        ${
          games.length
            ? `<div class="game-list">${games
                .map((g) => {
                  const p = Stats.rowOf(g, mine(g));
                  return `<a class="panel game-row" href="#game/${g.id}">
                    <div class="row"><b>${gameNo(g)}${Stats.categoryLabel(Stats.categoryOf(g))}</b><span class="spacer"></span><span class="muted small">${fmtDate(g.ts)}</span></div>
                    <div class="players"><span><b class="num">${Stats.value(p)}</b> ${p.time_ms != null ? '' : gradeBadge(Stats.grade(p), 'sm')}${p.gun ? ` <small class="muted">${esc(p.gun)}</small>` : ''}</span></div>
                  </a>`;
                })
                .join('')}</div>`
            : `<div class="panel"><p class="muted">${t('ยังไม่มีเกม เล่นเกมแรกแล้วจะขึ้นที่นี่')}</p></div>`
        }
        ${actions}`;
    },
    onClick(ev, who) {
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      if (btn.dataset.act === 'copy') {
        navigator.clipboard?.writeText(btn.dataset.link).then(
          () => toast(t('คัดลอกลิงก์แล้ว'), 'ok'),
          () => Dialog.prompt(t('คัดลอกลิงก์นี้'), { value: btn.dataset.link, ok: t('ปิด') }),
        );
      } else if (btn.dataset.act === 'logout') {
        S.members = S.members.filter((m) => m.id !== who.id);
        saveMembers();
        render();
      } else if (btn.dataset.act === 'delete') {
        Dialog.confirm(t('ลบบัญชี {name}?', { name: who.name }), {
          text: t('ประวัติจะไม่ผูกกับบัญชีอีก และลิงก์ดูจากบ้านจะใช้ไม่ได้'),
          ok: t('ลบบัญชี'),
          danger: true,
        }).then((yes) => yes && send({ t: 'member_delete', id: who.id, token: who.token }));
      }
    },
  };

  // ------------------------------------------------------------------ result card image

  const CARD = { w: 1080, h: 1350 };
  const CARD_FONT = "'Kanit', 'Noto Sans Thai', sans-serif";
  const GRADE_COLORS = { S: '#ffd34f', A: '#7cff4f', B: '#4fd8ff', C: '#c9d3da', D: '#ff6b5c' };

  async function renderCard(g) {
    try {
      await Promise.all([
        document.fonts.load(`italic 800 100px ${CARD_FONT}`, 'TARGET 0123 ก'),
        document.fonts.load(`600 40px ${CARD_FONT}`, 'ยิงโดน ABC'),
      ]);
    } catch {
      /* fall back to system fonts */
    }
    const canvas = document.createElement('canvas');
    canvas.width = CARD.w;
    canvas.height = CARD.h;
    const ctx = canvas.getContext('2d');
    const font = (style) => `${style} ${CARD_FONT}`;
    const box = (x, y, w, h, r, fill, stroke) => {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, r);
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      if (stroke) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    };
    const text = (s, x, y, style, color, align = 'left') => {
      ctx.font = font(style);
      ctx.fillStyle = color;
      ctx.textAlign = align;
      ctx.fillText(s, x, y);
    };

    // Background: dark range, toxic glow, grid and target rings.
    const bg = ctx.createLinearGradient(0, 0, 0, CARD.h);
    bg.addColorStop(0, '#0d1712');
    bg.addColorStop(1, '#050706');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, CARD.w, CARD.h);
    for (const [x, y, r, c] of [[140, 120, 520, 'rgba(124,255,79,0.22)'], [980, 1250, 560, 'rgba(255,61,61,0.18)']]) {
      const glow = ctx.createRadialGradient(x, y, 0, x, y, r);
      glow.addColorStop(0, c);
      glow.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, CARD.w, CARD.h);
    }
    ctx.strokeStyle = 'rgba(124,255,79,0.06)';
    ctx.lineWidth = 1;
    for (let x = 0; x < CARD.w; x += 54) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, CARD.h);
      ctx.stroke();
    }
    for (let y = 0; y < CARD.h; y += 54) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(CARD.w, y);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(124,255,79,0.10)';
    ctx.lineWidth = 6;
    for (const r of [90, 170, 250]) {
      ctx.beginPath();
      ctx.arc(930, 170, r, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Header.
    ctx.shadowColor = 'rgba(124,255,79,0.6)';
    ctx.shadowBlur = 30;
    text('ZOMBIE BLASTER', 70, 140, 'italic 800 92px', '#7cff4f');
    ctx.shadowBlur = 0;
    text(`${Stats.categoryLabel(Stats.categoryOf(g))}${g.ts ? `  ·  ${fmtDate(g.ts)}` : ''}`, 72, 200, '600 34px', '#9fb3a6');

    const finished = g.ended === 'finished';
    if (g.mode === 'ipsc') {
      const s = standing(g, 0);
      const p = s.p;
      const a = ipscAnalysis(g);
      const total = p.hits + p.misses;
      text(playerName(p.name), 72, 310, '600 64px', '#ffffff');
      text(t('เวลารวม (วินาที)'), 72, 400, '600 36px', '#9fb3a6');
      ctx.shadowColor = 'rgba(255,255,255,0.25)';
      ctx.shadowBlur = 24;
      text(fmtStopwatch(g.elapsed_ms), 64, 600, 'italic 800 230px', '#ffffff');
      ctx.shadowBlur = 0;
      if (finished) {
        const line = s.record ? t('🔥 สถิติใหม่ อันดับ 1!') : t('อันดับ #{rank} จาก {total}', { rank: s.rank, total: s.total });
        box(72, 640, 520, 76, 38, s.record ? 'rgba(255,211,79,0.18)' : 'rgba(124,255,79,0.12)', s.record ? '#ffd34f' : '#7cff4f');
        text(line, 332, 692, '600 40px', s.record ? '#ffd34f' : '#7cff4f', 'center');
      }
      const v = (ms) => (ms == null ? '–' : fmtStopwatch(ms));
      const stats = [
        [t('เป้าที่เคลียร์'), `${p.hits}/${total}`], [t('นัด'), a.shots.length], [t('นัดแรก'), v(a.first)],
        [t('ห่างเฉลี่ยต่อนัด'), v(a.avgSplit)], [t('ดับเบิลแทปเร็วสุด'), v(a.bestPair)], [t('ย้ายเป้าเฉลี่ย'), v(a.avgMove)],
      ];
      stats.forEach(([label, value], i) => {
        const x = 72 + (i % 3) * 318;
        const y = 760 + Math.floor(i / 3) * 150;
        box(x, y, 296, 130, 22, 'rgba(255,255,255,0.06)', 'rgba(124,255,79,0.18)');
        text(String(value), x + 148, y + 72, 'italic 800 58px', '#ffffff', 'center');
        text(label, x + 148, y + 112, '600 28px', '#9fb3a6', 'center');
      });
    } else if (g.players.length === 1) {
      const s = standing(g, 0);
      const p = s.p;
      text(playerName(p.name), 72, 310, '600 64px', '#ffffff');
      // Grade medallion.
      ctx.beginPath();
      ctx.arc(900, 420, 120, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(0,0,0,0.45)';
      ctx.fill();
      ctx.lineWidth = 10;
      ctx.strokeStyle = GRADE_COLORS[s.grade];
      ctx.stroke();
      text(s.grade, 900, 475, 'italic 800 160px', GRADE_COLORS[s.grade], 'center');

      text(t('คะแนน'), 72, 400, '600 36px', '#9fb3a6');
      ctx.shadowColor = 'rgba(255,255,255,0.25)';
      ctx.shadowBlur = 24;
      text(String(p.score), 64, 600, 'italic 800 230px', '#ffffff');
      ctx.shadowBlur = 0;
      if (finished) {
        const line = s.record ? t('🔥 สถิติใหม่ อันดับ 1!') : t('อันดับ #{rank} จาก {total}', { rank: s.rank, total: s.total });
        box(72, 640, 520, 76, 38, s.record ? 'rgba(255,211,79,0.18)' : 'rgba(124,255,79,0.12)', s.record ? '#ffd34f' : '#7cff4f');
        text(line, 332, 692, '600 40px', s.record ? '#ffd34f' : '#7cff4f', 'center');
      }

      const stats = [
        [t('ยิงโดน'), p.hits], [t('หลุดเป้า'), p.misses], [t('ผิดจุด'), p.wrong],
        [t('ความแม่น'), `${p.accuracy_pct}%`], [t('เฉลี่ย'), fmtSeconds(p.rt_avg_ms)], [t('เร็วสุด'), fmtSeconds(p.rt_best_ms)],
      ];
      stats.forEach(([label, value], i) => {
        const x = 72 + (i % 3) * 318;
        const y = 760 + Math.floor(i / 3) * 150;
        box(x, y, 296, 130, 22, 'rgba(255,255,255,0.06)', 'rgba(124,255,79,0.18)');
        text(String(value), x + 148, y + 72, 'italic 800 58px', '#ffffff', 'center');
        text(label, x + 148, y + 112, '600 28px', '#9fb3a6', 'center');
      });

      const maxPts = Math.max(1, ...p.zone_points.map((v) => Math.abs(v)));
      ZONES.forEach((z, zi) => {
        const y = 1090 + zi * 40;
        text(t(z), 72, y + 22, '600 28px', '#c9d3da');
        box(230, y, 520, 22, 11, 'rgba(255,255,255,0.08)');
        const w = (Math.max(0, p.zone_points[zi]) / maxPts) * 520;
        if (w > 0) box(230, y, w, 22, 11, '#7cff4f');
        text(`${t('{n} นัด', { n: p.zone_hits[zi] })} · ${p.zone_points[zi]} ${t('แต้ม')}`, 1008, y + 22, '600 28px', '#ffffff', 'right');
      });
    } else {
      g.players.forEach((p, i) => {
        const s = standing(g, i);
        const x = 60 + i * 490;
        const isWinner = finished && g.winner === i;
        box(x, 260, 470, 880, 32, isWinner ? 'rgba(255,211,79,0.10)' : 'rgba(255,255,255,0.05)', isWinner ? '#ffd34f' : 'rgba(124,255,79,0.25)');
        text(isWinner ? '👑 WINNER' : t('หุ่น {n}', { n: i + 1 }), x + 235, 330, '600 36px', isWinner ? '#ffd34f' : '#9fb3a6', 'center');
        text(playerName(p.name), x + 235, 410, '600 52px', '#ffffff', 'center');
        text(String(p.score), x + 235, 600, 'italic 800 190px', '#ffffff', 'center');
        text(t('แต้ม'), x + 235, 650, '600 32px', '#9fb3a6', 'center');
        text(s.grade, x + 235, 800, 'italic 800 130px', GRADE_COLORS[s.grade], 'center');
        const lines = [
          t('โดน {h} · หลุด {m} · ผิด {w}', { h: p.hits, m: p.misses, w: p.wrong }),
          t('แม่น {a}% · เฉลี่ย {s}', { a: p.accuracy_pct, s: fmtSeconds(p.rt_avg_ms) }),
        ];
        if (finished) lines.push(s.record ? t('🔥 สถิติใหม่!') : t('อันดับ #{rank} จาก {total}', { rank: s.rank, total: s.total }));
        lines.forEach((l, li) => text(l, x + 235, 900 + li * 56, '600 32px', li === 2 ? '#7cff4f' : '#e8eee9', 'center'));
      });
      if (finished && g.winner < 0) text(t('เสมอ!'), CARD.w / 2, 1200, 'italic 800 80px', '#ffd34f', 'center');
    }

    text(t('ยิงให้ไว · ยิงให้แม่น · ขึ้นอันดับ 1'), 72, 1310, '600 30px', '#7cff4f');
    text(`#${g.id}`, 1008, 1310, '600 30px', '#5f7468', 'right');
    return canvas;
  }

  // ------------------------------------------------------------------ views: join poster (print)

  const HUB_URL = 'http://192.168.4.1/'; // fixed soft-AP address set in hub firmware
  // Standard Wi-Fi QR payload; iOS and Android cameras both offer to join from it.
  const wifiQrText = (ssid, pass) => {
    const q = (v) => String(v).replace(/([\\;,:"])/g, '\\$1');
    return `WIFI:T:WPA;S:${q(ssid)};P:${q(pass)};;`;
  };

  Views.poster = {
    html() {
      if (CLOUD) {
        return `<h1>${t('ป้าย QR เข้าร่วมเกม')}</h1><div class="card stack"><p>${t('พิมพ์ป้ายได้จากหน้าผู้ดูแลบนเครื่องที่ต่อ WiFi สนาม')}</p><a class="btn ghost" href="#admin">${t('กลับ')}</a></div>`;
      }
      if (!S.admin) {
        return `
          <h1>${t('ป้าย QR เข้าร่วมเกม')}</h1>
          <div class="card stack">
            <p>${t('ป้ายนี้มีรหัส WiFi จึงต้องเข้าระบบผู้ดูแลก่อน')}</p>
            <a class="btn primary block" href="#admin">${t('ไปหน้าผู้ดูแล')}</a>
          </div>`;
      }
      const w = S.settings?.wifi;
      if (!w?.password) return `<h1>${t('ป้าย QR เข้าร่วมเกม')}</h1><div class="card"><p class="muted">${t('กำลังโหลดค่า WiFi…')}</p></div>`;
      return `
        <div class="poster-tools no-print">
          <h1>${t('ป้าย QR เข้าร่วมเกม')}</h1>
          <p class="muted small">${t('พิมพ์ขนาด A4 แนวตั้ง ติดที่สนามหรือหน้าเคาน์เตอร์ ถ้าเปลี่ยนชื่อหรือรหัส WiFi ต้องพิมพ์ใหม่')}</p>
          <div class="row">
            <button class="btn primary" type="button" id="print-poster">${t('พิมพ์ / บันทึก PDF')}</button>
            <a class="btn ghost" href="#admin">${t('กลับ')}</a>
          </div>
        </div>
        <article class="poster" aria-label="${t('ป้ายวิธีเข้าร่วมเกม')}">
          <header class="poster-head">
            <span class="poster-mark">${icon('target')}</span>
            <div>
              <h2>ZOMBIE BLASTER</h2>
              <p>${t('สแกน 2 ขั้น แล้วยิงได้เลย')}</p>
            </div>
          </header>

          <div class="poster-steps">
            <section class="poster-step">
              <span class="step-no">1</span>
              <h3>${t('สแกนต่อ WiFi')}</h3>
              ${qrSvg(wifiQrText(w.ssid, w.password), 260)}
              <dl class="poster-wifi">
                <dt>WiFi</dt><dd>${esc(w.ssid)}</dd>
                <dt>${t('รหัส')}</dt><dd>${esc(w.password)}</dd>
              </dl>
            </section>
            <section class="poster-step">
              <span class="step-no">2</span>
              <h3>${t('สแกนเปิดเกม')}</h3>
              ${qrSvg(HUB_URL, 260)}
              <p class="poster-url">${HUB_URL.replace(/\/$/, '')}</p>
              <p class="poster-hint">${t('ส่วนใหญ่หน้าเกมจะเด้งขึ้นเองหลังต่อ WiFi')}</p>
            </section>
          </div>

          <section class="poster-play">
            <span class="step-no">3</span>
            <div>
              <h3>${t('เลือกโหมด ใส่ชื่อ กด START')}</h3>
              <p>${t('เล่นคนเดียว หรือดวล 2 คน · ยิงเฉพาะจุดที่ไฟติด · ติดอันดับบนจอทันที')}</p>
            </div>
          </section>

          <ul class="poster-notes">
            <li><b>Android:</b> ${t('ถ้าขึ้นว่า "ไม่มีอินเทอร์เน็ต" ให้กด <b>ใช้ต่อไป / เชื่อมต่อต่อไป</b>')}</li>
            <li><b>iPhone:</b> ${t('ถ้าหน้าเกมไม่ขึ้น ให้สแกนขั้นที่ 2 หรือพิมพ์ {url} ใน Safari', { url: HUB_URL.replace(/^http:\/\/|\/$/g, '') })}</li>
            <li>${t('WiFi นี้ใช้เล่นเกมเท่านั้น ไม่มีอินเทอร์เน็ต · สวมแว่นป้องกันตาทุกครั้ง')}</li>
          </ul>
        </article>`;
    },
    mount(root) {
      if (S.admin && !S.settings?.wifi?.password) send({ t: 'get_settings' });
      $('#print-poster', root)?.addEventListener('click', () => window.print());
    },
  };

  Views.card = {
    html: loading,
    async mount(root) {
      await Stats.load(true);
      if (route() !== 'card') return;
      const g = S.history.find((x) => String(x.id) === routeParam());
      if (!g) {
        root.innerHTML = `<h1 class="page-title">${t('ไม่พบเกมนี้')}</h1><p class="muted">${t('มือถือต้องต่อ WiFi ของสนามจึงจะเปิดการ์ดได้')}</p>`;
        return;
      }
      await showCard(root, g);
    },
  };

  // #r/<data>: a card from a QR link; the result is in the link itself.
  Views.r = {
    html: loading,
    async mount(root) {
      const g = CardLink.decode(routeParam());
      if (!g) {
        root.innerHTML = `<h1 class="page-title">${t('ลิงก์การ์ดไม่ถูกต้อง')}</h1><a class="btn primary" href="#home">${t('หน้าแรก')}</a>`;
        return;
      }
      await showCard(root, g, routeParam());
    },
  };

  // #dare/<data>: a friend's challenge link. At the range it sets up that challenge; on the
  // public site (mobile data) it says how to take it up at the range.
  Views.dare = {
    html() {
      const d = Dare.decode(routeParam());
      if (!d) return `<h1 class="page-title">${t('ลิงก์คำท้าไม่ถูกต้อง')}</h1><a class="btn primary" href="#home">${t('หน้าแรก')}</a>`;
      const atRange = !CLOUD;
      return `
        <h1 class="page-title">${icon('flame')} ${t('คุณถูกท้า!')}</h1>
        <div class="panel challenge-panel stack-sm">
          <span class="eyebrow">${icon('swords')} CHALLENGE</span>
          <b>${t('{name} ท้าคุณ!', { name: nameOf(d) })}</b>
          <div class="big-score num">${Stats.value(d)}<small class="muted"> ${d.time_ms != null ? t('วิ') : t('แต้ม')}</small></div>
          <span class="muted">${Stats.categoryLabel(d.category)}</span>
        </div>
        ${
          atRange
            ? `<button class="btn primary huge block" type="button" id="take-dare">${icon('target')} ${t('รับคำท้า')}</button>
               <p class="muted small center">${t('ระบบจะตั้งโหมด ความยาก และเวลาให้เหมือนรอบนั้น ระหว่างเล่นมีแถบบอกว่ายังขาดอีกเท่าไร')}</p>`
            : `<div class="panel stack-sm">
                 <b>${t('รับคำท้าที่สนาม')}</b>
                 <ol class="rules">
                   <li>${t('เปิดหน้านี้ค้างไว้ แล้วมาที่สนาม')}</li>
                   <li>${t('ต่อ WiFi ของสนาม แล้วกดปุ่มด้านล่าง (WiFi สนามอาจไม่มีอินเทอร์เน็ต จึงต้องเปิดหน้านี้ไว้ก่อน)')}</li>
                 </ol>
                 <a class="btn primary block" href="${esc(`${HUB_URL}#dare/${Dare.encode(d)}`)}">${t('รับคำท้า (ต่อ WiFi สนามแล้ว)')}</a>
               </div>
               <a class="btn ghost block" href="#ranking">${t('ดูอันดับสด')}</a>`
        }`;
    },
    mount(root) {
      const d = Dare.decode(routeParam());
      $('#take-dare', root)?.addEventListener('click', () => setChallenge(d));
    },
  };

  // The card a player gets after scanning: the image to save or share, a dare to send a
  // friend, and how to see it again from home. Opening it keeps it in CardBook.
  // data: the card link's data when the card came from one (#r/<data>).
  async function showCard(root, g, data) {
    CardBook.add(g, data);
    const canvas = await renderCard(g);
    if (!root.isConnected) return;
    const url = canvas.toDataURL('image/png');
    const file = `zombie-blaster-${g.id}.png`;
    const dare = Dare.rowOf(g);
    // At the range (hub Wi-Fi) the same card on the public site, to open later on mobile data.
    const webLink = CLOUD || DEMO ? '' : CardLink.publicBase() ? CardLink.url(g) : '';
    const keep = CLOUD
      ? `<p class="muted small">${t('เก็บการ์ดนี้ไว้ในมือถือเครื่องนี้แล้ว กลับบ้านแล้วเปิดเว็บนี้ ไปที่ ประวัติ › การ์ดของฉัน ก็เจอ')}</p>
         <div class="row">
           <a class="btn small" href="#me">${icon('history')} ${t('การ์ดของฉัน')}</a>
           <a class="btn small ghost" href="#game/${g.id}">${t('ดูรายละเอียดเกม')}</a>
           ${Install.available() ? `<button class="btn small ghost" type="button" id="install-icon">${t('เพิ่มไอคอนลงหน้าจอ')}</button>` : ''}
         </div>`
      : webLink
        ? `<p class="muted small">${t('ลิงก์นี้เปิดด้วยเน็ตมือถือได้ทุกที่ กดเปิดแล้วการ์ดจะเก็บไว้ใน ประวัติ › การ์ดของฉัน บนเว็บ')}</p>
           <div class="row">
             <a class="btn small" href="${esc(webLink)}" target="_blank" rel="noopener">${t('เปิดบนเว็บ (เน็ตมือถือ)')}</a>
             <button class="btn small ghost" type="button" id="copy-card">${t('คัดลอกลิงก์')}</button>
             <a class="btn small ghost" href="#game/${g.id}">${t('ดูรายละเอียดเกม')}</a>
           </div>`
        : `<p class="muted small">${t('บันทึกรูปเก็บไว้ หรือดูรายละเอียดเกมได้ที่ ประวัติ')}</p>
           <a class="btn small ghost" href="#game/${g.id}">${t('ดูรายละเอียดเกม')}</a>`;
    root.innerHTML = `
      <h1 class="page-title">${t('การ์ดผลการเล่น')}</h1>
      <p class="muted">${Stats.categoryLabel(Stats.categoryOf(g))}${g.ts ? ` · ${fmtDate(g.ts)}` : ''}</p>
      <img class="card-img" src="${url}" alt="${t('สรุปผลเกม #{id}', { id: g.id })}">
      <p class="muted small center">${t('กดค้างที่รูปเพื่อบันทึกลงเครื่อง หรือใช้ปุ่มด้านล่าง')}</p>
      <div class="stack">
        <div class="row two-btn">
          <a class="btn primary" href="${url}" download="${file}">${icon('download')} ${t('บันทึกรูป')}</a>
          <button class="btn" type="button" id="share-btn" hidden>${icon('share')} ${t('แชร์รูป')}</button>
        </div>
        ${
          dare
            ? `<div class="panel challenge-panel stack-sm card-dare">
                 <span class="eyebrow">${icon('flame')} ${t('ท้าเพื่อน')}</span>
                 <b>${t('{name} ทำได้ {score} · ใครกล้ามาล้มสถิติ?', { name: nameOf(dare), score: Stats.valueText(dare) })}</b>
                 <span class="muted small">${t('ส่งลิงก์ให้เพื่อนทาง LINE หรือแชทไหนก็ได้ เพื่อนมาที่สนามแล้วกดรับคำท้า ระบบตั้งโหมดให้เหมือนรอบนี้')}</span>
                 <button class="btn primary block" type="button" id="dare-btn">${icon('swords')} ${t('ส่งคำท้าให้เพื่อน')}</button>
               </div>`
            : ''
        }
        <div class="panel stack-sm card-keep">
          <b>${icon('history')} ${t('ดูย้อนหลังได้ทุกเมื่อ')}</b>
          ${keep}
        </div>
      </div>`;
    bindDare(root, g);
    $('#install-icon', root)?.addEventListener('click', () => Install.run());
    $('#copy-card', root)?.addEventListener('click', () =>
      navigator.clipboard?.writeText(webLink).then(
        () => toast(t('คัดลอกลิงก์แล้ว'), 'ok'),
        () => Dialog.prompt(t('คัดลอกลิงก์นี้'), { value: webLink, ok: t('ปิด') }),
      ) ?? Dialog.prompt(t('คัดลอกลิงก์นี้'), { value: webLink, ok: t('ปิด') }),
    );
    canvas.toBlob((blob) => {
      if (!blob) return;
      const shareFile = new File([blob], file, { type: 'image/png' });
      if (!navigator.canShare?.({ files: [shareFile] })) return;
      const btn = $('#share-btn', root);
      if (!btn) return;
      btn.hidden = false;
      // Sharing the picture carries the dare link along, so a friend can take it up.
      const text = dare ? `${Dare.text(dare)} ${Dare.url(dare)}` : 'ZOMBIE BLASTER';
      btn.addEventListener('click', () => navigator.share({ files: [shareFile], title: 'ZOMBIE BLASTER', text }).catch(() => {}));
    });
  }

  // ------------------------------------------------------------------ backup / restore

  const fmtBytes = (n) =>
    n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GB` : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`;

  const DataIO = {
    stamp() {
      const d = new Date();
      const p = (v) => String(v).padStart(2, '0');
      return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
    },

    save(blob, name) {
      const url = URL.createObjectURL(blob);
      const a = Object.assign(document.createElement('a'), { href: url, download: name });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    },

    async errorText(res) {
      try {
        return (await res.json()).msg || `HTTP ${res.status}`;
      } catch {
        return `HTTP ${res.status}`;
      }
    },

    async backup() {
      if (DEMO) return toast('(จำลอง) ดาวน์โหลดไฟล์สำรอง', 'ok');
      try {
        const res = await fetch(`/api/backup?pin=${encodeURIComponent(S.pin ?? '')}`, { cache: 'no-store' });
        if (!res.ok) return toast(await this.errorText(res), 'bad');
        this.save(await res.blob(), `target-range-backup-${this.stamp()}.jsonl`);
        toast('ดาวน์โหลดไฟล์สำรองแล้ว', 'ok');
      } catch {
        toast('ดาวน์โหลดไม่สำเร็จ ตรวจว่ายังต่อ WiFi ของ hub อยู่', 'bad');
      }
    },

    async restore(file) {
      if (!file) return;
      // Check the header here so an obviously wrong file never reaches the hub.
      const head = await file.slice(0, 4096).text();
      let header = null;
      try {
        header = JSON.parse(head.split('\n')[0]);
      } catch {
        /* handled below */
      }
      if (header?.t !== 'target-range-backup') return toast('ไฟล์นี้ไม่ใช่ไฟล์สำรองของ Zombie Blaster', 'bad');
      const games = Math.max(0, (await file.text()).split('\n').filter((l) => l.trim()).length - 1);
      if (!(await Dialog.confirm(`กู้คืนประวัติ ${games} เกมและค่าตั้งทั้งหมด?`, { text: 'ข้อมูลปัจจุบันในบอร์ดจะถูกเขียนทับ แล้ว hub จะรีสตาร์ท', ok: 'กู้คืน', danger: true }))) return;
      if (DEMO) return toast(`(จำลอง) กู้คืน ${games} เกมแล้ว`, 'ok');
      const btn = $('#restore-btn');
      if (btn) btn.disabled = true;
      try {
        const res = await fetch(`/api/restore?pin=${encodeURIComponent(S.pin ?? '')}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: file,
        });
        // 202: uploaded; the hub reports the outcome over the WebSocket, then reboots.
        toast(res.ok ? 'อัปโหลดแล้ว กำลังตรวจสอบไฟล์…' : await this.errorText(res), res.ok ? '' : 'bad');
      } catch {
        toast('อัปโหลดไม่สำเร็จ ตรวจว่ายังต่อ WiFi ของ hub อยู่', 'bad');
      } finally {
        if (btn) btn.disabled = false;
      }
    },
  };

  // ------------------------------------------------------------------ views: admin

  // "วิธีใช้" under each admin section: the long explanation, folded away (the one-line
  // `about` says what the section is for; this says how to use it and what happens).
  // "วิธีใช้" under each admin section: only what the section does not already say on
  // screen (the order of steps, why, what to do when it goes wrong). Field labels and the
  // notes beside the buttons carry the rest, so nothing is written twice.
  const ADMIN_HELP = {
    orders: `
      <ol>
        <li>ลูกค้าเลือกเกมที่มือถือแล้วกด "ไปหน้าชำระเงิน" รายการจะขึ้นที่นี่พร้อมยอดเงินและชื่อผู้เล่น</li>
        <li>ลูกค้าโอน สแกน QR หรือจ่ายเงินสดที่เคาน์เตอร์</li>
        <li>กด <b>ได้รับเงินโอนแล้ว</b> หรือ <b>ได้รับเงินสดแล้ว</b> ให้ตรงกับที่ลูกค้าจ่าย</li>
        <li>ลูกค้ากด START ที่มือถือ เริ่มเล่นได้ทันที</li>
      </ol>
      <ul>
        <li>รายการที่ยังไม่จ่ายจะหายเองใน 15 นาที · รายการที่จ่ายแล้วไม่หมดอายุ รอเล่นได้</li>
        <li>ลูกค้าเปลี่ยนใจหรือกดผิด: กดยกเลิกที่รายการนั้น</li>
        <li>รายงานยอดขายแยกเงินโอนกับเงินสดตามปุ่มที่กด ถ้ากดผิดช่องทาง ยอดจะแยกผิด</li>
      </ul>`,
    members: `
      <ul>
        <li>ลูกค้าสมัครเองที่หน้าเลือกเกม: ใส่ชื่อ ตั้ง PIN และ 4 หลักท้ายเบอร์มือถือ (ไม่บังคับ ใช้ยืนยันตัวตนตอนลืม PIN)</li>
        <li>สมาชิกเข้าระบบด้วยชื่อและ PIN แล้วเกมจะเก็บในประวัติของตัวเองทุกครั้งที่มาเล่น</li>
        <li><b>ลบ</b> (ผู้จัดการขึ้นไป): ลบบัญชีเมื่อลูกค้าขอ ย้อนกลับไม่ได้ ลูกค้าลบเองได้ที่หน้าประวัติของฉัน</li>
      </ul>`,
    nodes: `
      <ul>
        <li><b>ขาดการเชื่อมต่อ</b>: เริ่มเกมไม่ได้ ถ้าหลุดกลางเกม เกมจะพักรอจนหุ่นกลับมา</li>
        <li><b>สัญญาณ (dBm)</b>: ยิ่งใกล้ 0 ยิ่งแรง · ดี = −67 ขึ้นไป · พอใช้ = −67 ถึง −78 · อ่อน = ต่ำกว่า −78 · แรงเกินไป = สูงกว่า −35 (หุ่นอยู่ใกล้ hub เกินไป ควรห่าง 1–2 เมตร)</li>
        <li><b>เชื่อมต่อไม่นิ่ง</b>: ใน 1 นาทีล่าสุดหุ่นเงียบเกิน 2 วินาที ไฟเหลือง/เขียวที่ hub จะสลับไปมา มักเกิดจาก WiFi อื่นในช่องเดียวกัน ให้เปลี่ยนช่องตามที่แนะนำ</li>
        <li><b>กระพริบไฟ</b>: ดูว่าหุ่นตัวไหนคือหมายเลขนี้</li>
        <li><b>Calibrate</b>: ตั้งค่าเซนเซอร์ใหม่ โดยหุ่นจำว่าตอนไม่มีใครยิงอ่านค่าได้เท่าไร แล้วใช้ค่านั้นเป็นจุดเริ่มต้นในการนับ · กดเมื่อหุ่นขึ้นคะแนนเองทั้งที่ไม่มีใครยิง นับผิดจุด หรือหลังย้าย/ขยับหุ่น · หลังกด ห้ามแตะ ห้ามยิง และอย่าเดินชนหุ่นประมาณ 3 วินาที</li>
        <li><b>รีสตาร์ท</b>: ใช้เมื่อหุ่นค้าง</li>
      </ul>
      <p><b>หุ่นขาดการเชื่อมต่อ ทำอย่างไร:</b> ตรวจว่าเสียบไฟ → ดูไฟที่หุ่น ถ้าโซน 1 กระพริบสีฟ้าแปลว่ากำลังหา hub รอสักครู่ → ถ้าไม่หาย ถอดปลั๊กหุ่นแล้วเสียบใหม่</p>`,
    zones: `
      <ul>
        <li>กดที่ชื่อจุดเพื่อเปิดหรือปิด (สีเขียว = เปิดให้ยิง) แล้วกด <b>บันทึกหุ่น 1</b> หรือ <b>บันทึกหุ่น 2</b> · ต้องเปิดอย่างน้อย 1 จุด</li>
        <li>จุดที่ปิด: ไฟไม่ติด เกมไม่สุ่มเป้าที่จุดนั้น ยิงโดนก็ไม่ได้และไม่เสียคะแนน</li>
        <li>โหมดดวล 2 คน: ควรเปิดจุดให้เหมือนกันทั้ง 2 หุ่น ไม่อย่างนั้นสองฝั่งยิงคนละจุด อาจไม่ยุติธรรม</li>
      </ul>`,
    tune: `
      <p><b>หุ่นรู้ได้อย่างไรว่าโดนจุดไหน:</b> หุ่นมีเซนเซอร์ 5 ตัวหลังแผ่นเป้า 5 จุด วัด "แรงสั่น" ที่ลูกกระทบ ลูกโดนจุดเดียว แต่แรงสั่นวิ่งไปทั้งตัวหุ่น เซนเซอร์จุดอื่นจึงรับแรงด้วยแต่เบากว่า ระบบให้คะแนนจุดที่แรงที่สุด (เทียบกับค่าความไวของจุดนั้น)</p>
      <p><b>ค่าความไว (threshold):</b> แรงต้องเกินค่านี้จึงนับว่ามีการยิง</p>
      <ul>
        <li><b>ต่ำไป (ไวเกิน)</b>: แรงสั่นเล็กๆ ก็นับ เช่น คนชนหุ่น หรือยิงจุดข้างๆ → ได้คะแนนผีหรือนับผิดจุด</li>
        <li><b>สูงไป (ไวน้อย)</b>: ยิงโดนเบาๆ แล้วไม่นับ → ลูกค้าบอก "ยิงโดนแล้วไม่ขึ้น"</li>
        <li><b>พอดี</b>: สูงกว่าแรงสั่นรบกวน แต่ต่ำกว่านัดที่เบาที่สุดที่ยิงโดนจริง</li>
      </ul>
      <p><b>Crosstalk:</b> แรงสั่นที่รั่วไปจุดข้างเคียง เช่น ยิงหัวแต่เซนเซอร์อกสั่นแรงด้วย ถ้ารั่วมากระบบอาจนับเป็นอก ขึ้นกับการประกอบจริง (แผ่นเป้ายึดแน่นแค่ไหน มีวัสดุกันสั่นไหม) หุ่นแต่ละตัวจึงไม่เหมือนกัน</p>
      <p><b>ทดสอบ crosstalk ทีละขั้น:</b></p>
      <ol>
        <li>เลือกหุ่นและจำนวนนัดต่อจุด (แนะนำ 5) แล้วกด <b>เริ่มทดสอบ</b> · ระหว่างทดสอบเล่นเกมไม่ได้</li>
        <li>ไฟสีฟ้าติดทีละจุด ยิงจุดที่ไฟติดตามจำนวนนัด จนครบ 5 จุด</li>
        <li>ระบบแสดงตาราง "แยกได้กี่เท่า" (แรงจุดที่ยิง ÷ แรงจุดข้างเคียงที่รั่วมากที่สุด) · <b>3 เท่าขึ้นไป = ดี</b> · ต่ำกว่า 3 เท่า = สีแดง รั่วมากเกินไป</li>
        <li>กด <b>ใช้ค่าที่แนะนำ</b> เพื่อบันทึกและส่งไปที่หุ่นทันที · หรือกดยกเลิก ค่าเดิมไม่เปลี่ยน</li>
      </ol>
      <p><b>ถ้ามีสีแดง:</b> ปรับค่าความไวช่วยได้ไม่มาก ควรแก้ที่ตัวหุ่นก่อน: ยึดแผ่นเป้าให้แน่น เพิ่มยางหรือโฟมกันสั่นระหว่างแผ่นกับโครง แล้วทดสอบใหม่</p>
      <p><b>ควรทำเมื่อ:</b> ประกอบหรือย้ายหุ่น · ลูกค้าบอกยิงโดนแล้วไม่ขึ้นหรือขึ้นผิดจุด · เปลี่ยนแผ่นเป้าหรือเซนเซอร์ · ทำเสร็จแล้วดาวน์โหลดไฟล์สำรองเก็บค่าไว้</p>`,
    ledtest: `
      <ul>
        <li>ใช้หลังเดินสายหรือเปลี่ยนไฟ: ทุกจุดต้องติด ติดตรงตำแหน่ง และเป็นสีเขียว · ถ้าเป็นสีอื่น ให้แก้ "ลำดับสีของไฟ LED" ที่หัวข้อฮาร์ดแวร์</li>
        <li><b>ยิงด้วยการแตะ</b> กับ <b>จำลองหุ่น</b> ต่างกันอย่างไร: แตะ = เฉพาะเครื่องนี้ ใช้กับหุ่นจริงที่ออนไลน์อยู่ · จำลอง = hub ทำเหมือนมีหุ่นที่ยังไม่ได้เสียบไฟ และทุกเครื่องแตะยิงได้ เมื่อเสียบหุ่นจริง hub ใช้หุ่นจริงแทนเอง</li>
      </ul>`,
    price: `
      <ol>
        <li>ติ๊ก <b>เปิดระบบราคา</b> แล้วใส่เวลาเล่นที่ให้เลือก</li>
        <li>กด <b>+ เพิ่มปืน</b> ตั้งชื่อ แล้วใส่ราคาของแต่ละเวลาเล่น</li>
        <li>เปิดช่องทางรับเงินอย่างน้อย 1 ช่องทาง เปิดหลายช่องทางได้ ลูกค้าเลือกเอง</li>
        <li>กด <b>บันทึกราคา</b> มีผลกับรายการใหม่ทันที (รายการที่จ่ายแล้วคิดตามราคาตอนจ่าย)</li>
      </ol>
      <ul>
        <li>เจ้าของเล่นฟรีได้: เข้าระบบด้วย PIN เจ้าของ แล้วติ๊ก "เล่นฟรี" ที่หน้าเลือกเกม (บันทึกในประวัติว่าเล่นฟรี)</li>
      </ul>`,
    rules: `
      <ul>
        <li><b>ระดับความยาก</b>: "เป้าต่อนาที" = ไฟขึ้นกี่ครั้งต่อนาที · "ไฟติดนาน" = ต้องยิงให้ทันภายในเวลานี้ · เช่น 20 เป้า/นาที ไฟติด 2000 = ไฟขึ้นทุก 3 วินาที ติดนาน 2 วินาที</li>
        <li>เป้าต่อนาทีมากขึ้นหรือไฟติดสั้นลง = ยากขึ้น</li>
        <li>กด <b>บันทึกกติกา</b> มีผลกับเกมถัดไป · อันดับเก่ายังอยู่ ถ้าเปลี่ยนคะแนนมาก อันดับเก่ากับใหม่อาจเทียบกันไม่ได้</li>
      </ul>`,
    wifi: `
      <ul>
        <li>หลังเปลี่ยนช่องสัญญาณ หุ่นจะหา hub ในช่องใหม่เอง · ถ้าเปิดอินเทอร์เน็ตอยู่ ช่องจะตาม WiFi ร้านอัตโนมัติ (ตั้งเองไม่ได้)</li>
        <li>เปลี่ยน PIN: ใส่เฉพาะช่องที่ต้องการเปลี่ยน ช่องที่เว้นว่างใช้ PIN เดิม</li>
        <li><b>ลืม PIN เจ้าของ</b>: ต้องให้ผู้ติดตั้งระบบรีเซ็ตเป็นค่าโรงงาน จดเก็บไว้ในที่ปลอดภัย</li>
      </ul>`,
    data: `
      <p><b>เลือกใช้อะไรเมื่อไร:</b></p>
      <ul>
        <li>เปลี่ยนบอร์ดใหม่: ดาวน์โหลดไฟล์สำรองจากบอร์ดเก่า แล้วกู้คืนที่บอร์ดใหม่</li>
        <li>อยากเริ่มนับยอดขายใหม่: ล้างประวัติเกมและยอดขายในบอร์ด</li>
        <li>ยกเครื่องให้ร้านอื่น: รีเซ็ตทั้งเครื่อง (ต้องพิมพ์คำยืนยันก่อน)</li>
        <li>ต้องการทุกเกมไปทำบัญชี: ดาวน์โหลด CSV จาก SD card (บอร์ดเก็บแค่ 300 เกมล่าสุด)</li>
      </ul>`,
    ota: `
      <ol>
        <li>เปิดหัวข้อ "อินเทอร์เน็ต" ไว้ก่อน (hub ต้องต่อ WiFi ร้านได้)</li>
        <li>hub ตรวจเวอร์ชันใหม่เองเป็นระยะ หรือกด <b>ตรวจเวอร์ชันตอนนี้</b></li>
        <li>ถ้ามีเวอร์ชันใหม่ กด <b>ติดตั้งเวอร์ชันใหม่</b></li>
        <li>hub อัปเดตหุ่นทีละตัว (ไฟหุ่นเป็นสีม่วง) แล้วอัปเดตตัวเองและรีสตาร์ท</li>
        <li>หลังรีสตาร์ท ปล่อย hub ไว้อย่างน้อย 1 นาที ระบบจะตรวจว่าเวอร์ชันใหม่ทำงานปกติ ถ้ามีปัญหาจะกลับไปใช้เวอร์ชันเดิมเอง</li>
      </ol>
      <ul>
        <li>หุ่นที่ไม่ออนไลน์ตอนติดตั้งจะถูกข้าม กดติดตั้งอีกครั้งเมื่อหุ่นออนไลน์</li>
        <li>ถ้าหน้าจอขึ้นว่า "ระบบกำลังรออัปเดตให้ครบ" แปลว่า hub กับหน้าเว็บคนละเวอร์ชัน เจ้าของต้องกดติดตั้งอีกครั้ง</li>
      </ul>`,
    cloud: `
      <ul>
        <li><b>ได้อะไรอีก</b>: QR บนการ์ดผลเกมเปิดได้แม้ออกจากร้านแล้ว · ผู้ดูแลดูสถานะจากระยะไกลได้</li>
        <li><b>ต้องมี</b>: WiFi ร้านแบบ 2.4 GHz และบัญชี hub (อีเมลและรหัสผ่าน ได้จากผู้ติดตั้งระบบ)</li>
        <li><b>ตั้งค่า</b>: ติ๊กเปิดใช้ ใส่ชื่อ/รหัส WiFi ร้าน และบัญชี hub → บันทึก → รีสตาร์ท hub</li>
        <li><b>สถานะ</b>: "WiFi ร้าน" = ต่อเราเตอร์ได้ไหม · "Firebase login แล้ว" = บัญชีถูกต้อง · "ส่งล่าสุด" = ส่งข้อมูลขึ้นเว็บล่าสุดเมื่อไร</li>
        <li>เมื่อเปิดใช้ WiFi ของสนามจะย้ายไปช่องเดียวกับ WiFi ร้าน ถ้าเราเตอร์เปลี่ยนช่อง ให้รีสตาร์ท hub</li>
        <li>เน็ตหลุด สนามก็ยังเล่นได้ปกติ ข้อมูลจะส่งขึ้นเว็บเมื่อเน็ตกลับมา</li>
      </ul>`,
    hardware: `
      <ul>
        <li><b>เวลาพักหลังยิงโดน</b> (ค่าเริ่มต้น 60): ถ้านัดเดียวนับ 2 ครั้ง ให้เพิ่ม · ถ้ายิงรัวแล้วนัดหลังหาย ให้ลด</li>
        <li><b>เวลาตัดสินว่าโดนจุดไหน</b> (ค่าเริ่มต้น 8): มากขึ้น = ตัดสินจุดแม่นขึ้นเล็กน้อยแต่ไฟตอบสนองช้าลง</li>
        <li>กด <b>บันทึกและส่งไปที่หุ่น</b> มีผลทันทีทั้ง 2 หุ่น</li>
      </ul>`,
  };

  // The developer page's tabs, as Admin.tabsFor: [key, label, unused, icon].
  const DEV_TABS = [
    ['dev', 'ภาพรวม', 0, 'history'],
    ['nodes', 'หุ่น', 0, 'crosshair'],
    ['shopset', 'ร้าน', 0, 'tags'],
    ['system', 'ระบบ', 0, 'settings'],
  ];
  const DEV_STALE_S = 150; // no status for this long: the hub is off or offline

  const Admin = {
    html() {
      if (CLOUD) return this.cloudHtml();
      if (!S.admin) {
        return `
          <h1>ผู้ดูแลระบบ</h1>
          <form class="card stack login-card" id="pin-form">
            <label class="field">ใส่ PIN ของคุณ
              <input type="password" id="pin" class="pin-input" inputmode="numeric" autocomplete="off" maxlength="8" required>
            </label>
            <button class="btn primary block" type="submit">เข้าสู่ระบบ</button>
            <div class="tw:grid tw:gap-2.5 tw:rounded-xl tw:bg-surface-2 tw:p-3">${[ROLE.staff, ROLE.manager, ROLE.director]
              .map(
                (r) => `<div class="tw:flex tw:items-start tw:gap-2.5">
                  <span class="tw:mt-0.5 ${ROLE_TONES[r]}">${icon(ROLE_ICONS[r])}</span>
                  <div class="tw:grid tw:gap-0.5"><b>${ROLE_NAMES[r]}</b><span class="muted small">${ROLE_SUMMARY[r]}</span></div>
                </div>`,
              )
              .join('')}</div>
            <p class="muted small">ระบบรู้เองว่าคุณเป็นพนักงาน ผู้จัดการ หรือเจ้าของ จาก PIN ที่ใส่ · ลืม PIN ให้ถามเจ้าของร้าน (เจ้าของเท่านั้นที่เปลี่ยน PIN ได้)</p>
          </form>
          <div class="links"><a class="btn ghost" href="#home">หน้าแรก</a></div>`;
      }
      const R = S.role;
      const canZones = can(ROLE.manager);
      const canTune = can(ROLE.manager);
      const tabs = Admin.tabsFor(R);
      const tab = tabs.some(([k]) => k === this.tab) ? this.tab : tabs[0][0];
      this.tab = tab;
      const lockTag = `<span class="tag tw:ml-2 tw:align-middle">${icon('lock')} ดูอย่างเดียว</span>`;
      // about: one plain sentence under the title: what this section is for, so anyone can tell.
      // help: a key of ADMIN_HELP, shown behind a "วิธีใช้" toggle under the about line.
      const sec = (key, title, body, { id = '', open = false, locked = false, about = '', help = '' } = {}) =>
        `<details class="card admin-sec" data-tab="${key}"${id ? ` id="${id}"` : ''}${open ? ' open' : ''}${key === tab ? '' : ' hidden'}>
          <summary>${title}${locked ? lockTag : ''}</summary>${about ? `<p class="sec-about">${about}</p>` : ''}${
            ADMIN_HELP[help] ? `<details class="sec-help"><summary>${icon('chevron-right')} วิธีใช้</summary><div class="sec-help-body">${ADMIN_HELP[help]}</div></details>` : ''
          }${body}
        </details>`;
      const nodeChips = [1, 2]
        .map((id) => `<button class="chip" type="button" data-node="${id}" aria-pressed="${S.tuneNode === id}">หุ่น ${id}</button>`)
        .join('');
      return `
        <h1>ผู้ดูแลระบบ</h1>
        <div class="stack" id="admin-root">
          <div class="tw:flex tw:items-center tw:gap-3 tw:rounded-app tw:border tw:border-line tw:bg-panel tw:px-4 tw:py-3">
            <div class="tw:grid tw:min-w-0 tw:flex-1 tw:gap-1.5">
              ${roleBadge(R)}
              <span class="muted small">${ROLE_HINTS[R]}</span>
            </div>
            <button class="btn ghost small tw:shrink-0" type="button" id="admin-logout">${icon('log-out')} ออกจากระบบ</button>
          </div>
          <div class="admin-status" id="admin-status"></div>
          <div class="tw:sticky tw:top-[calc(54px+env(safe-area-inset-top,0px))] tw:z-[6] tw:flex tw:gap-1.5 tw:rounded-2xl tw:border tw:border-line tw:bg-bg/90 tw:p-1.5 tw:backdrop-blur" role="tablist" id="admin-tabs">${this.tabButtons(tabs, tab)}</div>

          <div class="admin-links admin-sec" data-tab="shop"${tab === 'shop' ? '' : ' hidden'}>
            ${can(ROLE.director) ? `<a class="btn" href="#report">${icon('history')} รายงานยอดขาย</a>` : ''}
            <a class="btn" href="#screen">${icon('trophy')} จอกลางสนาม</a>
            <a class="btn" href="#poster">${icon('target')} ป้าย QR</a>
            <p class="muted small admin-links-note">จอกลางสนาม: เปิดบนทีวีหรือจอใหญ่ แสดงเกมสดและอันดับ · ป้าย QR: พิมพ์ติดหน้าร้าน ให้ลูกค้าสแกนต่อ WiFi แล้วเข้าเกม</p>
          </div>
          ${sec('shop', 'รายการชำระเงิน', `
            <div id="orders-admin" class="stack"></div>
            <p class="muted small">ตรวจให้แน่ใจว่าเงินเข้าแล้ว (ดูยอดในแอปธนาคาร หรือรับเงินสดในมือ) ก่อนกดยืนยันทุกครั้ง · กดแล้วลูกค้าจะกด START เล่นได้ทันที</p>
          `, { open: true, help: 'orders', about: 'ลูกค้าที่เลือกเกมและกดไปหน้าชำระเงินจะขึ้นที่นี่ เมื่อได้รับเงินแล้วกด "ได้รับเงินโอนแล้ว" หรือ "ได้รับเงินสดแล้ว" เพื่อให้ลูกค้าเริ่มเล่นได้' })}
          ${sec('shop', 'สมาชิก', `
            <div class="stack">
              <div class="row"><input type="search" id="member-q" placeholder="ค้นหาชื่อ หรือรหัสสมาชิก เช่น M00012" autocomplete="off">
                <button class="btn small" type="button" id="member-search">ค้นหา</button></div>
              <div id="member-list" class="stack"></div>
              ${can(ROLE.manager) ? '<p class="muted small">ลูกค้าลืม PIN: ให้ลูกค้าบอก 4 หลักท้ายเบอร์โทร ถ้าตรงกับ "เบอร์ลงท้าย" ในรายการ จึงกด "ตั้ง PIN ใหม่" (กันคนอื่นแอบใช้ชื่อลูกค้า) · ถ้าขึ้นว่าไม่ได้ใส่เบอร์ ให้ยืนยันตัวตนด้วยวิธีอื่นก่อน</p>' : '<p class="muted small">ลูกค้าลืม PIN หรืออยากลบบัญชี: แจ้งผู้จัดการหรือเจ้าของร้าน</p>'}
            </div>
          `, { id: 'members-card', open: true, help: 'members', about: 'สมาชิกคือลูกค้าที่สมัครด้วยชื่อและ PIN ทุกครั้งที่มาเล่นจะเก็บประวัติและอันดับไว้ให้ดูย้อนหลัง พิมพ์ชื่อหรือรหัสสมาชิก (เช่น M00012) เพื่อค้นหา' })}

          ${sec('nodes', 'สถานะหุ่น', `
            <div class="stack" id="nodes-detail"></div>
          `, { open: true, help: 'nodes', about: 'ดูว่าหุ่นแต่ละตัวต่อกับ hub อยู่ไหม สัญญาณดีแค่ไหน และสั่งหุ่นทีละตัวได้' })}
          ${sec('nodes', 'จุดที่ให้ยิงของแต่ละหุ่น', `
            <div class="stack">
              ${this.zonesForm(canZones)}
              <p class="muted small">เปลี่ยนได้เฉพาะตอนไม่มีเกม</p>
            </div>
          `, { id: 'zones-card', locked: !canZones, help: 'zones', about: 'เลือกว่าหุ่นแต่ละตัวจะให้ยิงจุดไหนบ้าง เช่น ถ้าเซนเซอร์จุดไหนเสีย ให้ปิดจุดนั้นไว้ก่อน เกมยังเล่นได้ด้วยจุดที่เหลือ' })}
          ${sec('nodes', 'จูนเซนเซอร์', `
            <div class="stack">
              <div class="chips" id="tune-node">${nodeChips}</div>
              <p class="muted small">เลือกหุ่น แล้วยิงหรือเคาะที่แผ่นเป้า แท่งกราฟแสดงแรงที่เซนเซอร์ทั้ง 5 จุดรับได้ · เส้นแดง = ค่าความไว (threshold) แรงต้องเกินเส้นนี้จึงนับว่าโดน · แท่งสีเขียว = จุดที่ระบบนับว่าโดน</p>
              <div class="bars" id="bars"></div>
              <label class="toggle"><input type="checkbox" id="tune-live"> โหมดจูน: แสดงแรงที่เบามากด้วย ใช้ตอนปรับค่า · ระหว่างเปิด หุ่นตัวนี้จะไม่นับคะแนนในเกม ปิดทุกครั้งเมื่อปรับเสร็จ</label>
              <form id="thr-form" class="stack"><fieldset class="stack tw:m-0 tw:min-w-0 tw:border-0 tw:p-0 tw:disabled:opacity-60" ${canTune ? '' : 'disabled'}>
                <div>
                  <span class="mini-label" style="text-align:left">ค่าความไวของแต่ละจุด (ตัวเลขน้อย = ไวขึ้น เคาะเบาก็นับ · ตัวเลขมาก = ไวน้อยลง กันนับผิดจากแรงสั่นของจุดข้างๆ)</span>
                  <div class="grid-5">${ZONES.map((z, i) => `<label><span class="mini-label">${z}</span><input type="number" min="10" max="4095" id="thr-${i}" required></label>`).join('')}</div>
                </div>
                ${canTune ? '<button class="btn primary" type="submit">บันทึกค่าความไว</button>' : '<p class="muted small">ค่าความไวปัจจุบัน (ผู้จัดการขึ้นไปจึงแก้ได้)</p>'}
              </fieldset></form>
              <div class="card stack" style="background:var(--surface-2)">
                <h3>ทดสอบการนับผิดจุด (crosstalk) · แนะนำทำทุกครั้งหลังประกอบหรือย้ายหุ่น</h3>
                <p class="muted small">ยิงตามไฟสีฟ้าทีละจุดจนครบ 5 จุด ระบบจะเสนอค่าความไวที่เหมาะให้${canTune ? ' กด "ใช้ค่าที่แนะนำ" เพื่อบันทึก' : ' (ผู้จัดการขึ้นไปกดใช้ค่าที่แนะนำได้)'}</p>
                <div class="row">
                  <select id="xt-shots" style="max-width:140px">${[3, 5, 8, 10].map((n) => `<option value="${n}" ${n === 5 ? 'selected' : ''}>${n} นัด/โซน</option>`).join('')}</select>
                  <button class="btn primary small" type="button" id="xt-start">เริ่มทดสอบ</button>
                  <button class="btn small" type="button" id="xt-cancel">ยกเลิก</button>
                </div>
                <div id="xt-status" class="small"></div>
                <div id="xt-report"></div>
              </div>
            </div>
          `, { locked: !canTune, help: 'tune', about: 'ปรับความไวของเซนเซอร์ ใช้เมื่อยิงโดนแล้วไม่นับ หรือยิงจุดหนึ่งแต่ไปนับอีกจุด' })}
          ${can(ROLE.manager) ? sec('nodes', 'ทดสอบไฟและยิงจำลอง', `
            <div class="stack">
              ${[1, 2]
                .map(
                  (id) => `<div><b>หุ่น ${id}</b><div class="chips" style="margin-top:6px">${ZONES.map(
                    (z, i) => `<button class="chip" type="button" data-led="${id}:${i}">${i + 1} ${z}</button>`,
                  ).join('')}</div></div>`,
                )
                .join('')}
              <label class="toggle"><input type="checkbox" id="sim-tap" ${S.simTap ? 'checked' : ''}> ยิงด้วยการแตะ: แตะจุดบนรูปหุ่นในหน้าเกมแทนการยิงจริง (เฉพาะเครื่องนี้)</label>
              <label class="toggle"><input type="checkbox" id="sim-nodes" ${anySim() ? 'checked' : ''}> จำลองหุ่นที่ยังไม่ได้ต่อ: เริ่มเกมได้แม้หุ่นยังไม่เสียบไฟ ทุกเครื่องแตะยิงได้ · ปิดเองเมื่อรีสตาร์ท hub · อย่าเปิดทิ้งไว้ตอนลูกค้าเล่นจริง</label>
            </div>
          `, { help: 'ledtest', about: 'กดชื่อจุดเพื่อให้ไฟจุดนั้นติดสีเขียวครู่หนึ่ง ใช้ตรวจว่าไฟทุกจุดทำงานและติดตรงตำแหน่ง (ทำได้เฉพาะตอนไม่มีเกม)' }) : ''}

          ${can(ROLE.director) ? `
          ${sec('shopset', 'ราคา ปืน และการรับเงิน', `
            ${this.priceForm()}
          `, { open: true, help: 'price', about: 'ตั้งราคา เวลาเล่น ปืน และช่องทางรับเงิน (พร้อมเพย์ รูป QR เงินสด) สิ่งที่ตั้งที่นี่คือสิ่งที่ลูกค้าเห็นตอนเลือกเกมและจ่ายเงิน' })}
          ${sec('shopset', 'กติกาเกม', `
            ${this.rulesForm()}
          `, { help: 'rules', about: 'ตั้งคะแนนของแต่ละจุดบนหุ่น และความเร็วของเป้าในแต่ละระดับความยาก มีผลกับเกมถัดไป ไม่กระทบเกมที่เล่นอยู่' })}

          ${sec('system', 'WiFi, PIN และระบบ', `
            <div class="stack">
              ${this.wifiForm()}
              ${this.pinForm()}
              <button class="btn danger" type="button" id="reboot-hub">รีสตาร์ท hub</button>
              <p class="muted small">รีสตาร์ท hub: ใช้เมื่อระบบค้าง หรือหลังเปลี่ยน WiFi · เกมที่เล่นอยู่จะหยุด ทุกเครื่องหลุดไปครู่หนึ่ง (ไม่เกินประมาณ 30 วินาที) แล้วกลับมาใช้ได้เอง</p>
            </div>
          `, { open: true, help: 'wifi', about: 'ตั้งชื่อและรหัส WiFi ของสนาม เปลี่ยน PIN ของพนักงาน ผู้จัดการ และเจ้าของ และรีสตาร์ท hub' })}
          ${sec('system', 'ข้อมูล สำรอง และ SD card', `
            <div class="stack">
              <div id="storage-status" class="stack"></div>
              <div class="card stack" style="background:var(--surface-2)">
                <h3>สำรองข้อมูล</h3>
                <p class="muted small">ดาวน์โหลดไฟล์เดียวที่มีประวัติเกมในบอร์ดและค่าตั้งทุกอย่าง ใช้กู้คืนเมื่อบอร์ดเสียหรือเปลี่ยนบอร์ด · ควรดาวน์โหลดหลังตั้งค่าหรือจูนเสร็จทุกครั้ง · ในไฟล์มีรหัส WiFi และ PIN เก็บไว้ในที่ปลอดภัย · "ประวัติ CSV" เปิดดูด้วย Excel ได้</p>
                <div class="row">
                  <button class="btn primary small" type="button" id="backup-btn">${icon('download')} ดาวน์โหลดไฟล์สำรอง</button>
                  ${DEMO ? '' : '<a class="btn small" href="/export.csv" download>ประวัติ CSV</a>'}
                </div>
              </div>
              <div class="card stack" style="background:var(--surface-2);position:relative">
                <h3>กู้คืนจากไฟล์สำรอง</h3>
                <p class="muted small">เลือกไฟล์สำรองที่เคยดาวน์โหลดไว้ แล้วกด "กู้คืน" · ประวัติและค่าตั้งปัจจุบันจะถูกแทนที่ด้วยข้อมูลในไฟล์ แล้ว hub จะรีสตาร์ทเอง · ทำได้เฉพาะตอนไม่มีเกม</p>
                <input type="file" id="restore-file" class="file-offscreen" accept=".jsonl,.json,.txt,application/x-ndjson,application/json,text/plain">
                <div class="row">
                  <label class="btn small" for="restore-file" role="button" tabindex="0">เลือกไฟล์สำรอง</label>
                  <span class="muted small" id="restore-name">ยังไม่ได้เลือกไฟล์</span>
                </div>
                ${captiveHint()}
                <button class="btn danger small" type="button" id="restore-btn" disabled>กู้คืน</button>
              </div>
              <div class="card stack" style="background:var(--surface-2)">
                <h3>คลังถาวรใน SD card</h3>
                <p class="muted small">ทุกเกมถูกบันทึกลง SD card ไว้ถาวร ไม่ถูกลบ (ในบอร์ดเก็บได้แค่เกมล่าสุดจำนวนหนึ่ง) · ถ้าถอดการ์ดออก เกมที่เล่นระหว่างนั้นจะถูกคัดลอกลงการ์ดเมื่อใส่กลับ · ดาวน์โหลดทั้งหมดเป็น CSV (เปิดด้วย Excel) ได้</p>
                <div id="sd-status" class="stack"></div>
                ${DEMO ? '' : `<div class="row">
                  <a class="btn small" href="/api/archive.csv" download>คลังทั้งหมด CSV</a>
                  <a class="btn small ghost" href="/api/archive.jsonl" download>คลังทั้งหมด JSONL</a>
                </div>`}
              </div>
              <div class="card stack" style="background:var(--surface-2)">
                <h3>ล้างข้อมูล</h3>
                <p class="muted small">ย้อนกลับไม่ได้ ควรดาวน์โหลดไฟล์สำรองก่อน · ทำได้เฉพาะตอนไม่มีเกม · SD card ไม่ถูกลบ · เลขเกมนับต่อ ไม่ย้อนกลับไปใช้ซ้ำ</p>
                <button class="btn danger small" type="button" data-wipe="clear_history">ล้างประวัติเกมและยอดขายในบอร์ด</button>
                <p class="muted small">ล้างประวัติ: ลบเฉพาะประวัติเกมและยอดขายในบอร์ด ส่วนราคา ค่าจูน WiFi PIN และสมาชิกยังอยู่ครบ</p>
                <button class="btn danger small" type="button" data-wipe="factory_reset">รีเซ็ตทั้งเครื่องเป็นค่าโรงงาน</button>
                <p class="muted small">รีเซ็ตทั้งเครื่อง: ลบทุกอย่าง ทั้งประวัติ สมาชิก และค่าตั้ง (ราคา ค่าจูน WiFi PIN บัญชีอินเทอร์เน็ต) แล้วรีสตาร์ท ใช้เมื่อจะยกเครื่องให้ร้านอื่นหรือเริ่มใหม่หมด · หลังรีเซ็ตจะกลับเป็น WiFi <b>TARGET-RANGE</b> รหัส <b>targetrange</b> PIN เจ้าของ <b>1922</b> ผู้จัดการ <b>1212</b> พนักงาน <b>1111</b></p>
                <h3>ข้อมูลบนเว็บ (cloud)</h3>
                <p class="muted small">ลบประวัติเกมที่ขึ้นบนหน้าดูสดทางอินเทอร์เน็ต (ต้องเปิดหัวข้อ "อินเทอร์เน็ต" ไว้) · ข้อมูลในบอร์ดและ SD card ไม่ถูกลบ · "log คำสั่ง" คือบันทึกคำสั่งที่ผู้ดูแลสั่งจากระยะไกล ใช้ตรวจปัญหา</p>
                <button class="btn danger small" type="button" data-wipe="cloud_games">ล้างประวัติเกมบน cloud</button>
                <button class="btn small ghost" type="button" data-wipe="cloud_log">ล้าง log คำสั่งบน cloud</button>
              </div>
            </div>
          `, { help: 'data', about: 'ดูพื้นที่เก็บข้อมูล ดาวน์โหลดไฟล์สำรองเก็บไว้ กู้คืนจากไฟล์สำรอง และล้างข้อมูล' })}
          ${sec('system', 'อัปเดตเฟิร์มแวร์ (ไร้สาย)', `
            <div class="stack">
              <p class="muted small">กดติดตั้งได้เฉพาะตอนไม่มีเกม · ใช้เวลาราว 2–5 นาที ระหว่างนั้นเล่นเกมไม่ได้ ห้ามปิดเครื่องหรือถอดปลั๊ก</p>
              <div id="ota-status" class="stack-sm"></div>
              <div class="row">
                <button class="btn small" type="button" id="ota-check">ตรวจเวอร์ชันตอนนี้</button>
                <button class="btn primary small" type="button" id="ota-install" disabled>ติดตั้งเวอร์ชันใหม่</button>
              </div>
            </div>
          `, { help: 'ota', about: 'ติดตั้งระบบเวอร์ชันใหม่ (hub หน้าเว็บ และหุ่น) ผ่านอินเทอร์เน็ต ไม่ต้องเสียบสาย ป้ายเขียว = ล่าสุดแล้ว ป้ายเหลือง = มีเวอร์ชันใหม่' })}
          ${sec('system', 'อินเทอร์เน็ต (ดูสดผ่านเว็บ)', `
            <div class="stack">
              <div id="cloud-status" class="stack-sm"></div>
              <form id="cloud-form" class="stack">
                <label class="toggle"><input type="checkbox" id="cloud-on"> เปิดใช้อินเทอร์เน็ต</label>
                <label class="field">ชื่อ WiFi ร้าน (ต้องเป็น 2.4 GHz · 5 GHz ใช้ไม่ได้)<input type="text" id="cloud-ssid" maxlength="32" autocomplete="off"></label>
                <label class="field">รหัส WiFi ร้าน<input type="password" id="cloud-pass" maxlength="63" autocomplete="new-password"></label>
                <label class="field">อีเมลบัญชี hub (ได้จากผู้ติดตั้งระบบ)<input type="email" id="cloud-email" maxlength="96" autocomplete="off"></label>
                <label class="field">รหัสผ่านบัญชี hub<input type="password" id="cloud-secret" maxlength="96" autocomplete="new-password"></label>
                <p class="muted small">ช่องรหัสที่เว้นว่าง = ใช้รหัสเดิม · บันทึกแล้วต้องรีสตาร์ท hub</p>
                <button class="btn" type="submit">บันทึก</button>
              </form>
            </div>
          `, { help: 'cloud', about: 'ให้ hub ต่อ WiFi ร้านที่มีอินเทอร์เน็ต เพื่อส่งผลเกมขึ้นเว็บ ลูกค้าดูเกมสดและประวัติจากมือถือได้ทุกที่ และใช้รับอัปเดตระบบ' })}
          ${sec('system', 'ฮาร์ดแวร์ไฟและเซนเซอร์', `
            <form id="hw-form" class="stack">
              <label class="field">เวลาพักหลังยิงโดน (มิลลิวินาที): ช่วงนี้ไม่นับซ้ำ กันนัดเดียวนับเป็น 2 ครั้ง <input type="number" min="20" max="1000" id="hw-lock" required></label>
              <label class="field">เวลาตัดสินว่าโดนจุดไหน (มิลลิวินาที): ถ้าเซนเซอร์หลายจุดรับแรงพร้อมกัน ระบบรอเท่านี้แล้วเลือกจุดที่แรงที่สุด <input type="number" min="2" max="30" id="hw-arb" required></label>
              <label class="field">ความสว่างไฟ (10–255 ยิ่งมากยิ่งสว่าง) <input type="number" min="10" max="255" id="hw-bri" required></label>
              <label class="field">ลำดับสีของไฟ LED: ถ้าทดสอบไฟสีเขียวแต่ติดเป็นสีอื่น ให้เปลี่ยนค่านี้
                <select id="hw-order">${COLOR_ORDERS.map((o) => `<option>${o}</option>`).join('')}</select>
              </label>
              <label class="field">ความเร็วสัญญาณไฟ
                <select id="hw-khz"><option value="800">800 kHz (ปกติ)</option><option value="400">400 kHz (ไฟรุ่นเก่าที่ระบุ 400 kHz เท่านั้น)</option></select>
              </label>
              <button class="btn primary" type="submit">บันทึกและส่งไปที่หุ่น</button>
            </form>
          `, { help: 'hardware', about: 'ค่าของไฟ LED และเซนเซอร์ที่ส่งไปที่หุ่น ผู้ติดตั้งตั้งไว้ให้แล้ว ปกติไม่ต้องแก้ ถ้าไม่แน่ใจอย่าเปลี่ยน' })}` : ''}
        </div>
        <div class="links"><a class="btn ghost" href="#home">หน้าแรก</a></div>`;
    },

    // The owner's forms, also shown on the developer page (cloudHtml): one copy, so both
    // always have the same fields. fillForms() fills whichever are on the page.
    priceForm() {
      return `<form id="price-form" class="stack">
              <label class="toggle"><input type="checkbox" id="price-on"> เปิดระบบราคา: ลูกค้าเห็นราคาก่อนเล่น และเริ่มเกมได้หลังพนักงานยืนยันว่ารับเงินแล้ว · ปิด = ทุกคนเล่นฟรี</label>
              <label class="field">เวลาเล่นที่ให้ลูกค้าเลือก (วินาที) พิมพ์คั่นด้วยจุลภาค เช่น 30, 60, 90 ได้สูงสุด 6 แบบ<input type="text" id="price-durations" inputmode="numeric" placeholder="30, 60, 90, 120"></label>
              <div class="grid-2">
                <label class="field">รอบทดลองเล่น: นานกี่วินาที<input type="number" min="10" max="600" id="trial-s" required></label>
                <label class="field">รอบทดลองเล่น: ราคา (บาท/คน ราคาเดียวทุกปืน)<input type="number" min="0" max="100000" id="trial-price" required></label>
              </div>
              <label class="field">ราคาโหมด IPSC test speed (บาท/คน/รอบ ราคาเดียวไม่ขึ้นกับปืนและเวลา)<input type="number" min="0" max="100000" id="ipsc-price" required></label>
              <label class="field">พร้อมเพย์สำหรับรับเงิน: ระบบสร้าง QR พร้อมยอดเงินให้ลูกค้าสแกนจ่าย ใส่เบอร์มือถือ (10 หลัก) เลขบัตรประชาชน/เลขภาษี (13 หลัก) หรือ e-wallet (15 หลัก)<input type="text" id="pp-id" inputmode="numeric" maxlength="20" placeholder="เว้นว่าง = ไม่ใช้พร้อมเพย์"></label>
              <label class="field">ชื่อผู้รับเงิน: แสดงใต้ QR ให้ลูกค้าตรวจก่อนโอนว่าโอนถูกร้าน<input type="text" id="pp-name" maxlength="30"></label>
              <div class="field">รูปรับเงิน (ไม่บังคับ): เช่น รูป QR ของร้าน หรือรูปเลขบัญชีธนาคาร ลูกค้าจะเห็นรูปนี้ที่หน้าชำระเงิน
                <div id="pay-image-box" class="stack" style="margin-top:6px"></div>
                <input type="file" id="pay-image-file" class="file-offscreen" accept="image/*">
              </div>
              <label class="toggle"><input type="checkbox" id="price-cash"> รับเงินสด: ลูกค้าเลือก "เงินสด" แล้วมาจ่ายที่เคาน์เตอร์ พนักงานกด "ได้รับเงินสดแล้ว"</label>
              <div id="gun-table" class="stack"></div>
              <button class="btn small" type="button" id="gun-add">+ เพิ่มปืน</button>
              <p class="muted small">ปืนแต่ละแบบตั้งราคาตามเวลาเล่นได้ ราคาเป็นบาทต่อผู้เล่น 1 คน · ดวล 2 คนคิดราคาปืนของแต่ละคนรวมกัน · ปืนไม่มีผลกับเวลาและคะแนน ใช้คิดราคาและบันทึกในประวัติเท่านั้น</p>
              <button class="btn primary" type="submit">บันทึกราคา</button>
            </form>`;
    },
    rulesForm() {
      return `<form id="game-form" class="stack">
              <div><span class="mini-label" style="text-align:left">คะแนนต่อโซน</span>
                <div class="grid-5">${ZONES.map((z, i) => `<label><span class="mini-label">${z}</span><input type="number" min="0" max="100" id="pts-${i}" required></label>`).join('')}</div>
              </div>
              <label class="field">คะแนนที่หักเมื่อยิงผิดจุด (ยิงจุดที่ไฟไม่ได้ติด)<input type="number" min="0" max="100" id="penalty" required></label>
              <label class="field">ช่วงผ่อนผันหลังไฟดับ (มิลลิวินาที, 1000 = 1 วินาที): ลูกยิงที่ยิงทันแต่ไปถึงเป้าหลังไฟดับไม่เกินเท่านี้ ยังนับว่าโดน<input type="number" min="0" max="1000" id="grace" required></label>
              <label class="field">พักเปลี่ยนแม็ก (มิลลิวินาที, 0 = ไม่พัก): ปืนที่แม็กจุไม่พอทั้งเกม จะได้พักกลางเกมตามจำนวนแม็กที่ต้องเปลี่ยน (ไม่เกิน 3 ครั้ง) ไฟเป้าหยุดและเวลาเกมหยุดรอ ไม่ใช้กับ IPSC<input type="number" min="0" max="15000" step="500" id="reload-break" required></label>
              <label class="toggle"><input type="checkbox" id="ready-check"> เช็กความพร้อมก่อนเริ่ม: หลังกดเริ่ม ไฟหัวหุ่นจะกะพริบเหลือง ผู้เล่นยิงหัวเมื่อแม็ก แก๊ส และแว่นพร้อม แล้วจึงนับถอยหลัง (ดวล: รอครบทั้งสองคน · ไม่ใช้กับ IPSC · หน้าเกมมีปุ่ม "เริ่มเลย" ไม่ต้องรอ)</label>
              ${DIFFICULTY.map((d, i) =>
                i === HARD
                  ? `<div><span class="mini-label" style="text-align:left">${d}: จำนวนเป้าต่อนาที (ไฟติดนานเท่าไรตั้งที่ "ยาก: ไฟสุ่ม" ด้านล่าง)</span>
                      <input type="number" min="${MIN_TARGETS_PER_MIN}" max="${MAX_TARGETS_PER_MIN}" id="tpm-${i}" required>
                      <p class="muted small" id="pace-${i}"></p></div>`
                  : `<div><span class="mini-label" style="text-align:left">${d}: จำนวนเป้าต่อนาที · ไฟแต่ละเป้าติดนานกี่มิลลิวินาที</span>
                      <div class="grid-2">
                        <input type="number" min="${MIN_TARGETS_PER_MIN}" max="${MAX_TARGETS_PER_MIN}" id="tpm-${i}" required>
                        <input type="number" min="300" max="20000" id="act-${i}" required>
                      </div>
                      <p class="muted small" id="pace-${i}"></p></div>`,
              ).join('')}
              <fieldset class="panel stack-sm hard-random">
                <b>ยาก: ไฟสุ่ม (เดาไม่ได้ว่าไฟจะติดตอนไหน ติดจุดไหน ติดนานแค่ไหน)</b>
                <p class="muted small">ระดับยากติดไฟแบบสุ่มเสมอ · ติดทีละ 1 หรือ 2 ดวงพร้อมกัน (ไม่เกิน 2) แต่ละดวงติดนานไม่เท่ากัน
                  และเวลาที่ไฟดวงถัดไปจะติดก็สุ่ม (ไฟดับอย่างน้อย 1 วินาทีเสมอ) · จำนวนเป้าต่อเกมยังเท่าเดิมตามเป้าต่อนาทีของระดับยาก อันดับจึงยังยุติธรรม</p>
                <div class="grid-2">
                  <label class="field small">ไฟติดดวงเดียว ต่ำสุด (วินาที)<input type="number" min="0.3" max="20" step="0.001" id="hr-min" required></label>
                  <label class="field small">ไฟติดดวงเดียว สูงสุด (วินาที)<input type="number" min="0.3" max="20" step="0.001" id="hr-max" required></label>
                  <label class="field small">ติด 2 ดวงพร้อมกัน: แต่ละดวงติดไม่ต่ำกว่า (วินาที)<input type="number" min="0.3" max="20" step="0.001" id="hr-pair" required></label>
                  <label class="field small">โอกาสที่ไฟจะติด 2 ดวงพร้อมกัน (%)<input type="number" min="0" max="100" step="1" id="hr-pct" required></label>
                </div>
                <p class="muted small" id="hr-preview"></p>
              </fieldset>
              <p class="muted small">จำนวนเป้าในเกมขึ้นกับระดับและเวลาเล่นเท่านั้น ยิงเร็วหรือช้าก็ได้จำนวนเป้าเท่ากัน (ดวล: คนละเท่านี้ · คนเดียว: รวมทั้ง 2 หุ่น)
                · ลูกค้าเห็นจำนวนเป้าก่อนจ่ายเงิน และรายการที่จ่ายแล้วจะเล่นตามกติกาตอนจ่าย
                · ระหว่างเป้าแต่ละลูกต้องมีช่วงไฟดับอย่างน้อย ${MIN_GAP_MS / 1000} วินาที ไฟจึงติดได้นานสุด 60000 ÷ เป้าต่อนาที − ${MIN_GAP_MS} มิลลิวินาที</p>
              <button class="btn primary" type="submit">บันทึกกติกา</button>
            </form>`;
    },
    wifiForm() {
      return `<form id="wifi-form" class="stack">
                <h3>WiFi ของสนาม</h3>
                <p class="muted small">WiFi ที่ลูกค้าและพนักงานต่อเพื่อเข้าเกม (ไม่มีอินเทอร์เน็ต) · ${CLOUD ? 'บันทึกแล้ว hub จะรีสตาร์ทเอง' : 'บันทึกแล้วต้องรีสตาร์ท hub'} ทุกเครื่องต้องต่อ WiFi ใหม่ และต้องพิมพ์ป้าย QR ใหม่</p>
                <label class="field">ชื่อ WiFi<input type="text" id="wifi-ssid" maxlength="31" required></label>
                <label class="field">รหัส WiFi (อย่างน้อย 8 ตัว · เว้นว่าง = ใช้รหัสเดิม)<input type="password" id="wifi-pass" minlength="8" maxlength="63" autocomplete="new-password" placeholder="ไม่เปลี่ยน"></label>
                <label class="field">ช่องสัญญาณ (1–13) ปกติใช้ 1, 6 หรือ 11 · ถ้าหุ่นหลุดบ่อย ให้เปลี่ยนตามที่หัวข้อ "สถานะหุ่น" แนะนำ<input type="number" min="1" max="13" id="wifi-ch" required></label>
                <button class="btn" type="submit">บันทึก WiFi</button>
              </form>`;
    },
    pinForm() {
      return `<form id="pin-change" class="stack">
                <h3>PIN ของแต่ละระดับ</h3>
                <p class="muted small">PIN ใช้เข้าหน้าผู้ดูแล แต่ละระดับทำได้ไม่เท่ากัน · เว้นว่าง = ไม่เปลี่ยน · ตัวเลข 4–8 หลัก ทั้งสามระดับต้องไม่ซ้ำกัน · เครื่องที่ใช้ PIN เดิมอยู่จะถูกออกจากระบบ ต้องใส่ PIN ใหม่</p>
                <div class="tw:grid tw:gap-2.5 tw:sm:grid-cols-3">
                  <label class="field small">เจ้าของ<input type="password" id="pin-director" inputmode="numeric" minlength="4" maxlength="8" autocomplete="new-password" placeholder="ไม่เปลี่ยน"></label>
                  <label class="field small">ผู้จัดการ<input type="password" id="pin-manager" inputmode="numeric" minlength="4" maxlength="8" autocomplete="new-password" placeholder="ไม่เปลี่ยน"></label>
                  <label class="field small">พนักงาน<input type="password" id="pin-staff" inputmode="numeric" minlength="4" maxlength="8" autocomplete="new-password" placeholder="ไม่เปลี่ยน"></label>
                </div>
                <button class="btn" type="submit">บันทึก PIN</button>
              </form>`;
    },
    zonesForm(canZones) {
      return `${Array.from({ length: LANES }, (_, l) => l + 1)
                .map(
                  (id) => `<div data-zone-node="${id}">
                    <div class="row"><b>หุ่น ${id}</b><span class="muted small" id="zone-sum-${id}"></span></div>
                    <fieldset class="tw:m-0 tw:min-w-0 tw:border-0 tw:p-0 tw:disabled:opacity-60" ${canZones ? '' : 'disabled'}><div class="chips" style="margin-top:6px">${ZONES.map(
                      (z, i) => `<button class="chip" type="button" data-zone-pick="${id}:${i}" aria-pressed="true">${i + 1} ${z}</button>`,
                    ).join('')}</div></fieldset>
                    ${canZones ? `<button class="btn primary small" type="button" data-zone-save="${id}" style="margin-top:8px">บันทึกหุ่น ${id}</button>` : ''}
                  </div>`,
                )
                .join('')}
              <p class="small" id="zone-duel-note" hidden>หมายเหตุ: หุ่นสองตัวเปิดจุดไม่เหมือนกัน โหมดดวลยังเล่นได้ แต่สองฝั่งยิงคนละจุด อาจไม่ยุติธรรม ควรเปิดให้เหมือนกัน</p>`;
    },

    tab: saved.get('adminTab', 'shop'),
    // [key, label, lowest level that sees it, Lucide icon]
    tabsFor(role) {
      return [
        ['shop', 'หน้าร้าน', ROLE.staff, 'store'],
        ['nodes', 'หุ่น/เซนเซอร์', ROLE.staff, 'crosshair'],
        ['shopset', 'ราคา', ROLE.director, 'tags'],
        ['system', 'ระบบ', ROLE.director, 'settings'],
      ].filter(([, , min]) => role >= min);
    },
    tabButtons(tabs, tab) {
      return tabs
            .map(
              ([k, label, , ico]) => `<button type="button" role="tab" data-tab="${k}" aria-selected="${k === tab}"
                class="tw:flex tw:min-h-11 tw:flex-1 tw:cursor-pointer tw:items-center tw:justify-center tw:gap-1.5 tw:rounded-xl tw:border tw:border-transparent tw:bg-transparent tw:px-2 tw:font-bold tw:whitespace-nowrap tw:text-muted tw:aria-selected:border-toxic tw:aria-selected:bg-toxic/15 tw:aria-selected:text-ink">${icon(
                  ico,
                )}<span>${label}</span>${
                k === 'shop'
                  ? '<span class="tw:hidden tw:min-w-5 tw:place-items-center tw:rounded-full tw:bg-blood tw:px-1.5 tw:text-xs tw:text-white" id="tab-badge-shop"></span>'
                  : ''
              }</button>`,
            )
            .join('');
    },
    showTab(key) {
      this.tab = key;
      saved.set('adminTab', key);
      $$('#admin-tabs [role="tab"]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === key)));
      $$('#admin-root .admin-sec').forEach((el) => (el.hidden = el.dataset.tab !== key));
    },

    mount(root) {
      if (CLOUD) return this.cloudMount(root);
      this.zonesEditing.clear();  // chips are freshly rendered
      if (!S.admin) {
        $('#pin-form', root)?.addEventListener('submit', (ev) => {
          ev.preventDefault();
          S.pin = $('#pin', root).value;
          send({ t: 'auth', pin: S.pin });
        });
        setTimeout(() => $('#pin', root)?.focus(), 50);
        return;
      }
      send({ t: 'get_settings' });
      $('#admin-tabs', root).addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-tab]');
        if (b) this.showTab(b.dataset.tab);
      });
      $('#admin-logout', root).addEventListener('click', () => {
        send({ t: 'logout' });
        S.pin = null;
      });

      $('#tune-node', root)?.addEventListener('click', (ev) => {
        const chip = ev.target.closest('.chip');
        if (!chip) return;
        S.tuneNode = Number(chip.dataset.node);
        $$('#tune-node .chip', root).forEach((c) => c.setAttribute('aria-pressed', String(c === chip)));
        this.fillForms();
        this.updateBars();
        this.updateCrosstalk();
      });
      $('#tune-live', root)?.addEventListener('change', (ev) => send({ t: 'tune', node: S.tuneNode, on: ev.target.checked }));
      $('#thr-form', root)?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        send({
          t: 'save_node',
          node: S.tuneNode,
          threshold: ZONES.map((_, i) => Number($(`#thr-${i}`).value)),
        });
      });
      $('#xt-start', root)?.addEventListener('click', () =>
        send({ t: 'crosstalk_start', node: S.tuneNode, shots: Number($('#xt-shots').value) }),
      );
      $('#xt-cancel', root)?.addEventListener('click', () => send({ t: 'crosstalk_cancel' }));
      $('#xt-report', root)?.addEventListener('click', (ev) => {
        if (ev.target.id === 'xt-apply') send({ t: 'apply_suggested', node: S.crosstalk.node });
      });

      $('#admin-root', root)?.addEventListener('click', (ev) => {
        const pick = ev.target.closest('[data-zone-pick]');
        if (pick) {
          pick.setAttribute('aria-pressed', String(pick.getAttribute('aria-pressed') !== 'true'));
          const node = Number(pick.dataset.zonePick.split(':')[0]);
          this.zonesEditing.add(node);
          this.updateZoneSummary(node);
        }
        const zoneSave = ev.target.closest('[data-zone-save]');
        if (zoneSave) {
          const node = Number(zoneSave.dataset.zoneSave);
          const mask = this.zoneDraft(node);
          if (!mask) return toast('ต้องเลือกจุดที่ให้ยิงอย่างน้อย 1 จุด');
          this.zonesEditing.delete(node);
          send({ t: 'save_zones', node, zones_enabled: mask });
        }
        const led = ev.target.closest('[data-led]');
        if (led) {
          const [node, zone] = led.dataset.led.split(':').map(Number);
          send({ t: 'led_test', node, zone });
        }
        if (ev.target.closest('[data-link-copy]')) {
          const text = Admin.linkReport();
          Promise.resolve(navigator.clipboard?.writeText(text))
            .then(() => toast('คัดลอกสรุปแล้ว วางในแชทลูกค้าได้เลย'))
            .catch(() => window.prompt('คัดลอกข้อความนี้', text));
        }
        const action = ev.target.closest('[data-node-action]');
        if (action) {
          const [cmd, node] = action.dataset.nodeAction.split(':');
          if (cmd !== 'reboot_node') return send({ t: cmd, node: Number(node) });
          Dialog.confirm(`รีสตาร์ทหุ่น ${node}?`, { text: 'หุ่นจะหลุดจากระบบราว 10 วินาที', ok: 'รีสตาร์ท' }).then(
            (yes) => yes && send({ t: cmd, node: Number(node) }),
          );
        }
      });
      $('#sim-tap', root)?.addEventListener('change', (ev) => (S.simTap = ev.target.checked));
      $('#sim-nodes', root)?.addEventListener('change', (ev) => send({ t: 'sim_nodes', on: ev.target.checked }));

      $('#game-form', root)?.addEventListener('input', showPacePreview);
      $('#game-form', root)?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        send({
          t: 'save_game',
          game: {
            zone_points: ZONES.map((_, i) => Number($(`#pts-${i}`).value)),
            wrong_penalty: Number($('#penalty').value),
            grace_ms: Number($('#grace').value),
            ready_check: $('#ready-check').checked,
            reload_break_ms: Number($('#reload-break').value),
            difficulty: DIFFICULTY.map((_, i) => ({
              // Hard: the longest a target stays lit, which the hub keeps equal to max_ms.
              active_ms: i === HARD ? readHardRandom().max_ms : Number($(`#act-${i}`).value),
              targets_per_min: Number($(`#tpm-${i}`).value),
            })),
            hard_random: readHardRandom(),
          },
        });
      });
      const priceForm = $('#price-form', root);
      priceForm?.addEventListener('input', () => (this.priceDirty = true));
      $('#price-durations', root)?.addEventListener('change', () => {
        // Keep each gun's price for the times that are still on the list.
        const old = this.priceDraft?.durations_s ?? [];
        const next = this.readPriceForm(); // prices still in the old columns, durations already new
        next.guns.forEach((g) => (g.prices = next.durations_s.map((d) => (old.indexOf(d) >= 0 ? g.prices[old.indexOf(d)] ?? 0 : 0))));
        this.priceDraft = next;
        this.renderGuns();
      });
      $('#gun-add', root)?.addEventListener('click', () => {
        this.priceDraft = this.readPriceForm();
        this.priceDraft.guns.push({ name: '', kind: 'long', note: '', ...gunDefaults('long'), prices: this.priceDraft.durations_s.map(() => 0) });
        this.priceDirty = true;
        this.renderGuns();
      });
      $('#gun-table', root)?.addEventListener('click', (ev) => {
        const del = ev.target.closest('.g-del');
        if (!del) return;
        this.priceDraft = this.readPriceForm();
        this.priceDraft.guns.splice(Number(del.dataset.i), 1);
        this.priceDirty = true;
        this.renderGuns();
      });
      $('#pay-image-box', root)?.addEventListener('click', (ev) => {
        const act = ev.target.closest('[data-pay-image]')?.dataset.payImage;
        if (act === 'delete') {
          Dialog.confirm('ลบรูปรับเงิน?', { text: 'ลูกค้าจะไม่เห็นรูปนี้ที่หน้าชำระเงิน', ok: 'ลบรูป', danger: true }).then(
            (yes) => yes && send({ t: 'pay_image_delete' }),
          );
        }
      });
      $('#pay-image-file', root)?.addEventListener('change', (ev) => {
        const file = ev.target.files?.[0];
        ev.target.value = '';
        if (file) this.uploadPayImage(file);
      });
      priceForm?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        send({ t: 'save_pricing', pricing: this.readPriceForm() });
        this.priceDirty = false;
      });
      $('#hw-form', root)?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        send({
          t: 'save_hardware',
          hardware: {
            lockout_ms: Number($('#hw-lock').value),
            arbiter_ms: Number($('#hw-arb').value),
            brightness: Number($('#hw-bri').value),
            color_order: $('#hw-order').value,
            led_khz: Number($('#hw-khz').value),
          },
        });
      });
      $('#cloud-form', root)?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        send({
          t: 'save_cloud',
          cloud: {
            enabled: $('#cloud-on', root).checked,
            ssid: $('#cloud-ssid', root).value.trim(),
            password: $('#cloud-pass', root).value,
            email: $('#cloud-email', root).value.trim(),
            secret: $('#cloud-secret', root).value,
          },
        });
        $('#cloud-pass', root).value = '';
        $('#cloud-secret', root).value = '';
      });
      this.updateCloud();
      $('#ota-check', root)?.addEventListener('click', () => send({ t: 'ota_check' }));
      $('#ota-install', root)?.addEventListener('click', () => {
        Dialog.confirm('ติดตั้งเวอร์ชันใหม่?', { text: 'หุ่นและ hub จะรีสตาร์ท เล่นเกมไม่ได้ราว 2–5 นาที ห้ามปิดเครื่อง', ok: 'ติดตั้ง' }).then(
          (yes) => yes && send({ t: 'ota_install' }),
        );
      });
      this.updateOta();

      $('#wifi-form', root)?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        send({
          t: 'save_wifi',
          wifi: { ssid: $('#wifi-ssid').value.trim(), password: $('#wifi-pass').value, channel: Number($('#wifi-ch').value) },
        });
      });
      $('#pin-change', root)?.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const pins = {};
        for (const k of ['director', 'manager', 'staff']) {
          const v = $(`#pin-${k}`).value.trim();
          if (!v) continue;
          if (!/^\d{4,8}$/.test(v)) return toast('PIN ต้องเป็นตัวเลข 4–8 หลัก', 'bad');
          pins[k] = v;
        }
        if (!Object.keys(pins).length) return toast('ยังไม่ได้ใส่ PIN ใหม่', 'bad');
        // This phone stays signed in; keep its saved PIN in step for a reconnect.
        if (send({ t: 'set_pins', pins }) && pins.director) S.pin = pins.director;
        $$('#pin-change input').forEach((i) => (i.value = ''));
      });
      $('#backup-btn', root)?.addEventListener('click', () => DataIO.backup());
      $('#restore-file', root)?.addEventListener('change', (ev) => {
        const f = ev.target.files?.[0];
        $('#restore-btn').disabled = !f;
        $('#restore-name').textContent = f ? f.name : 'ยังไม่ได้เลือกไฟล์';
      });
      $('#restore-btn', root)?.addEventListener('click', () => DataIO.restore($('#restore-file').files?.[0]));
      // Destructive: the admin types a word to confirm, not just a tap on OK.
      $$('[data-wipe]', root).forEach((b) =>
        b.addEventListener('click', async () => {
          const t = b.dataset.wipe;
          if (t === 'cloud_log') {
            if (await Dialog.confirm('ล้าง log คำสั่งบน cloud ทั้งหมด?', { ok: 'ล้าง', danger: true })) send({ t: 'cloud_wipe', what: 'log' });
            return;
          }
          const [word, what] = {
            factory_reset: ['รีเซ็ต', 'รีเซ็ตทั้งเครื่องเป็นค่าโรงงาน'],
            clear_history: ['ล้าง', 'ล้างประวัติเกมและยอดขายในบอร์ด'],
            cloud_games: ['ล้าง', 'ล้างประวัติเกม ยอดขาย และรายการของสมาชิกบน cloud'],
          }[t];
          if (!(await Dialog.typed(`${what}?`, word, 'กู้คืนได้จากไฟล์สำรองเท่านั้น'))) return;
          send(t === 'cloud_games' ? { t: 'cloud_wipe', what: 'games' } : { t });
        }),
      );
      $('#reboot-hub', root)?.addEventListener('click', () => {
        Dialog.confirm('รีสตาร์ท hub?', { text: 'มือถือทุกเครื่องจะหลุดชั่วคราว', ok: 'รีสตาร์ท', danger: true }).then(
          (yes) => yes && send({ t: 'reboot_hub' }),
        );
      });

      $('#orders-admin', root)?.addEventListener('click', (ev) => {
        const paid = ev.target.closest('[data-order-paid]');
        const cancel = ev.target.closest('[data-order-cancel]');
        const start = ev.target.closest('[data-order-start]');
        if (start) {
          // Staff start a paid game for the customer (their phone lost the page, or it is
          // simpler at the counter). The hub lets a signed-in admin start any paid order.
          const id = Number(start.dataset.orderStart);
          if (gameActive()) return toast('มีเกมกำลังเล่นอยู่ รอเกมจบก่อน', 'bad');
          Dialog.confirm(`เริ่มเกม #${id} ตอนนี้?`, { text: 'ผู้เล่นพร้อมที่หน้าหุ่นแล้ว', ok: 'เริ่มเกม' }).then((yes) => {
            if (!yes) return;
            Sound.unlock();
            Countdown.prime();
            S.startedHere = true;
            keepAwake(true);
            send({ t: 'start', order: id });
          });
        }
        if (paid) send({ t: 'order_paid', id: Number(paid.dataset.orderPaid), method: paid.dataset.method });
        if (cancel) {
          const o = S.orders.find((x) => x.id === Number(cancel.dataset.orderCancel));
          const id = Number(cancel.dataset.orderCancel);
          Dialog.confirm(`ยกเลิกรายการ #${id}?`, {
            text: o?.paid ? `จ่ายเงินแล้ว ${baht(o.total)}: ต้องคืนเงินลูกค้าเอง` : '',
            ok: 'ยกเลิกรายการ',
            danger: true,
          }).then((yes) => yes && send({ t: 'order_cancel', id }));
        }
      });
      const searchMembers = () => send({ t: 'member_search', q: $('#member-q', root).value.trim() });
      $('#members-card', root)?.addEventListener('toggle', (ev) => ev.target.open && searchMembers());
      searchMembers(); // the members card starts open: show the latest sign-ups
      $('#member-search', root)?.addEventListener('click', searchMembers);
      $('#member-q', root)?.addEventListener('keydown', (ev) => ev.key === 'Enter' && searchMembers());
      $('#member-list', root)?.addEventListener('click', async (ev) => {
        const btn = ev.target.closest('[data-member-act]');
        if (!btn) return;
        const id = Number(btn.dataset.id);
        const q = $('#member-q', root).value.trim();
        if (btn.dataset.memberAct === 'pin') {
          const pin = await Dialog.prompt(`ตั้ง PIN ใหม่ให้ ${btn.dataset.name}`, {
            text: 'ตัวเลข 4 หลัก · ตรวจ 4 หลักท้ายเบอร์ของลูกค้าก่อน',
            input: 'password',
            attrs: { inputmode: 'numeric', maxlength: '4' },
            ok: 'ตั้ง PIN',
            check: (v) => (/^\d{4}$/.test(v) ? '' : 'PIN ต้องเป็นตัวเลข 4 หลัก'),
          });
          if (pin) send({ t: 'member_reset_pin', id, pin, q });
        } else if (
          await Dialog.confirm(`ลบสมาชิก ${btn.dataset.name}?`, { text: 'เกมเดิมยังอยู่ แต่ไม่ผูกกับบัญชี', ok: 'ลบสมาชิก', danger: true })
        ) {
          send({ t: 'member_delete_admin', id, q });
        }
      });
      this.renderOrders();
      this.renderStatus();
      this.fillForms();
      this.updateNodes();
      this.updateBars();
      this.updateCrosstalk();
      this.updateStorage();
    },

    updateStorage() {
      const box = $('#storage-status');
      const sdBox = $('#sd-status');
      if (!box) return;
      const st = S.storage;
      if (!st) {
        box.innerHTML = '<span class="muted small">กำลังอ่านสถานะ…</span>';
        sdBox.innerHTML = '';
        return;
      }
      const f = st.flash;
      const pct = f.total ? Math.round((f.used / f.total) * 100) : 0;
      box.innerHTML = `
        <div class="node-row">
          <div class="node-head"><b>หน่วยความจำในบอร์ด</b><span class="tag ${f.total ? (pct > 85 ? 'warn' : 'ok') : 'bad'}">${f.total ? `ใช้ ${pct}%` : 'ใช้งานไม่ได้'}</span></div>
          <div class="meter" role="img" aria-label="ใช้ไป ${pct}%"><i style="width:${pct}%"></i></div>
          <span class="muted small num">${fmtBytes(f.used)} / ${fmtBytes(f.total)} · ประวัติ ${f.games} จาก ${f.max_games} เกมล่าสุด</span>
        </div>`;
      const sd = st.sd;
      if (!sd.mounted) {
        sdBox.innerHTML = `<div class="node-row">
          <div class="node-head"><b>SD card</b><span class="tag bad">ไม่พร้อม</span></div>
          <span class="muted small">${esc(sd.error || 'ไม่พบการ์ด')} · เกมยังเล่นและบันทึกในบอร์ดได้ตามปกติ ใส่การ์ด (FAT32) แล้วระบบจะเริ่มใช้เองภายใน 5 วินาที</span>
          ${sd.last_id ? `<span class="muted small">บันทึกล่าสุดบนการ์ดถึงเกม #${sd.last_id}</span>` : ''}
        </div>`;
        return;
      }
      const sdPct = sd.total_bytes ? Math.round(((sd.total_bytes - sd.free_bytes) / sd.total_bytes) * 100) : 0;
      sdBox.innerHTML = `<div class="node-row">
        <div class="node-head"><b>SD card</b><span class="tag ok">พร้อมใช้</span>${sd.error ? `<span class="tag warn">${esc(sd.error)}</span>` : ''}</div>
        <div class="meter" role="img" aria-label="ใช้ไป ${sdPct}%"><i style="width:${sdPct}%"></i></div>
        <span class="muted small num">คลัง ${fmtBytes(sd.file_bytes)} · ว่าง ${fmtBytes(sd.free_bytes)} จาก ${fmtBytes(sd.total_bytes)}</span>
        <span class="muted small">บันทึกถึงเกม #${sd.last_id || '-'} · รอบนี้บันทึกไป ${sd.written} เกม</span>
      </div>`;
    },

    // Public site: sign in with the Firebase admin account. The developer sees every
    // setting the owner does; what the shop sells (prices, rules) is read only.
    devTab: saved.get('devTab', 'dev'),
    showDevTab(key) {
      this.devTab = key;
      saved.set('devTab', key);
      $$('#dev-tabs [role="tab"]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === key)));
      $$('#cloud-admin .admin-sec').forEach((el) => (el.hidden = el.dataset.tab !== key));
    },
    cloudHtml() {
      if (!S.admin) {
        const email = saved.get('cloudAdmin', null)?.email || window.TR_CLOUD?.adminEmail || '';
        return `
          <h1>ผู้ดูแลระบบ</h1>
          <form class="card stack" id="cloud-login">
            <label class="field">อีเมลผู้ดูแล
              <input type="email" id="ca-email" autocomplete="username" maxlength="96" required value="${esc(email)}">
            </label>
            <label class="field">รหัสผ่าน
              <input type="password" id="ca-pass" autocomplete="current-password" maxlength="128" required>
            </label>
            <button class="btn primary block" type="submit" id="ca-submit">เข้าสู่ระบบ</button>
            <p class="muted small">ใช้บัญชีผู้ดูแลใน Firebase (ไม่ใช่ PIN ของ hub)</p>
          </form>
          <div class="links"><a class="btn ghost" href="#home">หน้าแรก</a></div>`;
      }
      return `
        <h1>ผู้ดูแลระบบ</h1>
        <div class="stack" id="cloud-admin">
          <div class="admin-status" id="admin-status"></div>
          <div class="admin-links">
            <a class="btn" href="#report">${icon('history')} รายงานยอดขาย</a>
            <a class="btn" href="#screen">${icon('trophy')} จอกลางสนาม</a>
            <a class="btn" href="#history">${icon('clock')} ประวัติทุกเกม</a>
          </div>
          <div id="dev-offline"></div>
          <p class="small muted dev-sync" id="dev-sync">กำลังอ่านค่าจาก hub…</p>
          <div class="tw:sticky tw:top-[calc(54px+env(safe-area-inset-top,0px))] tw:z-[6] tw:flex tw:gap-1.5 tw:rounded-2xl tw:border tw:border-line tw:bg-bg/90 tw:p-1.5 tw:backdrop-blur" role="tablist" id="dev-tabs">${this.tabButtons(DEV_TABS, this.devTab)}</div>
          ${this.devHtml()}
          <button class="btn ghost block" type="button" id="ca-out">ออกจากระบบ</button>
        </div>`;
    },

    // Remote check, update and test for developers (commands go through /admin/q).
    devHtml() {
      return `
          <details class="card admin-sec" data-tab="dev" open>
            <summary>ทดสอบเล่นแบบสนามจริง (จำลอง)</summary>
            <div class="stack">
              <p class="muted small">เปิดหน้าเว็บแบบที่ลูกค้าเห็นที่สนาม เล่นได้ทุกโหมด (เดี่ยว ดวล IPSC ทดลองเล่น) ตั้งแต่เลือกเกม จ่ายเงิน สมัครสมาชิก จนดูผลและอันดับ ใช้ราคา ค่าเกม จุดที่ให้ยิง และประวัติเกมของร้านจริง แต่หุ่นเป็นแบบจำลอง: แตะโซนบนหุ่นในหน้าเกมเพื่อยิง หรือเปิดบอทยิง ทุกอย่างอยู่ในแท็บนี้เท่านั้น ไม่ส่งอะไรไปที่ hub หรือฐานข้อมูล</p>
              <p class="muted small">PIN ในโหมดทดสอบ: พนักงาน 1111 · ผู้จัดการ 1212 · เจ้าของ 1922 (ไม่ใช่ PIN ของร้าน)</p>
              <a class="btn primary small" href="?demo=shop" target="_blank" rel="noopener">${icon('crosshair')} เปิดโหมดทดสอบ</a>
            </div>
          </details>
          <details class="card admin-sec" data-tab="dev" open>
            <summary>สถานะระบบ (ระยะไกล)</summary>
            <div class="stack">
              <div id="dev-sys" class="stack-sm"><span class="muted small">กำลังโหลด…</span></div>
              <button class="btn small" type="button" data-dev="status">ขอสถานะล่าสุดจาก hub</button>
              <p class="muted small">hub ส่งสถานะทุก 1 นาที หลังสั่งคำสั่งใดก็ตาม จะรับคำสั่งและส่งสถานะทุกไม่กี่วินาทีเป็นเวลา 10 นาที คำสั่งแรกอาจรอได้ถึง 30 วินาที</p>
            </div>
          </details>
          <details class="card admin-sec" data-tab="nodes" open>
            <summary>สุขภาพเซนเซอร์</summary>
            <div class="stack">
              <p class="muted small">ระบบเดาจากการยิงจริง กดที่โซนเพื่อดูหลักฐานและวิธีแก้ แก้ค่าได้เฉพาะตอนไม่มีเกม</p>
              <div id="dev-health" class="stack"><span class="muted small">กำลังโหลด…</span></div>
              <div id="dev-zone" class="stack-sm"></div>
            </div>
          </details>
          <details class="card admin-sec" data-tab="nodes" id="dev-test">
            <summary>ทดสอบเซนเซอร์กับคนที่สนาม</summary>
            <div class="stack">
              <p class="muted small">โทรหาคนที่สนามแล้วให้เคาะหรือยิงทีละโซน สัญญาณขึ้นช้าราว 5–10 วินาที ระหว่างทดสอบ hub จะไม่ให้เริ่มเกม (crosstalk) และปิดเองใน 10 นาที</p>
              <div class="chips" id="dev-tune-node">${[1, 2].map((id) => `<button class="chip" type="button" data-node="${id}" aria-pressed="${S.tuneNode === id}">หุ่น ${id}</button>`).join('')}</div>
              <div class="row">
                <button class="btn small" type="button" data-dev="tune_on">เปิดโหมดจูน</button>
                <button class="btn small ghost" type="button" data-dev="tune_off">ปิดโหมดจูน</button>
                <button class="btn small" type="button" data-dev="xt_start">ทดสอบ crosstalk (โซนละ 5 นัด)</button>
                <button class="btn small ghost" type="button" data-dev="xt_cancel">ยกเลิก crosstalk</button>
              </div>
              <div id="dev-shots" class="stack-sm"></div>
              <p id="xt-status" class="small"></p>
              <div id="xt-report" class="stack-sm"></div>
            </div>
          </details>
          <details class="card admin-sec" data-tab="dev" open>
            <summary>ประวัติปัญหา</summary>
            <div class="stack">
              <div class="row">
                <select id="dev-inc-node" aria-label="กรองตามหุ่น"><option value="0">ทั้งหมด</option><option value="1">หุ่น 1</option><option value="2">หุ่น 2</option></select>
                <button class="btn small" type="button" data-dev="inc_copy">คัดลอกสรุป</button>
              </div>
              <div id="dev-incidents" class="stack-sm"><span class="muted small">กำลังโหลด…</span></div>
            </div>
          </details>
          <details class="card admin-sec" data-tab="nodes">
            <summary>ค่าฮาร์ดแวร์ (มีผลกับหุ่นทุกตัว)</summary>
            <form class="stack" id="dev-hw">
              <label class="stack-sm small">ช่วงพักหลังนับ 1 นัด (lockout, ms) <input name="lockout_ms" type="number" min="20" max="1000" required></label>
              <label class="stack-sm small">ช่วงเวลาตัดสินว่าโดนโซนไหน (ms) <input name="arbiter_ms" type="number" min="2" max="30" required></label>
              <label class="stack-sm small">ความสว่างไฟ <input name="brightness" type="number" min="10" max="255" required></label>
              <label class="stack-sm small">ลำดับสีไฟ <select name="color_order">${['RGB', 'RBG', 'GRB', 'GBR', 'BRG', 'BGR'].map((o) => `<option>${o}</option>`).join('')}</select></label>
              <label class="stack-sm small">ความเร็วสัญญาณไฟ <select name="led_khz"><option value="800">800 kHz</option><option value="400">400 kHz</option></select></label>
              <button class="btn small" type="submit" disabled>บันทึกและส่งไปที่หุ่น</button>
            </form>
          </details>
          <details class="card admin-sec" data-tab="system" open>
            <summary>อัปเดตซอฟต์แวร์ทั้งระบบ</summary>
            <div class="stack">
              <p class="muted small">merge เข้า main แล้ว CI จะ build hub, หน้าเว็บ และหุ่น ขึ้น Firebase Hosting ภายในราว 5 นาที กดตรวจแล้วติดตั้งจากที่นี่ได้ hub จะอัปเดตหุ่นทีละตัว แล้วอัปเดตตัวเองและรีสตาร์ท (2–5 นาที) ติดตั้งได้เฉพาะตอนไม่มีเกม ถ้า hub ใหม่ล่มภายใน 1 นาที จะกลับไปใช้เวอร์ชันเดิมเอง</p>
              <div id="ota-status" class="stack-sm"></div>
              <div class="row">
                <button class="btn small" type="button" id="ota-check">ตรวจเวอร์ชันตอนนี้</button>
                <button class="btn primary small" type="button" id="ota-install" disabled>ติดตั้งเวอร์ชันใหม่</button>
              </div>
            </div>
          </details>
          <details class="card admin-sec" data-tab="nodes">
            <summary>หุ่นและการทดสอบ</summary>
            <div class="stack">
              <div id="nodes-detail" class="stack"></div>
              <label class="toggle"><input type="checkbox" id="sim-nodes"> โหมดทดสอบ: จำลองหุ่นที่ไม่ออนไลน์</label>
              <div class="row">
                <button class="btn small" type="button" data-dev="test_start">เริ่มเกมทดสอบ (IPSC ไม่บันทึก ไม่คิดเงิน ไม่ลงอันดับ)</button>
                <button class="btn small" type="button" data-dev="stop">หยุดเกม</button>
                <a class="btn small ghost" href="#play">ดูเกมสด</a>
              </div>
              <p class="muted small">สั่งจากระยะไกลมีคนอยู่ที่สนามหรือไม่ก็ได้ แต่ควรแจ้งพนักงานก่อนเริ่มเกมทดสอบหรือรีสตาร์ท</p>
            </div>
          </details>
          <details class="card admin-sec" data-tab="dev" open>
            <summary>ปัญหาล่าสุดที่สนาม</summary>
            <p class="muted small">error ที่ hub ตอบกลับมือถือในร้าน (ลูกค้าและพนักงาน) · 12 รายการล่าสุดนับตั้งแต่ hub เปิดเครื่อง</p>
            <div id="dev-problems" class="stack-sm"><span class="muted small">กำลังโหลด…</span></div>
          </details>
          <details class="card admin-sec" data-tab="dev" open>
            <summary>คำสั่งล่าสุด</summary>
            <p class="muted small">คำสั่งที่สั่งจากหน้านี้ กดแต่ละรายการเพื่อดูรายละเอียด</p>
            <div id="dev-log" class="stack-sm"><span class="muted small">กำลังโหลด…</span></div>
            <button class="btn small ghost" type="button" data-wipe="log">ล้าง log คำสั่ง</button>
          </details>
          <details class="card admin-sec" data-tab="nodes" open>
            <summary>ค่าความไวเซนเซอร์ (threshold)</summary>
            <div class="stack">
              <p class="muted small">เลขน้อย = ไวขึ้น · เลขมาก = ไวน้อยลง · แก้ได้เฉพาะตอนไม่มีเกม</p>
              ${[1, 2]
                .map(
                  (id) => `<form class="stack-sm" data-dev-thr="${id}">
                <b>หุ่น ${id}</b>
                <div class="grid-5">${ZONES.map((z, i) => `<label><span class="mini-label">${z}</span><input type="number" min="10" max="4095" id="dthr-${id}-${i}" required></label>`).join('')}</div>
                <button class="btn small" type="submit">บันทึกหุ่น ${id}</button>
              </form>`,
                )
                .join('')}
            </div>
          </details>
          <details class="card admin-sec" data-tab="nodes" open>
            <summary>จุดที่ให้ยิงของแต่ละหุ่น</summary>
            <div class="stack">${this.zonesForm(true)}</div>
          </details>
          <details class="card admin-sec" data-tab="nodes">
            <summary>ทดสอบไฟ</summary>
            <div class="stack">
              <p class="muted small">กดชื่อจุดให้ไฟจุดนั้นติดสีเขียวครู่หนึ่ง ต้องมีคนที่สนามช่วยดู</p>
              ${[1, 2]
                .map((id) => `<div><b>หุ่น ${id}</b><div class="chips" style="margin-top:6px">${ZONES.map((z, i) => `<button class="chip" type="button" data-led="${id}:${i}">${i + 1} ${z}</button>`).join('')}</div></div>`)
                .join('')}
            </div>
          </details>
          <details class="card admin-sec" data-tab="shopset" open>
            <summary>สมาชิก<span id="dev-member-total"></span></summary>
            <div class="stack">
              <form class="row" id="dev-member-form"><input type="search" id="member-q" maxlength="48" placeholder="ค้นหาชื่อ หรือรหัส เช่น M00012" autocomplete="off">
                <button class="btn small" type="submit">ค้นหา</button></form>
              <span class="muted small" id="dev-member-note"></span>
              <div id="member-list" class="stack"><span class="muted small">กำลังโหลด…</span></div>
              <p class="dev-lock small">${icon('lock')} ดูอย่างเดียว · ตั้ง PIN ใหม่หรือลบสมาชิก ทำได้ที่หน้าผู้ดูแลของร้าน</p>
            </div>
          </details>
          <details class="card admin-sec" data-tab="shopset" open>
            <summary>ราคา ปืน และการรับเงิน</summary>
            <div class="stack"><p class="dev-lock small">${icon('lock')} ดูอย่างเดียว · แก้ได้ที่หน้าผู้ดูแลของร้านเท่านั้น</p><fieldset class="dev-ro" disabled>${this.priceForm()}</fieldset></div>
          </details>
          <details class="card admin-sec" data-tab="shopset" open>
            <summary>กติกาเกม</summary>
            <div class="stack"><p class="dev-lock small">${icon('lock')} ดูอย่างเดียว · แก้ได้ที่หน้าผู้ดูแลของร้านเท่านั้น</p><fieldset class="dev-ro" disabled>${this.rulesForm()}</fieldset></div>
          </details>
          <details class="card admin-sec" data-tab="system">
            <summary>WiFi สนาม</summary>
            ${this.wifiForm()}
            <p class="muted small">ระหว่าง hub ต่อเน็ต ช่องสัญญาณจะตาม router ของร้านเสมอ ค่าช่องที่ตั้งไว้ใช้เมื่อปิดอินเทอร์เน็ต</p>
          </details>
          <details class="card admin-sec" data-tab="system">
            <summary>PIN</summary>
            ${this.pinForm()}
          </details>
          <details class="card admin-sec" data-tab="system">
            <summary>อินเทอร์เน็ตของ hub (WiFi ร้าน)</summary>
            <div class="stack">
              <div id="cloud-status" class="stack-sm"></div>
              <form id="cloud-form" class="stack">
                <p class="muted small">hub จะรีสตาร์ทแล้วลองค่าใหม่ ถ้าออนไลน์ไม่ได้ใน 5 นาที จะกลับไปใช้ค่าเดิมเอง · ช่องรหัสที่เว้นว่าง = ใช้รหัสเดิม</p>
                <label class="field">ชื่อ WiFi ร้าน (2.4 GHz เท่านั้น)<input type="text" id="cloud-ssid" maxlength="32" autocomplete="off" required></label>
                <label class="field">รหัส WiFi ร้าน<input type="password" id="cloud-pass" minlength="8" maxlength="63" autocomplete="new-password"></label>
                <label class="field">อีเมลบัญชี hub<input type="email" id="cloud-email" maxlength="96" autocomplete="off" required></label>
                <label class="field">รหัสผ่านบัญชี hub<input type="password" id="cloud-secret" minlength="6" maxlength="96" autocomplete="new-password"></label>
                <button class="btn" type="submit">บันทึกและลองต่อ</button>
              </form>
            </div>
          </details>
          <details class="card admin-sec" data-tab="system">
            <summary>พื้นที่เก็บข้อมูลและ SD card</summary>
            <div class="stack"><div id="storage-status" class="stack"></div><div id="sd-status" class="stack"></div></div>
          </details>
          <button class="btn ghost block admin-sec" data-tab="system" type="button" data-dev="reboot_hub">รีสตาร์ท hub</button>
          <details class="card admin-sec" data-tab="system">
            <summary>ล้างข้อมูลบน cloud</summary>
            <div class="stack">
              <p class="muted small">ลบประวัติเกม ยอดขาย และรายการเกมของสมาชิกบนเว็บ (หน้าดูสด อันดับ ประวัติจากบ้าน) ข้อมูลใน hub และ SD card ไม่ถูกลบ เกมใหม่จะขึ้นเว็บต่อตามปกติ</p>
              <button class="btn danger small" type="button" data-wipe="cloud">ล้างประวัติเกมบน cloud</button>
            </div>
          </details>
          <details class="card admin-sec" data-tab="system">
            <summary>ล้างข้อมูลใน hub</summary>
            <div class="stack">
              <p class="muted small">ส่งเป็นคำสั่งให้ hub ทำได้เฉพาะตอนไม่มีเกม SD card ไม่ถูกลบ และเลขเกมนับต่อ</p>
              <button class="btn danger small" type="button" data-dev="hub_clear">ล้างประวัติเกมและยอดขายใน hub</button>
              <button class="btn danger small" type="button" data-dev="hub_reset">รีเซ็ต hub เป็นค่าเริ่มต้น</button>
              <p class="muted small">รีเซ็ตจากเว็บ: ลบประวัติ สมาชิก ราคา ค่าจูน และ PIN กลับเป็นค่าเริ่มต้น (เจ้าของ 1922) แต่<b>คง WiFi สนามและการต่อเน็ตไว้</b> hub จึงกลับมาออนไลน์เองหลังรีสตาร์ท (รีเซ็ตทั้งหมดจริงต้องทำที่หน้าผู้ดูแลบน WiFi สนาม)</p>
            </div>
          </details>`;
    },

    // Wipes cloud data with admin-only deletes (rules: "admin && !newData.exists()").
    async wipeCloud(kind) {
      const paths = kind === 'cloud' ? ['games', 'sales', 'members', 'live/result'] : ['admin/log'];
      for (const path of paths) await CloudAuth.db(path, { method: 'DELETE' });
      if (kind === 'cloud') S.history = null;
    },
    cloudMount(root) {
      if (S.admin) {
        $('#ca-out', root).addEventListener('click', () => CloudAuth.signOut());
        this.renderStatus();
        this.devMount(root);
        return;
      }
      $('#cloud-login', root).addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const btn = $('#ca-submit', root);
        btn.disabled = true;
        try {
          await CloudAuth.signIn($('#ca-email', root).value.trim(), $('#ca-pass', root).value);
          toast('เข้าสู่ระบบแล้ว', 'ok');
          if (route() === 'admin') render();
        } catch (err) {
          toast(CloudAuth.message(err), 'bad');
          btn.disabled = false;
        }
      });
      setTimeout(() => $(saved.get('cloudAdmin', null)?.email ? '#ca-pass' : '#ca-email', root)?.focus(), 50);
    },

    devMount(root) {
      const cmd = async (t, args, label) => {
        try {
          const sent = await CloudAuth.command(t, args);
          if (sent?.name) this.devSent.set(sent.name, label ?? t);
          toast(`${label ?? t}: ส่งแล้ว รอ hub รับคำสั่ง`, 'ok');
          this.devPending = (this.devPending ?? 0) + 1;
          this.devRefresh();
          return true;
        } catch (err) {
          toast(`ส่งคำสั่งไม่ได้ (${err.message})`, 'bad');
          return false;
        }
      };
      // A settings change is built from the last status, so a second one has to wait until
      // the hub has reported the first: otherwise it would put the old values back.
      const change = async (t, args, label) => {
        const refuse = (why) => {
          toast(why, 'bad');
          return false;
        };
        if (this.devLock) return refuse('รอ hub ยืนยันค่าที่เพิ่งส่งก่อน');
        // It would wait in the queue (passwords too) and be dropped as too old anyway.
        if (this.devAge() > DEV_STALE_S) return refuse('hub ออฟไลน์อยู่ ส่งค่าไม่ได้');
        this.devLock = { at: this.devStatus?.at ?? 0 };
        const ok = await cmd(t, args, label);
        if (!ok) this.devLock = null;
        this.drawDevZone();
        return ok;
      };
      this.devSent = new Map(); // commands sent from this page, until their result is shown
      this.devFilled = '';
      this.zonesEditing.clear();
      this.priceDirty = false;
      this.mountDevSettings(root, change, cmd);
      this.showDevTab(DEV_TABS.some(([k]) => k === this.devTab) ? this.devTab : 'dev');
      this.devLock = null;
      this.devDraft = null;
      this.devHwDirty = false;
      this.incidentsAt = 0;
      // On the freshly rendered page, not on #view (which outlives every render).
      $('#cloud-admin', root).addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-dev], [data-node-action]');
        if (!b) return;
        const [act, arg] = (b.dataset.dev ?? b.dataset.nodeAction).split(':');
        const node = Number(arg);
        const zone = this.devZone;
        const live = S.nodesDetail.find((n) => n.id === zone?.node);
        if (act === 'zone') {
          const [n, z] = arg.split('-').map(Number);
          this.devZone = zone?.node === n && zone.zone === z ? null : { node: n, zone: z };
          this.devDraft = null;
          this.drawDevHealth();
          this.drawDevZone(true);
        } else if (act === 'thr_save' && live) {
          const v = Number($('#dev-thr', root).value);
          if (!Number.isInteger(v) || v < 10 || v > 4095) return toast('threshold ต้องเป็น 10–4095', 'bad');
          const threshold = five(live.threshold);
          threshold[zone.zone] = v;
          if (confirm(`เปลี่ยน threshold หุ่น ${zone.node} โซน${ZONES[zone.zone]} เป็น ${v}?`)) {
            this.devDraft = null;
            change('save_node', { node: zone.node, threshold }, 'บันทึก threshold');
          }
        } else if (act === 'zone_toggle' && live) {
          const mask = num(live.zones_enabled) ^ (1 << zone.zone);
          if (!mask) return toast('ต้องเปิดใช้อย่างน้อย 1 โซน', 'bad');
          const on = Boolean(mask & (1 << zone.zone));
          if (confirm(`${on ? 'เปิด' : 'ปิด'}โซน${ZONES[zone.zone]} ของหุ่น ${zone.node}?`)) {
            change('save_zones', { node: zone.node, zones_enabled: mask }, on ? 'เปิดโซน' : 'ปิดโซน');
          }
        } else if (act === 'undo') {
          const prev = this.devLog?.[arg]?.prev;
          if (!prev || !confirm('ย้อนกลับไปใช้ค่าก่อนคำสั่งนี้?')) return;
          if (prev.hardware) {
            this.devHwDirty = false;
            change('save_hardware', { hardware: prev.hardware }, 'ย้อนค่าฮาร์ดแวร์');
          } else {
            change('save_node', { node: num(prev.node), threshold: five(prev.threshold), zones_enabled: num(prev.zones_enabled) }, 'ย้อนค่าเซนเซอร์');
          }
        } else if (act === 'tune_on' || act === 'tune_off') {
          cmd('tune', { node: S.tuneNode, on: act === 'tune_on' }, act === 'tune_on' ? 'เปิดโหมดจูน' : 'ปิดโหมดจูน');
        } else if (act === 'xt_start') cmd('crosstalk_start', { node: S.tuneNode, shots: 5 }, 'ทดสอบ crosstalk');
        else if (act === 'xt_cancel') cmd('crosstalk_cancel', {}, 'ยกเลิก crosstalk');
        else if (act === 'inc_copy') {
          Promise.resolve(navigator.clipboard?.writeText(this.incidentReport()))
            .then(() => toast('คัดลอกแล้ว', 'ok'))
            .catch(() => toast('คัดลอกไม่ได้', 'bad'));
        } else if (act === 'status') cmd('status', {}, 'ขอสถานะ');
        else if (act === 'stop') cmd('stop', {}, 'หยุดเกม');
        else if (act === 'test_start') cmd('start', { mode: 3, test: true }, 'เกมทดสอบ');
        else if (act === 'reboot_hub') confirm('รีสตาร์ท hub? เกมที่เล่นอยู่จะหยุด') && cmd('reboot_hub', {}, 'รีสตาร์ท hub');
        else if (act === 'reboot_node') confirm(`รีสตาร์ทหุ่น ${node}?`) && cmd('reboot_node', { node }, `รีสตาร์ทหุ่น ${node}`);
        else if (act === 'identify' || act === 'calibrate') cmd(act, { node }, `${act} หุ่น ${node}`);
        else if (act === 'hub_clear' || act === 'hub_reset') {
          const reset = act === 'hub_reset';
          const word = reset ? 'รีเซ็ต' : 'ล้าง';
          const typed = prompt(
            `${reset ? 'รีเซ็ต hub เป็นค่าเริ่มต้น (คง WiFi และการต่อเน็ตไว้)' : 'ล้างประวัติเกมและยอดขายใน hub'}\nย้อนกลับไม่ได้ (ยกเว้นกู้จากไฟล์สำรอง)\nพิมพ์คำว่า "${word}" เพื่อยืนยัน`,
          );
          if (typed == null) return;
          if (typed.trim() !== word) return toast('ยกเลิก: พิมพ์คำยืนยันไม่ตรง', 'bad');
          cmd(reset ? 'factory_reset' : 'clear_history', {}, reset ? 'รีเซ็ต hub' : 'ล้างประวัติ hub');
        }
      });
      $('#dev-tune-node', root).addEventListener('click', (ev) => {
        const chip = ev.target.closest('.chip');
        if (!chip) return;
        S.tuneNode = Number(chip.dataset.node);
        $$('#dev-tune-node .chip', root).forEach((c) => c.setAttribute('aria-pressed', String(c === chip)));
        this.drawDevShots();
        this.updateCrosstalk();
      });
      $('#xt-report', root).addEventListener('click', (ev) => {
        if (ev.target.id === 'xt-apply' && confirm(`ใช้ threshold ที่แนะนำกับหุ่น ${S.crosstalk.node}?`)) {
          change('apply_suggested', { node: S.crosstalk.node }, 'ใช้ค่าที่แนะนำ');
        }
      });
      $('#dev-zone', root).addEventListener('input', (ev) => {
        if (ev.target.id === 'dev-thr') this.devDraft = ev.target.value;
      });
      $('#dev-inc-node', root).addEventListener('change', () => this.drawIncidents());
      $('#dev-hw', root).addEventListener('input', () => (this.devHwDirty = true));
      $('#dev-hw', root).addEventListener('submit', (ev) => {
        ev.preventDefault();
        const f = new FormData(ev.target);
        const hardware = { ...this.devStatus?.hardware, color_order: f.get('color_order') };
        for (const k of ['lockout_ms', 'arbiter_ms', 'brightness', 'led_khz']) hardware[k] = Number(f.get(k));
        if (!confirm('ส่งค่าฮาร์ดแวร์ใหม่ไปที่หุ่นทุกตัว?')) return;
        this.devHwDirty = false;
        change('save_hardware', { hardware }, 'บันทึกค่าฮาร์ดแวร์');
      });
      $('#sim-nodes', root).addEventListener('change', (ev) => cmd('sim_nodes', { on: ev.target.checked }, 'โหมดทดสอบ'));
      $$('[data-wipe]', root).forEach((b) =>
        b.addEventListener('click', async () => {
          const cloud = b.dataset.wipe === 'cloud';
          if (cloud) {
            const typed = prompt('ล้างประวัติเกม ยอดขาย และรายการของสมาชิกบน cloud ย้อนกลับไม่ได้\nพิมพ์คำว่า "ล้าง" เพื่อยืนยัน');
            if (typed == null) return;
            if (typed.trim() !== 'ล้าง') return toast('ยกเลิก: พิมพ์คำยืนยันไม่ตรง', 'bad');
          } else if (!confirm('ล้าง log คำสั่งทั้งหมด?')) {
            return;
          }
          b.disabled = true;
          try {
            await this.wipeCloud(b.dataset.wipe);
            if (cloud) this.renderStatus();
            toast(cloud ? 'ล้างประวัติบน cloud แล้ว' : 'ล้าง log แล้ว', 'ok');
            this.devRefresh();
          } catch (err) {
            toast(`ล้างไม่สำเร็จ (${err.message}) ตรวจว่า publish rules ล่าสุดแล้ว`, 'bad');
          } finally {
            b.disabled = false;
          }
        }),
      );
      $('#ota-check', root).addEventListener('click', () => cmd('ota_check', {}, 'ตรวจเวอร์ชัน'));
      $('#ota-install', root).addEventListener('click', () => {
        if (confirm('ติดตั้งเวอร์ชันใหม่จากระยะไกล? หุ่นและ hub จะรีสตาร์ท เล่นเกมไม่ได้ราว 2–5 นาที')) cmd('ota_install', {}, 'ติดตั้งอัปเดต');
      });
      clearInterval(this.devTimer);
      this.devTimer = setInterval(() => {
        if (route() !== 'admin' || !S.admin || !$('#dev-sys')) return clearInterval(this.devTimer);
        if (document.visibilityState === 'visible') this.devRefresh();
      }, 5000);
      this.devRefresh();
    },
    // Seconds since the hub's last status (its settings are as old as that).
    devAge() {
      return this.devStatus?.at ? Math.max(0, Math.round((Date.now() - this.devStatus.at) / 1000)) : Infinity;
    },
    // The settings forms: a form being edited is left alone until it has been sent.
    mountDevSettings(root, change, cmd) {
      $('#dev-tabs', root).addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-tab]');
        if (b) this.showDevTab(b.dataset.tab);
      });
      const onSubmit = (form, build) => {
        form.addEventListener('input', () => (form.dataset.dirty = '1'));
        form.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const req = build();
          if (!req || !confirm(req.ask)) return;
          if (!(await change(req.t, req.args, req.label))) return;
          delete form.dataset.dirty;
          $$('input[type="password"]', form).forEach((i) => (i.value = ''));
          this.devFilled = ''; // show what the hub really has next time, even if it refuses
        });
      };
      $$('[data-dev-thr]', root).forEach((form) => {
        const node = Number(form.dataset.devThr);
        onSubmit(form, () => ({
          t: 'save_node',
          args: { node, threshold: ZONES.map((_, i) => Number($(`#dthr-${node}-${i}`).value)) },
          label: `ค่าความไวหุ่น ${node}`,
          ask: `บันทึกค่าความไวของหุ่น ${node}?`,
        }));
      });
      onSubmit($('#wifi-form', root), () => ({
        t: 'save_wifi',
        args: { wifi: { ssid: $('#wifi-ssid').value.trim(), password: $('#wifi-pass').value, channel: Number($('#wifi-ch').value) } },
        label: 'WiFi สนาม',
        ask: 'เปลี่ยน WiFi สนาม?\nhub จะรีสตาร์ท มือถือทุกเครื่องที่ร้านต้องต่อ WiFi ใหม่ และต้องพิมพ์ป้าย QR ใหม่ แจ้งร้านก่อน',
      }));
      onSubmit($('#pin-change', root), () => {
        const pins = {};
        for (const k of ['director', 'manager', 'staff']) {
          const v = $(`#pin-${k}`).value.trim();
          if (!v) continue;
          if (!/^\d{4,8}$/.test(v)) return toast('PIN ต้องเป็นตัวเลข 4–8 หลัก', 'bad');
          pins[k] = v;
        }
        if (!Object.keys(pins).length) return toast('ยังไม่ได้ใส่ PIN ใหม่', 'bad');
        return { t: 'set_pins', args: { pins }, label: 'PIN', ask: 'เปลี่ยน PIN ของร้าน?\nเครื่องที่ใช้ PIN เดิมจะถูกออกจากระบบ อย่าลืมแจ้งร้าน' };
      });
      onSubmit($('#cloud-form', root), () => ({
        t: 'save_cloud',
        args: {
          cloud: {
            enabled: true,
            ssid: $('#cloud-ssid').value.trim(),
            password: $('#cloud-pass').value,
            email: $('#cloud-email').value.trim(),
            secret: $('#cloud-secret').value,
          },
        },
        label: 'อินเทอร์เน็ตของ hub',
        ask: 'เปลี่ยนอินเทอร์เน็ตของ hub?\nhub จะรีสตาร์ทแล้วลองค่าใหม่ ถ้าออนไลน์ไม่ได้ใน 5 นาที จะกลับไปใช้ค่าเดิมเอง',
      }));
      this.memberWait = null;
      $('#dev-member-form', root).addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (this.devAge() > DEV_STALE_S) return toast('hub ออฟไลน์อยู่ ค้นหาไม่ได้', 'bad');
        const q = $('#member-q', root).value.trim();
        if (await cmd('member_search', { q }, 'ค้นหาสมาชิก')) {
          this.memberWait = q;
          this.drawDevMembers();
        }
      });
      $('#cloud-admin', root).addEventListener('click', async (ev) => {
        const pick = ev.target.closest('[data-zone-pick]');
        if (pick) {
          pick.setAttribute('aria-pressed', String(pick.getAttribute('aria-pressed') !== 'true'));
          const node = Number(pick.dataset.zonePick.split(':')[0]);
          this.zonesEditing.add(node);
          this.updateZoneSummary(node);
        }
        const save = ev.target.closest('[data-zone-save]');
        if (save) {
          const node = Number(save.dataset.zoneSave);
          const mask = this.zoneDraft(node);
          if (!mask) return toast('ต้องเลือกจุดที่ให้ยิงอย่างน้อย 1 จุด', 'bad');
          if (await change('save_zones', { node, zones_enabled: mask }, `จุดที่ให้ยิงหุ่น ${node}`)) {
            this.zonesEditing.delete(node);
            this.devFilled = '';
          }
        }
        const led = ev.target.closest('[data-led]');
        if (led) {
          const [node, zone] = led.dataset.led.split(':').map(Number);
          cmd('led_test', { node, zone }, `ทดสอบไฟหุ่น ${node} ${ZONES[zone]}`);
        }
      });
    },
    // Puts the hub's settings on the page when they changed, and says how fresh they are.
    drawDevSettings() {
      const st = this.devStatus;
      const line = $('#dev-sync');
      if (!line) return;
      const has = Boolean(st?.settings);
      const age = this.devAge();
      const ago = age < 60 ? `${age} วิ` : fmtUptime(age);
      line.textContent = has
        ? `ค่าทั้งหมดมาจาก hub เมื่อ ${ago} ที่แล้ว · อัปเดตเองเมื่อ hub ออนไลน์และทุกครั้งที่ร้านแก้ค่า`
        : st
          ? 'hub เฟิร์มแวร์นี้ยังไม่ส่งค่าตั้งขึ้นมา ต้องอัปเดต hub ก่อน จึงจะเห็นและแก้ค่าได้'
          : 'hub ยังไม่เคยส่งค่าขึ้นมา';
      const sent = $$('#cloud-admin [data-dev-thr] button, #wifi-form button, #pin-change button, #cloud-form button, [data-zone-save]');
      sent.forEach((b) => (b.disabled = !has || Boolean(this.devLock)));
      S.settings = has ? cleanSettings(st.settings) : null;
      if (!has || this.devLock) return; // sent, not confirmed: the status still has the old values
      const now = JSON.stringify(st.settings);
      if (now === this.devFilled) return;
      this.devFilled = now;
      this.fillForms();
      S.settings.nodes.forEach((n, l) => {
        const form = $(`[data-dev-thr="${l + 1}"]`);
        if (form && !form.dataset.dirty) n.threshold.forEach((v, i) => ($(`#dthr-${l + 1}-${i}`).value = v));
      });
    },
    // The latest members, or what the developer searched for (answered by the hub).
    drawDevMembers() {
      const m = this.devStatus?.members;
      const note = $('#dev-member-note');
      if (!note) return;
      if (!m) {
        note.textContent = this.devStatus ? 'ต้องอัปเดต hub ก่อน จึงจะเห็นสมาชิก' : '';
        $('#member-list').innerHTML = '';
        return;
      }
      const list = Array.isArray(m.list) ? m.list : Object.values(m.list ?? {}); // Firebase drops an empty list
      const total = num(m.total) ?? 0;
      $('#dev-member-total').textContent = ` (${total} คน)`;
      if (this.memberWait != null && this.memberWait === (m.q ?? '')) this.memberWait = null;
      note.textContent =
        this.memberWait != null
          ? 'กำลังค้นหา รอ hub ตอบ…'
          : m.q
            ? `ผลค้นหา "${m.q}" ${list.length} คน · ล้างช่องค้นหาแล้วกดค้นหาเพื่อดูคนล่าสุด`
            : total > list.length
              ? `แสดง ${list.length} คนล่าสุด ค้นหาเพื่อดูคนอื่น`
              : '';
      this.renderMembers(list);
    },
    // What the hub answered to the commands sent from here, wherever on the page you are.
    announceResults(log) {
      for (const [id, label] of this.devSent) {
        const e = log?.[id];
        if (!e) continue;
        this.devSent.delete(id);
        const why = (e.replies ?? []).filter((r) => r?.t === (e.ok ? 'ok' : 'error')).map((r) => r.msg).filter(Boolean).join(' · ');
        toast(`${label}: ${why || (e.ok ? 'hub ทำแล้ว' : 'hub ทำไม่สำเร็จ')}`, e.ok ? 'ok' : 'bad');
      }
    },
    async devRefresh() {
      try {
        const [status, log, queue] = await Promise.all([
          CloudAuth.db('admin/status'),
          CloudAuth.db('admin/log', {}, '&orderBy=%22$key%22&limitToLast=30'),
          CloudAuth.db('admin/q'),
        ]);
        // Up to 200 entries: read now and then, not every five seconds.
        if (Date.now() - (this.incidentsAt ?? 0) > 60000) {
          this.incidentsAt = Date.now();
          this.incidents = await CloudAuth.db('admin/incidents').catch(() => null);
        }
        if (route() !== 'admin' || !$('#dev-sys')) return;
        this.devStatus = status;
        this.devLog = log ?? {};
        const pending = Object.keys(queue ?? {}).filter((k) => k !== '_now').length;
        if (this.devLock && !pending && (status?.at ?? 0) > this.devLock.at) this.devLock = null;
        if (status) {
          S.crosstalk = cleanCrosstalk(status.crosstalk);
          S.ota = status.ota ?? null;
          S.cloud = status.cloud ?? null;
          S.nodesDetail = cleanNodes(status.nodes?.nodes);
          S.radio = cleanRadio(status.nodes?.radio);
          S.linkLog = cleanLinkLog(status.link_log?.items);
          S.linkLogAt = Date.now();
          S.storage = status.storage ?? null;
        }
        this.announceResults(log);
        this.drawDevSettings();
        this.drawDevMembers();
        if (S.storage) this.updateStorage();
        this.updateOta();
        this.updateCloud();
        this.updateNodes();
        this.drawDevSys(status, pending);
        this.drawDevHealth();
        this.drawDevZone();
        this.drawDevShots();
        this.drawDevHw();
        this.updateCrosstalk();
        this.drawIncidents();
        this.drawDevLog(log);
        this.drawDevProblems(status);
      } catch (err) {
        const box = $('#dev-sys');
        if (box) box.innerHTML = `<span class="small" style="color:var(--blood)">อ่านสถานะไม่ได้ (${esc(err.message)}) ตรวจว่า publish rules ล่าสุดแล้ว</span>`;
      }
    },
    drawDevHealth() {
      const box = $('#dev-health');
      if (!box) return;
      const st = this.devStatus;
      if (!st?.health) {
        box.innerHTML = '<span class="muted small">hub เฟิร์มแวร์นี้ยังไม่วินิจฉัยเซนเซอร์ (ต้องอัปเดตก่อน)</span>';
        return;
      }
      box.innerHTML = cleanHealth(st.health)
        .map((h) => {
          const n = S.nodesDetail.find((x) => x.id === h.id);
          return `<div class="node-row">
            <div class="node-head"><b>หุ่น ${h.id}</b>
              <span class="tag ${n?.online ? 'ok' : 'bad'}">${n?.sim ? 'จำลอง' : n?.online ? 'ออนไลน์' : 'ไม่ออนไลน์'}</span>
              ${n?.tuning ? '<span class="tag warn">โหมดจูน: ไม่นับคะแนน</span>' : ''}
              ${n?.online && !h.weak_known ? '<span class="tag warn">firmware หุ่นเก่า: ยังไม่เห็นนัดที่เบาเกินไป</span>' : ''}
            </div>
            <div class="dev-zones">${h.zones
              .map((z, i) => {
                const s = SENSOR_STATES[z.state];
                const on = this.devZone?.node === h.id && this.devZone.zone === i;
                return `<button type="button" class="dev-z ${s.tag}" data-dev="zone:${h.id}-${i}" aria-pressed="${on}"><b>${ZONES[i]}</b><span>${s.label}</span></button>`;
              })
              .join('')}</div>
          </div>`;
        })
        .join('');
    },
    // Evidence and fixes for the zone picked above. force: another zone was picked.
    drawDevZone(force = false) {
      const box = $('#dev-zone');
      if (!box) return;
      if (!force && document.activeElement?.id === 'dev-thr') return; // typing
      const pick = this.devZone;
      const h = pick && cleanHealth(this.devStatus?.health).find((x) => x.id === pick.node)?.zones[pick.zone];
      const n = pick && S.nodesDetail.find((x) => x.id === pick.node);
      if (!h || !n) {
        box.innerHTML = '';
        return;
      }
      const i = pick.zone;
      const s = SENSOR_STATES[h.state];
      const bad = ['weak', 'silent', 'noisy', 'stuck'].includes(h.state);
      const thr = five(n.threshold)[i];
      const on = Boolean(num(n.zones_enabled) & (1 << i));
      const wait = this.devLock ? 'disabled' : '';
      const facts = [
        `นับได้ล่าสุด ${h.hits} นัด`,
        n.weak ? `เบาเกินไป ${h.weak} นัด${five(n.weak_peak)[i] ? ` (ล่าสุดแรง ${five(n.weak_peak)[i]})` : ''}` : '',
        h.unfelt ? `โซนอื่นโดน ${h.unfelt} นัดโดยช่องนี้ไม่รู้สึกเลย` : '',
        h.missed ? `เป็นเป้าแล้วพลาดติดกัน ${h.missed} ครั้ง` : '',
        h.idle ? `นับทั้งที่ไม่มีเกม ${h.idle} ครั้ง` : '',
        `noise ${five(n.noise)[i]} · baseline ${five(n.baseline)[i]} · threshold ${thr}`,
      ].filter(Boolean);
      box.innerHTML = `<div class="node-row">
        <div class="node-head"><b>หุ่น ${pick.node} · ${ZONES[i]}</b>
          <span class="tag ${s.tag}">${s.label}</span>
          ${bad ? `<span class="muted small">${h.sure ? 'หลักฐานชัด' : 'สงสัย ยังไม่ยืนยัน'}</span>` : ''}
        </div>
        <ul class="small dev-facts">${facts.map((f) => `<li>${f}</li>`).join('')}</ul>
        ${s.fix ? `<span class="small" style="color:var(--amber)">${s.fix}</span>` : ''}
        <div class="row">
          <label class="small" for="dev-thr">threshold</label>
          <input id="dev-thr" type="number" min="10" max="4095" value="${esc(this.devDraft ?? thr)}" style="width:7em">
          <button class="btn small" type="button" data-dev="thr_save" ${wait}>บันทึก</button>
        </div>
        <div class="row">
          <button class="btn small" type="button" data-dev="zone_toggle" ${wait}>${on ? 'ปิดโซนนี้' : 'เปิดโซนนี้'}</button>
          <button class="btn small ghost" type="button" data-dev="calibrate:${pick.node}">Calibrate หุ่น ${pick.node}</button>
        </div>
        <span class="muted small">${wait ? 'ส่งค่าแล้ว รอ hub ยืนยัน…' : 'ย้อนค่าเดิมได้ที่ "คำสั่งล่าสุด" · ก่อน calibrate ต้องไม่มีใครแตะหุ่น'}</span>
      </div>`;
    },
    drawDevShots() {
      const box = $('#dev-shots');
      if (!box) return;
      const n = S.nodesDetail.find((x) => x.id === S.tuneNode);
      const shots = cleanShots(this.devStatus?.shots).filter((x) => x.node === S.tuneNode).reverse();
      const mode = n?.tuning ? '<span class="tag warn">โหมดจูนเปิดอยู่</span>' : '<span class="muted small">โหมดจูนปิดอยู่ เห็นเฉพาะนัดที่แรงถึง threshold</span>';
      if (!shots.length) {
        box.innerHTML = `${mode}<span class="muted small">ยังไม่มีสัญญาณจากหุ่น ${S.tuneNode}</span>`;
        return;
      }
      const thr = five(n?.threshold);
      const last = shots[0];
      const scale = Math.max(600, ...last.peaks, ...thr.map((t) => t * 1.6));
      const pct = (v) => clamp((v / scale) * 100, 0, 100);
      const ago = Math.max(0, Math.round((Date.now() - (this.devStatus?.at ?? 0) + last.ago_ms) / 1000));
      box.innerHTML = `${mode}
        <span class="small">นัดล่าสุด: <b>${ZONES[last.zone] ?? '?'}</b> · ${fmtUptime(ago)} ที่แล้ว · เส้นประ = threshold</span>
        <div class="bars">${ZONES.map(
          (z, i) => `<div class="bar"><div class="col"><i class="${last.zone === i ? 'win' : ''}" style="height:${pct(last.peaks[i])}%"></i><span class="thr" style="bottom:${pct(thr[i])}%"></span></div><b class="num">${last.peaks[i]}</b><span class="muted">${z}</span></div>`,
        ).join('')}</div>
        <div class="table-wrap"><table class="matrix"><thead><tr><th>นัดก่อนหน้า</th>${ZONES.map((z) => `<th class="n">${z}</th>`).join('')}</tr></thead>
          <tbody>${shots
            .slice(0, 10)
            .map((x) => `<tr><th>${ZONES[x.zone] ?? '?'}${x.tune ? ' (จูน)' : x.game ? ' (เกม)' : ''}</th>${x.peaks.map((v, i) => `<td class="${i === x.zone ? 'diag' : ''}">${v}</td>`).join('')}</tr>`)
            .join('')}</tbody></table></div>`;
    },
    drawDevHw() {
      const form = $('#dev-hw');
      const hw = this.devStatus?.hardware;
      if (!form || !hw) return;
      $('button', form).disabled = Boolean(this.devLock);
      if (this.devHwDirty || form.contains(document.activeElement)) return;
      for (const k of ['lockout_ms', 'arbiter_ms', 'brightness', 'color_order', 'led_khz']) form.elements[k].value = hw[k];
    },

    incidentList() {
      const node = Number($('#dev-inc-node')?.value ?? 0);
      return Object.values(this.incidents ?? {})
        .filter((e) => e?.kind && (!node || num(e.node) === node))
        .sort((a, b) => (num(b.at) ?? 0) - (num(a.at) ?? 0));
    },
    // One incident as plain text; the page escapes it.
    incidentText(e) {
      const who = `หุ่น ${num(e.node)}`;
      if (e.kind === 'sensor') {
        const s = SENSOR_STATES[sensorState(e.state)];
        const why = [
          e.weak ? `เบาเกินไป ${e.weak} นัด` : '',
          e.unfelt ? `ไม่รู้สึกถึงโซนอื่น ${e.unfelt} นัด` : '',
          e.missed ? `พลาดติดกัน ${e.missed}` : '',
          e.idle ? `นับเอง ${e.idle}` : '',
          `noise ${e.noise} · baseline ${e.baseline} · threshold ${e.threshold}`,
        ].filter(Boolean);
        return { tag: s.tag, title: `${who} ${ZONES[num(e.zone)] ?? '?'}: ${e.state === 'ok' ? 'กลับมาปกติ' : s.label}`, detail: why.join(' · ') };
      }
      if (e.kind === 'node_drop') {
        const c = Object.hasOwn(LINK_CAUSES, e.cause ?? '') ? LINK_CAUSES[e.cause] : null;
        return { tag: c?.tag ?? 'warn', title: `${who} หลุด${e.down_s != null ? ` ${e.down_s} วิ` : ''}`, detail: [c?.label, e.rssi ? `สัญญาณ ${e.rssi} dBm` : ''].filter(Boolean).join(' · ') };
      }
      if (e.kind === 'ota_node') {
        const ok = e.cause === 'ok';
        const why = Object.hasOwn(OTA_CAUSES, e.cause ?? '') ? OTA_CAUSES[e.cause] : String(e.cause ?? '');
        const code = num(e.detail);
        return {
          tag: ok ? 'ok' : 'bad',
          title: `${who} อัปเดต #${num(e.target)} ${ok ? 'สำเร็จ' : 'ไม่สำเร็จ'} (ครั้งที่ ${num(e.attempt)})`,
          detail: [
            ok ? '' : why,
            ok ? '' : `ค้างที่ ${num(e.percent) ?? 0}%`,
            e.rssi ? `สัญญาณ ${num(e.rssi)} dBm` : '',
            `ต่อ WiFi hub ${num(e.clients) ?? 0} เครื่อง`,
            code ? (code >= 1000 ? `WiFi reason ${code - 1000}` : `รหัส ${code}`) : '',
          ].filter(Boolean).join(' · '),
        };
      }
      if (e.kind === 'ota') {
        const r = { ok: ['ok', 'ครบ'], partial: ['warn', 'แต่ยังเหลือหุ่น'], failed: ['bad', 'ไม่สำเร็จ'] }[e.result] ?? ['', ''];
        return { tag: r[0], title: `ติดตั้ง #${num(e.target)} ${r[1]}`, detail: [`hub เดิม #${num(e.from)}`, e.left ? `หุ่นค้าง ${num(e.left)} ตัว` : '', e.error ?? ''].filter(Boolean).join(' · ') };
      }
      if (e.kind === 'tuning_stuck') return { tag: 'bad', title: `${who} ค้างโหมดจูน`, detail: 'ยิงแล้วไม่นับคะแนนระหว่างค้าง · hub สั่งปิดให้แล้ว' };
      if (e.kind === 'cloud_reverted') return { tag: 'warn', title: 'hub กลับไปใช้ค่าอินเทอร์เน็ตเดิม', detail: 'ค่าใหม่ที่ส่งจากเว็บออนไลน์ไม่ได้ใน 5 นาที: ตรวจชื่อและรหัส WiFi ร้าน และบัญชี hub' };
      if (e.kind === 'hub_boot') return { tag: ['poweron', 'software'].includes(e.reset) ? '' : 'bad', title: 'hub เปิดเครื่อง', detail: `สาเหตุ ${e.reset}` };
      return { tag: '', title: String(e.kind), detail: '' };
    },
    drawIncidents() {
      const box = $('#dev-incidents');
      if (!box) return;
      const list = this.incidentList();
      box.innerHTML = list.length
        ? list
            .slice(0, 50)
            .map((e) => {
              const x = this.incidentText(e);
              return `<div class="dev-inc"><span class="tag ${x.tag}">${esc(x.title)}</span>
                <span class="muted small num">${esc(fmtDate(num(e.at)))}${e.game ? ' · ระหว่างเกม' : ''}</span>
                ${x.detail ? `<span class="small">${esc(x.detail)}</span>` : ''}</div>`;
            })
            .join('')
        : '<span class="muted small">ยังไม่มีปัญหาที่บันทึกไว้</span>';
    },
    incidentReport() {
      const lines = this.incidentList()
        .slice(0, 50)
        .map((e) => {
          const x = this.incidentText(e);
          return `${fmtDate(num(e.at))} ${x.title}${x.detail ? ` (${x.detail})` : ''}`;
        });
      return ['ประวัติปัญหา', ...(lines.length ? lines : ['ไม่มี'])].join('\n');
    },
    drawDevSys(st, pending) {
      const box = $('#dev-sys');
      if (!box) return;
      if (!st?.sys) {
        box.innerHTML = '<span class="muted small">hub ยังไม่เคยส่งสถานะ (ต้องใช้เฟิร์มแวร์ที่รองรับและเปิดอินเทอร์เน็ตไว้)</span>';
        return;
      }
      const y = st.sys;
      const age = Math.max(0, Math.round((Date.now() - (st.at ?? 0)) / 1000));
      const kb = (n) => `${Math.round((n ?? 0) / 1024)} KB`;
      const tag = (ok, text) => `<span class="tag ${ok ? 'ok' : 'bad'}">${text}</span>`;
      $('#dev-offline').innerHTML =
        age < 90 ? '' : `<p class="dev-alert">hub ไม่ส่งสถานะมา ${fmtUptime(age)} แล้ว: อาจปิดเครื่องหรือเน็ตร้านหลุด ข้อมูลด้านล่างเป็นของเก่า คำสั่งที่ค้างเกิน 10 นาทีจะไม่ถูกทำ</p>`;
      box.innerHTML = `
        <div class="row">
          ${tag(age < 90, `สถานะเมื่อ ${age < 60 ? `${age} วิ` : fmtUptime(age)} ที่แล้ว`)}
          <span class="tag">fw ${esc(y.fw)} #${esc(y.build)}</span>
          ${tag(y.storage_ok, y.storage_ok ? 'หน่วยความจำ OK' : 'หน่วยความจำมีปัญหา')}
          ${tag(y.radio_ok, y.radio_ok ? 'วิทยุ OK' : 'วิทยุมีปัญหา')}
          ${pending ? `<span class="tag warn">รอ hub รับ ${pending} คำสั่ง</span>` : ''}
        </div>
        <span class="muted small num">เปิดมา ${fmtUptime(y.uptime_s)} · รีสตาร์ทล่าสุดเพราะ ${esc(y.reset)} · RAM ว่าง ${kb(y.heap)} (ต่ำสุด ${kb(y.heap_min)}, ก้อนใหญ่สุด ${kb(y.heap_block)}) · PSRAM ${kb(y.psram)} · ผู้ดูแลที่สนาม ${esc(y.admins)} เครื่อง</span>
        ${st.storage ? `<span class="muted small">ประวัติในเครื่อง ${st.storage.flash?.games ?? '-'} เกม · SD ${st.storage.sd?.mounted ? 'พร้อมใช้' : 'ไม่พบ'}</span>` : ''}`;
    },
    // Shared by the command log and the problem list: what the hub was doing then.
    devCtx(c) {
      if (!c) return '';
      const parts = [
        c.build != null && `fw #${c.build}`,
        c.up_s != null && `เปิดมา ${fmtUptime(c.up_s)}`,
        c.heap != null && `RAM ว่าง ${Math.round(c.heap / 1024)} KB`,
        c.game && `เกม ${c.game}`,
        c.busy && `ไม่ว่าง: ${c.busy}`,
        c.admins != null && `ผู้ดูแลที่สนาม ${c.admins}`,
      ].filter(Boolean);
      return parts.length ? `<span class="muted small num">${esc(parts.join(' · '))}</span>` : '';
    },
    drawDevLog(log) {
      const box = $('#dev-log');
      if (!box) return;
      const rows = Object.entries(log ?? {}).reverse();
      if (!rows.length) {
        box.innerHTML = '<span class="muted small">ยังไม่มีคำสั่ง</span>';
        return;
      }
      const open = new Set($$('details[data-log]', box).filter((d) => d.open).map((d) => d.dataset.log));
      const text = (r) => r?.msg ?? (r?.t === 'ota' ? `OTA: ${r.step || r.phase}${r.error ? ` · ${r.error}` : ''}` : r?.t ?? '');
      const time = (ms) => (ms ? new Date(ms).toLocaleTimeString('th-TH') : '');
      box.innerHTML = rows
        .map(([id, e]) => {
          const replies = e.replies ?? [];
          const summary = replies.map(text).filter(Boolean).join(' · ');
          const errors = replies.filter((r) => r?.t === 'error');
          const wait = e.at && e.done ? Math.max(0, Math.round((e.done - e.at) / 1000)) : null;
          return `<details class="dev-entry" data-log="${esc(id)}" ${open.has(id) ? 'open' : ''}>
            <summary class="row">
              <span class="tag ${e.ok ? 'ok' : 'bad'}">${esc(e.t)}</span>
              <span class="small">${esc(summary || (e.ok ? 'ทำแล้ว' : 'ไม่สำเร็จ'))}</span>
              <span class="spacer"></span>
              <span class="muted small">${time(e.done)}</span>
            </summary>
            <div class="stack-sm">
              <span class="small">ส่ง ${esc(time(e.at) || '-')}${wait != null ? ` · hub รับและทำเสร็จใน ${wait} วิ` : ''}${e.by ? ` · โดย ${esc(e.by)}` : ''}</span>
              ${e.args ? `<span class="small">ค่าที่ส่ง <code>${esc(e.args)}</code></span>` : ''}
              ${e.prev ? `<button class="btn small" type="button" data-dev="undo:${esc(id)}">ย้อนกลับไปค่าก่อนคำสั่งนี้</button>` : ''}
              ${errors.map((r) => `<span class="small" style="color:var(--blood)">error <code>${esc(r.code ?? '?')}</code> ${esc(r.msg ?? '')}</span>`).join('')}
              ${this.devCtx(e.ctx)}
              ${!e.ctx ? '<span class="muted small">(hub เฟิร์มแวร์เก่า ไม่ได้ส่งรายละเอียดตอนทำคำสั่ง)</span>' : ''}
              <pre class="dev-raw">${esc(JSON.stringify(e, null, 1))}</pre>
            </div>
          </details>`;
        })
        .join('');
    },
    drawDevProblems(st) {
      const box = $('#dev-problems');
      if (!box) return;
      if (!st?.sys) {
        box.innerHTML = '<span class="muted small">ยังไม่มีสถานะจาก hub</span>';
        return;
      }
      if (!('problems' in st)) {
        box.innerHTML = '<span class="muted small">hub เฟิร์มแวร์นี้ยังไม่ส่งรายการปัญหา (ต้องอัปเดตก่อน)</span>';
        return;
      }
      const list = [...(st.problems ?? [])].reverse();
      const total = st.problems_total ?? list.length;
      if (!list.length) {
        box.innerHTML = '<span class="tag ok">ไม่มี error ตั้งแต่ hub เปิดเครื่อง</span>';
        return;
      }
      // "Since" is from uptime when the hub has no wall clock (no phone has told it the time yet).
      const nowUp = st.sys.uptime_s ?? 0;
      const when = (p) => (p.at ? new Date(p.at).toLocaleString('th-TH') : `${fmtUptime(Math.max(0, nowUp - p.up_s))} ก่อนสถานะนี้`);
      box.innerHTML = `
        ${total > list.length ? `<span class="muted small">ทั้งหมด ${esc(total)} ครั้ง แสดง ${list.length} ครั้งล่าสุด</span>` : ''}
        ${list
          .map(
            (p) => `<details class="dev-entry">
              <summary class="row">
                <span class="tag bad">${esc(p.cmd)}</span>
                <span class="small">${esc(p.msg || p.code)}</span>
                <span class="spacer"></span>
                <span class="muted small">${esc(p.role)}</span>
              </summary>
              <div class="stack-sm">
                <span class="small">${esc(when(p))} · error <code>${esc(p.code)}</code></span>
                ${p.args ? `<span class="small">ค่าที่ส่ง <code>${esc(p.args)}</code></span>` : ''}
                ${this.devCtx({ up_s: p.up_s, heap: p.heap, game: p.game })}
              </div>
            </details>`,
          )
          .join('')}`;
    },

    // One line per thing that can stop the range: mannequins, SD card, cloud, payments.
    renderStatus() {
      const box = $('#admin-status');
      if (!box) return;
      const tile = (ok, label, value) => `<div class="st ${ok === true ? 'ok' : ok === false ? 'bad' : 'idle'}"><span>${label}</span><b>${value}</b></div>`;
      const node = (id) => {
        const n = S.nodes.find((x) => x.id === id);
        return tile(n ? Boolean(n.online || n.sim) : false, `หุ่น ${id}`, n?.sim ? 'จำลอง' : n?.online ? 'ออนไลน์' : 'ไม่ออนไลน์');
      };
      if (CLOUD) {
        const g = S.game?.state;
        const today = dayMs(dayInput(Date.now()));
        const games = (S.history ?? []).filter((x) => x.ts && x.ts >= today);
        const sales = games.reduce((sum, x) => sum + (x.charged ? Number(x.price) || 0 : 0), 0);
        box.innerHTML = [
          tile(S.connected, 'สนาม', S.connected ? 'ออนไลน์' : 'ออฟไลน์'),
          node(1),
          node(2),
          tile(g === 'running' || g === 'countdown' ? true : null, 'เกมตอนนี้', g === 'running' || g === 'countdown' ? 'กำลังเล่น' : g === 'paused' ? 'พักเกม' : 'ว่าง'),
          tile(null, 'เกมวันนี้', `${games.length} เกม`),
          tile(null, 'ยอดขายวันนี้', baht(sales)),
        ].join('');
        if (!S.history) Stats.load().then(() => route() === 'admin' && this.renderStatus());
        return;
      }
      const sd = S.storage?.sd;
      const cloud = S.cloud;
      const unpaid = S.orders.filter((o) => !o.paid).length;
      const waiting = S.orders.filter((o) => o.paid).length;
      box.innerHTML = [
        node(1),
        node(2),
        tile(sd ? Boolean(sd.mounted) : null, 'SD card', sd ? (sd.mounted ? 'พร้อมใช้' : 'ไม่พบการ์ด') : '-'),
        tile(cloud?.enabled ? !cloud.error : null, 'ดูออนไลน์', cloud?.enabled ? (cloud.error ? 'มีปัญหา' : 'ทำงาน') : 'ปิด'),
        tile(unpaid ? false : null, 'รอชำระเงิน', `${unpaid} รายการ`),
        tile(waiting ? true : null, 'จ่ายแล้วรอเล่น', `${waiting} รายการ`),
      ].join('');
    },
    renderMembers(list) {
      const box = $('#member-list');
      if (!box) return;
      box.innerHTML = list.length
        ? list
            .map(
              (m) => `<div class="order-row stack">
          <div class="row"><span class="tag num">${esc(memberNo(m))}</span><b>⭐ ${esc(m.name)}</b><span class="spacer"></span>
            <span class="muted small">${m.last4 ? `เบอร์ลงท้าย ${esc(m.last4)}` : m.phone ? 'มีเบอร์' : 'ไม่ได้ใส่เบอร์'}</span></div>
          <span class="muted small">สมัคร ${m.ts ? fmtDate(num(m.ts)) : '-'}</span>
          ${
            can(ROLE.manager) && !CLOUD
              ? `<div class="row">
            <button class="btn small" type="button" data-member-act="pin" data-id="${m.id}" data-name="${esc(m.name)}">ตั้ง PIN ใหม่</button>
            <button class="btn ghost small" type="button" data-member-act="delete" data-id="${m.id}" data-name="${esc(m.name)}">ลบ</button>
          </div>`
              : ''
          }</div>`,
            )
            .join('')
        : '<p class="muted small">ไม่พบสมาชิก</p>';
    },
    renderOrders() {
      const badge = $('#tab-badge-shop');
      if (badge) {
        const unpaid = S.orders.filter((o) => !o.paid).length;
        badge.classList.toggle('tw:hidden', !unpaid);
        badge.classList.toggle('tw:inline-grid', Boolean(unpaid));
        badge.textContent = unpaid;
      }
      const box = $('#orders-admin');
      if (!box) return;
      box.innerHTML = S.orders.length
        ? S.orders
            .map(
              (o) => `<div class="order-row stack">
          <div class="row"><b>#${o.id} · ${baht(o.total)}</b><span class="spacer"></span>
            <span class="tag ${o.paid ? 'ok' : 'warn'}">${
              o.paid ? `จ่ายแล้ว${o.pay ? ` (${payName(o.pay)})` : ''} รอเล่น` : o.pay === 'cash' ? '💵 ลูกค้าจะจ่ายเงินสด' : 'รอชำระเงิน'
            }</span></div>
          <span class="muted small">${modeName(o.mode)}${o.mode === IPSC ? '' : ` · ${o.trial ? 'ทดลองเล่น ' : ''}${o.duration_s} วิ${o.targets ? ` · ${o.targets} เป้า` : ''}`} · ${o.players
            .map((p) => `${esc(p.name)}${p.gun ? ` (${esc(p.gun)})` : ''}`)
            .join(', ')} · ${o.age_s < 60 ? 'เมื่อสักครู่' : `${Math.floor(o.age_s / 60)} นาทีที่แล้ว`}</span>
          <div class="row">
            ${
              o.paid
                ? `<button class="btn primary small" type="button" data-order-start="${o.id}">เริ่มเกม</button>`
                : `<button class="btn ${o.pay === 'cash' ? '' : 'primary'} small" type="button" data-order-paid="${o.id}" data-method="transfer">ได้รับเงินโอนแล้ว</button>
                   <button class="btn ${o.pay === 'cash' ? 'primary' : ''} small" type="button" data-order-paid="${o.id}" data-method="cash">ได้รับเงินสดแล้ว</button>`
            }
            <button class="btn ghost small" type="button" data-order-cancel="${o.id}">${o.paid ? 'ยกเลิก (คืนเงิน)' : 'ยกเลิก'}</button>
          </div></div>`,
            )
            .join('')
        : '<p class="muted small">ไม่มีรายการรอชำระหรือรอเล่น</p>';
    },
    renderPayImage() {
      const box = $('#pay-image-box');
      const p = S.settings?.pricing;
      if (!box || !p) return;
      if (CLOUD) {
        box.innerHTML = `<span class="small">${p.pay_image ? 'มีรูปแล้ว (รูปเก็บอยู่ใน hub ดูได้ที่หน้าร้าน)' : 'ยังไม่มีรูป'}</span>`;
        return;
      }
      // A label, not a scripted click: some phone browsers ignore input.click() on a hidden input.
      const pick = (text) => `<label class="btn small" for="pay-image-file" role="button" tabindex="0">${text}</label>`;
      box.innerHTML = `${
        p.pay_image
          ? `<img class="pay-img admin" src="${esc(payImageUrl(p))}" alt="รูปรับเงิน">
             <div class="row">${pick('เปลี่ยนรูป')}
               <button class="btn ghost small" type="button" data-pay-image="delete">ลบรูป</button></div>`
          : `<div class="row">${pick('อัปโหลดรูป')}<span class="muted small">ยังไม่มีรูป</span></div>`
      }${captiveHint()}`;
    },
    async uploadPayImage(file) {
      let blob;
      try {
        blob = await shrinkToJpeg(file, 1000, 290 * 1024);
      } catch {
        return toast('อ่านรูปนี้ไม่ได้ ลองใช้รูป JPG หรือ PNG', 'bad');
      }
      if (DEMO) {
        const url = await new Promise((ok) => {
          const r = new FileReader();
          r.onload = () => ok(r.result);
          r.readAsDataURL(blob);
        });
        return send({ t: 'pay_image_demo', url });
      }
      try {
        const res = await fetch(`/api/pay-image?pin=${encodeURIComponent(S.pin ?? '')}`, {
          method: 'POST',
          headers: { 'Content-Type': 'image/jpeg' },
          body: blob,
        });
        // The hub then sends everyone the new settings (with the picture's new version).
        toast(res.ok ? 'บันทึกรูปรับเงินแล้ว' : await DataIO.errorText(res), res.ok ? 'ok' : 'bad');
      } catch {
        toast('อัปโหลดไม่สำเร็จ ตรวจว่ายังต่อ WiFi ของ hub อยู่', 'bad');
      }
    },
    parseDurations(text) {
      return [...new Set(String(text).split(/[^0-9]+/).map(Number).filter((n) => n > 0))].sort((a, b) => a - b);
    },
    // The price form as the hub's "pricing" object.
    readPriceForm() {
      const durations = this.priceDraft?.durations_s ?? [];
      return {
        enabled: $('#price-on').checked,
        durations_s: this.parseDurations($('#price-durations').value),
        trial_s: Number($('#trial-s').value),
        trial_price: Number($('#trial-price').value),
        ipsc_price: Number($('#ipsc-price').value),
        promptpay: $('#pp-id').value.replace(/\D/g, ''),
        payee: $('#pp-name').value.trim(),
        cash: $('#price-cash').checked,
        guns: $$('#gun-table .gun-row').map((row) => ({
          name: $('.g-name', row).value.trim(),
          kind: $('.g-kind', row).value,
          note: $('.g-note', row).value.trim(),
          power: $('.g-power', row).value,
          mag_rounds: Number($('.g-mag', row).value),
          prices: durations.map((_, j) => Number($(`.g-price[data-j="${j}"]`, row)?.value || 0)),
        })),
      };
    },
    renderGuns() {
      const box = $('#gun-table');
      const p = this.priceDraft;
      if (!box || !p) return;
      box.innerHTML = p.guns.length
        ? p.guns
            .map(
              (g, i) => `<div class="gun-row panel stack">
          <div class="row">
            <input class="g-name" type="text" maxlength="16" placeholder="ชื่อปืน เช่น AR GBB" value="${esc(g.name)}" required>
            <select class="g-kind">${Object.entries(GUN_KINDS)
              .map(([k, label]) => `<option value="${k}" ${g.kind === k ? 'selected' : ''}>${label}</option>`)
              .join('')}</select>
            <button class="btn small ghost g-del" type="button" data-i="${i}">ลบ</button>
          </div>
          <input class="g-note" type="text" maxlength="30" placeholder="หมายเหตุ เช่น ต้องเปลี่ยนแม็ก" value="${esc(g.note ?? '')}">
          <div class="row gun-spec">
            <label><span class="mini-label">ระบบ</span><select class="g-power">${Object.entries(GUN_POWERS)
              .map(([k, label]) => `<option value="${k}" ${gunSpec(g).power === k ? 'selected' : ''}>${label}</option>`)
              .join('')}</select></label>
            <label><span class="mini-label">แม็กละ (นัด)</span><input class="g-mag" type="number" min="1" max="${MAX_MAG_ROUNDS}" step="1" value="${gunSpec(g).mag_rounds}" required></label>
          </div>
          <div class="price-grid">${p.durations_s
            .map(
              (d, j) =>
                `<label><span class="mini-label">${d} วิ (บาท)</span><input class="g-price" data-j="${j}" type="number" min="0" max="100000" value="${g.prices[j] ?? 0}" required></label>`,
            )
            .join('')}</div>
        </div>`,
            )
            .join('')
        : '<p class="muted small">ยังไม่มีปืน กด "+ เพิ่มปืน"</p>';
    },
    fillPrice(p) {
      this.renderPayImage(); // not part of the form: changes the moment it is uploaded
      if (!p || this.priceDirty || !$('#price-form')) return;
      this.priceDraft = JSON.parse(JSON.stringify(p));
      $('#price-on').checked = !!p.enabled;
      $('#price-durations').value = p.durations_s.join(', ');
      $('#trial-s').value = p.trial_s;
      $('#trial-price').value = p.trial_price;
      $('#ipsc-price').value = p.ipsc_price ?? 0;
      $('#pp-id').value = p.promptpay ?? '';
      $('#pp-name').value = p.payee ?? '';
      $('#price-cash').checked = p.cash !== false;
      this.renderGuns();
    },
    zonesEditing: new Set(),  // mannequins whose zone chips have unsaved changes

    zoneDraft(node) {
      let mask = 0;
      ZONES.forEach((_, i) => {
        if ($(`[data-zone-pick="${node}:${i}"]`)?.getAttribute('aria-pressed') === 'true') mask |= 1 << i;
      });
      return mask;
    },

    updateZoneSummary(node) {
      const sum = $(`#zone-sum-${node}`);
      if (!sum) return;
      const mask = this.zoneDraft(node);
      const names = ZONES.filter((_, i) => mask & (1 << i));
      const saved = S.settings?.nodes?.[node - 1]?.zones_enabled;
      sum.textContent = `${names.length ? `ยิง ${names.length} จุด: ${names.join(', ')}` : 'ยังไม่ได้เลือก'}${
        saved != null && saved !== mask ? ' · ยังไม่ได้บันทึก' : ''
      }`;
      const masks = (S.settings?.nodes ?? []).map((n) => n.zones_enabled);
      const note = $('#zone-duel-note');
      if (note) note.hidden = masks.every((m) => m === masks[0]);
    },

    fillZones() {
      (S.settings?.nodes ?? []).forEach((n, l) => {
        const node = l + 1;
        // Keep what the admin is still picking; a settings update must not undo it.
        if (!this.zonesEditing.has(node)) ZONES.forEach((_, i) => {
          const chip = $(`[data-zone-pick="${node}:${i}"]`);
          if (chip) chip.setAttribute('aria-pressed', String(Boolean(n.zones_enabled & (1 << i))));
        });
        this.updateZoneSummary(node);
      });
    },

    fillForms() {
      const s = S.settings;
      if (!s || !($('#admin-root') || $('#cloud-admin'))) return; // sections this level cannot see are not on the page
      this.fillPrice(s.pricing);
      const set = (id, v) => {
        const el = $(`#${id}`);
        if (el && document.activeElement !== el && !el.closest('form')?.dataset.dirty) el.value = v;
      };
      if (s.cloud) {
        const on = $('#cloud-on');
        if (on && document.activeElement !== on) on.checked = !!s.cloud.enabled;
        set('cloud-ssid', s.cloud.ssid ?? '');
        set('cloud-email', s.cloud.email ?? '');
        const pass = $('#cloud-pass');
        if (pass) pass.placeholder = s.cloud.has_password ? '•••••• (ไม่เปลี่ยน)' : 'เว้นว่างถ้าไม่มีรหัส';
        const secret = $('#cloud-secret');
        if (secret) secret.placeholder = s.cloud.has_secret ? '•••••• (ไม่เปลี่ยน)' : '';
      }
      if ($('#game-form')) {
        s.game.zone_points.forEach((v, i) => set(`pts-${i}`, v));
        set('penalty', s.game.wrong_penalty);
        set('grace', s.game.grace_ms);
        if ($('#ready-check')) $('#ready-check').checked = s.game.ready_check !== false;
        set('reload-break', s.game.reload_break_ms ?? 5000);
        s.game.difficulty.forEach((d, i) => {
          if (i !== HARD) set(`act-${i}`, d.active_ms);
          set(`tpm-${i}`, d.targets_per_min);
        });
        const hr = s.game.hard_random;
        if (hr) {
          set('hr-min', hr.min_ms / 1000);
          set('hr-max', hr.max_ms / 1000);
          set('hr-pair', hr.pair_min_ms / 1000);
          set('hr-pct', hr.pair_pct);
        }
        showPacePreview();
      }
      set('hw-lock', s.hardware.lockout_ms);
      set('hw-arb', s.hardware.arbiter_ms);
      set('hw-bri', s.hardware.brightness);
      set('hw-order', s.hardware.color_order);
      set('hw-khz', String(s.hardware.led_khz));
      set('wifi-ssid', s.wifi.ssid);
      set('wifi-ch', s.wifi.channel);
      const node = s.nodes[S.tuneNode - 1];
      if (node) {
        node.threshold.forEach((v, i) => set(`thr-${i}`, v));
      }
      this.fillZones();
    },

    updateOta() {
      const box = $('#ota-status');
      if (!box) return;
      const o = S.ota;
      const install = $('#ota-install');
      if (!o) {
        box.innerHTML = '<span class="muted small">ยังไม่ได้รับสถานะ</span>';
        if (install) install.disabled = true;
        return;
      }
      const b = (n) => (n ? `#${n}` : 'ก่อน OTA');
      const working = o.phase === 'installing' || o.phase === 'restarting';
      const nodeNeeds = (n) => n.online && n.build > 0 && n.build < o.latest;
      const needs = o.checked && (o.hub_build < o.latest || o.web_build < o.latest || o.nodes.some(nodeNeeds));
      const tag = (ok, text) => `<span class="tag ${ok ? 'ok' : 'warn'}">${text}</span>`;
      box.innerHTML = `
        ${!o.supported ? '<span class="tag bad">บอร์ด hub นี้อัปเดตไร้สายไม่ได้ (ต้องเป็นบอร์ด S3)</span>' : ''}
        <div class="row">
          ${tag(!o.checked || o.hub_build >= o.latest, `hub ${b(o.hub_build)}`)}
          ${tag(!o.checked || o.web_build >= o.latest, `หน้าเว็บ ${b(o.web_build)}`)}
          ${o.nodes.map((n) => (n.online ? tag(!o.checked || n.build >= o.latest, `หุ่น ${n.id} ${b(n.build)}`) : `<span class="tag">หุ่น ${n.id} ไม่ออนไลน์</span>`)).join('')}
        </div>
        ${o.checked
          ? `<span class="small">ล่าสุด <b>#${o.latest}</b> · ${esc(o.message)} <span class="muted">(${esc(o.commit)} · ${esc(o.date)})</span></span>
             <span class="muted small">${needs ? 'มีเวอร์ชันใหม่ให้ติดตั้ง' : 'เป็นเวอร์ชันล่าสุดแล้ว'} · ตรวจเมื่อ ${o.checked_ago_s < 60 ? 'เมื่อสักครู่' : `${Math.round(o.checked_ago_s / 60)} นาทีที่แล้ว`}</span>`
          : `<span class="muted small">${o.wifi ? (o.phase === 'checking' ? 'กำลังตรวจ…' : 'ยังไม่ได้ตรวจเวอร์ชัน') : 'hub ยังไม่ได้ต่อ WiFi ร้าน ตรวจเวอร์ชันไม่ได้'}</span>`}
        ${o.step ? `<div class="stack-sm"><b class="small">${esc(o.step)}${working && o.percent ? ` ${o.percent}%` : ''}</b>${working ? `<div class="progress"><i style="width:${o.percent}%"></i></div>` : ''}</div>` : ''}
        ${o.rollback_build ? `<span class="small" style="color:var(--blood)">เฟิร์มแวร์ #${o.rollback_build} ถูกย้อนกลับอัตโนมัติ: ${esc(o.rollback_reason || '')}</span>` : ''}
        ${working ? '' : o.nodes.filter((n) => n.failed).map((n) => `<span class="small" style="color:var(--blood)">หุ่น ${n.id} ยังเป็นเวอร์ชันเดิม: ${esc(n.failed.text)}${n.failed.percent ? ` · ค้างที่ ${n.failed.percent}%` : ''} · ลองแล้ว ${n.failed.attempts} ครั้ง · ยังเล่นได้ตามปกติ กดติดตั้งอีกครั้งเมื่อพร้อม</span>`).join('')}
        ${o.notice ? `<span class="small" style="color:var(--amber)">${esc(o.notice)}</span>` : ''}
        ${o.error ? `<span class="small" style="color:var(--blood)">${esc(o.error)}</span>` : ''}`;
      if (install) install.disabled = !o.supported || !needs || working || o.phase === 'checking' || gameActive();
      const check = $('#ota-check');
      if (check) check.disabled = working || o.phase === 'checking';
    },

    updateCloud() {
      const box = $('#cloud-status');
      if (!box) return;
      const c = S.cloud;
      const url = c?.public_url ?? window.TR_CLOUD?.publicUrl ?? '';
      if (!c || !c.enabled) {
        box.innerHTML = `<span class="tag">ปิดอยู่</span><span class="muted small">เปิดใช้แล้ว ลูกค้าดูเกมสดได้ที่ ${esc(url)}</span>`;
        return;
      }
      const ok = c.ever_ok && c.last_ok_ago_s < 90 && !c.error;
      box.innerHTML = `
        <div class="row">
          <span class="tag ${c.wifi ? 'ok' : 'bad'}">WiFi ร้าน ${c.wifi ? `${c.rssi} dBm` : 'ยังไม่ต่อ'}</span>
          <span class="tag ${c.authed ? 'ok' : 'bad'}">Firebase ${c.authed ? 'login แล้ว' : 'ยังไม่ login'}</span>
          <span class="tag ${ok ? 'ok' : 'warn'}">${c.ever_ok ? `ส่งล่าสุด ${c.last_ok_ago_s} วิที่แล้ว` : 'ยังไม่เคยส่งสำเร็จ'}</span>
        </div>
        ${c.error ? `<span class="small" style="color:var(--amber)">${esc(c.error)}</span>` : ''}
        <span class="muted small">ส่งแล้ว ${c.uploads} ครั้ง · เกมรอส่ง ${c.pending_results} · RAM ว่าง ${Math.round(c.free_heap / 1024)} KB${c.ip ? ` · IP ${esc(c.ip)}` : ''}</span>
        <a class="small" href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a>`;
    },

    updateNodes() {
      const box = $('#nodes-detail');
      if (!box) return;
      const simBox = $('#sim-nodes');
      if (simBox) simBox.checked = S.nodesDetail.some((x) => x.sim);
      box.innerHTML = this.radioHtml() + [1, 2]
        .map((id) => {
          const n = S.nodesDetail.find((x) => x.id === id);
          if (n?.sim) {
            return `<div class="node-row"><div class="node-head"><b>หุ่น ${id}</b><span class="tag warn">จำลอง (โหมดทดสอบ)</span></div>
              <span class="muted small">ไม่มีบอร์ดจริง เมื่อเสียบหุ่นจริง hub จะใช้หุ่นจริงแทนเอง</span></div>`;
          }
          if (!n || !n.seen) {
            return `<div class="node-row"><div class="node-head"><b>หุ่น ${id}</b><span class="tag bad">ยังไม่เคยเชื่อมต่อ</span></div>
              <span class="muted small">เสียบไฟหุ่น แล้วดูว่าไฟโซน 1 กระพริบสีฟ้า (กำลังหา hub)</span></div>`;
          }
          const q = linkQuality(n);
          return `<div class="node-row">
            <div class="node-head">
              <b>หุ่น ${id}</b>
              <span class="tag ${n.online ? 'ok' : 'bad'}">${n.online ? 'ออนไลน์' : 'ขาดการเชื่อมต่อ'}</span>
              ${n.online ? `<span class="tag ${q.signal}">สัญญาณ ${n.rssi} dBm · ${q.label}</span>` : ''}
              ${q.stable === null ? '' : `<span class="tag ${q.stable ? 'ok' : 'warn'}">${q.stable ? 'เชื่อมต่อนิ่ง' : 'เชื่อมต่อไม่นิ่ง'}</span>`}
              ${n.calibrated ? '' : '<span class="tag warn">ยังไม่ calibrate</span>'}
              ${n.tuning ? '<span class="tag warn">โหมดจูน</span>' : ''}
            </div>
            ${q.stats ? `<span class="muted small num">${q.stats}</span>` : ''}
            ${q.advice.map((a) => `<span class="small" style="color:var(--amber)">${a}</span>`).join('')}
            <span class="muted small">เปิดมา ${fmtUptime(n.uptime_s)} · firmware ${esc(n.fw)} · ตรวจจับได้ ${n.hits} ครั้ง</span>
            <span class="muted small num">noise: ${n.noise.join(' / ')} · baseline: ${n.baseline.join(' / ')}</span>
            <div class="row">
              <button class="btn small" type="button" data-node-action="identify:${id}">กระพริบไฟ</button>
              <button class="btn small" type="button" data-node-action="calibrate:${id}">Calibrate</button>
              <button class="btn small ghost" type="button" data-node-action="reboot_node:${id}">รีสตาร์ท</button>
            </div>
          </div>`;
        })
        .join('') + this.linkLogHtml();
      const live = $('#tune-live');
      const n = S.nodesDetail.find((x) => x.id === S.tuneNode);
      if (live && n) live.checked = n.tuning;
    },

    // Each mannequin's drops since the hub started: how many, the usual cause, the fix.
    linkSummary() {
      const log = S.linkLog;
      const boot = log.find((x) => x.hub === 'boot');
      const since = (x) => (x?.ago_s ?? 0) + Math.round((Date.now() - S.linkLogAt) / 1000);
      const nodes = [1, 2].map((id) => {
        const drops = log.filter((x) => x.node === id && x.cause !== 'restarted');
        const counts = {};
        for (const d of drops) counts[d.cause] = (counts[d.cause] ?? 0) + 1;
        const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
        return { id, drops: drops.length, top: top ? { cause: top[0], n: top[1] } : null, counts };
      });
      return { nodes, upS: boot ? since(boot) : null, since };
    },

    linkLogHtml() {
      if (!S.linkLog.length) return '';
      const { nodes, upS, since } = this.linkSummary();
      const when = (x) => (x.at ? fmtDate(x.at) : `${fmtUptime(since(x))} ที่แล้ว`);
      const summary = nodes
        .map(({ id, drops, top, counts }) => {
          if (!drops) return `<div class="node-head"><b>หุ่น ${id}</b><span class="tag ok">ไม่หลุดเลย</span></div>`;
          const c = LINK_CAUSES[top.cause];
          const others = Object.entries(counts)
            .filter(([k]) => k !== top.cause)
            .map(([k, n]) => `${LINK_CAUSES[k].label} ${n}`)
            .join(' · ');
          return `<div class="node-head"><b>หุ่น ${id}</b><span class="tag ${drops >= 3 ? 'bad' : 'warn'}">หลุด ${drops} ครั้ง</span>
              <span class="tag ${c.tag}">ส่วนใหญ่: ${c.label} (${top.n})</span></div>
            ${others ? `<span class="muted small">อื่น ๆ: ${others}</span>` : ''}
            <span class="small" style="color:var(--amber)">วิธีแก้: ${c.fix}</span>`;
        })
        .join('');
      const hubText = (x) =>
        x.hub === 'boot'
          ? `hub เปิดเครื่อง${HUB_BOOT[x.a] ? ` (${HUB_BOOT[x.a]})` : ''}`
          : x.hub === 'channel'
            ? `ช่อง WiFi ของ hub เปลี่ยน ${x.a} → ${x.b} (ตาม router ร้าน) หุ่นทุกตัวต้องหา hub ใหม่`
            : x.hub === 'router_lost'
              ? `hub หลุดจาก WiFi ร้าน (รหัส ${x.a})`
              : `hub ต่อ WiFi ร้านได้ (ช่อง ${x.a})`;
      const rows = S.linkLog
        .slice()
        .reverse()
        .slice(0, 20)
        .map((x) => {
          if (x.hub) return `<li class="muted small"><span class="num">${when(x)}</span> · ${hubText(x)}</li>`;
          const c = LINK_CAUSES[x.cause];
          const detail = [
            x.reboot ? 'หุ่นรีสตาร์ท' : x.down_s != null ? `หายไป ${x.down_s.toFixed(1)} วิ` : 'ยังไม่กลับมา',
            x.rssi ? `สัญญาณก่อนหลุด ${x.rssi} dBm${x.rssi_min ? ` (ต่ำสุด ${x.rssi_min})` : ''}` : '',
            x.node_rssi ? `หุ่นได้ยิน hub ${x.node_rssi} dBm` : '',
            x.ch ? `ช่อง ${x.ch} (WiFi อื่น ${x.crowd ?? 0})` : '',
            x.game ? 'ระหว่างเกม' : '',
          ].filter(Boolean);
          return `<li><span class="num small">${when(x)}</span> <b>หุ่น ${x.node}</b> <span class="tag ${c.tag}">${c.label}</span>
            <span class="muted small num">${detail.join(' · ')}</span></li>`;
        })
        .join('');
      return `<div class="node-row">
        <div class="node-head"><b>ประวัติการหลุด</b>
          <span class="muted small">${upS != null ? `ตั้งแต่ hub เปิดเครื่อง ${fmtUptime(upS)} ที่แล้ว` : ''} (ล้างเมื่อ hub รีสตาร์ท)</span></div>
        ${summary}
        <details><summary class="small">รายการล่าสุด</summary><ul class="small" style="margin:4px 0;padding-left:18px">${rows}</ul></details>
        <div class="row"><button class="btn small" type="button" data-link-copy>คัดลอกสรุปส่งลูกค้า</button></div>
      </div>`;
    },

    // Plain text for the customer: what dropped, why, and what to do.
    linkReport() {
      const { nodes, upS } = this.linkSummary();
      const lines = [`สรุปการเชื่อมต่อหุ่น${upS != null ? ` (ช่วง ${fmtUptime(upS)} ล่าสุด)` : ''}`];
      for (const { id, drops, top, counts } of nodes) {
        if (!drops) {
          lines.push(`หุ่น ${id}: เชื่อมต่อปกติ ไม่หลุด`);
          continue;
        }
        const causes = Object.entries(counts)
          .sort((a, b) => b[1] - a[1])
          .map(([k, n]) => `${LINK_CAUSES[k].label} ${n} ครั้ง`)
          .join(', ');
        lines.push(`หุ่น ${id}: หลุด ${drops} ครั้ง (${causes})`, `  วิธีแก้: ${LINK_CAUSES[top.cause].fix}`);
      }
      const moved = S.linkLog.filter((x) => x.hub === 'channel').length;
      if (moved) lines.push(`Router ร้านย้ายช่อง ${moved} ครั้ง: ${LINK_CAUSES.hub_radio.fix}`);
      return lines.join('\n');
    },

    // The hub's channel and how crowded it is, from its boot-time scan.
    radioHtml() {
      const r = S.radio;
      if (!r?.count) return '';
      const ch = r.channel;
      // A channel overlaps the two either side of it: count those networks too.
      const near = (c) => {
        let n = 0;
        let top = 0;
        for (let k = Math.max(1, c - 2); k <= Math.min(13, c + 2); k++) {
          n += r.count[k - 1] ?? 0;
          const sdb = r.strongest[k - 1] ?? 0;
          if (sdb && (!top || sdb > top)) top = sdb;
        }
        return { n, top };
      };
      const here = near(ch);
      const best = [1, 6, 11].map((c) => ({ c, ...near(c) })).sort((a, b) => a.n - b.n || (a.top || -100) - (b.top || -100))[0];
      const busy = here.n >= 4 || (here.top && here.top > -60);
      const better = best.c !== ch && best.n + 2 <= here.n;
      return `<div class="node-row">
        <div class="node-head"><b>ช่อง WiFi ของ hub: ${ch}</b>
          <span class="tag ${busy ? 'warn' : 'ok'}">${here.n ? `WiFi อื่นในช่องนี้และช่องติดกัน ${here.n} เครือข่าย${here.top ? ` (แรงสุด ${here.top} dBm)` : ''}` : 'ไม่มี WiFi อื่นรบกวน'}</span>
        </div>
        ${better
          ? r.forced
            ? `<span class="small" style="color:var(--amber)">ช่องนี้ตามเราเตอร์ร้าน (เปิดอินเทอร์เน็ตอยู่) ถ้าหุ่นหลุดบ่อย ให้ตั้งเราเตอร์ร้านไปช่อง ${best.c} (มี ${best.n} เครือข่าย) แล้วรีสตาร์ท hub</span>`
            : `<span class="small" style="color:var(--amber)">แนะนำเปลี่ยนเป็นช่อง ${best.c} (มี WiFi อื่น ${best.n} เครือข่าย) ที่หัวข้อ "WiFi, PIN และระบบ" แล้วรีสตาร์ท hub หุ่นจะหา hub ในช่องใหม่เอง</span>`
          : ''}
        <span class="muted small">สแกนตอน hub เปิดเครื่อง · ช่อง 1: ${near(1).n} · ช่อง 6: ${near(6).n} · ช่อง 11: ${near(11).n} เครือข่าย</span>
      </div>`;
    },

    updateBars() {
      const box = $('#bars');
      if (!box) return;
      const p = S.peaks[S.tuneNode];
      const node = S.nodesDetail.find((x) => x.id === S.tuneNode);
      const thr = S.settings?.nodes?.[S.tuneNode - 1]?.threshold ?? [300, 300, 300, 300, 300];
      const noise = node?.noise ?? [0, 0, 0, 0, 0];
      const peaks = p?.peaks ?? [0, 0, 0, 0, 0];
      const scale = Math.max(600, ...peaks, ...thr.map((t) => t * 1.6));
      box.innerHTML = ZONES.map((z, i) => {
        const h = clamp((peaks[i] / scale) * 100, 0, 100);
        return `<div class="bar">
          <div class="col">
            <span class="noise" style="height:${(noise[i] / scale) * 100}%"></span>
            <i class="${p && p.zone === i ? 'win' : ''}" style="height:${h}%"></i>
            <span class="thr" style="bottom:${clamp((thr[i] / scale) * 100, 0, 100)}%"></span>
          </div>
          <b class="num">${peaks[i]}</b><span class="muted">${z}</span>
        </div>`;
      }).join('');
    },

    updateCrosstalk() {
      const status = $('#xt-status');
      const report = $('#xt-report');
      if (!status) return;
      const x = S.crosstalk;
      if (!x || x.node !== S.tuneNode) {
        status.textContent = '';
        report.innerHTML = '';
        return;
      }
      if (x.active) {
        status.innerHTML = `<b>ยิงโซน ${x.zone + 1} (${ZONES[x.zone]})</b> นัดที่ ${x.shot + 1} จาก ${x.shots_per_zone} · ไฟสีฟ้าบนหุ่นคือโซนที่ต้องยิง`;
        report.innerHTML = '';
      } else if (x.done && x.matrix) {
        status.innerHTML = '<b>ทดสอบเสร็จแล้ว</b>';
        report.innerHTML = `
          <div class="table-wrap"><table class="matrix">
            <thead><tr><th>ยิงโซน ↓ / ช่อง →</th>${ZONES.map((z) => `<th class="n">${z}</th>`).join('')}<th class="n">อัตราส่วน</th></tr></thead>
            <tbody>${x.matrix
              .map(
                (row, zi) => `<tr><th>${ZONES[zi]}</th>${row
                  .map((v, ci) => `<td class="${ci === zi ? 'diag' : ''}">${v}</td>`)
                  .join('')}<td class="${x.ratio_x10[zi] < 30 ? 'badratio' : ''}">${(x.ratio_x10[zi] / 10).toFixed(1)}×</td></tr>`,
              )
              .join('')}
              <tr><th>แนะนำ threshold</th>${x.suggested.map((v) => `<td><b>${v}</b></td>`).join('')}<td></td></tr>
            </tbody></table></div>
          <p class="muted small">อัตราส่วน = สัญญาณโซนที่ยิง ÷ สัญญาณสูงสุดของโซนข้าง ๆ ควร ≥ 3× ถ้าต่ำกว่านั้น (สีแดง) ให้ตรวจยางกันสั่นและขอบแผ่นที่อาจชนกัน</p>
          ${can(ROLE.manager) ? '<button class="btn primary" type="button" id="xt-apply">ใช้ค่าที่แนะนำ</button>' : '<p class="muted small">ให้ผู้จัดการหรือเจ้าของกด "ใช้ค่าที่แนะนำ"</p>'}`;
      } else {
        status.textContent = 'ยกเลิกการทดสอบแล้ว';
        report.innerHTML = '';
      }
    },
  };
  Views.admin = Admin;

  // ------------------------------------------------------------------ boot

  function updateLangButton() {
    const btn = $('#lang-btn');
    if (!btn) return;
    // Shows the language you switch TO.
    btn.textContent = window.I18N.lang === 'th' ? 'EN' : 'TH';
    btn.setAttribute('aria-label', window.I18N.lang === 'th' ? 'Switch to English' : 'เปลี่ยนเป็นภาษาไทย');
  }

  function boot() {
    window.I18N.apply();
    updateLangButton();
    $('#lang-btn')?.addEventListener('click', () => {
      window.I18N.set(window.I18N.lang === 'th' ? 'en' : 'th');
      window.I18N.apply();
      updateLangButton();
      updateChrome();
      render();
    });
    window.addEventListener('hashchange', render);
    // The ready screen's "start now" (staff, or a player who skips the ready shot).
    $('#countdown')?.addEventListener('click', (ev) => {
      if (ev.target.closest('#ready-go')) send({ t: 'ready_go' });
      // Someone isn't ready after all (gun jammed, no gas): the paused screen has resume and stop.
      if (ev.target.closest('#ready-pause')) send({ t: 'pause' });
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && gameActive()) keepAwake(true);
    });
    document.addEventListener('pointerdown', () => Sound.unlock(), { once: true });
    document.addEventListener('pointerdown', () => {
      // Loads the music and hit sounds on the first tap (no-ops after that, or with sound off).
      Music.unlock();
      HitSound.preload();
    });
    updateChrome();
    render();
    hub.connect(onMessage, onStatus);
  }

  // The real range's public settings and games for ?demo=shop (the same reads the live
  // view makes). Without them the simulator runs on its sample prices and games.
  async function loadShop() {
    const db = String(window.TR_CLOUD?.dbUrl ?? '').replace(/\/$/, '');
    if (!db) return null;
    const get = async (path) => {
      const res = await fetch(`${db}/${path}.json`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`${path}: ${res.status}`);
      return res.json();
    };
    try {
      const [hello, games] = await Promise.all([get('live/hello'), get('games').catch(() => null)]);
      if (!hello) throw new Error('no live/hello');
      const list = Object.values(games ?? {})
        .filter((g) => g && typeof g.id === 'number' && Array.isArray(g.players))
        .sort((a, b) => a.id - b.id);
      return { hello, games: list };
    } catch (err) {
      console.warn('shop settings', err);
      toast(t('โหลดค่าของร้านไม่ได้ ใช้ค่าตัวอย่างแทน'), 'bad');
      return null;
    }
  }

  // On the public site the simulator opens only for a developer: someone signed in on
  // that site's admin page whose account has the "admin" role (the same check as
  // CloudAuth). The sign-in is the live view's (tr.cloudAdmin), read without the demo's
  // storage prefix. What the simulator reads is public anyway and it writes nothing:
  // this keeps customers who get hold of the link from playing a fake range.
  async function isDeveloper() {
    let s = null;
    try {
      s = JSON.parse(localStorage.getItem('tr.cloudAdmin') ?? 'null');
    } catch {
      /* no storage */
    }
    if (!s?.refresh) return false;
    try {
      const key = encodeURIComponent(window.TR_CLOUD.apiKey ?? '');
      const r = await CloudAuth.post(`https://securetoken.googleapis.com/v1/token?key=${key}`, {
        grant_type: 'refresh_token',
        refresh_token: s.refresh,
      });
      if (r.refresh_token && r.refresh_token !== s.refresh) {
        localStorage.setItem('tr.cloudAdmin', JSON.stringify({ ...s, refresh: r.refresh_token }));
      }
      const db = String(window.TR_CLOUD.dbUrl ?? '').replace(/\/$/, '');
      const res = await fetch(`${db}/roles/${encodeURIComponent(r.user_id)}.json?auth=${encodeURIComponent(r.id_token)}`, {
        cache: 'no-store',
      });
      return res.ok && (await res.json()) === 'admin';
    } catch (err) {
      console.warn('developer check', err);
      return false;
    }
  }

  function showDevOnly() {
    $('#tabbar').hidden = true;
    $('#view').innerHTML = `
      <section class="card stack" style="margin-top:24px;text-align:center">
        ${icon('lock')}
        <h2>${t('โหมดทดสอบสำหรับนักพัฒนาระบบเท่านั้น')}</h2>
        <p class="muted">${t('เข้าสู่ระบบด้วยบัญชีนักพัฒนาที่หน้าผู้ดูแลก่อน แล้วกด "เปิดโหมดทดสอบ" จากหน้านั้น')}</p>
        <a class="btn primary" href="./#admin">${t('ไปหน้าเข้าสู่ระบบ')}</a>
      </section>`;
  }

  if (DEMO) {
    const script = document.createElement('script');
    // Always fresh: a cached older demo.js against a newer app.js rejects new commands.
    script.src = `demo.js?v=${Date.now()}`;
    script.onload = async () => {
      if (PUBLIC_SITE && !(await isDeveloper())) return showDevOnly();
      hub = window.TargetRangeDemo.create({ toast, shop: SHOP_SIM ? await loadShop() : null });
      boot();
    };
    script.onerror = () => toast('โหลด demo.js ไม่ได้', 'bad');
    document.head.append(script);
  } else if (CLOUD) {
    // ?cloud=http://host:port points at another database (testing against a local mock).
    const override = QUERY.get('cloud') ?? '';
    hub = new CloudHub({ ...window.TR_CLOUD, ...(/^https?:\/\//.test(override) ? { dbUrl: override } : {}) });
    boot();
    CloudAuth.restore();
  } else {
    hub = new HubSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    boot();
    VersionLock.load();
  }
})();
