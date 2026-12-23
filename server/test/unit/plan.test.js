process.env.TZ = 'UTC'; // These examples are written on the UTC clock; the *-zone files cover other zones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeIntervals, subtractBusy, computeFreeSlots, taskOrder, parseHM, planSchedule, dayWindows, GRID_MS, hardOrder, HARD_INPUTS, SOFT_INPUTS, FREEZE_MINUTES } from '../../src/plan.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
// Tests run with TZ=UTC (see package.json), so local dates are UTC dates.
const MONDAY = Date.UTC(2030, 0, 7); // 2030-01-07 is a Monday
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;

const allOff = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: false, start: '09:00', end: '17:00' }]));
const weekdays = (start, end) => ({
  ...allOff,
  ...Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, { enabled: true, start, end }])),
});
const settings = (over = {}) => ({ horizonDays: 7, workHours: weekdays('09:00', '17:00'), personalHours: weekdays('18:00', '20:00'), ...over });

let n = 0;
const task = (over = {}) => ({
  id: `t${++n}`, title: 'Task', priority: 'medium', status: 'todo', category: 'work',
  duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: n, ...over,
});
const plan = (tasks, events = [], s = settings(), now = at(0, 8)) =>
  planSchedule({ tasks, events, settings: s, now, makeId: () => `b${++n}` });
const blocksOf = (r, id) => r.blocks.filter((b) => b.task_id === id);
const overlaps = (a, b) => a.start_ts < b.end_ts && b.start_ts < a.end_ts;

test('parseHM converts HH:MM to ms since midnight', () => {
  assert.equal(parseHM('00:00'), 0);
  assert.equal(parseHM('09:30'), 9.5 * H);
});

test('mergeIntervals merges overlapping and touching intervals', () => {
  assert.deepEqual(mergeIntervals([[5, 7], [1, 3], [2, 4], [7, 9]]), [[1, 4], [5, 9]]);
  assert.deepEqual(mergeIntervals([]), []);
});

test('subtractBusy carves busy time out of a window', () => {
  assert.deepEqual(subtractBusy(0, 10, [[2, 4], [6, 7]]), [
    { start: 0, end: 2 }, { start: 4, end: 6 }, { start: 7, end: 10 },
  ]);
  assert.deepEqual(subtractBusy(0, 10, [[-5, 20]]), []);
  assert.deepEqual(subtractBusy(0, 10, []), [{ start: 0, end: 10 }]);
});

test('subtractBusy ignores busy time that starts after the window', () => {
  assert.deepEqual(subtractBusy(0, 10, [[2, 4], [12, 15]]), [{ start: 0, end: 2 }, { start: 4, end: 10 }]);
});

test('computeFreeSlots only yields enabled days inside the horizon, minus busy time', () => {
  const hours = weekdays('09:00', '17:00');
  const slots = computeFreeSlots(hours, [[at(0, 12), at(0, 13)]], at(0, 8), at(7, 0));
  // Mon split by the meeting, then Tue–Fri whole days; no weekend.
  assert.equal(slots.length, 6);
  assert.deepEqual(slots[0], { start: at(0, 9), end: at(0, 12) });
  assert.deepEqual(slots[1], { start: at(0, 13), end: at(0, 17) });
  assert.deepEqual(slots[5], { start: at(4, 9), end: at(4, 17) });
});

test('computeFreeSlots never offers time in the past', () => {
  const slots = computeFreeSlots(weekdays('09:00', '17:00'), [], at(0, 15), at(1, 0));
  assert.deepEqual(slots, [{ start: at(0, 15), end: at(0, 17) }]);
});

test('taskOrder: in-progress, then ASAP, then earliest deadline, then priority, then age', () => {
  const sorted = [
    task({ id: 'low', priority: 'low', created_at: 1 }),
    task({ id: 'high', priority: 'high', created_at: 2 }),
    task({ id: 'deadline', priority: 'low', deadline_ts: at(2, 0), created_at: 3 }),
    task({ id: 'asap', priority: 'asap', created_at: 4 }),
    task({ id: 'doing', priority: 'low', status: 'in_progress', created_at: 5 }),
  ].sort(taskOrder).map((t) => t.id);
  assert.deepEqual(sorted, ['doing', 'asap', 'deadline', 'high', 'low']);
});

test('work tasks land in work hours, personal tasks in personal hours', () => {
  const w = task({ category: 'work' });
  const p = task({ category: 'personal' });
  const r = plan([w, p]);
  const [wb] = blocksOf(r, w.id);
  const [pb] = blocksOf(r, p.id);
  assert.deepEqual([wb.start_ts, wb.end_ts], [at(0, 9), at(0, 10)]);
  assert.deepEqual([pb.start_ts, pb.end_ts], [at(0, 18), at(0, 19)]);
});

test('tasks are scheduled around events', () => {
  const t = task({ duration_minutes: 120, min_chunk_minutes: 120 });
  const r = plan([t], [{ start_ts: at(0, 9), end_ts: at(0, 10) }]);
  assert.deepEqual(blocksOf(r, t.id).map((b) => [b.start_ts, b.end_ts]), [[at(0, 10), at(0, 12)]]);
});

test('long tasks are chunked, never below the minimum chunk size', () => {
  // Free: 9:00-9:15 (too small), 10:00-11:00, 12:00-17:00 → 60 + 60 for a 2h task.
  const t = task({ duration_minutes: 120, min_chunk_minutes: 60 });
  const r = plan([t], [
    { start_ts: at(0, 9, 15), end_ts: at(0, 10) },
    { start_ts: at(0, 11), end_ts: at(0, 12) },
  ]);
  const chunks = blocksOf(r, t.id).map((b) => [b.start_ts, b.end_ts]);
  assert.deepEqual(chunks, [[at(0, 10), at(0, 11)], [at(0, 12), at(0, 13)]]);
  assert.equal(r.health[t.id].unscheduledMinutes, 0);
});

test('overlapping work and personal windows never double-book', () => {
  const s = settings({ workHours: weekdays('09:00', '12:00'), personalHours: weekdays('09:00', '12:00') });
  const tasks = [task({ category: 'work', duration_minutes: 90 }), task({ category: 'personal', duration_minutes: 90 })];
  const r = plan(tasks, [], s);
  assert.equal(r.blocks.length, 2);
  assert.equal(overlaps(r.blocks[0], r.blocks[1]), false);
});

test('tasks that cannot finish before their deadline are flagged at risk', () => {
  const t = task({ duration_minutes: 120, min_chunk_minutes: 120, deadline_ts: at(0, 10) });
  const r = plan([t]);
  assert.equal(r.health[t.id].atRisk, true);
  assert.equal(r.health[t.id].missesDeadline, true);
});

test('tasks that do not fit in the horizon report unscheduled minutes', () => {
  const t = task({ duration_minutes: 100 * 60, min_chunk_minutes: 60 });
  const r = plan([t]);
  assert.equal(r.health[t.id].atRisk, true);
  assert.equal(r.health[t.id].unscheduledMinutes, 100 * 60 - 5 * 8 * 60);
});

test('higher-priority work gets the earliest slot', () => {
  const low = task({ priority: 'low', created_at: 1 });
  const asap = task({ priority: 'asap', created_at: 2 });
  const r = plan([low, asap]);
  assert.equal(blocksOf(r, asap.id)[0].start_ts, at(0, 9));
  assert.equal(blocksOf(r, low.id)[0].start_ts, at(0, 10));
});

test('scheduling starts on the next 15-minute boundary after now', () => {
  const t = task({ duration_minutes: 30 });
  const r = plan([t], [], settings(), at(0, 9, 7));
  assert.equal(blocksOf(r, t.id)[0].start_ts, at(0, 9, 15));
});

test('a task that fits before an earlier-planned block gets no extra time after it', () => {
  // Personal hours overlap work hours at lunch; the personal task is planned first (higher priority).
  const s = settings({ personalHours: weekdays('12:00', '13:00') });
  const lunch = task({ category: 'personal', priority: 'high', duration_minutes: 60 });
  const quick = task({ duration_minutes: 30 });
  const r = plan([lunch, quick], [], s);
  assert.deepEqual(blocksOf(r, lunch.id).map((b) => [b.start_ts, b.end_ts]), [[at(0, 12), at(0, 13)]]);
  assert.deepEqual(blocksOf(r, quick.id).map((b) => [b.start_ts, b.end_ts]), [[at(0, 9), at(0, 9, 30)]]);
});

// ---------- repairs: the grid, the minimum block, the order ----------

const spans = (r, id) => blocksOf(r, id).map((b) => [b.start_ts, b.end_ts]);

test('a block after an event that ends off the grid starts on the next quarter hour', () => {
  const t = task({ duration_minutes: 30 });
  const r = plan([t], [{ start_ts: at(0, 9), end_ts: at(0, 10, 5) }]);
  assert.deepEqual(spans(r, t.id), [[at(0, 10, 15), at(0, 10, 45)]]);
});

test('after a 50-minute task the next one starts on the quarter hour', () => {
  const first = task({ duration_minutes: 50, priority: 'high' });
  const second = task({ duration_minutes: 30 });
  const r = plan([first, second]);
  assert.deepEqual(spans(r, first.id), [[at(0, 9), at(0, 9, 50)]]);
  assert.deepEqual(spans(r, second.id), [[at(0, 10), at(0, 10, 30)]]);
  for (const b of r.blocks) assert.equal(b.start_ts % GRID_MS, 0);
});

test('a 90-minute task with a 60-minute minimum is never left a 30-minute tail', () => {
  // Free 09:00-10:00, then 11:00-17:00.
  const t = task({ duration_minutes: 90, min_chunk_minutes: 60 });
  const r = plan([t], [{ start_ts: at(0, 10), end_ts: at(0, 11) }]);
  const chunks = spans(r, t.id);
  assert.ok(chunks.length === 1 || chunks.every(([s, e]) => e - s >= 60 * MIN), JSON.stringify(chunks));
  assert.deepEqual(chunks, [[at(0, 11), at(0, 12, 30)]]);
  assert.equal(r.health[t.id].unscheduledMinutes, 0);
});

test('a gap is shortened so the rest still makes a whole block', () => {
  // Free 09:00-11:00, then 12:00-17:00: 150 minutes become 90 + 60, not 120 + 30.
  const t = task({ duration_minutes: 150, min_chunk_minutes: 60 });
  const r = plan([t], [{ start_ts: at(0, 11), end_ts: at(0, 12) }]);
  assert.deepEqual(spans(r, t.id), [[at(0, 9), at(0, 10, 30)], [at(0, 12), at(0, 13)]]);
});

test('a task shorter than its minimum is one block', () => {
  // A 30-minute gap first: the 30-minute task fits it whole, though its minimum is an hour.
  const t = task({ duration_minutes: 30, min_chunk_minutes: 60 });
  const r = plan([t], [{ start_ts: at(0, 9, 30), end_ts: at(0, 12) }]);
  assert.deepEqual(spans(r, t.id), [[at(0, 9), at(0, 9, 30)]]);
});

test('a window may run past midnight', () => {
  const hours = { ...allOff, mon: { enabled: true, start: '22:00', end: '26:00' } };
  assert.deepEqual(dayWindows(hours, at(0, 0), at(2, 0)), [[at(0, 22), at(1, 2)]]);
  // Clipped to the range asked for, and a window that ends before it starts is nothing.
  assert.deepEqual(dayWindows(hours, at(1, 1), at(2, 0)), [[at(1, 1), at(1, 2)]]);
  assert.deepEqual(dayWindows({ ...allOff, mon: { enabled: true, start: '17:00', end: '09:00' } }, at(0, 0), at(1, 0)), []);
});

test('two tasks created in the same instant are ordered by id', () => {
  const b = task({ id: 'same-b', created_at: 5 });
  const a = task({ id: 'same-a', created_at: 5 });
  const r = plan([b, a]);
  assert.equal(blocksOf(r, 'same-a')[0].start_ts, at(0, 9));
  assert.equal(blocksOf(r, 'same-b')[0].start_ts, at(0, 10));
  assert.equal(taskOrder(a, b) < 0, true);
  assert.equal(taskOrder(b, a) > 0, true);
});

test('blocks come back in time order', () => {
  // The urgent task is placed first but lands after the meeting; the later one takes the hour before it.
  const urgent = task({ priority: 'asap', duration_minutes: 120, min_chunk_minutes: 120 });
  const later = task({ duration_minutes: 60, min_chunk_minutes: 30 });
  const r = plan([urgent, later], [{ start_ts: at(0, 10), end_ts: at(0, 10, 30) }]);
  assert.deepEqual(r.blocks.map((b) => b.task_id), [later.id, urgent.id]);
  const starts = r.blocks.map((b) => b.start_ts);
  assert.deepEqual(starts, [...starts].sort((x, y) => x - y));
});

// ---------- hard and soft deadlines, earliest start, work already done ----------

test('a hard deadline is planned before an ASAP task that would crowd it out', () => {
  const rush = task({ priority: 'asap', duration_minutes: 8 * 60 });
  const report = task({ duration_minutes: 120, min_chunk_minutes: 120, deadline_ts: at(0, 12), deadline_kind: 'hard' });
  const r = plan([rush, report]);
  assert.deepEqual(spans(r, report.id), [[at(0, 9), at(0, 11)]]);
  assert.deepEqual(r.health[report.id], { unscheduledMinutes: 0, atRisk: false, missesDeadline: false });
  assert.equal(blocksOf(r, rush.id)[0].start_ts, at(0, 11));
});

test('a soft deadline orders as before', () => {
  const rush = task({ priority: 'asap', duration_minutes: 8 * 60 });
  const report = task({ duration_minutes: 120, min_chunk_minutes: 120, deadline_ts: at(0, 12), deadline_kind: 'soft' });
  const r = plan([rush, report]);
  assert.deepEqual(spans(r, rush.id), [[at(0, 9), at(0, 17)]]);
  assert.deepEqual(spans(r, report.id), [[at(1, 9), at(1, 11)]]);
  assert.equal(r.health[report.id].missesDeadline, true);
  assert.equal(r.health[report.id].atRisk, true);
});

test('hard deadlines are served earliest first', () => {
  const later = task({ priority: 'asap', created_at: 0, duration_minutes: 120, min_chunk_minutes: 120, deadline_ts: at(0, 15), deadline_kind: 'hard' });
  const sooner = task({ priority: 'low', duration_minutes: 120, min_chunk_minutes: 120, deadline_ts: at(0, 11), deadline_kind: 'hard' });
  const r = plan([later, sooner]);
  assert.deepEqual(spans(r, sooner.id), [[at(0, 9), at(0, 11)]]);
  assert.deepEqual(spans(r, later.id), [[at(0, 11), at(0, 13)]]);
  // Ties: priority, then age, then id.
  const tie = (over) => task({ deadline_ts: at(1, 0), deadline_kind: 'hard', created_at: 1, ...over });
  const sorted = [tie({ id: 'h-c', priority: 'low' }), tie({ id: 'h-b', created_at: 2 }), tie({ id: 'h-z' }), tie({ id: 'h-a' })].sort(hardOrder);
  assert.deepEqual(sorted.map((t) => t.id), ['h-a', 'h-z', 'h-b', 'h-c']);
});

test('an in-progress task without a deadline waits for a hard one', () => {
  const doing = task({ status: 'in_progress', duration_minutes: 8 * 60 });
  const due = task({ duration_minutes: 60, deadline_ts: at(0, 10), deadline_kind: 'hard' });
  const r = plan([doing, due]);
  assert.deepEqual(spans(r, due.id), [[at(0, 9), at(0, 10)]]);
  assert.equal(blocksOf(r, doing.id)[0].start_ts, at(0, 10));
});

test("nothing starts before a task's earliest start", () => {
  const t = task({ duration_minutes: 60, earliest_start_ts: at(2, 13, 10) });
  const r = plan([t]);
  assert.deepEqual(spans(r, t.id), [[at(2, 13, 15), at(2, 14, 15)]]);
  // An earliest start already passed changes nothing.
  const past = task({ duration_minutes: 60, earliest_start_ts: at(0, 0) });
  assert.deepEqual(spans(plan([past]), past.id), [[at(0, 9), at(0, 10)]]);
});

test('work already done is not planned again', () => {
  const t = task({ duration_minutes: 120, min_chunk_minutes: 120, done_minutes: 45 });
  const r = plan([t]);
  assert.deepEqual(spans(r, t.id), [[at(0, 9), at(0, 10, 15)]]);
  const finished = task({ duration_minutes: 60, done_minutes: 90, deadline_ts: at(0, 8, 30), deadline_kind: 'hard' });
  const r2 = plan([finished]);
  assert.deepEqual(blocksOf(r2, finished.id), []);
  assert.deepEqual(r2.health[finished.id], { unscheduledMinutes: 0, atRisk: false, missesDeadline: false });
});

test('the mapping of the six deadline kinds', () => {
  // docs/SCHEDULING.md §4: each kind against an eight-hour ASAP task that fills Monday.
  const subject = { duration_minutes: 120, min_chunk_minutes: 120 };
  const kinds = [
    ['hard deadline', { deadline_ts: at(0, 12), deadline_kind: 'hard' }, [at(0, 9), at(0, 11)], false],
    ['externally promised', { deadline_ts: at(0, 12), deadline_kind: 'hard', commitment: 'external' }, [at(0, 9), at(0, 11)], false],
    ['preferred completion date', { deadline_ts: at(0, 12), deadline_kind: 'soft' }, [at(1, 9), at(1, 11)], true],
    ['flexible target', { deadline_ts: at(0, 12), deadline_kind: 'soft', priority: 'low' }, [at(1, 9), at(1, 11)], true],
    ['earliest possible start', { earliest_start_ts: at(1, 13) }, [at(1, 13), at(1, 15)], false],
    ['no deadline', {}, [at(1, 9), at(1, 11)], false],
  ];
  for (const [kind, fields, expected, late] of kinds) {
    const t = task({ ...subject, ...fields });
    const r = plan([task({ priority: 'asap', duration_minutes: 8 * 60 }), t]);
    assert.deepEqual(spans(r, t.id), [expected], kind);
    assert.equal(r.health[t.id].missesDeadline, late, kind);
  }
});

test('the hard and soft lists are what the documents say', () => {
  assert.deepEqual(HARD_INPUTS, ['event', 'locked_block', 'frozen_block', 'availability', 'earliest_start', 'hard_deadline', 'sleep', 'travel', 'commute']);
  assert.deepEqual(SOFT_INPUTS, ['previous_position', 'recovery', 'transition', 'utilisation_target', 'focus_length', 'soft_deadline', 'priority']);
});

// ---------- keeping the previous plan: pins, the freeze window, identity ----------

/** Plan again with `previous` (and `fresh`), as the store will. */
const again = (previous, tasks, events = [], now = at(0, 8), extra = {}) =>
  planSchedule({ tasks, events, settings: settings(), now, previous, makeId: () => `n${++n}`, ...extra });
const row = (id, t, start, end, over = {}) => ({ id, task_id: t.id, start_ts: start, end_ts: end, seq: 0, locked: 0, ...over });
const same = (r, b) => r.blocks.find((x) => x.id === b.id && x.start_ts === b.start_ts && x.end_ts === b.end_ts);

test('the freeze window is two hours', () => {
  assert.equal(FREEZE_MINUTES, 120);
});

test('planning again from its own result changes nothing', () => {
  const tasks = [task({ duration_minutes: 90 }), task({ priority: 'high', duration_minutes: 240, min_chunk_minutes: 60 }), task({ category: 'personal' })];
  const events = [{ id: 'e1', title: 'Standup', start_ts: at(0, 10), end_ts: at(0, 10, 20) }];
  const first = plan(tasks, events);
  const second = again(first.blocks, tasks, events);
  assert.deepEqual(second.blocks, first.blocks);
  assert.deepEqual(second.health, first.health);
  assert.deepEqual(again(second.blocks, tasks, events).blocks, first.blocks);
  assert.deepEqual(first.issues, []);
  // Every block carries its identity.
  for (const b of first.blocks) assert.deepEqual(Object.keys(b).sort(), ['end_ts', 'id', 'locked', 'seq', 'start_ts', 'task_id']);
});

test('a block that starts within two hours stays when a more urgent task arrives', () => {
  const a = task();
  const first = plan([a], [], settings(), at(0, 8, 30));
  assert.deepEqual(spans(first, a.id), [[at(0, 9), at(0, 10)]]);
  const urgent = task({ priority: 'asap' });
  const r = again(first.blocks, [a, urgent], [], at(0, 8, 30));
  assert.ok(same(r, first.blocks[0]), 'A is unchanged');
  assert.deepEqual(spans(r, urgent.id), [[at(0, 10), at(0, 11)]]);
});

test('a block in progress is kept, not restarted on the next quarter hour', () => {
  const a = task();
  const r = again([row('run', a, at(0, 9), at(0, 10))], [a], [], at(0, 9, 7));
  assert.deepEqual(r.blocks, [row('run', a, at(0, 9), at(0, 10))]);
});

test('a kept block that an event now covers is planned again, and only that task moves', () => {
  const [a, b, c] = [task({ created_at: 1 }), task({ created_at: 2 }), task({ created_at: 3 })];
  const first = plan([a, b, c]);
  const meeting = { id: 'm', title: 'Meeting', start_ts: at(0, 10), end_ts: at(0, 11) };
  const r = again(first.blocks, [a, b, c], [meeting]);
  const [ba, bb, bc] = [a, b, c].map((t) => blocksOf(first, t.id)[0]);
  assert.ok(same(r, ba) && same(r, bc), 'A and C stay');
  assert.deepEqual(blocksOf(r, b.id), [{ ...bb, start_ts: at(0, 12), end_ts: at(0, 13) }]);
});

test('beyond two hours, a task due sooner takes the place of one that can wait', () => {
  const busyMonday = [{ id: 'all-day', title: 'Workshop', start_ts: at(0, 9), end_ts: at(0, 17) }];
  const waits = task({ duration_minutes: 180, min_chunk_minutes: 180 });
  const first = plan([waits], busyMonday);
  assert.deepEqual(spans(first, waits.id), [[at(1, 9), at(1, 12)]]);
  const due = task({ duration_minutes: 180, min_chunk_minutes: 180, deadline_ts: at(1, 12) });
  const r = again(first.blocks, [waits, due], busyMonday);
  assert.deepEqual(spans(r, due.id), [[at(1, 9), at(1, 12)]]);
  assert.deepEqual(blocksOf(r, waits.id), [{ ...first.blocks[0], start_ts: at(1, 12), end_ts: at(1, 15) }]);
  assert.equal(r.health[due.id].atRisk, false);
  // A deadline the free time already meets moves nothing.
  const relaxed = task({ duration_minutes: 180, min_chunk_minutes: 180, deadline_ts: at(1, 17) });
  const r2 = again(first.blocks, [waits, relaxed], busyMonday);
  assert.ok(same(r2, first.blocks[0]));
  assert.deepEqual(spans(r2, relaxed.id), [[at(1, 12), at(1, 15)]]);
});

test('a released plan is used only when it is better', () => {
  // The personal report cannot be done by Tuesday noon either way, so releasing Tuesday morning
  // gains nothing: the waiting task keeps its place and the new one goes after it.
  const busyMonday = [{ id: 'all-day', title: 'Workshop', start_ts: at(0, 9), end_ts: at(0, 17) }];
  const waits = task();
  const first = plan([waits], busyMonday);
  assert.deepEqual(spans(first, waits.id), [[at(1, 9), at(1, 10)]]);
  const report = task({ category: 'personal', duration_minutes: 600, min_chunk_minutes: 60, deadline_ts: at(1, 12), deadline_kind: 'hard' });
  const eager = task({ priority: 'high' });
  const r = again(first.blocks, [waits, report, eager], busyMonday);
  assert.ok(same(r, first.blocks[0]), 'the kept block stays');
  assert.deepEqual(spans(r, eager.id), [[at(1, 10), at(1, 11)]]);
  assert.equal(r.health[report.id].atRisk, true);
  // A deadline already passed releases nothing.
  const overdue = task({ duration_minutes: 60, deadline_ts: at(0, 7), deadline_kind: 'hard' });
  const r2 = again(first.blocks, [waits, overdue], busyMonday);
  assert.ok(same(r2, first.blocks[0]));
  assert.equal(r2.health[overdue.id].atRisk, true);
});

test('a hard deadline never moves a block inside the freeze window', () => {
  const a = task({ duration_minutes: 120, min_chunk_minutes: 120 });
  const first = plan([a], [], settings(), at(0, 8, 30));
  const due = task({ duration_minutes: 120, min_chunk_minutes: 120, deadline_ts: at(0, 11), deadline_kind: 'hard' });
  const r = again(first.blocks, [a, due], [], at(0, 8, 30));
  assert.ok(same(r, first.blocks[0]), 'the frozen block stays');
  assert.deepEqual(spans(r, due.id), [[at(0, 11), at(0, 13)]]);
  assert.equal(r.health[due.id].atRisk, true);
});

test('a pinned block stays where it is, even outside working hours', () => {
  const a = task();
  const pinned = row('pin', a, at(0, 20, 30), at(0, 21, 30), { locked: 1, seq: 3 });
  const r = again([pinned], [a]);
  assert.deepEqual(r.blocks, [pinned]);
  assert.equal(r.health[a.id].unscheduledMinutes, 0);
});

test('a pinned block is shortened, not exceeded, when its task shrinks', () => {
  const a = task({ duration_minutes: 60 });
  const r = again([row('pin', a, at(0, 9), at(0, 11), { locked: 1 })], [a]);
  assert.deepEqual(r.blocks, [row('pin', a, at(0, 9), at(0, 10), { locked: 1 })]);
});

test('a pin shortened to what was left does not grow back when the estimate grows; the rest is planned elsewhere', () => {
  // A pin fixes when a task is worked on, never more time than it has left (docs/SCHEDULING.md §6, "A
  // pin and the work left"): stored shortened, it stays so when the estimate grows again.
  const shrunk = task({ duration_minutes: 60 });
  const first = again([row('pin', shrunk, at(0, 9), at(0, 11), { locked: 1 })], [shrunk]);
  assert.deepEqual(first.blocks, [row('pin', shrunk, at(0, 9), at(0, 10), { locked: 1 })]);
  const grown = { ...shrunk, duration_minutes: 120 };
  const second = again(first.blocks, [grown]);
  const pin = second.blocks.find((b) => b.id === 'pin');
  assert.deepEqual([pin.start_ts, pin.end_ts, pin.locked], [at(0, 9), at(0, 10), 1]);
  const elsewhere = second.blocks.filter((b) => b.id !== 'pin');
  assert.equal(elsewhere.reduce((sum, b) => sum + b.end_ts - b.start_ts, 0), 60 * 60 * 1000);
  assert.ok(elsewhere.every((b) => !b.locked && (b.start_ts >= at(0, 10) || b.end_ts <= at(0, 9))));
});

test('a pinned block goes when its task is done', () => {
  const a = task();
  assert.deepEqual(again([row('pin', a, at(0, 9), at(0, 10), { locked: 1 })], []).blocks, []);
  const finished = task({ done_minutes: 60 });
  assert.deepEqual(again([row('pin', finished, at(0, 9), at(0, 10), { locked: 1 })], [finished]).blocks, []);
});

test('a block that has ended is not carried', () => {
  const a = task({ duration_minutes: 60, done_minutes: 60 });
  assert.deepEqual(again([row('old', a, at(0, 9), at(0, 10))], [a], [], at(0, 11)).blocks, []);
});

test('an unfinished task whose block has ended is planned again from now', () => {
  const a = task();
  const r = again([row('old', a, at(0, 9), at(0, 10))], [a], [], at(0, 11));
  assert.deepEqual(r.blocks, [row('old', a, at(0, 11), at(0, 12))]);
});

test('a task that grows keeps its blocks and gains one', () => {
  const a = task({ duration_minutes: 120, min_chunk_minutes: 30 });
  const kept = row('kept', a, at(1, 13), at(1, 14));
  const r = again([kept], [a]);
  assert.ok(same(r, kept));
  assert.deepEqual(blocksOf(r, a.id).map((b) => [b.start_ts, b.end_ts, b.seq]), [[at(0, 9), at(0, 10), 1], [at(1, 13), at(1, 14), 0]]);
});

test('a task that shrinks keeps its earliest blocks', () => {
  const a = task({ duration_minutes: 60 });
  const early = row('early', a, at(0, 9), at(0, 10));
  const late = row('late', a, at(0, 13), at(0, 14), { seq: 1 });
  assert.deepEqual(again([late, early], [a]).blocks, [early]);
});

test('a task that changes area is planned afresh', () => {
  const a = task({ category: 'personal' });
  const r = again([row('was-work', a, at(1, 9), at(1, 10))], [a]);
  assert.deepEqual(r.blocks, [row('was-work', a, at(0, 18), at(0, 19))]);
});

test('a moved block keeps its id and seq', () => {
  const a = task();
  const moved = row('m', a, at(1, 9), at(1, 10), { seq: 4 });
  const r = again([moved], [a], [{ id: 'e', title: 'Dentist', start_ts: at(1, 9), end_ts: at(1, 10) }], at(1, 6));
  assert.deepEqual(r.blocks, [{ ...moved, start_ts: at(1, 10), end_ts: at(1, 11) }]);
});

test('the row of a pinned block that has ended is reused, unpinned', () => {
  const a = task({ duration_minutes: 120, min_chunk_minutes: 60 });
  const ended = row('ended', a, at(0, 6), at(0, 7), { locked: 1 });
  const r = again([ended], [a]);
  assert.deepEqual(blocksOf(r, a.id), [row('ended', a, at(0, 9), at(0, 11))]);
});

test('a new block takes the smallest free seq', () => {
  const a = task({ duration_minutes: 180, min_chunk_minutes: 60 });
  const r = again([row('s0', a, at(0, 9), at(0, 10)), row('s2', a, at(0, 11), at(0, 12), { seq: 2 })], [a]);
  assert.deepEqual(blocksOf(r, a.id).map((b) => [b.id, b.seq]), [['s0', 0], [blocksOf(r, a.id)[1].id, 1], ['s2', 2]]);
  assert.match(blocksOf(r, a.id)[1].id, /^n\d+$/);
  // (task_id, seq) is unique.
  assert.equal(new Set(r.blocks.map((b) => `${b.task_id}:${b.seq}`)).size, r.blocks.length);
});

test('a previous block of a deleted task is ignored', () => {
  const a = task();
  const r = again([row('gone', { id: 'deleted' }, at(0, 9), at(0, 10), { locked: 1 })], [a]);
  assert.deepEqual(spans(r, a.id), [[at(0, 9), at(0, 10)]]);
  assert.equal(r.blocks.some((b) => b.id === 'gone'), false);
});

test('a kept block before the earliest start or after a hard deadline is planned again', () => {
  const later = task({ earliest_start_ts: at(1, 12) });
  const r = again([row('early', later, at(1, 9), at(1, 10))], [later]);
  assert.deepEqual(r.blocks, [row('early', later, at(1, 12), at(1, 13))]);
  const due = task({ deadline_ts: at(1, 12), deadline_kind: 'hard' });
  const r2 = again([row('late', due, at(1, 13), at(1, 14))], [due]);
  assert.deepEqual(r2.blocks, [row('late', due, at(0, 9), at(0, 10))]);
});

test('fresh planning repacks everything except pins and the block in progress', () => {
  const [running, kept, pinned] = [task({ created_at: 1 }), task({ created_at: 2 }), task({ created_at: 3 })];
  const previous = [
    row('r', running, at(0, 9), at(0, 10)),
    row('k', kept, at(0, 13), at(0, 14)),
    row('p', pinned, at(0, 15), at(0, 16), { locked: 1 }),
  ];
  const tasks = [running, kept, pinned];
  assert.deepEqual(again(previous, tasks, [], at(0, 9, 7)).blocks, previous, 'without fresh nothing moves');
  const r = again(previous, tasks, [], at(0, 9, 7), { fresh: true });
  assert.deepEqual(r.blocks, [previous[0], { ...previous[1], start_ts: at(0, 10), end_ts: at(0, 11) }, previous[2]]);
});

// ---------- keeping positions: released while it helps, never at the price of a hard deadline ----------

/** Minutes short of hard deadlines, summed over `tasks`. */
const hardShort = (r, tasks) => tasks.filter((t) => t.deadline_kind === 'hard').reduce((sum, t) => {
  const before = blocksOf(r, t.id).reduce((s, b) => s + Math.max(0, Math.min(b.end_ts, t.deadline_ts) - b.start_ts), 0);
  return sum + Math.max(0, t.duration_minutes * MIN - before);
}, 0);
/** B (hard, 16 h due Wednesday 17:00) and C (no deadline, `cHours`) planned on Saturday with C held to Wednesday; then C is let go and A (hard, 8 h due Tuesday 17:00) arrives. */
function obligationsArrive(cHours) {
  const saturday = at(-2, 10);
  const b = task({ id: 'B', duration_minutes: 960, deadline_ts: at(2, 17), deadline_kind: 'hard', created_at: 1 });
  const c = task({ id: 'C', duration_minutes: cHours * 60, earliest_start_ts: at(2, 9), created_at: 1 });
  const first = again([], [b, c], [], saturday);
  assert.deepEqual(spans(first, 'C'), [[at(2, 9), at(2, 9 + cHours)]]);
  const a = task({ id: 'A', duration_minutes: 480, deadline_ts: at(1, 17), deadline_kind: 'hard', created_at: 2 });
  const tasks = [b, { ...c, earliest_start_ts: null }, a];
  return { tasks, now: saturday + MIN, result: again(first.blocks, tasks, [], saturday + MIN), first };
}

test('CASE 1: positions are released again when the released plan makes a later hard deadline late', () => {
  const { tasks, now, result } = obligationsArrive(4);
  assert.deepEqual(result.issues, [], 'A Monday, B Tuesday and Wednesday, C after');
  assert.deepEqual(spans(result, 'A'), [[at(0, 9), at(0, 17)]]);
  assert.deepEqual(spans(result, 'B'), [[at(1, 9), at(1, 17)], [at(2, 9), at(2, 17)]]);
  // The very next replan with nothing changed says the same.
  const next = again(result.blocks, tasks, [], now + 30 * 1000);
  assert.deepEqual(next.blocks, result.blocks);
  assert.deepEqual(next.issues, result.issues);
});

test('CASE 2: a position kept for a task with no deadline never makes a hard deadline miss', () => {
  const { tasks, now, result, first } = obligationsArrive(8);
  assert.equal(hardShort(result, tasks), 0);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(spans(result, 'C'), [[at(3, 9), at(3, 17)]]);
  // As good as planning afresh, and it holds.
  assert.equal(hardShort(again(first.blocks, tasks, [], now, { fresh: true }), tasks), 0);
  assert.deepEqual(again(result.blocks, tasks, [], now + 60 * 1000).blocks, result.blocks);
});

test('a released plan that is no better is not used (the release loop stops)', () => {
  // Releasing gains nothing here: the far task keeps its place although two deadlines are late.
  const busy = [{ id: 'w', title: 'Workshop', start_ts: at(0, 9), end_ts: at(1, 17) }];
  const far = task({ id: 'far', duration_minutes: 60 });
  const first = again([], [far], busy, at(0, 8));
  const tasks = [far, task({ id: 'x', duration_minutes: 600, deadline_ts: at(1, 12), deadline_kind: 'hard' }), task({ id: 'y', duration_minutes: 600, deadline_ts: at(1, 16), deadline_kind: 'hard' })];
  const r = again(first.blocks, tasks, busy, at(0, 8));
  assert.ok(same(r, first.blocks[0]), 'kept');
  assert.equal(hardShort(r, tasks), 1200 * MIN);
});

// ---------- work done and the block in progress ----------

/** Minutes of a task's blocks that count: from when work was last reported (before it, done_minutes covers a block in progress). */
const counted = (r, t, now) => blocksOf(r, t.id).reduce((s, b) => s + b.end_ts - Math.max(b.start_ts, Math.min(t.done_at ?? -Infinity, now)), 0) / MIN;

test('CASE 5: work reported during a block is not counted twice', () => {
  const w = task({ duration_minutes: 120, deadline_ts: at(0, 11), deadline_kind: 'hard' });
  const running = row('w1', w, at(0, 9), at(0, 11));
  const now = at(0, 10);
  // 60 of 120 reported done at 10:00: the hour still to come covers what is left; nothing is missed and nothing ends now.
  const sixty = { ...w, done_minutes: 60, done_at: now };
  const half = again([running], [sixty], [], now);
  assert.deepEqual(half.blocks, [running]);
  assert.deepEqual(half.issues, []);
  assert.deepEqual(again(half.blocks, [sixty], [], now + 30 * 1000).blocks, half.blocks, 'and it holds');
  // 30 of 120 reported: 90 left, one hour before the deadline: 30 minutes short, said at once and still 30 s later.
  const thirty = { ...w, done_minutes: 30, done_at: now };
  const quarter = again([running], [thirty], [], now);
  assert.ok(quarter.blocks.every((b) => b.end_ts > now), 'no block that has ended');
  assert.equal(counted(quarter, thirty, now) + 30 + quarter.health[w.id].unscheduledMinutes, 120);
  assert.equal(quarter.issues.find((i) => i.task_id === w.id)?.shortfall_minutes, 30);
  assert.equal(again(quarter.blocks, [thirty], [], now + 30 * 1000).issues.find((i) => i.task_id === w.id)?.shortfall_minutes, 30);
});

test('a block in progress counts from its start until work is reported, so time passing moves nothing', () => {
  const a = task({ duration_minutes: 120, deadline_ts: at(0, 11), deadline_kind: 'hard' });
  const running = row('run', a, at(0, 9), at(0, 11));
  for (const now of [at(0, 9, 7), at(0, 10), at(0, 10, 50)]) {
    const r = again([running], [a], [], now);
    assert.deepEqual(r.blocks, [running], 'nothing reported: the block is taken as being worked');
    assert.deepEqual(r.issues, []);
  }
  // Reported at 10:00 that only 30 minutes were done: from then on the block counts, before it done_minutes does.
  const reported = { ...a, done_minutes: 30, done_at: at(0, 10) };
  for (const now of [at(0, 10), at(0, 10, 20), at(0, 10, 40)]) {
    const r = again([running], [reported], [], now);
    assert.equal(r.issues.find((i) => i.task_id === a.id)?.shortfall_minutes, 30, 'the same 30 minutes, however late it is looked at');
  }
});

test('a block in progress that its task no longer needs is not kept as time in the past', () => {
  // Reported at 10:00 that 100 of 120 are done: 20 minutes are left, after now.
  const a = task({ duration_minutes: 120, done_minutes: 100, done_at: at(0, 10) });
  const r = again([row('run', a, at(0, 9), at(0, 11))], [a], [], at(0, 10));
  assert.deepEqual(spans(r, a.id), [[at(0, 9), at(0, 10, 20)]]);
  // A pin of the same task taking all that is left: the running block goes rather than ending in the past.
  const pinned = task({ duration_minutes: 60 });
  const r2 = again([row('run2', pinned, at(0, 9), at(0, 11)), row('pin', pinned, at(0, 14), at(0, 15), { locked: 1 })], [pinned], [], at(0, 10));
  assert.deepEqual(spans(r2, pinned.id), [[at(0, 14), at(0, 15)]]);
});

// ---------- the minimum block when part of a task is kept ----------

test('what is left after a kept block is never planned as a sliver below the minimum', () => {
  // 125 minutes left, a kept 120-minute block: the 5 left over are planned with it, not alone.
  const t = task({ duration_minutes: 150, done_minutes: 25, min_chunk_minutes: 30 });
  const kept = row('k', t, at(2, 9), at(2, 11));
  const r = again([kept], [t], [], at(0, 8));
  assert.equal(r.health[t.id].unscheduledMinutes, 0);
  for (const b of blocksOf(r, t.id)) assert.ok(b.end_ts - b.start_ts >= 30 * MIN, `${(b.end_ts - b.start_ts) / MIN} minutes`);
  assert.equal(blocksOf(r, t.id).reduce((s, b) => s + b.end_ts - b.start_ts, 0), 125 * MIN);
  assert.ok(r.blocks.some((b) => b.id === 'k'), 'the row is reused');
});

test('a kept block cut below the minimum by a shrinking task is planned again', () => {
  const t = task({ duration_minutes: 75, min_chunk_minutes: 30 });
  const r = again([row('a', t, at(1, 9), at(1, 10)), row('b', t, at(2, 9), at(2, 10), { seq: 1 })], [t]);
  for (const b of blocksOf(r, t.id)) assert.ok(b.end_ts - b.start_ts >= 30 * MIN, `${(b.end_ts - b.start_ts) / MIN} minutes`);
  assert.equal(r.health[t.id].unscheduledMinutes, 0);
});

// ---------- the horizon ----------

test('the horizon ends on the grid, so a block at its edge holds still', () => {
  const s = settings({ horizonDays: 1, workHours: Object.fromEntries(Object.keys(allOff).map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }])) });
  const t = task({ duration_minutes: 2000, min_chunk_minutes: 15 });
  const now = at(0, 8, 7) + 13 * 1000;
  const first = planSchedule({ tasks: [t], events: [], settings: s, now, makeId: () => `h${++n}` });
  for (const b of first.blocks) assert.equal(b.end_ts % GRID_MS, 0, 'every end on the grid');
  const later = planSchedule({ tasks: [t], events: [], settings: s, now: now + 30 * 1000, previous: first.blocks, makeId: () => `h${++n}` });
  assert.deepEqual(later.blocks, first.blocks);
});

// ---------- the freeze window and the task's own deadline ----------

test("CASE 3: a frozen block after its own task's new hard deadline is planned again before it", () => {
  const y = task({ id: 'Y', created_at: 0 });
  const x = task({ id: 'X', created_at: 1 });
  const now = at(0, 9, 1);
  const first = again([], [y, x], [], now);
  assert.deepEqual(spans(first, 'X'), [[at(0, 10, 15), at(0, 11, 15)]]);
  const due = { ...x, deadline_ts: at(0, 10, 15), deadline_kind: 'hard' };
  const moved = { ...y, earliest_start_ts: at(0, 12) };
  const r = again(first.blocks, [moved, due], [], now + 1000);
  assert.deepEqual(spans(r, 'X'), [[at(0, 9, 15), at(0, 10, 15)]]);
  assert.deepEqual(r.issues, []);
  // A frozen block of another task stays: an unrelated deadline does not move it.
  const other = task({ id: 'Z', deadline_ts: at(0, 10, 15), deadline_kind: 'hard', created_at: 2 });
  const r2 = again(first.blocks, [y, x, other], [], now + 1000);
  assert.ok(same(r2, blocksOf(first, 'X')[0]) && same(r2, blocksOf(first, 'Y')[0]));
});

test('a block in progress stays even when it runs past its own hard deadline', () => {
  const x = task({ deadline_ts: at(0, 9, 30), deadline_kind: 'hard' });
  const running = row('r', x, at(0, 9), at(0, 10));
  assert.deepEqual(again([running], [x], [], at(0, 9, 10)).blocks, [running]);
});

test('a plan asked for its blocks only has the same blocks, and nothing else', () => {
  const tasks = [task({ id: 'long', duration_minutes: 600, deadline_ts: at(0, 17), deadline_kind: 'hard' }), task({ id: 'short' })];
  const args = { tasks, events: [], settings: settings(), now: at(0, 9) };
  let made = 0;
  const makeId = () => `b${made++}`;
  const whole = planSchedule({ ...args, options: false, makeId });
  assert.ok(whole.issues.length > 0, 'the whole answer has an issue to leave out');
  made = 0;
  assert.deepEqual(planSchedule({ ...args, blocksOnly: true, makeId }), { blocks: whole.blocks });
});

test('intervals out of order, touching or inside one another are merged; the list given is not changed', () => {
  const given = [[50, 60], [10, 20], [20, 30], [12, 15]];
  assert.deepEqual(mergeIntervals(given), [[10, 30], [50, 60]]);
  assert.deepEqual(given, [[50, 60], [10, 20], [20, 30], [12, 15]]);
  const ordered = [[10, 20], [15, 40], [50, 60]];
  const merged = mergeIntervals(ordered);
  merged[0][1] = 99;
  assert.deepEqual(ordered, [[10, 20], [15, 40], [50, 60]], 'in order already: still a list of its own');
});
