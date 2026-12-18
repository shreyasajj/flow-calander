// Component: where an event is, and the way there remembered for it (Phase 12a), over HTTP on a real
// server whose clock is pinned (support/clock.js) and whose hours are open all day. Imported events
// are written beside the server as a sync leaves them (the calendar's text, nothing typed).
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, quiet } from '../support/server.js';
import { pinnedClock } from '../support/clock.js';
import { UNREACHABLE } from '../support/fakes.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
/** Monday 7 January 2030, 8 AM UTC, running on. */
const AT = Date.UTC(2030, 0, 7, 8);
const DENTAL = 'Greenway Dental, 4 Mill Lane, Anytown';
const DENTAL_KEY = 'greenway dental, 4 mill lane, anytown';
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end) => Object.fromEntries(WEEK.map((d) => [d, { enabled: true, start, end }]));

let server;
const besideIt = (fn) => {
  const db = new Database(path.join(server.dataDir, 'flow.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
let n = 0;
/** An imported event, as a sync leaves it: the calendar's location, nothing typed. → its id */
const imported = (title, start, location) => {
  const id = `imp${++n}`;
  besideIt((db) => db.prepare(`INSERT INTO events (id, title, start_ts, end_ts, color, created_at, source_id, external_uid, location)
    VALUES (?, ?, ?, ?, '#636e72', 1, 'cal', ?, ?)`).run(id, title, start, start + H, `${id}:${start}`, location));
  return id;
};
const row = (id) => besideIt((db) => db.prepare('SELECT * FROM events WHERE id = ?').get(id));
const places = () => besideIt((db) => db.prepare('SELECT key, label, before_minutes, after_minutes FROM places ORDER BY key').all());
const patch = (id, body) => server.api(`/events/${id}`, { method: 'PATCH', body });
const post = (body) => server.api('/events', { method: 'POST', body });
const travelOf = (e) => [e.travel_before_minutes, e.travel_after_minutes, e.travel_set];

before(async () => {
  server = await startServer(pinnedClock(AT));
  await clearSeed(server);
  assert.equal((await server.api('/settings', { method: 'PUT', body: { workHours: every('00:00', '24:00'), personalHours: every('00:00', '24:00') } })).status, 200);
  besideIt((db) => db.prepare("INSERT INTO calendar_sources (id, name, type, url, created_at) VALUES ('cal', 'Mine', 'ics', ?, 1)").run(`${UNREACHABLE}/feed.ics`));
});
after(async () => {
  await server?.stop();
});
beforeEach(async () => {
  besideIt((db) => {
    db.prepare('DELETE FROM places').run();
    db.prepare('DELETE FROM events').run();
    db.prepare("DELETE FROM profile WHERE key = 'places.enabled'").run();
  });
});

describe('giving an event its travel teaches the place (the table of Teaching)', () => {
  test('the first statement at a place says learned and how many other events now have it', async () => {
    const first = imported('Dentist', AT + 26 * H, DENTAL);
    const second = imported('Dentist', AT + 26 * H + 7 * 24 * H, 'greenway dental, 4 mill lane, anytown');
    imported('Dentist', AT + 26 * H + 14 * 24 * H, `  ${DENTAL}.`);
    const { status, data } = await patch(first, { travel_before_minutes: 40, travel_after_minutes: 30 });
    assert.equal(status, 200);
    assert.deepEqual(data.place, { key: DENTAL_KEY, label: DENTAL, before_minutes: 40, after_minutes: 30, learned: true, also: 2,
      said: 'Flow will allow 40 minutes to get to ‘Greenway Dental, 4 Mill Lane, Anytown’ from now on. 2 other events now have it.' });
    assert.deepEqual(travelOf(row(first)), [40, 30, 1]);
    assert.deepEqual(places(), [{ key: DENTAL_KEY, label: DENTAL, before_minutes: 40, after_minutes: 30 }]);
    // The others go by it at once, with nothing copied onto them.
    assert.deepEqual(travelOf(row(second)), [0, 0, 0]);
    const listed = (await server.api('/events')).data.find((e) => e.id === second);
    assert.deepEqual(listed.way, { before_minutes: 40, after_minutes: 30, from: 'place', label: DENTAL, known: true });
    assert.deepEqual([listed.travel_before_minutes, listed.travel_after_minutes, listed.travel_set, listed.location], [0, 0, 0, 'greenway dental, 4 mill lane, anytown']);
    await quiet(server);
  });

  test('a teaching from an imported event taken back by Only this event: the event keeps its number, the others have no way', async () => {
    const a = imported('Dentist', AT + 26 * H, DENTAL);
    const b = imported('Dentist', AT + 50 * H, DENTAL);
    const { data } = await patch(a, { travel_before_minutes: 40, travel_after_minutes: 30 });
    assert.equal(data.place.learned, true);
    assert.equal((await server.api('/events')).data.find((e) => e.id === b).way.from, 'place');
    const cleared = await server.api('/places/clear', { method: 'POST', body: { key: data.place.key } });
    assert.deepEqual([cleared.status, cleared.data.removed], [200, 1]);
    // The Changes page says why the line cannot be taken back by its why_not (the web's WHY_NOT.cleared).
    const lines = (await server.api('/journal')).data;
    assert.equal(lines.entries.find((l) => l.id === cleared.data.journal.id).why_not, 'cleared');
    const events = (await server.api('/events')).data;
    assert.deepEqual(travelOf(row(a)), [40, 30, 1]);
    assert.deepEqual([events.find((e) => e.id === a).way.before_minutes, events.find((e) => e.id === a).way.from], [40, 'own']);
    assert.deepEqual([events.find((e) => e.id === b).way.before_minutes, events.find((e) => e.id === b).way.known], [0, false]);
    await quiet(server);
  });

  test('a second, different statement stays the event\'s and says differs; the same numbers do not', async () => {
    const a = imported('Dentist', AT + 26 * H, DENTAL);
    const b = imported('Dentist', AT + 50 * H, DENTAL);
    await patch(a, { travel_before_minutes: 40, travel_after_minutes: 30 });
    const { data } = await patch(b, { travel_before_minutes: 60, travel_after_minutes: 30 });
    assert.deepEqual(data.place, { key: DENTAL_KEY, label: DENTAL, before_minutes: 40, after_minutes: 30, learned: false, differs: true,
      offer: 'Use 60 minutes for every event at ‘Greenway Dental, 4 Mill Lane, Anytown’' });
    assert.deepEqual(travelOf(row(b)), [60, 30, 1]);
    assert.deepEqual(places(), [{ key: DENTAL_KEY, label: DENTAL, before_minutes: 40, after_minutes: 30 }], 'the place keeps its own');
    const c = imported('Dentist', AT + 74 * H, DENTAL);
    const same = await patch(c, { travel_set: true, travel_before_minutes: 40, travel_after_minutes: 30 });
    assert.deepEqual(same.data.place, { key: DENTAL_KEY, label: DENTAL, before_minutes: 40, after_minutes: 30, learned: false, differs: false });
    await quiet(server);
  });

  test('a statement with no location, or one that is not a place, is the event\'s alone', async () => {
    const none = imported('Standup', AT + 26 * H, null);
    const online = imported('Sync', AT + 28 * H, 'https://meet.example/abc');
    const home = imported('Plumber', AT + 30 * H, 'Home');
    for (const id of [none, online, home]) {
      const { data } = await patch(id, { travel_before_minutes: 15 });
      assert.equal(data.place, undefined);
      assert.deepEqual(travelOf(row(id)), [15, 0, 1]);
    }
    assert.deepEqual(places(), []);
    await quiet(server);
  });

  test('travel_set false gives the event back to its place', async () => {
    const a = imported('Dentist', AT + 26 * H, DENTAL);
    const b = imported('Dentist', AT + 50 * H, DENTAL);
    await patch(a, { travel_before_minutes: 40, travel_after_minutes: 30 });
    await patch(b, { travel_before_minutes: 0, travel_after_minutes: 0, travel_set: true });
    assert.deepEqual((await server.api('/events')).data.find((e) => e.id === b).way, { before_minutes: 0, after_minutes: 0, from: null, label: DENTAL, known: true }, 'stated as none');
    const { data } = await patch(b, { travel_set: false });
    assert.equal(data.place, undefined);
    assert.deepEqual(travelOf(row(b)), [0, 0, 0]);
    assert.deepEqual(data.event.way, { before_minutes: 40, after_minutes: 30, from: 'place', label: DENTAL, known: true });
    assert.equal((await patch(b, { travel_set: 'yes' })).status, 400);
    await quiet(server);
  });

  test('an older page\'s save of an untouched event states nothing, for an event with a remembered way and for one without (PL15)', async () => {
    const taught = imported('Dentist', AT + 26 * H, DENTAL);
    await patch(taught, { travel_before_minutes: 40, travel_after_minutes: 30 });
    const remembered = imported('Dentist', AT + 50 * H, DENTAL);
    const unknown = imported('Physio', AT + 52 * H, 'Riverside Physio, Unit 3');
    for (const id of [remembered, unknown]) {
      const before = row(id);
      const was = places();
      // What a page from before this phase sends on every save: both stored numbers, and its version.
      const { status, data } = await patch(id, { travel_before_minutes: before.travel_before_minutes, travel_after_minutes: before.travel_after_minutes, version: before.version });
      assert.equal(status, 200);
      assert.equal(data.place, undefined);
      assert.deepEqual(travelOf(row(id)), travelOf(before));
      assert.deepEqual(places(), was);
    }
    assert.deepEqual((await server.api('/events')).data.find((e) => e.id === remembered).way.from, 'place');
    // The same for an event Flow owns, saved with every field it had.
    const own = (await post({ title: 'Lunch', start_ts: AT + 28 * H, end_ts: AT + 29 * H, location: DENTAL })).data.event;
    const { data } = await patch(own.id, { title: own.title, start_ts: own.start_ts, end_ts: own.end_ts, color: own.color, travel_before_minutes: 0, travel_after_minutes: 0, version: own.version });
    assert.equal(data.journal, null, 'saved as stored: nothing written');
    assert.deepEqual(travelOf(row(own.id)), [0, 0, 0]);
    await quiet(server);
  });

  test('the same statement replayed teaches once; a stale version teaches nothing (PL13)', async () => {
    const a = imported('Dentist', AT + 26 * H, DENTAL);
    const version = row(a).version;
    const first = await patch(a, { travel_before_minutes: 40, travel_after_minutes: 30, version });
    assert.equal(first.data.place.learned, true);
    const again = await patch(a, { travel_before_minutes: 40, travel_after_minutes: 30 });
    assert.equal(again.data.place, undefined, 'the same numbers again state nothing');
    assert.equal(places().length, 1);
    const b = imported('Review', AT + 28 * H, 'Harbour Offices, Room 2');
    const stale = await patch(b, { travel_before_minutes: 20, version: row(b).version + 1 });
    assert.equal(stale.status, 409);
    assert.deepEqual(places().map((p) => p.key), [DENTAL_KEY]);
    assert.deepEqual(travelOf(row(b)), [0, 0, 0]);
    await quiet(server);
  });
});

describe('an event Flow owns: Where, and an undo', () => {
  test('a location is stored cleaned; setting it leaves travel_set as it was', async () => {
    const { data } = await post({ title: 'Review', start_ts: AT + 26 * H, end_ts: AT + 27 * H, location: '  Harbour Offices,\n Room 2 ' });
    assert.equal(data.event.location, 'Harbour Offices, Room 2');
    assert.equal(data.place, undefined, 'no travel stated: nothing taught');
    const changed = await patch(data.event.id, { location: 'Room 2' });
    assert.deepEqual([changed.data.event.location, changed.data.event.travel_set], ['Room 2', 0]);
    const cleared = await patch(data.event.id, { location: '' });
    assert.equal(cleared.data.event.location, null);
    assert.equal((await patch(data.event.id, { location: 7 })).status, 400);
    assert.equal((await post({ title: 'x', start_ts: AT + 30 * H, end_ts: AT + 31 * H, location: ['Room 2'] })).status, 400);
    await quiet(server);
  });

  test('an event made with Where and travel teaches the place; the undo of the act that taught takes the place back, and the other events lose the way', async () => {
    const other = imported('Dentist', AT + 50 * H, DENTAL);
    const { data } = await post({ title: 'Dentist', start_ts: AT + 26 * H, end_ts: AT + 27 * H, location: DENTAL, travel_before_minutes: 40, travel_after_minutes: 30 });
    assert.equal(data.place.learned, true);
    assert.equal(data.place.also, 1);
    assert.equal(data.event.travel_set, 1);
    // Every event in a reply carries its way, a new one-off included.
    assert.deepEqual(data.event.way, { before_minutes: 40, after_minutes: 30, from: 'own', label: DENTAL, known: true });
    assert.equal((await server.api('/events')).data.find((e) => e.id === other).way.from, 'place');
    assert.ok(data.journal.undoable);
    assert.equal((await server.api(`/journal/${data.journal.id}/undo`, { method: 'POST' })).status, 200);
    assert.deepEqual(places(), []);
    assert.equal(row(data.event.id), undefined);
    assert.deepEqual((await server.api('/events')).data.find((e) => e.id === other).way, { before_minutes: 0, after_minutes: 0, from: null, label: null, known: false });
    // Taught by a change of an event Flow owns: its undo takes the place back and the event's numbers.
    const made = (await post({ title: 'Dentist', start_ts: AT + 26 * H, end_ts: AT + 27 * H, location: DENTAL })).data.event;
    const taught = await patch(made.id, { travel_before_minutes: 45, travel_after_minutes: 30 });
    assert.equal(taught.data.place.learned, true);
    await server.api(`/journal/${taught.data.journal.id}/undo`, { method: 'POST' });
    assert.deepEqual(places(), []);
    assert.deepEqual(travelOf(row(made.id)), [0, 0, 0]);
    await quiet(server);
  });

  test('location on an imported event is refused; on a repeat it is not stored', async () => {
    const a = imported('Dentist', AT + 26 * H, DENTAL);
    const refused = await patch(a, { location: 'Elsewhere' });
    assert.deepEqual([refused.status, refused.data.error], [400, 'Synced events are managed by their calendar feed']);
    assert.equal(row(a).location, DENTAL);
    const repeat = await post({ title: 'Gym', start_ts: AT + 26 * H, end_ts: AT + 27 * H, location: 'Hillcrest School Hall', repeat: { freq: 'weekly' } });
    assert.equal(repeat.status, 200);
    assert.equal(repeat.data.event.location, null);
    const one = await patch(repeat.data.event.id, { location: 'Hillcrest School Hall', title: 'Gym (moved)' });
    assert.equal(one.status, 200);
    assert.equal(row(one.data.event.id).location, null);
    await quiet(server);
  });

  test('with the switch off a location sent is not stored, and a statement teaches nothing', async () => {
    assert.equal((await server.api('/profile', { method: 'PUT', body: { values: { 'places.enabled': false } } })).status, 200);
    const { data } = await post({ title: 'Dentist', start_ts: AT + 26 * H, end_ts: AT + 27 * H, location: DENTAL, travel_before_minutes: 40 });
    assert.equal(data.event.location, null);
    assert.equal(data.place, undefined);
    const a = imported('Dentist', AT + 50 * H, DENTAL);
    const taught = await patch(a, { travel_before_minutes: 40 });
    assert.equal(taught.data.place, undefined);
    assert.deepEqual(travelOf(row(a)), [40, 0, 1]);
    assert.deepEqual(places(), []);
    await quiet(server);
  });
});

describe('what is remembered, read and changed (GET and PUT /api/places, POST /api/places/clear)', () => {
  const put = (body) => server.api('/places', { method: 'PUT', body });
  const clear = (body) => server.api('/places/clear', { method: 'POST', body });

  test('the list is by label, with how many events ahead are at each; it reads only', async () => {
    imported('Dentist', AT + 26 * H, DENTAL);
    await patch(imported('Dentist', AT + 50 * H, DENTAL), { travel_before_minutes: 40, travel_after_minutes: 30 });
    await patch(imported('Review', AT + 28 * H, 'harbour offices'), { travel_before_minutes: 20 });
    const lines = besideIt((db) => db.prepare('SELECT COUNT(*) AS n FROM journal').get().n);
    const { status, data } = await server.api('/places');
    assert.equal(status, 200);
    assert.deepEqual(data, { enabled: true, places: [
      { key: DENTAL_KEY, label: DENTAL, before_minutes: 40, after_minutes: 30, updated_at: data.places[0].updated_at, events_ahead: 2 },
      { key: 'harbour offices', label: 'harbour offices', before_minutes: 20, after_minutes: 0, updated_at: data.places[1].updated_at, events_ahead: 1 },
    ] });
    assert.ok(data.places.every((p) => p.updated_at >= AT && p.updated_at < AT + H));
    assert.equal(besideIt((db) => db.prepare('SELECT COUNT(*) AS n FROM journal').get().n), lines, 'a read writes nothing');
    await quiet(server);
  });

  test('a change is one undoable act and one replan; the same numbers, nothing; refusals name the field', async () => {
    const a = imported('Dentist', AT + 26 * H, DENTAL);
    imported('Dentist', AT + 50 * H, DENTAL);
    await patch(a, { travel_before_minutes: 40, travel_after_minutes: 30 });
    const { status, data } = await put({ key: DENTAL_KEY, before_minutes: 45, after_minutes: 30 });
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(data).sort(), ['changed_events', 'journal', 'place', 'schedule']);
    assert.deepEqual([data.place.before_minutes, data.changed_events, data.journal.undoable, data.journal.summary], [45, 1, true, 'A remembered way there changed']);
    assert.ok(Array.isArray(data.schedule.blocks));
    assert.equal(besideIt((db) => db.prepare("SELECT reason FROM plans ORDER BY rowid DESC LIMIT 1").get().reason), 'place.changed');
    const same = await put({ key: DENTAL_KEY, before_minutes: 45, after_minutes: 30 });
    assert.deepEqual([same.status, same.data.journal], [200, null]);
    assert.equal((await server.api(`/journal/${data.journal.id}/undo`, { method: 'POST' })).status, 200);
    assert.equal(places()[0].before_minutes, 40);
    const unknown = await put({ key: 'riverside physio', before_minutes: 10, after_minutes: 0 });
    assert.deepEqual([unknown.status, unknown.data.code], [404, 'not_found']);
    const wrong = await put({ key: DENTAL_KEY, before_minutes: 300, after_minutes: 0 });
    assert.deepEqual([wrong.status, wrong.data.code, wrong.data.fields], [400, 'invalid_request', { before_minutes: 'a whole number of minutes from 0 to 240' }]);
    await quiet(server);
  });

  test('a clear of one, of all, and of all with where events are; nothing to clear writes nothing; a wrong body is refused', async () => {
    await patch(imported('Dentist', AT + 26 * H, DENTAL), { travel_before_minutes: 40 });
    await patch(imported('Review', AT + 28 * H, 'Harbour Offices'), { travel_before_minutes: 20 });
    await patch(imported('Physio', AT + 30 * H, 'Riverside Physio'), { travel_before_minutes: 15 });
    const one = await clear({ key: DENTAL_KEY });
    assert.deepEqual([one.status, one.data.ok, one.data.removed, one.data.journal.summary, one.data.journal.undoable], [200, true, 1, 'Cleared a remembered way there', false]);
    assert.deepEqual(places().map((p) => p.key), ['harbour offices', 'riverside physio']);
    const all = await clear({ all: true });
    assert.deepEqual([all.data.removed, all.data.journal.summary], [2, 'Cleared every remembered way there']);
    const none = await clear({ all: true });
    assert.deepEqual([none.status, none.data.removed, none.data.journal], [200, 0, null]);
    for (const body of [{}, { key: DENTAL_KEY, all: true }, { all: 1 }]) {
      const refused = await clear(body);
      assert.deepEqual([refused.status, refused.data.code], [400, 'invalid_request'], JSON.stringify(body));
    }
    const located = await clear({ all: true, locations: true });
    assert.deepEqual([located.data.removed, located.data.journal.summary], [0, 'Cleared every remembered way there and where events are']);
    assert.deepEqual(besideIt((db) => db.prepare('SELECT COUNT(*) AS n FROM events WHERE location IS NOT NULL').get().n), 0);
    assert.equal((await server.api('/places')).data.enabled, false);
    await quiet(server);
  });

  test('no place\'s text is ever in a request\'s path: the routes hold no parameter', async () => {
    const { expressRoutes } = await import('../support/routes.js');
    const ours = expressRoutes().filter((r) => r.path.startsWith('/api/places'));
    assert.deepEqual(ours.map((r) => `${r.method} ${r.path}`).sort(), ['GET /api/places', 'POST /api/places/clear', 'PUT /api/places']);
    assert.ok(ours.every((r) => !r.regexp && !r.path.includes(':')));
  });
});

describe('status and can', () => {
  test('status counts the ways there remembered and names nothing; can says places', async () => {
    await patch(imported('Dentist', AT + 26 * H, DENTAL), { travel_before_minutes: 40 });
    const { data } = await server.api('/status');
    assert.deepEqual(data.places, { enabled: true, known: 1 });
    assert.ok(!JSON.stringify(data).includes('Greenway') && !JSON.stringify(data).includes('greenway'));
    assert.equal((await server.api('/today')).data.can.places, true);
    assert.equal((await server.api('/profile', { method: 'PUT', body: { values: { 'places.enabled': false } } })).status, 200);
    assert.deepEqual((await server.api('/status')).data.places, { enabled: false, known: 0 });
    await quiet(server);
  });
});

describe('the switch', () => {
  // As PL12 scans (places-privacy.test.js): every column of every table, for either place's text.
  const scan = () => besideIt((db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().flatMap(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all()
    .flatMap((r) => Object.entries(r).filter(([, v]) => typeof v === 'string' && /greenway|harbour/i.test(v)).map(([k]) => `${name}.${k}`))));

  test('the switch turned off through the profile leaves nothing stored', async () => {
    await patch(imported('Dentist', AT + 26 * H, DENTAL), { travel_before_minutes: 40 });
    const own = await post({ title: 'Review', start_ts: AT + 28 * H, end_ts: AT + 29 * H, location: 'Harbour Offices', travel_before_minutes: 20 });
    assert.equal(own.status, 200);
    assert.ok(scan().length > 0, 'the test needs something stored');
    const off = await server.api('/profile', { method: 'PUT', body: { values: { 'places.enabled': false } } });
    assert.equal(off.status, 200);
    assert.deepEqual(scan(), [], 'no column of any table holds either place');
    assert.deepEqual(places(), []);
    assert.equal(besideIt((db) => db.prepare("SELECT summary FROM journal WHERE verb = 'place.clear' ORDER BY rowid DESC LIMIT 1").get()).summary, 'Cleared every remembered way there and where events are');
    // Off again, and on: nothing more is cleared, and nothing is cleared on the way on.
    const lines = () => besideIt((db) => db.prepare("SELECT COUNT(*) AS n FROM journal WHERE verb = 'place.clear'").get().n);
    const was = lines();
    assert.equal((await server.api('/profile', { method: 'PUT', body: { values: { 'places.enabled': false } } })).status, 200);
    assert.equal((await server.api('/profile', { method: 'PUT', body: { values: { 'places.enabled': true } } })).status, 200);
    assert.equal(lines(), was);
    await quiet(server);
  });

  test('switched off, the ways it took are no longer planned around, at once; on again brings none back', async () => {
    const start = AT + 2 * H;
    const id = imported('Dentist', start, DENTAL);
    await patch(imported('Dentist', AT + 50 * H, DENTAL), { travel_before_minutes: 40, travel_after_minutes: 30 });
    const profile = (enabled) => server.api('/profile', { method: 'PUT', body: { values: { 'places.enabled': enabled } } });
    assert.equal((await server.api('/events')).data.find((e) => e.id === id).way.from, 'place');
    assert.equal((await profile(false)).status, 200);
    // Work made after the switch is off is planned where the way was: the plan holds it no more.
    const task = await server.api('/tasks', { method: 'POST', body: { title: 'Write up', duration_minutes: 120, category: 'work' } });
    assert.equal(task.status, 200);
    const inWay = (blocks) => blocks.filter((b) => b.start_ts < start && b.end_ts > start - 40 * MIN);
    assert.ok(inWay(task.data.schedule.blocks).length > 0, 'work is planned where the way was');
    assert.equal((await profile(true)).status, 200);
    const event = (await server.api('/events')).data.find((e) => e.id === id);
    assert.deepEqual([event.location, event.way.from, event.way.known], [null, null, true]);
    assert.equal((await server.api(`/tasks/${task.data.task.id}`, { method: 'DELETE' })).status, 200);
    await quiet(server);
  });
});
