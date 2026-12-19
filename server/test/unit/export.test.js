process.env.TZ = 'UTC';
// Unit: everything of the owner's in one readable file (src/export.js). Every table is accounted
// for; over seeded databases a made-up marker in every column and table left out is never in the
// file (X-never), and one in every text column exported is, once per row (the twin).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { upgrade } from '../../src/migrations/index.js';
import { exportData, TABLES, EXPORT_VERSION } from '../../src/export.js';
import { seeded } from '../support/plan-corpus.js';

const NOW = Date.UTC(2030, 2, 4, 9);
const SEEDS = 60;
const fresh = () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = OFF');
  upgrade(db);
  return db;
};
const tablesOf = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((t) => t.name).sort();
const columnsOf = (db, table) => db.prepare('SELECT name, type, "notnull" AS nn, pk FROM pragma_table_info(?)').all(table);

test('every table of the schema is in TABLES, and TABLES names no table the schema lacks', () => {
  const db = fresh();
  assert.deepEqual(Object.keys(TABLES).sort(), tablesOf(db));
  db.close();
});

test('every column of an exported table is exported or named in omit, and every column omitted is the table\'s', () => {
  const db = fresh();
  const file = exportData(db, NOW, { zone: 'UTC' });
  for (const [table, t] of Object.entries(TABLES)) {
    if (t.leftOut) {
      assert.equal(file.tables[table], undefined, table);
      continue;
    }
    const columns = columnsOf(db, table).map((c) => c.name);
    for (const c of t.omit ?? []) assert.ok(columns.includes(c), `${table}.${c}`);
    assert.ok(Array.isArray(file.tables[table]), table);
  }
  // What is left out is said in the file, with why.
  assert.ok(file.left_out.every((l) => l.table && l.why), JSON.stringify(file.left_out));
  assert.deepEqual(file.left_out.filter((l) => l.column).map((l) => `${l.table}.${l.column}`), ['calendar_sources.url', 'calendar_sources.username', 'calendar_sources.password', 'calendar_sources.last_error', 'buddies.secret', 'api_tokens.hash']);
  db.close();
});

/** What the plan says never leaves (held here, not read from TABLES, so a change to TABLES cannot move it). */
/** calendar_sources.last_error can quote the calendar's address. */
const NEVER_COLUMNS = ['calendar_sources.url', 'calendar_sources.username', 'calendar_sources.password', 'calendar_sources.last_error', 'buddies.secret', 'api_tokens.hash'];
const NEVER_TABLES = ['sessions', 'kv', 'plans', 'journal_changes', 'journal_open', 'nudge_deliveries', 'pushed_blocks', 'notifications', 'schema_migrations'];
const SETTINGS_KEPT = ['app'];
/** Every key Flow stores in settings: the settings, the feed token, the password check, the Home Assistant token, the seed flag. */
const SETTINGS_KEYS = ['app', 'feed_token', 'password_check', 'nudge_channel_token', 'seeded'];
/** A value for a column: the marker in text columns (one of its own in each table, row and column), a number otherwise. */
const valueFor = (table, c, marker, n, row) => (/INT|REAL|NUM/i.test(c.type) ? n : `${marker}-${table}-${row}-${c.name}`);

/**
 * A database with `rows` rows in every table, every text column holding the secret marker where
 * the table or the column is left out, and the owner's marker where it is exported.
 */
function planted(seed) {
  const rnd = seeded(seed);
  const db = fresh();
  db.transaction(() => {
    for (const table of tablesOf(db)) {
      if (table === 'schema_migrations') continue;
      const t = TABLES[table] ?? {}; // a table TABLES does not name is the owner's: its markers are looked for
      const columns = columnsOf(db, table);
      const rows = table === 'settings' ? SETTINGS_KEYS.length : 1 + Math.floor(rnd() * 3);
      for (let i = 0; i < rows; i++) {
        const key = table === 'settings' ? SETTINGS_KEYS[i] : null;
        const secretRow = Boolean(t.leftOut) || NEVER_TABLES.includes(table) || (table === 'settings' && !SETTINGS_KEPT.includes(key));
        const values = columns.map((c) => {
          if (table === 'settings' && c.name === 'key') return key;
          const secret = secretRow || t.omit?.includes(c.name) || NEVER_COLUMNS.includes(`${table}.${c.name}`);
          return valueFor(table, c, secret ? 'SECRET' : 'MINE', seed * 100 + i * 10 + columns.indexOf(c), `${seed}.${i}`);
        });
        db.prepare(`INSERT OR IGNORE INTO "${table}" (${columns.map((c) => `"${c.name}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...values);
      }
    }
  })();
  return db;
}

test(`X-never: no secret is in the file; the twin: everything of mine is, once per row (${SEEDS} seeded databases)`, () => {
  let mine = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const db = planted(seed);
    try {
      const text = JSON.stringify(exportData(db, NOW, { zone: 'UTC' }));
      assert.ok(!text.includes('SECRET'), `seed ${seed}: ${text.slice(text.indexOf('SECRET') - 80, text.indexOf('SECRET') + 20)}`);
      for (const table of tablesOf(db)) {
        const t = TABLES[table] ?? {};
        if (t.leftOut) continue;
        const where = t.rows ? ` WHERE key IN (${t.rows.map((r) => `'${r}'`).join(', ')})` : '';
        for (const row of db.prepare(`SELECT * FROM "${table}"${where}`).all()) {
          for (const [c, v] of Object.entries(row)) {
            if (typeof v !== 'string' || !v.startsWith('MINE-')) continue;
            mine += 1;
            assert.equal(text.split(`"${v}"`).length - 1, 1, `seed ${seed}: ${table}.${c} once`);
          }
        }
      }
    } finally {
      db.close();
    }
  }
  assert.ok(mine > SEEDS * 50, `markers of mine found: ${mine}`);
});

test('the same database gives the same file but for exported_at; it says what it is', () => {
  const db = planted(7);
  const a = exportData(db, NOW, { zone: 'Europe/Paris' });
  const b = exportData(db, NOW + 1000, { zone: 'Europe/Paris' });
  assert.deepEqual({ ...a, exported_at: 0 }, { ...b, exported_at: 0 });
  assert.deepEqual([a.flow_export, a.schema_version, a.exported_at, a.zone], [EXPORT_VERSION, 21, NOW, 'Europe/Paris']);
  db.close();
});

test('a table this database lacks is an empty list', () => {
  const db = fresh();
  db.exec('DROP TABLE day_energy');
  assert.deepEqual(exportData(db, NOW, { zone: 'UTC' }).tables.day_energy, []);
  db.close();
});

test('exporting changes no table', () => {
  const db = planted(3);
  const digest = () => tablesOf(db).map((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all())).join('|');
  const before = [digest(), db.pragma('data_version', { simple: true }), db.prepare('SELECT total_changes() AS n').get().n];
  exportData(db, NOW, { zone: 'UTC' });
  assert.deepEqual([digest(), db.pragma('data_version', { simple: true }), db.prepare('SELECT total_changes() AS n').get().n], before);
  db.close();
});

test('export.js imports nothing that plans, says or sends', () => {
  const text = fs.readFileSync(new URL('../../src/export.js', import.meta.url), 'utf8');
  assert.deepEqual(text.match(/^import .*$/gm) ?? [], []);
});
