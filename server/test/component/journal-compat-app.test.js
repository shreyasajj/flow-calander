// Component: a previous app against this server (phase-6 plan, A3). The requests a Phase 5 app
// build and its page send, signed in as the app is, against the real server process. Every list and
// field they read is still there; a write's reply has exactly one more field, `journal`, which they
// do not read; and a "Mark done" from a reminder still marks the task done.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from '../support/server.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const H = 60 * 60 * 1000;
/** What a block has had since Phase 3 (readPlan), and still has: nothing more. */
const BLOCK_KEYS = ['end_ts', 'id', 'kind', 'locked', 'seq', 'start_ts', 'status', 'task_id'];
/** What the Phase 5 app reads of GET /api/today (its widget glance, src/today.js; its reminders' dates). */
const TODAY_KEYS = ['now', 'status', 'unknowns', 'next_action', 'freedom', 'next_transition', 'next_commitment', 'obligations', 'firm_until', 'next_block'];

let server;
before(async () => {
  server = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'compat-password' });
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
  const { data: made } = await server.api('/tasks', { method: 'POST', body: { title: 'Expenses', duration_minutes: 30, deadline_ts: clock() + 48 * H } });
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

/** What the 6a page reads of GET /api/today beyond the app's keys (web/src at feat/undo: Today.jsx, App.jsx). */
const PAGE_6A_KEYS = ['zone', 'current', 'overload', 'can'];
/** What a 6a page and app read of a journal line in a write's reply. */
const JOURNAL_KEYS = ['id', 'summary', 'undoable'];

test('a 6a page and a 6a app, while a focus session runs, find every field they read, can reset the day and can mark its task done', async () => {
  const { data: made } = await server.api('/tasks', { method: 'POST', body: { title: 'Session task', duration_minutes: 90 } });
  // A 6b client (or a sentence) starts the session; the 6a page and app only read and write as before.
  const started = await server.api('/focus/start', { method: 'POST', body: { task_id: made.task.id } });
  assert.equal(started.status, 201);
  const sessionId = started.data.session.id;
  const { data: today } = await server.api('/today');
  for (const k of [...TODAY_KEYS, ...PAGE_6A_KEYS]) assert.ok(k in today, `today ${k}`);
  for (const k of ['undo', 'reset', 'take']) assert.equal(today.can[k], true, `can.${k}`);
  for (const k of ['kind', 'until', 'reason']) assert.ok(k in today.next_action, `next_action ${k}`);
  assert.deepEqual([today.next_action.kind, today.next_action.task_id], ['task', made.task.id], 'the session\'s task is the answer');
  assert.ok(today.next_action.reason.every((r) => typeof r.term === 'string'), 'every reason has a term (a 6a page skips one it does not know)');
  for (const b of (await server.api('/schedule')).data.blocks) assert.deepEqual(Object.keys(b).sort(), BLOCK_KEYS);
  // The 6a page's "Plan the rest of today again": accepted, and the session is still running.
  const reset = await server.api('/day/reset', { method: 'POST', body: {} });
  assert.equal(reset.status, 200);
  if (reset.data.journal) for (const k of JOURNAL_KEYS) assert.ok(k in reset.data.journal, `reset journal ${k}`);
  assert.equal((await server.api('/today')).data.session?.id, sessionId, 'the session survives the reset');
  // The 6a app's reminder "Mark done" (status only, no version): the task is done and the session ends with it.
  const done = await server.api(`/tasks/${made.task.id}`, { method: 'PATCH', body: { status: 'done' } });
  assert.equal(done.status, 200);
  assert.deepEqual(Object.keys(done.data).sort(), ['journal', 'schedule', 'task']);
  for (const k of JOURNAL_KEYS) assert.ok(k in done.data.journal, `done journal ${k}`);
  const after = (await server.api('/today')).data;
  assert.equal(after.session, null, 'no session runs on a task that is done');
  assert.equal(after.session_ended, null, 'only a session ended by the clock is shown as ended');
  for (const k of [...TODAY_KEYS, ...PAGE_6A_KEYS]) assert.ok(k in after, `today ${k} after`);
  // The 6a undo line takes the "Mark done" back: the task is open again, with the minutes it ran.
  const back = await server.api(`/journal/${done.data.journal.id}/undo`, { method: 'POST', body: {} });
  assert.equal(back.status, 200);
  assert.equal((await server.api('/tasks')).data.find((t) => t.id === made.task.id).status, 'todo');
});
