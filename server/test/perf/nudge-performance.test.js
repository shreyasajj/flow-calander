process.env.TZ = 'UTC';
// Performance: the nudges' share of the tick on 200 tasks over 30 days (docs/superpowers/plans/
// 2026-12-12-phase-7.md, Task 10), by the CPU clock (median of seven after one to warm up). With
// nothing due a tick only asks whether a pass is owed: under 1 ms. A full pass reads Today's facts
// and decides: within 15 ms of reading Today itself. And no write route runs a pass: only the tick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { readToday } from '../../src/today.js';
import { pass, passOwed } from '../../src/nudge-store.js';
import { scenario, ids, cpuMedian } from '../support/plan-corpus.js';

const hours = (days, start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: days.includes(d), start, end }]));
const SETTINGS = { horizonDays: 30, workHours: hours(['mon', 'tue', 'wed', 'thu', 'fri'], '09:00', '17:00'), personalHours: hours(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], '18:00', '22:00') };

test('a tick with nothing due costs under 1 ms; a full pass on 200 tasks is within 15 ms of reading Today', () => {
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
  const idle = cpuMedian(() => passOwed(db, later));
  assert.ok(idle < 1, `nothing due: ${idle.toFixed(3)} ms`);

  const today = cpuMedian(() => readToday(db, input.now, deps));
  const full = cpuMedian(() => pass(db, input.now, deps));
  assert.ok(full < today + 15, `a full pass ${full.toFixed(1)} ms, Today ${today.toFixed(1)} ms`);
  console.log(`nudges: nothing due ${idle.toFixed(3)} ms; full pass ${full.toFixed(1)} ms; Today ${today.toFixed(1)} ms`);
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
