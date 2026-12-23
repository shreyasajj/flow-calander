// What the owner says to remember (docs/superpowers/plans/2026-12-17-phase-9.md, Task 1): one table.
// - memories.text: the owner's words, as given (1 to 2000 characters after trimming).
// - memories.kind: 'note' or 'decision'.
// - memories.project_id: the project it is filed under, or NULL. Let go when the project is deleted
//   (the store does so by a statement inside the act; the foreign key is a backstop).
// - memories.capture_id: the sentence or the inbox thought it came from; no foreign key (a capture is
//   pruned or deleted on its own terms).
// - memories.source: said | typed | inbox | share | checkpoint.
// No row of any other table is touched and no profile key is added. memories is journaled: the
// triggers are installed again so it has its own (MIGRATIONS.md §5 rule 8).
// Released: never edit; add a new migration.
import { installJournalTriggers } from '../journal-triggers.js';

export default {
  version: 17,
  name: 'memories',
  up(db) {
    db.exec(`
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'note',
  text TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  capture_id TEXT,
  source TEXT NOT NULL DEFAULT 'typed',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX memories_created ON memories (created_at);
CREATE INDEX memories_project ON memories (project_id) WHERE project_id IS NOT NULL;
`);
    installJournalTriggers(db);
  },
};
