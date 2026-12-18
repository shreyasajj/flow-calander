// Buddy scheduling between two real, separate Flow instances.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from './helpers.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

let clock = runningFrom(MONDAY_9);

let alice;
let bob;
let bobOnAlice;
const SECRET = 'shared-buddy-secret-for-tests';

before(async () => {
  clock = runningFrom(MONDAY_9);
  [alice, bob] = await Promise.all([startServer(pinnedClock(MONDAY_9)), startServer(pinnedClock(MONDAY_9))]);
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
  assert.ok(data.scheduled_start > clock());

  const { data: bobTasks } = await bob.api('/tasks');
  const task = bobTasks.find((t) => t.title === 'Review my PR');
  assert.ok(task, 'task exists on Bob\'s instance');
  assert.match(task.description, /Requested by Alice/);
  const { data: bobSchedule } = await bob.api('/schedule');
  assert.ok(bobSchedule.blocks.some((b) => b.task_id === task.id));

  assert.match((await alice.api('/notifications')).data[0].message, /scheduled on Bob's calendar/);
  assert.match((await bob.api('/notifications')).data[0].message, /Alice added “Review my PR”/);
});
