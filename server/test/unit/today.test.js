process.env.TZ = 'UTC';
// Unit: today, the obligations and what is not known (today.js), read from a real schema in memory:
// the planner's input and the stored plan, at one moment, writing nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { setKv } from '../../src/plan-store.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { readToday, readObligations, unknownsOf } from '../../src/today.js';
import { obligationsOf } from '../../src/obligations.js';
import { planInput } from '../../src/scheduler.js';
import { readPlan } from '../../src/plan-store.js';
import { scenario, ids, cpuMedian } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const MONDAY = Date.UTC(2030, 0, 7);
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;
const hours = (days, start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: days.includes(d), start, end }]));
const SETTINGS = { horizonDays: 7, workHours: hours(['mon', 'tue', 'wed', 'thu', 'fri'], '09:00', '17:00'), personalHours: hours(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], '18:00', '22:00') };
/** Under c8 every line is counted: budgets of CPU time stretch by this much there. */
const COVERAGE_FACTOR = process.env.NODE_V8_COVERAGE ? 3 : 1;

/** A database with the usual week's hours, day shape off unless `shape`, and `tasks` and `events`. */
function setup({ tasks = [], events = [], shape = false, settings = SETTINGS } = {}) {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: shape } }, { now: 0 });
  const write = ids('w');
  applyHours(db, 'work', settings.workHours, { now: 0, makeId: write });
  applyHours(db, 'personal', settings.personalHours, { now: 0, makeId: write });
  const insertTask = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, created_at)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @deadline_kind, @created_at)`);
  const insertEvent = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, all_day, created_at) VALUES (@id, @title, @start_ts, @end_ts, @all_day, 1)');
  for (const t of tasks) insertTask.run({ title: t.id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, deadline_kind: 'soft', created_at: 1, ...t });
  for (const e of events) insertEvent.run({ all_day: 0, ...e });
  const deps = { getSettings: () => settings, refreshSeries: () => {}, makeId: ids('id'), emit: () => {} };
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  return { db, deps, changes };
}

test('today is composed from the stored plan and the inputs', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 120, deadline_ts: at(1, 12), deadline_kind: 'hard' }], events: [{ id: 'm', title: 'Meeting', start_ts: at(0, 15), end_ts: at(0, 16) }] });
  replan(db, 'test', at(0, 9), deps);
  const today = readToday(db, at(0, 9, 30), deps);
  assert.equal(today.now, at(0, 9, 30));
  assert.equal(today.day, '2030-01-07');
  assert.deepEqual([today.status, today.unknowns], ['confirmed', []]);
  assert.deepEqual(today.current, { kind: 'task', id: 'report', block_id: readPlan(db).blocks[0].id, title: 'Report', start_ts: at(0, 9), end_ts: at(0, 11) });
  assert.deepEqual([today.next_action.kind, today.next_action.task_id, today.next_action.reason[0].term], ['task', 'report', 'planned_now']);
  assert.deepEqual([today.freedom.free, today.freedom.context], [false, 'work_hours']);
  assert.deepEqual(today.next_commitment, { type: 'event', id: 'm', title: 'Meeting', start_ts: at(0, 15), leave_at: at(0, 15) });
  assert.deepEqual(today.next_transition, { at: at(0, 15), kind: 'event', id: 'm', title: 'Meeting', firm: true, leave: false });
  const input = planInput(db, at(0, 9, 30), deps);
  assert.deepEqual(today.obligations, obligationsOf(input, readPlan(db)).slice(0, 3));
  assert.equal(today.obligations[0].state, 'protected');
  assert.equal(today.overload, null);
  assert.equal(today.firm_until, at(0, 11, 30));
});

test('no plan yet: an estimate that says the plan is missing', () => {
  const { db, deps } = setup();
  const today = readToday(db, at(0, 19), deps);
  assert.deepEqual([today.status, today.unknowns], ['estimated', [{ type: 'plan_stale' }]]);
  assert.deepEqual([today.next_action.kind, today.current, today.next_commitment], ['free', null, null]);
  assert.equal(readToday(db, at(0, 10), deps).next_action.kind, 'idle', 'by the windows alone');
});

test('one unprocessed capture makes every answer an estimate', () => {
  const { db, deps } = setup();
  replan(db, 'test', at(0, 9), deps);
  db.prepare("INSERT INTO captures (id, text, status, next_attempt_at, created_at, kind) VALUES ('c1', 'buy milk', 'pending', 0, 0, 'capture')").run();
  assert.deepEqual(readToday(db, at(0, 10), deps).unknowns, [{ type: 'captures_pending', count: 1 }]);
  assert.equal(readToday(db, at(0, 10), deps).status, 'estimated');
  assert.deepEqual(readObligations(db, at(0, 10), deps), { now: at(0, 10), status: 'estimated', unknowns: [{ type: 'captures_pending', count: 1 }], obligations: [] });
});

test('an open task in the inbox, a calendar whose sync failed and a plan that could not be made are each named', () => {
  const { db, deps } = setup();
  replan(db, 'test', at(0, 9), deps);
  db.prepare("INSERT INTO captures (id, text, status, next_attempt_at, created_at, kind, processed_at) VALUES ('c1', 'call mum; idea', 'processed', 0, 0, 'capture', 1)").run();
  const item = db.prepare("INSERT INTO capture_items (id, capture_id, position, kind, title, status, created_at) VALUES (?, 'c1', ?, ?, ?, ?, 0)");
  item.run('i1', 0, 'task', 'Call mum', 'open');
  item.run('i2', 1, 'idea', 'Garden', 'open');
  item.run('i3', 2, 'event', 'Dinner', 'applied');
  db.prepare("INSERT INTO calendar_sources (id, name, url, created_at, last_error) VALUES ('s1', 'Work', 'https://example.test/a.ics', 0, 'timeout'), ('s2', 'Home', 'https://example.test/b.ics', 0, NULL)").run();
  setKv(db, 'plan_dirty', '1');
  assert.deepEqual(unknownsOf(db), [{ type: 'inbox_open', count: 1 }, { type: 'calendar_failed', sources: ['Work'] }, { type: 'plan_stale' }]);
});

test('a command waiting seven days is not an unknown', () => {
  const { db, deps } = setup();
  replan(db, 'test', at(0, 9), deps);
  db.prepare("INSERT INTO captures (id, text, status, next_attempt_at, created_at, kind) VALUES ('c1', 'start my day', 'processed', 0, ?, 'command')").run(at(-7, 9));
  db.prepare("INSERT INTO captures (id, text, status, next_attempt_at, created_at, kind) VALUES ('c2', 'what now', 'pending', 0, ?, 'command')").run(at(-7, 9));
  assert.deepEqual(unknownsOf(db), []);
});

test('overload: more work than working time before the horizon', () => {
  const tasks = Array.from({ length: 6 }, (_, i) => ({ id: `big${i}`, duration_minutes: 600, min_chunk_minutes: 60, deadline_ts: at(2, 17), deadline_kind: 'hard' }));
  const { db, deps } = setup({ tasks });
  replan(db, 'test', at(0, 9), deps);
  const { overload } = readToday(db, at(0, 9), deps);
  assert.deepEqual(overload.work, { needed_minutes: 3600, available_minutes: 5 * 480 });
  assert.deepEqual(overload.personal, { needed_minutes: 0, available_minutes: 7 * 240 });
  assert.ok(overload.at_risk >= 3, `${overload.at_risk}`);
  assert.equal(overload.unplanned_minutes, readPlan(db).issues.filter((i) => i.kind === 'no_room_in_horizon').reduce((s, i) => s + i.shortfall_minutes, 0));
});

test('with day shape on, personal time counts at the day\'s target', () => {
  const tasks = [{ id: 'home', category: 'personal', duration_minutes: 2000, min_chunk_minutes: 60 }];
  const { db, deps } = setup({ tasks, shape: true });
  replan(db, 'test', at(0, 9), deps);
  const { overload } = readToday(db, at(0, 9), deps);
  assert.equal(overload.personal.needed_minutes, 2000);
  // 18:00–22:00 every day at 65%: 156 minutes a day, for the seven days and the part of the eighth before the horizon.
  assert.ok(overload.personal.available_minutes < 7 * 240 && overload.personal.available_minutes >= 7 * 156, `${overload.personal.available_minutes}`);
});

test('no overload, no field', () => {
  const { db, deps } = setup({ tasks: [{ id: 'small' }] });
  replan(db, 'test', at(0, 9), deps);
  assert.equal(readToday(db, at(0, 9), deps).overload, null);
});

test('reading writes nothing', () => {
  const { db, deps, changes } = setup({ tasks: [{ id: 'a', deadline_ts: at(1, 12), deadline_kind: 'hard' }] });
  replan(db, 'test', at(0, 9), deps);
  db.prepare("INSERT INTO captures (id, text, status, next_attempt_at, created_at, kind) VALUES ('c1', 'x', 'pending', 0, 0, 'capture')").run();
  const before = changes();
  for (let i = 0; i < 5; i++) {
    readToday(db, at(0, 9 + i), deps);
    readObligations(db, at(0, 9 + i), deps);
  }
  assert.equal(changes(), before);
});

test('the state changes as time passes, with nothing written in between', () => {
  // Two hours due at 17:00, planned now at 09:00 while it is still early: protected. At 14:30, with
  // the stored plan as it was, the recommended start has passed and nothing of it is running.
  const { db, deps, changes } = setup({ tasks: [{ id: 'a', title: 'Slides', duration_minutes: 120, deadline_ts: at(0, 17), deadline_kind: 'hard' }] });
  replan(db, 'test', at(0, 8), deps);
  const before = changes();
  const early = readToday(db, at(0, 8), deps);
  assert.equal(early.obligations[0].state, 'protected');
  const late = readToday(db, at(0, 14, 30), deps);
  assert.equal(late.obligations[0].state, 'due_to_start');
  assert.deepEqual([late.next_action.task_id, late.next_action.reason[0].term], ['a', 'past_recommended_start']);
  assert.equal(changes(), before);
});

test('an all-day event is not a commitment in time', () => {
  const { db, deps } = setup({ events: [{ id: 'holiday', title: 'Holiday', start_ts: at(0, 0), end_ts: at(1, 0), all_day: 1 }] });
  replan(db, 'test', at(0, 9), deps);
  const today = readToday(db, at(0, 19), deps);
  assert.equal(today.current, null);
  assert.equal(today.next_commitment, null);
  assert.equal(today.freedom.free, true);
});

test('what covers now: an event, the way there, a break, in that order', () => {
  const { db, deps } = setup({ shape: true, events: [{ id: 'd', title: 'Dentist', start_ts: at(0, 19), end_ts: at(0, 20) }] });
  db.prepare("UPDATE events SET travel_before_minutes = 30 WHERE id = 'd'").run();
  replan(db, 'test', at(0, 9), deps);
  assert.deepEqual(readToday(db, at(0, 19, 10), deps).current, { kind: 'event', id: 'd', title: 'Dentist', start_ts: at(0, 19), end_ts: at(0, 20) });
  assert.deepEqual(readToday(db, at(0, 18, 40), deps).current, { kind: 'travel', id: 'd', title: 'Dentist', start_ts: at(0, 18, 30), end_ts: at(0, 19) });
  assert.equal(readToday(db, at(0, 18, 10), deps).next_commitment.leave_at, at(0, 18, 30));
  // A break of the stored plan.
  const plan = JSON.parse(db.prepare('SELECT summary FROM plans ORDER BY rowid DESC LIMIT 1').get().summary);
  plan.shape = [{ kind: 'recovery', start_ts: at(0, 12), end_ts: at(0, 12, 30) }, { kind: 'travel', start_ts: at(0, 13), end_ts: at(0, 13, 30), task_id: 'nobody' }];
  db.prepare('UPDATE plans SET summary = ? WHERE rowid = (SELECT MAX(rowid) FROM plans)').run(JSON.stringify(plan));
  assert.deepEqual(readToday(db, at(0, 12, 10), deps).current, { kind: 'break', start_ts: at(0, 12), end_ts: at(0, 12, 30) });
  assert.deepEqual(readToday(db, at(0, 13, 10), deps).current, { kind: 'travel', id: 'nobody', title: null, start_ts: at(0, 13), end_ts: at(0, 13, 30) });
  // At night: the day has ended.
  assert.equal(readToday(db, at(1, 1), deps).freedom.open_minutes_today, 0);
});

test('today for 200 tasks over 30 days is composed within 30 ms', () => {
  const input = scenario(1, { tasks: 200, events: 60, horizonDays: 30, with: { hard: 0.5 } });
  const settings = { ...SETTINGS, horizonDays: 30 };
  const { db, deps } = setup({ tasks: input.tasks.map((t) => ({ ...t, deadline_kind: t.deadline_kind ?? 'soft' })), events: input.events, settings });
  replan(db, 'test', input.now, deps);
  const ms = cpuMedian(() => readToday(db, input.now, deps));
  assert.ok(ms < 30 * COVERAGE_FACTOR, `${ms.toFixed(1)} ms`);
});
