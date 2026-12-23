process.env.TZ = process.env.NUDGE_TZ ?? 'UTC';
// Unit: what Flow says, as a service (src/nudge-store.js) over generated weeks, by the real scheduler
// and store on an in-memory database, driven by random sequences of what the owner and the clock do:
// the clock moved, a pass, a pass repeated at one instant, a task done, deleted, given another date or
// size, an event added, moved or deleted, a block pinned, a session started, paused or stopped, time
// off, quiet on and off, a random answer to a random row, the switch off and on, the database closed
// and opened, and the undo of the last line. After every pass the properties the service owns are
// judged through the ledger: N1 the budget, N2 not while it cannot matter, N3 still possible, N4
// explained, N5 once, N6 a dismissed nudge stays dismissed, N8 obsolete means gone, N9 levels, N10
// stops when resolved, N11 off means off, N14 a pass writes only its own tables, N15 a restart
// neither loses nor repeats; N24 (7b E7) what waits moves a number: between two readings where neither
// the revision nor `waiting` moved, GET /api/nudges/pending reads the same but for what the clock ran
// out (the walk's emit moves the revision, as index.js's listener does). (A channel outside Flow, off
// or failing, comes with 7b.) Phase 8: a project paused or activated, and PJ11 nothing new speaks: every
// row is of a kind of KINDS and names no project or note, and a pass after a pause leaves nothing
// waiting about a task that left the planner's input (a dated task never leaves it: PJ3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { reuseStatements } from '../support/statements.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, sessionsForPlan, actOn, planInput } from '../../src/scheduler.js';
import { bumpRevision, getKv, revision } from '../../src/plan-store.js';
import { undo } from '../../src/undo.js';
import { writeProfile, profileValues } from '../../src/profile.js';
import { readDayModel } from '../../src/day-profiles.js';
import { expandBusy, dayOf, daySpan } from '../../src/day-windows.js';
import { startSession, changeSession } from '../../src/focus-sessions.js';
import { pass, passOwed, answerNudge, setQuiet, wantedAt, pendingNudges, waitingOf, reportAlarms } from '../../src/nudge-store.js';
import { ANSWERS, TERMS, TIME_OFF, KINDS } from '../../src/nudges.js';
import { changeProject } from '../../src/projects-store.js';
import { nudgeWords } from '../../src/nudge-words.js';
import { seeded, checkRuleCounts } from '../support/plan-corpus.js';
import { ledger, NOT_JUDGED } from '../support/ledger.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 2030-01-07 at 00:00 local. */
const MONDAY = new Date(2030, 0, 7).getTime();
// 45 seeds (60 before 8a's review): sixty peaked at 602 MiB of memory, over the 600 MB budget; 45 at
// 538 MiB, with every floor of 'the walk is not trivial' still met (measured, seeded, pinned by rule counts).
const SEEDS = Number(process.env.NUDGE_SEEDS ?? 45);
const STEPS = 30;
const OPS = ['clock', 'clock', 'clock', 'clock', 'clock', 'repeat', 'done', 'delete', 'date', 'size', 'event', 'move', 'unevent', 'pin', 'start', 'pause', 'stop',
  'timeoff', 'quiet', 'unquiet', 'answer', 'answer', 'answer', 'switch', 'reopen', 'undo', 'phone', 'project_pause', 'project_activate'];
const L = ledger();

let n = 0;
const uid = () => `id${++n}`;

/** Every write to a table other than the nudges' own and kv, seen beside it. */
function probe(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('nudges', 'nudge_deliveries', 'kv') AND name NOT LIKE 'sqlite_%'").all().map((t) => t.name);
  db.exec('CREATE TABLE probe_writes (tbl TEXT, op TEXT)');
  for (const t of tables) {
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) db.exec(`CREATE TRIGGER probe_${t}_${op} AFTER ${op} ON "${t}" BEGIN INSERT INTO probe_writes VALUES ('${t}', '${op}'); END;`);
  }
}

function world(rnd, now) {
  const db = reuseStatements(new Database(':memory:'));
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const task = db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, priority, created_at, updated_at, version)
    VALUES (?, ?, ?, ?, 30, ?, ?, ?, 0, 0, 1)`);
  for (let i = int(2, 10); i > 0; i--) {
    const dated = rnd() < 0.7;
    task.run(uid(), `Task ${i}`, rnd() < 0.6 ? 'work' : 'personal', int(1, 10) * 30, dated ? now + int(1, 72) * H : null, dated && rnd() < 0.6 ? 'hard' : 'soft', ['low', 'medium', 'high'][int(0, 2)]);
  }
  for (let i = int(1, 6); i > 0; i--) addEvent(db, rnd, now, `Event ${i}`);
  // Two projects, both active as after the upgrade; the tasks are shared out by a generator of their
  // own, so the walk's other choices are as they were.
  const share = seeded(Math.floor(now / MIN));
  for (const id of ['p1', 'p2']) db.prepare("INSERT INTO projects (id, name, color, created_at, status) VALUES (?, ?, '#123456', 0, 'active')").run(id, `Project ${id}`);
  for (const t of db.prepare('SELECT id FROM tasks').all()) {
    const roll = share();
    if (roll < 0.7) db.prepare('UPDATE tasks SET project_id = ? WHERE id = ?').run(roll < 0.35 ? 'p1' : 'p2', t.id);
  }
  probe(db);
  return db;
}
function addEvent(db, rnd, now, title) {
  const start = now + Math.floor(rnd() * 96) * 15 * MIN;
  db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at, updated_at, version) VALUES (?, ?, ?, ?, 0, 0, 1)').run(uid(), title, start, start + (1 + Math.floor(rnd() * 4)) * 30 * MIN);
}

/** The next moment a row waiting is due or released, or null. */
const nextDue = (db, now) => db.prepare("SELECT MIN(CASE WHEN status = 'pending' THEN due_at ELSE held_until END) AS t FROM nudges WHERE (status = 'pending' AND due_at > ?) OR (status = 'held' AND held_until > ?)").get(now, now).t;
const rowsOf = (db) => db.prepare("SELECT * FROM nudges WHERE kind <> 'message'").all().map((r) => ({ ...r, reason: JSON.parse(r.reason) }));
const subjectKey = (r) => `${r.subject_type}:${r.subject_id}`;
const openTasks = (db) => new Map(db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')").all().map((t) => [t.id, t]));

test(`what Flow says, as a service (${SEEDS} seeds × ${STEPS} steps)`, () => {
  for (let s = 1; s <= SEEDS; s++) walk(s);
  for (const name of L.names()) L.expect(name);
});

function walk(seed) {
  const rnd = seeded(7100 + seed * 13);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  let now = MONDAY + Math.floor(rnd() * 5) * DAY + (6 + Math.floor(rnd() * 14)) * H + Math.floor(rnd() * 60) * MIN;
  let db = world(rnd, now);
  const emitted = [];
  // As index.js: nudges.changed (and every other event the server listens for) moves the revision.
  const deps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: uid, emit: (type) => { emitted.push(type); bumpRevision(db); }, actor: 'user' };
  replan(db, 'test', now, deps, { inputsChanged: true });
  // What the walk knows: answers, silences, let-slips, tasks closed, the sounding log, keys said.
  const answered = new Set();
  const silenced = new Map();
  const slipped = new Set();
  const closed = new Set();
  const log = [];
  let lastLine = null;
  let first = true;
  // What the phone last read (N24): the two numbers, the clock, and the list then.
  let read = null;
  const readList = (at) => pendingNudges(db, at, deps).nudges.map((x) => ({ id: x.id, expires_at: x.expires_at, alarm: x.alarm }));
  // Events moved, with the move that takes each back.
  const moved = new Map();
  const changed = () => {
    try {
      replan(db, 'test', now, deps, { inputsChanged: true });
    } catch { /* a plan that fails is the tick's to retry */ }
    bumpRevision(db);
  };

  for (let k = 0; k < STEPS; k++) {
    const label = `seed ${seed} step ${k}`;
    const op = first ? 'clock' : pick(OPS);
    let restarted = false;
    let reported = null;
    // The open tasks a pause took out of the planner's input (PJ11), or null.
    let left = null;
    try {
      switch (op) {
        case 'clock': {
          // As the tick would: often to the next moment something is due or released, else a while on.
          // Now and then a day or more passes between two ticks (the server was off, or nothing was due).
          const next = nextDue(db, now);
          const roll = rnd();
          now = roll < 0.06 ? now + DAY + Math.floor(rnd() * 12 * 60) * MIN : next != null && roll < 0.7 ? next : now + (1 + Math.floor(rnd() * 90)) * MIN;
          if (roll < 0.06) L.tally('a day or more passed');
          break;
        }
        case 'repeat': break;
        case 'done': case 'delete': {
          const t = pick([...openTasks(db).values()]);
          if (!t) break;
          if (op === 'done') db.prepare("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?").run(now, t.id);
          else db.prepare('DELETE FROM tasks WHERE id = ?').run(t.id);
          closed.add(t.id);
          changed();
          break;
        }
        case 'date': case 'size': {
          const t = pick([...openTasks(db).values()]);
          if (!t) break;
          if (op === 'date') db.prepare('UPDATE tasks SET deadline_ts = ?, deadline_kind = ? WHERE id = ?').run(now + Math.floor(rnd() * 72) * H, rnd() < 0.5 ? 'hard' : 'soft', t.id);
          else db.prepare('UPDATE tasks SET duration_minutes = ? WHERE id = ?').run((1 + Math.floor(rnd() * 12)) * 30, t.id);
          changed();
          break;
        }
        case 'event': addEvent(db, rnd, now, 'Meeting'); changed(); break;
        case 'move': case 'unevent': {
          const e = pick(db.prepare('SELECT * FROM events WHERE start_ts > ?').all(now));
          if (!e) break;
          if (op === 'move') {
            // As PATCH /api/events/:id: one act (undone by 'undo'), half the time back where it was.
            const by = (moved.get(e.id) ?? (rnd() < 0.5 ? 30 : -30) * MIN);
            if (e.start_ts + by <= now) break;
            const acted = actOn(db, { actor: 'user', verb: 'event.update', summary: 'moved', entity: { type: 'event', id: e.id } },
              () => db.prepare('UPDATE events SET start_ts = start_ts + ?, end_ts = end_ts + ?, version = version + 1 WHERE id = ?').run(by, by, e.id), { makeId: uid, now: () => now });
            lastLine = acted.journal?.id ?? lastLine;
            if (moved.has(e.id)) {
              moved.delete(e.id);
              L.tally('event moved back');
            } else moved.set(e.id, -by);
          } else db.prepare('DELETE FROM events WHERE id = ?').run(e.id);
          changed();
          break;
        }
        case 'pin': {
          const b = pick(db.prepare('SELECT id FROM schedule_blocks WHERE locked = 0 AND start_ts > ?').all(now));
          if (b) { db.prepare('UPDATE schedule_blocks SET locked = 1 WHERE id = ?').run(b.id); changed(); }
          break;
        }
        case 'start': {
          const t = pick([...openTasks(db).values()]);
          if (t) lastLine = startSession(db, now, deps, { taskId: t.id }).journal?.id ?? lastLine;
          bumpRevision(db);
          break;
        }
        case 'pause': case 'stop': {
          const open = sessionsForPlan(db, now).session;
          if (!open || (op === 'pause' && open.state === 'paused')) break;
          lastLine = changeSession(db, now, deps, op).journal?.id ?? lastLine;
          bumpRevision(db);
          break;
        }
        case 'timeoff': {
          db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at, updated_at, version) VALUES (?, ?, ?, ?, 0, 0, 1)').run(uid(), TIME_OFF, now, now + 2 * H);
          changed();
          break;
        }
        case 'quiet': setQuiet(db, now, deps, { minutes: (1 + Math.floor(rnd() * 8)) * 15 }); bumpRevision(db); break;
        case 'unquiet': setQuiet(db, now, deps, { off: true }); bumpRevision(db); break;
        case 'answer': {
          const row = pick(db.prepare("SELECT * FROM nudges WHERE kind <> 'message' AND status IN ('sent', 'pending', 'held')").all());
          if (!row || !ANSWERS[row.kind].length) break;
          const verb = pick(ANSWERS[row.kind]);
          let out;
          try {
            out = answerNudge(db, now, deps, { id: row.id, verb });
          } catch (e) {
            if (!['task_closed', 'not_found'].includes(e.code)) throw e;
            break;
          }
          if (out.already || out.said === 'That one no longer applies.') break;
          L.tally(`answered ${verb}`);
          answered.add(row.id);
          const after = db.prepare('SELECT * FROM nudges WHERE id = ?').get(row.id);
          if (after.silenced_until != null) silenced.set(subjectKey(row), Math.max(silenced.get(subjectKey(row)) ?? 0, after.silenced_until));
          if (verb === 'let_slip') slipped.add(`${subjectKey(row)}:${row.fact}`);
          if (verb === 'done') closed.add(row.subject_id);
          lastLine = out.journal?.id ?? lastLine;
          bumpRevision(db);
          break;
        }
        case 'switch': {
          const on = profileValues(db).nudge.enabled;
          writeProfile(db, { values: { 'nudge.enabled': !on } }, { now });
          L.tally(on ? 'switched off' : 'switched on');
          bumpRevision(db);
          break;
        }
        case 'reopen': {
          const copy = reuseStatements(new Database(db.serialize()));
          copy.pragma('foreign_keys = ON');
          db.close();
          db = copy;
          restarted = true;
          // Closed between a pass and the next tick, opened when something is due.
          now = nextDue(db, now) ?? now + 5 * MIN;
          break;
        }
        case 'phone': {
          // The phone reports what the list says (7b E8), now and then with one id it no longer holds.
          const ids = pendingNudges(db, now, deps).nudges.map((x) => x.id);
          const stale = db.prepare("SELECT id FROM nudges WHERE status NOT IN ('pending', 'held') LIMIT 1").get()?.id;
          const asked = stale && rnd() < 0.5 ? [...ids, stale] : ids;
          const reply = reportAlarms(db, now, { device: 'phone0001', ids: asked });
          reported = { asked, reply, waiting: new Set(db.prepare("SELECT id FROM nudges WHERE status IN ('pending', 'held')").all().map((r) => r.id)) };
          L.tally('the phone reported');
          break;
        }
        case 'project_pause': case 'project_activate': {
          // As PATCH /api/projects/:id: one act, replanned (undone by 'undo'); an activation over the limit is forced.
          const p = pick(db.prepare('SELECT * FROM projects WHERE status = ?').all(op === 'project_pause' ? 'active' : 'paused'));
          if (!p) break;
          const ids = () => new Set(planInput(db, now, deps).tasks.map((t) => t.id));
          const before = ids();
          const out = changeProject(db, now, deps, p.id, op === 'project_pause' ? { status: 'paused' } : { status: 'active', force: true }, { actor: 'user' });
          lastLine = out.journal?.id ?? lastLine;
          bumpRevision(db);
          if (op === 'project_pause') {
            const after = ids();
            left = [...before].filter((id) => !after.has(id));
            L.tally('a project paused');
            if (left.length) L.tally('a pause with a task leaving the input');
          } else L.tally('a project activated');
          break;
        }
        case 'undo': {
          if (!lastLine) break;
          try {
            const line = db.prepare('SELECT verb, reason FROM journal WHERE id = ?').get(lastLine);
            undo(db, lastLine, now, deps);
            if (line?.verb === 'event.update') L.tally('event move undone');
            if (line?.verb === 'nudge.let_slip') {
              // Taken back: that date speaks again.
              const r = db.prepare('SELECT * FROM nudges WHERE id = ?').get(JSON.parse(line.reason).nudge_id);
              slipped.delete(`${subjectKey(r)}:${r.fact}`);
              answered.delete(r.id);
              L.tally('let slip undone');
            }
          } catch (e) {
            if (!e.code) throw e;
          }
          lastLine = null;
          bumpRevision(db);
          break;
        }
        default: throw new Error(op);
      }
    } catch (e) {
      L.check('no step throws', `${label} ${op}`, () => { throw e; });
      continue;
    }

    // The tick: a pass when one is owed.
    const off = !profileValues(db).nudge.enabled;
    const beforeRows = new Map(rowsOf(db).map((r) => [r.id, r]));
    const deliveries = db.prepare('SELECT COUNT(*) AS n FROM nudge_deliveries').get().n;
    const dueBefore = [...beforeRows.values()].filter((r) => r.status === 'pending' && r.due_at <= now && r.expires_at > now);
    db.exec('DELETE FROM probe_writes');
    const owed = passOwed(db, now);
    const out = owed ? pass(db, now, deps) : { said: [] };
    const writes = db.prepare('SELECT tbl, op FROM probe_writes').all();
    const total = db.prepare('SELECT total_changes() AS n').get().n;
    const again = owed ? pass(db, now, deps) : { said: [] };
    const after = rowsOf(db);
    const byId = new Map(after.map((r) => [r.id, r]));
    const said = out.said.map((x) => byId.get(x.id));
    for (const r of said.filter((x) => !x.quiet)) {
      log.push({ at: now, level: r.level, kind: r.kind, subject: subjectKey(r), fact: r.fact });
      L.tally(`said aloud: ${r.kind}`);
    }
    if (said.some((x) => x.quiet && x.level > 0)) L.tally('said quietly by the budget');
    if (restarted && dueBefore.length) L.tally('restarts with a row due');
    const tasks = openTasks(db);
    const session = sessionsForPlan(db, now).session;
    const profile = profileValues(db);
    const day = daySpan(dayOf(now, profile.rollover), profile.rollover);

    L.check('N25 a phone\'s alarm is armed only for what waits and was not given to Home Assistant, and no Home Assistant row is made beside one', label, () => {
      if (reported) {
        const armed = db.prepare("SELECT nudge_id FROM nudge_deliveries WHERE channel = 'phone:phone0001'").all().map((r) => r.nudge_id);
        for (const id of armed) assert.ok(reported.waiting.has(id) && reported.asked.includes(id), `${label}: ${id} armed though it was not waiting or not reported`);
        for (const id of reported.asked) assert.equal(reported.waiting.has(id), !reported.reply.drop.includes(id), `${label}: ${id} ${reported.waiting.has(id) ? 'waiting and dropped' : 'not waiting and kept'}`);
      }
      const both = db.prepare("SELECT p.nudge_id FROM nudge_deliveries p JOIN nudge_deliveries h ON h.nudge_id = p.nudge_id AND h.channel = 'home_assistant' WHERE p.channel LIKE 'phone:%' AND p.status = 'armed'").all();
      assert.deepEqual(both, [], `${label}: rung by both`);
      if (!reported) return NOT_JUDGED;
    });
    L.check('PJ11 nothing new speaks: every row is of a known kind and names no project or note; a pass after a pause leaves nothing waiting about a task that left the input', label, () => {
      for (const r of after) {
        assert.ok(KINDS.includes(r.kind), `${label}: ${r.kind}`);
        assert.ok(!['project', 'checkpoint'].includes(r.subject_type), `${label}: ${r.key} about a ${r.subject_type}`);
        assert.doesNotMatch(JSON.stringify(r.reason), /project|checkpoint|"p[12]"/, `${label}: ${r.key} reason`);
      }
      if (!left?.length) return NOT_JUDGED;
      assert.ok(owed, `${label}: no pass owed after a pause`);
      const gone = new Set(left);
      for (const r of after.filter((x) => (x.status === 'pending' || x.status === 'held') && x.subject_type === 'task')) {
        assert.ok(!gone.has(r.subject_id), `${label}: ${r.key} waits about ${r.subject_id}, which left the input`);
      }
    });
    L.check('N24 what waits moves a number: when neither the revision nor waiting moved, what waits reads as it did, but for what the clock ran out', label, () => {
      const numbers = { revision: revision(db), waiting: waitingOf(db) };
      const last = read;
      read = { ...numbers, at: now, list: readList(now) };
      if (!last || last.revision !== numbers.revision || last.waiting !== numbers.waiting) return NOT_JUDGED;
      const live = (list) => list.filter((x) => x.expires_at > now);
      // Each id whose alarm (or presence) differs, named with its row as it is now.
      const alarms = (list) => new Map(live(list).map((x) => [x.id, JSON.stringify(x.alarm)]));
      const was = alarms(last.list);
      const is = alarms(readList(last.at));
      const diff = [...new Set([...was.keys(), ...is.keys()])].filter((id) => was.get(id) !== is.get(id))
        .map((id) => `${id} after ${op}: ${was.get(id)} → ${is.get(id)} ${JSON.stringify(db.prepare('SELECT kind, status, why, due_at, held_until, expires_at FROM nudges WHERE id = ?').get(id))}`);
      assert.deepEqual(diff, [], `${label}: read at ${last.at}, neither number moved: ${diff.join(' | ')}`);
    });
    L.check('N8 what was said is cleared once it is no longer true, however long ago; then nothing is owed a minute later', label, () => {
      if (off || !owed) return NOT_JUDGED;
      const wanted = new Set(wantedAt(db, now, deps).wanted.map((w) => w.key));
      for (const r of after.filter((x) => x.status === 'sent')) {
        assert.ok(r.expires_at > now, `${label}: ${r.key} said and left open past its time`);
        assert.ok(wanted.has(r.key), `${label}: ${r.key} said and left open when no longer wanted`);
      }
      const soon = now + MIN;
      const changes = after.some((r) => (r.status === 'pending' && r.due_at <= soon) || (r.status === 'held' && r.held_until != null && r.held_until <= soon)
        || (['pending', 'held', 'sent'].includes(r.status) && r.expires_at <= soon));
      if (!changes) assert.equal(passOwed(db, soon), false, `${label}: a pass is owed a minute later with nothing changed`);
    });
    L.check('N3 a last call is said at its time: once due, it waits for nothing but the night', label, () => {
      if (off || !owed) return NOT_JUDGED;
      const due = after.filter((r) => r.kind === 'last_call' && (r.status === 'pending' || r.status === 'held') && r.due_at <= now && now < r.expires_at);
      for (const r of due) assert.ok(r.status === 'held' && r.why === 'night', `${label}: ${r.key} due and ${r.status} (${r.why})`);
    });
    L.check('N8 a fact that comes back speaks: no key wanted is left withdrawn as gone or off', label, () => {
      if (off || !owed || !getKv(db, 'nudges_armed_at')) return NOT_JUDGED;
      const byKey = new Map(after.map((r) => [r.key, r]));
      for (const w of wantedAt(db, now, deps).wanted) {
        const r = byKey.get(w.key);
        if (!r) {
          assert.ok(w.subject && slipped.has(`${w.subject.type}:${w.subject.id}:${w.fact}`), `${label}: ${w.key} wanted and never made`);
          continue;
        }
        // A date let slip since is not spoken of again (N6), a row that was waiting then included.
        const slip = w.subject && slipped.has(`${w.subject.type}:${w.subject.id}:${w.fact}`);
        assert.ok(slip || !(r.status === 'withdrawn' && (r.why === 'gone' || r.why === 'off')), `${label}: ${w.key} wanted and left withdrawn (${r.why})`);
      }
    });
    L.check('N14 a pass writes only nudges, nudge_deliveries and kv; the first says nothing', label, () => {
      assert.deepEqual(writes, [], `${label}: a pass wrote ${JSON.stringify(writes.slice(0, 3))}`);
      if (first) assert.deepEqual(out.said, [], `${label}: the first pass said something`);
    });
    L.check('N5 once: a pass twice at one instant writes nothing the second time and says nothing', label, () => {
      assert.deepEqual(again.said, [], `${label}: said twice`);
      assert.equal(db.prepare('SELECT total_changes() AS n').get().n - total, 0, `${label}: the second pass wrote`);
      for (const r of said) assert.ok(!beforeRows.get(r.id)?.sent_at, `${label}: ${r.key} said twice`);
    });
    L.check('N11 off means off: no row created, held or said and no delivery written while the switch is off', label, () => {
      if (!off) return NOT_JUDGED;
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nudge_deliveries').get().n, deliveries, `${label}: a delivery while off`);
      assert.deepEqual(after.filter((r) => r.status === 'pending' || r.status === 'held').map((r) => r.key), [], `${label}: rows wait while off`);
      assert.ok(after.every((r) => beforeRows.has(r.id)), `${label}: a row made while off`);
    });
    L.check('N15 a restart neither loses nor repeats: every row due is judged at the first pass after', label, () => {
      if (!restarted) return NOT_JUDGED;
      assert.ok(owed || !dueBefore.length, `${label}: no pass owed after a restart with a row due`);
      // Judged: said, held, ended, or moved to a later time (a last call confirmed when its unconfirmed time came moves to its own: review E9); never left due.
      for (const r of dueBefore) assert.ok(!(byId.get(r.id)?.status === 'pending' && byId.get(r.id).due_at <= now), `${label}: ${r.key} still pending after the restart`);
    });
    if (!said.length) {
      L.check('N10 stops when resolved: nothing waits about a task closed, deleted or in a session', label, () => {
        for (const r of after.filter((x) => (x.status === 'pending' || x.status === 'held') && x.subject_type === 'task')) {
          assert.ok(tasks.has(r.subject_id), `${label}: ${r.key} waits about a closed task`);
          assert.notEqual(session?.task_id, r.subject_id, `${label}: ${r.key} waits about the session's task`);
          assert.ok(!slipped.has(`${subjectKey(r)}:${r.fact}`), `${label}: ${r.key} waits about a date let slip`);
        }
      });
      first = false;
      continue;
    }
    const night = expandBusy(readDayModel(db), { sleep: profile.sleep }, now - DAY, now + DAY).some((x) => x.type === 'sleep' && x.start_ts <= now && now < x.end_ts);
    const timeOff = db.prepare('SELECT 1 FROM events WHERE title = ? AND start_ts <= ? AND end_ts > ?').get(TIME_OFF, now, now);
    const quiet = Number(getKv(db, 'nudges_quiet_until') ?? 0) > now;
    L.check('N1 the budget', label, () => {
      const gentle = log.filter((x) => x.level < 2);
      assert.ok(log.filter((x) => x.at > now - H).length <= 6, `${label}: more than six in the hour`);
      assert.ok(gentle.filter((x) => x.at > now - H).length <= 2, `${label}: more than two gentle in the hour`);
      assert.ok(gentle.filter((x) => x.at >= day.from && x.at < day.to).length <= 8, `${label}: more than eight gentle in the day`);
      assert.ok(said.filter((r) => !r.quiet && r.level < 2).length <= 1, `${label}: two gentle in a pass`);
      for (const r of said.filter((x) => !x.quiet && x.level < 2)) {
        const about = gentle.filter((x) => x.subject === subjectKey(r));
        assert.ok(about.filter((x) => x.at >= day.from && x.at < day.to).length <= 2, `${label}: more than two about ${subjectKey(r)} today`);
        assert.ok(about.filter((x) => x.at > now - 3 * H).length <= 1, `${label}: two about ${subjectKey(r)} within three hours`);
      }
    });
    L.check('N2 not while it cannot matter', label, () => {
      for (const r of said) {
        if (night) assert.ok(r.kind === 'leave' && r.level >= 2, `${label}: ${r.key} at night`);
        if (r.level < 2) assert.ok(!session && !timeOff && !quiet, `${label}: ${r.key} gentle in a session, time off or quiet`);
        if (r.level === 0) assert.equal(r.quiet, 1, `${label}: ${r.key} sounded at level 0`);
      }
    });
    L.check('N3 still possible: at delivery its time has not passed, its task is open and not the session\'s', label, () => {
      for (const r of said) {
        assert.ok(now < r.expires_at, `${label}: ${r.key} after its time`);
        if (r.subject_type !== 'task') continue;
        assert.ok(tasks.has(r.subject_id), `${label}: ${r.key} about a task done or gone`);
        assert.notEqual(session?.task_id, r.subject_id, `${label}: ${r.key} about the session's task`);
        const t = tasks.get(r.subject_id);
        if (t.deadline_ts != null) assert.ok(t.deadline_ts > now, `${label}: ${r.key} about a date passed`);
      }
    });
    L.check('N4 explained: known terms, and the words made again from the stored reason', label, () => {
      const titles = Object.fromEntries([...db.prepare('SELECT id, title FROM tasks').all(), ...db.prepare('SELECT id, title FROM events').all()].map((x) => [x.id, x.title]));
      for (const r of said) {
        assert.ok(r.reason.length && r.reason.every((t) => TERMS.includes(t.term)), `${label}: ${r.key} reason`);
        const w = nudgeWords(r.kind, r.reason, { now: r.due_at, titles, subject: { type: r.subject_type, id: r.subject_id }, estimated: Boolean(r.estimated) });
        assert.deepEqual([r.title, r.body, r.detail], [w.title, w.body, w.detail], `${label}: ${r.key} words`);
      }
    });
    L.check('N6 a dismissed nudge stays dismissed', label, () => {
      for (const r of said) {
        assert.ok(!answered.has(r.id), `${label}: ${r.key} said after its answer`);
        if (r.level < 3 && r.kind !== 'leave' && r.kind !== 'last_call') assert.ok(!((silenced.get(subjectKey(r)) ?? 0) > now), `${label}: ${r.key} said while silenced`);
        assert.ok(!slipped.has(`${subjectKey(r)}:${r.fact}`), `${label}: ${r.key} about a date let slip`);
      }
    });
    L.check('E9 a last call, confirmed or not, is never held by Not now or as not workable, nor by anything but the night', label, () => {
      const held = after.filter((r) => r.kind === 'last_call' && r.status === 'held');
      if (!after.some((r) => r.kind === 'last_call')) return NOT_JUDGED;
      for (const r of held) assert.equal(r.why, 'night', `${label}: ${r.key} (level ${r.level}) held by ${r.why}`);
      for (const r of after.filter((x) => x.kind === 'last_call' && x.status !== 'baseline')) assert.equal(r.level, r.estimated ? 2 : 3, `${label}: ${r.key} level ${r.level}, estimated ${r.estimated}`);
    });
    L.check('N8 obsolete means gone: what is said is about something still there', label, () => {
      for (const r of said.filter((x) => x.subject_type === 'event')) assert.ok(db.prepare('SELECT 1 FROM events WHERE id = ? AND start_ts = ?').get(r.subject_id, Number(r.fact)), `${label}: ${r.key} about an event gone or moved`);
      for (const r of said.filter((x) => x.kind === 'up_next')) {
        const start = r.reason.find((t) => t.term === 'planned_next').start_ts;
        assert.ok(db.prepare('SELECT 1 FROM schedule_blocks WHERE task_id = ? AND start_ts = ?').get(r.subject_id, start), `${label}: ${r.key} about a block that moved`);
      }
    });
    L.check('N9 levels follow what is at stake', label, () => {
      for (const r of said.filter((x) => x.subject_type === 'task' && x.kind !== 'leave')) {
        const t = tasks.get(r.subject_id);
        if (t.deadline_ts == null) assert.equal(r.level, 0, `${label}: ${r.key} above 0 without a date`);
        else if (t.deadline_kind !== 'hard') assert.ok(r.level <= 1, `${label}: ${r.key} above 1 on a soft date`);
        if (r.level === 3) assert.ok(r.kind === 'at_risk' || r.kind === 'last_call', `${label}: ${r.key} at 3`);
        // A last call: 3 when the planner confirmed it, 2 with "about" when not (review E9).
        if (r.kind === 'last_call') assert.equal(r.level, r.estimated ? 2 : 3, `${label}: ${r.key} a last call at ${r.level}, estimated ${r.estimated}`);
      }
    });
    first = false;
  }
  db.close();
}

test('the walk is not trivial', (t) => {
  t.diagnostic(['said aloud: leave', 'said aloud: up_next', 'said aloud: start', 'said aloud: last_call', 'said aloud: at_risk', 'said quietly by the budget', 'answered ack', 'answered not_now', 'answered let_slip', 'answered start', 'answered done', 'switched off', 'switched on', 'restarts with a row due', 'event moved back', 'event move undone', 'a day or more passed', 'let slip undone', 'a project paused', 'a project activated', 'a pause with a task leaving the input'].map((x) => `${x}: ${L.count(x)}`).join(', '));
  for (const name of ['said aloud: leave', 'said aloud: up_next', 'said aloud: at_risk', 'answered not_now', 'answered let_slip', 'answered start', 'answered done', 'switched off', 'switched on', 'restarts with a row due', 'event moved back', 'event move undone', 'a day or more passed', 'a project paused', 'a project activated', 'a pause with a task leaving the input']) {
    assert.ok(L.count(name) >= 3, `${name}: ${L.count(name)}`);
  }
});

// Each rule of this walk (the 7b rules among them) is judged on the same cases as when recorded
// (test/unit/fixtures/plan-rule-counts.json): a change that makes a rule judge less fails here.
// Recorded for the default walk only; UPDATE_RULE_COUNTS=1 records it (one file at a time).
test('every rule is judged on the cases it was judged on before', (t) => {
  if (process.env.NUDGE_SEEDS) return t.skip('a walk of other than the default seeds is not recorded');
  checkRuleCounts('nudge-service', L, []);
});
