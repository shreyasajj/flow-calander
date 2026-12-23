// When Flow speaks and when it stays quiet (docs/superpowers/plans/2026-12-12-phase-7.md) — pure,
// like plan.js: reads no clock and touches no database. Two steps: wantedNudges lists every nudge the
// facts call for (each with the moment it becomes true, the moment it stops being something the owner
// can act on, a level and the terms that explain it); decide compares that list with what was already
// said and answered, and with where the owner is, and says what to create, move, withdraw, hold,
// expire and deliver. A nudge exists because a fact is true, is delivered only while acting on it can
// still change something, and is said once. There is no rule table and no timer that raises a level.
import { boundaries, eventTravel, workableAt } from './freedom.js';
import { confirmLatestWhy, windowsOf } from './obligations.js';
import { areaLists, GRID_MS } from './plan.js';
import { travelOf } from './plan-shape.js';
import { TERMS as NEXT_TERMS } from './next-action.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** The terms of a nudge's reason: those of next_action.reason and six of its own (`waiting`: Phase 8b). */
export const TERMS = [...NEXT_TERMS, 'latest_start', 'starts', 'pinned', 'owed_done', 'inbox_open', 'waiting', 'waits'];
/** The kinds of nudge (closed). `follow_up`: Phase 8b, the time the owner gave to ask about a wait. */
export const KINDS = ['leave', 'up_next', 'start', 'last_call', 'at_risk', 'day_clear', 'message', 'follow_up'];
/** A last call is said this long before the latest start. */
export const LAST_CALL_MS = 15 * MIN;
/** A start is said only this long before its last call, or not at all. */
export const START_GAP_MS = 15 * MIN;
/** A block's up-next is still worth saying this long after it started. */
export const UP_NEXT_LATE_MS = 15 * MIN;
/** How far ahead nudges are listed. */
export const HORIZON_MS = 48 * HOUR;
/** An unconfirmed last call ("about", level 2) is said this much earlier than a confirmed one (review E9): one more last-call margin. */
export const ABOUT_EARLIER_MS = LAST_CALL_MS;
/** A last call this close to its moment is confirmed by the whole planner (obligations.js confirmLatest), and then said without "about". */
export const CONFIRM_AHEAD_MS = 30 * MIN;
/** Once a fixed-date task's planned start is this near (or has passed), each pass asks the planner whether not starting for this much longer still keeps the date: a last call's margin and the confirmation's reach (45 minutes). */
export const SOON_AHEAD_MS = LAST_CALL_MS + CONFIRM_AHEAD_MS;
/** The next grid step at or after `t`. */
const ceilGrid = (t) => Math.ceil(t / GRID_MS) * GRID_MS;
/** The most whole-planner plans one reading makes to confirm last calls; past it a last call is said with "about". */
export const CONFIRM_PLANS = 8;
/** An event with no way there that starts this soon after another ends (or inside it) is not announced; after planned work this soon it is gentle. */
export const LEAVE_AFTER_MS = 15 * MIN;
/** The title of a "Time off" event (time-off.js TIME_OFF_TITLE): never a leave, and a context that holds. */
export const TIME_OFF = 'Time off';
/** Decision 13: sounding deliveries. Below level 2: per hour, per owner's day, per subject per day, the gap between two about one subject; of any level: per hour. */
export const BUDGET = { gentlePerHour: 2, gentlePerDay: 8, perSubjectPerDay: 2, subjectGapMs: 3 * HOUR, perHour: 6 };
/**
 * Decision 23: the follow-up's own budget. It sounds when fewer than `perDay` follow-ups sounded in the
 * owner's day, none in this pass, and fewer than BUDGET.perHour deliveries of any kind in the last
 * hour; no other row counts it.
 */
export const FOLLOW_UP = { perDay: 2 };
/** A follow-up stands this long after the time the owner gave, then expires unsaid. */
export const FOLLOW_UP_STANDS_MS = DAY;
/**
 * Ask in a week: seven days after `now`, the same minute, on the server process's local clock. That
 * clock is the planning zone (settings `timeZone`, put in process.env.TZ by db.js applyTimeZone), not
 * the zone of the phone or page that answered.
 */
export function askAgainAt(now) {
  const d = new Date(now);
  d.setDate(d.getDate() + 7);
  d.setSeconds(0, 0);
  return d.getTime();
}
/** The answers each kind offers, in order (closed). */
export const ANSWERS = {
  leave: ['ack'], up_next: ['start', 'not_now', 'done'], start: ['start', 'not_now', 'done'],
  last_call: ['start', 'let_slip'], at_risk: ['ack', 'let_slip'], day_clear: [], message: [], follow_up: ['arrived', 'later'],
};
/** Of the kinds about a task to be worked on (up_next, start, last_call), those held while the task cannot be worked on now. A last call is not: it names the moment to start, which may follow a meeting it is due in. */
export const HELD_UNWORKABLE = new Set(['up_next', 'start']);
/** Where the owner may be, in the order a tie is broken. */
export const CONTEXTS = ['night', 'session', 'time_off', 'quiet'];
/** Statuses a row leaves no more by itself (a withdrawn row comes back when its key is wanted again: REVIVES). */
export const FINAL = new Set(['answered', 'withdrawn', 'resolved', 'expired', 'baseline']);
/** Why a withdrawn row, never said, is made again when its key is wanted again: it went with its fact, or with the switch. */
export const REVIVES = new Set(['gone', 'off']);

const deadlineTerm = (t) => ({ term: 'deadline', deadline_ts: t.deadline_ts, deadline_kind: t.deadline_kind === 'hard' ? 'hard' : 'soft' });
/** A task's fact: its date (null without one). An event's: its start. */
const factOf = (t) => (t.deadline_ts == null ? null : String(t.deadline_ts));

/**
 * Every nudge the facts call for from input.now to input.now + horizon, soonest first (ties by key).
 * facts = { input, plan, obligations, unknowns, lead (ms), session: { task_id, until } | null (held
 * now), resting: { [task_id]: until }, unattended?: Set of event ids the owner is not going to (marked
 * free, or declined: never announced, and not counted as an event the owner is in; Phase 7b E1),
 * onError?: (error) → told when a confirmation fails, onConfirm?: ({ task_id, asked, at, why }) → told
 * of every confirmation of a last call (E1), waiting?: [{ task_id, on, since, follow_up_ts }] (open
 * tasks that wait on a person with a follow-up time: Phase 8b; independent of the planner's input) }
 * → [{ key, kind, subject: { type, id } | null, fact, level, estimated, due_at, expires_at, reason: [term…] }]
 * A due_at before now is now. Nothing is wanted about a subject whose own time has passed.
 */
export function wantedNudges(facts, { horizonMs = HORIZON_MS } = {}) {
  const { input, plan, obligations, unknowns = [], lead = 0, resting = {}, unattended = new Set(), waits = new Map() } = facts;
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
      if (e.title === TIME_OFF || unattended.has(e.id)) continue;
      const plain = leaveLevel(input, plan, e, unattended);
      if (plain === null) continue;
      // A session holding the time to leave: where the owner loses track of the clock, so it is said
      // (level 1 would be held by the session until the event had begun).
      const level = held && held.until > Math.max(b.at - lead, now) ? 2 : plain;
      add({
        key: `leave:${e.id}:${e.start_ts}`, kind: 'leave', subject: { type: 'event', id: e.id }, fact: String(e.start_ts), level, estimated: false,
        due_at: b.at - lead, expires_at: e.start_ts,
        reason: b.leave ? [{ term: 'leave_by', at: b.at, start_ts: e.start_ts }] : [{ term: 'starts', start_ts: e.start_ts, end_ts: e.end_ts }],
      });
    } else if (b.kind === 'pin') {
      const block = plan.blocks.find((x) => x.id === b.id);
      const task = tasks.get(block.task_id);
      if (quietAbout(task)) continue;
      // A pin is an up-next the owner fixed: a departure (level 2) only with a way there; without one,
      // gentle, and not said when it starts inside an event or as one ends (the event's end is the cue).
      const way = travelOf(task).before > 0;
      if (!way && insideEvent(input, block.start_ts, unattended)) continue;
      add({
        key: `leave:${block.id}:${block.start_ts}`, kind: 'leave', subject: { type: 'task', id: task.id }, fact: String(block.start_ts), level: way ? 2 : 1, estimated: false,
        due_at: b.at - lead, expires_at: block.start_ts,
        reason: [{ term: 'pinned' }, b.leave ? { term: 'leave_by', at: b.at, start_ts: block.start_ts } : { term: 'starts', start_ts: block.start_ts, end_ts: block.end_ts }],
      });
    }
  }

  // Up next: a block of the plan that is not pinned, starting ahead (or a quarter hour ago at most: it
  // may have waited for what ran before it); not the continuation of one of the same task, not of a
  // resting task.
  for (const b of plan.blocks) {
    const task = tasks.get(b.task_id);
    // A task that waits is not up next: the owner cannot do it yet (review M5).
    if (b.locked || b.start_ts + UP_NEXT_LATE_MS <= now || quietAbout(task) || resting[task.id] !== undefined || waits.has(task.id)) continue;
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
  // The whole-planner plans one reading may make to confirm last calls, the soonest dates first (the order of obligations).
  const budget = { plans: CONFIRM_PLANS };
  for (const o of obligations) {
    const task = tasks.get(o.id);
    if (quietAbout(task)) continue;
    const subject = { type: 'task', id: task.id };
    const key = (kind) => `${kind}:${task.id}:${task.deadline_ts}`;
    const meets = o.state === 'due_to_start' || o.state === 'protected';
    // A dated task that waits keeps its last call and its "no longer fits" (its date is at stake), each
    // saying what it waits on; "a good time to start" is not said while it waits (review M5).
    const wait = waits.get(task.id);
    const waitTerm = wait ? [{ term: 'waits', on: wait.on ?? null, after: wait.after ?? null }] : [];
    // The last call of a fixed date: at stake whatever the planner confirms, so always said, never
    // silenced by Not now and never held as not workable; only its loudness follows the confirmation
    // (review E9): confirmed, level 3 a margin before; unconfirmed, level 2 with "about", one margin
    // earlier still. Near its moment the whole planner is asked (two plans, a few more when the rest
    // of the plan pulls the latest start earlier than the quick check's), within the reading's budget.
    let call = null;
    const ahead = o.latest_start !== null && o.latest_start > now;
    // The quick latest start is now and the task's own planned time has begun (no session: quietAbout).
    const begun = o.latest_start !== null && !ahead && o.planned_start !== null && o.planned_start <= now;
    if (meets && o.deadline_kind === 'hard' && (ahead || begun) && o.remaining_minutes > 0) {
      const near = ahead && o.latest_start - LAST_CALL_MS <= now + CONFIRM_AHEAD_MS;
      // The planner's own last moment lies between the task's first planned block and the quick latest
      // start. While that block is more than SOON_AHEAD_MS away the stored plan is the proof that waiting
      // is safe; once it is near (or has begun, with no session on the task: quietAbout), one plan asks
      // whether not starting before the probe still keeps the date; when it does not, the moment is
      // found looking back from there. `holds` is no answer: the row is the unconfirmed one.
      const probe = ceilGrid(now) + SOON_AHEAD_MS;
      const soon = ahead && !near && o.planned_start !== null && o.planned_start <= now + SOON_AHEAD_MS && probe < o.latest_start;
      // Begun with the quick latest start already now: the planner is asked from the first grid step
      // after now; only its `now` forms a row (any other answer leaves the quick one, not ahead: no row).
      const answer = near ? confirmSafely(input, plan, task, o.latest_start, budget, facts)
        : soon ? confirmSafely(input, plan, task, probe, budget, facts, { forward: false })
          : begun ? confirmSafely(input, plan, task, ceilGrid(now + 1), budget, facts, { forward: false }) : { at: null };
      const confirmed = answer.at;
      // Now keeps it (E1): said at once, until the first grid step after now. Level 3 and "any later
      // and it does not fit" only when that holds however the rest of the plan moves (`firm`); else
      // level 2, "start now to be sure" (review M4).
      const atOnce = answer.why === 'now';
      const firm = !atOnce || answer.firm === true;
      const latest = confirmed ?? o.latest_start;
      if (latest > now) {
        call = {
          key: key('last_call'), kind: 'last_call', subject, fact: factOf(task), level: confirmed === null || !firm ? 2 : 3, estimated: confirmed === null,
          // The confirmation is asked from CONFIRM_AHEAD_MS before the confirmed time, a margin before
          // the unconfirmed one, and a pass comes at least every PASS_EVERY_MS: confirmed, it is said
          // at its own time (earlier or later than the quick check's: the row moves, its key stays);
          // confirmed only when the unconfirmed time has come, it moves to its own.
          due_at: atOnce ? now : latest - LAST_CALL_MS - (confirmed === null ? ABOUT_EARLIER_MS : 0), expires_at: latest,
          reason: [{ term: 'latest_start', at: latest, ...(atOnce ? { now: true, firm } : {}) }, deadlineTerm(task), ...waitTerm],
        };
      }
    }
    // Its start: a good time to begin, said only when it comes well before the last call (else the
    // last call says it), and no later than that; "room to spare" only with a margin.
    if (!wait && meets && o.recommended_start !== null && o.remaining_minutes > 0 && !(call && o.recommended_start > call.due_at - START_GAP_MS)) {
      const own = plan.blocks.some((b) => b.task_id === o.id && b.start_ts <= o.recommended_start && o.recommended_start < b.end_ts);
      if (o.state === 'due_to_start' || (o.recommended_start > now && !own)) {
        add({
          key: key('start'), kind: 'start', subject, fact: factOf(task), level: 1, estimated: Boolean(o.estimated),
          due_at: o.recommended_start, expires_at: call?.due_at ?? o.latest_start ?? o.deadline_ts,
          reason: [{ term: 'past_recommended_start', at: o.recommended_start, margin_minutes: o.margin_minutes }, deadlineTerm(task)],
        });
      }
    }
    if (call) add(call);
    if (!stale && o.deadline_kind === 'hard' && (o.state === 'at_risk' || o.state === 'behind')) {
      const issue = (plan.issues ?? []).find((i) => i.task_id === o.id && (i.kind === 'hard_deadline_miss' || i.kind === 'window_too_small'));
      add({
        key: key('at_risk'), kind: 'at_risk', subject, fact: factOf(task), level: 3, estimated: false,
        due_at: now, expires_at: o.deadline_ts,
        reason: [{ term: 'at_risk', short_minutes: o.short_minutes, options: issue?.options?.length ?? 0 }, deadlineTerm(task), ...waitTerm],
      });
    }
  }

  // A follow-up: the time the owner gave to ask about a wait; once per time given, standing a day.
  for (const w of facts.waiting ?? []) {
    if (w.on == null || w.follow_up_ts == null) continue;
    add({
      key: `follow_up:${w.task_id}:${w.follow_up_ts}`, kind: 'follow_up', subject: { type: 'task', id: w.task_id }, fact: String(w.follow_up_ts), level: 1, estimated: false,
      due_at: w.follow_up_ts, expires_at: w.follow_up_ts + FOLLOW_UP_STANDS_MS, reason: [{ term: 'waiting', on: w.on, since: w.since }],
    });
  }
  return out.sort((a, b) => a.due_at - b.due_at || byKey(a, b));
}

/**
 * How much the time to leave for event `e` matters (before a session's hold, which makes it 2): 2
 * (said through everything but nothing) when there is a way there or it follows free time; null (not said: the owner is there already) when it has no
 * way there and starts inside another event or within LEAVE_AFTER_MS of one ending; 1 (gentle) when it
 * has no way there and follows planned work. An event the owner is not going to (`unattended`) is not
 * one the owner is in: it neither hides nor softens another's.
 */
function leaveLevel(input, plan, e, unattended) {
  if (eventTravel(input, e) > 0) return 2;
  if (insideEvent(input, e.start_ts, unattended, e.id)) return null;
  return plan.blocks.some((x) => x.start_ts < e.start_ts && x.end_ts >= e.start_ts - LEAVE_AFTER_MS) ? 1 : 2;
}

/** Whether `start` falls inside an event the owner is in (not `except`, not time off, not unattended), or within LEAVE_AFTER_MS of one ending. */
const insideEvent = (input, start, unattended, except = null) => input.events
  .some((x) => x.id !== except && x.title !== TIME_OFF && !unattended.has(x.id) && x.start_ts < start && x.end_ts >= start - LEAVE_AFTER_MS);

/**
 * confirmLatestWhy's { at, why }, or { at: null, why: 'failed' } (unconfirmed: said with "about") when
 * a plan it makes throws; `facts.onError` is told. `facts.onConfirm`, when given, hears { task_id, asked, at, why } of every confirmation (E1).
 * `options` go to confirmLatestWhy (`forward`).
 */
function confirmSafely(input, plan, task, at, budget, { onError = () => {}, onConfirm = () => {} }, options = {}) {
  let answer;
  try {
    answer = confirmLatestWhy(input, plan, task, at, budget, options);
  } catch (e) {
    onError(e);
    answer = { at: null, why: 'failed' };
  }
  onConfirm({ task_id: task.id, asked: at, at: answer.at, why: answer.why, ...(answer.why === 'now' ? { firm: answer.firm } : {}) });
  return answer;
}

const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/**
 * Where the owner is at `now`. night: [{ start_ts, end_ts }] (sleep intervals); session: { until } |
 * null (a focus session holding its time); quietUntil: a time or null.
 * → { night, session, time_off, quiet }: each null or { until }
 */
export function contextOf({ input, night = [], session = null, quietUntil = null }, now) {
  const covering = (list) => {
    const ends = list.filter((x) => x.start_ts <= now && now < x.end_ts).map((x) => x.end_ts);
    return ends.length ? { until: Math.max(...ends) } : null;
  };
  return {
    night: covering(night),
    session: session && session.until > now ? { until: session.until } : null,
    time_off: covering(input.events.filter((e) => e.title === TIME_OFF)),
    quiet: quietUntil != null && quietUntil > now ? { until: quietUntil } : null,
  };
}

/**
 * null when `nudge` may be said in `context`, else { why, until }: the context that holds it with the
 * earliest end (ties in the order of CONTEXTS). A leave at level 2 passes everything; level 3 and any
 * last call (confirmed or not: review E9) everything but the night; anything else (a gentle leave
 * too) is held by any context.
 */
export function passes(nudge, context) {
  if (nudge.kind === 'leave' && nudge.level >= 2) return null;
  const holding = (atStake(nudge) ? ['night'] : CONTEXTS).filter((c) => context[c]);
  if (!holding.length) return null;
  const why = holding.reduce((a, c) => (context[c].until < context[a].until ? c : a));
  return { why, until: context[why].until };
}

/** A fixed date at stake: level 3, or a last call at any level (review E9: an unconfirmed one is quieter, never held more). */
const atStake = (r) => r.level >= 3 || r.kind === 'last_call';
/** Not silenced by Not now: a leave (time to go) and a fixed date at stake. */
const unsilenced = (r) => r.kind === 'leave' || atStake(r);

const subjectOf = (row) => (row.subject_type == null ? null : `${row.subject_type}:${row.subject_id}`);
const sameReason = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * What to do at `now`, from what is wanted and what was stored. rows: the stored nudges that can still
 * matter (pending, held or said and not yet cleared; said in the last 24 hours, for the budget;
 * answered with a silence or a let-slip still in force; any row of a key wanted), each { id, key, kind, subject_type, subject_id, fact, level, estimated, due_at, expires_at,
 * reason, status, why, held_until, quiet, sent_at, answer, silenced_until }.
 * options = { armed, doable: Set<task id>, day: { from, to } (the owner's day), makeId }
 * → { create: [row], revive: [{ id, status, due_at, expires_at, level, estimated, reason }], move: [{ id, due_at,
 *     expires_at, level, estimated, reason }], withdraw: [{ id, why }], resolve: [id], expire: [id], hold: [{ id, why,
 *     until }], deliver: [{ id, quiet }] }
 * A row withdrawn because it was no longer wanted (`gone`) or the switch was off (`off`), and never
 * said, is revived when its key is wanted again: a fact that comes back speaks again. What the owner
 * answered (a silence, a let-slip) is final.
 */
export function decide(wanted, rows, context, now, { armed, doable, day, makeId }) {
  const out = { create: [], revive: [], move: [], withdraw: [], resolve: [], expire: [], hold: [], deliver: [] };
  const byKeyRow = new Map(rows.map((r) => [r.key, r]));
  const wantedKeys = new Map(wanted.map((w) => [w.key, w]));
  // What the owner answered: a subject let slip at a fact, a subject silenced until a time.
  const slipped = new Set();
  const silenced = new Map();
  for (const r of rows) {
    const s = subjectOf(r);
    if (s === null) continue;
    if (r.answer === 'let_slip') slipped.add(`${s}:${r.fact}`);
    if (r.silenced_until != null && r.silenced_until > (silenced.get(s) ?? -Infinity)) silenced.set(s, r.silenced_until);
  }
  const slippedAt = (n) => n.subject && slipped.has(`${n.subject.type}:${n.subject.id}:${n.fact}`);

  // Each wanted nudge made once; a waiting one moved to what is wanted now.
  const live = [];
  for (const w of wanted) {
    const r = byKeyRow.get(w.key);
    if (!r) {
      if (slippedAt(w)) continue;
      const row = {
        id: makeId(), key: w.key, kind: w.kind, subject_type: w.subject?.type ?? null, subject_id: w.subject?.id ?? null, fact: w.fact,
        level: w.level, estimated: w.estimated, due_at: w.due_at, expires_at: w.expires_at, reason: w.reason,
        status: !armed && w.due_at <= now ? 'baseline' : 'pending', why: null, held_until: null, quiet: false, sent_at: null, answer: null, silenced_until: null,
      };
      out.create.push(row);
      if (row.status === 'pending') live.push(row);
    } else if (r.status === 'pending' || r.status === 'held') {
      // A due row's own due_at is in the past; what is wanted of it says now: not a move.
      if (Math.max(r.due_at, now) !== w.due_at || r.expires_at !== w.expires_at || r.level !== w.level || Boolean(r.estimated) !== w.estimated || !sameReason(r.reason, w.reason)) {
        out.move.push({ id: r.id, due_at: w.due_at, expires_at: w.expires_at, level: w.level, estimated: w.estimated, reason: w.reason });
      }
      live.push({ ...r, due_at: w.due_at, expires_at: w.expires_at, level: w.level });
    } else if (r.status === 'withdrawn' && REVIVES.has(r.why) && r.sent_at == null && !slippedAt(w)) {
      const status = !armed && w.due_at <= now ? 'baseline' : 'pending';
      out.revive.push({ id: r.id, status, due_at: w.due_at, expires_at: w.expires_at, level: w.level, estimated: w.estimated, reason: w.reason });
      if (status === 'pending') live.push({ ...r, status, why: null, held_until: null, due_at: w.due_at, expires_at: w.expires_at, level: w.level, reason: w.reason });
    }
  }
  // No longer wanted: withdrawn before it was said, resolved after; past its time, expired.
  for (const r of rows) {
    if (r.status !== 'pending' && r.status !== 'held' && r.status !== 'sent') continue;
    if (now >= r.expires_at) out.expire.push(r.id);
    else if (!wantedKeys.has(r.key)) {
      if (r.status === 'sent') out.resolve.push(r.id);
      else out.withdraw.push({ id: r.id, why: 'gone' });
    }
  }

  // The steps for what is due; then the budget.
  const ready = [];
  const hold = (r, why, until) => {
    if (r.status !== 'held' || r.why !== why || r.held_until !== until) out.hold.push({ id: r.id, why, until });
  };
  for (const r of live) {
    if (r.due_at > now) continue;
    const s = subjectOf(r);
    if (s !== null && slipped.has(`${s}:${r.fact}`)) {
      out.withdraw.push({ id: r.id, why: 'let_slip' });
      continue;
    }
    // Not now: what it silences waits until the silence ends and is judged again then. A leave (time
    // to go) and a fixed date at stake (level 3, any last call) are not silenced.
    const silent = silenced.get(s) ?? -Infinity;
    if (!unsilenced(r) && silent > now) {
      hold(r, 'silenced', silent);
      continue;
    }
    if (HELD_UNWORKABLE.has(r.kind) && !doable.has(r.subject_id)) {
      // An up-next is due before its block starts, often while something else runs: judged again then.
      const start = r.kind === 'up_next' ? r.reason.find((t) => t.term === 'planned_next')?.start_ts : null;
      hold(r, 'not_workable', start > now ? start : null);
      continue;
    }
    const held = passes(r, context);
    if (held) hold(r, held.why, held.until);
    else ready.push(r);
  }
  // A follow-up is judged after every other row of the pass (Phase 8b).
  const rank = (r) => (r.kind === 'follow_up' ? 3 : r.level >= 3 ? 0 : r.level === 2 ? 1 : 2);
  ready.sort((a, b) => rank(a) - rank(b) || a.due_at - b.due_at || byKey(a, b));
  const sounding = rows.filter((r) => r.sent_at != null && r.sent_at >= now - DAY && !r.quiet).map((r) => ({ at: r.sent_at, level: r.level, subject: subjectOf(r), kind: r.kind }));
  for (const r of ready) {
    const quiet = r.level === 0 || quietBy(sounding, r, now, day);
    out.deliver.push({ id: r.id, quiet });
    if (!quiet) sounding.push({ at: now, level: r.level, subject: subjectOf(r), kind: r.kind, pass: true });
  }
  return out;
}

/**
 * When the phone rings each row that waits, as the passes to come would say it if nothing changes:
 * from its time (a held row: when it is released; none known: no alarm), after a Not now's silence
 * (never a leave's, nor level 3's), then held on by night, time off, quiet and the session's end
 * (passes), and whether it sounds by the budget (level 0 never does), in time order after what was
 * said. With `workable` (workableFacts; Phase 7b E6), an up-next or start whose task cannot be
 * worked on at that time moves as the pass would hold it: an up-next to its block's start, a start
 * (and one held as not workable with no end known, from now) to the first of `moments` at which it
 * can, none before it expires: no alarm; the contexts are then applied again, to a fixed point. The
 * limit: the pass asks doableNow, which also wants the task's smallest block to fit before the next
 * firm thing; this asks workableAt alone, so in that one case an alarm can ring a little early.
 * rows: pending and held rows. facts = { night: [{ start_ts, end_ts }], events (time off among them),
 * quietUntil, session: { until } | null, silenced: Map(subject → until), sounding: [{ at, level,
 * subject, kind }] (said aloud in the last day), dayOf(at) → { from, to } (the owner's day), workable?:
 * (row, at) → boolean, moments?: [ts] ascending }
 * → Map(id → { at, sound } | null)
 */
export function alarmsOf(rows, facts, now) {
  const { night, events, quietUntil, session, silenced, sounding, dayOf, workable, moments = [] } = facts;
  const timed = [];
  const out = new Map();
  for (const r of rows) {
    const holdAt = (t) => passes(r, contextOf({ input: { events }, night, session, quietUntil }, t));
    const judged = workable && HELD_UNWORKABLE.has(r.kind);
    let at = r.status === 'held' ? r.held_until ?? (judged && r.why === 'not_workable' ? now : null) : r.due_at;
    if (at != null) {
      at = Math.max(at, now);
      const silent = unsilenced(r) ? null : silenced.get(subjectOf(r));
      if (silent > at) at = silent;
      // Each context that holds it moves it to that context's end, until none does (each ends later);
      // then, when its task cannot be worked on, to when it can, and the contexts again.
      for (;;) {
        for (let held = holdAt(at); held; held = holdAt(at)) at = held.until;
        if (!judged || at >= r.expires_at || workable(r, at)) break;
        const start = r.kind === 'up_next' ? r.reason.find((t) => t.term === 'planned_next')?.start_ts : null;
        const next = r.kind === 'up_next' ? (start > at ? start : null) : moments.find((m) => m > at) ?? null;
        if (next === null) {
          at = null;
          break;
        }
        at = next;
      }
    }
    if (at === null || at >= r.expires_at) out.set(r.id, null);
    else timed.push([r, at]);
  }
  const log = sounding.map((x) => ({ ...x }));
  // At one moment a follow-up is judged after the others, as decide judges it last in a pass.
  const last = (r) => (r.kind === 'follow_up' ? 1 : 0);
  for (const [r, at] of timed.sort(([a, x], [b, y]) => x - y || last(a) - last(b) || byKey(a, b))) {
    for (const x of log) x.pass = x.at === at && x.predicted;
    const sound = r.level > 0 && !quietBy(log, r, at, dayOf(at));
    out.set(r.id, { at, sound });
    if (sound) log.push({ at, level: r.level, subject: subjectOf(r), kind: r.kind, predicted: true });
  }
  return new Map(rows.map((r) => [r.id, out.get(r.id)]));
}

/**
 * What alarmsOf needs to know when a task can be worked on, from the input and the stored plan (a
 * read; no plan is made): workable(row, at) → workableAt for the row's task (a task gone: never), and
 * the moments after now at which that may change: the ends of events, busy time and pins (with their
 * way back), the starts of the windows, and earliest starts.
 */
export function workableFacts(input, plan) {
  const tasks = new Map(input.tasks.map((t) => [t.id, t]));
  const lists = areaLists(windowsOf(input));
  const moments = [
    ...input.events.map((e) => e.end_ts), ...(input.busy ?? []).map((x) => x.end_ts),
    ...plan.blocks.filter((b) => b.locked).map((b) => b.end_ts + travelOf(tasks.get(b.task_id)).after),
    ...Object.values(lists).flatMap((list) => list.map(([start]) => start)),
    ...input.tasks.map((t) => t.earliest_start_ts ?? -Infinity),
  ];
  return {
    workable: (row, at) => tasks.has(row.subject_id) && workableAt(input, plan, tasks.get(row.subject_id), at),
    moments: [...new Set(moments)].filter((t) => t > input.now).sort((a, b) => a - b),
  };
}

/**
 * Whether one more sounding delivery of `row` at `now` breaks its budget: a follow-up's own (Decision
 * 23: FOLLOW_UP), every other row's Decision 13 over what sounded that was not a follow-up (N34).
 */
function quietBy(sounding, row, now, day) {
  if (row.kind !== 'follow_up') return overBudget(sounding.filter((x) => x.kind !== 'follow_up'), row, now, day);
  const ups = sounding.filter((x) => x.kind === 'follow_up');
  return ups.some((x) => x.pass)
    || ups.filter((x) => x.at >= day.from && x.at < day.to).length >= FOLLOW_UP.perDay
    || sounding.filter((x) => x.at > now - HOUR).length >= BUDGET.perHour;
}

/** Whether one more sounding delivery of `row` at `now` breaks the budget (Decision 13). */
function overBudget(sounding, row, now, day) {
  const hour = sounding.filter((x) => x.at > now - HOUR);
  if (hour.length >= BUDGET.perHour) return true;
  if (row.level >= 2) return false;
  const gentle = sounding.filter((x) => x.level < 2);
  const subject = subjectOf(row);
  const about = gentle.filter((x) => subject !== null && x.subject === subject);
  return gentle.some((x) => x.pass)
    || gentle.filter((x) => x.at > now - HOUR).length >= BUDGET.gentlePerHour
    || gentle.filter((x) => x.at >= day.from && x.at < day.to).length >= BUDGET.gentlePerDay
    || about.filter((x) => x.at >= day.from && x.at < day.to).length >= BUDGET.perSubjectPerDay
    || about.some((x) => x.at > now - BUDGET.subjectGapMs);
}

/**
 * The rows after a decision, as a pure function (the store writes the same; the property suite
 * carries rows through it). `words(row)` → { title, body, detail }, made for a created or moved row.
 */
export function applyDecision(rows, decision, now, { words } = {}) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const set = (id, patch) => byId.set(id, { ...byId.get(id), ...patch, updated_at: now });
  const worded = (r) => (words ? { ...r, ...words(r) } : r);
  for (const r of decision.create) byId.set(r.id, worded({ ...r, held: [], answered_at: null, answered_via: null, created_at: now, updated_at: now }));
  for (const v of decision.revive) byId.set(v.id, worded({ ...byId.get(v.id), ...v, why: null, held_until: null, updated_at: now }));
  for (const m of decision.move) {
    const r = byId.get(m.id);
    // A held row whose time moved ahead waits again.
    const back = r.status === 'held' && m.due_at > now ? { status: 'pending', why: null, held_until: null } : {};
    byId.set(m.id, worded({ ...r, ...m, ...back, updated_at: now }));
  }
  for (const { id, why } of decision.withdraw) set(id, { status: 'withdrawn', why });
  for (const id of decision.resolve) set(id, { status: 'resolved' });
  for (const id of decision.expire) set(id, { status: 'expired' });
  for (const { id, why, until } of decision.hold) set(id, { status: 'held', why, held_until: until, held: [...(byId.get(id).held ?? []), { why, from: now, until }] });
  for (const { id, quiet } of decision.deliver) set(id, { status: 'sent', sent_at: now, quiet, why: null, held_until: null });
  return [...byId.values()];
}

/**
 * The fields an answer sets on a row (the store adds what the answer does). `not_now` silences the
 * subject until its pending last call's due_at when there is one, else the end of the owner's day.
 * → { status: 'answered', answer, answered_at, answered_via, silenced_until }
 */
export function answerFields(rows, row, verb, now, { via = 'page', dayEnd }) {
  let silencedUntil = null;
  if (verb === 'not_now') {
    const call = rows.find((r) => r.kind === 'last_call' && r.subject_id === row.subject_id && r.subject_type === row.subject_type
      && (r.status === 'pending' || r.status === 'held') && r.due_at > now);
    silencedUntil = call ? call.due_at : dayEnd;
  }
  return { status: 'answered', answer: verb, answered_at: now, answered_via: via, silenced_until: silencedUntil };
}
