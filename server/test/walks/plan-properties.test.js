// Unit: rules every plan keeps, checked over hundreds of seeded scenarios (test/support/plan-corpus.js).
// A failure names the seed; `scenario(seed, options)` rebuilds the input. Runs in UTC here and,
// through plan-properties-zone.test.js, in a zone whose clocks change.
//
// Every rule is judged case by case through a ledger (test/support/ledger.js) while the corpus is
// walked once; each test then reads what its rule found. A failure still names the rule, how many
// cases break it and the first of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';
import { scenario, ids, RULES, placements, assertPlanValid, optionJudge, checkExtraHours, extraCouldHelp, harmsNone, minutesBefore, countsFrom, horizonOf, localWindows, localMoment, fingerprint, hashOfFingerprints, checkFingerprintHashes, checkRuleCounts, answerSuite, ANSWER_TALLIES, resetJudge, RESET_RULES, sessionJudge, SESSION_RULES, SESSION_RESET_RULE, SESSION_TALLIES } from '../support/plan-corpus.js';
import { ledger, NOT_JUDGED } from '../support/ledger.js';

const MIN = 60 * 1000;
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const L = ledger();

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
/** A case's name: its place in INPUTS and its seed (as the fingerprint keys), and the variation's name. */
const labelOf = (i, input, name) => `${i} seed ${input.seed}${name ? ` ${name}` : ''}`;

const plan = (input, prefix = 'b') => planSchedule({ ...input, makeId: ids(prefix) });
const plans = new Map(INPUTS.map((input) => [input, plan(input)]));
L.checkpoint('after the plans');

// ---------- keeping the previous plan (each seed: plan A from nothing, then variations of A) ----------

const key = (b) => `${b.id} ${b.task_id} ${b.start_ts}-${b.end_ts}`;
/** A hard ASAP task due in three hours that nothing else depends on. */
const newcomer = (input) => ({
  id: 'new', title: 'New', priority: 'asap', status: 'todo', category: 'work', duration_minutes: 90, min_chunk_minutes: 30,
  deadline_ts: Math.floor(input.now / MIN) * MIN + 180 * MIN, deadline_kind: 'hard', created_at: 0,
});

/**
 * The variations of a seed, made one at a time in a fixed order and handed to `visit` as
 * [name, input, result, previous]; none is kept, so each is let go once visited.
 */
function variationsOf(input, visit) {
  const a = plans.get(input).blocks;
  const add = (name, varied, previous, extra = {}) => visit([name, varied, plan({ ...varied, previous, ...extra }, 'v'), previous]);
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
}

/** Minutes short of hard deadlines inside the horizon. */
const hardShortfall = (input, result) => input.tasks
  .filter((t) => t.deadline_kind === 'hard' && t.deadline_ts != null && t.deadline_ts <= horizonOf(input))
  .reduce((sum, t) => sum + Math.max(0, Math.max(0, t.duration_minutes - (t.done_minutes ?? 0)) - minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, input.now))), 0);

/** Whether `t` misses a deadline of either kind in `result`. */
const lateIn = (input, t, result) => t.deadline_ts != null
  && minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, input.now)) < Math.max(0, t.duration_minutes - (t.done_minutes ?? 0));

/**
 * The rules of an option taken (the four tests below), keyed by the test that reads them, judged
 * case by case over the plans of the corpus and their variations (but "again"): each plan after an
 * option is made once and read by all.
 */
const OPTION_RULES = {
  'every option offered, once taken, removes the issue'({ input, result, issue, option, after, count }) {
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
  'extra hours offered never touch the night, an event or a pinned block, never exceed three hours, end by the deadline, and once taken clear the issue and harm no other task'({ input, result, issue, option, after, back, count, caseLabel }) {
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
  'an option, once taken, leaves every other task no worse'({ input, result, issue, option, after, count }) {
    // No other task becomes late or is planned less: nobody pays for an option without being asked.
    // Unpinning is exempt: it ends a double booking with a fixed event, and is the only remedy for it.
    if (option.action === 'unlock') return NOT_JUDGED;
    for (const t of input.tasks.filter((x) => x.id !== issue.task_id)) {
      const what = `seed ${input.seed}: ${issue.kind} of ${issue.task_id}, ${JSON.stringify(option)}`;
      assert.ok(lateIn(input, t, result) || !lateIn(input, t, after), `${what} makes ${t.id} late`);
      assert.ok(after.health[t.id].unscheduledMinutes <= result.health[t.id].unscheduledMinutes, `${what} plans less of ${t.id}`);
    }
    count('not worse');
  },
  'taking an option never removes a block in progress of another task'({ input, result, name, issue, option, after }) {
    // A block in progress always stays (docs/SCHEDULING.md §7a): no option is offered that would drop one.
    if (name === null) return NOT_JUDGED;
    for (const b of result.blocks.filter((x) => x.start_ts <= input.now && x.end_ts > input.now && x.task_id !== issue.task_id)) {
      assert.ok(after.blocks.some((x) => x.id === b.id && x.start_ts === b.start_ts), `seed ${input.seed} ${name}: ${JSON.stringify(option)} drops ${b.id} of ${b.task_id}, in progress`);
    }
  },
};

// ---------- the shape of a day: concrete windows, discretionary windows, hard busy time ----------

const DAY_MS = 24 * 60 * MIN;
/** The weekday hours of an old-shape scenario as concrete windows, built by the corpus, not the planner. */
const concrete = (input) => ['work', 'personal'].flatMap((area) => localWindows(input.settings[`${area}Hours`], input.now - DAY_MS, horizonOf(input))
  .map(([start_ts, end_ts]) => ({ start_ts, end_ts, area, discretionary: false })));
/** The local date of `t`, as a string. */
const dateOf = (t) => new Date(t).toDateString();
const todayName = (i) => { const d = new Date(i.now); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/**
 * Each seed with one planned task given a way there off the quarter hour (5–100 minutes) and a way
 * back, planned from nothing; then the clock moved into that way there, and into the block it leads
 * to. → [input, first plan, the block, its way there in minutes] or null
 */
const travelledOf = (input, first) => {
  const block0 = [...first.blocks].sort((x, y) => x.start_ts - y.start_ts).find((b) => b.start_ts > input.now + 30 * MIN);
  if (!block0) return null;
  const before = [10, 20, 25, 40, 50, 5, 70, 100][input.seed % 8];
  const tasks = input.tasks.map((t) => (t.id === block0.task_id ? { ...t, travel_before_minutes: before, travel_after_minutes: [0, 5, 20][input.seed % 3] } : t));
  const varied = { ...input, tasks };
  const a = plan(varied, 't');
  const block = [...a.blocks].sort((x, y) => x.start_ts - y.start_ts).find((b) => b.task_id === block0.task_id && b.start_ts - before * MIN > input.now);
  return block ? [varied, a, block, before] : null;
};

const options = optionJudge(plan, OPTION_RULES, L);
const sessions = sessionJudge(plan, L);
/** Session cases judged at least (one per second seed, where a shape applies). */
const SESSION_FLOOR = 300;
const resets = resetJudge(plan, RULES, L);

/** Every rule judged on one seed's plan: `i` its place in INPUTS. */
function judgeInput(i, input, first) {
  const label = labelOf(i, input);
  for (const [name, rule] of Object.entries(RULES)) L.check(name, label, () => rule(input, first));
  L.check('the same input gives the same plan', label, () => assert.deepEqual(plan(input, 'x'), plan(input, 'x'), `seed ${input.seed}`));
  L.check('the order tasks are passed in does not matter', label, () => {
    const reversed = plan({ ...input, tasks: [...input.tasks].reverse() });
    assert.deepEqual(placements(reversed), placements(first), `seed ${input.seed}`);
    assert.deepEqual(reversed.health, first.health, `seed ${input.seed}`);
  });
  L.check('with no hard task the plan is the one-pass plan', label, () => {
    const strip = (kind) => input.tasks.map(({ deadline_kind: _, ...t }) => (kind ? { ...t, deadline_kind: kind } : t));
    assert.deepEqual(plan({ ...input, tasks: strip() }), plan({ ...input, tasks: strip('soft') }), `seed ${input.seed}`);
  });
  // The corpus is not trivial.
  L.tally('blocks', first.blocks.length);
  if (Object.values(first.health).some((h) => h.unscheduledMinutes > 0)) L.tally('plans leave work unplaced');
  if (Object.values(first.health).some((h) => h.missesDeadline)) L.tally('plans miss a deadline');
  if (input.events.some((e) => e.end_ts % (15 * 60 * 1000) !== 0)) L.tally('inputs with events off the grid');
  for (const t of input.tasks) {
    L.tally('tasks');
    if (t.deadline_kind === 'hard') L.tally('hard tasks');
    if (t.deadline_ts != null) L.tally('dated tasks');
    if (t.done_minutes > t.duration_minutes) L.tally('over-done tasks');
    if (t.earliest_start_ts != null) L.tally('tasks with an earliest start');
  }
  if (input.tasks.some((t) => t.deadline_kind === 'hard' && t.deadline_ts > horizonOf(input) && first.issues.some((x) => x.task_id === t.id && x.kind === 'no_room_in_horizon'))) L.tally('plans with work due after the horizon not yet planned');
  if (input.tasks.some((t) => t.deadline_kind === 'hard' && first.health[t.id].atRisk)) L.tally('plans that flag a hard deadline');

  const blank = (result) => ({ ...result, issues: result.issues.map((x) => ({ ...x, options: [] })) });
  L.check('without options the plan is the same and no option is listed', label, () => {
    const without = planSchedule({ ...input, makeId: ids('b'), options: false });
    assert.ok(without.issues.every((x) => x.options.length === 0), `seed ${input.seed}: an option is listed`);
    assert.equal(fingerprint(without), fingerprint(blank(first)), `seed ${input.seed}`);
  });
  L.check('fresh planning equals planning from nothing when nothing is pinned or running', label, () => {
    if (first.blocks.some((b) => b.start_ts <= input.now)) return NOT_JUDGED;
    const fresh = plan({ ...input, previous: first.blocks, fresh: true }, 'f');
    assert.deepEqual(placements(fresh), placements(first), `seed ${input.seed}`);
    assert.deepEqual(fresh.health, first.health, `seed ${input.seed}`);
    L.tally('fresh seeds checked');
  });
  L.check('issues are the same on every run', label, () => {
    // Compared as text: the store decides "nothing changed" by comparing them so.
    assert.equal(JSON.stringify(plan(input, 'y').issues), JSON.stringify(first.issues), `seed ${input.seed}`);
    const reversed = plan({ ...input, tasks: [...input.tasks].reverse() }, 'y');
    assert.equal(JSON.stringify(reversed.issues), JSON.stringify(first.issues), `seed ${input.seed}, tasks reversed`);
  });
  options.add(input, first, null, label);
  L.check('only the first three issues carry options', label, () => first.issues.slice(3).forEach((x) => assert.deepEqual(x.options, [], `seed ${input.seed}`)));
  for (const x of first.issues) {
    L.tally(`issue ${x.kind}`);
    for (const b of x.because) L.mark('reasons', b.type);
  }

  if (i < OLD.length) judgeOld(i, input, first);
  else judgeDay(i, input, first);

  const travelled = travelledOf(input, first);
  if (travelled) {
    const [varied, a, block, before] = travelled;
    [block.start_ts - before * MIN + 61 * 1000, block.start_ts - before * MIN + 7 * 1000, block.start_ts + Math.min(61 * 1000, (block.end_ts - block.start_ts) / 2)].forEach((now, k) => {
      L.check('a way there that has begun, or its block in progress, keeps the block where it is', `${label} at ${k}`, () => {
        const r = plan({ ...varied, now, previous: a.blocks, options: false }, 'u');
        const kept = r.blocks.find((b) => b.id === block.id);
        assert.deepEqual(kept && [kept.start_ts, kept.end_ts], [block.start_ts, block.end_ts], `seed ${input.seed}: way there ${before} min, now ${new Date(now).toISOString()}`);
        // And planning again from that result with nothing changed changes nothing.
        assert.deepEqual(plan({ ...varied, now, previous: r.blocks, options: false }, 'w').blocks, r.blocks, `seed ${input.seed}: planned again at ${new Date(now).toISOString()}`);
      });
    });
  }
  resets.add(input, label);
  if (input.seed < 1000) {
    L.check('working longer on one day is offered in most of the cases where it could help', label, () => {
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
}

/** The rules only an old-shape scenario is judged by. */
function judgeOld(i, input, first) {
  const label = labelOf(i, input);
  const windows = concrete(input);
  L.check('the plan from concrete windows is the plan from weekday hours', label, () => {
    const fromWindows = plan({ ...input, windows });
    assert.deepEqual(placements(fromWindows), placements(first), `seed ${input.seed}`);
    assert.deepEqual(fromWindows.health, first.health, `seed ${input.seed}`);
    assert.deepEqual(fromWindows.issues, first.issues, `seed ${input.seed}`);
    // And from a previous plan, twenty minutes on.
    const later = { ...input, now: input.now + 20 * MIN, previous: first.blocks };
    const a = plan(later, 'p');
    const b = plan({ ...later, windows }, 'p');
    assert.deepEqual(b.blocks, a.blocks, `seed ${input.seed}, from a previous plan`);
    assert.deepEqual(b.health, a.health, `seed ${input.seed}, from a previous plan`);
    assert.deepEqual(b.issues, a.issues, `seed ${input.seed}, from a previous plan`);
  });
  L.check('adding a discretionary window never moves a work task later', label, () => {
    // 07:00–08:00 every day, discretionary: more room. Planned alone, no work task starts later;
    // planned together, no less work is planned. A task's end is not promised: with the minimum
    // block, taking the new hour can leave a remainder that fits only a later gap (seed 8, t7, alone),
    // and tasks earlier in the pass order take the new time and leave other gaps (seeds 55 and 270).
    const extra = [];
    const day0 = new Date(input.now);
    for (let k = 0; k <= input.settings.horizonDays; k++) {
      const at = localMoment(day0.getFullYear(), day0.getMonth(), day0.getDate() + k, 420);
      extra.push({ start_ts: at, end_ts: localMoment(day0.getFullYear(), day0.getMonth(), day0.getDate() + k, 480), area: 'work', discretionary: true });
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
      if (start(after) < start(before)) L.tally('work tasks start earlier');
    }
  });
}

/** What a scenario with the shape of a day adds to "the corpus reaches every shape of a day". */
function judgeDay(i, input, first) {
  const label = labelOf(i, input);
  if (first.blocks.some((b) => input.windows.some((w) => dateOf(w.start_ts) !== dateOf(w.end_ts - 1) && w.start_ts <= b.start_ts && b.end_ts <= w.end_ts && dateOf(b.start_ts) !== dateOf(w.end_ts - 1)))) L.tally('plans with a block in a window that crossed midnight');
  if (first.blocks.some((b) => input.windows.some((w) => w.discretionary && w.start_ts < b.end_ts && b.start_ts < w.end_ts))) L.tally('plans with a block in a discretionary window');
  const work = new Set(input.tasks.filter((t) => t.category !== 'personal').map((t) => t.id));
  if (input.nowKind === 'hours after work started' && first.blocks.some((b) => work.has(b.task_id) && dateOf(b.start_ts) === dateOf(input.now))) L.tally('plans place work today after work started');
  if (input.model.overrides[todayName(input)]) L.tally('scenarios override today');
  L.check('the corpus reaches every shape of a day', label, () => {
    const awake = plan({ ...input, busy: input.busy.filter((x) => x.type !== 'sleep') }, 's');
    if (awake.blocks.some((b) => input.busy.some((x) => x.type === 'sleep' && x.start_ts < b.end_ts && b.start_ts < x.end_ts))) L.tally('plans where sleep took time a task would have used');
  });
  L.mark('kinds of now', input.nowKind);
  // Travel: blocks right after a buffer (an event's or a task's own way), buffers that overlap.
  if (first.blocks.some((b) => first.shape.some((r) => r.end_ts === b.start_ts))) L.tally('plans with a block that starts as a travel buffer ends');
  const rows = first.shape;
  if (rows.some((a, k) => rows.some((b, j) => j > k && a.start_ts < b.end_ts && b.start_ts < a.end_ts))) L.tally('plans with buffers that overlap');
  if (first.shape.some((r) => r.task_id !== undefined)) L.tally('plans with a task\'s own way there or back');
}

/** Every rule judged on one variation of seed `i`: [name, input, result, previous]. */
let varied = 0;
function judgeVariation(i, first, [name, input, result, previous]) {
  const label = labelOf(i, input, name);
  const blank = (r) => ({ ...r, issues: r.issues.map((x) => ({ ...x, options: [] })) });
  // Every fifth variation, counted across the seeds in order.
  if (varied++ % 5 === 0) {
    L.check('without options the plan is the same and no option is listed', label, () => {
      const without = planSchedule({ ...input, previous, makeId: ids('v'), options: false });
      assert.equal(fingerprint(without), fingerprint(blank(result)), `seed ${input.seed} ${name}`);
    });
  }
  if (name === 'again') {
    L.check('planning again from its own result changes nothing', label, () => {
      assert.deepEqual(result.blocks, first.blocks, `seed ${input.seed}`);
      assert.deepEqual(result.health, first.health, `seed ${input.seed}`);
      assert.deepEqual(result.issues, first.issues, `seed ${input.seed}`);
      // And once more from that result.
      assert.deepEqual(plan({ ...input, previous: result.blocks }, 'w').blocks, first.blocks, `seed ${input.seed}, third run`);
    });
  }
  L.check('block ids and seq are unique', label, () => {
    assert.equal(new Set(result.blocks.map((b) => b.id)).size, result.blocks.length, `seed ${input.seed} ${name}: ids`);
    assert.equal(new Set(result.blocks.map((b) => `${b.task_id}:${b.seq}`)).size, result.blocks.length, `seed ${input.seed} ${name}: seq`);
    for (const b of result.blocks) assert.ok(Number.isInteger(b.seq) && b.seq >= 0, `seed ${input.seed} ${name}: seq ${b.seq}`);
  });
  if (name === 'new task') {
    L.check('an unrelated new task moves nothing that starts in the next two hours', label, () => {
      const kept = new Set(result.blocks.map(key));
      for (const b of previous.filter((x) => x.start_ts < input.now + 120 * MIN)) {
        assert.ok(kept.has(key(b)), `seed ${input.seed}: ${key(b)} moved`);
      }
    });
  }
  if (name === 'pinned') {
    L.check('a pinned block stays where it is', label, () => {
      const kept = new Set(result.blocks.filter((b) => b.locked).map(key));
      for (const b of previous.filter((x) => x.locked)) {
        assert.ok(kept.has(key(b)), `seed ${input.seed}: pinned ${key(b)} moved or was dropped`);
        L.tally('pins checked');
      }
    });
  }
  if (name === 'twenty minutes later') L.check('after twenty minutes the plan is still valid', label, () => assertPlanValid(input, result, { previous }));
  L.check('every rule holds on every variation', label, () => {
    try {
      assertPlanValid(input, result, { previous });
    } catch (e) {
      e.message = `${name}: ${e.message}`;
      throw e;
    }
  });
  L.check('planning again with nothing changed adds or removes no issue and moves nothing', label, () => {
    // The second look at the same input says what the first said: no deadline is missed in a reply
    // that the next replan takes back.
    const next = plan({ ...input, previous: result.blocks }, 'z');
    assert.deepEqual(next.blocks, result.blocks, `seed ${input.seed} ${name}: blocks`);
    assert.equal(JSON.stringify(next.issues), JSON.stringify(result.issues), `seed ${input.seed} ${name}: issues`);
  });
  L.check('a kept position never costs a hard deadline that planning afresh would meet', label, () => {
    // Afresh: only the pins and the freeze window of the previous plan, as `fresh` but keeping the freeze.
    const held = previous.filter((b) => b.locked || b.start_ts < input.now + 120 * MIN);
    const afresh = plan({ ...input, previous: held, options: false }, 'a');
    if (hardShortfall(input, afresh) > 0) return NOT_JUDGED;
    assert.equal(hardShortfall(input, result), 0, `seed ${input.seed} ${name}: afresh meets every hard deadline, the kept plan does not`);
    L.tally('kept positions met');
  });
  if (name === 'obligations arrive' && previous.some((b) => b.start_ts >= input.now + 120 * MIN)) L.tally('arrivals with kept positions in play');
  if (name === 'work reported mid-block') {
    L.check('work reported during a block is counted once', label, () => {
      // Planned from when work was last reported, done, and unplaced add up to the estimate; nothing that has ended is planned.
      for (const t of input.tasks) {
        const left = Math.max(0, t.duration_minutes - (t.done_minutes ?? 0));
        const own = result.blocks.filter((b) => b.task_id === t.id);
        const planned = own.reduce((sum, b) => sum + b.end_ts - Math.max(b.start_ts, countsFrom(t, input.now)), 0) / MIN;
        assert.equal(planned + result.health[t.id].unscheduledMinutes, left, `seed ${input.seed} ${t.id}`);
        for (const b of own) assert.ok(b.end_ts > input.now, `seed ${input.seed}: a block that has ended`);
      }
    });
  }
  if (name === 'thirty seconds later') {
    L.check('thirty seconds later with nothing changed, nothing moves', label, () => {
      if (first.blocks.some((b) => b.end_ts <= input.now)) return NOT_JUDGED;
      assert.deepEqual(result.blocks, first.blocks, `seed ${input.seed}`);
    });
  }
  if (name === 'own deadline in the freeze window') {
    L.check("a frozen block that has not started never ends after its own task's hard deadline when earlier time would do", label, () => {
      // Compared with planning that task afresh around everything else that is pinned or frozen.
      const own = input.tasks.find((t) => t.deadline_kind === 'hard' && previous.some((b) => b.task_id === t.id && b.start_ts > input.now && b.start_ts < input.now + 120 * MIN && b.end_ts - 15 * MIN === t.deadline_ts));
      const held = previous.filter((b) => b.locked || (b.start_ts < input.now + 120 * MIN && (b.task_id !== own.id || b.start_ts <= input.now)));
      const afresh = plan({ ...input, previous: held }, 'f');
      assert.ok(hardShortfall(input, result) <= hardShortfall(input, afresh), `seed ${input.seed}: ${hardShortfall(input, result)} vs ${hardShortfall(input, afresh)}`);
    });
  }
  if (name !== 'again') {
    options.add(input, result, name, label);
    if (result.blocks.some((b) => b.start_ts <= input.now && b.end_ts > input.now)) L.tally('plans with a block in progress');
  }
  L.check('only the first three issues carry options', label, () => result.issues.slice(3).forEach((x) => assert.deepEqual(x.options, [], `seed ${input.seed}`)));
  for (const x of result.issues) {
    L.tally(`issue ${x.kind}`);
    for (const b of x.because) L.mark('reasons', b.type);
  }
  if (name === 'pinned under busy time' && result.blocks.some((b) => b.locked && input.busy.some((x) => x.start_ts < b.end_ts && b.start_ts < x.end_ts))) L.tally('plans with a pin under busy time');
}

/** Per seed, the hash of its plan and its variations' plans, in order (the fingerprint keys). */
const HASHES = new Map();
let walked = false;
/**
 * The corpus walked once, seed by seed: the seed's plan judged, then each variation made, judged,
 * fingerprinted and let go. Only the ledger and the hashes are kept.
 */
function walk() {
  if (walked) return;
  walked = true;
  INPUTS.forEach((input, i) => {
    const first = plans.get(input);
    judgeInput(i, input, first);
    sessions.add(input, first, labelOf(i, input), i);
    const prints = [fingerprint(first)];
    variationsOf(input, (v) => {
      judgeVariation(i, first, v);
      prints.push(fingerprint(v[2]));
    });
    HASHES.set(labelOf(i, input), { hash: hashOfFingerprints(prints), plans: prints.length });
  });
  L.checkpoint('after the walk');
}
/** The test of a rule judged in the walk: no case breaks it, and at least `atLeast` were judged. */
const judged = (name, atLeast = 1, more = () => {}) => test(name, () => {
  walk();
  L.expect(name, { atLeast });
  more();
});

for (const name of Object.keys(RULES)) judged(name, INPUTS.length);
judged('the same input gives the same plan', INPUTS.length);
judged('the order tasks are passed in does not matter', INPUTS.length);
judged('with no hard task the plan is the one-pass plan', INPUTS.length);

test('the corpus is not trivial', () => {
  // Guards the generator: the rules above mean little on plans that place nothing or fit everything.
  walk();
  const n = (name) => L.count(name);
  assert.ok(n('blocks') > 5000, `${n('blocks')} blocks`);
  assert.ok(n('plans leave work unplaced') > 50, `${n('plans leave work unplaced')} plans leave work unplaced`);
  assert.ok(n('plans miss a deadline') > 30, `${n('plans miss a deadline')} plans miss a deadline`);
  assert.ok(n('inputs with events off the grid') > 0, 'events end off the grid');
  assert.ok(n('hard tasks') > n('dated tasks') / 3, 'about half the deadlines are hard');
  assert.ok(n('over-done tasks') > 20, 'some tasks are already over-done');
  assert.ok(n('tasks with an earliest start') > n('tasks') / 10, 'some tasks start later');
  assert.ok(n('plans with work due after the horizon not yet planned') > 10, `${n('plans with work due after the horizon not yet planned')} plans leave work due after the horizon not yet planned`);
  assert.ok(n('plans that flag a hard deadline') > 20, `${n('plans that flag a hard deadline')} plans flag a hard deadline`);
});

test('every plan is the plan it was before this phase', () => {
  // Fingerprints recorded from the planner before Phase 5 (UPDATE_FINGERPRINTS=1 records them):
  // every seed's plan and each variation planned from it, in this zone.
  walk();
  const compared = checkFingerprintHashes('plan-properties', HASHES);
  assert.ok(process.env.UPDATE_FINGERPRINTS === '1' || compared === 0 || compared > 5000, `${compared} plans compared`);
});

judged('without options the plan is the same and no option is listed', INPUTS.length);
judged('planning again from its own result changes nothing', INPUTS.length);
judged('block ids and seq are unique', INPUTS.length * 5);
judged('an unrelated new task moves nothing that starts in the next two hours', INPUTS.length);
judged('a pinned block stays where it is', INPUTS.length, () => assert.ok(L.count('pins checked') > 300, `${L.count('pins checked')} pins checked`));
judged('after twenty minutes the plan is still valid', INPUTS.length);
judged('every rule holds on every variation', INPUTS.length * 5);
judged('planning again with nothing changed adds or removes no issue and moves nothing', 2001);
judged('a kept position never costs a hard deadline that planning afresh would meet', INPUTS.length / 2, () => {
  assert.ok(L.count('kept positions met') > 400, `${L.count('kept positions met')} checked`);
  assert.ok(L.count('arrivals with kept positions in play') > 300, 'kept positions are in play');
});
judged('work reported during a block is counted once', 301);
judged('thirty seconds later with nothing changed, nothing moves', INPUTS.length);
judged("a frozen block that has not started never ends after its own task's hard deadline when earlier time would do", 101);
judged('fresh planning equals planning from nothing when nothing is pinned or running', INPUTS.length / 2, () => assert.ok(L.count('fresh seeds checked') > 300, `${L.count('fresh seeds checked')} seeds checked`));

// ---------- issues ----------

judged('issues are the same on every run', INPUTS.length);

judged('every option offered, once taken, removes the issue', 501, () => {
  assert.ok(L.size('taken') > 500, `${L.size('taken')} options taken`);
  const actions = ['add_window', 'defer_task', 'extend_deadline', 'reduce_estimate', 'reduce_min_chunk', 'unlock'];
  assert.deepEqual(actions.filter((a) => L.size(`action ${a}`)), actions);
});
judged('extra hours offered never touch the night, an event or a pinned block, never exceed three hours, end by the deadline, and once taken clear the issue and harm no other task', 301, () => {
  // The corpus is not trivial.
  assert.ok(L.size('offering') >= 20, `${L.size('offering')} plans offering to work longer on one day`);
});
judged('an option, once taken, leaves every other task no worse', 501, () => assert.ok(L.size('not worse') > 500, `${L.size('not worse')} options taken`));
judged('taking an option never removes a block in progress of another task', 501, () => assert.ok(L.count('plans with a block in progress') > 300, `${L.count('plans with a block in progress')} plans with a block in progress`));
judged('only the first three issues carry options', INPUTS.length * 6);

test('the corpus reaches every kind of issue', () => {
  walk();
  for (const kind of ['hard_deadline_miss', 'window_too_small', 'no_room_in_horizon', 'locked_conflict']) assert.ok(L.count(`issue ${kind}`) > 10, `${kind}: ${L.count(`issue ${kind}`)}`);
  assert.deepEqual(L.members('reasons'), ['commute', 'event', 'fragments', 'outside_hours', 'sleep', 'task', 'too_late', 'travel']);
});

judged('the plan from concrete windows is the plan from weekday hours', OLD.length);
judged('adding a discretionary window never moves a work task later', OLD.length, () => assert.ok(L.count('work tasks start earlier') > 100, `${L.count('work tasks start earlier')} work tasks start earlier`));

judged('the corpus reaches every shape of a day', DAYS.length, () => {
  const n = (name) => L.count(name);
  for (const [name, floor] of [['plans with a block in a window that crossed midnight', 40], ['plans with a block in a discretionary window', 40], ['plans place work today after work started', 40],
    ['plans with a pin under busy time', 20], ['scenarios override today', 30], ['plans where sleep took time a task would have used', 30],
    ['plans with a block that starts as a travel buffer ends', 40], ['plans with buffers that overlap', 20], ['plans with a task\'s own way there or back', 40]]) {
    assert.ok(n(name) > floor, `${n(name)} ${name}`);
  }
  assert.equal(L.size('kinds of now'), 7, 'every kind of now');
});

// ---------- a task's own way there, of any length ----------

judged('a way there that has begun, or its block in progress, keeps the block where it is', 1501);

// ---------- Reset My Day (P6 Task 1): the rest of today planned again from now ----------

// A reset rule judges only the resets it speaks of (the others return NOT_JUDGED): a tenth at least.
for (const name of Object.keys(RESET_RULES)) judged(`reset: ${name}`, INPUTS.length / 10);

test('reset: the corpus is not trivial', () => {
  walk();
  assert.ok(L.count('reset moved') >= 20, `${L.count('reset moved')} of ${L.count('reset resets')} resets move a block of today`);
  assert.ok(L.count('reset later') >= 20, `${L.count('reset later')} resets move work to a later day`);
  assert.ok(L.count('reset pin kept') >= 20, `${L.count('reset pin kept')} resets keep a pin inside today`);
});

// ---------- answers read from the plan (P5): every scenario, and the shapes answers must meet ----------

answerSuite({
  inputs: INPUTS,
  plans,
  plan,
  shaped: [...range(1, 150).map((seed) => scenario(seed, { with: FIELDS })), ...range(1, 150).map((seed) => scenario(seed, { with: FIELDS, day: {} }))],
  L,
});

judged('working longer on one day is offered in most of the cases where it could help', 1, () => {
  const [could, offered] = [L.count('working longer could help'), L.count('working longer offered')];
  assert.ok(could >= 10, `${could} issues working longer could clear`);
  assert.ok(offered >= Math.ceil(could * 0.8), `offered in ${offered} of ${could}`);
});

// A running focus session (6b Task 15): one session shape per second seed, in turn.
for (const name of Object.keys(SESSION_RULES)) judged(`session: ${name}`, SESSION_FLOOR);
judged(`session: ${SESSION_RESET_RULE}`, SESSION_FLOOR / 4);
test('session: the corpus is not trivial', () => {
  walk();
  // Six shapes in turn (two with the task's own pin): each at least fifteen times.
  for (const name of ['sessions on the block in progress', 'sessions on a task with nothing planned now', 'sessions past its estimate', 'sessions over another task\'s block in progress',
    'sessions with its own pin later in its time', 'sessions inside its own pin']) {
    assert.ok(L.count(name) >= 15, `${L.count(name)} ${name}`);
  }
  for (const name of ['sessions past what the task has left', 'sessions off the grid', 'sessions on a task with a date']) {
    assert.ok(L.count(name) >= 10, `${L.count(name)} ${name}`);
  }
});

test('every rule is judged on the cases it was judged on before', () => {
  walk();
  checkRuleCounts('plan-properties', L, TALLIES);
});

/** The tallies recorded beside the rules: a scenario lost would change one. */
const TALLIES = [...SESSION_TALLIES, 'blocks', 'tasks', 'hard tasks', 'dated tasks', 'over-done tasks', 'tasks with an earliest start', 'plans leave work unplaced', 'plans miss a deadline',
  'pins checked', 'kept positions met', 'arrivals with kept positions in play', 'fresh seeds checked', 'plans with a block in progress', 'work tasks start earlier',
  'reset resets', 'reset moved', 'reset later', 'reset pin kept', 'working longer could help', 'working longer offered', 'taken', 'not worse', 'offering', 'reasons', 'kinds of now', ...ANSWER_TALLIES];
