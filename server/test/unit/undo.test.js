process.env.TZ = process.env.UNDO_TZ ?? 'UTC';
// Unit: taking an act back (src/undo.js) on an in-memory database planned by the real scheduler.
// Known cases first; then properties over generated sequences of acts: undoing an act at once gives
// back every row of every journaled table and the plan's blocks; a refused undo changes nothing;
// undo twice is undo once; work recorded after an act is never erased. undo-zone.test.js runs the
// same in two more zones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { act, getLine, quoted, prune, IMAGES_KEPT_MS } from '../../src/journal.js';
import { undo, UndoError, COMPENSATORS, describeBlocked, thingsMoved, newTimes } from '../../src/undo.js';
import { replan, planBefore, changeDays, latestPlanId } from '../../src/scheduler.js';
import { JOURNALED } from '../../src/journal-triggers.js';
import { seeded } from '../support/plan-corpus.js';
import { resetMyDay } from '../../src/reset.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 2030-01-07 at 10:00 local. */
const T0 = new Date(2030, 0, 7, 10).getTime();

let n = 0;
const uid = () => `id${++n}`;
function fresh() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  return db;
}
const deps = (actor = 'user') => ({ getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: uid, emit: () => {}, actor });
/** An act as a route makes it: the plan before kept, the write as one act, then the replan, linked. */
function doing(db, now, verb, summary, write, { planOnly = false, replanOptions = {} } = {}) {
  const before = planBefore(db);
  const out = act(db, { actor: 'user', verb, summary, planBefore: before, planOnly, entity: { type: 'task', id: 'x' } }, write, { makeId: uid, now: () => now });
  if (out.journal) {
    replan(db, verb, now, deps(), { inputsChanged: true, ...replanOptions });
    db.prepare('UPDATE journal SET plan_id = ? WHERE id = ?').run(latestPlanId(db), out.journal.id);
  }
  return out;
}
const addTask = (db, now, fields = {}) => {
  const id = fields.id ?? uid();
  return doing(db, now, 'task.create', 'added', () => db.prepare(`INSERT INTO tasks (id, title, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, priority, created_at, updated_at, version)
    VALUES (@id, @title, @duration_minutes, 30, @deadline_ts, @deadline_kind, @priority, @now, @now, 1)`).run({ title: `Task ${id}`, duration_minutes: 90, deadline_ts: null, deadline_kind: 'soft', priority: 'medium', ...fields, id, now }));
};
const edit = (db, now, id, set) => doing(db, now, 'task.update', 'changed', () => db.prepare(`UPDATE tasks SET ${Object.keys(set).map((k) => `${k} = @${k}`).join(', ')}, version = version + 1, updated_at = @now WHERE id = @id`).run({ ...set, now, id }));

/** Every journaled table's rows (bookkeeping aside), and the blocks (ids and times). */
function dump(db) {
  const out = {};
  for (const table of Object.keys(JOURNALED)) {
    out[table] = db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all().map(({ version: _v, updated_at: _u, ...row }) => (table === 'schedule_blocks' ? { ...row, plan_id: null } : row));
  }
  return out;
}

// ---------- known cases ----------

test('a deleted task comes back with its id, its fields and a higher version, and is planned again', () => {
  const db = fresh();
  addTask(db, T0, { id: 't1', title: 'Report', deadline_ts: T0 + 2 * DAY, deadline_kind: 'hard' });
  const before = dump(db);
  const { journal } = doing(db, T0 + MIN, 'task.delete', 'deleted', () => db.prepare("DELETE FROM tasks WHERE id = 't1'").run());
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM schedule_blocks').get().n, 0);
  const out = undo(db, journal.id, T0 + 2 * MIN, deps());
  assert.deepEqual(dump(db), before);
  assert.equal(db.prepare("SELECT version FROM tasks WHERE id = 't1'").get().version, 2);
  assert.ok(out.schedule.blocks.some((b) => b.task_id === 't1'));
  assert.deepEqual(out.undone, { id: journal.id, summary: 'deleted' });
  assert.deepEqual(out.journal, { id: out.journal.id, summary: 'Took back: deleted', undoable: false });
  assert.equal(getLine(db, journal.id).undone_at, T0 + 2 * MIN);
  assert.equal(getLine(db, out.journal.id).undo_of, journal.id);
});

test('a task with two ended sessions, deleted and taken back, has both sessions again', () => {
  // The delete takes its sessions with it (ON DELETE CASCADE); their images bring them back, in an
  // order the deferred key allows.
  const db = fresh();
  addTask(db, T0, { id: 't1', title: 'Report' });
  const session = db.prepare("INSERT INTO focus_sessions (id, task_id, state, ended_how, started_at, planned_end, until, ended_at, active_ms, settled_at, counted_minutes, created_at) VALUES (?, 't1', 'ended', 'stopped', ?, ?, ?, ?, ?, ?, ?, ?)");
  session.run('f1', T0 - 3 * H, T0 - 2 * H, T0 - 2 * H, T0 - 2 * H, H, T0 - 2 * H, 60, T0 - 3 * H);
  session.run('f2', T0 - H, T0 - 30 * MIN, T0 - 30 * MIN, T0 - 40 * MIN, 20 * MIN, T0 - 40 * MIN, 20, T0 - H);
  const before = dump(db);
  const { journal } = doing(db, T0 + MIN, 'task.delete', 'deleted', () => db.prepare("DELETE FROM tasks WHERE id = 't1'").run());
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM focus_sessions').get().n, 0);
  undo(db, journal.id, T0 + 2 * MIN, deps());
  assert.deepEqual(dump(db).focus_sessions, before.focus_sessions);
  assert.deepEqual(db.prepare('SELECT id FROM focus_sessions ORDER BY id').all().map((r) => r.id), ['f1', 'f2']);
});

test('a task marked done is open again, and a changed deadline goes back while a title edited since stays', () => {
  const db = fresh();
  addTask(db, T0, { id: 't1', title: 'Report' });
  const done = edit(db, T0 + MIN, 't1', { status: 'done', completed_at: T0 + MIN });
  undo(db, done.journal.id, T0 + 2 * MIN, deps());
  assert.deepEqual(db.prepare("SELECT status, completed_at FROM tasks WHERE id = 't1'").get(), { status: 'todo', completed_at: null });
  const dated = edit(db, T0 + 3 * MIN, 't1', { deadline_ts: T0 + DAY });
  edit(db, T0 + 4 * MIN, 't1', { title: 'Report v2' });
  undo(db, dated.journal.id, T0 + 5 * MIN, deps());
  assert.deepEqual(db.prepare("SELECT title, deadline_ts FROM tasks WHERE id = 't1'").get(), { title: 'Report v2', deadline_ts: null });
});

test('a row changed since is never overwritten: the undo is refused whole, says what changed, and changes nothing', () => {
  const db = fresh();
  addTask(db, T0, { id: 't1', title: 'Report' });
  addTask(db, T0, { id: 't2', title: 'Slides' });
  const both = doing(db, T0 + MIN, 'task.update', 'both', () => db.prepare("UPDATE tasks SET duration_minutes = 120, version = version + 1 WHERE id IN ('t1', 't2')").run());
  edit(db, T0 + 2 * MIN, 't2', { duration_minutes: 45 });
  const before = dump(db);
  const total = db.prepare('SELECT total_changes() AS n');
  const was = total.get().n;
  assert.throws(() => undo(db, both.journal.id, T0 + 3 * MIN, deps()), (e) => {
    assert.equal(e.code, 'moved_on');
    assert.deepEqual(e.blocked, [{ table: 'tasks', row_id: 't2', title: 'Slides', why: 'changed', fields: ['duration_minutes'] }]);
    assert.match(e.message, /‘Slides’ was changed after it\. Nothing was changed\./);
    return true;
  });
  assert.equal(total.get().n, was);
  assert.deepEqual(dump(db), before);
  assert.equal(getLine(db, both.journal.id).undone_at, null);
});

test('nothing is applied when one of five rows is blocked', () => {
  const db = fresh();
  for (let i = 1; i <= 5; i++) addTask(db, T0, { id: `t${i}` });
  const all = doing(db, T0 + MIN, 'task.delete', 'five deleted', () => db.prepare('DELETE FROM tasks').run());
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t3', 'Again', 1)").run();
  assert.throws(() => undo(db, all.journal.id, T0 + 2 * MIN, deps()), (e) => e.code === 'moved_on' && e.blocked.length === 1 && e.blocked[0].why === 'exists');
  assert.deepEqual(db.prepare('SELECT id FROM tasks').all(), [{ id: 't3' }]);
});

test('one of the rows an act made was deleted since: the others go', () => {
  const db = fresh();
  const made = doing(db, T0, 'capture.sort', 'two tasks', () => {
    db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('a', 'A', 1), ('b', 'B', 1)").run();
  });
  doing(db, T0 + MIN, 'task.delete', 'deleted', () => db.prepare("DELETE FROM tasks WHERE id = 'a'").run());
  undo(db, made.journal.id, T0 + 2 * MIN, deps());
  assert.deepEqual(db.prepare('SELECT id FROM tasks').all(), []);
});

test('a project deleted with its tasks unassigned: the project and the assignments come back; a project gone meanwhile is noted', () => {
  const db = fresh();
  doing(db, T0, 'project.create', 'p', () => db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('p1', 'Home', '#fff', 1)").run());
  addTask(db, T0, { id: 't1' });
  db.prepare("UPDATE tasks SET project_id = 'p1' WHERE id = 't1'").run();
  const before = dump(db);
  const gone = doing(db, T0 + MIN, 'project.delete', 'Project ‘Home’ deleted', () => db.prepare("DELETE FROM projects WHERE id = 'p1'").run());
  undo(db, gone.journal.id, T0 + 2 * MIN, deps());
  assert.deepEqual(dump(db).tasks, before.tasks);
  assert.deepEqual(dump(db).projects, before.projects);
  // Deleted with the task first: the task comes back without the project.
  const task = doing(db, T0 + 3 * MIN, 'task.delete', 'deleted', () => db.prepare("DELETE FROM tasks WHERE id = 't1'").run());
  db.prepare("DELETE FROM projects WHERE id = 'p1'").run();
  const out = undo(db, task.journal.id, T0 + 4 * MIN, deps());
  assert.equal(db.prepare("SELECT project_id FROM tasks WHERE id = 't1'").get().project_id, null);
  assert.deepEqual(out.notes, ['‘Task t1’ came back without its project, which was deleted since.']);
});

test('a pin taken back after its block has passed or moved is refused as missing', () => {
  const db = fresh();
  addTask(db, T0, { id: 't1' });
  const block = db.prepare('SELECT id FROM schedule_blocks LIMIT 1').get();
  const pin = doing(db, T0 + MIN, 'block.pin', 'pinned', () => db.prepare('UPDATE schedule_blocks SET locked = 1 WHERE id = ?').run(block.id));
  db.prepare('DELETE FROM schedule_blocks WHERE id = ?').run(block.id);
  assert.throws(() => undo(db, pin.journal.id, T0 + 2 * MIN, deps()), (e) => e.code === 'moved_on' && e.blocked[0].why === 'missing');
  assert.equal(describeBlocked([{ title: null, why: 'missing' }, { why: 'changed' }]), 'Something it changed is gone, and 1 more.');
});

test('a day type set for Thursday goes back and Thursday is planned again; a day started by mistake can be started again', () => {
  const db = fresh();
  addTask(db, T0, { id: 't1', duration_minutes: 600 });
  const before = dump(db);
  const thursday = '2030-01-10';
  const typed = doing(db, T0 + MIN, 'day.type', 'Thursday is a day off', () => db.prepare("INSERT INTO day_overrides (day, day_profile_id, created_at) VALUES (?, 'day_off', 1)").run(thursday));
  undo(db, typed.journal.id, T0 + 2 * MIN, deps());
  assert.deepEqual(dump(db), before);
  const started = doing(db, T0 + 3 * MIN, 'day.start', 'Day started', () => db.prepare("INSERT INTO day_state (day, started_at, start_source, created_at) VALUES ('2030-01-07', ?, 'app', ?)").run(T0, T0));
  undo(db, started.journal.id, T0 + 4 * MIN, deps());
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM day_state').get().n, 0);
});

test('an extra window taken back forgets the plan its removal would give back', () => {
  const db = fresh();
  addTask(db, T0, { id: 't1', duration_minutes: 900, deadline_ts: T0 + DAY, deadline_kind: 'hard' });
  const before = dump(db);
  const { value: { journal } } = changeDays(db, T0 + MIN, deps(), () => act(db, { actor: 'user', verb: 'day.hours', summary: 'longer', planBefore: planBefore(db) }, () => {
    db.prepare("INSERT INTO day_windows (id, day, start_minute, end_minute, area, created_at) VALUES ('w1', '2030-01-07', 1080, 1260, 'work', 1)").run();
  }, { makeId: uid, now: () => T0 + MIN }), { release: false, remember: 'day_window_plan:w1' });
  assert.ok(db.prepare("SELECT 1 FROM kv WHERE key = 'day_window_plan:w1'").get());
  undo(db, journal.id, T0 + 2 * MIN, deps());
  assert.equal(db.prepare("SELECT 1 FROM kv WHERE key = 'day_window_plan:w1'").get(), undefined);
  assert.deepEqual(dump(db), before);
});

test('refusals: unknown, not undoable, an undo, twice, and too old', () => {
  const db = fresh();
  addTask(db, T0, { id: 't1' });
  const code = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof UndoError); return [e.code, e.why ?? null]; } return null; };
  assert.deepEqual(code(() => undo(db, 'nope', T0, deps())), ['not_found', null]);
  const audit = act(db, { actor: 'user', verb: 'event.update', summary: 'Gym', images: false, whyNot: 'repeating' }, () => db.prepare("INSERT INTO settings (key, value) VALUES ('x', '1')").run(), { makeId: uid, now: () => T0 });
  assert.deepEqual(code(() => undo(db, audit.journal.id, T0, deps())), ['not_undoable', 'repeating']);
  const failure = db.prepare("INSERT INTO journal (id, ts, actor, kind, verb, summary, undoable) VALUES ('f', ?, 'user', 'failure', 'x', 'x', 1)").run(T0);
  assert.ok(failure);
  assert.deepEqual(code(() => undo(db, 'f', T0, deps())), ['not_undoable', 'audit']);
  const e = edit(db, T0 + MIN, 't1', { title: 'B' });
  const first = undo(db, e.journal.id, T0 + 2 * MIN, deps());
  assert.deepEqual(code(() => undo(db, e.journal.id, T0 + 3 * MIN, deps())), ['already_undone', null]);
  assert.deepEqual(code(() => undo(db, first.journal.id, T0 + 3 * MIN, deps())), ['not_undoable', 'is_undo']);
  const late = edit(db, T0 + 4 * MIN, 't1', { title: 'C' });
  assert.deepEqual(code(() => undo(db, late.journal.id, T0 + 4 * MIN + IMAGES_KEPT_MS + 1, deps())), ['too_old', 'too_old']);
  // Pruned: its images are gone and it is stored as not undoable; still too old, not "cannot".
  prune(db, T0 + 4 * MIN + IMAGES_KEPT_MS + 1);
  assert.deepEqual(code(() => undo(db, late.journal.id, T0 + 4 * MIN + IMAGES_KEPT_MS + 1, deps())), ['too_old', 'too_old']);
});

test('a compensator takes the place of the images when one is registered for the verb', () => {
  const db = fresh();
  addTask(db, T0, { id: 't1' });
  const e = edit(db, T0 + MIN, 't1', { title: 'B' });
  db.prepare("UPDATE journal SET verb = 'test.compensated' WHERE id = ?").run(e.journal.id);
  COMPENSATORS.set('test.compensated', (d) => { d.prepare("UPDATE tasks SET title = 'Compensated' WHERE id = 't1'").run(); return ['done by hand']; });
  try {
    const out = undo(db, e.journal.id, T0 + 2 * MIN, deps());
    assert.deepEqual(out.notes, ['done by hand']);
    assert.equal(db.prepare("SELECT title FROM tasks WHERE id = 't1'").get().title, 'Compensated');
    COMPENSATORS.set('test.compensated', () => undefined);
    const again = edit(db, T0 + 3 * MIN, 't1', { title: 'C' });
    db.prepare("UPDATE journal SET verb = 'test.compensated' WHERE id = ?").run(again.journal.id);
    assert.deepEqual(undo(db, again.journal.id, T0 + 4 * MIN, deps()).notes, []);
  } finally {
    COMPENSATORS.delete('test.compensated');
  }
});

test('a plan-only act is taken back by its plan before; later, what is still valid is kept and it says how many', () => {
  const db = fresh();
  addTask(db, T0, { id: 't1', duration_minutes: 300 });
  addTask(db, T0, { id: 't2', duration_minutes: 300, priority: 'low' });
  const blocks = () => db.prepare('SELECT id, task_id, start_ts, end_ts FROM schedule_blocks ORDER BY start_ts').all();
  const before = blocks();
  const fresh1 = doing(db, T0 + MIN, 'plan.fresh', 'Planned afresh', () => {}, { planOnly: true, replanOptions: { fresh: true } });
  db.prepare("UPDATE tasks SET priority = 'asap' WHERE id = 't2'").run();
  replan(db, 'test', T0 + MIN, deps(), { inputsChanged: true });
  db.prepare("UPDATE tasks SET priority = 'low' WHERE id = 't2'").run();
  const out = undo(db, fresh1.journal.id, T0 + 2 * MIN, deps());
  assert.deepEqual(blocks().map((b) => [b.id, b.start_ts]), before.map((b) => [b.id, b.start_ts]));
  // Everything back: nothing more is said.
  assert.deepEqual(out.notes, []);
  const late = doing(db, T0 + 3 * MIN, 'plan.fresh', 'again', () => {}, { planOnly: true, replanOptions: { fresh: true } });
  const out2 = undo(db, late.journal.id, T0 + 3 * H, deps());
  assert.ok(out2.notes.every((note) => /^(1 thing has a new time|\d+ things have new times)\.$/.test(note)), JSON.stringify(out2.notes));
});

test('an undo raises the version, so an older copy is refused on its next save', () => {
  const db = fresh();
  addTask(db, T0, { id: 't1' });
  const e = edit(db, T0 + MIN, 't1', { title: 'B' });
  const held = db.prepare("SELECT version FROM tasks WHERE id = 't1'").get().version;
  undo(db, e.journal.id, T0 + 2 * MIN, deps());
  assert.ok(db.prepare("SELECT version FROM tasks WHERE id = 't1'").get().version > held);
  assert.equal(quoted('x'), '‘x’');
});

// ---------- properties over generated sequences of acts ----------

/** One random act on `db` at `now`, as a route would make it; null when there is nothing to act on. */
function randomAct(db, now, rnd) {
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const tasks = db.prepare("SELECT id FROM tasks").all().map((r) => r.id);
  const events = db.prepare('SELECT id FROM events WHERE source_id IS NULL AND series_id IS NULL').all().map((r) => r.id);
  const blocks = db.prepare('SELECT id, locked FROM schedule_blocks WHERE start_ts > ?').all(now);
  const day = (k) => { const d = new Date(now + k * DAY); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const kinds = ['create', 'create', 'edit', 'done', 'delete', 'event', 'event.edit', 'event.delete', 'pin', 'project', 'day.type', 'day.hours', 'day.start', 'reset'];
  switch (pick(kinds)) {
    case 'create': return addTask(db, now, { duration_minutes: 30 + Math.floor(rnd() * 8) * 30, deadline_ts: rnd() < 0.5 ? now + Math.floor(rnd() * 96) * H : null, deadline_kind: rnd() < 0.5 ? 'hard' : 'soft' });
    case 'edit': return tasks.length ? edit(db, now, pick(tasks), { duration_minutes: 30 + Math.floor(rnd() * 8) * 30, title: `T${Math.floor(rnd() * 100)}` }) : null;
    case 'done': return tasks.length ? edit(db, now, pick(tasks), { status: 'done', completed_at: now }) : null;
    case 'delete': return tasks.length ? doing(db, now, 'task.delete', 'deleted', () => db.prepare('DELETE FROM tasks WHERE id = ?').run(pick(tasks))) : null;
    case 'event': {
      const start = Math.floor((now + rnd() * 3 * DAY) / (15 * MIN)) * 15 * MIN;
      return doing(db, now, 'event.create', 'event', () => db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, 1)').run(uid(), 'Meeting', start, start + 90 * MIN, now, now));
    }
    case 'event.edit': return events.length ? doing(db, now, 'event.update', 'moved', () => db.prepare('UPDATE events SET start_ts = start_ts + ?, end_ts = end_ts + ?, version = version + 1 WHERE id = ?').run(H, H, pick(events))) : null;
    case 'event.delete': return events.length ? doing(db, now, 'event.delete', 'deleted', () => db.prepare('DELETE FROM events WHERE id = ?').run(pick(events))) : null;
    case 'pin': {
      const b = blocks.length ? pick(blocks) : null;
      return b ? doing(db, now, 'block.pin', 'pinned', () => db.prepare('UPDATE schedule_blocks SET locked = ? WHERE id = ?').run(b.locked ? 0 : 1, b.id)) : null;
    }
    case 'project': {
      const p = uid();
      return doing(db, now, 'project.create', 'project', () => {
        db.prepare('INSERT INTO projects (id, name, color, created_at) VALUES (?, ?, ?, ?)').run(p, 'P', '#fff', now);
        if (tasks.length) db.prepare('UPDATE tasks SET project_id = ?, version = version + 1 WHERE id = ?').run(p, pick(tasks));
      });
    }
    case 'day.type': return doing(db, now, 'day.type', 'day type', () => db.prepare("INSERT OR IGNORE INTO day_overrides (day, day_profile_id, created_at) VALUES (?, 'day_off', 1)").run(day(1 + Math.floor(rnd() * 3))));
    case 'day.hours': return doing(db, now, 'day.hours', 'longer', () => db.prepare('INSERT INTO day_windows (id, day, start_minute, end_minute, area, created_at) VALUES (?, ?, 1080, 1200, ?, 1)').run(uid(), day(Math.floor(rnd() * 3)), 'work'));
    case 'day.start': return doing(db, now, 'day.start', 'started', () => db.prepare("INSERT OR IGNORE INTO day_state (day, started_at, start_source, created_at) VALUES (?, ?, 'app', ?)").run(day(0), now, now));
    default: return doing(db, now, 'plan.fresh', 'afresh', () => {}, { planOnly: true, replanOptions: { fresh: true } });
  }
}

const SEQUENCES = Number(process.env.UNDO_SEQUENCES ?? 60);

test(`undoing an act at once gives back every row and the plan of before (${SEQUENCES} sequences of 8 acts)`, () => {
  let undone = 0;
  let inexact = 0;
  for (let s = 1; s <= SEQUENCES; s++) {
    const rnd = seeded(s);
    const db = fresh();
    let now = T0 + Math.floor(rnd() * 12) * H;
    for (let k = 0; k < 8; k++) {
      now += Math.floor(rnd() * 90) * MIN;
      // The plan as the tick keeps it at this moment (ended blocks are no longer stored).
      replan(db, 'tick', now, deps());
      const before = dump(db);
      const out = randomAct(db, now, rnd);
      if (!out?.journal) continue;
      if (rnd() < 0.5) {
        const { notes } = undo(db, out.journal.id, now, deps());
        const label = `sequence ${s}, act ${k} (${getLine(db, out.journal.id).verb})`;
        const { schedule_blocks: blocks, ...rows } = dump(db);
        const { schedule_blocks: blocksBefore, ...rowsBefore } = before;
        // The rows are always given back exactly; the blocks (id, task, time, piece, pin) unless a note says how many moved.
        assert.deepEqual(rows, rowsBefore, label);
        const moved = notes.find((note) => /new times?\.$/.test(note));
        if (moved) inexact += 1;
        else assert.deepEqual(blocks, blocksBefore, label);
        undone += 1;
      }
    }
  }
  assert.ok(undone > SEQUENCES * 2, `${undone} acts undone`);
  assert.ok(inexact <= undone / 50, `${inexact} undos whose plan was made again, of ${undone}`);
});

const RESET_SEEDS = Number(process.env.UNDO_RESET_SEEDS ?? 100);

test(`a reset or a fresh plan undone at the same moment gives back exactly the plan before (${RESET_SEEDS} seeds)`, () => {
  const inexact = [];
  let tried = 0;
  for (let s = 1; s <= RESET_SEEDS; s++) {
    const rnd = seeded(3000 + s);
    const db = fresh();
    let now = T0 + Math.floor(rnd() * 10) * H;
    for (let k = 0; k < 6; k++) {
      now += Math.floor(rnd() * 60) * MIN;
      randomAct(db, now, rnd);
    }
    replan(db, 'tick', now, deps());
    const before = dump(db);
    const reset = rnd() < 0.5;
    const out = reset ? resetMyDay(db, now, deps()) : doing(db, now, 'plan.fresh', 'afresh', () => {}, { planOnly: true, replanOptions: { fresh: true } });
    if (!out.journal) continue;
    tried += 1;
    const { notes } = undo(db, out.journal.id, now, deps());
    if (JSON.stringify(dump(db)) !== JSON.stringify(before) || notes.length) inexact.push(`${s} ${reset ? 'reset' : 'fresh'}`);
  }
  assert.ok(tried >= RESET_SEEDS / 4, `${tried} resets and fresh plans changed something`);
  assert.deepEqual(inexact, [], `not given back exactly: ${inexact.length} of ${tried}`);
});

test('an undo that is refused changes nothing, and undo twice is undo once', () => {
  let refused = 0;
  for (let s = 1; s <= SEQUENCES; s++) {
    const rnd = seeded(1000 + s);
    const db = fresh();
    let now = T0;
    addTask(db, now, { id: 'a' });
    const first = edit(db, now + MIN, 'a', { duration_minutes: 120 });
    now += 2 * MIN;
    for (let k = 0; k < 4; k++) randomAct(db, (now += 10 * MIN), rnd);
    const touched = db.prepare("SELECT duration_minutes FROM tasks WHERE id = 'a'").get();
    if (touched) edit(db, (now += MIN), 'a', { duration_minutes: touched.duration_minutes === 45 ? 60 : 45 });
    const before = dump(db);
    const total = db.prepare('SELECT total_changes() AS n');
    const was = total.get().n;
    try {
      undo(db, first.journal.id, now + MIN, deps());
      assert.fail('a later change to the same row did not refuse the undo');
    } catch (e) {
      assert.ok(['moved_on'].includes(e.code), `${e.code}: ${e.message}`);
      refused += 1;
    }
    assert.equal(total.get().n, was, `sequence ${s}: a refused undo wrote`);
    assert.deepEqual(dump(db), before);
    // Undo twice is undo once.
    const last = randomAct(db, (now += 5 * MIN), rnd) ?? edit(db, now, touched ? 'a' : db.prepare('SELECT id FROM tasks').get()?.id ?? 'a', { title: 'z' });
    if (!last?.journal) continue;
    // A plan-only act whose plan of before cannot be given back at all is refused, writing nothing.
    const kept = dump(db);
    try {
      undo(db, last.journal.id, now + MIN, deps());
    } catch (e) {
      assert.equal(e.code, 'moved_on', e.message);
      assert.deepEqual(dump(db), kept);
      continue;
    }
    const once = dump(db);
    assert.throws(() => undo(db, last.journal.id, now + 2 * MIN, deps()), (e) => e.code === 'already_undone');
    assert.deepEqual(dump(db), once);
  }
  assert.ok(refused >= SEQUENCES / 2, `${refused} refused`);
});

test('work recorded after an act is never erased by its undo', () => {
  for (let s = 1; s <= SEQUENCES; s++) {
    const rnd = seeded(2000 + s);
    const db = fresh();
    addTask(db, T0, { id: 'w', duration_minutes: 240 });
    const act1 = rnd() < 0.5 ? edit(db, T0 + MIN, 'w', { deadline_ts: T0 + 2 * DAY }) : doing(db, T0 + MIN, 'task.create', 'other', () => db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('o', 'O', 1)").run());
    // Work reported after the act (the task's own record, as a session or the owner writes it).
    db.prepare("UPDATE tasks SET done_minutes = 60, done_at = ? WHERE id = 'w'").run(T0 + H);
    try {
      undo(db, act1.journal.id, T0 + 2 * H, deps());
    } catch (e) {
      assert.equal(e.code, 'moved_on');
    }
    assert.deepEqual(db.prepare("SELECT done_minutes, done_at FROM tasks WHERE id = 'w'").get(), { done_minutes: 60, done_at: T0 + H });
  }
});

test('changeDays replans with the reason it is given, and releases no day when a plan is given back', () => {
  const db = fresh();
  addTask(db, T0, { id: 't1', duration_minutes: 600 });
  const before = planBefore(db);
  changeDays(db, T0 + MIN, deps(), () => db.prepare("INSERT INTO day_overrides (day, day_profile_id, created_at) VALUES ('2030-01-08', 'day_off', 1)").run(), { reason: 'journal.undo', plan: before });
  assert.equal(db.prepare('SELECT reason FROM plans ORDER BY created_at DESC, rowid DESC LIMIT 1').get().reason, 'journal.undo');
  changeDays(db, T0 + 2 * MIN, deps(), () => db.prepare("DELETE FROM day_overrides").run());
  assert.equal(db.prepare('SELECT reason FROM plans ORDER BY created_at DESC, rowid DESC LIMIT 1').get().reason, 'day.profile');
});

// ---------- a row the image points at is gone (foreign keys are on) ----------

test('a task unassigned from a project deleted since: the undo succeeds without the project, and says so', () => {
  const db = fresh();
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('p1', 'Home', '#fff', 1)").run();
  addTask(db, T0, { id: 't1', title: 'Report' });
  db.prepare("UPDATE tasks SET project_id = 'p1' WHERE id = 't1'").run();
  const unassigned = edit(db, T0 + MIN, 't1', { project_id: null });
  db.prepare("DELETE FROM projects WHERE id = 'p1'").run();
  const out = undo(db, unassigned.journal.id, T0 + 2 * MIN, deps());
  assert.equal(db.prepare("SELECT project_id FROM tasks WHERE id = 't1'").get().project_id, null);
  assert.deepEqual(out.notes, ['‘Report’ came back without its project, which was deleted since.']);
});

test('a date whose day type was deleted since: the undo is refused as missing, and the database is unchanged', () => {
  const db = fresh();
  db.prepare("INSERT INTO day_profiles (id, name, kind, created_at) VALUES ('x', 'Conference', 'custom', 1)").run();
  const past = '2030-01-01';
  db.prepare("INSERT INTO day_overrides (day, day_profile_id, created_at) VALUES (?, 'x', 1)").run(past);
  const usual = doing(db, T0, 'day.type', 'back to its usual type', () => db.prepare('DELETE FROM day_overrides WHERE day = ?').run(past));
  db.prepare("DELETE FROM day_profiles WHERE id = 'x'").run();
  const before = dump(db);
  const total = db.prepare('SELECT total_changes() AS n');
  const was = total.get().n;
  assert.throws(() => undo(db, usual.journal.id, T0 + MIN, deps()), (e) => {
    assert.ok(e instanceof UndoError, e.message);
    assert.equal(e.code, 'moved_on');
    assert.deepEqual(e.blocked, [{ table: 'day_overrides', row_id: past, title: past, why: 'missing' }]);
    return true;
  });
  assert.equal(total.get().n, was);
  assert.deepEqual(dump(db), before);
});

test('a write the database refuses for a reason the checks do not know is an UndoError, and nothing is written', () => {
  const db = fresh();
  addTask(db, T0, { id: 't1', title: 'Report' });
  const e = edit(db, T0 + MIN, 't1', { title: 'B' });
  // A trigger that refuses the write stands for any constraint a later table may add.
  db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON tasks WHEN NEW.title = 'Report' BEGIN SELECT RAISE(ABORT, 'constraint failed'); END");
  const before = dump(db);
  assert.throws(() => undo(db, e.journal.id, T0 + 2 * MIN, deps()), (err) => err instanceof UndoError && err.code === 'moved_on' && /Nothing was changed\.$/.test(err.message));
  assert.deepEqual(dump(db), before);
});

test('a refusal that names no row still says what happened', () => {
  assert.equal(describeBlocked([]), 'Something it changed is no longer as it was.');
});

// ---------- the plan: given back exactly when it can be, else made again with a note ----------

/** Monday 09:07 local, three tasks of an hour planned one after another from 09:15. */
const T907 = new Date(2030, 0, 7, 9, 7).getTime();
function three() {
  const db = fresh();
  for (const [id, priority] of [['a', 'high'], ['b', 'medium'], ['c', 'low']]) {
    db.prepare('INSERT INTO tasks (id, title, priority, duration_minutes, min_chunk_minutes, created_at) VALUES (?, ?, ?, 60, 30, 1)').run(id, id.toUpperCase(), priority);
  }
  replan(db, 'task.changed', T907, deps());
  return db;
}
const blocksOf = (db) => db.prepare('SELECT id, task_id, start_ts, end_ts, seq, locked FROM schedule_blocks ORDER BY start_ts, id').all();

test('a task deleted and an event put exactly where it was: the task comes back, planned elsewhere, and the undo says so', () => {
  const db = three();
  const first = blocksOf(db)[0];
  const gone = doing(db, T907, 'task.delete', 'deleted', () => db.prepare('DELETE FROM tasks WHERE id = ?').run(first.task_id));
  const plan = latestPlanId(db);
  doing(db, T907, 'event.create', 'event', () => db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES ('e1', 'E', ?, ?, 1)").run(first.start_ts, first.end_ts));
  assert.equal(latestPlanId(db), plan, 'the event moved nothing: no new plan was stored');
  const out = undo(db, gone.journal.id, T907, deps());
  assert.ok(db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(first.task_id), 'the row is back');
  assert.deepEqual(out.notes, ['1 thing has a new time.']);
  const back = blocksOf(db).filter((b) => b.task_id === first.task_id);
  assert.ok(back.length && back.every((b) => b.start_ts >= first.end_ts), 'planned after the event');
});

test('a task deleted before its block began, taken back after: every block is where it was', () => {
  const db = three();
  const before = blocksOf(db);
  assert.equal(before[0].start_ts, new Date(2030, 0, 7, 9, 15).getTime());
  const gone = doing(db, T907, 'task.delete', 'deleted', () => db.prepare('DELETE FROM tasks WHERE id = ?').run(before[0].task_id));
  const out = undo(db, gone.journal.id, T907 + 9 * MIN, deps());
  assert.deepEqual(blocksOf(db), before);
  assert.deepEqual(out.notes, []);
});

test('the task in progress marked done and taken back a minute later: every block is where it was', () => {
  const db = three();
  const before = blocksOf(db);
  const done = doing(db, T907 + 13 * MIN, 'task.done', 'done', () => db.prepare("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?").run(T907 + 13 * MIN, before[0].task_id));
  const out = undo(db, done.journal.id, T907 + 14 * MIN, deps());
  assert.deepEqual(blocksOf(db), before);
  assert.deepEqual(out.notes, []);
});

test('an inexact attempt leaves no trace: one undo line, one plan stored, and the revision of a single replan', () => {
  const db = three();
  const first = blocksOf(db)[0];
  const gone = doing(db, T907, 'task.delete', 'deleted', () => db.prepare('DELETE FROM tasks WHERE id = ?').run(first.task_id));
  doing(db, T907, 'event.create', 'event', () => db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES ('e1', 'E', ?, ?, 1)").run(first.start_ts, first.end_ts));
  const plans = db.prepare('SELECT COUNT(*) AS n FROM plans').get().n;
  const emitted = [];
  undo(db, gone.journal.id, T907, { ...deps(), emit: (type) => emitted.push(type) });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM journal WHERE verb = 'journal.undo'").get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM plans').get().n, plans + 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM journal WHERE undone_at IS NOT NULL").get().n, 1);
  assert.ok(emitted.length >= 1);
});

test('things with new times count tasks whose blocks ahead differ in time, piece or pin', () => {
  const b = (id, task, start, end, seq = 0, locked = 0) => ({ id, task_id: task, start_ts: start, end_ts: end, seq, locked });
  const was = [b('1', 'a', 10, 20), b('2', 'b', 20, 30), b('3', 'c', 0, 5)];
  assert.equal(thingsMoved(was, was, 6), 0);
  assert.equal(thingsMoved(was, [b('1', 'a', 10, 20), b('2', 'b', 20, 30, 0, 1)], 6), 1, 'a pin differs; an ended block is not compared');
  assert.equal(thingsMoved(was, [b('1', 'a', 10, 20, 1), b('9', 'd', 30, 40)], 6), 3);
  // A plan made again gives its blocks new ids: the same times are not new times (review M8).
  assert.equal(thingsMoved(was, [b('7', 'a', 10, 20), b('8', 'b', 20, 30)], 6), 0);
  assert.deepEqual([newTimes(1), newTimes(2)], ['1 thing has a new time.', '2 things have new times.']);
});

test('a project made, then given a task: taking the project back is refused, and the task keeps it', () => {
  const db = fresh();
  const made = doing(db, T0, 'project.create', 'Project ‘Home’ added', () => db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('p1', 'Home', '#fff', 1)").run());
  addTask(db, T0 + MIN, { id: 't1', title: 'Report' });
  edit(db, T0 + 2 * MIN, 't1', { project_id: 'p1' });
  const before = dump(db);
  assert.throws(() => undo(db, made.journal.id, T0 + 3 * MIN, deps()), (e) => {
    assert.equal(e.code, 'moved_on');
    assert.deepEqual(e.blocked, [{ table: 'projects', row_id: 'p1', title: 'Home', why: 'changed', fields: ['tasks'] }]);
    return true;
  });
  assert.deepEqual(dump(db), before);
  // Made together with its task in one act: both go.
  const both = doing(db, T0 + 4 * MIN, 'task.create', 'with a project', () => {
    db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('p2', 'Work', '#fff', 1)").run();
    db.prepare("INSERT INTO tasks (id, title, project_id, created_at) VALUES ('t2', 'Slides', 'p2', 1)").run();
  });
  undo(db, both.journal.id, T0 + 5 * MIN, deps());
  assert.deepEqual([db.prepare("SELECT 1 FROM projects WHERE id = 'p2'").get(), db.prepare("SELECT 1 FROM tasks WHERE id = 't2'").get()], [undefined, undefined]);
});
