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
import { startMyDay, replan } from '../../src/scheduler.js';
import { resetMyDay } from '../../src/reset.js';
import { takeTime, TIME_OFF_TITLE } from '../../src/time-off.js';
import { undo } from '../../src/undo.js';
import { act, dataChanges } from '../../src/journal.js';
import { readPlan, planStatus } from '../../src/plan-store.js';
import { applyHours } from '../../src/day-profiles.js';
import { SAID_UNDO_MS } from '../../src/intents.js';
import { startSession, changeSession, extendSession } from '../../src/focus-sessions.js';
import { ids } from '../support/plan-corpus.js';
import { readContext, subjectOf, remember } from '../../src/said-context.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { addMemory, findMemories } from '../../src/memory-store.js';
import { changeTaskBy } from '../../src/tasks-store.js';
import { changeProject } from '../../src/projects-store.js';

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

// ---------- the commands of P6: done once, by whoever said them ----------

const MIN = 60_000;
const MONDAY_15 = Date.UTC(2030, 0, 7, 15);

/**
 * Monday 15:00 on the real services, behind: planned at 09:00, the task planned next dropped since,
 * so a reset has something to change. `clock.now` is the time of every call.
 */
function voiced() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  const write = ids('w');
  const week = (start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: !['sat', 'sun'].includes(d), start, end }]));
  applyHours(db, 'work', week('09:00', '18:00'), { now: 0, makeId: write });
  applyHours(db, 'personal', week('19:00', '22:00'), { now: 0, makeId: write });
  const insert = db.prepare(`INSERT INTO tasks (id, title, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, created_at)
    VALUES (?, ?, ?, 30, ?, ?, 1)`);
  insert.run('report', 'Report', 240, Date.UTC(2030, 0, 9, 12), 'hard');
  insert.run('expenses', 'Expenses', 120, null, 'soft');
  insert.run('slides', 'Slides', 180, null, 'soft');
  const makeId = ids('id');
  const planDeps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId, emit: () => {} };
  replan(db, 'task.changed', Date.UTC(2030, 0, 7, 9), planDeps);
  replan(db, 'tick', MONDAY_15, planDeps);
  const next = db.prepare('SELECT task_id FROM schedule_blocks WHERE start_ts >= ? ORDER BY start_ts LIMIT 1').get(MONDAY_15);
  db.prepare('DELETE FROM tasks WHERE id = ?').run(next.task_id);
  replan(db, 'task.changed', MONDAY_15, planDeps);
  const clock = { now: MONDAY_15 };
  const deps = {
    makeId, now: () => clock.now, interpret: async () => {},
    startDay: (now, options) => startMyDay(db, now, planDeps, options),
    reset: (now, who) => resetMyDay(db, now, planDeps, who),
    take: (now, query, who) => takeTime(db, now, planDeps, query, who),
    undo: (id, now, who) => undo(db, id, now, { ...planDeps, ...who }),
    focus: (now, verb, options, who) => (verb === 'start' ? startSession(db, now, planDeps, { ...options, ...who })
      : verb === 'extend' ? extendSession(db, now, planDeps, { ...options, ...who }) : changeSession(db, now, planDeps, verb, who)),
    changeTask: (now, task, body, who, edit) => changeTaskBy(db, now, planDeps, task, body, who, edit),
    projectState: (now, id, body, who) => changeProject(db, now, planDeps, id, body, who),
    memoryAdd: (now, body, who) => addMemory(db, now, body, who, { makeId }),
    memories: (now, query, filters) => findMemories(db, query, filters),
  };
  const call = (text, key, principal = { kind: 'session' }, source = 'voice') => say(db, { text, source }, key, principal, deps);
  const lines = (verb) => db.prepare('SELECT * FROM journal WHERE verb = ? ORDER BY ts, rowid').all(verb);
  /** A task typed in the app: an act with no sentence. */
  const typed = (title) => {
    act(db, { actor: 'user', verb: 'task.create', entity: { type: 'task', id: title }, summary: `Created ‘${title}’` },
      () => db.prepare('INSERT INTO tasks (id, title, created_at) VALUES (?, ?, ?)').run(title, title, clock.now), { makeId, now: () => clock.now });
    replan(db, 'task.changed', clock.now, planDeps);
  };
  const blocks = () => db.prepare('SELECT id, task_id, start_ts, end_ts FROM schedule_blocks ORDER BY id').all();
  return { db, clock, deps, call, lines, typed, blocks, planDeps };
}

test('"reset my day" is one act of the speaker, linked to the sentence, and "undo that" gives the plan back', async () => {
  const v = voiced();
  const before = v.blocks();
  const reset = await v.call('reset my day', undefined, { kind: 'token', id: 'tok1', scopes: ['say'] });
  assert.equal(reset.status, 200);
  assert.match(reset.body.spoken, /^I planned the rest of today again from 3 PM\. .*Say ‘undo that’ to go back\.$/);
  assert.deepEqual([reset.body.results[0].topic, reset.body.results[0].action], ['day_reset', 'updated']);
  assert.deepEqual(reset.body.schedule_changes, { plan_id: readPlan(v.db).planId, moved_minutes: planStatus(v.db).moved_minutes, issues: [] });
  assert.equal(planStatus(v.db).reason, 'day.reset');
  const [line] = v.lines('day.reset');
  assert.deepEqual([line.actor, line.capture_id], ['integration:tok1', reset.body.capture.id]);
  assert.notDeepEqual(v.blocks(), before);
  // Taken back at once, every block is where it was.
  const back = await v.call('undo that', undefined, { kind: 'token', id: 'tok1', scopes: ['say'] });
  assert.match(back.body.spoken, /^Took back: Planned the rest of today again from 3 PM\./);
  assert.deepEqual(v.blocks(), before);
  assert.equal(v.lines('journal.undo')[0].capture_id, back.body.capture.id);
});

test('a retried command acts once: one line, and for undo one thing taken back', async () => {
  const v = voiced();
  const first = await v.call('reset my day', 'k1');
  const again = await v.call('reset my day', 'k1');
  assert.equal(again.body.capture.duplicate, true);
  assert.equal(again.body.spoken, 'I did that a moment ago: planned the rest of today again from 3 PM. Nothing more was changed.');
  assert.deepEqual(again.body.results, [{ type: 'answer', action: 'none', topic: 'day_reset', items: [], data: { journal: { id: v.lines('day.reset')[0].id, summary: 'Planned the rest of today again from 3 PM' } } }]);
  assert.equal(v.lines('day.reset').length, 1);
  assert.equal(dataChanges(v.db), again.changesFrom, 'nothing more written');
  // Undo, retried: the reset is taken back once, and the act before it is never reached.
  v.typed('Typed');
  await v.call('clear my evening', 'k2');
  const undone = await v.call('undo that', 'k3');
  const plan = v.blocks();
  const retried = await v.call('undo that', 'k3');
  assert.match(undone.body.spoken, /^Took back: Time off/);
  // Not done once: said again it looks for the newest thing said that still stands, and there is none.
  assert.equal(retried.body.spoken, 'That was already taken back. Nothing was changed.');
  assert.equal(v.lines('journal.undo').length, 1);
  assert.deepEqual(v.blocks(), plan);
  assert.equal(v.db.prepare('SELECT COUNT(*) AS n FROM journal WHERE undone_at IS NOT NULL').get().n, 1);
  assert.ok(first.body.results[0].data.changed);
});

test('the same words just now act once; after two minutes they are a new sentence', async () => {
  const v = voiced();
  await v.call('clear my evening');
  v.clock.now += MIN;
  const again = await v.call('clear my evening');
  assert.equal(again.body.capture.duplicate, true);
  assert.match(again.body.spoken, /^I did that a moment ago: time off 6 PM–11:30 PM\. Nothing more was changed\.$/);
  v.clock.now += 2 * MIN;
  const later = await v.call('clear my evening');
  assert.equal(later.body.capture.duplicate, false);
  assert.equal(later.body.spoken, 'Tonight is already yours, until 11:30 PM. Nothing was changed.');
  assert.equal(v.db.prepare('SELECT COUNT(*) AS n FROM events WHERE title = ?').get(TIME_OFF_TITLE).n, 1);
  assert.equal(v.lines('time.off').length, 1);
});

test('"undo that" reaches only what was said, and nothing older than 15 minutes', async () => {
  const v = voiced();
  v.typed('Typed');
  const none = await v.call('undo that');
  assert.equal(none.body.spoken, 'Nothing you said in the last 15 minutes can be taken back. Nothing was changed.');
  assert.ok(v.db.prepare('SELECT 1 FROM tasks WHERE id = ?').get('Typed'), 'what was typed is not reached');
  await v.call('reset my day');
  v.clock.now += 3 * MIN;
  v.typed('Typed later');
  v.clock.now += SAID_UNDO_MS - 3 * MIN + 1;
  const late = await v.call('undo that');
  assert.equal(late.body.spoken, none.body.spoken);
  assert.deepEqual(v.db.prepare('SELECT COUNT(*) AS n FROM journal WHERE undone_at IS NOT NULL').get(), { n: 0 });
  assert.equal(v.lines('journal.undo').length, 0);
});

test('a refused undo by voice names what changed and changes nothing', async () => {
  const v = voiced();
  await v.call('clear my evening');
  const event = v.db.prepare('SELECT id FROM events WHERE title = ?').get(TIME_OFF_TITLE);
  v.db.prepare('UPDATE events SET end_ts = end_ts - ? WHERE id = ?').run(30 * MIN, event.id);
  const before = v.blocks();
  const refused = await v.call('undo that');
  assert.equal(refused.body.spoken, 'I could not take that back: ‘Time off’ was changed after it. Nothing was changed.');
  assert.equal(refused.body.results[0].action, 'none');
  assert.deepEqual(v.blocks(), before);
  assert.equal(v.lines('journal.undo').length, 0);
});

test('"clear my evening" with a hard date in it is refused by voice; force is never said', async () => {
  const v = voiced();
  // Two personal hours due at 10 PM: planned in the evening.
  v.db.prepare("UPDATE tasks SET deadline_ts = ?, category = 'personal', duration_minutes = 120 WHERE id = ?").run(Date.UTC(2030, 0, 7, 22), 'report');
  replan(v.db, 'task.changed', MONDAY_15, v.planDeps);
  const before = v.blocks();
  const { body } = await v.call("I'm taking tonight off");
  assert.match(body.spoken, /^I have not changed anything\. ‘Report’ would miss 10 PM by \d+ minutes\./);
  assert.deepEqual(v.blocks(), before);
  assert.equal(v.db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 0);
  assert.equal(v.lines('time.off').length, 0);
});

test('review L2: a memory that cannot be kept is noted without its words', async () => {
  const v = voiced();
  v.deps.memoryAdd = () => { throw new Error('disk'); };
  const { status } = await v.call('remember that the safe code is quokka-8812');
  assert.equal(status, 500);
  const lines = v.db.prepare('SELECT kind, verb, summary FROM journal').all();
  assert.deepEqual(lines, [{ kind: 'failure', verb: 'memory.add', summary: 'Could not remember something said' }]);
  assert.ok(!JSON.stringify(lines).includes('quokka'));
});

test('a command that cannot be carried out is said, noted with its verb, and nothing else is written', async () => {
  const v = voiced();
  const plan = v.blocks();
  v.deps.reset = () => { throw new Error('disk'); };
  const { status, body } = await v.call('reset my day');
  assert.equal(status, 500);
  assert.deepEqual([body.ok, body.code, body.error, body.spoken, body.results], [false, 'internal', 'Could not do that', "I couldn't do that just now. Nothing was changed.", []]);
  assert.deepEqual(v.db.prepare('SELECT kind, verb, capture_id FROM journal').all(), [{ kind: 'failure', verb: 'day.reset', capture_id: body.capture.id }]);
  assert.deepEqual(v.blocks(), plan);
  // A retry asks again: a failure is no act.
  v.deps.reset = (now, who) => resetMyDay(v.db, now, { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: ids('r'), emit: () => {} }, who);
  const retried = await v.call('reset my day');
  assert.equal(retried.body.capture.duplicate, true);
  assert.match(retried.body.spoken, /^I planned the rest of today again/);
});

test('a command that changes something, said more than two minutes before it arrived, is not carried out', async () => {
  const v = voiced();
  const plan = v.blocks();
  const late = await say(v.db, { text: 'reset my day', source: 'voice', captured_at: MONDAY_15 - 3 * MIN }, undefined, { kind: 'session' }, v.deps);
  assert.equal(late.status, 200);
  assert.equal(late.body.spoken, 'That was said too long ago for me to act on it now. Nothing was changed.');
  assert.deepEqual([late.body.results[0].topic, late.body.results[0].action], ['day_reset', 'none']);
  assert.deepEqual(v.blocks(), plan);
  assert.equal(v.lines('day.reset').length, 0);
  // A question said as long ago is still answered; a command said a minute ago is carried out.
  const asked = await say(v.db, { text: "what's next", source: 'voice', captured_at: MONDAY_15 - 3 * MIN }, undefined, { kind: 'session' }, v.deps);
  assert.doesNotMatch(asked.body.spoken, /too long ago/);
  const fresh1 = await say(v.db, { text: 'reset my day', source: 'voice', captured_at: MONDAY_15 - MIN }, undefined, { kind: 'session' }, v.deps);
  assert.equal(fresh1.body.results[0].action, 'updated');
});

test('the same command sent again is one sentence by the server clock, whatever the device clock says', async () => {
  const v = voiced();
  // A device whose clock is four minutes ahead.
  const device = () => v.clock.now + 4 * MIN;
  const sayIt = () => say(v.db, { text: 'clear my evening', source: 'voice', captured_at: device() }, undefined, { kind: 'session' }, v.deps);
  const first = await sayIt();
  v.clock.now += 30 * 1000;
  const again = await sayIt();
  assert.equal(again.body.capture.id, first.body.capture.id, 'thirty seconds later: the same sentence');
  assert.match(again.body.spoken, /^I did that a moment ago/);
  v.clock.now += 3 * MIN;
  const later = await sayIt();
  assert.equal(later.body.capture.duplicate, false, 'three minutes later by the server: a new sentence');
  assert.equal(later.body.spoken, 'Tonight is already yours, until 11:30 PM. Nothing was changed.');
});

// ---------- a focus session by voice (6b Task 23) ----------

const openSession = (v) => v.db.prepare('SELECT * FROM focus_sessions WHERE open = 1').get() ?? null;
const kinds = (v) => v.db.prepare('SELECT kind, status FROM captures ORDER BY rowid').all().map((c) => c.kind);

test('"I\'m done" with nothing running is kept as a thought; "stop focus" says nothing is running and writes nothing', async () => {
  const v = voiced();
  const done = await v.call("I'm done");
  assert.equal(done.status, 201);
  const stop = await v.call('stop focus');
  assert.equal(stop.body.spoken, 'Nothing is running, so I changed nothing.');
  assert.equal(stop.body.results[0].action, 'none');
  assert.deepEqual(kinds(v), ['capture', 'command']);
  assert.equal(v.db.prepare("SELECT COUNT(*) AS n FROM journal WHERE verb LIKE 'focus.%' AND kind = 'action'").get().n, 0);
});

test('"start working on report" starts it, once, as the speaker; "undo that" removes the session', async () => {
  const v = voiced();
  const out = await v.call('start working on report', 'k1', { kind: 'token', id: 'tok1', scopes: ['say'] });
  assert.match(out.body.spoken, /^Started ‘Report’ until /);
  assert.equal(out.body.results[0].action, 'created');
  assert.equal(openSession(v).task_id, 'report');
  const [line] = v.lines('focus.start');
  assert.deepEqual([line.actor, Boolean(line.capture_id)], ['integration:tok1', true]);
  // Sent again with the same key: answered again, one session, one line.
  await v.call('start working on report', 'k1', { kind: 'token', id: 'tok1', scopes: ['say'] });
  assert.equal(v.lines('focus.start').length, 1);
  v.clock.now += MIN;
  const back = await v.call('undo that', undefined, { kind: 'token', id: 'tok1', scopes: ['say'] });
  assert.match(back.body.spoken, /^Took back: Started ‘Report’/);
  assert.equal(openSession(v), null);
});

test('a name that is not one open task is kept as a thought', async () => {
  const v = voiced();
  assert.equal((await v.call('start working on the garden')).status, 201);
  assert.deepEqual(kinds(v), ['capture']);
  assert.equal(openSession(v), null);
});

test('"pause focus", "I\'m back", "something came up", "I\'m done": each one step; "undo that" after a pause says it stays', async () => {
  const v = voiced();
  await v.call('start working on slides');
  const task = openSession(v).task_id;
  v.clock.now += 10 * MIN;
  assert.match((await v.call('pause focus')).body.spoken, /^Paused ‘/);
  v.clock.now += MIN;
  const kept = await v.call('undo that');
  assert.equal(kept.body.spoken, 'That is a record of time worked, so it stays. Nothing was changed.');
  assert.equal(openSession(v).state, 'paused');
  v.clock.now += MIN;
  assert.match((await v.call("I'm back")).body.spoken, /^Back to ‘.*’ until /);
  v.clock.now += MIN;
  assert.match((await v.call('something came up')).body.spoken, /is interrupted at .*and its time is free again\.$/);
  v.clock.now += MIN;
  await v.call("I'm back");
  v.clock.now += 5 * MIN;
  const done = await v.call("I'm done");
  assert.match(done.body.spoken, /^Marked ‘.*’ done after \d+ minutes\. Say ‘undo that’ if it isn't finished\.$/);
  assert.equal(v.db.prepare('SELECT status FROM tasks WHERE id = ?').get(task).status, 'done');
  v.clock.now += MIN;
  await v.call('undo that');
  assert.equal(v.db.prepare('SELECT status FROM tasks WHERE id = ?').get(task).status, 'todo');
});

test('"give me another hour" is an extension only while a session runs; a refusal says what is in the way and changes nothing', async () => {
  const v = voiced();
  const without = await v.call('give me another hour');
  assert.notEqual(without.body.results[0]?.topic, 'focus_extend');
  await v.call('start working on report');
  const s = openSession(v);
  // Something fixed at the session's until: the hour does not fit, and nothing is forced by voice.
  v.db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES ('m', 'Meeting', ?, ?, 1)").run(s.until, s.until + 60 * MIN);
  const refused = await v.call('give me another hour');
  assert.equal(refused.body.results[0].topic, 'focus_extend');
  assert.match(refused.body.spoken, /^I have not changed anything\. ‘Meeting’ is at /);
  assert.equal(openSession(v).until, s.until);
  v.db.prepare("DELETE FROM events WHERE id = 'm'").run();
  v.clock.now += MIN;
  const granted = await v.call('give me another 30 minutes');
  assert.match(granted.body.spoken, /^Done\. You have until /);
  assert.equal(openSession(v).until, s.until + 30 * MIN);
});

test('a session command said three minutes before it arrived is not carried out', async () => {
  const v = voiced();
  const late = await say(v.db, { text: 'start focus', source: 'voice', captured_at: MONDAY_15 - 3 * MIN }, undefined, { kind: 'session' }, v.deps);
  assert.equal(late.body.spoken, 'That was said too long ago for me to act on it now. Nothing was changed.');
  assert.equal(openSession(v), null);
});

test('a command sent again after its session ended is answered from its line, or changes nothing', async () => {
  const v = voiced();
  await v.call('start working on report');
  v.clock.now += 5 * MIN;
  const done = await v.call("I'm done", 'k-done');
  assert.match(done.body.spoken, /^Marked ‘Report’ done/);
  const again = await v.call("I'm done", 'k-done');
  assert.match(again.body.spoken, /^I did that a moment ago: marked ‘Report’ done after 5 min\. Nothing more was changed\.$/);
  // "I'm back" while running changes nothing; sent again once nothing is open, still nothing.
  await v.call('start working on slides');
  const back = await v.call("I'm back", 'k-back');
  assert.equal(back.body.results[0].action, 'none');
  await v.call('stop focus');
  const backAgain = await v.call("I'm back", 'k-back');
  assert.equal(backAgain.body.spoken, 'Nothing was changed.');
});

// ---------- found in review (6b, F-7) ----------

test('while a session runs only "give me another …" and "can I have another …" extend; time off and room for are questions, which write nothing', async () => {
  const v = voiced();
  await v.call('start working on report');
  const until = openSession(v).until;
  for (const text of ['can I take another hour off', 'is there room for another hour', 'could I take another hour off']) {
    v.clock.now += MIN;
    const out = await v.call(text);
    assert.notEqual(out.body.results[0]?.topic, 'focus_extend', text);
    assert.equal(openSession(v).until, until, text);
  }
  for (const text of ['could I have another 15 minutes', 'give me another 15 minutes']) {
    v.clock.now += MIN;
    const out = await v.call(text);
    assert.equal(out.body.results[0].topic, 'focus_extend', text);
  }
});

test('pause, resume and pause again within two minutes: the third is carried out, not taken for a repeat', async () => {
  const v = voiced();
  await v.call('start working on report');
  v.clock.now += 10 * MIN;
  await v.call('pause focus');
  v.clock.now += 20 * 1000;
  await v.call('resume focus');
  v.clock.now += 20 * 1000;
  const again = await v.call('pause focus');
  assert.match(again.body.spoken, /^Paused ‘/);
  assert.equal(openSession(v).state, 'paused');
  assert.equal(v.lines('focus.pause').length, 2);
});

test('"I\'m done" kept as a thought with nothing running, said again with a session open, is carried out', async () => {
  const v = voiced();
  assert.equal((await v.call("I'm done")).status, 201);
  v.clock.now += 10 * 1000;
  await v.call('start working on report');
  v.clock.now += 20 * 1000;
  const done = await v.call("I'm done");
  assert.match(done.body.spoken, /^Marked ‘Report’ done/);
  assert.equal(v.db.prepare("SELECT status FROM tasks WHERE id = 'report'").get().status, 'done');
});

test('another twenty minutes is rounded up and granted; another five or six hours is answered plainly with the lengths that can be asked', async () => {
  const v = voiced();
  await v.call('start working on report');
  for (const text of ['give me another 20 minutes', 'give me another 5 hours']) {
    v.clock.now += MIN;
    const out = await v.call(text);
    assert.equal(out.status, 200, text);
    assert.equal(out.body.results[0].topic, 'focus_extend', text);
  }
  const long = await v.call('give me another 6 hours');
  assert.equal(long.body.spoken, 'I can add 15 minutes to 4 hours, in quarter hours. Nothing was changed.');
});

test('starting while another session runs says what it stopped', async () => {
  const v = voiced();
  await v.call('start working on report');
  v.clock.now += 25 * MIN;
  const out = await v.call('start working on slides');
  assert.match(out.body.spoken, /^Stopped ‘Report’ after 25 minutes\. Started ‘Slides’ until /);
});

// ---------- the context: what "that" is (Phase 9 Task 3) ----------

test('after a start "that" is the task started; after a list of the day, a thought or an unknown sentence, none', async () => {
  const v = voiced();
  await v.call('start working on report');
  assert.deepEqual(subjectOf(v.db, v.clock.now), { type: 'task', id: 'report', title: 'Report' });
  assert.equal(readContext(v.db).capture_id, v.db.prepare("SELECT id FROM captures WHERE kind = 'command'").get().id);
  await v.call("what's my plan today");
  assert.equal(subjectOf(v.db, v.clock.now), null, 'a list names no one thing');
  await v.call('start working on report');
  await v.call('call the plumber about the sink');
  assert.equal(subjectOf(v.db, v.clock.now), null, 'a thought not sorted yet');
  assert.equal(readContext(v.db).subject, null);
});

test('a question asked moves no revision and leaves no line', async () => {
  const v = voiced();
  await v.call('start working on report');
  const lines = v.db.prepare('SELECT COUNT(*) AS n FROM journal').get().n;
  const asked = await v.call("what's next");
  assert.equal(asked.status, 200);
  assert.equal(dataChanges(v.db), asked.changesFrom, 'only the sentence was stored');
  assert.equal(v.db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, lines);
  assert.ok(readContext(v.db).at === v.clock.now);
});

test('the context survives a restart (a second connection reads it)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'flow-said-'));
  const file = path.join(dir, 'flow.db');
  const db = new Database(file);
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t1', 'Report', 1)").run();
  remember(db, T0, { captureId: 'c1', subject: { type: 'task', id: 't1' } });
  db.close();
  const again = new Database(file);
  assert.deepEqual(subjectOf(again, T0 + 60000), { type: 'task', id: 't1', title: 'Report' });
  again.close();
  rmSync(dir, { recursive: true, force: true });
});

// ---------- a name that fits two or three: asked about once (Phase 9 Task 4) ----------

/** Two (or more) open tasks called "Book flights", made in order. */
function twins(v, n = 2) {
  for (let i = 1; i <= n; i++) v.db.prepare("INSERT INTO tasks (id, title, duration_minutes, created_at) VALUES (?, 'Book flights', 60, ?)").run(`wr${i}`, 10 + i);
}
const counts = (v) => ['tasks', 'projects', 'events', 'memories', 'checkpoints', 'schedule_blocks', 'journal', 'focus_sessions']
  .map((t) => v.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(CAST(rowid AS TEXT))), 0) AS s FROM ${t}`).get());

test('two tasks a name fits whole: a question with both, oldest first; nothing written; the sentence is stored as a command', async () => {
  const v = voiced();
  twins(v);
  const before = counts(v);
  const asked = await v.call('start working on the book flights');
  assert.equal(asked.status, 200);
  // Review M3: one title twice is told apart, in what is said and in what a page shows.
  assert.equal(asked.body.spoken, 'Which one: ‘Book flights’ (made first) or ‘Book flights’ (made second)? Say ‘the first one’ or ‘the second one’.');
  assert.deepEqual(asked.body.follow_up, {
    question: 'Which one?', expects: 'choice', until: v.clock.now + 2 * MIN,
    options: [{ n: 1, type: 'task', id: 'wr1', title: 'Book flights', detail: 'made first' }, { n: 2, type: 'task', id: 'wr2', title: 'Book flights', detail: 'made second' }],
  });
  assert.deepEqual(asked.body.results, [{ type: 'answer', action: 'none', topic: 'focus_start', items: [], data: { asked: true } }]);
  assert.deepEqual(counts(v), before);
  assert.equal(dataChanges(v.db), asked.changesFrom, 'the revision does not move');
  assert.deepEqual(kinds(v), ['command']);
  assert.equal(openSession(v), null);
  v.db.prepare("UPDATE tasks SET deadline_ts = ? WHERE id = 'wr2'").run(Date.UTC(2030, 0, 10, 12));
  const dated = await v.call('start working on the book flights', undefined, undefined, 'app');
  assert.deepEqual(dated.body.follow_up.options.map((o) => o.detail), ['with no date', 'due Thursday 10 January']);
  assert.match(dated.body.spoken, /^Which one: ‘Book flights’ \(with no date\) or ‘Book flights’ \(due Thursday 10 January\)\?/);
});

test('the answer "the second one" starts the second, as one act linked to the answering sentence; the same answer twice acts once', async () => {
  const v = voiced();
  twins(v);
  await v.call('start working on the book flights', undefined, { kind: 'token', id: 'tok1', scopes: ['say'] });
  v.clock.now += 30 * 1000;
  const answer = await v.call('the second one', undefined, { kind: 'token', id: 'tok2', scopes: ['say'] });
  assert.match(answer.body.spoken, /^Started ‘Book flights’ until /);
  assert.equal(answer.body.follow_up, null);
  assert.equal(openSession(v).task_id, 'wr2');
  const [line] = v.lines('focus.start');
  assert.deepEqual([line.capture_id, line.actor], [answer.body.capture.id, 'integration:tok2']);
  // The same answer again (another sentence, or the same words): it is not done twice.
  const again = await v.call('number two');
  assert.match(again.body.spoken, /^I did that a moment ago: started ‘Book flights’/);
  const same = await v.call('the second one');
  assert.match(same.body.spoken, /^I did that a moment ago/);
  assert.equal(v.lines('focus.start').length, 1);
  assert.deepEqual(subjectOf(v.db, v.clock.now), { type: 'task', id: 'wr2', title: 'Book flights' });
});

test('"never mind": nothing changed; an unrelated sentence clears the question and is itself a thought', async () => {
  const v = voiced();
  twins(v);
  await v.call('start working on the book flights');
  const cancelled = await v.call('never mind');
  assert.equal(cancelled.body.spoken, 'OK. Nothing was changed.');
  assert.equal(openSession(v), null);
  await v.call('start working on the book flights');
  const other = await v.call('buy milk on the way home');
  assert.equal(other.status, 201, 'a thought');
  const late = await v.call('the second one');
  assert.equal(late.status, 201, 'no question lives: an ordinal is a thought, as before');
  assert.equal(openSession(v), null);
});

test('an ordinal after 2 minutes is what it was before; an option marked done meanwhile is refused', async () => {
  const v = voiced();
  twins(v);
  await v.call('start working on the book flights');
  v.clock.now += 2 * MIN + 1;
  assert.equal((await v.call('the first one')).status, 201);
  await v.call('start working on the book flights');
  v.db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'wr1'").run();
  const gone = await v.call('the first one');
  assert.equal(gone.body.spoken, 'That one is no longer open. Nothing was changed.');
  assert.equal(openSession(v), null);
  assert.equal(v.lines('focus.start').length, 0);
});

test('four that fit: "say its whole title", no question', async () => {
  const v = voiced();
  twins(v, 4);
  const many = await v.call('start working on the book flights');
  assert.equal(many.body.spoken, '4 tasks are called that. Say its whole title.');
  assert.equal(many.body.follow_up, null);
  assert.equal((await v.call('the first one')).status, 201, 'nothing was asked');
});

test('a second question answered with the same words within two minutes is answered, not taken for the first answer', async () => {
  const v = voiced();
  twins(v);
  for (const [id, at] of [['k1', 1], ['k2', 2]]) v.db.prepare("INSERT INTO projects (id, name, color, created_at, status) VALUES (?, 'Kitchen', '#123456', ?, 'active')").run(id, at);
  await v.call('start working on book flights');
  const first = await v.call('the first one');
  assert.match(first.body.spoken, /^Started ‘Book flights’/);
  v.clock.now += 10 * 1000;
  const asked = await v.call('pause project kitchen');
  assert.deepEqual(asked.body.follow_up.options.map((o) => o.id), ['k1', 'k2']);
  const answer = await v.call('the first one');
  assert.doesNotMatch(answer.body.spoken, /a moment ago/);
  assert.equal(v.lines('project.state').length, 1);
  assert.equal(v.db.prepare("SELECT status FROM projects WHERE id = 'k1'").get().status, 'paused');
  assert.equal(v.lines('project.state')[0].capture_id, answer.body.capture.id);
  // The same answer to this question again: once.
  const again = await v.call('the first one');
  assert.match(again.body.spoken, /^I did that a moment ago/);
  assert.equal(v.lines('project.state').length, 1);
  assert.equal(v.lines('focus.start').length, 1);
});

// ---------- "that", and three changes by voice (Phase 9 Task 5) ----------

const taskRow = (v, id) => v.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
/** Every column but those named is as it was (AS6). */
const onlyChanged = (before, after, allowed) => {
  const moved = Object.keys(before).filter((k) => before[k] !== after[k]).sort();
  assert.deepEqual(moved.filter((k) => !allowed.includes(k)), [], `changed: ${moved.join(', ')}`);
};

test('after a start and a stop, "move that to tomorrow" sets only the start day of that task, as one act; "I changed my mind" takes it back', async () => {
  const v = voiced();
  v.db.prepare("UPDATE tasks SET waiting_on = 'Sam', waiting_since = 1, follow_up_ts = ?, priority = 'high' WHERE id = 'slides'").run(MONDAY_15 + 24 * 60 * MIN);
  await v.call('start working on slides');
  v.clock.now += 10 * MIN;
  await v.call('stop focus');
  const before = taskRow(v, 'slides');
  const moved = await v.call('move that to tomorrow');
  assert.equal(moved.status, 200);
  assert.equal(moved.body.spoken.split('. ')[0], '‘Slides’ will not be planned before tomorrow');
  assert.match(moved.body.spoken, /Say ‘undo that’ to go back\.$/);
  const after = taskRow(v, 'slides');
  assert.equal(after.earliest_start_ts, new Date(MONDAY_15).setUTCHours(24, 0, 0, 0));
  onlyChanged(before, after, ['earliest_start_ts', 'updated_at', 'version']);
  const [line] = v.lines('task.defer');
  assert.deepEqual([line.summary, line.capture_id, line.entity_id], ['‘Slides’ not before Tuesday 8 January', moved.body.capture.id, 'slides']);
  const back = await v.call('I changed my mind');
  assert.match(back.body.spoken, /^Took back: ‘Slides’ not before Tuesday 8 January\./);
  assert.deepEqual(taskRow(v, 'slides'), { ...before, version: taskRow(v, 'slides').version, updated_at: taskRow(v, 'slides').updated_at });
});

test('review H2: "not today" after a nudge said about another task defers the nudge\'s task, not the one named before it', async () => {
  const v = voiced();
  await v.call('start working on expenses');
  await v.call('stop focus');
  const before = taskRow(v, 'expenses');
  v.clock.now += MIN;
  v.db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, level, due_at, expires_at, title, body, detail, reason, status, quiet, sent_at, created_at, updated_at)
    VALUES ('n1', 'up_next:n1', 'up_next', 'task', 'slides', 1, ?, ?, 'T', 'B', 'D', '[]', 'sent', 0, ?, ?, ?)`).run(v.clock.now, v.clock.now + 60 * MIN, v.clock.now, v.clock.now, v.clock.now);
  v.clock.now += MIN;
  const moved = await v.call('not today');
  assert.match(moved.body.spoken, /^‘Slides’ will not be planned before tomorrow/);
  assert.deepEqual(taskRow(v, 'expenses'), before);
  assert.notEqual(taskRow(v, 'slides').earliest_start_ts, null);
});

test('to a day after its date: refused, nothing written (AS7); "not today" is tomorrow; "do that today" clears the start', async () => {
  const v = voiced();
  await v.call('start working on report');
  await v.call('stop focus');
  const before = taskRow(v, 'report');
  const refused = await v.call('move that to friday');
  assert.equal(refused.body.spoken, '‘Report’ is due Wednesday. I have not moved it past that.');
  assert.deepEqual(taskRow(v, 'report'), before);
  assert.equal(v.lines('task.defer').length, 0);
  // The day of its date itself is allowed.
  assert.match((await v.call('push that to wednesday')).body.spoken, /^‘Report’ will not be planned before Wednesday\./);
  assert.match((await v.call('not today')).body.spoken, /^‘Report’ will not be planned before tomorrow\./);
  const cleared = await v.call('do that today');
  assert.match(cleared.body.spoken, /^‘Report’ may start any day\./);
  assert.equal(taskRow(v, 'report').earliest_start_ts, null);
  assert.equal(v.lines('task.defer').at(-1).summary, '‘Report’ may start any day');
});

test('review L10: a start already so is said in plain words, the day named', async () => {
  const v = voiced();
  await v.call('move report to tomorrow');
  assert.equal((await v.call('push report to tomorrow')).body.spoken, '‘Report’ already starts no earlier than tomorrow. Nothing was changed.');
  await v.call('do report today');
  assert.equal((await v.call('move report to today')).body.spoken, '‘Report’ can already start any day. Nothing was changed.');
});

test('review M8: a task whose date has passed may be put off; Flow says when it was due, by its date', async () => {
  const v = voiced();
  const due = Date.UTC(2030, 0, 4, 12);
  v.db.prepare('UPDATE tasks SET deadline_ts = ? WHERE id = ?').run(due, 'report');
  const before = taskRow(v, 'report');
  const moved = await v.call('move report to friday');
  assert.equal(moved.status, 200);
  assert.match(moved.body.spoken, /^‘Report’ will not be planned before Friday\. It was due Friday 4 January\./);
  assert.equal(taskRow(v, 'report').earliest_start_ts, new Date(MONDAY_15).setUTCHours(24 * 4, 0, 0, 0));
  onlyChanged(before, taskRow(v, 'report'), ['earliest_start_ts', 'updated_at', 'version']);
  assert.equal(v.lines('task.defer').length, 1);
  // Its date earlier today, passed: put off too.
  v.db.prepare('UPDATE tasks SET deadline_ts = ? WHERE id = ?').run(MONDAY_15 - 60 * MIN, 'report');
  assert.match((await v.call('move report to next week')).body.spoken, /^‘Report’ will not be planned before Monday 14 January\. It was due today\./);
  // A date still to come is not passed: refused as before.
  v.db.prepare('UPDATE tasks SET deadline_ts = ? WHERE id = ?').run(MONDAY_15 + 60 * MIN, 'report');
  assert.equal((await v.call('move report to tomorrow')).body.spoken, '‘Report’ is due today. I have not moved it past that.');
});

test('"add that to the flow project" files it; a project not named whole is a thought; a paused project: filed, and said as not planned', async () => {
  const v = voiced();
  v.db.prepare("INSERT INTO projects (id, name, created_at, status) VALUES ('flow', 'Flow', 1, 'active'), ('shed', 'Garden shed', 2, 'paused')").run();
  await v.call('start working on slides');
  await v.call('stop focus');
  const before = taskRow(v, 'slides');
  const filed = await v.call('add that to the flow project');
  assert.equal(filed.body.spoken, '‘Slides’ is now in ‘Flow’. Say ‘undo that’ to go back.');
  onlyChanged(before, taskRow(v, 'slides'), ['project_id', 'updated_at', 'version']);
  assert.equal(v.lines('task.file')[0].summary, '‘Slides’ filed under ‘Flow’');
  assert.equal((await v.call('put that in the fridge')).status, 201, 'no project called that: a thought');
  await v.call('start working on slides');
  await v.call('stop focus');
  const paused = await v.call('move that to the garden shed project');
  assert.equal(paused.body.spoken, '‘Slides’ is now in ‘Garden shed’. ‘Garden shed’ is paused: Slides is not planned. Say ‘undo that’ to go back.');
});

test('"mark that done" closes its session first, as the page does; said again it is done once', async () => {
  const v = voiced();
  await v.call('start working on slides');
  v.clock.now += 12 * MIN;
  const done = await v.call('mark that done');
  assert.equal(done.body.spoken, 'Marked ‘Slides’ done. Say ‘undo that’ to go back.');
  assert.equal(openSession(v), null);
  assert.equal(taskRow(v, 'slides').status, 'done');
  assert.ok(taskRow(v, 'slides').done_minutes >= 12);
  assert.equal(v.lines('task.done').length, 1);
  assert.match((await v.call('mark that done')).body.spoken, /^I did that a moment ago/);
});

test('no subject: "I do not know what ‘that’ is", no thought stored; an event: said, nothing changed; "that\'s done" with no session marks the subject', async () => {
  const v = voiced();
  const none = await v.call('move that to tomorrow');
  assert.equal(none.body.spoken, 'I do not know what ‘that’ is. Nothing was changed.');
  assert.deepEqual(kinds(v), ['command']);
  v.db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES ('e1', 'Dentist', 1, 2, 1)").run();
  remember(v.db, v.clock.now, { captureId: 'x', subject: { type: 'event', id: 'e1' } });
  assert.equal((await v.call('mark that done')).body.spoken, 'That is an event. By voice I change tasks, not events. Nothing was changed.');
  await v.call('start working on slides');
  await v.call('stop focus');
  assert.equal((await v.call("that's done")).body.spoken, 'Marked ‘Slides’ done. Say ‘undo that’ to go back.');
});

test('a name said whole acts; two that fit are asked about, and the filing then asks for the project', async () => {
  const v = voiced();
  v.db.prepare("INSERT INTO projects (id, name, created_at, status) VALUES ('p1', 'Home office', 1, 'active'), ('p2', 'Home office', 2, 'active')").run();
  assert.match((await v.call('I finished the report')).body.spoken, /^Marked ‘Report’ done\./);
  v.db.prepare("INSERT INTO tasks (id, title, duration_minutes, created_at) VALUES ('b1', 'Book flights', 30, 5), ('b2', 'Book flights', 30, 6)").run();
  const asked = await v.call('file book flights under home office');
  assert.deepEqual(asked.body.follow_up.options.map((o) => o.id), ['b1', 'b2']);
  const project = await v.call('the second one');
  assert.deepEqual(project.body.follow_up.options.map((o) => o.id), ['p1', 'p2'], 'then which project');
  const filed = await v.call('the first one');
  assert.match(filed.body.spoken, /^‘Book flights’ is now in ‘Home office’\./);
  assert.equal(taskRow(v, 'b2').project_id, 'p1');
  assert.equal(taskRow(v, 'b1').project_id, null);
});

test('"actually give me another hour" is the extension; a reference typed in the dialog works as a spoken one', async () => {
  const v = voiced();
  await v.call('start working on slides');
  const more = await v.call('Actually, give me another hour');
  assert.equal(more.body.results[0].topic, 'focus_extend');
  await v.call('stop focus');
  const typed = await say(v.db, { text: 'move that to next week', source: 'app' }, undefined, { kind: 'session' }, v.deps);
  assert.match(typed.body.spoken, /^‘Slides’ will not be planned before Monday 14 January\./);
});


// ---------- what was remembered, asked for; a note with nowhere to go (Phase 9 Task 7) ----------

/** What was remembered before: written as the page writes it, a day apart. */
function remembered(v, rows) {
  rows.forEach(([text, kind, daysAgo], i) => addMemory(v.db, v.clock.now - daysAgo * 24 * 60 * MIN, { text, kind }, { actor: 'user' }, { makeId: () => `mem${i}` }));
}

test('"what do I know about the plumber" says the newest that matches and how many more; it writes its command row and nothing else', async () => {
  const v = voiced();
  remembered(v, [['The plumber is Dev, he comes on Fridays.', 'note', 9], ['Call the plumber before the boiler service.', 'note', 3], ['The gate code is 4411.', 'note', 2]]);
  const before = counts(v);
  const found = await v.call('what do I know about the plumber', undefined, { kind: 'token', id: 'tok1', scopes: ['say'] });
  assert.equal(found.status, 200);
  assert.equal(found.body.spoken, 'You said, on 4 January: ‘Call the plumber before the boiler service’, and 1 more in Flow.');
  assert.deepEqual(found.body.results, [{ type: 'answer', action: 'found', topic: 'memory_find', items: [], data: { count: 2, ids: ['mem1', 'mem0'] } }]);
  assert.deepEqual(counts(v), before);
  assert.equal(dataChanges(v.db), found.changesFrom, 'the revision does not move');
  assert.deepEqual(kinds(v), ['command']);
});

test('"what did I decide about …" reads decisions only; nothing matches: said so, nothing written', async () => {
  const v = voiced();
  remembered(v, [['The kitchen tiles are the grey ones.', 'decision', 5], ['The kitchen tiles were quoted at 900.', 'note', 1]]);
  const decided = await v.call('what did I decide about the kitchen tiles');
  assert.equal(decided.body.spoken, 'You said, on 2 January: ‘The kitchen tiles are the grey ones’.');
  assert.deepEqual(decided.body.results[0].data, { count: 1, ids: ['mem0'] });
  const before = counts(v);
  const none = await v.call('do I have anything on the passport renewal');
  assert.equal(none.body.spoken, 'Nothing remembered matches that.');
  assert.deepEqual(none.body.results[0].data, { count: 0, ids: [] });
  assert.deepEqual(counts(v), before);
});

test('a note with no session and no project is remembered, from the words after the command, as one act linked to the sentence; undone, it is gone', async () => {
  const v = voiced();
  const kept = await v.call('checkpoint: the hinges are on order');
  assert.equal(kept.body.spoken, 'Remembered. No session was open, so it is not on a project.');
  const [line] = v.lines('memory.add');
  assert.deepEqual(kept.body.results, [{ type: 'memory', id: kept.body.results[0].id, action: 'created', kind: 'note', data: { journal: { id: line.id, summary: 'A note remembered', undoable: true } } }]);
  const row = v.db.prepare('SELECT kind, text, project_id, source, capture_id FROM memories').get();
  assert.deepEqual({ ...row }, { kind: 'note', text: 'the hinges are on order', project_id: null, source: 'checkpoint', capture_id: kept.body.capture.id });
  assert.deepEqual(v.lines('memory.add').map((l) => [l.capture_id, l.summary]), [[kept.body.capture.id, 'A note remembered']]);
  assert.deepEqual(kinds(v), ['command']);
  await v.call('undo that');
  assert.equal(v.db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 0);
});

// ---------- what was worked on (Phase 9 Task 8) ----------

/** A session of `minutes` on `task`, ended, started `startAt`. */
function worked(v, id, task, startAt, minutes) {
  v.db.prepare(`INSERT INTO focus_sessions (id, task_id, state, open, ended_how, started_at, planned_end, ended_at, active_ms, settled_at, created_at)
    VALUES (?, ?, 'ended', NULL, 'stopped', ?, ?, ?, ?, ?, ?)`).run(id, task, startAt, startAt + minutes * MIN, startAt + minutes * MIN, minutes * MIN, startAt + minutes * MIN, startAt);
}
const DAY_MS = 24 * 60 * MIN;

test('yesterday\'s sessions and finished tasks are named, by minutes worked; at most three, then how many more; it writes its command row and nothing else', async () => {
  const v = voiced();
  const insert = v.db.prepare('INSERT INTO tasks (id, title, status, completed_at, created_at) VALUES (?, ?, ?, ?, 1)');
  for (const [id, title] of [['a', 'Garden plan'], ['b', 'Tax forms'], ['c', 'Bike repair'], ['d', 'Email'], ['e', 'Filing']]) insert.run(id, title, 'todo', null);
  insert.run('f', 'Call the bank', 'done', MONDAY_15 - DAY_MS);
  insert.run('g', 'Old thing', 'done', MONDAY_15 - 3 * DAY_MS);
  const sunday = MONDAY_15 - DAY_MS - 2 * 60 * MIN;
  worked(v, 's1', 'b', sunday, 30);
  worked(v, 's2', 'a', sunday + 40 * MIN, 90);
  worked(v, 's3', 'a', sunday + 140 * MIN, 30);
  worked(v, 's4', 'c', sunday + 10 * MIN, 20);
  worked(v, 's5', 'd', sunday + 5 * MIN, 10);
  worked(v, 's6', 'e', MONDAY_15 - 3 * DAY_MS, 50);
  const before = counts(v);
  const said = await v.call('what did I do yesterday');
  assert.equal(said.status, 200);
  assert.equal(said.body.spoken, 'Yesterday you worked on ‘Garden plan’ for 2 hours, ‘Tax forms’ for 30 minutes, ‘Bike repair’ for 20 minutes and 1 more, and finished ‘Call the bank’.');
  assert.deepEqual(said.body.results, [{ type: 'answer', action: 'found', topic: 'worked_on', items: [], data: {
    day: 'yesterday', worked: [{ task_id: 'a', minutes: 120 }, { task_id: 'b', minutes: 30 }, { task_id: 'c', minutes: 20 }, { task_id: 'd', minutes: 10 }], finished: ['f'],
  } }]);
  assert.deepEqual(counts(v), before);
  assert.equal(dataChanges(v.db), said.changesFrom, 'the revision does not move');
});

test('today: a session running now counts to now; a day with nothing says so', async () => {
  const v = voiced();
  assert.equal((await v.call('what did I work on yesterday')).body.spoken, 'Nothing was recorded for yesterday.');
  v.db.prepare('INSERT INTO tasks (id, title, created_at) VALUES (?, ?, 1)').run('a', 'Garden plan');
  v.db.prepare(`INSERT INTO focus_sessions (id, task_id, state, open, started_at, planned_end, until, active_ms, settled_at, created_at)
    VALUES ('run', 'a', 'running', 1, ?, ?, ?, ?, ?, ?)`).run(MONDAY_15 - 45 * MIN, MONDAY_15 + 15 * MIN, MONDAY_15 + 15 * MIN, 15 * MIN, MONDAY_15 - 30 * MIN, MONDAY_15 - 45 * MIN);
  assert.equal((await v.call('what was I working on today')).body.spoken, 'Today you worked on ‘Garden plan’ for 45 minutes.');
  v.db.prepare("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = 'report'").run(MONDAY_15 - 60 * MIN);
  v.db.prepare('DELETE FROM focus_sessions').run();
  assert.equal((await v.call('what did I work on today')).body.spoken, 'Today you finished ‘Report’.');
});

test('"what is open" is the open-loops answer, character for character', async () => {
  const v = voiced();
  v.deps.loops = () => ({ said: 'Two things wait on others.', complete: true, unknowns: [], groups: [{ kind: 'waiting', count: 2 }] });
  const asked = await v.call('am I forgetting anything');
  for (const s of ['what is open', "what's still open", 'what is on my plate']) {
    const out = await v.call(s);
    assert.equal(out.body.spoken, asked.body.spoken, s);
    assert.deepEqual(out.body.results, asked.body.results, s);
  }
});

// ---------- only: "command" (the dialog tries the rule first; Decision 17) ----------

test('only "command": a sentence that is no command stores nothing at all; a command is answered as ever; any other value is refused', async () => {
  const v = voiced();
  const all = () => [...counts(v), v.db.prepare('SELECT COUNT(*) AS n FROM captures').get().n, v.db.prepare("SELECT value FROM kv WHERE key = 'said_context'").get()?.value ?? null];
  const before = all();
  const changes = dataChanges(v.db);
  const thought = await say(v.db, { text: 'buy oat milk on the way home', source: 'app', only: 'command' }, undefined, { kind: 'session' }, v.deps);
  assert.deepEqual(thought, { status: 200, body: { ok: true, not_command: true, capture: null, results: [], spoken: '' } });
  assert.deepEqual(all(), before);
  assert.equal(dataChanges(v.db), changes);
  const command = await say(v.db, { text: 'what do I know about the gate', source: 'app', only: 'command' }, undefined, { kind: 'session' }, v.deps);
  assert.equal(command.body.results[0].topic, 'memory_find');
  assert.deepEqual(kinds(v), ['command']);
  // A question asked: its answer is a command even with only.
  twins(v);
  await v.call('start working on book flights');
  const answer = await say(v.db, { text: 'the second one', source: 'app', only: 'command' }, undefined, { kind: 'session' }, v.deps);
  assert.match(answer.body.spoken, /^Started ‘Book flights’/);
  for (const only of ['commands', true, '', null]) {
    await assert.rejects(say(v.db, { text: 'buy oat milk', source: 'app', only }, undefined, { kind: 'session' }, v.deps), (e) => e.status === 400 && e.fields.only === 'invalid', String(only));
  }
});

test('a task not planned for a reason of its own (it starts after the plan\'s days, or it waits) is filed and said so, never "nothing was changed" after the write', async () => {
  const v = voiced();
  v.db.prepare("INSERT INTO projects (id, name, created_at, status) VALUES ('p1', 'Garage', 1, 'active')").run();
  v.db.prepare("INSERT INTO tasks (id, title, duration_minutes, earliest_start_ts, created_at) VALUES ('late', 'Sort the bolts', 60, ?, 5)").run(MONDAY_15 + 30 * 24 * 60 * MIN);
  v.db.prepare("INSERT INTO tasks (id, title, duration_minutes, waiting_on, waiting_since, created_at) VALUES ('wait', 'Hang the rack', 60, 'Sam', ?, 6)").run(MONDAY_15);
  for (const [title, id] of [['sort the bolts', 'late'], ['hang the rack', 'wait']]) {
    const filed = await v.call(`file ${title} under garage`);
    assert.match(filed.body.spoken, /is now in ‘Garage’\. Say ‘undo that’ to go back\.$/, title);
    assert.equal(taskRow(v, id).project_id, 'p1');
  }
});
