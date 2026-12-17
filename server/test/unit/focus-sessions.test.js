process.env.TZ = 'UTC'; // These examples are written on the UTC clock.
// Unit: focus sessions as a service (src/focus-sessions.js) on an in-memory database planned by the
// real scheduler: starting, pausing, stopping, finishing; the minutes counted once; what undo takes
// back and what it refuses; "another half hour"; and what the clock does at until.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, replanIfDue } from '../../src/scheduler.js';
import { undo } from '../../src/undo.js';
import { readPlan } from '../../src/plan-store.js';
import { getLine } from '../../src/journal.js';
import { writeProfile } from '../../src/profile.js';
import { explainBlock } from '../../src/today.js';
import {
  startSession, changeSession, extendSession, closeFor, advanceSessions, currentSession, endedSession, sessionsForPlan, firstStop,
  SessionError, LATE_MS,
} from '../../src/focus-sessions.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
/** Monday 2030-01-07 at 10:00 UTC: work hours are 09:00–17:00 on weekdays. */
const T0 = Date.UTC(2030, 0, 7, 10);

let n = 0;
const uid = () => `id${++n}`;
function setup({ tasks = [], events = [] } = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  const emitted = [];
  const deps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: uid, emit: (type) => emitted.push(type), actor: 'user' };
  for (const t of tasks) {
    db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, priority, done_minutes, done_at, created_at, updated_at, version)
      VALUES (@id, @title, @category, @duration_minutes, 30, @deadline_ts, @deadline_kind, @priority, @done_minutes, @done_at, 1, 1, 1)`)
      .run({ category: 'work', deadline_ts: null, deadline_kind: 'soft', priority: 'medium', done_minutes: 0, done_at: null, title: t.id, ...t });
  }
  for (const e of events) db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES (?, ?, ?, ?, 1)').run(e.id, e.title, e.start_ts, e.end_ts);
  replan(db, 'test', T0 - H, deps, { inputsChanged: true });
  return { db, deps, emitted };
}
const readPlanIssues = (db) => readPlan(db).issues.filter((i) => ['hard_deadline_miss', 'window_too_small'].includes(i.kind));
const blocksOf = (db, taskId) => db.prepare('SELECT id, start_ts, end_ts, locked FROM schedule_blocks WHERE task_id = ? ORDER BY start_ts').all(taskId);
const allBlocks = (db) => db.prepare('SELECT id, task_id, start_ts, end_ts, seq, locked FROM schedule_blocks ORDER BY start_ts, id').all();
const task = (db, id) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
const sessions = (db) => db.prepare('SELECT * FROM focus_sessions ORDER BY started_at, id').all();
const lines = (db) => db.prepare('SELECT verb, actor, undoable, why_not, policy FROM journal ORDER BY ts, rowid').all();
const refused = (fn, code) => assert.throws(fn, (e) => e instanceof SessionError && e.code === code, code);
const two = () => setup({ tasks: [{ id: 'report', duration_minutes: 120 }, { id: 'review', duration_minutes: 180 }] });

// ---------- starting ----------

test('a start stores the task\'s estimate and what was already done; a later change of the estimate leaves it (Phase 11 Task 3)', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', duration_minutes: 120, done_minutes: 30 }, { id: 'review', duration_minutes: 90 }] });
  startSession(db, T0, deps, { taskId: 'report', minutes: 60 });
  db.prepare("UPDATE tasks SET duration_minutes = 240 WHERE id = 'report'").run();
  const [first] = sessions(db);
  assert.deepEqual([first.estimate_minutes, first.done_before_minutes], [120, 30]);
  // A switch: the next session remembers its own task as it was then.
  startSession(db, T0 + 40 * MIN, deps, { taskId: 'review', minutes: 30 });
  const second = sessions(db).find((s) => s.task_id === 'review');
  assert.deepEqual([second.estimate_minutes, second.done_before_minutes], [90, 0]);
  assert.deepEqual([sessions(db).find((s) => s.id === first.id).estimate_minutes], [120], 'left as it was');
  // The journal's image of the start holds both.
  const image = JSON.parse(db.prepare("SELECT after FROM journal_changes WHERE tbl = 'focus_sessions' AND row_id = ?").get(second.id).after);
  assert.deepEqual([image.estimate_minutes, image.done_before_minutes], [90, 0]);
});

test('start on the planned block: no block moves and the session ends where the block does', () => {
  const { db, deps } = two();
  const before = allBlocks(db);
  const block = before.find((b) => b.start_ts <= T0 && b.end_ts > T0);
  const out = startSession(db, T0, deps, { taskId: block.task_id });
  assert.equal(out.session.until, block.end_ts);
  assert.equal(out.session.planned, true);
  assert.deepEqual(allBlocks(db), before);
  assert.deepEqual(out.consequences, { moved: [], short: [] });
  assert.equal(out.journal.undoable, true);
});

test('start on a task with nothing planned now: what was planned here moves, and the reply names it', () => {
  const { db, deps } = two();
  const now = allBlocks(db).find((b) => b.start_ts <= T0 && b.end_ts > T0);
  const other = now.task_id === 'report' ? 'review' : 'report';
  const out = startSession(db, T0, deps, { taskId: other });
  assert.equal(out.session.task_id, other);
  assert.ok(out.consequences.moved.some((m) => m.task_id === now.task_id), 'the task planned now is named');
  const held = blocksOf(db, other).find((b) => b.start_ts <= T0 && b.end_ts > T0);
  assert.equal(held.end_ts, out.session.until);
  assert.ok(!blocksOf(db, now.task_id).some((b) => b.start_ts < out.session.until && b.end_ts > T0), 'nothing else inside');
});

test('without a task the next action\'s task is started; with nothing to start it says so', () => {
  const { db, deps } = two();
  const out = startSession(db, T0, deps, {});
  assert.ok(['report', 'review'].includes(out.session.task_id));
  const empty = setup();
  refused(() => startSession(empty.db, T0, empty.deps, {}), 'nothing_to_start');
});

test('start twice is one session; a task done or unknown is refused', () => {
  const { db, deps } = two();
  startSession(db, T0, deps, { taskId: 'report' });
  const again = startSession(db, T0 + MIN, deps, { taskId: 'report' });
  assert.equal(again.already_running, true);
  assert.equal(again.journal, null);
  assert.equal(sessions(db).length, 1);
  refused(() => startSession(db, T0, deps, { taskId: 'nope' }), 'not_found');
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'review'").run();
  refused(() => startSession(db, T0, deps, { taskId: 'review' }), 'task_closed');
  refused(() => startSession(db, T0, deps, { taskId: 'report', minutes: 20 }), 'invalid');
  refused(() => startSession(db, T0, deps, { taskId: 'report', force: 'yes' }), 'invalid');
});

test('a start on another task leaves two lines, and undoing the start leaves the first stopped with its minutes', () => {
  const { db, deps } = two();
  startSession(db, T0, deps, { taskId: 'report' });
  const out = startSession(db, T0 + 30 * MIN, deps, { taskId: 'review' });
  assert.equal(out.ended.ended_how, 'switched');
  assert.equal(task(db, 'report').done_minutes, 30);
  assert.deepEqual(lines(db).map((l) => l.verb), ['focus.start', 'focus.switch', 'focus.start']);
  undo(db, out.journal.id, T0 + 31 * MIN, deps);
  assert.equal(currentSession(db, T0 + 31 * MIN), null);
  assert.equal(task(db, 'report').done_minutes, 30);
  assert.equal(sessions(db)[0].ended_how, 'switched');
});

test('the length: the planned block\'s end; else the least of the preferred length and what is left, rounded up; a fixed event stops it', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 20 }, { id: 'b', duration_minutes: 600 }, { id: 'c', duration_minutes: 60, done_minutes: 60 }], events: [{ id: 'e1', title: 'Dentist', start_ts: T0 + 6 * H, end_ts: T0 + 7 * H }] });
  db.prepare('DELETE FROM schedule_blocks').run();
  const lengthOf = (taskId, opts = {}) => {
    const out = startSession(db, T0, deps, { taskId, ...opts });
    const until = out.session.until;
    changeSession(db, T0, deps, 'abandon');
    db.prepare('DELETE FROM focus_sessions').run();
    return (until - T0) / MIN;
  };
  assert.equal(lengthOf('a'), 30, 'twenty minutes left: thirty');
  assert.equal(lengthOf('c'), 30, 'nothing left: thirty');
  assert.equal(lengthOf('b'), 150, 'the preferred length');
  assert.equal(lengthOf('b', { minutes: 480 }), 360, 'until the dentist');
  assert.equal(lengthOf('b', { minutes: 480, force: true }), 480, 'anyway');
});

test('started during a meeting: the owner works through it, so it runs its length and the meeting is named', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 120 }], events: [{ id: 'm', title: 'Meeting', start_ts: T0 - 30 * MIN, end_ts: T0 + H }] });
  db.prepare('DELETE FROM schedule_blocks').run();
  const out = startSession(db, T0, deps, { taskId: 'a' });
  assert.equal(out.session.until, T0 + 120 * MIN, 'what the task has left, not fifteen minutes');
  assert.deepEqual(out.overlaps.map((o) => [o.type, o.title]), [['event', 'Meeting']]);
  // Its extension is judged from until, after the meeting: granted.
  assert.equal(extendSession(db, T0 + MIN, deps, { minutes: 30 }).ok, true);
});

test('the first stop of each kind', () => {
  const input = {
    now: T0, tasks: [{ id: 'p', category: 'personal' }, { id: 'w', category: 'work' }], events: [{ id: 'e', title: 'Call', start_ts: T0 + 3 * H, end_ts: T0 + 4 * H }],
    windows: [{ start_ts: T0 + 2 * H, end_ts: T0 + 5 * H, area: 'work', discretionary: false }], busy: [{ start_ts: T0 + 12 * H, end_ts: T0 + 20 * H, type: 'sleep' }], settings: { horizonDays: 7 },
  };
  const plan = { blocks: [{ id: 'pin', task_id: 'w', start_ts: T0 + H, end_ts: T0 + 2 * H, locked: 1 }] };
  assert.deepEqual(firstStop(input, plan, { id: 'p', category: 'personal' }, T0), { at: T0 + H, kind: 'pin', id: 'pin' });
  assert.deepEqual(firstStop(input, { blocks: [] }, { id: 'p', category: 'personal' }, T0), { at: T0 + 2 * H, kind: 'work_hours' });
  assert.equal(firstStop(input, plan, { id: 'w', category: 'work' }, T0).kind, 'event');
  assert.equal(firstStop(input, { blocks: [] }, { id: 'w', category: 'work' }, T0 + 5 * H).kind, 'sleep');
  assert.equal(firstStop(input, { blocks: [] }, { id: 'w', category: 'work' }, T0 + 21 * H), null);
});

// ---------- counting ----------

test('a pause adds nothing; the minutes before it are on the task', () => {
  const { db, deps } = two();
  startSession(db, T0, deps, { taskId: 'report', minutes: 120 });
  changeSession(db, T0 + 40 * MIN, deps, 'pause');
  assert.equal(task(db, 'report').done_minutes, 40);
  changeSession(db, T0 + 50 * MIN, deps, 'resume');
  changeSession(db, T0 + 70 * MIN, deps, 'stop');
  assert.equal(task(db, 'report').done_minutes, 60, 'forty running, ten paused, twenty running count sixty');
});

test('stop for now: the task is not planned before the time it held runs out, and is once that passes or it is started', () => {
  const { db, deps } = two();
  const { session } = startSession(db, T0, deps, { taskId: 'report', minutes: 90 });
  const out = changeSession(db, T0 + 30 * MIN, deps, 'stop');
  assert.equal(out.ended.rest_until, session.until);
  assert.equal(task(db, 'report').status, 'todo');
  assert.ok(blocksOf(db, 'report').every((b) => b.end_ts <= T0 + 30 * MIN || b.start_ts >= session.until), 'resting');
  assert.deepEqual(sessionsForPlan(db, T0 + 31 * MIN).rested, { report: session.until });
  assert.deepEqual(sessionsForPlan(db, session.until).rested, {});
  startSession(db, T0 + 40 * MIN, deps, { taskId: 'report' });
  assert.deepEqual(sessionsForPlan(db, T0 + 41 * MIN).rested, {});
});

test('done marks the task done once, with the minutes worked; its undo reopens the task and the minutes stay', () => {
  const { db, deps } = two();
  startSession(db, T0, deps, { taskId: 'report', minutes: 120 });
  const out = changeSession(db, T0 + 100 * MIN, deps, 'complete');
  assert.equal(task(db, 'report').status, 'done');
  assert.equal(task(db, 'report').done_minutes, 100);
  assert.equal(out.ended.ended_how, 'done');
  assert.equal(out.journal.undoable, true);
  refused(() => changeSession(db, T0 + 101 * MIN, deps, 'complete'), 'no_session');
  undo(db, out.journal.id, T0 + 102 * MIN, deps);
  assert.equal(task(db, 'report').status, 'todo');
  assert.equal(task(db, 'report').done_minutes, 100);
  assert.equal(sessions(db)[0].ended_how, 'done');
});

test('a manual report during a session is not counted again', () => {
  const { db, deps } = two();
  startSession(db, T0, deps, { taskId: 'report' });
  db.prepare('UPDATE tasks SET done_minutes = 20, done_at = ? WHERE id = ?').run(T0 + 20 * MIN, 'report');
  changeSession(db, T0 + 40 * MIN, deps, 'stop');
  assert.equal(task(db, 'report').done_minutes, 40, 'twenty more, not forty');
});

test('abandon takes its minutes back, and no more than the task has', () => {
  const { db, deps } = two();
  startSession(db, T0, deps, { taskId: 'report' });
  changeSession(db, T0 + 30 * MIN, deps, 'pause');
  db.prepare('UPDATE tasks SET done_minutes = 10 WHERE id = ?').run('report');
  changeSession(db, T0 + 35 * MIN, deps, 'abandon');
  assert.equal(task(db, 'report').done_minutes, 0);
  assert.equal(sessions(db)[0].ended_how, 'abandoned');
});

test('a session of forty seconds leaves no block of its own', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 60 }] });
  db.prepare('DELETE FROM schedule_blocks').run();
  startSession(db, T0, deps, { taskId: 'a' });
  changeSession(db, T0 + 40 * 1000, deps, 'abandon');
  assert.ok(!blocksOf(db, 'a').some((b) => b.start_ts <= T0 && b.end_ts > T0 + 40 * 1000 && b.end_ts <= T0 + MIN), 'no block of under a minute');
});

test('a task marked done elsewhere while its session runs keeps the minutes run; a deleted one leaves no session', () => {
  const { db, deps } = two();
  startSession(db, T0, deps, { taskId: 'report' });
  assert.equal(closeFor(db, T0 + 25 * MIN, 'review', { deps }), false);
  assert.equal(closeFor(db, T0 + 25 * MIN, 'report', { deps }), true);
  assert.equal(task(db, 'report').done_minutes, 25);
  assert.equal(currentSession(db, T0 + 26 * MIN), null);
  startSession(db, T0 + 30 * MIN, deps, { taskId: 'review' });
  db.prepare("DELETE FROM tasks WHERE id = 'review'").run();
  assert.equal(currentSession(db, T0 + 31 * MIN), null);
  assert.equal(advanceSessions(db, T0 + 31 * MIN, deps), null);
});

test('a task done by another route is closed by the clock; a second device\'s stale id is refused with the current one', () => {
  const { db, deps } = two();
  const { session } = startSession(db, T0, deps, { taskId: 'report' });
  refused(() => changeSession(db, T0 + MIN, deps, 'pause', { sessionId: 'old' }), 'not_current');
  assert.throws(() => changeSession(db, T0 + MIN, deps, 'resume'), (e) => e.code === 'invalid_transition' && e.state === 'running');
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'report'").run();
  assert.equal(currentSession(db, T0 + 10 * MIN), null);
  assert.equal(advanceSessions(db, T0 + 10 * MIN, deps), 'closed');
  assert.equal(sessions(db)[0].id, session.id);
  assert.equal(sessions(db)[0].ended_how, 'done');
});

test('every change says focus.changed once; a pause and a stop are records, not undoable', () => {
  const { db, deps, emitted } = two();
  emitted.length = 0;
  startSession(db, T0, deps, { taskId: 'report' });
  changeSession(db, T0 + 5 * MIN, deps, 'pause');
  changeSession(db, T0 + 6 * MIN, deps, 'resume');
  changeSession(db, T0 + 7 * MIN, deps, 'interrupt');
  changeSession(db, T0 + 8 * MIN, deps, 'resume');
  changeSession(db, T0 + 9 * MIN, deps, 'stop');
  assert.equal(emitted.filter((e) => e === 'focus.changed').length, 6);
  const facts = lines(db).filter((l) => l.verb !== 'focus.start');
  assert.deepEqual(facts.map((l) => [l.verb, l.undoable, l.why_not]), ['pause', 'resume', 'interrupt', 'resume', 'stop'].map((v) => [`focus.${v}`, 0, 'fact']));
  const pause = db.prepare("SELECT id FROM journal WHERE verb = 'focus.pause'").get();
  assert.throws(() => undo(db, pause.id, T0 + 10 * MIN, deps), (e) => e.code === 'not_undoable');
});

// ---------- interrupted, and back (Task 21) ----------

test('interrupted at 10:30 with an hour held: the time is given back; back at 11:00, the rest is held and counting starts after the buffer', () => {
  const { db, deps } = two();
  startSession(db, T0, deps, { taskId: 'report', minutes: 90 });
  const left = (x) => x.duration_minutes - x.done_minutes;
  const out = changeSession(db, T0 + 30 * MIN, deps, 'interrupt');
  assert.equal(out.session.until, null);
  assert.equal(out.session.held, false);
  const leftThen = left(task(db, 'report'));
  assert.ok(!blocksOf(db, 'report').some((b) => b.start_ts < T0 + 30 * MIN && b.end_ts > T0 + 30 * MIN), 'the block ends at the interruption');
  const back = changeSession(db, T0 + 60 * MIN, deps, 'resume');
  assert.equal(back.session.until, T0 + 60 * MIN + 10 * MIN + 60 * MIN + 5 * MIN, 'the buffer and the hour held, rounded up to the quarter hour');
  assert.equal(left(task(db, 'report')), leftThen, 'what was left is the same before and after');
  changeSession(db, T0 + 80 * MIN, deps, 'stop');
  assert.equal(task(db, 'report').done_minutes, 30 + 10, 'counted from 11:10');
});

// ---------- undo of a start (section D) ----------

test('undo of a start removes the session and its block and gives the plan before back', () => {
  for (const shape of ['planned', 'not planned']) {
    const { db, deps } = two();
    const before = allBlocks(db);
    const now = before.find((b) => b.start_ts <= T0 && b.end_ts > T0);
    const taskId = shape === 'planned' ? now.task_id : (now.task_id === 'report' ? 'review' : 'report');
    const tasks = db.prepare('SELECT id, done_minutes, done_at, status FROM tasks ORDER BY id').all();
    const { journal } = startSession(db, T0, deps, { taskId });
    undo(db, journal.id, T0 + 5 * MIN, deps);
    assert.deepEqual(sessions(db), [], shape);
    assert.deepEqual(allBlocks(db), before, shape);
    assert.deepEqual(db.prepare('SELECT id, done_minutes, done_at, status FROM tasks ORDER BY id').all(), tasks, shape);
  }
});

test('undo of a start is refused after a pause, after an extension, after it ended, and after fifteen minutes', () => {
  const cases = {
    'a pause': (db, deps) => changeSession(db, T0 + MIN, deps, 'pause'),
    'an extension': (db, deps) => extendSession(db, T0 + MIN, deps, { minutes: 15 }),
    'its end': (db, deps) => changeSession(db, T0 + MIN, deps, 'stop'),
    'fifteen minutes': () => {},
  };
  for (const [name, then] of Object.entries(cases)) {
    const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 240 }] });
    const { journal } = startSession(db, T0, deps, { taskId: 'a' });
    then(db, deps);
    const at = name === 'fifteen minutes' ? T0 + 16 * MIN : T0 + 2 * MIN;
    assert.throws(() => undo(db, journal.id, at, deps), (e) => e.code === 'moved_on' && /Nothing was changed/.test(e.message), name);
    assert.equal(sessions(db).length, 1, name);
  }
});

// ---------- "another half hour" (Task 19) ----------

test('an extension with a free afternoon is granted: until is later, the block reaches it, one line; asked twice with the until first seen, once', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }] });
  const { session } = startSession(db, T0, deps, { taskId: 'a', minutes: 60 });
  const out = extendSession(db, T0 + 10 * MIN, deps, { until: session.until });
  assert.equal(out.ok, true);
  assert.equal(out.verdict, 'yes');
  assert.equal(out.session.until, session.until + 30 * MIN);
  assert.ok(blocksOf(db, 'a').some((b) => b.end_ts === session.until + 30 * MIN && b.start_ts <= T0));
  refused(() => extendSession(db, T0 + 10 * MIN, deps, { until: session.until }), 'not_current');
  assert.equal(currentSession(db, T0 + 10 * MIN).extended_minutes, 30);
  assert.ok(getLine(db, out.journal.id).undoable);
});

test('undo of an extension gives back the until before; after the extra time has begun it is refused', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }] });
  const { session } = startSession(db, T0, deps, { taskId: 'a', minutes: 60 });
  const held = blocksOf(db, 'a').find((b) => b.start_ts <= T0 && b.end_ts > T0);
  const { journal } = extendSession(db, T0 + 10 * MIN, deps, {});
  undo(db, journal.id, T0 + 11 * MIN, deps);
  assert.equal(currentSession(db, T0 + 11 * MIN).until, session.until);
  // The ten minutes the extension counted stay (a fact), so later blocks may differ; the held block is as before.
  assert.deepEqual(blocksOf(db, 'a').find((b) => b.start_ts <= T0 && b.end_ts > T0), held);
  const again = extendSession(db, T0 + 12 * MIN, deps, {});
  assert.throws(() => undo(db, again.journal.id, session.until + MIN, deps), (e) => e.code === 'moved_on');
});

test('an extension into a fixed event is refused with the stop named, one failure line, nothing else written; anyway is granted', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }], events: [{ id: 'e', title: 'Dentist', start_ts: T0 + 75 * MIN, end_ts: T0 + 2 * H }] });
  const { session } = startSession(db, T0, deps, { taskId: 'a', minutes: 60 });
  const blocks = allBlocks(db);
  const out = extendSession(db, T0 + 5 * MIN, deps, { minutes: 60 });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'not_feasible');
  assert.equal(out.stop.kind, 'event');
  assert.deepEqual(out.largest, { minutes: 15 });
  assert.deepEqual(allBlocks(db), blocks);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'failure' AND verb = 'focus.extend'").get().n, 1);
  const forced = extendSession(db, T0 + 5 * MIN, deps, { minutes: 60, force: true });
  assert.equal(forced.forced, true);
  assert.equal(forced.session.until, session.until + H);
  assert.equal(JSON.parse(db.prepare('SELECT reason FROM journal WHERE id = ?').get(forced.journal.id).reason).forced, true);
});

test('an extension is only for a running session, and its minutes are checked', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }] });
  refused(() => extendSession(db, T0, deps, {}), 'no_session');
  startSession(db, T0, deps, { taskId: 'a' });
  refused(() => extendSession(db, T0, deps, { minutes: 10 }), 'invalid');
  refused(() => extendSession(db, T0, deps, { force: 1 }), 'invalid');
  changeSession(db, T0 + MIN, deps, 'pause');
  refused(() => extendSession(db, T0 + 2 * MIN, deps, {}), 'invalid_transition');
});

// ---------- the clock (Task 20) ----------

test('before until the clock does nothing; at until with a free afternoon it goes on thirty minutes, by itself, as a record', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }] });
  const { session } = startSession(db, T0, deps, { taskId: 'a', minutes: 60 });
  assert.equal(advanceSessions(db, session.until - MIN, deps), null);
  assert.equal(advanceSessions(db, session.until + MIN, deps), 'continued');
  assert.equal(advanceSessions(db, session.until + MIN, deps), null, 'run twice at the same instant, it acts once');
  const s = currentSession(db, session.until + MIN);
  assert.equal(s.until, session.until + 30 * MIN);
  assert.equal(s.continued_minutes, 30);
  const line = db.prepare("SELECT * FROM journal WHERE verb = 'focus.continue'").get();
  assert.deepEqual([line.actor, line.policy, line.undoable, line.why_not], ['system', 'session.continue', 0, 'fact']);
});

test('at until it ends instead: with the switch off, found late, at the longest session', () => {
  const ends = (name, prepare, at) => {
    const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }] });
    prepare(db);
    const { session } = startSession(db, T0, deps, { taskId: 'a', minutes: 60 });
    assert.equal(advanceSessions(db, at(session), deps), 'lapsed', name);
    const ended = sessions(db)[0];
    assert.equal(ended.ended_at, session.until, name);
    assert.equal(task(db, 'a').done_minutes, 60, `${name}: counted to until`);
    assert.equal(endedSession(db, at(session) + MIN).ended_how, 'lapsed');
    return JSON.parse(db.prepare("SELECT reason FROM journal WHERE verb = 'focus.lapse'").get().reason).why;
  };
  assert.equal(ends('off', (db) => writeProfile(db, { values: { 'focus.auto_continue': false } }, { now: 1 }), (s) => s.until + MIN), 'off');
  assert.equal(ends('late', () => {}, (s) => s.until + LATE_MS + MIN), 'late');
  assert.equal(ends('longest', (db) => writeProfile(db, { values: { 'focus.max_minutes': 60, 'focus.min_minutes': 15, 'focus.preferred_minutes': 30 } }, { now: 1 }), (s) => s.until + MIN), 'longest_session');
});

test('paused fifteen minutes: its time is free again and Resume is still offered; interrupted and never back, it ends with the day', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }] });
  startSession(db, T0, deps, { taskId: 'a', minutes: 120 });
  changeSession(db, T0 + 20 * MIN, deps, 'pause');
  assert.equal(advanceSessions(db, T0 + 30 * MIN, deps), null);
  assert.equal(advanceSessions(db, T0 + 36 * MIN, deps), 'released');
  const s = currentSession(db, T0 + 36 * MIN);
  assert.deepEqual([s.state, s.pause_kind, s.held, s.paused_at], ['paused', 'interruption', false, T0 + 20 * MIN]);
  assert.ok(!blocksOf(db, 'a').some((b) => b.start_ts < T0 + 36 * MIN && b.end_ts > T0 + 36 * MIN), 'the held time is free');
  assert.deepEqual(blocksOf(db, 'a').filter((b) => b.start_ts >= T0 + 36 * MIN && b.start_ts < T0 + 120 * MIN), [], 'and the task rests until the time it held runs out');
  assert.equal(advanceSessions(db, T0 + 3 * H, deps), null);
  assert.equal(advanceSessions(db, Date.UTC(2030, 0, 8, 5), deps), 'lapsed');
  assert.equal(task(db, 'a').done_minutes, 20);
});

test('a start that makes a hard date short says so, in the reply and on its line', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }, { id: 'urgent', duration_minutes: 120, deadline_ts: T0 + 2 * H, deadline_kind: 'hard', priority: 'high' }] });
  const out = startSession(db, T0, deps, { taskId: 'a', minutes: 120 });
  assert.deepEqual(out.consequences.short, [{ task_id: 'urgent', title: 'urgent', deadline_ts: T0 + 2 * H }]);
  assert.deepEqual(JSON.parse(db.prepare('SELECT reason FROM journal WHERE id = ?').get(out.journal.id).reason).short, ['urgent']);
});

test('"I kept working": a start since the lapsed session counts from its until; any other since is refused', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }] });
  writeProfile(db, { values: { 'focus.auto_continue': false } }, { now: 1 });
  const { session } = startSession(db, T0, deps, { taskId: 'a', minutes: 60 });
  assert.equal(advanceSessions(db, session.until + MIN, deps), 'lapsed');
  refused(() => startSession(db, session.until + 10 * MIN, deps, { taskId: 'a', since: 'nope' }), 'invalid');
  const out = startSession(db, session.until + 10 * MIN, deps, { taskId: 'a', since: session.id });
  assert.equal(out.session.started_at, session.until);
  assert.equal(out.session.active_minutes, 10);
  changeSession(db, session.until + 11 * MIN, deps, 'stop');
  refused(() => startSession(db, session.until + 12 * MIN, deps, { taskId: 'a', since: session.id }), 'invalid');
});

test('time off taken during a session leaves the session as it was; an extension into it is refused with the event named', async () => {
  const { takeTime } = await import('../../src/time-off.js');
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }] });
  const { session } = startSession(db, T0, deps, { taskId: 'a', minutes: 60 });
  const row = sessions(db)[0];
  takeTime(db, T0 + 5 * MIN, deps, { minutes: 60, from: session.until }, { actor: 'user' });
  assert.deepEqual(sessions(db)[0], row);
  const out = extendSession(db, T0 + 6 * MIN, deps, { minutes: 30 });
  assert.equal(out.ok, false);
  assert.deepEqual([out.stop.kind, out.stop.title, out.stop.at], ['event', 'Time off', session.until]);
});

// ---------- found in review ----------

/** The same week with day shape off: the plan of P3, planned afresh. */
function shapeOff({ db, deps }) {
  writeProfile(db, { values: { day_shape: false } }, { now: 1 });
  replan(db, 'test', T0 - H, deps, { fresh: true, inputsChanged: true });
}

test('started on the planned block with nothing in the way, it goes on by itself at until (both day shapes)', () => {
  for (const off of [false, true]) {
    for (const [a, b] of [[60, 60], [45, 120], [240, 60]]) {
      const name = `${off ? 'off' : 'on'} a ${a} b ${b}`;
      const world = setup({ tasks: [{ id: 'a', duration_minutes: a, priority: 'high' }, { id: 'b', duration_minutes: b }] });
      if (off) shapeOff(world);
      const { db, deps } = world;
      const planned = blocksOf(db, 'a').concat(blocksOf(db, 'b').map((x) => ({ ...x, b: true }))).find((x) => x.start_ts <= T0 && x.end_ts > T0);
      const { session } = startSession(db, T0, deps, { taskId: planned.b ? 'b' : 'a' });
      assert.equal(session.planned, true, name);
      const did = db.transaction(() => advanceSessions(db, session.until + MIN, deps))();
      const why = db.prepare("SELECT reason FROM journal WHERE verb LIKE 'focus.%' ORDER BY rowid DESC LIMIT 1").get().reason;
      assert.equal(did, 'continued', `${name}: ${why}`);
    }
  }
});

test('at until it does not go on when that would make a date late: a soft one says would_move, a hard one short', () => {
  for (const [kind, why] of [['soft', 'would_move'], ['hard', 'short']]) {
    const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }, { id: 'due', duration_minutes: 60, deadline_ts: T0 + 2 * H, deadline_kind: kind, priority: 'high' }] });
    const { session } = startSession(db, T0, deps, { taskId: 'a', minutes: 60 });
    assert.equal(advanceSessions(db, session.until + MIN, deps), 'lapsed', kind);
    assert.equal(JSON.parse(db.prepare("SELECT reason FROM journal WHERE verb = 'focus.lapse'").get().reason).why, why, kind);
  }
});

test('an extension into something already under way at until is refused at until, and the clock does not go on into it', async () => {
  const { takeTime } = await import('../../src/time-off.js');
  const ways = {
    event: (db, deps, until) => db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES ('e', 'Dentist', ?, ?, 1)").run(until - 10 * MIN, until + H),
    'time off': (db, deps, until) => takeTime(db, T0 + 5 * MIN, deps, { minutes: 75, from: until - 15 * MIN, force: true }, { actor: 'user' }),
    pin: (db, deps, until) => db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq, locked) VALUES ('p', 'b', ?, ?, 99, 1)").run(until - 15 * MIN, until + H),
    bedtime: (db) => writeProfile(db, { values: { 'sleep.bedtime_minute': 18 * 60 } }, { now: 1 }),
  };
  for (const [name, put] of Object.entries(ways)) {
    for (const verb of ['extend', 'tick']) {
      const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }, { id: 'b', duration_minutes: 60 }] });
      // Bedtime at 18:00: a session from 17:30 to 18:30, started anyway.
      const start = name === 'bedtime' ? T0 + 7 * H + 30 * MIN : T0;
      const { session } = startSession(db, start, deps, { taskId: 'a', minutes: 60, force: name === 'bedtime' });
      put(db, deps, session.until);
      replan(db, 'test', start + 5 * MIN, deps, { inputsChanged: true });
      if (verb === 'extend') {
        const out = extendSession(db, start + 10 * MIN, deps, { minutes: 30 });
        assert.equal(out.ok, false, name);
        assert.equal(out.stop.at, session.until, name);
        assert.equal(out.stop.kind, { event: 'event', 'time off': 'event', pin: 'pin', bedtime: 'sleep' }[name], name);
        assert.equal(out.largest, null, name);
      } else {
        assert.equal(advanceSessions(db, session.until + MIN, deps), 'lapsed', name);
        assert.equal(JSON.parse(db.prepare("SELECT reason FROM journal WHERE verb = 'focus.lapse'").get().reason).why, 'stop', name);
      }
    }
  }
});

test('undo of Reset My Day after a session gives the plan before back, or is refused; it never says it took back what it did not', async () => {
  const { resetMyDay } = await import('../../src/reset.js');
  const { UndoError } = await import('../../src/undo.js');
  const ahead = (db, now) => allBlocks(db).filter((b) => b.end_ts > now).map((b) => `${b.task_id}|${b.start_ts}|${b.end_ts}`).sort();
  for (const then of ['start and stop', 'start and keep', 'nothing']) {
    const { db, deps } = setup({ tasks: [{ id: 'report', duration_minutes: 120 }, { id: 'review', duration_minutes: 180 }, { id: 'x', duration_minutes: 60 }] });
    const before = ahead(db, T0 + 20 * MIN);
    const reset = resetMyDay(db, T0 + 20 * MIN, deps);
    assert.ok(reset.journal, then);
    const last = db.prepare('SELECT task_id FROM schedule_blocks ORDER BY start_ts DESC LIMIT 1').get().task_id;
    if (then !== 'nothing') startSession(db, T0 + 21 * MIN, deps, { taskId: last, minutes: 30 });
    if (then === 'start and stop') changeSession(db, T0 + 22 * MIN, deps, 'stop');
    const now = T0 + 23 * MIN;
    const just = ahead(db, now);
    try {
      const out = undo(db, reset.journal.id, now, deps);
      const after = ahead(db, now);
      const back = JSON.stringify(after) === JSON.stringify(before.filter((k) => Number(k.split('|')[2]) > now));
      assert.ok(back || (JSON.stringify(after) !== JSON.stringify(just) && out.notes.some((x) => /new time/.test(x))), `${then}: took back, and nothing changed`);
    } catch (e) {
      assert.ok(e instanceof UndoError && e.code === 'moved_on' && /Nothing was changed/.test(e.message), then);
      assert.deepEqual(ahead(db, now), just, then);
    }
  }
});

test('an interrupted, stopped, switched or released task rests: none of its blocks starts before rest_until (both day shapes); a resume lifts it', () => {
  for (const off of [false, true]) {
    for (const how of ['interrupt', 'stop', 'switch', 'release']) {
      const name = `${off ? 'off' : 'on'} ${how}`;
      const world = setup({ tasks: [{ id: 'a', duration_minutes: 90 }, { id: 'b', duration_minutes: 30 }] });
      if (off) shapeOff(world);
      const { db, deps } = world;
      const { session } = startSession(db, T0, deps, { taskId: 'a', minutes: 90 });
      let now = T0 + 20 * MIN;
      if (how === 'switch') startSession(db, now, deps, { taskId: 'b' });
      else if (how === 'release') {
        changeSession(db, now, deps, 'pause');
        now = T0 + 36 * MIN;
        assert.equal(db.transaction(() => advanceSessions(db, now, deps))(), 'released', name);
      } else changeSession(db, now, deps, how);
      assert.deepEqual(sessionsForPlan(db, now).rested, { a: session.until }, name);
      assert.deepEqual(blocksOf(db, 'a').filter((b) => b.start_ts >= now && b.start_ts < session.until), [], name);
      if (how === 'interrupt' || how === 'release') {
        changeSession(db, now + MIN, deps, 'resume');
        assert.deepEqual(sessionsForPlan(db, now + MIN).rested, {}, `${name}: resumed`);
      }
    }
  }
});

test('a session on a task with its own pin: never two blocks at once, the pin is never rewritten, and undo gives everything back', () => {
  const overlapping = (blocks) => blocks.some((x, i) => blocks.some((y, j) => i < j && x.start_ts < y.end_ts && y.start_ts < x.end_ts));
  for (const [name, pin, minutes] of [['a later pin inside the span', [T0 + H, T0 + 2 * H], 90], ['a pin covering now', [T0, T0 + 2 * H], 30]]) {
    const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 300 }, { id: 'b', duration_minutes: 60 }] });
    db.prepare('DELETE FROM schedule_blocks').run();
    db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq, locked) VALUES ('pin', 'a', ?, ?, 99, 1)").run(...pin);
    replan(db, 'test', T0 - 30 * MIN, deps, { inputsChanged: true });
    const before = allBlocks(db);
    const { session, journal } = startSession(db, T0 + 30 * MIN, deps, { taskId: 'a', minutes });
    const now = blocksOf(db, 'a').filter((b) => b.end_ts > T0 + 30 * MIN);
    assert.ok(!overlapping(now), `${name}: ${JSON.stringify(now)}`);
    assert.deepEqual(db.prepare("SELECT start_ts, end_ts, locked FROM schedule_blocks WHERE id = 'pin'").get(), { start_ts: pin[0], end_ts: pin[1], locked: 1 }, name);
    // The session's time is held: its task's blocks cover from now to until.
    let at = T0 + 30 * MIN;
    for (const b of now.sort((x, y) => x.start_ts - y.start_ts)) if (b.start_ts <= at && b.end_ts > at) at = b.end_ts;
    assert.ok(at >= session.until, `${name}: held to ${new Date(at).toISOString()}`);
    undo(db, journal.id, T0 + 31 * MIN, deps);
    assert.deepEqual(allBlocks(db), before, name);
  }
});

test('deleting a task whose session runs ends the session first, with a line; an undo of the delete never brings back a running session', async () => {
  const { actOn } = await import('../../src/scheduler.js');
  /** As DELETE /api/tasks/:id does it: the session closed, then the delete as one act. */
  const remove = (db, deps, now, id) => db.transaction(() => {
    closeFor(db, now, id, { deps, how: 'deleted' });
    return actOn(db, { actor: 'user', verb: 'task.delete', summary: 'deleted', entity: { type: 'task', id } }, () => db.prepare('DELETE FROM tasks WHERE id = ?').run(id), { makeId: deps.makeId, now: () => now });
  })();
  {
    const { db, deps } = two();
    startSession(db, T0, deps, { taskId: 'report', minutes: 60 });
    const { journal } = remove(db, deps, T0 + 10 * MIN, 'report');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM journal WHERE verb = 'focus.close'").get().n, 1);
    undo(db, journal.id, T0 + 3 * H, deps);
    assert.equal(currentSession(db, T0 + 3 * H), null, 'no session runs again');
    assert.equal(db.transaction(() => advanceSessions(db, T0 + 3 * H + MIN, deps))(), null);
    assert.equal(task(db, 'report').done_minutes, 10, 'the ten minutes run before the delete, nothing after');
  }
  {
    const { db, deps } = two();
    startSession(db, T0, deps, { taskId: 'report', minutes: 60 });
    const { journal } = remove(db, deps, T0 + 10 * MIN, 'report');
    startSession(db, T0 + 11 * MIN, deps, { taskId: 'review', minutes: 30 });
    undo(db, journal.id, T0 + 12 * MIN, deps);
    assert.equal(currentSession(db, T0 + 12 * MIN).task_id, 'review');
    assert.equal(task(db, 'report').status, 'todo');
  }
});

test('a stopped or switched task does not rest past the latest start that still meets its hard date', () => {
  for (const off of [true, false]) {
    for (const how of ['stop', 'switch', 'interrupt']) {
      const name = `${off ? 'off' : 'on'} ${how}`;
      const world = setup({ tasks: [{ id: 'due', duration_minutes: 90, deadline_ts: T0 + 2 * H, deadline_kind: 'hard', priority: 'high' }, { id: 'b', duration_minutes: 60 }] });
      if (off) shapeOff(world);
      const { db, deps } = world;
      const { session } = startSession(db, T0, deps, { taskId: 'due', minutes: 120, force: true });
      const out = how === 'switch' ? startSession(db, T0 + 20 * MIN, deps, { taskId: 'b' }) : changeSession(db, T0 + 20 * MIN, deps, how);
      const row = sessions(db).find((s) => s.id === session.id);
      assert.ok(row.rest_until === null || row.rest_until <= T0 + 50 * MIN, `${name}: rests until ${row.rest_until && new Date(row.rest_until).toISOString()}`);
      // Day shape off, seventy minutes fit before the date: a stop or an interruption leaves nothing
      // short. On, the break after a session may cost it, whatever the rest, and a switch's new session
      // takes time of its own: then the reply names it.
      const missed = readPlanIssues(db).some((i) => i.task_id === 'due');
      if (off && how !== 'switch') assert.equal(missed, false, name);
      assert.deepEqual(out.consequences.short.map((x) => x.task_id), missed ? ['due'] : [], name);
    }
  }
  // A task with no date, or a date the rest does not touch, rests the whole time.
  const { db, deps } = two();
  const { session } = startSession(db, T0, deps, { taskId: 'report', minutes: 90 });
  changeSession(db, T0 + 20 * MIN, deps, 'stop');
  assert.equal(sessions(db)[0].rest_until, session.until);
});

const restOf = (db, taskId) => db.prepare('SELECT rest_until FROM focus_sessions WHERE task_id = ? ORDER BY started_at LIMIT 1').get(taskId).rest_until;

test('switched at 1 PM from a task due at 5 PM with two hours left to a two-hour session: the first task rests until 3 PM at most, and the plan meets its date', () => {
  // Work hours end at 5 PM here: the date is 5 PM, the switch at 1 PM, the new session until 3 PM.
  const world = setup({ tasks: [{ id: 'due', duration_minutes: 180, deadline_ts: T0 + 7 * H, deadline_kind: 'hard', priority: 'high' }, { id: 'b', duration_minutes: 600 }] });
  shapeOff(world);
  const { db, deps } = world;
  startSession(db, T0 + 2 * H, deps, { taskId: 'due', minutes: 120, force: true });
  const out = startSession(db, T0 + 3 * H, deps, { taskId: 'b', minutes: 120, force: true });
  assert.equal(out.session.until, T0 + 5 * H);
  const rest = restOf(db, 'due');
  assert.ok(rest === null || rest <= T0 + 5 * H, `rests until ${rest && new Date(rest).toISOString()}`);
  assert.equal(readPlanIssues(db).some((i) => i.task_id === 'due'), false, 'the date is met');
});

test('switched away with nothing due: the rest is the time it had held, as before', () => {
  const { db, deps } = two();
  const { session } = startSession(db, T0, deps, { taskId: 'report', minutes: 90 });
  startSession(db, T0 + 20 * MIN, deps, { taskId: 'review', minutes: 60 });
  assert.equal(restOf(db, 'report'), session.until);
});

test('switched when no rest can meet the date: it does not rest', () => {
  // 'due' has 150 minutes and four hours, beside other work due then; a session on another task holds
  // the next two hours, so the date is missed with or without a rest. Judged as if that time were
  // free, it would have rested until the end of the time it had held.
  const { db, deps } = setup({ tasks: [
    { id: 'due', duration_minutes: 150, deadline_ts: T0 + 4 * H, deadline_kind: 'hard' }, { id: 'b', duration_minutes: 600 },
    { id: 'o0', duration_minutes: 90, deadline_ts: T0 + 4 * H }, { id: 'o1', duration_minutes: 30 },
  ] });
  startSession(db, T0, deps, { taskId: 'due', minutes: 60, force: true });
  startSession(db, T0 + 5 * MIN, deps, { taskId: 'b', minutes: 120 });
  assert.equal(restOf(db, 'due'), null);
});

test('"I kept working" is refused once another session ran after the lapse: the same minutes are never counted twice', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }, { id: 'b', duration_minutes: 600 }] });
  writeProfile(db, { values: { 'focus.auto_continue': false } }, { now: 1 });
  const { session } = startSession(db, T0, deps, { taskId: 'a', minutes: 30 });
  assert.equal(db.transaction(() => advanceSessions(db, session.until + 5 * MIN, deps))(), 'lapsed');
  startSession(db, session.until + 5 * MIN, deps, { taskId: 'b', minutes: 60 });
  changeSession(db, session.until + 60 * MIN, deps, 'stop');
  refused(() => startSession(db, session.until + 66 * MIN, deps, { taskId: 'a', since: session.id }), 'invalid');
  const counted = db.prepare('SELECT SUM(done_minutes) AS n FROM tasks').get().n;
  assert.ok(counted <= 30 + 66, `${counted} minutes counted in 96 minutes of clock`);
});

test('until is on the quarter hour, rounded up, at a start and at a resume off the grid', () => {
  const Q = 15 * MIN;
  const off = T0 + 7 * MIN + 23456;
  for (const opts of [{}, { minutes: 45 }]) {
    const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }] });
    db.prepare('DELETE FROM schedule_blocks').run();
    const { session } = startSession(db, off, deps, { taskId: 'a', ...opts });
    assert.equal(session.until % Q, 0, JSON.stringify(opts));
    assert.ok(session.until >= off + (opts.minutes ?? 15) * MIN, JSON.stringify(opts));
    changeSession(db, off + 5 * MIN, deps, 'interrupt');
    const back = changeSession(db, off + 30 * MIN + 1234, deps, 'resume');
    assert.equal(back.session.until % Q, 0, `${JSON.stringify(opts)}: resume`);
  }
});

test('a session records no block: block_id stays empty after its block is cut (nothing reads it)', () => {
  const { db, deps } = two();
  startSession(db, T0, deps, { taskId: 'report', minutes: 90 });
  changeSession(db, T0 + 30 * MIN, deps, 'stop');
  assert.deepEqual(sessions(db).map((s) => s.block_id), [null]);
});

test('when the plan cannot be made, pause, stop and done still stand: the stored plan is answered and the tick plans again', () => {
  const { db, deps } = two();
  startSession(db, T0, deps, { taskId: 'report', minutes: 90 });
  const stored = readPlan(db).planId;
  const broken = { ...deps, refreshSeries: () => { throw new Error('planner down'); } };
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    const paused = changeSession(db, T0 + 10 * MIN, broken, 'pause');
    assert.equal(paused.session.state, 'paused');
    assert.equal(paused.schedule.planId, stored, 'the stored plan, as it was');
    assert.equal(db.prepare("SELECT value FROM kv WHERE key = 'plan_dirty'").get()?.value, '1');
    changeSession(db, T0 + 12 * MIN, broken, 'resume');
    const stopped = changeSession(db, T0 + 20 * MIN, broken, 'stop');
    assert.equal(stopped.ended.ended_how, 'stopped');
    startSession(db, T0 + 30 * MIN, deps, { taskId: 'review' });
    const done = changeSession(db, T0 + 50 * MIN, broken, 'complete');
    assert.equal(done.task.status, 'done');
    assert.deepEqual(lines(db).filter((l) => l.verb.startsWith('focus.')).map((l) => l.verb), ['focus.start', 'focus.pause', 'focus.resume', 'focus.stop', 'focus.start', 'focus.complete']);
  } finally {
    console.warn = warn;
  }
  assert.ok(warned.length >= 4 && warned.every((w) => /plan after focus\.\w+ failed/.test(w)), warned.join('; '));
});

test('when the plan cannot be made at a stop, a task with a hard date does not rest, and the stop stands', () => {
  const { db, deps } = setup({ tasks: [{ id: 'due', duration_minutes: 90, deadline_ts: T0 + 6 * H, deadline_kind: 'hard', priority: 'high' }] });
  startSession(db, T0, deps, { taskId: 'due', minutes: 60 });
  const broken = { ...deps, getSettings: () => { throw new Error('settings unreadable'); } };
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    const out = changeSession(db, T0 + 20 * MIN, broken, 'stop');
    assert.equal(out.ended.ended_how, 'stopped');
  } finally {
    console.warn = warn;
  }
  assert.equal(sessions(db)[0].rest_until, null);
  assert.deepEqual(warned.map((w) => w.split(':')[0]), ['plan for the rest failed', 'plan after focus.stop failed']);
});

/** Run `fn` with console.warn recorded. → [fn's value, the lines warned] */
function quietly(fn) {
  const warn = console.warn;
  const warned = [];
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    return [fn(), warned];
  } finally {
    console.warn = warn;
  }
}

test('at until with a planner that throws, the session ends at its until, the line says unjudged, and the pass does not throw', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }] });
  const { session } = startSession(db, T0, deps, { taskId: 'a', minutes: 60 });
  const broken = { ...deps, getSettings: () => { throw new Error('planner down'); } };
  const [did, warned] = quietly(() => db.transaction(() => advanceSessions(db, session.until + MIN, broken))());
  assert.equal(did, 'lapsed');
  const row = sessions(db)[0];
  assert.deepEqual([row.state, row.ended_how, row.ended_at], ['ended', 'lapsed', session.until]);
  assert.equal(task(db, 'a').done_minutes, 60, 'counted to until');
  const line = db.prepare("SELECT * FROM journal WHERE verb = 'focus.lapse'").get();
  assert.deepEqual([JSON.parse(line.reason).why, line.actor, line.policy], ['unjudged', 'system', 'session.close']);
  assert.ok(warned.some((w) => /^going on could not be judged: planner down/.test(w)), warned.join('; '));
  assert.equal(db.prepare("SELECT value FROM kv WHERE key = 'plan_dirty'").get()?.value, '1', 'the tick plans again');
  assert.equal(quietly(() => db.transaction(() => advanceSessions(db, session.until + MIN, broken))())[0], null, 'a second pass does nothing');
});

test('a minute after until with a planner that throws, Pause answers as after any lapse, never with the planner\'s error', () => {
  for (const verb of ['pause']) {
    const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 600 }] });
    const { session } = startSession(db, T0, deps, { taskId: 'a', minutes: 60 });
    const broken = { ...deps, getSettings: () => { throw new Error('planner down'); } };
    quietly(() => refused(() => changeSession(db, session.until + MIN, broken, verb), 'no_session'));
    // The refusal rolls its call back; the tick's pass ends the session at its until.
    assert.equal(quietly(() => db.transaction(() => advanceSessions(db, session.until + MIN, broken))())[0], 'lapsed', verb);
    assert.deepEqual([sessions(db)[0].ended_how, sessions(db)[0].ended_at], ['lapsed', session.until], verb);
    assert.equal(task(db, 'a').done_minutes, 60, verb);
  }
});

test('Done or Stop on a session that ended at its time in the last hour: Done marks the task done, Stop says when it ended; later, nothing is running', () => {
  for (const verb of ['stop', 'complete']) {
    const { db, deps } = setup({ tasks: [{ id: 'a', title: 'Report', duration_minutes: 600 }] });
    const { session } = startSession(db, T0, deps, { taskId: 'a', minutes: 60 });
    const broken = { ...deps, getSettings: () => { throw new Error('planner down'); } };
    const out = quietly(() => changeSession(db, session.until + MIN, broken, verb))[0];
    assert.deepEqual([out.already_ended, out.session, out.ended.id, out.ended.ended_how], [true, null, session.id, 'lapsed'], verb);
    assert.equal(task(db, 'a').status, verb === 'complete' ? 'done' : 'todo', verb);
    assert.equal(out.said, verb === 'complete' ? 'It already ended at 11 AM. ‘Report’ is marked done.' : 'It already ended at 11 AM.', verb);
    assert.equal(task(db, 'a').done_minutes, 60, verb);
    if (verb === 'complete') {
      assert.equal(out.journal.undoable, true);
      undo(db, out.journal.id, session.until + 2 * MIN, deps);
      assert.equal(task(db, 'a').status, 'todo');
    }
    // Another session's id, or more than an hour after: nothing is running.
    refused(() => changeSession(db, session.until + 2 * MIN, deps, verb, { sessionId: 'other' }), 'no_session');
    refused(() => changeSession(db, session.until + 61 * MIN, deps, verb), 'no_session');
  }
  // Done on a task closed since: said, nothing more.
  const { db, deps } = setup({ tasks: [{ id: 'a', title: 'Report', duration_minutes: 600 }] });
  const { session } = startSession(db, T0, deps, { taskId: 'a', minutes: 60 });
  const broken = { ...deps, getSettings: () => { throw new Error('planner down'); } };
  quietly(() => db.transaction(() => advanceSessions(db, session.until + MIN, broken))());
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'a'").run();
  assert.deepEqual([changeSession(db, session.until + 2 * MIN, deps, 'complete').journal, changeSession(db, session.until + 2 * MIN, deps, 'complete').said], [null, 'It already ended at 11 AM.']);
});

test('the first tick after a long outage: a session lapses at until, a pause is released at fifteen minutes in, and a second tick does nothing', () => {
  // Running, until three hours ago: it ended at until, counted to until, not to now.
  {
    const { db, deps } = two();
    const { session } = startSession(db, T0, deps, { taskId: 'report', minutes: 60 });
    const late = session.until + 3 * H;
    assert.equal(db.transaction(() => advanceSessions(db, late, deps))(), 'lapsed');
    const row = sessions(db)[0];
    assert.deepEqual([row.state, row.ended_how, row.ended_at, row.counted_minutes], ['ended', 'lapsed', session.until, (session.until - T0) / MIN]);
    assert.equal(task(db, 'report').done_minutes, (session.until - T0) / MIN);
    assert.equal(JSON.parse(db.prepare("SELECT reason FROM journal WHERE verb = 'focus.lapse'").get().reason).why, 'late');
    const lines = db.prepare('SELECT COUNT(*) AS n FROM journal').get().n;
    assert.equal(db.transaction(() => advanceSessions(db, late, deps))(), null);
    assert.equal(db.transaction(() => advanceSessions(db, late + H, deps))(), null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, lines);
  }
  // Paused twenty minutes in, the tick five hours later (the same day): released as of fifteen
  // minutes into the pause, the interruption begun at the pause, and no minute counted for the pause.
  {
    const { db, deps } = two();
    const { session } = startSession(db, T0, deps, { taskId: 'report', minutes: 120 });
    const pausedAt = T0 + 20 * MIN;
    changeSession(db, pausedAt, deps, 'pause');
    const minutes = task(db, 'report').done_minutes;
    const late = pausedAt + 5 * H;
    assert.equal(db.transaction(() => advanceSessions(db, late, deps))(), 'released');
    const row = sessions(db)[0];
    assert.deepEqual([row.state, row.pause_kind, row.paused_at, row.until, row.held_left_ms], ['paused', 'interruption', pausedAt, null, session.until - pausedAt]);
    assert.deepEqual([task(db, 'report').done_minutes, task(db, 'report').done_at, row.counted_minutes], [minutes, pausedAt + 15 * MIN, 20]);
    const lines = db.prepare('SELECT COUNT(*) AS n FROM journal').get().n;
    assert.equal(db.transaction(() => advanceSessions(db, late, deps))(), null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, lines);
  }
});

test('undo of a start at once gives back a later pin of its task that the session\'s minutes shortened', () => {
  // 'a' needs 150 minutes, all of it pinned tomorrow. A session of an hour now leaves 90 for the pin:
  // the plan shortens it. Undone at once, the pin is as the owner set it, and so is the rest.
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 150 }, { id: 'b', duration_minutes: 60 }] });
  db.prepare('DELETE FROM schedule_blocks').run();
  db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq, locked) VALUES ('pin', 'a', ?, ?, 0, 1)").run(T0 + 24 * H, T0 + 24 * H + 150 * MIN);
  replan(db, 'test', T0, deps, { inputsChanged: true });
  const before = allBlocks(db);
  const { journal } = startSession(db, T0, deps, { taskId: 'a', minutes: 60 });
  assert.equal(db.prepare("SELECT end_ts FROM schedule_blocks WHERE id = 'pin'").get().end_ts, T0 + 24 * H + 90 * MIN, 'the plan shortens the pin');
  const out = undo(db, journal.id, T0, deps);
  assert.deepEqual(allBlocks(db), before);
  assert.deepEqual(out.notes, []);
  assert.deepEqual(sessions(db), []);
});

test('a stop whose replan fails: the next plan that is stored is linked from the stop\'s line, and "Why here" names the stop', () => {
  const { db, deps } = two();
  startSession(db, T0, deps, { taskId: 'report', minutes: 90 });
  const broken = { ...deps, refreshSeries: () => { throw new Error('planner down'); } };
  const [stopped] = quietly(() => changeSession(db, T0 + 20 * MIN, broken, 'stop'));
  assert.equal(getLine(db, stopped.journal.id).plan_id, null);
  assert.equal(replanIfDue(db, T0 + 21 * MIN, deps), 'retry');
  const plan = readPlan(db);
  assert.equal(getLine(db, stopped.journal.id).plan_id, plan.planId);
  const moved = db.prepare('SELECT id FROM schedule_blocks WHERE plan_id = ?').get(plan.planId);
  assert.equal(explainBlock(db, T0 + 21 * MIN, deps, moved.id).placed.journal_id, stopped.journal.id);
});

test('a line owed a plan is linked only to the tick\'s repair: a plan another change stored first is not its', () => {
  const { db, deps } = two();
  startSession(db, T0, deps, { taskId: 'report', minutes: 90 });
  const broken = { ...deps, refreshSeries: () => { throw new Error('planner down'); } };
  const [stopped] = quietly(() => changeSession(db, T0 + 10 * MIN, broken, 'stop'));
  // Before the tick, another change plans again (its own replan, its own line).
  replan(db, 'task.changed', T0 + 11 * MIN, deps, { inputsChanged: true });
  assert.equal(getLine(db, stopped.journal.id).plan_id, null, 'the plan of another change is not the stop\'s');
  assert.equal(db.prepare("SELECT value FROM kv WHERE key = 'plan_owed'").get(), undefined, 'and the line is no longer owed');
  assert.equal(replanIfDue(db, T0 + 12 * MIN, deps), null, 'nothing is left to repair');
});

test('two acts whose replans fail are both linked to the one plan that follows', () => {
  const { db, deps } = two();
  startSession(db, T0, deps, { taskId: 'report', minutes: 90 });
  const broken = { ...deps, refreshSeries: () => { throw new Error('planner down'); } };
  const [paused] = quietly(() => changeSession(db, T0 + 10 * MIN, broken, 'pause'));
  const [stopped] = quietly(() => changeSession(db, T0 + 12 * MIN, broken, 'stop'));
  replanIfDue(db, T0 + 13 * MIN, deps);
  const { planId } = readPlan(db);
  assert.deepEqual([getLine(db, paused.journal.id).plan_id, getLine(db, stopped.journal.id).plan_id], [planId, planId]);
  assert.equal(db.prepare("SELECT value FROM kv WHERE key = 'plan_owed'").get(), undefined);
});
