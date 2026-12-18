// Component: Flow plans in your time zone, and follows you when it changes.
// The server process starts with TZ=UTC; settings switch it at runtime.
import { describe, test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, clearSeed } from '../support/server.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const H = 60 * 60 * 1000;
const DAY = 24 * H;
let server;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-tz-'));

const put = (body) => server.api('/settings', { method: 'PUT', body });
const post = (p, body) => server.api(p, { method: 'POST', body });
const del = (p) => server.api(p, { method: 'DELETE' });
/** Hour of day of `ts` in `tz`. */
const hourIn = (ts, tz) => Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(ts));
const today = () => { const d = new Date(clock()); d.setUTCHours(0, 0, 0, 0); return d.getTime(); };
const everyDay = (start, end) => Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start, end }]));

before(async () => {
  server = await startServer({ ...pinnedClock(clock) }, { dataDir });
  await clearSeed(server);
  await put({ workHours: everyDay('09:00', '17:00') });
});
after(async () => {
  await server?.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
afterEach(() => put({ timeZone: 'UTC', autoTimeZone: true }));

describe('time zone', () => {
  test('starts as the server\'s zone, following the device by default', async () => {
    const { data } = await server.api('/settings');
    assert.equal(data.timeZone, 'UTC');
    assert.equal(data.autoTimeZone, true);
  });

  test('work hours are local to the chosen zone', async () => {
    const { status } = await put({ timeZone: 'Asia/Tokyo' });
    assert.equal(status, 200);
    const { data } = await post('/tasks', { title: 'Deep work', duration_minutes: 120 });
    assert.ok(data.schedule.blocks.length > 0);
    for (const b of data.schedule.blocks) {
      const start = hourIn(b.start_ts, 'Asia/Tokyo');
      assert.ok(start >= 9 && start < 17, `block starts at ${start}:00 Tokyo time`);
    }
    await del(`/tasks/${data.task.id}`);
  });

  test('after a zone change the windows are the same local hours in the new zone', async () => {
    // The usual week holds local minutes: a new zone reads them on its own clock, and nothing is rewritten.
    await put({ personalHours: everyDay('20:00', '23:00') });
    const before = (await server.api('/settings')).data;
    assert.equal((await put({ timeZone: 'Pacific/Auckland' })).status, 200);
    const after = (await server.api('/settings')).data;
    assert.deepEqual(after.workHours, before.workHours);
    assert.deepEqual(after.personalHours, before.personalHours);
    const { data } = await post('/tasks', { title: 'Evening', category: 'personal', duration_minutes: 120 });
    const own = data.schedule.blocks.filter((b) => b.task_id === data.task.id);
    assert.ok(own.length > 0);
    for (const b of own) {
      const start = hourIn(b.start_ts, 'Pacific/Auckland');
      assert.ok(start >= 20 && start < 23, `block starts at ${start}:00 Auckland time`);
    }
    await del(`/tasks/${data.task.id}`);
    await put({ personalHours: everyDay('17:30', '21:30') });
  });

  test('repeating events keep their local time in the new zone; one-off events keep their moment', async () => {
    const start = today() + DAY + 7 * H; // tomorrow 07:00 UTC
    const { data: gym } = await post('/events', { title: 'Gym', start_ts: start, end_ts: start + H, repeat: { freq: 'daily' }, fixed: true });
    const { data: call } = await post('/events', { title: 'Call', start_ts: start + 6 * H, end_ts: start + 7 * H });
    await put({ timeZone: 'America/New_York' });
    const events = (await server.api('/events')).data;
    const future = events.filter((e) => e.series_id === gym.event.series_id && e.start_ts > clock());
    assert.ok(future.length >= 89);
    assert.ok(future.every((e) => hourIn(e.start_ts, 'America/New_York') === 7), 'gym is still at 7 AM, now New York time');
    assert.equal(events.find((e) => e.id === call.event.id).start_ts, start + 6 * H);
    await del(`/events/${future[0].id}?scope=series`);
    await del(`/events/${call.event.id}`);
  });

  test('following the device can be switched off; saving other settings keeps both', async () => {
    await put({ autoTimeZone: false, timeZone: 'Europe/London' });
    await put({ horizonDays: 14 });
    const { data } = await server.api('/settings');
    assert.equal(data.autoTimeZone, false);
    assert.equal(data.timeZone, 'Europe/London');
  });

  test('an unknown zone is a 400 and changes nothing', async () => {
    const { status, data } = await put({ timeZone: 'Mars/Olympus' });
    assert.equal(status, 400);
    assert.equal(data.error, 'Unknown time zone: Mars/Olympus');
    assert.equal((await server.api('/settings')).data.timeZone, 'UTC');
  });

  test('the zone is kept across restarts', async () => {
    await put({ timeZone: 'Asia/Tokyo' });
    await server.stop();
    server = await startServer({ ...pinnedClock(clock) }, { dataDir });
    const { data } = await post('/tasks', { title: 'After restart', duration_minutes: 60 });
    const start = hourIn(data.schedule.blocks[0].start_ts, 'Asia/Tokyo');
    assert.ok(start >= 9 && start < 17, `block starts at ${start}:00 Tokyo time`);
    await del(`/tasks/${data.task.id}`);
  });

  test('without TZ set, the server starts in its machine\'s zone', async () => {
    const bare = await startServer({ ...pinnedClock(clock), TZ: '' });
    try {
      const { data } = await bare.api('/settings');
      assert.equal(typeof data.timeZone, 'string');
      assert.ok(new Intl.DateTimeFormat('en-US', { timeZone: data.timeZone }), 'a real zone');
    } finally {
      await bare.stop();
    }
  });

  test('S-18: an appointment that keeps its zone keeps its real moment; a routine follows the local clock', async () => {
    const start = today() + DAY + 7 * H; // tomorrow 07:00 UTC
    const { data: gym } = await post('/events', { title: 'Gym', start_ts: start, end_ts: start + H, repeat: { freq: 'daily' }, fixed: true });
    const { data: standup } = await post('/events', { title: 'Standup', start_ts: start + 2 * H, end_ts: start + 2 * H + H / 4, repeat: { freq: 'daily' }, fixed: true, keep_zone: true });
    const { data: call } = await post('/events', { title: 'Call', start_ts: start + 6 * H, end_ts: start + 7 * H });
    assert.equal(gym.series.keep_zone, 0);
    assert.equal(standup.series.keep_zone, 1);
    assert.equal(standup.event.zone, 'UTC', 'the zone it was made in');
    await put({ timeZone: 'America/New_York' });
    const events = (await server.api('/events')).data;
    const future = (id) => events.filter((e) => e.series_id === id && e.start_ts > clock());
    assert.ok(future(gym.event.series_id).length >= 89);
    assert.ok(future(gym.event.series_id).every((e) => hourIn(e.start_ts, 'America/New_York') === 7), 'the gym follows you');
    assert.ok(future(standup.event.series_id).length >= 89);
    assert.ok(future(standup.event.series_id).every((e) => hourIn(e.start_ts, 'UTC') === 9 && e.keep_zone === 1), 'the standup keeps its moment');
    assert.equal(events.find((e) => e.id === call.event.id).start_ts, start + 6 * H);
    for (const id of [future(gym.event.series_id)[0].id, future(standup.event.series_id)[0].id]) await del(`/events/${id}?scope=series`);
    await del(`/events/${call.event.id}`);
  });

  test("an appointment follows its own zone's clock while Flow plans in another", async () => {
    // Made while planning in Berlin, then back to UTC: 09:00 Berlin is 08:00 UTC in winter.
    await put({ timeZone: 'Europe/Berlin' });
    let nineBerlin = today() + DAY + 7 * H; // tomorrow 09:00 in Berlin, in summer or winter
    while (hourIn(nineBerlin, 'Europe/Berlin') !== 9) nineBerlin += H;
    const { data } = await post('/events', { title: 'Standup', start_ts: nineBerlin, end_ts: nineBerlin + H / 4, repeat: { freq: 'daily' }, fixed: true, keep_zone: true });
    assert.equal(data.event.zone, 'Europe/Berlin');
    await put({ timeZone: 'UTC' });
    const occ = (await server.api('/events')).data.filter((e) => e.series_id === data.event.series_id);
    assert.ok(occ.length >= 89);
    for (const e of occ) assert.equal(hourIn(e.start_ts, 'Europe/Berlin'), 9, e.occurrence_day);
    // Across Berlin's own clock changes with an injected clock: unit/series-zone.test.js.
    await del(`/events/${occ[0].id}?scope=series`);
  });

  test('keeping the zone needs a fixed time', async () => {
    const start = today() + DAY + 7 * H;
    const { data } = await post('/events', { title: 'Walk', start_ts: start, end_ts: start + H, repeat: { freq: 'daily' }, keep_zone: true });
    assert.equal(data.series.keep_zone, 0);
    assert.equal(data.event.zone, null);
    await del(`/events/${data.event.id}?scope=series`);
  });

  test("editing an appointment's time while travelling moves it on its own clock", async () => {
    // A weekly Monday call kept in UTC; Flow now plans in Tokyo, where Monday 20:00 UTC is Tuesday.
    let monday = today() + DAY;
    while (new Date(monday).getUTCDay() !== 1) monday += DAY;
    const { data } = await post('/events', { title: 'Weekly sync', start_ts: monday + 9 * H, end_ts: monday + 10 * H, repeat: { freq: 'weekly', days: ['mon'] }, fixed: true, keep_zone: true });
    await put({ timeZone: 'Asia/Tokyo' });
    const first = (await server.api('/events')).data.find((e) => e.series_id === data.event.series_id);
    const res = await server.api(`/events/${first.id}`, { method: 'PATCH', body: { title: 'Weekly sync', start_ts: first.start_ts + 11 * H, end_ts: first.end_ts + 11 * H, scope: 'series' } });
    assert.equal(res.status, 200);
    const occ = (await server.api('/events')).data.filter((e) => e.series_id === data.event.series_id && e.start_ts > clock());
    assert.ok(occ.length >= 10);
    for (const e of occ) {
      assert.equal(new Date(e.start_ts).getUTCDay(), 1, 'still on Mondays, UTC');
      assert.equal(new Date(e.start_ts).getUTCHours(), 20);
      assert.equal(e.zone, 'UTC');
    }
    await del(`/events/${occ[0].id}?scope=series`);
  });

  test("an older client's series edit leaves the zone setting alone", async () => {
    const start = today() + DAY + 9 * H;
    const { data } = await post('/events', { title: 'Standup', start_ts: start, end_ts: start + H / 4, repeat: { freq: 'daily' }, fixed: true, keep_zone: true });
    await put({ timeZone: 'America/New_York' });
    const first = (await server.api('/events')).data.find((e) => e.series_id === data.event.series_id);
    // What the event form sent before this phase: no keep_zone.
    const res = await server.api(`/events/${first.id}`, { method: 'PATCH', body: { title: 'Standup (renamed)', start_ts: first.start_ts, end_ts: first.end_ts, repeat: first.repeat, fixed: true, scope: 'series' } });
    assert.equal(res.status, 200);
    const occ = (await server.api('/events')).data.filter((e) => e.series_id === data.event.series_id && e.start_ts > clock());
    assert.ok(occ.every((e) => e.keep_zone === 1 && e.zone === 'UTC' && hourIn(e.start_ts, 'UTC') === 9 && e.title === 'Standup (renamed)'));
    // Switching it off makes it a routine on the new local clock from then on.
    const off = await server.api(`/events/${occ[0].id}`, { method: 'PATCH', body: { title: 'Standup', scope: 'series', keep_zone: false } });
    assert.equal(off.status, 200);
    const routine = (await server.api('/events')).data.filter((e) => e.series_id === data.event.series_id && e.start_ts > clock());
    assert.ok(routine.every((e) => e.keep_zone === 0 && e.zone === null));
    await del(`/events/${routine[0].id}?scope=series`);
  });

  test('a one-off event can become an appointment that keeps its zone', async () => {
    const start = today() + DAY + 15 * H;
    const { data } = await post('/events', { title: 'Tutor', start_ts: start, end_ts: start + H });
    const res = await server.api(`/events/${data.event.id}`, { method: 'PATCH', body: { repeat: { freq: 'weekly' }, fixed: true, keep_zone: true } });
    assert.equal(res.status, 200);
    assert.equal(res.data.event.keep_zone, 1);
    assert.equal(res.data.event.zone, 'UTC');
    await del(`/events/${res.data.event.id}?scope=series`);
  });
});
