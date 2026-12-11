// What kind of thing each record is, and when everything with a date must be started — pure, like
// plan.js: reads no clock and touches no database (docs/SCHEDULING.md §9).
import { GRID_MS, areaLists, clipWindows, hardOrder, horizonEndOf, mergeIntervals, windowsFromHours } from './plan.js';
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
 * as late as possible: each piece starts on the grid; with travel, the way there and back is kept
 * free inside each stretch used; with rules (`run` = the longest session, `rest` = the shortest
 * break) no more than `run` is taken without `rest` left free before it. A gap of a quarter hour
 * ends a session, as it does for the planner. A stretch that starts at `running` (now, while a block
 * of the task is in progress) is used from then on. → { start (the earliest piece's start, or null
 * when `need` does not fit), short (ms not found), pieces: [[s, e]] }
 */
function walkBack(free, need, { before, after }, rules, running = null) {
  const pieces = [];
  let left = need;
  let run = 0;
  let edge = Infinity; // the start of the last piece taken, going back
  for (let i = free.length - 1; i >= 0 && left > 0; i--) {
    // A block in progress goes on from now: no way there, no grid.
    const lo = free[i][0] === running ? running : ceilGrid(free[i][0] + before);
    let t = free[i][1] - after;
    if (edge - t >= STREAK_GAP_MS) run = 0;
    while (left > 0 && t > lo) {
      if (rules && run >= rules.run) {
        t -= rules.rest;
        run = 0;
        continue;
      }
      const want = Math.min(left, rules ? rules.run - run : Infinity);
      const s = Math.max(lo, floorGrid(t - want));
      if (s >= t) break;
      const len = Math.min(want, t - s);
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
 * minutes before soft. → { order: [task], promoted: [id], left: Map(id → ms), margin: Map(id → ms),
 *   exact / margined: Map(id → { start, short, pieces, taken, first }) }
 */
export function walksOf(input, plan, { marginPercent = 25 } = {}) {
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
  const margin = new Map(judged.map((t) => [t.id, left.get(t.id) > 0 ? ceilGrid(Math.max(MIN_MARGIN_MINUTES * MIN, (left.get(t.id) * marginPercent) / 100)) : 0]));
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
      const walk = walkBack(own, needOf(task), travel, rules, runningFrom(task));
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
  return { order, promoted, left, margin, exact, margined: walkAll(order, (t) => left.get(t.id) + margin.get(t.id)) };
}

/**
 * For each open task with a date, its latest and recommended start (docs/SCHEDULING.md §9), from the
 * planner's input and the stored plan. Pure: reads no clock. The exact walk (what is left) gives the
 * latest start; the one with the margin (`marginPercent` of what is left, at least 15 minutes, up to
 * the grid) the recommended start (walksOf). With rules, breaks as short as the planner's last rung
 * allows; no transitions, no minimum block, no target: the walk is never stricter than the planner.
 * The answer follows the plan: one the plan meets is never `at_risk` or `behind` (when the walk gave
 * its time to another, its planned start is its latest and recommended start, `follows_plan`), and
 * one the plan misses always is. Where the plan holds a deadline issue for a task, its
 * `short_minutes` is the issue's `shortfall_minutes`, whatever the walk found.
 * → [{ type, id, title, class, deadline_ts, deadline_kind, remaining_minutes, margin_minutes,
 *      latest_start, recommended_start, planned_start, planned_end, state, short_minutes, follows_plan? }]
 */
export function obligationsOf(input, plan, options = {}) {
  const { now } = input;
  const { left, margin, exact, margined } = walksOf(input, plan, options);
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
  const rows = input.tasks.filter((t) => t.deadline_ts != null).map((task) => {
    const own = plan.blocks.filter((b) => b.task_id === task.id);
    const base = {
      type: 'task', id: task.id, title: task.title, class: classOf({ type: 'task', ...task }),
      deadline_ts: task.deadline_ts, deadline_kind: isHard(task) ? 'hard' : 'soft',
      remaining_minutes: Math.ceil((left.get(task.id) ?? leftAt(task, plan, now)) / MIN), margin_minutes: (margin.get(task.id) ?? 0) / MIN,
      planned_start: own.length ? Math.min(...own.map((b) => b.start_ts)) : null,
      planned_end: own.length ? Math.max(...own.map((b) => b.end_ts)) : null,
    };
    if (!exact.has(task.id)) return { ...base, latest_start: null, recommended_start: null, state: 'later', short_minutes: 0 };
    if (left.get(task.id) === 0) return { ...base, latest_start: null, recommended_start: null, state: 'protected', short_minutes: 0 };
    const latest = exact.get(task.id);
    // Late: the plan says so (an issue for it, or it misses the date), or, for a task the plan knows,
    // it does not place every minute left before the date. A task the plan does not know yet (no plan,
    // or added since) is judged by the walk alone, and the answer is an estimate (unknownsOf).
    const late = issues.has(task.id) || (plan.health?.[task.id] !== undefined && (anyIssue.has(task.id) || unplacedOf(task, own) > 0));
    if (latest.start === null) {
      // The answer follows the plan: when the plan meets the date (its blocks from now hold what is
      // left) the walk only gave the time to another one first; start by the plan's own start.
      const ahead = own.filter((b) => b.end_ts > now);
      if (!late && timeBefore(ahead, task.deadline_ts, now) >= left.get(task.id)) {
        const start = Math.max(now, Math.min(...ahead.map((b) => b.start_ts)));
        return { ...base, latest_start: start, recommended_start: start, state: 'protected', short_minutes: 0, follows_plan: true };
      }
      return { ...base, latest_start: null, recommended_start: null, state: 'behind', short_minutes: shortOf(task, own, latest.short) };
    }
    const m = margined.get(task.id);
    // Never after the latest start; never before the first moment it can be worked on ("now").
    const recommended = Math.min(latest.start, m.start ?? m.first ?? latest.start);
    const covering = own.some((b) => b.start_ts <= now && b.end_ts > now);
    const state = late ? 'at_risk' : recommended <= now && !covering ? 'due_to_start' : 'protected';
    return { ...base, latest_start: latest.start, recommended_start: recommended, state, short_minutes: late ? shortOf(task, own, unplacedOf(task, own)) : 0 };
  });
  const urgent = (o) => o.state === 'behind' || o.state === 'at_risk';
  const rank = (o) => (urgent(o) ? 0 : o.state === 'later' ? 2 : 1);
  return rows.sort((a, b) => rank(a) - rank(b)
    || (rank(a) === 1 ? (a.recommended_start ?? a.deadline_ts) - (b.recommended_start ?? b.deadline_ts) : 0)
    || a.deadline_ts - b.deadline_ts || byId(a, b));
}
