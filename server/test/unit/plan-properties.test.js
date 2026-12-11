// Unit: rules every plan keeps, checked over hundreds of seeded scenarios (test/support/plan-corpus.js).
// A failure names the seed; `scenario(seed, options)` rebuilds the input. Runs in UTC here and,
// through plan-properties-zone.test.js, in a zone whose clocks change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';
import { scenario, ids, RULES, placements, assertPlanValid, judgeOptions, checkExtraHours, extraCouldHelp, harmsNone, minutesBefore, countsFrom, horizonOf, localWindows, localMoment, fingerprint, checkFingerprints, answerSuite, judgeResets, RESET_RULES } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/**
 * About half the deadlines hard, 15% of tasks with an earliest start, 15% with work done (some more
 * than all), 3% long with a hard deadline after the horizon.
 */
const FIELDS = { hard: 0.5, earliest: 0.15, done: 0.15, beyond: 0.03 };
/** The scenarios in the old shape (weekday hours): 300 ordinary seeds, then 100 dense and overloaded ones. */
const OLD = [
  ...range(1, 300).map((seed) => scenario(seed, { with: FIELDS })),
  ...range(1001, 1100).map((seed) => scenario(seed, { tasks: 60, events: 40, horizonDays: 10, with: FIELDS })),
];
/** The same seeds with the shape of a day: windows from day profiles, sleep, commute and travel. */
const DAYS = [
  ...range(1, 300).map((seed) => scenario(seed, { with: FIELDS, day: {} })),
  ...range(1001, 1100).map((seed) => scenario(seed, { tasks: 60, events: 40, horizonDays: 10, with: FIELDS, day: {} })),
];
/** Every scenario the rules are checked on. */
const INPUTS = [...OLD, ...DAYS];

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
  const pastHorizon = INPUTS.filter((i) => i.tasks.some((t) => t.deadline_kind === 'hard' && t.deadline_ts > horizonOf(i)
    && plans.get(i).issues.some((x) => x.task_id === t.id && x.kind === 'no_room_in_horizon'))).length;
  assert.ok(pastHorizon > 10, `${pastHorizon} plans leave work due after the horizon not yet planned`);
  const hardShort = INPUTS.filter((i) => i.tasks.some((t) => t.deadline_kind === 'hard' && plans.get(i).health[t.id].atRisk)).length;
  assert.ok(hardShort > 20, `${hardShort} plans flag a hard deadline`);
});

// ---------- keeping the previous plan (each seed: plan A from nothing, then variations of A) ----------

const key = (b) => `${b.id} ${b.task_id} ${b.start_ts}-${b.end_ts}`;
/** A hard ASAP task due in three hours that nothing else depends on. */
const newcomer = (input) => ({
  id: 'new', title: 'New', priority: 'asap', status: 'todo', category: 'work', duration_minutes: 90, min_chunk_minutes: 30,
  deadline_ts: Math.floor(input.now / MIN) * MIN + 180 * MIN, deadline_kind: 'hard', created_at: 0,
});

/** Variations of every seed: [name, input, result, previous]; by the input they vary in VARIED. */
const VARIED = new Map();
const VARIATIONS = INPUTS.flatMap((input) => {
  const a = plans.get(input).blocks;
  const out = [];
  VARIED.set(input, out);
  const add = (name, varied, previous, extra = {}) => out.push([name, varied, plan({ ...varied, previous, ...extra }, 'v'), previous]);
  add('again', input, a);
  const withNew = { ...input, tasks: [...input.tasks, newcomer(input)] };
  add('new task', withNew, a);
  const pinned = a.map((b, i) => (i % 7 === 0 ? { ...b, locked: 1 } : b));
  const onPin = pinned.find((b) => b.locked);
  const events = input.seed % 2 && onPin ? [...input.events, { id: 'over', title: 'Over the pin', start_ts: onPin.start_ts - 15 * MIN, end_ts: onPin.end_ts }] : input.events;
  add('pinned', { ...withNew, events }, pinned);
  if (input.busy && input.seed % 6 === 0 && onPin) {
    // The new input puts a pin inside sleep or a travel buffer: it stays, and is reported.
    const type = input.seed % 12 ? 'travel' : 'sleep';
    add('pinned under busy time', { ...withNew, busy: [...input.busy, { start_ts: onPin.start_ts + 15 * MIN, end_ts: onPin.end_ts + 30 * MIN, type }] }, pinned);
  }
  add('twenty minutes later', { ...input, now: input.now + 20 * MIN }, a);
  add('thirty seconds later', { ...input, now: input.now + 30 * 1000 }, a);
  // Obligations arrive while the plan holds places the tasks would no longer take: the earliest
  // starts that put them there are gone, and two long hard tasks are due tomorrow and the day after.
  // (No variation above has kept positions beyond the freeze window that a deadline needs.)
  const loose = input.tasks.map(({ earliest_start_ts: _, ...t }) => t);
  const due = (id, days, hours) => ({
    id, title: id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: hours * 60, min_chunk_minutes: 30,
    deadline_ts: Math.floor(input.now / MIN) * MIN + days * 24 * 60 * MIN, deadline_kind: 'hard', created_at: 9, // a deadline is set to the minute
  });
  add('obligations arrive', { ...input, tasks: [...loose, due('due1', 1, 6), due('due2', 2, 8)] }, a);
  // Work reported in the middle of a block: the first block that starts after now is half over,
  // and its task reports the half (or a quarter, or nothing).
  const running = [...a].sort((x, y) => x.start_ts - y.start_ts).find((b) => b.start_ts >= input.now && b.end_ts - b.start_ts >= 30 * MIN);
  if (running) {
    const mid = running.start_ts + Math.floor((running.end_ts - running.start_ts) / 2 / MIN) * MIN + (input.seed % 3) * 7000;
    const reported = [Math.round((mid - running.start_ts) / MIN), Math.round((mid - running.start_ts) / MIN / 2), 0][input.seed % 3];
    // A report sets done_at, as the server records it; no report leaves the task as it was.
    const tasks = input.tasks.map((t) => (t.id === running.task_id && reported ? { ...t, done_minutes: (t.done_minutes ?? 0) + reported, done_at: mid } : t));
    add('work reported mid-block', { ...input, now: mid, tasks }, a);
  }
  // A hard deadline set inside the freeze window on the task whose next block is frozen after it.
  const frozen = a.find((b) => b.start_ts > input.now && b.start_ts < input.now + 120 * MIN);
  if (frozen) {
    const tasks = input.tasks.map((t) => (t.id === frozen.task_id ? { ...t, deadline_ts: frozen.end_ts - 15 * MIN, deadline_kind: 'hard' } : t));
    add('own deadline in the freeze window', { ...input, tasks }, a);
  }
  // A travel buffer arrives over the block about to start (frozen): the block gives way.
  if (input.busy && frozen) {
    add('travel over a frozen block', { ...input, busy: [...input.busy, { start_ts: frozen.start_ts - 15 * MIN, end_ts: frozen.start_ts + 30 * MIN, type: 'travel' }] }, a);
  }
  return out;
});
const variation = (name) => VARIATIONS.filter(([n]) => n === name);

test('every plan is the plan it was before this phase', () => {
  // Fingerprints recorded from the planner before Phase 5 (UPDATE_FINGERPRINTS=1 records them):
  // every seed's plan and each variation planned from it, in this zone.
  const groups = new Map(INPUTS.map((input, i) => [`${i} seed ${input.seed}`, [plans.get(input), ...VARIED.get(input).map(([, , r]) => r)]]));
  const compared = checkFingerprints('plan-properties', groups);
  assert.ok(process.env.UPDATE_FINGERPRINTS === '1' || compared === 0 || compared > 5000, `${compared} plans compared`);
});

test('without options the plan is the same and no option is listed', () => {
  const blank = (result) => ({ ...result, issues: result.issues.map((i) => ({ ...i, options: [] })) });
  for (const input of INPUTS) {
    const without = planSchedule({ ...input, makeId: ids('b'), options: false });
    assert.ok(without.issues.every((i) => i.options.length === 0), `seed ${input.seed}: an option is listed`);
    assert.equal(fingerprint(without), fingerprint(blank(plans.get(input))), `seed ${input.seed}`);
  }
  for (const [name, input, result, previous] of VARIATIONS.filter((_, i) => i % 5 === 0)) {
    const without = planSchedule({ ...input, previous, makeId: ids('v'), options: false });
    assert.equal(fingerprint(without), fingerprint(blank(result)), `seed ${input.seed} ${name}`);
  }
});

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

test('planning again with nothing changed adds or removes no issue and moves nothing', () => {
  // The second look at the same input says what the first said: no deadline is missed in a reply
  // that the next replan takes back.
  let checked = 0;
  for (const [name, input, result] of VARIATIONS) {
    const next = plan({ ...input, previous: result.blocks }, 'z');
    assert.deepEqual(next.blocks, result.blocks, `seed ${input.seed} ${name}: blocks`);
    assert.equal(JSON.stringify(next.issues), JSON.stringify(result.issues), `seed ${input.seed} ${name}: issues`);
    checked += 1;
  }
  assert.ok(checked > 2000, `${checked} checked`);
});

/** Minutes short of hard deadlines inside the horizon. */
const hardShortfall = (input, result) => input.tasks
  .filter((t) => t.deadline_kind === 'hard' && t.deadline_ts != null && t.deadline_ts <= horizonOf(input))
  .reduce((sum, t) => sum + Math.max(0, Math.max(0, t.duration_minutes - (t.done_minutes ?? 0)) - minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, input.now))), 0);

test('a kept position never costs a hard deadline that planning afresh would meet', () => {
  // Afresh: only the pins and the freeze window of the previous plan, as `fresh` but keeping the freeze.
  let met = 0;
  for (const [name, input, result, previous] of VARIATIONS) {
    const held = previous.filter((b) => b.locked || b.start_ts < input.now + 120 * MIN);
    const afresh = plan({ ...input, previous: held, options: false }, 'a');
    if (hardShortfall(input, afresh) > 0) continue;
    assert.equal(hardShortfall(input, result), 0, `seed ${input.seed} ${name}: afresh meets every hard deadline, the kept plan does not`);
    met += 1;
  }
  assert.ok(met > 400, `${met} checked`);
  const arrivals = variation('obligations arrive');
  assert.ok(arrivals.filter(([, input, , previous]) => previous.some((b) => b.start_ts >= input.now + 120 * MIN)).length > 300, 'kept positions are in play');
});

test('work reported during a block is counted once', () => {
  // Planned from when work was last reported, done, and unplaced add up to the estimate; nothing that has ended is planned.
  let checked = 0;
  for (const [, input, result] of variation('work reported mid-block')) {
    for (const t of input.tasks) {
      const left = Math.max(0, t.duration_minutes - (t.done_minutes ?? 0));
      const own = result.blocks.filter((b) => b.task_id === t.id);
      const planned = own.reduce((sum, b) => sum + b.end_ts - Math.max(b.start_ts, countsFrom(t, input.now)), 0) / MIN;
      assert.equal(planned + result.health[t.id].unscheduledMinutes, left, `seed ${input.seed} ${t.id}`);
      for (const b of own) assert.ok(b.end_ts > input.now, `seed ${input.seed}: a block that has ended`);
    }
    checked += 1;
  }
  assert.ok(checked > 300, `${checked} checked`);
});

test('thirty seconds later with nothing changed, nothing moves', () => {
  for (const [, input, result] of variation('thirty seconds later')) {
    const original = plans.get(INPUTS.find((i) => i.seed === input.seed && i.tasks === input.tasks));
    if (original.blocks.some((b) => b.end_ts <= input.now)) continue;
    assert.deepEqual(result.blocks, original.blocks, `seed ${input.seed}`);
  }
});

test("a frozen block that has not started never ends after its own task's hard deadline when earlier time would do", () => {
  // Compared with planning that task afresh around everything else that is pinned or frozen.
  let checked = 0;
  for (const [, input, result, previous] of variation('own deadline in the freeze window')) {
    const own = input.tasks.find((t) => t.deadline_kind === 'hard' && previous.some((b) => b.task_id === t.id && b.start_ts > input.now && b.start_ts < input.now + 120 * MIN && b.end_ts - 15 * MIN === t.deadline_ts));
    const held = previous.filter((b) => b.locked || (b.start_ts < input.now + 120 * MIN && (b.task_id !== own.id || b.start_ts <= input.now)));
    const afresh = plan({ ...input, previous: held }, 'f');
    assert.ok(hardShortfall(input, result) <= hardShortfall(input, afresh), `seed ${input.seed}: ${hardShortfall(input, result)} vs ${hardShortfall(input, afresh)}`);
    checked += 1;
  }
  assert.ok(checked > 100, `${checked} checked`);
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

/** Whether `t` misses a deadline of either kind in `result`. */
const lateIn = (input, t, result) => t.deadline_ts != null
  && minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, input.now)) < Math.max(0, t.duration_minutes - (t.done_minutes ?? 0));

/**
 * The rules of an option taken (the four tests below), judged in one pass over the plans of the
 * corpus and their variations (but "again"): each plan after an option is made once and read by all.
 */
const OPTION_RULES = {
  removes({ input, result, issue, option, after, count }) {
    const left = option.action === 'unlock'
      ? after.issues.filter((i) => i.block_id === option.block_id)
      : after.issues.filter((i) => i.task_id === issue.task_id && i.kind !== 'locked_conflict');
    assert.deepEqual(left, [], `seed ${input.seed}: ${issue.kind} of ${issue.task_id}, ${JSON.stringify(option)}`);
    if (option.action === 'defer_task') {
      assert.ok(after.health[option.task_id].unscheduledMinutes <= result.health[option.task_id].unscheduledMinutes, `seed ${input.seed}: deferring ${option.task_id} leaves it less planned`);
    }
    count('taken');
    count(`action ${option.action}`, 0);
  },
  extra({ input, result, issue, option, after, back, count, caseIndex }) {
    if (option.action !== 'add_window') return;
    count('offering', caseIndex);
    checkExtraHours(input, result, issue, option);
    // Taken, it clears the issue and leaves every other task no worse.
    // As the server takes it (scheduler.js changeDays, nothing released): the plan the option was tried with.
    assert.deepEqual(after.issues.filter((i) => i.task_id === issue.task_id && i.kind !== 'locked_conflict'), [], `seed ${input.seed}: ${JSON.stringify(option)} leaves ${issue.task_id} short`);
    assert.ok(harmsNone(input, result, after, issue.task_id), `seed ${input.seed}: ${JSON.stringify(option)} harms another task`);
    // Taken away again (the server plans from the plan remembered when it was added): the plan before.
    const where = (r) => r.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]);
    assert.deepEqual(where(back()), where(result), `seed ${input.seed}: ${JSON.stringify(option)} taken away does not give back the plan before`);
  },
  worse({ input, result, issue, option, after, count }) {
    // No other task becomes late or is planned less: nobody pays for an option without being asked.
    // Unpinning is exempt: it ends a double booking with a fixed event, and is the only remedy for it.
    if (option.action === 'unlock') return;
    for (const t of input.tasks.filter((x) => x.id !== issue.task_id)) {
      const what = `seed ${input.seed}: ${issue.kind} of ${issue.task_id}, ${JSON.stringify(option)}`;
      assert.ok(lateIn(input, t, result) || !lateIn(input, t, after), `${what} makes ${t.id} late`);
      assert.ok(after.health[t.id].unscheduledMinutes <= result.health[t.id].unscheduledMinutes, `${what} plans less of ${t.id}`);
    }
    count('not worse');
  },
  running({ input, result, name, issue, option, after }) {
    // A block in progress always stays (docs/SCHEDULING.md §7a): no option is offered that would drop one.
    if (name === null) return;
    for (const b of result.blocks.filter((x) => x.start_ts <= input.now && x.end_ts > input.now && x.task_id !== issue.task_id)) {
      assert.ok(after.blocks.some((x) => x.id === b.id && x.start_ts === b.start_ts), `seed ${input.seed} ${name}: ${JSON.stringify(option)} drops ${b.id} of ${b.task_id}, in progress`);
    }
  },
};
let optionsJudged;
const judged = () => (optionsJudged ??= judgeOptions([
  ...INPUTS.map((input) => [input, plans.get(input), null]),
  ...VARIATIONS.filter(([name]) => name !== 'again').map(([name, input, result]) => [input, result, name]),
], plan, OPTION_RULES));
const noFailures = (rule) => {
  const { failures } = judged();
  assert.equal(failures[rule].length, 0, `${failures[rule].length} options break it; the first: ${failures[rule][0]}`);
};

test('every option offered, once taken, removes the issue', () => {
  noFailures('removes');
  const { counts } = judged();
  assert.ok(counts('taken') > 500, `${counts('taken')} options taken`);
  const actions = ['add_window', 'defer_task', 'extend_deadline', 'reduce_estimate', 'reduce_min_chunk', 'unlock'];
  assert.deepEqual(actions.filter((a) => counts(`action ${a}`)), actions);
});

test('extra hours offered never touch the night, an event or a pinned block, never exceed three hours, end by the deadline, and once taken clear the issue and harm no other task', () => {
  noFailures('extra');
  // The corpus is not trivial.
  assert.ok(judged().counts('offering') >= 20, `${judged().counts('offering')} plans offering to work longer on one day`);
});

test('an option, once taken, leaves every other task no worse', () => {
  noFailures('worse');
  assert.ok(judged().counts('not worse') > 500, `${judged().counts('not worse')} options taken`);
});

test('taking an option never removes a block in progress of another task', () => {
  noFailures('running');
  const running = VARIATIONS.filter(([n, input, result]) => n !== 'again' && result.blocks.some((b) => b.start_ts <= input.now && b.end_ts > input.now)).length;
  assert.ok(running > 300, `${running} plans with a block in progress`);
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
  assert.deepEqual([...reasons].sort(), ['commute', 'event', 'fragments', 'outside_hours', 'sleep', 'task', 'too_late', 'travel']);
});

// ---------- the shape of a day: concrete windows, discretionary windows, hard busy time ----------

const DAY_MS = 24 * 60 * MIN;
/** The weekday hours of an old-shape scenario as concrete windows, built by the corpus, not the planner. */
const concrete = (input) => ['work', 'personal'].flatMap((area) => localWindows(input.settings[`${area}Hours`], input.now - DAY_MS, horizonOf(input))
  .map(([start_ts, end_ts]) => ({ start_ts, end_ts, area, discretionary: false })));

test('the plan from concrete windows is the plan from weekday hours', () => {
  for (const input of OLD) {
    const windows = concrete(input);
    const fromHours = plans.get(input);
    const fromWindows = plan({ ...input, windows });
    assert.deepEqual(placements(fromWindows), placements(fromHours), `seed ${input.seed}`);
    assert.deepEqual(fromWindows.health, fromHours.health, `seed ${input.seed}`);
    assert.deepEqual(fromWindows.issues, fromHours.issues, `seed ${input.seed}`);
    // And from a previous plan, twenty minutes on.
    const later = { ...input, now: input.now + 20 * MIN, previous: fromHours.blocks };
    const a = plan(later, 'p');
    const b = plan({ ...later, windows }, 'p');
    assert.deepEqual(b.blocks, a.blocks, `seed ${input.seed}, from a previous plan`);
    assert.deepEqual(b.health, a.health, `seed ${input.seed}, from a previous plan`);
    assert.deepEqual(b.issues, a.issues, `seed ${input.seed}, from a previous plan`);
  }
});

test('adding a discretionary window never moves a work task later', () => {
  // 07:00–08:00 every day, discretionary: more room. Planned alone, no work task starts later;
  // planned together, no less work is planned. A task's end is not promised: with the minimum
  // block, taking the new hour can leave a remainder that fits only a later gap (seed 8, t7, alone),
  // and tasks earlier in the pass order take the new time and leave other gaps (seeds 55 and 270).
  let earlier = 0;
  for (const input of OLD) {
    const windows = concrete(input);
    const extra = [];
    const first = new Date(input.now);
    for (let i = 0; i <= input.settings.horizonDays; i++) {
      const at = localMoment(first.getFullYear(), first.getMonth(), first.getDate() + i, 420);
      extra.push({ start_ts: at, end_ts: localMoment(first.getFullYear(), first.getMonth(), first.getDate() + i, 480), area: 'work', discretionary: true });
    }
    const work = input.tasks.filter((x) => x.category !== 'personal');
    const unplaced = (r) => work.reduce((sum, t) => sum + r.health[t.id].unscheduledMinutes, 0);
    assert.ok(unplaced(plan({ ...input, windows: [...windows, ...extra] })) <= unplaced(plan({ ...input, windows })), `seed ${input.seed}: less work is planned with more time`);
    const start = (r) => Math.min(...r.blocks.map((b) => b.start_ts));
    for (const t of work) {
      const before = plan({ ...input, tasks: [t], windows });
      const after = plan({ ...input, tasks: [t], windows: [...windows, ...extra] });
      if (!before.blocks.length) continue;
      assert.ok(start(after) <= start(before), `seed ${input.seed}: ${t.id} starts later with more time`);
      if (start(after) < start(before)) earlier += 1;
    }
  }
  assert.ok(earlier > 100, `${earlier} work tasks start earlier`);
});

/** The local date of `t`, as a string. */
const dateOf = (t) => new Date(t).toDateString();

test('the corpus reaches every shape of a day', () => {
  const crossed = DAYS.filter((i) => plans.get(i).blocks.some((b) => i.windows.some((w) => dateOf(w.start_ts) !== dateOf(w.end_ts - 1) && w.start_ts <= b.start_ts && b.end_ts <= w.end_ts && dateOf(b.start_ts) !== dateOf(w.end_ts - 1)))).length;
  assert.ok(crossed > 40, `${crossed} plans with a block in a window that crossed midnight`);
  const discretionary = DAYS.filter((i) => plans.get(i).blocks.some((b) => i.windows.some((w) => w.discretionary && w.start_ts < b.end_ts && b.start_ts < w.end_ts))).length;
  assert.ok(discretionary > 40, `${discretionary} plans with a block in a discretionary window`);
  const work = (i) => new Set(i.tasks.filter((t) => t.category !== 'personal').map((t) => t.id));
  const afterStart = DAYS.filter((i) => i.nowKind === 'hours after work started' && plans.get(i).blocks.some((b) => work(i).has(b.task_id) && dateOf(b.start_ts) === dateOf(i.now))).length;
  assert.ok(afterStart > 40, `${afterStart} plans place work today after work started`);
  const pins = variation('pinned under busy time').filter(([, i, r]) => r.blocks.some((b) => b.locked && i.busy.some((x) => x.start_ts < b.end_ts && b.start_ts < x.end_ts))).length;
  assert.ok(pins > 20, `${pins} plans with a pin under busy time`);
  const today = (i) => { const d = new Date(i.now); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const overridden = DAYS.filter((i) => i.model.overrides[today(i)]).length;
  assert.ok(overridden > 30, `${overridden} scenarios override today`);
  const bySleep = DAYS.filter((i) => {
    const awake = plan({ ...i, busy: i.busy.filter((x) => x.type !== 'sleep') }, 's');
    return awake.blocks.some((b) => i.busy.some((x) => x.type === 'sleep' && x.start_ts < b.end_ts && b.start_ts < x.end_ts));
  }).length;
  assert.ok(bySleep > 30, `${bySleep} plans where sleep took time a task would have used`);
  const kinds = new Set(DAYS.map((i) => i.nowKind));
  assert.equal(kinds.size, 7, 'every kind of now');
  // Travel: blocks right after a buffer (an event's or a task's own way), buffers that overlap.
  const afterTravel = DAYS.filter((i) => plans.get(i).blocks.some((b) => plans.get(i).shape.some((r) => r.end_ts === b.start_ts))).length;
  assert.ok(afterTravel > 40, `${afterTravel} plans with a block that starts as a travel buffer ends`);
  const overlapping = DAYS.filter((i) => {
    const rows = plans.get(i).shape;
    return rows.some((a, k) => rows.some((b, j) => j > k && a.start_ts < b.end_ts && b.start_ts < a.end_ts));
  }).length;
  assert.ok(overlapping > 20, `${overlapping} plans with buffers that overlap`);
  const ownWay = DAYS.filter((i) => plans.get(i).shape.some((r) => r.task_id !== undefined)).length;
  assert.ok(ownWay > 40, `${ownWay} plans with a task's own way there or back`);
});

// ---------- a task's own way there, of any length ----------

/**
 * Each seed with one planned task given a way there off the quarter hour (5–100 minutes) and a way
 * back, planned from nothing; then the clock moved into that way there, and into the block it leads
 * to. → [input, first plan, the block, its way there in minutes]
 */
const TRAVELLED = INPUTS.flatMap((input) => {
  const first = [...plans.get(input).blocks].sort((x, y) => x.start_ts - y.start_ts).find((b) => b.start_ts > input.now + 30 * MIN);
  if (!first) return [];
  const before = [10, 20, 25, 40, 50, 5, 70, 100][input.seed % 8];
  const tasks = input.tasks.map((t) => (t.id === first.task_id ? { ...t, travel_before_minutes: before, travel_after_minutes: [0, 5, 20][input.seed % 3] } : t));
  const varied = { ...input, tasks };
  const a = plan(varied, 't');
  const block = [...a.blocks].sort((x, y) => x.start_ts - y.start_ts).find((b) => b.task_id === first.task_id && b.start_ts - before * MIN > input.now);
  return block ? [[varied, a, block, before]] : [];
});

test('a way there that has begun, or its block in progress, keeps the block where it is', () => {
  let checked = 0;
  for (const [input, a, block, before] of TRAVELLED) {
    for (const now of [block.start_ts - before * MIN + 61 * 1000, block.start_ts - before * MIN + 7 * 1000, block.start_ts + Math.min(61 * 1000, (block.end_ts - block.start_ts) / 2)]) {
      const r = plan({ ...input, now, previous: a.blocks, options: false }, 'u');
      const kept = r.blocks.find((b) => b.id === block.id);
      assert.deepEqual(kept && [kept.start_ts, kept.end_ts], [block.start_ts, block.end_ts], `seed ${input.seed}: way there ${before} min, now ${new Date(now).toISOString()}`);
      // And planning again from that result with nothing changed changes nothing.
      assert.deepEqual(plan({ ...input, now, previous: r.blocks, options: false }, 'w').blocks, r.blocks, `seed ${input.seed}: planned again at ${new Date(now).toISOString()}`);
      checked += 1;
    }
  }
  assert.ok(checked > 1500, `${checked} checked`);
});

// ---------- Reset My Day (P6 Task 1): the rest of today planned again from now ----------

/** Every scenario, old shape and with windows, without rules. */
const RESET_INPUTS = INPUTS;
const RESET_READ = RULES;
const MOVED = 20;
let resetsJudged;
const resets = () => (resetsJudged ??= judgeResets(RESET_INPUTS, plan, RESET_READ));
for (const name of Object.keys(RESET_RULES)) {
  test(`reset: ${name}`, () => {
    const { failures } = resets();
    assert.equal(failures[name].length, 0, `${failures[name].length} resets break it; the first: ${failures[name][0]}`);
  });
}

test('reset: the corpus is not trivial', () => {
  const { counts } = resets();
  assert.ok(counts.moved >= MOVED, `${counts.moved} of ${counts.resets} resets move a block of today`);
  assert.ok(counts.later >= 20, `${counts.later} resets move work to a later day`);
  assert.ok(counts.pinKept >= 20, `${counts.pinKept} resets keep a pin inside today`);
});

// ---------- answers read from the plan (P5): every scenario, and the shapes answers must meet ----------

answerSuite({
  inputs: INPUTS,
  plans,
  plan,
  shaped: [...range(1, 150).map((seed) => scenario(seed, { with: FIELDS })), ...range(1, 150).map((seed) => scenario(seed, { with: FIELDS, day: {} }))],
});

test('working longer on one day is offered in most of the cases where it could help', () => {
  // Where some window right after the task's hours, within the limits, would clear an issue that
  // carries options (extraCouldHelp, size by size), the option is offered in most of them: one
  // day and at most three plans per issue are tried, so not always.
  let could = 0;
  let offered = 0;
  for (const input of INPUTS.filter((x) => x.seed < 1000)) {
    const result = plans.get(input);
    for (const issue of result.issues.slice(0, 3)) {
      if (!extraCouldHelp(input, result, issue, (changed) => plan(changed, 'h'))) continue;
      could += 1;
      if (issue.options.some((o) => o.action === 'add_window')) offered += 1;
    }
  }
  assert.ok(could >= 10, `${could} issues working longer could clear`);
  assert.ok(offered >= Math.ceil(could * 0.8), `offered in ${offered} of ${could}`);
});
