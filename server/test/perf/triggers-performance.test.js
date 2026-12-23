process.env.TZ = 'UTC';
// Performance: the reading of what would reopen each parked item (src/triggers.js; docs/superpowers/
// plans/2026-12-21-phase-13.md, T2) on a large owner's database: 5,000 nudges, 2,000 sessions, 5,000
// memories and 20 plans (the most kept). It is on no request's path (a script reads a copy): the ceiling
// is 50 ms, and the budget is set by the rule of B1 from six quiet runs.
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { readTriggers } from '../../src/triggers.js';
import { withinBudget } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const NOW = Date.UTC(2030, 2, 4, 12);
/**
 * Under the plan's ceiling of 50 ms, set by the rule of B1: six quiet runs on 2026-12-18 (yardstick 1.7 to
 * 1.9 ms), lowest of nine each: 2.04, 2.16, 2.22, 2.20, 2.23, 2.24 ms; 1.5 times the highest, rounded up
 * to two digits. A doubling fails it.
 */
const BUDGET = 3.4;

test('the reading on 5,000 nudges, 2,000 sessions, 5,000 memories and 20 plans', (t) => {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  db.transaction(() => {
    const task = db.prepare("INSERT INTO tasks (id, title, category, duration_minutes, created_at, updated_at, version) VALUES (?, 'T', 'work', 60, 1, 1, 1)");
    for (let i = 0; i < 200; i++) task.run(`t${i}`);
    const nudge = db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, sent_at, created_at, updated_at)
      VALUES (?, ?, ?, 'task', ?, ?, 2, ?, ?, 't', 'b', 'd', '[]', 'sent', ?, 1, 1)`);
    for (let i = 0; i < 5000; i++) {
      const at = NOW - (i % 40) * DAY;
      nudge.run(`n${i}`, `k${i}`, ['at_risk', 'last_call', 'start', 'leave', 'up_next'][i % 5], `t${i % 200}`, `f${i % 7}`, at, at, at);
    }
    const session = db.prepare(`INSERT INTO focus_sessions (id, task_id, state, started_at, planned_end, settled_at, created_at, ended_at, ended_how, interruptions, active_ms)
      VALUES (?, ?, 'ended', ?, ?, ?, 1, ?, 'ended', ?, ?)`);
    for (let i = 0; i < 2000; i++) {
      const end = NOW - (i % 60) * DAY;
      session.run(`s${i}`, `t${i % 200}`, end - 90 * MIN, end, end, end, i % 4 === 0 ? 1 : 0, (30 + (i % 150)) * MIN);
    }
    const memory = db.prepare("INSERT INTO memories (id, text, created_at, updated_at) VALUES (?, 'm', 1, 1)");
    for (let i = 0; i < 5000; i++) memory.run(`m${i}`);
    const plan = db.prepare('INSERT INTO plans (id, created_at, reason, summary, duration_ms) VALUES (?, ?, ?, ?, ?)');
    for (let i = 0; i < 20; i++) plan.run(`p${i}`, NOW - i * MIN, 'tick', JSON.stringify({ health: {}, issues: [{ kind: 'hard_deadline_miss', task_id: 't1' }], counts: {}, moved_minutes: i * 7 }), 40 + i);
    const journal = db.prepare("INSERT INTO journal (id, ts, actor, verb, summary) VALUES (?, ?, 'user', ?, 's')");
    for (let i = 0; i < 2000; i++) journal.run(`j${i}`, NOW - (i % 60) * DAY, ['block.pin', 'day.reset', 'capture.sort', 'task.update'][i % 4]);
  })();
  withinBudget(t, 'the reading of the parked items\' triggers', () => readTriggers(db, NOW, { preferredFocusMinutes: 150 }), BUDGET);
});
