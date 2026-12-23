// Nudges (docs/superpowers/plans/2026-12-12-phase-7.md, Task 5): what Flow says and how it was
// answered. Two tables, neither journaled: they hold no data of the owner's that an undo gives back
// (an answer that changes the owner's data is an ordinary act with its own line). The messages that
// were in Flow's list (notifications) are copied in once, as nudges of kind `message`, said and
// quiet, read as they were; `notifications` is left in place and no longer written. No row of any
// other table is touched: an upgraded database plans exactly the blocks it planned before.
// - key is unique: a nudge cannot be made twice; an answered row stays, so a dismissed nudge does not
//   come back while its facts are the same.
// - title and body are safe text (no title of a task, event or project); detail holds the titles.
// - reason is JSON: the terms that decided (never a model's words); for a message, its tone.
// Released: never edit; add a new migration.
export default {
  version: 11,
  name: 'nudges',
  up(db) {
    db.exec(`
CREATE TABLE nudges (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  subject_type TEXT, subject_id TEXT,
  fact TEXT,
  level INTEGER NOT NULL,
  estimated INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL,
  detail TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL,
  why TEXT, held_until INTEGER,
  held TEXT,
  quiet INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER,
  answer TEXT, answered_at INTEGER, answered_via TEXT,
  silenced_until INTEGER,
  read_at INTEGER, cleared_at INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX nudges_due ON nudges (status, due_at);
CREATE INDEX nudges_subject ON nudges (subject_type, subject_id);
CREATE INDEX nudges_sent ON nudges (sent_at) WHERE sent_at IS NOT NULL;
CREATE TABLE nudge_deliveries (
  nudge_id TEXT NOT NULL REFERENCES nudges(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER,
  sent_at INTEGER, withdrawn_at INTEGER, error TEXT,
  PRIMARY KEY (nudge_id, channel)
);
INSERT INTO nudges (id, key, kind, level, due_at, expires_at, title, body, detail, reason, status, quiet, sent_at, read_at, created_at, updated_at)
  SELECT id, 'message:' || id, 'message', 0, created_at, created_at, 'Flow', 'A message is in Flow.', message,
         json_object('tone', kind), 'sent', 1, created_at, CASE WHEN read = 1 THEN created_at END, created_at, created_at
  FROM notifications ORDER BY created_at, rowid;
INSERT INTO nudge_deliveries (nudge_id, channel, status, attempts, sent_at)
  SELECT id, 'in_app', 'sent', 1, sent_at FROM nudges WHERE kind = 'message';
`);
  },
};
