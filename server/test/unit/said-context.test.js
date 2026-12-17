process.env.TZ = 'UTC';
// Unit: what "that" is, and a question waiting (src/said-context.js; Phase 9 Task 3): one value in kv,
// written uncounted, read by the clock it is given.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { readContext, subjectOf, pendingOf, remember, clearPending, subjectOfAnswer, SUBJECT_MS, PENDING_MS, KEY } from '../../src/said-context.js';
import { SAID_UNDO_MS } from '../../src/intents.js';
import { dataChanges } from '../../src/journal.js';
import { getKv } from '../../src/plan-store.js';

const T0 = Date.UTC(2030, 0, 8, 13);
const MIN = 60 * 1000;

function setup() {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  const task = (id, title, status = 'todo') => db.prepare(`INSERT INTO tasks (id, title, duration_minutes, status, created_at, updated_at, version) VALUES (?, ?, 30, ?, 1, 1, 1)`).run(id, title, status);
  task('t1', 'Report');
  task('t2', 'Slides');
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES ('e1', 'Dentist', 1, 2, 1)").run();
  return { db, task };
}

test('the windows: "that" lives as long as "undo that" can reach; a question two minutes', () => {
  assert.equal(SUBJECT_MS, SAID_UNDO_MS);
  assert.equal(PENDING_MS, 2 * MIN);
  assert.equal(KEY, 'said_context');
});

test('the subject is the task of the line; of the one item; none for several; an event is kept only to say so', () => {
  assert.deepEqual(subjectOfAnswer('day_reset', [], { entity: { type: 'task', id: 't1' } }), { type: 'task', id: 't1' });
  assert.equal(subjectOfAnswer('day_reset', [], { entity: { type: 'plan', id: 'x' } }), null);
  const one = [{ type: 'answer', items: [{ type: 'task', id: 't2' }] }];
  assert.deepEqual(subjectOfAnswer('next_action', one, null), { type: 'task', id: 't2' });
  assert.deepEqual(subjectOfAnswer('whats_next', [{ type: 'answer', items: [{ type: 'event', id: 'e1' }] }], null), { type: 'event', id: 'e1' });
  assert.deepEqual(subjectOfAnswer('focus_start', one, null), { type: 'task', id: 't2' });
  assert.equal(subjectOfAnswer('next_action', [{ type: 'answer', items: [{ type: 'task', id: 't1' }, { type: 'task', id: 't2' }] }], null), null, 'several: none');
  assert.equal(subjectOfAnswer('plan_today', one, null), null, 'a list of the day names no one thing');
  assert.equal(subjectOfAnswer('next_action', [{ type: 'day' }], null), null);
  assert.deepEqual(subjectOfAnswer('resume', [{ type: 'answer', items: [], data: { resume: {}, task_id: 't1' } }], null), { type: 'task', id: 't1' });
  assert.equal(subjectOfAnswer('resume', [{ type: 'answer', items: [], data: { resume: {}, task_id: null } }], null), null, 'a note on no task');
  assert.equal(subjectOfAnswer('resume', [{ type: 'answer', items: [], data: { resume: {} } }], null), null, 'a project resumed');
  assert.equal(subjectOfAnswer('resume', [{ type: 'answer', items: [], data: null }], null), null);
});

test('after 15 minutes there is none; a task done or deleted is none', () => {
  const { db } = setup();
  assert.equal(subjectOf(db, T0), null, 'nothing said yet');
  remember(db, T0, { captureId: 'c1', subject: { type: 'task', id: 't1' } });
  assert.deepEqual(subjectOf(db, T0 + SUBJECT_MS), { type: 'task', id: 't1', title: 'Report' });
  assert.equal(subjectOf(db, T0 + SUBJECT_MS + 1), null);
  assert.equal(subjectOf(db, T0 - 1), null, 'a clock that went back reads none');
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 't1'").run();
  assert.equal(subjectOf(db, T0 + MIN), null);
  remember(db, T0, { captureId: 'c2', subject: { type: 'task', id: 'gone' } });
  assert.equal(subjectOf(db, T0 + MIN), null);
  remember(db, T0, { captureId: 'c3', subject: { type: 'event', id: 'e1' } });
  assert.deepEqual(subjectOf(db, T0 + MIN), { type: 'event', id: 'e1' });
  remember(db, T0, { captureId: 'c4', subject: { type: 'event', id: 'gone' } });
  assert.equal(subjectOf(db, T0 + MIN), null);
});

test('a thought\'s subject is the one task it made, once it is sorted', () => {
  const { db, task } = setup();
  db.prepare("INSERT INTO captures (id, text, source, status, attempts, bad_outputs, next_attempt_at, created_at, kind) VALUES ('c9', 'call the bank', 'api', 'pending', 0, 0, 1, 1, 'capture')").run();
  remember(db, T0, { captureId: 'c9' });
  assert.equal(subjectOf(db, T0), null, 'not sorted yet');
  task('t9', 'Call the bank');
  const item = db.prepare("INSERT INTO capture_items (id, capture_id, position, kind, title, detail, fields, status, entity_type, entity_id, created_at) VALUES (?, 'c9', ?, 'task', 'x', '', '{}', 'applied', 'task', ?, 1)");
  item.run('i1', 0, 't9');
  assert.deepEqual(subjectOf(db, T0 + MIN), { type: 'task', id: 't9', title: 'Call the bank' });
  item.run('i2', 1, 't2');
  assert.equal(subjectOf(db, T0 + MIN), null, 'two made: none');
});

test('a question lives 2 minutes; it is cleared and the rest kept; every write is uncounted', () => {
  const { db } = setup();
  const before = dataChanges(db);
  const pending = { intent: 'focus_start', text: 'start working on report', options: [{ n: 1, type: 'task', id: 't1', title: 'Report' }], until: T0 + PENDING_MS };
  remember(db, T0, { captureId: 'c1', pending });
  assert.deepEqual(pendingOf(db, T0 + PENDING_MS), pending);
  assert.equal(pendingOf(db, T0 + PENDING_MS + 1), null);
  assert.deepEqual(readContext(db), { capture_id: 'c1', at: T0, subject: null, pending });
  clearPending(db);
  assert.deepEqual(readContext(db), { capture_id: 'c1', at: T0, subject: null, pending: null });
  clearPending(db);
  assert.equal(pendingOf(db, T0), null);
  assert.equal(dataChanges(db), before, 'moves no revision');
  db.prepare("UPDATE kv SET value = 'not json' WHERE key = ?").run(KEY);
  assert.equal(readContext(db), null);
  assert.equal(subjectOf(db, T0), null);
  assert.ok(getKv(db, KEY));
});

/** A nudge said with sound `ago` before `at`, about a task (or an event). */
function nudgeSaid(db, { id = 'n1', at, ago = 0, type = 'task', subject = 't2', level = 1, quiet = 0 }) {
  db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, level, due_at, expires_at, title, body, detail, reason, status, quiet, sent_at, created_at, updated_at)
    VALUES (?, ?, 'up_next', ?, ?, ?, ?, ?, 'T', 'B', 'D', '[]', 'sent', ?, ?, ?, ?)`).run(id, `up_next:${id}`, type, subject, level, at - ago, at + 60 * MIN, quiet, at - ago, at - ago, at - ago);
}

test('review H2: a nudge said after the newest sentence is what "that" means; one about no task leaves no subject', () => {
  const { db } = setup();
  remember(db, T0, { captureId: 'c1', subject: { type: 'task', id: 't1' } });
  nudgeSaid(db, { at: T0, ago: 5 * MIN, subject: 't2' });
  assert.deepEqual(subjectOf(db, T0), { type: 'task', id: 't1', title: 'Report' }, 'a nudge said before the sentence: the sentence decides');
  nudgeSaid(db, { id: 'n2', at: T0 + 2 * MIN, subject: 't2' });
  assert.deepEqual(subjectOf(db, T0 + 3 * MIN), { type: 'task', id: 't2', title: 'Slides' }, 'said after it: the nudge decides');
  nudgeSaid(db, { id: 'n3', at: T0 + 4 * MIN, type: 'event', subject: 'e1' });
  assert.equal(subjectOf(db, T0 + 5 * MIN), null, 'a nudge about an event: no subject');
  db.prepare("UPDATE nudges SET status = 'answered' WHERE id = 'n3'").run();
  assert.deepEqual(subjectOf(db, T0 + 5 * MIN), { type: 'task', id: 't2', title: 'Slides' }, 'an answered nudge is no longer the one');
  nudgeSaid(db, { id: 'n4', at: T0 + 6 * MIN, type: null, subject: null });
  assert.equal(subjectOf(db, T0 + 6 * MIN), null, 'a nudge about nothing: no subject');
  db.prepare('DELETE FROM nudges').run();
  db.prepare('DELETE FROM kv').run();
  nudgeSaid(db, { id: 'n5', at: T0, subject: 't1' });
  assert.deepEqual(subjectOf(db, T0 + MIN), { type: 'task', id: 't1', title: 'Report' }, 'nothing said since: the nudge');
  nudgeSaid(db, { id: 'n6', at: T0 + 2 * MIN, subject: 't1', quiet: 1 });
  nudgeSaid(db, { id: 'n7', at: T0 + 3 * MIN, subject: 't2', level: 0 });
  assert.deepEqual(subjectOf(db, T0 + 4 * MIN), { type: 'task', id: 't1', title: 'Report' }, 'only a nudge said with sound counts');
});
