process.env.TZ = 'UTC';
// Unit: Today, the obligations and the check read from a real schema in memory, in the scenarios an
// independent review found untrue (S1–S11): work Mon–Fri 09:00–17:00, personal daily 18:00–22:00,
// Monday 7 January 2030, day shape off unless said.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, planInput, changeDays } from '../../src/scheduler.js';
import { planSchedule } from '../../src/plan.js';
import { applyHours, addDayWindow, removeDayWindow } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { readPlan } from '../../src/plan-store.js';
import { readToday, readObligations } from '../../src/today.js';
import { runIntent } from '../../src/intents.js';
import { ids } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const MONDAY = Date.UTC(2030, 0, 7);
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;
const hours = (days, start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: days.includes(d), start, end }]));
const SETTINGS = { horizonDays: 7, workHours: hours(['mon', 'tue', 'wed', 'thu', 'fri'], '09:00', '17:00'), personalHours: hours(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], '18:00', '22:00') };

/** A database with the usual week, day shape off unless `shape`; `add(task)` inserts a task (60 min, chunk 30, work, medium). */
export function setup({ tasks = [], shape = false, settings = SETTINGS } = {}) {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: shape } }, { now: 0 });
  const write = ids('w');
  applyHours(db, 'work', settings.workHours, { now: 0, makeId: write });
  applyHours(db, 'personal', settings.personalHours, { now: 0, makeId: write });
  const insert = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, earliest_start_ts, created_at)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @deadline_kind, @earliest_start_ts, @created_at)`);
  const add = (t) => insert.run({ title: t.id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, deadline_kind: 'soft', earliest_start_ts: null, created_at: 1, ...t });
  tasks.forEach(add);
  const deps = { getSettings: () => settings, refreshSeries: () => {}, makeId: ids('id'), emit: () => {} };
  return { db, deps, add };
}
const placed = (db) => readPlan(db).blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]);

test('S7: a soft date with no room in the horizon is short, not protected', () => {
  const { db, deps } = setup({
    settings: { ...SETTINGS, horizonDays: 2 },
    tasks: [{ id: 'big', title: 'Asap big', priority: 'asap', duration_minutes: 960 }, { id: 'soft', title: 'Soft one', deadline_ts: at(1, 12) }],
  });
  replan(db, 'test', at(0, 9), deps);
  assert.ok(!placed(db).some(([id]) => id === 'soft'), 'nothing of it is placed');
  const o = readObligations(db, at(0, 9), deps).obligations.find((x) => x.id === 'soft');
  assert.deepEqual([o.state, o.short_minutes, o.planned_start], ['at_risk', 60, null]);
  assert.notEqual(readToday(db, at(0, 9), deps).obligations.find((x) => x.id === 'soft')?.state, 'protected');
});

test('a date missed by less than a minute is short by one minute, never zero', () => {
  // Due 11:14:40 (a date said as "in an hour"), one hour from 10:15: the block ends at 11:15, the
  // plan's issue rounds the 20 seconds to 0.
  const { db, deps } = setup({ tasks: [{ id: 'r', title: 'Report', deadline_ts: at(0, 11, 14) + 40 * 1000, deadline_kind: 'hard' }] });
  replan(db, 'test', at(0, 10, 15), deps);
  assert.equal(readPlan(db).issues[0].shortfall_minutes, 0);
  const today = readToday(db, at(0, 10, 15), deps);
  assert.deepEqual(today.obligations.map((o) => [o.id, o.short_minutes]), [['r', 1]]);
  assert.deepEqual(today.freedom.caution.map((c) => c.short_minutes), [1]);
});

/** What Flow says to "what should I do now" at `now`. */
const spoken = (db, deps, now) => runIntent(db, 'next_action', { now, today: (t) => readToday(db, t, deps) }).spoken;

test('S1: a block running now with less than its minimum block left is still the next action', () => {
  // Four hours in blocks of at least two, from 15:00: the block 15:00–17:00, then tomorrow.
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 240, min_chunk_minutes: 120, earliest_start_ts: at(0, 15) }] });
  replan(db, 'test', at(0, 9), deps);
  assert.deepEqual(placed(db)[0], ['report', at(0, 15), at(0, 17)]);
  const today = readToday(db, at(0, 15, 30), deps);
  assert.equal(today.current.id, 'report');
  assert.deepEqual([today.next_action.kind, today.next_action.task_id, today.next_action.until, today.next_action.reason[0].term], ['task', 'report', at(0, 17), 'planned_now']);
  assert.match(spoken(db, deps, at(0, 15, 30)), /^Keep going on ‘Report’/);
  assert.doesNotMatch(spoken(db, deps, at(0, 15, 30)), /no work is planned|Start/);
  // At the block's first minute it is started, not kept going.
  assert.match(spoken(db, deps, at(0, 15)), /^Start ‘Report’ now/);
});

test('S1: a block running now for a task whose date has passed is still the next action', () => {
  for (const deadline_kind of ['hard', 'soft']) {
    const { db, deps } = setup({ tasks: [{ id: 'late', title: 'Late', duration_minutes: 60, earliest_start_ts: at(0, 15), deadline_ts: at(0, 15, 15), deadline_kind }] });
    replan(db, 'test', at(0, 9), deps);
    assert.deepEqual(placed(db)[0], ['late', at(0, 15), at(0, 16)]);
    const today = readToday(db, at(0, 15, 30), deps);
    assert.deepEqual([today.next_action.kind, today.next_action.task_id], ['task', 'late'], deadline_kind);
    assert.match(spoken(db, deps, at(0, 15, 30)), /^Keep going on ‘Late’/);
  }
});

test('S8: in working hours with nothing to do now, the answer lasts until the next planned block and names it', () => {
  const { db, deps } = setup({ tasks: [{ id: 'review', title: 'Review', earliest_start_ts: at(0, 11) }] });
  replan(db, 'test', at(0, 9), deps);
  assert.deepEqual(placed(db), [['review', at(0, 11), at(0, 12)]]);
  const today = readToday(db, at(0, 9, 30), deps);
  assert.deepEqual([today.next_action.kind, today.next_action.until], ['idle', at(0, 11)]);
  assert.deepEqual(today.next_action.reason.map((r) => r.term), ['work_hours', 'planned_next']);
  assert.deepEqual(today.next_block, { block_id: readPlan(db).blocks[0].id, task_id: 'review', title: 'Review', start_ts: at(0, 11), end_ts: at(0, 12) });
  assert.equal(spoken(db, deps, at(0, 9, 30)), 'These are working hours. Nothing is planned until ‘Review’ at 11 AM.');
  // Done, nothing planned later today: until the window ends, said as before.
  db.prepare("UPDATE tasks SET status = 'done'").run();
  assert.equal(readToday(db, at(0, 12, 30), deps).next_block, null);
  assert.equal(spoken(db, deps, at(0, 12, 30)), 'These are working hours until 5 PM, and no work is planned.');
});

/** The recommendation every five minutes from `from` to `to`: [[minute, 'kind id']]. */
const stepped = (db, deps, from, to) => {
  const out = [];
  for (let t = from; t <= to; t += 5 * MIN) {
    const n = readToday(db, t, deps).next_action;
    out.push([t, `${n.kind} ${n.task_id ?? ''}`.trim()]);
  }
  return out;
};

test('S9: a hard date behind comes before a soft one, and the answer does not flip at the quarter hours', () => {
  const { db, deps } = setup({ tasks: [
    { id: 'tidy', title: 'Tidy notes', duration_minutes: 30, deadline_ts: at(0, 11), earliest_start_ts: at(0, 10, 30) },
    { id: 'report', title: 'Report', duration_minutes: 240, deadline_ts: at(0, 13), deadline_kind: 'hard', earliest_start_ts: at(0, 10) },
  ] });
  replan(db, 'test', at(0, 9), deps);
  assert.deepEqual(placed(db), [['report', at(0, 10), at(0, 14)], ['tidy', at(0, 14), at(0, 14, 30)]]);
  for (const [h, m] of [[10, 29], [10, 30], [10, 45], [11, 0]]) {
    const n = readToday(db, at(0, h, m), deps).next_action;
    assert.deepEqual([n.kind, n.task_id], ['task', 'report'], `${h}:${m}`);
  }
  assert.doesNotMatch(spoken(db, deps, at(0, 10, 30)), /Tidy notes’ now/);
  // From 10:00 to 14:00 one answer, Report.
  assert.deepEqual([...new Set(stepped(db, deps, at(0, 10), at(0, 13, 55)).map(([, k]) => k))], ['task report']);
});

test('S11: with a hard date behind, never "no work is planned", and the answer stays on it', () => {
  const { db, deps, add } = setup({ tasks: [
    { id: 'explore', title: 'Explore', duration_minutes: 30, deadline_ts: at(5, 15), earliest_start_ts: at(4, 15, 30) },
    { id: 'hours', title: 'Set hours', duration_minutes: 30, deadline_ts: at(6, 15), earliest_start_ts: at(4, 16) },
  ] });
  replan(db, 'test', at(4, 15), deps);
  add({ id: 'report', title: 'Report', duration_minutes: 180, deadline_ts: at(5, 21), deadline_kind: 'hard' });
  replan(db, 'test', at(4, 15, 17), deps);
  assert.equal(readObligations(db, at(4, 15, 18), deps).obligations.find((o) => o.id === 'report').state, 'behind');
  const steps = stepped(db, deps, at(4, 15, 18), at(4, 16, 55));
  assert.deepEqual([...new Set(steps.map(([, k]) => k))], ['task report'], JSON.stringify(steps));
  for (const t of [at(4, 15, 18), at(4, 16), at(4, 16, 30)]) assert.doesNotMatch(spoken(db, deps, t), /no work is planned|Start ‘Explore’/);
});

test('S6: free time ends at the next planned block of a dated task; a block of an undated one is said as flexible', () => {
  const { db, deps } = setup({ tasks: [
    { id: 'guitar', title: 'Guitar', category: 'personal', earliest_start_ts: at(0, 20) },
    { id: 'tax', title: 'Tax', category: 'personal', deadline_ts: at(2, 22), deadline_kind: 'hard', earliest_start_ts: at(0, 20, 30) },
  ] });
  replan(db, 'test', at(0, 17, 30), deps);
  const tax = placed(db).find(([id]) => id === 'tax');
  assert.ok(tax[1] >= at(0, 20) && tax[2] <= at(0, 22), 'both tonight');
  const { freedom, next_action: next } = readToday(db, at(0, 18, 30), deps);
  assert.deepEqual([freedom.free, freedom.until, freedom.because.kind, freedom.because.id], [true, tax[1], 'planned', 'tax']);
  assert.equal(freedom.flexible_minutes_today, 60);
  assert.equal(next.until, tax[1]);
  const words = runIntent(db, 'freedom', { now: at(0, 18, 30), today: (t) => readToday(db, t, deps) }).spoken;
  assert.match(words, /until 8(:30)? PM, when ‘Tax’ is planned/);
  assert.doesNotMatch(words, /tomorrow/);
});

test('S3: a block of the plan running now is never free time, pinned or not, for a date or not', () => {
  for (const fields of [{}, { deadline_ts: at(1, 22), deadline_kind: 'hard' }]) {
    const { db, deps } = setup({ tasks: [{ id: 'paint', title: 'Paint', category: 'personal', earliest_start_ts: at(0, 19), ...fields }] });
    replan(db, 'test', at(0, 17, 30), deps);
    for (const locked of [0, 1]) {
      db.prepare('UPDATE schedule_blocks SET locked = ?').run(locked);
      const { freedom, next_action: next } = readToday(db, at(0, 19, 20), deps);
      assert.deepEqual([freedom.free, freedom.because.kind, freedom.because.id, freedom.because.at], [false, 'block', 'paint', at(0, 20)], JSON.stringify(fields));
      assert.deepEqual([next.kind, next.task_id], ['task', 'paint']);
    }
  }
});

test('S4: a latest start said is one the planner makes the date from; what it could not check is said as an estimate', () => {
  // With day shape on, a day's work in sessions with breaks due Friday at five, and thirty hard dates of
  // two hours each: more starts than a reading checks.
  const tasks = [{ id: 'long', title: 'Long', duration_minutes: 480, deadline_ts: at(4, 17), deadline_kind: 'hard' },
    ...Array.from({ length: 30 }, (_, i) => ({ id: `h${String(i).padStart(2, '0')}`, title: `Hard ${i}`, duration_minutes: 120, deadline_ts: at(7 + Math.floor(i / 6), 10 + (i % 6)), deadline_kind: 'hard' }))];
  const { db, deps } = setup({ settings: { ...SETTINGS, horizonDays: 14 }, tasks, shape: true });
  replan(db, 'test', at(0, 8), deps);
  const list = readObligations(db, at(0, 8), deps).obligations;
  const today = readToday(db, at(0, 8), deps);
  const input = planInput(db, at(0, 8), deps);
  const plan = readPlan(db);
  for (const o of list.filter((x) => x.latest_start !== null && !x.estimated)) {
    // Not started before its latest start, alone, the planner still makes the date.
    const task = input.tasks.find((t) => t.id === o.id);
    const from = planSchedule({ ...input, now: o.latest_start, tasks: [task], previous: plan.blocks.filter((b) => b.task_id !== o.id || b.start_ts >= o.latest_start), options: false, makeId: ids('x') });
    const met = from.blocks.filter((b) => b.end_ts <= o.deadline_ts).reduce((sum, b) => sum + b.end_ts - b.start_ts, 0);
    assert.ok(met >= task.duration_minutes * MIN, `${o.id} from ${new Date(o.latest_start).toISOString()}`);
  }
  // Today confirms the first row it shows with the whole plan and says the rest as estimates; the
  // list confirms the first eight; the long tail is "about".
  assert.deepEqual(today.obligations.map((o) => [o.id, o.estimated ?? false]), [['long', false], ['h00', true], ['h01', true]]);
  assert.deepEqual(list.filter((o) => !o.estimated).map((o) => o.id), ['long', 'h00', 'h01', 'h02', 'h03', 'h04', 'h05', 'h06']);
  // The voice names the first three of the list: each checked, none "about".
  assert.doesNotMatch(runIntent(db, 'obligations', { now: at(0, 8), obligations: (t) => readObligations(db, t, deps) }).spoken, /about/);
});

test('S5: extra hours taken from an option and taken away again: the plan the option promised, then the plan before', () => {
  // Nine hours due Monday at 18:00 with eight hours of work: an hour after work is offered.
  const { db, deps } = setup({ tasks: [{ id: 'audit', title: 'Audit', duration_minutes: 540, deadline_ts: at(0, 18), deadline_kind: 'hard' }, { id: 'read', title: 'Reading', duration_minutes: 240, min_chunk_minutes: 60 }] });
  replan(db, 'test', at(0, 9), deps);
  const before = readPlan(db);
  const option = before.issues.find((i) => i.task_id === 'audit').options.find((o) => o.action === 'add_window');
  assert.deepEqual(option, { action: 'add_window', day: '2030-01-07', start_minute: 1020, end_minute: 1080, area: 'work', minutes: 60 });
  // What the option was tried with: the stored plan, the window, the next replan.
  const input = planInput(db, at(0, 9), deps);
  const promised = planSchedule({ ...input, windows: [...input.windows, { start_ts: at(0, 17), end_ts: at(0, 18), area: 'work', discretionary: false }], options: false, makeId: ids('p') });
  // Taken as POST /api/day/:day/windows takes it (routes/day.js).
  const at9 = at(0, 9);
  changeDays(db, at9, deps, () => addDayWindow(db, option.day, { start_minute: 1020, end_minute: 1080, area: 'work', source: 'option' }, { id: 'w1', now: at9 }), { release: false, remember: 'day_window_plan:w1' });
  const where = (blocks) => blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]).sort();
  assert.deepEqual(where(readPlan(db).blocks), where(promised.blocks), 'the plan the option promised');
  assert.equal(readPlan(db).issues.length, 0);
  // A pin made meanwhile stays where it is when the window is taken away.
  const pin = readPlan(db).blocks.find((b) => b.task_id === 'read');
  db.prepare('UPDATE schedule_blocks SET locked = 1 WHERE id = ?').run(pin.id);
  changeDays(db, at9, deps, () => removeDayWindow(db, option.day, 'w1'), { release: false, restore: 'day_window_plan:w1' });
  const after = readPlan(db);
  assert.ok(after.blocks.some((b) => b.id === pin.id && b.locked && b.start_ts === pin.start_ts), 'the pin stays');
  assert.deepEqual(where(after.blocks.filter((b) => b.task_id === 'audit')), where(before.blocks.filter((b) => b.task_id === 'audit')), 'the audit as before');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'day_window_plan:%'").get().n, 0, 'the remembered plan is forgotten');
});
