process.env.TZ = 'UTC';
// Unit: readings as a store (src/signals-store.js, src/signals-read.js; Phase 12b), on an in-memory
// database: a request stored whole or not at all, dry, the hourly prune, what the reader gives to what
// acts, and what these modules may import.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { takeSignals, pruneSignals, SignalError, doubtSignal, clearSignals } from '../../src/signals-store.js';
import { writeProfile } from '../../src/profile.js';
import { applyHours } from '../../src/day-profiles.js';
import { replan, startMyDay } from '../../src/scheduler.js';
import { readPlan } from '../../src/plan-store.js';
import { installGuard } from '../../src/autonomy.js';
import { GUARDS } from '../../src/journal.js';
import { undo } from '../../src/undo.js';
import { ids } from '../support/plan-corpus.js';
import { readSignals, freshOf, awayNow, signalsStatus, listSignals, readingOf } from '../../src/signals-read.js';
import { SIGNAL_TTL_MS, KEPT_AFTER_MS, AGREE_MS, startedWords, evidenceOf, startFrom } from '../../src/signals.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const NOW = Date.UTC(2030, 0, 7, 7, 30);
const SRC = { source: 'token:t1' };

function fresh() {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  return db;
}
const rows = (db) => db.prepare('SELECT * FROM signals ORDER BY key').all();
const put = (db, key, value, fields = {}) => {
  const r = { since: NOW - H, observed_at: NOW - H, received_at: NOW - H, expires_at: NOW - H + SIGNAL_TTL_MS, source: 'token:t1', changed: 0, doubted: 0, ...fields };
  db.prepare('INSERT INTO signals (key, value, since, observed_at, received_at, expires_at, source, changed, doubted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(key, value, r.since, r.observed_at, r.received_at, r.expires_at, r.source, r.changed, r.doubted);
};

test('a request is stored whole or not at all', () => {
  const db = fresh();
  put(db, 'presence.home', 'home');
  const before = rows(db);
  for (const body of [
    { signals: [{ key: 'bed.occupied', value: 'off' }, { key: 'motion.home', value: 'on' }] },
    { signals: [{ key: 'bed.occupied', value: 'off' }, { key: 'presence.home', value: 'on' }] },
    { signals: [{ key: 'bed.occupied', value: 'off', observed_at: 1893916800 }] },
    { signals: [{ key: 'bed.occupied', value: 'off' }], extra: true },
    { signals: [] },
    null,
  ]) {
    assert.throws(() => takeSignals(db, NOW, {}, body, SRC), (e) => e instanceof SignalError && e.status === 400 && e.code === 'invalid_request' && Object.keys(e.fields).length > 0, JSON.stringify(body));
    assert.deepEqual(rows(db), before, JSON.stringify(body));
  }
  // One that is accepted: every entry, in one go; one too far ahead is ignored and counted so.
  const r = takeSignals(db, NOW, {}, { signals: [
    { key: 'presence.home', value: 'away', observed_at: NOW - MIN },
    { key: 'bed.occupied', value: 'off' },
    { key: 'computer.active', value: 'on', observed_at: NOW + 3 * MIN },
  ] }, SRC);
  assert.deepEqual(r, { ok: true, accepted: 2, ignored: 1 });
  assert.deepEqual(rows(db).map((x) => [x.key, x.value, x.since, x.changed, x.source]), [
    ['bed.occupied', 'off', NOW, 0, 'token:t1'],
    ['presence.home', 'away', NOW - MIN, 1, 'token:t1'],
  ]);
  // The same again: a replay of the dated one, a refresh of the undated one.
  assert.deepEqual(takeSignals(db, NOW + MIN, {}, { signals: [{ key: 'presence.home', value: 'away', observed_at: NOW - MIN }, { key: 'bed.occupied', value: 'off' }] }, { source: 'session' }),
    { ok: true, accepted: 1, ignored: 1 });
  assert.deepEqual(rows(db).map((x) => [x.key, x.observed_at, x.since, x.source]), [['bed.occupied', NOW + MIN, NOW, 'session'], ['presence.home', NOW - MIN, NOW - MIN, 'token:t1']]);
});

test('dry stores nothing and counts the same', () => {
  const body = { signals: [
    { key: 'presence.home', value: 'away', observed_at: NOW - 2 * H },
    { key: 'bed.occupied', value: 'off' },
    { key: 'phone.active', value: 'on', observed_at: NOW + 5 * MIN },
  ] };
  const db = fresh();
  put(db, 'presence.home', 'home');
  const before = rows(db);
  const dry = takeSignals(db, NOW, {}, { ...body, dry: true }, SRC);
  assert.deepEqual(dry, { ok: true, accepted: 1, ignored: 2, dry: true });
  assert.deepEqual(rows(db), before, 'nothing stored');
  assert.deepEqual(takeSignals(db, NOW, {}, body, SRC), { ok: true, accepted: 1, ignored: 2 });
  assert.notDeepEqual(rows(db), before);
  // dry: false is a request like any. An hour on, the reading that was ahead is no longer ahead.
  const later = { ...body, dry: false };
  assert.deepEqual(takeSignals(db, NOW + H, {}, { ...later, dry: true }, SRC), { ok: true, accepted: 2, ignored: 1, dry: true });
  assert.deepEqual(takeSignals(db, NOW + H, {}, later, SRC), { ok: true, accepted: 2, ignored: 1 });
});

test('pruned a week after expiry, not before', () => {
  const db = fresh();
  put(db, 'presence.home', 'away', { expires_at: NOW });
  put(db, 'bed.occupied', 'on', { expires_at: NOW + 1 });
  assert.equal(pruneSignals(db, NOW + KEPT_AFTER_MS - 1), 0);
  assert.equal(rows(db).length, 2);
  assert.equal(pruneSignals(db, NOW + KEPT_AFTER_MS), 1);
  assert.deepEqual(rows(db).map((r) => r.key), ['bed.occupied']);
  assert.equal(pruneSignals(db, NOW + KEPT_AFTER_MS + 1), 1);
  assert.deepEqual(rows(db), []);
});

test('the reader gives only fresh rows to what acts', () => {
  const db = fresh();
  assert.deepEqual([readSignals(db), freshOf(db, NOW), awayNow(db, NOW), signalsStatus(db, NOW)], [[], [], false, { fresh: 0, stale: 0 }]);
  put(db, 'presence.home', 'away', { expires_at: NOW + H });
  put(db, 'bed.occupied', 'off', { expires_at: NOW });
  put(db, 'computer.active', 'on', { doubted: 1 });
  put(db, 'phone.active', 'on');
  // In the table's key order, whatever the order written.
  assert.deepEqual(readSignals(db).map((r) => r.key), ['presence.home', 'bed.occupied', 'phone.active', 'computer.active']);
  assert.deepEqual(freshOf(db, NOW).map((r) => r.key), ['presence.home', 'phone.active']);
  assert.equal(awayNow(db, NOW), true);
  assert.deepEqual(signalsStatus(db, NOW), { fresh: 2, stale: 2 });
  // Away and expired, or away and doubted, is not away; home is not away.
  assert.equal(awayNow(db, NOW + H), false);
  db.prepare("UPDATE signals SET doubted = 1 WHERE key = 'presence.home'").run();
  assert.equal(awayNow(db, NOW), false);
  db.prepare("UPDATE signals SET doubted = 0, value = 'home' WHERE key = 'presence.home'").run();
  assert.equal(awayNow(db, NOW), false);
  // A row of a key not in the list (written by hand) is never read.
  db.prepare("INSERT INTO signals (key, value, since, observed_at, received_at, expires_at, source) VALUES ('motion.home', 'on', 1, 1, 1, 9e12, 'session')").run();
  assert.equal(readSignals(db).length, 4);
  assert.deepEqual(signalsStatus(db, NOW), { fresh: 2, stale: 2 });
});

const SRC_DIR = path.resolve(import.meta.dirname, '../../src');
const importsOf = (file) => [...fs.readFileSync(path.join(SRC_DIR, file), 'utf8').matchAll(/^import\s[^;]*?from\s+'([^']+)'/gms)].map((m) => m[1]);

test('signals-read imports nothing that acts; the planner names no signals module', () => {
  // The rules and the reader are pure or read-only: they import the words, the day's clock and each other.
  assert.deepEqual(importsOf('signals.js').sort(), ['./day-windows.js', './plan.js', './words.js']);
  assert.deepEqual(importsOf('signals-read.js'), ['./signals.js']);
  // The store writes readings (and, once two devices agree, starts the day through the scheduler).
  for (const name of importsOf('signals-store.js')) assert.ok(['./signals.js', './signals-read.js', './scheduler.js', './day.js', './profile.js', './plan-store.js'].includes(name), name);
  assert.deepEqual(importsOf('routes/signals.js'), ['../signals-store.js', '../signals-read.js']);
  // No module of the planner, the scheduler or the nudges imports a signals module but the reader.
  for (const file of fs.readdirSync(SRC_DIR).filter((f) => f.endsWith('.js') && !f.startsWith('signals'))) {
    const found = importsOf(file).filter((i) => /signals/.test(i));
    if (file === 'index.js') assert.deepEqual(found.sort(), ['./routes/signals.js', './signals-store.js'], file);
    else if (file === 'nudge-store.js' || file === 'routes/capture.js') assert.ok(found.every((i) => i === './signals-read.js'), file);
    else assert.deepEqual(found, [], `${file} imports ${found}`);
  }
});

// ---------- B3: two devices that agree start the day ----------

/**
 * A world for the start: day shape on (unless said), the profile's night 23:30 for eight hours (it ends
 * at 7:30, so the waking hours are 6:00 to 13:30), work open all day, one long task planned from 7 AM,
 * the autonomy guard installed as the server installs it.
 */
function morning({ shape = true, startDay = true } = {}) {
  const db = fresh();
  writeProfile(db, { values: { day_shape: shape, 'signals.start_day': startDay } }, { now: 0 });
  const open = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }]));
  const settings = { horizonDays: 3, workHours: open, personalHours: open };
  applyHours(db, 'work', open, { now: 0, makeId: ids('w') });
  applyHours(db, 'personal', open, { now: 0, makeId: ids('p') });
  db.prepare("INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, created_at) VALUES ('long', 'Write the report', 'work', 600, 30, 1)").run();
  const deps = { getSettings: () => settings, makeId: ids('id'), emit: () => {}, refreshSeries: () => {} };
  const guard = installGuard(db, deps);
  replan(db, 'task.changed', MON(7), deps);
  return { db, deps, done: () => GUARDS.splice(GUARDS.indexOf(guard), 1) };
}
/** Monday 7 January 2030 at hh:mm UTC; `day` days on. */
const MON = (hh, mm = 0, day = 0) => Date.UTC(2030, 0, 7 + day, hh, mm);
const up = (key) => ({ 'bed.occupied': 'off', 'phone.charging': 'off', 'phone.active': 'on', 'computer.active': 'on' }[key]);
const down = (key) => ({ 'bed.occupied': 'on', 'phone.charging': 'on', 'phone.active': 'off', 'computer.active': 'off' }[key]);
/** Every device as it was all night (first readings at `night`), then `changes` of [key, at] sent each at its own moment. */
function wake(w, changes, { night = MON(1) } = {}) {
  takeSignals(w.db, night, w.deps, { signals: ['bed.occupied', 'phone.charging', 'phone.active', 'computer.active'].map((key) => ({ key, value: down(key), observed_at: night })) }, SRC);
  let last;
  for (const [key, at] of changes) last = takeSignals(w.db, at, w.deps, { signals: [{ key, value: up(key), observed_at: at }] }, SRC);
  return last;
}
const dayRow = (db, day = '2030-01-07') => db.prepare('SELECT day, started_at, start_source FROM day_state WHERE day = ?').get(day) ?? null;
const startLines = (db) => db.prepare("SELECT actor, verb, policy, summary, reason, undoable FROM journal WHERE verb = 'day.start' ORDER BY ts, rowid").all();

test('two devices inside the range start the day at the later one, once, as the system, under its class, and the line names the two keys and no value', () => {
  const w = morning();
  try {
    const reply = wake(w, [['bed.occupied', MON(7, 40)], ['computer.active', MON(7, 46)]]);
    assert.deepEqual(reply, { ok: true, accepted: 1, ignored: 0 }, 'the reply is the same two counts');
    assert.deepEqual(dayRow(w.db), { day: '2030-01-07', started_at: MON(7, 46), start_source: 'signals' });
    const [line] = startLines(w.db);
    assert.deepEqual(line, { actor: 'system', verb: 'day.start', policy: 'day.start_signals', summary: 'Day started at 7:46 AM, from two signals', reason: JSON.stringify({ keys: ['bed.occupied', 'computer.active'] }), undoable: 1 });
    assert.equal(line.summary, startedWords(MON(7, 46)));
    assert.ok(!/\b(on|off|home|away)\b/.test(line.summary + line.reason), 'no value in the line');
    assert.equal(w.db.prepare("SELECT value FROM kv WHERE key = 'signals_start_day'").get().value, '2030-01-07');
    // The begun blocks are planned from the start: nothing of the long task before 7:46.
    assert.ok(w.db.prepare("SELECT MIN(start_ts) AS s FROM schedule_blocks WHERE task_id = 'long'").get().s >= MON(7, 46));
  } finally {
    w.done();
  }
});

test('the same request again starts nothing', () => {
  const w = morning();
  try {
    wake(w, [['bed.occupied', MON(7, 40)], ['computer.active', MON(7, 46)]]);
    const plans = w.db.prepare('SELECT COUNT(*) AS n FROM plans').get().n;
    const again = takeSignals(w.db, MON(7, 47), w.deps, { signals: [{ key: 'computer.active', value: 'on', observed_at: MON(7, 46) }, { key: 'bed.occupied', value: 'off', observed_at: MON(7, 40) }] }, SRC);
    assert.deepEqual(again, { ok: true, accepted: 0, ignored: 2 });
    // And a new pair the same morning (the phone, now) starts nothing either.
    wake(w, [['phone.active', MON(7, 50)]], { night: MON(1) - 1 });
    assert.equal(startLines(w.db).length, 1);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM plans').get().n, plans);
  } finally {
    w.done();
  }
});

for (const [what, options, changes] of [
  ['the switch off', { startDay: false }, [['bed.occupied', MON(7, 40)], ['computer.active', MON(7, 46)]]],
  ['day shape off', { shape: false }, [['bed.occupied', MON(7, 40)], ['computer.active', MON(7, 46)]]],
  ['one device', {}, [['computer.active', MON(7, 46)]]],
  ['the phone\'s two keys', {}, [['phone.charging', MON(7, 40)], ['phone.active', MON(7, 41)]]],
  ['two devices twenty-one minutes apart', {}, [['bed.occupied', MON(7, 25)], ['computer.active', MON(7, 46)]]],
  ['03:00', {}, [['phone.active', MON(3)], ['computer.active', MON(3, 5)]]],
  ['15:00', {}, [['phone.charging', MON(15)], ['computer.active', MON(15, 5)]]],
]) {
  test(`no start: ${what}`, () => {
    const w = morning(options);
    try {
      const plans = w.db.prepare('SELECT COUNT(*) AS n FROM plans').get().n;
      wake(w, changes);
      assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM day_state').get().n, 0);
      assert.deepEqual(startLines(w.db), []);
      assert.equal(w.db.prepare("SELECT value FROM kv WHERE key = 'signals_start_day'").get(), undefined);
      assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM plans').get().n, plans, 'nothing planned');
    } finally {
      w.done();
    }
  });
}

test('no start: a day already started (by the owner) is not touched', () => {
  const w = morning();
  try {
    startMyDay(w.db, MON(7, 10), w.deps, { source: 'button' });
    wake(w, [['bed.occupied', MON(7, 40)], ['computer.active', MON(7, 46)]]);
    assert.deepEqual(dayRow(w.db), { day: '2030-01-07', started_at: MON(7, 10), start_source: 'button' });
    assert.equal(startLines(w.db).length, 1);
  } finally {
    w.done();
  }
});

test('undo of a sensor\'s start removes the row and gives the plan back; no reading starts that day again', () => {
  const w = morning();
  try {
    const before = readPlan(w.db).blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]);
    wake(w, [['bed.occupied', MON(7, 40)], ['computer.active', MON(7, 46)]]);
    const id = w.db.prepare("SELECT id FROM journal WHERE verb = 'day.start'").get().id;
    undo(w.db, id, MON(7, 50), { ...w.deps, actor: 'user' });
    assert.equal(dayRow(w.db), null);
    assert.deepEqual(readPlan(w.db).blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]), before);
    // A new pair later that morning: once a day.
    wake(w, [['phone.active', MON(8, 30)], ['bed.occupied', MON(8, 31)]], { night: MON(8) });
    assert.equal(dayRow(w.db), null);
    // The next day starts as any.
    wake(w, [['bed.occupied', MON(7, 30, 1)], ['computer.active', MON(7, 35, 1)]], { night: MON(1, 0, 1) });
    assert.equal(dayRow(w.db, '2030-01-08').start_source, 'signals');
  } finally {
    w.done();
  }
});

test('the owner\'s start on a sensor-started day replaces time and source and plans as a first start', () => {
  const w = morning();
  try {
    wake(w, [['bed.occupied', MON(7, 40)], ['computer.active', MON(7, 46)]]);
    const plans = w.db.prepare('SELECT COUNT(*) AS n FROM plans').get().n;
    const r = startMyDay(w.db, MON(9), w.deps, { source: 'voice', at: MON(8, 55) });
    assert.deepEqual([r.already_started, r.replaced, r.started_at, r.start_source], [false, true, MON(8, 55), 'voice']);
    assert.deepEqual(dayRow(w.db), { day: '2030-01-07', started_at: MON(8, 55), start_source: 'voice' });
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM plans').get().n, plans + 1, 'planned as a first start');
    assert.ok(w.db.prepare("SELECT MIN(start_ts) AS s FROM schedule_blocks WHERE task_id = 'long'").get().s >= MON(8, 55));
    assert.deepEqual(startLines(w.db).map((l) => [l.actor, l.summary]), [['system', 'Day started at 7:46 AM, from two signals'], ['user', 'Day started at 8:55 AM']]);
    // A second owner's start: already started, as ever.
    assert.equal(startMyDay(w.db, MON(9, 30), w.deps, { source: 'button' }).already_started, true);
  } finally {
    w.done();
  }
});

test('a key not heard for two days still counts when it changes', () => {
  // The computer is switched off on Friday at 6 PM and not touched over the weekend; the hourly job
  // runs all the while. On Monday the bed says off at 7:40 and the computer on at 7:46: the computer's
  // row is still kept (no longer believed), so its next value is a change, and the day starts.
  const w = morning();
  try {
    takeSignals(w.db, MON(18, 0, -3), w.deps, { signals: [{ key: 'computer.active', value: 'off', observed_at: MON(18, 0, -3) }] }, SRC);
    for (let t = MON(19, 0, -3); t <= MON(7, 0); t += H) {
      pruneSignals(w.db, t);
      if (t === MON(23, 0, -1)) takeSignals(w.db, t, w.deps, { signals: [{ key: 'bed.occupied', value: 'on', observed_at: t }] }, SRC);
    }
    takeSignals(w.db, MON(7, 40), w.deps, { signals: [{ key: 'bed.occupied', value: 'off', observed_at: MON(7, 40) }] }, SRC);
    takeSignals(w.db, MON(7, 46), w.deps, { signals: [{ key: 'computer.active', value: 'on', observed_at: MON(7, 46) }] }, SRC);
    assert.equal(dayRow(w.db)?.start_source, 'signals');
  } finally {
    w.done();
  }
});

test('a row kept after it stops being believed is used for nothing but knowing the next value is a change', () => {
  // Kept (past its expiry, not yet pruned): never away, never evidence by itself, shown as stale.
  const db = fresh();
  put(db, 'presence.home', 'away', { since: NOW - 3 * H, observed_at: NOW - 3 * H, expires_at: NOW - 1, changed: 1 });
  put(db, 'bed.occupied', 'off', { since: NOW - 5 * MIN, observed_at: NOW - 5 * MIN, expires_at: NOW - 1, changed: 1 });
  put(db, 'computer.active', 'on', { since: NOW - 4 * MIN, observed_at: NOW - 4 * MIN, expires_at: NOW - 1, changed: 1 });
  assert.equal(awayNow(db, NOW), false);
  assert.deepEqual(evidenceOf(readSignals(db), NOW), []);
  assert.equal(startFrom(readSignals(db), NOW), null);
  assert.deepEqual(listSignals(db, NOW).readings.map((r) => [r.key, r.fresh]), [['presence.home', false], ['bed.occupied', false], ['computer.active', false]]);
  assert.deepEqual(signalsStatus(db, NOW), { fresh: 0, stale: 3 });
  // Kept a week past its expiry, then gone.
  assert.equal(KEPT_AFTER_MS, 7 * 24 * H);
  assert.equal(pruneSignals(db, NOW - 1 + 7 * 24 * H - 1), 0);
  assert.equal(pruneSignals(db, NOW - 1 + 7 * 24 * H), 3);
});

test('a planner error while the day is started: the token is answered with its two counts, and nothing of the start is kept', () => {
  const w = morning();
  try {
    const lines = [];
    const plans = w.db.prepare('SELECT COUNT(*) AS n FROM plans').get().n;
    const deps = { ...w.deps, getSettings: () => { throw new Error('the planner failed'); }, log: (line) => lines.push(line) };
    takeSignals(w.db, MON(1), deps, { signals: [{ key: 'bed.occupied', value: 'on', observed_at: MON(1) }, { key: 'computer.active', value: 'off', observed_at: MON(1) }] }, SRC);
    takeSignals(w.db, MON(7, 40), deps, { signals: [{ key: 'bed.occupied', value: 'off', observed_at: MON(7, 40) }] }, SRC);
    const reply = takeSignals(w.db, MON(7, 46), deps, { signals: [{ key: 'computer.active', value: 'on', observed_at: MON(7, 46) }] }, SRC);
    assert.deepEqual(reply, { ok: true, accepted: 1, ignored: 0 });
    assert.deepEqual(w.db.prepare('SELECT * FROM day_state').all(), []);
    assert.equal(w.db.prepare("SELECT value FROM kv WHERE key = 'signals_start_day'").get(), undefined);
    assert.deepEqual(startLines(w.db), []);
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM plans').get().n, plans);
    // The readings are stored; the one line says what failed and holds no key or value.
    assert.deepEqual(rows(w.db).map((r) => [r.key, r.value]), [['bed.occupied', 'off'], ['computer.active', 'on']]);
    assert.equal(lines.length, 1);
    assert.ok(!/bed|computer|phone|presence|\bon\b|\boff\b|home|away/.test(lines[0]), lines[0]);
  } finally {
    w.done();
  }
});

// ---------- B5: what Flow knows, That's wrong, Clear ----------

test('SG5: That\'s wrong holds through a refresh and ends at a change; a doubted reading is neither evidence nor quiet', () => {
  const db = fresh();
  takeSignals(db, NOW - 2 * H, {}, { signals: [{ key: 'presence.home', value: 'home' }, { key: 'bed.occupied', value: 'on' }] }, SRC);
  takeSignals(db, NOW - MIN, {}, { signals: [{ key: 'presence.home', value: 'away' }, { key: 'bed.occupied', value: 'off' }] }, SRC);
  assert.equal(awayNow(db, NOW), true);
  const out = doubtSignal(db, NOW, { key: 'presence.home' });
  assert.deepEqual([out.ok, out.reading.key, out.reading.doubted, out.reading.fresh], [true, 'presence.home', true, false]);
  doubtSignal(db, NOW, { key: 'bed.occupied' });
  assert.equal(awayNow(db, NOW), false, 'not quiet');
  assert.deepEqual(freshOf(db, NOW).map((r) => r.key), [], 'not evidence: not fresh');
  // A refresh of the same value keeps the doubt.
  takeSignals(db, NOW + MIN, {}, { signals: [{ key: 'presence.home', value: 'away' }] }, SRC);
  assert.equal(awayNow(db, NOW + MIN), false);
  // A change lifts it: home is believed; and away again, believed.
  takeSignals(db, NOW + 2 * MIN, {}, { signals: [{ key: 'presence.home', value: 'home' }] }, SRC);
  takeSignals(db, NOW + 3 * MIN, {}, { signals: [{ key: 'presence.home', value: 'away' }] }, SRC);
  assert.equal(awayNow(db, NOW + 3 * MIN), true);
  // A key with no row is not found; a key not in the list, or no key, is refused; nothing is written.
  assert.throws(() => doubtSignal(db, NOW, { key: 'phone.active' }), (e) => e instanceof SignalError && e.status === 404 && e.code === 'not_found');
  for (const body of [{ key: 'motion.home' }, {}, null, { key: 'presence.home', extra: 1 }]) {
    assert.throws(() => doubtSignal(db, NOW, body), (e) => e instanceof SignalError && e.status === 400 && e.code === 'invalid_request', JSON.stringify(body));
  }
});

test('Clear empties the table, and says how many it removed', () => {
  const db = fresh();
  assert.deepEqual(clearSignals(db), { ok: true, removed: 0 });
  takeSignals(db, NOW, {}, { signals: [{ key: 'presence.home', value: 'home' }, { key: 'bed.occupied', value: 'on' }] }, SRC);
  assert.deepEqual(clearSignals(db), { ok: true, removed: 2 });
  assert.deepEqual(rows(db), []);
});

test('SG10: Clear on a database in WAL mode leaves the write-ahead log empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-signals-clear-'));
  try {
    const db = new Database(path.join(dir, 'flow.db'));
    db.pragma('journal_mode = WAL');
    migrate(db, MIGRATIONS);
    takeSignals(db, NOW, {}, { signals: [{ key: 'presence.home', value: 'away' }] }, SRC);
    assert.ok(fs.statSync(path.join(dir, 'flow.db-wal')).size > 0);
    clearSignals(db);
    assert.equal(fs.statSync(path.join(dir, 'flow.db-wal')).size, 0);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the list: every row in key order, whether fresh, who sent it and what it says', () => {
  const db = fresh();
  assert.deepEqual(listSignals(db, NOW), { readings: [] });
  db.prepare("INSERT INTO api_tokens (id, name, hash, scopes, created_at) VALUES ('t1', 'Kitchen display', 'h', '[\"signals\"]', 1)").run();
  takeSignals(db, NOW - 13 * H, {}, { signals: [{ key: 'computer.active', value: 'off' }] }, { source: 'token:gone' });
  takeSignals(db, NOW - H, {}, { signals: [{ key: 'presence.home', value: 'home' }] }, { source: 'session' });
  takeSignals(db, NOW - MIN, {}, { signals: [{ key: 'bed.occupied', value: 'off' }] }, SRC);
  assert.deepEqual(listSignals(db, NOW).readings, [
    { key: 'presence.home', value: 'home', since: NOW - H, observed_at: NOW - H, expires_at: NOW - H + SIGNAL_TTL_MS, fresh: true, doubted: false, from: 'this page', said: 'Home since 6:30 AM' },
    { key: 'bed.occupied', value: 'off', since: NOW - MIN, observed_at: NOW - MIN, expires_at: NOW - MIN + SIGNAL_TTL_MS, fresh: true, doubted: false, from: 'Kitchen display', said: 'Out of bed since 7:29 AM' },
    { key: 'computer.active', value: 'off', since: NOW - 13 * H, observed_at: NOW - 13 * H, expires_at: NOW - H, fresh: false, doubted: false, from: 'a token no longer kept', said: 'Computer not in use since Sun 6:30 PM' },
  ]);
});

test('a row received 20 minutes or more after it was observed carries late_minutes; one received sooner carries none (S5)', () => {
  const db = fresh();
  takeSignals(db, NOW, {}, { signals: [{ key: 'presence.home', value: 'home', observed_at: NOW - AGREE_MS - 5 * MIN - 20_000 }] }, SRC);
  takeSignals(db, NOW, {}, { signals: [{ key: 'bed.occupied', value: 'off', observed_at: NOW - AGREE_MS }] }, SRC);
  takeSignals(db, NOW, {}, { signals: [{ key: 'computer.active', value: 'on', observed_at: NOW - AGREE_MS + 1 }] }, SRC);
  const late = Object.fromEntries(listSignals(db, NOW).readings.map((r) => [r.key, r.late_minutes]));
  assert.deepEqual(late, { 'presence.home': 25, 'bed.occupied': 20, 'computer.active': undefined });
  assert.ok(!Object.hasOwn(listSignals(db, NOW).readings.find((r) => r.key === 'computer.active'), 'late_minutes'));
  // Nothing is stored for it, and no count changes.
  assert.deepEqual(Object.keys(readSignals(db)[0]).sort(), ['changed', 'doubted', 'expires_at', 'key', 'observed_at', 'received_at', 'since', 'source', 'value']);
  assert.deepEqual(signalsStatus(db, NOW), { fresh: 3, stale: 0 });
});

test('a row from before this version reads as it did (S5)', () => {
  const db = fresh();
  const row = { key: 'presence.home', value: 'home', since: NOW - H, observed_at: NOW - H, received_at: NOW - H, expires_at: NOW - H + SIGNAL_TTL_MS, source: 'session', changed: 0, doubted: 0 };
  assert.deepEqual(readingOf(db, row, NOW), {
    key: 'presence.home', value: 'home', since: NOW - H, observed_at: NOW - H, expires_at: NOW - H + SIGNAL_TTL_MS, fresh: true, doubted: false, from: 'this page', said: 'Home since 6:30 AM',
  });
  // A row without a time received (none is stored so, but a reading never guesses one) is not said to be late.
  const older = { ...row };
  delete older.received_at;
  assert.ok(!Object.hasOwn(readingOf(db, older, NOW), 'late_minutes'));
});
