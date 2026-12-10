// Unit: the planner's time budget (docs/SCHEDULING.md §10): 200 open tasks over 30 days plan in
// under 200 ms. The median of seven runs, after one to warm up, so one slow run on a busy machine
// does not fail it; the budget is far above what the planner needs (a few milliseconds here).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';
import { scenario, ids, median } from '../support/plan-corpus.js';

const BUDGET_MS = 200;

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
