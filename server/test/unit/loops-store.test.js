process.env.TZ = 'UTC'; // These examples are written on the UTC clock.
// Unit: the open-loops answer as read from the rows (loops-store.js; Phase 8b Task 14): every item names
// a row that exists and is open, each count is a recount (PJ22), and a task done after the plan is in no group.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { ids } from '../support/plan-corpus.js';
import { readOpenLoops } from '../../src/loops-store.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
const MONDAY = Date.UTC(2030, 0, 7);
const at = (day, hh, mm = 0) => MONDAY + day * DAY + hh * H + mm * MIN;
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
  const task = (id, fields = {}) => db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, project_id, done_minutes, completed_at, created_at, waiting_on, waiting_since, after_task_id, follow_up_ts)
    VALUES (@id, @id, 'medium', @status, 'work', @duration_minutes, 30, @deadline_ts, @deadline_kind, @project_id, @done_minutes, NULL, @created_at, @waiting_on, @waiting_since, @after_task_id, @follow_up_ts)`)
    .run({ status: 'todo', duration_minutes: 60, deadline_ts: null, deadline_kind: 'soft', project_id: null, done_minutes: 0, created_at: 1, waiting_on: null, waiting_since: null, after_task_id: null, follow_up_ts: null, id, ...fields });
  db.prepare("INSERT INTO captures (id, text, status, next_attempt_at, created_at, kind, processed_at) VALUES ('c1', 'x', 'processed', 0, 0, 'capture', 1)").run();
  let position = 0;
  const item = (id, kind, status = 'open') => db.prepare("INSERT INTO capture_items (id, capture_id, position, kind, title, status, created_at) VALUES (?, 'c1', ?, ?, ?, ?, 0)").run(id, position++, kind, id, status);
  return { db, deps, project, task, item };
}

function recount(db, answer, now) {
  const open = new Map(db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')").all().map((t) => [t.id, t]));
  const projects = new Map(db.prepare('SELECT * FROM projects').all().map((p) => [p.id, p]));
  const items = new Map(db.prepare("SELECT * FROM capture_items WHERE status = 'open'").all().map((i) => [i.id, i]));
  for (const g of answer.groups) {
    for (const x of g.items) {
      if (x.task_id) assert.ok(open.has(x.task_id), `${g.kind}: ${x.task_id} is open`);
      if (x.project_id) assert.equal(projects.get(x.project_id)?.status, 'active', `${g.kind}: ${x.project_id}`);
      if (g.kind === 'inbox') assert.ok(items.has(x.id), `inbox: ${x.id}`);
    }
  }
  const count = (kind) => answer.groups.find((g) => g.kind === kind)?.count ?? 0;
  assert.equal(count('inbox'), items.size);
  assert.equal(count('waiting'), [...open.values()].filter((t) => t.waiting_since != null).length);
  assert.equal(Object.values(answer.homes).reduce((a, b) => a + b, 0), open.size);
  const blocks = new Set(db.prepare('SELECT task_id FROM schedule_blocks WHERE end_ts > ?').all(now).map((b) => b.task_id));
  assert.equal(answer.homes.planned, [...open.keys()].filter((id) => blocks.has(id)).length);
}

test('every item names a row that exists and is open at that instant, and each count is a recount (PJ22)', () => {
  const { db, deps, project, task, item } = setup();
  project('garden', { name: 'Garden', created_at: at(-21, 9) });
  project('paused', { status: 'paused' });
  project('fresh', { created_at: at(0, 8) });
  project('fin', { name: 'Kitchen', status: 'done' });
  task('a', { project_id: 'garden', deadline_ts: at(0, 11), deadline_kind: 'hard', duration_minutes: 240 });
  task('b', { project_id: 'paused' });
  task('k', { project_id: 'fin' });
  task('w', { waiting_on: 'Sam', waiting_since: at(0, 7), follow_up_ts: at(0, 8) });
  task('x', { status: 'done' });
  task('big', { duration_minutes: 60 * 60 });
  task('f1', { project_id: 'fresh' });
  item('i1', 'idea'); item('i2', 'task'); item('i3', 'idea', 'accepted');
  replan(db, 'test', at(0, 9), deps, { inputsChanged: true });
  const now = at(0, 10);
  const answer = readOpenLoops(db, now, deps);
  recount(db, answer, now);
  assert.equal(answer.at, now);
  assert.deepEqual(answer.homes, { planned: 2, waiting: 1, project_not_active: 2, starts_later: 0, no_room: 1, nothing_left: 0, plan_due: 0, date_does_not_fit: 0, unplaced: 0 }, JSON.stringify(answer.groups));
  assert.deepEqual(answer.unknowns, [{ type: 'inbox_open', count: 1 }]);
  assert.deepEqual(answer.groups.map((g) => [g.kind, g.count, g.items.map((x) => x.task_id ?? x.id ?? x.project_id)]),
    [['dates', 1, ['a']], ['no_room', 2, ['big', 'f1']], ['waiting', 1, ['w']], ['closed_projects', 1, ['k']], ['inbox', 2, ['i1', 'i2']], ['projects', 2, ['garden', 'fresh']], ['resting_projects', 1, []]]);
  assert.deepEqual(answer.groups[3].items[0].project, { id: 'fin', name: 'Kitchen', status: 'done' });
  assert.deepEqual(answer.groups[2].items[0].flags, ['follow_up_passed']);
  assert.equal(answer.groups[5].items[0].said, 'Not touched for 3 weeks.');
  // Over the limit is said; a stale plan is an unknown.
  writeProfile(db, { values: { 'projects.active_limit': 1 } }, { now: 0 });
  db.prepare("INSERT INTO kv (key, value) VALUES ('plan_dirty', '1') ON CONFLICT (key) DO UPDATE SET value = '1'").run();
  const later = readOpenLoops(db, now, deps);
  assert.deepEqual(later.groups.find((g) => g.kind === 'projects').items[0], { mark: 'over_limit', active: 2, limit: 1 });
  assert.ok(later.unknowns.some((u) => u.type === 'plan_stale'));
});

test('a task done between plan and reading is in no group, and a session holds its task in the plan', () => {
  const { db, deps, task } = setup();
  task('a', { deadline_ts: at(0, 12), deadline_kind: 'hard', duration_minutes: 300 });
  task('b');
  replan(db, 'test', at(0, 9), deps, { inputsChanged: true });
  db.prepare("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = 'a'").run(at(0, 9, 30));
  const answer = readOpenLoops(db, at(0, 10), deps);
  for (const g of answer.groups) for (const x of g.items) assert.notEqual(x.task_id, 'a', g.kind);
  assert.equal(Object.values(answer.homes).reduce((x, y) => x + y, 0), 1);
  db.prepare(`INSERT INTO focus_sessions (id, task_id, state, open, started_at, planned_end, held_from, until, settled_at, ended_at, created_at)
    VALUES ('s', 'b', 'running', 1, ?, ?, NULL, NULL, ?, NULL, ?)`).run(at(0, 10), at(0, 11), at(0, 10), at(0, 10));
  db.prepare('DELETE FROM schedule_blocks').run();
  assert.equal(readOpenLoops(db, at(0, 10), deps).homes.planned, 1);
});
