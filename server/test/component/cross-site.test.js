// Component: a write from another website is refused on every route (Phase 14, S2), in three servers:
// no sign-in, a password, and OIDC with a cookie session. CS1: a form, a multipart form, plain text or
// no body sent with another site's Origin changes nothing (403, and a digest of every table is the same);
// the twin: the same request as Flow's page sends it is let through. CS2: under a cookie, JSON with
// another site's Origin is refused on every route. CS3: no GET changes the owner's data.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import Database from 'better-sqlite3';
import { startServer, waitFor } from '../support/server.js';
import { startFake } from '../support/fakes.js';
import { expressRoutes, PUBLIC } from '../support/routes.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

const clock = runningFrom(MONDAY_9);
const ELSEWHERE = 'https://elsewhere.example';
const QUIET = { TICK_MS: String(60 * 60 * 1000), CAPTURE_TICK_MS: '3600000', CAPTURE_RETRY_BASE_MS: '3600000', RATE_LIMIT_PER_MINUTE: '1000000', OLLAMA_URL: 'http://127.0.0.1:9' };
const ROUTES = expressRoutes().filter((r) => !r.regexp && r.path.startsWith('/api/'));
const WRITES = ROUTES.filter((r) => !['GET', 'HEAD', 'OPTIONS'].includes(r.method))
  // Signing out last: the twin of a sign-out ends the test's own session.
  .sort((a, b) => Number(/logout/.test(a.path)) - Number(/logout/.test(b.path)));
const READS = ROUTES.filter((r) => r.method === 'GET');
const SIMPLE = [
  { 'Content-Type': 'application/x-www-form-urlencoded', body: 'title=Planted&password=x' },
  { 'Content-Type': 'multipart/form-data; boundary=b', body: '--b\r\nContent-Disposition: form-data; name="title"\r\n\r\nPlanted\r\n--b--\r\n' },
  { 'Content-Type': 'text/plain', body: '{"title":"Planted"}' },
  { body: undefined },
];
const urlOf = (server, r) => `${server.url}${r.path.replace(/:\w+/g, 'x')}`;

/** Every table's rows, digested, read beside the server. */
function digest(server, { owner = false } = {}) {
  const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
  try {
    const h = createHash('sha256');
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((t) => t.name);
    for (const t of tables.filter((n) => !owner || !NOT_OWNER.has(n))) {
      // Named exceptions of CS3: the feed token is made when first read, and a token's last use is noted.
      const rows = db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all()
        .filter((r) => !(owner && t === 'settings' && r.key === 'feed_token'))
        .map((r) => (owner && t === 'api_tokens' ? { ...r, last_used_at: null } : r));
      h.update(`${t}${JSON.stringify(rows)}`);
    }
    return h.digest('hex');
  } finally {
    db.close();
  }
}
/** Resolved when the start-up tick has run (its mark in kv), read beside the server: no sign-in needed. */
const firstTick = (server) => waitFor(() => {
  const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
  try {
    return Boolean(db.prepare("SELECT 1 FROM kv WHERE key = 'nudges_armed_at'").get());
  } finally {
    db.close();
  }
}, { what: 'the start-up tick' });
/** Flow's own records, which a read may write (the plan it makes, what it says, its bookkeeping). */
const NOT_OWNER = new Set(['kv', 'plans', 'schedule_blocks', 'nudges', 'nudge_deliveries', 'journal', 'journal_changes', 'journal_open', 'sessions', 'pushed_blocks', 'notifications']);

/** A server whose cookie session `cookie` is a signed-in browser's (OIDC through a fake provider). */
async function oidcServer() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const cookieOf = (res) => res.headers.getSetCookie().map((v) => v.split(';')[0]).find((v) => !v.endsWith('='));
  const provider = await startFake();
  provider.on('GET /.well-known/openid-configuration', { json: {
    issuer: provider.url, authorization_endpoint: `${provider.url}/authorize`, token_endpoint: `${provider.url}/token`,
    jwks_uri: `${provider.url}/jwks`, response_types_supported: ['code'], subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['client_secret_basic'],
  } });
  provider.on('GET /jwks', { json: { keys: [jwk] } });
  const server = await startServer({ ...QUIET, ...pinnedClock(clock), OIDC_ISSUER: provider.url, OIDC_CLIENT_ID: 'flow', OIDC_CLIENT_SECRET: 'secret', OIDC_REDIRECT_URI: 'http://127.0.0.1/api/auth/oidc/callback' });
  const login = await fetch(`${server.url}/api/auth/oidc/login`, { redirect: 'manual' });
  const flow = new URL(login.headers.get('location'));
  provider.on('POST /token', () => {
    const now = Math.floor(clock() / 1000);
    const payload = { iss: provider.url, aud: 'flow', sub: 'alice', iat: now, exp: now + 300, nonce: flow.searchParams.get('nonce') };
    const content = `${encode({ alg: 'RS256', kid: 'test' })}.${encode(payload)}`;
    return { json: { access_token: 'access', token_type: 'Bearer', id_token: `${content}.${sign('RSA-SHA256', Buffer.from(content), privateKey).toString('base64url')}` } };
  });
  const back = await fetch(`${server.url}/api/auth/oidc/callback?code=code&state=${flow.searchParams.get('state')}`, { redirect: 'manual', headers: { Cookie: cookieOf(login) } });
  const cookie = cookieOf(back);
  assert.ok(cookie, 'signed in with a cookie');
  // Flow's own origin under OIDC is its redirect address's (oidc.js safeRequest).
  return { server, cookie, own: 'http://127.0.0.1', stop: async () => { await server.stop(); await provider.stop(); } };
}

const KINDS = {
  'no sign-in': async () => ({ server: await startServer({ ...QUIET, ...pinnedClock(clock) }), session: {} }),
  'a password': async () => {
    const server = await startServer({ ...QUIET, ...pinnedClock(clock), APP_PASSWORD: 'cross-site-secret' });
    const token = (await server.api('/auth/login', { method: 'POST', body: { password: 'cross-site-secret' }, auth: false })).data.token;
    return { server, session: { 'x-auth-token': token } };
  },
  'OIDC with a cookie session': async () => {
    const { server, cookie, own, stop } = await oidcServer();
    return { server, session: { Cookie: cookie }, own, stop };
  },
};

for (const [kind, start] of Object.entries(KINDS)) {
  describe(`a write from another website, ${kind}`, () => {
    let ctx;
    before(async () => {
      ctx = await start();
      await firstTick(ctx.server);
    });
    after(() => (ctx.stop ?? (() => ctx.server.stop()))());

    test('CS1: a form post from another site changes nothing, on every route; the twin: Flow\'s own page\'s request is let through', async () => {
      assert.ok(WRITES.length > 60, `${WRITES.length} routes`);
      for (const r of WRITES) {
        const before = digest(ctx.server);
        for (const { body, ...type } of SIMPLE) {
          const res = await fetch(urlOf(ctx.server, r), { method: r.method, headers: { ...ctx.session, Origin: ELSEWHERE, ...type }, body });
          assert.equal(res.status, 403, `${r.method} ${r.path} ${type['Content-Type'] ?? 'no type'}`);
          assert.deepEqual(await res.json(), { error: 'Invalid request origin', code: 'cross_site' });
        }
        assert.equal(digest(ctx.server), before, `${r.method} ${r.path}: changed something`);
        // The twin: as the page sends it, from Flow's own origin, it reaches the route.
        const own = await fetch(urlOf(ctx.server, r), { method: r.method, headers: { ...ctx.session, Origin: ctx.own ?? ctx.server.url, 'Content-Type': 'application/json' }, body: '{}' });
        assert.notEqual(own.status, 403, `${r.method} ${r.path}: Flow's own page was refused`);
      }
    });
  });
}

describe('under a cookie session', () => {
  let ctx;
  before(async () => { ctx = await KINDS['OIDC with a cookie session'](); });
  after(() => ctx.stop());

  test('CS2: a JSON post with another site\'s Origin is refused on every route a session is needed for', async () => {
    // The public routes (sign-in, a buddy's proposal) read no cookie: there is no session to borrow.
    const guarded = WRITES.filter((r) => !PUBLIC.test(r.path));
    assert.ok(guarded.length > 60, `${guarded.length} routes`);
    for (const r of guarded) {
      const res = await fetch(urlOf(ctx.server, r), { method: r.method, headers: { ...ctx.session, Origin: ELSEWHERE, 'Content-Type': 'application/json' }, body: '{"signals":[]}' });
      assert.equal(res.status, 403, `${r.method} ${r.path}`);
    }
    // The review's own case: readings, with another site's Origin and with none.
    const signals = (origin) => fetch(`${ctx.server.url}/api/signals`, { method: 'POST', headers: { ...ctx.session, ...origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ signals: [{ key: 'presence.home', value: 'home' }] }) });
    assert.equal((await signals({ Origin: ELSEWHERE })).status, 403);
    assert.equal((await signals({})).status, 200);
  });
});

describe('reads', () => {
  let server;
  before(async () => {
    server = await startServer({ ...QUIET, ...pinnedClock(clock) });
    await firstTick(server);
  });
  after(() => server.stop());

  test('CS3: no GET changes the owner\'s data', async () => {
    assert.ok(READS.length > 40, `${READS.length} reads`);
    const revision = async () => (await server.api('/revision')).data;
    const before = [digest(server, { owner: true }), await revision()];
    for (const r of READS) await fetch(urlOf(server, r), { headers: { Origin: ELSEWHERE } });
    assert.deepEqual([digest(server, { owner: true }), await revision()], before);
  });
});
