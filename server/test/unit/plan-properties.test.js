// Unit: rules every plan keeps, checked over hundreds of seeded scenarios (test/support/plan-corpus.js).
// A failure names the seed; `scenario(seed, options)` rebuilds the input. Runs in UTC here and,
// through plan-properties-zone.test.js, in a zone whose clocks change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';
import { scenario, ids, RULES, placements, assertPlanValid, applyOption } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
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

// ---------- keeping the previous plan (each seed: plan A from nothing, then variations of A) ----------

const key = (b) => `${b.id} ${b.task_id} ${b.start_ts}-${b.end_ts}`;
/** A hard ASAP task due in three hours that nothing else depends on. */
const newcomer = (input) => ({
  id: 'new', title: 'New', priority: 'asap', status: 'todo', category: 'work', duration_minutes: 90, min_chunk_minutes: 30,
  deadline_ts: input.now + 180 * MIN, deadline_kind: 'hard', created_at: 0,
});

/** Variations of every seed: [name, input, result, previous]. */
const VARIATIONS = INPUTS.flatMap((input) => {
  const a = plans.get(input).blocks;
  const out = [];
  const add = (name, varied, previous, extra = {}) => out.push([name, varied, plan({ ...varied, previous, ...extra }, 'v'), previous]);
  add('again', input, a);
  const withNew = { ...input, tasks: [...input.tasks, newcomer(input)] };
  add('new task', withNew, a);
  const pinned = a.map((b, i) => (i % 7 === 0 ? { ...b, locked: 1 } : b));
  const onPin = pinned.find((b) => b.locked);
  const events = input.seed % 2 && onPin ? [...input.events, { id: 'over', title: 'Over the pin', start_ts: onPin.start_ts - 15 * MIN, end_ts: onPin.end_ts }] : input.events;
  add('pinned', { ...withNew, events }, pinned);
  add('twenty minutes later', { ...input, now: input.now + 20 * MIN }, a);
  return out;
});
const variation = (name) => VARIATIONS.filter(([n]) => n === name);

test('planning again from its own result changes nothing', () => {
  for (const [, input, result] of variation('again')) {
    const original = plans.get(input);
    assert.deepEqual(result.blocks, original.blocks, `seed ${input.seed}`);
    assert.deepEqual(result.health, original.health, `seed ${input.seed}`);
    assert.deepEqual(result.issues, original.issues, `seed ${input.seed}`);
    // And once more from that result.
    assert.deepEqual(plan({ ...input, previous: result.blocks }, 'w').blocks, original.blocks, `seed ${input.seed}, third run`);
  }
});

test('block ids and seq are unique', () => {
  for (const [name, input, result] of VARIATIONS) {
    assert.equal(new Set(result.blocks.map((b) => b.id)).size, result.blocks.length, `seed ${input.seed} ${name}: ids`);
    assert.equal(new Set(result.blocks.map((b) => `${b.task_id}:${b.seq}`)).size, result.blocks.length, `seed ${input.seed} ${name}: seq`);
    for (const b of result.blocks) assert.ok(Number.isInteger(b.seq) && b.seq >= 0, `seed ${input.seed} ${name}: seq ${b.seq}`);
  }
});

test('an unrelated new task moves nothing that starts in the next two hours', () => {
  for (const [, input, result, previous] of variation('new task')) {
    const kept = new Set(result.blocks.map(key));
    for (const b of previous.filter((x) => x.start_ts < input.now + 120 * MIN)) {
      assert.ok(kept.has(key(b)), `seed ${input.seed}: ${key(b)} moved`);
    }
  }
});

test('a pinned block stays where it is', () => {
  let checked = 0;
  for (const [, input, result, previous] of variation('pinned')) {
    const kept = new Set(result.blocks.filter((b) => b.locked).map(key));
    for (const b of previous.filter((x) => x.locked)) {
      assert.ok(kept.has(key(b)), `seed ${input.seed}: pinned ${key(b)} moved or was dropped`);
      checked += 1;
    }
  }
  assert.ok(checked > 300, `${checked} pins checked`);
});

test('after twenty minutes the plan is still valid', () => {
  for (const [, input, result, previous] of variation('twenty minutes later')) assertPlanValid(input, result, { previous });
});

test('every rule holds on every variation', () => {
  for (const [name, input, result, previous] of VARIATIONS) {
    try {
      assertPlanValid(input, result, { previous });
    } catch (e) {
      e.message = `${name}: ${e.message}`;
      throw e;
    }
  }
});

test('fresh planning equals planning from nothing when nothing is pinned or running', () => {
  let checked = 0;
  for (const input of INPUTS) {
    const a = plans.get(input);
    if (a.blocks.some((b) => b.start_ts <= input.now)) continue;
    const fresh = plan({ ...input, previous: a.blocks, fresh: true }, 'f');
    assert.deepEqual(placements(fresh), placements(a), `seed ${input.seed}`);
    assert.deepEqual(fresh.health, a.health, `seed ${input.seed}`);
    checked += 1;
  }
  assert.ok(checked > 300, `${checked} seeds checked`);
});

// ---------- issues ----------

test('issues are the same on every run', () => {
  // Compared as text: the store decides "nothing changed" by comparing them so.
  for (const input of INPUTS) {
    assert.equal(JSON.stringify(plan(input, 'y').issues), JSON.stringify(plans.get(input).issues), `seed ${input.seed}`);
    const reversed = plan({ ...input, tasks: [...input.tasks].reverse() }, 'y');
    assert.equal(JSON.stringify(reversed.issues), JSON.stringify(plans.get(input).issues), `seed ${input.seed}, tasks reversed`);
  }
});

test('every option offered, once taken, removes the issue', () => {
  let taken = 0;
  const actions = new Set();
  const cases = [...INPUTS.map((input) => [input, plans.get(input)]), ...VARIATIONS.filter(([name]) => name !== 'again').map(([, input, result]) => [input, result])];
  for (const [input, result] of cases) {
    for (const issue of result.issues) {
      for (const option of issue.options) {
        const after = plan(applyOption(input, result, issue, option), 'o');
        const left = option.action === 'unlock'
          ? after.issues.filter((i) => i.block_id === option.block_id)
          : after.issues.filter((i) => i.task_id === issue.task_id && i.kind !== 'locked_conflict');
        assert.deepEqual(left, [], `seed ${input.seed}: ${issue.kind} of ${issue.task_id}, ${JSON.stringify(option)}`);
        taken += 1;
        actions.add(option.action);
      }
    }
  }
  assert.ok(taken > 500, `${taken} options taken`);
  assert.deepEqual([...actions].sort(), ['defer_task', 'extend_deadline', 'reduce_estimate', 'reduce_min_chunk', 'unlock']);
});

test('only the first three issues carry options', () => {
  for (const [, input, result] of [...INPUTS.map((i) => [null, i, plans.get(i)]), ...VARIATIONS]) {
    result.issues.slice(3).forEach((i) => assert.deepEqual(i.options, [], `seed ${input.seed}`));
  }
});

test('the corpus reaches every kind of issue', () => {
  const all = [...plans.values(), ...VARIATIONS.map(([, , r]) => r)].flatMap((r) => r.issues);
  const count = (kind) => all.filter((i) => i.kind === kind).length;
  for (const kind of ['hard_deadline_miss', 'window_too_small', 'no_room_in_horizon', 'locked_conflict']) assert.ok(count(kind) > 10, `${kind}: ${count(kind)}`);
  const reasons = new Set(all.flatMap((i) => i.because.map((b) => b.type)));
  assert.deepEqual([...reasons].sort(), ['event', 'fragments', 'outside_hours', 'task', 'too_late']);
});
