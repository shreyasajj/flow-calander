// Component: sign-in, password protection, rate limiting and CORS.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../support/server.js';

let server;
before(async () => {
  server = await startServer({ APP_PASSWORD: 'pw', CORS_ORIGINS: 'https://app.example.com, https://pwa.example.com/' });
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
    assert.deepEqual((await server.api('/auth', { auth: false })).data, { required: true });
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
    const strict = await startServer({ APP_PASSWORD: 'pw', LOGIN_ATTEMPTS_PER_15_MIN: '2' });
    try {
      for (let i = 0; i < 5; i++) assert.equal((await login(strict, 'pw')).status, 200);
    } finally {
      await strict.stop();
    }
  });

  test('without APP_PASSWORD the API is open and login is a no-op', async () => {
    const open = await startServer();
    try {
      assert.equal((await open.api('/health')).data.authRequired, false);
      assert.equal((await open.api('/tasks')).status, 200);
      assert.deepEqual((await login(open, 'anything')).data, { ok: true });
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
    const any = await startServer({ CORS_ORIGINS: '*' });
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
    const limited = await startServer({ APP_PASSWORD: 'pw', LOGIN_ATTEMPTS_PER_15_MIN: '3' });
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

  test('a preflight with no Origin header is refused', async () => {
    assert.equal((await fetch(`${server.url}/api/tasks`, { method: 'OPTIONS' })).status, 403);
  });
});

describe('behind a reverse proxy', () => {
  test('each client has its own sign-in limit when TRUST_PROXY is set', async () => {
    const proxied = await startServer({ APP_PASSWORD: 'pw', TRUST_PROXY: '1', LOGIN_ATTEMPTS_PER_15_MIN: '2' });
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
