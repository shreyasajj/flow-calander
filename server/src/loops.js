// "Am I forgetting anything?" (docs/superpowers/plans/2026-12-16-phase-8.md, 8b Task 14; section D,
// "The answer"): every open task given exactly one home, the open loops in six groups in a fixed
// order, and the answer in words, which says first what it cannot know. Pure: the facts are read by
// loops-store.js.
import { dayWords, list } from './words.js';
import { q } from './briefing.js';
import { MARKS, WAITING_LONG_DAYS } from './portfolio.js';

const DAY = 24 * 60 * 60 * 1000;
/**
 * The homes of an open task, in the order the first that holds is taken. starts_later, plan_due and
 * date_does_not_fit are the causes the walk of waiting-properties.test.js found for a task in the
 * planner's input with no block ahead and no issue of no room (review M2); what is left is unplaced.
 */
export const HOMES = ['planned', 'waiting', 'project_not_active', 'starts_later', 'no_room', 'nothing_left', 'plan_due', 'date_does_not_fit', 'unplaced'];
/**
 * The groups of the answer, in their order. Every open task that is not planned is in one of them, or
 * is counted in `resting_projects` (review M1): the answer never says nothing is open while one is.
 */
export const GROUPS = ['dates', 'unplaced', 'no_room', 'nothing_left', 'waiting', 'closed_projects', 'starts_later', 'inbox', 'projects', 'resting_projects'];
/** A project in one of these states is over: its open tasks are listed, each one a loop to close. */
const CLOSED = new Set(['project_done', 'project_dropped']);
/** The most items a group lists (its count is the true one). */
export const ITEMS_MAX = 5;
/** The most words of the answer said; it stays under 60. */
export const WORDS_MAX = 55;
/** How many groups the answer names. */
export const SAID_GROUPS = 3;

const leftOf = (t) => Math.max(0, (t.duration_minutes ?? 0) - (t.done_minutes ?? 0));

const NONE = new Map();

/**
 * The home of an open task, the first that holds: planned (a stored block of it ends after now, or its
 * session is open), waiting (a wait in force keeps it out of the planner's input), project_not_active,
 * starts_later (its start date is at or past the end of the plan's days), no_room (an issue of the
 * stored plan names it), nothing_left (no minutes left: it awaits Done), plan_due (a stored block of it
 * has ended and the plan was not made again since: the next tick makes it), date_does_not_fit (it has
 * a date, and another issue of the stored plan names it: the planner found it no time), else unplaced.
 * facts = { planned: Set, notPlanned: Map(id → notPlannedOf's answer), noRoom: Map(id → minutes),
 * issued: Map(id → { kind, shortfall_minutes }) (issues of other kinds), ended: Set, horizonEnd }
 */
export function homeOf(task, { planned, notPlanned, noRoom, issued = NONE, ended = NONE, horizonEnd = Infinity }) {
  if (planned.has(task.id)) return 'planned';
  const why = notPlanned.get(task.id);
  if (why?.reason === 'waiting') return 'waiting';
  if (why) return 'project_not_active';
  if (task.earliest_start_ts != null && task.earliest_start_ts >= horizonEnd) return 'starts_later';
  if (noRoom.has(task.id)) return 'no_room';
  if (leftOf(task) === 0) return 'nothing_left';
  if (ended.has(task.id)) return 'plan_due';
  if (task.deadline_ts != null && issued.has(task.id)) return 'date_does_not_fit';
  return 'unplaced';
}

/** A group of `kind` from all its items in order: its true count and the first ITEMS_MAX; null when empty. */
const group = (kind, items) => (items.length ? { kind, count: items.length, items: items.slice(0, ITEMS_MAX) } : null);

/**
 * The answer (the contract of section D), from the facts loops-store.js reads. facts = { now,
 * unknowns (today.js unknownsOf), tasks (the open tasks), planned, notPlanned, noRoom (homeOf's),
 * waits (waiting.js waitingOf), circular (Set), dates ([obligation] whose date does not fit, soonest
 * first), inbox: { count, items: [{ id, kind, title, created_at }] (oldest first) }, projects (the
 * active project rows with their marks), over: { active, limit } | null }
 * → { at, complete, unknowns, groups, homes, said }
 */
export function loopsOf(facts) {
  const { now, tasks, waits, circular } = facts;
  const homes = Object.fromEntries(HOMES.map((h) => [h, 0]));
  const homeById = new Map();
  for (const t of tasks) {
    const home = homeOf(t, facts);
    homes[home] += 1;
    homeById.set(t.id, home);
  }
  const byTitle = new Map(tasks.map((t) => [t.id, t]));
  const unplaced = tasks.filter((t) => homeById.get(t.id) === 'unplaced').sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
  // A plan made before a block of it ended is not up to date: said so, once.
  const due = homes.plan_due && !facts.unknowns.some((u) => u.type === 'plan_stale') ? [{ type: 'plan_stale' }] : [];
  const unknowns = [...facts.unknowns, ...due, ...(unplaced.length ? [{ type: 'unplaced', count: unplaced.length }] : [])];
  const flagsOf = (t, w) => [
    ...(t.deadline_ts != null ? ['dated'] : []), ...(w?.follow_up_ts != null && w.follow_up_ts < now ? ['follow_up_passed'] : []),
    ...(t.waiting_since != null && t.waiting_since <= now - WAITING_LONG_DAYS * DAY ? ['long'] : []), ...(circular.has(t.id) ? ['circular'] : []),
  ];
  const rank = (x) => (x.flags.includes('dated') ? 0 : x.flags.includes('follow_up_passed') ? 1 : 2);
  const waiting = tasks.filter((t) => waits.has(t.id) || circular.has(t.id)).map((t) => {
    const w = waits.get(t.id);
    const after = w?.after ?? (circular.has(t.id) && byTitle.get(t.after_task_id) ? { id: t.after_task_id, title: byTitle.get(t.after_task_id).title } : null);
    return {
      task_id: t.id, title: t.title, on: w?.on ?? null, after, since: t.waiting_since ?? null, follow_up_ts: w?.follow_up_ts ?? null, deadline_ts: t.deadline_ts ?? null, flags: flagsOf(t, w),
    };
  }).sort((a, b) => rank(a) - rank(b) || (a.since ?? Infinity) - (b.since ?? Infinity) || (a.task_id < b.task_id ? -1 : 1));
  const firstMark = (p) => MARKS.slice(0, 4).map((k) => p.marks.find((m) => m.kind === k)).find(Boolean) ?? p.marks.find((m) => m.kind === 'nearly_done');
  const resting = tasks.filter((t) => homeById.get(t.id) === 'project_not_active' && !CLOSED.has(facts.notPlanned.get(t.id).reason)).length;
  // Phase 11's marks (no_finish, growing) are said on the project and in the week, not here: a project
  // with only those is no loose end, as before them.
  const marked = facts.projects.map((p) => ({ p, m: firstMark(p) })).filter(({ m }) => m)
    .sort((a, b) => (a.m.kind === 'nearly_done') - (b.m.kind === 'nearly_done'));
  const groups = [
    group('dates', [
      ...facts.dates.map((o) => ({
        task_id: o.id, title: o.title, deadline_ts: o.deadline_ts, deadline_kind: o.deadline_kind, short_minutes: o.short_minutes, waiting: waits.has(o.id),
      })),
      // A date the planner found no time for, which the obligations do not list as short: listed too.
      ...tasks.filter((t) => homeById.get(t.id) === 'date_does_not_fit' && !facts.dates.some((o) => o.id === t.id)).map((t) => ({
        task_id: t.id, title: t.title, deadline_ts: t.deadline_ts, deadline_kind: t.deadline_kind, short_minutes: facts.issued.get(t.id).shortfall_minutes, waiting: waits.has(t.id),
      })),
    ].sort((a, b) => a.deadline_ts - b.deadline_ts)),
    group('unplaced', unplaced.map((t) => ({ task_id: t.id, title: t.title, created_at: t.created_at }))),
    // A task that starts after the plan's days is not short of room: it is listed as starting later.
    group('no_room', tasks.filter((t) => facts.noRoom.has(t.id) && homeById.get(t.id) !== 'starts_later').map((t) => ({ task_id: t.id, title: t.title, short_minutes: facts.noRoom.get(t.id) }))),
    group('nothing_left', tasks.filter((t) => homeById.get(t.id) === 'nothing_left').map((t) => ({ task_id: t.id, title: t.title }))),
    group('waiting', waiting),
    group('closed_projects', tasks.filter((t) => homeById.get(t.id) === 'project_not_active' && CLOSED.has(facts.notPlanned.get(t.id).reason)).map((t) => {
      const why = facts.notPlanned.get(t.id);
      return { task_id: t.id, title: t.title, project: { ...why.project, status: why.reason.replace(/^project_/, '') } };
    })),
    group('starts_later', tasks.filter((t) => homeById.get(t.id) === 'starts_later').sort((a, b) => a.earliest_start_ts - b.earliest_start_ts)
      .map((t) => ({ task_id: t.id, title: t.title, earliest_start_ts: t.earliest_start_ts }))),
    facts.inbox.count ? { kind: 'inbox', count: facts.inbox.count, items: facts.inbox.items.slice(0, ITEMS_MAX) } : null,
    group('projects', [
      ...(facts.over ? [{ mark: 'over_limit', active: facts.over.active, limit: facts.over.limit }] : []),
      ...marked.map(({ p, m }) => ({ project_id: p.id, name: p.name, mark: m.kind, said: m.said })),
    ]),
    // Paused projects and ideas hold their tasks on purpose: one count, no list.
    resting ? { kind: 'resting_projects', count: resting, items: [] } : null,
  ].filter(Boolean);
  const answer = { at: now, complete: unknowns.length === 0, unknowns, groups, homes };
  return { ...answer, said: loopsWords(answer, now) };
}

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const lower = (s) => s.charAt(0).toLowerCase() + s.slice(1);
const dayOf = (ts, now) => dayWords(ts, now).replace(/^on /, '') || 'today';
/** A title quoted, cut short for speech. */
const name = (title) => q(String(title ?? '').slice(0, 30));

/** Each unknown in a few words. */
function unknownWords(u) {
  switch (u.type) {
    case 'captures_pending': return `${count(u.count, 'thought is', 'thoughts are')} not sorted`;
    case 'inbox_open': return `${count(u.count, 'item in the inbox is', 'items in the inbox are')} not sorted`;
    case 'calendar_failed': return u.sources.length > 1 ? `${u.sources.length} calendars did not update` : 'a calendar did not update';
    case 'plan_stale': return 'the plan is not up to date';
    default: return `${count(u.count, 'task has', 'tasks have')} no place in the plan`;
  }
}

/** The first item of a group, with its count, in one sentence. */
function groupWords(g, now) {
  const [x] = g.items;
  switch (g.kind) {
    case 'dates': return `${count(g.count, 'date does', 'dates do')} not fit: ${name(x.title)}, ${dayOf(x.deadline_ts, now)}.`;
    case 'unplaced': return `${count(g.count, 'task has', 'tasks have')} no place in the plan: ${name(x.title)}.`;
    case 'no_room': return `${count(g.count, 'task finds', 'tasks find')} no room: ${name(x.title)}.`;
    case 'nothing_left': return `${count(g.count, 'task has', 'tasks have')} no time left and ${g.count === 1 ? 'is' : 'are'} not marked done: ${name(x.title)}.`;
    case 'closed_projects': return `${count(g.count, 'open task is in a finished or dropped project', 'open tasks are in finished or dropped projects')}: ${name(x.title)}.`;
    case 'starts_later': return `${count(g.count, 'task starts', 'tasks start')} after the days the plan covers: ${name(x.title)}.`;
    case 'resting_projects': return `${count(g.count, 'task is', 'tasks are')} in paused projects or ideas.`;
    case 'waiting': {
      const what = [x.on ? `on ${String(x.on).slice(0, 30)}` : '', x.after ? `until ${name(x.after.title)} is done` : ''].filter(Boolean).join(' and ');
      return `${count(g.count, 'thing waits', 'things wait')}, the first ${name(x.title)}${what ? ` ${what}` : ''}.`;
    }
    case 'inbox': return `${count(g.count, 'thing waits', 'things wait')} in the inbox.`;
    default: return x.mark === 'over_limit' ? `${x.active} projects are active, over the limit of ${x.limit}.` : `${name(x.name)}: ${lower(x.said)}`;
  }
}

const words = (s) => s.split(/\s+/).filter(Boolean).length;

/**
 * The answer in words, under 60: with unknowns, first "I cannot be sure:" and each in a few words;
 * then the first item of at most three groups, in order, with their counts; "More in Flow." when
 * anything was left out. With nothing unknown, no group and every open task planned: "Nothing I know
 * of is open. N tasks are planned." (review M1: never while an open task is not planned).
 */
export function loopsWords({ unknowns, groups, homes }, now) {
  const parts = [];
  const open = Object.values(homes).reduce((a, b) => a + b, 0);
  if (unknowns.length) parts.push(`I cannot be sure: ${list(unknowns.map(unknownWords))}.`);
  else if (!groups.length && homes.planned === open) return `Nothing I know of is open. ${count(homes.planned, 'task is', 'tasks are')} planned.`;
  let said = 0;
  let left = false;
  for (const g of groups) {
    const s = groupWords(g, now);
    if (said >= SAID_GROUPS || words([...parts, s].join(' ')) > WORDS_MAX - 3) {
      left = true;
      continue;
    }
    parts.push(s);
    said += 1;
    if (g.count > 1) left = true;
  }
  if (left) parts.push('More in Flow.');
  return parts.join(' ');
}
