process.env.TZ = 'UTC'; // These examples are written on the UTC clock.
// Unit: projects as stored (projects-store.js; 8a Task 4): the list's computed fields against a recount
// from the rows, and what activating a project would do to the plan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, planInput } from '../../src/scheduler.js';
import { planSchedule } from '../../src/plan.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { ids } from '../support/plan-corpus.js';
import { listProjects, projectView, limitAnswer, withNotPlanned, waitingView, addCheckpoint, changeCheckpoint, removeCheckpoint, listCheckpoints, readResume, ProjectError } from '../../src/projects-store.js';
import { startSession, changeSession } from '../../src/focus-sessions.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
const MONDAY = Date.UTC(2030, 0, 7);
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;
const weekdays = Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: !['sat', 'sun'].includes(d), start: '09:00', end: '17:00' }]));

function setup() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: false } }, { now: 0 });
  applyHours(db, 'work', weekdays, { now: 0, makeId: ids('w') });
  applyHours(db, 'personal', weekdays, { now: 0, makeId: ids('w') });
  const deps = { getSettings: () => ({ horizonDays: 7, workHours: weekdays, personalHours: weekdays }), refreshSeries: () => {}, makeId: ids('id'), emit: () => {} };
  const project = (id, fields = {}) => db.prepare(`INSERT INTO projects (id, name, color, created_at, status, status_at) VALUES (@id, @name, '#123456', @created_at, @status, @status_at)`)
    .run({ id, name: id, created_at: 1, status: 'active', status_at: null, ...fields });
  const task = (id, fields = {}) => db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, project_id, done_minutes, completed_at, created_at)
    VALUES (@id, @id, @priority, @status, 'work', @duration_minutes, 30, @deadline_ts, @deadline_kind, @project_id, @done_minutes, @completed_at, @created_at)`)
    .run({ priority: 'medium', status: 'todo', duration_minutes: 60, deadline_ts: null, deadline_kind: 'soft', project_id: null, done_minutes: 0, completed_at: null, created_at: 1, id, ...fields });
  return { db, deps, project, task };
}

test('the list\'s computed fields against a recount', () => {
  const { db, deps, project, task } = setup();
  project('a', { created_at: 1, status_at: at(0, 7) });
  project('b', { created_at: 2, status: 'paused' });
  task('a1', { project_id: 'a', duration_minutes: 90, done_minutes: 30, priority: 'low' });
  task('a2', { project_id: 'a', duration_minutes: 30, done_minutes: 45, deadline_ts: at(3, 17), deadline_kind: 'hard' });
  task('a3', { project_id: 'a', status: 'done', completed_at: at(0, 6) });
  task('b1', { project_id: 'b', priority: 'high' });
  db.prepare("INSERT INTO checkpoints (id, project_id, task_id, text, next, created_at, updated_at) VALUES ('c1', 'a', 'a1', 'First.', NULL, ?, ?), ('c2', 'a', NULL, 'Next: two', 'Next: two', ?, ?)")
    .run(at(0, 7, 30), at(0, 7, 30), at(0, 7, 45), at(0, 7, 45));
  replan(db, 'test', at(0, 8), deps, { inputsChanged: true });
  const list = listProjects(db, at(0, 8));
  assert.deepEqual(list.map((p) => p.id), ['a', 'b'], 'oldest first');
  const [a, b] = list;
  assert.deepEqual([a.open_tasks, a.left_minutes, a.dated_tasks, a.last_activity_at], [2, 60, 1, at(0, 7, 45)]);
  const firstBlock = db.prepare("SELECT task_id FROM schedule_blocks WHERE task_id IN ('a1', 'a2') ORDER BY start_ts LIMIT 1").get().task_id;
  assert.deepEqual(a.next_task, { id: firstBlock, title: firstBlock }, 'active: the earliest planned');
  assert.deepEqual(a.last_checkpoint, { id: 'c2', at: at(0, 7, 45), text: 'Next: two', next: 'Next: two' });
  assert.deepEqual([b.open_tasks, b.left_minutes, b.dated_tasks, b.last_activity_at, b.next_task, b.last_checkpoint], [1, 60, 0, null, { id: 'b1', title: 'b1' }, null]);
  for (const key of ['id', 'name', 'color', 'created_at', 'status', 'status_at', 'note', 'done_when', 'capture_id']) assert.ok(key in a, key);
  // A session started on one of its tasks is its latest activity; one project read alone is as listed.
  db.prepare(`INSERT INTO focus_sessions (id, task_id, state, open, started_at, planned_end, held_from, until, settled_at, ended_at, created_at)
    VALUES ('s1', 'b1', 'ended', NULL, ?, ?, ?, ?, ?, ?, ?)`).run(at(0, 7, 50), at(0, 8), at(0, 7, 50), at(0, 8), at(0, 8), at(0, 8), at(0, 7, 50));
  const again = listProjects(db, at(0, 8));
  assert.equal(again[1].last_activity_at, at(0, 7, 50));
  for (const p of again) assert.deepEqual(projectView(db, at(0, 8), p.id), p, `${p.id} read alone (review: unbounded reads)`);
  assert.equal(projectView(db, at(0, 8), 'nope'), null);
});

// Read while building (8a Task 4): the planner places hard dates in its first pass, before any undated
// work (plan.js passOrder), so making a project's undated tasks plannable cannot make a date the stored
// plan meets late. `late` is computed as the contract says and is empty here; the plan's test name
// ("names a date the plan met and would not") could not be built and is stated as found.
test('the impact: the minutes placed in the next seven days, no date made late because hard dates are planned first, and nothing for an idea with no tasks', () => {
  const { db, deps, project, task } = setup();
  for (const id of ['x', 'y']) project(id);
  project('idea', { status: 'idea' });
  project('big', { status: 'paused' });
  // Monday 9 AM: the report needs most of today's eight hours and is due at five.
  task('report', { duration_minutes: 420, deadline_ts: at(0, 17), deadline_kind: 'hard', priority: 'low' });
  for (const id of ['big1', 'big2']) task(id, { project_id: 'big', duration_minutes: 240, priority: 'asap', created_at: 0 });
  replan(db, 'test', at(0, 9), deps, { inputsChanged: true });
  writeProfile(db, { values: { 'projects.active_limit': 2 } }, { now: 0 });
  const answer = limitAnswer(db, at(0, 9), deps, { id: 'big' });
  assert.equal(answer.code, 'over_limit');
  // All eight hours of the project fit in the week.
  assert.deepEqual(answer.impact, { added_minutes: 480, late: [], unplaced_minutes: 0, horizon_days: 7 });
  assert.ok(db.prepare("SELECT 1 FROM schedule_blocks WHERE task_id = 'report'").get(), 'the report is planned in the stored plan');
  assert.equal(limitAnswer(db, at(0, 9), deps, { id: 'idea' }).impact, null, 'an idea with no tasks');
  assert.equal(limitAnswer(db, at(0, 9), deps, { id: 'x' }), null, 'one already active is not counted against itself');
});

// Phase 8b F1 (Decision 24): the impact says what a project adds and how much of it finds no room in
// the horizon; `late` stays empty by rule (PJ6 as restated), even when a plan made now would miss a date
// the stored plan does not name (here: a date added after the stored plan was made).
test('in a full fortnight the impact says how much of the new project finds no room, and late is empty', () => {
  const { db, deps, project, task } = setup();
  const fortnight = { ...deps, getSettings: () => ({ ...deps.getSettings(), horizonDays: 14 }) };
  project('x');
  project('big', { status: 'paused' });
  // Ten weekdays of eight hours: 4800 minutes; the project holds 6000.
  for (let i = 0; i < 10; i++) task(`big${i}`, { project_id: 'big', duration_minutes: 600, created_at: i });
  replan(db, 'test', at(0, 9), fortnight, { inputsChanged: true });
  // A hard date the stored plan never saw, and that no plan can meet: the old comparison named it as late.
  task('urgent', { duration_minutes: 600, deadline_ts: at(0, 11), deadline_kind: 'hard' });
  writeProfile(db, { values: { 'projects.active_limit': 1 } }, { now: 0 });
  const answer = limitAnswer(db, at(0, 9), fortnight, { id: 'big' });
  assert.equal(answer.code, 'over_limit');
  assert.deepEqual(answer.impact.late, [], 'late is empty by rule');
  // A recount from a plan made here with the project active.
  const plan = planSchedule({ ...planInput(db, at(0, 9), fortnight, { active: 'big' }), options: false, makeId: () => 'recount' });
  assert.ok(plan.issues.some((i) => i.task_id === 'urgent' && i.kind === 'hard_deadline_miss'), 'the plan made now misses the date');
  const mine = new Set(Array.from({ length: 10 }, (_, i) => `big${i}`));
  const recount = plan.issues.filter((i) => i.kind === 'no_room_in_horizon' && mine.has(i.task_id)).reduce((sum, i) => sum + i.shortfall_minutes, 0);
  assert.ok(recount > 0, 'some of it finds no room');
  assert.equal(answer.impact.unplaced_minutes, recount);
  assert.equal(answer.impact.horizon_days, 14);
  assert.match(answer.said, / of it would find no room in the next 14 days\.$/);
  assert.doesNotMatch(answer.said, /delay|late/);
});

test('with room for all of it, unplaced_minutes is 0 and the sentence is not said', () => {
  const { db, deps, project, task } = setup();
  project('x');
  project('small', { status: 'paused' });
  task('s1', { project_id: 'small', duration_minutes: 90 });
  replan(db, 'test', at(0, 9), deps, { inputsChanged: true });
  writeProfile(db, { values: { 'projects.active_limit': 1 } }, { now: 0 });
  const answer = limitAnswer(db, at(0, 9), deps, { id: 'small' });
  assert.deepEqual(answer.impact, { added_minutes: 90, late: [], unplaced_minutes: 0, horizon_days: 7 });
  assert.doesNotMatch(answer.said, /no room/);
});

// ---------- Phase 8b Task 15b: why, on the task ----------

test('a task says why it is not planned and what it waits on: one task read by its chain, a list in one read, the same answer', () => {
  const { db, project, task } = setup();
  project('p', { status: 'paused' });
  task('draft');
  task('review');
  task('report');
  task('dated', { deadline_ts: at(2, 17), deadline_kind: 'hard' });
  task('fence', { project_id: 'p' });
  task('a');
  task('b');
  task('done', { status: 'done', completed_at: 1 });
  const wait = (id, fields) => db.prepare('UPDATE tasks SET waiting_on = @waiting_on, waiting_since = 5, follow_up_ts = @follow_up_ts, after_task_id = @after_task_id WHERE id = @id')
    .run({ waiting_on: null, follow_up_ts: null, after_task_id: null, ...fields, id });
  wait('review', { after_task_id: 'draft' });
  wait('report', { waiting_on: 'Sam', follow_up_ts: at(1, 10) });
  wait('dated', { waiting_on: 'the bank' });
  wait('fence', { waiting_on: 'the builder' });
  wait('a', { after_task_id: 'b' });
  wait('b', { after_task_id: 'a' });
  wait('done', { waiting_on: 'Ann' });
  const all = db.prepare('SELECT * FROM tasks ORDER BY id').all();
  const listed = Object.fromEntries(withNotPlanned(db, all).map((t) => [t.id, t]));
  assert.deepEqual(listed.review.waiting, { on: null, after: { id: 'draft', title: 'draft' }, since: 5, follow_up_ts: null, planned: false, circular: false });
  assert.deepEqual(listed.review.not_planned, { reason: 'waiting' });
  assert.deepEqual(listed.report.waiting, { on: 'Sam', after: null, since: 5, follow_up_ts: at(1, 10), planned: false, circular: false });
  assert.deepEqual([listed.dated.waiting.planned, listed.dated.not_planned], [true, undefined], 'a date is never hidden by a wait');
  assert.deepEqual(listed.fence.not_planned, { reason: 'waiting', project: { id: 'p', name: 'p' } });
  for (const [id, other] of [['a', 'b'], ['b', 'a']]) assert.deepEqual(listed[id].waiting, { on: null, after: { id: other, title: other }, since: 5, follow_up_ts: null, planned: true, circular: true });
  assert.deepEqual([listed.done.waiting, listed.done.not_planned], [undefined, undefined], 'a done task waits on nothing');
  assert.deepEqual([listed.draft.waiting, listed.draft.not_planned], [undefined, undefined]);
  // One task alone reads as the list does.
  for (const t of all) assert.deepEqual(withNotPlanned(db, t), listed[t.id], t.id);
  assert.deepEqual(waitingView(db, 'report'), listed.report.waiting);
  assert.equal(waitingView(db, 'draft'), null);
  assert.equal(waitingView(db, 'gone'), null);
  // The awaited task done: the one after it waits on nothing, derived, nothing written.
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'draft'").run();
  const review = db.prepare("SELECT * FROM tasks WHERE id = 'review'").get();
  assert.deepEqual([withNotPlanned(db, review).waiting, withNotPlanned(db, review).not_planned, review.after_task_id], [undefined, undefined, 'draft']);
});

test('one task is read by its chain, at most CHAIN_MAX + 1 rows by key', () => {
  const { db, task } = setup();
  for (let i = 0; i < 60; i++) task(`k${i}`);
  for (let i = 0; i < 59; i++) db.prepare('UPDATE tasks SET after_task_id = ?, waiting_since = 5 WHERE id = ?').run(`k${i + 1}`, `k${i}`);
  const first = db.prepare("SELECT * FROM tasks WHERE id = 'k0'").get();
  assert.deepEqual(withNotPlanned(db, first).waiting.after, { id: 'k1', title: 'k1' });
  // A chain past the bound (only undo can make one) is followed no further: one read still ends.
  db.prepare("UPDATE tasks SET after_task_id = 'k0' WHERE id = 'k59'").run();
  assert.deepEqual(withNotPlanned(db, first).waiting.after, { id: 'k1', title: 'k1' });
  assert.equal(withNotPlanned(db, db.prepare('SELECT * FROM tasks').all()).find((t) => t.id === 'k0').waiting.circular, true, 'the list sees the whole circle');
});

// ---------- marks (Phase 8b Task 18) ----------

test('each project row gains waiting_tasks, next_block_at and its marks, read alone as listed; a stale plan says nothing of time ahead', () => {
  const { db, deps, project, task } = setup();
  const now = at(0, 8);
  project('plain', { created_at: 1, status_at: now - H });
  project('blocked', { created_at: 2, status_at: now - H });
  project('empty', { created_at: 3, status_at: now - H });
  project('old', { created_at: 4, status_at: now - 30 * 24 * H });
  project('paused', { created_at: 5, status: 'paused' });
  task('p1', { project_id: 'plain', duration_minutes: 45 });
  // Some of each was done (review L5: "Nearly done" needs it).
  task('p0', { project_id: 'plain', status: 'done', completed_at: now - 2 * H });
  task('b0', { project_id: 'blocked', status: 'done', completed_at: now - 2 * H });
  task('b1', { project_id: 'blocked' });
  task('b2', { project_id: 'blocked' });
  task('x', { title: 'x' });
  db.prepare("UPDATE tasks SET waiting_on = 'Sam', waiting_since = 5 WHERE id = 'b1'").run();
  db.prepare("UPDATE tasks SET after_task_id = 'x', waiting_since = 5 WHERE id = 'b2'").run();
  task('o1', { project_id: 'old', duration_minutes: 600 });
  task('o2', { project_id: 'old', duration_minutes: 600 });
  task('o3', { project_id: 'old', duration_minutes: 600 });
  task('q1', { project_id: 'paused' });
  replan(db, 'test', now, deps, { inputsChanged: true });
  const list = Object.fromEntries(listProjects(db, now).map((p) => [p.id, p]));
  const first = db.prepare("SELECT MIN(start_ts) AS s FROM schedule_blocks WHERE task_id = 'p1'").get().s;
  assert.deepEqual([list.plain.waiting_tasks, list.plain.next_block_at, list.plain.marks.map((m) => m.kind)], [0, first, ['nearly_done']]);
  assert.equal(list.plain.marks[0].said, 'Nearly done: 45 minutes left in 1 task.');
  assert.deepEqual([list.blocked.waiting_tasks, list.blocked.next_block_at, list.blocked.marks], [2, null, [{ kind: 'blocked', said: 'Everything in it waits.', waiting_tasks: 2 }]]);
  assert.deepEqual(list.empty.marks, [{ kind: 'no_next', said: 'No next step.' }]);
  assert.deepEqual(list.old.marks.map((m) => m.kind), ['untouched'], 'its work is planned within the week');
  assert.deepEqual([list.paused.marks, list.paused.waiting_tasks], [[], 0]);
  for (const p of Object.values(list)) assert.deepEqual(projectView(db, now, p.id), p, `${p.id} read alone`);
  // The awaited task done: b2 waits no more, and the project is not blocked.
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'x'").run();
  assert.deepEqual([projectView(db, now, 'blocked').waiting_tasks, projectView(db, now, 'blocked').marks.map((m) => m.kind)], [1, ['no_time_ahead', 'nearly_done']], 'not planned until the next plan');
  // No block in the week for 'old' and the plan stale: nothing said of time ahead.
  db.prepare("DELETE FROM schedule_blocks WHERE task_id IN ('o1', 'o2', 'o3')").run();
  assert.deepEqual(projectView(db, now, 'old').marks.map((m) => m.kind), ['no_time_ahead']);
  db.prepare("INSERT INTO kv (key, value) VALUES ('plan_dirty', '1')").run();
  assert.deepEqual(projectView(db, now, 'old').marks.map((m) => m.kind), ['untouched']);
});

test('review L7: a project task on a circle through tasks of no project is not counted as waiting; a chain that ends at a done task still waits', () => {
  const { db, project, task } = setup();
  const now = at(0, 8);
  project('ring', { status_at: now - H });
  task('a', { project_id: 'ring' });
  task('b');
  task('c');
  db.prepare("UPDATE tasks SET after_task_id = 'b', waiting_since = 5 WHERE id = 'a'").run();
  db.prepare("UPDATE tasks SET after_task_id = 'c', waiting_since = 5 WHERE id = 'b'").run();
  db.prepare("UPDATE tasks SET after_task_id = 'a', waiting_since = 5 WHERE id = 'c'").run();
  const [ring] = listProjects(db, now);
  assert.equal(withNotPlanned(db, db.prepare("SELECT * FROM tasks WHERE id = 'a'").get()).waiting.circular, true);
  assert.equal(ring.waiting_tasks, 0, 'on a circle: planned, not waiting');
  assert.equal(projectView(db, now, 'ring').waiting_tasks, 0);
  assert.notEqual(ring.marks[0]?.kind, 'blocked');
  project('line', { status_at: now - H });
  task('x', { project_id: 'line' });
  task('y');
  task('z', { status: 'done', completed_at: now - H });
  db.prepare("UPDATE tasks SET after_task_id = 'y', waiting_since = 5 WHERE id = 'x'").run();
  db.prepare("UPDATE tasks SET after_task_id = 'z', waiting_since = 5 WHERE id = 'y'").run();
  assert.equal(listProjects(db, now).find((p) => p.id === 'line').waiting_tasks, 1, 'x waits on y; the chain ends at z, done');
  assert.equal(projectView(db, now, 'line').waiting_tasks, 1);
});

test('review L6: work that cannot start within the seven days is no "No time planned in the next seven days"', () => {
  const { db, deps, project, task } = setup();
  const now = at(0, 8);
  project('later', { status_at: now - H });
  project('soon', { status_at: now - H });
  task('l1', { project_id: 'later', duration_minutes: 600 });
  task('l2', { project_id: 'later', duration_minutes: 600 });
  task('l3', { project_id: 'later', duration_minutes: 600 });
  task('s1', { project_id: 'soon', duration_minutes: 600 });
  task('s2', { project_id: 'soon', duration_minutes: 600 });
  task('s3', { project_id: 'soon', duration_minutes: 600 });
  db.prepare("UPDATE tasks SET earliest_start_ts = ? WHERE project_id = 'later'").run(now + 10 * 24 * H);
  db.prepare("UPDATE tasks SET earliest_start_ts = ? WHERE project_id = 'soon'").run(now + 6 * 24 * H);
  replan(db, 'test', now, deps, { inputsChanged: true });
  db.prepare("DELETE FROM schedule_blocks WHERE task_id IN ('s1', 's2', 's3')").run();
  assert.deepEqual(projectView(db, now, 'later').marks, [], 'it starts in ten days: nothing in the week can be asked of it');
  assert.deepEqual(projectView(db, now, 'soon').marks.map((m) => m.kind), ['no_time_ahead'], 'it may start within the week and nothing is planned');
});

test('review L5: "Nearly done" only once some of its work was done: a task completed, minutes done, or a session on it', () => {
  const { db, deps, project, task } = setup();
  const now = at(0, 8);
  for (const id of ['fresh', 'done', 'minutes', 'session']) project(id, { status_at: now - H });
  for (const id of ['fresh', 'done', 'minutes', 'session']) task(`${id}1`, { project_id: id, duration_minutes: 45 });
  task('done0', { project_id: 'done', status: 'done', completed_at: now - 2 * H });
  db.prepare("UPDATE tasks SET done_minutes = 15 WHERE id = 'minutes1'").run();
  db.prepare("INSERT INTO focus_sessions (id, task_id, state, open, started_at, planned_end, settled_at, created_at) VALUES ('f1', 'session1', 'ended', NULL, ?, ?, ?, ?)").run(now - 3 * H, now - 2 * H, now - 2 * H, now - 3 * H);
  replan(db, 'test', now, deps, { inputsChanged: true });
  const kinds = Object.fromEntries(listProjects(db, now).map((p) => [p.id, p.marks.map((m) => m.kind)]));
  assert.deepEqual(kinds, { fresh: [], done: ['nearly_done'], minutes: ['nearly_done'], session: ['nearly_done'] });
  for (const id of Object.keys(kinds)) assert.deepEqual(projectView(db, now, id).marks.map((m) => m.kind), kinds[id], `${id} read alone`);
});

// ---------- checkpoints (8a Task 5) ----------

test('with nothing named it belongs to the open session\'s task; else to the one that ended within thirty minutes; else needs_subject', () => {
  const { db, deps, project, task } = setup();
  const who = { actor: 'user' };
  project('p');
  task('t1', { project_id: 'p' });
  task('t2');
  const refused = (now) => assert.throws(() => addCheckpoint(db, now, deps, { text: 'Next: x' }, who), (e) => e instanceof ProjectError && e.code === 'needs_subject');
  refused(at(0, 9));
  startSession(db, at(0, 9), deps, { taskId: 't1' });
  const during = addCheckpoint(db, at(0, 9, 10), deps, { text: 'Halfway.' }, who).checkpoint;
  assert.deepEqual([during.task_id, during.project_id, during.source], ['t1', 'p', 'typed']);
  assert.equal(during.session_id, db.prepare('SELECT id FROM focus_sessions').get().id);
  changeSession(db, at(0, 9, 20), deps, 'stop');
  startSession(db, at(0, 9, 25), deps, { taskId: 't2' });
  changeSession(db, at(0, 9, 30), deps, 'stop');
  const after = addCheckpoint(db, at(0, 10), deps, { text: 'Stopped there.' }, who).checkpoint;
  assert.deepEqual([after.task_id, after.project_id], ['t2', null], 'the session that ended most recently');
  refused(at(0, 10, 1));
});

test('a note naming its session is filed on that session\'s task, however long ago it ended, whatever runs now (review M3)', () => {
  const { db, deps, project, task } = setup();
  const who = { actor: 'user' };
  project('p');
  project('q');
  task('a', { project_id: 'p' });
  task('b', { project_id: 'q' });
  const s1 = startSession(db, at(0, 9), deps, { taskId: 'a' }).session.id;
  changeSession(db, at(0, 9, 20), deps, 'stop');
  startSession(db, at(0, 9, 25), deps, { taskId: 'b' });
  const kept = addCheckpoint(db, at(0, 9, 30), deps, { text: 'Left a at the proxy.', session_id: s1, source: 'phone' }, who).checkpoint;
  assert.deepEqual([kept.task_id, kept.project_id, kept.session_id], ['a', 'p', s1]);
  // Hours later, with another session open: still that session's task.
  const late = addCheckpoint(db, at(0, 15), deps, { text: 'Later words.', session_id: s1 }, who).checkpoint;
  assert.deepEqual([late.task_id, late.project_id], ['a', 'p']);
  const lines = db.prepare('SELECT COUNT(*) AS n FROM journal').get().n;
  assert.throws(() => addCheckpoint(db, at(0, 15), deps, { text: 'Lost?', session_id: 'nope' }, who), (e) => e instanceof ProjectError && e.code === 'not_found');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, lines, 'nothing written');
  // A task named with it wins: the session is kept as given.
  const both = addCheckpoint(db, at(0, 15), deps, { text: 'On b.', session_id: s1, task_id: 'b' }, who).checkpoint;
  assert.deepEqual([both.task_id, both.session_id], ['b', s1]);
});

test('a note left with no subject (before the review\'s fix) is changed and deleted without a name, never a 500 (review: orphan note)', () => {
  const { db, deps } = setup();
  db.prepare("INSERT INTO checkpoints (id, project_id, task_id, text, next, source, created_at, updated_at) VALUES ('o1', NULL, NULL, 'Lost words.', NULL, 'typed', 1, 1)").run();
  const who = { actor: 'user' };
  assert.equal(changeCheckpoint(db, at(0, 9), deps, 'o1', { text: 'Found words.' }, who).journal.summary, 'Note changed');
  assert.equal(removeCheckpoint(db, at(0, 9), deps, 'o1', who).journal.summary, 'Note deleted');
});

test('it takes the task\'s project at that moment, and keeps it when the task moves', () => {
  const { db, deps, project, task } = setup();
  const who = { actor: 'user' };
  project('p');
  project('q');
  task('t', { project_id: 'p' });
  const kept = addCheckpoint(db, at(0, 9), deps, { text: 'Next: one', task_id: 't' }, who).checkpoint;
  assert.equal(kept.project_id, 'p');
  db.prepare("UPDATE tasks SET project_id = 'q' WHERE id = 't'").run();
  assert.equal(db.prepare('SELECT project_id FROM checkpoints WHERE id = ?').get(kept.id).project_id, 'p');
  const named = addCheckpoint(db, at(0, 9), deps, { text: 'On q.', project_id: 'q', source: 'phone' }, who).checkpoint;
  assert.deepEqual([named.project_id, named.task_id, named.source], ['q', null, 'phone']);
  assert.throws(() => addCheckpoint(db, at(0, 9), deps, { text: 'x', project_id: 'q', source: 'fax' }, who), (e) => e.code === 'invalid_request');
  for (const body of [null, [], { text: 'x', task_id: 7 }]) assert.throws(() => addCheckpoint(db, at(0, 9), deps, body, who), (e) => e.code === 'invalid_request');
});

test('changing the text makes next again; the same text changes nothing', () => {
  const { db, deps, project } = setup();
  const who = { actor: 'user' };
  project('p');
  const { checkpoint } = addCheckpoint(db, at(0, 9), deps, { text: 'Next: one', project_id: 'p' }, who);
  const changed = changeCheckpoint(db, at(0, 10), deps, checkpoint.id, { text: ' Two. Still need to do three ' }, who);
  assert.deepEqual([changed.checkpoint.text, changed.checkpoint.next, changed.checkpoint.updated_at], ['Two. Still need to do three', 'Still need to do three', at(0, 10)]);
  assert.equal(changeCheckpoint(db, at(0, 11), deps, checkpoint.id, { text: 'Two. Still need to do three' }, who).journal, null);
  assert.equal(changeCheckpoint(db, at(0, 11), deps, checkpoint.id, { text: 'No step here.' }, who).checkpoint.next, null);
});

test('the resume is the newest of the task or its project; after a deletion, the one before; never another project\'s (PJ9)', () => {
  const { db, deps, project, task } = setup();
  const who = { actor: 'user' };
  project('p');
  project('q');
  task('t', { project_id: 'p' });
  task('u', { project_id: 'p' });
  task('lone');
  const add = (now, body) => addCheckpoint(db, now, deps, { text: `Next: at ${now}`, ...body }, who).checkpoint;
  const a = add(at(0, 9), { task_id: 't' });
  const b = add(at(0, 10), { project_id: 'p' });
  add(at(0, 11), { project_id: 'q' });
  const c = add(at(0, 12), { task_id: 'lone' });
  assert.equal(readResume(db, at(1, 9), { taskId: 't' }).checkpoint_id, b.id);
  assert.equal(readResume(db, at(1, 9), { taskId: 'u' }).checkpoint_id, b.id, 'its project\'s');
  assert.equal(readResume(db, at(1, 9), { taskId: 'lone' }).checkpoint_id, c.id);
  assert.equal(readResume(db, at(1, 9), { projectId: 'p' }).checkpoint_id, b.id);
  removeCheckpoint(db, at(1, 9), deps, b.id, who);
  assert.equal(readResume(db, at(1, 9), { taskId: 't' }).checkpoint_id, a.id, 'the one before');
  assert.equal(readResume(db, at(1, 9), { taskId: 'u' }).checkpoint_id, a.id, 'a note on the project\'s other task is the project\'s');
  assert.equal(readResume(db, at(1, 9), { taskId: 'missing' }), null);
  assert.equal(readResume(db, at(1, 9), { projectId: 'none' }), null);
  assert.deepEqual(listCheckpoints(db, { project_id: 'p', limit: 20 }).map((k) => k.id), [a.id]);
  assert.deepEqual(listCheckpoints(db, { task_id: 'lone', limit: 1 }).map((k) => k.id), [c.id]);
  assert.throws(() => removeCheckpoint(db, at(1, 9), deps, 'gone', who), (e) => e.code === 'not_found');
  assert.throws(() => changeCheckpoint(db, at(1, 9), deps, 'gone', { text: 'x' }, who), (e) => e.code === 'not_found');
});

test('Phase 11: the three counts are of the last fourteen days by the clock given', () => {
  const { db, project, task } = setup();
  project('k', { created_at: 1 });
  const now = at(14, 12);
  const edge = now - 14 * 24 * H;
  // Added: two inside the window (one at its very end), one exactly at its start (outside), one before.
  task('k1', { project_id: 'k', created_at: now });
  task('k2', { project_id: 'k', created_at: edge + MIN });
  task('k3', { project_id: 'k', created_at: edge, status: 'done', completed_at: edge + 2 * MIN });
  task('k4', { project_id: 'k', created_at: edge - DAY, status: 'done', completed_at: edge - H });
  // Sessions of its tasks: 120 minutes inside, 60 abandoned inside (not counted), 90 started before the window.
  const session = db.prepare(`INSERT INTO focus_sessions (id, task_id, state, open, ended_how, started_at, planned_end, until, ended_at, settled_at, active_ms, counted_minutes, created_at)
    VALUES (?, ?, 'ended', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  session.run('f1', 'k1', 'stopped', edge + H, edge + 3 * H, edge + 3 * H, edge + 3 * H, edge + 3 * H, 120 * MIN, 120, edge + H);
  session.run('f2', 'k2', 'abandoned', edge + 4 * H, edge + 5 * H, edge + 5 * H, edge + 5 * H, edge + 5 * H, 60 * MIN, 60, edge + 4 * H);
  session.run('f3', 'k3', 'done', edge - 2 * H, edge, edge, edge, edge, 90 * MIN, 90, edge - 2 * H);
  const view = listProjects(db, now).find((p) => p.id === 'k');
  assert.deepEqual([view.focus_minutes_14d, view.done_14d, view.added_14d], [120, 1, 2]);
  assert.deepEqual(projectView(db, now, 'k').focus_minutes_14d, 120, 'one project reads the same');
  // A day later the window has moved: k2 was made a day and a minute before its start, k3's done too.
  const later = listProjects(db, now + DAY).find((p) => p.id === 'k');
  assert.deepEqual([later.focus_minutes_14d, later.done_14d, later.added_14d], [0, 0, 1]);
});
