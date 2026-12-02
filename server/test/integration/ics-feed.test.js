// Calendar import from a real ICS feed served over real HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer, clearSeed, freePort, overlaps } from './helpers.js';
import { toIcsUtc } from '../../src/ics.js';

const H = 60 * 60 * 1000;
let server;
let feed;
let feedUrl;
let calendarText = '';

// Next weekday at 09:00 UTC (the server runs with TZ=UTC, default work hours 09–17).
function nextWeekdayAt9() {
  const d = new Date();
  d.setUTCHours(9, 0, 0, 0);
  do d.setUTCDate(d.getUTCDate() + 1); while ([0, 6].includes(d.getUTCDay()));
  return d.getTime();
}

before(async () => {
  const port = await freePort();
  feed = http.createServer((req, res) => {
    if (req.url === '/cal.ics') {
      res.writeHead(200, { 'Content-Type': 'text/calendar' });
      res.end(calendarText);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => feed.listen(port, '127.0.0.1', r));
  feedUrl = `http://127.0.0.1:${port}`;
  server = await startServer();
  await clearSeed(server);
});
after(async () => {
  await server?.stop();
  await new Promise((r) => feed.close(r));
});

test('imports events from an ICS feed and schedules around them', async () => {
  const day = nextWeekdayAt9();
  calendarText = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:busy-morning', 'SUMMARY:Offsite', `DTSTART:${toIcsUtc(day)}`, `DTEND:${toIcsUtc(day + 8 * H)}`, 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:flow-should-be-ignored', 'SUMMARY:Our own block', `DTSTART:${toIcsUtc(day)}`, `DTEND:${toIcsUtc(day + H)}`, 'END:VEVENT',
    'END:VCALENDAR', '',
  ].join('\r\n');

  const { status, data } = await server.api('/sources', {
    method: 'POST',
    body: { name: 'Work calendar', type: 'ics', url: `${feedUrl}/cal.ics` },
  });
  assert.equal(status, 200);
  assert.deepEqual(data.sync, { ok: true, imported: 1 }, 'flow-* UIDs are never re-imported');

  const { data: events } = await server.api('/events');
  const offsite = events.find((e) => e.title === 'Offsite');
  assert.ok(offsite?.source_id, 'imported event is linked to its source');

  // A full-day task must not land on the offsite day.
  const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Big push', duration_minutes: 16 * 60, min_chunk_minutes: 60 } });
  for (const b of created.schedule.blocks) assert.equal(overlaps(b, offsite), false);

  // Synced events are read-only.
  assert.equal((await server.api(`/events/${offsite.id}`, { method: 'PATCH', body: { title: 'x' } })).status, 400);
  assert.equal((await server.api(`/events/${offsite.id}`, { method: 'DELETE' })).status, 400);
});

test('re-sync picks up changes from the feed', async () => {
  const { data: [source] } = await server.api('/sources');
  calendarText = calendarText.replace('SUMMARY:Offsite', 'SUMMARY:Offsite (moved)');
  const { data } = await server.api(`/sources/${source.id}/sync`, { method: 'POST' });
  assert.equal(data.sync.ok, true);
  const { data: events } = await server.api('/events');
  assert.deepEqual(events.filter((e) => e.source_id).map((e) => e.title), ['Offsite (moved)']);
});

test('a broken feed records the error instead of wiping data', async () => {
  const { data } = await server.api('/sources', { method: 'POST', body: { name: 'Broken', type: 'ics', url: `${feedUrl}/missing.ics` } });
  assert.equal(data.sync.ok, false);
  const { data: sources } = await server.api('/sources');
  assert.match(sources.find((s) => s.name === 'Broken').last_error, /404/);
});

test('removing a source removes its events', async () => {
  const { data: sources } = await server.api('/sources');
  for (const s of sources) await server.api(`/sources/${s.id}`, { method: 'DELETE' });
  const { data: events } = await server.api('/events');
  assert.equal(events.filter((e) => e.source_id).length, 0);
});
