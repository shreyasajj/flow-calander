// The day in brief and the day in review, said when asked; and "nothing more is owed today", an
// answer and never a row (docs/superpowers/plans/2026-12-12-phase-7.md, Tasks 19 and 20, and the
// "Phase 7b addendum" D28 and N31). Pure: the facts are read by today.js readBriefingFacts; this
// reads no clock and touches no database. Each line is said only when it has something to say, in
// a fixed order, while the whole stays under 60 words. Nothing here is pushed: it is called by GET
// /api/briefing, by the intents that ask, and by "anything I should know", and by nothing else.
import { nudgeWords } from './nudge-words.js';
import { sayTime, untilTime, atTime, list, minutesWords, capital } from './words.js';
import { briefLine, pastLine, eveningLine, BRIEF_NAMED } from './upkeep.js';
import { briefWords } from './learning.js';

/** A brief is said in fewer words than this. */
export const MAX_WORDS = 60;
export const KINDS = ['morning', 'evening', 'week'];
const ASK = 'Anything on your mind? Say it and I\'ll keep it.';
const words = (text) => text.split(/\s+/).filter(Boolean).length;
/** A title in a brief: at most TITLE_WORDS words and TITLE_CHARS characters, an ellipsis when cut, never left out (review L7). */
export const TITLE_WORDS = 6;
export const TITLE_CHARS = 40;
export function q(title) {
  const all = String(title ?? '').replace(/\s+/g, ' ').trim();
  let t = all.split(' ').slice(0, TITLE_WORDS).join(' ');
  if (t.length > TITLE_CHARS) {
    const cut = t.slice(0, TITLE_CHARS - 1);
    t = cut.includes(' ') ? cut.slice(0, cut.lastIndexOf(' ')) : cut;
  }
  return `‘${t.length < all.length ? `${t}…` : t}’`;
}

/**
 * Nothing more is owed today, or null. Only when the answer is not an estimate (an item open in the
 * inbox aside: it is said as the second sentence), the rest of the day is free up to its end, no fixed
 * date is cautioned, and something was owed today (an event attended that ended today, or a task with
 * a date done today). → null | { reason: [{ term: 'day_clear' }, { term: 'inbox_open', count }?] }
 */
export function dayClearOf(facts, { dayEnd }) {
  const unknown = facts.unknowns.filter((u) => u.type !== 'inbox_open');
  const { freedom } = facts;
  if (unknown.length || !freedom.free || (freedom.until != null && freedom.until < dayEnd) || freedom.caution.length) return null;
  if (!facts.attendedEndedToday && !facts.datedDoneToday) return null;
  const inbox = facts.unknowns.find((u) => u.type === 'inbox_open');
  return { reason: [{ term: 'day_clear' }, ...(inbox ? [{ term: 'inbox_open', count: inbox.count }] : [])] };
}

/** The sentence of dayClearOf, or null. */
export function dayClearWords(facts, { dayEnd, now }) {
  const clear = dayClearOf(facts, { dayEnd });
  return clear ? nudgeWords('day_clear', clear.reason, { now }).detail : null;
}

/** "This is an estimate" with what is missing, or null. */
export function estimateLine({ status, unknowns }) {
  if (status !== 'estimated') return null;
  return { term: 'estimate', unknowns: unknowns.map((u) => u.type), said: 'This is an estimate: some of what you told Flow is not sorted yet.' };
}

/** Morning: commitments, work hours, the top of the list, free time, caution, overload, the inbox, estimate. */
function morningLines(f, now) {
  const lines = [];
  if (f.events.length) {
    const [first] = f.events;
    const leave = first.leave_at < first.start_ts ? `, leave at ${sayTime(first.leave_at)}` : '';
    lines.push({ term: 'commitments', count: f.events.length, first: { id: first.id, title: first.title, start_ts: first.start_ts, leave_at: first.leave_at },
      said: `${f.events.length === 1 ? 'One commitment' : `${f.events.length} commitments`}: ${q(first.title)} at ${sayTime(first.start_ts)}${leave}.` });
  }
  // Work hours only while some are ahead (review L7: never "Work from 9 AM to 5 PM." at 7 PM).
  if (f.workHours && f.workHours.to > now) lines.push({ term: 'work_hours', from: f.workHours.from, to: f.workHours.to, said: `Work from ${sayTime(f.workHours.from)} to ${sayTime(f.workHours.to)}.` });
  const next = f.today.next_action;
  const owed = f.today.obligations.find((o) => o.task_id !== next?.task_id);
  if ((next && next.kind === 'task') || owed) {
    const parts = [...(next?.kind === 'task' ? [`start with ${q(next.title)}`] : []), ...(owed ? [`${q(owed.title)} is due ${atTime(owed.deadline_ts, now)}`] : [])];
    lines.push({ term: 'top', next: next?.kind === 'task' ? { task_id: next.task_id, title: next.title } : null, owed: owed ? { task_id: owed.task_id, title: owed.title, deadline_ts: owed.deadline_ts } : null,
      said: `${capital(parts.join('; '))}.` });
  }
  const open = f.today.freedom.open_minutes_today;
  if (open >= 15) lines.push({ term: 'free', open_minutes: open, said: `${capital(minutesWords(open))} of your own time today.` });
  const caution = f.today.freedom.caution;
  if (caution.length) lines.push({ term: 'caution', tasks: caution.map((c) => ({ task_id: c.task_id, title: c.title })), said: `${q(caution[0].title)} no longer fits before its date.`, kept: true });
  if (f.today.overload) lines.push({ term: 'overload', said: 'There is more to do than time to do it in.' });
  const inbox = f.unknowns.find((u) => u.type === 'inbox_open');
  if (inbox) lines.push({ term: 'inbox_open', count: inbox.count, said: `${inbox.count === 1 ? 'One thing' : `${inbox.count} things`} in the inbox to sort.` });
  const estimate = estimateLine(f);
  if (estimate) lines.push(estimate);
  // Phase 10: at home, the session's few, then what is past its longest gap (both SPARE, in that order).
  const home = briefLine(f.upkeep);
  const brief = (xs) => xs.map((x) => ({ id: x.id, name: x.name }));
  if (home) lines.push({ term: 'upkeep', items: brief(f.upkeep.session), minutes: f.upkeep.session_minutes, past: brief(f.upkeep.past), said: home });
  const past = pastLine(f.upkeep);
  if (past) lines.push({ term: 'upkeep_past', items: brief(f.upkeep.past.slice(0, BRIEF_NAMED)), said: past });
  // Phase 11: what Flow learned and set this morning, the first named (SPARE, the last to be kept).
  const learned = f.learned ?? [];
  if (learned.length) lines.push({ term: 'learned', changes: learned, said: `${briefWords(learned[0])}${learned.length > 1 ? ` And ${learned.length - 1} more.` : ''}` });
  return lines;
}

/** Terms said only when the rest leaves room (8a: the notes of the day). */
const SPARE = new Set(['notes', 'upkeep', 'upkeep_past', 'upkeep_done', 'learned']);

/** Evening: what was done, what was owed today and where the plan now holds it, tomorrow; nothing more is owed when it is so. */
function eveningLines(f, now) {
  const lines = [];
  // A review never counts what was not done: with nothing done there is no done line at all.
  if (f.done.length) {
    const named = list(f.done.slice(0, 2).map((t) => q(t.title)));
    const more = f.done.length > 2 ? ` and ${f.done.length - 2} more` : '';
    const worked = f.worked_minutes >= 15 ? ` ${capital(minutesWords(f.worked_minutes))} in focus.` : '';
    lines.push({ term: 'done', count: f.done.length, titles: f.done.slice(0, 2).map((t) => t.title), worked_minutes: f.worked_minutes, said: `Done today: ${named}${more}.${worked}` });
  }
  // 8a: the projects a note was left for today, after the done line (the first to give way: SPARE).
  if (f.noted.length) {
    const more = f.noted.length > 2 ? ` and ${f.noted.length - 2} more` : '';
    lines.push({ term: 'notes', projects: f.noted.slice(0, 2), said: `Notes left for ${list(f.noted.slice(0, 2).map(q))}${more}.` });
  }
  for (const o of f.owedOpen.slice(0, 2)) {
    lines.push(o.planned_at != null
      ? { term: 'planned_next', task_id: o.task_id, title: o.title, at: o.planned_at, said: `${q(o.title)} is planned for ${untilTime(o.planned_at, now)}.` }
      : { term: 'owed_done', task_id: o.task_id, title: o.title, said: `${q(o.title)} is open.` });
  }
  // Phase 10: what was done at home today, never what was not (SPARE).
  const home = eveningLine(f.upkeep);
  if (home) lines.push({ term: 'upkeep_done', items: f.upkeep.done_today.map((x) => ({ id: x.id, name: x.name })), said: home });
  const t = f.tomorrow;
  if (t.first_commitment || t.first_owed) {
    const parts = [...(t.first_commitment ? [`${q(t.first_commitment.title)} ${atTime(t.first_commitment.start_ts, now)}`] : []),
      ...(t.first_owed ? [`${q(t.first_owed.title)} due ${untilTime(t.first_owed.deadline_ts, now)}`] : [])];
    lines.push({ term: 'tomorrow', first_commitment: t.first_commitment, first_owed: t.first_owed, said: `Next: ${parts.join('; ')}.` });
  }
  const clear = dayClearOf(f, { dayEnd: f.dayEnd });
  if (clear) lines.push({ term: 'day_clear', reason: clear.reason, said: nudgeWords('day_clear', clear.reason, { now }).detail });
  return lines;
}

/**
 * The brief (morning) or the review (evening), from the facts (today.js readBriefingFacts).
 * `facts.asked`: the closing question was said already this day (review L7: at most once a day).
 * A line `kept` (a date that no longer fits) is said whatever else fits; the others in their order
 * while the whole stays under MAX_WORDS.
 * → { kind, day, status, unknowns, lines: [{ term, …, said }], spoken (under 60 words), asks }
 */
export function briefingOf(kind, facts, now) {
  const all = kind === 'morning' ? morningLines(facts, now) : eveningLines(facts, now);
  const close = kind === 'evening' && !facts.asked ? ASK : '';
  const reserved = all.filter((l) => l.kept).reduce((n, l) => n + words(l.said), 0);
  const chosen = new Set(all.filter((l) => l.kept));
  let used = reserved + words(close);
  // A line of SPARE is offered the room last, so it is the first to give way.
  const offered = all.filter((l) => !l.kept);
  for (const line of [...offered.filter((l) => !SPARE.has(l.term)), ...offered.filter((l) => SPARE.has(l.term))]) {
    if (used + words(line.said) >= MAX_WORDS) continue;
    chosen.add(line);
    used += words(line.said);
  }
  const kept = all.filter((l) => chosen.has(l));
  let spoken = kept.map((l) => l.said).join(' ');
  if (!kept.length && kind === 'morning') spoken = 'Nothing is planned today.';
  spoken = [spoken, close].filter(Boolean).join(' ');
  return { kind, day: facts.day, status: facts.status, unknowns: facts.unknowns, lines: kept.map(({ said, kept: _, ...line }) => line), spoken, asks: Boolean(close) };
}
