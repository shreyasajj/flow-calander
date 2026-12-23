// Component: a database from before day profiles, started on this version. Its hours become the
// usual week (migration 007) and nothing it planned moves; an older Settings page still reads and
// writes the hours it knows. The data directory is built at schema 6, as Flow left it before this
// phase, with settings, tasks and a stored plan made by the planner from those settings.
//
// Zones: the server under test runs with TZ=UTC (test/support/server.js) and the stored settings
// name no zone, so it plans in UTC, as the server before this phase did with the same TZ. The plan
// stored before the upgrade is therefore made in UTC too, whatever zone this test runs in, and the
// hours checked below are read on the UTC clock. This file passes under any TZ.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer } from '../support/server.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { planSchedule } from '../../src/plan.js';
import { storePlan } from '../../src/plan-store.js';
import { ids } from '../support/plan-corpus.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const MIN = 60 * 1000;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const day = (enabled, start, end) => ({ enabled, start, end });
/**
 * Hours an older version accepted: work running past midnight (26:00), a personal day that ends
 * before it starts (no time, then and now), a day not stored at all (the default).
 */
const STORED = {
  horizonDays: 5,
  workHours: Object.fromEntries(WEEKDAYS.map((d) => [d, day(true, '08:00', '26:00')])),
  personalHours: { ...Object.fromEntries(WEEKDAYS.filter((d) => d !== 'sat').map((d) => [d, day(true, '18:00', '22:00')])), wed: day(true, '20:00', '02:00') },
  ollama: { url: 'http://127.0.0.1:9', model: 'llama3.1' },
};
/** The hours as the server before this phase read them: stored over the defaults, per day. */
const OLD_PERSONAL_SAT = day(true, '09:00', '19:00');
/** The zone the server under test plans in (it starts with TZ=UTC and no zone is stored). */
const SERVER_ZONE = 'UTC';

/** fn() with this process on the server's clock, as the planner before this phase read it. */
function inServerZone(fn) {
  const own = process.env.TZ;
  process.env.TZ = SERVER_ZONE;
  try {
    return fn();
  } finally {
    if (own === undefined) delete process.env.TZ;
    else process.env.TZ = own;
  }
}

/** A data directory at schema 6 with STORED, three tasks and the plan stored from them. → { dataDir, blocks } */
function legacyDir() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-compat-'));
  const db = new Database(path.join(dataDir, 'flow.db'));
  db.pragma('journal_mode = WAL');
  migrate(db, MIGRATIONS.slice(0, 6));
  db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?)").run(JSON.stringify(STORED));
  db.prepare("INSERT INTO settings (key, value) VALUES ('seeded', '1')").run();
  const now = clock();
  const insert = db.prepare("INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, created_at) VALUES (?, ?, ?, ?, 30, 1)");
  insert.run('w1', 'Report', 'work', 300);
  insert.run('w2', 'Slides', 'work', 600);
  insert.run('p1', 'Garden', 'personal', 180);
  const settings = { ...STORED, personalHours: { ...STORED.personalHours, sat: OLD_PERSONAL_SAT } };
  const plan = inServerZone(() => planSchedule({
    tasks: db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')").all(), events: [], settings, now, makeId: ids('old-'),
  }));
  storePlan(db, plan, { reason: 'task.created', now, durationMs: 1, makeId: ids('plan-') });
  const blocks = db.prepare('SELECT id, task_id, start_ts, end_ts FROM schedule_blocks ORDER BY start_ts').all();
  db.close();
  return { dataDir, blocks };
}
const read = (dataDir, sql) => {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
};
const windows = (dataDir) => read(dataDir, 'SELECT * FROM availability_windows ORDER BY id');

async function withLegacy(fn) {
  const { dataDir, blocks } = legacyDir();
  const server = await startServer({ ...pinnedClock(clock) }, { dataDir });
  try {
    await fn(server, dataDir, blocks);
  } finally {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test('a database from before this phase plans the same blocks after the upgrade', async () => {
  await withLegacy(async (server, dataDir, stored) => {
    assert.ok(stored.length >= 3, `${stored.length} blocks stored`);
    const { data: schedule } = await server.api('/schedule');
    const shown = schedule.blocks.map((b) => ({ id: b.id, task_id: b.task_id, start_ts: b.start_ts, end_ts: b.end_ts })).sort((a, b) => a.start_ts - b.start_ts);
    assert.deepEqual(shown, stored);
    // Start-up planned again and found nothing to change: the one plan stored before.
    assert.equal(read(dataDir, 'SELECT COUNT(*) AS n FROM plans')[0].n, 1);
    assert.equal(fs.readdirSync(path.join(dataDir, 'backups')).filter((f) => /^flow-pre-v7-\d+\.db$/.test(f)).length, 1, 'a backup was made');
    // The hours read as before: a day past midnight says so, a missing day is the default.
    const { data: settings } = await server.api('/settings');
    assert.deepEqual(settings.workHours.mon, { enabled: true, start: '08:00', end: '02:00', overnight: true });
    assert.deepEqual(settings.personalHours.tue, day(true, '18:00', '22:00'));
    assert.deepEqual(settings.personalHours.sat, OLD_PERSONAL_SAT);
    // The settings row is as it was.
    assert.deepEqual(JSON.parse(read(dataDir, "SELECT value FROM settings WHERE key = 'app'")[0].value), STORED);
  });
});

test('an upgraded database still has day shape off and the offer pending', async () => {
  await withLegacy(async (server) => {
    const { data: profile } = await server.api('/profile');
    assert.deepEqual([profile.values.day_shape.value, profile.values.day_shape.source], [false, 'migrated']);
    assert.deepEqual((await server.api('/day')).data.shape, { on: false, offer: true });
    assert.equal((await server.api('/status')).data.profile.day_shape, false);
    // Not now: the value becomes stated and the offer ends, with nothing planned differently.
    const { data: before } = await server.api('/schedule');
    const declined = await server.api('/profile', { method: 'PUT', body: { values: { day_shape: false } } });
    assert.equal(declined.status, 200);
    assert.deepEqual((await server.api('/day')).data.shape, { on: false, offer: false });
    assert.deepEqual(declined.data.schedule.blocks.map((b) => [b.id, b.start_ts, b.end_ts]), before.blocks.map((b) => [b.id, b.start_ts, b.end_ts]));
  });
});

test('a day that ended before it started reads as off', async () => {
  await withLegacy(async (server, dataDir) => {
    const { data: settings } = await server.api('/settings');
    assert.deepEqual(settings.personalHours.wed, day(false, '20:00', '02:00'), 'shown as off, with the times it had');
    assert.deepEqual(read(dataDir, "SELECT * FROM availability_windows WHERE area = 'personal' AND weekday = 3"), []);
  });
});

test('an older Settings page saving the model name rewrites no window and moves no block', async () => {
  await withLegacy(async (server, dataDir) => {
    const before = windows(dataDir);
    const { data: plan } = await server.api('/schedule');
    const { data: shown } = await server.api('/settings');
    // The whole body an older Settings page sends, with only the model changed.
    const { workHours, personalHours, horizonDays, ollama, whisper, timeZone, autoTimeZone } = shown;
    const res = await server.api('/settings', { method: 'PUT', body: { workHours, personalHours, horizonDays, ollama: { ...ollama, model: 'qwen2.5' }, whisper, timeZone, autoTimeZone } });
    assert.equal(res.status, 200);
    assert.equal(res.data.settings.ollama.model, 'qwen2.5');
    assert.deepEqual(windows(dataDir), before);
    // Nothing released: the plan is the one stored, block for block.
    assert.deepEqual(res.data.schedule.blocks.map((b) => [b.id, b.start_ts, b.end_ts]), plan.blocks.map((b) => [b.id, b.start_ts, b.end_ts]));
  });
});

test('an older Settings page changing Monday changes Monday', async () => {
  await withLegacy(async (server, dataDir) => {
    const before = windows(dataDir);
    const res = await server.api('/settings', { method: 'PUT', body: { workHours: { mon: day(true, '10:00', '12:00') } } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.data.settings.workHours.mon, day(true, '10:00', '12:00'));
    assert.deepEqual(res.data.settings.workHours.tue, { enabled: true, start: '08:00', end: '02:00', overnight: true });
    const after = windows(dataDir);
    const monday = (w) => w.area === 'work' && w.weekday === 1;
    assert.deepEqual(after.filter((w) => !monday(w)), before.filter((w) => !monday(w)), 'every other window as it was');
    assert.deepEqual(after.filter(monday).map((w) => [w.start_minute, w.end_minute]), [[600, 720]]);
    // The reply's plan, on the server's (UTC) clock: work on a Monday only from 10:00 to 12:00 (or
    // from the night before, until 02:00).
    for (const b of res.data.schedule.blocks.filter((x) => x.task_id.startsWith('w'))) {
      const start = new Date(b.start_ts);
      if (start.getUTCDay() !== 1 || start.getUTCHours() < 2) continue;
      assert.ok(start.getUTCHours() >= 10 && b.end_ts - Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()) <= 12 * 60 * MIN, `Monday block ${start.toISOString()}`);
    }
  });
});

test('hours saved with overnight plan across midnight', async () => {
  await withLegacy(async (server) => {
    const nights = Object.fromEntries(WEEKDAYS.map((d) => [d, { enabled: true, start: '21:00', end: '01:00', overnight: true }]));
    const off = Object.fromEntries(WEEKDAYS.map((d) => [d, day(false, '09:00', '17:00')]));
    // Four hours of personal work in nights of four hours (UTC, the server's clock): whenever this
    // runs, one block crosses midnight.
    assert.equal((await server.api('/tasks/p1', { method: 'PATCH', body: { duration_minutes: 240 } })).status, 200);
    const res = await server.api('/settings', { method: 'PUT', body: { workHours: off, personalHours: nights } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.data.settings.personalHours.fri, { enabled: true, start: '21:00', end: '01:00', overnight: true });
    const own = res.data.schedule.blocks.filter((b) => b.task_id === 'p1');
    assert.ok(own.length >= 1);
    for (const b of own) {
      const night = new Date(b.start_ts - (new Date(b.start_ts).getUTCHours() < 2 ? 24 * 60 * MIN : 0));
      const from = Date.UTC(night.getUTCFullYear(), night.getUTCMonth(), night.getUTCDate(), 21);
      assert.ok(b.start_ts >= from && b.end_ts <= from + 4 * 60 * MIN, `block ${new Date(b.start_ts).toISOString()} is inside 21:00–01:00`);
    }
    assert.ok(own.some((b) => new Date(b.end_ts).getUTCHours() <= 1 && new Date(b.start_ts).getUTCHours() >= 21), 'a block across midnight');
  });
});

// The app build released before this phase, against this server: the requests it sends, taken from
// app:src/reminders.js and web/src at the P3 commit (2b206a4), and the fields it reads.

test('an app from before this phase loads its eight lists and finds every field it reads', async () => {
  await withLegacy(async (server) => {
    const lists = {};
    for (const p of ['/tasks', '/projects', '/events', '/schedule', '/settings', '/buddies', '/notifications', '/captures']) {
      const res = await server.api(p);
      assert.equal(res.status, 200, p);
      lists[p] = res.data;
    }
    for (const t of lists['/tasks']) for (const k of ['id', 'title', 'status', 'version']) assert.ok(k in t, `task ${k}`);
    assert.ok(lists['/schedule'].blocks.length >= 3);
    for (const b of lists['/schedule'].blocks) for (const k of ['id', 'task_id', 'start_ts', 'end_ts', 'locked']) assert.ok(k in b, `block ${k}`);
    assert.ok(Array.isArray(lists['/schedule'].issues));
    for (const k of ['timeZone', 'autoTimeZone', 'horizonDays', 'workHours', 'personalHours']) assert.ok(k in lists['/settings'], `settings ${k}`);
    assert.ok(Array.isArray(lists['/captures'].captures));
    assert.equal(typeof (await server.api('/revision')).data.revision, 'number');
  });
});

test('its time-zone follower still works', async () => {
  await withLegacy(async (server, dataDir) => {
    const before = windows(dataDir);
    const res = await server.api('/settings', { method: 'PUT', body: { timeZone: 'Europe/Berlin' } });
    assert.equal(res.status, 200);
    assert.equal(res.data.settings.timeZone, 'Europe/Berlin');
    assert.deepEqual(windows(dataDir), before, 'a change of zone rewrites no window');
  });
});

test('its "Mark done" still works without a version', async () => {
  await withLegacy(async (server) => {
    const res = await server.api('/tasks/w1', { method: 'PATCH', body: { status: 'done' } });
    assert.equal(res.status, 200);
    const { data: tasks } = await server.api('/tasks');
    assert.equal(tasks.find((t) => t.id === 'w1').status, 'done');
    assert.ok((await server.api('/schedule')).data.blocks.every((b) => b.task_id !== 'w1'));
  });
});

test('with day shape on, its widget data contains task blocks only', async () => {
  await withLegacy(async (server) => {
    const on = await server.api('/profile', { method: 'PUT', body: { values: { day_shape: true } } });
    assert.equal(on.status, 200);
    const { data: schedule } = await server.api('/schedule');
    const { data: tasks } = await server.api('/tasks');
    const known = new Set(tasks.map((t) => t.id));
    assert.ok(schedule.blocks.length > 0);
    assert.ok(schedule.blocks.every((b) => known.has(b.task_id) && b.kind === 'task'), 'every block is a task the app can name');
    const breaks = schedule.shape.filter((r) => r.kind === 'recovery');
    assert.ok(breaks.length > 0, 'the breaks are in the shape');
    for (const r of breaks) assert.ok(!schedule.blocks.some((b) => b.start_ts < r.end_ts && b.end_ts > r.start_ts), 'a break is never under a block');
  });
});
