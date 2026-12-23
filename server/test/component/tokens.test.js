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
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const PASSWORD = 'tokens-test-password';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-tokens-'));
let server;
/** A real event the nudges below are about: a nudge whose event is gone is never read or answered. */
let aboutEvent;
/** Every secret this file sees: none may reach the log. */
const secrets = [PASSWORD];
/** Secrets Flow must keep as they are to use them (Home Assistant's token, as a calendar's password): none may reach the log or a reply either. */
const keptInClear = [];

// The route table is walked several times over (every route, as each kind of token): past the default 600 a minute.
const ENV = { APP_PASSWORD: PASSWORD, RATE_LIMIT_PER_MINUTE: '100000' };

before(async () => {
  server = await startServer({ ...pinnedClock(clock), ...ENV }, { dataDir });
  await clearSeed(server);
  // Ten days ahead, so no pass of the server's own says anything about it while the suite runs.
  aboutEvent = (await server.api('/events', { method: 'POST', body: { title: 'Planning', start_ts: clock() + 240 * 3600000, end_ts: clock() + 241 * 3600000 } })).data.event.id;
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
  ['GET', '/projects'], ['POST', '/projects'], ['PATCH', '/projects/x'], ['DELETE', '/projects/x'], ['GET', '/open-loops'],
  // Checkpoints and the resume (8a): a say token adds a checkpoint only through POST /say.
  ['GET', '/checkpoints'], ['POST', '/checkpoints'], ['PATCH', '/checkpoints/x'], ['DELETE', '/checkpoints/x'], ['GET', '/resume'],
  ['GET', '/tasks'], ['POST', '/tasks'], ['PATCH', '/tasks/x'], ['DELETE', '/tasks/x'],
  // What is remembered (9a): a say or capture token adds one only through its words ("remember that …").
  ['GET', '/memories'], ['POST', '/memories'], ['PATCH', '/memories/x'], ['DELETE', '/memories/x'],
  // What is kept up at home (Phase 10): a say or capture token records a chore only through its words.
  ['GET', '/upkeep'], ['POST', '/upkeep'], ['PATCH', '/upkeep/x'], ['DELETE', '/upkeep/x'], ['POST', '/upkeep/x/done'], ['POST', '/day/energy'],
  // What is learned (Phase 11): read and forgotten with a full sign-in only; status counts it for a read token.
  ['GET', '/learning'], ['POST', '/learning/reset'],
  // The ways there remembered (Phase 12a, PL11): full sign-in only; status counts them for a read token.
  ['GET', '/places'], ['PUT', '/places'], ['POST', '/places/clear'],
  // What Flow knows from sensors (Phase 12b): read, corrected and cleared with a full sign-in only; status counts it for a read token.
  ['GET', '/signals'], ['POST', '/signals/doubt'], ['POST', '/signals/clear'],
  ['GET', '/events'], ['POST', '/events'], ['PATCH', '/events/x'], ['DELETE', '/events/x'],
  ['GET', '/sources'], ['POST', '/sources'], ['POST', '/sources/x/sync'], ['PATCH', '/sources/x'], ['DELETE', '/sources/x'],
  ['GET', '/feed-info'], ['POST', '/feed-info/rotate'],
  ['GET', '/notifications'], ['DELETE', '/notifications'], ['POST', '/notifications/read'],
  ['POST', '/ai/task'], ['POST', '/ai/assist'], ['GET', '/ai/sent'], ['POST', '/ai/speech'], ['POST', '/ai/test'], ['POST', '/ai/whisper-test'], ['POST', '/ai/transcribe'],
  ['GET', '/buddies'], ['POST', '/buddies'], ['DELETE', '/buddies/x'], ['POST', '/buddies/x/propose'],
  ['GET', '/settings'], ['PUT', '/settings'],
  ['GET', '/schedule'], ['GET', '/status'], ['GET', '/revision'], ['POST', '/schedule/replan'], ['PATCH', '/blocks/x'],
  ['GET', '/captures'], ['GET', '/captures/x'], ['DELETE', '/captures/x'], ['POST', '/captures/x/retry'],
  ['POST', '/capture-items/x/apply'], ['PATCH', '/capture-items/x'],
  ['GET', '/tokens'], ['POST', '/tokens'], ['DELETE', '/tokens/x'],
  ['GET', '/day'], ['GET', '/day-profiles'], ['POST', '/day-profiles'], ['PATCH', '/day-profiles/x'], ['DELETE', '/day-profiles/x'],
  ['PUT', '/weekdays'], ['PUT', '/day/x/profile'], ['GET', '/profile'], ['PUT', '/profile'], ['POST', '/day/start'],
  ['GET', '/today'], ['GET', '/obligations'], ['GET', '/freedom/check'], ['GET', '/explain'], ['GET', '/briefing'], ['POST', '/day/x/windows'], ['DELETE', '/day/x/windows/x'],
  ['GET', '/journal'], ['GET', '/journal/x'], ['POST', '/journal/x/undo'],
  ['POST', '/day/reset'], ['POST', '/freedom/take'], ['GET', '/autonomy'],
  // Focus sessions: a say token reaches them only through POST /say (its focus words), never here.
  ['POST', '/focus/start'], ['POST', '/focus/pause'], ['POST', '/focus/resume'], ['POST', '/focus/interrupt'], ['POST', '/focus/stop'],
  ['POST', '/focus/complete'], ['POST', '/focus/abandon'], ['POST', '/focus/extend'],
  // Nudges (7a): no token scope reaches them but one form of the answer (below); a say token answers only through POST /say.
  ['GET', '/nudges'], ['GET', '/nudges/pending'], ['POST', '/nudges/quiet'], ['POST', '/nudges/read'], ['DELETE', '/nudges'],
  // 7b: what a phone holds, and the channel outside Flow, likewise full sign-in only.
  ['POST', '/nudges/alarms'], ['GET', '/nudges/channel'], ['PUT', '/nudges/channel-token'], ['POST', '/nudges/test'], ['POST', '/nudges/channel/devices'],
  // Everything of the owner's in one file (Phase 14, X1): a full sign-in only.
  ['GET', '/export'],
];
const SAY_ALLOWED = ['POST /say', 'POST /capture'];
// Phase 12b: the one route a signals token reaches; a full sign-in reaches the rest of /api/signals (in PROTECTED once built).
const SIGNALS_ALLOWED = ['POST /signals'];
/** The one route a notify token reaches (7b, D23): a button relayed by Home Assistant. */
const NOTIFY_ALLOWED = ['POST /nudges/answer'];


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
    for (const text of ['what should I do now', 'am I free', 'give me another hour', 'can I take tonight off', 'what are my deadlines', 'why that', 'brief me', 'how did today go', 'anything I should know']) {
      const { status, data } = await as(token, '/say', { method: 'POST', body: { text } });
      assert.equal(status, 200, text);
      assert.equal(data.results[0].type, 'answer', text);
    }
    for (const p of ['/today', '/obligations', '/freedom/check?minutes=60', '/explain', '/briefing?kind=morning']) {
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
    for (const text of ['delete the task hang the shelf', 'rename hang the shelf to fix the shelf', 'remove all my events', 'undo everything']) {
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
    // And (7b) quiet on and off, and an answer to the nudge said in the last 15 minutes; nothing else about nudges.
    const said = saidNudge('voice-ack', { channel: 'in_app' });
    for (const [text, topic] of [['be quiet', 'quiet_on'], ['you can talk again', 'quiet_off'], ['got it', 'nudge_ack'], ['what did you say', 'nudge_repeat']]) {
      const { status, data } = await as(token, '/say', { method: 'POST', body: { text } });
      assert.equal(status, 200, text);
      assert.equal(data.results[0].topic, topic, text);
    }
    // And (8a) a note kept, a project paused, a project activated (which the limit may refuse).
    const shelf = (await post('/projects', { name: 'Shelves', status: 'idea' })).data;
    for (const [text, topic] of [['checkpoint for shelves: the brackets are up', 'checkpoint'], ['activate project shelves anyway', 'project_activate'], ['pause project shelves', 'project_pause']]) {
      const { status, data } = await as(token, '/say', { method: 'POST', body: { text } });
      assert.equal(status, 200, text);
      assert.deepEqual([data.results[0].topic, data.results[0].action], [topic, topic === 'checkpoint' ? 'created' : 'updated'], text);
    }
    // And (8b) a wait said and ended; the open loops and what waits, asked.
    const gate = (await post('/tasks', { title: 'Fix the gate', duration_minutes: 30 })).data.task;
    for (const [text, topic, action] of [['fix the gate is waiting on Sam', 'wait_on', 'updated'], ['what am I waiting on', 'waiting_list', 'found'],
      ['fix the gate is back', 'wait_over', 'updated'], ['am I forgetting anything', 'open_loops', 'found']]) {
      const { status, data } = await as(token, '/say', { method: 'POST', body: { text } });
      assert.equal(status, 200, text);
      assert.deepEqual([data.results[0].topic, data.results[0].action], [topic, action], text);
    }
    // And (Phase 9) a not-before day, a filing and a done, of a task named whole; and the answer to a question.
    for (const [text, topic] of [['move fix the gate to tomorrow', 'task_defer'], ['file fix the gate under shelves', 'task_file'], ['mark fix the gate as done', 'task_done']]) {
      const { status, data } = await as(token, '/say', { method: 'POST', body: { text } });
      assert.equal(status, 200, text);
      assert.deepEqual([data.results[0].topic, data.results[0].action], [topic, 'updated'], text);
    }
    // And (9a, Decision 9) something remembered, and heard again.
    for (const [text, topic, action] of [['remember that the stopcock is under the sink', undefined, 'created'], ['what do I know about the stopcock', 'memory_find', 'found']]) {
      const { status, data } = await as(token, '/say', { method: 'POST', body: { text } });
      assert.equal(status, 200, text);
      assert.deepEqual([data.results[0].topic, data.results[0].action], [topic, action], text);
    }
    for (const title of ['Paint the door', 'Paint the door']) await post('/tasks', { title, duration_minutes: 30 });
    const asked = await as(token, '/say', { method: 'POST', body: { text: 'mark paint the door as done' } });
    assert.equal(asked.data.follow_up.options.length, 2);
    const chosen = await as(token, '/say', { method: 'POST', body: { text: 'the first one' } });
    assert.deepEqual([chosen.data.results[0].topic, chosen.data.results[0].action], ['task_done', 'updated']);
    const answered = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
    try {
      assert.deepEqual(answered.prepare('SELECT status, answer, answered_via FROM nudges WHERE id = ?').get(said), { status: 'answered', answer: 'ack', answered_via: 'voice' });
    } finally { answered.close(); }
    const lines = (await server.api('/journal?limit=200')).data.entries.filter((e) => e.actor.startsWith('integration:'));
    assert.ok(lines.every((e) => ['day.start', 'day.reset', 'time.off', 'journal.undo', 'focus.start', 'focus.pause', 'focus.resume', 'focus.extend', 'focus.interrupt', 'focus.complete', 'nudge.quiet', 'nudge.let_slip', 'checkpoint.add', 'project.state', 'task.wait', 'task.release', 'task.defer', 'task.file', 'task.done', 'memory.add'].includes(e.verb)), JSON.stringify(lines.map((e) => e.verb)));
    assert.ok(lines.some((e) => e.verb === 'focus.complete'));
    assert.ok(lines.some((e) => e.verb === 'nudge.quiet'));
    assert.deepEqual(lines.filter((e) => ['checkpoint.add', 'project.state', 'task.wait', 'task.release'].includes(e.verb)).map((e) => e.verb), ['task.release', 'task.wait', 'project.state', 'project.state', 'checkpoint.add'], 'newest first');
    // Its routes stay closed to it.
    for (const [method, p] of [['POST', '/day/reset'], ['POST', '/freedom/take'], ['POST', '/journal/x/undo'], ['GET', '/journal'], ['GET', '/autonomy'], ['POST', '/focus/start'], ['POST', '/focus/extend'],
      ['POST', '/nudges/quiet'], ['POST', '/nudges/answer'], ['GET', '/nudges'], ['GET', '/nudges/pending'], ['GET', '/nudges/channel']]) {
      assert.equal((await as(token, p, { method, body: method === 'POST' ? {} : undefined })).status, 403, `${method} ${p}`);
    }
    await server.api(`/tasks/${task.id}`, { method: 'DELETE' });
    await server.api(`/projects/${shelf.id}`, { method: 'DELETE' });
    await server.api(`/tasks/${gate.id}`, { method: 'DELETE' });
  });

  test('the table of protected routes covers every route the server registers', () => {
    const routes = expressRoutes();
    const listed = PROTECTED.map(([m, p]) => `${m} ${p}`);
    const registered = registeredRoutes(routes);
    const missing = registered.filter((r) => !listed.includes(r) && !SAY_ALLOWED.includes(r) && !NOTIFY_ALLOWED.includes(r) && !SIGNALS_ALLOWED.includes(r));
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
    // 9a: "remember that" through the capture route is kept whole and answered as said (200, say's reply);
    // the list itself stays out of reach.
    const kept = await as(token, '/capture', { method: 'POST', body: { text: 'remember that the meter is under the stairs', wait_ms: 0 } });
    assert.equal(kept.status, 200);
    assert.equal((await server.api('/memories')).data.memories.filter((m) => m.text === 'the meter is under the stairs').length, 1);
    assert.equal((await as(token, '/memories')).status, 403);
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

/** A nudge said, written beside the server as a pass would, with a delivery on `channel` (or none). → its id */
function saidNudge(id, { channel = 'home_assistant', kind = 'leave' } = {}) {
  const db = new Database(path.join(dataDir, 'flow.db'));
  try {
    const now = clock();
    const reason = kind === 'leave' ? [{ term: 'starts', start_ts: now + 3600000, end_ts: now + 7200000 }]
      : [{ term: 'at_risk', short_minutes: 30, options: 0 }, { term: 'deadline', deadline_ts: now + 86400000, deadline_kind: 'hard' }];
    db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, quiet, sent_at, created_at, updated_at)
      VALUES (?, ?, ?, 'event', ?, '1', 2, ?, ?, 't', 'b', 'd', ?, 'sent', 0, ?, ?, ?)`).run(id, `${kind}:${id}`, kind, aboutEvent, now, now + 3600000, JSON.stringify(reason), now, now, now);
    if (channel) db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status, attempts, sent_at) VALUES (?, ?, 'sent', 1, ?)").run(id, channel, now);
  } finally {
    db.close();
  }
  return id;
}

describe('a notify token (7b)', () => {
  test('a notify token reaches one route and is refused on every other', async () => {
    const { token } = await create('Relay', ['notify']);
    for (const [method, p] of PROTECTED) {
      const res = await as(token, p, { method, body: ['POST', 'PUT', 'PATCH'].includes(method) ? { action: 'FLOW_ACK_x' } : undefined });
      assert.equal(res.status, 403, `${method} ${p}`);
    }
    for (const [method, p] of [['POST', '/say'], ['POST', '/capture'], ['GET', '/schedule'], ['GET', '/status']]) {
      assert.equal((await as(token, p, { method, body: method === 'POST' ? { text: 'x' } : undefined })).status, 403, `${method} ${p}`);
    }
    const id = saidNudge('relay-ok');
    const res = await as(token, '/nudges/answer', { method: 'POST', body: { action: `FLOW_ACK_${id}` } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { ok: true, already: false, said: 'OK.' });
  });

  test('a token\'s reply holds three keys; a second press reports the first', async () => {
    const { token } = await create('Relay twice', ['notify']);
    const id = saidNudge('relay-twice');
    const first = await as(token, '/nudges/answer', { method: 'POST', body: { action: `FLOW_ACK_${id}` } });
    const again = await as(token, '/nudges/answer', { method: 'POST', body: { action: `FLOW_ACK_${id}` } });
    assert.deepEqual(Object.keys(first.data).sort(), ['already', 'ok', 'said']);
    assert.deepEqual(again.data, { ok: true, already: true, said: 'OK.' });
    const listed = (await server.api('/nudges')).data.nudges.find((n) => n.id === id);
    assert.deepEqual([listed.status, listed.answer, listed.answered_via], ['answered', 'ack', 'home_assistant']);
  });

  test('with a token, the id and verb form is refused, and so is anything beside the action', async () => {
    const { token } = await create('Relay form', ['notify']);
    const id = saidNudge('relay-form');
    for (const [body, field] of [[{ id, verb: 'ack' }, 'id'], [{ action: `FLOW_ACK_${id}`, via: 'page' }, 'via'], [{ action: `FLOW_ACK_${id}`, verb: 'ack' }, 'verb']]) {
      const res = await as(token, '/nudges/answer', { method: 'POST', body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.data.fields[field], 'not_allowed', JSON.stringify(body));
    }
    for (const action of [undefined, 'FLOW_', 'FLOW_SNOOZE_x', 'START_x', 7]) {
      const res = await as(token, '/nudges/answer', { method: 'POST', body: action === undefined ? {} : { action } });
      assert.deepEqual([res.status, res.data.fields], [400, { action: 'invalid' }], String(action));
    }
    assert.equal((await server.api('/nudges')).data.nudges.find((n) => n.id === id).status, 'sent', 'nothing was answered');
  });

  test('a token cannot answer a nudge that was never sent through Home Assistant', async () => {
    const { token } = await create('Relay unsent', ['notify']);
    for (const id of [saidNudge('only-in-flow', { channel: 'in_app' }), saidNudge('only-phone', { channel: 'phone:phone0001' }), saidNudge('no-delivery', { channel: null }), 'unknown']) {
      const res = await as(token, '/nudges/answer', { method: 'POST', body: { action: `FLOW_ACK_${id}` } });
      assert.deepEqual([res.status, res.data.code], [404, 'not_found'], id);
    }
    assert.equal((await server.api('/nudges')).data.nudges.find((n) => n.id === 'only-in-flow').status, 'sent');
    // The page answers it as before.
    assert.equal((await post('/nudges/answer', { action: 'FLOW_ACK_only-in-flow' })).data.ok, true);
  });

  test('a verb the nudge does not offer is refused through the relay as in the page', async () => {
    const { token } = await create('Relay offer', ['notify']);
    const id = saidNudge('relay-offer');
    const res = await as(token, '/nudges/answer', { method: 'POST', body: { action: `FLOW_LET_SLIP_${id}` } });
    assert.deepEqual([res.status, res.data.code], [409, 'not_offered']);
  });

  test('a token\'s reply names no task, whatever titles says; the page\'s names it (review L1)', async () => {
    const { token } = await create('Relay names', ['notify']);
    const { task } = (await post('/tasks', { title: 'Quarterly tax return', duration_minutes: 30 })).data;
    const db = new Database(path.join(dataDir, 'flow.db'));
    try {
      const now = clock();
      const reason = JSON.stringify([{ term: 'at_risk', short_minutes: 30, options: 0 }, { term: 'deadline', deadline_ts: now + 86400000, deadline_kind: 'hard' }]);
      for (const id of ['named-relay', 'named-page']) {
        db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, quiet, sent_at, created_at, updated_at)
          VALUES (?, ?, 'at_risk', 'task', ?, ?, 3, ?, ?, 't', 'b', 'd', ?, 'sent', 0, ?, ?, ?)`).run(id, `at_risk:${id}`, task.id, String(now + 86400000 + (id === 'named-page' ? 1 : 0)), now, now + 3600000, reason, now, now, now);
        db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status, attempts, sent_at) VALUES (?, 'home_assistant', 'sent', 1, ?)").run(id, now);
      }
    } finally {
      db.close();
    }
    const relayed = await as(token, '/nudges/answer', { method: 'POST', body: { action: 'FLOW_LET_SLIP_named-relay' } });
    assert.deepEqual(relayed.data, { ok: true, already: false, said: 'OK. Nothing more about this unless its date changes.' });
    const again = await as(token, '/nudges/answer', { method: 'POST', body: { action: 'FLOW_LET_SLIP_named-relay' } });
    assert.ok(!again.data.said.includes('Quarterly'), again.data.said);
    const page = await post('/nudges/answer', { action: 'FLOW_LET_SLIP_named-page' });
    assert.equal(page.data.said, 'OK. Nothing more about ‘Quarterly tax return’ unless its date changes.');
    await server.api(`/tasks/${task.id}`, { method: 'DELETE' });
  });

  test('a say or read token is refused on the answer route, in either form', async () => {
    const say = await create('Say on answer', ['say', 'read', 'capture', 'signals']);
    const id = saidNudge('say-refused');
    for (const body of [{ action: `FLOW_ACK_${id}` }, { id, verb: 'ack' }]) assert.equal((await as(say.token, '/nudges/answer', { method: 'POST', body })).status, 403);
    assert.equal((await server.api('/nudges')).data.nudges.find((n) => n.id === id).status, 'sent');
  });
});

describe('the answer route, against every scope set (review probe 9)', () => {
  /** What each route needs, written out here rather than read from auth.js, so a change there must change this too. */
  const NEEDS = { 'POST /say': ['say'], 'POST /capture': ['capture', 'say'], 'GET /schedule': ['read'], 'GET /status': ['read'], 'POST /nudges/answer': ['notify'], 'POST /signals': ['signals'] };
  const SCOPES = ['say', 'capture', 'read', 'signals', 'notify'];
  const SETS = Array.from({ length: (1 << SCOPES.length) - 1 }, (_, i) => SCOPES.filter((__, b) => (i + 1) & (1 << b)));

  test('of all 31 scope sets, only one holding notify reaches POST /nudges/answer, and notify reaches nothing else', async () => {
    const routes = registeredRoutes(expressRoutes()).map((r) => r.split(' '));
    assert.ok(routes.length > 90, `the walk found ${routes.length} routes`);
    const id = saidNudge('every-scope-set');
    const reached = [];
    for (const scopes of SETS) {
      const { token } = await create(`Set ${scopes.join('+')}`, scopes);
      for (const [method, p] of routes) {
        const may = (NEEDS[`${method} ${p}`] ?? []).some((s) => scopes.includes(s));
        // The routes a set may call (other than the answer) have their own tests above; calling them here would capture.
        if (may && p !== '/nudges/answer') continue;
        // An answer for a nudge never sent, so nothing is answered while the table is walked.
        const res = await as(token, p, { method, body: ['POST', 'PUT', 'PATCH'].includes(method) ? { action: 'FLOW_ACK_never-sent' } : undefined });
        if (res.status !== 403) reached.push(`${scopes.join('+')} ${method} ${p} ${res.status}`);
      }
    }
    const expected = SETS.filter((s) => s.includes('notify')).map((s) => `${s.join('+')} POST /nudges/answer 404`);
    assert.deepEqual(reached.sort(), expected.sort());
    assert.equal((await server.api('/nudges')).data.nudges.find((n) => n.id === id).status, 'sent', 'nothing was answered');
  });

  test('odd bodies on the answer route are 400 or 404, never 500, from a token and from the page', async () => {
    const { token } = await create('Relay fuzz', ['notify']);
    const id = saidNudge('fuzz-target');
    const long = `FLOW_ACK_${'x'.repeat(10 * 1024)}`;
    const bodies = [
      [], ['FLOW_ACK_x'], [{ action: `FLOW_ACK_${id}` }], 7, 0, -1, 1e308, true, null, 'FLOW_ACK_x', {},
      { action: 7 }, { action: 1.5 }, { action: null }, { action: true }, { action: [] }, { action: [`FLOW_ACK_${id}`] }, { action: {} }, { action: { toString: 'FLOW_ACK_x' } },
      { action: long }, { action: 'FLOW_START_' }, { action: 'FLOW_START_ ' }, { action: 'FLOW_' }, { action: '' }, { action: 'FLOW_ACK_\u0000' }, { action: 'FLOW_ACK_../../x' },
      { action: `flow_ack_${id}` }, { action: ` FLOW_ACK_${id}` }, { action: 'FLOW_TEST_OK', extra: 1 }, { action: ['FLOW_TEST_OK'] },
      { id: [], verb: {} }, { id: 7, verb: 'ack' }, { id, verb: ['ack'] }, { id, verb: 'ACK' }, { id: 'x'.repeat(10 * 1024), verb: 'ack' }, { __proto__: { action: `FLOW_ACK_${id}` } },
    ];
    for (const body of bodies) {
      for (const [who, send] of [['token', () => as(token, '/nudges/answer', { method: 'POST', body })], ['page', () => post('/nudges/answer', body)]]) {
        const res = await send();
        assert.ok([400, 404].includes(res.status), `${who} ${JSON.stringify(body).slice(0, 80)}: ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
      }
    }
    assert.equal((await server.api('/nudges')).data.nudges.find((n) => n.id === id).status, 'sent', 'nothing was answered');
  });
});

describe('Home Assistant\'s own token (7b)', () => {
  const HA_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.home-assistant-long-lived-token.c2lnbmF0dXJl';

  test('the token is never returned by any route', async () => {
    keptInClear.push(HA_TOKEN);
    const set = await server.api('/nudges/channel-token', { method: 'PUT', body: { token: HA_TOKEN } });
    assert.deepEqual([set.status, set.data], [200, { set: true }]);
    assert.ok(!JSON.stringify(set.data).includes(HA_TOKEN));
    const { data: task } = await post('/tasks', { title: 'Looked up' });
    for (const [method, p] of PROTECTED.filter(([m]) => m === 'GET')) {
      for (const target of [p, p.replace('/x', `/${task.task.id}`)]) {
        const res = await server.api(target);
        assert.ok(!JSON.stringify(res.data).includes(HA_TOKEN), `${method} ${target}`);
        assert.ok(!JSON.stringify(res.data).includes(HA_TOKEN.slice(10, 40)), `${method} ${target}`);
      }
    }
    assert.equal((await server.api('/nudges/channel')).data.home_assistant.token_set, true);
    // The audit line names no value.
    const line = (await server.api('/journal?limit=5')).data.entries.find((e) => e.verb === 'audit');
    assert.equal(line.summary, 'The Home Assistant token was changed');
    assert.ok(!JSON.stringify((await server.api('/journal?limit=50')).data).includes(HA_TOKEN));
    await server.api(`/tasks/${task.task.id}`, { method: 'DELETE' });
  });

  test('a token that cannot be a header is refused and changes nothing', async () => {
    for (const body of [{}, { token: '' }, { token: 'two words' }, { token: 5 }, { token: 'x', other: 1 }]) {
      const res = await server.api('/nudges/channel-token', { method: 'PUT', body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.data.code, 'invalid_request');
    }
    assert.equal((await server.api('/nudges/channel')).data.home_assistant.token_set, true);
  });

  test('the channel is switched on only with an address, a service and a token; an address that is not one is refused', async () => {
    const put = (notify) => server.api('/settings', { method: 'PUT', body: { notify } });
    const lacking = await put({ homeAssistant: { enabled: true } });
    assert.equal(lacking.status, 400);
    assert.deepEqual(lacking.data.fields, { 'notify.homeAssistant.enabled': 'not_ready' });
    for (const url of ['ftp://ha.local', 'http://user:pw@ha.local', 'http://ha.local/?q=1', 'not a url']) {
      assert.equal((await put({ homeAssistant: { url } })).status, 400, url);
    }
    assert.equal((await put({ homeAssistant: { service: 'Mobile App' } })).status, 400);
    const on = await put({ homeAssistant: { enabled: true, url: 'http://127.0.0.1:9', service: 'mobile_app_pixel' } });
    assert.equal(on.status, 200);
    assert.deepEqual(on.data.settings.notify.homeAssistant, { enabled: true, url: 'http://127.0.0.1:9', service: 'mobile_app_pixel', titles: true });
    assert.ok(!JSON.stringify(on.data).includes(HA_TOKEN));
    const view = (await server.api('/nudges/channel')).data;
    assert.equal(view.home_assistant.enabled, true);
    assert.equal(view.home_assistant.url, 'http://127.0.0.1:9');
    assert.equal(view.speaker.enabled, false);
    assert.equal((await put({ homeAssistant: { enabled: false } })).status, 200);
    assert.equal((await server.api('/nudges/channel')).data.home_assistant.enabled, false);
  });
});

describe('every request an integration can send is safe to repeat (S4)', () => {
  /** The POSTs of auth.js's token table, read from its source: a new one without a case below fails. */
  const tokenPosts = () => [...fs.readFileSync(new URL('../../src/auth.js', import.meta.url), 'utf8').matchAll(/\['POST (\/[^']+)'/g)].map((m) => m[1]).sort();
  /** Every table but Flow's own bookkeeping of the request (a token's last use, the plan a reply reads, kv), digested. */
  const digest = () => {
    const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
    try {
      const h = createHash('sha256');
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('kv', 'sessions', 'api_tokens', 'plans', 'schedule_blocks') ORDER BY name").all()) {
        h.update(`${name}${JSON.stringify(db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all())}`);
      }
      return h.digest('hex');
    } finally {
      db.close();
    }
  };
  /** Each POST as its integration resends it: [scopes, body, headers, the second reply's mark of a repeat]. */
  const CASES = {
    '/say': [['say'], { text: 'Remember that the gate code changed' }, { 'Idempotency-Key': 'say-twice-1' }, (r) => r.status === 200 && r.data.capture?.duplicate === true],
    // Waits for the thought to be interpreted: with wait_ms 0 the reply comes first, and the row the first made still changes.
    '/capture': [['capture'], { text: 'Buy more seed trays', wait_ms: 5000 }, { 'Idempotency-Key': 'capture-twice-1' }, (r) => r.status === 200 && r.data.capture?.duplicate === true],
    '/nudges/answer': [['notify'], null, {}, (r) => r.data.already === true],
    '/signals': [['signals'], { signals: [{ key: 'bed.occupied', value: 'off', observed_at: 0 }] }, {}, (r) => r.status === 200],
  };

  test('the table of cases covers every POST a token can reach', () => {
    assert.deepEqual(Object.keys(CASES).sort(), tokenPosts());
  });

  for (const [p, [scopes, body, headers, repeat]] of Object.entries(CASES)) {
    test(`POST ${p}, sent twice as its integration would resend it, makes one row and answers the second as a repeat`, async () => {
      const { token } = await create(`Twice ${p}`, scopes);
      const sent = p === '/nudges/answer' ? { action: `FLOW_ACK_${saidNudge(`twice-${p}`)}` }
        : p === '/signals' ? { signals: [{ ...body.signals[0], observed_at: clock() - 60_000 }] } : body;
      const before = digest();
      const first = await as(token, p, { method: 'POST', body: sent, headers });
      assert.ok(first.status < 300, `${p}: ${first.status} ${JSON.stringify(first.data)}`);
      const once = digest();
      assert.notEqual(once, before, `${p}: the first made something`);
      const second = await as(token, p, { method: 'POST', body: sent, headers });
      assert.ok(repeat(second), `${p}: ${second.status} ${JSON.stringify(second.data)}`);
      assert.equal(digest(), once, `${p}: the second made nothing more`);
    });
  }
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
    const started = clock();
    await as(token, '/status');
    const listed = (await server.api('/tokens')).data.find((t) => t.id === id);
    assert.ok(listed.last_used_at >= started && listed.last_used_at <= clock());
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
  for (const secret of [...secrets, ...keptInClear]) assert.ok(!logs.includes(secret), 'a secret reached the log');
  assert.ok(secrets.length > 10 && keptInClear.length === 1, 'the tests above ran first');
});

test('tokens survive a restart and stay hashed on disk', async () => {
  const { id, token } = await create('Survivor', ['read']);
  await server.stop();
  server = await startServer({ ...pinnedClock(clock), ...ENV }, { dataDir });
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
  server = await startServer({ ...pinnedClock(clock), ...ENV }, { dataDir });
});

test('an open server cannot create tokens, and the test\'s button relayed to it is still heard', async () => {
  const open = await startServer(pinnedClock(clock));
  try {
    const res = await open.api('/tokens', { method: 'POST', body: { name: 'HA', scopes: ['say'] } });
    assert.equal(res.status, 400);
    assert.deepEqual(res.data, { error: 'Set APP_PASSWORD or OIDC before creating tokens', code: 'invalid_request' });
    assert.deepEqual((await open.api('/tokens')).data, []);
    // Home Assistant's rest_command sends its header anyway; with no sign-in configured the relay is confirmed all the same.
    const pressed = await open.api('/nudges/answer', { method: 'POST', body: { action: 'FLOW_TEST_OK' }, auth: false, headers: { Authorization: 'Bearer test-token' } });
    assert.deepEqual([pressed.status, pressed.data], [200, { ok: true, already: false, said: 'Flow heard that.' }]);
    assert.ok((await open.api('/nudges/channel')).data.home_assistant.relay_ok_at > 0);
  } finally {
    await open.stop();
  }
});
