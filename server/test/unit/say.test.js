process.env.TZ = 'UTC'; // These examples are written on the UTC clock; the *-zone files cover other zones.
// Unit: one sentence said to Flow — stored first, then answered as a command or treated as a
// capture. The model and the planner are stubs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { say } from '../../src/say.js';
import { readToday } from '../../src/today.js';
import { startMyDay } from '../../src/scheduler.js';

const T0 = Date.UTC(2030, 0, 8, 13);
const ENVELOPE = ['ok', 'spoken', 'capture', 'conversation_id', 'results', 'schedule_changes', 'follow_up', 'warnings', 'approval_required'];

function setup() {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  let n = 0;
  const calls = { interpret: [], startDay: [] };
  const rows = () => db.prepare('SELECT * FROM captures ORDER BY rowid').all();
  let startedAt = null;
  const deps = {
    makeId: () => `c${++n}`,
    now: () => T0,
    interpret: async (id, waitMs) => { calls.interpret.push([id, waitMs]); },
    // One start a day, as the scheduler's: what was stored when it was called is kept.
    startDay: (now, options) => {
      calls.startDay.push({ now, options, stored: rows().map((r) => [r.kind, r.status]) });
      const already = startedAt !== null;
      startedAt ??= now;
      return { day: '2030-01-08', started_at: startedAt, start_source: 'voice', already_started: already };
    },
  };
  const call = (body, { key, principal = { kind: 'session', via: 'header' } } = {}) => say(db, body, key, principal, deps);
  return { db, calls, rows, call };
}

test('a command is stored, answered, and not sent for interpretation', async () => {
  const { calls, rows, call } = setup();
  const { status, body } = await call({ text: "Flow, what's my plan today?" });
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.spoken, 'Nothing else is planned for today.');
  assert.equal(body.results[0].type, 'answer');
  assert.equal(body.results[0].topic, 'plan_today');
  assert.deepEqual(body.capture, { id: 'c1', status: 'processed', duplicate: false });
  const stored = rows();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].kind, 'command');
  assert.equal(stored[0].status, 'processed');
  assert.equal(stored[0].source, 'api');
  assert.deepEqual(calls.interpret, []);
});

test('anything else is a capture', async () => {
  const { calls, rows, call } = setup();
  const { status, body } = await call({ text: 'remember to call the bank', source: 'home_assistant' });
  assert.equal(status, 201);
  assert.deepEqual(calls.interpret, [['c1', 5000]]);
  assert.equal(rows()[0].kind, 'capture');
  assert.equal(rows()[0].source, 'home_assistant');
  assert.deepEqual(body.capture, { id: 'c1', status: 'pending', duplicate: false });
  assert.match(body.spoken, /^Saved/);
});

test('the wait defaults to five seconds and can be set', async () => {
  const { calls, call } = setup();
  await call({ text: 'one thought' });
  await call({ text: 'another thought', wait_ms: 0 });
  await call({ text: 'a third thought', wait_ms: 6000 });
  assert.deepEqual(calls.interpret.map(([, wait]) => wait), [5000, 0, 6000]);
});

test('every envelope field is present on both kinds of answer', async () => {
  const { call } = setup();
  for (const text of ["what's next", 'buy milk']) {
    const { body } = await call({ text });
    assert.deepEqual(Object.keys(body), ENVELOPE, text);
    assert.equal(body.conversation_id, null);
    assert.equal(body.follow_up, null);
    assert.equal(body.approval_required, null);
    assert.deepEqual(body.schedule_changes, { plan_id: null, moved_minutes: 0, issues: [] });
    assert.ok(Array.isArray(body.warnings));
  }
});

test('a repeated command with the same key answers again and stores nothing new', async () => {
  const { rows, call } = setup();
  const first = await call({ text: "what's next" }, { key: 'k1' });
  const second = await call({ text: "what's next" }, { key: 'k1' });
  assert.equal(second.status, 200);
  assert.equal(second.body.capture.duplicate, true);
  assert.equal(second.body.capture.id, first.body.capture.id);
  assert.equal(second.body.spoken, first.body.spoken);
  assert.equal(rows().length, 1);
});

test('a repeated thought with the same key creates nothing', async () => {
  const { rows, call, calls } = setup();
  const first = await call({ text: 'water the plants' }, { key: 'k1' });
  const second = await call({ text: 'water the plants' }, { key: 'k1' });
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.capture.duplicate, true);
  assert.equal(second.body.capture.id, first.body.capture.id);
  assert.equal(calls.interpret.length, 1, 'not interpreted a second time');
  assert.equal(rows().length, 1);
});

test('a key reused with other words never drops them', async () => {
  const { rows, call } = setup();
  await call({ text: 'water the plants' }, { key: 'k1' });
  const command = await call({ text: "what's next" }, { key: 'k1' });
  assert.equal(command.status, 200);
  assert.equal(command.body.capture.duplicate, false);
  assert.equal(command.body.results[0].type, 'answer', 'a question is answered, not reported as saved');
  const other = setup();
  await other.call({ text: "what's next" }, { key: 'k2' });
  const thought = await other.call({ text: 'water the plants' }, { key: 'k2' });
  assert.equal(thought.status, 201);
  assert.equal(thought.body.capture.duplicate, false);
  assert.match(thought.body.spoken, /^Saved/);
  assert.deepEqual(other.calls.interpret, [['c2', 5000]], 'the thought is interpreted');
  assert.deepEqual(other.rows().map((r) => [r.text, r.kind, r.idempotency_key]), [["what's next", 'command', 'k2'], ['water the plants', 'capture', null]]);
  assert.deepEqual(rows().map((r) => [r.text, r.kind]), [['water the plants', 'capture'], ["what's next", 'command']]);
});

test('a key reused with the same words is a repeat', async () => {
  const { rows, call, calls } = setup();
  await call({ text: "what's next" }, { key: 'k1' });
  const again = await call({ text: "what's next" }, { key: 'k1' });
  assert.equal(again.body.capture.duplicate, true);
  assert.equal(again.body.results[0].type, 'answer');
  await call({ text: 'water the plants' }, { key: 'k2' });
  const repeat = await call({ text: 'water the plants' }, { key: 'k2' });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.capture.duplicate, true);
  assert.equal(calls.interpret.length, 1);
  assert.equal(rows().length, 2);
});

test('when the plan cannot be read the sentence is still stored and the reply says so', async () => {
  const { db, rows, call } = setup();
  db.exec('DROP TABLE schedule_blocks');
  const { status, body } = await call({ text: "what's my plan today" });
  assert.equal(status, 500);
  assert.equal(body.ok, false);
  assert.equal(body.error, 'Could not read the plan');
  assert.equal(body.code, 'internal');
  assert.equal(body.spoken, "I couldn't read your plan just now.");
  assert.deepEqual(body.results, []);
  for (const key of ENVELOPE) assert.ok(key in body, key);
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].kind, 'command');
});

test('an empty sentence is refused before anything is stored', async () => {
  const { rows, call } = setup();
  for (const body of [{}, { text: '   ' }, undefined, { text: 5 }]) {
    await assert.rejects(call(body), (e) => e.status === 400 && e.fields.text === 'required');
  }
  await assert.rejects(call({ text: 'hi', wait_ms: 9000 }), (e) => e.status === 400 && e.fields.wait_ms === 'invalid');
  assert.equal(rows().length, 0);
});

test('a device that is null and a conversation id are accepted', async () => {
  const { call } = setup();
  for (const extra of [{ device: null }, { device: 'kitchen' }, { device: 42 }, { conversation_id: 'abc' }, { conversation_id: null, device: { id: 1 } }]) {
    const { status } = await call({ text: `note ${JSON.stringify(extra)}`, ...extra });
    assert.equal(status, 201, JSON.stringify(extra));
  }
});

test("a token's id is recorded; a signed-in person's is not", async () => {
  const { rows, call } = setup();
  await call({ text: 'from home assistant' }, { principal: { kind: 'token', id: 'tok1', scopes: ['say'] } });
  await call({ text: "what's next" }, { principal: { kind: 'token', id: 'tok1', scopes: ['say'] } });
  await call({ text: 'from the app' });
  await call({ text: 'on an open server' }, { principal: { kind: 'open' } });
  await call({ text: 'with no principal at all' }, { principal: undefined });
  assert.deepEqual(rows().map((r) => r.token_id), ['tok1', 'tok1', null, null, null]);
});

test('a time said earlier on the device is kept', async () => {
  const { rows, call } = setup();
  await call({ text: 'said offline', captured_at: T0 - 60_000 });
  assert.equal(rows()[0].created_at, T0 - 60_000);
});

// ---------- the day starts (P4 Task 14) ----------

test('a day start is stored as a command before the day is started', async () => {
  const { calls, rows, call } = setup();
  const { status, body } = await call({ text: "I'm awake" });
  assert.equal(status, 200);
  // The start is an act of whoever said it, linked to the sentence (P6 Task 5).
  assert.deepEqual(calls.startDay, [{ now: T0, options: { source: 'voice', actor: 'user', captureId: 'c1' }, stored: [['command', 'processed']] }]);
  assert.equal(body.spoken, 'Good morning. Your day started at 1 PM. Nothing else is planned for today.');
  assert.deepEqual(body.results.map((r) => [r.type, r.action]), [['day', 'started'], ['answer', 'found']]);
  assert.deepEqual(body.schedule_changes, { plan_id: null, moved_minutes: 0, issues: [] });
  for (const key of ENVELOPE) assert.ok(key in body, key);
  assert.deepEqual(calls.interpret, []);
  assert.equal(rows().length, 1);
});

test('good morning is an act linked to its sentence', async () => {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  let n = 0;
  const planDeps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: () => `id${++n}`, emit: () => {} };
  const deps = { makeId: planDeps.makeId, now: () => T0, interpret: async () => {}, startDay: (now, options) => startMyDay(db, now, planDeps, options) };
  const { body } = await say(db, { text: 'good morning' }, undefined, { kind: 'token', id: 'tok1', scopes: ['say'] }, deps);
  const lines = db.prepare('SELECT actor, verb, capture_id, undoable FROM journal').all();
  assert.deepEqual(lines, [{ actor: 'integration:tok1', verb: 'day.start', capture_id: body.capture.id, undoable: 1 }]);
  // Said again: the day is not started twice, and no second line is left.
  await say(db, { text: 'good morning' }, 'another-key', { kind: 'token', id: 'tok1', scopes: ['say'] }, { ...deps, now: () => T0 + 5 * 60_000 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, 1);
});

test('when the day cannot be started the sentence is still stored and the reply says so', async () => {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  const deps = { makeId: () => 'c1', now: () => T0, interpret: async () => {}, startDay: () => { throw new Error('disk full'); } };
  const { status, body } = await say(db, { text: 'good morning' }, undefined, { kind: 'session' }, deps);
  assert.equal(status, 500);
  assert.deepEqual([body.ok, body.error, body.code, body.spoken, body.results], [false, 'Could not start the day', 'internal', "I couldn't start your day just now.", []]);
  for (const key of ENVELOPE) assert.ok(key in body, key);
  assert.deepEqual(db.prepare('SELECT text, kind FROM captures').all(), [{ text: 'good morning', kind: 'command' }]);
});

test('a repeat with the same key is answered and writes nothing', async () => {
  const { rows, call } = setup();
  await call({ text: 'good morning' }, { key: 'k1' });
  const again = await call({ text: 'good morning' }, { key: 'k1' });
  assert.equal(again.status, 200);
  assert.equal(again.body.capture.duplicate, true);
  assert.equal(again.body.spoken, 'Your day started at 1 PM. Nothing else is planned for today.');
  assert.deepEqual(again.body.results[0].action, 'already_started');
  assert.equal(rows().length, 1);
});

// ---------- the questions of P5 ----------

test('a question is stored as a command and answered from today', async () => {
  const { db, calls, rows } = setup();
  const planDeps = { getSettings: () => ({ horizonDays: 7 }), makeId: () => 'x' };
  const deps = {
    makeId: () => 'q1', now: () => T0, interpret: async () => { throw new Error('a question is never interpreted'); },
    today: (now) => readToday(db, now, planDeps),
  };
  const { status, body } = await say(db, { text: 'what should I do now?' }, undefined, null, deps);
  assert.equal(status, 200);
  assert.deepEqual([body.results[0].topic, body.results[0].data.next_action], ['next_action', readToday(db, T0, planDeps).next_action]);
  assert.equal(body.spoken, 'These are working hours until 5 PM, and no work is planned. This is an estimate: the plan could not be brought up to date.');
  assert.deepEqual(rows().map((r) => [r.kind, r.status]), [['command', 'processed']]);
  assert.deepEqual(calls.interpret, []);
});

test('a repeated question is answered from the current state', async () => {
  const { db, rows } = setup();
  let until = Date.UTC(2030, 0, 8, 16);
  const deps = {
    makeId: () => 'q1', now: () => T0, interpret: async () => {},
    today: () => ({ status: 'confirmed', unknowns: [], current: null, next_transition: null, freedom: {}, next_action: { kind: 'free', until, reason: [], alternatives: [] } }),
  };
  const first = await say(db, { text: 'what now' }, 'k1', null, deps);
  until = Date.UTC(2030, 0, 8, 17);
  const again = await say(db, { text: 'what now' }, 'k1', null, deps);
  assert.deepEqual([first.body.spoken, again.body.spoken], ['Nothing needs you until 4 PM.', 'Nothing needs you until 5 PM.']);
  assert.equal(again.body.capture.duplicate, true);
  assert.equal(rows().length, 1);
});

test('a failure to read is said, and the sentence is kept', async () => {
  const { db, rows } = setup();
  const deps = { makeId: () => 'q1', now: () => T0, interpret: async () => {}, check: () => { throw new Error('disk'); } };
  const { status, body } = await say(db, { text: 'give me another hour' }, undefined, null, deps);
  assert.equal(status, 500);
  assert.deepEqual([body.ok, body.code, body.error, body.spoken], [false, 'internal', 'Could not answer the question', "I couldn't work that out just now."]);
  assert.deepEqual(rows().map((r) => [r.kind, r.text]), [['command', 'give me another hour']]);
});
