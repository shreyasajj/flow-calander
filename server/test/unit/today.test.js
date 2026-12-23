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
import { readToday, readObligations, unknownsOf, checkFreedom, checkSpan, CheckError, explainRecommendation, explainBlock, explainIssue, readEasy, readBriefing } from '../../src/today.js';
import { obligationsOf } from '../../src/obligations.js';
import { planInput } from '../../src/scheduler.js';
import { readPlan } from '../../src/plan-store.js';
import { ids } from '../support/plan-corpus.js';
import { runIntent } from '../../src/intents.js';
import { takeTime } from '../../src/time-off.js';
import { undo } from '../../src/undo.js';
import { setEnergy } from '../../src/energy-store.js';
import { readBriefingFacts } from '../../src/today.js';
import { startSession, changeSession } from '../../src/focus-sessions.js';
import { learnIfDue } from '../../src/learning-store.js';
import { pass, wantedAt } from '../../src/nudge-store.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const MONDAY = Date.UTC(2030, 0, 7);
const DAY_MS = 24 * H;
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;
const hours = (days, start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: days.includes(d), start, end }]));
const SETTINGS = { horizonDays: 7, workHours: hours(['mon', 'tue', 'wed', 'thu', 'fri'], '09:00', '17:00'), personalHours: hours(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], '18:00', '22:00') };

/** A database with the usual week's hours, day shape off unless `shape`, and `tasks` and `events`. */
function setup({ tasks = [], events = [], shape = false, settings = SETTINGS } = {}) {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: shape } }, { now: 0 });
  const write = ids('w');
  applyHours(db, 'work', settings.workHours, { now: 0, makeId: write });
  applyHours(db, 'personal', settings.personalHours, { now: 0, makeId: write });
  const insertTask = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, earliest_start_ts, created_at)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @deadline_kind, @earliest_start_ts, @created_at)`);
  const insertEvent = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, all_day, created_at) VALUES (@id, @title, @start_ts, @end_ts, @all_day, 1)');
  for (const t of tasks) insertTask.run({ title: t.id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, deadline_kind: 'soft', earliest_start_ts: null, created_at: 1, ...t });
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
  // The zone the plan is made in, for clients to say times on its clock.
  assert.equal(readToday(db, at(0, 9, 30), { ...deps, getSettings: () => ({ ...SETTINGS, timeZone: 'Asia/Tokyo' }) }).zone, 'Asia/Tokyo');
  assert.equal(today.zone, null, 'no zone set, none said');
  assert.deepEqual([today.status, today.unknowns], ['confirmed', []]);
  assert.deepEqual(today.current, { kind: 'task', id: 'report', block_id: readPlan(db).blocks[0].id, title: 'Report', start_ts: at(0, 9), end_ts: at(0, 11) });
  assert.deepEqual([today.next_action.kind, today.next_action.task_id, today.next_action.reason[0].term], ['task', 'report', 'planned_now']);
  assert.deepEqual([today.freedom.free, today.freedom.context], [false, 'work_hours']);
  assert.deepEqual(today.next_commitment, { type: 'event', id: 'm', title: 'Meeting', start_ts: at(0, 15), leave_at: at(0, 15), way: { minutes: 0, from: null, label: null } });
  assert.deepEqual(today.next_transition, { at: at(0, 15), kind: 'event', id: 'm', title: 'Meeting', firm: true, leave: false });
  const input = planInput(db, at(0, 9, 30), deps);
  // Phase 11: each row says the margin percent it was worked out with.
  assert.deepEqual(today.obligations, obligationsOf(input, readPlan(db)).slice(0, 3).map((o) => ({ ...o, margin_percent: 25 })));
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

test('every shortfall said or returned for a task is the plan\'s own, where the plan holds an issue for it', () => {
  // Day shape on: eight hours due tomorrow at noon, from 13:00. The plan is 90 minutes short; the
  // walk, with shorter breaks than the planner keeps, would find 75. The answer follows the plan.
  const { db, deps } = setup({ shape: true, tasks: [{ id: 'grant', title: 'Grant', duration_minutes: 480, deadline_ts: at(1, 12), deadline_kind: 'hard' }] });
  const now = at(0, 13);
  replan(db, 'test', now, deps);
  const issue = readPlan(db).issues.find((i) => i.task_id === 'grant');
  assert.equal(issue.shortfall_minutes, 90);
  const today = readToday(db, now, deps);
  assert.equal(today.obligations[0].short_minutes, 90);
  assert.equal(readObligations(db, now, deps).obligations[0].short_minutes, 90);
  assert.deepEqual(today.freedom.caution.map((c) => c.short_minutes), [90]);
  const terms = [today.next_action, ...today.next_action.alternatives].flatMap((a) => a.reason).filter((r) => r.term === 'at_risk');
  assert.ok(terms.every((r) => r.short_minutes === 90));
  assert.equal(explainRecommendation(db, now, deps).facts?.short_minutes ?? 90, 90);
  const block = readPlan(db).blocks.find((b) => b.task_id === 'grant');
  assert.equal(explainBlock(db, now, deps, block.id).facts.short_minutes, 90);
  const ask = (intent) => runIntent(db, intent, { now, today: (n) => readToday(db, n, deps), obligations: (n) => readObligations(db, n, deps), explain: (n) => explainRecommendation(db, n, deps) }).spoken;
  for (const intent of ['obligations', 'freedom', 'next_action', 'why']) {
    const said = [...ask(intent).matchAll(/(\d+) minutes (short|behind)/g)].map((m) => Number(m[1]));
    assert.ok(said.every((n) => n === 90), `${intent}: ${ask(intent)}`);
  }
  assert.match(ask('obligations'), /90 minutes/);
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

// ---------- "could I take this time off?" ----------

const PERSONAL = { category: 'personal', min_chunk_minutes: 30 };
const check = (db, deps, now, query) => checkFreedom(db, now, deps, query);

test('tonight is from the end of work to bedtime; with day shape off, to the end of the last window', () => {
  const off = setup();
  replan(off.db, 'test', at(0, 12), off.deps);
  assert.deepEqual(check(off.db, off.deps, at(0, 12), { span: 'tonight' }).span, { from: at(0, 17), to: at(0, 22), name: 'tonight' });
  assert.deepEqual(check(off.db, off.deps, at(0, 19), { span: 'tonight' }).span, { from: at(0, 19), to: at(0, 22), name: 'tonight' }, 'from now once work is over');
  const on = setup({ shape: true });
  replan(on.db, 'test', at(0, 12), on.deps);
  const bedtime = planInput(on.db, at(0, 12), on.deps).busy.filter((x) => x.type === 'sleep' && x.start_ts > at(0, 12)).sort((a, b) => a.start_ts - b.start_ts)[0].start_ts;
  assert.deepEqual(check(on.db, on.deps, at(0, 12), { span: 'tonight' }).span, { from: at(0, 17), to: bedtime, name: 'tonight' });
});

test('after the last window, tonight is over', () => {
  const { db, deps } = setup();
  replan(db, 'test', at(0, 12), deps);
  assert.throws(() => check(db, deps, at(0, 22, 30), { span: 'tonight' }), (e) => e instanceof CheckError && e.fields.span === 'over');
  const on = setup({ shape: true });
  replan(on.db, 'test', at(0, 12), on.deps);
  const night = planInput(on.db, at(0, 12), on.deps).busy.find((x) => x.type === 'sleep' && x.start_ts > at(0, 12));
  assert.throws(() => check(on.db, on.deps, night.start_ts + MIN, { span: 'tonight' }), (e) => e.fields.span === 'over', 'in the night');
});

test('early in the morning, after the rollover and still inside last night\'s sleep, tonight is ahead and not over', () => {
  // Bedtime 23:30 and eight hours of sleep: the night runs to 07:30, past the 04:00 rollover. At
  // 05:00 on Tuesday the owner's day is Tuesday, and Tuesday's evening has not begun.
  const on = setup({ shape: true });
  replan(on.db, 'test', at(1, 5), on.deps);
  const nights = planInput(on.db, at(1, 5), on.deps).busy.filter((x) => x.type === 'sleep').sort((a, b) => a.start_ts - b.start_ts);
  assert.ok(nights.some((x) => x.start_ts <= at(1, 5) && x.end_ts > at(1, 5)), 'the test is inside a night');
  const tonight = nights.find((x) => x.start_ts > at(1, 5)).start_ts;
  assert.deepEqual(check(on.db, on.deps, at(1, 5), { span: 'tonight' }).span, { from: at(1, 17), to: tonight, name: 'tonight' });
  // Before the rollover the night still belongs to Monday, whose evening is over.
  assert.throws(() => check(on.db, on.deps, at(1, 3), { span: 'tonight' }), (e) => e.fields.span === 'over', 'before the rollover');
});

test('a late sleeper\'s tonight runs to their own bedtime after midnight, not to last night\'s', () => {
  // Bedtime 05:00 the next morning (the latest the profile allows past the 04:00 rollover), eight hours:
  // Sunday's night runs Monday 05:00–13:00, inside Monday by the rollover. Monday's evening ends at
  // Monday's bedtime, Tuesday 05:00, and is not over once Sunday's night has passed.
  const on = setup({ shape: true });
  writeProfile(on.db, { values: { 'sleep.bedtime_minute': 29 * 60 } }, { now: 0 });
  replan(on.db, 'test', at(0, 12), on.deps);
  const nights = planInput(on.db, at(0, 12), on.deps).busy.filter((x) => x.type === 'sleep');
  assert.ok(nights.some((x) => x.start_ts === at(0, 5)), 'Sunday\'s night starts inside Monday');
  assert.ok(nights.some((x) => x.start_ts === at(1, 5)), 'Monday\'s night starts on Tuesday');
  assert.deepEqual(check(on.db, on.deps, at(0, 12), { span: 'tonight' }).span, { from: at(0, 17), to: at(1, 5), name: 'tonight' });
  assert.deepEqual(check(on.db, on.deps, at(1, 3), { span: 'tonight' }).span, { from: at(1, 3), to: at(1, 5), name: 'tonight' }, 'before the rollover, still Monday');
  // Inside Monday's night (after the rollover, Tuesday by then): Tuesday's evening is ahead.
  assert.deepEqual(check(on.db, on.deps, at(1, 6), { span: 'tonight' }).span, { from: at(1, 17), to: at(2, 5), name: 'tonight' });
});

test('tonight never spans work hours, starts at 17:00 on a day without work, and belongs to the day by the rollover', () => {
  const span = (db, deps, now) => check(db, deps, now, { span: 'tonight' }).span;
  // A day off (Saturday, personal 18:00–22:00): not the whole day, the evening.
  const off = setup();
  replan(off.db, 'test', at(5, 10), off.deps);
  assert.deepEqual(span(off.db, off.deps, at(5, 10)), { from: at(5, 17), to: at(5, 22), name: 'tonight' });
  // Work again in the evening (a second window 19:00–20:00 on Monday): tonight starts after it.
  const split = setup();
  split.db.prepare("INSERT INTO day_windows (id, day, start_minute, end_minute, area, discretionary, source, created_at) VALUES ('late', '2030-01-07', 1140, 1200, 'work', 0, 'manual', 0)").run();
  replan(split.db, 'test', at(0, 12), split.deps);
  assert.deepEqual(span(split.db, split.deps, at(0, 12)), { from: at(0, 20), to: at(0, 22), name: 'tonight' }, 'never over work');
  // After midnight, before the 04:00 rollover, it is still the day before: over, its windows ended at 22:00.
  assert.throws(() => check(off.db, off.deps, at(1, 1), { span: 'tonight' }), (e) => e.fields.span === 'over');
  assert.throws(() => check(off.db, off.deps, at(1, 3, 59), { span: 'tonight' }), (e) => e.fields.span === 'over', 'a minute before the rollover');
  // From the rollover on, the new day's evening.
  assert.deepEqual(span(off.db, off.deps, at(1, 4)), { from: at(1, 17), to: at(1, 22), name: 'tonight' }, 'at the rollover');
  // A personal window past midnight: after midnight, tonight is what is left of it.
  const late = setup({ settings: { ...SETTINGS, personalHours: hours(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], '18:00', '26:00') } });
  replan(late.db, 'test', at(0, 12), late.deps);
  assert.deepEqual(span(late.db, late.deps, at(1, 1)), { from: at(1, 1), to: at(1, 2), name: 'tonight' });
});

test('another hour starts where the current block ends', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 120 }], events: [{ id: 'm', title: 'Meeting', start_ts: at(0, 14), end_ts: at(0, 15) }] });
  replan(db, 'test', at(0, 9), deps);
  assert.deepEqual(check(db, deps, at(0, 9, 30), { span: 'after_current', minutes: 60 }).span, { from: at(0, 11), to: at(0, 12), name: 'after_current' });
  assert.deepEqual(check(db, deps, at(0, 14, 10), { span: 'after_current', minutes: 60 }).span, { from: at(0, 15), to: at(0, 16), name: 'after_current' }, 'or the event');
  assert.deepEqual(check(db, deps, at(0, 12), { span: 'after_current', minutes: '30' }).span, { from: at(0, 12), to: at(0, 12, 30), name: 'after_current' }, 'else now');
});

test('a free evening: yes, nothing moves', () => {
  const { db, deps, changes } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 120 }] });
  replan(db, 'test', at(0, 9), deps);
  const before = changes();
  const answer = check(db, deps, at(0, 12), { span: 'tonight' });
  assert.deepEqual(answer, { ok: true, verdict: 'yes', span: { from: at(0, 17), to: at(0, 22), name: 'tonight' }, moved: [], moved_count: 0, late: [], unplanned_minutes: 0, pinned_inside: [], largest: null, status: 'confirmed', unknowns: [], caution: [] });
  assert.equal(changes(), before, 'nothing written');
});

test('an evening with a flexible task: yes, and it moves to tomorrow', () => {
  const { db, deps } = setup({ tasks: [{ id: 'paint', title: 'Paint', duration_minutes: 120, ...PERSONAL }] });
  replan(db, 'test', at(0, 12), deps);
  const answer = check(db, deps, at(0, 12), { span: 'tonight' });
  assert.equal(answer.verdict, 'yes');
  assert.deepEqual(answer.moved, [{ task_id: 'paint', title: 'Paint', minutes: 120, to_ts: at(1, 18), later_day: true }]);
  assert.equal(answer.moved_count, 1);
});

test('an evening a soft date needs: yes, but the date slips', () => {
  const { db, deps } = setup({ tasks: [{ id: 'paint', title: 'Paint', duration_minutes: 120, deadline_ts: at(0, 22), deadline_kind: 'soft', ...PERSONAL }] });
  replan(db, 'test', at(0, 12), deps);
  const answer = check(db, deps, at(0, 12), { span: 'tonight' });
  assert.equal(answer.verdict, 'yes_but');
  assert.deepEqual(answer.late, [{ task_id: 'paint', title: 'Paint', deadline_ts: at(0, 22), deadline_kind: 'soft', short_minutes: 120 }]);
  assert.equal(answer.largest, null, 'only with a no');
});

test('an evening a hard deadline needs: no, the deadline and the minutes short are named, and the 75 minutes that do fit are offered', () => {
  const { db, deps } = setup({ tasks: [{ id: 'tax', title: 'Tax return', duration_minutes: 225, deadline_ts: at(0, 22), deadline_kind: 'hard', ...PERSONAL }] });
  replan(db, 'test', at(0, 12), deps);
  const answer = check(db, deps, at(0, 12), { span: 'tonight' });
  assert.equal(answer.verdict, 'no');
  assert.deepEqual(answer.late, [{ task_id: 'tax', title: 'Tax return', deadline_ts: at(0, 22), deadline_kind: 'hard', short_minutes: 225 }]);
  // Five hours asked: two quarter hours down are each a no, then halving finds 75 minutes, which
  // fits with 90 a no, but not every longer stretch was tried.
  assert.deepEqual(answer.largest, { from: at(0, 17), to: at(0, 18, 15), minutes: 75, exact: false });
  // Ninety minutes asked: 75 is the first stretch down that fits, so it is the largest.
  assert.deepEqual(check(db, deps, at(0, 12), { minutes: 90, from: at(0, 17) }).largest, { from: at(0, 17), to: at(0, 18, 15), minutes: 75, exact: true });
  assert.deepEqual(answer.moved, [{ task_id: 'tax', title: 'Tax return', minutes: 225, to_ts: at(1, 18), later_day: true }], 'after its date');
});

test('a deadline already short that the evening cannot help is not a no, and is still said', () => {
  const { db, deps } = setup({ tasks: [{ id: 'audit', title: 'Audit', duration_minutes: 600, deadline_ts: at(0, 17), deadline_kind: 'hard' }] });
  replan(db, 'test', at(0, 9), deps);
  const answer = check(db, deps, at(0, 12), { span: 'tonight' });
  assert.equal(answer.verdict, 'yes');
  assert.deepEqual(answer.caution.map((c) => c.task_id), ['audit']);
});

test('nothing at all planned yet: a check is still answered', () => {
  const { db, deps } = setup({ tasks: [{ id: 'paint', title: 'Paint', duration_minutes: 60, ...PERSONAL }] });
  const answer = check(db, deps, at(0, 12), { minutes: 60, from: String(at(0, 18)) });
  assert.deepEqual([answer.verdict, answer.status, answer.span.name], ['yes', 'estimated', null]);
});

test('a pinned block in the span is named', () => {
  const { db, deps } = setup({ tasks: [{ id: 'paint', title: 'Paint', duration_minutes: 60, ...PERSONAL }] });
  replan(db, 'test', at(0, 12), deps);
  const block = readPlan(db).blocks[0];
  db.prepare('UPDATE schedule_blocks SET locked = 1 WHERE id = ?').run(block.id);
  const answer = check(db, deps, at(0, 12), { span: 'tonight' });
  assert.deepEqual(answer.pinned_inside, [{ block_id: block.id, task_id: 'paint', title: 'Paint', start_ts: block.start_ts, end_ts: block.end_ts }]);
  assert.deepEqual(answer.moved, [], 'it stays');
});

test('each malformed request names its field', () => {
  const { db, deps } = setup();
  replan(db, 'test', at(0, 9), deps);
  const cases = [
    [{}, { minutes: 'invalid' }],
    [{ minutes: 'an hour' }, { minutes: 'invalid' }],
    [{ minutes: 10 }, { minutes: 'out of range' }],
    [{ minutes: 735 }, { minutes: 'out of range' }],
    [{ minutes: 20 }, { minutes: 'off step' }],
    [{ minutes: 60, from: 'soon' }, { from: 'invalid' }],
    [{ minutes: 60, from: at(0, 9) }, { from: 'out of range' }],
    [{ minutes: 60, from: at(8, 0) }, { from: 'out of range' }],
    [{ span: 'weekend' }, { span: 'invalid' }],
    [{ span: 'tonight', minutes: 60 }, { span: 'invalid' }],
    [{ span: 'tonight', from: at(0, 18) }, { span: 'invalid' }],
    [{ span: 'after_current' }, { minutes: 'invalid' }],
    [{ span: 'after_current', minutes: 60, from: at(0, 18) }, { from: 'invalid' }],
  ];
  for (const [query, fields] of cases) {
    assert.throws(() => check(db, deps, at(0, 12), query), (e) => e instanceof CheckError && assert.deepEqual(e.fields, fields) === undefined && e.message === `Invalid ${Object.keys(fields)[0]}`, JSON.stringify(query));
  }
  assert.equal(check(db, deps, at(0, 12), { minutes: 60, from: at(0, 12) - 30 * 1000 }).verdict, 'yes', 'a moment ago is now');
});

test('the pure check changes neither argument, and fifteen minutes that are a no offer nothing', () => {
  const { db, deps } = setup({ tasks: [{ id: 'tax', title: 'Tax return', duration_minutes: 240, deadline_ts: at(0, 22), deadline_kind: 'hard', ...PERSONAL }] });
  replan(db, 'test', at(0, 12), deps);
  const input = planInput(db, at(0, 12), deps);
  const plan = readPlan(db);
  const copies = JSON.stringify([input.tasks, input.events, input.previous, plan]);
  const answer = checkSpan(input, plan, { from: at(0, 18), to: at(0, 20) });
  assert.deepEqual([answer.verdict, answer.largest], ['no', null]);
  assert.equal(JSON.stringify([input.tasks, input.events, input.previous, plan]), copies);
});

// ---------- why ----------

const blockOf = (db, taskId) => readPlan(db).blocks.find((b) => b.task_id === taskId);

test('the explanation of the recommendation is the recommendation\'s reasons', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 120, deadline_ts: at(1, 12), deadline_kind: 'hard' }] });
  replan(db, 'test', at(0, 9), deps);
  const why = explainRecommendation(db, at(0, 9, 30), deps);
  const today = readToday(db, at(0, 9, 30), deps);
  assert.deepEqual(why.reasons, today.next_action.reason);
  assert.deepEqual(why.subject, { kind: 'task', task_id: 'report', title: 'Report' });
  const o = today.obligations[0];
  assert.deepEqual(why.facts, { remaining_minutes: o.remaining_minutes, latest_start: o.latest_start, recommended_start: o.recommended_start, planned_start: o.planned_start, deadline_ts: o.deadline_ts, deadline_kind: 'hard', state: o.state, short_minutes: o.short_minutes });
  assert.deepEqual([why.type, why.status, why.unknowns], ['recommendation', 'confirmed', []]);
  const empty = setup();
  replan(empty.db, 'test', at(0, 9), empty.deps);
  const idle = explainRecommendation(empty.db, at(0, 12), empty.deps);
  assert.deepEqual([idle.subject, idle.facts], [{ kind: 'idle', title: null }, null], 'nothing to do: no facts');
  const { db: db2, deps: deps2 } = setup({ tasks: [{ id: 'paint', title: 'Paint', duration_minutes: 60 }], events: [{ id: 'm', title: 'Meeting', start_ts: at(0, 9), end_ts: at(0, 10) }] });
  replan(db2, 'test', at(0, 8), deps2);
  assert.deepEqual(explainRecommendation(db2, at(0, 9, 30), deps2).subject, { kind: 'event', event_id: 'm', title: 'Meeting' });
  assert.equal(explainRecommendation(db2, at(0, 10, 30), deps2).facts, null, 'an undated task is not an obligation');
});

test('a pinned block says the owner put it there; at most two reasons', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 120, deadline_ts: at(1, 12), deadline_kind: 'hard' }] });
  replan(db, 'test', at(0, 9), deps);
  const block = blockOf(db, 'report');
  db.prepare('UPDATE schedule_blocks SET locked = 1 WHERE id = ?').run(block.id);
  const why = explainBlock(db, at(0, 9, 30), deps, block.id);
  assert.deepEqual(why.reasons, [{ term: 'pinned' }, { term: 'in_progress' }], 'pinned, in progress and of a hard date: the first two');
  assert.deepEqual(why.subject, { kind: 'block', block_id: block.id, task_id: 'report', title: 'Report', start_ts: block.start_ts, end_ts: block.end_ts });
  assert.equal(why.facts.deadline_kind, 'hard');
});

test('a block of a hard deadline says so before anything else', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 60, deadline_ts: at(2, 12), deadline_kind: 'hard', earliest_start_ts: at(1, 13) }] });
  replan(db, 'test', at(0, 9), deps);
  const block = blockOf(db, 'report');
  assert.equal(block.start_ts, at(1, 13));
  assert.deepEqual(explainBlock(db, at(0, 9), deps, block.id).reasons, [{ term: 'deadline_first', deadline_ts: at(2, 12) }, { term: 'earliest_start' }]);
});

test('a block that has stood since yesterday\'s plan says since when', () => {
  const { db, deps } = setup({ tasks: [{ id: 'paint', title: 'Paint', duration_minutes: 60, earliest_start_ts: at(1, 15) }] });
  replan(db, 'test', at(0, 9), deps);
  const block = blockOf(db, 'paint');
  db.prepare("INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, created_at) VALUES ('more', 'More', 'medium', 'todo', 'work', 60, 30, 2)").run();
  replan(db, 'test', at(1, 9), deps);
  assert.equal(blockOf(db, 'paint').id, block.id, 'it stayed');
  const why = explainBlock(db, at(1, 9), deps, block.id);
  assert.deepEqual(why.reasons, [{ term: 'earliest_start' }, { term: 'kept', since: at(0, 9) }]);
  assert.equal(why.facts, null);
});

test('a block that made its date by shorter breaks says so', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 60, deadline_ts: at(2, 12), deadline_kind: 'hard' }] });
  replan(db, 'test', at(0, 9), deps);
  db.prepare("UPDATE plans SET summary = json_set(summary, '$.relaxed', json('[{\"rule\":\"recovery\",\"task_ids\":[\"report\"]}]'))").run();
  const block = blockOf(db, 'report');
  assert.deepEqual(explainBlock(db, at(0, 8), deps, block.id).reasons, [{ term: 'deadline_first', deadline_ts: at(2, 12) }, { term: 'relaxed', rule: 'recovery' }]);
});

test('the order is said only against a task of the same area that could have used the time; every block has a reason', () => {
  // A personal block before a work one: they never compete, so no "it matters more".
  const { db, deps } = setup({ tasks: [
    { id: 'p', title: 'Piano', duration_minutes: 60, priority: 'high', category: 'personal', earliest_start_ts: at(0, 18) },
    { id: 'w', title: 'Work', duration_minutes: 60, priority: 'low', earliest_start_ts: at(1, 9) },
  ] });
  replan(db, 'test', at(0, 12), deps);
  const why = explainBlock(db, at(0, 12), deps, blockOf(db, 'p').id).reasons;
  assert.ok(!why.some((r) => r.term === 'order'), JSON.stringify(why));
  assert.deepEqual(why, [{ term: 'earliest_start' }, { term: 'tentative' }]);
  // A work block with only blocks of another area after it, and free time before it it could not
  // use (shorter than its minimum block): the first free time.
  const two = setup({ tasks: [{ id: 'a', title: 'A', duration_minutes: 60, min_chunk_minutes: 60 }], events: [{ id: 'e', title: 'Call', start_ts: at(0, 9, 30), end_ts: at(0, 10) }] });
  replan(two.db, 'test', at(0, 9), two.deps);
  assert.equal(blockOf(two.db, 'a').start_ts, at(0, 10));
  assert.deepEqual(explainBlock(two.db, at(0, 9), two.deps, blockOf(two.db, 'a').id).reasons, [{ term: 'first_free' }]);
});

test('an undated block names what put it before the next one', () => {
  const { db, deps } = setup({ tasks: [
    { id: 'a', title: 'A', duration_minutes: 60, priority: 'high', created_at: 5 },
    { id: 'b', title: 'B', duration_minutes: 60, priority: 'medium', created_at: 1 },
    { id: 'c', title: 'C', duration_minutes: 60, priority: 'medium', created_at: 2 },
  ] });
  replan(db, 'test', at(0, 9), deps);
  assert.deepEqual(explainBlock(db, at(0, 6), deps, blockOf(db, 'a').id).reasons, [{ term: 'order', by: 'priority', task_id: 'b' }, { term: 'tentative' }]);
  assert.deepEqual(explainBlock(db, at(0, 6), deps, blockOf(db, 'b').id).reasons, [{ term: 'order', by: 'age', task_id: 'c' }, { term: 'tentative' }]);
  assert.deepEqual(explainBlock(db, at(0, 6), deps, blockOf(db, 'c').id).reasons, [{ term: 'first_free' }, { term: 'tentative' }], 'the last: nothing after it, and the time before it is taken');
  assert.deepEqual(explainBlock(db, at(0, 9), deps, blockOf(db, 'a').id).reasons, [{ term: 'in_progress' }, { term: 'order', by: 'priority', task_id: 'b' }], 'within two hours: not tentative');
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'b'").run();
  assert.deepEqual(explainBlock(db, at(0, 8), deps, blockOf(db, 'b').id).subject.title, null, 'a block of a task no longer open');
  assert.equal(explainBlock(db, at(0, 8), deps, 'nope'), null);
});

test("placed follows the block's plan, and the act linked to it; once that plan is pruned it is null", () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 60 }, { id: 'later', title: 'Later', duration_minutes: 60, earliest_start_ts: at(3, 9) }] });
  replan(db, 'task.changed', at(0, 9), deps);
  const plan = readPlan(db);
  db.prepare("INSERT INTO journal (id, ts, actor, kind, verb, summary, plan_id) VALUES ('j1', ?, 'user', 'action', 'task.create', '‘Report’ added', ?)").run(at(0, 9), plan.planId);
  const block = blockOf(db, 'later');
  assert.deepEqual(explainBlock(db, at(0, 9), deps, block.id).placed, { at: plan.generatedAt, reason: 'task.changed', journal_id: 'j1' });
  // A plan no act caused: placed says its reason and no line.
  db.prepare("UPDATE journal SET plan_id = NULL WHERE id = 'j1'").run();
  assert.equal(explainBlock(db, at(0, 9), deps, block.id).placed.journal_id, null);
  // Twenty more plans (the block is kept where it is): the plan that placed it is no longer stored.
  for (let i = 1; i <= 20; i += 1) {
    db.prepare("INSERT INTO tasks (id, title, duration_minutes, min_chunk_minutes, created_at) VALUES (?, ?, 15, 15, 2)").run(`x${i}`, `Extra ${i}`);
    replan(db, 'task.changed', at(0, 9) + i * MIN, deps);
  }
  assert.equal(blockOf(db, 'later').id, block.id);
  assert.equal(explainBlock(db, at(0, 9, 30), deps, block.id).placed, null);
});

// ---------- taking the time a check found (P6 Task 8) ----------

const take = (db, deps, now, query, who) => takeTime(db, now, deps, query, who);
const lineOf = (db, id) => db.prepare('SELECT * FROM journal WHERE id = ?').get(id);

test('taking a free evening makes one event and moves nothing', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 120 }] });
  replan(db, 'test', at(0, 9), deps);
  replan(db, 'tick', at(0, 12), deps);
  const blocks = readPlan(db).blocks.map((b) => [b.id, b.start_ts, b.end_ts]);
  const asked = check(db, deps, at(0, 12), { span: 'tonight' });
  const { status, body } = take(db, deps, at(0, 12), { span: 'tonight' });
  assert.equal(status, 201);
  assert.deepEqual([body.ok, body.verdict, body.moved, body.late, body.forced], [true, 'yes', [], [], undefined]);
  assert.deepEqual([body.event.title, body.event.start_ts, body.event.end_ts], ['Time off', asked.span.from, asked.span.to]);
  assert.deepEqual(db.prepare('SELECT title, start_ts, end_ts, source_id, series_id FROM events').all(), [{ title: 'Time off', start_ts: at(0, 17), end_ts: at(0, 22), source_id: null, series_id: null }]);
  const line = lineOf(db, body.journal.id);
  assert.deepEqual([line.verb, line.summary, line.undoable, JSON.parse(line.reason)], ['time.off', 'Time off 5 PM–10 PM', 1, { verdict: 'yes', forced: false, late: [] }]);
  assert.deepEqual(body.schedule.blocks.map((b) => [b.id, b.start_ts, b.end_ts]), blocks, 'nothing moved');
});

test('an evening a flexible task was in: taken, and the task is named with where it went', () => {
  const { db, deps } = setup({ tasks: [{ id: 'paint', title: 'Paint', duration_minutes: 120, ...PERSONAL }] });
  replan(db, 'test', at(0, 12), deps);
  const asked = check(db, deps, at(0, 12), { span: 'tonight' });
  const { body } = take(db, deps, at(0, 12), { span: 'tonight' });
  assert.deepEqual([body.verdict, body.moved, body.moved_count, body.late, body.unplanned_minutes], [asked.verdict, asked.moved, asked.moved_count, asked.late, asked.unplanned_minutes]);
  assert.ok(body.schedule.blocks.filter((b) => b.task_id === 'paint').every((b) => b.start_ts >= at(1, 0)));
  assert.equal(lineOf(db, body.journal.id).plan_id, body.schedule.planId);
});

test('an evening a soft date needs is taken and the slip is said', () => {
  const { db, deps } = setup({ tasks: [{ id: 'paint', title: 'Paint', duration_minutes: 120, deadline_ts: at(0, 22), deadline_kind: 'soft', ...PERSONAL }] });
  replan(db, 'test', at(0, 12), deps);
  const { status, body } = take(db, deps, at(0, 12), { span: 'tonight' });
  assert.deepEqual([status, body.verdict, body.late.map((l) => l.task_id)], [201, 'yes_but', ['paint']]);
});

test('an evening a hard deadline needs: refused, nothing written, the 75 minutes that fit are offered', () => {
  const { db, deps, changes } = setup({ tasks: [{ id: 'tax', title: 'Tax return', duration_minutes: 225, deadline_ts: at(0, 22), deadline_kind: 'hard', ...PERSONAL }] });
  replan(db, 'test', at(0, 12), deps);
  const before = changes();
  const { status, body } = take(db, deps, at(0, 12), { span: 'tonight' });
  assert.deepEqual([status, body.ok, body.code, body.verdict], [200, false, 'not_feasible', 'no']);
  assert.deepEqual(body.largest, { from: at(0, 17), to: at(0, 18, 15), minutes: 75, exact: false });
  assert.equal(changes(), before, 'nothing written');
});

test('anyway: taken, and the plan reports the date as short', () => {
  const { db, deps } = setup({ tasks: [{ id: 'tax', title: 'Tax return', duration_minutes: 225, deadline_ts: at(0, 22), deadline_kind: 'hard', ...PERSONAL }] });
  replan(db, 'test', at(0, 12), deps);
  const { status, body } = take(db, deps, at(0, 12), { span: 'tonight', force: true });
  assert.deepEqual([status, body.verdict, body.forced], [201, 'no', true]);
  assert.ok(body.schedule.issues.some((i) => i.task_id === 'tax' && i.kind === 'hard_deadline_miss'));
  assert.deepEqual(JSON.parse(lineOf(db, body.journal.id).reason), { verdict: 'no', forced: true, late: ['tax'] });
});

test('taken twice is taken once', () => {
  const { db, deps } = setup({ tasks: [] });
  replan(db, 'test', at(0, 9), deps);
  const first = take(db, deps, at(0, 12), { span: 'tonight' });
  const again = take(db, deps, at(0, 12, 5), { span: 'tonight' });
  assert.deepEqual([again.status, again.body.ok, again.body.already, again.body.event.id], [200, true, true, first.body.event.id]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, 1);
});

test('an hour taken, then another hour asked for while in it: the time off is made longer, not doubled', () => {
  const { db, deps } = setup({ tasks: [] });
  replan(db, 'test', at(0, 9), deps);
  const first = take(db, deps, at(0, 12), { minutes: 60 });
  const second = take(db, deps, at(0, 12, 30), { minutes: 60 });
  assert.equal(second.status, 201);
  assert.equal(second.body.event.id, first.body.event.id);
  assert.deepEqual(db.prepare('SELECT id, start_ts, end_ts FROM events').all(), [{ id: first.body.event.id, start_ts: at(0, 12), end_ts: at(0, 13, 30) }]);
  assert.deepEqual([second.body.event.start_ts, second.body.event.end_ts], [at(0, 12), at(0, 13, 30)]);
  assert.equal(lineOf(db, second.body.journal.id).summary, 'Time off 12 PM–1:30 PM');
  // Taken back: the hour as it was first taken.
  undo(db, second.body.journal.id, at(0, 12, 31), { ...deps, actor: 'user' });
  assert.deepEqual(db.prepare('SELECT start_ts, end_ts FROM events').all(), [{ start_ts: at(0, 12), end_ts: at(0, 13) }]);
});

test('taking is asked as the check is; after_current and a force that is not true or false are refused', () => {
  const { db, deps } = setup({ tasks: [] });
  replan(db, 'test', at(0, 9), deps);
  assert.throws(() => take(db, deps, at(0, 12), { span: 'after_current', minutes: 60 }), (e) => e instanceof CheckError && e.fields.span === 'invalid');
  assert.throws(() => take(db, deps, at(0, 12), { span: 'tonight', force: 'yes' }), (e) => e instanceof CheckError && e.fields.force === 'invalid');
  assert.throws(() => take(db, deps, at(0, 12), { minutes: 20 }), (e) => e instanceof CheckError && e.fields.minutes === 'off step');
  const { body } = take(db, deps, at(0, 12), { minutes: 60, from: at(0, 13) }, { actor: 'integration:t1', captureId: 'c9' });
  assert.deepEqual([body.event.start_ts, body.event.end_ts], [at(0, 13), at(0, 14)]);
  assert.deepEqual([lineOf(db, body.journal.id).actor, lineOf(db, body.journal.id).capture_id], ['integration:t1', 'c9']);
});

test('tonight on a day with no hours after work is no evening, not an evening already over', () => {
  const none = (enabled) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled, start: '09:00', end: '17:00' }]));
  // Day shape off; work until 17:00 and no personal hours: at noon there is no evening to take.
  const { db, deps } = setup({ settings: { ...SETTINGS, workHours: none(true), personalHours: none(false) } });
  replan(db, 'test', at(0, 9), deps);
  assert.throws(() => check(db, deps, at(0, 12), { span: 'tonight' }), (e) => e instanceof CheckError && e.fields.span === 'none');
  // No hours at all that day: the same.
  const empty = setup({ settings: { ...SETTINGS, workHours: none(false), personalHours: none(false) } });
  replan(empty.db, 'test', at(0, 9), empty.deps);
  assert.throws(() => check(empty.db, empty.deps, at(0, 12), { span: 'tonight' }), (e) => e.fields.span === 'none');
  // After the last hour of a day that had an evening, it is over.
  const evening = setup();
  replan(evening.db, 'test', at(0, 9), evening.deps);
  assert.throws(() => check(evening.db, evening.deps, at(0, 23, 59), { span: 'tonight' }), (e) => e.fields.span === 'over');
});

test('explain an issue: the stored plan\'s own issue for the task, its reasons and options, and no plan made', () => {
  const { db, deps, changes } = setup({ tasks: [{ id: 'big', title: 'Big', duration_minutes: 600, deadline_ts: at(0, 12), deadline_kind: 'hard' }, { id: 'small', title: 'Small' }] });
  replan(db, 'test', at(0, 9), deps);
  const issue = readPlan(db).issues.find((i) => i.task_id === 'big');
  assert.equal(issue.kind, 'hard_deadline_miss');
  const before = changes();
  assert.deepEqual(explainIssue(db, at(0, 9, 30), deps, 'big'), { issue, reasons: issue.because, options: issue.options });
  assert.equal(explainIssue(db, at(0, 9, 30), deps, 'small'), null, 'the plan holds none for it');
  assert.equal(changes(), before, 'reading writes nothing');
  // A plan stored before issues had reasons and options reads with both empty.
  const plan = db.prepare('SELECT id, summary FROM plans ORDER BY created_at DESC, rowid DESC LIMIT 1').get();
  const summary = JSON.parse(plan.summary);
  db.prepare('UPDATE plans SET summary = ? WHERE id = ?').run(JSON.stringify({ ...summary, issues: [{ kind: 'no_room_in_horizon', task_id: 'small', shortfall_minutes: 60 }] }), plan.id);
  assert.deepEqual(explainIssue(db, at(0, 9, 30), deps, 'small'), { issue: { kind: 'no_room_in_horizon', task_id: 'small', shortfall_minutes: 60 }, reasons: [], options: [] });
});

test('Phase 10: "I\'m tired" changes the next recommendation; why names easy; the plan is the plan it was', () => {
  const { db, deps } = setup({ tasks: [{ id: 'design', title: 'Design', duration_minutes: 240, created_at: 1 }, { id: 'mail', title: 'Answer the mail', duration_minutes: 30, created_at: 2 }] });
  // Light by its size alone (energy.js lightOf: at most the small task's 30 minutes left, whatever the kind).
  replan(db, 'test', at(0, 9), deps);
  const plan = JSON.stringify(readPlan(db));
  const before = readToday(db, at(0, 9, 30), deps).next_action;
  assert.deepEqual([before.task_id, before.reason[0].term], ['design', 'planned_now']);
  setEnergy(db, at(0, 9, 30), 'low', { actor: 'user' }, { makeId: ids('e') });
  const after = readToday(db, at(0, 9, 30), deps).next_action;
  assert.deepEqual([after.task_id, after.reason[0].term, after.alternatives[0].task_id], ['mail', 'easy_now', 'design']);
  const why = explainRecommendation(db, at(0, 9, 30), deps);
  assert.equal(why.reasons[0].term, 'easy_now');
  const said = runIntent(db, 'why', { now: at(0, 9, 30), explain: (now) => explainRecommendation(db, now, deps) });
  assert.match(said.spoken, /^I recommended ‘Answer the mail’\. It is easy, for a tired day\. /);
  assert.equal(JSON.stringify(readPlan(db)), plan, 'nothing replanned');
  // Past the rollover the day is ordinary again, with nothing written.
  assert.equal(readToday(db, at(1, 9, 30), deps).next_action.reason[0].term === 'easy_now', false);
});

test('Phase 10: something easy: at most two light tasks doable now in the tie order; at home in own time; nothing, and until when it is free', () => {
  const tasks = [{ id: 'plants', title: 'Water the plants', category: 'personal', duration_minutes: 15, min_chunk_minutes: 15, created_at: 1 },
    { id: 'invoice', title: 'Pay the invoice', category: 'personal', duration_minutes: 20, min_chunk_minutes: 15, created_at: 2 },
    { id: 'call', title: 'Call the bank', category: 'personal', duration_minutes: 25, min_chunk_minutes: 15, created_at: 3 },
    { id: 'guitar', title: 'Guitar', category: 'personal', duration_minutes: 90, created_at: 0 },
    { id: 'design', title: 'Design', duration_minutes: 20, created_at: 0 }];
  const { db, deps, changes } = setup({ tasks });
  replan(db, 'test', at(0, 18), deps);
  const before = changes();
  const evening = readEasy(db, at(0, 18, 5), deps);
  assert.equal(evening.tasks.length, 2, 'at most two');
  assert.ok(evening.tasks.every((t) => ['plants', 'invoice', 'call'].includes(t.id)), JSON.stringify(evening.tasks));
  assert.deepEqual(Object.keys(evening.tasks[0]).sort(), ['id', 'minutes', 'title']);
  assert.deepEqual([evening.home, evening.free_until], [null, null], 'nothing kept up at home: no line');
  db.prepare("INSERT INTO upkeep_items (id, name, every_days, max_days, minutes, created_at, updated_at) VALUES ('u1', 'Trash', 3, 5, 5, 1, 1)").run();
  const written = changes();
  assert.equal(readEasy(db, at(0, 18, 5), deps).home, 'At home: trash, about 5 minutes.');
  // In work hours a personal task is not offered, nor the line at home; only light work.
  const work = readEasy(db, at(0, 10), deps);
  assert.deepEqual([work.tasks.map((t) => t.id), work.home], [['design'], null]);
  // Nothing light, in own time: nothing, and until when the time is free.
  const { db: none, deps: d2 } = setup({ tasks: [{ id: 'guitar', title: 'Guitar', category: 'personal', duration_minutes: 90, created_at: 0 }] });
  replan(none, 'test', at(0, 18), d2);
  const empty = readEasy(none, at(0, 21, 15), d2);
  assert.deepEqual(empty.tasks, [], 'ninety minutes of guitar is not light');
  assert.equal(typeof empty.free_until, 'number', JSON.stringify(empty));
  assert.equal(changes(), written, 'reading writes nothing');
  assert.equal(written, before + 1);
});

test('Phase 10: Today carries what is due at home (null with no item) and how the day feels; the brief reads them', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  replan(db, 'test', at(0, 9), deps);
  const plain = readToday(db, at(0, 9, 30), deps);
  assert.deepEqual([plain.upkeep, plain.energy], [null, { low: false, since: null, until: null }]);
  db.prepare("INSERT INTO upkeep_items (id, name, every_days, max_days, minutes, created_at, updated_at) VALUES ('u1', 'Trash', 3, 5, 5, 1, 1)").run();
  setEnergy(db, at(0, 9), 'low', { actor: 'user' }, { makeId: ids('e') });
  const today = readToday(db, at(0, 9, 30), deps);
  assert.deepEqual(today.upkeep.session, [{ id: 'u1', name: 'Trash', minutes: 5 }]);
  assert.deepEqual(today.energy, { low: true, since: at(0, 9), until: at(1, 4) });
  assert.deepEqual(readBriefingFacts(db, at(0, 9, 30), deps).upkeep, today.upkeep);
});

// ---------- Phase 11, Task 4: the margin in force, and why ----------

/** The project ‘Garden shed’ and its dated task ‘Build the deck’: three hours, due by `due`. */
function shed(due, more = []) {
  const s = setup({ tasks: [{ id: 'deck', title: 'Build the deck', duration_minutes: 180, deadline_ts: due, deadline_kind: 'hard' }, ...more] });
  s.db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p1', 'Garden shed', 1)").run();
  s.db.prepare("UPDATE tasks SET project_id = 'p1' WHERE id = 'deck'").run();
  return s;
}
/** A learned row for the shed, as the day's working-out stores it. */
const learn = (db, percent, changedAt = at(0, 4, 1)) => db.prepare(`INSERT INTO learned (scope, key, percent, observed, median_x100, previous, changed_at, since, updated_at)
  VALUES ('project', 'p1', ?, 6, 210, 25, ?, 0, ?)`).run(percent, changedAt, changedAt);
const SAID_100 = 'Flow allows 100% more time here: when this was set on Monday 7 January, the last 6 finished tasks in ‘Garden shed’ had taken about 2.1 times their estimates.';

test('S-08: after five overruns in a project, the next morning its dated task says an earlier start, with the sentence of why; the day before it did not', () => {
  const { db, deps } = shed(at(2, 12));
  replan(db, 'test', at(0, 8), deps);
  const session = { ...deps, actor: 'user' };
  for (let i = 0; i < 5; i++) {
    db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_kind, project_id, created_at) VALUES (?, ?, 'medium', 'todo', 'work', 60, 15, 'soft', 'p1', 1)`).run(`f${i}`, `Fence post ${i}`);
    startSession(db, at(0, 9) + i * 100 * MIN, session, { taskId: `f${i}`, minutes: 105, force: true });
    changeSession(db, at(0, 9) + (i * 100 + 96) * MIN, session, 'complete');
  }
  learnIfDue(db, at(0, 20), session);
  const evening = readToday(db, at(0, 20), deps).obligations.find((o) => o.id === 'deck');
  assert.deepEqual([evening.margin_percent, evening.margin_learned, evening.recommended_start], [25, undefined, at(1, 16, 15)], 'finished today, learned from tomorrow');
  learnIfDue(db, at(1, 4, 1), session);
  const morning = readToday(db, at(1, 8), deps).obligations.find((o) => o.id === 'deck');
  assert.equal(morning.margin_percent, 50);
  assert.equal(morning.recommended_start, at(1, 15, 30), 'ninety minutes before Wednesday 09:00');
  assert.equal(morning.latest_start, evening.latest_start, 'the latest start is not moved');
  assert.deepEqual(morning.margin_learned, { scope: 'project', key: 'p1', name: 'Garden shed', percent: 50, observed: 5, median_x100: 160, changed_at: at(1, 4, 1),
    said: 'Flow allows 50% more time here: when this was set on Tuesday 8 January, the last 5 finished tasks in ‘Garden shed’ had taken about 1.6 times their estimates.',
    short: 'Earlier because work in ‘Garden shed’ has run about 1.6 times over.' });
  assert.deepEqual(readObligations(db, at(1, 8), deps).obligations.find((o) => o.id === 'deck').margin_learned, morning.margin_learned, 'the list says the same');
});

test('review H2: a learned margin that does not fit, and so moves no start, is not said; the row says the margin it used', () => {
  // Tuesday 08:00, the deck due at noon with three hours left: neither 25% nor 100% fits before 12:00,
  // so both start at 09:00, the first moment it can be worked on.
  const { db, deps } = shed(at(1, 12));
  replan(db, 'test', at(1, 4), deps);
  learn(db, 100);
  for (const [now, start] of [[at(1, 8), at(1, 9)], [at(1, 9, 5), at(1, 9, 5)]]) {
    const today = readToday(db, now, deps);
    const o = today.obligations.find((x) => x.id === 'deck');
    assert.deepEqual([o.margin_percent, o.margin_minutes, o.margin_learned, o.recommended_start], [25, 45, undefined, start]);
    assert.ok(!today.next_action.reason?.some((r) => r.term === 'learned_margin'), JSON.stringify(today.next_action.reason));
    assert.equal(readObligations(db, now, deps).obligations.find((x) => x.id === 'deck').margin_learned, undefined);
  }
});

test('the stated margin raised above the learned one: the stated one is used and no learned sentence is said', () => {
  const { db, deps } = shed(at(2, 12));
  replan(db, 'test', at(0, 8), deps);
  learn(db, 50);
  writeProfile(db, { values: { 'obligation.margin_percent': 75 } }, { now: at(0, 7) });
  const o = readToday(db, at(1, 8), deps).obligations.find((x) => x.id === 'deck');
  assert.deepEqual([o.margin_percent, o.margin_learned, o.recommended_start], [75, undefined, at(1, 14, 45)]);
  writeProfile(db, { values: { 'obligation.margin_percent': 25, 'learning.enabled': false } }, { now: at(0, 7) });
  const off = readToday(db, at(1, 8), deps).obligations.find((x) => x.id === 'deck');
  assert.deepEqual([off.margin_percent, off.margin_learned, off.recommended_start], [25, undefined, at(1, 16, 15)], 'switched off: as stated');
});

test('why names what was learned, from the stored row, as its last sentence', () => {
  const { db, deps } = shed(at(1, 12));
  replan(db, 'test', at(0, 9), deps);
  // The deck's block was 09:00 to 12:00 and nothing was reported: at 14:30 it is owed with 100, not with 25.
  assert.equal(readToday(db, at(0, 14, 30), deps).obligations[0].state, 'protected');
  learn(db, 100);
  const today = readToday(db, at(0, 14, 30), deps);
  // Three hours of margin no longer fit before Tuesday 09:00 from 14:30: the first workable moment, now.
  assert.deepEqual([today.obligations[0].state, today.obligations[0].recommended_start], ['due_to_start', at(0, 14, 30)]);
  assert.deepEqual(today.next_action.reason.map((r) => r.term), ['past_recommended_start', 'learned_margin', 'deadline']);
  assert.deepEqual(today.next_action.reason[1], { term: 'learned_margin', scope: 'project', name: 'Garden shed', percent: 100, said: SAID_100 });
  const why = explainRecommendation(db, at(0, 14, 30), deps);
  assert.deepEqual(why.reasons, today.next_action.reason);
  const said = runIntent(db, 'why', { now: at(0, 14, 30), explain: (now) => explainRecommendation(db, now, deps) });
  assert.ok(said.spoken.startsWith('I recommended ‘Build the deck’. It should have been started by 2:30 PM. It is due tomorrow at 12 PM.'), said.spoken);
  assert.ok(said.spoken.endsWith(SAID_100), said.spoken);
  // The row stays true when the project is renamed later: the name is read, the evidence stored.
  assert.equal(today.obligations[0].margin_learned.changed_at, at(0, 4, 1));
});

test('free until ends at the earlier start', () => {
  // The deck as an evening job (personal, 18:00 to 22:00), due Tuesday 22:00, and no plan yet: free
  // on Monday evening until work on Tuesday; with 100, until 20:00 that evening.
  const { db, deps } = shed(at(1, 22));
  db.prepare("UPDATE tasks SET category = 'personal' WHERE id = 'deck'").run();
  const before = readToday(db, at(0, 18, 30), deps).freedom;
  learn(db, 100);
  const after = readToday(db, at(0, 18, 30), deps).freedom;
  assert.deepEqual([before.free, before.until, after.free, after.until], [true, at(1, 9), true, at(0, 20)]);
  assert.deepEqual([after.because.kind, after.because.id], ['obligation', 'deck']);
});

test('tired, with a dated task past its learned start: it keeps its place (Decision 25)', () => {
  const { db, deps } = shed(at(1, 12), [{ id: 'mail', title: 'Answer the mail', duration_minutes: 15, min_chunk_minutes: 15, created_at: 2 }]);
  replan(db, 'test', at(0, 9), deps);
  learn(db, 100);
  setEnergy(db, at(0, 14), 'low', { actor: 'user' }, { makeId: ids('e') });
  const n = readToday(db, at(0, 14, 30), deps).next_action;
  assert.deepEqual([n.task_id, n.reason.map((r) => r.term)], ['deck', ['past_recommended_start', 'learned_margin', 'deadline']]);
});

test('review H1: the morning a margin rises with six dated tasks, at most two start nudges sound in the first hour', (t) => {
  const dated = [0, 1, 2, 3, 4, 5].map((i) => ({ id: `d${i}`, title: `Panel ${i}`, duration_minutes: 45 + 15 * (i % 3), deadline_ts: at(2, 12 + i), deadline_kind: 'hard' }));
  const { db, deps } = shed(at(4, 12), dated);
  db.prepare("UPDATE tasks SET project_id = 'p1'").run();
  replan(db, 'test', at(1, 4), deps);
  // The tasks a start row is wanted for at some pass of the hour, with and without the margin.
  const starts = () => {
    const subjects = new Set();
    for (let when = at(1, 9); when < at(1, 10); when += 15 * MIN) for (const w of wantedAt(db, when, deps).wanted) if (w.kind === 'start') subjects.add(w.subject?.id ?? JSON.stringify(w));
    return subjects.size;
  };
  const before = starts();
  learn(db, 200, at(1, 4, 1));
  const wanted = starts();
  for (let when = at(1, 9); when < at(1, 10); when += 15 * MIN) pass(db, when, deps);
  const sounded = db.prepare("SELECT COUNT(*) AS n FROM nudges WHERE kind = 'start' AND sent_at >= ? AND sent_at < ?").get(at(1, 9), at(1, 10)).n;
  assert.ok(wanted > before && wanted > 2, `${wanted} start rows wanted with the margin, ${before} without`);
  assert.ok(sounded <= 2, `${sounded} start nudges sounded in the first hour`);
  t.diagnostic(`start rows wanted in the hour: ${wanted} with the margin, ${before} without; sounded: ${sounded}`);
});

// ---------- Phase 11, Task 8: the brief's learned line, and the week's facts ----------

test('the morning of a change says it; the day after it is gone; a Forget or the switch off says nothing', () => {
  const { db, deps } = shed(at(2, 12));
  replan(db, 'test', at(1, 4), deps);
  learn(db, 50, at(1, 4, 1));
  const morning = readBriefing(db, at(1, 8), deps, 'morning');
  assert.deepEqual(morning.lines.find((l) => l.term === 'learned'), { term: 'learned', changes: [{ scope: 'project', key: 'p1', name: 'Garden shed', from: 25, to: 50 }] });
  assert.ok(morning.spoken.includes('From today Flow allows more time before a date for ‘Garden shed’.'), morning.spoken);
  assert.equal(readBriefing(db, at(2, 8), deps, 'morning').lines.some((l) => l.term === 'learned'), false, 'the day after');
  writeProfile(db, { values: { 'learning.enabled': false } }, { now: at(1, 5) });
  assert.equal(readBriefing(db, at(1, 8), deps, 'morning').lines.some((l) => l.term === 'learned'), false, 'switched off');
});

test('the week reads the 168 hours ending now: done, focus, dates, projects, home, learned, and today\'s caution', () => {
  const { db, deps } = shed(at(9, 12));
  const now = at(8, 18);
  const from = now - 7 * 24 * H;
  const done = db.prepare("INSERT INTO tasks (id, title, status, category, duration_minutes, min_chunk_minutes, project_id, completed_at, deadline_ts, deadline_kind, created_at) VALUES (?, ?, 'done', 'work', 60, 15, ?, ?, ?, 'hard', 1)");
  done.run('d1', 'Joists', 'p1', now - H, now - 30 * MIN);
  done.run('d2', 'Rails', 'p1', from + MIN, null);
  done.run('d3', 'Steps', null, from, null);
  db.prepare("INSERT INTO focus_sessions (id, task_id, state, ended_how, started_at, planned_end, until, ended_at, settled_at, active_ms, counted_minutes, created_at) VALUES ('f1', 'd1', 'ended', 'done', ?, ?, ?, ?, ?, ?, 90, ?), ('f2', 'd2', 'ended', 'abandoned', ?, ?, ?, ?, ?, ?, 0, ?)")
    .run(now - 3 * H, now - H, now - H, now - H, now - H, 90 * MIN, now - 3 * H, now - 5 * H, now - 4 * H, now - 4 * H, now - 4 * H, now - 4 * H, 60 * MIN, now - 5 * H);
  db.prepare("INSERT INTO projects (id, name, created_at, status, status_at) VALUES ('p2', 'Porch', 1, 'done', ?)").run(now - DAY_MS);
  db.prepare("INSERT INTO upkeep_items (id, name, every_days, max_days, minutes, created_at, updated_at, last_done_at) VALUES ('u1', 'Trash', 3, 5, 5, 1, 1, ?), ('u2', 'Gutters', 30, 60, 30, 1, 1, ?)").run(now - DAY_MS, from - MIN);
  learn(db, 50, now - 2 * DAY_MS);
  replan(db, 'test', now - H, deps);
  const week = readBriefing(db, now, deps, 'week');
  assert.deepEqual([week.kind, week.from, week.to], ['week', from, now]);
  assert.deepEqual(week.lines.map((l) => [l.term, l.count ?? l.minutes ?? null]), [['week_done', 2], ['week_focus', 90], ['week_dates', 1], ['week_projects', null], ['week_home', 1], ['week_learned', null]]);
  assert.equal(week.lines[0].said, 'In the last seven days: 2 tasks done, 2 of them in ‘Garden shed’.');
  assert.equal(week.lines.at(-1).said, 'Flow now allows more time before a date for ‘Garden shed’.');
  // Nothing is written by reading it.
  const count = db.prepare('SELECT total_changes() AS n').get().n;
  readBriefing(db, now, deps, 'week');
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, count);
});

// ---------- Phase 12a: where the next commitment is, and its way ----------

const placed = (db, id, start, location, fields = {}) => db.prepare(`INSERT INTO events (id, title, start_ts, end_ts, created_at, location, travel_set, travel_before_minutes, travel_after_minutes, transparent)
  VALUES (@id, @title, @start, @end, 1, @location, @travel_set, @before, @after, @transparent)`).run({ id, title: 'Dentist', start, end: start + H, location, travel_set: 0, before: 0, after: 0, transparent: 0, ...fields });
const rememberPlace = (db, key, label, before, after) => db.prepare('INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)').run(key, label, before, after);

test('the next commitment says its way and where it came from; unknown says so; an online meeting says neither', () => {
  const { db, deps } = setup();
  rememberPlace(db, 'greenway dental', 'Greenway Dental', 40, 30);
  placed(db, 'd', at(0, 15), 'Greenway Dental');
  replan(db, 'test', at(0, 9), deps);
  assert.deepEqual(readToday(db, at(0, 9), deps).next_commitment, { type: 'event', id: 'd', title: 'Dentist', start_ts: at(0, 15), leave_at: at(0, 14, 20),
    location: 'Greenway Dental', way: { minutes: 40, from: 'place', label: 'Greenway Dental' } });
  // Typed on the event: its own.
  db.prepare("UPDATE events SET travel_set = 1, travel_before_minutes = 25 WHERE id = 'd'").run();
  assert.deepEqual(readToday(db, at(0, 9), deps).next_commitment.way, { minutes: 25, from: 'own', label: 'Greenway Dental' });
  // A place with no number: no minutes, and it says the way is not known.
  db.prepare("UPDATE events SET travel_set = 0, travel_before_minutes = 0, location = 'Riverside Physio' WHERE id = 'd'").run();
  const unknown = readToday(db, at(0, 9), deps).next_commitment;
  assert.deepEqual([unknown.location, unknown.way, unknown.way_unknown, unknown.leave_at], ['Riverside Physio', { minutes: 0, from: null, label: null }, true, at(0, 15)]);
  // Stated as none: known, nothing to add.
  db.prepare("UPDATE events SET travel_set = 1 WHERE id = 'd'").run();
  assert.equal(readToday(db, at(0, 9), deps).next_commitment.way_unknown, undefined);
  // Online: neither a location nor a hint.
  db.prepare("UPDATE events SET travel_set = 0, location = 'https://meet.example/abc' WHERE id = 'd'").run();
  const online = readToday(db, at(0, 9), deps).next_commitment;
  assert.deepEqual([online.location, online.way_unknown, online.way], [undefined, undefined, { minutes: 0, from: null, label: null }]);
  // Switched off: the text is not shown and nothing is hinted.
  db.prepare("UPDATE events SET location = 'Riverside Physio' WHERE id = 'd'").run();
  writeProfile(db, { values: { 'places.enabled': false } }, { now: 1 });
  const off = readToday(db, at(0, 9), deps).next_commitment;
  assert.deepEqual([off.location, off.way_unknown], [undefined, undefined]);
});

test('an event not attended has no way and no hint', () => {
  const { db, deps } = setup();
  rememberPlace(db, 'greenway dental', 'Greenway Dental', 40, 30);
  placed(db, 'free', at(0, 13), 'Riverside Physio', { transparent: 1 });
  placed(db, 'd', at(0, 15), 'Greenway Dental', { transparent: 1 });
  replan(db, 'test', at(0, 9), deps);
  assert.equal(readToday(db, at(0, 9), deps).next_commitment, null);
  assert.deepEqual(planInput(db, at(0, 9), deps).busy.filter((b) => b.type === 'travel'), []);
  placed(db, 'next', at(0, 16), 'Riverside Physio');
  const next = readToday(db, at(0, 9), deps).next_commitment;
  assert.deepEqual([next.id, next.way_unknown], ['next', true]);
});
