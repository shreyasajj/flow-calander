// The journal (docs/superpowers/plans/2026-12-11-phase-6.md, Task 2): one row per act, the images
// of the rows it changed, and the one-row table that says an act is open. Three empty tables and
// triggers that record nothing while no act is open: no row of any other table is touched, so an
// upgraded database plans exactly the blocks it planned before, and the journal starts empty.
// Released: never edit; add a new migration.
import { installJournalTriggers } from '../journal-triggers.js';

export default {
  version: 9,
  name: 'journal',
  up(db) {
    db.exec(`
CREATE TABLE journal (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'action',
  verb TEXT NOT NULL,
  policy TEXT,
  entity_type TEXT, entity_id TEXT,
  summary TEXT NOT NULL,
  reason TEXT,
  plan_before TEXT,
  capture_id TEXT, plan_id TEXT,
  undoable INTEGER NOT NULL DEFAULT 0, why_not TEXT,
  undone_at INTEGER, undo_of TEXT
);
CREATE INDEX journal_ts ON journal (ts);
CREATE INDEX journal_capture ON journal (capture_id) WHERE capture_id IS NOT NULL;
CREATE INDEX journal_entity ON journal (entity_type, entity_id) WHERE entity_id IS NOT NULL;
CREATE TABLE journal_changes (
  seq INTEGER PRIMARY KEY,
  entry_id TEXT NOT NULL REFERENCES journal(id) ON DELETE CASCADE,
  tbl TEXT NOT NULL, row_id TEXT NOT NULL, op TEXT NOT NULL,
  before TEXT, after TEXT
);
CREATE INDEX journal_changes_entry ON journal_changes (entry_id);
CREATE TABLE journal_open (one INTEGER PRIMARY KEY CHECK (one = 1), entry_id TEXT NOT NULL);
`);
    installJournalTriggers(db);
  },
};
