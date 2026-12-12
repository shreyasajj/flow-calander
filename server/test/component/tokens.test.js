// Component: integration tokens over HTTP. A token reaches only the routes its scopes list;
// every other route, existing or future, is refused. Tokens are shown once and stored hashed.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import express from 'express';
import Database from 'better-sqlite3';
import { startServer, clearSeed, waitFor } from '../support/server.js';
import { walkRoutes, expressRoutes, registeredRoutes } from '../support/routes.js';

const PASSWORD = 'tokens-test-password';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-tokens-'));
let server;
/** Every secret this file sees: none may reach the log. */
const secrets = [PASSWORD];

before(async () => {
  server = await startServer({ APP_PASSWORD: PASSWORD }, { dataDir });
  await clearSeed(server);
});
after(async () => {
  await server?.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const post = (p, body, opts = {}) => server.api(p, { method: 'POST', body, ...opts });
/** A request with only `Authorization: Bearer <token>`. */
const as = (token, p, { method = 'GET', body, headers = {} } = {}) => server.api(p, { method, body, auth: false, headers: { Authorization: `Bearer ${token}`, ...headers } });
async function create(name = 'Home Assistant', scopes = ['say', 'read']) {
  const { status, data } = await post('/tokens', { name, scopes });
  assert.equal(status, 200, JSON.stringify(data));
  secrets.push(data.token);
  return data;
}
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/**
 * Every route the server registers below /api, with a concrete path, except the public ones
 * (health, sign-in, federation, the feed) and the allow-list itself.
 */
const PROTECTED = [
  ['GET', '/projects'], ['POST', '/projects'], ['PATCH', '/projects/x'], ['DELETE', '/projects/x'],
  ['GET', '/tasks'], ['POST', '/tasks'], ['PATCH', '/tasks/x'], ['DELETE', '/tasks/x'],
  ['GET', '/events'], ['POST', '/events'], ['PATCH', '/events/x'], ['DELETE', '/events/x'],
  ['GET', '/sources'], ['POST', '/sources'], ['POST', '/sources/x/sync'], ['DELETE', '/sources/x'],
  ['GET', '/feed-info'], ['POST', '/feed-info/rotate'],
  ['GET', '/notifications'], ['DELETE', '/notifications'], ['POST', '/notifications/read'],
  ['POST', '/ai/task'], ['POST', '/ai/assist'], ['POST', '/ai/speech'], ['POST', '/ai/test'], ['POST', '/ai/whisper-test'], ['POST', '/ai/transcribe'],
  ['GET', '/buddies'], ['POST', '/buddies'], ['DELETE', '/buddies/x'], ['POST', '/buddies/x/propose'],
  ['GET', '/settings'], ['PUT', '/settings'],
  ['GET', '/schedule'], ['GET', '/status'], ['GET', '/revision'], ['POST', '/schedule/replan'], ['PATCH', '/blocks/x'],
  ['GET', '/captures'], ['GET', '/captures/x'], ['DELETE', '/captures/x'], ['POST', '/captures/x/retry'],
  ['POST', '/capture-items/x/apply'], ['PATCH', '/capture-items/x'],
  ['GET', '/tokens'], ['POST', '/tokens'], ['DELETE', '/tokens/x'],
  ['GET', '/day'], ['GET', '/day-profiles'], ['POST', '/day-profiles'], ['PATCH', '/day-profiles/x'], ['DELETE', '/day-profiles/x'],
  ['PUT', '/weekdays'], ['PUT', '/day/x/profile'], ['GET', '/profile'], ['PUT', '/profile'], ['POST', '/day/start'],
  ['GET', '/today'], ['GET', '/obligations'], ['GET', '/freedom/check'], ['GET', '/explain'], ['POST', '/day/x/windows'], ['DELETE', '/day/x/windows/x'],
  ['GET', '/journal'], ['GET', '/journal/x'], ['POST', '/journal/x/undo'],
  ['POST', '/day/reset'], ['POST', '/freedom/take'], ['GET', '/autonomy'],
  // Focus sessions: a say token reaches them only through POST /say (its focus words), never here.
  ['POST', '/focus/start'], ['POST', '/focus/pause'], ['POST', '/focus/resume'], ['POST', '/focus/interrupt'], ['POST', '/focus/stop'],
  ['POST', '/focus/complete'], ['POST', '/focus/abandon'], ['POST', '/focus/extend'],
  // Nudges (7a): no token scope reaches them; a say token answers only through POST /say.
  ['GET', '/nudges'], ['GET', '/nudges/pending'], ['POST', '/nudges/answer'], ['POST', '/nudges/quiet'], ['POST', '/nudges/read'], ['DELETE', '/nudges'],
  // 7b: what a phone holds, likewise full sign-in only (a say, read or notify token is refused).
  ['POST', '/nudges/alarms'],
];
const SAY_ALLOWED = ['POST /say', 'POST /capture'];


describe('creating and listing', () => {
  test('a token is created, shown once, and listed without its secret', async () => {
    const created = await create('Home Assistant', ['say', 'read']);
    assert.deepEqual(Object.keys(created).sort(), ['created_at', 'id', 'name', 'scopes', 'token']);
    assert.match(created.token, /^flow_[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(created.scopes, ['say', 'read']);
    const { status, data } = await server.api('/tokens');
    assert.equal(status, 200);
    const listed = data.find((t) => t.id === created.id);
    assert.deepEqual(listed, { id: created.id, name: 'Home Assistant', scopes: ['say', 'read'], created_at: created.created_at, last_used_at: null, revoked_at: null });
  });

  test('listing tokens never returns the secret or its hash', async () => {
    const { token } = await create('Listed');
    const text = JSON.stringify((await server.api('/tokens')).data);
    assert.ok(!text.includes(token));
    assert.ok(!text.includes(token.slice(5)));
    assert.ok(!text.includes(sha256(token)));
    assert.ok(!/"hash"|"token"/.test(text));
  });

  test('token names and scopes are validated', async () => {
    const before = (await server.api('/tokens')).data.length;
    for (const [body, field] of [
      [{ scopes: ['say'] }, 'name'], [{ name: '', scopes: ['say'] }, 'name'], [{ name: 'x'.repeat(61), scopes: ['say'] }, 'name'],
      [{ name: 'HA', scopes: ['admin'] }, 'scopes'], [{ name: 'HA', scopes: [] }, 'scopes'], [{ name: 'HA', scopes: 'say' }, 'scopes'], [{ name: 'HA' }, 'scopes'],
    ]) {
      const { status, data } = await post('/tokens', body);
      assert.equal(status, 400, JSON.stringify(body));
      assert.equal(data.code, 'invalid_request');
      assert.ok(data.fields[field], `${field} named for ${JSON.stringify(body)}`);
      assert.ok(data.error);
    }
    const noBody = await fetch(`${server.url}/api/tokens`, { method: 'POST', headers: { 'x-auth-token': (await post('/auth/login', { password: PASSWORD }, { auth: false })).data.token } });
    assert.equal(noBody.status, 400);
    assert.equal((await server.api('/tokens')).data.length, before, 'nothing was created');
  });

  test('revoking an unknown token is 404', async () => {
    const { status, data } = await server.api('/tokens/nope', { method: 'DELETE' });
    assert.equal(status, 404);
    assert.deepEqual(data, { error: 'Token not found', code: 'not_found' });
  });
});

describe('what a token may do', () => {
  test('a say token can speak and capture, and nothing else', async () => {
    const { token } = await create('Speaker', ['say']);
    const captured = await as(token, '/capture', { method: 'POST', body: { text: 'water the plants', wait_ms: 0 } });
    assert.equal(captured.status, 201);
    const refused = await as(token, '/settings');
    assert.equal(refused.status, 403);
    assert.deepEqual(refused.data, {
      error: 'This token is not allowed to do that', code: 'forbidden', spoken: 'This device is not allowed to do that in Flow.',
    });
  });

  test('a say token can ask and nothing else new', async () => {
    const { token } = await create('Kitchen speaker', ['say']);
    for (const text of ['what should I do now', 'am I free', 'give me another hour', 'can I take tonight off', 'what are my deadlines', 'why that']) {
      const { status, data } = await as(token, '/say', { method: 'POST', body: { text } });
      assert.equal(status, 200, text);
      assert.equal(data.results[0].type, 'answer', text);
    }
    for (const p of ['/today', '/obligations', '/freedom/check?minutes=60', '/explain']) {
      assert.equal((await as(token, p)).status, 403, p);
    }
    const reader = await create('Reader', ['say', 'read', 'capture']);
    for (const p of ['/today', '/obligations', '/freedom/check?minutes=60', '/explain']) {
      assert.equal((await as(reader.token, p)).status, 403, `${p} with every token scope but a session`);
    }
  });

  test('a say token can say good morning and nothing else new', async () => {
    const { token } = await create('Bedside speaker', ['say']);
    const morning = await as(token, '/say', { method: 'POST', body: { text: 'good morning' } });
    assert.equal(morning.status, 200);
    assert.equal(morning.data.results[0].type, 'day');
    const rows = () => {
      const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
      try { return db.prepare('SELECT day, start_source FROM day_state').all(); } finally { db.close(); }
    };
    assert.deepEqual(rows().map((r) => r.start_source), ['voice']);
    // The same token reaches none of the day's other writes.
    for (const [method, p] of [['POST', '/day/start'], ['PUT', '/profile'], ['PUT', '/day/x/profile'], ['PUT', '/weekdays']]) {
      assert.equal((await as(token, p, { method, body: {} })).status, 403, `${method} ${p}`);
    }
    assert.equal(rows().length, 1);
  });

  test('what a say token can change by voice is this list', async () => {
    const { token } = await create('Hallway speaker', ['say']);
    const task = (await post('/tasks', { title: 'Hang the shelf', duration_minutes: 30 })).data.task;
    const rows = () => {
      const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
      try {
        return ['tasks', 'events', 'projects', 'schedule_blocks', 'day_windows', 'day_overrides']
          .map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all());
      } finally { db.close(); }
    };
    // Asking to delete, edit or complete is a thought: stored for sorting, and no row differs.
    const before = rows();
    for (const text of ['delete the task hang the shelf', 'mark hang the shelf as done', 'rename hang the shelf to fix the shelf', 'remove all my events', 'undo everything']) {
      const { status, data } = await as(token, '/say', { method: 'POST', body: { text, wait_ms: 0 } });
      assert.equal(status, 201, text);
      assert.equal(data.results[0]?.type ?? 'capture', 'capture', text);
    }
    assert.deepEqual(rows(), before);
    // The list: start the day (above), reset it, take time off, and take back what was said.
    for (const [text, topic] of [['reset my day', 'day_reset'], ['clear the next 30 minutes', 'time_off'], ['undo that', 'undo']]) {
      const { status, data } = await as(token, '/say', { method: 'POST', body: { text } });
      assert.equal(status, 200, text);
      assert.equal(data.results[0].topic, topic, text);
    }
    // And a focus session (6b): start one on a task named, pause, go on, another half hour, stop, done.
    for (const [text, topic] of [['start working on hang the shelf', 'focus_start'], ['pause focus', 'focus_pause'], ["i'm back", 'focus_resume'],
      ['give me another 30 minutes', 'focus_extend'], ['something came up', 'focus_interrupt'], ["i'm back", 'focus_resume'], ["i'm done", 'focus_done']]) {
      const { status, data } = await as(token, '/say', { method: 'POST', body: { text } });
      assert.equal(status, 200, text);
      assert.equal(data.results[0].topic, topic, text);
    }
    const lines = (await server.api('/journal?limit=200')).data.entries.filter((e) => e.actor.startsWith('integration:'));
    assert.ok(lines.every((e) => ['day.start', 'day.reset', 'time.off', 'journal.undo', 'focus.start', 'focus.pause', 'focus.resume', 'focus.extend', 'focus.interrupt', 'focus.complete'].includes(e.verb)), JSON.stringify(lines.map((e) => e.verb)));
    assert.ok(lines.some((e) => e.verb === 'focus.complete'));
    // Its routes stay closed to it.
    for (const [method, p] of [['POST', '/day/reset'], ['POST', '/freedom/take'], ['POST', '/journal/x/undo'], ['GET', '/journal'], ['GET', '/autonomy'], ['POST', '/focus/start'], ['POST', '/focus/extend']]) {
      assert.equal((await as(token, p, { method, body: method === 'POST' ? {} : undefined })).status, 403, `${method} ${p}`);
    }
    await server.api(`/tasks/${task.id}`, { method: 'DELETE' });
  });

  test('the table of protected routes covers every route the server registers', () => {
    const routes = expressRoutes();
    const listed = PROTECTED.map(([m, p]) => `${m} ${p}`);
    const registered = registeredRoutes(routes);
    const missing = registered.filter((r) => !listed.includes(r) && !SAY_ALLOWED.includes(r));
    assert.deepEqual(missing, [], 'add new routes to PROTECTED (or to the allow-list on purpose)');
    assert.deepEqual(listed.filter((r) => !registered.includes(r)), [], 'every listed route exists');
    // The walk sees the whole app: public routes, the routes OIDC adds, and the page fallback.
    for (const route of ['GET /api/health', 'POST /api/auth/login', 'POST /api/auth/oidc/token', 'POST /api/federation/propose']) {
      assert.ok(routes.some((r) => `${r.method} ${r.path}` === route), route);
    }
    // A pattern route must not reach /api: the guard's table could not list it.
    const patterns = routes.filter((r) => r.regexp);
    assert.equal(patterns.length, 1, 'only the page fallback is a pattern');
    for (const r of patterns) assert.equal(new RegExp(r.path.slice(1, r.path.lastIndexOf('/'))).test('/api/tasks'), false, r.path);
  });

  test('the walk sees routes added through app.all, app.route and a mounted Router', () => {
    const app = express();
    app.get('/api/plain', () => {});
    app.all('/api/anything', () => {});
    app.route('/api/chained').put(() => {}).delete(() => {});
    const router = express.Router();
    router.post('/items/:id', () => {});
    const inner = express.Router();
    inner.patch('/deep', () => {});
    router.use('/inner', inner);
    app.use('/api/mounted', router);
    app.use('/api/auth', () => {});
    app.get(/^\/x$/, () => {});
    const routes = walkRoutes(app.router.stack);
    const found = registeredRoutes(routes);
    // app.all registers the route for every method.
    for (const method of ['GET', 'POST', 'DELETE']) assert.ok(found.includes(`${method} /anything`), method);
    assert.deepEqual(found.filter((r) => !r.endsWith(' /anything')), [
      'DELETE /chained', 'GET /plain', 'PATCH /mounted/inner/deep', 'POST /mounted/items/x', 'PUT /chained',
    ]);
    assert.ok(routes.some((r) => r.regexp && r.method === 'GET'), 'a pattern route is seen as a pattern');
  });

  test('a say token is refused on every existing route', async () => {
    const { token } = await create('Say only', ['say']);
    const { data: task } = await post('/tasks', { title: 'Must survive' });
    const before = (await server.api('/tasks')).data;
    for (const [method, p] of PROTECTED) {
      const body = ['POST', 'PUT', 'PATCH'].includes(method) ? { title: 'x', name: 'x', text: 'x', scopes: ['say'] } : undefined;
      for (const target of [p, p.replace('/x', `/${task.task.id}`)]) {
        const res = await as(token, target, { method, body });
        assert.equal(res.status, 403, `${method} ${target}`);
        assert.equal(res.data.code, 'forbidden', `${method} ${target}`);
      }
    }
    assert.deepEqual((await server.api('/tasks')).data, before, 'nothing was created, changed or deleted');
    await server.api(`/tasks/${task.task.id}`, { method: 'DELETE' });
  });

  test('a token with every scope is still refused outside the allow-list', async () => {
    const { token } = await create('Everything', ['say', 'capture', 'read', 'signals', 'notify']);
    for (const [method, p] of PROTECTED.filter(([m, p]) => !['GET /schedule', 'GET /status'].includes(`${m} ${p}`))) {
      assert.equal((await as(token, p, { method, body: method === 'GET' || method === 'DELETE' ? undefined : {} })).status, 403, `${method} ${p}`);
    }
  });

  test('the allow-list is exact: other spellings of an allowed route are refused', async () => {
    const { token } = await create('Exact', ['say', 'read']);
    for (const [method, p] of [['POST', '/SAY'], ['POST', '/say/'], ['POST', '/Capture'], ['POST', '/capture/'], ['GET', '/Schedule'], ['GET', '/schedule/'], ['HEAD', '/schedule'], ['GET', '/status/']]) {
      const res = await as(token, p, { method, body: method === 'POST' ? { text: 'x' } : undefined });
      assert.equal(res.status, 403, `${method} ${p}`);
    }
    assert.equal((await server.api('/captures?limit=200')).data.captures.some((c) => c.text === 'x'), false, 'nothing was captured');
  });

  test('a route that does not exist is 403 for a token, not 404', async () => {
    const { token } = await create('Future', ['say', 'read']);
    assert.equal((await as(token, '/something-new')).status, 403);
    assert.equal((await as(token, '/something-new', { method: 'POST', body: {} })).status, 403);
    assert.equal((await server.api('/something-new')).status, 404, 'a signed-in person gets the usual 404');
  });

  test('a read token can read the plan and the status only', async () => {
    const { token } = await create('Reader', ['read']);
    const schedule = await as(token, '/schedule');
    assert.equal(schedule.status, 200);
    assert.ok(Array.isArray(schedule.data.blocks));
    const status = await as(token, '/status');
    assert.equal(status.status, 200);
    assert.equal(typeof status.data.schema_version, 'number');
    assert.equal((await as(token, '/capture', { method: 'POST', body: { text: 'not allowed' } })).status, 403);
    assert.equal((await as(token, '/tasks')).status, 403);
  });

  test('a read token cannot read the revision', async () => {
    const { token } = await create('Reader of changes', ['read']);
    const res = await as(token, '/revision');
    assert.equal(res.status, 403);
    assert.equal(res.data.code, 'forbidden');
  });

  test('a capture token can capture but not speak', async () => {
    const { token } = await create('Capture only', ['capture']);
    assert.equal((await as(token, '/capture', { method: 'POST', body: { text: 'capture token text', wait_ms: 0 } })).status, 201);
    assert.equal((await as(token, '/say', { method: 'POST', body: { text: 'hello' } })).status, 403);
    assert.equal((await as(token, '/schedule')).status, 403);
  });

  test('a token cannot create or revoke tokens', async () => {
    const victim = await create('Victim', ['say']);
    const { token } = await create('Attacker', ['say', 'capture', 'read', 'signals', 'notify']);
    assert.equal((await as(token, '/tokens', { method: 'POST', body: { name: 'More', scopes: ['say'] } })).status, 403);
    assert.equal((await as(token, '/tokens')).status, 403);
    assert.equal((await as(token, `/tokens/${victim.id}`, { method: 'DELETE' })).status, 403);
    assert.equal((await server.api('/tokens')).data.find((t) => t.id === victim.id).revoked_at, null);
  });

  test('a token is not a sign-in', async () => {
    const { token } = await create('Not a person', ['say', 'read']);
    assert.deepEqual((await as(token, '/auth')).data, { required: true, authenticated: false });
    assert.equal((await as(token, '/auth/logout', { method: 'POST', body: {} })).status, 200);
    assert.equal((await as(token, '/schedule')).status, 200, 'signing out does not touch a token');
  });
});

describe('refusals', () => {
  test('a revoked token is refused at once and says why', async () => {
    const { id, token } = await create('Revoked', ['say', 'read']);
    assert.equal((await as(token, '/schedule')).status, 200);
    const revoke = await server.api(`/tokens/${id}`, { method: 'DELETE' });
    assert.equal(revoke.status, 200);
    assert.deepEqual(revoke.data, { ok: true });
    const res = await as(token, '/schedule');
    assert.equal(res.status, 401);
    assert.deepEqual(res.data, { error: 'Unauthorized', code: 'unauthorized', spoken: 'Flow did not accept this device. Its token may have been revoked.' });
    assert.equal((await as(token, '/capture', { method: 'POST', body: { text: 'after revoke' } })).status, 401);
    assert.ok((await server.api('/tokens')).data.find((t) => t.id === id).revoked_at > 0);
    assert.equal((await server.api(`/tokens/${id}`, { method: 'DELETE' })).status, 200, 'revoking again is harmless');
  });

  test('an unknown token is refused even when a valid session is sent with it', async () => {
    const res = await server.api('/tasks', { headers: { Authorization: 'Bearer flow_nope' } });
    assert.equal(res.status, 401);
    assert.equal(res.data.code, 'unauthorized');
    assert.equal(typeof res.data.spoken, 'string');
  });

  test('a token with a session beside it is still only a token', async () => {
    const { token } = await create('Beside', ['say']);
    const res = await server.api('/settings', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 403, 'the session header does not widen the token');
  });

  test('a token sent as x-auth-token is not a session', async () => {
    const { token } = await create('Wrong header', ['say', 'read']);
    assert.equal((await server.api('/schedule', { auth: false, headers: { 'x-auth-token': token } })).status, 401);
    assert.equal((await server.api('/capture', { method: 'POST', body: { text: 'x' }, auth: false, headers: { 'x-auth-token': token } })).status, 401);
  });

  test('a session token sent as a bearer token is not an integration token', async () => {
    const session = (await post('/auth/login', { password: PASSWORD }, { auth: false })).data.token;
    secrets.push(session);
    for (const p of ['/tasks', '/schedule']) assert.equal((await as(session, p)).status, 401);
    assert.equal((await as(PASSWORD, '/tasks')).status, 401, 'nor is the password');
  });

  test('using a token records when', async () => {
    const { id, token } = await create('Used', ['read']);
    const started = Date.now();
    await as(token, '/status');
    const listed = (await server.api('/tokens')).data.find((t) => t.id === id);
    assert.ok(listed.last_used_at >= started && listed.last_used_at <= Date.now());
  });

  test('the public paths stay public for everyone', async () => {
    const bad = { Authorization: 'Bearer flow_nope' };
    assert.equal((await server.api('/health', { auth: false, headers: bad })).status, 200);
    assert.equal((await server.api('/auth', { auth: false, headers: bad })).status, 200);
    assert.equal((await post('/auth/login', { password: 'wrong' }, { auth: false, headers: bad })).status, 401, 'a wrong password, not a bad token');
  });

  test('cross-origin pages are not offered the Authorization header', async () => {
    const res = await fetch(`${server.url}/api/say`, {
      method: 'OPTIONS', headers: { Origin: 'https://localhost', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization' },
    });
    assert.doesNotMatch(res.headers.get('access-control-allow-headers'), /authorization/i);
  });

  test('a sign-in body that is not JSON is refused without repeating it', async () => {
    const body = `{"password": ${PASSWORD}}`;
    const res = await fetch(`${server.url}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    assert.equal(res.status, 400);
    const text = await res.text();
    assert.ok(!text.includes(PASSWORD));
    assert.deepEqual(JSON.parse(text), { error: 'The request could not be read', code: 'invalid_request' });
    const tokens = await fetch(`${server.url}/api/tokens`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-auth-token': 'x' }, body: '{"name": flow_' });
    assert.equal(tokens.status, 400);
  });
});

test('the server log never contains a password, a session token or an integration token', async () => {
  // Requests that do make the server write to the log, each carrying a secret.
  const { token } = await create('Logged', ['say']);
  const session = (await post('/auth/login', { password: PASSWORD }, { auth: false })).data.token;
  secrets.push(session);
  const broken = (p, headers, body) => fetch(`${server.url}/api${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });
  assert.equal((await broken('/say', { Authorization: `Bearer ${token}` }, `{"text": ${token}`)).status, 400);
  assert.equal((await broken('/tasks', { 'x-auth-token': session }, `{"title": ${session}`)).status, 400);
  assert.equal((await broken('/auth/login', {}, `{"password": ${PASSWORD}`)).status, 400);
  await waitFor(() => (server.logs.join('').match(/request failed: SyntaxError/g) ?? []).length >= 3, { what: 'the failures to be logged' });
  const logs = server.logs.join('');
  for (const secret of secrets) assert.ok(!logs.includes(secret), 'a secret reached the log');
  assert.ok(secrets.length > 10, 'the tests above ran first');
});

test('tokens survive a restart and stay hashed on disk', async () => {
  const { id, token } = await create('Survivor', ['read']);
  await server.stop();
  server = await startServer({ APP_PASSWORD: PASSWORD }, { dataDir });
  assert.equal((await as(token, '/schedule')).status, 200);
  await server.stop();
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  const row = db.prepare('SELECT * FROM api_tokens WHERE id = ?').get(id);
  const everything = JSON.stringify(db.prepare('SELECT * FROM api_tokens').all());
  db.close();
  assert.equal(row.hash, sha256(token));
  assert.ok(!everything.includes(token.slice(5)));
  const bytes = fs.readdirSync(dataDir, { recursive: true }).map((f) => path.join(dataDir, f))
    .filter((f) => fs.statSync(f).isFile()).map((f) => fs.readFileSync(f).toString('latin1')).join('\n');
  for (const secret of secrets) assert.ok(!bytes.includes(secret), 'no file holds a secret');
  server = await startServer({ APP_PASSWORD: PASSWORD }, { dataDir });
});

test('an open server cannot create tokens', async () => {
  const open = await startServer();
  try {
    const res = await open.api('/tokens', { method: 'POST', body: { name: 'HA', scopes: ['say'] } });
    assert.equal(res.status, 400);
    assert.deepEqual(res.data, { error: 'Set APP_PASSWORD or OIDC before creating tokens', code: 'invalid_request' });
    assert.deepEqual((await open.api('/tokens')).data, []);
  } finally {
    await open.stop();
  }
});
