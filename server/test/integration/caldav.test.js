// Two-way sync against a real CalDAV server (Radicale).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed, startRadicale } from './helpers.js';
import { buildVEvent } from '../../src/ics.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

let clock = runningFrom(MONDAY_9);

const H = 60 * 60 * 1000;
let radicale;
let server;
let calUrl;

async function dav(method, url, body, headers = {}) {
  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/xml; charset=utf-8', ...headers }, body });
  return { status: res.status, text: await res.text() };
}

/** UIDs of every event currently stored in the CalDAV calendar. */
async function remoteUids() {
  const { text } = await dav('REPORT', calUrl, `<?xml version="1.0" encoding="utf-8"?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><C:calendar-data/></D:prop>
  <C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"/></C:comp-filter></C:filter>
</C:calendar-query>`, { Depth: '1' });
  return [...text.matchAll(/UID:([^\r\n<]+)/g)].map((m) => m[1].trim());
}

before(async () => {
  radicale = await startRadicale();
  if (!radicale) return;
  calUrl = `${radicale.url}/flowtest/work/`;
  // Principal collection first, then the calendar inside it.
  const parent = await dav('MKCOL', `${radicale.url}/flowtest/`);
  assert.ok([201, 405].includes(parent.status), `MKCOL parent → ${parent.status} ${parent.text}`);
  const mk = await dav('MKCOL', calUrl, `<?xml version="1.0" encoding="utf-8"?>
<D:mkcol xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:set><D:prop>
    <D:resourcetype><D:collection/><C:calendar/></D:resourcetype>
    <D:displayname>Work</D:displayname>
  </D:prop></D:set>
</D:mkcol>`);
  assert.ok([201, 405].includes(mk.status), `MKCOL → ${mk.status} ${mk.text}`);

  // Someone else's meeting already in the calendar, tomorrow 10:00 UTC.
  const start = new Date(clock());
  start.setUTCDate(start.getUTCDate() + 1);
  start.setUTCHours(10, 0, 0, 0);
  const put = await fetch(`${calUrl}team-sync.ics`, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/calendar; charset=utf-8' },
    body: buildVEvent('team-sync', start.getTime(), start.getTime() + H, 'Team sync'),
  });
  assert.ok(put.ok, `PUT → ${put.status}`);

  clock = runningFrom(MONDAY_9);
  server = await startServer(pinnedClock(MONDAY_9));
  await clearSeed(server);
});
after(async () => {
  await server?.stop();
  await radicale?.stop();
});

test('two-way CalDAV: imports remote events and pushes Flow blocks back', async (t) => {
  if (!radicale) return t.skip('Radicale not available (pip install radicale, or set RADICALE_URL)');

  await server.api('/tasks', { method: 'POST', body: { title: 'Quarterly plan', duration_minutes: 60 } });
  const { status, data } = await server.api('/sources', {
    method: 'POST',
    body: { name: 'Radicale', type: 'caldav', url: calUrl, push_enabled: true },
  });
  assert.equal(status, 200);
  assert.deepEqual(data.sync, { ok: true, imported: 1 });
  assert.equal(data.push.ok, true);
  assert.ok(data.push.pushed >= 1);

  const uids = await remoteUids();
  assert.ok(uids.includes('team-sync'));
  assert.ok(uids.some((u) => u.startsWith('flow-')), `Flow blocks pushed: ${uids}`);

  // Re-sync must not import Flow's own blocks back (no feedback loop).
  const { data: source } = await server.api('/sources');
  const again = await server.api(`/sources/${source[0].id}/sync`, { method: 'POST' });
  assert.deepEqual(again.data.sync, { ok: true, imported: 1 });
  const { data: events } = await server.api('/events');
  assert.deepEqual(events.map((e) => e.title), ['Team sync']);
});

test('a block that moves keeps its remote entry', async (t) => {
  if (!radicale) return t.skip('Radicale not available');
  const { data: [source] } = await server.api('/sources');
  const { data: [task] } = await server.api('/tasks');
  await server.api(`/sources/${source.id}/sync`, { method: 'POST' });
  const before = (await remoteUids()).sort();
  const [block] = (await server.api('/schedule')).data.blocks.filter((b) => b.task_id === task.id);
  // A meeting of Flow's own on top of the block moves it.
  const { data: event } = await server.api('/events', { method: 'POST', body: { title: 'In the way', start_ts: block.start_ts, end_ts: block.end_ts } });
  const moved = event.schedule.blocks.find((b) => b.id === block.id);
  assert.notEqual(moved.start_ts, block.start_ts);
  await server.api(`/sources/${source.id}/sync`, { method: 'POST' });
  assert.deepEqual((await remoteUids()).sort(), before, 'the same entries, none added or removed');
  await server.api(`/events/${event.event.id}`, { method: 'DELETE' });
});

test('completing a task removes its pushed block remotely', async (t) => {
  if (!radicale) return t.skip('Radicale not available');
  const { data: tasks } = await server.api('/tasks');
  await server.api(`/tasks/${tasks[0].id}`, { method: 'PATCH', body: { status: 'done' } });
  const { data: [source] } = await server.api('/sources');
  await server.api(`/sources/${source.id}/sync`, { method: 'POST' });
  const uids = await remoteUids();
  assert.equal(uids.some((u) => u.startsWith(`flow-${tasks[0].id}`)), false);
  assert.ok(uids.includes('team-sync'), 'remote events are untouched');
});

test('deleting the source cleans up everything Flow pushed', async (t) => {
  if (!radicale) return t.skip('Radicale not available');
  await server.api('/tasks', { method: 'POST', body: { title: 'Another', duration_minutes: 30 } });
  const { data: [source] } = await server.api('/sources');
  await server.api(`/sources/${source.id}/sync`, { method: 'POST' });
  assert.ok((await remoteUids()).some((u) => u.startsWith('flow-')));
  await server.api(`/sources/${source.id}`, { method: 'DELETE' });
  assert.deepEqual(await remoteUids(), ['team-sync']);
});
