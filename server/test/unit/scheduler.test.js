process.env.TZ = 'UTC'; // These examples are written on the UTC clock; the *-zone files cover other zones.
// Unit: the scheduler service — reads the inputs, plans, stores only differences, and says when
// the tick should plan. In-memory databases; repeating events are a counter; ids from ids().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { computePlan, planInput, replan, planDue, replanIfDue, startMyDay, changeDays, actOn } from '../../src/scheduler.js';
import { planSchedule } from '../../src/plan.js';
import { startTick } from '../../src/tick.js';
import { readPlan, getKv } from '../../src/plan-store.js';
import { prune, ENTRIES_KEPT_MS } from '../../src/journal.js';
import { scenario, ids } from '../support/plan-corpus.js';
import { applyHours, setOverride, setWeekdays, updateDayProfile, readDayModel } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { wantedAt } from '../../src/nudge-store.js';
import { startSession, changeSession } from '../../src/focus-sessions.js';
import { readToday } from '../../src/today.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const MONDAY = Date.UTC(2030, 0, 7);
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

const weekdays = Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: !['sat', 'sun'].includes(d), start: '09:00', end: '17:00' }]));
const SETTINGS = { horizonDays: 7, workHours: weekdays, personalHours: weekdays };

/**
 * A database holding `input` (a corpus scenario or tasks and events), and the service's dependencies.
 * The hours of `settings` are written to the usual week, as PUT /api/settings does. Day shape is
 * off, as on a database from before P4: the tests of the service as P3 built it hold unchanged; the
 * tests of day shape turn it on.
 */
function setup({ tasks = [], events = [], settings = SETTINGS } = {}) {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: false } }, { now: 0 });
  const write = ids('w');
  applyHours(db, 'work', settings.workHours, { now: 0, makeId: write });
  applyHours(db, 'personal', settings.personalHours, { now: 0, makeId: write });
  const insertTask = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, created_at)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @created_at)`);
  const insertEvent = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES (@id, @title, @start_ts, @end_ts, 1)');
  for (const t of tasks) insertTask.run({ title: 'Task', priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: 1, ...t });
  for (const e of events) insertEvent.run(e);
  const calls = { refresh: 0, emitted: [] };
  const deps = {
    getSettings: () => settings,
    refreshSeries: () => { calls.refresh += 1; },
    makeId: ids('id'),
    emit: (type, payload) => calls.emitted.push([type, payload]),
  };
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  return { db, deps, calls, changes, count, insertTask };
}
const corpus = (seed) => {
  const input = scenario(seed);
  return { input, ...setup({ tasks: input.tasks, events: input.events, settings: input.settings }) };
};

test('computing a plan writes nothing', () => {
  const { db, deps, changes } = setup({ tasks: [{ id: 'a' }, { id: 'b', duration_minutes: 120 }] });
  const n = changes();
  const plan = computePlan(db, at(0, 8), deps);
  assert.equal(plan.blocks.length, 2);
  assert.deepEqual(plan.issues, []);
  assert.equal(changes(), n);
  assert.equal(readPlan(db).blocks.length, 0);
});

test('computing reads open tasks, timed events with their names, and the stored blocks', () => {
  const { db, deps } = setup({
    tasks: [{ id: 'open', deadline_ts: at(0, 10), duration_minutes: 120 }, { id: 'done', status: 'done' }, { id: 'doing', status: 'in_progress' }],
    events: [{ id: 'standup', title: 'Standup', start_ts: at(0, 9), end_ts: at(0, 9, 30) }],
  });
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at, all_day) VALUES ('hol', 'Holiday', ?, ?, 1, 1)").run(at(0, 0), at(1, 0));
  const plan = computePlan(db, at(0, 8), deps);
  assert.deepEqual(Object.keys(plan.health).sort(), ['doing', 'open']);
  assert.ok(plan.blocks.every((b) => b.start_ts >= at(0, 9, 30)), 'the all-day event takes no time; the meeting does');
  // A block stored from an earlier plan is offered its place.
  replan(db, 'task.changed', at(0, 8), deps);
  const stored = readPlan(db).blocks;
  assert.deepEqual(computePlan(db, at(0, 8, 5), deps).blocks.map((b) => b.id), stored.map((b) => b.id));
});

test('a replan stores the plan and returns what a read returns', () => {
  const { db, deps, count } = setup({ tasks: [{ id: 'a' }, { id: 'b', duration_minutes: 100 * 60 }] });
  const result = replan(db, 'task.changed', at(0, 8), deps);
  assert.deepEqual(result, readPlan(db));
  assert.equal(result.planId, db.prepare('SELECT id FROM plans').get().id);
  assert.equal(result.generatedAt, at(0, 8));
  assert.equal(result.issues[0].kind, 'no_room_in_horizon');
  assert.equal(count('plans'), 1);
  assert.equal(db.prepare('SELECT reason FROM plans').get().reason, 'task.changed');
  assert.equal(getKv(db, 'plan_day'), '2030-01-07');
});

test('replanning unchanged data writes nothing', () => {
  for (const seed of range(1, 100)) {
    const { input, db, deps, calls, changes, count } = corpus(seed);
    replan(db, 'task.changed', input.now, deps);
    const n = changes();
    const before = readPlan(db);
    replan(db, 'tick', input.now, deps);
    assert.equal(changes(), n, `seed ${seed}: rows written`);
    assert.deepEqual(readPlan(db), before, `seed ${seed}`);
    assert.equal(calls.emitted.length, 1, `seed ${seed}: told listeners twice`);
    assert.equal(count('plans'), 1, `seed ${seed}`);
  }
});

test('block ids survive a replan caused by an unrelated task', () => {
  for (const seed of range(1, 100)) {
    const { input, db, deps, insertTask } = corpus(seed);
    const before = replan(db, 'task.changed', input.now, deps).blocks;
    insertTask.run({ id: 'new', title: 'New', priority: 'asap', status: 'todo', category: 'work', duration_minutes: 90, min_chunk_minutes: 30, deadline_ts: input.now + 3 * H, created_at: 0 });
    const after = new Set(replan(db, 'task.changed', input.now, deps).blocks.map((b) => `${b.id} ${b.start_ts} ${b.end_ts}`));
    for (const b of before.filter((x) => x.start_ts < input.now + 2 * H)) {
      assert.ok(after.has(`${b.id} ${b.start_ts} ${b.end_ts}`), `seed ${seed}: ${b.id} moved`);
    }
  }
});

test('a replan tells listeners only when something changed', () => {
  const { db, deps, calls } = setup({ tasks: [{ id: 'a' }] });
  replan(db, 'task.changed', at(0, 8), deps);
  replan(db, 'tick', at(0, 8, 1), deps);
  db.prepare("UPDATE tasks SET duration_minutes = 120 WHERE id = 'a'").run();
  replan(db, 'task.changed', at(0, 8, 2), deps);
  assert.deepEqual(calls.emitted, [
    ['plan.changed', { planId: 'id2', reason: 'task.changed', moved_minutes: 0 }],
    ['plan.changed', { planId: 'id4', reason: 'task.changed', moved_minutes: 0 }],
  ]);
});

test('a replan that fails leaves the plan and marks it for retry', () => {
  const { db, deps, calls } = setup({ tasks: [{ id: 'a' }] });
  const stored = replan(db, 'task.changed', at(0, 8), deps);
  db.prepare("UPDATE tasks SET duration_minutes = 120 WHERE id = 'a'").run();
  const failing = { ...deps, refreshSeries: () => { throw new Error('series broke'); } };
  assert.throws(() => replan(db, 'task.changed', at(0, 9), failing), /series broke/);
  assert.equal(getKv(db, 'plan_dirty'), '1');
  assert.deepEqual(readPlan(db), stored, 'the blocks are untouched');
  assert.equal(planDue(db, at(0, 8, 30)), 'dirty');
  replan(db, 'retry', at(0, 8, 30), deps);
  assert.equal(getKv(db, 'plan_dirty'), undefined);
  assert.equal(calls.emitted.length, 2);
});

test('planDue: nothing is due on a fresh plan', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a' }] });
  replan(db, 'startup', at(0, 8), deps);
  assert.equal(planDue(db, at(0, 8, 30)), null);
});

test('planDue: a block whose end has passed is due', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a' }] });
  replan(db, 'startup', at(0, 8), deps);
  assert.equal(planDue(db, at(0, 9, 59)), null);
  assert.equal(planDue(db, at(0, 10)), 'block_ended');
});

test('planDue: a new local day is due', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', status: 'done' }] });
  replan(db, 'startup', at(0, 8), deps);
  assert.equal(planDue(db, at(0, 23, 59)), null);
  assert.equal(planDue(db, at(1, 0)), 'new_day');
  // A database that was never planned is due on its first look.
  assert.equal(planDue(setup().db, at(0, 8)), 'new_day');
});

test('planDue: a failed replan is due', () => {
  const { db } = setup();
  db.prepare("INSERT INTO kv (key, value) VALUES ('plan_dirty', '1')").run();
  assert.equal(planDue(db, at(0, 8)), 'dirty');
});

test('planDue reads only', () => {
  const { db, deps, changes } = setup({ tasks: [{ id: 'a' }] });
  replan(db, 'startup', at(0, 8), deps);
  const n = changes();
  for (const t of [at(0, 8), at(0, 11), at(2, 8)]) planDue(db, t);
  assert.equal(changes(), n);
});

test('repeating events are topped up before planning', () => {
  const { db, deps, calls } = setup({ tasks: [{ id: 'a' }] });
  replan(db, 'task.changed', at(0, 8), deps);
  replan(db, 'tick', at(0, 8), deps);
  computePlan(db, at(0, 8), deps);
  assert.equal(calls.refresh, 2, 'once per replan; computing alone does not');
});

test('a fresh replan repacks', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', created_at: 1 }, { id: 'b', created_at: 2 }] });
  replan(db, 'task.changed', at(0, 8), deps);
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'a'").run();
  assert.equal(replan(db, 'task.changed', at(0, 8), deps).blocks[0].start_ts, at(0, 10), 'b keeps its place');
  assert.equal(replan(db, 'manual', at(0, 8), deps, { fresh: true }).blocks[0].start_ts, at(0, 9), 'until asked to repack');
});

test('an unchanged replan of 200 tasks writes nothing', () => {
  // Its time is measured in test/perf/plan-performance.test.js.
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30 });
  const { db, deps, changes } = setup({ tasks: input.tasks, events: input.events, settings: input.settings });
  replan(db, 'startup', input.now, deps);
  const n = changes();
  for (let i = 0; i < 3; i++) replan(db, 'tick', input.now, deps);
  assert.equal(changes(), n);
});

// Personal hours switched off: personal tasks get no block and an issue that only time changes.
const NO_PERSONAL = { ...SETTINGS, personalHours: Object.fromEntries(Object.keys(weekdays).map((d) => [d, { ...weekdays[d], enabled: false }])) };
const STUCK = [
  { id: 'must', category: 'personal', duration_minutes: 120, deadline_ts: at(1, 12) },
  { id: 'someday', category: 'personal', duration_minutes: 60 },
];

test('replanning every 30 seconds for six hours with issues writes one plan', () => {
  const { db, deps, calls, changes, count } = setup({ tasks: [...STUCK, { id: 'work', created_at: 2 }], settings: NO_PERSONAL });
  const first = replan(db, 'task.changed', at(0, 20), deps);
  assert.deepEqual(first.issues.map((i) => [i.kind, i.task_id]), [['no_room_in_horizon', 'must'], ['no_room_in_horizon', 'someday']]);
  const n = changes();
  // Across midnight: the horizon moves on and every reason shrinks, and still nothing changed.
  for (let t = at(0, 20, 0.5); t <= at(1, 2); t += 30 * 1000) replan(db, 'tick', t, deps);
  assert.equal(count('plans'), 1);
  assert.equal(calls.emitted.length, 1);
  assert.equal(changes(), n + 1, 'only the new local day was recorded');
  assert.equal(getKv(db, 'plan_day'), '2030-01-08');
  assert.deepEqual(readPlan(db), first);
});

test('replanIfDue plans only when something is due, and says why', () => {
  const { db, deps, calls } = setup({ tasks: [{ id: 'a' }] });
  assert.equal(replanIfDue(db, at(0, 8), deps), 'tick', 'never planned: a new day');
  assert.equal(replanIfDue(db, at(0, 8, 1), deps), null);
  assert.equal(calls.refresh, 1);
  assert.equal(replanIfDue(db, at(0, 10), deps), 'tick', 'its block ended');
  db.prepare("INSERT INTO kv (key, value) VALUES ('plan_dirty', '1')").run();
  assert.equal(replanIfDue(db, at(0, 10, 1), deps), 'retry');
  assert.equal(getKv(db, 'plan_dirty'), undefined);
  assert.deepEqual(db.prepare('SELECT reason FROM plans ORDER BY rowid').all().map((r) => r.reason), ['tick', 'tick']);
});

test('the tick over a simulated day writes a plan only when a block ends', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });
  const { db, deps, count } = setup({ tasks: [...STUCK, { id: 'work', created_at: 2 }], settings: NO_PERSONAL });
  let clock = at(0, 8);
  replan(db, 'startup', clock, deps);
  const ran = [];
  const tick = startTick([{ name: 'plan', run: (now) => { ran.push(replanIfDue(db, now, deps) && new Date(now).toISOString()); } }], { intervalMs: 30000, now: () => clock });
  await settle();
  for (; clock < at(1, 8);) {
    clock += 30000;
    t.mock.timers.tick(30000);
    await settle();
  }
  tick.stop();
  assert.equal(ran.length, 24 * 120 + 1, 'a pass every 30 seconds');
  // The unfinished work task is planned again each time its block ends (10:00 … 17:00); the new
  // day replans once and changes nothing; the two stuck tasks never cause a plan.
  const replans = ran.filter(Boolean);
  assert.equal(replans.length, 9, replans.join());
  assert.equal(count('plans'), 1 + 8);
  assert.deepEqual(readPlan(db).blocks.map((b) => [b.task_id, b.start_ts]), [['work', at(1, 9)]]);
});

// ---------- the planning fields, stored (migration 005) ----------

/** A corpus scenario with hard deadlines, earliest starts and work already done, stored in the database. */
const planningCorpus = (seed) => {
  const input = scenario(seed, { with: { hard: 0.5, earliest: 0.15, done: 0.15 } });
  const ctx = setup({ events: input.events, settings: input.settings });
  const insert = ctx.db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts,
    created_at, deadline_kind, earliest_start_ts, done_minutes)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @created_at,
    @deadline_kind, @earliest_start_ts, @done_minutes)`);
  for (const t of input.tasks) insert.run({ deadline_kind: 'soft', earliest_start_ts: null, done_minutes: 0, ...t });
  return { input, ...ctx };
};

test('stored planning fields reach the planner', () => {
  for (const seed of range(1, 60)) {
    const { input, db, deps } = planningCorpus(seed);
    const stored = computePlan(db, input.now, deps);
    const direct = computePlan(setup().db, input.now, deps); // an empty database: no tasks
    assert.equal(direct.blocks.length, 0);
    // The same as planning the scenario's own objects.
    const { blocks, health, issues } = planSchedule({ ...input, makeId: ids('id') });
    assert.deepEqual({ health: stored.health, issues: stored.issues.map((i) => i.kind) }, { health, issues: issues.map((i) => i.kind) }, `seed ${seed}`);
    assert.deepEqual(stored.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]), blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]), `seed ${seed}`);
  }
});

test('replanning unchanged data writes nothing, with hard deadlines, earliest starts and work done', () => {
  for (const seed of range(1, 100)) {
    const { input, db, deps, calls, changes, count } = planningCorpus(seed);
    replan(db, 'task.changed', input.now, deps);
    const n = changes();
    const before = readPlan(db);
    replan(db, 'tick', input.now, deps);
    assert.equal(changes(), n, `seed ${seed}: rows written`);
    assert.equal(calls.emitted.length, 1, `seed ${seed}`);
    assert.equal(count('plans'), 1, `seed ${seed}`);
    // Twenty minutes later (before any block starts or ends) a new plan is stored only when blocks or
    // health changed (the horizon gained twenty minutes), never for what only the clock changed in
    // issues. (A block that begins is work under way, which is never deferred: the options may change.)
    const firstEnd = Math.min(...before.blocks.flatMap((b) => (b.start_ts > input.now ? [b.start_ts, b.end_ts] : [b.end_ts])));
    const later = Math.min(input.now + 20 * MIN, firstEnd - 1);
    const after = replan(db, 'tick', later, deps);
    const same = JSON.stringify([after.blocks, after.health]) === JSON.stringify([before.blocks, before.health]);
    assert.equal(count('plans'), same ? 1 : 2, `seed ${seed}: a plan row ${same ? 'for nothing' : 'missing'}`);
  }
});

test('block ids survive a replan caused by an unrelated task, with hard deadlines, earliest starts and work done', () => {
  for (const seed of range(1, 100)) {
    const { input, db, deps } = planningCorpus(seed);
    const before = replan(db, 'task.changed', input.now, deps).blocks;
    db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, created_at)
      VALUES ('new', 'New', 'asap', 'todo', 'work', 90, 30, ?, 'hard', 0)`).run(input.now + 3 * H);
    const after = new Set(replan(db, 'task.changed', input.now, deps).blocks.map((b) => `${b.id} ${b.start_ts} ${b.end_ts}`));
    for (const b of before.filter((x) => x.start_ts < input.now + 2 * H)) {
      assert.ok(after.has(`${b.id} ${b.start_ts} ${b.end_ts}`), `seed ${seed}: ${b.id} moved`);
    }
  }
});

test('a hard deadline that cannot be met is reported once, not again as the clock moves', () => {
  const { db, deps, calls, count } = setup({ tasks: [...STUCK, { id: 'work', created_at: 2 }], settings: NO_PERSONAL });
  db.prepare("UPDATE tasks SET deadline_kind = 'hard' WHERE id = 'must'").run();
  const first = replan(db, 'task.changed', at(0, 20), deps);
  assert.deepEqual(first.issues.map((i) => [i.kind, i.task_id]), [['hard_deadline_miss', 'must'], ['no_room_in_horizon', 'someday']]);
  for (let t = at(0, 20, 0.5); t <= at(1, 2); t += 30 * 1000) replan(db, 'tick', t, deps);
  assert.equal(count('plans'), 1);
  assert.equal(calls.emitted.length, 1);
  assert.deepEqual(readPlan(db).issues, first.issues);
});

test('an option taken after the clock has moved is checked again, and the reply is the plan as it is then', () => {
  const { db, deps } = setup({
    tasks: [{ id: 'h', duration_minutes: 180, min_chunk_minutes: 60, deadline_ts: at(0, 12) }],
    events: [{ id: 'm', title: 'Meeting', start_ts: at(0, 9), end_ts: at(0, 11) }],
  });
  db.prepare("UPDATE tasks SET deadline_kind = 'hard' WHERE id = 'h'").run();
  const offered = replan(db, 'task.changed', at(0, 8), deps).issues[0];
  assert.equal(offered.kind, 'hard_deadline_miss');
  assert.deepEqual(offered.options.map((o) => o.action), ['extend_deadline', 'reduce_estimate']);
  // The clock moves on; the tick replans and stores nothing, so the issue shown is as of 08:00.
  replan(db, 'tick', at(0, 10, 30), deps);
  assert.deepEqual(readPlan(db).issues[0], offered);

  // A value that no longer (or never) fixes it: the issue stays, measured from now.
  db.prepare("UPDATE tasks SET duration_minutes = 90 WHERE id = 'h'").run();
  const partly = replan(db, 'task.changed', at(0, 10, 30), deps);
  assert.deepEqual(partly.issues, computePlan(db, at(0, 10, 30), deps).issues, 'what is answered is planned now');
  assert.equal(partly.issues[0].shortfall_minutes, 30);
  assert.equal(partly.issues[0].window.from, at(0, 10, 30));
  assert.equal(partly.issues[0].because[0].minutes, 30, 'the meeting is in the way for its last half hour only');

  // The option as offered: the issue goes.
  const option = offered.options.find((o) => o.action === 'reduce_estimate');
  db.prepare('UPDATE tasks SET duration_minutes = ? WHERE id = ?').run(option.minutes, 'h');
  assert.deepEqual(replan(db, 'task.changed', at(0, 10, 30), deps).issues, []);
});

test('a calendar sync, the tick and start-up compare issues apart from the clock; a change through the API exactly', () => {
  const { db, deps, count } = setup({ tasks: STUCK, settings: NO_PERSONAL });
  replan(db, 'task.changed', at(0, 20), deps);
  for (const reason of ['tick', 'retry', 'startup', 'calendar.synced']) replan(db, reason, at(0, 21), deps);
  assert.equal(count('plans'), 1);
  replan(db, 'task.changed', at(0, 21), deps);
  assert.equal(count('plans'), 2, 'a write shows every reason as it is now');
});

// ---------- what clients are told ----------

test('a replan that only tops up or slides repeat occurrences still tells clients the events changed', () => {
  const { db, deps, calls } = setup({ tasks: [{ id: 'a' }] });
  replan(db, 'task.changed', at(0, 8), deps);
  calls.emitted.length = 0;
  replan(db, 'tick', at(0, 8), { ...deps, refreshSeries: () => 3 });
  assert.deepEqual(calls.emitted, [['events.changed', { reason: 'tick', occurrences: 3 }]]);
  replan(db, 'tick', at(0, 8), { ...deps, refreshSeries: () => 0 });
  assert.equal(calls.emitted.length, 1, 'nothing moved, nothing said');
});

test('a calendar sync that changed events compares the issues exactly', () => {
  const t = { id: 'due', duration_minutes: 240, min_chunk_minutes: 240, deadline_ts: at(0, 13), deadline_kind: 'hard' };
  const { db, deps } = setup({ tasks: [t], events: [{ id: 'ev', title: 'Standup', start_ts: at(0, 10), end_ts: at(0, 11) }] });
  db.prepare("UPDATE tasks SET deadline_kind = 'hard'").run();
  const title = () => readPlan(db).issues[0].because.find((b) => b.type === 'event').title;
  replan(db, 'task.changed', at(0, 8), deps);
  assert.equal(title(), 'Standup');
  db.prepare("UPDATE events SET title = 'Standup with the client'").run();
  replan(db, 'calendar.synced', at(0, 8), deps);
  assert.equal(title(), 'Standup', 'not told that events changed: compared apart from the clock');
  replan(db, 'calendar.synced', at(0, 8), deps, { inputsChanged: true });
  assert.equal(title(), 'Standup with the client');
});

// ---------- availability from the day profiles (P4) ----------

const spans = (plan) => plan.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]);

test('the planner is given the windows of the tables, not the settings blob', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a' }] });
  assert.deepEqual(spans(computePlan(db, at(0, 8), deps)), [['a', at(0, 9), at(0, 10)]]);
  // Monday's work window now starts at 10:00; the settings the service reads still say 09:00.
  db.prepare("UPDATE availability_windows SET start_minute = 600 WHERE day_profile_id = 'usual' AND area = 'work' AND weekday = 1").run();
  assert.deepEqual(spans(computePlan(db, at(0, 8), deps)), [['a', at(0, 10), at(0, 11)]]);
  assert.equal(deps.getSettings().workHours.mon.start, '09:00');
  const input = planInput(db, at(0, 8), deps);
  assert.deepEqual(input.settings, { horizonDays: 7 });
  assert.ok(input.windows.some((w) => w.area === 'work' && w.start_ts === at(0, 10) && w.end_ts === at(0, 17) && !w.discretionary));
  assert.deepEqual(input.busy, []);
});

test("an override for tomorrow changes tomorrow's blocks only", () => {
  // Three days of work: Monday, Tuesday and Wednesday are full.
  const tasks = [{ id: 'long', duration_minutes: 3 * 480, min_chunk_minutes: 60 }];
  const { db, deps } = setup({ tasks });
  const before = computePlan(db, at(0, 8), deps);
  assert.ok(setOverride(db, '2030-01-08', 'day_off', { now: 1 }));
  const after = computePlan(db, at(0, 8), deps);
  const on = (plan, day) => spans(plan).filter(([, s]) => s >= at(day, 0) && s < at(day + 1, 0));
  assert.deepEqual(on(after, 0), on(before, 0), 'today is as it was');
  assert.deepEqual(on(after, 1), [], 'no work on the day off');
  assert.deepEqual(on(after, 2), on(before, 2));
  assert.deepEqual(on(after, 3), [['long', at(3, 9), at(3, 17)]], 'the work moves on to Thursday');
});

test('a profile with commute keeps the time around work free', () => {
  // Personal hours 07:00–20:00 every day; a two-hour personal task in one piece.
  const open = Object.fromEntries(Object.keys(weekdays).map((d) => [d, { enabled: true, start: '07:00', end: '20:00' }]));
  const { db, deps } = setup({ tasks: [{ id: 'p', category: 'personal', duration_minutes: 120, min_chunk_minutes: 120 }], settings: { ...SETTINGS, personalHours: open } });
  assert.deepEqual(spans(computePlan(db, at(0, 6, 30), deps)), [['p', at(0, 7), at(0, 9)]]);
  // Monday becomes an office day with an hour each way: 08:00–09:00 and 17:00–18:00 are not free.
  db.prepare("UPDATE day_profiles SET commute_before_minutes = 60, commute_after_minutes = 60 WHERE id = 'office'").run();
  db.prepare("UPDATE weekday_profiles SET day_profile_id = 'office' WHERE weekday = 1").run();
  assert.deepEqual(planInput(db, at(0, 6, 30), deps).busy.filter((b) => b.start_ts < at(1, 0) && b.end_ts > at(0, 0)), [
    { start_ts: at(0, 8), end_ts: at(0, 9), type: 'commute' },
    { start_ts: at(0, 17), end_ts: at(0, 18), type: 'commute' },
  ]);
  assert.deepEqual(spans(computePlan(db, at(0, 6, 30), deps)), [['p', at(0, 9), at(0, 11)]]);
});

test('a day taken off and given back gets its work back, at any hour of that day', () => {
  // Monday, work 09:00–17:00: before work starts, at its start, in the middle, near its end, after it.
  for (const now of [at(0, 6), at(0, 9), at(0, 12, 10), at(0, 15, 50), at(0, 19)]) {
    const { db, deps } = setup({ tasks: [{ id: 'report', duration_minutes: 60 }] });
    const before = spans(replan(db, 'task.changed', now, deps));
    setOverride(db, '2030-01-07', 'day_off', { now });
    const off = spans(replan(db, 'day.profile', now, deps, { releaseDay: '2030-01-07' }));
    assert.ok(off.every(([, s]) => s >= at(1, 4)), `no work on the day off (${new Date(now).toISOString()})`);
    setOverride(db, '2030-01-07', null, { now });
    assert.deepEqual(spans(replan(db, 'day.profile', now, deps, { releaseDay: '2030-01-07' })), before, `given back at ${new Date(now).toISOString()}`);
  }
});

test('a change to one date leaves the blocks before it where they were', () => {
  // Kept positions before the date stay; from the date on, the plan is made again.
  const { db, deps } = setup({ tasks: [{ id: 'a', created_at: 1 }, { id: 'b', created_at: 2 }, { id: 'long', duration_minutes: 600, min_chunk_minutes: 60, created_at: 3 }] });
  replan(db, 'task.changed', at(0, 8), deps);
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'a'").run();
  const kept = spans(replan(db, 'task.changed', at(0, 8), deps));
  assert.deepEqual(kept.find(([id]) => id === 'b'), ['b', at(0, 10), at(0, 11)], 'b keeps its place');
  const tuesday = spans(replan(db, 'day.profile', at(0, 8), deps, { releaseDay: '2030-01-08' }));
  for (const block of kept.filter(([, s]) => s < at(1, 4))) assert.ok(tuesday.some((b) => b.join() === block.join()), `${block} stays`);
  // What was kept on Tuesday was planned again: the hour Monday has free since "a" was done is used.
  assert.ok(tuesday.some(([id, s]) => id === 'long' && s === at(0, 9)), 'the free hour on Monday is used');
});

/** The four ways to change the hours of Wednesday 9 January 2030 (work 09:00–17:00): off, then back. */
const WEDNESDAY = '2030-01-09';
const ROUTES = {
  'a date': [(db) => setOverride(db, WEDNESDAY, 'day_off'), (db) => setOverride(db, WEDNESDAY, null)],
  'the weekday map': [(db) => setWeekdays(db, { 3: 'day_off' }), (db) => setWeekdays(db, { 3: 'usual' })],
  "a day type's windows": [
    (db) => {
      const windows = readDayModel(db).profiles.find((p) => p.id === 'usual').windows.map(({ id: _id, ...w }) => w);
      updateDayProfile(db, 'usual', { windows: windows.filter((w) => !(w.weekday === 3 && w.area === 'work')) }, { now: 0, makeId: ids('x') });
    },
    (db) => {
      const windows = readDayModel(db).profiles.find((p) => p.id === 'usual').windows.map(({ id: _id, ...w }) => w);
      updateDayProfile(db, 'usual', { windows: [...windows, { weekday: 3, start_minute: 540, end_minute: 1020, area: 'work', discretionary: false }] }, { now: 0, makeId: ids('y') });
    },
  ],
  'the hours of the settings': [
    (db) => applyHours(db, 'work', { wed: { enabled: false, start: '09:00', end: '17:00' } }, { now: 0, makeId: ids('s') }),
    (db) => applyHours(db, 'work', { wed: { enabled: true, start: '09:00', end: '17:00' } }, { now: 0, makeId: ids('t') }),
  ],
};

for (const on of [false, true]) {
  test(`every way of taking a day off and giving it back gives its work back; a pin and the block in progress stay (day shape ${on ? 'on' : 'off'})`, () => {
    for (const [route, [off, back]] of Object.entries(ROUTES)) {
      const { db, deps } = setup({ tasks: [{ id: 'long', duration_minutes: 1500, min_chunk_minutes: 30 }] });
      dayShape(db, on);
      const now = at(0, 10, 20);
      replan(db, 'task.changed', at(0, 8), deps);
      db.prepare('UPDATE schedule_blocks SET locked = 1 WHERE id = ?').run(workOf(db).find((b) => b.start_ts >= at(3, 4)).id);
      replan(db, 'block.locked', now, deps);
      const pin = workOf(db).find((b) => b.locked);
      const inProgress = workOf(db).find((b) => b.start_ts <= now && b.end_ts > now);
      assert.ok(inProgress, 'a block in progress');
      const before = spans(readPlan(db));
      const taken = changeDays(db, now, deps, () => off(db)).schedule;
      assert.equal(taken.blocks.some((b) => b.start_ts >= at(2, 4) && b.start_ts < at(3, 4)), false, `${route}: no work on the day off`);
      assert.deepEqual(changeDays(db, now, deps, () => back(db)).schedule.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]), before, `${route}: given back`);
      assert.deepEqual(workOf(db).find((b) => b.id === pin.id), pin, `${route}: the pin`);
      assert.deepEqual(workOf(db).find((b) => b.id === inProgress.id), inProgress, `${route}: the block in progress`);
    }
  });
}

test('a change that leaves every day as it was releases nothing: the plan stays as it is', () => {
  // A plan with history (a task done since, so a fresh plan would differ), then each route sets what
  // is already there: nothing moves.
  const { db, deps } = setup({ tasks: [{ id: 'a', created_at: 1 }, { id: 'b', created_at: 2 }, { id: 'long', duration_minutes: 900, min_chunk_minutes: 60, created_at: 3 }] });
  replan(db, 'task.changed', at(0, 8), deps);
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'a'").run();
  const kept = spans(replan(db, 'task.changed', at(0, 8), deps));
  assert.notDeepEqual(spans(computePlan(db, at(0, 8), deps, { fresh: true })), kept, 'a fresh plan differs');
  const same = [
    () => setOverride(db, WEDNESDAY, 'usual'),
    () => setOverride(db, '2030-01-10', null),
    () => setWeekdays(db, { 3: 'usual' }),
    () => applyHours(db, 'work', { wed: { enabled: true, start: '09:00', end: '17:00' } }, { now: 0, makeId: ids('u') }),
    () => updateDayProfile(db, 'day_off', { name: 'Day off' }, { now: 0, makeId: ids('v') }),
  ];
  for (const change of same) assert.deepEqual(spans(changeDays(db, at(0, 8), deps, change).schedule), kept);
  // Yesterday's day type is history: changing it changes no day from today on, and releases nothing.
  assert.deepEqual(spans(changeDays(db, at(0, 8), deps, () => setOverride(db, '2030-01-06', 'day_off')).schedule), kept);
});

test('a change releases from the first day whose hours it changed: the days before keep their blocks', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', created_at: 1 }, { id: 'b', created_at: 2 }, { id: 'long', duration_minutes: 900, min_chunk_minutes: 60, created_at: 3 }] });
  replan(db, 'task.changed', at(0, 8), deps);
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'a'").run();
  const kept = spans(replan(db, 'task.changed', at(0, 8), deps));
  const r = changeDays(db, at(0, 8), deps, () => setWeekdays(db, { 3: 'day_off' }));
  for (const block of kept.filter(([, s]) => s < at(2, 4))) assert.ok(spans(r.schedule).some((b) => b.join() === block.join()), `${block} stays`);
  assert.deepEqual([r.releasedFrom, r.value], [WEDNESDAY, readDayModel(db).weekdays]);
});

// ---------- day shape (P4 Task 12) ----------

/** Turn day shape on or off, as PUT /api/profile does. */
const dayShape = (db, on) => writeProfile(db, { values: { day_shape: on } }, { now: 0 });

test('the planner is given neither column (D20): an event\'s keys are the ones it had', () => {
  const { db, deps } = setup({ events: [{ id: 'e', title: 'Review', start_ts: at(0, 10), end_ts: at(0, 11) }] });
  db.prepare("UPDATE events SET own_partstat = 'TENTATIVE' WHERE id = 'e'").run();
  const [event] = planInput(db, at(0, 8), deps).events;
  assert.deepEqual(Object.keys(event).sort(), ['end_ts', 'id', 'start_ts', 'title']);
});

test('a declined meeting and one marked free are not in the planner\'s input; a tentative one, one not answered and one from a calendar with no address are (E2)', () => {
  const ev = (id, h) => ({ id, title: id, start_ts: at(0, h), end_ts: at(0, h + 1) });
  const { db, deps } = setup({ events: [ev('declined', 9), ev('free', 10), ev('both', 11), ev('tentative', 12), ev('unanswered', 13), ev('nobody', 14), ev('accepted', 15)] });
  const set = db.prepare('UPDATE events SET transparent = ?, own_partstat = ? WHERE id = ?');
  for (const [id, transparent, partstat] of [['declined', 0, 'DECLINED'], ['free', 1, null], ['both', 1, 'DECLINED'], ['tentative', 0, 'TENTATIVE'], ['unanswered', 0, 'NEEDS-ACTION'], ['nobody', 0, null], ['accepted', 0, 'ACCEPTED']]) set.run(transparent, partstat, id);
  const input = planInput(db, at(0, 8), deps);
  assert.deepEqual(input.events.map((e) => e.id).sort(), ['accepted', 'nobody', 'tentative', 'unanswered']);
  assert.ok(input.events.every((e) => Object.keys(e).sort().join() === 'end_ts,id,start_ts,title'), 'the event rows still hold exactly id, title, start_ts, end_ts');
});

test('a task that did not fit beside a declined meeting fits after it (E2)', () => {
  // Monday is one meeting from 9 AM to 5 PM; three hours due at 5 PM. Accepted, the date does not fit;
  // declined, it holds no time and the task is planned inside it.
  const { db, deps } = setup({ events: [{ id: 'e', title: 'Offsite', start_ts: at(0, 9), end_ts: at(0, 17) }] });
  db.prepare("INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, created_at) VALUES ('t', 'Report', 'medium', 'todo', 'work', 180, 30, ?, 'hard', 1)").run(at(0, 17));
  const before = replan(db, 'task.changed', at(0, 8), deps);
  assert.ok(before.issues.some((i) => i.task_id === 't' && i.kind === 'hard_deadline_miss'), 'it did not fit');
  db.prepare("UPDATE events SET own_partstat = 'DECLINED' WHERE id = 'e'").run();
  const after = replan(db, 'calendar.synced', at(0, 8), deps, { inputsChanged: true });
  assert.deepEqual(after.issues.filter((i) => i.task_id === 't'), []);
  assert.ok(after.blocks.some((b) => b.task_id === 't' && b.start_ts >= at(0, 9) && b.end_ts <= at(0, 17)), 'planned where the meeting was');
});

test('with day shape off the planner is given no rules', () => {
  // Fifty databases with day shape off and every other number of the profile changed: the input is
  // the one Task 5 built, key for key; no rules, no days, no sleep, nothing from the stored plan.
  const KEYS = ['tasks', 'events', 'settings', 'now', 'previous', 'fresh', 'windows', 'busy', 'makeId'];
  for (const seed of range(1, 50)) {
    const { input, db, deps } = corpus(seed);
    dayShape(db, false);
    writeProfile(db, { values: { 'focus.preferred_minutes': 90, 'recovery.minutes': 30, 'utilisation.percent': 40, 'sleep.bedtime_minute': 1320 }, transitions: [{ from: 'admin', to: 'rest', minutes: 50 }] }, { now: 0 });
    replan(db, 'task.changed', input.now, deps);
    const given = planInput(db, input.now, deps);
    assert.deepEqual(Object.keys(given).sort(), [...KEYS].sort(), `seed ${seed}`);
    assert.ok(given.busy.every((b) => b.type !== 'sleep'), `seed ${seed}: sleep`);
  }
});

test('with it on the planner is given the profile\'s numbers, the days and the night', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a' }] });
  dayShape(db, true);
  writeProfile(db, { values: { 'focus.preferred_minutes': 90, 'recovery.minutes': 30, 'small_task.minutes': 45 }, transitions: [{ from: 'admin', to: 'rest', minutes: 50 }] }, { now: 0 });
  const given = planInput(db, at(0, 8), deps);
  assert.deepEqual(given.shape.focus, { preferred: 90, min: 60, max: 180 });
  assert.deepEqual(given.shape.recovery, { minutes: 30, min: 15 });
  assert.equal(given.shape.smallTask, 45);
  assert.equal(given.shape.transition.pairs['admin>rest'], 50);
  assert.deepEqual([given.shape.transition.sameContext, given.shape.transition.fallback], [10, 15]);
  // Days by the 04:00 rollover, at the profile's 65%; the night from 23:30 for eight hours.
  const monday = given.days.find((d) => d.day === '2030-01-07');
  assert.deepEqual([monday.from, monday.to, monday.percent], [at(0, 4), at(1, 4), 65]);
  assert.ok(given.busy.some((b) => b.type === 'sleep' && b.start_ts === at(0, 23, 30) && b.end_ts === at(1, 7, 30)));
  assert.deepEqual([given.previousShape, given.past, given.previousRelaxed], [[], [], []]);
});

test('a day profile\'s own target reaches the planner', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a' }] });
  dayShape(db, true);
  setOverride(db, '2030-01-08', 'recovery', { now: 0 });
  const { days } = planInput(db, at(0, 8), deps);
  assert.deepEqual(days.filter((d) => ['2030-01-07', '2030-01-08'].includes(d.day)).map((d) => d.percent), [65, 30]);
});

test('replanning unchanged data writes nothing, with day shape on', () => {
  for (const seed of range(1, 60)) {
    const { input, db, deps, changes, count } = corpus(seed);
    dayShape(db, true);
    replan(db, 'task.changed', input.now, deps);
    const n = changes();
    const before = readPlan(db);
    replan(db, 'tick', input.now, deps);
    assert.equal(changes(), n, `seed ${seed}: rows written`);
    assert.deepEqual(readPlan(db), before, `seed ${seed}`);
    assert.equal(count('plans'), 1, `seed ${seed}`);
  }
});

test('replanning every 30 seconds for six hours with day shape on writes a plan only when a block or a break ends', () => {
  const { db, deps, count } = setup({ tasks: [{ id: 'long', duration_minutes: 600, min_chunk_minutes: 30 }] });
  dayShape(db, true);
  replan(db, 'task.changed', at(0, 8), deps);
  const ends = new Set();
  const stored = () => readPlan(db);
  for (let t = at(0, 8, 0.5); t <= at(0, 14); t += 30 * 1000) {
    const before = stored();
    const boundaries = [...before.blocks.map((b) => b.end_ts), ...before.shape.map((r) => r.end_ts)];
    const why = replanIfDue(db, t, deps);
    if (why) ends.add(t);
    // A plan is written only when a block's end has passed (the tick's reason) or a row ended.
    if (count('plans') > 0 && why) assert.ok(boundaries.some((e) => e <= t), `a plan at ${new Date(t).toISOString()} with nothing ended`);
  }
  assert.ok(ends.size >= 1 && ends.size <= 6, `${ends.size} replans`);
});

test('the rollover is a reason to plan; midnight alone is not a second one', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 30 }] });
  dayShape(db, true);
  // Planned at 22:00 on Monday: its block is tomorrow, nothing ends tonight.
  replan(db, 'task.changed', at(0, 22), deps);
  assert.equal(planDue(db, at(0, 23)), null);
  // Midnight: a new calendar date (P3's reason), planned once.
  assert.equal(planDue(db, at(1, 0, 1)), 'new_day');
  replanIfDue(db, at(1, 0, 1), deps);
  assert.equal(planDue(db, at(1, 3, 59)), null);
  // 04:00: the owner's new day.
  assert.equal(planDue(db, at(1, 4, 1)), 'new_day');
  replanIfDue(db, at(1, 4, 1), deps);
  assert.equal(planDue(db, at(1, 4, 2)), null);
  assert.equal(getKv(db, 'plan_shape_day'), '2030-01-08');
  // Off, the rollover is not read.
  dayShape(db, false);
  db.prepare("UPDATE kv SET value = 'old' WHERE key = 'plan_shape_day'").run();
  assert.equal(planDue(db, at(1, 4, 3)), null);
});

test('a break in progress is read from the last plan and kept', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 300, min_chunk_minutes: 30 }] });
  dayShape(db, true);
  const first = replan(db, 'task.changed', at(0, 9), deps);
  const row = first.shape.find((r) => r.kind === 'recovery');
  assert.ok(row, 'a break after the first session');
  // In the middle of that break the plan still holds it, and the next block starts after it.
  const mid = row.start_ts + 5 * MIN;
  const given = planInput(db, mid, deps);
  assert.ok(given.previousShape.some((r) => r.kind === 'recovery' && r.start_ts === row.start_ts));
  const next = replan(db, 'tick', mid, deps);
  assert.ok(next.blocks.every((b) => b.start_ts <= row.start_ts || b.start_ts >= row.end_ts));
});

// ---------- Start my day (Task 13) ----------

const workOf = (db) => readPlan(db).blocks.filter((b) => b.task_id === 'long');

test('starting the day plans today again from now; later days keep their blocks', () => {
  const { db, deps, calls, count } = setup({ tasks: [{ id: 'long', duration_minutes: 900, min_chunk_minutes: 30 }] });
  dayShape(db, true);
  replan(db, 'task.changed', at(0, 7), deps);
  const later = workOf(db).filter((b) => b.start_ts >= at(1, 4));
  assert.equal(workOf(db)[0].start_ts, at(0, 9));
  const r = startMyDay(db, at(0, 11, 40), deps, { source: 'button' });
  assert.deepEqual([r.day, r.started_at, r.start_source, r.already_started], ['2030-01-07', at(0, 11, 40), 'button', false]);
  // The block of 09:00–11:30 did not happen and is planned again; the blocks still ahead today
  // keep their places (the half hour before 12:15 would make one session too long).
  assert.equal(Math.min(...workOf(db).map((b) => b.start_ts)), at(0, 12, 15), 'nothing before the start');
  assert.deepEqual(r.schedule, readPlan(db));
  assert.equal(calls.emitted.at(-1)[1].reason, 'day.started');
  for (const b of later) assert.ok(workOf(db).some((x) => x.start_ts === b.start_ts && x.end_ts === b.end_ts), 'a later day moved');
  // Starting again the same day writes nothing and plans nothing.
  const plans = count('plans');
  const again = startMyDay(db, at(0, 12), deps, { source: 'widget' });
  assert.deepEqual([again.already_started, again.started_at, again.start_source, count('plans')], [true, at(0, 11, 40), 'button', plans]);
});

test('"awake" at 00:20 after a started day is still that day: nothing is rebuilt', () => {
  // Before the 04:00 rollover the night still belongs to Monday, which has started.
  const { db, deps, count } = setup({ tasks: [{ id: 'long', duration_minutes: 900, min_chunk_minutes: 30 }] });
  dayShape(db, true);
  replan(db, 'task.changed', at(0, 7), deps);
  startMyDay(db, at(0, 9), deps);
  const before = readPlan(db);
  const plans = count('plans');
  const r = startMyDay(db, at(1, 0, 20), deps, { source: 'voice' });
  assert.deepEqual([r.day, r.already_started, r.started_at], ['2030-01-07', true, at(0, 9)]);
  assert.deepEqual([readPlan(db), count('plans')], [before, plans]);
});

test('with day shape off the start is recorded and nothing is planned', () => {
  const { db, deps, count, calls } = setup({ tasks: [{ id: 'long', duration_minutes: 900, min_chunk_minutes: 30 }] });
  replan(db, 'task.changed', at(0, 7), deps);
  const before = readPlan(db);
  const emitted = calls.emitted.length;
  const r = startMyDay(db, at(0, 11, 40), deps);
  assert.deepEqual([r.already_started, count('day_state'), count('plans'), calls.emitted.length], [false, 1, 1, emitted]);
  assert.deepEqual([r.schedule, readPlan(db)], [before, before]);
});

// ---------- lines owed a plan (Phase 7, Task 3) ----------

/** One act whose replan failed: its line is owed the next plan (as focus-sessions.js planAfter does). */
function failedAct(db, deps, at, id) {
  const acted = actOn(db, { actor: 'user', verb: 'task.update', summary: `changed ${id}`, entity: { type: 'task', id } },
    () => db.prepare('UPDATE tasks SET duration_minutes = duration_minutes + 30 WHERE id = ?').run(id), { makeId: deps.makeId, now: () => at });
  acted.owe();
  return acted.journal;
}

test('a replan with nothing owed touches no journal row', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a' }] });
  replan(db, 'test', at(0, 8), deps);
  db.prepare("INSERT INTO journal (id, ts, actor, kind, verb, summary) VALUES ('j', 1, 'user', 'action', 'task.update', 'x')").run();
  const lines = () => db.prepare('SELECT * FROM journal').all();
  const before = lines();
  db.prepare("UPDATE tasks SET duration_minutes = 90 WHERE id = 'a'").run();
  replan(db, 'task.changed', at(0, 8), deps);
  assert.deepEqual(lines(), before);
  assert.equal(getKv(db, 'plan_owed'), undefined);
});

test('lines owed a plan are linked to the next plan stored, once; a replan that stores none forgets them', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a' }, { id: 'b' }] });
  replan(db, 'test', at(0, 8), deps);
  const one = failedAct(db, deps, at(0, 8), 'a');
  const two = failedAct(db, deps, at(0, 8, 5), 'b');
  assert.deepEqual(JSON.parse(getKv(db, 'plan_owed')), [one.id, two.id]);
  const plan = replan(db, 'retry', at(0, 8, 10), deps);
  const planOf = (id) => db.prepare('SELECT plan_id FROM journal WHERE id = ?').get(id).plan_id;
  assert.deepEqual([planOf(one.id), planOf(two.id)], [plan.planId, plan.planId]);
  assert.equal(getKv(db, 'plan_owed'), undefined);
  // Owed again, and the replan changes nothing: forgotten, unlinked.
  const three = actOn(db, { actor: 'user', verb: 'task.update', summary: 'nothing', entity: { type: 'task', id: 'a' } },
    () => db.prepare("UPDATE tasks SET title = 'Task a' WHERE id = 'a'").run(), { makeId: deps.makeId, now: () => at(0, 9) });
  three.owe();
  replan(db, 'retry', at(0, 8, 10), deps);
  assert.equal(planOf(three.journal.id), null);
  assert.equal(getKv(db, 'plan_owed'), undefined);
});

test('a line pruned since is skipped; at most twenty lines are owed', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a' }] });
  replan(db, 'test', at(0, 8), deps);
  const old = failedAct(db, deps, at(0, 8) - ENTRIES_KEPT_MS - 1, 'a');
  prune(db, at(0, 8));
  assert.equal(db.prepare('SELECT 1 FROM journal WHERE id = ?').get(old.id), undefined);
  const kept = failedAct(db, deps, at(0, 8), 'a');
  replan(db, 'retry', at(0, 8), deps);
  assert.ok(db.prepare('SELECT plan_id FROM journal WHERE id = ?').get(kept.id).plan_id);
  for (let i = 0; i < 25; i++) failedAct(db, deps, at(0, 9, i), 'a');
  assert.equal(JSON.parse(getKv(db, 'plan_owed')).length, 20);
  // An act that left no line owes nothing.
  const none = actOn(db, { actor: 'user', verb: 'task.update', summary: 'nothing', entity: { type: 'task', id: 'a' } }, () => {}, { makeId: deps.makeId, now: () => at(0, 9) });
  none.owe();
  assert.equal(JSON.parse(getKv(db, 'plan_owed')).length, 20);
});

// ---------- projects as a portfolio (8a Task 3): only an active project's undated work is planned ----------

/** Monday: a project with two undated tasks and one due Wednesday, and a task of no project. */
function portfolio() {
  const env = setup({ tasks: [{ id: 'u1', duration_minutes: 120 }, { id: 'u2', duration_minutes: 60 }, { id: 'dated', duration_minutes: 90, deadline_ts: at(2, 17) }, { id: 'free', duration_minutes: 60 }] });
  env.db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('p', 'Flow', '#123456', 1)").run();
  env.db.prepare("UPDATE tasks SET project_id = 'p', deadline_kind = CASE WHEN deadline_ts IS NULL THEN deadline_kind ELSE 'hard' END WHERE id IN ('u1', 'u2', 'dated')").run();
  const state = (status) => env.db.prepare('UPDATE projects SET status = ? WHERE id = ?').run(status, 'p');
  const inputIds = (now = at(0, 8)) => planInput(env.db, now, env.deps).tasks.map((t) => t.id).sort();
  return { ...env, state, inputIds };
}

test('with every project active the input is what it was', () => {
  const { inputIds } = portfolio();
  assert.deepEqual(inputIds(), ['dated', 'free', 'u1', 'u2']);
});

test('a paused project\'s undated tasks are not in the input and have no block after the replan', () => {
  const { db, deps, state, inputIds } = portfolio();
  const first = replan(db, 'task.changed', at(0, 8), deps);
  assert.ok(['u1', 'u2'].every((id) => first.blocks.some((b) => b.task_id === id)));
  state('paused');
  assert.deepEqual(inputIds(), ['dated', 'free']);
  const after = replan(db, 'project.state', at(0, 8), deps, { inputsChanged: true });
  assert.deepEqual(after.blocks.filter((b) => ['u1', 'u2'].includes(b.task_id)), []);
  assert.ok(after.blocks.some((b) => b.task_id === 'dated'), 'the dated task keeps its time');
  assert.deepEqual(after.issues.filter((i) => ['u1', 'u2'].includes(i.task_id)), [], 'not reported as without room: it is not asked for');
});

test('a pinned block of a task that leaves the plan is dropped by the replan, as for a task marked done (read first, 8a Task 3)', () => {
  const { db, deps, state } = portfolio();
  const first = replan(db, 'task.changed', at(0, 8), deps);
  const pin = first.blocks.find((b) => b.task_id === 'u1');
  db.prepare('UPDATE schedule_blocks SET locked = 1 WHERE id = ?').run(pin.id);
  state('paused');
  const after = replan(db, 'project.state', at(0, 8), deps, { inputsChanged: true });
  assert.equal(after.blocks.some((b) => b.id === pin.id), false, 'the pin is gone with the task');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM schedule_blocks WHERE id = ?').get(pin.id).n, 0);
});

test('a paused project\'s task with a fixed date is planned, owed and announced as before', () => {
  // Wednesday 2 PM: the date is at 5 PM, the last call near. Its obligation row and its last call are
  // those it has with the project active.
  const seen = {};
  for (const status of ['active', 'paused', 'idea', 'done', 'dropped']) {
    const { db, deps, state } = portfolio();
    state(status);
    replan(db, 'project.state', at(2, 14), deps, { inputsChanged: true });
    const { input, obligations, wanted } = wantedAt(db, at(2, 14), deps);
    assert.ok(input.tasks.some((t) => t.id === 'dated'), status);
    const row = obligations.find((o) => o.id === 'dated');
    const call = wanted.find((w) => w.kind === 'last_call' && w.subject.id === 'dated');
    seen[status] = { row: { class: row.class, deadline_ts: row.deadline_ts, latest_start: row.latest_start, state: row.state }, call: call && { key: call.key, level: call.level, due_at: call.due_at } };
  }
  assert.ok(seen.active.call, 'a last call is wanted');
  for (const status of ['paused', 'idea', 'done', 'dropped']) assert.deepEqual(seen[status], seen.active, status);
});

test('an idea\'s task is never planned', () => {
  const { state, inputIds } = portfolio();
  state('idea');
  assert.deepEqual(inputIds(), ['dated', 'free']);
  for (const status of ['done', 'dropped']) {
    state(status);
    assert.deepEqual(inputIds(), ['dated', 'free'], status);
  }
});

test('a session started on a paused project\'s task: that task is in the input while the session is open, and not while it rests after a stop', () => {
  const { db, state, inputIds } = portfolio();
  state('paused');
  const session = db.prepare(`INSERT INTO focus_sessions (id, task_id, state, open, started_at, planned_end, held_from, until, settled_at, created_at)
    VALUES ('f', 'u1', 'running', 1, ?, ?, ?, ?, ?, ?)`);
  session.run(at(0, 9), at(0, 10), at(0, 9), at(0, 10), at(0, 9), at(0, 9));
  assert.deepEqual(inputIds(at(0, 9, 30)), ['dated', 'free', 'u1'], 'running');
  db.prepare("UPDATE focus_sessions SET state = 'paused', paused_at = ? WHERE id = 'f'").run(at(0, 9, 40));
  assert.deepEqual(inputIds(at(0, 9, 45)), ['dated', 'free', 'u1'], 'paused');
  db.prepare("UPDATE focus_sessions SET state = 'ended', open = NULL, ended_how = 'stopped', ended_at = ?, rest_until = ? WHERE id = 'f'").run(at(0, 9, 50), at(0, 11));
  assert.deepEqual(inputIds(at(0, 10)), ['dated', 'free'], 'resting');
  assert.deepEqual(inputIds(at(0, 11)), ['dated', 'free'], 'after its rest');
});

test('a stopped session on a paused project\'s task plants no block for after its rest, and Today names it nowhere once the rest ends', () => {
  // The review's H1: only the open session holds a paused project's task in the plan. Once it is
  // stopped the task rests, and a task that rests is not planned for when the rest ends: nothing would
  // plan it again then (no replan is owed when a rest runs out).
  const { db, deps, state } = portfolio();
  state('paused');
  replan(db, 'project.state', at(0, 8), deps, { inputsChanged: true });
  const { session } = startSession(db, at(0, 9), deps, { taskId: 'u1', minutes: 45 });
  assert.ok(session, 'a session can start on a paused project\'s task');
  changeSession(db, at(0, 9, 10), deps, 'stop', { sessionId: session.id });
  const { rest_until: restUntil } = db.prepare('SELECT rest_until FROM focus_sessions WHERE id = ?').get(session.id);
  assert.ok(restUntil > at(0, 9, 10), 'the stopped task rests');
  assert.deepEqual(db.prepare('SELECT id, start_ts FROM schedule_blocks WHERE task_id = ? AND start_ts >= ?').all('u1', restUntil), [], 'no block for after the rest');
  assert.deepEqual(db.prepare('SELECT id FROM schedule_blocks WHERE task_id = ?').all('u1'), [], 'and none at all once the session ended');
  const today = readToday(db, restUntil + 1, deps);
  assert.equal(JSON.stringify(today).includes('"u1"'), false, 'Today names the task nowhere');
});

test('activating again plans them again', () => {
  const { db, deps, state } = portfolio();
  const first = replan(db, 'task.changed', at(0, 8), deps);
  state('paused');
  replan(db, 'project.state', at(0, 8), deps, { inputsChanged: true });
  state('active');
  const again = replan(db, 'project.state', at(0, 8), deps, { inputsChanged: true });
  for (const id of ['u1', 'u2']) {
    const minutes = (blocks) => blocks.filter((b) => b.task_id === id).reduce((s, b) => s + (b.end_ts - b.start_ts), 0);
    assert.equal(minutes(again.blocks), minutes(first.blocks), id);
  }
});

// ---------- Phase 8b Task 15: what waits without a date is not planned ----------

const wait = (db, id, fields) => db.prepare(`UPDATE tasks SET waiting_on = @waiting_on, waiting_since = @waiting_since, follow_up_ts = @follow_up_ts, after_task_id = @after_task_id WHERE id = @id`)
  .run({ waiting_on: null, waiting_since: 1, follow_up_ts: null, after_task_id: null, ...fields, id });
const blocksOf = (plan, id) => plan.blocks.filter((b) => b.task_id === id);

test('a task waiting on a person has no block after the replan; its dated twin keeps its block, its obligation row and its last call', () => {
  const seen = {};
  for (const waits of [false, true]) {
    const { db, deps } = setup({ tasks: [{ id: 'plain', duration_minutes: 120 }, { id: 'dated', duration_minutes: 90, deadline_ts: at(2, 17) }] });
    db.prepare("UPDATE tasks SET deadline_kind = 'hard' WHERE id = 'dated'").run();
    const first = replan(db, 'task.changed', at(2, 9), deps);
    assert.ok(blocksOf(first, 'plain').length && blocksOf(first, 'dated').length);
    if (waits) for (const id of ['plain', 'dated']) wait(db, id, { waiting_on: 'Sam', follow_up_ts: at(3, 10) });
    const after = replan(db, 'task.wait', at(2, 14), deps, { inputsChanged: true });
    assert.equal(blocksOf(after, 'plain').length > 0, !waits, `waiting ${waits}: the undated one`);
    assert.deepEqual(after.issues.filter((i) => i.task_id === 'plain'), [], 'not reported as without room: it is not asked for');
    const { input, obligations, wanted } = wantedAt(db, at(2, 14), deps);
    assert.ok(input.tasks.some((t) => t.id === 'dated'));
    const row = obligations.find((o) => o.id === 'dated');
    const call = wanted.find((w) => w.kind === 'last_call' && w.subject.id === 'dated');
    seen[waits] = { blocks: blocksOf(after, 'dated').map((b) => [b.start_ts, b.end_ts]), row: { class: row.class, latest_start: row.latest_start, state: row.state }, call: call && { key: call.key, level: call.level, due_at: call.due_at, reason: call.reason } };
  }
  assert.ok(seen.false.call, 'a last call is wanted');
  assert.deepEqual([seen.true.blocks, seen.true.row], [seen.false.blocks, seen.false.row], 'the dated task waits and is planned and owed as before');
  assert.equal(seen.true.call.key, seen.false.call.key);
  // Where the undated task waits it has no block, so the planner answers holds; where it does not wait
  // its block sits 15:30 to 17:00 inside the two-hour freeze, so the dated task has no later start: now.
  assert.deepEqual({ level: seen.true.call.level, due_at: seen.true.call.due_at }, { level: 2, due_at: at(2, 15) });
  assert.deepEqual({ level: seen.false.call.level, due_at: seen.false.call.due_at }, { level: 2, due_at: at(2, 14) });
  assert.deepEqual(seen.false.call.reason.find((x) => x.term === 'latest_start'), { term: 'latest_start', at: at(2, 14, 15), now: true, firm: false });
});

test('a task after an open task has no block; when that task is marked done the same replan gives it one', () => {
  const { db, deps } = setup({ tasks: [{ id: 'draft', duration_minutes: 60 }, { id: 'review', duration_minutes: 60 }] });
  wait(db, 'review', { after_task_id: 'draft' });
  const first = replan(db, 'task.changed', at(0, 8), deps, { inputsChanged: true });
  assert.deepEqual(blocksOf(first, 'review'), []);
  assert.ok(blocksOf(first, 'draft').length);
  db.prepare("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = 'draft'").run(at(0, 8));
  const after = replan(db, 'task.changed', at(0, 8), deps, { inputsChanged: true });
  assert.ok(blocksOf(after, 'review').length, 'released by the act that finished what it waited on');
  // Open again: it waits again, in that replan.
  db.prepare("UPDATE tasks SET status = 'todo', completed_at = NULL WHERE id = 'draft'").run();
  assert.deepEqual(blocksOf(replan(db, 'task.changed', at(0, 8), deps, { inputsChanged: true }), 'review'), []);
});

test('two tasks after each other are both planned', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', duration_minutes: 60 }, { id: 'b', duration_minutes: 60 }, { id: 'c', duration_minutes: 60 }] });
  wait(db, 'a', { after_task_id: 'b' });
  wait(db, 'b', { after_task_id: 'a' });
  wait(db, 'c', { after_task_id: 'a' });
  const plan = replan(db, 'task.changed', at(0, 8), deps, { inputsChanged: true });
  assert.ok(blocksOf(plan, 'a').length && blocksOf(plan, 'b').length, 'a circle blocks nothing');
  assert.deepEqual(blocksOf(plan, 'c'), [], 'a task into the circle waits on an open task');
  assert.deepEqual(planInput(db, at(0, 8), deps).tasks.map((t) => t.id).sort(), ['a', 'b']);
});

// ---------- Phase 12a: an event's way in the planner's input ----------

/** A located event, written as a sync or the event routes leave it. */
const locatedEvent = (db, { id, title = 'Appointment', start_ts, end_ts, location = null, travel_set = 0, before = 0, after = 0, source = null }) =>
  db.prepare(`INSERT INTO events (id, title, start_ts, end_ts, created_at, location, travel_set, travel_before_minutes, travel_after_minutes, source_id, external_uid)
    VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`).run(id, title, start_ts, end_ts, location, travel_set, before, after, source, source ? `${id}:1` : null);
const remember = (db, key, label, before, after) => db.prepare('INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)').run(key, label, before, after);
const travelRows = (input) => input.busy.filter((b) => b.type === 'travel').map((b) => [b.event_id, b.start_ts, b.end_ts]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));

test('with no place the input is what it was: the busy travel of each event from its own columns, and events carry neither travel nor location (PL1)', () => {
  const { db, deps } = setup({ tasks: [{ id: 't1', duration_minutes: 240 }] });
  locatedEvent(db, { id: 'e1', start_ts: at(0, 11), end_ts: at(0, 12), location: 'Greenway Dental, 4 Mill Lane', travel_set: 1, before: 40, after: 30 });
  locatedEvent(db, { id: 'e2', start_ts: at(0, 14), end_ts: at(0, 15), location: 'Harbour Offices, Room 2' });
  locatedEvent(db, { id: 'e3', start_ts: at(1, 10), end_ts: at(1, 11), before: 15 });
  for (const shape of [false, true]) {
    writeProfile(db, { values: { day_shape: shape } }, { now: 1 });
    const input = planInput(db, at(0, 8), deps);
    assert.deepEqual(travelRows(input), [['e1', at(0, 10, 20), at(0, 11)], ['e1', at(0, 12), at(0, 12, 30)], ['e3', at(1, 9, 45), at(1, 10)]]);
    assert.deepEqual(input.events.map((e) => Object.keys(e).sort()), Array(3).fill(['end_ts', 'id', 'start_ts', 'title']));
  }
});

test('an event at a known place has its way as busy time, and nothing is planned in it', () => {
  const { db, deps } = setup({ tasks: [{ id: 't1', duration_minutes: 420, min_chunk_minutes: 15 }] });
  remember(db, 'greenway dental', 'Greenway Dental', 40, 30);
  locatedEvent(db, { id: 'e1', start_ts: at(0, 13), end_ts: at(0, 14), location: 'GREENWAY DENTAL.', source: null });
  const input = planInput(db, at(0, 8), deps);
  assert.deepEqual(travelRows(input), [['e1', at(0, 12, 20), at(0, 13)], ['e1', at(0, 14), at(0, 14, 30)]]);
  const plan = replan(db, 'tick', at(0, 8), deps);
  assert.deepEqual(plan.blocks.filter((b) => b.start_ts < at(0, 14, 30) && b.end_ts > at(0, 12, 20)), [], 'nothing between leaving and coming back');
  // Cleared: it falls back at once, nothing to keep in step.
  db.prepare('DELETE FROM places').run();
  assert.deepEqual(travelRows(planInput(db, at(0, 8), deps)), []);
});

test('a stated event keeps its own, a stated none included; switched off, every way is the event\'s own', () => {
  const { db, deps } = setup();
  remember(db, 'greenway dental', 'Greenway Dental', 40, 30);
  locatedEvent(db, { id: 'e1', start_ts: at(0, 11), end_ts: at(0, 12), location: 'Greenway Dental', travel_set: 1, before: 60, after: 0 });
  locatedEvent(db, { id: 'e2', start_ts: at(1, 11), end_ts: at(1, 12), location: 'Greenway Dental', travel_set: 1 });
  locatedEvent(db, { id: 'e3', start_ts: at(2, 11), end_ts: at(2, 12), location: 'Greenway Dental' });
  assert.deepEqual(travelRows(planInput(db, at(0, 8), deps)), [['e1', at(0, 10), at(0, 11)], ['e3', at(2, 10, 20), at(2, 11)], ['e3', at(2, 12), at(2, 12, 30)]]);
  writeProfile(db, { values: { 'places.enabled': false } }, { now: 1 });
  assert.deepEqual(travelRows(planInput(db, at(0, 8), deps)), [['e1', at(0, 10), at(0, 11)]]);
});

test('two events at one place back to back have no way between; an all-day event and one not attended have none', () => {
  const { db, deps } = setup();
  remember(db, 'harbour offices, room 2', 'Harbour Offices, Room 2', 25, 20);
  locatedEvent(db, { id: 'a', start_ts: at(0, 10), end_ts: at(0, 11), location: 'Harbour Offices, Room 2' });
  locatedEvent(db, { id: 'b', start_ts: at(0, 11, 30), end_ts: at(0, 12), location: 'harbour offices, room 2' });
  locatedEvent(db, { id: 'c', start_ts: at(1, 10), end_ts: at(1, 11), location: 'Harbour Offices, Room 2' });
  db.prepare("UPDATE events SET all_day = 1 WHERE id = 'c'").run();
  locatedEvent(db, { id: 'd', start_ts: at(2, 10), end_ts: at(2, 11), location: 'Harbour Offices, Room 2' });
  db.prepare("UPDATE events SET transparent = 1 WHERE id = 'd'").run();
  assert.deepEqual(travelRows(planInput(db, at(0, 8), deps)), [['a', at(0, 9, 35), at(0, 10)], ['b', at(0, 12), at(0, 12, 20)]]);
});
