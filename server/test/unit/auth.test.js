// Unit: authentication decisions as plain functions — constant-time comparison, bearer headers,
// the integration-token allow-list, public paths, the password-change check and who is calling.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { SessionStore } from '../../src/sessions.js';
import { createToken, revokeToken, findToken } from '../../src/tokens.js';
import { safeEqual, bearerOf, tokenMayCall, isPublicPath, syncPasswordSessions, identify } from '../../src/auth.js';

const DAY = 24 * 60 * 60 * 1000;
/** The stored kind of a session the owner started with APP_PASSWORD. */
const KIND = { owner: 'password' };

function database() {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  return db;
}
const settingsText = (db) => JSON.stringify(db.prepare('SELECT * FROM settings').all());

test('safeEqual is true only for equal non-empty text', () => {
  assert.equal(safeEqual('secret', 'secret'), true);
  assert.equal(safeEqual('secret', 'secreT'), false, 'different, same length');
  assert.equal(safeEqual('secret', 'secret '), false, 'different lengths');
  assert.equal(safeEqual('secret', 's'.repeat(10_000)), false);
  assert.equal(safeEqual('', ''), false);
  assert.equal(safeEqual('secret', ''), false);
  assert.equal(safeEqual(undefined, undefined), false);
  assert.equal(safeEqual('secret', undefined), false);
  assert.equal(safeEqual(42, 42), false);
  assert.equal(safeEqual('42', 42), false);
  assert.equal(safeEqual({}, 'x'), false);
  assert.equal(safeEqual('pässwörd ✓', 'pässwörd ✓'), true, 'not only ASCII');
  assert.equal(safeEqual('secret', 'secret\0'), false, 'a zero at the end is a character');
  for (const n of [4091, 4092, 4093, 10_000]) {
    const long = 's'.repeat(n);
    assert.equal(safeEqual(long, 's'.repeat(n)), true, `${n} characters`);
    assert.equal(safeEqual(long, `${long.slice(1)}t`), false, `${n} characters, the last different`);
    assert.equal(safeEqual(long, `${long}s`), false, `${n} characters and one more`);
  }
});

test('a bearer header yields its token, a malformed one an empty token, anything else nothing', () => {
  assert.equal(bearerOf('Bearer abc'), 'abc');
  assert.equal(bearerOf('bearer abc'), 'abc');
  assert.equal(bearerOf('Bearer   abc  '), 'abc');
  assert.equal(bearerOf('Basic abc'), null);
  // Anything starting with "Bearer" is a bearer header, so it is judged alone (as no valid token).
  assert.equal(bearerOf('Bearer'), '');
  assert.equal(bearerOf('Bearer '), '');
  assert.equal(bearerOf('Bearerabc'), '');
  assert.equal(bearerOf('Bearer a b'), '');
  assert.equal(bearerOf(undefined), null);
  assert.equal(bearerOf(''), null);
});

test('a token reaches only the listed routes', () => {
  const say = ['say'];
  assert.equal(tokenMayCall(say, 'POST', '/say'), true);
  assert.equal(tokenMayCall(say, 'POST', '/capture'), true);
  for (const [method, path] of [
    ['GET', '/schedule'], ['GET', '/status'], ['GET', '/settings'], ['PUT', '/settings'], ['GET', '/tasks'],
    ['DELETE', '/tasks/x'], ['GET', '/tokens'], ['POST', '/tokens'], ['GET', '/captures'], ['POST', '/SAY'],
    ['POST', '/say/'], ['GET', '/say'], ['HEAD', '/say'], ['POST', '/capture/'], ['POST', '/captures'], ['POST', '//say'],
  ]) {
    assert.equal(tokenMayCall(say, method, path), false, `${method} ${path}`);
  }
  const read = ['read'];
  assert.equal(tokenMayCall(read, 'GET', '/schedule'), true);
  assert.equal(tokenMayCall(read, 'GET', '/status'), true);
  assert.equal(tokenMayCall(read, 'POST', '/say'), false);
  assert.equal(tokenMayCall(read, 'POST', '/capture'), false);
  assert.equal(tokenMayCall(read, 'HEAD', '/schedule'), false);
  assert.equal(tokenMayCall(read, 'POST', '/schedule'), false);
  const capture = ['capture'];
  assert.equal(tokenMayCall(capture, 'POST', '/capture'), true);
  assert.equal(tokenMayCall(capture, 'POST', '/say'), false);
  assert.equal(tokenMayCall(capture, 'GET', '/schedule'), false);
  for (const [method, path] of [['POST', '/say'], ['POST', '/capture'], ['GET', '/schedule'], ['GET', '/status'], ['GET', '/settings']]) {
    assert.equal(tokenMayCall(['signals', 'notify'], method, path), false, `${method} ${path}`);
    assert.equal(tokenMayCall([], method, path), false);
  }
  assert.equal(tokenMayCall(undefined, 'POST', '/say'), false);
  // Phase 12b: signals reaches one route, and nothing else reaches it or its neighbours.
  assert.equal(tokenMayCall(['signals'], 'POST', '/signals'), true);
  for (const [method, path] of [['GET', '/signals'], ['POST', '/signals/doubt'], ['POST', '/signals/clear'], ['POST', '/signals/'], ['POST', '/Signals'], ['PUT', '/signals'], ['GET', '/status'], ['POST', '/nudges/answer']]) {
    assert.equal(tokenMayCall(['signals'], method, path), false, `${method} ${path}`);
  }
  for (const scopes of [['say'], ['capture'], ['read'], ['notify'], ['say', 'capture', 'read', 'notify']]) {
    for (const [method, path] of [['POST', '/signals'], ['GET', '/signals'], ['POST', '/signals/doubt'], ['POST', '/signals/clear']]) {
      assert.equal(tokenMayCall(scopes, method, path), false, `${scopes} ${method} ${path}`);
    }
  }
});

test('only sign-in, health, federation and the feed skip the guard', () => {
  for (const path of ['/health', '/auth', '/auth/login', '/auth/logout', '/auth/oidc/callback', '/federation', '/federation/propose', '/feed/abc', '/feed/abc.ics']) {
    assert.equal(isPublicPath(path), true, path);
  }
  for (const path of ['/authors', '/authx/login', '/tasks', '/tokens', '/feed-info', '/feed', '/federations', '/healthz', '/health/x', '/say', '/', '']) {
    assert.equal(isPublicPath(path), false, path);
  }
});

test('the password is not stored, only a salted check value', () => {
  const db = database();
  syncPasswordSessions(db, 'pw-of-the-owner', new SessionStore(db, DAY));
  assert.ok(!settingsText(db).includes('pw-of-the-owner'));
  const value = db.prepare("SELECT value FROM settings WHERE key = 'password_check'").get().value;
  assert.match(value, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  const other = database();
  syncPasswordSessions(other, 'pw-of-the-owner', new SessionStore(other, DAY));
  assert.notEqual(other.prepare("SELECT value FROM settings WHERE key = 'password_check'").get().value, value, 'salted');
});

test('the same password keeps sessions, a changed or removed one ends them', () => {
  const db = database();
  const store = new SessionStore(db, DAY);
  assert.equal(syncPasswordSessions(db, 'pw', store), 0, 'first start: nothing to end');
  const session = store.add(KIND.owner);
  const app = store.add('app');
  assert.equal(syncPasswordSessions(db, 'pw', store), 0);
  assert.equal(store.get(session), 'password');
  assert.equal(syncPasswordSessions(db, 'other', store), 1);
  assert.equal(store.get(session), undefined);
  assert.equal(store.get(app), 'app', 'Authelia sessions are not touched');
  const next = store.add(KIND.owner);
  assert.equal(syncPasswordSessions(db, 'other', store), 0, 'the new password is remembered');
  assert.equal(syncPasswordSessions(db, '', store), 1);
  assert.equal(store.get(next), undefined);
  assert.equal(db.prepare("SELECT 1 FROM settings WHERE key = 'password_check'").get(), undefined, 'check value deleted');
  assert.equal(syncPasswordSessions(db, '', store), 0);
  assert.equal(store.get(app), 'app');
});

test('a corrupt check value ends password sessions instead of failing', () => {
  const db = database();
  const store = new SessionStore(db, DAY);
  syncPasswordSessions(db, 'pw', store);
  store.add(KIND.owner);
  for (const broken of ['nonsense', 'scrypt$zz$zz', 'scrypt$00$00']) {
    db.prepare("UPDATE settings SET value = ? WHERE key = 'password_check'").run(broken);
    store.add(KIND.owner);
    assert.ok(syncPasswordSessions(db, 'pw', store) >= 1, broken);
  }
  assert.equal(syncPasswordSessions(db, 'pw', store), 0, 'a fresh value is stored');
});

// ---------- identify ----------

const NOW = 1_800_000_000_000;
/** A fake OIDC helper: `browser` is the cookie value of a valid browser session. */
const fakeOidc = (sessions, browser) => ({
  authenticated: (req) => req.headers.cookie === `flow_session=${browser}` || sessions.get(req.headers['x-auth-token']) === 'app',
  appAuthenticated: (req) => sessions.get(req.headers['x-auth-token']) === 'app',
});

function world({ password = 'pw', oidc = true } = {}) {
  const db = database();
  const sessions = new SessionStore(db, DAY);
  const browser = sessions.add('browser');
  const tokens = {
    owner: sessions.add(KIND.owner),
    app: sessions.add('app'),
    browser,
    integration: createToken(db, { name: 'HA', scopes: ['say', 'read'] }, { makeId: () => 'tok1', now: NOW }).token,
  };
  const deps = { db, password, oidc: oidc ? fakeOidc(sessions, browser) : null, sessions, findToken, now: NOW };
  const who = (headers) => identify({ headers, method: 'GET', path: '/tasks' }, deps);
  return { db, tokens, who };
}

test('an open server lets anyone in', () => {
  const { who, tokens } = world({ password: '', oidc: false });
  assert.deepEqual(who({}), { kind: 'open' });
  assert.deepEqual(who({ authorization: 'Bearer flow_nope' }), { kind: 'open' });
  assert.deepEqual(who({ 'x-auth-token': tokens.owner }), { kind: 'open' });
});

test('a live integration token is recognised with its scopes', () => {
  const { who, tokens } = world();
  assert.deepEqual(who({ authorization: `Bearer ${tokens.integration}` }), { kind: 'token', id: 'tok1', scopes: ['say', 'read'] });
});

test('a bearer header that is not a live token is a bad token even with a valid session beside it', () => {
  const { db, who, tokens } = world();
  const beside = { 'x-auth-token': tokens.owner, cookie: `flow_session=${tokens.browser}` };
  for (const value of ['flow_nope', tokens.owner, tokens.app, 'pw', `${tokens.integration}x`]) {
    assert.deepEqual(who({ authorization: `Bearer ${value}`, ...beside }), { kind: 'bad_token' }, value);
  }
  revokeToken(db, 'tok1', NOW);
  assert.deepEqual(who({ authorization: `Bearer ${tokens.integration}`, ...beside }), { kind: 'bad_token' }, 'revoked');
});

test('a malformed bearer header is a bad token, never a fall-through to the session beside it', () => {
  const { who, tokens } = world();
  const beside = { 'x-auth-token': tokens.owner, cookie: `flow_session=${tokens.browser}` };
  for (const value of ['Bearer', 'Bearer ', 'bearer  ', `Bearer ${tokens.integration} extra`, `Bearer${tokens.integration}`]) {
    assert.deepEqual(who({ authorization: value, ...beside }), { kind: 'bad_token' }, value);
  }
});

test('a non-bearer authorization header is ignored', () => {
  const { who, tokens } = world();
  assert.equal(who({ authorization: 'Basic dXNlcjpwYXNz' }), null);
  assert.deepEqual(who({ authorization: 'Basic dXNlcjpwYXNz', 'x-auth-token': tokens.owner }), { kind: 'session', via: 'header' });
});

test('a password session is accepted only while a password is configured', () => {
  assert.deepEqual(world().who({ 'x-auth-token': world().tokens.owner }), null, 'a session of another database is nobody');
  const configured = world();
  assert.deepEqual(configured.who({ 'x-auth-token': configured.tokens.owner }), { kind: 'session', via: 'header' });
  const without = world({ password: '' });
  assert.equal(without.who({ 'x-auth-token': without.tokens.owner }), null);
});

test('the password itself is not a session', () => {
  const { who } = world();
  assert.equal(who({ 'x-auth-token': 'pw' }), null);
});

test('an app session is accepted only with OIDC', () => {
  const withOidc = world();
  assert.deepEqual(withOidc.who({ 'x-auth-token': withOidc.tokens.app }), { kind: 'session', via: 'header' });
  const without = world({ oidc: false });
  assert.equal(without.who({ 'x-auth-token': without.tokens.app }), null);
});

test('a browser cookie is a cookie session', () => {
  const { who, tokens } = world();
  assert.deepEqual(who({ cookie: `flow_session=${tokens.browser}` }), { kind: 'session', via: 'cookie' });
  assert.deepEqual(who({ cookie: `flow_session=${tokens.browser}`, 'x-auth-token': tokens.owner }), { kind: 'session', via: 'header' }, 'a header session needs no origin check');
});

test('a browser session sent as a header is nobody', () => {
  const { who, tokens } = world();
  assert.equal(who({ 'x-auth-token': tokens.browser }), null);
});

test('no credentials is nobody', () => {
  const { who } = world();
  assert.equal(who({}), null);
  assert.equal(who({ 'x-auth-token': '' }), null);
  assert.equal(world({ oidc: false }).who({}), null);
});
