// Unit: rules every plan keeps, checked over hundreds of seeded scenarios (test/support/plan-corpus.js).
// A failure names the seed; `scenario(seed, options)` rebuilds the input. Runs in UTC here and,
// through plan-properties-zone.test.js, in a zone whose clocks change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';
import { scenario, ids, RULES, placements } from '../support/plan-corpus.js';

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** About half the deadlines hard, 15% of tasks with an earliest start, 15% with work done (some more than all). */
const FIELDS = { hard: 0.5, earliest: 0.15, done: 0.15 };
/** Every scenario the rules are checked on: 300 ordinary seeds, then 100 dense and overloaded ones. */
const INPUTS = [
  ...range(1, 300).map((seed) => scenario(seed, { with: FIELDS })),
  ...range(1001, 1100).map((seed) => scenario(seed, { tasks: 60, events: 40, horizonDays: 10, with: FIELDS })),
];

const plan = (input, prefix = 'b') => planSchedule({ ...input, makeId: ids(prefix) });
const plans = new Map(INPUTS.map((input) => [input, plan(input)]));

for (const [name, rule] of Object.entries(RULES)) {
  test(name, () => {
    for (const input of INPUTS) rule(input, plans.get(input));
  });
}

test('the same input gives the same plan', () => {
  for (const input of INPUTS) {
    assert.deepEqual(plan(input, 'x'), plan(input, 'x'), `seed ${input.seed}`);
  }
});

test('the order tasks are passed in does not matter', () => {
  for (const input of INPUTS) {
    const reversed = plan({ ...input, tasks: [...input.tasks].reverse() });
    const original = plans.get(input);
    assert.deepEqual(placements(reversed), placements(original), `seed ${input.seed}`);
    assert.deepEqual(reversed.health, original.health, `seed ${input.seed}`);
  }
});

test('with no hard task the plan is the one-pass plan', () => {
  for (const input of INPUTS) {
    const strip = (kind) => input.tasks.map(({ deadline_kind: _, ...t }) => (kind ? { ...t, deadline_kind: kind } : t));
    assert.deepEqual(plan({ ...input, tasks: strip() }), plan({ ...input, tasks: strip('soft') }), `seed ${input.seed}`);
  }
});

test('the corpus is not trivial', () => {
  // Guards the generator: the rules above mean little on plans that place nothing or fit everything.
  const all = [...plans.values()];
  const blocks = all.reduce((n, r) => n + r.blocks.length, 0);
  const short = all.filter((r) => Object.values(r.health).some((h) => h.unscheduledMinutes > 0)).length;
  const late = all.filter((r) => Object.values(r.health).some((h) => h.missesDeadline)).length;
  assert.ok(blocks > 5000, `${blocks} blocks`);
  assert.ok(short > 50, `${short} plans leave work unplaced`);
  assert.ok(late > 30, `${late} plans miss a deadline`);
  assert.ok(INPUTS.some((i) => i.events.some((e) => e.end_ts % (15 * 60 * 1000) !== 0)), 'events end off the grid');
  const tasks = INPUTS.flatMap((i) => i.tasks);
  const hard = tasks.filter((t) => t.deadline_kind === 'hard');
  assert.ok(hard.length > tasks.filter((t) => t.deadline_ts != null).length / 3, 'about half the deadlines are hard');
  assert.ok(tasks.filter((t) => t.done_minutes > t.duration_minutes).length > 20, 'some tasks are already over-done');
  assert.ok(tasks.filter((t) => t.earliest_start_ts != null).length > tasks.length / 10, 'some tasks start later');
  const hardShort = INPUTS.filter((i) => i.tasks.some((t) => t.deadline_kind === 'hard' && plans.get(i).health[t.id].atRisk)).length;
  assert.ok(hardShort > 20, `${hardShort} plans flag a hard deadline`);
});
