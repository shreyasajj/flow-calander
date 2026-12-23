process.env.TZ = 'UTC';
// Unit: what is kept up at home, stored (docs/superpowers/plans/2026-12-18-phase-10.md, Task 3): each
// write one act of the owner's, undone whole; the same values again write nothing; nothing plans.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { writeProfile } from '../../src/profile.js';
import { undo, UndoError } from '../../src/undo.js';
import { listUpkeep, readUpkeep, addItems, changeItem, deleteItem, markDone, UpkeepError } from '../../src/upkeep-store.js';
import { STARTER } from '../../src/upkeep.js';

const H = 60 * 60 * 1000;
const DAY = 24 * H;
/** Monday 2030-01-07 at 12:00 UTC. */
const NOON = Date.UTC(2030, 0, 7, 12);
const who = { actor: 'user' };

function setup() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  let n = 0;
  const deps = { makeId: () => `id${++n}` };
  const planDeps = { getSettings: () => ({ horizonDays: 3 }), refreshSeries: () => 0, makeId: deps.makeId, emit: () => {} };
  const rows = () => db.prepare('SELECT * FROM upkeep_items ORDER BY rowid').all();
  const lines = () => db.prepare("SELECT * FROM journal WHERE kind = 'action' ORDER BY rowid").all();
  const plans = () => db.prepare('SELECT COUNT(*) AS n FROM plans').get().n;
  return { db, deps, planDeps, rows, lines, plans };
}
const refused = (fn) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof UpkeepError, String(e));
    return [e.status, e.code, e.fields];
  }
  return assert.fail('not refused');
};

test('one item added is one act; the list, its order and the starter list offered only while nothing exists', () => {
  const { db, deps, rows, lines } = setup();
  const empty = listUpkeep(db, NOON);
  assert.deepEqual([empty.budget_minutes, empty.load_minutes, empty.items, empty.starter.length], [25, 0, [], 10]);
  assert.deepEqual(empty.starter[1], STARTER[1]);
  assert.deepEqual(empty.today.session, []);
  assert.equal(readUpkeep(db, NOON), null, 'Today has no part while nothing exists');
  const { items: [k], journal } = addItems(db, NOON, { name: ' Kitchen ', every_days: 3, minutes: 10 }, who, deps);
  assert.deepEqual(k, { id: 'id1', name: 'Kitchen', every_days: 3, max_days: 6, minutes: 10, note: '', paused: false, last_done_at: null, state: 'due', days_since: 3, due_day: '2030-01-07' });
  assert.deepEqual([journal.summary, journal.undoable], ['‘Kitchen’ added', true]);
  assert.deepEqual(lines().map((l) => [l.verb, l.actor, l.entity_type, l.entity_id]), [['upkeep.add', 'user', 'upkeep', k.id]]);
  assert.equal(rows().length, 1);
  const list = listUpkeep(db, NOON);
  assert.equal(list.starter, undefined, 'no starter list once something exists');
  assert.deepEqual(list.today.session.map((x) => x.id), [k.id]);
  assert.equal(list.load_minutes, 4);
  assert.deepEqual(readUpkeep(db, NOON).session.map((x) => x.name), ['Kitchen']);
});

test('ten items are one act; one bad item writes none; two items of one name as words are refused', () => {
  const { db, deps, rows, lines } = setup();
  assert.deepEqual(refused(() => addItems(db, NOON, { items: [...STARTER.slice(0, 3), { name: '', every_days: 0, minutes: 10 }] }, who, deps)),
    [400, 'invalid', { 'items.3.name': 'invalid', 'items.3.every_days': 'invalid' }]);
  assert.deepEqual(refused(() => addItems(db, NOON, { items: [STARTER[0], { ...STARTER[1], name: 'dishes!' }] }, who, deps)), [409, 'taken', { 'items.1.name': 'taken' }]);
  assert.deepEqual(refused(() => addItems(db, NOON, { items: [] }, who, deps)), [400, 'invalid', { items: 'invalid' }]);
  // First due in 0 to every_days − 1 days, a whole number.
  for (const due of [-1, 3, 1.5, '1']) assert.deepEqual(refused(() => addItems(db, NOON, { name: 'Hall', every_days: 3, minutes: 5, due_in_days: due }, who, deps)), [400, 'invalid', { due_in_days: 'invalid' }], String(due));
  assert.deepEqual(refused(() => addItems(db, NOON, { items: 'x' }, who, deps)), [400, 'invalid', { items: 'invalid' }]);
  assert.deepEqual(refused(() => addItems(db, NOON, { items: Array.from({ length: 21 }, (_, i) => ({ name: `Thing ${i}`, every_days: 1, minutes: 5 })) }, who, deps)), [400, 'invalid', { items: 'invalid' }]);
  assert.deepEqual([rows().length, lines().length], [0, 0], 'none written');
  const { items, journal } = addItems(db, NOON, { items: STARTER }, who, deps);
  assert.equal(items.length, 10);
  // Spread over the first days (review M4): day one asks for trash and dishes only.
  assert.deepEqual(items.filter((x) => x.state === 'due').map((x) => x.name).sort(), ['Dishes', 'Trash']);
  assert.deepEqual(items.map((x) => [x.name, x.state, x.due_day]).find(([n]) => n === 'Laundry'), ['Laundry', 'fresh', '2030-01-11']);
  assert.deepEqual(readUpkeep(db, NOON).session.map((x) => x.name), ['Trash', 'Dishes']);
  assert.equal(journal.summary, '10 things to keep up at home added');
  assert.deepEqual(lines().map((l) => [l.verb, l.entity_type]), [['upkeep.add', null]]);
  assert.deepEqual(refused(() => addItems(db, NOON, { name: 'Dishes', every_days: 1, minutes: 5 }, who, deps)), [409, 'taken', { name: 'taken' }]);
  assert.deepEqual(refused(() => addItems(db, NOON, { name: 'DISHES.', every_days: 1, minutes: 5 }, who, deps)), [409, 'taken', { name: 'taken' }], 'the same words');
  // At most 60.
  for (let i = 0; i < 2; i++) addItems(db, NOON, { items: Array.from({ length: 20 }, (_, j) => ({ name: `Shelf ${i * 20 + j}`, every_days: 30, minutes: 5 })) }, who, deps);
  assert.equal(rows().length, 50);
  assert.deepEqual(refused(() => addItems(db, NOON, { items: Array.from({ length: 11 }, (_, j) => ({ name: `Drawer ${j}`, every_days: 30, minutes: 5 })) }, who, deps)), [409, 'full', { items: 'full' }]);
  undo(db, journal.id, NOON + H, { ...setup().planDeps, makeId: deps.makeId, actor: 'user' });
  assert.equal(rows().length, 40, 'the ten taken back in one undo');
});

test('the same values again write nothing', () => {
  const { db, deps, lines } = setup();
  const { items: [k] } = addItems(db, NOON, { name: 'Kitchen', every_days: 3, minutes: 10 }, who, deps);
  const changed = changeItem(db, NOON, k.id, { minutes: 15, note: ' vinegar ', paused: true }, who, deps);
  assert.deepEqual([changed.item.minutes, changed.item.note, changed.item.paused, changed.item.state, changed.journal.summary], [15, 'vinegar', true, 'paused', '‘Kitchen’ changed']);
  assert.deepEqual(changeItem(db, NOON, k.id, { minutes: 15, note: 'vinegar', paused: true, name: 'Kitchen' }, who, deps).journal, null);
  assert.deepEqual(changeItem(db, NOON, k.id, {}, who, deps).journal, null);
  assert.equal(lines().length, 2);
  assert.deepEqual(refused(() => changeItem(db, NOON, k.id, { max_days: 1 }, who, deps)), [400, 'invalid', { max_days: 'below every_days' }]);
  assert.deepEqual(refused(() => changeItem(db, NOON, 'nope', {}, who, deps)), [404, 'not_found', undefined]);
  assert.deepEqual(refused(() => changeItem(db, NOON, 42, {}, who, deps)), [404, 'not_found', undefined]);
  addItems(db, NOON, { name: 'Laundry', every_days: 7, minutes: 20 }, who, deps);
  assert.deepEqual(refused(() => changeItem(db, NOON, k.id, { name: 'laundry' }, who, deps)), [409, 'taken', { name: 'taken' }]);
  assert.equal(changeItem(db, NOON, k.id, { name: 'The kitchen' }, who, deps).item.name, 'The kitchen', 'a name of other words');
  assert.equal(changeItem(db, NOON, k.id, { every_days: 7 }, who, deps).item.max_days, 14, 'at most follows every when it would fall below');
  assert.equal(changeItem(db, NOON, k.id, { paused: false }, who, deps).item.paused, false);
  const removed = deleteItem(db, NOON, k.id, who, deps);
  assert.equal(removed.journal.summary, '‘The kitchen’ removed');
  assert.deepEqual(refused(() => deleteItem(db, NOON, k.id, who, deps)), [404, 'not_found', undefined]);
});

test('done twice in a day writes once; done at a time before the stored one is refused; a time to come is refused', () => {
  const { db, deps, lines } = setup();
  const { items: [k] } = addItems(db, NOON - 9 * DAY, { name: 'Kitchen', every_days: 3, minutes: 10 }, who, deps);
  const first = markDone(db, NOON, [k.id], {}, who, deps);
  assert.deepEqual([first.items[0].state, first.items[0].last_done_at, first.items[0].due_day, first.journal.summary], ['done_today', NOON, '2030-01-10', '‘Kitchen’ done']);
  assert.deepEqual(first.today.session, [], 'it leaves today');
  assert.deepEqual(first.today.done_today.map((x) => x.id), [k.id]);
  const again = markDone(db, NOON + H, [k.id], {}, who, deps);
  assert.deepEqual([again.journal, again.already, again.items[0].last_done_at], [null, true, NOON]);
  assert.equal(lines().filter((l) => l.verb === 'upkeep.done').length, 1);
  assert.deepEqual(refused(() => markDone(db, NOON + H, [k.id], { at: NOON - DAY }, who, deps)), [400, 'before', { at: 'before' }]);
  assert.deepEqual(refused(() => markDone(db, NOON + H, [k.id], { at: NOON + 2 * H }, who, deps)), [400, 'future', { at: 'future' }]);
  assert.deepEqual(refused(() => markDone(db, NOON + H, [k.id], { at: 'noon' }, who, deps)), [400, 'invalid', { at: 'invalid' }]);
  assert.deepEqual(refused(() => markDone(db, NOON + H, ['nope'], {}, who, deps)), [404, 'not_found', undefined]);
  // Said earlier (a phone's queue): a time not after the stored one is left, never refused.
  const skipped = markDone(db, NOON + 2 * DAY, [k.id], { at: NOON - DAY, older: 'skip' }, who, deps);
  assert.deepEqual([skipped.journal, skipped.already, skipped.skipped], [null, true, [k.id]]);
  // Dated when said: two days later, said an hour before it arrived.
  const later = markDone(db, NOON + 2 * DAY, [k.id], { at: NOON + 2 * DAY - H, older: 'skip' }, who, deps);
  assert.equal(later.items[0].last_done_at, NOON + 2 * DAY - H);
});

test('several done are one act and one undo; no write here plans, nor does its undo', () => {
  const { db, deps, planDeps, rows, lines, plans } = setup();
  writeProfile(db, { values: { 'upkeep.minutes': 30 } }, { now: 0 });
  const { items } = addItems(db, NOON - 9 * DAY, { items: STARTER.slice(0, 3) }, who, deps);
  const before = JSON.stringify(rows());
  const plansBefore = plans();
  const done = markDone(db, NOON, items.map((x) => x.id), {}, who, { ...deps, ...planDeps });
  assert.deepEqual([done.journal.summary, done.today.budget_minutes], ['‘Dishes’, ‘Trash’ and ‘Kitchen’ done', 30]);
  assert.deepEqual(lines().filter((l) => l.verb === 'upkeep.done').map((l) => l.entity_type), [null]);
  // Taken back hours later, when a plan made then would differ: no plan is stored.
  undo(db, done.journal.id, NOON + 5 * H, { ...planDeps, actor: 'user' });
  const back = (r) => r.map(({ updated_at: _u, ...x }) => x);
  assert.deepEqual(back(rows()), back(JSON.parse(before)), 'every row as it was');
  assert.throws(() => undo(db, done.journal.id, NOON + 5 * H, { ...planDeps, actor: 'user' }), UndoError, 'a second undo is refused');
  assert.equal(plans(), plansBefore, 'no plan is stored by an upkeep write or its undo');
});

test('review L1: an undo that would leave two things of one name is refused, plainly, and changes nothing', () => {
  const { db, deps, planDeps, rows } = setup();
  const back = (id) => undo(db, id, NOON + H, { ...planDeps, actor: 'user' });
  const refusal = (fn) => assert.throws(fn, (e) => e instanceof UndoError && e.code === 'moved_on'
    && e.message === 'Not taken back: ‘Kitchen’ has the name of another thing kept up at home. Nothing was changed.');
  // Deleted, then a new one of that name, then the delete taken back by its line.
  const { items: [old] } = addItems(db, NOON, { name: 'Kitchen', every_days: 3, minutes: 10 }, who, deps);
  const removed = deleteItem(db, NOON, old.id, who, deps);
  addItems(db, NOON, { name: 'kitchen!', every_days: 2, minutes: 5 }, who, deps);
  refusal(() => back(removed.journal.id));
  assert.deepEqual(rows().map((x) => x.name), ['kitchen!']);
  // Renamed, a new one of the old name, then the rename taken back.
  const { items: [k] } = addItems(db, NOON, { name: 'Galley', every_days: 3, minutes: 10 }, who, deps);
  db.prepare('DELETE FROM upkeep_items WHERE name = ?').run('kitchen!');
  changeItem(db, NOON, k.id, { name: 'Kitchen' }, who, deps);
  const moved = changeItem(db, NOON, k.id, { name: 'Pantry' }, who, deps);
  addItems(db, NOON, { name: 'Kitchen', every_days: 3, minutes: 10 }, who, deps);
  refusal(() => back(moved.journal.id));
  assert.deepEqual(rows().map((x) => x.name).sort(), ['Kitchen', 'Pantry']);
  // With no other of the name, both are taken back as before.
  db.prepare('DELETE FROM upkeep_items WHERE name = ?').run('Kitchen');
  back(moved.journal.id);
  assert.deepEqual(rows().map((x) => x.name), ['Kitchen']);
});

test('review L5: resuming an item counts it from now; pausing, or a change of another field, does not', () => {
  const { db, deps, rows } = setup();
  const { items: [k] } = addItems(db, NOON, { name: 'Kitchen', every_days: 3, minutes: 10 }, who, deps);
  markDone(db, NOON, [k.id], {}, who, deps);
  changeItem(db, NOON + DAY, k.id, { paused: true }, who, deps);
  changeItem(db, NOON + 2 * DAY, k.id, { minutes: 15 }, who, deps);
  assert.equal(rows()[0].created_at, NOON);
  const later = NOON + 40 * DAY;
  const { item } = changeItem(db, later, k.id, { paused: false }, who, deps);
  assert.equal(rows()[0].created_at, later);
  assert.deepEqual([item.state, item.due_day], ['due', '2030-02-16']);
  assert.equal(rows()[0].last_done_at, NOON, 'the day it was last done is kept');
});
