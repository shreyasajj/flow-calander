process.env.TZ = 'UTC';
// Unit: readings as a store (src/signals-store.js, src/signals-read.js; Phase 12b), on an in-memory
// database: a request stored whole or not at all, dry, the hourly prune, what the reader gives to what
// acts, and what these modules may import.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { takeSignals, pruneSignals, SignalError } from '../../src/signals-store.js';
import { readSignals, freshOf, awayNow, signalsStatus } from '../../src/signals-read.js';
import { SIGNAL_TTL_MS, KEPT_AFTER_MS } from '../../src/signals.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const NOW = Date.UTC(2030, 0, 7, 7, 30);
const SRC = { source: 'token:t1' };

function fresh() {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  return db;
}
const rows = (db) => db.prepare('SELECT * FROM signals ORDER BY key').all();
const put = (db, key, value, fields = {}) => {
  const r = { since: NOW - H, observed_at: NOW - H, received_at: NOW - H, expires_at: NOW - H + SIGNAL_TTL_MS, source: 'token:t1', changed: 0, doubted: 0, ...fields };
  db.prepare('INSERT INTO signals (key, value, since, observed_at, received_at, expires_at, source, changed, doubted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(key, value, r.since, r.observed_at, r.received_at, r.expires_at, r.source, r.changed, r.doubted);
};

test('a request is stored whole or not at all', () => {
  const db = fresh();
  put(db, 'presence.home', 'home');
  const before = rows(db);
  for (const body of [
    { signals: [{ key: 'bed.occupied', value: 'off' }, { key: 'motion.home', value: 'on' }] },
    { signals: [{ key: 'bed.occupied', value: 'off' }, { key: 'presence.home', value: 'on' }] },
    { signals: [{ key: 'bed.occupied', value: 'off', observed_at: 1893916800 }] },
    { signals: [{ key: 'bed.occupied', value: 'off' }], extra: true },
    { signals: [] },
    null,
  ]) {
    assert.throws(() => takeSignals(db, NOW, {}, body, SRC), (e) => e instanceof SignalError && e.status === 400 && e.code === 'invalid_request' && Object.keys(e.fields).length > 0, JSON.stringify(body));
    assert.deepEqual(rows(db), before, JSON.stringify(body));
  }
  // One that is accepted: every entry, in one go; one too far ahead is ignored and counted so.
  const r = takeSignals(db, NOW, {}, { signals: [
    { key: 'presence.home', value: 'away', observed_at: NOW - MIN },
    { key: 'bed.occupied', value: 'off' },
    { key: 'computer.active', value: 'on', observed_at: NOW + 3 * MIN },
  ] }, SRC);
  assert.deepEqual(r, { ok: true, accepted: 2, ignored: 1 });
  assert.deepEqual(rows(db).map((x) => [x.key, x.value, x.since, x.changed, x.source]), [
    ['bed.occupied', 'off', NOW, 0, 'token:t1'],
    ['presence.home', 'away', NOW - MIN, 1, 'token:t1'],
  ]);
  // The same again: a replay of the dated one, a refresh of the undated one.
  assert.deepEqual(takeSignals(db, NOW + MIN, {}, { signals: [{ key: 'presence.home', value: 'away', observed_at: NOW - MIN }, { key: 'bed.occupied', value: 'off' }] }, { source: 'session' }),
    { ok: true, accepted: 1, ignored: 1 });
  assert.deepEqual(rows(db).map((x) => [x.key, x.observed_at, x.since, x.source]), [['bed.occupied', NOW + MIN, NOW, 'session'], ['presence.home', NOW - MIN, NOW - MIN, 'token:t1']]);
});

test('dry stores nothing and counts the same', () => {
  const body = { signals: [
    { key: 'presence.home', value: 'away', observed_at: NOW - 2 * H },
    { key: 'bed.occupied', value: 'off' },
    { key: 'phone.active', value: 'on', observed_at: NOW + 5 * MIN },
  ] };
  const db = fresh();
  put(db, 'presence.home', 'home');
  const before = rows(db);
  const dry = takeSignals(db, NOW, {}, { ...body, dry: true }, SRC);
  assert.deepEqual(dry, { ok: true, accepted: 1, ignored: 2, dry: true });
  assert.deepEqual(rows(db), before, 'nothing stored');
  assert.deepEqual(takeSignals(db, NOW, {}, body, SRC), { ok: true, accepted: 1, ignored: 2 });
  assert.notDeepEqual(rows(db), before);
  // dry: false is a request like any. An hour on, the reading that was ahead is no longer ahead.
  const later = { ...body, dry: false };
  assert.deepEqual(takeSignals(db, NOW + H, {}, { ...later, dry: true }, SRC), { ok: true, accepted: 2, ignored: 1, dry: true });
  assert.deepEqual(takeSignals(db, NOW + H, {}, later, SRC), { ok: true, accepted: 2, ignored: 1 });
});

test('pruned a day after expiry, not before', () => {
  const db = fresh();
  put(db, 'presence.home', 'away', { expires_at: NOW });
  put(db, 'bed.occupied', 'on', { expires_at: NOW + 1 });
  assert.equal(pruneSignals(db, NOW + KEPT_AFTER_MS - 1), 0);
  assert.equal(rows(db).length, 2);
  assert.equal(pruneSignals(db, NOW + KEPT_AFTER_MS), 1);
  assert.deepEqual(rows(db).map((r) => r.key), ['bed.occupied']);
  assert.equal(pruneSignals(db, NOW + KEPT_AFTER_MS + 1), 1);
  assert.deepEqual(rows(db), []);
});

test('the reader gives only fresh rows to what acts', () => {
  const db = fresh();
  assert.deepEqual([readSignals(db), freshOf(db, NOW), awayNow(db, NOW), signalsStatus(db, NOW)], [[], [], false, { fresh: 0, stale: 0 }]);
  put(db, 'presence.home', 'away', { expires_at: NOW + H });
  put(db, 'bed.occupied', 'off', { expires_at: NOW });
  put(db, 'computer.active', 'on', { doubted: 1 });
  put(db, 'phone.active', 'on');
  // In the table's key order, whatever the order written.
  assert.deepEqual(readSignals(db).map((r) => r.key), ['presence.home', 'bed.occupied', 'phone.active', 'computer.active']);
  assert.deepEqual(freshOf(db, NOW).map((r) => r.key), ['presence.home', 'phone.active']);
  assert.equal(awayNow(db, NOW), true);
  assert.deepEqual(signalsStatus(db, NOW), { fresh: 2, stale: 2 });
  // Away and expired, or away and doubted, is not away; home is not away.
  assert.equal(awayNow(db, NOW + H), false);
  db.prepare("UPDATE signals SET doubted = 1 WHERE key = 'presence.home'").run();
  assert.equal(awayNow(db, NOW), false);
  db.prepare("UPDATE signals SET doubted = 0, value = 'home' WHERE key = 'presence.home'").run();
  assert.equal(awayNow(db, NOW), false);
  // A row of a key not in the list (written by hand) is never read.
  db.prepare("INSERT INTO signals (key, value, since, observed_at, received_at, expires_at, source) VALUES ('motion.home', 'on', 1, 1, 1, 9e12, 'session')").run();
  assert.equal(readSignals(db).length, 4);
  assert.deepEqual(signalsStatus(db, NOW), { fresh: 2, stale: 2 });
});

const SRC_DIR = path.resolve(import.meta.dirname, '../../src');
const importsOf = (file) => [...fs.readFileSync(path.join(SRC_DIR, file), 'utf8').matchAll(/^import\s[^;]*?from\s+'([^']+)'/gms)].map((m) => m[1]);

test('signals-read imports nothing that acts; the planner names no signals module', () => {
  // The rules and the reader are pure or read-only: they import the words, the day's clock and each other.
  assert.deepEqual(importsOf('signals.js').sort(), ['./day-windows.js', './plan.js', './words.js']);
  assert.deepEqual(importsOf('signals-read.js'), ['./signals.js']);
  // The store writes readings (and, once two devices agree, starts the day through the scheduler).
  for (const name of importsOf('signals-store.js')) assert.ok(['./signals.js', './signals-read.js', './scheduler.js', './day.js', './profile.js', './day-windows.js', './day-profiles.js'].includes(name), name);
  assert.deepEqual(importsOf('routes/signals.js'), ['../signals-store.js']);
  // No module of the planner, the scheduler or the nudges imports a signals module but the reader.
  for (const file of fs.readdirSync(SRC_DIR).filter((f) => f.endsWith('.js') && !f.startsWith('signals'))) {
    const found = importsOf(file).filter((i) => /signals/.test(i));
    if (file === 'index.js') assert.deepEqual(found.sort(), ['./routes/signals.js', './signals-store.js'], file);
    else if (file === 'nudge-store.js' || file === 'routes/capture.js') assert.ok(found.every((i) => i === './signals-read.js'), file);
    else assert.deepEqual(found, [], `${file} imports ${found}`);
  }
});
