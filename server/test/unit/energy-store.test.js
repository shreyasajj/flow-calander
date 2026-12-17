process.env.TZ = 'UTC';
// Unit: a tired day, kept (docs/superpowers/plans/2026-12-18-phase-10.md, Task 5): low is the row of
// the owner's day, set and ended as one act each, over by itself at the rollover (EN5), the same
// level again writing nothing; no plan stored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { readEnergy, setEnergy, EnergyError } from '../../src/energy-store.js';
import { undo, UndoError } from '../../src/undo.js';

const H = 60 * 60 * 1000;
/** Tuesday 8 January 2030 at 13:00 UTC; the rollover at 04:00. */
const NOW = Date.UTC(2030, 0, 8, 13);
const user = { actor: 'user' };

function setup() {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  let n = 0;
  const makeId = () => `id${++n}`;
  return { db, deps: { makeId }, planDeps: { getSettings: () => ({ horizonDays: 3 }), refreshSeries: () => 0, makeId, emit: () => {} } };
}
const rows = (db) => db.prepare('SELECT * FROM day_energy ORDER BY day').all();
const lines = (db) => db.prepare("SELECT verb, summary, actor, entity_type, entity_id FROM journal WHERE kind = 'action' ORDER BY rowid").all();

test('low is the row of the owner\'s day; at 03:50 it is the day before\'s', () => {
  const { db, deps } = setup();
  assert.deepEqual(readEnergy(db, NOW), { low: false, since: null, until: null });
  const set = setEnergy(db, NOW, 'low', user, deps);
  assert.deepEqual(set.energy, { low: true, since: NOW, until: Date.UTC(2030, 0, 9, 4) });
  assert.deepEqual(rows(db), [{ day: '2030-01-08', level: 'low', said_at: NOW }]);
  assert.deepEqual(lines(db), [{ verb: 'energy.set', summary: 'Taking it easy today', actor: 'user', entity_type: 'day', entity_id: '2030-01-08' }]);
  assert.equal(set.journal.summary, 'Taking it easy today');
  // Said at 03:50 the next morning: still the 8th.
  const late = Date.UTC(2030, 0, 9, 3, 50);
  assert.equal(readEnergy(db, late).low, true);
  const { db: other, deps: d2 } = setup();
  setEnergy(other, late, 'low', user, d2);
  assert.deepEqual(rows(other).map((r) => r.day), ['2030-01-08']);
  assert.deepEqual(readEnergy(other, late).until, Date.UTC(2030, 0, 9, 4));
});

test('past the rollover it is over with no write (EN5)', () => {
  const { db, deps } = setup();
  setEnergy(db, NOW, 'low', user, deps);
  const before = JSON.stringify([rows(db), lines(db)]);
  assert.equal(readEnergy(db, Date.UTC(2030, 0, 9, 3, 59)).low, true);
  assert.deepEqual(readEnergy(db, Date.UTC(2030, 0, 9, 4)), { low: false, since: null, until: null });
  assert.equal(JSON.stringify([rows(db), lines(db)]), before, 'the clock wrote and removed nothing');
  // The next day said low is its own row.
  setEnergy(db, Date.UTC(2030, 0, 9, 9), 'low', user, deps);
  assert.deepEqual(rows(db).map((r) => r.day), ['2030-01-08', '2030-01-09']);
});

test('the same level again writes nothing; normal ends it as one act; each taken back whole; no plan stored', () => {
  const { db, deps, planDeps } = setup();
  assert.deepEqual(setEnergy(db, NOW, 'normal', user, deps), { energy: { low: false, since: null, until: null }, journal: null });
  const low = setEnergy(db, NOW, 'low', user, deps);
  assert.equal(setEnergy(db, NOW + H, 'low', user, deps).journal, null);
  assert.equal(readEnergy(db, NOW + H).since, NOW, 'said again, the first time stands');
  const normal = setEnergy(db, NOW + 2 * H, 'normal', { actor: 'integration:t1', captureId: 'c1' }, deps);
  assert.deepEqual([normal.journal.summary, normal.energy.low], ['Back to normal', false]);
  assert.deepEqual(rows(db), []);
  assert.deepEqual(lines(db).map((l) => [l.summary, l.actor]), [['Taking it easy today', 'user'], ['Back to normal', 'integration:t1']]);
  const plans = db.prepare('SELECT COUNT(*) AS n FROM plans').get().n;
  undo(db, normal.journal.id, NOW + 3 * H, { ...planDeps, actor: 'user' });
  assert.equal(readEnergy(db, NOW + 3 * H).low, true);
  assert.throws(() => undo(db, normal.journal.id, NOW + 3 * H, { ...planDeps, actor: 'user' }), UndoError, 'a second undo is refused');
  undo(db, low.journal.id, NOW + 3 * H, { ...planDeps, actor: 'user' });
  assert.deepEqual(rows(db), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM plans').get().n, plans, 'no plan stored by a write or its undo');
});

test('a level that is not low or normal is refused and writes nothing', () => {
  const { db, deps } = setup();
  for (const level of ['high', undefined, null, 1, 'LOW']) {
    assert.throws(() => setEnergy(db, NOW, level, user, deps), (e) => e instanceof EnergyError && e.status === 400 && e.fields.level === 'invalid');
  }
  assert.deepEqual([rows(db), lines(db)], [[], []]);
});
