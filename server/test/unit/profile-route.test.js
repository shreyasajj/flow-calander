process.env.TZ = 'UTC';
// Unit: PUT /api/profile (routes/profile.js) on a database in memory, with the replan it is given
// counted: a change to keys that do not shape the plan stores no plan (review M6: API.md §4j.1 says
// the budget at home plans nothing), one that shapes it replans from scratch, any other replans.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { installProfile } from '../../src/routes/profile.js';

let server;
let url;
const db = new Database(':memory:');
const replans = [];
const clears = [];
before(async () => {
  migrate(db, MIGRATIONS);
  const app = express();
  app.use(express.json());
  installProfile(app, { db, now: () => Date.UTC(2030, 0, 7, 12), replan: (reason, options) => { replans.push([reason, options]); return { planned: true }; },
    clearPlaces: () => {
      clears.push(db.prepare("SELECT value FROM profile WHERE key = 'places.enabled'").get()?.value);
      return { schedule: { cleared: true } };
    } });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  url = `http://127.0.0.1:${server.address().port}/api/profile`;
});
after(() => new Promise((resolve) => { server.close(resolve); }));
const put = async (body) => {
  const r = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

test('a change only to keys that do not shape the plan stores no plan; the reply carries the stored schedule', async () => {
  replans.length = 0;
  const r = await put({ values: { 'upkeep.minutes': 30 } });
  assert.equal(r.status, 200);
  assert.equal(r.body.values['upkeep.minutes'].value, 30);
  assert.deepEqual(replans, [], 'no replan');
  assert.ok('schedule' in r.body);
  await put({ values: { 'nudge.lead_minutes': 10, 'projects.active_limit': 4 } });
  assert.deepEqual(replans, []);
});

test('a key that shapes the plan replans from scratch; nothing changed, or a transition changed, replans as before', async () => {
  replans.length = 0;
  await put({ values: { 'utilisation.percent': 70 } });
  await put({ values: { 'utilisation.percent': 70 } });
  await put({ values: { 'upkeep.minutes': 35, 'utilisation.percent': 60 } });
  assert.deepEqual(replans, [['profile.changed', { fresh: true }], ['profile.changed', { fresh: false }], ['profile.changed', { fresh: true }]]);
});

test('places turned off clear what is kept once, in the request, and the clear plans; off again, or on, clears nothing', async () => {
  replans.length = 0;
  const off = await put({ values: { 'places.enabled': false } });
  assert.equal(off.status, 200);
  assert.deepEqual(clears, ['false'], 'cleared once, after the switch was written');
  assert.deepEqual(off.body.schedule, { cleared: true });
  assert.deepEqual(replans, [], 'the clear planned again');
  await put({ values: { 'places.enabled': false } });
  await put({ values: { 'places.enabled': true } });
  assert.equal(clears.length, 1);
  // Off with a key that shapes the plan: cleared, and planned from scratch.
  const both = await put({ values: { 'places.enabled': false, 'utilisation.percent': 55 } });
  assert.deepEqual([clears.length, both.body.schedule, replans.at(-1)], [2, { planned: true }, ['profile.changed', { fresh: true }]]);
  // A refused write clears nothing.
  await put({ values: { 'places.enabled': true } });
  const refused = await put({ values: { 'places.enabled': false, 'utilisation.percent': 'lots' } });
  assert.equal(refused.status, 400);
  assert.equal(clears.length, 2);
});

test('the switch of a sensor\'s start shapes nothing: no plan is made, and no reading is cleared (Phase 12b, D17)', async () => {
  replans.length = 0;
  const cleared = clears.length;
  db.prepare("INSERT INTO signals (key, value, since, observed_at, received_at, expires_at, source) VALUES ('bed.occupied', 'off', 1, 1, 1, 9e12, 'token:t1')").run();
  for (const on of [false, true]) {
    const r = await put({ values: { 'signals.start_day': on } });
    assert.equal(r.status, 200);
    assert.equal(r.body.values['signals.start_day'].value, on);
  }
  assert.deepEqual(replans, [], 'no replan');
  assert.equal(clears.length, cleared, 'places are not cleared');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM signals').get().n, 1, 'the reading is kept');
  db.prepare('DELETE FROM signals').run();
});
