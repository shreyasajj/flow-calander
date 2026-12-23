// The ways there remembered, read (Phase 12a): every row by key, and the rows the planner and every
// reader go by. Apart from places-store.js so that the scheduler reads them without importing the
// store, which acts through the scheduler. Takes db; never imports ./db.js.
import { profileValues } from './profile.js';

/** Every remembered way, by key. → Map(key → { key, label, before_minutes, after_minutes, created_at, updated_at }) */
export function readPlaces(db) {
  return new Map(db.prepare('SELECT * FROM places').all().map((r) => [r.key, r]));
}

/** The places the planner and every reader go by: none while the owner has switched them off. */
export const placesInUse = (db) => (profileValues(db).places.enabled ? readPlaces(db) : new Map());
