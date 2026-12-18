// Component: Flow never deletes a task, an event or a project by itself. A seeded server runs its
// tick (a new day and blocks that ended are planned again), reads a calendar that drops one of its
// own events, and sorts a capture into a task with the model fake: every task, project and
// Flow-owned event there before is there after, and every act that was not the owner's names its
// class and deleted nothing; so does the clock at the end of a focus session. GET /api/autonomy says the table as it is.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, waitFor } from '../support/server.js';
import { startFake } from '../support/fakes.js';
import { toIcsUtc } from '../../src/ics.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const H = 60 * 60 * 1000;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-autonomy-'));
let server;
let fake;

const ics = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0',
  ...events.flatMap(([uid, title, start]) => ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${title}`, `DTSTART:${toIcsUtc(start)}`, `DTEND:${toIcsUtc(start + H)}`, 'END:VEVENT']),
  'END:VCALENDAR', ''].join('\r\n');
const task = (title) => ({ kind: 'task', title, detail: '', commitment: 'clear', priority: 'medium', duration_minutes: 30, deadline: null, category: 'work', project: null, start: null, end: null, stated: ['title'] });

function read(fn) {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const records = () => read((db) => ({
  tasks: db.prepare('SELECT id FROM tasks').all().map((r) => r.id),
  projects: db.prepare('SELECT id FROM projects').all().map((r) => r.id),
  events: db.prepare('SELECT id FROM events WHERE source_id IS NULL').all().map((r) => r.id),
}));

before(async () => {
  fake = await startFake();
  server = await startServer({ ...pinnedClock(clock), TICK_MS: '200', CAPTURE_TICK_MS: '150', CAPTURE_RETRY_BASE_MS: '100', CAPTURE_LLM_TIMEOUT_MS: '2000' }, { dataDir });
  await server.api('/settings', { method: 'PUT', body: { ollama: { url: fake.url, model: 'test-model' } } });
});
after(async () => {
  await server?.stop();
  await fake?.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('the system never deletes a task, an event or a project', async () => {
  // The seed's tasks and projects, and events Flow owns, one of them repeating.
  await server.api('/projects', { method: 'POST', body: { name: 'Garden' } });
  await server.api('/events', { method: 'POST', body: { title: 'Dentist', start_ts: clock() + 26 * H, end_ts: clock() + 27 * H } });
  await server.api('/events', { method: 'POST', body: { title: 'Standup', start_ts: clock() + 2 * H, end_ts: clock() + 2.25 * H, repeat: { freq: 'daily' } } });
  const present = records();
  assert.ok(present.tasks.length > 0 && present.projects.length > 0 && present.events.length > 1, JSON.stringify(present));

  // The tick: a day that is not today's and blocks that ended make it plan, three passes.
  const db = new Database(path.join(dataDir, 'flow.db'));
  db.prepare("UPDATE kv SET value = '2000-01-01' WHERE key = 'plan_day'").run();
  db.prepare('UPDATE schedule_blocks SET end_ts = ? WHERE id = (SELECT id FROM schedule_blocks ORDER BY start_ts LIMIT 1)').run(clock() - 1000);
  db.close();
  const plans = read((d) => d.prepare('SELECT COUNT(*) AS n FROM plans').get().n);
  await waitFor(() => read((d) => d.prepare("SELECT COUNT(*) AS n FROM plans WHERE reason = 'tick'").get().n) > 0 || plans >= 20, { what: 'the tick to plan' });
  await new Promise((r) => setTimeout(r, 700));

  // A calendar that drops one of its own events.
  const start = clock() + 30 * H;
  fake.on('GET /cal.ics', { headers: { 'Content-Type': 'text/calendar' }, body: ics(['a', 'Retro', start], ['b', 'Review', start + 2 * H]) });
  const source = (await server.api('/sources', { method: 'POST', body: { name: 'Work', url: `${fake.url}/cal.ics` } })).data.source;
  fake.on('GET /cal.ics', { headers: { 'Content-Type': 'text/calendar' }, body: ics(['a', 'Retro', start]) });
  assert.equal((await server.api(`/sources/${source.id}/sync`, { method: 'POST' })).status, 200);
  assert.equal(read((d) => d.prepare('SELECT COUNT(*) AS n FROM events WHERE source_id = ?').get(source.id).n), 1, 'the calendar dropped its own event');

  // A capture sorted into a task, by Flow.
  fake.on('POST /api/chat', { json: { message: { role: 'assistant', content: JSON.stringify({ items: [task('Water the plants')] }) } } });
  const said = (await server.api('/capture', { method: 'POST', body: { text: 'water the plants', wait_ms: 3000 } })).data;
  // Sorted, or refused by the guard and put back (a sorting that would delete is never kept).
  await waitFor(async () => {
    const c = (await server.api(`/captures/${said.capture.id}`)).data;
    return c.status === 'processed' || c.last_error !== null;
  }, { what: 'the capture to be sorted' });

  // A focus session the clock reaches the end of: it goes on or ends by itself (6b), deleting nothing.
  const focusTask = (await server.api('/tasks', { method: 'POST', body: { title: 'Focus here', duration_minutes: 60 } })).data.task;
  assert.equal((await server.api('/focus/start', { method: 'POST', body: { task_id: focusTask.id, minutes: 15, force: true } })).status, 201);
  const edit = new Database(path.join(dataDir, 'flow.db'));
  edit.prepare('UPDATE focus_sessions SET until = ? WHERE open = 1').run(clock() - 1000);
  edit.close();
  await waitFor(() => read((d) => d.prepare("SELECT COUNT(*) AS n FROM journal WHERE verb IN ('focus.continue', 'focus.lapse')").get().n) > 0, { what: 'the clock to reach the session' });

  const now = records();
  for (const kind of ['tasks', 'projects', 'events']) assert.deepEqual(present[kind].filter((id) => !now[kind].includes(id)), [], `no ${kind} gone`);
  const theirs = read((d) => d.prepare("SELECT j.id, j.actor, j.policy, (SELECT COUNT(*) FROM journal_changes c WHERE c.entry_id = j.id AND c.op = 'delete') AS deletes FROM journal j WHERE j.actor NOT IN ('user') AND j.actor NOT LIKE 'integration:%'").all());
  for (const line of theirs) assert.deepEqual([Boolean(line.policy), line.deletes], [true, 0], JSON.stringify(line));
});

test('GET /api/autonomy says the table, with the switch read where it is', async () => {
  const { status, data } = await server.api('/autonomy');
  assert.equal(status, 200);
  assert.deepEqual(data.levels, ['auto', 'notify', 'confirm']);
  assert.equal(data.classes.find((c) => c.class === 'capture.create_task').level, 'auto');
  await server.api('/settings', { method: 'PUT', body: { capture: { autoCreateTasks: false } } });
  assert.equal((await server.api('/autonomy')).data.classes.find((c) => c.class === 'capture.create_task').level, 'confirm');
  assert.ok((await server.api('/autonomy')).data.classes.filter((c) => c.floor).every((c) => c.level === 'confirm'));
  await server.api('/settings', { method: 'PUT', body: { capture: { autoCreateTasks: true } } });
});
