// Component: waiting over HTTP (Phase 8b Task 15b). A wait set and cleared on a task is one act that
// replans inside itself (PJ18, PJ25); the task says why it is not planned, on the task (PJ19); every
// path that finishes the awaited task plans the one after it in that same reply, and every path that
// opens it again takes the block back; a date is never hidden by a wait; an older client's edit
// changes no wait (PJ26); every refusal writes nothing. The tests look at blocks, never at input ids.
// The day is all working hours, so a planned task has a block whatever the hour the suite runs.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, settled } from '../support/server.js';
import { pinnedClock, runningFrom } from '../support/clock.js';

/** A Monday, 9 AM UTC: the server runs on from here (pinnedClock), and the fixtures' dates are read from the same clock. */
const NOW = Date.UTC(2030, 2, 4, 9);
/** The test's reading of the pinned server's clock (set where the server is started). */
let clock = runningFrom(NOW);

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-waiting-'));
let server;

const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end, enabled = true) => Object.fromEntries(WEEK.map((d) => [d, { enabled, start, end }]));

before(async () => {
  // The tick runs once at start-up and not again during the file.
  clock = runningFrom(NOW);
  server = await startServer({ TICK_MS: String(60 * MIN), ...pinnedClock(NOW) }, { dataDir });
  await clearSeed(server);
  for (const p of (await server.api('/projects')).data) await server.api(`/projects/${p.id}`, { method: 'DELETE' });
  assert.equal((await server.api('/settings', { method: 'PUT', body: { workHours: every('00:00', '24:00'), personalHours: every('06:00', '23:00', false) } })).status, 200);
});
after(async () => {
  await server?.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function read(fn) {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
function write(fn) {
  const db = new Database(path.join(dataDir, 'flow.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const send = (method, p, body) => server.api(p, { method, body });
const task = async (title, fields = {}) => (await send('POST', '/tasks', { title, duration_minutes: 60, ...fields })).data.task;
const patch = (id, body) => send('PATCH', `/tasks/${id}`, body);
const planned = (schedule, id) => schedule.blocks.some((b) => b.task_id === id && b.end_ts > clock());
const storedBlocks = (id) => read((db) => db.prepare('SELECT COUNT(*) AS n FROM schedule_blocks WHERE task_id = ? AND end_ts > ?').get(id, clock()).n);
const listed = async (id) => (await server.api('/tasks')).data.find((t) => t.id === id);
const lines = () => read((db) => db.prepare('SELECT COUNT(*) AS n FROM journal').get().n);
const row = (id) => read((db) => db.prepare('SELECT waiting_on, waiting_since, follow_up_ts, after_task_id FROM tasks WHERE id = ?').get(id));
const undo = (journal) => send('POST', `/journal/${journal.id}/undo`);
/** Every table's rows and the revision. */
const everything = async () => {
  await settled(server);
  const tables = read((db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => t.name));
  return { rows: read((db) => Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all()]))), revision: (await server.api('/revision')).data };
};
const cleanup = async (ids) => {
  for (const id of ids) await send('DELETE', `/tasks/${id}`);
};

describe('a wait on a person', () => {
  test('marking a task as waiting on Sam: one line "‘Report’ waits on Sam", its block is gone from the reply\'s schedule, and GET /api/tasks says not_planned waiting', async () => {
    const t = await task('Report');
    assert.ok(storedBlocks(t.id), 'planned before');
    const before = await lines();
    const r = await patch(t.id, { waiting_on: '  Sam ' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(await lines(), before + 1, 'one line');
    assert.deepEqual([r.data.journal.summary, read((db) => db.prepare('SELECT verb FROM journal WHERE id = ?').get(r.data.journal.id).verb)], ['‘Report’ waits on Sam', 'task.wait']);
    assert.equal(planned(r.data.schedule, t.id), false, 'no block in the reply');
    assert.equal(storedBlocks(t.id), 0);
    assert.equal(r.data.task.waiting_on, 'Sam');
    assert.ok(r.data.task.waiting_since > 0);
    assert.deepEqual(r.data.task.not_planned, { reason: 'waiting' });
    assert.deepEqual(r.data.task.waiting, { on: 'Sam', after: null, since: r.data.task.waiting_since, follow_up_ts: null, planned: false, circular: false });
    const seen = await listed(t.id);
    assert.deepEqual([seen.not_planned, seen.waiting.on], [{ reason: 'waiting' }, 'Sam']);
    assert.deepEqual(r.data.schedule.issues.filter((i) => i.task_id === t.id), [], 'not reported as without room');
    await cleanup([t.id]);
  });

  test('It\'s here (waiting_on null): one line, a block in the reply, no not_planned', async () => {
    const t = await task('Invoice');
    await patch(t.id, { waiting_on: 'Ann', follow_up_ts: clock() + DAY });
    const before = await lines();
    const r = await patch(t.id, { waiting_on: null });
    assert.equal(r.status, 200);
    assert.equal(await lines(), before + 1);
    assert.deepEqual([r.data.journal.summary, read((db) => db.prepare('SELECT verb FROM journal WHERE id = ?').get(r.data.journal.id).verb)], ['‘Invoice’ no longer waits', 'task.release']);
    assert.ok(planned(r.data.schedule, t.id), 'a block in the reply');
    assert.deepEqual(row(t.id), { waiting_on: null, waiting_since: null, follow_up_ts: null, after_task_id: null }, 'the follow-up cleared with it');
    assert.equal(r.data.task.not_planned, undefined);
    assert.equal(r.data.task.waiting, undefined);
    await cleanup([t.id]);
  });

  test('undo of each gives the columns and the blocks back; a second undo is refused', async () => {
    const t = await task('Slides');
    const plain = row(t.id);
    const waited = await patch(t.id, { waiting_on: 'Sam', follow_up_ts: clock() + 2 * DAY });
    const waiting = row(t.id);
    const back = await undo(waited.data.journal);
    assert.equal(back.status, 200, JSON.stringify(back.data));
    assert.deepEqual(row(t.id), plain);
    assert.ok(planned(back.data.schedule, t.id), 'planned again');
    assert.equal((await undo(waited.data.journal)).status, 409, 'a second undo is refused');
    const again = await patch(t.id, { waiting_on: 'Sam', follow_up_ts: clock() + 2 * DAY });
    const released = await patch(t.id, { waiting_on: null });
    const undone = await undo(released.data.journal);
    assert.equal(undone.status, 200);
    assert.deepEqual({ ...row(t.id), waiting_since: null }, { ...waiting, waiting_since: null, follow_up_ts: row(t.id).follow_up_ts });
    assert.equal(row(t.id).waiting_since, again.data.task.waiting_since, 'the wait as it was');
    assert.equal(planned(undone.data.schedule, t.id), false, 'waits again, no block');
    assert.equal((await undo(released.data.journal)).status, 409);
    await cleanup([t.id]);
  });

  test('a dated task marked as waiting keeps its block and its obligation, carries waiting.planned true, and has no not_planned', async () => {
    const t = await task('Tax return', { deadline_ts: clock() + 2 * DAY, deadline_kind: 'hard' });
    const obligation = async () => (await server.api('/obligations')).data.obligations.find((o) => o.id === t.id);
    const was = await obligation();
    assert.ok(was, 'owed before');
    const r = await patch(t.id, { waiting_on: 'the bank' });
    assert.ok(planned(r.data.schedule, t.id), 'its block stays');
    assert.equal(r.data.task.not_planned, undefined);
    assert.equal(r.data.task.waiting.planned, true);
    const now = await obligation();
    assert.deepEqual([now.id, now.deadline_ts, now.class], [was.id, was.deadline_ts, was.class], 'its obligation stays');
    await cleanup([t.id]);
  });

  test('a waiting task whose project is also paused says waiting, with the project beside it', async () => {
    const p = (await send('POST', '/projects', { name: 'Garden' })).data;
    const t = await task('Fence', { project_id: p.id });
    await patch(t.id, { waiting_on: 'the builder' });
    await send('PATCH', `/projects/${p.id}`, { status: 'paused' });
    assert.deepEqual((await listed(t.id)).not_planned, { reason: 'waiting', project: { id: p.id, name: 'Garden' } });
    await send('PATCH', `/projects/${p.id}`, { status: 'active' });
    assert.deepEqual((await listed(t.id)).not_planned, { reason: 'waiting' });
    await cleanup([t.id]);
    await send('DELETE', `/projects/${p.id}`);
  });

  test('a session started on a waiting task: planned while the session is open, not after the stop', async () => {
    const t = await task('Draft letter');
    await patch(t.id, { waiting_on: 'Sam' });
    const started = await send('POST', '/focus/start', { task_id: t.id });
    assert.equal(started.status, 201, JSON.stringify(started.data));
    const open = await listed(t.id);
    assert.equal(open.not_planned, undefined, 'held by its session');
    assert.equal(open.waiting.planned, true);
    const stopped = await send('POST', '/focus/stop', {});
    assert.equal(stopped.status, 200);
    assert.deepEqual((await listed(t.id)).not_planned, { reason: 'waiting' });
    assert.equal(storedBlocks(t.id), 0, 'no block after the stop');
    await cleanup([t.id]);
  });

  test('an older client\'s PATCH with a title alone changes no waiting column', async () => {
    const t = await task('Receipts');
    await patch(t.id, { waiting_on: 'Sam', follow_up_ts: clock() + DAY });
    const before = row(t.id);
    const r = await patch(t.id, { title: 'Receipts 2026' });
    assert.equal(r.status, 200);
    assert.deepEqual(row(t.id), before);
    assert.equal(read((db) => db.prepare('SELECT verb FROM journal WHERE id = ?').get(r.data.journal.id).verb), 'task.update');
    // A POST naming none of them makes a task that waits on nothing.
    const plain = await task('Plain');
    assert.deepEqual(row(plain.id), { waiting_on: null, waiting_since: null, follow_up_ts: null, after_task_id: null });
    await cleanup([t.id, plain.id]);
  });

  test('the same waiting_on sent twice writes once', async () => {
    const t = await task('Quote');
    await patch(t.id, { waiting_on: 'Sam' });
    const before = await lines();
    const r = await patch(t.id, { waiting_on: 'Sam' });
    assert.equal(r.status, 200);
    assert.equal(r.data.journal, null);
    assert.equal(await lines(), before);
    await cleanup([t.id]);
  });

  test('a wait mixed with another field is the task.update it was, with "waiting" among its words; a follow-up alone is task.wait', async () => {
    const t = await task('Contract');
    const mixed = await patch(t.id, { title: 'Contract v2', waiting_on: 'Legal' });
    assert.deepEqual([mixed.data.journal.summary, read((db) => db.prepare('SELECT verb FROM journal WHERE id = ?').get(mixed.data.journal.id).verb)], ['‘Contract v2’ changed: title, waiting', 'task.update']);
    const at = new Date(clock() + 3 * DAY).setHours(10, 0, 0, 0);
    const follow = await patch(t.id, { follow_up_ts: at });
    assert.equal(read((db) => db.prepare('SELECT verb FROM journal WHERE id = ?').get(follow.data.journal.id).verb), 'task.wait');
    assert.match(follow.data.journal.summary, /^Follow-up for ‘Contract v2’ on \w+ \d+ \w+$/);
    await cleanup([t.id]);
  });
});

describe('a wait on a task', () => {
  /** A task "after" another: the awaited one planned, the other not. */
  const pair = async (fields = {}) => {
    const draft = await task('Draft', fields);
    const review = await task('Review', { after_task_id: draft.id });
    assert.equal(review.waiting.after.id, draft.id);
    assert.deepEqual(review.not_planned, { reason: 'waiting' });
    assert.equal(storedBlocks(review.id), 0, 'made waiting: no block');
    return { draft, review };
  };

  test('the awaited task marked done by PATCH: the task after it has a block in that reply', async () => {
    const { draft, review } = await pair();
    const r = await patch(draft.id, { status: 'done' });
    assert.ok(planned(r.data.schedule, review.id));
    assert.equal((await listed(review.id)).not_planned, undefined);
    await cleanup([draft.id, review.id]);
  });

  test('the awaited task marked done by a session completed: the task after it has a block in that reply', async () => {
    const { draft, review } = await pair();
    assert.equal((await send('POST', '/focus/start', { task_id: draft.id })).status, 201);
    const r = await send('POST', '/focus/complete', {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(planned(r.data.schedule, review.id));
    await cleanup([draft.id, review.id]);
  });

  test('the awaited task marked done after its session lapsed: the task after it has a block in that reply', async () => {
    const { draft, review } = await pair();
    const now = clock();
    write((db) => db.prepare(`INSERT INTO focus_sessions (id, task_id, state, open, ended_how, started_at, planned_end, held_from, until, ended_at, settled_at, created_at)
      VALUES ('lapsed-w', ?, 'ended', NULL, 'lapsed', ?, ?, ?, ?, ?, ?, ?)`).run(draft.id, now - 50 * MIN, now - 20 * MIN, now - 50 * MIN, now - 20 * MIN, now - 20 * MIN, now - 20 * MIN, now - 50 * MIN));
    const r = await send('POST', '/focus/complete', {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.already_ended, true);
    assert.ok(planned(r.data.schedule, review.id));
    await cleanup([draft.id, review.id]);
  });

  test('the awaited task marked done by a nudge\'s Done: the task after it has a block in that reply', async () => {
    const { draft, review } = await pair();
    const now = clock();
    write((db) => {
      db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, estimated, due_at, expires_at, title, body, detail, reason, status, quiet, sent_at, created_at, updated_at)
        VALUES ('wn1', 'test:wn1', 'up_next', 'task', ?, NULL, 1, 0, ?, ?, 'Up next', 'b', 'd', '[]', 'sent', 0, ?, ?, ?)`).run(draft.id, now - MIN, now + H, now - MIN, now - MIN, now - MIN);
      db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status, attempts, sent_at) VALUES ('wn1', 'in_app', 'sent', 1, ?)").run(now - MIN);
    });
    const r = await send('POST', '/nudges/answer', { id: 'wn1', verb: 'done' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(planned(r.data.schedule, review.id));
    await cleanup([draft.id, review.id]);
  });

  test('the awaited task marked done with its project finished: the task after it has a block in that reply', async () => {
    const p = (await send('POST', '/projects', { name: 'Kitchen' })).data;
    const { draft, review } = await pair({ project_id: p.id, deadline_ts: clock() + 3 * DAY });
    const r = await send('PATCH', `/projects/${p.id}`, { status: 'done', dated: 'done' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(read((db) => db.prepare('SELECT status FROM tasks WHERE id = ?').get(draft.id).status), 'done');
    assert.ok(planned(r.data.schedule, review.id));
    await cleanup([draft.id, review.id]);
    await send('DELETE', `/projects/${p.id}`);
  });

  test('the awaited task reopened, and its completion undone: the task after it has no block', async () => {
    const { draft, review } = await pair();
    const done = await patch(draft.id, { status: 'done' });
    assert.ok(planned(done.data.schedule, review.id));
    const reopened = await patch(draft.id, { status: 'todo' });
    assert.equal(planned(reopened.data.schedule, review.id), false, 'reopened: it waits again');
    const doneAgain = await patch(draft.id, { status: 'done' });
    assert.ok(planned(doneAgain.data.schedule, review.id));
    const undone = await undo(doneAgain.data.journal);
    assert.equal(undone.status, 200);
    assert.equal(planned(undone.data.schedule, review.id), false, 'the completion undone: it waits again');
    await cleanup([draft.id, review.id]);
  });

  test('the awaited task deleted: planned; the deletion undone: not planned', async () => {
    const { draft, review } = await pair();
    const gone = await send('DELETE', `/tasks/${draft.id}`);
    assert.ok(planned(gone.data.schedule, review.id));
    assert.equal(row(review.id).after_task_id, draft.id, 'nothing written on the task after it');
    assert.equal((await listed(review.id)).waiting, undefined);
    const back = await undo(gone.data.journal);
    assert.equal(back.status, 200);
    assert.equal(planned(back.data.schedule, review.id), false);
    assert.deepEqual((await listed(review.id)).not_planned, { reason: 'waiting' });
    await cleanup([draft.id, review.id]);
  });

  test('after the awaited task is deleted, a wait on a person is set and cleared on the task after it (its line names no deleted task)', async () => {
    const { draft, review } = await pair();
    await send('DELETE', `/tasks/${draft.id}`);
    const on = await patch(review.id, { waiting_on: 'Sam' });
    assert.equal(on.status, 200, JSON.stringify(on.data));
    const line = (id) => read((db) => db.prepare('SELECT verb, summary FROM journal WHERE id = ?').get(id));
    assert.deepEqual(line(on.data.journal.id), { verb: 'task.wait', summary: '‘Review’ waits on Sam' });
    const off = await patch(review.id, { waiting_on: null });
    assert.deepEqual(line(off.data.journal.id), { verb: 'task.release', summary: '‘Review’ no longer waits' });
    await cleanup([review.id]);
  });

  test('clearing after_task_id plans it in that reply, as task.release', async () => {
    const { draft, review } = await pair();
    const r = await patch(review.id, { after_task_id: null });
    assert.ok(planned(r.data.schedule, review.id));
    assert.equal(read((db) => db.prepare('SELECT verb FROM journal WHERE id = ?').get(r.data.journal.id).verb), 'task.release');
    await cleanup([draft.id, review.id]);
  });

  test('a circle brought back by an undo blocks nothing: both planned, both marked circular', async () => {
    const a = await task('Alpha');
    const b = await task('Beta', { after_task_id: a.id });
    const cleared = await patch(b.id, { after_task_id: null });
    assert.equal((await patch(a.id, { after_task_id: b.id })).status, 200);
    const back = await undo(cleared.data.journal);
    assert.equal(back.status, 200, JSON.stringify(back.data));
    assert.ok(planned(back.data.schedule, a.id) && planned(back.data.schedule, b.id), 'a circle blocks nothing');
    for (const [t, other] of [[a, b], [b, a]]) {
      const seen = await listed(t.id);
      assert.equal(seen.not_planned, undefined);
      assert.deepEqual(seen.waiting, { on: null, after: { id: other.id, title: other.title }, since: seen.waiting_since, follow_up_ts: null, planned: true, circular: true });
    }
    await cleanup([a.id, b.id]);
  });
});

describe('every refusal of section D writes nothing', () => {
  test('each field and each word', async () => {
    const a = await task('Alpha');
    const b = await task('Beta', { after_task_id: a.id });
    const closed = await task('Closed');
    await patch(closed.id, { status: 'done' });
    const chain = [];
    for (let i = 0; i <= 50; i++) chain.push(await task(`Link ${i}`, i ? { after_task_id: chain[i - 1].id } : {}));
    const longest = await task('Too far');
    const cases = [
      [a.id, { waiting_on: '' }, 'waiting_on', 'invalid'],
      [a.id, { waiting_on: 'x'.repeat(121) }, 'waiting_on', 'invalid'],
      [a.id, { waiting_on: 7 }, 'waiting_on', 'invalid'],
      [a.id, { follow_up_ts: clock() + DAY }, 'follow_up_ts', 'needs_waiting_on'],
      [a.id, { waiting_on: 'Sam', follow_up_ts: clock() - MIN }, 'follow_up_ts', 'invalid'],
      [a.id, { waiting_on: 'Sam', follow_up_ts: 'Friday' }, 'follow_up_ts', 'invalid'],
      [a.id, { waiting_on: 'Sam', follow_up_ts: clock() + 367 * DAY }, 'follow_up_ts', 'invalid'],
      [a.id, { waiting_on: '', follow_up_ts: clock() + DAY }, 'waiting_on', 'invalid'],
      [a.id, { after_task_id: a.id }, 'after_task_id', 'circular'],
      [a.id, { after_task_id: b.id }, 'after_task_id', 'circular'],
      [a.id, { after_task_id: closed.id }, 'after_task_id', 'closed'],
      [a.id, { after_task_id: 'no-such-task' }, 'after_task_id', 'invalid'],
      [longest.id, { after_task_id: chain.at(-1).id }, 'after_task_id', 'too_long'],
    ];
    for (const [id, body, field, word] of cases) {
      const before = await everything();
      const r = await patch(id, body);
      assert.deepEqual([r.status, r.data.code, r.data.fields], [400, 'invalid_request', { [field]: word }], JSON.stringify(body));
      assert.deepEqual(await everything(), before, `${JSON.stringify(body)} wrote nothing`);
    }
    // A POST is refused the same way, and makes no task.
    const before = await everything();
    const made = await send('POST', '/tasks', { title: 'New', after_task_id: closed.id });
    assert.deepEqual([made.status, made.data.fields], [400, { after_task_id: 'closed' }]);
    assert.deepEqual(await everything(), before);
    // waiting_since is never read from a body.
    const since = await patch(a.id, { waiting_since: 5 });
    assert.equal(since.status, 200);
    assert.equal(row(a.id).waiting_since, null);
    // Fifty links down is accepted.
    assert.equal((await patch(longest.id, { after_task_id: chain.at(-2).id })).status, 200);
    await cleanup([a.id, b.id, closed.id, longest.id, ...chain.map((t) => t.id)]);
  });
});
