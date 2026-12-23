// Unit: interpreting a stored capture into inbox items and tasks, exactly once, and the reply
// that reports what was written.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { normalizeTask, insertTask } from '../../src/tasks.js';
import { storePlan } from '../../src/plan-store.js';
import {
  createCapture, deleteCapture, processCapture, processDue, captureReply, applyItem, updateItem,
} from '../../src/capture.js';
import { act } from '../../src/journal.js';
import { undo } from '../../src/undo.js';
import { sortedSummary, captureLog, delay } from '../../src/routes/capture.js';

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
  assert.equal(r.last_error, 'model unreachable');
  assert.ok(r.next_attempt_at > T0);
  assert.equal(r.bad_outputs, 0);
  assert.equal(rows('capture_items').length, 0);
  assert.deepEqual(calls.failures, [[c.id, 'TypeError']], 'the failure is reported by kind only');
});

test('a failure hands on its stored reason', async () => {
  const { db, deps, model, clock, capture, row } = setup();
  const reasons = [];
  deps.onFailure = (id, e, reason) => reasons.push([id, e.name, reason, row(id).last_error]);
  model.answer = new TypeError('fetch failed');
  const a = capture('Buy milk');
  await processCapture(db, a.id, deps);
  model.answer = Object.assign(new Error('upstream 500'), { upstreamStatus: 500 });
  clock.now = row(a.id).next_attempt_at;
  await processCapture(db, a.id, deps);
  model.answer = {};
  const b = capture('call the plumber');
  await processCapture(db, b.id, deps);
  assert.deepEqual(reasons, [
    [a.id, 'TypeError', 'model unreachable', 'model unreachable'],
    [a.id, 'Error', 'model failed', 'model failed'],
    [b.id, 'Error', 'model answer unreadable', 'model answer unreadable'],
  ]);
});

test('the log says a model out of service once per outage, by its reason, and anything else each time', () => {
  const lines = [];
  const log = captureLog((line) => lines.push(line));
  log.answered();
  log.failed('c1', 'model unreachable');
  log.failed('c2', 'model unreachable');
  log.failed('c1', 'model timed out');
  log.failed('c3', 'could not save');
  log.failed('c3', 'could not save');
  log.failed('c4', 'model answer unreadable');
  log.failed('c2', 'model timed out');
  log.answered();
  log.answered();
  log.failed('c5', 'model failed');
  assert.deepEqual(lines, [
    'captures wait: model unreachable; they are kept and tried later',
    'captures wait: model timed out; they are kept and tried later',
    'capture c3 not sorted: could not save',
    'capture c3 not sorted: could not save',
    'capture c4 not sorted: model answer unreadable',
    'captures: the model answers',
    'captures wait: model failed; they are kept and tried later',
  ]);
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
  assert.equal(row(c.id).last_error, 'could not save');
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

test('relative dates are read against the time the capture was made, not the time it is sorted', async () => {
  const { db, deps, model, clock, capture } = setup();
  model.answer = { items: [entry({ title: 'Later' })] };
  const c = capture('call the bank tomorrow', T0);
  clock.now = T0 + 10 * 60 * 60 * 1000; // sorted ten hours later
  const seen = [];
  const context = deps.context;
  deps.context = (row) => { seen.push(row.created_at); return context(row); };
  await processCapture(db, c.id, deps);
  assert.deepEqual(seen, [T0]);
});

test('an answer that is not JSON counts as unusable, so the text becomes a note after three', async () => {
  const { db, deps, model, clock, capture, rows, row } = setup();
  model.answer = Object.assign(new Error('Model did not return valid JSON'), { badOutput: true });
  const c = capture('sort my receipts');
  for (const expected of [1, 2]) {
    assert.equal((await processCapture(db, c.id, deps)).outcome, 'retry');
    assert.equal(row(c.id).bad_outputs, expected);
    assert.equal(row(c.id).last_error, 'model answer unreadable');
    clock.now = row(c.id).next_attempt_at;
  }
  assert.equal((await processCapture(db, c.id, deps)).outcome, 'processed');
  assert.deepEqual(rows('capture_items').map((i) => [i.kind, i.detail]), [['note', 'sort my receipts']]);
});

test('the stored error is a short reason, never the error message', async () => {
  const secret = 'zebra-quartz-9981';
  const cases = [
    [new TypeError(`fetch failed ${secret}`), 'model unreachable'],
    [Object.assign(new Error(`aborted ${secret}`), { name: 'TimeoutError' }), 'model timed out'],
    [Object.assign(new Error(`aborted ${secret}`), { name: 'AbortError' }), 'model timed out'],
    [Object.assign(new Error(`Ollama responded 500: ${secret}`), { upstreamStatus: 500 }), 'model failed'],
    [Object.assign(new Error(`Unexpected token in ${secret}`), { badOutput: true }), 'model answer unreadable'],
  ];
  for (const [error, reason] of cases) {
    const { db, deps, model, capture, row } = setup();
    model.answer = error;
    const c = capture(secret);
    await processCapture(db, c.id, deps);
    assert.equal(row(c.id).last_error, reason, error.message);
  }
  const { db, deps, model, capture, row } = setup();
  model.answer = { items: [entry({ title: secret })] };
  deps.createTask = () => { throw new Error(`constraint failed: ${secret}`); };
  const c = capture('a write that fails');
  await processCapture(db, c.id, deps);
  assert.equal(row(c.id).last_error, 'could not save');
  const broken = setup();
  broken.deps.context = () => { throw new Error('no such table: projects'); };
  const b = broken.capture('context fails');
  assert.equal((await processCapture(broken.db, b.id, broken.deps)).outcome, 'retry');
  assert.equal(broken.row(b.id).last_error, 'could not save');
});

test('the reply says the AI is unavailable only when the model is the problem', async () => {
  const { db, deps, model, capture } = setup();
  model.answer = { items: [entry({ title: 'x' })] };
  deps.createTask = () => { throw new Error('disk I/O error'); };
  const c = capture('database trouble');
  await processCapture(db, c.id, deps);
  const reply = captureReply(db, c.id);
  assert.equal(reply.spoken, "Saved. I'll sort it out in a moment.");
  assert.deepEqual(reply.warnings, []);

  model.answer = Object.assign(new Error('Model did not return valid JSON'), { badOutput: true });
  const odd = capture('odd answer');
  await processCapture(db, odd.id, deps);
  assert.doesNotMatch(captureReply(db, odd.id).spoken, /unavailable/);

  for (const error of [new TypeError('fetch failed'), Object.assign(new Error('x'), { name: 'TimeoutError' }), Object.assign(new Error('x'), { upstreamStatus: 503 })]) {
    model.answer = error;
    const down = capture(`down ${error.name} ${error.upstreamStatus}`);
    await processCapture(db, down.id, deps);
    assert.match(captureReply(db, down.id).spoken, /AI is unavailable/, error.name);
  }
});

test('a capture deleted while the request waited gets a reply, not an error', () => {
  const { db, capture } = setup();
  const c = capture('gone soon');
  deleteCapture(db, c.id);
  const reply = captureReply(db, c.id);
  assert.deepEqual(Object.keys(reply).sort(), [...ENVELOPE_KEYS].sort());
  assert.deepEqual(reply.capture, { id: c.id, status: 'deleted', duplicate: false });
  assert.equal(reply.spoken, 'Saved, then deleted from your inbox.');
  assert.deepEqual(reply.results, []);
});

test('dismissed items are not counted as kept in the inbox', async () => {
  const { db, deps, model, capture, rows } = setup();
  model.answer = { items: [entry({ kind: 'idea', title: 'One', commitment: 'tentative' }), entry({ kind: 'idea', title: 'Two', commitment: 'tentative' })] };
  const c = capture('one and two');
  await processCapture(db, c.id, deps);
  updateItem(db, rows('capture_items')[0].id, { status: 'dismissed' });
  assert.equal(captureReply(db, c.id, { duplicate: true }).spoken, 'Saved. I kept 1 idea in your inbox.');
  updateItem(db, rows('capture_items')[1].id, { status: 'dismissed' });
  assert.equal(captureReply(db, c.id, { duplicate: true }).spoken, 'Saved. Nothing from it is left in your inbox.');
});

test('an item whose project was deleted becomes a task without a project', async () => {
  const { db, deps, model, capture, rows } = setup({ autoCreateTasks: false });
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('p1', 'Garden', '#123456', 1)").run();
  deps.context = () => ({ local: '2030-01-07T09:00', weekday: 'Monday', projects: [{ id: 'p1', name: 'Garden' }] });
  model.answer = { items: [entry({ title: 'Prune the roses', project: 'Garden' })] };
  const c = capture('prune the roses for the garden project');
  await processCapture(db, c.id, deps);
  const item = rows('capture_items')[0];
  assert.equal(JSON.parse(item.fields).project_id, 'p1');
  db.prepare("DELETE FROM projects WHERE id = 'p1'").run();
  const { task } = applyItem(db, item.id, {}, deps);
  assert.equal(task.project_id, null);
  assert.equal(rows('tasks')[0].title, 'Prune the roses');
});

test('a capture that was sorted or put back for later tells listeners; one that was not touched does not', async () => {
  const { db, deps, model, capture } = setup();
  const told = [];
  const listening = { ...deps, onChange: () => told.push('changed') };
  model.answer = brainDump;
  const sorted = capture('kitchen, weather station, cable');
  await processCapture(db, sorted.id, listening);
  assert.deepEqual(told, ['changed']);
  await processCapture(db, sorted.id, listening);
  assert.deepEqual(told, ['changed'], 'already processed: skipped, nothing changed');
  model.answer = Object.assign(new Error('down'), { name: 'TypeError' });
  await processCapture(db, capture('later').id, listening);
  assert.deepEqual(told, ['changed', 'changed'], 'put back with an error: the inbox changed');
  // Without a listener, nothing breaks.
  model.answer = brainDump;
  assert.equal((await processCapture(db, capture('no listener').id, deps)).outcome, 'processed');
});

test("the model's word for a decided task (commitment) never reaches the task, and captured deadlines are soft", async () => {
  const { db, deps, model, capture, rows } = setup();
  model.answer = { items: [entry({ title: 'File the visa form', commitment: 'clear', deadline: '2030-01-08T17:00', stated: ['deadline'] })] };
  await processCapture(db, capture('I have to file the visa form by tomorrow').id, deps);
  const [task] = rows('tasks');
  assert.equal(task.commitment, 'self');
  assert.equal(task.deadline_kind, 'soft');
  assert.ok(task.deadline_ts > 0);
  assert.equal('commitment' in JSON.parse(rows('capture_items')[0].fields), false);
});

describe('what the reply says about the plan', () => {
  /** A stored plan in which `taskHealth` and `issues` describe the tasks named. */
  const storeWith = (db, { taskHealth = {}, issues = [], reason = 'capture.processed', now, moved = false }) => {
    const ids = { n: 0 };
    const makeId = () => `plan${++ids.n}-${now}`;
    if (moved) {
      // A block that moves in this plan, so the plan records moved minutes.
      const [task] = db.prepare('SELECT id FROM tasks ORDER BY rowid').all();
      storePlan(db, { blocks: [{ id: 'blk', task_id: task.id, start_ts: now + 3600000, end_ts: now + 7200000, seq: 0, locked: 0 }], health: {}, issues: [] }, { reason: 'task.changed', now: now - 1, durationMs: 1, makeId });
      return storePlan(db, { blocks: [{ id: 'blk', task_id: task.id, start_ts: now + 7200000, end_ts: now + 10800000, seq: 0, locked: 0 }], health: taskHealth, issues }, { reason, now, durationMs: 1, makeId });
    }
    return storePlan(db, { blocks: [], health: taskHealth, issues }, { reason, now, durationMs: 1, makeId });
  };
  const healthy = { unscheduledMinutes: 0, atRisk: false, missesDeadline: false };
  const issueFor = (taskId, kind = 'hard_deadline_miss') => ({ kind, task_id: taskId, shortfall_minutes: 30, window: { from: 0, to: 1, available_minutes: 0, required_minutes: 30 }, because: [{ type: 'too_late', minutes: 30 }], options: [] });

  test('the reply names the plan and the issues of the tasks it created, and no one else\'s', async () => {
    const { db, deps, model, clock, capture, rows } = setup();
    insertTask(db, normalizeTask({ title: 'Someone else' }), { id: 'other', now: T0 });
    model.answer = { items: [entry({ title: `File the ${'very '.repeat(30)}long form` }), entry({ title: 'Buy stamps' })] };
    const c = capture('form and stamps');
    clock.now = T0 + 1000;
    await processCapture(db, c.id, deps);
    const [, form, stamps] = rows('tasks');
    const stored = storeWith(db, {
      now: T0 + 1000,
      taskHealth: { other: { ...healthy, atRisk: true, missesDeadline: true }, [form.id]: { unscheduledMinutes: 0, atRisk: true, missesDeadline: false }, [stamps.id]: healthy },
      issues: [issueFor('other'), issueFor(form.id)],
    });
    const reply = captureReply(db, c.id);
    assert.deepEqual(reply.schedule_changes, { plan_id: stored.planId, moved_minutes: 0, issues: [issueFor(form.id)] });
    assert.equal(reply.spoken, `Saved. I added 2 tasks. ${form.title.slice(0, 80)} doesn't fit before its deadline.`);
    assert.ok(form.title.length > 80, 'the title was cut');
  });

  test('a task with no time planned is said so', async () => {
    const { db, deps, model, capture, rows } = setup();
    model.answer = { items: [entry({ title: 'Paint the fence' })] };
    const c = capture('paint the fence');
    await processCapture(db, c.id, deps);
    const [task] = rows('tasks');
    storeWith(db, { now: T0, taskHealth: { [task.id]: { unscheduledMinutes: 30, atRisk: true, missesDeadline: false } }, issues: [issueFor(task.id, 'no_room_in_horizon')] });
    assert.equal(captureReply(db, c.id).spoken, "Saved. I added 1 task. I couldn't find time for Paint the fence yet.");
  });

  test('a task filed under a project that is not active is said not to be planned (review H2)', async () => {
    const { db, deps, model, capture, rows } = setup();
    db.prepare("INSERT INTO projects (id, name, color, created_at, status) VALUES ('p', 'Flow', '#123456', 1, 'paused'), ('d', 'Garden', '#123456', 2, 'done')").run();
    deps.context = () => ({ local: '2030-01-07T09:00', weekday: 'Monday', projects: [{ id: 'p', name: 'Flow' }, { id: 'd', name: 'Garden' }] });
    model.answer = { items: [entry({ title: 'Paint the fence', project: 'Flow' })] };
    const c = capture('paint the fence for flow');
    await processCapture(db, c.id, deps);
    const [task] = rows('tasks');
    assert.equal(task.project_id, 'p');
    // Not in the planner's input: the plan has no health for it.
    storeWith(db, { now: T0, taskHealth: {} });
    assert.equal(captureReply(db, c.id).spoken, 'Saved. I added 1 task. ‘Flow’ is paused: Paint the fence is not planned.');
    model.answer = { items: [entry({ title: 'Rake', project: 'Garden' }), entry({ title: 'Weed', project: 'Flow' }), entry({ title: 'Due', project: 'Flow', deadline: '2030-01-09T17:00' })] };
    const two = capture('rake and weed');
    await processCapture(db, two.id, deps);
    assert.equal(captureReply(db, two.id).spoken, 'Saved. I added 3 tasks. 2 of them are in projects that are not active and are not planned.', 'a dated one is planned whatever the state');
  });

  test('a capture that created no task reports no schedule change', async () => {
    const { db, deps, model, capture } = setup();
    insertTask(db, normalizeTask({ title: 'Someone else' }), { id: 'other', now: T0 });
    storeWith(db, { now: T0, taskHealth: { other: { unscheduledMinutes: 30, atRisk: true, missesDeadline: false } }, issues: [issueFor('other')] });
    model.answer = { items: [entry({ kind: 'idea', title: 'Maybe a boat', commitment: 'tentative' })] };
    const c = capture('maybe a boat');
    await processCapture(db, c.id, deps);
    const reply = captureReply(db, c.id);
    assert.deepEqual(reply.schedule_changes, { plan_id: null, moved_minutes: 0, issues: [] });
    assert.equal(reply.spoken, 'Saved. I kept 1 idea in your inbox.');
    // Nor does one still waiting for the model.
    assert.deepEqual(captureReply(db, capture('later').id).schedule_changes, { plan_id: null, moved_minutes: 0, issues: [] });
  });

  test('moved minutes are reported only for the replan this capture caused', async () => {
    const { db, deps, model, clock, capture, rows } = setup();
    model.answer = { items: [entry({ title: 'Write the speech' })] };
    clock.now = T0 + 5000;
    const c = capture('write the speech');
    await processCapture(db, c.id, deps);
    const [task] = rows('tasks');
    const health = { [task.id]: healthy };
    storeWith(db, { now: T0 + 4000, taskHealth: health, moved: true });
    assert.equal(captureReply(db, c.id).schedule_changes.moved_minutes, 0, 'a plan older than the capture');
    storeWith(db, { now: T0 + 5000, taskHealth: health, moved: true });
    assert.equal(captureReply(db, c.id).schedule_changes.moved_minutes, 60, 'its own replan moved an hour');
    storeWith(db, { now: T0 + 6000, taskHealth: health, moved: true, reason: 'task.changed' });
    assert.equal(captureReply(db, c.id).schedule_changes.moved_minutes, 0, 'a later plan for another reason');
    assert.equal(captureReply(db, c.id).spoken, 'Saved. I added 1 task.', 'everything fits: nothing more is said');
  });

  test('a task deleted since, or missing from the plan, is not mentioned', async () => {
    const { db, deps, model, capture, rows } = setup();
    model.answer = { items: [entry({ title: 'Gone soon' }), entry({ title: 'Not planned yet' })] };
    const c = capture('two things');
    await processCapture(db, c.id, deps);
    const [gone] = rows('tasks');
    storeWith(db, { now: T0, taskHealth: { [gone.id]: { unscheduledMinutes: 30, atRisk: true, missesDeadline: true } } });
    db.prepare('DELETE FROM tasks WHERE id = ?').run(gone.id);
    assert.equal(captureReply(db, c.id).spoken, 'Saved. I added 2 tasks.');
  });
});

// ---------- one act of Flow's own (P6 Task 5) ----------

describe('a capture sorted is one act', () => {
  /** The act deps routes/capture.js gives: Flow's own, linked to the words. */
  const acting = (db, deps) => (capture, write) => act(db, {
    actor: 'system', verb: 'capture.sort', policy: 'capture.create_task', captureId: capture.id, summary: () => sortedSummary(db, capture),
  }, write, { makeId: deps.makeId, now: deps.now }).value;

  test('tasks made from a capture are one system act, linked to the capture', async () => {
    const { db, deps, model, capture, rows } = setup();
    model.answer = brainDump;
    const c = capture('kitchen, weather station, cable');
    await processCapture(db, c.id, { ...deps, act: acting(db, deps) });
    const lines = rows('journal');
    assert.equal(lines.length, 1);
    assert.deepEqual([lines[0].actor, lines[0].verb, lines[0].policy, lines[0].capture_id, lines[0].undoable], ['system', 'capture.sort', 'capture.create_task', c.id, 1]);
    assert.match(lines[0].summary, /^2 tasks from what you said at \d{1,2}(:\d\d)? [AP]M: ‘Clean the kitchen’, ‘Order an Ethernet cable’$/);
    // The tasks made and the items they came from; the idea that waits is no change.
    assert.deepEqual(rows('journal_changes').map((r) => [r.tbl, r.op]).sort(), [['capture_items', 'update'], ['capture_items', 'update'], ['tasks', 'insert'], ['tasks', 'insert']]);
    // Taken back: the tasks go and the items are in the inbox again.
    undo(db, lines[0].id, T0 + 60_000, { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: deps.makeId, emit: () => {}, actor: 'user' });
    assert.equal(rows('tasks').length, 0);
    assert.deepEqual(rows('capture_items').map((i) => [i.status, i.entity_id]), [['open', null], ['open', null], ['open', null]]);
  });

  test('one task is said as one', async () => {
    const { db, deps, model, capture, rows } = setup();
    model.answer = { items: [entry({ title: 'Call the plumber' })] };
    await processCapture(db, capture('call the plumber').id, { ...deps, act: acting(db, deps) });
    assert.match(rows('journal')[0].summary, /^1 task from what you said at \d{1,2}(:\d\d)? [AP]M: ‘Call the plumber’$/);
  });

  test('with the setting off nothing is made and nothing is journalled', async () => {
    const { db, deps, model, capture, rows } = setup({ autoCreateTasks: false });
    model.answer = brainDump;
    await processCapture(db, capture('kitchen, weather station, cable').id, { ...deps, act: acting(db, deps) });
    assert.equal(rows('tasks').length, 0);
    assert.equal(rows('capture_items').length, 3);
    assert.deepEqual([rows('journal').length, rows('journal_changes').length], [0, 0]);
  });

  test('nothing is journalled when applying items throws', async () => {
    const { db, deps, model, capture, rows } = setup();
    model.answer = brainDump;
    const c = capture('kitchen, weather station, cable');
    const broken = { ...deps, act: acting(db, deps), createTask: () => { throw new Error('disk full'); } };
    assert.equal((await processCapture(db, c.id, broken)).outcome, 'retry');
    assert.deepEqual([rows('journal').length, rows('journal_changes').length, rows('tasks').length, rows('capture_items').length], [0, 0, 0, 0]);
  });

  test('a task made from an inbox item is one act when given', () => {
    const { db, deps, capture, rows } = setup({ autoCreateTasks: false });
    const c = capture('an idea');
    db.prepare(`INSERT INTO capture_items (id, capture_id, position, kind, title, detail, fields, status, created_at)
      VALUES ('i1', ?, 0, 'idea', 'Build a shed', '', '{}', 'open', ?)`).run(c.id, T0);
    const { task } = applyItem(db, 'i1', {}, {
      createTask: deps.createTask, replan: () => {},
      act: (title, write) => act(db, { actor: 'user', verb: 'capture.apply', summary: `${title} added` }, write, { makeId: deps.makeId, now: deps.now }).value,
    });
    assert.equal(task.title, 'Build a shed');
    assert.deepEqual(rows('journal_changes').map((r) => [r.tbl, r.op]), [['tasks', 'insert'], ['capture_items', 'update']]);
  });
});

test('a request waits at most eight seconds, whatever length is asked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [asked, held] of [[-5, 0], [0, 0], [1, 1], [7999, 7999], [8000, 8000], [8001, 8000], [2 ** 40, 8000], [Infinity, 8000], [NaN, 8000]]) {
    let over = false;
    const ended = delay(asked).then(() => { over = true; });
    if (held > 0) {
      t.mock.timers.tick(held - 1);
      await Promise.resolve();
      assert.equal(over, false, `${asked}: not before ${held} ms`);
    }
    t.mock.timers.tick(1);
    await ended;
    assert.equal(over, true, `${asked}`);
  }
});
