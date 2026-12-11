// The scheduler service: reads the planner's inputs, plans, and stores the differences. Plans on
// every write and when the tick finds a reason; never on a read. Takes the database and the time
// as arguments; never imports ./db.js.
import { performance } from 'node:perf_hooks';
import { planSchedule } from './plan.js';
import { readPlan, storePlan, getKv, setKv, deleteKv } from './plan-store.js';
import { dayKey } from './recurrence.js';

/**
 * Replans that nothing but the clock asked for: no input was changed through the API. Their issues
 * are compared apart from the passage of time (plan-store.js storePlan), unless the caller says the
 * inputs did change (`inputsChanged`: a calendar sync that changed events).
 */
export const CLOCK_REASONS = new Set(['tick', 'retry', 'startup', 'calendar.synced']);

/**
 * Read the inputs and plan. Writes nothing.
 * deps = { getSettings(), makeId() }      options = { fresh? }
 * → the pure planner's result
 */
export function computePlan(db, now, deps, options = {}) {
  return planSchedule({
    tasks: db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')").all(),
    events: db.prepare('SELECT id, title, start_ts, end_ts FROM events WHERE all_day = 0').all(),
    settings: deps.getSettings(),
    now,
    previous: db.prepare('SELECT id, task_id, start_ts, end_ts, seq, locked FROM schedule_blocks').all(),
    fresh: Boolean(options.fresh),
    makeId: deps.makeId,
  });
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
