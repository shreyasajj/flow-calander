// Unit: the planner's time budget (docs/SCHEDULING.md §10): 200 open tasks over 30 days plan in
// under 200 ms. The median of seven runs, after one to warm up, so one slow run on a busy machine
// does not fail it; the budget is far above what the planner needs (a few milliseconds here).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';
import { scenario, ids, median, cpuMedian } from '../support/plan-corpus.js';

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

test('an overloaded plan with rules, the ladder, reasons and options stays within the budget', () => {
  // Half the deadlines hard, kinds of activity, transitions, small tasks and a target, and forty
  // four-hour obligations: the ladder tries its rungs in every round of settling and in every option.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, with: { hard: 0.5 }, day: {}, rules: true });
  const day = 24 * 60 * 60 * 1000;
  const tasks = [...input.tasks, ...Array.from({ length: 40 }, (_, i) => ({
    id: `h${i}`, title: `Obligation ${i}`, priority: 'high', status: 'todo', category: i % 3 ? 'work' : 'personal',
    duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: input.now + ((i % 5) + 1) * day, deadline_kind: 'hard', created_at: i,
  }))];
  assert.ok(input.shape.transition && input.days, 'every feature is on');
  const result = planSchedule({ ...input, tasks, makeId: ids('o') });
  assert.ok(result.issues.slice(0, 3).some((i) => i.options.length), 'options were computed');
  // By the thread's CPU clock, and the best of three medians: the unit suite runs its files side by
  // side, and this, the slowest case, then shares the machine with the property files.
  const ms = Math.min(...[1, 2, 3].map(() => cpuMedian(() => planSchedule({ ...input, tasks, makeId: ids('b') }))));
  assert.ok(ms < BUDGET_MS, `median ${ms.toFixed(1)} ms of CPU, budget ${BUDGET_MS} ms`);
});
