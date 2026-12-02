// Pure scheduling algorithm — no database, no clock. scheduler.js feeds it.
import { randomUUID } from 'node:crypto';

const MIN = 60 * 1000;
const GRANULARITY = 15 * MIN;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const PRIORITY_RANK = { asap: 0, high: 1, medium: 2, low: 3 };

export function parseHM(hm) {
  const [h, m] = hm.split(':').map(Number);
  return (h * 60 + m) * MIN;
}

export function mergeIntervals(intervals) {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [s, e] of sorted) {
    if (out.length && s <= out[out.length - 1][1]) {
      out[out.length - 1][1] = Math.max(out[out.length - 1][1], e);
    } else {
      out.push([s, e]);
    }
  }
  return out;
}

// Subtract a sorted, merged list of busy intervals from one window.
export function subtractBusy(winStart, winEnd, busy) {
  const free = [];
  let cursor = winStart;
  for (const [bs, be] of busy) {
    if (be <= cursor) continue;
    if (bs >= winEnd) break;
    if (bs > cursor) free.push({ start: cursor, end: Math.min(bs, winEnd) });
    cursor = Math.max(cursor, be);
    if (cursor >= winEnd) break;
  }
  if (cursor < winEnd) free.push({ start: cursor, end: winEnd });
  return free;
}

// Free slots inside the given hours config over the horizon, minus events and elapsed time.
export function computeFreeSlots(hoursByDay, busy, startFrom, horizonEnd) {
  const slots = [];
  const cursor = new Date(startFrom);
  cursor.setHours(0, 0, 0, 0);
  while (cursor.getTime() < horizonEnd) {
    const wh = hoursByDay[WEEKDAYS[cursor.getDay()]];
    if (wh?.enabled) {
      const dayStart = cursor.getTime();
      const winStart = Math.max(dayStart + parseHM(wh.start), startFrom);
      const winEnd = Math.min(dayStart + parseHM(wh.end), horizonEnd);
      if (winEnd > winStart) slots.push(...subtractBusy(winStart, winEnd, busy));
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  return slots;
}

export function taskOrder(a, b) {
  // In-progress work first, then ASAP, then earliest deadline, then priority.
  const prog = (t) => (t.status === 'in_progress' ? 0 : 1);
  if (prog(a) !== prog(b)) return prog(a) - prog(b);
  const asap = (t) => (t.priority === 'asap' ? 0 : 1);
  if (asap(a) !== asap(b)) return asap(a) - asap(b);
  const dl = (t) => t.deadline_ts ?? Infinity;
  if (dl(a) !== dl(b)) return dl(a) - dl(b);
  const pr = (t) => PRIORITY_RANK[t.priority]; // priorities are validated on save
  if (pr(a) !== pr(b)) return pr(a) - pr(b);
  return a.created_at - b.created_at;
}

/**
 * Plan open tasks into free time. Work tasks go into work hours, personal tasks
 * into personal hours (earliest-deadline-first, chunks no smaller than
 * min_chunk_minutes). The two windows may overlap, so placements are tracked
 * globally and never double-book a moment.
 *
 * @param {object} p
 * @param {object[]} p.tasks   open tasks (todo / in_progress)
 * @param {{start_ts:number,end_ts:number}[]} p.events  timed (non all-day) events
 * @param {object} p.settings  { horizonDays, workHours, personalHours }
 * @param {number} p.now
 * @param {() => string} [p.makeId]
 */
export function planSchedule({ tasks, events, settings, now, makeId = randomUUID }) {
  const startFrom = Math.ceil(now / GRANULARITY) * GRANULARITY;
  const horizonEnd = now + settings.horizonDays * 24 * 60 * 60 * 1000;

  const busy = mergeIntervals(
    events.filter((e) => e.end_ts > startFrom && e.start_ts < horizonEnd).map((e) => [e.start_ts, e.end_ts]),
  );

  const pools = {
    work: computeFreeSlots(settings.workHours, busy, startFrom, horizonEnd),
    personal: computeFreeSlots(settings.personalHours, busy, startFrom, horizonEnd),
  };

  const blocks = [];
  const placements = []; // chunks already booked, shared across both pools
  const health = {};
  for (const task of [...tasks].sort(taskOrder)) {
    const pool = pools[task.category === 'personal' ? 'personal' : 'work'];
    let remaining = task.duration_minutes * MIN;
    const minChunk = Math.min(task.min_chunk_minutes * MIN, remaining);
    let lastEnd = null;
    for (const slot of pool) {
      if (remaining <= 0) break;
      for (const w of subtractBusy(slot.start, slot.end, mergeIntervals(placements))) {
        if (remaining <= 0) break;
        const available = w.end - w.start;
        if (available < Math.min(minChunk, remaining)) continue;
        const chunk = Math.min(remaining, available);
        blocks.push({ id: makeId(), task_id: task.id, start_ts: w.start, end_ts: w.start + chunk });
        placements.push([w.start, w.start + chunk]);
        lastEnd = w.start + chunk;
        remaining -= chunk;
      }
    }
    const missesDeadline = task.deadline_ts != null && lastEnd != null && lastEnd > task.deadline_ts;
    health[task.id] = {
      unscheduledMinutes: Math.round(remaining / MIN),
      atRisk: missesDeadline || remaining > 0,
      missesDeadline,
    };
  }
  return { blocks, health };
}
