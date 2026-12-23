// What is learned, and what a session knew when it began (docs/superpowers/plans/2026-12-18-phase-11.md,
// Task 1).
// - focus_sessions gains estimate_minutes (the task's estimate when the session began) and
//   done_before_minutes (the minutes already on the task then). Null on every row from before, and
//   never filled in afterwards: no session from before this version can be an observation.
// - learned: per project ('project', id), per kind of activity ('context', kind) and for everything
//   ('all', ''), the margin learned before a date (percent: 0, 25, …, 200), how many finished tasks
//   and their median it was worked out from (0 after Forget), the percent before the last change and
//   when it changed, and `since` (tasks finished at or before it teach nothing: a Forget).
// learned is not journaled: Flow's own change is a line without images, and a Forget carries what it
// removed in its line. No row of any other table is touched and no profile row is written:
// learning.enabled is a key with a default (profile.js). The columns of focus_sessions changed, so the
// journal's triggers are installed again (MIGRATIONS.md §5 rule 8).
// Released: never edit; add a new migration.
import { installJournalTriggers } from '../journal-triggers.js';

export default {
  version: 19,
  name: 'learning',
  up(db) {
    db.exec(`
ALTER TABLE focus_sessions ADD COLUMN estimate_minutes INTEGER;
ALTER TABLE focus_sessions ADD COLUMN done_before_minutes INTEGER;
CREATE TABLE learned (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  percent INTEGER NOT NULL,
  observed INTEGER NOT NULL,
  median_x100 INTEGER NOT NULL,
  previous INTEGER,
  changed_at INTEGER,
  since INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, key)
);
`);
    installJournalTriggers(db);
  },
};
