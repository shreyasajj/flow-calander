// Unit: the session store shared by password and Authelia sign-ins, against an in-memory database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { SessionStore, sessionTtl } from '../../src/sessions.js';

const DAY = 24 * 60 * 60 * 1000;
/** The stored kind of a session the owner started with APP_PASSWORD. */
const KIND = { owner: 'password' };

function database() {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  return db;
}
const expiresOf = (db, token) => db.prepare('SELECT expires FROM sessions WHERE hash = ?').get(SessionStore.hash(token))?.expires;

test('sessions are stored hashed, keep kinds apart, expire, and can be revoked', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const db = database();
  const store = new SessionStore(db, 100);
  const browser = store.add('browser');
  const app = store.add('app');
  const owner = store.add(KIND.owner);
  assert.equal(store.get(browser), 'browser');
  assert.equal(store.get(app), 'app');
  assert.equal(store.get(owner), 'password');
  const rows = db.prepare('SELECT * FROM sessions').all();
  const stored = JSON.stringify(rows);
  for (const token of [browser, app, owner]) {
    assert.ok(!stored.includes(token), 'raw tokens are never stored');
    assert.ok(rows.some((r) => r.hash === SessionStore.hash(token)));
  }
  assert.ok(rows.every((r) => r.created_at === 1000 && r.expires === 1100));
  for (const bad of [undefined, '', 42, 'forged']) assert.equal(store.get(bad), undefined);
  store.delete(app);
  store.delete(undefined);
  assert.equal(store.get(app), undefined);
  assert.equal(new SessionStore(db, 100).get(browser), 'browser', 'a new process sees existing sessions');
  t.mock.timers.tick(100);
  assert.equal(store.get(browser), undefined);
  store.add('browser');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1, 'expired sessions are pruned');
});

test('SESSION_DAYS sets the sign-in lifetime, OIDC_SESSION_DAYS still works, default 30 days', () => {
  assert.equal(sessionTtl({}), 30 * DAY);
  assert.equal(sessionTtl({ OIDC_SESSION_DAYS: '7' }), 7 * DAY);
  assert.equal(sessionTtl({ OIDC_SESSION_DAYS: '0.5' }), DAY / 2);
  assert.equal(sessionTtl({ SESSION_DAYS: '14' }), 14 * DAY);
  assert.equal(sessionTtl({ SESSION_DAYS: '14', OIDC_SESSION_DAYS: '7' }), 14 * DAY, 'SESSION_DAYS wins');
  for (const value of ['0', '-1', '366', 'forever', 'abc']) {
    assert.throws(() => sessionTtl({ OIDC_SESSION_DAYS: value }), /OIDC_SESSION_DAYS/);
    assert.throws(() => sessionTtl({ SESSION_DAYS: value }), /SESSION_DAYS/);
  }
});

test('an empty lifetime setting counts as not set', () => {
  // docker-compose passes `SESSION_DAYS=` through as an empty string.
  assert.equal(sessionTtl({ SESSION_DAYS: '' }), 30 * DAY);
  assert.equal(sessionTtl({ SESSION_DAYS: '  ', OIDC_SESSION_DAYS: '' }), 30 * DAY);
  assert.equal(sessionTtl({ SESSION_DAYS: '', OIDC_SESSION_DAYS: '7' }), 7 * DAY);
  assert.equal(sessionTtl({ SESSION_DAYS: '3', OIDC_SESSION_DAYS: '' }), 3 * DAY);
});

test('a session in use is renewed once more than half its life is gone', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const db = database();
  const store = new SessionStore(db, 100, { renew: ['password'] });
  const owner = store.add(KIND.owner);
  const app = store.add('app');
  t.mock.timers.tick(40);
  assert.equal(store.get(owner), 'password');
  assert.equal(expiresOf(db, owner), 1100, 'more than half left: unchanged');
  t.mock.timers.tick(20);
  assert.equal(store.get(owner), 'password');
  assert.equal(expiresOf(db, owner), 1160, 'renewed from now');
  assert.equal(store.get(app), 'app');
  assert.equal(expiresOf(db, app), 1100, 'a kind not listed is never moved');
  t.mock.timers.tick(50);
  assert.equal(store.get(app), undefined);
  assert.equal(store.get(owner), 'password', 'the renewed session outlives its first expiry');
});

test('an unused session ends even when renewal is on', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const store = new SessionStore(database(), 100, { renew: ['password'] });
  const owner = store.add(KIND.owner);
  t.mock.timers.tick(100);
  assert.equal(store.get(owner), undefined);
});

test('every session of one kind can be ended at once', () => {
  const store = new SessionStore(database(), DAY);
  const one = store.add(KIND.owner);
  const two = store.add(KIND.owner);
  const app = store.add('app');
  assert.equal(store.deleteKind('password'), 2);
  assert.equal(store.get(one), undefined);
  assert.equal(store.get(two), undefined);
  assert.equal(store.get(app), 'app');
  assert.equal(store.deleteKind('password'), 0);
});
