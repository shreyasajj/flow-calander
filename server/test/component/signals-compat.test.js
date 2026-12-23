// Component: the upgrade promise of migration 021 (a few signals, Phase 12b B1; SG13). A data directory
// at schema 20, as Phase 12a left it, with tasks with and without a date, a pin, events with a place and
// the way there remembered, an imported event, and its stored plan, is started on this version. signals
// is made and is empty, every block keeps its id and time, no column of any row is changed, a pre-v21
// backup is written, the first pass of the nudges says and withdraws nothing, and Today reads as it
// does for the same rows made at schema 21 directly, but for can.signals; the day and status answer
// as they would. With day shape off and on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, waitFor } from '../support/server.js';
import { UNREACHABLE } from '../support/fakes.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { computePlan } from '../../src/scheduler.js';
import { storePlan } from '../../src/plan-store.js';
import { writeProfile } from '../../src/profile.js';
import { ids } from '../support/plan-corpus.js';
import { pinnedClock } from '../support/clock.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
/** The instant every data directory here is built at, and the server's clock starts from: a Wednesday morning. */
const NOW = Date.UTC(2030, 0, 9, 8, 30);
const BEFORE = 20;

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

/**
 * A data directory at schema `at` (20, or 21 for the twin) with events at a remembered place around the
 * work, its plan made now, armed for nudges an hour ago.
 */
function schemaAt(dayShape, at) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-signals-compat-'));
  const db = new Database(path.join(dataDir, 'flow.db'));
  db.pragma('journal_mode = WAL');
  migrate(db, MIGRATIONS.slice(0, at));
  db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?)").run(JSON.stringify({ horizonDays: 5 }));
  db.prepare("INSERT INTO settings (key, value) VALUES ('seeded', '1')").run();
  writeProfile(db, { values: { day_shape: dayShape } }, { now: 0 });
  const now = NOW;
  const insert = db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, earliest_start_ts, created_at) VALUES (?, ?, ?, ?, 30, ?, ?, ${now + 3 * H}, 1)`);
  insert.run('w1', 'Report', 'work', 300, now + 2 * 24 * H, 'hard');
  insert.run('w2', 'Slides', 'work', 600, null, 'soft');
  insert.run('p3', 'Garden', 'personal', 180, null, 'soft');
  const event = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at, travel_before_minutes, travel_after_minutes, travel_set, location, source_id, external_uid) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)');
  event.run('e1', 'Dentist', now + 5 * H, now + 6 * H, 40, 30, 1, 'Greenway Dental, 4 Mill Lane', null, null);
  event.run('e2', 'Call with Sam', now + 26 * H, now + 27 * H, 0, 0, 0, null, null, null);
  db.prepare("INSERT INTO calendar_sources (id, name, type, url, created_at) VALUES ('c1', 'Work', 'ics', ?, 1)").run(`${UNREACHABLE}/feed.ics`);
  event.run('i1', 'Checkup', now + 7 * H, now + 8 * H, 40, 30, 0, 'Greenway Dental, 4 Mill Lane', 'c1', 'checkup-1:1');
  event.run('i2', 'Standup', now + 24 * H, now + 24 * H + 15 * MIN, 0, 0, 0, null, 'c1', 'standup-1:1');
  db.prepare("INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at) VALUES ('greenway dental, 4 mill lane', 'Greenway Dental, 4 Mill Lane', 40, 30, 1, 1)").run();
  db.prepare("INSERT INTO kv (key, value) VALUES ('nudges_armed_at', ?)").run(String(now - H));
  const deps = { getSettings: () => ({ horizonDays: 5 }), makeId: ids('old-') };
  // The plan of Phase 12a: at NOW, on an upgraded copy in memory of the same rows, stored in the database.
  const image = db.serialize();
  image[18] = 1; // the file is in WAL mode; the copy in memory reads it as a rollback journal file
  image[19] = 1;
  const old = new Database(image);
  migrate(old, MIGRATIONS);
  const plan = inUtc(() => computePlan(old, now, deps));
  old.close();
  storePlan(db, plan, { reason: 'task.created', now, durationMs: 1, makeId: ids('plan-') });
  db.prepare('UPDATE schedule_blocks SET locked = 1 WHERE id = (SELECT id FROM schedule_blocks ORDER BY start_ts LIMIT 1)').run();
  db.close();
  return { dataDir, now };
}

const TABLES = ['tasks', 'projects', 'events', 'schedule_blocks', 'focus_sessions', 'day_overrides', 'day_windows', 'day_state', 'captures', 'settings', 'profile', 'plans', 'journal', 'journal_changes', 'calendar_sources', 'learned', 'places'];
const readOnly = (dataDir, fn) => {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
// A source's sync bookkeeping is the server's own at start (it tries the feed, which is not reachable
// here, and says so): it is no column the upgrade may change, and it is left out.
const bookkeeping = (t, row) => {
  if (t !== 'calendar_sources') return row;
  const { last_error: _e, last_sync_ts: _s, ...rest } = row;
  return rest;
};
const dump = (dataDir) => readOnly(dataDir, (db) => ({
  rows: Object.fromEntries(TABLES.map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().map((row) => bookkeeping(t, row))])),
  version: db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v,
}));

/** Start this version on `dataDir`: the blocks it serves, and Today, after the first pass of the nudges. */
async function served(dataDir, now) {
  const server = await startServer(pinnedClock(now), { dataDir });
  try {
    const blocks = (await server.api('/schedule')).data.blocks.map((b) => ({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, locked: b.locked }));
    await waitFor(() => readOnly(dataDir, (d) => d.prepare("SELECT value FROM kv WHERE key = 'nudges_at'").get()), { what: 'a pass after the upgrade' });
    const today = (await server.api('/today')).data;
    const day = await server.api('/day');
    const status = await server.api('/status');
    return { blocks, today, day: day.data, answers: [day.status, status.status] };
  } finally {
    await server.stop();
  }
}
/** Today without what this version adds to it, and without the moments a server reads off its own run. */
const withoutSignals = (today) => {
  const { can, now, firm_until: firm, ...rest } = today;
  const { signals: _s, ...others } = can;
  return { ...rest, firm_ahead: firm - now, can: others };
};

for (const dayShape of [false, true]) {
  test(`a database from before plans the same blocks after 021, day shape ${dayShape ? 'on' : 'off'}, says and withdraws nothing, and reads as the same rows made at 021 (SG13)`, async () => {
    const { dataDir, now } = schemaAt(dayShape, BEFORE);
    const twin = schemaAt(dayShape, MIGRATIONS.length);
    try {
      const before = dump(dataDir);
      assert.equal(before.version, BEFORE);
      const upgraded = await served(dataDir, now);
      const made = await served(twin.dataDir, now);
      const after = dump(dataDir);
      assert.equal(after.version, MIGRATIONS.length);
      assert.deepEqual(after.rows, before.rows, 'no column a row had is changed, and no row or plan is added');
      assert.deepEqual(readOnly(dataDir, (d) => d.prepare('SELECT * FROM signals').all()), [], 'signals is made, empty');
      const stored = before.rows.schedule_blocks.map((b) => ({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, locked: b.locked })).sort((a, b) => a.start_ts - b.start_ts);
      assert.ok(stored.length > 0);
      assert.deepEqual(upgraded.blocks.sort((a, b) => a.start_ts - b.start_ts), stored);
      assert.deepEqual(withoutSignals(upgraded.today), withoutSignals(made.today), 'Today reads as the same rows made at 021');
      // What a page of 12a reads besides Today answers, and the day as it would.
      assert.deepEqual([upgraded.answers, made.answers], [[200, 200], [200, 200]]);
      assert.deepEqual(upgraded.day, made.day);
      const rows = readOnly(dataDir, (d) => d.prepare("SELECT id, status FROM nudges WHERE kind <> 'message'").all());
      assert.deepEqual(rows.filter((r) => r.status !== 'pending'), [], `nothing said or withdrawn by the upgrade: ${JSON.stringify(rows)}`);
      assert.equal(fs.readdirSync(path.join(dataDir, 'backups')).filter((f) => /^flow-pre-v21-\d+\.db$/.test(f)).length, 1, 'a backup was made');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(twin.dataDir, { recursive: true, force: true });
    }
  });
}
