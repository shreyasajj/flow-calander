// Integration: what to do now and every deadline's latest start, through the API as a client uses
// it, on a real server end to end. Work hours are the whole day, so the answer does not depend on
// the hour the suite runs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from './helpers.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

let clock = runningFrom(MONDAY_9);

let server;
const MIN = 60 * 1000;
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end, enabled = true) => Object.fromEntries(WEEK.map((d) => [d, { enabled, start, end }]));

before(async () => {
  clock = runningFrom(MONDAY_9);
  server = await startServer({ ...pinnedClock(MONDAY_9), APP_PASSWORD: 'it-secret' });
  await clearSeed(server);
  assert.equal((await server.api('/settings', { method: 'PUT', body: { workHours: every('00:00', '24:00'), personalHours: every('06:00', '23:00', false) } })).status, 200);
});
after(() => server?.stop());

test('create a task due tomorrow, read today: it is protected, with a latest start, and it is the next action when its time comes', async () => {
  const due = clock() + 24 * 60 * MIN;
  const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Board pack', duration_minutes: 90, deadline_ts: due, deadline_kind: 'hard' } });
  const id = created.task.id;
  const { data: today } = await server.api('/today');
  const [o] = today.obligations;
  assert.deepEqual([o.id, o.state, o.deadline_kind], [id, 'protected', 'hard']);
  assert.ok(o.latest_start > clock() && o.latest_start <= due - 90 * MIN, 'a latest start before the deadline');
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

test('stop with a sentence, read today, start again: the sentence comes back (8a, S-16)', async () => {
  for (const t of (await server.api('/tasks')).data) await server.api(`/tasks/${t.id}`, { method: 'DELETE' });
  const { data: project } = await server.api('/projects', { method: 'POST', body: { name: 'Homelab' } });
  const { data: made } = await server.api('/tasks', { method: 'POST', body: { title: 'Reverse proxy', project_id: project.id, duration_minutes: 90, priority: 'asap' } });
  const id = made.task.id;
  assert.equal((await server.api('/focus/start', { method: 'POST', body: { task_id: id } })).status, 201);
  assert.equal((await server.api('/focus/stop', { method: 'POST', body: {} })).status, 200);
  const sentence = 'Got the containers building. Next time I need to check the reverse proxy configuration.';
  const { status, data: note } = await server.api('/checkpoints', { method: 'POST', body: { text: sentence } });
  assert.equal(status, 201);
  assert.equal(note.task_id, id, 'kept for the session that just stopped');
  // Right after a stop the task rests, so Today's next action may be something else; whenever it is
  // this task, it carries the note, and the resume of the task is the note.
  const { data: today } = await server.api('/today');
  if (today.next_action.task_id === id) assert.equal(today.next_action.resume.checkpoint_id, note.id);
  const { data: read } = await server.api(`/resume?task_id=${id}`);
  assert.equal(read.resume.next, 'Next time I need to check the reverse proxy configuration');
  const { data: again } = await server.api('/focus/start', { method: 'POST', body: { task_id: id } });
  assert.equal(again.resume.text, sentence.trim());
  assert.equal((await server.api('/today')).data.session.resume.checkpoint_id, note.id);
  await server.api('/focus/abandon', { method: 'POST', body: {} });
  await server.api(`/tasks/${id}`, { method: 'DELETE' });
  await server.api(`/projects/${project.id}`, { method: 'DELETE' });
});
