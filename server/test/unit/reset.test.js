process.env.TZ = 'UTC';
// Unit: Reset My Day (src/reset.js) on an in-memory database planned by the real scheduler, with
// day shape off and on: one plan-only act that keeps events, pins and work reported, lets go of
// today's other blocks, and is taken back by undo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { readPlan } from '../../src/plan-store.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { resetMyDay } from '../../src/reset.js';
import { undo, thingsMoved, newTimes } from '../../src/undo.js';
import { getLine } from '../../src/journal.js';
import { ids } from '../support/plan-corpus.js';
import { startSession, changeSession } from '../../src/focus-sessions.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const MONDAY = Date.UTC(2030, 0, 7);
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;
const hours = (start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: !['sat', 'sun'].includes(d), start, end }]));

function setup({ shape = false, tasks = [], events = [] } = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: shape } }, { now: 0 });
  const write = ids('w');
  applyHours(db, 'work', hours('09:00', '18:00'), { now: 0, makeId: write });
  applyHours(db, 'personal', hours('19:00', '21:00'), { now: 0, makeId: write });
  const insert = db.prepare(`INSERT INTO tasks (id, title, priority, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, done_minutes, done_at, created_at)
    VALUES (@id, @title, @priority, @category, @duration_minutes, 30, @deadline_ts, @deadline_kind, @done_minutes, @done_at, 1)`);
  for (const t of tasks) insert.run({ title: t.id, priority: 'medium', category: 'work', duration_minutes: 60, deadline_ts: null, deadline_kind: 'soft', done_minutes: 0, done_at: null, ...t });
  for (const e of events) db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES (?, ?, ?, ?, 1)').run(e.id, e.title ?? e.id, e.start_ts, e.end_ts);
  const deps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: ids('id'), emit: () => {} };
  return { db, deps };
}
const placed = (blocks) => blocks.map((b) => [b.id, b.task_id, b.start_ts, b.end_ts]).sort();
const ahead = (blocks, now) => placed(blocks.filter((b) => b.end_ts > now));

/**
 * Behind at 15:00: planned at 09:00, nothing reported since, the tick has followed the clock, and the
 * task planned next was then dropped: the rest of today keeps its places around the gap it left
 * until it is planned again.
 */
function behind(options) {
  const s = setup({
    tasks: [
      { id: 'report', title: 'Report', duration_minutes: 240, deadline_ts: at(2, 12), deadline_kind: 'hard', priority: 'high' },
      { id: 'expenses', title: 'Expenses', duration_minutes: 120 },
      { id: 'slides', title: 'Slides', duration_minutes: 180 },
      { id: 'call', title: 'Call', duration_minutes: 60, priority: 'high' },
    ],
    events: [{ id: 'm', title: 'Meeting', start_ts: at(0, 17), end_ts: at(0, 18) }],
    ...options,
  });
  replan(s.db, 'task.changed', at(0, 9), s.deps);
  replan(s.db, 'tick', at(0, 15), s.deps);
  const next = s.db.prepare('SELECT task_id FROM schedule_blocks WHERE start_ts >= ? ORDER BY start_ts LIMIT 1').get(at(0, 15));
  s.db.prepare('DELETE FROM tasks WHERE id = ?').run(next.task_id);
  replan(s.db, 'task.changed', at(0, 15), s.deps);
  return s;
}

for (const shape of [false, true]) {
  const label = shape ? 'day shape on' : 'day shape off';

  test(`${label}: a reset stores a plan with the reason day.reset and one line with the plan before`, () => {
    const { db, deps } = behind({ shape });
    const before = readPlan(db);
    const out = resetMyDay(db, at(0, 15), deps);
    assert.equal(out.day, '2030-01-07');
    assert.equal(out.changed, true);
    assert.equal(readPlan(db).planId, out.schedule.planId);
    assert.equal(db.prepare('SELECT reason FROM plans WHERE id = ?').get(out.schedule.planId).reason, 'day.reset');
    const line = getLine(db, out.journal.id);
    assert.deepEqual([line.verb, line.actor, line.undoable, line.plan_id, line.summary], ['day.reset', 'user', true, out.schedule.planId, 'Planned the rest of today again from 3 PM']);
    const kept = JSON.parse(db.prepare('SELECT plan_before FROM journal WHERE id = ?').get(line.id).plan_before);
    assert.deepEqual(placed(kept.blocks), placed(before.blocks));
    // The meeting is kept, nothing is planned over it, and nothing before now is touched.
    assert.equal(out.kept.events, 1);
    assert.ok(out.schedule.blocks.every((b) => b.end_ts <= at(0, 17) || b.start_ts >= at(0, 18)));
    // Day shape off, the block in progress is let go and the rest of today planned from now.
    if (!shape) assert.ok(out.schedule.blocks.some((b) => b.start_ts === at(0, 15)));
    assert.ok(out.schedule.blocks.filter((b) => b.end_ts > at(0, 15)).every((b) => b.start_ts >= at(0, 15)));
  });

  test(`${label}: a reset that changes nothing writes nothing, and a second at once changes nothing`, () => {
    const { db, deps } = setup({ shape, tasks: [{ id: 'a', duration_minutes: 60 }] });
    replan(db, 'task.changed', at(0, 9), deps);
    const plans = db.prepare('SELECT COUNT(*) AS n FROM plans').get().n;
    const first = resetMyDay(db, at(0, 9), deps);
    assert.deepEqual([first.changed, first.journal, first.moved, first.later_minutes], [false, null, [], 0]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM plans').get().n, plans);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, 0);
    const b = behind({ shape });
    resetMyDay(b.db, at(0, 15), b.deps);
    const lines = b.db.prepare('SELECT COUNT(*) AS n FROM journal').get().n;
    const again = resetMyDay(b.db, at(0, 15), b.deps);
    assert.equal(again.changed, false);
    assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, lines);
  });

  test(`${label}: pins stay, work reported is not planned again, later days only as a replan would`, () => {
    const { db, deps } = behind({ shape });
    const pin = db.prepare('SELECT * FROM schedule_blocks WHERE start_ts >= ? ORDER BY start_ts DESC LIMIT 1').get(at(0, 15));
    db.prepare('UPDATE schedule_blocks SET locked = 1 WHERE id = ?').run(pin.id);
    db.prepare("UPDATE tasks SET done_minutes = 60, done_at = ? WHERE id = 'expenses'").run(at(0, 15));
    replan(db, 'task.changed', at(0, 15), deps);
    const out = resetMyDay(db, at(0, 15), deps);
    const still = out.schedule.blocks.find((b) => b.id === pin.id);
    assert.deepEqual([still.start_ts, still.end_ts, still.locked], [pin.start_ts, pin.end_ts, 1]);
    assert.equal(out.kept.pins, pin.start_ts < at(1, 0) ? 1 : 0, 'pins of today are counted');
    const expenses = out.schedule.blocks.filter((b) => b.task_id === 'expenses' && b.end_ts > at(0, 15)).reduce((m, b) => m + (b.end_ts - b.start_ts) / MIN, 0);
    assert.ok(expenses <= 60, `only what is left of Expenses is planned (${expenses})`);
  });

  test(`${label}: it says what moved, largest first, and where it went`, () => {
    const { db, deps } = behind({ shape });
    const out = resetMyDay(db, at(0, 15), deps);
    assert.equal(out.moved_count, out.moved.length);
    for (const m of out.moved) {
      assert.ok(['report', 'expenses', 'slides', 'call'].includes(m.task_id));
      assert.equal(typeof m.minutes, 'number');
      if (m.to_ts !== null) assert.equal(m.later_day, m.to_ts >= at(1, 0));
    }
    assert.deepEqual(out.moved.map((m) => m.minutes), [...out.moved.map((m) => m.minutes)].sort((a, b) => b - a));
    assert.ok(out.later_minutes >= 0);
  });

  test(`${label}: undo after a reset gives back the plan of before and says nothing more; an hour later it says how many things have new times`, () => {
    const { db, deps } = behind({ shape });
    const before = readPlan(db);
    const out = resetMyDay(db, at(0, 15), deps);
    const back = undo(db, out.journal.id, at(0, 15), { ...deps, actor: 'user' });
    assert.deepEqual(ahead(back.schedule.blocks, at(0, 15)), ahead(before.blocks, at(0, 15)));
    assert.deepEqual(back.notes, []);

    const later = behind({ shape });
    const r = resetMyDay(later.db, at(0, 15), later.deps);
    // An hour later: given back as near as it can be, saying how many things have new times; or, when
    // nothing at all can go back (every block stays where it is), refused, never a "took back" that did nothing.
    const just = readPlan(later.db).blocks;
    try {
      const out2 = undo(later.db, r.journal.id, at(0, 16, 15), { ...later.deps, actor: 'user' });
      const moved = thingsMoved(JSON.parse(later.db.prepare('SELECT plan_before FROM journal WHERE id = ?').get(r.journal.id).plan_before).blocks, out2.schedule.blocks, at(0, 16, 15));
      assert.deepEqual(out2.notes, moved ? [newTimes(moved)] : []);
      assert.ok(!moved || thingsMoved(just, out2.schedule.blocks, at(0, 16, 15)), 'something changed');
    } catch (e) {
      assert.equal(e.code, 'moved_on', e.message);
      assert.deepEqual(readPlan(later.db).blocks, just);
    }
  });
}

test('the reset of a day with a hard date it cannot meet names it, most urgent first', () => {
  const { db, deps } = setup({ tasks: [
    { id: 'late', title: 'Tax return', duration_minutes: 600, deadline_ts: at(0, 18), deadline_kind: 'hard' },
    { id: 'later', title: 'Grant', duration_minutes: 900, deadline_ts: at(1, 12), deadline_kind: 'hard' },
  ] });
  replan(db, 'task.changed', at(0, 9), deps);
  const out = resetMyDay(db, at(0, 15), deps, { actor: 'integration:tok1', captureId: 'c1' });
  assert.deepEqual(out.short.map((s) => s.task_id), ['late', 'later']);
  assert.ok(out.short.every((s) => s.short_minutes > 0 && s.title));
  if (out.journal) assert.deepEqual([getLine(db, out.journal.id).actor, getLine(db, out.journal.id).capture_id], ['integration:tok1', 'c1']);
});

// ---------- Reset My Day and a focus session (Task 22) ----------

/** A day at 10:00 with Report and Expenses planned and a session started on Report at `now`. */
function inSession(shape, now = at(0, 10)) {
  const s = setup({ shape, tasks: [{ id: 'report', title: 'Report', duration_minutes: 120 }, { id: 'expenses', title: 'Expenses', duration_minutes: 180 }] });
  replan(s.db, 'task.changed', at(0, 9), s.deps);
  const started = startSession(s.db, now, s.deps, { taskId: 'report', minutes: 90, actor: 'user' });
  return { ...s, started };
}
const sessionRow = (db) => db.prepare('SELECT * FROM focus_sessions ORDER BY started_at DESC LIMIT 1').get();
/** The block of `taskId` covering [from, until), or undefined. */
const holding = (blocks, taskId, from, until) => blocks.find((b) => b.task_id === taskId && b.start_ts <= from && b.end_ts >= until);

for (const shape of [false, true]) {
  const label = shape ? 'day shape on' : 'day shape off';

  test(`${label}: a reset while a session runs keeps the session and its block to until, and nothing else inside it`, () => {
    const { db, deps, started } = inSession(shape);
    const now = at(0, 10, 20);
    const row = sessionRow(db);
    const out = resetMyDay(db, now, deps);
    assert.deepEqual(sessionRow(db), row, 'the session row is unchanged');
    assert.ok(holding(out.schedule.blocks, 'report', now, started.session.until), 'Report still holds its time to until');
    assert.ok(!out.schedule.blocks.some((b) => b.task_id !== 'report' && b.start_ts < started.session.until && b.end_ts > now), 'nothing else inside');
  });

  test(`${label}: a reset while a session is paused keeps it paused and still held`, () => {
    const { db, deps, started } = inSession(shape);
    changeSession(db, at(0, 10, 30), deps, 'pause', { actor: 'user' });
    const row = sessionRow(db);
    assert.equal(row.state, 'paused');
    const now = at(0, 10, 35);
    const out = resetMyDay(db, now, deps);
    assert.deepEqual(sessionRow(db), row, 'the session row is unchanged');
    assert.ok(holding(out.schedule.blocks, 'report', now, started.session.until), 'its time is still held');
  });

  test(`${label}: a reset just after Stop for now does not put the resting task back under Now`, () => {
    const { db, deps } = inSession(shape);
    changeSession(db, at(0, 10, 45), deps, 'stop', { actor: 'user' });
    const rest = sessionRow(db).rest_until;
    assert.ok(rest > at(0, 10, 50), 'the task rests');
    const out = resetMyDay(db, at(0, 10, 50), deps);
    assert.ok(out.schedule.blocks.some((b) => b.task_id === 'report' && b.start_ts >= rest), 'Report is planned again once its rest ends');
    assert.ok(!out.schedule.blocks.some((b) => b.task_id === 'report' && b.end_ts > at(0, 10, 50) && b.start_ts < rest), 'and not before');
    assert.equal(sessionRow(db).rest_until, rest, 'the rest is unchanged');
    assert.equal(db.prepare("SELECT done_minutes FROM tasks WHERE id = 'report'").get().done_minutes, 45, 'the minutes it ran stay');
  });
}
