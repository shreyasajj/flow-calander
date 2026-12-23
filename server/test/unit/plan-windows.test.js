process.env.TZ = 'UTC'; // These examples are written on the UTC clock; the *-zone files cover other zones.
// Unit: the planner given concrete windows, discretionary windows and hard busy time (sleep,
// travel, commute), with exact times. Runs in UTC; Monday 2030-01-07.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule, HARD_INPUTS } from '../../src/plan.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const MONDAY = Date.UTC(2030, 0, 7);
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;
const off = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: false, start: '09:00', end: '17:00' }]));
// The weekday hours are all off: any block placed comes from the windows given.
const settings = { horizonDays: 7, workHours: off, personalHours: off };
const win = (area, start_ts, end_ts, discretionary = false) => ({ start_ts, end_ts, area, discretionary });

let n = 0;
const task = (over = {}) => ({
  id: `t${++n}`, title: `Task ${n}`, priority: 'medium', status: 'todo', category: 'work',
  duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: 1, ...over,
});
const plan = (input) => planSchedule({ settings, events: [], ...input, makeId: () => `b${++n}` });
const spans = (r) => r.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]);

const monday = [win('work', at(0, 9), at(0, 17)), win('personal', at(0, 17, 30), at(0, 21, 30))];

test('a personal task waits for the evening when work hours are free', () => {
  const r = plan({ tasks: [task({ id: 'p', category: 'personal' })], windows: monday, now: at(0, 11) });
  assert.deepEqual(spans(r), [['p', at(0, 17, 30), at(0, 18, 30)]]);
});

test('with a discretionary lunch window it is planned at noon', () => {
  const windows = [...monday, win('work', at(0, 12), at(0, 13), true)];
  const r = plan({ tasks: [task({ id: 'p', category: 'personal' })], windows, now: at(0, 11) });
  assert.deepEqual(spans(r), [['p', at(0, 12), at(0, 13)]]);
});

test('a work task may use the discretionary window too', () => {
  const windows = [win('work', at(0, 9), at(0, 12)), win('work', at(0, 12), at(0, 13), true), win('work', at(0, 14), at(0, 17))];
  const r = plan({ tasks: [task({ id: 'w', duration_minutes: 90 })], windows, now: at(0, 11, 30) });
  assert.deepEqual(spans(r), [['w', at(0, 11, 30), at(0, 13)]]);
});

test('a task is planned across midnight in one piece', () => {
  const windows = [win('personal', at(0, 22), at(1, 1, 30))];
  const r = plan({ tasks: [task({ id: 'late', category: 'personal', duration_minutes: 120, min_chunk_minutes: 120 })], windows, now: at(0, 21) });
  assert.deepEqual(spans(r), [['late', at(0, 22), at(1, 0)]]);
});

test('a morning window that begins inside sleep begins when sleep ends', () => {
  const busy = [{ start_ts: at(-1, 23), end_ts: at(0, 7), type: 'sleep' }];
  const r = plan({ tasks: [task({ id: 'w' })], windows: [win('work', at(0, 6), at(0, 12))], busy, now: at(0, 5) });
  assert.deepEqual(spans(r), [['w', at(0, 7), at(0, 8)]]);
});

test('a block kept from the last plan that now lies in a travel buffer is planned again', () => {
  const windows = [win('work', at(0, 9), at(0, 17))];
  const a = task({ id: 'a' });
  const before = plan({ tasks: [a], windows, now: at(0, 6) });
  assert.deepEqual(spans(before), [['a', at(0, 9), at(0, 10)]]);
  const busy = [{ start_ts: at(0, 8, 30), end_ts: at(0, 9, 20), type: 'travel', event_id: 'e' }];
  const after = plan({ tasks: [a], windows, busy, now: at(0, 6), previous: before.blocks });
  // The same row, at the first grid point after the buffer.
  assert.deepEqual(after.blocks, [{ ...before.blocks[0], start_ts: at(0, 9, 30), end_ts: at(0, 10, 30) }]);
  assert.deepEqual(after.issues, []);
  // Also when it was about to start (frozen).
  const frozen = plan({ tasks: [a], windows, busy, now: at(0, 8), previous: before.blocks });
  assert.deepEqual(spans(frozen), [['a', at(0, 9, 30), at(0, 10, 30)]]);
});

test('a pinned one stays and is reported with the reason', () => {
  const windows = [win('work', at(0, 9), at(0, 17))];
  const a = task({ id: 'a', title: 'Draft' });
  const pinned = plan({ tasks: [a], windows, now: at(0, 6) }).blocks.map((b) => ({ ...b, locked: 1 }));
  const busy = [{ start_ts: at(0, 8, 30), end_ts: at(0, 9, 20), type: 'travel', event_id: 'e' }];
  const events = [{ id: 'm', title: 'Call', start_ts: at(0, 9, 40), end_ts: at(0, 10, 30) }];
  const r = plan({ tasks: [a], windows, busy, events, now: at(0, 6), previous: pinned });
  assert.deepEqual(r.blocks, pinned);
  assert.deepEqual(r.issues.map((i) => [i.kind, i.block_id, i.shortfall_minutes, i.because, i.options]), [
    ['locked_conflict', pinned[0].id, 40, [{ type: 'event', id: 'm', title: 'Call', minutes: 20 }, { type: 'travel', minutes: 20 }], [{ action: 'unlock', block_id: pinned[0].id }]],
  ]);
});

test('a hard deadline that cannot be met because of sleep says so', () => {
  const busy = [{ start_ts: at(-1, 23), end_ts: at(0, 9), type: 'sleep' }];
  const report = task({ id: 'r', duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: at(0, 12), deadline_kind: 'hard' });
  const r = plan({ tasks: [report], windows: [win('work', at(0, 6), at(0, 12))], busy, now: at(0, 6) });
  assert.deepEqual(spans(r), [['r', at(0, 9), at(0, 12)]]);
  const [issue] = r.issues;
  assert.equal(issue.kind, 'hard_deadline_miss');
  assert.equal(issue.shortfall_minutes, 60);
  assert.deepEqual(issue.because.find((b) => b.type === 'sleep'), { type: 'sleep', minutes: 180 });
  assert.equal(issue.window.available_minutes, 180);
});

test('windows that overlap across areas never double-book', () => {
  const windows = [win('work', at(0, 9), at(0, 17)), win('personal', at(0, 12), at(0, 20))];
  const tasks = [task({ id: 'w', duration_minutes: 240, created_at: 1 }), task({ id: 'p', category: 'personal', duration_minutes: 240, created_at: 2 })];
  const r = plan({ tasks, windows, now: at(0, 9) });
  assert.deepEqual(spans(r), [['w', at(0, 9), at(0, 13)], ['p', at(0, 13), at(0, 17)]]);
});

test('busy time that overlaps an event or other busy time is taken once', () => {
  // Commute 08:00–09:30 and travel 09:00–10:00 around a 09:45 event: the first free start is 10:30.
  const busy = [{ start_ts: at(0, 8), end_ts: at(0, 9, 30), type: 'commute' }, { start_ts: at(0, 9), end_ts: at(0, 10), type: 'travel' }];
  const events = [{ id: 'm', title: 'Call', start_ts: at(0, 9, 45), end_ts: at(0, 10, 20) }];
  const r = plan({ tasks: [task({ id: 'w' })], windows: [win('work', at(0, 8), at(0, 17))], busy, events, now: at(0, 7) });
  assert.deepEqual(spans(r), [['w', at(0, 10, 30), at(0, 11, 30)]]);
});

test('the hard list names sleep and travel', () => {
  for (const name of ['sleep', 'travel', 'commute']) assert.ok(HARD_INPUTS.includes(name), name);
});

test('without windows the plan comes from the weekday hours, and the result has an empty shape', () => {
  const hours = { ...off, mon: { enabled: true, start: '09:00', end: '17:00' } };
  const r = plan({ tasks: [task({ id: 'w' })], settings: { horizonDays: 7, workHours: hours, personalHours: off }, now: at(0, 8) });
  assert.deepEqual(spans(r), [['w', at(0, 9), at(0, 10)]]);
  assert.deepEqual(r.shape, []);
  assert.deepEqual(r.relaxed, []);
});
