// Unit: task validation and insertion, shared by the task API, federation and captures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { normalizeTask, normalizePlanning, normalizeTravel, normalizeContext, insertTask } from '../../src/tasks.js';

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

test('the planning fields default to soft, self, nothing done, no earliest start', () => {
  assert.deepEqual(normalizePlanning({}, {}, null), { deadline_kind: 'soft', earliest_start_ts: null, commitment: 'self', done_minutes: 0 });
  assert.deepEqual(normalizePlanning({ deadline_kind: 'hard', earliest_start_ts: 1000, commitment: 'external', done_minutes: 45 }, {}, 5000),
    { deadline_kind: 'hard', earliest_start_ts: 1000, commitment: 'external', done_minutes: 45 });
  // More done than the estimate is allowed: nothing is left to plan.
  assert.equal(normalizePlanning({ done_minutes: 999 }, {}, null).done_minutes, 999);
});

test('each planning field is validated', () => {
  const cases = [
    [{ deadline_kind: 'firm' }, /^Error: Invalid deadline kind$/],
    [{ deadline_kind: null }, /^Error: Invalid deadline kind$/],
    [{ earliest_start_ts: 'tomorrow' }, /^Error: Invalid earliest start$/],
    [{ earliest_start_ts: Infinity }, /^Error: Invalid earliest start$/],
    [{ commitment: 'clear' }, /^Error: Invalid commitment$/],
    [{ done_minutes: -1 }, /^Error: Invalid done minutes$/],
    [{ done_minutes: 1.5 }, /^Error: Invalid done minutes$/],
    [{ done_minutes: '30' }, /^Error: Invalid done minutes$/],
  ];
  for (const [body, error] of cases) assert.throws(() => normalizePlanning(body, {}, 5000), error, JSON.stringify(body));
  // An invalid kind is refused even without a deadline.
  assert.throws(() => normalizePlanning({ deadline_kind: 'firm' }, {}, null), /Invalid deadline kind/);
});

test('a hard deadline needs a deadline', () => {
  assert.equal(normalizePlanning({ deadline_kind: 'hard' }, {}, null).deadline_kind, 'soft');
  // Clearing the deadline of a hard task makes it soft.
  assert.equal(normalizePlanning({}, { deadline_kind: 'hard' }, null).deadline_kind, 'soft');
});

test('an edit that does not mention a field keeps it', () => {
  const existing = { deadline_kind: 'hard', earliest_start_ts: 1234, commitment: 'external', done_minutes: 30 };
  assert.deepEqual(normalizePlanning({ title: 'Renamed' }, existing, 5000), existing);
  assert.deepEqual(normalizePlanning({ earliest_start_ts: null }, existing, 5000), { ...existing, earliest_start_ts: null });
});

test('a new task starts at version 1 with the time it was written', () => {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  const fields = { ...normalizeTask({ title: 'Hard one', deadline_ts: 9000 }), ...normalizePlanning({ deadline_kind: 'hard', done_minutes: 10 }, {}, 9000) };
  const task = insertTask(db, fields, { id: 't1', now: 77 });
  assert.deepEqual(db.prepare('SELECT * FROM tasks').get(), task);
  assert.equal(task.version, 1);
  assert.equal(task.updated_at, 77);
  assert.equal(task.deadline_kind, 'hard');
  assert.equal(task.done_minutes, 10);
  // Fields from normalizeTask alone (federation, captures) get the planning defaults.
  const plain = insertTask(db, normalizeTask({ title: 'Plain', deadline_ts: 9000 }), { id: 't2', now: 78 });
  assert.deepEqual([plain.deadline_kind, plain.earliest_start_ts, plain.commitment, plain.done_minutes], ['soft', null, 'self', 0]);
  assert.deepEqual(db.prepare("SELECT * FROM tasks WHERE id = 't2'").get(), plain);
});

test('travel minutes are validated and default to zero', () => {
  assert.deepEqual(normalizeTravel({}), { travel_before_minutes: 0, travel_after_minutes: 0 });
  assert.deepEqual(normalizeTravel({ travel_before_minutes: 20, travel_after_minutes: 240 }), { travel_before_minutes: 20, travel_after_minutes: 240 });
  for (const value of [-1, 241, 1.5, '20', null, true]) {
    assert.throws(() => normalizeTravel({ travel_before_minutes: value }), /Invalid travel before minutes/, JSON.stringify(value));
    assert.throws(() => normalizeTravel({ travel_after_minutes: value }), /Invalid travel after minutes/, JSON.stringify(value));
  }
});

test('a travel field not mentioned keeps its value', () => {
  const existing = { travel_before_minutes: 15, travel_after_minutes: 30 };
  assert.deepEqual(normalizeTravel({ title: 'Renamed' }, existing), existing);
  assert.deepEqual(normalizeTravel({ travel_after_minutes: 0 }, existing), { travel_before_minutes: 15, travel_after_minutes: 0 });
});

test('a kind of activity must be one Flow knows', () => {
  assert.deepEqual(normalizeContext({}), { context: null });
  assert.deepEqual(normalizeContext({ context: 'exercise' }), { context: 'exercise' });
  for (const value of ['gym', '', 'Exercise', 3, true, ['admin']]) {
    assert.throws(() => normalizeContext({ context: value }), /Invalid context/, JSON.stringify(value));
  }
});

test('null clears a kind of activity', () => {
  assert.deepEqual(normalizeContext({ context: null }, { context: 'errand' }), { context: null });
});

test('a kind of activity not mentioned keeps its value, and is stored with the task', () => {
  assert.deepEqual(normalizeContext({ title: 'Renamed' }, { context: 'admin' }), { context: 'admin' });
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  const task = insertTask(db, { ...normalizeTask({ title: 'Run' }), context: 'exercise' }, { id: 't1', now: 1 });
  assert.equal(task.context, 'exercise');
  assert.deepEqual(db.prepare('SELECT * FROM tasks').get(), task);
  // Fields without one (federation, captures without a kind) store none.
  assert.equal(insertTask(db, normalizeTask({ title: 'Plain' }), { id: 't2', now: 2 }).context, null);
});
