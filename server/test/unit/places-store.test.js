process.env.TZ = 'UTC';
// Unit: the ways there remembered, as a store (src/places-store.js; Phase 12a), on an in-memory
// database: what is read, where the events at a place are, what a statement teaches.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { readPlaces, placesInUse, eventsAt, teach, setPlace, clearPlaces, PlaceError } from '../../src/places-store.js';
import { writeProfile, profileValues } from '../../src/profile.js';
import { actOn, planInput } from '../../src/scheduler.js';
import { undo } from '../../src/undo.js';
import { ids } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const T0 = Date.UTC(2030, 0, 7, 8);

function fresh() {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  return db;
}
const event = (db, id, start, location, travelSet = 0) => db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at, location, travel_set) VALUES (?, ?, ?, ?, 1, ?, ?)')
  .run(id, `Event ${id}`, start, start + H, location, travelSet);
const remember = (db, key, label, before, after) => db.prepare('INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 2)').run(key, label, before, after);

test('readPlaces is every remembered way by key; placesInUse is none while the switch is off', () => {
  const db = fresh();
  assert.deepEqual(readPlaces(db), new Map());
  remember(db, 'greenway dental', 'Greenway Dental', 40, 30);
  remember(db, 'room 2', 'Room 2', 5, 5);
  assert.deepEqual([...readPlaces(db).entries()], [
    ['greenway dental', { key: 'greenway dental', label: 'Greenway Dental', before_minutes: 40, after_minutes: 30, created_at: 1, updated_at: 2 }],
    ['room 2', { key: 'room 2', label: 'Room 2', before_minutes: 5, after_minutes: 5, created_at: 1, updated_at: 2 }],
  ]);
  assert.equal(placesInUse(db).size, 2);
  writeProfile(db, { values: { 'places.enabled': false } }, { now: 1 });
  assert.deepEqual(placesInUse(db), new Map());
});

test('eventsAt: the events ahead whose location folds to the key, exactly; none before now', () => {
  const db = fresh();
  event(db, 'past', T0 - H, 'Greenway Dental');
  event(db, 'now', T0, 'Greenway Dental');
  event(db, 'a', T0 + H, 'GREENWAY DENTAL.');
  event(db, 'b', T0 + 2 * H, '  greenway   dental ', 1);
  event(db, 'c', T0 + 3 * H, 'Greenway Dental, 4 Mill Lane');
  event(db, 'd', T0 + 4 * H, null);
  assert.deepEqual(eventsAt(db, 'greenway dental', T0), [{ id: 'a', travel_set: 0, start_ts: T0 + H }, { id: 'b', travel_set: 1, start_ts: T0 + 2 * H }]);
  assert.deepEqual(eventsAt(db, 'greenway dental, 4 mill lane', T0).map((e) => e.id), ['c']);
  assert.deepEqual(eventsAt(db, 'riverside physio', T0), []);
});

const makeId = ids('p');
const planDeps = () => ({ makeId, getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, emit: () => {} });
const OWNER = { actor: 'user' };
/** The planner's busy travel, by event: [start, end] in minutes from T0. */
const travelRows = (db) => planInput(db, T0, planDeps()).busy.filter((b) => b.type === 'travel').map((b) => [b.event_id, (b.start_ts - T0) / MIN, (b.end_ts - T0) / MIN]);

test('a set changes every unstated event at the place and no stated one', () => {
  const db = fresh();
  event(db, 'a', T0 + 2 * H, 'Greenway Dental');
  event(db, 'b', T0 + 5 * H, 'Greenway Dental', 1);
  db.prepare("UPDATE events SET travel_before_minutes = 10 WHERE id = 'b'").run();
  event(db, 'c', T0 + 8 * H, 'Riverside Physio');
  remember(db, 'greenway dental', 'Greenway Dental', 40, 30);
  assert.deepEqual(travelRows(db), [['a', 80, 120], ['a', 180, 210], ['b', 290, 300]]);
  const out = setPlace(db, T0, planDeps(), { key: 'greenway dental', before_minutes: 50, after_minutes: 20 }, OWNER);
  assert.equal(out.changed_events, 1, 'the one that goes by its place');
  assert.deepEqual(out.place, { key: 'greenway dental', label: 'Greenway Dental', before_minutes: 50, after_minutes: 20, updated_at: T0, events_ahead: 2 });
  assert.equal(out.journal.undoable, true);
  assert.deepEqual(db.prepare('SELECT verb, summary, reason FROM journal').all(), [{ verb: 'place.set', summary: 'A remembered way there changed', reason: null }]);
  assert.deepEqual(travelRows(db), [['a', 70, 120], ['a', 180, 200], ['b', 290, 300]], 'a takes the new way; b keeps its own');
  assert.deepEqual(db.prepare("SELECT travel_before_minutes, travel_after_minutes, travel_set FROM events WHERE id = 'a'").get(), { travel_before_minutes: 0, travel_after_minutes: 0, travel_set: 0 }, 'nothing copied onto an event');
  assert.equal(db.prepare("SELECT reason FROM plans ORDER BY rowid DESC LIMIT 1").get().reason, 'place.changed');
  // Its undo gives the way back.
  undo(db, out.journal.id, T0 + 1, { ...planDeps(), actor: 'user' });
  assert.deepEqual(readPlaces(db).get('greenway dental').before_minutes, 40);
});

test('the same numbers write nothing; a set of a place not remembered, or out of range, is refused', () => {
  const db = fresh();
  remember(db, 'greenway dental', 'Greenway Dental', 40, 30);
  const same = setPlace(db, T0, planDeps(), { key: 'greenway dental', before_minutes: 40, after_minutes: 30 }, OWNER);
  assert.equal(same.journal, null);
  assert.equal(same.changed_events, 0);
  assert.equal(same.place.updated_at, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM plans').get().n, 0);
  const refused = (body) => {
    try {
      setPlace(db, T0, planDeps(), body, OWNER);
    } catch (e) {
      assert.ok(e instanceof PlaceError);
      return [e.status, e.code, e.fields ?? null];
    }
    return assert.fail('not refused');
  };
  assert.deepEqual(refused({ key: 'riverside physio', before_minutes: 10, after_minutes: 0 }), [404, 'not_found', null]);
  assert.deepEqual(refused({ before_minutes: 241, after_minutes: -1 }), [400, 'invalid_request', { key: 'required', before_minutes: 'a whole number of minutes from 0 to 240', after_minutes: 'a whole number of minutes from 0 to 240' }]);
  assert.deepEqual(refused({ key: 'greenway dental', before_minutes: 2.5, after_minutes: '5' }), [400, 'invalid_request', { before_minutes: 'a whole number of minutes from 0 to 240', after_minutes: 'a whole number of minutes from 0 to 240' }]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, 0);
});

/** Every text value of every table, as one string per row. */
const everyText = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
  .flatMap(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all().map((r) => `${name}: ${Object.values(r).filter((v) => typeof v === 'string').join(' | ')}`));

test('a clear of one place says how many events ahead went by it: those with nothing stated', () => {
  const db = fresh();
  const add = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at, location, travel_before_minutes, travel_after_minutes, travel_set) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)');
  add.run('a', 'Dentist', T0 + 2 * H, T0 + 3 * H, 'Greenway Dental', 40, 30, 1);
  add.run('b', 'Dentist', T0 + 26 * H, T0 + 27 * H, 'greenway dental', 0, 0, 0);
  add.run('c', 'Dentist', T0 + 50 * H, T0 + 51 * H, 'Greenway Dental.', 0, 0, 0);
  add.run('d', 'Dentist', T0 - 26 * H, T0 - 25 * H, 'Greenway Dental', 0, 0, 0);
  db.prepare("INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at) VALUES ('greenway dental', 'Greenway Dental', 40, 30, 1, 1)").run();
  const out = clearPlaces(db, T0, planDeps(), { key: 'greenway dental' }, OWNER);
  assert.deepEqual([out.removed, out.changed_events], [1, 2]);
  assert.equal(clearPlaces(db, T0, planDeps(), { key: 'greenway dental' }, OWNER).changed_events, 0, 'nothing left to clear');
  assert.equal(clearPlaces(db, T0, planDeps(), { all: true }, OWNER).changed_events, undefined, 'said only for one place');
});

test('a clear removes the row and its images', () => {
  const db = fresh();
  // Taught inside the act that stated an event's travel, then set: two lines with images of the place.
  const made = { id: 'own', title: 'Dentist', start_ts: T0 + 2 * H, end_ts: T0 + 3 * H, created_at: 1, location: 'Greenway Dental MKPLACE', travel_before_minutes: 40, travel_after_minutes: 30, travel_set: 1 };
  const taught = actOn(db, { actor: 'user', verb: 'event.create', summary: '‘Dentist’ added' }, () => {
    db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at, location, travel_before_minutes, travel_after_minutes, travel_set) VALUES (@id, @title, @start_ts, @end_ts, @created_at, @location, @travel_before_minutes, @travel_after_minutes, @travel_set)').run(made);
    return teach(db, T0, made);
  }, { makeId, now: () => T0 });
  assert.equal(taught.value.learned, true);
  const set = setPlace(db, T0 + 1, planDeps(), { key: 'greenway dental mkplace', before_minutes: 45, after_minutes: 30 }, OWNER);
  const placeImages = () => db.prepare("SELECT COUNT(*) AS n FROM journal_changes WHERE tbl = 'places'").get().n;
  assert.equal(placeImages(), 2);
  const out = clearPlaces(db, T0 + 2, planDeps(), { key: 'greenway dental mkplace' }, OWNER);
  assert.equal(out.removed, 1);
  assert.deepEqual(readPlaces(db), new Map());
  assert.equal(placeImages(), 0, 'every image of it is gone');
  const line = (id) => db.prepare('SELECT verb, summary, undoable, why_not, reason FROM journal WHERE id = ?').get(id);
  assert.deepEqual(line(out.journal.id), { verb: 'place.clear', summary: 'Cleared a remembered way there', undoable: 0, why_not: 'cleared', reason: JSON.stringify({ removed: 1, all: false, locations: false }) });
  assert.deepEqual([line(set.journal.id).undoable, line(set.journal.id).why_not], [0, 'cleared'], 'a line whose only image was of the place cannot be taken back');
  assert.equal(line(taught.journal.id).undoable, 1, 'the line that also made the event keeps its own image');
  // Only the event's own text holds the place now (PL12, one place).
  assert.deepEqual(everyText(db).filter((t) => t.includes('MKPLACE')).map((t) => t.split(':')[0]).sort(), ['events', 'journal_changes']);
  // Nothing left to clear: nothing written.
  const lines = db.prepare('SELECT COUNT(*) AS n FROM journal').get().n;
  assert.deepEqual([clearPlaces(db, T0 + 3, planDeps(), { all: true }, OWNER).removed, db.prepare('SELECT COUNT(*) AS n FROM journal').get().n], [0, lines]);
  // Every place and where every event is: no text anywhere, and places switched off.
  remember(db, 'riverside physio mkplace', 'Riverside Physio MKPLACE', 15, 15);
  const all = clearPlaces(db, T0 + 4, planDeps(), { all: true, locations: true }, OWNER);
  assert.equal(all.removed, 1);
  assert.equal(line(all.journal.id).summary, 'Cleared every remembered way there and where events are');
  assert.deepEqual(everyText(db).filter((t) => t.includes('MKPLACE')), []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM journal_changes WHERE tbl = 'events' AND (json_type(before, '$.location') IS NOT NULL OR json_type(after, '$.location') IS NOT NULL)").get().n, 0, 'the location key is gone from every image');
  assert.equal(profileValues(db).places.enabled, false);
  // The event's line can still be taken back, and gives back no location.
  undo(db, taught.journal.id, T0 + 5, { ...planDeps(), actor: 'user' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE id = 'own'").get().n, 0);
  // Refusals: neither a key nor all; both.
  for (const body of [{}, { key: 'x', all: true }, { all: 'yes' }, { locations: true }, { all: true, locations: 'yes' }]) {
    assert.throws(() => clearPlaces(db, T0 + 6, planDeps(), body, OWNER), (e) => e instanceof PlaceError && e.status === 400, JSON.stringify(body));
  }
  writeProfile(db, { values: { 'places.enabled': null } }, { now: T0 });
});
