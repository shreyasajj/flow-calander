// Sign-in sessions for every kind of sign-in, integration tokens, and which captures were
// commands and which integration sent them. Only SHA-256 hashes of tokens are stored.
// Released: never edit; add a new migration instead.
export default {
  version: 3,
  name: 'tokens-sessions',
  up(db) {
    db.exec(`
CREATE TABLE sessions (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  expires INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX sessions_expires ON sessions (expires);

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

ALTER TABLE captures ADD COLUMN kind TEXT NOT NULL DEFAULT 'capture';
ALTER TABLE captures ADD COLUMN token_id TEXT;
`);
    // Authelia sign-ins made before this version stay signed in. The old table exists only on a
    // server that had OIDC configured; it is left in place and dropped in a later release.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'oidc_sessions'").get()) {
      db.prepare('INSERT OR IGNORE INTO sessions (hash, kind, expires) SELECT hash, kind, expires FROM oidc_sessions WHERE expires > ?')
        .run(Date.now());
    }
  },
};
