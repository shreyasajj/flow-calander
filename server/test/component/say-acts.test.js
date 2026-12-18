// Component: the commands of P6 said through POST /api/say on a real server (TZ=UTC, the real
// clock) with a fake Ollama: "reset my day", "clear my evening" and "undo that" are carried out
// without the model, each as one act linked to the sentence, and "undo that" reaches only what was
// said. Work hours span the whole day, so the outcome does not depend on when the suite runs.
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed, waitFor, quiet, movers, whatMoved } from '../support/server.js';
import { startFake } from '../support/fakes.js';
import path from 'node:path';
import Database from 'better-sqlite3';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const MIN = 60 * 1000;
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end, enabled = true) => Object.fromEntries(WEEK.map((d) => [d, { enabled, start, end }]));
const full = (over) => ({
  kind: 'task', title: '', detail: '', commitment: 'clear', priority: 'medium', duration_minutes: 30, deadline: null,
  category: 'work', project: null, start: null, end: null, stated: ['title'], ...over,
});
const items = (...list) => ({ json: { message: { role: 'assistant', content: JSON.stringify({ items: list.map(full) }) } } });

let server;
let ollama;
const send = (method, p, body) => server.api(p, { method, body });
// Said aloud (source voice): "undo that" reaches only what was said.
const sayIt = (text, headers) => server.api('/say', { method: 'POST', body: { text, source: 'voice', wait_ms: 3000 }, headers });
const ahead = (blocks, now) => blocks.filter((b) => b.end_ts > now).map((b) => [b.id, b.task_id, b.start_ts, b.end_ts]).sort();
const quarter = (t) => Math.floor(t / (15 * MIN));

before(async () => {
  ollama = await startFake();
  server = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'say-acts-secret', CAPTURE_TICK_MS: '150', CAPTURE_RETRY_BASE_MS: '100' });
  await clearSeed(server);
  assert.equal((await send('PUT', '/settings', { workHours: every('00:00', '24:00'), personalHours: every('06:00', '23:00', false), ollama: { url: ollama.url, model: 'test-model' } })).status, 200);
});
after(async () => {
  await server?.stop();
  await ollama?.stop();
});
// Nothing a test leaves queued is sorted during the next one: its line would land in that test's
// count, and its model call in that test's calls.
afterEach(() => quiet(server));
beforeEach(async () => {
  ollama.reset();
  for (const t of (await server.api('/tasks')).data) await send('DELETE', `/tasks/${t.id}`);
  for (const e of (await server.api('/events')).data) await send('DELETE', `/events/${e.id}`);
});

describe('the commands of P6 by voice', () => {
  test('"reset my day" works without the model, and "undo that" gives the plan back', async () => {
    // Three tasks one after another, the first deleted: the others wait behind a gap.
    const first = (await send('POST', '/tasks', { title: 'First', duration_minutes: 60, priority: 'high' })).data.task;
    await send('POST', '/tasks', { title: 'Second', duration_minutes: 45 });
    await send('POST', '/tasks', { title: 'Third', duration_minutes: 30, priority: 'low' });
    await send('DELETE', `/tasks/${first.id}`);
    const before = (await server.api('/schedule')).data;
    const start = clock();
    const { status, data } = await sayIt('reset my day');
    assert.equal(status, 200);
    assert.equal(ollama.calls.length, 0, 'the model was not asked');
    assert.equal(data.results[0].topic, 'day_reset');
    // In the last minutes of the day nothing is left to plan today.
    if (data.results[0].action === 'none') return assert.equal(data.spoken, "Today's plan already fits from now. Nothing moved.");
    assert.match(data.spoken, /^I planned the rest of today again from \d{1,2}(?::\d\d)? [AP]M\. .*Say ‘undo that’ to go back\.$/);
    const line = (await server.api('/journal?limit=1')).data.entries[0];
    assert.deepEqual([line.verb, line.actor], ['day.reset', 'user']);
    const back = await sayIt('undo that');
    assert.match(back.data.spoken, /^Took back: Planned the rest of today again from \d{1,2}(:\d\d)? [AP]M\./);
    assert.equal(back.data.results[0].action, 'updated');
    const after = (await server.api('/schedule')).data;
    // Taken back within the same quarter hour, every block ahead is where it was.
    if (quarter(start) === quarter(clock())) assert.deepEqual(ahead(after.blocks, clock()), ahead(before.blocks, clock()));
    assert.equal(ollama.calls.length, 0);
  });

  test('"clear my evening" with a hard date in it changes nothing and names it', async () => {
    const { data: settings } = await server.api('/settings');
    await send('PUT', '/settings', { workHours: every('09:00', '17:00', false), personalHours: every('00:00', '24:00') });
    try {
      const grid = (t) => Math.ceil(t / (15 * MIN)) * 15 * MIN;
      const deadline = grid(clock()) + 3 * 60 * MIN;
      await send('POST', '/tasks', { title: 'Tax return', category: 'personal', duration_minutes: 180, deadline_ts: deadline, deadline_kind: 'hard' });
      const before = (await server.api('/schedule')).data;
      const { status, data } = await sayIt('clear my evening');
      assert.equal(status, 200);
      assert.equal(data.results[0].topic, 'time_off');
      if (data.results[0].action === 'none' && /already over/.test(data.spoken)) return;
      if (data.results[0].data?.verdict === 'yes') return; // the last quarter hour before the day rolls over
      assert.match(data.spoken, /^I have not changed anything\. ‘Tax return’ would miss .* by \d+ minutes\./);
      assert.equal(data.results[0].action, 'none');
      assert.deepEqual((await server.api('/schedule')).data, before, 'plan and revision unchanged');
      assert.deepEqual((await server.api('/events')).data, []);
    } finally {
      await send('PUT', '/settings', { workHours: settings.workHours, personalHours: settings.personalHours });
    }
  });

  test('"undo that" after a thought removes its task and keeps the words, the item back in the inbox', async () => {
    ollama.on('POST /api/chat', items({ title: 'Call the plumber' }));
    const thought = await sayIt('I need to call the plumber');
    assert.equal(thought.status, 201);
    const [task] = (await server.api('/tasks')).data.filter((t) => t.title === 'Call the plumber');
    assert.ok(task);
    // Other words than the last test's "undo that": the same words within two minutes are one sentence.
    const back = await sayIt('take that back');
    assert.match(back.data.spoken, /^Took back: /);
    assert.deepEqual((await server.api('/tasks')).data.filter((t) => t.title === 'Call the plumber'), []);
    const capture = (await server.api(`/captures/${thought.data.capture.id}`)).data;
    assert.equal(capture.text, 'I need to call the plumber', 'the words are kept');
    assert.deepEqual(capture.items.map((i) => [i.title, i.status]), [['Call the plumber', 'open']]);
    assert.equal(ollama.calls.length, 1, 'the thought is not sorted again');
    // Said again just now: nothing is taken back twice.
    const again = await sayIt('take that back');
    assert.equal(again.data.spoken, 'That was already taken back. Nothing was changed.');
    assert.equal(ollama.calls.length, 1);
  });

  test('an hour taken, taken back, then asked for again is taken again: an undone act is not "done a moment ago"', async () => {
    const first = await sayIt("I'm taking an hour off");
    if (first.data.results[0].action !== 'created') return; // nothing to take (the check said no)
    const back = await sayIt('undo that');
    assert.match(back.data.spoken, /^Took back: Time off /);
    assert.deepEqual((await server.api('/events')).data.filter((e) => e.title === 'Time off'), []);
    const again = await sayIt("I'm taking an hour off");
    assert.equal(again.data.capture.duplicate, true, 'the same words within two minutes are the same sentence');
    assert.doesNotMatch(again.data.spoken, /a moment ago/);
    assert.equal(again.data.results[0].action, 'created');
    assert.equal((await server.api('/events')).data.filter((e) => e.title === 'Time off').length, 1);
  });

  test('"undo that" said again after something newer takes back the newer thing; with nothing newer it says so', async () => {
    const first = await send('POST', '/tasks', { title: 'First', duration_minutes: 60, priority: 'high' });
    await send('POST', '/tasks', { title: 'Second', duration_minutes: 45 });
    await send('DELETE', `/tasks/${first.data.task.id}`);
    const hour = await sayIt('clear the next hour');
    if (hour.data.results[0].action !== 'created') return;
    assert.match((await sayIt('undo that')).data.spoken, /^Took back: Time off /);
    await send('POST', '/tasks', { title: 'Third', duration_minutes: 30, priority: 'high' });
    const reset = await sayIt('reset my day');
    if (reset.data.results[0].action === 'none') return; // the last minutes of the day
    const again = await sayIt('undo that');
    assert.equal(again.data.capture.duplicate, true);
    assert.match(again.data.spoken, /^Took back: Planned the rest of today again from /);
    const lines = (await server.api('/journal?limit=10')).data.entries;
    assert.ok(lines.find((l) => l.verb === 'day.reset').undone_at, 'the reset was taken back');
    const third = await sayIt('undo that');
    assert.equal(third.data.spoken, 'That was already taken back. Nothing was changed.');
  });

  test('"undo that" takes back the last thing said, not a typed thought the model sorted after it', async () => {
    ollama.on('POST /api/chat', () => new Promise((resolve) => { setTimeout(() => resolve(items({ title: 'Buy milk' })), 1000); }));
    const first = await send('POST', '/tasks', { title: 'First', duration_minutes: 60, priority: 'high' });
    await send('POST', '/tasks', { title: 'Second', duration_minutes: 45 });
    await send('DELETE', `/tasks/${first.data.task.id}`);
    // Typed, sorted a second later: its line is written after the reset's.
    const typed = await server.api('/capture', { method: 'POST', body: { text: 'buy milk', source: 'app', wait_ms: 0 } });
    assert.equal(typed.status, 201);
    const reset = await sayIt('replan my day');
    await waitFor(async () => (await server.api('/tasks')).data.some((t) => t.title === 'Buy milk'), { what: 'the thought sorted' });
    if (reset.data.results[0].action === 'none') return; // the last minutes of the day
    const back = await sayIt('undo what you just did');
    assert.match(back.data.spoken, /^Took back: Planned the rest of today again from /);
    const lines = (await server.api('/journal?limit=10')).data.entries;
    assert.ok(lines.find((l) => l.verb === 'day.reset').undone_at, 'the reset is the line taken back');
    assert.equal(lines.find((l) => l.verb === 'capture.sort').undone_at, null);
    assert.ok((await server.api('/tasks')).data.some((t) => t.title === 'Buy milk'), 'the typed thought stays');
  });

  test('a retried "clear the next hour" with the same key is one event, one line, and one revision', async () => {
    const headers = { 'Idempotency-Key': 'ha-clear-1' };
    const start = clock();
    const first = await sayIt('clear the next hour', headers);
    const revision = (await server.api('/revision')).data.revision;
    const again = await sayIt('clear the next hour', headers);
    assert.equal(again.data.capture.duplicate, true);
    const events = (await server.api('/events')).data.filter((e) => e.title === 'Time off');
    if (first.data.results[0].action === 'created') {
      assert.equal(events.length, 1);
      assert.match(again.data.spoken, /^I did that a moment ago: time off \d{1,2}(:\d\d)? [AP]M–\d{1,2}(:\d\d)? [AP]M\. Nothing more was changed\.$/);
    }
    assert.equal((await server.api('/revision')).data.revision, revision, 'a retry moves no revision');
    assert.equal((await server.api('/journal?limit=200')).data.entries.filter((e) => e.verb === 'time.off' && e.ts >= start).length, events.length);
  });
});

describe('nudges by voice (7b)', () => {
  /** Beside the server, as a pass would: a nudge said with sound `ago` before now about `taskId`. */
  const said = (id, { kind = 'up_next', level = 1, taskId, ago = MIN } = {}) => {
    const db = new Database(path.join(server.dataDir, 'flow.db'));
    try {
      const now = clock();
      const reason = kind === 'last_call' ? [{ term: 'last_call', latest_start: now + 30 * MIN }, { term: 'deadline', deadline_ts: now + 5 * 60 * MIN, deadline_kind: 'hard' }]
        : [{ term: 'planned_next', start_ts: now + 5 * MIN, end_ts: now + 65 * MIN }];
      db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, quiet, sent_at, created_at, updated_at)
        VALUES (?, ?, ?, 'task', ?, ?, ?, ?, ?, 't', 'b', 'd', ?, 'sent', 0, ?, ?, ?)`).run(id, `${kind}:${id}`, kind, taskId, String(now + 5 * 60 * MIN), level, now - ago, now + 60 * MIN, JSON.stringify(reason), now - ago, now - ago, now - ago);
    } finally {
      db.close();
    }
    return id;
  };
  const row = (id) => {
    const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
    try {
      return db.prepare('SELECT status, answer, answered_via, silenced_until FROM nudges WHERE id = ?').get(id);
    } finally {
      db.close();
    }
  };
  const task = async (title) => (await send('POST', '/tasks', { title, duration_minutes: 60, deadline: clock() + 5 * 60 * MIN, deadline_kind: 'hard' })).data.task;

  test('with nothing said in the last 15 minutes, each sentence that needs context says so, keeps no thought and changes no nudge (review L6)', async () => {
    const t = await task('Water the ferns');
    const id = said('stale', { taskId: t.id, ago: 20 * MIN });
    const thoughts = () => {
      const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
      try {
        return db.prepare("SELECT COUNT(*) AS n FROM captures WHERE kind = 'capture'").get().n;
      } finally {
        db.close();
      }
    };
    const before = thoughts();
    for (const text of ['not now', 'later', 'got it', 'let it slip', 'why', 'quiet', 'Quiet.', 'Later!']) {
      const { status, data } = await sayIt(text);
      assert.equal(status, 200, text);
      assert.equal(data.capture.status, 'processed', text);
      assert.match(data.spoken, /^I have not said anything in the last 15 minutes\./, text);
      assert.equal(data.results[0].action, 'none', text);
    }
    assert.equal(thoughts(), before, 'no thought kept');
    assert.deepEqual(row(id), { status: 'sent', answer: null, answered_via: null, silenced_until: null });
    // A thought that merely starts with such a word is a thought.
    for (const text of ['later I need to call the plumber', 'why is the sky blue', 'got it from the store, the blue paint', 'quiet morning walk by the river']) {
      const { status, data } = await sayIt(text);
      assert.equal(status, 201, text);
      assert.equal(data.capture.kind ?? 'capture', 'capture', text);
    }
    assert.equal(thoughts(), before + 4);
  });

  test('with one said: not now answers it once, a retry is done once, and what did you say changes nothing', async () => {
    const t = await task('Call the bank');
    const id = said('fresh', { taskId: t.id });
    const said1 = await sayIt('what did you say');
    assert.equal(said1.status, 200);
    assert.match(said1.data.spoken, /Call the bank/);
    assert.equal(row(id).status, 'sent', 'reading changes nothing');
    const key = { 'Idempotency-Key': 'voice-not-now-1' };
    const first = await sayIt('not now', key);
    assert.equal(first.data.results[0].topic, 'nudge_not_now');
    assert.equal(row(id).answer, 'not_now');
    assert.equal(row(id).answered_via, 'voice');
    const again = await sayIt('not now', key);
    assert.equal(again.status, 200);
    assert.equal(row(id).answer, 'not_now', 'a retried not now is done once');
  });

  test('let it slip in context is one undoable line, and undo that gives the nudge back', async () => {
    const t = await task('File the grant');
    const id = said('last', { kind: 'last_call', level: 3, taskId: t.id });
    const slip = await sayIt('let it slip');
    assert.equal(slip.status, 200);
    assert.match(slip.data.spoken, /^OK\. Nothing more about ‘File the grant’ unless its date changes\. Say ‘undo that’ to go back\.$/);
    assert.equal(row(id).answer, 'let_slip');
    const lines = (await server.api('/journal?limit=20')).data.entries.filter((e) => e.verb === 'nudge.let_slip');
    assert.equal(lines.length, 1);
    const back = await sayIt('undo that');
    assert.equal(back.data.results[0].topic, 'undo');
    assert.deepEqual(row(id), { status: 'sent', answer: null, answered_via: null, silenced_until: null });
  });

  test('be quiet says until when; you can talk again ends it; each one line', async () => {
    const on = await sayIt('be quiet');
    assert.equal(on.status, 200);
    assert.match(on.data.spoken, /^Quiet until /);
    assert.ok((await server.api('/today')).data.coaching.quiet_until > clock(), 'quiet holds');
    const off = await sayIt('you can talk again');
    assert.equal(off.data.spoken, "I'll speak up when something needs you.");
    assert.equal((await server.api('/today')).data.coaching.quiet_until, null);
    const lines = (await server.api('/journal?limit=20')).data.entries.filter((e) => e.verb === 'nudge.quiet');
    assert.ok(lines.length >= 2);
  });
});

describe('projects and notes by voice (8a)', () => {
  const look = (sql, ...args) => {
    const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
    try {
      return db.prepare(sql).all(...args);
    } finally {
      db.close();
    }
  };
  const projects = [];
  const project = async (name, body = {}) => {
    const made = (await send('POST', '/projects', { name, ...body })).data;
    projects.push(made.id);
    return made;
  };
  after(async () => {
    for (const id of projects) await send('DELETE', `/projects/${id}`);
  });

  test('a checkpoint said during a session is kept for its project, word for word, and undone by "undo that"', async () => {
    const p = await project('Docker');
    const task = (await send('POST', '/tasks', { title: 'Reverse proxy', project_id: p.id, duration_minutes: 60 })).data.task;
    assert.equal((await send('POST', '/focus/start', { task_id: task.id })).status, 201);
    const said = await sayIt('Checkpoint: got the containers building. Next time I need to check the reverse proxy configuration.');
    assert.equal(said.status, 200);
    assert.equal(ollama.calls.length, 0, 'the model was not asked');
    assert.equal(said.data.spoken, 'Kept for ‘Docker’.');
    const [row] = look('SELECT * FROM checkpoints WHERE id = ?', said.data.results[0].data.checkpoint_id);
    assert.deepEqual([row.text, row.next, row.project_id, row.task_id, row.source, row.capture_id],
      ['got the containers building. Next time I need to check the reverse proxy configuration.', 'Next time I need to check the reverse proxy configuration', p.id, task.id, 'said', said.data.capture.id]);
    const back = await sayIt('undo that');
    assert.equal(back.data.results[0].topic, 'undo');
    assert.equal(back.data.spoken, 'Took back: Note kept for ‘Docker’.');
    assert.deepEqual(look('SELECT id FROM checkpoints WHERE id = ?', row.id), []);
    await send('POST', '/focus/abandon');
  });

  test('9a (Decision 11, was PJ8): a note with no session and no project is remembered, not sorted by the model; a name two projects fit whole is asked about', async () => {
    ollama.on('POST /api/chat', items({ kind: 'note', title: 'Got the containers building' }));
    const before = look('SELECT COUNT(*) AS n FROM checkpoints')[0].n;
    const said = await sayIt('checkpoint: got the containers building');
    assert.equal(said.status, 200);
    assert.equal(said.data.spoken, 'Remembered. No session was open, so it is not on a project.');
    assert.equal(ollama.calls.length, 0, 'the model receives nothing');
    const [capture] = look('SELECT kind, text FROM captures WHERE id = ?', said.data.capture.id);
    assert.deepEqual({ ...capture }, { kind: 'command', text: 'checkpoint: got the containers building' });
    assert.deepEqual({ ...look('SELECT text, source, project_id FROM memories WHERE id = ?', said.data.results[0].id)[0] },
      { text: 'got the containers building', source: 'checkpoint', project_id: null });
    assert.equal(look('SELECT COUNT(*) AS n FROM checkpoints')[0].n, before);
    // A name that is no project: every word after the command is kept.
    const unknown = await sayIt('checkpoint for boats: got the hull painted');
    assert.equal(unknown.data.spoken, 'Remembered. No session was open, so it is not on a project.');
    assert.equal(look('SELECT text FROM memories WHERE id = ?', unknown.data.results[0].id)[0].text, 'for boats: got the hull painted');
    // Two projects the name fits whole: asked, nothing written until chosen.
    // Oldest first, then by id: two made in one millisecond are ordered by id (naming.js decide).
    const twins = [await project('Boat hull'), await project('Boat hull')].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
    const asked = await sayIt('checkpoint for boat hull: the second coat is on');
    assert.deepEqual(asked.data.follow_up.options.map((o) => o.id), twins.map((t) => t.id));
    assert.equal(look('SELECT COUNT(*) AS n FROM checkpoints')[0].n, before);
    const chosen = await sayIt('the second one');
    assert.equal(chosen.data.spoken, 'Kept for ‘Boat hull’.');
    assert.equal(look('SELECT project_id FROM checkpoints WHERE id = ?', chosen.data.results[0].data.checkpoint_id)[0].project_id, twins[1].id);
    assert.equal(ollama.calls.length, 0);
  });

  test('"where was I" writes nothing but its command row', async () => {
    const p = await project('Garden', { status: 'active', force: true });
    await send('POST', '/checkpoints', { text: 'Dug the beds. Next: plant the bulbs.', project_id: p.id });
    const counts = () => look("SELECT (SELECT COUNT(*) FROM journal WHERE verb != 'capture.sort') AS j, (SELECT COUNT(*) FROM checkpoints) AS c, (SELECT COUNT(*) FROM captures) AS k, (SELECT value FROM kv WHERE key = 'revision') AS r")[0];
    const before = counts();
    const said = await sayIt('where was I on garden');
    assert.equal(said.status, 200);
    assert.match(said.data.spoken, /^Last time, today at .+: Next: plant the bulbs$/);
    assert.equal(said.data.results[0].topic, 'resume');
    assert.deepEqual(counts(), { ...before, k: before.k + 1 });
    const listed = await sayIt('what are my projects');
    assert.match(listed.data.spoken, /‘Garden’/);
  });

  test('the fourth by voice is refused with the facts, and "anyway" activates it', async () => {
    for (const p of look("SELECT id FROM projects WHERE status = 'active'")) await send('PATCH', `/projects/${p.id}`, { status: 'paused' });
    for (const name of ['One', 'Two', 'Three']) await project(name);
    const extra = await project('Four', { status: 'idea' });
    const refused = await sayIt('activate project four');
    assert.equal(refused.status, 200);
    assert.match(refused.data.spoken, /^That would be 4 active projects; your limit is 3\. .*Say ‘activate project Four anyway’, or pause one first\.$/);
    assert.equal(look('SELECT status FROM projects WHERE id = ?', extra.id)[0].status, 'idea', 'nothing written');
    const forced = await sayIt('activate project four anyway');
    assert.equal(forced.data.spoken, '‘Four’ is active.');
    const [line] = look("SELECT verb, reason FROM journal WHERE capture_id = ? AND kind = 'action'", forced.data.capture.id);
    assert.deepEqual([line.verb, JSON.parse(line.reason).override], ['project.state', 'over_limit']);
    const paused = await sayIt('pause project four');
    assert.equal(paused.data.spoken, '‘Four’ is paused.');
  });
});

describe('waiting and the open loops by voice (8b)', () => {
  const read = (fn) => {
    const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const taskRow = (id) => read((db) => db.prepare('SELECT waiting_on, waiting_since, follow_up_ts FROM tasks WHERE id = ?').get(id));
  /** 10 AM UTC, `days` after the day of `ts` (the suite runs in UTC). */
  const tenAM = (ts, days) => {
    const d = new Date(ts);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days, 10);
  };

  test('"I\'m waiting on Sam for the report, ask me in a week": the task waits, the follow-up is at 10 AM seven days on, and "undo that" takes both back', async () => {
    const t = (await send('POST', '/tasks', { title: 'Report', duration_minutes: 60 })).data.task;
    const before = clock();
    const { status, data } = await sayIt("I'm waiting on Sam for the report, ask me in a week");
    const after = clock();
    assert.equal(status, 200);
    assert.equal(ollama.calls.length, 0, 'the model was not asked');
    assert.deepEqual([data.results[0].topic, data.results[0].action], ['wait_on', 'updated']);
    const row = taskRow(t.id);
    assert.equal(row.waiting_on, 'Sam');
    assert.ok([tenAM(before, 7), tenAM(after, 7)].includes(row.follow_up_ts), String(row.follow_up_ts));
    assert.match(data.spoken, /^‘Report’ waits on Sam\. I'll ask on \w+day \d+ \w+\.$/);
    const line = read((db) => db.prepare("SELECT verb, summary, capture_id FROM journal WHERE kind = 'action' ORDER BY rowid DESC LIMIT 1").get());
    assert.deepEqual([line.verb, line.summary, line.capture_id], ['task.wait', '‘Report’ waits on Sam', data.capture.id]);
    assert.ok(!(await server.api('/schedule')).data.blocks.some((b) => b.task_id === t.id), 'it is not planned');
    const undone = await sayIt('undo that');
    assert.equal(undone.data.spoken, 'Took back: ‘Report’ waits on Sam.');
    assert.deepEqual(taskRow(t.id), { waiting_on: null, waiting_since: null, follow_up_ts: null });
  });

  test('"the report is back" plans it; a near miss is a thought, said why', async () => {
    const t = (await send('POST', '/tasks', { title: 'Report', duration_minutes: 60 })).data.task;
    await send('PATCH', `/tasks/${t.id}`, { waiting_on: 'Sam' });
    const miss = await sayIt("I'm waiting on Ann for the invoice");
    assert.equal(miss.status, 201);
    assert.equal(miss.data.spoken, 'Kept as a thought: I know no open task called that.');
    const { data } = await sayIt('the report is back');
    assert.deepEqual([data.results[0].topic, data.results[0].action, data.spoken], ['wait_over', 'updated', '‘Report’ no longer waits.']);
    assert.equal(taskRow(t.id).waiting_on, null);
    const line = read((db) => db.prepare("SELECT verb FROM journal WHERE kind = 'action' ORDER BY rowid DESC LIMIT 1").get());
    assert.equal(line.verb, 'task.release');
    const blocks = (await server.api('/schedule')).data.blocks.filter((b) => b.task_id === t.id);
    // At any hour of the real clock there is room in the hours set above, but the last minutes of a day may hold none.
    if (clock() % (24 * 60 * MIN) < 23 * 60 * MIN) assert.ok(blocks.length, 'planned again');
  });

  test('"the dog is waiting for a walk" and other ordinary sentences change no task row and write no line (review H1)', async () => {
    ollama.on('POST /api/chat', { hang: true });
    await send('POST', '/tasks', { title: 'Walk the dog', duration_minutes: 30 });
    const car = (await send('POST', '/tasks', { title: 'Sell the car', duration_minutes: 30 })).data.task;
    await send('PATCH', `/tasks/${car.id}`, { waiting_on: 'buyer' });
    const rows = () => read((db) => db.prepare('SELECT * FROM tasks ORDER BY id').all());
    const lines = () => read((db) => db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'action' AND verb LIKE 'task.%'").get().n);
    const [before, linesBefore] = [rows(), lines()];
    for (const s of ['the dog is waiting for a walk', 'I have the car', 'I got the car back', 'the car is here', "I'm working on the car"]) {
      const said = await server.api('/say', { method: 'POST', body: { text: s, source: 'voice', wait_ms: 0 } });
      assert.equal(said.status, 201, `${s}: kept as a thought`);
      await send('DELETE', `/captures/${said.data.capture.id}`);
    }
    assert.deepEqual(rows(), before);
    assert.equal(lines(), linesBefore);
  });

  test('"am I forgetting anything" writes nothing but its command row, and says it cannot be sure while a thought is unsorted', async () => {
    ollama.on('POST /api/chat', { hang: true });
    const thought = await server.api('/capture', { method: 'POST', body: { text: 'something to sort later', wait_ms: 0 } });
    const count = () => read((db) => db.prepare("SELECT (SELECT COUNT(*) FROM captures) AS captures, (SELECT COUNT(*) FROM journal WHERE verb != 'capture.sort') AS journal, (SELECT COUNT(*) FROM tasks) AS tasks").get());
    const before = count();
    const { status, data } = await sayIt('am I forgetting anything');
    assert.equal(status, 200);
    assert.match(data.spoken, /^I cannot be sure: \d+ thoughts? (?:is|are) not sorted/, 'a thought of an earlier test may wait for the model too');
    assert.deepEqual([data.results[0].topic, data.results[0].data.complete], ['open_loops', false]);
    assert.deepEqual(count(), { ...before, captures: before.captures + 1 }, 'only the command row');
    const list = await sayIt('what am I waiting on');
    assert.equal(list.data.spoken, 'Nothing is waiting.');
    await send('DELETE', `/captures/${thought.data.capture.id}`);
  });

  test('after a follow-up, "it\'s here" answers that one by its id; a second saying reports the first', async () => {
    const t = (await send('POST', '/tasks', { title: 'Parcel', duration_minutes: 30 })).data.task;
    await send('PATCH', `/tasks/${t.id}`, { waiting_on: 'the courier' });
    const since = taskRow(t.id).waiting_since;
    const db = new Database(path.join(server.dataDir, 'flow.db'));
    try {
      const now = clock();
      db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, quiet, sent_at, created_at, updated_at)
        VALUES ('fu', 'follow_up:x', 'follow_up', 'task', ?, ?, 1, ?, ?, 't', 'b', 'd', ?, 'sent', 0, ?, ?, ?)`)
        .run(t.id, String(now - MIN), now - MIN, now + 24 * 60 * MIN, JSON.stringify([{ term: 'waiting', on: 'the courier', since, follow_up_ts: now - MIN }]), now - MIN, now - MIN, now - MIN);
    } finally {
      db.close();
    }
    const nope = await sayIt('got it');
    assert.deepEqual([nope.data.spoken, nope.data.results[0].action], ['Say ‘it\'s here’ or ‘ask me in a week’.', 'none']);
    const { data } = await sayIt("it's here");
    assert.deepEqual([data.results[0].topic, data.results[0].action, data.results[0].data.nudge, data.results[0].data.verb], ['nudge_arrived', 'updated', 'fu', 'arrived']);
    assert.equal(data.spoken, 'OK. ‘Parcel’ no longer waits.');
    assert.equal(taskRow(t.id).waiting_on, null);
    const again = await sayIt("it's here");
    assert.equal(again.data.results[0].action, 'none');
    assert.equal(again.data.spoken, 'I did that a moment ago: ‘Parcel’ no longer waits. Nothing more was changed.');
  });
});

describe('a name that fits two: asked once, answered from anywhere (Phase 9 Task 4)', () => {
  const asToken = (token, text) => server.api('/say', { method: 'POST', body: { text, source: 'home_assistant' }, auth: false, headers: { Authorization: `Bearer ${token}` } });
  const look = (sql, ...args) => {
    const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
    try {
      return db.prepare(sql).all(...args);
    } finally {
      db.close();
    }
  };

  test('a question asked through one token is answered through another, and through a full sign-in; the act is the answerer\'s', async () => {
    const tokens = [];
    for (const name of ['Kitchen speaker', 'Hall speaker']) tokens.push((await send('POST', '/tokens', { name, scopes: ['say'] })).data);
    const a = (await send('POST', '/tasks', { title: 'Book flights', duration_minutes: 30 })).data.task;
    const b = (await send('POST', '/tasks', { title: 'Book flights', duration_minutes: 30 })).data.task;
    const asked = await asToken(tokens[0].token, 'start working on book flights');
    assert.equal(asked.status, 200);
    assert.deepEqual(asked.data.follow_up.options.map((o) => o.id), [a.id, b.id]);
    // Asking writes nothing but its command row (the revision itself is pinned in say.test.js: the
    // server's 30-second tick may replan here when the clock crosses a quarter, which is no write of this).
    assert.deepEqual(look('SELECT COUNT(*) AS n FROM journal WHERE capture_id = ?', asked.data.capture.id), [{ n: 0 }], 'asking writes no line');
    assert.deepEqual(look('SELECT COUNT(*) AS n FROM focus_sessions WHERE open = 1'), [{ n: 0 }], 'and starts nothing');
    const answered = await asToken(tokens[1].token, 'the second one');
    assert.match(answered.data.spoken, /^Started ‘Book flights’ until /);
    const [line] = look("SELECT actor, entity_id FROM journal WHERE capture_id = ? AND kind = 'action'", answered.data.capture.id);
    assert.deepEqual(line, { actor: `integration:${tokens[1].id}`, entity_id: b.id });
    // Asked again and answered by number, typed in the dialog (a full sign-in).
    await sayIt('stop focus');
    const again = await sayIt('start working on book flights');
    assert.equal(again.data.follow_up.options.length, 2);
    const typed = await send('POST', '/say', { text: '1', source: 'app' });
    assert.equal(typed.status, 200);
    const [own] = look("SELECT actor FROM journal WHERE capture_id = ? AND kind = 'action'", typed.data.capture.id);
    assert.equal(own.actor, 'user');
    await sayIt('stop focus');
    for (const t of tokens) await send('DELETE', `/tokens/${t.id}`);
  });

  test('review M10: a sentence that is no command, sent with only "command" or as a thought to /capture, ends the question; "1" then starts nothing', async () => {
    ollama.on('POST /api/chat', { hang: true });
    for (let i = 0; i < 2; i++) await send('POST', '/tasks', { title: 'Pack the bags', duration_minutes: 30 });
    const started = () => look("SELECT COUNT(*) AS n FROM journal WHERE verb = 'focus.start' AND kind = 'action'")[0].n;
    const before = started();
    assert.equal((await sayIt('start working on pack the bags')).data.follow_up.options.length, 2);
    const other = await send('POST', '/say', { text: 'buy milk on the way home', source: 'app', only: 'command' });
    assert.equal(other.data.not_command, true);
    const one = await send('POST', '/say', { text: '1', source: 'app', wait_ms: 0 });
    assert.equal(one.status, 201, 'no question lives: "1" is a thought');
    assert.equal(started(), before);
    assert.equal((await sayIt('start working on pack the bags')).data.follow_up.options.length, 2);
    const thought = await send('POST', '/capture', { text: 'pick up the dry cleaning', source: 'app' });
    assert.equal(thought.status, 201);
    const again = await send('POST', '/say', { text: '1', source: 'voice', wait_ms: 0 });
    assert.equal(again.status, 201, 'no question lives after a thought captured');
    assert.equal(started(), before);
    for (const id of [one.data.capture.id, thought.data.capture.id, again.data.capture.id]) await send('DELETE', `/captures/${id}`);
  });

  test('after "what should I do now", "move that to tomorrow" sets only the start day of that task; "undo that" gives it back', async () => {
    const task = (await send('POST', '/tasks', { title: 'Write the brief', duration_minutes: 60 })).data.task;
    const next = await sayIt('what should I do now');
    assert.deepEqual(next.data.results[0].items.map((i) => i.id), [task.id]);
    const moved = await sayIt('move that to tomorrow');
    assert.match(moved.data.spoken, /^‘Write the brief’ will not be planned before tomorrow\..*Say ‘undo that’ to go back\.$/);
    const after = look('SELECT * FROM tasks WHERE id = ?', task.id)[0];
    const changed = Object.keys(after).filter((k) => after[k] !== task[k] && !['earliest_start_ts', 'updated_at', 'version'].includes(k));
    assert.deepEqual(changed, []);
    assert.ok(after.earliest_start_ts > clock());
    const back = await sayIt('undo that');
    assert.match(back.data.spoken, /^Took back: ‘Write the brief’ not before /);
    assert.equal(look('SELECT earliest_start_ts FROM tasks WHERE id = ?', task.id)[0].earliest_start_ts, null);
  });
});

describe('a tired day, said (Phase 10 Task 7)', () => {
  const look = (sql, ...args) => {
    const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
    try {
      return db.prepare(sql).all(...args);
    } finally {
      db.close();
    }
  };
  const energy = () => look('SELECT * FROM day_energy');
  const actions = () => look("SELECT verb, summary, actor FROM journal WHERE kind = 'action' ORDER BY rowid");
  const plans = () => JSON.stringify([look('SELECT id FROM plans ORDER BY rowid'), look('SELECT * FROM schedule_blocks ORDER BY id')]);
  beforeEach(async () => {
    if (energy().length) await send('POST', '/day/energy', { level: 'normal' });
  });

  test('"I\'m tired" is one act, said twice it writes once, and "undo that" ends it; no plan stored', async () => {
    await send('POST', '/tasks', { title: 'Design the logo', duration_minutes: 180 });
    const planned = plans();
    const tired = await sayIt("I'm tired");
    assert.equal(tired.status, 200);
    assert.match(tired.data.spoken, /^Taking it easy today\. What has a date stays where it is\. /);
    assert.deepEqual([tired.data.results[0].topic, tired.data.results[0].action], ['energy_low', 'updated']);
    assert.equal(energy().length, 1);
    const count = actions().length;
    assert.deepEqual(actions().at(-1), { verb: 'energy.set', summary: 'Taking it easy today', actor: 'user' });
    const again = await sayIt("I'm tired");
    assert.equal(again.data.spoken, 'I did that a moment ago: taking it easy today. Nothing more was changed.');
    const other = await sayIt("I didn't sleep well");
    assert.match(other.data.spoken, /^You said so at .+\. Nothing was changed\. /);
    assert.equal(actions().length, count);
    const back = await sayIt('undo that');
    assert.equal(back.data.results[0].topic, 'undo');
    assert.deepEqual(energy(), []);
    assert.equal(plans(), planned);
  });

  test('"I\'m feeling productive" on an ordinary day writes nothing and says what to do; on a tired one it ends it', async () => {
    const count = actions().length;
    const ordinary = await sayIt("I'm feeling productive");
    assert.deepEqual([ordinary.status, ordinary.data.results[0].action], [200, 'none']);
    assert.doesNotMatch(ordinary.data.spoken, /Back to the plan/);
    assert.equal(actions().length, count);
    await sayIt("I'm exhausted");
    const back = await sayIt('I feel rested');
    assert.match(back.data.spoken, /^Back to the plan\. /);
    assert.deepEqual(energy(), []);
  });

  test('"I want something easy" stores a command row and nothing else (UP10)', async () => {
    await send('POST', '/tasks', { title: 'Pay the invoice', duration_minutes: 15, min_chunk_minutes: 15 });
    // The capture loop and the tick run beside the test: wait until neither can move the revision.
    await quiet(server);
    const moving = movers(server);
    const rev = (await server.api('/revision')).data.revision;
    const before = JSON.stringify([actions(), plans(), energy()]);
    const asked = await sayIt('I want something easy');
    assert.equal(asked.status, 200);
    assert.equal(asked.data.results[0].topic, 'easy_now');
    assert.match(asked.data.spoken, /^(?:Easy now: ‘Pay the invoice’, 15 minutes\.|Nothing easy is open right now\.)/);
    assert.equal((await server.api('/revision')).data.revision, rev, whatMoved(moving, movers(server)));
    assert.equal(JSON.stringify([actions(), plans(), energy()]), before);
  });

  test('"I need a break" clears the break\'s length and says until when; with a session running it pauses', async () => {
    const brk = await sayIt('I need a break');
    assert.equal(brk.status, 200);
    assert.equal(brk.data.results[0].topic, 'time_off');
    if (brk.data.results[0].action === 'created') {
      assert.match(brk.data.spoken, /^The next 45 minutes are yours until /);
      const ev = brk.data.results[0].data.event;
      assert.equal(ev.end_ts - ev.start_ts, 45 * MIN);
      await sayIt('undo that');
    } else assert.match(brk.data.spoken, /Nothing was changed|I have not changed anything/);
    const task = (await send('POST', '/tasks', { title: 'Write the chapter', duration_minutes: 120 })).data.task;
    assert.equal((await send('POST', '/focus/start', { task_id: task.id })).status, 201);
    const pause = await sayIt('I need a break');
    assert.equal(pause.data.results[0].topic, 'focus_pause');
    assert.equal(look("SELECT state FROM focus_sessions WHERE open = 1")[0].state, 'paused');
    // Review L4: paused, either sentence says so, writes nothing and takes no time off; running, "I'm
    // not ready" pauses it as "I need a break" does.
    const events = () => look('SELECT COUNT(*) AS n FROM events')[0].n;
    const state = () => look('SELECT state FROM focus_sessions WHERE open = 1')[0].state;
    const noEvents = events();
    const pausedSaid = async (text) => {
      const count = actions().length;
      const again = await sayIt(text);
      assert.deepEqual([again.data.results[0].topic, again.data.results[0].action], ['focus_pause', 'none'], text);
      assert.match(again.data.spoken, /^‘Write the chapter’ is paused since .+\. Nothing was changed\.$/, text);
      assert.deepEqual([actions().length, events(), state()], [count, noEvents, 'paused'], text);
    };
    await pausedSaid("I'm not ready yet");
    assert.equal((await send('POST', '/focus/resume')).status, 200);
    const ready = await sayIt("I'm not ready");
    assert.deepEqual([ready.data.results[0].topic, ready.data.results[0].action, state(), events()], ['focus_pause', 'updated', 'paused', noEvents]);
    // "I'm not ready yet" while it runs pauses it too, and takes no time off.
    assert.equal((await send('POST', '/focus/resume')).status, 200);
    const yet = await sayIt("I'm not ready yet");
    assert.deepEqual([yet.data.results[0].topic, yet.data.results[0].action, state(), events()], ['focus_pause', 'updated', 'paused', noEvents]);
    assert.equal((await send('POST', '/focus/resume')).status, 200);
    assert.equal((await send('POST', '/focus/pause')).status, 200);
    await pausedSaid('I need a break');
    await send('POST', '/focus/abandon');
  });

  test('after "I\'m tired", "move that to tomorrow" moves the task it named', async () => {
    const task = (await send('POST', '/tasks', { title: 'Sort the receipts', duration_minutes: 20, min_chunk_minutes: 15 })).data.task;
    const tired = await sayIt("I'm so tired");
    const named = tired.data.results[0].items;
    assert.deepEqual(named.map((x) => x.id), [task.id], 'work hours span the day: the one task is named');
    const moved = await sayIt('move that to tomorrow');
    assert.equal(moved.data.results[0].topic, 'task_defer');
    assert.equal(look("SELECT entity_id FROM journal WHERE verb = 'task.defer' ORDER BY rowid DESC LIMIT 1")[0].entity_id, task.id);
  });
});
