// Eight weeks of an owner, simulated, for the learning simulation files (learning-simulation*.test.js;
// docs/superpowers/plans/2026-12-18-phase-11.md, Task 6, S1 to S10), each alone under 500 MB. An
// in-memory database, the real session calls, the tick's jobs that touch what is learned in their
// order (focus, plan, learning), a seeded owner and the test's own clock. Each working day the owner
// makes two or three tasks in one project (30 to 180 minutes, a third with a date), starts each, runs
// it `estimate × bias × noise` minutes with seeded pauses, and marks it done. The test knows the bias
// it generated: that is its judge, with its own ledger of what ran and when. The callers set the
// process to UTC before anything is read.
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { reuseStatements } from './statements.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, replanIfDue } from '../../src/scheduler.js';
import { writeProfile, profileValues } from '../../src/profile.js';
import { startSession, changeSession, advanceSessions } from '../../src/focus-sessions.js';
import { learnIfDue, marginsFor } from '../../src/learning-store.js';
import { readFacts } from '../../src/today.js';
import { obligationsOf } from '../../src/obligations.js';
import { seeded } from './plan-corpus.js';

export const MIN = 60 * 1000;
export const H = 60 * MIN;
export const DAY = 24 * H;
/** Monday 7 January 2030, 00:00 UTC; the owner's day starts at 04:00. */
export const START = Date.UTC(2030, 0, 7);
export const WEEKS = 8;
export const SEED = 11;
/** No what-if plans when reading the starts: the walk's own rows, the same either way. */
export const NO_CHECKS = { checks: 0, wholePlans: 0, confirm: 0 };
/** Every database made, to be closed after its test (closeAll): native memory is not the collector's. */
const open = [];
export function closeAll() {
  while (open.length) open.pop().close();
}

/**
 * One owner's eight weeks. `bias(day)`: how much longer than its estimate a task runs, by day index;
 * `noise`: ± that share; `slack`: pauses and interruptions as a share of the running time (S8);
 * `restate`: after a first session the owner sets the estimate to what the task took (S9);
 * `probe`: each morning a dated task of the project, open, is read with and without what was learned;
 * `events`: { [day]: (sim) => void } run after that day's work. → the ledger and each morning's reading
 */
export function simulate({ bias, noise = 0.1, slack = 0, restate = false, probe = false, events = {}, weeks = WEEKS }) {
  const db = reuseStatements(new Database(':memory:'));
  open.push(db);
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: false } }, { now: 0 });
  let n = 0;
  const deps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: () => `id${String(++n).padStart(6, '0')}`, emit: () => {}, actor: 'user' };
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p1', 'Kiln build', 1)").run();
  replan(db, 'test', START, deps, { inputsChanged: true });
  const sim = { db, deps, ledger: [], mornings: [], snapshots: 0 };
  const blocks = () => JSON.stringify([db.prepare('SELECT id FROM plans ORDER BY rowid DESC LIMIT 1').get(), db.prepare('SELECT * FROM schedule_blocks ORDER BY id').all()]);
  /** The tick's jobs that touch what is learned, in their order; S10 around the working-out. */
  sim.tick = (now) => {
    db.transaction(() => advanceSessions(db, now, deps))();
    replanIfDue(db, now, deps);
    const before = blocks();
    const out = learnIfDue(db, now, deps);
    assert.equal(blocks(), before, 'S10: a working-out stores no plan and moves no block');
    sim.snapshots += 1;
    return out;
  };
  const row = () => db.prepare("SELECT percent, observed, median_x100 FROM learned WHERE scope = 'project' AND key = 'p1'").get();
  for (let day = 0; day < weeks * 7; day++) {
    const morning = START + day * DAY + 4 * H + MIN;
    const worked = sim.tick(morning);
    const p1 = { project_id: 'p1', context: null };
    const margins = marginsFor(db, profileValues(db));
    const reading = { day, at: morning, worked, percent: row()?.percent ?? 0, margin: margins.marginFor(p1), finished: sim.ledger.length };
    if (probe) {
      // Due in three days at 17:00, three hours of work, never started: the starts it is given this morning.
      db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, project_id, deadline_ts, deadline_kind, created_at, updated_at, version)
        VALUES ('probe', 'Kiln permit', 'work', 180, 30, 'p1', ?, 'hard', 1, 1, 1) ON CONFLICT(id) DO UPDATE SET deadline_ts = excluded.deadline_ts`).run(START + (day + 3) * DAY + 17 * H);
      const facts = readFacts(db, morning + 4 * H, deps, NO_CHECKS);
      const plain = obligationsOf(facts.input, facts.plan, { marginPercent: facts.profile.margin, ...NO_CHECKS }).find((o) => o.id === 'probe');
      const read = facts.obligations.find((o) => o.id === 'probe');
      reading.probe = { learned: read.recommended_start, plain: plain.recommended_start, latest: [read.latest_start, plain.latest_start] };
    }
    sim.mornings.push(reading);
    if (day % 7 < 5) {
      const rng = seeded(SEED * 1000 + day);
      let t = START + day * DAY + 8 * H;
      const count = 2 + Math.floor(rng() * 2);
      for (let i = 0; i < count; i++) {
        const estimate = 30 + 15 * Math.floor(rng() * 11);
        const dated = rng() < 1 / 3;
        const ran = Math.max(5, Math.round(estimate * bias(day) * (1 + noise * (2 * rng() - 1))));
        const pause = slack ? Math.round(ran * slack) : rng() < 0.3 ? 5 + Math.floor(rng() * 15) : 0;
        t = work(sim, { id: `t${day}-${i}`, estimate, dated, ran, pause, restate, at: t, day });
      }
      sim.tick(t);
    }
    events[day]?.(sim, START + day * DAY + 23 * H);
  }
  return sim;
}

/** One task: made, started, run `ran` minutes (a pause, or with slack a pause and an interruption, inside), done. → the instant it was done */
export function work(sim, { id, estimate, dated, ran, pause, restate, at, day }) {
  const { db, deps } = sim;
  db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, project_id, deadline_ts, deadline_kind, created_at, updated_at, version)
    VALUES (?, ?, 'work', ?, 15, 'p1', ?, 'hard', ?, ?, 1)`).run(id, `Kiln step ${id}`, estimate, dated ? START + (day + 4) * DAY + 17 * H : null, at, at);
  const hold = (minutes) => Math.ceil((minutes + 30) / 15) * 15;
  let t = at;
  const first = restate ? Math.max(5, Math.floor(ran / 2)) : ran;
  startSession(db, t, deps, { taskId: id, minutes: hold(first + pause * 2), force: true });
  const half = Math.floor(first / 2);
  t += half * MIN;
  if (pause) {
    changeSession(db, t, deps, 'pause');
    t += pause * MIN;
    changeSession(db, t, deps, 'resume');
  }
  if (pause && sim.interrupts !== false && pause >= 15) {
    changeSession(db, t, deps, 'interrupt');
    t += pause * MIN;
    changeSession(db, t, deps, 'resume');
    // Back from an interruption of fifteen minutes or more: the restart buffer is getting back into it, not counted.
    t += profileValues(db).session.restart * MIN;
  }
  t += (first - half) * MIN;
  if (restate) {
    // The first session ends; the owner sets the estimate to what the task took, and finishes it later.
    changeSession(db, t, deps, 'stop');
    db.prepare('UPDATE tasks SET duration_minutes = ? WHERE id = ?').run(Math.ceil(ran / 15) * 15, id);
    t += 10 * MIN;
    startSession(db, t, deps, { taskId: id, minutes: hold(ran - first), force: true });
    t += (ran - first) * MIN;
  }
  changeSession(db, t, deps, 'complete');
  const done = db.prepare('SELECT done_minutes, completed_at FROM tasks WHERE id = ?').get(id);
  sim.ledger.push({ id, estimate, ran, done: done.done_minutes, completed_at: done.completed_at, day });
  return t + 5 * MIN;
}

export const adjustLines = (db) => db.prepare("SELECT * FROM journal WHERE verb = 'learning.adjust' ORDER BY rowid").all();
export const flat = (b) => () => b;
/** The morning after the day the `k`th task (1-based) was finished. */
export const after = (sim, k) => sim.mornings.find((m) => m.finished >= k && m.at > sim.ledger[k - 1].completed_at);
/** The test's own median of the newest twelve finished before `at`, from what it ran. */
export function ledgerMedian(sim, at) {
  const v = sim.ledger.filter((x) => x.completed_at < at).sort((a, b) => b.completed_at - a.completed_at).slice(0, 12).map((x) => Math.round((100 * x.ran) / x.estimate)).sort((a, b) => a - b);
  if (v.length < 5) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : Math.round((v[m - 1] + v[m]) / 2);
}
