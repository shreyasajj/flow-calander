// Component: the upgrade promise of migrations 009 (the journal) and 010 (focus sessions). A data
// directory at schema 8, as Flow left it before 6a, or at schema 9, as 6a left it, with tasks, a pin, an event, a day type, extra hours, a started
// day and a stored plan, is started on this version. Every block keeps its id and time, no row of
// any table it had is changed, the journal is empty, and the revision is where start-up puts it on
// the same data already upgraded (the control). With day shape off and on. GET /api/autonomy on
// it says what the code did before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer } from '../support/server.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { computePlan } from '../../src/scheduler.js';
import { storePlan } from '../../src/plan-store.js';
import { writeProfile } from '../../src/profile.js';
import { ids } from '../support/plan-corpus.js';
import { act } from '../../src/journal.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const MIN = 60 * 1000;
const day = (ts) => new Date(ts).toISOString().slice(0, 10);

/** A data directory at schema `version` (8 or 9) with rows in every table an act can touch, and its stored plan. */
function schemaAt(version, dayShape) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-journal-compat-'));
  const db = new Database(path.join(dataDir, 'flow.db'));
  db.pragma('journal_mode = WAL');
  migrate(db, MIGRATIONS.slice(0, version));
  db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?)").run(JSON.stringify({ horizonDays: 5 }));
  db.prepare("INSERT INTO settings (key, value) VALUES ('seeded', '1')").run();
  writeProfile(db, { values: { day_shape: dayShape } }, { now: 0 });
  const now = clock();
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('p1', 'Home', '#123456', 1)").run();
  const insert = db.prepare('INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, project_id, created_at) VALUES (?, ?, ?, ?, 30, ?, ?, ?, 1)');
  insert.run('w1', 'Report', 'work', 300, now + 2 * 24 * 60 * MIN, 'hard', 'p1');
  insert.run('w2', 'Slides', 'work', 600, null, 'soft', null);
  insert.run('p2', 'Garden', 'personal', 180, null, 'soft', 'p1');
  db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES (?, ?, ?, ?, 1)').run('e1', 'Dentist', now + 26 * 60 * MIN, now + 27 * 60 * MIN);
  db.prepare("INSERT INTO day_overrides (day, day_profile_id, created_at) VALUES (?, 'day_off', 1)").run(day(now + 3 * 24 * 60 * MIN));
  db.prepare("INSERT INTO day_windows (id, day, start_minute, end_minute, area, created_at) VALUES ('x1', ?, 1200, 1320, 'work', 1)").run(day(now + 24 * 60 * MIN));
  db.prepare("INSERT INTO day_state (day, started_at, start_source, created_at) VALUES (?, ?, 'app', ?)").run(day(now - 24 * 60 * MIN), now - 24 * 60 * MIN, now);
  const deps = { getSettings: () => ({ horizonDays: 5 }), makeId: ids('old-') };
  const own = process.env.TZ;
  process.env.TZ = 'UTC'; // the server plans in UTC (test/support/server.js)
  // Today's planner reads what later migrations add (focus sessions, attendance): it plans on an
  // upgraded copy in memory, which holds the same rows, and the plan is stored in the old database.
  const image = db.serialize();
  image[18] = 1; // the file is in WAL mode; the copy in memory reads it as a rollback journal file
  image[19] = 1;
  const upgraded = new Database(image);
  migrate(upgraded, MIGRATIONS);
  try {
    storePlan(db, computePlan(upgraded, now, deps), { reason: 'task.created', now, durationMs: 1, makeId: ids('plan-') });
  } finally {
    if (own === undefined) delete process.env.TZ;
    else process.env.TZ = own;
    upgraded.close();
  }
  db.prepare('UPDATE schedule_blocks SET locked = 1 WHERE id = (SELECT id FROM schedule_blocks ORDER BY start_ts LIMIT 1)').run();
  if (version >= 9) {
    db.prepare("INSERT INTO journal (id, ts, actor, verb, summary, undoable) VALUES ('j1', ?, 'user', 'task.update', 'Changed ‘Report’', 1)").run(now - MIN);
    db.prepare("INSERT INTO journal_changes (entry_id, tbl, row_id, op, before, after) VALUES ('j1', 'tasks', 'w1', 'update', '{}', '{}')").run();
  }
  db.close();
  return dataDir;
}
const TABLES = ['tasks', 'projects', 'events', 'schedule_blocks', 'day_overrides', 'day_windows', 'day_state', 'capture_items', 'captures', 'settings', 'profile', 'plans', 'notifications'];
const dump = (dataDir) => {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    return {
      rows: Object.fromEntries(TABLES.map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()])),
      journal: ['journal', 'journal_changes', 'journal_open'].map((t) => (db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(t) ? db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n : null)),
      version: db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v,
      sessions: db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'focus_sessions'").get() ? db.prepare('SELECT COUNT(*) AS n FROM focus_sessions').get().n : null,
    };
  } finally {
    db.close();
  }
};

for (const [version, dayShape] of [[8, false], [8, true], [9, false], [9, true]]) {
  test(`a database at schema ${version} upgrades through ${version === 8 ? '009 and 010' : '010'} with every row and block as it was (day shape ${dayShape ? 'on' : 'off'})`, async () => {
    const legacy = schemaAt(version, dayShape);
    const control = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-journal-control-'));
    fs.copyFileSync(path.join(legacy, 'flow.db'), path.join(control, 'flow.db'));
    const controlDb = new Database(path.join(control, 'flow.db'));
    migrate(controlDb, MIGRATIONS);
    controlDb.close();
    const before = dump(legacy);
    assert.equal(before.version, version);
    const seen = {};
    try {
      for (const [name, dir] of [['upgraded', legacy], ['control', control]]) {
        const server = await startServer({ ...pinnedClock(clock) }, { dataDir: dir });
        try {
          seen[name] = {
            blocks: (await server.api('/schedule')).data.blocks.map((b) => ({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, locked: b.locked })),
            revision: (await server.api('/revision')).data.revision,
            // What Flow does by itself is what the code did before: tasks from captures as the stored setting says (unset: on).
            autonomy: (await server.api('/autonomy')).data.classes.map((c) => [c.class, c.level]),
          };
        } finally {
          await server.stop();
        }
      }
      const after = dump(legacy);
      assert.equal(after.version, MIGRATIONS.length);
      assert.deepEqual(after.journal, version === 8 ? [0, 0, 0] : [1, 1, 0], 'the journal starts empty, or keeps what it held');
      assert.equal(after.sessions, 0, 'no session is made');
      // A column a later migration adds (012: transparent, own_partstat) is set aside: every column a row had is as it was.
      const had = Object.fromEntries(Object.entries(after.rows).map(([t, list]) => [t, list.map((r, i) => (before.rows[t][i] ? Object.fromEntries(Object.keys(before.rows[t][i]).map((k) => [k, r[k]])) : r))]));
      assert.deepEqual(had, before.rows, 'no row of any table it had is changed, and no plan is added');
      const stored = before.rows.schedule_blocks.map((b) => ({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, locked: b.locked })).sort((a, b) => a.start_ts - b.start_ts);
      assert.ok(stored.length >= 4, `${stored.length} blocks stored`);
      assert.deepEqual(seen.upgraded.blocks.sort((a, b) => a.start_ts - b.start_ts), stored);
      assert.ok(Number.isInteger(seen.upgraded.revision), 'a revision is read');
      assert.deepEqual(seen.upgraded.autonomy.slice(0, 3), [['plan.replan', 'auto'], ['capture.create_task', 'auto'], ['buddy.create_task', 'notify']]);
      assert.deepEqual(seen.upgraded, seen.control, 'the same blocks and revision as start-up gives the same data already upgraded');
      const backup = new RegExp(`^flow-pre-v${version + 1}-\\d+\\.db$`);
      assert.equal(fs.readdirSync(path.join(legacy, 'backups')).filter((f) => backup.test(f)).length, 1, 'a backup was made');
    } finally {
      fs.rmSync(legacy, { recursive: true, force: true });
      fs.rmSync(control, { recursive: true, force: true });
    }
  });
}

test('an event deleted before 012 is given back by its undo after it, attended', async () => {
  const dataDir = schemaAt(11, false);
  try {
    const db = new Database(path.join(dataDir, 'flow.db'));
    const dentist = db.prepare("SELECT * FROM events WHERE id = 'e1'").get();
    const done = act(db, { actor: 'user', verb: 'event.delete', summary: '‘Dentist’ deleted', entity: { type: 'event', id: 'e1' } },
      () => db.prepare("DELETE FROM events WHERE id = 'e1'").run(), { makeId: () => 'jdel', now: () => clock() });
    db.close();
    assert.equal(done.journal.undoable, true);
    const server = await startServer({ ...pinnedClock(clock) }, { dataDir });
    try {
      const undone = await server.api('/journal/jdel/undo', { method: 'POST' });
      assert.equal(undone.status, 200, JSON.stringify(undone.data));
      const back = (await server.api('/events')).data.find((e) => e.id === 'e1');
      // The image was taken at schema 11: the columns it had come back as they were, the new ones at their defaults.
      assert.deepEqual(Object.fromEntries(Object.keys(dentist).filter((k) => !['version', 'updated_at'].includes(k)).map((k) => [k, back[k]])),
        Object.fromEntries(Object.keys(dentist).filter((k) => !['version', 'updated_at'].includes(k)).map((k) => [k, dentist[k]])));
      assert.equal(back.transparent, 0);
      assert.equal(back.own_partstat, null);
    } finally {
      await server.stop();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a project deleted before 014 is given back by its undo after it, active', async () => {
  const dataDir = schemaAt(13, false);
  try {
    const db = new Database(path.join(dataDir, 'flow.db'));
    const home = db.prepare("SELECT * FROM projects WHERE id = 'p1'").get();
    const done = act(db, { actor: 'user', verb: 'project.delete', summary: 'Project ‘Home’ deleted', entity: { type: 'project', id: 'p1' } }, () => {
      db.prepare("UPDATE tasks SET project_id = NULL WHERE project_id = 'p1'").run();
      db.prepare("DELETE FROM projects WHERE id = 'p1'").run();
    }, { makeId: () => 'jdel', now: () => clock() });
    db.close();
    assert.equal(done.journal.undoable, true);
    const server = await startServer({ ...pinnedClock(clock) }, { dataDir });
    try {
      const undone = await server.api('/journal/jdel/undo', { method: 'POST' });
      assert.equal(undone.status, 200, JSON.stringify(undone.data));
      const back = (await server.api('/projects')).data.find((p) => p.id === 'p1');
      // The image was taken at schema 13: the columns it had come back as they were, the new ones at their defaults.
      for (const k of Object.keys(home)) assert.equal(back[k], home[k], k);
      assert.deepEqual([back.status, back.status_at, back.note, back.done_when, back.capture_id], ['active', null, '', '', null]);
      const tasks = (await server.api('/tasks')).data.filter((t) => t.project_id === 'p1').map((t) => t.id).sort();
      assert.deepEqual(tasks, ['p2', 'w1'], 'its tasks are its own again');
    } finally {
      await server.stop();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a task deleted before 016 is given back by its undo after it, not waiting', async () => {
  const dataDir = schemaAt(15, false);
  try {
    const db = new Database(path.join(dataDir, 'flow.db'));
    const report = db.prepare("SELECT * FROM tasks WHERE id = 'w2'").get();
    const done = act(db, { actor: 'user', verb: 'task.delete', summary: '‘Slides’ deleted', entity: { type: 'task', id: 'w2' } }, () => {
      db.prepare("DELETE FROM tasks WHERE id = 'w2'").run();
    }, { makeId: () => 'jtask', now: () => clock() });
    db.close();
    assert.equal(done.journal.undoable, true);
    const server = await startServer({ ...pinnedClock(clock) }, { dataDir });
    try {
      const undone = await server.api('/journal/jtask/undo', { method: 'POST' });
      assert.equal(undone.status, 200, JSON.stringify(undone.data));
      const back = (await server.api('/tasks')).data.find((t) => t.id === 'w2');
      // The image was taken at schema 15: the columns it had come back as they were, the four new ones NULL.
      for (const k of Object.keys(report)) if (!['version', 'updated_at'].includes(k)) assert.equal(back[k], report[k], k);
      assert.deepEqual([back.waiting_on, back.waiting_since, back.follow_up_ts, back.after_task_id], [null, null, null, null]);
      assert.equal(back.not_planned, undefined, 'planned');
      assert.ok(undone.data.schedule.blocks.some((b) => b.task_id === 'w2') || undone.data.schedule.issues.some((i) => i.task_id === 'w2'), 'in the plan again');
    } finally {
      await server.stop();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
