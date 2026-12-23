// Unit: the utilisation target for discretionary time (the rules of a day's shape), with exact
// times. Runs in UTC; Monday 2030-01-07. Days run from 04:00 to 04:00; personal time 09:00–19:00
// (600 minutes) unless a test says otherwise. Sessions of 150 minutes, a break of 45 after 60.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule, SOFT_INPUTS } from '../../src/plan.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const MONDAY = Date.UTC(2030, 0, 7);
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;
const off = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: false, start: '09:00', end: '17:00' }]));
const settings = { horizonDays: 7, workHours: off, personalHours: off };
const win = (area, start_ts, end_ts, discretionary = false) => ({ start_ts, end_ts, area, discretionary });
const week = (area, from, to) => Array.from({ length: 7 }, (_, d) => win(area, at(d, from), at(d, to)));
const RULES = { focus: { preferred: 150, min: 60, max: 180 }, recovery: { minutes: 45, min: 15 } };
const days = (percent = 65, overrides = {}) => Array.from({ length: 8 }, (_, d) => ({
  day: `2030-01-${String(7 + d).padStart(2, '0')}`, from: at(d, 4), to: at(d + 1, 4), percent: overrides[d] ?? percent,
}));

let n = 0;
const task = (over = {}) => ({
  id: `t${++n}`, title: `Task ${n}`, priority: 'medium', status: 'todo', category: 'personal',
  duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: n, ...over,
});
const many = (count, over = {}) => Array.from({ length: count }, () => task(over));
const plan = (input) => planSchedule({
  settings, events: [], busy: [], windows: week('personal', 9, 19), now: at(0, 9), shape: RULES, days: days(), ...input, makeId: () => `b${++n}`,
});
const minutesIn = (r, from, to, ids) => r.blocks.filter((b) => (!ids || ids.includes(b.task_id)) && b.start_ts < to && b.end_ts > from)
  .reduce((sum, b) => sum + Math.min(b.end_ts, to) - Math.max(b.start_ts, from), 0) / MIN;
const spans = (r) => r.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]);

test('a free day off is planned to 65% and no further', () => {
  // R-01-03: 600 minutes of personal time, plenty to do: 390 planned that day, the rest later.
  const r = plan({ tasks: many(12) });
  assert.equal(minutesIn(r, at(0, 4), at(1, 4)), 390);
  assert.equal(minutesIn(r, at(1, 4), at(2, 4)), 330);
  assert.deepEqual(r.relaxed, []);
});

test('the rest moves to tomorrow, not into the evening', () => {
  // R-21-04: once the share is planned, nothing more today; tomorrow starts at the first window.
  const r = plan({ tasks: many(12) });
  const today = r.blocks.filter((b) => b.start_ts < at(1, 4));
  assert.equal(Math.max(...today.map((b) => b.end_ts)), at(0, 17));
  assert.equal(Math.min(...r.blocks.filter((b) => b.start_ts >= at(1, 4)).map((b) => b.start_ts)), at(1, 9));
});

test('a hard deadline uses the protected time', () => {
  // R-21-03: an obligation ignores the target; the share left for the rest of the day is then gone.
  const hard = task({ id: 'hard', duration_minutes: 450, min_chunk_minutes: 30, deadline_ts: at(0, 19), deadline_kind: 'hard' });
  const r = plan({ tasks: [hard, ...many(3)] });
  assert.equal(minutesIn(r, at(0, 4), at(0, 19), ['hard']), 450);
  assert.equal(minutesIn(r, at(0, 4), at(1, 4)), 450);
  assert.deepEqual(r.relaxed, []);
});

test('a soft deadline tomorrow morning uses it too and the plan says so', () => {
  const due = task({ id: 'due', duration_minutes: 480, deadline_ts: at(1, 10) });
  const r = plan({ tasks: [due, ...many(2)] });
  assert.equal(minutesIn(r, at(0, 4), at(1, 10), ['due']), 480);
  assert.deepEqual(r.relaxed, [{ rule: 'utilisation', task_ids: ['due'] }]);
  assert.equal(r.health.due.missesDeadline, false);
});

test('a work task in work hours is not limited', () => {
  const windows = [...week('work', 9, 17), ...week('personal', 17, 21)];
  const tasks = [task({ id: 'w', category: 'work', duration_minutes: 480 })];
  assert.deepEqual(spans(plan({ windows, tasks })), spans(plan({ windows, tasks, days: undefined })));
});

test('a work task in a discretionary window counts against the evening\'s budget but is not limited itself', () => {
  // The evening is 240 minutes of discretionary time: a budget of 150, all of it taken by the work task.
  const windows = [...week('work', 9, 12), ...Array.from({ length: 7 }, (_, d) => win('personal', at(d, 18), at(d, 22), true))];
  const r = plan({ windows, tasks: [task({ id: 'w', category: 'work', duration_minutes: 300, priority: 'high' }), task({ id: 'p' })] });
  assert.deepEqual(spans(r).slice(0, 2), [['w', at(0, 9), at(0, 11, 30)], ['w', at(0, 18), at(0, 20, 30)]]);
  assert.ok(r.blocks.filter((b) => b.task_id === 'p').every((b) => b.start_ts >= at(1, 4)));
});

test('late in the evening, 65% of what is left is too little for a block: nothing more today', () => {
  const r = plan({ now: at(0, 18, 40), tasks: [task({ id: 'p', duration_minutes: 15, min_chunk_minutes: 15 })] });
  assert.deepEqual(spans(r), [['p', at(1, 9), at(1, 9, 15)]]);
});

test('a recovery day plans a third', () => {
  const r = plan({ tasks: many(12), days: days(65, { 0: 30 }) });
  assert.equal(minutesIn(r, at(0, 4), at(1, 4)), 180);
});

test('at 100% the plan is the plan without a target', () => {
  const tasks = many(12);
  assert.deepEqual(spans(plan({ tasks, days: days(100) })), spans(plan({ tasks, days: undefined })));
});

test('after midnight, before the rollover, the time counts towards yesterday', () => {
  // Personal time 20:00–02:00: one day of 360 minutes, a budget of 225, planned from 20:00 and not topped up after midnight.
  const windows = Array.from({ length: 7 }, (_, d) => win('personal', at(d, 20), at(d + 1, 2)));
  const r = plan({ windows, now: at(0, 20), tasks: many(12, { duration_minutes: 45, min_chunk_minutes: 15 }) });
  assert.equal(minutesIn(r, at(0, 20), at(1, 4)), 225);
  assert.equal(minutesIn(r, at(1, 0, 30), at(1, 2)), 0);
});

test('time kept free is said: a task left without room says the target holds it back', () => {
  // One day ahead: 390 of 600 minutes planned, the rest has no room in the horizon; the time kept free is the first reason.
  const r = plan({ settings: { ...settings, horizonDays: 1 }, tasks: [task({ id: 'big', duration_minutes: 600 })] });
  const issue = r.issues.find((i) => i.task_id === 'big');
  assert.equal(issue.kind, 'no_room_in_horizon');
  assert.equal(issue.because[0].type, 'kept_free');
  // Without a target the same free time is fragments, not kept free.
  const plain = plan({ settings: { ...settings, horizonDays: 1 }, days: undefined, tasks: [task({ id: 'big', duration_minutes: 900 })] });
  assert.ok(plain.issues[0].because.every((b) => b.type !== 'kept_free'));
});

test('the target is a soft input', () => {
  assert.ok(SOFT_INPUTS.includes('utilisation_target'));
});

test('relaxed names a task only when time over the target is what met, or came closer to, its date', () => {
  // Due at noon with no personal time before it: late whatever the target, and tonight's half hour
  // is inside the budget, so nothing was relaxed for it. One that cannot be placed at all is not named.
  const late = task({ id: 'late', duration_minutes: 30, deadline_ts: at(0, 12) });
  const r = plan({ tasks: [late], windows: week('personal', 18, 22) });
  assert.deepEqual(spans(r), [['late', at(0, 18), at(0, 18, 30)]]);
  assert.deepEqual(r.relaxed, []);
  const never = task({ id: 'never', duration_minutes: 30, deadline_ts: at(1, 12), earliest_start_ts: at(9, 0) });
  assert.deepEqual(plan({ tasks: [never], windows: week('personal', 18, 22) }).relaxed, []);
  // Past its date it is planned inside the budget like any personal task, and not named.
  const overdue = task({ id: 'overdue', duration_minutes: 600, deadline_ts: at(0, 8) });
  const o = plan({ tasks: [overdue] });
  assert.equal(minutesIn(o, at(0, 4), at(1, 4)), 390);
  assert.deepEqual(o.relaxed, []);
  // Due tomorrow at 10:00 and more than today's budget: the time over it brings the date closer. Named.
  const close = task({ id: 'close', duration_minutes: 900, deadline_ts: at(1, 10) });
  const c = plan({ tasks: [close] });
  assert.ok(minutesIn(c, at(0, 4), at(1, 4)) > 390);
  assert.deepEqual(c.relaxed, [{ rule: 'utilisation', task_ids: ['close'] }]);
});

test('an overdue soft task keeps its blocks as its date passes', () => {
  // Due at 06:30 with fourteen hours of work and no personal time before it: it was out of reach
  // before the date passed as after, so it is planned inside the budget both times and the plan
  // made at 05:41 is the plan at 06:42. A task with a date still ahead goes past the target and is named.
  const overdue = task({ id: 'overdue', duration_minutes: 870, min_chunk_minutes: 60, deadline_ts: at(0, 6, 30), priority: 'low' });
  const soon = task({ id: 'soon', duration_minutes: 60, deadline_ts: at(1, 10, 30) });
  const base = { windows: week('personal', 17, 23), tasks: [overdue, soon] };
  const a = plan({ ...base, now: at(0, 5, 41) });
  const b = plan({ ...base, now: at(0, 6, 42), previous: a.blocks, previousShape: a.shape, past: a.past, previousRelaxed: a.relaxed });
  assert.deepEqual(b.blocks, a.blocks);
  assert.equal(minutesIn(a, at(0, 4), at(1, 4), ['overdue']), 225);
  assert.deepEqual(a.relaxed, [{ rule: 'utilisation', task_ids: ['soon'] }]);
  assert.deepEqual(b.relaxed, a.relaxed);
});

test('a task placed past the target is no longer named once its date has passed', () => {
  // Due at 18:00 with 500 minutes: placed past today's budget (450 minutes by 18:00 instead of 390)
  // and named. At 18:30 its blocks of tomorrow are kept, but nothing is relaxed for a date gone.
  const tight = task({ id: 'tight', duration_minutes: 500, deadline_ts: at(0, 18) });
  const a = plan({ tasks: [tight] });
  assert.equal(minutesIn(a, at(0, 4), at(0, 18), ['tight']), 450);
  assert.deepEqual(a.relaxed, [{ rule: 'utilisation', task_ids: ['tight'] }]);
  const b = plan({ tasks: [tight], now: at(0, 18, 30), previous: a.blocks, previousShape: a.shape, past: a.past, previousRelaxed: a.relaxed });
  assert.ok(b.blocks.some((x) => a.blocks.some((y) => y.id === x.id && y.start_ts === x.start_ts)), 'blocks kept');
  assert.deepEqual(b.relaxed, []);
});
