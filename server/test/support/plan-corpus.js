// Seeded planner inputs and the rules every plan must keep. No Math.random: a seed is a scenario,
// and every failure names its seed so it can be replayed with `scenario(seed)`.
import assert, { AssertionError } from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { GRID_MS, FREEZE_MINUTES, taskOrder, hardOrder } from '../../src/plan.js';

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
 * minute; some weeks hold a clock change. `date` ([y, m, d]) puts `now` on that local date.
 *
 * Every fifth seed is "tight": events every hour or so and minimums up to five hours, larger than
 * any gap. Every seventh is "overloaded": long tasks that cannot all fit.
 * Later tasks add fields through `with`: { hard, earliest, done, beyond } (fractions of tasks), drawn
 * from a second random stream so the base scenario of a seed never changes. `beyond` moves a hard
 * deadline past the horizon (up to twenty days on) and makes the task long, so some of it cannot
 * be planned yet although the deadline can be met.
 */
export function scenario(seed, { tasks: taskCount, events: eventCount, horizonDays = 7, with: fields = {}, day, rules, date } = {}) {
  const r = seeded(seed);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  const tight = seed % 5 === 0;
  const overloaded = seed % 7 === 0;

  // `date` ([y, m, d]) puts now on that local date instead; the random stream is the same either way.
  const [wy, wm, wd] = pick(WEEKS);
  const offset = int(0, 4);
  const [y, m, d] = date ?? [wy, wm, wd + offset];
  const nowDate = new Date(y, m, d, 0, 0, 0, 0);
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

  const input = { seed, tasks, events, settings, now };
  const shaped = day ? { ...input, ...dayShape(seed, input, day) } : input;
  return rules ? { ...shaped, ...withRules(seed, shaped) } : shaped;
}

// ---------- the rules of a day's shape (P4 Tasks 8–11) ----------

/**
 * The rules of a scenario and the shapes that test them, from a sixth random stream (the scenario
 * without rules never changes): sessions of 90, 120 or 150 minutes (minimum 45 or 60, maximum 150,
 * 180 or 240), breaks of 30, 45 or 60 (shortest 15). Tasks of exactly the preferred length, 15
 * minutes more, the maximum and 15 more (1 in 4); one task of 600 minutes alone in a free week (1 in
 * 12); a free morning of exactly three hours before a long meeting (1 in 5); events 15, 30 and 60
 * minutes after a window starts (1 in 4); work windows shorter than the minimum session (1 in 6); a
 * hard task due 30 minutes after a full session from the first window (1 in 6).
 * → { shape, tasks, events, windows }
 */
function withRules(seed, input) {
  const r = seeded(seed * 7368787 + 11);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const shape = { focus: { preferred: pick([90, 120, 150]), min: pick([45, 60]), max: pick([150, 180, 240]) }, recovery: { minutes: pick([30, 45, 60]), min: 15 } };
  let tasks = input.tasks.map((t) => ({ ...t }));
  let events = input.events.map((e) => ({ ...e }));
  const windows = input.windows ? [...input.windows] : undefined;
  const work = (windows ?? []).filter((w) => w.area === 'work' && !w.discretionary && w.end_ts > input.now);
  const add = (id, fields) => tasks.push({ id, title: id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: 3, ...fields });
  if (r() < 1 / 4) {
    const { preferred, max } = shape.focus;
    for (const [i, minutes] of [preferred, preferred + 15, max, max + 15].entries()) add(`len${i}`, { duration_minutes: minutes, priority: pick(['high', 'medium']) });
  }
  if (seed % 12 === 5) {
    tasks = [{ id: 'long', title: 'Long', priority: 'medium', status: 'todo', category: 'work', duration_minutes: 600, min_chunk_minutes: 30, deadline_ts: null, created_at: 0 }];
    events = [];
  }
  const first = work[0];
  if (first && r() < 1 / 5) {
    const start = Math.max(first.start_ts, Math.ceil(input.now / GRID_MS) * GRID_MS);
    events.push({ id: 'long-meeting', title: 'Long meeting', start_ts: start + 180 * MIN, end_ts: start + 480 * MIN });
  }
  if (r() < 1 / 4) {
    for (const [i, after] of [15, 30, 60].entries()) {
      const w = work[i];
      if (w) events.push({ id: `early${i}`, title: `Early ${i}`, start_ts: w.start_ts + after * MIN, end_ts: w.start_ts + (after + 30) * MIN });
    }
  }
  if (windows && r() < 1 / 6) {
    const at = Math.floor(input.now / GRID_MS) * GRID_MS + 26 * 60 * MIN;
    windows.push({ start_ts: at, end_ts: at + (shape.focus.min - 15) * MIN, area: 'work', discretionary: false });
  }
  if (first && r() < 1 / 6) {
    const start = Math.max(first.start_ts, Math.ceil(input.now / GRID_MS) * GRID_MS);
    add('after-session', { duration_minutes: 60, deadline_ts: start + (shape.focus.preferred + 30) * MIN, deadline_kind: 'hard', priority: 'high' });
  }
  return withLadder(seed, withActivities(seed, { shape, tasks, events, ...(windows ? { windows } : {}) }, input), input);
}

/** The kinds of activity a task may have (tasks.context). */
export const KINDS = ['work_computer', 'personal_computer', 'admin', 'household', 'exercise', 'errand', 'social', 'travel', 'eating', 'rest'];

/**
 * Transitions, grouping and small tasks (Task 9), from a seventh random stream: a transition table
 * per seed (same kind 0, 10 or 15, otherwise 5, 15 or 30; three to six random pairs of 0–60, the
 * wildcards `errand>*` and `*>rest`, and one pair longer than the break); small tasks under 15 to
 * 60 minutes. Every task gets a kind (40% unknown) and a project of five (or none). Shapes: a switch
 * storm of twenty 15- to 45-minute tasks alternating between two kinds whose pair costs 55 (1 in 8);
 * a light week of up to four tasks without deadlines and three to six tasks of one project scattered
 * through the order by priority and age (1 in 3); small tasks with and without deadlines (2 in 3); a
 * task with a 60-minute lead-in (1 in 5).
 */
function withActivities(seed, shaped, input) {
  const r = seeded(seed * 9301 + 49297);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const kind = () => (r() < 0.4 ? null : pick(KINDS));
  const pairs = { 'errand>*': 55, '*>rest': 0 };
  for (let i = 0, n = 3 + Math.floor(r() * 4); i < n; i++) pairs[`${pick(KINDS)}>${pick(KINDS)}`] = Math.floor(r() * 61);
  pairs[`${pick(KINDS)}>${pick(KINDS)}`] = shaped.shape.recovery.minutes + 15;
  const shape = { ...shaped.shape, smallTask: pick([15, 30, 45, 60]), transition: { sameContext: pick([0, 10, 15]), fallback: pick([5, 15, 30]), pairs } };
  let tasks = shaped.tasks.map((t) => ({ ...t, context: kind(), project_id: pick(['p1', 'p2', 'p3', 'p4', 'p5', null]) }));
  const light = r() < 1 / 3;
  const add = (id, fields) => tasks.push({ id, title: id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 15, deadline_ts: null, created_at: 4, ...fields });
  if (r() < 1 / 8) {
    const [a, b] = [pick(KINDS), pick(KINDS)];
    shape.transition.pairs[`${a}>${b}`] = 55;
    shape.transition.pairs[`${b}>${a}`] = 55;
    for (let i = 0; i < 20; i++) add(`storm${i}`, { duration_minutes: pick([15, 30, 45]), context: i % 2 ? b : a, project_id: null, created_at: 4 + i });
  }
  if (light) {
    // A light week: a few tasks without deadlines and three to six of one project among them, so
    // the order of placement shows.
    const level = (i) => PRIORITIES[1 + (i % 3)];
    tasks = tasks.filter((t) => t.deadline_ts == null && t.status !== 'in_progress').slice(0, 4)
      .map(({ earliest_start_ts: _e, done_minutes: _d, done_at: _a, ...t }, i) => ({ ...t, duration_minutes: pick([60, 90, 120]), min_chunk_minutes: 15, priority: level(i), created_at: 2 * i + 1 }));
    for (let i = 0, n = 3 + Math.floor(r() * 4); i < n; i++) add(`proj${i}`, { duration_minutes: pick([60, 75, 90]), project_id: 'pg', priority: level(i), created_at: 2 * i, context: kind() });
  }
  if (r() < 2 / 3) {
    const due = Math.ceil(input.now / GRID_MS) * GRID_MS + pick([2, 6, 30]) * 60 * MIN;
    for (let i = 0; i < 4; i++) add(`small${i}`, { duration_minutes: 15, priority: pick(['asap', 'high', 'high', 'medium']), context: kind(), project_id: null, ...(i === 3 ? { deadline_ts: due } : {}) });
  }
  if (r() < 1 / 5) add('lead-in', { duration_minutes: 60, travel_before_minutes: 60, context: kind(), project_id: null, priority: 'high' });
  return withTarget(seed, { ...shaped, shape, tasks }, input);
}

/**
 * The utilisation target (Task 10), from an eighth random stream, for scenarios with windows: the
 * owner's days from 04:00 to 04:00 by the local clock, each at 30, 65 or 100% (one day at 30, a
 * recovery day, 1 in 5). Shapes: personal tasks with soft deadlines this evening and tomorrow (1 in
 * 3); a personal hard task that needs a whole evening (1 in 5); a work task in personal time (1 in 4).
 */
function withTarget(seed, shaped, input) {
  if (!shaped.windows) return shaped;
  const r = seeded(seed * 104729 + 7);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const percent = pick([30, 65, 65, 100]);
  const base = new Date(input.now);
  const day = (i) => localMoment(base.getFullYear(), base.getMonth(), base.getDate() + i, 240);
  const recovery = r() < 1 / 5 ? Math.floor(r() * 3) : null;
  const days = [];
  for (let i = -2; i <= input.settings.horizonDays + 1; i++) days.push({ day: dateName(new Date(day(i))), from: day(i), to: day(i + 1), percent: i === recovery ? 30 : percent });
  const tasks = [...shaped.tasks];
  const add = (id, fields) => tasks.push({ id, title: id, priority: 'medium', status: 'todo', category: 'personal', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: 5, ...fields });
  if (r() < 1 / 3) {
    add('soft-tonight', { duration_minutes: pick([60, 120, 180]), deadline_ts: day(1) - 60 * MIN });
    add('soft-tomorrow', { duration_minutes: pick([120, 240, 360]), deadline_ts: day(1) + 6 * 60 * MIN });
  }
  if (r() < 1 / 5) add('evening', { duration_minutes: 240, deadline_ts: day(2), deadline_kind: 'hard', priority: 'high' });
  if (r() < 1 / 4) add('work-at-home', { category: 'work', duration_minutes: pick([60, 120]) });
  return { ...shaped, tasks, days };
}

/**
 * The relaxation ladder (Task 11), from a ninth random stream, for scenarios with windows and seeds
 * from 2001 (the seeds before keep their inputs): from the first work window still ahead, an
 * obligation of the preferred length due when it ends, then a second due exactly when it fits after
 * the shortest break; two in three of them with a transition of an hour between their kinds, so that only
 * dropping transitions makes it fit; a deadline an hour and a half into the night's sleep for four
 * hours of work (1 in 3).
 */
function withLadder(seed, shaped, input) {
  if (!shaped.windows || seed <= 2000) return shaped;
  const r = seeded(seed * 15485863 + 3);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const { preferred, min } = shaped.shape.focus;
  // A shortest break of 30 minutes where the break is longer (1 in 2): above the 15 minutes that
  // part two sessions anyway, so a break shortened below it shows.
  const recovery = shaped.shape.recovery.minutes > 30 && r() < 1 / 2 ? { ...shaped.shape.recovery, min: 30 } : shaped.shape.recovery;
  const shortest = recovery.min;
  const tasks = [...shaped.tasks];
  const shape = { ...shaped.shape, recovery, transition: { ...shaped.shape.transition, pairs: { ...shaped.shape.transition.pairs } } };
  const add = (id, fields) => tasks.push({ id, title: id, priority: 'high', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_kind: 'hard', created_at: 6, project_id: null, ...fields });
  const tight = pick([min, preferred - 15, preferred]);
  // The first stretch of work time, free of events and busy time, that holds both with the shortest break.
  const taken = merge([...shaped.events, ...(input.busy ?? [])].map((x) => [x.start_ts, x.end_ts]));
  const free = shaped.windows.filter((w) => w.area === 'work' && !w.discretionary && w.end_ts > input.now)
    .flatMap((w) => subtract(Math.max(w.start_ts, ceilGrid(input.now)), w.end_ts, taken))
    .find(([a, b]) => b - ceilGrid(a) >= (preferred + shortest + tight) * MIN);
  const start = free && ceilGrid(free[0]);
  const switching = r() < 2 / 3;
  if (start) {
    const [a, b] = [pick(KINDS), pick(KINDS)];
    if (switching) shape.transition.pairs[`${a}>${b}`] = 60;
    add('ladder-lead', { priority: 'asap', duration_minutes: preferred, min_chunk_minutes: preferred, deadline_ts: start + preferred * MIN, context: a });
    add('ladder-tight', { duration_minutes: tight, min_chunk_minutes: tight, deadline_ts: start + (preferred + shortest + tight) * MIN, context: b });
  }
  const night = (input.busy ?? []).find((x) => x.type === 'sleep' && x.start_ts > input.now);
  if (night && r() < 1 / 3) add('ladder-night', { duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: night.start_ts + 90 * MIN });
  return { ...shaped, shape, tasks };
}

// ---------- the shape of a day (P4): concrete windows, busy time and the model they come from ----------

/**
 * The first moment the local clock reads `minutes` after midnight of the local date (y, m, d), found
 * independently of the planner: `new Date(y, m, d, 0, minutes)`, then, when the clock skipped that
 * reading (it reads later than asked), back minute by minute to where it resumed.
 */
export function localMoment(y, m, d, minutes) {
  let t = new Date(y, m, d, 0, minutes).getTime();
  const wanted = Date.UTC(y, m, d, 0, minutes);
  const reads = (x) => {
    const z = new Date(x);
    return Date.UTC(z.getFullYear(), z.getMonth(), z.getDate(), z.getHours(), z.getMinutes());
  };
  if (reads(t) === wanted) return t;
  while (reads(t - MIN) >= wanted) t -= MIN;
  return t;
}

const W = (weekday, start, end, area, discretionary = false) => ({ weekday, start_minute: start, end_minute: end, area, discretionary });
const dayProfile = (id, kind, fields = {}) => ({
  id, name: id, kind, inherit_id: null, inherit_areas: '', commute_before_minutes: 0, commute_after_minutes: 0, utilisation_percent: null, windows: [], ...fields,
});
export const dateName = (t) => `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;

/**
 * The windows and the commute of `model` over [from, to), built here (not with day-windows.js): for
 * each local date from the one before `from`, its day type (override, else weekday) with its own
 * windows for that weekday and the inherited ones of the allowed areas, edges by localMoment,
 * clipped, merged per area and flag. → { windows, commute }
 */
export function expandModel(model, from, to) {
  const byId = new Map(model.profiles.map((p) => [p.id, p]));
  const groups = new Map();
  const commute = [];
  const first = new Date(from);
  for (let i = -1; ; i++) {
    const date = new Date(first.getFullYear(), first.getMonth(), first.getDate() + i);
    const [y, m, d] = [date.getFullYear(), date.getMonth(), date.getDate()];
    if (localMoment(y, m, d, 0) >= to) break;
    const profile = byId.get(model.overrides[dateName(date)] ?? model.weekdays[date.getDay()]);
    const forDay = (w) => w.weekday === null || w.weekday === date.getDay();
    const inherited = profile.inherit_id ? byId.get(profile.inherit_id).windows.filter((w) => forDay(w) && profile.inherit_areas.split(',').includes(w.area)) : [];
    const all = [...profile.windows.filter(forDay), ...inherited];
    for (const w of all) {
      const s = Math.max(from, localMoment(y, m, d, w.start_minute));
      const e = Math.min(to, localMoment(y, m, d, w.end_minute));
      if (e <= s) continue;
      const key = `${w.area}:${w.discretionary}`;
      groups.set(key, [...(groups.get(key) ?? []), [s, e]]);
    }
    const work = all.filter((w) => w.area === 'work');
    if (work.length && profile.commute_before_minutes) {
      const at = localMoment(y, m, d, Math.min(...work.map((w) => w.start_minute)));
      commute.push({ start_ts: at - profile.commute_before_minutes * MIN, end_ts: at, type: 'commute' });
    }
    if (work.length && profile.commute_after_minutes) {
      const at = localMoment(y, m, d, Math.max(...work.map((w) => w.end_minute)));
      commute.push({ start_ts: at, end_ts: at + profile.commute_after_minutes * MIN, type: 'commute' });
    }
  }
  const windows = [];
  for (const [key, list] of groups) {
    const [area, flag] = key.split(':');
    for (const [start_ts, end_ts] of merge(list)) windows.push({ start_ts, end_ts, area, discretionary: flag === 'true' });
  }
  windows.sort((a, b) => a.start_ts - b.start_ts || a.end_ts - b.end_ts || (a.area < b.area ? -1 : a.area > b.area ? 1 : 0) || a.discretionary - b.discretionary);
  return { windows, commute: commute.filter((c) => c.end_ts > from && c.start_ts < to) };
}

/** Sorted, touching and overlapping intervals joined. */
function merge(list) {
  const out = [];
  for (const [s, e] of [...list].sort((a, b) => a[0] - b[0])) {
    if (out.length && s <= out.at(-1)[1]) out.at(-1)[1] = Math.max(out.at(-1)[1], e);
    else out.push([s, e]);
  }
  return out;
}

/** Where `now` is put on its day, one kind per seed in turn. */
export const NOW_KINDS = ['before the first window', 'inside sleep', 'hours after work started', 'after every window', '00:30', '03:59', '04:01'];

/**
 * The P4 additions of a scenario, from a fourth random stream (the base scenario of a seed never
 * changes): a day model (usual hours per weekday, office with commute, day off, an empty travel day,
 * a random weekday map; overrides on today and tomorrow; windows past midnight, split and off the
 * grid; discretionary windows, or no personal window at all), `now` moved on its date (NOW_KINDS),
 * and busy time: sleep when `day.sleep` (bedtime 22:00, 23:30, 01:00 or 03:30; 6, 8 or 10 hours),
 * commute, and travel overlapping events, window edges, sleep and each other.
 * → { model, windows, busy, now, nowKind }
 */
function dayShape(seed, input, { sleep: withSleep = true } = {}) {
  const r = seeded(seed * 15485863 + 29);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  const split = r() < 1 / 3;
  const offGrid = r() < 1 / 3;
  const pastMidnight = r() < 1 / 3;
  const discretionary = r() < 1 / 4;
  const noPersonal = seed % 10 === 3;

  const usual = [];
  for (let weekday = 1; weekday <= 5; weekday++) {
    const start = pick([480, 540, 570]) + (offGrid ? pick([0, 10, 20, 50]) : 0);
    const end = pick([990, 1020, 1080]);
    if (split) usual.push(W(weekday, start, 720, 'work'), W(weekday, 780, Math.max(end, 1050), 'work'));
    else usual.push(W(weekday, start, end, 'work'));
    if (discretionary) usual.push(r() < 0.5 ? W(weekday, 720, 780, 'work', true) : W(weekday, 780, 1020, 'work', true));
  }
  for (let weekday = 0; weekday <= 6; weekday++) {
    const weekend = weekday === 0 || weekday === 6;
    if (pastMidnight && (weekend || r() < 0.5)) usual.push(W(weekday, ...pick([[1200, 1530], [1320, 1590]]), 'personal'));
    else if (weekend) usual.push(W(weekday, 540, 1140, 'personal'));
    else usual.push(W(weekday, pick([1050, 1080]) + (offGrid ? pick([0, 20]) : 0), pick([1260, 1290]), 'personal'));
  }
  const profiles = [dayProfile('usual', 'usual', { windows: usual })];
  const extra = [
    dayProfile('office', 'office_workday', { inherit_id: 'usual', inherit_areas: 'work,personal', commute_before_minutes: pick([30, 45, 60]), commute_after_minutes: pick([30, 45, 60]) }),
    dayProfile('day_off', 'day_off', { inherit_id: 'usual', inherit_areas: 'personal', windows: [W(null, 540, 1020, 'personal')] }),
    dayProfile('travel', 'travel_day'),
  ];
  const count = int(1, 3);
  profiles.push(...extra.filter((_, i) => i < count || r() < 0.2));
  if (noPersonal) for (const p of profiles) p.windows = p.windows.filter((w) => w.area !== 'personal');
  const ids = profiles.map((p) => p.id);
  const weekdays = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((w) => [w, r() < 0.6 ? 'usual' : pick(ids)]));

  const base = new Date(input.now);
  const dateOf = (offset) => dateName(new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset));
  const overrides = {};
  if (r() < 0.5) {
    overrides[dateOf(r() < 0.5 ? 0 : 1)] = pick(ids);
    for (let i = int(0, 2); i > 0; i--) overrides[dateOf(int(0, 6))] = pick(ids);
  }
  const model = { profiles, weekdays, overrides };

  // Sleep first: `now` may be put inside it.
  const bedtime = pick([1320, 1410, 1500, 1650]);
  const sleepMinutes = pick([360, 480, 600]);
  const horizonEnd = input.now + input.settings.horizonDays * DAY + DAY;
  const from = input.now - 2 * DAY;
  const sleep = [];
  if (withSleep) {
    for (let i = -3; i <= input.settings.horizonDays + 1; i++) {
      const at = localMoment(base.getFullYear(), base.getMonth(), base.getDate() + i, bedtime);
      sleep.push({ start_ts: at, end_ts: at + sleepMinutes * MIN, type: 'sleep' });
    }
  }

  // `now` on its own date, by kind; the windows of that date decide most kinds.
  const nowKind = NOW_KINDS[seed % NOW_KINDS.length];
  const { windows: today } = expandModel(model, localMoment(base.getFullYear(), base.getMonth(), base.getDate(), 0), localMoment(base.getFullYear(), base.getMonth(), base.getDate(), 1440));
  const at = (minutes) => localMoment(base.getFullYear(), base.getMonth(), base.getDate(), minutes);
  // Work of that date, or of the next date that has any (so this kind of now is not lost on a day off).
  const workOf = (offset) => expandModel(model, localMoment(base.getFullYear(), base.getMonth(), base.getDate() + offset, 0), localMoment(base.getFullYear(), base.getMonth(), base.getDate() + offset, 1440))
    .windows.filter((w) => w.area === 'work' && !w.discretionary);
  let work = today.filter((w) => w.area === 'work' && !w.discretionary);
  for (let offset = 1; nowKind === 'hours after work started' && !work.length && offset < 7; offset++) work = workOf(offset);
  let now = input.now;
  if (nowKind === 'before the first window' && today.length) now = today[0].start_ts - int(1, 90) * MIN;
  else if (nowKind === 'inside sleep' && sleep.length) now = (sleep.find((x) => x.end_ts > input.now) ?? sleep[0]).start_ts + int(1, sleepMinutes - 1) * MIN;
  else if (nowKind === 'hours after work started' && work.length) now = work[0].start_ts + int(60, 300) * MIN + int(0, 59) * 1000;
  else if (nowKind === 'after every window' && today.length) now = Math.max(...today.map((w) => w.end_ts)) + int(0, 60) * MIN;
  else if (nowKind === '00:30') now = at(30);
  else if (nowKind === '03:59') now = at(239);
  else if (nowKind === '04:01') now = at(241);

  const { windows, commute } = expandModel(model, Math.min(from, now - 2 * DAY), horizonEnd);
  // Travel (1 in 3): before an event, across a window edge, inside sleep, and two that overlap.
  const travel = [];
  if (r() < 1 / 3) {
    const event = input.events.length ? pick(input.events) : null;
    if (event) travel.push({ start_ts: event.start_ts - int(1, 6) * 15 * MIN, end_ts: event.start_ts, type: 'travel', event_id: event.id });
    const edge = pick(windows);
    if (edge) travel.push({ start_ts: edge.start_ts - 20 * MIN, end_ts: edge.start_ts + int(1, 4) * 10 * MIN, type: 'travel' });
    const night = sleep.length ? pick(sleep) : null;
    if (night) travel.push({ start_ts: night.start_ts - 30 * MIN, end_ts: night.start_ts + 30 * MIN, type: 'travel' });
    const t = Math.floor(now / MIN) * MIN + int(1, 48) * 30 * MIN;
    travel.push({ start_ts: t, end_ts: t + 45 * MIN, type: 'travel' }, { start_ts: t + 30 * MIN, end_ts: t + 90 * MIN, type: 'travel' });
  }
  const { events, tasks, buffers } = withTravel(seed, input, { windows, sleep });
  const busy = [...sleep, ...commute, ...travel, ...buffers].sort((a, b) => a.start_ts - b.start_ts || a.end_ts - b.end_ts);
  return { model, windows, busy, now, nowKind, events, tasks, sleep: withSleep ? { bedtime, minutes: sleepMinutes } : null };
}

/** An event's travel buffers as the scheduler gives them to the planner: busy time of type travel with its id. */
export const buffersOf = (e) => [
  ...(e.travel_before_minutes ? [{ start_ts: e.start_ts - e.travel_before_minutes * MIN, end_ts: e.start_ts, type: 'travel', event_id: e.id }] : []),
  ...(e.travel_after_minutes ? [{ start_ts: e.end_ts, end_ts: e.end_ts + e.travel_after_minutes * MIN, type: 'travel', event_id: e.id }] : []),
];

/**
 * Travel (P4 Task 7), from a fifth random stream. One seed in four gives events buffers of 0–90
 * minutes, and adds two events 20 minutes apart whose buffers overlap, one at a window's start whose
 * way there reaches outside it, one ending at :05 with 20 minutes back, and one whose way back runs
 * into sleep. One task in ten has a way there or back of 15–60 minutes; some of those have a minimum
 * block as long as the task, some an earliest start. → { events, tasks, buffers }
 */
function withTravel(seed, input, { windows, sleep }) {
  const r = seeded(seed * 2654435761 + 3);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const events = input.events.map((e) => ({ ...e }));
  if (r() < 1 / 4) {
    for (const e of events) {
      if (r() < 0.5) Object.assign(e, { travel_before_minutes: pick([0, 15, 30, 45, 60, 90]), travel_after_minutes: pick([0, 15, 20, 30, 90]) });
    }
    const add = (start, minutes, before, after) => events.push({ id: `x${events.length + 1}`, title: `Away ${events.length + 1}`, start_ts: start, end_ts: start + minutes * MIN, travel_before_minutes: before, travel_after_minutes: after });
    const base = Math.floor(input.now / (60 * MIN)) * 60 * MIN + (1 + Math.floor(r() * 30)) * 60 * MIN;
    add(base, 60, 0, 30);
    add(base + 80 * MIN, 45, 30, 0); // 20 minutes after the first: the buffers overlap
    const edge = windows.find((w) => w.start_ts > input.now && !w.discretionary);
    if (edge) add(edge.start_ts, 60, 45, 0);
    add(base + 26 * 60 * MIN + 5 * MIN - 50 * MIN, 50, 0, 20); // ends at :05
    const night = sleep.find((x) => x.start_ts > input.now);
    if (night) add(night.start_ts - 90 * MIN, 60, 0, 60);
  }
  const tasks = input.tasks.map((t) => {
    if (r() >= 0.1) return t;
    const out = { ...t, travel_before_minutes: pick([0, 15, 20, 30, 45, 60]), travel_after_minutes: pick([15, 20, 30, 60]) };
    if (r() < 0.3) out.min_chunk_minutes = t.duration_minutes;
    if (r() < 0.3) out.earliest_start_ts = input.now + Math.floor(r() * 3 * DAY / MIN) * MIN;
    return out;
  });
  return { events, tasks, buffers: events.flatMap(buffersOf) };
}

// ---------- rules ----------

/**
 * The windows of `hoursByDay` from the local day before `from` to `to`, built independently of the
 * planner: each edge is the moment the local clock reads it on that day (localMoment). → [[start, end]]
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
    const start = localMoment(day.getFullYear(), day.getMonth(), day.getDate(), mins(h.start));
    const end = localMoment(day.getFullYear(), day.getMonth(), day.getDate(), mins(h.end));
    if (end > start) out.push([start, end]);
  }
  return out;
}

const mergeList = (list) => merge(list.map(([s, e]) => [s, e]));
/** A task's way there and back around block `b`: [{ start_ts, end_ts }], none when it has no travel. */
const paddingOf = (task, b) => [
  ...(task.travel_before_minutes ? [{ start_ts: b.start_ts - task.travel_before_minutes * MIN, end_ts: b.start_ts }] : []),
  ...(task.travel_after_minutes ? [{ start_ts: b.end_ts, end_ts: b.end_ts + task.travel_after_minutes * MIN }] : []),
];
/**
 * The windows of a scenario by kind, merged: `work` and `personal` fixed windows, `discretionary`
 * ones. A scenario in the old shape has its weekday hours (localWindows) and no discretionary time.
 */
export function windowsByKind(input) {
  const from = input.now - 2 * DAY;
  const to = horizonOf(input) + DAY;
  if (!input.windows) {
    return { work: mergeList(localWindows(input.settings.workHours, from, to)), personal: mergeList(localWindows(input.settings.personalHours, from, to)), discretionary: [] };
  }
  const of = (fn) => mergeList(input.windows.filter(fn).map((w) => [w.start_ts, w.end_ts]));
  return {
    work: of((w) => w.area === 'work' && !w.discretionary),
    personal: of((w) => w.area === 'personal' && !w.discretionary),
    discretionary: of((w) => w.discretionary),
  };
}
/** Where a task of each area may be planned: its own windows and the discretionary ones, merged. */
export function areaLists(input) {
  const { work, personal, discretionary } = windowsByKind(input);
  return { work: mergeList([...work, ...discretionary]), personal: mergeList([...personal, ...discretionary]) };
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
  'a task is only planned where its area or a discretionary window allows'(input, { blocks }) {
    const rule = 'a task is only planned where its area or a discretionary window allows';
    const horizonEnd = horizonOf(input);
    const lists = areaLists(input);
    const area = Object.fromEntries(input.tasks.map((t) => [t.id, t.category === 'personal' ? 'personal' : 'work']));
    for (const b of blocks.filter((x) => !x.locked)) {
      if (!lists[area[b.task_id]].some(([s, e]) => s <= b.start_ts && b.end_ts <= e)) {
        fail(input, rule, `${describe(b)} is outside the ${area[b.task_id]} hours`);
      }
      if (b.end_ts > horizonEnd) fail(input, rule, `${describe(b)} ends after the horizon (on the grid)`);
    }
  },
  'no personal task inside fixed work hours'(input, { blocks }) {
    // The owner's rule (S-22): fixed work hours are not offered to personal work, unless a personal
    // or discretionary window covers that time too.
    const rule = 'no personal task inside fixed work hours';
    const { work, personal, discretionary } = windowsByKind(input);
    const open = mergeList([...personal, ...discretionary]);
    const personalTask = new Set(input.tasks.filter((t) => t.category === 'personal').map((t) => t.id));
    for (const b of blocks.filter((x) => !x.locked && personalTask.has(x.task_id))) {
      for (const [ws, we] of work) {
        const s = Math.max(ws, b.start_ts);
        const e = Math.min(we, b.end_ts);
        if (e > s && !open.some(([ps, pe]) => ps <= s && e <= pe)) fail(input, rule, `${describe(b)} is inside work hours ${fmt(ws)}–${fmt(we)}`);
      }
    }
  },
  'nothing is planned in hard busy time'(input, { blocks, issues = [] }) {
    // Sleep, travel and commute are like events: only a pin may sit in them, and it is reported with that reason.
    const rule = 'nothing is planned in hard busy time';
    for (const b of blocks) {
      const x = (input.busy ?? []).find((busy) => busy.start_ts < b.end_ts && b.start_ts < busy.end_ts);
      if (!x) continue;
      if (!b.locked) fail(input, rule, `${describe(b)} is inside ${x.type} ${fmt(x.start_ts)}–${fmt(x.end_ts)}`);
      const issue = issues.find((i) => i.kind === 'locked_conflict' && i.block_id === b.id);
      if (!issue) fail(input, rule, `pinned ${describe(b)} in ${x.type} has no locked_conflict`);
      // The reasons are the five largest: the type is named unless five larger ones fill the list.
      if (issue.because.length < 5 && !issue.because.some((r) => r.type === x.type)) fail(input, rule, `pinned ${describe(b)} in ${x.type}: the issue does not name ${x.type}`);
    }
  },
  'nothing is planned inside a travel buffer'(input, { blocks }) {
    // An event's buffers are busy time (the rule above). A task's way there and back: no other
    // task's block is in it, and it meets no event and no busy time. Pins are where they were put.
    // With rules, the way there or back may cross travel busy time (one journey, not two).
    const rule = 'nothing is planned inside a travel buffer';
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const hard = [...input.events, ...(input.busy ?? []).filter((x) => !input.shape || x.type !== 'travel')];
    for (const b of blocks.filter((x) => !x.locked)) {
      for (const pad of paddingOf(byId.get(b.task_id), b)) {
        const other = blocks.find((x) => x !== b && x.start_ts < pad.end_ts && pad.start_ts < x.end_ts);
        if (other) fail(input, rule, `${describe(other)} is on the way to or from ${describe(b)}`);
        const x = hard.find((h) => h.start_ts < pad.end_ts && pad.start_ts < h.end_ts);
        if (x) fail(input, rule, `the way to or from ${describe(b)} meets ${x.type ?? x.id} ${fmt(x.start_ts)}–${fmt(x.end_ts)}`);
      }
    }
  },
  "a task's way there and back lie inside its own hours"(input, { blocks }, { previous } = {}) {
    // A block carried from the last plan may have its way there under way already.
    const rule = "a task's way there and back lie inside its own hours";
    const carried = carriedIds(blocks, previous);
    const lists = areaLists(input);
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    for (const b of blocks.filter((x) => !x.locked)) {
      const t = byId.get(b.task_id);
      const [s, e] = [b.start_ts - (t.travel_before_minutes ?? 0) * MIN, b.end_ts + (t.travel_after_minutes ?? 0) * MIN];
      if (s === b.start_ts && e === b.end_ts) continue;
      if (!lists[t.category === 'personal' ? 'personal' : 'work'].some(([ws, we]) => ws <= s && e <= we)) fail(input, rule, `${describe(b)} with ${fmt(s)}–${fmt(e)} leaves its hours`);
      if (s < input.now && !carried.has(b.id)) fail(input, rule, `the way to ${describe(b)} starts before now`);
    }
  },
  'every buffer in the input appears once in the shape'(input, { blocks, shape = [] }) {
    // Per owner (an event, a task, or busy travel of no event): the minutes of its rows are its
    // merged buffers' minutes, each ending at the horizon at the latest, those that ended left out.
    const rule = 'every buffer in the input appears once in the shape';
    const horizonEnd = horizonOf(input);
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const want = new Map();
    const add = (key, s, e) => want.set(key, [...(want.get(key) ?? []), [s, e]]);
    for (const x of (input.busy ?? []).filter((y) => y.type === 'travel')) add(`event ${x.event_id ?? '-'}`, x.start_ts, x.end_ts);
    for (const b of blocks) for (const pad of paddingOf(byId.get(b.task_id), b)) add(`task ${b.task_id}`, pad.start_ts, pad.end_ts);
    const got = new Map();
    for (const r of shape) {
      if (r.kind !== 'travel') continue;
      const key = r.task_id !== undefined ? `task ${r.task_id}` : `event ${r.event_id ?? '-'}`;
      got.set(key, (got.get(key) ?? 0) + r.end_ts - r.start_ts);
    }
    for (const [key, spans] of want) {
      const minutes = merge(spans).reduce((sum, [s, e]) => {
        const end = Math.min(e, horizonEnd);
        return end > input.now && end > s ? sum + end - s : sum;
      }, 0);
      if ((got.get(key) ?? 0) !== minutes) fail(input, rule, `${key}: ${(got.get(key) ?? 0) / MIN} minutes of rows for ${minutes / MIN} of buffers`);
    }
    for (const key of got.keys()) if (!want.has(key)) fail(input, rule, `a row for ${key}, which has no buffer`);
  },
  'shape rows never overlap a block'(input, { blocks, shape = [] }) {
    for (const r of shape) {
      const b = blocks.find((x) => !x.locked && x.start_ts < r.end_ts && r.start_ts < x.end_ts);
      if (b) fail(input, 'shape rows never overlap a block', `${describe(b)} overlaps ${r.kind} ${fmt(r.start_ts)}–${fmt(r.end_ts)}`);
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

/** Blocks closer than this are one streak (a session). */
const STREAK_GAP = 15 * MIN;
/** The rules of a scenario in ms. */
const rulesMs = ({ shape }) => ({ preferred: shape.focus.preferred * MIN, min: shape.focus.min * MIN, max: shape.focus.max * MIN, recovery: shape.recovery.minutes * MIN, recoveryMin: shape.recovery.min * MIN });
/**
 * The streaks of a plan, from its blocks and the blocks of `previous` that have ended (their break
 * may still be due), each block marked `placed` when this run placed it (not carried over).
 * → [{ blocks, start, end, placed }] in time order
 */
export function streaksOf(input, { blocks }, previous = []) {
  const carried = carriedIds(blocks, previous);
  const past = previous.filter((b) => b.end_ts <= input.now).map((b) => ({ ...b, placed: false }));
  const all = [...past, ...blocks.map((b) => ({ ...b, placed: !carried.has(b.id) }))].sort((a, b) => a.start_ts - b.start_ts || a.end_ts - b.end_ts);
  const out = [];
  for (const b of all) {
    const last = out.at(-1);
    if (last && b.start_ts - last.end < STREAK_GAP) {
      last.blocks.push(b);
      last.end = Math.max(last.end, b.end_ts);
      last.placed ||= b.placed;
    } else {
      out.push({ blocks: [b], start: b.start_ts, end: b.end_ts, placed: b.placed });
    }
  }
  return out;
}
const describeStreak = (s) => `streak ${fmt(s.start)}–${fmt(s.end)} (${s.blocks.map((b) => b.task_id).join(', ')})`;

/** The rules a plan made with the rules of a day's shape keeps. Each takes (input, result, { previous }) and throws naming the seed. */
export const SHAPE_RULES = {
  'no streak is longer than the maximum focus length'(input, result, { previous } = {}) {
    const { max } = rulesMs(input);
    for (const s of streaksOf(input, result, previous).filter((x) => x.placed)) {
      if (s.end - s.start > max) fail(input, 'no streak is longer than the maximum focus length', `${describeStreak(s)} is ${(s.end - s.start) / MIN} minutes`);
    }
  },
  'a streak passes the preferred length only to finish a task'(input, result, { previous } = {}) {
    const rule = 'a streak passes the preferred length only to finish a task';
    const { preferred } = rulesMs(input);
    for (const s of streaksOf(input, result, previous).filter((x) => x.placed && x.end - x.start > preferred)) {
      const last = s.blocks.at(-1);
      const later = result.blocks.some((b) => b.task_id === last.task_id && b.start_ts > last.start_ts);
      if (result.health[last.task_id]?.unscheduledMinutes !== 0 || later) fail(input, rule, `${describeStreak(s)} is ${(s.end - s.start) / MIN} minutes and ${last.task_id} is not finished`);
    }
  },
  'a long streak is followed by a break'(input, result, { previous } = {}) {
    // A break the plan says it shortened (the ladder) may be as short as the shortest, next to an obligation.
    const rule = 'a long streak is followed by a break';
    const { min, recovery, recoveryMin } = rulesMs(input);
    const list = streaksOf(input, result, previous);
    list.forEach((s, i) => {
      const next = list[i + 1];
      if (!next || s.end - s.start < min || !(s.placed || next.blocks[0].placed)) return;
      const least = saidFor(result, 'recovery', ...s.blocks, next.blocks[0]) ? recoveryMin : recovery;
      if (next.start - s.end < least) fail(input, rule, `${describeStreak(s)} is followed at ${fmt(next.start)} by ${next.blocks[0].task_id}`);
    });
  },
  'every long streak has its recovery row and nothing else does'(input, result, { previous } = {}) {
    // Judged on plans made without a previous plan's breaks: each row lies after one long streak,
    // within its break and before the next block; each long streak whose break is not wholly taken
    // by events, busy time or a way there or back has one.
    const rule = 'every long streak has its recovery row and nothing else does';
    const { min, recovery } = rulesMs(input);
    const list = streaksOf(input, result, previous);
    // A break of the last plan whose blocks are no longer stored is kept as it was.
    const inProgress = (input.previousShape ?? []).filter((r) => r.kind === 'recovery' && r.end_ts > input.now);
    const rows = (result.shape ?? []).filter((r) => r.kind === 'recovery');
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const pads = result.blocks.flatMap((b) => paddingOf(byId.get(b.task_id), b));
    const taken = merge([...input.events, ...(input.busy ?? []), ...pads].map((x) => [x.start_ts, x.end_ts]));
    const horizonEnd = horizonOf(input);
    const used = new Set();
    list.forEach((s, i) => {
      if (s.end - s.start < min) return;
      const next = list[i + 1];
      const end = Math.min(s.end + recovery, next ? next.start : Infinity, horizonEnd);
      // The first stretch of [s.end, end) that nothing takes: the break the row shows.
      let cursor = s.end;
      let firstEnd = null;
      for (const [a, b] of taken) {
        if (b <= cursor) continue;
        if (a >= end) break;
        if (a > cursor) { firstEnd = a; break; }
        cursor = b;
      }
      if (firstEnd === null && cursor < end) firstEnd = end;
      const row = rows.find((r) => r.start_ts >= s.end && r.end_ts <= end && r.start_ts < end);
      const due = firstEnd !== null && firstEnd > input.now;
      if (due && !row) fail(input, rule, `${describeStreak(s)} has no recovery row`);
      if (row) {
        if (row.task_id !== s.blocks.at(-1).task_id) fail(input, rule, `the row after ${describeStreak(s)} names ${row.task_id}`);
        used.add(row);
      }
    });
    for (const r of rows) {
      if (!used.has(r) && !inProgress.some((p) => p.start_ts === r.start_ts && p.task_id === r.task_id)) fail(input, rule, `a recovery row ${fmt(r.start_ts)}–${fmt(r.end_ts)} follows no long streak`);
    }
  },
  'the gap between two blocks covers the transition between them'(input, result, { previous } = {}) {
    for (const { a, b, ta, tb } of neighbours(input, result, previous)) {
      if (!(a.placed || b.placed) || saidFor(result, 'transitions', a, b)) continue;
      const cost = transitionOf(input, ta, tb);
      if (b.start_ts - a.end_ts < cost * MIN) fail(input, 'the gap between two blocks covers the transition between them', `${describe(b)} starts ${(b.start_ts - a.end_ts) / MIN} minutes after ${describe(a)}; the transition is ${cost}`);
    }
  },
  'the gap is the largest single need, never the sum'(input, result, { previous } = {}) {
    const { recovery } = rulesMs(input);
    for (const n of unheld(input, result, previous)) {
      const { a, b, need, long } = n;
      const expected = n.continues ? ceilGrid(a.end_ts + need) : ceilGrid(a.end_ts + Math.max(STREAK_GAP, need, long ? recovery : 0));
      if (b.start_ts !== expected) fail(input, 'the gap is the largest single need, never the sum', `${describe(b)} after ${describe(a)}: expected ${fmt(expected)} (need ${need / MIN}, long ${long})`);
    }
  },
  'the same project never costs a gap'(input, result, { previous } = {}) {
    const { preferred } = rulesMs(input);
    for (const n of unheld(input, result, previous)) {
      const { a, b, ta, tb, need, streakStart } = n;
      if (!ta?.project_id || ta.project_id !== tb.project_id || need > 0) continue;
      if (a.end_ts - streakStart + Math.min(tb.min_chunk_minutes * MIN, b.end_ts - b.start_ts) > preferred) continue;
      // The block after it may hold it back: joining that session instead, or leaving it its gap.
      if (result.blocks.some((x) => x.start_ts >= b.end_ts && x.start_ts - b.end_ts < rulesMs(input).recovery + 60 * MIN)) continue;
      if (b.start_ts !== ceilGrid(a.end_ts)) fail(input, 'the same project never costs a gap', `${describe(b)} does not follow ${describe(a)} at ${fmt(ceilGrid(a.end_ts))}`);
    }
  },
  'soft personal work never takes a day past its target'(input, result, { previous } = {}) {
    if (!input.days) return;
    const carried = carriedIds(result.blocks, previous);
    const relaxed = new Set(result.relaxed.find((x) => x.rule === 'utilisation')?.task_ids ?? []);
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const limited = (b) => !carried.has(b.id) && byId.get(b.task_id).category === 'personal' && !planHard(byId.get(b.task_id)) && !relaxed.has(b.task_id);
    for (const d of input.days.filter((x) => x.percent < 100)) {
      const disc = discretionaryOf(input, d);
      const open = disc.reduce((sum, [a, b]) => sum + b - a, 0);
      const inside = (list) => list.reduce((sum, b) => sum + disc.reduce((t, [a, z]) => t + Math.max(0, Math.min(z, b.end_ts) - Math.max(a, b.start_ts)), 0), 0);
      const mine = inside(result.blocks.filter(limited));
      // Blocks carried over count against the budget. (A block placed in the same run may come after:
      // work, a task the target relaxed, or an obligation placed again in a later round of settling
      // next to a personal block kept from an earlier one.)
      const others = inside(result.blocks.filter((b) => carried.has(b.id)));
      const budget = Math.max(0, Math.floor(open * d.percent / 100 / GRID_MS) * GRID_MS - others);
      if (mine > budget) fail(input, 'soft personal work never takes a day past its target', `${d.day}: ${mine / MIN} minutes of personal work, budget ${budget / MIN}`);
    }
  },
  'time kept free is said, not hidden'(input, result) {
    if (!input.days) return;
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const taken = merge([...result.blocks, ...result.blocks.flatMap((b) => paddingOf(byId.get(b.task_id), b))].map((x) => [x.start_ts, x.end_ts]));
    for (const issue of result.issues.filter((i) => i.kind === 'no_room_in_horizon')) {
      const t = byId.get(issue.task_id);
      if (t.category !== 'personal' || planHard(t)) continue;
      // Free discretionary time inside its window, on a day with a target.
      const free = input.days.filter((d) => d.percent < 100).flatMap((d) => discretionaryOf(input, d))
        .flatMap(([a, b]) => subtract(Math.max(a, issue.window.from), Math.min(b, issue.window.to), taken));
      if (free.reduce((sum, [a, b]) => sum + b - a, 0) >= GRID_MS && !issue.because.some((x) => x.type === 'kept_free')) {
        fail(input, 'time kept free is said, not hidden', `${t.id} has no room, free time is kept and its reasons do not say so`);
      }
    }
  },
  'a break shorter than the profile\'s is always announced'(input, result, { previous } = {}) {
    // The ladder may shorten the break after a session to the shortest; the plan then names an
    // obligation of that session (or the one after it) under `relaxed` and the row says `relaxed`.
    const rule = 'a break shorter than the profile\'s is always announced';
    const { min, recovery, recoveryMin } = rulesMs(input);
    const list = streaksOf(input, result, previous);
    list.forEach((s, i) => {
      const next = list[i + 1];
      if (!next || s.end - s.start < min || !(s.placed || next.blocks[0].placed) || next.start - s.end >= recovery) return;
      const what = `${describeStreak(s)} is followed at ${fmt(next.start)} by ${next.blocks[0].task_id}`;
      if (!saidFor(result, 'recovery', ...s.blocks, next.blocks[0])) fail(input, rule, `${what} and relaxed does not say so`);
      if (next.start - s.end < recoveryMin) fail(input, rule, `${what}, under the shortest break`);
      const row = (result.shape ?? []).find((x) => x.kind === 'recovery' && x.start_ts >= s.end && x.end_ts <= next.start);
      if (row && !row.relaxed) fail(input, rule, `${what} and its row is not marked relaxed`);
    });
  },
  'every entry of relaxed is something that happened'(input, result, { previous } = {}) {
    // recovery: an obligation of a session of at least the minimum followed by a shorter break than
    // the profile's, or of the block after it; transitions: an obligation either side of a gap
    // shorter than its transition; utilisation: a personal task with a deadline and a block, placed
    // (when not carried) where a day holds more than its budget.
    const rule = 'every entry of relaxed is something that happened';
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const named = (r) => result.relaxed.find((x) => x.rule === r)?.task_ids ?? [];
    const { min, recovery } = rulesMs(input);
    const list = streaksOf(input, result, previous);
    for (const id of named('recovery')) {
      const ok = planHard(byId.get(id)) && list.some((s, i) => list[i + 1] && s.end - s.start >= min && list[i + 1].start - s.end < recovery
        && [...s.blocks, list[i + 1].blocks[0]].some((b) => b.task_id === id));
      if (!ok) fail(input, rule, `${id} is named under recovery and no break of its was shortened`);
    }
    const pairs = neighbours(input, result, previous);
    for (const id of named('transitions')) {
      const ok = planHard(byId.get(id)) && pairs.some(({ a, b, ta, tb }) => (a.task_id === id || b.task_id === id) && b.start_ts - a.end_ts < transitionOf(input, ta, tb) * MIN);
      if (!ok) fail(input, rule, `${id} is named under transitions and no transition of its was shortened`);
    }
    const carried = carriedIds(result.blocks, previous);
    for (const id of named('utilisation')) {
      const t = byId.get(id);
      const own = result.blocks.filter((b) => b.task_id === id);
      if (!t || t.category !== 'personal' || t.deadline_ts == null || !own.length) fail(input, rule, `${id} is named under utilisation without a deadline or a block`);
      if (own.some((b) => carried.has(b.id))) continue; // kept from the plan that placed it past the target
      const over = (input.days ?? []).filter((d) => d.percent < 100).some((d) => {
        const disc = discretionaryOf(input, d);
        const inside = (blocks) => blocks.reduce((sum, b) => sum + disc.reduce((x, [a, z]) => x + Math.max(0, Math.min(z, b.end_ts) - Math.max(a, b.start_ts)), 0), 0);
        const open = disc.reduce((sum, [a, b]) => sum + b - a, 0);
        return inside(own) > 0 && inside(result.blocks) > Math.floor(open * d.percent / 100 / GRID_MS) * GRID_MS;
      });
      if (!over) fail(input, rule, `${id} is named under utilisation and no day it is in holds more than its budget`);
    }
  },
  'one row per gap'(input, result) {
    // Travel rows may overlap each other: a way there may lie in an event's way back (one journey).
    const rows = [...(result.shape ?? [])].sort((x, y) => x.start_ts - y.start_ts);
    rows.forEach((r, i) => {
      for (let j = i + 1; j < rows.length && rows[j].start_ts < r.end_ts; j++) {
        if (r.kind !== 'travel' || rows[j].kind !== 'travel') fail(input, 'one row per gap', `${r.kind} ${fmt(r.start_ts)}–${fmt(r.end_ts)} overlaps ${rows[j].kind} ${fmt(rows[j].start_ts)}–${fmt(rows[j].end_ts)}`);
      }
    });
  },
};

const ceilGrid = (t) => Math.ceil(t / GRID_MS) * GRID_MS;
/** Whether the plan says it relaxed `rule` (recovery, transitions) for the task of any of the blocks. */
function saidFor(result, rule, ...blocks) {
  const ids = result.relaxed?.find((x) => x.rule === rule)?.task_ids ?? [];
  return blocks.some((b) => ids.includes(b.task_id));
}
/** [a, b) less the sorted, merged `taken` list: [[s, e]]. */
function subtract(a, b, taken) {
  const out = [];
  let cursor = a;
  for (const [s, e] of taken) {
    if (e <= cursor) continue;
    if (s >= b) break;
    if (s > cursor) out.push([cursor, s]);
    cursor = Math.max(cursor, e);
  }
  if (cursor < b) out.push([cursor, b]);
  return out;
}
/** The discretionary time of day `d` still ahead: personal and discretionary windows from the grid-rounded now, less events and busy time. */
function discretionaryOf(input, d) {
  const hard = merge([...input.events, ...(input.busy ?? [])].map((x) => [x.start_ts, x.end_ts]));
  const from = Math.max(d.from, ceilGrid(input.now));
  return areaLists(input).personal.flatMap(([a, b]) => (Math.min(b, d.to) > Math.max(a, from) ? subtract(Math.max(a, from), Math.min(b, d.to), hard) : []));
}
/** Tasks a plan with rules sets aside until the rest of the second pass is placed. */
const planHard = (t) => t.deadline_kind === 'hard' && t.deadline_ts != null;
export const isSmall = (input, t) => !planHard(t) && left(t) > 0 && left(t) < (input.shape.smallTask ?? 0)
  && t.deadline_ts == null && t.priority !== 'asap' && t.status !== 'in_progress';
/** Where each task comes in the planner's passes: hard deadlines, then the rest, then small tasks. → Map(id → index) */
export function passRank(input) {
  const hard = input.tasks.filter(planHard).sort(hardOrder);
  const soft = input.tasks.filter((t) => !planHard(t)).sort(taskOrder);
  const order = [...hard, ...soft.filter((t) => !isSmall(input, t)), ...soft.filter((t) => isSmall(input, t))];
  return new Map(order.map((t, i) => [t.id, i]));
}
/**
 * Neighbours whose second block was placed in this run and nothing but the first held back: one
 * unbroken stretch of the second task's windows from the first's end (or the second's way there,
 * when earlier) to the second's start, with no event, busy time or break in progress in it, and
 * neither now, the earliest start nor the way there later than the first's end.
 * → neighbours, each with `continues` (the second joins the first's streak)
 */
function unheld(input, result, previous) {
  // With grouping a task may be placed before others that come earlier in the pass order, and the
  // ladder's rungs leave positions the next round keeps, which a plan does not show: these rules are
  // judged on plans made with both off (`group: false`, `ladder: false`).
  if (input.shape.group !== false || input.shape.ladder !== false) return [];
  const rank = passRank(input);
  const lists = areaLists(input);
  const taken = merge([...input.events, ...(input.busy ?? [])].map((x) => [x.start_ts, x.end_ts]));
  const breaks = (input.previousShape ?? []).filter((r) => r.kind === 'recovery' && r.end_ts > input.now);
  return neighbours(input, result, previous).filter((n) => {
    const { a, b, tb } = n;
    // The first was placed after the second (later in the pass order): the second did not wait for it.
    if (!b.placed || !tb || (a.placed && rank.get(a.task_id) > rank.get(b.task_id))) return false;
    const before = (tb.travel_before_minutes ?? 0) * MIN;
    const from = Math.max(ceilGrid(input.now), ceilGrid(tb.earliest_start_ts ?? -Infinity), ceilGrid(input.now + before));
    if (from > ceilGrid(a.end_ts)) return false;
    const lo = Math.min(a.end_ts, b.start_ts - before);
    const own = lists[tb.category === 'personal' ? 'personal' : 'work'];
    if (!own.some(([s, e]) => s <= lo && b.start_ts <= e)) return false;
    if (taken.some(([s, e]) => s < b.start_ts && e > lo)) return false;
    if (breaks.some((r) => r.start_ts < b.start_ts && r.end_ts > a.end_ts)) return false;
    n.continues = b.start_ts - a.end_ts < STREAK_GAP;
    return true;
  });
}

/**
 * The transition from task a to task b in minutes, by the scenario's costs: worked out here apart
 * from the planner. Same task 0; same project 0; an unknown kind in one area 0; the pair, then `a>*`, then `*>b`;
 * the same kind; else the fallback.
 */
export function transitionOf(input, a, b) {
  const t = input.shape?.transition;
  if (!t || !a || !b || a.id === b.id) return 0;
  if (a.project_id && a.project_id === b.project_id) return 0;
  const area = (x) => (x.category === 'personal' ? 'personal' : 'work');
  if ((!a.context || !b.context) && area(a) === area(b)) return 0;
  const keys = [a.context && b.context && `${a.context}>${b.context}`, a.context && `${a.context}>*`, b.context && `*>${b.context}`];
  for (const k of keys) if (k && t.pairs[k] !== undefined) return t.pairs[k];
  return a.context && a.context === b.context ? t.sameContext : t.fallback;
}

/**
 * Neighbouring blocks of a plan's timeline (its blocks and those of `previous` that ended), each
 * pair with what the gap must hold: { a, b, ta, tb, need (ms: the largest of travel and transition),
 * long (a ends a streak of at least the minimum session), streakStart (of a's streak) }.
 */
export function neighbours(input, result, previous = []) {
  const { min } = rulesMs(input);
  const byId = new Map(input.tasks.map((t) => [t.id, t]));
  const out = [];
  const list = streaksOf(input, result, previous).flatMap((s) => s.blocks.map((b, i) => ({ b, s, last: i === s.blocks.length - 1 })));
  for (let i = 1; i < list.length; i++) {
    const { b: a, s, last } = list[i - 1];
    const { b } = list[i];
    const ta = byId.get(a.task_id);
    const tb = byId.get(b.task_id);
    const need = Math.max((ta?.travel_after_minutes ?? 0) * MIN, (tb?.travel_before_minutes ?? 0) * MIN, transitionOf(input, ta, tb) * MIN);
    out.push({ a, b, ta, tb, need, long: last && s.end - s.start >= min, streakStart: s.start });
  }
  return out;
}

/** Throws an AssertionError naming the seed and the broken rule. Checks every rule in RULES. */
export function assertPlanValid(input, result, options = {}) {
  for (const rule of Object.values(RULES)) rule(input, result, options);
}

/** What a plan placed, without ids: comparable across runs. */
export const placements = (result) => result.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]);

/**
 * A short hash of what a plan decides: its blocks (task, start, end, seq, locked), shape rows,
 * relaxations, health and issues. Two plans with the same fingerprint place the same work at the
 * same times and say the same about it.
 */
export function fingerprint(result) {
  const blocks = result.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts, b.seq, b.locked ? 1 : 0]);
  const text = JSON.stringify([blocks, result.shape ?? null, result.relaxed ?? null, result.health, result.issues]);
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** The fingerprints of every corpus plan as the planner made them before Phase 5, per suite and zone. */
export const FINGERPRINTS_FILE = new URL('../unit/fixtures/plan-fingerprints.json', import.meta.url);

/**
 * Compare the fingerprints of `groups` (Map key → results, in a fixed order) with those recorded for
 * `suite` in this process's zone. With UPDATE_FINGERPRINTS=1 they are recorded instead (run the
 * property files one at a time: each rewrites the file). A zone with nothing recorded is not judged.
 * → the number of plans compared
 */
export function checkFingerprints(suite, groups) {
  const zone = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const section = `${suite} ${zone}`;
  // One hash per group (its plans' fingerprints in order), so the file stays small.
  const now = Object.fromEntries([...groups].map(([key, results]) => [key, createHash('sha256').update(results.map(fingerprint).join(' ')).digest('hex').slice(0, 16)]));
  const all = existsSync(FINGERPRINTS_FILE) ? JSON.parse(readFileSync(FINGERPRINTS_FILE, 'utf8')) : {};
  if (process.env.UPDATE_FINGERPRINTS === '1') {
    all[section] = now;
    const sorted = Object.fromEntries(Object.keys(all).sort().map((k) => [k, all[k]]));
    writeFileSync(FINGERPRINTS_FILE, `${JSON.stringify(sorted, null, 1)}\n`);
    return 0;
  }
  const recorded = all[section];
  if (!recorded) return 0;
  assert.deepEqual(Object.keys(now), Object.keys(recorded), `${section}: the same plans are compared`);
  let compared = 0;
  for (const [key, hash] of Object.entries(now)) {
    assert.equal(hash, recorded[key], `${section}: ${key} plans differently from before`);
    compared += groups.get(key).length;
  }
  return compared;
}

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
 * The median time `fn` keeps this thread busy, in ms, by the thread's own CPU clock: unlike
 * `median`, it does not count the time other processes take from it (the unit suite runs its files
 * side by side). For budgets of synchronous work.
 */
export function cpuMedian(fn, runs = 7) {
  // Node 22 has no thread clock: the process's (this thread and the collector's) stands in.
  const threadCpu = () => {
    const used = process.threadCpuUsage ? process.threadCpuUsage() : process.cpuUsage();
    return (used.user + used.system) / 1000;
  };
  fn();
  const times = [];
  for (let i = 0; i < runs; i++) {
    const started = threadCpu();
    fn();
    times.push(threadCpu() - started);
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
  // With rules the replan also reads the plan's breaks.
  return { ...input, tasks, previous, fresh: false, ...(input.shape ? { previousShape: result.shape, past: result.past, previousRelaxed: result.relaxed } : {}) };
}

/**
 * The input of the next replan of `result`, as the server reads it once the plan is stored: its
 * blocks (a block that had ended is no longer stored) and, with rules, its shape rows, the blocks
 * that ended a short while ago and what it relaxed.
 */
export function replanOf(input, result, changes = {}) {
  return { ...input, previous: result.blocks, ...(input.shape ? { previousShape: result.shape, past: result.past, previousRelaxed: result.relaxed } : {}), fresh: false, ...changes };
}

/**
 * Start my day (P4 Task 13): the day `input.now` belongs to by a 04:00 rollover, and the moment its
 * plan was made, the start of its first window (or of the day, when no window began before now).
 * The pair is `before`, planned at that moment, and `after`, the same input at `input.now` with
 * `before` stored and the day to rebuild. → { from, to, start }
 */
export function wakeDay(input) {
  const t = new Date(input.now);
  const early = input.now < localMoment(t.getFullYear(), t.getMonth(), t.getDate(), 240);
  const date = new Date(t.getFullYear(), t.getMonth(), t.getDate() - (early ? 1 : 0));
  const [y, m, d] = [date.getFullYear(), date.getMonth(), date.getDate()];
  const from = localMoment(y, m, d, 240);
  const to = localMoment(y, m, d + 1, 240);
  const starts = input.windows.filter((w) => w.end_ts > from && w.start_ts < to).map((w) => Math.max(w.start_ts, from));
  return { from, to, start: Math.min(input.now, starts.length ? Math.min(...starts) : from) };
}
