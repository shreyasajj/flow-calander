// Focus sessions (docs/superpowers/plans/2026-12-11-phase-6.md, Task 14 and the 6b addendum): one
// empty table. Its rows are facts (time worked); a start and a delete are journaled
// (journal-triggers.js). upgrade() installs the triggers once every migration has run; this migration
// installs them too, so a database brought up by migrate() alone records sessions the same way. No row
// of any other table is touched: an upgraded database plans exactly the blocks it planned before.
// - task_id is deferred: an undo that puts a task and its sessions back may insert them in either order.
// - open is 1 while the session has not ended, else NULL: the unique index allows one open row.
// - held_from is the start of the stretch whose time is held now (started_at, or the resume after an
//   interruption); rest_until is the until a stopped or interrupted session gave up (the task rests).
// Released: never edit; add a new migration.
import { installJournalTriggers } from '../journal-triggers.js';

export default {
  version: 10,
  name: 'focus-sessions',
  up(db) {
    db.exec(`
CREATE TABLE focus_sessions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  state TEXT NOT NULL,
  open INTEGER,
  pause_kind TEXT, ended_how TEXT,
  started_at INTEGER NOT NULL, planned_end INTEGER NOT NULL,
  held_from INTEGER,
  until INTEGER, ended_at INTEGER,
  paused_at INTEGER, paused_ms INTEGER NOT NULL DEFAULT 0,
  interruptions INTEGER NOT NULL DEFAULT 0, held_left_ms INTEGER,
  active_ms INTEGER NOT NULL DEFAULT 0, settled_at INTEGER NOT NULL,
  counted_minutes INTEGER NOT NULL DEFAULT 0,
  extended_minutes INTEGER NOT NULL DEFAULT 0, continued_minutes INTEGER NOT NULL DEFAULT 0,
  planned INTEGER NOT NULL DEFAULT 0,
  block_id TEXT,
  continues_id TEXT,
  rest_until INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX focus_sessions_one_open ON focus_sessions (open);
CREATE INDEX focus_sessions_task ON focus_sessions (task_id, started_at);
CREATE INDEX focus_sessions_rest ON focus_sessions (rest_until) WHERE rest_until IS NOT NULL;
`);
    installJournalTriggers(db);
  },
};
