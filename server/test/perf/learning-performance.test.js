process.env.TZ = 'UTC';
// Performance of Phase 11 (docs/superpowers/plans/2026-12-18-phase-11.md, Task 9, M6), by the CPU
// clock (the lowest of nine after one to warm up), judged against a yardstick read before and after
// (plan-corpus.js: not judged while the machine's speed changes or is past three times the quiet one).
// Each budget is 1.5 times the measurement, rounded up to two digits, within the plan's ceilings:
// obligationsOf with marginFor within 5% of without; the day's working-out over 2,000 finished tasks
// with 6,000 sessions in 40 projects under 50 ms; a tick's working-out on a day already worked out at
// most 0.05 ms; the week over 500 tasks done in it and 40 projects under 5 ms (its lines; the whole
// reading within 5.4 ms of Today's, review item 7); what 20 learned rows add to Today at most 0.2 ms. Run one file at a time (package.json "test:perf").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile, profileValues } from '../../src/profile.js';
import { readToday, readWeekFacts } from '../../src/today.js';
import { learnIfDue, marginsFor } from '../../src/learning-store.js';
import { weekOf } from '../../src/week.js';
import { setKv } from '../../src/plan-store.js';
import { planSchedule } from '../../src/plan.js';
import { obligationsOf, walksOf } from '../../src/obligations.js';
import { percentFor, learnedWords } from '../../src/learning.js';
import { scenario, ids, seeded, cpuLowest, cpuLowestOf, threadCpu, yardstick, judgeBudget, reportBudget, withinBudget } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const hours = (days, start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: days.includes(d), start, end }]));
const SETTINGS = { horizonDays: 30, workHours: hours(['mon', 'tue', 'wed', 'thu', 'fri'], '09:00', '17:00'), personalHours: hours(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], '18:00', '22:00') };
const PLAN_DEPS = { getSettings: () => SETTINGS, refreshSeries: () => 0, makeId: ids('b'), emit: () => {} };
const PROJECTS = 40;

/**
 * M6, the highest of six runs' lowest readings on 2026-12-17 at the quiet yardstick (1.8 to 2.1 ms), and
 * the budgets set at 1.5 times them, rounded up to two digits, under the plan's ceilings.
 */
const BUDGET = {
  // obligationsOf with marginFor against without: 0.990 to 1.003 times over six runs. The highest
  // reading plus three times the spread between runs (0.013): 1.05, the ceiling.
  margins: 1.05,
  day: 10, // the day's working-out over 2,000 tasks: 6.61 ms; ceiling 50
  // A tick on a day already worked out: 0.02 ms read one call at a time. Read in batches of 20 (Phase 13 B1), six quiet runs on 2026-12-18 (yardstick 1.70 to 1.89 ms), ms per call: 0.0249,
  // 0.0243, 0.0244, 0.0258, 0.0251, 0.0265. The budget by the rule, 1.5 times the highest rounded up to two
  // digits: 0.040 (it was 0.03); ceiling 0.05.
  again: 0.04,
  // The week's lines from its facts: 0.04 ms one call at a time. Read in batches of 20 (Phase 13 B1), six quiet runs on 2026-12-18 (yardstick 1.70 to 1.89 ms), ms per call: 0.0176, 0.0198,
  // 0.0196, 0.0201, 0.0216, 0.0205; by the rule 0.033 (it was 0.06); ceiling 5. The whole reading (with Today's facts) 17 to 20 ms.
  week: 0.033,
  // what 20 learned rows add to Today, their sentences with them; ceiling 0.2. Measured at 1.90 ms
  // before the learned sentence stopped making two date formatters per dated task; 0.09 ms then, read
  // one call at a time. Read one at a time it later read 0.14 to 0.15 (from 56f6ffe, the owner's day
  // with its year) and failed about one run in three. Read in batches of twenty (E2 of 12b), six quiet
  // runs on 2026-12-18 (yardstick 1.8 to 1.9 ms before, 2.1 to 2.5 after): 0.1014, 0.1013, 0.0996,
  // 0.0986, 0.1010, 0.1001 ms per call. The budget by the rule: 1.5 times the highest, rounded up to
  // two digits.
  today: 0.16,
  // Review item 7: what the whole week's reading (Today's facts, the week's own reads and lines) adds
  // to Today's on the same database: 3.55 to 3.60 ms over three runs (Today 12.8 to 12.9 ms, the week
  // 16.4 to 16.5 ms) on 2026-12-17. The plan's 5 ms ceiling was for the week alone; the whole reading
  // is Today's plus this (a deviation, ROADMAP.md M6).
  weekOverToday: 5.4,
};

/** The lowest of `runs` readings of each of `fns`, taken in turn after one of each to warm up. → [ms…] */
function inTurn(fns, runs = 15) {
  for (const fn of fns) fn();
  const lowest = fns.map(() => Infinity);
  for (let i = 0; i < runs; i++) {
    fns.forEach((fn, k) => {
      const started = threadCpu();
      fn();
      lowest[k] = Math.min(lowest[k], threadCpu() - started);
    });
  }
  return lowest;
}

/** 2,000 tasks finished in 40 projects over the last 80 days (500 of them in the last seven), three sessions each, and 200 open over 30 days. */
function historyOf() {
  const input = scenario(1, { tasks: 200, events: 60, horizonDays: 30, with: { hard: 0.5 } });
  const { now } = input;
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: false } }, { now: 0 });
  applyHours(db, 'work', SETTINGS.workHours, { now: 0, makeId: ids('w') });
  applyHours(db, 'personal', SETTINGS.personalHours, { now: 0, makeId: ids('w') });
  const insertProject = db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1)');
  for (let p = 0; p < PROJECTS; p++) insertProject.run(`p${p}`, `Project ${p}`);
  const insertTask = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, earliest_start_ts, project_id, context, done_minutes, completed_at, created_at)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @deadline_kind, @earliest_start_ts, @project_id, @context, @done_minutes, @completed_at, @created_at)`);
  const insertSession = db.prepare(`INSERT INTO focus_sessions (id, task_id, state, open, ended_how, started_at, planned_end, until, ended_at, active_ms, settled_at, counted_minutes, created_at, estimate_minutes, done_before_minutes)
    VALUES (?, ?, 'ended', NULL, 'done', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const r = seeded(21);
  db.transaction(() => {
    for (const task of input.tasks) {
      insertTask.run({ title: task.id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, earliest_start_ts: null, created_at: 1,
        ...task, deadline_kind: task.deadline_kind ?? 'soft', project_id: `p${Math.floor(r() * PROJECTS)}`, context: null, done_minutes: 0, completed_at: null });
    }
    for (let i = 0; i < 2000; i++) {
      const estimate = 30 + 15 * Math.floor(r() * 8);
      // About 1.3 to 2.3 times the estimate: most groups rise above the stated margin, so a working-out
      // writes its line (one that moves nothing in force has none since review M1).
      const parts = [0, 1, 2].map(() => Math.max(5, Math.round((estimate * (1.3 + r())) / 3)));
      const done = i < 500 ? now - Math.floor(r() * 7 * DAY) : now - 7 * DAY - Math.floor(r() * 73 * DAY);
      insertTask.run({ id: `f${i}`, title: `Finished ${i}`, priority: 'medium', status: 'done', category: 'work', duration_minutes: estimate, min_chunk_minutes: 30, deadline_ts: r() < 0.3 ? done + DAY : null,
        deadline_kind: 'hard', earliest_start_ts: null, project_id: `p${i % PROJECTS}`, context: ['admin', 'errand', null][i % 3], done_minutes: parts[0] + parts[1] + parts[2], completed_at: done, created_at: done - 3 * DAY });
      let at = done - 2 * DAY;
      parts.forEach((minutes, k) => {
        insertSession.run(`s${i}-${k}`, `f${i}`, at, at + minutes * MIN, at + minutes * MIN, at + minutes * MIN, minutes * MIN, at + minutes * MIN, minutes, at, estimate, k === 0 ? 0 : parts.slice(0, k).reduce((a, b) => a + b, 0));
        at += DAY / 2;
      });
    }
  })();
  replan(db, 'test', now, PLAN_DEPS);
  return { db, input };
}

test('obligationsOf with a learned margin is within 5% of without, 200 tasks over 30 days', (t) => {
  const input = scenario(1, { tasks: 200, events: 60, horizonDays: 30, with: { hard: 0.5 } });
  const r = seeded(31);
  const tasks = input.tasks.map((task) => ({ ...task, project_id: `p${Math.floor(r() * 5)}` }));
  const withProjects = { ...input, tasks };
  const plan = planSchedule(withProjects);
  const rows = Array.from({ length: 5 }, (_, p) => ({ scope: 'project', key: `p${p}`, percent: 25 * (p + 1), observed: 12 }));
  const marginFor = (task) => percentFor(task, rows, { enabled: true, margin: 25 }).percent;
  // The plan of this case already starts its dated tasks early, so the larger margins move no start
  // and no row says one was used (review H2); each is still walked with its own.
  assert.notDeepEqual([...walksOf(withProjects, plan, { marginFor }).margin.values()], [...walksOf(withProjects, plan).margin.values()], 'the learned margins are walked');
  const before = yardstick();
  const [off, on] = inTurn([() => obligationsOf(withProjects, plan), () => obligationsOf(withProjects, plan, { marginFor })]);
  const after = yardstick();
  reportBudget(t, `obligationsOf with marginFor (without: ${off.toFixed(2)} ms, ${(on / off).toFixed(3)} times)`, { lowest: on, median: on },
    judgeBudget({ ms: on, budget: () => off * BUDGET.margins, yardstick: [before, after], ratio: true }));
});

test('the day\'s working-out over 2,000 finished tasks with 6,000 sessions in 40 projects, and a tick on a day already worked out', (t) => {
  const { db, input } = historyOf();
  let day = 0;
  // Each reading a day later, so each is a day's first working-out over all of them.
  const once = () => learnIfDue(db, input.now + ++day * DAY, PLAN_DEPS);
  assert.ok(once().changes.length > 0, 'the first working-out learns something');
  withinBudget(t, 'the day\'s working-out', once, BUDGET.day);
  const at = input.now + ++day * DAY;
  learnIfDue(db, at, PLAN_DEPS);
  assert.equal(learnIfDue(db, at, PLAN_DEPS), null);
  withinBudget(t, 'a tick on a day already worked out', () => learnIfDue(db, at, PLAN_DEPS), BUDGET.again, { batch: 20 });
});

test('the week over 500 tasks done in it and 40 projects is within its budget', (t) => {
  const { db, input } = historyOf();
  const facts = readWeekFacts(db, input.now, PLAN_DEPS);
  assert.equal(facts.done.length, 500);
  const week = weekOf(facts);
  assert.equal(week.lines[0].count, 500);
  // The facts are read with Today (readFacts), whose own budget is Today's: what the week adds is its
  // lines from the facts, judged by itself; the whole reading is said beside it.
  const whole = cpuLowest(() => weekOf(readWeekFacts(db, input.now, PLAN_DEPS)));
  withinBudget(t, `the week's lines from its facts (the whole reading ${whole.lowest.toFixed(2)} ms)`, () => weekOf(facts), BUDGET.week, { batch: 20 });
});

test('the whole week\'s reading is within its budget of Today\'s on the same database (review item 7)', (t) => {
  const { db, input } = historyOf();
  // Both read Today's facts; the week adds the week's own reads and lines. Taken in turn, each the
  // lowest of fifteen; what the week adds over Today is judged.
  const before = yardstick();
  const [today, week] = inTurn([() => readToday(db, input.now, PLAN_DEPS), () => weekOf(readWeekFacts(db, input.now, PLAN_DEPS))]);
  const after = yardstick();
  const added = Math.max(0, week - today);
  reportBudget(t, `what the whole week's reading adds to Today's (Today ${today.toFixed(2)} ms, the week ${week.toFixed(2)} ms)`, { lowest: added, median: added },
    judgeBudget({ ms: added, budget: (scale) => BUDGET.weekOverToday * scale, yardstick: [before, after] }));
});

test('Today with 20 learned rows is within its budget of Today with none', (t) => {
  const none = historyOf();
  const learned = historyOf();
  const now = none.input.now;
  const insert = learned.db.prepare(`INSERT INTO learned (scope, key, percent, observed, median_x100, previous, changed_at, since, updated_at) VALUES ('project', ?, ?, 12, ?, 0, ?, 0, ?)`);
  for (let p = 0; p < 20; p++) insert.run(`p${p}`, 50 + 25 * (p % 6), 160 + 25 * (p % 6), now - DAY, now - DAY);
  setKv(learned.db, 'learning_day', '2000-01-01');
  // In force for dated tasks (a row says so only where it moved the start, review H2: not judged here).
  const margins = marginsFor(learned.db, profileValues(learned.db));
  assert.ok(learned.db.prepare("SELECT * FROM tasks WHERE status != 'done' AND deadline_ts IS NOT NULL").all().some((task) => margins.of(task).learned), 'a learned margin is in force');
  // Two whole readings of Today differ by more than the budget from one run to the next: what the rows
  // add is their read, each task's margin and, for each dated task a row decides, its sentence
  // (marginsFor, of() and learnedWords, as readFacts does), judged by itself; the two whole readings,
  // taken in turn, are said beside it.
  const before = yardstick();
  const [without, withRows] = inTurn([() => readToday(none.db, now, PLAN_DEPS), () => readToday(learned.db, now, PLAN_DEPS)]);
  const open = learned.db.prepare("SELECT * FROM tasks WHERE status != 'done'").all();
  // Read in batches of twenty (E2 of 12b): one reading is well above the clock's grain.
  const added = cpuLowestOf(() => {
    const margins = marginsFor(learned.db, profileValues(learned.db));
    for (const task of open) {
      const { learned: row } = margins.of(task);
      if (row && task.deadline_ts != null) learnedWords(row);
    }
  }, { batch: 20 });
  const after = yardstick();
  reportBudget(t, `what 20 learned rows add to Today (Today ${without.toFixed(2)} ms with none, ${withRows.toFixed(2)} with them)`, added,
    judgeBudget({ ms: added.lowest, budget: (scale) => BUDGET.today * scale, yardstick: [before, after] }));
});
