// What does not fit, why, and what would fix it — pure, like plan.js, and imports nothing else.
// Every option is checked by planning again with that one change, from the plan that offers it.
import { dayWindows, mergeIntervals, subtractBusy, taskOrder, GRID_MS } from './plan.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
/** Only the first issues carry options: each option costs a plan. */
export const ISSUES_WITH_OPTIONS = 3;
const MAX_REASONS = 5;
const DEADLINE_KINDS = new Set(['hard_deadline_miss', 'window_too_small']);

const ceilGrid = (t) => Math.ceil(t / GRID_MS) * GRID_MS;
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** A task with a deadline it must meet. */
export const isHard = (t) => t.deadline_ts != null && t.deadline_kind === 'hard';
/** Work still to plan, in ms: the estimate less what is already done, never below zero. */
export const leftOf = (t) => Math.max(0, t.duration_minutes - (t.done_minutes ?? 0)) * MIN;
/** Time of `blocks` before `deadline`, in ms; a block across it counts up to it. */
export const timeBefore = (blocks, deadline) => blocks.reduce((sum, b) => sum + Math.max(0, Math.min(b.end_ts, deadline) - b.start_ts), 0);

/** Time of the sorted, disjoint `list` ([[s, e]]) inside [s, e), in ms. */
function within(list, s, e) {
  let sum = 0;
  for (const [a, b] of list) sum += Math.max(0, Math.min(b, e) - Math.max(a, s));
  return sum;
}
const ownBlocks = (blocks, taskId) => blocks.filter((b) => b.task_id === taskId);
/** Whether a task falls short of what it must do: its hard deadline, or (any task) its estimate. */
function falls(task, { blocks, health }) {
  return isHard(task) ? timeBefore(ownBlocks(blocks, task.id), task.deadline_ts) < leftOf(task) : health[task.id].unscheduledMinutes > 0;
}
/** Whether a task with a deadline of either kind misses it. */
const late = (task, { blocks }) => task.deadline_ts != null && timeBefore(ownBlocks(blocks, task.id), task.deadline_ts) < leftOf(task);
const reasonMinutes = (ms) => Math.max(1, Math.round(ms / MIN));
const hoursOf = (settings, task) => settings[task.category === 'personal' ? 'personalHours' : 'workHours'];

/** Free time inside `windows` that no event and no block of the plan uses, in ms. */
function unusedIn(windows, events, blocks) {
  const busy = mergeIntervals([...events, ...blocks].map((x) => [x.start_ts, x.end_ts]));
  return windows.reduce((sum, [a, b]) => sum + subtractBusy(a, b, busy).reduce((s, f) => s + f.end - f.start, 0), 0);
}

/**
 * The problems of a plan, in a fixed order: hard deadlines that are missed (by deadline, then task
 * id), pinned blocks under an event (by start), then other work that has no room (in pass order).
 * → [{ kind, task, from, to, shortfall (ms), block?, clashes? }]
 */
function detect({ tasks, events, settings, now }, { blocks, health }) {
  const startFrom = ceilGrid(now);
  const found = [];
  const deadlines = tasks.filter(isHard).sort((a, b) => a.deadline_ts - b.deadline_ts || byText(a.id, b.id));
  for (const task of deadlines) {
    const placed = timeBefore(ownBlocks(blocks, task.id), task.deadline_ts);
    const shortfall = leftOf(task) - placed;
    if (shortfall <= 0) continue;
    // With the free time it could not use, it would fit: only the minimum block keeps it out.
    const from = Math.max(startFrom, ceilGrid(task.earliest_start_ts ?? startFrom));
    const unused = task.deadline_ts > from ? unusedIn(dayWindows(hoursOf(settings, task), from, task.deadline_ts), events, blocks) : 0;
    found.push({ kind: unused >= shortfall ? 'window_too_small' : 'hard_deadline_miss', task, shortfall, from, to: task.deadline_ts });
  }
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  for (const block of blocks.filter((b) => b.locked).sort((a, b) => a.start_ts - b.start_ts || byText(a.id, b.id))) {
    const clashes = events.filter((e) => e.start_ts < block.end_ts && block.start_ts < e.end_ts);
    if (!clashes.length) continue;
    const covered = within(mergeIntervals(clashes.map((e) => [e.start_ts, e.end_ts])), block.start_ts, block.end_ts);
    found.push({ kind: 'locked_conflict', task: taskById.get(block.task_id), block, clashes, shortfall: covered, from: block.start_ts, to: block.end_ts });
  }
  for (const task of tasks.filter((t) => !isHard(t)).sort(taskOrder)) {
    if (health[task.id].unscheduledMinutes <= 0) continue;
    const from = Math.max(startFrom, ceilGrid(task.earliest_start_ts ?? startFrom));
    found.push({ kind: 'no_room_in_horizon', task, shortfall: health[task.id].unscheduledMinutes * MIN, from, to: now + settings.horizonDays * DAY });
  }
  return found;
}

/**
 * What is in the way of `problem`, largest first, at most five: events, other tasks' blocks and the
 * time outside the task's hours inside its window; the time it lacks even with the whole window
 * (too_late); and free time it could not use (fragments). → { because, available (ms) }
 */
function reasons({ tasks, events, settings }, { blocks }, problem) {
  const { kind, task, from, to } = problem;
  if (kind === 'locked_conflict') {
    const because = problem.clashes.map((e) => ({ type: 'event', id: e.id, title: e.title, ms: within([[e.start_ts, e.end_ts]], from, to) }));
    return { because, available: to - from - problem.shortfall };
  }
  const span = Math.max(0, to - from);
  const windows = span ? dayWindows(hoursOf(settings, task), from, to) : [];
  const inHours = within(windows, from, to);
  const because = [];
  for (const e of events) {
    const ms = windows.reduce((sum, [a, b]) => sum + within([[e.start_ts, e.end_ts]], a, b), 0);
    if (ms > 0) because.push({ type: 'event', id: e.id, title: e.title, ms });
  }
  const byOther = new Map();
  for (const b of blocks) {
    if (b.task_id === task.id) continue;
    const ms = windows.reduce((sum, [a, z]) => sum + within([[b.start_ts, b.end_ts]], a, z), 0);
    if (ms > 0) byOther.set(b.task_id, (byOther.get(b.task_id) ?? 0) + ms);
  }
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  for (const [id, ms] of byOther) because.push({ type: 'task', id, title: taskById.get(id).title, ms });
  if (span - inHours > 0) because.push({ type: 'outside_hours', ms: span - inHours });
  if (leftOf(task) > span) because.push({ type: 'too_late', ms: leftOf(task) - span });
  const unused = unusedIn(windows, events, blocks);
  if (unused > 0) because.push({ type: 'fragments', ms: unused });
  const eventTime = mergeIntervals(events.map((e) => [e.start_ts, e.end_ts]));
  return { because, available: inHours - windows.reduce((sum, [a, b]) => sum + within(eventTime, a, b), 0) };
}

/**
 * Changes that would remove `problem`, each tried with `trial` (the planner run on the changed
 * input, from the plan just made) and listed only when the task then falls short no more.
 */
function options(input, result, problem, because, trial) {
  const { kind, task } = problem;
  if (kind === 'locked_conflict') return [{ action: 'unlock', block_id: problem.block.id }];
  const withTask = (changed) => input.tasks.map((t) => (t.id === task.id ? changed : t));
  const fixes = (tasks) => !falls(tasks.find((t) => t.id === task.id), trial({ ...input, tasks }));
  const found = [];
  const own = ownBlocks(result.blocks, task.id);
  const deadline = DEADLINE_KINDS.has(kind);

  if (deadline && result.health[task.id].unscheduledMinutes === 0) {
    const to = Math.max(...own.map((b) => b.end_ts));
    if (fixes(withTask({ ...task, deadline_ts: to }))) found.push({ action: 'extend_deadline', to });
  }
  const fit = deadline ? timeBefore(own, task.deadline_ts) : leftOf(task) - result.health[task.id].unscheduledMinutes * MIN;
  const fit15 = Math.floor(fit / (15 * MIN)) * 15;
  if (fit15 >= 15) {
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
      const after = trial({ ...input, tasks });
      // Never at the price of making that task late when it is not.
      const harmless = late(other, result) || !late(other, after);
      if (harmless && !falls(task, after)) found.push({ action: 'defer_task', task_id: other.id, until: task.deadline_ts, frees_minutes: entry.minutes });
    }
  }
  return found;
}

/**
 * The issues of a planned `result` ({ blocks with rows, health }) for `input`: kind, task,
 * shortfall, window, reasons, and for the first ISSUES_WITH_OPTIONS issues options checked with
 * `trial(changedInput) → { blocks, health }`.
 */
export function findIssues(input, result, trial) {
  return detect(input, result).map((problem, index) => {
    const { because, available } = reasons(input, result, problem);
    const listed = because
      .map(({ ms, ...b }) => ({ ...b, minutes: reasonMinutes(ms) }))
      .sort((a, b) => b.minutes - a.minutes || byText(a.type, b.type) || byText(a.id ?? '', b.id ?? ''))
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
    issue.options = index < ISSUES_WITH_OPTIONS ? options(input, result, problem, listed, trial) : [];
    return issue;
  });
}
