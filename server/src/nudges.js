// When Flow speaks and when it stays quiet (docs/superpowers/plans/2026-12-12-phase-7.md) — pure,
// like plan.js: reads no clock and touches no database. Two steps: wantedNudges lists every nudge the
// facts call for (each with the moment it becomes true, the moment it stops being something the owner
// can act on, a level and the terms that explain it); decide compares that list with what was already
// said and answered, and with where the owner is, and says what to create, move, withdraw, hold,
// expire and deliver. A nudge exists because a fact is true, is delivered only while acting on it can
// still change something, and is said once. There is no rule table and no timer that raises a level.
import { boundaries } from './freedom.js';
import { confirmLatest } from './obligations.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/** The kinds of nudge (closed). */
export const KINDS = ['leave', 'up_next', 'start', 'last_call', 'at_risk', 'day_clear', 'message'];
/** A last call is said this long before the latest start. */
export const LAST_CALL_MS = 15 * MIN;
/** A block's up-next is still worth saying this long after it started. */
export const UP_NEXT_LATE_MS = 15 * MIN;
/** How far ahead nudges are listed. */
export const HORIZON_MS = 48 * HOUR;
/** A last call this close to its moment is confirmed by the planner (two plans) before it is said at level 3. */
export const CONFIRM_AHEAD_MS = 30 * MIN;
/** The title of a "Time off" event (time-off.js TIME_OFF_TITLE): never a leave, and a context that holds. */
export const TIME_OFF = 'Time off';
/** Decision 13: sounding deliveries. Below level 2: per hour, per owner's day, per subject per day, the gap between two about one subject; of any level: per hour. */
export const BUDGET = { gentlePerHour: 2, gentlePerDay: 8, perSubjectPerDay: 2, subjectGapMs: 3 * HOUR, perHour: 6 };
/** The answers each kind offers, in order (closed). */
export const ANSWERS = {
  leave: ['ack'], up_next: ['start', 'not_now', 'done'], start: ['start', 'not_now', 'done'],
  last_call: ['start', 'let_slip'], at_risk: ['ack', 'let_slip'], day_clear: [], message: [],
};
/** Kinds about a task that is to be worked on: held while it cannot be worked on now. */
export const TASK_KINDS = new Set(['up_next', 'start', 'last_call']);
/** Where the owner may be, in the order a tie is broken. */
export const CONTEXTS = ['night', 'session', 'time_off', 'quiet'];
/** Statuses a row can no longer leave. */
export const FINAL = new Set(['answered', 'withdrawn', 'resolved', 'expired', 'baseline']);

const deadlineTerm = (t) => ({ term: 'deadline', deadline_ts: t.deadline_ts, deadline_kind: t.deadline_kind === 'hard' ? 'hard' : 'soft' });
/** A task's fact: its date (null without one). An event's: its start. */
const factOf = (t) => (t.deadline_ts == null ? null : String(t.deadline_ts));

/**
 * Every nudge the facts call for from input.now to input.now + horizon, soonest first (ties by key).
 * facts = { input, plan, obligations, unknowns, lead (ms), session: { task_id, until } | null (held
 * now), resting: { [task_id]: until } }
 * → [{ key, kind, subject: { type, id } | null, fact, level, estimated, due_at, expires_at, reason: [term…] }]
 * A due_at before now is now. Nothing is wanted about a subject whose own time has passed.
 */
export function wantedNudges(facts, { horizonMs = HORIZON_MS } = {}) {
  const { input, plan, obligations, unknowns = [], lead = 0, resting = {} } = facts;
  const { now } = input;
  const end = now + horizonMs;
  const tasks = new Map(input.tasks.map((t) => [t.id, t]));
  const held = facts.session && facts.session.until > now ? facts.session : null;
  const out = [];
  const add = (n) => {
    const due = Math.max(n.due_at, now);
    if (due < n.expires_at && due <= end) out.push({ ...n, due_at: due });
  };
  // A task Flow says nothing about now: closed, its date passed, or being worked on in a session.
  const quietAbout = (t) => !t || (t.deadline_ts != null && t.deadline_ts <= now) || held?.task_id === t.id;

  // Leaving: for an event (never a "Time off" one; all-day events are not in the input) or a pin.
  for (const b of boundaries(input, plan, obligations)) {
    if (b.kind === 'event') {
      const e = input.events.find((x) => x.id === b.id);
      if (e.title === TIME_OFF) continue;
      add({
        key: `leave:${e.id}:${e.start_ts}`, kind: 'leave', subject: { type: 'event', id: e.id }, fact: String(e.start_ts), level: 2, estimated: false,
        due_at: b.at - lead, expires_at: e.start_ts,
        reason: b.leave ? [{ term: 'leave_by', at: b.at, start_ts: e.start_ts }] : [{ term: 'starts', start_ts: e.start_ts, end_ts: e.end_ts }],
      });
    } else if (b.kind === 'pin') {
      const block = plan.blocks.find((x) => x.id === b.id);
      const task = tasks.get(block.task_id);
      if (!task || held?.task_id === task.id) continue;
      add({
        key: `leave:${block.id}:${block.start_ts}`, kind: 'leave', subject: { type: 'task', id: task.id }, fact: String(block.start_ts), level: 2, estimated: false,
        due_at: b.at - lead, expires_at: block.start_ts,
        reason: [{ term: 'pinned' }, b.leave ? { term: 'leave_by', at: b.at, start_ts: block.start_ts } : { term: 'starts', start_ts: block.start_ts, end_ts: block.end_ts }],
      });
    }
  }

  // Up next: a block of the plan that is not pinned, starting ahead; not the continuation of one of the
  // same task, not of a resting task.
  for (const b of plan.blocks) {
    const task = tasks.get(b.task_id);
    if (b.locked || b.start_ts <= now || quietAbout(task) || resting[task.id] !== undefined) continue;
    if (held && b.start_ts < held.until) continue;
    if (plan.blocks.some((x) => x.task_id === b.task_id && x.id !== b.id && x.end_ts === b.start_ts)) continue;
    const dated = task.deadline_ts != null;
    add({
      key: `up_next:${b.id}:${b.start_ts}`, kind: 'up_next', subject: { type: 'task', id: task.id }, fact: factOf(task), level: dated ? 1 : 0, estimated: false,
      due_at: b.start_ts - lead, expires_at: b.start_ts + UP_NEXT_LATE_MS,
      reason: [{ term: 'planned_next', start_ts: b.start_ts, end_ts: b.end_ts }, ...(dated ? [deadlineTerm(task)] : [])],
    });
  }

  // What is owed: its start, the last call of a hard date, and a hard date that no longer fits.
  const stale = unknowns.some((u) => u.type === 'plan_stale');
  for (const o of obligations) {
    const task = tasks.get(o.id);
    if (quietAbout(task)) continue;
    const subject = { type: 'task', id: task.id };
    const key = (kind) => `${kind}:${task.id}:${task.deadline_ts}`;
    const meets = o.state === 'due_to_start' || o.state === 'protected';
    if (meets && o.recommended_start !== null && o.remaining_minutes > 0) {
      const own = plan.blocks.some((b) => b.task_id === o.id && b.start_ts <= o.recommended_start && o.recommended_start < b.end_ts);
      if (o.state === 'due_to_start' || (o.recommended_start > now && !own)) {
        add({
          key: key('start'), kind: 'start', subject, fact: factOf(task), level: 1, estimated: Boolean(o.estimated),
          due_at: o.recommended_start, expires_at: o.latest_start ?? o.deadline_ts,
          reason: [{ term: 'past_recommended_start', at: o.recommended_start }, deadlineTerm(task)],
        });
      }
    }
    if (meets && o.deadline_kind === 'hard' && o.latest_start !== null && o.latest_start > now && o.remaining_minutes > 0) {
      const due = o.latest_start - LAST_CALL_MS;
      // Decision 18: said at full strength only when the planner confirms it; else gently, as "about".
      const sure = due <= now + CONFIRM_AHEAD_MS && confirmLatest(input, plan, task, o.latest_start);
      add({
        key: key('last_call'), kind: 'last_call', subject, fact: factOf(task), level: sure ? 3 : 1, estimated: !sure,
        due_at: due, expires_at: o.latest_start,
        reason: [{ term: 'latest_start', at: o.latest_start }, deadlineTerm(task)],
      });
    }
    if (!stale && o.deadline_kind === 'hard' && (o.state === 'at_risk' || o.state === 'behind')) {
      const issue = (plan.issues ?? []).find((i) => i.task_id === o.id && (i.kind === 'hard_deadline_miss' || i.kind === 'window_too_small'));
      add({
        key: key('at_risk'), kind: 'at_risk', subject, fact: factOf(task), level: 3, estimated: false,
        due_at: now, expires_at: o.deadline_ts,
        reason: [{ term: 'at_risk', short_minutes: o.short_minutes, options: issue?.options?.length ?? 0 }, deadlineTerm(task)],
      });
    }
  }
  return out.sort((a, b) => a.due_at - b.due_at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
