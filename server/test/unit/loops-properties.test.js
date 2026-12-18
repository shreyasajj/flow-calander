process.env.TZ = 'UTC';
// Unit: the three homes of the open-loops answer no other walk reaches (Phase 9 E3), by the real
// scheduler, stores and readOpenLoops on an in-memory database, driven by random sequences of: a task
// made with and without a date; a task whose start is at or past the end of the plan's days (later);
// one in an active project whose start falls between seven days on and the end of the plan's days
// (past_week); one with a fixed date and a piece of work longer than any free time before it (tight); the clock moved by
// minutes and by days; a task marked done; the plan made again; the answer read. Its own file, so the
// near-limit walks gain nothing. After every read: PJ20–PJ22 as waiting-properties.test.js states
// them, and the three homes (starts_later, date_does_not_fit, a project's free work that starts
// after the week) against the test's own recomputation from the rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { reuseStatements } from '../support/statements.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, planInput, actOn } from '../../src/scheduler.js';
import { readPlan, getKv, revision } from '../../src/plan-store.js';
import { horizonEndOf } from '../../src/plan.js';
import { writeProfile } from '../../src/profile.js';
import { planAfter } from '../../src/focus-sessions.js';
import { listProjects } from '../../src/projects-store.js';
import { readOpenLoops } from '../../src/loops-store.js';
import { seeded, checkRuleCounts } from '../support/plan-corpus.js';
import { ledger } from '../support/ledger.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 2030-01-07 at 00:00 UTC. */
const MONDAY = Date.UTC(2030, 0, 7);
const SEEDS = Number(process.env.LOOPS_SEEDS ?? 12);
const STEPS = 30;
/** Fourteen days of plan, so that a start between seven days on and the plan's end exists. */
const HORIZON_DAYS = 14;
const OPS = ['task', 'dated', 'later', 'later', 'past_week', 'past_week', 'tight', 'tight', 'clock', 'clock', 'days', 'done', 'replan', 'read', 'read'];
const L = ledger();
const OPEN = "status IN ('todo', 'in_progress')";

let n = 0;
const uid = () => `id${++n}`;

function world(rnd, now) {
  const db = reuseStatements(new Database(':memory:'));
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { 'projects.active_limit': 3 } }, { now: 0 });
  for (const [i, id] of ['p0', 'p1', 'p2'].entries()) {
    db.prepare('INSERT INTO projects (id, name, color, created_at, status) VALUES (?, ?, ?, ?, ?)').run(id, `Project ${i}`, '#123456', now - [5, 10, 40][i] * DAY, i < 2 ? 'active' : 'paused');
  }
  for (let i = 3 + Math.floor(rnd() * 4); i > 0; i--) insertTask(db, rnd, now, { deadline: rnd() < 0.3 ? now + (2 + Math.floor(rnd() * 100)) * H : null, project: rnd() < 0.6 ? `p${Math.floor(rnd() * 3)}` : null });
  return db;
}
function insertTask(db, rnd, now, { deadline = null, project = null, start = null, minutes = (1 + Math.floor(rnd() * 6)) * 30, chunk = 30, kind = rnd() < 0.6 ? 'hard' : 'soft' }) {
  const id = uid();
  db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, earliest_start_ts, priority, project_id, created_at, updated_at, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'medium', ?, ?, ?, 1)`).run(id, `Task ${id}`, rnd() < 0.6 ? 'work' : 'personal', minutes, chunk, deadline, kind, start, project, now, now);
  return id;
}

const ahead = (db, now) => new Set(db.prepare('SELECT task_id FROM schedule_blocks WHERE end_ts > ?').all(now).map((b) => b.task_id));
const stale = (db) => getKv(db, 'plan_dirty') !== undefined || !db.prepare('SELECT 1 FROM plans LIMIT 1').get();
const changes = (db) => db.prepare('SELECT total_changes() AS n').get().n;

test(`the open loops' homes, as a service (${SEEDS} seeds × ${STEPS} steps)`, () => {
  for (let s = 1; s <= SEEDS; s++) walk(s);
  const broken = L.broken();
  assert.equal(broken.length, 0, `${broken.length} rules break:\n${broken.join('\n')}`);
  for (const name of L.names()) L.expect(name);
  console.log(`tallies: ${JSON.stringify(Object.fromEntries(TALLIES.map((t) => [t, L.count(t)])))}`);
});

function walk(seed) {
  const rnd = seeded(33000 + seed * 37);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  let now = MONDAY + Math.floor(rnd() * 5) * DAY + (8 + Math.floor(rnd() * 9)) * H;
  const db = world(rnd, now);
  const deps = { getSettings: () => ({ horizonDays: HORIZON_DAYS }), refreshSeries: () => 0, makeId: uid, emit: () => {}, actor: 'user' };
  replan(db, 'test', now, deps, { inputsChanged: true });
  const openTasks = () => db.prepare(`SELECT * FROM tasks WHERE ${OPEN} ORDER BY created_at, rowid`).all();
  const active = () => db.prepare("SELECT id FROM projects WHERE status = 'active' ORDER BY id").all().map((p) => p.id);
  const made = (fields) => {
    insertTask(db, rnd, now, fields);
    replan(db, 'test', now, deps, { inputsChanged: true });
  };

  for (let k = 0; k < STEPS; k++) {
    const label = `seed ${seed} step ${k}`;
    const op = pick(OPS);
    const end = horizonEndOf(deps.getSettings(), now);
    try {
      switch (op) {
        case 'task': made({ project: rnd() < 0.5 ? pick(['p0', 'p1', 'p2']) : null }); break;
        case 'dated': made({ deadline: now + (2 + Math.floor(rnd() * 200)) * H, project: rnd() < 0.5 ? pick(['p0', 'p1']) : null }); break;
        // At or past the end of the plan's days.
        case 'later': made({ start: end + Math.floor(rnd() * 20) * DAY, project: rnd() < 0.5 ? pick(active()) : null }); break;
        // Between seven days on and the end of the plan's days, undated, in an active project.
        case 'past_week': made({ start: now + 7 * DAY + Math.floor(rnd() * (end - now - 7 * DAY)), project: pick(active()) }); break;
        // A fixed date with more work left than any free time before it: one piece longer than a free
        // window (the planner finds it no time at all, and says so with an issue other than no room).
        case 'tight': {
          const minutes = (10 + Math.floor(rnd() * 6)) * 60;
          made({ deadline: now + (2 + Math.floor(rnd() * 96)) * H, minutes, chunk: minutes, kind: 'hard', project: rnd() < 0.3 ? pick(active()) : null });
          break;
        }
        case 'clock': now += (1 + Math.floor(rnd() * 180)) * MIN; break;
        case 'days': now += (1 + Math.floor(rnd() * 3)) * DAY + Math.floor(rnd() * 12) * H; break;
        case 'done': {
          const t = pick(openTasks());
          if (!t) break;
          const { journal, ...after } = actOn(db, { actor: 'user', verb: 'task.done', summary: `${t.title} done`, entity: { type: 'task', id: t.id } },
            () => db.prepare("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?").run(now, t.id), { makeId: uid, now: () => now });
          assert.ok(journal);
          planAfter(db, 'task.changed', now, deps, after);
          break;
        }
        case 'replan': replan(db, 'test', now, deps, { inputsChanged: true }); break;
        case 'read': break;
        default: throw new Error(op);
      }
    } catch (e) {
      L.check('no step throws', `${label} ${op}`, () => { throw e; });
      continue;
    }
    if (op === 'read' || rnd() < 0.5) read(label);
  }
  db.close();

  /** The open loops and the projects read through the stores, and judged. */
  function read(label) {
    const before = changes(db);
    const rev = revision(db);
    const open = openTasks();
    const byId = new Map(open.map((t) => [t.id, t]));
    const loops = readOpenLoops(db, now, deps);
    const list = listProjects(db, now);
    L.check('PJ22 reading the open loops and the projects changes no row and moves no revision', label, () => {
      assert.equal(changes(db), before, label);
      assert.equal(revision(db), rev, label);
    });
    const status = new Map(db.prepare('SELECT id, status FROM projects').all().map((p) => [p.id, p.status]));
    const ids = new Set(planInput(db, now, deps).tasks.map((t) => t.id));
    const blocks = ahead(db, now);
    const issues = readPlan(db).issues ?? [];
    const noRoom = new Set(issues.filter((i) => i.kind === 'no_room_in_horizon').map((i) => i.task_id));
    const issued = new Set(issues.filter((i) => i.kind !== 'no_room_in_horizon').map((i) => i.task_id));
    const horizonEnd = horizonEndOf(deps.getSettings(), now);
    // Homes, worked out plainly from the rows (nothing here waits, and no session is open).
    const homeOf = (t) => {
      if (blocks.has(t.id)) return 'planned';
      if (!ids.has(t.id)) return 'project_not_active';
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
      if (!stale(db)) for (const h of ['starts_later', 'date_does_not_fit']) L.tally(`a reading with a task at home ${h}`, homes[h] ? 1 : 0);
    });
    L.check('starts later: the group lists exactly the open tasks whose start is at or past the end of the plan\'s days and that nothing earlier holds', label, () => {
      const want = open.filter((t) => homeOf(t) === 'starts_later').map((t) => t.id);
      assert.equal(group('starts_later')?.count ?? 0, want.length, label);
      for (const x of group('starts_later')?.items ?? []) assert.ok(want.includes(x.task_id), `${label}: ${x.task_id}`);
    });
    L.check('PJ21 never complete with something unknown: unknowns a recount, complete iff none, the sentence begins so iff not complete', label, () => {
      const want = [...(stale(db) || homes.plan_due ? [{ type: 'plan_stale' }] : []), ...(homes.unplaced ? [{ type: 'unplaced', count: homes.unplaced }] : [])];
      assert.deepEqual(loops.unknowns, want, label);
      assert.equal(loops.complete, want.length === 0, label);
      assert.equal(loops.said.startsWith('I cannot be sure:'), !loops.complete, `${label}: ${loops.said}`);
      if (!loops.complete) assert.ok(!loops.said.includes('Nothing I know of is open'), label);
    });
    L.check('PJ22 what is listed is there: every item open now, each count a recount, at most five items, no empty group', label, () => {
      for (const g of loops.groups) {
        assert.ok(g.count > 0 && g.items.length <= 5 && g.items.length <= g.count, `${label}: ${g.kind}`);
        for (const x of g.items) if (x.task_id) assert.ok(byId.has(x.task_id), `${label}: ${g.kind} lists ${x.task_id}`);
      }
    });
    L.check('free work that starts after the week is not free this week: no_time_ahead is a recount that leaves it out', label, () => {
      for (const p of list) {
        const mine = open.filter((t) => t.project_id === p.id);
        const left = (t) => Math.max(0, t.duration_minutes - (t.done_minutes ?? 0));
        const later = mine.filter((t) => t.deadline_ts === null && t.earliest_start_ts >= now + 7 * DAY);
        const free = mine.filter((t) => t.deadline_ts === null && !(t.earliest_start_ts >= now + 7 * DAY)).reduce((a, t) => a + left(t), 0);
        const starts = db.prepare('SELECT MIN(b.start_ts) AS at FROM schedule_blocks b JOIN tasks t ON t.id = b.task_id WHERE t.project_id = ? AND b.end_ts > ?').get(p.id, now).at;
        const want = status.get(p.id) === 'active' && mine.length > 0 && free > 0 && !stale(db) && (starts == null || starts >= now + 7 * DAY);
        assert.equal(p.marks.some((m) => m.kind === 'no_time_ahead'), want, `${label}: ${p.id}`);
        if (p.status === 'active' && later.length) L.tally('a reading with a project with free work that starts after the week');
      }
    });
  }
}

const TALLIES = ['a reading with a task at home starts_later', 'a reading with a task at home date_does_not_fit', 'a reading with a project with free work that starts after the week'];

test('the walk is not trivial', () => {
  // Floors a little under the measured walk (12 seeds, 2026-12-17: 137, 145, 228); the plan asked for at least 20 each.
  const floors = { 'a reading with a task at home starts_later': 120, 'a reading with a task at home date_does_not_fit': 120, 'a reading with a project with free work that starts after the week': 200 };
  for (const [name, floor] of Object.entries(floors)) assert.ok(L.count(name) >= floor, `${name}: ${L.count(name)}`);
});

// Each rule is judged on the same cases as when recorded (key "loops"): a change that makes a rule
// judge less fails here. UPDATE_RULE_COUNTS=1 records it.
test('every rule is judged on the cases it was judged on before', (t) => {
  if (process.env.LOOPS_SEEDS) return t.skip('a walk of other than the default seeds is not recorded');
  checkRuleCounts('loops', L, TALLIES);
});
