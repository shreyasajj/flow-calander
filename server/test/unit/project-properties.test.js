process.env.TZ = process.env.PROJECT_TZ ?? 'UTC';
// Unit: projects as a portfolio, as a service (8a), by the real scheduler and stores on an in-memory
// database, driven by random sequences of what the owner and the clock do: a project made, renamed,
// given each state (with and without force and instead), deleted; a task made with and without a
// date, given a project and taken from one, done, deleted; a session started, paused, stopped; a note
// added by each path (on a task, on a project, with nothing named), changed, deleted; a replan; the
// clock moved; the journal's undo of the last line; the database closed and opened. The tick's nudge
// pass runs after the clock moved, a change of state, an undo and a restart. After every step the properties are judged through the ledger:
// PJ2 one rule decides what is planned; PJ3 a date is never hidden (a twin on which every project is
// active: the same database inside a savepoint that is rolled back, so no copy is held; it also covers
// the nudges' side of a date kept by a pause); PJ4 a change
// of state is one act and comes back whole; PJ5 the limit asks, once, and writes nothing when it asks;
// PJ7 a note is the owner's words; PJ9 the resume is the newest that applies, and only that; PJ11
// nothing new speaks; PJ14 deleting a project takes its notes in its line and its undo gives each back,
// deleting a task keeps a note that has a project and removes one that has not.
// (PJ1 is the upgrade: migrate.test.js and projects-compat.test.js.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { reuseStatements } from '../support/statements.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, planInput, actOn } from '../../src/scheduler.js';
import { readPlan } from '../../src/plan-store.js';
import { undo, UndoError } from '../../src/undo.js';
import { writeProfile, profileValues } from '../../src/profile.js';
import { pass, wantedAt } from '../../src/nudge-store.js';
import { KINDS } from '../../src/nudges.js';
import { startSession, changeSession, closeFor, SessionError } from '../../src/focus-sessions.js';
import { STATES, sentencesOf } from '../../src/portfolio.js';
import {
  createProject, changeProject, deleteProject, ProjectError, addCheckpoint, changeCheckpoint, removeCheckpoint, readResume, releaseTaskNotes,
} from '../../src/projects-store.js';
import { seeded, checkRuleCounts } from '../support/plan-corpus.js';
import { ledger, NOT_JUDGED } from '../support/ledger.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 2030-01-07 at 00:00 local. */
const MONDAY = new Date(2030, 0, 7).getTime();
const SEEDS = Number(process.env.PROJECT_SEEDS ?? 30);
const STEPS = 40;
const OPS = ['clock', 'clock', 'make', 'make', 'make', 'rename', 'state', 'state', 'state', 'state', 'state', 'state', 'state', 'state', 'activate', 'activate', 'activate', 'activate', 'activate', 'delete_project',
  'task', 'dated', 'give', 'take', 'done', 'delete_task', 'start', 'pause', 'stop', 'note', 'note', 'note', 'note', 'note', 'note', 'note', 'renote', 'unnote', 'unnote', 'unnote',
  'replan', 'undo', 'restart'];
/** The ops after which the tick's nudge pass runs (PJ11 is about what a change of state leaves). */
const PASS_AFTER = new Set(['clock', 'state', 'activate', 'undo', 'restart']);
const NOTES = ['Got the containers building. Next time I need to check the reverse proxy configuration.', 'Fixed the build', '  Lunch first; still need to call Sam  ',
  'next, the docs!\nTo do: ship it?', 'The next door neighbour called.', 'नमस्ते. Next: पढ़ना', `Next step: ${'x'.repeat(320)}`, 'Then I need to rest. Then I have to write it up.'];
const L = ledger();
const who = { actor: 'user' };

let n = 0;
const uid = () => `id${++n}`;

function world(rnd, now) {
  const db = reuseStatements(new Database(':memory:'));
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { 'projects.active_limit': 1 + Math.floor(rnd() * 3) } }, { now: 0 });
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const projects = Array.from({ length: int(2, 5) }, (_, i) => `p${i}`);
  for (const [i, id] of projects.entries()) {
    db.prepare('INSERT INTO projects (id, name, color, created_at, status) VALUES (?, ?, ?, ?, ?)').run(id, `Project ${i}`, '#123456', i, i < 2 ? 'active' : ['active', 'paused', 'idea'][int(0, 2)]);
  }
  for (let i = int(6, 14); i > 0; i--) insertTask(db, rnd, now, { dated: rnd() < 0.4, project: rnd() < 0.8 ? projects[int(0, projects.length - 1)] : null });
  return db;
}
function insertTask(db, rnd, now, { dated, project }) {
  const id = uid();
  db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, priority, project_id, created_at, updated_at, version)
    VALUES (?, ?, ?, ?, 30, ?, ?, 'medium', ?, ?, ?, 1)`).run(id, `Task ${id}`, rnd() < 0.6 ? 'work' : 'personal', (1 + Math.floor(rnd() * 8)) * 30,
    dated ? now + (2 + Math.floor(rnd() * 70)) * H : null, dated && rnd() < 0.6 ? 'hard' : 'soft', project, now, now);
  return id;
}

/**
 * The open tasks the rule says are planned, recomputed from the rows alone. Held: the task of a
 * session that has not ended (its row has no end), read here from the facts and not by the
 * product's own query; a task resting after a stop is not held.
 */
function expectedIds(db) {
  const status = new Map(db.prepare('SELECT id, status FROM projects').all().map((p) => [p.id, p.status]));
  const unended = db.prepare('SELECT task_id, ended_at, state FROM focus_sessions').all().filter((s) => s.ended_at === null && s.state !== 'ended');
  assert.ok(unended.length <= 1, 'at most one session has not ended');
  const held = new Set(unended.map((s) => s.task_id));
  return db.prepare("SELECT id, project_id, deadline_ts FROM tasks WHERE status IN ('todo', 'in_progress')").all()
    .filter((t) => t.project_id === null || !status.has(t.project_id) || status.get(t.project_id) === 'active' || t.deadline_ts !== null || held.has(t.id))
    .map((t) => t.id).sort();
}
const inputIds = (db, now, deps) => planInput(db, now, deps).tasks.map((t) => t.id).sort();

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
/** The newest note that applies to a task, from the rows: its own, or its project's. */
function newestFor(db, task) {
  return db.prepare(`SELECT id FROM checkpoints WHERE task_id = ? OR (? IS NOT NULL AND project_id = ?) ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(task.id, task.project_id, task.project_id)?.id ?? null;
}
const changes = (db) => db.prepare('SELECT total_changes() AS n').get().n;
const lineCount = (db) => db.prepare('SELECT COUNT(*) AS n FROM journal').get().n;

test(`projects as a portfolio, as a service (${SEEDS} seeds × ${STEPS} steps)`, () => {
  for (let s = 1; s <= SEEDS; s++) walk(s);
  // Every rule that breaks is named, each on its line (review: a mutation names the rule that catches it).
  const broken = L.broken();
  assert.equal(broken.length, 0, `${broken.length} rules break:\n${broken.join('\n')}`);
  for (const name of L.names()) L.expect(name);
});

function walk(seed) {
  const rnd = seeded(8100 + seed * 17);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  let now = MONDAY + Math.floor(rnd() * 5) * DAY + (7 + Math.floor(rnd() * 12)) * H;
  let db = world(rnd, now);
  const deps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: uid, emit: () => {}, actor: 'user' };
  replan(db, 'test', now, deps, { inputsChanged: true });
  const projects = () => db.prepare('SELECT * FROM projects ORDER BY created_at, rowid').all();
  const openTasks = () => db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')").all();
  const notes = () => db.prepare('SELECT * FROM checkpoints').all();
  let lastLine = null;
  // A task's edit replans, as each route does.
  const changed = () => {
    replan(db, 'test', now, deps, { inputsChanged: true });
    return true;
  };
  pass(db, now, deps);

  for (let k = 0; k < STEPS; k++) {
    const label = `seed ${seed} step ${k}`;
    const op = pick(OPS);
    let replanned = false;
    let paused = null;
    const resumesBefore = new Map(openTasks().map((t) => [t.id, newestFor(db, t)]));
    try {
      switch (op) {
        case 'clock': now += (1 + Math.floor(rnd() * 120)) * MIN; break;
        case 'make': {
          const body = { name: `Made ${uid()}`, ...(rnd() < 0.8 ? { status: rnd() < 0.8 ? 'active' : 'idea' } : {}), ...(rnd() < 0.2 ? { force: true } : {}) };
          const active = projects().filter((p) => p.status === 'active').length;
          const refused = body.status === 'active' && !body.force && active >= profileValues(db).projects.limit;
          limitCase(label, () => createProject(db, now, deps, body, who), refused, body);
          lastLine = null;
          break;
        }
        case 'rename': {
          const p = pick(projects());
          if (!p) break;
          const out = changeProject(db, now, deps, p.id, { name: `${p.name}!`, color: '#00b894', note: 'Why: because.' }, who);
          L.check('PJ13 a request naming no state changes no state and is never refused', label, () => assert.equal(out.project.status, p.status));
          lastLine = out.journal?.id ?? lastLine;
          break;
        }
        case 'state': case 'activate': {
          const p = pick(projects());
          if (!p) break;
          // A state op mostly pauses what is active (the change that takes work out of the plan).
          const to = op === 'activate' ? 'active' : p.status === 'active' && rnd() < 0.6 ? 'paused' : pick(STATES.filter((x) => x !== p.status));
          const others = projects().filter((x) => x.status === 'active' && x.id !== p.id);
          const body = { status: to };
          if (to === 'active' && rnd() < 0.25) body.force = true;
          else if (to === 'active' && others.length && rnd() < 0.35) body.instead = pick(others).id;
          const refused = to === 'active' && p.status !== 'active' && !body.force && !body.instead && others.length >= profileValues(db).projects.limit;
          const idsBefore = inputIds(db, now, deps);
          const rowBefore = db.prepare('SELECT * FROM projects WHERE id = ?').get(p.id);
          const lines = lineCount(db);
          const out = limitCase(label, () => changeProject(db, now, deps, p.id, body, who), refused, body);
          if (!out?.journal) break;
          // A change of state replans inside its act; a request that changes nothing does not.
          replanned = Boolean(out.schedule);
          lastLine = out.journal.id;
          const idsAfter = inputIds(db, now, deps);
          if (to !== 'active' && idsBefore.some((id) => !idsAfter.includes(id))) {
            L.tally('a pause with a task leaving the input');
            paused = idsBefore.filter((id) => !idsAfter.includes(id));
          }
          if (to !== 'active' && out.left.dated.length) L.tally('a dated task stayed');
          L.check('PJ4 a change of state is one act and comes back whole: one line; its undo gives the row and the input back; a second undo is refused', label, () => {
            assert.equal(lineCount(db), lines + 1, `${label}: one line`);
            assert.ok(out.schedule && out.left, `${label}: schedule and left`);
            if (rnd() >= 0.3) return NOT_JUDGED;
            undo(db, out.journal.id, now, deps);
            assert.deepEqual(db.prepare('SELECT * FROM projects WHERE id = ?').get(p.id), rowBefore, `${label}: the row as it was`);
            assert.deepEqual(inputIds(db, now, deps), idsBefore, `${label}: the input as it was`);
            assert.throws(() => undo(db, out.journal.id, now, deps), (e) => e instanceof UndoError, `${label}: a second undo`);
            L.tally('a state undone');
            lastLine = null;
            paused = null;
          });
          break;
        }
        case 'delete_project': {
          const withNotes = projects().filter((x) => db.prepare('SELECT 1 FROM checkpoints WHERE project_id = ?').get(x.id));
          const p = pick(withNotes.length && rnd() < 0.8 ? withNotes : projects());
          if (!p || rnd() < 0.5) break;
          const mine = db.prepare('SELECT * FROM checkpoints WHERE project_id = ? ORDER BY id').all(p.id);
          const { journal } = deleteProject(db, now, deps, p.id, who);
          L.check('PJ14 a project\'s deletion removes its notes in the same line, and its undo gives each back with its id', label, () => {
            assert.equal(db.prepare('SELECT COUNT(*) AS n FROM checkpoints WHERE project_id = ?').get(p.id).n, 0);
            for (const c of mine) assert.equal(db.prepare('SELECT 1 FROM checkpoints WHERE id = ?').get(c.id), undefined, `${label}: ${c.id} outlived its project`);
            const imaged = db.prepare("SELECT row_id FROM journal_changes WHERE entry_id = ? AND tbl = 'checkpoints'").all(journal.id).map((r) => r.row_id).sort();
            assert.deepEqual(imaged, mine.map((c) => c.id).sort(), `${label}: each note in the line`);
            if (!mine.length) return NOT_JUDGED;
            if (rnd() < 0.5) {
              undo(db, journal.id, now, deps);
              // An undo stamps what it gives back with its own time (undo.js): the rest is as it was.
              const bare = (rows) => rows.map(({ updated_at: _u, ...c }) => c);
              assert.deepEqual(bare(db.prepare('SELECT * FROM checkpoints WHERE project_id = ? ORDER BY id').all(p.id)), bare(mine), `${label}: given back`);
              assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
              L.tally('a project with notes deleted and given back');
            }
          });
          lastLine = null;
          break;
        }
        case 'task': case 'dated': {
          const project = rnd() < 0.8 ? pick(projects())?.id ?? null : null;
          insertTask(db, rnd, now, { dated: op === 'dated', project });
          replanned = changed();
          break;
        }
        case 'give': case 'take': {
          const t = pick(openTasks());
          if (t) db.prepare('UPDATE tasks SET project_id = ? WHERE id = ?').run(op === 'give' ? pick(projects())?.id ?? null : null, t.id);
          replanned = changed();
          break;
        }
        case 'done': {
          const t = pick(openTasks());
          if (t) db.prepare("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?").run(now, t.id);
          replanned = changed();
          break;
        }
        case 'delete_task': {
          // Mostly a task with notes, so the rule has something to judge.
          const noted = openTasks().filter((x) => db.prepare('SELECT 1 FROM checkpoints WHERE task_id = ?').get(x.id));
          const t = pick(noted.length && rnd() < 0.8 ? noted : openTasks());
          if (!t) break;
          const own = db.prepare('SELECT * FROM checkpoints WHERE task_id = ?').all(t.id);
          // As the route does (index.js): its session ends first, then one act.
          closeFor(db, now, t.id, { deps, how: 'deleted', actor: 'user' });
          actOn(db, { actor: 'user', verb: 'task.delete', summary: `${t.title} deleted`, entity: { type: 'task', id: t.id } }, () => {
            releaseTaskNotes(db, t.id);
            db.prepare('DELETE FROM tasks WHERE id = ?').run(t.id);
          }, { makeId: uid, now: () => now });
          replanned = changed();
          L.check('PJ14 a task\'s deletion keeps a note that has a project and removes one that has not', label, () => {
            if (!own.length) return NOT_JUDGED;
            for (const c of own) {
              const after = db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(c.id);
              if (c.project_id) assert.deepEqual([after?.project_id, after?.task_id], [c.project_id, null], `${label}: ${c.id} kept`);
              else assert.equal(after, undefined, `${label}: ${c.id} removed`);
            }
          });
          lastLine = null;
          break;
        }
        case 'start': {
          // Often work put down: an undated task of a project that is not active (review H1).
          const putDown = openTasks().filter((x) => x.deadline_ts === null && projects().some((p) => p.id === x.project_id && p.status !== 'active'));
          const t = pick(putDown.length && rnd() < 0.75 ? putDown : openTasks());
          if (!t) break;
          try {
            startSession(db, now, deps, { taskId: t.id });
            // Mostly it is stopped ten minutes in, and the clock is left past its rest: the
            // case where a rest planted blocks no replan would take back.
            if (putDown.includes(t) && rnd() < 0.75) {
              now += 10 * MIN;
              changeSession(db, now, deps, 'stop');
              L.tally('a stop on a task of a project not active');
            }
          } catch (e) {
            if (!(e instanceof SessionError)) throw e;
            break;
          }
          replanned = true;
          lastLine = null;
          break;
        }
        case 'pause': case 'stop': {
          const open = db.prepare('SELECT state FROM focus_sessions WHERE open = 1').get();
          if (!open || (op === 'pause' && open.state === 'paused')) break;
          try {
            changeSession(db, now, deps, op);
          } catch (e) {
            if (!(e instanceof SessionError)) throw e;
            break;
          }
          replanned = true;
          lastLine = null;
          break;
        }
        case 'note': {
          const path = pick(['task', 'project', 'project', 'none']);
          const sent = pick(NOTES);
          const body = { text: sent, source: pick(['typed', 'said', 'phone']) };
          if (path === 'task') body.task_id = pick(openTasks())?.id;
          if (path === 'project') body.project_id = pick(projects())?.id;
          let out;
          try {
            out = addCheckpoint(db, now, deps, body, who);
          } catch (e) {
            if (!(e instanceof ProjectError) || !['needs_subject', 'invalid_request'].includes(e.code)) throw e;
            L.tally('a note with nothing to belong to');
            break;
          }
          const c = out.checkpoint;
          L.tally('a note kept');
          if (c.next) L.tally('a note with a next step');
          L.check('PJ7 a note is the owner\'s words: the text as sent, trimmed; next null or a sentence of it; the resume less its frame a prefix or a sentence of it', label, () => {
            assert.equal(c.text, sent.trim());
            assert.ok(c.next === null || (c.text.includes(c.next) && sentencesOf(c.text).includes(c.next)), `${label}: ${c.next}`);
            const task = c.task_id ? db.prepare('SELECT id, project_id FROM tasks WHERE id = ?').get(c.task_id) : null;
            const resume = task ? readResume(db, now, { taskId: task.id }, { spoken: rnd() < 0.5 }) : readResume(db, now, { projectId: c.project_id });
            assert.equal(resume.checkpoint_id, c.id, `${label}: the newest`);
            const said = resume.said.slice(resume.said.indexOf(': ') + 2).replace(/…$/, '');
            assert.ok(c.text.startsWith(said) || sentencesOf(c.text).some((s) => s.startsWith(said)), `${label}: ${resume.said}`);
          });
          lastLine = out.journal.id;
          break;
        }
        case 'renote': {
          const c = pick(notes());
          if (!c) break;
          const out = changeCheckpoint(db, now, deps, c.id, { text: pick(NOTES) }, who);
          lastLine = out.journal?.id ?? lastLine;
          break;
        }
        case 'unnote': {
          // Half the time the newest note of all: the one most likely to be some task's resume.
          const c = rnd() < 0.5 ? db.prepare('SELECT * FROM checkpoints ORDER BY created_at DESC, rowid DESC LIMIT 1').get() : pick(notes());
          if (!c) break;
          lastLine = removeCheckpoint(db, now, deps, c.id, who).journal.id;
          // Each task whose resume was this note and is now the one before it.
          L.tally('a resume changed after a deletion', openTasks().filter((t) => resumesBefore.get(t.id) === c.id && newestFor(db, t) !== null).length);
          break;
        }
        case 'replan': replan(db, 'test', now, deps, { inputsChanged: true }); replanned = true; break;
        case 'undo': {
          if (!lastLine) break;
          try {
            undo(db, lastLine, now, deps);
            L.tally('an undo');
          } catch (e) {
            if (!(e instanceof UndoError)) throw e;
          }
          lastLine = null;
          replanned = true;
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

    const ids = inputIds(db, now, deps);
    L.check('PJ2 one rule decides what is planned: the input is exactly the open tasks plannable holds for; after a replan no block names a task outside it', label, () => {
      assert.deepEqual(ids, expectedIds(db), `${label} after ${op}`);
      if (!replanned) return NOT_JUDGED;
      const outside = readPlan(db).blocks.filter((b) => b.end_ts > now && !ids.includes(b.task_id));
      assert.deepEqual(outside.map((b) => b.task_id), [], `${label}: blocks of tasks not planned`);
      // The stored rows too, not only the plan as read: no block of an undated task of a project that is
      // not active, other than the open session's, whatever its rest says.
      const stray = db.prepare(`SELECT b.task_id FROM schedule_blocks b JOIN tasks t ON t.id = b.task_id JOIN projects p ON p.id = t.project_id
        WHERE b.end_ts > ? AND p.status <> 'active' AND t.deadline_ts IS NULL AND t.status IN ('todo', 'in_progress')`).all(now).map((b) => b.task_id)
        .filter((id) => !expectedIds(db).includes(id));
      assert.deepEqual(stray, [], `${label}: stored blocks of work put down`);
    });
    L.check('PJ3 a date is never hidden: the dated open tasks in the input, the obligations and what the nudges may name are those of a twin with every project active', label, () => {
      if (projects().every((p) => p.status === 'active')) return NOT_JUDGED;
      const mine = datedSeen(db, now, deps);
      const theirs = asTwin(db, () => datedSeen(db, now, deps));
      assert.deepEqual(mine.input, theirs.input, `${label}: the input`);
      assert.deepEqual(mine.obligations, theirs.obligations, `${label}: the obligations`);
      assert.ok(mine.named.every((id) => mine.input.includes(id)), `${label}: a nudge names a date the input does not hold`);
    });
    L.check('PJ9 the resume is the newest that applies, and only that: for every open task, its newest note or its project\'s', label, () => {
      for (const t of openTasks()) {
        const want = newestFor(db, t);
        const got = readResume(db, now, { taskId: t.id });
        assert.equal(got?.checkpoint_id ?? null, want, `${label}: ${t.id}`);
        if (got) {
          const c = db.prepare('SELECT task_id, project_id FROM checkpoints WHERE id = ?').get(got.checkpoint_id);
          assert.ok(c.task_id === t.id || (t.project_id !== null && c.project_id === t.project_id), `${label}: another project's note`);
        }
      }
    });

    // The tick's nudge pass, then what was said and pending.
    const pendingBefore = new Map(db.prepare("SELECT id, subject_id FROM nudges WHERE status = 'pending' AND subject_type = 'task'").all().map((r) => [r.id, r.subject_id]));
    if (PASS_AFTER.has(op)) pass(db, now, deps);
    L.check('PJ11 nothing new speaks: every row is of a known kind and names no project or note; after a pause what was pending about a task that left the input is no longer pending (a date stays: PJ3)', label, () => {
      for (const r of db.prepare('SELECT kind, reason, subject_type FROM nudges').all()) {
        // Every row's kind is one of Phase 7's: this walk never waits, so a follow_up row here is a break (8b).
        assert.ok(KINDS.includes(r.kind) && r.kind !== 'follow_up', `${label}: ${r.kind}`);
        assert.ok(!['project', 'checkpoint'].includes(r.subject_type), `${label}: ${r.subject_type}`);
        assert.doesNotMatch(r.reason ?? '', /project|checkpoint/, `${label}: ${r.reason}`);
      }
      if (!paused) return NOT_JUDGED;
      const left = new Set(paused);
      for (const [id, task] of pendingBefore) {
        if (!left.has(task)) continue;
        const now2 = db.prepare('SELECT status FROM nudges WHERE id = ?').get(id);
        assert.notEqual(now2?.status, 'pending', `${label}: ${id} about ${task} still pending`);
      }
    });
  }
  db.close();

  /** One request that may be refused by the limit (PJ5): refused iff the rule says so, and then nothing is written. */
  function limitCase(label, fn, refused, body) {
    const before = changes(db);
    const lines = lineCount(db);
    let out = null;
    let threw = null;
    try {
      out = fn();
    } catch (e) {
      if (!(e instanceof ProjectError)) throw e;
      threw = e;
    }
    L.check('PJ5 the limit asks, once, and writes nothing when it asks: refused iff active is named, the others reach the limit, and neither force nor instead is given', label, () => {
      assert.equal(threw?.code === 'over_limit', refused, `${label}: ${JSON.stringify(body)} ${threw?.code ?? 'carried out'}`);
      if (threw && threw.code !== 'over_limit') throw threw;
      if (refused) {
        assert.equal(changes(db), before, `${label}: a refusal changed a row`);
        L.tally('an activation refused');
        return;
      }
      if (!out?.journal) return;
      const line = db.prepare('SELECT reason FROM journal WHERE id = ?').get(out.journal.id);
      if (body.force && line.reason) {
        assert.equal(JSON.parse(line.reason).override, 'over_limit');
        L.tally('an activation forced over the limit');
      }
      if (body.instead) {
        const rows = db.prepare("SELECT row_id FROM journal_changes WHERE entry_id = ? AND tbl = 'projects'").all(out.journal.id).map((r) => r.row_id);
        assert.ok(rows.includes(body.instead), `${label}: the one paused instead is in the line`);
        assert.equal(lineCount(db), lines + 1);
        L.tally('an activation instead of another');
      }
    });
    return out;
  }
}

test('the walk is not trivial', () => {
  // Floors a little under the measured default walk (30 seeds: 65, 102, 55, 23, 26, 187, 121, 21, 84, 24, 14):
  // more seeds to reach the plan's figures would pass the 600 MB peak this walk is held to.
  const floors = {
    'a pause with a task leaving the input': 50, 'a dated task stayed': 80, 'an activation refused': 45, 'an activation forced over the limit': 12,
    'an activation instead of another': 18, 'a note kept': 150, 'a note with a next step': 95, 'a resume changed after a deletion': 16, 'a state undone': 55, 'a restart': 18,
    'a stop on a task of a project not active': 10,
  };
  for (const [name, floor] of Object.entries(floors)) assert.ok(L.count(name) >= floor, `${name}: ${L.count(name)}`);
});

// Each rule is judged on the same cases as when recorded (test/unit/fixtures/plan-rule-counts.json, key
// "projects"): a change that makes a rule judge less fails here. UPDATE_RULE_COUNTS=1 records it.
test('every rule is judged on the cases it was judged on before', (t) => {
  if (process.env.PROJECT_SEEDS) return t.skip('a walk of other than the default seeds is not recorded');
  checkRuleCounts('projects', L, []);
});
