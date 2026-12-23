// Integration: S-04 end to end — an appointment across town is created with its way there and
// back, and nothing is planned inside them; an errand carries its own way there and back.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed, overlaps } from './helpers.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

let clock = runningFrom(MONDAY_9);

const MIN = 60 * 1000;
const H = 60 * MIN;
let server;
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end) => Object.fromEntries(WEEK.map((d) => [d, { enabled: true, start, end }]));

before(async () => {
  clock = runningFrom(MONDAY_9);
  server = await startServer({ ...pinnedClock(MONDAY_9), APP_PASSWORD: 'it-secret' });
  await clearSeed(server);
});
after(() => server?.stop());

test('S-04 end to end: create the appointment with buffers, read the plan, nothing is inside them', async () => {
  const post = (p, body) => server.api(p, { method: 'POST', body });
  assert.equal((await server.api('/settings', { method: 'PUT', body: { workHours: every('00:00', '23:59'), personalHours: every('00:00', '23:59') } })).status, 200);
  const start = Math.ceil((clock() + 4 * H) / H) * H;
  const { data: created } = await post('/events', { title: 'Dentist', start_ts: start, end_ts: start + H, travel_before_minutes: 45, travel_after_minutes: 30 });
  assert.deepEqual([created.event.travel_before_minutes, created.event.travel_after_minutes], [45, 30]);
  const { data: work } = await post('/tasks', { title: 'Backlog', duration_minutes: 720, min_chunk_minutes: 15 });
  const { data: errand } = await post('/tasks', { title: 'Post office', category: 'personal', duration_minutes: 30, travel_before_minutes: 15, travel_after_minutes: 15 });
  assert.deepEqual([errand.task.travel_before_minutes, errand.task.travel_after_minutes], [15, 15]);
  assert.equal((await post('/tasks', { title: 'Bad', travel_before_minutes: 241 })).status, 400);

  const { data: schedule } = await server.api('/schedule');
  const way = { start_ts: start - 45 * MIN, end_ts: start + H + 30 * MIN };
  for (const b of schedule.blocks) assert.ok(!overlaps(b, way), `${b.task_id} at ${new Date(b.start_ts).toISOString()} is on the way`);
  assert.ok(schedule.blocks.some((b) => b.task_id === work.task.id && b.start_ts === way.end_ts), 'work again when the way back ends');
  const rows = schedule.shape;
  assert.deepEqual(rows.filter((r) => r.event_id === created.event.id).map((r) => [r.start_ts, r.end_ts]), [[way.start_ts, start], [start + H, way.end_ts]]);
  const [trip] = schedule.blocks.filter((b) => b.task_id === errand.task.id);
  assert.deepEqual(rows.filter((r) => r.task_id === errand.task.id).map((r) => [r.start_ts, r.end_ts]), [[trip.start_ts - 15 * MIN, trip.start_ts], [trip.end_ts, trip.end_ts + 15 * MIN]]);
  for (const r of rows) for (const b of schedule.blocks) assert.ok(!overlaps(r, b), 'no block in a travel row');
});
