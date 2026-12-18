process.env.TZ = 'UTC';
// Unit: the ways there remembered, as a store (src/places-store.js; Phase 12a), on an in-memory
// database: what is read, where the events at a place are, what a statement teaches.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { readPlaces, placesInUse, eventsAt } from '../../src/places-store.js';
import { writeProfile } from '../../src/profile.js';

const H = 60 * 60 * 1000;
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
