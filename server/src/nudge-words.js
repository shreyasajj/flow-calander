// What a nudge says (docs/superpowers/plans/2026-12-12-phase-7.md, "Words"), made from its kind, its
// reason and the titles of its subject, and nothing else: the same stored row always says the same.
// One fact and at most one reason; a time where there is one ("about" for an estimate); no judgement,
// no count of things not done, no exclamation mark. `title` and `body` name no task, event or project
// (they are what a locked screen or a speaker may say); `detail` quotes the title. Pure.
import { ANSWERS, askAgainAt } from './nudges.js';
import { sayTime, dayWords, atTime, untilTime } from './words.js';
import { rememberedWhy } from './places.js';

const MINUTE = 60 * 1000;

/** Longest title, body and detail; longest quoted title. */
export const LIMITS = { title: 40, body: 140, detail: 140, quoted: 40 };
/** Words a nudge never uses, as whole words outside a quoted title (lower case). */
export const NEVER = ['missed', 'failed', 'overdue', 'late', 'behind', 'again', 'still', 'yet', 'finally', 'only', 'forgot', "don't forget", 'reminder',
  'you should', 'you must', 'you need to', 'you have to', 'hurry', 'urgent', 'wasted', 'lazy', 'great job', 'well done'];
/** The button of each answer. */
export const VERB_TITLES = { start: 'Start', not_now: 'Not now', done: 'Done', ack: 'OK', let_slip: 'Let it slip', arrived: "It's here", later: 'Ask in a week' };
/** Said to an answer on a nudge that was withdrawn or has expired. */
export const NO_LONGER = 'That one no longer applies.';
/**
 * Ask in a week on a follow-up whose time was moved since (review M4): the task waits, so it does not
 * "no longer apply"; it is changed in Flow. Names the task only through `name` (quote: "this" unnamed).
 */
export const movedWords = (name) => `${capital(name)} waits, and its follow-up was set to another time since. Open Flow to change it.`;

/** The quoted title of a subject; one no longer in Flow is "a task that was removed" (or an event); none, "this". */
const nameOf = (subject, titles) => {
  if (subject && !(subject.id in titles)) return `${subject.type === 'event' ? 'an event' : 'a task'} that was removed`;
  return quote(subject ? titles[subject.id] : null);
};
/** A title quoted, cut at LIMITS.quoted characters (an ellipsis when cut); "this" without one. */
export function quote(title) {
  const t = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return 'this';
  return `‘${t.length > LIMITS.quoted ? `${t.slice(0, LIMITS.quoted - 1)}…` : t}’`;
}
const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const term = (reason, name) => reason.find((r) => r.term === name);
/** "today 5 PM", "tomorrow 9 AM", "Friday 12 PM", "Friday 17 January 12 PM". */
const dayAndTime = (ts, now) => {
  const day = dayWords(ts, now).replace(/^on /, '');
  return day ? `${day} ${sayTime(ts)}` : `today ${sayTime(ts)}`;
};
/** "Friday", "tomorrow", "today": the day of a date. */
const dayOf = (ts, now) => dayWords(ts, now).replace(/^on /, '') || 'today';
/** The day a wait began: with its year when that was more than a year ago (review L9), "Sunday 3 December 2028". */
const sinceDay = (ts, now) => (now - ts > 365 * 24 * 60 * 60 * 1000 ? `${dayOf(ts, now)} ${new Date(ts).getFullYear()}` : dayOf(ts, now));
/** Whether a start leaves room to spare: its margin, when the reason holds one. */
const spare = (reason) => term(reason, 'past_recommended_start')?.margin_minutes > 0;
const about = (estimated) => (estimated ? 'about ' : '');
const minutes = (n) => (n === 1 ? '1 minute' : `${n} minutes`);
/** Who or what a task waits on, cut at LIMITS.quoted characters (an ellipsis when cut). */
const onWhom = (on) => {
  const t = String(on ?? '').replace(/\s+/g, ' ').trim();
  return t.length > LIMITS.quoted ? `${t.slice(0, LIMITS.quoted - 1)}…` : t;
};
/** "Wednesday 23 December". */
const dateOf = (ts) => {
  const d = new Date(ts);
  return `${d.toLocaleDateString('en-US', { weekday: 'long' })} ${d.getDate()} ${d.toLocaleDateString('en-US', { month: 'long' })}`;
};
/** How short a date is: in minutes up to an hour and a half, else in hours ("about" when not whole). */
const shortBy = (n) => (n <= 90 ? minutes(n) : `${n % 60 ? 'about ' : ''}${Math.round(n / 60)} hours`);

/**
 * What a nudge of `kind` says, from its reason. → { title, body, detail, actions: [{ verb, title }] }
 * facts = { now (the moment it is said for: its due_at), titles: { [id]: title }, subject: { type, id } | null, estimated }
 */
export function nudgeWords(kind, reason, { now, titles = {}, subject = null, estimated = false }) {
  const name = nameOf(subject, titles);
  const deadline = term(reason, 'deadline');
  const due = deadline ? dayAndTime(deadline.deadline_ts, now) : null;
  const words = TEMPLATES[kind](reason, { now, name, due, deadline, estimated });
  const waits = term(reason, 'waits');
  return { ...words, ...(waits ? { detail: withWaits(words.detail, waits) } : {}), actions: actionsOf(kind) };
}

/**
 * A detail with what its task waits on after it (review M5: a dated task that waits is still told
 * its last call and that its date no longer fits, and is told that it waits): "It waits on Sam." or
 * "It waits until ‘Draft’ is done.", the name cut to keep the detail within LIMITS.detail; "It waits."
 * when nothing of it fits.
 */
function withWaits(detail, { on = null, after = null }) {
  const room = LIMITS.detail - detail.length;
  const fit = (text, wrap) => {
    const left = room - wrap('').length;
    if (left < 4) return null;
    const t = String(text).replace(/\s+/g, ' ').trim();
    return wrap(t.length > left ? `${t.slice(0, left - 1)}…` : t);
  };
  const said = on != null ? fit(on, (x) => ` It waits on ${x}.`) : fit(after, (x) => ` It waits until ‘${x}’ is done.`);
  return `${detail}${said ?? (room >= 10 ? ' It waits.' : '')}`;
}

/** The buttons a kind offers: [{ verb, title }]. */
export const actionsOf = (kind) => ANSWERS[kind].map((verb) => ({ verb, title: VERB_TITLES[verb] }));

const TEMPLATES = {
  leave(reason, { name }) {
    const leave = term(reason, 'leave_by');
    const starts = leave?.start_ts ?? term(reason, 'starts').start_ts;
    const at = sayTime(starts);
    // Phase 12a: a way there remembered for the event's place says so, where it was used.
    const go = leave ? ` Leave by ${sayTime(leave.at)}${leave.remembered ? ', as last time' : ''}.` : '';
    if (term(reason, 'pinned')) {
      return {
        title: leave ? 'Time to leave' : 'Up next',
        body: leave ? `Leave by ${sayTime(leave.at)} for your pinned block at ${at}.` : `Your pinned block starts at ${at}.`,
        detail: `${capital(name)} at ${at}, as you pinned it.${go}`,
      };
    }
    if (leave) return { title: 'Time to leave', body: `Leave by ${sayTime(leave.at)} for your ${at} appointment.`, detail: `${capital(name)} at ${at}.${go}` };
    return { title: 'Starting soon', body: `Your appointment starts at ${at}.`, detail: `${capital(name)} at ${at}.` };
  },
  up_next(reason, { name, due }) {
    const block = term(reason, 'planned_next');
    return {
      title: 'Up next',
      body: `Your next block starts at ${sayTime(block.start_ts)}.`,
      detail: `${capital(name)} ${sayTime(block.start_ts)} to ${sayTime(block.end_ts)}.${due ? ` Due ${due}.` : ''}`,
    };
  },
  start(reason, { name, due }) {
    return { title: 'A good time to start', body: 'Something with a date is best started now.', detail: `${capital(name)} is due ${due}.${spare(reason) ? ' Starting now leaves room to spare.' : ''}` };
  },
  last_call(reason, { now, name, deadline, estimated }) {
    // Now keeps it (E1). Firm (none later fits however the rest moves, review M4): "any later and it
    // does not fit"; else the surest moment, said as that. A row from before `firm` was firm.
    const latest = term(reason, 'latest_start');
    if (latest.now && latest.firm === false) {
      return {
        title: 'Best started now',
        body: 'Start now to be sure of a fixed date.',
        detail: `Start ${name} now to be sure of ${dayAndTime(deadline.deadline_ts, now)}.`,
      };
    }
    if (latest.now) {
      return {
        title: 'The last moment to start',
        body: 'Starting now keeps a fixed date. Any later and it does not fit.',
        detail: `Starting ${name} now keeps ${dayAndTime(deadline.deadline_ts, now)}. Any later and it does not fit.`,
      };
    }
    const by = `${about(estimated)}${sayTime(term(reason, 'latest_start').at)}`;
    // Unconfirmed (Phase 12b E3): the quick latest start is the last moment with everything else
    // dropped, and the whole planner may need an earlier one; it is said as what should keep the date.
    if (estimated) {
      return {
        title: 'The last moment to start',
        body: `Starting by ${by} should keep a fixed date.`,
        detail: `Starting ${name} by ${by} should keep ${dayAndTime(deadline.deadline_ts, now)}.`,
      };
    }
    return {
      title: 'The last moment to start',
      body: `Starting by ${by} keeps a fixed date. After that it does not fit.`,
      detail: `Starting ${name} by ${by} keeps ${dayAndTime(deadline.deadline_ts, now)}. After that it does not fit.`,
    };
  },
  at_risk(reason, { name, due }) {
    const { short_minutes: short, options } = term(reason, 'at_risk');
    const fix = options > 1 ? 'Flow has ways to fix it.' : options === 1 ? 'Flow has a way to fix it.' : 'Open Flow to see what is in the way.';
    const open = options > 1 ? `Open Flow for ${options} ways to fix it.` : options === 1 ? 'Open Flow for a way to fix it.' : 'Open Flow to see what is in the way.';
    if (short <= 1) return { title: 'A date no longer fits', body: `A fixed date no longer fits. ${fix}`, detail: `${capital(name)} no longer fits before ${due}. ${open}` };
    return { title: 'A date no longer fits', body: `A fixed date is ${shortBy(short)} short. ${fix}`, detail: `${capital(name)} is ${shortBy(short)} short of ${due}. ${open}` };
  },
  day_clear(reason) {
    const inbox = term(reason, 'inbox_open')?.count ?? 0;
    const rest = 'The rest of today is yours.';
    const extra = inbox > 1 ? ` ${inbox} things in the inbox are not sorted.` : inbox === 1 ? ' One thing in the inbox is not sorted.' : '';
    return { title: 'Nothing more is owed today', body: rest, detail: `${rest}${extra}` };
  },
  message() {
    return { title: 'Flow', body: 'A message is in Flow.', detail: 'A message is in Flow.' };
  },
  // Phase 8b: title and body name nobody (a locked screen may show them).
  follow_up(reason, { now, name }) {
    const { on, since } = term(reason, 'waiting');
    return { title: 'A follow-up you asked for', body: 'Something you are waiting for: has it come?', detail: `${capital(name)} waits on ${onWhom(on)} since ${sinceDay(since, now)}. Has it come?` };
  },
};

/**
 * What is said back to an answer. silencedUntil: what not_now set (the last call's due_at, or the end
 * of the owner's day: `dayEnd`); titles: { [id]: title }. `later` says the day it moved the follow-up
 * to, from the row's answered_at once answered (a second press), else from now. → string
 */
export function saidBack(verb, nudge, { now, silencedUntil = null, dayEnd = null, titles = {} }) {
  const name = quote(nudge.subject_id ? titles[nudge.subject_id] : null);
  if (verb === 'not_now') {
    if (silencedUntil != null && silencedUntil !== dayEnd) {
      const deadline = term(nudge.reason, 'deadline');
      return `OK. I'll say it once more ${atTime(silencedUntil, now)}, the last moment that keeps ${deadline ? dayOf(deadline.deadline_ts, now) : 'its date'}.`;
    }
    return 'OK. Nothing more about this today.';
  }
  if (verb === 'let_slip') return `OK. Nothing more about ${name} unless its date changes.`;
  if (verb === 'start') return `Started ${name}.`;
  if (verb === 'done') return `${capital(name)} is done.`;
  if (verb === 'arrived') return `OK. ${capital(name)} no longer waits.`;
  if (verb === 'later') return `OK. I'll ask on ${dateOf(askAgainAt(nudge.answered_at ?? now))}.`;
  return 'OK.';
}

/** Said when quiet is turned on (until a time) or off (null). A last call, at stake, is said through quiet. */
export function quietWords(until, now) {
  if (until == null) return "I'll speak up when something needs you.";
  return `Quiet until ${untilTime(until, now)}, except when it is time to leave or a fixed date is at stake.`;
}

/** One sentence of why a nudge was said, from its reason alone. */
export function becauseWords(kind, reason, { now, titles = {}, subject = null }) {
  const name = nameOf(subject, titles);
  const deadline = term(reason, 'deadline');
  const due = deadline ? dayAndTime(deadline.deadline_ts, now) : null;
  switch (kind) {
    case 'leave': {
      const leave = term(reason, 'leave_by');
      const starts = sayTime(leave?.start_ts ?? term(reason, 'starts').start_ts);
      if (term(reason, 'pinned')) return `You pinned ${name} for ${starts}${leave ? `, and it takes until then to get there from ${sayTime(leave.at)}` : ''}.`;
      if (!leave) return `${capital(name)} starts at ${starts}.`;
      const remembered = leave.remembered ? ` ${rememberedWhy(Math.round((leave.start_ts - leave.at) / MINUTE))}` : '';
      return `${capital(name)} starts at ${starts}, and getting there takes from ${sayTime(leave.at)}.${remembered}`;
    }
    case 'up_next': return `${capital(name)} is the next thing planned, at ${sayTime(term(reason, 'planned_next').start_ts)}.`;
    case 'start': return spare(reason) ? `${capital(name)} is due ${due}, and starting now leaves room to spare.` : `${capital(name)} is due ${due}, and now is a good time to start.`;
    case 'last_call': {
      const latest = term(reason, 'latest_start');
      if (latest.now && latest.firm === false) return `Started now, ${name} is sure to fit before ${due}.`;
      return latest.now ? `Started any later than now, ${name} does not fit before ${due}.` : `Started after ${sayTime(latest.at)}, ${name} does not fit before ${due}.`;
    }
    case 'at_risk': {
      const short = term(reason, 'at_risk').short_minutes;
      return short <= 1 ? `${capital(name)} no longer fits before ${due}.` : `${capital(name)} is ${shortBy(short)} short of ${due}.`;
    }
    case 'day_clear': return 'Nothing owed is left for today.';
    case 'follow_up': return `You asked to be told now about ${name}, which waits on ${onWhom(term(reason, 'waiting').on)}.`;
    default: return 'A message for you.';
  }
}
