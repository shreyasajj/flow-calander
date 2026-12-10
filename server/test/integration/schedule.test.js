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
