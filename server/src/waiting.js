// What waits (docs/superpowers/plans/2026-12-16-phase-8.md, Phase 8b, section B): a task waits on a
// person while `waiting_on` holds text, and on a task while `after_task_id` names a task that is open.
// Either is "a wait in force". Derived from the open tasks alone, never stored as released, and never
// ended by the clock: waitingOf takes no time. A task on a circle of after_task_id waits on no task
// (rule 4), so two rows pointing at each other can never keep work out of the plan for ever.
// Also: the check of a new link (chainRefusal), the four columns after a request (waitFields), the
// view every route returns (waitView), and every sentence said about waiting. Pure: reads no clock,
// touches no database; imports only words.js and briefing.js's q.
import { dayWords, list } from './words.js';
import { q } from './briefing.js';

const DAY = 24 * 60 * 60 * 1000;
/** The longest chain of open tasks a new link is followed along. */
export const CHAIN_MAX = 50;
/** The longest "waiting on", after trimming. */
export const WAITING_ON_MAX = 120;
/** A follow-up is at most this many days ahead. */
export const FOLLOW_UP_AHEAD_DAYS = 366;
/** A task's wait as a reply names it: these columns, all optional in a request. */
export const WAIT_COLUMNS = ['waiting_on', 'waiting_since', 'follow_up_ts', 'after_task_id'];

const OPEN = new Set(['todo', 'in_progress']);
const isOpen = (t) => OPEN.has(t.status);
const hasText = (v) => typeof v === 'string' && v.trim() !== '';

/** A request refused at one field: `fields` says which and why (the route answers 400 with it). */
export class WaitError extends Error {
  constructor(field, word) {
    super(`Invalid ${field.replace(/_/g, ' ')}`);
    this.name = 'WaitError';
    this.code = 'invalid_request';
    this.fields = { [field]: word };
  }
}

/** The ids of open tasks on a circle of after_task_id among open tasks (a task naming itself is one). */
export function circularOf(openTasks) {
  const byId = new Map(openTasks.filter(isOpen).map((t) => [t.id, t]));
  const on = new Set();
  const seen = new Set();
  for (const start of byId.keys()) {
    const path = [];
    const index = new Map();
    let id = start;
    while (id != null && byId.has(id) && !seen.has(id)) {
      index.set(id, path.length);
      path.push(id);
      seen.add(id);
      id = byId.get(id).after_task_id;
    }
    if (index.has(id)) for (const x of path.slice(index.get(id))) on.add(x);
  }
  return on;
}

/**
 * Every open task with a wait in force (rules 1 and 4), from the open tasks alone: no clock, nothing
 * else read. → Map(id → { on, after: { id, title } | null, since, follow_up_ts })
 */
export function waitingOf(openTasks) {
  const open = openTasks.filter(isOpen);
  const byId = new Map(open.map((t) => [t.id, t]));
  const circle = circularOf(open);
  const out = new Map();
  for (const t of open) {
    const on = hasText(t.waiting_on) ? t.waiting_on : null;
    const awaited = t.after_task_id != null && !circle.has(t.id) ? byId.get(t.after_task_id) : undefined;
    if (!on && !awaited) continue;
    out.set(t.id, { on, after: awaited ? { id: awaited.id, title: awaited.title } : null, since: t.waiting_since ?? null, follow_up_ts: on ? t.follow_up_ts ?? null : null });
  }
  return out;
}

/**
 * Why `taskId` may not be put after `afterId` (rule 4), or null: 'invalid' (not an id, no such task),
 * 'closed' (done), 'circular' (itself, or its chain of open tasks leads back to it), 'too_long' (a
 * chain of more than CHAIN_MAX open tasks). `tasks`: anything with get(id) → row (a Map, or reads by
 * primary key: at most CHAIN_MAX + 1 of them).
 */
export function chainRefusal(tasks, taskId, afterId) {
  if (afterId == null) return null;
  if (typeof afterId !== 'string') return 'invalid';
  if (afterId === taskId) return 'circular';
  let at = tasks.get(afterId);
  if (!at) return 'invalid';
  if (!isOpen(at)) return 'closed';
  const seen = new Set([at.id]);
  for (let count = 1; at.after_task_id != null; count++) {
    if (at.after_task_id === taskId) return 'circular';
    // An older circle the task is not on: the chain ends there.
    if (seen.has(at.after_task_id)) return null;
    if (count >= CHAIN_MAX) return 'too_long';
    const next = tasks.get(at.after_task_id);
    if (!next || !isOpen(next)) return null;
    seen.add(next.id);
    at = next;
  }
  return null;
}

/**
 * The four columns after a request (the table of section D): a field the body does not name keeps its
 * value, and a value sent as stored is kept unchecked (a page saving its form again); clearing
 * waiting_on clears the follow-up; waiting_since is `now` when the first wait begins and null when the
 * last ends, never read from the body. `existing`: the row (or { id } for a task being made); `tasks`:
 * get(id) for the check of after_task_id. Throws WaitError.
 * → { waiting_on, waiting_since, follow_up_ts, after_task_id }
 */
export function waitFields(existing, body, now, tasks = new Map()) {
  const was = (k) => existing[k] ?? null;
  const changes = (k) => body[k] !== undefined && body[k] !== was(k);
  let waitingOn = was('waiting_on');
  if (changes('waiting_on')) {
    const v = body.waiting_on;
    if (v !== null && (typeof v !== 'string' || !v.trim() || v.trim().length > WAITING_ON_MAX)) throw new WaitError('waiting_on', 'invalid');
    waitingOn = v === null ? null : v.trim();
  }
  let followUp = was('follow_up_ts');
  if (changes('follow_up_ts')) {
    const v = body.follow_up_ts;
    if (v !== null && (!Number.isInteger(v) || v <= now || v > now + FOLLOW_UP_AHEAD_DAYS * DAY)) throw new WaitError('follow_up_ts', 'invalid');
    if (v !== null && waitingOn === null) throw new WaitError('follow_up_ts', 'needs_waiting_on');
    followUp = v;
  }
  if (waitingOn === null) followUp = null;
  let after = was('after_task_id');
  if (changes('after_task_id')) {
    const why = chainRefusal(tasks, existing.id, body.after_task_id);
    if (why) throw new WaitError('after_task_id', why);
    after = body.after_task_id;
  }
  // A wait on a task is in force only while that task is open: one done or deleted holds nothing, so
  // a person named after it begins a wait now (review M3: else waiting_since kept its old time).
  const inForce = (id) => id !== null && OPEN.has(tasks.get(id)?.status);
  const before = was('waiting_on') !== null || inForce(was('after_task_id'));
  const waits = waitingOn !== null || inForce(after);
  return { waiting_on: waitingOn, waiting_since: !waits ? null : before ? was('waiting_since') ?? now : now, follow_up_ts: followUp, after_task_id: after };
}

/**
 * A task's `waiting` as every route returns it, or null: present with a wait in force (`wait`, from
 * waitingOf) or on a circle (`circular`, with `after` the task it names). `planned`: whether it is in
 * the planner's input all the same.
 */
export function waitView(task, wait, { planned, circular = false, after = null }) {
  if (!wait && !circular) return null;
  return {
    on: wait?.on ?? null, after: wait?.after ?? after, since: task.waiting_since ?? null, follow_up_ts: wait?.on ? task.follow_up_ts ?? null : null, planned, circular,
  };
}

// ---------- the sentences (section D, "Words") ----------

/** "Friday 18 December", in the planning zone. */
const dateWords = (ts) => {
  const d = new Date(ts);
  return `${d.toLocaleDateString('en-US', { weekday: 'long' })} ${d.getDate()} ${d.toLocaleDateString('en-US', { month: 'long' })}`;
};
const untilDone = (title) => `until ${q(title)} is done`;

/** A wait begun, as its journal line: "‘Report’ waits on Sam", "‘Review’ waits until ‘Draft’ is done". */
export const waitSummary = ({ title, on = null, after = null }) => `${q(title)} waits ${[on ? `on ${on}` : '', after ? untilDone(after) : ''].filter(Boolean).join(' and ')}`;
/** A follow-up set alone: "Follow-up for ‘Report’ on Friday 18 December". */
export const followUpSummary = (title, ts) => `Follow-up for ${q(title)} on ${dateWords(ts)}`;
/** A wait ended: "‘Report’ no longer waits". */
export const releaseSummary = (title) => `${q(title)} no longer waits`;
export const releasedSaid = (title) => `${releaseSummary(title)}.`;
/** When a follow-up will ask: "today", "tomorrow", "on Friday", "on Thursday 24 December". */
export const askDay = (ts, now) => dayWords(ts, now) || 'today';

/**
 * A wait said back by voice: "‘Report’ waits on Sam." with "I'll ask on Friday." when a follow-up is
 * set, and "It has a date, so it stays in the plan." when it has a date. w: { title, on, after, follow_up_ts, dated }
 */
export function waitSaid(w, now) {
  const parts = [`${waitSummary(w)}.`];
  if (w.follow_up_ts != null) parts.push(`I'll ask ${askDay(w.follow_up_ts, now)}.`);
  if (w.dated) parts.push('It has a date, so it stays in the plan.');
  return parts.join(' ');
}

export const NOTHING_WAITING = 'Nothing is waiting.';
/** One waiting item as listed: "‘Invoice’ on Sam", "‘Review’ until ‘Draft’ is done". */
const itemWords = (x) => {
  if (x.circular && x.after) return `${q(x.title)} after ${q(x.after.title)}, which is after it`;
  return `${q(x.title)} ${[x.on ? `on ${x.on}` : '', x.after ? untilDone(x.after.title) : ''].filter(Boolean).join(' and ')}`;
};

/**
 * What waits, in words: "3 things wait: ‘Invoice’ on Sam, ‘Review’ until ‘Draft’ is done, and 1 other."
 * items: [{ title, on, after: { title } | null, circular }] in the order to say them; `count`: how many
 * wait in all (more than the items given when the list was cut).
 */
export function waitingListWords(items, count = items.length) {
  if (!count) return NOTHING_WAITING;
  const named = items.slice(0, 2).map(itemWords);
  const rest = count - named.length;
  const head = `${count} ${count === 1 ? 'thing waits' : 'things wait'}`;
  if (!rest) return `${head}: ${list(named)}.`;
  return `${head}: ${named.join(', ')}, and ${rest} ${rest === 1 ? 'other' : 'others'}.`;
}

export const NO_OPEN_TASK = 'Kept as a thought: I know no open task called that.';
export const manyTasksWords = (n, title) => `Kept as a thought: ${n} tasks are called ${q(title)}.`;
export const TWO_WAYS = 'Kept as a thought: I cannot tell who from what. Say it as ‘the task is waiting on the person’.';
export const SAY_ARRIVED_OR_LATER = 'Say ‘it\'s here’ or ‘ask me in a week’.';
