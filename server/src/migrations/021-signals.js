// A few signals (docs/superpowers/plans/2026-12-20-phase-12b.md, B1): one row per key Home Assistant
// may tell Flow (signals.js KEYS), its value, since when it holds it, when it was last heard and when
// it stops being believed. changed: 1 when this value replaced the other (0: the key's first reading);
// doubted: 1 when the owner said it is wrong, until the value next changes.
// Not journaled: no image of a reading exists anywhere (journal-triggers.js leaves it out). No column
// of any other table changes: day_state.start_source takes the value 'signals'. No profile row is
// written: signals.start_day is a key with a default (profile.js).
// Released: never edit; add a new migration.
export default {
  version: 21,
  name: 'signals',
  up(db) {
    db.exec(`
CREATE TABLE signals (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  since INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  source TEXT NOT NULL,
  changed INTEGER NOT NULL DEFAULT 0,
  doubted INTEGER NOT NULL DEFAULT 0
);
`);
  },
};
