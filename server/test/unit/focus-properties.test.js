process.env.TZ = process.env.FOCUS_TZ ?? 'UTC';
// Unit: focus sessions as a service (src/focus-sessions.js) over generated weeks, by the real
// scheduler on an in-memory database, driven by random sequences of what an owner and the clock do:
// start, pause, resume, interrupt, extend, stop, done, discard, a manual report, the clock moving,
// the tick, Reset My Day, time off, a task marked done elsewhere or deleted, the database closed and
// opened, and undo of the last line.
// After every step the properties of the 6b addendum (section E) that the service owns are checked:
// F6 no change without a named cause, F8 undo never takes a counted minute, F9 minutes conserved,
// F10 counted once and only time that ran, F12 going on by itself costs nothing, F13 asked twice
// done once, F14 one open session on an open task, F15 other acts leave a session alone, F16 a
// start says what it cost, F18 a stopped task rests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { reuseStatements } from '../support/statements.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, replanIfDue, planInput, actOn, startMyDay } from '../../src/scheduler.js';
import { readPlan } from '../../src/plan-store.js';
import { undo, UndoError } from '../../src/undo.js';
import { resetMyDay } from '../../src/reset.js';
import { takeTime } from '../../src/time-off.js';
import { CheckError } from '../../src/today.js';
import { horizonEndOf } from '../../src/plan.js';
import { leftOf, timeBefore, countedFrom } from '../../src/plan-issues.js';
import { profileValues, writeProfile } from '../../src/profile.js';
import { startSession, changeSession, extendSession, advanceSessions, closeFor, SessionError, LATE_MS } from '../../src/focus-sessions.js';
import { seeded } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 2030-01-07 at 00:00 local. */
const MONDAY = new Date(2030, 0, 7).getTime();
const SEEDS = Number(process.env.FOCUS_SEEDS ?? 120);
const STEPS = 36;
const VERBS = ['pause', 'resume', 'interrupt', 'stop', 'complete', 'abandon'];
const OPS = ['start', 'start', 'start', ...VERBS, 'extend', 'extend', 'report', 'advance', 'advance', 'until', 'tick', 'tick', 'reset', 'timeoff', 'reopen', 'undo', 'undo', 'elsewhere', 'delete', 'since', 'startday', 'broken'];

let n = 0;
const uid = () => `id${++n}`;
const deps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: uid, emit: () => {}, actor: 'user' };

/** Every change of a focus_sessions row, seen beside it. */
const PROBE = `CREATE TABLE IF NOT EXISTS probe_sessions (op TEXT);
  CREATE TRIGGER IF NOT EXISTS probe_si AFTER INSERT ON focus_sessions BEGIN INSERT INTO probe_sessions VALUES ('insert'); END;
  CREATE TRIGGER IF NOT EXISTS probe_su AFTER UPDATE ON focus_sessions BEGIN INSERT INTO probe_sessions VALUES ('update'); END;
  CREATE TRIGGER IF NOT EXISTS probe_sd AFTER DELETE ON focus_sessions BEGIN INSERT INTO probe_sessions VALUES ('delete'); END;`;

function open(source) {
  const db = reuseStatements(new Database(source));
  db.pragma('foreign_keys = ON');
  return db;
}

/** A database with a generated week: tasks of both areas, some with a date in the next three days, some events. */
function world(rnd, now, { most = 8 } = {}) {
  const db = open(':memory:');
  migrate(db, MIGRATIONS);
  db.exec(PROBE);
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const task = db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, priority, created_at, updated_at, version)
    VALUES (?, ?, ?, ?, 30, ?, ?, ?, 0, 0, 1)`);
  for (let i = int(Math.min(2, most), most); i > 0; i--) {
    const dated = rnd() < 0.5;
    task.run(uid(), `Task ${i}`, rnd() < 0.6 ? 'work' : 'personal', int(1, 10) * 30,
      dated ? now + int(2, 72) * H : null, dated && rnd() < 0.6 ? 'hard' : 'soft', ['low', 'medium', 'high'][int(0, 2)]);
  }
  const event = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at, updated_at, version) VALUES (?, ?, ?, ?, 0, 0, 1)');
  for (let i = int(0, 4); i > 0; i--) {
    const start = now + int(0, 24) * 30 * MIN;
    event.run(uid(), `Event ${i}`, start, start + int(1, 4) * 30 * MIN);
  }
  return db;
}

const all = (db, sql, ...args) => db.prepare(sql).all(...args);
const sessions = (db) => all(db, 'SELECT * FROM focus_sessions ORDER BY started_at, created_at, id');
const minutesOf = (db) => Object.fromEntries(all(db, 'SELECT id, done_minutes FROM tasks').map((t) => [t.id, t.done_minutes ?? 0]));
const lastRow = (db) => db.prepare('SELECT MAX(rowid) AS r FROM journal').get().r ?? 0;
const linesAfter = (db, row) => all(db, 'SELECT * FROM journal WHERE rowid > ? ORDER BY rowid', row);

/** For each dated task within the horizon: its shortfall in `blocks`, and for each task the minutes planned nowhere. */
function costs(db, now, blocks) {
  const horizon = horizonEndOf({ horizonDays: 7 }, now);
  const short = {};
  const unplanned = {};
  for (const t of all(db, "SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')")) {
    const mine = blocks.filter((b) => b.task_id === t.id);
    if (t.deadline_ts !== null && t.deadline_ts > now && t.deadline_ts <= horizon) short[t.id] = Math.max(0, leftOf(t) - timeBefore(mine, t.deadline_ts, countedFrom(t, now)));
    unplanned[t.id] = Math.max(0, leftOf(t) - timeBefore(mine, horizon, countedFrom(t, now)));
  }
  return { short, unplanned };
}

/** What an undo of a start must give back: the tasks (less version and updated_at), the sessions, the stored blocks. */
const snapshot = (db) => ({
  tasks: all(db, 'SELECT * FROM tasks ORDER BY id').map(({ version: _v, updated_at: _u, ...t }) => t),
  sessions: sessions(db),
  blocks: all(db, 'SELECT id, task_id, start_ts, end_ts, seq, locked FROM schedule_blocks ORDER BY start_ts, id'),
});

/** How far the task's blocks (its pins too) cover the time from `now` without a gap. */
function heldTo(db, taskId, now) {
  let at = now;
  for (const b of readPlan(db).blocks.filter((x) => x.task_id === taskId).sort((x, y) => x.start_ts - y.start_ts)) if (b.start_ts <= at && b.end_ts > at) at = b.end_ts;
  return at;
}

/** The open session's row with every column, or null. */
const openRow = (db) => db.prepare('SELECT * FROM focus_sessions WHERE open = 1').get() ?? null;

/**
 * F12: a session that went on by itself at `now` (its row before: `s`) cost nothing: on time, within
 * the longest session, recorded as Flow's own, and against the same moment with the session ended at
 * its until instead (`prior`, the database before the tick, where the clock is told not to go on: the
 * session lapses, its minutes counted to until), no date is shorter, no more minutes are planned
 * nowhere, and no pin moved.
 */
function wentOn(db, now, s, before, planBefore, at, prior) {
  const after = openRow(db);
  assert.ok(now - s.until <= LATE_MS, at);
  assert.ok(after.until - after.held_from <= profileValues(db).focus.max * MIN, at);
  const line = linesAfter(db, before.row).at(-1);
  assert.deepEqual([line.verb, line.actor, line.policy], ['focus.continue', 'system', 'session.continue'], at);
  // F12 (and the one rule of stops): the time added overlaps no event, no pin of another task, no night.
  const added = (x) => x.start_ts < after.until && x.end_ts > s.until;
  assert.deepEqual(all(db, 'SELECT id FROM events WHERE start_ts < ? AND end_ts > ?', after.until, s.until), [], `${at}: an event in the time added`);
  assert.deepEqual(readPlan(db).blocks.filter((b) => b.locked && b.task_id !== s.task_id && added(b)), [], `${at}: a pin in the time added`);
  assert.deepEqual(planInput(db, now, deps).busy.filter((x) => x.type === 'sleep' && added(x)), [], `${at}: the night in the time added`);
  const copy = open(prior);
  writeProfile(copy, { values: { 'focus.auto_continue': false } }, { now: 1 });
  assert.equal(copy.transaction(() => advanceSessions(copy, now, deps))(), 'lapsed', at);
  const without = costs(copy, now, readPlan(copy).blocks);
  copy.close();
  const withIt = costs(db, now, readPlan(db).blocks);
  for (const [id, ms] of Object.entries(withIt.short)) assert.ok(ms <= (without.short[id] ?? 0), `${at}: ${id} is shorter of its date by ${ms / MIN} min`);
  const lost = (c) => Object.values(c.unplanned).reduce((a, b) => a + b, 0);
  assert.ok(lost(withIt) <= lost(without), `${at}: minutes planned nowhere`);
  // No other task's pin moved. The task's own pins start where they did; one may end sooner, as any
  // block takes at most what its task has left, and the minutes run are no longer left.
  const pins = (plan) => plan.blocks.filter((b) => b.locked && b.task_id !== s.task_id).map((b) => `${b.id}|${b.start_ts}|${b.end_ts}`).sort();
  assert.deepEqual(pins(readPlan(db)), pins(planBefore), at);
  for (const p of planBefore.blocks.filter((b) => b.locked && b.task_id === s.task_id && b.end_ts > now)) {
    const nowPin = readPlan(db).blocks.find((b) => b.id === p.id);
    assert.ok(!nowPin || (nowPin.locked && nowPin.start_ts === p.start_ts && nowPin.end_ts <= p.end_ts), `${at}: own pin ${p.id}`);
  }
}

test(`focus sessions keep their promises over random sequences (${SEEDS} seeds × ${STEPS} steps)`, async () => {
  const seen = Object.fromEntries([...OPS, 'continued', 'refused', 'granted', 'undone', 'undo refused', 'short named', 'rested', 'focus.continue', 'focus.lapse', 'focus.release', 'plan-only undone', 'kept working', 'start undone at once', 'start on a pin', 'day started in a session', 'unjudged', 'switched from a hard date', 'owed linked'].map((k) => [k, 0]));
  for (let seed = 1; seed <= SEEDS; seed++) {
    const rnd = seeded(9100 + seed * 13);
    const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
    const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
    // Any quarter hour of a weekday from 07:00 to 20:00.
    const t0 = MONDAY + int(0, 4) * DAY + int(28, 80) * 15 * MIN;
    let now = t0;
    let db = world(rnd, now);
    replan(db, 'tick', now, deps);
    const base = minutesOf(db);
    const reported = Object.fromEntries(Object.keys(base).map((id) => [id, 0]));
    const where = (step, op) => `seed ${seed} step ${step} ${op}`;

    for (let step = 0; step < STEPS; step++) {
      const op = pick(OPS);
      const at = where(step, op);
      seen[op] += 1;
      const before = { minutes: minutesOf(db), row: lastRow(db), open: openRow(db) };
      db.exec('DELETE FROM probe_sessions');
      const tasks = all(db, "SELECT id FROM tasks WHERE status IN ('todo', 'in_progress')").map((t) => t.id);

      const tryIt = (fn) => {
        try {
          return fn();
        } catch (e) {
          if (e instanceof SessionError || e instanceof UndoError || e instanceof CheckError) {
            seen.refused += 1;
            return null;
          }
          throw e;
        }
      };

      if (op === 'start' && tasks.length) {
        db.transaction(() => advanceSessions(db, now, deps))();
        const taskId = pick(tasks);
        // One start in four is on a task with a pin of its own (pinned as the API does it: locked, then planned again).
        if (rnd() < 0.25) {
          const own = db.prepare('SELECT id FROM schedule_blocks WHERE task_id = ? AND end_ts > ? ORDER BY start_ts LIMIT 1').get(taskId, now);
          if (own) {
            db.prepare('UPDATE schedule_blocks SET locked = 1 WHERE id = ?').run(own.id);
            replan(db, 'block.pinned', now, deps, { inputsChanged: true });
            seen['start on a pin'] += 1;
          }
        }
        const planBefore = readPlan(db);
        const state = snapshot(db);
        const prior = db.serialize();
        const missed = (plan) => new Set(plan.issues.filter((i) => i.kind === 'hard_deadline_miss' || i.kind === 'window_too_small').map((i) => i.task_id));
        const out = tryIt(() => startSession(db, now, deps, { taskId, ...(rnd() < 0.3 ? { minutes: int(1, 8) * 15 } : {}) }));
        if (out && !out.already_running && !out.ended) {
          // P10: undone at once (on a copy), the start leaves the tasks and the sessions as they were, and
          // the plan as it was whenever that plan is what the planner gives now (the server's tick keeps
          // it so; here the clock and a report written straight to the table can leave it behind). A plan
          // left behind is made again and said, never claimed as given back.
          const copy = open(db.serialize());
          const back = undo(copy, out.journal.id, now, deps);
          const got = snapshot(copy);
          copy.close();
          assert.deepEqual([got.tasks, got.sessions], [state.tasks, state.sessions], `${at}: undone at once`);
          const fresh = open(prior);
          replan(fresh, 'tick', now, deps, { inputsChanged: true });
          const where = (blocks) => blocks.filter((x) => x.end_ts > now).map((x) => `${x.id}|${x.task_id}|${x.start_ts}|${x.end_ts}|${x.locked}`).sort();
          const current = JSON.stringify(where(snapshot(fresh).blocks)) === JSON.stringify(where(state.blocks));
          fresh.close();
          if (current) {
            assert.deepEqual(got.blocks, state.blocks, `${at}: undone at once`);
            assert.deepEqual(back.notes, [], at);
            seen['start undone at once'] += 1;
          } else if (back.notes.length) {
            assert.ok(back.notes.some((x) => /new time/.test(x)), `${at}: ${back.notes}`);
          }
        }
        if (out?.ended) {
          // F18, a switch: a hard date of the stopped task that the plan would meet with no rest at all is
          // met by the plan stored after the start (its rest is judged beside the new session).
          const stopped = db.prepare('SELECT * FROM tasks WHERE id = ?').get(out.ended.task_id);
          if (stopped && stopped.deadline_kind === 'hard' && stopped.deadline_ts > now && ['todo', 'in_progress'].includes(stopped.status)) {
            seen['switched from a hard date'] += 1;
            const copy = open(db.serialize());
            copy.prepare('UPDATE focus_sessions SET rest_until = NULL WHERE id = ?').run(out.ended.id);
            replan(copy, 'tick', now, deps, { inputsChanged: true });
            const meets = !missed(readPlan(copy)).has(stopped.id);
            copy.close();
            if (meets) assert.ok(!missed(readPlan(db)).has(stopped.id), `${at}: ${stopped.id} rests past its date beside the new session`);
          }
        }
        if (out && !out.already_running) {
          // F16: a hard date the plan now misses that it met before is named, in the reply and on the line.
          const was = missed(planBefore);
          const now_ = [...missed(readPlan(db))].filter((id) => !was.has(id)).sort();
          assert.deepEqual(out.consequences.short.map((x) => x.task_id).sort(), now_, at);
          const reason = JSON.parse(db.prepare('SELECT reason FROM journal WHERE id = ?').get(out.journal.id).reason);
          assert.deepEqual([...reason.short].sort(), now_, at);
          if (now_.length) seen['short named'] += 1;
          // F13: asked again at once, nothing is written.
          const row = lastRow(db);
          const again = startSession(db, now, deps, { taskId: out.session.task_id });
          assert.deepEqual([again.already_running, again.journal, lastRow(db)], [true, null, row], at);
        }
      } else if (VERBS.includes(op)) {
        const out = tryIt(() => changeSession(db, now, deps, op));
        if (out) {
          // F13: the same step again is refused, or (Stop or Done just after a session ended at its time)
          // answered with when it ended, and writes nothing (a resume of a running session, a stop of none, …).
          const row = lastRow(db);
          const journal = db.prepare('SELECT COUNT(*) AS n FROM journal').get().n;
          let again = null;
          try {
            again = changeSession(db, now, deps, op);
          } catch (e) {
            assert.ok(e instanceof SessionError && ['invalid_transition', 'no_session'].includes(e.code), at);
          }
          if (again) {
            assert.deepEqual([again.already_ended, again.journal], [true, null], at);
            seen['done or stop after it ended'] = (seen['done or stop after it ended'] ?? 0) + 1;
          }
          assert.equal(lastRow(db), row, at);
          assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, journal, at);
          // Two pauses in five: the owner stays away a quarter of an hour or more, and the next step finds it released.
          if (op === 'pause' && rnd() < 0.4) now += int(15, 20) * MIN;
        }
      } else if (op === 'extend') {
        db.transaction(() => advanceSessions(db, now, deps))();
        const held = openRow(db);
        const blocks = readPlan(db).blocks;
        const row = lastRow(db);
        const seenUntil = held?.until;
        const force = rnd() < 0.3;
        const out = tryIt(() => extendSession(db, now, deps, { minutes: int(1, 6) * 15, force, until: seenUntil }));
        if (out?.ok) {
          seen.granted += 1;
          const granted = lastRow(db);
          assert.throws(() => extendSession(db, now, deps, { minutes: 15, until: seenUntil }), (e) => e instanceof SessionError && e.code === 'not_current', at);
          assert.equal(lastRow(db), granted, at);
          if (out.forced) assert.equal(JSON.parse(db.prepare('SELECT reason FROM journal WHERE id = ?').get(out.journal.id).reason).forced, true, at);
        } else if (out) {
          // F11, the service's half: refused, nothing written but one failure line.
          assert.deepEqual(openRow(db), held, at);
          assert.deepEqual(readPlan(db).blocks, blocks, at);
          assert.deepEqual(linesAfter(db, row).map((l) => [l.kind, l.verb]), [['failure', 'focus.extend']], at);
        }
      } else if (op === 'report' && tasks.length) {
        // A manual report, as PATCH /api/tasks/:id does it.
        const id = pick(tasks);
        const k = int(1, 4) * 15;
        db.prepare('UPDATE tasks SET done_minutes = COALESCE(done_minutes, 0) + ?, done_at = ?, version = version + 1 WHERE id = ?').run(k, now, id);
        reported[id] += k;
      } else if (op === 'advance') {
        now += int(1, 90) * MIN;
      } else if (op === 'tick' || op === 'until') {
        // 'until': first to the open session's until, or just past it (a pause: fifteen minutes into it), the clock's moment.
        const due = openRow(db);
        if (op === 'until' && due?.pause_kind === 'pause') now = Math.max(now, due.paused_at + int(15, 17) * MIN);
        else if (op === 'until' && due?.until > now) now = due.until + int(0, 2) * MIN;
        const s = openRow(db);
        const planBefore = readPlan(db);
        const prior = db.serialize();
        const did = db.transaction(() => advanceSessions(db, now, deps))();
        if (did) seen[did] = (seen[did] ?? 0) + 1;
        if (did === 'continued') wentOn(db, now, s, before, planBefore, at, prior);
        // F13: the tick run twice at one instant acts once.
        const row = lastRow(db);
        assert.equal(db.transaction(() => advanceSessions(db, now, deps))(), null, at);
        assert.equal(lastRow(db), row, at);
        replanIfDue(db, now, deps);
      } else if (op === 'broken') {
        // One step in which the plan cannot be made (deps.getSettings throws inside it): the clock at the
        // open session's until, then a pause, a stop or a done. Nothing throws but a refusal, the clock
        // acts once at one instant, and the tick plans again afterwards (kv plan_dirty).
        const due = openRow(db);
        if (due?.state === 'running' && due.until > now) now = due.until + int(0, 2) * MIN;
        const broken = { ...deps, getSettings: () => { throw new Error('planner down'); } };
        const warn = console.warn;
        console.warn = () => {};
        try {
          const did = db.transaction(() => advanceSessions(db, now, broken))();
          if (did === 'lapsed' && JSON.parse(db.prepare("SELECT reason FROM journal WHERE verb = 'focus.lapse' ORDER BY rowid DESC LIMIT 1").get().reason).why === 'unjudged') seen.unjudged += 1;
          const row = lastRow(db);
          assert.equal(db.transaction(() => advanceSessions(db, now, broken))(), null, at);
          assert.equal(lastRow(db), row, at);
          tryIt(() => changeSession(db, now, broken, pick(['pause', 'stop', 'complete'])));
        } finally {
          console.warn = warn;
        }
        const owed = JSON.parse(db.prepare("SELECT value FROM kv WHERE key = 'plan_owed'").get()?.value ?? '[]');
        const planBefore = readPlan(db).planId;
        replanIfDue(db, now, deps);
        // F6: every line whose replan failed is linked to the plan stored after it (none stored: none to link).
        if (readPlan(db).planId !== planBefore) {
          for (const id of owed) assert.equal(db.prepare('SELECT plan_id FROM journal WHERE id = ?').get(id).plan_id, readPlan(db).planId, `${at}: ${id}`);
          if (owed.length) seen['owed linked'] += 1;
        }
      } else if (op === 'reset' || op === 'timeoff') {
        db.transaction(() => advanceSessions(db, now, deps))();
        const held = openRow(db);
        const out = tryIt(() => (op === 'reset' ? resetMyDay(db, now, deps) : takeTime(db, now, deps, { minutes: int(1, 4) * 30, from: now + int(0, 6) * 30 * MIN })));
        // F15: other acts leave a session alone.
        assert.deepEqual(openRow(db), held, at);
        if (out?.journal?.undoable && rnd() < 0.5) {
          tryIt(() => undo(db, out.journal.id, now, deps));
          assert.deepEqual(openRow(db), held, `${at}, undone`);
        }
        if (held && held.until > now && (held.state === 'running' || (held.pause_kind === 'pause'))) {
          assert.ok(heldTo(db, held.task_id, now) >= held.until, `${at}: the held time reaches until`);
        }
      } else if (op === 'startday') {
        // P11: Start my day (the day planned again from now) while a session runs leaves the session as it
        // was, and its time is still held to until.
        db.transaction(() => advanceSessions(db, now, deps))();
        const held = openRow(db);
        const out = tryIt(() => startMyDay(db, now, deps));
        assert.deepEqual(openRow(db), held, at);
        if (out && !out.already_started && held && held.state === 'running' && held.until > now) {
          seen['day started in a session'] += 1;
          assert.ok(heldTo(db, held.task_id, now) >= held.until, `${at}: the held time reaches until`);
        }
      } else if (op === 'since') {
        // "I kept working" on the newest lapsed session (refused when anything ran after it).
        const last = db.prepare("SELECT * FROM focus_sessions WHERE ended_how = 'lapsed' ORDER BY ended_at DESC LIMIT 1").get();
        if (last && tryIt(() => startSession(db, now, deps, { taskId: last.task_id, since: last.id }))) seen['kept working'] += 1;
      } else if ((op === 'elsewhere' || op === 'delete') && tasks.length) {
        // As PATCH /api/tasks/:id { status: 'done' } and DELETE /api/tasks/:id do it: the session closed first, then the act, in one transaction.
        const id = rnd() < 0.6 && openRow(db) ? openRow(db).task_id : pick(tasks);
        db.transaction(() => {
          advanceSessions(db, now, deps);
          closeFor(db, now, id, { deps, how: op === 'delete' ? 'deleted' : 'done' });
          const meta = { actor: 'user', verb: op === 'delete' ? 'task.delete' : 'task.update', summary: op, entity: { type: 'task', id } };
          actOn(db, meta, () => (op === 'delete' ? db.prepare('DELETE FROM tasks WHERE id = ?').run(id)
            : db.prepare("UPDATE tasks SET status = 'done', completed_at = ?, version = version + 1 WHERE id = ?").run(now, id)), { makeId: deps.makeId, now: () => now });
          replan(db, 'task.changed', now, deps, { inputsChanged: true });
        })();
        assert.equal(openRow(db)?.task_id === id, false, at);
      } else if (op === 'reopen') {
        // The database closed and opened again.
        const bytes = db.serialize();
        db.close();
        db = open(bytes);
      } else if (op === 'undo') {
        // The newest line, or (one time in two) the newest the owner could undo.
        const line = db.prepare(`SELECT id, verb FROM journal WHERE kind = 'action' AND undone_at IS NULL AND verb != 'journal.undo' ${rnd() < 0.5 ? 'AND undoable = 1' : ''} ORDER BY rowid DESC LIMIT 1`).get();
        if (line) {
          const ahead = () => readPlan(db).blocks.filter((b) => b.end_ts > now).map((b) => `${b.id}|${b.task_id}|${b.start_ts}|${b.end_ts}`).sort();
          const just = ahead();
          const entry = db.prepare('SELECT plan_before, (SELECT COUNT(*) FROM journal_changes WHERE entry_id = journal.id) AS images FROM journal WHERE id = ?').get(line.id);
          const undone = tryIt(() => undo(db, line.id, now, deps));
          seen[undone ? 'undone' : 'undo refused'] += 1;
          // F3: the undo of a plan-only act gives the plan before back, or says honestly what has new times; never "took back" with nothing changed.
          if (undone && !entry.images && entry.plan_before && !line.verb.startsWith('focus.')) {
            seen['plan-only undone'] += 1;
            const was = JSON.parse(entry.plan_before).blocks.filter((b) => b.end_ts > now).map((b) => `${b.id}|${b.task_id}|${b.start_ts}|${b.end_ts}`).sort();
            const after = ahead();
            const back = JSON.stringify(after) === JSON.stringify(was);
            assert.ok(back || (JSON.stringify(after) !== JSON.stringify(just) && undone.notes.some((x) => /new time/.test(x))), `${at}: ${line.verb} took back, and nothing changed`);
          }
          // F8: an undo never takes a counted minute.
          const after = minutesOf(db);
          for (const [id, m] of Object.entries(before.minutes)) if (id in after) assert.ok(after[id] >= m, `${at}: ${line.verb} took ${m - after[id]} min of ${id}`);
        }
      }

      // F6: no change of a session without a named cause.
      if (db.prepare('SELECT COUNT(*) AS n FROM probe_sessions').get().n) {
        const added = linesAfter(db, before.row);
        const focus = added.filter((l) => l.verb.startsWith('focus.') && l.kind === 'action');
        // A task's sessions go with it when it is deleted, and come back (ended) with its undo.
        const withTask = (verb) => verb?.startsWith('focus.') || verb === 'task.delete';
        const undoOfFocus = added.filter((l) => (l.verb === 'journal.undo' && withTask(db.prepare('SELECT verb FROM journal WHERE id = ?').get(l.undo_of)?.verb)) || l.verb === 'task.delete');
        assert.ok(focus.length + undoOfFocus.length > 0, `${at}: a session changed with no line (${added.map((l) => l.verb).join(', ')})`);
        for (const l of focus) {
          if (l.actor === 'system') assert.ok(['session.continue', 'session.close'].includes(l.policy), `${at}: ${l.verb} ${l.policy}`);
          else assert.equal(l.actor, 'user', at);
        }
      }
      // F6: lines are owed a plan only while the tick still has to plan again.
      if (db.prepare("SELECT 1 FROM kv WHERE key = 'plan_owed'").get()) assert.ok(db.prepare("SELECT 1 FROM kv WHERE key = 'plan_dirty'").get(), `${at}: lines owed a plan with none due`);
      for (const p of all(db, "SELECT id, reason FROM plans WHERE reason LIKE 'focus.%'")) {
        assert.ok(db.prepare("SELECT 1 FROM journal WHERE plan_id = ? AND verb LIKE 'focus.%'").get(p.id), `${at}: the plan ${p.id} of ${p.reason} is linked from its line`);
      }

      // F14: one open session, on an open task.
      const opened = all(db, 'SELECT f.*, t.status FROM focus_sessions f JOIN tasks t ON t.id = f.task_id WHERE f.open = 1');
      assert.ok(opened.length <= 1, at);
      if (opened.length) assert.ok(['todo', 'in_progress'].includes(opened[0].status), at);

      // F9: minutes are conserved: what a task had, what was reported, what its sessions counted (a discarded one, nothing).
      const rows = sessions(db);
      const minutes = minutesOf(db);
      for (const id of Object.keys(base).filter((x) => x in minutes)) {
        const counted = rows.filter((s) => s.task_id === id && s.ended_how !== 'abandoned').reduce((a, s) => a + s.counted_minutes, 0);
        assert.equal(minutes[id], base[id] + reported[id] + counted, `${at}: the minutes of ${id}`);
      }
      // F10: counted once, and only time that ran: never more than the clock moved, never past until.
      assert.ok(rows.reduce((a, s) => a + s.counted_minutes, 0) <= Math.floor((now - t0) / MIN), at);
      for (const s of rows) assert.ok(s.counted_minutes * MIN <= Math.max(0, (s.ended_at ?? now) - s.started_at), `${at}: session ${s.id}`);
      // Over the time sessions covered, taken together: never more minutes counted than that time ("I kept working" counts no minute twice).
      const spans = rows.map((s) => [s.started_at, Math.min(s.ended_at ?? now, now)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
      let covered = 0;
      let reach = -Infinity;
      for (const [a, b] of spans) {
        covered += Math.max(0, b - Math.max(a, reach));
        reach = Math.max(reach, b);
      }
      assert.ok(rows.reduce((sum, s) => sum + s.counted_minutes, 0) <= Math.floor(covered / MIN), `${at}: more minutes counted than the sessions covered`);

      // F18: a stopped task rests: none of its blocks starts before the time it held ran out (its own pins
      // aside: the owner fixed those, and a pin is never moved).
      for (const s of rows.filter((x) => x.rest_until !== null && x.rest_until > now)) {
        if (rows.some((x) => x.task_id === s.task_id && (x.started_at > s.started_at || (x.open === 1 && x.id !== s.id)))) continue;
        seen.rested += 1;
        const early = readPlan(db).blocks.filter((b) => b.task_id === s.task_id && !b.locked && b.start_ts >= now && b.start_ts < s.rest_until);
        assert.deepEqual(early, [], `${at}: ${s.task_id} rests until ${new Date(s.rest_until).toISOString()} now ${new Date(now).toISOString()} ${JSON.stringify(rows.map((x) => [x.id, x.task_id, x.state, x.ended_how, x.started_at, x.created_at]))} ${JSON.stringify(early)}`);
      }
    }
    for (const { verb, k } of all(db, "SELECT verb, COUNT(*) AS k FROM journal WHERE verb IN ('focus.continue', 'focus.lapse', 'focus.release') GROUP BY verb")) seen[verb] = (seen[verb] ?? 0) + k;
    db.close();
    // better-sqlite3 releases a closed database's statements and buffers only from the event loop.
    await new Promise(setImmediate);
  }
  if (process.env.FOCUS_SEEN) console.log(JSON.stringify(seen));
  // The sequences are not trivial.
  for (const k of ['start', 'pause', 'resume', 'interrupt', 'stop', 'complete', 'abandon', 'extend', 'tick', 'reset', 'timeoff', 'undo', 'elsewhere', 'delete', 'since', 'broken']) assert.ok(seen[k] >= SEEDS / 2, `${k}: ${seen[k]}`);
  for (const k of ['granted', 'undone', 'undo refused', 'rested', 'short named', 'focus.lapse', 'focus.release']) assert.ok(seen[k] >= SEEDS / 20, `${k}: ${seen[k]}`);
  assert.ok(seen['switched from a hard date'] >= SEEDS / 6, `switched from a hard date: ${seen['switched from a hard date']}`);
  for (const k of ['plan-only undone', 'kept working', 'day started in a session', 'unjudged', 'owed linked']) assert.ok(seen[k] >= SEEDS / 40, `${k}: ${seen[k]}`);
  for (const k of ['start undone at once', 'start on a pin']) assert.ok(seen[k] >= SEEDS / 4, `${k}: ${seen[k]}`);
});

test(`going on by itself costs nothing (F12, ${SEEDS} seeds, lighter weeks; half of them started on the planned block)`, async () => {
  let continued = 0;
  let ended = 0;
  let seedsOn = 0;
  let plannedOn = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const rnd = seeded(7300 + seed * 11);
    const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
    let now = MONDAY + int(0, 4) * DAY + int(32, 64) * 15 * MIN;
    const db = world(rnd, now, { most: 3 });
    replan(db, 'tick', now, deps);
    const tasks = all(db, 'SELECT id FROM tasks').map((t) => t.id);
    // Odd seeds: the task planned now, with no length asked (the block's end); else any task for a length.
    const planned = seed % 2 ? readPlan(db).blocks.find((b) => b.start_ts <= now && b.end_ts > now) : null;
    startSession(db, now, deps, planned ? { taskId: planned.task_id } : { taskId: tasks[int(0, tasks.length - 1)], minutes: int(1, 4) * 15 });
    let wentOnce = false;
    // Up to four turns of the clock at until, each a chance to go on.
    for (let turn = 0; turn < 4 && openRow(db); turn++) {
      const s = openRow(db);
      now = s.until + int(0, 2) * MIN;
      const before = { minutes: minutesOf(db), row: lastRow(db) };
      const planBefore = readPlan(db);
      const prior = db.serialize();
      const did = db.transaction(() => advanceSessions(db, now, deps))();
      if (did === 'continued') {
        continued += 1;
        wentOnce = true;
        wentOn(db, now, s, before, planBefore, `seed ${seed} turn ${turn}`, prior);
      } else ended += 1;
    }
    if (wentOnce) seedsOn += 1;
    if (wentOnce && planned) plannedOn += 1;
    db.close();
    await new Promise(setImmediate);
  }
  assert.ok(continued >= SEEDS / 2, `${continued} went on`);
  assert.ok(ended >= SEEDS / 4, `${ended} ended`);
  assert.ok(seedsOn >= SEEDS / 4, `${seedsOn} seeds went on`);
  assert.ok(plannedOn >= SEEDS / 8, `${plannedOn} seeds started on the planned block went on`);
});
