process.env.TZ = 'UTC';
// Unit: the task update of PATCH /api/tasks/:id, moved to tasks-store.js (Phase 9 Task 5), and the
// same update made by a sentence (changeTaskBy): one act of the speaker, planned again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { taskFromBody, taskEdit, changeTask, changeTaskBy } from '../../src/tasks-store.js';
import { getKv } from '../../src/plan-store.js';
import { ids } from '../support/plan-corpus.js';

const NOW = Date.UTC(2030, 0, 7, 15);

function setup() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  const insert = db.prepare('INSERT INTO tasks (id, title, duration_minutes, created_at) VALUES (?, ?, 60, 1)');
  insert.run('r', 'Report');
  insert.run('s', 'Slides');
  const deps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: ids('x'), emit: () => {} };
  const row = (id) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  return { db, deps, row };
}

test('the lines of a task edit: done, open again, a wait alone, a follow-up alone, a release, and fields in words', () => {
  const { db, row } = setup();
  const r = row('r');
  const edit = (body, existing = r) => taskEdit(db, existing, taskFromBody(db, body, existing, NOW));
  assert.deepEqual(edit({ status: 'done' }), { verb: 'task.done', summary: '‘Report’ marked done' });
  assert.deepEqual(edit({ status: 'todo' }, { ...r, status: 'done' }), { verb: 'task.reopen', summary: '‘Report’ open again' });
  assert.deepEqual(edit({ waiting_on: 'Sam' }), { verb: 'task.wait', summary: '‘Report’ waits on Sam' });
  const waiting = { ...r, waiting_on: 'Sam', waiting_since: 1 };
  assert.equal(edit({ follow_up_ts: Date.UTC(2030, 0, 11, 10) }, waiting).verb, 'task.wait');
  assert.deepEqual(edit({ follow_up_ts: null }, { ...waiting, follow_up_ts: 5 }), { verb: 'task.wait', summary: 'No follow-up for ‘Report’' });
  assert.equal(edit({ waiting_on: null }, waiting).verb, 'task.release');
  assert.equal(edit({ after_task_id: 's' }).summary, '‘Report’ waits until ‘Slides’ is done');
  assert.deepEqual(edit({ title: 'Report v2', priority: 'high' }), { verb: 'task.update', summary: '‘Report v2’ changed: title, priority' });
  assert.deepEqual(edit({}), { verb: 'task.update', summary: '‘Report’ changed' });
});

test('a sentence\'s update: one act of the speaker, linked to the sentence, planned again; the same task again writes nothing', () => {
  const { db, deps, row } = setup();
  const out = changeTaskBy(db, NOW, deps, row('r'), { earliest_start_ts: Date.UTC(2030, 0, 8) }, { actor: 'integration:t1', captureId: 'c1' }, { verb: 'task.defer', summary: '‘Report’ not before Tuesday 8 January' });
  assert.equal(out.task.earliest_start_ts, Date.UTC(2030, 0, 8));
  const line = db.prepare("SELECT * FROM journal WHERE verb = 'task.defer'").get();
  assert.deepEqual([line.actor, line.capture_id, line.entity_id, line.summary, Boolean(line.plan_id)], ['integration:t1', 'c1', 'r', '‘Report’ not before Tuesday 8 January', true]);
  assert.equal(out.journal.id, line.id);
  const same = changeTaskBy(db, NOW, deps, row('r'), { earliest_start_ts: Date.UTC(2030, 0, 8) }, { actor: 'user', captureId: 'c2' });
  assert.deepEqual([same.journal, same.task.version], [null, row('r').version]);
  // A plan that cannot be made: the change stands, the tick plans again.
  const failing = { ...deps, refreshSeries: () => { throw new Error('calendar unreadable'); } };
  const done = changeTaskBy(db, NOW, failing, row('s'), { status: 'done' }, { actor: 'user', captureId: 'c3' });
  assert.equal(done.task.status, 'done');
  assert.equal(done.journal.summary, '‘Slides’ marked done');
  assert.equal(getKv(db, 'plan_dirty'), '1');
});

test('a value refused writes nothing and is thrown', () => {
  const { db, deps, row } = setup();
  const before = row('r');
  assert.throws(() => changeTask(db, NOW, deps, before, { duration_minutes: -5 }, { act: () => assert.fail('no act'), actor: 'user' }));
  assert.deepEqual(row('r'), before);
});
