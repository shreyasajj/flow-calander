// Integration: a day off is planned around, through the API as a client uses it: no work today,
// work tomorrow, and back again when the day off is taken back.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from './helpers.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

let clock = runningFrom(MONDAY_9);

let server;
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end) => Object.fromEntries(WEEK.map((d) => [d, { enabled: true, start, end }]));

before(async () => {
  clock = runningFrom(MONDAY_9);
  server = await startServer({ ...pinnedClock(MONDAY_9), APP_PASSWORD: 'it-secret' });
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
    assert.ok(!plain.windows.some((w) => w.area === 'work' && w.end_ts - Math.max(w.start_ts, clock()) >= 90 * 60 * 1000), 'today had time left');
  }
  await server.api(`/tasks/${id}`, { method: 'DELETE' });
});

test('start the day, read the day, read the plan: today is planned from now', async () => {
  const MIN = 60 * 1000;
  const put = (p, body) => server.api(p, { method: 'PUT', body });
  const all = Object.fromEntries(WEEK.map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }]));
  assert.equal((await put('/settings', { workHours: all, personalHours: all })).status, 200);
  assert.equal((await put('/profile', { values: { day_shape: true } })).status, 200);
  const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Board pack', duration_minutes: 120 } });
  const { data: planned } = await server.api('/schedule');
  const started = await server.api('/day/start', { method: 'POST', body: { source: 'button' } });
  assert.equal(started.status, 200);
  assert.equal(started.data.already_started, false);
  const { data: day } = await server.api('/day?count=1');
  assert.equal(day.days[0].started_at, started.data.day.started_at);
  assert.equal(day.days[0].start_source, 'button');
  const { data: schedule } = await server.api('/schedule');
  const now = clock();
  for (const b of schedule.blocks) assert.ok(b.end_ts > now && b.start_ts >= now - 15 * MIN, 'a block before the start');
  assert.ok(schedule.blocks.some((b) => b.task_id === created.task.id));
  // The plan was made a moment ago and nothing of it began before now: the start's replan is an
  // ordinary one and keeps it.
  assert.equal(schedule.planId, planned.planId);
  // A second tap the same day is answered and changes nothing.
  const again = await server.api('/day/start', { method: 'POST', body: { source: 'widget' } });
  assert.deepEqual([again.status, again.data.already_started, again.data.schedule.planId], [200, true, schedule.planId]);
  await server.api(`/tasks/${created.task.id}`, { method: 'DELETE' });
});

test('fall behind, reset, read today, undo', async () => {
  const put = (p, body) => server.api(p, { method: 'PUT', body });
  const post = (p, body) => server.api(p, { method: 'POST', body });
  assert.equal((await put('/settings', { workHours: every('00:00', '24:00') })).status, 200);
  for (const t of (await server.api('/tasks')).data) await server.api(`/tasks/${t.id}`, { method: 'DELETE' });
  const first = (await post('/tasks', { title: 'Inbox zero', duration_minutes: 60, priority: 'high' })).data.task;
  const second = (await post('/tasks', { title: 'Budget', duration_minutes: 45 })).data.task;
  // The first is dropped: the second keeps its place behind the gap until the day is planned again.
  await server.api(`/tasks/${first.id}`, { method: 'DELETE' });
  const before = (await server.api('/schedule')).data;
  const { status, data } = await post('/day/reset', {});
  assert.equal(status, 200);
  if (!data.changed) return; // the last quarter hour of a day: nothing is left to plan today
  const today = (await server.api('/today')).data;
  // In the owner's sleep (the default night, run in UTC) Today says rest until it ends; the reset
  // still moved the second task, which is the first thing after it.
  if (today.next_action.kind === 'rest') assert.deepEqual([today.freedom.context, data.moved[0].task_id], ['sleep', second.id]);
  else assert.equal(today.next_action.task_id ?? today.current?.id, second.id);
  const { data: undone } = await post(`/journal/${data.journal.id}/undo`);
  const ahead = (blocks) => blocks.filter((b) => b.end_ts > clock()).map((b) => [b.id, b.start_ts, b.end_ts]);
  assert.deepEqual(ahead(undone.schedule.blocks), ahead(before.blocks));
});
