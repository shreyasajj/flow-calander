process.env.TZ = 'UTC'; // The moments below are written on the UTC clock.
// Unit: the promise of migration 8 — a database at schema 7 plans exactly as it did once the table
// of extra hours exists: the stored block ids at the same times at the moment of the upgrade, and
// the same blocks, health and issues as the plans made from the model as schema 7 had it (no
// `extra` at all) at later moments, with day shape off and on. A failure names the seed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { planSchedule } from '../../src/plan.js';
import { computePlan, planInput } from '../../src/scheduler.js';
import { writeProfile } from '../../src/profile.js';
import { expandWindows } from '../../src/day-windows.js';
import { readDayModel } from '../../src/day-profiles.js';
import { scenario, ids } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const SCHEMA_7 = MIGRATIONS.slice(0, 7);

/** A database at schema 7 holding the scenario of `seed`, day shape on for odd seeds. */
function atSeven(seed) {
  const input = scenario(seed, { with: { hard: 0.5, earliest: 0.15, done: 0.15 } });
  const db = new Database(':memory:');
  migrate(db, SCHEMA_7);
  writeProfile(db, { values: { day_shape: seed % 2 === 1 } }, { now: 0 });
  const insert = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, earliest_start_ts, done_minutes, created_at)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @deadline_kind, @earliest_start_ts, @done_minutes, @created_at)`);
  for (const t of input.tasks) insert.run({ earliest_start_ts: null, done_minutes: 0, ...t, deadline_kind: t.deadline_kind ?? 'soft' });
  const event = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES (?, ?, ?, ?, 1)');
  for (const e of input.events) event.run(e.id, e.title, e.start_ts, e.end_ts);
  return { db, now: input.now };
}

/**
 * The planner's input as schema 7 gave it: read from a copy of `db` that has the new table, with
 * the windows expanded from the model without `extra` (the key did not exist).
 */
function schema7Input(db, now, deps) {
  const copy = new Database(db.serialize());
  migrate(copy, MIGRATIONS);
  const input = planInput(copy, now, deps);
  const { extra: _none, ...model } = readDayModel(copy);
  const from = Math.min(now - 24 * 60 * MIN, ...input.previous.filter((b) => b.end_ts > now).map((b) => b.start_ts));
  const windows = expandWindows(model, from, Math.floor((now + 7 * 24 * 60 * MIN) / (15 * MIN)) * 15 * MIN);
  copy.close();
  return { ...input, windows };
}
const store = (db, blocks) => {
  const insert = db.prepare('INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq, locked) VALUES (?, ?, ?, ?, ?, ?)');
  for (const b of blocks) insert.run(b.id, b.task_id, b.start_ts, b.end_ts, b.seq, b.locked);
};

test('after migration 8 a database at schema 7 plans the same blocks, health and issues as before it', () => {
  let blocks = 0;
  for (const seed of range(1, 60)) {
    const { db, now } = atSeven(seed);
    const deps = () => ({ getSettings: () => ({ horizonDays: 7 }), makeId: ids(`n${seed}-`) });
    const stored = planSchedule({ ...schema7Input(db, now, deps()), makeId: ids(`s${seed}-`) });
    store(db, stored.blocks);
    if (stored.blocks.length && seed % 3 === 0) db.prepare('UPDATE schedule_blocks SET locked = 1 WHERE id = ?').run(stored.blocks[0].id);
    const previous = db.prepare('SELECT id, task_id, start_ts, end_ts, seq, locked FROM schedule_blocks').all();
    const later = [now + 20 * MIN, now + 7 * 60 * MIN].map((at) => [at, planSchedule({ ...schema7Input(db, at, deps()), makeId: ids(`n${seed}-`) })]);

    assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 8)).applied, ['day-windows'], `seed ${seed}`);
    // Today's planner reads focus sessions (schema 10); a temporary empty table stands in.
    db.exec('CREATE TEMP TABLE focus_sessions (id TEXT, task_id TEXT, state TEXT, pause_kind TEXT, open INTEGER, started_at INTEGER, held_from INTEGER, until INTEGER, paused_at INTEGER, rest_until INTEGER)');
    const key = (x) => `${x.id} ${x.task_id} ${x.start_ts}-${x.end_ts} ${x.seq} ${x.locked}`;
    assert.deepEqual(computePlan(db, now, deps()).blocks.map(key).sort(), previous.map(key).sort(), `seed ${seed}: the stored blocks at the moment of the upgrade`);
    for (const [at, old] of later) {
      const after = computePlan(db, at, deps());
      assert.deepEqual([after.blocks, after.health, after.issues], [old.blocks, old.health, old.issues], `seed ${seed} at +${(at - now) / MIN} min`);
    }
    blocks += previous.length;
    db.close();
  }
  assert.ok(blocks > 500, `${blocks} blocks compared`);
});
