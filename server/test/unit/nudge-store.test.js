process.env.TZ = 'UTC'; // These examples are written on the UTC clock.
// Unit: what Flow says, kept (src/nudge-store.js) on an in-memory database planned by the real
// scheduler: the pass, the switch, a last call confirmed, the answers, quiet, the list and why.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, replanIfDue, actOn } from '../../src/scheduler.js';
import { undo } from '../../src/undo.js';
import { getKv, bumpRevision, revision } from '../../src/plan-store.js';
import { writeProfile } from '../../src/profile.js';
import { SessionError, startSession, changeSession } from '../../src/focus-sessions.js';
import {
  pass, passOwed, somethingDue, waitingOf, reportAlarms, forgetSilentPhones, answerNudge, setQuiet, listNudges, pendingNudges, coachingOf, explainNudge, markRead, clearList, pruneNudges,
  addMessage, legacyList, nudgeStatus, NudgeError, PRUNE_AFTER_MS, PENDING_MAX, tickNudges, waitOn, endWait,
} from '../../src/nudge-store.js';
import { passes, contextOf, wantedNudges } from '../../src/nudges.js';
import { setChannelToken, saveState, stateOf } from '../../src/nudge-channels.js';
import { needsYou, repeatOne } from '../../src/nudge-voice.js';
import { writeImportedTravel } from '../../src/places-store.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 2030-01-07 at 10:00 UTC: work hours are 09:00–17:00 on weekdays. */
const T0 = Date.UTC(2030, 0, 7, 10);

let n = 0;
const uid = () => `id${++n}`;
function setup({ tasks = [], events = [], shape = true } = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  if (!shape) writeProfile(db, { values: { day_shape: false } }, { now: 0 });
  const emitted = [];
  const deps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: uid, emit: (type) => emitted.push(type), actor: 'user' };
  for (const t of tasks) addTask(db, t);
  for (const e of events) addEvent(db, e);
  replan(db, 'test', T0 - H, deps, { inputsChanged: true });
  return { db, deps, emitted };
}
function addTask(db, t) {
  db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, priority, created_at, updated_at, version)
    VALUES (@id, @title, @category, @duration_minutes, 30, @deadline_ts, @deadline_kind, @priority, 1, 1, 1)`)
    .run({ category: 'work', deadline_ts: null, deadline_kind: 'soft', priority: 'medium', title: t.id, duration_minutes: 60, ...t });
}
const addEvent = (db, e) => db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at) VALUES (?, ?, ?, ?, 1)').run(e.id, e.title ?? e.id, e.start_ts, e.end_ts);
/** An event moved as PATCH /api/events/:id moves it: one act, then the plan. → { journal } */
function moveEvent(db, deps, id, start, now) {
  const e = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  const out = actOn(db, { actor: 'user', verb: 'event.update', summary: 'moved', entity: { type: 'event', id } },
    () => db.prepare('UPDATE events SET start_ts = ?, end_ts = ?, version = version + 1 WHERE id = ?').run(start, start + e.end_ts - e.start_ts, id), { makeId: deps.makeId, now: () => now });
  out.link(replan(db, 'event.changed', now, deps, { inputsChanged: true }));
  return out;
}
const rows = (db) => db.prepare('SELECT * FROM nudges ORDER BY due_at, key').all();
const byKind = (db, kind) => db.prepare('SELECT * FROM nudges WHERE kind = ? ORDER BY due_at').all(kind);
const changes = (db) => db.prepare('SELECT total_changes() AS n').get().n;
/** A said row put in by hand, for the answers. */
function said(db, { id = 'x1', kind = 'up_next', subject = 'report', level = 1, fact = null, reason, due = T0, expires = T0 + H } = {}) {
  db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, sent_at, created_at, updated_at)
    VALUES (?, ?, ?, 'task', ?, ?, ?, ?, ?, 'T', 'B', 'D', ?, 'sent', ?, ?, ?)`)
    .run(id, `${kind}:${id}:${fact}`, kind, subject, fact, level, due, expires, JSON.stringify(reason ?? [{ term: 'planned_next', start_ts: due, end_ts: expires }]), due, due, due);
  return id;
}

// ---------- the pass ----------

test('the first pass on a database with a meeting in ten minutes and a task already due says nothing and records both', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 600, deadline_ts: T0 + 4 * H, deadline_kind: 'hard' }], events: [{ id: 'm', title: 'Standup', start_ts: T0 + 10 * MIN, end_ts: T0 + 25 * MIN }] });
  assert.equal(passOwed(db, T0), true);
  const out = pass(db, T0, deps);
  assert.deepEqual(out.said, []);
  assert.deepEqual(rows(db).filter((r) => r.kind !== 'up_next').map((r) => [r.kind, r.status]), [['at_risk', 'baseline'], ['leave', 'pending']]);
  assert.equal(getKv(db, 'nudges_armed_at'), String(T0));
  // The meeting is said five minutes before it starts; what was due at the first pass never is.
  const at = pass(db, T0 + 5 * MIN, deps);
  assert.deepEqual(at.said.map((x) => [x.kind, x.title, x.body]), [['leave', 'Starting soon', 'Your appointment starts at 10:10 AM.']]);
  assert.equal(db.prepare("SELECT status FROM nudges WHERE kind = 'at_risk'").get().status, 'baseline');
  assert.deepEqual(db.prepare('SELECT channel, status, attempts, sent_at FROM nudge_deliveries').all(), [{ channel: 'in_app', status: 'sent', attempts: 1, sent_at: T0 + 5 * MIN }]);
});

test('another connection writes while a pass reads: the pass is not lost to it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-pass-'));
  const db = new Database(path.join(dir, 'flow.db'));
  const beside = new Database(path.join(dir, 'flow.db'), { timeout: 0 });
  try {
    db.pragma('journal_mode = WAL');
    migrate(db, MIGRATIONS);
    const write = (value) => beside.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES ('beside', ?)").run(value);
    let refused = null;
    // The settings are read from the database, before the pass writes anything: the other one tries here.
    const getSettings = () => {
      getKv(db, 'settings');
      try {
        if (!refused) write('during');
      } catch (e) {
        refused = e.code;
      }
      return { horizonDays: 7 };
    };
    const logged = [];
    assert.equal(tickNudges(db, T0, { getSettings, refreshSeries: () => 0, makeId: uid, emit: () => {}, actor: 'user' }, { log: (line) => logged.push(line) }), true, logged.join());
    assert.equal(getKv(db, 'nudges_armed_at'), String(T0));
    assert.equal(refused, 'SQLITE_BUSY', 'the other one waits for the pass');
    write('after');
    assert.equal(getKv(db, 'beside'), 'after');
  } finally {
    beside.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Home Assistant active: what sounds is given to it once, in the pass; never what is quiet, nor what a phone holds; pending then sets no alarm (7b B, N25)', () => {
  const { db, deps } = setup({ events: [{ id: 'm', title: 'Standup', start_ts: T0 + 10 * MIN, end_ts: T0 + 25 * MIN }, { id: 'p', title: 'Call', start_ts: T0 + 3 * H, end_ts: T0 + 3 * H + 10 * MIN }] });
  const notify = { homeAssistant: { enabled: true, url: 'http://ha.lan', service: 'mobile_app_x', titles: true }, speaker: { enabled: false, entity: '', tts: '' } };
  const on = { ...deps, getSettings: () => ({ horizonDays: 7, notify }) };
  setChannelToken(db, T0, 'token');
  pass(db, T0, on);
  const pendingNow = pendingNudges(db, T0, on);
  assert.equal(pendingNow.alarms, false);
  assert.ok(pendingNow.nudges.length > 0 && pendingNow.nudges.every((x) => x.alarm === null));
  // The phone holds the second meeting's alarm (reported before the channel was active): it rings that one.
  const call = db.prepare("SELECT id FROM nudges WHERE kind = 'leave' AND subject_id = 'p'").get().id;
  db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status) VALUES (?, 'phone:phone0001', 'armed')").run(call);
  pass(db, T0 + 5 * MIN, on);
  pass(db, T0 + 3 * H - 5 * MIN, on);
  const outside = db.prepare("SELECT n.subject_id, d.channel, d.status FROM nudge_deliveries d JOIN nudges n ON n.id = d.nudge_id WHERE d.channel <> 'in_app' ORDER BY n.subject_id").all();
  assert.deepEqual(outside, [{ subject_id: 'm', channel: 'home_assistant', status: 'pending' }, { subject_id: 'p', channel: 'phone:phone0001', status: 'armed' }]);
  pass(db, T0 + 3 * H, on);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM nudge_deliveries WHERE channel = 'home_assistant'").get().n, 1, 'once');
  // Refused: the phone's alarms again.
  saveState(db, { ...stateOf(db), state: 'refused' });
  assert.equal(pendingNudges(db, T0 + 3 * H, on).alarms, true);
  // A quiet row (level 0, or over the budget) is not given to it.
  saveState(db, { ...stateOf(db), state: 'untested' });
  addMessage(db, T0 + 3 * H, 'hello', 'info', uid);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM nudge_deliveries d JOIN nudges n ON n.id = d.nudge_id WHERE d.channel = 'home_assistant' AND (n.quiet = 1 OR n.kind = 'message')").get().n, 0);
});

// ---------- Phase 12b: the speaker is quiet while nobody is home ----------

/** A departure due at the pass (twenty minutes' way to an event an hour on), the speaker on; presence as `reading`. → the channels its row was given */
function departureWith(reading) {
  const { db, deps } = setup({ events: [{ id: 'd', title: 'Dentist', start_ts: T0 + H, end_ts: T0 + 2 * H }] });
  db.prepare("UPDATE events SET travel_before_minutes = 20, travel_set = 1 WHERE id = 'd'").run();
  const notify = { homeAssistant: { enabled: true, url: 'http://ha.lan', service: 'mobile_app_x', titles: true }, speaker: { enabled: true, entity: 'assist_satellite.kitchen', tts: '' } };
  const on = { ...deps, getSettings: () => ({ horizonDays: 7, notify }) };
  setChannelToken(db, T0, 'token');
  replan(db, 'event.changed', T0, on);
  pass(db, T0, on);
  if (reading) {
    const r = { since: T0, observed_at: T0, expires_at: T0 + 12 * H, doubted: 0, ...reading };
    db.prepare("INSERT INTO signals (key, value, since, observed_at, received_at, expires_at, source, changed, doubted) VALUES ('presence.home', ?, ?, ?, ?, ?, 'session', 1, ?)")
      .run(r.value, r.since, r.observed_at, r.observed_at, r.expires_at, r.doubted);
  }
  const at = T0 + 35 * MIN;
  const out = pass(db, at, on);
  const leave = db.prepare("SELECT id, level, reason FROM nudges WHERE kind = 'leave' AND subject_id = 'd'").get();
  assert.ok(out.said.some((x) => x.id === leave.id), 'the time to leave is said');
  assert.ok(JSON.parse(leave.reason).some((t) => t.term === 'leave_by'));
  const channels = db.prepare('SELECT channel FROM nudge_deliveries WHERE nudge_id = ? ORDER BY channel').all(leave.id).map((d) => d.channel);
  return { channels, level: leave.level };
}

test('away and fresh: not spoken; the row still goes to Home Assistant with its level (Phase 12b)', () => {
  const home = departureWith(null);
  const away = departureWith({ value: 'away' });
  assert.deepEqual(home.channels, ['home_assistant', 'in_app', 'speaker'], 'no reading: spoken (the row of today)');
  assert.deepEqual(away.channels, ['home_assistant', 'in_app']);
  assert.equal(away.level, home.level);
});

test('away and stale, away and doubted, home: spoken (Phase 12b)', () => {
  for (const [what, reading] of [['stale', { value: 'away', expires_at: T0 + 35 * MIN }], ['doubted', { value: 'away', doubted: 1 }], ['home', { value: 'home' }]]) {
    assert.deepEqual(departureWith(reading).channels, ['home_assistant', 'in_app', 'speaker'], what);
  }
});

test('a meeting added afterwards is said five minutes before it starts, once', () => {
  const { db, deps, emitted } = setup();
  pass(db, T0, deps);
  addEvent(db, { id: 'm', title: 'Dentist', start_ts: T0 + H, end_ts: T0 + 2 * H });
  bumpRevision(db);
  assert.equal(passOwed(db, T0 + MIN), true);
  assert.deepEqual(pass(db, T0 + MIN, deps).said, []);
  assert.equal(byKind(db, 'leave')[0].status, 'pending');
  assert.equal(somethingDue(db, T0 + 54 * MIN), false);
  assert.equal(somethingDue(db, T0 + 55 * MIN), true);
  emitted.length = 0;
  assert.equal(pass(db, T0 + 55 * MIN, deps).said.length, 1);
  assert.deepEqual(emitted, ['nudges.changed']);
  assert.equal(passOwed(db, T0 + 55 * MIN), false, 'the pass does not wake itself');
  assert.equal(pass(db, T0 + 55 * MIN, deps).said.length, 0, 'twice at one instant says it once');
  assert.equal(pass(db, T0 + 56 * MIN, deps).said.length, 0);
});

test('the revision moves only when something is said, cleared or answered', () => {
  const { db, deps, emitted } = setup({ events: [{ id: 'm', start_ts: T0 + H, end_ts: T0 + 2 * H }] });
  const news = () => emitted.filter((x) => x === 'nudges.changed').length;
  pass(db, T0, deps);
  assert.equal(news(), 0, 'arming and a row that waits are not news');
  addEvent(db, { id: 'n', start_ts: T0 + 3 * H, end_ts: T0 + 4 * H });
  bumpRevision(db);
  pass(db, T0 + MIN, deps);
  assert.equal(news(), 0, 'a new row that waits is not news either');
  assert.equal(passOwed(db, T0 + MIN), false);
  pass(db, T0 + 55 * MIN, deps);
  assert.equal(news(), 1, 'said');
  pass(db, T0 + H, deps);
  assert.equal(news(), 2, 'cleared at its time');
  // A waiting row withdrawn (its event gone): not news.
  db.prepare("DELETE FROM events WHERE id = 'n'").run();
  bumpRevision(db);
  pass(db, T0 + H + MIN, deps);
  assert.equal(byKind(db, 'leave').find((r) => r.subject_id === 'n').status, 'withdrawn');
  assert.equal(news(), 2);
});

test('a pass with nothing changed and nothing due writes nothing, and is not owed', () => {
  const { db, deps, emitted } = setup({ tasks: [{ id: 'report' }] });
  pass(db, T0, deps);
  pass(db, T0 + MIN, deps);
  emitted.length = 0;
  assert.equal(passOwed(db, T0 + 2 * MIN), false);
  const before = changes(db);
  pass(db, T0 + 2 * MIN, deps);
  // Only nudges_at moved.
  assert.equal(changes(db) - before, 1);
  assert.deepEqual(emitted, []);
  assert.equal(passOwed(db, T0 + 17 * MIN), true, 'a quarter hour later it is owed again');
});

test('waiting: a second number moves once when a pass makes, moves, holds or withdraws what waits, and when an answer silences; never for a pass that changes nothing (E7)', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', duration_minutes: 60, deadline_ts: T0 + 3 * DAY, deadline_kind: 'soft' }], events: [{ id: 'm', start_ts: T0 + 3 * H, end_ts: T0 + 4 * H }] });
  assert.equal(waitingOf(db), 0, 'none before any pass');
  pass(db, T0, deps);
  const made = waitingOf(db);
  assert.equal(made, 1, 'the first pass made what waits: once');
  pass(db, T0 + MIN, deps);
  assert.equal(waitingOf(db), made, 'a pass that changes nothing moves nothing');
  // The meeting moves: its leave is withdrawn and another made, in one pass: once.
  db.prepare("UPDATE events SET start_ts = start_ts + ?, end_ts = end_ts + ? WHERE id = 'm'").run(H, H);
  replan(db, 'test', T0 + 2 * MIN, deps, { inputsChanged: true });
  pass(db, T0 + 2 * MIN, deps);
  assert.equal(waitingOf(db), made + 1);
  // Quiet: a gentle row due inside it is held: once more.
  const upNext = db.prepare("SELECT due_at FROM nudges WHERE kind = 'up_next' AND status = 'pending' ORDER BY due_at").get();
  setQuiet(db, upNext.due_at, deps, { minutes: 60 });
  pass(db, upNext.due_at, deps);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM nudges WHERE status = 'held'").get().n > 0, true);
  assert.equal(waitingOf(db), made + 2);
  // An answer that silences moves it; one that does not, on a row that no longer waits, does not.
  said(db, { id: 'x1', subject: 'report', due: upNext.due_at, expires: upNext.due_at + H });
  answerNudge(db, upNext.due_at, deps, { id: 'x1', verb: 'not_now' });
  assert.equal(waitingOf(db), made + 3);
  said(db, { id: 'x2', kind: 'leave', subject: 'report', due: upNext.due_at, expires: upNext.due_at + H });
  answerNudge(db, upNext.due_at, deps, { id: 'x2', verb: 'ack' });
  assert.equal(waitingOf(db), made + 3);
  // A waiting row that runs out of time is gone from the list: once more (said ones that run out are not).
  const t1 = upNext.due_at + 3 * MIN;
  pass(db, t1, deps);
  const settled = waitingOf(db);
  pass(db, t1 + MIN, deps);
  assert.equal(waitingOf(db), settled, 'a minute on, nothing changed');
  db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, level, due_at, expires_at, title, body, detail, reason, status, why, held_until, created_at, updated_at)
    VALUES ('late', 'test:late', 'up_next', 'task', 'report', 1, ?, ?, 'T', 'B', 'D', '[]', 'held', 'night', ?, 0, 0)`).run(t1, t1 + 90 * 1000, t1 + H);
  pass(db, t1 + 2 * MIN, deps);
  assert.equal(db.prepare("SELECT status FROM nudges WHERE id = 'late'").get().status, 'expired');
  assert.equal(waitingOf(db), settled + 1);
});

test('the switch off: nothing is created, held or said, and what was waiting is withdrawn; on again arms afresh and what is ahead waits again', () => {
  const { db, deps } = setup({ events: [{ id: 'm', start_ts: T0 + H, end_ts: T0 + 2 * H }] });
  pass(db, T0, deps);
  assert.equal(byKind(db, 'leave')[0].status, 'pending');
  writeProfile(db, { values: { 'nudge.enabled': false } }, { now: T0 });
  pass(db, T0 + MIN, deps);
  assert.deepEqual(rows(db).map((r) => [r.status, r.why]), [['withdrawn', 'off']]);
  assert.equal(getKv(db, 'nudges_armed_at'), undefined);
  addEvent(db, { id: 'm2', start_ts: T0 + 30 * MIN, end_ts: T0 + 40 * MIN });
  const before = changes(db);
  pass(db, T0 + 25 * MIN, deps);
  pass(db, T0 + 26 * MIN, deps);
  assert.equal(changes(db), before, 'off writes nothing');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nudge_deliveries').get().n, 0);
  writeProfile(db, { values: { 'nudge.enabled': true } }, { now: T0 });
  pass(db, T0 + 27 * MIN, deps);
  // Armed afresh: the leave of m2, due now, is recorded and not said; the leave of m, ahead, waits again and is said.
  assert.deepEqual(rows(db).map((r) => [r.key.split(':')[1], r.status, r.why]), [['m2', 'baseline', null], ['m', 'pending', null]]);
  assert.deepEqual(pass(db, T0 + 55 * MIN, deps).said.map((x) => x.subject.id), ['m']);
});

test('a row said more than a day ago is cleared when its task is done, and expires at its time', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 3000, deadline_ts: T0 + 3 * DAY, deadline_kind: 'hard' }] });
  pass(db, T0 - 30 * MIN, deps);
  // A second date lands after arming: it no longer fits, and that is said.
  addTask(db, { id: 'tax', title: 'Tax', duration_minutes: 2400, deadline_ts: T0 + 2 * DAY, deadline_kind: 'hard' });
  replan(db, 'test', T0, deps, { inputsChanged: true });
  pass(db, T0, deps);
  const risk = byKind(db, 'at_risk').find((r) => r.status === 'sent');
  assert.ok(risk, 'an at-risk is said');
  const later = T0 + 26 * H;
  db.prepare("UPDATE tasks SET status = 'done', completed_at = ? WHERE id IN ('tax', 'report')").run(later);
  replan(db, 'test', later, deps, { inputsChanged: true });
  pass(db, later, deps);
  assert.equal(db.prepare('SELECT status FROM nudges WHERE id = ?').get(risk.id).status, 'resolved');
  assert.equal(coachingOf(db, later + MIN).nudge, null, 'Today says nothing of it');
  // A said row left to its time: expired at the first pass after, and then nothing is owed.
  said(db, { id: 'old', due: later - 30 * H, expires: later + H });
  pass(db, later + H, deps);
  assert.equal(db.prepare("SELECT status FROM nudges WHERE id = 'old'").get().status, 'expired');
  assert.equal(somethingDue(db, later + H + MIN), false);
  assert.equal(passOwed(db, later + H + MIN), false);
});

test('an event moved and moved back is said at its time', () => {
  const { db, deps } = setup({ events: [{ id: 'm', title: 'Dentist', start_ts: T0 + 3 * H, end_ts: T0 + 4 * H }] });
  pass(db, T0, deps);
  db.prepare('UPDATE events SET start_ts = ?, end_ts = ? WHERE id = ?').run(T0 + 5 * H, T0 + 6 * H, 'm');
  pass(db, T0 + MIN, deps);
  db.prepare('UPDATE events SET start_ts = ?, end_ts = ? WHERE id = ?').run(T0 + 3 * H, T0 + 4 * H, 'm');
  pass(db, T0 + 2 * MIN, deps);
  assert.deepEqual(rows(db).map((r) => [r.key, r.status]), [[`leave:m:${T0 + 3 * H}`, 'pending'], [`leave:m:${T0 + 5 * H}`, 'withdrawn']]);
  assert.deepEqual(pass(db, T0 + 3 * H - 5 * MIN, deps).said.map((x) => x.kind), ['leave']);
});

test('the undo of an event moved: its time to leave is said', () => {
  const { db, deps } = setup({ events: [{ id: 'm', title: 'Dentist', start_ts: T0 + 3 * H, end_ts: T0 + 4 * H }] });
  pass(db, T0, deps);
  const { journal } = moveEvent(db, deps, 'm', T0 + 5 * H, T0 + MIN);
  pass(db, T0 + MIN, deps);
  undo(db, journal.id, T0 + 2 * MIN, deps);
  bumpRevision(db);
  pass(db, T0 + 2 * MIN, deps);
  assert.equal(byKind(db, 'leave').find((r) => r.key === `leave:m:${T0 + 3 * H}`).status, 'pending');
  assert.deepEqual(pass(db, T0 + 3 * H - 5 * MIN, deps).said.map((x) => x.kind), ['leave']);
});

test('a session on a task with a fixed date, stopped with work left: its last call is said', () => {
  const { db, deps } = setup({ tasks: [{ id: 'deck', title: 'Deck', duration_minutes: 120, deadline_ts: T0 + 6 * H, deadline_kind: 'hard' }] });
  pass(db, T0, deps);
  const before = byKind(db, 'last_call')[0];
  startSession(db, T0 + MIN, deps, { taskId: 'deck', minutes: 30 });
  bumpRevision(db);
  pass(db, T0 + 2 * MIN, deps);
  assert.equal(byKind(db, 'last_call')[0].status, 'withdrawn', 'nothing about the session\'s own task waits');
  changeSession(db, T0 + 20 * MIN, deps, 'stop');
  bumpRevision(db);
  pass(db, T0 + 21 * MIN, deps);
  const call = byKind(db, 'last_call').find((r) => r.status === 'pending');
  assert.ok(call, 'the last call waits again');
  let said = [];
  for (let t = T0 + 22 * MIN; t < T0 + 6 * H && !said.length; t += MIN) said = pass(db, t, deps).said.filter((x) => x.kind === 'last_call');
  assert.deepEqual(said.map((x) => [x.level, x.quiet]), [[3, false]]);
  assert.ok(before);
});

test('a last call is at level 3 once the planner confirms it; until then it says about, at level 2, a margin earlier', () => {
  // A meeting until 12:30; an hour due at 2 PM, fixed: its latest start is 1 PM, its last call 12:45.
  const { db, deps } = setup({ tasks: [{ id: 'deck', title: 'Deck', deadline_ts: T0 + 4 * H, deadline_kind: 'hard' }], events: [{ id: 'm', title: 'Workshop', start_ts: T0, end_ts: T0 + 150 * MIN }] });
  pass(db, T0, deps);
  const far = byKind(db, 'last_call')[0];
  assert.deepEqual([far.level, far.estimated, far.due_at, far.status], [2, 1, T0 + 150 * MIN, 'pending']);
  assert.match(far.body, /by about 1 PM/);
  pass(db, T0 + 140 * MIN, deps);
  const near = byKind(db, 'last_call')[0];
  assert.deepEqual([near.level, near.estimated, near.due_at, near.status], [3, 0, T0 + 165 * MIN, 'pending']);
  assert.equal(near.body, 'Starting by 1 PM keeps a fixed date. After that it does not fit.');
  assert.deepEqual(pass(db, T0 + 165 * MIN, deps).said.filter((x) => x.kind === 'last_call').map((x) => [x.level, x.quiet]), [[3, false]]);
});

test('a last call due during a meeting is said at its time, at level 3', () => {
  // A workshop 11 AM–1 PM; an hour due at 2 PM, fixed: its latest start is 1 PM, its last call 12:45, in the workshop.
  const { db, deps } = setup({ tasks: [{ id: 'deck', title: 'Deck', deadline_ts: T0 + 4 * H, deadline_kind: 'hard' }], events: [{ id: 'm', title: 'Workshop', start_ts: T0 + H, end_ts: T0 + 3 * H }] });
  pass(db, T0 - 10 * MIN, deps);
  const said = [];
  for (let t = T0; t < T0 + 3 * H; t += MIN) if (passOwed(db, t)) said.push(...pass(db, t, deps).said.filter((x) => x.kind === 'last_call').map((x) => [t, x.level, x.quiet]));
  assert.deepEqual(said, [[T0 + 165 * MIN, 3, false]]);
});

/** Passes as the tick makes them, a minute apart, from `from` to `to`: what was said, as [minutes after T0, kind, level, quiet, detail]. */
function tickThrough(db, deps, from, to) {
  const said = [];
  for (let t = from; t <= to; t += MIN) if ((replanIfDue(db, t, deps), passOwed(db, t))) said.push(...pass(db, t, deps).said.map((x) => [(t - T0) / MIN, x.kind, x.level, x.quiet, x.subject?.id ?? null, x.detail]));
  return said;
}

test('two fixed dates in one window: a last call is said before the first no longer fits, through quiet', () => {
  const { db, deps } = setup({ tasks: [
    { id: 'deck', title: 'Deck', duration_minutes: 60, deadline_ts: T0 + 3 * H, deadline_kind: 'hard' },
    { id: 'memo', title: 'Memo', duration_minutes: 90, deadline_ts: T0 + 3 * H, deadline_kind: 'hard' },
  ], shape: false });
  pass(db, T0 - 30 * MIN, deps);
  setQuiet(db, T0 - 30 * MIN, deps, {});
  const said = tickThrough(db, deps, T0 - 29 * MIN, T0 + 3 * H);
  const risk = said.findIndex((x) => x[1] === 'at_risk');
  const call = said.findIndex((x) => x[1] === 'last_call');
  assert.ok(call >= 0 && (risk < 0 || call < risk), JSON.stringify(said));
  // Sounding, through quiet; at level 3 when confirmed, else at level 2 with "about" (review E9).
  assert.deepEqual([said[call][2], said[call][3]], [/ by about /.test(said[call][5]) ? 2 : 3, false]);
});

test('Not now on an up-next, then a meeting moves the latest start an hour earlier: the last call is said', () => {
  // A standup until 11 AM; an hour due at 4 PM, fixed: its block 11 AM–noon, its latest start 3 PM.
  const { db, deps } = setup({ tasks: [{ id: 'deck', title: 'Deck', duration_minutes: 60, deadline_ts: T0 + 6 * H, deadline_kind: 'hard' }], events: [{ id: 's', title: 'Standup', start_ts: T0 - 2 * H, end_ts: T0 + H }], shape: false });
  pass(db, T0 - 2 * H, deps);
  const before = tickThrough(db, deps, T0 - 2 * H + MIN, T0 + H);
  const up = db.prepare("SELECT id FROM nudges WHERE status = 'sent' AND kind IN ('up_next', 'start')").get();
  assert.ok(up, JSON.stringify(before));
  answerNudge(db, T0 + H, deps, { id: up.id, verb: 'not_now' });
  const latest = () => JSON.parse(byKind(db, 'last_call')[0].reason)[0].at;
  const was = latest();
  addEvent(db, { id: 'x', title: 'Offsite', start_ts: was - 15 * MIN, end_ts: T0 + 6 * H });
  replan(db, 'test', T0 + H + MIN, deps, { inputsChanged: true });
  bumpRevision(db);
  const after = tickThrough(db, deps, T0 + H + MIN, T0 + 6 * H);
  assert.ok(latest() <= was - H, `the latest start moved from ${(was - T0) / MIN} to ${(latest() - T0) / MIN}`);
  assert.deepEqual(after.filter((x) => x[1] === 'last_call').map((x) => [x[2], x[3]]), [[3, false]], JSON.stringify(after));
});

test('the words of a moved pending row are made again', () => {
  const { db, deps } = setup({ events: [{ id: 'm', title: 'Dentist', start_ts: T0 + H, end_ts: T0 + 2 * H }] });
  pass(db, T0, deps);
  db.prepare('UPDATE events SET start_ts = ?, end_ts = ? WHERE id = ?').run(T0 + 2 * H, T0 + 3 * H, 'm');
  pass(db, T0 + MIN, deps);
  const leaves = byKind(db, 'leave');
  assert.deepEqual(leaves.map((r) => [r.status, r.detail]), [['withdrawn', '‘Dentist’ at 11 AM.'], ['pending', '‘Dentist’ at 12 PM.']]);
});

test('quiet until tonight holds a gentle nudge and lets a leave through; off releases what is still true', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 120, deadline_ts: T0 + 3 * 24 * H, deadline_kind: 'soft' }], events: [{ id: 'w', title: 'Standup', start_ts: T0, end_ts: T0 + H }, { id: 'm', title: 'Dentist', start_ts: T0 + 3 * H, end_ts: T0 + 4 * H }] });
  pass(db, T0, deps);
  const q = setQuiet(db, T0 + MIN, deps, {});
  // The end of the owner's day: bedtime, 11:30 PM.
  assert.equal(q.quiet_until, Date.UTC(2030, 0, 7, 23, 30));
  assert.equal(q.said, 'Quiet until 11:30 PM, except when it is time to leave or a fixed date is at stake.');
  assert.deepEqual(db.prepare("SELECT kind, summary, undoable, why_not FROM journal WHERE verb = 'nudge.quiet'").get(), { kind: 'action', summary: 'Quiet until 11:30 PM', undoable: 0, why_not: 'audit' });
  const next = byKind(db, 'up_next').find((r) => r.status === 'pending');
  assert.ok(next, 'an up-next waits');
  // Due five minutes before its block, while the standup runs: judged again when the block starts.
  pass(db, next.due_at, deps);
  assert.deepEqual(db.prepare('SELECT status, why, held_until FROM nudges WHERE id = ?').get(next.id), { status: 'held', why: 'not_workable', held_until: T0 + H });
  assert.equal(somethingDue(db, T0 + H), true);
  pass(db, T0 + H, deps);
  const held = db.prepare('SELECT status, why, held_until FROM nudges WHERE id = ?').get(next.id);
  assert.deepEqual(held, { status: 'held', why: 'quiet', held_until: q.quiet_until });
  const off = setQuiet(db, T0 + H + MIN, deps, { off: true });
  assert.deepEqual([off.quiet_until, off.said], [null, "I'll speak up when something needs you."]);
  bumpRevision(db);
  assert.deepEqual(pass(db, T0 + H + 2 * MIN, deps).said.map((x) => x.id), [next.id]);
  // Quiet again: the time to leave for the dentist is said through it.
  setQuiet(db, T0 + 2 * H, deps, { minutes: 240 });
  assert.deepEqual(pass(db, T0 + 3 * H - 5 * MIN, deps).said.map((x) => [x.kind, x.quiet]), [['leave', false]], 'a leave passes quiet');
});

test('pending: past sixty, what is dropped is level 0 first, the latest first', () => {
  const { db } = setup({ tasks: [{ id: 'report' }] });
  const add = (id, level, due) => db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, level, due_at, expires_at, title, body, detail, reason, status, created_at, updated_at)
    VALUES (?, ?, 'up_next', 'task', 'report', ?, ?, ?, 'T', 'B', 'D', ?, 'pending', 0, 0)`).run(id, `up_next:${id}:`, level, due, due + 15 * MIN, JSON.stringify([{ term: 'planned_next', start_ts: due, end_ts: due + H }]));
  for (let i = 0; i < PENDING_MAX; i++) add(`z${String(i).padStart(2, '0')}`, 0, T0 + (i + 1) * MIN);
  add('late', 1, T0 + 2 * H);
  const listed = pendingNudges(db, T0).nudges.map((x) => x.id);
  assert.equal(listed.length, PENDING_MAX);
  assert.deepEqual([listed.includes('late'), listed.includes(`z${PENDING_MAX - 1}`), listed.at(-1), listed[0]], [true, false, 'late', 'z00']);
});

test('pending: each alarm as the passes to come would say it, through quiet, a silence and the budget (night and session: alarmsOf)', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 60, deadline_ts: T0 + 3 * DAY, deadline_kind: 'soft' }], events: [{ id: 'w', start_ts: T0 - H, end_ts: T0 + H }] });
  pass(db, T0, deps);
  const next = () => pendingNudges(db, T0).nudges.find((x) => x.kind === 'up_next');
  const due = next().due_at;
  assert.deepEqual(next().alarm, { at: due, sound: true });
  // Quiet past its time: rung when quiet ends, if still before it expires; quiet past that, no alarm.
  setQuiet(db, T0, deps, { until: due + 10 * MIN });
  assert.deepEqual(next().alarm, { at: due + 10 * MIN, sound: true });
  setQuiet(db, T0, deps, { minutes: 1440 });
  assert.equal(next().alarm, null);
  setQuiet(db, T0, deps, { off: true });
  // Two gentle said aloud in the last hour: it is shown without a sound.
  said(db, { id: 's1', subject: 'x', due: due - 30 * MIN, expires: due - 20 * MIN });
  said(db, { id: 's2', subject: 'y', due: due - 20 * MIN, expires: due - 10 * MIN });
  assert.deepEqual(next().alarm, { at: due, sound: false });
  // A Not now about it: after the silence.
  db.prepare("UPDATE nudges SET answer = 'not_now', status = 'answered', silenced_until = ? WHERE id = 's1'").run(due + 5 * MIN);
  db.prepare("UPDATE nudges SET subject_id = 'report' WHERE id = 's1'").run();
  assert.deepEqual(next().alarm.at, due + 5 * MIN);
});

test('the alarms of GET /api/nudges/pending, day shape off and on: none but a leave at level 2 or more falls between the profile\'s bedtime and waking (E8)', () => {
  // The night is worked out here from the profile's two values alone (TZ=UTC: the local day is the
  // UTC day), not from what the store hands alarmsOf, so a wrong night built by the store is seen.
  const kinds = [['up_next', 1], ['start', 1], ['at_risk', 1], ['last_call', 2], ['last_call', 3], ['leave', 1], ['leave', 2], ['leave', 3], ['day_clear', 0]];
  let moved = 0;
  for (const shape of [false, true]) {
    for (const [bedtime, minutes] of [[1380, 450], [1500, 360], [1080, 720]]) {
      const { db, deps } = setup({ shape, tasks: [{ id: 'report', title: 'Report' }], events: [{ id: 'trip', start_ts: T0 + 3 * DAY, end_ts: T0 + 3 * DAY + H }] });
      writeProfile(db, { values: { 'sleep.bedtime_minute': bedtime, 'sleep.minutes': minutes } }, { now: T0 });
      const midnight = Date.UTC(2030, 0, 7);
      const nights = [-1, 0, 1, 2, 3].map((d) => ({ from: midnight + d * DAY + bedtime * MIN, to: midnight + d * DAY + (bedtime + minutes) * MIN }));
      const inNight = (t) => nights.some((x) => x.from <= t && t < x.to);
      const wanted = [];
      for (let i = 0; i < 80; i++) {
        const [kind, level] = kinds[i % kinds.length];
        const due = T0 + i * 30 * MIN;
        const subject = kind === 'leave' ? ['event', 'trip'] : ['task', 'report'];
        db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 'T', 'B', 'D', '[]', 'pending', ?, ?)`).run(`n${i}`, `${kind}:n${i}`, kind, ...subject, level, due, due + 12 * H, T0, T0);
        wanted.push({ id: `n${i}`, kind, level, due });
      }
      const { nudges } = pendingNudges(db, T0, deps);
      for (const w of wanted) {
        const alarm = nudges.find((x) => x.id === w.id)?.alarm;
        if (!alarm) continue;
        if (w.kind === 'leave' && w.level >= 2) continue;
        assert.ok(!inNight(alarm.at), `${w.kind} at level ${w.level}, due ${new Date(w.due).toISOString()}, rings at ${new Date(alarm.at).toISOString()} in the night (shape ${shape}, bedtime ${bedtime}, ${minutes} minutes)`);
        if (inNight(w.due)) moved++;
      }
    }
  }
  assert.ok(moved >= 50, `the walk is not trivial: ${moved} alarms due in the night were moved out of it`);
});

test('pending: with the plan, an alarm waits for its task to be workable; without it, as before (E6)', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 60, deadline_ts: T0 + 3 * DAY, deadline_kind: 'soft' }], events: [{ id: 'w', start_ts: T0 - H, end_ts: T0 + H }] });
  pass(db, T0, deps);
  const upNext = (d) => pendingNudges(db, T0, d).nudges.find((x) => x.kind === 'up_next');
  const block = db.prepare("SELECT start_ts FROM schedule_blocks WHERE task_id = 'report' ORDER BY start_ts").get().start_ts;
  assert.equal(block, T0 + H, 'planned as the meeting ends');
  // Due five minutes before its block, while the meeting runs: the pass holds it until the block starts.
  assert.equal(upNext().alarm.at, block - 5 * MIN);
  assert.equal(upNext(deps).alarm.at, block);
  // A start held as not workable with no end known: none without the plan; with it, when the meeting ends.
  db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, level, due_at, expires_at, title, body, detail, reason, status, why, created_at, updated_at)
    VALUES ('st', 'start:report:x', 'start', 'task', 'report', 1, ?, ?, 'T', 'B', 'D', '[]', 'held', 'not_workable', 0, 0)`).run(T0 - MIN, T0 + 5 * H);
  const start = (d) => pendingNudges(db, T0, d).nudges.find((x) => x.id === 'st').alarm;
  assert.equal(start(), null);
  assert.equal(start(deps).at, T0 + H);
  // Reading writes nothing.
  const before = changes(db);
  pendingNudges(db, T0, deps);
  assert.equal(changes(db), before);
});

// ---------- what a phone holds (7b E8) ----------

/** Rows put in by hand for the reports: two waiting, one said. */
function phoneSetup() {
  const { db, deps } = setup();
  const put = db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, level, due_at, expires_at, title, body, detail, reason, status, created_at, updated_at)
    VALUES (?, ?, 'up_next', 'task', 'report', 1, ?, ?, 'T', 'B', 'D', ?, ?, 0, 0)`);
  const reason = (at) => JSON.stringify([{ term: 'planned_next', start_ts: at, end_ts: at + H }]);
  put.run('w1', 'k1', T0 + H, T0 + 2 * H, reason(T0 + H), 'pending');
  put.run('w2', 'k2', T0 + H, T0 + 2 * H, reason(T0 + H), 'held');
  put.run('s1', 'k3', T0 - H, T0 + 2 * H, reason(T0 - H), 'sent');
  return { db, deps };
}
const phoneRows = (db) => db.prepare("SELECT nudge_id, channel, status FROM nudge_deliveries WHERE channel LIKE 'phone:%' ORDER BY channel, nudge_id").all();

test('a report replaces the device\'s set', () => {
  const { db } = phoneSetup();
  assert.deepEqual(reportAlarms(db, T0, { device: 'phone0001', ids: ['w1', 'w2'] }), { ok: true, drop: [] });
  assert.deepEqual(phoneRows(db), [{ nudge_id: 'w1', channel: 'phone:phone0001', status: 'armed' }, { nudge_id: 'w2', channel: 'phone:phone0001', status: 'armed' }]);
  reportAlarms(db, T0, { device: 'phone0001', ids: ['w2'] });
  assert.deepEqual(phoneRows(db).map((r) => r.nudge_id), ['w2']);
  // Another device's set is its own.
  reportAlarms(db, T0, { device: 'phone0002', ids: ['w1'] });
  assert.deepEqual(phoneRows(db).map((r) => [r.channel, r.nudge_id]), [['phone:phone0001', 'w2'], ['phone:phone0002', 'w1']]);
  // An empty set holds none.
  reportAlarms(db, T0, { device: 'phone0001', ids: [] });
  assert.deepEqual(phoneRows(db).map((r) => r.channel), ['phone:phone0002']);
  // Why: a phone's row names no device.
  assert.deepEqual(explainNudge(db, T0, 'w1').sent, [{ channel: 'phone', status: 'armed', at: null }]);
});

test('an id that is not waiting comes back under drop and is not armed', () => {
  const { db } = phoneSetup();
  db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status, attempts) VALUES ('w2', 'home_assistant', 'sent', 1)").run();
  const out = reportAlarms(db, T0, { device: 'phone0001', ids: ['w1', 's1', 'gone', 'w2', 'w1'] });
  assert.deepEqual(out, { ok: true, drop: ['s1', 'gone', 'w2'] }, 'said, unknown, and already given to Home Assistant');
  assert.deepEqual(phoneRows(db).map((r) => r.nudge_id), ['w1']);
});

test('a report writes nothing but its own rows, and moves no number', () => {
  const { db } = phoneSetup();
  const numbers = () => [revision(db), waitingOf(db), getKv(db, 'nudges_rev')];
  const before = numbers();
  const other = () => db.prepare("SELECT * FROM nudges ORDER BY id").all();
  const rowsBefore = other();
  reportAlarms(db, T0, { device: 'phone0001', ids: ['w1'] });
  assert.deepEqual(numbers(), before);
  assert.deepEqual(other(), rowsBefore);
  assert.deepEqual(JSON.parse(getKv(db, 'nudges_phones')), { phone0001: T0 });
});

test('phones: at most eight remembered, one silent for three days forgotten with its rows; a bad report is refused', () => {
  const { db } = phoneSetup();
  reportAlarms(db, T0, { device: 'oldphone1', ids: ['w1'] });
  for (let i = 0; i < 8; i++) reportAlarms(db, T0 + (i + 1) * MIN, { device: `phone000${i}`, ids: ['w2'] });
  // Nine reported: the longest silent goes, its rows with it.
  assert.deepEqual(Object.keys(JSON.parse(getKv(db, 'nudges_phones'))).sort(), Array.from({ length: 8 }, (_, i) => `phone000${i}`));
  assert.ok(!phoneRows(db).some((r) => r.channel === 'phone:oldphone1'));
  // Three days on, one reports: every other is forgotten.
  reportAlarms(db, T0 + 3 * DAY + 9 * MIN, { device: 'phone0007', ids: [] });
  assert.deepEqual(JSON.parse(getKv(db, 'nudges_phones')), { phone0007: T0 + 3 * DAY + 9 * MIN });
  assert.deepEqual(phoneRows(db), []);
  for (const body of [{ device: 'short', ids: [] }, { device: 'UPPERCASE1', ids: [] }, { device: 'x'.repeat(33), ids: [] }, { device: 'phone0001' },
    { device: 'phone0001', ids: 'w1' }, { device: 'phone0001', ids: [1] }, { device: 'phone0001', ids: [''] }, { device: 'phone0001', ids: Array.from({ length: 61 }, (_, i) => `n${i}`) }, {}]) {
    assert.throws(() => reportAlarms(db, T0, body), (e) => e instanceof NudgeError && e.code === 'invalid', JSON.stringify(body).slice(0, 80));
  }
  assert.throws(() => reportAlarms(db, T0), (e) => e.code === 'invalid');
});

test('a phone silent for three days is forgotten by the next pass, though no other phone reports (review L3)', () => {
  const { db, deps } = phoneSetup();
  reportAlarms(db, T0, { device: 'phone0001', ids: ['w1'] });
  reportAlarms(db, T0 + H, { device: 'phone0002', ids: ['w2'] });
  assert.equal(forgetSilentPhones(db, T0 + 3 * DAY - 1), 0, 'not yet');
  assert.equal(phoneRows(db).length, 2);
  assert.equal(forgetSilentPhones(db, T0 + 3 * DAY), 1);
  assert.deepEqual(phoneRows(db).map((r) => r.channel), ['phone:phone0002'], 'its alarms with it');
  assert.deepEqual(JSON.parse(getKv(db, 'nudges_phones')), { phone0002: T0 + H });
  // The pass does it by the clock.
  pass(db, T0 + 3 * DAY + H, deps);
  assert.deepEqual(JSON.parse(getKv(db, 'nudges_phones')), {});
  assert.equal(forgetSilentPhones(db, T0 + 4 * DAY), 0, 'nothing left: nothing written');
});

test('quiet: minutes, until, and what it refuses', () => {
  const { db, deps } = setup();
  assert.equal(setQuiet(db, T0, deps, { minutes: 120 }).quiet_until, T0 + 2 * H);
  assert.equal(setQuiet(db, T0, deps, { until: T0 + H }).quiet_until, T0 + H);
  for (const body of [{ minutes: 10 }, { minutes: 20 }, { minutes: 1455 }, { until: T0 }, { until: T0 + 8 * 24 * H }, { off: false }, { minutes: 15, off: true }, { minutes: '30' }]) {
    assert.throws(() => setQuiet(db, T0, deps, body), (e) => e instanceof NudgeError && e.code === 'invalid', JSON.stringify(body));
  }
  assert.equal(listNudges(db, T0).quiet_until, T0 + H);
  assert.equal(listNudges(db, T0 + H).quiet_until, null, 'quiet ends by itself');
  // Until tonight, asked in the night (2 AM): until the coming night, not a quarter hour.
  const two = Date.UTC(2030, 0, 8, 2);
  const late = setQuiet(db, two, deps);
  assert.deepEqual([late.quiet_until, late.said], [Date.UTC(2030, 0, 8, 23, 30), 'Quiet until 11:30 PM, except when it is time to leave or a fixed date is at stake.']);
});

test('words are made when read: a task renamed, a day gone by, a meeting at its clock time, a task removed', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 120, deadline_ts: T0 + 3 * 24 * H, deadline_kind: 'soft' }], events: [{ id: 'w', title: 'Standup', start_ts: T0, end_ts: T0 + H }, { id: 'm', title: 'Dentist', start_ts: T0 + 3 * H, end_ts: T0 + 4 * H }] });
  pass(db, T0, deps);
  db.prepare("UPDATE tasks SET title = 'Annual report' WHERE id = 'report'").run();
  const next = pendingNudges(db, T0 + MIN).nudges.find((x) => x.kind === 'up_next');
  assert.match(next.detail, /^‘Annual report’ 11 AM to/);
  // A meeting's start is said at its clock time, not as minutes from when it was made.
  assert.equal(pendingNudges(db, T0 + MIN).nudges.find((x) => x.kind === 'leave' && x.subject.id === 'm').body, 'Your appointment starts at 1 PM.');
  // Said with "tomorrow", read a day later: today.
  const tomorrow = Date.UTC(2030, 0, 8, 9);
  said(db, { id: 'x1', kind: 'start', fact: String(tomorrow), reason: [{ term: 'past_recommended_start', at: T0 }, { term: 'deadline', deadline_ts: tomorrow, deadline_kind: 'hard' }], expires: T0 + 30 * H });
  assert.equal(listNudges(db, T0).nudges.find((x) => x.id === 'x1').detail, '‘Annual report’ is due tomorrow 9 AM.');
  assert.equal(listNudges(db, T0 + 20 * H).nudges.find((x) => x.id === 'x1').detail, '‘Annual report’ is due today 9 AM.');
  // A task removed: its nudge is not shown at all (not even as "a task that was removed").
  db.prepare('PRAGMA foreign_keys = OFF').run();
  db.prepare("DELETE FROM tasks WHERE id = 'report'").run();
  assert.equal(listNudges(db, T0 + 20 * H).nudges.some((x) => x.id === 'x1'), false);
  // A row whose reason cannot be read keeps the words it was stored with.
  said(db, { id: 'x2', kind: 'last_call', reason: [] });
  db.prepare("UPDATE nudges SET subject_type = NULL, subject_id = NULL WHERE id = 'x2'").run();
  assert.equal(listNudges(db, T0).nudges.find((x) => x.id === 'x2').detail, 'D');
});

// ---------- answers ----------

test('Start from a nudge starts the session and answers it in one transaction; a task that is done answers 409 and the nudge stays', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }, { id: 'old', status: 'todo' }] });
  said(db, { id: 'x1' });
  const out = answerNudge(db, T0, deps, { id: 'x1', verb: 'start', via: 'phone' });
  assert.deepEqual([out.ok, out.already, out.said, out.session.task_id, out.nudge.status, out.nudge.answer, out.nudge.answered_via], [true, false, 'Started ‘Report’.', 'report', 'answered', 'start', 'phone']);
  assert.ok(out.journal && out.schedule);
  assert.deepEqual(out.nudge.actions, []);
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'old'").run();
  said(db, { id: 'x2', subject: 'old' });
  assert.throws(() => answerNudge(db, T0, deps, { id: 'x2', verb: 'start' }), (e) => e instanceof SessionError && e.code === 'task_closed');
  assert.equal(db.prepare("SELECT status FROM nudges WHERE id = 'x2'").get().status, 'sent');
  assert.throws(() => answerNudge(db, T0, deps, { id: 'x2', verb: 'done' }), (e) => e instanceof SessionError && e.code === 'task_closed');
});

test('Done from a nudge marks the task done, and the undo of that gives the task back and leaves the nudge answered', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  said(db, { id: 'x1' });
  const out = answerNudge(db, T0, deps, { id: 'x1', verb: 'done' });
  assert.deepEqual([out.said, out.task.status, out.journal.summary], ['‘Report’ is done.', 'done', '‘Report’ marked done']);
  assert.equal(db.prepare("SELECT verb FROM journal WHERE id = ?").get(out.journal.id).verb, 'task.done');
  undo(db, out.journal.id, T0 + MIN, deps);
  assert.equal(db.prepare("SELECT status FROM tasks WHERE id = 'report'").get().status, 'todo');
  assert.equal(db.prepare("SELECT status FROM nudges WHERE id = 'x1'").get().status, 'answered');
});

test('Not now on a hard date says the last call\'s time; on a soft date, today', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }, { id: 'deck', title: 'Deck' }] });
  const friday = Date.UTC(2030, 0, 11, 12);
  said(db, { id: 'x1', kind: 'start', fact: String(friday), reason: [{ term: 'past_recommended_start', at: T0 }, { term: 'deadline', deadline_ts: friday, deadline_kind: 'hard' }] });
  db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, created_at, updated_at)
    VALUES ('lc', 'last_call:report:x', 'last_call', 'task', 'report', ?, 1, ?, ?, 'T', 'B', 'D', '[]', 'pending', 1, 1)`).run(String(friday), T0 + 5 * H + 25 * MIN, T0 + 5 * H + 40 * MIN);
  const hard = answerNudge(db, T0, deps, { id: 'x1', verb: 'not_now' });
  assert.equal(hard.said, "OK. I'll say it once more at 3:25 PM, the last moment that keeps Friday.");
  assert.equal(hard.nudge.status, 'answered');
  assert.equal(db.prepare("SELECT silenced_until FROM nudges WHERE id = 'x1'").get().silenced_until, T0 + 5 * H + 25 * MIN);
  said(db, { id: 'x2', kind: 'start', subject: 'deck', reason: [{ term: 'past_recommended_start', at: T0 }, { term: 'deadline', deadline_ts: friday, deadline_kind: 'soft' }] });
  assert.equal(answerNudge(db, T0, deps, { id: 'x2', verb: 'not_now' }).said, 'OK. Nothing more about this today.');
  assert.equal(db.prepare("SELECT silenced_until FROM nudges WHERE id = 'x2'").get().silenced_until, Date.UTC(2030, 0, 7, 23, 30));
});

test('quiet over the time a Not now said it would speak once more: the last call is said through it', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  const friday = Date.UTC(2030, 0, 11, 12);
  said(db, { id: 'x1', kind: 'start', fact: String(friday), reason: [{ term: 'past_recommended_start', at: T0 }, { term: 'deadline', deadline_ts: friday, deadline_kind: 'hard' }] });
  db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, created_at, updated_at)
    VALUES ('lc', 'last_call:report:x', 'last_call', 'task', 'report', ?, 3, ?, ?, 'T', 'B', 'D', '[]', 'pending', 1, 1)`).run(String(friday), T0 + 5 * H + 25 * MIN, T0 + 5 * H + 40 * MIN);
  answerNudge(db, T0, deps, { id: 'x1', verb: 'not_now' });
  // Quiet says nothing of a promise held: there is none, a last call passes quiet.
  assert.equal(setQuiet(db, T0 + MIN, deps, {}).said, 'Quiet until 11:30 PM, except when it is time to leave or a fixed date is at stake.');
  const row = { kind: 'last_call', level: 3 };
  assert.equal(passes(row, contextOf({ input: { events: [] }, quietUntil: Date.UTC(2030, 0, 7, 23, 30) }, T0 + 5 * H + 25 * MIN)), null);
});

test('Not now on a task: the time to leave for its pinned block is still said; what it silences waits and is judged again', () => {
  const { db, deps } = setup({ tasks: [{ id: 'gym', title: 'Gym', category: 'personal', deadline_ts: T0 + 3 * 24 * H, deadline_kind: 'soft' }] });
  said(db, { id: 'x1', subject: 'gym', fact: String(T0 + 3 * 24 * H) });
  answerNudge(db, T0, deps, { id: 'x1', verb: 'not_now' });
  // Pinned this evening at 6 PM.
  const block = db.prepare("SELECT * FROM schedule_blocks WHERE task_id = 'gym' ORDER BY start_ts").get();
  db.prepare('UPDATE schedule_blocks SET locked = 1, start_ts = ?, end_ts = ? WHERE id = ?').run(T0 + 8 * H, T0 + 9 * H, block.id);
  bumpRevision(db);
  pass(db, T0 + MIN, deps);
  const said1 = pass(db, T0 + 8 * H - 5 * MIN, deps).said;
  assert.deepEqual(said1.map((x) => [x.kind, x.subject.id]), [['leave', 'gym']]);
});

test('a row silenced by Not now waits until the silence ends', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 120, deadline_ts: T0 + 3 * 24 * H, deadline_kind: 'soft' }], events: [{ id: 'w', title: 'Standup', start_ts: T0, end_ts: T0 + H }] });
  pass(db, T0, deps);
  said(db, { id: 'x1', subject: 'report', fact: String(T0 + 3 * 24 * H) });
  answerNudge(db, T0 + MIN, deps, { id: 'x1', verb: 'not_now' });
  const until = db.prepare("SELECT silenced_until FROM nudges WHERE id = 'x1'").get().silenced_until;
  const next = byKind(db, 'up_next').find((r) => r.status === 'pending');
  pass(db, next.due_at, deps);
  assert.deepEqual(db.prepare('SELECT status, why, held_until FROM nudges WHERE id = ?').get(next.id), { status: 'held', why: 'silenced', held_until: until });
});

test('Let it slip leaves one line and silences the task; a new date speaks', () => {
  const due = T0 + 4 * H;
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 600, deadline_ts: due, deadline_kind: 'hard' }] });
  pass(db, T0 - MIN, deps);
  pass(db, T0, deps);
  // Armed before the date was at stake: the at-risk is said.
  db.prepare("UPDATE nudges SET status = 'sent', sent_at = ? WHERE kind = 'at_risk'").run(T0);
  const risk = byKind(db, 'at_risk')[0];
  const out = answerNudge(db, T0 + MIN, deps, { id: risk.id, verb: 'let_slip' });
  assert.equal(out.said, 'OK. Nothing more about ‘Report’ unless its date changes.');
  assert.deepEqual(db.prepare("SELECT kind, verb, summary, undoable, why_not FROM journal WHERE verb = 'nudge.let_slip'").all(),
    [{ kind: 'action', verb: 'nudge.let_slip', summary: 'Let ‘Report’ slip past today 2 PM', undoable: 1, why_not: null }]);
  bumpRevision(db);
  pass(db, T0 + 2 * MIN, deps);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM nudges WHERE subject_id = 'report' AND fact = ? AND status IN ('pending', 'held', 'sent')").get(String(due)).n, 0);
  db.prepare('UPDATE tasks SET deadline_ts = ? WHERE id = ?').run(due + H, 'report');
  replan(db, 'test', T0 + 3 * MIN, deps, { inputsChanged: true });
  pass(db, T0 + 3 * MIN, deps);
  assert.deepEqual(byKind(db, 'at_risk').map((r) => [r.fact, r.status]), [[String(due), 'answered'], [String(due + H), 'sent']]);
});

test('Let it slip is undone: the row is said again as it was, and what it withdrew comes back when still true', () => {
  const due = T0 + 4 * H;
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 600, deadline_ts: due, deadline_kind: 'hard' }] });
  pass(db, T0 - MIN, deps);
  db.prepare("UPDATE nudges SET status = 'sent', sent_at = ? WHERE kind = 'at_risk'").run(T0);
  const risk = byKind(db, 'at_risk')[0];
  // Something else about that date waits.
  db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, created_at, updated_at)
    VALUES ('w1', 'start:report:x', 'start', 'task', 'report', ?, 1, ?, ?, 'T', 'B', 'D', '[]', 'pending', 1, 1)`).run(String(due), T0 + H, T0 + 2 * H);
  const out = answerNudge(db, T0 + MIN, deps, { id: risk.id, verb: 'let_slip' });
  assert.equal(out.journal.undoable, true);
  assert.equal(db.prepare("SELECT why FROM nudges WHERE id = 'w1'").get().why, 'let_slip');
  const back = undo(db, out.journal.id, T0 + 2 * MIN, deps);
  assert.equal(back.undone.summary, 'Let ‘Report’ slip past today 2 PM');
  assert.deepEqual({ ...db.prepare('SELECT status, answer, answered_at, silenced_until FROM nudges WHERE id = ?').get(risk.id) }, { status: 'sent', answer: null, answered_at: null, silenced_until: null });
  assert.deepEqual({ ...db.prepare("SELECT status, why FROM nudges WHERE id = 'w1'").get() }, { status: 'withdrawn', why: 'gone' });
  // Undone twice: refused.
  assert.throws(() => undo(db, out.journal.id, T0 + 3 * MIN, deps), (e) => e.code === 'already_undone');
  // Answered since: the undo is refused, nothing changed.
  const again = answerNudge(db, T0 + 4 * MIN, deps, { id: risk.id, verb: 'let_slip' });
  answerNudgeRow(db, risk.id);
  assert.throws(() => undo(db, again.journal.id, T0 + 5 * MIN, deps), (e) => e.code === 'moved_on');
});

/** The row answered by hand with another verb since (as a second device would have, had it been allowed). */
const answerNudgeRow = (db, id) => db.prepare("UPDATE nudges SET answer = 'ack' WHERE id = ?").run(id);

test('Start or Done on a row answered with another verb is still carried out; the first answer stands', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }, { id: 'deck', title: 'Deck' }] });
  said(db, { id: 'x1' });
  answerNudge(db, T0, deps, { id: 'x1', verb: 'not_now' });
  const started = answerNudge(db, T0 + MIN, deps, { id: 'x1', verb: 'start' });
  assert.deepEqual([started.already, started.session.task_id, started.nudge.answer, started.said], [false, 'report', 'not_now', 'Started ‘Report’.']);
  // Start on the same task again: the session is neither ended nor doubled.
  const twice = answerNudge(db, T0 + 2 * MIN, deps, { id: 'x1', verb: 'start' });
  assert.deepEqual([twice.session.id, twice.ended ?? null], [started.session.id, null]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM focus_sessions WHERE task_id = 'report'").get().n, 1);
  // Start on another task: the one running is stopped, and the reply says so.
  said(db, { id: 'x2', subject: 'deck' });
  const other = answerNudge(db, T0 + 3 * MIN, deps, { id: 'x2', verb: 'start' });
  assert.equal(other.ended.task_id, 'report');
  assert.equal(other.said, 'Started ‘Deck’. Stopped ‘Report’.');
  said(db, { id: 'x3', subject: 'deck' });
  answerNudge(db, T0 + 4 * MIN, deps, { id: 'x3', verb: 'not_now' });
  const done = answerNudge(db, T0 + 5 * MIN, deps, { id: 'x3', verb: 'done' });
  assert.deepEqual([done.already, done.task.status, done.nudge.answer], [false, 'done', 'not_now']);
});

test('answered twice: the first stands; what a row no longer offers, and what it never offered', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  said(db, { id: 'x1' });
  answerNudge(db, T0, deps, { id: 'x1', verb: 'not_now' });
  const again = answerNudge(db, T0 + MIN, deps, { id: 'x1', verb: 'not_now' });
  assert.deepEqual([again.already, again.nudge.answer, again.said], [true, 'not_now', 'OK. Nothing more about this today.']);
  assert.equal(db.prepare("SELECT status FROM tasks WHERE id = 'report'").get().status, 'todo');
  said(db, { id: 'x2', due: T0 - 2 * H, expires: T0 - H });
  assert.equal(answerNudge(db, T0, deps, { id: 'x2', verb: 'not_now' }).said, 'That one no longer applies.');
  assert.throws(() => answerNudge(db, T0, deps, { id: 'x2', verb: 'ack' }), (e) => e.code === 'not_offered');
  assert.throws(() => answerNudge(db, T0, deps, { id: 'nope', verb: 'ack' }), (e) => e.code === 'not_found');
  assert.throws(() => answerNudge(db, T0, deps, { id: '', verb: 'wave', via: 'fax' }), (e) => e.code === 'invalid' && Object.keys(e.fields).join() === 'id,verb,via');
  // Start on a row that expired is still carried out: the button names a task.
  const started = answerNudge(db, T0, deps, { id: 'x2', verb: 'start' });
  assert.equal(started.session.task_id, 'report');
});

// ---------- the list, Today, why ----------

test('the list: what was said, newest first, read and cleared; messages among them; the old list from it', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  addMessage(db, T0 - H, 'Buddy added “X”.', 'success', uid);
  said(db, { id: 'x1', due: T0 });
  const list = listNudges(db, T0);
  assert.deepEqual(list.nudges.map((x) => [x.id, x.kind, x.subject?.title ?? null, x.read]), [['x1', 'up_next', 'Report', false], [list.nudges[1].id, 'message', null, false]]);
  assert.deepEqual([list.more, list.unread], [false, 2]);
  assert.deepEqual(listNudges(db, T0, { limit: 1 }).more, true);
  assert.deepEqual(listNudges(db, T0, { before: T0 }).nudges.map((x) => x.kind), ['message']);
  assert.deepEqual(legacyList(db, T0).map((x) => [x.message, x.kind, x.read, x.created_at]), [['‘Report’ 10 AM to 11 AM.', 'info', 0, T0], ['Buddy added “X”.', 'success', 0, T0 - H]]);
  markRead(db, T0);
  assert.equal(listNudges(db, T0).unread, 0);
  assert.equal(legacyList(db, T0)[0].read, 1);
  clearList(db, T0);
  assert.deepEqual(listNudges(db, T0).nudges, []);
  assert.deepEqual(db.prepare('SELECT id FROM nudges').all(), [{ id: 'x1' }], 'the key stays; the message goes');
  assert.ok(deps);
});

test('the unread count is messages and what was said at level 1 or more, unanswered and still true', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  const message = addMessage(db, T0 - H, 'Buddy added “X”.', 'success', uid);
  said(db, { id: 'quiet0', level: 0 });
  said(db, { id: 'open1', level: 1 });
  said(db, { id: 'gone', level: 1, due: T0 - 2 * H, expires: T0 - H });
  said(db, { id: 'done', level: 1 });
  answerNudge(db, T0, deps, { id: 'done', verb: 'not_now' });
  assert.equal(listNudges(db, T0).unread, 2);
  assert.deepEqual(legacyList(db, T0).filter((x) => !x.read).map((x) => x.id), ['open1', message]);
  assert.equal(legacyList(db, T0).length, 5);
});

test('Today\'s line: a leave, start, last call or at-risk said and unanswered, of the highest level, newest first, then an unread message; an up-next and level 0 are in the list only', () => {
  const { db } = setup({ tasks: [{ id: 'report' }, { id: 'deck' }] });
  assert.deepEqual(coachingOf(db, T0), { nudge: null, waiting: 0, quiet_until: null });
  said(db, { id: 'a', level: 0 });
  said(db, { id: 'b', level: 1, due: T0 - MIN });
  assert.deepEqual(coachingOf(db, T0), { nudge: null, waiting: 0, quiet_until: null }, 'an up-next is not said again on Today');
  said(db, { id: 's', kind: 'start', level: 1, due: T0 - 3 * MIN, reason: [{ term: 'past_recommended_start', at: T0 - 3 * MIN, margin_minutes: 0 }] });
  said(db, { id: 'c', level: 3, kind: 'at_risk', subject: 'deck', due: T0 - 2 * MIN, reason: [{ term: 'at_risk', short_minutes: 30, options: 0 }] });
  const c = coachingOf(db, T0);
  assert.deepEqual([c.nudge.id, c.waiting], ['c', 2]);
  assert.deepEqual(c.nudge.actions.map((x) => x.verb), ['ack', 'let_slip']);
  // A message is shown while unread, below what is at stake.
  const m = addMessage(db, T0 + MIN, 'Your buddy answered.', 'info', () => 'm1');
  assert.deepEqual([coachingOf(db, T0 + MIN).nudge.id, coachingOf(db, T0 + MIN).waiting], ['c', 3]);
  db.prepare("UPDATE nudges SET status = 'answered' WHERE id IN ('c', 's')").run();
  assert.deepEqual([coachingOf(db, T0 + MIN).nudge.id, coachingOf(db, T0 + MIN).nudge.detail], [m, 'Your buddy answered.']);
  markRead(db, T0 + 2 * MIN);
  assert.equal(coachingOf(db, T0 + 2 * MIN).nudge, null);
});

test('pending: waiting rows due within 48 hours, soonest first, with the lead', () => {
  const { db, deps } = setup({ events: [{ id: 'm', start_ts: T0 + H, end_ts: T0 + 2 * H }, { id: 'far', start_ts: T0 + 50 * H, end_ts: T0 + 51 * H }] });
  pass(db, T0, deps);
  const p = pendingNudges(db, T0);
  assert.deepEqual([p.now, p.alarms, p.lead_minutes], [T0, true, 5]);
  assert.deepEqual(p.nudges.map((x) => [x.kind, x.status, x.subject.id, x.due_at]), [['leave', 'pending', 'm', T0 + 55 * MIN]]);
  // The alarm the phone sets: the server's prediction of when it is said and whether it sounds.
  assert.deepEqual(p.nudges[0].alarm, { at: T0 + 55 * MIN, sound: true });
  assert.deepEqual(nudgeStatus(db, T0), {
    pending: 1, held: 0, last_sent_at: null, failed: 0, last_failure: null,
    channels: { home_assistant: { enabled: false, state: 'off', since: null, last_ok_at: null, last_error: null } },
  });
});

test('a pass that fails is recorded for the status, and the tick goes on; a last call the planner cannot confirm is said with about', () => {
  const { db, deps } = setup({ events: [{ id: 'm', start_ts: T0 + H, end_ts: T0 + 2 * H }] });
  const warned = [];
  const broken = { ...deps, getSettings: () => { throw new TypeError('bad settings'); } };
  assert.equal(tickNudges(db, T0, broken, { log: (m) => warned.push(m) }), false);
  assert.deepEqual(nudgeStatus(db).last_failure, { at: T0, error: 'TypeError' });
  assert.deepEqual(warned, ['nudges pass failed: TypeError']);
  assert.equal(tickNudges(db, T0 + MIN, deps), true);
  assert.equal(tickNudges(db, T0 + MIN, deps), false, 'nothing owed');
  assert.deepEqual(nudgeStatus(db).last_failure, { at: T0, error: 'TypeError' }, 'the last failure stays to be seen');
  // A plan that throws inside the confirmation: the last call stands, unconfirmed.
  const task = { id: 'r', title: 'R', priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: T0 + 3 * H, deadline_kind: 'hard', created_at: 0 };
  const o = { type: 'task', id: 'r', deadline_ts: T0 + 3 * H, deadline_kind: 'hard', remaining_minutes: 60, margin_minutes: 0, state: 'protected', latest_start: T0 + 40 * MIN, recommended_start: T0 + 10 * MIN, short_minutes: 0 };
  const failures = [];
  const plan = { blocks: [], get shape() { throw new TypeError('no shape'); } };
  const wanted = wantedNudges({ input: { tasks: [task], events: [], now: T0, settings: { horizonDays: 7 }, windows: [], busy: [], shape: {} }, plan, obligations: [o], lead: 0, onError: (e) => failures.push(e.name) });
  assert.deepEqual(wanted.filter((w) => w.kind === 'last_call').map((w) => [w.level, w.estimated]), [[2, true]]);
  assert.deepEqual(failures, ['TypeError']);
});

test('explain a nudge: its reasons, one sentence, where it was held and where it was sent', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 120, deadline_ts: T0 + 3 * 24 * H, deadline_kind: 'soft' }], events: [{ id: 'w', title: 'Standup', start_ts: T0, end_ts: T0 + H }] });
  pass(db, T0, deps);
  setQuiet(db, T0, deps, { minutes: 1440 });
  const next = byKind(db, 'up_next').find((r) => r.status === 'pending');
  pass(db, next.due_at, deps);
  pass(db, T0 + H, deps);
  setQuiet(db, T0 + H, deps, { off: true });
  bumpRevision(db);
  pass(db, T0 + H + MIN, deps);
  const e = explainNudge(db, T0 + H + MIN, next.id);
  assert.equal(next.due_at, T0 + 55 * MIN);
  assert.equal(e.because, '‘Report’ is the next thing planned, at 11 AM.');
  assert.deepEqual(e.level, { level: 1, why: 'soft_date' });
  assert.deepEqual(e.held, [{ why: 'not_workable', from: next.due_at, until: T0 + H }, { why: 'quiet', from: T0 + H, until: T0 + 24 * H }]);
  assert.deepEqual(e.sent, [{ channel: 'in_app', status: 'sent', at: T0 + H + MIN }]);
  assert.deepEqual(e.reasons.map((r) => r.term), ['planned_next', 'deadline']);
  assert.equal(explainNudge(db, T0, 'nope'), null);
});

test('a pruned row\'s key can be made again only when its time has passed, so it never recurs', () => {
  const { db, deps } = setup({ events: [{ id: 'm', start_ts: T0 + H, end_ts: T0 + 2 * H }] });
  pass(db, T0, deps);
  pass(db, T0 + 55 * MIN, deps);
  addMessage(db, T0, 'A message.', 'info', uid);
  assert.equal(pruneNudges(db, T0 + H + PRUNE_AFTER_MS), 0, 'not before ninety days have passed');
  assert.equal(pruneNudges(db, T0 + H + PRUNE_AFTER_MS + 1), 1);
  assert.deepEqual(db.prepare('SELECT kind FROM nudges').all(), [{ kind: 'message' }]);
  // The key of the pruned row names a start that passed: nothing wants it again.
  bumpRevision(db);
  pass(db, T0 + H + PRUNE_AFTER_MS + 2, deps);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM nudges WHERE key = ?").get(`leave:m:${T0 + H}`).n, 0);
});

test('a nudge whose task or event is gone is neither read out nor shown, before the pass and after it', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 120, deadline_ts: T0 + 30 * H, deadline_kind: 'hard' }, { id: 'kept', title: 'Kept' }],
    events: [{ id: 'm', title: 'Dentist', start_ts: T0 + 20 * MIN, end_ts: T0 + H }] });
  const reason = [{ term: 'past_recommended_start', at: T0 }, { term: 'deadline', deadline_ts: T0 + 30 * H, deadline_kind: 'hard' }];
  said(db, { id: 'x1', kind: 'start', fact: String(T0 + 30 * H), reason, expires: T0 + 30 * H });
  said(db, { id: 'x2', kind: 'leave', subject: 'm', level: 2, reason: [{ term: 'starts', start_ts: T0 + 20 * MIN, end_ts: T0 + H }], expires: T0 + 20 * MIN });
  db.prepare("UPDATE nudges SET subject_type = 'event' WHERE id = 'x2'").run();
  said(db, { id: 'x3', kind: 'start', subject: 'kept', level: 1, reason: [{ term: 'past_recommended_start', at: T0 }] });
  db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, level, due_at, expires_at, title, body, detail, reason, status, created_at, updated_at)
    VALUES ('x4', 'last_call:x4', 'last_call', 'task', 'report', 2, ?, ?, 'T', 'B', 'D', ?, 'pending', 1, 1)`).run(T0 + 30 * MIN, T0 + 2 * H, JSON.stringify(reason));
  const now = T0 + MIN;
  const shown = () => ({
    list: listNudges(db, now).nudges.map((x) => x.id).sort(), unread: listNudges(db, now).unread, old: legacyList(db, now).map((x) => x.id).sort(),
    today: coachingOf(db, now).nudge?.id ?? null, waiting: coachingOf(db, now).waiting, pending: pendingNudges(db, now, deps).nudges.map((x) => x.id).filter((id) => id.startsWith('x')),
    voice: needsYou(db, now).data.nudges, more: needsYou(db, now).data.more, one: repeatOne(db, now).data?.nudge ?? null,
  });
  // Before anything is removed, all four are there.
  assert.deepEqual(shown(), { list: ['x1', 'x2', 'x3'], unread: 3, old: ['x1', 'x2', 'x3'], today: 'x2', waiting: 3, pending: ['x4'], voice: ['x2', 'x3'], more: 1, one: 'x3' });
  db.prepare('PRAGMA foreign_keys = OFF').run();
  db.prepare("DELETE FROM tasks WHERE id = 'report'").run();
  db.prepare("DELETE FROM events WHERE id = 'm'").run();
  // Within the tick: what is about a removed task or event is skipped everywhere it is read.
  const left = { list: ['x3'], unread: 1, old: ['x3'], today: 'x3', waiting: 1, pending: [], voice: ['x3'], more: 0, one: 'x3' };
  assert.deepEqual(shown(), left);
  assert.doesNotMatch(needsYou(db, now).spoken, /removed/);
  // The pass then settles them, and nothing about them comes back.
  pass(db, now, deps);
  assert.ok(db.prepare("SELECT status FROM nudges WHERE id IN ('x1', 'x2', 'x4')").all().every((r) => !['sent', 'pending'].includes(r.status)));
  const after = shown();
  assert.deepEqual([after.list, after.old], [['x3'], ['x3']]);
  assert.ok(![after.today, after.one, ...after.pending, ...after.voice].some((id) => ['x1', 'x2', 'x4'].includes(id)));
});

// ---------- what the owner is not going to (Phase 7b, E1) ----------

test('a meeting marked free or declined is never announced, a tentative one is, and one that becomes declined is withdrawn', () => {
  const events = [
    { id: 'declined', title: 'Review', start_ts: T0 + 30 * MIN, end_ts: T0 + 90 * MIN },
    { id: 'free', title: 'Focus', start_ts: T0 + 2 * H, end_ts: T0 + 3 * H },
    { id: 'maybe', title: 'Lunch', start_ts: T0 + 4 * H, end_ts: T0 + 5 * H },
  ];
  const { db, deps } = setup({ events });
  db.prepare("UPDATE events SET own_partstat = 'DECLINED' WHERE id = 'declined'").run();
  db.prepare("UPDATE events SET transparent = 1 WHERE id = 'free'").run();
  db.prepare("UPDATE events SET own_partstat = 'TENTATIVE' WHERE id = 'maybe'").run();
  pass(db, T0, deps);
  assert.deepEqual(byKind(db, 'leave').map((r) => r.subject_id), ['maybe']);
  // The tentative one declined at the next sync: what waited for it is withdrawn and never said.
  db.prepare("UPDATE events SET own_partstat = 'DECLINED' WHERE id = 'maybe'").run();
  bumpRevision(db);
  pass(db, T0 + MIN, deps);
  assert.deepEqual(byKind(db, 'leave').map((r) => [r.subject_id, r.status, r.why]), [['maybe', 'withdrawn', 'gone']]);
  const later = pass(db, T0 + 4 * H - 5 * MIN, deps);
  assert.deepEqual(later.said, []);
  assert.deepEqual(pendingNudges(db, T0 + MIN).nudges.filter((x) => x.kind === 'leave'), [], 'nothing predicted for the phone');
});

test('an answer for a notify token names no task: Start that stops another says the one before (review L1)', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }, { id: 'deck', title: 'Deck' }] });
  said(db, { id: 'y1' });
  assert.equal(answerNudge(db, T0, deps, { id: 'y1', verb: 'start', named: false }).said, 'Started this.');
  said(db, { id: 'y2', subject: 'deck' });
  assert.equal(answerNudge(db, T0 + MIN, deps, { id: 'y2', verb: 'start', named: false }).said, 'Started this. Stopped the one before.');
  assert.equal(answerNudge(db, T0 + 2 * MIN, deps, { id: 'y2', verb: 'start', named: false }).said, 'Started this.', 'answered before: still nameless');
});

// ---------- the follow-up (Phase 8b Task 16) ----------

/** A task that waits on Sam since two days ago, with a follow-up at `ts`; planned again as a write would. */
function waits(db, deps, id, ts, { since = T0 - 2 * DAY, on = 'Sam' } = {}) {
  db.prepare('UPDATE tasks SET waiting_on = ?, waiting_since = ?, follow_up_ts = ? WHERE id = ?').run(on, since, ts, id);
  replan(db, 'test', T0 - H, deps, { inputsChanged: true });
}
const blocksOf = (db, id) => db.prepare('SELECT COUNT(*) AS n FROM schedule_blocks WHERE task_id = ?').get(id).n;
const taskRow = (db, id) => db.prepare('SELECT status, waiting_on, waiting_since, follow_up_ts, after_task_id FROM tasks WHERE id = ?').get(id);
/** The follow-up said at its time, by two passes (the first arms). → its row */
function saidFollowUp(db, deps, at = T0 + H) {
  pass(db, T0, deps);
  const out = pass(db, at, deps);
  const row = out.said.find((x) => x.kind === 'follow_up');
  assert.ok(row, 'the follow-up is said');
  return row;
}

test('a follow-up is made from an open task that waits on a person with a time given, and from no other', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }, { id: 'deck', title: 'Deck' }, { id: 'memo', title: 'Memo' }, { id: 'old', title: 'Old' }] });
  waits(db, deps, 'report', T0 + H);
  waits(db, deps, 'deck', null);
  waits(db, deps, 'old', T0 + H);
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'old'").run();
  pass(db, T0, deps);
  assert.deepEqual(byKind(db, 'follow_up').map((r) => [r.key, r.subject_id, r.level, r.due_at, r.expires_at, r.status]), [[`follow_up:report:${T0 + H}`, 'report', 1, T0 + H, T0 + H + DAY, 'pending']]);
  assert.deepEqual(JSON.parse(byKind(db, 'follow_up')[0].reason), [{ term: 'waiting', on: 'Sam', since: T0 - 2 * DAY }]);
  const out = pass(db, T0 + H, deps);
  assert.deepEqual(out.said.map((x) => [x.kind, x.title, x.body, x.detail, x.quiet]), [['follow_up', 'A follow-up you asked for', 'Something you are waiting for: has it come?', '‘Report’ waits on Sam since Saturday 5 January. Has it come?', false]]);
  assert.deepEqual(out.said[0].actions, [{ verb: 'arrived', title: "It's here" }, { verb: 'later', title: 'Ask in a week' }]);
});

test('It\'s here releases the task named by the row, plans it, and one undo makes it wait again', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  waits(db, deps, 'report', T0 + H);
  assert.equal(blocksOf(db, 'report'), 0, 'waiting: not planned');
  const row = saidFollowUp(db, deps);
  const out = answerNudge(db, T0 + H + MIN, deps, { id: row.id, verb: 'arrived', via: 'phone' });
  assert.deepEqual([out.ok, out.already, out.said, out.nudge.status, out.nudge.answer], [true, false, 'OK. ‘Report’ no longer waits.', 'answered', 'arrived']);
  assert.deepEqual(taskRow(db, 'report'), { status: 'todo', waiting_on: null, waiting_since: null, follow_up_ts: null, after_task_id: null });
  assert.deepEqual([db.prepare('SELECT verb, summary FROM journal WHERE id = ?').get(out.journal.id)], [{ verb: 'task.release', summary: '‘Report’ no longer waits' }]);
  assert.ok(out.schedule.blocks.some((b) => b.task_id === 'report'), 'planned in that reply');
  assert.ok(blocksOf(db, 'report') > 0);
  undo(db, out.journal.id, T0 + H + 2 * MIN, deps);
  assert.deepEqual(taskRow(db, 'report'), { status: 'todo', waiting_on: 'Sam', waiting_since: T0 - 2 * DAY, follow_up_ts: T0 + H, after_task_id: null });
  assert.equal(blocksOf(db, 'report'), 0, 'waits again: not planned');
  // The row stays answered, and is not said a second time.
  assert.equal(pass(db, T0 + H + 3 * MIN, deps).said.length, 0);
  assert.equal(db.prepare('SELECT status FROM nudges WHERE id = ?').get(row.id).status, 'answered');
});

test('Ask in a week moves the follow-up seven days and a new row waits for then', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  waits(db, deps, 'report', T0 + H);
  const row = saidFollowUp(db, deps);
  const now = T0 + H + 7 * MIN + 30 * 1000;
  const out = answerNudge(db, now, deps, { id: row.id, verb: 'later' });
  const next = T0 + H + 7 * MIN + 7 * DAY;
  assert.deepEqual([out.said, out.nudge.answer], ["OK. I'll ask on Monday 14 January.", 'later']);
  assert.deepEqual(taskRow(db, 'report'), { status: 'todo', waiting_on: 'Sam', waiting_since: T0 - 2 * DAY, follow_up_ts: next, after_task_id: null });
  assert.deepEqual(db.prepare('SELECT verb, summary FROM journal WHERE id = ?').get(out.journal.id), { verb: 'task.wait', summary: 'Follow-up for ‘Report’ on Monday 14 January' });
  assert.equal(blocksOf(db, 'report'), 0, 'still waits');
  // Beyond the horizon of what is wanted: nothing yet; within it, a new row waits for then.
  pass(db, now + MIN, deps);
  assert.deepEqual(byKind(db, 'follow_up').map((r) => r.status), ['answered']);
  pass(db, next - DAY, deps);
  assert.deepEqual(byKind(db, 'follow_up').map((r) => [r.key, r.status, r.due_at]), [[`follow_up:report:${T0 + H}`, 'answered', T0 + H], [`follow_up:report:${next}`, 'pending', next]]);
  // Its undo gives the old time back; the answered row is not said again.
  undo(db, out.journal.id, next - DAY + MIN, deps);
  assert.equal(taskRow(db, 'report').follow_up_ts, T0 + H);
  assert.deepEqual(pass(db, next - DAY + 2 * MIN, deps).said, []);
});

test('either answered twice reports the first', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  waits(db, deps, 'report', T0 + H);
  const row = saidFollowUp(db, deps);
  const first = answerNudge(db, T0 + H + MIN, deps, { id: row.id, verb: 'later' });
  const lines = db.prepare('SELECT COUNT(*) AS n FROM journal').get().n;
  const before = taskRow(db, 'report');
  for (const verb of ['later', 'arrived']) {
    const again = answerNudge(db, T0 + H + 5 * MIN, deps, { id: row.id, verb });
    assert.deepEqual([again.already, again.journal, again.said, again.nudge.answer], [true, null, first.said, 'later'], verb);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, lines);
  assert.deepEqual(taskRow(db, 'report'), before);
});

test('review M4: It\'s here pressed after the row expired or was withdrawn is carried out while the wait holds, and undone whole', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  waits(db, deps, 'report', T0 + H);
  const row = saidFollowUp(db, deps);
  const late = T0 + H + 25 * H;
  pass(db, late, deps);
  assert.equal(db.prepare('SELECT status FROM nudges WHERE id = ?').get(row.id).status, 'expired');
  const out = answerNudge(db, late + MIN, deps, { id: row.id, verb: 'arrived', via: 'phone' });
  assert.deepEqual([out.said, out.already, out.nudge.status, out.nudge.answer], ['OK. ‘Report’ no longer waits.', false, 'answered', 'arrived']);
  assert.equal(taskRow(db, 'report').waiting_on, null);
  assert.ok(out.schedule.blocks.some((b) => b.task_id === 'report'), 'planned in that reply');
  undo(db, out.journal.id, late + 2 * MIN, deps);
  assert.deepEqual(taskRow(db, 'report'), { status: 'todo', waiting_on: 'Sam', waiting_since: T0 - 2 * DAY, follow_up_ts: T0 + H, after_task_id: null });
  // A row withdrawn because its follow-up moved in the form: It's here still names this wait.
  const two = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  waits(two.db, two.deps, 'report', T0 + H);
  const said = saidFollowUp(two.db, two.deps);
  waitOn(two.db, T0 + H + MIN, two.deps, 'report', { follow_up_ts: T0 + 3 * DAY });
  pass(two.db, T0 + H + 2 * MIN, two.deps);
  assert.equal(answerNudge(two.db, T0 + H + 3 * MIN, two.deps, { id: said.id, verb: 'arrived' }).said, 'OK. ‘Report’ no longer waits.');
});

test('review M4: Ask in a week on an expired row is carried out while its time is the one it named; moved since, it says it waits and to open Flow', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  waits(db, deps, 'report', T0 + H);
  const row = saidFollowUp(db, deps);
  const late = T0 + H + 25 * H;
  pass(db, late, deps);
  const out = answerNudge(db, late, deps, { id: row.id, verb: 'later' });
  assert.equal(out.said, "OK. I'll ask on Tuesday 15 January.");
  assert.equal(taskRow(db, 'report').follow_up_ts, late + 7 * DAY);
  const two = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  waits(two.db, two.deps, 'report', T0 + H);
  const said = saidFollowUp(two.db, two.deps);
  waitOn(two.db, T0 + H + MIN, two.deps, 'report', { follow_up_ts: T0 + 3 * DAY });
  const before = changes(two.db);
  const moved = answerNudge(two.db, late, two.deps, { id: said.id, verb: 'later' });
  assert.deepEqual([moved.said, moved.journal, changes(two.db)], ['‘Report’ waits, and its follow-up was set to another time since. Open Flow to change it.', null, before]);
  const unnamed = answerNudge(two.db, late, two.deps, { id: said.id, verb: 'later', via: 'home_assistant', named: false });
  assert.equal(unnamed.said, 'This waits, and its follow-up was set to another time since. Open Flow to change it.');
});

test('review M5: a dated task that waits on Sam is not up next and has no "good time to start"; its last call says it waits', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report', duration_minutes: 120, deadline_ts: T0 + 6 * H, deadline_kind: 'hard' }] });
  waitOn(db, T0 - 30 * MIN, deps, 'report', { waiting_on: 'Sam' });
  for (let t = T0; t <= T0 + 4 * H; t += 15 * MIN) pass(db, t, deps);
  const kinds = [...new Set(rows(db).filter((r) => r.subject_id === 'report').map((r) => r.kind))];
  assert.ok(!kinds.includes('up_next') && !kinds.includes('start'), kinds.join());
  const call = byKind(db, 'last_call')[0];
  assert.ok(call, 'its last call is said');
  assert.match(call.detail, / It waits on Sam\.$/);
  assert.doesNotMatch(call.body, /Sam/, 'the body names nobody');
});

test('review M3: a follow-up said for Sam does not release a wait changed to Bob', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  waits(db, deps, 'report', T0 + H);
  const row = saidFollowUp(db, deps);
  waitOn(db, T0 + H + MIN, deps, 'report', { waiting_on: 'Bob' });
  assert.equal(taskRow(db, 'report').waiting_since, T0 - 2 * DAY, 'the same wait, on another person: its time is kept');
  const before = changes(db);
  for (const verb of ['arrived', 'later']) {
    assert.deepEqual([answerNudge(db, T0 + H + 2 * MIN, deps, { id: row.id, verb }).said, changes(db)], ['That one no longer applies.', before], verb);
  }
  assert.equal(taskRow(db, 'report').waiting_on, 'Bob');
  // Named alike but for the case: the same person.
  waitOn(db, T0 + H + 3 * MIN, deps, 'report', { waiting_on: 'sam' });
  assert.equal(answerNudge(db, T0 + H + 4 * MIN, deps, { id: row.id, verb: 'arrived' }).said, 'OK. ‘Report’ no longer waits.');
});

test('the wait released and begun again since: "That one no longer applies." and nothing written', () => {
  for (const [label, change, verb] of [
    ['begun again', "UPDATE tasks SET waiting_since = waiting_since + 1000 WHERE id = 'report'", 'arrived'],
    ['released', "UPDATE tasks SET waiting_on = NULL, follow_up_ts = NULL, waiting_since = NULL WHERE id = 'report'", 'arrived'],
    ['done', "UPDATE tasks SET status = 'done' WHERE id = 'report'", 'arrived'],
    ['deleted', "DELETE FROM tasks WHERE id = 'report'", 'later'],
  ]) {
    const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
    waits(db, deps, 'report', T0 + H);
    const row = saidFollowUp(db, deps);
    db.prepare(change).run();
    const before = changes(db);
    const out = answerNudge(db, T0 + H + MIN, deps, { id: row.id, verb });
    assert.deepEqual([out.said, out.already, out.journal], ['That one no longer applies.', false, null], label);
    assert.equal(changes(db), before, `${label}: nothing written`);
  }
  // Another time given, It's here still holds: the wait it named is the same.
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  waits(db, deps, 'report', T0 + H);
  const row = saidFollowUp(db, deps);
  db.prepare(`UPDATE tasks SET follow_up_ts = ${T0 + 3 * DAY} WHERE id = 'report'`).run();
  assert.equal(answerNudge(db, T0 + H + MIN, deps, { id: row.id, verb: 'arrived' }).said, 'OK. ‘Report’ no longer waits.');
  // A follow-up does not offer Start or Done; nor does any other row offer the two.
  assert.throws(() => answerNudge(db, T0, deps, { id: row.id, verb: 'done' }), (e) => e.code === 'not_offered');
  said(db, { id: 'x9' });
  assert.throws(() => answerNudge(db, T0, deps, { id: 'x9', verb: 'arrived' }), (e) => e.code === 'not_offered');
});

test('a follow-up moved in the form: the waiting row for the old time is withdrawn at the next pass and never said', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }] });
  waits(db, deps, 'report', T0 + 2 * H);
  pass(db, T0, deps);
  db.prepare('UPDATE tasks SET follow_up_ts = ? WHERE id = ?').run(T0 + 3 * H, 'report');
  bumpRevision(db);
  pass(db, T0 + MIN, deps);
  assert.deepEqual(byKind(db, 'follow_up').map((r) => [r.due_at, r.status, r.why]), [[T0 + 2 * H, 'withdrawn', 'gone'], [T0 + 3 * H, 'pending', null]]);
  assert.deepEqual(pass(db, T0 + 2 * H, deps).said, []);
  assert.deepEqual(pass(db, T0 + 3 * H, deps).said.map((x) => x.kind), ['follow_up']);
});

test('8b: a wait said by voice is one act with its follow-up, planned after, undone whole; ended, it is one act too', () => {
  const { db, deps } = setup({ tasks: [{ id: 'report', title: 'Report' }, { id: 'draft', title: 'Draft' }] });
  assert.ok(db.prepare("SELECT 1 FROM schedule_blocks WHERE task_id = 'report'").get(), 'planned before');
  const out = waitOn(db, T0, deps, 'report', { waiting_on: 'Sam', follow_up_ts: T0 + DAY }, { actor: 'voice', captureId: null });
  assert.deepEqual([out.task.waiting_on, out.task.waiting_since, out.task.follow_up_ts], ['Sam', T0, T0 + DAY]);
  const verbOf = (j) => db.prepare('SELECT verb FROM journal WHERE id = ?').get(j.id).verb;
  assert.deepEqual([verbOf(out.journal), out.journal.summary], ['task.wait', '‘Report’ waits on Sam']);
  assert.equal(db.prepare("SELECT 1 FROM schedule_blocks WHERE task_id = 'report'").get(), undefined, 'not planned in the same act');
  undo(db, out.journal.id, T0 + MIN, deps);
  assert.deepEqual(db.prepare("SELECT waiting_on, waiting_since, follow_up_ts FROM tasks WHERE id = 'report'").get(), { waiting_on: null, waiting_since: null, follow_up_ts: null });
  // A task that also waits on another: ended, it still waits on that one (task.wait), named in the line.
  db.prepare("UPDATE tasks SET after_task_id = 'draft', waiting_since = ? WHERE id = 'report'").run(T0);
  const both = waitOn(db, T0 + 2 * MIN, deps, 'report', { waiting_on: 'Sam' });
  assert.equal(both.journal.summary, '‘Report’ waits on Sam and until ‘Draft’ is done');
  const ended = endWait(db, T0 + 3 * MIN, deps, 'report');
  assert.deepEqual([verbOf(ended.journal), ended.journal.summary, ended.task.waiting_on, ended.task.after_task_id], ['task.wait', '‘Report’ waits until ‘Draft’ is done', null, 'draft']);
  db.prepare("UPDATE tasks SET after_task_id = NULL, waiting_on = 'Ann' WHERE id = 'report'").run();
  assert.deepEqual([verbOf(endWait(db, T0 + 4 * MIN, deps, 'report').journal), db.prepare("SELECT waiting_since FROM tasks WHERE id = 'report'").get().waiting_since], ['task.release', null]);
});

test('8b: the wait service puts a task after another, refuses a circle, names a follow-up alone and a release as such', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] });
  const verbOf = (j) => db.prepare('SELECT verb FROM journal WHERE id = ?').get(j.id).verb;
  const after = waitOn(db, T0, deps, 'a', { after_task_id: 'b' });
  assert.deepEqual([verbOf(after.journal), after.journal.summary, after.task.waiting_since], ['task.wait', '‘A’ waits until ‘B’ is done', T0]);
  assert.throws(() => waitOn(db, T0, deps, 'b', { after_task_id: 'a' }), (e) => e.fields?.after_task_id === 'circular');
  const on = waitOn(db, T0 + MIN, deps, 'a', { waiting_on: 'Sam' });
  const follow = waitOn(db, T0 + 2 * MIN, deps, 'a', { follow_up_ts: T0 + DAY });
  assert.equal(follow.journal.summary, 'Follow-up for ‘A’ on Tuesday 8 January');
  assert.equal(waitOn(db, T0 + 3 * MIN, deps, 'a', { follow_up_ts: null }).journal.summary, 'No follow-up for ‘A’');
  const off = waitOn(db, T0 + 4 * MIN, deps, 'a', { waiting_on: null, after_task_id: null });
  assert.deepEqual([verbOf(off.journal), off.journal.summary, off.task.waiting_since, on.task.waiting_since], ['task.release', '‘A’ no longer waits', null, T0]);
});

test('8b: a task after one since deleted or done: its wait is said without it, and ending the person\'s wait is a release', () => {
  const { db, deps } = setup({ tasks: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C' }] });
  const verbOf = (j) => db.prepare('SELECT verb FROM journal WHERE id = ?').get(j.id).verb;
  waitOn(db, T0, deps, 'a', { after_task_id: 'b' });
  waitOn(db, T0, deps, 'c', { after_task_id: 'b' });
  db.prepare("DELETE FROM tasks WHERE id = 'b'").run();
  const on = waitOn(db, T0 + MIN, deps, 'a', { waiting_on: 'Sam' });
  assert.deepEqual([verbOf(on.journal), on.journal.summary], ['task.wait', '‘A’ waits on Sam']);
  const off = waitOn(db, T0 + 2 * MIN, deps, 'a', { waiting_on: null });
  assert.deepEqual([verbOf(off.journal), off.journal.summary], ['task.release', '‘A’ no longer waits']);
  db.prepare("INSERT INTO tasks (id, title, status, created_at) VALUES ('d', 'D', 'done', 1)").run();
  db.prepare("UPDATE tasks SET after_task_id = 'd' WHERE id = 'c'").run();
  assert.equal(waitOn(db, T0 + 3 * MIN, deps, 'c', { waiting_on: 'Ann' }).journal.summary, '‘C’ waits on Ann');
});

// ---------- Phase 12a: a leave row by a way remembered for a place ----------

test('a remembered way: the stored leave row says so on its leave_by term; level, due time, key and expiry are those of the same way typed (Phase 12a)', () => {
  const wantedFor = (fields) => {
    const { db, deps } = setup({ events: [] });
    db.prepare(`INSERT INTO events (id, title, start_ts, end_ts, created_at, location, travel_set, travel_before_minutes, travel_after_minutes) VALUES ('d', 'Dentist', ?, ?, 1, @location, @set, @before, @after)`)
      .run(T0 + 3 * H, T0 + 4 * H, { location: 'Greenway Dental', set: 0, before: 0, after: 0, ...fields });
    db.prepare("INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at) VALUES ('greenway dental', 'Greenway Dental', 40, 30, 1, 1)").run();
    replan(db, 'test', T0, deps, { inputsChanged: true });
    pass(db, T0 + 2 * H + 15 * MIN, deps);
    return db.prepare("SELECT key, kind, level, due_at, expires_at, title, body, detail, reason FROM nudges WHERE kind = 'leave'").all().map((r) => ({ ...r, reason: JSON.parse(r.reason) }));
  };
  const remembered = wantedFor({});
  const typed = wantedFor({ set: 1, before: 40, after: 30 });
  assert.equal(remembered.length, 1);
  const leaveBy = (rows) => rows[0].reason.find((t) => t.term === 'leave_by');
  assert.equal(leaveBy(remembered).remembered, true);
  assert.equal(leaveBy(typed).remembered, undefined);
  const strip = (rows) => rows.map(({ detail: _d, reason, ...r }) => ({ ...r, reason: reason.map(({ remembered: _r, ...t }) => t) }));
  assert.deepEqual(strip(remembered), strip(typed));
  assert.equal(remembered[0].detail, '‘Dentist’ at 1 PM. Leave by 12:20 PM, as last time.');
  assert.equal(typed[0].detail, '‘Dentist’ at 1 PM. Leave by 12:20 PM.');
});

test('an event at an unknown place: its row is what it is with no location (PL7)', () => {
  const rows = (location) => {
    const { db, deps } = setup({ events: [] });
    db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at, location) VALUES ('d', 'Physio', ?, ?, 1, ?)").run(T0 + 3 * H, T0 + 4 * H, location);
    replan(db, 'test', T0, deps, { inputsChanged: true });
    pass(db, T0 + 2 * H + 55 * MIN, deps);
    return db.prepare("SELECT key, kind, level, due_at, expires_at, title, body, detail, reason FROM nudges WHERE kind <> 'message'").all();
  };
  const placed = rows('Riverside Physio, Unit 3');
  assert.ok(placed.length >= 1);
  assert.deepEqual(placed, rows(null));
});

// ---------- Phase 12b E1: a near event at a place taught before or after a pass ----------

/**
 * An imported event ('Checkup', `ahead` from T0) at a place nothing is known of, and a later one at the
 * same place ('Dentist'); the first pass (arming) was made before either existed. → { db, deps, checkup, teach }
 * where teach(at) gives the Dentist travel as PATCH /api/events/:id does for an imported event: one
 * act (places-store.js writeImportedTravel), then the plan.
 */
function nearAtUnknownPlace({ ahead = 50 * MIN, lead = 15 } = {}) {
  const { db, deps } = setup({});
  writeProfile(db, { values: { 'nudge.lead_minutes': lead } }, { now: 0 });
  pass(db, T0 - 30 * MIN, deps);
  db.prepare("INSERT INTO calendar_sources (id, name, url, created_at) VALUES ('src', 'Work', 'https://calendar.example/feed.ics', 1)").run();
  const add = db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at, source_id, external_uid, location) VALUES (?, ?, ?, ?, 1, 'src', ?, 'Greenway Dental')");
  add.run('checkup', 'Checkup', T0 + ahead, T0 + ahead + H, 'u1');
  add.run('dentist', 'Dentist', T0 + 30 * H, T0 + 31 * H, 'u2');
  replan(db, 'test', T0 - 20 * MIN, deps, { inputsChanged: true });
  const teach = (at) => {
    const existing = db.prepare("SELECT * FROM events WHERE id = 'dentist'").get();
    let place;
    const out = actOn(db, { actor: 'user', verb: 'event.update', summary: '‘Dentist’ changed: travel', entity: { type: 'event', id: 'dentist' } },
      () => { place = writeImportedTravel(db, at, existing, { travel_before_minutes: 40, travel_after_minutes: 30, travel_set: 1, states: true }); }, { makeId: deps.makeId, now: () => at });
    out.link(replan(db, 'event.changed', at, deps, { inputsChanged: true }));
    assert.equal(place.learned, true);
  };
  const leaves = () => db.prepare("SELECT id, key, status, detail, reason FROM nudges WHERE kind = 'leave' AND subject_id = 'checkup' ORDER BY rowid").all().map((r) => ({ ...r, reason: JSON.parse(r.reason) }));
  return { db, deps, teach, leaves };
}
const leaveByOf = (row) => row.reason.find((t) => t.term === 'leave_by');

test('a way taught before any pass: the row says leave by, remembered', () => {
  const { db, deps, teach, leaves } = nearAtUnknownPlace();
  teach(T0);
  pass(db, T0, deps);
  const rows = leaves();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, `leave:checkup:${T0 + 50 * MIN}`);
  assert.deepEqual(leaveByOf(rows[0]), { term: 'leave_by', at: T0 + 10 * MIN, start_ts: T0 + 50 * MIN, remembered: true });
  assert.equal(rows[0].detail, '‘Checkup’ at 10:50 AM. Leave by 10:10 AM, as last time.');
});

test('a way taught after a pass stored the row as waiting: the same row now says leave by, remembered, and its words say "as last time"', () => {
  const { db, deps, teach, leaves } = nearAtUnknownPlace();
  pass(db, T0, deps);
  const [waiting] = leaves();
  assert.equal(waiting.status, 'pending');
  assert.deepEqual(waiting.reason.map((t) => t.term), ['starts']);
  teach(T0 + MIN);
  pass(db, T0 + MIN, deps);
  const rows = leaves();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, waiting.id);
  assert.deepEqual(leaveByOf(rows[0]), { term: 'leave_by', at: T0 + 10 * MIN, start_ts: T0 + 50 * MIN, remembered: true });
  assert.equal(rows[0].detail, '‘Checkup’ at 10:50 AM. Leave by 10:10 AM, as last time.');
});

test('a way taught after "starts at" was already said: the said row is history and stays; no second row is made for the same start', () => {
  const { db, deps, teach, leaves } = nearAtUnknownPlace({ ahead: 25 * MIN, lead: 30 });
  pass(db, T0, deps);
  const [said] = leaves();
  assert.equal(said.status, 'sent');
  assert.deepEqual(said.reason.map((t) => t.term), ['starts']);
  teach(T0 + MIN);
  pass(db, T0 + MIN, deps);
  assert.deepEqual(leaves(), [said]);
});
