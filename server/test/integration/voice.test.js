// Integration: the voice front door end to end on a real server with no AI model running. Signs
// in, creates a token, speaks through it with the Home Assistant check script, and revokes it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { startServer } from './helpers.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

let clock = runningFrom(MONDAY_9);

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
  clock = runningFrom(MONDAY_9);
  server = await startServer({ ...pinnedClock(MONDAY_9), APP_PASSWORD: 'voice-it-secret', OLLAMA_URL: 'http://127.0.0.1:9' });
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
  const own = await startServer({ ...pinnedClock(MONDAY_9), APP_PASSWORD: 'voice-it-morning', OLLAMA_URL: 'http://127.0.0.1:9' });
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
    const midnight = new Date(clock()).setUTCHours(24, 0, 0, 0);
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
  const own = await startServer({ ...pinnedClock(MONDAY_9), APP_PASSWORD: 'voice-it-now', OLLAMA_URL: 'http://127.0.0.1:9' });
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

test('reset by voice, hear what moved, undo by voice', async () => {
  const own = await startServer({ ...pinnedClock(MONDAY_9), APP_PASSWORD: 'voice-it-reset', OLLAMA_URL: 'http://127.0.0.1:9' });
  try {
    const all = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }]));
    await own.api('/settings', { method: 'PUT', body: { workHours: all } });
    for (const t of (await own.api('/tasks')).data) await own.api(`/tasks/${t.id}`, { method: 'DELETE' });
    // Behind a gap: the task planned first is gone, the next waits where it was.
    const { data: first } = await own.api('/tasks', { method: 'POST', body: { title: 'Call the bank', duration_minutes: 60, priority: 'high' } });
    const { data: second } = await own.api('/tasks', { method: 'POST', body: { title: 'Write report', duration_minutes: 45 } });
    await own.api(`/tasks/${first.task.id}`, { method: 'DELETE' });
    const before = (await own.api('/schedule')).data.blocks.filter((b) => b.end_ts > clock());
    const { data: token } = await own.api('/tokens', { method: 'POST', body: { name: 'Speaker', scopes: ['say'] } });
    const speak = (text) => own.api('/say', { method: 'POST', auth: false, headers: { Authorization: `Bearer ${token.token}` }, body: { text, source: 'home_assistant' } });
    const reset = await speak('Reset my day');
    assert.equal(reset.status, 200);
    if (reset.data.results[0].action === 'none') return; // the last minutes of the day: nothing is left to plan
    assert.match(reset.data.spoken, /^I planned the rest of today again from .*Next: ‘Write report’ .*Say ‘undo that’ to go back\.$/);
    const moved = (await own.api('/schedule')).data.blocks.find((b) => b.task_id === second.task.id);
    assert.ok(moved.start_ts < before.find((b) => b.task_id === second.task.id).start_ts, 'the gap is closed');
    const back = await speak('Undo that');
    assert.equal(back.status, 200);
    assert.match(back.data.spoken, /^Took back: Planned the rest of today again from /);
    const line = (await own.api('/journal?limit=5')).data.entries;
    assert.deepEqual(line.slice(0, 2).map((e) => [e.verb, e.actor]), [['journal.undo', `integration:${token.id}`], ['day.reset', `integration:${token.id}`]]);
  } finally {
    await own.stop();
  }
});

test('a note said while working, then "where was I on docker": its last sentence comes back (8a, the specification\'s example)', async () => {
  const own = await startServer({ ...pinnedClock(MONDAY_9), APP_PASSWORD: 'voice-it-notes', OLLAMA_URL: 'http://127.0.0.1:9' });
  try {
    const { data: project } = await own.api('/projects', { method: 'POST', body: { name: 'Docker' } });
    const { data: made } = await own.api('/tasks', { method: 'POST', body: { title: 'Containers', project_id: project.id, duration_minutes: 60 } });
    const { data: token } = await own.api('/tokens', { method: 'POST', body: { name: 'Speaker', scopes: ['say'] } });
    const say = (text) => own.api('/say', { method: 'POST', body: { text, source: 'home_assistant' }, auth: false, headers: { Authorization: `Bearer ${token.token}` } });
    assert.equal((await own.api('/focus/start', { method: 'POST', body: { task_id: made.task.id } })).status, 201);
    const kept = await say('Checkpoint: got the containers building. Next time I need to check the reverse proxy configuration.');
    assert.deepEqual([kept.status, kept.data.spoken], [200, 'Kept for ‘Docker’.']);
    assert.equal((await say('stop focus')).status, 200);
    const back = await say('where was I on docker');
    assert.equal(back.status, 200);
    assert.match(back.data.spoken, /^Last time, today at \d{1,2}(:\d\d)? [AP]M: Next time I need to check the reverse proxy configuration$/);
  } finally {
    await own.stop();
  }
});

test('wait, ask, release, in three sentences (8b): the assertions hold at any hour, no block required', async () => {
  const own = await startServer({ ...pinnedClock(MONDAY_9), APP_PASSWORD: 'voice-it-waits', OLLAMA_URL: 'http://127.0.0.1:9' });
  try {
    const { data: made } = await own.api('/tasks', { method: 'POST', body: { title: 'Contract review', duration_minutes: 60 } });
    const { data: token } = await own.api('/tokens', { method: 'POST', body: { name: 'Speaker', scopes: ['say'] } });
    const say = (text) => own.api('/say', { method: 'POST', body: { text, source: 'home_assistant' }, auth: false, headers: { Authorization: `Bearer ${token.token}` } });
    const wait = await say("I'm waiting on Legal for the contract review, ask me tomorrow");
    assert.equal(wait.status, 200);
    assert.match(wait.data.spoken, /^‘Contract review’ waits on Legal\. I'll ask tomorrow\.$/);
    const asked = await say('what am I waiting on');
    assert.equal(asked.data.spoken, '1 thing waits: ‘Contract review’ on Legal.');
    const task = (await own.api('/tasks')).data.find((t) => t.id === made.task.id);
    assert.deepEqual([task.waiting.on, task.not_planned?.reason], ['Legal', 'waiting']);
    const back = await say('the contract review is back');
    assert.equal(back.data.spoken, '‘Contract review’ no longer waits.');
    const after = (await own.api('/tasks')).data.find((t) => t.id === made.task.id);
    assert.deepEqual([after.waiting_on, after.waiting ?? null, after.not_planned ?? null], [null, null, null], "waiting is present only with a wait");
    assert.equal((await say('what am I waiting on')).data.spoken, 'Nothing is waiting.');
  } finally {
    await own.stop();
  }
});
