// Repeating events. A series stores the rule; its occurrences are ordinary
// rows in `events` (so the calendar, planner, feed and CalDAV push need no
// special cases), generated SERIES_DAYS ahead and topped up on every replan.
// Flexible series slide an occurrence to the nearest free time when something
// else is booked; fixed series keep their time no matter what. A fixed series
// may keep the time zone it was made in (keep_zone, zone): an appointment with
// other people keeps its real moment when you travel, while a routine follows
// the local clock of wherever you plan.
import { db, uid } from './db.js';
import { dayKey, minuteOfDay, atMinute, dayKeyIn, minuteOfDayIn, atMinuteIn, normalizeRepeat, occurrenceDays, layoutFlexible } from './recurrence.js';
import { waysOf, wayOf, shownWay } from './places.js';
import { placesInUse } from './places-store.js';
import { notGoing } from './attendance.js';

const MIN = 60 * 1000;
export const SERIES_DAYS = 90;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const rowToSeries = (row) => ({ ...row, days: row.days ? row.days.split(',') : [] });

export function getSeries(id) {
  return rowToSeries(db.prepare('SELECT * FROM event_series WHERE id = ?').get(id));
}

/** What the API shows about an occurrence's series. */
export function repeatInfo(series) {
  return { freq: series.freq, interval: series.interval, days: series.days, until: series.until_day };
}

/**
 * Build a series from an event-shaped request: { title, start_ts, end_ts,
 * color, repeat: { freq, interval, days, until }, fixed, keep_zone, zone, travel_before_minutes,
 * travel_after_minutes } (the travel is copied to every occurrence). The
 * first occurrence is on start_ts's day, at its time of day: on the clock of
 * `zone` when the series keeps it (only a fixed series can), else on the local
 * clock. Throws on bad input. Returns null when `repeat` says it doesn't repeat.
 */
export function seriesFromEvent({ title, start_ts, end_ts, color, repeat, fixed, keep_zone = false, zone = null, travel_before_minutes = 0, travel_after_minutes = 0 }) {
  const kept = Boolean(fixed && keep_zone && zone);
  const start_day = kept ? dayKeyIn(start_ts, zone) : dayKey(start_ts);
  const rule = normalizeRepeat(repeat, start_day);
  if (!rule) return null;
  const until = repeat.until || null;
  if (until !== null && (!DAY_RE.test(until) || until < start_day)) throw new Error('Repeat end must be a date on or after the first event');
  return {
    title,
    color,
    start_minute: kept ? minuteOfDayIn(start_ts, zone) : minuteOfDay(start_ts),
    duration_minutes: Math.round((end_ts - start_ts) / MIN),
    freq: rule.freq,
    interval: rule.interval,
    days: rule.days,
    start_day,
    until_day: until,
    fixed: fixed ? 1 : 0,
    keep_zone: kept ? 1 : 0,
    zone: kept ? zone : null,
    travel_before_minutes,
    travel_after_minutes,
  };
}

/** The day of `ts` in the series' days: its own zone's when it keeps one. */
export const seriesDay = (series, ts) => (series.keep_zone ? dayKeyIn(ts, series.zone) : dayKey(ts));

const toRow = (s) => ({ ...s, days: s.days.join(',') });

export function createSeries(fields, now) {
  const series = { id: uid(), ...fields, created_at: now };
  db.prepare(`INSERT INTO event_series (id, title, color, start_minute, duration_minutes, freq, interval, days,
    start_day, until_day, fixed, keep_zone, zone, travel_before_minutes, travel_after_minutes, created_at) VALUES (@id, @title, @color,
    @start_minute, @duration_minutes, @freq, @interval, @days, @start_day, @until_day, @fixed, @keep_zone, @zone,
    @travel_before_minutes, @travel_after_minutes, @created_at)`).run(toRow(series));
  refreshSeries(now);
  return series;
}

/**
 * Change the rule; occurrences still to come are regenerated, past ones stay. Those that stay show
 * the new rule, so each is a new version: a device holding one cannot edit the series from it
 * without seeing the change (docs/API.md §4.2).
 */
export function updateSeries(id, fields, now) {
  db.prepare(`UPDATE event_series SET title=@title, color=@color, start_minute=@start_minute,
    duration_minutes=@duration_minutes, freq=@freq, interval=@interval, days=@days, start_day=@start_day,
    until_day=@until_day, fixed=@fixed, keep_zone=@keep_zone, zone=@zone, travel_before_minutes=@travel_before_minutes,
    travel_after_minutes=@travel_after_minutes WHERE id=@id`).run(toRow({ ...fields, id }));
  db.prepare('DELETE FROM events WHERE series_id = ? AND start_ts > ?').run(id, now);
  db.prepare('UPDATE events SET version = version + 1, updated_at = ? WHERE series_id = ?').run(now, id);
  refreshSeries(now);
}

/** Rebuild every series' future occurrences, e.g. at the same local times in a new time zone. */
export function regenerateSeries(now) {
  db.prepare('DELETE FROM events WHERE series_id IS NOT NULL AND start_ts > ?').run(now);
  refreshSeries(now);
}

/** Delete a series and every occurrence of it. */
export function deleteSeries(id) {
  db.prepare('DELETE FROM events WHERE series_id = ?').run(id);
  db.prepare('DELETE FROM series_exceptions WHERE series_id = ?').run(id);
  db.prepare('DELETE FROM event_series WHERE id = ?').run(id);
}

/**
 * Take one occurrence out of its series: the series won't generate that day
 * again. With `keep`, the row stays as a one-off event (edited on its own).
 */
export function detachOccurrence(event, { keep }) {
  db.prepare('INSERT OR IGNORE INTO series_exceptions (series_id, day) VALUES (?, ?)').run(event.series_id, event.occurrence_day);
  if (keep) {
    db.prepare('UPDATE events SET series_id = NULL, occurrence_day = NULL, preferred_start_ts = NULL, conflict = 0 WHERE id = ?')
      .run(event.id);
  } else {
    db.prepare('DELETE FROM events WHERE id = ?').run(event.id);
  }
}

/**
 * Generate missing occurrences up to SERIES_DAYS ahead (from today, and an earlier day's occurrence
 * that is still under way), then lay out the flexible ones. A series that keeps its zone counts its
 * days and places its time on that zone's clock.
 * → how many occurrences were added or moved
 */
export function refreshSeries(now) {
  const horizon = now + SERIES_DAYS * 24 * 60 * MIN;
  const insert = db.prepare(`INSERT OR IGNORE INTO events (id, title, start_ts, end_ts, color, created_at,
    series_id, occurrence_day, preferred_start_ts, travel_before_minutes, travel_after_minutes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const skipped = db.prepare('SELECT 1 FROM series_exceptions WHERE series_id = ? AND day = ?');
  return db.transaction(() => {
    let written = 0;
    for (const s of db.prepare('SELECT * FROM event_series').all().map(rowToSeries)) {
      // From the day of the earliest occurrence that may still be under way: one that began before
      // midnight and has not ended is made too; one of an earlier day that has ended is not.
      const today = seriesDay(s, now);
      for (const day of occurrenceDays(s, seriesDay(s, now - s.duration_minutes * MIN), seriesDay(s, horizon))) {
        if (skipped.get(s.id, day)) continue;
        const start = s.keep_zone ? atMinuteIn(day, s.start_minute, s.zone) : atMinute(day, s.start_minute);
        if (day < today && start + s.duration_minutes * MIN <= now) continue;
        written += insert.run(uid(), s.title, start, start + s.duration_minutes * MIN, s.color, now, s.id, day, start, s.travel_before_minutes, s.travel_after_minutes).changes;
      }
    }
    return written + layout(now);
  })();
}

/** → how many occurrences moved */
function layout(now) {
  const rows = db.prepare(`SELECT e.id, e.start_ts, e.end_ts, e.preferred_start_ts, e.series_id, s.fixed
    FROM events e LEFT JOIN event_series s ON s.id = e.series_id WHERE e.all_day = 0 AND e.end_ts > ?`).all(now);
  const movable = (r) => r.series_id && !r.fixed && r.preferred_start_ts > now;
  const placed = layoutFlexible(
    rows.filter((r) => !movable(r)),
    rows.filter(movable).map((r) => ({ id: r.id, preferred_start_ts: r.preferred_start_ts, duration: r.end_ts - r.start_ts })),
    now,
  );
  // Only what moved is written, so a replan with nothing new writes nothing.
  const update = db.prepare('UPDATE events SET start_ts = ?, end_ts = ?, conflict = ? WHERE id = ? AND (start_ts != ? OR end_ts != ? OR conflict != ?)');
  let moved = 0;
  for (const p of placed) {
    const conflict = p.conflict ? 1 : 0;
    moved += update.run(p.start_ts, p.end_ts, conflict, p.id, p.start_ts, p.end_ts, conflict).changes;
  }
  return moved;
}

/** All events, each occurrence carrying its series' rule (`repeat`), `fixed`, `keep_zone` and `zone`. */
export function listEvents() {
  const series = Object.fromEntries(db.prepare('SELECT * FROM event_series').all().map((r) => [r.id, rowToSeries(r)]));
  const rows = db.prepare('SELECT * FROM events ORDER BY start_ts').all();
  // Phase 12a: each event's way as the planner reads it (scheduler.js planInput); an all-day event or
  // one the owner is not going to has no place read for it, only its own columns.
  const places = placesInUse(db);
  const ways = waysOf(rows.filter((e) => !e.all_day && !notGoing(e)), places);
  return rows.map((e) => {
    const s = series[e.series_id];
    const way = shownWay(ways.get(e.id) ?? wayOf({ ...e, location: null }, places));
    return s ? { ...e, way, repeat: repeatInfo(s), fixed: s.fixed, keep_zone: s.keep_zone, zone: s.zone } : { ...e, way };
  });
}
