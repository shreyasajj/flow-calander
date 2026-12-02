// Buddy scheduling between two real, separate Flow instances.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from './helpers.js';

let alice;
let bob;
let bobOnAlice;
const SECRET = 'shared-buddy-secret-for-tests';

before(async () => {
  [alice, bob] = await Promise.all([startServer(), startServer()]);
  await Promise.all([clearSeed(alice), clearSeed(bob)]);
  await Promise.all([alice.api('/notifications', { method: 'DELETE' }), bob.api('/notifications', { method: 'DELETE' })]);
  ({ data: bobOnAlice } = await alice.api('/buddies', { method: 'POST', body: { name: 'Bob', url: bob.url, secret: SECRET } }));
  await bob.api('/buddies', { method: 'POST', body: { name: 'Alice', url: alice.url, secret: SECRET } });
});
after(() => Promise.all([alice?.stop(), bob?.stop()]));

test('a proposal that fits is booked on the buddy\'s calendar and both are notified', async () => {
  const { data } = await alice.api(`/buddies/${bobOnAlice.id}/propose`, {
    method: 'POST',
    body: { title: 'Review my PR', duration_minutes: 30, category: 'work' },
  });
  assert.equal(data.ok, true);
  assert.ok(data.scheduled_start > Date.now());

  const { data: bobTasks } = await bob.api('/tasks');
  const task = bobTasks.find((t) => t.title === 'Review my PR');
  assert.ok(task, 'task exists on Bob\'s instance');
  assert.match(task.description, /Requested by Alice/);
  const { data: bobSchedule } = await bob.api('/schedule');
  assert.ok(bobSchedule.blocks.some((b) => b.task_id === task.id));

  assert.match((await alice.api('/notifications')).data[0].message, /scheduled on Bob's calendar/);
  assert.match((await bob.api('/notifications')).data[0].message, /Alice added “Review my PR”/);
});

test('a proposal that cannot fit is rejected and both sides are told', async () => {
  const { data } = await alice.api(`/buddies/${bobOnAlice.id}/propose`, {
    method: 'POST',
    body: { title: 'Impossible', duration_minutes: 40 * 60, deadline_ts: Date.now() + 60 * 60 * 1000 },
  });
  assert.deepEqual(data, { ok: false, reason: 'their schedule has no room before the deadline' });
  assert.equal((await bob.api('/tasks')).data.some((t) => t.title === 'Impossible'), false, 'rolled back on Bob');
  assert.match((await alice.api('/notifications')).data[0].message, /Couldn't add “Impossible”/);
  assert.match((await bob.api('/notifications')).data[0].message, /tried to add “Impossible”/);
});

test('federation rejects unknown secrets', async () => {
  const res = await fetch(`${bob.url}/api/federation/propose`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-flow-secret': 'wrong' },
    body: JSON.stringify({ title: 'Spam' }),
  });
  assert.equal(res.status, 401);
});

test('an unreachable buddy is reported, not thrown', async () => {
  const { data: ghost } = await alice.api('/buddies', { method: 'POST', body: { name: 'Ghost', url: 'http://127.0.0.1:9', secret: 'x' } });
  const { data } = await alice.api(`/buddies/${ghost.id}/propose`, { method: 'POST', body: { title: 'Hello?' } });
  assert.deepEqual(data, { ok: false, reason: 'unreachable' });
});
