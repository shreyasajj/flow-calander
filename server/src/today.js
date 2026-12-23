// Today, the obligations, and what is not known: read from the planner's input and the stored plan
// in one go, at one `now`. Takes `db` and `now`; never imports ./db.js; writes nothing and never runs
// the planner (docs/SCHEDULING.md §9, docs/API.md "Today").
import { readEnergy } from './energy-store.js';
import { planInput } from './scheduler.js';
import { readPlan, getKv, setKv } from './plan-store.js';
import { NOT_GOING_SQL } from './attendance.js';
import { profileValues } from './profile.js';
import { dayOf, daySpan } from './day-windows.js';
import { FREEZE_MINUTES, areaLists, horizonEndOf, mergeIntervals, planSchedule, localAt } from './plan.js';
import { isHard, timeBefore, leftOf, countedFrom } from './plan-issues.js';
import { obligationsOf, leftAt, windowsOf, minus } from './obligations.js';
import { freedomOf, boundaries, breakAt, travelBefore, eventTravel } from './freedom.js';
import { nextAction, easyNow } from './next-action.js';
import { readUpkeep } from './upkeep-store.js';
import { briefLine } from './upkeep.js';
import { briefingOf, dayClearWords } from './briefing.js';
import { uncounted } from './journal.js';
import { readResume, waitingView, listProjects } from './projects-store.js';
import { marginsFor, readLearned } from './learning-store.js';
import { weekOf, WEEK_HOURS } from './week.js';
import { MIN_OBSERVED, learnedWords, shortWords } from './learning.js';
import { isPlace } from './places.js';
import { waysNow } from './places-store.js';

const MIN = 60 * 1000;
const covers = (x, at) => x.start_ts <= at && at < x.end_ts;

/**
 * What Flow does not know, so that every answer is an estimate while it is missing: captures not
 * yet sorted, tasks and events still open in the inbox, calendars whose last sync failed, a plan
 * that could not be made (or none yet). → [{ type, count?, sources? }]
 */
export function unknownsOf(db) {
  const out = [];
  const pending = db.prepare("SELECT COUNT(*) AS n FROM captures WHERE kind = 'capture' AND status != 'processed'").get().n;
  if (pending) out.push({ type: 'captures_pending', count: pending });
  const open = db.prepare("SELECT COUNT(*) AS n FROM capture_items WHERE kind IN ('task', 'event') AND status = 'open'").get().n;
  if (open) out.push({ type: 'inbox_open', count: open });
  const failed = db.prepare('SELECT name FROM calendar_sources WHERE last_error IS NOT NULL ORDER BY name').all().map((r) => r.name);
  if (failed.length) out.push({ type: 'calendar_failed', sources: failed });
  if (getKv(db, 'plan_dirty') !== undefined || !db.prepare('SELECT 1 FROM plans LIMIT 1').get()) out.push({ type: 'plan_stale' });
  return out;
}

/**
 * How many what-if plans a reading may make to check the starts it says (obligationsOf): Today and
 * the answers built on it check the nearest dates and confirm the first row it shows; the list of
 * obligations checks more and confirms what it can. Any start left unchecked is said as "about".
 */
export const TODAY_CHECKS = { checks: 40, wholePlans: 1, confirm: 1 };
export const LIST_CHECKS = { checks: 400, wholePlans: 8 };

/** A learned row as an obligation carries it: the stored evidence, its sentence and the short form shown under the row. */
const learnedOf = (row, when) => ({ scope: row.scope, key: row.key, name: row.name, percent: row.percent, observed: row.observed, median_x100: row.median_x100, changed_at: row.changed_at,
  said: learnedWords(row, when), short: shortWords(row) });

/**
 * The next action's reason, with what was learned said directly after "should have been started"
 * when the task's start came from a learned margin (Phase 11).
 */
function withLearned(action, obligations) {
  const learned = action.task_id ? obligations.find((o) => o.id === action.task_id)?.margin_learned : undefined;
  const at = action.reason?.findIndex((r) => r.term === 'past_recommended_start') ?? -1;
  if (!learned || at < 0) return action;
  const term = { term: 'learned_margin', scope: learned.scope, name: learned.name, percent: learned.percent, said: learned.said };
  return { ...action, reason: [...action.reason.slice(0, at + 1), term, ...action.reason.slice(at + 1)] };
}

/** The input, the plan and what is read from them, at `now`: what Today reads, and what the nudge rule reads (nudge-store.js). */
export function readFacts(db, now, deps, checks = TODAY_CHECKS) {
  const input = planInput(db, now, deps);
  const plan = readPlan(db);
  const profile = profileValues(db);
  // Phase 11: each dated task's margin is the stated one, or more where finished work of its project
  // or kind has run over (learning-store.js marginsFor). A row says the margin it used, and carries
  // what was learned only where the larger margin was used and moved its start earlier (review H2).
  const margins = marginsFor(db, profile);
  const tasks = new Map(input.tasks.map((t) => [t.id, t]));
  const obligations = obligationsOf(input, plan, { marginPercent: profile.margin, marginFor: margins.marginFor, ...checks }).map(({ margin_learned: decided, ...o }) => {
    if (!decided) return { ...o, margin_percent: profile.margin };
    const { percent, learned } = margins.of(tasks.get(o.id));
    return { ...o, margin_percent: percent, margin_learned: learnedOf(learned, { rollover: profile.rollover, now }) };
  });
  const unknowns = unknownsOf(db);
  // Phase 10: a tired day changes what is recommended, never the plan (next-action.js).
  const energy = { low: readEnergy(db, now).low, small: profile.smallTask };
  return { input, plan, profile, obligations, unknowns, energy, status: unknowns.length ? 'estimated' : 'confirmed' };
}

/**
 * The end of the owner's day: tonight's bedtime with day shape on (in the night: now, even after the
 * rollover inside last night, since nothing is free while asleep; tonightOf looks past that night to
 * the evening ahead), else the rollover.
 */
export function dayEndOf(input, profile) {
  const nights = (input.busy ?? []).filter((x) => x.type === 'sleep');
  if (nights.some((x) => covers(x, input.now))) return input.now;
  const bedtime = nights.filter((x) => x.start_ts > input.now).sort((a, b) => a.start_ts - b.start_ts)[0];
  return bedtime?.start_ts ?? daySpan(dayOf(input.now, profile.rollover), profile.rollover).to;
}

/** What covers now: an event, travel, a break, a planned block, or null. */
function currentOf(input, plan) {
  const { now } = input;
  const event = input.events.filter((e) => covers(e, now)).sort((a, b) => b.end_ts - a.end_ts)[0];
  if (event) return { kind: 'event', id: event.id, title: event.title, start_ts: event.start_ts, end_ts: event.end_ts };
  const way = travelBefore(input, plan, now);
  if (way) {
    const id = way.event_id ?? way.task_id ?? null;
    const title = way.event_id ? input.events.find((e) => e.id === way.event_id)?.title ?? null : input.tasks.find((t) => t.id === way.task_id)?.title ?? null;
    return { kind: 'travel', id, title, start_ts: way.start_ts, end_ts: way.end_ts };
  }
  const rest = breakAt(plan, now);
  if (rest) return { kind: 'break', start_ts: rest.start_ts, end_ts: rest.end_ts };
  const block = plan.blocks.find((b) => covers(b, now));
  if (!block) return null;
  const task = input.tasks.find((t) => t.id === block.task_id);
  return { kind: 'task', id: block.task_id, block_id: block.id, title: task?.title ?? null, start_ts: block.start_ts, end_ts: block.end_ts };
}

/** The first block of the plan that starts after now: { block_id, task_id, title, start_ts, end_ts }, or null. */
function nextBlockOf(input, plan) {
  const block = plan.blocks.filter((b) => b.start_ts > input.now).sort((a, b) => a.start_ts - b.start_ts || (a.id < b.id ? -1 : 1))[0];
  if (!block) return null;
  return { block_id: block.id, task_id: block.task_id, title: input.tasks.find((t) => t.id === block.task_id)?.title ?? null, start_ts: block.start_ts, end_ts: block.end_ts };
}

/**
 * More work than time, or deadlines the plan misses. Per area: the work left of its open tasks, and
 * the free minutes of its area list to the horizon less events and busy time (with day shape on,
 * personal time at each day's target). → null, or { work: { needed_minutes, available_minutes },
 * personal: { … }, at_risk (deadline issues), unplanned_minutes (no_room_in_horizon shortfalls) }
 */
function overloadOf(input, plan) {
  const { now } = input;
  const horizon = horizonEndOf(input.settings, now);
  const areas = areaLists(windowsOf(input));
  const taken = mergeIntervals([...input.events, ...(input.busy ?? [])].map((x) => [x.start_ts, x.end_ts]));
  const free = (area) => minus(areas[area].map(([s, e]) => [Math.max(s, now), Math.min(e, horizon)]).filter(([s, e]) => s < e), taken);
  const minutes = (list) => Math.floor(list.reduce((sum, [s, e]) => sum + e - s, 0) / MIN);
  const days = input.days ?? [];
  // Personal time at each day's target: the share of it a day may plan.
  const atTarget = (list) => (days.length ? Math.floor(days.reduce((sum, d) => sum + (minutes(list.map(([s, e]) => [Math.max(s, d.from), Math.min(e, d.to)]).filter(([s, e]) => s < e)) * d.percent) / 100, 0)) : minutes(list));
  const needed = (area) => Math.ceil(input.tasks.filter((t) => (t.category === 'personal' ? 'personal' : 'work') === area).reduce((sum, t) => sum + leftAt(t, plan, now), 0) / MIN);
  const work = { needed_minutes: needed('work'), available_minutes: minutes(free('work')) };
  const personal = { needed_minutes: needed('personal'), available_minutes: atTarget(free('personal')) };
  const atRisk = plan.issues.filter((i) => i.kind === 'hard_deadline_miss' || i.kind === 'window_too_small').length;
  const over = [work, personal].some((a) => a.needed_minutes > a.available_minutes);
  if (!over && !atRisk) return null;
  const unplanned = plan.issues.filter((i) => i.kind === 'no_room_in_horizon').reduce((sum, i) => sum + (i.shortfall_minutes ?? 0), 0);
  return { work, personal, at_risk: atRisk, unplanned_minutes: unplanned };
}

/**
 * The body of GET /api/today: now, the day, whether the answer is confirmed or an estimate (and
 * why), what covers now, the one next action, freedom, the next transition and commitment, the first
 * three obligations, overload, until when blocks are firm, and the zone the plan is made in.
 * deps = { getSettings(), makeId() } (as planInput)
 */
export function readToday(db, now, deps) {
  const today = todayOf(readFacts(db, now, deps), now);
  // `zone`: the zone the plan is made in, so a client says every time on its clock (null: unset).
  // 8a: the next action carries where its task was left (`resume`, absent when nothing was noted),
  // and `projects` how many are active against the limit (two reads; the resume is two indexed rows).
  // 8b: and what it waits on (`waiting`, absent when nothing waits: a dated task that waits is still recommended).
  const resume = today.next_action?.task_id ? readResume(db, now, { taskId: today.next_action.task_id }) : null;
  const waiting = today.next_action?.task_id ? waitingView(db, today.next_action.task_id) : null;
  return {
    ...today,
    next_commitment: whereOf(db, today.next_commitment),
    next_action: resume || waiting ? { ...today.next_action, ...(resume ? { resume } : {}), ...(waiting ? { waiting } : {}) } : today.next_action,
    projects: { active: db.prepare("SELECT COUNT(*) AS n FROM projects WHERE status = 'active'").get().n, limit: profileValues(db).projects.limit },
    zone: deps.getSettings().timeZone ?? null,
    // Phase 10: what is due at home (null while nothing is kept up), and how the day feels.
    upkeep: readUpkeep(db, now),
    energy: readEnergy(db, now),
  };
}

/**
 * Phase 12a: the next commitment with where it is (`location`, only a place, while places are kept),
 * its way there (`way`: { minutes, from, label }, minutes as the time to leave was worked out from the
 * busy travel) and `way_unknown` when its place has no number and none was stated.
 */
function whereOf(db, commitment) {
  if (!commitment) return commitment;
  const event = db.prepare('SELECT location FROM events WHERE id = ?').get(commitment.id);
  const way = waysNow(db).get(commitment.id);
  const shown = profileValues(db).places.enabled && isPlace(event.location);
  return {
    ...commitment,
    ...(shown ? { location: event.location } : {}),
    way: { minutes: Math.round((commitment.start_ts - commitment.leave_at) / MIN), from: way.from, label: way.label },
    ...(shown && !way.known ? { way_unknown: true } : {}),
  };
}

/**
 * Phase 10, "I want something easy": at most two light tasks that can be done now, in the order of
 * the ties (next-action.js easyNow); `home`: in own time, the line at home when something is due
 * there (upkeep.js briefLine), else null; `free_until`: with nothing light and the time free, until
 * when, else null. Reads only. → { tasks: [{ id, title, minutes }], home, free_until }
 */
export function readEasy(db, now, deps) {
  const { input, plan, profile, obligations, energy } = readFacts(db, now, deps);
  const tasks = easyNow(input, plan, obligations, energy).slice(0, 2);
  const freedom = freedomOf(input, plan, obligations, { dayEnd: dayEndOf(input, profile) });
  const home = freedom.context === 'own_time' ? briefLine(readUpkeep(db, now)) : null;
  return { tasks, home, free_until: !tasks.length && freedom.free ? freedom.until : null };
}

/** readToday from what `read` gave. */
function todayOf({ input, plan, profile, obligations, unknowns, energy, status }, now) {
  const freedom = freedomOf(input, plan, obligations, { dayEnd: dayEndOf(input, profile) });
  const event = input.events.filter((e) => e.start_ts > now).sort((a, b) => a.start_ts - b.start_ts || (a.id < b.id ? -1 : 1))[0];
  const transition = boundaries(input, plan, obligations)[0];
  return {
    now,
    day: dayOf(now, profile.rollover),
    status,
    unknowns,
    current: currentOf(input, plan),
    next_action: withLearned(nextAction(input, plan, obligations, freedom, energy), obligations),
    freedom,
    next_transition: transition ? { title: null, leave: false, ...transition } : null,
    next_block: nextBlockOf(input, plan),
    next_commitment: event ? { type: 'event', id: event.id, title: event.title, start_ts: event.start_ts, leave_at: event.start_ts - eventTravel(input, event) } : null,
    obligations: obligations.slice(0, 3),
    overload: overloadOf(input, plan),
    firm_until: now + FREEZE_MINUTES * MIN,
  };
}

/** The body of GET /api/obligations: { now, status, unknowns, obligations } with every obligation. */
export function readObligations(db, now, deps) {
  const { obligations, unknowns, status } = readFacts(db, now, deps, LIST_CHECKS);
  return { now, status, unknowns, obligations };
}

// ---------- "could I take this time off?" (docs/SCHEDULING.md §9) ----------

/** At most this many things moved are named. */
const MOVED_LISTED = 5;
const STEP = 15 * MIN;
const overlap = (x, from, to) => Math.max(0, Math.min(x.end_ts, to) - Math.max(x.start_ts, from));

/**
 * The plan the next replan would make, with a trial when given: `{ span: { from, to } }` taken as an
 * event, or `{ session }` (a running session with a later until); the stored blocks as `previous`
 * (positions are kept as in any replan), no options tried. → the planner's result
 */
function replanOf(input, plan, trial) {
  return planSchedule({
    ...input,
    ...(trial?.span ? { events: [...input.events, { id: 'check', title: 'Time off', start_ts: trial.span.from, end_ts: trial.span.to }] } : {}),
    ...(trial?.session ? { session: trial.session } : {}),
    previous: plan.blocks,
    ...(input.shape ? { previousShape: plan.shape, previousRelaxed: plan.relaxed, past: plan.past ?? input.past } : {}),
    options: false,
  });
}

/**
 * What a task with a date falls short of it in `blocks`, in ms, as the planner counts it: what is
 * left less its blocks before the date since work was last reported (a block in progress counts
 * from its start, so time off that stops it loses what the plan had counted as done).
 */
const shortIn = (task, blocks, now) => Math.max(0, leftOf(task) - timeBefore(blocks.filter((b) => b.task_id === task.id), task.deadline_ts, countedFrom(task, now)));

/**
 * A trial (replanOf: time off, or a session held longer) against `base` (the replan without it):
 * the tasks with a date inside the horizon that fall shorter of it (`late`), the minutes `base`
 * plans that the trial does not (`unplanned_minutes`), and the verdict: `no` when a hard date is
 * shorter, `yes_but` when only a soft date is or minutes are lost, else `yes`.
 */
function judge(input, plan, base, change) {
  const { now } = input;
  const trial = replanOf(input, plan, change);
  const horizon = horizonEndOf(input.settings, now);
  const late = [];
  let unplanned = 0;
  for (const task of input.tasks) {
    const own = (blocks) => blocks.filter((b) => b.task_id === task.id).reduce((sum, b) => sum + overlap(b, now, Infinity), 0);
    unplanned += Math.max(0, own(base.blocks) - own(trial.blocks));
    // A session held longer is not late against itself when the owner asks (time past its own date is
    // their choice); going on by itself (`own`) counts its own date too.
    if (task.deadline_ts == null || task.deadline_ts <= now || task.deadline_ts > horizon || (task.id === change.session?.task_id && !change.own)) continue;
    const after = shortIn(task, trial.blocks, now);
    if (after > shortIn(task, base.blocks, now)) late.push({ task_id: task.id, title: task.title, deadline_ts: task.deadline_ts, deadline_kind: isHard(task) ? 'hard' : 'soft', short_minutes: Math.ceil(after / MIN) });
  }
  late.sort((a, b) => (a.deadline_kind === b.deadline_kind ? 0 : a.deadline_kind === 'hard' ? -1 : 1) || a.deadline_ts - b.deadline_ts || (a.task_id < b.task_id ? -1 : 1));
  const unplannedMinutes = Math.floor(unplanned / MIN);
  const verdict = late.some((x) => x.deadline_kind === 'hard') ? 'no' : late.length || unplannedMinutes ? 'yes_but' : 'yes';
  return { verdict, trial, late, unplanned_minutes: unplannedMinutes };
}

/** The most stretches tried downward from the span asked before halving (checkSpan `largest`). */
export const LARGEST_DOWN = 2;

/**
 * Pure core of "could I take this time off?": plan `input` again with [from, to) taken (an event
 * `{ id: 'check', title: 'Time off' }`, options: false) and compare with the plan the same replan
 * makes without it (`base`: the stored plan itself when it is fresh; one made earlier may have
 * drifted, and that drift is not the span's doing). `moved`: the tasks whose blocks in the span are
 * not where they were, largest first (at most five; `moved_count` says how many), each with where it
 * goes next (`to_ts`, null when nowhere) and whether that is a later day (by `rollover`, minutes
 * after midnight). `pinned_inside`: pinned blocks in the span, which stay. `largest`, only with `no`:
 * a stretch from `from`, on the 15-minute grid, that is not a `no` while fifteen minutes more is;
 * `exact` when every longer one up to the span asked was tried and is a `no` (searched downward,
 * LARGEST_DOWN trials, then halving), null when none was found. Reads no clock, writes nothing, changes
 * neither argument.
 * → { verdict, span: { from, to }, moved, moved_count, late, unplanned_minutes, pinned_inside, largest }
 */
export function checkSpan(input, plan, { from, to, rollover = 0 }) {
  const base = replanOf(input, plan, null);
  const { verdict, trial, late, unplanned_minutes } = judge(input, plan, base, { span: { from, to } });
  const tasks = new Map(input.tasks.map((t) => [t.id, t]));
  const inside = base.blocks.filter((b) => overlap(b, Math.max(from, input.now), to) > 0);
  const dayEnd = daySpan(dayOf(from, rollover), rollover).to;
  const moved = movedBetween(base.blocks, trial.blocks, tasks, { from: Math.max(from, input.now), to, next: to, dayEnd });
  const pinned = inside.filter((b) => b.locked).map((b) => ({ block_id: b.id, task_id: b.task_id, title: tasks.get(b.task_id).title, start_ts: b.start_ts, end_ts: b.end_ts }));
  let largest = null;
  if (verdict === 'no') {
    // Downward from the span asked, a quarter hour at a time, at most LARGEST_DOWN trials: the first
    // that is not a no is the largest (every longer one was tried), `exact`. The planner is not
    // monotone (a shorter stretch can be a no where a longer one is not), so past those trials a
    // halving finds a stretch that fits, with fifteen minutes more a no, but not that it is the
    // largest: `exact: false`.
    const n = Math.ceil((to - from) / STEP);
    const fits = (k) => judge(input, plan, base, { span: { from, to: from + k * STEP } }).verdict !== 'no';
    const stretch = (k, exact) => ({ from, to: from + k * STEP, minutes: k * 15, exact });
    const last = Math.max(1, n - LARGEST_DOWN);
    for (let k = n - 1; k >= last && !largest; k--) if (fits(k)) largest = stretch(k, true);
    if (!largest && last > 1) {
      // Invariant: `lo` steps is not a no (0 trivially), `hi` steps is a no.
      let lo = 0;
      let hi = last;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (fits(mid)) lo = mid;
        else hi = mid;
      }
      if (lo > 0) largest = stretch(lo, false);
    }
  }
  return { verdict, span: { from, to }, moved: moved.slice(0, MOVED_LISTED), moved_count: moved.length, late, unplanned_minutes, pinned_inside: pinned, largest };
}

/**
 * The tasks whose unpinned blocks of `before` in [from, to) are not where they were in `after` (same
 * id and times), largest first: each with the minutes of it that moved, where it goes next (its first
 * block of `after` from `next` on that `before` did not have; `to_ts` null when none) and whether that
 * is on a later day (from `dayEnd`). Pure. tasks = Map(id → task)
 * → [{ task_id, title, minutes, to_ts, later_day }]
 */
export function movedBetween(before, after, tasks, { from, to, next, dayEnd }) {
  const key = (b) => `${b.id}|${b.start_ts}|${b.end_ts}`;
  const stays = new Set(after.map(key));
  const was = new Set(before.map(key));
  const byTask = new Map();
  for (const b of before.filter((x) => !x.locked && !stays.has(key(x)) && overlap(x, from, to) > 0)) byTask.set(b.task_id, (byTask.get(b.task_id) ?? 0) + overlap(b, from, to));
  return [...byTask].map(([id, ms]) => {
    const first = after.filter((b) => b.task_id === id && b.start_ts >= next && !was.has(key(b))).sort((a, b) => a.start_ts - b.start_ts)[0];
    return { task_id: id, title: tasks.get(id)?.title ?? null, minutes: Math.round(ms / MIN), to_ts: first?.start_ts ?? null, later_day: first ? first.start_ts >= dayEnd : false };
  }).sort((a, b) => b.minutes - a.minutes || (a.task_id < b.task_id ? -1 : 1));
}

/**
 * Could the running session (input.session) go on `minutes` longer? Pure; plans in memory with
 * options off. The extra time is work on the session's own task, so the two plans compared are the
 * next replan with the session as it is and the same with its until later (never the time as an
 * event: that would call a session late against itself). `stop`: the first moment after until that
 * is not the owner's to move (focus-sessions.js firstStop), or null; inside the extension it is a
 * `no`, and `largest` is the quarter hours up to it. Otherwise `no` when a hard date is shorter (then
 * `largest`: the longest shorter extension, a quarter hour at a time, that is not a no), `yes_but`
 * when only a soft date is or planned minutes are planned nowhere, else `yes`. `rollover` (minutes
 * after midnight) says what a later day is. `own`: the session's own date counts too (the clock's
 * going on by itself; an extension the owner asks for never calls its own task late). Changes neither argument.
 * → { verdict, stop, late, moved, moved_count, unplanned_minutes, largest: { minutes } | null }
 */
export function checkExtension(input, plan, { minutes, stop = null, rollover = 0, own = false }) {
  const { session } = input;
  const to = session.until + minutes * MIN;
  if (stop && stop.at < to) {
    const fit = Math.floor((stop.at - session.until) / STEP) * 15;
    return { verdict: 'no', stop, late: [], moved: [], moved_count: 0, unplanned_minutes: 0, largest: fit >= 15 ? { minutes: fit } : null };
  }
  const base = replanOf(input, plan, null);
  const longer = (m) => judge(input, plan, base, { session: { ...session, until: session.until + m * MIN }, own });
  const { verdict, trial, late, unplanned_minutes } = longer(minutes);
  const tasks = new Map(input.tasks.map((t) => [t.id, t]));
  const dayEnd = daySpan(dayOf(session.until, rollover), rollover).to;
  const moved = movedBetween(base.blocks, trial.blocks, tasks, { from: session.until, to, next: to, dayEnd });
  let largest = null;
  for (let m = minutes - 15; verdict === 'no' && m >= 15 && !largest; m -= 15) if (longer(m).verdict !== 'no') largest = { minutes: m };
  return { verdict, stop: null, late, moved: moved.slice(0, MOVED_LISTED), moved_count: moved.length, unplanned_minutes, largest };
}

/** A request to check that cannot be answered: `fields` names each part and what is wrong with it. */
export class CheckError extends Error {
  constructor(fields) {
    super(`Invalid ${Object.keys(fields)[0]}`);
    this.fields = fields;
  }
}

const SPANS = ['tonight', 'after_current'];
const integer = (v) => (typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : NaN);

/** Minutes asked for: 15 to 720 on the grid. → number, or the field's error */
function minutesOf(raw) {
  const n = integer(raw);
  if (!Number.isInteger(n)) return { error: 'invalid' };
  if (n < 15 || n > 720) return { error: 'out of range' };
  if (n % 15) return { error: 'off step' };
  return { value: n };
}

/** On a day without fixed work, the evening starts at this minute of the day (17:00). */
export const EVENING_MINUTE = 17 * 60;

/**
 * Tonight, of the owner's day by the rollover (after midnight and before the rollover, the day
 * before): from the latest of now and the end of the day's last fixed work window (on a day without
 * one, EVENING_MINUTE of the day), so it never spans work, to the end of the owner's day (bedtime
 * with day shape on, else the end of the day's last window). Over when that is not after the start
 * and has passed; when it has not (no hours after work today), there is no evening.
 */
function tonightOf(input, profile) {
  const { now } = input;
  const day = dayOf(now, profile.rollover);
  const today = daySpan(day, profile.rollover);
  const todays = windowsOf(input).filter((w) => w.start_ts < today.to && w.end_ts > today.from);
  const work = todays.filter((w) => w.area === 'work' && !w.discretionary).map((w) => Math.min(w.end_ts, today.to));
  const [y, m, d] = day.split('-').map(Number);
  const from = Math.max(now, ...(work.length ? work : [localAt(y, m - 1, d, EVENING_MINUTE)]));
  const to = input.shape ? bedtimeOf(input, today, from) : Math.max(-Infinity, ...todays.map((w) => Math.min(w.end_ts, today.to)));
  return { from, to };
}

/**
 * The bedtime that ends the owner's day `today`, for an evening from `from`: the first night that
 * starts in the day or after it and has not ended by `from`, else the day's end. A late sleeper's
 * night (bedtime after the rollover) starts in the next day; last night's, which starts inside
 * today for them, has ended by the evening and is passed over. Not dayEndOf: after the rollover and
 * before waking, the night covering now is last night's, and tonight is still ahead; dayEndOf says
 * the day of free time ends now (nothing is free while asleep), tonight asks about the evening.
 */
function bedtimeOf(input, today, from) {
  const starts = (input.busy ?? []).filter((x) => x.type === 'sleep' && x.start_ts >= today.from && x.end_ts > from).map((x) => x.start_ts);
  return starts.length ? Math.min(...starts) : today.to;
}

/**
 * GET /api/freedom/check: resolve the span and answer. Exactly one of { minutes (from `from`,
 * default now) }, { span: 'tonight' }, { span: 'after_current', minutes } (from the end of the event
 * or block covering now, else now). Writes nothing and never stores a plan. Throws CheckError.
 * deps = { getSettings(), makeId() } (as planInput)
 * → checkSpan's answer, span with `name` (null for a plain length), plus { ok, status, unknowns, caution }
 */
export function checkFreedom(db, now, deps, { minutes, from, span }) {
  if (span !== undefined && !SPANS.includes(span)) throw new CheckError({ span: 'invalid' });
  if (span === 'tonight' && (minutes !== undefined || from !== undefined)) throw new CheckError({ span: 'invalid' });
  if (span === 'after_current' && from !== undefined) throw new CheckError({ from: 'invalid' });
  if (span !== 'tonight' && minutes === undefined) throw new CheckError({ minutes: 'invalid' });
  const length = span === 'tonight' ? null : minutesOf(minutes);
  if (length?.error) throw new CheckError({ minutes: length.error });
  const { input, plan, profile, obligations, unknowns, status } = readFacts(db, now, deps);
  let range;
  if (span === 'tonight') {
    range = tonightOf(input, profile);
    // Over: the day's last hour (or bedtime) has passed. None: the day has no hours after its work.
    if (range.to <= range.from) throw new CheckError({ span: Number.isFinite(range.to) && now >= range.to ? 'over' : 'none' });
  } else {
    let start = now;
    if (from !== undefined) {
      start = integer(from);
      if (!Number.isInteger(start)) throw new CheckError({ from: 'invalid' });
      if (start < now - MIN || start >= horizonEndOf(input.settings, now)) throw new CheckError({ from: 'out of range' });
    }
    if (span === 'after_current') {
      const covering = [...input.events, ...plan.blocks].filter((x) => covers(x, now));
      start = Math.max(now, ...covering.map((x) => x.end_ts));
    }
    range = { from: start, to: start + length.value * MIN };
  }
  const answer = checkSpan(input, plan, { ...range, rollover: profile.rollover });
  const freedom = freedomOf(input, plan, obligations, { dayEnd: dayEndOf(input, profile) });
  return { ok: true, ...answer, span: { ...answer.span, name: span ?? null }, status, unknowns, caution: freedom.caution };
}

// ---------- why (docs/API.md §4b.4) ----------

const PRIORITY = { asap: 0, high: 1, medium: 2, low: 3 };
/** The fields of the planner's order (plan.js taskOrder), each as a rank: lower comes first. */
const ORDER_FIELDS = [
  ['in_progress', (t) => (t.status === 'in_progress' ? 0 : 1)],
  ['asap', (t) => (t.priority === 'asap' ? 0 : 1)],
  ['deadline', (t) => t.deadline_ts ?? Infinity],
  ['priority', (t) => PRIORITY[t.priority]],
  ['age', (t) => t.created_at],
];
const REASONS_PER_BLOCK = 2;

/** The obligation's facts, when the subject is one. */
const factsOf = (obligations, taskId) => {
  const o = obligations.find((x) => x.id === taskId);
  return o ? { remaining_minutes: o.remaining_minutes, latest_start: o.latest_start, recommended_start: o.recommended_start, planned_start: o.planned_start, deadline_ts: o.deadline_ts, deadline_kind: o.deadline_kind, state: o.state, short_minutes: o.short_minutes } : null;
};

/**
 * Why a task's date does not fit, from the stored plan alone (no plan is made): the first issue the
 * plan holds for that task (the plan orders them: deadline kinds first), its reasons and its options as
 * stored. → { issue, reasons, options } | null when the plan holds none for it
 */
export function explainIssue(db, now, deps, taskId) {
  const issue = readPlan(db).issues.find((i) => i.task_id === taskId);
  return issue ? { issue, reasons: issue.because ?? [], options: issue.options ?? [] } : null;
}

/**
 * Why today's next action is recommended: its reasons as GET /api/today gives them at this moment
 * (the same function, so the two cannot disagree), and the obligation's row when it is one.
 * → { type: 'recommendation', subject: { kind, task_id? | event_id?, title }, reasons, facts, status, unknowns }
 */
export function explainRecommendation(db, now, deps) {
  const r = readFacts(db, now, deps);
  const n = todayOf(r, now).next_action;
  const subject = { kind: n.kind, ...(n.task_id !== undefined ? { task_id: n.task_id } : {}), ...(n.event_id !== undefined ? { event_id: n.event_id } : {}), title: n.title ?? null };
  return { type: 'recommendation', subject, reasons: n.reason, facts: n.task_id ? factsOf(r.obligations, n.task_id) : null, status: r.status, unknowns: r.unknowns };
}

/**
 * Why `block` of `plan` is where it is, as true statements, in this order: pinned, in_progress,
 * deadline_first (a hard date: placed first), relaxed (the plan went over a rule for its task),
 * earliest_start (it starts at its task's earliest start), kept (`keptSince`: it has stood there
 * since an earlier plan), order (it comes before the next task of its area that could have used
 * this time and was placed after it, by the first field of the planner's order where they differ),
 * then, when none of those holds, first_free (no stretch of its hours from now, or its earliest
 * start, to it was free and long enough for it) or else placed (the plan fitted it around what it
 * placed before it); last tentative (it may still move). Never empty. Pure. → [{ term, … }]
 */
export function blockReasons(input, plan, block, { keptSince = null } = {}) {
  const { now } = input;
  const tasks = new Map(input.tasks.map((t) => [t.id, t]));
  const task = tasks.get(block.task_id);
  const terms = [];
  if (block.locked) terms.push({ term: 'pinned' });
  if (covers(block, now)) terms.push({ term: 'in_progress' });
  if (task && isHard(task)) terms.push({ term: 'deadline_first', deadline_ts: task.deadline_ts });
  const relaxed = (plan.relaxed ?? []).find((r) => r.task_ids.includes(block.task_id));
  if (relaxed) terms.push({ term: 'relaxed', rule: relaxed.rule });
  if (task?.earliest_start_ts != null && block.start_ts === Math.ceil(task.earliest_start_ts / STEP) * STEP) terms.push({ term: 'earliest_start' });
  if (keptSince != null) terms.push({ term: 'kept', since: keptSince });
  const competitor = task && !isHard(task) ? competitorOf(input, plan, block, task) : null;
  if (competitor) {
    const field = ORDER_FIELDS.find(([, rank]) => rank(task) !== rank(competitor));
    if (field && field[1](task) < field[1](competitor)) terms.push({ term: 'order', by: field[0], task_id: competitor.id });
  }
  // Nothing above: where it lies is the first free time of its hours, or else where the plan fitted it.
  if (!terms.length) terms.push({ term: task && firstFree(input, plan, block, task) ? 'first_free' : 'placed' });
  if (!block.locked && block.start_ts > now + FREEZE_MINUTES * MIN && !(task && isHard(task))) terms.push({ term: 'tentative' });
  return terms;
}

const areaOfTask = (t) => (t.category === 'personal' ? 'personal' : 'work');

/**
 * The task of the first block after `block` that competes with it: of the same area, not of a hard
 * date (those are placed first, whatever the order), and free to use this block's time (its area's
 * hours hold it, and its earliest start is not after it). → the task, or null
 */
function competitorOf(input, plan, block, task) {
  const tasks = new Map(input.tasks.map((t) => [t.id, t]));
  const area = areaLists(windowsOf(input))[areaOfTask(task)];
  const inHours = area.some(([s, e]) => s <= block.start_ts && block.end_ts <= e);
  const could = (t) => t && t.id !== task.id && !isHard(t) && areaOfTask(t) === areaOfTask(task) && (t.earliest_start_ts ?? -Infinity) <= block.start_ts && inHours;
  const next = plan.blocks.filter((b) => b.start_ts >= block.end_ts && could(tasks.get(b.task_id))).sort((a, b) => a.start_ts - b.start_ts || (a.id < b.id ? -1 : 1))[0];
  return next ? tasks.get(next.task_id) : null;
}

/**
 * Whether no stretch of the task's hours from now (or its earliest start) to the block, free of
 * events, busy time, the plan's other blocks (with their way there and back) and its shape rows, is
 * as long as the block (or its minimum block, when shorter): the block is in the first free time.
 */
function firstFree(input, plan, block, task) {
  const from = Math.max(input.now, task.earliest_start_ts ?? -Infinity);
  if (block.start_ts <= from) return true;
  const tasks = new Map(input.tasks.map((t) => [t.id, t]));
  const area = areaLists(windowsOf(input))[areaOfTask(task)].map(([s, e]) => [Math.max(s, from), Math.min(e, block.start_ts)]).filter(([s, e]) => s < e);
  const taken = mergeIntervals([
    ...input.events, ...(input.busy ?? []), ...(plan.shape ?? []),
    ...plan.blocks.filter((b) => b.id !== block.id).map((b) => {
      const t = tasks.get(b.task_id);
      return { start_ts: b.start_ts - (t?.travel_before_minutes ?? 0) * MIN, end_ts: b.end_ts + (t?.travel_after_minutes ?? 0) * MIN };
    }),
  ].map((x) => [x.start_ts, x.end_ts]));
  const need = Math.min(block.end_ts - block.start_ts, (task.min_chunk_minutes ?? 0) * MIN);
  return minus(area, taken).every(([s, e]) => e - s < need);
}

/**
 * Why a stored block is where it is (blockReasons): at most two reasons, the first that apply.
 * → the explanation (with `placed`: placedBy), or null for an unknown block
 */
export function explainBlock(db, now, deps, id) {
  const row = db.prepare('SELECT b.plan_id, p.created_at, p.reason FROM schedule_blocks b LEFT JOIN plans p ON p.id = b.plan_id WHERE b.id = ?').get(id);
  if (!row) return null;
  const { input, plan, obligations, unknowns, status } = readFacts(db, now, deps);
  const block = plan.blocks.find((b) => b.id === id);
  const task = input.tasks.find((t) => t.id === block.task_id);
  const keptSince = row.plan_id && row.plan_id !== plan.planId && row.created_at != null ? row.created_at : null;
  const terms = blockReasons(input, plan, block, { keptSince });
  return {
    type: 'block',
    subject: { kind: 'block', block_id: block.id, task_id: block.task_id, title: task?.title ?? null, start_ts: block.start_ts, end_ts: block.end_ts },
    reasons: terms.slice(0, REASONS_PER_BLOCK),
    facts: factsOf(obligations, block.task_id),
    status,
    unknowns,
    placed: placedBy(db, row),
  };
}

/**
 * The plan that last placed or moved a block, its reason, and the act that caused it (the journal
 * line linked to that plan), or null once that plan is no longer stored. → { at, reason, journal_id } | null
 */
function placedBy(db, row) {
  if (row.created_at == null) return null;
  const line = db.prepare('SELECT id FROM journal WHERE plan_id = ? ORDER BY ts DESC, rowid DESC LIMIT 1').get(row.plan_id);
  return { at: row.created_at, reason: row.reason, journal_id: line?.id ?? null };
}

// ---------- the day in brief and in review (7b, Tasks 19 and 20): read, never pushed ----------

const DAY_MS = 24 * 60 * MIN;
/** The events the owner is not going to (marked free or declined, migration 012) and time off: never a commitment. */
const unattendedIds = (db) => new Set(db.prepare(`SELECT id FROM events WHERE ${NOT_GOING_SQL} OR title = 'Time off'`).all().map((r) => r.id));

/**
 * What briefing.js reads, at `now`: Today, the end of the owner's day, the commitments ahead today,
 * the work hours, what was done and worked today, what was owed today and is open (with where the plan
 * now holds it), tomorrow's first commitment and first date, and whether something was owed today.
 */
export function readBriefingFacts(db, now, deps) {
  const facts = readFacts(db, now, deps);
  const { input, profile } = facts;
  const today = todayOf(facts, now);
  const dayEnd = dayEndOf(input, profile);
  const span = daySpan(dayOf(now, profile.rollover), profile.rollover);
  const unattended = unattendedIds(db);
  const attended = db.prepare('SELECT id, title, start_ts, end_ts FROM events WHERE all_day = 0 AND start_ts < ? AND end_ts > ? ORDER BY start_ts, id').all(span.to + DAY_MS, span.from)
    .filter((e) => !unattended.has(e.id));
  const travel = (e) => { const found = input.events.find((x) => x.id === e.id); return found ? eventTravel(input, found) : 0; };
  const events = attended.filter((e) => e.start_ts >= now && e.start_ts < span.to).map((e) => ({ ...e, leave_at: e.start_ts - travel(e) }));
  const work = (input.windows ?? []).filter((w) => w.area === 'work' && !w.discretionary && w.start_ts < span.to && w.end_ts > span.from);
  const done = db.prepare("SELECT id, title, completed_at, deadline_ts FROM tasks WHERE status = 'done' AND completed_at >= ? AND completed_at <= ? ORDER BY completed_at, id").all(span.from, now);
  const worked = db.prepare('SELECT COALESCE(SUM(active_ms), 0) AS ms FROM focus_sessions WHERE started_at >= ? AND started_at < ?').get(span.from, span.to).ms;
  const plannedAt = db.prepare('SELECT MIN(start_ts) AS t FROM schedule_blocks WHERE task_id = ? AND start_ts >= ?');
  const owedOpen = db.prepare("SELECT id, title, deadline_ts FROM tasks WHERE status IN ('todo', 'in_progress') AND deadline_ts >= ? AND deadline_ts < ? ORDER BY deadline_ts, id").all(span.from, span.to)
    .map((t) => ({ task_id: t.id, title: t.title, planned_at: plannedAt.get(t.id, now).t ?? null }));
  const next = { from: span.to, to: daySpan(dayOf(span.to + 1, profile.rollover), profile.rollover).to };
  const first = attended.find((e) => e.start_ts >= next.from && e.start_ts < next.to);
  const owed = db.prepare("SELECT id, title, deadline_ts FROM tasks WHERE status IN ('todo', 'in_progress') AND deadline_ts >= ? AND deadline_ts < ? ORDER BY deadline_ts, id LIMIT 1").get(next.from, next.to);
  // 8a: the projects a note was left for today, by the first note of each.
  const noted = db.prepare(`SELECT p.name FROM checkpoints c JOIN projects p ON p.id = c.project_id WHERE c.created_at >= ? AND c.created_at <= ?
    GROUP BY p.id ORDER BY MIN(c.created_at), p.id`).all(span.from, now).map((p) => p.name);
  return {
    ...facts, today, freedom: today.freedom, day: today.day, dayEnd, events,
    workHours: work.length ? { from: Math.min(...work.map((w) => w.start_ts)), to: Math.max(...work.map((w) => w.end_ts)) } : null,
    done, worked_minutes: Math.floor(worked / MIN), owedOpen,
    tomorrow: { first_commitment: first ? { id: first.id, title: first.title, start_ts: first.start_ts } : null, first_owed: owed ? { task_id: owed.id, title: owed.title, deadline_ts: owed.deadline_ts } : null },
    attendedEndedToday: attended.some((e) => e.end_ts >= span.from && e.end_ts <= now),
    datedDoneToday: done.some((t) => t.deadline_ts != null),
    noted,
    // Phase 10: what is due and done at home, for the two lines of the brief.
    upkeep: readUpkeep(db, now),
    // Phase 11: what Flow learned and set this owner's day, from the stored rows.
    // Only a change of the margin in force (the larger of the row's and the stated one) is said (review M1, L5).
    learned: learnedSince(db, profile, span.from, now).filter((r) => Math.max(r.percent, profile.margin) !== Math.max(r.previous ?? 0, profile.margin))
      .map((r) => ({ scope: r.scope, key: r.key, name: r.name, from: Math.max(r.previous ?? 0, profile.margin), to: Math.max(r.percent, profile.margin) })),
  };
}

/**
 * The learned rows changed in (from, now] that a sentence may name, with the switch on: set from
 * evidence (a Forget leaves none), changed, of a group still named.
 */
function learnedSince(db, profile, from, now) {
  if (!profile.learning.enabled) return [];
  return readLearned(db).filter((r) => r.changed_at != null && r.changed_at > from && r.changed_at <= now && r.observed >= MIN_OBSERVED && r.name !== null && r.percent !== r.previous);
}

/**
 * The facts of the last seven days (week.js), the 168 hours ending at `now`: tasks done in them (with
 * their project), the minutes run in sessions not abandoned begun in them, the dated tasks whose date
 * fell in them, projects finished in them, things done at home (items, each once), what was learned
 * in them and is in force, today's cautioned dates, the overload and the active projects with their
 * marks. Writes nothing.
 */
export function readWeekFacts(db, now, deps) {
  const facts = readFacts(db, now, deps);
  const today = todayOf(facts, now);
  const { profile } = facts;
  const from = now - WEEK_HOURS * 60 * MIN;
  const done = db.prepare(`SELECT t.id, t.title, t.project_id, p.name AS project_name, t.completed_at, t.deadline_ts FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
    WHERE t.status = 'done' AND t.completed_at > ? AND t.completed_at <= ? ORDER BY t.completed_at, t.id`).all(from, now);
  const focus = db.prepare("SELECT COALESCE(SUM(active_ms), 0) AS ms FROM focus_sessions WHERE ended_how IS NOT 'abandoned' AND started_at > ? AND started_at <= ?").get(from, now).ms;
  const dated = db.prepare("SELECT id, deadline_ts, CASE WHEN status = 'done' THEN completed_at END AS completed_at FROM tasks WHERE deadline_ts > ? AND deadline_ts <= ?").all(from, now);
  const finished = db.prepare("SELECT id, name FROM projects WHERE status = 'done' AND status_at > ? AND status_at <= ? ORDER BY status_at, id").all(from, now);
  const home = db.prepare('SELECT COUNT(*) AS n FROM upkeep_items WHERE last_done_at > ? AND last_done_at <= ?').get(from, now).n;
  // A change of the margin in force (the larger of the row's and the stated one), rise or fall (review M1, L4).
  const learned = learnedSince(db, profile, from, now).filter((r) => Math.max(r.percent, profile.margin) !== Math.max(r.previous ?? 0, profile.margin))
    .map((r) => ({ ...r, from: Math.max(r.previous ?? 0, profile.margin), to: Math.max(r.percent, profile.margin) }));
  return {
    from, to: now, status: facts.status, unknowns: facts.unknowns, done, focus_ms: focus, dated, finished, home, learned,
    caution: today.freedom.caution, overload: today.overload != null, projects: listProjects(db, now),
  };
}

/**
 * GET /api/briefing and "brief me", "how did today go": read, never pushed. The review's closing
 * question is said aloud, once a day (review L7): `remember` (POST /api/say, a write already) keeps
 * the day it was said in kv `briefing_asked`, bookkeeping (journal.js uncounted: no revision moves, no
 * audit line). GET /api/briefing never asks it (8a E3: on the page the capture box is the answer) and
 * writes nothing (N17).
 * → briefingOf's answer
 */
export function readBriefing(db, now, deps, kind, { remember = false } = {}) {
  // Phase 11: the last seven days, its own answer (week.js); nothing is remembered of it.
  if (kind === 'week') return weekOf(readWeekFacts(db, now, deps));
  const facts = readBriefingFacts(db, now, deps);
  // The closing question is said aloud, once a day (POST /api/say, `remember`), and never shown on the
  // page: there the capture box is already the answer to it (8a E3, Decision 3).
  const asked = remember ? getKv(db, 'briefing_asked') === facts.day : true;
  const { asks, ...out } = briefingOf(kind, { ...facts, asked }, now);
  if (asks && remember) uncounted(db, () => setKv(db, 'briefing_asked', facts.day));
  return out;
}

/** "Nothing more is owed today", as asked for ("anything I should know"), or null. */
export function readDayClear(db, now, deps) {
  const facts = readBriefingFacts(db, now, deps);
  return dayClearWords(facts, { dayEnd: facts.dayEnd, now });
}
