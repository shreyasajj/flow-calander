// The scheduler service: reads the planner's inputs, plans, and stores the differences. Plans on
// every write and when the tick finds a reason; never on a read. Takes the database and the time
// as arguments; never imports ./db.js.
import { performance } from 'node:perf_hooks';
import { planSchedule, horizonEndOf } from './plan.js';
import { NOT_GOING_SQL } from './attendance.js';
import { plannable } from './portfolio.js';
import { waitingOf } from './waiting.js';
import { readDayModel } from './day-profiles.js';
import { expandWindows, expandBusy, daysBetween, dayOf, daySpan, profileFor } from './day-windows.js';
import { startDay } from './day.js';
import { readPlan, storePlan, getKv, setKv, deleteKv, planMemory } from './plan-store.js';
import { profileValues } from './profile.js';
import { dayKey } from './recurrence.js';
import { act, setPlan, dataChanges, clockOf } from './journal.js';
import { waysOf } from './places.js';
import { placesInUse } from './places-read.js';

/** Whether a session holds its time now: running, or paused for a moment with its until still ahead. */
export const heldNow = (s, now) => s.state === 'running' || (s.state === 'paused' && s.pause_kind === 'pause' && s.until > now);

/**
 * What the planner reads of focus sessions (focus-sessions.js): the open session while it holds its
 * time ({ task_id, from, until, state, paused_at }, the planner reads the first three), and the tasks
 * resting until the time a stopped or interrupted session had held runs out (task id → rest_until): a
 * start on the task since (another session of it, later or open; an interrupted session is open
 * and rests itself until resumed), or the time passing, ends it. Reads only.
 */
export function sessionsForPlan(db, now) {
  const s = db.prepare("SELECT * FROM focus_sessions f WHERE open = 1 AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = f.task_id AND t.status IN ('todo', 'in_progress'))").get();
  const session = s && heldNow(s, now) && s.until > now ? { task_id: s.task_id, from: s.held_from ?? s.started_at, until: s.until, state: s.state, paused_at: s.paused_at } : null;
  const rested = {};
  for (const r of db.prepare(`SELECT f.task_id, f.rest_until FROM focus_sessions f WHERE f.rest_until > ?
    AND NOT EXISTS (SELECT 1 FROM focus_sessions g WHERE g.task_id = f.task_id AND (g.started_at > f.started_at OR (g.open = 1 AND g.id <> f.id)))`).all(now)) {
    rested[r.task_id] = Math.max(rested[r.task_id] ?? 0, r.rest_until);
  }
  return { session, rested };
}

/**
 * Replans that nothing but the clock asked for: no input was changed through the API. Their issues
 * are compared apart from the passage of time (plan-store.js storePlan), unless the caller says the
 * inputs did change (`inputsChanged`: a calendar sync that changed events).
 */
export const CLOCK_REASONS = new Set(['tick', 'retry', 'startup', 'calendar.synced']);

const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;

/**
 * Each event's way as busy time of type travel, naming the event: [start − before, start) and [end,
 * end + after). `ways`: places.js waysOf, the owner's own numbers or the place's remembered ones.
 */
function eventTravel(events, ways) {
  return events.flatMap((e) => {
    const { before_minutes: before, after_minutes: after } = ways.get(e.id);
    return [
      ...(before ? [{ start_ts: e.start_ts - before * MIN, end_ts: e.start_ts, type: 'travel', event_id: e.id }] : []),
      ...(after ? [{ start_ts: e.end_ts, end_ts: e.end_ts + after * MIN, type: 'travel', event_id: e.id }] : []),
    ];
  });
}

/**
 * The planner's input, read from the database. Writes nothing. Availability comes from the day
 * profiles (availability_windows, the weekday map, overrides), expanded from 24 hours before now
 * (or the start of an earlier stored block that has not ended) to the horizon: the planner judges a
 * block in progress and a pin against windows that began before now. Busy time is the commute of
 * office days and each timed event's travel buffers. The weekday hours of the settings are not
 * passed: the tables hold them. With day shape on (profile `day_shape`), also: the rules of a day
 * (`shape`), the owner's days by the rollover with each one's target (`days`), the night's sleep
 * as busy time, and from the newest stored plan its shape rows, the blocks that ended a short
 * while ago and what it relaxed. Off, none of these: the planner makes the plan of P3.
 * deps = { getSettings(), makeId() }      options = { fresh?, releaseDay?: 'YYYY-MM-DD' (a date whose day type
 * changed: kept positions from the start of that day on are not offered), rebuildDay?: { from, to, ahead? } (the day
 * planned again from now: Start my day, with day shape on; Reset My Day, on or off),
 * restore?: { blocks, shape, past, relaxed } (a plan remembered by changeDays: its blocks are the kept
 * positions, with the pins and a block in progress as they are now, and its breaks are read) }
 */
export function planInput(db, now, deps, options = {}) {
  const { horizonDays } = deps.getSettings();
  const stored = db.prepare('SELECT id, task_id, start_ts, end_ts, seq, locked FROM schedule_blocks').all();
  const previous = options.restore ? restoredBlocks(stored, options.restore.blocks, now) : stored;
  const from = Math.min(now - DAY, ...previous.filter((b) => b.end_ts > now).map((b) => b.start_ts));
  const to = horizonEndOf({ horizonDays }, now);
  const model = readDayModel(db);
  // What the owner is not going to (marked free, declined) is not given to the planner: it holds no
  // time, has no way there and bounds no free time (8a E2). Its row keys are the ones it always had.
  const events = db.prepare(`SELECT id, title, start_ts, end_ts, travel_before_minutes, travel_after_minutes, location, travel_set FROM events WHERE all_day = 0 AND NOT ${NOT_GOING_SQL}`).all();
  // Phase 12a: each event's way, its own typed numbers or its place's remembered ones, derived here and
  // never copied (places.js waysOf). With no place remembered, the stored columns, as before.
  const ways = waysOf(events, placesInUse(db));
  const profile = profileValues(db);
  const on = profile.day_shape === true;
  // A task resting after a session gave its time up is planned no earlier than that time runs out
  // (in the input only: the stored task is untouched).
  const { session, rested } = sessionsForPlan(db, now);
  // Only an active project's undated work is planned (8a, portfolio.js plannable): a task with a date
  // is planned whatever its project's state, and so is the task of the open session. A task resting
  // after a session of a project that is not active is not: nothing would plan it again when the rest
  // runs out, so a block placed after the rest would stand for work the owner put down.
  // `options.active`: a project planned as if it were active (the limit's what-if, projects-store.js).
  const projects = new Map(db.prepare('SELECT id, status FROM projects').all().map((p) => [p.id, p.id === options.active ? { ...p, status: 'active' } : p]));
  const held = new Set(db.prepare('SELECT task_id FROM focus_sessions WHERE open = 1').all().map((s) => s.task_id));
  // What waits (Phase 8b, waiting.js): derived from the open tasks read here, never stored as released.
  // An undated task with a wait in force is not planned; the act that ends the wait plans it.
  const open = db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')").all();
  const waiting = waitingOf(open);
  const input = {
    tasks: open
      .filter((t) => plannable(t, projects.get(t.project_id), held, waiting))
      .map((t) => (rested[t.id] ? { ...t, earliest_start_ts: Math.max(t.earliest_start_ts ?? rested[t.id], rested[t.id]) } : t)),
    events: events.map(({ travel_before_minutes: _b, travel_after_minutes: _a, location: _l, travel_set: _s, ...e }) => e),
    settings: { horizonDays },
    now,
    previous,
    fresh: Boolean(options.fresh),
    ...(options.releaseDay ? { releaseFrom: daySpan(options.releaseDay, profile.rollover).from } : {}),
    // Start my day (day shape on) and Reset My Day (on or off): the day is planned again from now (plan.js planSchedule).
    ...(options.rebuildDay ? { rebuildDay: options.rebuildDay } : {}),
    windows: expandWindows(model, from, to),
    busy: [...expandBusy(model, on ? { sleep: profile.sleep } : {}, from, to), ...eventTravel(events, ways)],
    makeId: deps.makeId,
    ...(session ? { session } : {}),
    ...(Object.keys(rested).length ? { rested } : {}),
  };
  // Day shape off: nothing more, the plan of P3 (docs/SCHEDULING.md §8).
  if (!on) return input;
  const memory = options.restore ? { shape: options.restore.shape, past: options.restore.past, relaxed: options.restore.relaxed } : planMemory(db);
  return {
    ...input,
    shape: { focus: profile.focus, recovery: profile.recovery, smallTask: profile.smallTask, transition: profile.transition },
    // Each day by the rollover at its day type's own target, else the profile's.
    days: daysBetween(from, to, profile.rollover).map((d) => ({ ...d, percent: profileFor(model, d.day)?.utilisation_percent ?? profile.utilisation })),
    previousShape: memory.shape,
    past: memory.past,
    previousRelaxed: memory.relaxed,
  };
}

/**
 * How many timed events from now to the horizon the owner is not going to (NOT_GOING_SQL): what holds
 * no time in the plan (GET /api/status, 8a E2). Reads only.
 */
export function eventsNotHeld(db, now, settings) {
  return db.prepare(`SELECT COUNT(*) AS n FROM events WHERE all_day = 0 AND ${NOT_GOING_SQL} AND end_ts > ? AND start_ts < ?`).get(now, horizonEndOf(settings, now)).n;
}

/**
 * The windows and busy time of each of the owner's days from today to the horizon, as a string per
 * day: what a change to day types can change. Reads only. → Map(day → string)
 */
function hoursByDay(db, now, deps) {
  const { rollover } = profileValues(db);
  const from = daySpan(dayOf(now, rollover), rollover).from;
  const to = horizonEndOf(deps.getSettings(), now);
  const model = readDayModel(db);
  const items = [...expandWindows(model, from, to), ...expandBusy(model, {}, from, to)];
  return new Map(daysBetween(from, to, rollover).map((d) => [d.day, JSON.stringify(items.filter((x) => x.start_ts < d.to && x.end_ts > d.from))]));
}

/**
 * Run `change` (a write to day types or hours) and say which day, today or later, is the first
 * whose hours it changed: the day a replan releases kept positions from. A change that leaves every
 * day as it was gives null, and so does one to a day before today (history).
 * deps = { getSettings() }      → { value (what `change` gave), releasedFrom: day | null }
 */
export function changedDay(db, now, deps, change) {
  const before = hoursByDay(db, now, deps);
  const value = change();
  const after = hoursByDay(db, now, deps);
  return { value, releasedFrom: [...after.keys()].find((day) => before.get(day) !== after.get(day)) ?? null };
}

/**
 * Change day types (`change`, a write), then replan (reason `day.profile`) with the kept positions
 * released from the first day whose hours it changed (changedDay): that day's work is planned
 * again, and work that left it comes back when it is given back, whichever way it was changed (a
 * date, the weekday map, a day type's windows, the hours of the settings). Nothing changed, nothing
 * released. Pins and a block in progress are kept, as always. A change that wrote nothing to the
 * database plans nothing: the stored plan. `release: false` (an extra window of one date, added or
 * taken away): nothing is released, every kept position stays, as the add_window option was tried
 * (plan.js): only work with no place takes the new time. `remember: key` keeps the plan before the
 * change in kv under `key`; `restore: key` plans from the plan kept there (and forgets it): taking a
 * window away gives back the plan from before it was added, with pins and a block in progress as
 * they are now.
 * deps = as replan's      → { value, schedule, releasedFrom }
 */
export function changeDays(db, now, deps, change, { release = true, remember, restore, plan, reason = 'day.profile' } = {}) {
  const wrote = { get: () => ({ n: dataChanges(db) }) };
  const before = wrote.get().n;
  const kept = remember ? JSON.stringify(planBefore(db)) : null;
  const restored = restore ? getKv(db, restore) : undefined;
  const { value, releasedFrom } = changedDay(db, now, deps, change);
  if (wrote.get().n === before) return { value, schedule: readPlan(db), releasedFrom };
  if (remember) setKv(db, remember, kept);
  if (restore) deleteKv(db, restore);
  // A plan given back (`plan`, an undo; or one remembered under `restore`) releases no day: it is
  // the plan from before the change, with pins and a block in progress as they are now.
  const back = plan ?? (restored ? JSON.parse(restored) : undefined);
  const options = back ? { restore: back } : release && releasedFrom ? { releaseDay: releasedFrom } : {};
  return { value, schedule: replan(db, reason, now, deps, options), releasedFrom };
}

/**
 * The stored plan as the next replan reads it, and the plan it is: { blocks, shape, past, relaxed,
 * plan_id } (changeDays `remember`, an act's plan before).
 */
export function planBefore(db) {
  const blocks = db.prepare('SELECT id, task_id, start_ts, end_ts, seq, locked FROM schedule_blocks ORDER BY start_ts, id').all();
  return { blocks, ...planMemory(db), plan_id: latestPlanId(db) };
}

/** Lines whose replan failed, kept for the plan made after them (kv plan_owed): at most this many, the oldest dropped. */
export const OWED_KEPT = 20;

/**
 * One act (journal.js act) with the plan before it kept for its undo (not for an act recorded
 * without images: it cannot be undone). clock = { makeId, now() }
 * → { value, journal, link(schedule) → schedule, owe() }: link records on the line the plan the
 * act's replan stored, when it stored one (a plan that did not change is not the act's); owe, when
 * that replan failed, keeps the line for the next plan that is stored (replan links it).
 */
export function actOn(db, meta, fn, clock) {
  const before = meta.images === false ? null : planBefore(db);
  const prior = before ? before.plan_id : latestPlanId(db);
  const out = act(db, before ? { planBefore: before, ...meta } : meta, fn, clock);
  const link = (schedule) => {
    if (out.journal && schedule.planId !== prior) setPlan(db, out.journal.id, schedule.planId);
    return schedule;
  };
  const owe = () => {
    if (!out.journal) return;
    setKv(db, 'plan_owed', JSON.stringify([...owedLines(db), out.journal.id].slice(-OWED_KEPT)));
  };
  return { ...out, link, owe };
}

/** The lines kept in kv plan_owed. */
const owedLines = (db) => JSON.parse(getKv(db, 'plan_owed') ?? '[]');

/**
 * After the tick's repair of a failed replan (reason 'retry'): link the plan it stored to every owed
 * line that still exists and has none. Any replan forgets them: a plan another change stored first
 * is that change's, so the owed lines stay unlinked (their plan_id null), and one that stored none
 * has nothing to link.
 */
function payOwed(db, stored, reason) {
  const owed = owedLines(db);
  if (!owed.length) return;
  if (stored.changed && reason === 'retry') {
    for (const id of owed) {
      if (db.prepare('SELECT 1 FROM journal WHERE id = ? AND plan_id IS NULL').get(id)) setPlan(db, id, stored.planId);
    }
  }
  deleteKv(db, 'plan_owed');
}

/** The id of the newest stored plan, or null. */
export const latestPlanId = (db) => db.prepare('SELECT id FROM plans ORDER BY created_at DESC, rowid DESC LIMIT 1').get()?.id ?? null;

/**
 * The blocks a replan keeps when a remembered plan is restored (planInput `restore`): the pins and a
 * block in progress as they are now, and the remembered plan's other blocks where none of those is.
 * A remembered pin whose block is no longer stored at all (the change let it go: an undo gives it
 * back) is a pin again; one still stored is as it is now (unpinned since: unpinned).
 */
function restoredBlocks(stored, remembered, now) {
  // In progress: begun before now. A block that starts this very moment has had no work yet: the remembered plan's own place wins.
  const keep = stored.filter((b) => b.locked || (b.start_ts < now && now < b.end_ts));
  const free = (b) => !keep.some((k) => k.id === b.id || (k.start_ts < b.end_ts && b.start_ts < k.end_ts));
  const gone = (b) => !stored.some((x) => x.id === b.id);
  return [...keep, ...remembered.filter((b) => (!b.locked || gone(b)) && free(b))];
}

/**
 * Read the inputs and plan. Writes nothing.
 * deps = { getSettings(), makeId() }      options = { fresh? }
 * → the pure planner's result
 */
export function computePlan(db, now, deps, options = {}) {
  return planSchedule(planInput(db, now, deps, options));
}

/**
 * Top up repeating events, plan, store the differences, tell listeners: 'plan.changed' when the
 * plan changed, else 'events.changed' when only repeat occurrences were added or moved. On failure
 * sets kv plan_dirty and rethrows; on success clears it. Records kv plan_day (the local day of
 * `now`) and plan_shape_day (the owner's day by the rollover) when they change.
 * deps = { getSettings(), refreshSeries(now) → occurrences written, makeId(), emit(type, payload) }
 * options = { fresh?, inputsChanged?, releaseDay?, rebuildDay?, restore? } (as planInput's)
 * → the stored schedule (readPlan)
 */
export function replan(db, reason, now, deps, options = {}) {
  const started = performance.now();
  let stored;
  let occurrences;
  try {
    occurrences = deps.refreshSeries(now) || 0;
    const plan = computePlan(db, now, deps, options);
    const clock = CLOCK_REASONS.has(reason) && !options.inputsChanged;
    stored = storePlan(db, plan, { reason, now, durationMs: Math.round(performance.now() - started), makeId: deps.makeId, clock });
    payOwed(db, stored, reason);
    deleteKv(db, 'plan_dirty');
    setKv(db, 'plan_day', dayKey(now));
    // The owner's day by the rollover: with day shape on, a new one is a reason to plan.
    setKv(db, 'plan_shape_day', dayOf(now, profileValues(db).rollover));
  } catch (e) {
    setKv(db, 'plan_dirty', '1');
    throw e;
  }
  if (stored.changed) deps.emit('plan.changed', { planId: stored.planId, reason, moved_minutes: stored.moved_minutes });
  else if (occurrences > 0) deps.emit('events.changed', { reason, occurrences });
  return readPlan(db);
}

/**
 * Why the tick should plan now: 'dirty' (a replan failed), 'block_ended' (a stored block's end has
 * passed), 'new_day' (the local day differs from kv plan_day; with day shape on, also the owner's
 * day by the rollover from kv plan_shape_day, so the day's budget follows the owner's day), or
 * null. Reads only.
 */
export function planDue(db, now) {
  if (getKv(db, 'plan_dirty')) return 'dirty';
  if (db.prepare('SELECT 1 FROM schedule_blocks WHERE end_ts <= ? LIMIT 1').get(now)) return 'block_ended';
  if (getKv(db, 'plan_day') !== dayKey(now)) return 'new_day';
  const profile = profileValues(db);
  if (profile.day_shape === true && getKv(db, 'plan_shape_day') !== dayOf(now, profile.rollover)) return 'new_day';
  return null;
}

/**
 * The tick's plan job: replan when planDue gives a reason ('retry' after a failure, else 'tick').
 * → the reason the replan was stored under, or null when nothing was due (then it only read).
 */
export function replanIfDue(db, now, deps) {
  const why = planDue(db, now);
  if (!why) return null;
  const reason = why === 'dirty' ? 'retry' : 'tick';
  replan(db, reason, now, deps);
  return reason;
}

/**
 * Start my day: record the start (day.js startDay) as one act (`day.start`, by `actor`, linked to
 * the sentence `captureId` when said) and, the first time and with day shape on, replan (reason
 * `day.started`) with the day just started planned again from now. With day shape off the start is
 * only recorded. A day already started writes nothing and leaves no line. Throws DayStartError for
 * an `at` or `source` that is refused.
 * deps = as replan's      → { day, started_at, start_source, already_started, schedule, journal }
 */
export function startMyDay(db, now, deps, { at, source, actor = 'user', captureId, policy, reason } = {}) {
  // A start two devices made (Phase 12b) is said as such, under its class, with the keys as its reason.
  const by = source === 'signals' ? ', from two signals' : '';
  const { value: started, journal, link } = actOn(db, {
    actor, verb: 'day.start', captureId, policy, reason, summary: (s) => `Day started at ${clockOf(s.started_at)}${by}`,
  }, () => startDay(db, now, { at, source }), { makeId: deps.makeId, now: () => now });
  const profile = profileValues(db);
  const rebuild = !started.already_started && profile.day_shape === true;
  const schedule = rebuild ? link(replan(db, 'day.started', now, deps, { rebuildDay: daySpan(started.day, profile.rollover) })) : readPlan(db);
  return { ...started, schedule, journal };
}
