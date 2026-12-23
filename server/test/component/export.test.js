// Component: GET /api/export over HTTP (Phase 14, X1). The owner downloads one file that parses,
// names its day and holds the task just made and the thought it came from, linked (R-05-10); a token
// of every scope is refused, and so is nobody; a page of another site cannot read it; two requests
// give two equal files but for the time.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, waitFor, quiet } from '../support/server.js';
import { startFakeModel } from '../support/fake-model.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

const clock = runningFrom(MONDAY_9);
const PASSWORD = 'export-secret';
const SCOPES = ['say', 'capture', 'read', 'notify', 'signals'];
let server;
let model;

before(async () => {
  model = await startFakeModel();
  server = await startServer({ ...pinnedClock(clock), APP_PASSWORD: PASSWORD, OLLAMA_URL: model.url, CAPTURE_TICK_MS: '150', CAPTURE_RETRY_BASE_MS: '100', TICK_MS: '3600000' });
});
after(async () => {
  await server?.stop();
  await model?.close();
});

const download = (headers = {}) => fetch(`${server.url}/api/export`, { headers });

test('the owner downloads a file that parses, names its day and holds the task just made and the thought it came from, linked', async () => {
  model.answer({ items: [{ kind: 'task', title: 'Renew the parking permit', detail: '', commitment: 'clear', priority: 'medium', duration_minutes: 30, deadline: null, category: 'personal', project: null, start: null, end: null, stated: ['title'] }] });
  const { data: captured } = await server.api('/capture', { method: 'POST', body: { text: 'I need to renew the parking permit', wait_ms: 5000 } });
  const capture = await waitFor(async () => {
    const c = (await server.api(`/captures/${captured.capture?.id ?? captured.id}`)).data;
    return c.status === 'processed' && c;
  }, { what: 'the thought to be sorted' });
  const res = await download({ 'x-auth-token': (await login()) });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  assert.equal(res.headers.get('content-disposition'), `attachment; filename="flow-export-${new Date(clock()).toISOString().slice(0, 10)}.json"`);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const file = await res.json();
  const task = file.tables.tasks.find((t) => t.title === 'Renew the parking permit');
  assert.ok(task, 'the task');
  const item = file.tables.capture_items.find((i) => i.entity_id === task.id);
  assert.equal(item?.capture_id, capture.id, 'the item that made it');
  assert.equal(file.tables.captures.find((c) => c.id === capture.id).text, 'I need to renew the parking permit');
  await quiet(server);
});

let session;
async function login() {
  session ??= (await server.api('/auth/login', { method: 'POST', body: { password: PASSWORD }, auth: false })).data.token;
  return session;
}

test('a token of each scope is refused; nobody is refused', async () => {
  const { data: made } = await server.api('/tokens', { method: 'POST', body: { name: 'Every scope', scopes: SCOPES } });
  assert.equal((await download({ Authorization: `Bearer ${made.token}` })).status, 403);
  for (const scope of SCOPES) {
    const { data: one } = await server.api('/tokens', { method: 'POST', body: { name: `Only ${scope}`, scopes: [scope] } });
    assert.equal((await download({ Authorization: `Bearer ${one.token}` })).status, 403, scope);
  }
  assert.equal((await download()).status, 401);
});

test('a page of another site cannot read it: the reply names no origin it may be read from', async () => {
  const res = await download({ 'x-auth-token': await login(), Origin: 'https://elsewhere.example' });
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('two requests give two equal files but for the time', async () => {
  const a = await (await download({ 'x-auth-token': await login() })).json();
  const b = await (await download({ 'x-auth-token': await login() })).json();
  // Signing in writes a session, which is not in the file: the two are equal but for exported_at.
  assert.deepEqual({ ...a, exported_at: 0 }, { ...b, exported_at: 0 });
});
