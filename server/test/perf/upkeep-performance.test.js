process.env.TZ = 'UTC';
// Performance of Phase 10 (docs/superpowers/plans/2026-12-18-phase-10.md, Task 9, M5), by the CPU
// clock (the lowest of nine after one to warm up), judged against a yardstick read before and after
// (plan-corpus.js: not judged while the machine's speed changes or is past three times the quiet one).
// Each budget is 1.5 times the measurement, rounded up to two digits, within the plan's ceilings:
// Today with 40 items at most 0.3 ms over Today with none; sessionOf on 60 items under 1 ms; "I
// cleaned the kitchen and did the laundry" with 40 items under 3 ms over "what's my plan today";
// nextAction with low within 8% of without (ceiling 10%). Run one file at a time (package.json "test:perf").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { readToday } from '../../src/today.js';
import { say } from '../../src/say.js';
import { readUpkeep, markDone } from '../../src/upkeep-store.js';
import { readEnergy, setEnergy } from '../../src/energy-store.js';
import { sessionOf } from '../../src/upkeep.js';
import { planSchedule } from '../../src/plan.js';
import { obligationsOf } from '../../src/obligations.js';
import { freedomOf } from '../../src/freedom.js';
import { nextAction } from '../../src/next-action.js';
import { dayEndOf } from '../../src/today.js';
import { scenario, ids, seeded, cpuLowestOf, threadCpu, yardstick, judgeBudget, reportBudget, withinBudget } from '../support/plan-corpus.js';

const DAY = 24 * 60 * 60 * 1000;
const hours = (days, start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: days.includes(d), start, end }]));
const SETTINGS = { horizonDays: 30, workHours: hours(['mon', 'tue', 'wed', 'thu', 'fri'], '09:00', '17:00'), personalHours: hours(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], '18:00', '22:00') };
const PLAN_DEPS = { getSettings: () => SETTINGS, refreshSeries: () => 0, makeId: ids('b'), emit: () => {} };

/**
 * M5, the highest of three runs' lowest readings on 2026-12-17 at the quiet yardstick (1.8 to 1.9 ms),
 * and the budgets set at 1.5 times them, rounded up to two digits, under the plan's ceilings.
 */
const BUDGET = {
  // What 40 items add to Today (readUpkeep): 0.10 ms when set; ceiling 0.3. Today itself read 12.9 ms with
  // none, 12.9 to 13.1 with them. It read 0.13 to 0.14 and failed about one judged run in three: not the
  // clock's grain but a real cost, read in batches at each later commit to the upkeep files (0.10 to
  // 0.11 up to b18450a, 0.13 from 941e659, "an item resumed counts from the day it is resumed", which
  // reads each item's counted day as well as its last done day: a correctness fix, its cost accepted).
  // Read in batches of 20 (Phase 13 B1), six quiet runs on 2026-12-18 (yardstick 1.70 to 1.89 ms), ms per call: 0.1373, 0.1335, 0.1390, 0.1356, 0.1373, 0.1356; by the rule 0.21 (it was 0.15).
  today: 0.21,
  // sessionOf on 60 items: 0.09 ms when set, 0.13 from the same commit; ceiling 1. Read in batches of 20 (Phase 13 B1), six quiet runs on 2026-12-18 (yardstick 1.70 to 1.89 ms), ms per call:
  // 0.1227, 0.1280, 0.1272, 0.1288, 0.1289, 0.1270; by the rule 0.20 (it was 0.14).
  session: 0.2,
  sentence: 2.3, // the two chores said over "what's my plan today": 1.53 ms; ceiling 3
  // nextAction with low against without, after light is read once per task (review flagged 8): 0.98
  // to 1.02 times over thirteen runs on 2026-12-17 (1.00 to 1.02 before it on this case, which sorts
  // few light tasks). The highest reading plus three times the spread between runs (0.02): 1.08,
  // under the ceiling of 1.1.
  low: 1.08,
};

/**
 * The lowest of `runs` readings of each of `fns`, taken in turn after one of each to warm up, so a
 * change of the machine's speed falls on all of them alike. → [ms…]
 */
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

/** 200 tasks over 30 days, planned, as the other budgets of Today read them; with `items` chores kept. */
function homeOf(items) {
  const input = scenario(1, { tasks: 200, events: 60, horizonDays: 30, with: { hard: 0.5 } });
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: false } }, { now: 0 });
  applyHours(db, 'work', SETTINGS.workHours, { now: 0, makeId: ids('w') });
  applyHours(db, 'personal', SETTINGS.personalHours, { now: 0, makeId: ids('w') });
  const insertTask = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, earliest_start_ts, created_at)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @deadline_kind, @earliest_start_ts, @created_at)`);
  for (const task of input.tasks) insertTask.run({ title: task.id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, earliest_start_ts: null, created_at: 1, ...task, deadline_kind: task.deadline_kind ?? 'soft' });
  replan(db, 'test', input.now, PLAN_DEPS);
  const insertItem = db.prepare(`INSERT INTO upkeep_items (id, name, every_days, max_days, minutes, note, paused, last_done_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?)`);
  const r = seeded(10);
  // Kitchen and Laundry first, then 38 more; none done today, their dates spread so every other state is read.
  for (let i = 0; i < items; i++) {
    const every = [1, 3, 7, 14, 30][i % 5];
    const done = r() < 0.15 ? null : input.now - (1 + Math.floor(r() * every * 2.5)) * DAY;
    insertItem.run(`u${i}`, ['Kitchen', 'Laundry'][i] ?? `Chore ${i}`, every, every * 2, [5, 10, 15, 20][i % 4], i % 13 === 12 ? 1 : 0, done, input.now - 60 * DAY, input.now - 60 * DAY);
  }
  return { db, input };
}

test('Today with 40 items kept at home is within its budget of Today with none', (t) => {
  const none = homeOf(0);
  const home = homeOf(40);
  const now = none.input.now;
  assert.equal(readToday(none.db, now, PLAN_DEPS).upkeep, null);
  assert.ok(readToday(home.db, now, PLAN_DEPS).upkeep.session.length > 0, 'something is due');
  // Two readings of Today (about 13 ms each) differ by more than the budget from one run to the next:
  // what the items add is the read of the list and its session (readUpkeep), judged by itself; the
  // two whole readings, taken in turn, are said beside it.
  const before = yardstick();
  const [without, withItems] = inTurn([() => readToday(none.db, now, PLAN_DEPS), () => readToday(home.db, now, PLAN_DEPS)]);
  const added = cpuLowestOf(() => readUpkeep(home.db, now), { batch: 20 });
  const after = yardstick();
  reportBudget(t, `what 40 items add to Today (Today ${without.toFixed(2)} ms with none, ${withItems.toFixed(2)} with them)`, added,
    judgeBudget({ ms: added.lowest, budget: (scale) => BUDGET.today * scale, yardstick: [before, after] }));
});

test('the session of 60 items is read within its budget', (t) => {
  const r = seeded(12);
  const items = Array.from({ length: 60 }, (_, i) => {
    const every = [1, 2, 3, 7, 14, 30][i % 6];
    return { id: `u${i}`, name: `Chore ${i}`, every_days: every, max_days: every * 2, minutes: [5, 10, 15, 30][i % 4], paused: i % 11 === 10 ? 1 : 0,
      last_done_at: r() < 0.1 ? null : Date.UTC(2030, 0, 20) - Math.floor(r() * every * 3) * DAY, created_at: Date.UTC(2029, 10, 1) };
  });
  const session = sessionOf(items, '2030-01-20', 25, 240);
  assert.ok(session.session.length > 0 && session.past.length > 0, 'a session and something past its gap');
  withinBudget(t, 'sessionOf on 60 items', () => sessionOf(items, '2030-01-20', 25, 240), BUDGET.session, { batch: 20 });
});

test('"I cleaned the kitchen and did the laundry" with 40 items is within its budget of "what\'s my plan today"', async (t) => {
  const { db, input } = homeOf(40);
  let at = input.now;
  const makeId = ids('c');
  const deps = {
    getSettings: () => SETTINGS, makeId, now: () => at, interpret: async () => {}, startDay: () => ({}),
    today: (now) => readToday(db, now, PLAN_DEPS),
    upkeepDone: (now, list, options, who) => markDone(db, now, list, { ...options, older: 'skip' }, who, { makeId }), upkeep: (now) => readUpkeep(db, now),
    energy: (now) => readEnergy(db, now), setEnergy: (now, level, who) => setEnergy(db, now, level, who, { makeId }),
  };
  const principal = { kind: 'session', via: 'header' };
  const timed = async (text, step, expect) => {
    at += step;
    const started = threadCpu();
    const { status, body } = await say(db, { text }, undefined, principal, deps);
    const ms = threadCpu() - started;
    assert.equal(status, 200);
    assert.match(body.spoken, expect);
    return ms;
  };
  // Each chore said is a real write: a day apart, so neither was done on the day it is said.
  const plan = async () => timed("what's my plan today", 3 * 60000, /Task \d+/);
  const chore = async () => timed('I cleaned the kitchen and did the laundry', DAY, /Kitchen and laundry done/);
  const before = yardstick();
  await plan();
  await chore();
  const asked = [];
  const done = [];
  for (let i = 0; i < 9; i++) {
    asked.push(await plan());
    done.push(await chore());
  }
  const after = yardstick();
  asked.sort((a, b) => a - b);
  done.sort((a, b) => a - b);
  const over = Math.max(0, done[0] - asked[0]);
  reportBudget(t, `the chores said over the plan asked (${asked[0].toFixed(2)} ms against ${done[0].toFixed(2)})`, { lowest: over, median: Math.max(0, done[4] - asked[4]) },
    judgeBudget({ ms: over, budget: (scale) => BUDGET.sentence * scale, yardstick: [before, after] }));
});

test('the next action with low is within 10% of without, 200 tasks over 30 days', (t) => {
  const input = scenario(1, { tasks: 200, events: 60, horizonDays: 30, with: { hard: 0.5 } });
  const plan = planSchedule(input);
  const obligations = obligationsOf(input, plan);
  const freedom = freedomOf(input, plan, obligations, { dayEnd: dayEndOf(input, { rollover: 240 }) });
  const before = yardstick();
  const [off, on] = inTurn([() => nextAction(input, plan, obligations, freedom), () => nextAction(input, plan, obligations, freedom, { low: true })]);
  const after = yardstick();
  reportBudget(t, `nextAction with low (without: ${off.toFixed(2)} ms, ${(on / off).toFixed(2)} times)`, { lowest: on, median: on },
    judgeBudget({ ms: on, budget: () => off * BUDGET.low, yardstick: [before, after] }));
});
