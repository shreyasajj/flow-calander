// Projects as a portfolio (docs/superpowers/plans/2026-12-16-phase-8.md, 8a Task 1): five columns on
// projects and one table for what the owner says when stopping.
// - projects.status: idea | active | paused | done | dropped (portfolio.js STATES). Every project
//   there is starts active, so the plan after the upgrade is the plan before it.
// - projects.status_at: when the state last changed; NULL: never.
// - projects.note, projects.done_when: the owner's words on why and when it is done; '' when none.
// - projects.capture_id: the thought it was kept from (Task 8); no foreign key.
// - checkpoints: the owner's words, as given, with the one sentence of them that is the next step.
//   The foreign keys are a backstop only: every act that removes a project or a task removes or
//   releases its checkpoints by an explicit statement, which the journal's triggers see.
// projects and checkpoints are journaled: the triggers are installed again so the images hold the new
// columns and the new table (MIGRATIONS.md §5 rule 8). An image taken before 014 lacks the columns;
// its undo gives the project back active with empty notes (the defaults).
// Released: never edit; add a new migration.
import { installJournalTriggers } from '../journal-triggers.js';

export default {
  version: 14,
  name: 'projects-checkpoints',
  up(db) {
    db.exec(`
ALTER TABLE projects ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE projects ADD COLUMN status_at INTEGER;
ALTER TABLE projects ADD COLUMN note TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN done_when TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN capture_id TEXT;
CREATE TABLE checkpoints (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  session_id TEXT,
  capture_id TEXT,
  text TEXT NOT NULL,
  next TEXT,
  source TEXT NOT NULL DEFAULT 'typed',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX checkpoints_project ON checkpoints (project_id, created_at);
CREATE INDEX checkpoints_task ON checkpoints (task_id, created_at);
`);
    installJournalTriggers(db);
  },
};
