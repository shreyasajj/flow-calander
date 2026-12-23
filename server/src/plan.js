// Pure scheduling algorithm — no database, no clock; imports only its pure companions plan-issues.js
// and plan-shape.js (and node:crypto for ids). scheduler.js
// feeds it the open tasks, timed events, settings, the time and the stored blocks, and stores the result.
import { randomUUID } from 'node:crypto';
import { findIssues, isHard, leftOf, timeBefore, countedFrom } from './plan-issues.js';
import {
  shapeRows, travelOf, rulesOf, transitionMinutes, shapeContext, occupy, placeShaped, nextPiece, sessionAfter, needBetween, pastBlocks, breaksInProgress, cutExact, streaksOf, targetDays,
} from './plan-shape.js';

const MIN = 60 * 1000;
/** Every start the planner chooses is on this grid. */
export const GRID_MS = 15 * MIN;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const PRIORITY_RANK = { asap: 0, high: 1, medium: 2, low: 3 };

/** What the planner may never break (it reports instead) and what it may trade away (docs/SCHEDULING.md §4). */
export const HARD_INPUTS = ['event', 'locked_block', 'frozen_block', 'availability', 'earliest_start', 'hard_deadline', 'sleep', 'travel', 'commute'];
export const SOFT_INPUTS = ['previous_position', 'recovery', 'transition', 'utilisation_target', 'focus_length', 'soft_deadline', 'priority'];

const ceilGrid = (t) => Math.ceil(t / GRID_MS) * GRID_MS;
const floorGrid = (t) => Math.floor(t / GRID_MS) * GRID_MS;
const DAY = 24 * 60 * MIN;

/** The end of the planning horizon: `horizonDays` after now, down to the grid, so it holds still as the clock moves. */
export const horizonEndOf = (settings, now) => floorGrid(now + settings.horizonDays * DAY);

export function parseHM(hm) {
  const [h, m] = hm.split(':').map(Number);
  return (h * 60 + m) * MIN;
}

export function mergeIntervals(intervals) {
  // Most lists come in order already (events are read by start): only one that is not is copied and sorted.
  let ordered = true;
  for (let i = 1; ordered && i < intervals.length; i++) ordered = intervals[i - 1][0] <= intervals[i][0];
  const sorted = ordered ? intervals : [...intervals].sort((a, b) => a[0] - b[0]);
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

/**
 * The input's events and hard busy time in [from, to), merged (with travel buffers, or without
 * them: `travel`). Every run of one plan, its rounds of settling and its trials ask for the same
 * lists, so each is merged once per plan (`input.merged`, made by planInput). Read only.
 */
function mergedBusy(input, from, to, travel) {
  const key = `${from} ${to} ${travel}`;
  let merged = input.merged.get(key);
  if (!merged) {
    merged = mergeIntervals([...input.events, ...(travel ? input.busy : input.busy.filter((x) => x.type !== 'travel'))]
      .filter((e) => e.end_ts > from && e.start_ts < to).map((e) => [e.start_ts, e.end_ts]));
    input.merged.set(key, merged);
  }
  return merged;
}

/**
 * The free lists of a run before anything is placed, from `from` to the horizon end `to`: `free`, on
 * the grid, less events and every kind of busy time (freeList); `pads`, exact, where a block and its
 * way there and back may lie (with rules a way may cross an event's travel buffer: one journey; not
 * an event, sleep or a commute; without rules nothing else may be there). Every run of one plan with
 * the same windows and start reads the same, so each is made once (`input.bases`, made by
 * planInput). Read only: a run copies them.
 */
function freeLists(input, from, to) {
  let byFrom = input.bases.get(input.areas);
  if (!byFrom) input.bases.set(input.areas, (byFrom = new Map()));
  let lists = byFrom.get(from);
  if (!lists) {
    const { areas } = input;
    const busy = mergedBusy(input, from, to, true);
    const padBusy = input.shape ? mergedBusy(input, from, to, false) : busy;
    const exact = (list) => clipWindows(list, from, to).flatMap(([s, e]) => subtractBusy(s, e, padBusy).map((f) => [f.start, f.end]));
    lists = {
      free: { work: freeList(areas.work, busy, from, to), personal: freeList(areas.personal, busy, from, to) },
      pads: { work: exact(areas.work), personal: exact(areas.personal) },
    };
    byFrom.set(from, lists);
  }
  return lists;
}

/** The days of the target (targetDays), made once per plan and windows as the free lists are (`input.targets`). Read only. */
function targetsOf(input) {
  let days = input.targets.get(input.areas);
  if (!days) input.targets.set(input.areas, (days = targetDays({ days: input.days, personal: input.areas.personal, hard: mergedBusy(input, -Infinity, Infinity, true), now: input.now })));
  return days;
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

/** What the local clock reads at `t`, as if that reading were UTC: comparable with Date.UTC(...). */
function reading(t) {
  const d = new Date(t);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
}

/**
 * The first moment the local clock reads `minutes` after midnight of the local date (y, m, d);
 * minutes may run past 24:00. A reading the clock skips (the hour it goes forward) is the moment
 * it resumes, not the reading plus the skipped time as `new Date(...)` gives; a reading it shows
 * twice (the hour it goes back) is the first time.
 */
export function localAt(y, m, d, minutes) {
  const t = new Date(y, m, d, 0, minutes).getTime();
  const wall = Date.UTC(y, m, d, 0, minutes);
  const skipped = reading(t) - wall;
  if (skipped <= 0) return t;
  // The clock resumed between t − skipped (it read less) and t: find the first minute it reads `wall` or later.
  let lo = 0;
  let hi = skipped / MIN;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (reading(t - skipped + mid * MIN) >= wall) hi = mid;
    else lo = mid + 1;
  }
  return t - skipped + lo * MIN;
}

/**
 * The availability windows of `hoursByDay` between `from` and `to`, by the local clock: each edge is
 * the moment the local clock reads it on that day (localAt), so a clock change moves nothing. An end
 * past 24:00 runs into the next day; an end not after the start is no window. → [[start, end]], in order
 */
const dayEdges = new WeakMap();
export function dayWindows(hoursByDay, from, to) {
  const windows = [];
  const day = new Date(from);
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - 1); // a window of the day before may run past midnight
  // The edges of one date's hours are the same every time they are asked for (in one zone): a plan
  // without windows asks for the same dates on every run, every trial and every check.
  let edges = dayEdges.get(hoursByDay);
  if (!edges) dayEdges.set(hoursByDay, (edges = new Map()));
  const zone = process.env.TZ;
  while (day.getTime() < to) {
    const hours = hoursByDay[WEEKDAYS[day.getDay()]];
    if (hours?.enabled) {
      const key = `${zone} ${day.getTime()} ${hours.start} ${hours.end}`;
      let edge = edges.get(key);
      if (!edge) edges.set(key, (edge = [hours.start, hours.end].map((hm) => localAt(day.getFullYear(), day.getMonth(), day.getDate(), parseHM(hm) / MIN))));
      const [start, end] = edge;
      const s = Math.max(start, from);
      const e = Math.min(end, to);
      if (end > start && e > s) windows.push([s, e]);
    }
    day.setDate(day.getDate() + 1);
  }
  return mergeIntervals(windows);
}

/** The merged windows `list` ([[start, end]]) clipped to [from, to). */
export function clipWindows(list, from, to) {
  const out = [];
  for (const [ws, we] of list) {
    const s = Math.max(ws, from);
    const e = Math.min(we, to);
    if (e > s) out.push([s, e]);
  }
  return out;
}

/** Free time of the merged windows `list` in [from, to) less `busy`: sorted, disjoint [start, end], every start on the grid. */
function freeList(list, busy, from, to) {
  const out = [];
  for (const [ws, we] of clipWindows(list, from, to)) {
    for (const f of subtractBusy(ws, we, busy)) {
      const start = ceilGrid(f.start);
      if (start < f.end) out.push([start, f.end]);
    }
  }
  return out;
}

// Free slots inside the given hours config over the horizon, minus events and elapsed time.
export function computeFreeSlots(hoursByDay, busy, startFrom, horizonEnd) {
  return freeList(dayWindows(hoursByDay, startFrom, horizonEnd), busy, startFrom, horizonEnd).map(([start, end]) => ({ start, end }));
}

/**
 * Where tasks of each area may go (docs "Area list"): work windows and discretionary windows for
 * work, personal and discretionary windows for personal, each merged. → { work, personal } of [[start, end]]
 */
export function areaLists(windows) {
  const of = (area) => mergeIntervals(windows.filter((w) => w.discretionary || w.area === area).map((w) => [w.start_ts, w.end_ts]));
  return { work: of('work'), personal: of('personal') };
}

/**
 * The weekday hours of `settings` as concrete windows over [from, to), as the planner read them
 * before windows were given to it.
 */
export function windowsFromHours(settings, from, to) {
  return ['work', 'personal'].flatMap((area) => dayWindows(settings[`${area}Hours`], from, to)
    .map(([start_ts, end_ts]) => ({ start_ts, end_ts, area, discretionary: false })));
}

/** Index of the first interval of `list` that ends after `t`. */
export function firstEndingAfter(list, t) {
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
export function cut(list, s, e) {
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

/**
 * The order of the two passes: hard deadlines (hardOrder), then everything else (taskOrder). One
 * plan runs the same list of tasks many times over (rounds, rungs, releases, an option's trial), so
 * it is sorted once per list and plan (`input.orders`, made by planInput). Read only.
 */
function passOrder({ tasks, orders }) {
  let order = orders.get(tasks);
  if (!order) {
    order = [...tasks.filter(isHard).sort(hardOrder), ...tasks.filter((t) => !isHard(t)).sort(taskOrder)];
    orders.set(tasks, order);
  }
  return order;
}

/**
 * The tasks of `input` by id. Asked for by every run, rung and round over the same list, so it is
 * made once per list and plan, like the order above (`input.byId`, made by planInput). Read only.
 */
function tasksById({ tasks, byId: made }) {
  let map = made.get(tasks);
  if (!map) made.set(tasks, (map = new Map(tasks.map((t) => [t.id, t]))));
  return map;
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
 * skipped, and a piece is shortened when taking all of it would leave a remainder below `m`. With
 * travel ({ before, after } in ms), a piece [s, e) needs [s − before, e + after) inside one free
 * interval of `own`, and that whole span is cut: nothing else lands on the way there or back.
 * → the pieces placed, and what is left unplaced
 */
function place(need, minChunk, own, other, from, { before, after } = { before: 0, after: 0 }) {
  const m = Math.min(minChunk, need);
  const pieces = [];
  let i = firstEndingAfter(own, from);
  while (need > 0 && i < own.length) {
    const start = ceilGrid(Math.max(own[i][0] + before, from));
    const avail = own[i][1] - after - start;
    let take = Math.min(avail, need);
    if (take < need && need - take < m) take = need - m;
    if (take < m) {
      i += 1;
      continue;
    }
    pieces.push([start, start + take]);
    cut(own, start - before, start + take + after);
    cut(other, start - before, start + take + after);
    need -= take;
    i = firstEndingAfter(own, start + take);
  }
  return { pieces, left: need };
}

/** Blocks that start before now + this are kept where they are while they stay valid. */
export const FREEZE_MINUTES = 120;
const PINNED = 0;
const FROZEN = 1;
const KEPT = 2;

const byStart = (a, b) => a.start_ts - b.start_ts || byId(a, b);
const areaOf = (t) => (t.category === 'personal' ? 'personal' : 'work');
/** Whether [s, e) lies inside one interval of a free list. */
export function contains(list, s, e) {
  const i = firstEndingAfter(list, s);
  return i < list.length && list[i][0] <= s && e <= list[i][1];
}

/**
 * The blocks of a running session (input.session: { task_id, from, until }), or null when there is
 * none to hold (no session, its until reached, its task not open). Its time is [start, until), where
 * start is the start of the stored unpinned block of that task covering now when there is one, else
 * `from` to the minute. The session is its own unpinned block: the task's own pins in that time stay
 * exactly as they are (a pin is never rewritten), and the held block is that time less them, one
 * block per piece. The stored unpinned blocks of that task that overlap it are absorbed: the earliest
 * one's id and seq are carried by the first piece; the pins are placed with it, as stored. Never cut to what the task has left, never judged
 * against windows, events or the night: it is a statement of what is happening.
 * → { blocks, pins, span: [start, until], absorbed: Set(ids) } | null
 */
function heldOf({ session, previous, now }, taskById) {
  if (!session || !(session.until > now) || !taskById.has(session.task_id)) return null;
  const own = previous.filter((b) => b.task_id === session.task_id && b.end_ts > now);
  const covering = own.find((b) => !b.locked && b.start_ts <= now);
  const start = covering ? covering.start_ts : Math.floor(session.from / MIN) * MIN;
  const absorbed = own.filter((b) => !b.locked && b.start_ts < session.until && b.end_ts > start).sort(byStart);
  const ownPins = own.filter((b) => b.locked && b.start_ts < session.until && b.end_ts > start);
  const pins = mergeIntervals(ownPins.map((b) => [b.start_ts, b.end_ts]));
  const pieces = [];
  let at = start;
  for (const [s, e] of pins) {
    if (s > at) pieces.push([at, s]);
    at = Math.max(at, e);
  }
  if (at < session.until) pieces.push([at, session.until]);
  const carried = absorbed[0];
  const blocks = pieces.map(([s, e], i) => (i === 0 && carried
    ? { id: carried.id, task_id: session.task_id, start_ts: s, end_ts: e, seq: carried.seq, locked: 0 }
    : { task_id: session.task_id, start_ts: s, end_ts: e }));
  return { blocks, pins: ownPins, span: [start, session.until], absorbed: new Set([...absorbed, ...ownPins].map((b) => b.id)) };
}

/**
 * One run of the planner. Previous blocks that have not ended are offered their place first, class
 * by class (pinned, frozen, kept), each in start order; kept blocks starting before `releaseBefore`
 * are not offered, nor are the blocks in `drop`. A block in progress counts from its task's last
 * change on (plan-issues.js countedFrom); one that would end by now that way is not offered. When
 * what a task has left after its offered blocks is below its minimum block (or one of its kept
 * blocks was cut below it), its latest kept block is released too, until it is
 * not or none is left. Then the two passes place what is left into the remaining free time.
 * → { blocks: (carried rows | { task_id, start_ts, end_ts })[], health, byTask }
 */
function run(input, releaseBefore, drop = []) {
  const { tasks, settings, now, previous, releaseFrom, shape } = input;
  const startFrom = ceilGrid(now);
  const horizonEnd = horizonEndOf(settings, now);
  const taskById = tasksById(input);
  const freezeEnd = now + FREEZE_MINUTES * MIN;
  // A block held for a day start (input.anchored) is judged like a frozen one: kept while valid, never released.
  const classOf = (b) => (b.locked ? PINNED : b.start_ts < freezeEnd || input.anchored?.has(b.id) ? FROZEN : KEPT);
  const candidates = previous
    .filter((b) => b.end_ts > now && taskById.has(b.task_id) && (b.locked || b.start_ts <= now || b.start_ts < releaseFrom))
    .sort((a, b) => classOf(a) - classOf(b) || byStart(a, b));

  // Validity is judged on windows from the start of the earliest offered block (one in progress began
  // before now), counting its way there.
  const windowsFrom = Math.min(startFrom, ...candidates.map((b) => b.start_ts - travelOf(taskById.get(b.task_id)).before));
  const minOf = (task) => Math.min(task.min_chunk_minutes * MIN, leftOf(task));
  const held = heldOf(input, taskById);

  const released = new Set(drop);
  let free;
  let blocks;
  let remaining;
  // Sleep, travel and commute are taken like events: nothing new goes there, nothing kept stays
  // there. Where a block and its way there and back may lie is judged exactly (off the grid: a way
  // there of ten minutes starts ten minutes before a block on it); blocks are cut from the lists
  // exactly, the gaps between them are the rules'.
  const base = freeLists(input, windowsFrom, horizonEnd);
  let pads;
  for (;;) {
    // Copies: placing cuts them (and never changes an interval in place).
    free = { work: base.free.work.slice(), personal: base.free.personal.slice() };
    pads = { work: base.pads.work.slice(), personal: base.pads.personal.slice() };
    blocks = [];
    remaining = new Map(tasks.map((t) => [t.id, leftOf(t)]));
    if (held) {
      // A running session holds its time: its blocks are placed first, exactly, whatever its task has
      // left, and take from what is left only what they cover from the last report on. Nothing else
      // goes anywhere in its time (its own pins there are placed as pins, as always).
      const [from, to] = held.span;
      const task = taskById.get(input.session.task_id);
      for (const list of [free.work, free.personal]) cut(list, from, to);
      for (const list of [pads.work, pads.personal]) cutExact(list, from, to);
      // Its own pins there are placed as they are stored, whatever the task has left after the session.
      const pinned = held.pins.map((b) => ({ id: b.id, task_id: b.task_id, start_ts: b.start_ts, end_ts: b.end_ts, seq: b.seq, locked: 1 }));
      for (const block of [...held.blocks, ...pinned]) {
        blocks.push({ ...block });
        remaining.set(task.id, Math.max(0, remaining.get(task.id) - Math.max(0, block.end_ts - Math.max(block.start_ts, countedFrom(task, now)))));
      }
    }
    const keptOf = new Map();
    for (const b of candidates) {
      if (released.has(b.id) || held?.absorbed.has(b.id)) continue;
      const task = taskById.get(b.task_id);
      const rem = remaining.get(task.id);
      if (rem <= 0) continue;
      const counts = Math.max(b.start_ts, countedFrom(task, now));
      const end = Math.min(b.end_ts, counts + rem); // a block takes at most what its task has left
      if (end <= now) continue;
      const cls = classOf(b);
      const { before, after } = travelOf(task);
      // A pin is where the user put it. Anything else must still be free, with its way there and
      // back, in hours, after the earliest start (unless it is in progress: a block in progress
      // always stays, so deferring a task never removes work under way; but a task resting after a
      // session, input.rested, has no work under way in a block that starts this very moment) and, when kept beyond the
      // freeze window, not released and not past a hard deadline. Judged on the exact lists: a way
      // there that began off the grid still counts as free.
      const fits = contains(pads[areaOf(task)], b.start_ts - before, end + after) && (!shape || contains(free[areaOf(task)], b.start_ts, end));
      if (cls !== PINNED && (
        ((b.start_ts > now || (b.start_ts === now && input.rested?.[task.id])) && b.start_ts < (task.earliest_start_ts ?? -Infinity))
        || !fits
        || (cls === KEPT && (b.start_ts < releaseBefore || (isHard(task) && end > task.deadline_ts)))
      )) continue;
      blocks.push({ id: b.id, task_id: b.task_id, start_ts: b.start_ts, end_ts: end, seq: b.seq, locked: b.locked ? 1 : 0 });
      if (shape) {
        for (const list of [free.work, free.personal]) cut(list, b.start_ts, end);
        for (const list of [pads.work, pads.personal]) cutExact(list, b.start_ts, end);
      } else {
        for (const list of [free.work, free.personal]) cut(list, b.start_ts - before, end + after);
        for (const list of [pads.work, pads.personal]) cutExact(list, b.start_ts - before, end + after);
      }
      remaining.set(task.id, rem - (end - counts));
      if (cls === KEPT) keptOf.set(task.id, [...(keptOf.get(task.id) ?? []), { id: b.id, ms: end - b.start_ts }]);
    }
    // The minimum block holds for what is left too: release the latest kept block of a task that breaks it.
    const breaking = tasks.find((t) => keptOf.has(t.id) && (
      (remaining.get(t.id) > 0 && remaining.get(t.id) < minOf(t)) || keptOf.get(t.id).some((k) => k.ms < minOf(t))));
    const release = breaking ? keptOf.get(breaking.id).at(-1).id : shape && brokenSession(shape, input.attempt, blocks, remaining, keptOf, taskById);
    if (!release) break;
    released.add(release);
  }
  cut(free.work, windowsFrom, startFrom); // nothing new starts in the past
  cut(free.personal, windowsFrom, startFrom);

  const order = passOrder(input);
  const relaxed = shape ? placeByRules(input, { free, pads, remaining, blocks, order, startFrom }) : new Set();
  if (!shape) for (const task of order) {
    const area = areaOf(task);
    const travel = travelOf(task);
    // The way there starts no earlier than now.
    const start = Math.max(startFrom, ceilGrid(task.earliest_start_ts ?? startFrom), ceilGrid(now + travel.before));
    const { pieces, left } = place(remaining.get(task.id), task.min_chunk_minutes * MIN,
      free[area], free[area === 'work' ? 'personal' : 'work'], start, travel);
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
  // A task placed past the target keeps that mark while its blocks are kept from the plan that placed it.
  const carriedIds = new Set(blocks.filter((b) => b.id !== undefined).map((b) => b.task_id));
  // Not once its date has passed: nothing is relaxed on behalf of a date already gone.
  for (const id of input.previousRelaxed?.find((r) => r.rule === 'utilisation')?.task_ids ?? []) if (carriedIds.has(id) && taskById.get(id)?.deadline_ts > now) relaxed.add(id);
  // How it was asked (what was released), so a rung of the ladder plans with the same.
  return { blocks, health, byTask, relaxed, asked: [releaseBefore, drop] };
}

/** The rules of rung `attempt` of the ladder: 1, breaks at their minimum; 2, also no transitions. */
const rungRules = (shape, attempt) => (attempt
  ? { ...shape, recovery: shape.recoveryMin, ...(attempt === 2 ? { transition: undefined } : {}) }
  : shape);
/**
 * An obligation the ladder is tried for: a hard deadline still ahead. One already passed is late
 * whatever the plan, so no rung is tried on its behalf (a rung tried for another obligation eases
 * the gaps of every obligation, as pass 1 is planned as a whole).
 */
const pressing = (task, now) => Boolean(task) && isHard(task) && task.deadline_ts > now;

/**
 * With rules, blocks carried over are judged by validity alone, so blocks kept from different plans
 * can together break a session's rules. The latest kept block of a session is released when the
 * session is longer than the preferred length and does not finish its last task (that task has work
 * left, or a later block), or when it is at least the minimum length and the next session starts
 * within the break (then the first block of the next session, when kept, goes instead). First, a
 * kept block closer to its neighbour than the transition between them (kept from a plan that
 * shortened it) is released. In a rung of the ladder (`attempt`) the gaps next to an obligation
 * are judged by that rung's rules.
 * → a block id, or null
 */
function brokenSession(shape, attempt, blocks, remaining, keptOf, taskById) {
  const kept = new Set([...keptOf.values()].flat().map((k) => k.id));
  const sorted = [...blocks].sort(byStart);
  // A rung eases only the gaps next to an obligation (a break: after a session that holds one, or before one).
  const rulesAt = (...list) => (list.some((x) => isHard(taskById.get(x.task_id))) ? rungRules(shape, attempt) : shape);
  for (const [i, b] of sorted.entries()) {
    const a = sorted[i - 1];
    if (!a || b.start_ts - a.end_ts >= transitionMinutes(rulesAt(a, b).transition, taskById.get(a.task_id), taskById.get(b.task_id)) * MIN) continue;
    const loose = [b, a].find((x) => kept.has(x.id));
    if (loose) return loose.id;
  }
  const streaks = streaksOf(sorted);
  for (const [k, streak] of streaks.entries()) {
    const last = streak.blocks.at(-1);
    const len = streak.end - streak.start;
    const unfinished = remaining.get(last.task_id) > 0 || sorted.some((b) => b.task_id === last.task_id && b.start_ts > last.start_ts);
    const next = streaks[k + 1];
    const tooClose = len >= shape.min && next && next.start - streak.end < rulesAt(...streak.blocks, next.blocks[0]).recovery;
    if (!(len > shape.preferred && unfinished) && !tooClose) continue;
    if (tooClose && kept.has(next.blocks[0].id)) return next.blocks[0].id;
    const latest = streak.blocks.filter((b) => kept.has(b.id)).at(-1);
    if (latest) return latest.id;
  }
  return null;
}

/**
 * The two passes with the rules of a day's shape (plan-shape.js): the timeline holds the blocks
 * carried over and those that ended a short while ago (their break may still be due); a break in
 * progress of the last plan whose blocks are gone keeps its time free; then each task in pass
 * order is placed by the rules. In the second pass small tasks (less than `smallTask` left, no
 * deadline, not ASAP, not in progress) wait until every other task is placed, grouped by kind of
 * activity; and after each task the session it ends is filled with tasks of its project, or failing
 * that of its kind of activity (pullNext).
 */
function placeByRules(input, { free, pads, remaining, blocks, order, startFrom }) {
  const { now, shape } = input;
  const taskById = tasksById(input);
  const days = input.days && targetsOf(input);
  const ctx = shapeContext({ rules: shape, free, pads, remaining, days });
  for (const b of input.past) occupy(ctx, taskById.get(b.task_id), b.start_ts, b.end_ts, { past: true });
  for (const b of blocks) occupy(ctx, taskById.get(b.task_id), b.start_ts, b.end_ts);
  // Nothing new starts before a break in progress ends (whatever comes before it in the row).
  for (const r of input.breaks) {
    cut(free.work, now, r.end_ts);
    cut(free.personal, now, r.end_ts);
  }
  const fromOf = (task) => Math.max(startFrom, ceilGrid(task.earliest_start_ts ?? startFrom), ceilGrid(now + travelOf(task).before));
  const relaxed = new Set();
  const placeTask = (task, from = fromOf(task), pass2 = true) => {
    // The target limits new pieces of personal tasks in the second pass. A task with a deadline that
    // the target would make late (or leave short) is placed again without it; that placement is
    // taken, and the plan says so, only when it has more of the task done by its date: time over
    // the target that changes nothing for the date (one already passed, or out of reach) is not taken.
    const limited = Boolean(days) && pass2 && task.category === 'personal';
    const saved = limited && task.deadline_ts > from && saveState(ctx, task);
    let { pieces, left } = placeShaped(ctx, task, remaining.get(task.id), from, limited);
    if (saved && (left > 0 || pieces.some(([, e]) => e > task.deadline_ts))) {
      const within = saveState(ctx, task);
      restoreState(ctx, task, saved);
      const free = placeShaped(ctx, task, remaining.get(task.id), from);
      const byDate = (list) => list.reduce((sum, [s, e]) => sum + Math.max(0, Math.min(e, task.deadline_ts) - s), 0);
      if (byDate(free.pieces) > byDate(pieces)) {
        ({ pieces, left } = free);
        relaxed.add(task.id);
      } else {
        restoreState(ctx, task, within);
      }
    }
    for (const [start_ts, end_ts] of pieces) blocks.push({ task_id: task.id, start_ts, end_ts });
    remaining.set(task.id, left);
    return pieces;
  };
  // The ladder (relaxed attempts) shortens the breaks, then the transitions, of obligations only.
  ctx.rules = rungRules(shape, input.attempt);
  ctx.rec = ctx.rules.recovery;
  for (const task of order.filter(isHard)) placeTask(task, fromOf(task), false);
  ctx.rec = shape.recovery;
  ctx.rules = shape;

  const soft = order.filter((t) => !isHard(t));
  const small = new Set(soft.filter((t) => remaining.get(t.id) > 0 && remaining.get(t.id) < shape.smallTask && !isUrgent(t)));
  const groups = new Map();
  for (const t of soft.filter((x) => small.has(x))) groups.set(t.context ?? null, [...(groups.get(t.context ?? null) ?? []), t]);
  const queue = [...soft.filter((t) => !small.has(t)), ...[...groups.values()].flat()];
  const placed = new Set();
  for (const task of queue) {
    if (placed.has(task)) continue;
    placed.add(task);
    let current = task;
    let pieces = placeTask(task);
    while (shape.group && pieces.length) {
      const next = pullNext(ctx, { task: current, piece: pieces.at(-1), queue, placed, small, fromOf });
      if (!next) break;
      placed.add(next.task);
      current = next.task;
      pieces = placeTask(next.task, next.from);
    }
  }
  return relaxed;
}

/** What placing `task` may change: the free lists, the timeline and the task's own counts. */
function saveState(ctx, task) {
  const lists = ['free', 'pads'].flatMap((k) => ['work', 'personal'].map((a) => [ctx[k][a], ctx[k][a].slice()]));
  return { lists, timeline: ctx.timeline.slice(), remaining: ctx.remaining.get(task.id), lastEnd: ctx.lastEnd.get(task.id) };
}
function restoreState(ctx, task, saved) {
  for (const [list, copy] of saved.lists) list.splice(0, list.length, ...copy);
  ctx.timeline.splice(0, ctx.timeline.length, ...saved.timeline);
  ctx.remaining.set(task.id, saved.remaining);
  if (saved.lastEnd === undefined) ctx.lastEnd.delete(task.id);
  else ctx.lastEnd.set(task.id, saved.lastEnd);
}

/** A task that cannot wait behind others: it has a deadline, is ASAP or is in progress. */
const isUrgent = (t) => t.deadline_ts != null || t.priority === 'asap' || t.status === 'in_progress';

/**
 * Grouping: while the session that `piece` of `task` ends has at least 15 minutes left to the
 * preferred length, the first task later in the pass order that shares its project (failing that,
 * its known kind of activity; a small task only by project) and may be planned right after the
 * session, its minimum block within the room, and finished before its deadline if it has one. The search stops at the first task in the way that
 * is urgent and does not qualify: grouping never jumps over something urgent.
 * → { task, from } or null
 */
function pullNext(ctx, { task, piece, queue, placed, small, fromOf }) {
  const session = sessionAfter(ctx, piece);
  if (session.room < GRID_MS) return null;
  const matches = [
    (c) => task.project_id != null && c.project_id === task.project_id,
    (c) => task.context != null && c.context === task.context && !small.has(c),
  ];
  for (const match of matches) {
    for (const c of queue) {
      const left = ctx.remaining.get(c.id);
      if (placed.has(c) || left <= 0) continue;
      if (match(c) && Math.min(c.min_chunk_minutes * MIN, left) <= session.room) {
        const from = Math.max(fromOf(c), session.end);
        const first = nextPiece(ctx, c, left, from);
        const right = ceilGrid(session.end + needBetween(ctx.rules, { task: session.task }, { task: c }));
        // A task with a deadline is pulled only where it is finished by then.
        if (first?.[0] === right && (c.deadline_ts == null || right + left <= c.deadline_ts)) return { task: c, from };
      }
      if (isUrgent(c)) break;
    }
  }
  return null;
}

/**
 * Tasks with a deadline inside the horizon whose minutes before it fall short of what they have
 * left. Work due after the horizon is not late: it is planned as the horizon moves on.
 */
const lateTasks = ({ tasks, settings, now }, { byTask }) => tasks.filter((t) => t.deadline_ts != null
  && t.deadline_ts <= horizonEndOf(settings, now) && timeBefore(byTask.get(t.id), t.deadline_ts, countedFrom(t, now)) < leftOf(t));
/** (hard shortfall in minutes, tasks that miss a deadline): lower is better, compared in that order. */
function score(input, result) {
  const late = lateTasks(input, result);
  const shortfall = late.filter(isHard).reduce((sum, t) => sum + leftOf(t) - timeBefore(result.byTask.get(t.id), t.deadline_ts, countedFrom(t, input.now)), 0);
  return [shortfall, late.length];
}
const better = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
/**
 * score, counting only time from the grid after now: how the plans a reset may take are compared
 * (each lets go of different time before now, and none of that time was worked).
 */
function scoreFromNow(input, result) {
  const from = ceilGrid(input.now);
  const short = (t) => leftOf(t) - timeBefore(result.byTask.get(t.id), t.deadline_ts, from);
  const late = input.tasks.filter((t) => t.deadline_ts != null && t.deadline_ts <= horizonEndOf(input.settings, input.now) && short(t) > 0);
  return [late.filter(isHard).reduce((sum, t) => sum + short(t), 0), late.length];
}

/**
 * Plan with every valid kept position (K). While a deadline is late, plan again with the kept
 * positions before the latest late deadline released (pins and the freeze window stay), and take
 * that plan when it scores strictly better; the late set is then read from it, so a later deadline
 * it makes late releases further. Each round releases further than the last, so there are at most
 * as many rounds as tasks. Then, if a hard deadline is still missed, plan with every kept position
 * released and take that when it misses fewer hard minutes: a kept position never costs a hard
 * deadline (docs/SCHEDULING.md §6). Last, a frozen block that has not started and ends after its
 * own task's hard deadline is planned again when that task then misses less and the plan scores
 * no worse; so a change to that task can move it, an unrelated change cannot.
 */
function bestRun(input) {
  const { now, previous, tasks } = input;
  const freezeEnd = now + FREEZE_MINUTES * MIN;
  const releasable = (until) => previous.some((b) => !b.locked && b.start_ts >= freezeEnd && b.start_ts < until);
  let best = run(input, -Infinity);
  let bestScore = score(input, best);
  let releasedTo = -Infinity;
  for (let round = 0; round < tasks.length; round++) {
    const late = lateTasks(input, best);
    if (!late.length) return best;
    const latest = Math.max(...late.map((t) => t.deadline_ts));
    if (latest <= releasedTo || !releasable(latest)) break;
    const released = run(input, latest);
    const s = score(input, released);
    if (!better(s, bestScore)) break;
    [best, bestScore, releasedTo] = [released, s, latest];
  }
  if (bestScore[0] > 0 && releasable(Infinity)) {
    const all = run(input, Infinity);
    const s = score(input, all);
    if (s[0] < bestScore[0]) [best, bestScore, releasedTo] = [all, s, Infinity];
  }
  if (bestScore[0] === 0) return best;
  const shortOf = (result, ids) => score({ ...input, tasks: tasks.filter((t) => ids.has(t.id)) }, result)[0];
  const lateHard = new Set(lateTasks(input, best).filter(isHard).map((t) => t.id));
  const byId = tasksById(input);
  const drop = best.blocks.filter((b) => b.id !== undefined && !b.locked && b.start_ts > now && b.start_ts < freezeEnd
    && lateHard.has(b.task_id) && b.end_ts > byId.get(b.task_id).deadline_ts);
  if (!drop.length) return best;
  const own = new Set(drop.map((b) => b.task_id));
  const moved = run(input, releasedTo, drop.map((b) => b.id));
  const s = score(input, moved);
  return shortOf(moved, own) < shortOf(best, own) && !better(bestScore, s) ? moved : best;
}

/** Hard tasks short of a deadline still ahead, inside the horizon: Map(id → ms short). What is short of a passed deadline stays so. */
function hardShort(input, result) {
  return new Map(lateTasks(input, result).filter((t) => pressing(t, input.now))
    .map((t) => [t.id, leftOf(t) - timeBefore(result.byTask.get(t.id), t.deadline_ts, countedFrom(t, input.now))]));
}
const total = (short) => [...short.values()].reduce((a, b) => a + b, 0);

/**
 * Whether the plan has, before `until`, a gap the ladder's rung `level` would shorten: a break after
 * a session of at least the minimum that holds an obligation or is followed by one (1), or a
 * transition above zero next to an obligation (2). A rung changes nothing else.
 */
function gapToShorten(input, result, level, until) {
  const timeline = [...input.past, ...result.blocks].sort(byStart);
  const taskById = tasksById(input);
  const hard = (b) => b && pressing(taskById.get(b.task_id), input.now);
  if (level === 1) {
    return streaksOf(timeline).some((s) => s.end - s.start >= input.shape.min && s.end < until
      && (s.blocks.some(hard) || hard(timeline[s.last + 1])));
  }
  return timeline.some((a, i) => {
    const b = timeline[i + 1];
    return b && a.end_ts < until && (hard(a) || hard(b)) && taskById.has(a.task_id) && taskById.has(b.task_id)
      && transitionMinutes(input.shape.transition, taskById.get(a.task_id), taskById.get(b.task_id)) > 0;
  });
}

/**
 * The relaxation ladder (docs/SCHEDULING.md §8.4): the whole of an attempt (bestRun) with every
 * rule, then, while a hard deadline is short and a gap the next rung would shorten lies before the
 * latest short deadline, with the breaks of obligations at their minimum (1), then also without
 * their transitions (2). A rung is taken only when it leaves less hard work short and makes no hard
 * task late that was not. → the run taken
 */
function ladderRun(input) {
  const first = bestRun(input);
  if (!input.shape?.ladder) return first;
  let best = first;
  let short = hardShort(input, first);
  for (const level of [1, 2]) {
    if (!total(short)) break;
    const until = Math.max(...[...short.keys()].map((id) => input.tasks.find((t) => t.id === id).deadline_ts));
    if (!gapToShorten(input, best, level, until)) continue;
    // The rung plans keeping every valid position, and with the kept positions the plan with every
    // rule released (when it released any): the one with less hard work short (keeping, on a tie).
    const relaxedInput = { ...input, attempt: level };
    let next = run(relaxedInput, -Infinity);
    if (total(hardShort(input, next)) && (first.asked[0] !== -Infinity || first.asked[1].length)) {
      const released = run(relaxedInput, ...first.asked);
      if (total(hardShort(input, released)) < total(hardShort(input, next))) next = released;
    }
    const nextShort = hardShort(input, next);
    if (total(nextShort) >= total(short) || [...nextShort.keys()].some((id) => !short.has(id))) continue;
    [best, short] = [next, nextShort];
  }
  return best;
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
 * @param {object} p.settings  { horizonDays, workHours, personalHours }; the hours are read only when `windows` is absent
 * @param {number} p.now
 * @param {{ start_ts, end_ts, area: 'work'|'personal', discretionary: boolean }[]} [p.windows]  concrete
 *   availability; absent: built from settings.workHours and personalHours. A work task may go in work
 *   and discretionary windows, a personal task in personal and discretionary windows.
 * @param {{ start_ts, end_ts, type: 'sleep'|'travel'|'commute', event_id? }[]} [p.busy]  hard time
 *   nothing is planned in, like an event; a pin in it stays and is reported. Travel with `event_id`
 *   is an event's buffer. A task's own `travel_before_minutes` / `travel_after_minutes` are kept
 *   free before and after each of its blocks, inside its windows.
 * @param {{ id, task_id, start_ts, end_ts, seq, locked }[]} [p.previous]  the stored blocks
 * @param {boolean} [p.fresh]  ignore previous positions except pinned blocks and a block in progress
 * @param {number} [p.releaseFrom]  the same for the previous positions that start at or after this
 *   moment only (a date given another day type: from that day on the plan is made again)
 * @param {() => string} [p.makeId]
 * @param {object} [p.shape]  the rules of a day's shape (minutes): { focus: { preferred, min, max },
 *   recovery: { minutes, min }, smallTask?, transition?: { sameContext, fallback, pairs } }. Absent: none.
 * @param {{ kind, start_ts, end_ts, task_id }[]} [p.previousShape]  the stored plan's shape rows (its breaks)
 * @param {{ id, task_id, start_ts, end_ts }[]} [p.past]  blocks the stored plan kept after they ended
 * @param {{ day, from, to, percent }[]} [p.days]  with rules: the owner's days and each one's target share
 *   of discretionary time
 * @param {{ rule, task_ids }[]} [p.previousRelaxed]  the stored plan's `relaxed`
 * @param {{ task_id, from, until }} [p.session]  a running focus session: the task worked on since
 *   `from`, its time held to `until` (> now). Its block is placed first and reaches `until` whatever
 *   the task has left (less the task's own pins in that time, which stay as they are); nothing else
 *   is planned inside it. Absent: exactly the plan without one.
 * @param {boolean} [p.options]  false: no option is tried (every issue lists none) and nothing else
 *   differs; for a plan that is only compared, never stored (a what-if). Default true.
 * @param {boolean} [p.blocksOnly]  true: only the blocks are asked for (a what-if that asks whether a
 *   date is met): the same plan, returned as { blocks }, its issues and shape rows not made. Default false.
 * @param {{ from, to, ahead? }} [p.rebuildDay]  the day just started (Start my day): a block of the stored
 *   plan that starts in it before now, unless pinned, did not happen and is not carried, nor are the
 *   day's rows and the blocks it kept as ended; its work is planned again from now. Blocks still
 *   ahead are kept as in any replan, and those of later days that an ordinary replan keeps are held
 *   in the first run (docs/SCHEDULING.md §8.2). With `ahead` (Reset My Day, §9) the blocks of the
 *   day still ahead are let go too: every unpinned block that starts in it. Nothing to drop: an
 *   ordinary replan.
 * @returns {{ blocks: { id, task_id, start_ts, end_ts, seq, locked }[], health, issues, shape, relaxed, past? }}
 *   issues: what does not fit, why, and options that were checked (plan-issues.js). Events should
 *   carry `id` and `title` so the reasons can name them. shape: what is not work (plan-shape.js).
 *   relaxed: the rules a deadline relaxed, [{ rule: 'utilisation', task_ids }]. past (with rules):
 *   blocks that ended a short while ago, to be stored with the plan.
 */
export function planSchedule(args) {
  const { makeId = randomUUID, rebuildDay, options = true, blocksOnly = false } = args;
  const first = firstRun(args, rebuildDay, makeId);
  let { input, run1 } = first;
  const { dropping } = first;
  if (dropping && rebuildDay.ahead) {
    // Letting go never costs a deadline: when the day started again with the blocks still ahead
    // kept (a day start) meets more, that plan is taken; and when, besides, keeping what was in
    // progress (as a position from now: the time before now is not counted as worked) meets more
    // again, that one. Pure greed can give an overdue task the hours another deadline needed.
    const from = ceilGrid(args.now);
    const carried = (args.previous ?? []).map((b) => (!b.locked && b.start_ts <= args.now && b.end_ts > from ? { ...b, start_ts: from } : b));
    for (const alternative of [args, { ...args, previous: carried }]) {
      const kept = firstRun(alternative, { ...rebuildDay, ahead: false }, makeId);
      if (better(scoreFromNow(kept.input, kept.run1.best), scoreFromNow(input, run1.best))) ({ input, run1 } = kept);
    }
  }
  const { best, blocks } = run1;
  if (blocksOnly) return { blocks };
  const rows = shapeRows(input, blocks);
  // An option is tried on the plan just made, as the replan after taking it will be (an ordinary one).
  let tried = 0;
  const relaxed = relaxedOf(input, best);
  // `settled` is what the replan keeps; `replanned()` adds keptCostsNothing (a second settle, so it
  // is asked only for an option that holds on the first). An option changes the tasks or, working
  // longer on one day (add_window), the area lists. Two options of different issues can ask for the
  // same change (the same task deferred to the same moment): it is planned once.
  const trials = new Map();
  const trial = (changed) => {
    const key = JSON.stringify([changed.tasks, changed.areas]);
    if (trials.has(key)) return trials.get(key);
    const asked = { ...changed, anchored: undefined, previous: blocks, previousRelaxed: relaxed, releaseFrom: Infinity };
    const trialId = () => `trial-${tried++}`;
    const settled = settle(asked, trialId);
    let replanned;
    const once = { ...settled.best, replanned: () => (replanned ??= keptCostsNothing(asked, settled, trialId, SETTLE_ROUNDS).best) };
    trials.set(key, once);
    return once;
  };
  // Working longer on one day (add_window) is tried as the server takes it: the plan just made is
  // stored, the window is added to the date, and the next replan reads them (scheduler.js changeDays,
  // nothing released), with no options. The same computation, so the plan the option promises is the
  // one taking it gives.
  trial.withWindow = (window) => {
    const key = JSON.stringify(window);
    if (trials.has(key)) return trials.get(key);
    const windows = [...(args.windows ?? windowsFromHours(args.settings, args.now - 2 * DAY, horizonEndOf(args.settings, args.now) + DAY)), { ...window, discretionary: false }];
    const next = planSchedule({
      ...args, windows, previous: blocks, fresh: false, releaseFrom: undefined, rebuildDay: undefined, options: false, makeId: () => `trial-${tried++}`,
      ...(input.shape ? { previousShape: rows, past: input.past, previousRelaxed: relaxed } : {}),
    });
    trials.set(key, next);
    return next;
  };
  const result = { blocks, health: best.health, issues: findIssues(input, { blocks, health: best.health }, options ? trial : null), shape: rows, relaxed };
  // With rules, the blocks that ended a short while ago go with the plan: once they are no longer
  // stored, the next replan still counts them in their session.
  return input.shape ? { ...result, past: input.past } : result;
}

/**
 * The first run of planSchedule: the input and its settled plan, with the day of `rebuildDay`
 * planned again from now (its later days held, unless that costs a deadline) and kept positions
 * that cost a hard deadline let go. → { input, run1, dropping }
 */
function firstRun(args, rebuildDay, makeId) {
  // A day start that drops nothing (nothing of the day began before now, or it is all pinned) is an ordinary replan.
  // Reset My Day (`ahead`): every unpinned block of the day is let go, begun or still ahead.
  const begun = (b) => b.start_ts >= rebuildDay.from && b.start_ts < rebuildDay.to && (rebuildDay.ahead || b.start_ts <= args.now) && !b.locked;
  const dropping = Boolean(rebuildDay) && [...(args.previous ?? []), ...(args.past ?? [])].some(begun);
  let input = planInput(dropping ? { ...args, rebuildDay } : { ...args, rebuildDay: undefined });
  if (dropping) {
    // Later days keep what an ordinary replan at this moment keeps: those blocks are held like
    // frozen ones in the first run, so the work planned again from now does not push them about.
    // The rounds of settling are ordinary replans (what is stored is what the next look keeps):
    // they let one go where a deadline needs it or where the work planned again comes first.
    let k = 0;
    const ordinary = settle(planInput({ ...args, rebuildDay: undefined }), () => `ordinary-${k++}`, roundsOf(input)).blocks;
    const storedById = new Map((args.previous ?? []).map((b) => [b.id, b]));
    const same = (b) => storedById.get(b.id)?.start_ts === b.start_ts && storedById.get(b.id)?.end_ts === b.end_ts;
    input = { ...input, anchored: new Set(ordinary.filter((b) => b.start_ts >= rebuildDay.to && same(b)).map((b) => b.id)) };
  }
  let run1 = settle(input, makeId, roundsOf(input));
  if (input.anchored) {
    // Holding later days never costs a deadline: when the start planned without holding them meets
    // more (fewer hard minutes short, then fewer dates missed), that plan is taken.
    const loose = settle({ ...input, anchored: undefined }, makeId, roundsOf(input));
    if (better(score(input, loose.best), score(input, run1.best))) run1 = loose;
  }
  return { input, run1: keptCostsNothing(input, run1, makeId), dropping };
}

/**
 * With rules, a kept position never costs a hard deadline still ahead: when `settled` (settle's
 * result for `input`) misses some of those minutes and positions beyond the freeze window were
 * offered, the plan made again from the end of the freeze window (pins, a block in progress and the
 * next two hours stay) is taken if it misses fewer, and no more for any one task (so an option
 * checked on `settled` still holds). Settling is greedy, so the two can differ either way.
 * → settle's result
 */
function keptCostsNothing(input, settled, makeId, rounds = roundsOf(input)) {
  const freezeEnd = input.now + FREEZE_MINUTES * MIN;
  if (!input.shape || !input.previous.some((b) => !b.locked && b.start_ts >= freezeEnd && b.start_ts < input.releaseFrom)) return settled;
  const short = hardShort(input, settled.best);
  if (!short.size) return settled;
  const open = settle({ ...input, anchored: undefined, releaseFrom: freezeEnd }, makeId, rounds);
  const openShort = hardShort(input, open.best);
  const noWorse = [...openShort].every(([id, ms]) => ms <= (short.get(id) ?? 0));
  return noWorse && total(openShort) < total(short) ? open : settled;
}

/** With rules a plan takes more rounds to settle: the plan stored is the one the next replan keeps. */
const roundsOf = (input) => (input.shape ? SHAPED_SETTLE_ROUNDS : SETTLE_ROUNDS);

/** The input of a run, from planSchedule's arguments. */
function planInput({
  tasks, events, settings, now, previous: stored = [], fresh = false, releaseFrom, windows, busy = [], shape, previousShape: storedShape = [],
  past: storedPast = [], days, previousRelaxed = [], rebuildDay, session, rested,
}) {
  // Start my day: what the plan held in the day just started that began before now (not pinned)
  // did not happen while the owner slept: it is not carried, not even a block "in progress", and
  // its work is planned again from now; nor are the day's rows and the blocks it kept as ended.
  // What starts later is kept as in any replan.
  const inDay = (x) => rebuildDay && x.start_ts >= rebuildDay.from && x.start_ts < rebuildDay.to && !x.locked;
  const previous = stored.filter((b) => !inDay(b) || (!rebuildDay.ahead && b.start_ts > now));
  const previousShape = storedShape.filter((r) => !inDay(r));
  const pastStored = storedPast.filter((b) => !inDay(b));
  // Without windows, the weekday hours from the earliest block that may still be carried (it, or
  // its way there, began before now) to the horizon: every later step reads one concrete list either way.
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const from = Math.min(ceilGrid(now), ...previous.filter((b) => b.end_ts > now).map((b) => b.start_ts - travelOf(taskById.get(b.task_id)).before));
  const given = windows ?? windowsFromHours(settings, from, horizonEndOf(settings, now));
  const areas = areaLists(given);
  // Each area's fixed hours (its windows that are not discretionary): the other area's time is never offered inside them.
  const fixedOf = (area) => mergeIntervals(given.filter((w) => !w.discretionary && w.area === area).map((w) => [w.start_ts, w.end_ts]));
  const fixed = { work: fixedOf('work'), personal: fixedOf('personal') };
  // Previous positions from this moment on are not offered (pins and a block in progress are).
  // Reset My Day: the rows let go are not positions, but a block placed again takes its task's row
  // (assignRows), so work placed again where it was keeps its id and nothing changes for nothing.
  const released = rebuildDay?.ahead ? stored.filter((b) => !previous.includes(b)) : [];
  const input = { tasks, events, settings, now, previous, released, releaseFrom: fresh ? -Infinity : releaseFrom ?? Infinity, areas, fixed, busy, merged: new Map(), orders: new WeakMap(), byId: new WeakMap([[tasks, taskById]]), bases: new WeakMap(), targets: new WeakMap() };
  // A running session (heldOf): absent, exactly the plan without one.
  if (session) input.session = session;
  // Tasks resting after a session (task id → until): their earliest start already says so; a block of
  // one that starts at now is not taken for work under way.
  if (rested) input.rested = rested;
  // The rules are added only when given: without them every step is the plan of P3.
  if (shape) {
    const rules = rulesOf(shape);
    // The blocks that ended a short while ago and the breaks in progress are read once, from what
    // was stored: the rounds of settle and the trials of options plan from this plan's own blocks.
    const past = pastBlocks({ previous: [...pastStored, ...previous], now, shape: rules });
    // A break is in progress only when its session is gone from what was stored: the break of a
    // session of the day just started (dropped above, even when the break runs past the day's end)
    // was planned while the owner slept, and holds nothing.
    const breaks = breaksInProgress({ previousShape, previous: [...pastBlocks({ previous: [...storedPast, ...stored], now, shape: rules }), ...stored], now, shape: rules, tasks });
    Object.assign(input, { shape: rules, past, breaks, previousRelaxed });
    // The target applies only on days below 100%; none such, no target.
    if (days?.some((d) => d.percent < 100)) input.days = days;
  }
  return input;
}

/**
 * What a run relaxed, as the plan lists it: [{ rule, task_ids }]. Read from the plan itself, so the
 * same blocks always say the same: the obligations of a session followed by a shorter break than
 * the profile's (or of the block after it), and either side of a shorter transition; then the
 * tasks placed past the target.
 */
function relaxedOf(input, result) {
  const recovery = new Set();
  const transitions = new Set();
  if (input.shape) {
    const taskById = tasksById(input);
    const timeline = [...input.past, ...result.blocks].sort(byStart);
    const hardOf = (...list) => list.map((b) => taskById.get(b.task_id)).filter((t) => t && isHard(t)).map((t) => t.id);
    for (const streak of streaksOf(timeline)) {
      const next = timeline[streak.last + 1];
      if (next && streak.end - streak.start >= input.shape.min && next.start_ts - streak.end < input.shape.recovery) {
        for (const id of hardOf(...streak.blocks, next)) recovery.add(id);
      }
    }
    timeline.forEach((b, i) => {
      const [ta, tb] = [timeline[i - 1], b].map((x) => x && taskById.get(x.task_id));
      if (ta && tb && b.start_ts - timeline[i - 1].end_ts < transitionMinutes(input.shape.transition, ta, tb) * MIN) {
        for (const id of hardOf(timeline[i - 1], b)) transitions.add(id);
      }
    });
  }
  const said = (rule, ids) => (ids.size ? [{ rule, task_ids: [...ids].sort() }] : []);
  return [...said('recovery', recovery), ...said('transitions', transitions), ...said('utilisation', result.relaxed)];
}

/** Rounds of planning again from a plan's own result before it is taken as it is. */
export const SETTLE_ROUNDS = 3;
/** The same with the rules of a day's shape, for the plan that is stored (an option is still tried with SETTLE_ROUNDS). */
export const SHAPED_SETTLE_ROUNDS = 8;

/**
 * Plan, then plan again from that result as the next replan would, until it changes nothing (at
 * most `rounds` more times): keeping and releasing depend on the positions kept, so a first
 * plan can differ from the replan after it with nothing changed. What is stored is what the next
 * look at the same input gives. → { best (the run), blocks (with rows) }
 */
function settle(input, makeId, rounds = SETTLE_ROUNDS) {
  let best = ladderRun(input);
  let blocks = assignRows(best.blocks, [...input.previous, ...(input.released ?? [])], makeId);
  for (let round = 0; round < rounds; round++) {
    const next = ladderRun({ ...input, anchored: undefined, previous: blocks, previousRelaxed: relaxedOf(input, best), releaseFrom: Infinity });
    // The same places for the same tasks: carried or placed again where they were.
    const at = (list) => list.map((b) => `${b.task_id} ${b.start_ts} ${b.end_ts}`).sort().join();
    const same = at(next.blocks) === at(blocks);
    if (same) break;
    best = next;
    blocks = assignRows(next.blocks, blocks, makeId);
  }
  return { best, blocks };
}
