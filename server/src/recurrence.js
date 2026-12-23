// Pure recurrence helpers — no database, no clock. series.js feeds them.
// Days are local calendar days written 'YYYY-MM-DD'; times are minutes after
// local midnight, so a 07:00 gym session stays at 07:00 across DST changes.

const MIN = 60 * 1000;
const STEP = 15 * MIN;
export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
export const FREQS = ['daily', 'weekly', 'monthly'];

const pad = (n) => String(n).padStart(2, '0');

/** Local calendar day of a timestamp, as 'YYYY-MM-DD'. */
export function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Local midnight of a 'YYYY-MM-DD' day. */
export function dayStart(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

/** Minutes after local midnight of a timestamp. */
export function minuteOfDay(ts) {
  const d = new Date(ts);
  return d.getHours() * 60 + d.getMinutes();
}

/** A timestamp at `minute` minutes after local midnight of `key`. */
export function atMinute(key, minute) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d, 0, minute).getTime();
}

// ---------- the clock of a named zone (a series that keeps its zone; docs/API.md §4.4) ----------

const clocks = new Map();
/** The wall clock of `zone` at `ts`: { y, m, d, h, min, s }. One formatter per zone, kept. */
function wall(ts, zone) {
  if (!clocks.has(zone)) {
    clocks.set(zone, new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    }));
  }
  const parts = Object.fromEntries(clocks.get(zone).formatToParts(ts).map((p) => [p.type, Number(p.value)]));
  return { y: parts.year, m: parts.month, d: parts.day, h: parts.hour, min: parts.minute, s: parts.second };
}
/** The wall time of `zone` at `ts` written as if it were UTC, to the second. */
function wallAsUtc(ts, zone) {
  const w = wall(ts, zone);
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.min, w.s);
}
/** How far the clock of `zone` is ahead of UTC at `ts`, in ms. */
const offsetAt = (ts, zone) => wallAsUtc(ts, zone) - Math.floor(ts / 1000) * 1000;

/** The calendar day of `ts` in `zone`, as 'YYYY-MM-DD'. */
export function dayKeyIn(ts, zone) {
  const w = wall(ts, zone);
  return `${w.y}-${pad(w.m)}-${pad(w.d)}`;
}

/** Minutes after midnight of `ts` on the clock of `zone`. */
export function minuteOfDayIn(ts, zone) {
  const w = wall(ts, zone);
  return w.h * 60 + w.min;
}

/**
 * The instant at which the clock of `zone` shows `minute` minutes after midnight on day `key`. A
 * time the clock shows twice is the first of the two; a time it skips is taken after the gap (both
 * as `Date` does for the local zone). The two candidates use the zone's offset a day before and a
 * day after: at most one clock change lies between them.
 */
export function atMinuteIn(key, minute, zone) {
  const [y, m, d] = key.split('-').map(Number);
  const wanted = Date.UTC(y, m - 1, d, 0, minute);
  const [early, late] = [wanted - offsetAt(wanted - 24 * 60 * MIN, zone), wanted - offsetAt(wanted + 24 * 60 * MIN, zone)].sort((a, b) => a - b);
  return wallAsUtc(early, zone) === wanted ? early : late;
}

function addDay(key, n = 1) {
  const [y, m, d] = key.split('-').map(Number);
  return dayKey(new Date(y, m - 1, d + n).getTime());
}

// Whole days between two keys (UTC math, so DST never shifts the count).
function daysBetween(a, b) {
  const utc = (k) => { const [y, m, d] = k.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((utc(b) - utc(a)) / (24 * 60 * MIN));
}

/**
 * Check and tidy a repeat rule from the API or the AI.
 * Returns { freq, interval, days } or null when it doesn't repeat.
 * `startKey` gives weekly rules without days the start's weekday.
 */
export function normalizeRepeat(repeat, startKey) {
  if (!repeat || !repeat.freq || repeat.freq === 'none') return null;
  if (!FREQS.includes(repeat.freq)) throw new Error('Repeat must be daily, weekly or monthly');
  const interval = Math.max(1, Math.min(52, Math.round(Number(repeat.interval) || 1)));
  let days = [];
  if (repeat.freq === 'weekly') {
    const wanted = new Set((Array.isArray(repeat.days) ? repeat.days : []).map((d) => String(d).toLowerCase().slice(0, 3)));
    days = WEEKDAYS.filter((d) => wanted.has(d));
    if (!days.length) days = [WEEKDAYS[new Date(dayStart(startKey)).getDay()]];
  }
  return { freq: repeat.freq, interval, days };
}

/** Does the series have an occurrence on `key`? */
export function occursOn(series, key) {
  if (key < series.start_day || (series.until_day && key > series.until_day)) return false;
  const diff = daysBetween(series.start_day, key);
  if (series.freq === 'daily') return diff % series.interval === 0;
  if (series.freq === 'weekly') {
    if (!series.days.includes(WEEKDAYS[new Date(dayStart(key)).getDay()])) return false;
    // Weeks run Monday–Sunday, counted from the week the series starts in.
    const mondayOffset = (new Date(dayStart(series.start_day)).getDay() + 6) % 7;
    return Math.floor((diff + mondayOffset) / 7) % series.interval === 0;
  }
  // monthly: same day of the month; months without that day are skipped.
  const [sy, sm, sd] = series.start_day.split('-').map(Number);
  const [y, m, d] = key.split('-').map(Number);
  return d === sd && ((y - sy) * 12 + (m - sm)) % series.interval === 0;
}

/** The days in [fromKey, toKey] the series occurs on. */
export function occurrenceDays(series, fromKey, toKey) {
  const out = [];
  for (let k = fromKey < series.start_day ? series.start_day : fromKey; k <= toKey; k = addDay(k)) {
    if (occursOn(series, k)) out.push(k);
  }
  return out;
}

const overlaps = (s, e, busy) => busy.some(([bs, be]) => s < be && e > bs);

/**
 * Find a start for a flexible occurrence: its preferred time if that is free,
 * otherwise the nearest free start on the same day (15-minute steps, a later
 * start winning a tie), kept between 06:00 and 23:00 unless the preferred
 * time is itself outside those hours. Never starts before `notBefore`.
 * Returns { start, conflict } — conflict when no free time was found, in
 * which case it stays at the preferred time.
 */
export function placeFlexible(preferred, duration, busy, notBefore) {
  const key = dayKey(preferred);
  const lo = Math.max(Math.min(atMinute(key, 6 * 60), preferred), notBefore);
  const hi = Math.max(atMinute(key, 23 * 60), preferred + duration);
  const fits = (s) => s >= lo && s + duration <= hi && !overlaps(s, s + duration, busy);
  if (fits(preferred)) return { start: preferred, conflict: false };
  for (let delta = STEP; delta <= 24 * 60 * MIN; delta += STEP) {
    if (fits(preferred + delta)) return { start: preferred + delta, conflict: false };
    if (fits(preferred - delta)) return { start: preferred - delta, conflict: false };
  }
  return { start: preferred, conflict: true };
}

/**
 * Lay out the future flexible occurrences of repeating events so they don't
 * overlap anything: fixed events (one-off events, synced events, fixed
 * repeats) and each other. Earlier occurrences claim time first.
 *
 * @param {{start_ts:number,end_ts:number}[]} fixed   timed events that never move
 * @param {{id:string,preferred_start_ts:number,duration:number}[]} flexible
 * @param {number} now
 * @returns {{id:string,start_ts:number,end_ts:number,conflict:boolean}[]}
 */
export function layoutFlexible(fixed, flexible, now) {
  const busy = fixed.map((e) => [e.start_ts, e.end_ts]);
  const out = [];
  for (const occ of [...flexible].sort((a, b) => a.preferred_start_ts - b.preferred_start_ts)) {
    const { start, conflict } = placeFlexible(occ.preferred_start_ts, occ.duration, busy, now);
    busy.push([start, start + occ.duration]);
    out.push({ id: occ.id, start_ts: start, end_ts: start + occ.duration, conflict });
  }
  return out;
}
