process.env.TZ = 'UTC';
// Unit: what Flow does by itself (src/autonomy.js): the table, the switch read where it is, the floor,
// and the guard every act that is not the owner's passes (journal.js act).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { act, GUARDS } from '../../src/journal.js';
import { LEVELS, policyOf, levelOf, AutonomyError, installGuard } from '../../src/autonomy.js';
import { writeProfile } from '../../src/profile.js';

const on = { getSettings: () => ({ capture: { autoCreateTasks: true } }) };
const off = { getSettings: () => ({ capture: { autoCreateTasks: false } }) };
let n = 0;
const clock = { makeId: () => `j${++n}`, now: () => 1 };
const fresh = () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  return db;
};
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
/** Run `fn` with the guard installed for `deps`, and take it away after. */
function guarded(db, deps, fn) {
  const guard = installGuard(db, deps);
  try {
    return fn();
  } finally {
    GUARDS.splice(GUARDS.indexOf(guard), 1);
  }
}

test('the table: one row per class, its level, its floor and whether the owner has a switch', () => {
  assert.deepEqual(LEVELS, ['auto', 'notify', 'confirm']);
  const rows = policyOf(fresh(), on);
  assert.deepEqual(rows.map((r) => [r.class, r.level, r.floor, r.changeable]), [
    ['plan.replan', 'auto', false, false],
    ['capture.create_task', 'auto', false, true],
    ['buddy.create_task', 'notify', false, false],
    ['record.delete', 'confirm', true, false],
    ['commitment.change', 'confirm', true, false],
    ['availability.change', 'confirm', true, false],
    ['monitoring.enable', 'confirm', true, false],
    ['external.share', 'confirm', true, false],
    ['session.continue', 'auto', false, true],
    ['session.close', 'auto', false, false],
    ['nudge.send', 'auto', false, true],
    ['learning.adjust', 'auto', false, true],
    ['day.start_signals', 'auto', false, true],
  ]);
  assert.deepEqual(rows[1].setting, { where: 'settings', key: 'capture.autoCreateTasks' });
  assert.deepEqual(rows[8].setting, { where: 'profile', key: 'focus.auto_continue' });
  assert.deepEqual(rows[10].setting, { where: 'profile', key: 'nudge.enabled' });
  assert.deepEqual(rows[11].setting, { where: 'profile', key: 'learning.enabled' });
  assert.deepEqual([rows[11].does, rows[11].owner_can], ['Allows more time before a date where finished work has kept running over its estimates', 'Switch it']);
  assert.deepEqual([rows[12].does, rows[12].owner_can, rows[12].setting], ['Starts the day when two of your devices say you are up', 'Switch it', { where: 'profile', key: 'signals.start_day' }]);
  for (const r of rows) assert.ok(r.does && r.owner_can, r.class);
});

test('tasks from captures follow the setting, both ways', () => {
  const db = fresh();
  assert.equal(levelOf(db, on, 'capture.create_task'), 'auto');
  assert.equal(levelOf(db, off, 'capture.create_task'), 'confirm');
  assert.equal(policyOf(db, off)[1].level, 'confirm');
  // A database that never stored the setting reads the default it always had.
  assert.equal(levelOf(db, { getSettings: () => ({}) }, 'capture.create_task'), 'auto');
});

test('a session goes on by itself unless the owner switched it off in the profile', () => {
  const db = fresh();
  assert.equal(levelOf(db, on, 'session.continue'), 'auto');
  writeProfile(db, { values: { 'focus.auto_continue': false } }, { now: 1 });
  assert.equal(levelOf(db, on, 'session.continue'), 'confirm');
  assert.equal(levelOf(db, on, 'session.close'), 'auto');
});

test('Flow speaks up unless the owner switched it off in the profile', () => {
  const db = fresh();
  assert.equal(levelOf(db, on, 'nudge.send'), 'auto');
  writeProfile(db, { values: { 'nudge.enabled': false } }, { now: 1 });
  assert.equal(levelOf(db, on, 'nudge.send'), 'confirm');
  writeProfile(db, { values: { 'nudge.enabled': true } }, { now: 2 });
  assert.equal(levelOf(db, on, 'nudge.send'), 'auto');
});

test('Flow allows more time where work runs over unless the owner switched it off in the profile (Phase 11)', () => {
  const db = fresh();
  assert.equal(levelOf(db, on, 'learning.adjust'), 'auto');
  writeProfile(db, { values: { 'learning.enabled': false } }, { now: 1 });
  assert.equal(levelOf(db, on, 'learning.adjust'), 'confirm');
});

test('two devices start the day unless the owner switched it off in the profile (Phase 12b)', () => {
  const db = fresh();
  assert.equal(levelOf(db, on, 'day.start_signals'), 'auto');
  writeProfile(db, { values: { 'signals.start_day': false } }, { now: 1 });
  assert.equal(levelOf(db, on, 'day.start_signals'), 'confirm');
});

test('a floor class is confirm whatever is stored; an unknown class is refused', () => {
  const db = fresh();
  for (const cls of ['record.delete', 'commitment.change', 'availability.change', 'monitoring.enable', 'external.share']) assert.equal(levelOf(db, on, cls), 'confirm');
  assert.throws(() => levelOf(db, on, 'world.domination'), (e) => e instanceof AutonomyError && e.class === 'world.domination');
});

test('a system act without a class is refused, and nothing is written', () => {
  const db = fresh();
  guarded(db, on, () => {
    assert.throws(() => act(db, { actor: 'system', verb: 'x', summary: 'x' }, () => db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t', 'T', 1)").run(), clock), AutonomyError);
  });
  assert.deepEqual([count(db, 'tasks'), count(db, 'journal')], [0, 0]);
});

test('a class at confirm cannot be done by the system, and nothing is written', () => {
  const db = fresh();
  let ran = false;
  guarded(db, off, () => {
    assert.throws(() => act(db, { actor: 'system', verb: 'capture.sort', policy: 'capture.create_task', summary: 'x' }, () => { ran = true; }, clock), /waits for the owner/);
    assert.throws(() => act(db, { actor: 'buddy:b1', verb: 'x', policy: 'record.delete', summary: 'x' }, () => { ran = true; }, clock), AutonomyError);
  });
  assert.equal(ran, false, 'refused before it runs');
  assert.equal(count(db, 'journal'), 0);
});

test('a system act that would delete is rolled back', () => {
  const db = fresh();
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t1', 'Keep me', 1)").run();
  guarded(db, on, () => {
    assert.throws(() => act(db, { actor: 'system', verb: 'capture.sort', policy: 'capture.create_task', summary: 'x' }, () => {
      db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t2', 'New', 1)").run();
      db.prepare("DELETE FROM tasks WHERE id = 't1'").run();
    }, clock), /never deletes/);
  });
  assert.deepEqual(db.prepare('SELECT id FROM tasks').all(), [{ id: 't1' }]);
  assert.deepEqual([count(db, 'journal'), count(db, 'journal_changes')], [0, 0]);
});

test("the owner's own delete is not the system's; a system act within its class goes through", () => {
  const db = fresh();
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t1', 'Mine', 1)").run();
  guarded(db, on, () => {
    assert.ok(act(db, { actor: 'user', verb: 'task.delete', summary: 'x' }, () => db.prepare("DELETE FROM tasks WHERE id = 't1'").run(), clock).journal);
    assert.ok(act(db, { actor: 'integration:tok', verb: 'task.create', summary: 'x' }, () => db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t3', 'Said', 1)").run(), clock).journal);
    assert.ok(act(db, { actor: 'system', verb: 'capture.sort', policy: 'capture.create_task', summary: 'x' }, () => db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t2', 'New', 1)").run(), clock).journal);
  });
  assert.equal(GUARDS.length, 0, 'the guard is taken away');
});
