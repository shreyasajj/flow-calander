process.env.TZ = 'UTC';
// Unit: travel time — buffers before and after events (busy time of type travel, from the
// scheduler) and a task's own way there and back — with exact times. Runs in UTC; Monday 2030-01-07.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { planInput, replan } from '../../src/scheduler.js';
import { applySync } from '../../src/sync-apply.js';
import { writeProfile } from '../../src/profile.js';
import { applyHours } from '../../src/day-profiles.js';
import { ids } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const MONDAY = Date.UTC(2030, 0, 7);
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;
const off = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: false, start: '09:00', end: '17:00' }]));
const settings = { horizonDays: 7, workHours: off, personalHours: off };
const win = (area, start_ts, end_ts) => ({ start_ts, end_ts, area, discretionary: false });
const travel = (event, before, after) => [
  ...(before ? [{ start_ts: event.start_ts - before * MIN, end_ts: event.start_ts, type: 'travel', event_id: event.id }] : []),
  ...(after ? [{ start_ts: event.end_ts, end_ts: event.end_ts + after * MIN, type: 'travel', event_id: event.id }] : []),
];

let n = 0;
const task = (over = {}) => ({
  id: `t${++n}`, title: `Task ${n}`, priority: 'medium', status: 'todo', category: 'work',
  duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: 1, ...over,
});
const plan = (input) => planSchedule({ settings, events: [], busy: [], ...input, makeId: () => `b${++n}` });
const spans = (r) => r.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]);
const workday = [win('work', at(0, 9), at(0, 17))];

test('nothing is planned in the hour before a meeting across town', () => {
  const meeting = { id: 'm', title: 'Client', start_ts: at(0, 14), end_ts: at(0, 15) };
  const r = plan({ tasks: [task({ id: 'w', duration_minutes: 300 })], events: [meeting], busy: travel(meeting, 60, 0), windows: workday, now: at(0, 9) });
  assert.deepEqual(spans(r), [['w', at(0, 9), at(0, 13)], ['w', at(0, 15), at(0, 16)]]);
  assert.deepEqual(r.shape, [{ kind: 'travel', start_ts: at(0, 13), end_ts: at(0, 14), event_id: 'm' }]);
});

test('two meetings close together share the time between them', () => {
  // 10:00–11:00 with 30 minutes back, 11:40–12:30 with 30 minutes there: the busy time is the union, 11:00–11:40.
  const a = { id: 'a', title: 'A', start_ts: at(0, 10), end_ts: at(0, 11) };
  const b = { id: 'b', title: 'B', start_ts: at(0, 11, 40), end_ts: at(0, 12, 30) };
  const r = plan({ tasks: [task({ id: 'w', duration_minutes: 90, min_chunk_minutes: 15 })], events: [a, b], busy: [...travel(a, 0, 30), ...travel(b, 30, 0)], windows: workday, now: at(0, 10) });
  assert.deepEqual(spans(r), [['w', at(0, 12, 30), at(0, 14)]]);
  assert.deepEqual(r.shape, [
    { kind: 'travel', start_ts: at(0, 11), end_ts: at(0, 11, 30), event_id: 'a' },
    { kind: 'travel', start_ts: at(0, 11, 10), end_ts: at(0, 11, 40), event_id: 'b' },
  ]);
});

test('an errand with 20 minutes each way is planned with both inside personal hours', () => {
  const errand = task({ id: 'e', category: 'personal', travel_before_minutes: 20, travel_after_minutes: 20 });
  const r = plan({ tasks: [errand], windows: [win('personal', at(0, 17, 30), at(0, 21, 30))], now: at(0, 17) });
  // The way there may start at 17:30 at the earliest: the errand starts on the grid after 17:50.
  assert.deepEqual(spans(r), [['e', at(0, 18), at(0, 19)]]);
  assert.deepEqual(r.shape, [
    { kind: 'travel', start_ts: at(0, 17, 40), end_ts: at(0, 18), task_id: 'e' },
    { kind: 'travel', start_ts: at(0, 19), end_ts: at(0, 19, 20), task_id: 'e' },
  ]);
  // Another task does not go into the way back.
  const other = task({ id: 'o', category: 'personal', created_at: 2 });
  const both = plan({ tasks: [errand, other], windows: [win('personal', at(0, 17, 30), at(0, 21, 30))], now: at(0, 17) });
  assert.deepEqual(spans(both), [['e', at(0, 18), at(0, 19)], ['o', at(0, 19, 30), at(0, 20, 30)]]);
});

test('an errand that fits only without its way back waits for a longer gap', () => {
  const errand = task({ id: 'e', category: 'personal', travel_after_minutes: 30, min_chunk_minutes: 60 });
  const windows = [win('personal', at(0, 17, 30), at(0, 18, 45)), win('personal', at(1, 17, 30), at(1, 21, 30))];
  assert.deepEqual(spans(plan({ tasks: [errand], windows, now: at(0, 17) })), [['e', at(1, 17, 30), at(1, 18, 30)]]);
  // Without the way back it fits on Monday.
  assert.deepEqual(spans(plan({ tasks: [{ ...errand, travel_after_minutes: 0 }], windows, now: at(0, 17) })), [['e', at(0, 17, 30), at(0, 18, 30)]]);
});

test('the way there is not in the past', () => {
  const errand = task({ id: 'e', category: 'personal', travel_before_minutes: 45 });
  const r = plan({ tasks: [errand], windows: [win('personal', at(0, 17), at(0, 21))], now: at(0, 17, 10) });
  assert.deepEqual(spans(r), [['e', at(0, 18), at(0, 19)]]);
});

test('a block kept from the last plan gives way when a meeting gains a buffer over it', () => {
  const a = task({ id: 'a', min_chunk_minutes: 60 });
  const before = plan({ tasks: [a], windows: workday, now: at(0, 6) });
  assert.deepEqual(spans(before), [['a', at(0, 9), at(0, 10)]]);
  const meeting = { id: 'm', title: 'Visit', start_ts: at(0, 10), end_ts: at(0, 11) };
  const after = plan({ tasks: [a], events: [meeting], busy: travel(meeting, 30, 0), windows: workday, now: at(0, 6), previous: before.blocks });
  assert.deepEqual(after.blocks, [{ ...before.blocks[0], start_ts: at(0, 11), end_ts: at(0, 12) }]);
  // A task that gains a way back that no longer fits gives way too.
  const longer = plan({ tasks: [{ ...a, travel_after_minutes: 30 }], events: [{ ...meeting, start_ts: at(0, 10, 15), end_ts: at(0, 11) }], windows: workday, now: at(0, 6), previous: before.blocks });
  assert.deepEqual(spans(longer), [['a', at(0, 11), at(0, 12)]]);
});

test('the rows of the shape name the event or the task, merge where one owner touches, and drop what has ended', () => {
  const meeting = { id: 'm', title: 'Visit', start_ts: at(0, 12), end_ts: at(0, 13) };
  const errand = task({ id: 'e', duration_minutes: 120, min_chunk_minutes: 60, travel_before_minutes: 15, travel_after_minutes: 15 });
  const r = plan({ tasks: [errand], events: [meeting], busy: travel(meeting, 30, 30), windows: workday, now: at(0, 9) });
  assert.deepEqual(spans(r), [['e', at(0, 9, 15), at(0, 11, 15)]]);
  assert.deepEqual(r.shape, [
    { kind: 'travel', start_ts: at(0, 9), end_ts: at(0, 9, 15), task_id: 'e' },
    { kind: 'travel', start_ts: at(0, 11, 15), end_ts: at(0, 11, 30), task_id: 'e' },
    { kind: 'travel', start_ts: at(0, 11, 30), end_ts: at(0, 12), event_id: 'm' },
    { kind: 'travel', start_ts: at(0, 13), end_ts: at(0, 13, 30), event_id: 'm' },
  ]);
  // Two buffers of one event that touch are one row; a buffer that has ended is not listed.
  const short = { id: 's', title: 'Short', start_ts: at(0, 15), end_ts: at(0, 15) + 1 };
  const later = plan({ tasks: [], events: [short], busy: [{ start_ts: at(0, 14), end_ts: at(0, 15), type: 'travel', event_id: 's' }, { start_ts: at(0, 15), end_ts: at(0, 16), type: 'travel', event_id: 's' }, ...travel(meeting, 30, 30)], windows: workday, now: at(0, 13, 10) });
  assert.deepEqual(later.shape, [
    { kind: 'travel', start_ts: at(0, 13), end_ts: at(0, 13, 30), event_id: 'm' },
    { kind: 'travel', start_ts: at(0, 14), end_ts: at(0, 16), event_id: 's' },
  ]);
});

test('sleep and commute are not travel: they are not in the shape', () => {
  const r = plan({ tasks: [], busy: [{ start_ts: at(0, 8), end_ts: at(0, 9), type: 'commute' }, { start_ts: at(0, 23), end_ts: at(1, 7), type: 'sleep' }], windows: workday, now: at(0, 6) });
  assert.deepEqual(r.shape, []);
});

test('a way there of any length keeps its block in place as the clock moves, and in progress', () => {
  // A way there off the quarter hour starts off the grid: once it has begun, the block it leads to
  // is still where it was, with or without the rules of a day's shape, the block in progress too.
  for (const before of [5, 10, 20, 25, 40, 50, 7, 239]) {
    for (const shape of [undefined, { focus: { preferred: 150, min: 60, max: 180 }, recovery: { minutes: 45, min: 15 } }]) {
      const t = task({ id: `w${before}`, duration_minutes: 60, min_chunk_minutes: 60, earliest_start_ts: at(0, 13), travel_before_minutes: before, travel_after_minutes: before % 2 ? 5 : 0 });
      const input = { tasks: [t], windows: [win('work', at(0, 8), at(0, 18))], shape };
      let previous = plan({ ...input, now: at(0, 8) }).blocks;
      assert.deepEqual(spans({ blocks: previous }), [[t.id, at(0, 13), at(0, 14)]], `${before}: first plan`);
      for (const now of [at(0, 13) - before * MIN - 1000, at(0, 13) - before * MIN + 61 * 1000, at(0, 13) - 7 * MIN, at(0, 13) + 1000, at(0, 13) + 16 * MIN, at(0, 13) + 59 * MIN]) {
        const r = plan({ ...input, previous, now });
        assert.deepEqual(r.blocks, previous, `way there ${before} min, ${shape ? 'shaped' : 'legacy'}, at ${new Date(now).toISOString()}`);
        previous = r.blocks;
      }
    }
  }
});

// ---------- Phase 12a: a way there remembered for a place (S-04) ----------

test('S-04: an appointment across town that arrives from the calendar at a place given once has its way there and back, nothing planned inside, with nothing typed', () => {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: false } }, { now: 0 });
  const every = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }]));
  applyHours(db, 'work', every, { now: 0, makeId: ids('w') });
  applyHours(db, 'personal', every, { now: 0, makeId: ids('p') });
  const deps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: ids('id'), emit: () => {} };
  db.prepare("INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, created_at) VALUES ('t1', 'Report', 'work', 600, 15, 1)").run();
  db.prepare("INSERT INTO calendar_sources (id, name, type, url, created_at) VALUES ('cal', 'Mine', 'ics', 'http://calendar.invalid/a.ics', 1)").run();
  const source = { id: 'cal' };
  const dentist = (uid, start) => ({ uid: `${uid}:${start}`, title: 'Dentist', start, end: start + H, allDay: false, transparent: false, attendees: [], calname: null, location: 'Greenway Dental, 4 Mill Lane, Anytown' });
  // Six months ago the owner gave the first appointment there 40 and 30: the place was remembered then.
  db.prepare("INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at) VALUES ('greenway dental, 4 mill lane, anytown', 'Greenway Dental, 4 Mill Lane, Anytown', 40, 30, 1, 1)").run();
  // Thursday's appointment arrives from the calendar, with nothing typed on it; it is Thursday morning.
  const now = at(3, 8);
  applySync(db, now, deps, source, [dentist('dentist-2', at(3, 15))], null);
  const event = db.prepare('SELECT * FROM events').get();
  assert.deepEqual([event.travel_set, event.travel_before_minutes, event.travel_after_minutes], [0, 0, 0], 'nothing was typed, and nothing is copied onto it');
  const plan = replan(db, 'calendar.synced', now, deps, { inputsChanged: true });
  const travel = planInput(db, now, deps).busy.filter((b) => b.type === 'travel').map((b) => [b.start_ts, b.end_ts]);
  assert.deepEqual(travel, [[at(3, 14, 20), at(3, 15)], [at(3, 16), at(3, 16, 30)]]);
  assert.deepEqual(plan.blocks.filter((b) => b.start_ts < at(3, 16, 30) && b.end_ts > at(3, 14, 20)), [], 'nothing planned from leaving to coming back');
  assert.ok(plan.blocks.some((b) => b.end_ts === at(3, 14, 20) || b.start_ts === at(3, 16, 30)), 'work up to the way there or from the way back');
});
