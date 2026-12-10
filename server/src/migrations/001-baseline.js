// The schema as it was before versioned migrations, verbatim (the SQL is deliberately not
// indented, so new databases store exactly the same table definitions as older ones). Every
// statement is idempotent: on a database created by any earlier Flow this only adds what that
// version lacked. Released: never edit; add a new migration instead.

function ensureColumn(db, table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

export default {
  version: 1,
  name: 'baseline',
  up(db) {
    db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#6c5ce7',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  priority TEXT NOT NULL DEFAULT 'medium',
  duration_minutes INTEGER NOT NULL DEFAULT 30,
  min_chunk_minutes INTEGER NOT NULL DEFAULT 30,
  deadline_ts INTEGER,
  status TEXT NOT NULL DEFAULT 'todo',
  completed_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  start_ts INTEGER NOT NULL,
  end_ts INTEGER NOT NULL,
  color TEXT NOT NULL DEFAULT '#0984e3',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS schedule_blocks (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  start_ts INTEGER NOT NULL,
  end_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS calendar_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'ics',
  url TEXT NOT NULL,
  username TEXT,
  password TEXT,
  last_sync_ts INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS buddies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  message TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'info',
  read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS event_series (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#0984e3',
  start_minute INTEGER NOT NULL,
  duration_minutes INTEGER NOT NULL,
  freq TEXT NOT NULL,
  interval INTEGER NOT NULL DEFAULT 1,
  days TEXT NOT NULL DEFAULT '',
  start_day TEXT NOT NULL,
  until_day TEXT,
  fixed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS series_exceptions (
  series_id TEXT NOT NULL,
  day TEXT NOT NULL,
  PRIMARY KEY (series_id, day)
);
CREATE TABLE IF NOT EXISTS pushed_blocks (
  uid TEXT NOT NULL,
  source_id TEXT NOT NULL,
  href TEXT NOT NULL,
  start_ts INTEGER NOT NULL,
  end_ts INTEGER NOT NULL,
  title TEXT NOT NULL,
  PRIMARY KEY (uid, source_id)
);
    `);
    ensureColumn(db, 'events', 'all_day', 'all_day INTEGER NOT NULL DEFAULT 0');
    ensureColumn(db, 'events', 'source_id', 'source_id TEXT');
    ensureColumn(db, 'events', 'external_uid', 'external_uid TEXT');
    ensureColumn(db, 'calendar_sources', 'push_enabled', 'push_enabled INTEGER NOT NULL DEFAULT 0');
    ensureColumn(db, 'tasks', 'category', "category TEXT NOT NULL DEFAULT 'work'");
    // Occurrences of a repeating event are ordinary event rows tied to their series.
    ensureColumn(db, 'events', 'series_id', 'series_id TEXT');
    ensureColumn(db, 'events', 'occurrence_day', 'occurrence_day TEXT');
    ensureColumn(db, 'events', 'preferred_start_ts', 'preferred_start_ts INTEGER');
    ensureColumn(db, 'events', 'conflict', 'conflict INTEGER NOT NULL DEFAULT 0');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS events_series_day ON events (series_id, occurrence_day) WHERE series_id IS NOT NULL');
  },
};
