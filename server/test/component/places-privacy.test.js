// Component: where events are goes nowhere, no token reaches it, and Clear is real (Phase 12a; PL10,
// PL11, PL12). A server whose clock is pinned (support/clock.js) and whose hours are open all day,
// with a short tick. A marker is in every location: the calendar's (MKFEEDPLACE) and the owner's own
// (MKOWNPLACE). Each is taught a way there; an event at the calendar's place is near enough for its
// time to leave to be said. Then every way out is read for a marker: the nudges, the journal, the
// briefs, the spoken answers, the model's requests, the published feed, a buddy's payload and the
// server's own output. Last, the place is cleared, then everything, and every table is scanned.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, quiet, waitFor } from '../support/server.js';
import { pinnedClock } from '../support/clock.js';
import { startFake } from '../support/fakes.js';
import { startFakeModel } from '../support/fake-model.js';
import { toIcsUtc } from '../../src/ics.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
/** Monday 7 January 2030, 8 AM UTC, running on. */
const AT = Date.UTC(2030, 0, 7, 8);
const FEED_PLACE = 'Greenway Dental MKFEEDPLACE';
const OWN_PLACE = 'Harbour Offices MKOWNPLACE';
const MARKERS = ['MKFEEDPLACE', 'MKOWNPLACE'];
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end) => Object.fromEntries(WEEK.map((d) => [d, { enabled: true, start, end }]));

let server;
let cal;
let model;
let buddy;
let source;

const besideIt = (fn) => {
  const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
/** Which marker `text` holds. */
const held = (text) => MARKERS.filter((m) => String(text).includes(m));
/** Every text value of every table that holds a marker, as `table.column`. */
const scan = () => besideIt((db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().flatMap(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all()
  .flatMap((row) => Object.entries(row).filter(([, v]) => typeof v === 'string' && held(v).length).map(([k, v]) => `${name}.${k} ${held(v).join(',')}`))));
/** The calendar's feed: the far event, and once `near`, the near one too. */
const feed = ({ near = true } = {}) => ['BEGIN:VCALENDAR', 'VERSION:2.0',
  ...[['d1', 'Dentist', AT + 30 * H], ...(near ? [['d2', 'Checkup', AT + 50 * MIN]] : [])].flatMap(([uid, title, start]) => ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${title}`,
    `DTSTART:${toIcsUtc(start)}`, `DTEND:${toIcsUtc(start + H)}`, `LOCATION:${FEED_PLACE}`, 'END:VEVENT']),
  'END:VCALENDAR', ''].join('\r\n');
const post = (p, body) => server.api(p, { method: 'POST', body });
const as = (token, p, { method = 'GET', body } = {}) => server.api(p, { method, body, auth: false, headers: { Authorization: `Bearer ${token}` } });
const sync = () => post(`/sources/${source}/sync`);
/** The newest leave row of `id` at its start, read by its key once it says leave by, remembered (a pass may come between two requests: E1 of 12b). */
const rememberedLeave = (id, start) => waitFor(() => besideIt((db) => db.prepare("SELECT id, detail, reason FROM nudges WHERE key = ?").all(`leave:${id}:${start}`)
  .find((r) => JSON.parse(r.reason).some((t) => t.term === 'leave_by' && t.remembered === true))), { what: 'the leave of the near event, by its remembered way' });

before(async () => {
  [cal, model, buddy] = await Promise.all([startFake(), startFakeModel(), startFake()]);
  server = await startServer({ ...pinnedClock(AT), APP_PASSWORD: 'pw', TICK_MS: '200', CAPTURE_TICK_MS: '100000' });
  await clearSeed(server);
  assert.equal((await server.api('/settings', { method: 'PUT', body: { workHours: every('00:00', '24:00'), personalHours: every('00:00', '24:00'), ollama: { url: model.url, model: 'm' } } })).status, 200);
  assert.equal((await server.api('/profile', { method: 'PUT', body: { values: { 'nudge.lead_minutes': 15 } } })).status, 200);
  await waitFor(() => besideIt((db) => db.prepare("SELECT value FROM kv WHERE key = 'nudges_armed_at'").get()), { what: 'the first pass' });
  // The feed holds only the later event at first; the calendar's place is taught by the owner's travel
  // on it; only then does the near event arrive, at a place already known: it never exists without
  // its way, so no pass can store its row before the way is known (E1 of 12b).
  cal.on('GET /feed.ics', { headers: { 'Content-Type': 'text/calendar' }, body: feed({ near: false }) });
  source = (await post('/sources', { name: 'Work', url: `${cal.url}/feed.ics` })).data.source.id;
  const dentist = (await server.api('/events')).data.find((e) => e.title === 'Dentist');
  assert.equal((await server.api(`/events/${dentist.id}`, { method: 'PATCH', body: { travel_before_minutes: 40, travel_after_minutes: 30 } })).data.place.learned, true);
  cal.on('GET /feed.ics', { headers: { 'Content-Type': 'text/calendar' }, body: feed() });
  assert.equal((await sync()).status, 200);
  assert.ok((await server.api('/events')).data.some((e) => e.title === 'Checkup'));
  // The owner's own place, given with Where and travel.
  const own = await post('/events', { title: 'Review', start_ts: AT + 28 * H, end_ts: AT + 29 * H, location: OWN_PLACE, travel_before_minutes: 20 });
  assert.equal(own.data.place.learned, true);
  assert.equal((await post('/tasks', { title: 'Report', duration_minutes: 120, category: 'work' })).status, 200);
});
after(async () => {
  await server?.stop();
  await Promise.all([cal?.stop(), model?.close(), buddy?.stop()]);
});

test('PL10: the text goes nowhere: no nudge, journal line, brief, spoken answer, prompt, published feed, buddy payload or log line holds it', async () => {
  // The near event's time to leave, by its place's way, is said.
  const checkup = (await server.api('/events')).data.find((e) => e.title === 'Checkup');
  assert.deepEqual([checkup.way.before_minutes, checkup.way.from], [40, 'place']);
  await rememberedLeave(checkup.id, checkup.start_ts);
  const nudges = besideIt((db) => db.prepare('SELECT title, body, detail, reason FROM nudges').all());
  assert.ok(nudges.length > 0);
  assert.deepEqual(nudges.filter((n) => held(JSON.stringify(n)).length), [], 'no nudge');
  assert.deepEqual(held(JSON.stringify((await server.api('/nudges')).data)), []);
  assert.deepEqual(besideIt((db) => db.prepare('SELECT summary, reason FROM journal').all()).filter((l) => held(JSON.stringify(l)).length), [], 'no journal line');
  assert.deepEqual(held(JSON.stringify((await server.api('/journal?limit=100')).data.entries.map((e) => [e.summary, e.reason]))), []);
  for (const kind of ['morning', 'evening', 'week']) {
    const brief = await server.api(`/briefing?kind=${kind}`);
    assert.equal(brief.status, 200, kind);
    assert.deepEqual(held(JSON.stringify(brief.data)), [], kind);
  }
  // A say token's every answer (PL11 too).
  const say = (await post('/tokens', { name: 'Speaker', scopes: ['say'] })).data.token;
  for (const text of ["what's next", 'when do I need to leave', "what's on today", 'good morning', 'how did my week go', 'what is my day like tomorrow']) {
    const answer = await as(say, '/say', { method: 'POST', body: { text } });
    assert.ok(answer.status === 200 || answer.status === 201, text);
    assert.deepEqual(held(JSON.stringify(answer.data)), [], text);
  }
  // The model: a dialog and a thought sorted.
  assert.equal((await post('/ai/assist', { messages: [{ role: 'user', content: 'what is my day like' }] })).status, 200);
  await post('/capture', { text: 'buy milk', wait_ms: 3000 });
  assert.ok(model.requests.length >= 2);
  assert.deepEqual(model.requests.filter((r) => held(JSON.stringify(r)).length), [], 'no body sent to the model');
  // The published feed.
  const token = (await server.api('/feed-info')).data.token;
  const published = await (await fetch(`${server.url}/api/feed/${token}.ics`)).text();
  assert.match(published, /BEGIN:VCALENDAR/);
  assert.match(published, /SUMMARY:Review/, 'the owner\'s event is published');
  assert.deepEqual(held(published), []);
  assert.ok(!/^LOCATION/m.test(published));
  // A buddy's payload, both ways.
  const sam = (await post('/buddies', { name: 'Sam', url: `${buddy.url}/` })).data;
  buddy.on('POST /api/federation/propose', { json: { ok: true, scheduled_start: AT + 3 * H } });
  assert.equal((await post(`/buddies/${sam.id}/propose`, { title: 'Help me move', duration_minutes: 30 })).status, 200);
  assert.deepEqual(held(JSON.stringify(buddy.calls.map((c) => c.json))), []);
  const incoming = await fetch(`${server.url}/api/federation/propose`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-flow-secret': sam.secret }, body: JSON.stringify({ title: 'Pair on it', duration_minutes: 30, category: 'work' }) });
  assert.deepEqual(held(await incoming.text()), []);
  // Nothing the server wrote to its output.
  assert.deepEqual(held(server.logs.join('')), []);
  await quiet(server);
});

test('why, for a remembered leave, names the minutes and no place; the pending list and Today\'s next commitment hold no location', async () => {
  const checkup = (await server.api('/events')).data.find((e) => e.title === 'Checkup');
  const row = await rememberedLeave(checkup.id, checkup.start_ts);
  assert.match(row.detail, /^‘Checkup’ at 8:50 AM\. Leave by 8:10 AM, as last time\.$/);
  const { status, data } = await server.api(`/explain?type=nudge&id=${row.id}`);
  assert.equal(status, 200);
  assert.ok(data.because.endsWith('The way there is 40 minutes, as you gave it the last time for this place.'), data.because);
  assert.deepEqual(data.reasons.find((t) => t.term === 'leave_by').remembered, true);
  assert.deepEqual(held(JSON.stringify(data)), []);
  const pending = await server.api('/nudges/pending');
  assert.equal(pending.status, 200);
  assert.deepEqual(held(JSON.stringify(pending.data)), []);
  // Today's next commitment is the owner's own page: it says where, and the way and where it came from.
  const next = (await server.api('/today')).data.next_commitment;
  assert.deepEqual([next.id, next.location, next.way], [checkup.id, FEED_PLACE, { minutes: 40, from: 'place', label: FEED_PLACE }]);
  await quiet(server);
});

test('PL11: no token scope reaches the places or the events; a read token\'s status and plan, and the revision, hold no marker', async () => {
  for (const scopes of [['read'], ['say'], ['capture'], ['notify'], ['say', 'read', 'capture']]) {
    const token = (await post('/tokens', { name: `Scoped ${scopes.join(' ')}`, scopes })).data.token;
    for (const [method, p, body] of [['GET', '/places'], ['PUT', '/places', { key: 'x', before_minutes: 1, after_minutes: 1 }], ['POST', '/places/clear', { all: true }], ['GET', '/events'], ['PATCH', '/events/x', { location: 'x' }]]) {
      assert.equal((await as(token, p, { method, body })).status, 403, `${scopes} ${method} ${p}`);
    }
  }
  const read = (await post('/tokens', { name: 'Reader', scopes: ['read'] })).data.token;
  const status = await as(read, '/status');
  assert.equal(status.status, 200);
  assert.deepEqual(status.data.places, { enabled: true, known: 2 });
  assert.deepEqual(held(JSON.stringify(status.data)), []);
  const schedule = await as(read, '/schedule');
  assert.equal(schedule.status, 200);
  assert.deepEqual(held(JSON.stringify(schedule.data)), []);
  assert.deepEqual(held(JSON.stringify((await server.api('/revision')).data)), []);
  assert.equal((await post('/places/clear', { all: true })).status, 200, 'still there for a full sign-in');
  await quiet(server);
});

test('PL12: a clear of one place leaves its text only where events are; all with where events are leaves none, the switch is off and the next sync stores none; on again, it does', async () => {
  // PL11 cleared every way; teach both again.
  const events = (await server.api('/events')).data;
  const dentist = events.find((e) => e.title === 'Dentist');
  await server.api(`/events/${dentist.id}`, { method: 'PATCH', body: { travel_before_minutes: 45, travel_after_minutes: 30 } });
  const review = events.find((e) => e.title === 'Review');
  await server.api(`/events/${review.id}`, { method: 'PATCH', body: { travel_before_minutes: 25 } });
  assert.equal((await server.api('/places')).data.places.length, 2);
  // One place: the calendar's text is where its events are and nowhere else.
  const key = (await server.api('/places')).data.places.find((p) => p.label === FEED_PLACE).key;
  assert.equal((await post('/places/clear', { key })).data.removed, 1);
  assert.deepEqual(scan().filter((s) => s.includes('MKFEEDPLACE')), ['events.location MKFEEDPLACE', 'events.location MKFEEDPLACE']);
  // The owner's own place: the event's own row and its journal images (as its title is), until all is cleared.
  const ownKey = (await server.api('/places')).data.places[0].key;
  assert.equal((await post('/places/clear', { key: ownKey })).data.removed, 1);
  assert.deepEqual([...new Set(scan().filter((s) => s.includes('MKOWNPLACE')).map((s) => s.split(' ')[0]))].sort(), ['events.location', 'journal_changes.after', 'journal_changes.before']);
  // Everything, and where every event is.
  const all = await post('/places/clear', { all: true, locations: true });
  assert.equal(all.status, 200);
  assert.deepEqual(scan(), [], 'no column of any table holds any marker');
  // Nor the file's bytes: deleted text is overwritten (secure_delete) and the write-ahead log is
  // checkpointed and emptied by the clear, so no unused page or log frame still holds it.
  const bytes = ['flow.db', 'flow.db-wal'].map((f) => path.join(server.dataDir, f)).filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f).toString('latin1'));
  for (const marker of MARKERS) assert.ok(bytes.every((b) => !b.includes(marker)), `${marker} is in the database file`);
  assert.equal((await server.api('/places')).data.enabled, false);
  assert.equal((await sync()).status, 200);
  assert.deepEqual(scan(), [], 'the next sync stores none');
  assert.deepEqual((await server.api('/events')).data.filter((e) => e.source_id).map((e) => e.location), [null, null]);
  // Switched on again: the next sync stores them.
  assert.equal((await server.api('/profile', { method: 'PUT', body: { values: { 'places.enabled': true } } })).status, 200);
  await sync();
  assert.deepEqual((await server.api('/events')).data.filter((e) => e.source_id).map((e) => e.location), [FEED_PLACE, FEED_PLACE]);
  await quiet(server);
});
