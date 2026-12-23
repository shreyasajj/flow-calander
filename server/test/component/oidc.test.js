import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { startFake } from '../support/fakes.js';
import { startServer } from '../support/server.js';
import { legacySchema } from '../support/legacy-schema.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' };
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const cookie = (res) => res.headers.getSetCookie().map((v) => v.split(';')[0]).find((v) => !v.endsWith('='));

async function fixture(t, extra = {}, serverOptions = {}) {
  const provider = await startFake();
  t.after(() => provider.stop());
  provider.on('GET /.well-known/openid-configuration', { json: {
    issuer: provider.url, authorization_endpoint: `${provider.url}/authorize`, token_endpoint: `${provider.url}/token`,
    jwks_uri: `${provider.url}/jwks`, response_types_supported: ['code'], subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['client_secret_basic'],
  } });
  provider.on('GET /jwks', { json: { keys: [jwk] } });
  const server = await startServer({
    ...pinnedClock(clock),
    OIDC_ISSUER: provider.url, OIDC_CLIENT_ID: 'flow', OIDC_CLIENT_SECRET: 'secret',
    OIDC_REDIRECT_URI: 'http://127.0.0.1/api/auth/oidc/callback', ...extra,
  }, serverOptions);
  t.after(() => server.stop());
  async function begin() {
    const res = await fetch(`${server.url}/api/auth/oidc/login`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    const url = new URL(res.headers.get('location'));
    return { url, binding: cookie(res), headers: res.headers };
  }
  async function finish(flow, claims = {}, options = {}) {
    provider.on('POST /token', (req) => {
      assert.equal(req.headers.authorization, `Basic ${Buffer.from('flow:secret').toString('base64')}`);
      const body = new URLSearchParams(req.text);
      assert.equal(body.get('grant_type'), 'authorization_code');
      assert.equal(body.get('redirect_uri'), flow.url.searchParams.get('redirect_uri'));
      assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), flow.url.searchParams.get('code_challenge'));
      const now = Math.floor(clock() / 1000);
      const payload = { iss: provider.url, aud: 'flow', sub: 'alice', iat: now, exp: now + 300, nonce: flow.url.searchParams.get('nonce'), ...claims };
      const content = `${encode({ alg: 'RS256', kid: 'test', ...options.header })}.${encode(payload)}`;
      const signature = sign('RSA-SHA256', Buffer.from(content), privateKey).toString('base64url');
      return options.reply || { json: { access_token: 'access', token_type: 'Bearer', id_token: `${content}.${options.badSignature ? 'AAAA' : signature}` } };
    });
    return fetch(`${server.url}/api/auth/oidc/callback?code=code&state=${options.state || flow.url.searchParams.get('state')}`, {
      redirect: 'manual', headers: { Cookie: options.cookie || flow.binding },
    });
  }
  return { provider, server, begin, finish };
}

test('OIDC-only protects the API, authenticates with PKCE, and revokes sessions at logout', async (t) => {
  const { server, begin, finish } = await fixture(t);
  assert.equal((await server.api('/health')).data.authRequired, true);
  assert.equal((await server.api('/tasks')).status, 401);
  assert.equal((await server.api('/auth/login', { method: 'POST', body: {} })).status, 401);
  assert.deepEqual((await server.api('/auth')).data, { required: true, oidc: true, password: false, authenticated: false });
  const flow = await begin();
  assert.equal(flow.url.searchParams.get('scope'), 'openid profile email');
  assert.equal(flow.url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(flow.headers.get('cache-control'), 'no-store');
  const res = await finish(flow);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/');
  const session = cookie(res);
  assert.match(res.headers.get('set-cookie'), /HttpOnly/);
  assert.match(res.headers.get('set-cookie'), /SameSite=Lax/);
  assert.match(res.headers.get('set-cookie'), /Max-Age=2592000/, 'the browser keeps the sign-in for 30 days');
  const headers = { Cookie: session };
  assert.equal((await server.api('/tasks', { headers })).status, 200);
  assert.equal((await server.api('/auth', { headers })).data.authenticated, true);
  assert.equal((await finish(flow)).status, 400, 'a transaction can only be used once');
  assert.equal((await server.api('/tasks', { method: 'POST', body: { title: 'Authelia task' }, headers })).status, 200);
  assert.equal((await server.api('/tasks', { method: 'POST', body: {}, headers: { ...headers, Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(`${server.url}/api/tasks`, { method: 'POST', headers: { ...headers, 'Content-Type': 'text/plain' }, body: '{}' })).status, 403);
  assert.equal((await server.api('/auth/logout', { method: 'POST', body: {}, headers: { ...headers, Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await server.api('/auth/logout', { method: 'POST', body: {}, headers })).status, 200);
  assert.equal((await server.api('/tasks', { headers })).status, 401);
});

test('OIDC fails closed for invalid responses and missing browser binding', async (t) => {
  const { server, begin, finish } = await fixture(t);
  for (const [claims, options] of [
    [{ nonce: 'wrong' }, {}], [{ iss: 'https://evil.example' }, {}], [{ aud: 'other' }, {}],
    [{ exp: 1 }, {}], [{ sub: '' }, {}], [{}, { badSignature: true }], [{}, { state: 'wrong' }],
  ]) {
    const flow = await begin();
    const res = await finish(flow, claims, options);
    assert.equal(res.status, 400);
    assert.equal(cookie(res), undefined, 'no session on failure');
  }
  assert.equal((await fetch(`${server.url}/api/auth/oidc/callback?code=stolen&state=stolen`)).status, 400);
  const flow = await begin();
  assert.equal((await fetch(`${server.url}/api/auth/oidc/callback?error=access_denied&state=${flow.url.searchParams.get('state')}`, { headers: { Cookie: flow.binding } })).status, 400);
  assert.equal((await server.api('/tasks')).status, 401);
});

test('password clients still work when OIDC is enabled; secure cookies and recovery on discovery errors', async (t) => {
  const { server, provider, begin } = await fixture(t, { APP_PASSWORD: 'pw', OIDC_REDIRECT_URI: 'https://flow.example.com/api/auth/oidc/callback' });
  assert.equal((await server.api('/tasks')).status, 200);
  assert.equal((await server.api('/auth')).data.password, true);
  provider.on('GET /.well-known/openid-configuration', { status: 500 });
  assert.equal((await fetch(`${server.url}/api/auth/oidc/login`)).status, 503);
  provider.on('GET /.well-known/openid-configuration', { json: {
    issuer: provider.url, authorization_endpoint: `${provider.url}/authorize`, token_endpoint: `${provider.url}/token`, jwks_uri: `${provider.url}/jwks`,
  } });
  const flow = await begin();
  assert.match(flow.headers.get('set-cookie'), /__Host-flow_oidc=/);
  assert.match(flow.headers.get('set-cookie'), /; Secure/);
  assert.equal(flow.url.searchParams.get('redirect_uri'), 'https://flow.example.com/api/auth/oidc/callback');
});

test('HTTPS provider outages fail closed', async (t) => {
  const server = await startServer({
    ...pinnedClock(clock),
    OIDC_ISSUER: 'https://127.0.0.1:9', OIDC_CLIENT_ID: 'flow', OIDC_CLIENT_SECRET: 'secret',
    OIDC_REDIRECT_URI: 'https://flow.example.com/api/auth/oidc/callback',
  });
  t.after(() => server.stop());
  const res = await fetch(`${server.url}/api/auth/oidc/login`);
  assert.equal(res.status, 503);
  assert.equal((await server.api('/tasks')).status, 401);
});


test('token and signing-key failures never create a Flow session', async (t) => {
  const { server, begin, finish } = await fixture(t);
  const failures = [
    [{ nonce: undefined }, {}], [{ sub: undefined }, {}],
    [{}, { reply: { status: 400, json: { error: 'invalid_grant' } } }],
    [{}, { reply: { status: 500, body: 'provider unavailable' } }],
    [{}, { reply: { body: 'not JSON' } }],
    [{}, { reply: { json: { access_token: 'access', token_type: 'Bearer' } } }],
    [{}, { header: { alg: 'none' } }], [{}, { header: { kid: 'unknown' } }],
  ];
  for (const [claims, options] of failures) {
    const response = await finish(await begin(), claims, options);
    assert.equal(response.status, 400);
    assert.equal(cookie(response), undefined);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await server.api('/auth')).data.authenticated, false);
  }
  assert.equal((await server.api('/tasks')).status, 401);
});

test('signing-key outages do not create sessions', async (t) => {
  const { provider, begin, finish } = await fixture(t);
  provider.on('GET /jwks', { status: 503 });
  const response = await finish(await begin());
  assert.equal(response.status, 400);
  assert.equal(cookie(response), undefined);
});

test('callback is bound to its browser and rejects missing, duplicate, or replaced authorization responses', async (t) => {
  const { server, begin, finish } = await fixture(t);
  const alice = await begin();
  const bob = await begin();
  assert.notEqual(alice.binding, bob.binding);
  assert.equal((await finish(alice, {}, { cookie: bob.binding })).status, 400);
  assert.equal((await finish(alice)).status, 302, 'failed binding does not consume another browser transaction');
  for (const params of ['state=missing-code', 'code=code&state=one&state=two', 'code=code&code=other']) {
    const flow = await begin();
    const response = await fetch(`${server.url}/api/auth/oidc/callback?${params}`, {
      headers: { Cookie: flow.binding }, redirect: 'manual',
    });
    assert.equal(response.status, 400);
    assert.equal(cookie(response), undefined);
  }
});

test('new sign-in rotates the session and logout only revokes the current browser', async (t) => {
  const { server, begin, finish } = await fixture(t);
  const aliceSession = cookie(await finish(await begin()));
  const bobSession = cookie(await finish(await begin()));
  const flow = await begin();
  const response = await finish(flow, {}, { cookie: `${flow.binding}; ${aliceSession}` });
  const rotated = cookie(response);
  assert.notEqual(rotated, aliceSession);
  const tasks = (session) => server.api('/tasks', { headers: { Cookie: session } });
  assert.equal((await tasks(aliceSession)).status, 401);
  assert.equal((await tasks(rotated)).status, 200);
  assert.equal((await tasks(bobSession)).status, 200);
  await server.api('/auth/logout', { method: 'POST', body: {}, headers: { Cookie: rotated } });
  assert.equal((await tasks(rotated)).status, 401);
  assert.equal((await tasks(bobSession)).status, 200);
  assert.equal((await tasks('flow_session=forged')).status, 401);
});

test('sign-ins survive a restart, and so does calendar data', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-oidc-restart-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const { server, provider, begin, finish } = await fixture(t, {}, { dataDir });
  const session = cookie(await finish(await begin()));
  const { data: { task } } = await server.api('/tasks', {
    method: 'POST', body: { title: 'Keep after restart' }, headers: { Cookie: session },
  });
  const verifier = 'v'.repeat(43);
  const appLogin = await fetch(`${server.url}/api/auth/oidc/login?app_challenge=${createHash('sha256').update(verifier).digest('base64url')}`, { redirect: 'manual' });
  const code = (await (await finish({ url: new URL(appLogin.headers.get('location')), binding: cookie(appLogin) })).text()).match(/code=([\w-]+)/)[1];
  const { data: { token } } = await server.api('/auth/oidc/token', { method: 'POST', body: { code, verifier } });
  await server.stop();
  const restarted = await startServer({
    ...pinnedClock(clock),
    OIDC_ISSUER: provider.url, OIDC_CLIENT_ID: 'flow', OIDC_CLIENT_SECRET: 'secret',
    OIDC_REDIRECT_URI: 'http://127.0.0.1/api/auth/oidc/callback', APP_PASSWORD: 'recovery',
  }, { dataDir });
  t.after(() => restarted.stop());
  assert.equal((await restarted.api('/tasks', { auth: false, headers: { Cookie: session } })).status, 200);
  assert.equal((await restarted.api('/tasks', { auth: false, headers: { 'x-auth-token': token } })).status, 200);
  assert.equal((await restarted.api('/tasks', { auth: false, headers: { 'x-auth-token': session.split('=')[1] } })).status, 401, 'a browser session is not an app token');
  assert.ok((await restarted.api('/tasks')).data.some((entry) => entry.id === task.id));
});

test('secure callbacks set host-only session cookies and ignore proxy host spoofing', async (t) => {
  const { server, begin, finish } = await fixture(t, { OIDC_REDIRECT_URI: 'https://flow.example.com/api/auth/oidc/callback' });
  const flow = await begin();
  // Install a valid token response (the configured redirect remains HTTPS).
  const response = await finish(flow);
  assert.equal(response.status, 302);
  const sessionCookie = response.headers.getSetCookie().find((value) => value.startsWith('__Host-flow_session='));
  assert.match(sessionCookie, /; Secure/);
  assert.match(sessionCookie, /; HttpOnly/);
  assert.match(sessionCookie, /; Path=\//);
  assert.doesNotMatch(sessionCookie, /Domain=/i);
  const request = await fetch(`${server.url}/api/auth/oidc/login?redirect_uri=https://evil.example`, {
    redirect: 'manual', headers: { Host: 'evil.example', 'X-Forwarded-Host': 'evil.example', 'X-Forwarded-Proto': 'http' },
  });
  assert.equal(new URL(request.headers.get('location')).searchParams.get('redirect_uri'), 'https://flow.example.com/api/auth/oidc/callback');
});

test('same-origin audio uploads work with a session and cross-origin mutations cannot change data', async (t) => {
  const { server, begin, finish } = await fixture(t);
  const session = cookie(await finish(await begin()));
  const headers = { Cookie: session };
  const initial = (await server.api('/tasks', { headers })).data;
  for (const origin of ['null', 'https://evil.example', 'http://127.0.0.1.evil.example']) {
    const response = await server.api('/tasks', {
      method: 'POST', body: { title: 'Unwanted task' }, headers: { ...headers, Origin: origin },
    });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('access-control-allow-credentials'), null);
  }
  assert.deepEqual((await server.api('/tasks', { headers })).data, initial);
  const upload = await fetch(`${server.url}/api/ai/transcribe`, {
    method: 'POST', headers: { ...headers, Origin: 'http://127.0.0.1', 'Content-Type': 'audio/webm' },
    body: Buffer.from('recorded-audio'),
  });
  assert.equal(upload.status, 502, 'request reaches transcription and reports the unconfigured Whisper server');
  assert.match((await upload.json()).error, /Whisper/);
});

test('failed OIDC callbacks share the configured sign-in rate limit', async (t) => {
  const { server } = await fixture(t, { LOGIN_ATTEMPTS_PER_15_MIN: '1' });
  const failed = await fetch(`${server.url}/api/auth/oidc/callback`);
  assert.equal(failed.status, 400);
  const limited = await fetch(`${server.url}/api/auth/oidc/callback`);
  assert.equal(limited.status, 429);
  assert.equal((await fetch(`${server.url}/api/auth/oidc/login`)).status, 429);
  assert.equal((await server.api('/tasks')).status, 401);
});

test('native app sign-in: one-time code bound to the app verifier yields a bearer session', async (t) => {
  const { server, begin, finish } = await fixture(t);
  const verifier = 'v'.repeat(43);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const beginApp = async (value = challenge) => {
    const res = await fetch(`${server.url}/api/auth/oidc/login?app_challenge=${value}`, { redirect: 'manual' });
    return { res, url: res.status === 302 && new URL(res.headers.get('location')), binding: cookie(res) };
  };
  for (const bad of ['short', `${challenge}!`]) assert.equal((await beginApp(bad)).res.status, 400);

  const callback = await finish(await beginApp());
  assert.equal(callback.status, 200);
  assert.equal(cookie(callback), undefined, 'the browser gets no session');
  const html = await callback.text();
  const code = html.match(/com\.flowcalendar\.app:\/\/auth\?code=([\w-]+)/)[1];
  const exchange = (body) => server.api('/auth/oidc/token', { method: 'POST', body });

  assert.equal((await exchange({ code, verifier: 'w'.repeat(43) })).status, 400, 'wrong verifier');
  assert.equal((await exchange({ code, verifier })).status, 400, 'a failed attempt burns the code');

  const code2 = (await (await finish(await beginApp())).text()).match(/code=([\w-]+)/)[1];
  const { status, data } = await exchange({ code: code2, verifier });
  assert.equal(status, 200);
  assert.equal((await exchange({ code: code2, verifier })).status, 400, 'codes are single use');
  for (const body of [{}, { code: 1, verifier }, { code: code2 }]) assert.equal((await exchange(body)).status, 400);
  assert.equal((await fetch(`${server.url}/api/auth/oidc/token`, { method: 'POST' })).status, 400, 'no body at all');

  const headers = { 'x-auth-token': data.token };
  assert.equal((await server.api('/auth', { headers })).data.authenticated, true);
  assert.equal((await server.api('/tasks', { method: 'POST', body: { title: 'From the app' }, headers: { ...headers, Origin: 'https://localhost' } })).status, 200);
  assert.equal((await server.api('/tasks', { headers: { 'x-auth-token': 'forged' } })).status, 401);
  assert.equal((await server.api('/auth/logout', { method: 'POST', body: {}, headers: { ...headers, Origin: 'https://localhost' } })).status, 200);
  assert.equal((await server.api('/tasks', { headers })).status, 401, 'logout revokes the app session');

  const browser = await finish(await begin());
  assert.equal(browser.headers.get('location'), '/', 'browser sign-in is unchanged');
});

/** The app's Authelia sign-in, start to finish. → the app session token */
async function appSignIn(server, begin, finish) {
  const verifier = 'v'.repeat(43);
  const res = await fetch(`${server.url}/api/auth/oidc/login?app_challenge=${createHash('sha256').update(verifier).digest('base64url')}`, { redirect: 'manual' });
  const code = (await (await finish({ url: new URL(res.headers.get('location')), binding: cookie(res) })).text()).match(/code=([\w-]+)/)[1];
  return (await server.api('/auth/oidc/token', { method: 'POST', body: { code, verifier }, auth: false })).data.token;
}

test('an app sign-in from before the upgrade still works after it', async (t) => {
  const token = 'an-app-session-token-issued-before-the-upgrade';
  const hash = createHash('sha256').update(token).digest('hex');
  // A server from before migrations, and one from the last release (schema 2): both kept Authelia
  // sessions in oidc_sessions.
  const builders = { legacy: (db) => legacySchema(db), release: (db) => migrate(db, MIGRATIONS.slice(0, 2)) };
  for (const [name, build] of Object.entries(builders)) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-oidc-upgrade-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const old = new Database(path.join(dataDir, 'flow.db'));
    build(old);
    old.exec('CREATE TABLE oidc_sessions (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, expires INTEGER NOT NULL)');
    old.prepare("INSERT INTO oidc_sessions (hash, kind, expires) VALUES (?, 'app', ?)").run(hash, clock() + 86_400_000);
    old.close();
    const { server } = await fixture(t, {}, { dataDir });
    const headers = { 'x-auth-token': token };
    assert.equal((await server.api('/tasks', { headers })).status, 200, name);
    assert.equal((await server.api('/auth', { headers })).data.authenticated, true, name);
    await server.stop();
  }
});

test('a password session and Authelia sessions sign out independently', async (t) => {
  const { server, begin, finish } = await fixture(t, { APP_PASSWORD: 'pw' });
  const password = (await server.api('/auth/login', { method: 'POST', body: { password: 'pw' }, auth: false })).data.token;
  const app = await appSignIn(server, begin, finish);
  const browser = cookie(await finish(await begin()));
  const as = (token, p = '/tasks', options = {}) => server.api(p, { auth: false, ...options, headers: { 'x-auth-token': token, Origin: 'https://localhost', ...options.headers } });
  assert.equal((await as(password)).status, 200);
  assert.equal((await as(app)).status, 200);
  assert.deepEqual((await as(password, '/auth')).data, { required: true, oidc: true, password: true, authenticated: true });

  assert.equal((await as(password, '/auth/logout', { method: 'POST', body: {} })).status, 200);
  assert.equal((await as(password)).status, 401);
  assert.equal((await as(app)).status, 200, 'the app session is untouched');
  assert.equal((await server.api('/tasks', { auth: false, headers: { Cookie: browser } })).status, 200, 'the browser session is untouched');

  assert.equal((await as(app, '/auth/logout', { method: 'POST', body: {} })).status, 200);
  assert.equal((await as(app)).status, 401);
  assert.equal((await server.api('/tasks')).status, 200, "the harness's own password session is untouched");
  assert.equal((await server.api('/tasks', { auth: false, headers: { Cookie: browser } })).status, 200);
});

test('signing out ends every session the request presents', async (t) => {
  const { server, begin, finish } = await fixture(t, { APP_PASSWORD: 'pw' });
  const signIn = async () => (await server.api('/auth/login', { method: 'POST', body: { password: 'pw' }, auth: false })).data.token;
  const browserOnly = (browser) => server.api('/tasks', { auth: false, headers: { Cookie: browser } });
  const headerOnly = (token) => server.api('/tasks', { auth: false, headers: { 'x-auth-token': token } });
  const logout = (headers) => server.api('/auth/logout', { method: 'POST', body: {}, auth: false, headers });

  // A password session and the browser cookie, sent together (same origin): both end.
  let password = await signIn();
  let browser = cookie(await finish(await begin()));
  const out = await logout({ 'x-auth-token': password, Cookie: browser });
  assert.equal(out.status, 200);
  assert.match(out.headers.get('set-cookie') ?? '', /flow_session=;/, 'the cookie is cleared');
  assert.equal((await headerOnly(password)).status, 401);
  assert.equal((await browserOnly(browser)).status, 401, 'a reload does not sign the browser back in');

  // An app session and the browser cookie: both end.
  const app = await appSignIn(server, begin, finish);
  browser = cookie(await finish(await begin()));
  assert.equal((await logout({ 'x-auth-token': app, Cookie: browser })).status, 200);
  assert.equal((await headerOnly(app)).status, 401);
  assert.equal((await browserOnly(browser)).status, 401);

  // From another origin the header session still ends; the cookie is only ended from Flow's own.
  password = await signIn();
  browser = cookie(await finish(await begin()));
  assert.equal((await logout({ 'x-auth-token': password, Cookie: browser, Origin: 'https://evil.example' })).status, 200);
  assert.equal((await headerOnly(password)).status, 401);
  assert.equal((await browserOnly(browser)).status, 200);
  assert.equal((await logout({ Cookie: browser, Origin: 'https://evil.example' })).status, 403);
  assert.equal((await browserOnly(browser)).status, 200);
});

test('an older app build can still sign in', async (t) => {
  const { server } = await fixture(t, { APP_PASSWORD: 'pw' });
  // Exactly what the UI before session tokens sends: the password, then the returned token.
  const login = await fetch(`${server.url}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://localhost' }, body: JSON.stringify({ password: 'pw' }),
  });
  assert.equal(login.status, 200);
  const { token } = await login.json();
  const tasks = await fetch(`${server.url}/api/tasks`, { headers: { 'x-auth-token': token, Origin: 'https://localhost' } });
  assert.equal(tasks.status, 200);
  assert.ok(Array.isArray(await tasks.json()));
  const created = await fetch(`${server.url}/api/tasks`, {
    method: 'POST', headers: { 'x-auth-token': token, Origin: 'https://localhost', 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'From an old build' }),
  });
  assert.equal(created.status, 200);
});

test('with Authelia only, a signed-in browser can create a token and the token works without a cookie', async (t) => {
  const { server, begin, finish } = await fixture(t);
  const headers = { Cookie: cookie(await finish(await begin())) };
  const created = await server.api('/tokens', { method: 'POST', body: { name: 'Home Assistant', scopes: ['say'] }, headers: { ...headers, Origin: 'http://127.0.0.1' } });
  assert.equal(created.status, 200);
  const bearer = { Authorization: `Bearer ${created.data.token}` };
  assert.equal((await server.api('/capture', { method: 'POST', body: { text: 'from home assistant' }, headers: bearer })).status, 201);
  assert.equal((await server.api('/settings', { headers: bearer })).status, 403);
  assert.equal((await server.api('/settings', { headers: { ...bearer, ...headers } })).status, 403, 'a cookie does not widen a token');
  const crossOrigin = await server.api('/tokens', { method: 'POST', body: { name: 'Evil', scopes: ['say'] }, headers: { ...headers, Origin: 'https://evil.example' } });
  assert.equal(crossOrigin.status, 403);
  assert.equal((await server.api('/tokens', { headers })).data.length, 1);
});
