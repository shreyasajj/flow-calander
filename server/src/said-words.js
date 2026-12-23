// Every sentence of Phase 9's question and references (docs/superpowers/plans/2026-12-17-phase-9.md,
// Tasks 4, 5, 8): which one, the answers to it, "that", a day said, what was worked on. Pure but for
// the local-day arithmetic on the server's clock (the planning zone), as intents.js askAt does.
import { q, list, minutesWords, capital } from './words.js';

export const UNCHANGED = 'Nothing was changed.';
export const GO_BACK = 'Say ‘undo that’ to go back.';
const ORDINALS = ['first', 'second', 'third'];
/** The most words of a title said in a question: three options stay under 60 words. */
export const TITLE_WORDS = 10;

/** "‘A’ or ‘B’", "‘A’, ‘B’ or ‘C’". */
const orList = (xs) => `${xs.slice(0, -1).join(', ')} or ${xs.at(-1)}`;
/** A title as a question says it: quoted, cut at TITLE_WORDS words (and at q's length). */
const titleSaid = (title) => {
  const words = String(title ?? '').trim().split(/\s+/);
  return q(words.length > TITLE_WORDS ? `${words.slice(0, TITLE_WORDS).join(' ')}…` : words.join(' '));
};

/**
 * The question for two or three records: their titles (each a title, or { title, detail }: a detail
 * tells apart records of one title, optionDetails), and how to answer.
 */
export function whichWords(options) {
  const answers = options.map((_, i) => `‘the ${ORDINALS[i]} one’`);
  const said = options.map((o) => (typeof o === 'string' ? titleSaid(o) : `${titleSaid(o.title)}${o.detail ? ` (${o.detail})` : ''}`));
  return `Which one: ${orList(said)}? Say ${orList(answers)}.`;
}

/**
 * What tells apart options of one title (review M3), each a detail or null (a title no other option
 * has). Options: a task { title, project (its name or null), due (ts or null), added (ts) }, or a
 * project { title, status, added }. The first of these that differs for every option of a title:
 * the project, the date, the day added (a project: its state, the day added); else the order made.
 */
export function optionDetails(options) {
  const same = (a, b) => plainTitle(a.title) === plainTitle(b.title);
  const MADE = ['made first', 'made second', 'made third'];
  const ways = [
    (o) => (o.status === undefined ? (o.project === null ? 'with no project' : `in ${titleSaid(o.project)}`) : null),
    (o) => (o.status === undefined ? (o.due === null ? 'with no date' : `due ${dateName(o.due)}`) : null),
    (o) => (o.status === undefined ? null : STATE_SAID[o.status] ?? o.status),
    (o) => `added ${dateName(o.added)}`,
  ];
  return options.map((o) => {
    const group = options.filter((x) => same(x, o));
    if (group.length === 1) return null;
    const way = ways.find((w) => w(o) !== null && new Set(group.map(w)).size === group.length);
    return way ? way(o) : MADE[group.indexOf(o)];
  });
}
const plainTitle = (title) => String(title ?? '').toLowerCase().replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const STATE_SAID = { active: 'active', paused: 'paused', idea: 'an idea' };
/** Four or more fit. */
export const manyWords = (n, what = 'task') => (what === 'project' ? `${n} projects are called that. Say its whole name.` : `${n} tasks are called that. Say its whole title.`);
export const CANCELLED = `OK. ${UNCHANGED}`;
export const GONE = `That one is no longer open. ${UNCHANGED}`;

// ---------- Task 5: "that", and a day said ----------

const DAY = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
/** The days a sentence may say (as normalised words), for a pattern. */
export const DAY_SAID = `today|tomorrow|next week|in (?:\\d+|${NUMBER_WORDS.join('|')}) days?|(?:on )?(?:${WEEKDAYS.join('|')})`;
/** The most days "in N days" may say. */
export const DAYS_MAX = 366;

/** The start of the day `days` on from `now`, on the server's clock (the planning zone). */
const dayStart = (now, days) => {
  const d = new Date(now);
  d.setDate(d.getDate() + days);
  return d.setHours(0, 0, 0, 0);
};
/**
 * The day a sentence said, from `now`: { ts } the start of that day ("today": { ts: null }, the start
 * cleared); "tomorrow"; a weekday is the next such day (never today); "next week" seven days on; "in N
 * days" (1 to 366). Anything else: null.
 */
export function dayOf(said, now) {
  if (said === 'today') return { ts: null };
  if (said === 'tomorrow') return { ts: dayStart(now, 1) };
  if (said === 'next week') return { ts: dayStart(now, 7) };
  const weekday = WEEKDAYS.indexOf(said.replace(/^on /, ''));
  if (weekday >= 0) return { ts: dayStart(now, ((weekday - new Date(now).getDay() + 7) % 7) || 7) };
  const n = said.match(/^in (\S+) days?$/)[1];
  const days = /^\d+$/.test(n) ? Number(n) : NUMBER_WORDS.indexOf(n) + 1;
  return days >= 1 && days <= DAYS_MAX ? { ts: dayStart(now, days) } : null;
}

/** "Friday", "tomorrow", "Friday 18 December" (more than a week on). */
const dayName = (ts, now) => {
  const days = Math.round((dayStart(ts, 0) - dayStart(now, 0)) / DAY);
  const d = new Date(ts);
  const weekday = d.toLocaleDateString('en-US', { weekday: 'long' });
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  return days < 7 ? weekday : `${weekday} ${d.getDate()} ${d.toLocaleDateString('en-US', { month: 'long' })}`;
};
/** The same day in full, for a line: "Friday 18 December". */
const dateName = (ts) => {
  const d = new Date(ts);
  return `${d.toLocaleDateString('en-US', { weekday: 'long' })} ${d.getDate()} ${d.toLocaleDateString('en-US', { month: 'long' })}`;
};

export const NO_SUBJECT = `I do not know what ‘that’ is. ${UNCHANGED}`;
export const EVENT_SUBJECT = `That is an event. By voice I change tasks, not events. ${UNCHANGED}`;
/** A start after the task's own date is refused. */
export const pastDateWords = (title, due, now) => `${q(title)} is due ${dayName(due, now)}. I have not moved it past that.`;
/** What the plan says of a task after its change: an issue that names it. */
const ISSUE_SAID = {
  hard_deadline_miss: 'It does not fit before its date.', window_too_small: 'It does not fit before its date.',
  no_room_in_horizon: 'No free time is left for it in the plan.',
};
const issueSaid = (kind) => (kind && ISSUE_SAID[kind] ? ` ${ISSUE_SAID[kind]}` : '');
/** When a date passed was, by its date: "today", "yesterday", "Friday 4 January" (review M8). */
const passedName = (ts, now) => {
  const days = Math.round((dayStart(ts, 0) - dayStart(now, 0)) / DAY);
  return days === 0 ? 'today' : days === -1 ? 'yesterday' : dateName(ts);
};
/** After a start set or cleared; a task whose date has passed says when it was due (review M8). */
export const deferWords = (task, now, issue) => {
  const start = task.earliest_start_ts === null ? `${q(task.title)} may start any day.` : `${q(task.title)} will not be planned before ${dayName(task.earliest_start_ts, now)}.`;
  const passed = task.deadline_ts != null && task.deadline_ts <= now ? ` It was due ${passedName(task.deadline_ts, now)}.` : '';
  return `${start}${passed}${issueSaid(issue)} ${GO_BACK}`;
};
/** A start already so (review L10): "‘Report’ already starts no earlier than Friday." / "can already start any day." */
export const sameStartWords = (task, now) => (task.earliest_start_ts === null ? `${q(task.title)} can already start any day.` : `${q(task.title)} already starts no earlier than ${dayName(task.earliest_start_ts, now)}.`);
/** After a filing: and when its project is not active, that it is not planned. */
export const fileWords = (task, project, notPlanned) => `${q(task.title)} is now in ${q(project)}.${notPlanned ? ` ${notPlanned}` : ''} ${GO_BACK}`;
/** After a task marked done. */
export const doneWords = (task) => `Marked ${q(task.title)} done. ${GO_BACK}`;
/** The lines of a start set or cleared, and of a filing: none of a task's other words. */
export const deferSummary = (title, ts) => (ts === null ? `${q(title)} may start any day` : `${q(title)} not before ${dateName(ts)}`);
export const fileSummary = (title, project) => `${q(title)} filed under ${q(project)}`;

// ---------- Task 8: what was worked on ----------

/** The most tasks named in each part of what was worked on. */
export const WORKED_NAMED = 3;
/** Names, at most three, then how many more. */
const named = (parts) => list(parts.length > WORKED_NAMED ? [...parts.slice(0, WORKED_NAMED), `${parts.length - WORKED_NAMED} more`] : parts);
/**
 * What was worked on that day: tasks by minutes in focus (most first), then those finished.
 * day: 'today' | 'yesterday'; worked: [{ title, minutes }]; finished: [title]
 */
export function workedWords({ day, worked, finished }) {
  if (!worked.length && !finished.length) return `Nothing was recorded for ${day}.`;
  const done = finished.length ? `finished ${named(finished.map(q))}` : '';
  if (!worked.length) return `${capital(day)} you ${done}.`;
  return `${capital(day)} you worked on ${named(worked.map((w) => `${q(w.title)} for ${minutesWords(w.minutes)}`))}${done ? `, and ${done}` : ''}.`;
}
