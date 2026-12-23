process.env.TZ = 'UTC';
// Performance of Phase 9a (docs/superpowers/plans/2026-12-17-phase-9.md, Task 14), by the CPU clock
// (the lowest of nine after one to warm up), judged against a yardstick read before and after
// (plan-corpus.js, E4: not judged while the machine's speed changes or is past three times the quiet
// one). A search over 5,000 memories of 200 characters (the read and recall, memory-store.js
// findMemories) under 15 ms; a page of 50 of them (GET /api/memories, listMemories) under 5 ms; a
// question said (POST /api/say, say.js), now that it writes what "that" is, within 1 ms of the same
// question before Phase 9 (recorded below). Run one file at a time (package.json "test:perf").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { say } from '../../src/say.js';
import { findMemories, listMemories } from '../../src/memory-store.js';
import { readContext } from '../../src/said-context.js';
import { checkpointSaid } from '../../src/intents.js';
import { MAX_TEXT } from '../../src/capture.js';
import { scenario, ids, seeded, threadCpu, yardstick, judgeBudget, reportBudget, withinBudget } from '../support/plan-corpus.js';

/**
 * "What's my plan today" said to Phase 8 (c8a9db8), 200 tasks planned over 30 days, at the quiet
 * yardstick (1.8 ms): the highest lowest of three runs on 2026-12-17 (0.116 ms at a yardstick of
 * 1.743 ms, so 0.12). The same three runs on Phase 9a read 0.151 to 0.162 ms.
 */
const PHASE_8_MS = 0.12;

const WORDS = ['key', 'shed', 'boiler', 'meter', 'Ann', 'Sam', 'invoice', 'garden', 'fence', 'paint', 'van', 'loft', 'spare', 'drawer', 'blue', 'March', 'Friday',
  'plumber', 'number', 'code', 'gate', 'bike', 'lock', 'pump', 'tyre', 'roof', 'tile', 'window', 'glass', 'parcel', 'neighbour', 'bin', 'Tuesday', 'shelf'];

function memoriesOf(count) {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  const r = seeded(9);
  const insert = db.prepare("INSERT INTO memories (id, kind, text, source, created_at, updated_at) VALUES (?, ?, ?, 'said', ?, ?)");
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      let text = '';
      while (text.length < 200) text += `${WORDS[Math.floor(r() * WORDS.length)]} `;
      insert.run(`m${i}`, r() < 0.2 ? 'decision' : 'note', text.slice(0, 200), i * 1000, i * 1000);
    }
  })();
  return db;
}

test('a search over 5,000 memories of 200 characters is within 15 ms; a page of 50 of them within 5 ms', (t) => {
  const db = memoriesOf(5000);
  assert.equal(db.prepare('SELECT MIN(LENGTH(text)) AS n FROM memories').get().n, 200);
  const found = findMemories(db, 'where is the key to the shed');
  assert.ok(found.count > 0 && found.memories.length === 5, 'a search that finds');
  withinBudget(t, 'a search over 5,000 memories', () => findMemories(db, 'where is the key to the shed'), 15);
  const page = listMemories(db);
  assert.equal(page.memories.length, 50);
  assert.equal(page.count, 5000);
  // A page of 50: Read in batches of 20 (Phase 13 B1), six quiet runs on 2026-12-18 (yardstick 1.70 to 1.89 ms), ms per call: 0.0302, 0.0309, 0.0315,
  // 0.0316, 0.0321, 0.0313. The budget by the rule, 0.049 (the plan's ceiling, 5 ms, was the budget).
  withinBudget(t, 'a page of 50 of 5,000 memories', () => listMemories(db), 0.049, { batch: 20 });
});

test('a note said with the longest run of spaces accepted is read within 5 ms', (t) => {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  const note = 'checkpoint for +  x got it built';
  const text = note.replace('  ', '\t'.repeat(MAX_TEXT - note.length + 2));
  assert.equal(text.length, MAX_TEXT);
  assert.equal(checkpointSaid(db, text, 0).why, 'none');
  // 33 ms when every space was tried as the end of the name (the cost grew with the square of the run).
  withinBudget(t, 'a note with a long run of spaces', () => checkpointSaid(db, text, 0), 5);
});

test('a question said, with what "that" is written, is within 1 ms of the same question before Phase 9', async (t) => {
  const hours = (days, start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: days.includes(d), start, end }]));
  const SETTINGS = { horizonDays: 30, workHours: hours(['mon', 'tue', 'wed', 'thu', 'fri'], '09:00', '17:00'), personalHours: hours(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], '18:00', '22:00') };
  const input = scenario(1, { tasks: 200, events: 60, horizonDays: 30, with: { hard: 0.5 } });
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: false } }, { now: 0 });
  applyHours(db, 'work', SETTINGS.workHours, { now: 0, makeId: ids('w') });
  applyHours(db, 'personal', SETTINGS.personalHours, { now: 0, makeId: ids('w') });
  const insertTask = db.prepare(`INSERT INTO tasks (id, title, priority, status, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, earliest_start_ts, created_at)
    VALUES (@id, @title, @priority, @status, @category, @duration_minutes, @min_chunk_minutes, @deadline_ts, @deadline_kind, @earliest_start_ts, @created_at)`);
  for (const task of input.tasks) insertTask.run({ title: task.id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, earliest_start_ts: null, created_at: 1, ...task, deadline_kind: task.deadline_kind ?? 'soft' });
  replan(db, 'test', input.now, { getSettings: () => SETTINGS, refreshSeries: () => 0, makeId: ids('b'), emit: () => {} });
  let at = input.now;
  const deps = { getSettings: () => SETTINGS, makeId: ids('c'), now: () => at, interpret: async () => {}, startDay: () => ({}) };
  const ask = async () => {
    at += 3 * 60000; // past the two minutes in which the same words are one capture
    const started = threadCpu();
    const { status, body } = await say(db, { text: "what's my plan today" }, undefined, { kind: 'session', via: 'header' }, deps);
    const ms = threadCpu() - started;
    assert.equal(status, 200);
    assert.match(body.spoken, /Task \d+/, 'the plan is read');
    return ms;
  };
  const before = yardstick();
  await ask();
  const times = [];
  for (let i = 0; i < 9; i++) times.push(await ask());
  const after = yardstick();
  times.sort((a, b) => a - b);
  assert.equal(readContext(db)?.at, at, 'the context of the newest sentence, written');
  reportBudget(t, `a question said (Phase 8: ${PHASE_8_MS} ms at the quiet yardstick)`, { lowest: times[0], median: times[4] },
    judgeBudget({ ms: times[0], budget: (scale) => (PHASE_8_MS + 1) * scale, yardstick: [before, after] }));
});
