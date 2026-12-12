// The day in brief and the day in review, said when asked; and "nothing more is owed today", an
// answer and never a row (docs/superpowers/plans/2026-12-12-phase-7.md, Tasks 19 and 20, and the
// "Phase 7b addendum" D28 and N31). Pure: the facts are read by today.js readBriefingFacts; this
// reads no clock and touches no database. Each line is said only when it has something to say, in
// a fixed order, while the whole stays under 60 words. Nothing here is pushed: it is called by GET
// /api/briefing, by the intents that ask, and by "anything I should know", and by nothing else.
import { nudgeWords } from './nudge-words.js';
import { sayTime, untilTime, atTime, q, list, minutesWords, capital } from './words.js';

/** A brief is said in fewer words than this. */
export const MAX_WORDS = 60;
export const KINDS = ['morning', 'evening'];
const ASK = 'Anything on your mind? Say it and I\'ll keep it.';
const words = (text) => text.split(/\s+/).filter(Boolean).length;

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
function estimateLine({ status, unknowns }) {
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
  if (f.workHours) lines.push({ term: 'work_hours', from: f.workHours.from, to: f.workHours.to, said: `Work from ${sayTime(f.workHours.from)} to ${sayTime(f.workHours.to)}.` });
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
  if (caution.length) lines.push({ term: 'caution', tasks: caution.map((c) => ({ task_id: c.task_id, title: c.title })), said: `${q(caution[0].title)} no longer fits before its date.` });
  if (f.today.overload) lines.push({ term: 'overload', said: 'There is more to do than time to do it in.' });
  const inbox = f.unknowns.find((u) => u.type === 'inbox_open');
  if (inbox) lines.push({ term: 'inbox_open', count: inbox.count, said: `${inbox.count === 1 ? 'One thing' : `${inbox.count} things`} in the inbox to sort.` });
  const estimate = estimateLine(f);
  if (estimate) lines.push(estimate);
  return lines;
}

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
  for (const o of f.owedOpen.slice(0, 2)) {
    lines.push(o.planned_at != null
      ? { term: 'planned_next', task_id: o.task_id, title: o.title, at: o.planned_at, said: `${q(o.title)} is planned for ${untilTime(o.planned_at, now)}.` }
      : { term: 'owed_done', task_id: o.task_id, title: o.title, said: `${q(o.title)} was due today and is not done.` });
  }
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
 * → { kind, day, status, unknowns, lines: [{ term, …, said }], spoken (under 60 words) }
 */
export function briefingOf(kind, facts, now) {
  const all = kind === 'morning' ? morningLines(facts, now) : eveningLines(facts, now);
  const close = kind === 'evening' ? ASK : '';
  const kept = [];
  let spoken = '';
  for (const line of all) {
    const next = [spoken, line.said].filter(Boolean).join(' ');
    if (words([next, close].filter(Boolean).join(' ')) >= MAX_WORDS) continue;
    kept.push(line);
    spoken = next;
  }
  if (!kept.length && kind === 'morning') spoken = 'Nothing is planned today.';
  spoken = [spoken, close].filter(Boolean).join(' ');
  return { kind, day: facts.day, status: facts.status, unknowns: facts.unknowns, lines: kept.map(({ said, ...line }) => line), spoken };
}
