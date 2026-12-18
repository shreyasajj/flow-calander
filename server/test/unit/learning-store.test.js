process.env.TZ = 'UTC'; // These examples are written on the UTC clock.
// Unit: the day's working-out of what is learned (docs/superpowers/plans/2026-12-18-phase-11.md, Task 3)
// on an in-memory database, with the real session calls and the test's own clock. Finished work
// teaches only from the next owner's day; one line of Flow's own says what changed and why; nothing is
// planned or moved; the switch stops it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, planBefore } from '../../src/scheduler.js';
import { writeProfile } from '../../src/profile.js';
import { undo, UndoError } from '../../src/undo.js';
import { installGuard } from '../../src/autonomy.js';
import { GUARDS } from '../../src/journal.js';
import { startSession, changeSession, advanceSessions } from '../../src/focus-sessions.js';
import { learnIfDue, readLearned, readObservations, marginsFor, readLearning, resetLearned, LearningError } from '../../src/learning-store.js';
import { profileValues } from '../../src/profile.js';
import { readBriefing } from '../../src/today.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 7 December 2026, 09:00 UTC; the owner's day starts at 04:00. */
const MONDAY = Date.UTC(2026, 11, 7, 9);
const nextMorning = (t) => Date.UTC(new Date(t).getUTCFullYear(), new Date(t).getUTCMonth(), new Date(t).getUTCDate() + 1, 4, 1);

let n = 0;
const uid = () => `id${String(++n).padStart(5, '0')}`;
function setup() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: false } }, { now: 0 });
  const deps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: uid, emit: () => {}, actor: 'user' };
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p1', 'Flow app', 1), ('p2', 'Shed', 2)").run();
  replan(db, 'test', MONDAY - H, deps, { inputsChanged: true });
  return { db, deps };
}
/** A task of the project (and kind) given: an hour, made at `at`. */
function taskOf(db, id, { project = 'p1', context = null, minutes = 60, deadline = null } = {}) {
  db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, project_id, context, deadline_ts, deadline_kind, created_at, updated_at, version)
    VALUES (?, ?, 'work', ?, 15, ?, ?, ?, 'soft', 1, 1, 1)`).run(id, `Task ${id}`, minutes, project, context, deadline);
  return id;
}
/** Start a task at `at`, run it `ran` minutes, then mark it done. */
function finish(db, deps, id, at, ran) {
  startSession(db, at, deps, { taskId: id, minutes: Math.ceil((ran + 15) / 15) * 15, force: true });
  changeSession(db, at + ran * MIN, deps, 'complete');
}
/** Five tasks of `project` (each 60 minutes) finished on Monday, each run `ran` minutes. */
function five(db, deps, { project = 'p1', context = null, ran = 96, prefix = 'a', day = MONDAY } = {}) {
  for (let i = 0; i < 5; i++) finish(db, deps, taskOf(db, `${prefix}${i}`, { project, context }), day + i * 100 * MIN, ran);
}
const learned = (db) => db.prepare('SELECT scope, key, percent, observed, median_x100, previous, changed_at FROM learned ORDER BY scope, key').all();
const lines = (db) => db.prepare("SELECT * FROM journal WHERE verb LIKE 'learning.%' ORDER BY rowid").all();
const plans = (db) => db.prepare('SELECT COUNT(*) AS n FROM plans').get().n;
const blocks = (db) => db.prepare('SELECT id, task_id, start_ts, end_ts, locked FROM schedule_blocks ORDER BY id').all();

test('review L1: a rollover moved later after the working-out puts the owner back in the day before; that is not a new day', () => {
  const { db, deps } = setup();
  five(db, deps);
  const morning = nextMorning(MONDAY);
  assert.equal(learnIfDue(db, morning, deps).day, '2026-12-08');
  // At 05:00 the owner moves the day's start to noon: Tuesday 05:00 is now in Monday's day.
  writeProfile(db, { values: { 'day.rollover_minute': 720 } }, { now: morning + H });
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  assert.equal(learnIfDue(db, morning + H, deps), null, 'no second working-out the same real day');
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before);
  assert.equal(learnIfDue(db, Date.UTC(2026, 11, 8, 12, 1), deps), null, 'Tuesday from noon is the day already worked out');
  assert.equal(learnIfDue(db, Date.UTC(2026, 11, 9, 12, 1), deps).day, '2026-12-09');
});

test('five finished tasks that took 1.6 times: nothing today; at the next day\'s first tick, 50, one line of the system\'s with the evidence', () => {
  const { db, deps } = setup();
  five(db, deps);
  const evening = MONDAY + 12 * H;
  learnIfDue(db, evening, deps);
  assert.deepEqual(learned(db), [], 'nothing finished today teaches anything today');
  assert.equal(db.prepare("SELECT value FROM kv WHERE key = 'learning_day'").get().value, '2026-12-07');
  const morning = nextMorning(MONDAY);
  learnIfDue(db, morning, deps);
  assert.deepEqual(learned(db), [{ scope: 'project', key: 'p1', percent: 50, observed: 5, median_x100: 160, previous: 0, changed_at: morning }]);
  const [line] = lines(db);
  assert.deepEqual([line.actor, line.policy, line.verb, line.kind, line.undoable, line.why_not, line.entity_type, line.entity_id], ['system', 'learning.adjust', 'learning.adjust', 'action', 0, 'learned', 'project', 'p1']);
  assert.equal(line.summary, 'More time before a date for ‘Flow app’: its last 5 finished tasks took about 1.6 times their estimates.');
  assert.deepEqual(JSON.parse(line.reason), { day: '2026-12-08', changes: [{ scope: 'project', key: 'p1', name: 'Flow app', from: 0, to: 50, observed: 5, median_x100: 160 }] });
  assert.equal(lines(db).length, 1);
});

test('work finished after the rollover, before the day\'s first tick, waits for the next day (rule 7)', () => {
  const { db, deps } = setup();
  for (let i = 0; i < 4; i++) finish(db, deps, taskOf(db, `a${i}`), MONDAY + i * 100 * MIN, 96);
  // The fifth is marked done at 04:00:30 on Tuesday, half a minute into the owner's day, before its first tick.
  const morning = nextMorning(MONDAY);
  finish(db, deps, taskOf(db, 'a4'), morning - 30 * 1000 - 96 * MIN, 96);
  assert.equal(db.prepare("SELECT completed_at FROM tasks WHERE id = 'a4'").get().completed_at, morning - 30 * 1000);
  learnIfDue(db, morning, deps);
  assert.deepEqual(learned(db), [], 'four finished before the day are no evidence');
  const next = nextMorning(morning);
  learnIfDue(db, next, deps);
  assert.deepEqual(learned(db), [{ scope: 'project', key: 'p1', percent: 50, observed: 5, median_x100: 160, previous: 0, changed_at: next }]);
});

test('a second tick that day reads only', () => {
  const { db, deps } = setup();
  five(db, deps);
  const morning = nextMorning(MONDAY);
  learnIfDue(db, morning, deps);
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  // More finished work later that day, then another tick: nothing is written.
  finish(db, deps, taskOf(db, 'late'), morning + 6 * H, 200);
  const settled = db.prepare('SELECT total_changes() AS n').get().n;
  assert.ok(settled > before);
  learnIfDue(db, morning + 10 * H, deps);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, settled, 'the second tick only read');
  assert.equal(lines(db).length, 1);
});

test('the sixth, an extreme, changes nothing the next morning', () => {
  const { db, deps } = setup();
  five(db, deps);
  learnIfDue(db, nextMorning(MONDAY), deps);
  finish(db, deps, taskOf(db, 'huge'), MONDAY + DAY + 2 * H, 600);
  learnIfDue(db, nextMorning(MONDAY + DAY), deps);
  assert.deepEqual(learned(db).map((r) => [r.percent, r.observed]), [[50, 5]], 'a row whose percent does not change is not written: its figures stay those of the day it was set');
  assert.equal(lines(db).length, 1);
});

test('a task ticked done with no session, one reported by hand, one abandoned, one that lapsed after going on by itself: none counts', () => {
  const { db, deps } = setup();
  // Four that count, and four that do not.
  for (let i = 0; i < 4; i++) finish(db, deps, taskOf(db, `c${i}`), MONDAY + i * 100 * MIN, 96);
  const done = (id, at) => db.prepare("UPDATE tasks SET status = 'done', completed_at = ?, version = version + 1 WHERE id = ?").run(at, id);
  done(taskOf(db, 'ticked'), MONDAY + 7 * H);
  const hand = taskOf(db, 'hand');
  finish(db, deps, hand, MONDAY + 8 * H, 96);
  db.prepare("UPDATE tasks SET done_minutes = done_minutes + 20 WHERE id = 'hand'").run();
  const dropped = taskOf(db, 'dropped');
  startSession(db, MONDAY + 10 * H, deps, { taskId: dropped, minutes: 120, force: true });
  changeSession(db, MONDAY + 10 * H + 96 * MIN, deps, 'abandon');
  done(dropped, MONDAY + 12 * H);
  // Started for 30 minutes; it goes on by itself, then lapses with going on switched off; Done after.
  const left = taskOf(db, 'left');
  const at = MONDAY + 13 * H;
  startSession(db, at, deps, { taskId: left, minutes: 30, force: true });
  assert.equal(advanceSessions(db, at + 30 * MIN, deps), 'continued');
  writeProfile(db, { values: { 'focus.auto_continue': false } }, { now: at });
  assert.equal(advanceSessions(db, at + 60 * MIN, deps), 'lapsed');
  changeSession(db, at + 65 * MIN, deps, 'complete');
  assert.equal(db.prepare("SELECT status FROM tasks WHERE id = 'left'").get().status, 'done');
  const { observations } = readObservations(db, { before: nextMorning(MONDAY) });
  assert.deepEqual(observations.map((o) => o.task_id).sort(), ['c0', 'c1', 'c2', 'c3']);
  learnIfDue(db, nextMorning(MONDAY), deps);
  assert.deepEqual(learned(db), [], 'four are no evidence');
  // An abandoned session is no session of the task, also when nothing was counted in it: abandoned at
  // once, the estimate raised to 90, then done in a second session of 96 minutes, the task counts with
  // the estimate of the session it was done in.
  const again = taskOf(db, 'again');
  const later = nextMorning(MONDAY) + 4 * H;
  startSession(db, later, deps, { taskId: again, minutes: 60, force: true });
  changeSession(db, later + 30 * 1000, deps, 'abandon');
  db.prepare("UPDATE tasks SET duration_minutes = 90 WHERE id = 'again'").run();
  finish(db, deps, again, later + H, 96);
  const counted = readObservations(db, { before: nextMorning(later) }).observations.find((o) => o.task_id === 'again');
  assert.deepEqual([counted.estimate, counted.minutes, counted.ratio_x100], [90, 96, 107]);
});

test('paused and interrupted time is not in the minutes (LR16)', () => {
  const { db, deps } = setup();
  for (let i = 0; i < 5; i++) {
    const id = taskOf(db, `w${i}`);
    const at = MONDAY + i * 2 * H;
    startSession(db, at, deps, { taskId: id, minutes: 120, force: true });
    changeSession(db, at + 30 * MIN, deps, 'pause');
    changeSession(db, at + 40 * MIN, deps, 'resume');
    changeSession(db, at + 50 * MIN, deps, 'interrupt');
    changeSession(db, at + 70 * MIN, deps, 'resume');
    changeSession(db, at + 100 * MIN, deps, 'complete');
  }
  const { observations } = readObservations(db, { before: nextMorning(MONDAY) });
  // 100 minutes of wall clock: 10 paused, 20 interrupted (and a restart buffer of 10 after it), 60 run at most.
  assert.equal(observations.length, 5);
  for (const o of observations) assert.ok(o.minutes <= 60 && o.minutes >= 50, `${o.minutes}`);
  learnIfDue(db, nextMorning(MONDAY), deps);
  assert.deepEqual(learned(db).map((r) => r.percent), [0], 'it held: its row, no margin');
});

test('reopened or deleted, it no longer counts', () => {
  const { db, deps } = setup();
  five(db, deps);
  const before = nextMorning(MONDAY);
  assert.equal(readObservations(db, { before }).observations.length, 5);
  db.prepare("UPDATE tasks SET status = 'todo', completed_at = NULL WHERE id = 'a0'").run();
  db.prepare("DELETE FROM tasks WHERE id = 'a1'").run();
  assert.deepEqual(readObservations(db, { before }).observations.map((o) => o.task_id).sort(), ['a2', 'a3', 'a4']);
  learnIfDue(db, before, deps);
  assert.deepEqual(learned(db), []);
});

test('the switch off: nothing is written but the day; on again, the next morning', () => {
  const { db, deps } = setup();
  installGuard(db, deps);
  try {
    five(db, deps);
    writeProfile(db, { values: { 'learning.enabled': false } }, { now: MONDAY });
    assert.equal(profileValues(db).learning.enabled, false);
    const morning = nextMorning(MONDAY);
    learnIfDue(db, morning, deps);
    assert.deepEqual([learned(db), lines(db)], [[], []]);
    assert.equal(db.prepare("SELECT value FROM kv WHERE key = 'learning_day'").get().value, '2026-12-08');
    writeProfile(db, { values: { 'learning.enabled': true } }, { now: morning + H });
    learnIfDue(db, morning + 2 * H, deps);
    assert.deepEqual(learned(db), [], 'on again: from the next morning');
    learnIfDue(db, nextMorning(morning), deps);
    assert.equal(learned(db)[0].percent, 50);
  } finally {
    GUARDS.length = 0;
  }
});

test('several groups in one night are one line', () => {
  const { db, deps } = setup();
  five(db, deps, { project: 'p1', ran: 96, prefix: 'a' });
  five(db, deps, { project: 'p2', context: 'admin', ran: 110, prefix: 'b', day: MONDAY + 9 * H });
  learnIfDue(db, nextMorning(MONDAY), deps);
  assert.deepEqual(learned(db).map((r) => [r.scope, r.key, r.percent]), [['context', 'admin', 75], ['project', 'p1', 50], ['project', 'p2', 75]]);
  const [line, ...more] = lines(db);
  assert.equal(more.length, 0);
  assert.equal(line.entity_type, null, 'two projects changed: no one entity');
  assert.equal(line.summary, 'More time before a date for ‘Flow app’: its last 5 finished tasks took about 1.6 times their estimates. And 2 more.');
  assert.deepEqual(JSON.parse(line.reason).changes.map((c) => c.key), ['p1', 'p2', 'admin']);
});

/** The terms of the morning's brief and of the week at `at` that speak of what was learned. */
const saidOfLearning = (db, deps, at) => [...readBriefing(db, at, deps, 'morning').lines, ...readBriefing(db, at, deps, 'week').lines].map((l) => l.term).filter((t) => /learn/.test(t));

test('review M1: a rise that does not pass the stated margin is kept as bookkeeping: no line, and the brief and the week say nothing', () => {
  const { db, deps } = setup();
  five(db, deps, { ran: 78 }); // 1.3 times: a step of 25, the stated margin
  const morning = nextMorning(MONDAY);
  learnIfDue(db, morning, deps);
  assert.deepEqual(learned(db), [{ scope: 'project', key: 'p1', percent: 25, observed: 5, median_x100: 130, previous: 0, changed_at: morning }]);
  assert.deepEqual(lines(db), [], 'nothing in force changed');
  assert.deepEqual(saidOfLearning(db, deps, morning + 4 * H), []);
});

test('review L5: a fall that leaves the margin in force as it was writes no line, and the brief and the week say nothing', () => {
  const { db, deps } = setup();
  writeProfile(db, { values: { 'obligation.margin_percent': 0 } }, { now: MONDAY });
  five(db, deps, { ran: 78 });
  const morning = nextMorning(MONDAY);
  learnIfDue(db, morning, deps);
  assert.equal(lines(db).length, 1, 'from 0 to 25: in force it changed');
  writeProfile(db, { values: { 'obligation.margin_percent': 25 } }, { now: morning });
  for (let i = 0; i < 7; i++) finish(db, deps, taskOf(db, `b${i}`), morning + 5 * H + i * 70 * MIN, 60);
  const next = nextMorning(morning);
  learnIfDue(db, next, deps);
  assert.deepEqual(learned(db), [{ scope: 'project', key: 'p1', percent: 0, observed: 12, median_x100: 100, previous: 25, changed_at: next }]);
  assert.equal(lines(db).length, 1, 'from 25 to 0 with 25 stated: no line');
  assert.deepEqual(saidOfLearning(db, deps, next + 4 * H), []);
});

test('a group whose estimates hold gets its row and no line', () => {
  const { db, deps } = setup();
  five(db, deps, { ran: 62 });
  learnIfDue(db, nextMorning(MONDAY), deps);
  assert.deepEqual(learned(db), [{ scope: 'project', key: 'p1', percent: 0, observed: 5, median_x100: 103, previous: null, changed_at: null }]);
  assert.deepEqual(lines(db), []);
});

test('no plan is stored and no block moves (LR3)', () => {
  const { db, deps } = setup();
  taskOf(db, 'dated', { deadline: MONDAY + 3 * DAY, minutes: 240 });
  five(db, deps);
  replan(db, 'test', MONDAY + 20 * H, deps, { inputsChanged: true });
  const [count, stored] = [plans(db), blocks(db)];
  // The day's first tick at noon (the server started late): the plan's first block of the morning
  // has ended unworked, so a working-out that planned again would store another plan.
  learnIfDue(db, nextMorning(MONDAY) + 8 * H, deps);
  assert.equal(learned(db)[0].percent, 50);
  assert.deepEqual([plans(db), blocks(db)], [count, stored]);
});

test('the line is not offered for undo, and says why', () => {
  const { db, deps } = setup();
  five(db, deps);
  learnIfDue(db, nextMorning(MONDAY), deps);
  const [line] = lines(db);
  assert.deepEqual([line.undoable, line.why_not], [0, 'learned']);
  assert.throws(() => undo(db, line.id, nextMorning(MONDAY) + H, { ...deps, actor: 'user' }), (e) => e instanceof UndoError && e.code === 'not_undoable' && e.why === 'learned');
});

test('the margin in force: the stated one, or the larger learned one; the switch off, the stated one', () => {
  const { db, deps } = setup();
  five(db, deps);
  learnIfDue(db, nextMorning(MONDAY), deps);
  const p1 = { project_id: 'p1', context: null };
  assert.equal(marginsFor(db, profileValues(db)).marginFor(p1), 50);
  assert.equal(marginsFor(db, profileValues(db)).of(p1).learned.name, 'Flow app');
  assert.equal(marginsFor(db, profileValues(db)).marginFor({ project_id: 'p2', context: null }), 25);
  writeProfile(db, { values: { 'obligation.margin_percent': 75 } }, { now: MONDAY });
  assert.deepEqual(marginsFor(db, profileValues(db)).of(p1), { percent: 75, learned: null });
  writeProfile(db, { values: { 'obligation.margin_percent': 25, 'learning.enabled': false } }, { now: MONDAY });
  assert.equal(marginsFor(db, profileValues(db)).marginFor(p1), 25);
  assert.deepEqual(readLearned(db).map((r) => [r.key, r.name]), [['p1', 'Flow app']]);
});

// ---------- Task 5: read, and Forget ----------

const owner = { actor: 'user' };
const withP2 = (db, deps) => five(db, deps, { project: 'p2', prefix: 'b', ran: 130 });

test('GET /api/learning\'s answer: what is in force, a project\'s by name and then kinds, with its sentence; nothing else', () => {
  const { db, deps } = setup();
  five(db, deps);
  five(db, deps, { project: null, context: 'admin', prefix: 'c', ran: 90 });
  withP2(db, deps);
  learnIfDue(db, nextMorning(MONDAY), deps);
  const read = readLearning(db);
  assert.deepEqual([read.enabled, read.margin_percent, read.day], [true, 25, '2026-12-08']);
  assert.deepEqual(read.values.map((v) => [v.scope, v.key, v.name, v.percent, v.in_force]), [['project', 'p1', 'Flow app', 50, true], ['project', 'p2', 'Shed', 100, true], ['context', 'admin', 'admin work', 50, true]]);
  assert.equal(read.values[0].said, 'Flow allows 50% more time here: when this was set on Tuesday 8 December, the last 5 finished tasks in ‘Flow app’ had taken about 1.6 times their estimates.');
  assert.deepEqual(Object.keys(read.values[0]).sort(), ['changed_at', 'in_force', 'key', 'median_x100', 'name', 'observed', 'percent', 'previous', 'said', 'scope']);
  writeProfile(db, { values: { 'obligation.margin_percent': 75 } }, { now: MONDAY });
  // Review M2: switched on, a value at or below the stated margin is left out (it is not in force);
  // switched off, every value is listed, none in force.
  assert.deepEqual(readLearning(db).values.map((v) => [v.key, v.in_force]), [['p2', true]], 'at or below the stated margin: not listed');
  writeProfile(db, { values: { 'learning.enabled': false } }, { now: MONDAY });
  assert.deepEqual(readLearning(db).values.map((v) => v.in_force), [false, false, false]);
  db.prepare("DELETE FROM tasks WHERE project_id = 'p2'").run();
  db.prepare("DELETE FROM projects WHERE id = 'p2'").run();
  assert.deepEqual(readLearning(db).values.map((v) => v.key), ['p1', 'admin'], 'a project gone is left out; its row is kept');
  assert.equal(readLearned(db).length, 3);
  assert.deepEqual(readLearning(setup().db), { enabled: true, margin_percent: 25, day: null, values: [] });
});

test('Forget one: its tasks have the stated margin at once, and five new finished tasks are needed', () => {
  const { db, deps } = setup();
  five(db, deps);
  learnIfDue(db, nextMorning(MONDAY), deps);
  const at = nextMorning(MONDAY) + 5 * H;
  const [count, stored] = [plans(db), blocks(db)];
  const out = resetLearned(db, at, { scope: 'project', key: 'p1' }, owner, deps);
  assert.deepEqual([plans(db), blocks(db)], [count, stored], 'no plan is stored by Forget, no block moves');
  assert.equal(out.removed, 1);
  assert.equal(out.journal.summary, 'Cleared what was learned for ‘Flow app’.');
  const [line] = lines(db).filter((l) => l.verb === 'learning.reset');
  assert.deepEqual([line.actor, line.kind, line.undoable, line.entity_type, line.entity_id], ['user', 'action', 1, 'project', 'p1']);
  assert.equal(marginsFor(db, profileValues(db)).marginFor({ project_id: 'p1', context: null }), 25, 'at once');
  assert.deepEqual(readLearning(db).values, []);
  // The next mornings: what was finished before the Forget teaches nothing; four new are not enough, five are.
  learnIfDue(db, nextMorning(at), deps);
  assert.equal(learned(db)[0].percent, 0);
  const wed = nextMorning(at) + 5 * H;
  for (let i = 0; i < 4; i++) finish(db, deps, taskOf(db, `n${i}`), wed + i * 100 * MIN, 96);
  learnIfDue(db, nextMorning(wed), deps);
  assert.equal(learned(db)[0].percent, 0, 'four are not five');
  finish(db, deps, taskOf(db, 'n4'), nextMorning(wed) + 5 * H, 96);
  learnIfDue(db, nextMorning(nextMorning(wed) + 5 * H), deps);
  assert.deepEqual([learned(db)[0].percent, learned(db)[0].observed], [50, 5]);
});

test('review M3: Clear of a project also clears its kind where that was learned from its tasks alone, and the undo puts both back', () => {
  const { db, deps } = setup();
  five(db, deps, { project: 'p1', context: 'admin' }); // the same five teach ‘Flow app’ and admin work
  learnIfDue(db, nextMorning(MONDAY), deps);
  assert.deepEqual(learned(db).map((r) => [r.key, r.percent]), [['admin', 50], ['p1', 50]]);
  const task = { project_id: 'p1', context: 'admin' };
  const at = nextMorning(MONDAY) + 5 * H;
  const before = db.prepare('SELECT * FROM learned ORDER BY scope, key').all();
  const out = resetLearned(db, at, { scope: 'project', key: 'p1' }, owner, deps);
  assert.equal(marginsFor(db, profileValues(db)).marginFor(task), 25, 'its tasks have the stated margin at once');
  assert.equal(marginsFor(db, profileValues(db)).marginFor({ project_id: null, context: 'admin' }), 25, 'the kind learned from them alone is cleared too');
  assert.deepEqual([out.removed, out.said ?? null], [2, null]);
  assert.equal(out.journal.summary, 'Cleared what was learned for ‘Flow app’ and admin work.');
  undo(db, out.journal.id, at + MIN, deps);
  assert.deepEqual(db.prepare('SELECT * FROM learned ORDER BY scope, key').all(), before, 'the undo puts both back');
});

test('review M3: a kind learned from other work too stays, and the reply says so in one sentence', () => {
  const { db, deps } = setup();
  for (let i = 0; i < 3; i++) finish(db, deps, taskOf(db, `a${i}`, { context: 'admin' }), MONDAY + i * 100 * MIN, 96);
  for (let i = 0; i < 3; i++) finish(db, deps, taskOf(db, `b${i}`, { project: 'p2', context: 'admin' }), MONDAY + (3 + i) * 100 * MIN, 96);
  for (let i = 0; i < 2; i++) finish(db, deps, taskOf(db, `c${i}`), MONDAY + (6 + i) * 100 * MIN, 96);
  learnIfDue(db, nextMorning(MONDAY), deps);
  assert.deepEqual(learned(db).map((r) => [r.key, r.percent]), [['admin', 50], ['p1', 50]]);
  const out = resetLearned(db, nextMorning(MONDAY) + 5 * H, { scope: 'project', key: 'p1' }, owner, deps);
  assert.deepEqual([out.removed, out.journal.summary], [1, 'Cleared what was learned for ‘Flow app’.']);
  assert.equal(out.said, 'More time before a date stays for admin work: it was learned from other work too.');
  assert.equal(marginsFor(db, profileValues(db)).marginFor({ project_id: 'p1', context: 'admin' }), 50);
});

test('Forget all covers a group that had no row', () => {
  const { db, deps } = setup();
  five(db, deps);
  // Four of a kind: no row yet. Forget all, then one more: still four after the Forget, none before.
  for (let i = 0; i < 4; i++) finish(db, deps, taskOf(db, `k${i}`, { project: null, context: 'errand' }), MONDAY + (6 + i) * 100 * MIN, 96);
  learnIfDue(db, nextMorning(MONDAY), deps);
  assert.deepEqual(learned(db).map((r) => r.key), ['p1']);
  const at = nextMorning(MONDAY) + 5 * H;
  const out = resetLearned(db, at, {}, owner, deps);
  assert.deepEqual([out.removed, out.journal.summary], [2, 'Cleared everything learned about how long work takes.']);
  assert.deepEqual(learned(db).map((r) => [r.scope, r.key, r.percent, r.observed]), [['all', '', 0, 0], ['project', 'p1', 0, 0]]);
  finish(db, deps, taskOf(db, 'k4', { project: null, context: 'errand' }), at + H, 96);
  learnIfDue(db, nextMorning(at), deps);
  assert.ok(learned(db).every((r) => r.percent === 0), 'the four before the Forget do not count');
});

test('nothing to forget writes nothing; an unknown group is refused with its field', () => {
  const { db, deps } = setup();
  const count = db.prepare('SELECT total_changes() AS n').get().n;
  assert.deepEqual(resetLearned(db, MONDAY, {}, owner, deps), { ok: true, removed: 0, journal: null });
  assert.deepEqual(resetLearned(db, MONDAY, { scope: 'context', key: 'admin' }, owner, deps), { ok: true, removed: 0, journal: null });
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, count);
  const refused = (body, fields) => assert.throws(() => resetLearned(db, MONDAY, body, owner, deps), (e) => e instanceof LearningError && e.status === 400 && e.code === 'invalid_request' && JSON.stringify(e.fields) === JSON.stringify(fields));
  refused({ scope: 'task', key: 'x' }, { scope: 'invalid' });
  refused({ scope: 'project' }, { key: 'required' });
  refused({ key: 'p1' }, { scope: 'required' });
  refused({ scope: 'project', key: 'nope' }, { key: 'unknown' });
  refused({ scope: 'context', key: 'gardening' }, { key: 'unknown' });
  refused({ scope: 'project', key: 7 }, { key: 'invalid' });
  refused([], { body: 'invalid' });
});

test('review L9: an act of a verb that plans nothing, whose line did keep the plan before, is undone by the plan', () => {
  const { db, deps } = setup();
  five(db, deps);
  learnIfDue(db, nextMorning(MONDAY), deps);
  const was = learned(db);
  const at = nextMorning(MONDAY) + 5 * H;
  const { journal } = resetLearned(db, at, { scope: 'project', key: 'p1' }, owner, deps);
  // Were a verb of PLANS_NOTHING ever to keep the plan before, its undo must not skip planning.
  db.prepare('UPDATE journal SET plan_before = ? WHERE id = ?').run(JSON.stringify(planBefore(db)), journal.id);
  taskOf(db, 'unplanned');
  const count = plans(db);
  undo(db, journal.id, at + MIN, { ...deps, actor: 'user' });
  assert.deepEqual(learned(db), was);
  assert.ok(plans(db) > count, 'the undo planned');
});

test('the undo puts the rows back; after another night\'s change it is refused, and says so', () => {
  const { db, deps } = setup();
  five(db, deps);
  learnIfDue(db, nextMorning(MONDAY), deps);
  const was = learned(db);
  const at = nextMorning(MONDAY) + 5 * H;
  const { journal } = resetLearned(db, at, { scope: 'project', key: 'p1' }, owner, deps);
  // A task written beside the plan: an undo that planned would place it.
  taskOf(db, 'unplanned');
  const [count, stored] = [plans(db), blocks(db)];
  const back = undo(db, journal.id, at + MIN, { ...deps, actor: 'user' });
  assert.equal(back.undone.summary, 'Cleared what was learned for ‘Flow app’.');
  assert.deepEqual(learned(db), was);
  assert.deepEqual([plans(db), blocks(db)], [count, stored], 'the undo stores no plan');
  assert.throws(() => undo(db, journal.id, at + 2 * MIN, { ...deps, actor: 'user' }), (e) => e instanceof UndoError && e.code === 'already_undone');
  // Forget again; a night changes what is learned (another project rises); the undo is refused, nothing changed.
  const again = resetLearned(db, at + 3 * MIN, { scope: 'project', key: 'p1' }, owner, deps).journal;
  withP2(db, deps);
  learnIfDue(db, nextMorning(at), deps);
  const now = learned(db);
  assert.throws(() => undo(db, again.id, nextMorning(at) + H, { ...deps, actor: 'user' }),
    (e) => e instanceof UndoError && e.code === 'moved_on' && e.message === 'Not taken back: what was learned has changed since. Nothing was changed.');
  assert.deepEqual(learned(db), now);
});
