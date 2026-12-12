// Performance: what the journal's triggers cost while no act is open (migration 009). A whole
// replan of 200 tasks and a calendar sync of 500 events, each against the same database with the
// triggers dropped, by the lowest CPU time of nine; each a ratio judged against a yardstick read
// before and after (plan-corpus.js, E4: not judged while the machine's speed changes or is past three
// times the quiet one). Run one file at a time (package.json "test:perf").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { installJournalTriggers } from '../../src/journal-triggers.js';
import { act } from '../../src/journal.js';
import { scenario, ids, cpuLowest, yardstick, judgeBudget, reportBudget } from '../support/plan-corpus.js';

const COVERAGE = Boolean(process.env.NODE_V8_COVERAGE);
const uid = ids('u');
const deps = () => ({ getSettings: () => ({ horizonDays: 30 }), refreshSeries: () => 0, makeId: uid, emit: () => {} });

function corpus() {
  const input = scenario(7, { tasks: 200, events: 120, horizonDays: 30, with: { hard: 0.5 } });
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  const insert = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, created_at)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @deadline_kind, @created_at)`);
  for (const t of input.tasks) insert.run({ ...t, deadline_kind: t.deadline_kind ?? 'soft' });
  const event = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES (?, ?, ?, ?, 1)');
  for (const e of input.events) event.run(e.id, e.title, e.start_ts, e.end_ts);
  return { db, now: input.now };
}
const dropTriggers = (db) => {
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'journal_%'").all()) db.exec(`DROP TRIGGER ${name}`);
};
/** A replan from nothing each run (every block inserted), as after a fresh start. */
const wholeReplan = (db, now) => () => {
  db.prepare('DELETE FROM schedule_blocks').run();
  replan(db, 'tick', now, deps(), { fresh: true });
};
/** A sync of 500 imported events: the source's events deleted and inserted again, as sync.js does. */
const sync = (db) => () => db.transaction(() => {
  db.prepare("DELETE FROM events WHERE source_id = 'cal'").run();
  const insert = db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at, source_id, external_uid) VALUES (?, 'Imported', ?, ?, 1, 'cal', ?)");
  for (let i = 0; i < 500; i++) insert.run(`imp${i}`, 1e12 + i * 3600e3, 1e12 + i * 3600e3 + 1800e3, `u${i}`);
})();
const best = (fn) => cpuLowest(fn).lowest;

test('a whole replan of 200 tasks is no slower with the triggers', (t) => {
  const { db, now } = corpus();
  const before = yardstick();
  const withTriggers = best(wholeReplan(db, now));
  dropTriggers(db);
  const without = best(wholeReplan(db, now));
  installJournalTriggers(db);
  const again = best(wholeReplan(db, now));
  const measured = Math.min(withTriggers, again);
  const after = yardstick();
  console.log(`replan: ${measured.toFixed(1)} ms with the triggers, ${without.toFixed(1)} ms without`);
  reportBudget(t, `a replan with the triggers (${without.toFixed(1)} ms without)`, { lowest: measured, median: measured },
    judgeBudget({ ms: measured, budget: (scale) => without * (COVERAGE ? 1.5 : 1.05) + scale, yardstick: [before, after], ratio: true }));
});

test('a calendar sync of 500 events costs little more with the triggers, and records nothing', (t) => {
  const { db } = corpus();
  const before = yardstick();
  const withTriggers = best(sync(db));
  dropTriggers(db);
  const without = best(sync(db));
  installJournalTriggers(db);
  const after = yardstick();
  console.log(`sync of 500 events: ${withTriggers.toFixed(2)} ms with the triggers, ${without.toFixed(2)} ms without`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal_changes').get().n, 0);
  // An act that sorts 200 tasks, with every image: how long the images take.
  const ms = best(() => act(db, { actor: 'system', verb: 'perf', summary: 'x' }, () => db.prepare("UPDATE tasks SET title = title || '.'").run(), { makeId: uid, now: () => 1 }));
  console.log(`an act changing 200 tasks with their images: ${ms.toFixed(2)} ms`);
  reportBudget(t, `a sync with the triggers (${without.toFixed(2)} ms without)`, { lowest: withTriggers, median: withTriggers },
    judgeBudget({ ms: withTriggers, budget: (scale) => without * 1.5 + 2 * scale, yardstick: [before, after], ratio: true }));
});
