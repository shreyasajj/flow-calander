process.env.TZ = 'UTC'; // These examples are written on the UTC clock.
// Unit: projects as stored (projects-store.js; 8a Task 4): the list's computed fields against a recount
// from the rows, and what activating a project would do to the plan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { ids } from '../support/plan-corpus.js';
import { listProjects, limitAnswer } from '../../src/projects-store.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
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
  assert.deepEqual(answer.impact, { added_minutes: 480, late: [] });
  assert.ok(db.prepare("SELECT 1 FROM schedule_blocks WHERE task_id = 'report'").get(), 'the report is planned in the stored plan');
  assert.equal(limitAnswer(db, at(0, 9), deps, { id: 'idea' }).impact, null, 'an idea with no tasks');
  assert.equal(limitAnswer(db, at(0, 9), deps, { id: 'x' }), null, 'one already active is not counted against itself');
});
