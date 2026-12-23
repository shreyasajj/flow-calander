// Projects as a portfolio (docs/superpowers/plans/2026-12-16-phase-8.md, 8a): the five states, the
// one rule for what is planned, the facts of the limit on active projects, the next step of a note
// left when stopping, the resume, and every sentence said about them. Pure: reads no clock, touches
// no database; imports only words.js and briefing.js's q.
import { atTime, list, minutesWords, capital } from './words.js';
import { q } from './briefing.js';

const DAY = 24 * 60 * 60 * 1000;
/** A project's states. Any state may follow any other. */
export const STATES = ['idea', 'active', 'paused', 'done', 'dropped'];
/** A suggestion to finish a project is made only when this many minutes or fewer are left in it. */
export const FINISH_MINUTES = 120;
/** The longest next step: a longer sentence is not one step. */
export const NEXT_MAX = 300;
/** Words of a note said back when it has no next step; of a next step when spoken. */
const SAID_WORDS = 30;
const SPOKEN_NEXT_WORDS = 25;
const PRIORITY_ORDER = ['asap', 'high', 'medium', 'low'];
const OPEN = new Set(['todo', 'in_progress']);

const NONE = new Set();

/**
 * Whether a task is handed to the planner: one with a date (a date is never hidden, whatever the
 * state or the wait), one held by a session (`held`: the task of the open session, running or paused;
 * a task resting after a stop is not held), or else one with no wait in force (`waiting`, Phase 8b:
 * ids, from waiting.js waitingOf; empty by default, so every 8a caller reads as before) with no
 * project (or a project no longer there) or of an active project.
 */
export const plannable = (task, project, held, waiting = NONE) => held.has(task.id) || task.deadline_ts != null
  || (!waiting.has(task.id) && (!task.project_id || !project || project.status === 'active'));

const isOpen = (task) => OPEN.has(task.status);

/**
 * Why an open task is not planned (review H2), or null: it has no date, it is not the open session's
 * (`held`), and a wait in force (`waiting`, Phase 8b) or its project not being active keeps it out.
 * A wait is said first; with its project also not active, the project is kept beside it (so an 8a page
 * prints its true sentence). → { reason: 'waiting', project? } | { reason: 'project_paused' |
 * 'project_idea' | 'project_done' | 'project_dropped', project: { id, name } } | null
 */
export function notPlannedOf(task, project, held, waiting = NONE) {
  if (!isOpen(task) || plannable(task, project, held, waiting)) return null;
  const named = project && project.status !== 'active' ? { project: { id: project.id, name: project.name } } : {};
  if (waiting.has(task.id)) return { reason: 'waiting', ...named };
  return { reason: `project_${project.status}`, ...named };
}
const NOT_ACTIVE_SAID = { paused: 'is paused', idea: 'is an idea', done: 'is finished', dropped: 'is dropped' };

/**
 * The capture reply's sentence about tasks it filed under a project that is not active: "‘Flow’ is
 * paused: Paint the fence is not planned." or "2 of them are in projects that are not active and are
 * not planned." ('' when none). items: [{ title, not_planned }]
 */
export function notPlannedSaid(items) {
  if (!items.length) return '';
  if (items.length > 1) return `${items.length} of them are in projects that are not active and are not planned.`;
  const [{ title, not_planned: np }] = items;
  const status = np.reason.replace(/^project_/, '');
  return `${q(np.project.name)} ${NOT_ACTIVE_SAID[status] ?? 'is not active'}: ${title} is not planned.`;
}
const tasksOf = (project, tasks) => tasks.filter((t) => t.project_id === project.id);

/**
 * The latest sign of work on a project: a session started on one of its tasks, a task of it
 * completed, a note left on it, its state changed. null when none.
 */
export function activityOf(project, { tasks = [], sessions = [], checkpoints = [] } = {}) {
  const ids = new Set(tasksOf(project, tasks).map((t) => t.id));
  const times = [
    ...sessions.filter((s) => ids.has(s.task_id)).map((s) => s.started_at),
    ...tasksOf(project, tasks).map((t) => t.completed_at),
    ...checkpoints.filter((c) => c.project_id === project.id).map((c) => c.created_at),
    project.status_at,
  ].filter((x) => x != null);
  return times.length ? Math.max(...times) : null;
}

/** Open tasks, the minutes left in them (never below 0 each) and those with a date. */
export function workOf(project, tasks) {
  const open = tasksOf(project, tasks).filter(isOpen);
  return {
    open_tasks: open.length,
    left_minutes: open.reduce((sum, t) => sum + Math.max(0, (t.duration_minutes ?? 0) - (t.done_minutes ?? 0)), 0),
    dated_tasks: open.filter((t) => t.deadline_ts != null).length,
  };
}

const byAge = (a, b) => a.created_at - b.created_at;

/**
 * The limit's facts: the active projects other than `except` (the one being activated), whether one
 * more is over `limit`, and what to suggest: finish the one with the least left (two hours or less,
 * at least one open task), pause the one touched longest ago (never touched first), never the same one.
 * → { over, active_count, active: [{ id, name, open_tasks, left_minutes, last_activity_at }], suggest: { finish, pause } }
 */
export function limitFacts({ projects, tasks = [], sessions = [], checkpoints = [], limit, except = null }) {
  const active = projects.filter((p) => p.status === 'active' && p.id !== except).sort(byAge).map((p) => {
    const { open_tasks, left_minutes } = workOf(p, tasks);
    return { id: p.id, name: p.name, open_tasks, left_minutes, last_activity_at: activityOf(p, { tasks, sessions, checkpoints }), created_at: p.created_at };
  });
  const finishable = active.filter((p) => p.open_tasks > 0 && p.left_minutes <= FINISH_MINUTES)
    .sort((a, b) => a.left_minutes - b.left_minutes || a.created_at - b.created_at);
  const finish = finishable[0]?.id ?? null;
  const pausable = active.filter((p) => p.id !== finish)
    .sort((a, b) => (a.last_activity_at ?? -Infinity) - (b.last_activity_at ?? -Infinity) || a.created_at - b.created_at);
  return {
    over: active.length >= limit,
    active_count: active.length,
    active: active.map(({ created_at: _c, ...p }) => p),
    suggest: { finish, pause: pausable[0]?.id ?? null },
  };
}

/**
 * The next task of a project: for an active one, the open task with the earliest of `blocks` (the
 * stored plan's blocks ahead); else, or when none is planned, the first open task by priority and
 * age. null with no open task. → { id, title } | null
 */
export function nextTaskOf(project, tasks, blocks = []) {
  const open = tasksOf(project, tasks).filter(isOpen);
  if (!open.length) return null;
  const ids = new Set(open.map((t) => t.id));
  const planned = project.status === 'active' ? blocks.filter((b) => ids.has(b.task_id)).sort((a, b) => a.start_ts - b.start_ts)[0] : undefined;
  const rank = (t) => {
    const i = PRIORITY_ORDER.indexOf(t.priority);
    return i === -1 ? PRIORITY_ORDER.length : i;
  };
  const task = planned ? open.find((t) => t.id === planned.task_id) : [...open].sort((a, b) => rank(a) - rank(b) || byAge(a, b))[0];
  return { id: task.id, title: task.title };
}

/**
 * The rule for a next step in a note: one constant, matched without case on each sentence. "Next"
 * opens the sentence with a colon or a comma, or as "next time / step / up / thing / I / is"; "next
 * time" and "next step" anywhere; "still need to", "then I have to", "to do:". "Next week is the
 * demo" and "what comes next is unclear" are not steps.
 */
export const NEXT_RULE = /^next\s*[:,]|^next (time|step|up|thing|i|is)\b|\bnext (time|step)\b|\b(still|then i|i still) (need|have) to\b|\bto ?do:/i;

/**
 * Where a sentence ends: at . ! ? or ; followed by a space or the end of the text, or at a line end.
 * So a dot inside a word, an address or a version ("compose.yml", "docs.example.io", "v1.3") is part
 * of the sentence, and so is the dot of an abbreviation: letters joined by dots ("e.g.", "i.e.") or
 * one of a few short words ("etc.", "vs.", "Dr.").
 */
const SENTENCE_END = /(?:(?<!(?:^|[^\p{L}])(?:\p{L}\.)+\p{L}|\b(?:etc|vs|cf|approx|incl|mr|mrs|ms|dr))\.|[!?])[.!?]*(?=\s|$)|;+(?=\s|$)|[\r\n]+/iu;

/** The sentences of a note: its pieces between the ends above, trimmed, none empty. */
export const sentencesOf = (text) => String(text).split(SENTENCE_END).map((s) => s.trim()).filter(Boolean);

/**
 * The next step of a note: the last sentence that matches NEXT_RULE, as written; null when none
 * does or when that one is longer than NEXT_MAX (it is not one step). Always null or a part of `text`.
 */
export function nextOf(text) {
  const found = sentencesOf(text).filter((s) => NEXT_RULE.test(s)).at(-1);
  return found && found.length <= NEXT_MAX ? found : null;
}

/** The newest note that applies to a task: its own, or its project's; of two made at one instant, the later in the list. null when none. */
export function resumeOf(checkpoints, task) {
  const applies = (c) => c.task_id === task.id || (task.project_id != null && c.project_id === task.project_id);
  return checkpoints.filter(applies).reduce((best, c) => (!best || c.created_at >= best.created_at ? c : best), null);
}

/** `text` up to the end of its `n`th word, exactly as written, and whether it was cut there. */
function firstWords(text, n) {
  const words = [...text.matchAll(/\S+/g)];
  if (words.length <= n) return { part: text.trim(), cut: false };
  const last = words[n - 1];
  return { part: text.slice(words[0].index, last.index + last[0].length), cut: true };
}

/**
 * The resume as said: "Last time, <day and time>: <next>", or without a next step "Last time, <day
 * and time>, you said: <the first 30 words>" ("…" when cut). Spoken, a next step is cut at 25 words.
 */
export function resumeWords(checkpoint, now, { spoken = false } = {}) {
  const when = atTime(checkpoint.created_at, now).replace(/^at /, 'today at ');
  if (checkpoint.next) {
    const { part, cut } = spoken ? firstWords(checkpoint.next, SPOKEN_NEXT_WORDS) : { part: checkpoint.next, cut: false };
    return `Last time, ${when}: ${part}${cut ? '…' : ''}`;
  }
  const { part, cut } = firstWords(checkpoint.text, SAID_WORDS);
  return `Last time, ${when}, you said: ${part}${cut ? '…' : ''}`;
}

/** The resume as a reply carries it: { checkpoint_id, at, text, next, said }. */
export const resumeView = (checkpoint, now, options) => ({
  checkpoint_id: checkpoint.id, at: checkpoint.created_at, text: checkpoint.text, next: checkpoint.next, said: resumeWords(checkpoint, now, options),
});

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const daysAgo = (at, now) => {
  const days = Math.floor((now - at) / DAY);
  return days < 1 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
};

/** Minutes said roughly: under an hour as they are, else to the nearest hour ("an hour", "3 hours"). */
const aboutMinutes = (n) => minutesWords(n < 60 ? n : Math.round(n / 60) * 60);

/**
 * The limit's answer in words: { error, said }. "That would be 4 active projects. Your limit is 3."
 * and, said, the same with what the suggestions rest on: what is left in the one to finish, when the
 * one to pause was last touched; with `impact` (Phase 8b F1), how much of the project's own work
 * would find no room in the horizon. Never what it would delay (Decision 24).
 */
export function overLimitWords(facts, limit, now, impact = null) {
  const count = facts.active_count + 1;
  const error = `That would be ${plural(count, 'active project')}. Your limit is ${limit}.`;
  const named = (id) => facts.active.find((p) => p.id === id);
  const finish = named(facts.suggest.finish);
  const pause = named(facts.suggest.pause);
  const parts = [`That would be ${plural(count, 'active project')}; your limit is ${limit}.`];
  if (finish) parts.push(`${q(finish.name)} has ${minutesWords(finish.left_minutes)} left.`);
  if (pause) parts.push(pause.last_activity_at == null ? `${q(pause.name)} has had no work on it.` : `${q(pause.name)} was last touched ${daysAgo(pause.last_activity_at, now)}.`);
  if (impact?.unplaced_minutes > 0) parts.push(`About ${aboutMinutes(impact.unplaced_minutes)} of it would find no room in the next ${impact.horizon_days === 1 ? 'day' : `${impact.horizon_days} days`}.`);
  return { error, said: parts.join(' ') };
}

/** A date as said after "due": "today at 5 PM", "tomorrow at 9 AM", "Friday at 5 PM". */
const dueWords = (ts, now) => atTime(ts, now).replace(/^on /, '').replace(/^at /, 'today at ');
const STATE_SAID = { idea: 'is kept as an idea', active: 'is active', paused: 'is paused', done: 'is finished', dropped: 'is dropped' };

/**
 * A change of state said back: "‘Flow’ is paused. 3 tasks left the plan; ‘Report’ stays, it is due
 * Friday." `left`: { unplanned, dated: [{ title, deadline_ts }] } (absent: nothing to say about the plan).
 */
export function stateWords(project, left, now) {
  const head = `${q(project.name)} ${STATE_SAID[project.status]}.`;
  if (!left) return head;
  const parts = [];
  if (left.unplanned) parts.push(`${plural(left.unplanned, 'task')} left the plan`);
  const dated = left.dated ?? [];
  if (dated.length === 1) parts.push(`${q(dated[0].title)} stays, it is due ${dueWords(dated[0].deadline_ts, now)}`);
  else if (dated.length > 1) parts.push(`${list([...dated.slice(0, 2).map((d) => q(d.title)), ...(dated.length > 2 ? [plural(dated.length - 2, 'other')] : [])])} stay, each has a date`);
  return parts.length ? `${head} ${capital(parts.join('; '))}.` : head;
}

/** The portfolio in words: "3 active: ‘A’, ‘B’ and ‘C’. 2 paused. 4 ideas." */
export function listWords(projects) {
  if (!projects.length) return 'There are no projects.';
  const of = (status) => projects.filter((p) => p.status === status);
  const active = of('active');
  const named = [...active.slice(0, 5).map((p) => q(p.name)), ...(active.length > 5 ? [plural(active.length - 5, 'other')] : [])];
  const parts = [active.length ? `${active.length} active: ${list(named)}.` : 'None active.'];
  if (of('paused').length) parts.push(`${of('paused').length} paused.`);
  if (of('idea').length) parts.push(`${plural(of('idea').length, 'idea')}.`);
  return parts.join(' ');
}

/** The said-back answers of a note and of a name. */
export const keptWords = (project) => `Kept for ${q(project.name)}.`;
export const KEPT_AS_THOUGHT = 'Kept as a thought: no session was running and no project was named.';
export const nothingNotedWords = (project) => `Nothing was noted for ${q(project.name)}.`;
export const NO_SUCH_PROJECT = 'I know no project called that.';
export const manyWords = (names) => (names.length > 1 && new Set(names).size === 1
  ? `There are ${names.length} projects called ${q(names[0])}. Rename one in Flow to tell them apart.`
  : `More than one project matches: ${list(names.slice(0, 3).map(q))}.`);

/**
 * The project a spoken name means: those of that name (any case), else those whose name starts with
 * the words said, else those containing them; of those, the ones whose state `fits` what is asked
 * (pausing: an active one), when any does (review: duplicate names). One is the answer; several are
 * said, never guessed. → { project } | { none: true } | { many: [names], ids: [ids] }
 */
export function matchProject(projects, spoken, fits = () => true) {
  const said = String(spoken ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!said) return { none: true };
  const named = (p) => p.name.toLowerCase().replace(/\s+/g, ' ');
  const tests = [(p) => named(p) === said, (p) => named(p).startsWith(said), (p) => named(p).includes(said)];
  for (const ok of tests) {
    const found = projects.filter(ok);
    if (!found.length) continue;
    const fitting = found.filter(fits);
    const pool = fitting.length ? fitting : found;
    return pool.length === 1 ? { project: pool[0] } : { many: pool.map((p) => p.name), ids: pool.map((p) => p.id) };
  }
  return { none: true };
}

// ---------- marks on a project (Phase 8b Task 18) ----------

/**
 * The marks, in the order they are judged: at most one of the first four, then nearly_done beside it,
 * then at most one of no_finish and growing (Phase 11; a project nearly done is never growing).
 */
export const MARKS = ['blocked', 'no_next', 'no_time_ahead', 'untouched', 'nearly_done', 'no_finish', 'growing'];
/** Phase 11: the days no_finish and growing look back over, by the clock. */
export const MARK_DAYS = 14;
/** Minutes in focus in MARK_DAYS that, with nothing of it done, make no_finish. */
export const NO_FINISH_MINUTES = 300;
/** Tasks added in MARK_DAYS that, at least twice as many as done, make growing. */
export const GROWING_ADDED = 4;
/** Days without activity that make a project untouched. */
export const UNTOUCHED_DAYS = 21;
/** How far ahead an active project's work is looked for in the plan. */
export const AHEAD_DAYS = 7;
/** A wait this long is long (the open-loops answer's flag). */
export const WAITING_LONG_DAYS = 14;

const tasksWords = (n) => (n === 1 ? '1 task' : `${n} tasks`);

/**
 * The marks of a project at `now` (the contract "A project's marks"), pure. view = { status,
 * created_at, last_activity_at, open_tasks, left_minutes, waiting_tasks (open tasks with a wait in
 * force), free_left_minutes (minutes left on open tasks with no date and no wait), worked (some of its
 * work was done: a task completed, minutes done on an open one, or a session on one), next_block_at (the
 * earliest start of a stored block of its tasks ending after now, or null), and (Phase 11) over the last
 * MARK_DAYS: focus_minutes_14d (minutes its sessions not abandoned ran), done_14d, added_14d }; `stale`: whether the
 * stored plan is stale (then nothing is said of time ahead). Only an active project has marks.
 * → [{ kind, said, … }]
 */
export function marksOf(view, { now, stale }) {
  if (view.status !== 'active') return [];
  const out = [];
  const blocked = view.open_tasks > 0 && view.waiting_tasks === view.open_tasks;
  const days = Math.floor((now - (view.last_activity_at ?? view.created_at)) / DAY);
  if (blocked) out.push({ kind: 'blocked', said: 'Everything in it waits.', waiting_tasks: view.waiting_tasks });
  else if (view.open_tasks === 0) out.push({ kind: 'no_next', said: 'No next step.' });
  else if (view.free_left_minutes > 0 && !stale && (view.next_block_at == null || view.next_block_at >= now + AHEAD_DAYS * DAY)) {
    out.push({ kind: 'no_time_ahead', said: 'No time planned in the next seven days.', left_minutes: view.left_minutes });
  } else if (days >= UNTOUCHED_DAYS) out.push({ kind: 'untouched', said: `Not touched for ${Math.floor(days / 7)} weeks.`, days });
  // Nearly done only once some of it was done (review L5): a new project with one small task is not.
  if (!blocked && view.worked && view.open_tasks >= 1 && view.open_tasks <= 2 && view.left_minutes <= FINISH_MINUTES) {
    const said = view.left_minutes > 0 ? `Nearly done: ${minutesWords(view.left_minutes)} left in ${tasksWords(view.open_tasks)}.` : `Nearly done: ${tasksWords(view.open_tasks)} left.`;
    out.push({ kind: 'nearly_done', said, open_tasks: view.open_tasks, left_minutes: view.left_minutes });
  }
  // Phase 11: time going in with nothing finished, else a project that grows faster than it is done.
  const done = view.done_14d ?? 0;
  const added = view.added_14d ?? 0;
  if ((view.focus_minutes_14d ?? 0) >= NO_FINISH_MINUTES && done === 0 && view.open_tasks >= 1) {
    out.push({ kind: 'no_finish', said: 'Time has gone in and nothing was finished in two weeks.', focus_minutes: view.focus_minutes_14d });
  } else if (!out.some((m) => m.kind === 'nearly_done') && added >= GROWING_ADDED && added >= 2 * done) {
    out.push({ kind: 'growing', said: `Growing: ${tasksWords(added)} added in two weeks${done ? `, ${done} done` : ''}.`, added, done });
  }
  return out;
}
