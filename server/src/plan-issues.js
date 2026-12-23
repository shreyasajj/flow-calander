// What does not fit, why, and what would fix it — pure, like plan.js; imports only plan.js and plan-shape.js.
// Every option is checked by planning again with that one change, from the plan that offers it.
import { clipWindows, mergeIntervals, subtractBusy, taskOrder, horizonEndOf, firstEndingAfter, localAt, GRID_MS } from './plan.js';
import { travelOf, streaksOf } from './plan-shape.js';

const MIN = 60 * 1000;
/** Only the first issues carry options: each option costs a plan. */
export const ISSUES_WITH_OPTIONS = 3;
const MAX_REASONS = 5;
const DEADLINE_KINDS = new Set(['hard_deadline_miss', 'window_too_small']);
/** The kinds of hard busy time, in the order their reasons are built. */
const BUSY_TYPES = ['sleep', 'travel', 'commute'];

const ceilGrid = (t) => Math.ceil(t / GRID_MS) * GRID_MS;
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** A task with a deadline it must meet. */
export const isHard = (t) => t.deadline_ts != null && t.deadline_kind === 'hard';
/** Work still to plan, in ms: the estimate less what is already done, never below zero. */
export const leftOf = (t) => Math.max(0, t.duration_minutes - (t.done_minutes ?? 0)) * MIN;
/**
 * Where a task's planned time starts to count: when its `done_minutes` was last changed (`done_at`,
 * down to the minute, as `done_minutes` counts), or now if that is later. `done_minutes` is what
 * was done up to then; time in a block in progress after it is taken as being worked. So a block
 * in progress counts from its start, until work is reported during it, and from that report on
 * afterwards; a task with no `done_at` counts every block from its start.
 */
export const countedFrom = (task, now) => Math.min(task.done_at == null ? -Infinity : Math.floor(task.done_at / MIN) * MIN, now);
/**
 * Time of `blocks` before `deadline` and from `from` on (countedFrom), in ms; a block across either
 * edge counts up to it.
 */
export const timeBefore = (blocks, deadline, from = -Infinity) => blocks.reduce((sum, b) => sum + Math.max(0, Math.min(b.end_ts, deadline) - Math.max(b.start_ts, from)), 0);

/** Time of the sorted, disjoint `list` ([[s, e]]) inside [s, e), in ms. */
function within(list, s, e) {
  let sum = 0;
  for (let i = firstEndingAfter(list, s); i < list.length && list[i][0] < e; i++) sum += Math.min(list[i][1], e) - Math.max(list[i][0], s);
  return sum;
}
const ownBlocks = (blocks, taskId) => blocks.filter((b) => b.task_id === taskId);
/** Whether a hard deadline lies inside the planning horizon: one after it is not judged yet. */
const judged = (task, { settings, now }) => isHard(task) && task.deadline_ts <= horizonEndOf(settings, now);
/** Whether a task falls short of what it must do: its hard deadline inside the horizon, or (any task) its estimate. */
function falls(task, input, { blocks, health }) {
  return judged(task, input) ? timeBefore(ownBlocks(blocks, task.id), task.deadline_ts, countedFrom(task, input.now)) < leftOf(task) : health[task.id].unscheduledMinutes > 0;
}
/** Whether a task with a deadline of either kind misses it. */
const late = (task, now, { blocks }) => task.deadline_ts != null && timeBefore(ownBlocks(blocks, task.id), task.deadline_ts, countedFrom(task, now)) < leftOf(task);
const reasonMinutes = (ms) => Math.max(1, Math.round(ms / MIN));
/** The windows a task may use (its area list, plan.js areaLists) inside [from, to). */
const windowsOf = ({ areas }, task, from, to) => clipWindows(areas[task.category === 'personal' ? 'personal' : 'work'], from, to);
const overlaps = (x, s, e) => x.start_ts < e && s < x.end_ts;

/** The blocks of a plan with their tasks' way there and back: the time each keeps from others. */
function withTravel(tasks, blocks) {
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  return blocks.map((b) => {
    const { before, after } = travelOf(taskById.get(b.task_id));
    return { start_ts: b.start_ts - before, end_ts: b.end_ts + after };
  });
}

/** Free time inside `windows` less the merged list `taken`, in ms. */
function unusedIn(windows, taken) {
  return windows.reduce((sum, [a, b]) => sum + subtractBusy(a, b, taken).reduce((s, f) => s + f.end - f.start, 0), 0);
}

/**
 * What every issue of one plan reads, merged once: events and hard busy time (`hard`); those with
 * every block and its way there and back (`taken`: what no other work may use); busy time by type;
 * the blocks in start order.
 */
function lists(input, { blocks }) {
  const { tasks, events, busy } = input;
  const spans = (list) => mergeIntervals(list.map((x) => [x.start_ts, x.end_ts]));
  return {
    hard: spans([...events, ...busy]),
    taken: spans([...events, ...busy, ...withTravel(tasks, blocks)]),
    byType: new Map(BUSY_TYPES.map((type) => [type, spans(busy.filter((x) => x.type === type))])),
    sorted: [...blocks].sort((a, b) => a.start_ts - b.start_ts),
  };
}

/**
 * The problems of a plan, in a fixed order: hard deadlines inside the horizon that are missed (by
 * deadline, then task id), pinned blocks under an event or in hard busy time (by start), then other work that has no
 * room (in pass order), which includes work due after the horizon that is not planned yet.
 * → [{ kind, task, from, to, shortfall (ms), block?, clashes? }]
 */
function detect(input, { blocks, health }, { taken }) {
  const { tasks, events, settings, now, busy } = input;
  const startFrom = ceilGrid(now);
  const horizonEnd = horizonEndOf(settings, now);
  const found = [];
  const deadlines = tasks.filter((t) => judged(t, input)).sort((a, b) => a.deadline_ts - b.deadline_ts || byText(a.id, b.id));
  for (const task of deadlines) {
    const placed = timeBefore(ownBlocks(blocks, task.id), task.deadline_ts, countedFrom(task, now));
    const shortfall = leftOf(task) - placed;
    if (shortfall <= 0) continue;
    // With the free time it could not use, it would fit: only the minimum block keeps it out.
    const from = Math.max(startFrom, ceilGrid(task.earliest_start_ts ?? startFrom));
    const unused = task.deadline_ts > from ? unusedIn(windowsOf(input, task, from, task.deadline_ts), taken) : 0;
    found.push({ kind: unused >= shortfall ? 'window_too_small' : 'hard_deadline_miss', task, shortfall, from, to: task.deadline_ts });
  }
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  for (const block of blocks.filter((b) => b.locked).sort((a, b) => a.start_ts - b.start_ts || byText(a.id, b.id))) {
    // A pin under an event or in hard busy time (sleep, travel, commute) stays where it is, and is reported.
    const clashes = events.filter((e) => overlaps(e, block.start_ts, block.end_ts));
    const busyClashes = busy.filter((x) => overlaps(x, block.start_ts, block.end_ts));
    if (!clashes.length && !busyClashes.length) continue;
    const covered = within(mergeIntervals([...clashes, ...busyClashes].map((e) => [e.start_ts, e.end_ts])), block.start_ts, block.end_ts);
    found.push({ kind: 'locked_conflict', task: taskById.get(block.task_id), block, clashes, busyClashes, shortfall: covered, from: block.start_ts, to: block.end_ts });
  }
  for (const task of tasks.filter((t) => !judged(t, input)).sort(taskOrder)) {
    if (health[task.id].unscheduledMinutes <= 0) continue;
    const from = Math.max(startFrom, ceilGrid(task.earliest_start_ts ?? startFrom));
    found.push({ kind: 'no_room_in_horizon', task, shortfall: health[task.id].unscheduledMinutes * MIN, from, to: horizonEnd });
  }
  return found;
}

/**
 * What is in the way of `problem`, largest first, at most five: events, hard busy time by type
 * (sleep, travel, commute), other tasks' blocks and the time outside the task's hours inside its window; the time it lacks even with the whole window
 * (too_late); and free time it could not use (fragments; for a soft personal task under a target,
 * kept_free: what the target holds back); with rules, for a missed deadline, the shortest breaks
 * after sessions that no rung of the ladder may shorten further (breaks). → { because, available (ms) }
 */
function reasons(input, { blocks }, problem, { hard, taken, byType, sorted }) {
  const { tasks, events } = input;
  const { kind, task, from, to } = problem;
  // Hard busy time counts by type: the merged time of that type inside the given spans.
  const busyReasons = (merged, spans) => BUSY_TYPES.flatMap((type) => {
    const ms = spans.reduce((sum, [a, b]) => sum + within(merged(type), a, b), 0);
    return ms > 0 ? [{ type, ms }] : [];
  });
  if (kind === 'locked_conflict') {
    const because = problem.clashes.map((e) => ({ type: 'event', id: e.id, title: e.title, ms: within([[e.start_ts, e.end_ts]], from, to) }));
    because.push(...busyReasons((type) => mergeIntervals(problem.busyClashes.filter((x) => x.type === type).map((x) => [x.start_ts, x.end_ts])), [[from, to]]));
    return { because, available: to - from - problem.shortfall };
  }
  const span = Math.max(0, to - from);
  const windows = span ? windowsOf(input, task, from, to) : [];
  const inHours = within(windows, from, to);
  const because = [];
  for (const e of events) {
    const ms = within(windows, e.start_ts, e.end_ts);
    if (ms > 0) because.push({ type: 'event', id: e.id, title: e.title, ms });
  }
  because.push(...busyReasons((type) => byType.get(type), windows));
  // Other tasks' blocks inside the windows (only those that overlap [from, to) can be).
  const byOther = new Map();
  for (const b of sorted) {
    if (b.start_ts >= to) break;
    if (b.end_ts <= from || b.task_id === task.id) continue;
    const ms = within(windows, b.start_ts, b.end_ts);
    if (ms > 0) byOther.set(b.task_id, (byOther.get(b.task_id) ?? 0) + ms);
  }
  const taskById = byOther.size ? new Map(tasks.map((t) => [t.id, t])) : null;
  for (const [id, ms] of byOther) because.push({ type: 'task', id, title: taskById.get(id).title, ms });
  if (span - inHours > 0) because.push({ type: 'outside_hours', ms: span - inHours });
  if (leftOf(task) > span) because.push({ type: 'too_late', ms: leftOf(task) - span });
  const unused = unusedIn(windows, taken);
  // With a target, free time a soft personal task could not use is time the target keeps free.
  const kept = input.days && task.category === 'personal' && !isHard(task);
  if (unused > 0) because.push({ type: kept ? 'kept_free' : 'fragments', ms: unused });
  // With rules: the shortest break after each session of at least the minimum, inside the window.
  if (input.shape && DEADLINE_KINDS.has(kind)) {
    const held = streaksOf([...input.past, ...blocks].sort((a, b) => a.start_ts - b.start_ts))
      .filter((s) => s.end - s.start >= input.shape.min)
      .map((s) => [s.end, s.end + input.shape.recoveryMin]);
    const ms = windows.reduce((sum, [a, b]) => sum + within(mergeIntervals(held), a, b), 0);
    if (ms > 0) because.push({ type: 'breaks', ms });
  }
  return { because, available: inHours - windows.reduce((sum, [a, b]) => sum + within(hard, a, b), 0) };
}

/**
 * Whether no task but `taskId` is worse off in `after` than in `result`: none that meets its
 * deadline (of either kind) misses it, and none has less planned.
 */
function harmless(input, result, after, taskId) {
  return input.tasks.every((t) => t.id === taskId || ((late(t, input.now, result) || !late(t, input.now, after))
    && after.health[t.id].unscheduledMinutes <= result.health[t.id].unscheduledMinutes));
}

/** The most extra hours an option may offer on one day. */
const MAX_EXTRA_MINUTES = 180;
/** The most plans an add_window option may cost one issue. */
const EXTRA_TRIALS = 3;

/**
 * The days on which working longer could meet `problem`, latest first: for each window of the
 * task's area that ends after now and after the task may start, and before its deadline, the time
 * right after it, as long as it may run: to the deadline, to MAX_EXTRA_MINUTES, up to the first event,
 * busy time (so never the night), pinned block with its way there and back, time already in the
 * task's own hours, or the other area's fixed hours (personal time is never taken out of work
 * hours, nor work out of personal ones). Edges are read on the local clock of the date the extra time starts on, as a
 * window of that date is (day-windows.js). → [{ day, start_minute, area, from, most (minutes, on the grid) }]
 */
function extraDays(input, result, problem, { hard }) {
  const { task, from } = problem;
  const area = task.category === 'personal' ? 'personal' : 'work';
  const list = input.areas[area];
  const other = input.fixed[area === 'work' ? 'personal' : 'work'];
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  const pins = mergeIntervals(withTravel(input.tasks, result.blocks.filter((b) => b.locked && taskById.has(b.task_id))).map((b) => [b.start_ts, b.end_ts]));
  const days = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const start = list[i][1];
    if (start < Math.max(from, input.now)) break;
    const t = new Date(start);
    if (start >= task.deadline_ts || t.getSeconds() || t.getMilliseconds()) continue;
    const [y, m, d] = [t.getFullYear(), t.getMonth(), t.getDate()];
    const startMinute = t.getHours() * 60 + t.getMinutes();
    let most = 0;
    for (let minutes = 15; minutes <= MAX_EXTRA_MINUTES; minutes += 15) {
      const end = localAt(y, m, d, startMinute + minutes);
      // Within the date (a window of one date ends by its midnight: POST /api/day/:day/windows).
      if (end > task.deadline_ts || end - start > MAX_EXTRA_MINUTES * MIN || startMinute + minutes > 24 * 60) break;
      if (within(hard, start, end) || within(pins, start, end) || within(list, start, end) || within(other, start, end)) break;
      most = minutes;
    }
    if (most) days.push({ day: `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`, start_minute: startMinute, area, from: start, most, at: (minutes) => localAt(y, m, d, startMinute + minutes) });
  }
  return days;
}

/**
 * Working longer on one day: the extra time right after a window of the task's area, on the latest
 * day it may be added (extraDays), sized so that the plan made with it meets the deadline. The first
 * try is the shortfall (up to the grid); when the task is still short after it (a longer day needs
 * its breaks too, a block its minimum), the time it still lacks is added and tried again, while the
 * day allows; then the day before. At most EXTRA_TRIALS plans. `tryWith(window)` → the minutes the
 * task is still short with that window added, or null when another task is worse off.
 * → the option { day, start_minute, end_minute, area, minutes } or null
 */
function extraHours(input, result, problem, merged, tryWith) {
  let trials = 0;
  for (const day of extraDays(input, result, problem, merged)) {
    let minutes = Math.min(day.most, Math.max(15, Math.ceil(problem.shortfall / GRID_MS) * 15));
    while (trials < EXTRA_TRIALS) {
      trials += 1;
      const short = tryWith({ start_ts: day.from, end_ts: day.at(minutes), area: day.area });
      if (short === 0) return { day: day.day, start_minute: day.start_minute, end_minute: day.start_minute + minutes, area: day.area, minutes };
      const more = short === null ? day.most : Math.min(day.most, minutes + Math.ceil(short / GRID_MS) * 15);
      if (more <= minutes) break;
      minutes = more;
    }
    if (trials >= EXTRA_TRIALS) break;
  }
  return null;
}

/**
 * Changes that would remove `problem`, each tried with `trial` (the planner run on the changed
 * input, from the plan just made) and listed only when the task then falls short no more and no
 * other task is worse off for it. Working longer on one day (add_window) comes last, for a deadline
 * the task's hours keep it from, sized by planning with it (extraHours): at most EXTRA_TRIALS plans.
 */
function options(input, result, problem, because, trial, merged) {
  const { kind, task } = problem;
  if (kind === 'locked_conflict') return [{ action: 'unlock', block_id: problem.block.id }];
  const withTask = (changed) => input.tasks.map((t) => (t.id === task.id ? changed : t));
  // Checked on the plan the replan keeps, then on the plan it makes once a kept position that
  // costs a hard deadline is let go (plan.js keptCostsNothing): the option holds on both or is not offered.
  const fixes = (tasks, changes = {}) => {
    const holds = (after) => !falls(tasks.find((t) => t.id === task.id), input, after) && harmless(input, result, after, task.id);
    const after = trial({ ...input, ...changes, tasks });
    return holds(after) && holds(after.replanned());
  };
  // How much the task is still short, in ms, with one more window, in the plan taking it makes
  // (trial.withWindow); null when another task is worse off for it.
  const shortWith = (window) => {
    const after = trial.withWindow(window);
    if (!harmless(input, result, after, task.id)) return null;
    return leftOf(task) - timeBefore(ownBlocks(after.blocks, task.id), task.deadline_ts, countedFrom(task, input.now));
  };
  const found = [];
  const own = ownBlocks(result.blocks, task.id);
  const deadline = DEADLINE_KINDS.has(kind);

  if (deadline && result.health[task.id].unscheduledMinutes === 0) {
    const to = Math.max(...own.map((b) => b.end_ts));
    if (fixes(withTask({ ...task, deadline_ts: to }))) found.push({ action: 'extend_deadline', to });
  }
  const fit = deadline ? timeBefore(own, task.deadline_ts, countedFrom(task, input.now)) : leftOf(task) - result.health[task.id].unscheduledMinutes * MIN;
  const fit15 = Math.floor(fit / (15 * MIN)) * 15;
  // Work due after the horizon is planned as the horizon moves on: there is nothing to cut.
  const beyond = task.deadline_ts != null && task.deadline_ts > horizonEndOf(input.settings, input.now);
  if (fit15 >= 15 && !beyond) {
    const minutes = (task.done_minutes ?? 0) + fit15;
    if (fixes(withTask({ ...task, duration_minutes: minutes, min_chunk_minutes: Math.min(task.min_chunk_minutes, minutes) }))) {
      found.push({ action: 'reduce_estimate', minutes });
    }
  }
  if (kind === 'window_too_small' && fixes(withTask({ ...task, min_chunk_minutes: 15 }))) found.push({ action: 'reduce_min_chunk', minutes: 15 });
  if (deadline) {
    for (const entry of because.filter((b) => b.type === 'task').slice(0, 2)) {
      const other = input.tasks.find((t) => t.id === entry.id);
      const tasks = input.tasks.map((t) => (t.id === other.id ? { ...t, earliest_start_ts: task.deadline_ts } : t));
      // Never at the price of making that task (or any other) late when it is not, or of planning less of it.
      if (fixes(tasks)) found.push({ action: 'defer_task', task_id: other.id, until: task.deadline_ts, frees_minutes: entry.minutes });
    }
  }
  const extra = deadline && because.some((b) => b.type === 'outside_hours') ? extraHours(input, result, problem, merged, shortWith) : null;
  if (extra) found.push({ action: 'add_window', ...extra });
  return found;
}

/**
 * The issues of a planned `result` ({ blocks with rows, health }) for `input`: kind, task,
 * shortfall, window, reasons, and for the first ISSUES_WITH_OPTIONS issues options checked with
 * `trial(changedInput) → { blocks, health, replanned() → { blocks, health } }`; without a `trial`
 * (null) no issue lists an option.
 */
export function findIssues(input, result, trial) {
  const merged = lists(input, result);
  return detect(input, result, merged).map((problem, index) => {
    const { because, available } = reasons(input, result, problem, merged);
    const listed = because
      .map(({ ms, ...b }) => ({ ...b, minutes: reasonMinutes(ms) }))
      // Time the target keeps free is always said, first: the other reasons follow, largest first.
      .sort((a, b) => (b.type === 'kept_free') - (a.type === 'kept_free') || b.minutes - a.minutes || byText(a.type, b.type) || byText(a.id ?? '', b.id ?? ''))
      .slice(0, MAX_REASONS);
    const issue = { kind: problem.kind, task_id: problem.task.id };
    if (problem.block) issue.block_id = problem.block.id;
    issue.shortfall_minutes = Math.round(problem.shortfall / MIN);
    issue.window = {
      from: problem.from,
      to: problem.to,
      available_minutes: Math.round(available / MIN),
      required_minutes: Math.round((problem.block ? problem.to - problem.from : leftOf(problem.task)) / MIN),
    };
    issue.because = listed;
    issue.options = trial && index < ISSUES_WITH_OPTIONS ? options(input, result, problem, listed, trial, merged) : [];
    return issue;
  });
}
