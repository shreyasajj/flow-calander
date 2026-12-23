// Component: no log line holds the owner's words (Phase 14, S1). The server is started with a model
// and a Home Assistant stood in for, its output kept. A marker word is put in every text field of
// every route's body (the table holds every route the server registers: one it does not hold fails
// the test), in a body that is not JSON, in a body cut off half way, in a path segment and in a
// query; the model and Home Assistant answer errors that repeat it; one route below /api and the
// page are made to throw an error that holds it (the test's own preload, support/fault.mjs, read
// nowhere in src). No line the server wrote holds the marker; each failure wrote one line, with a
// kind. The twin, so the test cannot pass by a server that wrote nothing it was sent: the marker as
// a task's title is found in GET /api/tasks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { startServer, quiet } from '../support/server.js';
import { startFake } from '../support/fakes.js';
import { expressRoutes } from '../support/routes.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

const clock = runningFrom(MONDAY_9);
const M = 'Zanzibarquetzal';
const FAULT = pathToFileURL(path.resolve(import.meta.dirname, '../support/fault.mjs')).href;
/** A statement prepared only when PATCH /api/blocks/:id is answered (routes/schedule.js). */
const FAULT_SQL = 'SELECT b.id, b.task_id, b.start_ts, t.title FROM schedule_blocks b';

/** A body with the marker in every text field a route of Flow reads. */
const G = Object.fromEntries([
  'title', 'name', 'text', 'description', 'note', 'notes', 'body', 'detail', 'summary', 'query', 'q', 'words', 'reason',
  'waiting_on', 'location', 'message', 'content', 'username', 'password', 'secret', 'value', 'key', 'token', 'source',
  'kind', 'status', 'verb', 'via', 'scope', 'as', 'day', 'area', 'color', 'priority', 'category', 'service', 'device',
  'answer', 'choice', 'subject', 'place', 'where', 'label', 'model', 'id', 'task_id', 'event_id', 'nudge_id', 'project_id',
].map((k) => [k, M]));

let model;
let ha;
let server;
let token;
const PASSWORD = 'log-privacy-secret';
const logs = () => server.logs.join('');

/** Each write route: its body (G unless it reads a shape of its own). Every one the server registers is here. */
const WRITES = () => ({
  'POST /api/auth/login': { password: M },
  'POST /api/auth/logout': G,
  'POST /api/auth/oidc/token': G,
  'POST /api/schedule/replan': G,
  'PATCH /api/blocks/:id': { ...G, locked: true },
  'POST /api/tokens': { name: M, scopes: [M] },
  'DELETE /api/tokens/:id': G,
  'POST /api/day-profiles': G,
  'PATCH /api/day-profiles/:id': G,
  'DELETE /api/day-profiles/:id': G,
  'PUT /api/weekdays': { [M]: M },
  'POST /api/day/start': G,
  'POST /api/day/energy': G,
  'POST /api/day/reset': G,
  'PUT /api/day/:day/profile': G,
  'POST /api/day/:day/windows': G,
  'DELETE /api/day/:day/windows/:id': G,
  'PUT /api/profile': { values: { [M]: M } },
  'POST /api/freedom/take': G,
  'POST /api/focus/start': G,
  'POST /api/focus/pause': G,
  'POST /api/focus/resume': G,
  'POST /api/focus/interrupt': G,
  'POST /api/focus/stop': G,
  'POST /api/focus/complete': G,
  'POST /api/focus/abandon': G,
  'POST /api/focus/extend': G,
  'POST /api/nudges/answer': G,
  'POST /api/nudges/test': G,
  'POST /api/nudges/channel/devices': G,
  'PUT /api/nudges/channel-token': G,
  'POST /api/nudges/quiet': G,
  'POST /api/nudges/alarms': G,
  'POST /api/nudges/read': G,
  'DELETE /api/nudges': G,
  'POST /api/journal/:id/undo': G,
  'POST /api/capture': { text: `${M} needs doing`, wait_ms: 500 },
  'POST /api/say': { text: `${M} needs doing`, wait_ms: 500 },
  'POST /api/captures/:id/retry': G,
  'DELETE /api/captures/:id': G,
  'POST /api/capture-items/:id/apply': G,
  'PATCH /api/capture-items/:id': G,
  'POST /api/projects': G,
  'PATCH /api/projects/:id': G,
  'DELETE /api/projects/:id': G,
  'POST /api/checkpoints': G,
  'PATCH /api/checkpoints/:id': G,
  'DELETE /api/checkpoints/:id': G,
  'POST /api/memories': G,
  'PATCH /api/memories/:id': G,
  'DELETE /api/memories/:id': G,
  'POST /api/upkeep': G,
  'PATCH /api/upkeep/:id': G,
  'DELETE /api/upkeep/:id': G,
  'POST /api/upkeep/:id/done': G,
  'POST /api/learning/reset': G,
  'PUT /api/places': { places: [{ ...G }] },
  'POST /api/places/clear': G,
  'POST /api/signals': { signals: [{ ...G }, { key: 'presence.home', value: M, source: M }] },
  'POST /api/signals/doubt': G,
  'POST /api/signals/clear': G,
  'POST /api/tasks': G,
  'PATCH /api/tasks/:id': G,
  'DELETE /api/tasks/:id': G,
  'POST /api/events': G,
  'PATCH /api/events/:id': G,
  'DELETE /api/events/:id': G,
  'PATCH /api/sources/:id': G,
  'POST /api/sources': { ...G, type: 'ics', url: `${ha.url}/${M}.ics` },
  'POST /api/sources/:id/sync': G,
  'DELETE /api/sources/:id': G,
  'POST /api/feed-info/rotate': G,
  'POST /api/notifications/read': G,
  'DELETE /api/notifications': G,
  'POST /api/ai/task': G,
  'POST /api/ai/assist': { messages: [{ role: 'user', content: M }] },
  'POST /api/ai/speech': G,
  'POST /api/ai/test': G,
  'POST /api/ai/whisper-test': G,
  'POST /api/ai/transcribe': G,
  'POST /api/buddies': { ...G, url: `${ha.url}/${M}` },
  'DELETE /api/buddies/:id': G,
  'POST /api/buddies/:id/propose': G,
  'POST /api/federation/propose': G,
  'PUT /api/settings': {
    ollama: { url: model.url, model: M }, whisper: { url: model.url, model: M },
    notify: { homeAssistant: { url: ha.url, service: 'mobile_app_pixel_9', enabled: false } },
  },
});
/** Last, so the session the rest is sent with lasts to the end. */
const LAST = ['POST /api/auth/logout'];

const routes = expressRoutes().filter((r) => !r.regexp && r.path.startsWith('/api'));
const key = (r) => `${r.method} ${r.path}`;
const writes = [...new Set(routes.filter((r) => r.method !== 'GET').map(key))];
const reads = [...new Set(routes.filter((r) => r.method === 'GET').map((r) => r.path))];
const at = (p) => p.replace(/:\w+/g, M);

/** A request as any client sends it, without the server helper's JSON: → status. */
async function raw(method, p, { body, type = 'application/json' } = {}) {
  const headers = { 'x-auth-token': token, ...(body !== undefined ? { 'Content-Type': type } : {}) };
  const res = await fetch(`${server.url}${p}`, { method, headers, body });
  await res.arrayBuffer();
  return res.status;
}

/** Every line that says a request failed (the capture routes' handler says which it is), and the kind it names. */
const failures = () => logs().split('\n').filter((l) => /^(capture )?request failed:/.test(l));

before(async () => {
  const errorWith = (status) => ({ status, body: `error: ${M} is not something I can do`, headers: { 'Content-Type': 'text/plain' } });
  model = await startFake({ 'POST *': errorWith(500), 'GET *': errorWith(500) });
  ha = await startFake({ 'POST *': errorWith(500), 'GET *': errorWith(401) });
  const pin = pinnedClock(clock);
  server = await startServer({
    ...pin,
    NODE_OPTIONS: `${pin.NODE_OPTIONS} --import=${FAULT}`,
    FLOW_TEST_FAULT_MARKER: M, FLOW_TEST_FAULT_SQL: FAULT_SQL, FLOW_TEST_FAULT_PAGE: '1',
    APP_PASSWORD: PASSWORD, CAPTURE_TICK_MS: '150', CAPTURE_RETRY_BASE_MS: '50', CAPTURE_LLM_TIMEOUT_MS: '500',
  });
  token = (await server.api('/auth/login', { method: 'POST', body: { password: PASSWORD }, auth: false })).data.token;
});
after(async () => {
  if (server) { await quiet(server); await server.stop(); }
  await model?.stop();
  await ha?.stop();
});

test('every write route the server registers is in the table', () => {
  const table = WRITES();
  assert.deepEqual(writes.filter((w) => !(w in table)), [], 'a route with no body in this test');
  assert.deepEqual(Object.keys(table).filter((w) => !writes.includes(w)), [], 'a body for a route that is gone');
});

test('the marker, sent every way to every route, is in no line the server wrote; each failure wrote one line, with a kind', async () => {
  const table = WRITES();
  const settingsFirst = ['PUT /api/settings', ...writes.filter((w) => w !== 'PUT /api/settings' && !LAST.includes(w)), ...LAST];
  let bad = 0;
  for (const w of settingsFirst) {
    const [method, p] = w.split(' ');
    // Not JSON, and JSON cut off half way: each is refused before any route reads it, with one line.
    assert.equal(await raw(method, `${at(p)}?q=${M}`, { body: `${M} is not JSON` }), 400, `${w}: not JSON`);
    assert.equal(await raw(method, `${at(p)}?q=${M}`, { body: `{"title": "${M}` }), 400, `${w}: cut off`);
    bad += 2;
    if (LAST.includes(w)) continue;
    // As a client sends it: what it answers is the route's own business.
    await raw(method, `${at(p)}?q=${M}&${M}=${M}`, { body: JSON.stringify(table[w]) });
  }
  // The route the preload makes throw, with the marker in the error.
  assert.equal(await raw('PATCH', `/api/blocks/${M}`, { body: JSON.stringify({ locked: true }) }), 500);
  bad += 2; // and once more in the loop above
  for (const p of reads) await raw('GET', `${at(p)}?q=${M}&${M}=${M}`);
  // The page, made to throw: answered with one sentence, not the error.
  const page = await fetch(`${server.url}/${M}?q=${M}`);
  assert.equal(page.status, 500);
  assert.ok(!(await page.text()).includes(M), 'the page\'s answer does not repeat the error');
  bad += 1;
  for (const w of LAST) await raw(...w.split(' '), { body: JSON.stringify(table[w]) });
  await quiet(server);

  assert.ok(model.calls.length > 0, 'the model was asked, and answered its error');
  assert.ok(ha.calls.length > 0, 'Home Assistant was asked, and answered its error');
  const holding = logs().split('\n').filter((l) => l.includes(M));
  assert.deepEqual(holding, [], 'no line the server wrote holds the marker');
  const lines = failures();
  assert.equal(lines.length, bad, `one line per failure:\n${lines.join('\n')}`);
  for (const l of lines) assert.match(l, /^(capture )?request failed: [A-Z]\w*$/, 'a failure names its kind');
});

test('the twin: the marker as a task\'s title is found in GET /api/tasks', async () => {
  const fresh = await startServer({ ...pinnedClock(clock) });
  try {
    assert.equal((await fresh.api('/tasks', { method: 'POST', body: { title: M } })).status, 200);
    assert.ok(JSON.stringify((await fresh.api('/tasks')).data).includes(M));
  } finally {
    await quiet(fresh);
    await fresh.stop();
  }
});
