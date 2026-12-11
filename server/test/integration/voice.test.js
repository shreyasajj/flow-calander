// Integration: the voice front door end to end on a real server with no AI model running. Signs
// in, creates a token, speaks through it with the Home Assistant check script, and revokes it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { startServer } from './helpers.js';

const serverDir = path.resolve(import.meta.dirname, '../..');
let server;
after(() => server?.stop());

const runCheck = (url, token) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['scripts/ha-check.mjs'], { cwd: serverDir, env: { FLOW_URL: url, FLOW_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.on('exit', (code) => resolve({ code, stdout }));
});

test('sign in, create a token, speak through it, be refused outside its scope, revoke it', async () => {
  // No model anywhere: a thought must still be saved and said to be saved.
  server = await startServer({ APP_PASSWORD: 'voice-it-secret', OLLAMA_URL: 'http://127.0.0.1:9' });
  const login = await server.api('/auth/login', { method: 'POST', body: { password: 'voice-it-secret' }, auth: false });
  assert.equal(login.status, 200);
  const session = { 'x-auth-token': login.data.token };
  const created = await server.api('/tokens', { method: 'POST', body: { name: 'Home Assistant', scopes: ['say', 'read', 'signals', 'notify'] }, auth: false, headers: session });
  assert.equal(created.status, 200);

  const run = await runCheck(server.url, created.data.token);
  assert.equal(run.code, 0, run.stdout);
  assert.match(run.stdout, /^ok +3 .*Saved/m);

  const captures = (await server.api('/captures', { auth: false, headers: session })).data.captures;
  assert.equal(captures.filter((c) => c.text === 'Home Assistant check: remember to water the plants').length, 1);

  assert.equal((await server.api(`/tokens/${created.data.id}`, { method: 'DELETE', auth: false, headers: session })).status, 200);
  const revoked = await runCheck(server.url, created.data.token);
  assert.equal(revoked.code, 1);
  assert.match(revoked.stdout, /^FAILED +1 .*401/m);
});

test('good morning by voice: the day starts and the reply is today\'s plan', async () => {
  const own = await startServer({ APP_PASSWORD: 'voice-it-morning', OLLAMA_URL: 'http://127.0.0.1:9' });
  try {
    const all = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }]));
    await own.api('/settings', { method: 'PUT', body: { workHours: all } });
    assert.equal((await own.api('/profile', { method: 'PUT', body: { values: { day_shape: true } } })).status, 200);
    // Only this task, so that the reply names it whatever the hour (the sample tasks would come first).
    for (const t of (await own.api('/tasks')).data) await own.api(`/tasks/${t.id}`, { method: 'DELETE' });
    const { data: created } = await own.api('/tasks', { method: 'POST', body: { title: 'Inbox zero', duration_minutes: 30 } });
    const { data: token } = await own.api('/tokens', { method: 'POST', body: { name: 'Speaker', scopes: ['say'] } });
    const { data: planned } = await own.api('/schedule');
    const morning = await own.api('/say', { method: 'POST', auth: false, headers: { Authorization: `Bearer ${token.token}` }, body: { text: 'Good morning!' } });
    assert.equal(morning.status, 200);
    // The reply is today's plan: the task when it is planned before midnight (the server's zone,
    // UTC), else that nothing more is planned today (late in the evening it waits for the morning).
    const midnight = new Date(Date.now()).setUTCHours(24, 0, 0, 0);
    const today = (await own.api('/schedule')).data.blocks.some((b) => b.task_id === created.task.id && b.start_ts < midnight);
    assert.match(morning.data.spoken, today ? /^Good morning\. Your day started at .*Inbox zero/ : /^Good morning\. Your day started at .*Nothing else is planned for today\./);
    const items = morning.data.results[1].items;
    assert.equal(items.some((i) => i.id === created.task.id), today);
    const { data: day } = await own.api('/day?count=1');
    assert.equal(day.days[0].start_source, 'voice');
    // Nothing of the plan made a moment ago began before now: the start keeps it.
    assert.equal(morning.data.schedule_changes.plan_id, planned.planId);
  } finally {
    await own.stop();
  }
});

test('ask what to do now by voice and hear the planned task', async () => {
  const own = await startServer({ APP_PASSWORD: 'voice-it-now', OLLAMA_URL: 'http://127.0.0.1:9' });
  try {
    const all = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }]));
    await own.api('/settings', { method: 'PUT', body: { workHours: all } });
    for (const t of (await own.api('/tasks')).data) await own.api(`/tasks/${t.id}`, { method: 'DELETE' });
    const { data: created } = await own.api('/tasks', { method: 'POST', body: { title: 'Write report', duration_minutes: 60 } });
    const { data: token } = await own.api('/tokens', { method: 'POST', body: { name: 'Speaker', scopes: ['say'] } });
    const asked = await own.api('/say', { method: 'POST', auth: false, headers: { Authorization: `Bearer ${token.token}` }, body: { text: 'What should I do now?' } });
    assert.equal(asked.status, 200);
    assert.match(asked.data.spoken, /^Start ‘Write report’ now\./);
    assert.deepEqual(asked.data.results[0].items.map((i) => [i.type, i.id]), [['task', created.task.id]]);
  } finally {
    await own.stop();
  }
});
