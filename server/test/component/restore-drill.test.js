// Component: the restore drill (Phase 14, B3), every server at a pinned clock and one at a time. A
// server is filled through its routes with one of everything a route can make; the next day its first
// tick writes the day's copy; the copy is put back into a fresh directory and over a damaged one by
// the restore command, a server is started on each, and every GET route reads as it did. The copy
// holds the owner's tables as stopped; the triggers script runs twice on a copy in WAL mode and leaves
// nothing beside it; and a copy taken before the day's deletes gives back what they deleted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { startServer, waitFor, quiet } from '../support/server.js';
import { startFakeModel } from '../support/fake-model.js';
import { pinnedClock, MONDAY_9 } from '../support/clock.js';
import { expressRoutes } from '../support/routes.js';
import { KEEPS } from '../../src/retention.js';

const H = 60 * 60 * 1000;
const DAY = 24 * H;
// 9:01: a minute past the seeded sample task's date (a day after Monday's start, to the millisecond),
// so every server started here reads it as passed.
const TUESDAY_9 = MONDAY_9 + DAY + 60 * 1000;
const PASSWORD = 'drill-secret';
const SCRIPTS = path.resolve(import.meta.dirname, '../../scripts');
const OWNERS = KEEPS[0].tables;
const ENV = { APP_PASSWORD: PASSWORD, TICK_MS: String(H), CAPTURE_TICK_MS: '150', CAPTURE_RETRY_BASE_MS: '100', RATE_LIMIT_PER_MINUTE: '100000' };
/** The fields that are the clock's or a counter's: left out of the comparison. */
const MOVING = new Set(['now', 'revision', 'last_ok_at', 'last_latency_ms', 'generated_at', 'exported_at', 'last_used_at', 'expires', 'token', 'duration_ms', 'last_at', 'firm_until']);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-drill-'));
let model;

before(async () => { model = await startFakeModel(); });
after(async () => {
  await model.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const strip = (value) => {
  if (Array.isArray(value)) return value.map(strip);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([k]) => !MOVING.has(k)).map(([k, v]) => [k, strip(v)]));
  return value;
};
const GETS = expressRoutes().filter((r) => r.method === 'GET' && !r.regexp && r.path.startsWith('/api/') && !r.path.includes(':') && !/\/(auth|feed|federation|health|export)/.test(r.path));
/** Every GET route without a parameter, read as the page reads it. */
async function readAll(server) {
  const out = {};
  for (const r of GETS) out[r.path] = strip((await server.api(r.path.slice(4))).data);
  // Each server's first tick writes the nudge rows it will say after the copy is taken, under ids of
  // its own; they are compared by what they say. A directory's copies are its own: the count is left out.
  out['/api/nudges/pending'].nudges = out['/api/nudges/pending'].nudges.map(({ id, ...rest }) => rest)
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  delete out['/api/status'].database.backup.kept;
  delete out['/api/open-loops'].at; // when it was read
  return out;
}
const digestOf = (file) => {
  const bytes = fs.readFileSync(file);
  bytes[18] = 1;
  bytes[19] = 1;
  const db = new Database(bytes, { readonly: true });
  try {
    const h = createHash('sha256');
    for (const t of OWNERS) h.update(`${t}${JSON.stringify(db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all())}`);
    return h.digest('hex');
  } finally {
    db.close();
  }
};
/** A copy of a stopped server's database with its -wal merged in: the file the server leaves holds
 * only what was checkpointed, so `flow.db` and its `-wal` are copied together and closed once. */
const mergedCopy = (dir, into) => {
  fs.mkdirSync(into);
  for (const f of ['flow.db', 'flow.db-wal']) if (fs.existsSync(path.join(dir, f))) fs.copyFileSync(path.join(dir, f), path.join(into, f));
  const db = new Database(path.join(into, 'flow.db'));
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
  return path.join(into, 'flow.db');
};
/** The first tick's nudge pass is written (kv `nudges_at`, read beside the server, at or after `at`); then nothing is pending. */
async function ticked(server, at) {
  await waitFor(() => {
    const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
    try {
      return Number(db.prepare("SELECT value FROM kv WHERE key = 'nudges_at'").get()?.value) >= at;
    } finally {
      db.close();
    }
  }, { what: 'the first tick\'s nudge pass' });
  await quiet(server);
}
const restoreInto = (copy, dir) => execFileSync(process.execPath, [path.join(SCRIPTS, 'restore.mjs'), copy, dir], { encoding: 'utf8' });
const start = (dataDir, at) => startServer({ ...ENV, OLLAMA_URL: model.url, ...pinnedClock(at) }, { dataDir, dayShape: true });

test('back up, restore into a fresh directory and over a damaged one, start, compare; the triggers script twice on a WAL copy', async () => {
  const live = path.join(root, 'live');
  fs.mkdirSync(live);
  // 1. One of everything a route can make, on Monday at 9:00.
  let server = await start(live, MONDAY_9);
  try {
    /** A request that must succeed: a step that fails names its route and what it answered. */
    const must = async (method, p, body) => {
      const r = await server.api(p, { method, body });
      assert.ok(r.status < 300, `${method} ${p}: ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`);
      return r;
    };
    const post = (p, body) => must('POST', p, body);
    const put = (p, body) => must('PUT', p, body);
    const done = (await post('/tasks', { title: 'Done already', duration_minutes: 30 })).data.task;
    await server.api(`/tasks/${done.id}`, { method: 'PATCH', body: { status: 'done' } });
    await post('/tasks', { title: 'Waiting on the plumber', duration_minutes: 30, waiting_on: 'the plumber' });
    const dated = (await post('/tasks', { title: 'File the return', duration_minutes: 60, deadline_ts: MONDAY_9 + 3 * DAY, deadline_kind: 'hard' })).data.task;
    await post('/events', { title: 'Dentist', start_ts: MONDAY_9 + 2 * DAY + 5 * H, end_ts: MONDAY_9 + 2 * DAY + 6 * H, travel_before_minutes: 20, location: 'Elm Street clinic' });
    await post('/events', { title: 'Standup', start_ts: MONDAY_9 + DAY + H, end_ts: MONDAY_9 + DAY + H + 15 * 60 * 1000, repeat: { freq: 'daily' } });
    const project = (await post('/projects', { name: 'Garden' })).data;
    await post('/checkpoints', { project_id: project.id, text: 'Seeds ordered' });
    model.answer({ items: [{ kind: 'task', title: 'Call the vet', detail: '', commitment: 'clear', priority: 'medium', duration_minutes: 15, deadline: null, category: 'personal', project: null, start: null, end: null, stated: ['title'] }] });
    await post('/capture', { text: 'I need to call the vet', wait_ms: 5000 });
    assert.ok((await server.api('/tasks')).data.some((t) => t.title === 'Call the vet'), 'the thought made its task');
    await post('/memories', { text: 'The van takes diesel' });
    await post('/upkeep', { name: 'Water the plants', every_days: 3, max_days: 5, minutes: 10 });
    await put(`/day/${new Date(MONDAY_9 + 4 * DAY).toISOString().slice(0, 10)}/profile`, { day_profile_id: 'day_off' });
    const block = (await server.api('/schedule')).data.blocks.find((b) => b.task_id === dated.id);
    assert.ok(block, 'the dated task has a block to pin');
    await must('PATCH', `/blocks/${block.id}`, { locked: true });
    await post('/focus/start', { task_id: dated.id });
    await post('/focus/stop', {});
    await post('/signals', { signals: [{ key: 'presence.home', value: 'home' }] });
    await post('/tokens', { name: 'Kitchen speaker', scopes: ['say'] });
    await quiet(server);
  } finally {
    await server.stop();
  }

  // 2. Tuesday at 9:00: the first tick writes the day's copy.
  server = await start(live, TUESDAY_9);
  let before;
  let copy;
  try {
    // Monday's first tick wrote Monday's copy before anything was made; Tuesday's holds it all.
    const name = `flow-daily-${new Date(TUESDAY_9).toISOString().slice(0, 10)}.db`;
    copy = await waitFor(() => fs.readdirSync(path.join(live, 'backups')).find((n) => n === name), { what: 'the day\'s copy' });
    // The nudges job runs after the day's job in the same pass: what it writes is read too.
    await ticked(server, TUESDAY_9);
    before = await readAll(server);
  } finally {
    await server.stop();
  }
  const copyPath = path.join(live, 'backups', copy);
  assert.deepEqual(fs.readdirSync(path.join(live, 'backups')).filter((n) => n.startsWith('flow-pre-')), [], 'no schema change, no flow-pre copy');

  // 5. The copy against the original as stopped: the owner's tables are the same.
  assert.equal(digestOf(copyPath), digestOf(mergedCopy(live, path.join(root, 'stopped'))));

  // 3. Into a fresh directory.
  const fresh = path.join(root, 'fresh');
  assert.match(restoreInto(copyPath, fresh), /Start Flow\./);
  server = await start(fresh, TUESDAY_9);
  try {
    await ticked(server, TUESDAY_9);
    assert.deepEqual(await readAll(server), before);
    // A change made after the restore, still in the -wal when the server stops.
    const r = await server.api('/tasks', { method: 'POST', body: { title: 'Made after the restore', duration_minutes: 15 } });
    assert.ok(r.status < 300, JSON.stringify(r.data));
    await quiet(server);
  } finally {
    await server.stop();
  }
  assert.deepEqual(fs.readdirSync(path.join(fresh, 'backups')).filter((n) => n.startsWith('flow-pre-')), [], 'no flow-pre copy');

  // 3b. The undo of a restore: restored again over that directory, then put back from restored-over/;
  // the change made after the last checkpoint, only in the -wal beside it, comes back with it.
  const titles = (file) => {
    const bytes = fs.readFileSync(file);
    bytes[18] = 1;
    bytes[19] = 1;
    const db = new Database(bytes, { readonly: true });
    try {
      return db.prepare('SELECT title FROM tasks').all().map((t) => t.title);
    } finally {
      db.close();
    }
  };
  assert.ok(!titles(path.join(fresh, 'flow.db')).includes('Made after the restore'), 'the change is after the last checkpoint, only in the -wal');
  const over = restoreInto(copyPath, fresh).match(/The database it replaced is in (.*)\.\n/)[1];
  assert.ok(fs.statSync(path.join(over, 'flow.db-wal')).size > 0, 'the -wal was moved aside with it');
  restoreInto(path.join(over, 'flow.db'), fresh);
  assert.ok(titles(path.join(fresh, 'flow.db')).includes('Made after the restore'), 'the undo brings the change back');

  // 4. Over a damaged one: another database with a -wal of unmerged changes beside it.
  const damaged = path.join(root, 'damaged');
  fs.mkdirSync(damaged);
  const other = new Database(path.join(damaged, 'flow.db'));
  other.pragma('journal_mode = WAL');
  other.pragma('wal_autocheckpoint = 0');
  other.exec("CREATE TABLE tasks (id TEXT); INSERT INTO tasks VALUES ('unmerged');");
  const left = Object.fromEntries(['flow.db', 'flow.db-wal'].map((f) => [f, fs.readFileSync(path.join(damaged, f))]));
  const said = restoreInto(copyPath, damaged);
  other.close();
  const aside = said.match(/The database it replaced is in (.*)\.\n/)[1];
  assert.equal(path.dirname(aside), path.join(damaged, 'restored-over'));
  for (const [f, bytes] of Object.entries(left)) assert.deepEqual(fs.readFileSync(path.join(aside, f)), bytes, f);
  server = await start(damaged, TUESDAY_9);
  try {
    await ticked(server, TUESDAY_9);
    assert.deepEqual(await readAll(server), before);
  } finally {
    await server.stop();
  }
  assert.deepEqual(fs.readdirSync(path.join(damaged, 'backups')).filter((n) => n.startsWith('flow-pre-')), [], 'no flow-pre copy');

  // 6. The triggers script, twice, on the daily copy and on a cold copy of flow.db whose header says WAL.
  const cold = mergedCopy(live, path.join(root, 'cold'));
  const header = fs.readFileSync(cold).subarray(18, 20);
  assert.deepEqual([...header], [2, 2], 'the cold copy is in WAL mode');
  for (const file of [copyPath, cold]) {
    const dir = path.dirname(file);
    const files = fs.readdirSync(dir).sort();
    const hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const runs = [0, 1].map(() => execFileSync(process.execPath, [path.join(SCRIPTS, 'triggers.mjs'), file], { encoding: 'utf8' }));
    assert.equal(runs[0], runs[1]);
    assert.match(runs[0], /^Read from a copy of your database/);
    assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'), hash);
    assert.deepEqual(fs.readdirSync(dir).sort(), files);
  }

  // 7. A copy taken before the day's deletes: 100 days on, the job deletes old lines; the copy has them.
  const lines = (dir) => {
    const db = new Database(path.join(dir, 'flow.db'), { readonly: true });
    try {
      return db.prepare('SELECT id FROM journal ORDER BY id').all().map((r) => r.id);
    } finally {
      db.close();
    }
  };
  const kept = lines(live);
  server = await start(live, TUESDAY_9 + 100 * DAY);
  try {
    await waitFor(() => fs.readdirSync(path.join(live, 'backups')).includes(`flow-daily-${new Date(TUESDAY_9 + 100 * DAY).toISOString().slice(0, 10)}.db`), { what: 'the day\'s job' });
    await quiet(server);
  } finally {
    await server.stop();
  }
  const after = lines(live);
  assert.ok(after.length < kept.length, `the job deleted old lines (${kept.length} → ${after.length})`);
  const back = path.join(root, 'back');
  restoreInto(copyPath, back);
  assert.deepEqual(lines(back).filter((id) => kept.includes(id)), kept);
});
