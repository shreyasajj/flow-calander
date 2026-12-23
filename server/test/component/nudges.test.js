// Component: the tick says what the plan calls for, in Flow's own list (docs/superpowers/plans/
// 2026-12-12-phase-7.md, Task 10). A real server with a short tick and a clock pinned to a Monday: a meeting
// added after the first pass is said once however many ticks pass and across a restart; moving it
// withdraws what was waiting; a pass writes only its own tables; the revision moves only when
// something is said; a buddy's message is in the list at once; and the old list keeps the fields a
// 6b page reads. Then the routes (Task 11), on a server whose tick has passed once at start-up and not
// again, with rows written beside it so each answer meets the row it was given: each route's happy
// path and each refusal, quiet, "why", Today's line, and reads that write nothing (N17). Nothing here
// depends on the time of day: a leave passes every context, and the rows are written as they are.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, quiet, waitFor } from '../support/server.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const MIN = 60 * 1000;
const TICK = { TICK_MS: '150' };
let dataDir;
let server;

const readOnly = (read) => {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
};
const kv = (key) => readOnly((db) => db.prepare('SELECT value FROM kv WHERE key = ?').get(key)?.value);
const rows = () => readOnly((db) => db.prepare('SELECT * FROM nudges ORDER BY rowid').all());
const deliveries = () => readOnly((db) => db.prepare('SELECT * FROM nudge_deliveries ORDER BY rowid').all());
const OTHER = ['tasks', 'projects', 'events', 'schedule_blocks', 'focus_sessions', 'day_state', 'captures', 'settings', 'profile', 'plans', 'notifications', 'journal'];
const ticks = (n) => new Promise((r) => setTimeout(r, n * Number(TICK.TICK_MS)));
const said = (key) => rows().filter((n) => n.key === key && n.status === 'sent');

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-nudges-'));
  server = await startServer({ ...pinnedClock(clock), ...TICK }, { dataDir });
  await clearSeed(server);
  assert.equal((await server.api('/profile', { method: 'PUT', body: { values: { 'nudge.lead_minutes': 10 } } })).status, 200);
  await waitFor(() => kv('nudges_armed_at'), { what: 'the first pass' });
});
after(async () => {
  await server?.stop();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

test('a meeting added after the first pass is said once, however many ticks pass, and once across a restart', async () => {
  const start = clock() + 6 * MIN;
  const { data: { event } } = await server.api('/events', { method: 'POST', body: { title: 'Standup', start_ts: start, end_ts: start + 15 * MIN } });
  const key = `leave:${event.id}:${start}`;
  await waitFor(() => said(key).length === 1, { what: 'the leave to be said' });
  const { revision, waiting } = (await server.api('/revision')).data;
  assert.equal(typeof waiting, 'number', 'the revision carries what waits (7b)');
  await ticks(6);
  assert.equal(said(key).length, 1);
  const row = said(key)[0];
  assert.equal(row.kind, 'leave');
  assert.equal(row.quiet, 0, 'a leave sounds');
  assert.equal(row.title, 'Starting soon');
  assert.match(row.detail, /Standup/);
  assert.deepEqual(deliveries().filter((d) => d.nudge_id === row.id).map((d) => [d.channel, d.status]), [['in_app', 'sent']]);
  assert.deepEqual((await server.api('/revision')).data, { revision, waiting }, 'passes that say nothing and change nothing that waits move neither number');

  await server.stop();
  server = await startServer({ ...pinnedClock(clock), ...TICK }, { dataDir });
  await ticks(6);
  assert.equal(said(key).length, 1, 'a restart does not say it again');
  assert.equal(deliveries().filter((d) => d.nudge_id === row.id).length, 1);

  const { data: list } = await server.api('/notifications');
  const shown = list.find((n) => n.id === row.id);
  assert.ok(shown, 'what was said is in the old list');
  assert.equal(shown.message, row.detail);
  await server.api(`/events/${event.id}`, { method: 'DELETE' });
});

test('a meeting that moves before its nudge is due: the one waiting is withdrawn and the new time is the one kept', async () => {
  const start = clock() + 60 * MIN;
  const { data: { event } } = await server.api('/events', { method: 'POST', body: { title: 'Review', start_ts: start, end_ts: start + 30 * MIN } });
  const first = `leave:${event.id}:${start}`;
  await waitFor(() => rows().find((n) => n.key === first)?.status === 'pending', { what: 'the leave to wait' });
  const later = start + 30 * MIN;
  assert.equal((await server.api(`/events/${event.id}`, { method: 'PATCH', body: { start_ts: later, end_ts: later + 30 * MIN } })).status, 200);
  const second = `leave:${event.id}:${later}`;
  await waitFor(() => rows().find((n) => n.key === second)?.status === 'pending', { what: 'the new leave to wait' });
  const old = rows().find((n) => n.key === first);
  assert.equal(old.status, 'withdrawn');
  assert.equal(old.sent_at, null, 'never said');
  assert.equal(rows().find((n) => n.key === second).due_at, later - 10 * MIN);
  await server.api(`/events/${event.id}`, { method: 'DELETE' });
});

test('a pass writes only its own tables', async () => {
  // Triggers record every write, in order: a pass's own writes run from its first (kv nudges_at) to
  // the tick's end, in one transaction, and nothing else runs meanwhile (the server is synchronous).
  // What the tick's plan job writes before the pass is not the pass's.
  const write = (fn) => {
    const db = new Database(path.join(dataDir, 'flow.db'));
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  write((db) => {
    db.exec('CREATE TABLE IF NOT EXISTS probe_writes (seq INTEGER PRIMARY KEY, tbl TEXT, op TEXT, key TEXT)');
    for (const t of [...OTHER, 'nudges', 'nudge_deliveries']) {
      for (const op of ['INSERT', 'UPDATE', 'DELETE']) db.exec(`CREATE TRIGGER IF NOT EXISTS probe_${t}_${op} AFTER ${op} ON "${t}" BEGIN INSERT INTO probe_writes (tbl, op) VALUES ('${t}', '${op}'); END;`);
    }
    for (const op of ['INSERT', 'UPDATE']) db.exec(`CREATE TRIGGER IF NOT EXISTS probe_kv_${op} AFTER ${op} ON kv BEGIN INSERT INTO probe_writes (tbl, op, key) VALUES ('kv', '${op}', NEW.key); END;`);
  });
  const start = clock() + 7 * MIN;
  const { data: { event } } = await server.api('/events', { method: 'POST', body: { title: 'Call', start_ts: start, end_ts: start + 15 * MIN } });
  await waitFor(() => said(`leave:${event.id}:${start}`).length === 1, { what: 'the call to be said' });
  await ticks(6);
  const log = readOnly((db) => db.prepare('SELECT tbl, op, key FROM probe_writes ORDER BY seq').all());
  write((db) => {
    for (const t of [...OTHER, 'nudges', 'nudge_deliveries', 'kv']) for (const op of ['INSERT', 'UPDATE', 'DELETE']) db.exec(`DROP TRIGGER IF EXISTS probe_${t}_${op}`);
    db.exec('DROP TABLE probe_writes');
  });
  // The pass that said the call: from its mark to its delivery, its own tables only (what the tick's
  // plan job writes comes before a mark, or after a pass's last write, never between).
  const OWN = new Set(['nudges', 'nudge_deliveries', 'kv']);
  const delivered = log.findIndex((w) => w.tbl === 'nudge_deliveries');
  assert.ok(delivered > 0, 'the call was said after the triggers were set');
  const mark = log.slice(0, delivered).findLastIndex((w) => w.tbl === 'kv' && w.key === 'nudges_at');
  assert.ok(mark >= 0, 'the pass marked its start');
  assert.deepEqual(log.slice(mark, delivered).filter((w) => !OWN.has(w.tbl)), [], 'saying it touched no table but its own');
  assert.ok(log.slice(mark, delivered).some((w) => w.tbl === 'nudges' && w.op === 'INSERT'), 'the window holds the pass\'s own rows');
  await server.api(`/events/${event.id}`, { method: 'DELETE' });
});

/** The event of the answered leave, removed once the old list has been read. */
let checkIn;
test('a nudge a real pass said is answered: OK answers it, the bell counts it no more, and the same answer again reports the first', async () => {
  const start = clock() + 6 * MIN;
  const { data: { event } } = await server.api('/events', { method: 'POST', body: { title: 'Check-in', start_ts: start, end_ts: start + 15 * MIN } });
  const key = `leave:${event.id}:${start}`;
  await waitFor(() => said(key).length === 1, { what: 'the leave to be said by the tick' });
  const id = said(key)[0].id;
  const listed = (await server.api('/nudges')).data;
  assert.ok(listed.nudges.some((n) => n.id === id && n.actions.map((a) => a.verb).join() === 'ack'));
  const unread = listed.unread;
  const first = await server.api('/nudges/answer', { method: 'POST', body: { id, verb: 'ack', via: 'page' } });
  assert.equal(first.status, 200);
  assert.deepEqual([first.data.ok, first.data.already, first.data.nudge.status, first.data.nudge.answer], [true, false, 'answered', 'ack']);
  assert.equal((await server.api('/nudges')).data.unread, unread - 1);
  const again = await server.api('/nudges/answer', { method: 'POST', body: { id, verb: 'ack', via: 'phone' } });
  assert.deepEqual([again.status, again.data.already, again.data.nudge.answered_via], [200, true, 'page']);
  await ticks(4);
  assert.equal(rows().find((n) => n.id === id).status, 'answered', 'the passes after leave the answer as it is');
  // Kept for the old list below: a nudge about an event that is gone is not listed at all.
  checkIn = event.id;
});

test('a buddy\'s message is in the list at once, as a said and quiet nudge', async () => {
  const { data: buddy } = await server.api('/buddies', { method: 'POST', body: { name: 'Sam', url: 'https://flow.sam.example/', secret: 'nudges-component-secret' } });
  const r = await fetch(`${server.url}/api/federation/propose`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-flow-secret': 'nudges-component-secret' },
    body: JSON.stringify({ title: 'Tiles', duration_minutes: 30, category: 'personal' }),
  });
  assert.equal(r.status, 200);
  const { data: list } = await server.api('/notifications');
  assert.match(list[0].message, /Sam added “Tiles” to your schedule/);
  const row = rows().find((n) => n.id === list[0].id);
  assert.deepEqual([row.kind, row.status, row.quiet, JSON.parse(row.reason).tone], ['message', 'sent', 1, 'success']);
  const task = (await server.api('/tasks')).data.find((t) => t.title === 'Tiles');
  await server.api(`/tasks/${task.id}`, { method: 'DELETE' });
  await server.api(`/buddies/${buddy.id}`, { method: 'DELETE' });
});

test('a 6b page finds every field it reads in the old list, and read and clear work as before', async () => {
  const { data: list } = await server.api('/notifications');
  assert.ok(list.length >= 2);
  for (const n of list) {
    assert.equal(typeof n.id, 'string');
    assert.equal(typeof n.message, 'string');
    assert.ok(['info', 'success', 'warning', 'error'].includes(n.kind), n.kind);
    assert.ok([0, 1].includes(n.read));
    assert.equal(typeof n.created_at, 'number');
  }
  assert.deepEqual(list.map((n) => n.created_at), [...list.map((n) => n.created_at)].sort((a, b) => b - a), 'newest first');
  assert.ok(list.some((n) => !n.read), 'something is unread');
  assert.deepEqual((await server.api('/notifications/read', { method: 'POST' })).data, { ok: true });
  assert.ok((await server.api('/notifications')).data.every((n) => n.read === 1));
  assert.deepEqual((await server.api('/notifications', { method: 'DELETE' })).data, { ok: true });
  assert.deepEqual((await server.api('/notifications')).data, []);
  await server.api(`/events/${checkIn}`, { method: 'DELETE' });
});

test('status counts what waits and when Flow last spoke, beside every field it had', async () => {
  const start = clock() + 90 * MIN;
  const { data: { event } } = await server.api('/events', { method: 'POST', body: { title: 'Later', start_ts: start, end_ts: start + 30 * MIN } });
  await waitFor(() => rows().some((n) => n.subject_id === event.id && n.status === 'pending'), { what: 'a nudge to wait' });
  const { status, data } = await server.api('/status');
  assert.equal(status, 200);
  for (const field of ['schema_version', 'captures', 'ai', 'plan', 'profile']) assert.ok(field in data, field);
  assert.ok(data.nudges.pending >= 1);
  assert.equal(data.nudges.failed, 0);
  assert.equal(typeof data.nudges.held, 'number');
  assert.equal(typeof data.nudges.last_sent_at, 'number');
  await server.api(`/events/${event.id}`, { method: 'DELETE' });
});

describe('the routes', () => {
  let quiet;
  let quietDir;
  let now;
  let writeTo;
  const api = (p, options) => quiet.api(p, options);
  const answer = (body) => api('/nudges/answer', { method: 'POST', body });
  const lineCount = async () => writeTo((db) => db.prepare('SELECT COUNT(*) AS n FROM journal').get().n);
  const stored = (id) => {
    const db = new Database(path.join(quietDir, 'flow.db'), { readonly: true });
    try {
      return db.prepare('SELECT * FROM nudges WHERE id = ?').get(id);
    } finally {
      db.close();
    }
  };
  /** A row written beside the server, as a pass would have written it. */
  const nudge = (id, fields) => writeTo((db) => {
    const row = {
      id, key: `test:${id}`, kind: 'up_next', subject_type: 'task', subject_id: null, fact: null, level: 1, estimated: 0,
      due_at: now - MIN, expires_at: now + 60 * MIN, title: 'Up next', body: 'Your next block starts soon.', detail: 'Next.',
      reason: JSON.stringify([{ term: 'planned_next', start_ts: now + 5 * MIN, end_ts: now + 65 * MIN }]), status: 'sent', why: null,
      held_until: null, held: null, quiet: 0, sent_at: now - MIN, created_at: now - MIN, updated_at: now - MIN, ...fields,
    };
    db.prepare(`INSERT INTO nudges (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((k) => `@${k}`).join(', ')})`).run(row);
    if (row.sent_at != null) db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status, attempts, sent_at) VALUES (?, 'in_app', 'sent', 1, ?)").run(id, row.sent_at);
  });
  const newTask = async (title, extra = {}) => (await api('/tasks', { method: 'POST', body: { title, duration_minutes: 60, ...extra } })).data.task;

  before(async () => {
    quietDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-nudge-routes-'));
    // The tick passes once at start-up; the next is an hour away, so the rows written here stay as written.
    quiet = await startServer({ ...pinnedClock(clock), TICK_MS: String(60 * MIN) }, { dataDir: quietDir });
    await clearSeed(quiet);
    const db = new Database(path.join(quietDir, 'flow.db'));
    await waitFor(() => db.prepare("SELECT value FROM kv WHERE key = 'nudges_armed_at'").get(), { what: 'the first pass' });
    db.close();
    writeTo = (fn) => {
      const w = new Database(path.join(quietDir, 'flow.db'));
      try {
        return fn(w);
      } finally {
        w.close();
      }
    };
    now = clock();
  });
  after(async () => {
    await quiet?.stop();
    if (quietDir) fs.rmSync(quietDir, { recursive: true, force: true });
  });

  test('the list: what was said, newest first, a page at a time; a limit or a before that is not a number is refused', async () => {
    const task = await newTask('Report');
    nudge('list1', { subject_id: task.id, sent_at: now - 3 * MIN });
    const { data: made } = await api('/events', { method: 'POST', body: { title: 'Dentist', start_ts: now + 5 * MIN, end_ts: now + 20 * MIN } });
    nudge('list2', { kind: 'leave', subject_type: 'event', subject_id: made.event.id, level: 2, sent_at: now - 2 * MIN, reason: JSON.stringify([{ term: 'starts', start_ts: now + 5 * MIN, end_ts: now + 20 * MIN }]) });
    const { status, data } = await api('/nudges');
    assert.equal(status, 200);
    assert.deepEqual(data.nudges.slice(0, 2).map((n) => n.id), ['list2', 'list1']);
    assert.equal(data.more, false);
    assert.ok(data.unread >= 2);
    assert.equal(data.quiet_until, null);
    const first = data.nudges[1];
    for (const key of ['id', 'kind', 'level', 'status', 'quiet', 'subject', 'title', 'body', 'detail', 'reason', 'actions', 'due_at', 'expires_at', 'sent_at', 'answered_at', 'answer', 'answered_via', 'read', 'estimated']) assert.ok(key in first, key);
    assert.deepEqual(first.subject, { type: 'task', id: task.id, title: 'Report' });
    assert.deepEqual(first.actions.map((a) => a.verb), ['start', 'not_now', 'done']);
    assert.deepEqual(data.nudges[0].subject, { type: 'event', id: made.event.id, title: 'Dentist' });
    const page = (await api('/nudges?limit=1')).data;
    assert.deepEqual([page.nudges.length, page.more], [1, true]);
    assert.deepEqual((await api(`/nudges?limit=5&before=${page.nudges[0].sent_at}`)).data.nudges[0].id, 'list1');
    for (const [q, field] of [['limit=0', 'limit'], ['limit=101', 'limit'], ['limit=ten', 'limit'], ['before=yesterday', 'before']]) {
      const refused = await api(`/nudges?${q}`);
      assert.equal(refused.status, 400, q);
      assert.deepEqual([refused.data.code, refused.data.fields], ['invalid_request', { [field]: 'invalid' }], q);
    }
  });

  test('pending: what waits within 48 hours, soonest first, with the lead the profile holds', async () => {
    const task = await newTask('Pending');
    nudge('wait2', { subject_id: task.id, status: 'pending', sent_at: null, due_at: now + 50 * MIN, expires_at: now + 70 * MIN });
    nudge('wait1', { subject_id: task.id, status: 'held', why: 'night', held_until: now + 30 * MIN, sent_at: null, due_at: now + 20 * MIN, expires_at: now + 70 * MIN });
    nudge('wait3', { subject_id: task.id, status: 'pending', sent_at: null, due_at: now + 49 * 60 * MIN, expires_at: now + 50 * 60 * MIN });
    const { status, data } = await api('/nudges/pending');
    assert.equal(status, 200);
    assert.deepEqual([data.alarms, data.lead_minutes, typeof data.now], [true, 5, 'number']);
    assert.deepEqual(data.nudges.map((n) => n.id).filter((id) => id.startsWith('wait')), ['wait1', 'wait2'], 'one due in 49 hours is not listed');
    assert.deepEqual(data.nudges.find((n) => n.id === 'wait1').held, { why: 'night', until: now + 30 * MIN });
  });

  test('a session reports which alarms its phone holds; nothing moves and no line is left; a bad report is refused (7b)', async () => {
    const task = await newTask('Held on a phone');
    nudge('ph1', { subject_id: task.id, status: 'pending', sent_at: null, due_at: now + 40 * MIN, expires_at: now + 70 * MIN });
    const numbers = (await api('/revision')).data;
    const lines = await lineCount();
    const r = await api('/nudges/alarms', { method: 'POST', body: { device: 'phone0001', ids: ['ph1', 'list1'] } });
    assert.deepEqual([r.status, r.data], [200, { ok: true, drop: ['list1'] }]);
    assert.deepEqual((await api('/revision')).data, numbers, 'neither the revision nor waiting moves');
    assert.equal(await lineCount(), lines, 'no line');
    assert.deepEqual((await api('/explain?type=nudge&id=ph1')).data.sent, [{ channel: 'phone', status: 'armed', at: null }]);
    const bad = await api('/nudges/alarms', { method: 'POST', body: { device: 'x', ids: 'ph1' } });
    assert.deepEqual([bad.status, bad.data.code, bad.data.fields], [400, 'invalid_request', { device: 'invalid', ids: 'invalid' }]);
  });

  test('an answer: refused with the fields it lacks, an id that is not there, a verb its kind never offers', async () => {
    let r = await answer({});
    assert.deepEqual([r.status, r.data.code, r.data.fields], [400, 'invalid_request', { id: 'invalid', verb: 'invalid' }]);
    r = await answer({ id: 'list2', verb: 'ack', via: 'fax' });
    assert.deepEqual([r.status, r.data.fields], [400, { via: 'invalid' }]);
    r = await answer({ action: 'FLOW_SHOUT_list2' });
    assert.deepEqual([r.status, r.data.fields], [400, { action: 'invalid' }]);
    r = await answer({ id: 'nothing-here', verb: 'ack' });
    assert.deepEqual([r.status, r.data.code], [404, 'not_found']);
    r = await answer({ id: 'list2', verb: 'start' });
    assert.deepEqual([r.status, r.data.code], [409, 'not_offered']);
    assert.equal(stored('list2').status, 'sent', 'nothing was answered');
  });

  test('OK on a leave is answered; the same answer again reports the first; another reader sees it at its next read', async () => {
    const r = await answer({ id: 'list2', verb: 'ack' });
    assert.equal(r.status, 200);
    assert.deepEqual([r.data.ok, r.data.already, r.data.said, r.data.journal, r.data.nudge.status, r.data.nudge.answer, r.data.nudge.answered_via, r.data.nudge.actions],
      [true, false, 'OK.', null, 'answered', 'ack', 'page', []]);
    const again = await answer({ action: 'FLOW_ACK_list2' });
    assert.deepEqual([again.status, again.data.already, again.data.nudge.answered_via], [200, true, 'page'], 'the first answer stands');
    const seen = (await api('/nudges')).data.nudges.find((n) => n.id === 'list2');
    assert.deepEqual([seen.status, seen.answer], ['answered', 'ack']);
  });

  test('a said nudge whose event is removed is gone at once from the list, the bell, Today and the old list, before any pass', async () => {
    const { data: made } = await api('/events', { method: 'POST', body: { title: 'Physio', start_ts: now + 6 * MIN, end_ts: now + 40 * MIN } });
    nudge('removed1', { kind: 'leave', subject_type: 'event', subject_id: made.event.id, level: 3, sent_at: now - MIN, reason: JSON.stringify([{ term: 'starts', start_ts: now + 6 * MIN, end_ts: now + 40 * MIN }]) });
    const shown = async () => {
      const list = (await api('/nudges')).data;
      return [list.nudges.some((n) => n.id === 'removed1'), (await api('/today')).data.coaching?.nudge?.id === 'removed1', (await api('/notifications')).data.some((n) => n.id === 'removed1'), list.unread];
    };
    const [listed, today, old, unread] = await shown();
    assert.deepEqual([listed, today, old], [true, true, true]);
    assert.equal((await api(`/events/${made.event.id}`, { method: 'DELETE' })).status, 200);
    const after = await shown();
    assert.deepEqual(after, [false, false, false, unread - 1]);
    assert.equal(stored('removed1').status, 'sent', 'no pass has run: the row is only skipped');
  });

  test('Done on a task that is already done: the focus service refuses, and nothing is answered', async () => {
    const task = await newTask('Closed');
    assert.equal((await api(`/tasks/${task.id}`, { method: 'PATCH', body: { status: 'done' } })).status, 200);
    nudge('closed', { subject_id: task.id });
    const r = await answer({ id: 'closed', verb: 'done' });
    assert.deepEqual([r.status, r.data.code], [409, 'task_closed']);
    assert.equal(stored('closed').status, 'sent');
  });

  test('an answer to a withdrawn nudge: Start still starts, Not now says it no longer applies', async () => {
    const task = await newTask('Withdrawn');
    nudge('gone1', { subject_id: task.id, status: 'withdrawn', why: 'gone', sent_at: null });
    nudge('gone2', { subject_id: task.id, status: 'withdrawn', why: 'gone', sent_at: null });
    const lines = await lineCount();
    const started = await answer({ id: 'gone1', verb: 'start', via: 'phone' });
    assert.equal(started.status, 200);
    assert.equal(started.data.session.task_id, task.id);
    assert.ok(started.data.schedule && started.data.journal, 'answered as POST /api/focus/start answers');
    assert.equal(started.data.nudge.answered_via, 'phone');
    assert.equal(await lineCount(), lines + 1, 'the start is one act');
    const later = await answer({ id: 'gone2', verb: 'not_now' });
    assert.deepEqual([later.status, later.data.said, later.data.journal], [200, 'That one no longer applies.', null]);
    assert.equal(stored('gone2').status, 'withdrawn');
    assert.equal((await api('/focus/stop', { method: 'POST', body: {} })).status, 200);
  });

  test('Not now on a said nudge: nothing more about it today', async () => {
    const r = await answer({ id: 'list1', verb: 'not_now' });
    assert.deepEqual([r.status, r.data.said, r.data.nudge.answer], [200, 'OK. Nothing more about this today.', 'not_now']);
    assert.ok(stored('list1').silenced_until > now);
  });

  test('quiet with no body lasts to the end of the owner\'s day; with minutes, that long; off ends it; each leaves one line', async () => {
    const lines = await lineCount();
    const tonight = await api('/nudges/quiet', { method: 'POST', body: {} });
    assert.equal(tonight.status, 200);
    assert.ok(tonight.data.quiet_until > clock() && tonight.data.quiet_until <= clock() + 24 * 60 * MIN, String(tonight.data.quiet_until));
    assert.match(tonight.data.said, /^Quiet until .+, except when it is time to leave or a fixed date is at stake\.$/);
    assert.equal(tonight.data.journal.summary.startsWith('Quiet until'), true);
    assert.equal((await api('/nudges')).data.quiet_until, tonight.data.quiet_until);
    const sent = clock();
    const two = await api('/nudges/quiet', { method: 'POST', body: { minutes: 120 } });
    assert.ok(Math.abs(two.data.quiet_until - (sent + 120 * MIN)) < 5000);
    assert.equal((await api('/today')).data.coaching.quiet_until, two.data.quiet_until);
    const off = await api('/nudges/quiet', { method: 'POST', body: { off: true } });
    assert.deepEqual([off.status, off.data.quiet_until, off.data.journal.summary], [200, null, 'Quiet turned off']);
    assert.equal(await lineCount(), lines + 3);
    for (const [body, field, why] of [[{ minutes: 7 }, 'minutes', 'invalid'], [{ until: 1 }, 'until', 'invalid'], [{ off: 'yes' }, 'off', 'invalid'], [{ minutes: 30, off: true }, 'off', 'invalid'], [{ loud: true }, 'loud', 'unknown']]) {
      const r = await api('/nudges/quiet', { method: 'POST', body });
      assert.deepEqual([r.status, r.data.code, r.data.fields], [400, 'invalid_request', { [field]: why }], JSON.stringify(body));
    }
    assert.equal(await lineCount(), lines + 3, 'a refusal leaves no line');
  });

  test('today says can.nudges and the nudge that is waiting: the highest level, newest first', async () => {
    const task = await newTask('Coached');
    nudge('coach1', { kind: 'start', subject_id: task.id, level: 1, sent_at: now - 30 * 1000, reason: JSON.stringify([{ term: 'past_recommended_start', at: now - MIN, margin_minutes: 0 }]) });
    nudge('coach3', { kind: 'last_call', subject_id: task.id, level: 3, sent_at: now - 40 * 1000, reason: JSON.stringify([{ term: 'latest_start', at: now + 10 * MIN }, { term: 'deadline', deadline_ts: now + 3 * 60 * MIN, deadline_kind: 'hard' }]) });
    const { data } = await api('/today');
    assert.equal(data.can.nudges, true);
    assert.equal(data.coaching.nudge.id, 'coach3');
    assert.ok(data.coaching.waiting >= 2);
    assert.equal(data.coaching.quiet_until, null);
  });

  test('explain a nudge: its reasons, one sentence, where it was held, where it was sent; 404 when there is none', async () => {
    const task = await newTask('Explained');
    nudge('why1', { subject_id: task.id, held: JSON.stringify([{ why: 'session', from: now - 30 * MIN, until: now - 2 * MIN }]) });
    const { status, data } = await api('/explain?type=nudge&id=why1');
    assert.equal(status, 200);
    assert.deepEqual(data.reasons.map((t) => t.term), ['planned_next']);
    assert.match(data.because, /^‘Explained’ is the next thing planned, at /);
    assert.deepEqual(data.level, { level: 1, why: 'no_date' });
    assert.deepEqual(data.held, [{ why: 'session', from: now - 30 * MIN, until: now - 2 * MIN }]);
    assert.deepEqual(data.sent, [{ channel: 'in_app', status: 'sent', at: now - MIN }]);
    assert.equal(data.nudge.id, 'why1');
    const missing = await api('/explain?type=nudge&id=nope');
    assert.deepEqual([missing.status, missing.data.code], [404, 'not_found']);
    assert.equal((await api('/explain?type=nudge')).status, 400);
    assert.equal((await api('/explain?type=constructor&id=x')).status, 400);
  });

  test('explain an issue: the plan\'s own reasons and options; 404 when the plan holds none', async () => {
    const tight = await newTask('Too big', { duration_minutes: 600, deadline_ts: clock() + 2 * 60 * MIN, deadline_kind: 'hard' });
    const easy = await newTask('Easy');
    const issue = (await api('/schedule')).data.issues.find((i) => i.task_id === tight.id);
    assert.ok(issue, 'the plan holds an issue for it');
    const { status, data } = await api(`/explain?type=issue&id=${tight.id}`);
    assert.equal(status, 200);
    assert.deepEqual(data, { issue, reasons: issue.because, options: issue.options ?? [] });
    const none = await api(`/explain?type=issue&id=${easy.id}`);
    assert.deepEqual([none.status, none.data.code], [404, 'not_found']);
  });

  test('reading today, the list, pending, the old list, status, explain, the briefings and the channel writes nothing (N17)', async () => {
    // Something a pass would say: only the tick may say it.
    const start = clock() + 8 * MIN;
    await api('/events', { method: 'POST', body: { title: 'Unsaid', start_ts: start, end_ts: start + 15 * MIN } });
    const snapshot = () => writeTo((db) => ({
      nudges: db.prepare('SELECT * FROM nudges ORDER BY rowid').all(),
      deliveries: db.prepare('SELECT * FROM nudge_deliveries ORDER BY rowid').all(),
      journal: db.prepare('SELECT id FROM journal ORDER BY rowid').all(),
      kv: db.prepare('SELECT * FROM kv ORDER BY key').all(),
    }));
    const before = snapshot();
    const revision = (await api('/revision')).data.revision;
    for (const p of ['/today', '/nudges', '/nudges?limit=1', '/nudges/pending', '/notifications', '/status', '/explain?type=nudge&id=why1', '/explain?type=issue&id=x', '/explain',
      '/briefing?kind=morning', '/briefing?kind=evening', '/nudges/channel']) {
      assert.ok((await api(p)).status < 500, p);
    }
    assert.deepEqual(snapshot(), before);
    assert.equal((await api('/revision')).data.revision, revision);
  });

  test('twenty reads each of today, the list, pending and explain write no key of kv: the revision and the pass\'s marks stay (P11)', async () => {
    writeTo((db) => {
      db.exec('CREATE TABLE probe_kv (key TEXT, op TEXT)');
      for (const op of ['INSERT', 'UPDATE', 'DELETE']) db.exec(`CREATE TRIGGER probe_kv_${op} AFTER ${op} ON kv BEGIN INSERT INTO probe_kv VALUES (${op === 'DELETE' ? 'OLD' : 'NEW'}.key, '${op}'); END;`);
    });
    const marks = () => writeTo((db) => db.prepare("SELECT key, value FROM kv WHERE key IN ('revision', 'nudges_at', 'nudges_rev') ORDER BY key").all());
    const before = marks();
    assert.equal(before.length, 3);
    for (let i = 0; i < 20; i++) {
      for (const p of ['/today', '/nudges', '/nudges/pending', '/explain?type=nudge&id=why1']) assert.ok((await api(p)).status < 500, p);
    }
    const written = writeTo((db) => db.prepare('SELECT key, op FROM probe_kv').all());
    writeTo((db) => {
      for (const op of ['INSERT', 'UPDATE', 'DELETE']) db.exec(`DROP TRIGGER probe_kv_${op}`);
      db.exec('DROP TABLE probe_kv');
    });
    assert.deepEqual(written, []);
    assert.deepEqual(marks(), before);
  });

  test('read marks the list read and clear empties it, with no line', async () => {
    const lines = await lineCount();
    assert.deepEqual((await api('/nudges/read', { method: 'POST' })).data, { ok: true });
    assert.equal((await api('/nudges')).data.unread, 0);
    assert.deepEqual((await api('/nudges', { method: 'DELETE' })).data, { ok: true });
    assert.deepEqual((await api('/nudges')).data.nudges, []);
    assert.equal(stored('list1').cleared_at > 0, true, 'a cleared nudge keeps its key');
    assert.equal(await lineCount(), lines);
  });

  test('a follow-up answered over HTTP by { id, verb }: It\'s here releases its task, Ask in a week moves the time; each reports the first after (Phase 8b)', async () => {
    const DAY = 24 * 60 * MIN;
    const made = async (title) => {
      const task = await newTask(title, { waiting_on: 'Sam', follow_up_ts: now + DAY });
      assert.equal(task.waiting.on, 'Sam');
      return task;
    };
    const followUp = (id, task) => nudge(id, {
      key: `follow_up:${task.id}:${task.follow_up_ts}`, kind: 'follow_up', subject_id: task.id, fact: String(task.follow_up_ts), title: 'A follow-up you asked for',
      body: 'Something you are waiting for: has it come?', detail: 'd', reason: JSON.stringify([{ term: 'waiting', on: 'Sam', since: task.waiting_since }]),
    });
    const here = await made('Invoice');
    followUp('fu1', here);
    const listed = (await api('/nudges')).data.nudges.find((x) => x.id === 'fu1');
    assert.deepEqual(listed.actions, [{ verb: 'arrived', title: "It's here" }, { verb: 'later', title: 'Ask in a week' }]);
    const arrived = await answer({ id: 'fu1', verb: 'arrived' });
    assert.equal(arrived.status, 200, JSON.stringify(arrived.data));
    assert.deepEqual([arrived.data.ok, arrived.data.already, arrived.data.said, arrived.data.nudge.answer], [true, false, 'OK. ‘Invoice’ no longer waits.', 'arrived']);
    assert.equal(arrived.data.journal.summary, '‘Invoice’ no longer waits');
    assert.ok(arrived.data.schedule, 'the plan in the same reply');
    const task = (await api('/tasks')).data.find((t) => t.id === here.id);
    assert.deepEqual([task.waiting_on, task.follow_up_ts, task.waiting, task.not_planned], [null, null, undefined, undefined]);
    assert.equal((await answer({ id: 'fu1', verb: 'arrived' })).data.already, true);

    const later = await made('Contract');
    followUp('fu2', later);
    const moved = await answer({ id: 'fu2', verb: 'later' });
    assert.equal(moved.status, 200, JSON.stringify(moved.data));
    assert.match(moved.data.said, /^OK\. I'll ask on \w+ \d+ \w+\.$/);
    const after = (await api('/tasks')).data.find((t) => t.id === later.id);
    assert.ok(after.follow_up_ts >= now + 7 * DAY - 2 * 60 * MIN && after.follow_up_ts % MIN === 0, String(after.follow_up_ts));
    assert.deepEqual((await answer({ id: 'fu2', verb: 'later' })).data.said, moved.data.said);
    // The verbs no other kind offers, refused on them.
    assert.equal((await answer({ id: 'list1', verb: 'arrived' })).status, 409);
  });
});

// Phase 13 L3: a server whose clock is pinned at Monday 9:15:30 AM (local), running on, with its hours
// open all day. An hour due 11:30 AM and an hour due 12:30 PM: the plan puts the first at 9:30 AM and
// the second after it. Alone, the first could start at 10:30 AM (the quick latest start); with the
// second kept where it is, it fits only from 9:30 AM. Its planned start is within 45 minutes, so the
// planner is asked, and the last call is for 9:30 AM, at level 3, due at once.
describe('the planner asked once a planned start is near (Phase 13 L3)', () => {
  const AT = new Date(2030, 0, 7, 9, 15, 30).getTime();
  const NINE_THIRTY = new Date(2030, 0, 7, 9, 30).getTime();
  const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const open = Object.fromEntries(WEEK.map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }]));
  let pinned;
  /** A pinned server with the two dates; `before(first)` runs once the first task is made, before the second. → { first, second } */
  async function soon({ before: between = async () => {} } = {}) {
    pinned = await startServer({ ...pinnedClock(AT), ...TICK, APP_PASSWORD: 'pw' }, { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'flow-soon-')) });
    await clearSeed(pinned);
    // The server's own zone is the process's, so that its night is the night of the local 9:15 AM (in
    // Asia/Kolkata a UTC night would hold the call).
    assert.equal((await pinned.api('/settings', { method: 'PUT', body: { workHours: open, personalHours: open, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, autoTimeZone: false } })).status, 200);
    const make = async (title, due) => (await pinned.api('/tasks', { method: 'POST', body: { title, duration_minutes: 60, category: 'work', deadline_ts: due, deadline_kind: 'hard' } })).data.task;
    const first = await make('Report', new Date(2030, 0, 7, 11, 30).getTime());
    await between(first);
    const second = await make('Slides', new Date(2030, 0, 7, 12, 30).getTime());
    return { first, second };
  }
  const near = (read) => {
    const db = new Database(path.join(pinned.dataDir, 'flow.db'), { readonly: true });
    try {
      return read(db);
    } finally {
      db.close();
    }
  };
  const callsOf = (id) => near((db) => db.prepare("SELECT * FROM nudges WHERE kind = 'last_call' AND subject_id = ?").all(id));
  after(async () => {
    if (!pinned) return;
    const dir = pinned.dataDir;
    await quiet(pinned);
    await pinned.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a fixed date with no room left and its block 30 minutes ahead: the bell list holds its last call for the planner\'s moment, at level 3, and it is said once across three passes', async () => {
    const { first, second } = await soon();
    const blocks = (await pinned.api('/schedule')).data.blocks;
    assert.deepEqual([first.id, second.id].map((id) => blocks.find((b) => b.task_id === id)?.start_ts), [NINE_THIRTY, NINE_THIRTY + 60 * MIN], 'the plan the case is built on');
    const call = await waitFor(() => callsOf(first.id).find((n) => n.status === 'sent'), { what: 'the last call to be said' });
    await ticks(4);
    assert.equal(callsOf(first.id).filter((n) => n.status === 'sent').length, 1, 'said once');
    const listed = (await pinned.api('/nudges')).data.nudges.find((n) => n.id === call.id);
    assert.deepEqual([listed.level, listed.estimated, listed.expires_at, listed.reason[0]], [3, false, NINE_THIRTY, { term: 'latest_start', at: NINE_THIRTY }]);
    // Due 15 minutes before the moment (9:15 AM), so due at once: the row keeps the pass that found it due.
    assert.ok(listed.due_at >= AT && listed.due_at <= listed.sent_at && listed.sent_at < AT + MIN, JSON.stringify([listed.due_at, listed.sent_at]));
    assert.deepEqual(callsOf(second.id).filter((n) => n.status === 'sent'), [], 'nothing for the second');
    await quiet(pinned);
    const dir = pinned.dataDir;
    await pinned.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    pinned = null;
  });

  test('the same task started in a session: no last call', async () => {
    const { first } = await soon({ before: async (task) => {
      // A pass between the task and its session writes a last call that waits (due 10 AM): seen here every time, not when a tick happens to fall there.
      await waitFor(() => callsOf(task.id).length === 1, { what: 'the last call to wait' });
      assert.equal((await pinned.api('/focus/start', { method: 'POST', body: { task_id: task.id } })).status, 201);
    } });
    await waitFor(() => callsOf(first.id).every((n) => n.status === 'withdrawn'), { what: 'the last call to be withdrawn' });
    await ticks(6);
    assert.deepEqual(callsOf(first.id).map((n) => [n.status, n.why, n.sent_at]), [['withdrawn', 'gone', null]], 'withdrawn, never said');
  });
});
