// Component: "am I forgetting anything" over HTTP (Phase 8b Task 14), with a fake Ollama held open
// as capture.test.js holds it: a thought not yet sorted makes the answer incomplete and is said first;
// a failed calendar, a stale plan and an open task in the inbox each do too; an idea does not. Reading
// writes nothing (PJ10, every table's checksum), and no token reaches it. Runs in UTC.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, settled, waitFor } from '../support/server.js';
import { startFake } from '../support/fakes.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-loops-'));
let server;
let ollama;
let feeds;

const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end, enabled = true) => Object.fromEntries(WEEK.map((d) => [d, { enabled, start, end }]));
const full = (over) => ({
  kind: 'task', title: '', detail: '', commitment: 'clear', priority: 'medium', duration_minutes: 30, deadline: null,
  category: 'work', project: null, start: null, end: null, stated: ['title'], ...over,
});
const items = (...list) => ({ json: { message: { role: 'assistant', content: JSON.stringify({ items: list.map(full) }) } } });

before(async () => {
  ollama = await startFake();
  feeds = await startFake({ 'GET /feed.ics': { status: 500, body: 'boom' } });
  server = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'loops-secret', RATE_LIMIT_PER_MINUTE: '100000', TICK_MS: String(3600000), CAPTURE_TICK_MS: '150', CAPTURE_RETRY_BASE_MS: '100', CAPTURE_LLM_TIMEOUT_MS: '2000' }, { dataDir });
  await clearSeed(server);
  for (const p of (await server.api('/projects')).data) await server.api(`/projects/${p.id}`, { method: 'DELETE' });
  await server.api('/settings', { method: 'PUT', body: { workHours: every('00:00', '24:00'), personalHours: every('06:00', '23:00', false), ollama: { url: ollama.url, model: 'test-model' } } });
});
after(async () => {
  await server?.stop();
  await ollama?.stop();
  await feeds?.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function write(fn) {
  const db = new Database(path.join(dataDir, 'flow.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
/** Takes the capture's items out of the inbox, then the capture. */
const forget = async (id) => {
  for (const i of (await server.api(`/captures/${id}`)).data.items) await server.api(`/capture-items/${i.id}`, { method: 'PATCH', body: { status: 'dismissed' } });
  await server.api(`/captures/${id}`, { method: 'DELETE' });
  assert.equal((await loops()).complete, true);
};
const loops = async () => {
  const { status, data } = await server.api('/open-loops');
  assert.equal(status, 200);
  return data;
};
/** Every table's rows (a checksum of the database) and the revision. */
const everything = async () => {
  await settled(server);
  return write((db) => {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => t.name);
    return Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all()]));
  });
};

describe('am I forgetting anything (R-20-03)', () => {
  test('with nothing unknown the answer is complete; reading writes nothing and moves no revision (PJ10)', async () => {
    const task = (await server.api('/tasks', { method: 'POST', body: { title: 'Plan the garden', duration_minutes: 60 } })).data.task;
    const before = { rows: await everything(), revision: (await server.api('/revision')).data };
    const data = await loops();
    assert.deepEqual(Object.keys(data).sort(), ['at', 'complete', 'groups', 'homes', 'said', 'unknowns']);
    assert.equal(data.complete, true, JSON.stringify(data.unknowns));
    assert.equal(data.homes.planned, 1);
    assert.equal(data.said, 'Nothing I know of is open. 1 task is planned.');
    assert.deepEqual({ rows: await everything(), revision: (await server.api('/revision')).data }, before);
    await server.api(`/tasks/${task.id}`, { method: 'DELETE' });
  });

  test('a capture not yet sorted makes complete false and is said first', async () => {
    ollama.on('POST /api/chat', { hang: true });
    const { data } = await server.api('/capture', { method: 'POST', body: { text: 'Something I just thought of', wait_ms: 0 } });
    const answer = await loops();
    assert.equal(answer.complete, false);
    assert.deepEqual(answer.unknowns[0], { type: 'captures_pending', count: 1 });
    assert.match(answer.said, /^I cannot be sure: 1 thought is not sorted/);
    // Sorted: an idea waits in the inbox, counted, and the answer is complete.
    ollama.on('POST /api/chat', items({ kind: 'idea', title: 'A greenhouse', commitment: 'tentative' }));
    await waitFor(async () => (await server.api(`/captures/${data.capture.id}`)).data.status === 'processed', { what: 'the capture to be sorted' });
    const sorted = await loops();
    assert.equal(sorted.complete, true, JSON.stringify(sorted.unknowns));
    assert.deepEqual(sorted.groups.map((g) => [g.kind, g.count]), [['inbox', 1]]);
    assert.equal(sorted.groups[0].items[0].title, 'A greenhouse');
    await forget(data.capture.id);
  });

  test('a calendar that failed, a stale plan, an open task item in the inbox: each alone makes it false', async () => {
    assert.equal((await loops()).complete, true);
    const { data } = await server.api('/sources', { method: 'POST', body: { name: 'Flaky', url: `${feeds.url}/feed.ics` } });
    assert.equal(data.sync.ok, false);
    const failed = await loops();
    assert.deepEqual([failed.complete, failed.unknowns], [false, [{ type: 'calendar_failed', sources: ['Flaky'] }]]);
    assert.equal(failed.said, 'I cannot be sure: a calendar did not update.');
    await server.api(`/sources/${data.source.id}`, { method: 'DELETE' });
    assert.equal((await loops()).complete, true);

    write((db) => db.prepare("INSERT INTO kv (key, value) VALUES ('plan_dirty', '1') ON CONFLICT (key) DO UPDATE SET value = '1'").run());
    assert.deepEqual((await loops()).unknowns, [{ type: 'plan_stale' }]);
    write((db) => db.prepare("DELETE FROM kv WHERE key = 'plan_dirty'").run());
    assert.equal((await loops()).complete, true);

    await server.api('/settings', { method: 'PUT', body: { capture: { autoCreateTasks: false } } });
    ollama.on('POST /api/chat', items({ title: 'Call the plumber' }));
    const c = (await server.api('/capture', { method: 'POST', body: { text: 'maybe call the plumber', wait_ms: 0 } })).data.capture;
    await waitFor(async () => (await server.api(`/captures/${c.id}`)).data.status === 'processed', { what: 'the capture to be sorted' });
    const open = await loops();
    await server.api('/settings', { method: 'PUT', body: { capture: { autoCreateTasks: true } } });
    assert.equal(open.complete, false, 'a task waits in the inbox');
    assert.deepEqual(open.unknowns, [{ type: 'inbox_open', count: 1 }]);
    assert.match(open.said, /^I cannot be sure: 1 item in the inbox is not sorted\./);
    await forget(c.id);
  });

  test('a hard date in the past leaves the answer complete, with the task among the dates; a start date 30 days out is no unknown (review M2)', async () => {
    const now = clock();
    // Personal hours are off here: the planner finds it no time at all, and says so in an issue.
    const past = (await server.api('/tasks', { method: 'POST', body: { title: 'Tax form', category: 'personal', duration_minutes: 60, deadline_ts: now - 2 * 60 * 60 * 1000, deadline_kind: 'hard' } }));
    assert.equal(past.status, 200, JSON.stringify(past.data));
    const later = (await server.api('/tasks', { method: 'POST', body: { title: 'Spring planting', duration_minutes: 60, earliest_start_ts: now + 30 * 24 * 60 * 60 * 1000 } })).data.task;
    const answer = await loops();
    assert.equal(answer.complete, true, JSON.stringify([answer.unknowns, answer.homes]));
    assert.deepEqual([answer.homes.unplaced, answer.homes.date_does_not_fit], [0, 1]);
    assert.deepEqual(answer.groups.find((g) => g.kind === 'dates')?.items.map((x) => x.task_id), [past.data.task.id]);
    assert.equal(answer.homes.starts_later, 1, JSON.stringify(answer.homes));
    assert.deepEqual(answer.groups.find((g) => g.kind === 'starts_later')?.items.map((x) => x.task_id), [later.id]);
    for (const t of [past.data.task, later]) await server.api(`/tasks/${t.id}`, { method: 'DELETE' });
  });

  test('every token is refused', async () => {
    const { data } = await server.api('/tokens', { method: 'POST', body: { name: 'All', scopes: ['say', 'capture', 'read', 'signals', 'notify'] } });
    const r = await server.api('/open-loops', { auth: false, headers: { Authorization: `Bearer ${data.token}` } });
    assert.equal(r.status, 403);
    await server.api(`/tokens/${data.id}`, { method: 'DELETE' });
  });
});
