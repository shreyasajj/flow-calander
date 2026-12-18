// The last seven days, said when asked (docs/superpowers/plans/2026-12-18-phase-11.md, Task 8, "The
// week"). Pure: the facts are read by today.js readWeekFacts; this reads no clock and touches no
// database. The window is the 168 hours ending at the reading, (now − 7 × 24 h, now]. Each line is
// said only when it has something to say, in a fixed order; nothing not done is counted, nothing is
// compared or scored, and at most one suggestion is made, said last and always kept. Never pushed,
// never stored, in no prompt.
import { list, minutesWords, capital } from './words.js';
import { q, MAX_WORDS, estimateLine } from './briefing.js';
import { groupName } from './learning.js';

const MIN = 60 * 1000;
/** The window, in hours. */
export const WEEK_HOURS = 168;
/** The lines, in the order they are said; then the estimate, as in the day's brief. */
export const WEEK_TERMS = ['week_done', 'week_focus', 'week_dates', 'week_projects', 'week_home', 'week_learned'];
/** The suggestions, the first that applies. */
export const SUGGESTIONS = ['suggest_date', 'suggest_pause', 'suggest_finish', 'suggest_time', 'overload'];
/** Said when there is no line and no suggestion. */
export const EMPTY_WEEK = 'There is nothing to say about the last seven days.';
/** Focus under this many minutes is not said. */
const LEAST_FOCUS = 15;

const words = (text) => text.split(/\s+/).filter(Boolean).length;
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** "‘A’", "‘A’ and ‘B’", "‘A’, ‘B’ and 3 more" (at most two named). */
const named = (names) => (names.length > 2 ? `${names.slice(0, 2).map(q).join(', ')} and ${names.length - 2} more` : list(names.map(q)));

/** Time in focus said roughly: under an hour as it is, else to the nearest hour, with "About" when rounded (review L3). */
const focusWords = (minutes) => {
  const said = minutes < 60 ? minutes : Math.round(minutes / 60) * 60;
  return said === minutes ? capital(minutesWords(said)) : `About ${minutesWords(said)}`;
};

/**
 * The lines of the week, from the facts (readWeekFacts): done (each task once; the project with most
 * named when two or more of them are in it), focus, dates met, projects finished, things done at
 * home, what Flow learned that is in force. → [{ term, …, said }]
 */
export function weekLines(f) {
  const lines = [];
  if (f.done.length) {
    // By project, not by name: two projects of one name are two (review L6).
    const counts = new Map();
    for (const t of f.done) if (t.project_name != null) {
      const key = t.project_id ?? t.project_name;
      counts.set(key, { id: t.project_id, name: t.project_name, count: (counts.get(key)?.count ?? 0) + 1 });
    }
    const [top] = [...counts.values()].sort((a, b) => b.count - a.count || byName(a.name, b.name) || byName(a.id, b.id));
    const project = top && top.count >= 2 ? { ...(top.id != null ? { id: top.id } : {}), name: top.name, count: top.count } : null;
    const count = f.done.length === 1 ? 'one task done' : `${f.done.length} tasks done`;
    lines.push({ term: 'week_done', count: f.done.length, project, said: `In the last seven days: ${count}${project ? `, ${project.count} of them in ${q(project.name)}` : ''}.` });
  }
  const focus = Math.floor(f.focus_ms / MIN);
  if (focus >= LEAST_FOCUS) lines.push({ term: 'week_focus', minutes: focus, said: `${focusWords(focus)} in focus.` });
  const met = f.dated.filter((t) => t.completed_at != null && t.completed_at <= t.deadline_ts).length;
  if (met) lines.push({ term: 'week_dates', count: met, said: met === 1 ? 'One date met.' : `${met} dates met.` });
  if (f.finished.length) {
    const names = f.finished.map((p) => p.name);
    lines.push({ term: 'week_projects', projects: f.finished.map((p) => ({ id: p.id, name: p.name })), said: `${named(names)} ${names.length === 1 ? 'is' : 'are'} finished.` });
  }
  if (f.home) lines.push({ term: 'week_home', count: f.home, said: `At home: ${f.home === 1 ? 'one thing' : `${f.home} things`} done.` });
  if (f.learned.length) {
    // A fall is said as less extra time, never as more (review L4); rises first.
    const groups = f.learned.map((r) => ({ scope: r.scope, key: r.key, name: r.name, ...(r.from != null ? { from: r.from, to: r.to } : {}) }));
    const fell = (g) => g.to < g.from;
    const namesOf = (some) => {
      const names = some.map(groupName);
      return names.length > 2 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : list(names);
    };
    const rises = groups.filter((g) => !fell(g));
    const falls = groups.filter(fell);
    const said = !falls.length ? `Flow now allows more time before a date for ${namesOf(rises)}.`
      : !rises.length ? `Flow now allows less extra time before a date for ${namesOf(falls)}.`
        : `Flow now allows more time before a date for ${namesOf(rises)}, and less extra time for ${namesOf(falls)}.`;
    lines.push({ term: 'week_learned', groups, said });
  }
  const estimate = estimateLine(f);
  if (estimate) lines.push(estimate);
  return lines;
}

/** The project a suggestion names among several: the oldest last activity, then the name. */
const oldest = (projects) => [...projects].sort((a, b) => (a.last_activity_at ?? a.created_at ?? 0) - (b.last_activity_at ?? b.created_at ?? 0) || byName(a.name, b.name))[0];
const marked = (f, kind) => f.projects.filter((p) => p.status === 'active' && p.marks.some((m) => m.kind === kind));

/**
 * The one suggestion, the first that applies: a date that no longer fits; an active project untouched
 * (pause it); one with time going in and nothing finished; one with no time ahead; more to do than
 * time. → { term, …, said } | null
 */
export function suggestionOf(f) {
  const [date] = f.caution;
  if (date) return { term: 'suggest_date', task_id: date.task_id, said: `${q(date.title)} no longer fits before its date. Open it to see what would make room.` };
  const untouched = oldest(marked(f, 'untouched'));
  if (untouched) {
    const { days } = untouched.marks.find((m) => m.kind === 'untouched');
    return { term: 'suggest_pause', project_id: untouched.id, said: `${q(untouched.name)} has not been touched for ${Math.floor(days / 7)} weeks. You could pause it.` };
  }
  const finish = oldest(marked(f, 'no_finish'));
  if (finish) return { term: 'suggest_finish', project_id: finish.id, said: `Time went into ${q(finish.name)} and nothing in it was finished in two weeks. You could pick one task to finish.` };
  const time = oldest(marked(f, 'no_time_ahead'));
  if (time) return { term: 'suggest_time', project_id: time.id, said: `${q(time.name)} has no time planned in the next seven days.` };
  if (f.overload) return { term: 'overload', said: 'There is more to do than time to do it in.' };
  return null;
}

/**
 * The last seven days as GET /api/briefing?kind=week and "how did my week go" answer them. Every line
 * is shown; `spoken` joins the lines in order while the whole, with the suggestion (always kept),
 * stays under MAX_WORDS. → { kind: 'week', from, to, status, unknowns, lines, suggestion, spoken }
 */
export function weekOf(f) {
  const lines = weekLines(f);
  const suggestion = suggestionOf(f);
  let used = suggestion ? words(suggestion.said) : 0;
  const said = [];
  for (const line of lines) {
    if (used + words(line.said) >= MAX_WORDS) continue;
    said.push(line.said);
    used += words(line.said);
  }
  const spoken = [...said, ...(suggestion ? [suggestion.said] : [])].join(' ') || EMPTY_WEEK;
  return { kind: 'week', from: f.from, to: f.to, status: f.status, unknowns: f.unknowns, lines, suggestion, spoken };
}
