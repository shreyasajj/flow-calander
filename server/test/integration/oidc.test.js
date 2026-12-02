// Real OIDC authorization server: discovery, login, grants, PKCE, code exchange,
// signing keys, and SSO are implemented by oidc-provider, not route stubs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { Provider } from 'oidc-provider';
import { CookieJar } from 'tough-cookie';
import { startServer, freePort } from './helpers.js';

function browser() {
  const jar = new CookieJar();
  return async (url, options = {}) => {
    const res = await fetch(url, {
      ...options, redirect: 'manual', headers: { ...options.headers, Cookie: await jar.getCookieString(url) },
    });
    for (const cookie of res.headers.getSetCookie()) await jar.setCookie(cookie, url);
    return res;
  };
}

async function fixture(t) {
  const providerUrl = `http://127.0.0.1:${await freePort()}`;
  const flowPort = await freePort();
  const flowUrl = `http://127.0.0.1:${flowPort}`;
  const accounts = new Set(['alice', 'bob']);
  const provider = new Provider(providerUrl, {
    clients: [{
      client_id: 'flow-calendar', client_secret: 'integration-secret',
      redirect_uris: [`${flowUrl}/api/auth/oidc/callback`], response_types: ['code'],
      grant_types: ['authorization_code'], token_endpoint_auth_method: 'client_secret_basic',
    }],
    features: { devInteractions: { enabled: false } },
    pkce: { required: () => true },
    claims: { openid: ['sub'], profile: ['name'], email: ['email'] },
    cookies: { keys: ['integration-only-cookie-signing-key'] },
    interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
    findAccount: (_ctx, id) => accounts.has(id) ? {
      accountId: id, claims: () => ({ sub: id, name: id, email: `${id}@example.test` }),
    } : undefined,
  });
  const app = express();
  app.get('/interaction/:uid', async (req, res) => {
    await provider.interactionDetails(req, res);
    res.type('html').send('<form method="post"><input name="username"><input name="password" type="password"><button>Sign in</button></form>');
  });
  app.post('/interaction/:uid', express.urlencoded({ extended: false }), async (req, res) => {
    assert.ok(accounts.has(req.body.username));
    assert.equal(req.body.password, 'test-password');
    const { params } = await provider.interactionDetails(req, res);
    const grant = new provider.Grant({ accountId: req.body.username, clientId: params.client_id });
    grant.addOIDCScope(params.scope);
    await provider.interactionFinished(req, res, {
      login: { accountId: req.body.username }, consent: { grantId: await grant.save() },
    }, { mergeWithLastSubmission: false });
  });
  app.use(provider.callback());
  const listener = app.listen(new URL(providerUrl).port, '127.0.0.1');
  await new Promise((resolve) => listener.once('listening', resolve));
  t.after(() => new Promise((resolve) => { listener.closeAllConnections(); listener.close(resolve); }));
  const server = await startServer({
    PORT: String(flowPort), OIDC_ISSUER: providerUrl, OIDC_CLIENT_ID: 'flow-calendar',
    OIDC_CLIENT_SECRET: 'integration-secret', OIDC_REDIRECT_URI: `${flowUrl}/api/auth/oidc/callback`,
  });
  t.after(() => server.stop());

  async function signIn(request, username = 'alice', expectPrompt = true) {
    let url = `${server.url}/api/auth/oidc/login`;
    let prompts = 0;
    for (let step = 0; step < 15; step++) {
      let res = await request(url);
      if (new URL(url).pathname.startsWith('/interaction/')) {
        assert.equal(res.status, 200);
        assert.match(await res.text(), /name="password"/);
        prompts++;
        res = await request(url, {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ username, password: 'test-password' }),
        });
      }
      assert.ok([302, 303].includes(res.status), `Expected redirect from ${url}, got ${res.status}: ${await res.text()}`);
      const next = new URL(res.headers.get('location'), url);
      if (new URL(url).pathname === '/api/auth/oidc/callback') {
        assert.equal(next.href, `${server.url}/`);
        assert.equal(prompts, expectPrompt ? 1 : 0);
        return;
      }
      url = next.href;
    }
    assert.fail('OIDC login exceeded the redirect limit');
  }
  return { server, signIn };
}

test('real OIDC provider: sign in, use the shared calendar, sign out, and sign in again with SSO', async (t) => {
  const { server, signIn } = await fixture(t);
  const request = browser();
  await signIn(request);
  const auth = await request(`${server.url}/api/auth`).then((r) => r.json());
  assert.equal(auth.authenticated, true);
  const created = await request(`${server.url}/api/tasks`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: server.url },
    body: JSON.stringify({ title: 'Created through real OIDC', duration_minutes: 30 }),
  });
  assert.equal(created.status, 200);
  const { task } = await created.json();
  const tasks = await request(`${server.url}/api/tasks`).then((r) => r.json());
  assert.ok(tasks.some((entry) => entry.id === task.id));
  const logout = await request(`${server.url}/api/auth/logout`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: server.url }, body: '{}',
  });
  assert.equal(logout.status, 200);
  assert.equal((await request(`${server.url}/api/auth`).then((r) => r.json())).authenticated, false);
  await signIn(request, 'alice', false);
  assert.equal((await request(`${server.url}/api/auth`).then((r) => r.json())).authenticated, true);
});

test('real OIDC provider: two users have independent sessions and share one Flow calendar', async (t) => {
  const { server, signIn } = await fixture(t);
  const alice = browser();
  const bob = browser();
  await signIn(alice, 'alice');
  await signIn(bob, 'bob');
  const res = await alice(`${server.url}/api/tasks`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: server.url },
    body: JSON.stringify({ title: 'Shared by Alice', duration_minutes: 30 }),
  });
  const { task } = await res.json();
  const tasks = await bob(`${server.url}/api/tasks`).then((r) => r.json());
  assert.ok(tasks.some((entry) => entry.id === task.id));
  await alice(`${server.url}/api/auth/logout`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal((await bob(`${server.url}/api/auth`).then((r) => r.json())).authenticated, true);
});
