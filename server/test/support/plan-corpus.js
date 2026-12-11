// Seeded planner inputs and the rules every plan must keep. No Math.random: a seed is a scenario,
// and every failure names its seed so it can be replayed with `scenario(seed)`.
import { AssertionError } from 'node:assert';
import { performance } from 'node:perf_hooks';
import { GRID_MS, FREEZE_MINUTES } from '../../src/plan.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const PRIORITIES = ['asap', 'high', 'medium', 'low'];
const DURATIONS = [15, 30, 45, 50, 60, 90, 120, 180, 240, 360, 480, 600];
/**
 * Mondays the scenarios start from, as local dates. The second and third weeks contain the days
 * the clocks change in Europe and North America (when the tests run in such a zone).
 */
const WEEKS = [[2030, 0, 7], [2030, 2, 4], [2030, 2, 25], [2030, 9, 28], [2030, 10, 4], [2030, 5, 10]];

/** A repeatable random source: mulberry32. → () => number in [0, 1) */
export function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A deterministic id maker for tests: ids("a") → a1, a2, … */
export function ids(prefix) {
  let n = 0;
  return () => `${prefix}${++n}`;
}

const hours = (days, start, end) => Object.fromEntries(WEEKDAYS.map((d) => [d, { enabled: days.includes(d), start, end }]));

/**
 * One planner input from a seed. Tasks: 1–25 (or `tasks`), durations from 15 to 600 minutes
 * including 50, minimums 15–120, both areas, all priorities, some in progress, about half with
 * deadlines inside the horizon (a few already passed). Events: 0–20 (or `events`), 25–180 minutes,
 * on a 5-minute raster so some end off the grid, some before `now`. Hours: work on weekdays,
 * personal daily with one variant that overlaps work. `now` anywhere in a working week, to the
 * minute; some weeks hold a clock change.
 *
 * Every fifth seed is "tight": events every hour or so and minimums up to five hours, larger than
 * any gap. Every seventh is "overloaded": long tasks that cannot all fit.
 * Later tasks add fields through `with`: { hard, earliest, done, beyond } (fractions of tasks), drawn
 * from a second random stream so the base scenario of a seed never changes. `beyond` moves a hard
 * deadline past the horizon (up to twenty days on) and makes the task long, so some of it cannot
 * be planned yet although the deadline can be met.
 */
export function scenario(seed, { tasks: taskCount, events: eventCount, horizonDays = 7, with: fields = {} } = {}) {
  const r = seeded(seed);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  const tight = seed % 5 === 0;
  const overloaded = seed % 7 === 0;

  const [y, m, d] = pick(WEEKS);
  const nowDate = new Date(y, m, d + int(0, 4), 0, 0, 0, 0);
  nowDate.setHours(0, int(0, 24 * 60 - 1), 0, 0);
  const now = nowDate.getTime();
  const horizonEnd = now + horizonDays * DAY;

  const overlapping = r() < 0.3;
  const settings = {
    horizonDays,
    workHours: hours(['mon', 'tue', 'wed', 'thu', 'fri'], pick(['08:00', '09:00', '09:30']), pick(['16:30', '17:00', '18:00'])),
    personalHours: overlapping
      ? hours(WEEKDAYS, '12:00', '20:00')
      : hours(WEEKDAYS, pick(['17:30', '18:00']), pick(['21:00', '21:30'])),
  };

  const nTasks = taskCount ?? (overloaded ? 25 : int(1, 25));
  const tasks = [];
  for (let i = 1; i <= nTasks; i++) {
    const duration = overloaded ? pick([240, 360, 480, 600]) : r() < 0.6 ? pick(DURATIONS) : int(3, 120) * 5;
    const minChunk = tight ? pick([60, 90, 120, 180, 300]) : pick([15, 30, 45, 60, 90, 120]);
    const deadlineRoll = r();
    const deadline = deadlineRoll < 0.05 ? now - int(1, 48) * 30 * MIN
      : deadlineRoll < 0.5 ? now + int(1, horizonDays * 48) * 30 * MIN + int(0, 29) * MIN
        : null;
    tasks.push({
      id: `t${i}`,
      title: `Task ${i}`,
      priority: pick(PRIORITIES),
      status: r() < 0.15 ? 'in_progress' : 'todo',
      category: r() < 0.6 ? 'work' : 'personal',
      duration_minutes: duration,
      min_chunk_minutes: minChunk,
      deadline_ts: deadline,
      created_at: int(0, 4), // collisions on purpose: ties are broken by id
    });
  }

  const nEvents = eventCount ?? (tight ? int(15, 40) : int(0, 20));
  const events = [];
  for (let i = 1; i <= nEvents; i++) {
    const start = Math.floor((now - DAY + r() * (horizonEnd - now + DAY)) / (5 * MIN)) * 5 * MIN;
    events.push({ id: `e${i}`, title: `Event ${i}`, start_ts: start, end_ts: start + int(5, 36) * 5 * MIN });
  }
  if (tight) {
    // A meeting at about every working hour of the first days: the gaps are shorter than the minimums.
    for (let t = new Date(now).setMinutes(0, 0, 0); t < now + 3 * DAY; t += 60 * MIN + int(0, 6) * 5 * MIN) {
      events.push({ id: `e${events.length + 1}`, title: `Meeting ${events.length + 1}`, start_ts: t, end_ts: t + int(5, 9) * 5 * MIN });
    }
  }

  const extra = seeded(seed * 7919 + 17);
  for (const task of tasks) {
    if (fields.hard && task.deadline_ts != null && extra() < fields.hard) task.deadline_kind = 'hard';
    if (fields.earliest && extra() < fields.earliest) task.earliest_start_ts = now + Math.floor(extra() * horizonDays * DAY);
    if (fields.done && extra() < fields.done) task.done_minutes = Math.floor(extra() * task.duration_minutes * 1.3);
  }
  // A third stream, so the scenarios above stay as they were.
  const far = seeded(seed * 104729 + 7);
  for (const task of tasks) {
    if (fields.beyond && far() < fields.beyond) {
      Object.assign(task, { deadline_ts: horizonEnd + Math.floor(far() * 20 * DAY), deadline_kind: 'hard', duration_minutes: 600 + Math.floor(far() * 60) * 60, earliest_start_ts: undefined });
    }
  }

  return { seed, tasks, events, settings, now };
}

// ---------- rules ----------

/**
 * The windows of `hoursByDay` from the local day before `from` to `to`, built independently of the
 * planner: each edge is `new Date(y, m, d, 0, minutes)` on the local clock. → [[start, end]]
 */
export function localWindows(hoursByDay, from, to) {
  const out = [];
  const first = new Date(from);
  for (let i = -1; ; i++) {
    const day = new Date(first.getFullYear(), first.getMonth(), first.getDate() + i);
    if (day.getTime() >= to) break;
    const h = hoursByDay[WEEKDAYS[day.getDay()]];
    if (!h.enabled) continue;
    const mins = (hm) => hm.split(':').reduce((hh, mm) => Number(hh) * 60 + Number(mm));
    const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, mins(h.start)).getTime();
    const end = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, mins(h.end)).getTime();
    if (end > start) out.push([start, end]);
  }
  return out;
}

/** Ids of the blocks of `blocks` carried over from `previous`: same id, same start. */
export function carriedIds(blocks, previous = []) {
  const before = new Map(previous.map((b) => [b.id, b]));
  return new Set(blocks.filter((b) => before.get(b.id)?.start_ts === b.start_ts).map((b) => b.id));
}

const minutes = (b) => (b.end_ts - b.start_ts) / MIN;
/**
 * Where a task's planned time counts from: when work was last reported (`done_at`, to the minute),
 * or now if later. A block in progress counts from there on; what was done before is `done_minutes`.
 */
export const countsFrom = (task, now) => Math.min(task.done_at == null ? -Infinity : Math.floor(task.done_at / MIN) * MIN, now);
/** Minutes of `blocks` from `from` on (a block in progress counts from there). */
export const minutesFrom = (blocks, from) => blocks.reduce((sum, b) => sum + Math.max(0, b.end_ts - Math.max(b.start_ts, from)), 0) / MIN;
/** Minutes before `deadline` in `blocks`, from `from` on (a block across either edge counts up to it). */
export const minutesBefore = (blocks, deadline, from = -Infinity) => blocks.reduce((sum, b) => sum + Math.max(0, Math.min(b.end_ts, deadline) - Math.max(b.start_ts, from)), 0) / MIN;
/** The end of the horizon: on the grid. */
export const horizonOf = (input) => Math.floor((input.now + input.settings.horizonDays * DAY) / GRID_MS) * GRID_MS;
/** Whether a task's hard deadline is judged in this plan: one after the horizon is not yet. */
const judgedHard = (input, t) => t.deadline_kind === 'hard' && t.deadline_ts != null && t.deadline_ts <= horizonOf(input);
const left = (t) => Math.max(0, t.duration_minutes - (t.done_minutes ?? 0));
const fmt = (ts) => new Date(ts).toString().slice(0, 24);
const describe = (b) => `${b.task_id} ${fmt(b.start_ts)}–${fmt(b.end_ts)}`;

function fail(input, rule, message) {
  throw new AssertionError({ message: `seed ${input.seed}: ${rule}: ${message}` });
}

/** The rules of a plan. Each takes (input, result, { previous }) and throws naming the seed. */
export const RULES = {
  'no two blocks overlap'(input, { blocks }) {
    const sorted = [...blocks].sort((a, b) => a.start_ts - b.start_ts);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].start_ts < sorted[i - 1].end_ts) fail(input, 'no two blocks overlap', `${describe(sorted[i - 1])} and ${describe(sorted[i])}`);
    }
  },
  'a block inside an event is pinned and reported'(input, { blocks, issues = [] }) {
    // Nothing is planned inside an event; only a pin the user placed may sit under one, and it is reported.
    for (const b of blocks) {
      const e = input.events.find((ev) => ev.start_ts < b.end_ts && b.start_ts < ev.end_ts);
      if (!e) continue;
      if (!b.locked) fail(input, 'a block inside an event is pinned and reported', `${describe(b)} is inside ${e.id} ${fmt(e.start_ts)}–${fmt(e.end_ts)}`);
      if (!issues.some((i) => i.kind === 'locked_conflict' && i.block_id === b.id && i.task_id === b.task_id)) {
        fail(input, 'a block inside an event is pinned and reported', `pinned ${describe(b)} under ${e.id} has no locked_conflict`);
      }
    }
  },
  "nothing is planned outside the task's hours"(input, { blocks }) {
    const horizonEnd = horizonOf(input);
    const windows = {
      work: localWindows(input.settings.workHours, input.now, horizonEnd),
      personal: localWindows(input.settings.personalHours, input.now, horizonEnd),
    };
    const area = Object.fromEntries(input.tasks.map((t) => [t.id, t.category === 'personal' ? 'personal' : 'work']));
    for (const b of blocks.filter((x) => !x.locked)) {
      if (!windows[area[b.task_id]].some(([s, e]) => s <= b.start_ts && b.end_ts <= e)) {
        fail(input, "nothing is planned outside the task's hours", `${describe(b)} is outside the ${area[b.task_id]} hours`);
      }
      if (b.end_ts > horizonEnd) fail(input, "nothing is planned outside the task's hours", `${describe(b)} ends after the horizon (on the grid)`);
    }
  },
  'nothing starts in the past or off the grid'(input, { blocks }, { previous } = {}) {
    // A block carried over (one in progress, a pin) started when it was planned.
    const first = Math.ceil(input.now / GRID_MS) * GRID_MS;
    const carried = carriedIds(blocks, previous);
    for (const b of blocks.filter((x) => !carried.has(x.id))) {
      if (b.start_ts < first) fail(input, 'nothing starts in the past or off the grid', `${describe(b)} starts before ${fmt(first)}`);
      if (b.start_ts % GRID_MS !== 0) fail(input, 'nothing starts in the past or off the grid', `${describe(b)} starts off the grid`);
    }
  },
  'a task never gets more minutes than it has left'(input, { blocks, health }) {
    // Counted from when work was last reported: planned, done and unplaced add up to the estimate.
    for (const t of input.tasks) {
      const placed = minutesFrom(blocks.filter((b) => b.task_id === t.id), countsFrom(t, input.now));
      if (placed > left(t)) fail(input, 'a task never gets more minutes than it has left', `${t.id} has ${placed} minutes for ${left(t)}`);
      if (health[t.id]?.unscheduledMinutes !== left(t) - placed) {
        fail(input, 'a task never gets more minutes than it has left', `${t.id}: ${left(t) - placed} minutes unplaced but health says ${health[t.id]?.unscheduledMinutes}`);
      }
    }
    const known = new Set(input.tasks.map((t) => t.id));
    for (const b of blocks) if (!known.has(b.task_id)) fail(input, 'a task never gets more minutes than it has left', `${describe(b)} belongs to no open task`);
    for (const b of blocks) if (b.end_ts <= input.now) fail(input, 'a task never gets more minutes than it has left', `${describe(b)} has ended`);
  },
  'no block is shorter than the minimum unless it is the whole task'(input, { blocks }, { previous } = {}) {
    // Judged on every block but those carried in place that may not move (pinned, in the freeze
    // window, running), which may have been shortened. The whole task is what those leave.
    const carried = carriedIds(blocks, previous);
    const freezeEnd = input.now + FREEZE_MINUTES * MIN;
    const fixed = (b) => carried.has(b.id) && (b.locked || b.start_ts < freezeEnd);
    for (const t of input.tasks) {
      const own = blocks.filter((b) => b.task_id === t.id);
      const need = left(t) - minutesFrom(own.filter(fixed), countsFrom(t, input.now));
      const m = Math.min(t.min_chunk_minutes, need);
      for (const b of own.filter((x) => !fixed(x))) {
        if (minutes(b) < m - 1e-6) fail(input, 'no block is shorter than the minimum unless it is the whole task', `${describe(b)} is ${minutes(b)} minutes, minimum ${m}`);
      }
    }
  },
  'what is left unplaced is nothing or a whole minimum block'(input, { blocks, health }, { previous } = {}) {
    // A remainder below the minimum could never be placed: the block before it should have been shortened.
    const carried = carriedIds(blocks, previous);
    for (const t of input.tasks) {
      const unplaced = health[t.id].unscheduledMinutes;
      const need = blocks.filter((b) => b.task_id === t.id && !carried.has(b.id)).reduce((sum, b) => sum + minutes(b), 0) + unplaced;
      if (unplaced > 0 && unplaced < Math.min(t.min_chunk_minutes, need)) {
        fail(input, 'what is left unplaced is nothing or a whole minimum block', `${t.id} leaves ${unplaced} minutes, minimum ${t.min_chunk_minutes}`);
      }
    }
  },
  "nothing starts before a task's earliest start"(input, { blocks }) {
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    for (const b of blocks) {
      const earliest = byId.get(b.task_id)?.earliest_start_ts;
      if (earliest != null && b.start_ts < earliest) fail(input, "nothing starts before a task's earliest start", `${describe(b)} starts before ${fmt(earliest)}`);
    }
  },
  'a hard deadline is met or reported, never silently missed'(input, { blocks, health, issues = [] }) {
    // An issue of a deadline kind exists exactly when the minutes before the deadline fall short, with that shortfall.
    // A deadline after the horizon is not judged yet: work that does not fit is not yet planned.
    const rule = 'a hard deadline is met or reported, never silently missed';
    for (const t of input.tasks.filter((task) => judgedHard(input, task))) {
      const short = left(t) - minutesBefore(blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, input.now));
      const issue = issues.find((i) => i.task_id === t.id && ['hard_deadline_miss', 'window_too_small'].includes(i.kind));
      if (short > 0 && !health[t.id].atRisk) fail(input, rule, `${t.id} misses ${fmt(t.deadline_ts)} and is not at risk`);
      if (short > 0 && issue?.shortfall_minutes !== short) fail(input, rule, `${t.id} is ${short} minutes short, issue says ${issue?.shortfall_minutes}`);
      if (short <= 0 && issue) fail(input, rule, `${t.id} meets its deadline but has ${issue.kind}`);
    }
    for (const i of issues.filter((x) => ['hard_deadline_miss', 'window_too_small'].includes(x.kind))) {
      const t = input.tasks.find((task) => task.id === i.task_id);
      if (!t || !judgedHard(input, t)) fail(input, rule, `${i.kind} for ${i.task_id}, which has no hard deadline inside the horizon`);
    }
  },
  'every issue says what is in the way'(input, { issues = [] }) {
    for (const i of issues) {
      if (i.because.length < 1 || i.because.length > 5) fail(input, 'every issue says what is in the way', `${i.kind} ${i.task_id} gives ${i.because.length} reasons`);
      if (i.because.some((b) => !(b.minutes > 0))) fail(input, 'every issue says what is in the way', `${i.kind} ${i.task_id}: a reason of no minutes`);
    }
  },
  'work that does not fit is reported'(input, { blocks, health, issues = [] }) {
    for (const t of input.tasks) {
      const reported = issues.some((i) => i.task_id === t.id && i.kind !== 'locked_conflict');
      const hardShort = judgedHard(input, t) && minutesBefore(blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, input.now)) < left(t);
      if ((health[t.id].unscheduledMinutes > 0 || hardShort) !== reported) {
        fail(input, 'work that does not fit is reported', `${t.id}: ${health[t.id].unscheduledMinutes} minutes unplaced, reported: ${reported}`);
      }
    }
  },
};

/** Throws an AssertionError naming the seed and the broken rule. Checks every rule in RULES. */
export function assertPlanValid(input, result, options = {}) {
  for (const rule of Object.values(RULES)) rule(input, result, options);
}

/** What a plan placed, without ids: comparable across runs. */
export const placements = (result) => result.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]);

/** Median duration in milliseconds of `runs` calls of `fn`, after one call to warm up. */
export function median(fn, runs = 7) {
  fn();
  const times = [];
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    fn();
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(runs / 2)];
}

/**
 * The input after taking `option` of `issue`, planned from `result` (the plan that offered it), as
 * the server does when the change is saved: a task field is changed, or a block is unpinned.
 */
export function applyOption(input, result, issue, option) {
  const tasks = input.tasks.map((t) => {
    if (option.action === 'defer_task' && t.id === option.task_id) return { ...t, earliest_start_ts: option.until };
    if (t.id !== issue.task_id) return t;
    if (option.action === 'extend_deadline') return { ...t, deadline_ts: option.to };
    if (option.action === 'reduce_estimate') return { ...t, duration_minutes: option.minutes, min_chunk_minutes: Math.min(t.min_chunk_minutes, option.minutes) };
    if (option.action === 'reduce_min_chunk') return { ...t, min_chunk_minutes: option.minutes };
    return t;
  });
  const previous = result.blocks.map((b) => (option.action === 'unlock' && b.id === option.block_id ? { ...b, locked: 0 } : b));
  return { ...input, tasks, previous, fresh: false };
}
