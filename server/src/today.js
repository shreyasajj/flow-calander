// Today, the obligations, and what is not known: read from the planner's input and the stored plan
// in one go, at one `now`. Takes `db` and `now`; never imports ./db.js; writes nothing and never runs
// the planner (docs/SCHEDULING.md §9, docs/API.md "Today").
import { planInput } from './scheduler.js';
import { readPlan, getKv } from './plan-store.js';
import { profileValues } from './profile.js';
import { dayOf, daySpan } from './day-windows.js';
import { FREEZE_MINUTES, areaLists, horizonEndOf, mergeIntervals } from './plan.js';
import { obligationsOf, leftAt, windowsOf, minus } from './obligations.js';
import { freedomOf, boundaries, breakAt, travelBefore, eventTravel } from './freedom.js';
import { nextAction } from './next-action.js';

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

/** The input, the plan and what is read from them, at `now`. */
function read(db, now, deps) {
  const input = planInput(db, now, deps);
  const plan = readPlan(db);
  const profile = profileValues(db);
  const obligations = obligationsOf(input, plan, { marginPercent: profile.margin });
  const unknowns = unknownsOf(db);
  return { input, plan, profile, obligations, unknowns, status: unknowns.length ? 'estimated' : 'confirmed' };
}

/** The end of the owner's day: tonight's bedtime with day shape on (in the night: now), else the rollover. */
function dayEndOf(input, profile) {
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
 * three obligations, overload, and until when blocks are firm.
 * deps = { getSettings(), makeId() } (as planInput)
 */
export function readToday(db, now, deps) {
  const { input, plan, profile, obligations, unknowns, status } = read(db, now, deps);
  const freedom = freedomOf(input, plan, obligations, { dayEnd: dayEndOf(input, profile) });
  const event = input.events.filter((e) => e.start_ts > now).sort((a, b) => a.start_ts - b.start_ts || (a.id < b.id ? -1 : 1))[0];
  const transition = boundaries(input, plan, obligations)[0];
  return {
    now,
    day: dayOf(now, profile.rollover),
    status,
    unknowns,
    current: currentOf(input, plan),
    next_action: nextAction(input, plan, obligations, freedom),
    freedom,
    next_transition: transition ? { title: null, leave: false, ...transition } : null,
    next_commitment: event ? { type: 'event', id: event.id, title: event.title, start_ts: event.start_ts, leave_at: event.start_ts - eventTravel(input, event) } : null,
    obligations: obligations.slice(0, 3),
    overload: overloadOf(input, plan),
    firm_until: now + FREEZE_MINUTES * MIN,
  };
}

/** The body of GET /api/obligations: { now, status, unknowns, obligations } with every obligation. */
export function readObligations(db, now, deps) {
  const { obligations, unknowns, status } = read(db, now, deps);
  return { now, status, unknowns, obligations };
}
