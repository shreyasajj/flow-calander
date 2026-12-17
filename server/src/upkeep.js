// What is kept up at home (docs/superpowers/plans/2026-12-18-phase-10.md, Task 2): what is due, and
// today's few, read from a list with dates. Pure: no clock, no database. Days are the owner's days
// (day-windows.js dayOf), counted as calendar dates, never as spans of 24 hours, so a day the clocks
// change is one day like any other. Nothing here is stored: the session is a reading.
import { dayOf } from './day-windows.js';
import { contentWords, plainWords, nameFit, bare } from './naming.js';
import { stem } from './memory.js';
import { list, capital } from './words.js';

const DAY = 24 * 60 * 60 * 1000;
/** The limits of an item's fields, and of the list. */
export const LIMITS = { name: 60, note: 200, every: [1, 365], max: 730, minutes: [5, 240], step: 5, items: 60, batch: 20 };
/** The daily budget's default, as the profile key upkeep.minutes has it. */
export const BUDGET_DEFAULT = 25;
/** How many a brief names before "and N more". */
export const BRIEF_NAMED = 2;

/**
 * The starter list: name, every N days, at most M days, minutes, and in how many days it is first due.
 * Its load (loadOf) is within the default budget, every item fits that budget (none is past its gap
 * for want of room), and the first due days are spread, so day one is trash and dishes, not ten things
 * at once (review M4; tests hold all three, and sixty days of it with the session done each day).
 */
export const STARTER = [
  ['Dishes', 1, 2, 5, 0], ['Trash', 3, 5, 5, 0], ['Kitchen', 3, 6, 10, 1], ['Plants', 3, 6, 5, 2], ['Tidying', 4, 8, 10, 3],
  ['Laundry', 7, 10, 20, 4], ['Vacuuming', 7, 14, 15, 5], ['Bathroom', 7, 14, 20, 6], ['Bedroom', 7, 14, 10, 2], ['Appliance care', 90, 120, 20, 30],
].map(([name, every, max, minutes, dueIn]) => ({ name, every_days: every, max_days: max, minutes, due_in_days: dueIn }));

/** A day's name ('YYYY-MM-DD') as a number of days, and back: calendar arithmetic, never milliseconds of a local day. */
const dayNumber = (day) => {
  const [y, m, d] = day.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / DAY;
};
const dayName = (n) => new Date(n * DAY).toISOString().slice(0, 10);
/** The day `n` days after `day`. */
export const addDays = (day, n) => dayName(dayNumber(day) + n);
/** The days from `a` to `b`. */
export const daysBetween = (a, b) => dayNumber(b) - dayNumber(a);

/**
 * Where an item stands on `today` (the owner's day). → { state, days_since, due_day }:
 * 'paused'; 'done_today' (done on today); 'fresh' (days_since < every_days); 'due' (< max_days);
 * 'over' (past its longest gap). An item is counted from `created_at`: when it was made, resumed
 * (review L5) or, from the starter list, first due (review M4); it is due that day. The base day is
 * the later of the day it was last done and that day less every_days.
 */
export function stateOf(item, today, rollover) {
  const done = item.last_done_at == null ? null : dayOf(item.last_done_at, rollover);
  const counted = addDays(dayOf(item.created_at, rollover), -item.every_days);
  const base = done !== null && done > counted ? done : counted;
  const since = daysBetween(base, today);
  const out = { days_since: since, due_day: addDays(base, item.every_days) };
  if (item.paused) return { state: 'paused', ...out };
  if (done === today) return { state: 'done_today', ...out };
  if (since < item.every_days) return { state: 'fresh', ...out };
  return { state: since < item.max_days ? 'due' : 'over', ...out };
}

const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
/**
 * The order of urgency of two items with their states: past the longest gap before due; then the
 * share of the interval gone (days_since / every_days), compared exactly as fractions; then days_since;
 * then the name; then the id.
 */
export const urgency = (a, b) => (a.state === 'over' ? 0 : 1) - (b.state === 'over' ? 0 : 1)
  || b.days_since * a.every_days - a.days_since * b.every_days
  || b.days_since - a.days_since
  || byName(a, b);

/** Each item with its state on `today`. */
export const withStates = (items, today, rollover) => items.map((item) => ({ ...item, ...stateOf(item, today, rollover) }));

/** The items in the order the list shows them: due and past their gap by urgency, then the rest by the day due, then paused. */
export function ordered(items) {
  const rank = (x) => (x.state === 'paused' ? 2 : x.state === 'due' || x.state === 'over' ? 0 : 1);
  return [...items].sort((a, b) => rank(a) - rank(b) || (rank(a) === 0 ? urgency(a, b) : rank(a) === 1 ? daysBetween(b.due_day, a.due_day) || byName(a, b) : byName(a, b)));
}

const brief = (x) => ({ id: x.id, name: x.name, minutes: x.minutes });

/**
 * Today's few (Decision 5): the most due first, stopping at the first that does not fit what is left
 * of the budget; an item longer than the whole budget is never in a session. → { budget_minutes,
 * done_minutes, session: [{ id, name, minutes }], session_minutes, past: [{ id, name, minutes }] (every
 * item past its longest gap not in the session), more_due (due items in neither), done_today: [{ id,
 * name, minutes }] }
 */
export function sessionOf(items, today, budget, rollover) {
  const all = withStates(items, today, rollover);
  const doneToday = all.filter((x) => x.state === 'done_today').sort(byName);
  const doneMinutes = doneToday.reduce((sum, x) => sum + x.minutes, 0);
  // An item longer than the budget was never asked of it: its minutes take nothing off the room (review M3).
  const room = Math.max(0, budget - doneToday.filter((x) => x.minutes <= budget).reduce((sum, x) => sum + x.minutes, 0));
  const owing = all.filter((x) => x.state === 'due' || x.state === 'over').sort(urgency);
  const session = [];
  let used = 0;
  for (const x of owing.filter((c) => c.minutes <= budget)) {
    if (used + x.minutes > room) break;
    session.push(x);
    used += x.minutes;
  }
  const inSession = new Set(session.map((x) => x.id));
  const past = owing.filter((x) => x.state === 'over' && !inSession.has(x.id));
  return {
    budget_minutes: budget,
    done_minutes: doneMinutes,
    session: session.map(brief),
    session_minutes: used,
    past: past.map(brief),
    more_due: owing.filter((x) => x.state === 'due' && !inSession.has(x.id)).length,
    done_today: doneToday.map(brief),
  };
}

/** The minutes a day the items not paused ask for on average, rounded up to a minute: said beside the budget, never enforced. */
export function loadOf(items) {
  const total = items.filter((x) => !x.paused).reduce((sum, x) => sum + x.minutes / x.every_days, 0);
  // A whole number summed from fractions may come out a hair above itself: that hair is not a minute.
  return Math.max(0, Math.ceil(total - 1e-9));
}

// ---------- an item's fields ----------

const integer = (value, min, max, step = 1) => Number.isInteger(value) && value >= min && value <= max && value % step === 0;

/**
 * An item's fields checked. `partial`: only those given (a change), against `current` for the
 * rule between every_days and max_days. → { value } with every field given, trimmed and with
 * max_days defaulted to twice every_days; or { fields: { name: 'invalid' | … } }.
 */
export function validItem(body, { partial = false, current = null } = {}) {
  const fields = {};
  const value = {};
  const given = (k) => body?.[k] !== undefined;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { fields: { body: 'invalid' } };
  if (given('name') || !partial) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > LIMITS.name || !contentWords(plainWords(name)).length) fields.name = 'invalid';
    else value.name = name;
  }
  if (given('every_days') || !partial) {
    if (!integer(body.every_days, ...LIMITS.every)) fields.every_days = 'invalid';
    else value.every_days = body.every_days;
  }
  if (given('minutes') || !partial) {
    if (!integer(body.minutes, ...LIMITS.minutes, LIMITS.step)) fields.minutes = 'invalid';
    else value.minutes = body.minutes;
  }
  if (given('note')) {
    if (typeof body.note !== 'string' || body.note.trim().length > LIMITS.note) fields.note = 'invalid';
    else value.note = body.note.trim();
  }
  if (given('paused')) {
    if (typeof body.paused !== 'boolean') fields.paused = 'invalid';
    else value.paused = body.paused;
  }
  // When it is first due, in days from today (an item added; the starter list spreads its first days):
  // 0 to every_days − 1. Not a column: the store counts the item from that day (review M4).
  if (!partial && given('due_in_days')) {
    if (!integer(body.due_in_days, 0, (value.every_days ?? 1) - 1)) fields.due_in_days = 'invalid';
    else if (body.due_in_days) value.due_in_days = body.due_in_days;
  }
  const every = value.every_days ?? current?.every_days;
  if (given('max_days')) {
    if (!integer(body.max_days, 1, LIMITS.max)) fields.max_days = 'invalid';
    else if (every !== undefined && body.max_days < every) fields.max_days = 'below every_days';
    else value.max_days = body.max_days;
  } else if (!partial && every !== undefined) value.max_days = Math.min(LIMITS.max, every * 2);
  else if (partial && value.every_days !== undefined && current && current.max_days < value.every_days) value.max_days = Math.min(LIMITS.max, value.every_days * 2);
  return Object.keys(fields).length ? { fields } : { value };
}

// ---------- the words ----------

/** A name inside a sentence: its first letter small unless the name is a capital run ("TV"). */
const lower = (name) => (/^[A-Z][a-z]/.test(name) ? `${name.charAt(0).toLowerCase()}${name.slice(1)}` : name);
/** "about 10 minutes", "about an hour", "about 1 hour 30 minutes". */
export function aboutWords(minutes) {
  if (minutes < 60) return `about ${minutes} minutes`;
  const h = Math.floor(minutes / 60);
  const hours = h === 1 ? 'an hour' : `${h} hours`;
  if (minutes % 60 === 0) return `about ${hours}`;
  return `about ${h} hour${h === 1 ? '' : 's'} ${minutes % 60} minutes`;
}
const names = (xs) => list(xs.map((x) => lower(x.name)));

export const NOTHING_SET_UP = 'Nothing is set up to keep up at home. Add it in Flow under Tasks, Home.';
export const NOTHING_DUE = 'Nothing at home needs doing today.';

/**
 * The answer to "what needs doing at home": → a sentence. `today` is sessionOf's reading, or null
 * when no item exists.
 */
export function listWords(today) {
  if (!today) return NOTHING_SET_UP;
  const parts = [];
  if (today.session.length) parts.push(`At home today: ${names(today.session)}, ${aboutWords(today.session_minutes)}.`);
  // At most two named, then how many more; no minutes for what is past (review M4).
  if (today.past.length) {
    const shown = today.past.slice(0, BRIEF_NAMED);
    const more = today.past.length - shown.length;
    parts.push(`Past its longest gap: ${list([...shown.map((x) => lower(x.name)), ...(more ? [`${more} more`] : [])])}.`);
  }
  return parts.length ? parts.join(' ') : NOTHING_DUE;
}

/** When the item is due next, from `today`: "tomorrow", "on Thursday", "in 12 days"; null at or before today. */
function nextWords(dueDay, today) {
  const days = daysBetween(today, dueDay);
  if (days <= 0) return null;
  if (days === 1) return 'tomorrow';
  if (days < 7) return `on ${new Date(dayNumber(dueDay) * DAY).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })}`;
  return `in ${days} days`;
}

/**
 * Whether a name is said as many ("Dishes", "Windows"): its last word ends in one s (not "glass",
 * "cactus", "basis"). Then it "was" and "is" become "were" and "are".
 */
const many = (name) => /[^su]s$/i.test(name.trim().split(/\s+/).at(-1)) && !/is$/i.test(name.trim());
const were = (names) => (names.length > 1 || many(names[0]) ? 'were' : 'was');

/**
 * What is said when chores are recorded: one ("Kitchen done. Next due on Thursday."; done at a time
 * said earlier and due again by today: "Dishes done. Due today."), several ("Kitchen and laundry
 * done."). `done`: [{ name, due_day }].
 */
export function doneWords(done, today) {
  if (done.length > 1) return `${capital(names(done))} done.`;
  const next = nextWords(done[0].due_day, today);
  return `${capital(done[0].name)} done. ${next ? `Next due ${next}` : 'Due today'}.`;
}
/** Why an item was left as it was: done on today; done at or after the time said; done earlier the day said. */
const BEFORE = { today: 'already done today', since: 'done since then', that_day: 'already done that day' };
/** The kinds of BEFORE, in the order they are said. */
export const BEFORE_KINDS = Object.keys(BEFORE);
/** "Kitchen was already done today."; "Kitchen and laundry were done since then." (`when`: a key of BEFORE). */
export const doneBeforeWords = (done, when = 'today') => `${capital(list(done.map(lower)))} ${were(done)} ${BEFORE[when]}.`;
/** The answer when nothing was left to record: "Kitchen was already done today. Nothing was changed." */
export const alreadyWords = (done, when = 'today') => `${doneBeforeWords(done, when)} Nothing was changed.`;
export const twoFitWords = (said) => `Two fit ‘${said}’. Say its whole name. Nothing was changed.`;

/**
 * The morning brief's line (null when nothing is due): "At home: trash and dishes, about 10 minutes."
 * (at most two named, then "and N more").
 */
export function briefLine(today) {
  if (!today || !today.session.length) return null;
  const shown = today.session.slice(0, BRIEF_NAMED);
  const more = today.session.length - shown.length;
  return `At home: ${list([...shown.map((x) => lower(x.name)), ...(more ? [`${more} more`] : [])])}, ${aboutWords(today.session_minutes)}.`;
}
/**
 * Said after the brief's line when there is room: "Deep clean is past its longest gap." At most two
 * are named, and nothing is counted (what was not done is never a number).
 */
export function pastLine(today) {
  if (!today || !today.past.length) return null;
  const shown = today.past.slice(0, BRIEF_NAMED);
  return `${capital(names(shown))} ${shown.length === 1 && !many(shown[0].name) ? 'is past its' : 'are past their'} longest gap.`;
}
/** The evening's line: what was done at home today, never what was not. → a sentence or null */
export function eveningLine(today) {
  if (!today || !today.done_today.length) return null;
  return `At home: ${names(today.done_today)} done.`;
}

// ---------- a chore said (Task 4) ----------

/** The verbs a chore is said done by: closed (a test pins it). */
export const DID = ['did', 'done', 'cleaned', 'cleaned up', 'tidied', 'tidied up', 'washed', 'vacuumed', 'hoovered', 'mopped', 'swept', 'dusted', 'wiped', 'scrubbed',
  'emptied', 'took out', 'put away', 'changed', 'sorted', 'cleared', 'organised', 'organized', 'folded', 'watered', 'descaled'];
/** Longest first: "cleaned up the kitchen" is "cleaned up", not "cleaned" and "up the kitchen". */
const VERBS = [...DID].sort((a, b) => b.length - a.length);
/** The most words a chore said may have. */
export const SAID_WORDS = 20;
const WHEN = / (?:today|just now|this morning|earlier)$/;
const FORM_A = /^(?:i have|ive|i)(?: already| just)? (.+)$/;
const FORM_B = /^(.+) (?:is|are) (?:done|finished|clean|tidy|empty)$/;
const FORM_C = [/^(?:mark|check) (.+?) (?:as |off as )?(?:done|finished|complete)$/, /^(?:i|ive|i have) finished (.+)$/, /^(.+) is (?:done|finished)$/];

/** A part of form A: its verb (one of DID; the first part must have one) and the name after it (null: the verb alone). */
function partOf(words, first) {
  const said = first ? words : words.replace(/^i /, '');
  const verb = VERBS.find((v) => said === v || said.startsWith(`${v} `)) ?? null;
  if (first && !verb) return null;
  const name = verb ? said.slice(verb.length).trim() || null : said;
  return name || verb ? { verb, name } : null;
}
/** Names said one after another with "and", none empty. */
const namesOf = (said) => {
  const parts = said.split(' and ').map((name) => ({ verb: null, name }));
  return parts.every((p) => p.name) ? parts : null;
};
const formOf = (form, parts) => (parts ? { form, parts } : null);

/**
 * What a sentence (normalised: intents.js normalizeUtterance) could say was done at home, from its
 * words alone: { form, parts: [{ verb, name }] } or null. A: "I (have) (already, just) <verb> <name>
 * (and (I) (<verb>) <name>)… (today, just now, this morning, earlier)", where a part may be a verb
 * alone; B: "<name> (and <name>)… is (are) done, finished, clean, tidy or empty"; C: the task forms of
 * being done ("mark <x> as done", "I finished <x>", "<x> is done"). Which item a part names is read
 * from the rows (upkeepFits).
 */
export function upkeepSaid(sentence) {
  if (!sentence || sentence.split(' ').length > SAID_WORDS) return null;
  const c = FORM_C.map((form) => sentence.match(form)).find(Boolean);
  if (c) return formOf('C', namesOf(c[1]));
  const b = sentence.match(FORM_B);
  if (b) return formOf('B', namesOf(b[1]));
  const a = sentence.match(FORM_A);
  if (!a) return null;
  const parts = a[1].replace(WHEN, '').split(' and ').map((words, i) => partOf(words, i === 0));
  return formOf('A', parts.every(Boolean) ? parts : null);
}

const wordsOf = (name) => contentWords(plainWords(name));
/**
 * The items each part of a chore said names, of `items` not paused: → [[item…] per part]. A name
 * names the items it fits whole (naming.js nameFit, on plainWords); one whose words are the words
 * said wins over longer ones. A verb alone names the items whose name is one word of the verb's stem
 * ("I vacuumed": Vacuuming). Pure.
 */
export function upkeepFits(items, said) {
  const open = items.filter((x) => !x.paused);
  return said.parts.map(({ verb, name }) => {
    if (name === null) {
      const root = stem(verb.split(' ')[0]);
      return open.filter((x) => wordsOf(x.name).length === 1 && stem(wordsOf(x.name)[0]) === root);
    }
    const whole = open.filter((x) => nameFit(plainWords(x.name), name) === 'whole');
    const same = whole.filter((x) => wordsOf(x.name).join(' ') === contentWords(bare(name)).join(' '));
    return same.length ? same : whole;
  });
}
