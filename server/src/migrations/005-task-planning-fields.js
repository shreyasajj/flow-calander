// Planning fields on tasks (hard or soft deadline, earliest start, whose commitment it is, work
// already done), row versions on tasks and events, and repeating events that keep the time zone
// they were made in. Every existing task becomes soft: a deadline that orders and warns, as
// before. Released: never edit; add a new migration.
export default {
  version: 5,
  name: 'task-planning-fields',
  up(db) {
    db.exec(`
ALTER TABLE tasks ADD COLUMN deadline_kind TEXT NOT NULL DEFAULT 'soft';
ALTER TABLE tasks ADD COLUMN earliest_start_ts INTEGER;
ALTER TABLE tasks ADD COLUMN commitment TEXT NOT NULL DEFAULT 'self';
ALTER TABLE tasks ADD COLUMN done_minutes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN updated_at INTEGER;
ALTER TABLE tasks ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
UPDATE tasks SET updated_at = created_at;
ALTER TABLE events ADD COLUMN updated_at INTEGER;
ALTER TABLE events ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
UPDATE events SET updated_at = created_at;
ALTER TABLE event_series ADD COLUMN zone TEXT;
ALTER TABLE event_series ADD COLUMN keep_zone INTEGER NOT NULL DEFAULT 0;
`);
  },
};
