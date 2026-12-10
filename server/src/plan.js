// Pure scheduling algorithm — no database, no clock. scheduler.js feeds it.
import { randomUUID } from 'node:crypto';

const MIN = 60 * 1000;
/** Every start the planner chooses is on this grid. */
export const GRID_MS = 15 * MIN;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const PRIORITY_RANK = { asap: 0, high: 1, medium: 2, low: 3 };

/** What the planner may never break (it reports instead) and what it may trade away (docs/SCHEDULING.md §4). */
export const HARD_INPUTS = ['event', 'locked_block', 'frozen_block', 'availability', 'earliest_start', 'hard_deadline'];
export const SOFT_INPUTS = ['previous_position', 'soft_deadline', 'priority'];

const ceilGrid = (t) => Math.ceil(t / GRID_MS) * GRID_MS;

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

/**
 * The availability windows of `hoursByDay` between `from` and `to`, by the local clock: each edge is
 * set with the local-clock setters on that day, so a clock change moves nothing. An end past 24:00
 * runs into the next day; an end not after the start is no window. → [[start, end]], in order
 */
export function dayWindows(hoursByDay, from, to) {
  const windows = [];
  const day = new Date(from);
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - 1); // a window of the day before may run past midnight
  while (day.getTime() < to) {
    const hours = hoursByDay[WEEKDAYS[day.getDay()]];
    if (hours?.enabled) {
      const start = new Date(day).setHours(0, parseHM(hours.start) / MIN, 0, 0);
      const end = new Date(day).setHours(0, parseHM(hours.end) / MIN, 0, 0);
      const s = Math.max(start, from);
      const e = Math.min(end, to);
      if (end > start && e > s) windows.push([s, e]);
    }
    day.setDate(day.getDate() + 1);
  }
  return mergeIntervals(windows);
}

/** Free time as a sorted list of disjoint [start, end], every start on the grid. */
function freeList(hoursByDay, busy, from, to) {
  const list = [];
  for (const [ws, we] of dayWindows(hoursByDay, from, to)) {
    for (const f of subtractBusy(ws, we, busy)) {
      const start = ceilGrid(f.start);
      if (start < f.end) list.push([start, f.end]);
    }
  }
  return list;
}

// Free slots inside the given hours config over the horizon, minus events and elapsed time.
export function computeFreeSlots(hoursByDay, busy, startFrom, horizonEnd) {
  return freeList(hoursByDay, busy, startFrom, horizonEnd).map(([start, end]) => ({ start, end }));
}

/** Index of the first interval of `list` that ends after `t`. */
function firstEndingAfter(list, t) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid][1] > t) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Remove [s, e) from a free list; what remains after it starts on the next grid point. */
function cut(list, s, e) {
  let i = firstEndingAfter(list, s);
  while (i < list.length && list[i][0] < e) {
    const [a, b] = list[i];
    const parts = [];
    if (a < s) parts.push([a, s]);
    const after = ceilGrid(e);
    if (after < b) parts.push([after, b]);
    list.splice(i, 1, ...parts);
    i += parts.length;
  }
}

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function taskOrder(a, b) {
  // In-progress work first, then ASAP, then earliest deadline, then priority, then age, then id.
  const prog = (t) => (t.status === 'in_progress' ? 0 : 1);
  if (prog(a) !== prog(b)) return prog(a) - prog(b);
  const asap = (t) => (t.priority === 'asap' ? 0 : 1);
  if (asap(a) !== asap(b)) return asap(a) - asap(b);
  const dl = (t) => t.deadline_ts ?? Infinity;
  if (dl(a) !== dl(b)) return dl(a) - dl(b);
  const pr = (t) => PRIORITY_RANK[t.priority]; // priorities are validated on save
  if (pr(a) !== pr(b)) return pr(a) - pr(b);
  return a.created_at - b.created_at || byId(a, b);
}

/** Order of the first pass: hard deadlines, earliest first; ties by priority, age, id. */
export function hardOrder(a, b) {
  if (a.deadline_ts !== b.deadline_ts) return a.deadline_ts - b.deadline_ts;
  const pr = (t) => PRIORITY_RANK[t.priority];
  if (pr(a) !== pr(b)) return pr(a) - pr(b);
  return a.created_at - b.created_at || byId(a, b);
}

/** A task with a deadline it must meet. */
const isHard = (t) => t.deadline_ts != null && t.deadline_kind === 'hard';
/** Minutes of work still to plan, in ms: the estimate less what is already done. */
const leftOf = (t) => Math.max(0, t.duration_minutes - (t.done_minutes ?? 0)) * MIN;

/**
 * Place `need` ms of a task into `own` (its area's free list) from `from` on, cutting every piece
 * out of both lists. The minimum block is `m = min(minChunk, need)`: a piece shorter than `m` is
 * skipped, and a piece is shortened when taking all of it would leave a remainder below `m`.
 * → the pieces placed, and what is left unplaced
 */
function place(need, minChunk, own, other, from) {
  const m = Math.min(minChunk, need);
  const pieces = [];
  let i = firstEndingAfter(own, from);
  while (need > 0 && i < own.length) {
    const start = Math.max(own[i][0], from);
    const avail = own[i][1] - start;
    let take = Math.min(avail, need);
    if (take < need && need - take < m) take = need - m;
    if (take < m) {
      i += 1;
      continue;
    }
    pieces.push([start, start + take]);
    cut(own, start, start + take);
    cut(other, start, start + take);
    need -= take;
    i = firstEndingAfter(own, start + take);
  }
  return { pieces, left: need };
}

/**
 * Plan open tasks into free time. Work tasks go into work hours, personal tasks
 * into personal hours, chunks no smaller than min_chunk_minutes. Two passes over
 * the same free time: hard deadlines first (hardOrder), then everything else
 * (taskOrder). The two windows may overlap, so placements are cut out of both and
 * never double-book a moment.
 *
 * @param {object} p
 * @param {object[]} p.tasks   open tasks (todo / in_progress); optional deadline_kind ('hard' | 'soft'),
 *   earliest_start_ts, done_minutes
 * @param {{start_ts:number,end_ts:number}[]} p.events  timed (non all-day) events
 * @param {object} p.settings  { horizonDays, workHours, personalHours }
 * @param {number} p.now
 * @param {() => string} [p.makeId]
 */
export function planSchedule({ tasks, events, settings, now, makeId = randomUUID }) {
  const startFrom = ceilGrid(now);
  const horizonEnd = now + settings.horizonDays * 24 * 60 * 60 * 1000;

  const busy = mergeIntervals(
    events.filter((e) => e.end_ts > startFrom && e.start_ts < horizonEnd).map((e) => [e.start_ts, e.end_ts]),
  );
  const free = {
    work: freeList(settings.workHours, busy, startFrom, horizonEnd),
    personal: freeList(settings.personalHours, busy, startFrom, horizonEnd),
  };

  const blocks = [];
  const health = {};
  const order = [...tasks.filter(isHard).sort(hardOrder), ...tasks.filter((t) => !isHard(t)).sort(taskOrder)];
  for (const task of order) {
    const area = task.category === 'personal' ? 'personal' : 'work';
    const from = Math.max(startFrom, ceilGrid(task.earliest_start_ts ?? startFrom));
    const { pieces, left } = place(leftOf(task), task.min_chunk_minutes * MIN,
      free[area], free[area === 'work' ? 'personal' : 'work'], from);
    for (const [start_ts, end_ts] of pieces) blocks.push({ id: makeId(), task_id: task.id, start_ts, end_ts });
    const lastEnd = pieces.length ? pieces[pieces.length - 1][1] : null;
    const missesDeadline = task.deadline_ts != null && lastEnd != null && lastEnd > task.deadline_ts;
    health[task.id] = {
      unscheduledMinutes: Math.round(left / MIN),
      atRisk: missesDeadline || left > 0,
      missesDeadline,
    };
  }
  blocks.sort((a, b) => a.start_ts - b.start_ts || (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0));
  return { blocks, health };
}
