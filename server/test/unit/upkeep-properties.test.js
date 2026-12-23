process.env.TZ = 'UTC';
// Unit: what is kept up at home and a tired day, as a service (docs/superpowers/plans/2026-12-18-phase-10.md,
// Task 9). For seeds 1 to SEEDS, STEPS steps each, on a database in memory, by the real say(), stores,
// scheduler, undo and nudge pass: items added (one, or the starter list), changed, paused, resumed and
// deleted; done by the route and by sentences of each form, named whole, in part, of two items, of none,
// with a verb off the list, dated hours and days back; a task made with an item's name; the clock moved
// by hours and across the rollover; low said, tapped and ended; "I need a break"; "what needs doing at
// home"; "I want something easy"; the budget changed; the journal's undo of the newest line; "undo that";
// a pass of the nudges. UP1 to UP9, UP14, EN4, EN5 and EN8 are judged through the ledger, each by the
// test's own reading of the contract (its own days, states, order and session; its own reading of which
// item a sentence names), never by the code under test. A failure names the seed and the step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { reuseStatements } from '../support/statements.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { say } from '../../src/say.js';
import { undo, UndoError } from '../../src/undo.js';
import { readToday, readObligations, explainRecommendation, readEasy } from '../../src/today.js';
import { takeTime } from '../../src/time-off.js';
import { readUpkeep, addItems, changeItem, deleteItem, markDone } from '../../src/upkeep-store.js';
import { readEnergy, setEnergy } from '../../src/energy-store.js';
import { pass, wantedAt } from '../../src/nudge-store.js';
import { KINDS } from '../../src/nudges.js';
import { STARTER } from '../../src/upkeep.js';
import { seeded, checkRuleCounts } from '../support/plan-corpus.js';
import { ledger } from '../support/ledger.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 7 January 2030, 00:00 UTC. */
const MONDAY = Date.UTC(2030, 0, 7);
const SEEDS = Number(process.env.UPKEEP_SEEDS ?? 20);
const STEPS = 80;
const ROLLOVER = 240;
const L = ledger();
const TALLIES = ['done by route', 'done by sentence', 'two items', 'off the list', 'in part', 'names nothing', 'task won', 'dated back', 'second done', 'past readings',
  'longer than budget', 'rollovers', 'lows said', 'low ended by the rollover', 'low ended by a sentence', 'undos', 'readings', 'short of free time', 'chore over a task', 'task in part', 'ticks judged for the past line', 'resumes'];
const NAMES = ['Kitchen', 'Kitchen floor', 'Laundry', 'Dishes', 'Bathroom', 'Vacuuming', 'Trash', 'Tidying', 'Deep clean', 'Bedroom', 'Windows', 'Plants', 'Fridge', 'Garden path', 'Appliance care'];
const VERBS = ['did', 'cleaned', 'cleaned up', 'tidied', 'washed', 'vacuumed', 'mopped', 'swept', 'dusted', 'wiped', 'scrubbed', 'emptied', 'took out', 'sorted', 'cleared', 'watered'];
const OFF_LIST = ['painted', 'hated', 'looked at', 'thought about', 'bought'];
const SMALL = new Set(['the', 'a', 'an', 'my']);

// ---------- the test's own reading of the contract ----------

/** The owner's day of `t` (UTC here, the rollover at 04:00), as a day number. */
const dayOf = (t) => Math.floor((t - ROLLOVER * MIN) / DAY);
const words = (name) => name.toLowerCase().replace(/['’]/g, '').split(/[^a-z0-9]+/).filter((w) => w && !SMALL.has(w)).join(' ');
/** Where an item stands on day `today`, read from its row. */
function stateHere(x, today) {
  const done = x.last_done_at === null ? null : dayOf(x.last_done_at);
  // Counted from created_at (made, resumed or first due): the later of that day less every_days and the day done.
  const base = Math.max(done ?? -Infinity, dayOf(x.created_at) - x.every_days);
  const since = today - base;
  const state = x.paused ? 'paused' : done === today ? 'done_today' : since < x.every_days ? 'fresh' : since < x.max_days ? 'due' : 'over';
  return { ...x, state, since, due: base + x.every_days };
}
/** The session the contract describes, from the rows, by the test's own order. */
function sessionHere(rows, today, budget) {
  const all = rows.map((x) => stateHere(x, today));
  const doneMinutes = all.filter((x) => x.state === 'done_today').reduce((s, x) => s + x.minutes, 0);
  // An item longer than the budget takes nothing off the room (review M3).
  const room = Math.max(0, budget - all.filter((x) => x.state === 'done_today' && x.minutes <= budget).reduce((s, x) => s + x.minutes, 0));
  const owing = all.filter((x) => x.state === 'due' || x.state === 'over').sort((a, b) => (a.state === 'over' ? 0 : 1) - (b.state === 'over' ? 0 : 1)
    || b.since * a.every_days - a.since * b.every_days || b.since - a.since || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.id < b.id ? -1 : 1));
  const session = [];
  let used = 0;
  for (const x of owing) {
    if (x.minutes > budget) continue;
    if (used + x.minutes > room) break;
    session.push(x);
    used += x.minutes;
  }
  const ids = new Set(session.map((x) => x.id));
  return { all, room, doneMinutes, session, used, past: owing.filter((x) => x.state === 'over' && !ids.has(x.id)), more: owing.filter((x) => x.state === 'due' && !ids.has(x.id)).length };
}

async function walk(seed) {
  const rnd = seeded(77000 + seed * 31);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  let n = 0;
  const uid = () => `u${seed}x${++n}`;
  let now = MONDAY + int(0, 4) * DAY + int(7, 20) * H + int(0, 3) * 15 * MIN;
  const db = reuseStatements(new Database(':memory:'));
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  const week = (start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: !['sat', 'sun'].includes(d), start, end }]));
  const planDeps = { getSettings: () => ({ horizonDays: 5 }), refreshSeries: () => 0, makeId: uid, emit: () => {} };
  applyHours(db, 'work', week('09:00', '17:00'), { now: 0, makeId: uid });
  applyHours(db, 'personal', Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: true, start: '18:00', end: '22:00' }])), { now: 0, makeId: uid });
  const who = { actor: 'user' };
  const insertTask = (title, fields = {}) => db.prepare(`INSERT INTO tasks (id, title, duration_minutes, min_chunk_minutes, category, context, created_at, updated_at, version)
    VALUES (?, ?, ?, 15, ?, ?, ?, ?, 1)`).run(uid(), title, fields.minutes ?? pick([15, 30, 60, 120]), fields.category ?? pick(['work', 'personal']), fields.context ?? pick([null, 'admin', 'household', 'work_computer']), now, now);
  for (const title of ['Report', 'Pay the invoice', 'Water the plants', 'Read the contract']) insertTask(title);
  replan(db, 'test', now, planDeps, { inputsChanged: true });
  const deps = {
    makeId: uid, now: () => now, interpret: async () => {},
    today: (at) => readToday(db, at, planDeps), obligations: (at) => readObligations(db, at, planDeps), explain: (at) => explainRecommendation(db, at, planDeps),
    take: (at, query, w) => takeTime(db, at, planDeps, query, w), undo: (id, at, w) => undo(db, id, at, { ...planDeps, ...w }),
    upkeepDone: (at, ids, options, w) => markDone(db, at, ids, { ...options, older: 'skip' }, w, { makeId: uid }), upkeep: (at) => readUpkeep(db, at),
    energy: (at) => readEnergy(db, at), setEnergy: (at, level, w) => setEnergy(db, at, level, w, { makeId: uid }), easy: (at) => readEasy(db, at, planDeps),
  };
  const items = () => db.prepare('SELECT * FROM upkeep_items ORDER BY id').all();
  const energyRows = () => db.prepare('SELECT * FROM day_energy ORDER BY day').all();
  const lastLine = () => db.prepare('SELECT COALESCE(MAX(rowid), 0) AS n FROM journal').get().n;
  const linesAfter = (rowid) => db.prepare("SELECT * FROM journal WHERE kind = 'action' AND rowid > ? ORDER BY rowid").all(rowid);
  const plan = () => JSON.stringify([db.prepare('SELECT id FROM plans ORDER BY rowid DESC LIMIT 1').get(), db.prepare('SELECT * FROM schedule_blocks ORDER BY id').all()]);
  const budget = () => db.prepare("SELECT value FROM profile WHERE key = 'upkeep.minutes'").get()?.value ?? 25;
  const openTasks = () => db.prepare("SELECT title FROM tasks WHERE status IN ('todo', 'in_progress')").all();
  /** The newest act of this walk: its line and the rows it changed, before it. */
  let act = null;

  /** UP1, UP2, UP3 on what Today says now; and M3. */
  function reading(label) {
    const rows = items();
    const got = readUpkeep(db, now);
    const own = sessionHere(rows, dayOf(now), Number(budget()));
    L.tally('readings');
    if (own.past.length) L.tally('past readings');
    if (own.all.some((x) => x.state !== 'paused' && x.minutes > Number(budget()))) L.tally('longer than budget');
    if (!rows.length) return L.check('UP1 within the budget', label, () => assert.equal(got, null));
    const free = readToday(db, now, planDeps).freedom.open_minutes_today;
    if (free < got.session_minutes) L.tally('short of free time');
    L.check('UP1 within the budget', label, () => {
      assert.ok(got.session_minutes <= own.room, `${got.session_minutes} > ${own.room}`);
      const byId = new Map(own.all.map((x) => [x.id, x]));
      for (const s of got.session) {
        const x = byId.get(s.id);
        assert.ok(['due', 'over'].includes(x.state), `${x.name} is ${x.state}`);
        assert.ok(x.minutes <= Number(budget()), `${x.name} is longer than the budget`);
      }
    });
    L.check('UP2 most due first', label, () => {
      assert.deepEqual(got.session.map((x) => x.id), own.session.map((x) => x.id));
      assert.equal(got.more_due, own.more);
    });
    L.check('UP3 past the gap is never hidden', label, () => {
      const shown = new Set([...got.session, ...got.past].map((x) => x.id));
      for (const x of own.all.filter((y) => y.state === 'over')) assert.ok(shown.has(x.id), `${x.name} is over and not said`);
    });
    return undefined;
  }

  /**
   * UP16 (review M3): a tick of items each of the session, or longer than the budget, never lengthens
   * "past its longest gap", and no item of the session before is said as past after. (A tick of one
   * outside the session that fits the budget takes its minutes off the room: not judged here.)
   */
  function pastKept(label, xs, before, after) {
    if (!xs.length || !xs.every((x) => before.session.some((y) => y.id === x.id) || x.minutes > Number(budget()))) return;
    L.tally('ticks judged for the past line');
    L.check('UP16 a tick never lengthens the past line', label, () => {
      const was = new Set(before.past.map((y) => y.id));
      for (const y of after.past) assert.ok(was.has(y.id), `${y.name} became past`);
      for (const y of before.session) assert.ok(!after.past.some((z) => z.id === y.id), `${y.name} left the session for the past line`);
    });
  }

  /** EN5 and EN8 after every step. */
  function energyRules(label, from) {
    L.check('EN5 low ends with the owner\'s day, by itself', label, () => {
      const rows = energyRows();
      const today = new Date((dayOf(now)) * DAY).toISOString().slice(0, 10);
      assert.equal(readEnergy(db, now).low, rows.some((r) => r.day === today));
    });
    L.check('EN8 only the owner says how the day feels', label, () => {
      for (const l of linesAfter(from).filter((x) => x.verb === 'energy.set')) assert.ok(l.actor === 'user' || (l.actor.startsWith('integration:') && l.capture_id), l.actor);
    });
  }

  /** UP6 and UP8 around a write of this phase: one line, the owner's, no plan; the act remembered for its undo. */
  function written(label, fn, { verbs }) {
    const before = { items: items(), energy: energyRows(), plan: plan(), line: lastLine() };
    const value = fn();
    const lines = linesAfter(before.line).filter((l) => verbs.some((v) => l.verb.startsWith(v)));
    const changed = JSON.stringify([items(), energyRows()]) !== JSON.stringify([before.items, before.energy]);
    L.check('UP6 one act, the owner\'s, back whole', label, () => {
      assert.equal(lines.length, changed ? 1 : 0, `${lines.length} lines for ${changed ? 'a' : 'no'} change`);
      for (const l of lines) assert.equal(l.actor, 'user');
    });
    L.check('UP8 the plan is untouched', label, () => assert.equal(plan(), before.plan));
    if (lines.length) act = { id: lines[0].id, items: before.items, energy: before.energy, plan: before.plan };
    return value;
  }

  /** One sentence said through say(), as the owner. */
  const sayIt = (text, extra = {}) => say(db, { text, source: 'voice', ...extra }, undefined, { kind: 'session' }, deps);

  /** A chore said: judged by UP9 (by the test's own naming), UP4, UP5, UP14. */
  async function chore(label, parts, { form, capturedAt = null }) {
    const sentence = form === 'A'
      ? `I ${parts.map((p, i) => `${i && rnd() < 0.5 ? 'I ' : ''}${i && rnd() < 0.5 ? '' : `${p.verb} `}the ${p.name}`).join(' and ')}`
      : form === 'B' ? `The ${parts.map((p) => p.name).join(' and the ')} ${parts.length > 1 ? 'are' : 'is'} ${pick(['clean', 'done', 'tidy', 'finished'])}`
        : `${pick(['I finished', 'Mark'])} the ${parts.map((p) => p.name).join(' and the ')}${form === 'C' && rnd() < 0.5 ? '' : ''}`;
    const said = form === 'C' && sentence.startsWith('Mark') ? `${sentence} as done` : sentence;
    const rows = items();
    const tasks = openTasks().map((t) => words(t.title));
    // The test's own reading: each part names the items not paused whose words are its words.
    const named = parts.map((p) => rows.filter((x) => !x.paused && words(x.name) === words(p.name)));
    // A task's title holds a name in part when the name's words are a run of its words; whole when they
    // are all of them, or two or more of them in a run (naming.js, as the contract states it).
    const run = (t, w) => ` ${t} `.includes(` ${w} `);
    const wholeIn = (w) => tasks.some((t) => t === w || (w.includes(' ') && run(t, w)));
    const inPart = (w) => tasks.some((t) => run(t, w));
    // The task forms ("I finished …", "Mark … as done", "… is done"): a task named whole by the one name
    // said wins; a task that holds a name said in part keeps the sentence a thought (review M2). In form A
    // or B a chore is recorded whatever tasks exist (review M1).
    const taskForm = /^(?:I finished|Mark) /.test(said) || / is (?:done|finished)$/.test(said);
    const taskWon = taskForm && parts.length === 1 && wholeIn(words(parts[0].name));
    const taskInPart = taskForm && !taskWon && parts.some((p) => inPart(words(p.name)));
    const offList = parts.some((p) => p.off);
    const expected = !taskWon && !taskInPart && !offList && named.every((m) => m.length === 1);
    if (taskWon) L.tally('task won');
    if (taskInPart && !offList && named.every((m) => m.length === 1)) L.tally('task in part');
    if (!taskForm && parts.some((p) => inPart(words(p.name))) && expected) L.tally('chore over a task');
    if (offList) L.tally('off the list');
    if (named.some((m) => !m.length) && !taskWon) L.tally(parts.some((p) => p.partOf) ? 'in part' : 'names nothing');
    const today = dayOf(now);
    const ownBefore = sessionHere(rows, today, Number(budget()));
    const at = capturedAt ?? now;
    const before = { line: lastLine(), plan: plan() };
    const shownBefore = readUpkeep(db, now);
    const reply = await sayIt(said, capturedAt === null ? {} : { captured_at: capturedAt });
    const after = items();
    const changedIds = after.filter((x, i) => JSON.stringify(x) !== JSON.stringify(rows[i])).map((x) => x.id);
    // The test's own reading of what is left to write: an item never done, or last done before `at` on another day.
    const fresh = expected ? [...new Set(named.map((m) => m[0].id))].filter((id) => {
      const x = rows.find((y) => y.id === id);
      return x.last_done_at === null || (at > x.last_done_at && dayOf(at) !== dayOf(x.last_done_at));
    }) : [];
    L.check('UP9 named whole, by a verb of the list, every part', label, () => {
      if (!expected) {
        assert.deepEqual(changedIds, [], `"${said}" changed ${changedIds}`);
        // A task won: the sentence is the task's command; else it is a thought.
        assert.equal(db.prepare('SELECT kind FROM captures WHERE id = ?').get(reply.body.capture.id).kind, taskWon ? 'command' : 'capture', `"${said}"`);
        return;
      }
      assert.deepEqual(changedIds.sort(), fresh.sort(), `"${said}"`);
    });
    if (!expected) return;
    L.tally('done by sentence');
    if (parts.length > 1) L.tally('two items');
    if (capturedAt !== null) L.tally('dated back');
    if (!changedIds.length) L.tally('second done');
    L.check('UP6 one act, the owner\'s, back whole', label, () => {
      const lines = linesAfter(before.line).filter((l) => l.verb === 'upkeep.done');
      // A second done of a day is the same value again: no line (the test's own reading, not the rows').
      assert.equal(lines.length, fresh.length ? 1 : 0, `${lines.length} lines for ${fresh.length} left to write`);
      for (const l of lines) assert.equal(l.actor, 'user');
      if (lines.length) act = { id: lines[0].id, items: rows, energy: energyRows(), plan: before.plan };
    });
    L.check('UP8 the plan is untouched', label, () => assert.equal(plan(), before.plan));
    L.check('UP14 said offline, dated when said', label, () => {
      for (const id of changedIds) assert.equal(after.find((x) => x.id === id).last_done_at, at);
    });
    L.check('UP5 the date moves', label, () => {
      for (const id of changedIds) {
        const x = stateHere(after.find((y) => y.id === id), today);
        assert.equal(x.due, dayOf(at) + x.every_days);
        if (dayOf(at) === today) assert.equal(x.state, 'done_today');
      }
    });
    pastKept(label, changedIds.map((id) => rows.find((y) => y.id === id)), shownBefore, readUpkeep(db, now));
    L.check('UP4 a tick removes and never adds', label, () => {
      const own = sessionHere(after, today, Number(budget()));
      const got = readUpkeep(db, now);
      const gone = new Set(changedIds);
      for (const id of changedIds) assert.ok(![...got.session, ...got.past].some((x) => x.id === id) || dayOf(at) !== today, `${id} is still asked for`);
      const was = ownBefore.session.map((x) => x.id).filter((id) => !gone.has(id));
      if (dayOf(at) === today) assert.ok(got.session.every((x) => was.includes(x.id)), `new in the session: ${got.session.map((x) => x.id)} after ${was}`);
      assert.deepEqual(got.session.map((x) => x.id), own.session.map((x) => x.id));
    });
  }

  for (let step = 0; step < STEPS; step++) {
    const label = `seed ${seed} step ${step}`;
    const from = lastLine();
    const rows = items();
    const live = rows.filter((x) => !x.paused);
    const r = rnd();
    if (r < 0.1 || !rows.length) {
      // An item added, or the starter list while nothing is kept.
      if (!rows.length && rnd() < 0.4) {
        written(label, () => addItems(db, now, { items: STARTER.map((x) => ({ ...x })) }, who, { makeId: uid }), { verbs: ['upkeep.'] });
      } else {
        const name = pick(NAMES.filter((x) => !rows.some((y) => words(y.name) === words(x))));
        const every = int(1, 10);
        if (name) written(label, () => addItems(db, now, { name, every_days: every, minutes: pick([5, 10, 15, 20, 30, 45, 60]) }, who, { makeId: uid }), { verbs: ['upkeep.'] });
      }
    } else if (r < 0.15) {
      // Half the time an item paused is resumed, when there is one (review L5).
      const paused = rows.filter((y) => y.paused);
      const resume = paused.length && rnd() < 0.5;
      const x = pick(resume ? paused : rows);
      const body = resume ? { paused: false } : pick([{ minutes: pick([5, 10, 15, 30, 60]) }, { every_days: int(1, 14) }, { paused: !x.paused }, { minutes: x.minutes }]);
      written(label, () => changeItem(db, now, x.id, body, who, { makeId: uid }), { verbs: ['upkeep.'] });
      if (x.paused && body.paused === false) {
        L.tally('resumes');
        // UP17 (review L5): resumed, an item counts from the day it is resumed: due, never at once past its gap.
        L.check('UP17 a resumed item counts from its resumption', label, () => {
          const y = stateHere(items().find((r) => r.id === x.id), dayOf(now));
          assert.ok(y.state === 'due' || y.state === 'fresh' || y.state === 'done_today', `${y.name} is ${y.state}`);
        });
      }
    } else if (r < 0.18) {
      written(label, () => deleteItem(db, now, pick(rows).id, who, { makeId: uid }), { verbs: ['upkeep.'] });
    } else if (r < 0.31 && live.length) {
      // Done by the route, now.
      const x = pick(live);
      const own = sessionHere(rows, dayOf(now), Number(budget()));
      const shownBefore = readUpkeep(db, now);
      const result = written(label, () => markDone(db, now, [x.id], {}, who, { makeId: uid }), { verbs: ['upkeep.'] });
      pastKept(label, [x], shownBefore, readUpkeep(db, now));
      L.tally(result.journal ? 'done by route' : 'second done');
      L.check('UP6 one act, the owner\'s, back whole', `${label} (done again)`, () => {
        // Done already on the owner's day of now (the test's own day): the same value, so no line and no change.
        if (x.last_done_at !== null && dayOf(x.last_done_at) === dayOf(now)) assert.equal(result.journal, null, 'a second done of the day wrote');
      });
      L.check('UP4 a tick removes and never adds', label, () => {
        const got = readUpkeep(db, now);
        assert.ok(![...got.session, ...got.past].some((y) => y.id === x.id), 'the item done is asked for no more');
        const was = own.session.map((y) => y.id).filter((id) => id !== x.id);
        assert.ok(got.session.every((y) => was.includes(y.id)), `new in the session: ${got.session.map((y) => y.id)} after ${was}`);
        if (own.session.some((y) => y.id === x.id)) assert.deepEqual(got.session.map((y) => y.id), was);
      });
    } else if (r < 0.48 && live.length) {
      // A chore said: whole, two items, in part, of nothing, off the list, dated back.
      const kind = rnd();
      const form = pick(['A', 'B', 'C', 'C']);
      const verb = () => pick(VERBS);
      const capturedAt = rnd() < 0.3 ? now - pick([1, 3, 8, 20, 30, 50, 70]) * H : null;
      let parts;
      // Half the time, an item a task is named after, when there is one (a task won, or not: review M1, M2).
      const tasked = live.filter((x) => openTasks().some((t) => ` ${words(t.title)} `.includes(` ${words(x.name)} `)));
      if (kind < 0.5) parts = [{ name: words(pick(tasked.length && rnd() < 0.5 ? tasked : live).name), verb: verb() }];
      else if (kind < 0.75 && live.length > 1) {
        const [a, b] = [...live].sort(() => rnd() - 0.5);
        parts = [{ name: words(a.name), verb: verb() }, { name: words(b.name), verb: verb() }];
      } else if (kind < 0.85) {
        const multi = rows.filter((x) => words(x.name).includes(' '));
        parts = multi.length ? [{ name: words(pick(multi).name).split(' ').at(-1), verb: verb(), partOf: true }] : [{ name: 'car', verb: verb() }];
      } else if (kind < 0.93) parts = [{ name: words(pick(live).name), verb: verb() }, { name: pick(['car', 'attic', 'boat']), verb: verb() }];
      else parts = [{ name: words(pick(live).name), verb: pick(OFF_LIST), off: true }];
      await chore(label, parts, { form: parts.some((p) => p.off) ? 'A' : form, capturedAt });
    } else if (r < 0.52 && live.length) {
      // A task made with an item's name, or holding it in part ("Paint the kitchen"): from now on the task
      // forms are the task's (review M2).
      const x = pick(live);
      insertTask(rnd() < 0.5 ? x.name : `Paint the ${words(x.name)}`);
    } else if (r < 0.62) {
      // The clock moves by hours, or across the rollover.
      const before = { items: items(), energy: energyRows() };
      const wasLow = readEnergy(db, now).low;
      const dayBefore = dayOf(now);
      now += rnd() < 0.6 ? int(18, 30) * H : int(1, 4) * H;
      if (dayOf(now) !== dayBefore) L.tally('rollovers');
      if (wasLow && !readEnergy(db, now).low) L.tally('low ended by the rollover');
      L.check('EN5 low ends with the owner\'s day, by itself', `${label} (the clock)`, () => assert.equal(JSON.stringify([items(), energyRows()]), JSON.stringify([before.items, before.energy])));
    } else if (r < 0.72) {
      // Low said, tapped, or ended: EN4 (nothing else moves).
      const facts = () => {
        const t = readToday(db, now, planDeps);
        return JSON.stringify([plan(), t.obligations, t.freedom, wantedAt(db, now, planDeps).wanted]);
      };
      const was = facts();
      const lowBefore = readEnergy(db, now).low;
      const how = lowBefore ? pick(['said', 'ended said', 'ended said', 'ended tapped']) : pick(['said', 'said', 'tapped', 'ended said']);
      const before = { line: lastLine(), plan: plan(), items: items(), energy: energyRows() };
      if (how === 'said') await sayIt(pick(["I'm tired", 'I am exhausted', "I didn't sleep well", 'I have no energy today']));
      else if (how === 'tapped') setEnergy(db, now, 'low', who, { makeId: uid });
      else if (how === 'ended said') await sayIt(pick(["I'm feeling productive", 'I feel rested', 'back to normal']));
      else setEnergy(db, now, 'normal', who, { makeId: uid });
      const lowAfter = readEnergy(db, now).low;
      if (!lowBefore && lowAfter) L.tally('lows said');
      if (lowBefore && !lowAfter && how === 'ended said') L.tally('low ended by a sentence');
      const lines = linesAfter(before.line).filter((l) => l.verb === 'energy.set');
      L.check('UP6 one act, the owner\'s, back whole', label, () => assert.equal(lines.length, lowBefore === lowAfter ? 0 : 1));
      L.check('UP8 the plan is untouched', label, () => assert.equal(plan(), before.plan));
      L.check('EN4 low moves nothing', label, () => assert.equal(facts(), was));
      if (lines.length) act = { id: lines[0].id, items: before.items, energy: before.energy, plan: before.plan };
    } else if (r < 0.75) {
      const before = { items: items(), energy: energyRows() };
      await sayIt('I need a break');
      L.check('UP8 the plan is untouched', `${label} (a break)`, () => assert.equal(JSON.stringify([items(), energyRows()]), JSON.stringify([before.items, before.energy])));
      act = null;
    } else if (r < 0.82) {
      // Questions: they write nothing but their command row (UP10 at the service).
      const before = JSON.stringify([items(), energyRows(), plan(), lastLine()]);
      await sayIt(pick(['what needs doing at home', 'what should I clean', 'I want something easy', 'anything easy']));
      L.check('UP8 the plan is untouched', `${label} (asked)`, () => assert.equal(JSON.stringify([items(), energyRows(), plan(), lastLine()]), before));
    } else if (r < 0.85) {
      writeProfile(db, { values: { 'upkeep.minutes': pick([5, 10, 15, 25, 30, 45, 60]) } }, { now });
    } else if (r < 0.93 && act) {
      // The newest act of this phase taken back, by the journal or by "undo that".
      const newest = db.prepare("SELECT id FROM journal WHERE kind = 'action' AND undone_at IS NULL ORDER BY rowid DESC LIMIT 1").get();
      if (newest?.id === act.id) {
        const mine = act;
        if (rnd() < 0.5) undo(db, mine.id, now, { ...planDeps, actor: 'user' });
        else await sayIt('undo that');
        if (db.prepare('SELECT undone_at FROM journal WHERE id = ?').get(mine.id).undone_at !== null) {
          L.tally('undos');
          L.check('UP6 one act, the owner\'s, back whole', `${label} (undone)`, () => {
            // updated_at is bookkeeping (journal-triggers.js BOOKKEEPING): an undo is a change of its own.
            const plain = (rows) => rows.map(({ updated_at: _u, ...x }) => x);
            assert.deepEqual(plain(items()), plain(mine.items));
            assert.deepEqual(energyRows(), mine.energy);
            assert.throws(() => undo(db, mine.id, now, { ...planDeps, actor: 'user' }), UndoError, 'a second undo is refused');
          });
          L.check('UP8 the plan is untouched', `${label} (undone)`, () => assert.equal(plan(), mine.plan));
        }
      }
      act = null;
    } else {
      // A pass of the nudges: UP7.
      const before = JSON.stringify([items(), energyRows()]);
      pass(db, now, planDeps);
      L.check('UP7 nothing speaks or acts by itself', label, () => {
        assert.equal(JSON.stringify([items(), energyRows()]), before, 'a pass writes neither table');
        for (const row of db.prepare('SELECT kind, reason FROM nudges').all()) {
          assert.ok(KINDS.includes(row.kind), row.kind);
          assert.doesNotMatch(String(row.reason), /upkeep|energy|easy_now/);
        }
        assert.deepEqual(db.prepare("SELECT verb FROM journal WHERE actor = 'system' AND (verb LIKE 'upkeep.%' OR verb LIKE 'energy.%')").all(), []);
      });
    }
    reading(label);
    energyRules(label, from);
  }
  db.close();
}

test(`what is kept up at home and a tired day, as a service (seeds 1 to ${SEEDS} × ${STEPS} steps)`, async () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    await walk(seed);
    if (seed % 5 === 0) L.checkpoint(`after seed ${seed}`);
  }
  const broken = L.broken();
  assert.equal(broken.length, 0, `${broken.length} rules break:\n${broken.join('\n')}`);
  for (const name of L.names()) L.expect(name);
  console.log(`tallies: ${JSON.stringify(Object.fromEntries(TALLIES.map((t) => [t, L.count(t)])))}`);
});

test('the walk is not trivial', (t) => {
  if (process.env.UPKEEP_SEEDS) return t.skip('a walk of other than the default seeds is not held to the floors');
  for (const [name, floor] of Object.entries(FLOORS)) assert.ok(L.count(name) >= floor, `${name}: ${L.count(name)}`);
});

test('every rule is judged on the cases it was judged on before', (t) => {
  if (process.env.UPKEEP_SEEDS) return t.skip('a walk of other than the default seeds is not recorded');
  checkRuleCounts('upkeep', L, TALLIES);
});

/**
 * Floors, a little under the measured run (in parentheses). 20 seeds keep the file under 500 MB peak
 * (M2: 470 MB); below the plan's asks, by that ceiling: by route 150 asked, two items 40, dated back
 * 40, rollovers 100, lows ended by the rollover 30 and by a sentence 30. A task won only in the task
 * forms since review M1, and half the tasks made hold the name in part (review M2): 30 asked, 17 seen.
 */
const FLOORS = {
  'done by route': 136 /* 157 */, 'done by sentence': 106 /* 122 */, 'two items': 39 /* 45 */, 'off the list': 15 /* 18 */, 'in part': 26 /* 31 */,
  'names nothing': 20 /* 24 */, 'task won': 15 /* 18 */, 'dated back': 28 /* 33 */, 'second done': 70 /* 81 */, 'past readings': 308 /* 355 */,
  'longer than budget': 896 /* 1031 */, rollovers: 74 /* 86 */, 'lows said': 57 /* 66 */, 'low ended by the rollover': 15 /* 18 */, 'low ended by a sentence': 20 /* 24 */,
  undos: 53 /* 61 */, 'chore over a task': 39 /* 45 */, 'task in part': 38 /* 44 */, 'ticks judged for the past line': 98 /* 113 */, 'resumes': 9 /* 11 */,
};
