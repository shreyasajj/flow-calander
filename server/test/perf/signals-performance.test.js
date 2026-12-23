process.env.TZ = 'UTC';
// Performance of Phase 12b (docs/superpowers/plans/2026-12-20-phase-12b.md, B7, M3), by the CPU clock
// (the lowest of nine after one to warm up; a call under half a millisecond read in batches), judged
// against a yardstick read before and after (plan-corpus.js: not judged while the machine's speed
// changes or is past three times the quiet one). Each budget is 1.5 times the measurement, rounded up
// to two digits, and never over the plan's ceiling: a request that refreshes one key under 0.3 ms; one
// that changes a key and starts nothing under 0.5 ms; one that starts a day on the 200-task fixture
// within 1.05 times startMyDay by button on the same; a nudge pass with a presence row within 1.02
// times one without; the list of five rows under 0.2 ms. Run one file at a time (package.json "test:perf").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, startMyDay } from '../../src/scheduler.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { pass } from '../../src/nudge-store.js';
import { setChannelToken } from '../../src/nudge-channels.js';
import { takeSignals } from '../../src/signals-store.js';
import { listSignals } from '../../src/signals-read.js';
import { installGuard } from '../../src/autonomy.js';
import { GUARDS } from '../../src/journal.js';
import { scenario, ids, threadCpu, yardstick, judgeBudget, reportBudget } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const hours = (days, start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: days.includes(d), start, end }]));
const SETTINGS = { horizonDays: 30, workHours: hours(['mon', 'tue', 'wed', 'thu', 'fri'], '09:00', '17:00'), personalHours: hours(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], '18:00', '22:00') };
const NOTIFY = { homeAssistant: { enabled: true, url: 'http://ha.lan:8123', service: 'mobile_app_x', titles: true }, speaker: { enabled: true, entity: 'assist_satellite.kitchen', tts: '' } };

/**
 * M3, the highest of three runs' lowest readings at the quiet yardstick (1.9 ms), each budget 1.5 times
 * it, rounded up to two digits, under the plan's ceiling. The two ratios are judged at the plan's
 * ceilings (a start 1.003 to 1.016 times the button's, 58 ms; a pass with presence 0.990 to 1.006
 * times one without, 30 ms: 1.5 times a ratio near 1 would allow a doubling, and the noise between two
 * readings of the same pass is about 1%).
 */
const BUDGET = {
  refresh: 0.09, // a request that refreshes one key, ms (measured 0.055; ceiling 0.3)
  change: 0.09, // a request that changes a key and starts nothing, ms (measured 0.055; ceiling 0.5)
  list: 0.02, // GET /api/signals with five rows, ms (measured 0.011; ceiling 0.2)
};
/** The plan's ceilings. */
const CEILING = { refresh: 0.3, change: 0.5, start: 1.05, pass: 1.02, list: 0.2 };

/** The lowest of `runs` readings of each of `fns`, taken in turn after one of each to warm up; `prepare` runs untimed before each. → [ms…] */
function inTurn(fns, { runs = 9, prepare = () => {} } = {}) {
  for (const fn of fns) {
    prepare();
    fn();
  }
  const lowest = fns.map(() => Infinity);
  for (let i = 0; i < runs; i++) {
    fns.forEach((fn, k) => {
      prepare();
      const started = threadCpu();
      fn();
      lowest[k] = Math.min(lowest[k], threadCpu() - started);
    });
  }
  return lowest;
}

/** The 200-task fixture of the nudges' budget, day shape on, the channel and the speaker set; at 7:30 on a weekday, the day not started. */
function fixture() {
  const input = scenario(1, { tasks: 200, events: 60, horizonDays: 30, with: { hard: 0.5 } });
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: true } }, { now: 0 });
  applyHours(db, 'work', SETTINGS.workHours, { now: 0, makeId: ids('w') });
  applyHours(db, 'personal', SETTINGS.personalHours, { now: 0, makeId: ids('w') });
  const insertTask = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, earliest_start_ts, created_at)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @deadline_kind, @earliest_start_ts, @created_at)`);
  const insertEvent = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, all_day, created_at, travel_before_minutes, travel_set) VALUES (@id, @title, @start_ts, @end_ts, 0, 1, 20, 1)');
  for (const t of input.tasks) insertTask.run({ title: t.id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, earliest_start_ts: null, created_at: 1, ...t, deadline_kind: t.deadline_kind ?? 'soft' });
  for (const e of input.events) insertEvent.run({ id: e.id, title: e.title, start_ts: e.start_ts, end_ts: e.end_ts });
  const day = new Date(input.now);
  const now = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 7, 30);
  const deps = { getSettings: () => ({ ...SETTINGS, notify: NOTIFY }), refreshSeries: () => 0, makeId: ids('id'), emit: () => {}, actor: 'user', fetch: () => { throw new Error('no request'); } };
  setChannelToken(db, 0, 'made-up-token');
  replan(db, 'test', now - H, deps, { inputsChanged: true });
  pass(db, now - H, deps);
  // The night, heard long before: each device key as it is at night (so that a change is a change).
  takeSignals(db, now - 6 * H, deps, { signals: [{ key: 'bed.occupied', value: 'on' }, { key: 'computer.active', value: 'off' }, { key: 'phone.charging', value: 'on' }, { key: 'phone.active', value: 'off' }] }, { source: 'session' });
  return { db, deps, now };
}

/** A fresh copy of a database (with its guard), untimed; `close()` also takes its guard away. */
function copyOf(db, deps) {
  const c = new Database(db.serialize());
  const guard = installGuard(c, deps);
  const close = c.close.bind(c);
  c.close = () => {
    GUARDS.splice(GUARDS.indexOf(guard), 1);
    return close();
  };
  return c;
}

const judged = (t, what, ms, budget, before, after) => reportBudget(t, what, { lowest: ms, median: ms }, judgeBudget({ ms, budget: (scale) => budget * scale, yardstick: [before, after] }));

test('a request that refreshes one key, and one that changes a key and starts nothing, are within their budgets', (t) => {
  const { db, deps, now } = fixture();
  let at = now;
  const BATCH = 100;
  const refresh = () => {
    for (let i = 0; i < BATCH; i++) takeSignals(db, now, deps, { signals: [{ key: 'presence.home', value: 'home', observed_at: (at += 1) - 10 * MIN }] }, { source: 'session' });
  };
  let value = 'home';
  const change = () => {
    for (let i = 0; i < BATCH; i++) {
      value = value === 'home' ? 'away' : 'home';
      takeSignals(db, now, deps, { signals: [{ key: 'presence.home', value, observed_at: (at += 1) - 10 * MIN }] }, { source: 'session' });
    }
  };
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM day_state').get().n, 0);
  const before = yardstick();
  const [r, c] = inTurn([refresh, change]).map((ms) => ms / BATCH);
  const after = yardstick();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM day_state').get().n, 0, 'nothing started');
  console.log(`signals: a refresh ${r.toFixed(4)} ms, a change ${c.toFixed(4)} ms (lowest of nine batches of ${BATCH})`);
  judged(t, 'a request that refreshes one key', r, BUDGET.refresh ?? CEILING.refresh, before, after);
  judged(t, 'a request that changes a key and starts nothing', c, BUDGET.change ?? CEILING.change, before, after);
});

test('a request that starts a day on the 200-task fixture is within 1.05 times startMyDay by button on the same', (t) => {
  const { db, deps, now } = fixture();
  let copy;
  const prepare = () => {
    copy?.close();
    copy = copyOf(db, deps);
  };
  const body = { signals: [{ key: 'bed.occupied', value: 'off', observed_at: now - 4 * MIN }, { key: 'computer.active', value: 'on', observed_at: now - MIN }] };
  const bySignals = () => {
    takeSignals(copy, now, deps, body, { source: 'session' });
    assert.equal(copy.prepare('SELECT start_source FROM day_state').get().start_source, 'signals');
  };
  const byButton = () => startMyDay(copy, now, deps, { at: now - MIN, source: 'button' });
  const before = yardstick();
  const [s, b] = inTurn([bySignals, byButton], { prepare });
  const after = yardstick();
  copy.close();
  console.log(`signals: a start ${s.toFixed(2)} ms, the button's ${b.toFixed(2)} ms, ${(s / b).toFixed(3)} times`);
  judged(t, `a start by two devices (the button's ${b.toFixed(2)} ms, ${(s / b).toFixed(3)} times)`, s, (BUDGET.start ?? CEILING.start) * b, before, after);
});

test('a nudge pass with a presence row is within 1.02 times one without', (t) => {
  const { db, deps, now } = fixture();
  const away = copyOf(db, deps);
  takeSignals(away, now, deps, { signals: [{ key: 'presence.home', value: 'away' }] }, { source: 'session' });
  const plain = copyOf(db, deps);
  const before = yardstick();
  const [w, o] = inTurn([() => pass(away, now + 30 * MIN, deps), () => pass(plain, now + 30 * MIN, deps)]);
  const after = yardstick();
  away.close();
  plain.close();
  console.log(`signals: a pass with presence ${w.toFixed(2)} ms, without ${o.toFixed(2)} ms, ${(w / o).toFixed(3)} times`);
  judged(t, `a pass with presence (without: ${o.toFixed(2)} ms, ${(w / o).toFixed(3)} times)`, w, (BUDGET.pass ?? CEILING.pass) * o, before, after);
});

test('the list of five rows is within its budget', (t) => {
  const { db, deps, now } = fixture();
  takeSignals(db, now, deps, { signals: [{ key: 'presence.home', value: 'home' }] }, { source: 'session' });
  assert.equal(listSignals(db, now).readings.length, 5);
  const BATCH = 100;
  const before = yardstick();
  const [l] = inTurn([() => {
    for (let i = 0; i < BATCH; i++) listSignals(db, now);
  }]).map((ms) => ms / BATCH);
  const after = yardstick();
  console.log(`signals: the list of five ${l.toFixed(4)} ms`);
  judged(t, 'the list of five rows', l, BUDGET.list ?? CEILING.list, before, after);
});
