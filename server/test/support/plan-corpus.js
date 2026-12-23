// Seeded planner inputs and the rules every plan must keep. No Math.random: a seed is a scenario,
// and every failure names its seed so it can be replayed with `scenario(seed)`.
import assert, { AssertionError } from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { test } from 'node:test';
import { NOT_JUDGED } from './ledger.js';
import { GRID_MS, FREEZE_MINUTES, taskOrder, hardOrder } from '../../src/plan.js';
import { obligationsOf, walksOf } from '../../src/obligations.js';
import { freedomOf, workableAt } from '../../src/freedom.js';
import { nextAction } from '../../src/next-action.js';
import { checkSpan, checkExtension, blockReasons } from '../../src/today.js';
import { runIntent } from '../../src/intents.js';
import { wantedNudges, decide, applyDecision, passes, HELD_UNWORKABLE, FOLLOW_UP } from '../../src/nudges.js';
import { planSchedule, localAt as planLocalAt, windowsFromHours } from '../../src/plan.js';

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
/**
 * Whether the stored plan meets `task`'s date as the planner counts it: its blocks not yet over,
 * before the date, counted from where work was last counted (a block in progress from its start or
 * the last report), against the whole work left. Exact: no rounding on either side.
 */
export const planCoversLeft = (task, blocks, now) => minutesBefore(blocks.filter((b) => b.task_id === task.id && b.end_ts > now), task.deadline_ts, countsFrom(task, now)) >= left(task);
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
    if (!input.days) return NOT_JUDGED;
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
    if (!input.days) return NOT_JUDGED;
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
  // Options blanked: an option offered is advice, and a new kind of it (P5's add_window) moves no
  // block. What is planned, and every issue with its reasons, still is compared.
  const issues = result.issues.map((i) => ({ ...i, options: [] }));
  const text = JSON.stringify([blocks, result.shape ?? null, result.relaxed ?? null, result.health, issues]);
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
  return checkFingerprintHashes(suite, new Map([...groups].map(([key, results]) => [key, { hash: groupHash(results), plans: results.length }])));
}

/** One hash for a group of plans: their fingerprints in order. Kept per group so the file stays small. */
export const groupHash = (results) => hashOfFingerprints(results.map(fingerprint));
/** groupHash from the plans' fingerprints (a suite that lets each plan go as it is made keeps only these). */
export const hashOfFingerprints = (prints) => createHash('sha256').update(prints.join(' ')).digest('hex').slice(0, 16);

const zoneOf = () => process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * checkFingerprints for groups already hashed: `hashes` is Map(key → { hash, plans }), in the order
 * the groups were made (a suite that lets its plans go keeps only these). → the number of plans compared
 */
export function checkFingerprintHashes(suite, hashes) {
  const section = `${suite} ${zoneOf()}`;
  const now = Object.fromEntries([...hashes].map(([key, { hash }]) => [key, hash]));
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
    compared += hashes.get(key).plans;
  }
  return compared;
}

/** What each property suite judged, per zone (UPDATE_RULE_COUNTS=1 records it). */
export const RULE_COUNTS_FILE = new URL('../unit/fixtures/plan-rule-counts.json', import.meta.url);

/**
 * Compare what the ledger `L` judged (every rule: cases and their digest; every tally) with what was
 * recorded for `suite` in this zone; with UPDATE_RULE_COUNTS=1 record it instead (one file at a time).
 * A zone with nothing recorded fails (record it first), and so does a comparison of nothing.
 * `file` is for the test of this function. → the number of names compared
 */
export function checkRuleCounts(suite, L, tallies, { file = RULE_COUNTS_FILE } = {}) {
  const section = `${suite} ${zoneOf()}`;
  const now = { ...L.rules(), ...Object.fromEntries(tallies.map((name) => [`tally ${name}`, [L.count(name) + L.size(name)]])) };
  const all = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (process.env.UPDATE_RULE_COUNTS === '1') {
    all[section] = now;
    const sorted = Object.fromEntries(Object.keys(all).sort().map((k) => [k, all[k]]));
    writeFileSync(file, `${JSON.stringify(sorted, null, 1)}\n`);
    return 0;
  }
  const recorded = all[section];
  assert.ok(recorded, `${section}: nothing recorded; UPDATE_RULE_COUNTS=1 records it (one file at a time)`);
  assert.ok(Object.keys(now).length > 0, `${section}: nothing compared`);
  assert.deepEqual(Object.keys(now).sort(), Object.keys(recorded).sort(), `${section}: the same rules are judged`);
  for (const [name, value] of Object.entries(now)) assert.deepEqual(value, recorded[name], `${section}: ${name} is judged on other cases than before`);
  return Object.keys(now).length;
}

// ---------- Performance budgets that survive a busy machine (docs/superpowers/plans/2026-12-12-phase-7.md, E4) ----------

/** This thread's CPU time in ms (Node 22 has no thread clock: the process's stands in). */
export const threadCpu = () => {
  const used = process.threadCpuUsage ? process.threadCpuUsage() : process.cpuUsage();
  return (used.user + used.system) / 1000;
};

/**
 * The lowest and the median CPU time of `runs` calls of `fn`, after one to warm up. Load only ever
 * adds time, so the lowest is the nearest to the code's own cost, and a slower algorithm raises it as
 * surely as it raises the median. `clock` is for the tests of this helper. → { lowest, median }
 */
export function cpuLowest(fn, runs = 9, clock = threadCpu) {
  fn();
  const times = [];
  for (let i = 0; i < runs; i++) {
    const started = clock();
    fn();
    times.push(clock() - started);
  }
  times.sort((a, b) => a - b);
  return { lowest: times[0], median: times[Math.floor(runs / 2)] };
}

/**
 * cpuLowest for a cost below half a millisecond (E2 of 12b): each of `runs` readings times `batch`
 * calls of `fn` and is divided by `batch`, so one reading is well above the clock's grain; one batch
 * first to warm up. → { lowest, median } per call
 */
export function cpuLowestOf(fn, { batch = 20, runs = 9, clock = threadCpu } = {}) {
  const many = () => {
    for (let i = 0; i < batch; i++) fn();
  };
  const { lowest, median } = cpuLowest(many, runs, clock);
  return { lowest: lowest / batch, median: median / batch };
}

/**
 * The yardstick's lowest reading on the quiet machine, in ms of CPU: read on the development machine
 * (an Apple silicon Mac, 4 performance and 6 efficiency cores) on 2026-12-12, in a run whose readings
 * matched the history's quiet ones (a whole replan 5.0 ms, Today 18 ms). PERF_YARDSTICK_MS overrides
 * it for one run (another machine: run `npm run test:perf` alone and take the printed yardstick).
 */
export const YARDSTICK_MS = Number(process.env.PERF_YARDSTICK_MS) || 1.8;
/** The most a budget is loosened by a slow machine; past it the run is not judged. */
export const MAX_SCALE = 3;
/** The yardstick before and after a measurement may differ by this share of the lower; past it the run is not judged. */
export const YARDSTICK_SPREAD = 0.5;
/** A case fails at this many times its recorded quiet cost (scaled like the budget), so a doubling fails on the quiet machine (proved: every absolute case timed twice failed). */
export const REGRESSION = 1.5;
/**
 * The machine-independent budget: a case with a recorded quiet cost fails when its reading ÷ the
 * yardstick's passes its recorded ratio (quiet cost ÷ YARDSTICK_MS) by this factor, so a faster machine
 * tightens the limit and a regression cannot hide behind the scale. Judged from RATIO_FROM_MS of quiet
 * cost up: below a millisecond the CPU clock's grain is a large share of the reading.
 */
export const RATIO_SLACK = 1.3;
export const RATIO_FROM_MS = 1;

let yardDb = null;
/** The yardstick's own table: 2000 seeded rows, made once per process. */
function yardTable() {
  if (yardDb) return yardDb;
  yardDb = new Database(':memory:');
  yardDb.exec('CREATE TABLE y (k INTEGER, g INTEGER, v TEXT)');
  const r = seeded(7);
  const insert = yardDb.prepare('INSERT INTO y VALUES (?, ?, ?)');
  yardDb.transaction(() => {
    for (let i = 0; i < 2000; i++) insert.run(Math.floor(r() * 1e6), i % 37, `v${i}`);
  })();
  // The first readings of a process are still being optimized: warmed here, once.
  for (let i = 0; i < 30; i++) toyPlan();
  return yardDb;
}

/**
 * A toy planner of the yardstick's own, in plain JavaScript: seeded busy intervals sorted and merged,
 * then seeded jobs placed first fit into the gaps. Its cost is mostly code the optimizing compiler
 * must make fast, like the planner's: on a loaded machine whose background threads (where V8
 * optimizes) are starved, the planner ran five times slower while native work (a builtin sort, a
 * SQLite query) barely moved; with the optimizer off this toy reads 3.4 times its cost and Today 4.8.
 */
function toyPlan() {
  const r = seeded(13);
  const day = 30 * 96;
  const busy = Array.from({ length: 1500 }, () => {
    const start = Math.floor(r() * day);
    return { start, end: start + 1 + Math.floor(r() * 8) };
  });
  busy.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const b of busy) {
    const last = merged[merged.length - 1];
    if (last && b.start <= last.end) last.end = Math.max(last.end, b.end);
    else merged.push({ ...b });
  }
  const gaps = [];
  let at = 0;
  for (const m of merged) {
    if (m.start > at) gaps.push({ start: at, end: m.start });
    at = m.end;
  }
  gaps.push({ start: at, end: day });
  const placed = [];
  for (let j = 0; j < 1200; j++) {
    const need = 1 + Math.floor(r() * 6);
    const gap = gaps.find((x) => x.end - x.start >= need && !placed.some((p) => p.start < x.start + need && x.start < p.end));
    if (!gap) continue;
    placed.push({ id: `j${j}`, start: gap.start, end: gap.start + need, reason: [{ term: 'fits', at: gap.start }] });
    gap.start += need;
  }
  return placed.length;
}

/**
 * A fixed piece of work that touches no code of Flow's (so a regression in Flow cannot move it): the
 * toy planner above, a seeded array of 5000 sorted, and five grouped queries on an in-memory SQLite
 * table. Its lowest CPU time of nine, in ms (the process's first call warms the toy planner).
 */
export function yardstick() {
  const query = yardTable().prepare('SELECT g, COUNT(*) AS n, MAX(k) AS m FROM y WHERE k > ? GROUP BY g ORDER BY m DESC');
  const work = () => {
    const r = seeded(11);
    const list = Array.from({ length: 5000 }, (_, i) => ({ id: `x${i}`, start: Math.floor(r() * 1e9) }));
    list.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
    let rows = 0;
    for (let i = 0; i < 5; i++) rows += query.all(i * 1000).length;
    return rows + list.length + toyPlan();
  };
  return cpuLowest(work, 9).lowest;
}

/**
 * Whether `ms` keeps its budget on this machine, judged by the yardstick read before and after.
 * scale = max(1, the lower yardstick ÷ base); the limit is `budget(min(scale, MAX_SCALE))`: never
 * tighter than written, never looser than three times. Not judged when the scale is past MAX_SCALE or
 * the two readings differ by more than half. A budget that is a ratio of two readings taken side by
 * side (`ratio`) is judged however slow the machine, since both sides slow together. With `quiet`
 * (the case's cost on the quiet machine, RATIO_FROM_MS or more), the reading ÷ the yardstick must also
 * stay within RATIO_SLACK of quiet ÷ base, on a fast machine too. Pure.
 * → { verdict: 'pass' | 'fail' | 'not_judged', limit, scale, why }
 */
export function judgeBudget({ ms, budget, yardstick: [before, after], base = YARDSTICK_MS, ratio = false, quiet }) {
  const low = Math.min(before, after);
  const scale = Math.max(1, low / base);
  let limit = budget(Math.min(scale, MAX_SCALE));
  let yard = `yardstick ${before.toFixed(1)} ms before, ${after.toFixed(1)} after, quiet ${base} ms`;
  if (Math.max(before, after) - low > YARDSTICK_SPREAD * low) return { verdict: 'not_judged', limit, scale, why: `the machine's speed changed during the measurement (${yard})` };
  if (scale > MAX_SCALE && !ratio) return { verdict: 'not_judged', limit, scale, why: `the machine is ${scale.toFixed(1)} times slower than the quiet one (${yard})` };
  if (quiet !== undefined && quiet >= RATIO_FROM_MS) {
    const allowed = (quiet / base) * RATIO_SLACK;
    limit = Math.min(limit, allowed * low);
    yard += `; ${(ms / low).toFixed(2)} times the yardstick, at most ${allowed.toFixed(2)}`;
  }
  return { verdict: ms < limit ? 'pass' : 'fail', limit, scale, why: yard };
}

/** The budgets not judged in this process, said again as the last thing the file prints, so no summary can hide them. */
const notJudged = [];
const banner = () => {
  if (!notJudged.length) return;
  const line = '!'.repeat(72);
  console.log([line, `!! ${notJudged.length} PERFORMANCE BUDGET${notJudged.length === 1 ? '' : 'S'} NOT JUDGED: this run says nothing about ${notJudged.length === 1 ? 'it' : 'them'}.`,
    ...notJudged.map((x) => `!!   ${x}`), '!! Run `npm run test:perf --prefix server` alone with PERF_STRICT=1 to judge them.', line].join('\n'));
};

/**
 * What a judgement does to test `t`: a pass is a diagnostic; a failure fails; "not judged" is said
 * loudly and the test is skipped with the reason, or, with PERF_STRICT=1 (the measured runs and CI),
 * fails, so a budget cannot rot unseen. → whether the test may go on
 */
export { banner as notJudgedBanner, notJudged };
export function reportBudget(t, what, { lowest, median }, verdict, { strict = process.env.PERF_STRICT === '1', log = console.log } = {}) {
  const ms = (x) => x.toFixed(x < 1 ? 4 : 2);
  const read = `${what}: lowest ${ms(lowest)} ms of CPU (median ${ms(median)}), limit ${verdict.limit.toFixed(verdict.limit < 1 ? 4 : 1)} ms at scale ${verdict.scale.toFixed(2)}`;
  if (verdict.verdict === 'not_judged') {
    const said = `NOT JUDGED: ${read}; ${verdict.why}`;
    if (strict) assert.fail(`${said} (PERF_STRICT=1)`);
    log(said);
    if (!notJudged.length) process.once('exit', banner);
    notJudged.push(`${what}: ${verdict.why}`);
    t.skip(`NOT JUDGED: ${verdict.why}`);
    return false;
  }
  assert.ok(verdict.verdict === 'pass', `${read}; ${verdict.why}`);
  t.diagnostic(`${read}; ${verdict.why}`);
  return true;
}

/**
 * The limit of a case at `scale`: its written budget, or REGRESSION times its recorded quiet cost
 * when that is lower (so a doubling fails on the quiet machine), times the scale.
 */
export const limitOf = (budget, quiet = Infinity) => (scale) => Math.min(budget, quiet * REGRESSION) * scale;

/**
 * Measure `fn` (lowest of nine) between two readings of the yardstick and judge it against `budget`
 * (ms on the quiet machine; with `quiet`, the case's recorded quiet cost, as limitOf says; or a
 * function of the scale for a budget that is a ratio). With `batch` (a cost under half a
 * millisecond, Phase 13 B1), each reading times `batch` calls and the per-call cost is judged
 * (cpuLowestOf). `clock`, `yard` and `base` are for the tests of this helper. → { lowest, median, judged }
 */
export function withinBudget(t, what, fn, budget, { runs = 9, quiet, batch, clock = threadCpu, yard = yardstick, base = YARDSTICK_MS } = {}) {
  const before = yard();
  const m = batch ? cpuLowestOf(fn, { batch, runs, clock }) : cpuLowest(fn, runs, clock);
  const after = yard();
  const limit = typeof budget === 'function' ? budget : limitOf(budget, quiet);
  const judged = reportBudget(t, what, m, judgeBudget({ ms: m.lowest, budget: limit, yardstick: [before, after], base, quiet }));
  return { ...m, judged };
}

/**
 * The input after taking `option` of `issue`, planned from `result` (the plan that offered it), as
 * the server does when the change is saved: a task field is changed, or a block is unpinned.
 */
/** The time an add_window option adds, as a window: its date's local clock read at both edges. */
export function extraWindow(option) {
  const [y, m, d] = option.day.split('-').map(Number);
  return { start_ts: planLocalAt(y, m - 1, d, option.start_minute), end_ts: planLocalAt(y, m - 1, d, option.end_minute), area: option.area, discretionary: false };
}

/**
 * The rule of an add_window option (P5): the time it adds lies after now, ends by the task's
 * deadline, is at most three hours on the grid, is of the task's area, and touches no event, no
 * busy time (the night, a commute, travel) and no pinned block with its way there and back. Throws
 * naming the seed.
 */
export function checkExtraHours(input, result, issue, option) {
  const task = input.tasks.find((t) => t.id === issue.task_id);
  const w = extraWindow(option);
  const say = `seed ${input.seed}: ${JSON.stringify(option)} for ${issue.task_id}`;
  assert.ok(['hard_deadline_miss', 'window_too_small'].includes(issue.kind), `${say}: only for a deadline`);
  assert.ok(option.minutes <= 180 && option.minutes % 15 === 0 && option.end_minute - option.start_minute === option.minutes, `${say}: at most three hours, on the grid`);
  assert.ok(option.start_minute % 15 === 0 && option.end_minute <= 24 * 60, `${say}: on the quarter hours of its date, ending by its midnight`);
  assert.equal(option.area, task.category === 'personal' ? 'personal' : 'work', `${say}: the task's area`);
  assert.ok(w.start_ts >= input.now && w.end_ts <= task.deadline_ts && w.end_ts - w.start_ts <= 180 * MIN, `${say}: after now and by the deadline`);
  const byId = new Map(input.tasks.map((t) => [t.id, t]));
  const pins = result.blocks.filter((b) => b.locked && byId.has(b.task_id)).flatMap((b) => [b, ...paddingOf(byId.get(b.task_id), b)]);
  for (const x of [...input.events, ...(input.busy ?? []), ...pins]) {
    assert.ok(!(x.start_ts < w.end_ts && w.start_ts < x.end_ts), `${say}: touches ${x.type ?? x.id ?? 'a pin'}`);
  }
  // Never inside the other area's fixed hours: personal time is not taken out of work hours, nor work out of personal ones.
  const windows = input.windows ?? windowsFromHours(input.settings, input.now - 2 * DAY, horizonOf(input) + DAY);
  for (const x of windows.filter((x) => !x.discretionary && x.area !== option.area)) {
    assert.ok(!(x.start_ts < w.end_ts && w.start_ts < x.end_ts), `${say}: inside ${x.area} hours ${fmt(x.start_ts)}–${fmt(x.end_ts)}`);
  }
}

/**
 * Whether working longer on one day could clear `issue` (an issue that may carry options, among the
 * first three, for a deadline the task's hours keep it from): some window right after the end of a
 * window of the task's area, on a date from now to the deadline, of 15 to 180 minutes on the grid,
 * ending by the deadline and touching no event, busy time, pin or fixed hours of the other area, once added and planned (`planFn`),
 * leaves the task short no more and no other task late or less planned that was not. Tried size by
 * size, latest date first. → the first such option, or null
 */
export function extraCouldHelp(input, result, issue, planFn) {
  if (!['hard_deadline_miss', 'window_too_small'].includes(issue.kind) || !issue.because.some((b) => b.type === 'outside_hours')) return null;
  if (result.issues.indexOf(issue) >= 3) return null;
  const task = input.tasks.find((t) => t.id === issue.task_id);
  const area = task.category === 'personal' ? 'personal' : 'work';
  const windows = input.windows ?? windowsFromHours(input.settings, input.now - 2 * DAY, horizonOf(input) + DAY);
  const list = merge(windows.filter((w) => w.discretionary || w.area === area).map((w) => [w.start_ts, w.end_ts]));
  const byId = new Map(input.tasks.map((t) => [t.id, t]));
  const pins = result.blocks.filter((b) => b.locked && byId.has(b.task_id)).flatMap((b) => [b, ...paddingOf(byId.get(b.task_id), b)]);
  // The other area's fixed hours are never offered (checkExtraHours).
  const hard = [...input.events, ...(input.busy ?? []), ...pins, ...windows.filter((w) => !w.discretionary && w.area !== area)];
  for (let i = list.length - 1; i >= 0; i--) {
    const start = list[i][1];
    if (start < Math.max(input.now, task.earliest_start_ts ?? -Infinity)) break;
    if (start >= task.deadline_ts) continue;
    const t = new Date(start);
    for (let minutes = 15; minutes <= 180 && t.getHours() * 60 + t.getMinutes() + minutes <= 24 * 60; minutes += 15) {
      const option = { action: 'add_window', day: dateName(t), start_minute: t.getHours() * 60 + t.getMinutes(), end_minute: t.getHours() * 60 + t.getMinutes() + minutes, area, minutes };
      const w = extraWindow(option);
      if (w.end_ts > task.deadline_ts || w.end_ts - w.start_ts > 180 * MIN) break;
      if (hard.some((x) => x.start_ts < w.end_ts && w.start_ts < x.end_ts) || list.some(([a, b]) => a < w.end_ts && w.start_ts < b)) break;
      const after = planFn({ ...applyOption(input, result, issue, option), options: false });
      if (after.issues.some((x) => x.task_id === issue.task_id && x.kind !== 'locked_conflict')) continue;
      if (harmsNone(input, result, after, task.id)) return option;
    }
  }
  return null;
}

/**
 * Whether no task but `taskId` is worse off in `after` than in `result`: none that meets its date
 * (of either kind, inside the horizon) misses it, and none has less planned.
 */
export function harmsNone(input, result, after, taskId) {
  const lateIn = (t, r) => t.deadline_ts != null && t.deadline_ts <= horizonOf(input) && minutesBefore(r.blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, input.now)) < Math.max(0, t.duration_minutes - (t.done_minutes ?? 0));
  return input.tasks.every((o) => o.id === taskId || ((lateIn(o, result) || !lateIn(o, after)) && after.health[o.id].unscheduledMinutes <= result.health[o.id].unscheduledMinutes));
}

/**
 * Rules over the plans after each option offered is taken, judged case by case through the ledger
 * `L` (test/support/ledger.js): the plan after each option (applyOption) is made once, however many
 * rules read it, without options of its own (a plan without options is the same plan with no option
 * listed: the rule "without options the plan is the same and no option is listed"; no rule reads the
 * options of a plan after one was taken), and let go with its case. Each rule, keyed by the name of
 * the test that reads it, is (ctx) => void and throws on a break; ctx = { input, result, name, issue,
 * option, after, caseLabel, back(), count(key, member?) }: `back()` is the plan after the window is
 * taken away again (removeOption), made once per case; `count` marks `member` (default: this option)
 * in the ledger's set `key`. → { add(input, result, variation name or null, label) }
 */
export function optionJudge(planFn, rules, L) {
  return {
    /** One case: `label` names it (the seed, and the variation where there is one). */
    add(input, result, name, label) {
      let back;
      result.issues.forEach((issue, k) => issue.options.forEach((option, j) => {
        const after = planFn({ ...applyOption(input, result, issue, option), options: false }, 'o');
        const id = `${label} option ${k}.${j}`;
        const ctx = {
          input, result, name, issue, option, after, caseLabel: label,
          back: () => (back ??= planFn({ ...removeOption(input, result), options: false }, 'r')),
          count: (key, of = id) => L.mark(key, of),
        };
        for (const [rule, fn] of Object.entries(rules)) L.check(rule, id, () => fn(ctx));
      }));
    },
  };
}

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
  // Working longer on one day: a window of that date, as POST /api/day/:day/windows adds it (an
  // input in the shape before day profiles gets its weekday hours as windows first), replanned with
  // nothing released, as the server does (scheduler.js changeDays, release: false).
  const windows = option.action === 'add_window' ? [...(input.windows ?? windowsFromHours(input.settings, input.now - 2 * DAY, horizonOf(input) + DAY)), extraWindow(option)] : input.windows;
  // With rules the replan also reads the plan's breaks.
  return { ...input, tasks, previous, ...(windows ? { windows } : {}), fresh: false, ...(input.shape ? { previousShape: result.shape, past: result.past, previousRelaxed: result.relaxed } : {}) };
}

/**
 * The input of the replan after the window an add_window option added is taken away again
 * (DELETE /api/day/:day/windows/:id): the server plans from the plan remembered when the window was
 * added (scheduler.js changeDays `restore`), `result`, for `input` (without the window), nothing
 * released: with nothing else changed, the plan before.
 */
export function removeOption(input, result) {
  return replanOf(input, result);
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

// ---------- Reset My Day (P6 Task 1): the rest of today planned again from now ----------

/**
 * The day `input.now` belongs to by a 04:00 rollover, as wakeDay, for an input with or without
 * windows (the old shape plans from the weekday hours). → { from, to, start }
 */
export function resetDay(input) {
  return wakeDay({ ...input, windows: input.windows ?? windowsFromHours(input.settings, input.now - 2 * DAY, input.now + 2 * DAY) });
}

/** [hard minutes short, deadlines missed] inside the horizon, as the planner weighs a plan: lower is better, in that order. */
export function deadlineScore(input, result) {
  const late = input.tasks.filter((t) => t.deadline_ts != null && t.deadline_ts <= horizonOf(input)).map((t) => ({
    t, short: left(t) - minutesBefore(result.blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, input.now)),
  })).filter((x) => x.short > 0);
  return [late.filter((x) => planHard(x.t)).reduce((sum, x) => sum + x.short, 0), late.length];
}

/**
 * One reset per input: the plan made at the start of the day (`before`, stored with one block of
 * the day before now and one after it pinned in one pair of two; in one of five every block of the
 * day pinned, so nothing is let go), then the day reset at `input.now` (`after`), beside the
 * ordinary replan at the same moment (`ordinary`). → { input, day, before, pins, started, after, ordinary }
 */
export function resetOf(input, planFn) {
  const day = resetDay(input);
  const before = planFn({ ...input, now: day.start, options: false }, 'w');
  const inDay = before.blocks.filter((b) => b.start_ts >= day.from && b.start_ts < day.to);
  const all = input.seed % 5 === 0;
  const pins = all ? inDay.map((b) => b.id)
    : input.seed % 2 ? [] : [inDay.find((b) => b.start_ts < input.now), inDay.findLast((b) => b.start_ts >= input.now)].filter(Boolean).map((b) => b.id);
  // What the server stores: blocks that have ended are no longer stored.
  const stored = { ...before, blocks: before.blocks.filter((b) => b.end_ts > input.now).map((b) => (pins.includes(b.id) ? { ...b, locked: 1 } : b)) };
  const started = replanOf(input, stored, { rebuildDay: { from: day.from, to: day.to, ahead: true }, options: false });
  return { input, day, before: stored, pins, started, after: planFn(started, 'a'), ordinary: planFn(replanOf(input, stored, { options: false }), 'o') };
}

const inSpan = (b, day) => b.start_ts >= day.from && b.start_ts < day.to;
/**
 * The dense seeds (1001–1999, more work than time) and the ladder's (2001–2999, obligations built to
 * collide): blocks move from one round of settling to the next, so two plans of the same moment may
 * differ days ahead (as in plan-properties-shape.test.js, UNGROUPED). They are judged by every reset
 * rule but these two.
 */
const collides = (input) => input.seed > 1000 && input.seed < 3000;

/**
 * The rules of a reset (docs/SCHEDULING.md §9), each over one reset (resetOf). With `rules` (the
 * rules of every plan), each of those holds on the reset as the planner read it: what of the day
 * is let go is not in its input (a reset plans no more of today than the target allows is the
 * target rule of SHAPE_RULES, read so).
 */
export const RESET_RULES = {
  'a reset moves no event and no pin'({ before, after, pins }) {
    for (const id of pins) {
      const pin = before.blocks.find((b) => b.id === id);
      if (!pin) continue; // ended: no longer stored
      assert.ok(after.blocks.some((b) => b.id === id && b.start_ts === pin.start_ts && b.end_ts === pin.end_ts && b.locked), `pin ${id} moved`);
    }
  },
  'every rule of a plan holds after a reset'({ started, before, after, ordinary, day, input }, rules) {
    // Nothing to let go, or nothing better found: the ordinary replan (the rule below), whose rules
    // the variations check.
    if (!before.blocks.some((b) => inSpan(b, day) && !b.locked) || JSON.stringify(placements(after)) === JSON.stringify(placements(ordinary))) return NOT_JUDGED;
    // As the planner read it: the day let go (a reset), or, where letting go would have cost a
    // deadline, the day started again with what was ahead kept (a day start), or that and the
    // block in progress kept from the grid after now. The rules hold for the one it took.
    // (`reads` is built below and holds every one.)
    const from = Math.ceil(input.now / GRID_MS) * GRID_MS;
    const carried = started.previous.map((b) => (!b.locked && b.start_ts <= input.now && b.end_ts > from ? { ...b, start_ts: from } : b));
    const reads = [
      (x) => x.locked || !inSpan(x, day),
      (x) => x.locked || !inSpan(x, day) || x.start_ts > input.now,
    ].flatMap((keep) => [started.previous, carried].map((previous) => ({ ...started, previous: previous.filter(keep), previousShape: (started.previousShape ?? []).filter((r) => !inSpan(r, day)), past: (started.past ?? []).filter((r) => !inSpan(r, day)) })));
    // Nothing to let go: an ordinary replan, which reads everything.
    reads.push(started);
    const broken = reads.map((read) => {
      try {
        for (const rule of Object.values(rules)) rule(read, after, { previous: read.previous });
        return null;
      } catch (e) {
        return e;
      }
    });
    if (broken.every(Boolean)) throw broken[0];
    const early = after.blocks.filter((b) => b.start_ts < input.now && !b.locked);
    assert.deepEqual(early, [], 'a block before now that is not pinned');
  },
  "what leaves today is planned later or reported, never dropped"({ input, before, after, day }) {
    for (const t of input.tasks) {
      const todayBefore = before.blocks.some((b) => b.task_id === t.id && inSpan(b, day));
      const todayAfter = after.blocks.some((b) => b.task_id === t.id && inSpan(b, day));
      if (!todayBefore || todayAfter || left(t) === 0) continue;
      const later = after.blocks.some((b) => b.task_id === t.id && b.start_ts >= day.to);
      const reported = after.health[t.id].unscheduledMinutes > 0 || after.issues.some((i) => i.task_id === t.id);
      assert.ok(later || reported,`${t.id} left today and is neither planned nor reported`);
    }
  },
  'a reset never plans less of a hard obligation than an ordinary replan at the same moment'({ input, before, after, ordinary }) {
    // From the grid after now (a plan made from now starts there): the block the ordinary replan
    // thinks in progress counts the time before now as worked; the reset says it was not. The reset
    // lets that block go (Decision 5) and may find no better use for what was left of it: by at most
    // those minutes, it may plan less.
    const from = Math.ceil(input.now / GRID_MS) * GRID_MS;
    const fromNow = (r) => ({ ...r, blocks: r.blocks.map((b) => ({ ...b, start_ts: Math.min(b.end_ts, Math.max(b.start_ts, from)) })) });
    const tasks = input.tasks.map((t) => ({ ...t, done_at: null }));
    const [mine] = deadlineScore({ ...input, tasks }, fromNow(after));
    const [theirs] = deadlineScore({ ...input, tasks }, fromNow(ordinary));
    // (What was left, shorter than the task's minimum block, frees no time another block can use: up to that.)
    const minimum = (b) => input.tasks.find((t) => t.id === b.task_id)?.min_chunk_minutes ?? 0;
    const running = before.blocks.filter((b) => !b.locked && b.start_ts <= input.now && b.end_ts > from).reduce((sum, b) => sum + Math.max((b.end_ts - from) / MIN, minimum(b)), 0);
    assert.ok(mine <= theirs + running, `${mine} hard minutes short after the reset, ${theirs} after an ordinary replan (${running} minutes were in progress)`);
  },
  'a reset twice is a reset once'({ input, started, after }, _rules, planFn) {
    if (collides(input)) return NOT_JUDGED;
    const again = planFn(replanOf(started, after, { rebuildDay: started.rebuildDay, options: false }), 'a');
    // The ladder remembers what it relaxed (previousRelaxed): a second reset may take a rung back or
    // give it, as the next replan after any plan may.
    const laddered = (r) => r.relaxed?.length || r.shape?.some((x) => x.relaxed);
    if (laddered(again) || laddered(after)) return NOT_JUDGED;
    // `seq` aside: a block's number follows the ids the stored plan gave its task, not its place.
    const placed = (r) => fingerprint({ ...r, blocks: r.blocks.map((b) => ({ ...b, seq: 0 })) });
    if (placed(again) === placed(after)) return;
    // Where settling is greedy, the second may place differently: then never worse for a deadline.
    const [a, b] = [deadlineScore(started, after), deadlineScore(started, again)];
    assert.ok(b[0] < a[0] || (b[0] === a[0] && b[1] <= a[1]), `reset again at once plans differently and worse: ${b} after ${a}`);
  },
  'a reset with nothing to let go is the ordinary replan'({ before, day, after, ordinary }) {
    if (before.blocks.some((b) => inSpan(b, day) && !b.locked)) return NOT_JUDGED;
    assert.equal(fingerprint(after), fingerprint(ordinary), 'a reset with nothing to let go differs from an ordinary replan');
  },
  'later days are held: a block of a later day moves only if the ordinary replan moves it or a deadline needs its time'({ input, before, after, ordinary, day }) {
    // By task and time: a task with fewer blocks today numbers its later blocks from its first id.
    const where = (r, b) => r.blocks.some((x) => x.task_id === b.task_id && x.start_ts === b.start_ts && x.end_ts === b.end_ts);
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const due = (id) => byId.get(id)?.deadline_ts ?? Infinity;
    // A deadline needs its time: the reset gives (part of) it to work due no later than the block's
    // own, or to any dated work when the block lies past its own date (it meets nothing there).
    const needed = (b) => after.blocks.some((x) => x.start_ts < b.end_ts && b.start_ts < x.end_ts && x.task_id !== b.task_id && due(x.task_id) !== Infinity
      && (due(x.task_id) <= due(b.task_id) || due(b.task_id) <= b.start_ts));
    // A block in progress let go gives its task more to plan than an ordinary replan (that one counts
    // the time before now as worked): that work may take later days' time, and what it pushes along.
    if (collides(input) || before.blocks.some((b) => !b.locked && b.start_ts < input.now && b.end_ts > input.now)) return NOT_JUDGED;
    // So may a rung of the ladder the ordinary replan keeps and the reset does not (breaks grow back).
    if (JSON.stringify(after.relaxed) !== JSON.stringify(ordinary.relaxed) || after.shape?.some((x) => x.relaxed)) return NOT_JUDGED;
    const moved = before.blocks.filter((b) => b.start_ts >= day.to && !where(after, b) && where(ordinary, b) && !needed(b));
    assert.deepEqual(moved.map((b) => b.id), [], 'blocks of later days moved that the ordinary replan keeps, and no deadline took their time');
  },
};

/**
 * RESET_RULES over one reset per input, judged through the ledger `L` as each input is added (each
 * reset let go before the next). A rule is judged under the test name `reset: <rule>`; the counts are
 * the tallies `reset resets`, `reset moved`, `reset later` and `reset pin kept`. → { add(input, label) }
 */
export function resetJudge(planFn, rules, L) {
  return {
    add(input, label) {
      const r = resetOf(input, planFn);
      L.tally('reset resets');
      const todayBefore = r.before.blocks.filter((b) => inSpan(b, r.day) && !b.locked && b.end_ts > input.now);
      if (todayBefore.some((b) => !r.after.blocks.some((x) => x.id === b.id && x.start_ts === b.start_ts))) L.tally('reset moved');
      if (todayBefore.some((b) => !r.after.blocks.some((x) => x.task_id === b.task_id && inSpan(x, r.day)) && r.after.blocks.some((x) => x.task_id === b.task_id && x.start_ts >= r.day.to))) L.tally('reset later');
      if (r.pins.some((id) => r.after.blocks.some((b) => b.id === id && inSpan(b, r.day) && b.end_ts > input.now))) L.tally('reset pin kept');
      for (const [name, rule] of Object.entries(RESET_RULES)) {
        L.check(`reset: ${name}`, `${label} (${input.nowKind ?? 'old shape'})`, () => rule(r, rules, planFn));
      }
    },
  };
}

// ---------- answers read from a plan (P5): obligations, freedom, the next action ----------

/**
 * Shapes the answers must meet, from a tenth random stream (the scenario itself never changes; the
 * answer suites plan these inputs apart): two hard tasks whose later one needs time before the
 * earlier one's deadline (1 in 2); a soft date between them (1 in 3); a hard personal task, which
 * shares discretionary windows with work (1 in 3); a dated task with a block in progress and work
 * reported during it (1 in 3); a dated task with a way there and back (1 in 3); deadlines during the
 * night, during an event, one minute after now and twenty seconds before an hour is done (1 in 3 each).
 */
export function withAnswerShapes(seed, input) {
  const r = seeded(seed * 2147483647 + 13);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const base = ceilGrid(input.now);
  const tasks = [...input.tasks];
  const add = (id, fields) => tasks.push({ id, title: id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: 7, ...fields });
  let previous = input.previous;
  const early = base + pick([1, 2, 3]) * DAY + pick([0, 4, 8]) * 60 * MIN;
  if (r() < 1 / 2) {
    add('due-early', { duration_minutes: pick([60, 120, 180]), deadline_ts: early, deadline_kind: 'hard' });
    add('due-later', { duration_minutes: pick([480, 600, 720]), deadline_ts: early + pick([12, 24]) * 60 * MIN, deadline_kind: 'hard' });
    if (r() < 1 / 3) add('soft-mid', { duration_minutes: pick([60, 120]), deadline_ts: early + 6 * 60 * MIN, deadline_kind: 'soft' });
  }
  if (r() < 1 / 3) add('home-hard', { category: 'personal', duration_minutes: pick([60, 120, 240]), deadline_ts: base + pick([1, 2, 4]) * DAY, deadline_kind: 'hard' });
  if (r() < 1 / 3) {
    const start = Math.floor(input.now / GRID_MS) * GRID_MS - 30 * MIN;
    add('running', { status: 'in_progress', duration_minutes: 180, done_minutes: 15, done_at: input.now - 10 * MIN, deadline_ts: base + 2 * DAY, deadline_kind: pick(['hard', 'soft']) });
    previous = [...(previous ?? []), { id: 'running-1', task_id: 'running', start_ts: start, end_ts: start + 120 * MIN, seq: 0, locked: 0 }];
  }
  if (r() < 1 / 3) add('away', { duration_minutes: 90, travel_before_minutes: 30, travel_after_minutes: 15, deadline_ts: base + pick([1, 3]) * DAY, deadline_kind: pick(['hard', 'soft']) });
  const night = (input.busy ?? []).find((x) => x.type === 'sleep' && x.start_ts > input.now);
  if (night && r() < 1 / 3) add('due-at-night', { duration_minutes: 120, deadline_ts: night.start_ts + 60 * MIN, deadline_kind: 'hard' });
  const event = input.events.find((e) => e.start_ts > input.now);
  if (event && r() < 1 / 3) add('due-in-event', { duration_minutes: 60, deadline_ts: event.start_ts + 10 * MIN, deadline_kind: 'hard' });
  if (r() < 1 / 3) add('due-now', { duration_minutes: 30, deadline_ts: input.now + MIN, deadline_kind: 'hard' });
  // A date said as "in an hour", seconds and all: an hour from the next grid point misses it by 20 seconds.
  if (r() < 1 / 3) add('due-in-seconds', { duration_minutes: 60, deadline_ts: base + 60 * MIN - 20 * 1000, deadline_kind: 'hard' });
  return { ...input, tasks, ...(previous ? { previous } : {}) };
}

const areaOfTask = (t) => (t.category === 'personal' ? 'personal' : 'work');
/**
 * A task's workable time in [from, to), worked out here apart from obligations.js: its area list
 * less events, busy time and the pinned blocks of other tasks with their way there and back, less
 * `taken`; each stretch from the next grid point, but one from now while a block of it is in
 * progress. → [[s, e]]
 */
export function workableOf(input, result, task, from, to, taken = []) {
  // A block of the task in progress goes on from now: that stretch is not moved to the grid.
  const running = result.blocks.some((b) => b.task_id === task.id && b.start_ts <= input.now && b.end_ts > input.now) ? input.now : null;
  const byId = new Map(input.tasks.map((t) => [t.id, t]));
  const pins = result.blocks.filter((b) => b.locked && b.task_id !== task.id)
    .flatMap((b) => [b, ...paddingOf(byId.get(b.task_id) ?? {}, b)]);
  const blocked = merge([...input.events, ...(input.busy ?? []), ...pins].map((x) => [x.start_ts, x.end_ts]).concat(taken));
  return areaLists(input)[areaOfTask(task)]
    .flatMap(([a, b]) => (Math.min(b, to) > Math.max(a, from) ? subtract(Math.max(a, from), Math.min(b, to), blocked) : []))
    .map(([s, e]) => [s === running ? s : ceilGrid(s), e]).filter(([s, e]) => s < e);
}
/** Minutes of `list` ([[s, e]]) inside [from, to). */
const minutesIn = (list, from, to) => list.reduce((sum, [s, e]) => sum + Math.max(0, Math.min(e, to) - Math.max(s, from)), 0) / MIN;
const inside = (list, t) => list.some(([s, e]) => s <= t && t < e);
/** Deep-freeze a copy: a rule that hands it on proves it is only read. */
export function frozen(value) {
  const copy = structuredClone(value);
  const freeze = (x) => {
    if (x && typeof x === 'object') {
      Object.freeze(x);
      for (const v of Object.values(x)) freeze(v);
    }
    return x;
  };
  return freeze(copy);
}


/** Work left at now, in minutes, worked out here: the estimate less what is done, less a running block since work was reported. */
function leftNow(input, result, task) {
  const from = countsFrom(task, input.now);
  const running = result.blocks.filter((b) => b.task_id === task.id && b.start_ts <= input.now && input.now < b.end_ts)
    .reduce((sum, b) => sum + (input.now - Math.max(b.start_ts, from)), 0) / MIN;
  return left(task) - running;
}
/** Whether `task` can be worked on at `t`: its area list, not an event, busy time or another task's pin, its earliest start passed and its date not (with `overdue`, a passed date does not stop it), a personal one never in fixed work hours. */
function canWorkAt(input, result, task, t, overdue = false) {
  if ((task.earliest_start_ts ?? -Infinity) > t || (!overdue && (task.deadline_ts ?? Infinity) <= t)) return false;
  const byId = new Map(input.tasks.map((x) => [x.id, x]));
  const inside = (x) => x.start_ts <= t && t < x.end_ts;
  const pins = result.blocks.filter((b) => b.locked && b.task_id !== task.id).flatMap((b) => [b, ...paddingOf(byId.get(b.task_id) ?? {}, b)]);
  if ([...input.events, ...(input.busy ?? []), ...pins].some(inside)) return false;
  if (task.category === 'personal' && windowsByKind(input).work.some(([s, e]) => s <= t && t < e)) return false;
  return areaLists(input)[areaOfTask(task)].some(([s, e]) => s <= t && t < e);
}
/**
 * The next moment after now that is not the owner's to move, worked out here: an event's leaving time
 * (its start when already on the way), a pin's start less its way there, the recommended start of
 * another obligation the plan meets (with `hardOnly`, of a hard one), a fixed work window's start, a
 * bedtime. null when none.
 */
function nextBoundary(input, result, obligations, except = null, hardOnly = false) {
  const t = input.now;
  const byId = new Map(input.tasks.map((x) => [x.id, x]));
  const way = (e) => Math.max(0, ...(input.busy ?? []).filter((x) => x.type === 'travel' && x.event_id === e.id && x.end_ts === e.start_ts).map((x) => x.end_ts - x.start_ts));
  const leave = (start, before) => (start - before > t ? start - before : start);
  const all = [
    ...input.events.filter((e) => e.start_ts > t).map((e) => leave(e.start_ts, way(e))),
    ...result.blocks.filter((b) => b.locked && b.start_ts > t).map((b) => leave(b.start_ts, (byId.get(b.task_id)?.travel_before_minutes ?? 0) * MIN)),
    ...obligations.filter((o) => o.id !== except && o.state === 'protected' && o.recommended_start > t && (!hardOnly || o.deadline_kind === 'hard')).map((o) => o.recommended_start),
    ...windowsByKind(input).work.filter(([s]) => s > t).map(([s]) => s),
    ...(input.busy ?? []).filter((x) => x.type === 'sleep' && x.start_ts > t).map((x) => x.start_ts),
  ];
  return all.length ? Math.min(...all) : null;
}
/** Whether `task` can be done now: workable now, work left, and its minimum block ends before the next boundary, the end of its stretch and its date. */
function doableNow(input, result, obligations, task) {
  if (!canWorkAt(input, result, task, input.now)) return false;
  const remaining = leftNow(input, result, task);
  if (remaining <= 0) return false;
  const t = input.now;
  const blocked = merge([...input.events, ...(input.busy ?? []), ...(result.shape ?? []).filter((r) => r.kind === 'travel')].map((x) => [x.start_ts, x.end_ts]));
  const own = areaLists(input)[areaOfTask(task)].find(([s, e]) => s <= t && t < e);
  const stretchEnd = Math.min(own[1], ...blocked.filter(([s]) => s > t).map(([s]) => s));
  const ends = [stretchEnd, nextBoundary(input, result, obligations, task.id), task.deadline_ts].filter((x) => x != null && x > t);
  return t + Math.min(task.min_chunk_minutes ?? 0, remaining) * MIN <= Math.min(...ends);
}
/**
 * Whether the reason `r` that blockReasons gives for `block` of `result` is true, checked from the
 * input and the plan by other means. → null, or what is false
 */
function falseReason(input, result, block, r) {
  const byId = new Map(input.tasks.map((t) => [t.id, t]));
  const task = byId.get(block.task_id);
  const hard = (t) => t?.deadline_kind === 'hard' && t.deadline_ts != null;
  const area = (t) => (t.category === 'personal' ? 'personal' : 'work');
  switch (r.term) {
    case 'pinned': return block.locked ? null : 'not pinned';
    case 'in_progress': return block.start_ts <= input.now && input.now < block.end_ts ? null : 'not running';
    case 'deadline_first': return hard(task) ? null : 'no hard date';
    case 'relaxed': return (result.relaxed ?? []).some((x) => x.rule === r.rule && x.task_ids.includes(task.id)) ? null : 'nothing relaxed for it';
    case 'earliest_start': return task.earliest_start_ts != null && block.start_ts === Math.ceil(task.earliest_start_ts / GRID_MS) * GRID_MS ? null : 'not at its earliest start';
    case 'tentative': return !block.locked && block.start_ts > input.now + FREEZE_MINUTES * MIN && !hard(task) ? null : 'not tentative';
    case 'placed': return null;
    case 'order': {
      const other = byId.get(r.task_id);
      if (!other || hard(other) || hard(task)) return 'against a hard date';
      if (area(other) !== area(task)) return `against ${other.id} of the other area`;
      if (taskOrder(task, other) >= 0) return `${other.id} comes first in the planner's order`;
      if ((other.earliest_start_ts ?? -Infinity) > block.start_ts) return `${other.id} could not start then`;
      if (!result.blocks.some((b) => b.task_id === other.id && b.start_ts >= block.end_ts)) return `${other.id} has no block after it`;
      const hours = merge((input.windows ?? windowsFromHours(input.settings, input.now - 2 * DAY, horizonOf(input) + DAY)).filter((w) => w.discretionary || w.area === area(other)).map((w) => [w.start_ts, w.end_ts]));
      return hours.some(([a, e]) => a <= block.start_ts && block.end_ts <= e) ? null : `${other.id} has no hours then`;
    }
    case 'first_free': {
      const from = Math.max(input.now, task.earliest_start_ts ?? -Infinity);
      if (block.start_ts <= from) return null;
      const need = Math.min(block.end_ts - block.start_ts, task.min_chunk_minutes * MIN);
      const own = merge((input.windows ?? windowsFromHours(input.settings, input.now - 2 * DAY, horizonOf(input) + DAY)).filter((w) => w.discretionary || w.area === area(task)).map((w) => [w.start_ts, w.end_ts]));
      const taken = merge([...input.events, ...(input.busy ?? []), ...(result.shape ?? []),
        ...result.blocks.filter((b) => b.id !== block.id).flatMap((b) => [b, ...paddingOf(byId.get(b.task_id), b)])].map((x) => [x.start_ts, x.end_ts]));
      // Every start on the grid from `from` whose stretch ends by the block.
      for (let s = Math.ceil(from / GRID_MS) * GRID_MS; s + need <= block.start_ts; s += GRID_MS) {
        const inOwn = own.some(([a, e]) => a <= s && s + need <= e);
        const free = !taken.some(([a, e]) => a < s + need && s < e);
        if (inOwn && free) return `free from ${fmt(s)} for ${need / MIN} minutes before it`;
      }
      return null;
    }
    default: return `unknown term ${r.term}`;
  }
}

/**
 * The rules every answer keeps, with what they read: (input, result, answers) where `answers` is
 * what answersOf gives (test/walks/plan-properties*.test.js). Each names the seed when broken.
 */
export const ANSWER_RULES = {
  'every block of the plan has a reason why it is there, and every reason given is true'(input, result) {
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    for (const block of result.blocks.filter((b) => byId.has(b.task_id) && b.end_ts > input.now)) {
      const reasons = blockReasons(input, result, block);
      if (!reasons.some((r) => r.term !== 'tentative')) fail(input, 'answers', `${block.task_id} at ${fmt(block.start_ts)}: no reason`);
      for (const r of reasons) {
        const wrong = falseReason(input, result, block, r);
        if (wrong) fail(input, 'answers', `${block.task_id} at ${fmt(block.start_ts)}: ${r.term} is false: ${wrong}`);
      }
    }
  },
  'the recommended start is never after the latest start, and neither is in the past or in time the task cannot be worked on'(input, result, { obligations }) {
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    for (const o of obligations) {
      if (o.latest_start === null) continue;
      const task = byId.get(o.id);
      const from = Math.max(input.now, task.earliest_start_ts ?? -Infinity);
      const free = workableOf(input, result, task, from, o.deadline_ts);
      if (o.recommended_start > o.latest_start) fail(input, 'answers', `${o.id}: recommended ${fmt(o.recommended_start)} after latest ${fmt(o.latest_start)}`);
      for (const [name, t] of [['latest', o.latest_start], ['recommended', o.recommended_start]]) {
        if (t < from) fail(input, 'answers', `${o.id}: ${name} start ${fmt(t)} is before ${fmt(from)}`);
        if (!inside(free, t)) fail(input, 'answers', `${o.id}: ${name} start ${fmt(t)} is not time it can be worked on`);
      }
    }
  },
  'the time from the latest start to the deadline holds what is left'(input, result, { obligations, walks }) {
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    // The order of the walk, worked out here: hard before soft; the one that may start latest, then
    // the one due latest; a tie by the planner's order reversed.
    const fromOf = (t) => Math.max(input.now, t.earliest_start_ts ?? -Infinity);
    const isHardTask = (t) => t.deadline_kind === 'hard';
    const canonical = (a, b) => isHardTask(b) - isHardTask(a) || fromOf(b) - fromOf(a) || hardOrder(b, a);
    // One left short by that order may be walked first in its group (walks.promoted), in that order.
    const rank = (t) => (walks.promoted.includes(t.id) ? walks.promoted.indexOf(t.id) : Infinity);
    const expected = walks.order.map((t) => t).sort((a, b) => isHardTask(b) - isHardTask(a) || rank(a) - rank(b) || canonical(a, b)).map((t) => t.id);
    assert.deepEqual(walks.order.map((t) => t.id), expected, `seed ${input.seed}: the walk's order`);
    for (const o of obligations) {
      if (o.latest_start === null || o.follows_plan) continue;
      const task = byId.get(o.id);
      // What the obligations walked before it were given.
      const before = walks.order.slice(0, walks.order.findIndex((x) => x.id === o.id));
      const taken = merge(before.flatMap((x) => walks.exact.get(x.id).taken));
      const from = Math.max(input.now, task.earliest_start_ts ?? -Infinity);
      const free = workableOf(input, result, task, from, o.deadline_ts, taken);
      const left = walks.left.get(o.id) / MIN;
      const holds = minutesIn(free, o.latest_start, o.deadline_ts);
      if (holds < left) fail(input, 'answers', `${o.id}: from ${fmt(o.latest_start)} only ${holds} of ${left} minutes`);
      // The latest start is the walk's, or earlier where the planner itself could not make the date
      // from it; the walk is as late as the minutes allow (where pieces of any size can be used).
      const walked = walks.exact.get(o.id).start;
      if (o.latest_start > walked) fail(input, 'answers', `${o.id}: latest ${fmt(o.latest_start)} after the walk's ${fmt(walked)}`);
      // Exact where every piece is whole quarter hours: a piece cut to leave no remainder below the
      // minimum block makes the walk start earlier than the minutes alone would (early is safe; the
      // oracle judges whether it is true).
      const whole = walks.exact.get(o.id).pieces.every(([s, e]) => (e - s) % GRID_MS === 0);
      const plain = !input.shape && !task.travel_before_minutes && !task.travel_after_minutes && task.min_chunk_minutes <= 15 && whole;
      // A stretch shorter than the minimum block holds nothing the planner could use.
      const usable = free.filter(([a, b]) => b - Math.max(a, walked + GRID_MS) >= Math.min(task.min_chunk_minutes, left) * MIN);
      if (plain && minutesIn(usable, walked + GRID_MS, o.deadline_ts) >= left) fail(input, 'answers', `${o.id}: ${fmt(walked)} is not the latest start; a quarter hour later still holds ${left} minutes`);
    }
  },
  'when the plan meets every hard deadline, no hard obligation\'s latest start has passed'(input, result, { obligations }) {
    if ((result.issues ?? []).some((i) => i.kind === 'hard_deadline_miss' || i.kind === 'window_too_small')) return NOT_JUDGED;
    // Met: its blocks from now to the deadline hold what is left (a plan stored a while ago included).
    const hard = obligations.filter((o) => o.deadline_kind === 'hard' && o.state !== 'later');
    const met = (o) => minutesBefore(result.blocks.filter((b) => b.task_id === o.id), o.deadline_ts, input.now) >= o.remaining_minutes;
    if (!hard.every(met)) return NOT_JUDGED;
    const behind = hard.filter((o) => o.state === 'behind');
    if (behind.length) fail(input, 'answers', `the plan meets every hard deadline, but ${behind.map((o) => `${o.id} (${o.short_minutes} min short)`).join(', ')} is behind`);
  },
  'behind or at risk is never said of what the plan meets, and never withheld from what it misses'(input, result, { obligations }) {
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const issueFor = new Set((result.issues ?? []).filter((i) => i.kind === 'hard_deadline_miss' || i.kind === 'window_too_small').map((i) => i.task_id));
    for (const o of obligations.filter((x) => x.state !== 'later' && x.remaining_minutes > 0)) {
      const own = result.blocks.filter((b) => b.task_id === o.id);
      const ends = own.length ? Math.max(...own.map((b) => b.end_ts)) : -Infinity;
      const misses = issueFor.has(o.id) || ends > o.deadline_ts;
      const meets = !misses && minutesBefore(own, o.deadline_ts, input.now) >= leftNow(input, result, byId.get(o.id));
      const short = o.state === 'at_risk' || o.state === 'behind';
      if (meets && short) fail(input, 'answers', `${o.id} is ${o.state}, but the plan meets it`);
      if (misses && !short) fail(input, 'answers', `${o.id} is ${o.state}, but the plan misses it`);
      if (o.follows_plan && (!meets || o.latest_start !== Math.max(input.now, Math.min(...own.filter((b) => b.end_ts > input.now).map((b) => b.start_ts))))) fail(input, 'answers', `${o.id} follows the plan wrongly`);
    }
  },
  'protected only when the plan places every minute left before the date, with no issue for the task'(input, result, { obligations }) {
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    for (const o of obligations.filter((x) => x.state === 'protected' && x.remaining_minutes > 0 && result.health?.[x.id])) {
      const issue = (result.issues ?? []).find((i) => i.task_id === o.id);
      if (issue) fail(input, 'answers', `${o.id} is protected with a ${issue.kind} issue`);
      // Placed as the planner counts it: its blocks before the date since work was last reported.
      const task = byId.get(o.id);
      const placed = minutesBefore(result.blocks.filter((b) => b.task_id === o.id), o.deadline_ts, countsFrom(task, input.now));
      if (placed < left(task)) fail(input, 'answers', `${o.id} is protected with ${placed} of ${left(task)} minutes placed before its date`);
    }
  },
  'a soft date\'s shortfall is what the plan leaves unplaced before it, when it leaves any'(input, result, { obligations }) {
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    for (const o of obligations.filter((x) => x.deadline_kind === 'soft' && (x.state === 'at_risk' || x.state === 'behind') && result.health?.[x.id])) {
      const task = byId.get(o.id);
      const unplaced = left(task) - minutesBefore(result.blocks.filter((b) => b.task_id === o.id), o.deadline_ts, countsFrom(task, input.now));
      if (unplaced > 0 && o.short_minutes !== Math.ceil(unplaced)) fail(input, 'answers', `${o.id} (soft) is said ${o.short_minutes} minutes short; the plan leaves ${unplaced} unplaced before its date`);
    }
  },
  'a returned shortfall is never zero'(input, result, { obligations, freedom }) {
    for (const [id, minutes] of [...obligations.filter((o) => o.state === 'at_risk' || o.state === 'behind').map((o) => [o.id, o.short_minutes]), ...freedom.caution.map((c) => [c.task_id, c.short_minutes])]) {
      if (!(minutes >= 1)) fail(input, 'answers', `${id} is said to be ${minutes} minutes short`);
    }
  },
  'a spoken or returned shortfall for a task equals its plan issue\'s shortfall when there is one'(input, result, { obligations, freedom, next }) {
    const issueShort = new Map((result.issues ?? []).filter((i) => i.kind === 'hard_deadline_miss' || i.kind === 'window_too_small').map((i) => [i.task_id, i.shortfall_minutes]));
    const returned = [
      ...obligations.filter((o) => o.state === 'at_risk' || o.state === 'behind').map((o) => [o.id, o.short_minutes, 'obligation']),
      ...freedom.caution.map((c) => [c.task_id, c.short_minutes, 'caution']),
      ...[next, ...(next.alternatives ?? [])].flatMap((a) => a.reason.filter((r) => r.term === 'at_risk').map((r) => [a.task_id, r.short_minutes, 'reason'])),
    ];
    for (const [id, minutes, where] of returned) {
      // A plan short by less than a minute says 0; the answer says it as the minute it is.
      if (issueShort.has(id) && minutes !== Math.max(1, issueShort.get(id))) fail(input, 'answers', `${id}: the ${where} says ${minutes} minutes short, the plan's issue ${issueShort.get(id)}`);
    }
    // What is said is built from what is returned: every "N minutes short" spoken is one of them.
    const today = { next_action: next, freedom, current: null, next_transition: null, status: 'confirmed', unknowns: [] };
    const deps = { now: input.now, today: () => today, obligations: () => ({ obligations, status: 'confirmed', unknowns: [] }) };
    const allowed = new Set(returned.map(([, minutes]) => minutes));
    for (const intent of ['next_action', 'freedom', 'obligations']) {
      const { spoken } = runIntent(null, intent, deps);
      for (const [, a, b] of spoken.matchAll(/(\d+) minutes (?:short|behind)|later than you meant, by (\d+) minutes/g)) {
        const n = a ?? b;
        if (!allowed.has(Number(n))) fail(input, 'answers', `"${spoken}" says ${n} minutes short, which no answer returns`);
      }
    }
  },
  'a soft date is never said to be short or behind, a hard one never later than meant'(input, result, { obligations, next, freedom }) {
    const today = { next_action: next, freedom, current: null, next_transition: null, status: 'confirmed', unknowns: [] };
    const deps = { now: input.now, today: () => today, obligations: () => ({ obligations, status: 'confirmed', unknowns: [] }) };
    const kindOf = new Map(obligations.map((o) => [o.title, o.deadline_kind]));
    for (const intent of ['next_action', 'obligations']) {
      const { spoken } = runIntent(null, intent, deps);
      for (const sentence of spoken.split(/(?<=\.) (?=‘|[A-Z])/)) {
        const title = intent === 'obligations' ? sentence.match(/^‘([^’]*)’/)?.[1] : next.title;
        const kind = kindOf.get(title);
        if (kind === 'soft' && /minutes (?:short|behind)/.test(sentence)) fail(input, 'answers', `a soft date said short: "${sentence}"`);
        if (kind === 'hard' && /later than you meant/.test(sentence)) fail(input, 'answers', `a hard date said gently: "${sentence}"`);
      }
    }
  },
  'asked what is overdue, the answer names the first open tasks whose date has passed, and only them'(input, result, { obligations }) {
    const deps = { now: input.now, obligations: () => ({ obligations, status: 'confirmed', unknowns: [] }) };
    const { spoken, results: [{ items }] } = runIntent(null, 'obligations', { ...deps, text: 'what is overdue' });
    const passed = obligations.filter((o) => o.deadline_ts <= input.now).slice(0, 3).map((o) => o.id);
    if (JSON.stringify(items.map((i) => i.id)) !== JSON.stringify(passed)) fail(input, 'answers', `asked what is overdue, named ${items.map((i) => i.id)} for ${passed}`);
    if (/overdue/i.test(spoken) || (passed.length && / is due /.test(spoken))) fail(input, 'answers', `asked what is overdue: "${spoken}"`);
  },
  'a soft date never changes a hard obligation\'s latest start'(input, result, { obligations, read }) {
    const hardOnly = read({ ...input, tasks: input.tasks.filter((t) => t.deadline_ts == null || t.deadline_kind === 'hard') }, result).obligations;
    // The latest start (walked hard dates first, checked alone); the recommended start reads the rest of the plan, soft dates and all.
    const starts = (list) => list.filter((o) => o.deadline_kind === 'hard').map((o) => [o.id, o.latest_start]).sort();
    assert.deepEqual(starts(hardOnly), starts(obligations), `seed ${input.seed}: a soft date changed a hard obligation's starts`);
  },
  'asked twice, the answer is the same, and the input is untouched'(input, result, answers) {
    const again = answers.read(frozen(input), frozen(result));
    const { walks: _w, read: _r, ...first } = answers;
    const { walks: _w2, read: _r2, ...second } = again;
    assert.deepEqual(second, first, `seed ${input.seed}: asked twice, answered differently`);
  },
  'free time never includes fixed work hours, events, travel or the night'(input, result, { freedom }) {
    // Counted here, minute by minute over today: own windows, less fixed work hours and everything else.
    const { work, personal, discretionary } = windowsByKind(input);
    const end = dayEndOf(input);
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const owed = (t) => t.deadline_ts != null || t.commitment === 'external' || t.priority === 'asap';
    const has = (list, t) => list.some((x) => (Array.isArray(x) ? x[0] <= t && t < x[1] : x.start_ts <= t && t < x.end_ts));
    let open = 0;
    let flexible = 0;
    for (let t = Math.ceil(input.now / MIN) * MIN; t < end; t += MIN) {
      if (!(has(personal, t) || has(discretionary, t)) || has(work, t)) continue;
      const block = result.blocks.find((b) => b.start_ts <= t && t < b.end_ts);
      if (block && !block.locked && byId.has(block.task_id) && !owed(byId.get(block.task_id))) flexible += 1;
      if (!block && !has(input.events, t) && !has(input.busy ?? [], t) && !has(result.shape ?? [], t)) open += 1;
    }
    // The answer counts from now itself; the count here from the next whole minute.
    const near = (a, b) => a >= b && a <= b + 1;
    if (!near(freedom.open_minutes_today, open)) fail(input, 'answers', `open minutes ${freedom.open_minutes_today}, counted ${open}`);
    if (!near(freedom.flexible_minutes_today, flexible)) fail(input, 'answers', `flexible minutes ${freedom.flexible_minutes_today}, counted ${flexible}`);
  },
  'free is never said inside an event, on the way to one, at night or in fixed work hours'(input, result, { freedom }) {
    if (!freedom.free) return NOT_JUDGED;
    const t = input.now;
    const inside = (x) => x.start_ts <= t && t < x.end_ts;
    const what = input.events.find(inside) ?? (input.busy ?? []).find(inside) ?? (result.shape ?? []).find((r) => r.kind === 'travel' && inside(r));
    if (what) fail(input, 'answers', `free at ${fmt(t)}, inside ${what.type ?? what.kind ?? what.title}`);
    if (windowsByKind(input).work.some(([s, e]) => s <= t && t < e)) fail(input, 'answers', `free at ${fmt(t)}, in fixed work hours`);
  },
  'free is never said while a block of the plan with work left is running'(input, result, { freedom }) {
    if (!freedom.free) return NOT_JUDGED;
    const block = result.blocks.find((b) => b.start_ts <= input.now && input.now < b.end_ts);
    const task = block && input.tasks.find((t) => t.id === block.task_id);
    if (task && leftNow(input, result, task) > 0) fail(input, 'answers', `free at ${fmt(input.now)} inside the block of ${task.id}`);
  },
  'free until is never after the next event\'s leaving time, the next pin, the next recommended start, the next planned block of a dated task or the next fixed work window'(input, result, { freedom, obligations }) {
    if (!freedom.free) return NOT_JUDGED;
    const t = input.now;
    const byId = new Map(input.tasks.map((x) => [x.id, x]));
    const way = (e) => Math.max(0, ...(input.busy ?? []).filter((x) => x.type === 'travel' && x.event_id === e.id && x.end_ts === e.start_ts).map((x) => x.end_ts - x.start_ts));
    const leave = (start, before) => (start - before > t ? start - before : start);
    const limits = [
      ...input.events.filter((e) => e.start_ts > t).map((e) => leave(e.start_ts, way(e))),
      ...result.blocks.filter((b) => b.locked && b.start_ts > t).map((b) => leave(b.start_ts, (byId.get(b.task_id)?.travel_before_minutes ?? 0) * MIN)),
      ...obligations.filter((o) => o.state === 'protected' && o.recommended_start > t).map((o) => o.recommended_start),
      ...windowsByKind(input).work.filter(([s]) => s > t).map(([s]) => s),
      ...result.blocks.filter((b) => b.start_ts > t && byId.get(b.task_id)?.deadline_ts != null).map((b) => b.start_ts),
    ];
    if (!limits.length) return NOT_JUDGED;
    const first = Math.min(...limits);
    if (freedom.until === null || freedom.until > first) fail(input, 'answers', `free until ${freedom.until && fmt(freedom.until)}, but ${fmt(first)} comes first`);
  },
  'with a hard deadline short, free time the task could use is not called free'(input, result, { freedom, obligations }) {
    if (!freedom.free) return NOT_JUDGED;
    const t = input.now;
    const byId = new Map(input.tasks.map((x) => [x.id, x]));
    for (const o of obligations.filter((x) => x.deadline_kind === 'hard' && (x.state === 'at_risk' || x.state === 'behind'))) {
      const task = byId.get(o.id);
      if ((task.earliest_start_ts ?? -Infinity) > t || task.deadline_ts <= t) continue;
      const pins = result.blocks.filter((b) => b.locked && b.task_id !== task.id).flatMap((b) => [b, ...paddingOf(byId.get(b.task_id) ?? {}, b)]);
      const inside = (x) => x.start_ts <= t && t < x.end_ts;
      if ([...input.events, ...(input.busy ?? []), ...pins].some(inside)) continue;
      if (areaLists(input)[areaOfTask(task)].some(([s, e]) => s <= t && t < e)) fail(input, 'answers', `free at ${fmt(t)} while ${o.id} is ${o.state} and could use it`);
    }
  },
  'the next action can be done now'(input, result, { next }) {
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    for (const a of [next, ...next.alternatives].filter((x) => x.kind === 'task')) {
      const task = byId.get(a.task_id);
      // Work whose date has passed is still work to do: overdue, it may be recommended.
      if (!canWorkAt(input, result, task, input.now, true)) fail(input, 'answers', `${a.task_id} is recommended at ${fmt(input.now)} but cannot be worked on then`);
      if (leftNow(input, result, task) <= 0) fail(input, 'answers', `${a.task_id} is recommended with nothing left`);
    }
  },
  'the next action is never a personal task inside fixed work hours; there, with nothing planned, it is idle, not free'(input, result, { next }) {
    if (!windowsByKind(input).work.some(([s, e]) => s <= input.now && input.now < e)) return NOT_JUDGED;
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    if (next.kind === 'free') fail(input, 'answers', `free in fixed work hours at ${fmt(input.now)}`);
    for (const a of [next, ...next.alternatives].filter((x) => x.kind === 'task')) {
      if (byId.get(a.task_id).category === 'personal') fail(input, 'answers', `personal ${a.task_id} recommended in fixed work hours`);
    }
  },
  'in an event the answer is the event; on the way to one, the way; in a break, the break'(input, result, { next }) {
    const t = input.now;
    const inside = (x) => x.start_ts <= t && t < x.end_ts;
    // Time to leave: an event's or a pin's leaving time within a quarter hour (the way there, worked out here).
    const byId = new Map(input.tasks.map((x) => [x.id, x]));
    const way = (e) => Math.max(0, ...(input.busy ?? []).filter((x) => x.type === 'travel' && x.event_id === e.id && x.end_ts === e.start_ts).map((x) => x.end_ts - x.start_ts));
    const leave = (start, before) => (start - before > t ? start - before : start);
    const soon = [...input.events.filter((e) => e.start_ts > t).map((e) => leave(e.start_ts, way(e))),
      ...result.blocks.filter((b) => b.locked && b.start_ts > t).map((b) => leave(b.start_ts, (byId.get(b.task_id)?.travel_before_minutes ?? 0) * MIN))]
      .some((x) => x - t <= 15 * MIN);
    const onTheWay = (input.busy ?? []).some((x) => (x.type === 'travel' || x.type === 'commute') && inside(x)) || (result.shape ?? []).some((r) => r.kind === 'travel' && inside(r));
    const expected = input.events.some(inside) ? 'event' : onTheWay || soon ? 'prepare'
      : (result.shape ?? []).some((r) => r.kind === 'recovery' && inside(r)) ? 'rest' : null;
    if (expected && next.kind !== expected) fail(input, 'answers', `at ${fmt(input.now)} the answer is ${next.kind}, not ${expected}`);
    if (['event', 'prepare', 'rest'].includes(next.kind) && next.alternatives.length) fail(input, 'answers', `${next.kind} with alternatives`);
  },
  'nothing owed waits behind something chosen'(input, result, { next, obligations }) {
    if (next.kind !== 'task') return NOT_JUDGED;
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const owes = (t) => t.deadline_ts != null || t.commitment === 'external' || t.priority === 'asap';
    if (owes(byId.get(next.task_id))) return NOT_JUDGED;
    for (const o of obligations.filter((x) => ['at_risk', 'behind', 'due_to_start'].includes(x.state))) {
      const task = byId.get(o.id);
      if (doableNow(input, result, obligations, task)) fail(input, 'answers', `${next.task_id} (chosen) is recommended while ${o.id} is ${o.state} and could be done now`);
    }
  },
  'a block of the plan running now is the next action, unless an event, the way, a rest, a hard date short, or (before something chosen) something owed outranks it'(input, result, { next, obligations }) {
    const t = input.now;
    const block = result.blocks.find((b) => b.start_ts <= t && t < b.end_ts);
    const task = block && input.tasks.find((x) => x.id === block.task_id);
    if (!task || leftNow(input, result, task) <= 0) return NOT_JUDGED;
    // A personal block where a personal window overlaps fixed work hours is never recommended there (S-22).
    if (task.category === 'personal' && windowsByKind(input).work.some(([s, e]) => s <= t && t < e)) return NOT_JUDGED;
    if (['event', 'prepare', 'rest'].includes(next.kind) || (next.kind === 'task' && next.task_id === task.id)) return;
    const o = next.kind === 'task' ? obligations.find((x) => x.id === next.task_id) : null;
    if (o && o.deadline_kind === 'hard' && ['at_risk', 'behind'].includes(o.state) && !(task.deadline_ts != null && task.deadline_kind === 'hard')) return;
    const owes = (x) => x.deadline_ts != null || x.commitment === 'external' || x.priority === 'asap';
    if (o && ['at_risk', 'behind', 'due_to_start'].includes(o.state) && !owes(task)) return;
    fail(input, 'answers', `${task.id} is planned now at ${fmt(t)}, but the answer is ${next.kind} ${next.task_id ?? ''} (${next.reason.map((r) => r.term).join(', ')})`);
  },
  'idle never lasts past the next block of the plan, and names it when it comes first'(input, result, { next }) {
    if (next.kind !== 'idle') return NOT_JUDGED;
    // A personal block inside fixed work hours is never offered there (S-22): not what comes next.
    const work = windowsByKind(input).work;
    const personalInWork = (b) => input.tasks.find((t) => t.id === b.task_id)?.category === 'personal' && work.some(([s, e]) => s <= b.start_ts && b.start_ts < e);
    const coming = result.blocks.filter((b) => b.start_ts > input.now && !personalInWork(b)).sort((a, b) => a.start_ts - b.start_ts || (a.id < b.id ? -1 : 1))[0];
    if (!coming) return NOT_JUDGED;
    if (next.until === null || next.until > coming.start_ts) fail(input, 'answers', `idle until ${next.until && fmt(next.until)} past the block of ${coming.task_id} at ${fmt(coming.start_ts)}`);
    const named = next.reason.find((r) => r.term === 'planned_next');
    if (next.reason[0].term === 'work_hours' && coming.start_ts < next.reason[0].end_ts && named?.task_id !== coming.task_id) fail(input, 'answers', `idle until the block of ${coming.task_id} without naming it`);
  },
  'a hard date short that can be done now comes before any soft date or chosen task, and nothing is idle or free while something short can be done'(input, result, { next, obligations }) {
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const hardTask = (t) => t && t.deadline_ts != null && t.deadline_kind === 'hard';
    const doable = (kind) => obligations.filter((o) => (kind === 'any' || o.deadline_kind === kind) && (o.state === 'at_risk' || o.state === 'behind') && doableNow(input, result, obligations, byId.get(o.id)));
    if (next.kind === 'task' && !hardTask(byId.get(next.task_id))) {
      const hard = doable('hard');
      if (hard.length) fail(input, 'answers', `${next.task_id} (${byId.get(next.task_id).deadline_kind ?? 'no date'}) is recommended at ${fmt(input.now)} while hard ${hard[0].id} is ${hard[0].state} and can be done`);
    }
    if (['idle', 'free'].includes(next.kind)) {
      const any = doable('any');
      if (any.length) fail(input, 'answers', `${next.kind} at ${fmt(input.now)} while ${any[0].id} is ${any[0].state} and can be done`);
    }
  },
  'at most two alternatives, none the primary, none twice'(input, result, { next }) {
    const ids = next.alternatives.map((a) => a.task_id);
    if (ids.length > 2 || new Set(ids).size !== ids.length || ids.includes(next.task_id)) fail(input, 'answers', `alternatives ${ids.join(', ')} to ${next.task_id}`);
    if (next.reason.length < 1 || next.reason.length > 2) fail(input, 'answers', `${next.reason.length} reasons`);
  },
  'until is after now and not after the next boundary'(input, result, { next, obligations }) {
    if (next.until !== null && next.until <= input.now) fail(input, 'answers', `until ${fmt(next.until)} is not after now`);
    if (!['task', 'free', 'idle'].includes(next.kind) || next.until === null) return NOT_JUDGED;
    // A soft date's start never ends work on a hard one.
    const task = next.kind === 'task' ? input.tasks.find((t) => t.id === next.task_id) : null;
    const limit = nextBoundary(input, result, obligations, task?.id ?? null, task?.deadline_ts != null && task?.deadline_kind === 'hard');
    if (limit !== null && next.until > limit) fail(input, 'answers', `${next.kind} until ${fmt(next.until)}, after the boundary at ${fmt(limit)}`);
  },
  'every hard obligation the plan cannot meet is in the caution'(input, result, { freedom, obligations }) {
    const short = obligations.filter((o) => o.deadline_kind === 'hard' && (o.state === 'at_risk' || o.state === 'behind')).map((o) => o.id);
    const said = freedom.caution.map((c) => c.task_id);
    assert.deepEqual(said, short.slice(0, 3), `seed ${input.seed}: the caution`);
  },
};

/**
 * The end of the owner's day at `input.now`, worked out here: with a night (day shape on), the next
 * bedtime (in the night, now); else the next 04:00 by the local clock.
 */
export function dayEndOf(input) {
  const nights = (input.busy ?? []).filter((x) => x.type === 'sleep');
  if (nights.length) {
    if (nights.some((x) => x.start_ts <= input.now && input.now < x.end_ts)) return input.now;
    const next = nights.filter((x) => x.start_ts > input.now).sort((a, b) => a.start_ts - b.start_ts)[0];
    if (next) return next.start_ts;
  }
  const t = new Date(input.now);
  const today = localMoment(t.getFullYear(), t.getMonth(), t.getDate(), 240);
  return today > input.now ? today : localMoment(t.getFullYear(), t.getMonth(), t.getDate() + 1, 240);
}

/** What is read from a plan and its input: the answers the rules judge. `read` is this function. */
export function answersOf(input, result) {
  const obligations = obligationsOf(input, result);
  const freedom = freedomOf(input, result, obligations, { dayEnd: dayEndOf(input) });
  const next = nextAction(input, result, obligations, freedom);
  return { obligations, freedom, next, walks: walksOf(input, result), read: answersOf };
}

/**
 * Moments to read a stored plan at, each with the plan as stored (or changed as said): inside an
 * event, on the way to one, in the night, in fixed work hours, in a discretionary window, just after
 * a window ends, a minute before the first event, at the same moment with a block later today pinned,
 * with nothing owed, inside and just after a planned block, 25 minutes before an event, five minutes
 * into a block that carries a project on, and with every task done. → [[input, result]]
 */
export function momentsOf(input, result) {
  const out = [];
  const at = (now, changes = {}) => out.push([{ ...input, now, ...changes }, result]);
  const ahead = (list) => list.filter((x) => x.start_ts > input.now).sort((a, b) => a.start_ts - b.start_ts)[0];
  const event = ahead(input.events);
  if (event) {
    at(event.start_ts + Math.min(MIN, event.end_ts - event.start_ts - 1));
    at(event.start_ts - MIN);
  }
  const busy = input.busy ?? [];
  const travel = ahead(busy.filter((x) => x.type === 'travel'));
  if (travel) at(travel.start_ts + Math.floor((travel.end_ts - travel.start_ts) / 2));
  const night = ahead(busy.filter((x) => x.type === 'sleep'));
  if (night) at(night.start_ts + 90 * MIN);
  const { work, discretionary, personal } = windowsByKind(input);
  const fixed = work.find(([s]) => s > input.now);
  if (fixed) at(fixed[0] + 30 * MIN);
  const free = discretionary.find(([s]) => s > input.now);
  if (free) at(free[0] + 10 * MIN);
  const after = [...work, ...personal].filter(([, e]) => e > input.now).sort((a, b) => a[1] - b[1])[0];
  if (after) at(after[1] + MIN);
  const later = result.blocks.find((b) => b.start_ts > input.now + 60 * MIN && b.start_ts < input.now + 12 * 60 * MIN);
  if (later) out.push([input, { ...result, blocks: result.blocks.map((b) => (b === later ? { ...b, locked: 1 } : b)) }]);
  out.push([{ ...input, tasks: input.tasks.map((t) => ({ ...t, deadline_ts: null, deadline_kind: undefined })) }, { ...result, issues: [] }]);
  // Inside a planned block, just after one, a short gap before an event, and every task done.
  const block = result.blocks.find((b) => b.start_ts > input.now);
  if (block) {
    at(block.start_ts + Math.min(10 * MIN, Math.floor((block.end_ts - block.start_ts) / 2)));
    at(block.end_ts + 5 * MIN);
  }
  if (event) at(event.start_ts - 25 * MIN);
  // Five minutes into a block that follows one of the same project.
  const projectOf = new Map(input.tasks.map((t) => [t.id, t.project_id ?? null]));
  const sorted = [...result.blocks].sort((a, b) => a.start_ts - b.start_ts);
  const follows = sorted.find((b, i) => i > 0 && b.start_ts > input.now && projectOf.get(b.task_id) && b.task_id !== sorted[i - 1].task_id
    && projectOf.get(b.task_id) === projectOf.get(sorted[i - 1].task_id) && b.start_ts - sorted[i - 1].end_ts <= 15 * MIN);
  if (follows) at(follows.start_ts + 5 * MIN);
  out.push([{ ...input, tasks: input.tasks.map((t) => ({ ...t, done_minutes: t.duration_minutes })) }, result]);
  return out;
}

/**
 * The same input with `now` just before, at and just after the latest start of its first hard
 * obligation still ahead, read with `result` (none: no inputs). → [input]
 */
export function aroundLatestStart(input, result) {
  const o = obligationsOf(input, result).find((x) => x.deadline_kind === 'hard' && x.latest_start > input.now);
  return o ? [-MIN, 0, MIN].map((d) => ({ ...input, now: o.latest_start + d, seed: input.seed })) : [];
}

/**
 * The recommendation read from one stored plan every five minutes for eight hours, nothing else
 * changing: [{ t, key ('kind id'), real }], where `real` says that something the owner can see
 * happened since the step before — a block, event, window, busy time or shape row began or ended, a
 * leaving time, a date or an earliest start passed, a quarter hour before any of these (time to get
 * ready), or an obligation changed state.
 */
export function steppedAnswers(input, result, { hours = 8, step = 5 * MIN } = {}) {
  const edges = [
    ...result.blocks.flatMap((b) => [b.start_ts, b.end_ts]),
    ...input.events.flatMap((e) => [e.start_ts, e.end_ts]),
    ...(input.busy ?? []).flatMap((x) => [x.start_ts, x.end_ts]),
    ...(result.shape ?? []).flatMap((r) => [r.start_ts, r.end_ts]),
    ...Object.values(windowsByKind(input)).flat().flat(),
    ...input.tasks.flatMap((t) => [t.deadline_ts, t.earliest_start_ts]).filter((x) => x != null),
    ...result.blocks.filter((b) => b.locked).map((b) => b.start_ts - (input.tasks.find((t) => t.id === b.task_id)?.travel_before_minutes ?? 0) * MIN),
  ];
  // A quarter hour before an event's or a pin's leaving time it is time to get ready: a moment too.
  const ready = [...input.events.map((e) => e.start_ts), ...result.blocks.filter((b) => b.locked).map((b) => b.start_ts)]
    .flatMap((start) => [start, ...(input.busy ?? []).filter((x) => x.end_ts === start).map((x) => x.start_ts)])
    .map((t) => t - 15 * MIN);
  edges.push(...ready);
  const out = [];
  let states = null;
  for (let t = input.now; t <= input.now + hours * 60 * MIN; t += step) {
    const { next, obligations } = answersOf({ ...input, now: t }, result);
    const now = obligations.map((o) => `${o.id}:${o.state}`).join(',');
    const prev = out.at(-1)?.t ?? -Infinity;
    out.push({ t, key: `${next.kind} ${next.task_id ?? next.event_id ?? ''}`.trim(), real: states !== now || edges.some((e) => prev < e && e <= t) });
    states = now;
  }
  return out;
}

/** A→B→A within an hour where a change happened with nothing real behind it: [[from, to, back]]. */
export function flips(steps, { within = 60 * MIN } = {}) {
  const changes = steps.map((s, i) => (i > 0 && s.key !== steps[i - 1].key ? { ...s, was: steps[i - 1].key } : null)).filter(Boolean);
  const out = [];
  for (let i = 0; i + 1 < changes.length; i++) {
    const [a, b] = [changes[i], changes[i + 1]];
    if (b.key === a.was && b.t - a.t <= within && !(a.real && b.real)) out.push([a.was, a.key, a.t, b.t]);
  }
  return out;
}

/**
 * The owner does nothing from now until `until` and then follows the plan: the stored plan read at
 * `until` without the blocks that would have begun before it (they did not happen), planned again
 * then (`plan`). → the ids of hard dates inside the horizon the stored plan met, and a replan right
 * now still meets, that the plan made at `until` does not.
 */
export function lostByWaiting(input, result, until, plan) {
  const at = (t) => {
    const later = replanOf({ ...input, now: t }, result, { previous: result.blocks.filter((b) => b.start_ts >= t || b.end_ts > input.now && b.start_ts <= input.now) });
    // Fresh ids, never those of the stored plan's blocks (the server's ids never repeat).
    return [later, plan({ ...later, options: false }, 'replan-')];
  };
  const [later, after] = at(until);
  // Planned again right now, without waiting: a date the planner itself drops on replanning is not
  // the wait's doing.
  const [again, still] = at(input.now);
  // Met: its blocks from that moment to the date hold what is left then (a block of a plan stored
  // earlier that has already ended is not counted).
  const met = (t, inp, res) => minutesBefore(res.blocks.filter((b) => b.task_id === t.id), t.deadline_ts, inp.now) >= leftNow(inp, res, t);
  return input.tasks.filter((t) => t.deadline_kind === 'hard' && t.deadline_ts != null && t.deadline_ts > until && t.deadline_ts <= horizonOf(input)
    && met(t, input, result) && met(t, again, still) && !met(t, later, after)).map((t) => t.id);
}

/**
 * Whether `task` still makes its date when it is not started before `at`, planned again then
 * (`plan`), the stored plan `result` read as the next replan reads it.
 * - alone: every other task is done (their blocks and pins go with them).
 * - followed: every other task followed the plan until `at` (the minutes of its blocks from now to
 *   `at` are reported done at `at`).
 * Met: its blocks from `at` to the date hold what is left then.
 */
export function startsInTime(input, result, task, at, plan, { alone = false } = {}) {
  const before = (t) => result.blocks.filter((b) => b.task_id === t.id).reduce((sum, b) => sum + Math.max(0, Math.min(b.end_ts, at) - Math.max(b.start_ts, input.now)), 0) / MIN;
  const tasks = alone ? input.tasks.filter((t) => t.id === task.id) : input.tasks.map((t) => {
    if (t.id === task.id) return t;
    const done = before(t);
    return done > 0 ? { ...t, done_minutes: (t.done_minutes ?? 0) + done, done_at: at } : t;
  });
  // Its own blocks before `at` did not happen; one running now, when `at` is now, has begun.
  const running = (b) => at === input.now && b.start_ts <= at && at < b.end_ts;
  const later = replanOf({ ...input, now: at, tasks }, result, { previous: result.blocks.filter((b) => b.task_id !== task.id || b.start_ts >= at || running(b)) });
  // Fresh ids, never those of the stored plan's blocks (the server's ids never repeat).
  const after = plan({ ...later, options: false }, 'replan-');
  const own = after.blocks.filter((b) => b.task_id === task.id);
  return minutesBefore(own, task.deadline_ts, at) >= leftNow(later, after, task);
}

/**
 * Register the answer rules over `inputs` (planned as `plans` holds them) and the shapes of
 * withAnswerShapes for `shaped` (scenarios planned here with `plan`), and the counts that show the
 * corpus reaches what the rules are about. `rules`: whether the scenarios carry a day's rules. Every
 * rule is judged through the ledger `L`, one case per stored plan read at its moment (a pair).
 */
export function answerSuite({ inputs, plans, plan, shaped, rules = false, L }) {
  const extra = shaped.map((input) => withAnswerShapes(input.seed, input));
  const planned = new Map(extra.map((input) => [input, plan(input)]));
  for (const input of [...inputs.filter((_, i) => i % 4 === 0), ...extra]) {
    // Time passes with no replan: the stored plan read at the new moment; and (one in three) planned again then.
    const stored = planned.get(input) ?? plans.get(input);
    aroundLatestStart(input, stored).forEach((moved, i) => {
      planned.set(moved, stored);
      if (i === 1 && input.seed % 3 === 0) planned.set({ ...moved }, plan(moved));
    });
  }
  // Moments of the day, each read from the plan stored before it.
  for (const input of [...inputs.filter((_, i) => i % 2 === 0), ...extra]) {
    for (const [moved, stored] of momentsOf(input, planned.get(input) ?? plans.get(input))) planned.set(moved, stored);
  }
  const all = new Map([...inputs.map((input) => [input, plans.get(input)]), ...planned]);
  const pairLabel = (k, input) => `pair ${k} seed ${input.seed}`;
  const contexts = ['event', 'travel', 'work_hours', 'own_time', ...(inputs.some((i) => i.busy?.some((x) => x.type === 'sleep')) ? ['sleep'] : [])];
  const every = rules ? 12 : 32; // a check plans two to eight times: a sample of the pairs reaches every verdict
  // What the walk keeps: counts, and small rows for the tests that plan again from a sample of them.
  const seen = { behind: 0, due: 0, cautious: 0, owed: 0, tied: 0, moved: 0, rested: 0, contexts: Object.fromEntries(contexts.map((c) => [c, 0])), rungs: [0, 0, 0, 0, 0, 0, 0, 0] };
  const rows = { free: [], latest: [], recommended: [] };
  const checks = checkJudge(L);
  let walked = false;
  /** Every pair in order: its answers made, every answer rule judged, counted, its checks asked when sampled, and let go. */
  const walk = () => {
    if (walked) return;
    walked = true;
    [...all].forEach(([input, result], k) => {
      const a = answersOf(input, result);
      for (const [name, rule] of Object.entries(ANSWER_RULES)) L.check(`answers: ${name}`, pairLabel(k, input), () => rule(input, result, a));
      if (a.obligations.some((o) => o.deadline_kind === 'hard' && o.state === 'behind')) seen.behind++;
      if (a.obligations.some((o) => o.state === 'due_to_start')) seen.due++;
      // Counted until the threshold is reached: what is asserted is only that there are that many.
      if (seen.moved < 20) {
        const hard = a.obligations.filter((o) => o.deadline_kind === 'hard' && o.latest_start !== null);
        if (hard.length >= 2) {
          const last = Math.max(...hard.map((o) => o.deadline_ts));
          const alone = obligationsOf({ ...input, tasks: input.tasks.filter((t) => !(t.deadline_kind === 'hard' && t.deadline_ts === last)) }, result);
          if (hard.some((o) => o.deadline_ts < last && alone.find((x) => x.id === o.id).latest_start !== o.latest_start)) seen.moved++;
        }
      }
      if (a.freedom.context in seen.contexts) seen.contexts[a.freedom.context]++;
      if (a.freedom.free && a.freedom.caution.length > 0) seen.cautious++;
      if (!a.freedom.free && a.freedom.context === 'own_time' && a.freedom.because.kind === 'obligation') seen.owed++;
      seen.rungs[rungOf(a)]++;
      if (rules && a.next.kind === 'task' && a.next.reason.some((x) => x.term === 'continues_project')) seen.tied++;
      if (rules && seen.rested < 20) {
        const { shape: _, ...plain } = input;
        const without = obligationsOf(plain, result);
        if (a.obligations.some((o) => o.latest_start !== null && without.find((x) => x.id === o.id).latest_start !== o.latest_start)) seen.rested++;
      }
      if (a.freedom.free && a.freedom.until !== null) rows.free.push([k, input, a.freedom.until]);
      const own = ({ id, deadline_kind, deadline_ts, latest_start, recommended_start }) => ({ id, deadline_kind, deadline_ts, latest_start, recommended_start });
      for (const o of a.obligations.filter((x) => x.latest_start !== null && x.latest_start >= input.now && x.remaining_minutes > 0 && x.deadline_ts > input.now)) rows.latest.push([k, input, own(o)]);
      for (const o of a.obligations.filter((x) => x.state === 'protected' && !x.estimated && x.recommended_start !== null && x.recommended_start >= input.now && x.remaining_minutes > 0)) rows.recommended.push([k, input, own(o)]);
      if (k % every === 0) checks.add(input, result, pairLabel(k, input));
    });
  };
  for (const name of Object.keys(ANSWER_RULES)) {
    test(`answers: ${name}`, () => {
      walk();
      // A rule judges only the answers it speaks of (the others return NOT_JUDGED): one in two hundred at least.
      L.expect(`answers: ${name}`, { atLeast: Math.ceil(all.size / 200) });
    });
  }
  test('answers: the corpus is not trivial', () => {
    walk();
    assert.ok(seen.behind >= 40, `${seen.behind} plans with a hard obligation behind`);
    assert.ok(seen.due >= 40, `${seen.due} plans with an obligation due to start`);
    assert.ok(seen.moved >= 20, `${seen.moved} plans where a later deadline moved an earlier latest start`);
    L.tally('answers behind', seen.behind);
    L.tally('answers due to start', seen.due);
    for (const context of contexts) {
      const n = seen.contexts[context];
      assert.ok(n >= 30, `${n} answers in ${context}`);
      L.tally(`answers in ${context}`, n);
    }
    assert.ok(seen.cautious >= 30, `${seen.cautious} free answers with a caution`);
    for (let r = 1; r <= 7; r++) {
      const n = seen.rungs[r];
      assert.ok(n >= 30, `${n} answers by rung ${r}`);
      L.tally(`answers by rung ${r}`, n);
    }
    if (rules) assert.ok(seen.tied >= 30, `${seen.tied} answers that carry a project on`); // projects come with the rules' activities
    assert.ok(seen.owed >= 30, `${seen.owed} answers not free because something is due`);
    if (rules) assert.ok(seen.rested >= 20, `${seen.rested} plans where the walk left a break free`);
  });
  const name1 = 'answers: waiting until free time ends and then following the plan loses no hard date the plan met';
  test(name1, () => {
    walk();
    const sample = rows.free.filter((_, i) => i % Math.max(1, Math.floor(rows.free.length / 300)) === 0);
    for (const [k, input, until] of sample) {
      L.check(name1, pairLabel(k, input), () => {
        const lost = lostByWaiting(input, all.get(input), until, plan);
        assert.equal(lost.length, 0, `seed ${input.seed}: free at ${fmt(input.now)} until ${fmt(until)}, then ${lost.join(', ')} is late`);
      });
    }
    L.expect(name1, { atLeast: 200 });
  });
  const name2 = 'answers: started at its latest start, an obligation alone still makes its date';
  test(name2, () => {
    walk();
    const sample = rows.latest.filter((_, i) => i % Math.max(1, Math.floor(rows.latest.length / 400)) === 0);
    for (const [k, input, o] of sample) {
      L.check(name2, `${pairLabel(k, input)} ${o.id}`, () => {
        assert.ok(startsInTime(input, all.get(input), input.tasks.find((t) => t.id === o.id), o.latest_start, plan, { alone: true }), `seed ${input.seed}: ${o.id} (${o.deadline_kind}) from ${fmt(o.latest_start)} misses ${fmt(o.deadline_ts)}`);
      });
    }
    L.expect(name2, { atLeast: 200 });
  });
  const name3 = 'answers: started at its recommended start, with the rest of the plan followed, a protected obligation still makes its date';
  test(name3, () => {
    // Every row not said to be an estimate ("about").
    walk();
    const sample = rows.recommended.filter((_, i) => i % Math.max(1, Math.floor(rows.recommended.length / 300)) === 0);
    for (const [k, input, o] of sample) {
      L.check(name3, `${pairLabel(k, input)} ${o.id}`, () => {
        assert.ok(startsInTime(input, all.get(input), input.tasks.find((t) => t.id === o.id), o.recommended_start, plan), `seed ${input.seed}: ${o.id} (${o.deadline_kind}) from ${fmt(o.recommended_start)} misses ${fmt(o.deadline_ts)}`);
      });
    }
    L.expect(name3, { atLeast: 200 });
  });
  const name4 = 'answers: stepping the clock with nothing changed, the recommendation never flips back and forth';
  test(name4, () => {
    // Every eighth scenario and every fourth shaped one, read every five minutes for eight hours.
    const sample = [...inputs.map((input, i) => [`input ${i}`, input]).filter((_, i) => i % 16 === 0), ...extra.map((input, i) => [`shaped ${i}`, input]).filter((_, i) => i % 4 === 0)];
    for (const [label, input] of sample) {
      L.check(name4, `${label} seed ${input.seed}`, () => {
        const steps = steppedAnswers(input, planned.get(input) ?? plans.get(input));
        L.tally('recommendation changes', steps.filter((x, i) => i > 0 && x.key !== steps[i - 1].key).length);
        const [first] = flips(steps);
        if (first) assert.fail(`seed ${input.seed}: ${first[0]} → ${first[1]} at ${fmt(first[2])} → back at ${fmt(first[3])}`);
      });
    }
    L.expect(name4, { atLeast: sample.length });
    assert.ok(L.count('recommendation changes') >= 100, `${L.count('recommendation changes')} changes of the recommendation`);
  });
  checkSuite(checks, walk, L);
}

/** The rung of the next action's rule an answer was given by (1–7), for "the corpus is not trivial". */
function rungOf(a) {
  const n = a.next;
  if (n.kind === 'event') return 1;
  if (n.kind === 'prepare') return 2;
  if (n.kind === 'rest') return 3;
  if (n.kind === 'task' && ['at_risk', 'past_recommended_start'].includes(n.reason[0].term)) return 4;
  if (n.kind === 'task' && n.reason[0].term === 'planned_now') return 5;
  if (n.kind === 'task' || (n.kind === 'idle' && n.reason[0].term === 'work_hours')) return 6;
  return 7;
}

// ---------- "could I take this time off?" (P5) ----------

const STEP_MS = 15 * MIN;
/** The stored plan as the next replan reads it, with [from, to) a real event (none when `from` is null); options as asked. */
function withSpan(input, result, from, to, options) {
  return planSchedule({
    ...input,
    events: from === null ? input.events : [...input.events, { id: 'check', title: 'Time off', start_ts: from, end_ts: to }],
    previous: result.blocks,
    ...(input.shape ? { previousShape: result.shape, previousRelaxed: result.relaxed, past: result.past ?? input.past } : {}),
    options,
  });
}
/** Minutes a task with a date falls short of it in `blocks`, worked out here: what is left less its blocks before the date since work was reported. */
function shortOf(input, result, task, blocks) {
  const own = blocks.filter((b) => b.task_id === task.id).map((b) => [b.start_ts, b.end_ts]);
  return Math.max(0, left(task) - minutesIn(own, countsFrom(task, input.now), task.deadline_ts));
}
const judgedDates = (input) => input.tasks.filter((t) => t.deadline_ts != null && t.deadline_ts > input.now && t.deadline_ts <= horizonOf(input));

/**
 * The spans asked of each stored plan (each judged against the replan without it): from now for one to four hours; three hours from the first
 * block after now of a task with a hard date; and a stretch after now that no window touches.
 */
function spansOf(input, result) {
  const out = [];
  const now = input.now;
  out.push({ name: 'from now', from: now, to: now + (1 + ((input.seed ?? 0) % 4)) * 60 * MIN });
  const hard = new Set(input.tasks.filter((t) => t.deadline_kind === 'hard' && t.deadline_ts != null).map((t) => t.id));
  const first = result.blocks.filter((b) => hard.has(b.task_id) && b.start_ts > now).sort((a, b) => a.start_ts - b.start_ts)[0];
  if (first) out.push({ name: 'a hard date\'s time', from: first.start_ts, to: first.start_ts + 180 * MIN });
  const { work, personal, discretionary } = windowsByKind(input);
  const all = mergeList([...work, ...personal, ...discretionary]);
  const ends = all.filter(([, e]) => e > now);
  for (const [i, [, e]] of ends.entries()) {
    const from = Math.ceil(Math.max(now, e) / STEP_MS) * STEP_MS;
    const next = ends[i + 1]?.[0] ?? horizonOf(input);
    const minutes = Math.min(720, Math.floor((next - from) / STEP_MS) * 15);
    if (minutes >= 15) {
      out.push({ name: 'no window', from, to: from + minutes * MIN, empty: true });
      break;
    }
  }
  return out;
}

/** The rules of a check. Each takes (input, result, span, answer) and throws naming the seed. */
export const CHECK_RULES = {
  'a check that says yes, taken as busy time, makes no deadline late that was not'(input, result, span, answer) {
    if (answer.verdict !== 'yes') return NOT_JUDGED;
    // Without options: the same plan with no option listed, and only its blocks and issues are read.
    const real = withSpan(input, result, span.from, span.to, false);
    const base = withSpan(input, result, null, null, false);
    const deadline = (issues) => new Set(issues.filter((i) => i.kind === 'hard_deadline_miss' || i.kind === 'window_too_small').map((i) => i.task_id));
    const before = deadline(base.issues);
    for (const id of deadline(real.issues)) assert.ok(before.has(id), `seed ${input.seed}: ${id} has a new deadline issue after a yes`);
    for (const task of judgedDates(input)) {
      const was = shortOf(input, result, task, base.blocks);
      assert.ok(shortOf(input, result, task, real.blocks) <= was, `seed ${input.seed}: ${task.id} (${task.deadline_kind ?? "soft"}) is later than it was after a yes`);
    }
  },
  'a check that says no names a hard deadline the plan really loses'(input, result, span, answer) {
    if (answer.verdict !== 'no') return NOT_JUDGED;
    const real = withSpan(input, result, span.from, span.to, false);
    const base = withSpan(input, result, null, null, false);
    const lost = answer.late.filter((x) => x.deadline_kind === 'hard');
    assert.ok(lost.length > 0, `seed ${input.seed}: a no names no hard date`);
    for (const x of lost) {
      const task = input.tasks.find((t) => t.id === x.task_id);
      assert.equal(task.deadline_kind, 'hard');
      const after = shortOf(input, result, task, real.blocks);
      assert.ok(after > shortOf(input, result, task, base.blocks), `seed ${input.seed}: ${x.task_id} is not shorter of its date`);
      assert.equal(x.short_minutes, Math.ceil(after), `seed ${input.seed}: ${x.task_id}'s minutes short`);
    }
  },
  'the largest stretch offered is not a no, and fifteen minutes more is'(input, result, span, answer) {
    if (answer.verdict !== 'no') {
      assert.equal(answer.largest, null);
      return;
    }
    const to = answer.largest ? answer.largest.to : span.from;
    if (answer.largest) {
      assert.equal(answer.largest.from, span.from);
      assert.equal(answer.largest.to - answer.largest.from, answer.largest.minutes * MIN);
      assert.notEqual(checkSpan(input, result, { from: span.from, to }).verdict, 'no', `seed ${input.seed}: the largest stretch is a no`);
    }
    assert.equal(checkSpan(input, result, { from: span.from, to: to + STEP_MS }).verdict, 'no', `seed ${input.seed}: fifteen minutes more is not a no`);
  },
  'a largest stretch said to be exact is the largest: every longer one up to the span asked is a no'(input, result, span, answer) {
    if (!answer.largest || answer.largest.exact === false) return NOT_JUDGED;
    for (let to = answer.largest.to + STEP_MS; to < span.to; to += STEP_MS) {
      assert.equal(checkSpan(input, result, { from: span.from, to }).verdict, 'no', `seed ${input.seed}: ${(to - span.from) / MIN} minutes from ${fmt(span.from)} is not a no, yet ${answer.largest.minutes} is said to be the largest`);
    }
  },
  'checking moves nothing that is pinned, and the input is the same after a check'(input, result, span, answer) {
    const from = Math.max(span.from, input.now);
    const inSpan = withSpan(input, result, null, null, false).blocks.filter((b) => b.start_ts < span.to && b.end_ts > from);
    assert.deepEqual(answer.pinned_inside.map((p) => p.block_id), inSpan.filter((b) => b.locked).map((b) => b.id), `seed ${input.seed}: pins in the span`);
    for (const m of answer.moved) assert.ok(inSpan.some((b) => b.task_id === m.task_id && !b.locked), `seed ${input.seed}: ${m.task_id} moved without an unpinned block in the span`);
    const real = withSpan(input, result, span.from, span.to, false);
    for (const p of inSpan.filter((b) => b.locked)) assert.ok(real.blocks.some((b) => b.id === p.id && b.start_ts === p.start_ts && b.end_ts === p.end_ts), `seed ${input.seed}: pin ${p.id} moved`);
    assert.ok(answer.moved.length <= 5 && answer.moved_count >= answer.moved.length);
    const read = checkSpan(frozen(input), frozen(result), { from: span.from, to: span.to });
    assert.deepEqual(read, answer, `seed ${input.seed}: asked again on frozen copies`);
  },
  'a span with nothing planned in it and nothing needing it is a yes with nothing moved'(input, result, span, answer) {
    if (!span.empty) return NOT_JUDGED;
    assert.deepEqual([answer.verdict, answer.moved, answer.late, answer.unplanned_minutes, answer.pinned_inside], ['yes', [], [], 0, []], `seed ${input.seed}: ${span.name}`);
  },
};

/** Asks the checks of one stored plan at a time, judges every rule of a check on them through the ledger `L`, and keeps only counts. */
function checkJudge(L) {
  let asked = 0;
  return {
    add(input, result, pairLabel) {
      for (const span of spansOf(input, result)) {
        const label = `${pairLabel} ${span.name}`;
        const answer = checkSpan(input, result, span);
        asked++;
        for (const [name, rule] of Object.entries(CHECK_RULES)) L.check(`check: ${name}`, label, () => rule(input, result, span, answer));
        L.tally(`checks that say ${answer.verdict}`);
        if (answer.largest) L.tally('checks that offer a largest stretch');
        if (span.empty) L.tally('checks of a stretch no window touches');
      }
    },
    get asked() { return asked; },
  };
}

/** Register the rules of a check, judged by `checks` (checkJudge) while `walk` runs, and the counts that show they bite. */
function checkSuite(checks, walk, L) {
  for (const name of Object.keys(CHECK_RULES)) {
    test(`check: ${name}`, () => {
      walk();
      // A rule judges only the checks it speaks of (the others return NOT_JUDGED): one in two hundred at least.
      L.expect(`check: ${name}`, { atLeast: Math.ceil(checks.asked / 200) });
    });
  }
  test('check: the corpus is not trivial', () => {
    walk();
    for (const verdict of ['yes', 'yes_but', 'no']) {
      const n = L.count(`checks that say ${verdict}`);
      assert.ok(n >= 30, `${n} checks that say ${verdict}`);
    }
    const largest = L.count('checks that offer a largest stretch');
    assert.ok(largest >= 20, `${largest} checks that offer a largest stretch`);
    const empty = L.count('checks of a stretch no window touches');
    assert.ok(empty >= 30, `${empty} checks of a stretch no window touches`);
  });
}

/** The tallies answerSuite and checkSuite keep, for checkRuleCounts. */
export const ANSWER_TALLIES = ['answers behind', 'answers due to start', 'answers in event', 'answers in travel', 'answers in work_hours', 'answers in own_time', 'answers in sleep',
  ...[1, 2, 3, 4, 5, 6, 7].map((r) => `answers by rung ${r}`), 'recommendation changes',
  'checks that say yes', 'checks that say yes_but', 'checks that say no', 'checks that offer a largest stretch', 'checks of a stretch no window touches'];

// ---------- a running focus session (6b Task 15): the planner holds its time ----------

/**
 * The session shapes, one per judged seed in turn: on the block in progress (the session started on
 * the plan's own block twenty minutes ago, held thirty minutes past it); on a task with nothing
 * planned now (from now, off the grid on odd seeds); past its estimate (the task's minutes all
 * reported, the session held another hour); over another task's block in progress; with its task's
 * own pin later in its time (the pin stays, the held block stops at it); inside its task's own pin
 * (the pin covers now and stays as it is). → { name, input } | null
 */
export function sessionOf(input, first, k) {
  const now = input.now;
  const open = input.tasks.filter((t) => t.status !== 'done');
  const covering = (blocks, x) => blocks.find((b) => !b.locked && b.start_ts <= x && b.end_ts > x);
  const shapes = [
    () => {
      const b = first.blocks.find((x) => !x.locked && x.start_ts >= now && x.end_ts - x.start_ts >= 30 * MIN);
      if (!b) return null;
      const at = b.start_ts + 20 * MIN;
      const stored = first.blocks.filter((x) => x.end_ts > at);
      return { name: 'on the block in progress', input: { ...replanOf(input, { ...first, blocks: stored }), now: at, session: { task_id: b.task_id, from: b.start_ts, until: b.end_ts + 30 * MIN } } };
    },
    () => {
      const t = open.find((x) => !first.blocks.some((b) => b.task_id === x.id && b.start_ts <= now + 15 * MIN && b.end_ts > now));
      if (!t) return null;
      const from = input.seed % 2 ? now + 7 * MIN + 13 * 1000 : now;
      const at = from + 2 * MIN;
      return { name: 'on a task with nothing planned now', input: { ...replanOf(input, first), now: at, session: { task_id: t.id, from, until: Math.ceil((from + 90 * MIN) / GRID_MS) * GRID_MS } } };
    },
    () => {
      const t = open[input.seed % Math.max(1, open.length)];
      if (!t) return null;
      const spent = { ...t, done_minutes: t.duration_minutes, done_at: now - 10 * MIN };
      return { name: 'past its estimate', input: { ...replanOf(input, first), tasks: input.tasks.map((x) => (x.id === t.id ? spent : x)), session: { task_id: t.id, from: now - 60 * MIN, until: Math.ceil((now + 60 * MIN) / GRID_MS) * GRID_MS } } };
    },
    () => {
      const b = covering(first.blocks, now + 30 * MIN);
      const t = b && open.find((x) => x.id !== b.task_id);
      if (!t) return null;
      const at = Math.max(now, b.start_ts) + 30 * MIN;
      const stored = first.blocks.filter((x) => x.end_ts > at);
      return { name: 'over another task\'s block in progress', input: { ...replanOf(input, { ...first, blocks: stored }), now: at, session: { task_id: t.id, from: at, until: Math.ceil((at + 120 * MIN) / GRID_MS) * GRID_MS } } };
    },
    () => {
      const t = open[(input.seed + 1) % Math.max(1, open.length)];
      if (!t) return null;
      const from = Math.ceil(now / GRID_MS) * GRID_MS;
      const pin = { id: `own-pin-${t.id}`, task_id: t.id, start_ts: from + 30 * MIN, end_ts: from + 60 * MIN, seq: 9999, locked: 1 };
      const stored = [...first.blocks.filter((x) => !(x.task_id === t.id && x.locked)), pin];
      return { name: 'with its own pin later in its time', input: { ...replanOf(input, { ...first, blocks: stored }), now: from + 2 * MIN, session: { task_id: t.id, from, until: from + 90 * MIN } } };
    },
    () => {
      const t = open[(input.seed + 2) % Math.max(1, open.length)];
      if (!t) return null;
      const from = Math.ceil(now / GRID_MS) * GRID_MS;
      const pin = { id: `own-pin-${t.id}`, task_id: t.id, start_ts: from - 30 * MIN, end_ts: from + 90 * MIN, seq: 9999, locked: 1 };
      const stored = [...first.blocks.filter((x) => !(x.task_id === t.id && x.locked)), pin];
      return { name: 'inside its own pin', input: { ...replanOf(input, { ...first, blocks: stored }), now: from + 2 * MIN, session: { task_id: t.id, from, until: from + 30 * MIN } } };
    },
  ];
  for (let j = 0; j < shapes.length; j++) {
    const found = shapes[(k + j) % shapes.length]();
    if (found) return found;
  }
  return null;
}

/**
 * The time a session holds as planned: its task's blocks (held, and its own pins, which stay) that
 * cover, one after another, from now (or from its start) to until; their earliest start and until.
 * → [start, until] | null when they do not reach until.
 */
const heldSpan = (input, result) => {
  const { task_id, until, from } = input.session;
  const start = Math.max(input.now, Math.floor(from / MIN) * MIN);
  const own = result.blocks.filter((b) => b.task_id === task_id && b.end_ts > input.now && b.start_ts < until).sort((a, b) => a.start_ts - b.start_ts);
  const first = own.find((b) => b.start_ts <= start);
  if (!first) return null;
  let at = first.end_ts;
  for (const b of own) if (b.start_ts <= at && b.end_ts > at) at = b.end_ts;
  return at >= until ? [first.start_ts, until] : null;
};

/**
 * The rules of a plan with a running session (F1–F4 of the 6b addendum). Each takes (input, result,
 * { base, again }) where base is the plan of the same input without the session and again the plan
 * made once more from result.
 */
export const SESSION_RULES = {
  'a running session\'s time is held: one block of its task covers now to until, whatever the task has left'(input, result) {
    const { task_id, until } = input.session;
    const live = result.blocks.filter((b) => b.task_id === task_id && b.start_ts < until && b.end_ts > input.now).sort((a, b) => a.start_ts - b.start_ts);
    // One unpinned block, unless the task's own pins lie in its time: then the pieces between them;
    // never two at once, and every pin of the task as it was stored.
    const pins = (input.previous ?? []).filter((b) => b.task_id === task_id && b.locked && b.end_ts > input.now);
    assert.ok(live.filter((b) => !b.locked).length <= pins.length + 1, `seed ${input.seed}: ${live.length} blocks of ${task_id} between now and until`);
    for (let i = 1; i < live.length; i++) assert.ok(live[i - 1].end_ts <= live[i].start_ts, `seed ${input.seed}: two blocks of ${task_id} at once at ${fmt(live[i].start_ts)}`);
    for (const p of pins) assert.ok(result.blocks.some((b) => b.id === p.id && b.start_ts === p.start_ts && b.end_ts === p.end_ts && b.locked), `seed ${input.seed}: the pin ${p.id} was rewritten`);
    assert.ok(live.filter((b) => !b.locked).every((b) => b.end_ts <= until), `seed ${input.seed}: the session's block passes until`);
    assert.ok(heldSpan(input, result), `seed ${input.seed}: ${task_id} is not held from now to ${fmt(until)}: ${live.map((b) => `${fmt(b.start_ts)}-${fmt(b.end_ts)}`).join(' ')}`);
  },
  'nothing else is planned inside a running session'(input, result) {
    const span = heldSpan(input, result);
    assert.ok(span, `seed ${input.seed}: no held span`);
    const from = Math.max(input.now, span[0]);
    const inside = result.blocks.filter((b) => b.task_id !== input.session.task_id && !b.locked && b.start_ts < span[1] && b.end_ts > from);
    assert.deepEqual(inside.map((b) => `${b.task_id} ${fmt(b.start_ts)}`), [], `seed ${input.seed}: planned inside the session`);
  },
  'a session moves nothing in the next two hours that it does not overlap'(input, result, { base }) {
    // Against the same input without the session: a kept block of another task that starts in the
    // freeze window and keeps clear of the held span, its way there and back included, stays.
    const span = heldSpan(input, result);
    const freezeEnd = input.now + FREEZE_MINUTES * MIN;
    const tasks = new Map(input.tasks.map((t) => [t.id, t]));
    const carried = new Set(input.previous.map((b) => `${b.id} ${b.start_ts}`));
    for (const b of base.blocks.filter((x) => x.task_id !== input.session.task_id && x.start_ts >= input.now && x.start_ts < freezeEnd && carried.has(`${x.id} ${x.start_ts}`))) {
      const t = tasks.get(b.task_id);
      const before = (t.travel_before_minutes ?? 0) * MIN;
      const after = (t.travel_after_minutes ?? 0) * MIN;
      if (b.start_ts - before < span[1] && b.end_ts + after > span[0]) continue;
      assert.ok(result.blocks.some((x) => x.id === b.id && x.start_ts === b.start_ts && x.end_ts === b.end_ts), `seed ${input.seed}: ${b.task_id} at ${fmt(b.start_ts)} moved`);
    }
  },
  'planning again with the same session changes nothing'(input, result, { again }) {
    assert.deepEqual(placements(again), placements(result), `seed ${input.seed}`);
  },
  // 6b Task 19 (F11, pure): another hour asked of every session.
  'an extension granted without "anyway" makes no hard date late that was not'(input, result, { extension, planFn }) {
    if (extension.verdict === 'no') return NOT_JUDGED;
    const stored = replanOf(input, result, { options: false });
    const before = planFn(stored, 'eb');
    const after = planFn({ ...stored, session: { ...input.session, until: input.session.until + EXTENSION_TRIED * MIN } }, 'ea');
    // Every other task's: the session's own date is the owner's to work past (the next rule).
    for (const task of input.tasks.filter((t) => t.id !== input.session.task_id && t.deadline_kind === 'hard' && t.deadline_ts > input.now && t.deadline_ts <= horizonOf(input))) {
      assert.ok(shortOf(input, result, task, after.blocks) <= shortOf(input, result, task, before.blocks), `seed ${input.seed}: ${task.id} is later than it was after an extension said ${extension.verdict}`);
    }
  },
  'the session\'s own task is not called late by its own extension'(input, result, { extension }) {
    assert.ok(!extension.late.some((l) => l.task_id === input.session.task_id), `seed ${input.seed}: ${input.session.task_id} is called late by its own extension`);
  },
  // 6b Task 22: the answer rule "free is never said while a block of the plan with work left is
  // running" does not reach a session past its estimate (its task has nothing left).
  'free is never said while a session is held'(input, result) {
    if (!(input.session.until > input.now)) return NOT_JUDGED;
    const { freedom } = answersOf(input, result);
    assert.equal(freedom.free, false, `seed ${input.seed}: free at ${fmt(input.now)} inside the session on ${input.session.task_id}`);
  },
};
/** The extension every session of the corpus is asked about, in minutes. */
const EXTENSION_TRIED = 60;


/** The rule of a reset with a session (planned with rebuildDay ahead): its block still reaches until. */
export const SESSION_RESET_RULE = 'a reset during a session keeps its block to until';

/** Judges sessions one seed at a time (every `every`th: `i` its place) through the ledger `L`: `add(input, first, label, i)`. */
export function sessionJudge(planFn, L, every = 2) {
  let n = 0;
  return {
    add(input, first, label, i) {
      if (i % every) return;
      const found = sessionOf(input, first, n++);
      if (!found) return;
      const s = { ...found.input, options: false };
      const result = planFn(s, 's');
      const { session, ...plain } = s;
      const base = planFn(plain, 'n');
      const again = planFn(replanOf(s, result), 'r');
      const name = `${label} ${found.name}`;
      L.tally(`sessions ${found.name}`);
      const left = s.tasks.find((t) => t.id === session.task_id);
      if ((left.duration_minutes - (left.done_minutes ?? 0)) * MIN < session.until - Math.max(s.now, session.from)) L.tally('sessions past what the task has left');
      if (base.blocks.some((b) => b.task_id !== session.task_id && !b.locked && b.start_ts <= s.now && b.end_ts > s.now) && !result.blocks.some((b) => b.task_id !== session.task_id && b.start_ts <= s.now && b.end_ts > s.now)) L.tally('sessions over a block released');
      if (session.from % GRID_MS !== 0) L.tally('sessions off the grid');
      const extension = checkExtension({ ...s, session }, result, { minutes: EXTENSION_TRIED });
      L.tally(`session extensions that say ${extension.verdict}`);
      if (s.tasks.some((t) => t.id === session.task_id && t.deadline_ts != null && t.deadline_ts > s.now && t.deadline_ts <= horizonOf(s))) L.tally('sessions on a task with a date');
      for (const [rule, fn] of Object.entries(SESSION_RULES)) L.check(`session: ${rule}`, name, () => fn(s, result, { base, again, extension, planFn }));
      if ((n - 1) % 4 === 0) {
        const reset = planFn({ ...s, rebuildDay: { ...resetDay(s), ahead: true } }, 'z');
        L.check(`session: ${SESSION_RESET_RULE}`, name, () => SESSION_RULES['a running session\'s time is held: one block of its task covers now to until, whatever the task has left'](s, reset));
      }
    },
  };
}

/** The tallies sessionJudge keeps, for checkRuleCounts. */
export const SESSION_TALLIES = ['sessions on the block in progress', 'sessions on a task with nothing planned now', 'sessions past its estimate', 'sessions over another task\'s block in progress',
  'sessions with its own pin later in its time', 'sessions inside its own pin',
  'sessions past what the task has left', 'sessions over a block released', 'sessions off the grid', 'sessions on a task with a date',
  'session extensions that say yes', 'session extensions that say yes_but', 'session extensions that say no'];

// ---------- Phase 7: what Flow says, judged over a walk through the corpus ----------

/** The sounding deliveries, levels and subjects a rule of NUDGE_RULES reads from `c.log`. */
const soundingIn = (log, from, to, keep = () => true) => log.filter((x) => x.at > from && x.at <= to && keep(x)).length;
const subjectKey = (r) => (r.subject_type == null ? null : `${r.subject_type}:${r.subject_id}`);

/**
 * The pure nudge properties (N1–N9, N18; N4, N12 and N13 completed with the words), each judged at
 * one step of the walk in nudge-properties.test.js. c = { seed, label, input (now = the step's
 * moment), plan, obligations, wanted, again (wantedNudges a second time), before, after (rows),
 * decision, redecided (decide on its own result), context, delivered ([{ row, quiet }] this step),
 * log ([{ at, level, kind, subject, key, fact }] sounding deliveries of the seed so far, this step's
 * included), answered (Map key → { verb, at }), silenced (Map subject → until), slipped (Set
 * subject:fact), done (Set of task ids done or deleted), session ({ task_id, until } | null), doable
 * (Set), day ({ from, to }) }
 */
/** A last call whose moment is now but not the only one (review M4): its reason says `now` and not `firm`. */
const notFirmNow = (row) => (row.reason ?? []).some((x) => x.term === 'latest_start' && x.now && x.firm === false);

/**
 * Why the time to leave `w` (wanted at this step of the walk) has its level, from the facts alone:
 * → { level: 2 | 1 | null, near: whether it starts inside an event or a quarter hour after one ends, why }.
 */
function leaveCause(c, w) {
  const QUARTER = 15 * MIN;
  const nearAt = (start, except) => c.input.events.some((x) => x.id !== except && x.title !== 'Time off' && x.start_ts < start && x.end_ts >= start - QUARTER);
  if (w.subject.type === 'task') {
    const block = c.plan.blocks.find((b) => `leave:${b.id}:${b.start_ts}` === w.key);
    const task = c.input.tasks.find((t) => t.id === w.subject.id);
    if ((task?.travel_before_minutes ?? 0) > 0) return { level: 2, near: false, why: 'a pin with a way there' };
    return { level: 1, near: nearAt(block.start_ts, null), why: 'a pin with no way there' };
  }
  const e = c.input.events.find((x) => x.id === w.subject.id);
  const way = (c.input.busy ?? []).some((x) => x.type === 'travel' && x.event_id === e.id && x.end_ts === e.start_ts && x.end_ts > x.start_ts);
  if (way) return { level: 2, near: false, why: 'a way there' };
  const near = nearAt(e.start_ts, e.id);
  if (c.session && c.session.until > w.due_at) return { level: 2, near, why: 'a session holds its time' };
  const after = c.plan.blocks.some((x) => x.start_ts < e.start_ts && x.end_ts >= e.start_ts - QUARTER);
  return { level: after ? 1 : 2, near, why: after ? 'after planned work' : 'after free time' };
}

export const NUDGE_RULES = {
  'N1 the budget: six sounding in an hour, two gentle, eight gentle a day, two a day about one subject, three hours apart, one gentle a pass'(c0) {
    // Over the rows other than follow-ups (Phase 8b: a follow-up has its own budget, N34).
    const c = { ...c0, delivered: c0.delivered.filter((d) => d.row.kind !== 'follow_up'), log: c0.log.filter((x) => x.kind !== 'follow_up') };
    const now = c.input.now;
    const mine = c.delivered.filter((d) => !d.quiet);
    if (!mine.length) return NOT_JUDGED;
    const gentle = (x) => x.level < 2;
    assert.ok(soundingIn(c.log, now - 60 * MIN, now) <= 6, `${c.label}: ${soundingIn(c.log, now - 60 * MIN, now)} sounding in the hour`);
    assert.ok(soundingIn(c.log, now - 60 * MIN, now, gentle) <= 2, `${c.label}: more than two gentle in the hour`);
    assert.ok(c.log.filter((x) => gentle(x) && x.at >= c.day.from && x.at < c.day.to).length <= 8, `${c.label}: more than eight gentle in the day`);
    assert.ok(mine.filter((d) => d.row.level < 2).length <= 1, `${c.label}: two gentle in one pass`);
    for (const { row } of mine.filter((d) => d.row.level < 2)) {
      const s = subjectKey(row);
      if (s === null) continue;
      const about = c.log.filter((x) => gentle(x) && x.subject === s);
      assert.ok(about.filter((x) => x.at >= c.day.from && x.at < c.day.to).length <= 2, `${c.label}: more than two gentle about ${s} in the day`);
      assert.ok(about.filter((x) => x.at > now - 3 * 60 * MIN).length <= 1, `${c.label}: two gentle about ${s} within three hours`);
    }
  },
  'N2 not while it cannot matter: nothing at night but a leave at level 2, nothing gentle (a gentle leave too) in a session, time off or quiet, level 0 never sounds'(c) {
    if (!c.delivered.length) return NOT_JUDGED;
    for (const { row, quiet } of c.delivered) {
      if (c.context.night) assert.ok(row.kind === 'leave' && row.level >= 2, `${c.label}: ${row.key} said at night at level ${row.level}`);
      if (row.level < 2) {
        for (const k of ['session', 'time_off', 'quiet']) assert.equal(c.context[k], null, `${c.label}: ${row.key} said at level ${row.level} in ${k}`);
      }
      if (row.level === 0) assert.equal(quiet, true, `${c.label}: ${row.key} sounded at level 0`);
    }
  },
  'N2 the time to leave is worth saying: an event with a way there, after free time or while a session holds its time at level 2, after planned work at level 1; a pin at level 2 only with a way there, else 1; never for an event or a pin with no way there that starts inside an event or a quarter hour after one ends'(c) {
    const leaves = c.wanted.filter((w) => w.kind === 'leave');
    if (!leaves.length) return NOT_JUDGED;
    for (const w of leaves) {
      const cause = leaveCause(c, w);
      assert.notEqual(cause.near, true, `${c.label}: ${w.key} is said though it starts at another event`);
      assert.equal(w.level, cause.level, `${c.label}: ${w.key} at level ${w.level}, ${cause.why}`);
    }
  },
  'N21 level 2 is earned: each sounding level-2 delivery is a leave with a way there, after free time or in a session, or a pin with a way there, or a last call the planner has not confirmed (review E9) or whose now is not firm (review M4), and a day has at most one per event or pin start or date'(c) {
    const loud = c.delivered.filter((d) => !d.quiet && d.row.level === 2);
    if (!loud.length) return NOT_JUDGED;
    for (const { row } of loud) {
      if (row.kind === 'last_call') {
        assert.ok(row.estimated || notFirmNow(row), `${c.label}: ${row.key} a confirmed last call sounds at level 2`);
        continue;
      }
      assert.equal(row.kind, 'leave', `${c.label}: ${row.key} sounds at level 2`);
      const w = c.wanted.find((x) => x.key === row.key);
      if (!w) continue; // said this pass while no longer wanted is N8's to judge
      const cause = leaveCause(c, w);
      assert.equal(cause.level, 2, `${c.label}: ${row.key} sounds at level 2 though ${cause.why}`);
    }
    const day = c.log.filter((x) => x.level === 2 && x.at >= c.day.from && x.at < c.day.to);
    const starts = new Set(day.map((x) => `${x.subject}:${x.fact}`));
    assert.equal(starts.size, day.length, `${c.label}: ${day.length} level-2 sounds today for ${starts.size} starts`);
  },
  'N3 still possible: at delivery its time has not passed and the owner can act on it'(c) {
    if (!c.delivered.length) return NOT_JUDGED;
    const now = c.input.now;
    const tasks = new Map(c.input.tasks.map((t) => [t.id, t]));
    for (const { row } of c.delivered) {
      assert.ok(now < row.expires_at, `${c.label}: ${row.key} said at or after its time`);
      if (row.subject_type !== 'task') continue;
      assert.ok(!c.done.has(row.subject_id) && tasks.has(row.subject_id), `${c.label}: ${row.key} about a task done or gone`);
      assert.notEqual(c.session?.task_id, row.subject_id, `${c.label}: ${row.key} about the session's task`);
      const task = tasks.get(row.subject_id);
      // A follow-up is about the wait the owner asked about, not the task's date (Phase 8b).
      if (task.deadline_ts != null && row.kind !== 'follow_up') assert.ok(task.deadline_ts > now, `${c.label}: ${row.key} about a date that has passed`);
      if (row.kind === 'leave') assert.ok(Number(row.fact) > now, `${c.label}: ${row.key} after its block started`);
      // A last call names the moment to start by, which may follow a meeting it is due in: it does not wait for the task to be workable.
      if (['up_next', 'start'].includes(row.kind)) assert.ok(c.doable.has(row.subject_id), `${c.label}: ${row.key} about a task that cannot be done now`);
      if (row.kind === 'start' || row.kind === 'last_call') {
        const o = c.obligations.find((x) => x.id === row.subject_id);
        assert.ok(o && (o.state === 'due_to_start' || o.state === 'protected'), `${c.label}: ${row.key} about a date the plan does not meet (${o?.state})`);
      }
    }
  },
  'N4 every row is explained by known terms and its words are made again from its reason, and a second reading of the facts finds the same nudges'(c, { TERMS }) {
    assert.deepEqual(c.again, c.wanted, `${c.label}: wantedNudges twice differ`);
    for (const r of c.after) {
      assert.ok(Array.isArray(r.reason) && r.reason.length > 0, `${c.label}: ${r.key} has no reason`);
      for (const t of r.reason) assert.ok(TERMS.includes(t.term), `${c.label}: ${r.key} has an unknown term ${t.term}`);
      if (r.subject_id != null && !(r.subject_id in c.titles)) continue;
      const again = c.words(r);
      assert.deepEqual([r.title, r.body, r.detail], [again.title, again.body, again.detail], `${c.label}: ${r.key} says other words when made again`);
    }
  },
  'N12 safe text: no title or body holds the title of a task or event'(c) {
    const titles = Object.values(c.titles).filter((t) => t && t.length >= 3).map((t) => t.toLowerCase());
    for (const r of c.after) {
      for (const part of [r.title, r.body]) {
        const text = part.toLowerCase();
        const found = titles.find((t) => text.includes(t));
        assert.equal(found, undefined, `${c.label}: ${r.key} says ‘${found}’ in "${part}"`);
      }
    }
  },
  'N13 words: no listed word, no exclamation mark, nothing longer than its limit, in what is said or said back'(c, { NEVER, LIMITS }) {
    const never = new RegExp(`\\b(?:${NEVER.join('|')})\\b`, 'i');
    const outside = (text) => text.replace(/‘.*’/g, '‘’');
    const texts = [...c.decision.create.map((x) => c.after.find((r) => r.id === x.id)), ...c.decision.move.map((x) => c.after.find((r) => r.id === x.id))]
      .flatMap((r) => [[r.title, LIMITS.title], [r.body, LIMITS.body], [r.detail, LIMITS.detail]]);
    for (const s of c.said) texts.push([s, LIMITS.body]);
    if (!texts.length) return NOT_JUDGED;
    for (const [text, limit] of texts) {
      assert.ok(!never.test(outside(text)) && !text.includes('!'), `${c.label}: "${text}"`);
      assert.ok(text.length <= limit, `${c.label}: "${text}" is ${text.length} long`);
    }
  },
  'N3 a last call is said at its time: once due, it waits for nothing but the night'(c) {
    const now = c.input.now;
    const due = c.after.filter((r) => r.kind === 'last_call' && (r.status === 'pending' || r.status === 'held') && r.due_at <= now && now < r.expires_at);
    if (!due.length) return NOT_JUDGED;
    for (const r of due) assert.ok(r.status === 'held' && r.why === 'night' && c.context.night, `${c.label}: ${r.key} due and ${r.status} (${r.why})`);
  },
  'N5 once: a key is made once and said once, and deciding again on the result changes nothing'(c) {
    for (const [k, v] of Object.entries(c.redecided)) assert.deepEqual(v, [], `${c.label}: deciding again ${k}s ${JSON.stringify(v).slice(0, 200)}`);
    const keys = c.after.map((r) => r.key);
    assert.equal(new Set(keys).size, keys.length, `${c.label}: a key made twice`);
    for (const { row } of c.delivered) assert.ok(!c.before.some((r) => r.key === row.key && r.sent_at != null), `${c.label}: ${row.key} said twice`);
  },
  'N6 a dismissed nudge stays dismissed: no answered key said again, nothing gentle but a leave while silenced, nothing about a date let slip'(c) {
    if (!c.delivered.length && !c.decision.create.length) return NOT_JUDGED;
    const now = c.input.now;
    for (const { row } of c.delivered) {
      assert.ok(!c.answered.has(row.key), `${c.label}: ${row.key} said after it was answered`);
      const s = subjectKey(row);
      // A Not now silences what is below level 3 about its subject, but never the time to leave, nor a last call (review E9).
      if (row.level < 3 && row.kind !== 'leave' && row.kind !== 'last_call') assert.ok(!((c.silenced.get(s) ?? -Infinity) > now), `${c.label}: ${row.key} said while ${s} is silenced`);
    }
    for (const row of [...c.decision.create, ...c.delivered.map((d) => d.row)]) {
      assert.ok(!c.slipped.has(`${subjectKey(row)}:${row.fact}`), `${c.label}: ${row.key} about a date let slip`);
    }
  },
  'N7 a changed fact may speak: what is wanted about a subject let slip at another fact is made'(c) {
    const fresh = c.wanted.filter((w) => w.subject && [...c.slipped].some((s) => s.startsWith(`${w.subject.type}:${w.subject.id}:`)) && !c.slipped.has(`${w.subject.type}:${w.subject.id}:${w.fact}`));
    if (!fresh.length) return NOT_JUDGED;
    for (const w of fresh) assert.ok(c.after.some((r) => r.key === w.key), `${c.label}: ${w.key} not made after its date changed`);
  },
  'N8 obsolete means gone: a row no longer wanted is withdrawn or resolved in that pass, and a moved block is announced at its new time'(c) {
    const wanted = new Set(c.wanted.map((w) => w.key));
    const gone = c.before.filter((r) => ['pending', 'held', 'sent'].includes(r.status) && !wanted.has(r.key));
    if (!gone.length) return NOT_JUDGED;
    const after = new Map(c.after.map((r) => [r.id, r]));
    for (const r of gone) {
      const now = after.get(r.id);
      const expected = c.input.now >= r.expires_at ? ['expired'] : r.status === 'sent' ? ['resolved'] : ['withdrawn'];
      assert.ok(expected.includes(now.status), `${c.label}: ${r.key} is ${now.status} when it is no longer wanted`);
      if (r.kind === 'up_next') {
        for (const w of c.wanted.filter((x) => x.kind === 'up_next' && x.subject.id === r.subject_id && !c.slipped.has(`task:${x.subject.id}:${x.fact}`))) assert.ok(c.after.some((x) => x.key === w.key), `${c.label}: ${w.key} not made when ${r.key} went`);
      }
    }
  },
  'N9 levels follow what is at stake, and for one date a start, a last call and an at-risk sound at most once each'(c) {
    const tasks = new Map(c.input.tasks.map((t) => [t.id, t]));
    // A follow-up is level 1 whatever the date: the owner asked for it (Phase 8b; N33).
    for (const r of c.after.filter((x) => x.subject_type === 'task' && x.kind !== 'leave' && x.kind !== 'follow_up' && ['pending', 'held'].includes(x.status))) {
      const t = tasks.get(r.subject_id);
      if (!t) continue;
      if (t.deadline_ts == null) assert.equal(r.level, 0, `${c.label}: ${r.key} above 0 for a task without a date`);
      else if (t.deadline_kind !== 'hard') assert.ok(r.level <= 1, `${c.label}: ${r.key} above 1 for a soft date`);
    }
    for (const r of c.after) {
      // Level 3 is a fixed date at stake: its confirmed last call or its at-risk; a last call said as
      // "about" is at 2 (review E9), and so is a now that is only the surest moment (review M4).
      if (r.level === 3) assert.ok(r.kind === 'at_risk' || r.kind === 'last_call', `${c.label}: ${r.key} at level 3`);
      if (r.kind === 'last_call') assert.equal(r.level, r.estimated || notFirmNow(r) ? 2 : 3, `${c.label}: ${r.key} a last call at level ${r.level}, estimated ${r.estimated}`);
    }
    // A start and a last call about one date are never said within a quarter hour of each other.
    for (const x of c.log.filter((y) => y.kind === 'start' && y.at === c.input.now)) {
      for (const y of c.log.filter((z) => z.kind === 'last_call' && z.subject === x.subject && z.fact === x.fact)) assert.ok(Math.abs(y.at - x.at) >= 15 * MIN, `${c.label}: a start and a last call about ${x.subject} ${Math.abs(y.at - x.at) / MIN} minutes apart`);
    }
    for (const x of c.log.filter((y) => y.kind === 'last_call' && y.at === c.input.now)) {
      for (const y of c.log.filter((z) => z.kind === 'start' && z.subject === x.subject && z.fact === x.fact)) assert.ok(Math.abs(y.at - x.at) >= 15 * MIN, `${c.label}: a start and a last call about ${x.subject} ${Math.abs(y.at - x.at) / MIN} minutes apart`);
    }
    const seen = new Set();
    for (const x of c.log) {
      if (!['start', 'last_call', 'at_risk'].includes(x.kind)) continue;
      const k = `${x.kind}:${x.subject}:${x.fact}`;
      assert.ok(!seen.has(k), `${c.label}: two sounding ${k}`);
      seen.add(k);
    }
  },
  'N33 a follow-up is said once, at its time or after, and only for a wait that holds; no follow-up for a task never given a time'(c) {
    const rows = c.after.filter((r) => r.kind === 'follow_up');
    if (!rows.length) return NOT_JUDGED;
    const now = c.input.now;
    const holds = (r) => c.input.tasks.some((t) => t.id === r.subject_id) && !c.done.has(r.subject_id)
      && c.waits.some((w) => w.task_id === r.subject_id && w.on != null && String(w.follow_up_ts) === r.fact);
    for (const r of rows) {
      assert.ok(c.everWaited.has(r.subject_id), `${c.label}: ${r.key} for a task never given a follow-up time`);
      assert.equal(r.level, 1, `${c.label}: ${r.key} at level ${r.level}`);
      // After the pass, a row that may still be said names a wait that holds.
      if (['pending', 'held', 'sent'].includes(r.status) && now < r.expires_at) assert.ok(holds(r), `${c.label}: ${r.key} is ${r.status} for a wait that no longer holds`);
    }
    for (const { row } of c.delivered.filter((d) => d.row.kind === 'follow_up')) {
      assert.ok(now >= Number(row.fact) && now < row.expires_at, `${c.label}: ${row.key} said at ${now}, outside its time`);
      assert.ok(holds(row), `${c.label}: ${row.key} said for a wait that no longer holds`);
      // Once per task and time given, whatever the key: in what sounded, and in what was said before this pass.
      const same = (x) => x.kind === 'follow_up' && x.fact === row.fact;
      assert.ok(c.log.filter((x) => same(x) && x.subject === subjectKey(row)).length <= 1, `${c.label}: ${row.key} sounded twice`);
      assert.ok(!c.before.some((r) => same(r) && r.subject_id === row.subject_id && r.sent_at != null), `${c.label}: ${row.key} said twice`);
    }
  },
  'N34 a follow-up costs nothing else its sound: without the follow-ups every other row is as it is; at most one sounds a pass and FOLLOW_UP.perDay a day, never where a context holds it'(c) {
    const isUp = (x) => x.kind === 'follow_up';
    if (!c.wanted.some(isUp) && !c.before.some(isUp)) return NOT_JUDGED;
    let n = 0;
    const without = decide(c.wanted.filter((w) => !isUp(w)), c.before.filter((r) => !isUp(r)), c.context, c.input.now, { armed: c.armed, doable: c.doable, day: c.day, makeId: () => `twin${++n}` });
    const fields = (r) => [r.status, r.due_at, r.level, Boolean(r.quiet), r.sent_at ?? null];
    const others = (rows) => Object.fromEntries(rows.filter((r) => !isUp(r)).map((r) => [r.key, fields(r)]));
    assert.deepEqual(others(applyDecision(c.before.filter((r) => !isUp(r)), without, c.input.now)), others(c.after), `${c.label}: the follow-ups changed another row`);
    const loud = c.delivered.filter((d) => isUp(d.row) && !d.quiet);
    assert.ok(loud.length <= 1, `${c.label}: ${loud.length} follow-ups sounded in one pass`);
    for (const { row } of loud) assert.equal(passes(row, c.context), null, `${c.label}: ${row.key} sounded where a context holds it`);
    const today = c.log.filter((x) => isUp(x) && x.at >= c.day.from && x.at < c.day.to);
    assert.ok(today.length <= FOLLOW_UP.perDay, `${c.label}: ${today.length} follow-ups sounded in the owner's day`);
  },
  'N22 the phone is not told to ring while the task cannot be worked on: no up-next or start is predicted at a moment its task is not workable'(c) {
    const judged = c.waiting.filter((r) => HELD_UNWORKABLE.has(r.kind) && c.predicted.get(r.id));
    if (!judged.length) return NOT_JUDGED;
    for (const r of judged) {
      const { at } = c.predicted.get(r.id);
      const task = c.input.tasks.find((t) => t.id === r.subject_id);
      assert.ok(task && workableAt(c.input, c.plan, task, at), `${c.label}: ${r.key} predicted at ${at}, when its task cannot be worked on`);
    }
  },
  'N23 what is predicted is what is said: with nothing changed, each leave, last call and at-risk is delivered at its predicted time, sounding as predicted, and one predicted none is not delivered'(c) {
    if (!c.frozen?.judged) return NOT_JUDGED;
    assert.deepEqual(c.frozen.failures, [], `${c.frozen.failures.length} of ${c.frozen.judged} predictions broken: ${c.frozen.failures.join("; ")}`);
  },
  'N23 no alarm rings in the night for what the night holds: every predicted time of a row other than a leave at level 2 or more is outside the night'(c) {
    // Independent of contextOf and passes: the night is the walk's sleep intervals, and only a leave at
    // level 2 or more is said in it (src/nudges.js passes; added by the review of 7b).
    const night = c.night ?? [];
    const judged = c.waiting.filter((r) => c.predicted.get(r.id) && !(r.kind === 'leave' && r.level >= 2));
    if (!night.length || !judged.length) return NOT_JUDGED;
    for (const r of judged) {
      const { at } = c.predicted.get(r.id);
      const inside = night.find((x) => x.start_ts <= at && at < x.end_ts);
      assert.equal(inside, undefined, `${c.label}: ${r.key} (${r.kind}, level ${r.level}) predicted at ${at}, inside the night ${JSON.stringify(inside)}`);
    }
  },
  'N19 not going, not announced: no leave for an event marked free or declined, and removing such events changes no other leave\'s level'(c) {
    // Every fourth event of the step taken as one the owner does not attend (the walk's own rows are
    // left as they are, so every other rule is judged on the cases it was judged on before).
    const others = c.input.events.filter((e) => e.title !== 'Time off');
    const unattended = new Set(others.filter((_, i) => i % 4 === 1).map((e) => e.id));
    if (!unattended.size || !c.wanted.some((w) => w.kind === 'leave' && w.subject.type === 'event')) return NOT_JUDGED;
    const leaves = (input, extra) => new Map(wantedNudges({ input, plan: c.plan, obligations: [], unknowns: [], lead: 5 * MIN, session: c.session, resting: {}, ...extra })
      .filter((w) => w.kind === 'leave' && w.subject.type === 'event').map((w) => [w.subject.id, w.level]));
    const marked = leaves(c.input, { unattended });
    for (const id of unattended) assert.ok(!marked.has(id), `${c.label}: a leave for ${id}, which the owner is not going to`);
    const removed = leaves({ ...c.input, events: c.input.events.filter((e) => !unattended.has(e.id)) });
    assert.deepEqual([...marked].sort(), [...removed].sort(), `${c.label}: removing what the owner is not going to changes another leave`);
  },
  'N18 a last call said without "about" is true: the plan from now meets the date, and with the task not startable before a step after its latest start it does not; a now at level 3 holds with the rest of the plan let go (review M4)'(c, { plan: planFn }) {
    const calls = c.wanted.filter((w) => w.kind === 'last_call' && !w.estimated);
    if (!calls.length) return NOT_JUDGED;
    for (const w of calls) {
      const task = c.input.tasks.find((t) => t.id === w.subject.id);
      const latest = w.reason.find((x) => x.term === 'latest_start');
      // The plan from now meets the date as the planner counts it (Phase 13 L1): a block in progress
      // from its start or the last report, against the whole work left, exact to the millisecond.
      assert.ok(planCoversLeft(task, c.plan.blocks, c.input.now), `${c.label}: ${w.key}: the plan from now does not meet the date`);
      // Not started before `from`: its own blocks before then are let go, and so is what a block of it
      // running now did (as obligationsOf's checks judge a start that is not now).
      const minutesFrom = (from) => minutesBefore(planFn({
        ...c.input, tasks: c.input.tasks.map((t) => (t.id === task.id ? { ...t, earliest_start_ts: Math.max(t.earliest_start_ts ?? from, from) } : t)),
        previous: c.plan.blocks.filter((b) => b.task_id !== task.id || b.start_ts >= from), options: false,
      }).blocks.filter((b) => b.task_id === task.id), task.deadline_ts, c.input.now);
      const left = task.duration_minutes - (task.done_minutes ?? 0);
      // E1: a moment confirmed later than the quick check's is never later than the truth: from it the
      // date is met. Only now keeps it (`now`): from its moment, the first grid step after now, it is not.
      if (!latest.now) assert.ok(minutesFrom(latest.at) >= left, `${c.label}: ${w.key}: not startable until its latest start, the date is not met`);
      const later = latest.now ? latest.at : latest.at + GRID_MS;
      assert.ok(minutesFrom(later) < left, `${c.label}: ${w.key}: not startable until ${latest.now ? 'the first step after now' : 'a step after its latest start'}, the date is still met`);
      assert.ok(w.due_at <= (latest.now ? c.input.now : Math.max(c.input.now, latest.at - 15 * MIN)), `${c.label}: ${w.key}: due after its moment`);
      // Review M4: "any later and it does not fit" (now, level 3) only when, from the first step after
      // now, the date is not met even with the other tasks' blocks let go (but for pins and what has
      // begun); a now that is only the surest moment is level 2.
      if (latest.now) {
        assert.equal(w.level, latest.firm === true ? 3 : 2, `${c.label}: ${w.key}: a now last call's level does not follow its firmness`);
        if (latest.firm === true) {
          const released = minutesBefore(planFn({
            ...c.input, tasks: c.input.tasks.map((t) => (t.id === task.id ? { ...t, earliest_start_ts: Math.max(t.earliest_start_ts ?? latest.at, latest.at) } : t)),
            previous: c.plan.blocks.filter((b) => (b.task_id === task.id ? b.start_ts >= latest.at : b.locked || b.start_ts < c.input.now)), options: false,
          }).blocks.filter((b) => b.task_id === task.id), task.deadline_ts, c.input.now);
          assert.ok(released < left, `${c.label}: ${w.key}: said that nothing later fits, yet with the rest of the plan let go it fits from the first step after now`);
        }
      }
    }
  },
};
