// Component: the Home Assistant check script, run against a real server with a fake Ollama. The
// script sends exactly what the rest_command in docs/HOME_ASSISTANT.md sends.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { startServer, clearSeed } from '../support/server.js';
import { startFake, fakeHomeAssistant } from '../support/fakes.js';

const serverDir = path.resolve(import.meta.dirname, '../..');
const THOUGHT = 'Home Assistant check: remember to water the plants';
let server;
let ollama;

/** Run scripts/ha-check.mjs. → { code, stdout, stderr } */
function runCheck(url, token, extraEnv = {}) {
  return new Promise((resolve) => {
    const env = Object.fromEntries(Object.entries({ FLOW_URL: url, FLOW_TOKEN: token, ...extraEnv }).filter(([, v]) => v !== undefined));
    const child = spawn(process.execPath, ['scripts/ha-check.mjs'], {
      cwd: serverDir, env, stdio: ['ignore', 'pipe', 'pipe'],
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

test('the second part, against Flow: a notify token reaches the one route, for what was sent, and the relay is not marked as seen', async () => {
  const say = await createToken(['say']);
  const notify = await createToken(['notify']);
  const relay = await runCheck(server.url, undefined, { FLOW_NOTIFY_TOKEN: notify, FLOW_TOKEN: undefined });
  assert.equal(relay.code, 0, relay.stdout + relay.stderr);
  assert.equal(relay.stdout.split('\n').filter((l) => /^ok\b/.test(l)).length, 4);
  const both = await runCheck(server.url, say, { FLOW_NOTIFY_TOKEN: notify, HA_CHECK_TEXT: 'Home Assistant check: a second thought to keep' });
  assert.equal(both.code, 0, both.stdout + both.stderr);
  assert.equal(both.stdout.split('\n').filter((l) => /^ok\b/.test(l)).length, 8 + 5, 'the voice steps, then five');
  assert.match(both.stdout, /a say token cannot answer a nudge: 403/);
  assert.equal((await server.api('/nudges/channel')).data.home_assistant.relay_ok_at, null, 'only the button pressed on the phone proves the relay');
  assert.match(both.stdout, /an action with no nudge in it is refused: 400/);
  for (const secret of [say, notify]) assert.ok(!both.stdout.includes(secret) && !both.stderr.includes(secret));
  const wrong = await runCheck(server.url, undefined, { FLOW_NOTIFY_TOKEN: say, FLOW_TOKEN: undefined });
  assert.equal(wrong.code, 1, 'a say token given as the notify token fails');
});

test('the fourth part, against Flow: a signals token, every key and value sent as dry, a time in seconds refused, status out of reach; it stores nothing (Phase 12b)', async () => {
  const signals = await createToken(['signals']);
  const run4 = await runCheck(server.url, undefined, { FLOW_SIGNALS_TOKEN: signals, FLOW_TOKEN: undefined });
  assert.equal(run4.code, 0, run4.stdout + run4.stderr);
  const steps = run4.stdout.split('\n').filter((l) => /^(ok|FAILED)\b/.test(l));
  assert.equal(steps.length, 12, run4.stdout);
  assert.ok(steps.every((l) => l.startsWith('ok')), run4.stdout);
  assert.match(run4.stdout, /presence\.home home: 200/);
  assert.match(run4.stdout, /a time in seconds is refused: 400 \(milliseconds expected\)/);
  assert.match(run4.stdout, /status is out of reach of a signals token: 403/);
  assert.match(run4.stdout, /nothing was stored/i);
  assert.ok(!run4.stdout.includes(signals) && !run4.stderr.includes(signals));
  assert.deepEqual((await server.api('/signals')).data, { readings: [] }, 'it stored nothing');
  // A token without the scope fails the part.
  const wrong = await runCheck(server.url, undefined, { FLOW_SIGNALS_TOKEN: await createToken(['read']), FLOW_TOKEN: undefined });
  assert.equal(wrong.code, 1);
});

test('the third part, against a fake Home Assistant: what it answered, and what the owner should see; the fake proves the script, not Home Assistant', async () => {
  const HA_TOKEN = 'eyJ.ha-check.fake-token';
  const ha = await fakeHomeAssistant({ token: HA_TOKEN });
  try {
    // By default no wrong token is sent (review L8): one request with the token, and it says how to opt in.
    const plain = await runCheck(undefined, undefined, { HA_URL: ha.url, HA_TOKEN, HA_SERVICE: 'mobile_app_pixel_9' });
    assert.equal(plain.code, 0, plain.stdout + plain.stderr);
    assert.match(plain.stdout, /ok +1 the token is good: Home Assistant answered 200 \(ok\) \(no wrong token sent: HA_CHECK_WRONG_TOKEN=1 sends one\)/);
    assert.doesNotMatch(plain.stdout, /deliberately wrong token/);
    assert.equal(ha.calls.filter((c) => c.headers.authorization !== `Bearer ${HA_TOKEN}`).length, 0, 'no wrong token reached Home Assistant');
    const run3 = await runCheck(undefined, undefined, { HA_URL: ha.url, HA_TOKEN, HA_SERVICE: 'mobile_app_pixel_9', HA_SPEAKER: 'assist_satellite.kitchen', HA_CHECK_WRONG_TOKEN: '1' });
    assert.equal(run3.code, 0, run3.stdout + run3.stderr);
    assert.match(run3.stdout, /sends real notifications to your phone/);
    // Said before the steps run: the wrong token, and what Home Assistant may do about it.
    const warned = run3.stdout.indexOf('deliberately wrong token');
    assert.ok(warned > 0 && warned < run3.stdout.indexOf('ok     1'), run3.stdout);
    assert.match(run3.stdout, /ip_ban_enabled and login_attempts_threshold: 1/);
    const steps = run3.stdout.split('\n').filter((l) => /^(ok|FAILED)\b/.test(l));
    assert.equal(steps.length, 9);
    assert.match(steps[0], /answered 200 \(ok\); with one character changed: 401 \(refused\)/);
    assert.match(steps[3], /answered 400 \(no_service\)/);
    assert.equal(run3.stdout.split('\n').filter((l) => l.includes('You should now see:')).length, 6);
    assert.ok(!run3.stdout.includes(HA_TOKEN) && !run3.stderr.includes(HA_TOKEN));
    assert.deepEqual(ha.clears, ['flow-check', 'flow-check']);
    assert.deepEqual(ha.spoken, [{ entity_id: 'assist_satellite.kitchen', message: 'Flow check.' }], 'only the run with a speaker speaks');
    assert.ok(ha.notifications.some((n) => n.data.actions?.[0]?.action === 'FLOW_TEST_OK'));
    const missing = await runCheck(undefined, undefined, { HA_URL: ha.url, HA_TOKEN, HA_SERVICE: 'mobile_app_gone' });
    assert.equal(missing.code, 1);
    assert.match(missing.stdout, /FAILED +2 the phone is among the services/);
  } finally {
    await ha.stop();
  }
});

test('with nothing configured it says how to run it', async () => {
  const none = await runCheck(undefined, undefined, {});
  assert.equal(none.code, 2);
  assert.match(none.stderr, /HA_URL=/);
});
