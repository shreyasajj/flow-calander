// Component: every write is recorded over HTTP. A write route that is an act leaves one journal
// line with what it changed and answers with it; any other write that changed rows leaves one audit
// line that names no value; the writes journal.js leaves out (sign-in, the model, the words said,
// read marks) leave none. The route table here must name every write the server registers.
import { describe, test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, waitFor, settled, quiet, movers as moversOf, whatMoved } from '../support/server.js';
import { startFake, UNREACHABLE } from '../support/fakes.js';
import { registeredRoutes } from '../support/routes.js';
import { JOURNALED } from '../../src/journal-triggers.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const PASSWORD = 'journal-test-password';
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-journal-'));
let server;
let ollama;

before(async () => {
  ollama = await startFake();
  // The tick runs once at start-up and not again during the file (it takes well under an hour): a
  // test that expects the revision unmoved is not moved by a tick (E3).
  server = await startServer({ ...pinnedClock(clock), APP_PASSWORD: PASSWORD, TICK_MS: String(60 * MIN), CAPTURE_TICK_MS: '150', CAPTURE_RETRY_BASE_MS: '100', CAPTURE_LLM_TIMEOUT_MS: '2000' }, { dataDir });
  await clearSeed(server);
  await server.api('/settings', { method: 'PUT', body: { ollama: { url: ollama.url, model: 'test-model' } } });
});
// Nothing a test leaves queued is sorted during the next one (its line would land in that test's count).
afterEach(() => quiet(server));
after(async () => {
  await server?.stop();
  await ollama?.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** Read the server's database beside it (WAL). */
function read(fn) {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const lines = () => read((db) => db.prepare('SELECT * FROM journal ORDER BY ts, rowid').all());
const count = () => read((db) => db.prepare('SELECT COUNT(*) AS n FROM journal').get().n);
/** Write straight into the database beside the server: rows a test needs that no route makes (an inbox item). */
function write(fn) {
  const db = new Database(path.join(dataDir, 'flow.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const send = (method, p, body) => server.api(p, { method, body });

/** A trigger on every table, recording each insert, update and delete in `probe_writes`. Removed by removeProbe. */
function installProbe(db) {
  db.exec('CREATE TABLE probe_writes (tbl TEXT NOT NULL, op TEXT NOT NULL)');
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'probe_writes'").all()) {
    for (const op of ['insert', 'update', 'delete']) {
      db.exec(`CREATE TRIGGER "probe_${name}_${op}" AFTER ${op.toUpperCase()} ON "${name}" BEGIN INSERT INTO probe_writes VALUES ('${name}', '${op}'); END`);
    }
  }
}
function removeProbe(db) {
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'probe\\_%' ESCAPE '\\'").all()) db.exec(`DROP TRIGGER "${name}"`);
  db.exec('DROP TABLE probe_writes');
}
/**
 * Tables an undoable act may write that its undo does not give back, and why that is right:
 * `journal`, `journal_changes`, `journal_open`: the record of the act itself (an undo is an act of
 * its own). `plans`: the plan made after it (`schedule_blocks` is journaled for its pins; an undo
 * gives back the plan before from `plan_before`, or plans again). `kv`: the revision and the plan's
 * memory, which follow the plan. `captures`: the words said and their queue state (pending,
 * processed), never taken back; the capture loop also writes them beside any request.
 * `nudges`, `nudge_deliveries`: what Flow said and how it was answered (Phase 7). They follow the
 * plan as the revision does: the tick's pass writes them beside any request, an undo never unsays a
 * nudge, and an answer that changes the owner's data is an act with its own line.
 * `learned` (Phase 11): what is learned; Forget's line holds the rows as they were, and its undo (a
 * compensator) gives them back.
 */
const BOOKKEEPING = new Set(['journal', 'journal_changes', 'journal_open', 'plans', 'kv', 'captures', 'nudges', 'nudge_deliveries', 'learned']);
const newTask = async (title = 'Report', extra = {}) => (await send('POST', '/tasks', { title, duration_minutes: 60, ...extra })).data.task;
const dayAhead = (n) => new Date(clock() + n * DAY).toISOString().slice(0, 10);
/** The first Monday to Friday at least `n` days ahead: a weekday that is a workday whatever day the suite runs (Saturday is made a day off below, Sunday may be one). */
const weekdayAhead = (n) => { let d = n; while ([0, 6].includes(new Date(clock() + d * DAY).getUTCDay())) d++; return dayAhead(d); };

/**
 * Every write route below /api: how to call it so it succeeds (or, for one left out, how it is
 * called at all) and what it leaves: 'act' (one line of `verb`), 'audit' (one line that is an audit),
 * 'none' (left out: journal.js NOT_AUDITED).
 */
const WRITES = {
  // Audit lines say what kind of thing changed (journal.js AUDITED).
  'POST /projects': { leaves: 'act', verb: 'project.create', call: () => send('POST', '/projects', { name: 'Home' }) },
  'PATCH /projects/x': { leaves: 'act', verb: 'project.update', call: async () => send('PATCH', `/projects/${(await send('POST', '/projects', { name: 'Garden' })).data.id}`, { name: 'Allotment' }), before: 1 },
  'DELETE /projects/x': { leaves: 'act', verb: 'project.delete', call: async () => send('DELETE', `/projects/${(await send('POST', '/projects', { name: 'Shed' })).data.id}`), before: 1 },
  'POST /checkpoints': { leaves: 'act', verb: 'checkpoint.add', call: async () => send('POST', '/checkpoints', { text: 'Next: the hinges.', project_id: (await send('POST', '/projects', { name: 'Gate' })).data.id }), before: 1 },
  'PATCH /checkpoints/x': { leaves: 'act', verb: 'checkpoint.update', call: async () => send('PATCH', `/checkpoints/${(await send('POST', '/checkpoints', { text: 'One.', project_id: (await send('POST', '/projects', { name: 'Fence' })).data.id })).data.id}`, { text: 'Two.' }), before: 2 },
  'DELETE /checkpoints/x': { leaves: 'act', verb: 'checkpoint.delete', call: async () => send('DELETE', `/checkpoints/${(await send('POST', '/checkpoints', { text: 'One.', project_id: (await send('POST', '/projects', { name: 'Hedge' })).data.id })).data.id}`), before: 2 },
  'POST /tasks': { leaves: 'act', verb: 'task.create', call: () => send('POST', '/tasks', { title: 'Write report', duration_minutes: 60 }) },
  'PATCH /tasks/x': { leaves: 'act', verb: 'task.update', call: async () => send('PATCH', `/tasks/${(await newTask()).id}`, { title: 'Report, final' }), before: 1 },
  // Phase 8b: a request that changes only the wait is its own verb.
  'PATCH /tasks/x { waiting_on }': { leaves: 'act', verb: 'task.wait', call: async () => send('PATCH', `/tasks/${(await newTask()).id}`, { waiting_on: 'Sam' }), before: 1 },
  'PATCH /tasks/x { waiting_on: null }': { leaves: 'act', verb: 'task.release', call: async () => {
    const task = await newTask();
    await send('PATCH', `/tasks/${task.id}`, { waiting_on: 'Sam' });
    return send('PATCH', `/tasks/${task.id}`, { waiting_on: null });
  }, before: 2 },
  'DELETE /tasks/x': { leaves: 'act', verb: 'task.delete', call: async () => send('DELETE', `/tasks/${(await newTask()).id}`), before: 1 },
  'POST /events': { leaves: 'act', verb: 'event.create', call: () => send('POST', '/events', { title: 'Dentist', start_ts: clock() + DAY, end_ts: clock() + DAY + 60 * MIN }) },
  'PATCH /events/x': { leaves: 'act', verb: 'event.update', call: async () => send('PATCH', `/events/${(await send('POST', '/events', { title: 'Lunch', start_ts: clock() + DAY, end_ts: clock() + DAY + 60 * MIN })).data.event.id}`, { title: 'Long lunch' }), before: 1 },
  'DELETE /events/x': { leaves: 'act', verb: 'event.delete', call: async () => send('DELETE', `/events/${(await send('POST', '/events', { title: 'Call', start_ts: clock() + DAY, end_ts: clock() + DAY + 30 * MIN })).data.event.id}`), before: 1 },
  'POST /sources': { leaves: 'audit', says: 'A calendar was added', call: () => send('POST', '/sources', { name: 'Work', url: `${UNREACHABLE}/work.ics` }) },
  'POST /sources/x/sync': { leaves: 'audit', call: async () => send('POST', `/sources/${(await send('POST', '/sources', { name: 'Home', url: `${UNREACHABLE}/home.ics` })).data.source.id}/sync`), before: 1 },
  'PATCH /sources/x': { leaves: 'audit', says: 'Whose calendar it is was changed', call: async () => send('PATCH', `/sources/${(await send('POST', '/sources', { name: 'Shared', url: `${UNREACHABLE}/shared.ics` })).data.source.id}`, { own_address: 'none' }), before: 1 },
  'DELETE /sources/x': { leaves: 'audit', call: async () => send('DELETE', `/sources/${(await send('POST', '/sources', { name: 'Old', url: `${UNREACHABLE}/old.ics` })).data.source.id}`), before: 1 },
  'POST /feed-info/rotate': { leaves: 'audit', call: () => send('POST', '/feed-info/rotate') },
  'POST /notifications/read': { leaves: 'none', call: () => send('POST', '/notifications/read') },
  'DELETE /notifications': { leaves: 'none', call: () => send('DELETE', '/notifications') },
  'POST /ai/task': { leaves: 'none', call: () => send('POST', '/ai/task', { text: 'call mum' }) },
  'POST /ai/assist': { leaves: 'none', call: () => send('POST', '/ai/assist', { messages: [{ role: 'user', content: 'call mum' }] }) },
  'POST /ai/speech': { leaves: 'none', call: () => send('POST', '/ai/speech', { text: 'hello' }) },
  'POST /ai/test': { leaves: 'none', call: () => send('POST', '/ai/test') },
  'POST /ai/whisper-test': { leaves: 'none', call: () => send('POST', '/ai/whisper-test') },
  'POST /ai/transcribe': { leaves: 'none', call: () => send('POST', '/ai/transcribe') },
  'POST /buddies': { leaves: 'audit', call: () => send('POST', '/buddies', { name: 'Sam', url: UNREACHABLE }) },
  'DELETE /buddies/x': { leaves: 'audit', call: async () => send('DELETE', `/buddies/${(await send('POST', '/buddies', { name: 'Kim', url: UNREACHABLE })).data.id}`), before: 1 },
  'POST /buddies/x/propose': { leaves: 'audit', call: async () => send('POST', `/buddies/${(await send('POST', '/buddies', { name: 'Lee', url: UNREACHABLE })).data.id}/propose`, { title: 'Help me move' }), before: 1 },
  'PUT /settings': { leaves: 'audit', says: 'Settings changed', call: () => send('PUT', '/settings', { horizonDays: 12 }) },
  'POST /schedule/replan': { leaves: 'none', call: () => send('POST', '/schedule/replan', {}) },
  'PATCH /blocks/x': { leaves: 'act', verb: 'block.pin', call: async () => {
    const task = await newTask('Pinned work');
    const block = (await server.api('/schedule')).data.blocks.find((b) => b.task_id === task.id);
    return send('PATCH', `/blocks/${block.id}`, { locked: true });
  }, before: 1 },
  'DELETE /captures/x': { leaves: 'audit', says: 'A captured thought was deleted', call: async () => {
    const id = write((db) => {
      db.prepare("INSERT INTO captures (id, text, source, status, attempts, bad_outputs, next_attempt_at, created_at, processed_at, kind) VALUES ('cx1', 'a thought', 'app', 'processed', 1, 0, 0, ?, ?, 'capture')").run(clock(), clock());
      return 'cx1';
    });
    return send('DELETE', `/captures/${id}`);
  } },
  'POST /captures/x/retry': { leaves: 'audit', call: async () => {
    write((db) => db.prepare("INSERT INTO captures (id, text, source, status, attempts, bad_outputs, next_attempt_at, created_at, kind) VALUES ('cx2', 'later', 'app', 'pending', 1, 0, ?, ?, 'capture')").run(clock() + DAY, clock()));
    ollama.on('POST /api/chat', { status: 500, json: {} });
    return send('POST', '/captures/cx2/retry', { wait_ms: 0 });
  } },
  'POST /capture-items/x/apply': { leaves: 'act', verb: 'capture.apply', call: () => send('POST', `/capture-items/${inboxItem('ci1')}/apply`, {}) },
  'PATCH /capture-items/x': { leaves: 'act', verb: 'capture.item', call: () => send('PATCH', `/capture-items/${inboxItem('ci2')}`, { status: 'dismissed' }) },
  'POST /tokens': { leaves: 'audit', says: 'An access token was made', call: () => send('POST', '/tokens', { name: 'Home Assistant', scopes: ['say'] }) },
  'DELETE /tokens/x': { leaves: 'audit', says: 'An access token was revoked', call: async () => send('DELETE', `/tokens/${(await send('POST', '/tokens', { name: 'Old', scopes: ['read'] })).data.id}`), before: 1 },
  'POST /day-profiles': { leaves: 'audit', call: () => send('POST', '/day-profiles', { name: 'Trip' }) },
  'PATCH /day-profiles/x': { leaves: 'audit', call: async () => send('PATCH', `/day-profiles/${(await send('POST', '/day-profiles', { name: 'Fair' })).data.profile.id}`, { name: 'Book fair' }), before: 1 },
  'DELETE /day-profiles/x': { leaves: 'audit', call: async () => send('DELETE', `/day-profiles/${(await send('POST', '/day-profiles', { name: 'Gone' })).data.profile.id}`), before: 1 },
  'PUT /weekdays': { leaves: 'audit', call: () => send('PUT', '/weekdays', { 6: 'day_off' }) },
  'PUT /day/x/profile': { leaves: 'act', verb: 'day.type', call: () => send('PUT', `/day/${weekdayAhead(3)}/profile`, { day_profile_id: 'day_off' }) },
  'PUT /profile': { leaves: 'audit', says: 'Day shape settings changed', call: () => send('PUT', '/profile', { values: { day_shape: true } }) },
  'POST /day/start': { leaves: 'act', verb: 'day.start', call: () => send('POST', '/day/start', {}) },
  'POST /day/x/windows': { leaves: 'act', verb: 'day.hours', call: () => send('POST', `/day/${dayAhead(2)}/windows`, { start_minute: 300, end_minute: 360, area: 'work' }) },
  'DELETE /day/x/windows/x': { leaves: 'act', verb: 'day.hours', call: async () => {
    const day = dayAhead(4);
    await send('POST', `/day/${day}/windows`, { start_minute: 300, end_minute: 360, area: 'work' });
    const id = read((db) => db.prepare('SELECT id FROM day_windows WHERE day = ?').get(day).id);
    return send('DELETE', `/day/${day}/windows/${id}`);
  }, before: 1 },
  'POST /journal/x/undo': { leaves: 'act', verb: 'journal.undo', call: async () => send('POST', `/journal/${(await send('POST', '/tasks', { title: 'Undone', duration_minutes: 30 })).data.journal.id}/undo`), before: 1 },
  // A reset that moves nothing (no work hours left today when the suite runs) leaves no line.
  'POST /day/reset': { leaves: 'act', verb: 'day.reset', whenChanged: true, call: () => send('POST', '/day/reset', {}) },
  'POST /freedom/take': { leaves: 'act', verb: 'time.off', call: () => send('POST', '/freedom/take', { minutes: 30, from: clock() + 3 * DAY }) },
  // Focus sessions, in the order a session goes: each call acts on the one the call before left.
  'POST /focus/start': { leaves: 'act', verb: 'focus.start', call: async () => send('POST', '/focus/start', { task_id: (await newTask('Focus')).id, minutes: 60 }), before: 1 },
  'POST /focus/pause': { leaves: 'act', verb: 'focus.pause', call: () => send('POST', '/focus/pause', {}) },
  'POST /focus/resume': { leaves: 'act', verb: 'focus.resume', call: () => send('POST', '/focus/resume', {}) },
  'POST /focus/extend': { leaves: 'act', verb: 'focus.extend', call: () => send('POST', '/focus/extend', { force: true }) },
  'POST /focus/interrupt': { leaves: 'act', verb: 'focus.interrupt', call: () => send('POST', '/focus/interrupt', {}) },
  'POST /focus/stop': { leaves: 'act', verb: 'focus.stop', call: () => send('POST', '/focus/stop', {}) },
  'POST /focus/complete': { leaves: 'act', verb: 'focus.complete', call: async () => {
    await send('POST', '/focus/start', { task_id: (await newTask('Finish')).id, minutes: 60 });
    return send('POST', '/focus/complete', {});
  }, before: 2 },
  'POST /focus/abandon': { leaves: 'act', verb: 'focus.abandon', call: async () => {
    await send('POST', '/focus/start', { task_id: (await newTask('Drop')).id, minutes: 60 });
    return send('POST', '/focus/abandon', {});
  }, before: 2 },
  // Nudges (Phase 7): an answer that changes nothing of the owner's leaves a line of its own (Let it slip);
  // quiet leaves one line; read and clear are bookkeeping (journal.js NOT_AUDITED).
  'POST /nudges/answer': { leaves: 'act', verb: 'nudge.let_slip', call: async () => send('POST', '/nudges/answer', { id: atRisk((await newTask('Slipping')).id), verb: 'let_slip' }), before: 1 },
  'POST /nudges/quiet': { leaves: 'act', verb: 'nudge.quiet', call: () => send('POST', '/nudges/quiet', { minutes: 60 }) },
  'POST /nudges/read': { leaves: 'none', call: () => send('POST', '/nudges/read') },
  'POST /nudges/alarms': { leaves: 'none', call: () => send('POST', '/nudges/alarms', { device: 'phone0001', ids: [] }) },
  'DELETE /nudges': { leaves: 'none', call: () => send('DELETE', '/nudges') },
  // 7b: Home Assistant's token is an audit line that names no value.
  'POST /nudges/test': { leaves: 'none', call: () => send('POST', '/nudges/test', {}) },
  'POST /nudges/channel/devices': { leaves: 'none', call: () => send('POST', '/nudges/channel/devices', {}) },
  'PUT /nudges/channel-token': { leaves: 'audit', says: 'The Home Assistant token was changed', call: () => send('PUT', '/nudges/channel-token', { token: 'eyJ.ha-token' }) },
  // Phase 9a: what is remembered is journaled like a task; forgetting leaves a line that cannot be undone.
  'POST /memories': { leaves: 'act', verb: 'memory.add', call: () => send('POST', '/memories', { text: 'The plumber is called Dev.' }) },
  'PATCH /memories/x': { leaves: 'act', verb: 'memory.change', call: async () => send('PATCH', `/memories/${(await send('POST', '/memories', { text: 'Gate code 4411.' })).data.memory.id}`, { text: 'Gate code 4412.' }), before: 1 },
  'DELETE /memories/x': { leaves: 'act', verb: 'memory.delete', call: async () => send('DELETE', `/memories/${(await send('POST', '/memories', { text: 'Bins go out Tuesday.' })).data.memory.id}`), before: 1 },
  'DELETE /memories/x?forget=1': { leaves: 'act', verb: 'memory.forget', call: async () => send('DELETE', `/memories/${(await send('POST', '/memories', { text: 'Wifi is on the router.' })).data.memory.id}?forget=1`), before: 1 },
  // Phase 10: what is kept up at home, each write one act of the owner's.
  'POST /upkeep': { leaves: 'act', verb: 'upkeep.add', call: () => send('POST', '/upkeep', { name: 'Fridge', every_days: 7, minutes: 10 }) },
  'PATCH /upkeep/x': { leaves: 'act', verb: 'upkeep.change', call: async () => send('PATCH', `/upkeep/${(await send('POST', '/upkeep', { name: 'Oven', every_days: 7, minutes: 10 })).data.items[0].id}`, { minutes: 15 }), before: 1 },
  'DELETE /upkeep/x': { leaves: 'act', verb: 'upkeep.delete', call: async () => send('DELETE', `/upkeep/${(await send('POST', '/upkeep', { name: 'Gutters', every_days: 90, minutes: 30 })).data.items[0].id}`), before: 1 },
  'POST /upkeep/x/done': { leaves: 'act', verb: 'upkeep.done', call: async () => send('POST', `/upkeep/${(await send('POST', '/upkeep', { name: 'Plants', every_days: 3, minutes: 5 })).data.items[0].id}/done`, {}), before: 1 },
  'POST /day/energy': { leaves: 'act', verb: 'energy.set', call: () => send('POST', '/day/energy', { level: 'low' }) },
  // Phase 11: Forget, one act of the owner's; a row learned is written beside the server first.
  'POST /learning/reset': { leaves: 'act', verb: 'learning.reset', call: () => {
    write((db) => db.prepare("INSERT INTO learned (scope, key, percent, observed, median_x100, previous, changed_at, since, updated_at) VALUES ('context', 'admin', 50, 6, 170, 0, 1, 0, 1)").run());
    return send('POST', '/learning/reset', { scope: 'context', key: 'admin' });
  } },
  // Phase 12a: a way there changed is one act of the owner's; a clear is one line that cannot be undone.
  'PUT /places': { leaves: 'act', verb: 'place.set', call: () => {
    write((db) => db.prepare("INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at) VALUES ('mill lane', 'Mill Lane', 20, 10, 1, 1)").run());
    return send('PUT', '/places', { key: 'mill lane', before_minutes: 25, after_minutes: 10 });
  } },
  'POST /places/clear': { leaves: 'act', verb: 'place.clear', call: () => send('POST', '/places/clear', { key: 'mill lane' }) },
  // Phase 12b: a reading is not the owner's data and keeps no image (a start it causes is an act of its own).
  'POST /signals': { leaves: 'none', call: () => send('POST', '/signals', { signals: [{ key: 'presence.home', value: 'home' }] }) },
  'POST /signals/doubt': { leaves: 'none', call: () => send('POST', '/signals/doubt', { key: 'presence.home' }) },
  'POST /signals/clear': { leaves: 'none', call: () => send('POST', '/signals/clear', {}) },
  'POST /say': { leaves: 'none', call: () => send('POST', '/say', { text: "what's next" }) },
  'POST /capture': { leaves: 'none', call: () => send('POST', '/capture', { text: 'remember the milk', wait_ms: 0 }) },
};

/** A said at_risk nudge about `taskId`, written beside the server as a pass would. → its id */
function atRisk(taskId) {
  const now = clock();
  const id = `risk-${taskId}`;
  write((db) => {
    db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, quiet, sent_at, created_at, updated_at)
      VALUES (?, ?, 'at_risk', 'task', ?, ?, 2, ?, ?, 'A date at risk', 'Something with a fixed date no longer fits.', 'Short.', ?, 'sent', 0, ?, ?, ?)`)
      .run(id, `at_risk:${taskId}`, taskId, String(now + DAY), now, now + DAY, JSON.stringify([{ term: 'at_risk', short_minutes: 30 }, { term: 'deadline', deadline_ts: now + DAY, deadline_kind: 'hard' }]), now, now, now);
  });
  return id;
}

/** An open inbox item, written beside the server. → its id */
function inboxItem(id) {
  write((db) => {
    db.prepare("INSERT INTO capture_items (id, capture_id, position, kind, title, detail, fields, status, created_at) VALUES (?, 'cbase', 0, 'idea', ?, '', '{}', 'open', ?)").run(id, `Idea ${id}`, clock());
  });
  return id;
}

describe('the route table', () => {
  test('names every write the server registers', () => {
    const writes = registeredRoutes().filter((r) => !r.startsWith('GET '));
    assert.deepEqual(writes.filter((r) => !(r in WRITES)), [], 'add each new write route to WRITES, with what it leaves');
  });
});

describe('every write', () => {
  test('after each write route the journal has one more line, or none for those left out', async () => {
    // Beside it, what each write touched: a trigger on every table records (table, op) while it runs.
    write(installProbe);
    // The capture the inbox items below come from, made before any write is watched.
    write((db) => db.prepare("INSERT INTO captures (id, text, source, status, attempts, bad_outputs, next_attempt_at, created_at, processed_at, kind) VALUES ('cbase', 'ideas', 'app', 'processed', 1, 0, 0, ?, ?, 'capture')").run(clock(), clock()));
    const unjournaled = [];
    const watched = new Set();
    for (const [route, { leaves, verb, says, whenChanged, call, before: setupLines = 0 }] of Object.entries(WRITES)) {
      const start = count();
      write((db) => db.exec('DELETE FROM probe_writes'));
      const { status, data } = await call();
      // An act offered for undo wrote only what its undo gives back, and bookkeeping.
      if (data?.journal?.undoable) {
        const touched = write((db) => db.prepare('SELECT DISTINCT tbl, op FROM probe_writes ORDER BY tbl, op').all());
        for (const { tbl } of touched) watched.add(tbl);
        const outside = touched.filter(({ tbl }) => !(tbl in JOURNALED) && !BOOKKEEPING.has(tbl));
        if (outside.length) unjournaled.push(`${route}: ${outside.map(({ tbl, op }) => `${op} ${tbl}`).join(', ')}`);
      }
      assert.ok(status < 400 || leaves === 'none', `${route}: ${status} ${JSON.stringify(data).slice(0, 200)}`);
      // Capture retry and the background model may add their own lines a moment later: the count is read now.
      const added = lines().slice(start);
      const own = added.slice(setupLines);
      if (leaves === 'none' || (whenChanged && data.journal === null)) {
        assert.deepEqual(own.map((l) => [l.verb, l.summary]), [], route);
        continue;
      }
      assert.equal(own.length, 1, `${route}: ${JSON.stringify(own.map((l) => [l.verb, l.summary]))}`);
      if (leaves === 'audit') {
        assert.deepEqual([own[0].kind, own[0].verb, own[0].undoable, own[0].why_not], ['action', 'audit', 0, 'audit'], route);
        assert.doesNotMatch(own[0].summary, /^Something was changed/, `${route} has words of its own`);
        if (says) assert.equal(own[0].summary, says, route);
      } else {
        assert.equal(own[0].verb, verb, route);
        assert.equal(own[0].actor, 'user', route);
        assert.deepEqual(data.journal, { id: own[0].id, summary: own[0].summary, undoable: Boolean(own[0].undoable) }, route);
      }
    }
    write(removeProbe);
    assert.deepEqual(unjournaled, []);
    // The probe saw the writes: tasks, events, projects, the day's rows and the plan.
    for (const table of ['tasks', 'events', 'projects', 'day_overrides', 'day_windows', 'day_state', 'capture_items', 'plans', 'journal']) assert.ok(watched.has(table), table);
    // No write, of these or in the background, fell back to words of no route.
    assert.deepEqual(lines().filter((l) => /^Something was changed/.test(l.summary)).map((l) => l.summary), []);
  });
});

describe('what a line says', () => {
  test('a line about settings names no value', async () => {
    const secret = 'caldav-password-71';
    await send('POST', '/sources', { name: 'Private', type: 'caldav', url: `${UNREACHABLE}/dav/`, username: 'me', password: secret });
    await send('PUT', '/settings', { ollama: { model: 'secret-model-name-9' } });
    const text = read((db) => JSON.stringify([db.prepare('SELECT * FROM journal').all(), db.prepare('SELECT * FROM journal_changes').all()]));
    assert.ok(!text.includes(secret));
    assert.ok(!text.includes('secret-model-name-9'));
    assert.ok(!text.includes('Private'));
  });

  test('hours added to a day and taken away are said on the clock voice uses', async () => {
    const day = dayAhead(3);
    const added = await send('POST', `/day/${day}/windows`, { start_minute: 5 * 60, end_minute: 6 * 60 + 30, area: 'work' });
    assert.match(added.data.journal.summary, /: work 5 AM–6:30 AM added$/);
    const id = read((db) => db.prepare('SELECT id FROM day_windows WHERE day = ? AND start_minute = ?').get(day, 5 * 60).id);
    const gone = await send('DELETE', `/day/${day}/windows/${id}`);
    assert.match(gone.data.journal.summary, /: work 5 AM–6:30 AM taken away$/);
  });

  test('deleting a task answers with a line that can be undone', async () => {
    const task = await newTask('Expenses');
    const { data } = await send('DELETE', `/tasks/${task.id}`);
    assert.deepEqual([data.journal.summary, data.journal.undoable], ['‘Expenses’ deleted', true]);
    const line = lines().find((l) => l.id === data.journal.id);
    assert.deepEqual([line.entity_type, line.entity_id], ['task', task.id]);
    assert.equal(read((db) => db.prepare('SELECT op FROM journal_changes WHERE entry_id = ?').all(line.id)).map((c) => c.op).join(), 'delete');
  });

  test('changing a repeating event answers with a line that cannot, and says repeating', async () => {
    const start = clock() + DAY;
    const created = await send('POST', '/events', { title: 'Standup', start_ts: start, end_ts: start + 15 * MIN, repeat: { freq: 'daily' } });
    assert.deepEqual([created.data.journal.undoable, lines().at(-1).why_not], [false, 'repeating']);
    const { data } = await send('PATCH', `/events/${created.data.event.id}`, { title: 'Daily standup', scope: 'series' });
    assert.equal(data.journal.undoable, false);
    assert.equal(lines().at(-1).why_not, 'repeating');
    assert.equal(read((db) => db.prepare('SELECT COUNT(*) AS n FROM journal_changes WHERE entry_id = ?').get(data.journal.id).n), 0);
  });

  test('a refused write (400, 409) leaves no line', async () => {
    const task = await newTask('Versioned');
    const start = count();
    assert.equal((await send('POST', '/tasks', { title: '' })).status, 400);
    assert.equal((await send('PATCH', `/tasks/${task.id}`, { title: 'Old copy', version: task.version + 5 })).status, 409);
    assert.equal((await send('PUT', '/settings', { horizonDays: 'many' })).status, 400);
    assert.equal(count(), start);
  });

  test("the reply's journal is null when a save changed nothing", async () => {
    const task = await newTask('Same');
    const start = count();
    const { data } = await send('PATCH', `/tasks/${task.id}`, { title: 'Same' });
    assert.equal(data.journal, null);
    const settings = (await server.api('/settings')).data;
    await send('PUT', '/settings', { horizonDays: settings.horizonDays });
    assert.deepEqual(lines().slice(start).map((l) => [l.verb, l.summary]), []);
  });

  test('a task created with a new project is one act with two images', async () => {
    const { data } = await send('POST', '/tasks', { title: 'Plant tulips', duration_minutes: 30, new_project: 'Bulbs' });
    const changes = read((db) => db.prepare('SELECT tbl, op FROM journal_changes WHERE entry_id = ? ORDER BY seq').all(data.journal.id));
    assert.deepEqual(changes, [{ tbl: 'projects', op: 'insert' }, { tbl: 'tasks', op: 'insert' }]);
  });

  test('the plan a write caused is linked to its line', async () => {
    const { data } = await send('POST', '/tasks', { title: 'Linked', duration_minutes: 45 });
    assert.ok(data.schedule.blocks.some((b) => b.task_id === data.task.id));
    assert.equal(lines().find((l) => l.id === data.journal.id).plan_id, data.schedule.planId);
  });

  test('a write with no act open records no image', async () => {
    const before = read((db) => db.prepare('SELECT COUNT(*) AS n FROM journal_changes').get().n);
    ollama.on('POST /api/chat', { json: { message: { role: 'assistant', content: JSON.stringify({ items: [{ kind: 'note', title: 'Milk is in the fridge', detail: '', commitment: 'tentative', priority: 'medium', duration_minutes: 30, deadline: null, category: 'personal', project: null, start: null, end: null, stated: ['title'] }] }) } } });
    const { data } = await send('POST', '/capture', { text: 'the milk is in the fridge', wait_ms: 3000 });
    await waitFor(async () => (await server.api(`/captures/${data.capture.id}`)).data.status === 'processed', { what: 'the note to be sorted' });
    assert.equal(read((db) => db.prepare('SELECT COUNT(*) AS n FROM journal_changes').get().n), before);
    assert.equal(read((db) => db.prepare('SELECT COUNT(*) AS n FROM journal WHERE capture_id = ?').get(data.capture.id).n), 0);
  });

  test('a task said is one act of Flow, linked to the words', async () => {
    ollama.on('POST /api/chat', { json: { message: { role: 'assistant', content: JSON.stringify({ items: [{ kind: 'task', title: 'Call the plumber', detail: '', commitment: 'clear', priority: 'medium', duration_minutes: 15, deadline: null, category: 'personal', project: null, start: null, end: null, stated: ['title'] }] }) } } });
    const { data } = await send('POST', '/capture', { text: 'I need to call the plumber', wait_ms: 3000 });
    const line = await waitFor(() => lines().find((l) => l.capture_id === data.capture.id), { what: 'the sorted capture line' });
    assert.deepEqual([line.actor, line.verb, line.policy, line.undoable], ['system', 'capture.sort', 'capture.create_task', 1]);
    assert.match(line.summary, /^1 task from what you said at \d{1,2}(:\d\d)? [AP]M: ‘Call the plumber’$/);
    // One task made: the line is the task's, and its history holds it.
    const task = (await server.api('/tasks')).data.find((t) => t.title === 'Call the plumber');
    assert.deepEqual([line.entity_type, line.entity_id], ['task', task.id]);
    assert.ok((await server.api(`/journal?entity=task:${task.id}`)).data.entries.some((e) => e.verb === 'capture.sort'));
    // The plan its replan stored is linked to its line: the block says what placed it, and the line keeps the plan before.
    const block = await waitFor(async () => (await server.api('/schedule')).data.blocks.find((b) => b.task_id === task.id), { what: 'the task planned' });
    const { data: why } = await server.api(`/explain?type=block&id=${block.id}`);
    assert.equal(why.placed?.journal_id, line.id);
    assert.ok(read((db) => db.prepare('SELECT plan_before FROM journal WHERE id = ?').get(line.id).plan_before));
  });

  test('a fresh replan that closes a gap is one act, undone by its plan before; one that moves nothing leaves none', async () => {
    const first = await newTask('First', { duration_minutes: 120, priority: 'high' });
    const second = await newTask('Second', { duration_minutes: 60, priority: 'low' });
    const before = (await server.api('/schedule')).data.blocks.find((b) => b.task_id === second.id);
    await send('DELETE', `/tasks/${first.id}`);
    // Deleting the first task leaves a gap; the second keeps its place until asked.
    assert.equal((await server.api('/schedule')).data.blocks.find((b) => b.task_id === second.id).start_ts, before.start_ts);
    const start = count();
    const { data } = await send('POST', '/schedule/replan', { fresh: true });
    assert.ok(data.schedule.blocks.find((b) => b.task_id === second.id).start_ts < before.start_ts, 'the gap is closed');
    // Counted by verb: a thought sorted beside the test adds its own line (capture.sort), not a plan's.
    const plans = () => lines().slice(start).filter((l) => l.verb.startsWith('plan.'));
    const extra = () => lines().slice(start).map((l) => l.verb).join(', ');
    const [line] = plans();
    assert.deepEqual([line.verb, line.undoable, line.plan_id, data.journal.id], ['plan.fresh', 1, data.schedule.planId, line.id], `lines since: ${extra()}`);
    assert.equal(JSON.parse(read((db) => db.prepare('SELECT plan_before FROM journal WHERE id = ?').get(line.id).plan_before)).blocks.find((b) => b.task_id === second.id).start_ts, before.start_ts);
    const again = await send('POST', '/schedule/replan', { fresh: true });
    assert.equal(again.data.journal, null, 'nothing moved the second time');
    assert.equal(plans().length, 1, `lines since: ${extra()}`);
  });

  test('a buddy adding a task is an act of the buddy', async () => {
    const buddy = (await send('POST', '/buddies', { name: 'Ana', url: UNREACHABLE, secret: 'buddy-secret-for-journal' })).data;
    const r = await fetch(`${server.url}/api/federation/propose`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-flow-secret': 'buddy-secret-for-journal' },
      body: JSON.stringify({ title: 'Help Ana move', duration_minutes: 30 }),
    });
    assert.equal(r.status, 200);
    const line = lines().at(-1);
    assert.deepEqual([line.actor, line.verb, line.policy, line.summary, line.undoable], [`buddy:${buddy.id}`, 'buddy.task', 'buddy.create_task', '‘Help Ana move’ added by Ana', 1]);
  });

  test('a buddy task that does not fit leaves no line and no task', async () => {
    await send('POST', '/buddies', { name: 'Bo', url: UNREACHABLE, secret: 'buddy-secret-too-big' });
    const start = count();
    const r = await fetch(`${server.url}/api/federation/propose`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-flow-secret': 'buddy-secret-too-big' },
      body: JSON.stringify({ title: 'Impossible', duration_minutes: 600, deadline_ts: clock() + 30 * MIN }),
    });
    assert.deepEqual(await r.json(), { ok: false, reason: 'no_room' });
    assert.equal(count(), start);
    assert.equal((await server.api('/tasks')).data.some((t) => t.title === 'Impossible'), false);
  });
});

const movers = () => moversOf(server);

describe('recent changes and undo over HTTP', () => {
  const revision = async () => (await server.api('/revision')).data.revision;
  /** The revision now and what could move it, read together, once nothing else can move it (settled). */
  const still = async () => {
    await settled(server);
    return { rev: await revision(), seen: movers() };
  };
  /** Fails, naming what moved, when the revision is not `at.rev`. */
  const assertStill = async (at, why) => {
    const now = await revision();
    if (now !== at.rev) assert.fail(`${why}: the revision moved ${at.rev} → ${now}; written meanwhile: ${whatMoved(at.seen, movers()) || 'nothing seen'}`);
  };
  const blocksOf = (schedule, taskId) => schedule.blocks.filter((b) => b.task_id === taskId).map((b) => [b.id, b.start_ts, b.end_ts]);

  test('delete a task, undo, and it is planned again where it was', async () => {
    const task = await newTask('Tax return', { duration_minutes: 90 });
    // The plan the creation asked for in the background is made before the delete (review M8).
    await settled(server);
    const planned = blocksOf((await server.api('/schedule')).data, task.id);
    const { data: deleted } = await send('DELETE', `/tasks/${task.id}`);
    assert.deepEqual(blocksOf(deleted.schedule, task.id), []);
    const { status, data } = await send('POST', `/journal/${deleted.journal.id}/undo`);
    assert.equal(status, 200);
    assert.equal(data.ok, true);
    assert.deepEqual(data.undone, { id: deleted.journal.id, summary: '‘Tax return’ deleted' });
    assert.deepEqual([data.journal.summary, data.journal.undoable], ['Took back: ‘Tax return’ deleted', false]);
    assert.deepEqual(blocksOf(data.schedule, task.id), planned);
    const back = (await server.api('/tasks')).data.find((t) => t.id === task.id);
    assert.deepEqual({ ...back, version: 0, updated_at: 0 }, { ...task, version: 0, updated_at: 0 });
  });

  test('a plan made between a delete and its undo: the task is back, and no new time is said when its times are as they were (review M8)', async () => {
    const task = await newTask('Ledger', { duration_minutes: 90 });
    await settled(server);
    const times = (schedule) => schedule.blocks.filter((b) => b.task_id === task.id).map((b) => [b.start_ts, b.end_ts]);
    const planned = times((await server.api('/schedule')).data);
    const { data: deleted } = await send('DELETE', `/tasks/${task.id}`);
    // A plan in between (as the tick or a background plan makes): the plan of before is not the latest.
    assert.equal((await send('POST', '/schedule/replan', {})).status, 200);
    await settled(server);
    const { status, data } = await send('POST', `/journal/${deleted.journal.id}/undo`);
    assert.equal(status, 200);
    assert.ok((await server.api('/tasks')).data.some((t) => t.id === task.id), 'the task is back');
    assert.deepEqual(times(data.schedule), planned, 'planned again at the same times');
    assert.deepEqual(data.notes.filter((n) => /new times?\.$/.test(n)), [], 'no new time is claimed');
  });

  test('a meeting put between a delete and its undo over the task\'s time: the task is back, and the note says it has a new time (review M8)', async () => {
    const task = await newTask('Audit', { duration_minutes: 90 });
    await settled(server);
    const times = (schedule) => schedule.blocks.filter((b) => b.task_id === task.id).map((b) => [b.start_ts, b.end_ts]);
    const planned = times((await server.api('/schedule')).data);
    const { data: deleted } = await send('DELETE', `/tasks/${task.id}`);
    // A meeting is put in between over the time the deleted task had: the plan made for it is the latest.
    const { data: meeting } = await send('POST', '/events', { title: 'Board meeting', start_ts: planned[0][0] - 30 * MIN, end_ts: planned.at(-1)[1] + 30 * MIN });
    await settled(server);
    const { status, data } = await send('POST', `/journal/${deleted.journal.id}/undo`);
    assert.equal(status, 200);
    assert.ok((await server.api('/tasks')).data.some((t) => t.id === task.id), 'the task is back');
    assert.notDeepEqual(times(data.schedule), planned, 'it has another time');
    assert.ok(data.notes.some((n) => /new times?\.$/.test(n)), JSON.stringify(data.notes));
    await send('DELETE', `/events/${meeting.event.id}`);
  });

  test('undo twice: the second is refused and nothing changes', async () => {
    const { data: created } = await send('POST', '/tasks', { title: 'Once', duration_minutes: 30 });
    assert.equal((await send('POST', `/journal/${created.journal.id}/undo`)).status, 200);
    const at = await still();
    const start = count();
    const again = await send('POST', `/journal/${created.journal.id}/undo`);
    assert.deepEqual([again.status, again.data.code], [409, 'already_undone']);
    await assertStill(at, 'a refused undo');
    assert.equal(count(), start);
  });

  test('edit after delete-undo with the old version: refused with the current row', async () => {
    const task = await newTask('Versioned again');
    const { data: deleted } = await send('DELETE', `/tasks/${task.id}`);
    await send('POST', `/journal/${deleted.journal.id}/undo`);
    const stale = await send('PATCH', `/tasks/${task.id}`, { title: 'From an old copy', version: task.version });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'conflict');
    assert.equal(stale.data.current.title, 'Versioned again');
    assert.equal(stale.data.current.version, task.version + 1);
  });

  test('a task edited since its change: 409 with what changed, and the task untouched', async () => {
    const task = await newTask('Slides');
    const { data: first } = await send('PATCH', `/tasks/${task.id}`, { duration_minutes: 120 });
    await send('PATCH', `/tasks/${task.id}`, { duration_minutes: 150 });
    const before = (await server.api('/tasks')).data.find((t) => t.id === task.id);
    const at = await still();
    const { status, data } = await send('POST', `/journal/${first.journal.id}/undo`);
    assert.equal(status, 409);
    assert.equal(data.code, 'moved_on');
    assert.equal(data.error, 'Not taken back: ‘Slides’ was changed after it. Nothing was changed.');
    assert.deepEqual(data.blocked, [{ table: 'tasks', row_id: task.id, title: 'Slides', why: 'changed', fields: ['duration_minutes'] }]);
    assert.deepEqual((await server.api('/tasks')).data.find((t) => t.id === task.id), before);
    await assertStill(at, 'the revision moves on an undo and not on a refused one');
  });

  test('what cannot be undone says why, and an unknown change is 404', async () => {
    await send('PUT', '/settings', { horizonDays: 13 });
    const audit = lines().at(-1);
    const refused = await send('POST', `/journal/${audit.id}/undo`);
    assert.deepEqual([refused.status, refused.data.code, refused.data.why], [409, 'not_undoable', 'audit']);
    const { data: created } = await send('POST', '/tasks', { title: 'Undo me', duration_minutes: 30 });
    const { data: undone } = await send('POST', `/journal/${created.journal.id}/undo`);
    const ofUndo = await send('POST', `/journal/${undone.journal.id}/undo`);
    assert.deepEqual([ofUndo.status, ofUndo.data.code, ofUndo.data.why], [409, 'not_undoable', 'is_undo']);
    assert.deepEqual([(await send('POST', '/journal/nope/undo')).status, (await server.api('/journal/nope')).status], [404, 404]);
  });

  test('the list is newest first, pages by time and filters by task', async () => {
    const task = await newTask('Filtered');
    await send('PATCH', `/tasks/${task.id}`, { title: 'Filtered, renamed' });
    const { data } = await server.api(`/journal?entity=task:${task.id}`);
    assert.deepEqual(data.entries.map((e) => e.verb), ['task.update', 'task.create']);
    assert.equal(data.more, false);
    const page = (await server.api('/journal?limit=1')).data;
    assert.deepEqual([page.entries.length, page.more], [1, true]);
    const older = (await server.api(`/journal?limit=200&before=${page.entries[0].ts}`)).data;
    assert.ok(older.entries.every((e) => e.ts < page.entries[0].ts));
    // With the last line's id, the next page starts right after it, its own millisecond included.
    const next = (await server.api(`/journal?limit=200&before=${page.entries[0].ts}&before_id=${page.entries[0].id}`)).data;
    assert.ok(next.entries.length >= older.entries.length && !next.entries.some((e) => e.id === page.entries[0].id));
    for (const [query, field] of [['limit=0', 'limit'], ['limit=201', 'limit'], ['limit=x', 'limit'], ['before=soon', 'before'], ['entity=task', 'entity'], ['entity=buddy:1', 'entity'], ['before_id=l1', 'before_id'],
      // Given twice (a list), a parameter is refused like any other bad value.
      ['entity=task:a&entity=task:b', 'entity'], ['before=1&before_id=a&before_id=b', 'before_id'], ['before=1&before=2', 'before'], ['limit=1&limit=2', 'limit']]) {
      const r = await server.api(`/journal?${query}`);
      assert.deepEqual([r.status, r.data.code, Object.keys(r.data.fields)], [400, 'invalid_request', [field]], query);
    }
  });

  test('an entry shows the fields that changed', async () => {
    const task = await newTask('Fields');
    const { data: edited } = await send('PATCH', `/tasks/${task.id}`, { duration_minutes: 75, priority: 'high' });
    const { data } = await server.api(`/journal/${edited.journal.id}`);
    assert.equal(data.summary, '‘Fields’ changed: priority, estimate');
    assert.deepEqual(data.changes.map((c) => [c.table, c.row_id, c.op, c.title]), [['tasks', task.id, 'update', 'Fields']]);
    assert.deepEqual(data.changes[0].fields.map((f) => [f.name, f.before, f.after]).sort(), [['duration_minutes', 60, 75], ['priority', 'medium', 'high']]);
  });

  test('a task moved to in progress, or back, says its status changed', async () => {
    const task = await newTask('Started');
    const { data: started } = await send('PATCH', `/tasks/${task.id}`, { status: 'in_progress' });
    assert.equal(started.journal.summary, '‘Started’ changed: status');
    const { data: back } = await send('PATCH', `/tasks/${task.id}`, { status: 'todo' });
    assert.equal(back.journal.summary, '‘Started’ changed: status');
  });

  test('a block says which plan placed it and what caused it', async () => {
    const { data } = await send('POST', '/tasks', { title: 'Placed', duration_minutes: 30 });
    const block = data.schedule.blocks.find((b) => b.task_id === data.task.id);
    const { data: why } = await server.api(`/explain?type=block&id=${block.id}`);
    assert.deepEqual(why.placed, { at: data.schedule.generatedAt, reason: 'task.changed', journal_id: data.journal.id });
  });
});

describe('the audit beside other writes', () => {
  test('a calendar read again while a task is marked done: one line each, and none for the other', async () => {
    const ics = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n';
    const feed = await startFake({ 'GET /cal.ics': { body: ics, headers: { 'Content-Type': 'text/calendar' } } });
    try {
      const { data } = await send('POST', '/sources', { name: 'Slow', url: `${feed.url}/cal.ics` });
      feed.on('GET /cal.ics', () => new Promise((resolve) => { setTimeout(() => resolve({ body: ics, headers: { 'Content-Type': 'text/calendar' } }), 500); }));
      const task = await newTask('Done during a sync');
      const from = count();
      const syncing = send('POST', `/sources/${data.source.id}/sync`);
      await new Promise((r) => { setTimeout(r, 100); });
      assert.equal((await send('PATCH', `/tasks/${task.id}`, { status: 'done' })).status, 200);
      assert.equal((await syncing).status, 200);
      // Only the lines of these two requests (a thought from an earlier test may be sorted meanwhile).
      const added = lines().slice(from).filter((l) => l.verb === 'task.done' || l.verb === 'audit').map((l) => [l.verb, l.summary]);
      assert.deepEqual(added.sort(), [['audit', 'A calendar was read again'], ['task.done', '‘Done during a sync’ marked done']]);
      await send('DELETE', `/sources/${data.source.id}`);
    } finally {
      await feed.stop();
    }
  });
});

describe('a save of what is already stored', () => {
  test('changes nothing: no version, no revision, no line, for a task, an event and a project', async () => {
    const task = await newTask('Unchanged', { priority: 'high' });
    const start = Math.ceil((clock() + DAY) / (15 * MIN)) * 15 * MIN;
    const event = (await send('POST', '/events', { title: 'Same', start_ts: start, end_ts: start + 60 * MIN })).data.event;
    const project = (await send('POST', '/projects', { name: 'Same' })).data;
    const from = count();
    const revision = (await server.api('/revision')).data.revision;
    const saves = [
      ['tasks', task.id, await send('PATCH', `/tasks/${task.id}`, { title: 'Unchanged', priority: 'high', version: task.version })],
      ['events', event.id, await send('PATCH', `/events/${event.id}`, { title: 'Same', start_ts: start, end_ts: start + 60 * MIN })],
      ['projects', project.id, await send('PATCH', `/projects/${project.id}`, { name: 'Same' })],
    ];
    for (const [table, id, reply] of saves) {
      assert.equal(reply.status, 200, table);
      assert.equal(reply.data.journal, null, table);
      if (table !== 'projects') assert.equal(read((db) => db.prepare(`SELECT version FROM ${table} WHERE id = ?`).get(id).version), 1, table);
    }
    assert.equal(saves[0][2].data.task.version, 1);
    assert.equal((await server.api('/revision')).data.revision, revision);
    assert.equal(count(), from);
  });
});

describe('times sent as fractions', () => {
  test('an event with a time that is not a whole number of milliseconds is refused; whole ones are taken back at once', async () => {
    const start = Math.ceil((clock() + DAY) / (15 * MIN)) * 15 * MIN;
    const odd = await send('POST', '/events', { title: 'Fraction', start_ts: start + 0.123456789, end_ts: start + 60 * MIN });
    assert.equal(odd.status, 400);
    assert.equal((await server.api('/events')).data.filter((e) => e.title === 'Fraction').length, 0);
    const made = await send('POST', '/events', { title: 'Whole', start_ts: start, end_ts: start + 60 * MIN });
    assert.equal((await send('POST', `/journal/${made.data.journal.id}/undo`)).status, 200);
    const moved = await send('POST', '/events', { title: 'Moved', start_ts: start, end_ts: start + 60 * MIN });
    assert.equal((await send('PATCH', `/events/${moved.data.event.id}`, { start_ts: start + 0.5 })).status, 400);
  });
});

describe('a project\'s state (8a Task 4)', () => {
  test('each change of state is one project.state line in its words, linked to the plan it made; a rename stays project.update', async () => {
    const other = (await send('POST', '/projects', { name: 'Garden' })).data;
    const p = (await send('POST', '/projects', { name: 'Flow', status: 'idea' })).data;
    // An undated task: activating plans it, finishing unplans it, the other changes leave the plan as it is.
    await send('POST', '/tasks', { title: 'Flow work', project_id: p.id, duration_minutes: 60 });
    await settled(server);
    const said = [];
    const linked = [];
    for (const status of ['paused', 'active', 'done', 'dropped', 'idea']) {
      const before = (await server.api('/schedule')).data.planId;
      // Other files' projects stand in this database: the activation is forced past the limit.
      const r = await send('PATCH', `/projects/${p.id}`, { status, ...(status === 'active' ? { force: true } : {}) });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const line = read((db) => db.prepare('SELECT verb, summary, plan_id, plan_before FROM journal WHERE id = ?').get(r.data.journal.id));
      assert.equal(line.verb, 'project.state');
      assert.ok(line.plan_before, 'the plan before is kept for its undo');
      // Linked to the plan it made when it made one, and to none when the plan stayed as it was (review: strict).
      const made = r.data.schedule.planId !== before;
      assert.equal(line.plan_id, made ? r.data.schedule.planId : null, `${status}: the plan it made`);
      if (made) linked.push(status);
      said.push(line.summary);
    }
    assert.deepEqual(linked, ['active', 'done']);
    assert.deepEqual(said, ['‘Flow’ paused', '‘Flow’ activated', '‘Flow’ finished', '‘Flow’ dropped', '‘Flow’ kept as an idea']);
    const swapped = await send('PATCH', `/projects/${p.id}`, { status: 'active', instead: other.id });
    assert.equal(swapped.data.journal.summary, '‘Flow’ activated instead of ‘Garden’');
    const renamed = await send('PATCH', `/projects/${p.id}`, { note: 'Why it matters.' });
    assert.equal(read((db) => db.prepare('SELECT verb FROM journal WHERE id = ?').get(renamed.data.journal.id).verb), 'project.update');
    for (const id of [p.id, other.id]) await send('DELETE', `/projects/${id}`);
  });
});
