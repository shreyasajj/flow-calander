// Versioned schema migrations. Each migration runs in its own transaction together with its
// bookkeeping row, so a failing one leaves no trace. See docs/MIGRATIONS.md.
import fs from 'node:fs';
import path from 'node:path';

const BACKUP_NAME = /^flow-pre-v\d+-(\d+)\.db$/;

/** Highest applied version, 0 when none. */
export function schemaVersion(db) {
  return db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v ?? 0;
}

/** Delete all but the newest `keep` flow-pre-*.db files (newest by the timestamp in the name). */
function pruneBackups(dir, keep) {
  fs.readdirSync(dir)
    .map((name) => ({ name, ts: Number(BACKUP_NAME.exec(name)?.[1]) }))
    .filter((f) => f.ts >= 0)
    .sort((a, b) => b.ts - a.ts)
    .slice(keep)
    .forEach((f) => fs.rmSync(path.join(dir, f.name)));
}

/**
 * Bring `db` up to the newest migration.
 * @param {import('better-sqlite3').Database} db
 * @param {{version:number, name:string, up:(db, { now })=>void}[]} migrations  ascending, no gaps, starting at 1; `now` is the runner clock's reading
 * @param {{backupDir?:string, now?:()=>number, keep?:number}} [options]  keep = backups retained (default 5)
 * @returns {{from:number, to:number, applied:string[], backup:string|null}}
 */
export function migrate(db, migrations, { backupDir, now = Date.now, keep = 5 } = {}) {
  if (!migrations.every((m, i) => m.version === i + 1)) {
    throw new Error('Migrations must be numbered 1, 2, 3 … in order');
  }
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
  const from = schemaVersion(db);
  const last = migrations.length;
  if (from > last) {
    throw new Error(`This database was written by a newer Flow (schema ${from}). Start that version, or restore a backup from ${backupDir}.`);
  }
  const pending = migrations.slice(from);
  if (!pending.length) return { from, to: from, applied: [], backup: null };

  // Only a database that already holds user data is worth a copy.
  let backup = null;
  if (backupDir && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get()) {
    fs.mkdirSync(backupDir, { recursive: true });
    backup = path.join(backupDir, `flow-pre-v${pending[0].version}-${now()}.db`);
    db.prepare('VACUUM INTO ?').run(backup);
  }

  const record = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
  try {
    for (const m of pending) {
      try {
        db.transaction(() => {
          m.up(db, { now: now() });
          record.run(m.version, m.name, now());
        })();
      } catch (e) {
        throw new Error(`Migration ${m.version} ${m.name} failed: ${e.message}. Your data is unchanged by this step; backup: ${backup ?? 'none'}`, { cause: e });
      }
    }
  } finally {
    // Also after a failure: a server that fails on every start would otherwise add a copy each time.
    // The copy just made is the newest, so it is always kept.
    if (backup) pruneBackups(backupDir, keep);
  }
  return { from, to: last, applied: pending.map((m) => m.name), backup };
}
