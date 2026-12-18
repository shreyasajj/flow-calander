// The ways there remembered (Phase 12a): the places table as a memo, filled as a side effect the
// first time the owner gives travel to an event at a place, changed only by the owner's explicit act,
// and cleared for real. A way is never stored on an event from its place: it is derived when the
// planner's input is read (places.js waysOf). Takes db and now (and deps); never imports ./db.js.
import { placeKey } from './places.js';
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
