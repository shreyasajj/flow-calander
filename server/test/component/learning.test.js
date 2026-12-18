// Component: what is learned, over HTTP on a real server (docs/superpowers/plans/2026-12-18-phase-11.md,
// Task 5). A data directory is seeded before the start with five tasks of one project finished on
// Monday at 1.6 times their estimates, in sessions begun on this version, and a dated task of that
// project; the server starts on Tuesday at a pinned instant. Its first tick works the day out and
// Today's row carries it (the wiring); the route's shapes and refusals; Forget at once, and its undo
// (LR9); reading writes nothing (LR10); no token reaches the routes and status names nothing (LR12);
// the switch is the profile's, in the autonomy table. Task 8: the last seven days, read and said.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, waitFor, quiet } from '../support/server.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { writeProfile } from '../../src/profile.js';
import { pinnedClock } from '../support/clock.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
/** Monday 7 January 2030, 00:00 UTC; the server starts on Tuesday at 15:00. */
const MONDAY = Date.UTC(2030, 0, 7);
const AT = MONDAY + 24 * H + 15 * H;
const PROJECT = 'Walnut press';
const SAID = `Flow allows 50% more time here: when this was set on Tuesday 8 January, the last 5 finished tasks in ‘${PROJECT}’ had taken about 1.6 times their estimates.`;

let server;
let dataDir;
let started;
/** The server's now, near enough: the pinned moment and the time run since it started. */
const serverNow = () => AT + (Date.now() - started);
const send = (method, p, body) => server.api(p, { method, body });
const look = (sql, ...args) => {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    return db.prepare(sql).all(...args);
  } finally {
    db.close();
  }
};
const revision = async () => (await server.api('/revision')).data.revision;
const plan = () => JSON.stringify([look('SELECT id FROM plans ORDER BY rowid'), look('SELECT * FROM schedule_blocks ORDER BY id')]);
const press = async () => (await server.api('/obligations')).data.obligations.find((o) => o.id === 'oil');

/** The data directory: a project, its dated task, and five of its tasks finished on Monday in sessions begun on this version. */
function seed() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-learning-'));
  const db = new Database(path.join(dir, 'flow.db'));
  db.pragma('journal_mode = WAL');
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO settings (key, value) VALUES ('seeded', '1')").run();
  writeProfile(db, { values: { day_shape: false } }, { now: 0 });
  db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1)').run('p1', PROJECT);
  db.prepare("INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, project_id, created_at) VALUES ('oil', 'Oil the press', 'work', 120, 30, ?, 'hard', 'p1', 1)")
    .run(MONDAY + 3 * 24 * H + 12 * H);
  for (let i = 0; i < 5; i++) {
    const end = MONDAY + (10 + 2 * i) * H;
    db.prepare("INSERT INTO tasks (id, title, category, duration_minutes, done_minutes, status, completed_at, project_id, created_at) VALUES (?, ?, 'work', 60, 96, 'done', ?, 'p1', 1)").run(`d${i}`, `Press batch ${i}`, end);
    db.prepare(`INSERT INTO focus_sessions (id, task_id, state, open, ended_how, started_at, planned_end, until, ended_at, settled_at, active_ms, counted_minutes, estimate_minutes, done_before_minutes, created_at)
      VALUES (?, ?, 'ended', NULL, 'done', ?, ?, ?, ?, ?, ?, 96, 60, 0, ?)`).run(`s${i}`, `d${i}`, end - 96 * MIN, end, end, end, end, 96 * MIN, end - 96 * MIN);
  }
  db.close();
  return dir;
}

before(async () => {
  dataDir = seed();
  server = await startServer({ APP_PASSWORD: 'pw', ...pinnedClock(AT) }, { dataDir });
  started = Date.now();
  await waitFor(() => look("SELECT value FROM kv WHERE key = 'learning_day'")[0]?.value === '2030-01-08', { what: 'the first working-out' });
});
after(async () => {
  await server?.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('the first tick after the start works the day out, and Today\'s row carries it', async () => {
  assert.deepEqual(look('SELECT scope, key, percent, observed, median_x100, previous FROM learned'), [{ scope: 'project', key: 'p1', percent: 50, observed: 5, median_x100: 160, previous: 0 }]);
  const [line] = look("SELECT actor, policy, summary FROM journal WHERE verb = 'learning.adjust'");
  assert.deepEqual(line, { actor: 'system', policy: 'learning.adjust', summary: `More time before a date for ‘${PROJECT}’: its last 5 finished tasks took about 1.6 times their estimates.` });
  const today = (await server.api('/today')).data;
  const row = today.obligations.find((o) => o.id === 'oil');
  assert.equal(row.margin_percent, 50);
  assert.deepEqual({ ...row.margin_learned, changed_at: undefined }, { scope: 'project', key: 'p1', name: PROJECT, percent: 50, observed: 5, median_x100: 160, changed_at: undefined, said: SAID,
    short: `Earlier because work in ‘${PROJECT}’ has run about 1.6 times over.` });
  assert.equal(today.can.learning, true);
});

test('GET /api/learning: the switch, the stated margin, the day and what is in force, in words', async () => {
  const { status, data } = await server.api('/learning');
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(data).sort(), ['day', 'enabled', 'margin_percent', 'values']);
  assert.deepEqual([data.enabled, data.margin_percent, data.day], [true, 25, '2030-01-08']);
  assert.deepEqual(data.values.map(({ changed_at: _c, ...v }) => v), [{ scope: 'project', key: 'p1', name: PROJECT, percent: 50, in_force: true, observed: 5, median_x100: 160, previous: 0, said: SAID }]);
});

test('POST /api/learning/reset refuses what it does not know, with the field, and writes nothing', async () => {
  const count = look('SELECT COUNT(*) AS n FROM journal')[0].n;
  for (const [body, fields] of [[{ scope: 'task', key: 'x' }, { scope: 'invalid' }], [{ scope: 'project', key: 'nope' }, { key: 'unknown' }], [{ scope: 'project' }, { key: 'required' }], [{ key: 'p1' }, { scope: 'required' }], [{ scope: 'context', key: 3 }, { key: 'invalid' }]]) {
    const { status, data } = await send('POST', '/learning/reset', body);
    assert.equal(status, 400, JSON.stringify(body));
    assert.deepEqual([data.code, data.fields], ['invalid_request', fields]);
  }
  assert.equal(look('SELECT COUNT(*) AS n FROM journal')[0].n, count);
  // A kind with nothing learned: nothing to forget, nothing written.
  assert.deepEqual((await send('POST', '/learning/reset', { scope: 'context', key: 'errand' })).data, { ok: true, removed: 0, journal: null });
  assert.equal(look('SELECT COUNT(*) AS n FROM journal')[0].n, count);
});

test('LR10: reading writes nothing and moves no revision', async () => {
  await quiet(server);
  const [rev, count, rows] = [await revision(), look('SELECT COUNT(*) AS n FROM journal')[0].n, JSON.stringify(look('SELECT * FROM learned'))];
  for (const p of ['/learning', '/today', '/obligations', '/status']) assert.equal((await server.api(p)).status, 200);
  assert.deepEqual([await revision(), look('SELECT COUNT(*) AS n FROM journal')[0].n, JSON.stringify(look('SELECT * FROM learned'))], [rev, count, rows]);
});

test('status counts what is in force and names nothing; no token reaches the routes (LR12)', async () => {
  const status = (await server.api('/status')).data;
  assert.deepEqual(status.learning, { enabled: true, in_force: 1 });
  const token = (await send('POST', '/tokens', { name: 'Hall speaker', scopes: ['say', 'read', 'capture', 'notify'] })).data.token;
  const as = (p, method = 'GET', body) => server.api(p, { method, body, auth: false, headers: { Authorization: `Bearer ${token}` } });
  const read = await as('/status');
  assert.equal(read.status, 200);
  assert.deepEqual(read.data.learning, { enabled: true, in_force: 1 });
  const text = JSON.stringify(read.data);
  assert.ok(!text.includes(PROJECT) && !text.includes('1.6') && !text.includes('"percent"'), text);
  for (const [p, method, body] of [['/learning', 'GET'], ['/learning/reset', 'POST', {}]]) assert.equal((await as(p, method, body)).status, 403, p);
  assert.deepEqual(look('SELECT COUNT(*) AS n FROM learned WHERE percent = 50')[0].n, 1, 'nothing forgotten by a token');
});

test('LR9: Forget is at once and stores no plan; its undo puts the row back and plans nothing; a second undo is refused', async () => {
  const [stored, rev] = [plan(), await revision()];
  const { status, data } = await send('POST', '/learning/reset', { scope: 'project', key: 'p1' });
  assert.equal(status, 200);
  assert.deepEqual([data.ok, data.removed, data.journal.summary], [true, 1, `Cleared what was learned for ‘${PROJECT}’.`]);
  const row = await press();
  assert.deepEqual([row.margin_percent, row.margin_learned], [25, undefined], 'at once');
  assert.deepEqual((await server.api('/learning')).data.values, []);
  assert.deepEqual((await server.api('/status')).data.learning, { enabled: true, in_force: 0 });
  assert.ok((await revision()) > rev, 'an open page reads again');
  assert.equal(plan(), stored, 'no plan is stored');
  const [line] = look("SELECT actor, kind, undoable, entity_type, entity_id FROM journal WHERE verb = 'learning.reset'");
  assert.deepEqual(line, { actor: 'user', kind: 'action', undoable: 1, entity_type: 'project', entity_id: 'p1' });
  const undone = await send('POST', `/journal/${data.journal.id}/undo`);
  assert.equal(undone.status, 200, JSON.stringify(undone.data));
  assert.equal((await press()).margin_learned.said, SAID);
  assert.equal((await server.api('/learning')).data.values.length, 1);
  assert.equal(plan(), stored, 'the undo stores no plan');
  const again = await send('POST', `/journal/${data.journal.id}/undo`);
  assert.deepEqual([again.status, again.data.code], [409, 'already_undone']);
  await quiet(server);
});

test('the switch through PUT /api/profile is in the autonomy table, and takes effect at once both ways', async () => {
  const cls = (await server.api('/autonomy')).data.classes.find((c) => c.class === 'learning.adjust');
  assert.deepEqual([cls.level, cls.owner_can, cls.setting], ['auto', 'Switch it', { where: 'profile', key: 'learning.enabled' }]);
  assert.equal((await send('PUT', '/profile', { values: { 'learning.enabled': false } })).status, 200);
  assert.equal((await server.api('/autonomy')).data.classes.find((c) => c.class === 'learning.adjust').level, 'confirm');
  assert.deepEqual([(await press()).margin_percent, (await server.api('/learning')).data.enabled, (await server.api('/status')).data.learning], [25, false, { enabled: false, in_force: 0 }]);
  assert.equal((await send('PUT', '/profile', { values: { 'learning.enabled': true } })).status, 200);
  assert.equal((await press()).margin_percent, 50);
  await quiet(server);
});

// ---------- Task 8: the last seven days ----------

test('GET /api/briefing?kind=week: its shape; read, it writes nothing (LR10); can says week', async () => {
  await quiet(server);
  const [rev, count] = [await revision(), look('SELECT COUNT(*) AS n FROM journal')[0].n];
  const { status, data } = await server.api('/briefing?kind=week');
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(data).sort(), ['from', 'kind', 'lines', 'spoken', 'status', 'suggestion', 'to', 'unknowns']);
  assert.equal(data.kind, 'week');
  assert.equal(data.to - data.from, 7 * 24 * H);
  assert.deepEqual(data.lines.find((l) => l.term === 'week_done'), { term: 'week_done', count: 5, project: { id: 'p1', name: PROJECT, count: 5 }, said: `In the last seven days: 5 tasks done, 5 of them in ‘${PROJECT}’.` });
  assert.ok(data.lines.some((l) => l.term === 'week_learned'), JSON.stringify(data.lines));
  assert.ok(data.spoken.split(/\s+/).length < 60, data.spoken);
  assert.deepEqual([await revision(), look('SELECT COUNT(*) AS n FROM journal')[0].n], [rev, count]);
  assert.equal((await server.api('/today')).data.can.week, true);
});

test('"how did my week go": a say token is answered and stores its command row and nothing else; a read token is refused the briefing', async () => {
  await quiet(server);
  const say = (await send('POST', '/tokens', { name: 'Kitchen speaker', scopes: ['say'] })).data.token;
  const read = (await send('POST', '/tokens', { name: 'Wall panel', scopes: ['read'] })).data.token;
  const as = (token, p, method = 'GET', body) => server.api(p, { method, body, auth: false, headers: { Authorization: `Bearer ${token}` } });
  const before = { journal: look('SELECT COUNT(*) AS n FROM journal')[0].n, captures: look('SELECT COUNT(*) AS n FROM captures')[0].n, learned: JSON.stringify(look('SELECT * FROM learned')), plans: plan() };
  const { status, data } = await as(say, '/say', 'POST', { text: 'how did my week go' });
  assert.equal(status, 200, JSON.stringify(data));
  assert.equal(data.results[0].topic, 'brief_week');
  assert.equal(data.results[0].data.kind, 'week');
  assert.ok(data.spoken.startsWith('In the last seven days: 5 tasks done'), data.spoken);
  assert.deepEqual(look("SELECT kind, status FROM captures ORDER BY rowid DESC LIMIT 1"), [{ kind: 'command', status: 'processed' }]);
  assert.deepEqual({ journal: look('SELECT COUNT(*) AS n FROM journal')[0].n, captures: look('SELECT COUNT(*) AS n FROM captures')[0].n - 1, learned: JSON.stringify(look('SELECT * FROM learned')), plans: plan() }, before);
  assert.equal((await as(read, '/briefing?kind=week')).status, 403);
  assert.equal((await as(say, '/briefing?kind=week')).status, 403);
  await quiet(server);
});

test('a chore said from a phone\'s queue five days back is in the week; one nine days back is not', async () => {
  await quiet(server);
  for (const name of ['Fridge', 'Oven']) assert.equal((await send('POST', '/upkeep', { name, every_days: 30, minutes: 10 })).status, 201);
  assert.equal((await send('POST', '/say', { text: 'I cleaned the fridge', captured_at: serverNow() - 5 * 24 * H })).data.results[0].action, 'updated');
  assert.equal((await send('POST', '/say', { text: 'I cleaned the oven', captured_at: serverNow() - 9 * 24 * H })).data.results[0].action, 'updated');
  const home = (await server.api('/briefing?kind=week')).data.lines.find((l) => l.term === 'week_home');
  assert.deepEqual(home, { term: 'week_home', count: 1, said: 'At home: one thing done.' });
  await quiet(server);
});
