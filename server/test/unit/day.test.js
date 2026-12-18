process.env.TZ = 'UTC'; // These examples are written on the UTC clock; the *-zone files cover other zones.
// Unit: what a day looks like (day.js): the day a moment belongs to, its day type, windows, busy
// time and sleep, and the offer of day shape. In-memory databases; runs in UTC; Monday 2030-01-07.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { describeDays, todayOf, startDay, DayStartError, START_SOURCES } from '../../src/day.js';
import { setOverride, addDayWindow } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const MONDAY = Date.UTC(2030, 0, 7);
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;

/** A database migrated as a new installation, or (existing) one that held a task before migration 7. */
function setup({ existing = false } = {}) {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS.slice(0, 6));
  if (existing) db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t', 'Old', 1)").run();
  migrate(db, MIGRATIONS);
  return db;
}

test('today is the day the clock is in, by the rollover', () => {
  const db = setup();
  assert.equal(todayOf(db, at(1, 2)), '2030-01-07', '02:00 on Tuesday is still Monday');
  assert.equal(todayOf(db, at(1, 4)), '2030-01-08');
  assert.equal(describeDays(db, at(1, 3, 59)).today, '2030-01-07');
  writeProfile(db, { values: { 'day.rollover_minute': 0 } }, { now: 1 });
  assert.equal(todayOf(db, at(1, 2)), '2030-01-08');
});

test('seven days are described with their profiles, windows and busy time', () => {
  const db = setup({ existing: true }); // day shape off: busy time is the commute only
  db.prepare("UPDATE day_profiles SET commute_before_minutes = 30, commute_after_minutes = 45 WHERE id = 'office'").run();
  db.prepare("UPDATE weekday_profiles SET day_profile_id = 'office' WHERE weekday = 2").run();
  const { today, days } = describeDays(db, at(0, 10), { count: 7 });
  assert.equal(today, '2030-01-07');
  assert.deepEqual(days.map((d) => [d.day, d.profile.id]), [
    ['2030-01-07', 'usual'], ['2030-01-08', 'office'], ['2030-01-09', 'usual'], ['2030-01-10', 'usual'],
    ['2030-01-11', 'usual'], ['2030-01-12', 'usual'], ['2030-01-13', 'usual'],
  ]);
  const [monday, tuesday, , , , saturday] = days;
  assert.deepEqual([monday.from, monday.to], [at(0, 4), at(1, 4)]);
  assert.deepEqual(monday.profile, { id: 'usual', name: 'Usual', kind: 'usual' });
  assert.deepEqual(monday.windows, [
    { start_ts: at(0, 9), end_ts: at(0, 17), area: 'work', discretionary: false },
    { start_ts: at(0, 17, 30), end_ts: at(0, 21, 30), area: 'personal', discretionary: false },
  ]);
  assert.deepEqual(monday.busy, []);
  assert.deepEqual(tuesday.busy, [
    { start_ts: at(1, 8, 30), end_ts: at(1, 9), type: 'commute' },
    { start_ts: at(1, 17), end_ts: at(1, 17, 45), type: 'commute' },
  ]);
  assert.deepEqual(saturday.windows, [{ start_ts: at(5, 9), end_ts: at(5, 19), area: 'personal', discretionary: false }]);
  assert.ok(days.every((d) => d.override === false && d.started_at === null && d.start_source === null));
});

test('an overridden day says so', () => {
  const db = setup();
  setOverride(db, '2030-01-08', 'day_off', { now: 1 });
  const [monday, tuesday] = describeDays(db, at(0, 10), { count: 2 }).days;
  assert.equal(monday.override, false);
  assert.equal(tuesday.override, true);
  assert.equal(tuesday.profile.id, 'day_off');
  // Its own personal day, and the evening it takes from the usual week; no work.
  assert.deepEqual(tuesday.windows, [
    { start_ts: at(1, 9), end_ts: at(1, 17), area: 'personal', discretionary: false },
    { start_ts: at(1, 17, 30), end_ts: at(1, 21, 30), area: 'personal', discretionary: false },
  ]);
  // A day asked for by name, and a day that has started.
  db.prepare("INSERT INTO day_state (day, started_at, start_source, created_at) VALUES ('2030-01-08', ?, 'tap', 1)").run(at(1, 7, 12));
  const [one] = describeDays(db, at(0, 10), { day: '2030-01-08' }).days;
  assert.deepEqual([one.day, one.started_at, one.start_source], ['2030-01-08', at(1, 7, 12), 'tap']);
});

test('the offer is made only to a migrated database that has not answered', () => {
  assert.deepEqual(describeDays(setup(), at(0, 10)).shape, { on: true, offer: false }, 'a new installation has it on');
  const existing = setup({ existing: true });
  assert.deepEqual(describeDays(existing, at(0, 10)).shape, { on: false, offer: true });
  writeProfile(existing, { values: { day_shape: false } }, { now: 1 });
  assert.deepEqual(describeDays(existing, at(0, 10)).shape, { on: false, offer: false }, 'answered no');
});

test('sleep is absent while day shape is off', () => {
  const existing = setup({ existing: true });
  const [off] = describeDays(existing, at(0, 10)).days;
  assert.equal(off.sleep, null);
  assert.ok(off.busy.every((b) => b.type !== 'sleep'));
  // On (a new installation): the night that begins on that date, 23:30 for eight hours, in busy time too.
  const [on] = describeDays(setup(), at(0, 10)).days;
  assert.deepEqual(on.sleep, { from: at(0, 23, 30), to: at(1, 7, 30) });
  assert.deepEqual(on.busy.filter((b) => b.type === 'sleep'), [
    { start_ts: at(0, 4), end_ts: at(0, 7, 30), type: 'sleep' },
    { start_ts: at(0, 23, 30), end_ts: at(1, 4), type: 'sleep' },
  ]);
});

// ---------- Start my day (Task 13) ----------

test('the first start of a day is recorded with its source', () => {
  const db = setup();
  assert.deepEqual(startDay(db, at(0, 10, 40), { source: 'voice' }), { day: '2030-01-07', started_at: at(0, 10, 40), start_source: 'voice', already_started: false });
  assert.deepEqual(db.prepare('SELECT day, started_at, start_source, created_at FROM day_state').all(), [{ day: '2030-01-07', started_at: at(0, 10, 40), start_source: 'voice', created_at: at(0, 10, 40) }]);
  assert.equal(describeDays(db, at(0, 11)).days[0].started_at, at(0, 10, 40));
  // The widget may send when it was tapped: earlier, within six hours.
  assert.equal(startDay(db, at(1, 9), { at: at(1, 8, 30), source: 'widget' }).started_at, at(1, 8, 30));
});

test('a second start the same day changes nothing and says so', () => {
  const db = setup();
  startDay(db, at(0, 10));
  const changes = db.prepare('SELECT total_changes() AS n').get().n;
  assert.deepEqual(startDay(db, at(0, 12), { source: 'widget' }), { day: '2030-01-07', started_at: at(0, 10), start_source: 'button', already_started: true });
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, changes);
});

test('01:00 belongs to the day before; 04:01 starts a new one', () => {
  const db = setup();
  startDay(db, at(0, 9));
  assert.equal(startDay(db, at(1, 1)).already_started, true, '01:00 on Tuesday is still Monday');
  assert.deepEqual([startDay(db, at(1, 4, 1)).day, startDay(db, at(1, 4, 2)).already_started], ['2030-01-08', true]);
});

test('a start is recorded on the day of the moment the owner got up, not of the moment it was sent', () => {
  // Up at 03:50 on Tuesday (still Monday by the 04:00 rollover), the button pressed at 04:20.
  const db = setup();
  const r = startDay(db, at(1, 4, 20), { at: at(1, 3, 50) });
  assert.deepEqual([r.day, r.started_at, r.already_started], ['2030-01-07', at(1, 3, 50), false]);
  assert.equal(startDay(db, at(1, 4, 30)).already_started, false, 'Tuesday has not started');
});

test('a start more than six hours ago, in the future or not a time is refused; so is an unknown source', () => {
  const db = setup();
  for (const [options, field] of [[{ at: at(0, 3, 59) }, 'at'], [{ at: at(0, 10, 1) }, 'at'], [{ at: '09:00' }, 'at'], [{ source: 'sensor' }, 'source']]) {
    assert.throws(() => startDay(db, at(0, 10), options), (e) => e instanceof DayStartError && Boolean(e.fields[field]), JSON.stringify(options));
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM day_state').get().n, 0);
  assert.equal(startDay(db, at(0, 10), { at: at(0, 4) }).started_at, at(0, 4), 'six hours ago exactly');
});

test('the sources a caller may send are still three; the store\'s is the fourth, and the owner\'s start replaces it (Phase 12b)', () => {
  assert.deepEqual(START_SOURCES, ['button', 'voice', 'widget']);
  const db = setup();
  assert.deepEqual(startDay(db, at(0, 7, 50), { at: at(0, 7, 46), source: 'signals' }), { day: '2030-01-07', started_at: at(0, 7, 46), start_source: 'signals', already_started: false });
  // A second start by readings: already started.
  assert.equal(startDay(db, at(0, 8), { source: 'signals' }).already_started, true);
  for (const source of ['button', 'voice', 'widget']) {
    const fresh = setup();
    startDay(fresh, at(0, 7, 50), { at: at(0, 7, 46), source: 'signals' });
    assert.deepEqual(startDay(fresh, at(0, 9), { source }), { day: '2030-01-07', started_at: at(0, 9), start_source: source, already_started: false, replaced: true }, source);
    assert.deepEqual(fresh.prepare('SELECT started_at, start_source FROM day_state').all(), [{ started_at: at(0, 9), start_source: source }]);
    // The owner's start is never replaced: not by readings, not by the owner again.
    assert.equal(startDay(fresh, at(0, 10), { source: 'signals' }).already_started, true);
    assert.equal(startDay(fresh, at(0, 10), { source: 'button' }).already_started, true);
    assert.equal(fresh.prepare('SELECT start_source FROM day_state').get().start_source, source);
  }
});

test('a day lists its extra windows, and its windows hold them', () => {
  const db = setup();
  addDayWindow(db, '2030-01-08', { start_minute: 17 * 60, end_minute: 17 * 60 + 30, area: 'work' }, { id: 'x1', now: 0 });
  const [monday, tuesday] = describeDays(db, at(0, 9), { count: 2 }).days;
  assert.deepEqual(monday.extra_windows, []);
  assert.deepEqual(tuesday.extra_windows, [{ id: 'x1', start_minute: 1020, end_minute: 1050, area: 'work', discretionary: false, source: 'option' }]);
  assert.ok(tuesday.windows.some((w) => w.area === 'work' && w.end_ts === at(1, 17, 30)));
});
