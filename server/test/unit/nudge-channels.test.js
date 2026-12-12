// Unit: the channels in 7a (docs/superpowers/plans/2026-12-12-phase-7.md, Task 10). Flow's own list
// is the only one: delivering sends nothing and asks no other host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { CHANNELS, deliver } from '../../src/nudge-channels.js';

test('in 7a the list is the only channel, and delivering asks no other host', async () => {
  assert.deepEqual(CHANNELS, ['in_app']);
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  const fetch = () => { throw new Error('no request leaves Flow in 7a'); };
  const before = db.prepare('SELECT COUNT(*) AS n FROM nudge_deliveries').get().n;
  assert.deepEqual(await deliver(db, Date.UTC(2026, 11, 14, 9), { fetch, getSettings: () => ({}), log: () => {} }), { sent: 0, failed: 0, withdrawn: 0 });
  assert.deepEqual(await deliver(db, Date.UTC(2026, 11, 14, 9), { fetch }, { limit: 1 }), { sent: 0, failed: 0, withdrawn: 0 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nudge_deliveries').get().n, before);
});
