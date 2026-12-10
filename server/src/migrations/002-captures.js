// The capture inbox: what was said, stored before it is interpreted, and the items it became.
// Released: never edit; add a new migration instead.
export default {
  version: 2,
  name: 'captures',
  up(db) {
    db.exec(`
CREATE TABLE captures (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'api',
  idempotency_key TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  bad_outputs INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  processed_at INTEGER
);
CREATE UNIQUE INDEX captures_idempotency ON captures (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX captures_due ON captures (status, next_attempt_at);
CREATE INDEX captures_recent ON captures (source, created_at);

CREATE TABLE capture_items (
  id TEXT PRIMARY KEY,
  capture_id TEXT NOT NULL REFERENCES captures(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  fields TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'open',
  entity_type TEXT,
  entity_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX capture_items_capture ON capture_items (capture_id, position);
`);
  },
};
