process.env.TZ = 'UTC';
// Unit: the triggers that feed the journal (src/journal-triggers.js), on an in-memory database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { JOURNALED, BOOKKEEPING, columnsOf, journalTriggers, installJournalTriggers } from '../../src/journal-triggers.js';

const fresh = () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  return db;
};
/** Open an act by hand (journal.js does this): a line and the row that says it is open. */
const open = (db, id = 'j1') => {
  db.prepare("INSERT INTO journal (id, ts, actor, verb, summary) VALUES (?, 1, 'user', 'test', 'test')").run(id);
  db.prepare('INSERT INTO journal_open (one, entry_id) VALUES (1, ?)').run(id);
};
const close = (db) => db.prepare('DELETE FROM journal_open').run();
const changes = (db) => db.prepare('SELECT entry_id, tbl, row_id, op, before, after FROM journal_changes ORDER BY seq').all()
  .map((c) => ({ ...c, before: JSON.parse(c.before), after: JSON.parse(c.after) }));
/** The triggers as installed, against those the tables' columns give now. */
const installed = (db) => db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'journal\\_%' ESCAPE '\\' ORDER BY name").all();
const expected = (db) => journalTriggers(db).map(({ name, sql }) => ({ name, sql })).sort((a, b) => a.name.localeCompare(b.name));

test('every column of every journaled table is in its triggers', () => {
  const db = fresh();
  assert.deepEqual(installed(db), expected(db));
  for (const [table, spec] of Object.entries(JOURNALED)) {
    for (const op of spec.ops) {
      const { sql } = installed(db).find((t) => t.name === `journal_${table}_${op}`);
      for (const column of columnsOf(db, table)) assert.ok(sql.includes(`'${column}', `), `${table} ${op}: ${column}`);
    }
  }
  // A migration that adds a column without installing the triggers again is caught here.
  db.exec('ALTER TABLE tasks ADD COLUMN mood TEXT');
  assert.notDeepEqual(installed(db), expected(db));
  installJournalTriggers(db);
  assert.deepEqual(installed(db), expected(db));
  installJournalTriggers(db); // idempotent
  assert.deepEqual(installed(db), expected(db));
});

test('every column of projects and of checkpoints is in its triggers (8a Task 1)', () => {
  const db = fresh();
  assert.deepEqual(JOURNALED.checkpoints, { key: 'id', ops: ['insert', 'update', 'delete'] });
  for (const table of ['projects', 'checkpoints']) {
    const columns = columnsOf(db, table);
    assert.ok(table !== 'projects' || ['status', 'status_at', 'note', 'done_when', 'capture_id'].every((c) => columns.includes(c)), 'the five columns of 014');
    for (const op of ['insert', 'update', 'delete']) {
      const { sql } = installed(db).find((t) => t.name === `journal_${table}_${op}`);
      for (const column of columns) assert.ok(sql.includes(`'${column}', `), `${table} ${op}: ${column}`);
    }
  }
});

test('an insert, an update and a delete each leave one image, in order', () => {
  const db = fresh();
  open(db);
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t1', 'Report', 1)").run();
  db.prepare("UPDATE tasks SET title = 'Report v2', version = version + 1, updated_at = 5 WHERE id = 't1'").run();
  db.prepare("DELETE FROM tasks WHERE id = 't1'").run();
  close(db);
  const list = changes(db);
  assert.deepEqual(list.map((c) => [c.tbl, c.row_id, c.op]), [['tasks', 't1', 'insert'], ['tasks', 't1', 'update'], ['tasks', 't1', 'delete']]);
  assert.equal(list[0].before, null);
  assert.equal(list[0].after.title, 'Report');
  assert.deepEqual([list[1].before.title, list[1].after.title, list[1].after.version], ['Report', 'Report v2', 2]);
  assert.equal(list[2].before.title, 'Report v2');
  assert.equal(list[2].after, null);
  assert.deepEqual(Object.keys(list[0].after), columnsOf(db, 'tasks'));
});

test('a write that changes only bookkeeping, or nothing, leaves no image', () => {
  const db = fresh();
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t1', 'Report', 1)").run();
  open(db);
  db.prepare("UPDATE tasks SET version = version + 1, updated_at = 9 WHERE id = 't1'").run();
  db.prepare("UPDATE tasks SET title = 'Report' WHERE id = 't1'").run();
  close(db);
  assert.deepEqual(changes(db), []);
  assert.deepEqual(BOOKKEEPING, ['version', 'updated_at']);
});

test('with no act open nothing is recorded', () => {
  const db = fresh();
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t1', 'Report', 1)").run();
  db.prepare("UPDATE tasks SET title = 'x' WHERE id = 't1'").run();
  db.prepare("INSERT INTO day_state (day, started_at, start_source, created_at) VALUES ('2030-01-07', 1, 'app', 1)").run();
  db.prepare("DELETE FROM tasks").run();
  assert.deepEqual(changes(db), []);
});

test('a row removed by a cascade is recorded', () => {
  // Deleting a project unassigns its tasks (ON DELETE SET NULL): update images of the tasks.
  const db = fresh();
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('p1', 'Home', '#123456', 1)").run();
  db.prepare("INSERT INTO tasks (id, title, project_id, created_at) VALUES ('t1', 'Gate', 'p1', 1), ('t2', 'Roof', 'p1', 2)").run();
  open(db);
  db.prepare("DELETE FROM projects WHERE id = 'p1'").run();
  close(db);
  const list = changes(db);
  assert.deepEqual(list.map((c) => [c.tbl, c.row_id, c.op]).sort(), [['projects', 'p1', 'delete'], ['tasks', 't1', 'update'], ['tasks', 't2', 'update']]);
  assert.deepEqual(list.filter((c) => c.tbl === 'tasks').map((c) => [c.before.project_id, c.after.project_id]), [['p1', null], ['p1', null]]);
});

test('an imported event and an occurrence of a series leave no image; an event Flow owns does', () => {
  const db = fresh();
  open(db);
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at, source_id, external_uid) VALUES ('imp', 'From work', 1, 2, 1, 'cal1', 'u1')").run();
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at, series_id, occurrence_day) VALUES ('occ', 'Gym', 1, 2, 1, 's1', '2030-01-07')").run();
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES ('own', 'Dentist', 1, 2, 1)").run();
  db.prepare("UPDATE events SET title = 'Changed'").run();
  db.prepare('DELETE FROM events').run();
  close(db);
  assert.deepEqual(changes(db).map((c) => [c.row_id, c.op]), [['own', 'insert'], ['own', 'update'], ['own', 'delete']]);
});

test('a replan that moves blocks records nothing; pinning records one image', () => {
  const db = fresh();
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t', 'Report', 1)").run();
  db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq, locked) VALUES ('b1', 't', 100, 200, 0, 0), ('b2', 't', 300, 400, 1, 0)").run();
  open(db);
  db.prepare("UPDATE schedule_blocks SET start_ts = start_ts + 50, end_ts = end_ts + 50").run();
  db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq, locked) VALUES ('b3', 't', 500, 600, 2, 0)").run();
  db.prepare("DELETE FROM schedule_blocks WHERE id = 'b2'").run();
  db.prepare("UPDATE schedule_blocks SET locked = 1 WHERE id = 'b1'").run();
  db.prepare("UPDATE schedule_blocks SET locked = 1 WHERE id = 'b1'").run();
  close(db);
  const list = changes(db);
  assert.deepEqual(list.map((c) => [c.tbl, c.row_id, c.op, c.before.locked, c.after.locked]), [['schedule_blocks', 'b1', 'update', 0, 1]]);
});

test('capture items are recorded when they change, not when they are made', () => {
  const db = fresh();
  db.prepare("INSERT INTO captures (id, text, status, next_attempt_at, created_at, kind) VALUES ('c1', 'milk', 'done', 0, 0, 'capture')").run();
  open(db);
  db.prepare("INSERT INTO capture_items (id, capture_id, position, kind, title, status, created_at) VALUES ('i1', 'c1', 0, 'task', 'Milk', 'open', 0)").run();
  db.prepare("UPDATE capture_items SET status = 'applied', entity_type = 'task', entity_id = 't1' WHERE id = 'i1'").run();
  close(db);
  assert.deepEqual(changes(db).map((c) => [c.tbl, c.op, c.before.status, c.after.status]), [['capture_items', 'update', 'open', 'applied']]);
});

test('no journaled table has a secret column', () => {
  // The tables that hold secrets or credentials: their rows are never copied into the journal.
  const SECRETS = ['settings', 'calendar_sources', 'api_tokens', 'sessions', 'buddies', 'kv'];
  assert.deepEqual(Object.keys(JOURNALED).filter((t) => SECRETS.includes(t)), []);
  const db = fresh();
  for (const table of Object.keys(JOURNALED)) {
    assert.deepEqual(columnsOf(db, table).filter((c) => /secret|password|token_hash|api_key|credential/i.test(c)), [], table);
  }
});

test('the nudge tables are not journaled', () => {
  // What Flow said and how it was answered is its own record (Phase 7): an undo gives nothing of it back,
  // and an answer that changes the owner's data is an ordinary act with its own line.
  assert.deepEqual(Object.keys(JOURNALED).filter((t) => t.startsWith('nudge')), []);
  const db = fresh();
  assert.deepEqual(installed(db).filter((t) => /nudge/.test(t.name)), []);
  open(db);
  db.prepare("INSERT INTO nudges (id, key, kind, level, due_at, expires_at, title, body, detail, reason, status, created_at, updated_at) VALUES ('n', 'k', 'leave', 2, 1, 2, 't', 'b', 'd', '[]', 'sent', 1, 1)").run();
  db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status) VALUES ('n', 'in_app', 'sent')").run();
  close(db);
  assert.deepEqual(changes(db), []);
});

test('no journaled table is written with REPLACE', () => {
  // A replaced row would be a delete and an insert the delete trigger does not see as one change.
  const dir = new URL('../../src/', import.meta.url).pathname;
  const files = fs.readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => path.join(dir, f));
  const found = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(?:OR\s+REPLACE\s+INTO|REPLACE\s+INTO)\s+"?(\w+)/gi)) {
      if (Object.keys(JOURNALED).includes(m[1])) found.push(`${path.basename(file)}: ${m[0]}`);
    }
  }
  assert.deepEqual(found, []);
});

test('the four columns of 016 are in the triggers of tasks (Phase 8b Task 15)', () => {
  const db = fresh();
  for (const op of ['insert', 'update', 'delete']) {
    const { sql } = installed(db).find((t) => t.name === `journal_tasks_${op}`);
    for (const column of ['waiting_on', 'waiting_since', 'follow_up_ts', 'after_task_id']) assert.ok(sql.includes(`'${column}', `), `${op}: ${column}`);
  }
});

test('a journaled table a later migration makes: a fresh install and an upgrade from schema 8 both succeed, and its triggers exist', async () => {
  // As 6b did: a later migration makes a table, and JOURNALED names it. Migration 9 runs before the
  // table exists, so it must install what it can; the triggers are installed again after every migration.
  const { upgrade } = await import('../../src/migrations/index.js');
  const ten = {
    version: MIGRATIONS.length + 1,
    name: 'later-table',
    up(db) { db.exec('CREATE TABLE later_rows (id TEXT PRIMARY KEY, title TEXT NOT NULL)'); },
  };
  JOURNALED.later_rows = { key: 'id', ops: ['insert', 'update', 'delete'] };
  try {
    const empty = new Database(':memory:');
    upgrade(empty, [...MIGRATIONS, ten]);
    const eight = new Database(':memory:');
    migrate(eight, MIGRATIONS.slice(0, 8));
    eight.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t1', 'Report', 1)").run();
    upgrade(eight, [...MIGRATIONS, ten]);
    for (const db of [empty, eight]) {
      assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v, MIGRATIONS.length + 1);
      assert.deepEqual(installed(db), expected(db));
      assert.ok(installed(db).some((t) => t.name === 'journal_later_rows_insert'));
      open(db);
      db.prepare("INSERT INTO later_rows (id, title) VALUES ('r1', 'A')").run();
      close(db);
      assert.deepEqual(changes(db).map((c) => [c.tbl, c.row_id, c.op]), [['later_rows', 'r1', 'insert']]);
    }
    assert.equal(eight.prepare("SELECT title FROM tasks WHERE id = 't1'").get().title, 'Report');
  } finally {
    delete JOURNALED.later_rows;
  }
});

test('a session row: its start and its delete leave an image; an update of it records none', () => {
  // Every change of a session but its start and its delete is a fact (time worked), never taken back.
  const db = fresh();
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t1', 'Report', 1)").run();
  open(db);
  db.prepare("INSERT INTO focus_sessions (id, task_id, state, open, started_at, planned_end, settled_at, created_at) VALUES ('f1', 't1', 'running', 1, 1, 2, 1, 1)").run();
  db.prepare("UPDATE focus_sessions SET state = 'paused', paused_at = 5, active_ms = 4 WHERE id = 'f1'").run();
  db.prepare("UPDATE focus_sessions SET state = 'ended', open = NULL, ended_how = 'stopped' WHERE id = 'f1'").run();
  db.prepare("DELETE FROM tasks WHERE id = 't1'").run();
  close(db);
  assert.deepEqual(changes(db).map((c) => [c.tbl, c.row_id, c.op]), [['focus_sessions', 'f1', 'insert'], ['focus_sessions', 'f1', 'delete'], ['tasks', 't1', 'delete']]);
  assert.equal(changes(db)[1].before.state, 'ended');
});

test('every column of memories is in its triggers (Phase 9 Task 1)', () => {
  const db = fresh();
  assert.deepEqual(JOURNALED.memories, { key: 'id', ops: ['insert', 'update', 'delete'] });
  const columns = columnsOf(db, 'memories');
  assert.deepEqual(columns, ['id', 'kind', 'text', 'project_id', 'capture_id', 'source', 'created_at', 'updated_at']);
  for (const op of ['insert', 'update', 'delete']) {
    const { sql } = installed(db).find((t) => t.name === `journal_memories_${op}`);
    for (const column of columns) assert.ok(sql.includes(`'${column}', `), `memories ${op}: ${column}`);
  }
});

test('every column of upkeep_items and day_energy is in its triggers (Phase 10 Task 1)', () => {
  const db = fresh();
  assert.deepEqual(JOURNALED.upkeep_items, { key: 'id', ops: ['insert', 'update', 'delete'] });
  assert.deepEqual(JOURNALED.day_energy, { key: 'day', ops: ['insert', 'update', 'delete'] });
  for (const [table, want] of [['upkeep_items', ['id', 'name', 'every_days', 'max_days', 'minutes', 'note', 'paused', 'last_done_at', 'created_at', 'updated_at']], ['day_energy', ['day', 'level', 'said_at']]]) {
    const cols = columnsOf(db, table);
    assert.deepEqual(cols, want);
    for (const op of ['insert', 'update', 'delete']) {
      const { sql } = installed(db).find((t) => t.name === `journal_${table}_${op}`);
      for (const column of cols) assert.ok(sql.includes(`'${column}', `), `${table} ${op}: ${column}`);
    }
  }
});

test('a session started after 19 is journaled with its two new columns; learned has no trigger (Phase 11 Task 1)', () => {
  const db = fresh();
  assert.equal(JOURNALED.learned, undefined, 'learned is not journaled');
  assert.deepEqual(installed(db).filter((t) => t.name.includes('learned')), []);
  db.prepare("INSERT INTO tasks (id, title, duration_minutes, created_at) VALUES ('t1', 'Paint the shed', 60, 1)").run();
  open(db);
  db.prepare("INSERT INTO focus_sessions (id, task_id, state, open, started_at, planned_end, settled_at, estimate_minutes, done_before_minutes, created_at) VALUES ('f1', 't1', 'running', 1, 1, 2, 1, 60, 0, 1)").run();
  db.prepare("INSERT INTO learned (scope, key, percent, observed, median_x100, updated_at) VALUES ('all', '', 0, 0, 0, 1)").run();
  close(db);
  const [image] = changes(db);
  assert.deepEqual([image.tbl, image.op, image.after.estimate_minutes, image.after.done_before_minutes], ['focus_sessions', 'insert', 60, 0]);
  assert.equal(changes(db).length, 1, 'no image of learned');
});

test('an event Flow owns is imaged with its location; places is journaled (Phase 12a Task 1)', () => {
  const db = fresh();
  assert.deepEqual(JOURNALED.places, { key: 'key', ops: ['insert', 'update', 'delete'] });
  assert.deepEqual(columnsOf(db, 'places'), ['key', 'label', 'before_minutes', 'after_minutes', 'created_at', 'updated_at']);
  open(db);
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at, location) VALUES ('own', 'Dentist', 1, 2, 1, 'Greenway Dental, 4 Mill Lane')").run();
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at, source_id, external_uid, location) VALUES ('imp', 'From work', 1, 2, 1, 'cal1', 'u1', 'Harbour Offices, Room 2')").run();
  db.prepare("INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at) VALUES ('greenway dental, 4 mill lane', 'Greenway Dental, 4 Mill Lane', 40, 30, 1, 1)").run();
  db.prepare("UPDATE places SET before_minutes = 45, updated_at = 2").run();
  db.prepare("UPDATE places SET updated_at = 3").run();
  db.prepare('DELETE FROM places').run();
  close(db);
  const seen = changes(db);
  assert.deepEqual(seen.map((c) => [c.tbl, c.row_id, c.op]), [['events', 'own', 'insert'], ['places', 'greenway dental, 4 mill lane', 'insert'],
    ['places', 'greenway dental, 4 mill lane', 'update'], ['places', 'greenway dental, 4 mill lane', 'delete']]);
  assert.equal(seen[0].after.location, 'Greenway Dental, 4 Mill Lane');
  assert.equal(seen[0].after.travel_set, 0);
  assert.deepEqual([seen[2].before.before_minutes, seen[2].after.before_minutes], [40, 45]);
});

test('signals is not journaled (Phase 12b B1)', () => {
  // No image of a reading exists anywhere: an undo gives no reading back, and the journal holds none.
  assert.equal(JOURNALED.signals, undefined);
  const db = fresh();
  assert.deepEqual(installed(db).filter((t) => t.name.includes('signals')), []);
  open(db);
  db.prepare("INSERT INTO signals (key, value, since, observed_at, received_at, expires_at, source) VALUES ('presence.home', 'away', 1, 1, 1, 2, 'token:t1')").run();
  db.prepare("UPDATE signals SET value = 'home', changed = 1").run();
  db.prepare("UPDATE signals SET doubted = 1").run();
  db.prepare('DELETE FROM signals').run();
  close(db);
  assert.deepEqual(changes(db), []);
});
