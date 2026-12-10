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
