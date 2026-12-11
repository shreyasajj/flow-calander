// Extra hours for one date (docs/superpowers/plans/2026-12-11-phase-5.md, Task 11): a window that
// belongs to a date, next to its day type's own; added by taking an issue's `add_window` option
// (source 'option') or by hand ('manual'). One empty table: nothing is seeded and no row is
// touched, so an upgraded database plans exactly the blocks it planned before.
// Released: never edit; add a new migration.
export default {
  version: 8,
  name: 'day-windows',
  up(db) {
    db.exec(`
CREATE TABLE day_windows (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  start_minute INTEGER NOT NULL,
  end_minute INTEGER NOT NULL,
  area TEXT NOT NULL,
  discretionary INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'option',
  created_at INTEGER NOT NULL
);
CREATE INDEX day_windows_day ON day_windows (day);
`);
  },
};
