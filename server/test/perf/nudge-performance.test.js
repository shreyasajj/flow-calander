process.env.TZ = 'UTC';
// Performance: the nudges' share of the tick on 200 tasks over 30 days (docs/superpowers/plans/
// 2026-12-12-phase-7.md, Task 10), by the CPU clock (the lowest of nine after one to warm up),
// judged against a yardstick read before and after (plan-corpus.js, E4). With nothing due a tick only
// asks whether a pass is owed: under 1 ms. A full pass reads Today's facts and decides: within half
// as much again as reading Today itself, and 5 ms (a ratio: both slow together on a busy machine).
// What waits, as the phone reads it (GET /api/nudges/pending, with the plan's workable facts, E6):
// within one reading of Today (a ratio too). With Home Assistant on (7b, Task 16), the same pass routes
// what sounds within the same budget, and delivering with nothing owed is one indexed read: under 1 ms.
// And no write route runs a pass: only the tick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, planInput } from '../../src/scheduler.js';
import { planSchedule } from '../../src/plan.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { readToday } from '../../src/today.js';
import { pass, passOwed, pendingNudges } from '../../src/nudge-store.js';
import { deliver, setChannelToken } from '../../src/nudge-channels.js';
import { scenario, ids, cpuLowest, threadCpu, yardstick, judgeBudget, reportBudget, withinBudget, REGRESSION } from '../support/plan-corpus.js';

const hours = (days, start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: days.includes(d), start, end }]));
const SETTINGS = { horizonDays: 30, workHours: hours(['mon', 'tue', 'wed', 'thu', 'fri'], '09:00', '17:00'), personalHours: hours(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], '18:00', '22:00') };

/** A full pass's cost over Today's, recorded on the quiet machine (the highest of three runs on 2026-12-12: 12.3 ms over 17.4): a doubling fails. */
const FULL_OVER_TODAY = 0.71;
/** What waits over Today, recorded likewise (the highest of three runs on 2026-12-12: 1.4 ms over 17.8, 13 rows waiting). */
const PENDING_OVER_TODAY = 0.08;
/**
 * A tick with nothing due, and delivering with nothing owed (ceiling 1 ms; recorded at 0.035 ms each, read
 * one call at a time). Read in batches of 20 (Phase 13 B1), six quiet runs on 2026-12-18 (yardstick 1.70 to 1.89 ms), ms per call: a tick 0.0276, 0.0290,
 * 0.0301, 0.0281, 0.0272, 0.0303; delivering 0.0466, 0.0457, 0.0464, 0.0477, 0.0470, 0.0471. Each budget 1.5
 * times its highest, rounded up to two digits (both were 0.0525, 1.5 times the recorded 0.035).
 * Delivering rose with a feature, not the clock's grain: read the same way (batches of 20, three runs,
 * 2026-12-18) it is 0.026 ms at a5f113c, where 0.035 was set, and at 4ad940a; 0.041 at 2c17e96 (the
 * time to leave said on a speaker: deliver reads the speaker's rows too); 0.045 at 93b4e2b.
 */
const BUDGET_IDLE = { tick: 0.046, deliver: 0.072 };

test('a tick with nothing due costs under 1 ms; a full pass on 200 tasks is within Today × 1.5 + 5 ms; what waits within Today', (t) => {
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
  for (const e of input.events) insertEvent.run({ id: e.id, title: e.title, start_ts: e.start_ts, end_ts: e.end_ts });
  const deps = { getSettings: () => SETTINGS, refreshSeries: () => {}, makeId: ids('id'), emit: () => {}, actor: 'user' };
  replan(db, 'test', input.now, deps);

  pass(db, input.now, deps); // arms: what is already due is recorded
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM nudges WHERE status = 'pending'").get().n > 0, 'something waits');
  const later = input.now + 1000;
  assert.equal(passOwed(db, later), false, 'nothing owed a second later');
  // Not judged on a slow machine; the ratio below is judged regardless.
  const idle = withinBudget(t, 'a tick with nothing due', () => passOwed(db, later), BUDGET_IDLE.tick, { batch: 20 });

  const before = yardstick();
  const today = cpuLowest(() => readToday(db, input.now, deps));
  const full = cpuLowest(() => pass(db, input.now, deps));
  const waiting = pendingNudges(db, input.now, deps).nudges;
  assert.ok(waiting.some((n) => n.kind === 'up_next' || n.kind === 'start'), 'an up-next or start waits: the workable facts are read');
  const pending = cpuLowest(() => pendingNudges(db, input.now, deps));
  const after = yardstick();
  console.log(`nudges: nothing due ${idle.lowest.toFixed(3)} ms; full pass ${full.lowest.toFixed(1)} ms; what waits (${waiting.length}) ${pending.lowest.toFixed(1)} ms; Today ${today.lowest.toFixed(1)} ms (lowest of nine)`);
  reportBudget(t, `what waits (Today ${today.lowest.toFixed(1)} ms)`, pending, judgeBudget({ ms: pending.lowest, budget: () => Math.min(today.lowest, today.lowest * PENDING_OVER_TODAY * REGRESSION), yardstick: [before, after], ratio: true }));
  reportBudget(t, `a full pass (Today ${today.lowest.toFixed(1)} ms)`, full, judgeBudget({ ms: full.lowest, budget: (scale) => Math.min(today.lowest * 1.5 + 5 * scale, today.lowest * FULL_OVER_TODAY * REGRESSION), yardstick: [before, after], ratio: true }));

  // Home Assistant on: the pass also routes what it says (one read of the channel, one of a phone's row per row said).
  const notify = { homeAssistant: { enabled: true, url: 'http://ha.lan:8123', service: 'mobile_app_x', titles: true }, speaker: { enabled: false, entity: '', tts: '' } };
  const on = { ...deps, getSettings: () => ({ ...SETTINGS, notify }), fetch: () => { throw new Error('nothing is owed'); } };
  setChannelToken(db, input.now, 'token');
  const onBefore = yardstick();
  const fullOn = cpuLowest(() => pass(db, input.now, on));
  const onAfter = yardstick();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM nudge_deliveries WHERE channel = 'home_assistant'").get().n, 0, 'nothing new was said: nothing is owed');
  const delivering = withinBudget(t, 'delivering with nothing owed', () => deliver(db, later, on), BUDGET_IDLE.deliver, { batch: 20 });
  console.log(`nudges, Home Assistant on: full pass ${fullOn.lowest.toFixed(1)} ms; delivering with nothing owed ${delivering.lowest.toFixed(3)} ms (lowest of nine)`);
  reportBudget(t, `a full pass, Home Assistant on (Today ${today.lowest.toFixed(1)} ms)`, fullOn, judgeBudget({ ms: fullOn.lowest, budget: (scale) => Math.min(today.lowest * 1.5 + 5 * scale, today.lowest * FULL_OVER_TODAY * REGRESSION), yardstick: [onBefore, onAfter], ratio: true }));
});

test('a pass with ten follow-ups due: recorded, within the budget of a full pass (Phase 8b)', (t) => {
  const input = scenario(1, { tasks: 200, events: 60, horizonDays: 30, with: { hard: 0.5 } });
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: false } }, { now: 0 });
  applyHours(db, 'work', SETTINGS.workHours, { now: 0, makeId: ids('w') });
  applyHours(db, 'personal', SETTINGS.personalHours, { now: 0, makeId: ids('w') });
  const insertTask = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, earliest_start_ts, created_at)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @deadline_kind, @earliest_start_ts, @created_at)`);
  for (const x of input.tasks) insertTask.run({ title: x.id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, earliest_start_ts: null, created_at: 1, ...x, deadline_kind: x.deadline_kind ?? 'soft' });
  const insertEvent = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, all_day, created_at) VALUES (@id, @title, @start_ts, @end_ts, 0, 1)');
  for (const e of input.events) insertEvent.run({ id: e.id, title: e.title, start_ts: e.start_ts, end_ts: e.end_ts });
  // Ten undated tasks wait on someone, each with a follow-up due a minute after the pass that arms.
  const later = input.now + 60 * 1000;
  const waiting = db.prepare('UPDATE tasks SET waiting_on = ?, waiting_since = ?, follow_up_ts = ? WHERE id = ?');
  for (const x of input.tasks.filter((y) => y.deadline_ts == null).slice(0, 10)) waiting.run('Sam', input.now - 86400000, later, x.id);
  const deps = { getSettings: () => SETTINGS, refreshSeries: () => {}, makeId: ids('id'), emit: () => {}, actor: 'user' };
  replan(db, 'test', input.now, deps);
  pass(db, input.now, deps);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM nudges WHERE kind = 'follow_up' AND status = 'pending'").get().n, 10, 'ten follow-ups wait');
  // Each pass is rolled back, so that each of the nine says the ten again.
  const once = () => {
    db.exec('SAVEPOINT measured');
    pass(db, later, deps);
    db.exec('ROLLBACK TO measured; RELEASE measured');
  };
  db.exec('SAVEPOINT look');
  const said = pass(db, later, deps).said.filter((x) => x.kind === 'follow_up');
  db.exec('ROLLBACK TO look; RELEASE look');
  assert.deepEqual([said.length, said.filter((x) => !x.quiet).length], [10, 1], 'ten said in one pass, one of them aloud');
  const before = yardstick();
  const today = cpuLowest(() => readToday(db, later, deps));
  const full = cpuLowest(once);
  const after = yardstick();
  console.log(`nudges, ten follow-ups due: a pass ${full.lowest.toFixed(1)} ms; Today ${today.lowest.toFixed(1)} ms (lowest of nine)`);
  reportBudget(t, `a pass with ten follow-ups due (Today ${today.lowest.toFixed(1)} ms)`, full, judgeBudget({ ms: full.lowest, budget: (scale) => Math.min(today.lowest * 1.5 + 5 * scale, today.lowest * FULL_OVER_TODAY * REGRESSION), yardstick: [before, after], ratio: true }));
});

test('a pass at which a last call is confirmed: recorded; what the confirmation adds is within ten plans\' time (E1)', (t) => {
  // Four fixed dates on Monday 7 January 2030. At 11:15 AM two last calls are near their moment, each
  // confirmed by searching forward (the reading's budget of plans spent on them); at 9 AM none is.
  const at = (h, m = 0) => Date.UTC(2030, 0, 7, h, m);
  const deps = { getSettings: () => SETTINGS, refreshSeries: () => {}, makeId: ids('id'), emit: () => {}, actor: 'user' };
  const setup = (now) => {
    const db = new Database(':memory:');
    migrate(db, MIGRATIONS);
    writeProfile(db, { values: { day_shape: false } }, { now: 0 });
    applyHours(db, 'work', SETTINGS.workHours, { now: 0, makeId: ids('w') });
    const insert = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, created_at)
      VALUES (?, ?, 'medium', 'todo', 'work', ?, 30, ?, 'hard', 1)`);
    for (const [id, minutes, due] of [['t0', 60, at(15)], ['t1', 120, at(15)], ['t2', 30, at(12)], ['t3', 30, at(14)]]) insert.run(id, id, minutes, due);
    // Sixty undated tasks after them, so a plan weighs what it does on a real list.
    const filler = db.prepare("INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, created_at) VALUES (?, ?, 'low', 'todo', 'work', 60, 30, 1)");
    for (let i = 0; i < 60; i++) filler.run(`f${i}`, `f${i}`);
    replan(db, 'test', now, deps);
    pass(db, now, deps);
    return db;
  };
  const near = setup(at(11, 15));
  const far = setup(at(9));
  const levels = (db) => db.prepare("SELECT subject_id, level FROM nudges WHERE kind = 'last_call' ORDER BY subject_id").all().map((r) => `${r.subject_id} ${r.level}`);
  assert.ok(levels(near).includes('t3 3'), `confirmed near its moment: ${levels(near)}`);
  assert.ok(levels(far).every((x) => x.endsWith(' 2')), `none confirmed far from it: ${levels(far)}`);
  const before = yardstick();
  // One plan as the confirmation makes it: the task not startable before a moment, the rest kept.
  const input = planInput(near, at(11, 15), deps);
  const whatIf = { ...input, tasks: input.tasks.map((x) => (x.id === 't3' ? { ...x, earliest_start_ts: at(13, 30) } : x)), previous: input.previous.filter((b) => b.task_id !== 't3'), options: false, makeId: () => 'what-if' };
  const plan = cpuLowest(() => planSchedule(whatIf));
  const confirming = cpuLowest(() => pass(near, at(11, 15), deps));
  const plain = cpuLowest(() => pass(far, at(9), deps));
  const after = yardstick();
  const added = { lowest: Math.max(0, confirming.lowest - plain.lowest), median: Math.max(0, confirming.median - plain.median) };
  console.log(`nudges, last calls confirmed: a pass ${confirming.lowest.toFixed(2)} ms, one with none near ${plain.lowest.toFixed(2)} ms, one plan ${plan.lowest.toFixed(2)} ms (lowest of nine)`);
  reportBudget(t, `what confirming adds to a pass (one plan ${plan.lowest.toFixed(2)} ms)`, added, judgeBudget({ ms: added.lowest, budget: () => 10 * plan.lowest, yardstick: [before, after], ratio: true }));
});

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

test('a pass with three fixed dates planned soon that hold costs at most three plans more than one that asks nothing (Phase 13 L3)', (t) => {
  // Monday 7 January 2030, 9 AM. Three quarter hours with dates in the afternoon, planned at 9, 9:15 and
  // 9:30 AM: each planned start is within 45 minutes, so each pass asks the planner once whether waiting
  // until 9:45 AM keeps its date, and each holds (one plan each). The same list with the three not
  // startable before 11 AM asks nothing. Sixty undated tasks after them, so a plan weighs what it does.
  const at = (h, m = 0) => Date.UTC(2030, 0, 7, h, m);
  const deps = { getSettings: () => SETTINGS, refreshSeries: () => {}, makeId: ids('id'), emit: () => {}, actor: 'user' };
  const setup = (from) => {
    const db = new Database(':memory:');
    migrate(db, MIGRATIONS);
    writeProfile(db, { values: { day_shape: false } }, { now: 0 });
    applyHours(db, 'work', SETTINGS.workHours, { now: 0, makeId: ids('w') });
    const insert = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, earliest_start_ts, created_at)
      VALUES (?, ?, 'high', 'todo', 'work', 15, 15, ?, 'hard', ?, 1)`);
    for (const [id, due] of [['d0', at(15)], ['d1', at(15, 30)], ['d2', at(16)]]) insert.run(id, id, due, from);
    const filler = db.prepare("INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, created_at) VALUES (?, ?, 'low', 'todo', 'work', 60, 30, 1)");
    for (let i = 0; i < 60; i++) filler.run(`f${i}`, `f${i}`);
    replan(db, 'test', at(9), deps);
    pass(db, at(9), deps);
    return db;
  };
  const soon = setup(null);
  const plain = setup(at(11));
  const starts = (db) => db.prepare("SELECT MIN(start_ts) AS s FROM schedule_blocks WHERE task_id IN ('d0', 'd1', 'd2') GROUP BY task_id ORDER BY task_id").all().map((r) => r.s);
  assert.deepEqual(starts(soon), [at(9), at(9, 15), at(9, 30)], 'planned within 45 minutes');
  assert.ok(starts(plain).every((s) => s >= at(11)), 'planned later: no question');
  const calls = (db) => db.prepare("SELECT level FROM nudges WHERE kind = 'last_call'").all().map((r) => r.level);
  assert.ok(calls(soon).every((l) => l === 2), `each holds: no call is confirmed ${calls(soon)}`);
  const before = yardstick();
  // One plan as the question makes it: the task not startable before 9:45 AM, the rest kept.
  const input = planInput(soon, at(9), deps);
  const whatIf = { ...input, tasks: input.tasks.map((x) => (x.id === 'd0' ? { ...x, earliest_start_ts: at(9, 45) } : x)), previous: input.previous.filter((b) => b.task_id !== 'd0'), options: false, makeId: () => 'what-if' };
  const [asking, quiet, plan] = inTurn([() => pass(soon, at(9), deps), () => pass(plain, at(9), deps), () => planSchedule(whatIf)]);
  const after = yardstick();
  const added = Math.max(0, asking - quiet);
  console.log(`nudges, three planned soon that hold: a pass ${asking.toFixed(2)} ms, one that asks nothing ${quiet.toFixed(2)} ms, one plan ${plan.toFixed(2)} ms (lowest of fifteen, in turn)`);
  reportBudget(t, `what three questions add to a pass (one plan ${plan.toFixed(2)} ms)`, { lowest: added, median: added }, judgeBudget({ ms: added, budget: () => 3 * plan * REGRESSION, yardstick: [before, after], ratio: true }));
});

test('no write route runs a pass: only the tick\'s job (tickNudges) calls it, and only index.js calls that', () => {
  const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src');
  const files = fs.readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.js'));
  const calls = files.flatMap((f) => fs.readFileSync(path.join(src, f), 'utf8').split('\n')
    .filter((line) => /(^|[^\w.])pass\(db/.test(line) && !/function pass\(/.test(line)).map((line) => `${f}: ${line.trim()}`));
  const ticks = files.flatMap((f) => fs.readFileSync(path.join(src, f), 'utf8').split('\n').filter((line) => /tickNudges\(db/.test(line) && !/function tickNudges\(/.test(line)).map((line) => `${f}: ${line.trim()}`));
  assert.deepEqual(ticks, ['index.js: tickNudges(db, now, planDeps);']);
  assert.deepEqual(calls, ['nudge-store.js: pass(db, now, deps);']);
});
