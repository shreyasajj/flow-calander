// Integration: a day off is planned around, through the API as a client uses it: no work today,
// work tomorrow, and back again when the day off is taken back.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from './helpers.js';

let server;
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end) => Object.fromEntries(WEEK.map((d) => [d, { enabled: true, start, end }]));

before(async () => {
  server = await startServer({ APP_PASSWORD: 'it-secret' });
  await clearSeed(server);
});
after(() => server?.stop());

test('a day off is planned around: no work today, work tomorrow, and back again', async () => {
  const put = (p, body) => server.api(p, { method: 'PUT', body });
  assert.equal((await put('/settings', { workHours: every('08:00', '20:00') })).status, 200);
  const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Quarterly numbers', duration_minutes: 90 } });
  const id = created.task.id;
  const { data: described } = await server.api('/day?count=2');
  const [today, tomorrow] = described.days;
  assert.equal(today.day, described.today);

  const off = await put(`/day/${today.day}/profile`, { day_profile_id: 'day_off' });
  assert.equal(off.status, 200);
  const { data: schedule } = await server.api('/schedule');
  const own = schedule.blocks.filter((b) => b.task_id === id);
  assert.ok(own.length > 0, 'still planned');
  assert.ok(own.every((b) => b.start_ts >= tomorrow.from), 'not today');
  assert.equal((await server.api(`/day?day=${today.day}`)).data.days[0].profile.id, 'day_off');

  assert.equal((await put(`/day/${today.day}/profile`, { day_profile_id: null })).status, 200);
  const { data: again } = await server.api('/schedule');
  const first = again.blocks.filter((b) => b.task_id === id)[0];
  // Back to the usual week: today's work time is offered again. Planned today inside a work
  // window, or tomorrow only when today has no 90 minutes of work time left.
  const plain = (await server.api(`/day?day=${today.day}`)).data.days[0];
  assert.equal(plain.profile.id, 'usual');
  if (first.start_ts < tomorrow.from) {
    assert.ok(plain.windows.some((w) => w.area === 'work' && w.start_ts <= first.start_ts && first.end_ts <= w.end_ts), 'today, in work hours');
  } else {
    assert.ok(!plain.windows.some((w) => w.area === 'work' && w.end_ts - Math.max(w.start_ts, Date.now()) >= 90 * 60 * 1000), 'today had time left');
  }
  await server.api(`/tasks/${id}`, { method: 'DELETE' });
});
