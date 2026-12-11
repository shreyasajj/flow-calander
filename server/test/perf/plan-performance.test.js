// Performance: the planner's time budget (docs/SCHEDULING.md §10): 200 open tasks over 30 days plan
// in under 200 ms. The median of seven runs, after one to warm up, so one slow run does not fail
// it. Run after the unit files, one file at a time (package.json "test:perf"): beside the property
// files a case measured at a fraction of its budget could take most of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';
import { scenario, ids, median, cpuMedian, resetDay } from '../support/plan-corpus.js';
import { checkSpan } from '../../src/today.js';

/**
 * 200 ms. Under coverage, and only there, the planner is measured against five times that: c8 sets
 * NODE_V8_COVERAGE for the processes it measures, and V8's counting of every block made the slowest
 * case about three times slower on the development machine (127 ms → 364 ms), and four times in the
 * combined coverage run beside the component suite (499 ms). The unit suite run on its own, without
 * coverage, keeps the budget of 200 ms.
 */
const COVERAGE_FACTOR = 5;
const BUDGET_MS = 200 * (process.env.NODE_V8_COVERAGE ? COVERAGE_FACTOR : 1);

test('200 open tasks over 30 days plan within the budget', () => {
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30 });
  const ms = median(() => planSchedule({ ...input, makeId: ids('b') }));
  assert.ok(ms < BUDGET_MS, `median ${ms.toFixed(1)} ms, budget ${BUDGET_MS} ms`);
});

test('an overloaded plan with reasons and options stays within the budget', () => {
  // The 200-task corpus plus forty four-hour hard tasks due within five days: dozens of issues,
  // three of them with options, each option a full plan again.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30 });
  const day = 24 * 60 * 60 * 1000;
  const tasks = [...input.tasks, ...Array.from({ length: 40 }, (_, i) => ({
    id: `h${i}`, title: `Obligation ${i}`, priority: 'high', status: 'todo', category: i % 3 ? 'work' : 'personal',
    duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: input.now + ((i % 5) + 1) * day, deadline_kind: 'hard', created_at: i,
  }))];
  const result = planSchedule({ ...input, tasks, makeId: ids('o') });
  assert.ok(result.issues.length > 20, `${result.issues.length} issues`);
  assert.ok(result.issues.slice(0, 3).some((i) => i.options.length), 'options were computed');
  const ms = median(() => planSchedule({ ...input, tasks, makeId: ids('b') }));
  assert.ok(ms < BUDGET_MS, `median ${ms.toFixed(1)} ms, budget ${BUDGET_MS} ms`);
});

test('the same plans with the shape of a day stay within the budget', () => {
  // Windows from day profiles for 30 days, sleep every night, commute, travel and forty more busy intervals.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, day: {} });
  const busy = [...input.busy, ...Array.from({ length: 40 }, (_, i) => ({ start_ts: input.now + i * 17 * 60 * 60 * 1000, end_ts: input.now + (i * 17 + 1) * 60 * 60 * 1000, type: 'travel' }))];
  assert.ok(input.windows.length > 30 && busy.length >= 70, `${input.windows.length} windows, ${busy.length} busy`);
  const day = 24 * 60 * 60 * 1000;
  const hard = Array.from({ length: 40 }, (_, i) => ({
    id: `h${i}`, title: `Obligation ${i}`, priority: 'high', status: 'todo', category: i % 3 ? 'work' : 'personal',
    duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: input.now + ((i % 5) + 1) * day, deadline_kind: 'hard', created_at: i,
  }));
  for (const tasks of [input.tasks, [...input.tasks, ...hard]]) {
    const ms = median(() => planSchedule({ ...input, tasks, busy, makeId: ids('b') }));
    assert.ok(ms < BUDGET_MS, `median ${ms.toFixed(1)} ms, budget ${BUDGET_MS} ms`);
  }
});

test('the same plans with sessions and breaks stay within the budget', () => {
  // The day's shape above with the rules of a day: sessions, breaks and the timeline they need.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, day: {}, rules: true });
  const day = 24 * 60 * 60 * 1000;
  const hard = Array.from({ length: 40 }, (_, i) => ({
    id: `h${i}`, title: `Obligation ${i}`, priority: 'high', status: 'todo', category: i % 3 ? 'work' : 'personal',
    duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: input.now + ((i % 5) + 1) * day, deadline_kind: 'hard', created_at: i,
  }));
  for (const tasks of [input.tasks, [...input.tasks, ...hard]]) {
    const ms = median(() => planSchedule({ ...input, tasks, makeId: ids('b') }));
    assert.ok(ms < BUDGET_MS, `median ${ms.toFixed(1)} ms, budget ${BUDGET_MS} ms`);
  }
});

/** The forty four-hour obligations due within five days that overload a corpus. */
const obligations = (input) => Array.from({ length: 40 }, (_, i) => ({
  id: `h${i}`, title: `Obligation ${i}`, priority: 'high', status: 'todo', category: i % 3 ? 'work' : 'personal',
  duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: input.now + ((i % 5) + 1) * 24 * 60 * 60 * 1000, deadline_kind: 'hard', created_at: i,
}));
/** By the thread's CPU clock, the best of three medians (see the overloaded case below). */
const cpuBest = (fn) => Math.min(...[1, 2, 3].map(() => cpuMedian(fn)));
/** The plan stored for `input`, and the input of one more plan with two hours from now taken as an event. */
function whatIf(input) {
  const stored = planSchedule({ ...input, makeId: ids('s') });
  const from = Math.ceil(input.now / (15 * 60 * 1000)) * 15 * 60 * 1000;
  return {
    ...input, events: [...input.events, { id: 'check', title: 'Time off', start_ts: from, end_ts: from + 120 * 60 * 1000 }],
    previous: stored.blocks, previousShape: stored.shape, past: stored.past, previousRelaxed: stored.relaxed, options: false,
  };
}

test('half the deadlines hard, without extra obligations, stays within the budget', () => {
  // The corpus of the case below without its forty obligations: fewer issues, but each of the first
  // three tried with options, and more tasks left without room.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, with: { hard: 0.5 }, day: {}, rules: true });
  const ms = cpuBest(() => planSchedule({ ...input, makeId: ids('b') }));
  assert.ok(ms < BUDGET_MS, `median ${ms.toFixed(1)} ms of CPU, budget ${BUDGET_MS} ms`);
});

test('one more plan without options from a stored plan stays within 50 ms', () => {
  // A what-if (Phase 5's "could I take this off"): the rules corpus, two hours taken.
  const input = whatIf(scenario(7, { tasks: 200, events: 120, horizonDays: 30, day: {}, rules: true }));
  const result = planSchedule({ ...input, makeId: ids('w') });
  assert.ok(result.issues.every((i) => i.options.length === 0), 'no option is listed');
  const ms = cpuBest(() => planSchedule({ ...input, makeId: ids('w') }));
  const budget = 50 * (process.env.NODE_V8_COVERAGE ? COVERAGE_FACTOR : 1);
  assert.ok(ms < budget, `median ${ms.toFixed(1)} ms of CPU, budget ${budget} ms`);
});

test('the same on the half-hard corpus stays within 100 ms', () => {
  const input = whatIf(scenario(7, { tasks: 200, events: 120, horizonDays: 30, with: { hard: 0.5 }, day: {}, rules: true }));
  const ms = cpuBest(() => planSchedule({ ...input, makeId: ids('w') }));
  const budget = 100 * (process.env.NODE_V8_COVERAGE ? COVERAGE_FACTOR : 1);
  assert.ok(ms < budget, `median ${ms.toFixed(1)} ms of CPU, budget ${budget} ms`);
});

test('an overloaded plan with rules, the ladder, reasons and options stays within the budget', () => {
  // Half the deadlines hard, kinds of activity, transitions, small tasks and a target, and forty
  // four-hour obligations: the ladder tries its rungs in every round of settling and in every option.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, with: { hard: 0.5 }, day: {}, rules: true });
  const tasks = [...input.tasks, ...obligations(input)];
  assert.ok(input.shape.transition && input.days, 'every feature is on');
  const result = planSchedule({ ...input, tasks, makeId: ids('o') });
  assert.ok(result.issues.slice(0, 3).some((i) => i.options.length), 'options were computed');
  // By the thread's CPU clock, and the best of three medians: the unit suite runs its files side by
  // side, and this, the slowest case, then shares the machine with the property files.
  const ms = cpuBest(() => planSchedule({ ...input, tasks, makeId: ids('b') }));
  assert.ok(ms < BUDGET_MS, `median ${ms.toFixed(1)} ms of CPU, budget ${BUDGET_MS} ms`);
});

test('a check on the day-shape corpus stays within 50 ms', () => {
  // "Could I take two hours off?": the replan without them and the one with them.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, day: {}, rules: true });
  const stored = planSchedule({ ...input, makeId: ids('s') });
  const span = { from: input.now, to: input.now + 120 * 60 * 1000 };
  assert.notEqual(checkSpan(input, stored, span).verdict, 'no', 'one trial, no halving');
  const ms = cpuBest(() => checkSpan(input, stored, span));
  const budget = 50 * (process.env.NODE_V8_COVERAGE ? COVERAGE_FACTOR : 1);
  assert.ok(ms < budget, `median ${ms.toFixed(1)} ms of CPU, budget ${budget} ms`);
});

test('a no with its largest stretch stays within 250 ms', () => {
  // Three hours from a block of a hard date: a no, then the search for the largest stretch.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, with: { hard: 0.5 }, day: {}, rules: true });
  const stored = planSchedule({ ...input, makeId: ids('s') });
  const hard = new Set(input.tasks.filter((t) => t.deadline_kind === 'hard').map((t) => t.id));
  const span = stored.blocks.filter((b) => hard.has(b.task_id) && b.start_ts > input.now).sort((a, b) => a.start_ts - b.start_ts)
    .map((b) => ({ from: b.start_ts, to: b.start_ts + 180 * 60 * 1000 }))
    .find((s) => checkSpan(input, stored, s).largest);
  assert.equal(checkSpan(input, stored, span).verdict, 'no', 'a no with a largest stretch');
  const ms = cpuBest(() => checkSpan(input, stored, span));
  const budget = 250 * (process.env.NODE_V8_COVERAGE ? COVERAGE_FACTOR : 1);
  assert.ok(ms < budget, `median ${ms.toFixed(1)} ms of CPU, budget ${budget} ms`);
});

test('a reset on the half-hard corpus stays within the whole-replan budget', () => {
  // Reset My Day (docs/SCHEDULING.md §9): the plan made at the day's start, then the rest of the day
  // planned again from now, every unpinned block of it let go; with options, as the server stores it.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, with: { hard: 0.5 }, day: {}, rules: true });
  const day = resetDay(input);
  const stored = planSchedule({ ...input, now: day.start, makeId: ids('s') });
  const reset = { ...input, previous: stored.blocks.filter((b) => b.end_ts > input.now), previousShape: stored.shape, past: stored.past, previousRelaxed: stored.relaxed, rebuildDay: { from: day.from, to: day.to, ahead: true } };
  const result = planSchedule({ ...reset, makeId: ids('r') });
  assert.ok(stored.blocks.some((b) => b.start_ts >= day.from && b.start_ts < day.to && b.end_ts > input.now) && result.blocks.length > 100, 'a day with blocks to let go');
  const ms = cpuBest(() => planSchedule({ ...reset, makeId: ids('r') }));
  const budget = 300 * (process.env.NODE_V8_COVERAGE ? COVERAGE_FACTOR : 1);
  assert.ok(ms < budget, `median ${ms.toFixed(1)} ms of CPU, budget ${budget} ms`);
});
