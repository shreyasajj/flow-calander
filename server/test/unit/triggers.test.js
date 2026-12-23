process.env.TZ = 'UTC';
// What would reopen each parked item, read from a database (docs/superpowers/plans/2026-12-21-phase-13.md,
// T2): src/triggers.js on an in-memory database with the migrations run and made-up rows. For each
// reading: nothing there, under its threshold, at it (or, for a count, never fired by itself). Then the
// at-risk that a last call came before, the 28-day window, a database without a table, the privacy rule
// (numbers only, over every text column filled with marker text), the imports, and the twin: a
// simulated owner's database is the same, row for row, after a reading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import {
  readTriggers, triggerLines, WINDOW_DAYS, RECALL_SEARCHES, RECALL_MISS_SHARE, MEMORY_SIZE, UNTOLD_FIRES, PLANS_ENOUGH, PLAN_COST_MS,
  CHURN_MINUTES, CHURN_SHARE, PINS_FIRE, SESSIONS_ENOUGH, SESSION_LOW, SESSION_HIGH, MARGIN_CAP, TRIGGER_IDS,
  KEPT_BLOCKS_FIRES, DB_SIZE_BYTES,
} from '../../src/triggers.js';
import { simulate, flat, closeAll } from '../support/learning-sim.js';
import { CHECK_BYTES } from '../../src/backup.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const NOW = Date.UTC(2030, 2, 4, 12);
const PREF = { preferredFocusMinutes: 150 };

function fresh() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  return db;
}
const reading = (db, id, now = NOW) => readTriggers(db, now, PREF).find((r) => r.id === id);
const kv = (db, key, value) => db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
let nudgeN = 0;
const nudge = (db, { kind, subject = 't1', fact = 'f1', sent }) => db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, sent_at, created_at, updated_at)
  VALUES (@id, @id, @kind, 'task', @subject, @fact, 2, @sent, @sent, 't', 'b', 'd', '[]', 'sent', @sent, @sent, @sent)`).run({ id: `n${++nudgeN}`, kind, subject, fact, sent });
let planN = 0;
const plan = (db, { ms = 10, moved = 0, issues = [], reason = 'task.changed', at = NOW - DAY } = {}) => db.prepare('INSERT INTO plans (id, created_at, reason, summary, duration_ms) VALUES (?, ?, ?, ?, ?)')
  .run(`p${++planN}`, at, reason, JSON.stringify({ health: {}, issues, counts: {}, moved_minutes: moved }), ms);
let journalN = 0;
const line = (db, verb, ts = NOW - DAY) => db.prepare("INSERT INTO journal (id, ts, actor, verb, summary) VALUES (?, ?, 'user', ?, 's')").run(`j${++journalN}`, ts, verb);
let taskN = 0;
const task = (db, fields = {}) => {
  const id = `t${++taskN}`;
  db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, created_at, updated_at, version, project_id, deadline_ts, status)
    VALUES (@id, 'T', 'work', @minutes, 1, 1, 1, @project, @deadline, @status)`).run({ id, minutes: 60, project: null, deadline: null, status: 'todo', ...fields });
  return id;
};
let sessionN = 0;
const session = (db, { minutes, endedHow = 'ended', interruptions = 0, ended = NOW - DAY }) => {
  const t = task(db);
  db.prepare(`INSERT INTO focus_sessions (id, task_id, state, started_at, planned_end, settled_at, created_at, ended_at, ended_how, interruptions, active_ms)
    VALUES (?, ?, 'ended', ?, ?, ?, ?, ?, ?, ?, ?)`).run(`s${++sessionN}`, t, ended - minutes * MIN, ended, ended, ended, ended, endedHow, interruptions, minutes * MIN);
};
const times = (n, fn) => { for (let i = 0; i < n; i++) fn(i); };

test('every reading names its id, what it parks, numbers, whether there is enough, whether it fired and what it reopens', () => {
  const all = readTriggers(fresh(), NOW, PREF);
  assert.deepEqual(all.map((r) => r.id), TRIGGER_IDS);
  for (const r of all) {
    assert.deepEqual(Object.keys(r).sort(), ['enough', 'fired', 'id', 'parks', 'reopens', 'value']);
    assert.ok(Array.isArray(r.parks) && r.parks.length > 0 && r.parks.every(Number.isInteger), r.id);
    assert.equal(typeof r.reopens, 'string');
  }
});

test('recall_misses: nothing there, under, at the threshold', () => {
  const db = fresh();
  assert.deepEqual([reading(db, 'recall_misses').enough, reading(db, 'recall_misses').fired], [false, false]);
  kv(db, 'memory_searches', RECALL_SEARCHES);
  kv(db, 'memory_misses', Math.ceil(RECALL_SEARCHES * RECALL_MISS_SHARE) - 1);
  assert.deepEqual([reading(db, 'recall_misses').enough, reading(db, 'recall_misses').fired], [true, false]);
  kv(db, 'memory_misses', Math.ceil(RECALL_SEARCHES * RECALL_MISS_SHARE));
  assert.deepEqual(reading(db, 'recall_misses').value, { searches: RECALL_SEARCHES, misses: Math.ceil(RECALL_SEARCHES * RECALL_MISS_SHARE) });
  assert.equal(reading(db, 'recall_misses').fired, true);
});

test('memory_size: nothing there, under, at the threshold', () => {
  const db = fresh();
  assert.deepEqual([reading(db, 'memory_size').enough, reading(db, 'memory_size').fired, reading(db, 'memory_size').value.memories], [true, false, 0]);
  const add = db.prepare("INSERT INTO memories (id, text, created_at, updated_at) VALUES (?, 'm', 1, 1)");
  db.transaction(() => times(MEMORY_SIZE - 1, (i) => add.run(`m${i}`)))();
  assert.equal(reading(db, 'memory_size').fired, false);
  add.run('last');
  assert.equal(reading(db, 'memory_size').fired, true);
});

test('memory_size counts project ideas beside memories (parked row 2: 20 ideas or 200 memories); model_reached says 0 can mean auto-create is off', () => {
  const db = fresh();
  assert.equal(reading(db, 'memory_size').value.ideas, 0);
  const project = db.prepare("INSERT INTO projects (id, name, status, created_at) VALUES (?, 'P', ?, 1)");
  project.run('i1', 'idea');
  project.run('i2', 'idea');
  project.run('a1', 'active');
  assert.deepEqual(reading(db, 'memory_size').value, { memories: 0, ideas: 2 });
  assert.match(reading(db, 'model_reached').reopens, /0 can also mean auto-create is off/);
});

test('untold_give_ups: nothing there, under, at the threshold', () => {
  const db = fresh();
  assert.deepEqual([reading(db, 'untold_give_ups').fired, reading(db, 'untold_give_ups').value.untold], [false, 0]);
  nudge(db, { kind: 'at_risk', subject: 'a', sent: NOW - DAY });
  assert.deepEqual([reading(db, 'untold_give_ups').fired, reading(db, 'untold_give_ups').value.untold], [false, 1]);
  nudge(db, { kind: 'at_risk', subject: 'b', sent: NOW - DAY });
  assert.deepEqual(reading(db, 'untold_give_ups').value, { at_risk_said: 2, untold: UNTOLD_FIRES });
  assert.equal(reading(db, 'untold_give_ups').fired, true);
});

test('an at-risk with a last call said before it is not counted; one said after it is', () => {
  const db = fresh();
  nudge(db, { kind: 'last_call', subject: 'a', fact: 'f', sent: NOW - 2 * DAY });
  nudge(db, { kind: 'at_risk', subject: 'a', fact: 'f', sent: NOW - DAY });
  nudge(db, { kind: 'at_risk', subject: 'b', fact: 'f', sent: NOW - 2 * DAY });
  nudge(db, { kind: 'last_call', subject: 'b', fact: 'f', sent: NOW - DAY });
  // Another date of the same task: its last call does not tell this one.
  nudge(db, { kind: 'last_call', subject: 'c', fact: 'other', sent: NOW - 3 * DAY });
  nudge(db, { kind: 'at_risk', subject: 'c', fact: 'f', sent: NOW - DAY });
  assert.deepEqual(reading(db, 'untold_give_ups').value, { at_risk_said: 3, untold: 2 });
});

test('a row older than 28 days is not counted', () => {
  const db = fresh();
  const old = NOW - WINDOW_DAYS * DAY - MIN;
  nudge(db, { kind: 'at_risk', subject: 'a', sent: old });
  line(db, 'block.pin', old);
  line(db, 'day.reset', old);
  line(db, 'capture.sort', old);
  session(db, { minutes: 50, ended: old });
  for (const id of ['untold_give_ups', 'pins', 'resets', 'model_reached']) assert.ok(Object.values(reading(db, id).value).every((v) => v === 0), id);
  assert.equal(reading(db, 'session_length').value.sessions, 0);
});

test('plan_cost: nothing there, under, at the threshold (the highest but one)', () => {
  const db = fresh();
  assert.deepEqual([reading(db, 'plan_cost').enough, reading(db, 'plan_cost').fired], [false, false]);
  times(PLANS_ENOUGH - 1, () => plan(db, { ms: 20 }));
  plan(db, { ms: 900 });
  assert.deepEqual([reading(db, 'plan_cost').enough, reading(db, 'plan_cost').fired, reading(db, 'plan_cost').value.second_highest_ms], [true, false, 20]);
  plan(db, { ms: PLAN_COST_MS + 1 });
  assert.equal(reading(db, 'plan_cost').fired, true);
  assert.deepEqual(reading(db, 'plan_cost').value, { plans: PLANS_ENOUGH + 1, second_highest_ms: PLAN_COST_MS + 1 });
});

test('plan_churn: nothing there, under, at the threshold', () => {
  const db = fresh();
  assert.deepEqual([reading(db, 'plan_churn').enough, reading(db, 'plan_churn').fired], [false, false]);
  const n = 10;
  const over = Math.floor(n * CHURN_SHARE);
  times(n - over, () => plan(db, { moved: CHURN_MINUTES }));
  times(over, () => plan(db, { moved: CHURN_MINUTES + 1, reason: 'tick' }));
  assert.deepEqual([reading(db, 'plan_churn').enough, reading(db, 'plan_churn').fired], [true, false]);
  assert.deepEqual(reading(db, 'plan_churn').value, { plans: n, over: over, over_by_reason: { tick: over } });
  plan(db, { moved: CHURN_MINUTES + 1 });
  assert.equal(reading(db, 'plan_churn').fired, true);
});

test('plan_churn: a reason that is not one of Flow\'s own is counted as other', () => {
  const db = fresh();
  times(PLANS_ENOUGH, () => plan(db, { moved: CHURN_MINUTES + 1, reason: 'mksecretword' }));
  plan(db, { moved: CHURN_MINUTES + 1, reason: 'manual' });
  plan(db, { moved: CHURN_MINUTES + 1, reason: 'task.changed' });
  assert.deepEqual(reading(db, 'plan_churn').value.over_by_reason, { other: PLANS_ENOUGH, manual: 1, 'task.changed': 1 });
});

test('plan_churn: every reason replan is called with in src is one of Flow\'s own', () => {
  const dir = path.resolve(import.meta.dirname, '../../src');
  const files = fs.readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.js'));
  const reasons = new Set(files.flatMap((f) => [...fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/(?:replan(?:Now)?\((?:db, )?|planAfter\(db, )'([^']+)'/g)].map((m) => m[1])));
  for (const r of ['tick', 'retry']) reasons.add(r);
  assert.ok(reasons.size >= 10, [...reasons].join(', '));
  const db = fresh();
  for (const reason of reasons) plan(db, { moved: CHURN_MINUTES + 1, reason });
  assert.deepEqual(Object.keys(reading(db, 'plan_churn').value.over_by_reason).sort(), [...reasons].sort());
});

test('hard_misses: nothing there, then a count that never fires by itself', () => {
  const db = fresh();
  assert.deepEqual([reading(db, 'hard_misses').enough, reading(db, 'hard_misses').fired], [false, false]);
  times(PLANS_ENOUGH, (i) => plan(db, { issues: i < 4 ? [{ kind: 'hard_deadline_miss', task_id: 't' }] : [{ kind: 'no_room_in_horizon', task_id: 't' }] }));
  assert.deepEqual(reading(db, 'hard_misses').value, { plans: PLANS_ENOUGH, with_hard_miss: 4 });
  assert.deepEqual([reading(db, 'hard_misses').enough, reading(db, 'hard_misses').fired], [true, false]);
});

test('pins: nothing there, under, at the threshold', () => {
  const db = fresh();
  assert.deepEqual([reading(db, 'pins').enough, reading(db, 'pins').fired, reading(db, 'pins').value.pins], [true, false, 0]);
  times(PINS_FIRE, () => line(db, 'block.pin'));
  line(db, 'block.unpin');
  assert.equal(reading(db, 'pins').fired, false);
  line(db, 'block.pin');
  assert.deepEqual([reading(db, 'pins').value.pins, reading(db, 'pins').fired], [PINS_FIRE + 1, true]);
});

test('session_length: nothing there, inside the band, outside it', () => {
  const db = fresh();
  assert.deepEqual([reading(db, 'session_length').enough, reading(db, 'session_length').fired], [false, false]);
  times(SESSIONS_ENOUGH, () => session(db, { minutes: 150 * SESSION_LOW }));
  // Only one the owner stopped counts: neither one ended by marking the task done (counted apart), a
  // lapsed, an abandoned, one closed by the clock nor an interrupted one does.
  session(db, { minutes: 10, endedHow: 'done' });
  for (const endedHow of ['lapsed', 'abandoned', 'closed']) session(db, { minutes: 10, endedHow });
  session(db, { minutes: 10, interruptions: 1 });
  assert.deepEqual(reading(db, 'session_length').value, { sessions: SESSIONS_ENOUGH, median_minutes: 105, preferred_minutes: 150, ended_by_done: 1 });
  assert.deepEqual([reading(db, 'session_length').enough, reading(db, 'session_length').fired], [true, false]);
  const db2 = fresh();
  times(SESSIONS_ENOUGH, () => session(db2, { minutes: 104 }));
  assert.equal(reading(db2, 'session_length').fired, true);
  const db3 = fresh();
  times(SESSIONS_ENOUGH, () => session(db3, { minutes: 150 * SESSION_HIGH + 1 }));
  assert.equal(reading(db3, 'session_length').fired, true);
});

test('session_length: a session ended by marking the task done is not one the owner stopped', () => {
  // Twelve stopped at the preferred length and twelve of ten minutes ended by marking the task done:
  // the median is the stopped ones', so nothing fired.
  const db = fresh();
  times(12, () => session(db, { minutes: 150 }));
  times(12, () => session(db, { minutes: 10, endedHow: 'done' }));
  const r = reading(db, 'session_length');
  assert.deepEqual([r.fired, r.value.sessions, r.value.ended_by_done], [false, 12, 12]);
});

test('margin_at_cap: nothing there, under, at the cap', () => {
  const db = fresh();
  assert.deepEqual([reading(db, 'margin_at_cap').enough, reading(db, 'margin_at_cap').fired], [false, false]);
  const learned = db.prepare("INSERT INTO learned (scope, key, percent, observed, median_x100, updated_at) VALUES ('project', ?, ?, 5, 100, 1)");
  learned.run('a', MARGIN_CAP - 1);
  assert.deepEqual([reading(db, 'margin_at_cap').enough, reading(db, 'margin_at_cap').fired], [true, false]);
  learned.run('b', MARGIN_CAP);
  assert.deepEqual(reading(db, 'margin_at_cap').value, { rows: 2, at_cap: 1 });
  assert.equal(reading(db, 'margin_at_cap').fired, true);
});

test('no_time_ahead: nothing there, then a count that never fires by itself', () => {
  const db = fresh();
  assert.deepEqual([reading(db, 'no_time_ahead').enough, reading(db, 'no_time_ahead').fired], [false, false]);
  const project = db.prepare("INSERT INTO projects (id, name, status, created_at) VALUES (?, 'P', ?, 1)");
  project.run('a', 'active');
  project.run('b', 'active');
  project.run('c', 'paused');
  task(db, { project: 'a' });
  const planned = task(db, { project: 'b' });
  task(db, { project: 'c' });
  db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq) VALUES ('k', ?, ?, ?, 0)").run(planned, NOW + DAY, NOW + DAY + 60 * MIN);
  assert.deepEqual(reading(db, 'no_time_ahead').value, { active_projects: 2, no_time_ahead: 1 });
  assert.deepEqual([reading(db, 'no_time_ahead').enough, reading(db, 'no_time_ahead').fired], [true, false]);
});

test('resets and model_reached: counts in 28 days that never fire by themselves', () => {
  const db = fresh();
  assert.deepEqual([reading(db, 'resets').value, reading(db, 'model_reached').value], [{ resets: 0 }, { sorted: 0 }]);
  line(db, 'day.reset');
  times(3, () => line(db, 'capture.sort'));
  assert.deepEqual([reading(db, 'resets').value, reading(db, 'model_reached').value], [{ resets: 1 }, { sorted: 3 }]);
  assert.ok(['resets', 'model_reached'].every((id) => reading(db, id).enough && !reading(db, id).fired));
});

test('a database from before a table existed says unavailable for that reading and reads the rest', () => {
  const db = fresh();
  db.pragma('foreign_keys = OFF');
  db.exec('DROP TABLE learned; DROP TABLE memories');
  const all = readTriggers(db, NOW, PREF);
  for (const id of ['margin_at_cap', 'memory_size']) assert.deepEqual(all.find((r) => r.id === id), { ...all.find((r) => r.id === id), enough: false, fired: false, value: { unavailable: true } }, id);
  assert.equal(all.find((r) => r.id === 'pins').enough, true);
  // A column the schema lacks, likewise (the table made again without it).
  db.exec('DROP TABLE focus_sessions; CREATE TABLE focus_sessions (id TEXT PRIMARY KEY, ended_how TEXT, ended_at INTEGER, active_ms INTEGER)');
  assert.deepEqual(reading(db, 'session_length').value, { unavailable: true });
});

const MARK = 'MKTRIGGERTEXT';
test('no value is a string but for unavailable', () => {
  const db = fresh();
  db.pragma('foreign_keys = OFF');
  // Every text column of every table, filled with marker text, around rows each reading counts.
  times(30, () => nudge(db, { kind: 'at_risk', subject: `${MARK}s`, fact: `${MARK}f`, sent: NOW - DAY }));
  times(12, () => plan(db, { moved: 90, reason: `${MARK}reason`, issues: [{ kind: 'hard_deadline_miss', task_id: MARK }] }));
  times(12, () => session(db, { minutes: 90 }));
  line(db, 'block.pin');
  db.prepare("INSERT INTO learned (scope, key, percent, observed, median_x100, updated_at) VALUES (?, ?, 160, 5, 100, 1)").run(MARK, MARK);
  db.prepare("INSERT INTO projects (id, name, status, created_at) VALUES (?, ?, 'active', 1)").run(MARK, MARK);
  db.prepare("INSERT INTO memories (id, text, created_at, updated_at) VALUES (?, ?, 1, 1)").run(MARK, MARK);
  kv(db, 'memory_searches', 40);
  kv(db, 'memory_misses', 20);
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
    const text = db.prepare(`PRAGMA table_info("${name}")`).all().filter((c) => /TEXT/i.test(c.type) && !c.pk);
    for (const c of text) db.prepare(`UPDATE "${name}" SET "${c.name}" = ? || "${c.name}" WHERE "${c.name}" IS NOT NULL AND "${c.name}" NOT IN ('at_risk', 'last_call', 'sent', 'block.pin', 'ended', 'active', 'project')`).run(MARK);
  }
  const all = readTriggers(db, NOW, PREF);
  assert.ok(!JSON.stringify(all).includes(MARK), JSON.stringify(all));
  assert.ok(!triggerLines(all).join('\n').includes(MARK));
  const strings = (v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
  for (const r of all) assert.deepEqual(strings(r.value), [], r.id);
  assert.ok(all.some((r) => r.fired), 'the rows were read');
});

test('triggers.js imports nothing that acts', () => {
  const text = fs.readFileSync(path.join(import.meta.dirname, '../../src/triggers.js'), 'utf8');
  const imports = text.split('\n').filter((l) => /^import /.test(l));
  for (const banned of ['scheduler', 'nudge-store', 'llm', '/ai', 'ha-adapter', 'sync', 'db.js', 'node:net', 'node:http', 'node:child_process']) {
    assert.ok(!imports.some((l) => l.includes(banned)), `${banned}: ${imports.join(' | ')}`);
  }
  assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE)\b/.test(text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')), 'every query is a SELECT');
});

test('triggerLines: one line per reading, said as fired, not fired or not enough to say', () => {
  const db = fresh();
  kv(db, 'memory_searches', 40);
  kv(db, 'memory_misses', 20);
  const lines = triggerLines(readTriggers(db, NOW, PREF));
  assert.equal(lines.length, TRIGGER_IDS.length);
  assert.match(lines[0], /^fired: recall_misses \(parks 1, 2\): searches 40, misses 20; /);
  assert.ok(lines.some((l) => /^not enough to say: plan_cost /.test(l)));
  assert.ok(lines.some((l) => /^not fired: memory_size /.test(l)));
  assert.ok(lines.some((l) => /^not fired: pins .*: unavailable|^not fired: pins \(parks 4\): pins 0; /.test(l)));
  db.exec('DROP TABLE memories');
  assert.ok(triggerLines(readTriggers(db, NOW, PREF)).some((l) => /^not enough to say: memory_size \(parks 1, 2\): unavailable; /.test(l)));
});

test('the twin: a simulated owner\'s database is the same, row for row, after a reading', () => {
  // Two weeks of the learning simulation's owner (tasks, sessions, plans, learned rows, journal, a project).
  const { db } = simulate({ bias: flat(1.3), weeks: 2 });
  const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(({ name }) => {
    const rows = db.prepare(`SELECT * FROM "${name}"`).all();
    return [name, rows.length, createHash('sha256').update(JSON.stringify(rows)).digest('hex')];
  });
  const before = tables();
  assert.ok(before.filter(([, n]) => n > 0).length >= 6, 'the database is not trivial');
  const all = readTriggers(db, Date.UTC(2030, 0, 21), PREF);
  // The simulated owner ends each session by marking its task done: read, and counted apart.
  assert.ok(all.find((r) => r.id === 'session_length').value.ended_by_done >= SESSIONS_ENOUGH, 'sessions were read');
  assert.deepEqual(tables(), before);
  closeAll();
});

/** A nudge said with its own reason (the terms a last call was said with). */
const saidWith = (db, { kind, subject = 't1', fact = 'f1', sent, reason = '[]' }) => db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, sent_at, created_at, updated_at)
  VALUES (@id, @id, @kind, 'task', @subject, @fact, 2, @sent, @sent, 't', 'b', 'd', @reason, 'sent', @sent, @sent, @sent)`).run({ id: `n${++nudgeN}`, kind, subject, fact, sent, reason });
const nowSaid = (firm) => JSON.stringify([{ term: 'latest_start', at: NOW - 2 * DAY, now: true, firm }]);

test('kept_blocks_cost (T1): nothing there, under, at the threshold: fired', () => {
  const db = fresh();
  assert.deepEqual([reading(db, 'kept_blocks_cost').value, reading(db, 'kept_blocks_cost').fired], [{ at_risk_said: 0, lost_after_now_not_firm: 0 }, false]);
  saidWith(db, { kind: 'last_call', subject: 'a', sent: NOW - 3 * DAY, reason: nowSaid(false) });
  saidWith(db, { kind: 'at_risk', subject: 'a', sent: NOW - 2 * DAY });
  assert.deepEqual([reading(db, 'kept_blocks_cost').value, reading(db, 'kept_blocks_cost').fired], [{ at_risk_said: 1, lost_after_now_not_firm: 1 }, false]);
  saidWith(db, { kind: 'last_call', subject: 'b', sent: NOW - 3 * DAY, reason: nowSaid(false) });
  saidWith(db, { kind: 'at_risk', subject: 'b', sent: NOW - 2 * DAY });
  assert.deepEqual(reading(db, 'kept_blocks_cost').value, { at_risk_said: 2, lost_after_now_not_firm: KEPT_BLOCKS_FIRES });
  assert.equal(reading(db, 'kept_blocks_cost').fired, true);
  assert.equal(reading(db, 'kept_blocks_cost').enough, true);
});

test('kept_blocks_cost (T1): a firm now is not counted; a last call that was not now is not counted', () => {
  const db = fresh();
  saidWith(db, { kind: 'last_call', subject: 'a', sent: NOW - 3 * DAY, reason: nowSaid(true) });
  saidWith(db, { kind: 'at_risk', subject: 'a', sent: NOW - 2 * DAY });
  saidWith(db, { kind: 'last_call', subject: 'b', sent: NOW - 3 * DAY, reason: JSON.stringify([{ term: 'latest_start', at: NOW, now: false, firm: false }]) });
  saidWith(db, { kind: 'at_risk', subject: 'b', sent: NOW - 2 * DAY });
  saidWith(db, { kind: 'last_call', subject: 'c', sent: NOW - 3 * DAY, reason: JSON.stringify([{ term: 'deadline', at: NOW }]) });
  saidWith(db, { kind: 'at_risk', subject: 'c', sent: NOW - 2 * DAY });
  assert.deepEqual(reading(db, 'kept_blocks_cost').value, { at_risk_said: 3, lost_after_now_not_firm: 0 });
});

test('kept_blocks_cost (T1): a last call said after the at-risk is not counted; only the newest before it is read', () => {
  const db = fresh();
  saidWith(db, { kind: 'at_risk', subject: 'a', sent: NOW - 3 * DAY });
  saidWith(db, { kind: 'last_call', subject: 'a', sent: NOW - 2 * DAY, reason: nowSaid(false) });
  // b: an older "now, not firm", then a newer firm one before the at-risk: the newer is what was said last.
  saidWith(db, { kind: 'last_call', subject: 'b', sent: NOW - 5 * DAY, reason: nowSaid(false) });
  saidWith(db, { kind: 'last_call', subject: 'b', sent: NOW - 4 * DAY, reason: nowSaid(true) });
  saidWith(db, { kind: 'at_risk', subject: 'b', sent: NOW - 3 * DAY });
  // c: another date of the same task does not tell this one.
  saidWith(db, { kind: 'last_call', subject: 'c', fact: 'other', sent: NOW - 5 * DAY, reason: nowSaid(false) });
  saidWith(db, { kind: 'at_risk', subject: 'c', sent: NOW - 3 * DAY });
  // d: an at-risk older than the window is not read.
  saidWith(db, { kind: 'last_call', subject: 'd', sent: NOW - 40 * DAY, reason: nowSaid(false) });
  saidWith(db, { kind: 'at_risk', subject: 'd', sent: NOW - 30 * DAY });
  assert.deepEqual(reading(db, 'kept_blocks_cost').value, { at_risk_said: 3, lost_after_now_not_firm: 0 });
});

test('kept_blocks_cost (T1): a reason that is not JSON, or not a list, makes the reading unavailable and the rest read', () => {
  for (const reason of ['not json', '{"term":"latest_start"}']) {
    const db = fresh();
    saidWith(db, { kind: 'last_call', subject: 'a', sent: NOW - 3 * DAY, reason });
    saidWith(db, { kind: 'at_risk', subject: 'a', sent: NOW - 2 * DAY });
    const r = reading(db, 'kept_blocks_cost');
    assert.deepEqual([r.value, r.enough, r.fired], [{ unavailable: true }, false, false], reason);
    assert.equal(reading(db, 'untold_give_ups').value.at_risk_said, 1, 'the others read');
  }
});

test('db_size (T1): the database\'s pages, under the threshold; at it: fired', () => {
  const db = fresh();
  const r = reading(db, 'db_size');
  assert.equal(r.value.bytes, db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true }));
  assert.ok(r.value.bytes > 0);
  assert.deepEqual([r.enough, r.fired], [true, false]);
  // At the threshold: a database whose pages are counted as that many bytes.
  const big = { pragma: (p) => (p === 'page_count' ? DB_SIZE_BYTES / 4096 : 4096), prepare: (...a) => db.prepare(...a) };
  const at = readTriggers(big, NOW, PREF).find((x) => x.id === 'db_size');
  assert.deepEqual([at.value.bytes, at.fired], [DB_SIZE_BYTES, true]);
  const under = { pragma: (p) => (p === 'page_count' ? DB_SIZE_BYTES / 4096 - 1 : 4096), prepare: (...a) => db.prepare(...a) };
  assert.equal(readTriggers(under, NOW, PREF).find((x) => x.id === 'db_size').fired, false);
  // The size from which the daily check reads only the copy's header (backup.js): one threshold.
  assert.deepEqual([DB_SIZE_BYTES, CHECK_BYTES], [64 * 1024 * 1024, 64 * 1024 * 1024]);
});

test('kept_blocks_cost (T1): of two last calls said at the same moment, the one written last is read', () => {
  const db = fresh();
  saidWith(db, { kind: 'last_call', subject: 'a', sent: NOW - 3 * DAY, reason: nowSaid(true) });
  saidWith(db, { kind: 'last_call', subject: 'a', sent: NOW - 3 * DAY, reason: nowSaid(false) });
  saidWith(db, { kind: 'at_risk', subject: 'a', sent: NOW - 2 * DAY });
  saidWith(db, { kind: 'last_call', subject: 'b', sent: NOW - 3 * DAY, reason: nowSaid(false) });
  saidWith(db, { kind: 'last_call', subject: 'b', sent: NOW - 3 * DAY, reason: nowSaid(true) });
  saidWith(db, { kind: 'at_risk', subject: 'b', sent: NOW - 2 * DAY });
  assert.deepEqual(reading(db, 'kept_blocks_cost').value, { at_risk_said: 2, lost_after_now_not_firm: 1 });
});
