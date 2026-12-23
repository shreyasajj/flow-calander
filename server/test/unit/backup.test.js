process.env.TZ = 'UTC';
// Unit: the day's copy (src/backup.js), in temporary directories, with an injected copy where a
// failure is needed.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { upgrade, MIGRATIONS } from '../../src/migrations/index.js';
import { backupIfDue, backupStatus, checkCopy, dailyCopies, DAILY_KEPT, DAILY_NAME, COULD_NOT_COPY } from '../../src/backup.js';
import { NEVER } from '../../src/nudge-words.js';

const NOW = Date.UTC(2030, 2, 4, 9);
const DAY = 24 * 60 * 60 * 1000;
const dayOf = (n) => new Date(NOW + n * DAY).toISOString().slice(0, 10);
const dirs = [];
const temp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-backup-'));
  dirs.push(d);
  return d;
};
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** A live database on disk in WAL mode, as Flow keeps it. */
const live = (dir = temp()) => {
  const db = new Database(path.join(dir, 'flow.db'));
  db.pragma('journal_mode = WAL');
  upgrade(db);
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t1', 'Report', 1)").run();
  return db;
};
const told = () => {
  const said = [];
  return { said, tell: (s) => said.push(s) };
};

test('no copy for the day: one is written, checked and named for the day', async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  const out = await backupIfDue(db, NOW, { dir, day: dayOf(0) });
  assert.deepEqual(out, { wrote: `flow-daily-${dayOf(0)}.db`, kept: 1, error: null });
  assert.match(out.wrote, DAILY_NAME);
  assert.deepEqual(checkCopy(path.join(dir, out.wrote)), { ok: true, schema: MIGRATIONS.length, how: 'read' });
  // Read in memory, a WAL database's header must say rollback journal (bytes 18 and 19), as checkCopy does.
  const bytes = fs.readFileSync(path.join(dir, out.wrote));
  bytes[18] = 1;
  bytes[19] = 1;
  const copy = new Database(bytes);
  assert.equal(copy.prepare('SELECT title FROM tasks').get().title, 'Report');
  copy.close();
  assert.deepEqual(backupStatus(db), { last_at: NOW, last_day: dayOf(0), ok: true, kept: 1, failing_since: null });
  db.close();
});

test('one exists: nothing is written', async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  await backupIfDue(db, NOW, { dir, day: dayOf(0) });
  let asked = 0;
  const out = await backupIfDue(db, NOW + 1000, { dir, day: dayOf(0), copy: () => { asked += 1; } });
  assert.deepEqual([out, asked], [{ wrote: null, kept: 1, error: null }, 0]);
  db.close();
});

test('eight days: the oldest goes after the new one checked', async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  for (let d = 0; d < 8; d++) await backupIfDue(db, NOW + d * DAY, { dir, day: dayOf(d) });
  assert.deepEqual(dailyCopies(dir).map((c) => c.day), [7, 6, 5, 4, 3, 2, 1].map(dayOf));
  assert.equal(DAILY_KEPT, 7);
  db.close();
});

test('copies dated ahead by a wrong clock never push out the copy just written', async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  // A clock a year ahead for a week: seven copies dated then.
  for (let d = 400; d < 407; d++) await backupIfDue(db, NOW + d * DAY, { dir, day: dayOf(d) });
  const out = await backupIfDue(db, NOW, { dir, day: dayOf(0) });
  assert.equal(out.wrote, `flow-daily-${dayOf(0)}.db`);
  assert.deepEqual(dailyCopies(dir).map((c) => c.day), [406, 405, 404, 403, 402, 401, 0].map(dayOf));
  db.close();
});

test('a copy that does not check is removed and the seven before it stay', async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  for (let d = 0; d < 7; d++) await backupIfDue(db, NOW + d * DAY, { dir, day: dayOf(d) });
  const { said, tell } = told();
  const out = await backupIfDue(db, NOW + 7 * DAY, { dir, day: dayOf(7), tell, copy: (_db, file) => fs.writeFileSync(file, 'not a database') });
  assert.deepEqual(out, { wrote: null, kept: 7, error: 'check' });
  assert.deepEqual(dailyCopies(dir).map((c) => c.day), [6, 5, 4, 3, 2, 1, 0].map(dayOf));
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.part')), []);
  assert.deepEqual(said, [COULD_NOT_COPY]);
  db.close();
});

test('the copy function throws: nothing is removed, the status says not ok and names a kind', async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  await backupIfDue(db, NOW, { dir, day: dayOf(0) });
  const full = Object.assign(new Error(`no room left on ${dir}`), { code: 'ENOSPC' });
  const out = await backupIfDue(db, NOW + DAY, { dir, day: dayOf(1), copy: async () => { throw full; } });
  assert.deepEqual(out, { wrote: null, kept: 1, error: 'ENOSPC' });
  assert.deepEqual(backupStatus(db), { last_at: NOW + DAY, last_day: dayOf(1), ok: false, kept: 1, failing_since: dayOf(1) });
  const stored = db.prepare("SELECT value FROM kv WHERE key = 'backup_last'").get().value;
  assert.ok(!stored.includes(dir) && !stored.includes('room'), stored);
  // A failure without a code is named by its kind.
  assert.equal((await backupIfDue(db, NOW + 2 * DAY, { dir, day: dayOf(2), copy: () => { throw new TypeError('x'); } })).error, 'TypeError');
  db.close();
});

test('a message that cannot be stored: nothing is thrown, the status is still written', async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  await backupIfDue(db, NOW, { dir, day: dayOf(0) });
  const full = () => { throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }); };
  const out = await backupIfDue(db, NOW + DAY, { dir, day: dayOf(1), copy: async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); }, tell: full });
  assert.deepEqual(out, { wrote: null, kept: 1, error: 'ENOSPC' });
  assert.deepEqual(backupStatus(db), { last_at: NOW + DAY, last_day: dayOf(1), ok: false, kept: 1, failing_since: dayOf(1) });
  db.close();
});

test('a .part left behind is removed', async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, `flow-daily-${dayOf(-1)}.db.part`), 'cut short');
  await backupIfDue(db, NOW, { dir, day: dayOf(0) });
  assert.deepEqual(fs.readdirSync(dir), [`flow-daily-${dayOf(0)}.db`]);
  db.close();
});

test('flow-pre files are never touched', async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  fs.mkdirSync(dir);
  const pre = ['flow-pre-v20-1.db', 'flow-pre-v21-2.db', 'notes.txt'];
  for (const n of pre) fs.writeFileSync(path.join(dir, n), n);
  for (let d = 0; d < 9; d++) await backupIfDue(db, NOW + d * DAY, { dir, day: dayOf(d) });
  for (const n of pre) assert.equal(fs.readFileSync(path.join(dir, n), 'utf8'), n);
  assert.equal(backupStatus(db).kept, 7);
  db.close();
});

test('the copy is readable by its owner only', { skip: process.platform === 'win32' && 'no file modes on this platform' }, async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  const { wrote } = await backupIfDue(db, NOW, { dir, day: dayOf(0) });
  assert.equal(fs.statSync(path.join(dir, wrote)).mode & 0o777, 0o600);
  db.close();
});

test('a file over the size is checked by its header and says so', async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  const { wrote } = await backupIfDue(db, NOW, { dir, day: dayOf(0), maxBytes: 1024 });
  const file = path.join(dir, wrote);
  assert.deepEqual(checkCopy(file, { maxBytes: 1024 }), { ok: true, schema: null, how: 'header' });
  // Cut short, its header no longer fills the file; another file's header is not a database's.
  const cut = path.join(dir, 'cut.db');
  fs.writeFileSync(cut, fs.readFileSync(file).subarray(0, 4096));
  assert.equal(checkCopy(cut, { maxBytes: 1024 }).ok, false);
  fs.writeFileSync(cut, Buffer.alloc(8192, 1));
  assert.equal(checkCopy(cut, { maxBytes: 1024 }).ok, false);
  fs.writeFileSync(cut, 'tiny');
  assert.equal(checkCopy(cut, { maxBytes: 1 }).ok, false);
  db.close();
});

test('a copy is checked: a missing file, a damaged one and a database that is not Flow\'s are not ok', () => {
  const dir = temp();
  assert.deepEqual(checkCopy(path.join(dir, 'none.db')), { ok: false, schema: null, how: 'read' });
  const other = new Database(path.join(dir, 'other.db'));
  other.exec('CREATE TABLE notes (id INTEGER)');
  other.close();
  assert.deepEqual(checkCopy(path.join(dir, 'other.db')), { ok: false, schema: null, how: 'read' });
  const db = live(dir);
  db.pragma('wal_checkpoint(TRUNCATE)');
  const bytes = fs.readFileSync(path.join(dir, 'flow.db'));
  bytes.fill(0xff, 4096 * 2, 4096 * 2 + 200);
  fs.writeFileSync(path.join(dir, 'damaged.db'), bytes);
  assert.equal(checkCopy(path.join(dir, 'damaged.db')).ok, false);
  db.close();
});

test('not ok after ok: one message; not ok twice: still one; ok then not ok: one more', async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  const { said, tell } = told();
  const fail = async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
  await backupIfDue(db, NOW, { dir, day: dayOf(0), tell });
  await backupIfDue(db, NOW + DAY, { dir, day: dayOf(1), tell, copy: fail });
  assert.equal(said.length, 1);
  await backupIfDue(db, NOW + 2 * DAY, { dir, day: dayOf(2), tell, copy: fail });
  assert.equal(said.length, 1);
  await backupIfDue(db, NOW + 3 * DAY, { dir, day: dayOf(3), tell });
  await backupIfDue(db, NOW + 4 * DAY, { dir, day: dayOf(4), tell, copy: fail });
  assert.deepEqual(said, [COULD_NOT_COPY, COULD_NOT_COPY]);
  // The sentence holds no word Flow never says.
  for (const word of NEVER) assert.ok(!COULD_NOT_COPY.toLowerCase().includes(word), word);
  db.close();
});

test('a run of days without a copy: the status names its first day until a copy is written', async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  const fail = async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
  await backupIfDue(db, NOW, { dir, day: dayOf(0) });
  await backupIfDue(db, NOW + DAY, { dir, day: dayOf(1), copy: fail });
  await backupIfDue(db, NOW + 2 * DAY, { dir, day: dayOf(2), copy: fail });
  assert.deepEqual([backupStatus(db).last_day, backupStatus(db).failing_since], [dayOf(2), dayOf(1)]);
  await backupIfDue(db, NOW + 3 * DAY, { dir, day: dayOf(3) });
  assert.equal(backupStatus(db).failing_since, null);
  // A failed status stored before failing_since was kept: its own day.
  db.prepare("UPDATE kv SET value = ? WHERE key = 'backup_last'").run(JSON.stringify({ at: NOW, day: dayOf(4), ok: false, error: 'ENOSPC', kept: 1 }));
  assert.equal(backupStatus(db).failing_since, dayOf(4));
  db.close();
});

test('a status that cannot be stored or read: the copy stands, and the status reads as none', async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  const out = await backupIfDue(db, NOW, { dir, day: dayOf(0), write: () => { throw new Error('full'); } });
  assert.equal(out.wrote, `flow-daily-${dayOf(0)}.db`);
  assert.deepEqual(backupStatus(db), { last_at: null, last_day: null, ok: null, kept: 0, failing_since: null });
  db.prepare("INSERT INTO kv (key, value) VALUES ('backup_last', 'not json')").run();
  assert.deepEqual(backupStatus(db), { last_at: null, last_day: null, ok: null, kept: 0, failing_since: null });
  db.close();
});

test('a backups folder that cannot be made or read: nothing is thrown, the kind is named, the status says not ok', async () => {
  const db = live();
  const dir = path.join(temp(), 'backups');
  fs.writeFileSync(dir, 'a file where the folder goes');
  const out = await backupIfDue(db, NOW, { dir, day: dayOf(0) });
  assert.equal(out.wrote, null);
  assert.equal(out.kept, 0);
  assert.equal(out.error, 'EEXIST');
  assert.deepEqual(backupStatus(db), { last_at: NOW, last_day: dayOf(0), ok: false, kept: 0, failing_since: dayOf(0) });
  db.close();
});

test('backup.js imports nothing that plans, says or sends', () => {
  const imports = fs.readFileSync(new URL('../../src/backup.js', import.meta.url), 'utf8').match(/^import .*$/gm);
  assert.deepEqual(imports.map((l) => l.match(/from '([^']+)'/)[1]).sort(), ['better-sqlite3', 'node:fs', 'node:path']);
});
