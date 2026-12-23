// Component: the stored plan through a real server. Reading it changes nothing; every write still
// answers with the fresh plan; blocks keep their ids; older clients read what they always read.
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, waitFor } from '../support/server.js';
import { legacySchema } from '../support/legacy-schema.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const everyDay = (enabled = true) => Object.fromEntries(DAYS.map((d) => [d, { enabled, start: '00:00', end: '23:59' }]));
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'flow-schedule-'));
const post = (server, p, body) => server.api(p, { method: 'POST', body });

/** Every row of the plan tables, read with a separate connection while the server is stopped. */
const armed = (dataDir) => {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    return Boolean(db.prepare("SELECT 1 FROM kv WHERE key = 'nudges_armed_at'").get());
  } finally {
    db.close();
  }
};
function snapshot(dataDir) {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    return {
      blocks: db.prepare('SELECT * FROM schedule_blocks ORDER BY id').all(),
      plans: db.prepare('SELECT COUNT(*) AS n, MAX(id) AS newest FROM plans').get(),
      revision: db.prepare("SELECT value FROM kv WHERE key = 'revision'").get().value,
    };
  } finally {
    db.close();
  }
}

describe('reading', () => {
  let server;
  before(async () => {
    server = await startServer(pinnedClock(clock));
    await clearSeed(server);
  });
  after(() => server?.stop());

  test('reading the plan twice returns the same block ids', async () => {
    const ids = [];
    for (const title of ['Write report', 'Review budget', 'Plan offsite']) ids.push((await post(server, '/tasks', { title, duration_minutes: 90 })).data.task.id);
    const first = (await server.api('/schedule')).data;
    const second = (await server.api('/schedule')).data;
    // Every task is planned; one may be split where the working day ends, depending on the hour.
    assert.deepEqual([...new Set(first.blocks.map((b) => b.task_id))].sort(), ids.sort());
    assert.deepEqual(second, first);
    assert.ok(first.planId && first.generatedAt);
  });

  test('a write still answers with the fresh plan', async () => {
    const before = (await server.api('/schedule')).data;
    const { data } = await post(server, '/tasks', { title: 'Call the bank', duration_minutes: 30 });
    assert.ok(data.schedule.blocks.some((b) => b.task_id === data.task.id));
    assert.notEqual(data.schedule.planId, before.planId);
    assert.deepEqual((await server.api('/schedule')).data, data.schedule, 'what was answered is what is stored');
  });

  test('an older client still gets what it reads', async () => {
    const { data: written } = await post(server, '/tasks', { title: 'Older client', duration_minutes: 45 });
    const { data: read } = await server.api('/schedule');
    for (const schedule of [read, written.schedule]) {
      assert.ok(Array.isArray(schedule.blocks) && schedule.blocks.length > 0);
      for (const b of schedule.blocks) {
        assert.equal(typeof b.id, 'string');
        assert.equal(typeof b.task_id, 'string');
        assert.equal(typeof b.start_ts, 'number');
        assert.equal(typeof b.end_ts, 'number');
      }
      for (const h of Object.values(schedule.health)) {
        assert.equal(typeof h.atRisk, 'boolean');
        assert.equal(typeof h.unscheduledMinutes, 'number');
        assert.equal(typeof h.missesDeadline, 'boolean');
      }
      assert.ok(schedule.health[written.task.id]);
      assert.equal(typeof schedule.generatedAt, 'number');
      // And the new fields.
      assert.ok(Array.isArray(schedule.issues));
      assert.deepEqual(Object.keys(schedule.blocks[0]).sort(), ['end_ts', 'id', 'kind', 'locked', 'seq', 'start_ts', 'status', 'task_id']);
      assert.ok(Array.isArray(schedule.shape));
      assert.ok(Array.isArray(schedule.relaxed));
    }
  });

  test('a meeting given a travel buffer pushes the work next to it and the plan says why the gap is there', async () => {
    // Only this test's task: the tasks of the tests above would take the time around the meeting
    // at some hours of the day and not at others.
    await clearSeed(server);
    await server.api('/settings', { method: 'PUT', body: { workHours: everyDay(), personalHours: everyDay(false) } });
    const start = Math.ceil((clock() + 3 * H) / H) * H;
    const { data: created } = await post(server, '/events', { title: 'Across town', start_ts: start, end_ts: start + H });
    const { data: task } = await post(server, '/tasks', { title: 'Long work', duration_minutes: 600, min_chunk_minutes: 15 });
    const busyBefore = task.schedule.blocks.filter((b) => b.task_id === task.task.id && b.end_ts > start - H && b.start_ts < start);
    assert.ok(busyBefore.length > 0, 'work right before the meeting');
    const { status, data } = await server.api(`/events/${created.event.id}`, { method: 'PATCH', body: { travel_before_minutes: 60, travel_after_minutes: 30 } });
    assert.equal(status, 200);
    assert.deepEqual([data.event.travel_before_minutes, data.event.travel_after_minutes], [60, 30]);
    for (const b of data.schedule.blocks) assert.ok(b.end_ts <= start - H || b.start_ts >= start + H + 30 * MIN, `block at ${new Date(b.start_ts).toISOString()}`);
    assert.ok(data.schedule.blocks.some((b) => b.task_id === task.task.id && b.start_ts === start + H + 30 * MIN), 'work starts again when the way back ends');
    assert.deepEqual(data.schedule.shape.filter((r) => r.event_id === created.event.id), [
      { kind: 'travel', start_ts: start - H, end_ts: start, event_id: created.event.id },
      { kind: 'travel', start_ts: start + H, end_ts: start + H + 30 * MIN, event_id: created.event.id },
    ]);
    assert.deepEqual((await server.api('/schedule')).data.shape, data.schedule.shape, 'stored as answered');
    const refused = await server.api(`/events/${created.event.id}`, { method: 'PATCH', body: { travel_after_minutes: 241 } });
    assert.deepEqual([refused.status, refused.data.error], [400, 'Invalid travel after minutes']);
    await server.api(`/events/${created.event.id}`, { method: 'DELETE' });
    await server.api(`/tasks/${task.task.id}`, { method: 'DELETE' });
  });

  test('the plan is described in the status', async () => {
    // Its own last change, whatever the tests above left: a task added and deleted moves nothing.
    const { data: added } = await post(server, '/tasks', { title: 'Described', duration_minutes: 30 });
    await server.api(`/tasks/${added.task.id}`, { method: 'DELETE' });
    const { data: schedule } = await server.api('/schedule');
    const { data } = await server.api('/status');
    assert.equal(data.plan.id, schedule.planId);
    assert.equal(data.plan.generated_at, schedule.generatedAt);
    assert.equal(data.plan.reason, 'task.changed');
    assert.equal(typeof data.plan.duration_ms, 'number');
    assert.equal(data.plan.moved_minutes, 0);
    assert.equal(data.plan.issues, schedule.issues.length);
  });
});

describe('holding still', () => {
  let server;
  before(async () => {
    server = await startServer(pinnedClock(clock));
    await clearSeed(server);
    // Every day, all day: the test does not depend on when it runs.
    await server.api('/settings', { method: 'PUT', body: { workHours: everyDay(), personalHours: everyDay() } });
  });
  after(() => server?.stop());

  test('an unrelated new task moves nothing that starts in the next two hours', async () => {
    const { data: a } = await post(server, '/tasks', { title: 'A', duration_minutes: 60 });
    const [blockA] = a.schedule.blocks.filter((b) => b.task_id === a.task.id);
    assert.ok(blockA.start_ts < clock() + 2 * H, 'A starts within two hours');
    const { data: b } = await post(server, '/tasks', { title: 'B', duration_minutes: 30, priority: 'asap' });
    const after = b.schedule.blocks;
    assert.deepEqual(after.find((x) => x.id === blockA.id), blockA, 'A has the same id, start and end');
    assert.ok(after.filter((x) => x.task_id === b.task.id).every((x) => x.start_ts >= blockA.end_ts));
  });

  test('a task with no hours to go in says why', async () => {
    await server.api('/settings', { method: 'PUT', body: { workHours: everyDay(false) } });
    const { data } = await post(server, '/tasks', { title: 'Nowhere to go', duration_minutes: 60, category: 'work' });
    const issues = data.schedule.issues.filter((i) => i.task_id === data.task.id);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].kind, 'no_room_in_horizon');
    assert.equal(issues[0].because[0].type, 'outside_hours');
    assert.equal(data.schedule.health[data.task.id].atRisk, true);
    await server.api('/settings', { method: 'PUT', body: { workHours: everyDay() } });
  });
});

describe('restarting and upgrading', () => {
  test('reading the plan writes nothing', async () => {
    const dataDir = tempDir();
    // A short tick, so the switch below is read before the server stops.
    let server = await startServer({ ...pinnedClock(clock), TICK_MS: '200' }, { dataDir });
    try {
      await clearSeed(server);
      // About the plan: Flow speaking up is switched off, as the tick has seen before it stops. With it
      // on, the first pass after a restart writes what the tasks added since call for (nudges.test.js).
      await server.api('/profile', { method: 'PUT', body: { values: { 'nudge.enabled': false } } });
      for (const title of ['One', 'Two', 'Three']) await post(server, '/tasks', { title, duration_minutes: 60 });
      // A repeating event that slides out of the way (topped up on every replan) and a fixed one-off.
      const tomorrow = new Date(clock() + 24 * H).setUTCHours(12, 0, 0, 0);
      await post(server, '/events', { title: 'Lunch walk', start_ts: tomorrow, end_ts: tomorrow + 30 * MIN, repeat: { freq: 'daily', until: new Date(tomorrow + 5 * 24 * H).toISOString().slice(0, 10) } });
      await post(server, '/events', { title: 'Dentist', start_ts: tomorrow + 3 * H, end_ts: tomorrow + 4 * H });
      await waitFor(() => !armed(dataDir), { what: 'the tick to see the switch' });
      await server.stop();
      const before = snapshot(dataDir);

      // A second connection sees every commit any other connection makes (PRAGMA data_version).
      const watcher = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
      const version = () => watcher.pragma('data_version', { simple: true });
      const v0 = version();
      server = await startServer({ ...pinnedClock(clock) }, { dataDir });
      assert.equal(version(), v0, 'starting up (and its replan) wrote nothing');
      const reads = [];
      for (let i = 0; i < 20; i++) reads.push((await server.api('/schedule')).data);
      assert.equal(version(), v0, 'reading wrote nothing');
      for (const r of reads) assert.deepEqual(r, reads[0]);
      await server.stop();
      watcher.close();
      assert.deepEqual(snapshot(dataDir), before);
    } finally {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('a database from before this phase keeps its block ids through the upgrade', async () => {
    const dataDir = tempDir();
    const db = new Database(path.join(dataDir, 'flow.db'));
    legacySchema(db);
    db.prepare("INSERT INTO settings (key, value) VALUES ('seeded', '1')").run();
    const now = clock();
    db.prepare("INSERT INTO tasks (id, title, duration_minutes, min_chunk_minutes, status, category, created_at) VALUES ('old-task', 'Carried over', 60, 30, 'todo', 'work', ?)").run(now);
    // The next weekday at 10:00 (UTC, the test server's zone), inside the default working hours.
    const day = new Date(now + 24 * H);
    while ([0, 6].includes(day.getUTCDay())) day.setUTCDate(day.getUTCDate() + 1);
    const start = day.setUTCHours(10, 0, 0, 0);
    db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts) VALUES ('old-block', 'old-task', ?, ?)").run(start, start + H);
    db.close();
    const server = await startServer({ ...pinnedClock(clock) }, { dataDir });
    try {
      const { data } = await server.api('/schedule');
      assert.deepEqual(data.blocks, [{ id: 'old-block', task_id: 'old-task', start_ts: start, end_ts: start + H, seq: 0, kind: 'task', locked: 0, status: 'planned' }]);
      assert.ok(data.planId, 'the start-up replan stored a plan');
      assert.equal((await server.api('/status')).data.plan.reason, 'startup');
      // The copy before the upgrade; the day's copy (B1) is written beside it by the first tick.
      assert.equal(fs.readdirSync(path.join(dataDir, 'backups')).filter((f) => f.startsWith('flow-pre-')).length, 1, 'a backup was written first');
    } finally {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('a replan that fails at start-up leaves the stored plan served and is marked for retry', async () => {
    const dataDir = tempDir();
    let server = await startServer({ ...pinnedClock(clock) }, { dataDir });
    try {
      await clearSeed(server);
      await post(server, '/tasks', { title: 'Steady', duration_minutes: 60 });
      const stored = (await server.api('/schedule')).data;
      await server.stop();
      const db = new Database(path.join(dataDir, 'flow.db'));
      db.prepare("UPDATE tasks SET duration_minutes = 120 WHERE title = 'Steady'").run();
      db.exec("CREATE TRIGGER no_plans BEFORE INSERT ON plans BEGIN SELECT RAISE(ABORT, 'disk is full'); END;");
      db.close();
      server = await startServer({ ...pinnedClock(clock) }, { dataDir });
      await waitFor(() => /startup replan failed: SqliteError/.test(server.logs.join('')), { what: 'the failure to be logged' });
      assert.deepEqual((await server.api('/schedule')).data, stored);
      await server.stop();
      const check = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
      assert.equal(check.prepare("SELECT value FROM kv WHERE key = 'plan_dirty'").get().value, '1');
      check.close();
    } finally {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('the tick and the revision', () => {
  const dataDir = tempDir();
  let server;
  before(async () => {
    server = await startServer({ ...pinnedClock(clock), TICK_MS: '200' }, { dataDir });
    await clearSeed(server);
    // These are about the plan. Flow speaking up moves the revision when it says something (API.md
    // §4e.4: nudges.test.js), which a new task's block may call for at any hour: switched off here.
    assert.equal((await server.api('/profile', { method: 'PUT', body: { values: { 'nudge.enabled': false } } })).status, 200);
    await waitFor(() => !armed(dataDir), { what: 'the tick to see the switch' });
  });
  after(async () => {
    await server?.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const revision = async () => {
    const { status, data } = await server.api('/revision');
    assert.equal(status, 200);
    // `waiting` since 7b (E7): what waits for the phone's alarms, beside the revision.
    assert.deepEqual(Object.keys(data), ['revision', 'waiting']);
    assert.ok(Number.isInteger(data.waiting));
    return data.revision;
  };

  test('the revision moves when something changes and not when something is read', async () => {
    const r = await revision();
    assert.equal(typeof r, 'number');
    for (const p of ['/tasks', '/schedule', '/events', '/status', '/settings']) await server.api(p);
    assert.equal(await revision(), r, 'reads');
    await post(server, '/tasks', { title: 'Counted', duration_minutes: 30 });
    const afterTask = await revision();
    assert.ok(afterTask > r, 'a new task');
    await post(server, '/projects', { name: 'Counted too' });
    const afterProject = await revision();
    assert.ok(afterProject > afterTask, 'a new project, which does not replan');
    assert.equal((await post(server, '/projects', {})).status, 400);
    assert.equal((await post(server, '/tasks', { title: 'Bad', priority: 'whenever' })).status, 400);
    assert.equal(await revision(), afterProject, 'refused writes');
  });

  test('a write that changes nothing leaves the revision: no settings, no weekdays, a day started again', async () => {
    const send = (method, p, body) => server.api(p, { method, body });
    assert.equal((await send('POST', '/day/start', { source: 'button' })).status, 200);
    const r = await revision();
    assert.deepEqual((await send('PUT', '/settings', {})).status, 200);
    assert.equal(await revision(), r, 'settings {}');
    assert.deepEqual((await send('PUT', '/weekdays', {})).status, 200);
    assert.equal(await revision(), r, 'weekdays {}');
    const again = await send('POST', '/day/start', { source: 'widget' });
    assert.deepEqual([again.status, again.data.already_started], [200, true]);
    assert.equal(await revision(), r, 'started again');
    // A change still counts.
    const { data: shown } = await server.api('/settings');
    assert.equal((await send('PUT', '/settings', { horizonDays: shown.horizonDays + 1 })).status, 200);
    assert.ok(await revision() > r);
    await send('PUT', '/settings', { horizonDays: shown.horizonDays });
  });

  test('an idle server leaves the revision and the plan alone', async () => {
    await post(server, '/tasks', { title: 'Idle', duration_minutes: 60 });
    const r = await revision();
    const { planId } = (await server.api('/schedule')).data;
    await new Promise((resolve) => { setTimeout(resolve, 5 * 200 + 100); });
    assert.equal(await revision(), r);
    assert.equal((await server.api('/schedule')).data.planId, planId);
  });

  test('with no client connected, work whose time has passed is planned again within a tick', async () => {
    const { data } = await post(server, '/tasks', { title: 'Overtaken', duration_minutes: 60 });
    const r = await revision();
    // Another connection moves the task's block into the past, as if its time had come and gone.
    const db = new Database(path.join(dataDir, 'flow.db'));
    const now = clock();
    db.prepare('UPDATE schedule_blocks SET start_ts = ?, end_ts = ? WHERE task_id = ?').run(now - 2 * H, now - H, data.task.id);
    db.close();
    const planned = await waitFor(async () => {
      const { data: schedule } = await server.api('/schedule');
      const own = schedule.blocks.filter((b) => b.task_id === data.task.id);
      return own.length && own.every((b) => b.end_ts > clock()) && schedule;
    }, { what: 'the tick to plan the task again' });
    assert.equal(planned.blocks.filter((b) => b.task_id === data.task.id).reduce((m, b) => m + b.end_ts - b.start_ts, 0), H);
    assert.equal((await server.api('/status')).data.plan.reason, 'tick');
    // A change made by the tick moves the revision.
    assert.ok(await revision() > r);
  });
});

describe('the revision behind a sign-in', () => {
  let server;
  before(async () => { server = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'revision-test' }); });
  after(() => server?.stop());

  test('the revision needs a sign-in', async () => {
    assert.equal((await server.api('/revision', { auth: false })).status, 401);
    assert.equal((await server.api('/revision')).status, 200);
  });
});

describe('hard deadlines over HTTP', () => {
  let server;
  // Every hour of every day: what fits depends only on the tasks and events of the test.
  const ALL_DAY = Object.fromEntries(DAYS.map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }]));
  const quarter = () => Math.ceil(clock() / (15 * MIN)) * 15 * MIN;
  beforeEach(async () => {
    server = await startServer(pinnedClock(clock));
    await clearSeed(server);
    await server.api('/settings', { method: 'PUT', body: { workHours: ALL_DAY, personalHours: ALL_DAY } });
  });
  afterEach(() => server?.stop());

  test('a task that cannot fit before its hard deadline is reported with reasons and an option', async () => {
    const t0 = quarter();
    const { data: meeting } = await post(server, '/events', { title: 'Board meeting', start_ts: clock() - MIN, end_ts: t0 + 2 * H });
    const { data } = await post(server, '/tasks', { title: 'Report', duration_minutes: 180, deadline_ts: t0 + 3 * H, deadline_kind: 'hard' });
    const issues = data.schedule.issues.filter((i) => i.task_id === data.task.id);
    assert.equal(issues.length, 1);
    const [issue] = issues;
    assert.equal(issue.kind, 'hard_deadline_miss');
    assert.equal(issue.shortfall_minutes, 120, 'three hours of work, one free hour before the deadline');
    assert.deepEqual([issue.because[0].type, issue.because[0].id, issue.because[0].title], ['event', meeting.event.id, 'Board meeting']);
    assert.ok(issue.options.length > 0);
    assert.equal(data.schedule.health[data.task.id].atRisk, true);
    assert.deepEqual((await server.api('/schedule')).data.issues, data.schedule.issues, 'what was answered is what is stored');
  });

  test('CASE 1 over HTTP: a hard miss in a reply is never one the next replan takes back', async () => {
    // Beyond the freeze window: B (16 h, due in 24 h) and C (4 h, held to after B) are planned; C is
    // let go but keeps its place; then A (8 h, due in 8 h) arrives. All three fit: A, then B, then C.
    const f = quarter() + 3 * H;
    const { data: b } = await post(server, '/tasks', { title: 'B', duration_minutes: 960, deadline_ts: f + 24 * H, deadline_kind: 'hard', earliest_start_ts: f });
    const { data: c } = await post(server, '/tasks', { title: 'C', duration_minutes: 240, earliest_start_ts: f + 16 * H });
    await server.api(`/tasks/${c.task.id}`, { method: 'PATCH', body: { earliest_start_ts: null, version: c.task.version } });
    const { data: a } = await post(server, '/tasks', { title: 'A', duration_minutes: 480, deadline_ts: f + 8 * H, deadline_kind: 'hard', earliest_start_ts: f });
    assert.deepEqual(a.schedule.issues, [], 'the reply says everything fits');
    const again = await post(server, '/schedule/replan', {});
    assert.deepEqual(again.data.schedule.issues, a.schedule.issues);
    assert.deepEqual(again.data.schedule.blocks, a.schedule.blocks);
    assert.ok(b.task.id);
  });

  test('CASE 5 over HTTP: work reported during a block is counted once', async () => {
    const dataDir = tempDir();
    const own = await startServer({ ...pinnedClock(clock) }, { dataDir });
    try {
      await clearSeed(own);
      await own.api('/settings', { method: 'PUT', body: { workHours: ALL_DAY, personalHours: ALL_DAY } });
      const end = quarter() + H;
      const { data } = await post(own, '/tasks', { title: 'Write', duration_minutes: 120, deadline_ts: end, deadline_kind: 'hard' });
      // Its block has been running for about an hour (written beside the server: no clock to wait for).
      const started = quarter() - H;
      const side = new Database(path.join(dataDir, 'flow.db'));
      side.prepare('UPDATE schedule_blocks SET start_ts = ?, end_ts = ? WHERE task_id = ?').run(started, end, data.task.id);
      side.close();
      const res = await own.api(`/tasks/${data.task.id}`, { method: 'PATCH', body: { done_minutes: 60, version: data.task.version } });
      assert.equal(res.status, 200);
      assert.ok(res.data.task.done_at >= started, 'when the work was reported is stored');
      const blocks = res.data.schedule.blocks.filter((b) => b.task_id === data.task.id);
      const reported = Math.floor(res.data.task.done_at / MIN) * MIN;
      assert.deepEqual(blocks.map((b) => [b.start_ts, b.end_ts]), [[started, reported + H]], 'the block runs on for the hour that is left');
      assert.ok(reported + H > clock(), 'and ends after now');
      assert.deepEqual(res.data.schedule.issues, [], '60 done, 60 to come before the deadline');
      // Reported again without a change of minutes: nothing moves.
      const same = await own.api(`/tasks/${data.task.id}`, { method: 'PATCH', body: { title: 'Write it', done_minutes: 60 } });
      assert.equal(same.data.task.done_at, res.data.task.done_at);
    } finally {
      await own.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('S-29 over HTTP: three obligations too many are each reported with options', async () => {
    const t0 = quarter();
    const deadline = t0 + 8 * H;
    const created = [];
    for (let i = 1; i <= 5; i++) {
      const { data } = await post(server, '/tasks', { title: `Obligation ${i}`, duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: deadline, deadline_kind: 'hard' });
      created.push(data.task.id);
    }
    const { data: schedule } = await server.api('/schedule');
    const late = schedule.issues.filter((i) => i.kind === 'hard_deadline_miss');
    assert.equal(late.length, 3, 'two fit, three do not');
    for (const issue of late) {
      assert.equal(issue.shortfall_minutes, 240);
      assert.deepEqual(issue.because.filter((b) => b.type === 'task').map((b) => b.minutes), [240, 240], 'the two that fit are in the way');
      assert.ok(issue.options.length > 0);
    }
    // Taking the first issue's first option makes that issue go.
    const [first] = late;
    const option = first.options[0];
    const change = {
      extend_deadline: { deadline_ts: option.to },
      reduce_estimate: { duration_minutes: option.minutes },
      reduce_min_chunk: { min_chunk_minutes: option.minutes },
    }[option.action];
    assert.ok(change, `an option a task edit can take: ${option.action}`);
    const { status, data } = await server.api(`/tasks/${first.task_id}`, { method: 'PATCH', body: change });
    assert.equal(status, 200);
    assert.equal(data.schedule.issues.some((i) => i.task_id === first.task_id), false, 'the issue is gone');
    assert.equal(data.schedule.issues.filter((i) => i.kind === 'hard_deadline_miss').length, 2, 'the others remain');
  });
});

describe('pinning and asking for a replan', () => {
  const dataDir = tempDir();
  let server;
  const ALL_DAY = Object.fromEntries(DAYS.map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }]));
  const pin = (id, locked) => server.api(`/blocks/${id}`, { method: 'PATCH', body: { locked } });
  const replanNow = (body) => server.api('/schedule/replan', { method: 'POST', body });
  const blockOf = (schedule, taskId) => schedule.blocks.find((b) => b.task_id === taskId);
  before(async () => {
    server = await startServer({ ...pinnedClock(clock) }, { dataDir });
    await clearSeed(server);
    await server.api('/settings', { method: 'PUT', body: { workHours: ALL_DAY, personalHours: ALL_DAY } });
  });
  after(async () => {
    await server?.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  afterEach(async () => {
    await clearSeed(server);
    for (const e of (await server.api('/events')).data) await server.api(`/events/${e.id}`, { method: 'DELETE' });
  });
  /** A (four hours) then B (one hour), planned back to back from the next quarter hour. */
  async function backToBack() {
    const { data: a } = await post(server, '/tasks', { title: 'A', duration_minutes: 240 });
    const { data: b } = await post(server, '/tasks', { title: 'B', duration_minutes: 60 });
    const blockA = blockOf(b.schedule, a.task.id);
    const blockB = blockOf(b.schedule, b.task.id);
    assert.equal(blockB.start_ts, blockA.end_ts, 'back to back');
    return { a: a.task, b: b.task, blockA, blockB };
  }

  test('a fresh replan closes the gap a finished task left', async () => {
    const { a, b, blockB } = await backToBack();
    const { data: done } = await server.api(`/tasks/${a.id}`, { method: 'PATCH', body: { status: 'done' } });
    assert.deepEqual(blockOf(done.schedule, b.id), blockB, 'finishing early leaves a gap');
    const { status, data } = await replanNow({ fresh: true });
    assert.equal(status, 200);
    assert.ok(blockOf(data.schedule, b.id).start_ts < blockB.start_ts, 'B moves up');
    assert.equal(blockOf(data.schedule, b.id).id, blockB.id, 'and keeps its id');
    assert.equal((await server.api('/status')).data.plan.reason, 'manual');
  });

  test('a pinned block stays put when everything else is repacked', async () => {
    const { a, b, blockB } = await backToBack();
    const pinned = await pin(blockB.id, true);
    assert.equal(pinned.status, 200);
    assert.deepEqual(pinned.data.block, { ...blockB, locked: 1 });
    assert.deepEqual(blockOf(pinned.data.schedule, b.id), { ...blockB, locked: 1 });
    await server.api(`/tasks/${a.id}`, { method: 'PATCH', body: { status: 'done' } });
    const { data } = await replanNow({ fresh: true });
    assert.deepEqual(blockOf(data.schedule, b.id), { ...blockB, locked: 1 }, 'same id, start and end');
  });

  test('a pinned block under a new event is reported, not moved', async () => {
    const { b, blockB } = await backToBack();
    await pin(blockB.id, true);
    const { data: meeting } = await post(server, '/events', { title: 'Dentist', start_ts: blockB.start_ts, end_ts: blockB.start_ts + 30 * MIN });
    assert.deepEqual(blockOf(meeting.schedule, b.id), { ...blockB, locked: 1 }, 'the block stays');
    const conflict = meeting.schedule.issues.find((i) => i.kind === 'locked_conflict');
    assert.equal(conflict.block_id, blockB.id);
    assert.equal(conflict.task_id, b.id);
    assert.deepEqual([conflict.because[0].type, conflict.because[0].id, conflict.because[0].title], ['event', meeting.event.id, 'Dentist']);
    assert.deepEqual(conflict.options, [{ action: 'unlock', block_id: blockB.id }]);
    const { data } = await pin(blockB.id, false);
    assert.equal(data.schedule.issues.some((i) => i.kind === 'locked_conflict'), false, 'the issue is gone');
    const moved = blockOf(data.schedule, b.id);
    assert.equal(moved.locked, 0);
    assert.ok(moved.start_ts >= meeting.event.end_ts || moved.end_ts <= meeting.event.start_ts, 'off the event');
    assert.deepEqual(data.block, moved);
  });

  test('a pin survives a restart', async () => {
    const { b, blockB } = await backToBack();
    await pin(blockB.id, true);
    await server.stop();
    server = await startServer({ ...pinnedClock(clock) }, { dataDir });
    assert.deepEqual(blockOf((await server.api('/schedule')).data, b.id), { ...blockB, locked: 1 });
  });

  test('completing the task removes its pinned block', async () => {
    const { b, blockB } = await backToBack();
    await pin(blockB.id, true);
    const { data } = await server.api(`/tasks/${b.id}`, { method: 'PATCH', body: { status: 'done' } });
    assert.equal(data.schedule.blocks.some((x) => x.id === blockB.id), false);
  });

  test('asking for a replan changes nothing when nothing changed', async () => {
    await backToBack();
    const before = (await server.api('/schedule')).data;
    const { status, data } = await replanNow();
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(data), ['schedule']);
    assert.deepEqual(data.schedule, before, 'same plan id, same blocks');
    assert.deepEqual((await replanNow({ fresh: false })).data.schedule, before);
  });

  test('pinning something that is not there is 404', async () => {
    const res = await pin('no-such-block', true);
    assert.equal(res.status, 404);
    assert.deepEqual(res.data, { error: 'Block not found', code: 'not_found' });
  });

  test('locked must be a boolean', async () => {
    const { blockB } = await backToBack();
    for (const body of [{ locked: 1 }, { locked: 'true' }, { locked: null }, {}, { start_ts: blockB.start_ts }]) {
      const res = await server.api(`/blocks/${blockB.id}`, { method: 'PATCH', body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.deepEqual(res.data, { error: 'locked must be true or false', code: 'invalid_request', fields: { locked: 'invalid' } });
    }
    const raw = await fetch(`${server.url}/api/blocks/${blockB.id}`, { method: 'PATCH' });
    assert.equal(raw.status, 400, 'no body at all');
    assert.equal((await server.api('/schedule')).data.blocks.find((x) => x.id === blockB.id).locked, 0, 'nothing changed');
  });

  test('fresh must be a boolean', async () => {
    for (const fresh of [1, 'yes', null, {}]) {
      const res = await replanNow({ fresh });
      assert.equal(res.status, 400, JSON.stringify(fresh));
      assert.deepEqual(res.data, { error: 'fresh must be true or false', code: 'invalid_request', fields: { fresh: 'invalid' } });
    }
    const raw = await fetch(`${server.url}/api/schedule/replan`, { method: 'POST' });
    assert.equal(raw.status, 200, 'no body is a plain replan');
  });
});

describe('a write whose replan fails', () => {
  test('is answered as saved, with the stored plan, and the tick plans it', async () => {
    const dataDir = tempDir();
    const server = await startServer({ ...pinnedClock(clock), TICK_MS: '200' }, { dataDir });
    try {
      await clearSeed(server);
      const { data } = await post(server, '/tasks', { title: 'Saved', duration_minutes: 60 });
      const stored = (await server.api('/schedule')).data;
      const side = new Database(path.join(dataDir, 'flow.db'));
      side.exec("CREATE TRIGGER no_plans BEFORE INSERT ON plans BEGIN SELECT RAISE(ABORT, 'disk is full'); END;");
      const res = await server.api(`/tasks/${data.task.id}`, { method: 'PATCH', body: { duration_minutes: 120, version: data.task.version } });
      assert.equal(res.status, 200, 'the edit was saved');
      assert.equal(res.data.task.version, data.task.version + 1);
      assert.equal(res.data.task.duration_minutes, 120);
      assert.deepEqual(res.data.schedule, stored, 'the plan as stored: the replan failed');
      assert.equal(side.prepare("SELECT value FROM kv WHERE key = 'plan_dirty'").get().value, '1');
      const created = await post(server, '/tasks', { title: 'Also saved', duration_minutes: 30 });
      assert.equal(created.status, 200);
      assert.ok((await server.api('/tasks')).data.some((t) => t.id === created.data.task.id));
      side.exec('DROP TRIGGER no_plans');
      side.close();
      await waitFor(async () => (await server.api('/schedule')).data.blocks.some((b) => b.task_id === created.data.task.id), { what: 'the tick to plan the saved tasks' });
      const after = (await server.api('/schedule')).data;
      assert.equal(after.blocks.filter((b) => b.task_id === data.task.id).reduce((m, b) => m + b.end_ts - b.start_ts, 0), 120 * MIN);
    } finally {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('working longer on one day (P5)', () => {
  let server;
  before(async () => {
    server = await startServer(pinnedClock(clock));
    await clearSeed(server);
    const hours = Object.fromEntries(DAYS.map((d) => [d, { enabled: true, start: '09:00', end: '17:00' }]));
    assert.equal((await server.api('/settings', { method: 'PUT', body: { workHours: hours, personalHours: everyDay(false) } })).status, 200);
  });
  after(() => server?.stop());

  test('take the offer to work longer on a day and the deadline is met', async () => {
    const [today] = (await server.api('/day')).data.days;
    const day = new Date(Date.parse(`${today.day}T00:00:00Z`) + 2 * 24 * H).toISOString().slice(0, 10);
    const at = (h) => Date.parse(`${day}T00:00:00Z`) + h * H;
    const { data: created } = await post(server, '/tasks', { title: 'Grant report', duration_minutes: 570, min_chunk_minutes: 30, earliest_start_ts: at(9), deadline_ts: at(18.5), deadline_kind: 'hard' });
    const id = created.task.id;
    const issue = created.schedule.issues.find((i) => i.task_id === id);
    assert.deepEqual([issue.kind, issue.shortfall_minutes], ['hard_deadline_miss', 90]);
    const option = issue.options.find((o) => o.action === 'add_window');
    assert.deepEqual(option, { action: 'add_window', day, start_minute: 1020, end_minute: 1110, area: 'work', minutes: 90 });
    const { start_minute, end_minute, area } = option;
    const taken = await post(server, `/day/${option.day}/windows`, { start_minute, end_minute, area, source: 'option' });
    assert.equal(taken.status, 201);
    assert.equal(taken.data.schedule.issues.some((i) => i.task_id === id), false, 'the issue is gone');
    assert.ok(taken.data.schedule.blocks.some((b) => b.task_id === id && b.end_ts > at(17) && b.end_ts <= at(18.5)), 'work lies in the new hours');
    assert.deepEqual(taken.data.day.extra_windows.map((w) => [w.start_minute, w.end_minute, w.source]), [[1020, 1110, 'option']]);
  });

  test('taking the extra hours away gives back the plan from before they were added', async () => {
    const [today] = (await server.api('/day')).data.days;
    const day = new Date(Date.parse(`${today.day}T00:00:00Z`) + 4 * 24 * H).toISOString().slice(0, 10);
    const at = (h) => Date.parse(`${day}T00:00:00Z`) + h * H;
    for (const title of ['Inbox zero', 'Reading', 'Expenses']) await post(server, '/tasks', { title, duration_minutes: 240, min_chunk_minutes: 60 });
    const { data: created } = await post(server, '/tasks', { title: 'Audit', duration_minutes: 540, min_chunk_minutes: 30, earliest_start_ts: at(9), deadline_ts: at(18), deadline_kind: 'hard' });
    const option = created.schedule.issues.find((i) => i.task_id === created.task.id).options.find((o) => o.action === 'add_window');
    const where = (schedule) => schedule.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]).sort();
    const before = where((await server.api('/schedule')).data);
    const { start_minute, end_minute, area } = option;
    const taken = await post(server, `/day/${option.day}/windows`, { start_minute, end_minute, area, source: 'option' });
    assert.equal(taken.data.schedule.issues.some((i) => i.task_id === created.task.id), false, 'the issue is gone');
    const window = taken.data.day.extra_windows.find((w) => w.start_minute === start_minute);
    const back = await server.api(`/day/${option.day}/windows/${window.id}`, { method: 'DELETE' });
    assert.equal(back.status, 200);
    assert.deepEqual(where(back.data.schedule), before, 'the plan before');
  });
});

// The twins of 'reading the plan writes nothing' and 'an idle server leaves the revision and the plan
// alone' with Flow speaking up on (the default): its passes write nudges and kv, never the plan.
describe('with Flow speaking up on', () => {
  const planTables = (dataDir) => {
    const { blocks, plans } = snapshot(dataDir);
    return { blocks, plans };
  };

  test('reading the plan writes nothing to the plan tables', async () => {
    const dataDir = tempDir();
    let server = await startServer({ ...pinnedClock(clock), TICK_MS: '200' }, { dataDir });
    try {
      await clearSeed(server);
      for (const title of ['One', 'Two', 'Three']) await post(server, '/tasks', { title, duration_minutes: 60 });
      const tomorrow = new Date(clock() + 24 * H).setUTCHours(12, 0, 0, 0);
      await post(server, '/events', { title: 'Lunch walk', start_ts: tomorrow, end_ts: tomorrow + 30 * MIN, repeat: { freq: 'daily', until: new Date(tomorrow + 5 * 24 * H).toISOString().slice(0, 10) } });
      await post(server, '/events', { title: 'Dentist', start_ts: tomorrow + 3 * H, end_ts: tomorrow + 4 * H });
      await waitFor(() => armed(dataDir), { what: 'a pass' });
      await server.stop();
      const before = planTables(dataDir);
      server = await startServer({ ...pinnedClock(clock) }, { dataDir });
      const reads = [];
      for (let i = 0; i < 20; i++) reads.push((await server.api('/schedule')).data);
      for (const r of reads) assert.deepEqual(r, reads[0]);
      await server.stop();
      assert.deepEqual(planTables(dataDir), before);
    } finally {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('an idle server leaves the plan alone', async () => {
    const dataDir = tempDir();
    const server = await startServer({ ...pinnedClock(clock), TICK_MS: '200' }, { dataDir });
    try {
      await clearSeed(server);
      await post(server, '/tasks', { title: 'Idle', duration_minutes: 60 });
      await waitFor(() => armed(dataDir), { what: 'a pass' });
      const { planId } = (await server.api('/schedule')).data;
      const before = planTables(dataDir);
      await new Promise((resolve) => { setTimeout(resolve, 5 * 200 + 100); });
      assert.equal((await server.api('/schedule')).data.planId, planId);
      assert.deepEqual(planTables(dataDir), before);
    } finally {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
