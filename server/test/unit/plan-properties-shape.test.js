// Unit: the rules of a day's shape (sessions and breaks), checked over seeded scenarios with day
// profiles, sleep, travel and rules (test/support/plan-corpus.js), together with every rule a plan
// without them keeps. A failure names the seed; `scenario(seed, options)` rebuilds the input. Runs in
// UTC here and, through the -zone and -halfhour files, where the clocks change and half an hour off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule, taskOrder } from '../../src/plan.js';
import { scenario, ids, RULES, SHAPE_RULES, placements, applyOption, replanOf, streaksOf, isSmall, neighbours, minutesBefore } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const FIELDS = { hard: 0.5, earliest: 0.15, done: 0.15, beyond: 0.03 };
/** 250 ordinary seeds and 50 dense ones, each with a day's shape and rules. */
const INPUTS = [
  ...range(1, 250).map((seed) => scenario(seed, { with: FIELDS, day: {}, rules: true })),
  ...range(1001, 1050).map((seed) => scenario(seed, { tasks: 60, events: 40, horizonDays: 10, with: FIELDS, day: {}, rules: true })),
];
const ALL_RULES = { ...RULES, ...SHAPE_RULES };

const plan = (input, prefix = 'b') => planSchedule({ ...input, makeId: ids(prefix) });
const plans = new Map(INPUTS.map((input) => [input, plan(input)]));
/** The same inputs with grouping off: where the pass order is the order of placement. */
const UNGROUPED = INPUTS.map((input) => ({ ...input, shape: { ...input.shape, group: false } }));
const ungrouped = new Map(UNGROUPED.map((input) => [input, plan(input)]));

for (const [name, rule] of Object.entries(ALL_RULES)) {
  test(name, () => {
    for (const input of INPUTS) rule(input, plans.get(input));
    for (const input of UNGROUPED) rule(input, ungrouped.get(input));
  });
}

test('the same input gives the same plan, in any order', () => {
  for (const input of INPUTS) {
    assert.deepEqual(plan(input, 'x'), plan(input, 'x'), `seed ${input.seed}`);
    const reversed = plan({ ...input, tasks: [...input.tasks].reverse() });
    assert.deepEqual(placements(reversed), placements(plans.get(input)), `seed ${input.seed}, reversed`);
    assert.deepEqual(reversed.shape, plans.get(input).shape, `seed ${input.seed}, reversed`);
  }
});

test('work the rules displace is reported, never dropped', () => {
  let displaced = 0;
  for (const input of INPUTS) {
    const { shape: _, ...plain } = input;
    const without = plan(plain, 'p');
    const result = plans.get(input);
    for (const t of input.tasks) {
      if (without.health[t.id].unscheduledMinutes > 0 || result.health[t.id].unscheduledMinutes === 0) continue;
      displaced += 1;
      assert.ok(result.issues.some((i) => i.task_id === t.id), `seed ${input.seed}: ${t.id} lost time to the rules and is not reported`);
    }
  }
  assert.ok(displaced > 20, `${displaced} tasks displaced`);
});

// ---------- the next replans (each seed: the plan from nothing, then variations of it) ----------

const newcomer = (input) => ({
  id: 'new', title: 'New', priority: 'asap', status: 'todo', category: 'work', duration_minutes: 90, min_chunk_minutes: 30,
  deadline_ts: Math.floor(input.now / MIN) * MIN + 180 * MIN, deadline_kind: 'hard', created_at: 0,
});
const VARIATIONS = INPUTS.flatMap((input) => {
  const a = plans.get(input);
  const out = [];
  const add = (name, varied) => out.push([name, varied, plan(varied, 'v')]);
  add('again', replanOf(input, a));
  add('new task', replanOf(input, a, { tasks: [...input.tasks, newcomer(input)] }));
  add('twenty minutes later', replanOf(input, a, { now: input.now + 20 * MIN }));
  const pinned = a.blocks.map((b, i) => (i % 7 === 0 ? { ...b, locked: 1 } : b));
  add('pinned', { ...replanOf(input, a), previous: pinned });
  // A plan made without rules, planned again with them twenty minutes later: kept blocks next to new ones.
  const { shape: _, ...plain } = input;
  add('from a plan without rules', { ...input, now: input.now + 20 * MIN, previous: plan(plain, 'w').blocks });
  // A long session's last block ended a minute ago: still stored, or dropped with its break kept.
  const long = streaksOf(input, a).find((s) => s.end - s.start >= input.shape.focus.min * MIN && s.end > input.now);
  if (long) {
    const now = long.end + MIN;
    // Still stored: the replan made before the block was removed reads it as having ended.
    add('a session ended a minute ago', replanOf(input, a, { now, tasks: [...input.tasks, { ...newcomer(input), deadline_ts: null, deadline_kind: undefined }] }));
    const kept = a.blocks.filter((b) => b.end_ts > now);
    add('its blocks dropped, its break kept', { ...replanOf(input, a, { now, tasks: [...input.tasks, { ...newcomer(input), deadline_ts: null, deadline_kind: undefined }] }), previous: kept });
  }
  return out;
});
const variation = (name) => VARIATIONS.filter(([n]) => n === name);

test('planning again from its own result changes nothing', () => {
  for (const [, input, result] of variation('again')) {
    const original = plans.get(INPUTS.find((i) => i.seed === input.seed && i.tasks === input.tasks));
    for (const key of ['blocks', 'health', 'issues', 'shape', 'relaxed']) assert.deepEqual(result[key], original[key], `seed ${input.seed}: ${key}`);
    assert.deepEqual(plan(replanOf(input, result), 'w').blocks, original.blocks, `seed ${input.seed}, third run`);
  }
});

test('every rule holds on every variation', () => {
  for (const [name, input, result] of VARIATIONS) {
    for (const rule of Object.values(ALL_RULES)) {
      try {
        rule(input, result, { previous: input.previous });
      } catch (e) {
        e.message = `${name}: ${e.message}`;
        throw e;
      }
    }
  }
});

test('planning again with nothing changed moves nothing and says the same', () => {
  for (const [name, input, result] of VARIATIONS) {
    const next = plan(replanOf(input, result), 'z');
    assert.deepEqual(next.blocks, result.blocks, `seed ${input.seed} ${name}: blocks`);
    assert.equal(JSON.stringify(next.issues), JSON.stringify(result.issues), `seed ${input.seed} ${name}: issues`);
    assert.deepEqual(next.shape, result.shape, `seed ${input.seed} ${name}: shape`);
  }
});

const key = (b) => `${b.id} ${b.task_id} ${b.start_ts}-${b.end_ts}`;
test('an unrelated new task moves nothing that starts in the next two hours', () => {
  for (const [, input, result] of variation('new task')) {
    const kept = new Set(result.blocks.map(key));
    for (const b of input.previous.filter((x) => x.end_ts > input.now && x.start_ts < input.now + 120 * MIN)) assert.ok(kept.has(key(b)), `seed ${input.seed}: ${key(b)} moved`);
  }
});

test('a break outlives the block it follows', () => {
  let checked = 0;
  for (const [, input, result] of variation('its blocks dropped, its break kept')) {
    const row = input.previousShape.find((r) => r.kind === 'recovery' && r.start_ts <= input.now + 60 * MIN && r.end_ts > input.now && !input.previous.some((b) => b.end_ts <= r.start_ts && b.end_ts >= r.start_ts - input.shape.recovery.minutes * MIN));
    if (!row) continue;
    const carried = new Set(input.previous.map((b) => b.id));
    for (const b of result.blocks.filter((x) => !carried.has(x.id))) assert.ok(b.start_ts >= row.end_ts, `seed ${input.seed}: ${b.task_id} starts ${new Date(b.start_ts).toISOString()} inside the break to ${new Date(row.end_ts).toISOString()}`);
    // Still shown, from where a way there that is spent in it ends.
    const ways = result.shape.filter((r) => r.kind === 'travel' && r.task_id && r.start_ts <= row.start_ts && r.end_ts > row.start_ts);
    const from = Math.max(row.start_ts, ...ways.map((r) => r.end_ts));
    if (from < row.end_ts) assert.ok(result.shape.some((r) => r.kind === 'recovery' && r.start_ts === from), `seed ${input.seed}: the break in progress is still shown`);
    checked += 1;
  }
  assert.ok(checked > 30, `${checked} breaks in progress`);
});

test('every option offered, once taken, removes the issue', () => {
  let taken = 0;
  const cases = [...INPUTS.map((input) => [input, plans.get(input)]), ...variation('twenty minutes later').map(([, input, result]) => [input, result])];
  for (const [input, result] of cases) {
    for (const issue of result.issues) {
      for (const option of issue.options) {
        const after = plan(applyOption(input, result, issue, option), 'o');
        const left = option.action === 'unlock'
          ? after.issues.filter((i) => i.block_id === option.block_id)
          : after.issues.filter((i) => i.task_id === issue.task_id && i.kind !== 'locked_conflict');
        assert.deepEqual(left, [], `seed ${input.seed}: ${issue.kind} of ${issue.task_id}, ${JSON.stringify(option)}`);
        taken += 1;
      }
    }
  }
  assert.ok(taken > 150, `${taken} options taken`);
});

test('the corpus reaches every shape of a session', () => {
  const all = [...plans.entries()];
  const rows = (r) => r.shape.filter((x) => x.kind === 'recovery');
  const twoBreaks = all.filter(([, r]) => rows(r).length >= 2).length;
  assert.ok(twoBreaks > 100, `${twoBreaks} plans with two breaks or more`);
  const stretched = all.filter(([i, r]) => streaksOf(i, r).some((s) => s.end - s.start > i.shape.focus.preferred * MIN)).length;
  assert.ok(stretched > 30, `${stretched} plans stretch a session to finish a task`);
  const inProgress = variation('its blocks dropped, its break kept').filter(([, i]) => i.previousShape.some((r) => r.kind === 'recovery' && r.start_ts <= i.now && r.end_ts > i.now)).length;
  assert.ok(inProgress > 30, `${inProgress} breaks in progress carried`);
  const mixed = variation('from a plan without rules').filter(([, i, r]) => {
    const kept = new Set(i.previous.map((b) => b.id));
    return r.blocks.some((b) => kept.has(b.id)) && r.blocks.some((b) => !kept.has(b.id));
  }).length;
  assert.ok(mixed > 30, `${mixed} plans with a kept block from a plan without rules next to new ones`);
});

// ---------- transitions, grouping and small tasks ----------

/** Whether each task with a deadline gets its minutes before it. */
const onTime = (input, result) => new Map(input.tasks.filter((t) => t.deadline_ts != null).map((t) => [t.id,
  minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts) >= t.duration_minutes - (t.done_minutes ?? 0)]));

test('grouping never makes a deadline late', () => {
  for (const [i, input] of INPUTS.entries()) {
    const grouped = onTime(input, plans.get(input));
    for (const [id, ok] of onTime(input, ungrouped.get(UNGROUPED[i]))) {
      if (ok) assert.ok(grouped.get(id), `seed ${input.seed}: ${id} is on time without grouping and late with it`);
    }
  }
});

test('a small task is never the reason a session starts later', () => {
  // Small tasks of no project (grouping may pull one of a project into its session) are removed and
  // the plan made again from nothing. Settling keeps positions from round to round, so a block may
  // start elsewhere; but no other task has less time planned or misses a deadline it met without them.
  let removed = 0;
  for (const input of INPUTS) {
    const small = new Set(input.tasks.filter((t) => isSmall(input, t) && !t.project_id).map((t) => t.id));
    if (!small.size) continue;
    removed += small.size;
    const fresh = { ...input, previous: [], previousShape: [], past: [] };
    const all = plan(fresh, 's');
    const without = plan({ ...fresh, tasks: input.tasks.filter((t) => !small.has(t.id)) }, 's');
    const late = onTime(input, all);
    for (const [id, ok] of onTime(input, without)) assert.ok(!ok || late.get(id), `seed ${input.seed}: ${id} is late because of the small tasks`);
    for (const t of input.tasks.filter((x) => !small.has(x.id))) {
      assert.ok(all.health[t.id].unscheduledMinutes <= without.health[t.id].unscheduledMinutes, `seed ${input.seed}: ${t.id} has less time planned because of the small tasks`);
    }
  }
  assert.ok(removed > 100, `${removed} small tasks removed`);
});

test('the corpus reaches every shape of a transition, a group and a small task', () => {
  const all = [...plans.entries()];
  const withRow = all.filter(([, r]) => r.shape.some((x) => x.kind === 'transition')).length;
  assert.ok(withRow > 60, `${withRow} plans with a transition row`);
  // Recovery and a transition were both due and the gap is the larger of the two.
  const both = all.filter(([i, r]) => neighbours(i, r).some((n) => n.long && n.need > 0 && n.b.start_ts - n.a.end_ts === Math.ceil(Math.max(n.need, i.shape.recovery.minutes * MIN) / (15 * MIN)) * 15 * MIN)).length;
  assert.ok(both > 40, `${both} plans where a break and a transition share a gap`);
  const leadIn = all.filter(([i, r]) => neighbours(i, r).some((n) => n.long && n.tb?.travel_before_minutes
    && n.b.start_ts - n.tb.travel_before_minutes * MIN < n.a.end_ts + i.shape.recovery.minutes * MIN)).length;
  assert.ok(leadIn > 40, `${leadIn} plans with a way there inside a break's time`);
  const pulled = INPUTS.filter((input, i) => JSON.stringify(placements(plans.get(input))) !== JSON.stringify(placements(ungrouped.get(UNGROUPED[i])))).length;
  assert.ok(pulled > 60, `${pulled} plans changed by grouping`);
  const later = all.filter(([i, r]) => {
    // In the plain pass order the small task comes first; it is placed after the larger one.
    const plain = new Map([...i.tasks].sort(taskOrder).map((t, k) => [t.id, k]));
    const first = (id) => Math.min(...r.blocks.filter((b) => b.task_id === id).map((b) => b.start_ts));
    const placed = (t) => r.blocks.some((b) => b.task_id === t.id);
    const small = i.tasks.filter((t) => isSmall(i, t) && placed(t));
    return small.some((s) => i.tasks.some((t) => !isSmall(i, t) && placed(t) && plain.get(t.id) > plain.get(s.id) && first(s.id) > first(t.id)));
  }).length;
  assert.ok(later > 60, `${later} plans with a small task after a larger one`);
});

// ---------- the utilisation target ----------

/** Every third input with a target, planned again at another share. */
const TARGETED = INPUTS.filter((input, i) => input.days && i % 3 === 0);
const atShare = (input, percent) => plan({ ...input, days: input.days.map((d) => ({ ...d, percent })) }, 'u');

test('the target is applied to discretionary time only', () => {
  for (const input of TARGETED) {
    const [low, full] = [atShare(input, 30), atShare(input, 100)];
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const personal = (b) => byId.get(b.task_id).category === 'personal';
    // Work blocks before the first block that could differ (a personal one, or work in discretionary time) are the same.
    const firstPersonal = (r) => Math.min(...r.blocks.filter(personal).map((b) => b.start_ts));
    const until = Math.min(firstPersonal(low), firstPersonal(full));
    const work = (r) => placements({ blocks: r.blocks.filter((b) => !personal(b) && b.end_ts <= until) });
    assert.deepEqual(work(low), work(full), `seed ${input.seed}`);
  }
});

test('an obligation ignores the target', () => {
  for (const input of TARGETED) {
    const [low, full] = [onTime(input, atShare(input, 30)), onTime(input, atShare(input, 100))];
    for (const t of input.tasks.filter((x) => x.deadline_kind === 'hard')) if (full.get(t.id)) assert.ok(low.get(t.id), `seed ${input.seed}: ${t.id}`);
  }
});

test('the target never makes a deadline late', () => {
  // Or, where placing it without the target could not undo what the target did to the tasks before
  // it (the plan is greedy), the task is listed as having been planned without the target.
  for (const input of TARGETED) {
    const full = onTime(input, atShare(input, 100));
    for (const result of [atShare(input, 30), plans.get(input)]) {
      const given = onTime(input, result);
      const relaxed = result.relaxed.find((x) => x.rule === 'utilisation')?.task_ids ?? [];
      for (const [id, ok] of full) if (ok) assert.ok(given.get(id) || relaxed.includes(id), `seed ${input.seed}: ${id}`);
    }
  }
});

test('the corpus reaches every shape of the target', () => {
  let moved = 0;
  let protectedTime = 0;
  let keptFree = 0;
  for (const input of INPUTS.filter((x) => x.days)) {
    const r = plans.get(input);
    if (r.relaxed.some((x) => x.rule === 'utilisation')) protectedTime += 1;
    if (r.issues.some((i) => i.because.some((b) => b.type === 'kept_free'))) keptFree += 1;
  }
  for (const input of TARGETED) {
    // A personal task starts later with the target than without it.
    const full = atShare(input, 100);
    const first = (r, id) => Math.min(...r.blocks.filter((b) => b.task_id === id).map((b) => b.start_ts));
    if (input.tasks.some((t) => t.category === 'personal' && first(plans.get(input), t.id) > first(full, t.id))) moved += 1;
  }
  assert.ok(moved > 30, `${moved} plans where the target moved a personal task to later`);
  assert.ok(protectedTime > 30, `${protectedTime} plans where a deadline used protected time`);
  assert.ok(keptFree > 20, `${keptFree} plans with time kept free given as a reason`);
});
