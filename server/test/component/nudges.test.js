// Component: the tick says what the plan calls for, in Flow's own list (docs/superpowers/plans/
// 2026-12-12-phase-7.md, Task 10). A real server with a short tick and the real clock: a meeting
// added after the first pass is said once however many ticks pass and across a restart; moving it
// withdraws what was waiting; a pass writes only its own tables; the revision moves only when
// something is said; a buddy's message is in the list at once; and the old list keeps the fields a
// 6b page reads. Nothing here depends on the time of day: a leave passes every context.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, waitFor } from '../support/server.js';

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
const others = () => readOnly((db) => Object.fromEntries(OTHER.map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()])));
const ticks = (n) => new Promise((r) => setTimeout(r, n * Number(TICK.TICK_MS)));
const said = (key) => rows().filter((n) => n.key === key && n.status === 'sent');

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-nudges-'));
  server = await startServer(TICK, { dataDir });
  await clearSeed(server);
  assert.equal((await server.api('/profile', { method: 'PUT', body: { values: { 'nudge.lead_minutes': 10 } } })).status, 200);
  await waitFor(() => kv('nudges_armed_at'), { what: 'the first pass' });
});
after(async () => {
  await server?.stop();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

test('a meeting added after the first pass is said once, however many ticks pass, and once across a restart', async () => {
  const start = Date.now() + 6 * MIN;
  const { data: { event } } = await server.api('/events', { method: 'POST', body: { title: 'Standup', start_ts: start, end_ts: start + 15 * MIN } });
  const key = `leave:${event.id}:${start}`;
  await waitFor(() => said(key).length === 1, { what: 'the leave to be said' });
  const revision = (await server.api('/revision')).data.revision;
  await ticks(6);
  assert.equal(said(key).length, 1);
  const row = said(key)[0];
  assert.equal(row.kind, 'leave');
  assert.equal(row.quiet, 0, 'a leave sounds');
  assert.equal(row.title, 'Starting soon');
  assert.match(row.detail, /Standup/);
  assert.deepEqual(deliveries().filter((d) => d.nudge_id === row.id).map((d) => [d.channel, d.status]), [['in_app', 'sent']]);
  assert.equal((await server.api('/revision')).data.revision, revision, 'passes that say nothing do not move the revision');

  await server.stop();
  server = await startServer(TICK, { dataDir });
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
  const start = Date.now() + 60 * MIN;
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
  const start = Date.now() + 7 * MIN;
  const { data: { event } } = await server.api('/events', { method: 'POST', body: { title: 'Call', start_ts: start, end_ts: start + 15 * MIN } });
  await waitFor(() => rows().some((n) => n.subject_id === event.id), { what: 'the call to be known' });
  const before = others();
  await waitFor(() => said(`leave:${event.id}:${start}`).length === 1, { what: 'the call to be said' });
  await ticks(6);
  assert.deepEqual(others(), before, 'saying it touched no table but its own');
  await server.api(`/events/${event.id}`, { method: 'DELETE' });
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
});

test('status counts what waits and when Flow last spoke, beside every field it had', async () => {
  const start = Date.now() + 90 * MIN;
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
