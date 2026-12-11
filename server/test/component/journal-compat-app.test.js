// Component: a previous app against this server (phase-6 plan, A3). The requests a Phase 5 app
// build and its page send, signed in as the app is, against the real server process. Every list and
// field they read is still there; a write's reply has exactly one more field, `journal`, which they
// do not read; and a "Mark done" from a reminder still marks the task done.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from '../support/server.js';

const H = 60 * 60 * 1000;
/** What a block has had since Phase 3 (readPlan), and still has: nothing more. */
const BLOCK_KEYS = ['end_ts', 'id', 'kind', 'locked', 'seq', 'start_ts', 'status', 'task_id'];
/** What the Phase 5 app reads of GET /api/today (its widget glance, src/today.js; its reminders' dates). */
const TODAY_KEYS = ['now', 'status', 'unknowns', 'next_action', 'freedom', 'next_transition', 'next_commitment', 'obligations', 'firm_until', 'next_block'];

let server;
before(async () => {
  server = await startServer({ APP_PASSWORD: 'compat-password' });
  await clearSeed(server);
});
after(() => server?.stop());

test('an app from before this phase loads its lists and finds every field it reads', async () => {
  const { data: made } = await server.api('/tasks', { method: 'POST', body: { title: 'Write report', duration_minutes: 60 } });
  for (const p of ['/tasks', '/projects', '/events', '/schedule', '/settings', '/buddies', '/notifications', '/captures', '/revision', '/day', '/today']) {
    assert.equal((await server.api(p)).status, 200, p);
  }
  const { data: today } = await server.api('/today');
  for (const k of TODAY_KEYS) assert.ok(k in today, `today ${k}`);
  for (const k of ['kind', 'until', 'reason']) assert.ok(k in today.next_action, `next_action ${k}`);
  const { data: schedule } = await server.api('/schedule');
  assert.ok(schedule.blocks.some((b) => b.task_id === made.task.id), 'the new task is planned');
  for (const b of schedule.blocks) assert.deepEqual(Object.keys(b).sort(), BLOCK_KEYS);
  const { data: info } = await server.api('/day');
  assert.ok(info.days.find((d) => d.day === info.today), 'today is in GET /day');
});

test('its Mark done still works, and the reply\'s journal is only one more field', async () => {
  const { data: made } = await server.api('/tasks', { method: 'POST', body: { title: 'Expenses', duration_minutes: 30, deadline_ts: Date.now() + 48 * H } });
  // Phase 5 answered { task, schedule }; this phase adds `journal` and nothing else.
  assert.deepEqual(Object.keys(made).sort(), ['journal', 'schedule', 'task']);
  // A reminder's "Mark done" sends only the status, without a version.
  const done = await server.api(`/tasks/${made.task.id}`, { method: 'PATCH', body: { status: 'done' } });
  assert.equal(done.status, 200);
  assert.deepEqual(Object.keys(done.data).sort(), ['journal', 'schedule', 'task']);
  assert.deepEqual(Object.keys(done.data.journal).sort(), ['id', 'summary', 'undoable']);
  assert.equal(done.data.task.status, 'done');
  const { data: tasks } = await server.api('/tasks');
  assert.equal(tasks.find((t) => t.id === made.task.id).status, 'done');
  // A delete answered { schedule }; now { schedule, journal }.
  const gone = await server.api(`/tasks/${made.task.id}`, { method: 'DELETE' });
  assert.deepEqual(Object.keys(gone.data).sort(), ['journal', 'schedule']);
});
