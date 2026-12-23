// What kind of thing each record is, and when everything with a date must be started — pure, like
// plan.js: reads no clock and touches no database (docs/SCHEDULING.md §9).
import { GRID_MS, areaLists, clipWindows, hardOrder, horizonEndOf, mergeIntervals, planSchedule, windowsFromHours } from './plan.js';
import { isHard, leftOf, countedFrom, timeBefore } from './plan-issues.js';
import { travelOf } from './plan-shape.js';

/** The kinds of obligation (docs/PRODUCT_SPEC.md §11), owed first. */
export const CLASSES = ['commitment', 'responsibility', 'rest', 'household', 'professional', 'personal_project', 'optional', 'idea'];

const REST = new Set(['rest', 'eating', 'social']);
const HOUSEHOLD = new Set(['household', 'errand']);

/**
 * The class of a record: { type: 'event' } | { type: 'task', ...task row } | { type: 'idea' }.
 * First match wins: a timed event or a hard deadline is a commitment; a task owed to someone else,
 * with a soft date or ASAP is a responsibility; then by the kind of activity, then by area. Derived,
 * never stored: nothing for the owner to keep up to date.
 */
export function classOf(record) {
  if (record.type === 'event') return 'commitment';
  if (record.type === 'idea') return 'idea';
  const dated = record.deadline_ts != null;
  if (dated && record.deadline_kind === 'hard') return 'commitment';
  if (record.commitment === 'external' || dated || record.priority === 'asap') return 'responsibility';
  if (REST.has(record.context)) return 'rest';
  if (HOUSEHOLD.has(record.context)) return 'household';
  if (record.category === 'work') return 'professional';
  return record.project_id ? 'personal_project' : 'optional';
}

/** Whether a class is something owed (commitment or responsibility), as opposed to something chosen. */
export const isOwed = (cls) => cls === 'commitment' || cls === 'responsibility';

// ---------- the latest and the recommended start (docs/SCHEDULING.md §9) ----------

const MIN = 60 * 1000;
const ceilGrid = (t) => Math.ceil(t / GRID_MS) * GRID_MS;
const floorGrid = (t) => Math.floor(t / GRID_MS) * GRID_MS;
/** A streak of work ends at a gap of this much (plan-shape.js STREAK_GAP_MS). */
const STREAK_GAP_MS = 15 * MIN;
/** The margin is never below this, whatever the share. */
export const MIN_MARGIN_MINUTES = 15;

const areaOf = (task) => (task.category === 'personal' ? 'personal' : 'work');
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The windows of an input: as given, or (an input in the shape before day profiles) its weekday
 * hours from a day before now to the horizon, as the planner reads them.
 */
export function windowsOf(input) {
  return input.windows ?? windowsFromHours(input.settings, input.now - 24 * 60 * MIN, horizonEndOf(input.settings, input.now));
}

/** The sorted, disjoint `list` ([[s, e]]) less the sorted, disjoint `taken`. */
export function minus(list, taken) {
  const out = [];
  let j = 0;
  for (const [a, b] of list) {
    let s = a;
    while (j < taken.length && taken[j][1] <= s) j += 1;
    for (let k = j; k < taken.length && taken[k][0] < b; k++) {
      if (taken[k][0] > s) out.push([s, taken[k][0]]);
      s = Math.max(s, taken[k][1]);
    }
    if (s < b) out.push([s, b]);
  }
  return out;
}

/**
 * What a task's work may never use, merged: timed events, busy time (sleep, commute, travel), and
 * the pinned blocks of other tasks with their way there and back.
 */
function blockedFor(input, plan, task) {
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  const pins = plan.blocks.filter((b) => b.locked && b.task_id !== task.id).map((b) => {
    const { before, after } = travelOf(taskById.get(b.task_id));
    return [b.start_ts - before, b.end_ts + after];
  });
  return mergeIntervals([...input.events, ...(input.busy ?? [])].map((x) => [x.start_ts, x.end_ts]).concat(pins));
}

/**
 * Workable time of `task` in [from, to): its area list less what it may never use and what other
 * obligations were given (`taken`); each stretch starts on the grid, except one that starts at
 * `running` (now, with a block of the task in progress). → [[s, e]]
 */
function workable(input, plan, task, from, to, taken, areas, running = null) {
  const list = clipWindows(areas[areaOf(task)], from, to);
  return minus(minus(list, blockedFor(input, plan, task)), taken)
    .map(([s, e]) => [s === running ? s : ceilGrid(s), e]).filter(([s, e]) => s < e);
}

/**
 * Walk back from the end of `free` (a task's workable time up to its deadline) and take `need` ms,
 * as late as possible, in pieces the planner could place: each piece starts on the grid and is at
 * least `least` (the minimum block, or all there is to do when that is less), and no piece leaves a
 * remainder below it; with travel, the way there and back is kept free inside each stretch used;
 * with rules (`run` = the longest session, `rest` = the shortest break) no more than `run` is taken
 * without `rest` left free before it. A gap of a quarter hour ends a session, as it does for the
 * planner. A stretch that starts at `running` (now, while a block of the task is in progress) is
 * used from then on, however short. → { start (the earliest piece's start, or null when `need`
 * does not fit), short (ms not found), pieces: [[s, e]] }
 */
function walkBack(free, need, { before, after }, rules, running = null, least = 0) {
  const pieces = [];
  let left = need;
  let run = 0;
  let edge = Infinity; // the start of the last piece taken, going back
  for (let i = free.length - 1; i >= 0 && left > 0; i--) {
    // A block in progress goes on from now: no way there, no grid, no minimum.
    const now = free[i][0] === running;
    const lo = now ? running : ceilGrid(free[i][0] + before);
    let t = free[i][1] - after;
    if (edge - t >= STREAK_GAP_MS) run = 0;
    while (left > 0 && t > lo) {
      const smallest = now ? 0 : Math.min(least, left);
      if (rules && (run >= rules.run || rules.run - run < smallest)) {
        t -= rules.rest;
        run = 0;
        continue;
      }
      // As much as fits, the session allows and leaves no remainder below the minimum.
      let len = Math.min(left, rules ? rules.run - run : Infinity, t - lo);
      if (left - len > 0 && left - len < least) len = left - least;
      const s = Math.max(lo, floorGrid(t - len));
      len = Math.min(len, t - s);
      if (len <= 0 || len < smallest) break;
      pieces.push([s, s + len]);
      left -= len;
      run += len;
      edge = s;
      t = s;
    }
  }
  return { start: left > 0 ? null : pieces.at(-1)?.[0] ?? null, short: left, pieces };
}

/** What a walk took, with the way there and back around each stretch it used, as taken time. */
function takenBy(pieces, { before, after }) {
  return pieces.flatMap(([s, e]) => [[s - before, s], [s, e], [e, e + after]]).filter(([s, e]) => e > s);
}

/**
 * Work still to do at `now`, in ms (docs "Left"): the estimate less what is done, less the minutes of
 * a block of it in progress since work was last reported (countedFrom).
 */
export function leftAt(task, plan, now) {
  const from = countedFrom(task, now);
  const running = plan.blocks.filter((b) => b.task_id === task.id && b.start_ts <= now && b.end_ts > now)
    .reduce((sum, b) => sum + (now - Math.max(b.start_ts, from)), 0);
  return Math.max(0, leftOf(task) - running);
}

/**
 * The two walks of obligationsOf, for each open task with a date inside the horizon. Hard ones
 * first, then soft ones; in each group the one that may start latest first, then the latest
 * deadline (ties: the reverse of the planner's order), so that work due later that needs time
 * before an earlier date pushes the earlier one's start back, a task that may only start late keeps
 * the time it can use, and a soft date never takes time from a hard one. When that order leaves one
 * short that could be met (time both areas may use, taken by one that had other time), the one left
 * short is walked first in its group (`promoted`) as long as that leaves less short in all, hard
 * minutes before soft. `marginFor(task)` (Phase 11), where given, is each task's percent in place of
 * `marginPercent`: the margin it is worked out with, never the latest start; where it is larger, the
 * stated margin's first guess is kept beside it (`atStated`, `stated`: Map(id → ms)). → { order: [task], promoted: [id], left: Map(id → ms), margin: Map(id → ms),
 *   exact / margined: Map(id → { start, short, pieces, taken, first }) }
 */
export function walksOf(input, plan, { marginPercent = 25, marginFor } = {}) {
  const { now } = input;
  const horizon = horizonEndOf(input.settings, now);
  const areas = areaLists(windowsOf(input));
  const rules = input.shape ? { run: input.shape.focus.max * MIN, rest: input.shape.recovery.min * MIN } : null;
  const judged = input.tasks.filter((t) => t.deadline_ts != null && t.deadline_ts <= horizon);
  // The one that may start latest first (taking time back from its deadline, it leaves what can only
  // be used earlier to those that can use it), then the latest deadline, then the reverse of the
  // planner's order. With no earliest starts, simply latest deadline first.
  const fromOf = (t) => Math.max(now, t.earliest_start_ts ?? -Infinity);
  const walkOrder = (a, b) => fromOf(b) - fromOf(a) || hardOrder(b, a);
  const groups = [judged.filter(isHard).sort(walkOrder), judged.filter((t) => !isHard(t)).sort(walkOrder)];
  const left = new Map(judged.map((t) => [t.id, leftAt(t, plan, now)]));
  const percentOf = (t) => (marginFor ? marginFor(t) : marginPercent);
  const marginAt = (t, percent) => (left.get(t.id) > 0 ? ceilGrid(Math.max(MIN_MARGIN_MINUTES * MIN, (left.get(t.id) * percent) / 100)) : 0);
  const stated = new Map(judged.map((t) => [t.id, marginAt(t, marginPercent)]));
  const margin = new Map(judged.map((t) => [t.id, marginAt(t, percentOf(t))]));
  // A task with a block in progress may go on from now itself.
  const running = new Set(plan.blocks.filter((b) => b.start_ts <= now && b.end_ts > now).map((b) => b.task_id));
  const runningFrom = (t) => (running.has(t.id) ? now : null);
  const free = new Map(judged.map((t) => [t.id, workable(input, plan, t, fromOf(t), t.deadline_ts, [], areas, runningFrom(t))]));
  const walkAll = (order, needOf) => {
    let taken = [];
    const out = new Map();
    for (const task of order) {
      const own = minus(free.get(task.id), taken).map(([s, e]) => [s === runningFrom(task) ? s : ceilGrid(s), e]).filter(([s, e]) => s < e);
      const travel = travelOf(task);
      const walk = walkBack(own, needOf(task), travel, rules, runningFrom(task), Math.min((task.min_chunk_minutes ?? 0) * MIN, left.get(task.id)));
      const mine = takenBy(walk.pieces, travel);
      // The first moment it can be worked on: in the first stretch that holds its way there and back.
      const usable = own.find(([a, e]) => a === runningFrom(task) || ceilGrid(a + travel.before) < e - travel.after);
      out.set(task.id, { ...walk, taken: mine, first: usable ? (usable[0] === runningFrom(task) ? usable[0] : ceilGrid(usable[0] + travel.before)) : null });
      taken = mergeIntervals([...taken, ...mine]);
    }
    return out;
  };
  const exactNeed = (t) => left.get(t.id);
  const shortOf = (walks) => groups.map((g) => g.reduce((sum, t) => sum + walks.get(t.id).short, 0));
  const worse = (a, b) => a[0] > b[0] || (a[0] === b[0] && a[1] >= b[1]);
  const promoted = [];
  let order = groups.flat();
  let exact = walkAll(order, exactNeed);
  for (;;) {
    const behind = order.find((t) => exact.get(t.id).short > 0 && !promoted.includes(t.id));
    if (!behind) break;
    const tried = [...promoted, behind.id];
    const ordered = groups.flatMap((g) => [...tried.map((id) => g.find((t) => t.id === id)).filter(Boolean), ...g.filter((t) => !tried.includes(t.id))]);
    const again = walkAll(ordered, exactNeed);
    if (worse(shortOf(again), shortOf(exact))) break;
    promoted.push(behind.id);
    order = ordered;
    exact = again;
  }
  // The recommended start's first guess: each walked alone through what the rest of the plan leaves
  // (other tasks' blocks with their way there and back are busy), with the margin; null when the
  // margin does not fit (then as soon as it can be worked on). A margin larger than the stated one
  // (marginFor) is walked beside the stated one (`atStated`, its first guess the same way), so that the
  // reading can keep whichever starts earlier (review H1: a larger margin that does not fit, or a walk
  // that is not monotone in what it needs, must never make the start later).
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  const atStated = new Map();
  const gaps = new Map(judged.map((task) => {
    const others = mergeIntervals(plan.blocks.filter((b) => b.task_id !== task.id && taskById.has(b.task_id)).map((b) => {
      const { before, after } = travelOf(taskById.get(b.task_id));
      return [b.start_ts - before, b.end_ts + after];
    }));
    const own = minus(free.get(task.id), others).map(([s, e]) => [s === runningFrom(task) ? s : ceilGrid(s), e]).filter(([s, e]) => s < e);
    const least = Math.min((task.min_chunk_minutes ?? 0) * MIN, left.get(task.id));
    const walk = (need) => walkBack(own, need, travelOf(task), rules, runningFrom(task), least).start;
    if (margin.get(task.id) > stated.get(task.id)) atStated.set(task.id, walk(left.get(task.id) + stated.get(task.id)));
    return [task.id, walk(left.get(task.id) + margin.get(task.id))];
  }));
  return { order, promoted, left, margin, stated, exact, margined: walkAll(order, (t) => left.get(t.id) + margin.get(t.id)), free, gaps, atStated, running: runningFrom };
}

/** The most what-if plans one reading of the obligations makes to check its starts (one task each: well under a millisecond). */
export const CHECK_PLANS = 400;

/**
 * Whether `task` still makes its date when it is not started before `at`: the planner, run from
 * `at` with `task` alone (its blocks from `at` on kept as in any replan, no options), and with
 * `others` the blocks of every other task (with their way there and back) as busy time, the rest of
 * the plan followed. Met: its blocks from `at` to the date hold what is left.
 */
function makesIt(input, plan, task, at, { others = false } = {}) {
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  const busy = others ? plan.blocks.filter((b) => b.task_id !== task.id && taskById.has(b.task_id)).map((b) => {
    const { before, after } = travelOf(taskById.get(b.task_id));
    return { id: `rest-of-plan:${b.id}`, title: '', start_ts: b.start_ts - before, end_ts: b.end_ts + after };
  }).filter((x) => x.end_ts > at) : [];
  // The stored blocks as the next replan reads them, less the task's own before `at` (it was not
  // started before then), unless `at` is now and one of them is running: it has been started.
  // Other tasks' blocks that have ended still count for the breaks (with rules).
  const running = (b) => at === input.now && b.start_ts <= at && at < b.end_ts;
  const previous = plan.blocks.filter((b) => b.task_id !== task.id || b.start_ts >= at || running(b));
  const result = planSchedule({
    ...input, now: at, tasks: [task], events: [...input.events, ...busy], previous,
    ...(input.shape ? { previousShape: plan.shape ?? [], previousRelaxed: plan.relaxed ?? [], past: plan.past ?? input.past } : {}),
    blocksOnly: true, makeId: () => 'what-if',
  });
  return timeBefore(result.blocks, task.deadline_ts, at) >= leftAt(task, result, at);
}

/**
 * Whether `task`, not started before `at`, still makes its date with the rest of the plan followed
 * until then, by the whole planner: every other task's blocks from now to `at` are reported done at
 * `at`, and the stored plan is planned again from `at` (no options), as the next replan would.
 */
function makesItFollowed(input, plan, task, at) {
  const doneBy = (t) => plan.blocks.filter((b) => b.task_id === t.id).reduce((sum, b) => sum + Math.max(0, Math.min(b.end_ts, at) - Math.max(b.start_ts, input.now)), 0);
  const tasks = input.tasks.map((t) => {
    const ms = t.id === task.id ? 0 : doneBy(t);
    return ms > 0 ? { ...t, done_minutes: (t.done_minutes ?? 0) + ms / MIN, done_at: at } : t;
  });
  const running = (b) => at === input.now && b.start_ts <= at && at < b.end_ts;
  const result = planSchedule({
    ...input, now: at, tasks, previous: plan.blocks.filter((b) => b.task_id !== task.id || b.start_ts >= at || running(b)), fresh: false,
    ...(input.shape ? { previousShape: plan.shape, past: plan.past, previousRelaxed: plan.relaxed } : {}),
    blocksOnly: true, makeId: () => 'what-if',
  });
  const own = result.blocks.filter((b) => b.task_id === task.id);
  return timeBefore(own, task.deadline_ts, at) >= leftAt(task, result, at);
}

/**
 * The latest moment no later than `candidate`, among the grid points of `free` from now (and now
 * itself while a block of the task runs), from which `test` holds: `candidate` itself when it does,
 * else by halving between the first point (which must hold) and it. → the moment, or null when not
 * even the first holds
 */
function latestHolding(free, candidate, test, running) {
  const points = [];
  for (const [s, e] of free) for (let t = s === running ? s : ceilGrid(s); t < e && t <= candidate; t = t === running ? ceilGrid(t + 1) : t + GRID_MS) points.push(t);
  if (!points.length) return null;
  if (test(points.at(-1))) return points.at(-1);
  if (points.length === 1 || !test(points[0])) return null;
  let lo = 0;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (test(points[mid])) lo = mid;
    else hi = mid;
  }
  return points[lo];
}

/**
 * For each open task with a date, its latest and recommended start (docs/SCHEDULING.md §9), from the
 * planner's input and the stored plan. Pure: reads no clock. The exact walk (what is left) gives the
 * latest start; the one with the margin (`marginPercent` of what is left, at least 15 minutes, up to
 * the grid) the recommended start (walksOf). With rules, breaks as short as the planner's last rung
 * allows, each piece at least the minimum block. The walk is a first guess: each start is checked
 * with the planner (makesIt; whole-planner confirmation for the first rows shown, makesItFollowed)
 * within `checks` / `wholePlans` / `confirm`; a row past the budget carries `estimated: true`.
 * The answer follows the plan: one the plan meets is never `at_risk` or `behind` (when the walk gave
 * its time to another, its planned start is its latest and recommended start, `follows_plan`), and
 * one the plan misses always is. Where the plan holds a deadline issue for a task, its
 * `short_minutes` is the issue's `shortfall_minutes`, whatever the walk found.
 * `marginFor(task)` (Phase 11, a learned margin) never makes a start later (review H1): the rows are
 * read at the stated margin, and only where a larger margin moves the first guess earlier is the
 * reading made again with it; a row of that reading is kept only when its recommended start is earlier
 * than the stated one's, and then carries `margin_learned: true` (the margin it was worked out with
 * decided it); every other row is the stated reading's, `margin_minutes` the stated margin. A margin
 * from marginFor below the stated one is not used.
 * → [{ type, id, title, class, deadline_ts, deadline_kind, remaining_minutes, margin_minutes,
 *      latest_start, recommended_start, planned_start, planned_end, state, short_minutes, follows_plan?, estimated?, margin_learned? }]
 */
export function obligationsOf(input, plan, options = {}) {
  const walks = walksOf(input, plan, options);
  // The stated reading, from the same walks: each larger margin's first guess replaced by the stated one's.
  const statedWalks = { ...walks, margin: walks.stated, gaps: new Map([...walks.gaps].map(([id, g]) => [id, walks.atStated.has(id) ? walks.atStated.get(id) : g])), atStated: new Map() };
  const stated = readingOf(input, plan, options, statedWalks);
  if (!walks.atStated.size) return stated.rows;
  const moves = [...stated.guesses].some(([id, g]) => Math.min(g.latest, walks.gaps.get(id) ?? g.planned ?? g.first) < g.want);
  if (!moves) return stated.rows;
  const reading = readingOf(input, plan, options, walks);
  const learned = new Map(reading.rows.map((o) => [o.id, o]));
  return orderRows(stated.rows.map((o) => {
    const l = learned.get(o.id);
    return reading.larger.has(o.id) && l.recommended_start < o.recommended_start ? { ...l, margin_learned: true } : o;
  }));
}

const urgent = (o) => o.state === 'behind' || o.state === 'at_risk';
const rank = (o) => (urgent(o) ? 0 : o.state === 'later' ? 2 : 1);
/** The rows in the order they are said: urgent, then by recommended start (or date), then later ones. */
const orderRows = (list) => list.sort((a, b) => rank(a) - rank(b)
  || (rank(a) === 1 ? (a.recommended_start ?? a.deadline_ts) - (b.recommended_start ?? b.deadline_ts) : 0)
  || a.deadline_ts - b.deadline_ts || byId(a, b));

/**
 * One reading of obligationsOf from `walks` (walksOf with the same options). → { rows, guesses:
 * Map(id → { want, latest, planned, first }), the first guess of each recommended start and what it was
 * made from, larger: Set(id) of the tasks whose guess a margin larger than the stated one made earlier }
 */
function readingOf(input, plan, options, walks) {
  const { now } = input;
  const { left, margin, stated, exact, free, gaps, atStated, running } = walks;
  const guesses = new Map();
  const larger = new Set();
  // The plan's deadline issues, by task, with what each says the task is short: where the walk and
  // the plan disagree, the answer follows the plan, so every "N minutes short" is the issue's.
  const issues = new Map((plan.issues ?? []).filter((i) => i.kind === 'hard_deadline_miss' || i.kind === 'window_too_small').map((i) => [i.task_id, i.shortfall_minutes]));
  // Any issue of the plan for a task (no room, a pin in the way) also keeps it from being protected.
  const anyIssue = new Map((plan.issues ?? []).map((i) => [i.task_id, i.shortfall_minutes]));
  // What the plan leaves short of the date, in ms, as the planner counts it (plan-issues.js): what is
  // left less its blocks before the date since work was last reported.
  const unplacedOf = (task, own) => Math.max(0, leftOf(task) - timeBefore(own, task.deadline_ts, countedFrom(task, now)));
  // What a late task is short: the plan's deadline issue when it has one; else, for a task the plan
  // knows, what it leaves unplaced before the date (or, all placed, what its other issue says);
  // else what the walk found. Never "0 minutes short": under a minute is said as one.
  const shortOf = (task, own, walked) => {
    if (issues.has(task.id)) return Math.max(1, issues.get(task.id));
    if (plan.health?.[task.id] === undefined) return Math.max(1, Math.ceil(walked / MIN));
    const ms = unplacedOf(task, own);
    return Math.max(1, ms > 0 ? Math.ceil(ms / MIN) : anyIssue.get(task.id) ?? 1);
  };
  // Every start said is checked with the planner itself, one task at a time, while the budget lasts
  // (most urgent dates first); a row past it keeps the walk's guess and says it is an estimate.
  let budget = options.checks ?? CHECK_PLANS;
  const check = (task, at, how) => {
    budget -= 1;
    return makesIt(input, plan, task, at, how);
  };
  const byDate = input.tasks.filter((t) => t.deadline_ts != null).sort((a, b) => a.deadline_ts - b.deadline_ts || byId(a, b));
  const rows = byDate.map((task) => {
    const own = plan.blocks.filter((b) => b.task_id === task.id);
    const base = {
      type: 'task', id: task.id, title: task.title, class: classOf({ type: 'task', ...task }),
      deadline_ts: task.deadline_ts, deadline_kind: isHard(task) ? 'hard' : 'soft',
      remaining_minutes: Math.ceil((left.get(task.id) ?? leftAt(task, plan, now)) / MIN),
      // The margin used: a larger one (marginFor) only where it moved the first guess earlier, below.
      margin_minutes: ((atStated.has(task.id) ? stated : margin).get(task.id) ?? 0) / MIN,
      planned_start: own.length ? Math.min(...own.map((b) => b.start_ts)) : null,
      planned_end: own.length ? Math.max(...own.map((b) => b.end_ts)) : null,
    };
    if (!exact.has(task.id)) return { ...base, latest_start: null, recommended_start: null, state: 'later', short_minutes: 0 };
    if (left.get(task.id) === 0) return { ...base, latest_start: null, recommended_start: null, state: 'protected', short_minutes: 0 };
    const walked = exact.get(task.id);
    // Late: the plan says so (an issue for it, or it misses the date), or, for a task the plan knows,
    // it does not place every minute left before the date. A task the plan does not know yet (no plan,
    // or added since) is judged by the walk alone, and the answer is an estimate (unknownsOf).
    const late = issues.has(task.id) || (plan.health?.[task.id] !== undefined && (anyIssue.has(task.id) || unplacedOf(task, own) > 0));
    const covering = own.some((b) => b.start_ts <= now && b.end_ts > now);
    // When the plan meets the date, its own first block from now is a start it keeps.
    const ahead = own.filter((b) => b.end_ts > now);
    const planned = !late && ahead.length && timeBefore(ahead, task.deadline_ts, now) >= left.get(task.id) ? Math.max(now, Math.min(...ahead.map((b) => b.start_ts))) : null;
    const guess = walked.start ?? planned;
    if (guess === null) return { ...base, latest_start: null, recommended_start: null, state: 'behind', short_minutes: shortOf(task, own, walked.short) };
    const list = free.get(task.id);
    const from = running(task);
    // The latest start: the walk's, or earlier, until the planner alone makes the date from it.
    const checked = budget > 0;
    let latest = checked ? latestHolding(list, guess, (at) => check(task, at, { others: false }), from) : guess;
    if (latest === null) {
      if (planned === null) return { ...base, latest_start: null, recommended_start: null, state: 'behind', short_minutes: shortOf(task, own, Math.max(walked.short, MIN)) };
      latest = planned;
    }
    // The recommended start: with the margin, through what the rest of the plan leaves, never after
    // the latest; then earlier until the planner makes the date from it with the rest of the plan
    // followed (only for a date the plan meets: one it misses keeps the guess).
    const first = list.find(([a, e]) => a < e)?.[0] ?? latest;
    // Where the margin does not fit: the plan's own start when it meets the date, else the first moment.
    // A larger margin than the stated one is used only where its guess is earlier (review H1).
    const withMargin = gaps.get(task.id) ?? planned ?? first;
    const asStated = atStated.has(task.id) ? atStated.get(task.id) ?? planned ?? first : withMargin;
    if (withMargin < asStated) {
      larger.add(task.id);
      base.margin_minutes = margin.get(task.id) / MIN;
    }
    const want = Math.min(latest, withMargin, asStated);
    guesses.set(task.id, { want, latest, planned, first });
    let recommended = want;
    // With the rest of the plan held where it is, no start makes the date and the plan has no start of
    // its own from now (a block it counted has passed): the rest would have to move, which a replan
    // does. Start as soon as it can be worked on, said as an estimate until the whole planner confirms.
    let unsure = false;
    if (!late && budget > 0) {
      recommended = latestHolding(list, want, (at) => check(task, at, { others: true }), from) ?? planned;
      unsure = recommended === null;
      recommended ??= Math.min(first, latest);
    }
    const estimated = !checked || budget < 0 || unsure;
    const state = late ? 'at_risk' : recommended <= now && !covering ? 'due_to_start' : 'protected';
    const short = late ? shortOf(task, own, unplacedOf(task, own)) : 0;
    return {
      ...base, latest_start: latest, recommended_start: recommended, state, short_minutes: short,
      ...(walked.start === null ? { follows_plan: true } : {}), ...(estimated ? { estimated: true } : {}),
    };
  });
  const order = orderRows;
  // The first rows a reader sees (`confirm`) have their recommended start confirmed by the whole
  // planner with the rest of the plan followed, within `wholePlans` plans; every other recommended
  // start of a date the plan meets is the quick check's, said as "about" (`estimated`).
  let whole = options.wholePlans ?? WHOLE_PLANS;
  const shown = order(rows).filter((o) => o.state === 'protected' || o.state === 'due_to_start');
  for (const [i, o] of shown.entries()) {
    if (o.recommended_start === null || o.remaining_minutes === 0) continue;
    const task = input.tasks.find((t) => t.id === o.id);
    const test = (at) => {
      whole -= 1;
      return whole >= 0 && makesItFollowed(input, plan, task, at);
    };
    const confirmed = i < (options.confirm ?? Infinity) && whole > 0 ? latestHolding(free.get(o.id), o.recommended_start, test, running(task)) : null;
    if (confirmed === null || whole < 0) {
      o.estimated = true;
      continue;
    }
    delete o.estimated;
    o.recommended_start = confirmed;
    const covering = plan.blocks.some((b) => b.task_id === o.id && b.start_ts <= now && b.end_ts > now);
    if (confirmed <= now && !covering) o.state = 'due_to_start';
  }
  return { rows: order(rows), guesses, larger };
}

/** The most whole-planner what-ifs one reading makes to confirm recommended starts. */
export const WHOLE_PLANS = 8;

/** How many plans confirmLatest makes, at most, looking back from a latest start the whole planner does not accept (a halving search over 2^n − 1 grid steps). */
export const CONFIRM_BACK_PLANS = 6;
/** How far back that search reaches: 63 grid steps, under 16 hours. */
export const CONFIRM_BACK_STEPS = 2 ** CONFIRM_BACK_PLANS - 1;
/** How far forward confirmLatest looks when the task also meets its date from a step later (E1): 63 grid steps, at most six plans more. */
export const CONFIRM_FWD_STEPS = 63;

/**
 * The latest start of `task` as the whole planner finds it (the stored blocks as kept positions, no
 * options), from `at`, the quick check's; null when it is not confirmed. See confirmLatestWhy.
 */
export function confirmLatest(input, plan, task, at, budget = { plans: Infinity }) {
  return confirmLatestWhy(input, plan, task, at, budget).at;
}

/**
 * The latest start of `task` as the whole planner finds it (the stored blocks as kept positions, no
 * options), from `at`, the quick check's, and why (E1). → { at, why }:
 * - `confirmed`, `at` a moment from which the task, not started before it, meets its date, and not
 *   started before a grid step later does not: `at` itself (two plans); when it also meets from a step
 *   later, the latest such step up to CONFIRM_FWD_STEPS later and no later than the date less what is
 *   left, found by halving (at most six plans more); when it does not meet from `at` (the rest of the
 *   plan needs that time too), the latest start up to CONFIRM_BACK_STEPS earlier, after now, from
 *   which it does (at most CONFIRM_BACK_PLANS plans more).
 * - `now`, `at` the first grid step after now: no step back meets it, every step from now on was
 *   tried, and the stored plan meets the date with the task startable now (its block running): now
 *   keeps it. `firm` (review M4): true when, from that step, it does not meet its date even with the
 *   other tasks' blocks let go (but for pins and what has begun), so nothing later fits however the
 *   rest moves (one plan more); false when it would, or when the budget has no plan left to ask.
 * - with `at: null`: `holds` (`forward: false`: it meets from `at`, and nothing later was asked: one
 *   plan), `later_also_meets` (it meets from past the forward search's reach), `none_back`
 *   (nothing meets it) or `out_of_plans` (`budget.plans`, shared by the calls of one reading and spent
 *   here, ran out): the walk's guess stands, unconfirmed.
 * Pure but for the budget.
 */
export function confirmLatestWhy(input, plan, task, at, budget = { plans: Infinity }, { forward = true } = {}) {
  // `released`: the other tasks' blocks are not kept where they are, but for pins and what has begun.
  const meets = (from, released = false) => {
    if (budget.plans <= 0) throw OUT_OF_PLANS;
    budget.plans -= 1;
    const tasks = input.tasks.map((t) => (t.id === task.id ? { ...t, earliest_start_ts: Math.max(t.earliest_start_ts ?? from, from) } : t));
    const kept = (b) => (b.task_id === task.id ? b.start_ts >= from : !released || b.locked || b.start_ts < input.now);
    const result = planSchedule({
      ...input, tasks, previous: plan.blocks.filter(kept), options: false, makeId: () => 'what-if',
      ...(input.shape ? { previousShape: plan.shape ?? [], previousRelaxed: plan.relaxed ?? [], past: plan.past ?? input.past } : {}),
    });
    return !result.issues.some((i) => i.task_id === task.id && MISSES.has(i.kind));
  };
  try {
    if (meets(at)) {
      if (!forward) return { at: null, why: 'holds' };
      if (!meets(at + GRID_MS)) return { at, why: 'confirmed' };
      // The latest step that still meets it, by halving: a later start never meets more. The search
      // reaches one step past its bound; ending there, the true moment is beyond it (unconfirmed).
      const bound = Math.max(1, Math.min(CONFIRM_FWD_STEPS, Math.floor((task.deadline_ts - leftOf(task) - at) / GRID_MS)));
      let lo = 1;
      let hi = bound + 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (meets(at + mid * GRID_MS)) lo = mid;
        else hi = mid - 1;
      }
      return lo > bound ? { at: null, why: 'later_also_meets' } : { at: at + lo * GRID_MS, why: 'confirmed' };
    }
    // The fewest steps back from which it meets its date (an earlier start never meets less).
    let found = null;
    let lo = 1;
    // Only steps after now are tried: now itself is never a moment to name, it is the answer `now` below.
    const reach = Math.ceil((at - input.now) / GRID_MS) - 1;
    let hi = Math.min(CONFIRM_BACK_STEPS, reach);
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (meets(at - mid * GRID_MS)) {
        found = mid;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    if (found !== null) return { at: at - found * GRID_MS, why: 'confirmed' };
    // Every grid step from now on fails; now itself was not tried. The stored plan, made with the
    // task startable now, meets it: the first grid step after now is the last call's moment.
    const storedMeets = !(plan.issues ?? []).some((i) => i.task_id === task.id && MISSES.has(i.kind));
    if (reach > CONFIRM_BACK_STEPS || !storedMeets) return { at: null, why: 'none_back' };
    // "Any later and it does not fit" only when it holds however the rest of the plan moves (review M4).
    const first = ceilGrid(input.now + 1);
    let firm = false;
    try {
      firm = !meets(first, true);
    } catch (e) {
      if (e !== OUT_OF_PLANS) throw e;
    }
    return { at: first, why: 'now', firm };
  } catch (e) {
    if (e !== OUT_OF_PLANS) throw e;
    return { at: null, why: 'out_of_plans' };
  }
}
const MISSES = new Set(['hard_deadline_miss', 'window_too_small']);
/** Thrown inside confirmLatest when its budget of plans is spent: the answer is then unconfirmed. */
const OUT_OF_PLANS = Symbol('out of plans');
