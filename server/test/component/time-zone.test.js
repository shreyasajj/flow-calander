// Component: Flow plans in your time zone, and follows you when it changes.
// The server process starts with TZ=UTC; settings switch it at runtime.
import { describe, test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, clearSeed } from '../support/server.js';

const H = 60 * 60 * 1000;
const DAY = 24 * H;
let server;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-tz-'));

const put = (body) => server.api('/settings', { method: 'PUT', body });
const post = (p, body) => server.api(p, { method: 'POST', body });
const del = (p) => server.api(p, { method: 'DELETE' });
/** Hour of day of `ts` in `tz`. */
const hourIn = (ts, tz) => Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(ts));
const today = () => { const d = new Date(); d.setUTCHours(0, 0, 0, 0); return d.getTime(); };
const everyDay = (start, end) => Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start, end }]));

before(async () => {
  server = await startServer({}, { dataDir });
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

  test('repeating events keep their local time in the new zone; one-off events keep their moment', async () => {
    const start = today() + DAY + 7 * H; // tomorrow 07:00 UTC
    const { data: gym } = await post('/events', { title: 'Gym', start_ts: start, end_ts: start + H, repeat: { freq: 'daily' }, fixed: true });
    const { data: call } = await post('/events', { title: 'Call', start_ts: start + 6 * H, end_ts: start + 7 * H });
    await put({ timeZone: 'America/New_York' });
    const events = (await server.api('/events')).data;
    const future = events.filter((e) => e.series_id === gym.event.series_id && e.start_ts > Date.now());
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
    server = await startServer({}, { dataDir });
    const { data } = await post('/tasks', { title: 'After restart', duration_minutes: 60 });
    const start = hourIn(data.schedule.blocks[0].start_ts, 'Asia/Tokyo');
    assert.ok(start >= 9 && start < 17, `block starts at ${start}:00 Tokyo time`);
    await del(`/tasks/${data.task.id}`);
  });

  test('without TZ set, the server starts in its machine\'s zone', async () => {
    const bare = await startServer({ TZ: '' });
    try {
      const { data } = await bare.api('/settings');
      assert.equal(typeof data.timeZone, 'string');
      assert.ok(new Intl.DateTimeFormat('en-US', { timeZone: data.timeZone }), 'a real zone');
    } finally {
      await bare.stop();
    }
  });
});
