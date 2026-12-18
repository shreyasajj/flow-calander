process.env.TZ = 'UTC'; // These examples are written on the UTC clock; the *-zone files cover other zones.
// Unit: the migration runner and the baseline migration, against in-memory and
// temporary file databases.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { migrate, schemaVersion } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import baseline from '../../src/migrations/001-baseline.js';
import { legacySchema } from '../support/legacy-schema.js';
import { dayWindows } from '../../src/plan.js';
import { DEFAULT_WORK_HOURS, DEFAULT_PERSONAL_HOURS } from '../../src/settings.js';

const mem = () => new Database(':memory:');
const dirs = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-migrate-'));
  dirs.push(dir);
  return dir;
};
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const tableExists = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

/** A migration that creates `table` and counts how often it ran. */
const creating = (version, name, table) => {
  const m = { version, name, runs: 0, up(db) { m.runs += 1; db.exec(`CREATE TABLE ${table} (id INTEGER)`); } };
  return m;
};

/** A database as the server built it before migrations existed: the schema, no bookkeeping, some rows. */
function legacy(db) {
  legacySchema(db);
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('p1', 'Home', '#123456', 1)").run();
  db.prepare(`INSERT INTO tasks (id, title, description, project_id, priority, duration_minutes, min_chunk_minutes,
    deadline_ts, status, category, created_at) VALUES ('t1', 'Fix the gate', 'rusty', 'p1', 'high', 45, 15, 99, 'todo', 'personal', 2)`).run();
  db.prepare(`INSERT INTO events (id, title, start_ts, end_ts, color, created_at, all_day, conflict)
    VALUES ('e1', 'Dentist', 1000, 2000, '#0984e3', 3, 0, 1)`).run();
  return db;
}

/** Every user table's rows, and the schema, except the runner's own table. */
function snapshot(db) {
  const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'schema_migrations%' ORDER BY type, name").all();
  const rows = Object.fromEntries(schema.filter((s) => s.type === 'table')
    .map((s) => [s.name, db.prepare(`SELECT * FROM "${s.name}" ORDER BY rowid`).all()]));
  return { schema, rows };
}

test('a new database gets every migration, in order', () => {
  const db = mem();
  const order = [];
  const a = { version: 1, name: 'a', up(d) { order.push('a'); d.exec('CREATE TABLE first (id INTEGER)'); } };
  const b = { version: 2, name: 'b', up(d) { order.push('b'); d.exec('CREATE TABLE second (id INTEGER)'); } };
  const result = migrate(db, [a, b]);
  assert.deepEqual(result, { from: 0, to: 2, applied: ['a', 'b'], backup: null });
  assert.deepEqual(order, ['a', 'b']);
  assert.ok(tableExists(db, 'first') && tableExists(db, 'second'));
  assert.equal(schemaVersion(db), 2);
});

test('running again changes nothing', () => {
  const db = mem();
  const list = [creating(1, 'a', 'first'), creating(2, 'b', 'second')];
  migrate(db, list);
  const again = migrate(db, list);
  assert.deepEqual(again, { from: 2, to: 2, applied: [], backup: null });
  assert.deepEqual(list.map((m) => m.runs), [1, 1]);
});

test('only migrations newer than the database run', () => {
  const db = mem();
  const m1 = creating(1, 'a', 'first');
  const m2 = creating(2, 'b', 'second');
  migrate(db, [m1]);
  const result = migrate(db, [m1, m2]);
  assert.deepEqual(result.applied, ['b']);
  assert.equal(result.from, 1);
  assert.equal(m1.runs, 1);
  assert.equal(m2.runs, 1);
});

test('a failing migration leaves no trace and names itself', () => {
  const db = mem();
  const m1 = creating(1, 'a', 'first');
  const m2 = { version: 2, name: 'broken', up(d) { d.exec('CREATE TABLE half (id INTEGER)'); throw new Error('boom'); } };
  assert.throws(() => migrate(db, [m1, m2]), (e) => {
    assert.match(e.message, /Migration 2 broken failed: boom/);
    assert.match(e.message, /backup: none/);
    assert.equal(e.cause.message, 'boom');
    return true;
  });
  assert.equal(tableExists(db, 'half'), false);
  assert.equal(tableExists(db, 'first'), true, 'the earlier migration of the same run stays applied');
  assert.equal(schemaVersion(db), 1);
});

test('a database from a newer Flow is refused', () => {
  const db = mem();
  migrate(db, []);
  db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (99, 'future', 0)").run();
  const m1 = creating(1, 'a', 'first');
  assert.throws(() => migrate(db, [m1], { backupDir: '/backups' }), /newer Flow \(schema 99\).*restore a backup from \/backups/);
  assert.equal(m1.runs, 0);
});

test('the list must be numbered from 1 without gaps', () => {
  const up = () => {};
  assert.throws(() => migrate(mem(), [{ version: 2, name: 'b', up }]), /numbered 1, 2, 3/);
  assert.throws(() => migrate(mem(), [{ version: 1, name: 'a', up }, { version: 3, name: 'c', up }]), /numbered 1, 2, 3/);
  assert.throws(() => migrate(mem(), [{ version: 1, name: 'a', up }, { version: 1, name: 'a', up }]), /numbered 1, 2, 3/);
});

test('the baseline builds the schema the server expects', () => {
  const db = mem();
  migrate(db, MIGRATIONS);
  for (const c of ['all_day', 'source_id', 'external_uid', 'series_id', 'occurrence_day', 'preferred_start_ts', 'conflict']) {
    assert.ok(columns(db, 'events').includes(c), `events.${c}`);
  }
  assert.ok(columns(db, 'tasks').includes('category'));
  assert.ok(columns(db, 'calendar_sources').includes('push_enabled'));
  for (const t of ['projects', 'tasks', 'events', 'schedule_blocks', 'settings', 'calendar_sources', 'buddies',
    'notifications', 'event_series', 'series_exceptions', 'pushed_blocks']) {
    assert.ok(tableExists(db, t), t);
  }
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'events_series_day'").get());
  assert.equal(schemaVersion(db), MIGRATIONS.length);
});

test('the baseline changes nothing in an existing database', () => {
  const db = legacy(new Database(path.join(tmp(), 'flow.db')));
  db.pragma('journal_mode = WAL');
  const before = snapshot(db);
  migrate(db, [baseline]);
  assert.deepEqual(snapshot(db), before);
  assert.deepEqual(db.prepare('SELECT version, name FROM schema_migrations').all(), [{ version: 1, name: 'baseline' }]);
  db.close();
});

test('an older database missing newer columns is completed', () => {
  const db = mem();
  // projects, tasks and events as the first Flow release created them
  db.exec(`CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#6c5ce7',
  created_at INTEGER NOT NULL
);
CREATE TABLE tasks (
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
CREATE TABLE events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  start_ts INTEGER NOT NULL,
  end_ts INTEGER NOT NULL,
  color TEXT NOT NULL DEFAULT '#0984e3',
  created_at INTEGER NOT NULL
);`);
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('old', 'From long ago', 1)").run();
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES ('ev', 'Old event', 1, 2, 1)").run();
  migrate(db, MIGRATIONS);
  const task = db.prepare("SELECT * FROM tasks WHERE id = 'old'").get();
  assert.equal(task.category, 'work');
  assert.equal(task.title, 'From long ago');
  const event = db.prepare("SELECT * FROM events WHERE id = 'ev'").get();
  assert.equal(event.conflict, 0);
  assert.equal(event.all_day, 0);
  assert.equal(event.series_id, null);
});

test('an existing database is backed up before it is changed', () => {
  const dir = tmp();
  const db = legacy(new Database(path.join(dir, 'flow.db')));
  db.pragma('journal_mode = WAL');
  const backupDir = path.join(dir, 'backups');
  const result = migrate(db, MIGRATIONS, { backupDir, now: () => 1700000000000 });
  assert.equal(result.backup, path.join(backupDir, 'flow-pre-v1-1700000000000.db'));
  const copy = new Database(result.backup, { readonly: true });
  assert.equal(copy.prepare("SELECT title FROM tasks WHERE id = 't1'").get().title, 'Fix the gate');
  copy.close();
  db.close();
});

test('a failing migration names the backup to restore', () => {
  const dir = tmp();
  const db = legacy(new Database(path.join(dir, 'flow.db')));
  const broken = { version: 1, name: 'broken', up() { throw new Error('boom'); } };
  assert.throws(() => migrate(db, [broken], { backupDir: dir, now: () => 5 }),
    new RegExp(`backup: ${path.join(dir, 'flow-pre-v1-5.db').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.ok(fs.existsSync(path.join(dir, 'flow-pre-v1-5.db')));
  db.close();
});

test('a backup copies the Home Assistant token stored in clear; its name, its path and the messages that name it do not hold it', () => {
  const dir = tmp();
  const db = new Database(path.join(dir, 'flow.db'));
  migrate(db, MIGRATIONS);
  const token = 'test-token-abc123';
  db.prepare("INSERT INTO settings (key, value) VALUES ('nudge_channel_token', ?)").run(token);
  const next = { version: MIGRATIONS.length + 1, name: 'next', up() {} };
  const result = migrate(db, [...MIGRATIONS, next], { backupDir: dir, now: () => 7 });
  assert.equal(path.basename(result.backup), `flow-pre-v${next.version}-7.db`);
  assert.ok(!JSON.stringify(result).includes(token));
  // The copy holds the token, as the database does: both are what to protect (README).
  const copy = new Database(result.backup, { readonly: true });
  assert.equal(copy.prepare("SELECT value FROM settings WHERE key = 'nudge_channel_token'").get().value, token);
  copy.close();
  const broken = { version: next.version + 1, name: 'broken', up() { throw new Error('boom'); } };
  assert.throws(() => migrate(db, [...MIGRATIONS, next, broken], { backupDir: dir, now: () => 8 }), (e) => e.message.includes('flow-pre-v') && !e.message.includes(token));
  db.close();
});

test('a new database is not backed up', () => {
  const dir = tmp();
  const db = new Database(path.join(dir, 'flow.db'));
  const backupDir = path.join(dir, 'backups');
  const result = migrate(db, MIGRATIONS, { backupDir });
  assert.equal(result.backup, null);
  assert.ok(!fs.existsSync(backupDir) || fs.readdirSync(backupDir).length === 0);
  db.close();
});

test('nothing is backed up when nothing is pending', () => {
  const dir = tmp();
  const db = legacy(new Database(path.join(dir, 'flow.db')));
  const backupDir = path.join(dir, 'backups');
  let t = 1;
  migrate(db, MIGRATIONS, { backupDir, now: () => t++ });
  const second = migrate(db, MIGRATIONS, { backupDir, now: () => t++ });
  assert.equal(second.backup, null);
  assert.equal(fs.readdirSync(backupDir).length, 1);
  db.close();
});

test('only the newest five backups are kept', () => {
  const dir = tmp();
  const backupDir = path.join(dir, 'backups');
  fs.mkdirSync(backupDir);
  for (let i = 1; i <= 7; i++) fs.writeFileSync(path.join(backupDir, `flow-pre-v1-${i}.db`), '');
  fs.writeFileSync(path.join(backupDir, 'my-own-copy.db'), 'keep me');
  // 9 sorts after 10 by name; the timestamp decides.
  fs.renameSync(path.join(backupDir, 'flow-pre-v1-7.db'), path.join(backupDir, 'flow-pre-v1-10.db'));
  const db = legacy(new Database(path.join(dir, 'flow.db')));
  migrate(db, MIGRATIONS, { backupDir, now: () => 1700000000000 });
  assert.deepEqual(fs.readdirSync(backupDir).sort(), [
    'flow-pre-v1-10.db', 'flow-pre-v1-1700000000000.db', 'flow-pre-v1-4.db', 'flow-pre-v1-5.db', 'flow-pre-v1-6.db', 'my-own-copy.db',
  ]);
  db.close();
});

test('a migration failing on every start does not fill the disk with backups', () => {
  const dir = tmp();
  const backupDir = path.join(dir, 'backups');
  const db = legacy(new Database(path.join(dir, 'flow.db')));
  const broken = { version: 1, name: 'broken', up() { throw new Error('boom'); } };
  for (let t = 1; t <= 8; t++) assert.throws(() => migrate(db, [broken], { backupDir, now: () => t }), /boom/);
  assert.deepEqual(fs.readdirSync(backupDir).sort(),
    ['flow-pre-v1-4.db', 'flow-pre-v1-5.db', 'flow-pre-v1-6.db', 'flow-pre-v1-7.db', 'flow-pre-v1-8.db']);
  const copy = new Database(path.join(backupDir, 'flow-pre-v1-8.db'), { readonly: true });
  assert.equal(copy.prepare("SELECT title FROM tasks WHERE id = 't1'").get().title, 'Fix the gate', 'the newest backup is a good one');
  copy.close();
  db.close();
});

test('a backup that cannot be written stops the upgrade', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'not-a-dir'), '');
  const db = legacy(new Database(path.join(dir, 'flow.db')));
  const m1 = creating(1, 'a', 'first');
  assert.throws(() => migrate(db, [m1], { backupDir: path.join(dir, 'not-a-dir', 'backups') }));
  assert.equal(schemaVersion(db), 0);
  assert.equal(m1.runs, 0);
  assert.equal(tableExists(db, 'first'), false);
  db.close();
});

// ---------- 003: sessions and integration tokens ----------

/** A database as P1 left it: migrations 1 and 2, with one capture. */
function beforeTokens() {
  const db = mem();
  migrate(db, MIGRATIONS.slice(0, 2));
  db.prepare(`INSERT INTO captures (id, text, source, status, next_attempt_at, created_at)
    VALUES ('c1', 'buy milk', 'app', 'pending', 1, 1)`).run();
  return db;
}

test('migration 3 adds sessions and tokens and marks existing captures as captures', () => {
  const db = beforeTokens();
  const result = migrate(db, MIGRATIONS.slice(0, 3));
  assert.deepEqual(result.applied, ['tokens-sessions']);
  assert.ok(tableExists(db, 'sessions') && tableExists(db, 'api_tokens'));
  assert.deepEqual(columns(db, 'sessions'), ['hash', 'kind', 'expires', 'created_at']);
  assert.deepEqual(columns(db, 'api_tokens'), ['id', 'name', 'hash', 'scopes', 'created_at', 'last_used_at', 'revoked_at']);
  const capture = db.prepare('SELECT kind, token_id, text FROM captures').get();
  assert.deepEqual(capture, { kind: 'capture', token_id: null, text: 'buy milk' });
});

test('sign-ins from before the upgrade are carried over', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 5000 });
  const db = beforeTokens();
  db.exec('CREATE TABLE oidc_sessions (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, expires INTEGER NOT NULL)');
  const insert = db.prepare('INSERT INTO oidc_sessions (hash, kind, expires) VALUES (?, ?, ?)');
  insert.run('h-browser', 'browser', 9000);
  insert.run('h-app', 'app', 8000);
  insert.run('h-old', 'app', 4000);
  const before = db.prepare('SELECT * FROM oidc_sessions ORDER BY hash').all();
  migrate(db, MIGRATIONS);
  assert.deepEqual(db.prepare('SELECT hash, kind, expires FROM sessions ORDER BY hash').all(), [
    { hash: 'h-app', kind: 'app', expires: 8000 },
    { hash: 'h-browser', kind: 'browser', expires: 9000 },
  ]);
  assert.deepEqual(db.prepare('SELECT * FROM oidc_sessions ORDER BY hash').all(), before, 'the old table is left as it was');
});

test('a server that never used Authelia migrates without that table', () => {
  const db = beforeTokens();
  migrate(db, MIGRATIONS);
  assert.equal(tableExists(db, 'oidc_sessions'), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
});

// ---------- 004: plans, block identity, kv ----------

/** A database as P2 left it: migrations 1 to 3. */
function beforePlans() {
  const db = mem();
  migrate(db, MIGRATIONS.slice(0, 3));
  return db;
}
const indexExists = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name));

test('migration 4 adds plans and numbers existing blocks per task in time order', () => {
  const db = beforePlans();
  for (const id of ['a', 'b']) db.prepare("INSERT INTO tasks (id, title, created_at) VALUES (?, 'x', 1)").run(id);
  const block = db.prepare('INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts) VALUES (?, ?, ?, ?)');
  // Out of time order, and two of task a sharing a start (ties go by id).
  block.run('a-late', 'a', 300, 400);
  block.run('a-tie-2', 'a', 100, 200);
  block.run('a-tie-1', 'a', 100, 150);
  block.run('b-only', 'b', 50, 60);
  const result = migrate(db, MIGRATIONS.slice(0, 4));
  assert.deepEqual(result.applied, ['plans']);
  assert.deepEqual(db.prepare('SELECT id, seq, kind, locked, status, plan_id FROM schedule_blocks ORDER BY task_id, seq').all(), [
    { id: 'a-tie-1', seq: 0, kind: 'task', locked: 0, status: 'planned', plan_id: null },
    { id: 'a-tie-2', seq: 1, kind: 'task', locked: 0, status: 'planned', plan_id: null },
    { id: 'a-late', seq: 2, kind: 'task', locked: 0, status: 'planned', plan_id: null },
    { id: 'b-only', seq: 0, kind: 'task', locked: 0, status: 'planned', plan_id: null },
  ]);
  assert.ok(indexExists(db, 'schedule_blocks_task_seq'));
  assert.ok(indexExists(db, 'plans_created'));
  assert.deepEqual(columns(db, 'plans'), ['id', 'created_at', 'reason', 'summary', 'duration_ms']);
  assert.deepEqual(db.prepare('SELECT key, value FROM kv').all(), [{ key: 'revision', value: '1' }]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM plans').get().n, 0);
});

test('migration 4 runs on a database with no blocks', () => {
  const db = beforePlans();
  migrate(db, MIGRATIONS.slice(0, 4));
  assert.equal(schemaVersion(db), 4);
  assert.ok(indexExists(db, 'schedule_blocks_task_seq'));
  assert.equal(db.prepare("SELECT value FROM kv WHERE key = 'revision'").get().value, '1');
});

test('migration 4 numbers blocks whose task is gone', () => {
  // Written by an older server with foreign keys off: blocks of deleted tasks are still there.
  const db = beforePlans();
  db.pragma('foreign_keys = OFF');
  const block = db.prepare('INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts) VALUES (?, ?, ?, ?)');
  block.run('o1', 'deleted', 200, 300);
  block.run('o2', 'deleted', 100, 200);
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  assert.deepEqual(db.prepare('SELECT id, seq FROM schedule_blocks ORDER BY seq').all(), [{ id: 'o2', seq: 0 }, { id: 'o1', seq: 1 }]);
});

test('a second block cannot take a seq its task already uses', () => {
  const db = mem();
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('a', 'x', 1)").run();
  db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq) VALUES ('b1', 'a', 1, 2, 0)").run();
  assert.throws(() => db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq) VALUES ('b2', 'a', 3, 4, 0)").run(), /UNIQUE/);
  db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq) VALUES ('b2', 'a', 3, 4, 1)").run();
});

// ---------- 005: task planning fields, row versions, series that keep their zone ----------

test('migration 5 makes every existing task a soft, self-made commitment with nothing done', () => {
  const db = mem();
  migrate(db, MIGRATIONS.slice(0, 4));
  db.prepare("INSERT INTO tasks (id, title, deadline_ts, created_at) VALUES ('due', 'Has a deadline', 5000, 111)").run();
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('open', 'No deadline', 222)").run();
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES ('ev', 'Meeting', 1, 2, 333)").run();
  db.prepare(`INSERT INTO event_series (id, title, start_minute, duration_minutes, freq, interval, days, start_day, created_at)
    VALUES ('s', 'Gym', 420, 60, 'daily', 1, '', '2030-01-07', 444)`).run();
  const result = migrate(db, MIGRATIONS.slice(0, 5));
  assert.deepEqual(result.applied, ['task-planning-fields']);
  assert.deepEqual(db.prepare('SELECT id, deadline_kind, earliest_start_ts, commitment, done_minutes, updated_at, version FROM tasks ORDER BY id').all(), [
    { id: 'due', deadline_kind: 'soft', earliest_start_ts: null, commitment: 'self', done_minutes: 0, updated_at: 111, version: 1 },
    { id: 'open', deadline_kind: 'soft', earliest_start_ts: null, commitment: 'self', done_minutes: 0, updated_at: 222, version: 1 },
  ]);
  assert.deepEqual(db.prepare('SELECT updated_at, version FROM events').get(), { updated_at: 333, version: 1 });
  assert.deepEqual(db.prepare('SELECT keep_zone, zone FROM event_series').get(), { keep_zone: 0, zone: null });
  assert.equal(columns(db, 'events').includes('locked'), false, 'no events.locked: nothing reads it');
});

test('migration 5 runs on an empty database, and new rows get the defaults', () => {
  const db = mem();
  migrate(db, MIGRATIONS.slice(0, 5));
  assert.equal(schemaVersion(db), 5);
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t', 'x', 1)").run();
  assert.deepEqual(db.prepare('SELECT deadline_kind, commitment, done_minutes, version, updated_at FROM tasks').get(),
    { deadline_kind: 'soft', commitment: 'self', done_minutes: 0, version: 1, updated_at: null });
});

test('migration 6 records no report time for existing tasks: their blocks in progress count as before', () => {
  const db = mem();
  migrate(db, MIGRATIONS.slice(0, 5));
  db.prepare("INSERT INTO tasks (id, title, created_at, done_minutes) VALUES ('t', 'x', 1, 30)").run();
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 6)).applied, ['task-done-at']);
  assert.equal(schemaVersion(db), 6);
  assert.deepEqual(db.prepare('SELECT done_minutes, done_at FROM tasks').get(), { done_minutes: 30, done_at: null });
});

// ---------- migration 7: the profile and day types ----------

/** A database at migration 6 with a task, an event and a series, and the settings row `app` when given. */
function atSix(app, db = mem()) {
  migrate(db, MIGRATIONS.slice(0, 6));
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t', 'x', 1)").run();
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES ('e', 'Meeting', 1, 2, 3)").run();
  db.prepare(`INSERT INTO event_series (id, title, start_minute, duration_minutes, freq, interval, days, start_day, created_at)
    VALUES ('s', 'Gym', 420, 60, 'daily', 1, '', '2030-01-07', 4)`).run();
  if (app !== undefined) db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?)").run(typeof app === 'string' ? app : JSON.stringify(app));
  return db;
}
const usualWindows = (db, area) => db.prepare(`SELECT weekday, start_minute, end_minute FROM availability_windows
  WHERE day_profile_id = 'usual' AND area = ? ORDER BY weekday`).all(area);
const MIN = 60 * 1000;
const MONDAY = Date.UTC(2030, 0, 7); // the tests run in UTC
/** The windows of the table rows over the week of MONDAY, as the planner sees time: [[start, end]] by local midnight. */
function weekFromRows(rows) {
  const out = [];
  for (let i = -1; i < 7; i++) {
    const midnight = MONDAY + i * 24 * 60 * MIN;
    const weekday = new Date(midnight).getUTCDay();
    for (const r of rows.filter((x) => x.weekday === weekday)) out.push([midnight + r.start_minute * MIN, midnight + r.end_minute * MIN]);
  }
  return out.map(([a, b]) => [Math.max(a, MONDAY), Math.min(b, MONDAY + 7 * 24 * 60 * MIN)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
}

test('migration 7 turns the saved hours into windows of the usual week', () => {
  const workHours = { ...DEFAULT_WORK_HOURS, mon: { enabled: true, start: '08:30', end: '16:00' }, sat: { enabled: false, start: '10:00', end: '14:00' } };
  const db = atSix({ horizonDays: 9, workHours, personalHours: DEFAULT_PERSONAL_HOURS });
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 8)).applied, ['profile', 'day-windows']);
  for (const [area, hours] of [['work', workHours], ['personal', DEFAULT_PERSONAL_HOURS]]) {
    assert.deepEqual(weekFromRows(usualWindows(db, area)), dayWindows(hours, MONDAY, MONDAY + 7 * 24 * 60 * MIN), area);
  }
  assert.deepEqual(usualWindows(db, 'work')[0], { weekday: 1, start_minute: 510, end_minute: 960 });
  assert.equal(usualWindows(db, 'work').some((w) => w.weekday === 6), false, 'Saturday is off');
  assert.deepEqual(db.prepare("SELECT DISTINCT discretionary FROM availability_windows WHERE day_profile_id = 'usual'").all(), [{ discretionary: 0 }]);
});

test('a database that never saved settings gets the default hours', () => {
  const db = atSix();
  migrate(db, MIGRATIONS);
  assert.deepEqual(weekFromRows(usualWindows(db, 'work')), dayWindows(DEFAULT_WORK_HOURS, MONDAY, MONDAY + 7 * 24 * 60 * MIN));
  assert.deepEqual(weekFromRows(usualWindows(db, 'personal')), dayWindows(DEFAULT_PERSONAL_HOURS, MONDAY, MONDAY + 7 * 24 * 60 * MIN));
  assert.equal(usualWindows(db, 'work').length, 5);
  assert.equal(usualWindows(db, 'personal').length, 7);
});

test('a day disabled, a day ending before it starts and a day with an unreadable time get no window', () => {
  const db = atSix({
    workHours: {
      mon: { enabled: false, start: '09:00', end: '17:00' }, tue: { enabled: true, start: '17:00', end: '09:00' }, wed: { enabled: true, start: 'nine', end: '17:00' },
      thu: { enabled: true }, fri: 'all day', sat: { enabled: true, start: '09:00', end: '09:00' },
    },
    personalHours: { fri: { enabled: true, start: '20:00', end: '26:00' }, sat: null },
  });
  migrate(db, MIGRATIONS);
  assert.deepEqual(usualWindows(db, 'work'), [], 'and Sunday is off by default');
  const personal = usualWindows(db, 'personal');
  assert.deepEqual(personal.find((w) => w.weekday === 5), { weekday: 5, start_minute: 1200, end_minute: 1560 }, 'past midnight in the old form');
  assert.equal(personal.some((w) => w.weekday === 6), false, 'a day stored as null gave no time');
  assert.equal(personal.length, 6);
  // A row that is not an object of hours at all: the defaults, as the planner had them.
  const odd = atSix({ workHours: 'evenings', personalHours: [1] });
  migrate(odd, MIGRATIONS);
  assert.equal(usualWindows(odd, 'work').length, 5);
  const none = atSix('null');
  migrate(none, MIGRATIONS);
  assert.equal(usualWindows(none, 'work').length, 5);
});

test('hours stored with seconds, one-digit minutes or a start past midnight give the windows the planner read', () => {
  // As the planner before this phase read them: '09:00:00' is 9:00, '9:5' is 9:05, a start of 25:30
  // is 1:30 the next morning; an end past 48:00 is cut to 48:00.
  const db = atSix({
    workHours: {
      mon: { enabled: true, start: '09:00:00', end: '17:00:00' }, tue: { enabled: true, start: '9:5', end: '17:0' },
      wed: { enabled: true, start: '24:00', end: '26:00' }, thu: { enabled: true, start: '25:30', end: '27:00' },
      fri: { enabled: true, start: '20:00', end: '50:00' }, sat: { enabled: 'yes', start: '10:00', end: '14:00' },
    },
  });
  migrate(db, MIGRATIONS, { now: () => 1234 });
  assert.deepEqual(usualWindows(db, 'work'), [
    { weekday: 1, start_minute: 540, end_minute: 1020 }, { weekday: 2, start_minute: 545, end_minute: 1020 },
    { weekday: 3, start_minute: 1440, end_minute: 1560 }, { weekday: 4, start_minute: 1530, end_minute: 1620 },
    { weekday: 5, start_minute: 1200, end_minute: 2880 }, { weekday: 6, start_minute: 600, end_minute: 840 },
  ]);
  // The rows are dated by the runner's clock.
  assert.deepEqual(db.prepare('SELECT DISTINCT created_at FROM day_profiles').all(), [{ created_at: 1234 }]);
  assert.deepEqual(db.prepare('SELECT DISTINCT updated_at FROM profile').all(), [{ updated_at: 1234 }]);
});

test('an existing database starts with day shape off and marked as migrated', () => {
  const db = atSix();
  migrate(db, MIGRATIONS);
  assert.deepEqual(db.prepare('SELECT key, value, source FROM profile').all(), [{ key: 'day_shape', value: 'false', source: 'migrated' }]);
  // Settings alone (no task) count as existing too.
  const settingsOnly = mem();
  migrate(settingsOnly, MIGRATIONS.slice(0, 6));
  settingsOnly.prepare("INSERT INTO settings (key, value) VALUES ('seeded', '1')").run();
  migrate(settingsOnly, MIGRATIONS);
  assert.equal(settingsOnly.prepare("SELECT source FROM profile WHERE key = 'day_shape'").get().source, 'migrated');
});

test('a new database has no day_shape row', () => {
  const db = mem();
  migrate(db, MIGRATIONS);
  assert.deepEqual(db.prepare('SELECT * FROM profile').all(), []);
});

test('the five day profiles, the weekday map and the transition pairs are seeded', () => {
  const db = mem();
  migrate(db, MIGRATIONS);
  assert.deepEqual(db.prepare('SELECT id, name, kind, inherit_id, inherit_areas, commute_before_minutes, commute_after_minutes, utilisation_percent FROM day_profiles ORDER BY rowid').all(), [
    { id: 'usual', name: 'Usual', kind: 'usual', inherit_id: null, inherit_areas: '', commute_before_minutes: 0, commute_after_minutes: 0, utilisation_percent: null },
    { id: 'office', name: 'Office day', kind: 'office_workday', inherit_id: 'usual', inherit_areas: 'work,personal', commute_before_minutes: 0, commute_after_minutes: 0, utilisation_percent: null },
    { id: 'day_off', name: 'Day off', kind: 'day_off', inherit_id: 'usual', inherit_areas: 'personal', commute_before_minutes: 0, commute_after_minutes: 0, utilisation_percent: null },
    { id: 'travel', name: 'Travel day', kind: 'travel_day', inherit_id: null, inherit_areas: '', commute_before_minutes: 0, commute_after_minutes: 0, utilisation_percent: null },
    { id: 'recovery', name: 'Recovery day', kind: 'recovery_day', inherit_id: 'usual', inherit_areas: 'personal', commute_before_minutes: 0, commute_after_minutes: 0, utilisation_percent: 30 },
  ]);
  assert.deepEqual(db.prepare("SELECT weekday, start_minute, end_minute, area, discretionary FROM availability_windows WHERE day_profile_id = 'day_off'").all(),
    [{ weekday: null, start_minute: 540, end_minute: 1020, area: 'personal', discretionary: 0 }]);
  assert.deepEqual(db.prepare('SELECT weekday, day_profile_id FROM weekday_profiles ORDER BY weekday').all(),
    [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, day_profile_id: 'usual' })));
  assert.deepEqual(db.prepare('SELECT * FROM day_overrides').all(), []);
  assert.deepEqual(db.prepare('SELECT * FROM day_state').all(), []);
});

test('the seeded pairs are the spec\'s midpoints', () => {
  const db = mem();
  migrate(db, MIGRATIONS);
  const pairs = Object.fromEntries(db.prepare('SELECT from_context, to_context, minutes, source FROM transition_costs').all()
    .map((r) => [`${r.from_context} > ${r.to_context}`, [r.minutes, r.source]]));
  assert.deepEqual(pairs, {
    'household > work_computer': [15, 'default'], // 10–20
    'household > personal_computer': [15, 'default'],
    'work_computer > personal_computer': [25, 'default'], // 20–30
    'personal_computer > work_computer': [25, 'default'],
    'exercise > work_computer': [40, 'default'], // 30–45 → 37.5, up to five minutes
    'exercise > personal_computer': [40, 'default'],
    'errand > *': [55, 'default'], // 45–60 → 52.5
    'travel > *': [55, 'default'],
    'social > *': [55, 'default'],
    '* > rest': [0, 'default'],
    '* > eating': [0, 'default'],
  });
});

test('tasks, events and series gain their columns with zero travel and no kind', () => {
  const db = atSix();
  migrate(db, MIGRATIONS);
  assert.deepEqual(db.prepare('SELECT context, travel_before_minutes, travel_after_minutes FROM tasks').get(), { context: null, travel_before_minutes: 0, travel_after_minutes: 0 });
  assert.deepEqual(db.prepare('SELECT travel_before_minutes, travel_after_minutes FROM events').get(), { travel_before_minutes: 0, travel_after_minutes: 0 });
  assert.deepEqual(db.prepare('SELECT travel_before_minutes, travel_after_minutes FROM event_series').get(), { travel_before_minutes: 0, travel_after_minutes: 0 });
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('new', 'y', 5)").run();
  assert.deepEqual(db.prepare("SELECT context, travel_before_minutes FROM tasks WHERE id = 'new'").get(), { context: null, travel_before_minutes: 0 });
});

test('the profile version starts at 1', () => {
  const db = atSix();
  migrate(db, MIGRATIONS);
  assert.equal(db.prepare("SELECT value FROM kv WHERE key = 'profile_version'").get().value, '1');
  assert.equal(schemaVersion(db), MIGRATIONS.length);
});

test('migration 7 leaves the settings row as it was', () => {
  const text = '{"horizonDays":9,"theme":"dark","workHours":{"mon":{"enabled":true}}}';
  const db = atSix(text);
  migrate(db, MIGRATIONS);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'app'").get().value, text);
});

// ---------- migration 8: extra hours for one date ----------

test('migration 8 adds an empty table and changes no row', () => {
  // A database at 7 with rows in every table a plan, a capture and a day type touch.
  const db = atSix({ horizonDays: 9 });
  migrate(db, MIGRATIONS.slice(0, 7));
  db.prepare("INSERT INTO plans (id, created_at, reason, summary, duration_ms) VALUES ('p1', 5, 'test', '{}', 1)").run();
  db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq, locked, plan_id) VALUES ('b1', 't', 100, 200, 0, 1, 'p1')").run();
  db.prepare("INSERT INTO captures (id, text, status, next_attempt_at, created_at, kind) VALUES ('c1', 'buy milk', 'pending', 0, 0, 'capture')").run();
  db.prepare("INSERT INTO day_overrides (day, day_profile_id, created_at) VALUES ('2030-01-08', 'day_off', 1)").run();
  db.prepare("INSERT OR REPLACE INTO profile (key, value, source, updated_at) VALUES ('day_shape', 'true', 'owner', 1)").run();
  const before = snapshot(db);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 8)).applied, ['day-windows']);
  const after = snapshot(db);
  assert.deepEqual(Object.keys(after.rows).filter((t) => t !== 'day_windows'), Object.keys(before.rows));
  for (const table of Object.keys(before.rows)) assert.deepEqual(after.rows[table], before.rows[table], table);
  assert.deepEqual(after.rows.day_windows, []);
  assert.deepEqual(after.schema.filter((x) => !before.schema.some((y) => y.name === x.name)).map((x) => `${x.type} ${x.name}`), ['index day_windows_day', 'index sqlite_autoindex_day_windows_1', 'table day_windows'], 'the table, its key and its index');
  assert.deepEqual(columns(db, 'day_windows'), ['id', 'day', 'start_minute', 'end_minute', 'area', 'discretionary', 'source', 'created_at']);
  assert.ok(indexExists(db, 'day_windows_day'));
});

// ---------- migration 9: the journal ----------

test('migration 9 adds three empty tables and changes no row', () => {
  // A database at 8 with rows in every table an act can touch.
  const db = atSix({ horizonDays: 9 });
  migrate(db, MIGRATIONS.slice(0, 8));
  db.prepare("INSERT INTO plans (id, created_at, reason, summary, duration_ms) VALUES ('p1', 5, 'test', '{}', 1)").run();
  db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq, locked, plan_id) VALUES ('b1', 't', 100, 200, 0, 1, 'p1')").run();
  db.prepare("INSERT INTO captures (id, text, status, next_attempt_at, created_at, kind) VALUES ('c1', 'buy milk', 'done', 0, 0, 'capture')").run();
  db.prepare("INSERT INTO capture_items (id, capture_id, position, kind, title, status, created_at) VALUES ('i1', 'c1', 0, 'task', 'Buy milk', 'open', 0)").run();
  db.prepare("INSERT INTO day_overrides (day, day_profile_id, created_at) VALUES ('2030-01-08', 'day_off', 1)").run();
  db.prepare("INSERT INTO day_windows (id, day, start_minute, end_minute, area, created_at) VALUES ('w1', '2030-01-08', 1080, 1200, 'work', 1)").run();
  db.prepare("INSERT INTO day_state (day, started_at, start_source, created_at) VALUES ('2030-01-08', 5, 'app', 5)").run();
  const before = snapshot(db);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 9)).applied, ['journal']);
  const after = snapshot(db);
  const added = ['journal', 'journal_changes', 'journal_open'];
  assert.deepEqual(Object.keys(after.rows).filter((t) => !added.includes(t)), Object.keys(before.rows));
  for (const table of Object.keys(before.rows)) assert.deepEqual(after.rows[table], before.rows[table], table);
  for (const table of added) assert.deepEqual(after.rows[table], [], table);
  // The triggers record nothing while no act is open.
  db.prepare("UPDATE tasks SET title = 'Changed'").run();
  db.prepare("DELETE FROM day_windows").run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal_changes').get().n, 0);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'journal_%'").get().n >= 17);
});

test('migration 9 failing leaves schema 8, the rows as they were and a backup that opens', () => {
  const dir = tmp();
  const file = path.join(dir, 'flow.db');
  const db = new Database(file);
  atSix(undefined, db);
  migrate(db, MIGRATIONS.slice(0, 8));
  const before = snapshot(db);
  const broken = { ...MIGRATIONS[8], up(d) { MIGRATIONS[8].up(d); throw new Error('disk full'); } };
  assert.throws(() => migrate(db, [...MIGRATIONS.slice(0, 8), broken], { backupDir: dir, now: () => 7 }), /Migration 9 journal failed: disk full/);
  assert.equal(schemaVersion(db), 8);
  assert.deepEqual(snapshot(db), before);
  const backup = new Database(path.join(dir, 'flow-pre-v9-7.db'), { readonly: true });
  assert.equal(schemaVersion(backup), 8);
  assert.deepEqual(snapshot(backup).rows, before.rows);
  backup.close();
  db.close();
});

// ---------- migration 10: focus sessions ----------

/** A database at 9 with rows in every table an act can touch, and a journal line with an image. */
function atNine() {
  const db = atSix({ horizonDays: 9 });
  migrate(db, MIGRATIONS.slice(0, 9));
  db.prepare("INSERT INTO plans (id, created_at, reason, summary, duration_ms) VALUES ('p1', 5, 'test', '{}', 1)").run();
  db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq, locked, plan_id) VALUES ('b1', 't', 100, 200, 0, 1, 'p1')").run();
  db.prepare("INSERT INTO captures (id, text, status, next_attempt_at, created_at, kind) VALUES ('c1', 'buy milk', 'done', 0, 0, 'capture')").run();
  db.prepare("INSERT INTO day_state (day, started_at, start_source, created_at) VALUES ('2030-01-08', 5, 'app', 5)").run();
  db.prepare("INSERT INTO journal (id, ts, actor, verb, summary, undoable) VALUES ('j1', 5, 'user', 'task.update', 'Changed', 1)").run();
  db.prepare("INSERT INTO journal_changes (entry_id, tbl, row_id, op, before, after) VALUES ('j1', 'tasks', 't', 'update', '{}', '{}')").run();
  return db;
}

test('migration 10 adds one empty table and changes no row', () => {
  const db = atNine();
  const before = snapshot(db);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 10)).applied, ['focus-sessions']);
  const after = snapshot(db);
  assert.deepEqual(Object.keys(after.rows).filter((t) => t !== 'focus_sessions'), Object.keys(before.rows));
  for (const table of Object.keys(before.rows)) assert.deepEqual(after.rows[table], before.rows[table], table);
  assert.deepEqual(after.rows.focus_sessions, []);
  assert.deepEqual(after.schema.filter((x) => !before.schema.some((y) => y.name === x.name)).map((x) => `${x.type} ${x.name}`).sort(),
    ['index focus_sessions_one_open', 'index focus_sessions_rest', 'index focus_sessions_task', 'index sqlite_autoindex_focus_sessions_1', 'table focus_sessions',
      'trigger journal_focus_sessions_delete', 'trigger journal_focus_sessions_insert']);
  assert.ok(columns(db, 'focus_sessions').includes('rest_until'));
  for (const gone of ['project_id', 'capture_id']) assert.ok(!columns(db, 'focus_sessions').includes(gone), gone);
});

test('a second open session is refused by the index, a second ended one is not', () => {
  const db = mem();
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t', 'Report', 1)").run();
  const add = db.prepare("INSERT INTO focus_sessions (id, task_id, state, open, started_at, planned_end, settled_at, created_at) VALUES (?, 't', ?, ?, 1, 2, 1, 1)");
  add.run('f1', 'running', 1);
  assert.throws(() => add.run('f2', 'paused', 1), /UNIQUE/);
  add.run('f3', 'ended', null);
  add.run('f4', 'ended', null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM focus_sessions').get().n, 3);
});

test('a session may be written before its task in one transaction, and goes with its task', () => {
  // Deferred: an undo that puts a task and its sessions back may insert them in either order.
  const db = mem();
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  db.transaction(() => {
    db.prepare("INSERT INTO focus_sessions (id, task_id, state, started_at, planned_end, settled_at, created_at) VALUES ('f1', 't', 'ended', 1, 2, 1, 1)").run();
    db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t', 'Report', 1)").run();
  })();
  assert.throws(() => db.transaction(() => db.prepare("INSERT INTO focus_sessions (id, task_id, state, started_at, planned_end, settled_at, created_at) VALUES ('f2', 'none', 'ended', 1, 2, 1, 1)").run())(), /FOREIGN KEY/);
  db.prepare("DELETE FROM tasks WHERE id = 't'").run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM focus_sessions').get().n, 0);
});

test('migration 10 failing leaves schema 9, the rows as they were and a backup that opens', () => {
  const dir = tmp();
  const file = path.join(dir, 'flow.db');
  const db = new Database(file);
  atSix(undefined, db);
  migrate(db, MIGRATIONS.slice(0, 9));
  db.prepare("INSERT INTO journal (id, ts, actor, verb, summary) VALUES ('j1', 5, 'user', 'task.update', 'Changed')").run();
  const before = snapshot(db);
  const broken = { ...MIGRATIONS[9], up(d) { MIGRATIONS[9].up(d); throw new Error('disk full'); } };
  assert.throws(() => migrate(db, [...MIGRATIONS.slice(0, 9), broken], { backupDir: dir, now: () => 7 }), /Migration 10 focus-sessions failed: disk full/);
  assert.equal(schemaVersion(db), 9);
  assert.deepEqual(snapshot(db), before);
  const backup = new Database(path.join(dir, 'flow-pre-v10-7.db'), { readonly: true });
  assert.equal(schemaVersion(backup), 9);
  assert.deepEqual(snapshot(backup).rows, before.rows);
  backup.close();
  db.close();
});

// ---------- migration 11: nudges ----------

/** A database at 10 with rows in every table, a session and three in-app messages (one read). */
function atTen(file = undefined) {
  const at = file ? atSix(undefined, file) : atNine();
  migrate(at, MIGRATIONS.slice(0, 10));
  at.prepare("INSERT INTO focus_sessions (id, task_id, state, open, started_at, planned_end, settled_at, created_at) VALUES ('f1', 't', 'ended', NULL, 1, 2, 1, 1)").run();
  const say = at.prepare('INSERT INTO notifications (id, message, kind, read, created_at) VALUES (?, ?, ?, ?, ?)');
  say.run('n2', 'Second', 'error', 0, 20);
  say.run('n1', 'First', 'success', 1, 10);
  say.run('n3', 'Third', 'info', 0, 30);
  return at;
}

test('migration 11 adds two tables, copies each in-app message once, and changes no other row', () => {
  const db = atTen();
  const before = snapshot(db);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 11)).applied, ['nudges']);
  const after = snapshot(db);
  assert.deepEqual(Object.keys(after.rows).filter((t) => !['nudges', 'nudge_deliveries'].includes(t)), Object.keys(before.rows));
  for (const table of Object.keys(before.rows)) assert.deepEqual(after.rows[table], before.rows[table], table);
  assert.deepEqual(after.schema.filter((x) => !before.schema.some((y) => y.name === x.name)).map((x) => `${x.type} ${x.name}`).sort(),
    ['index nudges_due', 'index nudges_sent', 'index nudges_subject', 'index sqlite_autoindex_nudge_deliveries_1', 'index sqlite_autoindex_nudges_1', 'index sqlite_autoindex_nudges_2',
      'table nudge_deliveries', 'table nudges']);
  const rows = db.prepare('SELECT id, key, kind, level, status, quiet, detail, reason, sent_at, read_at, title, body FROM nudges ORDER BY sent_at').all();
  assert.deepEqual(rows.map((r) => [r.id, r.key, r.kind, r.level, r.status, r.quiet, r.detail, JSON.parse(r.reason).tone, r.sent_at, r.read_at]), [
    ['n1', 'message:n1', 'message', 0, 'sent', 1, 'First', 'success', 10, 10],
    ['n2', 'message:n2', 'message', 0, 'sent', 1, 'Second', 'error', 20, null],
    ['n3', 'message:n3', 'message', 0, 'sent', 1, 'Third', 'info', 30, null],
  ]);
  assert.ok(rows.every((r) => r.title === 'Flow' && r.body === 'A message is in Flow.'), 'no message text in the safe fields');
  assert.deepEqual(db.prepare('SELECT nudge_id, channel, status FROM nudge_deliveries ORDER BY nudge_id').all(),
    ['n1', 'n2', 'n3'].map((id) => ({ nudge_id: id, channel: 'in_app', status: 'sent' })));
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 11)).applied, [], 'once');
});

test('a nudge key is made once, and its deliveries go with it', () => {
  const db = mem();
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  const add = db.prepare("INSERT INTO nudges (id, key, kind, level, due_at, expires_at, title, body, detail, reason, status, created_at, updated_at) VALUES (?, ?, 'leave', 2, 1, 2, 't', 'b', 'd', '[]', 'pending', 1, 1)");
  add.run('a', 'leave:e1:5');
  assert.throws(() => add.run('b', 'leave:e1:5'), /UNIQUE/);
  db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status) VALUES ('a', 'in_app', 'sent')").run();
  db.prepare("DELETE FROM nudges WHERE id = 'a'").run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nudge_deliveries').get().n, 0);
});

test('migration 11 failing leaves schema 10, the rows as they were and a backup that opens', () => {
  const dir = tmp();
  const file = path.join(dir, 'flow.db');
  const db = atTen(new Database(file));
  const before = snapshot(db);
  const broken = { ...MIGRATIONS[10], up(d) { MIGRATIONS[10].up(d); throw new Error('disk full'); } };
  assert.throws(() => migrate(db, [...MIGRATIONS.slice(0, 10), broken], { backupDir: dir, now: () => 7 }), /Migration 11 nudges failed: disk full/);
  assert.equal(schemaVersion(db), 10);
  assert.deepEqual(snapshot(db), before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, 3, 'the old list is still there to read');
  const backup = new Database(path.join(dir, 'flow-pre-v11-7.db'), { readonly: true });
  assert.equal(schemaVersion(backup), 10);
  assert.deepEqual(snapshot(backup).rows, before.rows);
  backup.close();
  db.close();
});

// ---------- migration 12: what the owner is not going to (Phase 7b, E1) ----------

/** A database at 11 with rows in every table, a calendar and two of its events, a nudge waiting. */
function atEleven(file = undefined) {
  const at = atTen(file);
  migrate(at, MIGRATIONS.slice(0, 11));
  at.prepare("INSERT INTO calendar_sources (id, name, type, url, username, created_at) VALUES ('cal', 'Work', 'caldav', 'https://dav.example.com/', 'me@example.com', 1)").run();
  const event = at.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at, source_id, external_uid) VALUES (?, ?, ?, ?, 1, 'cal', ?)");
  event.run('i1', 'Declined review', 100, 200, 'u1:100');
  event.run('i2', 'Free entry', 300, 400, 'u2:300');
  at.prepare("INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, created_at, updated_at) VALUES ('n9', 'leave:i1:100', 'leave', 'event', 'i1', '100', 2, 90, 100, 't', 'b', 'd', '[]', 'pending', 1, 1)").run();
  return at;
}

test('migration 12 adds three columns, changes no row, and the journal\'s triggers hold the new columns', () => {
  const db = atEleven();
  const before = snapshot(db);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 12)).applied, ['event-attendance']);
  const after = snapshot(db);
  assert.deepEqual(Object.keys(after.rows), Object.keys(before.rows), 'no table made or dropped');
  for (const table of Object.keys(before.rows)) {
    const old = before.rows[table].map((r) => Object.keys(r));
    // Every row keeps every column it had, with its value; only events and calendar_sources gain columns.
    assert.deepEqual(after.rows[table].map((r, i) => Object.fromEntries(old[i].map((k) => [k, r[k]]))), before.rows[table], table);
  }
  assert.deepEqual(after.rows.events.map((r) => [r.id, r.transparent, r.own_partstat]), before.rows.events.map((r) => [r.id, 0, null]), 'every event as attended until the next sync');
  assert.deepEqual(after.rows.calendar_sources.map((r) => r.own_address), [null], 'no address until the next sync');
  const columns = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  assert.deepEqual(columns('events').slice(-2), ['transparent', 'own_partstat']);
  assert.deepEqual(columns('calendar_sources').slice(-1), ['own_address']);
  const triggers = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'events'").all().map((t) => t.sql);
  assert.ok(triggers.length > 0 && triggers.every((sql) => sql.includes("'transparent'") && sql.includes("'own_partstat'")), 'the journal\'s images of events hold the new columns');
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 12)).applied, [], 'once');
});

test('migration 12 failing leaves schema 11, the rows as they were and a backup that opens', () => {
  const dir = tmp();
  const file = path.join(dir, 'flow.db');
  const db = atEleven(new Database(file));
  const before = snapshot(db);
  const broken = { ...MIGRATIONS[11], up(d) { MIGRATIONS[11].up(d); throw new Error('disk full'); } };
  assert.throws(() => migrate(db, [...MIGRATIONS.slice(0, 11), broken], { backupDir: dir, now: () => 7 }), /Migration 12 event-attendance failed: disk full/);
  assert.equal(schemaVersion(db), 11);
  assert.deepEqual(snapshot(db), before);
  const backup = new Database(path.join(dir, 'flow-pre-v12-7.db'), { readonly: true });
  assert.equal(schemaVersion(backup), 11);
  assert.deepEqual(snapshot(backup).rows, before.rows);
  backup.close();
  db.close();
});

// ---------- migration 13: whose calendar it is, as the owner says (Phase 7b, review M9) ----------

test('migration 13 adds one column on calendar_sources and changes no row', () => {
  const db = atEleven();
  migrate(db, MIGRATIONS.slice(0, 12));
  db.prepare("UPDATE calendar_sources SET own_address = 'me@example.com'").run();
  const before = snapshot(db);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 13)).applied, ['own-address-given']);
  const after = snapshot(db);
  for (const table of Object.keys(before.rows)) {
    const old = before.rows[table].map((r) => Object.keys(r));
    assert.deepEqual(after.rows[table].map((r, i) => Object.fromEntries(old[i].map((k) => [k, r[k]]))), before.rows[table], table);
  }
  assert.deepEqual(after.rows.calendar_sources.map((r) => [r.own_address, r.own_address_given]), [['me@example.com', null]], 'found from the source, as before');
  assert.equal(schemaVersion(db), 13);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 13)).applied, [], 'once');
  db.close();
});

// ---------- migration 14: projects as a portfolio (8a Task 1) ----------

test('migration 14 adds five columns and one table, makes every project active, and changes no other row', () => {
  const db = atEleven();
  migrate(db, MIGRATIONS.slice(0, 13));
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('p1', 'Home', '#123456', 1), ('p2', 'Garden', '#654321', 2)").run();
  db.prepare("UPDATE tasks SET project_id = 'p2' WHERE id = (SELECT id FROM tasks ORDER BY rowid LIMIT 1)").run();
  const before = snapshot(db);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 14)).applied, ['projects-checkpoints']);
  const after = snapshot(db);
  assert.deepEqual(Object.keys(after.rows).filter((t) => t !== 'checkpoints'), Object.keys(before.rows), 'one table made, none dropped');
  for (const table of Object.keys(before.rows)) {
    const old = before.rows[table].map((r) => Object.keys(r));
    // Every row keeps every column it had, with its value: a checksum of every table but the new columns.
    assert.deepEqual(after.rows[table].map((r, i) => Object.fromEntries(old[i].map((k) => [k, r[k]]))), before.rows[table], table);
    assert.equal(after.rows[table].length, before.rows[table].length, table);
  }
  assert.ok(before.rows.projects.length >= 2);
  assert.deepEqual(after.rows.projects.map((p) => [p.status, p.status_at, p.note, p.done_when, p.capture_id]), before.rows.projects.map(() => ['active', null, '', '', null]));
  assert.deepEqual(columns(db, 'projects').slice(-5), ['status', 'status_at', 'note', 'done_when', 'capture_id']);
  assert.deepEqual(columns(db, 'checkpoints'), ['id', 'project_id', 'task_id', 'session_id', 'capture_id', 'text', 'next', 'source', 'created_at', 'updated_at']);
  assert.deepEqual(after.rows.checkpoints, []);
  const made = after.schema.filter((x) => !before.schema.some((y) => y.name === x.name)).map((x) => `${x.type} ${x.name}`).sort();
  assert.deepEqual(made, ['index checkpoints_project', 'index checkpoints_task', 'index sqlite_autoindex_checkpoints_1', 'table checkpoints',
    'trigger journal_checkpoints_delete', 'trigger journal_checkpoints_insert', 'trigger journal_checkpoints_update']);
  const triggers = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'projects'").all().map((t) => t.sql);
  assert.ok(triggers.length === 3 && triggers.every((sql) => ['status', 'status_at', 'note', 'done_when', 'capture_id'].every((c) => sql.includes(`'${c}'`))), 'the images of projects hold the new columns');
  assert.equal(schemaVersion(db), 14);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 14)).applied, [], 'once');
  db.close();
});

test('migration 14: a checkpoint goes with its project, and keeps its project when its task goes', () => {
  const db = mem();
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('p', 'Flow', '#123456', 1)").run();
  db.prepare("INSERT INTO tasks (id, title, project_id, created_at) VALUES ('t', 'Proxy', 'p', 1)").run();
  db.prepare("INSERT INTO checkpoints (id, project_id, task_id, text, created_at, updated_at) VALUES ('c', 'p', 't', 'Next: the proxy', 1, 1)").run();
  assert.equal(db.prepare("SELECT source FROM checkpoints WHERE id = 'c'").get().source, 'typed');
  db.prepare("DELETE FROM tasks WHERE id = 't'").run();
  assert.deepEqual(db.prepare("SELECT project_id, task_id FROM checkpoints WHERE id = 'c'").get(), { project_id: 'p', task_id: null });
  db.prepare("DELETE FROM projects WHERE id = 'p'").run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM checkpoints').get().n, 0);
  db.close();
});

// ---------- migration 15: notes found by their session (8a review) ----------

test('migration 15 adds one index on checkpoints (session_id) and changes no row', () => {
  const db = atEleven();
  migrate(db, MIGRATIONS.slice(0, 14));
  db.prepare("INSERT INTO checkpoints (id, project_id, task_id, session_id, text, created_at, updated_at) VALUES ('c', NULL, NULL, 's1', 'Words.', 1, 1)").run();
  const before = snapshot(db);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 15)).applied, ['checkpoints-session']);
  const after = snapshot(db);
  assert.deepEqual(after.rows, before.rows);
  assert.deepEqual(after.schema.filter((x) => !before.schema.some((y) => y.name === x.name)).map((x) => `${x.type} ${x.name}`), ['index checkpoints_session']);
  assert.match(db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM checkpoints WHERE session_id = 's1'").all().map((r) => r.detail).join(' '), /checkpoints_session/);
  assert.equal(schemaVersion(db), 15);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 15)).applied, [], 'once');
  db.close();
});

// ---------- migration 16: waiting (Phase 8b Task 15) ----------

test('016 adds four columns and two indexes and changes no row', () => {
  const db = atEleven();
  migrate(db, MIGRATIONS.slice(0, 15));
  db.prepare("INSERT INTO tasks (id, title, status, deadline_ts, created_at) VALUES ('w1', 'Report', 'todo', NULL, 3), ('w2', 'Draft', 'done', 99, 4)").run();
  const before = snapshot(db);
  assert.ok(before.rows.tasks.length >= 2);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 16)).applied, ['waiting']);
  const after = snapshot(db);
  assert.deepEqual(Object.keys(after.rows), Object.keys(before.rows), 'no table made or dropped');
  for (const table of Object.keys(before.rows)) {
    const old = before.rows[table].map((r) => Object.keys(r));
    // A checksum of every table: every row keeps every column it had, with its value.
    assert.deepEqual(after.rows[table].map((r, i) => Object.fromEntries(old[i].map((k) => [k, r[k]]))), before.rows[table], table);
    assert.equal(after.rows[table].length, before.rows[table].length, table);
  }
  assert.deepEqual(columns(db, 'tasks').slice(-4), ['waiting_on', 'waiting_since', 'follow_up_ts', 'after_task_id']);
  assert.deepEqual(after.rows.tasks.map((t) => [t.waiting_on, t.waiting_since, t.follow_up_ts, t.after_task_id]), before.rows.tasks.map(() => [null, null, null, null]));
  const made = after.schema.filter((x) => !before.schema.some((y) => y.name === x.name)).map((x) => `${x.type} ${x.name}`).sort();
  assert.deepEqual(made, ['index tasks_after', 'index tasks_waiting']);
  const triggers = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'tasks'").all().map((t) => t.sql);
  assert.ok(triggers.length === 3 && triggers.every((sql) => ['waiting_on', 'waiting_since', 'follow_up_ts', 'after_task_id'].every((c) => sql.includes(`'${c}'`))), 'the images of tasks hold the new columns');
  assert.match(db.prepare('EXPLAIN QUERY PLAN SELECT id FROM tasks WHERE waiting_since IS NOT NULL').all().map((r) => r.detail).join(' '), /tasks_waiting/);
  assert.match(db.prepare("EXPLAIN QUERY PLAN SELECT id FROM tasks WHERE after_task_id = 'x'").all().map((r) => r.detail).join(' '), /tasks_after/);
  assert.equal(schemaVersion(db), 16);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 16)).applied, [], 'once');
  db.close();
});

// ---------- migration 17: memories (Phase 9 Task 1) ----------

test('migration 17 adds one empty table and changes no other row', () => {
  const db = atEleven();
  migrate(db, MIGRATIONS.slice(0, 16));
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p17', 'Flow', 2)").run();
  db.prepare("INSERT INTO tasks (id, title, status, project_id, created_at) VALUES ('w1', 'Report', 'todo', 'p17', 3), ('w2', 'Draft', 'done', NULL, 4)").run();
  db.prepare("UPDATE tasks SET waiting_on = 'Sam', waiting_since = 5 WHERE id = 'w1'").run();
  const before = snapshot(db);
  assert.ok(before.rows.tasks.length >= 2 && before.rows.projects.length >= 1);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 17)).applied, ['memories']);
  const after = snapshot(db);
  const { memories, ...rest } = after.rows;
  assert.deepEqual(memories, [], 'one empty table');
  // A checksum of every other table: every row, every column, as it was.
  assert.deepEqual(rest, before.rows);
  const made = after.schema.filter((x) => !before.schema.some((y) => y.name === x.name)).map((x) => `${x.type} ${x.name}`).sort();
  assert.deepEqual(made, ['index memories_created', 'index memories_project', 'index sqlite_autoindex_memories_1', 'table memories',
    'trigger journal_memories_delete', 'trigger journal_memories_insert', 'trigger journal_memories_update']);
  assert.deepEqual(columns(db, 'memories'), ['id', 'kind', 'text', 'project_id', 'capture_id', 'source', 'created_at', 'updated_at']);
  assert.deepEqual(db.prepare("SELECT value FROM profile WHERE key LIKE 'memor%'").all(), [], 'no profile key');
  // The defaults, and the project a memory is filed under is let go when the project goes.
  db.prepare("INSERT INTO memories (id, text, project_id, created_at, updated_at) VALUES ('m', 'The stopcock is under the sink', (SELECT id FROM projects LIMIT 1), 1, 1)").run();
  assert.deepEqual(db.prepare("SELECT kind, source FROM memories WHERE id = 'm'").get(), { kind: 'note', source: 'typed' });
  db.pragma('foreign_keys = ON');
  db.prepare('DELETE FROM projects WHERE id = (SELECT project_id FROM memories WHERE id = ?)').run('m');
  assert.equal(db.prepare("SELECT project_id FROM memories WHERE id = 'm'").get().project_id, null);
  assert.match(db.prepare('EXPLAIN QUERY PLAN SELECT id FROM memories ORDER BY created_at').all().map((r) => r.detail).join(' '), /memories_created/);
  assert.equal(schemaVersion(db), 17);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 17)).applied, [], 'once');
  db.close();
});

// ---------- migration 18: upkeep and a tired day (Phase 10 Task 1) ----------

test('migration 18 adds two empty tables and changes no other row', () => {
  const db = atEleven();
  migrate(db, MIGRATIONS.slice(0, 17));
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p18', 'Flow', 2)").run();
  db.prepare("INSERT INTO tasks (id, title, status, project_id, created_at) VALUES ('u1', 'Report', 'todo', 'p18', 3), ('u2', 'Draft', 'done', NULL, 4)").run();
  db.prepare("INSERT INTO memories (id, text, created_at, updated_at) VALUES ('m18', 'The stopcock is under the sink', 5, 5)").run();
  const before = snapshot(db);
  assert.ok(before.rows.tasks.length >= 2 && before.rows.memories.length === 1);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 18)).applied, ['upkeep-energy']);
  const after = snapshot(db);
  const { upkeep_items: upkeep, day_energy: energy, ...rest } = after.rows;
  assert.deepEqual([upkeep, energy], [[], []], 'two empty tables');
  // A checksum of every other table: every row, every column, as it was.
  assert.deepEqual(rest, before.rows);
  const made = after.schema.filter((x) => !before.schema.some((y) => y.name === x.name)).map((x) => `${x.type} ${x.name}`).sort();
  assert.deepEqual(made, ['index sqlite_autoindex_day_energy_1', 'index sqlite_autoindex_upkeep_items_1', 'table day_energy', 'table upkeep_items',
    'trigger journal_day_energy_delete', 'trigger journal_day_energy_insert', 'trigger journal_day_energy_update',
    'trigger journal_upkeep_items_delete', 'trigger journal_upkeep_items_insert', 'trigger journal_upkeep_items_update']);
  assert.deepEqual(columns(db, 'upkeep_items'), ['id', 'name', 'every_days', 'max_days', 'minutes', 'note', 'paused', 'last_done_at', 'created_at', 'updated_at']);
  assert.deepEqual(columns(db, 'day_energy'), ['day', 'level', 'said_at']);
  assert.deepEqual(db.prepare("SELECT value FROM profile WHERE key LIKE 'upkeep%'").all(), [], 'no profile row: upkeep.minutes is a key with a default');
  // The defaults.
  db.prepare("INSERT INTO upkeep_items (id, name, every_days, max_days, minutes, created_at, updated_at) VALUES ('k', 'Kitchen', 3, 6, 10, 1, 1)").run();
  assert.deepEqual(db.prepare("SELECT note, paused, last_done_at FROM upkeep_items WHERE id = 'k'").get(), { note: '', paused: 0, last_done_at: null });
  assert.equal(schemaVersion(db), 18);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 18)).applied, [], 'once');
  db.close();
});

// ---------- migration 19: what is learned (Phase 11 Task 1) ----------

test('migration 19 adds one empty table and two null columns and changes no other row', () => {
  const db = atEleven();
  migrate(db, MIGRATIONS.slice(0, 18));
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p19', 'Shed', 2)").run();
  db.prepare("INSERT INTO tasks (id, title, status, project_id, duration_minutes, created_at) VALUES ('l1', 'Paint', 'done', 'p19', 60, 3), ('l2', 'Sand', 'todo', NULL, 30, 4)").run();
  db.prepare("INSERT INTO focus_sessions (id, task_id, state, open, ended_how, started_at, planned_end, until, ended_at, settled_at, counted_minutes, created_at) VALUES ('s19', 'l1', 'ended', NULL, 'done', 10, 20, 20, 20, 10, 90, 10)").run();
  const before = snapshot(db);
  assert.ok(before.rows.focus_sessions.length >= 1 && before.rows.tasks.length >= 2);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 19)).applied, ['learning']);
  const after = snapshot(db);
  const { learned, focus_sessions: sessions, ...rest } = after.rows;
  const { focus_sessions: sessionsBefore, ...restBefore } = before.rows;
  assert.deepEqual(learned, [], 'one empty table');
  // A checksum of every other table: every row, every column, as it was.
  assert.deepEqual(rest, restBefore);
  // Every session as it was, with the two new columns null: no session from before can be an observation.
  assert.deepEqual(sessions, sessionsBefore.map((s) => ({ ...s, estimate_minutes: null, done_before_minutes: null })));
  const made = after.schema.filter((x) => !before.schema.some((y) => y.name === x.name)).map((x) => `${x.type} ${x.name}`).sort();
  assert.deepEqual(made, ['index sqlite_autoindex_learned_1', 'table learned']);
  assert.deepEqual(columns(db, 'learned'), ['scope', 'key', 'percent', 'observed', 'median_x100', 'previous', 'changed_at', 'since', 'updated_at']);
  assert.deepEqual(columns(db, 'focus_sessions').slice(-2), ['estimate_minutes', 'done_before_minutes']);
  assert.deepEqual(db.prepare("SELECT value FROM profile WHERE key LIKE 'learning%'").all(), [], 'no profile row: learning.enabled is a key with a default');
  // The defaults; (scope, key) is the key.
  db.prepare("INSERT INTO learned (scope, key, percent, observed, median_x100, updated_at) VALUES ('project', 'p19', 50, 6, 160, 1)").run();
  assert.deepEqual(db.prepare("SELECT previous, changed_at, since FROM learned WHERE key = 'p19'").get(), { previous: null, changed_at: null, since: 0 });
  assert.throws(() => db.prepare("INSERT INTO learned (scope, key, percent, observed, median_x100, updated_at) VALUES ('project', 'p19', 0, 0, 0, 2)").run(), /UNIQUE/);
  // The journal's triggers on focus_sessions hold the two new columns.
  const insert = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'journal_focus_sessions_insert'").get().sql;
  assert.ok(insert.includes("'estimate_minutes', ") && insert.includes("'done_before_minutes', "));
  assert.equal(schemaVersion(db), 19);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 19)).applied, [], 'once');
  db.close();
});

test('migration 20 adds one empty table and two columns; an event that had travel is marked as stated; no other column of any row changes', () => {
  const db = atEleven();
  migrate(db, MIGRATIONS.slice(0, 19));
  db.prepare(`INSERT INTO events (id, title, start_ts, end_ts, created_at, travel_before_minutes, travel_after_minutes) VALUES
    ('e20a', 'Dentist', 10, 20, 1, 40, 30), ('e20b', 'Call', 30, 40, 1, 0, 0), ('e20c', 'Gym', 50, 60, 1, 0, 15)`).run();
  const before = snapshot(db);
  assert.ok(before.rows.events.length >= 3);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 20)).applied, ['places']);
  const after = snapshot(db);
  const { places, events, ...rest } = after.rows;
  const { events: eventsBefore, ...restBefore } = before.rows;
  assert.deepEqual(places, [], 'one empty table');
  // A checksum of every other table: every row, every column, as it was.
  assert.deepEqual(rest, restBefore);
  // Every event as it was, with no location, and stated exactly where it had travel.
  assert.deepEqual(events, eventsBefore.map((e) => ({ ...e, location: null, travel_set: e.travel_before_minutes > 0 || e.travel_after_minutes > 0 ? 1 : 0 })));
  assert.deepEqual(events.filter((e) => e.id.startsWith('e20')).map((e) => [e.id, e.travel_set]), [['e20a', 1], ['e20b', 0], ['e20c', 1]]);
  const made = after.schema.filter((x) => !before.schema.some((y) => y.name === x.name)).map((x) => `${x.type} ${x.name}`).sort();
  // The table and its journal triggers (journal-triggers.js JOURNALED.places), nothing else.
  assert.deepEqual(made, ['index sqlite_autoindex_places_1', 'table places', 'trigger journal_places_delete', 'trigger journal_places_insert', 'trigger journal_places_update']);
  assert.deepEqual(columns(db, 'places'), ['key', 'label', 'before_minutes', 'after_minutes', 'created_at', 'updated_at']);
  assert.deepEqual(columns(db, 'events').slice(-2), ['location', 'travel_set']);
  assert.deepEqual(db.prepare("SELECT value FROM profile WHERE key LIKE 'places%'").all(), [], 'no profile row: places.enabled is a key with a default');
  // A new event: no location, not stated.
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES ('e20d', 'New', 70, 80, 2)").run();
  assert.deepEqual(db.prepare("SELECT location, travel_set FROM events WHERE id = 'e20d'").get(), { location: null, travel_set: 0 });
  assert.throws(() => db.prepare("INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at) VALUES ('a', 'A', 1, 1, 1, 1), ('a', 'A', 2, 2, 2, 2)").run(), /UNIQUE/);
  // The journal's triggers on events hold the two new columns, and places has its three.
  const insert = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'journal_events_insert'").get().sql;
  assert.ok(insert.includes("'location', ") && insert.includes("'travel_set', "));
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'journal_places_%' ORDER BY name").all().map((t) => t.name),
    ['journal_places_delete', 'journal_places_insert', 'journal_places_update']);
  assert.equal(schemaVersion(db), 20);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 20)).applied, [], 'once');
  db.close();
});

// ---------- migration 21: a few signals (Phase 12b B1) ----------

test('migration 21 adds one empty table and changes no row', () => {
  const db = atEleven();
  migrate(db, MIGRATIONS.slice(0, 20));
  db.prepare("INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at) VALUES ('greenway dental', 'Greenway Dental', 40, 30, 1, 1)").run();
  db.prepare("UPDATE events SET location = 'Greenway Dental' WHERE id = 'i1'").run();
  const before = snapshot(db);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 21)).applied, ['signals']);
  const after = snapshot(db);
  const { signals, ...rest } = after.rows;
  assert.deepEqual(signals, [], 'one empty table');
  // A checksum of every other table: every row, every column, as it was.
  assert.deepEqual(rest, before.rows);
  const made = after.schema.filter((x) => !before.schema.some((y) => y.name === x.name)).map((x) => `${x.type} ${x.name}`).sort();
  // The table alone: it is not journaled (no trigger), and no other index.
  assert.deepEqual(made, ['index sqlite_autoindex_signals_1', 'table signals']);
  assert.deepEqual(after.schema.filter((x) => x.name !== 'signals' && x.name !== 'sqlite_autoindex_signals_1'), before.schema, 'nothing else in the schema changed');
  assert.deepEqual(columns(db, 'signals'), ['key', 'value', 'since', 'observed_at', 'received_at', 'expires_at', 'source', 'changed', 'doubted']);
  assert.deepEqual(db.prepare("SELECT value FROM profile WHERE key LIKE 'signals%'").all(), [], 'no profile row: signals.start_day is a key with a default');
  db.prepare("INSERT INTO signals (key, value, since, observed_at, received_at, expires_at, source) VALUES ('bed.occupied', 'off', 1, 1, 1, 2, 'token:t1')").run();
  assert.deepEqual(db.prepare('SELECT changed, doubted FROM signals').get(), { changed: 0, doubted: 0 }, 'a first reading, believed');
  assert.throws(() => db.prepare("INSERT INTO signals (key, value, since, observed_at, received_at, expires_at, source) VALUES ('bed.occupied', 'on', 2, 2, 2, 3, 'session')").run(), /UNIQUE/);
  assert.throws(() => db.prepare("INSERT INTO signals (key, since, observed_at, received_at, expires_at, source) VALUES ('phone.active', 2, 2, 2, 3, 'session')").run(), /NOT NULL/);
  assert.equal(schemaVersion(db), 21);
  assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 21)).applied, [], 'once');
  db.close();
});
