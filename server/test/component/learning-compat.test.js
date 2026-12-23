// Component: the upgrade promise of migration 019 (what is learned, Phase 11 Task 1; LR13). A data
// directory at schema 18, as Phase 10 left it, with an active and a paused project, tasks with and
// without a project and a date, one waiting on a person, a pin, an event, a note, a memory, a thing kept
// up at home, and five tasks of one project finished over their estimates in sessions begun before the
// upgrade, with its stored plan, is started on this version. learned is made and is empty, every
// session from before has null in the two new columns, the planner's input holds the same task ids,
// every block keeps its id and time, no other row is changed, a pre-v19 backup is written, and the
// first pass of the nudges says and withdraws nothing. With day shape off and on.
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
import { storePlan, readPlan } from '../../src/plan-store.js';
import { obligationsOf } from '../../src/obligations.js';
import { LIST_CHECKS } from '../../src/today.js';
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
const BEFORE = 18;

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

/** A data directory at schema 18 with no task to start for three hours and its plan made now, armed for nudges an hour ago. */
function schemaEighteen(dayShape) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-learning-compat-'));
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
  db.prepare("UPDATE tasks SET waiting_on = 'Sam', waiting_since = ? WHERE id = 'p3'").run(now - 24 * H);
  db.prepare("INSERT INTO memories (id, kind, text, created_at, updated_at) VALUES ('m1', 'note', 'The stopcock is under the sink', ?, ?)").run(now - 4 * H, now - 4 * H);
  db.prepare("INSERT INTO upkeep_items (id, name, every_days, max_days, minutes, created_at, updated_at) VALUES ('k1', 'Kitchen', 3, 6, 10, ?, ?)").run(now - 48 * H, now - 48 * H);
  // Five tasks of 'Home', each finished at 1.6 times its estimate in one session begun before the upgrade.
  for (let i = 0; i < 5; i++) {
    const at = now - (5 - i) * 24 * H;
    db.prepare("INSERT INTO tasks (id, title, category, duration_minutes, done_minutes, status, completed_at, project_id, created_at) VALUES (?, ?, 'personal', 60, 96, 'done', ?, 'p1', 1)").run(`d${i}`, `Fix the fence ${i}`, at);
    db.prepare("INSERT INTO focus_sessions (id, task_id, state, open, ended_how, started_at, planned_end, until, ended_at, settled_at, active_ms, counted_minutes, created_at) VALUES (?, ?, 'ended', NULL, 'done', ?, ?, ?, ?, ?, ?, 96, ?)")
      .run(`s${i}`, `d${i}`, at - 96 * MIN, at, at, at, at, 96 * MIN, at - 96 * MIN);
  }
  db.prepare("INSERT INTO kv (key, value) VALUES ('nudges_armed_at', ?)").run(String(now - H));
  const deps = { getSettings: () => ({ horizonDays: 5 }), makeId: ids('old-') };
  // The plan of Phase 10: at NOW, on an upgraded copy in memory of the same rows, stored in the old database.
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

const TABLES = ['tasks', 'projects', 'events', 'schedule_blocks', 'focus_sessions', 'checkpoints', 'day_overrides', 'day_windows', 'day_state', 'capture_items', 'captures', 'settings', 'profile', 'plans', 'notifications', 'journal', 'journal_changes', 'nudges', 'memories', 'upkeep_items', 'day_energy'];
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

/** Each row of `rows` cut to the columns its row in `before` had: what a later migration added aside. */
const asBefore = (rows, before) => Object.fromEntries(Object.entries(before).map(([t, list]) => [t, rows[t].slice(0, list.length).map((r, i) => Object.fromEntries(Object.keys(list[i]).map((k) => [k, r[k]])))]));

for (const dayShape of [false, true]) {
  test(`a database from before plans the same blocks after 019, day shape ${dayShape ? 'on' : 'off'}, and its first pass says and withdraws nothing`, async () => {
    const { dataDir, now, taskIds } = schemaEighteen(dayShape);
    try {
      const before = dump(dataDir);
      assert.equal(before.version, BEFORE);
      const server = await startServer(pinnedClock(now), { dataDir });
      let blocks;
      let listed;
      try {
        blocks = (await server.api('/schedule')).data.blocks.map((b) => ({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, locked: b.locked }));
        listed = (await server.api('/obligations')).data;
        await waitFor(() => readOnly(dataDir, (d) => d.prepare("SELECT value FROM kv WHERE key = 'nudges_at'").get()), { what: 'a pass after the upgrade' });
        // The first working-out ran at the first tick: five tasks finished in sessions from before 019 teach nothing.
        assert.equal(readOnly(dataDir, (d) => d.prepare("SELECT value FROM kv WHERE key = 'learning_day'").get()?.value), '2026-12-16');
      } finally {
        await server.stop();
      }
      const after = dump(dataDir);
      assert.equal(after.version, MIGRATIONS.length);
      const { nudges: _n, ...kept } = before.rows;
      const { nudges: _m, ...still } = after.rows;
      // Phase 11: what 019 added to focus_sessions (estimate_minutes, done_before_minutes) is null on every row from before.
      assert.deepEqual(asBefore(still, kept), kept, 'no column a row had is changed, and no plan is added');
      assert.ok(still.focus_sessions.every((s) => s.estimate_minutes === null && s.done_before_minutes === null));
      const sizes = (rows) => Object.fromEntries(Object.entries(rows).map(([t, list]) => [t, list.length]));
      assert.deepEqual(sizes(still), sizes(kept), 'no row is added');
      assert.deepEqual(readOnly(dataDir, (d) => d.prepare('SELECT * FROM learned').all()), [], 'learned is made, empty');
      assert.ok(after.rows.tasks.length === 9);
      // The planner's input holds the same task ids, and the same block ids are at the same times.
      const deps = { getSettings: () => ({ horizonDays: 5 }), makeId: ids('new-') };
      const db = new Database(path.join(dataDir, 'flow.db'));
      try {
        assert.deepEqual(inUtc(() => planInput(db, now + 3 * H, deps).tasks.map((t) => t.id).sort()), taskIds);
        // The obligations are what they were but for margin_percent: the stated margin, and nothing learned.
        const was = inUtc(() => obligationsOf(planInput(db, listed.now, deps), readPlan(db), { marginPercent: 25, ...LIST_CHECKS }));
        assert.ok(was.length > 0);
        assert.deepEqual(listed.obligations, was.map((o) => ({ ...o, margin_percent: 25 })));
      } finally {
        db.close();
      }
      const stored = before.rows.schedule_blocks.map((b) => ({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, locked: b.locked })).sort((a, b) => a.start_ts - b.start_ts);
      assert.deepEqual(blocks.sort((a, b) => a.start_ts - b.start_ts), stored);
      assert.ok(Math.min(...stored.map((b) => b.start_ts)) >= now + 3 * H - MIN, 'the stored plan starts three hours ahead');
      const rows = readOnly(dataDir, (d) => d.prepare("SELECT id, status FROM nudges WHERE kind <> 'message'").all());
      assert.deepEqual(rows.filter((r) => r.status !== 'pending'), [], `nothing said or withdrawn by the upgrade: ${JSON.stringify(rows)}`);
      assert.equal(fs.readdirSync(path.join(dataDir, 'backups')).filter((f) => /^flow-pre-v19-\d+\.db$/.test(f)).length, 1, 'a backup was made');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
