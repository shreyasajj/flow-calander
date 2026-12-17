// Unit: finding a project by name, or creating it, against an in-memory database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { findOrCreateProject, sameProjectName, PROJECT_COLORS } from '../../src/projects.js';

function setup() {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  let n = 0;
  const deps = { makeId: () => `p${++n}`, now: 1000 };
  return { db, deps, count: () => db.prepare('SELECT COUNT(*) AS n FROM projects').get().n };
}

test('an existing project is found whatever the capitalisation', () => {
  const { db, deps, count } = setup();
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('launch', 'Launch', '#123456', 1)").run();
  const found = findOrCreateProject(db, 'launch', deps);
  assert.deepEqual(found, { id: 'launch', name: 'Launch', color: '#123456', created_at: 1, status: 'active', status_at: null, note: '', done_when: '', capture_id: null });
  assert.equal(count(), 1);
});

test('an unknown name becomes a project with one of the standard colours', () => {
  const { db, deps, count } = setup();
  const created = findOrCreateProject(db, 'Q3 Sprint', { ...deps, pick: () => 0.99 });
  assert.equal(created.name, 'Q3 Sprint');
  assert.equal(created.created_at, 1000);
  assert.equal(created.status, 'active', 'a project made from a task form is active, as it always was (8a)');
  assert.ok(PROJECT_COLORS.includes(created.color));
  assert.equal(created.color, PROJECT_COLORS.at(-1));
  assert.deepEqual(db.prepare('SELECT * FROM projects WHERE id = ?').get(created.id), created);
  assert.equal(findOrCreateProject(db, 'q3 SPRINT', deps).id, created.id, 'found again, not created twice');
  assert.equal(count(), 1);
});

test('names differing only in the case of non-ASCII letters are the same project', () => {
  const { db, deps, count } = setup();
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('e', 'Équipe Öst', '#123456', 1)").run();
  assert.equal(findOrCreateProject(db, 'équipe öst', deps).id, 'e');
  assert.equal(findOrCreateProject(db, 'ÉQUIPE ÖST', deps).id, 'e');
  assert.equal(count(), 1);
});

test('the same comparison decides as when the assistant matches a project', () => {
  assert.equal(sameProjectName('Équipe', 'équipe'), true);
  assert.equal(sameProjectName('Launch', 'LAUNCH'), true);
  assert.equal(sameProjectName('Launch', 'Lunch'), false);
});

test('the oldest of several matching projects is used', () => {
  const { db, deps } = setup();
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('new', 'launch', '#123456', 5)").run();
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('old', 'Launch', '#123456', 2)").run();
  assert.equal(findOrCreateProject(db, 'LAUNCH', deps).id, 'old');
});

test('a finished or dropped project is never attached to by name: a new active one is made (review H2)', () => {
  const { db, deps, count } = setup();
  db.prepare("INSERT INTO projects (id, name, color, created_at, status) VALUES ('old', 'Flow', '#123456', 1, 'done'), ('gone', 'Garden', '#123456', 2, 'dropped'), ('rest', 'Paint', '#123456', 3, 'paused')").run();
  const flow = findOrCreateProject(db, 'flow', deps);
  assert.notEqual(flow.id, 'old');
  assert.equal(flow.status, 'active');
  assert.equal(findOrCreateProject(db, 'Garden', deps).status, 'active', 'a dropped one too');
  assert.equal(findOrCreateProject(db, 'paint', deps).id, 'rest', 'a paused one is still the project of that name');
  assert.equal(findOrCreateProject(db, 'FLOW', deps).id, flow.id, 'the new one is found again');
  assert.equal(count(), 5);
});

test('9a: a project made with a task may be made an idea; an existing one is found whatever the state asked', () => {
  const { db, deps, count } = setup();
  const idea = findOrCreateProject(db, 'Boat', { ...deps, status: 'idea' });
  assert.deepEqual([idea.status, idea.status_at], ['idea', 1000]);
  assert.equal(findOrCreateProject(db, 'boat', { ...deps, status: 'idea' }).id, idea.id);
  assert.equal(findOrCreateProject(db, 'boat', deps).status, 'idea', 'never changed by being named');
  assert.equal(count(), 1);
});
