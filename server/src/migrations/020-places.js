// Where an event is, and the ways there remembered (docs/superpowers/plans/2026-12-19-phase-12.md,
// 12a, Task 1).
// - events gains location (the calendar's LOCATION, or what the owner typed, cleaned; NULL: none) and
//   travel_set (1: the owner gave this event's travel himself). An event that had typed travel is
//   marked as stated: the UPDATE writes only the new column.
// - places: one row per place a way was given for, by its key (places.js placeKey): the location as
//   first seen and two numbers. No coordinates, kinds or hours.
// places is journaled (journal-triggers.js), so the undo of the act that taught a place takes it back.
// No profile row is written: places.enabled is a key with a default (profile.js). The columns of
// events changed, so the journal's triggers are installed again (MIGRATIONS.md §5 rule 8).
// Released: never edit; add a new migration.
import { installJournalTriggers } from '../journal-triggers.js';

export default {
  version: 20,
  name: 'places',
  up(db) {
    db.exec(`
ALTER TABLE events ADD COLUMN location TEXT;
ALTER TABLE events ADD COLUMN travel_set INTEGER NOT NULL DEFAULT 0;
UPDATE events SET travel_set = 1 WHERE travel_before_minutes > 0 OR travel_after_minutes > 0;
CREATE TABLE places (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  before_minutes INTEGER NOT NULL,
  after_minutes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`);
    installJournalTriggers(db);
  },
};
