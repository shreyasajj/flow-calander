// Component: the upgrade promise of migration 020 (where an event is, Phase 12a Task 1; PL14). A data
// directory at schema 19, as Phase 11 left it, with tasks with and without a date, a pin, events Flow
// owns with and without typed travel, an imported event with the travel its owner gave it, and its
// stored plan, is started on this version. places is made and is empty, every event keeps its travel
// and is marked as stated exactly where it had some, no location is stored, every block keeps its id
// and time, no other column of any row is changed, a pre-v20 backup is written, and the first pass of
// the nudges says and withdraws nothing. With day shape off and on.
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
import { computePlan, planInput } from '../../src/scheduler.js';
import { storePlan } from '../../src/plan-store.js';
import { writeProfile } from '../../src/profile.js';
import { ids } from '../support/plan-corpus.js';
import { pinnedClock } from '../support/clock.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
/** The instant every data directory here is built at, and the server's clock starts from: a Wednesday morning. */
const NOW = Date.UTC(2030, 0, 9, 8, 30);
const BEFORE = 19;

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

/** A data directory at schema 19 with events around the work, its plan made now, armed for nudges an hour ago. */
function schemaNineteen(dayShape) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-places-compat-'));
  const db = new Database(path.join(dataDir, 'flow.db'));
  db.pragma('journal_mode = WAL');
  migrate(db, MIGRATIONS.slice(0, BEFORE));
  db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?)").run(JSON.stringify({ horizonDays: 5 }));
  db.prepare("INSERT INTO settings (key, value) VALUES ('seeded', '1')").run();
  writeProfile(db, { values: { day_shape: dayShape } }, { now: 0 });
  const now = NOW;
  const insert = db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, earliest_start_ts, created_at) VALUES (?, ?, ?, ?, 30, ?, ?, ${now + 3 * H}, 1)`);
  insert.run('w1', 'Report', 'work', 300, now + 2 * 24 * H, 'hard');
  insert.run('w2', 'Slides', 'work', 600, null, 'soft');
  insert.run('p3', 'Garden', 'personal', 180, null, 'soft');
  const event = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at, travel_before_minutes, travel_after_minutes, source_id, external_uid) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)');
  event.run('e1', 'Dentist', now + 5 * H, now + 6 * H, 40, 30, null, null);
  event.run('e2', 'Call with Sam', now + 26 * H, now + 27 * H, 0, 0, null, null);
  event.run('e3', 'Physio', now + 29 * H, now + 30 * H, 0, 20, null, null);
  db.prepare("INSERT INTO calendar_sources (id, name, type, url, created_at) VALUES ('c1', 'Work', 'ics', ?, 1)").run(`${UNREACHABLE}/feed.ics`);
  event.run('i1', 'Review', now + 7 * H, now + 8 * H, 25, 0, 'c1', 'review-1:1');
  event.run('i2', 'Standup', now + 24 * H, now + 24 * H + 15 * MIN, 0, 0, 'c1', 'standup-1:1');
  db.prepare("INSERT INTO kv (key, value) VALUES ('nudges_armed_at', ?)").run(String(now - H));
  const deps = { getSettings: () => ({ horizonDays: 5 }), makeId: ids('old-') };
  // The plan of Phase 11: at NOW, on an upgraded copy in memory of the same rows, stored in the old database.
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

const TABLES = ['tasks', 'projects', 'events', 'schedule_blocks', 'focus_sessions', 'day_overrides', 'day_windows', 'day_state', 'captures', 'settings', 'profile', 'plans', 'journal', 'journal_changes', 'calendar_sources', 'learned'];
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

for (const dayShape of [false, true]) {
  test(`a database from before plans the same blocks after 020, day shape ${dayShape ? 'on' : 'off'}, its first pass says and withdraws nothing, and every event's travel is what it was (PL14)`, async () => {
    const { dataDir, now } = schemaNineteen(dayShape);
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
      // Every row of every table as it was, but for the two new columns of events.
      const { events: eventsAfter, ...still } = after.rows;
      const { events: eventsBefore, ...kept } = before.rows;
      assert.deepEqual(still, kept, 'no column a row had is changed, and no row or plan is added');
      assert.deepEqual(eventsAfter, eventsBefore.map((e) => ({ ...e, location: null, travel_set: e.travel_before_minutes > 0 || e.travel_after_minutes > 0 ? 1 : 0 })));
      assert.deepEqual(eventsAfter.map((e) => [e.id, e.travel_set]), [['e1', 1], ['e2', 0], ['e3', 1], ['i1', 1], ['i2', 0]]);
      assert.deepEqual(readOnly(dataDir, (d) => d.prepare('SELECT * FROM places').all()), [], 'places is made, empty');
      // The planner's busy travel is each event's own, from its columns as they were (the test's own rows).
      const own = eventsBefore.flatMap((e) => [
        ...(e.travel_before_minutes ? [{ start_ts: e.start_ts - e.travel_before_minutes * MIN, end_ts: e.start_ts, type: 'travel', event_id: e.id }] : []),
        ...(e.travel_after_minutes ? [{ start_ts: e.end_ts, end_ts: e.end_ts + e.travel_after_minutes * MIN, type: 'travel', event_id: e.id }] : []),
      ]);
      assert.equal(own.length, 4);
      const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
      try {
        const deps = { getSettings: () => ({ horizonDays: 5 }), makeId: ids('new-') };
        assert.deepEqual(inUtc(() => planInput(db, now, deps).busy.filter((b) => b.type === 'travel')), own);
      } finally {
        db.close();
      }
      const stored = before.rows.schedule_blocks.map((b) => ({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, locked: b.locked })).sort((a, b) => a.start_ts - b.start_ts);
      assert.ok(stored.length > 0);
      assert.deepEqual(blocks.sort((a, b) => a.start_ts - b.start_ts), stored);
      const rows = readOnly(dataDir, (d) => d.prepare("SELECT id, status FROM nudges WHERE kind <> 'message'").all());
      assert.deepEqual(rows.filter((r) => r.status !== 'pending'), [], `nothing said or withdrawn by the upgrade: ${JSON.stringify(rows)}`);
      assert.equal(fs.readdirSync(path.join(dataDir, 'backups')).filter((f) => /^flow-pre-v20-\d+\.db$/.test(f)).length, 1, 'a backup was made');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
