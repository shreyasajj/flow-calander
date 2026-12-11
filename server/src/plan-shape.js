// What a plan holds that is not work: rows the calendar shows between and around blocks. For now
// travel: an event's buffers and a task's way there and back. Pure, like plan.js.
import { horizonEndOf, mergeIntervals } from './plan.js';

const MIN = 60 * 1000;

/** A task's way there and back, in ms. → { before, after } */
export const travelOf = (task) => ({ before: (task.travel_before_minutes ?? 0) * MIN, after: (task.travel_after_minutes ?? 0) * MIN });

const KIND_ORDER = ['recovery', 'transition', 'travel'];
const idOf = (row) => row.task_id ?? row.event_id ?? '';

/**
 * The shape rows of a plan: one `travel` row per event buffer (busy time of type travel, with its
 * `event_id` when it has one) and per task's way there or back around each of its blocks (with
 * `task_id`); rows of one owner that touch or overlap are one; each ends at the horizon at the
 * latest; rows that have ended are left out.
 * → [{ kind: 'travel', start_ts, end_ts, task_id? | event_id? }] in start order (ties: kind, then id)
 */
export function shapeRows({ tasks, busy, settings, now }, blocks) {
  const horizonEnd = horizonEndOf(settings, now);
  const owners = new Map();
  const add = (key, owner, s, e) => {
    if (!owners.has(key)) owners.set(key, { owner, spans: [] });
    owners.get(key).spans.push([s, e]);
  };
  for (const b of busy.filter((x) => x.type === 'travel')) add(`e:${b.event_id ?? ''}`, b.event_id === undefined ? {} : { event_id: b.event_id }, b.start_ts, b.end_ts);
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  for (const b of blocks) {
    const { before, after } = travelOf(taskById.get(b.task_id));
    if (before) add(`t:${b.task_id}`, { task_id: b.task_id }, b.start_ts - before, b.start_ts);
    if (after) add(`t:${b.task_id}`, { task_id: b.task_id }, b.end_ts, b.end_ts + after);
  }
  const rows = [];
  for (const { owner, spans } of owners.values()) {
    for (const [s, e] of mergeIntervals(spans)) {
      const end = Math.min(e, horizonEnd);
      if (end > now && end > s) rows.push({ kind: 'travel', start_ts: s, end_ts: end, ...owner });
    }
  }
  return rows.sort((a, b) => a.start_ts - b.start_ts || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0));
}
