// Component: server/scripts/triggers.mjs as a child process (docs/superpowers/plans/2026-12-21-phase-13.md,
// T2), on database files this test writes with made-up rows. It prints one line per reading and exits 0;
// the file and anything beside it are byte for byte the same after; with no path, on a file that is not
// a database, or on one with changes in a -wal file beside it, one sentence and exit 2; run twice on a
// WAL-mode copy, both runs read it and nothing appears beside it; and nothing it
// prints holds the marker text written into the file.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { TRIGGER_IDS } from '../../src/triggers.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock, which the script runs on too (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const SCRIPT = path.resolve(import.meta.dirname, '../../scripts/triggers.mjs');
const MARK = 'MKSCRIPTTEXT';
const DAY = 24 * 60 * 60 * 1000;
let dir;
let file;

const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, TZ: 'UTC', ...pinnedClock(clock) } });
const hashes = () => Object.fromEntries(fs.readdirSync(dir).sort().map((f) => [f, createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')]));

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-triggers-'));
  file = path.join(dir, 'copy.db');
  const db = new Database(file);
  // Every Flow database is in WAL mode, kept in the file's header: a clean copy is one too.
  db.pragma('journal_mode = WAL');
  migrate(db, MIGRATIONS);
  const now = clock();
  db.prepare("INSERT INTO projects (id, name, status, created_at) VALUES ('p', ?, 'active', 1)").run(`${MARK} project`);
  db.prepare("INSERT INTO tasks (id, title, category, duration_minutes, created_at, updated_at, version, project_id) VALUES ('t', ?, 'work', 60, 1, 1, 1, 'p')").run(`${MARK} title`);
  db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, sent_at, created_at, updated_at)
    VALUES ('n', 'k', 'at_risk', 'task', 't', 'f', 3, ?, ?, ?, ?, ?, '[]', 'sent', ?, ?, ?)`).run(now - DAY, now, `${MARK} t`, `${MARK} b`, `${MARK} d`, now - DAY, now - DAY, now - DAY);
  db.prepare("INSERT INTO memories (id, text, created_at, updated_at) VALUES ('m', ?, 1, 1)").run(`${MARK} memory`);
  db.prepare("INSERT INTO journal (id, ts, actor, verb, summary) VALUES ('j', ?, 'user', 'block.pin', ?)").run(now - DAY, `${MARK} pinned`);
  db.close();
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('it prints one line per reading and exits 0, the first saying nothing was written or sent', () => {
  const out = run(file);
  assert.equal(out.status, 0, out.stderr);
  const lines = out.stdout.trim().split('\n');
  assert.equal(lines[0], 'Read from a copy of your database. Nothing was written or sent.');
  assert.deepEqual(lines.slice(1).map((l) => l.match(/^(?:fired|not fired|not enough to say): ([a-z_]+) /)?.[1]), TRIGGER_IDS);
  assert.match(out.stdout, /^not fired: untold_give_ups \(parks 6, 12\): at risk said 1, untold 1; /m);
});

test('the file\'s bytes, and anything beside it, are the same before and after', () => {
  const before = hashes();
  assert.equal(run(file).status, 0);
  assert.deepEqual(hashes(), before);
});

test('run twice on one copy: both exit 0, and nothing appears beside it', () => {
  const before = hashes();
  assert.deepEqual([run(file).status, run(file).status], [0, 0]);
  assert.deepEqual(Object.keys(hashes()), Object.keys(before));
});

test('with no path: a sentence and exit 2', () => {
  const out = run();
  assert.equal(out.status, 2);
  assert.match(out.stderr, /^Give the path of a copy of your database/);
});

test('on a file that is not a database: a sentence and exit 2; on a database that is not Flow\'s, likewise', () => {
  const text = path.join(dir, 'notes.txt');
  fs.writeFileSync(text, 'not a database at all, just some words and more words to fill a page');
  const out = run(text);
  assert.deepEqual([out.status, out.stderr.trim()], [2, 'That file could not be read as a Flow database.']);
  const other = path.join(dir, 'other.db');
  new Database(other).exec('CREATE TABLE x (a)').close();
  assert.deepEqual([run(other).status, run(other).stderr.trim()], [2, 'That file is not a Flow database.']);
  const missing = run(path.join(dir, 'missing.db'));
  assert.equal(missing.status, 2);
  assert.ok(!fs.existsSync(path.join(dir, 'missing.db')), 'a missing file is not made');
});

test('a database with changes in a -wal file beside it is refused, and nothing beside it changes', () => {
  const live = path.join(dir, 'live.db');
  const db = new Database(live);
  db.pragma('journal_mode = WAL');
  migrate(db, MIGRATIONS);
  const before = hashes();
  const out = run(live);
  assert.deepEqual([out.status, out.stderr.trim()], [2, 'That database has changes not yet merged into it (a -wal file is beside it): it is open in a running server, or was copied while one ran. Stop the server and copy flow.db, or make the copy with: sqlite3 flow.db ".backup \'copy.db\'".']);
  assert.deepEqual(hashes(), before);
  db.close();
});

test('its output holds none of the marker text', () => {
  const out = run(file);
  assert.ok(!`${out.stdout}${out.stderr}`.includes(MARK));
});
