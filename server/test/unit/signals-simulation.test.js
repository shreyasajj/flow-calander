process.env.TZ = 'UTC'; // The simulated weeks are written on the UTC clock.
// Unit: six weeks of mornings, simulated (docs/superpowers/plans/2026-12-20-phase-12b.md, B6, W1 to
// W7). An in-memory database, day shape on, the real store (takeSignals, judgeStart), scheduler, day
// start, undo and nudge pass, the tick's jobs in their order, the test's own clock, a seeded owner and
// a seeded house. Eight worlds: none, each one, each two and all three of bed, phone and computer
// wired. The owner wakes between 6:30 and 12:00 (the profile's night ends at 7:00); each wired device
// fires 0 to 25 minutes after. Twice a week the phone is picked up in the night; twice a week Home
// Assistant sends every state again (a replay); once a week after a night down, with the restart's
// time; one day a week nothing is sent; presence flaps daily and the owner is out from noon twice a
// week; once a week the laptop and the phone at 3 PM on a day not started; once a week a sensor's
// start is undone; once a week "good morning" an hour after one. Beside each world runs its twin, fed
// no reading at all, whose owner starts by button at the instants the world was started by readings
// (and undoes as the world's owner does). On the week's "good morning" day the twin's start at that
// instant is the same act as the world's (startMyDay, source signals, by the system, under its class),
// fed no reading, so that the owner's word replaces it in both: a button's start is never replaced, and
// an undo then a start gives back the plan before (it is not a replace). The test knows what it generated:
// that is its judge (the ledger computes the waking hours and pairs itself; it calls no rule of
// signals.js). SIM_WEEKS and SIM_WORLDS shorten it while building.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { reuseStatements } from '../support/statements.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, replanIfDue, startMyDay } from '../../src/scheduler.js';
import { writeProfile } from '../../src/profile.js';
import { applyHours } from '../../src/day-profiles.js';
import { tickNudges } from '../../src/nudge-store.js';
import { takeSignals, pruneSignals } from '../../src/signals-store.js';
import { undo } from '../../src/undo.js';
import { installGuard } from '../../src/autonomy.js';
import { GUARDS } from '../../src/journal.js';
import { seeded } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 7 January 2030, 00:00 UTC. */
const START = Date.UTC(2030, 0, 7);
const WEEKS = Number(process.env.SIM_WEEKS ?? 6);
const DAYS = WEEKS * 7;
const TICK = 15 * MIN;
/** The profile: to bed at 23:00 for eight hours; the night ends at 7:00; the day rolls over at 4:00. */
const BEDTIME = 23 * 60;
const SLEEP = 480;
const ROLLOVER = 4 * H;
/** The ledger's own waking hours, written out: 5:30 to 13:00 of the day's date. */
const WAKE_FROM = 5.5 * H;
const WAKE_TO = 13 * H;
const AGREE = 20 * MIN;
/** A reading is believed 12 hours and kept a week after; the hourly job deletes it on the hour. */
const PRUNED_AFTER = 12 * H + 7 * DAY;
/** Each device's keys, the value of each in the night and once up. */
const DEVICES = {
  bed: [['bed.occupied', 'on', 'off']],
  phone: [['phone.charging', 'on', 'off'], ['phone.active', 'off', 'on']],
  computer: [['computer.active', 'off', 'on']],
};
const WORLDS = [[], ['bed'], ['phone'], ['computer'], ['bed', 'phone'], ['bed', 'computer'], ['phone', 'computer'], ['bed', 'phone', 'computer']]
  .slice(0, Number(process.env.SIM_WORLDS ?? 8));
const OPEN = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '06:00', end: '22:00' }]));
const at = (d, ms) => START + d * DAY + ms;
const dayName = (d) => new Date(at(d, 0)).toISOString().slice(0, 10);

/** One database: day shape on, open hours, the owner's work. The world's and its twin's are built alike. */
function house(seed) {
  const db = reuseStatements(new Database(':memory:'));
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: true, 'sleep.bedtime_minute': BEDTIME, 'sleep.minutes': SLEEP } }, { now: 0 });
  let n = 0;
  const deps = { getSettings: () => ({ horizonDays: 7, workHours: OPEN, personalHours: OPEN }), refreshSeries: () => 0, makeId: () => `id${String(++n).padStart(7, '0')}`, emit: () => {}, actor: 'user' };
  applyHours(db, 'work', OPEN, { now: 0, makeId: deps.makeId });
  applyHours(db, 'personal', OPEN, { now: 0, makeId: deps.makeId });
  const r = seeded(seed);
  const task = db.prepare('INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, created_at) VALUES (?, ?, ?, ?, 30, ?, ?, 1)');
  task.run('long', 'Quarterly report', 'work', 3000, null, 'soft');
  task.run('garden', 'Garden', 'personal', 1200, null, 'soft');
  for (let w = 0; w < WEEKS; w++) {
    for (let k = 0; k < 3; k++) task.run(`w${w}t${k}`, `Week ${w} task ${k}`, k ? 'work' : 'personal', 60 + 30 * Math.floor(r() * 6), at(w * 7 + 2 + k, 17 * H), k === 1 ? 'hard' : 'soft');
  }
  const event = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES (?, ?, ?, ?, 1)');
  for (let d = 0; d < DAYS; d++) if (d % 7 < 5) event.run(`standup${d}`, 'Standup', at(d, 14 * H), at(d, 14 * H + 15 * MIN));
  const guard = installGuard(db, deps);
  replan(db, 'test', START, deps, { inputsChanged: true });
  return {
    db,
    deps,
    tick(now) {
      replanIfDue(db, now, deps);
      tickNudges(db, now, deps, { log: () => {} });
      if (now % H === 0) pruneSignals(db, now);
    },
    blocks: () => db.prepare('SELECT task_id, start_ts, end_ts FROM schedule_blocks ORDER BY start_ts, task_id').all(),
    nudges: () => db.prepare('SELECT kind, subject_id, fact, level, due_at, status, quiet FROM nudges ORDER BY key').all(),
    started: (day) => db.prepare('SELECT started_at, start_source FROM day_state WHERE day = ?').get(day) ?? null,
    sounding: (from, to) => db.prepare("SELECT COUNT(*) AS n FROM nudge_deliveries d JOIN nudges n ON n.id = d.nudge_id WHERE n.quiet = 0 AND d.status = 'sent' AND d.sent_at >= ? AND d.sent_at < ?").get(from, to).n,
    startLine: (day) => db.prepare(`SELECT j.id, j.actor, j.undone_at FROM journal j JOIN journal_changes c ON c.entry_id = j.id
      WHERE j.verb = 'day.start' AND c.tbl = 'day_state' AND c.row_id = ? ORDER BY j.ts DESC, j.rowid DESC LIMIT 1`).get(day),
    close() {
      GUARDS.splice(GUARDS.indexOf(guard), 1);
      db.close();
    },
  };
}

/** The week's special days, seeded: a different weekday for each. */
function weekPlan(r) {
  const days = [0, 1, 2, 3, 4, 5, 6].sort(() => r() - 0.5);
  return { silent: days[0], pm: days[1], down: days[2], undo: days[3], morning: days[4], replay: [days[5], days[6]], night: [days[0], days[3]], out: [days[1], days[4]] };
}

/** One world beside its twin over the weeks. → the ledger's findings */
function simulate(index, wired, { weekend = false } = {}) {
  const seed = 1000 + index;
  const r = seeded(seed);
  const world = house(seed);
  const twin = house(seed);
  const keys = wired.flatMap((d) => DEVICES[d].map(([key, night, up]) => ({ key, device: d, night, up })));
  /** The ledger of what the house sent: per key, its value and when it was last heard. */
  const heard = new Map();
  let gmDay = false;
  const found = { mornings: [], starts: [], violations: [], w4: [], w7: [], silentChecked: 0, sg2: 0, w6: [], refused: 0 };
  const send = (now, entries) => {
    const sent = entries.map((e) => ({ observed_at: now, ...e }));
    const before = world.started(dayOf(now));
    takeSignals(world.db, now, world.deps, { signals: sent }, { source: 'token:sim' });
    for (const e of sent) {
      const was = heard.get(e.key);
      if (!was || e.observed_at > was.observed) heard.set(e.key, { value: e.value, observed: e.observed_at });
    }
    const after = world.started(dayOf(now));
    if (!before && after?.start_source === 'signals') {
      // The twin's owner starts by button at the same instant; SG2 is read right away and after the next pass.
      const by = gmDay ? { source: 'signals', actor: 'system', policy: 'day.start_signals' } : { source: 'button' };
      startMyDay(twin.db, now, twin.deps, { at: after.started_at, ...by });
      found.starts.push({ day: dayOf(now), at: after.started_at, now });
      compare(`start ${dayOf(now)}`);
      found.sg2 += 1;
    }
  };
  const dayOf = (now) => new Date(now - ROLLOVER).toISOString().slice(0, 10);
  const compare = (what) => {
    assert.deepEqual(world.blocks(), twin.blocks(), `${wired.join('+') || 'none'} ${what}: blocks`);
    assert.deepEqual(world.nudges(), twin.nudges(), `${wired.join('+') || 'none'} ${what}: nudges`);
  };
  const owner = (now, source = 'voice') => {
    startMyDay(world.db, now, world.deps, { source });
    startMyDay(twin.db, now, twin.deps, { source });
  };

  // All night before the first day: every wired device as it is at night (first readings).
  if (keys.length) send(START, keys.map(({ key, night }) => ({ key, value: night })));
  let clock = START;
  const runTo = (until) => {
    for (let t = Math.ceil((clock + 1) / TICK) * TICK; t <= until; t += TICK) {
      world.tick(t);
      twin.tick(t);
    }
    clock = Math.max(clock, until);
  };

  let week = null;
  for (let d = 0; d < DAYS; d++) {
    if (d % 7 === 0) week = weekPlan(r);
    const dow = d % 7;
    const name = dayName(d);
    const wake = at(d, 6.5 * H + Math.floor(r() * 66) * 5 * MIN);
    // A weekend with the computer untouched (`weekend`): on Saturday and Sunday nothing is heard of it.
    const untouched = (key) => weekend && key === 'computer.active' && (dow === 5 || dow === 6);
    const fires = keys.map((k, i) => ({ ...k, t: wake + Math.floor(r() * 26) * MIN + (k.device === 'phone' ? i % 2 : 0) * MIN })).filter((f) => !untouched(f.key));
    gmDay = dow === week.morning;
    const kind = dow === week.silent ? 'silent' : dow === week.pm ? 'pm' : dow === week.down ? 'down' : 'morning';
    const timeline = [];
    // The night phone, twice a week: unplugged and in use for ten minutes between 2 and 4.
    if (week.night.includes(dow) && wired.includes('phone') && kind !== 'silent') {
      const t = at(d, 2 * H + Math.floor(r() * 24) * 5 * MIN);
      timeline.push([t, [{ key: 'phone.charging', value: 'off' }]], [t + 2 * MIN, [{ key: 'phone.active', value: 'on' }]]);
      timeline.push([t + 12 * MIN, [{ key: 'phone.active', value: 'off' }]], [t + 13 * MIN, [{ key: 'phone.charging', value: 'on' }]]);
    }
    const restart = kind === 'down' ? wake + 40 * MIN + Math.floor(r() * 10) * 5 * MIN : null;
    if (kind === 'morning') for (const f of fires) timeline.push([f.t, [{ key: f.key, value: f.up }]]);
    if (kind === 'down' && keys.length) timeline.push([restart, [...keys.map((k) => ({ key: k.key, value: k.up })), { key: 'presence.home', value: 'home' }]]);
    if (kind === 'pm') {
      for (const k of keys.filter((x) => ['computer.active', 'phone.charging'].includes(x.key))) timeline.push([at(d, 15 * H) + (k.device === 'phone' ? 2 : 0) * MIN, [{ key: k.key, value: k.up }]]);
    }
    // A replay at noon: every state as last heard, with the time it was heard.
    if (week.replay.includes(dow) && kind !== 'silent') timeline.push([at(d, 12 * H), 'replay']);
    // Presence: a flap of a few minutes, and out from noon to the evening twice a week.
    if (kind !== 'silent') {
      const f = at(d, 9 * H + Math.floor(r() * 140) * 5 * MIN);
      timeline.push([f, [{ key: 'presence.home', value: 'away' }]], [f + (3 + Math.floor(r() * 6)) * MIN, [{ key: 'presence.home', value: 'home' }]]);
      if (week.out.includes(dow)) timeline.push([at(d, 12 * H + 5 * MIN), [{ key: 'presence.home', value: 'away' }]], [at(d, 18 * H + 5 * MIN), [{ key: 'presence.home', value: 'home' }]]);
      // The evening: every wired device back as it is at night.
      if (keys.length) timeline.push([at(d, 22 * H + 30 * MIN), keys.map(({ key, night }) => ({ key, value: night }))]);
    }
    if (weekend) {
      for (const entry of timeline) if (Array.isArray(entry[1])) entry[1] = entry[1].filter((e) => !untouched(e.key));
      for (let i = timeline.length - 1; i >= 0; i--) if (Array.isArray(timeline[i][1]) && !timeline[i][1].length) timeline.splice(i, 1);
    }
    timeline.sort((a, b) => a[0] - b[0]);

    // What the ledger expects this morning: the earliest pair of different devices within 20 minutes,
    // each a change of a reading still kept (one deleted after a silent day makes a first reading).
    const known = new Map(heard);
    const before = (key, t) => {
      let last = known.get(key) ?? null;
      for (const [when, what] of timeline) {
        if (when >= t || !Array.isArray(what)) continue;
        for (const e of what) if (e.key === key && (!last || when >= last.observed)) last = { value: e.value, observed: when };
      }
      return last;
    };
    const changes = fires.filter((f) => {
      const last = before(f.key, f.t);
      return last && last.value !== f.up;
    });
    const evidence = changes.filter((f) => f.t < Math.ceil((before(f.key, f.t).observed + PRUNED_AFTER) / H) * H);
    const pairOf = (list) => {
      let best = null;
      for (const a of list) for (const b of list) {
        if (a.device === b.device || Math.abs(a.t - b.t) > AGREE) continue;
        const later = Math.max(a.t, b.t);
        if (!best || later < best) best = later;
      }
      return best;
    };
    const pair = pairOf(evidence);
    // The pair the owner made, whatever was pruned: a morning lost to the prune is one with this pair and no other.
    const made = pairOf(changes);
    const inside = (t) => t >= at(d, WAKE_FROM) && t <= at(d, WAKE_TO);
    const morning = { world: index, day: name, kind, wake, devices: wired.length, pair: kind === 'morning' ? pair : null, inside: kind === 'morning' && pair !== null && inside(pair),
      made: kind === 'morning' && made !== null && inside(made) };

    // The owner's own start: 45 minutes after waking unless the day is started; at 3:30 PM on the day of the 3 PM pair.
    const ownerAt = kind === 'pm' ? at(d, 15.5 * H) : wake + 45 * MIN;
    let ownerDone = false;
    let undone = false;
    let saidMorning = false;
    const events = [...timeline];
    events.push([ownerAt, 'owner']);
    events.sort((a, b) => a[0] - b[0]);
    for (let i = 0; i < events.length; i++) {
      const [t, what] = events[i];
      runTo(t);
      if (what === 'owner') {
        const s = world.started(name);
        if (!s) owner(t);
        ownerDone = true;
      } else if (what === 'replay') {
        const entries = [...heard.entries()].filter(([key]) => !untouched(key)).map(([key, h]) => ({ key, value: h.value, observed_at: h.observed }));
        if (entries.length) send(t, entries);
      } else {
        send(t, what);
      }
      // A sensor's start: undone ten minutes on, once a week, with a second pair an hour on; or "good morning" an hour on, once a week.
      const s = world.started(name);
      if (s?.start_source === 'signals' && !undone && !saidMorning) {
        if (dow === week.undo) {
          undone = true;
          const later = s.started_at + 10 * MIN;
          runTo(Math.max(later, t));
          const line = world.startLine(name);
          undo(world.db, line.id, clock, world.deps);
          undo(twin.db, twin.startLine(name).id, clock, twin.deps);
          const again = clock + 50 * MIN;
          const two = keys.filter((k) => ['phone.active', 'computer.active', 'bed.occupied'].includes(k.key));
          for (const [j, k] of two.entries()) events.push([again + j * 2 * MIN, [{ key: k.key, value: k.night }]], [again + 5 * MIN + j * 2 * MIN, [{ key: k.key, value: k.up }]]);
          events.push([again + 30 * MIN, 'owner']);
          events.sort((a, b) => a[0] - b[0]);
        } else if (dow === week.morning) {
          saidMorning = true;
          runTo(Math.max(s.started_at + 60 * MIN, t));
          // Both owners say good morning: each replaces the system's start.
          startMyDay(world.db, clock, world.deps, { source: 'voice' });
          startMyDay(twin.db, clock, twin.deps, { source: 'voice' });
        }
      }
    }
    if (!ownerDone && !world.started(name)) owner(Math.max(clock, ownerAt));
    runTo(at(d + 1, ROLLOVER - TICK));
    // The day is over: the world and its twin are alike, whoever started it (SG1, SG2).
    compare(`end of ${name}`);
    if (kind === 'silent' || wired.length < 2) found.silentChecked += 1;
    const ws = world.started(name);
    const ts = twin.started(name);
    assert.equal(ws?.started_at, ts?.started_at, `${name}: started at the same instant as the twin`);
    // W6: sounding deliveries per day equal the twin's.
    const span = [at(d, ROLLOVER), at(d + 1, ROLLOVER)];
    if (world.sounding(...span) !== twin.sounding(...span)) found.w6.push(name);
    // The ledger's judgement of the day.
    const sensor = found.starts.find((x) => x.day === name);
    morning.started = sensor?.at ?? null;
    morning.final = ws;
    if (sensor) {
      const fromPair = morning.inside && sensor.at === pair;
      const fromRestart = kind === 'down' && sensor.at === restart;
      if (!fromPair && !fromRestart) found.violations.push(`W2 ${wired.join('+')} ${name} ${kind}: a start at ${new Date(sensor.at).toISOString()}`);
      if (fromRestart) found.w7.push({ day: name, at: sensor.at, inside: inside(sensor.at) });
      if (!inside(sensor.at)) found.violations.push(`W1 ${name}: a start outside the waking hours`);
    }
    if (kind === 'morning' && morning.inside && !sensor) found.violations.push(`W1 ${wired.join('+')} ${name}: two devices agreed at ${new Date(pair).toISOString()} and nothing started`);
    if (undone && found.starts.filter((x) => x.day === name).length > 1) found.violations.push(`W4 ${name}: started again after the undo`);
    if (undone) found.w4.push({ day: name, kind: 'undo', final: ws?.start_source });
    if (saidMorning) {
      found.w4.push({ day: name, kind: 'good morning', final: ws?.start_source });
      if (ws?.start_source !== 'voice') found.violations.push(`W4 ${name}: good morning did not make the row the owner's`);
    }
    if ((kind === 'silent' || wired.length < 2) && ws?.start_source !== 'voice') found.violations.push(`W3 ${wired.join('+') || 'none'} ${name}: started by ${ws?.start_source}`);
    found.mornings.push(morning);
  }
  world.close();
  twin.close();
  return found;
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};

test('six simulated weeks: two devices start the day, a phone alone never does (W1 to W7)', () => {
  const all = WORLDS.map((wired, i) => simulate(i, wired));
  const violations = all.flatMap((f) => f.violations);
  const mornings = all.flatMap((f) => f.mornings);
  const two = mornings.filter((m) => m.devices >= 2 && m.kind === 'morning');
  const self = two.filter((m) => m.started !== null && m.started === m.pair);
  const distance = self.map((m) => (m.started - m.wake) / MIN);
  const w7 = all.flatMap((f) => f.w7);
  const w6 = all.flatMap((f) => f.w6);
  const figures = {
    worlds: WORLDS.length, days: DAYS, sensor_starts: all.reduce((n, f) => n + f.starts.length, 0), sg2_compared: all.reduce((n, f) => n + f.sg2, 0),
    two_device_mornings: two.length, started_by_itself: self.length, share: two.length ? Math.round((1000 * self.length) / two.length) / 10 : null,
    pair_outside_20_min: two.filter((m) => m.pair === null).length, minutes_from_waking: { median: median(distance), worst: distance.length ? Math.max(...distance) : null },
    w7_starts: w7.length, w7_inside: w7.filter((x) => x.inside).length, w4: all.flatMap((f) => f.w4).length, days_compared_with_no_sensor: all.reduce((n, f) => n + f.silentChecked, 0), w6_days_differing: w6.length,
  };
  console.log(`M2 ${JSON.stringify(figures)}`);
  assert.deepEqual(violations, []);
  assert.deepEqual(w6, [], 'W6: sounding deliveries per day equal the twin\'s');
  // Not trivial.
  assert.ok(figures.sensor_starts >= 60 * WEEKS / 6, `${figures.sensor_starts} sensor starts`);
  assert.ok(figures.w4 >= 2 * WEEKS * (WORLDS.length > 4 ? 2 : 0) || WORLDS.length < 5);
  assert.ok(figures.w7_starts >= 1 || WORLDS.length < 5);
});

test('a weekend with the computer untouched: Monday\'s pair still starts the day', () => {
  // The computer is put to sleep on Friday evening and nothing is heard of it until Monday morning. A
  // morning lost is one where the owner made a pair inside the waking hours (bed or phone, and the
  // computer's change) and nothing started.
  const worlds = [['bed', 'computer'], ['phone', 'computer']];
  const all = worlds.map((wired, i) => simulate(100 + i, wired, { weekend: true }));
  const mondays = all.flatMap((f) => f.mornings).filter((m) => new Date(`${m.day}T12:00:00Z`).getUTCDay() === 1 && m.day !== dayName(0));
  const made = mondays.filter((m) => m.made);
  const lost = made.filter((m) => m.started === null);
  console.log(`a weekend with the computer untouched: Mondays ${mondays.length}, with a pair made ${made.length}, lost ${lost.length}: ${lost.map((m) => m.day).join(', ')}`);
  assert.deepEqual(all.flatMap((f) => f.violations), []);
  assert.ok(made.length >= 4, `${made.length} Mondays with a pair made`);
  assert.equal(lost.length, 0, `${lost.length} Mondays lost`);
});
