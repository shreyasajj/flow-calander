// The ways there remembered (Phase 12a): the places table as a memo, filled as a side effect the
// first time the owner gives travel to an event at a place, changed only by the owner's explicit act,
// and cleared for real. A way is never stored on an event from its place: it is derived when the
// planner's input is read (places.js waysOf). Takes db and now (and deps); never imports ./db.js.
import { placeKey, isPlace, cleanLocation } from './places.js';
import { profileValues } from './profile.js';

/** Every remembered way, by key. → Map(key → { key, label, before_minutes, after_minutes, created_at, updated_at }) */
export function readPlaces(db) {
  return new Map(db.prepare('SELECT * FROM places').all().map((r) => [r.key, r]));
}

/** The places the planner and every reader go by: none while the owner has switched them off. */
export const placesInUse = (db) => (profileValues(db).places.enabled ? readPlaces(db) : new Map());

/** The events at `key` that start after `now` (their location folded to it). → [{ id, travel_set, start_ts }] */
export function eventsAt(db, key, now) {
  return db.prepare('SELECT id, location, travel_set, start_ts FROM events WHERE location IS NOT NULL AND start_ts > ? ORDER BY start_ts, id').all(now)
    .filter((e) => placeKey(e.location) === key)
    .map(({ location: _l, ...e }) => e);
}

/**
 * Inside the act of a write that stated an event's travel (`event`: its row after the write, with
 * travel_set 1): the first statement at a place remembers it. → the reply's `place`, or null when the
 * event has no place (or the owner switched places off):
 * { key, label, before_minutes, after_minutes, learned: true, also } (a row made; `also`: the other
 * events ahead at that place that go by it now), or { …the row, learned: false, differs }.
 */
export function teach(db, now, event) {
  if (!isPlace(event.location) || !profileValues(db).places.enabled) return null;
  const key = placeKey(event.location);
  const row = db.prepare('SELECT * FROM places WHERE key = ?').get(key);
  if (row) {
    const differs = row.before_minutes !== event.travel_before_minutes || row.after_minutes !== event.travel_after_minutes;
    return { key, label: row.label, before_minutes: row.before_minutes, after_minutes: row.after_minutes, learned: false, differs };
  }
  const made = { key, label: cleanLocation(event.location), before_minutes: event.travel_before_minutes, after_minutes: event.travel_after_minutes };
  db.prepare('INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at) VALUES (@key, @label, @before_minutes, @after_minutes, @now, @now)').run({ ...made, now });
  const also = eventsAt(db, key, now).filter((e) => e.id !== event.id && !e.travel_set).length;
  return { ...made, learned: true, also };
}

const TRAVEL = ['travel_before_minutes', 'travel_after_minutes'];

/**
 * What a write to an event says of its travel (`travel`: its numbers as normalizeTravel read them,
 * `existing`: the stored row, {} for a new event). A write states its travel when it holds
 * `travel_set: true`, or a number that differs from the stored one: an older page sends both numbers
 * on every save, and sending what is stored states nothing. `travel_set: false` gives the event back
 * to its place: both numbers 0, not stated.
 * → { travel_before_minutes, travel_after_minutes, travel_set, states }; throws Error on a travel_set that is not true or false.
 */
export function statedTravel(body, existing, travel) {
  if (body.travel_set !== undefined && typeof body.travel_set !== 'boolean') throw new Error('Invalid travel set');
  if (body.travel_set === false) return { travel_before_minutes: 0, travel_after_minutes: 0, travel_set: 0, states: false };
  const states = body.travel_set === true || TRAVEL.some((k) => body[k] !== undefined && body[k] !== (existing[k] ?? 0));
  if (!states) return { ...travel, travel_set: existing.travel_set ?? 0, states: false };
  return { ...travel, travel_set: 1, states: true };
}

/**
 * Where an event Flow owns is, from a write: not mentioned, as stored; null or empty, none; text,
 * cleaned (places.js), or none while the owner has places switched off. → string | null; throws
 * Error on anything else.
 */
export function locationFrom(db, body, existing) {
  if (body.location === undefined) return existing.location ?? null;
  if (body.location !== null && typeof body.location !== 'string') throw new Error('Invalid location');
  return profileValues(db).places.enabled ? cleanLocation(body.location) : null;
}

/**
 * The travel the owner gives an event its calendar owns (PATCH /api/events/:id), inside the caller's act:
 * its numbers and whether they are stated written, and the first statement at a place teaches it.
 * `stated`: statedTravel's answer. → teach's answer, or null when nothing was stated.
 */
export function writeImportedTravel(db, now, existing, stated) {
  const { states, ...travel } = stated;
  db.prepare(`UPDATE events SET travel_before_minutes=@travel_before_minutes, travel_after_minutes=@travel_after_minutes, travel_set=@travel_set,
    version = version + 1, updated_at = @now WHERE id=@id`).run({ ...travel, now, id: existing.id });
  return states ? teach(db, now, { ...existing, ...travel }) : null;
}
