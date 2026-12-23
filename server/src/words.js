// Words used by more than one speaker (intents.js answers, nudge-words.js nudges, journal.js lines):
// the clock, the day, lists, quoted titles and the sentences of a recommendation's reasons. Moved
// from intents.js and journal.js unchanged. Pure: reads no clock (only Date for the planning zone,
// as before) and touches no database.

const DAY = 24 * 60 * 60 * 1000;
const MAX_TITLE = 80;
/** The names of days and months, by Date's numbers: read from a table, as Intl costs far more and every nudge's words name a day. */
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** How far ahead a day is named by its weekday alone. */
const NEXT_WINDOW_DAYS = 7;

/**
 * A moment as a line says it, on the clock voice uses (sayTime is this): "2:05 PM",
 * "3 PM", in the planning zone. A summary is also read out ("Took back: …"), so it has one clock.
 */
export const clockOf = (ts) => {
  const d = new Date(ts);
  return clockOfMinute(d.getHours() * 60 + d.getMinutes());
};
/** A minute of the day (as day hours are stored; 1440, the end of the day, is midnight) on the same clock: 1050 → "5:30 PM". */
export const clockOfMinute = (minute) => {
  const hours = Math.floor(minute / 60) % 24;
  const minutes = minute % 60;
  return `${hours % 12 || 12}${minutes ? `:${String(minutes).padStart(2, '0')}` : ''} ${hours < 12 ? 'AM' : 'PM'}`;
};

/** "9 AM", "9:30 AM", "12 PM", in the server's planning time zone: the clock of journal lines too. */
export const sayTime = clockOf;

export const midnight = (ts) => new Date(ts).setHours(0, 0, 0, 0);

/** "", "tomorrow", "on Friday" or "on Friday 17 January" for the day of `ts`, seen from `now`. */
export function dayWords(ts, now) {
  const days = Math.round((midnight(ts) - midnight(now)) / DAY);
  if (days === 0) return '';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  const d = new Date(ts);
  const weekday = WEEKDAYS[d.getDay()];
  // A day passed is said with its date (review M8): a bare weekday reads as the one to come.
  if (days > 0 && days < NEXT_WINDOW_DAYS) return `on ${weekday}`;
  return `on ${weekday} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
}
/** "at 9 AM", "tomorrow at 9 AM", "on Friday at 9 AM". */
export const atTime = (ts, now) => [dayWords(ts, now), `at ${sayTime(ts)}`].filter(Boolean).join(' ');
/** "9 AM", "tomorrow at 9 AM", "Friday at 9 AM" (said after "until"). */
export const untilTime = (ts, now) => [dayWords(ts, now).replace(/^on /, ''), dayWords(ts, now) ? `at ${sayTime(ts)}` : sayTime(ts)].filter(Boolean).join(' ');

/** "A", "A and B", "A, B and C". */
export function list(parts) {
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

export const q = (title) => `‘${String(title ?? '').slice(0, MAX_TITLE)}’`;
export const minutesWords = (n) => (n === 60 ? 'an hour' : n % 60 === 0 ? `${n / 60} hours` : `${n} minutes`);
export const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** One sentence per reason term of a task recommended, in its order (what was learned last); terms said elsewhere say nothing. */
export function reasonWords(reason, now) {
  // A soft date that slips is later than meant; only a hard one is "short". The kind is the
  // term's own (a newer server) or that of the date given with it.
  const kind = reason.find((r) => r.term === 'deadline')?.deadline_kind;
  const say = {
    at_risk: (r) => ((r.deadline_kind ?? kind) === 'soft' ? `It will be later than you meant, by ${r.short_minutes} minutes.` : `It is ${r.short_minutes} minutes short of its date.`),
    past_recommended_start: (r) => `It should have been started by ${untilTime(r.at, now)}.`,
    deadline: (r) => (r.deadline_kind === 'hard' ? `It is due ${atTime(r.deadline_ts, now)}.` : `It is meant to be done ${atTime(r.deadline_ts, now)}.`),
    planned_now: (r) => `It is planned now, until ${untilTime(r.end_ts, now)}.`,
    planned_next: (r) => `It is the next thing planned, ${atTime(r.start_ts, now)}.`,
    in_progress: () => 'You have started it.',
    asap: () => 'It is marked as soon as possible.',
    continues_project: () => 'It carries on the same project.',
    fits_before: (r) => `It fits before ${untilTime(r.at, now)}.`,
    // Phase 10: chosen on a tired day.
    easy_now: () => 'It is easy, for a tired day.',
  };
  // Phase 11: what was learned is said last, from the sentence the row carries.
  const learned = reason.filter((r) => r.term === 'learned_margin').map((r) => r.said);
  return [...reason.map((r) => say[r.term]?.(r)), ...learned].filter(Boolean);
}
