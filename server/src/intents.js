// Spoken commands answered from the calendar without a model: "what's my plan today", "what's
// next" and "good morning" (which starts the day). Only a whole sentence counts, so a thought that merely contains such words is
// captured and interpreted as usual. Everything said names only rows read in the same call.
// Takes the database as an argument; never imports ./db.js; never calls a model.

const DAY = 24 * 60 * 60 * 1000;
const MAX_WORDS = 8;
const MAX_TITLE = 80;
const NAMED_LATER = 3;
const NAMED_ALL_DAY = 2;
const NEXT_WINDOW_DAYS = 7;

const LEADING = new Set(['hey', 'ok', 'okay', 'flow', 'please']);

/**
 * Lower case, apostrophes removed, punctuation to spaces, spaces collapsed, a leading "hey", "ok",
 * "flow" or "please" and a trailing "please" removed.
 */
export function normalizeUtterance(text) {
  const words = String(text ?? '').toLowerCase().replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
  while (words.length && LEADING.has(words[0])) words.shift();
  if (words.at(-1) === 'please') words.pop();
  return words.join(' ');
}

/**
 * The phrasings of each intent, matched against the whole normalised sentence. Each starts with a
 * question or a request ("what's", "tell me", "read", "show"): "my plan for today" alone is often
 * the start of a thought the speech recogniser cut off, so it is captured, not answered.
 */
const PATTERNS = [
  ['plan_today', new RegExp('^(?:'
    + '(?:whats|what is) (?:my|the) (?:plan|schedule|agenda)(?:(?: for)? today)?'
    + '|what does (?:my|the) day look like(?: today)?'
    + '|tell me (?:my|the) (?:plan|schedule)(?:(?: for)? today)?'
    + '|(?:read|show)(?: me)? (?:my|the) (?:plan|schedule|agenda)(?:(?: for)? today)?'
    + '|what do i have(?: on)? today'
    + '|(?:whats|what is) on(?: for)? today'
    + ')$')],
  ['whats_next', /^(?:whats|what is|what comes|what do i have) (?:up )?next(?: today| on my (?:schedule|calendar|plan))?$/],
  // The one command that writes: the day's start, once a day. "Morning" alone does not: it is too
  // little to write on (it may be the first word of a thought the recogniser cut off).
  ['day_start', /^(?:(?:im|i am) (?:awake|up)(?: now)?|i (?:just )?woke up|good morning|(?:lets )?start (?:my|the) day|(?:im|i am) starting (?:my|the) day)$/],
];

/** 'plan_today' | 'whats_next' | 'day_start' | null. Only a whole-sentence match counts. */
export function matchIntent(text) {
  const sentence = normalizeUtterance(text);
  if (!sentence || sentence.split(' ').length > MAX_WORDS) return null;
  return PATTERNS.find(([, pattern]) => pattern.test(sentence))?.[0] ?? null;
}

/** "9 AM", "9:30 AM", "12 PM", in the server's planning time zone. */
export function sayTime(ts) {
  const d = new Date(ts);
  const hours = d.getHours();
  const minutes = d.getMinutes();
  return `${hours % 12 || 12}${minutes ? `:${String(minutes).padStart(2, '0')}` : ''} ${hours < 12 ? 'AM' : 'PM'}`;
}

const midnight = (ts) => new Date(ts).setHours(0, 0, 0, 0);
const nextMidnight = (ts) => { const d = new Date(ts); d.setHours(24, 0, 0, 0); return d.getTime(); };

/** "", "tomorrow", "on Friday" or "on Friday 17 January" for the day of `ts`, seen from `now`. */
function dayWords(ts, now) {
  const days = Math.round((midnight(ts) - midnight(now)) / DAY);
  if (days === 0) return '';
  if (days === 1) return 'tomorrow';
  const d = new Date(ts);
  const weekday = d.toLocaleDateString('en-US', { weekday: 'long' });
  if (days < NEXT_WINDOW_DAYS) return `on ${weekday}`;
  return `on ${weekday} ${d.getDate()} ${d.toLocaleDateString('en-US', { month: 'long' })}`;
}
/** "at 9 AM", "tomorrow at 9 AM", "on Friday at 9 AM". */
const atTime = (ts, now) => [dayWords(ts, now), `at ${sayTime(ts)}`].filter(Boolean).join(' ');
/** "9 AM", "tomorrow at 9 AM", "Friday at 9 AM" (said after "until"). */
const untilTime = (ts, now) => [dayWords(ts, now).replace(/^on /, ''), dayWords(ts, now) ? `at ${sayTime(ts)}` : sayTime(ts)].filter(Boolean).join(' ');

/** "A", "A and B", "A, B and C". */
function list(parts) {
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

/** Planned blocks and events that overlap [from, to), timed ones by start, all-day ones apart. */
function entries(db, from, to) {
  const blocks = db.prepare(`SELECT t.id, t.title, b.start_ts, b.end_ts, 0 AS all_day, 'task' AS type FROM schedule_blocks b
    JOIN tasks t ON t.id = b.task_id WHERE b.end_ts > ? AND b.start_ts < ?`).all(from, to);
  const events = db.prepare(`SELECT id, title, start_ts, end_ts, all_day, 'event' AS type FROM events
    WHERE end_ts > ? AND start_ts < ?`).all(from, to);
  const all = [...blocks, ...events]
    .map((e) => ({ type: e.type, id: e.id, title: e.title.slice(0, MAX_TITLE), start_ts: e.start_ts, end_ts: e.end_ts, allDay: Boolean(e.all_day) }))
    .sort((a, b) => a.start_ts - b.start_ts || a.end_ts - b.end_ts);
  return { timed: all.filter((e) => !e.allDay), allDay: all.filter((e) => e.allDay) };
}

const item = ({ type, id, title, start_ts, end_ts }) => ({ type, id, title, start_ts, end_ts });
const rightNow = (running, now) => `Right now: ${list(running.map((e) => `${e.title}, until ${untilTime(e.end_ts, now)}`))}.`;

function planToday(db, now) {
  const { timed, allDay } = entries(db, now, nextMidnight(now));
  const running = timed.filter((e) => e.start_ts <= now);
  const later = timed.filter((e) => e.start_ts > now);
  const sentences = [];
  if (running.length) sentences.push(rightNow(running, now));
  if (later.length) {
    const named = later.slice(0, NAMED_LATER).map((e) => `${e.title} ${atTime(e.start_ts, now)}`);
    const more = later.length - NAMED_LATER;
    sentences.push(`Still to come today: ${more > 0 ? `${named.join(', ')} and ${more} more` : list(named)}.`);
  } else {
    sentences.push(running.length ? 'Nothing after that today.' : 'Nothing else is planned for today.');
  }
  if (allDay.length) {
    const named = allDay.slice(0, NAMED_ALL_DAY).map((e) => e.title);
    const more = allDay.length - NAMED_ALL_DAY;
    sentences.push(`All day: ${more > 0 ? `${named.join(', ')} and ${more} more` : list(named)}.`);
  }
  const waiting = db.prepare("SELECT COUNT(*) AS n FROM captures WHERE kind = 'capture' AND status != 'processed'").get().n;
  if (waiting) sentences.push(waiting === 1 ? '1 thing you said is still waiting to be sorted.' : `${waiting} things you said are still waiting to be sorted.`);
  return { spoken: sentences.join(' '), items: [...running, ...later, ...allDay].map(item) };
}

function whatsNext(db, now) {
  const { timed } = entries(db, now, now + NEXT_WINDOW_DAYS * DAY);
  const current = timed.find((e) => e.start_ts <= now);
  const next = timed.find((e) => e.start_ts > now);
  const sentences = [];
  if (current) sentences.push(rightNow([current], now));
  if (next) sentences.push(`Next is ${next.title} ${atTime(next.start_ts, now)}.`);
  else sentences.push(current ? 'Nothing is planned after that.' : `Nothing is planned for the next ${NEXT_WINDOW_DAYS} days.`);
  return { spoken: sentences.join(' '), items: [current, next].filter(Boolean).map(item) };
}

const ANSWERS = { plan_today: planToday, whats_next: whatsNext };

/**
 * Answer an intent from the database as it is now: the stored plan, read as it is (reading never
 * plans; every write and the server's tick do). `day_start` first starts the day through
 * `deps.startDay(now, { source: 'voice' })` (once a day: said again, it only says when), then reads
 * today's plan.
 * deps = { now: number, startDay?: (now, { source }) => { day, started_at, already_started } }
 * @returns {{ spoken: string, results: [{ type: 'day', action: 'started'|'already_started', day, started_at }?, { type: 'answer', action: 'found', topic, items: [{ type: 'task'|'event', id, title, start_ts, end_ts }] }] }}
 */
export function runIntent(db, intent, { now, startDay }) {
  if (intent === 'day_start') {
    const started = startDay(now, { source: 'voice' });
    const { spoken, items } = planToday(db, now);
    const when = `Your day started at ${sayTime(started.started_at)}.`;
    return {
      spoken: `${started.already_started ? '' : 'Good morning. '}${when} ${spoken}`,
      results: [
        { type: 'day', action: started.already_started ? 'already_started' : 'started', day: started.day, started_at: started.started_at },
        { type: 'answer', action: 'found', topic: 'plan_today', items },
      ],
    };
  }
  const { spoken, items } = ANSWERS[intent](db, now);
  return { spoken, results: [{ type: 'answer', action: 'found', topic: intent, items }] };
}
