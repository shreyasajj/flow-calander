// Component: a database from Phase 4 (schema 7: day profiles, day shape), started on this version,
// and the requests the Phase 4 app and page send. Migration 008 only adds the table of extra hours,
// so nothing planned moves; every field a Phase 4 client reads is still there, and what this phase
// adds is only ever additional (extra_windows, obligation.margin_percent, new routes). The new read
// routes answer on the upgraded database and write nothing.
//
// Zones: the server under test runs with TZ=UTC and the stored settings name no zone, so the plan
// stored before the upgrade is made on the UTC clock too, whatever zone this test runs in.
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

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const day = (enabled, start, end) => ({ enabled, start, end });
const STORED = {
  horizonDays: 5,
  workHours: Object.fromEntries(WEEKDAYS.map((d) => [d, day(true, '08:00', '18:00')])),
  personalHours: Object.fromEntries(WEEKDAYS.map((d) => [d, day(true, '18:00', '22:00')])),
};
/** Every field of a day entry of GET /api/day a Phase 4 client knows (docs/API.md at d032015). */
const P4_DAY_KEYS = ['day', 'from', 'to', 'profile', 'override', 'started_at', 'start_source', 'windows', 'busy', 'sleep'];
/** Every profile key a Phase 4 Settings page shows. */
const P4_PROFILE_KEYS = [
  'day_shape', 'focus.preferred_minutes', 'focus.min_minutes', 'focus.max_minutes', 'recovery.minutes', 'recovery.min_minutes',
  'small_task.minutes', 'utilisation.percent', 'sleep.bedtime_minute', 'sleep.minutes', 'day.rollover_minute',
  'transition.same_context_minutes', 'transition.default_minutes',
];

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

/** A data directory as Phase 4 left it: schema 7, day shape off (migrated), three tasks and their stored plan. */
function phase4Dir() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-compat-p4-'));
  const db = new Database(path.join(dataDir, 'flow.db'));
  db.pragma('journal_mode = WAL');
  migrate(db, MIGRATIONS.slice(0, 6));
  db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?)").run(JSON.stringify(STORED));
  db.prepare("INSERT INTO settings (key, value) VALUES ('seeded', '1')").run();
  const insert = db.prepare('INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, created_at) VALUES (?, ?, ?, ?, 30, ?, ?, 1)');
  const now = clock();
  insert.run('w1', 'Report', 'work', 240, now + 3 * 24 * 60 * 60 * 1000, 'hard');
  insert.run('w2', 'Slides', 'work', 300, null, 'soft');
  insert.run('p1', 'Garden', 'personal', 120, null, 'soft');
  migrate(db, MIGRATIONS.slice(0, 7));
  const plan = inUtc(() => planSchedule({
    tasks: db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')").all(), events: [], settings: STORED, now, makeId: ids('p4-'),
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

async function withPhase4(fn) {
  const { dataDir, blocks } = phase4Dir();
  const server = await startServer({ ...pinnedClock(clock) }, { dataDir });
  try {
    await fn(server, dataDir, blocks);
  } finally {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test('a Phase 4 database plans the same blocks after the upgrade, keeps a backup and has no extra hours', async () => {
  await withPhase4(async (server, dataDir, stored) => {
    assert.ok(stored.length >= 3, `${stored.length} blocks stored`);
    const { data: schedule } = await server.api('/schedule');
    assert.deepEqual(schedule.blocks.map((b) => ({ id: b.id, task_id: b.task_id, start_ts: b.start_ts, end_ts: b.end_ts })).sort((a, b) => a.start_ts - b.start_ts), stored);
    assert.equal(read(dataDir, 'SELECT COUNT(*) AS n FROM plans')[0].n, 1, 'start-up found nothing to change');
    assert.equal(fs.readdirSync(path.join(dataDir, 'backups')).filter((f) => /^flow-pre-v8-\d+\.db$/.test(f)).length, 1, 'a backup was made');
    assert.deepEqual(read(dataDir, 'SELECT * FROM day_windows'), []);
    const { data: info } = await server.api('/day?count=7');
    assert.equal(info.days.length, 7);
    for (const entry of info.days) {
      for (const k of P4_DAY_KEYS) assert.ok(k in entry, `day ${k}`);
      assert.deepEqual(entry.extra_windows, []);
    }
    assert.deepEqual(info.shape, { on: false, offer: true });
  });
});

test('the Phase 4 page and app find every list and field they read, and their writes still work', async () => {
  await withPhase4(async (server) => {
    for (const p of ['/tasks', '/projects', '/events', '/schedule', '/settings', '/buddies', '/notifications', '/captures', '/revision', '/day-profiles']) {
      assert.equal((await server.api(p)).status, 200, p);
    }
    const { data: profile } = await server.api('/profile');
    for (const k of P4_PROFILE_KEYS) assert.ok(k in profile.values, `profile ${k}`);
    // What later phases add are keys at their defaults (Phase 5 the margin, 6b the three of a focus
    // session, 7a the two of nudges, 8a the limit on active projects, 10 the minutes a day at home, 11
    // whether Flow learns, 12a whether it keeps where events are, 12b whether two devices may start the
    // day): a Phase 4 page lists only what it knows.
    const added = { 'obligation.margin_percent': 25, 'focus.extension_minutes': 30, 'focus.restart_minutes': 10, 'focus.auto_continue': true, 'nudge.enabled': true, 'nudge.lead_minutes': 5,
      'projects.active_limit': 3, 'upkeep.minutes': 25, 'learning.enabled': true, 'places.enabled': true, 'signals.start_day': true };
    assert.deepEqual(Object.keys(profile.values).filter((k) => !P4_PROFILE_KEYS.includes(k)), Object.keys(added));
    for (const [k, v] of Object.entries(added)) assert.deepEqual([profile.values[k].value, profile.values[k].source], [v, 'default'], k);
    // Its "Not now", its day type menu and its "Mark done" are answered as before.
    const declined = await server.api('/profile', { method: 'PUT', body: { version: profile.version, values: { day_shape: false } } });
    assert.equal(declined.status, 200);
    const { data: info } = await server.api('/day');
    const tomorrow = (await server.api(`/day?day=${info.today}&count=2`)).data.days[1].day;
    const office = await server.api(`/day/${tomorrow}/profile`, { method: 'PUT', body: { day_profile_id: 'office' } });
    assert.equal(office.status, 200);
    for (const k of P4_DAY_KEYS) assert.ok(k in office.data.day, `day ${k}`);
    assert.equal((await server.api('/tasks/p1', { method: 'PATCH', body: { status: 'done' } })).status, 200);
    // A block has exactly the keys it had (readPlan at d032015).
    for (const b of (await server.api('/schedule')).data.blocks) assert.deepEqual(Object.keys(b).sort(), ['end_ts', 'id', 'kind', 'locked', 'seq', 'start_ts', 'status', 'task_id']);
    // Every issue option it knows is still offered as it was; one it does not know it skips.
    const known = new Set(['extend_deadline', 'reduce_estimate', 'reduce_min_chunk', 'defer_task', 'unlock', 'add_window']);
    for (const issue of (await server.api('/schedule')).data.issues) for (const o of issue.options) assert.ok(known.has(o.action), o.action);
  });
});

test('Today, the deadlines, a check and an explanation answer on the upgraded database and write nothing', async () => {
  await withPhase4(async (server, dataDir) => {
    const { data: before } = await server.api('/revision');
    const plans = read(dataDir, 'SELECT COUNT(*) AS n FROM plans')[0].n;
    const { status, data: today } = await server.api('/today');
    assert.equal(status, 200);
    assert.ok(['confirmed', 'estimated'].includes(today.status));
    assert.ok(today.next_action && today.freedom, 'a next action and freedom');
    // 8a only adds (an older client reads what it read): its projects (none on this database, the
    // limit at its default) and no resume where nothing was noted.
    assert.deepEqual(today.projects, { active: 0, limit: 3 });
    assert.equal('resume' in today.next_action, false);
    for (const k of ['kind', 'until', 'reason']) assert.ok(k in today.next_action, `next_action ${k}`);
    const { data: obligations } = await server.api('/obligations');
    assert.ok(obligations.obligations.some((o) => o.id === 'w1' && o.deadline_kind === 'hard'));
    assert.equal((await server.api('/freedom/check?minutes=60')).status, 200);
    assert.equal((await server.api('/explain')).status, 200);
    const block = (await server.api('/schedule')).data.blocks[0];
    assert.equal((await server.api(`/explain?type=block&id=${block.id}`)).status, 200);
    assert.deepEqual((await server.api('/revision')).data, before);
    assert.equal(read(dataDir, 'SELECT COUNT(*) AS n FROM plans')[0].n, plans);
  });
});

// Phase 8b Task 15b: an older client reads what it read; `can` only gains keys, and a task row only gains fields.
test('an older client reads what it read; can gains waiting', async () => {
  await withPhase4(async (server) => {
    const { data } = await server.api('/today');
    for (const key of ['undo', 'reset', 'take', 'focus', 'nudges', 'brief', 'projects', 'projects_dated']) assert.equal(data.can[key], true, key);
    assert.equal(data.can.waiting, true);
    assert.equal(data.can.signals, true, 'Phase 12b');
    const tasks = (await server.api('/tasks')).data;
    for (const t of tasks) {
      for (const k of ['id', 'title', 'status', 'priority', 'duration_minutes', 'deadline_ts', 'project_id', 'version']) assert.ok(k in t, k);
      assert.deepEqual([t.waiting_on, t.waiting_since, t.follow_up_ts, t.after_task_id, t.waiting, t.not_planned], [null, null, null, null, undefined, undefined]);
    }
  });
});
