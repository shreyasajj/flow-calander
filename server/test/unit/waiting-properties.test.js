process.env.TZ = process.env.WAITING_TZ ?? 'UTC';
// Unit: what waits, as a service (Phase 8b Task 24), by the real scheduler, stores and nudge pass on an
// in-memory database, driven by random sequences of what the owner and the clock do: a task made with
// and without a date, in and out of a project; a wait on a person begun with and without a follow-up,
// changed, cleared; a task put after another (also across projects, also so that an undo brings a
// circle back); the awaited task done by each path the walk can take (the task route's act, a focus
// session completed), reopened, deleted; a project paused and activated; a session started on a
// waiting task, stopped; the clock moved (minutes to days); the tick's nudge pass; a follow-up
// answered by each verb, twice, and after the wait changed; the tasks, the open loops and the projects
// read through the stores; the undo of a line; the database closed and opened. Its own file, so
// neither near-limit walk grows. After every step the rules of section H are judged through the
// ledger: PJ3 (a wait hides no date), PJ17–PJ25, N33 and N35. Tallies: tasks unplaced with a fresh
// plan, and active projects with no time ahead, as a share of active projects per reading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { reuseStatements } from '../support/statements.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, planInput, actOn } from '../../src/scheduler.js';
import { readPlan, getKv, revision } from '../../src/plan-store.js';
import { horizonEndOf } from '../../src/plan.js';
import { undo, UndoError } from '../../src/undo.js';
import { writeProfile } from '../../src/profile.js';
import { pass, wantedAt, answerNudge, waitOn, endWait } from '../../src/nudge-store.js';
import { startSession, changeSession, closeFor, planAfter, SessionError } from '../../src/focus-sessions.js';
import { changeProject, listProjects, withNotPlanned } from '../../src/projects-store.js';
import { readOpenLoops } from '../../src/loops-store.js';
import { WaitError } from '../../src/waiting.js';
import { NO_LONGER, movedWords, quote } from '../../src/nudge-words.js';
import { seeded, checkRuleCounts } from '../support/plan-corpus.js';
import { ledger, NOT_JUDGED } from '../support/ledger.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 2030-01-07 at 00:00 local. */
const MONDAY = new Date(2030, 0, 7).getTime();
const SEEDS = Number(process.env.WAITING_SEEDS ?? 24);
const STEPS = 40;
const OPS = ['clock', 'clock', 'clock', 'days', 'task', 'dated', 'wait', 'wait', 'wait', 'follow', 'follow', 'follow', 'follow', 'rewait', 'clear', 'clear', 'after', 'after', 'after', 'unafter', 'loop',
  'done', 'done', 'complete', 'reopen', 'delete', 'pause', 'activate', 'start', 'stop', 'arrived', 'arrived', 'later', 'later', 'changed', 'tick', 'tick', 'read', 'undo', 'undo', 'restart'];
/** The ops after which the tick's nudge pass runs. */
const PASS_AFTER = new Set(['clock', 'days', 'tick', 'undo', 'restart', 'pause', 'activate']);
/** The ops that only move the clock or run a tick (PJ18 a). */
const CLOCK_ONLY = new Set(['clock', 'days', 'tick']);
const PEOPLE = ['Sam', 'the bank', 'Legal', 'Ann'];
const L = ledger();
const who = { actor: 'user' };
const OPEN = "status IN ('todo', 'in_progress')";

let n = 0;
const uid = () => `id${++n}`;

function world(rnd, now) {
  const db = reuseStatements(new Database(':memory:'));
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { 'projects.active_limit': 3 } }, { now: 0 });
  const projects = ['p0', 'p1', 'p2'];
  for (const [i, id] of projects.entries()) db.prepare('INSERT INTO projects (id, name, color, created_at, status) VALUES (?, ?, ?, ?, ?)').run(id, `Project ${i}`, '#123456', now - [25, 10, 40][i] * DAY, i < 2 ? 'active' : 'paused');
  for (let i = 6 + Math.floor(rnd() * 7); i > 0; i--) insertTask(db, rnd, now, { dated: rnd() < 0.3, project: rnd() < 0.7 ? projects[Math.floor(rnd() * 3)] : null });
  return db;
}
function insertTask(db, rnd, now, { dated, project }) {
  const id = uid();
  db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, priority, project_id, created_at, updated_at, version)
    VALUES (?, ?, ?, ?, 30, ?, ?, 'medium', ?, ?, ?, 1)`).run(id, `Task ${id}`, rnd() < 0.6 ? 'work' : 'personal', (1 + Math.floor(rnd() * 6)) * 30,
    dated ? now + (2 + Math.floor(rnd() * 100)) * H : null, dated && rnd() < 0.6 ? 'hard' : 'soft', project, now, now);
  return id;
}

// ---------- the rule, worked out plainly from the rows (no call into waiting.js or portfolio.js) ----------

/** The ids of open tasks on a circle of after_task_id among open tasks. */
function plainCircle(open) {
  const byId = new Map(open.map((t) => [t.id, t]));
  const on = new Set();
  for (const t of open) {
    let id = t.after_task_id;
    for (let k = 0; id != null && byId.has(id) && k <= open.length; k++) {
      if (id === t.id) { on.add(t.id); break; }
      id = byId.get(id).after_task_id;
    }
  }
  return on;
}
/** The open tasks with a wait in force: text in waiting_on, or after an open task while not on a circle. */
function plainWaits(open) {
  const byId = new Map(open.map((t) => [t.id, t]));
  const circle = plainCircle(open);
  const out = new Map();
  for (const t of open) {
    const on = typeof t.waiting_on === 'string' && t.waiting_on.trim() !== '' ? t.waiting_on : null;
    const awaited = t.after_task_id != null && !circle.has(t.id) ? byId.get(t.after_task_id) : undefined;
    if (on || awaited) out.set(t.id, { on, after: awaited ? { id: awaited.id, title: awaited.title } : null });
  }
  return out;
}
const heldOf = (db) => new Set(db.prepare('SELECT task_id, ended_at, state FROM focus_sessions').all().filter((s) => s.ended_at === null && s.state !== 'ended').map((s) => s.task_id));
/** PJ17: the open tasks the rule of section B says are planned. */
function expectedIds(db) {
  const status = new Map(db.prepare('SELECT id, status FROM projects').all().map((p) => [p.id, p.status]));
  const open = db.prepare(`SELECT * FROM tasks WHERE ${OPEN}`).all();
  const waits = plainWaits(open);
  const held = heldOf(db);
  return open.filter((t) => held.has(t.id) || t.deadline_ts !== null || (!waits.has(t.id) && (t.project_id === null || !status.has(t.project_id) || status.get(t.project_id) === 'active')))
    .map((t) => t.id).sort();
}
const inputIds = (db, now, deps) => planInput(db, now, deps).tasks.map((t) => t.id).sort();
const ahead = (db, now) => new Set(db.prepare('SELECT task_id FROM schedule_blocks WHERE end_ts > ?').all(now).map((b) => b.task_id));
const stale = (db) => getKv(db, 'plan_dirty') !== undefined || !db.prepare('SELECT 1 FROM plans LIMIT 1').get();

/** The dated open tasks seen by the input, the obligations and the nudges (kinds other than follow_up). */
function datedSeen(db, now, deps) {
  const { input, obligations, wanted } = wantedAt(db, now, deps);
  const dated = input.tasks.filter((t) => t.deadline_ts != null).map((t) => t.id).sort();
  return {
    input: dated,
    obligations: obligations.filter((o) => o.type === 'task').map((o) => o.id).sort(),
    named: [...new Set(wanted.filter((w) => w.kind !== 'follow_up' && w.subject?.type === 'task').map((w) => w.subject.id))].filter((id) => !dated.includes(id) && input.tasks.some((t) => t.id === id && t.deadline_ts != null)),
  };
}
/** What `fn` sees with every project active and no task ever made to wait: a savepoint rolled back. */
function asTwin(db, fn) {
  db.exec('SAVEPOINT twin');
  try {
    db.prepare("UPDATE projects SET status = 'active'").run();
    db.prepare('UPDATE tasks SET waiting_on = NULL, waiting_since = NULL, follow_up_ts = NULL, after_task_id = NULL').run();
    return fn();
  } finally {
    db.exec('ROLLBACK TO twin; RELEASE twin');
  }
}
/** The tasks with a block ahead in a plan made afresh now: a savepoint rolled back. */
function afresh(db, now, deps) {
  db.exec('SAVEPOINT fresh');
  try {
    replan(db, 'test', now, deps, { inputsChanged: true });
    return ahead(db, now);
  } finally {
    db.exec('ROLLBACK TO fresh; RELEASE fresh');
  }
}
const changes = (db) => db.prepare('SELECT total_changes() AS n').get().n;
const lineCount = (db) => db.prepare('SELECT COUNT(*) AS n FROM journal').get().n;
const every = (db) => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));

test(`what waits, as a service (${SEEDS} seeds × ${STEPS} steps)`, () => {
  for (let s = 1; s <= SEEDS; s++) walk(s);
  const broken = L.broken();
  assert.equal(broken.length, 0, `${broken.length} rules break:\n${broken.join('\n')}`);
  for (const name of L.names()) L.expect(name);
  const share = L.count('active projects read') ? (L.count('active projects with no time ahead') / L.count('active projects read')).toFixed(3) : 'none';
  console.log(`tallies: ${JSON.stringify(Object.fromEntries(TALLIES.map((t) => [t, L.count(t)])))}; no time ahead per active project read: ${share}`);
});

function walk(seed) {
  const rnd = seeded(24000 + seed * 31);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  let now = MONDAY + Math.floor(rnd() * 5) * DAY + (8 + Math.floor(rnd() * 9)) * H;
  let db = world(rnd, now);
  const deps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: uid, emit: () => {}, actor: 'user' };
  replan(db, 'test', now, deps, { inputsChanged: true });
  const openTasks = () => db.prepare(`SELECT * FROM tasks WHERE ${OPEN} ORDER BY created_at, rowid`).all();
  const projects = () => db.prepare('SELECT * FROM projects ORDER BY created_at, rowid').all();
  const row = (id) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  const lines = [];
  const everFollowUp = new Set();
  const sentKeys = new Map();
  pass(db, now, deps);

  /** One change of the four columns through the service, judged as one act that comes back whole (PJ25). */
  const waitAct = (label, t, body) => {
    const image = row(t.id);
    const idsBefore = inputIds(db, now, deps);
    const count = lineCount(db);
    let out;
    try {
      out = waitOn(db, now, deps, t.id, body, who);
    } catch (e) {
      if (!(e instanceof WaitError)) throw e;
      return { refused: e.fields };
    }
    // The same value sent again: nothing changed, no line.
    if (!out.journal) return { refused: null, same: true };
    lines.push(out.journal.id);
    L.check('PJ25 a wait is one act and comes back whole: one line; its undo gives the row and the input back; a second undo is refused', label, () => {
      assert.equal(lineCount(db), count + 1, `${label}: one line`);
      const verb = db.prepare('SELECT verb FROM journal WHERE id = ?').get(out.journal.id).verb;
      assert.ok(['task.wait', 'task.release'].includes(verb), `${label}: ${verb}`);
      if (rnd() >= 0.3) return NOT_JUDGED;
      undo(db, out.journal.id, now, deps);
      // An undo stamps what it gives back with its own time and version (undo.js): the rest is as it was.
      const { updated_at: _a, version: _v, ...was } = image;
      const { updated_at: _b, version: _w, ...is } = row(t.id);
      assert.deepEqual(is, was, `${label}: the row as it was`);
      assert.deepEqual(inputIds(db, now, deps), idsBefore, `${label}: the input as it was`);
      assert.throws(() => undo(db, out.journal.id, now, deps), (e) => e instanceof UndoError, `${label}: a second undo`);
      L.tally('a wait undone');
      lines.pop();
    });
    return out;
  };
  /** An act on a task by the task route: the change, then the plan in the same act (index.js). */
  const routeAct = (verb, t, sql, args) => {
    const { journal, ...after } = actOn(db, { actor: 'user', verb, summary: `${t.title} ${verb}`, entity: { type: 'task', id: t.id } }, () => db.prepare(sql).run(...args), { makeId: uid, now: () => now });
    planAfter(db, 'task.changed', now, deps, after);
    lines.push(journal.id);
  };

  for (let k = 0; k < STEPS; k++) {
    const label = `seed ${seed} step ${k}`;
    const op = pick(OPS);
    const waitsBefore = [...plainWaits(openTasks()).keys()].sort();
    // The undated tasks a wait keeps out of the input now, and not held (PJ18 a).
    const keptOut = (() => {
      const input = new Set(inputIds(db, now, deps));
      const held = heldOf(db);
      const waits = plainWaits(openTasks());
      return openTasks().filter((t) => !input.has(t.id) && waits.has(t.id) && !held.has(t.id)).map((t) => t.id);
    })();
    const circleBefore = plainCircle(openTasks());
    let released = [];
    let begun = null;
    let undone = false;
    try {
      switch (op) {
        case 'clock': now += (1 + Math.floor(rnd() * 180)) * MIN; break;
        case 'days': now += (1 + Math.floor(rnd() * 3)) * DAY + Math.floor(rnd() * 12) * H; break;
        case 'task': case 'dated': {
          insertTask(db, rnd, now, { dated: op === 'dated', project: rnd() < 0.6 ? pick(projects()).id : null });
          replan(db, 'test', now, deps, { inputsChanged: true });
          break;
        }
        case 'wait': case 'follow': case 'rewait': {
          const pool = openTasks().filter((t) => (op === 'rewait') === (t.waiting_on != null));
          const t = pick(pool.length ? pool : openTasks());
          if (!t) break;
          const body = { waiting_on: pick(PEOPLE) };
          if (op === 'follow' || (op === 'rewait' && rnd() < 0.5)) {
            const r = rnd();
            body.follow_up_ts = now + (5 + Math.floor(rnd() * (r < 0.6 ? 90 : r < 0.85 ? 12 * 60 : 3 * 24 * 60))) * MIN;
          }
          const out = waitAct(label, t, body);
          if (out.refused) break;
          L.tally('a wait on a person begun');
          if (body.follow_up_ts) L.tally('a follow-up set');
          if (t.deadline_ts !== null) L.tally('a dated task made to wait');
          begun = t.id;
          break;
        }
        case 'clear': {
          const t = pick(openTasks().filter((x) => x.waiting_on != null));
          if (!t) break;
          const out = rnd() < 0.5 ? waitAct(label, t, { waiting_on: null }) : (() => {
            const r = endWait(db, now, deps, t.id, who);
            lines.push(r.journal.id);
            return r;
          })();
          if (out.refused) break;
          L.tally('a wait on a person cleared');
          released = [t.id];
          break;
        }
        case 'after': {
          const open = openTasks();
          const t = pick(open);
          // Now and then one that already waits on it: the link would close a circle.
          const behind = open.filter((x) => x.after_task_id === t?.id);
          const other = behind.length && rnd() < 0.3 ? pick(behind) : pick(open.filter((x) => x.id !== t?.id));
          if (!t || !other) break;
          const out = waitAct(label, t, { after_task_id: other.id });
          // PJ23: refused iff the chain of open tasks from the other leads back to this one.
          L.check('PJ23 no circle is made: a link is refused as circular iff the chain of open tasks leads back', label, () => {
            // The link it already has (an undo may have brought a circle back): kept as stored, unchecked.
            if (out.same) return NOT_JUDGED;
            const byId = new Map(open.map((x) => [x.id, x]));
            let id = other.id;
            let back = false;
            for (let s = 0; id != null && byId.has(id) && s <= open.length; s++) {
              if (id === t.id) { back = true; break; }
              id = byId.get(id).after_task_id;
            }
            assert.equal(out.refused?.after_task_id === 'circular', back, `${label}: ${t.id} after ${other.id}`);
          });
          if (out.refused) { L.tally('a circle refused'); break; }
          L.tally('a wait on a task begun');
          if (t.project_id !== other.project_id) L.tally('a wait across projects');
          begun = t.id;
          break;
        }
        case 'loop': {
          // A after B, then A after nothing, then B after A; the undo of the middle line brings the circle back.
          const [a, b] = [pick(openTasks()), pick(openTasks())];
          if (!a || !b || a.id === b.id) break;
          const first = waitAct(label, a, { after_task_id: b.id });
          if (first.refused || first.same) break;
          const middle = waitAct(label, row(a.id), { after_task_id: null });
          if (middle.refused || middle.same || lines.at(-1) !== middle.journal.id) break;
          const last = waitAct(label, row(b.id), { after_task_id: a.id });
          if (last.refused || last.same) break;
          try {
            undo(db, middle.journal.id, now, deps);
          } catch (e) {
            if (!(e instanceof UndoError)) throw e;
            break;
          }
          lines.splice(lines.indexOf(middle.journal.id), 1);
          undone = true;
          if (plainCircle(openTasks()).has(a.id)) L.tally('a circle brought back by an undo');
          break;
        }
        case 'unafter': {
          const t = pick(openTasks().filter((x) => x.after_task_id != null));
          if (!t) break;
          if (!waitAct(label, t, { after_task_id: null }).refused) released = [t.id];
          break;
        }
        case 'done': case 'complete': case 'delete': {
          // Mostly a task another waits on.
          const awaited = new Set(openTasks().map((x) => x.after_task_id).filter(Boolean));
          const open = openTasks();
          const t = pick(open.some((x) => awaited.has(x.id)) && rnd() < 0.8 ? open.filter((x) => awaited.has(x.id)) : open);
          if (!t) break;
          const waiters = open.filter((x) => x.after_task_id === t.id).map((x) => x.id);
          if (op === 'done') routeAct('task.done', t, "UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?", [now, t.id]);
          else if (op === 'delete') {
            closeFor(db, now, t.id, { deps, how: 'deleted', actor: 'user' });
            routeAct('task.delete', t, 'DELETE FROM tasks WHERE id = ?', [t.id]);
          } else {
            try {
              startSession(db, now, deps, { taskId: t.id });
              now += 5 * MIN;
              changeSession(db, now, deps, 'complete');
            } catch (e) {
              if (!(e instanceof SessionError)) throw e;
              break;
            }
            lines.length = 0;
          }
          if (waiters.length) L.tally(`the awaited task ended: ${op}`);
          released = waiters;
          break;
        }
        case 'reopen': {
          const t = db.prepare("SELECT * FROM tasks WHERE status = 'done' ORDER BY completed_at DESC LIMIT 1").get();
          if (!t) break;
          routeAct('task.reopen', t, "UPDATE tasks SET status = 'todo', completed_at = NULL WHERE id = ?", [t.id]);
          L.tally('a task reopened');
          break;
        }
        case 'pause': case 'activate': {
          const p = pick(projects().filter((x) => (op === 'pause') === (x.status === 'active')));
          if (!p) break;
          const out = changeProject(db, now, deps, p.id, { status: op === 'pause' ? 'paused' : 'active', force: true }, who);
          if (out.journal) lines.push(out.journal.id);
          break;
        }
        case 'start': {
          const waiting = openTasks().filter((x) => plainWaits(openTasks()).has(x.id));
          const t = pick(waiting.length && rnd() < 0.8 ? waiting : openTasks());
          if (!t) break;
          try {
            startSession(db, now, deps, { taskId: t.id });
          } catch (e) {
            if (!(e instanceof SessionError)) throw e;
            break;
          }
          if (waiting.includes(t)) L.tally('a session on a waiting task');
          lines.length = 0;
          break;
        }
        case 'stop': {
          if (!db.prepare('SELECT 1 FROM focus_sessions WHERE open = 1').get()) break;
          try {
            changeSession(db, now, deps, 'stop');
          } catch (e) {
            if (!(e instanceof SessionError)) throw e;
            break;
          }
          lines.length = 0;
          break;
        }
        case 'arrived': case 'later': {
          // Mostly one that was said (as the owner answers what they heard).
          const rows = db.prepare("SELECT * FROM nudges WHERE kind = 'follow_up' ORDER BY rowid DESC").all();
          const said = rows.filter((x) => x.sent_at !== null);
          const r = pick(said.length && rnd() < 0.8 ? said : rows);
          if (!r) break;
          answerBoth(label, r, op);
          break;
        }
        case 'changed': {
          // A follow-up said, its wait changed (cleared, another time, or another person), then answered before any pass.
          const r = pick(db.prepare("SELECT * FROM nudges WHERE kind = 'follow_up' AND status = 'sent'").all());
          const t = r && row(r.subject_id);
          if (!t || !['todo', 'in_progress'].includes(t.status) || t.waiting_on == null) break;
          const k = rnd();
          const out = waitAct(label, t, k < 0.4 ? { waiting_on: null } : k < 0.7 ? { follow_up_ts: now + DAY } : { waiting_on: PEOPLE.find((p) => p !== t.waiting_on) });
          if (out.refused || out.same) break;
          answerBoth(label, db.prepare('SELECT * FROM nudges WHERE id = ?').get(r.id), pick(['arrived', 'later']));
          break;
        }
        case 'tick': break;
        case 'read': read(label); break;
        case 'undo': {
          if (!lines.length) break;
          const id = rnd() < 0.7 ? lines.at(-1) : pick(lines.slice(-4));
          try {
            undo(db, id, now, deps);
            L.tally('an undo');
            undone = true;
          } catch (e) {
            if (!(e instanceof UndoError)) throw e;
          }
          lines.splice(lines.indexOf(id), 1);
          if (undone && [...plainCircle(openTasks())].some((x) => !circleBefore.has(x))) L.tally('a circle brought back by an undo');
          break;
        }
        case 'restart': {
          const image = db.serialize();
          db.close();
          db = reuseStatements(new Database(image));
          db.pragma('foreign_keys = ON');
          L.tally('a restart');
          break;
        }
        default: throw new Error(op);
      }
    } catch (e) {
      L.check('no step throws', `${label} ${op}`, () => { throw e; });
      continue;
    }
    for (const t of db.prepare('SELECT id FROM tasks WHERE follow_up_ts IS NOT NULL').all()) everFollowUp.add(t.id);

    const open = openTasks();
    const ids = inputIds(db, now, deps);
    L.check('PJ17 one rule decides, waits included: the input is exactly the open tasks the rule holds for, worked out from the rows; no block ahead names a task outside it', label, () => {
      assert.deepEqual(ids, expectedIds(db), `${label} after ${op}`);
      if (stale(db)) return NOT_JUDGED;
      const outside = [...ahead(db, now)].filter((id) => !ids.includes(id) && open.some((t) => t.id === id));
      assert.deepEqual(outside, [], `${label}: blocks of tasks not planned`);
    });
    L.check('PJ3 a date is never hidden, by a state or by a wait: the dated tasks of the input and the obligations are those of a twin where nothing waits and every project is active', label, () => {
      if (!open.some((t) => t.deadline_ts !== null && (t.waiting_on != null || t.after_task_id != null)) && projects().every((p) => p.status === 'active')) return NOT_JUDGED;
      const mine = datedSeen(db, now, deps);
      const theirs = asTwin(db, () => datedSeen(db, now, deps));
      assert.deepEqual(mine.input, theirs.input, `${label}: the input`);
      assert.deepEqual(mine.obligations, theirs.obligations, `${label}: the obligations`);
      assert.deepEqual(mine.named, [], `${label}: a nudge names a date the input does not hold`);
    });
    L.check('PJ18 a wait ends only by an act: a step that only moves the clock or ticks leaves the waits as they were, and what they kept out of the input out of it', label, () => {
      if (!CLOCK_ONLY.has(op)) return NOT_JUDGED;
      assert.deepEqual([...plainWaits(open).keys()].sort(), waitsBefore, `${label}`);
      const held = heldOf(db);
      for (const id of keptOut.filter((x) => !held.has(x))) assert.ok(!ids.includes(id), `${label}: ${id} planned by the clock`);
    });
    L.check('PJ18 the plan follows in the act that ends a wait: before any further step the stored blocks name the released task iff a plan made afresh names it', label, () => {
      const gone = released.filter((id) => open.some((t) => t.id === id) && !plainWaits(open).has(id));
      if (!gone.length || stale(db)) return NOT_JUDGED;
      const stored = ahead(db, now);
      const fresh = afresh(db, now, deps);
      const plans = expectedIds(db);
      for (const id of gone) {
        assert.equal(ids.includes(id), plans.includes(id), `${label}: ${id} released by ${op}: in the input`);
        assert.equal(stored.has(id), fresh.has(id), `${label}: ${id} released by ${op}`);
      }
      L.tally('a release judged against a fresh plan');
    });
    L.check('PJ18 a wait begun on an undated task that is not held leaves no block of it ahead', label, () => {
      const t = begun && row(begun);
      if (!t || t.deadline_ts !== null || heldOf(db).has(t.id) || !plainWaits(open).has(t.id)) return NOT_JUDGED;
      assert.ok(!ahead(db, now).has(t.id), `${label}: ${t.id}`);
    });
    L.check('PJ23 no circle is made but by an undo; a task on a circle is planned when the rest of the rule allows', label, () => {
      const circle = plainCircle(open);
      if (!undone) assert.ok([...circle].every((id) => circleBefore.has(id)), `${label}: a circle made by ${op}`);
      if (!circle.size) return NOT_JUDGED;
      const status = new Map(projects().map((p) => [p.id, p.status]));
      for (const t of open.filter((x) => circle.has(x.id) && x.waiting_on == null && (x.project_id === null || status.get(x.project_id) === 'active'))) {
        assert.ok(ids.includes(t.id), `${label}: ${t.id} on a circle is not planned`);
      }
    });

    // The tick's nudge pass, then what follow-ups were said.
    if (PASS_AFTER.has(op)) {
      const saidBefore = new Set(db.prepare("SELECT id FROM nudges WHERE kind = 'follow_up' AND sent_at IS NOT NULL").all().map((r) => r.id));
      pass(db, now, deps);
      L.check('N33 a follow-up is said once, at its time or after, and only for a wait that holds', label, () => {
        const rows = db.prepare("SELECT * FROM nudges WHERE kind = 'follow_up'").all();
        if (!rows.length) return NOT_JUDGED;
        for (const r of rows) {
          assert.ok(everFollowUp.has(r.subject_id), `${label}: a follow-up for ${r.subject_id}, which never had one`);
          if (r.sent_at === null) continue;
          const key = `${r.subject_id}:${r.fact}`;
          assert.ok(!sentKeys.has(key) || sentKeys.get(key) === r.sent_at, `${label}: ${key} said twice`);
          sentKeys.set(key, r.sent_at);
          assert.ok(r.sent_at >= Number(r.fact) && r.sent_at < r.expires_at, `${label}: ${key} said at ${r.sent_at}`);
          if (!saidBefore.has(r.id)) {
            const t = row(r.subject_id);
            assert.ok(t && ['todo', 'in_progress'].includes(t.status) && t.waiting_on != null && String(t.follow_up_ts) === r.fact, `${label}: ${key} said for a wait that does not hold`);
            L.tally(r.quiet ? 'a follow-up said quietly' : 'a follow-up said');
          }
        }
        for (const r of rows.filter((x) => x.status === 'pending' || x.status === 'held')) {
          const t = row(r.subject_id);
          assert.ok(t && ['todo', 'in_progress'].includes(t.status) && t.waiting_on != null && String(t.follow_up_ts) === r.fact, `${label}: ${r.key} still ${r.status}`);
          if (r.status === 'held') L.tally('a follow-up held');
        }
      });
    }
    if (rnd() < 0.5 || op === 'read') read(label);
  }
  db.close();

  /** The tasks, the open loops and the projects read through the stores, and judged (PJ19–PJ24). */
  function read(label) {
    const before = changes(db);
    const rev = revision(db);
    const open = openTasks();
    const tasks = withNotPlanned(db, db.prepare('SELECT * FROM tasks ORDER BY created_at').all());
    const loops = readOpenLoops(db, now, deps);
    const list = listProjects(db, now);
    L.check('PJ22 reading the tasks, the open loops and the projects changes no row and moves no revision', label, () => {
      assert.equal(changes(db), before, label);
      assert.equal(revision(db), rev, label);
    });
    const ids = new Set(inputIds(db, now, deps));
    const waits = plainWaits(open);
    const circle = plainCircle(open);
    const byId = new Map(open.map((t) => [t.id, t]));
    L.check('PJ19 it says why, on the task: not_planned iff not in the input, its reason waiting iff a wait keeps it out; waiting a recount from the rows', label, () => {
      for (const t of tasks.filter((x) => byId.has(x.id))) {
        assert.equal(Boolean(t.not_planned), !ids.has(t.id), `${label}: ${t.id} not_planned`);
        if (t.not_planned) assert.equal(t.not_planned.reason === 'waiting', waits.has(t.id), `${label}: ${t.id} ${t.not_planned.reason}`);
        const w = waits.get(t.id);
        const want = !w && !circle.has(t.id) ? undefined : {
          on: w?.on ?? null, after: w?.after ?? (circle.has(t.id) ? { id: t.after_task_id, title: byId.get(t.after_task_id).title } : null), since: t.waiting_since ?? null,
          follow_up_ts: w?.on ? t.follow_up_ts ?? null : null, planned: ids.has(t.id), circular: circle.has(t.id),
        };
        assert.deepEqual(t.waiting, want, `${label}: ${t.id} waiting`);
      }
    });
    // Homes, worked out plainly (PJ20).
    const held = heldOf(db);
    const blocks = ahead(db, now);
    const issues = readPlan(db).issues ?? [];
    const noRoom = new Set(issues.filter((i) => i.kind === 'no_room_in_horizon').map((i) => i.task_id));
    const issued = new Set(issues.filter((i) => i.kind !== 'no_room_in_horizon').map((i) => i.task_id));
    const horizonEnd = horizonEndOf(deps.getSettings(), now);
    const homeOf = (t) => {
      if (held.has(t.id) || blocks.has(t.id)) return 'planned';
      if (!ids.has(t.id)) return waits.has(t.id) ? 'waiting' : 'project_not_active';
      if (t.earliest_start_ts != null && t.earliest_start_ts >= horizonEnd) return 'starts_later';
      if (noRoom.has(t.id)) return 'no_room';
      if (t.done_minutes >= t.duration_minutes) return 'nothing_left';
      if (db.prepare('SELECT 1 FROM schedule_blocks WHERE task_id = ? AND end_ts <= ?').get(t.id, now)) return 'plan_due';
      return t.deadline_ts != null && issued.has(t.id) ? 'date_does_not_fit' : 'unplaced';
    };
    const homes = { planned: 0, waiting: 0, project_not_active: 0, starts_later: 0, no_room: 0, nothing_left: 0, plan_due: 0, date_does_not_fit: 0, unplaced: 0 };
    for (const t of open) homes[homeOf(t)] += 1;
    const group = (kind) => loops.groups.find((g) => g.kind === kind);
    L.check('PJ20 nothing has no home: one home each, the counts sum to the open tasks, unplaced lists exactly those, and makes the answer not complete', label, () => {
      assert.deepEqual(loops.homes, homes, label);
      const unplaced = open.filter((t) => homeOf(t) === 'unplaced').map((t) => t.id);
      assert.equal(group('unplaced')?.count ?? 0, unplaced.length, label);
      assert.ok((group('unplaced')?.items ?? []).every((x) => unplaced.includes(x.task_id)), label);
      if (unplaced.length) assert.equal(loops.complete, false, label);
      if (!stale(db)) {
        L.tally('an open task unplaced with a fresh plan', unplaced.length);
        // The causes the walk found for a task in the input with no block and no issue of no room (review M2), each a home now.
        for (const h of ['starts_later', 'plan_due', 'date_does_not_fit']) L.tally(`a home: ${h}`, homes[h]);
      }
    });
    L.check('PJ21 never complete with something unknown: unknowns a recount, complete iff none, the sentence begins so iff not complete', label, () => {
      const want = [...(stale(db) || homes.plan_due ? [{ type: 'plan_stale' }] : []), ...(homes.unplaced ? [{ type: 'unplaced', count: homes.unplaced }] : [])];
      assert.deepEqual(loops.unknowns, want, label);
      assert.equal(loops.complete, want.length === 0, label);
      assert.equal(loops.said.startsWith('I cannot be sure:'), !loops.complete, `${label}: ${loops.said}`);
      if (!loops.complete) assert.ok(!loops.said.includes('Nothing I know of is open'), label);
      L.tally(loops.complete ? 'the open loops read complete' : 'the open loops read not complete');
    });
    L.check('PJ22 what is listed is there: every item open now, each count a recount, at most five items, no empty group', label, () => {
      for (const g of loops.groups) {
        assert.ok(g.count > 0 && g.items.length <= 5 && g.items.length <= g.count, `${label}: ${g.kind}`);
        for (const x of g.items) if (x.task_id) assert.ok(byId.has(x.task_id), `${label}: ${g.kind} lists ${x.task_id}`);
      }
      assert.equal(group('waiting')?.count ?? 0, open.filter((t) => waits.has(t.id) || circle.has(t.id)).length, `${label}: waiting`);
      const listed = group('waiting')?.items ?? [];
      for (const x of listed) assert.equal(x.flags.includes('circular'), circle.has(x.task_id), `${label}: ${x.task_id} circular`);
    });
    const status = new Map(list.map((p) => [p.id, p]));
    L.check('PJ24 a mark\'s fact equals a recount from the rows and the stored blocks; only an active project has any; at most one of the first four', label, () => {
      const workedOn = new Set(db.prepare(`SELECT DISTINCT t.project_id AS id FROM tasks t WHERE t.project_id IS NOT NULL AND (t.completed_at IS NOT NULL
        OR t.done_minutes > 0 OR EXISTS (SELECT 1 FROM focus_sessions f WHERE f.task_id = t.id))`).all().map((r) => r.id));
      for (const p of list) {
        const mine = open.filter((t) => t.project_id === p.id);
        const left = (t) => Math.max(0, t.duration_minutes - (t.done_minutes ?? 0));
        const leftAll = mine.reduce((a, t) => a + left(t), 0);
        // Free: no date, no wait, able to start within the seven days (review L6).
        const free = mine.filter((t) => t.deadline_ts === null && !waits.has(t.id) && !(t.earliest_start_ts >= now + 7 * DAY)).reduce((a, t) => a + left(t), 0);
        if (mine.some((t) => t.deadline_ts === null && !waits.has(t.id) && t.earliest_start_ts >= now + 7 * DAY)) L.tally('a project with free work that starts after the week');
        const starts = db.prepare(`SELECT MIN(b.start_ts) AS at FROM schedule_blocks b JOIN tasks t ON t.id = b.task_id WHERE t.project_id = ? AND b.end_ts > ?`).get(p.id, now).at;
        const want = [];
        if (p.status === 'active') {
          const blocked = mine.length > 0 && mine.every((t) => waits.has(t.id));
          const days = Math.floor((now - (p.last_activity_at ?? p.created_at)) / DAY);
          if (blocked) want.push('blocked');
          else if (!mine.length) want.push('no_next');
          else if (free > 0 && !stale(db) && (starts == null || starts >= now + 7 * DAY)) want.push('no_time_ahead');
          else if (days >= 21) want.push('untouched');
          // Some of it done (review L5): a session on one of its tasks, a task completed, minutes done on an open one.
          const worked = workedOn.has(p.id);
          if (!blocked && worked && mine.length >= 1 && mine.length <= 2 && leftAll <= 120) want.push('nearly_done');
          // Phase 11, from the rows of the last fourteen days: time in focus with nothing finished, else
          // a project that grows (never beside nearly done).
          const from = now - 14 * DAY;
          const focus = Math.floor(db.prepare(`SELECT COALESCE(SUM(f.active_ms), 0) AS ms FROM focus_sessions f JOIN tasks t ON t.id = f.task_id
            WHERE t.project_id = ? AND f.ended_how IS NOT 'abandoned' AND f.started_at > ? AND f.started_at <= ?`).get(p.id, from, now).ms / MIN);
          const rows = db.prepare('SELECT status, completed_at, created_at FROM tasks WHERE project_id = ?').all(p.id);
          const doneRecently = rows.filter((t) => t.status === 'done' && t.completed_at > from && t.completed_at <= now).length;
          const added = rows.filter((t) => t.created_at > from && t.created_at <= now).length;
          if (focus >= 300 && doneRecently === 0 && mine.length >= 1) want.push('no_finish');
          else if (!want.includes('nearly_done') && added >= 4 && added >= 2 * doneRecently) want.push('growing');
          if (!blocked && !worked && mine.length >= 1 && mine.length <= 2 && leftAll <= 120) L.tally('a small project with nothing done yet');
          L.tally('active projects read');
          if (want.includes('no_time_ahead')) L.tally('active projects with no time ahead');
          for (const m of want) L.tally(`a mark: ${m}`);
        }
        assert.deepEqual(p.marks.map((m) => m.kind), want, `${label}: ${p.id} ${p.status}`);
        assert.ok(p.marks.filter((m) => ['blocked', 'no_next', 'no_time_ahead', 'untouched'].includes(m.kind)).length <= 1, label);
        assert.equal(status.get(p.id).waiting_tasks, mine.filter((t) => waits.has(t.id)).length, `${label}: ${p.id} waiting_tasks`);
      }
    });
  }

  /**
   * A follow-up answered by `verb` (N35): the page's answer here, and on a copy of this database the
   * same answer relayed (a notify token's, naming no task). Afterwards every table is equal but for
   * answered_via, the line's actor and what the call made; the second call of either reports the
   * first and writes nothing; for a wait that changed since, "That one no longer applies." and nothing written.
   */
  function answerBoth(label, r, verb) {
    const t = row(r.subject_id);
    const named = JSON.parse(r.reason).find((x) => x.term === 'waiting');
    const same = t && ['todo', 'in_progress'].includes(t.status) && t.waiting_on != null && t.waiting_since === named?.since
      && t.waiting_on.toLowerCase() === String(named.on).toLowerCase();
    const holds = same && (verb !== 'later' || String(t.follow_up_ts) === r.fact);
    const twin = reuseStatements(new Database(db.serialize()));
    twin.pragma('foreign_keys = ON');
    const before = changes(db);
    // Both calls make the same ids: the copy's call starts the counter where the first did.
    const mark = n;
    const page = answerNudge(db, now, deps, { id: r.id, verb, via: 'page', actor: 'user' });
    const made = n;
    n = mark;
    const relayed = answerNudge(twin, now, deps, { id: r.id, verb, via: 'home_assistant', actor: 'integration:relay', named: false });
    n = Math.max(n, made);
    L.check('N35 answered by id, for the wait it named, the same however it arrives', label, () => {
      const stripped = (d) => {
        const tables = every(d);
        tables.nudges = tables.nudges.map(({ answered_via: _v, ...x }) => x);
        tables.journal = tables.journal.map(({ actor: _a, ...x }) => x);
        // How long the planner took is measured by the wall clock: not something the call decides.
        tables.plans = tables.plans.map(({ duration_ms: _d, ...x }) => x);
        return tables;
      };
      if (r.status === 'answered') {
        assert.equal(page.already, true, `${label}: a second call reports the first`);
        assert.equal(changes(db), before, `${label}: and writes nothing`);
        L.tally(`a follow-up answered twice: ${verb}`);
      } else if (!holds) {
        // Whatever became of the row (review M4): the wait it named decides. Ask in a week for a wait
        // that holds with its follow-up moved says it waits; anything else no longer applies.
        const moved = same && verb === 'later';
        assert.equal(page.said, moved ? movedWords(quote(t.title)) : NO_LONGER, `${label}: ${r.id} for a wait that changed`);
        assert.equal(relayed.said, moved ? movedWords('this') : NO_LONGER, label);
        assert.equal(changes(db), before, `${label}: and writes nothing`);
        L.tally('a follow-up answered after the wait changed');
      } else {
        L.tally(FINAL_ROW.has(r.status) || now >= r.expires_at ? 'a follow-up answered after its row was gone' : `a follow-up answered: ${verb}`);
        if (page.journal) lines.push(page.journal.id);
      }
      const [a, b] = [stripped(twin), stripped(db)];
      for (const k of Object.keys(b)) assert.deepEqual(a[k], b[k], `${label}: the two databases differ in ${k}`);
      const again = changes(db);
      const second = answerNudge(db, now, deps, { id: r.id, verb, via: 'page', actor: 'user' });
      if (page.journal) assert.equal(second.already, true, `${label}: the second press`);
      assert.equal(changes(db), again, `${label}: a second press wrote`);
    });
    twin.close();
  }
}
const FINAL_ROW = new Set(['answered', 'withdrawn', 'resolved', 'expired', 'baseline']);

const TALLIES = ['a wait on a person begun', 'a follow-up set', 'a wait on a person cleared', 'a wait on a task begun', 'a wait across projects', 'a circle refused', 'a dated task made to wait',
  'the awaited task ended: done', 'the awaited task ended: complete', 'the awaited task ended: delete', 'a task reopened', 'a circle brought back by an undo', 'a session on a waiting task',
  'a follow-up said', 'a follow-up said quietly', 'a follow-up held', 'a follow-up answered: arrived', 'a follow-up answered: later', 'a follow-up answered twice: arrived', 'a follow-up answered twice: later',
  'a follow-up answered after the wait changed', 'a follow-up answered after its row was gone', 'the open loops read complete', 'the open loops read not complete', 'a mark: blocked', 'a mark: no_next', 'a mark: no_time_ahead', 'a mark: untouched',
  'a mark: nearly_done', 'a small project with nothing done yet', 'a project with free work that starts after the week', 'a wait undone', 'a release judged against a fresh plan', 'an undo', 'a restart', 'an open task unplaced with a fresh plan', 'a home: starts_later', 'a home: plan_due', 'a home: date_does_not_fit', 'active projects read', 'active projects with no time ahead'];

test('the walk is not trivial', () => {
  // Floors a little under the measured default walk (24 seeds, 2026-12-17: 209, 125, 34, 57, 42, 1, 77, 11, 3, 8, 7, 7, 6, 13, 5,
  // 8, 5, 5, 8, 3, 2, 499, 32, 111, 171, 9, 239, 192, 115, 51, 46, 26; review L5: nearly_done 50, 142 small ones with nothing done yet); more seeds would pass the 600 MB peak (40 seeds: 688 MB).
  const floors = {
    'a wait on a person begun': 190, 'a follow-up set': 110, 'a wait on a person cleared': 28, 'a wait on a task begun': 50, 'a wait across projects': 35, 'a circle refused': 1,
    'a dated task made to wait': 65, 'the awaited task ended: done': 9, 'the awaited task ended: complete': 2, 'the awaited task ended: delete': 6, 'a task reopened': 5,
    'a circle brought back by an undo': 5, 'a session on a waiting task': 4, 'a follow-up said': 10, 'a follow-up said quietly': 4, 'a follow-up held': 6,
    'a follow-up answered: arrived': 4, 'a follow-up answered: later': 4, 'a follow-up answered twice: arrived': 6, 'a follow-up answered twice: later': 2,
    'a follow-up answered after the wait changed': 1, 'the open loops read complete': 450, 'the open loops read not complete': 25, 'a mark: blocked': 95, 'a mark: no_next': 150,
    'a mark: no_time_ahead': 7, 'a mark: untouched': 200, 'a mark: nearly_done': 40, 'a small project with nothing done yet': 100, 'a wait undone': 100, 'a release judged against a fresh plan': 45, 'a home: plan_due': 75, 'an undo': 40, 'a restart': 22,
  };
  for (const [name, floor] of Object.entries(floors)) assert.ok(L.count(name) >= floor, `${name}: ${L.count(name)}`);
});

// Each rule is judged on the same cases as when recorded (key "waiting"): a change that makes a rule
// judge less fails here. UPDATE_RULE_COUNTS=1 records it.
test('every rule is judged on the cases it was judged on before', (t) => {
  if (process.env.WAITING_SEEDS) return t.skip('a walk of other than the default seeds is not recorded');
  checkRuleCounts('waiting', L, ['an open task unplaced with a fresh plan', 'active projects with no time ahead']);
});
