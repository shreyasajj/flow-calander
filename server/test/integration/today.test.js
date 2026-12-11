// Integration: what to do now and every deadline's latest start, through the API as a client uses
// it, on a real server end to end. Work hours are the whole day, so the answer does not depend on
// the hour the suite runs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from './helpers.js';

let server;
const MIN = 60 * 1000;
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end, enabled = true) => Object.fromEntries(WEEK.map((d) => [d, { enabled, start, end }]));

before(async () => {
  server = await startServer({ APP_PASSWORD: 'it-secret' });
  await clearSeed(server);
  assert.equal((await server.api('/settings', { method: 'PUT', body: { workHours: every('00:00', '24:00'), personalHours: every('06:00', '23:00', false) } })).status, 200);
});
after(() => server?.stop());

test('create a task due tomorrow, read today: it is protected, with a latest start, and it is the next action when its time comes', async () => {
  const due = Date.now() + 24 * 60 * MIN;
  const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Board pack', duration_minutes: 90, deadline_ts: due, deadline_kind: 'hard' } });
  const id = created.task.id;
  const { data: today } = await server.api('/today');
  const [o] = today.obligations;
  assert.deepEqual([o.id, o.state, o.deadline_kind], [id, 'protected', 'hard']);
  assert.ok(o.latest_start > Date.now() && o.latest_start <= due - 90 * MIN, 'a latest start before the deadline');
  assert.ok(o.recommended_start <= o.latest_start);
  // Its time is now: the plan put it first, and it is what to do.
  assert.deepEqual([today.next_action.kind, today.next_action.task_id], ['task', id]);
  const { data: list } = await server.api('/obligations');
  assert.deepEqual(list.obligations.map((x) => x.id), [id]);
  assert.equal(list.status, 'confirmed');
});

test('ask for two hours off, get a yes, and the plan is as it was', async () => {
  const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Tidy notes', duration_minutes: 60 } });
  const { data: plan } = await server.api('/schedule');
  const { data: rev } = await server.api('/revision');
  const { status, data } = await server.api('/freedom/check?minutes=120');
  assert.equal(status, 200);
  assert.equal(data.verdict, 'yes');
  assert.deepEqual(data.late, []);
  assert.ok(data.moved.every((m) => m.to_ts !== null), 'what moves goes somewhere');
  const { data: again } = await server.api('/schedule');
  assert.deepEqual([again.planId, again.blocks], [plan.planId, plan.blocks]);
  assert.equal((await server.api('/revision')).data.revision, rev.revision);
  await server.api(`/tasks/${created.task.id}`, { method: 'DELETE' });
});
