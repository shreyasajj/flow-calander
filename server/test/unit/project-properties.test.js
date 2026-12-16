process.env.TZ = process.env.PROJECT_TZ ?? 'UTC';
// Unit: projects as a portfolio, as a service (8a), by the real scheduler and stores on an in-memory
// database, driven by random sequences of what the owner and the clock do: a project's state set, a
// task made with and without a date, given a project and taken from one, done, deleted; a session
// started, paused, stopped; a replan; the clock moved. After every step the properties are judged
// through the ledger: PJ2 one rule decides what is planned (the input's tasks are exactly the open
// tasks plannable holds for, recomputed here from the rows; after a replan no block names a task
// outside it); PJ3 a date is never hidden (the open tasks with a date in the input, in the obligations
// and in what the nudges may name are those of a twin on which every project is active: the same database
// inside a savepoint that is rolled back, so no copy is held).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, planInput } from '../../src/scheduler.js';
import { readPlan } from '../../src/plan-store.js';
import { wantedAt } from '../../src/nudge-store.js';
import { startSession, changeSession, SessionError } from '../../src/focus-sessions.js';
import { STATES } from '../../src/portfolio.js';
import { seeded } from '../support/plan-corpus.js';
import { ledger, NOT_JUDGED } from '../support/ledger.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 2030-01-07 at 00:00 local. */
const MONDAY = new Date(2030, 0, 7).getTime();
const SEEDS = Number(process.env.PROJECT_SEEDS ?? 40);
const STEPS = 25;
const OPS = ['clock', 'clock', 'state', 'state', 'state', 'task', 'dated', 'give', 'take', 'done', 'delete', 'start', 'pause', 'stop', 'replan'];
const L = ledger();

let n = 0;
const uid = () => `id${++n}`;

function world(rnd, now) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const projects = Array.from({ length: int(1, 4) }, (_, i) => `p${i}`);
  for (const [i, id] of projects.entries()) db.prepare('INSERT INTO projects (id, name, color, created_at) VALUES (?, ?, ?, ?)').run(id, `Project ${i}`, '#123456', i);
  for (let i = int(3, 10); i > 0; i--) addTask(db, rnd, now, { dated: rnd() < 0.4, project: rnd() < 0.7 ? projects[int(0, projects.length - 1)] : null });
  return db;
}
function addTask(db, rnd, now, { dated, project }) {
  const id = uid();
  db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, priority, project_id, created_at, updated_at, version)
    VALUES (?, ?, ?, ?, 30, ?, ?, 'medium', ?, 0, 0, 1)`).run(id, `Task ${id}`, rnd() < 0.6 ? 'work' : 'personal', (1 + Math.floor(rnd() * 8)) * 30,
    dated ? now + (2 + Math.floor(rnd() * 70)) * H : null, dated && rnd() < 0.6 ? 'hard' : 'soft', project);
  return id;
}

/** The open tasks the rule says are planned, recomputed from the rows alone. */
function expectedIds(db, now) {
  const status = new Map(db.prepare('SELECT id, status FROM projects').all().map((p) => [p.id, p.status]));
  const open = db.prepare("SELECT task_id FROM focus_sessions WHERE open = 1").all().map((s) => s.task_id);
  const resting = db.prepare(`SELECT f.task_id FROM focus_sessions f WHERE f.rest_until > ?
    AND NOT EXISTS (SELECT 1 FROM focus_sessions g WHERE g.task_id = f.task_id AND (g.started_at > f.started_at OR (g.open = 1 AND g.id <> f.id)))`).all(now).map((s) => s.task_id);
  const held = new Set([...open, ...resting]);
  return db.prepare("SELECT id, project_id, deadline_ts FROM tasks WHERE status IN ('todo', 'in_progress')").all()
    .filter((t) => t.project_id === null || !status.has(t.project_id) || status.get(t.project_id) === 'active' || t.deadline_ts !== null || held.has(t.id))
    .map((t) => t.id).sort();
}

/** The dated open tasks seen by the input, the obligations and the nudges. */
function datedSeen(db, now, deps) {
  const { input, obligations, wanted } = wantedAt(db, now, deps);
  const dated = input.tasks.filter((t) => t.deadline_ts != null).map((t) => t.id).sort();
  return {
    input: dated,
    obligations: obligations.filter((o) => o.type === 'task').map((o) => o.id).sort(),
    named: [...new Set(wanted.filter((w) => w.subject?.type === 'task').map((w) => w.subject.id))].filter((id) => input.tasks.find((t) => t.id === id)?.deadline_ts != null).sort(),
  };
}

/** What `fn` sees on this database with every project active: a savepoint rolled back, no copy. */
function asTwin(db, fn) {
  db.exec('SAVEPOINT twin');
  try {
    db.prepare("UPDATE projects SET status = 'active'").run();
    return fn();
  } finally {
    db.exec('ROLLBACK TO twin; RELEASE twin');
  }
}

test(`projects as a portfolio, as a service (${SEEDS} seeds × ${STEPS} steps)`, () => {
  for (let s = 1; s <= SEEDS; s++) walk(s);
  for (const name of L.names()) L.expect(name);
});

function walk(seed) {
  const rnd = seeded(8100 + seed * 17);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  let now = MONDAY + Math.floor(rnd() * 5) * DAY + (7 + Math.floor(rnd() * 12)) * H;
  const db = world(rnd, now);
  const deps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: uid, emit: () => {}, actor: 'user' };
  replan(db, 'test', now, deps, { inputsChanged: true });
  const projects = () => db.prepare('SELECT id, status FROM projects').all();
  const openTasks = () => db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')").all();
  for (let k = 0; k < STEPS; k++) {
    const label = `seed ${seed} step ${k}`;
    const op = pick(OPS);
    let replanned = false;
    switch (op) {
      case 'clock': now += (1 + Math.floor(rnd() * 120)) * MIN; break;
      case 'state': {
        const p = pick(projects());
        const to = pick(STATES.filter((x) => x !== p.status));
        const before = planInput(db, now, deps).tasks.map((t) => t.id);
        db.prepare('UPDATE projects SET status = ?, status_at = ? WHERE id = ?').run(to, now, p.id);
        const after = planInput(db, now, deps).tasks.map((t) => t.id);
        if (before.some((id) => !after.includes(id))) L.tally('a task left the input');
        if (to !== 'active' && openTasks().some((t) => t.project_id === p.id && t.deadline_ts != null)) L.tally('a dated task stayed');
        L.tally(`state ${to}`);
        break;
      }
      case 'task': case 'dated': addTask(db, rnd, now, { dated: op === 'dated', project: rnd() < 0.7 ? pick(projects()).id : null }); break;
      case 'give': case 'take': {
        const t = pick(openTasks());
        if (t) db.prepare('UPDATE tasks SET project_id = ? WHERE id = ?').run(op === 'give' ? pick(projects()).id : null, t.id);
        break;
      }
      case 'done': case 'delete': {
        const t = pick(openTasks());
        if (!t) break;
        if (op === 'done') db.prepare("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?").run(now, t.id);
        else db.prepare('DELETE FROM tasks WHERE id = ?').run(t.id);
        break;
      }
      case 'start': {
        const t = pick(openTasks());
        if (!t) break;
        try {
          startSession(db, now, deps, { taskId: t.id });
        } catch (e) {
          if (!(e instanceof SessionError)) throw e;
          L.tally('a start refused');
          break;
        }
        replanned = true;
        const p = projects().find((x) => x.id === t.project_id);
        if (p && p.status !== 'active' && t.deadline_ts == null) L.tally('a session on a task not otherwise planned');
        break;
      }
      case 'pause': case 'stop': {
        const open = db.prepare('SELECT state FROM focus_sessions WHERE open = 1').get();
        if (!open || (op === 'pause' && open.state === 'paused')) break;
        try {
          changeSession(db, now, deps, op);
        } catch (e) {
          if (!(e instanceof SessionError)) throw e;
          L.tally('a change refused');
          break;
        }
        replanned = true;
        break;
      }
      case 'replan': replan(db, 'test', now, deps, { inputsChanged: true }); replanned = true; break;
      default: throw new Error(op);
    }
    const ids = planInput(db, now, deps).tasks.map((t) => t.id).sort();
    L.check('PJ2 one rule decides what is planned: the input is exactly the open tasks plannable holds for; after a replan no block names a task outside it', label, () => {
      assert.deepEqual(ids, expectedIds(db, now), `${label} after ${op}`);
      if (!replanned) return NOT_JUDGED;
      const outside = readPlan(db).blocks.filter((b) => b.end_ts > now && !ids.includes(b.task_id));
      assert.deepEqual(outside.map((b) => b.task_id), [], `${label}: blocks of tasks not planned`);
    });
    L.check('PJ3 a date is never hidden: the dated open tasks in the input, the obligations and what the nudges may name are those of a twin with every project active', label, () => {
      if (projects().every((p) => p.status === 'active')) return NOT_JUDGED;
      const mine = datedSeen(db, now, deps);
      const theirs = asTwin(db, () => datedSeen(db, now, deps));
      assert.deepEqual(mine.input, theirs.input, `${label}: the input`);
      assert.deepEqual(mine.obligations, theirs.obligations, `${label}: the obligations`);
      assert.ok(mine.named.every((id) => mine.input.includes(id)), `${label}: a nudge names a date the input does not hold`);
    });
  }
  db.close();
}

test('the walk is not trivial', () => {
  for (const name of ['a task left the input', 'a dated task stayed', 'a session on a task not otherwise planned', 'state paused', 'state idea', 'state active']) {
    assert.ok(L.count(name) >= 10, `${name}: ${L.count(name)}`);
  }
});
