// Integration: the stored plan end to end on a real server — happy path only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from './helpers.js';

const H = 60 * 60 * 1000;
const everyDay = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '00:00', end: '23:59' }]));
let server;

before(async () => {
  server = await startServer({ APP_PASSWORD: 'it-secret' });
  await clearSeed(server);
  await server.api('/settings', { method: 'PUT', body: { workHours: everyDay, personalHours: everyDay } });
});
after(() => server?.stop());

test('the plan holds still: read twice, add a task, the next two hours do not move', async () => {
  for (const title of ['Draft the proposal', 'Answer email']) {
    await server.api('/tasks', { method: 'POST', body: { title, duration_minutes: 45 } });
  }
  const first = (await server.api('/schedule')).data;
  assert.deepEqual((await server.api('/schedule')).data, first);
  const soon = first.blocks.filter((b) => b.start_ts < Date.now() + 2 * H);
  assert.ok(soon.length >= 1);
  const { data } = await server.api('/tasks', { method: 'POST', body: { title: 'Urgent call', duration_minutes: 30, priority: 'asap' } });
  for (const b of soon) assert.deepEqual(data.schedule.blocks.find((x) => x.id === b.id), b);
  assert.ok(data.schedule.blocks.some((b) => b.task_id === data.task.id));
});

test('a hard deadline that cannot be met is reported with a reason', async () => {
  const quarter = Math.ceil(Date.now() / (15 * 60 * 1000)) * 15 * 60 * 1000;
  // The deadline is two hours away and the work takes five: three hours do not fit.
  const { data } = await server.api('/tasks', { method: 'POST', body: { title: 'Grant application', duration_minutes: 300, deadline_ts: quarter + 2 * H, deadline_kind: 'hard' } });
  assert.equal(data.task.deadline_kind, 'hard');
  const issue = data.schedule.issues.find((i) => i.task_id === data.task.id);
  assert.equal(issue.kind, 'hard_deadline_miss');
  assert.ok(issue.shortfall_minutes >= 180);
  assert.ok(issue.because.length >= 1);
  assert.equal(data.schedule.health[data.task.id].atRisk, true);
  assert.deepEqual((await server.api('/schedule')).data.issues, data.schedule.issues);
  await server.api(`/tasks/${data.task.id}`, { method: 'DELETE' });
});

test('two devices, one task: the second is told', async () => {
  const { data } = await server.api('/tasks', { method: 'POST', body: { title: 'Shared list', duration_minutes: 30 } });
  const first = await server.api(`/tasks/${data.task.id}`, { method: 'PATCH', body: { title: 'Shared list (phone)', version: data.task.version } });
  assert.equal(first.status, 200);
  const second = await server.api(`/tasks/${data.task.id}`, { method: 'PATCH', body: { title: 'Shared list (laptop)', version: data.task.version } });
  assert.equal(second.status, 409);
  assert.equal(second.data.code, 'conflict');
  assert.equal(second.data.current.title, 'Shared list (phone)');
  const again = await server.api(`/tasks/${data.task.id}`, { method: 'PATCH', body: { title: 'Shared list (laptop)', version: second.data.current.version } });
  assert.equal(again.status, 200);
  await server.api(`/tasks/${data.task.id}`, { method: 'DELETE' });
});

test('pin a block, add a task, the pin holds', async () => {
  const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Pinned work', duration_minutes: 60 } });
  const block = created.schedule.blocks.find((b) => b.task_id === created.task.id);
  const { status, data } = await server.api(`/blocks/${block.id}`, { method: 'PATCH', body: { locked: true } });
  assert.equal(status, 200);
  assert.equal(data.block.locked, 1);
  const { data: other } = await server.api('/tasks', { method: 'POST', body: { title: 'Urgent and unrelated', duration_minutes: 120, priority: 'asap' } });
  assert.deepEqual(other.schedule.blocks.find((b) => b.id === block.id), { ...block, locked: 1 });
  const fresh = await server.api('/schedule/replan', { method: 'POST', body: { fresh: true } });
  assert.deepEqual(fresh.data.schedule.blocks.find((b) => b.id === block.id), { ...block, locked: 1 }, 'even a fresh replan leaves it');
  for (const id of [created.task.id, other.task.id]) await server.api(`/tasks/${id}`, { method: 'DELETE' });
});
