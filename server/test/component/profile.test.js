// Component: the operating profile over HTTP on a real server (TZ=UTC, the real clock). A new
// database has day shape on; work hours 08:00–20:00 and personal time 20:00–23:00 every day so the
// outcome does not depend on the day or hour the suite runs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from '../support/server.js';

const PASSWORD = 'profile-secret';
let server;
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end, enabled = true) => Object.fromEntries(WEEK.map((d) => [d, { enabled, start, end }]));
const MIN = 60 * 1000;

const get = (p) => server.api(p);
const post = (p, body) => server.api(p, { method: 'POST', body });
const put = (p, body) => server.api(p, { method: 'PUT', body });
const patch = (p, body) => server.api(p, { method: 'PATCH', body });
const del = (p) => server.api(p, { method: 'DELETE' });
const blocksOf = (schedule, id) => schedule.blocks.filter((b) => b.task_id === id);
const revision = async () => (await get('/revision')).data.revision;
/**
 * A task's blocks keep to the preferred length; only the block that finishes the task may pass it,
 * up to the maximum (180, the default): docs/SCHEDULING.md §8.2. Where that last block falls (and so
 * how long it is) depends on the hour the suite runs.
 */
function assertSessions(blocks, preferred) {
  const last = blocks.reduce((a, b) => (b.end_ts > a.end_ts ? b : a));
  for (const b of blocks) {
    const minutes = (b.end_ts - b.start_ts) / MIN;
    assert.ok(minutes <= (b === last ? 180 : preferred), `a block of ${minutes} minutes`);
  }
}

before(async () => {
  server = await startServer({ APP_PASSWORD: PASSWORD }, { dayShape: true });
  await clearSeed(server);
  assert.equal((await put('/settings', { workHours: every('08:00', '20:00'), personalHours: every('20:00', '23:00') })).status, 200);
});
after(() => server?.stop());

/** Put the profile back to its defaults, day shape on. */
async function reset() {
  const { data } = await get('/profile');
  const values = Object.fromEntries(Object.keys(data.values).map((k) => [k, null]));
  assert.equal((await put('/profile', { values })).status, 200);
}

test('the profile reads as the spec\'s defaults on a new server', async () => {
  const { status, data } = await get('/profile');
  assert.equal(status, 200);
  assert.equal(data.values.day_shape.value, true);
  assert.deepEqual(['focus.preferred_minutes', 'focus.min_minutes', 'focus.max_minutes', 'recovery.minutes', 'recovery.min_minutes', 'utilisation.percent']
    .map((k) => [data.values[k].value, data.values[k].source]), [[150, 'default'], [60, 'default'], [180, 'default'], [45, 'default'], [15, 'default'], [65, 'default']]);
  assert.ok(data.transitions.length > 0);
  assert.equal(typeof data.version, 'number');
});

test('changing the preferred session length changes the next plan', async () => {
  const { data: created } = await post('/tasks', { title: 'Book', duration_minutes: 480, min_chunk_minutes: 30 });
  const id = created.task.id;
  const { status, data } = await put('/profile', { values: { 'focus.preferred_minutes': 120, 'focus.min_minutes': 60 } });
  assert.equal(status, 200);
  assert.equal(data.values['focus.preferred_minutes'].value, 120);
  assert.equal(data.values['focus.preferred_minutes'].source, 'stated');
  const blocks = blocksOf(data.schedule, id);
  assert.ok(blocks.length >= 4);
  assertSessions(blocks, 120);
  await del(`/tasks/${id}`);
  await reset();
});

test('turning day shape on rebuilds the plan with sessions, breaks and a free night; off returns to the plain plan', async () => {
  await put('/profile', { values: { day_shape: false } });
  const { data: created } = await post('/tasks', { title: 'Thesis', duration_minutes: 600, min_chunk_minutes: 30 });
  const other = (await post('/tasks', { title: 'Pinned', duration_minutes: 60 })).data;
  const id = created.task.id;
  // Pin the other task's block where the plain plan put it.
  const pinnedBlock = blocksOf(other.schedule, other.task.id)[0];
  assert.equal((await patch(`/blocks/${pinnedBlock.id}`, { locked: true })).status, 200);
  const plain = (await get('/schedule')).data;
  assert.deepEqual(plain.shape.filter((r) => r.kind === 'recovery'), []);

  const on = await put('/profile', { values: { day_shape: true } });
  assert.equal(on.status, 200);
  assert.ok(on.data.schedule.shape.some((r) => r.kind === 'recovery'), 'breaks are planned');
  // Nothing between bedtime (23:30) and the end of the night (07:30), by the UTC clock of the test server.
  for (const b of on.data.schedule.blocks) {
    const startMinute = new Date(b.start_ts).getUTCHours() * 60 + new Date(b.start_ts).getUTCMinutes();
    assert.ok(startMinute >= 7 * 60 + 30 && startMinute < 23 * 60 + 30, `a block at ${new Date(b.start_ts).toISOString()}`);
  }
  const pinned = on.data.schedule.blocks.find((b) => b.id === pinnedBlock.id);
  assert.deepEqual([pinned.start_ts, pinned.end_ts, pinned.locked], [pinnedBlock.start_ts, pinnedBlock.end_ts, 1]);

  const off = await put('/profile', { values: { day_shape: false } });
  assert.deepEqual(off.data.schedule.shape.filter((r) => r.kind === 'recovery'), []);
  await del(`/tasks/${id}`);
  await del(`/tasks/${other.task.id}`);
  await reset();
});

test('a change that is not about shape keeps every block where it was', async () => {
  const { data: created } = await post('/tasks', { title: 'Essay', duration_minutes: 240 });
  const before = (await get('/schedule')).data.blocks;
  // Writing a value it already has changes nothing, so nothing is replanned from scratch.
  const { status, data } = await put('/profile', { values: { 'recovery.minutes': 45 } });
  assert.equal(status, 200);
  assert.deepEqual(data.schedule.blocks.map((b) => [b.id, b.start_ts, b.end_ts]), before.map((b) => [b.id, b.start_ts, b.end_ts]));
  await del(`/tasks/${created.task.id}`);
  await reset();
});

test('values that are out of range, crossed or unknown are refused with their field and nothing changes', async () => {
  const rev = await revision();
  const { data: profile } = await get('/profile');
  for (const [values, field] of [
    [{ 'focus.preferred_minutes': 20 }, 'focus.preferred_minutes'],
    [{ 'focus.preferred_minutes': 200, 'focus.max_minutes': 180 }, 'focus.preferred_minutes'],
    [{ 'focus.nap': 30 }, 'focus.nap'],
  ]) {
    const { status, data } = await put('/profile', { values });
    assert.equal(status, 400, JSON.stringify(values));
    assert.equal(data.code, 'invalid_request');
    assert.ok(data.fields[field], `${field} in ${JSON.stringify(data.fields)}`);
  }
  assert.equal((await put('/profile', { values: null })).status, 400);
  assert.equal((await put('/profile', { version: 'one' })).status, 400);
  assert.equal((await put('/profile', [])).status, 400);
  // A key the profile does not have, beside values and transitions (a value sent at the top level).
  const top = await put('/profile', { day_shape: true, values: {} });
  assert.deepEqual([top.status, top.data.code, top.data.fields], [400, 'invalid_request', { day_shape: 'unknown' }]);
  assert.equal(await revision(), rev);
  assert.deepEqual((await get('/profile')).data, profile);
});

test('a stale version is refused with the current profile; no version is accepted', async () => {
  const { data: profile } = await get('/profile');
  const stale = await put('/profile', { version: profile.version - 1, values: { 'recovery.minutes': 60 } });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, 'conflict');
  assert.deepEqual(stale.data.current, profile);
  const current = await put('/profile', { version: profile.version, values: { 'recovery.minutes': 60 } });
  assert.equal(current.status, 200);
  assert.equal(current.data.version, profile.version + 1);
  const free = await put('/profile', { values: { 'recovery.minutes': 30 } });
  assert.equal(free.status, 200);
  // null returns a key to its default.
  const back = await put('/profile', { values: { 'recovery.minutes': null } });
  assert.deepEqual([back.data.values['recovery.minutes'].value, back.data.values['recovery.minutes'].source], [45, 'default']);
});

test('a transition pair can be changed and the plan follows', async () => {
  const { status, data } = await put('/profile', { transitions: [{ from: 'admin', to: 'exercise', minutes: 40 }] });
  assert.equal(status, 200);
  assert.deepEqual(data.transitions.find((t) => t.from === 'admin' && t.to === 'exercise'), { from: 'admin', to: 'exercise', minutes: 40, source: 'stated' });
  assert.ok(Array.isArray(data.schedule.blocks));
  const removed = await put('/profile', { transitions: [{ from: 'admin', to: 'exercise', minutes: null }] });
  assert.equal(removed.data.transitions.some((t) => t.from === 'admin' && t.to === 'exercise' && t.source === 'stated'), false);
  assert.equal((await put('/profile', { transitions: [{ from: 'nap', to: 'admin', minutes: 5 }] })).status, 400);
});

test('the status names the profile version and whether day shape is on', async () => {
  const { data: profile } = await get('/profile');
  const { data } = await get('/status');
  assert.deepEqual(data.profile, { version: profile.version, day_shape: true });
});

test('the routes need a sign-in', async () => {
  for (const [method, p] of [['GET', '/profile'], ['PUT', '/profile']]) {
    const { status } = await server.api(p, { method, body: method === 'PUT' ? {} : undefined, auth: false });
    assert.equal(status, 401, `${method} ${p}`);
  }
});
