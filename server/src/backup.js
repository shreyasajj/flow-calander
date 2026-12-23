// The day's copy of the database (Phase 14, B1): once per owner's day, a copy written beside its
// name as `.part`, checked, renamed and made readable by its owner only; seven kept. A copy that does
// not check is removed and no older copy goes that day. Copies made before a schema change
// (`flow-pre-…`, migrate.js) are never read, counted or deleted here. Takes `db` and `now`; never
// imports ./db.js, and imports nothing that plans, says or sends.
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export const DAILY_KEPT = 7;
export const DAILY_NAME = /^flow-daily-(\d{4}-\d{2}-\d{2})\.db$/;
/**
 * Above this size a copy is checked by its header only (it is not read into memory). Measured on a
 * 26 MB file of made-up rows: the check alone 34 ms, the day's job 73 ms and about 97 MB more memory;
 * at 100 MB that would be about 370 MB more, so the line is 64 MB (with triggers.js DB_SIZE_BYTES).
 */
export const CHECK_BYTES = 64 * 1024 * 1024;
/** Said once when a copy could not be written, until one is written again. */
export const COULD_NOT_COPY = 'Flow could not write today\'s copy of its database. Your data is as it was. Check the room on the disk.';
const KV = 'backup_last';
const HEADER = Buffer.from('SQLite format 3\0', 'latin1');
const TABLES = ['tasks', 'kv', 'schema_migrations'];

/** The header of a database file says it is whole: its magic, and a page count that fills the file. */
function headerSays(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(100);
    if (fs.readSync(fd, head, 0, 100, 0) < 100 || !head.subarray(0, 16).equals(HEADER)) return false;
    const pageSize = head.readUInt16BE(16) === 1 ? 65536 : head.readUInt16BE(16);
    // The page count is valid when the change counter matches the version-valid-for number.
    const pages = head.readUInt32BE(28);
    return pages > 0 && head.readUInt32BE(24) === head.readUInt32BE(92) && pages * pageSize === fs.fstatSync(fd).size;
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether an open database is a whole Flow database, and its schema. → { ok, schema } */
export function inspect(db) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name));
  const whole = db.pragma('quick_check', { simple: true }) === 'ok' && TABLES.every((t) => tables.has(t));
  return { ok: whole, schema: whole ? db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v ?? 0 : null };
}

/**
 * Whether `file` is a whole Flow database. Read in memory (the file is never opened, so nothing is
 * written beside it): `PRAGMA quick_check` says ok, the tables tasks, kv and schema_migrations are
 * there, and its schema version is read. Over `maxBytes`, its header only.
 * → { ok, schema, how: 'read' | 'header' }
 */
export function checkCopy(file, { maxBytes = CHECK_BYTES } = {}) {
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { ok: false, schema: null, how: 'read' };
  }
  if (size > maxBytes) return { ok: headerSays(file), schema: null, how: 'header' };
  let db;
  try {
    const bytes = fs.readFileSync(file);
    // A WAL database's header says so in bytes 18 and 19 (2); read in memory, it is read as a journal one.
    if (bytes[18] === 2 || bytes[19] === 2) {
      bytes[18] = 1;
      bytes[19] = 1;
    }
    db = new Database(bytes, { readonly: true });
    return { ...inspect(db), how: 'read' };
  } catch {
    return { ok: false, schema: null, how: 'read' };
  } finally {
    db?.close();
  }
}

const readLast = (db) => {
  try {
    return JSON.parse(db.prepare('SELECT value FROM kv WHERE key = ?').get(KV)?.value ?? 'null');
  } catch {
    return null;
  }
};
const writeLast = (db, value) => db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(KV, JSON.stringify(value));

/** The daily copies in `dir`, newest first. → [{ name, day }] */
export function dailyCopies(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).flatMap((name) => {
    const day = DAILY_NAME.exec(name)?.[1];
    return day ? [{ name, day }] : [];
  }).sort((a, b) => (a.day < b.day ? 1 : -1));
}

/** The kind of a failure, never its message or a path. */
const kindOf = (e) => (typeof e?.code === 'string' ? e.code : e?.name ?? 'Error');

/**
 * The day's copy, when `day` has none: written beside its name as `.part`, checked, renamed, made
 * readable by its owner only; then all but the newest DAILY_KEPT daily copies are removed. A copy
 * that could not be written, after one that could, is told once through `tell(sentence)`.
 * `copy(db, file)` writes the copy (default: SQLite's online backup). Never throws.
 * → { wrote: name | null, kept, error: kind | null }
 */
export async function backupIfDue(db, now, { dir, day, copy = (source, file) => source.backup(file), maxBytes, tell = () => {}, write = writeLast }) {
  const name = `flow-daily-${day}.db`;
  const target = path.join(dir, name);
  const part = `${target}.part`;
  let error = null;
  let wrote = null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    // A copy cut short (a stop, a full disk) is never mistaken for one.
    for (const f of fs.readdirSync(dir).filter((n) => DAILY_NAME.test(n.replace(/\.part$/, '')) && n.endsWith('.part'))) fs.rmSync(path.join(dir, f));
    if (!fs.existsSync(target)) {
      await copy(db, part);
      if (!checkCopy(part, { maxBytes }).ok) {
        fs.rmSync(part, { force: true });
        error = 'check';
      } else {
        fs.chmodSync(part, 0o600);
        fs.renameSync(part, target);
        wrote = name;
        // Only after a new copy checked: the oldest past the seven go, never the copy just written
        // (copies dated ahead by a wrong clock sort first and keep their slots until their dates).
        for (const old of dailyCopies(dir).filter((c) => c.name !== name).slice(DAILY_KEPT - 1)) fs.rmSync(path.join(dir, old.name));
      }
    }
  } catch (e) {
    error = kindOf(e);
    try {
      fs.rmSync(part, { force: true });
    } catch {
      // Where the folder cannot be read, nothing was written there either.
    }
  }
  let kept = 0;
  try {
    kept = dailyCopies(dir).length;
  } catch (e) {
    error ??= kindOf(e);
  }
  if (wrote || error) {
    const last = readLast(db);
    // Told once per run of days without a copy: when the last attempt was not one already told.
    if (error && last?.ok !== false) {
      try {
        tell(COULD_NOT_COPY);
      } catch {
        // The message cannot be stored (the same full disk): the status below is still tried.
      }
    }
    try {
      // The first day of a run of days without a copy, kept until a copy is written (the page's "since").
      write(db, { at: now, day, ok: !error, error, kept, ...(error ? { since: last?.ok === false ? last.since ?? last.day : day } : {}) });
    } catch {
      // The database cannot be written (a full disk): the copy stands; the next day tries again.
    }
  }
  return { wrote, kept, error };
}

/**
 * → { last_at, last_day, ok, kept, failing_since } from kv `backup_last`; no path, no name.
 * failing_since: while the last attempt failed, the owner's day of the first failure since the last
 * copy written (a status stored without it: its own day); null otherwise.
 */
export function backupStatus(db) {
  const last = readLast(db);
  return {
    last_at: last?.at ?? null, last_day: last?.day ?? null, ok: last ? last.ok === true : null, kept: last?.kept ?? 0,
    failing_since: last?.ok === false ? last.since ?? last.day ?? null : null,
  };
}
