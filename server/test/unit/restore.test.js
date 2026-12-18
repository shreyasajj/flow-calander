process.env.TZ = 'UTC';
// Unit: one command puts a copy back (scripts/restore.mjs), rule by rule, in temporary directories.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { upgrade, MIGRATIONS } from '../../src/migrations/index.js';
import { restore } from '../../scripts/restore.mjs';

const NOW = Date.UTC(2030, 2, 4, 9);
const SCRIPT = path.resolve(import.meta.dirname, '../../scripts/restore.mjs');
const dirs = [];
const temp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-restore-test-'));
  dirs.push(d);
  return d;
};
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** A Flow database at `file` holding one task titled `title`, closed (journal mode as Flow keeps it). */
function database(file, title, { schema } = {}) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  upgrade(db);
  db.prepare('INSERT INTO tasks (id, title, created_at) VALUES (?, ?, 1)').run('t1', title);
  if (schema) db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, 'from a newer Flow', 1)").run(schema);
  db.close();
  return file;
}
/** The data dir as a running Flow left it: flow.db with a -wal of changes not merged into it, and a -shm. */
function live(dir, title) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'flow.db'));
  db.pragma('journal_mode = WAL');
  upgrade(db);
  db.pragma('wal_autocheckpoint = 0');
  db.prepare('INSERT INTO tasks (id, title, created_at) VALUES (?, ?, 1)').run('t1', title);
  const bytes = Object.fromEntries(['flow.db', 'flow.db-wal', 'flow.db-shm'].map((f) => [f, fs.readFileSync(path.join(dir, f))]));
  // Left open, as by a crash: the -wal stays beside it.
  return { db, bytes };
}
const titleIn = (dir) => {
  const db = new Database(path.join(dir, 'flow.db'), { readonly: true });
  try {
    return db.prepare('SELECT title FROM tasks').get().title;
  } finally {
    db.close();
  }
};

test('rule 1: with no path, one sentence of usage, exit 2', () => {
  assert.deepEqual(restore(undefined, temp()), { code: 2, lines: ['Give the path of a copy to put back: node server/scripts/restore.mjs <copy of flow.db> [data directory].'] });
});

test('rule 2: a file that is not a Flow database, or one of a newer schema, is refused and nothing is touched', () => {
  const dir = temp();
  const data = path.join(dir, 'data');
  database(path.join(fs.mkdirSync(data, { recursive: true }) ?? data, 'flow.db'), 'Mine');
  const before = fs.readdirSync(data).map((f) => [f, fs.readFileSync(path.join(data, f))]);
  fs.writeFileSync(path.join(dir, 'notes.db'), 'not a database');
  assert.deepEqual(restore(path.join(dir, 'notes.db'), data, { now: NOW }), { code: 2, lines: ['That file is not a whole Flow database. Nothing was changed.'] });
  assert.equal(restore(path.join(dir, 'missing.db'), data, { now: NOW }).code, 2);
  const newer = database(path.join(dir, 'newer.db'), 'From the future', { schema: MIGRATIONS.length + 1 });
  assert.deepEqual(restore(newer, data, { now: NOW }), { code: 2, lines: [`This copy was written by a newer Flow (schema ${MIGRATIONS.length + 1}). Use that version's image. Nothing was changed.`] });
  assert.deepEqual(fs.readdirSync(data).map((f) => [f, fs.readFileSync(path.join(data, f))]), before);
});

test('rules 3 to 5: what is there is moved aside, the copy is put in place readable by its owner only, and three lines say so', () => {
  const dir = temp();
  const data = path.join(dir, 'data');
  const { db, bytes } = live(data, 'Damaged');
  const copy = database(path.join(dir, 'flow-daily-2030-03-03.db'), 'Yesterday');
  const copyBytes = fs.readFileSync(copy);
  const out = restore(copy, data, { now: NOW });
  db.close();
  const aside = path.join(data, 'restored-over', '2030-03-04T09-00-00-000Z');
  assert.deepEqual(out, { code: 0, lines: [`Put in place: ${copy} is now ${path.join(data, 'flow.db')} (schema ${MIGRATIONS.length}).`, `The database it replaced is in ${aside}.`, 'Start Flow.'] });
  assert.equal(titleIn(data), 'Yesterday');
  assert.deepEqual(fs.readFileSync(copy), copyBytes, 'the copy itself stays where it is, as it was');
  assert.equal(fs.statSync(path.join(data, 'flow.db')).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(aside).sort(), ['flow.db', 'flow.db-shm', 'flow.db-wal']);
  void bytes;
});

test('a stale -wal beside the old database is moved with it, and none is beside the new one', () => {
  const dir = temp();
  const data = path.join(dir, 'data');
  const { db } = live(data, 'Unmerged change');
  const copy = database(path.join(dir, 'copy.db'), 'Yesterday');
  const out = restore(copy, data, { now: NOW });
  db.close();
  assert.equal(out.code, 0);
  assert.ok(!fs.existsSync(path.join(data, 'flow.db-wal')) && !fs.existsSync(path.join(data, 'flow.db-shm')));
  // Opened as Flow opens it, the restored database holds the copy's rows, nothing of the old -wal.
  const opened = new Database(path.join(data, 'flow.db'));
  assert.deepEqual(opened.prepare('SELECT title FROM tasks').all(), [{ title: 'Yesterday' }]);
  opened.close();
});

test('the old database, moved aside, is byte for byte what it was', () => {
  const dir = temp();
  const data = path.join(dir, 'data');
  const { db, bytes } = live(data, 'Damaged');
  const now = Object.fromEntries(Object.keys(bytes).map((f) => [f, fs.readFileSync(path.join(data, f))]));
  restore(database(path.join(dir, 'copy.db'), 'Yesterday'), data, { now: NOW });
  db.close();
  const aside = path.join(data, 'restored-over', '2030-03-04T09-00-00-000Z');
  for (const [f, b] of Object.entries(now)) assert.deepEqual(fs.readFileSync(path.join(aside, f)), b, f);
});

test('a second restore keeps the first one\'s moved files, also in the same millisecond', () => {
  const dir = temp();
  const data = path.join(dir, 'data');
  database(path.join(fs.mkdirSync(data, { recursive: true }) ?? data, 'flow.db'), 'First');
  const copy = database(path.join(dir, 'copy.db'), 'Yesterday');
  restore(copy, data, { now: NOW });
  const second = restore(copy, data, { now: NOW });
  restore(copy, data, { now: NOW + 1000 });
  const over = path.join(data, 'restored-over');
  assert.deepEqual(fs.readdirSync(over).sort(), ['2030-03-04T09-00-00-000Z', '2030-03-04T09-00-00-000Z-2', '2030-03-04T09-00-01-000Z']);
  assert.equal(titleIn(path.join(over, '2030-03-04T09-00-00-000Z')), 'First');
  assert.match(second.lines[1], /-2\.$/);
});

test('rule 6: the copy step fails: the old files are back where they were', () => {
  const dir = temp();
  const data = path.join(dir, 'data');
  const { db } = live(data, 'Mine');
  const before = Object.fromEntries(['flow.db', 'flow.db-wal', 'flow.db-shm'].map((f) => [f, fs.readFileSync(path.join(data, f))]));
  const out = restore(database(path.join(dir, 'copy.db'), 'Yesterday'), data, { now: NOW, put: (from, to) => { fs.writeFileSync(to, 'half'); throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } });
  assert.deepEqual(out, { code: 1, lines: ['The copy could not be put in place. The database that was there is back where it was. Nothing else was changed.'] });
  // Compared before the crashed handle is closed: closing it merges its -wal into flow.db.
  for (const [f, b] of Object.entries(before)) assert.ok(fs.readFileSync(path.join(data, f)).equals(b), f);
  assert.deepEqual(fs.readdirSync(path.join(data, 'restored-over')), []);
  db.close();
});

test('into an empty directory: nothing is moved, and it says there was none', () => {
  const dir = temp();
  const out = restore(database(path.join(dir, 'copy.db'), 'Yesterday'), path.join(dir, 'fresh'), { now: NOW });
  assert.deepEqual(out.lines.slice(1), ['There was no database there before.', 'Start Flow.']);
  assert.ok(!fs.existsSync(path.join(dir, 'fresh', 'restored-over')));
});

test('a copy over the size read in memory is checked from a temporary copy of it, schema and all', () => {
  const dir = temp();
  const copy = database(path.join(dir, 'copy.db'), 'Large');
  assert.equal(restore(copy, path.join(dir, 'a'), { now: NOW, maxBytes: 1024 }).code, 0);
  const newer = database(path.join(dir, 'newer.db'), 'Newer', { schema: MIGRATIONS.length + 1 });
  assert.match(restore(newer, path.join(dir, 'b'), { now: NOW, maxBytes: 1024 }).lines[0], /newer Flow/);
  const other = new Database(path.join(dir, 'other.db'));
  other.exec('CREATE TABLE notes (id INTEGER)');
  other.close();
  assert.equal(restore(path.join(dir, 'other.db'), path.join(dir, 'c'), { now: NOW, maxBytes: 1 }).code, 2);
});

test('run as a command: the data dir from DATA_DIR, the lines on its output, its exit code', () => {
  const dir = temp();
  const copy = database(path.join(dir, 'copy.db'), 'Yesterday');
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const out = execFileSync(process.execPath, [SCRIPT, copy], { env: { ...env, DATA_DIR: path.join(dir, 'data') } }).toString();
  assert.match(out, /Start Flow\.\n$/);
  assert.equal(titleIn(path.join(dir, 'data')), 'Yesterday');
  assert.throws(() => execFileSync(process.execPath, [SCRIPT], { env, stdio: 'pipe' }), (e) => e.status === 2 && /Give the path/.test(String(e.stderr)));
  void NODE_TEST_CONTEXT;
});
