process.env.TZ = 'UTC';
// Corpus (Phase 14, R1): the day's deletes over seeded databases with rows of every kind at ages
// from 0 to 400 days. Each property is stated so it can fail and judged against the database as it
// was before the job (RT1 to RT6). One in-memory database per seed, closed before the next; one
// statement per SQL text per database (statements.js). RT6's copy is SQLite's own image of the
// database (db.serialize()), not B1's copy (backup.js): the real path, a daily copy written to a
// file before the job's deletes and put back by the restore command, is the restore drill's step 7
// (test/component/restore-drill.test.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { upgrade } from '../../src/migrations/index.js';
import { keepWithinBounds, KEEPS, FLOOR_DAYS, FLOOR_PLANS } from '../../src/retention.js';
import { readTriggers } from '../../src/triggers.js';
import { IMAGES_KEPT_MS, ENTRIES_KEPT } from '../../src/journal.js';
import { reuseStatements } from '../support/statements.js';
import { seeded } from '../support/plan-corpus.js';

const SEEDS = 200;
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const NOW = Date.UTC(2030, 2, 4, 9);
const FLOOR = NOW - FLOOR_DAYS * DAY;
const VERBS = ['task.update', 'task.create', 'block.pin', 'day.reset', 'capture.sort', 'event.update'];
const NUDGE_KINDS = ['start', 'last_call', 'at_risk', 'leave', 'message'];
const STATUSES = ['sent', 'answered', 'expired', 'withdrawn', 'pending', 'held'];

/** Tables whose rows no clock may delete: KEEPS' "never by a clock" entry. */
const OWNERS = KEEPS.find((k) => [k.by].flat().includes('never by a clock')).tables;

const digest = (db, table) => {
  const h = createHash('sha256');
  for (const r of db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()) h.update(JSON.stringify(r));
  return h.digest('hex');
};
const ids = (db, sql, ...args) => new Set(db.prepare(sql).all(...args).map((r) => r.id));

/** A database filled by `seed`: every kind of row at ages 0 to 400 days; one seed in five over the journal's cap. */
function world(seed) {
  const rnd = seeded(seed);
  const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const pick = (list) => list[int(0, list.length - 1)];
  const age = () => (rnd() < 0.5 ? int(0, 40) : int(0, 400)) * DAY + int(0, DAY - 1);
  const db = reuseStatements(new Database(':memory:'));
  db.pragma('foreign_keys = ON');
  upgrade(db);
  // One seed in five holds more lines than the journal's cap.
  const over = seed % 5 === 0;
  db.transaction(() => {
    const tasks = int(3, 12);
    for (let i = 0; i < tasks; i++) db.prepare('INSERT INTO tasks (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(`t${i}`, `Task ${i}`, NOW - age(), NOW);
    db.prepare("INSERT INTO projects (id, name, status, created_at) VALUES ('p1', 'Garden', 'active', ?)").run(NOW - age());
    db.prepare("INSERT INTO memories (id, text, created_at, updated_at) VALUES ('m1', 'The van needs fuel', ?, ?)").run(NOW - age(), NOW);
    for (let i = 0; i < int(1, 6); i++) {
      const at = NOW - age();
      db.prepare("INSERT INTO captures (id, text, source, status, attempts, bad_outputs, next_attempt_at, created_at, kind) VALUES (?, 'a thought', 'app', 'processed', 1, 0, 0, ?, 'capture')").run(`c${i}`, at);
    }
    // Sessions, some older than a year: kept whatever their age.
    for (let i = 0; i < int(2, 20); i++) {
      const at = NOW - age() - (i === 0 ? 380 * DAY : 0);
      db.prepare(`INSERT INTO focus_sessions (id, task_id, state, open, ended_how, started_at, planned_end, ended_at, active_ms, settled_at, created_at)
        VALUES (?, ?, 'ended', NULL, 'ended', ?, ?, ?, ?, ?, ?)`).run(`f${i}`, `t${int(0, tasks - 1)}`, at, at + 30 * MIN, at + 25 * MIN, 25 * MIN, at + 25 * MIN, at);
    }
    // The journal: one seed in five holds more lines than the cap, many of them between 7 and 28 days old.
    const lines = over ? ENTRIES_KEPT + int(200, 1500) : int(20, 400);
    const line = db.prepare(`INSERT INTO journal (id, ts, actor, kind, verb, summary, undoable, why_not, plan_before)
      VALUES (?, ?, 'user', 'action', ?, 'a change', ?, NULL, ?)`);
    const image = db.prepare("INSERT INTO journal_changes (entry_id, tbl, row_id, op, before, after) VALUES (?, 'tasks', 't0', 'update', '{}', '{}')");
    for (let i = 0; i < lines; i++) {
      const ts = over && rnd() < 0.8 ? NOW - int(0, 27 * DAY) : NOW - age();
      const recent = ts >= NOW - IMAGES_KEPT_MS;
      line.run(`j${i}`, ts, pick(VERBS), recent && rnd() < 0.7 ? 1 : 0, recent ? '{}' : null);
      if (recent || rnd() < 0.3) image.run(`j${i}`);
    }
    // What Flow said: rows whose time is around the floor, of every status. A fact names one dated
    // occurrence, so each row has its own; and pairs, a last call then its at-risk within three days
    // (what untold_give_ups and kept_blocks_cost read), at every age.
    const sayRow = db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, sent_at, created_at, updated_at)
      VALUES (?, ?, ?, 'task', ?, ?, 2, ?, ?, 'Flow', 'b', 'd', ?, ?, ?, ?, ?)`);
    const delivery = db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status, attempts, sent_at) VALUES (?, 'in_app', 'sent', 1, ?)");
    const say = (id, kind, subject, fact, expires, sent) => {
      sayRow.run(id, `k${id}`, kind, subject, fact, sent, expires,
        JSON.stringify(kind === 'last_call' ? [{ term: 'latest_start', at: expires, now: true, firm: rnd() < 0.5 }] : []), pick(STATUSES), sent, sent - DAY, sent);
      delivery.run(id, sent);
    };
    for (let i = 0; i < int(10, 80); i++) {
      const expires = NOW - (rnd() < 0.4 ? int(25 * DAY, 31 * DAY) : age());
      say(`n${i}`, pick(NUDGE_KINDS), `t${int(0, 3)}`, `f${i}`, expires, expires - int(0, 3 * DAY));
    }
    for (let i = 0; i < int(2, 10); i++) {
      const at = NOW - age();
      const subject = `t${int(0, 3)}`;
      say(`pair${i}c`, 'last_call', subject, `pair${i}`, at - int(0, 2 * DAY), at - int(1, 72) * 60 * MIN);
      say(`pair${i}r`, 'at_risk', subject, `pair${i}`, at, at);
    }
    for (let i = 0; i < int(15, 30); i++) {
      db.prepare("INSERT INTO plans (id, created_at, reason, summary, duration_ms) VALUES (?, ?, 'tick', '{\"moved_minutes\":0,\"issues\":[]}', ?)").run(`pl${i}`, NOW - i * 3 * DAY, int(1, 300));
    }
    db.prepare("INSERT INTO signals (key, value, since, observed_at, received_at, expires_at, source, changed, doubted) VALUES ('presence.home', 'home', ?, ?, ?, ?, 'session', 0, 0)").run(NOW - 9 * DAY, NOW - 9 * DAY, NOW - 9 * DAY, NOW - 8 * DAY);
  })();
  return { db, over };
}

const floorRows = (db) => ({
  nudges: ids(db, 'SELECT id FROM nudges WHERE expires_at >= ? OR created_at >= ?', FLOOR, FLOOR),
  journal: ids(db, 'SELECT id FROM journal WHERE ts >= ?', FLOOR),
  focus_sessions: ids(db, 'SELECT id FROM focus_sessions'),
  plans: ids(db, `SELECT id FROM plans ORDER BY created_at DESC LIMIT ${FLOOR_PLANS}`),
});
const undoable = (db) => db.prepare(`SELECT j.id, (SELECT json_group_array(json_array(c.seq, c.before, c.after)) FROM journal_changes c WHERE c.entry_id = j.id) AS images
  FROM journal j WHERE j.undoable = 1 AND j.ts >= ? ORDER BY j.id`).all(NOW - IMAGES_KEPT_MS);
const counts = (db) => Object.fromEntries(['journal', 'journal_changes', 'nudges', 'nudge_deliveries', 'plans', 'focus_sessions'].map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));
/**
 * Under the run that added this file (in parentheses); a corpus that thins below these proves less.
 * journal (39,859), images (63,489), nudges (966) deleted; seeds over the cap (40); seeds keeping a
 * session older than a year (200).
 */
const FLOORS = { journal: 35000, images: 55000, nudges: 800, over: 40, oldSession: 200 };
const readings = (db) => readTriggers(db, NOW, { preferredFocusMinutes: 50 });

test(`the day's deletes over the corpus (seeds 1 to ${SEEDS}): the floor, the readings, the owner's rows, undo, a second run, and the copy`, () => {
  const broken = { RT1: [], RT2: [], RT3: [], RT4: [], RT5: [], RT6: [] };
  const tally = { journal: 0, images: 0, nudges: 0, over: 0, oldSession: 0 };
  for (let seed = 1; seed <= SEEDS; seed++) {
    const { db, over } = world(seed);
    try {
      const before = { floor: floorRows(db), readings: readings(db), owners: Object.fromEntries(OWNERS.map((t) => [t, digest(db, t)])), undo: undoable(db) };
      // RT6 on one seed in ten: a copy of the whole database taken before (SQLite's own image of it).
      const copy = seed % 10 === 1 ? db.serialize() : null;
      const allBefore = { journal: ids(db, 'SELECT id FROM journal'), nudges: ids(db, 'SELECT id FROM nudges') };
      const out = keepWithinBounds(db, NOW);
      tally.journal += out.journal.entries;
      tally.images += out.journal.images;
      tally.nudges += out.nudges;
      if (over) tally.over += 1;
      if (db.prepare('SELECT 1 FROM focus_sessions WHERE created_at < ?').get(NOW - 365 * DAY)) tally.oldSession += 1;

      const after = floorRows(db);
      for (const [table, rows] of Object.entries(before.floor)) {
        const lost = [...rows].filter((id) => !after[table].has(id));
        if (lost.length) broken.RT1.push(`seed ${seed}: ${lost.length} ${table} rows inside the floor deleted`);
      }
      try {
        assert.deepEqual(readings(db), before.readings);
      } catch {
        broken.RT2.push(`seed ${seed}: a reading changed`);
      }
      for (const t of OWNERS) if (digest(db, t) !== before.owners[t]) broken.RT3.push(`seed ${seed}: ${t} changed`);
      try {
        assert.deepEqual(undoable(db), before.undo);
      } catch {
        broken.RT4.push(`seed ${seed}: an undo offered before is not offered whole after`);
      }
      const once = counts(db);
      keepWithinBounds(db, NOW);
      try {
        assert.deepEqual(counts(db), once);
      } catch {
        broken.RT5.push(`seed ${seed}: a second run deleted`);
      }
      if (copy) {
        const back = new Database(copy, { readonly: true });
        try {
          for (const table of ['journal', 'nudges']) {
            const gone = [...allBefore[table]].filter((id) => !db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id));
            const kept = gone.filter((id) => back.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id)).length;
            if (kept !== gone.length) broken.RT6.push(`seed ${seed}: ${gone.length - kept} ${table} rows deleted that the copy does not hold`);
          }
        } finally {
          back.close();
        }
      }
    } finally {
      db.close();
    }
  }
  const said = Object.entries(broken).filter(([, list]) => list.length).map(([rule, list]) => `${rule}: ${list.length} of ${SEEDS} break it (${list.slice(0, 3).join('; ')})`);
  assert.deepEqual(said, []);
  // The corpus is not trivial: each rule deletes, some seeds run over the cap, and some keep a session older than a year.
  console.log(`retention corpus: ${JSON.stringify(tally)}`);
  assert.ok(tally.journal >= FLOORS.journal && tally.images >= FLOORS.images && tally.nudges >= FLOORS.nudges, JSON.stringify(tally));
  assert.ok(tally.over >= FLOORS.over && tally.oldSession >= FLOORS.oldSession, JSON.stringify(tally));
});
