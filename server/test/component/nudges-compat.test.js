// Component: the upgrade promise of migration 011 (nudges). A data directory at schema 10, as 6b
// left it, with tasks, a pin, an event, a session, three in-app messages (one read) and a stored
// plan, is started on this version. Every block keeps its id and time, no row of any table it had is
// changed, a pre-v11 backup is written, the first pass of the nudges says nothing of what was already
// true, and the list of messages reads as it did. With day shape off and on. Then the same for
// migration 012 (what the owner is not going to, Phase 7b E1) from schema 11: the same blocks, no
// column a row had changed, every event as attended until the next sync, and nothing said or withdrawn
// by the upgrade itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, waitFor } from '../support/server.js';
import { pinnedClock } from '../support/clock.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { computePlan } from '../../src/scheduler.js';
import { storePlan } from '../../src/plan-store.js';
import { writeProfile } from '../../src/profile.js';
import { ids } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
/**
 * The instant every data directory here is built at, and the server's clock starts from
 * (support/clock.js): a Wednesday morning. Built at the real time, what the planner placed and what
 * the first pass said depended on the hour and the weekday the test ran at.
 */
const NOW = Date.UTC(2026, 11, 16, 10, 30);

/**
 * A data directory at schema 10 with rows in every table an act can touch, three messages and its stored
 * plan, made at NOW. With `planAhead`, no task may start sooner than that many ms from NOW (its earliest
 * start), so the plan begins no sooner and start-up's replan at NOW finds the same plan.
 */
function schemaTen(dayShape, { planAhead = 0 } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-nudges-compat-'));
  const db = new Database(path.join(dataDir, 'flow.db'));
  db.pragma('journal_mode = WAL');
  migrate(db, MIGRATIONS.slice(0, 10));
  db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?)").run(JSON.stringify({ horizonDays: 5 }));
  db.prepare("INSERT INTO settings (key, value) VALUES ('seeded', '1')").run();
  writeProfile(db, { values: { day_shape: dayShape } }, { now: 0 });
  const now = NOW;
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('p1', 'Home', '#123456', 1)").run();
  const insert = db.prepare('INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, project_id, earliest_start_ts, created_at) VALUES (?, ?, ?, ?, 30, ?, ?, ?, ?, 1)');
  const from = planAhead ? now + planAhead : null;
  insert.run('w1', 'Report', 'work', 300, now + 2 * 24 * H, 'hard', 'p1', from);
  insert.run('w2', 'Slides', 'work', 600, null, 'soft', null, from);
  insert.run('p2', 'Garden', 'personal', 180, null, 'soft', 'p1', from);
  db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES (?, ?, ?, ?, 1)').run('e1', 'Dentist', now + 26 * H, now + 27 * H);
  db.prepare("INSERT INTO focus_sessions (id, task_id, state, open, ended_how, started_at, planned_end, until, ended_at, settled_at, created_at) VALUES ('f1', 'w2', 'ended', NULL, 'stopped', ?, ?, ?, ?, ?, ?)")
    .run(now - 3 * H, now - 2 * H, now - 2 * H, now - 2 * H, now - 3 * H, now - 3 * H);
  const say = db.prepare('INSERT INTO notifications (id, message, kind, read, created_at) VALUES (?, ?, ?, ?, ?)');
  say.run('m1', 'Sam added “Tiles” to your schedule.', 'success', 1, now - 3 * H);
  say.run('m2', 'Couldn\'t reach Sam\'s Flow instance.', 'error', 0, now - 2 * H);
  say.run('m3', 'Some settings could not be read.', 'warning', 0, now - H);
  const deps = { getSettings: () => ({ horizonDays: 5 }), makeId: ids('old-') };
  const own = process.env.TZ;
  process.env.TZ = 'UTC'; // the server plans in UTC (test/support/server.js)
  // Today's planner reads what later migrations add (attendance): it plans on an upgraded copy in
  // memory, which holds the same rows, and the plan is stored in the old database.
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
  db.close();
  return dataDir;
}
const TABLES = ['tasks', 'projects', 'events', 'schedule_blocks', 'focus_sessions', 'day_overrides', 'day_windows', 'day_state', 'capture_items', 'captures', 'settings', 'profile', 'plans', 'notifications', 'journal'];
const dump = (dataDir) => {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    return {
      rows: Object.fromEntries(TABLES.map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()])),
      version: db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v,
    };
  } finally {
    db.close();
  }
};

/** Each row of `rows` cut to the columns its row in `before` had: what a later migration added aside. */
const asBefore = (rows, before) => Object.fromEntries(Object.entries(rows).map(([t, list]) => [t, list.map((r, i) => (before[t][i]
  ? Object.fromEntries(Object.keys(before[t][i]).map((k) => [k, r[k]])) : r))]));

const readOnly = (dataDir, read) => {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
};
const armed = (dataDir) => readOnly(dataDir, (db) => Boolean(db.prepare("SELECT value FROM kv WHERE key = 'nudges_armed_at'").get()));
const nudgeRows = (dataDir) => readOnly(dataDir, (db) => db.prepare('SELECT id, kind, status FROM nudges ORDER BY rowid').all());

for (const dayShape of [false, true]) {
  test(`a database from before plans the same blocks after 011 (day shape ${dayShape ? 'on' : 'off'})`, async () => {
    const dataDir = schemaTen(dayShape);
    try {
      const before = dump(dataDir);
      assert.equal(before.version, 10);
      const server = await startServer(pinnedClock(NOW), { dataDir });
      let blocks;
      let said;
      try {
        blocks = (await server.api('/schedule')).data.blocks.map((b) => ({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, locked: b.locked }));
        await waitFor(() => armed(dataDir), { what: 'the first pass of the nudges' });
        said = nudgeRows(dataDir);
      } finally {
        await server.stop();
      }
      const after = dump(dataDir);
      assert.equal(after.version, MIGRATIONS.length);
      assert.deepEqual(asBefore(after.rows, before.rows), before.rows, 'no row of any table it had is changed, and no plan is added');
      const stored = before.rows.schedule_blocks.map((b) => ({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, locked: b.locked })).sort((a, b) => a.start_ts - b.start_ts);
      assert.ok(stored.length >= 4, `${stored.length} blocks stored`);
      assert.deepEqual(blocks.sort((a, b) => a.start_ts - b.start_ts), stored);
      assert.deepEqual(said.filter((n) => n.kind !== 'message' && n.status === 'sent'), [], 'the first pass says nothing of what was already true');
      assert.deepEqual(said.filter((n) => n.kind === 'message').map((n) => n.id).sort(), ['m1', 'm2', 'm3']);
      assert.ok(said.filter((n) => n.kind !== 'message').every((n) => ['baseline', 'pending', 'held'].includes(n.status)), JSON.stringify(said.map((n) => [n.kind, n.status])));
      assert.equal(fs.readdirSync(path.join(dataDir, 'backups')).filter((f) => /^flow-pre-v11-\d+\.db$/.test(f)).length, 1, 'a backup was made');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}

test('the messages that were in the list are in it after, in the same order, read or not as they were', async () => {
  const dataDir = schemaTen(false);
  try {
    const old = dump(dataDir).rows.notifications;
    const server = await startServer(pinnedClock(NOW), { dataDir });
    try {
      const { status, data } = await server.api('/notifications');
      assert.equal(status, 200);
      const shown = (list) => list.map((n) => ({ id: n.id, message: n.message, kind: n.kind, read: Boolean(n.read), created_at: n.created_at }));
      assert.deepEqual(shown(data), shown([...old].sort((a, b) => b.created_at - a.created_at)));
    } finally {
      await server.stop();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

for (const dayShape of [false, true]) {
  test(`a database from before plans the same blocks after 012, and says and withdraws nothing by the upgrade (day shape ${dayShape ? 'on' : 'off'})`, async () => {
    // No task starts for three hours, so neither does the stored plan: nothing of it comes due while the
    // test runs, and the upgrade can be held to saying nothing at all.
    const dataDir = schemaTen(dayShape, { planAhead: 3 * H });
    try {
      // Schema 11, armed, with a leave waiting for the dentist and one said for an earlier meeting.
      const db = new Database(path.join(dataDir, 'flow.db'));
      migrate(db, MIGRATIONS.slice(0, 11));
      const now = NOW;
      db.prepare("INSERT INTO kv (key, value) VALUES ('nudges_armed_at', ?)").run(String(now - H));
      const e1 = db.prepare("SELECT start_ts FROM events WHERE id = 'e1'").get().start_ts;
      const nudge = db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, sent_at, created_at, updated_at)
        VALUES (?, ?, 'leave', 'event', 'e1', ?, 2, ?, ?, 'Starting soon', 'b', 'd', ?, ?, ?, 1, 1)`);
      nudge.run('wait', `leave:e1:${e1}`, String(e1), e1 - 5 * MIN, e1, JSON.stringify([{ term: 'starts', start_ts: e1, end_ts: e1 + H }]), 'pending', null);
      db.close();
      const before = dump(dataDir);
      assert.equal(before.version, 11);
      const server = await startServer(pinnedClock(NOW), { dataDir });
      let blocks;
      try {
        blocks = (await server.api('/schedule')).data.blocks.map((b) => ({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, locked: b.locked }));
        await waitFor(() => readOnly(dataDir, (d) => d.prepare("SELECT value FROM kv WHERE key = 'nudges_at'").get()), { what: 'a pass after the upgrade' });
      } finally {
        await server.stop();
      }
      const after = dump(dataDir);
      assert.equal(after.version, MIGRATIONS.length);
      assert.deepEqual(asBefore(after.rows, before.rows), before.rows, 'no column a row had is changed, and no plan is added');
      assert.deepEqual(after.rows.events.map((e) => [e.id, e.transparent, e.own_partstat]), [['e1', 0, null]], 'every event as attended until the next sync');
      const stored = before.rows.schedule_blocks.map((b) => ({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, locked: b.locked })).sort((a, b) => a.start_ts - b.start_ts);
      assert.deepEqual(blocks.sort((a, b) => a.start_ts - b.start_ts), stored);
      const rows = readOnly(dataDir, (d) => d.prepare("SELECT id, status, due_at FROM nudges WHERE kind <> 'message'").all());
      assert.deepEqual(rows.find((r) => r.id === 'wait'), { id: 'wait', status: 'pending', due_at: e1 - 5 * MIN }, 'what waited still waits');
      assert.ok(Math.min(...stored.map((b) => b.start_ts)) >= now + 3 * H - MIN, 'the stored plan starts three hours ahead');
      assert.deepEqual([...new Set(rows.map((r) => r.status))], ['pending'], `nothing said or withdrawn by the upgrade: ${JSON.stringify(rows)}`);
      assert.equal(fs.readdirSync(path.join(dataDir, 'backups')).filter((f) => /^flow-pre-v12-\d+\.db$/.test(f)).length, 1, 'a backup was made');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}

for (const dayShape of [false, true]) {
  test(`a database with a declined event keeps every block where it was at the first replan after this version (8a E2, day shape ${dayShape ? 'on' : 'off'})`, async () => {
    // Schema 13 (7b), its dentist declined at the last sync and its plan made around it, no task starting for three hours.
    const dataDir = schemaTen(dayShape, { planAhead: 3 * H });
    try {
      const db = new Database(path.join(dataDir, 'flow.db'));
      migrate(db, MIGRATIONS.slice(0, 13));
      db.prepare("UPDATE events SET own_partstat = 'DECLINED' WHERE id = 'e1'").run();
      db.close();
      const stored = readOnly(dataDir, (d) => d.prepare('SELECT id, start_ts, end_ts, locked FROM schedule_blocks ORDER BY start_ts').all());
      const server = await startServer(pinnedClock(NOW), { dataDir });
      try {
        const blocks = (await server.api('/schedule')).data.blocks.map((b) => ({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, locked: b.locked }));
        assert.deepEqual(blocks.sort((a, b) => a.start_ts - b.start_ts), stored, 'the start-up replan moves no block');
        assert.equal((await server.api('/status')).data.plan.events_not_held, 1);
      } finally {
        await server.stop();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
