// What finished work teaches about how long work takes (docs/superpowers/plans/2026-12-18-phase-11.md,
// Task 2): one thing is learned, the margin Flow allows before a date when it works out a recommended
// start, per project and per kind of activity. Pure: no clock, no database. An observation is derived
// from a finished task and its sessions, never stored; the evidence of a group is the median of its
// newest twelve; the margin moves in steps of 25 points, up when the evidence reaches a higher step and
// down only when it is a full step lower. It never rewrites an estimate, sizes no block and moves no
// last call. The sentences are made from the stored fields alone.
import { q, list } from './words.js';
import { dayOf } from './day-windows.js';

/** The newest this many finished tasks of a group decide. */
export const WINDOW = 12;
/** Fewer than this many is no evidence. */
export const MIN_OBSERVED = 5;
/** A margin moves in steps of this many points. */
export const STEP = 25;
/** The most margin learned: three times the work left before a date. */
export const MAX_PERCENT = 200;
/** An observation needs at least this many minutes run. */
export const LEAST_MINUTES = 5;

/** The kinds of activity (profile.js CONTEXTS) as a sentence names them. */
export const CONTEXT_NAMES = {
  work_computer: 'computer work', personal_computer: 'your own computer work', admin: 'admin work', household: 'work at home', exercise: 'exercise',
  errand: 'errands', social: 'time with others', travel: 'travel', eating: 'meals', rest: 'rest',
};

const byStart = (a, b) => a.started_at - b.started_at || a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * What a finished task teaches, or null (the seven rules of "An observation"). `sessions`: every
 * session of the task. `before`: the start of the owner's day being worked out (finished before it).
 * `since`: the latest Forget that covers the task (finished at or before it teaches nothing).
 * `whole` (M1): whether every counted minute must have run in sessions (the task's done_minutes equal
 * to their sum); true by default.
 * → { task_id, ratio_x100, minutes, estimate, completed_at } | null
 */
export function observationOf(task, sessions, { before, since = 0, whole = true }) {
  if (task.status !== 'done' || task.completed_at == null) return null;
  const c = task.completed_at;
  if (c >= before || c <= since) return null;
  const kept = sessions.filter((s) => s.ended_how !== 'abandoned').sort(byStart);
  if (!kept.length) return null;
  const [first] = kept;
  if (first.estimate_minutes == null || first.estimate_minutes <= 0 || first.done_before_minutes !== 0) return null;
  const minutes = kept.reduce((sum, s) => sum + (s.counted_minutes ?? 0), 0);
  if (whole && (task.done_minutes ?? 0) !== minutes) return null;
  if (minutes < LEAST_MINUTES) return null;
  // A session never ended by the owner, at its first end or after going on by itself: the owner
  // probably left, and how long the work took is not known (Decision 8; review L2).
  if (sessions.some((s) => s.ended_how === 'lapsed')) return null;
  return { task_id: task.id, ratio_x100: Math.round((100 * minutes) / first.estimate_minutes), minutes, estimate: first.estimate_minutes, completed_at: c };
}

/** The groups a task feeds, as it is now: its project and its kind of activity. → [[scope, key]] */
export function groupsOf(task) {
  return [...(task.project_id ? [['project', task.project_id]] : []), ...(task.context ? [['context', task.context]] : [])];
}

/** The step of a median: whole steps of what ran over, between 0 and MAX_PERCENT. */
export const stepOf = (median) => Math.min(MAX_PERCENT, Math.max(0, Math.floor((median - 100) / STEP) * STEP));

/**
 * The evidence of one group's observations: the newest WINDOW by completed_at (then task id), their
 * median (of an even count, the mean of the two middle values, rounded) and its step; null with fewer
 * than MIN_OBSERVED. → { observed, median_x100, step } | null
 */
export function evidenceOf(observations) {
  const newest = [...observations].sort((a, b) => b.completed_at - a.completed_at || (a.task_id < b.task_id ? 1 : a.task_id > b.task_id ? -1 : 0)).slice(0, WINDOW);
  if (newest.length < MIN_OBSERVED) return null;
  const values = newest.map((o) => o.ratio_x100).sort((a, b) => a - b);
  const mid = values.length >> 1;
  const median = values.length % 2 ? values[mid] : Math.round((values[mid - 1] + values[mid]) / 2);
  return { observed: newest.length, median_x100: median, step: stepOf(median) };
}

/**
 * The margin after a working-out, from the one in force (`current`, 0 with no row): a rise when the
 * evidence reaches a higher step; a fall only when the evidence is a full step lower than what is in
 * force (the dead band); otherwise as it is.
 */
export function nextPercent(current, evidence) {
  if (!evidence) return current;
  if (evidence.step > current) return evidence.step;
  if (evidence.median_x100 - 100 <= current - STEP) return evidence.step;
  return current;
}

/**
 * The margin a task's recommended start is worked out with: the owner's (`margin`) when learning is
 * off; else the larger of it and its project's learned percent when the project has evidence, else its
 * kind's. `rows`: the learned rows. → { percent, learned: the row that decided it, only when above `margin`, or null }
 */
export function percentFor(task, rows, { enabled, margin }) {
  if (!enabled) return { percent: margin, learned: null };
  const find = (scope, key) => rows.find((r) => r.scope === scope && r.key === key && r.observed >= MIN_OBSERVED);
  const row = (task.project_id ? find('project', task.project_id) : undefined) ?? (task.context ? find('context', task.context) : undefined);
  if (!row || row.percent <= margin) return { percent: margin, learned: null };
  return { percent: row.percent, learned: row };
}

// ---------- the words ----------

/** 95 to 104: "about what was estimated"; below 95 "less than estimated"; else "about 1.5 times their estimates". */
export function timesWords(median) {
  if (median < 95) return 'less than estimated';
  if (median < 105) return 'about what was estimated';
  return `about ${Math.round(median / 10) / 10} times their estimates`;
}

/** A group as a sentence names it: a project quoted, a kind of activity plainly. */
export const groupName = ({ scope, key, name }) => (scope === 'project' ? q(name) : CONTEXT_NAMES[key] ?? key);

/** "its last 6 finished tasks" (a project) or "the last 6 finished tasks of that kind". */
const lastTasks = (change) => (change.scope === 'project' ? `its last ${change.observed} finished tasks` : `the last ${change.observed} finished tasks of that kind`);

/** One change of a night's working-out: { scope, key, name, from, to, observed, median_x100 }. */
export function changeWords(change) {
  const group = groupName(change);
  const took = `${lastTasks(change)} took ${timesWords(change.median_x100)}`;
  if (change.to > change.from) return `More time before a date for ${group}: ${took}.`;
  if (change.to > 0) return `Less time before a date for ${group}: ${took}.`;
  return `No extra time before a date for ${group} any more: ${took}.`;
}

/** The line of a night's working-out: the first change, then " And 2 more." */
export function adjustSummary(changes) {
  const more = changes.length - 1;
  return `${changeWords(changes[0])}${more ? ` And ${more} more.` : ''}`;
}

/** The line of a Forget: one group (and the kinds cleared with a project, review M3), or everything (`group` null). */
export function resetWords(group, kinds = []) {
  return group ? `Cleared what was learned for ${list([group, ...kinds].map(groupName))}.` : 'Cleared everything learned about how long work takes.';
}

/** After a project's Clear, the kinds in force that stay because other work taught them too (review M3). */
export function stayWords(kinds) {
  return `More time before a date stays for ${list(kinds.map(groupName))}: it was learned from other work too.`;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/**
 * "Monday 14 December": the owner's day `ts` is in (the rollover decides, in the planning zone, the
 * process's), with the year when it is not the year of the owner's day `now` (review L7). No date
 * formatter is made per row: Today reads one per dated task.
 */
export const dayName = (ts, { rollover = 0, now = ts } = {}) => {
  const day = dayOf(ts, rollover);
  const [y, m, d] = day.split('-').map(Number);
  const year = day.slice(0, 4) === dayOf(now, rollover).slice(0, 4) ? '' : ` ${y}`;
  return `${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d} ${MONTHS[m - 1]}${year}`;
};

/**
 * Why a start is earlier, on its row and for "why", from the stored row alone ({ scope, key, name,
 * percent, observed, median_x100, changed_at }): its figures are those of the day it was set, whatever
 * tasks exist now. `when` = { rollover, now } names that day as the owner's (dayName).
 */
export function learnedWords(row, when = {}) {
  const group = row.scope === 'project' ? `in ${q(row.name)}` : `of ${groupName(row)}`;
  return `Flow allows ${row.percent}% more time here: when this was set on ${dayName(row.changed_at, when)}, the last ${row.observed} finished tasks ${group} had taken ${timesWords(row.median_x100)}.`;
}

/** Kinds of activity whose name is plural ("errands have run"). */
const PLURAL = new Set(['errand', 'eating']);

/**
 * The short form under a row whose start a learned margin made earlier, from the stored row alone:
 * "Earlier because work in ‘Flow app’ has run about 1.5 times over." (a row in force has a median of
 * at least 1.25 times).
 */
export function shortWords(row) {
  const what = row.scope === 'project' ? `work in ${q(row.name)} has` : `${groupName(row)} ${PLURAL.has(row.key) ? 'have' : 'has'}`;
  return `Earlier because ${what} run about ${Math.round(row.median_x100 / 10) / 10} times over.`;
}

/** The brief's line on the day of a change: more time, or less extra time, before a date. */
export function briefWords(change) {
  return `From today Flow allows ${change.to > change.from ? 'more' : 'less extra'} time before a date for ${groupName(change)}.`;
}
