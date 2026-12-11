// Unit: the rules of a day's shape (sessions and breaks), checked over seeded scenarios with day
// profiles, sleep, travel and rules (test/support/plan-corpus.js), together with every rule a plan
// without them keeps. A failure names the seed; `scenario(seed, options)` rebuilds the input. Runs in
// UTC here and, through the -zone and -halfhour files, where the clocks change and half an hour off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule, taskOrder } from '../../src/plan.js';
import { scenario, ids, RULES, SHAPE_RULES, placements, applyOption, judgeOptions, checkExtraHours, extraCouldHelp, harmsNone, replanOf, streaksOf, isSmall, neighbours, minutesBefore, wakeDay, countsFrom, horizonOf, localMoment, dateName, fingerprint, checkFingerprints, answerSuite, judgeResets, RESET_RULES } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const FIELDS = { hard: 0.5, earliest: 0.15, done: 0.15, beyond: 0.03 };
/** 250 ordinary seeds and 50 dense ones, each with a day's shape and rules; 90 more with obligations that need the ladder. */
const INPUTS = [
  ...range(1, 250).map((seed) => scenario(seed, { with: FIELDS, day: {}, rules: true })),
  ...range(1001, 1050).map((seed) => scenario(seed, { tasks: 60, events: 40, horizonDays: 10, with: FIELDS, day: {}, rules: true })),
  ...range(2001, 2090).map((seed) => scenario(seed, { with: FIELDS, day: {}, rules: true })),
];
const ALL_RULES = { ...RULES, ...SHAPE_RULES };

const plan = (input, prefix = 'b') => planSchedule({ ...input, makeId: ids(prefix) });
const plans = new Map(INPUTS.map((input) => [input, plan(input)]));
/**
 * The same inputs with grouping and the ladder off: where the pass order is the order of placement.
 * Not the ladder's seeds: their obligations, built to collide, move blocks from one round of
 * settling to the next, and a block kept from an earlier round is not where the pass order puts it.
 */
const UNGROUPED = INPUTS.filter((input) => input.seed < 2000).map((input) => ({ ...input, shape: { ...input.shape, group: false, ladder: false } }));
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
/** The variations of each input, by the input. */
const VARIED = new Map();
const VARIATIONS = INPUTS.flatMap((input) => {
  const a = plans.get(input);
  const out = [];
  VARIED.set(input, out);
  const add = (name, varied) => out.push([name, varied, plan(varied, 'v')]);
  add('again', replanOf(input, a));
  // The ladder's seeds are only planned again as they are: their other variations move now past
  // obligations already late, and a block settling has just placed can then fall in the freeze
  // window next to one that is released and moved.
  if (input.seed > 2000) return out;
  add('new task', replanOf(input, a, { tasks: [...input.tasks, newcomer(input)] }));
  add('twenty minutes later', replanOf(input, a, { now: input.now + 20 * MIN }));
  const pinned = a.blocks.map((b, i) => (i % 7 === 0 ? { ...b, locked: 1 } : b));
  add('pinned', { ...replanOf(input, a), previous: pinned });
  // The task of a later session deleted: its stored blocks and break are gone with it.
  const laterSession = streaksOf(input, a).find((s) => s.start > input.now && s.end - s.start >= input.shape.focus.min * MIN);
  if (laterSession) {
    const gone = laterSession.blocks.at(-1).task_id;
    add('a task deleted', replanOf(input, a, { tasks: input.tasks.filter((t) => t.id !== gone), previous: a.blocks.filter((b) => b.task_id !== gone) }));
  }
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

test('without options the plan is the same and no option is listed', () => {
  const blank = (result) => ({ ...result, issues: result.issues.map((i) => ({ ...i, options: [] })) });
  for (const input of INPUTS) {
    const without = planSchedule({ ...input, makeId: ids('b'), options: false });
    assert.ok(without.issues.every((i) => i.options.length === 0), `seed ${input.seed}: an option is listed`);
    assert.equal(fingerprint(without), fingerprint(blank(plans.get(input))), `seed ${input.seed}`);
  }
  for (const [name, input, result] of variation('twenty minutes later')) {
    assert.equal(fingerprint(planSchedule({ ...input, makeId: ids('v'), options: false })), fingerprint(blank(result)), `seed ${input.seed} ${name}`);
  }
});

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

test('a deleted task leaves no break behind', () => {
  const deleted = variation('a task deleted');
  for (const [, input, result] of deleted) {
    const known = new Set(input.tasks.map((t) => t.id));
    const left = result.shape.filter((r) => r.kind === 'recovery' && r.start_ts > input.now && !known.has(r.task_id));
    assert.deepEqual(left, [], `seed ${input.seed}: the break of a deleted task's session is still there`);
  }
  assert.ok(deleted.length > 100, `${deleted.length} plans with a task deleted`);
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

/** Whether `t` misses a deadline of either kind within the horizon in `result`. */
const lateIn = (input, t, result) => t.deadline_ts != null && t.deadline_ts <= horizonOf(input)
  && minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, input.now)) < Math.max(0, t.duration_minutes - (t.done_minutes ?? 0));

/**
 * The rules of an option taken (the three tests below), judged in one pass over the plans of the
 * corpus and the replans twenty minutes later (the other variations add time, not cases): each plan
 * after an option is made once, read by all, and let go before the next plan's.
 */
const OPTION_RULES = {
  removes({ input, issue, option, after, count }) {
    const left = option.action === 'unlock'
      ? after.issues.filter((i) => i.block_id === option.block_id)
      : after.issues.filter((i) => i.task_id === issue.task_id && i.kind !== 'locked_conflict');
    assert.deepEqual(left, [], `seed ${input.seed}: ${issue.kind} of ${issue.task_id}, ${JSON.stringify(option)}`);
    count('taken');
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
    // As without rules: no other task becomes late or is planned less. The replan after an option
    // may let go of a kept position that costs a hard deadline (keptCostsNothing); the option was
    // tried on that replan too, so it still costs nobody. Unpinning is exempt, as without rules.
    if (option.action === 'unlock') return;
    for (const t of input.tasks.filter((x) => x.id !== issue.task_id)) {
      const what = `seed ${input.seed}: ${issue.kind} of ${issue.task_id}, ${JSON.stringify(option)}`;
      assert.ok(lateIn(input, t, result) || !lateIn(input, t, after), `${what} makes ${t.id} late`);
      assert.ok(after.health[t.id].unscheduledMinutes <= result.health[t.id].unscheduledMinutes, `${what} plans less of ${t.id}`);
    }
    count('not worse');
  },
};
let optionsJudged;
const judged = () => (optionsJudged ??= judgeOptions([
  ...INPUTS.map((input) => [input, plans.get(input), null]),
  ...variation('twenty minutes later').map(([name, input, result]) => [input, result, name]),
], plan, OPTION_RULES));
const noFailures = (rule) => {
  const { failures } = judged();
  assert.equal(failures[rule].length, 0, `${failures[rule].length} options break it; the first: ${failures[rule][0]}`);
};

test('every option offered, once taken, removes the issue', () => {
  noFailures('removes');
  assert.ok(judged().counts('taken') > 150, `${judged().counts('taken')} options taken`);
});

test('with rules, extra hours offered never touch the night, an event or a pinned block, never exceed three hours, end by the deadline, and once taken clear the issue and harm no other task', () => {
  noFailures('extra');
  assert.ok(judged().counts('offering') >= 20, `${judged().counts('offering')} plans offering to work longer on one day`);
});

test('with rules, an option once taken leaves every other task no worse', () => {
  noFailures('worse');
  assert.ok(judged().counts('not worse') > 150, `${judged().counts('not worse')} options taken`);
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
  // Both with the ladder off: a rung taken in one and not the other would be what differs.
  for (const [i, input] of INPUTS.filter((x) => x.seed < 2000).entries()) {
    const grouped = onTime(input, plan({ ...input, shape: { ...input.shape, ladder: false } }));
    for (const [id, ok] of onTime(input, ungrouped.get(UNGROUPED[i]))) {
      if (ok) assert.ok(grouped.get(id), `seed ${input.seed}: ${id} is on time without grouping and late with it`);
    }
  }
});

// ---------- the relaxation ladder (Task 11) ----------

/** Minutes each hard task inside the horizon is short of its deadline. */
const hardShort = (input, result) => new Map(input.tasks.filter((t) => t.deadline_kind === 'hard' && t.deadline_ts != null && t.deadline_ts <= input.now + input.settings.horizonDays * 24 * 60 * MIN)
  .map((t) => [t.id, Math.max(0, t.duration_minutes - (t.done_minutes ?? 0) - minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts))]));
const sum = (map) => [...map.values()].reduce((a, b) => a + b, 0);
const rungs = (result) => result.relaxed.filter((x) => x.rule === 'recovery' || x.rule === 'transitions');
/** The plans that took a rung, each with the plan of the same input without the ladder. */
const LADDERED = INPUTS.filter((input) => rungs(plans.get(input)).length)
  .map((input) => [input, plans.get(input), plan({ ...input, shape: { ...input.shape, ladder: false } }, 'n')]);

test('breaks are not shortened for nothing', () => {
  // A plan that says it relaxed a break or a transition leaves less hard work short than the plan
  // without the ladder; one that does not, holds every break (a long streak is followed by a break).
  for (const [input, withLadder, without] of LADDERED) {
    assert.ok(sum(hardShort(input, withLadder)) < sum(hardShort(input, without)), `seed ${input.seed}: relaxed ${JSON.stringify(rungs(withLadder))} for nothing`);
  }
});

test('a relaxation never makes another obligation worse', () => {
  for (const [input, withLadder, without] of LADDERED) {
    const before = hardShort(input, without);
    for (const [id, short] of hardShort(input, withLadder)) {
      assert.ok(!short || before.get(id), `seed ${input.seed}: ${id} is on time without the ladder and late with it`);
    }
  }
});

test('no rung of the ladder touches sleep, travel or availability', () => {
  // Every rule of a plan without rules (windows, events, busy time, travel) and the maximum focus
  // length, on the plans that took a rung.
  const rules = [...Object.values(RULES), SHAPE_RULES['no streak is longer than the maximum focus length']];
  for (const [input, result] of LADDERED) for (const rule of rules) rule(input, result);
});

test('an option is tried as the replan after it runs, ladder and all', () => {
  // A late obligation planned in full, among the issues with options, in a plan that took a rung:
  // when moving its deadline to its last block's end makes the replan (ladder and all) meet it
  // and costs no other task, that option is offered. Tried without the ladder it would be missed.
  let checked = 0;
  for (const [input, result] of LADDERED) {
    for (const issue of result.issues.slice(0, 3)) {
      if (issue.kind !== 'hard_deadline_miss' || result.health[issue.task_id].unscheduledMinutes) continue;
      const to = Math.max(...result.blocks.filter((b) => b.task_id === issue.task_id).map((b) => b.end_ts));
      const option = { action: 'extend_deadline', to };
      const after = plan({ ...applyOption(input, result, issue, option), options: false }, 'o');
      const beforeLate = onTime(input, result);
      const harmless = input.tasks.every((t) => t.id === issue.task_id
        || ((!beforeLate.has(t.id) || !beforeLate.get(t.id) || onTime(input, after).get(t.id)) && after.health[t.id].unscheduledMinutes <= result.health[t.id].unscheduledMinutes));
      if (after.issues.some((i) => i.task_id === issue.task_id) || !harmless) continue;
      checked += 1;
      assert.ok(issue.options.some((o) => o.action === 'extend_deadline' && o.to === to), `seed ${input.seed}: ${issue.task_id} is not offered ${JSON.stringify(option)}`);
    }
  }
  assert.ok(checked > 10, `${checked} options checked`);
});

test('the corpus reaches every rung of the ladder', () => {
  const all = [...plans.values()];
  const said = (r) => new Set(rungs(r).map((x) => x.rule));
  const first = all.filter((r) => said(r).has('recovery') && !said(r).has('transitions')).length;
  const both = all.filter((r) => said(r).has('recovery') && said(r).has('transitions')).length;
  const none = all.filter((r) => r.issues.some((i) => i.because.some((b) => b.type === 'breaks'))).length;
  assert.ok(first > 40, `${first} plans with shorter breaks only`);
  assert.ok(both > 20, `${both} plans with shorter breaks and no transitions`);
  assert.ok(none > 20, `${none} plans where no rung was enough and the breaks are said`);
});

test('a small task is never the reason a session starts later', () => {
  // Small tasks of no project (grouping may pull one of a project into its session) are removed and
  // the plan made again from nothing. Settling keeps positions from round to round, so a block may
  // start elsewhere; but no other task has less time planned or misses a deadline it met without them.
  // The ladder off (and not its seeds): a rung's positions, kept by the next round, would be what differs.
  let removed = 0;
  for (const input of UNGROUPED.map((i) => ({ ...i, shape: { ...i.shape, group: undefined } }))) {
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
  const pulled = INPUTS.filter((input) => input.seed < 2000).filter((input, i) => JSON.stringify(placements(plans.get(input))) !== JSON.stringify(placements(ungrouped.get(UNGROUPED[i])))).length;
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
    // Work blocks before the first block that could differ (a personal one, or work in discretionary
    // time) are the same, from further back than a session and its break: a block placed before a
    // personal one leaves it its gap or joins its session.
    const firstPersonal = (r) => Math.min(...r.blocks.filter(personal).map((b) => b.start_ts));
    const until = Math.min(firstPersonal(low), firstPersonal(full)) - (input.shape.focus.max + input.shape.recovery.minutes) * MIN;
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

test('a kept position never costs a hard deadline still ahead that a plan from scratch would meet', () => {
  // Each seed's plan, then a moment later a hard task due tomorrow evening is added and the plan made
  // again keeping its positions. Where nothing of it starts in the next two hours (frozen), a plan
  // from scratch at that moment never does better on hard deadlines still ahead without doing worse:
  // less short for one task and no more for any. (Where it would trade one deadline for another,
  // the kept positions decide: options offered on the plan stay true.)
  const shortOf = (input, result) => new Map(input.tasks.filter((t) => t.deadline_kind === 'hard' && t.deadline_ts > input.now && t.deadline_ts <= horizonOf(input))
    .map((t) => [t.id, Math.max(0, t.duration_minutes - (t.done_minutes ?? 0) - minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, input.now)))]));
  let compared = 0;
  let short = 0;
  for (const input of INPUTS.filter((i) => i.seed < 1000)) {
    const first = plans.get(input);
    const now = input.now + 17 * MIN;
    const urgent = { id: 'urgent', title: 'urgent', priority: 'medium', status: 'todo', category: 'work', duration_minutes: 150, min_chunk_minutes: 30, deadline_ts: now + 30 * 60 * MIN, deadline_kind: 'hard', created_at: 9 };
    const next = replanOf(input, first, { now, tasks: [...input.tasks, urgent] });
    if (next.previous.some((b) => !b.locked && b.end_ts > now && b.start_ts > now && b.start_ts < now + 120 * MIN)) continue;
    const kept = shortOf(next, plan({ ...next, options: false }, 'k'));
    const fresh = shortOf(next, plan({ ...next, fresh: true, options: false }, 'f'));
    compared += 1;
    if ([...kept.values()].some((m) => m > 0)) short += 1;
    const dominates = [...fresh].every(([id, m]) => m <= kept.get(id)) && [...fresh].some(([id, m]) => m < kept.get(id));
    assert.ok(!dominates, `seed ${input.seed}: short kept ${JSON.stringify([...kept].filter(([, m]) => m))}, from scratch ${JSON.stringify([...fresh].filter(([, m]) => m))}`);
  }
  assert.ok(compared > 50 && short > 10, `${compared} plans compared, ${short} short of a hard deadline`);
});

test('the target never makes a deadline late', () => {
  // Or the task is listed as planned without the target; or the target held back the tasks before
  // it (the plan is greedy) and the task alone, planned without the target around them, would be
  // late too: then nothing was relaxed for it, and it is not listed.
  let alone = 0;
  for (const input of TARGETED) {
    const full = onTime(input, atShare(input, 100));
    for (const result of [atShare(input, 30), plans.get(input)]) {
      const given = onTime(input, result);
      const relaxed = result.relaxed.find((x) => x.rule === 'utilisation')?.task_ids ?? [];
      for (const [id, ok] of full) {
        if (!ok || given.get(id) || relaxed.includes(id)) continue;
        const around = result.blocks.filter((b) => b.task_id !== id).map((b) => ({ ...b, locked: 1 }));
        const without = plan({ ...input, previous: around, days: input.days.map((d) => ({ ...d, percent: 100 })) }, 'l');
        assert.equal(onTime(input, without).get(id), false, `seed ${input.seed}: ${id} is late, would not be without the target, and is not listed`);
        alone += 1;
      }
    }
  }
  assert.ok(alone < 20, `${alone} tasks late behind the tasks the target held back`);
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

// ---------- Start my day (Task 13) ----------

/**
 * The ordinary seeds whose now is late on its day (hours after work started, after every window,
 * 00:30 of the day before, 04:01 of a new one): the plan made at the day's first window, then the
 * day started at now. One pair in two pins a block of the day before the start and one after it.
 */
const WAKE_KINDS = ['hours after work started', 'after every window', '00:30', '04:01'];
/** The local dates of 2030 whose day (04:00 to 04:00) is not 24 hours long here; a zone without changes, two ordinary dates. */
const CHANGES_HERE = range(0, 364).map((i) => [2030, 0, 1 + i]).filter(([y, m, d]) => localMoment(y, m, d + 1, 240) - localMoment(y, m, d, 240) !== 24 * 60 * MIN);
const CLOCK_CHANGES = CHANGES_HERE.length ? CHANGES_HERE : [[2030, 2, 10], [2030, 10, 3]];
/** One in four of the ordinary wakes with a hard task due an hour before the day ends. */
const dueTonight = (input) => {
  const day = wakeDay(input);
  return { ...input, seed: input.seed, tasks: [...input.tasks, { id: 'due-tonight', title: 'due-tonight', priority: 'high', status: 'todo', category: 'personal', duration_minutes: 120, min_chunk_minutes: 30, deadline_ts: day.to - 60 * MIN, deadline_kind: 'hard', created_at: 5 }] };
};
const WAKE_INPUTS = [
  ...INPUTS.filter((input) => input.seed < 1000 && WAKE_KINDS.includes(input.nowKind)),
  // The days the clocks change, and the days before them: now on each, by every kind of wake.
  ...CLOCK_CHANGES.flatMap(([y, m, d]) => [d - 1, d].flatMap((day) => range(3001, 3040).map((seed) => scenario(seed, { with: FIELDS, day: {}, rules: true, date: [y, m, day] }))))
    .filter((input) => WAKE_KINDS.includes(input.nowKind)),
  ...INPUTS.filter((input) => input.seed < 1000 && input.seed % 4 === 0 && WAKE_KINDS.includes(input.nowKind)).map(dueTonight),
];
const WAKES = WAKE_INPUTS.map((input) => {
  const day = wakeDay(input);
  const before = plan({ ...input, now: day.start }, 'w');
  const inDay = before.blocks.filter((b) => b.start_ts >= day.from && b.start_ts < day.to);
  const pins = input.seed % 2 ? [] : [inDay.find((b) => b.start_ts < input.now), inDay.findLast((b) => b.start_ts >= input.now)].filter(Boolean).map((b) => b.id);
  const stored = { ...before, blocks: before.blocks.map((b) => (pins.includes(b.id) ? { ...b, locked: 1 } : b)) };
  const started = replanOf(input, stored, { rebuildDay: { from: day.from, to: day.to } });
  return { input, day, before, pins, started, after: plan(started, 'a') };
});
const wakeSeed = (w) => `seed ${w.input.seed} (${w.input.nowKind}${w.input.tasks.some((t) => t.id === 'due-tonight') ? ', due tonight' : ''}, ${new Date(w.input.now).toDateString()})`;

test('the wakes include a day the clocks change, an overridden day and a hard task due as the day ends', () => {
  const length = (w) => w.day.to - w.day.from;
  assert.ok(!CHANGES_HERE.length || WAKES.filter((w) => length(w) !== 24 * 60 * MIN).length >= 10, 'started on a day that is not 24 hours long');
  assert.ok(WAKES.filter((w) => w.input.model?.overrides?.[dateName(new Date(w.day.from))]).length >= 10, 'started on an overridden day');
  assert.ok(WAKES.filter((w) => w.after.blocks.some((b) => b.task_id === 'due-tonight' && b.end_ts <= w.day.to)).length >= 10, 'a hard task due tonight planned today');
});

test('after a late start, every rule holds and nothing starts before now except pins', () => {
  for (const w of WAKES) {
    // The rules read what the planner reads: what began before now in the day started did not
    // happen (pins aside), and its rows go with it; what starts later is kept as in any replan.
    const real = (list = []) => list.filter((x) => x.locked || x.start_ts < w.day.from || x.start_ts >= w.day.to || x.start_ts > w.input.now);
    const read = { ...w.started, previous: real(w.started.previous), previousShape: real(w.started.previousShape), past: real(w.started.past) };
    for (const rule of Object.values(ALL_RULES)) rule(read, w.after, { previous: read.previous });
    const early = w.after.blocks.filter((b) => b.start_ts < w.input.now && !w.pins.includes(b.id) && !b.locked);
    assert.deepEqual(early, [], `${wakeSeed(w)}: a block before the start`);
  }
});

test('a late start moves no fixed thing', () => {
  for (const w of WAKES) {
    for (const id of w.pins) {
      const pin = w.before.blocks.find((b) => b.id === id);
      if (pin.end_ts <= w.input.now) continue; // ended: no longer stored
      assert.ok(w.after.blocks.some((b) => b.id === id && b.start_ts === pin.start_ts && b.end_ts === pin.end_ts), `${wakeSeed(w)}: pin ${id} moved`);
    }
  }
});

/** [hard minutes short, deadlines missed] inside the horizon, as the planner weighs a plan: lower is better, in that order. */
function deadlineScore(input, result) {
  const late = input.tasks.filter((t) => t.deadline_ts != null && t.deadline_ts <= horizonOf(input)).map((t) => {
    const left = Math.max(0, t.duration_minutes - (t.done_minutes ?? 0));
    return { t, short: left - minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, input.now)) };
  }).filter((x) => x.short > 0);
  return [late.filter((x) => x.t.deadline_kind === 'hard').reduce((sum, x) => sum + x.short, 0), late.length];
}
const scoresBetter = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);

test('later days are left alone: a block moves only where an ordinary replan moves it, or a deadline needs it', () => {
  // Per start. Blocks of later days are compared by task and time (the planner hands a task's stored
  // ids to its blocks in order). One an ordinary replan at the same moment keeps and the start does
  // not is allowed only for a deadline: the start meets deadlines strictly better than that replan
  // (the work of the morning slept through went somewhere a date needed; a rung of the ladder it
  // takes shortens gaps on every day), or than a start with those blocks held where they were.
  const keptBy = (w, r) => w.before.blocks.filter((b) => b.start_ts >= w.day.to && r.blocks.some((x) => x.task_id === b.task_id && x.start_ts === b.start_ts && x.end_ts === b.end_ts));
  let needed = 0;
  let checked = 0;
  for (const w of WAKES) {
    const replan = plan({ ...w.started, rebuildDay: undefined }, 'o');
    const ordinary = keptBy(w, replan);
    const kept = keptBy(w, w.after);
    const lost = ordinary.filter((b) => !kept.includes(b));
    checked += ordinary.length;
    if (!lost.length) continue;
    // Or it gave way to the work slept through, as any replan with that work to place would: its
    // place now holds a task with blocks dropped from today that comes first in the planner's order
    // (in progress, as soon as possible, date, priority, age), or both are past their dates already.
    const dropped = new Set(w.started.previous.filter((b) => !b.locked && b.start_ts >= w.day.from && b.start_ts <= w.input.now).map((b) => b.task_id));
    const taskOf = (id) => w.input.tasks.find((t) => t.id === id);
    const overdue = (b) => b.end_ts > (taskOf(b.task_id).deadline_ts ?? Infinity);
    const gaveWay = lost.every((b) => w.after.blocks.some((x) => dropped.has(x.task_id) && x.start_ts < b.end_ts && x.end_ts > b.start_ts
      && (taskOrder(taskOf(x.task_id), taskOf(b.task_id)) < 0 || (overdue(x) && overdue(b)))));
    const held = plan({ ...w.started, previous: w.started.previous.map((b) => (lost.some((x) => x.id === b.id) ? { ...b, locked: 1 } : b)) }, 'h');
    const score = deadlineScore(w.input, w.after);
    assert.ok(gaveWay || scoresBetter(score, deadlineScore(w.input, replan)) || scoresBetter(score, deadlineScore(w.input, held)),
      `${wakeSeed(w)}: ${lost.length} blocks of later days moved, and no deadline is met better for it`);
    needed += 1;
  }
  assert.ok(checked > 1000, `${checked} blocks of later days checked`);
  assert.ok(needed < WAKES.length / 20, `${needed} starts moved a block of a later day for a deadline`);
});

test('starting the day never plans less of today than an ordinary replan at the same moment', () => {
  // The minutes of blocks from now to the end of the day, pins aside: what was slept through is
  // planned again, never lost. A block the ordinary replan keeps although it began before now (the
  // owner was asleep) is not counted: that work did not happen, and the start plans it again.
  const ofToday = (w, r) => r.blocks.filter((b) => !b.locked && b.start_ts >= w.input.now && b.start_ts < w.day.to).reduce((sum, b) => sum + b.end_ts - b.start_ts, 0) / MIN;
  let more = 0;
  for (const w of WAKES) {
    const ordinary = plan({ ...w.started, rebuildDay: undefined }, 'o');
    assert.ok(ofToday(w, w.after) >= ofToday(w, ordinary), `${wakeSeed(w)}: ${ofToday(w, w.after)} minutes of today after the start, ${ofToday(w, ordinary)} by an ordinary replan`);
    if (ofToday(w, w.after) > ofToday(w, ordinary)) more += 1;
  }
  assert.ok(more > 5, `${more} starts plan more of today than an ordinary replan`);
});

test('what no longer fits is reported or moved to a later day', () => {
  const total = (r, id) => r.blocks.filter((b) => b.task_id === id).reduce((sum, b) => sum + b.end_ts - b.start_ts, 0);
  for (const w of WAKES) {
    for (const t of w.input.tasks) {
      if (total(w.after, t.id) >= total(w.before, t.id) - Math.max(0, w.input.now - w.day.start)) continue;
      const issue = w.after.issues.find((i) => i.task_id === t.id);
      assert.ok(issue, `${wakeSeed(w)}: ${t.id} lost time and is not reported`);
      if (t.deadline_kind === 'hard') assert.ok(issue.because.length > 0, `${wakeSeed(w)}: ${t.id} short with no reason`);
    }
  }
});

test('starting the day twice is starting it once', () => {
  for (const w of WAKES) {
    assert.deepEqual(placements(plan(replanOf(w.started, w.after), 'c')), placements(w.after), `${wakeSeed(w)}: started again`);
    assert.deepEqual(placements(plan(replanOf(w.started, w.after, { rebuildDay: undefined }), 'c')), placements(w.after), `${wakeSeed(w)}: planned again`);
  }
});

test('the corpus reaches every shape of a late start', () => {
  const placedToday = (w) => w.after.blocks.some((b) => b.start_ts >= w.input.now && b.start_ts < w.day.to);
  const late = WAKES.filter((w) => w.input.nowKind === 'hours after work started' && w.day.start < w.input.now && placedToday(w)).length;
  const short = WAKES.filter((w) => w.after.issues.some((i) => i.kind === 'hard_deadline_miss' && !w.before.issues.some((j) => j.task_id === i.task_id))).length;
  const night = WAKES.filter((w) => w.input.nowKind === '00:30' && w.day.to > w.input.now && w.day.from < w.input.now - 4 * 60 * MIN).length;
  const pinned = WAKES.filter((w) => w.pins.length === 2).length;
  assert.ok(late > 20, `${late} late starts with work still placed today`);
  assert.ok(short > 5, `${short} with a hard task that became short`);
  assert.ok(night > 20, `${night} after midnight, still the day before`);
  assert.ok(pinned > 10, `${pinned} with a pin before and after the start`);
});

test('every plan is the plan it was before this phase', () => {
  // Fingerprints recorded from the planner before Phase 5 (UPDATE_FINGERPRINTS=1 records them):
  // every seed's plan, the same without grouping and the ladder, each variation, and every start of a day.
  const groups = new Map(INPUTS.map((input, i) => [`${i} seed ${input.seed}`, [
    plans.get(input), ...UNGROUPED.filter((u) => u.seed === input.seed && u.tasks === input.tasks).map((u) => ungrouped.get(u)), ...VARIED.get(input).map(([, , r]) => r),
  ]]));
  WAKES.forEach((w, i) => groups.set(`wake ${i} seed ${w.input.seed}`, [w.before, w.after]));
  const compared = checkFingerprints('plan-properties-shape', groups);
  assert.ok(process.env.UPDATE_FINGERPRINTS === '1' || compared === 0 || compared > 2000, `${compared} plans compared`);
});

// ---------- Reset My Day (P6 Task 1): the rest of today planned again from now ----------

/** Every scenario, and one in four with a hard task due tonight, with rules. */
const RESET_INPUTS = [
  ...INPUTS,
  ...INPUTS.filter((input) => input.seed < 1000 && input.seed % 4 === 1).map(dueTonight),
];
const RESET_READ = ALL_RULES;
const MOVED = 40;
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

// ---------- answers read from the plan (P5): every scenario with rules, and the shapes answers must meet ----------

answerSuite({
  inputs: INPUTS,
  plans,
  plan,
  shaped: range(1, 120).map((seed) => scenario(seed, { with: FIELDS, day: {}, rules: true })),
  rules: true,
});

test('with rules, working longer on one day is offered in most of the cases where it could help', () => {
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
