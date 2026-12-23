// Component: the upgrade promise of migration 016 (waiting, Phase 8b Task 15; PJ16). A data directory
// at schema 15, as 8a left it, with an active and a paused project, tasks with and without a project
// and a date, a pin, an event, a session, a note and its stored plan, is started on this version. The
// four columns are NULL in every row, the planner's input holds the same task ids, every block keeps
// its id and time, no column a row had is changed, a pre-v16 backup is written, and the first pass of
// the nudges says and withdraws nothing. With day shape off and on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, waitFor } from '../support/server.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { computePlan, planInput } from '../../src/scheduler.js';
import { storePlan } from '../../src/plan-store.js';
import { writeProfile } from '../../src/profile.js';
import { ids } from '../support/plan-corpus.js';
import { pinnedClock } from '../support/clock.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
/**
 * The instant every data directory here is built at, and the server's clock starts from
 * (support/clock.js): a Wednesday morning. Built at the real time, what the planner placed and what
 * the first pass said depended on the hour and the weekday the test ran at.
 */
const NOW = Date.UTC(2026, 11, 16, 10, 30);
const BEFORE = 15;

/** Run `fn` with the server's planning zone (UTC). */
function inUtc(fn) {
  const own = process.env.TZ;
  process.env.TZ = 'UTC';
  try {
    return fn();
  } finally {
    if (own === undefined) delete process.env.TZ;
    else process.env.TZ = own;
  }
}

/** A data directory at schema 15 with no task to start for three hours and its plan made now, armed for nudges an hour ago. */
function schemaFifteen(dayShape) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-waiting-compat-'));
  const db = new Database(path.join(dataDir, 'flow.db'));
  db.pragma('journal_mode = WAL');
  migrate(db, MIGRATIONS.slice(0, BEFORE));
  db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?)").run(JSON.stringify({ horizonDays: 5 }));
  db.prepare("INSERT INTO settings (key, value) VALUES ('seeded', '1')").run();
  writeProfile(db, { values: { day_shape: dayShape } }, { now: 0 });
  const now = NOW;
  db.prepare("INSERT INTO projects (id, name, color, created_at, status, status_at) VALUES ('p1', 'Home', '#123456', 1, 'active', NULL), ('p2', 'Flow', '#654321', 2, 'paused', 5)").run();
  const insert = db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, project_id, earliest_start_ts, created_at) VALUES (?, ?, ?, ?, 30, ?, ?, ?, ${now + 3 * H}, 1)`);
  insert.run('w1', 'Report', 'work', 300, now + 2 * 24 * H, 'hard', 'p1');
  insert.run('w2', 'Slides', 'work', 600, null, 'soft', null);
  insert.run('w3', 'Proxy', 'work', 240, null, 'soft', 'p2');
  insert.run('p3', 'Garden', 'personal', 180, null, 'soft', 'p1');
  db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES (?, ?, ?, ?, 1)').run('e1', 'Dentist', now + 26 * H, now + 27 * H);
  db.prepare("INSERT INTO focus_sessions (id, task_id, state, open, ended_how, started_at, planned_end, until, ended_at, settled_at, created_at) VALUES ('f1', 'w3', 'ended', NULL, 'stopped', ?, ?, ?, ?, ?, ?)")
    .run(now - 3 * H, now - 2 * H, now - 2 * H, now - 2 * H, now - 3 * H, now - 3 * H);
  db.prepare("INSERT INTO checkpoints (id, project_id, task_id, session_id, text, next, created_at, updated_at) VALUES ('c1', 'p2', 'w3', 'f1', 'Next: the proxy', 'Next: the proxy', ?, ?)").run(now - 2 * H, now - 2 * H);
  db.prepare("INSERT INTO kv (key, value) VALUES ('nudges_armed_at', ?)").run(String(now - H));
  const deps = { getSettings: () => ({ horizonDays: 5 }), makeId: ids('old-') };
  // The plan of 8a: at NOW, on an upgraded copy in memory of the same rows, stored in the old database.
  const image = db.serialize();
  image[18] = 1; // the file is in WAL mode; the copy in memory reads it as a rollback journal file
  image[19] = 1;
  const upgraded = new Database(image);
  migrate(upgraded, MIGRATIONS);
  const plan = inUtc(() => computePlan(upgraded, now, deps));
  storePlan(db, plan, { reason: 'task.created', now, durationMs: 1, makeId: ids('plan-') });
  db.prepare('UPDATE schedule_blocks SET locked = 1 WHERE id = (SELECT id FROM schedule_blocks ORDER BY start_ts LIMIT 1)').run();
  const taskIds = inUtc(() => planInput(upgraded, now + 3 * H, deps).tasks.map((t) => t.id).sort());
  upgraded.close();
  db.close();
  return { dataDir, now, taskIds };
}

const TABLES = ['tasks', 'projects', 'events', 'schedule_blocks', 'focus_sessions', 'day_overrides', 'day_windows', 'day_state', 'capture_items', 'captures', 'settings', 'profile', 'plans', 'notifications', 'journal', 'nudges'];
const readOnly = (dataDir, fn) => {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
const dump = (dataDir) => readOnly(dataDir, (db) => ({
  rows: Object.fromEntries(TABLES.map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()])),
  version: db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v,
}));
/** Each row of `rows` cut to the columns its row in `before` had: what 016 added aside. */
const asBefore = (rows, before) => Object.fromEntries(Object.entries(before).map(([t, list]) => [t, rows[t].slice(0, list.length).map((r, i) => Object.fromEntries(Object.keys(list[i]).map((k) => [k, r[k]])))]));

for (const dayShape of [false, true]) {
  test(`a database from 8a plans the same blocks after 016, day shape ${dayShape ? 'on' : 'off'}, and its first pass says and withdraws nothing`, async () => {
    const { dataDir, now, taskIds } = schemaFifteen(dayShape);
    try {
      const before = dump(dataDir);
      assert.equal(before.version, BEFORE);
      const server = await startServer(pinnedClock(now), { dataDir });
      let blocks;
      try {
        blocks = (await server.api('/schedule')).data.blocks.map((b) => ({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, locked: b.locked }));
        await waitFor(() => readOnly(dataDir, (d) => d.prepare("SELECT value FROM kv WHERE key = 'nudges_at'").get()), { what: 'a pass after the upgrade' });
      } finally {
        await server.stop();
      }
      const after = dump(dataDir);
      assert.equal(after.version, MIGRATIONS.length);
      const { nudges: _n, ...kept } = before.rows;
      assert.deepEqual(asBefore(after.rows, kept), kept, 'no column a row had is changed, and no plan is added');
      assert.deepEqual(after.rows.tasks.map((t) => [t.waiting_on, t.waiting_since, t.follow_up_ts, t.after_task_id]), after.rows.tasks.map(() => [null, null, null, null]), 'nothing waits');
      assert.ok(after.rows.tasks.length === 4);
      // The planner's input holds the same task ids, and the same block ids are at the same times.
      const deps = { getSettings: () => ({ horizonDays: 5 }), makeId: ids('new-') };
      const db = new Database(path.join(dataDir, 'flow.db'));
      try {
        assert.deepEqual(inUtc(() => planInput(db, now + 3 * H, deps).tasks.map((t) => t.id).sort()), taskIds);
      } finally {
        db.close();
      }
      const stored = before.rows.schedule_blocks.map((b) => ({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, locked: b.locked })).sort((a, b) => a.start_ts - b.start_ts);
      assert.deepEqual(blocks.sort((a, b) => a.start_ts - b.start_ts), stored);
      assert.ok(Math.min(...stored.map((b) => b.start_ts)) >= now + 3 * H - MIN, 'the stored plan starts three hours ahead');
      const rows = readOnly(dataDir, (d) => d.prepare("SELECT id, status FROM nudges WHERE kind <> 'message'").all());
      assert.deepEqual(rows.filter((r) => r.status !== 'pending'), [], `nothing said or withdrawn by the upgrade: ${JSON.stringify(rows)}`);
      assert.equal(fs.readdirSync(path.join(dataDir, 'backups')).filter((f) => /^flow-pre-v16-\d+\.db$/.test(f)).length, 1, 'a backup was made');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
