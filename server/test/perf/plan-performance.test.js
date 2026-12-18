// Performance: the planner's time budget (docs/SCHEDULING.md §10): 200 open tasks over 30 days plan
// in under 200 ms. The lowest CPU time of nine runs, after one to warm up, judged against a yardstick
// read before and after (plan-corpus.js withinBudget, E4: a machine up to three times slower loosens
// the budget as much; past that the run is not judged). Run after the unit files, one file at a time
// (package.json "test:perf"): beside the property files a case measured at a fraction of its budget
// could take most of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';
import { scenario, ids, withinBudget, resetDay } from '../support/plan-corpus.js';
import { checkSpan } from '../../src/today.js';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { expandWindows, expandBusy } from '../../src/day-windows.js';
import { seededModel } from '../support/day-model.js';

/**
 * Each case also carries its lowest CPU time as recorded on the quiet machine (`quiet`, the highest of
 * three runs on 2026-12-12): it fails at REGRESSION (1.5) times that, scaled like the
 * budget, when that is below the budget, so a doubling fails on the quiet machine. A deliberate
 * change in a case's cost records its new reading here, in the commit that makes it.
 *
 * 200 ms. Under coverage, and only there, the planner is measured against five times that: c8 sets
 * NODE_V8_COVERAGE for the processes it measures, and V8's counting of every block made the slowest
 * case about three times slower on the development machine (127 ms → 364 ms), and four times in the
 * combined coverage run beside the component suite (499 ms). The unit suite run on its own, without
 * coverage, keeps the budget of 200 ms.
 */
const COVERAGE_FACTOR = 5;
const BUDGET_MS = 200 * (process.env.NODE_V8_COVERAGE ? COVERAGE_FACTOR : 1);

test('200 open tasks over 30 days plan within the budget', (t) => {
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30 });
  withinBudget(t, 'a plan', () => planSchedule({ ...input, makeId: ids('b') }), BUDGET_MS, { quiet: 4.4 });
});

test('an overloaded plan with reasons and options stays within the budget', (t) => {
  // The 200-task corpus plus forty four-hour hard tasks due within five days: dozens of issues,
  // three of them with options, each option a full plan again.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30 });
  const day = 24 * 60 * 60 * 1000;
  const tasks = [...input.tasks, ...Array.from({ length: 40 }, (_, i) => ({
    id: `h${i}`, title: `Obligation ${i}`, priority: 'high', status: 'todo', category: i % 3 ? 'work' : 'personal',
    duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: input.now + ((i % 5) + 1) * day, deadline_kind: 'hard', created_at: i,
  }))];
  const result = planSchedule({ ...input, tasks, makeId: ids('o') });
  assert.ok(result.issues.length > 20, `${result.issues.length} issues`);
  assert.ok(result.issues.slice(0, 3).some((i) => i.options.length), 'options were computed');
  withinBudget(t, 'an overloaded plan', () => planSchedule({ ...input, tasks, makeId: ids('b') }), BUDGET_MS, { quiet: 14 });
});

test('the same plans with the shape of a day stay within the budget', (t) => {
  // Windows from day profiles for 30 days, sleep every night, commute, travel and forty more busy intervals.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, day: {} });
  const busy = [...input.busy, ...Array.from({ length: 40 }, (_, i) => ({ start_ts: input.now + i * 17 * 60 * 60 * 1000, end_ts: input.now + (i * 17 + 1) * 60 * 60 * 1000, type: 'travel' }))];
  assert.ok(input.windows.length > 30 && busy.length >= 70, `${input.windows.length} windows, ${busy.length} busy`);
  const day = 24 * 60 * 60 * 1000;
  const hard = Array.from({ length: 40 }, (_, i) => ({
    id: `h${i}`, title: `Obligation ${i}`, priority: 'high', status: 'todo', category: i % 3 ? 'work' : 'personal',
    duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: input.now + ((i % 5) + 1) * day, deadline_kind: 'hard', created_at: i,
  }));
  for (const [tasks, quiet] of [[input.tasks, 5.1], [[...input.tasks, ...hard], 11]]) {
    if (!withinBudget(t, `${tasks.length} tasks with the day's shape`, () => planSchedule({ ...input, tasks, busy, makeId: ids('b') }), BUDGET_MS, { quiet }).judged) return;
  }
});

test('the same plans with sessions and breaks stay within the budget', (t) => {
  // The day's shape above with the rules of a day: sessions, breaks and the timeline they need.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, day: {}, rules: true });
  const day = 24 * 60 * 60 * 1000;
  const hard = Array.from({ length: 40 }, (_, i) => ({
    id: `h${i}`, title: `Obligation ${i}`, priority: 'high', status: 'todo', category: i % 3 ? 'work' : 'personal',
    duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: input.now + ((i % 5) + 1) * day, deadline_kind: 'hard', created_at: i,
  }));
  for (const [tasks, quiet] of [[input.tasks, 5.3], [[...input.tasks, ...hard], 35]]) {
    if (!withinBudget(t, `${tasks.length} tasks with sessions and breaks`, () => planSchedule({ ...input, tasks, makeId: ids('b') }), BUDGET_MS, { quiet }).judged) return;
  }
});

/** The forty four-hour obligations due within five days that overload a corpus. */
const obligations = (input) => Array.from({ length: 40 }, (_, i) => ({
  id: `h${i}`, title: `Obligation ${i}`, priority: 'high', status: 'todo', category: i % 3 ? 'work' : 'personal',
  duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: input.now + ((i % 5) + 1) * 24 * 60 * 60 * 1000, deadline_kind: 'hard', created_at: i,
}));
/** The plan stored for `input`, and the input of one more plan with two hours from now taken as an event. */
function whatIf(input) {
  const stored = planSchedule({ ...input, makeId: ids('s') });
  const from = Math.ceil(input.now / (15 * 60 * 1000)) * 15 * 60 * 1000;
  return {
    ...input, events: [...input.events, { id: 'check', title: 'Time off', start_ts: from, end_ts: from + 120 * 60 * 1000 }],
    previous: stored.blocks, previousShape: stored.shape, past: stored.past, previousRelaxed: stored.relaxed, options: false,
  };
}

test('half the deadlines hard, without extra obligations, stays within the budget', (t) => {
  // The corpus of the case below without its forty obligations: fewer issues, but each of the first
  // three tried with options, and more tasks left without room.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, with: { hard: 0.5 }, day: {}, rules: true });
  withinBudget(t, 'the plan', () => planSchedule({ ...input, makeId: ids('b') }), BUDGET_MS, { quiet: 92 });
});

test('one more plan without options from a stored plan stays within 50 ms', (t) => {
  // A what-if (Phase 5's "could I take this off"): the rules corpus, two hours taken.
  const input = whatIf(scenario(7, { tasks: 200, events: 120, horizonDays: 30, day: {}, rules: true }));
  const result = planSchedule({ ...input, makeId: ids('w') });
  assert.ok(result.issues.every((i) => i.options.length === 0), 'no option is listed');
  const budget = 50 * (process.env.NODE_V8_COVERAGE ? COVERAGE_FACTOR : 1);
  withinBudget(t, 'the plan', () => planSchedule({ ...input, makeId: ids('w') }), budget, { quiet: 6 });
});

test('the same on the half-hard corpus stays within 100 ms', (t) => {
  const input = whatIf(scenario(7, { tasks: 200, events: 120, horizonDays: 30, with: { hard: 0.5 }, day: {}, rules: true }));
  const budget = 100 * (process.env.NODE_V8_COVERAGE ? COVERAGE_FACTOR : 1);
  withinBudget(t, 'the plan', () => planSchedule({ ...input, makeId: ids('w') }), budget, { quiet: 26 });
});

test('an overloaded plan with rules, the ladder, reasons and options stays within the budget', (t) => {
  // Half the deadlines hard, kinds of activity, transitions, small tasks and a target, and forty
  // four-hour obligations: the ladder tries its rungs in every round of settling and in every option.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, with: { hard: 0.5 }, day: {}, rules: true });
  const tasks = [...input.tasks, ...obligations(input)];
  assert.ok(input.shape.transition && input.days, 'every feature is on');
  const result = planSchedule({ ...input, tasks, makeId: ids('o') });
  assert.ok(result.issues.slice(0, 3).some((i) => i.options.length), 'options were computed');
  withinBudget(t, 'the plan', () => planSchedule({ ...input, tasks, makeId: ids('b') }), BUDGET_MS, { quiet: 69 });
});

test('a check on the day-shape corpus stays within 50 ms', (t) => {
  // "Could I take two hours off?": the replan without them and the one with them.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, day: {}, rules: true });
  const stored = planSchedule({ ...input, makeId: ids('s') });
  const span = { from: input.now, to: input.now + 120 * 60 * 1000 };
  assert.notEqual(checkSpan(input, stored, span).verdict, 'no', 'one trial, no halving');
  const budget = 50 * (process.env.NODE_V8_COVERAGE ? COVERAGE_FACTOR : 1);
  withinBudget(t, 'the check', () => checkSpan(input, stored, span), budget, { quiet: 12 });
});

test('a no with its largest stretch stays within 250 ms', (t) => {
  // Three hours from a block of a hard date: a no, then the search for the largest stretch.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, with: { hard: 0.5 }, day: {}, rules: true });
  const stored = planSchedule({ ...input, makeId: ids('s') });
  const hard = new Set(input.tasks.filter((t) => t.deadline_kind === 'hard').map((t) => t.id));
  const span = stored.blocks.filter((b) => hard.has(b.task_id) && b.start_ts > input.now).sort((a, b) => a.start_ts - b.start_ts)
    .map((b) => ({ from: b.start_ts, to: b.start_ts + 180 * 60 * 1000 }))
    .find((s) => checkSpan(input, stored, s).largest);
  assert.equal(checkSpan(input, stored, span).verdict, 'no', 'a no with a largest stretch');
  const budget = 250 * (process.env.NODE_V8_COVERAGE ? COVERAGE_FACTOR : 1);
  withinBudget(t, 'the check', () => checkSpan(input, stored, span), budget, { quiet: 181 });
});

test('a reset on the half-hard corpus stays within the whole-replan budget', (t) => {
  // Reset My Day (docs/SCHEDULING.md §9): the plan made at the day's start, then the rest of the day
  // planned again from now, every unpinned block of it let go; with options, as the server stores it.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, with: { hard: 0.5 }, day: {}, rules: true });
  const day = resetDay(input);
  const stored = planSchedule({ ...input, now: day.start, makeId: ids('s') });
  const reset = { ...input, previous: stored.blocks.filter((b) => b.end_ts > input.now), previousShape: stored.shape, past: stored.past, previousRelaxed: stored.relaxed, rebuildDay: { from: day.from, to: day.to, ahead: true } };
  const result = planSchedule({ ...reset, makeId: ids('r') });
  assert.ok(stored.blocks.some((b) => b.start_ts >= day.from && b.start_ts < day.to && b.end_ts > input.now) && result.blocks.length > 100, 'a day with blocks to let go');
  const budget = 300 * (process.env.NODE_V8_COVERAGE ? COVERAGE_FACTOR : 1);
  withinBudget(t, 'the plan', () => planSchedule({ ...reset, makeId: ids('r') }), budget, { quiet: 157 });
});

// ---------- The service: plan and store (moved from the unit files, E5) ----------

/** Recorded on the quiet machine, the highest of three runs on 2026-12-12 (see `quiet` above). */
const WHOLE_QUIET = 6.5;
const UNCHANGED_QUIET = 5.9;
const SHAPED_QUIET = 5.3;
/**
 * Sixty days expanded, Read in batches of 20 (Phase 13 B1), six quiet runs on 2026-12-18 (yardstick 1.70 to 1.89 ms), ms per call: 0.1505, 0.1485, 0.1586, 0.1516, 0.1479,
 * 0.1487. The highest rounded up to two digits (it was 0.19), so the limit, 1.5 times it, is the rule's 0.24.
 */
const EXPAND_QUIET = 0.16;

const weekdays = Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: !['sat', 'sun'].includes(d), start: '09:00', end: '17:00' }]));
/** The 200-task corpus stored in a database, as the scheduler's unit tests store it, with day shape `on` or off. */
function stored(on) {
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30 });
  const settings = { ...input.settings, workHours: input.settings.workHours ?? weekdays, personalHours: input.settings.personalHours ?? weekdays };
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: on } }, { now: 0 });
  applyHours(db, 'work', settings.workHours, { now: 0, makeId: ids('w') });
  applyHours(db, 'personal', settings.personalHours, { now: 0, makeId: ids('w') });
  const insertTask = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, created_at)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @created_at)`);
  for (const t of input.tasks) insertTask.run({ title: 'Task', priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: 1, ...t });
  const insertEvent = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES (@id, @title, @start_ts, @end_ts, 1)');
  for (const e of input.events) insertEvent.run({ id: e.id, title: e.title, start_ts: e.start_ts, end_ts: e.end_ts });
  const deps = { getSettings: () => settings, refreshSeries: () => {}, makeId: ids('id'), emit: () => {} };
  return { db, deps, now: input.now };
}
/** A replan from an empty plan (every block stored again), as at start-up. */
const whole = ({ db, deps, now }) => () => {
  db.prepare('DELETE FROM schedule_blocks').run();
  replan(db, 'startup', now, deps, { fresh: true });
};

test('a whole replan of 200 tasks (plan and store) stays within 300 ms, an unchanged one within 200', (t) => {
  const s = stored(false);
  if (!withinBudget(t, 'a whole replan', whole(s), 300, { quiet: WHOLE_QUIET }).judged) return;
  withinBudget(t, 'an unchanged replan', () => replan(s.db, 'tick', s.now, s.deps), 200, { quiet: UNCHANGED_QUIET });
});

test('a whole replan of 200 tasks with day shape on stays within 300 ms', (t) => {
  withinBudget(t, 'a whole replan with day shape', whole(stored(true)), 300, { quiet: SHAPED_QUIET });
});

test('sixty days of windows and busy time are expanded within 5 ms', (t) => {
  const model = seededModel();
  const from = Date.UTC(2030, 0, 7);
  withinBudget(t, 'sixty days expanded', () => {
    expandWindows(model, from, from + 60 * 24 * 60 * 60 * 1000);
    expandBusy(model, { sleep: { bedtime: 1410, minutes: 480 } }, from, from + 60 * 24 * 60 * 60 * 1000);
  }, 5, { quiet: EXPAND_QUIET, batch: 20 });
});
