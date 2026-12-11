// The scheduler service: reads the planner's inputs, plans, and stores the differences. Plans on
// every write and when the tick finds a reason; never on a read. Takes the database and the time
// as arguments; never imports ./db.js.
import { performance } from 'node:perf_hooks';
import { planSchedule, horizonEndOf } from './plan.js';
import { readDayModel } from './day-profiles.js';
import { expandWindows, expandBusy } from './day-windows.js';
import { readPlan, storePlan, getKv, setKv, deleteKv } from './plan-store.js';
import { dayKey } from './recurrence.js';

/**
 * Replans that nothing but the clock asked for: no input was changed through the API. Their issues
 * are compared apart from the passage of time (plan-store.js storePlan), unless the caller says the
 * inputs did change (`inputsChanged`: a calendar sync that changed events).
 */
export const CLOCK_REASONS = new Set(['tick', 'retry', 'startup', 'calendar.synced']);

const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;

/** Each event's travel buffers as busy time of type travel, naming the event: [start − before, start) and [end, end + after). */
function eventTravel(events) {
  return events.flatMap((e) => [
    ...(e.travel_before_minutes ? [{ start_ts: e.start_ts - e.travel_before_minutes * MIN, end_ts: e.start_ts, type: 'travel', event_id: e.id }] : []),
    ...(e.travel_after_minutes ? [{ start_ts: e.end_ts, end_ts: e.end_ts + e.travel_after_minutes * MIN, type: 'travel', event_id: e.id }] : []),
  ]);
}

/**
 * The planner's input, read from the database. Writes nothing. Availability comes from the day
 * profiles (availability_windows, the weekday map, overrides), expanded from 24 hours before now
 * (or the start of an earlier stored block that has not ended) to the horizon: the planner judges a
 * block in progress and a pin against windows that began before now. Busy time is the commute of
 * office days and each timed event's travel buffers. The weekday hours of the settings are not
 * passed: the tables hold them.
 * deps = { getSettings(), makeId() }      options = { fresh? }
 */
export function planInput(db, now, deps, options = {}) {
  const { horizonDays } = deps.getSettings();
  const previous = db.prepare('SELECT id, task_id, start_ts, end_ts, seq, locked FROM schedule_blocks').all();
  const from = Math.min(now - DAY, ...previous.filter((b) => b.end_ts > now).map((b) => b.start_ts));
  const to = horizonEndOf({ horizonDays }, now);
  const model = readDayModel(db);
  const events = db.prepare('SELECT id, title, start_ts, end_ts, travel_before_minutes, travel_after_minutes FROM events WHERE all_day = 0').all();
  return {
    tasks: db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')").all(),
    events: events.map(({ travel_before_minutes: _b, travel_after_minutes: _a, ...e }) => e),
    settings: { horizonDays },
    now,
    previous,
    fresh: Boolean(options.fresh),
    windows: expandWindows(model, from, to),
    busy: [...expandBusy(model, {}, from, to), ...eventTravel(events)],
    makeId: deps.makeId,
  };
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
 * `now`) when it changes.
 * deps = { getSettings(), refreshSeries(now) → occurrences written, makeId(), emit(type, payload) }
 * options = { fresh?, inputsChanged? }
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
    deleteKv(db, 'plan_dirty');
    setKv(db, 'plan_day', dayKey(now));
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
 * passed), 'new_day' (the local day differs from kv plan_day), or null. Reads only.
 */
export function planDue(db, now) {
  if (getKv(db, 'plan_dirty')) return 'dirty';
  if (db.prepare('SELECT 1 FROM schedule_blocks WHERE end_ts <= ? LIMIT 1').get(now)) return 'block_ended';
  if (getKv(db, 'plan_day') !== dayKey(now)) return 'new_day';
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
