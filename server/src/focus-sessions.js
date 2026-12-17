// Focus sessions (docs/superpowers/plans/2026-12-11-phase-6.md, Tasks 17–21 and the 6b addendum): the
// owner says what they are working on; Flow holds its time, counts the minutes it actively ran, once,
// and says what it cost. Every call is one transaction: the clock's due work first, then the facts
// (the minutes on the task, the session's counters) with no act open, then one act (section C of the
// addendum), then the replan, linked to the act's line. Takes db and now; never imports ./db.js.
import { step, settle, stateOf, SUBSTANTIAL_MS } from './focus.js';
import { note, quoted, clockOf } from './journal.js';
import { replan, planInput, actOn, sessionsForPlan, heldNow } from './scheduler.js';
import { readPlan, setKv } from './plan-store.js';
import { planSchedule } from './plan.js';
import { profileValues } from './profile.js';
import { boundaries, eventTravel, contextAt } from './freedom.js';
import { travelOf } from './plan-shape.js';
import { readToday, checkExtension } from './today.js';
import { UndoError, COMPENSATORS, PLAN_INPUTS } from './undo.js';
import { levelOf } from './autonomy.js';

const MIN = 60 * 1000;
const STEP = 15 * MIN;
/** How long after `until` going on by itself is still considered (the tick runs every minute). */
export const LATE_MS = 2 * MIN;
/** Undo of a start is refused once the session has actively run this long. */
export const UNDO_START_MS = 15 * MIN;
/** A session lapsed this recently is shown on Today as `session_ended`. */
export const ENDED_SHOWN_MS = 60 * MIN;
/** A start may last at most this long (minutes asked: 15 to this, in steps of 15). */
export const LONGEST_START_MINUTES = 720;
/** An extension may ask for 15 to this many minutes, in steps of 15. */
export const LONGEST_EXTENSION_MINUTES = 240;

export class SessionError extends Error {
  /** code: 'no_session' | 'invalid_transition' | 'not_current' | 'task_closed' | 'not_found' | 'nothing_to_start' | 'invalid'; state?, current?, fields? */
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

const OPEN = "status IN ('todo', 'in_progress')";
const STATE_WORDS = { running: 'running', pause: 'paused', interruption: 'interrupted', ended: 'over' };
const rowOf = (db, id) => db.prepare('SELECT * FROM focus_sessions WHERE id = ?').get(id);
const openRow = (db) => db.prepare('SELECT * FROM focus_sessions WHERE open = 1').get();
const taskOf = (db, id) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
const ceilStep = (ms) => Math.ceil(ms / STEP) * STEP;


/** A session as the API shows it ("A session" in the plan, with `held` and `rest_until`). */
export function sessionView(db, s, now) {
  if (!s) return null;
  const task = taskOf(db, s.task_id);
  const profile = profileValues(db);
  const active = s.state === 'running' ? s.active_ms + Math.max(0, Math.min(now, s.until ?? now) - s.settled_at) : s.active_ms;
  return {
    id: s.id, task_id: s.task_id, title: task?.title ?? null, state: s.state, pause_kind: s.pause_kind ?? null, ended_how: s.ended_how ?? null,
    started_at: s.started_at, planned_end: s.planned_end, until: s.until ?? null, paused_at: s.paused_at ?? null, ended_at: s.ended_at ?? null,
    active_minutes: Math.floor(active / MIN), extended_minutes: s.extended_minutes, continued_minutes: s.continued_minutes,
    planned: Boolean(s.planned), step_minutes: profile.session.extension, held: s.state !== 'ended' && heldNow(s, now), rest_until: s.rest_until ?? null,
  };
}

/** The open session whose task is open, as sessionView shows it, or null. Reads only. */
export function currentSession(db, now) {
  const s = openRow(db);
  if (!s || !db.prepare(`SELECT 1 FROM tasks WHERE id = ? AND ${OPEN}`).get(s.task_id)) return null;
  return sessionView(db, s, now);
}

/** The newest session that lapsed in the last hour with none started since, as sessionView shows it, or null. Reads only. */
export function endedSession(db, now) {
  const last = db.prepare('SELECT * FROM focus_sessions ORDER BY started_at DESC, created_at DESC LIMIT 1').get();
  if (!last || last.ended_how !== 'lapsed' || now - last.ended_at > ENDED_SHOWN_MS) return null;
  return sessionView(db, last, now);
}

export { sessionsForPlan, heldNow };

// ---------- facts: the minutes on the task, the session's row ----------

/** Write what a step settled: the task's minutes and report time (never below zero), then the session's columns. */
function writeFacts(db, now, task, result, { take = 0 } = {}) {
  const add = result.add_minutes - Math.min(take, task.done_minutes ?? 0);
  db.prepare('UPDATE tasks SET done_minutes = MAX(0, COALESCE(done_minutes, 0) + ?), done_at = ?, version = version + 1, updated_at = ? WHERE id = ?')
    .run(add, result.done_at, now, task.id);
  return add;
}

const COLUMNS = ['state', 'open', 'pause_kind', 'ended_how', 'held_from', 'until', 'ended_at', 'paused_at', 'paused_ms', 'interruptions', 'held_left_ms',
  'active_ms', 'settled_at', 'counted_minutes', 'extended_minutes', 'continued_minutes', 'rest_until'];
// focus_sessions.block_id (migration 010) is not written: nothing reads it. The column stays (a
// migration to drop it would rebuild the table for nothing); it is null on every row.
function writeRow(db, s) {
  db.prepare(`UPDATE focus_sessions SET ${COLUMNS.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`).run(Object.fromEntries([['id', s.id], ...COLUMNS.map((c) => [c, s[c] ?? null])]));
}

/** The stored unpinned block of the task that covers `at` is cut there; one shorter than a minute is removed (a pin is never rewritten). */
function trimBlock(db, taskId, at) {
  const b = db.prepare('SELECT id, start_ts FROM schedule_blocks WHERE task_id = ? AND locked = 0 AND start_ts <= ? AND end_ts > ? ORDER BY start_ts LIMIT 1').get(taskId, at, at);
  if (!b) return;
  if (at - b.start_ts < MIN) db.prepare('DELETE FROM schedule_blocks WHERE id = ?').run(b.id);
  else db.prepare('UPDATE schedule_blocks SET end_ts = ? WHERE id = ?').run(at, b.id);
}

/**
 * How long a task ended or interrupted at `now` rests (`want`: the until it had held): the whole
 * time, unless that makes its hard date short when not resting would not; then until the latest
 * quarter hour that still meets it (the earlier of `want` and the latest start), or not at all. The
 * minutes are already on the task (facts first). When the plan cannot be made, a task with a hard
 * date does not rest. → rest_until | null
 */
function fairRest(db, now, deps, taskId, want, { holding } = {}) {
  const task = taskOf(db, taskId);
  if (!want || want <= now || task.deadline_kind !== 'hard' || task.deadline_ts == null || task.deadline_ts <= now) return want ?? null;
  try {
    return restThatMeets(db, now, deps, taskId, want, holding);
  } catch (e) {
    // The plan cannot be made: the stop stands, and a task with a hard date does not rest (its date first).
    console.warn('plan for the rest failed:', e.message);
    return null;
  }
}

/**
 * fairRest's search, when the plan can be made: judged with `holding` as the session that holds its
 * time (a switch: the new session), else with none, and without any rest of the task's own already
 * stored. → rest_until | null
 */
function restThatMeets(db, now, deps, taskId, want, holding) {
  const read = planInput(db, now, deps);
  const { session: _held, rested: stored = {}, ...plain } = read;
  const { [taskId]: _own, ...others } = stored;
  const own = taskOf(db, taskId);
  const base = {
    ...plain,
    tasks: plain.tasks.map((t) => (t.id === taskId ? { ...t, earliest_start_ts: own.earliest_start_ts } : t)),
    ...(Object.keys(others).length ? { rested: others } : {}),
    ...(holding ? { session: holding } : {}),
  };
  const short = (until) => {
    const tasks = base.tasks.map((t) => (t.id === taskId && until > now ? { ...t, earliest_start_ts: Math.max(t.earliest_start_ts ?? until, until) } : t));
    const rested = until > now ? { ...(base.rested ?? {}), [taskId]: until } : base.rested;
    return planSchedule({ ...base, tasks, ...(rested ? { rested } : {}), options: false }).issues
      .some((i) => i.task_id === taskId && (i.kind === 'hard_deadline_miss' || i.kind === 'window_too_small'));
  };
  if (!short(want) || short(now)) return short(want) ? null : want;
  // The latest quarter hour of rest that still meets the date: short(lo) is false, short(hi) is true.
  let lo = 0;
  let hi = Math.ceil((want - now) / STEP);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (short(now + mid * STEP)) hi = mid;
    else lo = mid;
  }
  return lo ? now + lo * STEP : null;
}

/** Settle and apply one step outside any act: the minutes, the block, and the row's counters. → { row (the next row, not yet written), added } */
function facts(db, now, s, verb, ctx = {}) {
  const task = taskOf(db, s.task_id);
  const r = step(s, verb, { now, taskDoneAt: task.done_at, restartMs: profileValues(db).session.restart * MIN, ...ctx });
  if (r.error) throw new SessionError('invalid_transition', `That session is ${STATE_WORDS[stateOf(s)]}: it cannot ${verb === 'complete' ? 'be marked done' : verb} now`, { state: stateOf(s) });
  const added = r.add_minutes || r.take_back_minutes ? writeFacts(db, now, task, r, { take: r.take_back_minutes }) : 0;
  if (!r.add_minutes && !r.take_back_minutes && verb !== 'pause' && verb !== 'extend' && verb !== 'continue') {
    db.prepare('UPDATE tasks SET done_at = ? WHERE id = ? AND (done_at IS NULL OR done_at < ?)').run(r.done_at, task.id, r.done_at);
  }
  if (r.trim_to != null) trimBlock(db, s.task_id, r.trim_to);
  const row = { ...r.session };
  // A task does not rest past what its hard date allows (the session is no longer held: its row is ended or interrupted).
  if (row.rest_until && row.rest_until !== s.rest_until && ctx.deps) row.rest_until = fairRest(db, now, ctx.deps, s.task_id, row.rest_until);
  return { row, added, result: r };
}

// ---------- how long a session is when it starts (Task 18) ----------

/**
 * What is not the owner's to move for a session on `task` from `from` on: an event (with its way
 * there), a pinned block of another task (with its way there and back), the night, and for a personal
 * task fixed work hours. The one rule of start, resume, extend and continue: the first of them that
 * covers `from` (then `at` is `from`) or begins after it (its start less its way there; freedom.js
 * boundaries). `covering: false` (a start or a resume: the owner says they work now) leaves out what
 * already covers `from`; the start names it in `overlaps`. → { at, kind, id?, title? } | null
 */
export function firstStop(input, plan, task, from, { covering = true } = {}) {
  const kinds = new Set(['event', 'pin', 'sleep', ...(task.category === 'personal' ? ['work_hours'] : [])]);
  const blocks = plan.blocks.filter((b) => !(b.locked && b.task_id === task.id));
  const shown = (x) => ({ at: x.at, kind: x.kind, ...(x.id ? { id: x.id } : {}), ...(x.title ? { title: x.title } : {}) });
  if (covering) {
    const under = coveringAt(input, blocks, kinds, from);
    if (under) return shown({ ...under, at: from });
  }
  // A millisecond before `from`, so that what begins exactly then (time off taken from until) is a stop.
  const stop = boundaries({ ...input, now: from - 1 }, { ...plan, blocks }, [], { except: task.id }).find((b) => kinds.has(b.kind) && b.at >= from);
  return stop ? shown(stop) : null;
}

/** What of `kinds` covers `at`, already under way: { kind, id?, title? } | null */
function coveringAt(input, blocks, kinds, at) {
  const inside = (s, e) => s <= at && at < e;
  const tasks = new Map(input.tasks.map((t) => [t.id, t]));
  const event = input.events.find((e) => inside(e.start_ts - eventTravel(input, e), e.end_ts));
  if (event) return { kind: 'event', id: event.id, title: event.title };
  const pin = blocks.find((b) => {
    if (!b.locked) return false;
    const { before, after } = travelOf(tasks.get(b.task_id));
    return inside(b.start_ts - before, b.end_ts + after);
  });
  if (pin) return { kind: 'pin', id: pin.id, title: tasks.get(pin.task_id)?.title ?? null };
  if ((input.busy ?? []).some((x) => x.type === 'sleep' && inside(x.start_ts, x.end_ts))) return { kind: 'sleep' };
  if (kinds.has('work_hours') && contextAt({ ...input, events: [], busy: [] }, at) === 'work_hours') return { kind: 'work_hours' };
  return null;
}

/** What covers `at` and cannot move for a session: an event, another task's pin. → [{ type, id, title, start_ts }] */
function overlapsOf(input, plan, taskId, from, to) {
  const tasks = new Map(input.tasks.map((t) => [t.id, t]));
  return [
    ...input.events.filter((e) => e.start_ts < to && e.end_ts > from).map((e) => ({ type: 'event', id: e.id, title: e.title, start_ts: e.start_ts })),
    ...plan.blocks.filter((b) => b.locked && b.task_id !== taskId && b.start_ts < to && b.end_ts > from).map((b) => ({ type: 'pin', id: b.id, title: tasks.get(b.task_id)?.title ?? null, start_ts: b.start_ts })),
  ].sort((a, b) => a.start_ts - b.start_ts);
}

/** The block of the task covering now or starting within fifteen minutes, in the stored plan. */
const plannedBlock = (plan, taskId, now) => plan.blocks.filter((b) => b.task_id === taskId && b.end_ts > now && b.start_ts <= now + STEP).sort((a, b) => a.start_ts - b.start_ts)[0];

/**
 * How long a session started now lasts (the table of Task 18): the planned block's end; else now +
 * `minutes`; else now + the least of the preferred length and what the task has left rounded up to
 * fifteen minutes (thirty when nothing is left), at least fifteen. Without `force` no later than the
 * first stop that begins after now (firstStop, `covering: false`); when that is less than fifteen
 * minutes away, fifteen minutes. What covers now (a meeting the owner works through) does not
 * shorten it: the owner said they work now, and `overlaps` names it with all it runs into.
 * → { until, planned, overlaps, stop }
 */
function lengthOf(db, now, deps, task, { minutes, force }) {
  const input = planInput(db, now, deps);
  const plan = readPlan(db);
  const profile = profileValues(db);
  const block = plannedBlock(plan, task.id, now);
  const left = Math.max(0, task.duration_minutes - (task.done_minutes ?? 0)) * MIN;
  let until;
  if (minutes !== undefined) until = now + minutes * MIN;
  else if (block) until = block.end_ts;
  else until = now + Math.max(STEP, Math.min(profile.focus.preferred * MIN, left > 0 ? ceilStep(left) : 30 * MIN));
  // On the quarter hour, rounded up (a start off the grid would leave a block off it), never past a stop.
  until = ceilStep(until);
  const stop = firstStop(input, plan, task, now, { covering: false });
  if (!force && stop && stop.at < until) until = Math.max(stop.at, ceilStep(now + STEP));
  return { until, planned: Boolean(block), overlaps: overlapsOf(input, plan, task.id, now, until), stop };
}

// ---------- what an act cost ----------

/** The hard dates the plan now misses that it met before: [{ task_id, title, deadline_ts }]. */
function shortNow(before, after, db) {
  const missed = (plan) => new Set(plan.issues.filter((i) => i.kind === 'hard_deadline_miss' || i.kind === 'window_too_small').map((i) => i.task_id));
  const was = missed(before);
  return [...missed(after)].filter((id) => !was.has(id)).map((id) => {
    const t = taskOf(db, id);
    return { task_id: id, title: t?.title ?? null, deadline_ts: t?.deadline_ts ?? null };
  });
}
/** The tasks whose blocks ahead are not where they were: [{ task_id, title }]. */
function movedNow(before, after, now, db) {
  const key = (b) => `${b.id}|${b.start_ts}|${b.end_ts}`;
  const stays = new Set(after.blocks.map(key));
  const ids = [...new Set(before.blocks.filter((b) => b.end_ts > now && !stays.has(key(b))).map((b) => b.task_id))];
  return ids.map((id) => ({ task_id: id, title: taskOf(db, id)?.title ?? null }));
}

// ---------- the calls ----------

const who = ({ actor = 'user', captureId } = {}) => ({ actor, captureId });
const clock = (deps, now) => ({ makeId: deps.makeId, now: () => now });
/** The session a call names: the open one, or SessionError. `sessionId` given and not it: not_current. */
function named(db, now, sessionId) {
  const s = openRow(db);
  if (!s) throw new SessionError('no_session', 'Nothing is running');
  if (sessionId !== undefined && sessionId !== null && sessionId !== s.id) throw new SessionError('not_current', 'That session is no longer the current one', { current: sessionView(db, s, now) });
  return s;
}

const VERB_WORDS = { pause: 'Paused', resume: 'Back to', interrupt: 'Interrupted', stop: 'Stopped', abandon: 'Discarded the session on', complete: 'Done:', switch: 'Stopped' };
const afterMinutes = (s) => {
  const m = Math.floor(s.active_ms / MIN);
  return m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`;
};

/**
 * The replan after a session's act, in a savepoint of its own. When the plan cannot be made, the act
 * stands (a pause, a stop or a done is never lost to the planner): the stored plan is answered,
 * unlinked, kv plan_dirty tells the tick to plan again, the act's line is owed the plan made then
 * (scheduler.js actOn owe), and the failure is logged. → the stored schedule
 */
export function planAfter(db, reason, now, deps, { link, owe }) {
  try {
    return link(db.transaction(() => replan(db, reason, now, deps, { inputsChanged: true }))());
  } catch (e) {
    owe();
    setKv(db, 'plan_dirty', '1');
    console.warn(`plan after ${reason} failed:`, e.message);
    return readPlan(db);
  }
}

/** One owner step recorded as a fact (pause, resume, interrupt, stop, abandon, switch): facts, then a line that keeps them. */
function factStep(db, now, deps, s, verb, ctx, meta) {
  const { row, added, result } = facts(db, now, s, verb, { ...ctx, deps });
  const task = taskOf(db, s.task_id);
  const { journal, link, owe } = actOn(db, {
    ...meta, verb: `focus.${verb}`, images: false, whyNot: 'fact', entity: { type: 'task', id: s.task_id },
    summary: `${VERB_WORDS[verb]} ${quoted(task.title)}${row.state === 'ended' ? ` after ${afterMinutes(row)}` : ''}`,
  }, () => writeRow(db, row), clock(deps, now));
  return { row, added, journal, after: { link, owe }, want: result.session.rest_until };
}

/**
 * Start a session (Tasks 17, 18). Without `taskId`: the task of Today's next action, else
 * nothing_to_start. The same task already open: returned, `already_running`, nothing written.
 * Another task open: that one is stopped first (`switch`, a fact). `since`: the id of the newest
 * lapsed session of that task, ended less than three hours ago, with no session begun since its until
 * ("I kept working"): the new session starts at its until.
 * → { session, already_running, ended, overlaps, schedule, consequences: { moved, short }, journal }
 */
export function startSession(db, now, deps, { taskId, minutes, since, force = false, actor, captureId } = {}) {
  if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < 15 || minutes > LONGEST_START_MINUTES || minutes % 15)) throw new SessionError('invalid', 'Invalid minutes', { fields: { minutes: 'invalid' } });
  if (typeof force !== 'boolean') throw new SessionError('invalid', 'Invalid force', { fields: { force: 'invalid' } });
  return db.transaction(() => {
    advanceSessions(db, now, deps);
    let id = taskId;
    if (id === undefined || id === null) {
      const next = readToday(db, now, deps).next_action;
      if (next?.kind !== 'task') throw new SessionError('nothing_to_start', 'Nothing is ready to start right now');
      id = next.task_id;
    }
    const task = taskOf(db, id);
    if (!task) throw new SessionError('not_found', 'Task not found');
    if (!['todo', 'in_progress'].includes(task.status)) throw new SessionError('task_closed', 'That task is done');
    const open = openRow(db);
    if (open?.task_id === id) return { session: sessionView(db, open, now), already_running: true, ended: null, overlaps: [], schedule: readPlan(db), consequences: { moved: [], short: [] }, journal: null };
    let from = now;
    let continues = null;
    if (since !== undefined && since !== null) {
      const last = db.prepare('SELECT * FROM focus_sessions WHERE task_id = ? ORDER BY started_at DESC LIMIT 1').get(id);
      // Any session (of any task) begun since its until ran in that time: counting from there again would count those minutes twice.
      const between = last && db.prepare('SELECT 1 FROM focus_sessions WHERE id <> ? AND started_at >= ?').get(last.id, last.until);
      if (!last || last.id !== since || last.ended_how !== 'lapsed' || now - last.ended_at > 3 * 60 * MIN || open || between) throw new SessionError('invalid', 'That session cannot be continued', { fields: { since: 'invalid' } });
      from = last.until;
      continues = last.id;
    }
    const before = readPlan(db);
    let ended = null;
    let want = null;
    if (open) ({ row: ended, want } = factStep(db, now, deps, open, 'switch', {}, who({ actor, captureId })));
    const { until, planned, overlaps } = lengthOf(db, now, deps, task, { minutes, force });
    const row = {
      id: deps.makeId(), task_id: id, state: 'running', open: 1, started_at: from, planned_end: until, held_from: from, until,
      active_ms: 0, settled_at: Math.max(from, task.done_at ?? -Infinity), planned: planned ? 1 : 0, continues_id: continues, created_at: now,
      // Phase 11: what the session knew when it began (read above, in this transaction): the task's
      // estimate and the minutes already on it. Never written again (learning.js reads the first).
      estimate_minutes: task.duration_minutes, done_before_minutes: task.done_minutes ?? 0,
    };
    const { journal, ...after } = actOn(db, {
      ...who({ actor, captureId }), verb: 'focus.start', entity: { type: 'task', id },
      summary: `Started ${quoted(task.title)} until ${clockOf(until)}`, reason: { session_id: row.id, until, short: [] },
    }, () => {
      db.prepare(`INSERT INTO focus_sessions (id, task_id, state, open, started_at, planned_end, held_from, until, active_ms, settled_at, planned, continues_id, created_at, estimate_minutes, done_before_minutes)
        VALUES (@id, @task_id, @state, @open, @started_at, @planned_end, @held_from, @until, @active_ms, @settled_at, @planned, @continues_id, @created_at, @estimate_minutes, @done_before_minutes)`).run(row);
      // A switch: the stopped task's rest judged again beside the new session, which holds its time from now.
      if (ended && want) {
        const rest = fairRest(db, now, deps, ended.task_id, want, { holding: { task_id: id, from, until, state: 'running' } });
        if (rest !== ended.rest_until) db.prepare('UPDATE focus_sessions SET rest_until = ? WHERE id = ?').run(rest, ended.id);
      }
    }, clock(deps, now));
    const schedule = planAfter(db, 'focus.start', now, deps, after);
    const short = shortNow(before, schedule, db);
    if (short.length) db.prepare('UPDATE journal SET reason = ? WHERE id = ?').run(JSON.stringify({ session_id: row.id, until, short: short.map((x) => x.task_id) }), journal.id);
    deps.emit('focus.changed', { session_id: row.id });
    return {
      session: sessionView(db, rowOf(db, row.id), now), already_running: false, ended: ended && sessionView(db, rowOf(db, ended.id), now), overlaps,
      schedule, consequences: { moved: movedNow(before, schedule, now, db), short }, journal,
    };
  })();
}

/**
 * pause | resume | interrupt | stop | complete | abandon (Tasks 17, 21). Recorded as facts, except
 * complete (the task done: an image, undone as any task marked done).
 * → { session, ended, task, schedule, consequences, journal }
 */
export function changeSession(db, now, deps, verb, { sessionId, actor, captureId } = {}) {
  return db.transaction(() => {
    advanceSessions(db, now, deps);
    // Done or Stop on a session that ended at its time in the last hour (a button pressed late):
    // Done marks the task done; Stop says when it ended. Both are answered as done.
    const lapsed = !openRow(db) && (verb === 'complete' || verb === 'stop') ? endedSession(db, now) : null;
    if (lapsed && (sessionId == null || sessionId === lapsed.id)) return afterLapse(db, now, deps, verb, lapsed, { actor, captureId });
    const s = named(db, now, sessionId);
    const before = readPlan(db);
    let row;
    let journal;
    let after;
    if (verb === 'complete') {
      ({ row } = facts(db, now, s, 'complete'));
      const task = taskOf(db, s.task_id);
      ({ journal, ...after } = actOn(db, {
        ...who({ actor, captureId }), verb: 'focus.complete', entity: { type: 'task', id: s.task_id },
        summary: `Marked ${quoted(task.title)} done after ${afterMinutes(row)}`,
      }, () => {
        writeRow(db, row);
        db.prepare("UPDATE tasks SET status = 'done', completed_at = ?, version = version + 1, updated_at = ? WHERE id = ?").run(now, now, s.task_id);
      }, clock(deps, now)));
    } else {
      let ctx = {};
      if (verb === 'resume' && s.pause_kind === 'interruption') ctx = { until: resumeUntil(db, now, deps, s) };
      ({ row, journal, after } = factStep(db, now, deps, s, verb, ctx, who({ actor, captureId })));
    }
    const schedule = planAfter(db, `focus.${verb}`, now, deps, after);
    deps.emit('focus.changed', { session_id: s.id });
    const view = sessionView(db, rowOf(db, s.id), now);
    return {
      session: row.state === 'ended' ? null : view, ended: row.state === 'ended' ? view : null, task: taskOf(db, s.task_id),
      schedule, consequences: { moved: movedNow(before, schedule, now, db), short: shortNow(before, schedule, db) }, journal,
    };
  })();
}

/** Done or Stop on a session that lapsed in the last hour: the task marked done (an act, undone as any), or nothing but what happened. */
function afterLapse(db, now, deps, verb, ended, { actor, captureId }) {
  const task = taskOf(db, ended.task_id);
  const said = `It already ended at ${clockOf(ended.ended_at)}.`;
  if (verb === 'stop' || !['todo', 'in_progress'].includes(task.status)) {
    return { session: null, ended, task, schedule: readPlan(db), consequences: { moved: [], short: [] }, journal: null, already_ended: true, said };
  }
  const before = readPlan(db);
  const { journal, ...after } = actOn(db, { ...who({ actor, captureId }), verb: 'task.done', summary: `${quoted(task.title)} marked done`, entity: { type: 'task', id: task.id } },
    () => db.prepare("UPDATE tasks SET status = 'done', completed_at = COALESCE(completed_at, ?), version = version + 1, updated_at = ? WHERE id = ?").run(now, now, task.id), clock(deps, now));
  const schedule = planAfter(db, 'task.changed', now, deps, after);
  deps.emit('focus.changed', { session_id: ended.id });
  return {
    session: null, ended, task: taskOf(db, task.id), schedule,
    consequences: { moved: movedNow(before, schedule, now, db), short: shortNow(before, schedule, db) }, journal, already_ended: true, said: `${said} ${quoted(task.title)} is marked done.`,
  };
}

/**
 * Back from an interruption (Task 21): held again for the restart buffer (when it lasted fifteen
 * minutes or more) plus what was still held, at least fifteen minutes, rounded up to the quarter
 * hour, no later than the first stop.
 */
function resumeUntil(db, now, deps, s) {
  const restart = now - s.paused_at >= SUBSTANTIAL_MS ? profileValues(db).session.restart * MIN : 0;
  const until = ceilStep(now + restart + Math.max(STEP, s.held_left_ms ?? 0));
  const task = taskOf(db, s.task_id);
  const stop = firstStop(planInput(db, now, deps), readPlan(db), task, now, { covering: false });
  return stop && stop.at < until ? Math.max(stop.at, ceilStep(now + STEP)) : until;
}

/**
 * "Give me another hour" (Task 19): judged by checkExtension against the plan the next replan
 * makes. yes and yes_but are granted; no only with `force` (recorded as an override); else nothing
 * is written but a failure line whose reason holds stop, late and largest. `until`, when given, is
 * the until the client saw: another one is not_current (a retried request extends once).
 * → { ok: true, granted_minutes, verdict, forced, session, schedule, moved, late, journal }
 *   | { ok: false, code: 'not_feasible', verdict: 'no', stop, late, largest, session, journal }
 */
export function extendSession(db, now, deps, { minutes, force = false, sessionId, until, actor, captureId } = {}) {
  const step = minutes ?? profileValues(db).session.extension;
  if (!Number.isInteger(step) || step < 15 || step > LONGEST_EXTENSION_MINUTES || step % 15) throw new SessionError('invalid', 'Invalid minutes', { fields: { minutes: 'invalid' } });
  if (typeof force !== 'boolean') throw new SessionError('invalid', 'Invalid force', { fields: { force: 'invalid' } });
  return db.transaction(() => {
    advanceSessions(db, now, deps);
    const s = named(db, now, sessionId);
    if (until !== undefined && until !== null && until !== s.until) throw new SessionError('not_current', 'That session has changed since', { current: sessionView(db, s, now) });
    if (s.state !== 'running') throw new SessionError('invalid_transition', `A session that is ${stateOf(s)} cannot be extended`, { state: stateOf(s) });
    const input = planInput(db, now, deps);
    const plan = readPlan(db);
    const check = checkExtension(input, plan, { minutes: step, stop: firstStop(input, plan, taskOf(db, s.task_id), s.until) });
    const task = taskOf(db, s.task_id);
    if (check.verdict === 'no' && !force) {
      const journal = note(db, {
        ...who({ actor, captureId }), verb: 'focus.extend', entity: { type: 'task', id: s.task_id },
        summary: `Not extended: ${quoted(task.title)}${check.stop ? ` stops at ${clockOf(check.stop.at)}` : ''}`,
        reason: { stop: check.stop, late: check.late.map((l) => l.task_id), largest: check.largest },
      }, clock(deps, now));
      return { ok: false, code: 'not_feasible', verdict: 'no', stop: check.stop, late: check.late, largest: check.largest, session: sessionView(db, s, now), journal };
    }
    const forced = check.verdict === 'no';
    const next = s.until + step * MIN;
    const { row } = facts(db, now, s, 'extend', { until: next });
    const { journal, ...after } = actOn(db, {
      ...who({ actor, captureId }), verb: 'focus.extend', entity: { type: 'task', id: s.task_id }, planOnly: true, changed: () => true,
      summary: `${quoted(task.title)} until ${clockOf(next)}${forced ? ' anyway' : ''}`,
      reason: { session_id: s.id, asked: step, granted: step, verdict: check.verdict, forced, until_before: s.until, until_after: next, late: check.late.map((l) => l.task_id) },
    }, () => writeRow(db, row), clock(deps, now));
    const schedule = planAfter(db, 'focus.extend', now, deps, after);
    deps.emit('focus.changed', { session_id: s.id });
    return { ok: true, granted_minutes: step, verdict: check.verdict, forced, session: sessionView(db, rowOf(db, s.id), now), schedule, moved: check.moved, late: check.late, journal };
  })();
}

/**
 * The task was marked done or deleted by another route (PATCH /api/tasks/:id, DELETE), or found
 * closed by the clock: its open session counts the minutes it ran up to now (Decision 23) and ends as
 * done, recorded as a fact (`focus.close`, never undone: an undo of the delete or of "done" brings
 * the task back, never a running session). Callers run it before their own act, in one transaction
 * with it, so a refused act leaves the session as it was. `how`: 'done' | 'deleted' | 'closed' (the
 * clock: actor system, policy session.close). deps = { makeId } → whether a session was closed
 */
export function closeFor(db, now, taskId, { deps, how = 'done', actor = 'user', captureId } = {}) {
  const s = openRow(db);
  if (!s || s.task_id !== taskId) return false;
  const { row } = facts(db, now, s, 'complete');
  const task = taskOf(db, taskId);
  const words = { done: 'marked done', deleted: 'deleted', closed: 'closed elsewhere' }[how];
  const system = how === 'closed' ? { actor: 'system', policy: 'session.close' } : { actor, captureId };
  actOn(db, {
    ...system, verb: 'focus.close', images: false, whyNot: 'fact', entity: { type: 'task', id: taskId }, reason: { session_id: s.id, how },
    summary: `${quoted(task.title)} ${words}: its session ended after ${afterMinutes(row)}`,
  }, () => writeRow(db, row), clock(deps, now));
  return true;
}

// ---------- the clock (Task 20) ----------

/**
 * What the clock owes the open session at `now`; run by the tick and first in every session call.
 * Idempotent: a second run at the same instant finds nothing due. → 'continued' | 'lapsed' | 'released' | 'closed' | null
 */
export function advanceSessions(db, now, deps) {
  const s = openRow(db);
  if (!s) return null;
  const task = taskOf(db, s.task_id);
  if (!['todo', 'in_progress'].includes(task.status)) {
    closeFor(db, now, s.task_id, { deps, how: 'closed' });
    deps.emit('focus.changed', { session_id: s.id });
    return 'closed';
  }
  const system = (verb, policy, reason, summary, row) => {
    const { journal: _line, ...after } = actOn(db, { actor: 'system', verb, policy, images: false, whyNot: 'fact', entity: { type: 'task', id: s.task_id }, reason, summary }, () => writeRow(db, row), clock(deps, now));
    planAfter(db, verb, now, deps, after);
    deps.emit('focus.changed', { session_id: s.id });
  };
  if (s.state === 'running' && s.until <= now) {
    const profile = profileValues(db);
    const stepMs = profile.session.extension * MIN;
    const why = whyNotContinue(db, now, deps, s, profile, stepMs);
    if (!why) {
      const { row } = facts(db, now, s, 'continue', { until: s.until + stepMs });
      system('focus.continue', 'session.continue', { step: profile.session.extension, verdict: 'yes' }, `${quoted(task.title)} goes on until ${clockOf(row.until)}: nothing is in the way`, row);
      return 'continued';
    }
    const { row } = facts(db, now, s, 'lapse');
    system('focus.lapse', 'session.close', { why }, `${quoted(task.title)} ended at ${clockOf(s.until)}`, row);
    return 'lapsed';
  }
  if (s.state === 'paused' && s.pause_kind === 'pause' && (s.paused_at + SUBSTANTIAL_MS <= now || s.until <= now)) {
    const { row } = facts(db, now, s, 'interrupt', { by: 'system', deps });
    system('focus.release', 'session.close', { why: s.until <= now ? 'until' : 'paused' }, `${quoted(task.title)}: its held time is free again`, row);
    return 'released';
  }
  if (s.state === 'paused' && s.pause_kind === 'interruption' && dayEnded(db, now, s)) {
    const { row } = facts(db, now, s, 'lapse');
    system('focus.lapse', 'session.close', { why: 'day_ended' }, `${quoted(task.title)}: the session ended with the day`, row);
    return 'lapsed';
  }
  return null;
}

/**
 * Why a session at its until does not go on by itself (null: it does). When going on cannot be
 * judged (the planner or its settings throw), 'unjudged': Flow does not go on by itself with
 * something it could not check, and the session ends at its until.
 */
function whyNotContinue(db, now, deps, s, profile, stepMs) {
  try {
    return judgeContinue(db, now, deps, s, profile, stepMs);
  } catch (e) {
    console.warn(`going on could not be judged: ${e.message}`);
    return 'unjudged';
  }
}

function judgeContinue(db, now, deps, s, profile, stepMs) {
  if (levelOf(db, deps, 'session.continue') !== 'auto') return 'off';
  if (now - s.until > LATE_MS) return 'late';
  if (s.until + stepMs - s.held_from > profile.focus.max * MIN) return 'longest_session';
  // The question is asked with the task as going on would leave it: the minutes run so far are on
  // it (as facts() writes them), so neither plan still owes them and the plan with the extra time is
  // the one the replan after it makes.
  const task = taskOf(db, s.task_id);
  const went = step(s, 'continue', { now, until: s.until + stepMs, taskDoneAt: task.done_at });
  const read = planInput(db, now, deps);
  const input = {
    ...read,
    tasks: read.tasks.map((t) => (t.id === s.task_id && went.add_minutes ? { ...t, done_minutes: (t.done_minutes ?? 0) + went.add_minutes, done_at: went.done_at } : t)),
    session: { task_id: s.task_id, from: s.held_from ?? s.started_at, until: s.until, state: s.state, paused_at: s.paused_at },
  };
  const plan = readPlan(db);
  const check = checkExtension(input, plan, { minutes: stepMs / MIN, stop: firstStop(input, plan, task, s.until), own: true });
  if (check.verdict === 'yes') return null;
  // stop: something not the owner's to move; short: a date would be missed; would_move: other work would move or go unplanned.
  return check.stop ? 'stop' : check.verdict === 'no' ? 'short' : 'would_move';
}

/** Whether the owner's day in which the interruption began has ended (the rollover). */
function dayEnded(db, now, s) {
  const { rollover } = profileValues(db);
  const day = (ts) => {
    const d = new Date(ts - rollover * MIN);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  };
  return day(now) !== day(s.paused_at);
}

// ---------- undo (section D of the addendum) ----------

/** Undo of a start: exact or refused. */
function undoStart(db, entry, now) {
  const { session_id: id } = JSON.parse(entry.reason);
  const s = rowOf(db, id);
  if (!s || s.open !== 1 || s.state !== 'running' || s.counted_minutes || s.paused_ms || s.interruptions || s.extended_minutes || s.continued_minutes) {
    throw new UndoError('moved_on', 'Not taken back: that session has changed since it started. Nothing was changed.');
  }
  const ran = settle(s, now, null).active_ms;
  if (ran >= UNDO_START_MS) {
    const task = taskOf(db, s.task_id);
    throw new UndoError('moved_on', `Not taken back: ${quoted(task.title)} has been running for ${Math.floor(ran / MIN)} minutes. Use Stop for now, or Discard this session. Nothing was changed.`);
  }
  const before = JSON.parse(entry.plan_before);
  const kept = new Set(before.blocks.map((b) => `${b.id}|${b.start_ts}|${b.end_ts}`));
  db.prepare('DELETE FROM focus_sessions WHERE id = ?').run(id);
  for (const b of db.prepare('SELECT id, start_ts, end_ts FROM schedule_blocks WHERE task_id = ? AND locked = 0 AND start_ts <= ? AND end_ts > ?').all(s.task_id, now, now)) {
    if (!kept.has(`${b.id}|${b.start_ts}|${b.end_ts}`)) db.prepare('DELETE FROM schedule_blocks WHERE id = ?').run(b.id);
  }
  // The task's own pins as the owner set them: the session's minutes may have shortened one (a block
  // takes at most what its task has left), and the plan given back keeps pins as they are stored.
  const pin = db.prepare('UPDATE schedule_blocks SET start_ts = ?, end_ts = ? WHERE id = ? AND task_id = ? AND locked = 1');
  for (const b of before.blocks.filter((x) => x.locked && x.task_id === s.task_id)) pin.run(b.start_ts, b.end_ts, b.id, s.task_id);
  return [];
}

/** Undo of an extension: only before the extra time begins. */
function undoExtend(db, entry, now) {
  const reason = JSON.parse(entry.reason);
  const s = rowOf(db, reason.session_id);
  if (!s || s.open !== 1 || s.state !== 'running' || s.until !== reason.until_after || now >= reason.until_before) {
    throw new UndoError('moved_on', 'Not taken back: the extra time has already begun. Nothing was changed.');
  }
  db.prepare('UPDATE focus_sessions SET until = ?, extended_minutes = extended_minutes - ? WHERE id = ?').run(reason.until_before, reason.granted, s.id);
  db.prepare('UPDATE schedule_blocks SET end_ts = ? WHERE task_id = ? AND locked = 0 AND start_ts < ? AND end_ts = ?').run(reason.until_before, s.task_id, reason.until_before, reason.until_after);
  return [];
}

COMPENSATORS.set('focus.start', undoStart);
COMPENSATORS.set('focus.extend', undoExtend);
// A session changed after an act with row images (every change of one leaves a focus action line; a
// refused extension's failure line changes nothing): the plan before that act no longer holds it.
PLAN_INPUTS.push((db, entry) => Boolean(db.prepare("SELECT 1 FROM journal WHERE verb LIKE 'focus.%' AND kind = 'action' AND rowid > (SELECT rowid FROM journal WHERE id = ?)").get(entry.id)));
