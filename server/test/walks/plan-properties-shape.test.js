// Unit: the rules of a day's shape (sessions and breaks), checked over seeded scenarios with day
// profiles, sleep, travel and rules (test/support/plan-corpus.js), together with every rule a plan
// without them keeps. A failure names the seed; `scenario(seed, options)` rebuilds the input. Runs in
// UTC here and, through the -zone and -halfhour files, where the clocks change and half an hour off.
//
// Every rule is judged case by case through a ledger (test/support/ledger.js) while the corpus is
// walked once; each test then reads what its rule found. A failure still names the rule, how many
// cases break it and the first of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule, taskOrder } from '../../src/plan.js';
import { scenario, ids, RULES, SHAPE_RULES, placements, applyOption, optionJudge, checkExtraHours, extraCouldHelp, harmsNone, replanOf, streaksOf, isSmall, neighbours, minutesBefore, wakeDay, countsFrom, horizonOf, localMoment, dateName, fingerprint, hashOfFingerprints, checkFingerprintHashes, checkRuleCounts, answerSuite, ANSWER_TALLIES, resetJudge, RESET_RULES, sessionJudge, SESSION_RULES, SESSION_RESET_RULE, SESSION_TALLIES } from '../support/plan-corpus.js';
import { ledger, NOT_JUDGED } from '../support/ledger.js';

const MIN = 60 * 1000;
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const L = ledger();
const FIELDS = { hard: 0.5, earliest: 0.15, done: 0.15, beyond: 0.03 };
/** 250 ordinary seeds and 50 dense ones, each with a day's shape and rules; 90 more with obligations that need the ladder. */
const INPUTS = [
  ...range(1, 250).map((seed) => scenario(seed, { with: FIELDS, day: {}, rules: true })),
  ...range(1001, 1050).map((seed) => scenario(seed, { tasks: 60, events: 40, horizonDays: 10, with: FIELDS, day: {}, rules: true })),
  ...range(2001, 2090).map((seed) => scenario(seed, { with: FIELDS, day: {}, rules: true })),
];
const ALL_RULES = { ...RULES, ...SHAPE_RULES };
/** A case's name: its place in INPUTS and its seed (as the fingerprint keys), and what was varied. */
const labelOf = (i, input, name) => `${i} seed ${input.seed}${name ? ` ${name}` : ''}`;

const plan = (input, prefix = 'b') => planSchedule({ ...input, makeId: ids(prefix) });
const plans = new Map(INPUTS.map((input) => [input, plan(input)]));
L.checkpoint('after the plans');
/**
 * The same inputs with grouping and the ladder off: where the pass order is the order of placement.
 * Not the ladder's seeds: their obligations, built to collide, move blocks from one round of
 * settling to the next, and a block kept from an earlier round is not where the pass order puts it.
 */
const ungroupedOf = (input) => ({ ...input, shape: { ...input.shape, group: false, ladder: false } });

// ---------- the next replans (each seed: the plan from nothing, then variations of it) ----------

const newcomer = (input) => ({
  id: 'new', title: 'New', priority: 'asap', status: 'todo', category: 'work', duration_minutes: 90, min_chunk_minutes: 30,
  deadline_ts: Math.floor(input.now / MIN) * MIN + 180 * MIN, deadline_kind: 'hard', created_at: 0,
});
/**
 * The variations of a seed, made one at a time in a fixed order and handed to `visit` as
 * [name, input, result]; none is kept, so each is let go once visited.
 */
function variationsOf(input, visit) {
  const a = plans.get(input);
  const add = (name, varied) => visit([name, varied, plan(varied, 'v')]);
  add('again', replanOf(input, a));
  // The ladder's seeds are only planned again as they are: their other variations move now past
  // obligations already late, and a block settling has just placed can then fall in the freeze
  // window next to one that is released and moved.
  if (input.seed > 2000) return;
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
}

const key = (b) => `${b.id} ${b.task_id} ${b.start_ts}-${b.end_ts}`;

/** Whether `t` misses a deadline of either kind within the horizon in `result`. */
const lateIn = (input, t, result) => t.deadline_ts != null && t.deadline_ts <= horizonOf(input)
  && minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, input.now)) < Math.max(0, t.duration_minutes - (t.done_minutes ?? 0));

/**
 * The rules of an option taken (the three tests below), keyed by the test that reads them, judged
 * case by case over the plans of the corpus and the replans twenty minutes later (the other
 * variations add time, not cases): each plan after an option is made once, read by all, and let go.
 */
const OPTION_RULES = {
  'every option offered, once taken, removes the issue'({ input, issue, option, after, count }) {
    const left = option.action === 'unlock'
      ? after.issues.filter((i) => i.block_id === option.block_id)
      : after.issues.filter((i) => i.task_id === issue.task_id && i.kind !== 'locked_conflict');
    assert.deepEqual(left, [], `seed ${input.seed}: ${issue.kind} of ${issue.task_id}, ${JSON.stringify(option)}`);
    count('taken');
  },
  'with rules, extra hours offered never touch the night, an event or a pinned block, never exceed three hours, end by the deadline, and once taken clear the issue and harm no other task'({ input, result, issue, option, after, back, count, caseLabel }) {
    if (option.action !== 'add_window') return NOT_JUDGED;
    count('offering', caseLabel);
    checkExtraHours(input, result, issue, option);
    // Taken, it clears the issue and leaves every other task no worse.
    // As the server takes it (scheduler.js changeDays, nothing released): the plan the option was tried with.
    assert.deepEqual(after.issues.filter((i) => i.task_id === issue.task_id && i.kind !== 'locked_conflict'), [], `seed ${input.seed}: ${JSON.stringify(option)} leaves ${issue.task_id} short`);
    assert.ok(harmsNone(input, result, after, issue.task_id), `seed ${input.seed}: ${JSON.stringify(option)} harms another task`);
    // Taken away again (the server plans from the plan remembered when it was added): the plan before.
    const where = (r) => r.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]);
    assert.deepEqual(where(back()), where(result), `seed ${input.seed}: ${JSON.stringify(option)} taken away does not give back the plan before`);
  },
  'with rules, an option once taken leaves every other task no worse'({ input, result, issue, option, after, count }) {
    // As without rules: no other task becomes late or is planned less. The replan after an option
    // may let go of a kept position that costs a hard deadline (keptCostsNothing); the option was
    // tried on that replan too, so it still costs nobody. Unpinning is exempt, as without rules.
    if (option.action === 'unlock') return NOT_JUDGED;
    for (const t of input.tasks.filter((x) => x.id !== issue.task_id)) {
      const what = `seed ${input.seed}: ${issue.kind} of ${issue.task_id}, ${JSON.stringify(option)}`;
      assert.ok(lateIn(input, t, result) || !lateIn(input, t, after), `${what} makes ${t.id} late`);
      assert.ok(after.health[t.id].unscheduledMinutes <= result.health[t.id].unscheduledMinutes, `${what} plans less of ${t.id}`);
    }
    count('not worse');
  },
};

/** Whether each task with a deadline gets its minutes before it. */
const onTime = (input, result) => new Map(input.tasks.filter((t) => t.deadline_ts != null).map((t) => [t.id,
  minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts) >= t.duration_minutes - (t.done_minutes ?? 0)]));

// ---------- the relaxation ladder (Task 11) ----------

/** Minutes each hard task inside the horizon is short of its deadline. */
const hardShort = (input, result) => new Map(input.tasks.filter((t) => t.deadline_kind === 'hard' && t.deadline_ts != null && t.deadline_ts <= input.now + input.settings.horizonDays * 24 * 60 * MIN)
  .map((t) => [t.id, Math.max(0, t.duration_minutes - (t.done_minutes ?? 0) - minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts))]));
const sum = (map) => [...map.values()].reduce((a, b) => a + b, 0);
const rungs = (result) => result.relaxed.filter((x) => x.rule === 'recovery' || x.rule === 'transitions');

// ---------- the utilisation target ----------

const atShare = (input, percent) => plan({ ...input, days: input.days.map((d) => ({ ...d, percent })) }, 'u');

const options = optionJudge(plan, OPTION_RULES, L);
const sessions = sessionJudge(plan, L);
/** Session cases judged at least (one per second seed, where a shape applies). */
const SESSION_FLOOR = 150;
const resets = resetJudge(plan, ALL_RULES, L);

/** Every rule judged on one seed's plan: `i` its place in INPUTS. */
function judgeInput(i, input, first) {
  const label = labelOf(i, input);
  for (const [name, rule] of Object.entries(ALL_RULES)) L.check(name, label, () => rule(input, first));
  const twin = input.seed < 2000 ? ungroupedOf(input) : null;
  const twinPlan = twin && plan(twin);
  if (twin) for (const [name, rule] of Object.entries(ALL_RULES)) L.check(name, `${label} ungrouped`, () => rule(twin, twinPlan));
  L.check('the same input gives the same plan, in any order', label, () => {
    assert.deepEqual(plan(input, 'x'), plan(input, 'x'), `seed ${input.seed}`);
    const reversed = plan({ ...input, tasks: [...input.tasks].reverse() });
    assert.deepEqual(placements(reversed), placements(first), `seed ${input.seed}, reversed`);
    assert.deepEqual(reversed.shape, first.shape, `seed ${input.seed}, reversed`);
  });
  L.check('work the rules displace is reported, never dropped', label, () => {
    const { shape: _, ...plain } = input;
    const without = plan(plain, 'p');
    for (const t of input.tasks) {
      if (without.health[t.id].unscheduledMinutes > 0 || first.health[t.id].unscheduledMinutes === 0) continue;
      L.tally('tasks displaced');
      assert.ok(first.issues.some((x) => x.task_id === t.id), `seed ${input.seed}: ${t.id} lost time to the rules and is not reported`);
    }
  });
  const blank = (result) => ({ ...result, issues: result.issues.map((x) => ({ ...x, options: [] })) });
  L.check('without options the plan is the same and no option is listed', label, () => {
    const without = planSchedule({ ...input, makeId: ids('b'), options: false });
    assert.ok(without.issues.every((x) => x.options.length === 0), `seed ${input.seed}: an option is listed`);
    assert.equal(fingerprint(without), fingerprint(blank(first)), `seed ${input.seed}`);
  });
  options.add(input, first, null, label);
  // The corpus reaches every shape of a session.
  if (first.shape.filter((x) => x.kind === 'recovery').length >= 2) L.tally('plans with two breaks or more');
  if (streaksOf(input, first).some((s) => s.end - s.start > input.shape.focus.preferred * MIN)) L.tally('plans stretch a session to finish a task');

  if (twin) {
    L.check('grouping never makes a deadline late', label, () => {
      // Both with the ladder off: a rung taken in one and not the other would be what differs.
      const grouped = onTime(input, plan({ ...input, shape: { ...input.shape, ladder: false } }));
      for (const [id, ok] of onTime(input, twinPlan)) {
        if (ok) assert.ok(grouped.get(id), `seed ${input.seed}: ${id} is on time without grouping and late with it`);
      }
    });
  }
  judgeLadder(label, input, first);
  if (twin) {
    L.check('a small task is never the reason a session starts later', label, () => {
      // Small tasks of no project (grouping may pull one of a project into its session) are removed and
      // the plan made again from nothing. Settling keeps positions from round to round, so a block may
      // start elsewhere; but no other task has less time planned or misses a deadline it met without them.
      // The ladder off (and not its seeds): a rung's positions, kept by the next round, would be what differs.
      const alone = { ...twin, shape: { ...twin.shape, group: undefined } };
      const small = new Set(alone.tasks.filter((t) => isSmall(alone, t) && !t.project_id).map((t) => t.id));
      if (!small.size) return NOT_JUDGED;
      L.tally('small tasks removed', small.size);
      const fresh = { ...alone, previous: [], previousShape: [], past: [] };
      const all = plan(fresh, 's');
      const without = plan({ ...fresh, tasks: alone.tasks.filter((t) => !small.has(t.id)) }, 's');
      const late = onTime(alone, all);
      for (const [id, ok] of onTime(alone, without)) assert.ok(!ok || late.get(id), `seed ${input.seed}: ${id} is late because of the small tasks`);
      for (const t of alone.tasks.filter((x) => !small.has(x.id))) {
        assert.ok(all.health[t.id].unscheduledMinutes <= without.health[t.id].unscheduledMinutes, `seed ${input.seed}: ${t.id} has less time planned because of the small tasks`);
      }
    });
  }
  // The corpus reaches every shape of a transition, a group and a small task.
  if (first.shape.some((x) => x.kind === 'transition')) L.tally('plans with a transition row');
  if (neighbours(input, first).some((n) => n.long && n.need > 0 && n.b.start_ts - n.a.end_ts === Math.ceil(Math.max(n.need, input.shape.recovery.minutes * MIN) / (15 * MIN)) * 15 * MIN)) L.tally('plans where a break and a transition share a gap');
  if (neighbours(input, first).some((n) => n.long && n.tb?.travel_before_minutes && n.b.start_ts - n.tb.travel_before_minutes * MIN < n.a.end_ts + input.shape.recovery.minutes * MIN)) L.tally('plans with a way there inside a break\'s time');
  if (twin && JSON.stringify(placements(first)) !== JSON.stringify(placements(twinPlan))) L.tally('plans changed by grouping');
  {
    // In the plain pass order the small task comes first; it is placed after the larger one.
    const plain = new Map([...input.tasks].sort(taskOrder).map((t, k) => [t.id, k]));
    const firstAt = (id) => Math.min(...first.blocks.filter((b) => b.task_id === id).map((b) => b.start_ts));
    const placed = (t) => first.blocks.some((b) => b.task_id === t.id);
    const small = input.tasks.filter((t) => isSmall(input, t) && placed(t));
    if (small.some((s) => input.tasks.some((t) => !isSmall(input, t) && placed(t) && plain.get(t.id) > plain.get(s.id) && firstAt(s.id) > firstAt(t.id)))) L.tally('plans with a small task after a larger one');
  }
  judgeTarget(i, label, input, first);
  if (input.seed < 1000) {
    L.check('a kept position never costs a hard deadline still ahead that a plan from scratch would meet', label, () => {
      // Each seed's plan, then a moment later a hard task due tomorrow evening is added and the plan made
      // again keeping its positions. Where nothing of it starts in the next two hours (frozen), a plan
      // from scratch at that moment never does better on hard deadlines still ahead without doing worse:
      // less short for one task and no more for any. (Where it would trade one deadline for another,
      // the kept positions decide: options offered on the plan stay true.)
      const shortOf = (x, result) => new Map(x.tasks.filter((t) => t.deadline_kind === 'hard' && t.deadline_ts > x.now && t.deadline_ts <= horizonOf(x))
        .map((t) => [t.id, Math.max(0, t.duration_minutes - (t.done_minutes ?? 0) - minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, x.now)))]));
      const now = input.now + 17 * MIN;
      const urgent = { id: 'urgent', title: 'urgent', priority: 'medium', status: 'todo', category: 'work', duration_minutes: 150, min_chunk_minutes: 30, deadline_ts: now + 30 * 60 * MIN, deadline_kind: 'hard', created_at: 9 };
      const next = replanOf(input, first, { now, tasks: [...input.tasks, urgent] });
      if (next.previous.some((b) => !b.locked && b.end_ts > now && b.start_ts > now && b.start_ts < now + 120 * MIN)) return NOT_JUDGED;
      const kept = shortOf(next, plan({ ...next, options: false }, 'k'));
      const fresh = shortOf(next, plan({ ...next, fresh: true, options: false }, 'f'));
      L.tally('kept positions compared');
      if ([...kept.values()].some((m) => m > 0)) L.tally('kept positions short of a hard deadline');
      const dominates = [...fresh].every(([id, m]) => m <= kept.get(id)) && [...fresh].some(([id, m]) => m < kept.get(id));
      assert.ok(!dominates, `seed ${input.seed}: short kept ${JSON.stringify([...kept].filter(([, m]) => m))}, from scratch ${JSON.stringify([...fresh].filter(([, m]) => m))}`);
    });
  }
  resets.add(input, label);
  if (input.seed < 1000) {
    L.check('with rules, working longer on one day is offered in most of the cases where it could help', label, () => {
      // Where some window right after the task's hours, within the limits, would clear an issue that
      // carries options (extraCouldHelp, size by size), the option is offered in most of them: one
      // day and at most three plans per issue are tried, so not always.
      for (const issue of first.issues.slice(0, 3)) {
        if (!extraCouldHelp(input, first, issue, (changed) => plan(changed, 'h'))) continue;
        L.tally('working longer could help');
        if (issue.options.some((o) => o.action === 'add_window')) L.tally('working longer offered');
      }
    });
  }
  return twinPlan;
}

/** The plan of a seed that took a rung of the ladder, beside the same input without the ladder. */
function judgeLadder(label, input, first) {
  const said = new Set(rungs(first).map((x) => x.rule));
  if (said.has('recovery') && !said.has('transitions')) L.tally('plans with shorter breaks only');
  if (said.has('recovery') && said.has('transitions')) L.tally('plans with shorter breaks and no transitions');
  if (first.issues.some((x) => x.because.some((b) => b.type === 'breaks'))) L.tally('plans where no rung was enough and the breaks are said');
  if (!rungs(first).length) return;
  const without = plan({ ...input, shape: { ...input.shape, ladder: false } }, 'n');
  L.check('breaks are not shortened for nothing', label, () => {
    // A plan that says it relaxed a break or a transition leaves less hard work short than the plan
    // without the ladder; one that does not, holds every break (a long streak is followed by a break).
    assert.ok(sum(hardShort(input, first)) < sum(hardShort(input, without)), `seed ${input.seed}: relaxed ${JSON.stringify(rungs(first))} for nothing`);
  });
  L.check('a relaxation never makes another obligation worse', label, () => {
    const before = hardShort(input, without);
    for (const [id, short] of hardShort(input, first)) {
      assert.ok(!short || before.get(id), `seed ${input.seed}: ${id} is on time without the ladder and late with it`);
    }
  });
  L.check('no rung of the ladder touches sleep, travel or availability', label, () => {
    // Every rule of a plan without rules (windows, events, busy time, travel) and the maximum focus
    // length, on the plans that took a rung.
    for (const rule of [...Object.values(RULES), SHAPE_RULES['no streak is longer than the maximum focus length']]) rule(input, first);
  });
  L.check('an option is tried as the replan after it runs, ladder and all', label, () => {
    // A late obligation planned in full, among the issues with options, in a plan that took a rung:
    // when moving its deadline to its last block's end makes the replan (ladder and all) meet it
    // and costs no other task, that option is offered. Tried without the ladder it would be missed.
    for (const issue of first.issues.slice(0, 3)) {
      if (issue.kind !== 'hard_deadline_miss' || first.health[issue.task_id].unscheduledMinutes) continue;
      const to = Math.max(...first.blocks.filter((b) => b.task_id === issue.task_id).map((b) => b.end_ts));
      const option = { action: 'extend_deadline', to };
      const after = plan({ ...applyOption(input, first, issue, option), options: false }, 'o');
      const beforeLate = onTime(input, first);
      const harmless = input.tasks.every((t) => t.id === issue.task_id
        || ((!beforeLate.has(t.id) || !beforeLate.get(t.id) || onTime(input, after).get(t.id)) && after.health[t.id].unscheduledMinutes <= first.health[t.id].unscheduledMinutes));
      if (after.issues.some((x) => x.task_id === issue.task_id) || !harmless) continue;
      L.tally('ladder options checked');
      assert.ok(issue.options.some((o) => o.action === 'extend_deadline' && o.to === to), `seed ${input.seed}: ${issue.task_id} is not offered ${JSON.stringify(option)}`);
    }
  });
}

/** Every third input with a target, planned again at another share. */
function judgeTarget(i, label, input, first) {
  if (input.days) {
    if (first.relaxed.some((x) => x.rule === 'utilisation')) L.tally('plans where a deadline used protected time');
    if (first.issues.some((x) => x.because.some((b) => b.type === 'kept_free'))) L.tally('plans with time kept free given as a reason');
  }
  if (!input.days || i % 3 !== 0) return;
  const [low, full] = [atShare(input, 30), atShare(input, 100)];
  L.check('the target is applied to discretionary time only', label, () => {
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const personal = (b) => byId.get(b.task_id).category === 'personal';
    // Work blocks before the first block that could differ (a personal one, or work in discretionary
    // time) are the same, from further back than a session and its break: a block placed before a
    // personal one leaves it its gap or joins its session.
    const firstPersonal = (r) => Math.min(...r.blocks.filter(personal).map((b) => b.start_ts));
    const until = Math.min(firstPersonal(low), firstPersonal(full)) - (input.shape.focus.max + input.shape.recovery.minutes) * MIN;
    const work = (r) => placements({ blocks: r.blocks.filter((b) => !personal(b) && b.end_ts <= until) });
    assert.deepEqual(work(low), work(full), `seed ${input.seed}`);
  });
  L.check('an obligation ignores the target', label, () => {
    const [l, f] = [onTime(input, low), onTime(input, full)];
    for (const t of input.tasks.filter((x) => x.deadline_kind === 'hard')) if (f.get(t.id)) assert.ok(l.get(t.id), `seed ${input.seed}: ${t.id}`);
  });
  L.check('the target never makes a deadline late', label, () => {
    // Or the task is listed as planned without the target; or the target held back the tasks before
    // it (the plan is greedy) and the task alone, planned without the target around them, would be
    // late too: then nothing was relaxed for it, and it is not listed.
    const onFull = onTime(input, full);
    for (const result of [low, first]) {
      const given = onTime(input, result);
      const relaxed = result.relaxed.find((x) => x.rule === 'utilisation')?.task_ids ?? [];
      for (const [id, ok] of onFull) {
        if (!ok || given.get(id) || relaxed.includes(id)) continue;
        const around = result.blocks.filter((b) => b.task_id !== id).map((b) => ({ ...b, locked: 1 }));
        const without = plan({ ...input, previous: around, days: input.days.map((d) => ({ ...d, percent: 100 })) }, 'l');
        assert.equal(onTime(input, without).get(id), false, `seed ${input.seed}: ${id} is late, would not be without the target, and is not listed`);
        L.tally('tasks late behind the tasks the target held back');
      }
    }
  });
  // A personal task starts later with the target than without it.
  const firstAt = (r, id) => Math.min(...r.blocks.filter((b) => b.task_id === id).map((b) => b.start_ts));
  if (input.tasks.some((t) => t.category === 'personal' && firstAt(first, t.id) > firstAt(full, t.id))) L.tally('plans where the target moved a personal task to later');
}

/** Every rule judged on one variation of seed `i`: [name, input, result]. */
function judgeVariation(i, first, [name, input, result]) {
  const label = labelOf(i, input, name);
  const blank = (r) => ({ ...r, issues: r.issues.map((x) => ({ ...x, options: [] })) });
  if (name === 'twenty minutes later') {
    L.check('without options the plan is the same and no option is listed', label, () => {
      assert.equal(fingerprint(planSchedule({ ...input, makeId: ids('v'), options: false })), fingerprint(blank(result)), `seed ${input.seed} ${name}`);
    });
    options.add(input, result, name, label);
  }
  if (name === 'again') {
    L.check('planning again from its own result changes nothing', label, () => {
      for (const k of ['blocks', 'health', 'issues', 'shape', 'relaxed']) assert.deepEqual(result[k], first[k], `seed ${input.seed}: ${k}`);
      assert.deepEqual(plan(replanOf(input, result), 'w').blocks, first.blocks, `seed ${input.seed}, third run`);
    });
  }
  L.check('every rule holds on every variation', label, () => {
    for (const rule of Object.values(ALL_RULES)) {
      try {
        rule(input, result, { previous: input.previous });
      } catch (e) {
        e.message = `${name}: ${e.message}`;
        throw e;
      }
    }
  });
  if (name === 'a task deleted') {
    L.check('a deleted task leaves no break behind', label, () => {
      const known = new Set(input.tasks.map((t) => t.id));
      const left = result.shape.filter((r) => r.kind === 'recovery' && r.start_ts > input.now && !known.has(r.task_id));
      assert.deepEqual(left, [], `seed ${input.seed}: the break of a deleted task's session is still there`);
    });
  }
  L.check('planning again with nothing changed moves nothing and says the same', label, () => {
    const next = plan(replanOf(input, result), 'z');
    assert.deepEqual(next.blocks, result.blocks, `seed ${input.seed} ${name}: blocks`);
    assert.equal(JSON.stringify(next.issues), JSON.stringify(result.issues), `seed ${input.seed} ${name}: issues`);
    assert.deepEqual(next.shape, result.shape, `seed ${input.seed} ${name}: shape`);
  });
  if (name === 'new task') {
    L.check('an unrelated new task moves nothing that starts in the next two hours', label, () => {
      const kept = new Set(result.blocks.map(key));
      for (const b of input.previous.filter((x) => x.end_ts > input.now && x.start_ts < input.now + 120 * MIN)) assert.ok(kept.has(key(b)), `seed ${input.seed}: ${key(b)} moved`);
    });
  }
  if (name === 'its blocks dropped, its break kept') {
    L.check('a break outlives the block it follows', label, () => {
      const row = input.previousShape.find((r) => r.kind === 'recovery' && r.start_ts <= input.now + 60 * MIN && r.end_ts > input.now && !input.previous.some((b) => b.end_ts <= r.start_ts && b.end_ts >= r.start_ts - input.shape.recovery.minutes * MIN));
      if (!row) return NOT_JUDGED;
      const carried = new Set(input.previous.map((b) => b.id));
      for (const b of result.blocks.filter((x) => !carried.has(x.id))) assert.ok(b.start_ts >= row.end_ts, `seed ${input.seed}: ${b.task_id} starts ${new Date(b.start_ts).toISOString()} inside the break to ${new Date(row.end_ts).toISOString()}`);
      // Still shown, from where a way there that is spent in it ends.
      const ways = result.shape.filter((r) => r.kind === 'travel' && r.task_id && r.start_ts <= row.start_ts && r.end_ts > row.start_ts);
      const from = Math.max(row.start_ts, ...ways.map((r) => r.end_ts));
      if (from < row.end_ts) assert.ok(result.shape.some((r) => r.kind === 'recovery' && r.start_ts === from), `seed ${input.seed}: the break in progress is still shown`);
      L.tally('breaks in progress checked');
    });
    if (input.previousShape.some((r) => r.kind === 'recovery' && r.start_ts <= input.now && r.end_ts > input.now)) L.tally('breaks in progress carried');
  }
  if (name === 'from a plan without rules') {
    const kept = new Set(input.previous.map((b) => b.id));
    if (result.blocks.some((b) => kept.has(b.id)) && result.blocks.some((b) => !kept.has(b.id))) L.tally('plans with a kept block from a plan without rules next to new ones');
  }
}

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
const wakeOf = (input) => {
  const day = wakeDay(input);
  const before = plan({ ...input, now: day.start }, 'w');
  const inDay = before.blocks.filter((b) => b.start_ts >= day.from && b.start_ts < day.to);
  const pins = input.seed % 2 ? [] : [inDay.find((b) => b.start_ts < input.now), inDay.findLast((b) => b.start_ts >= input.now)].filter(Boolean).map((b) => b.id);
  const stored = { ...before, blocks: before.blocks.map((b) => (pins.includes(b.id) ? { ...b, locked: 1 } : b)) };
  const started = replanOf(input, stored, { rebuildDay: { from: day.from, to: day.to } });
  return { input, day, before, pins, started, after: plan(started, 'a') };
};
const wakeSeed = (w) => `seed ${w.input.seed} (${w.input.nowKind}${w.input.tasks.some((t) => t.id === 'due-tonight') ? ', due tonight' : ''}, ${new Date(w.input.now).toDateString()})`;

/** [hard minutes short, deadlines missed] inside the horizon, as the planner weighs a plan: lower is better, in that order. */
function deadlineScore(input, result) {
  const late = input.tasks.filter((t) => t.deadline_ts != null && t.deadline_ts <= horizonOf(input)).map((t) => {
    const left = Math.max(0, t.duration_minutes - (t.done_minutes ?? 0));
    return { t, short: left - minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, input.now)) };
  }).filter((x) => x.short > 0);
  return [late.filter((x) => x.t.deadline_kind === 'hard').reduce((total, x) => total + x.short, 0), late.length];
}
const scoresBetter = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);

/** Every rule of a late start judged on one wake, `k` its place among the wakes. */
function judgeWake(k, w) {
  const label = `wake ${k} ${wakeSeed(w)}`;
  L.tally('wakes');
  if (w.day.to - w.day.from !== 24 * 60 * MIN) L.tally('wakes on a day that is not 24 hours long');
  if (w.input.model?.overrides?.[dateName(new Date(w.day.from))]) L.tally('wakes on an overridden day');
  if (w.after.blocks.some((b) => b.task_id === 'due-tonight' && b.end_ts <= w.day.to)) L.tally('wakes with a hard task due tonight planned today');
  L.check('after a late start, every rule holds and nothing starts before now except pins', label, () => {
    // The rules read what the planner reads: what began before now in the day started did not
    // happen (pins aside), and its rows go with it; what starts later is kept as in any replan.
    const real = (list = []) => list.filter((x) => x.locked || x.start_ts < w.day.from || x.start_ts >= w.day.to || x.start_ts > w.input.now);
    const read = { ...w.started, previous: real(w.started.previous), previousShape: real(w.started.previousShape), past: real(w.started.past) };
    for (const rule of Object.values(ALL_RULES)) rule(read, w.after, { previous: read.previous });
    const early = w.after.blocks.filter((b) => b.start_ts < w.input.now && !w.pins.includes(b.id) && !b.locked);
    assert.deepEqual(early, [], `${wakeSeed(w)}: a block before the start`);
  });
  L.check('a late start moves no fixed thing', label, () => {
    for (const id of w.pins) {
      const pin = w.before.blocks.find((b) => b.id === id);
      if (pin.end_ts <= w.input.now) continue; // ended: no longer stored
      assert.ok(w.after.blocks.some((b) => b.id === id && b.start_ts === pin.start_ts && b.end_ts === pin.end_ts), `${wakeSeed(w)}: pin ${id} moved`);
    }
  });
  const ordinaryPlan = plan({ ...w.started, rebuildDay: undefined }, 'o');
  L.check('later days are left alone: a block moves only where an ordinary replan moves it, or a deadline needs it', label, () => {
    // Per start. Blocks of later days are compared by task and time (the planner hands a task's stored
    // ids to its blocks in order). One an ordinary replan at the same moment keeps and the start does
    // not is allowed only for a deadline: the start meets deadlines strictly better than that replan
    // (the work of the morning slept through went somewhere a date needed; a rung of the ladder it
    // takes shortens gaps on every day), or than a start with those blocks held where they were.
    const keptBy = (r) => w.before.blocks.filter((b) => b.start_ts >= w.day.to && r.blocks.some((x) => x.task_id === b.task_id && x.start_ts === b.start_ts && x.end_ts === b.end_ts));
    const ordinary = keptBy(ordinaryPlan);
    const kept = keptBy(w.after);
    const lost = ordinary.filter((b) => !kept.includes(b));
    L.tally('blocks of later days checked', ordinary.length);
    if (!lost.length) return;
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
    assert.ok(gaveWay || scoresBetter(score, deadlineScore(w.input, ordinaryPlan)) || scoresBetter(score, deadlineScore(w.input, held)),
      `${wakeSeed(w)}: ${lost.length} blocks of later days moved, and no deadline is met better for it`);
    L.tally('starts that moved a block of a later day for a deadline');
  });
  L.check('starting the day never plans less of today than an ordinary replan at the same moment', label, () => {
    // The minutes of blocks from now to the end of the day, pins aside: what was slept through is
    // planned again, never lost. A block the ordinary replan keeps although it began before now (the
    // owner was asleep) is not counted: that work did not happen, and the start plans it again.
    const ofToday = (r) => r.blocks.filter((b) => !b.locked && b.start_ts >= w.input.now && b.start_ts < w.day.to).reduce((total, b) => total + b.end_ts - b.start_ts, 0) / MIN;
    assert.ok(ofToday(w.after) >= ofToday(ordinaryPlan), `${wakeSeed(w)}: ${ofToday(w.after)} minutes of today after the start, ${ofToday(ordinaryPlan)} by an ordinary replan`);
    if (ofToday(w.after) > ofToday(ordinaryPlan)) L.tally('starts plan more of today than an ordinary replan');
  });
  L.check('what no longer fits is reported or moved to a later day', label, () => {
    const total = (r, id) => r.blocks.filter((b) => b.task_id === id).reduce((n, b) => n + b.end_ts - b.start_ts, 0);
    for (const t of w.input.tasks) {
      if (total(w.after, t.id) >= total(w.before, t.id) - Math.max(0, w.input.now - w.day.start)) continue;
      const issue = w.after.issues.find((x) => x.task_id === t.id);
      assert.ok(issue, `${wakeSeed(w)}: ${t.id} lost time and is not reported`);
      if (t.deadline_kind === 'hard') assert.ok(issue.because.length > 0, `${wakeSeed(w)}: ${t.id} short with no reason`);
    }
  });
  L.check('starting the day twice is starting it once', label, () => {
    assert.deepEqual(placements(plan(replanOf(w.started, w.after), 'c')), placements(w.after), `${wakeSeed(w)}: started again`);
    assert.deepEqual(placements(plan(replanOf(w.started, w.after, { rebuildDay: undefined }), 'c')), placements(w.after), `${wakeSeed(w)}: planned again`);
  });
  const placedToday = w.after.blocks.some((b) => b.start_ts >= w.input.now && b.start_ts < w.day.to);
  if (w.input.nowKind === 'hours after work started' && w.day.start < w.input.now && placedToday) L.tally('late starts with work still placed today');
  if (w.after.issues.some((x) => x.kind === 'hard_deadline_miss' && !w.before.issues.some((j) => j.task_id === x.task_id))) L.tally('late starts with a hard task that became short');
  if (w.input.nowKind === '00:30' && w.day.to > w.input.now && w.day.from < w.input.now - 4 * 60 * MIN) L.tally('late starts after midnight, still the day before');
  if (w.pins.length === 2) L.tally('late starts with a pin before and after');
}

/** Per seed and per wake, the hash of its plans in order (the fingerprint keys). */
const HASHES = new Map();
let walked = false;
/**
 * The corpus walked once, seed by seed and then wake by wake: each plan made, judged, fingerprinted
 * and let go (the twin without grouping, each variation, each start of a day). Only the ledger and
 * the hashes are kept.
 */
function walk() {
  if (walked) return;
  walked = true;
  INPUTS.forEach((input, i) => {
    const first = plans.get(input);
    const twinPlan = judgeInput(i, input, first);
    sessions.add(input, first, labelOf(i, input), i);
    const prints = [first, ...(twinPlan ? [twinPlan] : [])].map(fingerprint);
    variationsOf(input, (v) => {
      judgeVariation(i, first, v);
      prints.push(fingerprint(v[2]));
    });
    HASHES.set(labelOf(i, input), { hash: hashOfFingerprints(prints), plans: prints.length });
  });
  L.checkpoint('after the seeds');
  // Reset My Day: one in four with a hard task due tonight, after every scenario.
  INPUTS.filter((input) => input.seed < 1000 && input.seed % 4 === 1).forEach((input, j) => resets.add(dueTonight(input), `reset ${j} seed ${input.seed} due tonight`));
  WAKE_INPUTS.forEach((input, k) => {
    const w = wakeOf(input);
    judgeWake(k, w);
    HASHES.set(`wake ${k} seed ${input.seed}`, { hash: hashOfFingerprints([w.before, w.after].map(fingerprint)), plans: 2 });
  });
  L.checkpoint('after the walk');
}
/** The test of a rule judged in the walk: no case breaks it, and at least `atLeast` were judged. */
const judged = (name, atLeast = 1, more = () => {}) => test(name, () => {
  walk();
  L.expect(name, { atLeast });
  more();
});
const n = (name) => L.count(name);

for (const name of Object.keys(ALL_RULES)) judged(name, INPUTS.length);
judged('the same input gives the same plan, in any order', INPUTS.length);
judged('work the rules displace is reported, never dropped', INPUTS.length, () => assert.ok(n('tasks displaced') > 20, `${n('tasks displaced')} tasks displaced`));
judged('without options the plan is the same and no option is listed', INPUTS.length);
judged('planning again from its own result changes nothing', INPUTS.length);
judged('every rule holds on every variation', INPUTS.length);
judged('a deleted task leaves no break behind', 101);
judged('planning again with nothing changed moves nothing and says the same', INPUTS.length);
judged('an unrelated new task moves nothing that starts in the next two hours', 1);
judged('a break outlives the block it follows', 1, () => assert.ok(n('breaks in progress checked') > 30, `${n('breaks in progress checked')} breaks in progress`));
judged('every option offered, once taken, removes the issue', 151, () => assert.ok(L.size('taken') > 150, `${L.size('taken')} options taken`));
judged('with rules, extra hours offered never touch the night, an event or a pinned block, never exceed three hours, end by the deadline, and once taken clear the issue and harm no other task', 21, () => {
  assert.ok(L.size('offering') >= 20, `${L.size('offering')} plans offering to work longer on one day`);
});
judged('with rules, an option once taken leaves every other task no worse', 151, () => assert.ok(L.size('not worse') > 150, `${L.size('not worse')} options taken`));

test('the corpus reaches every shape of a session', () => {
  walk();
  for (const [name, floor] of [['plans with two breaks or more', 100], ['plans stretch a session to finish a task', 30], ['breaks in progress carried', 30], ['plans with a kept block from a plan without rules next to new ones', 30]]) {
    assert.ok(n(name) > floor, `${n(name)} ${name}`);
  }
});

// ---------- transitions, grouping and small tasks ----------

judged('grouping never makes a deadline late', 1);
judged('breaks are not shortened for nothing', 1);
judged('a relaxation never makes another obligation worse', 1);
judged('no rung of the ladder touches sleep, travel or availability', 1);
judged('an option is tried as the replan after it runs, ladder and all', 1, () => assert.ok(n('ladder options checked') > 10, `${n('ladder options checked')} options checked`));

test('the corpus reaches every rung of the ladder', () => {
  walk();
  assert.ok(n('plans with shorter breaks only') > 40, `${n('plans with shorter breaks only')} plans with shorter breaks only`);
  assert.ok(n('plans with shorter breaks and no transitions') > 20, `${n('plans with shorter breaks and no transitions')} plans with shorter breaks and no transitions`);
  assert.ok(n('plans where no rung was enough and the breaks are said') > 20, `${n('plans where no rung was enough and the breaks are said')} plans where no rung was enough and the breaks are said`);
});

judged('a small task is never the reason a session starts later', 1, () => assert.ok(n('small tasks removed') > 100, `${n('small tasks removed')} small tasks removed`));

test('the corpus reaches every shape of a transition, a group and a small task', () => {
  walk();
  for (const [name, floor] of [['plans with a transition row', 60], ['plans where a break and a transition share a gap', 40], ['plans with a way there inside a break\'s time', 40], ['plans changed by grouping', 60], ['plans with a small task after a larger one', 60]]) {
    assert.ok(n(name) > floor, `${n(name)} ${name}`);
  }
});

// ---------- the utilisation target ----------

judged('the target is applied to discretionary time only', 1);
judged('an obligation ignores the target', 1);
judged('a kept position never costs a hard deadline still ahead that a plan from scratch would meet', 1, () => {
  assert.ok(n('kept positions compared') > 50 && n('kept positions short of a hard deadline') > 10, `${n('kept positions compared')} plans compared, ${n('kept positions short of a hard deadline')} short of a hard deadline`);
});
judged('the target never makes a deadline late', 1, () => assert.ok(n('tasks late behind the tasks the target held back') < 20, `${n('tasks late behind the tasks the target held back')} tasks late behind the tasks the target held back`));

test('the corpus reaches every shape of the target', () => {
  walk();
  assert.ok(n('plans where the target moved a personal task to later') > 30, `${n('plans where the target moved a personal task to later')} plans where the target moved a personal task to later`);
  assert.ok(n('plans where a deadline used protected time') > 30, `${n('plans where a deadline used protected time')} plans where a deadline used protected time`);
  assert.ok(n('plans with time kept free given as a reason') > 20, `${n('plans with time kept free given as a reason')} plans with time kept free given as a reason`);
});

// ---------- Start my day (Task 13) ----------

test('the wakes include a day the clocks change, an overridden day and a hard task due as the day ends', () => {
  walk();
  assert.ok(!CHANGES_HERE.length || n('wakes on a day that is not 24 hours long') >= 10, 'started on a day that is not 24 hours long');
  assert.ok(n('wakes on an overridden day') >= 10, 'started on an overridden day');
  assert.ok(n('wakes with a hard task due tonight planned today') >= 10, 'a hard task due tonight planned today');
});

judged('after a late start, every rule holds and nothing starts before now except pins', 1);
judged('a late start moves no fixed thing', 1);
judged('later days are left alone: a block moves only where an ordinary replan moves it, or a deadline needs it', 1, () => {
  assert.ok(n('blocks of later days checked') > 1000, `${n('blocks of later days checked')} blocks of later days checked`);
  assert.ok(n('starts that moved a block of a later day for a deadline') < n('wakes') / 20, `${n('starts that moved a block of a later day for a deadline')} starts moved a block of a later day for a deadline`);
});
judged('starting the day never plans less of today than an ordinary replan at the same moment', 1, () => assert.ok(n('starts plan more of today than an ordinary replan') > 5, `${n('starts plan more of today than an ordinary replan')} starts plan more of today than an ordinary replan`));
judged('what no longer fits is reported or moved to a later day', 1);
judged('starting the day twice is starting it once', 1);

test('the corpus reaches every shape of a late start', () => {
  walk();
  assert.ok(n('late starts with work still placed today') > 20, `${n('late starts with work still placed today')} late starts with work still placed today`);
  assert.ok(n('late starts with a hard task that became short') > 5, `${n('late starts with a hard task that became short')} with a hard task that became short`);
  assert.ok(n('late starts after midnight, still the day before') > 20, `${n('late starts after midnight, still the day before')} after midnight, still the day before`);
  assert.ok(n('late starts with a pin before and after') > 10, `${n('late starts with a pin before and after')} with a pin before and after the start`);
});

test('every plan is the plan it was before this phase', () => {
  // Fingerprints recorded from the planner before Phase 5 (UPDATE_FINGERPRINTS=1 records them):
  // every seed's plan, the same without grouping and the ladder, each variation, and every start of a day.
  walk();
  const compared = checkFingerprintHashes('plan-properties-shape', HASHES);
  assert.ok(process.env.UPDATE_FINGERPRINTS === '1' || compared === 0 || compared > 2000, `${compared} plans compared`);
});

// ---------- Reset My Day (P6 Task 1): the rest of today planned again from now ----------

// A reset rule judges only the resets it speaks of (the others return NOT_JUDGED): a tenth at least.
for (const name of Object.keys(RESET_RULES)) judged(`reset: ${name}`, INPUTS.length / 10);

test('reset: the corpus is not trivial', () => {
  walk();
  assert.ok(n('reset moved') >= 40, `${n('reset moved')} of ${n('reset resets')} resets move a block of today`);
  assert.ok(n('reset later') >= 20, `${n('reset later')} resets move work to a later day`);
  assert.ok(n('reset pin kept') >= 20, `${n('reset pin kept')} resets keep a pin inside today`);
});

// ---------- answers read from the plan (P5): every scenario with rules, and the shapes answers must meet ----------

answerSuite({
  inputs: INPUTS,
  plans,
  plan,
  shaped: range(1, 120).map((seed) => scenario(seed, { with: FIELDS, day: {}, rules: true })),
  rules: true,
  L,
});

judged('with rules, working longer on one day is offered in most of the cases where it could help', 1, () => {
  const [could, offered] = [n('working longer could help'), n('working longer offered')];
  assert.ok(could >= 10, `${could} issues working longer could clear`);
  assert.ok(offered >= Math.ceil(could * 0.8), `offered in ${offered} of ${could}`);
});

// A running focus session (6b Task 15): one session shape per second seed, in turn.
for (const name of Object.keys(SESSION_RULES)) judged(`session: ${name}`, SESSION_FLOOR);
judged(`session: ${SESSION_RESET_RULE}`, SESSION_FLOOR / 4);
test('session: the corpus is not trivial', () => {
  walk();
  for (const name of ['sessions on the block in progress', 'sessions on a task with nothing planned now', 'sessions past its estimate', 'sessions with its own pin later in its time', 'sessions inside its own pin']) {
    assert.ok(L.count(name) >= 10, `${L.count(name)} ${name}`);
  }
  // Half the seeds of the plain file, and fewer of them with two tasks planned at once.
  assert.ok(L.count('sessions over another task\'s block in progress') >= 5, `${L.count('sessions over another task\'s block in progress')}`);
  for (const name of ['sessions past what the task has left', 'sessions off the grid', 'sessions on a task with a date']) {
    assert.ok(L.count(name) >= 10, `${L.count(name)} ${name}`);
  }
});

test('every rule is judged on the cases it was judged on before', () => {
  walk();
  checkRuleCounts('plan-properties-shape', L, TALLIES);
});

/** The tallies recorded beside the rules: a scenario lost would change one. */
const TALLIES = [...SESSION_TALLIES, 'tasks displaced', 'breaks in progress checked', 'breaks in progress carried', 'plans with two breaks or more', 'plans stretch a session to finish a task',
  'plans with a kept block from a plan without rules next to new ones', 'ladder options checked', 'plans with shorter breaks only', 'plans with shorter breaks and no transitions',
  'plans where no rung was enough and the breaks are said', 'small tasks removed', 'plans with a transition row', 'plans where a break and a transition share a gap',
  'plans with a way there inside a break\'s time', 'plans changed by grouping', 'plans with a small task after a larger one', 'kept positions compared',
  'kept positions short of a hard deadline', 'tasks late behind the tasks the target held back', 'plans where the target moved a personal task to later',
  'plans where a deadline used protected time', 'plans with time kept free given as a reason', 'wakes', 'wakes on a day that is not 24 hours long', 'wakes on an overridden day',
  'wakes with a hard task due tonight planned today', 'blocks of later days checked', 'starts that moved a block of a later day for a deadline',
  'starts plan more of today than an ordinary replan', 'late starts with work still placed today', 'late starts with a hard task that became short',
  'late starts after midnight, still the day before', 'late starts with a pin before and after', 'reset resets', 'reset moved', 'reset later', 'reset pin kept',
  'working longer could help', 'working longer offered', 'taken', 'not worse', 'offering', ...ANSWER_TALLIES];
