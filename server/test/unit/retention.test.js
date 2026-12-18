// Unit: what is kept, in one table (src/retention.js). Every table of the schema is named once; every
// bound it names is exported where it is used and is at least its floor; README.md shows the table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { upgrade } from '../../src/migrations/index.js';
import { KEEPS, FLOOR_DAYS, FLOOR_PLANS, keepWithinBounds } from '../../src/retention.js';
import * as journal from '../../src/journal.js';
import * as nudgeStore from '../../src/nudge-store.js';
import * as planStore from '../../src/plan-store.js';
import * as signals from '../../src/signals.js';
import * as capture from '../../src/capture.js';
import * as backup from '../../src/backup.js';
import { WINDOW_DAYS } from '../../src/triggers.js';

const DAY = 24 * 60 * 60 * 1000;
const NEVER = 'never by a clock';
/** Where each bound KEEPS names is exported. */
const MODULES = { ...journal, ...nudgeStore, ...planStore, ...signals, ...capture, ...backup, FLOOR_DAYS };
/** Bounds that are not constants: a column, and migrate.js's own argument. */
const NOT_CONSTANTS = new Set([NEVER, 'sessions.expires', 'migrate.js keep']);
const README = fs.readFileSync(path.resolve(import.meta.dirname, '../../../README.md'), 'utf8');

test('every table of the schema is named in KEEPS exactly once', () => {
  const db = new Database(':memory:');
  upgrade(db);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((t) => t.name).sort();
  db.close();
  const named = KEEPS.flatMap((k) => k.tables);
  assert.deepEqual([...named].sort(), tables);
  assert.equal(new Set(named).size, named.length, 'each once');
});

test('every constant KEEPS names is exported and is at least its floor', () => {
  for (const name of KEEPS.flatMap((k) => k.by).filter((b) => !NOT_CONSTANTS.has(b))) assert.equal(typeof MODULES[name], 'number', name);
  assert.equal(FLOOR_DAYS, WINDOW_DAYS, 'the floor is the window of the trigger readings');
  assert.ok(journal.ENTRIES_KEPT_MS >= FLOOR_DAYS * DAY);
  assert.ok(nudgeStore.PRUNE_AFTER_MS >= FLOOR_DAYS * DAY);
  assert.ok(planStore.PLANS_KEPT >= FLOOR_PLANS);
  assert.equal(FLOOR_PLANS, 20);
  assert.ok(KEEPS.some((k) => k.by.includes(NEVER)), 'what the owner said, did and timed');
});

test('retention.js imports nothing that plans, says or sends', () => {
  const text = fs.readFileSync(new URL('../../src/retention.js', import.meta.url), 'utf8');
  assert.deepEqual(text.match(/from '([^']+)'/g).map((l) => l.slice(6, -1)).sort(), ['./journal.js', './nudge-store.js', './triggers.js']);
});

test('README.md\'s table holds a row for each entry of KEEPS', () => {
  const section = README.slice(README.indexOf('### What is kept, and for how long'));
  const rows = section.slice(0, section.indexOf('\n\n', section.indexOf('|'))).split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| What |'));
  assert.deepEqual(rows.map((r) => r.split('|')[1].trim()), KEEPS.map((k) => k.what));
  for (const [i, k] of KEEPS.entries()) assert.ok(rows[i].includes(k.kept), k.what);
});

test('the day\'s deletes on an empty database delete nothing', () => {
  const db = new Database(':memory:');
  upgrade(db);
  assert.deepEqual(keepWithinBounds(db, Date.UTC(2030, 2, 4, 9)), { journal: { images: 0, entries: 0 }, nudges: 0 });
  db.close();
});
