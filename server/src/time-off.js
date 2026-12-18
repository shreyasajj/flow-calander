// Taking the time a check found (docs/API.md §4c.5): the same check as GET /api/freedom/check, then
// one write, an ordinary event called "Time off", as one act that undo takes back. A hard date is
// never given up unless asked with `force`. Takes db and now; never imports ./db.js.
import { checkFreedom, CheckError } from './today.js';
import { replan, actOn } from './scheduler.js';
import { normalizeTravel } from './tasks.js';
import { clockOf } from './journal.js';

export const TIME_OFF_TITLE = 'Time off';
const TIME_OFF_COLOR = '#0984e3';

/** Insert a one-off event Flow owns (POST /api/events, and time taken off). */
export function insertEvent(db, event) {
  db.prepare(`INSERT INTO events (id, title, start_ts, end_ts, color, created_at, updated_at, version, travel_before_minutes, travel_after_minutes, travel_set, location)
    VALUES (@id, @title, @start_ts, @end_ts, @color, @created_at, @updated_at, @version, @travel_before_minutes, @travel_after_minutes, @travel_set, @location)`)
    .run({ travel_set: 0, location: null, ...event });
}

/**
 * POST /api/freedom/take: check the span exactly as GET /api/freedom/check does (`after_current` is
 * not accepted: that is an extension), then:
 * - a "Time off" event already covering it: { status: 200, body: { ok: true, already: true, event } }, nothing written;
 * - `no` without `force`: { status: 200, body: { ...the check's answer, ok: false, code: 'not_feasible' } }, nothing written;
 * - else one act (`time.off`, reason { verdict, forced, late }): the event (or, when a "Time off" event
 *   already runs into the span, that event made longer to its end), then a replan (reason
 *   `time.off`): { status: 201, body: { ok: true, verdict, event, moved, moved_count, late,
 *   unplanned_minutes, pinned_inside, schedule, journal, forced? } } (the check's own figures).
 * Throws CheckError (400) as the check does, and for `force` that is not true or false.
 * deps = replan's deps      who = { actor, captureId? }
 */
export function takeTime(db, now, deps, { span, minutes, from, force }, { actor = 'user', captureId } = {}) {
  if (span === 'after_current') throw new CheckError({ span: 'invalid' });
  if (force !== undefined && typeof force !== 'boolean') throw new CheckError({ force: 'invalid' });
  const check = checkFreedom(db, now, deps, { span, minutes, from });
  const { from: start, to: end } = check.span;
  const already = db.prepare(`SELECT * FROM events WHERE title = ? AND source_id IS NULL AND series_id IS NULL AND all_day = 0
    AND start_ts <= ? AND end_ts >= ? ORDER BY start_ts LIMIT 1`).get(TIME_OFF_TITLE, start, end);
  if (already) return { status: 200, body: { ok: true, already: true, event: already } };
  if (check.verdict === 'no' && !force) return { status: 200, body: { ...check, ok: false, code: 'not_feasible' } };
  const forced = check.verdict === 'no';
  // Time off already running into the span (another hour asked for while in one): made longer, not doubled.
  const running = db.prepare(`SELECT * FROM events WHERE title = ? AND source_id IS NULL AND series_id IS NULL AND all_day = 0
    AND start_ts <= ? AND end_ts >= ? AND end_ts < ? ORDER BY end_ts DESC LIMIT 1`).get(TIME_OFF_TITLE, start, start, end);
  const event = running
    ? { ...running, end_ts: end, updated_at: now, version: running.version + 1 }
    : { id: deps.makeId(), title: TIME_OFF_TITLE, start_ts: start, end_ts: end, color: TIME_OFF_COLOR, created_at: now, updated_at: now, version: 1, ...normalizeTravel({}) };
  const { journal, link } = actOn(db, {
    actor, captureId, verb: 'time.off', entity: { type: 'event', id: event.id },
    summary: `Time off ${clockOf(event.start_ts)}–${clockOf(end)}`,
    reason: { verdict: check.verdict, forced, late: check.late.map((l) => l.task_id) },
  }, () => (running
    ? db.prepare('UPDATE events SET end_ts = ?, updated_at = ?, version = ? WHERE id = ?').run(end, now, event.version, event.id)
    : insertEvent(db, event)), { makeId: deps.makeId, now: () => now });
  const schedule = link(replan(db, 'time.off', now, deps, { inputsChanged: true }));
  const { verdict, moved, moved_count: movedCount, late, unplanned_minutes: unplanned, pinned_inside: pinned } = check;
  return {
    status: 201,
    body: { ok: true, verdict, event, moved, moved_count: movedCount, late, unplanned_minutes: unplanned, pinned_inside: pinned, schedule, journal, ...(forced ? { forced: true } : {}) },
  };
}
