// Component: calendar import (ICS feeds, CalDAV) and two-way push, against
// fake calendar servers that can be told to fail.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, waitFor, quiet } from '../support/server.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';
import { startFake, UNREACHABLE } from '../support/fakes.js';
import { toIcsUtc } from '../../src/ics.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const H = 60 * 60 * 1000;
let server;
let cal;

const ics = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0',
  ...events.flatMap(([uid, title, start]) => ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${title}`, `DTSTART:${toIcsUtc(start)}`, `DTEND:${toIcsUtc(start + H)}`, 'END:VEVENT']),
  'END:VCALENDAR', ''].join('\r\n');
const multistatus = (text) => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
<d:response><d:href>/cal/a.ics</d:href><d:propstat><d:prop><c:calendar-data>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</c:calendar-data></d:prop></d:propstat></d:response>
</d:multistatus>`;

const tomorrow = () => clock() + 24 * H;
const addSource = (body) => server.api('/sources', { method: 'POST', body });
const sources = async () => (await server.api('/sources')).data;
const syncedEvents = async () => (await server.api('/events')).data.filter((e) => e.source_id);

before(async () => {
  cal = await startFake();
  server = await startServer(pinnedClock(clock));
  await clearSeed(server);
});
after(async () => {
  await server?.stop();
  await cal?.stop();
});
beforeEach(async () => {
  for (const s of await sources()) await server.api(`/sources/${s.id}`, { method: 'DELETE' });
  cal.reset();
});

describe('happy paths', () => {
  test('an ICS feed is imported, skipping Flow\'s own blocks', async () => {
    const t = tomorrow();
    cal.on('GET /feed.ics', { headers: { 'Content-Type': 'text/calendar' }, body: ics(['a', 'Standup', t], ['flow-x-1', 'Echo of a Flow block', t]) });
    const { status, data } = await addSource({ name: ' Work ', url: `${cal.url}/feed.ics` });
    assert.equal(status, 200);
    assert.deepEqual(data.sync, { ok: true, imported: 1 });
    assert.equal(data.source.name, 'Work');
    assert.equal(data.source.password, undefined, 'credentials are never echoed back');
    assert.deepEqual((await syncedEvents()).map((e) => e.title), ['Standup']);
    assert.equal((await sources())[0].last_error, null);
  });

  test('re-syncing replaces the imported events with the feed\'s current contents', async () => {
    const t = tomorrow();
    cal.on('GET /feed.ics', { body: ics(['a', 'Standup', t]) });
    const { data } = await addSource({ name: 'Work', url: `${cal.url}/feed.ics` });
    cal.on('GET /feed.ics', { body: ics(['a', 'Standup (moved)', t + H], ['b', 'Retro', t + 3 * H]) });
    const res = await server.api(`/sources/${data.source.id}/sync`, { method: 'POST' });
    assert.deepEqual(res.data.sync, { ok: true, imported: 2 });
    assert.deepEqual((await syncedEvents()).map((e) => e.title).sort(), ['Retro', 'Standup (moved)']);
  });

  test('a sync that changes an event stores the reasons as they are now', async () => {
    const { data: settings } = await server.api('/settings');
    await server.api('/settings', { method: 'PUT', body: { workHours: Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }])) } });
    const t = Math.ceil(clock() / (15 * 60 * 1000)) * 15 * 60 * 1000 + 3 * H;
    cal.on('GET /feed.ics', { body: ics(['a', 'Standup', t]) });
    const { data } = await addSource({ name: 'Work', url: `${cal.url}/feed.ics` });
    const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Due', duration_minutes: 240, min_chunk_minutes: 240, deadline_ts: t + H, deadline_kind: 'hard' } });
    try {
      const reason = async () => (await server.api('/schedule')).data.issues.find((i) => i.task_id === created.task.id)?.because.find((b) => b.type === 'event');
      assert.equal((await reason()).title, 'Standup');
      const id = (await reason()).id;
      cal.on('GET /feed.ics', { body: ics(['a', 'Standup with the client', t]) });
      await server.api(`/sources/${data.source.id}/sync`, { method: 'POST' });
      assert.deepEqual(await reason(), { type: 'event', id, title: 'Standup with the client', minutes: 60 }, 'the same event, renamed');
      // A sync that changes nothing keeps the event and writes no plan.
      const before = (await server.api('/schedule')).data.planId;
      await server.api(`/sources/${data.source.id}/sync`, { method: 'POST' });
      assert.equal((await server.api('/schedule')).data.planId, before);
      assert.equal((await reason()).id, id);
    } finally {
      await server.api(`/tasks/${created.task.id}`, { method: 'DELETE' });
      await server.api('/settings', { method: 'PUT', body: settings });
    }
  });

  test('CalDAV import sends credentials and a time-range query', async () => {
    cal.on('REPORT /dav/work/', { status: 207, headers: { 'Content-Type': 'application/xml' }, body: multistatus(ics(['dav-1', 'Planning', tomorrow()])) });
    const { data } = await addSource({ name: 'Nextcloud', type: 'caldav', url: `${cal.url}/dav/work/`, username: 'me', password: 's3cret' });
    assert.deepEqual(data.sync, { ok: true, imported: 1 });
    const report = cal.calls.find((c) => c.method === 'REPORT');
    assert.equal(report.headers.authorization, `Basic ${Buffer.from('me:s3cret').toString('base64')}`);
    assert.equal(report.headers.depth, '1');
    assert.match(report.text, /<C:time-range start="\d{8}T\d{6}Z" end="\d{8}T\d{6}Z"\/>/);
  });

  test('two-way CalDAV pushes each planned block as an event', async () => {
    const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Deep work', duration_minutes: 60 } });
    cal.on('REPORT /dav/work', { status: 207, body: multistatus(ics()) });
    cal.on('PUT /dav/work/*', { status: 201 });
    const { data } = await addSource({ name: 'Two-way', type: 'caldav', url: `${cal.url}/dav/work`, push_enabled: true });
    assert.deepEqual(data.sync, { ok: true, imported: 0 });
    const puts = cal.calls.filter((c) => c.method === 'PUT');
    assert.ok(puts.length >= 1);
    assert.deepEqual(data.push, { ok: true, pushed: puts.length, removed: 0 });
    assert.equal((await sources()).find((s) => s.id === data.source.id).push_enabled, 1, 'the list says the feed is two-way');
    for (const put of puts) {
      assert.match(put.path, /^\/dav\/work\/flow-[^/]+\.ics$/);
      assert.match(put.headers['content-type'], /text\/calendar/);
      assert.match(put.text, /SUMMARY:Deep work · Flow/);
    }
    // Nothing changed → a re-sync pushes nothing new.
    cal.reset();
    cal.on('REPORT /dav/work', { status: 207, body: multistatus(ics()) });
    const again = await server.api(`/sources/${data.source.id}/sync`, { method: 'POST' });
    assert.equal(again.data.sync.ok, true);
    assert.deepEqual(again.data.push, { ok: true, pushed: 0, removed: 0 });
    await server.api(`/tasks/${created.task.id}`, { method: 'DELETE' });
  });

  test('deleting a source removes its events', async () => {
    cal.on('GET /feed.ics', { body: ics(['a', 'Standup', tomorrow()]) });
    const { data } = await addSource({ name: 'Work', url: `${cal.url}/feed.ics` });
    assert.equal((await syncedEvents()).length, 1);
    await server.api(`/sources/${data.source.id}`, { method: 'DELETE' });
    assert.equal((await syncedEvents()).length, 0);
    assert.equal((await sources()).length, 0);
  });
});

describe('unhappy paths', () => {
  test('a source needs a name, a URL and a known type', async () => {
    assert.equal((await addSource({ url: `${cal.url}/feed.ics` })).status, 400);
    assert.equal((await addSource({ name: 'x', url: ' ' })).status, 400);
    const bad = await addSource({ name: 'x', url: `${cal.url}/feed.ics`, type: 'exchange' });
    assert.equal(bad.status, 400);
    assert.equal(bad.data.error, 'Type must be ics or caldav');
    assert.equal((await sources()).length, 0);
    assert.equal(cal.calls.length, 0, 'nothing was fetched');
  });

  test('a feed that errors is saved with the error, not thrown', async () => {
    cal.on('GET /feed.ics', { status: 500, body: 'boom' });
    const { status, data } = await addSource({ name: 'Flaky', url: `${cal.url}/feed.ics` });
    assert.equal(status, 200);
    assert.deepEqual(data.sync, { ok: false, error: 'Feed responded 500' });
    assert.equal((await sources())[0].last_error, 'Feed responded 500');
  });

  test('a URL that is not a calendar is rejected with a clear error', async () => {
    cal.on('GET /page', { headers: { 'Content-Type': 'text/html' }, body: '<html>Sign in to Google</html>' });
    const { data } = await addSource({ name: 'Oops', url: `${cal.url}/page` });
    assert.deepEqual(data.sync, { ok: false, error: 'URL did not return an iCalendar file' });
  });

  test('an unreachable feed records an error', async () => {
    const { data } = await addSource({ name: 'Gone', url: `${UNREACHABLE}/cal.ics` });
    assert.equal(data.sync.ok, false);
    assert.ok((await sources())[0].last_error);
  });

  test('a failed re-sync keeps the events from the last good sync', async () => {
    cal.on('GET /feed.ics', { body: ics(['a', 'Standup', tomorrow()]) });
    const { data } = await addSource({ name: 'Work', url: `${cal.url}/feed.ics` });
    cal.on('GET /feed.ics', { status: 503 });
    const res = await server.api(`/sources/${data.source.id}/sync`, { method: 'POST' });
    assert.equal(res.data.sync.ok, false);
    assert.deepEqual((await syncedEvents()).map((e) => e.title), ['Standup']);
    assert.equal((await sources())[0].last_error, 'Feed responded 503');
    // …and a later good sync clears the error.
    cal.on('GET /feed.ics', { body: ics(['a', 'Standup', tomorrow()]) });
    await server.api(`/sources/${data.source.id}/sync`, { method: 'POST' });
    assert.equal((await sources())[0].last_error, null);
  });

  test('imported events are read-only', async () => {
    cal.on('GET /feed.ics', { body: ics(['a', 'Standup', tomorrow()]) });
    await addSource({ name: 'Work', url: `${cal.url}/feed.ics` });
    const [event] = await syncedEvents();
    const edit = await server.api(`/events/${event.id}`, { method: 'PATCH', body: { title: 'Mine now' } });
    assert.equal(edit.status, 400);
    assert.match(edit.data.error, /managed by their calendar feed/);
    assert.equal((await server.api(`/events/${event.id}`, { method: 'DELETE' })).status, 400);
    assert.equal((await syncedEvents())[0].title, 'Standup');
  });

  test('a buffer on an imported event survives the next sync', async () => {
    const t = Math.ceil((tomorrow()) / H) * H;
    cal.on('GET /feed.ics', { body: ics(['a', 'Client visit', t]) });
    const { data } = await addSource({ name: 'Work', url: `${cal.url}/feed.ics` });
    const [event] = await syncedEvents();
    const set = await server.api(`/events/${event.id}`, { method: 'PATCH', body: { travel_before_minutes: 45, travel_after_minutes: 30, version: event.version } });
    assert.equal(set.status, 200);
    assert.deepEqual([set.data.event.travel_before_minutes, set.data.event.travel_after_minutes], [45, 30]);
    assert.ok(set.data.schedule.shape.some((r) => r.event_id === event.id && r.start_ts === t - 45 * 60 * 1000));
    const res = await server.api(`/sources/${data.source.id}/sync`, { method: 'POST' });
    assert.equal(res.data.sync.ok, true);
    const [after] = await syncedEvents();
    assert.deepEqual([after.id, after.travel_before_minutes, after.travel_after_minutes], [event.id, 45, 30]);
  });

  test('an imported event that moved takes its buffer with it', async () => {
    // S-23, the travel part: the feed moves the visit two hours later; the way there moves with it.
    const t = Math.ceil((tomorrow()) / H) * H;
    cal.on('GET /feed.ics', { body: ics(['a', 'Client visit', t]) });
    const { data } = await addSource({ name: 'Work', url: `${cal.url}/feed.ics` });
    const [event] = await syncedEvents();
    const set = await server.api(`/events/${event.id}`, { method: 'PATCH', body: { travel_before_minutes: 60 } });
    assert.equal(set.status, 200, JSON.stringify(set.data));
    cal.on('GET /feed.ics', { body: ics(['a', 'Client visit', t + 2 * H]) });
    await server.api(`/sources/${data.source.id}/sync`, { method: 'POST' });
    const [moved] = await syncedEvents();
    assert.deepEqual([moved.start_ts, moved.travel_before_minutes, moved.travel_after_minutes], [t + 2 * H, 60, 0]);
    const { data: schedule } = await server.api('/schedule');
    assert.deepEqual(schedule.shape.filter((r) => r.event_id === moved.id), [{ kind: 'travel', start_ts: t + H, end_ts: t + 2 * H, event_id: moved.id }]);
    assert.deepEqual(schedule.shape.filter((r) => r.event_id === event.id), [], 'none left at the old time');
  });

  test('any other change to an imported event is still refused', async () => {
    cal.on('GET /feed.ics', { body: ics(['a', 'Standup', tomorrow()]) });
    await addSource({ name: 'Work', url: `${cal.url}/feed.ics` });
    const [event] = await syncedEvents();
    for (const body of [{ travel_before_minutes: 15, title: 'Mine now' }, { start_ts: event.start_ts + H }, {}, { color: '#000000' }]) {
      const res = await server.api(`/events/${event.id}`, { method: 'PATCH', body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.data.error, /managed by their calendar feed/);
    }
    const bad = await server.api(`/events/${event.id}`, { method: 'PATCH', body: { travel_before_minutes: -5 } });
    assert.deepEqual([bad.status, bad.data.error], [400, 'Invalid travel before minutes']);
    const stale = await server.api(`/events/${event.id}`, { method: 'PATCH', body: { travel_before_minutes: 5, version: event.version + 7 } });
    assert.equal(stale.status, 409);
    const [unchanged] = await syncedEvents();
    assert.deepEqual([unchanged.title, unchanged.travel_before_minutes], ['Standup', 0]);
  });

  test('syncing an unknown source is 404', async () => {
    assert.equal((await server.api('/sources/nope/sync', { method: 'POST' })).status, 404);
  });

  test('CalDAV with wrong credentials reports the 401', async () => {
    cal.on('REPORT /dav/work/', { status: 401, body: 'Unauthorized' });
    const { data } = await addSource({ name: 'Nextcloud', type: 'caldav', url: `${cal.url}/dav/work/`, username: 'me', password: 'wrong' });
    assert.deepEqual(data.sync, { ok: false, error: 'CalDAV server responded 401' });
  });

  test('a rejected push is reported on the source without losing the import', async () => {
    const { data: task } = await server.api('/tasks', { method: 'POST', body: { title: 'Deep work', duration_minutes: 60 } });
    cal.on('REPORT /dav/work/', { status: 207, body: multistatus(ics(['dav-1', 'Planning', tomorrow()])) });
    const { data } = await addSource({ name: 'Two-way', type: 'caldav', url: `${cal.url}/dav/work/`, push_enabled: true });
    assert.deepEqual(data.sync, { ok: true, imported: 1 });
    assert.equal(data.push.ok, false);
    assert.match(data.push.error, /CalDAV PUT responded 404/);
    assert.match((await sources())[0].last_error, /^push: CalDAV PUT responded 404/);
    assert.equal((await syncedEvents()).length, 1);
    await server.api(`/tasks/${task.task.id}`, { method: 'DELETE' });
  });
});

describe('formats and edge cases', () => {
  test('a CalDAV app token without a username is sent as Basic auth', async () => {
    cal.on('REPORT /dav/token', { status: 207, body: multistatus(ics()) });
    await addSource({ name: 'Token', type: 'caldav', url: `${cal.url}/dav/token`, password: 'app-token' });
    assert.equal(cal.calls[0].headers.authorization, `Basic ${Buffer.from(':app-token').toString('base64')}`);
  });

  test('a CalDAV username without a password is sent with an empty password', async () => {
    cal.on('REPORT /dav/user', { status: 207, body: multistatus(ics()) });
    await addSource({ name: 'User', type: 'caldav', url: `${cal.url}/dav/user`, username: 'me' });
    assert.equal(cal.calls[0].headers.authorization, `Basic ${Buffer.from('me:').toString('base64')}`);
  });

  test('a CalDAV server that answers with a plain calendar is understood', async () => {
    cal.on('REPORT /dav/plain', { status: 207, body: ics(['p', 'Plain', tomorrow()]) });
    const { data } = await addSource({ name: 'Plain', type: 'caldav', url: `${cal.url}/dav/plain` });
    assert.deepEqual(data.sync, { ok: true, imported: 1 });
  });

  test('a CalDAV answer with no calendar data imports nothing', async () => {
    cal.on('REPORT /dav/empty', { status: 207, body: '<d:multistatus xmlns:d="DAV:"/>' });
    const { data } = await addSource({ name: 'Empty', type: 'caldav', url: `${cal.url}/dav/empty` });
    assert.deepEqual(data.sync, { ok: true, imported: 0 });
  });

  test('a feed listing the same event twice imports it once', async () => {
    const t = tomorrow();
    cal.on('GET /dupes.ics', { body: ics(['d', 'Twice', t], ['d', 'Twice', t]) });
    const { data } = await addSource({ name: 'Dupes', url: `${cal.url}/dupes.ics` });
    assert.equal(data.sync.ok, true);
    assert.deepEqual((await syncedEvents()).map((e) => e.title), ['Twice']);
  });

  test('all-day events are imported as all-day', async () => {
    const day = new Date(tomorrow()).toISOString().slice(0, 10).replace(/-/g, '');
    cal.on('GET /holidays.ics', { body: ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:h', 'SUMMARY:Holiday', `DTSTART;VALUE=DATE:${day}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n') });
    await addSource({ name: 'Holidays', url: `${cal.url}/holidays.ics` });
    const [event] = await syncedEvents();
    assert.deepEqual([event.title, event.all_day], ['Holiday', 1]);
  });

  test('a pushed block already gone from the server (404) is forgotten', async () => {
    const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Short-lived', duration_minutes: 30 } });
    cal.on('REPORT /dav/gone', { status: 207, body: multistatus(ics()) });
    cal.on('PUT /dav/gone/*', { status: 201 });
    const { data } = await addSource({ name: 'Gone', type: 'caldav', url: `${cal.url}/dav/gone`, push_enabled: true });
    const pushed = data.push.pushed;
    assert.ok(pushed >= 1);
    await server.api(`/tasks/${created.task.id}`, { method: 'DELETE' });
    cal.on('DELETE /dav/gone/*', { status: 404 });
    const again = await server.api(`/sources/${data.source.id}/sync`, { method: 'POST' });
    assert.deepEqual(again.data.push, { ok: true, pushed: 0, removed: pushed });
  });
});

describe('a planned block keeps its calendar entry', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-uids-'));
  let own;
  let dav;
  let source;
  const DAY_HOURS = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }]));
  const sync = () => own.api(`/sources/${source.id}/sync`, { method: 'POST' });
  const writes = () => dav.calls.filter((c) => ['PUT', 'DELETE'].includes(c.method)).map((c) => `${c.method} ${c.path}`);
  const blocksOf = async (taskId) => (await own.api('/schedule')).data.blocks.filter((b) => b.task_id === taskId);
  /** Every pushed row, read while the server keeps running (a second connection sees its commits). */
  const pushedRows = () => {
    const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
    try {
      return db.prepare('SELECT uid, href, start_ts FROM pushed_blocks ORDER BY uid').all();
    } finally {
      db.close();
    }
  };

  before(async () => {
    dav = await startFake({ 'REPORT /dav/two-way': { status: 207, body: multistatus(ics()) }, 'PUT /dav/two-way/*': { status: 201 }, 'DELETE /dav/two-way/*': { status: 204 } });
    own = await startServer({ ...pinnedClock(clock) }, { dataDir });
    await clearSeed(own);
    await own.api('/settings', { method: 'PUT', body: { workHours: DAY_HOURS, personalHours: DAY_HOURS } });
    ({ data: { source } } = await own.api('/sources', { method: 'POST', body: { name: 'Two-way', type: 'caldav', url: `${dav.url}/dav/two-way`, push_enabled: true } }));
  });
  after(async () => {
    await own?.stop();
    await dav?.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  beforeEach(() => dav.reset());

  test('a block that moves keeps its calendar entry', async () => {
    const { data } = await own.api('/tasks', { method: 'POST', body: { title: 'Moves', duration_minutes: 60 } });
    await sync();
    const [block] = await blocksOf(data.task.id);
    assert.deepEqual(writes(), [`PUT /dav/two-way/flow-${data.task.id}-0.ics`]);
    dav.reset();
    // A meeting on top of the block: the block moves, and stays the same entry.
    await own.api('/events', { method: 'POST', body: { title: 'Meeting', start_ts: block.start_ts - 15 * 60000, end_ts: block.end_ts } });
    const [moved] = await blocksOf(data.task.id);
    assert.equal(moved.id, block.id);
    assert.notEqual(moved.start_ts, block.start_ts);
    await sync();
    assert.deepEqual(writes(), [`PUT /dav/two-way/flow-${data.task.id}-0.ics`], 'one PUT to the same address, no DELETE');
    assert.match(dav.calls.find((c) => c.method === 'PUT').text, new RegExp(`DTSTART:${toIcsUtc(moved.start_ts)}`));
    await own.api(`/tasks/${data.task.id}`, { method: 'DELETE' });
    await sync();
  });

  test('a second block of a task gets its own entry and the first is untouched', async () => {
    const { data } = await own.api('/tasks', { method: 'POST', body: { title: 'Grows', duration_minutes: 60 } });
    const [first] = await blocksOf(data.task.id);
    // Something right after it, so the extra hour cannot simply lengthen the first block.
    await own.api('/events', { method: 'POST', body: { title: 'Right after', start_ts: first.end_ts, end_ts: first.end_ts + 30 * 60000 } });
    await sync();
    dav.reset();
    await own.api(`/tasks/${data.task.id}`, { method: 'PATCH', body: { duration_minutes: 120 } });
    const blocks = await blocksOf(data.task.id);
    assert.equal(blocks.length, 2);
    assert.deepEqual(blocks.find((b) => b.id === first.id), first, 'the first block is where it was');
    await sync();
    assert.deepEqual(writes(), [`PUT /dav/two-way/flow-${data.task.id}-1.ics`]);
    await own.api(`/tasks/${data.task.id}`, { method: 'DELETE' });
    await sync();
  });

  test('entries pushed by an earlier version are replaced once, even when a delete fails the first time', async () => {
    const created = [];
    for (const title of ['Old one', 'Old two']) created.push((await own.api('/tasks', { method: 'POST', body: { title, duration_minutes: 60 } })).data.task.id);
    await sync();
    const blocks = (await own.api('/schedule')).data.blocks;
    await own.stop();
    // What an earlier version stored: entries named after the task and the block's start.
    const db = new Database(path.join(dataDir, 'flow.db'));
    const legacy = blocks.map((b) => `flow-${b.task_id}-${b.start_ts}`);
    for (const b of blocks) {
      db.prepare('UPDATE pushed_blocks SET uid = ?, href = ? WHERE uid = ?')
        .run(`flow-${b.task_id}-${b.start_ts}`, `${dav.url}/dav/two-way/flow-${b.task_id}-${b.start_ts}.ics`, `flow-${b.task_id}-${b.seq}`);
    }
    db.close();
    dav.reset();
    // The calendar server refuses the first delete: that entry stays known and is tried again later.
    let refused = false;
    dav.on('DELETE /dav/two-way/*', (call) => {
      if (!refused && call.path.endsWith(`${legacy[0]}.ics`)) {
        refused = true;
        return { status: 503 };
      }
      return { status: 204 };
    });
    own = await startServer({ ...pinnedClock(clock) }, { dataDir });
    // The tick's first pass syncs at once.
    await waitFor(() => writes().filter((w) => w.startsWith('PUT')).length === blocks.length, { what: 'the start-up push' });
    assert.deepEqual(writes().sort(), [
      ...legacy.map((uid) => `DELETE /dav/two-way/${uid}.ics`),
      ...blocks.map((b) => `PUT /dav/two-way/flow-${b.task_id}-${b.seq}.ics`),
    ].sort(), 'one DELETE per old address, one PUT per block');
    assert.deepEqual(pushedRows().map((r) => r.uid).sort(), [legacy[0], ...blocks.map((b) => `flow-${b.task_id}-${b.seq}`)].sort(),
      'the entry whose delete failed is still remembered');
    dav.reset();
    const again = await sync();
    assert.deepEqual(again.data.push, { ok: true, pushed: 0, removed: 1 });
    assert.deepEqual(writes(), [`DELETE /dav/two-way/${legacy[0]}.ics`], 'the next sync deletes what was left, and nothing else');
    dav.reset();
    assert.deepEqual((await sync()).data.push, { ok: true, pushed: 0, removed: 0 });
    assert.deepEqual(writes(), [], 'a further sync sends nothing');
    assert.deepEqual(pushedRows().map((r) => r.uid).sort(), blocks.map((b) => `flow-${b.task_id}-${b.seq}`).sort());
    for (const id of created) await own.api(`/tasks/${id}`, { method: 'DELETE' });
  });
});

describe('what the owner is not going to (Phase 7b, E1)', () => {
  const MIN = 60 * 1000;
  let own;
  let dir;
  const nudgeRows = () => {
    const db = new Database(path.join(dir, 'flow.db'), { readonly: true });
    try {
      return db.prepare('SELECT n.key, n.status, e.title FROM nudges n JOIN events e ON e.id = n.subject_id WHERE n.kind = \'leave\'').all();
    } finally {
      db.close();
    }
  };
  const event = (uid, title, start, ...lines) => ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${title}`, `DTSTART:${toIcsUtc(start)}`, `DTEND:${toIcsUtc(start + 30 * MIN)}`, ...lines, 'END:VEVENT'];
  const calendar = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events.flat(), 'END:VCALENDAR', ''].join('\r\n');

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-attend-'));
    own = await startServer({ ...pinnedClock(clock), TICK_MS: '150' }, { dataDir: dir });
    await clearSeed(own);
    // Said as soon as it is made: ten minutes of lead for meetings six minutes ahead.
    assert.equal((await own.api('/profile', { method: 'PUT', body: { values: { 'nudge.lead_minutes': 10 } } })).status, 200);
  });
  after(async () => {
    await own?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a declined invitation and a free entry are imported, drawn, and never announced; a source with no address announces as before', async () => {
    const start = Math.ceil((clock() + 6 * MIN) / 1000) * 1000;
    const me = (partstat) => `ATTENDEE;CN="Me";PARTSTAT=${partstat}:mailto:Me@Example.com`;
    cal.on('REPORT /dav/', { body: multistatus(calendar(
      event('d1', 'Declined review', start, me('DECLINED'), 'ATTENDEE;PARTSTAT=ACCEPTED:mailto:boss@example.com'),
      event('f1', 'Free entry', start, 'TRANSP:TRANSPARENT'),
      event('a1', 'Accepted sync', start, me('ACCEPTED')),
      event('t1', 'Tentative lunch', start, me('TENTATIVE')),
    )) });
    // A feed with no address of the owner's (no account, no Google link, no calendar name): nothing is taken as declined.
    cal.on('GET /other.ics', { body: calendar(event('o1', 'Declined elsewhere', start, me('DECLINED'))) });
    const mine = await own.api('/sources', { method: 'POST', body: { name: 'Mine', type: 'caldav', url: `${cal.url}/dav/`, username: 'me@example.com', password: 'x' } });
    const other = await own.api('/sources', { method: 'POST', body: { name: 'Other', url: `${cal.url}/other.ics` } });
    assert.deepEqual([mine.data.sync.ok, other.data.sync.ok], [true, true]);

    const listed = (await own.api('/sources')).data;
    assert.deepEqual(listed.map((s) => [s.name, s.own_address]), [['Mine', 'me@example.com'], ['Other', null]], 'whose calendar it is, shown');
    const events = (await own.api('/events')).data.filter((e) => e.source_id);
    assert.deepEqual(events.map((e) => [e.title, e.transparent, e.own_partstat]).sort(), [
      ['Accepted sync', 0, 'ACCEPTED'], ['Declined elsewhere', 0, null], ['Declined review', 0, 'DECLINED'], ['Free entry', 1, null], ['Tentative lunch', 0, 'TENTATIVE'],
    ], 'every one imported and drawn');

    const saidTitles = () => nudgeRows().filter((r) => r.status === 'sent').map((r) => r.title).sort();
    await waitFor(() => saidTitles().length === 3, { what: 'the three to be said' });
    await new Promise((r) => setTimeout(r, 6 * 150));
    assert.deepEqual(saidTitles(), ['Accepted sync', 'Declined elsewhere', 'Tentative lunch']);
    assert.deepEqual(nudgeRows().filter((r) => ['Declined review', 'Free entry'].includes(r.title)), [], 'nothing made for them at all');
  });

  test('a partner\'s calendar: the partner declined, the owner accepted; the address it was taken for is shown, and the owner can set it', async () => {
    // Three hours ahead: clear of the meetings above (a leave is made for the first of meetings that touch).
    const start = Math.ceil((clock() + 180 * MIN) / 1000) * 1000;
    const feed = (uid) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-CALNAME:partner@example.com',
      ...event(uid, `Dinner ${uid}`, start, 'ATTENDEE;PARTSTAT=DECLINED:mailto:partner@example.com', 'ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.com'),
      'END:VCALENDAR', ''].join('\r\n');
    cal.on('GET /partner.ics', { body: feed('p1') });
    const added = await own.api('/sources', { method: 'POST', body: { name: 'Partner', url: `${cal.url}/partner.ics` } });
    const id = added.data.source.id;
    const source = async () => (await own.api('/sources')).data.find((s) => s.id === id);
    const dinner = async (uid) => (await own.api('/events')).data.find((e) => e.title === `Dinner ${uid}`);
    // Taken from the feed's own name: the partner's address, shown, so a wrong one can be seen.
    assert.deepEqual([(await source()).own_address, (await source()).own_address_given], ['partner@example.com', null]);
    assert.equal((await dinner('p1')).own_partstat, 'DECLINED', 'the partner\'s answer, read as the owner\'s');
    await new Promise((r) => setTimeout(r, 6 * 150));
    assert.deepEqual(nudgeRows().filter((r) => r.title === 'Dinner p1'), [], 'nothing made while the address is the partner\'s');

    // The owner gives the address: the next sync reads the owner's own answer, and it is announced.
    const set = await own.api(`/sources/${id}`, { method: 'PATCH', body: { own_address: ' Me@Example.com ' } });
    assert.equal(set.status, 200);
    assert.deepEqual([set.data.source.own_address, set.data.source.own_address_given], ['me@example.com', 'me@example.com']);
    assert.equal((await dinner('p1')).own_partstat, 'ACCEPTED', 'synced again at once');
    await waitFor(() => nudgeRows().some((r) => r.title === 'Dinner p1' && r.status === 'pending'), { what: 'the dinner\'s leave to be made' });

    // "none": nothing from this calendar is taken as declined, whatever its name says.
    cal.on('GET /partner.ics', { body: feed('p2') });
    const none = await own.api(`/sources/${id}`, { method: 'PATCH', body: { own_address: 'none' } });
    assert.deepEqual([none.data.source.own_address, none.data.source.own_address_given], [null, 'none']);
    assert.equal((await dinner('p2')).own_partstat, null);

    // Cleared: found from the feed again.
    const cleared = await own.api(`/sources/${id}`, { method: 'PATCH', body: { own_address: null } });
    assert.deepEqual([cleared.data.source.own_address, cleared.data.source.own_address_given], ['partner@example.com', null]);

    for (const bad of ['not an address', 42, 'a@b', `${'x'.repeat(250)}@example.com`]) {
      assert.equal((await own.api(`/sources/${id}`, { method: 'PATCH', body: { own_address: bad } })).status, 400, String(bad));
    }
    assert.equal((await own.api(`/sources/${id}`, { method: 'PATCH', body: {} })).status, 400, 'nothing to change');
    assert.equal((await own.api('/sources/nope', { method: 'PATCH', body: { own_address: null } })).status, 404);
    await own.api(`/sources/${id}`, { method: 'DELETE' });
  });
});

describe('what the owner is not going to holds no time (8a, E2)', () => {
  const MIN = 60 * 1000;
  const GRID = 15 * MIN;
  const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const every = (start, end, enabled = true) => Object.fromEntries(WEEK.map((d) => [d, { enabled, start, end }]));
  let own;
  let source;
  let task;
  // A four-hour workshop from the next quarter hour, in a calendar whose own address is the owner's.
  const start = Math.ceil((clock() + GRID) / GRID) * GRID;
  const end = start + 4 * H;
  const feed = (partstat) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-CALNAME:me@example.com', 'BEGIN:VEVENT', 'UID:w1', 'SUMMARY:Workshop',
    `DTSTART:${toIcsUtc(start)}`, `DTEND:${toIcsUtc(end)}`, `ATTENDEE;PARTSTAT=${partstat}:mailto:me@example.com`, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  const plans = () => {
    const db = new Database(path.join(own.dataDir, 'flow.db'), { readonly: true });
    try {
      return db.prepare("SELECT COUNT(*) AS n FROM plans WHERE reason = 'calendar.synced'").get().n;
    } finally {
      db.close();
    }
  };
  const inside = (b) => b.start_ts < end && b.end_ts > start;
  const sync = () => own.api(`/sources/${source}/sync`, { method: 'POST' });

  before(async () => {
    own = await startServer(pinnedClock(clock));
    await clearSeed(own);
    assert.equal((await own.api('/settings', { method: 'PUT', body: { workHours: every('00:00', '24:00'), personalHours: every('06:00', '23:00', false) } })).status, 200);
    cal.on('GET /workshop.ics', { body: feed('ACCEPTED') });
    const added = await own.api('/sources', { method: 'POST', body: { name: 'Mine', url: `${cal.url}/workshop.ics` } });
    source = added.data.source.id;
    // Two hours due when the workshop ends: accepted, it cannot fit.
    const made = await own.api('/tasks', { method: 'POST', body: { title: 'Brief', duration_minutes: 120, deadline_ts: end, deadline_kind: 'hard' } });
    task = made.data.task.id;
    assert.ok(made.data.schedule.issues.some((i) => i.task_id === task), 'it does not fit beside an accepted workshop');
  });
  after(() => own?.stop());

  test('accepted then declined at the next sync: one replan, the time is open', async () => {
    cal.on('GET /workshop.ics', { body: feed('DECLINED') });
    const was = plans();
    const { data } = await sync();
    assert.equal(plans(), was + 1, 'one replan stored');
    assert.deepEqual(data.schedule.issues.filter((i) => i.task_id === task), [], 'it fits now');
    assert.ok(data.schedule.blocks.some((b) => b.task_id === task && inside(b)), 'planned in the time the workshop held');
    assert.equal((await own.api('/status')).data.plan.events_not_held, 1);
    const again = await sync();
    assert.equal(plans(), was + 1, 'a sync with nothing changed stores no plan');
    assert.deepEqual(again.data.schedule.blocks, data.schedule.blocks);
  });

  test('declined then accepted: the time is held again and a block over it moves', async () => {
    cal.on('GET /workshop.ics', { body: feed('ACCEPTED') });
    const { data } = await sync();
    assert.ok(data.schedule.blocks.filter((b) => b.task_id === task).every((b) => !inside(b)), 'nothing planned over the workshop');
    assert.ok(data.schedule.issues.some((i) => i.task_id === task), 'it does not fit again');
    assert.equal((await own.api('/status')).data.plan.events_not_held, 0);
  });
});

describe('where an event is (Phase 12a): read from the feed, stored by a sync, and nothing else', () => {
  const MIN = 60 * 1000;
  /** The server's clock: Monday 7 January 2030, 8 AM, running on (support/clock.js). */
  const AT = Date.UTC(2030, 0, 7, 8);
  let own;
  let source;
  const located = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0',
    ...events.flatMap(([uid, title, start, location]) => ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${title}`, `DTSTART:${toIcsUtc(start)}`, `DTEND:${toIcsUtc(start + H)}`,
      ...(location === undefined ? [] : [`LOCATION:${location}`]), 'END:VEVENT']),
    'END:VCALENDAR', ''].join('\r\n');
  const FEED = [['d1', 'Dentist', AT + 26 * H, 'Greenway Dental\\, 4 Mill Lane\\, Anytown'], ['r1', 'Review', AT + 28 * H, 'Harbour Offices\\, Room 2'],
    ['s1', 'Standup', AT + 30 * H], ['z1', 'Sync', AT + 31 * H, 'https://meet.example/abc']];
  const where = async () => Object.fromEntries((await own.api('/events')).data.filter((e) => e.source_id).map((e) => [e.title, e.location]));
  /** The journal's lines (verb, summary, whether undoable) and its count of images. */
  const journal = () => {
    const db = new Database(path.join(own.dataDir, 'flow.db'), { readonly: true });
    try {
      return { lines: db.prepare('SELECT verb, summary, undoable, reason FROM journal ORDER BY rowid').all(), images: db.prepare('SELECT COUNT(*) AS n FROM journal_changes').get().n };
    } finally {
      db.close();
    }
  };
  const sync = () => own.api(`/sources/${source}/sync`, { method: 'POST' });

  before(async () => {
    own = await startServer(pinnedClock(AT));
    await clearSeed(own);
  });
  after(async () => {
    await own?.stop();
  });

  test('a sync stores each event\'s location; with the switch off it stores none', async () => {
    cal.on('GET /located.ics', { body: located(...FEED) });
    source = (await own.api('/sources', { method: 'POST', body: { name: 'Mine', url: `${cal.url}/located.ics` } })).data.source.id;
    // As the calendar wrote it, unescaped and cleaned; a link is stored as written (it is simply not a place).
    assert.deepEqual(await where(), { Dentist: 'Greenway Dental, 4 Mill Lane, Anytown', Review: 'Harbour Offices, Room 2', Standup: null, Sync: 'https://meet.example/abc' });
    assert.equal((await own.api('/profile', { method: 'PUT', body: { values: { 'places.enabled': false } } })).status, 200);
    await sync();
    assert.deepEqual(await where(), { Dentist: null, Review: null, Standup: null, Sync: null });
    assert.equal((await own.api('/profile', { method: 'PUT', body: { values: { 'places.enabled': null } } })).status, 200);
    await sync();
    assert.equal((await where()).Dentist, 'Greenway Dental, 4 Mill Lane, Anytown');
  });

  const besideIt = (fn) => {
    const db = new Database(path.join(own.dataDir, 'flow.db'));
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const plans = () => besideIt((db) => db.prepare("SELECT COUNT(*) AS n FROM plans WHERE reason = 'calendar.synced'").get().n);
  const ways = async () => Object.fromEntries((await own.api('/events')).data.filter((e) => e.source_id).map((e) => [e.title, [e.way.before_minutes, e.way.after_minutes, e.way.from]]));

  test('S-23: a feed that moves an event moves its way; one that changes its location takes the new place\'s way, or none, and replans once', async () => {
    besideIt((db) => db.prepare(`INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at) VALUES
      ('greenway dental, 4 mill lane, anytown', 'Greenway Dental, 4 Mill Lane, Anytown', 40, 30, 1, 1), ('harbour offices, room 2', 'Harbour Offices, Room 2', 20, 10, 1, 1)`).run());
    const one = (start, location) => located(['d1', 'Dentist', start, location]);
    assert.equal((await own.api('/tasks', { method: 'POST', body: { title: 'Report', duration_minutes: 1200, category: 'work' } })).status, 200);
    cal.on('GET /located.ics', { body: one(AT + 26 * H, 'Greenway Dental\\, 4 Mill Lane\\, Anytown') });
    await sync();
    assert.deepEqual(await ways(), { Dentist: [40, 30, 'place'] });
    // Moved: the same way, around the new time; one replan.
    let was = plans();
    cal.on('GET /located.ics', { body: one(AT + 50 * H, 'Greenway Dental\\, 4 Mill Lane\\, Anytown') });
    const moved = (await sync()).data.schedule;
    assert.equal(plans(), was + 1);
    assert.deepEqual(await ways(), { Dentist: [40, 30, 'place'] });
    assert.ok(moved.blocks.some((b) => b.start_ts < AT + 50 * H - 40 * MIN), 'work is planned that morning');
    assert.deepEqual(moved.blocks.filter((b) => b.start_ts < AT + 51 * H + 30 * MIN && b.end_ts > AT + 50 * H - 40 * MIN), []);
    // Relocated to a known place: its way; one replan.
    was = plans();
    cal.on('GET /located.ics', { body: one(AT + 50 * H, 'Harbour Offices\\, Room 2') });
    await sync();
    assert.equal(plans(), was + 1, 'a changed location alone replans once');
    assert.deepEqual(await ways(), { Dentist: [20, 10, 'place'] });
    // Relocated to a place with no way: none, and it is known to be unknown.
    was = plans();
    cal.on('GET /located.ics', { body: one(AT + 50 * H, 'Riverside Physio') });
    await sync();
    assert.equal(plans(), was + 1);
    assert.deepEqual(await ways(), { Dentist: [0, 0, null] });
    assert.equal((await own.api('/events')).data.find((e) => e.title === 'Dentist').way.known, false);
    // The same feed again: nothing changed, no plan stored.
    was = plans();
    await sync();
    assert.equal(plans(), was);
    await quiet(own);
  });

  test('a feed that adds or drops a location keeps a stated number', async () => {
    const one = (location) => located(['r9', 'Review', AT + 74 * H, location]);
    cal.on('GET /located.ics', { body: one('Harbour Offices\\, Room 2') });
    await sync();
    const id = (await own.api('/events')).data.find((e) => e.title === 'Review').id;
    besideIt((db) => db.prepare('UPDATE events SET travel_set = 1, travel_before_minutes = 50, travel_after_minutes = 5 WHERE id = ?').run(id));
    assert.deepEqual((await ways()).Review, [50, 5, 'own']);
    // Dropped: the event falls back to its own columns, the stated number.
    cal.on('GET /located.ics', { body: one(undefined) });
    await sync();
    assert.deepEqual((await ways()).Review, [50, 5, 'own']);
    // Added again: still the owner's number.
    cal.on('GET /located.ics', { body: one('Harbour Offices\\, Room 2') });
    await sync();
    assert.deepEqual((await ways()).Review, [50, 5, 'own']);
    await quiet(own);
  });

  // A feed never removes the owner's number: a calendar that respells, relocates or fills in a
  // location says nothing of the travel the owner typed for that event.
  test('a number the owner typed survives a respelling, a relocation, and TBD → an address', async () => {
    const one = (location) => located(['r8', 'Visit', AT + 98 * H, location]);
    cal.on('GET /located.ics', { body: one('TBD') });
    await sync();
    const id = (await own.api('/events')).data.find((e) => e.title === 'Visit').id;
    besideIt((db) => db.prepare('UPDATE events SET travel_set = 1, travel_before_minutes = 50, travel_after_minutes = 5 WHERE id = ?').run(id));
    assert.deepEqual((await ways()).Visit, [50, 5, 'own']);
    for (const text of ['Harbour Offices\\, Room 2', 'Harbour Offices\\, Room Two', 'Harbour Offices\\, Room Two\\, 9 Quay Street', 'Zoom', 'Teams', 'Riverside Physio']) {
      cal.on('GET /located.ics', { body: one(text) });
      await sync();
      const row = besideIt((db) => db.prepare('SELECT travel_set, travel_before_minutes, travel_after_minutes FROM events WHERE id = ?').get(id));
      assert.deepEqual(row, { travel_set: 1, travel_before_minutes: 50, travel_after_minutes: 5 }, text);
      assert.deepEqual((await ways()).Visit, [50, 5, 'own'], text);
    }
    await quiet(own);
  });

  // The plan's "a sync writes no journal line" is of the events a sync writes: no act, no image. The
  // route's own audit line ("A calendar was read again", Phase 7) was written before this phase and is
  // kept; it names no event and holds no location.
  test('a sync writes no journal line', async () => {
    const was = journal();
    cal.on('GET /located.ics', { body: located(...FEED.map(([uid, title, start, location]) => [uid, title, start + 30 * MIN, location ? `${location} (moved)` : undefined])) });
    assert.equal((await sync()).status, 200);
    assert.equal((await where()).Review, 'Harbour Offices, Room 2 (moved)');
    const now = journal();
    assert.equal(now.images, was.images, 'no image');
    assert.deepEqual(now.lines.slice(was.lines.length), [{ verb: 'audit', summary: 'A calendar was read again', undoable: 0, reason: null }], 'only the audit line the sync route always wrote');
    assert.ok(!JSON.stringify(now.lines).includes('Harbour') && !JSON.stringify(now.lines).includes('Greenway'), 'no location in any line');
    await quiet(own);
  });
});
