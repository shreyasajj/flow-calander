import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createOidc as create, TokenStore, SessionStore, sessionTtl } from '../../src/oidc.js';

const createOidc = (env) => create(env, new Database(':memory:'));

test('OIDC is opt-in, and partial or unsafe configuration fails at startup', () => {
  assert.equal(createOidc({}), null);
  assert.throws(() => createOidc({ OIDC_CLIENT_ID: 'flow' }), /OIDC requires/);
  const env = { OIDC_CLIENT_ID: 'flow', OIDC_CLIENT_SECRET: 'secret', OIDC_ISSUER: 'https://auth.example.com', OIDC_REDIRECT_URI: 'https://flow.example.com/api/auth/oidc/callback' };
  for (const value of ['http://auth.example.com', 'ftp://localhost', 'https://user:pw@auth.example.com', 'https://auth.example.com?foo=bar', 'https://auth.example.com#hash']) {
    assert.throws(() => createOidc({ ...env, OIDC_ISSUER: value }), /HTTPS/);
  }
  assert.throws(() => createOidc({ ...env, OIDC_REDIRECT_URI: 'https://flow.example.com/wrong' }), /path/);
  const oidc = createOidc(env);
  assert.equal(oidc.authenticated({ headers: {} }), false);
  assert.equal(oidc.safeRequest({ method: 'GET' }), true);
  assert.equal(oidc.safeRequest({ method: 'POST', headers: { origin: 'https://flow.example.com' } }), true);
  assert.equal(oidc.safeRequest({ method: 'POST', headers: { origin: 'https://evil.example' } }), false);
});


test('browser credentials expire, have bounded capacity, and can be revoked', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const store = new TokenStore(100, 2);
  const first = store.add({ state: 'one' });
  const second = store.add({ state: 'two' });
  assert.notEqual(first, second);
  assert.deepEqual(store.get(first), { state: 'one' });
  assert.throws(() => store.add({}), /Too many/);
  store.delete(first);
  assert.equal(store.get(first), undefined);
  store.add({ state: 'three' });
  t.mock.timers.tick(100);
  assert.equal(store.get(second), undefined);
  const fresh = store.add({ state: 'four' });
  assert.equal(store.entries.size, 1);
  assert.deepEqual(store.get(fresh), { state: 'four' });
});

test('every incomplete OIDC configuration is rejected, including empty values', () => {
  const env = {
    OIDC_CLIENT_ID: 'flow', OIDC_CLIENT_SECRET: 'secret', OIDC_ISSUER: 'https://auth.example.com',
    OIDC_REDIRECT_URI: 'https://flow.example.com/api/auth/oidc/callback',
  };
  for (const key of Object.keys(env)) {
    const partial = { ...env };
    delete partial[key];
    assert.throws(() => createOidc(partial), /OIDC requires/);
    assert.throws(() => createOidc({ ...env, [key]: '' }), /OIDC requires/);
  }
  for (const key of ['OIDC_ISSUER', 'OIDC_REDIRECT_URI']) {
    for (const value of ['not a URL', '//auth.example.com', 'http://auth.example.com', 'javascript:alert(1)', 'https://auth.example.com#fragment', 'https://auth.example.com?query=1']) {
      assert.throws(() => createOidc({ ...env, [key]: value }));
    }
  }
});

test('development HTTP is restricted to loopback hosts', () => {
  for (const hostname of ['localhost', '127.0.0.1', '[::1]']) {
    assert.ok(createOidc({
      OIDC_CLIENT_ID: 'flow', OIDC_CLIENT_SECRET: 'secret', OIDC_ISSUER: `http://${hostname}:9091`,
      OIDC_REDIRECT_URI: `http://${hostname}:3000/api/auth/oidc/callback`,
    }));
  }
  for (const hostname of ['localhost.evil.example', '127.0.0.1.evil.example', '192.168.1.1']) {
    assert.throws(() => createOidc({
      OIDC_CLIENT_ID: 'flow', OIDC_CLIENT_SECRET: 'secret', OIDC_ISSUER: `http://${hostname}`,
      OIDC_REDIRECT_URI: 'https://flow.example.com/api/auth/oidc/callback',
    }), /HTTPS/);
  }
});

test('session CSRF rules accept reads, same-origin uploads and JSON, and reject cross-origin mutations', () => {
  const oidc = createOidc({
    OIDC_CLIENT_ID: 'flow', OIDC_CLIENT_SECRET: 'secret', OIDC_ISSUER: 'https://auth.example.com',
    OIDC_REDIRECT_URI: 'https://flow.example.com/api/auth/oidc/callback',
  });
  const request = (method, origin, contentType) => ({
    method, headers: { origin }, is: (type) => contentType === type,
  });
  for (const method of ['GET', 'HEAD', 'OPTIONS']) assert.equal(oidc.safeRequest(request(method)), true);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const type of ['application/json', 'audio/webm', 'audio/ogg']) {
      assert.equal(oidc.safeRequest(request(method, 'https://flow.example.com', type)), true);
    }
    assert.equal(oidc.safeRequest(request(method, undefined, 'application/json')), true);
    for (const origin of ['null', 'https://evil.example', 'http://flow.example.com', 'https://flow.example.com.evil.example', 'https://flow.example.com:444']) {
      assert.equal(oidc.safeRequest(request(method, origin, 'application/json')), false);
    }
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data', undefined]) {
      assert.equal(oidc.safeRequest(request(method, undefined, type)), false);
    }
  }
});

test('sessions are stored hashed, keep browser and app apart, expire, and can be revoked', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const db = new Database(':memory:');
  const store = new SessionStore(db, 100);
  const browser = store.add('browser');
  const app = store.add('app');
  assert.equal(store.get(browser), 'browser');
  assert.equal(store.get(app), 'app');
  const stored = db.prepare('SELECT hash FROM oidc_sessions').all().map((row) => row.hash);
  assert.ok(!stored.includes(browser) && !stored.includes(app), 'raw tokens are never stored');
  for (const bad of [undefined, '', 42, 'forged']) assert.equal(store.get(bad), undefined);
  store.delete(app);
  store.delete(undefined);
  assert.equal(store.get(app), undefined);
  assert.equal(new SessionStore(db, 100).get(browser), 'browser', 'a new process sees existing sessions');
  t.mock.timers.tick(100);
  assert.equal(store.get(browser), undefined);
  store.add('browser');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM oidc_sessions').get().n, 1, 'expired sessions are pruned');
});

test('OIDC_SESSION_DAYS sets the sign-in lifetime (default 30 days)', () => {
  const day = 24 * 60 * 60 * 1000;
  assert.equal(sessionTtl({}), 30 * day);
  assert.equal(sessionTtl({ OIDC_SESSION_DAYS: '7' }), 7 * day);
  assert.equal(sessionTtl({ OIDC_SESSION_DAYS: '0.5' }), day / 2);
  for (const value of ['0', '-1', '366', 'forever', '']) assert.throws(() => sessionTtl({ OIDC_SESSION_DAYS: value }), /OIDC_SESSION_DAYS/);
});
