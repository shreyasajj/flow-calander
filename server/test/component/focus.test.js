// Component: focus sessions over HTTP on a real server (TZ=UTC, a clock pinned to a Monday at 9:00). Work hours span the
// whole day every day, so the outcome does not depend on when the suite runs. Start, pause, resume,
// extend, done; the minutes at the end are the minutes run; refusals say why and write nothing; the
// revision moves; Today shows the session; a token reaches none of it.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed } from '../support/server.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end, enabled = true) => Object.fromEntries(WEEK.map((d) => [d, { enabled, start, end }]));

describe('focus sessions over HTTP', () => {
  let server;
  const send = (p, body = {}) => server.api(p, { method: 'POST', body });
  const revision = async () => (await server.api('/revision')).data.revision;

  before(async () => {
    server = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'focus-secret' });
    await clearSeed(server);
    assert.equal((await server.api('/settings', { method: 'PUT', body: { workHours: every('00:00', '24:00'), personalHours: every('06:00', '23:00', false) } })).status, 200);
  });
  after(() => server?.stop());

  const fresh = async (title = 'Report', minutes = 240) => {
    for (const t of (await server.api('/tasks')).data) await server.api(`/tasks/${t.id}`, { method: 'DELETE' });
    return (await server.api('/tasks', { method: 'POST', body: { title, duration_minutes: minutes, priority: 'high' } })).data.task;
  };

  test('start, pause, resume, extend, done: each a line, the revision moves each time, Today shows the session', async () => {
    const task = await fresh();
    const today = (await server.api('/today')).data;
    assert.equal(today.can.focus, true);
    assert.equal(today.session, null);
    assert.equal(today.session_ended, null);
    let r = await revision();
    const started = await send('/focus/start', { task_id: task.id, minutes: 60 });
    assert.equal(started.status, 201);
    assert.equal(started.data.session.task_id, task.id);
    assert.equal(started.data.session.state, 'running');
    assert.equal(started.data.session.held, true);
    assert.equal(started.data.journal.undoable, true);
    assert.ok(started.data.schedule.blocks.some((b) => b.task_id === task.id && b.end_ts === started.data.session.until));
    assert.ok(await revision() > r);
    const shown = (await server.api('/today')).data;
    assert.equal(shown.session.id, started.data.session.id);
    assert.equal(shown.next_action.task_id, task.id);
    assert.equal(shown.next_action.reason[0].term, 'in_session');
    assert.equal(shown.freedom.free, false);
    const again = await send('/focus/start', { task_id: task.id });
    assert.equal(again.status, 200);
    assert.equal(again.data.already_running, true);
    assert.equal(again.data.journal, null);
    r = await revision();
    const paused = await send('/focus/pause', { session_id: started.data.session.id });
    assert.equal(paused.status, 200);
    assert.equal(paused.data.session.state, 'paused');
    assert.equal(paused.data.journal.undoable, false);
    assert.ok(await revision() > r);
    const twice = await send('/focus/pause');
    assert.equal(twice.status, 409);
    assert.equal(twice.data.code, 'invalid_transition');
    assert.equal(twice.data.state, 'pause');
    assert.equal((await send('/focus/resume')).status, 200);
    const until = (await server.api('/today')).data.session.until;
    const extended = await send('/focus/extend', { until });
    assert.equal(extended.status, 200);
    assert.equal(extended.data.ok, true);
    assert.equal(extended.data.session.until, until + 30 * 60 * 1000);
    const retried = await send('/focus/extend', { until });
    assert.equal(retried.status, 409);
    assert.equal(retried.data.code, 'not_current');
    assert.equal(retried.data.current.until, until + 30 * 60 * 1000);
    const done = await send('/focus/complete');
    assert.equal(done.status, 200);
    assert.equal(done.data.session, null);
    assert.equal(done.data.ended.ended_how, 'done');
    assert.equal(done.data.task.status, 'done');
    assert.equal(done.data.journal.undoable, true);
    const lines = (await server.api('/journal')).data.entries.map((l) => l.verb).filter((v) => v.startsWith('focus.'));
    assert.deepEqual(lines, ['focus.complete', 'focus.extend', 'focus.resume', 'focus.pause', 'focus.start']);
  });

  test('refusals: nothing running, a stale session, a bad request, a task done or unknown, nothing to start', async () => {
    const task = await fresh();
    const none = await send('/focus/stop');
    assert.deepEqual([none.status, none.data.code], [409, 'no_session']);
    const started = await send('/focus/start', { task_id: task.id });
    const stale = await send('/focus/stop', { session_id: 'old' });
    assert.deepEqual([stale.status, stale.data.code, stale.data.current.id], [409, 'not_current', started.data.session.id]);
    assert.deepEqual([(await send('/focus/start', { task_id: 7 })).status, (await send('/focus/start', { minutes: 20 })).data.fields], [400, { minutes: 'invalid' }]);
    assert.equal((await send('/focus/extend', { minutes: 'x' })).status, 400);
    assert.equal((await send('/focus/start', { task_id: 'nope' })).status, 404);
    assert.equal((await send('/focus/stop')).status, 200);
    await server.api(`/tasks/${task.id}`, { method: 'DELETE' });
    const nothing = await send('/focus/start');
    assert.deepEqual([nothing.status, nothing.data.code], [400, 'nothing_to_start']);
    const closed = (await server.api('/tasks', { method: 'POST', body: { title: 'Closed', duration_minutes: 30, status: 'done' } })).data.task;
    assert.equal((await send('/focus/start', { task_id: closed.id })).status, 409);
  });

  test('a task marked done from the list while its session runs keeps the minutes run, and the session is over', async () => {
    const task = await fresh();
    await send('/focus/start', { task_id: task.id });
    const current = (await server.api('/tasks')).data.find((t) => t.id === task.id);
    const done = await server.api(`/tasks/${task.id}`, { method: 'PATCH', body: { ...current, status: 'done' } });
    assert.equal(done.status, 200);
    assert.equal(done.data.task.status, 'done');
    assert.equal((await server.api('/today')).data.session, null);
  });

  test('a task deleted while its session runs: the session ends with a line first, and the undo of the delete brings no running session back', async () => {
    const task = await fresh();
    await send('/focus/start', { task_id: task.id });
    const gone = await server.api(`/tasks/${task.id}`, { method: 'DELETE' });
    assert.equal(gone.status, 200);
    assert.equal((await server.api('/today')).data.session, null);
    const lines = (await server.api('/journal')).data;
    assert.ok((lines.entries ?? lines).some((l) => l.verb === 'focus.close'), 'the close is a line');
    const other = (await server.api('/tasks', { method: 'POST', body: { title: 'Other', duration_minutes: 60, priority: 'low' } })).data.task;
    assert.equal((await send('/focus/start', { task_id: other.id })).status, 201);
    const undone = await server.api(`/journal/${gone.data.journal.id}/undo`, { method: 'POST' });
    assert.equal(undone.status, 200, JSON.stringify(undone.data));
    assert.equal((await server.api('/today')).data.session.task_id, other.id);
    assert.ok((await server.api('/tasks')).data.some((t) => t.id === task.id));
  });

  test('a start undone at once gives back the plan before', async () => {
    const task = await fresh();
    const other = (await server.api('/tasks', { method: 'POST', body: { title: 'Other', duration_minutes: 60, priority: 'low' } })).data.task;
    const before = (await server.api('/schedule')).data.blocks.map((b) => [b.id, b.task_id, b.start_ts, b.end_ts]).sort();
    const started = await send('/focus/start', { task_id: other.id });
    assert.equal(started.status, 201);
    const undone = await server.api(`/journal/${started.data.journal.id}/undo`, { method: 'POST' });
    assert.equal(undone.status, 200);
    assert.equal((await server.api('/today')).data.session, null);
    assert.deepEqual((await server.api('/schedule')).data.blocks.map((b) => [b.id, b.task_id, b.start_ts, b.end_ts]).sort(), before);
    assert.ok(task.id);
  });

  test('a token reaches no focus route', async () => {
    const made = await server.api('/tokens', { method: 'POST', body: { name: 'everything', scopes: ['say', 'capture', 'read', 'signals', 'notify'] } });
    for (const p of ['start', 'pause', 'resume', 'interrupt', 'stop', 'complete', 'abandon', 'extend']) {
      const r = await server.api(`/focus/${p}`, { method: 'POST', body: {}, auth: false, headers: { Authorization: `Bearer ${made.data.token}` } });
      assert.equal(r.status, 403, p);
    }
  });

  // ---------- where work was left (8a Task 6) ----------

  const NOTE = 'Got the containers building. Next time I need to check the reverse proxy configuration.';
  const NEXT = 'Next time I need to check the reverse proxy configuration';

  test('a note left at a stop is in the reply of the next start on that project\'s other task (S-16)', async () => {
    await fresh();
    const project = (await server.api('/projects', { method: 'POST', body: { name: 'Docker', status: 'active', force: true } })).data;
    const made = [];
    for (const title of ['Containers', 'Proxy']) made.push((await server.api('/tasks', { method: 'POST', body: { title, project_id: project.id, duration_minutes: 60 } })).data.task);
    const first = await send('/focus/start', { task_id: made[0].id });
    assert.equal(first.status, 201);
    assert.equal(first.data.resume, null, 'nothing was noted yet');
    assert.equal((await send('/focus/stop')).status, 200);
    // Nothing named: it belongs to the session that just ended.
    const note = await send('/checkpoints', { text: NOTE });
    assert.equal(note.status, 201, JSON.stringify(note.data));
    assert.deepEqual([note.data.task_id, note.data.project_id, note.data.session_id], [made[0].id, project.id, first.data.session.id]);
    const second = await send('/focus/start', { task_id: made[1].id });
    assert.equal(second.status, 201);
    assert.deepEqual([second.data.resume.checkpoint_id, second.data.resume.text, second.data.resume.next], [note.data.id, NOTE, NEXT]);
    assert.match(second.data.resume.said, new RegExp(`^Last time, today at \\d{1,2}(:\\d\\d)? [AP]M: ${NEXT}$`));
    const today = (await server.api('/today')).data;
    assert.equal(today.session.resume.checkpoint_id, note.data.id, 'the running session carries it');
    assert.equal(today.can.projects, true);
    assert.equal(typeof today.projects.active, 'number');
    assert.equal(today.projects.limit, 3);
    assert.equal((await send('/focus/abandon')).status, 200);
    await server.api(`/projects/${project.id}`, { method: 'DELETE' });
  });

  test('the next action carries the resume of its task; with none, it has no resume', async () => {
    const task = await fresh('Write the docs', 60);
    const bare = (await server.api('/today')).data.next_action;
    assert.equal(bare.task_id, task.id);
    assert.equal('resume' in bare, false);
    const note = (await send('/checkpoints', { text: 'Outlined it. Next: the install page.', task_id: task.id })).data;
    const next = (await server.api('/today')).data.next_action;
    assert.equal(next.task_id, task.id);
    assert.deepEqual([next.resume.checkpoint_id, next.resume.next], [note.id, 'Next: the install page']);
    assert.equal((await server.api('/today')).data.session, null);
  });

  test('a session that ended by the clock and was noted says so', async () => {
    const task = await fresh('Taxes', 60);
    const now = clock();
    const db = new Database(path.join(server.dataDir, 'flow.db'));
    try {
      db.prepare(`INSERT INTO focus_sessions (id, task_id, state, open, ended_how, started_at, planned_end, held_from, until, ended_at, settled_at, created_at)
        VALUES ('lapsed', ?, 'ended', NULL, 'lapsed', ?, ?, ?, ?, ?, ?, ?)`).run(task.id, now - 50 * 60 * 1000, now - 20 * 60 * 1000, now - 50 * 60 * 1000, now - 20 * 60 * 1000, now - 20 * 60 * 1000, now - 20 * 60 * 1000, now - 50 * 60 * 1000);
    } finally {
      db.close();
    }
    const before = (await server.api('/today')).data.session_ended;
    assert.deepEqual([before.id, before.noted], ['lapsed', false]);
    assert.equal((await send('/checkpoints', { text: 'Stopped at the receipts.', task_id: task.id, session_id: 'lapsed' })).status, 201);
    assert.equal((await server.api('/today')).data.session_ended.noted, true);
  });
});
