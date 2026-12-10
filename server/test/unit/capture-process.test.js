// Unit: interpreting a stored capture into inbox items and tasks, exactly once, and the reply
// that reports what was written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { normalizeTask, insertTask } from '../../src/tasks.js';
import {
  createCapture, deleteCapture, processCapture, processDue, captureReply, applyItem, updateItem,
} from '../../src/capture.js';

const T0 = 1_800_000_000_000;
const ENVELOPE_KEYS = ['ok', 'spoken', 'capture', 'conversation_id', 'results', 'schedule_changes', 'follow_up', 'warnings', 'approval_required'];

/** A full model entry, overridden by `over`. */
const entry = (over = {}) => ({
  kind: 'task', title: 'Something', detail: '', commitment: 'clear', priority: 'medium', duration_minutes: 30,
  deadline: null, category: 'work', project: null, start: null, end: null, stated: ['title'], ...over,
});

function setup({ autoCreateTasks = true } = {}) {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  let n = 0;
  const makeId = () => `id${++n}`;
  const clock = { now: T0 };
  const calls = { replan: 0, failures: [] };
  const model = { answer: { items: [] } };
  const deps = {
    extract: async () => {
      if (model.answer instanceof Error) throw model.answer;
      return typeof model.answer === 'function' ? model.answer() : model.answer;
    },
    context: () => ({ local: '2030-01-07T09:00', weekday: 'Monday', projects: [] }),
    settings: () => ({ capture: { autoCreateTasks } }),
    createTask: (fields) => insertTask(db, normalizeTask(fields), { id: makeId(), now: clock.now }),
    replan: () => { calls.replan += 1; },
    onFailure: (id, e) => calls.failures.push([id, e.name]),
    makeId,
    now: () => clock.now,
    retryBaseMs: 1000,
  };
  const capture = (text, at = clock.now) => createCapture(db, { text, source: 'app', idempotencyKey: null }, { makeId, now: at }).capture;
  const rows = (table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  const row = (id) => db.prepare('SELECT * FROM captures WHERE id = ?').get(id);
  return { db, deps, model, clock, calls, capture, rows, row };
}

const brainDump = { items: [
  entry({ title: 'Clean the kitchen', category: 'personal' }),
  entry({ kind: 'idea', title: 'Build a weather station', commitment: 'tentative' }),
  entry({ title: 'Order an Ethernet cable', category: 'work', detail: 'Cat 6' }),
] };

test('clear tasks are created and linked; ideas wait in the inbox', async () => {
  const { db, deps, model, calls, capture, rows, row } = setup();
  model.answer = brainDump;
  const c = capture('kitchen, weather station, cable');
  assert.deepEqual(await processCapture(db, c.id, deps), { outcome: 'processed', createdTasks: 2 });
  const tasks = rows('tasks');
  assert.deepEqual(tasks.map((t) => [t.title, t.category, t.description]),
    [['Clean the kitchen', 'personal', ''], ['Order an Ethernet cable', 'work', 'Cat 6']]);
  const items = rows('capture_items');
  assert.deepEqual(items.map((i) => [i.position, i.kind, i.status, i.entity_type, i.entity_id]), [
    [0, 'task', 'applied', 'task', tasks[0].id],
    [1, 'idea', 'open', null, null],
    [2, 'task', 'applied', 'task', tasks[1].id],
  ]);
  assert.equal(row(c.id).status, 'processed');
  assert.equal(row(c.id).processed_at, T0);
  assert.equal(calls.replan, 1);
});

test('with automatic tasks switched off everything waits in the inbox', async () => {
  const { db, deps, model, calls, capture, rows } = setup({ autoCreateTasks: false });
  model.answer = brainDump;
  const c = capture('kitchen, weather station, cable');
  assert.deepEqual(await processCapture(db, c.id, deps), { outcome: 'processed', createdTasks: 0 });
  assert.equal(rows('tasks').length, 0);
  assert.deepEqual(rows('capture_items').map((i) => i.status), ['open', 'open', 'open']);
  assert.equal(calls.replan, 0);
});

test('a model that cannot be reached leaves the capture queued with the reason', async () => {
  const { db, deps, model, calls, capture, rows, row } = setup();
  model.answer = new TypeError('fetch failed');
  const c = capture('Buy milk');
  assert.deepEqual(await processCapture(db, c.id, deps), { outcome: 'retry', createdTasks: 0 });
  const r = row(c.id);
  assert.equal(r.status, 'pending');
  assert.equal(r.last_error, 'fetch failed');
  assert.ok(r.next_attempt_at > T0);
  assert.equal(r.bad_outputs, 0);
  assert.equal(rows('capture_items').length, 0);
  assert.deepEqual(calls.failures, [[c.id, 'TypeError']], 'the failure is reported by kind only');
});

test('unusable output is retried twice, then the text is kept as a note', async () => {
  const { db, deps, model, clock, capture, rows, row } = setup();
  model.answer = {};
  const c = capture('call the plumber about the leak');
  assert.equal((await processCapture(db, c.id, deps)).outcome, 'retry');
  assert.equal(row(c.id).bad_outputs, 1);
  clock.now = row(c.id).next_attempt_at;
  assert.equal((await processCapture(db, c.id, deps)).outcome, 'retry');
  assert.equal(row(c.id).bad_outputs, 2);
  clock.now = row(c.id).next_attempt_at;
  assert.equal((await processCapture(db, c.id, deps)).outcome, 'processed');
  assert.deepEqual(rows('capture_items').map((i) => [i.kind, i.detail]), [['note', 'call the plumber about the leak']]);
  assert.equal(row(c.id).last_error, null);
});

test('nothing is written when applying items throws', async () => {
  const { db, deps, model, calls, capture, rows, row } = setup();
  model.answer = { items: [entry({ title: 'First' }), entry({ title: 'Second' })] };
  const realCreate = deps.createTask;
  deps.createTask = (fields) => {
    if (fields.title === 'Second') throw new Error('disk full');
    return realCreate(fields);
  };
  const c = capture('first and second');
  assert.deepEqual(await processCapture(db, c.id, deps), { outcome: 'retry', createdTasks: 0 });
  assert.equal(rows('capture_items').length, 0);
  assert.equal(rows('tasks').length, 0, 'the first task was rolled back');
  assert.equal(row(c.id).status, 'pending');
  assert.equal(row(c.id).last_error, 'disk full');
  assert.equal(calls.replan, 0);
});

test('a capture claimed by one worker is skipped by another', async () => {
  const { db, deps, capture, rows } = setup();
  let release;
  const gate = new Promise((r) => { release = r; });
  deps.extract = async () => { await gate; return { items: [entry({ title: 'Only once' })] }; };
  const c = capture('only once');
  const first = processCapture(db, c.id, deps);
  const second = processCapture(db, c.id, deps);
  release();
  const outcomes = (await Promise.all([first, second])).map((r) => r.outcome).sort();
  assert.deepEqual(outcomes, ['processed', 'skipped']);
  assert.equal(rows('capture_items').length, 1);
  assert.equal(rows('tasks').length, 1);
});

test('a capture deleted while the model was thinking is dropped quietly', async () => {
  const { db, deps, capture, rows, calls } = setup();
  const c = capture('forget it');
  deps.extract = async () => { deleteCapture(db, c.id); return { items: [entry({ title: 'Ghost' })] }; };
  assert.deepEqual(await processCapture(db, c.id, deps), { outcome: 'skipped', createdTasks: 0 });
  assert.equal(rows('capture_items').length, 0);
  assert.equal(rows('tasks').length, 0);
  assert.equal(calls.replan, 0);
});

test('a capture deleted while the model failed is dropped quietly too', async () => {
  const { db, deps, capture, rows } = setup();
  const c = capture('forget it');
  deps.extract = async () => { deleteCapture(db, c.id); throw new Error('fetch failed'); };
  assert.deepEqual(await processCapture(db, c.id, deps), { outcome: 'retry', createdTasks: 0 });
  assert.equal(rows('captures').length, 0);
});

test('due captures are worked through in order', async () => {
  const { db, deps, model, capture, rows } = setup();
  model.answer = { items: [entry({ kind: 'note', title: 'n' })] };
  const ids = [capture('one', T0).id, capture('two', T0 + 1).id, capture('three', T0 + 2).id];
  deps.now = () => T0 + 10;
  assert.equal(await processDue(db, deps), 3);
  assert.deepEqual(rows('captures').map((c) => c.status), ['processed', 'processed', 'processed']);
  assert.deepEqual([...new Set(rows('capture_items').map((i) => i.capture_id))], ids);
  assert.equal(await processDue(db, deps), 0, 'nothing is left');
});

test('the reply lists what was written and nothing else', async () => {
  const { db, deps, model, capture, rows } = setup();
  model.answer = brainDump;
  const c = capture('kitchen, weather station, cable');
  await processCapture(db, c.id, deps);
  const reply = captureReply(db, c.id);
  const [t1, t2] = rows('tasks');
  const idea = rows('capture_items')[1];
  assert.deepEqual(reply.results, [
    { type: 'task', id: t1.id, action: 'created', title: 'Clean the kitchen' },
    { type: 'capture_item', id: idea.id, action: 'stored', kind: 'idea', title: 'Build a weather station' },
    { type: 'task', id: t2.id, action: 'created', title: 'Order an Ethernet cable' },
  ]);
  assert.equal(reply.spoken, 'Saved. I added 2 tasks and kept 1 idea in your inbox.');
  assert.deepEqual(reply.capture, { id: c.id, status: 'processed', duplicate: false });
  assert.deepEqual(reply.warnings, []);
  assert.equal(captureReply(db, c.id, { duplicate: true }).capture.duplicate, true);
});

test('the reply for a queued capture says so and warns when the model is down', async () => {
  const { db, deps, model, capture } = setup();
  const waiting = capture('not yet');
  const queued = captureReply(db, waiting.id);
  assert.match(queued.spoken, /in a moment/);
  assert.deepEqual(queued.warnings, []);
  assert.deepEqual(queued.results, []);

  model.answer = new Error('fetch failed');
  const down = capture('model down');
  await processCapture(db, down.id, deps);
  const reply = captureReply(db, down.id);
  assert.match(reply.spoken, /AI is unavailable/);
  assert.equal(reply.ok, true, 'the text is stored, so the request succeeded');
  assert.deepEqual(reply.warnings, ['The AI model is unavailable; this will be sorted later.']);
  assert.equal(reply.capture.status, 'pending');
});

test('every envelope field is present', () => {
  const { db, capture } = setup();
  const reply = captureReply(db, capture('hello').id);
  assert.deepEqual(Object.keys(reply).sort(), [...ENVELOPE_KEYS].sort());
  assert.equal(reply.conversation_id, null);
  assert.equal(reply.follow_up, null);
  assert.equal(reply.approval_required, null);
  assert.deepEqual(reply.schedule_changes, { plan_id: null, moved_minutes: 0, issues: [] });
});

async function withIdea() {
  const s = setup();
  s.model.answer = { items: [
    entry({ kind: 'idea', title: 'Weather station', commitment: 'tentative', duration_minutes: 120, category: 'personal' }),
    entry({ kind: 'event', title: 'Dentist', start: '2030-01-08T15:00' }),
  ] };
  const c = s.capture('weather station; dentist tuesday 3pm');
  await processCapture(s.db, c.id, s.deps);
  const [idea, event] = s.rows('capture_items');
  return { ...s, idea, event };
}

test('an idea can be turned into a task', async () => {
  const { db, deps, calls, idea, rows } = await withIdea();
  const { item, task } = applyItem(db, idea.id, {}, deps);
  assert.deepEqual(rows('tasks').map((t) => [t.id, t.title, t.duration_minutes, t.category]), [[task.id, 'Weather station', 120, 'personal']]);
  assert.equal(item.status, 'applied');
  assert.deepEqual(item.entity, { type: 'task', id: task.id, exists: true });
  assert.equal(calls.replan, 1);
});

test('overrides change the task that is created', async () => {
  const { db, deps, idea } = await withIdea();
  const { task } = applyItem(db, idea.id, { duration_minutes: 90, title: 'Solder the station' }, deps);
  assert.equal(task.duration_minutes, 90);
  assert.equal(task.title, 'Solder the station');
});

test('a note becomes a task with the usual defaults', async () => {
  const { db, deps, model, capture, rows } = setup();
  model.answer = { items: [entry({ kind: 'note', title: 'Gutter is loose' })] };
  const c = capture('gutter');
  await processCapture(db, c.id, deps);
  const { task } = applyItem(db, rows('capture_items')[0].id, undefined, deps);
  assert.equal(task.title, 'Gutter is loose');
  assert.equal(task.duration_minutes, 30);
});

test('an item cannot be applied twice, and events are reviewed elsewhere', async () => {
  const { db, deps, idea, event, rows } = await withIdea();
  applyItem(db, idea.id, {}, deps);
  const status = (fn) => { try { fn(); } catch (e) { return [e.status, e.message]; } return null; };
  assert.deepEqual(status(() => applyItem(db, idea.id, {}, deps)), [409, 'This item was already handled']);
  assert.deepEqual(status(() => applyItem(db, event.id, {}, deps)), [400, 'Review events in the event form']);
  assert.deepEqual(status(() => applyItem(db, 'nope', {}, deps)), [404, 'Item not found']);
  assert.equal(rows('tasks').length, 1);
});

test('invalid overrides are refused and nothing changes', async () => {
  const { db, deps, idea, rows } = await withIdea();
  assert.throws(() => applyItem(db, idea.id, { priority: 'whenever' }, deps), (e) => e.status === 400 && e.message === 'Invalid priority');
  assert.equal(rows('tasks').length, 0);
  assert.equal(rows('capture_items')[0].status, 'open');
});

test('an item can be dismissed, reopened and linked to an event', async () => {
  const { db, event } = await withIdea();
  assert.equal(updateItem(db, event.id, { status: 'dismissed' }).status, 'dismissed');
  assert.equal(updateItem(db, event.id, { status: 'open' }).status, 'open');
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES ('e9', 'Dentist', 1, 2, 1)").run();
  const linked = updateItem(db, event.id, { status: 'applied', entity_type: 'event', entity_id: 'e9' });
  assert.equal(linked.status, 'applied');
  assert.deepEqual(linked.entity, { type: 'event', id: 'e9', exists: true });
  const reopened = updateItem(db, event.id, { status: 'open' });
  assert.equal(reopened.entity, null, 'reopening clears the link');

  const status = (fn) => { try { fn(); } catch (e) { return [e.status, e.message]; } return null; };
  assert.deepEqual(status(() => updateItem(db, event.id, { status: 'applied', entity_type: 'event', entity_id: 'nope' })), [400, 'Unknown task or event']);
  assert.deepEqual(status(() => updateItem(db, event.id, { status: 'applied', entity_type: 'project', entity_id: 'e9' })), [400, 'Unknown task or event']);
  assert.deepEqual(status(() => updateItem(db, event.id, { status: 'applied', entity_type: 'constructor', entity_id: 'e9' })), [400, 'Unknown task or event']);
  assert.deepEqual(status(() => updateItem(db, event.id, { status: 'done' }))[0], 400);
  assert.deepEqual(status(() => updateItem(db, event.id, undefined))[0], 400);
  assert.deepEqual(status(() => updateItem(db, 'nope', { status: 'open' })), [404, 'Item not found']);
});
