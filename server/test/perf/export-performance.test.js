process.env.TZ = 'UTC';
// Performance: everything of the owner's in one file (src/export.js; docs/superpowers/plans/
// 2026-12-22-phase-14.md, X1) on a large owner's database: 200 tasks, 5,000 lines of changes, 5,000
// memories and 2,000 sessions. The reading and the text of the file are made on the loop while the
// route answers: the ceiling is 300 ms, and the budget is set by the rule of Phase 13's B1 from six
// quiet runs. The day's copy of that database (src/backup.js, B1; P1): the copy, its check and its
// rename, as the day's job runs them, read by the wall clock (the copy waits on the disk). It blocks
// the loop: SQLite's online backup copies this database in a few steps, and the check reads the copy
// at once; measured, the loop's longest stall was the job's whole length. So the ceiling is 250 ms.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { exportData } from '../../src/export.js';
import { backupIfDue } from '../../src/backup.js';
import { withinBudget, yardstick, judgeBudget, reportBudget, limitOf } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const NOW = Date.UTC(2030, 2, 4, 12);
const CEILING = 300;
/**
 * Under the ceiling, set by the rule of B1: six quiet runs on 2026-12-18 (yardstick 1.8 ms), lowest of
 * nine each: 9.27, 9.18, 9.57, 9.18, 9.28, 9.14 ms; 1.5 times the highest, rounded up to two digits.
 */
const BUDGET = 15;

/** The large owner's database, in memory or (as Flow keeps it) in a file in WAL mode. */
function largeOwner(file = ':memory:') {
  const db = new Database(file);
  if (file !== ':memory:') db.pragma('journal_mode = WAL');
  migrate(db, MIGRATIONS);
  db.transaction(() => {
    const task = db.prepare("INSERT INTO tasks (id, title, description, category, duration_minutes, created_at, updated_at, version) VALUES (?, ?, ?, 'work', 60, 1, 1, 1)");
    for (let i = 0; i < 200; i++) task.run(`t${i}`, `Task number ${i}`, `Notes for task ${i}, a sentence or two of what it is about.`);
    const journal = db.prepare("INSERT INTO journal (id, ts, actor, verb, summary) VALUES (?, ?, 'user', ?, ?)");
    for (let i = 0; i < 5000; i++) journal.run(`j${i}`, NOW - (i % 60) * DAY, ['block.pin', 'day.reset', 'capture.sort', 'task.update'][i % 4], `Changed task number ${i % 200}`);
    const memory = db.prepare('INSERT INTO memories (id, text, created_at, updated_at) VALUES (?, ?, 1, 1)');
    for (let i = 0; i < 5000; i++) memory.run(`m${i}`, `Something worth remembering, number ${i}`);
    const session = db.prepare(`INSERT INTO focus_sessions (id, task_id, state, started_at, planned_end, settled_at, created_at, ended_at, ended_how, interruptions, active_ms)
      VALUES (?, ?, 'ended', ?, ?, ?, 1, ?, 'ended', ?, ?)`);
    for (let i = 0; i < 2000; i++) {
      const end = NOW - (i % 60) * DAY;
      session.run(`s${i}`, `t${i % 200}`, end - 90 * MIN, end, end, end, i % 4 === 0 ? 1 : 0, (30 + (i % 150)) * MIN);
    }
  })();
  return db;
}

test('the export of 200 tasks, 5,000 lines of changes, 5,000 memories and 2,000 sessions', (t) => {
  assert.ok(BUDGET <= CEILING);
  const db = largeOwner();
  const file = exportData(db, NOW, { zone: 'UTC' });
  assert.deepEqual([file.tables.tasks.length, file.tables.journal.length, file.tables.memories.length, file.tables.focus_sessions.length], [200, 5000, 5000, 2000]);
  withinBudget(t, 'the export, read and written as text', () => JSON.stringify(exportData(db, NOW, { zone: 'UTC' }), null, 2), BUDGET);
  db.close();
});

const COPY_CEILING = 250;
/**
 * Under the ceiling, set by the rule of B1: six quiet runs on 2026-12-18 (yardstick 1.8 ms), lowest of
 * nine each, by the wall clock: 4.63, 4.57, 4.73, 4.72, 4.65, 4.70 ms; 1.5 times the highest, rounded up
 * to two digits. The database is 1.7 MB; a doubling fails it.
 */
const COPY_BUDGET = 7.1;

test('the day\'s copy of that database', async (t) => {
  assert.ok(COPY_BUDGET <= COPY_CEILING);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-copy-perf-'));
  try {
    const db = largeOwner(path.join(dir, 'flow.db'));
    let n = 0;
    /** One day's job into a folder of its own: written, checked and renamed. → ms by the wall clock */
    const once = async () => {
      const backups = path.join(dir, `b${n++}`);
      const started = performance.now();
      const done = await backupIfDue(db, NOW, { dir: backups, day: '2030-03-04' });
      const ms = performance.now() - started;
      assert.deepEqual([done.wrote, done.error], ['flow-daily-2030-03-04.db', null]);
      fs.rmSync(backups, { recursive: true, force: true });
      return ms;
    };
    await once();
    const before = yardstick();
    const times = [];
    for (let i = 0; i < 9; i++) times.push(await once());
    const after = yardstick();
    const sorted = [...times].sort((a, b) => a - b);
    const m = { lowest: sorted[0], median: sorted[4] };
    reportBudget(t, 'the day\'s copy, written, checked and renamed (wall clock)', m, judgeBudget({ ms: m.lowest, budget: limitOf(COPY_BUDGET), yardstick: [before, after] }));
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
