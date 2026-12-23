// Component: POST /api/say on a real server with a fake Ollama. Known commands are answered from
// the calendar without the model; anything else is captured exactly as through /api/capture.
// What is said back is true: nothing is reported saved or done that was not committed.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, waitFor } from '../support/server.js';
import { startFake } from '../support/fakes.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const PASSWORD = 'say-test-password';
const CAPTURE_ENV = { CAPTURE_TICK_MS: '150', CAPTURE_RETRY_BASE_MS: '100', CAPTURE_LLM_TIMEOUT_MS: '2000' };
const MIN = 60 * 1000;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-say-'));
let server;
let ollama;
/** Every sentence sent in this file: none may reach the log. */
const said = [];

const full = (over) => ({
  kind: 'task', title: '', detail: '', commitment: 'clear', priority: 'medium', duration_minutes: 30, deadline: null,
  category: 'work', project: null, start: null, end: null, stated: ['title'], ...over,
});
const items = (...list) => ({ json: { message: { role: 'assistant', content: JSON.stringify({ items: list.map(full) }) } } });

/** POST /api/say as the signed-in harness, or with `headers` and no session. */
function sayIt(body, { headers, auth = true } = {}) {
  if (typeof body?.text === 'string') said.push(body.text);
  return server.api('/say', { method: 'POST', body, headers, auth });
}
const tasksTitled = async (title) => (await server.api('/tasks')).data.filter((t) => t.title === title);
const readDb = (fn) => {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try { return fn(db); } finally { db.close(); }
};
const revisionNow = async () => (await server.api('/revision')).data.revision;
/**
 * Before a test counts the revision: thoughts of earlier tests that the model failed on are retried
 * in the background for as long as the server runs, and each attempt moves the revision. They are
 * deleted, and the revision is waited on until it holds still for two capture ticks (an attempt
 * already running ends).
 */
async function quietInbox() {
  for (const c of (await server.api('/captures?limit=200')).data.captures) {
    if (c.status !== 'processed') await server.api(`/captures/${c.id}`, { method: 'DELETE' });
  }
  await waitFor(async () => {
    const rev = await revisionNow();
    await new Promise((resolve) => setTimeout(resolve, 2 * Number(CAPTURE_ENV.CAPTURE_TICK_MS)));
    return rev === await revisionNow();
  }, { what: 'the revision to hold still' });
}
async function token(scopes) {
  const { data } = await server.api('/tokens', { method: 'POST', body: { name: `Token ${scopes.join(' ')}`, scopes } });
  return data;
}

before(async () => {
  ollama = await startFake();
  server = await startServer({ ...pinnedClock(clock), ...CAPTURE_ENV, APP_PASSWORD: PASSWORD }, { dataDir });
  await clearSeed(server);
  await server.api('/settings', { method: 'PUT', body: { ollama: { url: ollama.url, model: 'test-model' } } });
});
after(async () => {
  await server?.stop();
  await ollama?.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => ollama.reset());

describe('thoughts', () => {
  test('S-20 by voice: a task that cannot fit before its deadline is said so', async () => {
    // Four hours of work due in ninety minutes: wherever it goes, it ends after its deadline.
    const due = new Date(clock() + 90 * 60 * 1000).toISOString().slice(0, 16);
    ollama.on('POST /api/chat', items({ title: 'Write the grant report', duration_minutes: 240, deadline: due, stated: ['title', 'deadline', 'duration_minutes'] }));
    const { data } = await sayIt({ text: 'write the grant report, four hours, due in ninety minutes', source: 'voice', wait_ms: 3000 });
    assert.equal(data.capture.status, 'processed');
    assert.equal(data.spoken, "Saved. I added 1 task. Write the grant report doesn't fit before its deadline.");
    const schedule = (await server.api('/schedule')).data;
    assert.equal(data.schedule_changes.plan_id, schedule.planId, 'the plan the reply describes is the current one');
    const [task] = await tasksTitled('Write the grant report');
    assert.ok(schedule.health[task.id].missesDeadline);
    assert.ok(data.schedule_changes.issues.every((i) => i.task_id === task.id), 'only its own issues');
  });

  test('a task said for a paused project is said not to be planned (review H2)', async () => {
    const { data: p } = await server.api('/projects', { method: 'POST', body: { name: 'Attic' } });
    await server.api(`/projects/${p.id}`, { method: 'PATCH', body: { status: 'paused' } });
    ollama.on('POST /api/chat', items({ title: 'Sort the boxes', project: 'Attic' }));
    const { data } = await sayIt({ text: 'sort the boxes for the attic', source: 'voice', wait_ms: 3000 });
    assert.equal(data.spoken, 'Saved. I added 1 task. ‘Attic’ is paused: Sort the boxes is not planned.');
    for (const t of await tasksTitled('Sort the boxes')) await server.api(`/tasks/${t.id}`, { method: 'DELETE' });
    await server.api(`/projects/${p.id}`, { method: 'DELETE' });
  });

  test('a thought spoken through /say becomes a task, as through /capture', async () => {
    ollama.on('POST /api/chat', items({ title: 'Book the dentist' }));
    const { status, data } = await sayIt({ text: 'I need to book the dentist', source: 'home_assistant', wait_ms: 3000 });
    assert.equal(status, 201);
    assert.equal(data.ok, true);
    assert.equal(data.spoken, 'Saved. I added 1 task.');
    assert.equal(data.capture.status, 'processed');
    assert.deepEqual(data.results.map((r) => [r.type, r.action, r.title]), [['task', 'created', 'Book the dentist']]);
    assert.equal((await tasksTitled('Book the dentist')).length, 1);
    assert.equal(ollama.calls.length, 1);
  });

  test('five things in one sentence become five items in one request', async () => {
    ollama.on('POST /api/chat', items(
      { title: 'Clean the kitchen', category: 'personal' },
      { title: 'Finish the work assignment', duration_minutes: 90 },
      { kind: 'idea', title: 'Local AI system connected to Home Assistant', commitment: 'tentative' },
      { title: 'Upgrade the server', commitment: 'tentative' },
      { title: 'Order an Ethernet cable', category: 'personal' },
    ));
    const { status, data } = await sayIt({
      text: 'I need to clean the kitchen later, finish the work assignment, I have been thinking about a local AI system for Home Assistant, maybe upgrade the server, and remind me to order an Ethernet cable.',
      source: 'home_assistant', wait_ms: 3000,
    });
    assert.equal(status, 201);
    assert.equal(data.results.length, 5);
    assert.equal(data.follow_up, null);
    assert.equal(data.spoken, 'Saved. I added 3 tasks and kept 2 ideas in your inbox.');
    assert.equal(ollama.calls.length, 1, 'one request to the model');
  });

  test('the same key twice creates one task', async () => {
    ollama.on('POST /api/chat', items({ title: 'Water the plants' }));
    const headers = { 'Idempotency-Key': 'ha-context-123' };
    const first = await sayIt({ text: 'remind me to water the plants', wait_ms: 3000 }, { headers });
    const second = await sayIt({ text: 'remind me to water the plants', wait_ms: 3000 }, { headers });
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(first.data.capture.duplicate, false);
    assert.equal(second.data.capture.duplicate, true);
    assert.equal(second.data.capture.id, first.data.capture.id);
    assert.equal((await tasksTitled('Water the plants')).length, 1);
    assert.equal(ollama.calls.length, 1);
  });
  test('a key reused with other words never loses them', async () => {
    const headers = { 'Idempotency-Key': 'ha-constant' };
    const question = await sayIt({ text: "what's next" }, { headers });
    assert.equal(question.data.results[0].type, 'answer');
    ollama.on('POST /api/chat', items({ title: 'Buy bin bags' }));
    const thought = await sayIt({ text: 'remind me to buy bin bags', wait_ms: 3000 }, { headers });
    assert.equal(thought.status, 201);
    assert.equal(thought.data.capture.duplicate, false);
    assert.equal(thought.data.spoken, 'Saved. I added 1 task.');
    assert.equal((await tasksTitled('Buy bin bags')).length, 1);
    const again = await sayIt({ text: 'what comes next' }, { headers });
    assert.equal(again.status, 200);
    assert.equal(again.data.results[0].type, 'answer', 'a question after a thought with the same key is answered');
    assert.ok((await server.api('/captures?limit=200')).data.captures.some((c) => c.text === 'remind me to buy bin bags'));
  });

  test('a key rendered empty or as "None" is no key', async () => {
    for (const key of ['', 'None']) {
      const text = `a thought sent with the key ${JSON.stringify(key)}`;
      const res = await sayIt({ text, wait_ms: 0 }, { headers: { 'Idempotency-Key': key } });
      assert.equal(res.status, 201, JSON.stringify(key));
      assert.match(res.data.spoken, /^Saved/);
      assert.ok((await server.api('/captures?limit=200')).data.captures.some((c) => c.text === text));
    }
  });
});

describe('commands', () => {
  test('"what\'s my plan today" is answered from the calendar without asking the model', async () => {
    const now = clock();
    const { data: created } = await server.api('/events', { method: 'POST', body: { title: 'Call with the landlord', start_ts: now - 5 * MIN, end_ts: now + 5 * MIN } });
    const { status, data } = await sayIt({ text: "Flow, what's my plan today?", source: 'home_assistant' });
    assert.equal(status, 200);
    assert.match(data.spoken, /^Right now: Call with the landlord, until /);
    assert.equal(data.results[0].type, 'answer');
    assert.ok(data.results[0].items.some((i) => i.type === 'event' && i.id === created.event.id));
    assert.deepEqual(data.capture, { id: data.capture.id, status: 'processed', duplicate: false });
    assert.equal(modelAsked("I'm awake"), false, 'the model was not asked');
    const inbox = (await server.api('/captures?limit=200')).data;
    assert.equal(inbox.captures.some((c) => c.id === data.capture.id), false, 'not in the inbox');
    const commands = (await server.api('/captures?kind=command')).data.captures;
    assert.ok(commands.some((c) => c.id === data.capture.id && c.status === 'processed'));
    await server.api(`/events/${created.event.id}`, { method: 'DELETE' });
  });

  test('asking for the plan does not change it', async () => {
    await server.api('/tasks', { method: 'POST', body: { title: 'Asked about', duration_minutes: 30 } });
    const before = (await server.api('/schedule')).data;
    for (const text of ["what's my plan today", "what's next"]) assert.equal((await sayIt({ text })).status, 200);
    assert.deepEqual((await server.api('/schedule')).data, before);
    const asked = (await tasksTitled('Asked about'))[0];
    await server.api(`/tasks/${asked.id}`, { method: 'DELETE' });
  });

  test('with the AI down, the plan is still answered and a new thought is reported as saved, not sorted', async () => {
    ollama.on('POST /api/chat', { status: 500, body: 'model crashed' });
    const before = (await server.api('/tasks')).data.length;
    const next = await sayIt({ text: "what's next" });
    assert.equal(next.status, 200);
    assert.equal(next.data.ok, true);
    assert.match(next.data.spoken, /^(Right now|Next is|Nothing is planned)/);
    const thought = await sayIt({ text: 'remember to call the bank', wait_ms: 2000 });
    assert.equal(thought.status, 201);
    assert.equal(thought.data.spoken, "Saved. The AI is unavailable right now, so I'll sort it out when it's back.");
    assert.equal(thought.data.capture.status, 'pending');
    assert.equal(thought.data.warnings.length, 1);
    assert.equal((await server.api('/tasks')).data.length, before, 'no task was made');
    assert.equal((await server.api(`/captures/${thought.data.capture.id}`)).data.text, 'remember to call the bank', 'the words are kept');
    await server.api(`/captures/${thought.data.capture.id}`, { method: 'DELETE' });
  });
  test('a thought cut off after "my plan for today" is kept as a thought', async () => {
    const res = await sayIt({ text: 'my plan for today', wait_ms: 0 });
    assert.equal(res.status, 201);
    assert.match(res.data.spoken, /^Saved/);
    assert.ok((await server.api('/captures?limit=200')).data.captures.some((c) => c.id === res.data.capture.id), 'in the inbox');
  });

  test('answered questions are pruned after a week; thoughts are kept', async () => {
    const DAY = 24 * 60 * MIN;
    const old = clock() - 8 * DAY;
    const question = await sayIt({ text: 'what do i have next', captured_at: old });
    const recent = await sayIt({ text: 'what is up next', captured_at: clock() - DAY });
    const thought = await sayIt({ text: 'an old thought from last week', captured_at: old, wait_ms: 0 });
    assert.equal(question.status, 200);
    assert.equal(thought.status, 201);
    const kept = () => readDb((db) => db.prepare('SELECT id FROM captures WHERE id IN (?, ?, ?)')
      .all(question.data.capture.id, recent.data.capture.id, thought.data.capture.id).map((r) => r.id));
    await waitFor(() => !kept().includes(question.data.capture.id), { what: 'the old question to be pruned' });
    assert.deepEqual(kept().sort(), [recent.data.capture.id, thought.data.capture.id].sort());
  });
});

describe('questions (P5)', () => {
  const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const every = (start, end, enabled = true) => Object.fromEntries(WEEK.map((d) => [d, { enabled, start, end }]));
  /** Run `fn` with the whole day personal time and no work hours, so that tonight is never over; then put the hours back. */
  async function personalAllDay(fn) {
    const { data: settings } = await server.api('/settings');
    await server.api('/settings', { method: 'PUT', body: { workHours: every('09:00', '17:00', false), personalHours: every('00:00', '24:00') } });
    try { await fn(); } finally {
      await server.api('/settings', { method: 'PUT', body: { workHours: settings.workHours, personalHours: settings.personalHours } });
    }
  }

  test('"what should I do now" is answered from the plan without asking the model', async () => {
    const { status, data } = await sayIt({ text: 'What should I do now?' });
    assert.equal(status, 200);
    const today = (await server.api('/today')).data;
    assert.deepEqual([data.results[0].topic, data.results[0].data.next_action.kind], ['next_action', today.next_action.kind]);
    assert.equal(modelAsked('What should I do now?'), false, 'the model was not asked');
    const commands = (await server.api('/captures?kind=command')).data.captures;
    assert.ok(commands.some((c) => c.id === data.capture.id && c.status === 'processed'));
  });

  test('"can I take tonight off" with a hard deadline in the evening is a no that names it', async () => {
    await personalAllDay(async () => {
      // Whatever the hour: tonight is read first (with the whole day personal time it is never over:
      // it runs to the rollover), and the task can be worked only in its first half hour (it may not
      // start before tonight and is due half an hour in). The open tasks of the earlier tests wait
      // until after it, so none of them holds that half hour. (Asked with a deadline three hours
      // ahead, as before, the deadline fell before the evening whenever it was before 14:00, and
      // taking the evening off rightly cost nothing.)
      const grid = (t) => Math.ceil(t / (15 * MIN)) * 15 * MIN;
      const probe = (await sayIt({ text: 'is my evening free tonight' })).data;
      const tonight = probe.results[0].data.span;
      const start = grid(tonight.from);
      const minutes = Math.min(30, Math.floor((tonight.to - start) / (15 * MIN)) * 15);
      if (minutes < 15) {
        // In the last quarter hour before the rollover, tonight holds no time work could use.
        const { data } = await sayIt({ text: 'can I take tonight off' });
        assert.deepEqual([data.results[0].data.verdict, data.results[0].data.late], ['yes', []]);
        return;
      }
      const deadline = start + minutes * MIN;
      const others = (await server.api('/tasks')).data.filter((t) => t.status === 'todo' || t.status === 'in_progress');
      for (const t of others) await server.api(`/tasks/${t.id}`, { method: 'PATCH', body: { earliest_start_ts: deadline } });
      const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Tax return', category: 'personal', duration_minutes: minutes, earliest_start_ts: start, deadline_ts: deadline, deadline_kind: 'hard' } });
      try {
        const { status, data } = await sayIt({ text: 'can I take tonight off' });
        assert.equal(status, 200);
        assert.equal(data.results[0].topic, 'evening_off');
        assert.equal(data.results[0].data.verdict, 'no');
        assert.match(data.spoken, /^No\. ‘Tax return’ would miss .* by \d+ minutes\./);
        assert.match(data.spoken, /I have not changed anything\./);
      } finally {
        await server.api(`/tasks/${created.task.id}`, { method: 'DELETE' });
        for (const t of others) await server.api(`/tasks/${t.id}`, { method: 'PATCH', body: { earliest_start_ts: t.earliest_start_ts ?? null } });
      }
    });
  });

  test('"give me another hour" answers and changes nothing', async () => {
    await server.api('/tasks', { method: 'POST', body: { title: 'Another hour', duration_minutes: 60 } });
    const before = (await server.api('/schedule')).data;
    const { status, data } = await sayIt({ text: 'give me another hour' });
    assert.equal(status, 200);
    assert.deepEqual([data.results[0].topic, data.results[0].data.span.name, data.results[0].data.span.to - data.results[0].data.span.from], ['time_for', 'after_current', 60 * MIN]);
    assert.match(data.spoken, /I have not changed anything\./);
    assert.deepEqual((await server.api('/schedule')).data, before, 'plan id and blocks identical');
    await server.api(`/tasks/${(await tasksTitled('Another hour'))[0].id}`, { method: 'DELETE' });
  });

  test('"why" explains the recommendation that "what should I do now" just gave', async () => {
    const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Explained', duration_minutes: 60, deadline_ts: clock() + 26 * 60 * MIN, deadline_kind: 'hard' } });
    const what = (await sayIt({ text: 'what should I do now' })).data.results[0].data.next_action;
    const why = (await sayIt({ text: 'why that' })).data;
    assert.equal(why.results[0].topic, 'why');
    const { subject, reasons } = why.results[0].data;
    assert.deepEqual([subject.kind, subject.task_id ?? null, subject.title ?? null], [what.kind, what.task_id ?? null, what.title ?? null]);
    assert.deepEqual(reasons, what.reason);
    const alone = await sayIt({ text: 'why' });
    assert.deepEqual([alone.status, alone.data.spoken], [200, 'I have not said anything in the last 15 minutes.'], 'a lone "why" with nothing said: told so, never a thought (review L6)');
    await server.api(`/tasks/${created.task.id}`, { method: 'DELETE' });
  });

  test('am I free, what are my deadlines: answered, and nothing but the command is written', async () => {
    const before = (await server.api('/schedule')).data;
    for (const [text, topic] of [['am I free', 'freedom'], ['what are my deadlines', 'obligations'], ['do I have two hours', 'time_for']]) {
      const { status, data } = await sayIt({ text });
      assert.deepEqual([status, data.results[0].topic], [200, topic], text);
      assert.doesNotMatch(data.spoken, /%/);
    }
    assert.deepEqual((await server.api('/schedule')).data, before);
  });

  test('a question moves no revision; a thought captured does', async () => {
    const revision = revisionNow;
    await quietInbox();
    const rev = await revision();
    for (const text of ['am I free', 'what are my deadlines', 'do I have two hours', "what's my plan today", "what's next", 'why that', 'what should I do now']) {
      assert.equal((await sayIt({ text })).status, 200, text);
      assert.equal(await revision(), rev, `"${text}" moved the revision`);
    }
    ollama.on('POST /api/chat', items({ title: 'Buy stamps' }));
    assert.equal((await sayIt({ text: 'buy stamps' })).status, 201);
    assert.ok(await revision() > rev, 'a thought captured moves it');
    for (const t of await tasksTitled('Buy stamps')) await server.api(`/tasks/${t.id}`, { method: 'DELETE' });
  });
});

describe('refusals', () => {
  test('a refused sentence still has something to say', async () => {
    const empty = await sayIt({});
    assert.equal(empty.status, 400);
    assert.equal(empty.data.code, 'invalid_request');
    assert.equal(empty.data.fields.text, 'required');
    assert.equal(empty.data.spoken, "I didn't catch anything to save.");
    assert.equal((await sayIt({ text: 'x'.repeat(8001) })).data.spoken, 'That was too long to save in one go.');
    assert.equal((await sayIt({ text: 'hi', source: 'radio' })).data.spoken, "I couldn't save that.");
  });

  test('a body that is not JSON is refused without repeating it', async () => {
    const body = '{"text": "my secret diary entry';
    const res = await fetch(`${server.url}/api/say`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-auth-token': 'irrelevant' }, body });
    assert.equal(res.status, 400);
    const text = await res.text();
    assert.ok(!text.includes('secret diary'));
    assert.deepEqual(JSON.parse(text), { error: 'The request could not be read', code: 'invalid_request', spoken: "I couldn't understand that request." });
    await waitFor(() => /capture request failed: SyntaxError/.test(server.logs.join('')), { what: 'the failure to be logged' });
    assert.ok(!server.logs.join('').includes('secret diary'));
  });

  test('/say needs a sign-in or a say token', async () => {
    assert.equal((await sayIt({ text: 'nobody is here' }, { auth: false })).status, 401);
    const reader = await token(['read']);
    const refused = await sayIt({ text: 'a reader tries to speak' }, { auth: false, headers: { Authorization: `Bearer ${reader.token}` } });
    assert.equal(refused.status, 403);
    assert.equal(refused.data.spoken, 'This device is not allowed to do that in Flow.');
    const speaker = await token(['say']);
    const accepted = await sayIt({ text: 'a token speaks', wait_ms: 0 }, { auth: false, headers: { Authorization: `Bearer ${speaker.token}` } });
    assert.equal(accepted.status, 201);
    const answered = await sayIt({ text: 'what is next' }, { auth: false, headers: { Authorization: `Bearer ${speaker.token}` } });
    assert.equal(answered.status, 200);
    const rows = readDb((db) => db.prepare('SELECT id, token_id FROM captures WHERE id IN (?, ?)').all(accepted.data.capture.id, answered.data.capture.id));
    assert.deepEqual(rows.map((r) => r.token_id), [speaker.id, speaker.id]);
    const mine = (await server.api('/captures?limit=200')).data.captures.find((c) => c.text === 'I need to book the dentist');
    assert.equal(readDb((db) => db.prepare('SELECT token_id FROM captures WHERE id = ?').get(mine.id)).token_id, null, 'a signed-in person is not a token');
    assert.equal('token_id' in (await server.api(`/captures/${accepted.data.capture.id}`)).data, false);
  });

  test('a capture sent with a token records the token too', async () => {
    const capturer = await token(['capture']);
    const res = await server.api('/capture', { method: 'POST', body: { text: 'captured by a token', wait_ms: 0 }, auth: false, headers: { Authorization: `Bearer ${capturer.token}` } });
    said.push('captured by a token');
    assert.equal(res.status, 201);
    assert.equal(readDb((db) => db.prepare('SELECT token_id FROM captures WHERE id = ?').get(res.data.capture.id)).token_id, capturer.id);
  });
});

test('the server log never contains what was said', async () => {
  // A model that fails is logged by its reason, once per outage (Phase 10 E2), as is a request that cannot be read.
  ollama.reset();
  // The model's error quotes the sentence, as some do.
  ollama.on('POST /api/chat', (req) => ({ status: 500, body: `model failed while reading: ${req.json.messages[1].content}` }));
  const failing = await sayIt({ text: 'a thought the model fails on, said in private', wait_ms: 3000 });
  await waitFor(() => readDb((db) => db.prepare('SELECT last_error FROM captures WHERE id = ?').get(failing.data.capture.id)).last_error === 'model failed', { what: 'the model failure to be stored' });
  const logs = server.logs.join('');
  assert.match(logs, /captures wait: model failed; they are kept and tried later/);
  assert.match(logs, /capture request failed: SyntaxError/);
  assert.ok(said.length >= 10);
  for (const sentence of said) assert.ok(!logs.includes(sentence), `"${sentence.slice(0, 30)}" reached the log`);
});

/**
 * Whether the model was asked about `text`. A thought that failed in an earlier test is still retried
 * in the background (with backoff, for as long as the server runs), so the model may be called
 * during a test about something else: only a call that carries the sentence counts.
 */
const modelAsked = (text) => ollama.calls.some((c) => c.text.includes(text));

describe('the day starts (P4 Task 14)', () => {
  test('a thought that begins with good morning is kept as a thought', async () => {
    ollama.on('POST /api/chat', items({ kind: 'event', title: 'Call with Sam', start: null }));
    const res = await sayIt({ text: 'good morning call with Sam at nine', wait_ms: 0 });
    assert.equal(res.status, 201);
    assert.match(res.data.spoken, /^Saved/);
    assert.equal(readDb((db) => db.prepare('SELECT COUNT(*) AS n FROM day_state').get().n), 0, 'the day was not started');
    // Sorted before the next test counts the model's calls.
    await waitFor(async () => (await server.api(`/captures/${res.data.capture.id}`)).data.status === 'processed', { what: 'the thought to be sorted' });
  });

  test('"I\'m awake" through /say starts the day and replans it', async () => {
    // The plan below is made and then kept by the start's replan: not across a quarter hour, where
    // the planner's grid moves under it. Close to one, wait it out.
    const toQuarter = 15 * MIN - (clock() % (15 * MIN));
    if (toQuarter < 10_000) await new Promise((resolve) => setTimeout(resolve, toQuarter + 100));
    const { data: profile } = await server.api('/profile');
    assert.equal((await server.api('/profile', { method: 'PUT', body: { version: profile.version, values: { day_shape: true } } })).status, 200);
    const all = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }]));
    await server.api('/settings', { method: 'PUT', body: { workHours: all } });
    const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Morning pages', duration_minutes: 60 } });
    const { data: planned } = await server.api('/schedule');
    const { status, data } = await sayIt({ text: "I'm awake", source: 'home_assistant' });
    assert.equal(status, 200);
    assert.match(data.spoken, /^Good morning\. Your day started at \d{1,2}(:\d\d)? [AP]M\. /);
    assert.deepEqual(data.results.map((r) => [r.type, r.action]), [['day', 'started'], ['answer', 'found']]);
    const { data: day } = await server.api('/day?count=1');
    assert.deepEqual([day.days[0].day, day.days[0].start_source], [data.results[0].day, 'voice']);
    // The plan was made a moment ago: nothing of it began before now, so the start's replan is an
    // ordinary one and keeps it (a start that drops work is covered in the unit tests).
    const { data: schedule } = await server.api('/schedule');
    assert.deepEqual([data.schedule_changes.plan_id, schedule.planId], [planned.planId, planned.planId]);
    for (const b of schedule.blocks) assert.ok(b.start_ts >= clock() - 15 * MIN, 'nothing before the start');
    assert.equal(modelAsked("I'm awake"), false, 'the model was not asked');
    // Said again: when the day started, and nothing written.
    await quietInbox();
    const plans = readDb((db) => db.prepare('SELECT COUNT(*) AS n FROM plans').get().n);
    const rev = (await server.api('/revision')).data.revision;
    const again = await sayIt({ text: 'good morning' });
    assert.equal((await server.api('/revision')).data.revision, rev, 'said again, it moves no revision');
    assert.match(again.data.spoken, /^Your day started at /);
    assert.equal(again.data.results[0].action, 'already_started');
    assert.equal(readDb((db) => db.prepare('SELECT COUNT(*) AS n FROM plans').get().n), plans);
    await server.api(`/tasks/${created.task.id}`, { method: 'DELETE' });
  });

  test('with the model down the day still starts', async () => {
    const db = new Database(path.join(dataDir, 'flow.db'));
    db.prepare('DELETE FROM day_state').run();
    db.close();
    ollama.on('POST /api/chat', { status: 500, body: 'model crashed' });
    const { status, data } = await sayIt({ text: 'start my day' });
    assert.equal(status, 200);
    assert.equal(data.results[0].action, 'started');
    assert.equal(modelAsked('start my day'), false);
  });
});

describe('a note said (8a)', () => {
  test('a checkpoint sentence is stored before it is read: the words are in captures first, and the note names that row', async () => {
    const { data: project } = await server.api('/projects', { method: 'POST', body: { name: 'Homelab', status: 'idea' } });
    const text = 'checkpoint for homelab: the backup job runs, next step is the restore test';
    const { status, data } = await sayIt({ text, source: 'voice' });
    assert.equal(status, 200, JSON.stringify(data));
    assert.equal(data.spoken, 'Kept for ‘Homelab’.');
    const [capture, note] = readDb((db) => [
      db.prepare('SELECT rowid, id, kind, text, created_at FROM captures WHERE id = ?').get(data.capture.id),
      db.prepare('SELECT * FROM checkpoints WHERE capture_id = ?').get(data.capture.id),
    ]);
    assert.deepEqual([capture.kind, capture.text], ['command', text]);
    assert.ok(capture.created_at <= note.created_at, 'the sentence was kept first');
    assert.deepEqual([note.text, note.next, note.project_id, note.source], ['the backup job runs, next step is the restore test', 'the backup job runs, next step is the restore test', project.id, 'said']);
    // Said again (a retry of the same words): done once.
    const again = await sayIt({ text, source: 'voice' });
    assert.match(again.data.spoken, /^I did that a moment ago: note kept for ‘Homelab’\. Nothing more was changed\.$/);
    assert.equal(readDb((db) => db.prepare('SELECT COUNT(*) AS n FROM checkpoints WHERE project_id = ?').get(project.id).n), 1);
    await server.api(`/projects/${project.id}`, { method: 'DELETE' });
  });
});
