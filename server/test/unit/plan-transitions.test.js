// Unit: transitions between kinds of activity, sessions grouped by project, and small tasks batched
// (the rules of a day's shape), with exact times. Runs in UTC; Monday 2030-01-07, work 09:00–17:00
// unless a test says otherwise. Sessions of 150 minutes (up to 180 to finish a task), a break of 45
// after a session of at least 60; the spec's transition costs; tasks under 30 minutes are small.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule, SOFT_INPUTS } from '../../src/plan.js';
import { transitionMinutes } from '../../src/plan-shape.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const MONDAY = Date.UTC(2030, 0, 7);
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;
const off = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: false, start: '09:00', end: '17:00' }]));
const settings = { horizonDays: 7, workHours: off, personalHours: off };
const win = (area, start_ts, end_ts) => ({ start_ts, end_ts, area, discretionary: false });
const week = (area, from, to) => Array.from({ length: 7 }, (_, d) => win(area, at(d, from), at(d, to)));
const TRANSITION = {
  sameContext: 10,
  fallback: 15,
  pairs: {
    'household>work_computer': 15, 'exercise>work_computer': 40, 'work_computer>admin': 20,
    'errand>*': 55, '*>rest': 0, 'work_computer>personal_computer': 25,
  },
};
const RULES = { focus: { preferred: 150, min: 60, max: 180 }, recovery: { minutes: 45, min: 15 }, smallTask: 30, transition: TRANSITION };

let n = 0;
const task = (over = {}) => ({
  id: `t${++n}`, title: `Task ${n}`, priority: 'medium', status: 'todo', category: 'work',
  duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: 1, ...over,
});
const pin = (task_id, start_ts, end_ts) => ({ id: `pin-${task_id}`, task_id, start_ts, end_ts, seq: 0, locked: 1 });
const plan = (input) => planSchedule({ settings, events: [], busy: [], windows: week('work', 9, 17), now: at(0, 9), shape: RULES, ...input, makeId: () => `b${++n}` });
const spans = (r) => r.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]);
const startOf = (r, id) => r.blocks.find((b) => b.task_id === id).start_ts;
const rows = (r, kind) => r.shape.filter((x) => x.kind === kind).map(({ kind: _, ...x }) => x);

test('two kinds give two different gaps', () => {
  // R-14-01: after a block ending 10:00, household → work_computer (15) starts the next at 10:15,
  // exercise → work_computer (40) at 10:45, the first grid point after 10:40.
  for (const [kind, start] of [['household', at(0, 10, 15)], ['exercise', at(0, 10, 45)]]) {
    const before = task({ id: 'before', context: kind, duration_minutes: 30 });
    const r = plan({ tasks: [before, task({ id: 'next', context: 'work_computer', created_at: 2 })], previous: [pin('before', at(0, 9, 30), at(0, 10))] });
    assert.equal(startOf(r, 'next'), start, kind);
    // The gap is drawn as one transition row, named after the block it leads to.
    assert.deepEqual(rows(r, 'transition'), [{ start_ts: at(0, 10), end_ts: start, task_id: 'next' }]);
  }
});

test('a three-hour morning is one session whatever order the small tasks come in', () => {
  // Task 8's morning with the five 15-minute tasks first in pass order: they wait for the gaps.
  const long = task({ id: 'long', duration_minutes: 360 });
  const small = Array.from({ length: 5 }, (_, i) => task({ id: `s${i}`, duration_minutes: 15, min_chunk_minutes: 15, priority: 'high', created_at: i }));
  const meeting = { id: 'm', title: 'Meeting', start_ts: at(0, 12), end_ts: at(0, 17) };
  const r = plan({ tasks: [...small, long], events: [meeting] });
  assert.deepEqual(spans(r).filter(([, s]) => s < at(0, 12)), [['long', at(0, 9), at(0, 11, 30)]]);
});

test('three tasks of one project form one session', () => {
  // R-13-02: scattered among other tasks by priority, they are planned together, and one break follows them.
  const tasks = [
    task({ id: 'a', project_id: 'p', duration_minutes: 45, priority: 'high' }),
    task({ id: 'x', duration_minutes: 60, priority: 'high', created_at: 2 }),
    task({ id: 'b', project_id: 'p', duration_minutes: 45, priority: 'medium' }),
    task({ id: 'y', duration_minutes: 60, priority: 'medium', created_at: 2 }),
    task({ id: 'c', project_id: 'p', duration_minutes: 45, priority: 'low' }),
  ];
  const r = plan({ tasks });
  assert.deepEqual(spans(r).slice(0, 3), [['a', at(0, 9), at(0, 9, 45)], ['b', at(0, 9, 45), at(0, 10, 30)], ['c', at(0, 10, 30), at(0, 11, 15)]]);
  assert.equal(startOf(r, 'x'), at(0, 12));
  assert.deepEqual(rows(r, 'recovery')[0], { start_ts: at(0, 11, 15), end_ts: at(0, 12), task_id: 'c' });
});

test('a 15-minute task is not placed inside a session window', () => {
  // R-13-03: the long task takes the morning; the small one waits for a gap after it.
  const r = plan({ tasks: [task({ id: 'small', duration_minutes: 15, min_chunk_minutes: 15, priority: 'high' }), task({ id: 'long', duration_minutes: 150 })] });
  assert.deepEqual(spans(r), [['long', at(0, 9), at(0, 11, 30)], ['small', at(0, 12, 15), at(0, 12, 30)]]);
});

test('several related tasks share one focus block and the break follows the last', () => {
  // R-13-04: three tasks of one project, 45, 45 and 60 minutes, with other work between them in pass order.
  const tasks = [
    task({ id: 'r1', project_id: 'p', duration_minutes: 45, min_chunk_minutes: 45, priority: 'high' }),
    task({ id: 'o1', duration_minutes: 90, priority: 'high', created_at: 2 }),
    task({ id: 'r2', project_id: 'p', duration_minutes: 45, min_chunk_minutes: 45 }),
    task({ id: 'r3', project_id: 'p', duration_minutes: 60, priority: 'low' }),
  ];
  const r = plan({ tasks });
  assert.deepEqual(spans(r).slice(0, 3), [['r1', at(0, 9), at(0, 9, 45)], ['r2', at(0, 9, 45), at(0, 10, 30)], ['r3', at(0, 10, 30), at(0, 11, 30)]]);
  assert.deepEqual(rows(r, 'recovery')[0], { start_ts: at(0, 11, 30), end_ts: at(0, 12, 15), task_id: 'r3' });
});

test('tasks of unknown kind cost nothing to switch between', () => {
  const r = plan({ tasks: [task({ id: 'a', duration_minutes: 30 }), task({ id: 'b', duration_minutes: 30, created_at: 2 })] });
  assert.deepEqual(spans(r), [['a', at(0, 9), at(0, 9, 30)], ['b', at(0, 9, 30), at(0, 10)]]);
  assert.deepEqual(rows(r, 'transition'), []);
});

test('work to personal with unknown kinds costs the default', () => {
  const windows = [...week('work', 9, 17), ...week('personal', 9, 17)];
  const r = plan({ windows, tasks: [task({ id: 'w', duration_minutes: 30 }), task({ id: 'p', category: 'personal', duration_minutes: 30, created_at: 2 })] });
  assert.deepEqual(spans(r), [['w', at(0, 9), at(0, 9, 30)], ['p', at(0, 9, 45), at(0, 10, 15)]]);
  assert.equal(transitionMinutes(RULES.transition, { category: 'work' }, { category: 'personal' }), 15);
});

test('after a long session, a 20-minute transition and a 30-minute lead-in, the gap is 45 minutes', () => {
  // R-14-07: the largest single need, never the sum.
  const r = plan({ tasks: [task({ id: 'a', context: 'work_computer', duration_minutes: 90 }), task({ id: 'b', context: 'admin', travel_before_minutes: 30, created_at: 2 })] });
  assert.deepEqual(spans(r), [['a', at(0, 9), at(0, 10, 30)], ['b', at(0, 11, 15), at(0, 12, 15)]]);
  // The gap is a break: its row is the recovery, not a transition.
  assert.deepEqual(rows(r, 'transition'), []);
});

test('a lead-in longer than the break decides the gap', () => {
  const r = plan({ tasks: [task({ id: 'a', duration_minutes: 90 }), task({ id: 'b', travel_before_minutes: 60, created_at: 2 })] });
  assert.equal(startOf(r, 'b'), at(0, 11, 30));
});

test('travel after a meeting and the lead-in of the next task overlap', () => {
  // The meeting ends 15:00 with 30 minutes to come back; the task needs 20 minutes to get there: 15:30.
  const meeting = { id: 'm', title: 'Meeting', start_ts: at(0, 14, 30), end_ts: at(0, 15) };
  const busy = [{ start_ts: at(0, 15), end_ts: at(0, 15, 30), type: 'travel', event_id: 'm' }];
  const r = plan({ now: at(0, 14, 30), events: [meeting], busy, tasks: [task({ id: 't', context: 'errand', travel_before_minutes: 20 })] });
  assert.equal(startOf(r, 't'), at(0, 15, 30));
});

test('a small task with a deadline keeps its place', () => {
  const r = plan({ tasks: [task({ id: 'long', duration_minutes: 150, priority: 'high' }), task({ id: 'due', duration_minutes: 15, min_chunk_minutes: 15, deadline_ts: at(0, 12) })] });
  assert.equal(startOf(r, 'due'), at(0, 9));
});

test('grouping stops at an urgent task', () => {
  // The task in progress pulls nothing of its project past the ASAP task behind it.
  const tasks = [
    task({ id: 'a', project_id: 'p', status: 'in_progress', duration_minutes: 60 }),
    task({ id: 'u', priority: 'asap', duration_minutes: 30 }),
    task({ id: 'b', project_id: 'p', priority: 'low', duration_minutes: 30 }),
  ];
  const r = plan({ tasks });
  assert.deepEqual(spans(r), [['a', at(0, 9), at(0, 10)], ['u', at(0, 10), at(0, 10, 30)], ['b', at(0, 10, 30), at(0, 11)]]);
  // Without the urgent task in the way, the same task is pulled next to its project.
  const r2 = plan({ tasks: [tasks[0], { ...tasks[1], priority: 'medium' }, tasks[2]] });
  assert.deepEqual(spans(r2).slice(0, 2), [['a', at(0, 9), at(0, 10)], ['b', at(0, 10), at(0, 10, 30)]]);
});

test('a wildcard pair applies when no exact pair exists; an exact pair wins', () => {
  const before = task({ id: 'before', context: 'errand', duration_minutes: 30 });
  const next = task({ id: 'next', context: 'work_computer', created_at: 2 });
  const wild = plan({ tasks: [before, next], previous: [pin('before', at(0, 9, 30), at(0, 10))] });
  assert.equal(startOf(wild, 'next'), at(0, 11)); // errand > * is 55: 10:55, then the grid
  const exact = { ...RULES, transition: { ...TRANSITION, pairs: { ...TRANSITION.pairs, 'errand>work_computer': 25 } } };
  assert.equal(startOf(plan({ shape: exact, tasks: [before, next], previous: [pin('before', at(0, 9, 30), at(0, 10))] }), 'next'), at(0, 10, 30));
  // A pair to a kind wins over the same kind; the same project costs nothing whatever the kinds.
  assert.equal(transitionMinutes(TRANSITION, { context: 'admin', category: 'work' }, { context: 'rest', category: 'work' }), 0);
  assert.equal(transitionMinutes(TRANSITION, { context: 'admin', category: 'work' }, { context: 'admin', category: 'work' }), 10);
  assert.equal(transitionMinutes(TRANSITION, { context: 'errand', project_id: 'p' }, { context: 'admin', project_id: 'p' }), 0);
  assert.equal(transitionMinutes(undefined, { context: 'errand' }, { context: 'admin' }), 0);
});

test('a transition is a soft input', () => {
  assert.ok(SOFT_INPUTS.includes('transition'));
});

test('two blocks of the same task need no transition between them, and show none', () => {
  // A call 09:30–09:35 splits the morning: the second piece of the same task starts at the next
  // grid point, with no switching time and no transition row (the same activity goes on).
  assert.equal(transitionMinutes(TRANSITION, { id: 'x', context: 'admin' }, { id: 'x', context: 'admin' }), 0);
  const call = { id: 'm', title: 'Call', start_ts: at(0, 9, 30), end_ts: at(0, 9, 35) };
  const r = plan({ tasks: [task({ id: 'same', context: 'admin', duration_minutes: 90, min_chunk_minutes: 30 })], events: [call], shape: { ...RULES, transition: { ...TRANSITION, sameContext: 30 } } });
  assert.deepEqual(spans(r), [['same', at(0, 9), at(0, 9, 30)], ['same', at(0, 9, 45), at(0, 10, 45)]]);
  assert.deepEqual(rows(r, 'transition'), []);
});
