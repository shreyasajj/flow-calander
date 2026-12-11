// When a task's done_minutes was last changed: the planner counts the time of a block in progress
// from then on, so work reported during a block is not counted twice. Existing tasks have none:
// their blocks in progress count from their start, as before. Released: never edit; add a new migration.
export default {
  version: 6,
  name: 'task-done-at',
  up(db) {
    db.exec('ALTER TABLE tasks ADD COLUMN done_at INTEGER;');
  },
};
