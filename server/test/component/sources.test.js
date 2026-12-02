// Component: calendar import (ICS feeds, CalDAV) and two-way push, against
// fake calendar servers that can be told to fail.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from '../support/server.js';
import { startFake, UNREACHABLE } from '../support/fakes.js';
import { toIcsUtc } from '../../src/ics.js';

const H = 60 * 60 * 1000;
let server;
let cal;

const ics = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0',
  ...events.flatMap(([uid, title, start]) => ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${title}`, `DTSTART:${toIcsUtc(start)}`, `DTEND:${toIcsUtc(start + H)}`, 'END:VEVENT']),
  'END:VCALENDAR', ''].join('\r\n');
const multistatus = (text) => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
<d:response><d:href>/cal/a.ics</d:href><d:propstat><d:prop><c:calendar-data>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</c:calendar-data></d:prop></d:propstat></d:response>
</d:multistatus>`;

const tomorrow = () => Date.now() + 24 * H;
const addSource = (body) => server.api('/sources', { method: 'POST', body });
const sources = async () => (await server.api('/sources')).data;
const syncedEvents = async () => (await server.api('/events')).data.filter((e) => e.source_id);

before(async () => {
  cal = await startFake();
  server = await startServer();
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
