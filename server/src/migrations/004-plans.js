// The plan history, a lasting identity for planned blocks, and a small key-value table for the
// revision counter and the planner's own bookkeeping. Released: never edit; add a new migration.
export default {
  version: 4,
  name: 'plans',
  up(db) {
    db.exec(`
CREATE TABLE plans (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  reason TEXT NOT NULL,
  summary TEXT NOT NULL,
  duration_ms INTEGER NOT NULL
);
CREATE INDEX plans_created ON plans (created_at);

ALTER TABLE schedule_blocks ADD COLUMN plan_id TEXT;
ALTER TABLE schedule_blocks ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE schedule_blocks ADD COLUMN kind TEXT NOT NULL DEFAULT 'task';
ALTER TABLE schedule_blocks ADD COLUMN locked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE schedule_blocks ADD COLUMN status TEXT NOT NULL DEFAULT 'planned';

CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO kv (key, value) VALUES ('revision', '1');
`);
    // Blocks left by an older server: distinct numbers per task, in time order, before the index.
    db.exec(`
UPDATE schedule_blocks SET seq = (SELECT COUNT(*) FROM schedule_blocks o WHERE o.task_id = schedule_blocks.task_id
  AND (o.start_ts < schedule_blocks.start_ts OR (o.start_ts = schedule_blocks.start_ts AND o.id < schedule_blocks.id)));
CREATE UNIQUE INDEX schedule_blocks_task_seq ON schedule_blocks (task_id, seq);
`);
  },
};
