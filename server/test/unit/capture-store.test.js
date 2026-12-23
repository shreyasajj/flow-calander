// Unit: storing captures, finding repeats, claiming and releasing them for interpretation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import baseline from '../../src/migrations/001-baseline.js';
import {
  parseCaptureRequest, createCapture, getCapture, listCaptures, deleteCapture, claimCapture,
  releaseCapture, dueCaptures, recoverInterrupted, backoffMs, MAX_TEXT, SOURCES, replyEnvelope, pruneCommands, COMMAND_KEEP_MS, keepAsProject,
  updateItem,
} from '../../src/capture.js';

const T0 = 1_800_000_000_000;

function setup() {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  let n = 0;
  const makeId = () => `c${++n}`;
  const capture = (text, { source = 'app', idempotencyKey = null, now = T0 } = {}) =>
    createCapture(db, { text, source, idempotencyKey }, { makeId, now });
  const row = (id) => db.prepare('SELECT * FROM captures WHERE id = ?').get(id);
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  return { db, capture, row, count };
}

const rejects = (fn, field, value) => assert.throws(fn, (e) => {
  assert.equal(e.status, 400);
  assert.equal(e.fields[field], value);
  assert.ok(e.message);
  return true;
});

const addItem = (db, { id, captureId, position = 0, kind = 'task', title = 'x', fields = '{}', status = 'open', entityType = null, entityId = null }) =>
  db.prepare(`INSERT INTO capture_items (id, capture_id, position, kind, title, detail, fields, status, entity_type, entity_id, created_at)
    VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, 1)`).run(id, captureId, position, kind, title, fields, status, entityType, entityId);
const addTask = (db, id, title = 'Task') =>
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES (?, ?, 1)").run(id, title);

test('migration 002 adds the two tables to an existing database without touching its data', () => {
  const db = new Database(':memory:');
  migrate(db, [baseline]);
  addTask(db, 't1', 'Keep me');
  const before = db.prepare('SELECT * FROM tasks').all();
  const result = migrate(db, MIGRATIONS.slice(0, 2));
  assert.deepEqual(result.applied, ['captures']);
  assert.deepEqual(db.prepare('SELECT * FROM tasks').all(), before);
  for (const t of ['captures', 'capture_items']) {
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t), t);
  }
});

test('a capture needs text', () => {
  rejects(() => parseCaptureRequest({}), 'text', 'required');
  rejects(() => parseCaptureRequest(undefined), 'text', 'required');
  rejects(() => parseCaptureRequest({ text: '   ' }), 'text', 'required');
  rejects(() => parseCaptureRequest({ text: 5 }), 'text', 'required');
});

test('text over 8,000 characters is refused', () => {
  rejects(() => parseCaptureRequest({ text: 'a'.repeat(MAX_TEXT + 1) }), 'text', 'too_long');
  assert.equal(parseCaptureRequest({ text: ` ${'a'.repeat(MAX_TEXT)} ` }).text.length, MAX_TEXT, 'surrounding spaces do not count');
});

test('an unknown source, a non-numeric or out-of-range wait, and an over-long key are refused', () => {
  rejects(() => parseCaptureRequest({ text: 'hi', source: 'x' }), 'source', 'invalid');
  rejects(() => parseCaptureRequest({ text: 'hi', wait_ms: 'soon' }), 'wait_ms', 'invalid');
  rejects(() => parseCaptureRequest({ text: 'hi', wait_ms: 8001 }), 'wait_ms', 'invalid');
  rejects(() => parseCaptureRequest({ text: 'hi', wait_ms: -1 }), 'wait_ms', 'invalid');
  rejects(() => parseCaptureRequest({ text: 'hi', wait_ms: 1.5 }), 'wait_ms', 'invalid');
  rejects(() => parseCaptureRequest({ text: 'hi', idempotency_key: 'k'.repeat(201) }), 'idempotency_key', 'too_long');
  rejects(() => parseCaptureRequest({ text: 'hi', idempotency_key: 7 }), 'idempotency_key', 'invalid');
});

test('a blank or meaningless key is no key', () => {
  // What a Home Assistant template renders when the value it reads is missing.
  for (const key of ['', '   ', 'None', 'none', 'NULL', 'null', 'undefined', ' Undefined ']) {
    assert.equal(parseCaptureRequest({ text: 'hi' }, key).idempotencyKey, null, JSON.stringify(key));
    assert.equal(parseCaptureRequest({ text: 'hi', idempotency_key: key }).idempotencyKey, null, JSON.stringify(key));
  }
  assert.equal(parseCaptureRequest({ text: 'hi', idempotency_key: 'body' }, ' ').idempotencyKey, 'body', 'a blank header leaves the body key');
  assert.equal(parseCaptureRequest({ text: 'hi' }, 'nonesuch').idempotencyKey, 'nonesuch');
});

test('a valid request is read with its defaults', () => {
  assert.deepEqual(parseCaptureRequest({ text: '  Buy milk ' }), { text: 'Buy milk', source: 'api', idempotencyKey: null, waitMs: 0, capturedAt: null });
  assert.deepEqual(parseCaptureRequest({ text: 'x', source: 'voice', wait_ms: 8000, idempotency_key: 'k1' }),
    { text: 'x', source: 'voice', idempotencyKey: 'k1', waitMs: 8000, capturedAt: null });
});

test('the time a capture was made on the device is checked', () => {
  const HOUR = 60 * 60 * 1000;
  const at = (capturedAt) => parseCaptureRequest({ text: 'hi', captured_at: capturedAt }, undefined, T0).capturedAt;
  assert.equal(at(T0 - 26 * HOUR), T0 - 26 * HOUR);
  assert.equal(at(T0 + 4 * 60 * 1000), T0 + 4 * 60 * 1000, 'a device clock a little ahead is fine');
  assert.equal(at(null), null);
  rejects(() => at(T0 + 10 * 60 * 1000), 'captured_at', 'invalid');
  rejects(() => at(T0 - 400 * 24 * HOUR), 'captured_at', 'invalid');
  rejects(() => at(String(T0)), 'captured_at', 'invalid');
  rejects(() => at(T0 + 0.5), 'captured_at', 'invalid');
  rejects(() => at(Number.NaN), 'captured_at', 'invalid');
});

test('a capture made earlier on the device keeps that time', () => {
  const { db, row } = setup();
  const { capture: c } = createCapture(db, { text: 'said yesterday', source: 'offline', idempotencyKey: 'k', capturedAt: T0 - 1000 },
    { makeId: () => 'x1', now: T0 });
  assert.equal(row(c.id).created_at, T0 - 1000);
  assert.equal(row(c.id).next_attempt_at, T0, 'and is due now');
});

test('the header key wins over the body key', () => {
  assert.equal(parseCaptureRequest({ text: 'hi', idempotency_key: 'body' }, 'header').idempotencyKey, 'header');
});

test('a capture is stored pending and due immediately', () => {
  const { capture, row } = setup();
  const { capture: c, duplicate } = capture('Buy milk');
  assert.equal(duplicate, false);
  const r = row(c.id);
  assert.equal(r.text, 'Buy milk');
  assert.equal(r.source, 'app');
  assert.equal(r.status, 'pending');
  assert.equal(r.attempts, 0);
  assert.equal(r.next_attempt_at, T0);
  assert.equal(r.created_at, T0);
});

test('the same key with the same text is one capture', () => {
  const { capture, count } = setup();
  const first = capture('Buy milk', { idempotencyKey: 'k1' });
  const second = capture('Buy milk', { idempotencyKey: 'k1', now: T0 + 3_600_000 });
  assert.equal(second.duplicate, true);
  assert.equal(second.capture.id, first.capture.id);
  assert.equal(count('captures'), 1);
});

test('the same key with other text is a new capture, stored without the key', () => {
  const { capture, count, row } = setup();
  const first = capture('Buy milk', { idempotencyKey: 'k1' });
  const second = capture('Something else entirely', { idempotencyKey: 'k1', now: T0 + 1000 });
  assert.equal(second.duplicate, false);
  assert.notEqual(second.capture.id, first.capture.id);
  assert.equal(row(second.capture.id).text, 'Something else entirely');
  assert.equal(row(second.capture.id).idempotency_key, null);
  assert.equal(row(second.capture.id).status, 'pending');
  assert.equal(row(first.capture.id).idempotency_key, 'k1', 'the first keeps its key');
  const third = capture('A third thought', { idempotencyKey: 'k1', now: T0 + 2000 });
  assert.equal(third.duplicate, false);
  assert.equal(count('captures'), 3);
  assert.equal(capture('Buy milk', { idempotencyKey: 'k1', now: T0 + 3000 }).capture.id, first.capture.id, 'the key still finds its own text');
});

test('the same words from the same source within two minutes are one capture', () => {
  const { capture, count } = setup();
  const first = capture('Buy milk');
  const again = capture('Buy milk', { now: T0 + 119_000 });
  assert.equal(again.duplicate, true);
  assert.equal(again.capture.id, first.capture.id);
  const later = capture('Buy milk', { now: T0 + 121_000 });
  assert.equal(later.duplicate, false);
  assert.notEqual(later.capture.id, first.capture.id);
  assert.equal(count('captures'), 2);
});

test('the same words from another source are a separate capture', () => {
  const { capture, count } = setup();
  capture('Buy milk', { source: 'app' });
  assert.equal(capture('Buy milk', { source: 'voice' }).duplicate, false);
  assert.equal(count('captures'), 2);
});

test('only one worker can claim a capture', () => {
  const { db, capture, row } = setup();
  const { capture: c } = capture('Buy milk');
  assert.equal(claimCapture(db, c.id, T0), true);
  assert.equal(claimCapture(db, c.id, T0), false);
  assert.equal(row(c.id).status, 'processing');
  assert.equal(row(c.id).attempts, 1);
});

test('a released capture waits longer after each failure', () => {
  assert.equal(backoffMs(1, 60000), 60_000);
  assert.equal(backoffMs(2, 60000), 300_000);
  assert.equal(backoffMs(3, 60000), 900_000);
  assert.equal(backoffMs(4, 60000), 1_800_000);
  assert.equal(backoffMs(9, 60000), 1_800_000);

  const { db, capture, row } = setup();
  const { capture: c } = capture('Buy milk');
  claimCapture(db, c.id, T0);
  claimCapture(db, c.id, T0); // a second worker: no effect
  releaseCapture(db, c.id, { error: 'fetch failed', badOutput: false, retryBaseMs: 1000, now: T0 });
  const r = row(c.id);
  assert.equal(r.status, 'pending');
  assert.equal(r.last_error, 'fetch failed');
  assert.equal(r.next_attempt_at, T0 + 1000);
  assert.equal(r.bad_outputs, 0);
  assert.deepEqual(dueCaptures(db, T0 + 999), []);
  assert.deepEqual(dueCaptures(db, T0 + 1000).map((x) => x.id), [c.id]);

  claimCapture(db, c.id, T0 + 1000);
  releaseCapture(db, c.id, { error: 'fetch failed', badOutput: false, retryBaseMs: 1000, now: T0 + 1000 });
  assert.equal(row(c.id).next_attempt_at, T0 + 1000 + 5000, 'second failure waits five times as long');
});

test('an unusable model answer is counted separately', () => {
  const { db, capture, row } = setup();
  const { capture: c } = capture('Buy milk');
  claimCapture(db, c.id, T0);
  releaseCapture(db, c.id, { error: 'Model output had no items', badOutput: true, retryBaseMs: 1000, now: T0 });
  assert.equal(row(c.id).bad_outputs, 1);
  claimCapture(db, c.id, T0 + 1000);
  releaseCapture(db, c.id, { error: 'fetch failed', badOutput: false, retryBaseMs: 1000, now: T0 + 1000 });
  assert.equal(row(c.id).bad_outputs, 1);
});

test('releasing a capture deleted meanwhile does nothing', () => {
  const { db, capture, count } = setup();
  const { capture: c } = capture('Buy milk');
  claimCapture(db, c.id, T0);
  deleteCapture(db, c.id);
  releaseCapture(db, c.id, { error: 'fetch failed', badOutput: false, retryBaseMs: 1000, now: T0 });
  assert.equal(count('captures'), 0);
});

test('a long error is shortened', () => {
  const { db, capture, row } = setup();
  const { capture: c } = capture('Buy milk');
  claimCapture(db, c.id, T0);
  releaseCapture(db, c.id, { error: 'e'.repeat(1000), badOutput: false, retryBaseMs: 1000, now: T0 });
  assert.equal(row(c.id).last_error.length, 300);
});

test('due captures come oldest first and at most five at a time', () => {
  const { db, capture } = setup();
  const ids = [];
  for (let i = 0; i < 7; i++) ids.push(capture(`thought ${i}`, { now: T0 + i }).capture.id);
  assert.deepEqual(dueCaptures(db, T0 + 10).map((c) => c.id), ids.slice(0, 5));
  claimCapture(db, ids[0], T0);
  assert.equal(dueCaptures(db, T0 + 10).some((c) => c.id === ids[0]), false, 'a capture being worked on is not due');
});

test('captures interrupted by a restart are queued again', () => {
  const { db, capture, row } = setup();
  const { capture: c } = capture('Buy milk');
  capture('Other', { now: T0 + 1 });
  claimCapture(db, c.id, T0);
  assert.equal(recoverInterrupted(db, T0 + 5000), 1);
  assert.equal(row(c.id).status, 'pending');
  assert.deepEqual(dueCaptures(db, T0 + 5000).map((x) => x.id).includes(c.id), true);
  assert.equal(row(c.id).next_attempt_at, T0 + 5000);
});

test('listing shows newest first with items and counts', () => {
  const { db, capture } = setup();
  const older = capture('Clean the kitchen and maybe a weather station').capture;
  const newer = capture('Call the bank', { now: T0 + 10 }).capture;
  addItem(db, { id: 'i1', captureId: older.id, position: 1, kind: 'idea', title: 'Weather station', fields: '{"inferred":["priority"]}' });
  addItem(db, { id: 'i0', captureId: older.id, position: 0, kind: 'task', title: 'Clean the kitchen', status: 'dismissed' });
  db.prepare("UPDATE captures SET status = 'processed', processed_at = ? WHERE id = ?").run(T0 + 5, older.id);

  const { captures, counts } = listCaptures(db);
  assert.deepEqual(captures.map((c) => c.id), [newer.id, older.id]);
  assert.deepEqual(captures[1], {
    id: older.id, text: 'Clean the kitchen and maybe a weather station', source: 'app', status: 'processed',
    attempts: 0, last_error: null, created_at: T0, processed_at: T0 + 5,
    items: [
      { id: 'i0', position: 0, kind: 'task', title: 'Clean the kitchen', detail: '', fields: {}, status: 'dismissed', entity: null },
      { id: 'i1', position: 1, kind: 'idea', title: 'Weather station', detail: '', fields: { inferred: ['priority'] }, status: 'open', entity: null },
    ],
  });
  assert.deepEqual(captures[0].items, []);
  assert.deepEqual(counts, { pending: 1, open_items: 1 });

  assert.deepEqual(listCaptures(db, { limit: 1 }).captures.map((c) => c.id), [newer.id]);
  assert.deepEqual(listCaptures(db, { status: 'processed' }).captures.map((c) => c.id), [older.id]);
  assert.deepEqual(listCaptures(db, { status: 'processed' }).counts, counts, 'counts cover everything, not just the page');
});

test("an item's link reports whether its task still exists", () => {
  const { db, capture } = setup();
  const { capture: c } = capture('Buy milk');
  addTask(db, 't1', 'Buy milk');
  addItem(db, { id: 'i1', captureId: c.id, status: 'applied', entityType: 'task', entityId: 't1' });
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES ('e1', 'Dentist', 1, 2, 1)").run();
  addItem(db, { id: 'i2', captureId: c.id, position: 1, kind: 'event', status: 'applied', entityType: 'event', entityId: 'e1' });
  assert.deepEqual(getCapture(db, c.id).items.map((i) => i.entity), [
    { type: 'task', id: 't1', exists: true }, { type: 'event', id: 'e1', exists: true },
  ]);
  db.prepare("DELETE FROM tasks WHERE id = 't1'").run();
  db.prepare("DELETE FROM events WHERE id = 'e1'").run();
  assert.deepEqual(getCapture(db, c.id).items.map((i) => i.entity.exists), [false, false]);
});

test('deleting a capture removes its items and keeps the task it created', () => {
  const { db, capture, count } = setup();
  const { capture: c } = capture('Buy milk');
  addTask(db, 't1', 'Buy milk');
  addItem(db, { id: 'i1', captureId: c.id, status: 'applied', entityType: 'task', entityId: 't1' });
  assert.equal(deleteCapture(db, c.id), true);
  assert.equal(count('captures'), 0);
  assert.equal(count('capture_items'), 0);
  assert.equal(count('tasks'), 1);
  assert.equal(deleteCapture(db, c.id), false);
  assert.equal(deleteCapture(db, 'nope'), false);
});

test('an unknown capture is null', () => {
  const { db } = setup();
  assert.equal(getCapture(db, 'nope'), null);
});

// ---------- Commands and the tokens that sent captures ----------

test('a command is stored already handled and is never due', () => {
  const { db, row } = setup();
  const { capture: c } = createCapture(db, { text: "what's next", source: 'home_assistant', idempotencyKey: null, kind: 'command' }, { makeId: () => 'cmd', now: T0 });
  const r = row(c.id);
  assert.equal(r.kind, 'command');
  assert.equal(r.status, 'processed');
  assert.equal(r.processed_at, T0);
  assert.deepEqual(dueCaptures(db, T0 + 1_000_000), []);
  assert.equal(recoverInterrupted(db, T0), 0);
  assert.equal(claimCapture(db, c.id), false, 'nothing to interpret');
});

test('answered commands are pruned after seven days; thoughts never are', () => {
  const { db, count } = setup();
  let n = 0;
  const store = (text, kind, at) => createCapture(db, { text, source: 'api', idempotencyKey: null, kind }, { makeId: () => `p${++n}`, now: at });
  assert.equal(COMMAND_KEEP_MS, 7 * 24 * 60 * 60 * 1000);
  store("what's next", 'command', T0 - COMMAND_KEEP_MS - 1);
  store('what is my plan today', 'command', T0 - COMMAND_KEEP_MS + 1);
  store('an old thought', 'capture', T0 - 100 * COMMAND_KEEP_MS);
  const processedThought = store('an old sorted thought', 'capture', T0 - 2 * COMMAND_KEEP_MS).capture;
  db.prepare("UPDATE captures SET status = 'processed' WHERE id = ?").run(processedThought.id);
  assert.equal(pruneCommands(db, T0), 1);
  assert.deepEqual(db.prepare('SELECT text FROM captures ORDER BY rowid').all().map((r) => r.text),
    ['what is my plan today', 'an old thought', 'an old sorted thought']);
  assert.equal(pruneCommands(db, T0), 0);
  assert.equal(count('captures'), 3);
});

test('the inbox list leaves commands out and can list them on request', () => {
  const { db, capture } = setup();
  capture('buy milk');
  createCapture(db, { text: "what's next", source: 'app', idempotencyKey: null, kind: 'command' }, { makeId: () => 'cmd', now: T0 + 1 });
  const inbox = listCaptures(db);
  assert.deepEqual(inbox.captures.map((c) => c.text), ['buy milk']);
  assert.deepEqual(inbox.counts, { pending: 1, open_items: 0 });
  assert.deepEqual(listCaptures(db, { kind: 'command' }).captures.map((c) => c.text), ["what's next"]);
  assert.deepEqual(listCaptures(db, { kind: 'command', status: 'processed' }).captures.map((c) => c.id), ['cmd']);
  assert.deepEqual(listCaptures(db, { status: 'processed' }).captures, [], 'a processed filter still lists thoughts only');
});

test('the same words as a command and as a thought are two captures', () => {
  const { db, count } = setup();
  const thought = createCapture(db, { text: "what's next", source: 'app', idempotencyKey: null }, { makeId: () => 'a', now: T0 });
  const command = createCapture(db, { text: "what's next", source: 'app', idempotencyKey: null, kind: 'command' }, { makeId: () => 'b', now: T0 + 1 });
  assert.equal(command.duplicate, false);
  assert.notEqual(command.capture.id, thought.capture.id);
  const again = createCapture(db, { text: "what's next", source: 'app', idempotencyKey: null, kind: 'command' }, { makeId: () => 'c', now: T0 + 2 });
  assert.equal(again.duplicate, true, 'a repeated command within two minutes is the same one');
  assert.equal(again.capture.id, 'b');
  assert.equal(count('captures'), 2);
});

test('the token that sent a capture is recorded', () => {
  const { db, row } = setup();
  const { capture: c } = createCapture(db, { text: 'water the plants', source: 'home_assistant', idempotencyKey: null, tokenId: 'tok1' }, { makeId: () => 'x', now: T0 });
  assert.equal(row(c.id).token_id, 'tok1');
  assert.equal(row(c.id).kind, 'capture');
  const { capture: mine } = createCapture(db, { text: 'by hand', source: 'app', idempotencyKey: null }, { makeId: () => 'y', now: T0 });
  assert.equal(row(mine.id).token_id, null);
  assert.equal('token_id' in getCapture(db, c.id), false, 'the inbox view does not show it');
});

test('home_assistant is a known source', () => {
  assert.ok(SOURCES.has('home_assistant'));
  assert.equal(parseCaptureRequest({ text: 'hi', source: 'home_assistant' }).source, 'home_assistant');
});

test('every reply has the same fields', () => {
  const reply = replyEnvelope({ spoken: 'Hi.', capture: { id: 'c', status: 'processed', duplicate: false }, results: [] });
  assert.deepEqual(reply, {
    ok: true, spoken: 'Hi.', capture: { id: 'c', status: 'processed', duplicate: false }, conversation_id: null, results: [],
    schedule_changes: { plan_id: null, moved_minutes: 0, issues: [] }, follow_up: null, warnings: [], approval_required: null,
  });
  assert.deepEqual(replyEnvelope({ spoken: 'x', capture: null, results: [], warnings: ['w'] }).warnings, ['w']);
});

// ---------- 8a: an idea kept as a project ----------

test('only an idea, a note or a question is kept as a project; its name is the title cut to 80, its note the detail', () => {
  const { db, capture } = setup();
  const { capture: c } = capture('ideas');
  const item = (id, kind, title, detail = '') => db.prepare("INSERT INTO capture_items (id, capture_id, position, kind, title, detail, fields, status, created_at) VALUES (?, ?, 0, ?, ?, ?, '{}', 'open', ?)")
    .run(id, c.id, kind, title, detail, T0);
  let n = 0;
  const deps = { makeId: () => `p${++n}`, now: T0 + 5, act: (write) => db.transaction(write)() };
  item('t', 'task', 'Call the plumber');
  item('e', 'event', 'Dentist');
  for (const id of ['t', 'e']) {
    assert.throws(() => keepAsProject(db, id, deps), (e) => e.status === 400 && e.message === 'Only an idea, a note or a question is kept as a project');
  }
  assert.throws(() => keepAsProject(db, 'none', deps), (e) => e.status === 404);
  item('long', 'note', `  ${'x'.repeat(100)}  `, 'd'.repeat(2500));
  const { project, item: kept } = keepAsProject(db, 'long', deps);
  assert.deepEqual([project.name.length, project.note.length, project.status, project.status_at, project.capture_id], [80, 2000, 'idea', T0 + 5, c.id]);
  assert.deepEqual([kept.status, kept.entity], ['applied', { type: 'project', id: project.id, exists: true }]);
  assert.throws(() => keepAsProject(db, 'long', deps), (e) => e.status === 409 && e.current.status === 'applied');
  item('q', 'question', 'x'.repeat(80).toUpperCase());
  assert.throws(() => keepAsProject(db, 'q', deps), (e) => e.status === 409 && e.current.id === project.id, 'the same name in another case');
});

test('9a: an item applied to something remembered names it, and says when it is gone', () => {
  const { db, capture } = setup();
  const { capture: c } = capture('the gate code is 4411');
  addItem(db, { id: 'i1', captureId: c.id, kind: 'idea' });
  db.prepare("INSERT INTO memories (id, kind, text, source, created_at, updated_at) VALUES ('m1', 'note', 'the gate code is 4411', 'typed', 1, 1)").run();
  assert.deepEqual(updateItem(db, 'i1', { status: 'applied', entity_type: 'memory', entity_id: 'm1' }).entity, { type: 'memory', id: 'm1', exists: true });
  db.prepare("DELETE FROM memories WHERE id = 'm1'").run();
  assert.deepEqual(getCapture(db, c.id).items[0].entity, { type: 'memory', id: 'm1', exists: false });
  assert.throws(() => updateItem(db, 'i1', { status: 'applied', entity_type: 'memory', entity_id: 'gone' }), (e) => e.status === 400);
});
