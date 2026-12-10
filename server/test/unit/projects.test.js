// Unit: finding a project by name, or creating it, against an in-memory database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { findOrCreateProject, PROJECT_COLORS } from '../../src/projects.js';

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
  assert.deepEqual(found, { id: 'launch', name: 'Launch', color: '#123456', created_at: 1 });
  assert.equal(count(), 1);
});

test('an unknown name becomes a project with one of the standard colours', () => {
  const { db, deps, count } = setup();
  const created = findOrCreateProject(db, 'Q3 Sprint', { ...deps, pick: () => 0.99 });
  assert.equal(created.name, 'Q3 Sprint');
  assert.equal(created.created_at, 1000);
  assert.ok(PROJECT_COLORS.includes(created.color));
  assert.equal(created.color, PROJECT_COLORS.at(-1));
  assert.deepEqual(db.prepare('SELECT * FROM projects WHERE id = ?').get(created.id), created);
  assert.equal(findOrCreateProject(db, 'q3 SPRINT', deps).id, created.id, 'found again, not created twice');
  assert.equal(count(), 1);
});
