// Component: the Home Assistant check script, run against a real server with a fake Ollama. The
// script sends exactly what the rest_command in docs/HOME_ASSISTANT.md sends.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { startServer, clearSeed } from '../support/server.js';
import { startFake } from '../support/fakes.js';

const serverDir = path.resolve(import.meta.dirname, '../..');
const THOUGHT = 'Home Assistant check: remember to water the plants';
let server;
let ollama;

/** Run scripts/ha-check.mjs. → { code, stdout, stderr } */
function runCheck(url, token, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['scripts/ha-check.mjs'], {
      cwd: serverDir, env: { FLOW_URL: url, FLOW_TOKEN: token, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}
const createToken = async (scopes) => (await server.api('/tokens', { method: 'POST', body: { name: 'Home Assistant', scopes } })).data.token;

before(async () => {
  ollama = await startFake({
    'POST /api/chat': { json: { message: { role: 'assistant', content: JSON.stringify({ items: [{
      kind: 'task', title: 'Water the plants', detail: '', commitment: 'clear', priority: 'medium', duration_minutes: 15, deadline: null,
      category: 'personal', project: null, start: null, end: null, stated: ['title'],
    }] }) } } },
  });
  server = await startServer({ APP_PASSWORD: 'ha-check-password', CAPTURE_TICK_MS: '150' });
  await clearSeed(server);
  await server.api('/settings', { method: 'PUT', body: { ollama: { url: ollama.url, model: 'test-model' } } });
});
after(async () => {
  await server?.stop();
  await ollama?.stop();
});

let run;
let token;

test('the Home Assistant check passes against this server', async () => {
  token = await createToken(['say', 'read', 'signals', 'notify']);
  run = await runCheck(server.url, token);
  assert.equal(run.code, 0, run.stdout + run.stderr);
  const steps = run.stdout.split('\n').filter((l) => /^(ok|FAILED)\b/.test(l));
  assert.equal(steps.length, 8);
  assert.ok(steps.every((l) => l.startsWith('ok')), run.stdout);
  assert.match(run.stdout, /delete it from the inbox/i);
});

test('a retry with the same key creates one task', async () => {
  const tasks = (await server.api('/tasks')).data.filter((t) => t.title === 'Water the plants');
  assert.equal(tasks.length, 1);
  const captures = (await server.api('/captures?limit=200')).data.captures.filter((c) => c.text === THOUGHT);
  assert.equal(captures.length, 1);
  assert.match(run.stdout, new RegExp(captures[0].id), 'the script names the capture it created');
  assert.equal(ollama.calls.length, 1, 'the thought was interpreted once');
});

test('the check never prints the token', () => {
  assert.ok(!run.stdout.includes(token));
  assert.ok(!run.stderr.includes(token));
  assert.ok(!run.stdout.includes(token.slice(5, 20)));
});

test('the check fails loudly with a token that lacks the say scope', async () => {
  const reader = await createToken(['read']);
  const failed = await runCheck(server.url, reader);
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /^FAILED +1 .*403/m);
  assert.ok(!failed.stdout.includes(reader) && !failed.stderr.includes(reader));
});

test('the check explains how to run it when it is not configured', async () => {
  const missing = await runCheck('', '');
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /FLOW_URL=.* FLOW_TOKEN=/);
});

test('a server that cannot be reached is reported, not thrown', async () => {
  const unreachable = await runCheck('http://127.0.0.1:9', token);
  assert.equal(unreachable.code, 1);
  assert.match(unreachable.stdout, /^FAILED +1 .*no answer/m);
  assert.ok(!unreachable.stdout.includes(token) && !unreachable.stderr.includes(token));
});
