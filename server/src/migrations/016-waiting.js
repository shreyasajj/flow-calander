// What waits (docs/superpowers/plans/2026-12-16-phase-8.md, Phase 8b Task 15): four columns on tasks
// and two indexes.
// - tasks.waiting_on: who or what the task waits on, as the owner said it; NULL: not on a person.
// - tasks.waiting_since: set by the server when a wait begins (on a person or on a task); NULL when
//   neither waiting_on nor after_task_id holds a wait.
// - tasks.follow_up_ts: when to ask whether it came; only with waiting_on.
// - tasks.after_task_id: the task it waits on while that one is open. No foreign key: the awaited
//   task may be deleted and given back by an undo.
// Every row starts NULL in all four, so nothing waits: the planner's input, every block and every
// nudge are what they were. tasks is journaled: the triggers are installed again so the images hold
// the new columns (MIGRATIONS.md §5 rule 8). An image taken before 016 lacks them; its undo gives the
// task back not waiting.
// Released: never edit; add a new migration.
import { installJournalTriggers } from '../journal-triggers.js';

export default {
  version: 16,
  name: 'waiting',
  up(db) {
    db.exec(`
ALTER TABLE tasks ADD COLUMN waiting_on TEXT;
ALTER TABLE tasks ADD COLUMN waiting_since INTEGER;
ALTER TABLE tasks ADD COLUMN follow_up_ts INTEGER;
ALTER TABLE tasks ADD COLUMN after_task_id TEXT;
CREATE INDEX tasks_waiting ON tasks (waiting_since) WHERE waiting_since IS NOT NULL;
CREATE INDEX tasks_after ON tasks (after_task_id) WHERE after_task_id IS NOT NULL;
`);
    installJournalTriggers(db);
  },
};
