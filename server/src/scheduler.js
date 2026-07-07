import { db, uid, getSettings } from './db.js';

const MIN = 60 * 1000;
const GRANULARITY = 15 * MIN;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const PRIORITY_RANK = { asap: 0, high: 1, medium: 2, low: 3 };

function parseHM(hm) {
  const [h, m] = hm.split(':').map(Number);
  return (h * 60 + m) * MIN;
}

function mergeIntervals(intervals) {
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
function subtractBusy(winStart, winEnd, busy) {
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
function computeFreeSlots(hoursByDay, busy, startFrom, horizonEnd) {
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

function taskOrder(a, b) {
  // In-progress work first, then ASAP, then earliest deadline, then priority.
  const prog = (t) => (t.status === 'in_progress' ? 0 : 1);
  if (prog(a) !== prog(b)) return prog(a) - prog(b);
  const asap = (t) => (t.priority === 'asap' ? 0 : 1);
  if (asap(a) !== asap(b)) return asap(a) - asap(b);
  const dl = (t) => t.deadline_ts ?? Infinity;
  if (dl(a) !== dl(b)) return dl(a) - dl(b);
  const pr = (t) => PRIORITY_RANK[t.priority] ?? 2;
  if (pr(a) !== pr(b)) return pr(a) - pr(b);
  return a.created_at - b.created_at;
}

/**
 * Rebuild the whole schedule. Work tasks are packed into work hours and
 * personal tasks into personal hours (earliest-deadline-first, chunks no
 * smaller than min_chunk_minutes). The two windows may overlap, so placements
 * are tracked globally and never double-book a moment.
 */
export function rebuildSchedule() {
  const settings = getSettings();
  const now = Date.now();
  const startFrom = Math.ceil(now / GRANULARITY) * GRANULARITY;
  const horizonEnd = now + settings.horizonDays * 24 * 60 * 60 * 1000;

  const events = db
    .prepare('SELECT start_ts, end_ts FROM events WHERE all_day = 0 AND end_ts > ? AND start_ts < ?')
    .all(startFrom, horizonEnd);
  const busy = mergeIntervals(events.map((e) => [e.start_ts, e.end_ts]));

  const pools = {
    work: computeFreeSlots(settings.workHours, busy, startFrom, horizonEnd),
    personal: computeFreeSlots(settings.personalHours, busy, startFrom, horizonEnd),
  };

  const tasks = db
    .prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')")
    .all()
    .sort(taskOrder);

  const blocks = [];
  const placements = []; // chunks already booked, shared across both pools
  const health = {};
  for (const task of tasks) {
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
        blocks.push({ id: uid(), task_id: task.id, start_ts: w.start, end_ts: w.start + chunk });
        placements.push([w.start, w.start + chunk]);
        lastEnd = w.start + chunk;
        remaining -= chunk;
      }
    }
    health[task.id] = {
      unscheduledMinutes: Math.round(remaining / MIN),
      atRisk:
        (task.deadline_ts != null && lastEnd != null && lastEnd > task.deadline_ts) ||
        remaining > 0,
      missesDeadline: task.deadline_ts != null && lastEnd != null && lastEnd > task.deadline_ts,
    };
  }

  const persist = db.transaction(() => {
    db.prepare('DELETE FROM schedule_blocks').run();
    const insert = db.prepare('INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts) VALUES (?, ?, ?, ?)');
    for (const b of blocks) insert.run(b.id, b.task_id, b.start_ts, b.end_ts);
  });
  persist();

  return { blocks, health, generatedAt: now };
}
