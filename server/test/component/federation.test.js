// Component: buddy scheduling. Outgoing proposals go to a fake buddy instance;
// incoming ones are posted straight to this server. Two real instances talking
// to each other is covered by test/integration/federation.test.js.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed } from '../support/server.js';
import { startFake, UNREACHABLE } from '../support/fakes.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const SECRET = 'component-buddy-secret';
const H = 60 * 60 * 1000;
let server;
let buddyFake;
let buddy;

before(async () => {
  buddyFake = await startFake();
  server = await startServer(pinnedClock(clock));
  await clearSeed(server);
  ({ data: buddy } = await server.api('/buddies', { method: 'POST', body: { name: 'Sam', url: `${buddyFake.url}/`, secret: SECRET } }));
});
after(async () => {
  await server?.stop();
  await buddyFake?.stop();
});
beforeEach(async () => {
  buddyFake.reset();
  await server.api('/notifications', { method: 'DELETE' });
});

const propose = (id, body) => server.api(`/buddies/${id}/propose`, { method: 'POST', body });
const incoming = (body, secret = SECRET) => fetch(`${server.url}/api/federation/propose`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(secret ? { 'x-flow-secret': secret } : {}) },
  body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, data: await r.json() }));
const lastNotification = async () => (await server.api('/notifications')).data[0];
const taskTitled = async (title) => (await server.api('/tasks')).data.find((t) => t.title === title);

describe('happy paths', () => {
  test('adding a buddy without a secret generates one', async () => {
    const { data } = await server.api('/buddies', { method: 'POST', body: { name: ' Kim ', url: 'https://flow.kim.example/' } });
    assert.equal(data.name, 'Kim');
    assert.equal(data.url, 'https://flow.kim.example');
    assert.ok(data.secret.length >= 16);
    await server.api(`/buddies/${data.id}`, { method: 'DELETE' });
  });

  test('a proposal is sent with the shared secret, and acceptance is reported', async () => {
    const start = clock() + 2 * H;
    buddyFake.on('POST /api/federation/propose', { json: { ok: true, scheduled_start: start } });
    const { data } = await propose(buddy.id, { title: ' Review my PR ', duration_minutes: 45, priority: 'high' });
    assert.deepEqual(data, { ok: true, scheduled_start: start });
    const sent = buddyFake.calls[0];
    assert.equal(sent.headers['x-flow-secret'], SECRET);
    assert.deepEqual(sent.json, { title: 'Review my PR', description: '', duration_minutes: 45, priority: 'high', deadline_ts: null, category: 'work' });
    const n = await lastNotification();
    assert.equal(n.kind, 'success');
    assert.match(n.message, /“Review my PR” was scheduled on Sam's calendar/);
  });

  test('an incoming proposal with the right secret is planned and announced', async () => {
    const { status, data } = await incoming({ title: 'Pair on bug', description: 'the login one', duration_minutes: 30, category: 'work' });
    assert.equal(status, 200);
    assert.equal(data.ok, true);
    assert.ok(data.scheduled_start > clock());
    const task = await taskTitled('Pair on bug');
    assert.equal(task.description, 'the login one\n(Requested by Sam)');
    assert.ok((await server.api('/schedule')).data.blocks.some((b) => b.task_id === task.id));
    assert.match((await lastNotification()).message, /Sam added “Pair on bug” to your schedule/);
    await server.api(`/tasks/${task.id}`, { method: 'DELETE' });
  });
});

describe('unhappy paths', () => {
  test('when the buddy has no room, the reason is shown and you are notified', async () => {
    buddyFake.on('POST /api/federation/propose', { json: { ok: false, reason: 'no_room' } });
    const { data } = await propose(buddy.id, { title: 'Impossible', deadline_ts: clock() + H });
    assert.deepEqual(data, { ok: false, reason: 'their schedule has no room before the deadline' });
    const n = await lastNotification();
    assert.equal(n.kind, 'error');
    assert.match(n.message, /Couldn't add “Impossible” to Sam's calendar/);
  });

  test('a buddy that rejects our secret or errors is reported with its answer', async () => {
    buddyFake.on('POST /api/federation/propose', { status: 401, json: { ok: false, error: 'Unknown buddy secret' } });
    assert.deepEqual((await propose(buddy.id, { title: 'Hi' })).data, { ok: false, reason: 'Unknown buddy secret' });
    buddyFake.on('POST /api/federation/propose', { status: 502, body: '<html>Bad gateway</html>' });
    assert.deepEqual((await propose(buddy.id, { title: 'Hi' })).data, { ok: false, reason: 'their instance responded 502' });
  });

  test('an unreachable buddy is reported, not thrown', async () => {
    const { data: ghost } = await server.api('/buddies', { method: 'POST', body: { name: 'Ghost', url: UNREACHABLE, secret: 'x' } });
    assert.deepEqual((await propose(ghost.id, { title: 'Hello?' })).data, { ok: false, reason: 'unreachable' });
    assert.match((await lastNotification()).message, /Couldn't reach Ghost's Flow instance/);
    await server.api(`/buddies/${ghost.id}`, { method: 'DELETE' });
  });

  test('proposals need a known buddy and a title', async () => {
    assert.equal((await propose('nope', { title: 'x' })).status, 404);
    assert.equal((await propose(buddy.id, { title: '  ' })).status, 400);
    assert.equal(buddyFake.calls.length, 0, 'nothing was sent');
  });

  test('a buddy needs a name and a URL', async () => {
    assert.equal((await server.api('/buddies', { method: 'POST', body: { name: 'x' } })).status, 400);
    assert.equal((await server.api('/buddies', { method: 'POST', body: { url: 'https://x' } })).status, 400);
  });

  test('incoming proposals without the right secret are 401 and change nothing', async () => {
    const before = (await server.api('/tasks')).data.length;
    for (const secret of [null, 'wrong', '']) {
      const res = await incoming({ title: 'Spam' }, secret);
      assert.equal(res.status, 401);
      assert.equal(res.data.ok, false);
    }
    assert.equal((await server.api('/tasks')).data.length, before);
  });

  test('an invalid incoming proposal is a 400', async () => {
    assert.equal((await incoming({ description: 'no title' })).status, 400);
    assert.equal((await incoming({ title: 'x', priority: 'yesterday' })).status, 400);
    assert.equal(await taskTitled('x'), undefined);
  });

  test('an incoming task that cannot fit before its deadline is rolled back', async () => {
    const { data } = await incoming({ title: 'Way too big', duration_minutes: 40 * 60, deadline_ts: clock() + H });
    assert.deepEqual(data, { ok: false, reason: 'no_room' });
    assert.equal(await taskTitled('Way too big'), undefined);
    assert.match((await lastNotification()).message, /Sam tried to add “Way too big” but it couldn't fit/);
  });

  test('a refused proposal leaves the plan exactly as it was', async () => {
    await server.api('/tasks', { method: 'POST', body: { title: 'Already planned', duration_minutes: 60 } });
    const before = (await server.api('/schedule')).data;
    const { data } = await incoming({ title: 'Cannot fit', duration_minutes: 40 * 60, deadline_ts: clock() + H });
    assert.deepEqual(data, { ok: false, reason: 'no_room' });
    const after = (await server.api('/schedule')).data;
    assert.equal(after.planId, before.planId, 'no plan was stored');
    assert.deepEqual(after, before);
    const planned = (await server.api('/tasks')).data.find((t) => t.title === 'Already planned');
    await server.api(`/tasks/${planned.id}`, { method: 'DELETE' });
  });
});

describe('secrets', () => {
  test('the secret is returned when the buddy is created', async () => {
    const { status, data } = await server.api('/buddies', { method: 'POST', body: { name: 'Lee', url: 'https://flow.lee.example', secret: ' lee-shared-secret ' } });
    assert.equal(status, 200);
    assert.equal(data.secret, 'lee-shared-secret');
    await server.api(`/buddies/${data.id}`, { method: 'DELETE' });
  });

  test('listing buddies never returns a secret', async () => {
    const { data: lee } = await server.api('/buddies', { method: 'POST', body: { name: 'Lee', url: 'https://flow.lee.example' } });
    const { data } = await server.api('/buddies');
    for (const b of data) assert.deepEqual(Object.keys(b).sort(), ['created_at', 'id', 'name', 'url']);
    const text = JSON.stringify(data);
    assert.ok(!text.includes(SECRET));
    assert.ok(!text.includes(lee.secret));
    await server.api(`/buddies/${lee.id}`, { method: 'DELETE' });
  });

  test('a secret of another length is refused like any wrong one', async () => {
    const before = (await server.api('/tasks')).data.length;
    for (const secret of [SECRET.slice(0, -1), `${SECRET}x`, SECRET.toUpperCase(), 'x'.repeat(5000)]) {
      const res = await incoming({ title: 'Spam' }, secret);
      assert.equal(res.status, 401, secret.slice(0, 30));
      assert.deepEqual(res.data, { ok: false, error: 'Unknown buddy secret' });
    }
    assert.equal((await server.api('/tasks')).data.length, before);
  });

  test('with several buddies, each secret finds its own buddy', async () => {
    const { data: lee } = await server.api('/buddies', { method: 'POST', body: { name: 'Lee', url: 'https://flow.lee.example', secret: 'lee-secret' } });
    const { data } = await incoming({ title: 'From Lee' }, 'lee-secret');
    assert.equal(data.ok, true);
    assert.match((await taskTitled('From Lee')).description, /Requested by Lee/);
    assert.equal((await incoming({ title: 'From Sam' })).data.ok, true);
    assert.match((await taskTitled('From Sam')).description, /Requested by Sam/);
    await server.api(`/buddies/${lee.id}`, { method: 'DELETE' });
  });
});

describe('edge cases', () => {
  test('buddies are listed in the order they were added', async () => {
    const { data: kim } = await server.api('/buddies', { method: 'POST', body: { name: 'Kim', url: 'https://flow.kim.example' } });
    assert.deepEqual((await server.api('/buddies')).data.map((b) => b.name), ['Sam', 'Kim']);
    await server.api(`/buddies/${kim.id}`, { method: 'DELETE' });
  });

  test('an accepted proposal without a start time is reported without one', async () => {
    buddyFake.on('POST /api/federation/propose', { json: { ok: true } });
    assert.deepEqual((await propose(buddy.id, { title: 'Sometime' })).data, { ok: true, scheduled_start: null });
    assert.equal((await lastNotification()).message, "“Sometime” was scheduled on Sam's calendar.");
  });

  test('a proposal without a body is a 400', async () => {
    const res = await fetch(`${server.url}/api/buddies/${buddy.id}/propose`, { method: 'POST' });
    assert.equal(res.status, 400);
    assert.equal(buddyFake.calls.length, 0);
  });

  test('an incoming task too big for the planning horizon is rolled back', async () => {
    const { data } = await incoming({ title: 'Read every book', duration_minutes: 1000 * 60 });
    assert.deepEqual(data, { ok: false, reason: 'no_room' });
    assert.equal(await taskTitled('Read every book'), undefined);
    assert.equal((await lastNotification()).message, "Sam tried to add “Read every book” but it couldn't fit in your schedule.");
  });

  test('a task added whose plan cannot be stored at once is still answered as added', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-buddy-'));
    const own = await startServer({ ...pinnedClock(clock) }, { dataDir });
    try {
      await clearSeed(own);
      await own.api('/buddies', { method: 'POST', body: { name: 'Sam', url: buddyFake.url, secret: SECRET } });
      // Beside the server: storing a plan fails for a moment (the check before the task is kept plans in memory only).
      const side = new Database(path.join(dataDir, 'flow.db'));
      side.exec("CREATE TRIGGER no_plan BEFORE INSERT ON plans BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      const r = await fetch(`${own.url}/api/federation/propose`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-flow-secret': SECRET }, body: JSON.stringify({ title: 'Kept anyway', duration_minutes: 30 }) });
      side.exec('DROP TRIGGER no_plan');
      side.close();
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { ok: true, scheduled_start: null });
      assert.ok((await own.api('/tasks')).data.some((t) => t.title === 'Kept anyway'));
    } finally {
      await own.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
