import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed, overlaps, waitFor } from './helpers.js';
import { parseICS } from '../../src/ics.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

let clock = runningFrom(MONDAY_9);

const H = 60 * 60 * 1000;
let server;

before(async () => {
  clock = runningFrom(MONDAY_9);
  server = await startServer({ ...pinnedClock(MONDAY_9), APP_PASSWORD: 'it-secret', CORS_ORIGINS: 'https://app.example.com' });
  await clearSeed(server);
});
after(() => server?.stop());

test('health is public and identifies a Flow server', async () => {
  const { status, data } = await server.api('/health', { auth: false });
  assert.equal(status, 200);
  assert.deepEqual(data, { app: 'flow-calendar', ok: true, authRequired: true });
});

test('signing in returns a token that unlocks the API', async () => {
  const ok = await server.api('/auth/login', { method: 'POST', body: { password: 'it-secret' }, auth: false });
  assert.equal(ok.status, 200);
  assert.notEqual(ok.data.token, 'it-secret', 'a session token, not the password');
  assert.equal((await server.api('/tasks', { headers: { 'x-auth-token': ok.data.token }, auth: false })).status, 200);
});

test('sign in, use the session, sign out', async () => {
  const { data } = await server.api('/auth/login', { method: 'POST', body: { password: 'it-secret' }, auth: false });
  const headers = { 'x-auth-token': data.token };
  assert.equal((await server.api('/tasks', { headers, auth: false })).status, 200);
  assert.equal((await server.api('/auth/logout', { method: 'POST', body: {}, headers, auth: false })).status, 200);
  assert.equal((await server.api('/tasks', { headers, auth: false })).status, 401);
});

test('CORS: the Android app and configured origins are allowed', async () => {
  const preflight = (origin) => fetch(`${server.url}/api/tasks`, {
    method: 'OPTIONS',
    headers: { Origin: origin, 'Access-Control-Request-Method': 'PATCH', 'Access-Control-Request-Headers': 'x-auth-token' },
  });
  for (const origin of ['https://localhost', 'capacitor://localhost', 'https://app.example.com']) {
    const res = await preflight(origin);
    assert.equal(res.status, 204, origin);
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
    assert.match(res.headers.get('access-control-allow-headers'), /x-auth-token/);
  }
});

test('creating a task schedules it into work hours', async () => {
  const { status, data } = await server.api('/tasks', {
    method: 'POST',
    body: { title: 'Write integration tests', duration_minutes: 90, min_chunk_minutes: 30, priority: 'high' },
  });
  assert.equal(status, 200);
  const blocks = data.schedule.blocks.filter((b) => b.task_id === data.task.id);
  assert.ok(blocks.length >= 1, 'task got at least one block');
  assert.equal(blocks.reduce((s, b) => s + (b.end_ts - b.start_ts), 0), 90 * 60 * 1000);
  for (const b of blocks) {
    const d = new Date(b.start_ts);
    assert.ok(d.getUTCDay() >= 1 && d.getUTCDay() <= 5, 'weekday');
    assert.ok(d.getUTCHours() >= 9 && new Date(b.end_ts - 1).getUTCHours() < 17, 'within 09–17');
  }
  // Persisted: the schedule endpoint agrees.
  const again = await server.api('/schedule');
  assert.equal(again.data.blocks.filter((b) => b.task_id === data.task.id).length, blocks.length);
});

test('events become busy time the scheduler works around', async () => {
  const { data: tasks } = await server.api('/tasks');
  const { data: sched } = await server.api('/schedule');
  const first = sched.blocks.sort((a, b) => a.start_ts - b.start_ts)[0];
  // Put a meeting right on top of the first planned block.
  const { data } = await server.api('/events', {
    method: 'POST',
    body: { title: 'Surprise meeting', start_ts: first.start_ts, end_ts: first.start_ts + 2 * H },
  });
  assert.ok(tasks.length > 0);
  for (const b of data.schedule.blocks) assert.equal(overlaps(b, data.event), false, 'no block overlaps the meeting');
  await server.api(`/events/${data.event.id}`, { method: 'DELETE' });
});

test('completing a task removes it from the schedule', async () => {
  const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Finish me', duration_minutes: 30 } });
  const { data } = await server.api(`/tasks/${created.task.id}`, { method: 'PATCH', body: { status: 'done' } });
  assert.equal(data.task.status, 'done');
  assert.ok(data.task.completed_at > 0);
  assert.equal(data.schedule.blocks.some((b) => b.task_id === created.task.id), false);
});

test('changing hours replans: no work hours → work tasks are at risk', async () => {
  const off = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: false, start: '09:00', end: '17:00' }]));
  const { data } = await server.api('/settings', { method: 'PUT', body: { workHours: off } });
  const { data: tasks } = await server.api('/tasks');
  const open = tasks.filter((t) => t.status !== 'done' && t.category === 'work');
  assert.ok(open.length > 0);
  for (const t of open) assert.equal(data.schedule.health[t.id].atRisk, true);
  // Restore defaults for later tests.
  const on = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, { enabled: true, start: '09:00', end: '17:00' }]));
  await server.api('/settings', { method: 'PUT', body: { workHours: { ...off, ...on } } });
});

test('published iCal feed contains the plan; rotating the secret gives a new working URL', async () => {
  const { data: info } = await server.api('/feed-info');
  const res = await fetch(`${server.url}/api/feed/${info.token}.ics`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/calendar/);
  const text = await res.text();
  const now = clock();
  const events = parseICS(text, now - 24 * H, now + 30 * 24 * H);
  assert.ok(events.some((e) => e.title === 'Write integration tests · Flow'));

  const { data: rotated } = await server.api('/feed-info/rotate', { method: 'POST' });
  assert.notEqual(rotated.token, info.token);
  assert.equal((await fetch(`${server.url}/api/feed/${rotated.token}.ics`)).status, 200);
});

test('notifications can be read and cleared', async () => {
  await server.api('/notifications/read', { method: 'POST' });
  const { data } = await server.api('/notifications');
  assert.ok(data.every((n) => n.read === 1));
  await server.api('/notifications', { method: 'DELETE' });
  assert.deepEqual((await server.api('/notifications')).data, []);
});

test('a meeting about to start is said once by the tick, in the old list and in the status', async () => {
  // This server's own clock, started with it.
  const clock = runningFrom(MONDAY_9);
  const quick = await startServer({ ...pinnedClock(MONDAY_9), APP_PASSWORD: 'it-secret', TICK_MS: '200' });
  try {
    await clearSeed(quick);
    const start = clock() + 4 * 60 * 1000;
    const { data: { event } } = await quick.api('/events', { method: 'POST', body: { title: 'Standup', start_ts: start, end_ts: start + H / 4 } });
    const said = await waitFor(async () => (await quick.api('/notifications')).data.find((n) => /Standup/.test(n.message)), { what: 'the meeting to be said' });
    assert.equal(said.read, 0);
    assert.equal(said.kind, 'info');
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal((await quick.api('/notifications')).data.filter((n) => /Standup/.test(n.message)).length, 1, 'said once');
    const { data: status } = await quick.api('/status');
    assert.ok(status.nudges.last_sent_at >= said.created_at);
    assert.equal(status.nudges.failed, 0);
    await quick.api(`/events/${event.id}`, { method: 'DELETE' });
  } finally {
    await quick.stop();
  }
});
