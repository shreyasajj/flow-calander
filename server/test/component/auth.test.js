// Component: sign-in, password protection, rate limiting and CORS.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, waitFor } from '../support/server.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

let server;
before(async () => {
  server = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'pw', CORS_ORIGINS: 'https://app.example.com, https://pwa.example.com/' });
});
after(() => server?.stop());

const login = (s, password) => s.api('/auth/login', { method: 'POST', body: { password }, auth: false });
const preflight = (origin) => fetch(`${server.url}/api/tasks`, {
  method: 'OPTIONS',
  headers: { Origin: origin, 'Access-Control-Request-Method': 'PATCH', 'Access-Control-Request-Headers': 'x-auth-token' },
});

describe('happy paths', () => {
  test('health is public and says a password is needed', async () => {
    const { status, data } = await server.api('/health', { auth: false });
    assert.equal(status, 200);
    assert.deepEqual(data, { app: 'flow-calendar', ok: true, authRequired: true });
    assert.deepEqual((await server.api('/auth', { auth: false })).data, { required: true, authenticated: false });
  });

  test('the right password returns a token that unlocks the API', async () => {
    const { status, data } = await login(server, 'pw');
    assert.equal(status, 200);
    assert.equal(data.ok, true);
    const res = await server.api('/tasks', { auth: false, headers: { 'x-auth-token': data.token } });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data));
  });

  test('successful sign-ins never count towards the rate limit', async () => {
    const strict = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'pw', LOGIN_ATTEMPTS_PER_15_MIN: '2' });
    try {
      for (let i = 0; i < 5; i++) assert.equal((await login(strict, 'pw')).status, 200);
    } finally {
      await strict.stop();
    }
  });

  test('without APP_PASSWORD the API is open and login is a no-op', async () => {
    const open = await startServer(pinnedClock(clock));
    try {
      assert.equal((await open.api('/health')).data.authRequired, false);
      assert.equal((await open.api('/tasks')).status, 200);
      assert.deepEqual((await login(open, 'anything')).data, { ok: true });
      assert.deepEqual((await open.api('/auth')).data, { required: false, authenticated: true });
    } finally {
      await open.stop();
    }
  });

  test('CORS allows the Android app origins and configured origins (trailing slash ignored)', async () => {
    for (const origin of ['https://localhost', 'http://localhost', 'capacitor://localhost', 'ionic://localhost', 'https://app.example.com', 'https://pwa.example.com']) {
      const res = await preflight(origin);
      assert.equal(res.status, 204, origin);
      assert.equal(res.headers.get('access-control-allow-origin'), origin);
      assert.match(res.headers.get('access-control-allow-headers'), /x-auth-token/);
      assert.match(res.headers.get('access-control-allow-methods'), /PATCH/);
    }
  });

  test('CORS_ORIGINS=* allows any origin', async () => {
    const any = await startServer({ ...pinnedClock(clock), CORS_ORIGINS: '*' });
    try {
      const res = await fetch(`${any.url}/api/tasks`, { method: 'OPTIONS', headers: { Origin: 'https://anything.example' } });
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), 'https://anything.example');
    } finally {
      await any.stop();
    }
  });
});

describe('unhappy paths', () => {
  test('API calls without a token, or with a wrong one, are 401', async () => {
    assert.equal((await server.api('/tasks', { auth: false })).status, 401);
    const wrong = await server.api('/tasks', { auth: false, headers: { 'x-auth-token': 'guess' } });
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong.data, { error: 'Unauthorized' });
    assert.equal((await server.api('/settings', { method: 'PUT', body: {}, auth: false })).status, 401);
  });

  test('a wrong or missing password is 401 with no token', async () => {
    for (const password of ['nope', '', undefined]) {
      const { status, data } = await login(server, password);
      assert.equal(status, 401);
      assert.equal(data.token, undefined);
      assert.equal(data.error, 'Wrong password');
    }
  });

  test('repeated wrong passwords are rate limited, even if the next one is right', async () => {
    const limited = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'pw', LOGIN_ATTEMPTS_PER_15_MIN: '3' });
    try {
      const statuses = [];
      for (let i = 0; i < 4; i++) statuses.push((await login(limited, 'wrong')).status);
      assert.deepEqual(statuses, [401, 401, 401, 429]);
      const blocked = await login(limited, 'pw');
      assert.equal(blocked.status, 429);
      assert.match(blocked.data.error, /Too many login attempts/);
    } finally {
      await limited.stop();
    }
  });

  test('CORS refuses unknown origins and sends no allow-origin header', async () => {
    for (const origin of ['https://evil.example', 'https://app.example.com.evil.example', 'null']) {
      const res = await preflight(origin);
      assert.equal(res.status, 403, origin);
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    }
    // A simple GET from an unknown origin gets no CORS header either, so the browser hides the response.
    const get = await fetch(`${server.url}/api/health`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(get.headers.get('access-control-allow-origin'), null);
  });

  test('a body that is not JSON never reaches the log or the reply, whatever the path', async () => {
    const marker = 'hunter2-marker-7f3a';
    for (const target of ['//api/auth/login', '/API/auth/login', '/api//auth/login', '/not-api', '/api/auth/login']) {
      const res = await fetch(`${server.url}${target}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: `{"password": ${marker}` });
      assert.ok(!(await res.text()).includes(marker), `${target}: the reply repeats the body`);
    }
    // The last request is logged by kind; the log is in order, so once that line is there, any line
    // the earlier requests wrote is there too.
    await waitFor(() => /request failed: SyntaxError/.test(server.logs.join('')), { what: 'the last failure to be logged' });
    assert.ok(!server.logs.join('').includes(marker), 'the body reached the log');
  });

  test('a preflight with no Origin header is refused', async () => {
    assert.equal((await fetch(`${server.url}/api/tasks`, { method: 'OPTIONS' })).status, 403);
  });
});

describe('behind a reverse proxy', () => {
  test('each client has its own sign-in limit when TRUST_PROXY is set', async () => {
    const proxied = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'pw', TRUST_PROXY: '1', LOGIN_ATTEMPTS_PER_15_MIN: '2' });
    try {
      const attempt = (ip) => proxied.api('/auth/login', { method: 'POST', body: { password: 'nope' }, auth: false, headers: { 'X-Forwarded-For': ip } });
      assert.equal((await attempt('203.0.113.1')).status, 401);
      assert.equal((await attempt('203.0.113.1')).status, 401);
      assert.equal((await attempt('203.0.113.1')).status, 429);
      assert.equal((await attempt('203.0.113.2')).status, 401, 'another client is not blocked');
    } finally {
      await proxied.stop();
    }
  });

  test('a sign-in without a body is refused', async () => {
    const res = await fetch(`${server.url}/api/auth/login`, { method: 'POST' });
    assert.equal(res.status, 401);
  });
});

// ---------- Session tokens (password sign-in) ----------

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'flow-auth-'));
const asToken = (s, token, p = '/tasks', options = {}) => s.api(p, { auth: false, ...options, headers: { 'x-auth-token': token, ...options.headers } });
const OIDC_ENV = {
  OIDC_ISSUER: 'https://127.0.0.1:9', OIDC_CLIENT_ID: 'flow', OIDC_CLIENT_SECRET: 'secret',
  OIDC_REDIRECT_URI: 'https://flow.example.com/api/auth/oidc/callback',
};
/** Every text value of every table in the database file of `dataDir`. */
function allText(dataDir) {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
    return tables.flatMap((t) => db.prepare(`SELECT * FROM "${t}"`).all().flatMap((row) => Object.values(row)))
      .filter((v) => typeof v === 'string').join('\n');
  } finally {
    db.close();
  }
}
/** Every byte of every file in `dir` (database, write-ahead log, backups) as Latin-1 text. */
const allBytes = (dir) => fs.readdirSync(dir, { recursive: true })
  .map((f) => path.join(dir, f)).filter((f) => fs.statSync(f).isFile())
  .map((f) => fs.readFileSync(f).toString('latin1')).join('\n');

describe('session tokens', () => {
  test('the right password returns a session token, not the password', async () => {
    const { status, data } = await login(server, 'pw');
    assert.equal(status, 200);
    assert.equal(data.ok, true);
    assert.notEqual(data.token, 'pw');
    assert.match(data.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await asToken(server, data.token)).status, 200);
    assert.deepEqual((await asToken(server, data.token, '/auth')).data, { required: true, authenticated: true });
  });

  test('the password itself is no longer a token', async () => {
    const res = await asToken(server, 'pw');
    assert.equal(res.status, 401);
    assert.deepEqual(res.data, { error: 'Unauthorized' });
    assert.equal((await asToken(server, 'pw', '/auth')).data.authenticated, false);
  });

  test('each sign-in gets its own session', async () => {
    const one = (await login(server, 'pw')).data.token;
    const two = (await login(server, 'pw')).data.token;
    assert.notEqual(one, two);
    assert.equal((await asToken(server, one)).status, 200);
    assert.equal((await asToken(server, two)).status, 200);
  });

  test('a bearer header is judged on its own, even beside a valid session', async () => {
    const res = await server.api('/tasks', { headers: { Authorization: 'Bearer flow_not-a-real-token' } });
    assert.equal(res.status, 401);
    assert.equal(res.data.error, 'Unauthorized');
  });

  test('a malformed bearer header is refused, even beside a valid session', async () => {
    for (const value of ['Bearer', 'Bearer a b', 'Bearerflow_x']) {
      const res = await server.api('/tasks', { headers: { Authorization: value } });
      assert.equal(res.status, 401, value);
    }
  });

  test('signing out ends the session at once', async () => {
    const mine = (await login(server, 'pw')).data.token;
    const other = (await login(server, 'pw')).data.token;
    const out = await asToken(server, mine, '/auth/logout', { method: 'POST', body: {} });
    assert.equal(out.status, 200);
    assert.deepEqual(out.data, { ok: true });
    assert.equal((await asToken(server, mine)).status, 401);
    assert.equal((await asToken(server, other)).status, 200, 'another device stays signed in');
  });

  test('signing out with nothing to end is harmless', async () => {
    const res = await server.api('/auth/logout', { method: 'POST', body: {}, auth: false });
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { ok: true });
    assert.equal((await asToken(server, 'not-a-session', '/auth/logout', { method: 'POST', body: {} })).status, 200);
    assert.equal((await server.api('/tasks')).status, 200, 'the harness session is untouched');
  });

  test('a wrong password of any length is refused', async () => {
    for (const password of ['', 'p', 'pw ', ' pw', 'PW', 'x'.repeat(10_000), 42, { password: 'pw' }, ['pw'], null, true]) {
      const { status, data } = await login(server, password);
      assert.equal(status, 401, JSON.stringify(password)?.slice(0, 20));
      assert.equal(data.token, undefined);
    }
  });

  test('sign-in replies are never cached', async () => {
    const signIn = await login(server, 'pw');
    assert.equal(signIn.headers.get('cache-control'), 'no-store');
    assert.equal(signIn.headers.get('referrer-policy'), 'no-referrer');
    assert.equal((await server.api('/auth')).headers.get('cache-control'), 'no-store');
    assert.equal((await login(server, 'nope')).headers.get('cache-control'), 'no-store');
  });

  test('sessions survive a restart', async () => {
    const dataDir = tempDir();
    let s = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'pw' }, { dataDir });
    try {
      const token = (await login(s, 'pw')).data.token;
      await s.stop();
      s = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'pw' }, { dataDir });
      assert.equal((await asToken(s, token)).status, 200);
    } finally {
      await s.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('changing the password signs every password device out', async () => {
    const dataDir = tempDir();
    let s = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'old' }, { dataDir });
    try {
      const tokens = [(await login(s, 'old')).data.token, (await login(s, 'old')).data.token];
      await s.stop();
      s = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'new' }, { dataDir });
      for (const token of tokens) assert.equal((await asToken(s, token)).status, 401);
      assert.equal((await login(s, 'old')).status, 401);
      const fresh = (await login(s, 'new')).data.token;
      assert.equal((await asToken(s, fresh)).status, 200);
      await s.stop();
      s = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'new' }, { dataDir });
      assert.equal((await asToken(s, fresh)).status, 200, 'the same password again keeps sessions');
    } finally {
      await s.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('removing the password ends password sessions', async () => {
    const dataDir = tempDir();
    let s = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'pw' }, { dataDir });
    try {
      const token = (await login(s, 'pw')).data.token;
      await s.stop();
      s = await startServer({ ...pinnedClock(clock), ...OIDC_ENV }, { dataDir });
      assert.equal((await asToken(s, token)).status, 401);
      assert.equal((await asToken(s, token, '/auth')).data.authenticated, false);
      assert.equal((await login(s, 'pw')).status, 401);
      await s.stop();
      s = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'pw' }, { dataDir });
      assert.equal((await asToken(s, token)).status, 401, 'setting the same password again does not revive it');
    } finally {
      await s.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('an expired session is refused', async () => {
    const dataDir = tempDir();
    let s = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'pw' }, { dataDir });
    try {
      const token = (await login(s, 'pw')).data.token;
      await s.stop();
      const db = new Database(path.join(dataDir, 'flow.db'));
      db.prepare("UPDATE sessions SET expires = 1 WHERE kind = 'password'").run();
      db.close();
      s = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'pw' }, { dataDir });
      assert.equal((await asToken(s, token)).status, 401);
    } finally {
      await s.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('a session in use is renewed on the server', async () => {
    const dataDir = tempDir();
    let s = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'pw', SESSION_DAYS: '2' }, { dataDir });
    try {
      const token = (await login(s, 'pw')).data.token;
      await s.stop();
      // Most of its life is gone: the next use moves the expiry a full lifetime ahead.
      const soon = clock() + 60_000;
      let db = new Database(path.join(dataDir, 'flow.db'));
      db.prepare("UPDATE sessions SET expires = ? WHERE kind = 'password'").run(soon);
      db.close();
      s = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'pw', SESSION_DAYS: '2' }, { dataDir });
      assert.equal((await asToken(s, token)).status, 200);
      await s.stop();
      db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
      const expires = db.prepare("SELECT MAX(expires) AS e FROM sessions WHERE kind = 'password'").get().e;
      db.close();
      assert.ok(expires > clock() + 47 * 60 * 60 * 1000, 'renewed for two days');
    } finally {
      await s.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('an empty session lifetime setting does not stop the server', async () => {
    for (const env of [{ APP_PASSWORD: 'pw', SESSION_DAYS: '', OIDC_SESSION_DAYS: '' }, { SESSION_DAYS: '', OIDC_SESSION_DAYS: '' }]) {
      const s = await startServer({ ...pinnedClock(clock), ...env });
      try {
        assert.equal((await s.api('/health')).status, 200);
        if (env.APP_PASSWORD) assert.equal((await s.api('/tasks')).status, 200, 'signed in with a 30-day session');
      } finally {
        await s.stop();
      }
    }
  });

  test('an open server warns at start and a protected one does not', async () => {
    const open = await startServer(pinnedClock(clock));
    try {
      assert.match(open.logs.join(''), /without sign-in/);
    } finally {
      await open.stop();
    }
    assert.doesNotMatch(server.logs.join(''), /without sign-in/);
  });

  test('the password never appears in the database', async () => {
    const dataDir = tempDir();
    const password = 'correct-horse-battery-staple-42';
    const s = await startServer({ ...pinnedClock(clock), APP_PASSWORD: password }, { dataDir });
    try {
      const token = (await login(s, password)).data.token;
      assert.equal((await asToken(s, token)).status, 200);
      await s.stop();
      const text = allText(dataDir);
      assert.ok(text.includes('scrypt$'), 'the check value is there');
      for (const secret of [password, token]) {
        assert.ok(!text.includes(secret), 'no table holds it');
        assert.ok(!allBytes(dataDir).includes(secret), 'no file holds it');
      }
    } finally {
      await s.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
