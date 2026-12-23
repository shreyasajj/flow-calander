// Unit: focus sessions and recovery (the rules of a day's shape), with exact times. Runs in UTC;
// Monday 2030-01-07, work 09:00–17:00 unless a test says otherwise. Sessions of 150 minutes (up to
// 180 to finish a task), a break of 45 after a session of at least 60.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const MONDAY = Date.UTC(2030, 0, 7);
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;
const off = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: false, start: '09:00', end: '17:00' }]));
const settings = { horizonDays: 7, workHours: off, personalHours: off };
const win = (area, start_ts, end_ts) => ({ start_ts, end_ts, area, discretionary: false });
const RULES = { focus: { preferred: 150, min: 60, max: 180 }, recovery: { minutes: 45, min: 15 } };
const week = (area, from, to) => Array.from({ length: 7 }, (_, d) => win(area, at(d, from), at(d, to)));

let n = 0;
const task = (over = {}) => ({
  id: `t${++n}`, title: `Task ${n}`, priority: 'medium', status: 'todo', category: 'work',
  duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: 1, ...over,
});
const plan = (input) => planSchedule({ settings, events: [], busy: [], windows: week('work', 9, 17), now: at(0, 9), shape: RULES, ...input, makeId: () => `b${++n}` });
const spans = (r) => r.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]);
const rows = (r, kind = 'recovery') => r.shape.filter((x) => x.kind === kind).map(({ kind: _, ...x }) => x);

test('a three-hour free morning yields one session and a break', () => {
  // ROADMAP acceptance: a six-hour task first in pass order, five 15-minute tasks behind it, a
  // meeting 12:00–17:00: one block 09:00–11:30 and a break, nothing else before noon.
  const long = task({ id: 'long', duration_minutes: 360, priority: 'high' });
  const small = Array.from({ length: 5 }, (_, i) => task({ id: `s${i}`, duration_minutes: 15, min_chunk_minutes: 15, created_at: 2 + i }));
  const meeting = { id: 'm', title: 'Meeting', start_ts: at(0, 12), end_ts: at(0, 17) };
  const r = plan({ tasks: [long, ...small], events: [meeting] });
  const morning = spans(r).filter(([, s]) => s < at(0, 12));
  assert.deepEqual(morning, [['long', at(0, 9), at(0, 11, 30)]]);
  // The break runs to 12:15; the row is clipped at the meeting.
  assert.deepEqual(rows(r).filter((x) => x.start_ts < at(0, 12)), [{ start_ts: at(0, 11, 30), end_ts: at(0, 12), task_id: 'long' }]);
});

test('a three-hour task in a three-hour morning is one block of three hours, with a break after it', () => {
  const r = plan({ tasks: [task({ id: 'a', duration_minutes: 180 }), task({ id: 'b', duration_minutes: 60, created_at: 2 })] });
  assert.deepEqual(spans(r), [['a', at(0, 9), at(0, 12)], ['b', at(0, 12, 45), at(0, 13, 45)]]);
  assert.deepEqual(rows(r), [{ start_ts: at(0, 12), end_ts: at(0, 12, 45), task_id: 'a' }, { start_ts: at(0, 13, 45), end_ts: at(0, 14, 30), task_id: 'b' }]);
});

test('an eight-hour task in a working day is 150, break, 150, break, 90, and the rest tomorrow', () => {
  const r = plan({ tasks: [task({ id: 'w', duration_minutes: 480 })] });
  assert.deepEqual(spans(r).slice(0, 3), [['w', at(0, 9), at(0, 11, 30)], ['w', at(0, 12, 15), at(0, 14, 45)], ['w', at(0, 15, 30), at(0, 17)]]);
  assert.deepEqual(spans(r)[3], ['w', at(1, 9), at(1, 10, 30)]);
  assert.deepEqual(rows(r).map((x) => x.start_ts), [at(0, 11, 30), at(0, 14, 45), at(0, 17), at(1, 10, 30)]);
});

test('a 170-minute task is one block; a 200-minute task is 150 and 50', () => {
  assert.deepEqual(spans(plan({ tasks: [task({ id: 'a', duration_minutes: 170 })] })), [['a', at(0, 9), at(0, 11, 50)]]);
  assert.deepEqual(spans(plan({ tasks: [task({ id: 'b', duration_minutes: 200 })] })), [['b', at(0, 9), at(0, 11, 30)], ['b', at(0, 12, 15), at(0, 13, 5)]]);
});

test('a meeting after a session is the break', () => {
  const meeting = { id: 'm', title: 'Meeting', start_ts: at(0, 11, 30), end_ts: at(0, 12, 30) };
  const r = plan({ tasks: [task({ id: 'w', duration_minutes: 300 })], events: [meeting] });
  assert.deepEqual(spans(r).slice(0, 2), [['w', at(0, 9), at(0, 11, 30)], ['w', at(0, 12, 30), at(0, 15)]]);
  // The break is spent in the meeting: no row is left for it.
  assert.ok(!rows(r).some((x) => x.start_ts < at(0, 12, 30)));
});

test("the evening's first block waits for the break after the working day", () => {
  const windows = [win('work', at(0, 14, 30), at(0, 17)), win('personal', at(0, 17, 30), at(0, 21))];
  const r = plan({ windows, now: at(0, 14), tasks: [task({ id: 'w', duration_minutes: 150 }), task({ id: 'p', category: 'personal', created_at: 2 })] });
  assert.deepEqual(spans(r), [['w', at(0, 14, 30), at(0, 17)], ['p', at(0, 17, 45), at(0, 18, 45)]]);
});

test('a session shorter than the minimum needs no break', () => {
  // 45 minutes, then a meeting: the next task starts when the meeting ends, and no break is shown.
  const meeting = { id: 'm', title: 'Meeting', start_ts: at(0, 9, 45), end_ts: at(0, 10, 15) };
  const r = plan({ events: [meeting], tasks: [task({ id: 'a', duration_minutes: 45 }), task({ id: 'b', duration_minutes: 30, created_at: 2 })] });
  assert.deepEqual(spans(r), [['a', at(0, 9), at(0, 9, 45)], ['b', at(0, 10, 15), at(0, 10, 45)]]);
  assert.deepEqual(rows(r), []);
});

test('a block kept from the last plan is not shortened to fit the rules', () => {
  // A plan made without rules: four hours in one block. With rules it stays, and nothing new joins it.
  const kept = { id: 'k', task_id: 'w', start_ts: at(0, 9), end_ts: at(0, 13), seq: 0, locked: 0 };
  const r = plan({ tasks: [task({ id: 'w', duration_minutes: 240 }), task({ id: 'o', duration_minutes: 60, created_at: 2 })], previous: [kept] });
  assert.deepEqual(spans(r), [['w', at(0, 9), at(0, 13)], ['o', at(0, 13, 45), at(0, 14, 45)]]);
});

test('a piece is shortened so the block after it still gets its break', () => {
  // A pinned block 12:00–13:00; a long task placed before it ends by 11:15, 45 minutes before it.
  const pin = { id: 'p', task_id: 'pinned', start_ts: at(0, 12), end_ts: at(0, 13), seq: 0, locked: 1 };
  const r = plan({ tasks: [task({ id: 'pinned' }), task({ id: 'w', duration_minutes: 300, created_at: 2 })], previous: [pin] });
  assert.deepEqual(spans(r).slice(0, 2), [['w', at(0, 9), at(0, 11, 15)], ['pinned', at(0, 12), at(0, 13)]]);
});

test('a piece may join the session after it when the whole stays within the maximum', () => {
  // A pinned hour 10:00–11:00 and a 60-minute task: 09:00–10:00 joins it, a session of two hours.
  const pin = { id: 'p', task_id: 'pinned', start_ts: at(0, 10), end_ts: at(0, 11), seq: 0, locked: 1 };
  const r = plan({ tasks: [task({ id: 'pinned' }), task({ id: 'w', duration_minutes: 60, created_at: 2 })], previous: [pin] });
  assert.deepEqual(spans(r), [['w', at(0, 9), at(0, 10)], ['pinned', at(0, 10), at(0, 11)]]);
  assert.deepEqual(rows(r), [{ start_ts: at(0, 11), end_ts: at(0, 11, 45), task_id: 'pinned' }]);
});

test('a session that ended a moment ago still demands its break', () => {
  // The last plan's block 09:00–11:30 has ended; it is 11:31.
  const done = { id: 'd', task_id: 'gone', start_ts: at(0, 9), end_ts: at(0, 11, 30), seq: 0, locked: 0 };
  const r = plan({ now: at(0, 11, 31), previous: [done], tasks: [task({ id: 'w', duration_minutes: 60 })] });
  assert.deepEqual(spans(r), [['w', at(0, 12, 15), at(0, 13, 15)]]);
  assert.deepEqual(rows(r)[0], { start_ts: at(0, 11, 30), end_ts: at(0, 12, 15), task_id: 'gone' });
});

test('a break outlives the block it follows', () => {
  // The block is no longer stored; the break of the last plan is: nothing starts before its end.
  const r = plan({
    now: at(0, 11, 31), tasks: [task({ id: 'w', duration_minutes: 60 })],
    previousShape: [{ kind: 'recovery', start_ts: at(0, 11, 30), end_ts: at(0, 12, 15), task_id: 'gone' }],
  });
  assert.deepEqual(spans(r), [['w', at(0, 12, 15), at(0, 13, 15)]]);
  assert.deepEqual(rows(r)[0], { start_ts: at(0, 11, 30), end_ts: at(0, 12, 15), task_id: 'gone' });
  // A break whose session is still stored is worked out from it: here that session was dropped
  // (its task is done), so its break goes too.
  const stored = { id: 's', task_id: 'done', start_ts: at(0, 10), end_ts: at(0, 12), seq: 0, locked: 0 };
  const later = plan({
    now: at(0, 11, 31), previous: [stored], tasks: [task({ id: 'x', duration_minutes: 60 })],
    previousShape: [{ kind: 'recovery', start_ts: at(0, 12), end_ts: at(0, 12, 45), task_id: 'done' }],
  });
  assert.deepEqual(spans(later), [['x', at(0, 11, 45), at(0, 12, 45)]]);
});

test('a break that has not begun holds nothing once its session is gone', () => {
  // The session of this evening's break was deleted (its task too): the stored row is not a break
  // in progress, and today's work is planned from 09:00 as if it had never been there.
  const r = plan({
    now: at(0, 7), tasks: [task({ id: 'w', duration_minutes: 60 })],
    previousShape: [{ kind: 'recovery', start_ts: at(0, 21), end_ts: at(0, 21, 45), task_id: 'deleted' }],
  });
  assert.deepEqual(spans(r), [['w', at(0, 9), at(0, 10)]]);
  assert.deepEqual(rows(r), [{ start_ts: at(0, 10), end_ts: at(0, 10, 45), task_id: 'w' }], 'only the break of its own session');
});

test('a way there may be spent in a break, and the gap is the larger of the two', () => {
  // After a session ending 11:30, a task with 30 minutes to get there: the break (45) decides.
  const a = task({ id: 'a', duration_minutes: 150 });
  const b = task({ id: 'b', duration_minutes: 60, travel_before_minutes: 30, created_at: 2 });
  const r = plan({ tasks: [a, b] });
  assert.deepEqual(spans(r), [['a', at(0, 9), at(0, 11, 30)], ['b', at(0, 12, 15), at(0, 13, 15)]]);
  // A lead-in longer than the break decides the gap.
  const c = task({ id: 'c', duration_minutes: 60, travel_before_minutes: 60, created_at: 2 });
  assert.deepEqual(spans(plan({ tasks: [a, c] }))[1], ['c', at(0, 12, 30), at(0, 13, 30)]);
});

test('travel after a meeting and the lead-in of the next task overlap', () => {
  // The meeting ends 15:00 with 30 minutes back; a task with a 20-minute lead-in starts at 15:30.
  const meeting = { id: 'm', title: 'Client', start_ts: at(0, 14), end_ts: at(0, 15) };
  const busy = [{ start_ts: at(0, 15), end_ts: at(0, 15, 30), type: 'travel', event_id: 'm' }];
  const r = plan({ now: at(0, 14), events: [meeting], busy, tasks: [task({ id: 'e', travel_before_minutes: 20 })] });
  assert.deepEqual(spans(r), [['e', at(0, 15, 30), at(0, 16, 30)]]);
});

test('without rules nothing changes', () => {
  const tasks = [task({ id: 'w', duration_minutes: 480 })];
  const plain = planSchedule({ settings, events: [], busy: [], windows: week('work', 9, 17), now: at(0, 9), tasks, makeId: () => 'x' });
  assert.deepEqual(spans(plain), [['w', at(0, 9), at(0, 17)]]);
  assert.deepEqual(plain.shape, []);
});
