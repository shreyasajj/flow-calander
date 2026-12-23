// Whether now is free, until when, and how much of today is open — pure, like plan.js: reads no
// clock and touches no database (docs/SCHEDULING.md §9 "Freedom"). Reads the planner's input, the
// stored plan and the obligations (obligations.js) worked out from them.
import { areaLists, mergeIntervals } from './plan.js';
import { travelOf } from './plan-shape.js';
import { classOf, isOwed, leftAt, windowsOf, minus } from './obligations.js';

const MIN = 60 * 1000;
/** The kinds of boundary, in the order a tie is broken. */
const KINDS = ['event', 'pin', 'obligation', 'planned', 'work_hours', 'sleep'];
const TRAVEL = new Set(['travel', 'commute']);

const covers = (x, at) => x.start_ts <= at && at < x.end_ts;
const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** Fixed work windows (area work, not discretionary), merged: [[s, e]]. */
const fixedWork = (input) => mergeIntervals(windowsOf(input).filter((w) => w.area === 'work' && !w.discretionary).map((w) => [w.start_ts, w.end_ts]));

/** The recovery row of the plan's shape covering `at`, or null. */
export function breakAt(plan, at) {
  return (plan.shape ?? []).find((r) => r.kind === 'recovery' && covers(r, at)) ?? null;
}

/** The travel row of the plan's shape, or busy travel or commute, covering `at`; or null. */
export function travelBefore(input, plan, at) {
  return (input.busy ?? []).find((x) => TRAVEL.has(x.type) && covers(x, at))
    ?? (plan?.shape ?? []).find((r) => r.kind === 'travel' && covers(r, at)) ?? null;
}

/**
 * What the moment `at` is: 'event' | 'travel' | 'sleep' | 'work_hours' | 'own_time', the first that
 * applies in that order. work_hours: inside a window of area work that is not discretionary.
 * Everything else, in a window or not, is the owner's own time. `plan` (optional) adds the travel
 * rows of its shape.
 */
export function contextAt(input, at, plan = null) {
  if (input.events.some((e) => covers(e, at))) return 'event';
  if (travelBefore(input, plan, at)) return 'travel';
  if ((input.busy ?? []).some((x) => x.type === 'sleep' && covers(x, at))) return 'sleep';
  if (fixedWork(input).some(([s, e]) => s <= at && at < e)) return 'work_hours';
  return 'own_time';
}

/** The way there before an event: the busy travel of that event that ends at its start, in ms. */
export const eventTravel = (input, event) => (input.busy ?? []).filter((x) => x.type === 'travel' && x.event_id === event.id && x.end_ts === event.start_ts)
  .reduce((ms, x) => Math.max(ms, x.end_ts - x.start_ts), 0);

/**
 * Coming boundaries after `now`, in time order (ties: event, pin, obligation, work_hours, sleep;
 * then id): [{ at, kind, id?, title?, firm, leave? }]. event: its start less the way there (`leave:
 * true` when there is one; already on the way, its start). pin: a pinned block's start less its
 * task's way there. obligation: the recommended start of each obligation the plan meets (firm: hard;
 * one it misses is in the caution, and its start is not a moment the plan keeps), except the task
 * `except`. planned: the start of each planned block of a task with a date (hard or soft; firm: hard),
 * where the plan works on it, except the task `except` and the blocks running now. work_hours: the
 * start of each fixed work window. sleep: each bedtime.
 */
export function boundaries(input, plan, obligations, { except } = {}) {
  const { now } = input;
  const out = [];
  const leaving = (start, before) => (before > 0 && start - before > now ? { at: start - before, leave: true } : { at: start });
  for (const e of input.events) {
    if (e.start_ts > now) out.push({ ...leaving(e.start_ts, eventTravel(input, e)), kind: 'event', id: e.id, title: e.title, firm: true });
  }
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  for (const b of plan.blocks) {
    if (b.locked && b.start_ts > now) out.push({ ...leaving(b.start_ts, travelOf(taskById.get(b.task_id)).before), kind: 'pin', id: b.id, title: taskById.get(b.task_id)?.title ?? null, firm: true });
  }
  for (const o of obligations) {
    if (o.id !== except && o.state === 'protected' && o.recommended_start !== null && o.recommended_start > now) out.push({ at: o.recommended_start, kind: 'obligation', id: o.id, title: o.title, firm: o.deadline_kind === 'hard' });
  }
  for (const b of plan.blocks) {
    const task = taskById.get(b.task_id);
    if (task?.deadline_ts != null && b.task_id !== except && !b.locked && b.start_ts > now) out.push({ at: b.start_ts, kind: 'planned', id: task.id, title: task.title, firm: task.deadline_kind === 'hard' });
  }
  for (const [s] of fixedWork(input)) if (s > now) out.push({ at: s, kind: 'work_hours', firm: true });
  for (const x of input.busy ?? []) if (x.type === 'sleep' && x.start_ts > now) out.push({ at: x.start_ts, kind: 'sleep', firm: true });
  return out.sort((a, b) => a.at - b.at || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || byId(a.id ?? '', b.id ?? ''));
}

/**
 * Whether `task` can be worked on at `at`: inside its area list, not in an event, busy time or
 * another task's pin (with its way there and back), its earliest start passed and its date not
 * (with `overdue`, a date that has passed does not stop it: work late is still work to do).
 */
export function workableAt(input, plan, task, at, { overdue = false } = {}) {
  if ((task.earliest_start_ts ?? -Infinity) > at || (!overdue && (task.deadline_ts ?? Infinity) <= at)) return false;
  const area = task.category === 'personal' ? 'personal' : 'work';
  if (!areaLists(windowsOf(input))[area].some(([s, e]) => s <= at && at < e)) return false;
  if ([...input.events, ...(input.busy ?? [])].some((x) => covers(x, at))) return false;
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  return !plan.blocks.some((b) => {
    if (!b.locked || b.task_id === task.id) return false;
    const { before, after } = travelOf(taskById.get(b.task_id));
    return b.start_ts - before <= at && at < b.end_ts + after;
  });
}

/** Why the moment is not the owner's: what covers it and when that ends. */
function notOwn(input, plan, context) {
  const { now } = input;
  if (context === 'event') {
    const e = input.events.filter((x) => covers(x, now)).sort((a, b) => b.end_ts - a.end_ts)[0];
    return { kind: 'event', id: e.id, title: e.title, at: e.end_ts, firm: true };
  }
  if (context === 'travel') {
    const row = travelBefore(input, plan, now);
    const id = row.event_id ?? row.task_id ?? null;
    const title = row.event_id ? input.events.find((e) => e.id === row.event_id)?.title ?? null : input.tasks.find((t) => t.id === row.task_id)?.title ?? null;
    return { kind: 'travel', ...(id ? { id, title } : {}), at: row.end_ts, firm: true };
  }
  if (context === 'sleep') return { kind: 'sleep', at: input.busy.find((x) => x.type === 'sleep' && covers(x, now)).end_ts, firm: true };
  return { kind: 'work_hours', at: fixedWork(input).find(([s, e]) => s <= now && now < e)[1], firm: true };
}

/**
 * → { free, context, until, because, caution, open_minutes_today, flexible_minutes_today } as in
 * GET /api/today. Free means: the moment is the owner's own time, no block of the plan with work
 * left is running now (because: `block`, until its session ends), and nothing owed that could be
 * worked on now is due to start, at risk or behind. `until`: the first boundary (null when not free
 * or there is none); `because`: that boundary, or why it is not free. `caution`: hard obligations
 * the plan cannot meet, most urgent first, at most three, whatever `free` says. Open time: from now
 * to `dayEnd`, minutes of personal and discretionary windows outside fixed work hours with no event,
 * busy time, block or shape row in them. Flexible time: the minutes of blocks there whose task is
 * not owed and not pinned.
 */
export function freedomOf(input, plan, obligations, { dayEnd }) {
  const { now } = input;
  const context = contextAt(input, now, plan);
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  const urgent = (o) => o.state === 'behind' || o.state === 'at_risk';
  const caution = obligations.filter((o) => o.deadline_kind === 'hard' && urgent(o)).slice(0, 3)
    .map((o) => ({ task_id: o.id, title: o.title, short_minutes: o.short_minutes, deadline_ts: o.deadline_ts }));

  // Today's own time: personal and discretionary windows outside fixed work hours.
  const work = fixedWork(input);
  const own = minus(mergeIntervals(windowsOf(input).filter((w) => w.area === 'personal' || w.discretionary)
    .map((w) => [Math.max(w.start_ts, now), Math.min(w.end_ts, dayEnd)]).filter(([s, e]) => s < e)), work);
  const taken = mergeIntervals([...input.events, ...(input.busy ?? []), ...plan.blocks, ...(plan.shape ?? [])].map((x) => [x.start_ts, x.end_ts]));
  const open = minus(own, taken);
  const flexible = mergeIntervals(plan.blocks.filter((b) => !b.locked && taskById.has(b.task_id) && !isOwed(classOf({ type: 'task', ...taskById.get(b.task_id) })))
    .map((b) => [b.start_ts, b.end_ts]));
  const minutesOf = (list) => Math.floor(list.reduce((sum, [s, e]) => sum + e - s, 0) / MIN);
  const today = { caution, open_minutes_today: minutesOf(open), flexible_minutes_today: minutesOf(minus(own, minus(own, flexible))) };

  if (context !== 'own_time') return { free: false, context, until: null, because: notOwn(input, plan, context), ...today };
  // A focus session holding its time is not free, also when its task has nothing left: until its until.
  const held = input.session && input.session.until > now ? taskById.get(input.session.task_id) : null;
  if (held) return { free: false, context, until: null, because: { kind: 'block', id: held.id, title: held.title, at: input.session.until, firm: true }, ...today };
  // A block of the plan running now is not free time, whatever it is for: until its session ends.
  const running = plan.blocks.find((b) => covers(b, now) && taskById.has(b.task_id) && leftAt(taskById.get(b.task_id), plan, now) > 0);
  if (running) {
    const task = taskById.get(running.task_id);
    let end = running.end_ts;
    for (const b of [...plan.blocks].sort((a, c) => a.start_ts - c.start_ts)) if (b.task_id === running.task_id && b.start_ts === end) end = b.end_ts;
    return { free: false, context, until: null, because: { kind: 'block', id: task.id, title: task.title, at: end, firm: Boolean(running.locked) || task.deadline_ts != null }, ...today };
  }
  // Owed and due now: the one with the earliest latest start (behind first, by deadline).
  const due = obligations.filter((o) => (urgent(o) || o.state === 'due_to_start') && workableAt(input, plan, taskById.get(o.id), now))
    .sort((a, b) => (a.latest_start ?? -Infinity) - (b.latest_start ?? -Infinity) || a.deadline_ts - b.deadline_ts)[0];
  if (due) {
    return { free: false, context, until: null, because: { kind: 'obligation', id: due.id, title: due.title, at: due.recommended_start ?? now, firm: due.deadline_kind === 'hard' }, ...today };
  }
  const next = boundaries(input, plan, obligations)[0] ?? null;
  return { free: true, context, until: next?.at ?? null, because: next, ...today };
}
