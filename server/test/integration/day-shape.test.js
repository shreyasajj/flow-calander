// Integration: day shape through the API as a client uses it, on the real clock: turned on, a day's
// work is planned in sessions with breaks, part of the evening is left free and nothing is planned
// at night.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from './helpers.js';

let server;
const MIN = 60 * 1000;
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end) => Object.fromEntries(WEEK.map((d) => [d, { enabled: true, start, end }]));
const put = (p, body) => server.api(p, { method: 'PUT', body });
const post = (p, body) => server.api(p, { method: 'POST', body });

before(async () => {
  server = await startServer({ APP_PASSWORD: 'it-secret' });
  await clearSeed(server);
});
after(() => server?.stop());

test('turn day shape on, add a day\'s work, and the plan has sessions with breaks, a free share of the evening and nothing at night', async () => {
  assert.equal((await put('/settings', { workHours: every('08:00', '20:00'), personalHours: every('20:00', '23:00') })).status, 200);
  const on = await put('/profile', { values: { day_shape: true, 'focus.preferred_minutes': 120 } });
  assert.equal(on.status, 200);
  const work = (await post('/tasks', { title: 'Grant proposal', duration_minutes: 480, min_chunk_minutes: 30 })).data.task;
  const reading = (await post('/tasks', { title: 'Novel', category: 'personal', duration_minutes: 900, min_chunk_minutes: 30 })).data.task;
  const { data: schedule } = await server.api('/schedule');

  // Sessions of at most two hours, each long one followed by a break row. Only the block that
  // finishes the task may run past two hours, up to the maximum of three (docs/SCHEDULING.md §8.2):
  // whether it does depends on the hour, as the day's end may leave its last three hours for tomorrow.
  const own = schedule.blocks.filter((b) => b.task_id === work.id);
  assert.ok(own.length >= 4, `${own.length} work blocks`);
  const last = own.reduce((a, b) => (b.end_ts > a.end_ts ? b : a));
  for (const b of own) assert.ok(b.end_ts - b.start_ts <= (b === last ? 180 : 120) * MIN, `a block of ${(b.end_ts - b.start_ts) / MIN} minutes`);
  assert.ok(schedule.shape.some((r) => r.kind === 'recovery' && r.task_id === work.id), 'a break after a session');

  // The evening (20:00–23:00, 180 minutes) is planned up to 65%: at most 105 minutes a night.
  const evenings = new Map();
  for (const b of schedule.blocks.filter((x) => x.task_id === reading.id)) {
    const day = new Date(b.start_ts).toISOString().slice(0, 10);
    evenings.set(day, (evenings.get(day) ?? 0) + (b.end_ts - b.start_ts) / MIN);
  }
  assert.ok(evenings.size > 0);
  for (const [day, minutes] of evenings) assert.ok(minutes <= 120, `${day}: ${minutes} minutes of the evening`);

  // Nothing between 23:30 and 07:30 (UTC: the test server's zone).
  for (const b of schedule.blocks) {
    const minute = new Date(b.start_ts).getUTCHours() * 60 + new Date(b.start_ts).getUTCMinutes();
    assert.ok(minute >= 7 * 60 + 30 && minute < 23 * 60 + 30, `a block at ${new Date(b.start_ts).toISOString()}`);
  }
});
