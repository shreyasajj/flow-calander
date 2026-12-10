// Unit: task validation and insertion, shared by the task API, federation and captures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { normalizeTask, insertTask } from '../../src/tasks.js';

test('defaults fill what was not given', () => {
  assert.deepEqual(normalizeTask({ title: ' Buy milk ' }), {
    title: 'Buy milk', description: '', project_id: null, priority: 'medium', duration_minutes: 30,
    min_chunk_minutes: 30, deadline_ts: null, status: 'todo', category: 'work',
  });
});

test('durations have a floor of 15 and the chunk never exceeds the duration', () => {
  const t = normalizeTask({ title: 'x', duration_minutes: 5, min_chunk_minutes: 90 });
  assert.equal(t.duration_minutes, 15);
  assert.equal(t.min_chunk_minutes, 15);
});

test('existing values are kept on a partial change', () => {
  const existing = {
    title: 'Report', description: 'Q3', project_id: 'p1', priority: 'low', duration_minutes: 90,
    min_chunk_minutes: 45, deadline_ts: 123, status: 'in_progress', category: 'personal',
  };
  assert.deepEqual(normalizeTask({ priority: 'high' }, existing), { ...existing, priority: 'high' });
});

test('a missing title and unknown priority, status or category are rejected', () => {
  assert.throws(() => normalizeTask({ title: '  ' }), /^Error: Title is required$/);
  assert.throws(() => normalizeTask({ title: 'x', priority: 'urgent' }), /^Error: Invalid priority$/);
  assert.throws(() => normalizeTask({ title: 'x', status: 'blocked' }), /^Error: Invalid status$/);
  assert.throws(() => normalizeTask({ title: 'x', category: 'hobby' }), /^Error: Invalid category$/);
});

test('an inserted task can be read back', () => {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  const task = insertTask(db, normalizeTask({ title: 'Call mum', category: 'personal', deadline_ts: 500 }), { id: 't1', now: 42 });
  assert.equal(task.id, 't1');
  assert.equal(task.created_at, 42);
  assert.equal(task.completed_at, null);
  assert.deepEqual(db.prepare('SELECT * FROM tasks').get(), task);
});
