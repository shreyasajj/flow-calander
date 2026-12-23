process.env.TZ = 'UTC';
// Unit: memories stored (src/memory-store.js; Phase 9 Task 6): added, listed, found, changed, deleted,
// each one act undone like any other; forgotten for good at once. A line about a memory holds none of
// its words (AS10 for the store).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { addMemory, listMemories, findMemories, changeMemory, deleteMemory, forgetMemory, MemoryError, PAGE } from '../../src/memory-store.js';
import { undo } from '../../src/undo.js';
import { ids } from '../support/plan-corpus.js';
import { deleteProject } from '../../src/projects-store.js';
import { ITEM_KINDS } from '../../src/extract.js';
import { KINDS } from '../../src/memory.js';
import { STATES } from '../../src/portfolio.js';
import { KEY as SAID_KEY } from '../../src/said-context.js';

const NOW = Date.UTC(2030, 11, 17, 15);
const MARK = 'zebra-marker-77';

function setup() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p', 'Flow', 1)").run();
  const deps = { makeId: ids('m'), getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, emit: () => {} };
  const who = { actor: 'user' };
  /** Every place a marker could be: the rows of every table that could hold it. */
  const holds = (marker) => ['memories', 'journal', 'journal_changes', 'kv', 'captures'].filter((t) => db.prepare(`SELECT * FROM ${t}`).all().some((r) => JSON.stringify(r).includes(marker)));
  return { db, deps, who, holds };
}
const refused = (fn, code) => assert.throws(fn, (e) => e instanceof MemoryError && e.code === code);

test('add: one act whose line holds none of the words; the text trimmed, as given; refusals write nothing', () => {
  const { db, deps, who, holds } = setup();
  const { memory, journal } = addMemory(db, NOW, { text: `  The code is ${MARK}  `, kind: 'decision', project_id: 'p' }, who, deps);
  assert.deepEqual(memory, { id: memory.id, kind: 'decision', text: `The code is ${MARK}`, project_id: 'p', source: 'typed', created_at: NOW, updated_at: NOW });
  assert.equal(journal.summary, 'A decision remembered');
  assert.deepEqual(holds(MARK), ['memories', 'journal_changes'], 'a line about a memory holds none of its words; its image does');
  const lines = db.prepare('SELECT COUNT(*) AS n FROM journal').get().n;
  refused(() => addMemory(db, NOW, { text: '   ' }, who, deps), 'invalid');
  refused(() => addMemory(db, NOW, { text: 'x'.repeat(2001) }, who, deps), 'invalid');
  refused(() => addMemory(db, NOW, { text: 'ok', kind: 'wish' }, who, deps), 'invalid');
  refused(() => addMemory(db, NOW, { text: 'ok', project_id: 'nope' }, who, deps), 'invalid');
  refused(() => addMemory(db, NOW, { text: 'ok', project_id: 7 }, who, deps), 'invalid');
  refused(() => addMemory(db, NOW, { text: 'ok', source: 'model' }, who, deps), 'invalid');
  refused(() => addMemory(db, NOW, { text: 7 }, who, deps), 'invalid');
  refused(() => addMemory(db, NOW, undefined, who, deps), 'invalid');
  assert.equal(addMemory(db, NOW, { text: 'x'.repeat(2000), project_id: null, source: 'said' }, { ...who, captureId: 'c1' }, deps).memory.text.length, 2000);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, lines + 1);
  const undone = undo(db, journal.id, NOW + 1000, { ...deps, ...who });
  assert.equal(undone.undone.id, journal.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE text LIKE ?').get(`%${MARK}%`).n, 0);
});

test('review L4: a capture_id given must be a thought with an item in the inbox; forget removes only the sentences that made or changed it', () => {
  const { db, deps, who } = setup();
  const capture = db.prepare("INSERT INTO captures (id, text, source, status, attempts, bad_outputs, next_attempt_at, created_at, kind) VALUES (?, ?, 'voice', 'processed', 0, 0, 1, 1, ?)");
  capture.run('thought', 'the plumber is Ann', 'capture');
  db.prepare("INSERT INTO capture_items (id, capture_id, position, kind, title, detail, fields, status, created_at) VALUES ('i1', 'thought', 0, 'note', 'The plumber is Ann', '', '{}', 'open', 1)").run();
  capture.run('bare', 'a thought with no item', 'capture');
  capture.run('other', 'pause the garden project', 'command');
  for (const bad of [5, { id: 'thought' }, 'nope', 'bare', 'other']) refused(() => addMemory(db, NOW, { text: 'The plumber is Ann', capture_id: bad }, who, deps), 'invalid');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 0);
  const { memory } = addMemory(db, NOW, { text: 'The plumber is Ann', capture_id: 'thought' }, who, deps);
  assert.equal(db.prepare('SELECT capture_id FROM memories WHERE id = ?').get(memory.id).capture_id, 'thought');
  // A row written before the check, naming a command that did not make it: forgetting leaves that command.
  const { memory: old } = addMemory(db, NOW, { text: 'Old words' }, who, deps);
  db.prepare("UPDATE memories SET capture_id = 'other' WHERE id = ?").run(old.id);
  forgetMemory(db, NOW + 1, old.id, who, deps);
  assert.ok(db.prepare("SELECT 1 FROM captures WHERE id = 'other'").get(), 'an unrelated command stays');
  forgetMemory(db, NOW + 2, memory.id, who, deps);
  assert.ok(db.prepare("SELECT 1 FROM captures WHERE id = 'thought'").get(), 'a thought of the inbox stays');
});

test('from an inbox item: the item is applied in the same act, and one undo gives both back', () => {
  const { db, deps, who } = setup();
  db.prepare("INSERT INTO captures (id, text, source, status, attempts, bad_outputs, next_attempt_at, created_at, kind) VALUES ('c9', 'the plumber is Ann', 'app', 'processed', 1, 0, 1, 1, 'capture')").run();
  const item = db.prepare("INSERT INTO capture_items (id, capture_id, position, kind, title, detail, fields, status, created_at) VALUES (?, 'c9', ?, ?, ?, ?, '{}', ?, 1)");
  item.run('i1', 0, 'note', 'The plumber is Ann', 'Call before 9', 'open');
  item.run('i2', 1, 'task', 'Call Ann', '', 'open');
  item.run('i3', 2, 'idea', 'Done one', '', 'applied');
  item.run('i4', 3, 'question', 'Who fixes it', '', 'open');
  const { memory, journal } = addMemory(db, NOW, { item_id: 'i1' }, who, deps);
  assert.deepEqual([memory.text, memory.source, memory.kind], ['The plumber is Ann\nCall before 9', 'inbox', 'note']);
  assert.equal(db.prepare('SELECT capture_id FROM memories WHERE id = ?').get(memory.id).capture_id, 'c9');
  assert.deepEqual(db.prepare("SELECT status, entity_type, entity_id FROM capture_items WHERE id = 'i1'").get(), { status: 'applied', entity_type: 'memory', entity_id: memory.id });
  assert.equal(addMemory(db, NOW, { item_id: 'i4', text: 'Ann fixes it', kind: 'decision' }, who, deps).memory.text, 'Ann fixes it');
  refused(() => addMemory(db, NOW, { item_id: 'i2' }, who, deps), 'invalid');
  refused(() => addMemory(db, NOW, { item_id: 'i3' }, who, deps), 'handled');
  refused(() => addMemory(db, NOW, { item_id: 'nope' }, who, deps), 'not_found');
  refused(() => addMemory(db, NOW, { item_id: 5 }, who, deps), 'not_found');
  undo(db, journal.id, NOW + 1000, { ...deps, ...who });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE id = ?').get(memory.id).n, 0);
  assert.equal(db.prepare("SELECT status FROM capture_items WHERE id = 'i1'").get().status, 'open');
});

test('review L8: a page is read after the last one seen by its time and id, so memories kept in one moment are not skipped; a time alone reads as before', () => {
  const { db, deps, who } = setup();
  for (let i = 0; i < 5; i++) addMemory(db, NOW, { text: `same moment ${i}` }, who, deps);
  const first = listMemories(db, { limit: 2 });
  const last = first.memories.at(-1);
  const rest = listMemories(db, { limit: 10, before: last.created_at, before_id: last.id });
  assert.deepEqual([...first.memories, ...rest.memories].map((m) => m.text), [4, 3, 2, 1, 0].map((i) => `same moment ${i}`));
  assert.equal(listMemories(db, { before: last.created_at }).memories.length, 0, 'the old form: before that time');
  assert.equal(listMemories(db, { before: last.created_at, before_id: 'gone' }).memories.length, 0, 'an id no longer there: by time alone');
  refused(() => listMemories(db, { before_id: last.id }), 'invalid');
});

test('list: newest first, a page at a time; filters; found by words; refused filters', () => {
  const { db, deps, who } = setup();
  for (let i = 0; i < 60; i++) addMemory(db, NOW + i, { text: `note ${i} about the ${i % 2 ? 'plumber' : 'boiler'}`, kind: i % 3 ? 'note' : 'decision', project_id: i < 10 ? 'p' : null }, who, deps);
  const first = listMemories(db);
  assert.equal(PAGE, 50);
  assert.deepEqual([first.memories.length, first.count, first.memories[0].text], [50, 60, 'note 59 about the plumber']);
  assert.equal(listMemories(db, { before: first.memories.at(-1).created_at }).memories.length, 10);
  assert.equal(listMemories(db, { kind: 'decision' }).count, 20);
  assert.equal(listMemories(db, { project_id: 'p' }).count, 10);
  assert.equal(listMemories(db, { limit: 3 }).memories.length, 3);
  for (const bad of [{ limit: 0 }, { limit: 201 }, { limit: 1.5 }, { before: 'x' }, { kind: 'x' }, { project_id: 'nope' }]) refused(() => listMemories(db, bad), 'invalid');
  const found = findMemories(db, 'plumber');
  assert.deepEqual([found.memories.length, found.count], [5, 30]);
  assert.equal(findMemories(db, 'plumber', { kind: 'decision', limit: 20 }).memories.length, 10);
  assert.equal(findMemories(db, 'boiler', { project_id: 'p' }).count, 5);
  assert.deepEqual(findMemories(db, undefined), { memories: [], count: 0 });
  for (const bad of [{ limit: 0 }, { limit: 21 }]) refused(() => findMemories(db, 'x', bad), 'invalid');
  assert.ok(!('capture_id' in first.memories[0]), 'what a client sees');
});

test('change: one act; the same values write nothing; after a change only the new words are found (S-26); delete is undone', () => {
  const { db, deps, who, holds } = setup();
  const { memory } = addMemory(db, NOW, { text: 'the gate code is 1234' }, who, deps);
  const same = changeMemory(db, NOW, memory.id, { text: 'the gate code is 1234', kind: 'note', project_id: null }, who, deps);
  assert.equal(same.journal, null);
  const changed = changeMemory(db, NOW + 1, memory.id, { text: `the gate code is ${MARK}`, kind: 'decision', project_id: 'p' }, who, deps);
  assert.deepEqual([changed.memory.kind, changed.memory.project_id, changed.memory.updated_at, changed.journal.summary], ['decision', 'p', NOW + 1, 'A remembered decision changed']);
  assert.equal(findMemories(db, '1234').count, 0);
  assert.equal(findMemories(db, MARK).count, 1);
  refused(() => changeMemory(db, NOW, 'nope', {}, who, deps), 'not_found');
  refused(() => changeMemory(db, NOW, memory.id, { text: '' }, who, deps), 'invalid');
  const { journal } = deleteMemory(db, NOW + 2, memory.id, who, deps);
  assert.equal(journal.summary, 'A remembered decision deleted');
  assert.equal(findMemories(db, MARK).count, 0, 'a deleted memory is not found');
  refused(() => deleteMemory(db, NOW, memory.id, who, deps), 'not_found');
  undo(db, journal.id, NOW + 3000, { ...deps, ...who });
  assert.equal(findMemories(db, MARK).count, 1, 'undone, it is');
  assert.ok(!holds(MARK).includes('journal'));
});

test('forget (AS10): the row, its images and the command it came from go; the lines stay and say forgotten; an inbox thought stays; not undoable', () => {
  const { db, deps, who, holds } = setup();
  db.prepare(`INSERT INTO captures (id, text, source, status, attempts, bad_outputs, next_attempt_at, created_at, kind) VALUES
    ('cmd', 'remember that the alarm is ${MARK}', 'voice', 'processed', 0, 0, 1, 1, 'command'),
    ('thought', 'the alarm is ${MARK}', 'app', 'processed', 1, 0, 1, 1, 'capture')`).run();
  const said = addMemory(db, NOW, { text: `the alarm is ${MARK}`, source: 'said' }, { actor: 'user', captureId: 'cmd' }, deps);
  changeMemory(db, NOW + 1, said.memory.id, { text: `the alarm code is ${MARK}` }, who, deps);
  const forgotten = forgetMemory(db, NOW + 2, said.memory.id, who, deps);
  assert.equal(forgotten.journal.summary, 'Something remembered was forgotten for good');
  assert.deepEqual(holds(MARK), ['captures'], 'only the inbox thought');
  assert.equal(db.prepare("SELECT kind FROM captures WHERE text LIKE ?").get(`%${MARK}%`).kind, 'capture');
  const lines = db.prepare("SELECT verb, undoable, why_not FROM journal WHERE entity_type = 'memory' ORDER BY rowid").all();
  assert.deepEqual(lines, [
    { verb: 'memory.add', undoable: 0, why_not: 'forgotten' },
    { verb: 'memory.change', undoable: 0, why_not: 'forgotten' },
    { verb: 'memory.forget', undoable: 0, why_not: 'audit' },
  ]);
  assert.throws(() => undo(db, db.prepare("SELECT id FROM journal WHERE verb = 'memory.add'").get().id, NOW + 3, { ...deps, ...who }));
  refused(() => forgetMemory(db, NOW, said.memory.id, who, deps), 'not_found');
  // From an inbox thought: the thought is left.
  db.prepare("INSERT INTO capture_items (id, capture_id, position, kind, title, detail, fields, status, created_at) VALUES ('ti', 'thought', 0, 'note', 'The alarm', '', '{}', 'open', 1)").run();
  const kept = addMemory(db, NOW, { text: 'kept words here', capture_id: 'thought' }, who, deps);
  forgetMemory(db, NOW, kept.memory.id, who, deps);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM captures WHERE id = 'thought'").get().n, 1);
});

test('review M4 (a): forgetting a memory leaves a line about other rows undoable; the project comes back without the memory', () => {
  const { db, deps, who, holds } = setup();
  const { memory } = addMemory(db, NOW, { text: `filed words ${MARK}`, project_id: 'p' }, who, deps);
  db.prepare("INSERT INTO tasks (id, title, project_id, created_at) VALUES ('t', 'Ship it', 'p', 1)").run();
  const { journal } = deleteProject(db, NOW + 1, deps, 'p', who);
  forgetMemory(db, NOW + 2, memory.id, who, deps);
  assert.deepEqual(holds(MARK), []);
  assert.deepEqual(db.prepare('SELECT undoable, why_not FROM journal WHERE id = ?').get(journal.id), { undoable: 1, why_not: null }, 'the project\'s delete stays undoable');
  undo(db, journal.id, NOW + 3, { ...deps, ...who });
  assert.equal(db.prepare("SELECT name FROM projects WHERE id = 'p'").get().name, 'Flow');
  assert.equal(db.prepare("SELECT project_id FROM tasks WHERE id = 't'").get().project_id, 'p');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 0, 'without the memory');
  assert.deepEqual(holds(MARK), []);
});

test('review M4 (b): forget after a plain delete, or after the add was undone: the words are in no table', () => {
  const { db, deps, who, holds } = setup();
  db.prepare(`INSERT INTO captures (id, text, source, status, attempts, bad_outputs, next_attempt_at, created_at, kind) VALUES ('cmd', 'remember that the safe is ${MARK}', 'voice', 'processed', 0, 0, 1, 1, 'command')`).run();
  const deleted = addMemory(db, NOW, { text: `the safe is ${MARK}`, source: 'said' }, { actor: 'user', captureId: 'cmd' }, deps);
  deleteMemory(db, NOW + 1, deleted.memory.id, who, deps);
  forgetMemory(db, NOW + 2, deleted.memory.id, who, deps);
  assert.deepEqual(holds(MARK), []);
  assert.deepEqual(db.prepare("SELECT verb, undoable, why_not FROM journal WHERE entity_type = 'memory' ORDER BY rowid").all().map((l) => [l.verb, l.why_not]),
    [['memory.add', 'forgotten'], ['memory.delete', 'forgotten'], ['memory.forget', 'audit']]);
  const other = 'quokka-marker-12';
  const added = addMemory(db, NOW, { text: `the key is ${other}` }, who, deps);
  undo(db, added.journal.id, NOW + 1, { ...deps, ...who });
  forgetMemory(db, NOW + 2, added.memory.id, who, deps);
  assert.deepEqual(holds(other), []);
  refused(() => forgetMemory(db, NOW, 'never-was', who, deps), 'not_found');
  refused(() => forgetMemory(db, NOW, added.memory.id, who, deps), 'not_found');
});

// R-07-02 (review, flagged 9): each thing the specification lists to remember has a home, named here.
// A home is a table (and, where it says so, a kind within it); a later phase is named where none is built.
const HOMES = [
  ['interests', { table: 'memories', kind: 'note' }],
  ['working preferences', { table: 'profile' }],
  ['ambitions', { table: 'projects', status: 'idea' }],
  ['current projects', { table: 'projects', status: 'active' }],
  ['previous conversations', { table: 'kv', key: 'said_context', note: 'one pointer only (Phase 9 Decision 2)' }],
  ['ideas', { table: 'capture_items', item: 'idea' }],
  ['commitments', { table: 'tasks' }],
  ['decisions and reasons', { table: 'memories', kind: 'decision' }],
  ['project progress', { table: 'checkpoints' }],
  ['recurring challenges', { table: 'memories', kind: 'note' }],
  ['routines', { table: 'event_series' }],
  ['places', { later: 'P12' }],
  ['preferred environments', { later: 'P12' }],
  ['learned scheduling preferences', { table: 'profile', later: 'P11 (learning)' }],
  ['attempted solutions', { table: 'memories', kind: 'note' }],
  ['unresolved questions', { table: 'capture_items', item: 'question' }],
];

test('R-07-02: every thing the specification lists to remember has a home, or the phase that builds it', () => {
  const { db } = setup();
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name));
  assert.equal(HOMES.length, 16, 'the sixteen of the list');
  for (const [what, home] of HOMES) {
    assert.ok(home.table || home.later, what);
    if (home.table) assert.ok(tables.has(home.table), `${what}: ${home.table}`);
    if (home.kind) assert.ok(KINDS.includes(home.kind), `${what}: ${home.kind}`);
    if (home.item) assert.ok(ITEM_KINDS.includes(home.item), `${what}: ${home.item}`);
    if (home.status) assert.ok(STATES.includes(home.status), `${what}: ${home.status}`);
    if (home.key) assert.ok(SAID_KEY === home.key, `${what}: ${home.key}`);
  }
});
