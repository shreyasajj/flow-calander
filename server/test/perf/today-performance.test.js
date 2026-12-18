process.env.TZ = 'UTC';
// Performance: reading Today and the list of obligations for 200 tasks over 30 days, by the CPU
// clock (the lowest of nine after one to warm up), judged against a yardstick read before and after
// (plan-corpus.js withinBudget: not judged on a machine more than three times slower). Run after the
// unit files, one file at a time, so nothing else shares the machine (package.json "test").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { readToday, readObligations } from '../../src/today.js';
import { listProjects, withNotPlanned } from '../../src/projects-store.js';
import { readOpenLoops } from '../../src/loops-store.js';
import { scenario, ids, withinBudget } from '../support/plan-corpus.js';

const hours = (days, start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: days.includes(d), start, end }]));
const SETTINGS = { horizonDays: 30, workHours: hours(['mon', 'tue', 'wed', 'thu', 'fri'], '09:00', '17:00'), personalHours: hours(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], '18:00', '22:00') };

test('today for 200 tasks over 30 days is composed within 30 ms, the whole list of obligations within 150, the 40 projects within Today\'s 30, the open loops within twice Today', (t) => {
  const input = scenario(1, { tasks: 200, events: 60, horizonDays: 30, with: { hard: 0.5 } });
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: false } }, { now: 0 });
  applyHours(db, 'work', SETTINGS.workHours, { now: 0, makeId: ids('w') });
  applyHours(db, 'personal', SETTINGS.personalHours, { now: 0, makeId: ids('w') });
  const insertTask = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, earliest_start_ts, created_at)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @deadline_kind, @earliest_start_ts, @created_at)`);
  const insertEvent = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, all_day, created_at) VALUES (@id, @title, @start_ts, @end_ts, 0, 1)');
  for (const t of input.tasks) insertTask.run({ title: t.id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, earliest_start_ts: null, created_at: 1, ...t, deadline_kind: t.deadline_kind ?? 'soft' });
  // 8a: 40 projects, every active, each task in one; the notes on each task are its project's too.
  const project = db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES (?, ?, '#123456', ?)");
  for (let i = 0; i < 40; i++) project.run(`p${i}`, `Project ${i}`, i);
  input.tasks.forEach((t, i) => db.prepare('UPDATE tasks SET project_id = ? WHERE id = ?').run(`p${i % 40}`, t.id));
  for (const e of input.events) insertEvent.run({ id: e.id, title: e.title, start_ts: e.start_ts, end_ts: e.end_ts });
  // 8a: Today reads the resume of its next action; 400 notes on the tasks make it a real read.
  const note = db.prepare("INSERT INTO checkpoints (id, task_id, project_id, text, next, created_at, updated_at) VALUES (?, ?, ?, 'Worked on it. Next: more.', 'Next: more', ?, ?)");
  input.tasks.forEach((t, i) => { for (const k of [0, 1]) note.run(`c${i}-${k}`, t.id, `p${i % 40}`, input.now - (i + k) * 60000, input.now - (i + k) * 60000); });
  const deps = { getSettings: () => SETTINGS, refreshSeries: () => {}, makeId: ids('id'), emit: () => {} };
  replan(db, 'test', input.now, deps);
  const today = withinBudget(t, 'Today', () => readToday(db, input.now, deps), 30, { quiet: 18.5 });
  if (!today.judged) return;
  // The whole list checks more of its starts with the planner (obligations.js), and still within 150 ms.
  withinBudget(t, 'the list of obligations', () => readObligations(db, input.now, deps), 150, { runs: 5, quiet: 37 });
  // 8a: GET /api/projects reads within Today's budget. 8b (Task 18): with waiting_tasks, next_block_at
  // and the marks, recorded on the quiet machine at 0.39–0.40 ms against 8a's 0.35–0.37 (2026-12-17);
  // a doubling of that fails.
  // Read in batches of 20 (Phase 13 B1), six quiet runs on 2026-12-18 (yardstick 1.70 to 1.89 ms), ms per call: 0.4754, 0.4613, 0.4632, 0.4650,
  // 0.4664, 0.4651; recorded as the highest rounded up to two digits (it was 0.4), so a limit of 0.72.
  // The rise is a feature's, not the clock's grain: read the same way (batches of 20, three runs, 2026-12-18)
  // 0.37 to 0.38 ms at 090fd60, where 0.40 was set, and up to 8d97fa9; 0.45 to 0.48 from cfff156 (marks
  // for time going in with nothing finished, and for a project that grows); 0.46 at 83f728b.
  withinBudget(t, 'the list of projects', () => listProjects(db, input.now), 30, { quiet: 0.48, batch: 20 });
  // 8b: GET /api/tasks with `waiting` and `not_planned` on each row: 0.35 ms on the quiet machine (2026-12-17).
  // Read in batches of 20 (Phase 13 B1), six quiet runs on 2026-12-18 (yardstick 1.70 to 1.89 ms), ms per call: 0.3011, 0.3019, 0.2950, 0.3002, 0.3154,
  // 0.3115; recorded as 0.32 (it was 0.4), so a limit of 0.48.
  withinBudget(t, 'the list of tasks', () => withNotPlanned(db, db.prepare('SELECT * FROM tasks ORDER BY created_at').all()), 30, { quiet: 0.32, batch: 20 });
  // 8b (Task 14): GET /api/open-loops holds one Today reading and the list of projects; within twice
  // the Today reading measured beside it.
  withinBudget(t, 'the open loops', () => readOpenLoops(db, input.now, deps), () => 2 * today.lowest);
  // 8b review: the list of projects with waits to read. 40 tasks wait on someone, 40 come after another
  // task (each after the next one of its project), and 10 of those after a chain of five tasks of no
  // project, so each chain is followed by key (review L7). Recorded on the quiet machine at 0.51 ms
  // (2026-12-17); judged as every budget here, scaled by the yardstick.
  const loose = db.prepare("INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_kind, created_at) VALUES (?, ?, 'medium', 'todo', 'work', 60, 30, 'soft', 1)");
  const after = db.prepare('UPDATE tasks SET after_task_id = ?, waiting_since = 1 WHERE id = ?');
  input.tasks.forEach((task, i) => {
    if (i < 40) db.prepare("UPDATE tasks SET waiting_on = 'Sam', waiting_since = 1 WHERE id = ?").run(task.id);
    else if (i < 70) after.run(input.tasks[i + 40].id, task.id);
    else if (i < 80) {
      for (let k = 0; k < 5; k++) loose.run(`loose${i}-${k}`, `Loose ${i}-${k}`);
      for (let k = 0; k < 4; k++) after.run(`loose${i}-${k + 1}`, `loose${i}-${k}`);
      after.run(`loose${i}-0`, task.id);
    }
  });
  const read = listProjects(db, input.now);
  assert.ok(read.reduce((n, p) => n + p.waiting_tasks, 0) >= 80, 'the waits are read');
  withinBudget(t, 'the list of projects with waits', () => listProjects(db, input.now), 30, { quiet: 0.55 });
});
