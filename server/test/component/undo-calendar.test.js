// Component: undo and calendars, against a fake CalDAV server. An undo never fights the next sync:
// what a calendar owns (imported events) is never written by an undo, and an act taken back on
// Flow's side is pushed once, after which a sync changes nothing more.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from '../support/server.js';
import { startFake } from '../support/fakes.js';
import { toIcsUtc } from '../../src/ics.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const H = 60 * 60 * 1000;
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end) => Object.fromEntries(WEEK.map((d) => [d, { enabled: true, start, end }]));
let server;
let cal;

const ics = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0',
  ...events.flatMap(([uid, title, start]) => ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${title}`, `DTSTART:${toIcsUtc(start)}`, `DTEND:${toIcsUtc(start + H)}`, 'END:VEVENT']),
  'END:VCALENDAR', ''].join('\r\n');
const multistatus = (text) => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
<d:response><d:href>/cal/a.ics</d:href><d:propstat><d:prop><c:calendar-data>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</c:calendar-data></d:prop></d:propstat></d:response>
</d:multistatus>`;
const send = (method, p, body) => server.api(p, { method, body });
const remote = (...events) => {
  cal.on('REPORT /dav/work', { status: 207, body: multistatus(ics(...events)) });
  cal.on('PUT /dav/work/*', { status: 201 });
  cal.on('DELETE /dav/work/*', { status: 204 });
};
const sync = async (id) => (await send('POST', `/sources/${id}/sync`)).data;
const imported = async () => (await server.api('/events')).data.filter((e) => e.source_id).map((e) => [e.title, e.start_ts, e.end_ts]);
const undo = (id) => send('POST', `/journal/${id}/undo`);

before(async () => {
  cal = await startFake();
  server = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'undo-calendar-secret' });
  await clearSeed(server);
  await send('PUT', '/settings', { workHours: every('00:00', '24:00') });
});
after(async () => {
  await server?.stop();
  await cal?.stop();
});
beforeEach(async () => {
  for (const s of (await server.api('/sources')).data) await send('DELETE', `/sources/${s.id}`);
  for (const t of (await server.api('/tasks')).data) await send('DELETE', `/tasks/${t.id}`);
  for (const e of (await server.api('/events')).data.filter((x) => !x.source_id)) await send('DELETE', `/events/${e.id}`);
  cal.reset();
});

describe('undo and a two-way calendar', () => {
  test('a task deleted and taken back is pushed again where it was, and the next sync changes nothing', async () => {
    const meeting = Math.ceil((clock() + 26 * H) / H) * H;
    remote(['dav-1', 'Planning', meeting]);
    const { data: created } = await send('POST', '/tasks', { title: 'Deep work', duration_minutes: 60 });
    const { data: added } = await send('POST', '/sources', { name: 'Two-way', type: 'caldav', url: `${cal.url}/dav/work`, push_enabled: true });
    assert.equal(added.sync.ok, true);
    const pushed = cal.calls.filter((c) => c.method === 'PUT').map((c) => c.path).sort();
    assert.ok(pushed.length >= 1);
    const { data: deleted } = await send('DELETE', `/tasks/${created.task.id}`);
    cal.reset();
    remote(['dav-1', 'Planning', meeting]);
    const gone = await sync(added.source.id);
    assert.equal(gone.push.removed, pushed.length, 'the blocks of the deleted task are removed remotely');
    const back = await undo(deleted.journal.id);
    assert.equal(back.status, 200, JSON.stringify(back.data));
    cal.reset();
    remote(['dav-1', 'Planning', meeting]);
    const again = await sync(added.source.id);
    assert.equal(again.push.ok, true);
    assert.deepEqual(cal.calls.filter((c) => c.method === 'PUT').map((c) => c.path).sort(), pushed, 'the same remote entries, none new');
    // No fight: one more sync pushes and removes nothing, and the task is still back.
    cal.reset();
    remote(['dav-1', 'Planning', meeting]);
    assert.deepEqual((await sync(added.source.id)).push, { ok: true, pushed: 0, removed: 0 });
    assert.equal((await server.api('/tasks')).data.filter((t) => t.id === created.task.id).length, 1);
    assert.deepEqual(await imported(), [['Planning', meeting, meeting + H]]);
  });

  test('an undo after a sync leaves what the calendar brought as the calendar has it', async () => {
    const meeting = Math.ceil((clock() + 26 * H) / H) * H;
    remote(['dav-1', 'Planning', meeting]);
    const { data: added } = await send('POST', '/sources', { name: 'Two-way', type: 'caldav', url: `${cal.url}/dav/work`, push_enabled: true });
    const { data: lunch } = await send('POST', '/events', { title: 'Lunch', start_ts: meeting + 3 * H, end_ts: meeting + 4 * H });
    // The calendar moves its meeting and adds one; then the owner's act is taken back.
    cal.reset();
    remote(['dav-1', 'Planning (moved)', meeting + H], ['dav-2', 'Retro', meeting + 5 * H]);
    await sync(added.source.id);
    const brought = await imported();
    assert.equal((await undo(lunch.journal.id)).status, 200);
    assert.deepEqual(await imported(), brought, 'the undo wrote nothing the calendar owns');
    assert.equal((await server.api('/events')).data.some((e) => e.id === lunch.event.id), false);
    cal.reset();
    remote(['dav-1', 'Planning (moved)', meeting + H], ['dav-2', 'Retro', meeting + 5 * H]);
    await sync(added.source.id);
    assert.deepEqual(await imported(), brought, 'the next sync agrees');
  });

  test('a change to an imported event is recorded but cannot be taken back: the calendar owns it', async () => {
    const meeting = Math.ceil((clock() + 26 * H) / H) * H;
    remote(['dav-1', 'Planning', meeting]);
    const { data: added } = await send('POST', '/sources', { name: 'Two-way', type: 'caldav', url: `${cal.url}/dav/work`, push_enabled: true });
    const [event] = (await server.api('/events')).data.filter((e) => e.source_id);
    const { status, data } = await send('PATCH', `/events/${event.id}`, { travel_before_minutes: 30 });
    assert.equal(status, 200, JSON.stringify(data));
    assert.deepEqual([data.journal.undoable, data.journal.why_not ?? (await server.api(`/journal/${data.journal.id}`)).data.why_not], [false, 'calendar']);
    const refused = await undo(data.journal.id);
    assert.deepEqual([refused.status, refused.data.code], [409, 'not_undoable']);
    cal.reset();
    remote(['dav-1', 'Planning', meeting]);
    await sync(added.source.id);
    assert.deepEqual(await imported(), [['Planning', meeting, meeting + H]]);
  });
});
