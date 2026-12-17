// What is kept up at home, and a tired day (docs/superpowers/plans/2026-12-18-phase-10.md, Task 1): two tables.
// - upkeep_items: a chore with its dates. name (1 to 60 characters, unique as words: the store checks),
//   every_days, max_days (the longest gap), minutes, a note, paused (0 or 1), last_done_at (NULL: never
//   done). What is due is read from these, never stored.
// - day_energy: one row for an owner's day (YYYY-MM-DD by the rollover) means "low" for that day.
//   level is 'low', the only value written: a column so a later phase need not migrate.
// No row of any other table is touched and no profile row is written: upkeep.minutes is a key with
// a default (profile.js). Both tables are journaled: the triggers are installed again so they have
// their own (MIGRATIONS.md §5 rule 8).
// Released: never edit; add a new migration.
import { installJournalTriggers } from '../journal-triggers.js';

export default {
  version: 18,
  name: 'upkeep-energy',
  up(db) {
    db.exec(`
CREATE TABLE upkeep_items (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  every_days INTEGER NOT NULL,
  max_days INTEGER NOT NULL,
  minutes INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  paused INTEGER NOT NULL DEFAULT 0,
  last_done_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE day_energy (day TEXT PRIMARY KEY, level TEXT NOT NULL, said_at INTEGER NOT NULL);
`);
    installJournalTriggers(db);
  },
};
