// Reset My Day (docs/SCHEDULING.md §9): the rest of today planned again from now, as one act that
// undo takes back. Every event and pin is kept, work already reported is counted, later days move
// only as an ordinary replan would move them. Takes db and now; never imports ./db.js.
import { replan, actOn, planBefore } from './scheduler.js';
import { profileValues } from './profile.js';
import { dayOf, daySpan } from './day-windows.js';
import { clockOf } from './journal.js';
import { movedBetween } from './today.js';

const MIN = 60 * 1000;
/** At most this many things moved, and this many dates short, are named. */
const MOVED_LISTED = 5;
const SHORT_LISTED = 3;
const DEADLINE_KINDS = new Set(['hard_deadline_miss', 'window_too_small']);

/**
 * Plan the rest of today (the owner's day by the rollover) again from now, letting go of today's
 * unpinned blocks, begun or ahead, with day shape on and off: replan reason `day.reset` with
 * `rebuildDay: { from, to, ahead: true }`, as one plan-only act (`day.reset`, by `actor`, linked
 * to the sentence `captureId` when said) that keeps the plan before for its undo. A reset that
 * changes no block stores no plan and leaves no line (`changed: false`, `journal: null`).
 * deps = as replan's
 * → { day, changed, schedule, moved, moved_count, later_minutes, kept: { events, pins },
 *     short: [{ task_id, title, deadline_ts, short_minutes }], journal }
 */
export function resetMyDay(db, now, deps, { actor = 'user', captureId } = {}) {
  const { rollover } = profileValues(db);
  const day = dayOf(now, rollover);
  const span = daySpan(day, rollover);
  const before = planBefore(db);
  const { value: schedule, journal, link } = actOn(db, {
    actor, verb: 'day.reset', captureId, planOnly: true, entity: { type: 'day', id: day },
    summary: `Planned the rest of today again from ${clockOf(now)}`,
    changed: (s) => s.planId !== before.plan_id,
  }, () => replan(db, 'day.reset', now, deps, { inputsChanged: true, rebuildDay: { ...span, ahead: true } }), { makeId: deps.makeId, now: () => now });
  link(schedule);
  const tasks = new Map(db.prepare('SELECT id, title, deadline_ts FROM tasks').all().map((t) => [t.id, t]));
  const moved = movedBetween(before.blocks, schedule.blocks, tasks, { from: now, to: span.to, next: now, dayEnd: span.to });
  // What was planned for the rest of today and is now on a later day, task by task.
  const today = (blocks, id) => blocks.filter((b) => b.task_id === id).reduce((sum, b) => sum + Math.max(0, Math.min(b.end_ts, span.to) - Math.max(b.start_ts, now)), 0);
  const ids = new Set(before.blocks.map((b) => b.task_id));
  const later = [...ids].reduce((sum, id) => sum + Math.max(0, today(before.blocks, id) - today(schedule.blocks, id)), 0);
  const short = schedule.issues.filter((i) => DEADLINE_KINDS.has(i.kind) && tasks.has(i.task_id))
    .map((i) => ({ task_id: i.task_id, title: tasks.get(i.task_id).title, deadline_ts: tasks.get(i.task_id).deadline_ts, short_minutes: i.shortfall_minutes }))
    .sort((a, b) => a.deadline_ts - b.deadline_ts || (a.task_id < b.task_id ? -1 : 1)).slice(0, SHORT_LISTED);
  const events = db.prepare('SELECT COUNT(*) AS n FROM events WHERE all_day = 0 AND end_ts > ? AND start_ts < ?').get(now, span.to).n;
  const pins = schedule.blocks.filter((b) => b.locked && b.end_ts > now && b.start_ts < span.to).length;
  return {
    day,
    changed: journal !== null,
    schedule,
    moved: moved.slice(0, MOVED_LISTED),
    moved_count: moved.length,
    later_minutes: Math.round(later / MIN),
    kept: { events, pins },
    short,
    journal,
  };
}
