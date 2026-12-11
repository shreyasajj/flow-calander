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
export function scenario(seed, { tasks: taskCount, events: eventCount, horizonDays = 7, with: fields = {}, day } = {}) {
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

  const input = { seed, tasks, events, settings, now };
  return day ? { ...input, ...dayShape(seed, input, day) } : input;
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
const dateName = (t) => `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;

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
  const work = today.filter((w) => w.area === 'work' && !w.discretionary);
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
  const busy = [...sleep, ...commute, ...travel].sort((a, b) => a.start_ts - b.start_ts || a.end_ts - b.end_ts);
  return { model, windows, busy, now, nowKind, sleep: withSleep ? { bedtime, minutes: sleepMinutes } : null };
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
