// Unit: the promise of this phase — a database from before it plans exactly as it did once migration
// 007 has turned its hours into the usual week: the same block ids at the same times, the same
// health and the same issues. Seeded hours include what older versions stored without checking (an
// end before the start, 24:00, 26:00, 47:59, missing days, one-digit hours and minutes,
// seconds, a start at or after 24:00, words), and the moments include
// days the clocks change. Runs in UTC here and, through the day-compat-*.test.js files, in New York,
// Lord Howe (half-hour change) and Kolkata (half-hour offset). A failure names the seed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { planSchedule } from '../../src/plan.js';
import { computePlan } from '../../src/scheduler.js';
import { scenario, seeded, ids } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** The hours a new installation had before this phase (db.js at 2b206a4). */
const OLD_DEFAULTS = (() => {
  const day = (enabled, start, end) => ({ enabled, start, end });
  const work = { sat: day(false, '10:00', '14:00'), sun: day(false, '10:00', '14:00') };
  const personal = { sat: day(true, '09:00', '19:00'), sun: day(true, '09:00', '19:00') };
  for (const d of ['mon', 'tue', 'wed', 'thu', 'fri']) {
    work[d] = day(true, '09:00', '17:00');
    personal[d] = day(true, '17:30', '21:30');
  }
  return { horizonDays: 7, workHours: work, personalHours: personal };
})();
/** The settings as the server before this phase read them: the stored row over the defaults, per day. */
const oldSettings = (saved) => ({
  ...OLD_DEFAULTS,
  ...saved,
  workHours: { ...OLD_DEFAULTS.workHours, ...(saved.workHours || {}) },
  personalHours: { ...OLD_DEFAULTS.personalHours, ...(saved.personalHours || {}) },
});

/**
 * Days the clocks change somewhere the suite runs (New York 2030-03-10 and 11-03, Lord Howe
 * 2030-04-07 and 10-06), and ordinary weeks.
 */
const DATES = [[2030, 2, 9], [2030, 2, 10], [2030, 10, 2], [2030, 10, 3], [2030, 3, 6], [2030, 3, 7], [2030, 9, 5], [2030, 9, 6], [2030, 0, 7], [2030, 5, 12]];
// Also what the old server read without checking: seconds ('09:00:00'), one-digit minutes ('9:5'),
// and a start at or after 24:00 (the next day's small hours). (An end past 48:00 is cut to 48:00,
// the most a window holds: not compared.)
const STARTS = ['08:00', '09:00', '9:30', '00:00', '23:45', '12:10', '02:15', '17:30', '09:00:00', '9:5', '24:00', '25:30', 'nine'];
const ENDS = ['17:00', '26:00', '24:00', '47:59', '02:00', '09:00', '21:30', '25:30', '17:00', '17:00:00', '18:5', '27:00'];

/** Stored settings from a seed, as an older version kept them: odd values included. */
function legacy(seed) {
  const r = seeded(seed * 31337 + 5);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const saved = { horizonDays: 1 + Math.floor(r() * 14) };
  for (const key of ['workHours', 'personalHours']) {
    if (r() < 0.1) continue; // no hours stored at all: the defaults
    saved[key] = {};
    for (const d of WEEKDAYS) {
      if (r() < 0.15) continue; // a day missing: the default day
      saved[key][d] = { enabled: r() < 0.8, start: pick(STARTS), end: pick(ENDS) };
    }
  }
  const [y, m, d] = pick(DATES);
  const now = new Date(y, m, d, Math.floor(r() * 24), Math.floor(r() * 60)).getTime();
  return { saved, now };
}

/** A database at schema 6 holding the scenario of `seed` and the stored settings. */
function before(seed) {
  const { saved, now } = legacy(seed);
  const input = scenario(seed, { with: { hard: 0.5, earliest: 0.15, done: 0.15 } });
  const shift = now - input.now; // the scenario's tasks and events, moved to this moment
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS.slice(0, 6));
  db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?)").run(JSON.stringify(saved));
  const insert = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, earliest_start_ts, done_minutes, created_at)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @deadline_kind, @earliest_start_ts, @done_minutes, @created_at)`);
  for (const t of input.tasks) {
    insert.run({
      ...t, deadline_ts: t.deadline_ts == null ? null : t.deadline_ts + shift, deadline_kind: t.deadline_kind ?? 'soft',
      earliest_start_ts: t.earliest_start_ts == null ? null : t.earliest_start_ts + shift, done_minutes: t.done_minutes ?? 0,
    });
  }
  const event = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES (?, ?, ?, ?, 1)');
  for (const e of input.events) event.run(e.id, e.title, e.start_ts + shift, e.end_ts + shift);
  return { db, saved, now };
}

/** What the planner read before this phase: the same queries, the hours from the settings row. */
function oldInput(db, saved, now) {
  return {
    tasks: db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')").all(),
    events: db.prepare('SELECT id, title, start_ts, end_ts FROM events WHERE all_day = 0').all(),
    settings: oldSettings(saved),
    now,
    previous: db.prepare('SELECT id, task_id, start_ts, end_ts, seq, locked FROM schedule_blocks').all(),
  };
}
const store = (db, blocks) => {
  const insert = db.prepare('INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq, locked) VALUES (?, ?, ?, ?, ?, ?)');
  for (const b of blocks) insert.run(b.id, b.task_id, b.start_ts, b.end_ts, b.seq, b.locked);
};
const SEEDS = range(1, 250);

test('after the upgrade a database plans the same blocks, health and issues as before it', () => {
  let blocks = 0;
  let windowsPastMidnight = 0;
  for (const seed of SEEDS) {
    const { db, saved, now } = before(seed);
    // The plan the old server stored, with ids.
    const stored = planSchedule({ ...oldInput(db, saved, now), makeId: ids(`s${seed}-`) });
    store(db, stored.blocks);
    // An older client pins one block.
    if (stored.blocks.length && seed % 3 === 0) db.prepare('UPDATE schedule_blocks SET locked = 1 WHERE id = ?').run(stored.blocks[0].id);
    const pinnedInput = oldInput(db, saved, now);

    migrate(db, MIGRATIONS);
    windowsPastMidnight += db.prepare("SELECT COUNT(*) AS n FROM availability_windows WHERE day_profile_id = 'usual' AND end_minute > 1440").get().n;
    const deps = () => ({ getSettings: () => ({ horizonDays: oldSettings(saved).horizonDays }), makeId: ids(`n${seed}-`) });
    for (const at of [now, now + 20 * MIN, now + 7 * 60 * MIN]) {
      const after = computePlan(db, at, deps());
      const old = planSchedule({ ...pinnedInput, now: at, makeId: ids(`n${seed}-`) });
      assert.deepEqual(after.blocks, old.blocks, `seed ${seed} at +${(at - now) / MIN} min: blocks`);
      assert.deepEqual(after.health, old.health, `seed ${seed} at +${(at - now) / MIN} min: health`);
      assert.deepEqual(after.issues, old.issues, `seed ${seed} at +${(at - now) / MIN} min: issues`);
    }
    // At the moment of the upgrade nothing moves: the stored ids and times are the plan.
    const now0 = computePlan(db, now, deps()).blocks;
    const key = (x) => `${x.id} ${x.task_id} ${x.start_ts}-${x.end_ts} ${x.seq} ${x.locked}`;
    assert.deepEqual(now0.map(key).sort(), pinnedInput.previous.map(key).sort(), `seed ${seed}: the stored blocks`);
    blocks += now0.length;
    db.close();
  }
  assert.ok(blocks > 1000, `${blocks} blocks compared`);
  assert.ok(windowsPastMidnight > 50, `${windowsPastMidnight} windows past midnight`);
});
