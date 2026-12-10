// Pure scheduling algorithm — no database, no clock; imports only plan-issues.js. scheduler.js
// feeds it the open tasks, timed events, settings, the time and the stored blocks, and stores the result.
import { randomUUID } from 'node:crypto';
import { findIssues, isHard, leftOf, timeBefore } from './plan-issues.js';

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

/** Blocks that start before now + this are kept where they are while they stay valid. */
export const FREEZE_MINUTES = 120;
const DAY = 24 * 60 * MIN;
const PINNED = 0;
const FROZEN = 1;
const KEPT = 2;

const byStart = (a, b) => a.start_ts - b.start_ts || byId(a, b);
const areaOf = (t) => (t.category === 'personal' ? 'personal' : 'work');
/** Whether [s, e) lies inside one interval of a free list. */
function contains(list, s, e) {
  const i = firstEndingAfter(list, s);
  return i < list.length && list[i][0] <= s && e <= list[i][1];
}

/**
 * One run of the planner. Previous blocks that have not ended are offered their place first, class
 * by class (pinned, frozen, kept), each in start order; kept blocks starting before `releaseBefore`
 * are not offered. Then the two passes place what is left into the remaining free time.
 * → { blocks: (carried rows | { task_id, start_ts, end_ts })[], health, byTask }
 */
function run({ tasks, events, settings, now, previous, fresh }, releaseBefore) {
  const startFrom = ceilGrid(now);
  const horizonEnd = now + settings.horizonDays * DAY;
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const remaining = new Map(tasks.map((t) => [t.id, leftOf(t)]));
  const freezeEnd = now + FREEZE_MINUTES * MIN;
  const classOf = (b) => (b.locked ? PINNED : b.start_ts < freezeEnd ? FROZEN : KEPT);
  const candidates = previous
    .filter((b) => b.end_ts > now && taskById.has(b.task_id) && (!fresh || b.locked || b.start_ts <= now))
    .sort((a, b) => classOf(a) - classOf(b) || byStart(a, b));

  // Validity is judged on windows from the start of the earliest offered block (one in progress began before now).
  const windowsFrom = Math.min(startFrom, ...candidates.map((b) => b.start_ts));
  const busy = mergeIntervals(
    events.filter((e) => e.end_ts > windowsFrom && e.start_ts < horizonEnd).map((e) => [e.start_ts, e.end_ts]),
  );
  const free = {
    work: freeList(settings.workHours, busy, windowsFrom, horizonEnd),
    personal: freeList(settings.personalHours, busy, windowsFrom, horizonEnd),
  };
  const take = (s, e) => {
    cut(free.work, s, e);
    cut(free.personal, s, e);
  };

  const blocks = [];
  for (const b of candidates) {
    const task = taskById.get(b.task_id);
    const rem = remaining.get(task.id);
    const end = Math.min(b.end_ts, b.start_ts + rem); // a block takes at most what its task has left
    if (rem <= 0) continue;
    const cls = classOf(b);
    // A pin is where the user put it. Anything else must still be free, in hours, after the earliest
    // start and, when kept beyond the freeze window, not released and not past a hard deadline.
    if (cls !== PINNED && (
      b.start_ts < (task.earliest_start_ts ?? -Infinity)
      || !contains(free[areaOf(task)], b.start_ts, end)
      || (cls === KEPT && (b.start_ts < releaseBefore || (isHard(task) && end > task.deadline_ts)))
    )) continue;
    blocks.push({ id: b.id, task_id: b.task_id, start_ts: b.start_ts, end_ts: end, seq: b.seq, locked: b.locked ? 1 : 0 });
    take(b.start_ts, end);
    remaining.set(task.id, rem - (end - b.start_ts));
  }
  take(windowsFrom, startFrom); // nothing new starts in the past

  const order = [...tasks.filter(isHard).sort(hardOrder), ...tasks.filter((t) => !isHard(t)).sort(taskOrder)];
  for (const task of order) {
    const area = areaOf(task);
    const from = Math.max(startFrom, ceilGrid(task.earliest_start_ts ?? startFrom));
    const { pieces, left } = place(remaining.get(task.id), task.min_chunk_minutes * MIN,
      free[area], free[area === 'work' ? 'personal' : 'work'], from);
    for (const [start_ts, end_ts] of pieces) blocks.push({ task_id: task.id, start_ts, end_ts });
    remaining.set(task.id, left);
  }

  const byTask = new Map(tasks.map((t) => [t.id, []]));
  for (const b of blocks) byTask.get(b.task_id).push(b);
  const health = {};
  for (const task of order) {
    const lastEnd = Math.max(...byTask.get(task.id).map((b) => b.end_ts));
    const left = remaining.get(task.id);
    const missesDeadline = task.deadline_ts != null && lastEnd > task.deadline_ts;
    health[task.id] = { unscheduledMinutes: Math.round(left / MIN), atRisk: missesDeadline || left > 0, missesDeadline };
  }
  return { blocks, health, byTask };
}

/** Tasks with a deadline whose minutes before it fall short of what they have left. */
const lateTasks = (tasks, { byTask }) => tasks.filter((t) => t.deadline_ts != null && timeBefore(byTask.get(t.id), t.deadline_ts) < leftOf(t));
/** (hard shortfall in minutes, tasks that miss a deadline): lower is better, compared in that order. */
function score(tasks, result) {
  const late = lateTasks(tasks, result);
  const shortfall = late.filter(isHard).reduce((sum, t) => sum + leftOf(t) - timeBefore(result.byTask.get(t.id), t.deadline_ts), 0);
  return [shortfall, late.length];
}

/**
 * Plan with every valid kept position (K). When a deadline is late in K, plan again with the kept
 * positions before the latest such deadline released (F; pins and the freeze window stay), and use
 * F only when it scores strictly better.
 */
function bestRun(input) {
  const kept = run(input, -Infinity);
  const late = lateTasks(input.tasks, kept);
  if (!late.length) return kept;
  const latest = Math.max(...late.map((t) => t.deadline_ts));
  const freezeEnd = input.now + FREEZE_MINUTES * MIN;
  if (!input.previous.some((b) => !b.locked && b.start_ts >= freezeEnd && b.start_ts < latest)) return kept;
  const released = run(input, latest);
  const [a, b] = [score(input.tasks, released), score(input.tasks, kept)];
  return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]) ? released : kept;
}

/**
 * Give every block a row: a carried block keeps its own; a task's new blocks, in time order, take
 * over that task's previous rows that were not carried, in time order (unpinned); any other block
 * gets a new id and the smallest seq its task is not using. A row's seq never changes.
 */
function assignRows(blocks, previous, makeId) {
  const carried = new Set(blocks.filter((b) => b.id !== undefined).map((b) => b.id));
  const spare = new Map();
  for (const p of [...previous].sort(byStart)) {
    if (carried.has(p.id)) continue;
    if (!spare.has(p.task_id)) spare.set(p.task_id, []);
    spare.get(p.task_id).push(p);
  }
  const sorted = [...blocks].sort((a, b) => a.start_ts - b.start_ts || (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0));
  const out = [];
  const used = new Map();
  const use = (taskId, seq) => {
    if (!used.has(taskId)) used.set(taskId, new Set());
    used.get(taskId).add(seq);
  };
  for (const b of sorted) {
    if (b.id !== undefined) use(b.task_id, b.seq);
  }
  for (const b of sorted) {
    if (b.id !== undefined) {
      out.push(b);
      continue;
    }
    const row = spare.get(b.task_id)?.shift();
    if (row) {
      out.push({ id: row.id, task_id: b.task_id, start_ts: b.start_ts, end_ts: b.end_ts, seq: row.seq, locked: 0 });
      use(b.task_id, row.seq);
    } else {
      out.push(b); // numbered below, once every reused row has claimed its seq
    }
  }
  return out.map((b) => {
    if (b.id !== undefined) return b;
    let seq = 0;
    while (used.get(b.task_id)?.has(seq)) seq += 1;
    use(b.task_id, seq);
    return { id: makeId(), task_id: b.task_id, start_ts: b.start_ts, end_ts: b.end_ts, seq, locked: 0 };
  });
}

/**
 * Plan open tasks into free time. Work tasks go into work hours, personal tasks
 * into personal hours, chunks no smaller than min_chunk_minutes. Two passes over
 * the same free time: hard deadlines first (hardOrder), then everything else
 * (taskOrder). The two windows may overlap, so placements are cut out of both and
 * never double-book a moment. The previous plan is kept wherever it is still valid:
 * pinned blocks always, the next FREEZE_MINUTES while valid, later blocks unless a
 * deadline needs their time.
 *
 * @param {object} p
 * @param {object[]} p.tasks   open tasks (todo / in_progress); optional deadline_kind ('hard' | 'soft'),
 *   earliest_start_ts, done_minutes
 * @param {{start_ts:number,end_ts:number}[]} p.events  timed (non all-day) events
 * @param {object} p.settings  { horizonDays, workHours, personalHours }
 * @param {number} p.now
 * @param {{ id, task_id, start_ts, end_ts, seq, locked }[]} [p.previous]  the stored blocks
 * @param {boolean} [p.fresh]  ignore previous positions except pinned blocks and a block in progress
 * @param {() => string} [p.makeId]
 * @returns {{ blocks: { id, task_id, start_ts, end_ts, seq, locked }[], health, issues }}
 *   issues: what does not fit, why, and options that were checked (plan-issues.js). Events should
 *   carry `id` and `title` so the reasons can name them.
 */
export function planSchedule({ tasks, events, settings, now, previous = [], fresh = false, makeId = randomUUID }) {
  const input = { tasks, events, settings, now, previous, fresh };
  const best = bestRun(input);
  const blocks = assignRows(best.blocks, previous, makeId);
  // An option is tried on the plan just made, as the replan after taking it will be.
  const trial = (changed) => bestRun({ ...changed, previous: blocks, fresh: false });
  return { blocks, health: best.health, issues: findIssues(input, { blocks, health: best.health }, trial) };
}
