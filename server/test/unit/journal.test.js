process.env.TZ = 'UTC';
// Unit: one act, one journal line, with what it changed (src/journal.js), on an in-memory database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import {
  act, note, setPlan, listEntries, getLine, getEntry, prune, quoted, titleOf, JournalError, closeOpenActs,
  dataChanges, auditSummary, actorOf, clockOf, clockOfMinute, NOT_AUDITED, MAX_CHANGES, IMAGES_KEPT_MS, ENTRIES_KEPT_MS, ENTRIES_KEPT,
} from '../../src/journal.js';
import { sayTime } from '../../src/intents.js';

const NOW = Date.UTC(2030, 0, 7, 10);
const DAY = 24 * 60 * 60 * 1000;
const fresh = () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  return db;
};
let n = 0;
const deps = (now = NOW) => ({ makeId: () => `j${++n}`, now: () => now });
const user = (verb, summary, extra = {}) => ({ actor: 'user', verb, summary, ...extra });
const addTask = (db, id = 't1', title = 'Report') => db.prepare('INSERT INTO tasks (id, title, created_at) VALUES (?, ?, 1)').run(id, title);
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test('an act that changes a task leaves one line and one image', () => {
  const db = fresh();
  addTask(db);
  const out = act(db, user('task.update', (v) => `${quoted(v)} changed: title`, { entity: { type: 'task', id: 't1' } }), () => {
    db.prepare("UPDATE tasks SET title = 'Report v2' WHERE id = 't1'").run();
    return 'Report v2';
  }, deps());
  assert.equal(out.value, 'Report v2');
  assert.deepEqual(out.journal, { id: out.journal.id, summary: '‘Report v2’ changed: title', undoable: true });
  assert.equal(count(db, 'journal'), 1);
  assert.equal(count(db, 'journal_changes'), 1);
  const line = getLine(db, out.journal.id);
  assert.deepEqual({ ...line, id: 'x' }, {
    id: 'x', ts: NOW, actor: 'user', kind: 'action', verb: 'task.update', summary: '‘Report v2’ changed: title', entity: { type: 'task', id: 't1' },
    undoable: true, why_not: null, undone_at: null, undo_of: null, plan_id: null, policy: null, capture_id: null,
  });
});

test('an act that changes nothing leaves no line', () => {
  const db = fresh();
  addTask(db);
  const out = act(db, user('task.update', 'x'), () => db.prepare("UPDATE tasks SET title = 'Report' WHERE id = 't1'").run(), deps());
  assert.equal(out.journal, null);
  assert.equal(count(db, 'journal'), 0);
});

test('an act that throws leaves nothing, and the task is as it was; journal_open is empty after', () => {
  const db = fresh();
  addTask(db);
  assert.throws(() => act(db, user('task.delete', 'x'), () => {
    db.prepare("DELETE FROM tasks WHERE id = 't1'").run();
    throw new Error('boom');
  }, deps()), /boom/);
  assert.equal(count(db, 'tasks'), 1);
  assert.equal(count(db, 'journal'), 0);
  assert.equal(count(db, 'journal_changes'), 0);
  assert.equal(count(db, 'journal_open'), 0);
  act(db, user('task.delete', 'x'), () => db.prepare("DELETE FROM tasks WHERE id = 't1'").run(), deps());
  assert.equal(count(db, 'journal_open'), 0);
});

test('an act inside an act is refused', () => {
  const db = fresh();
  addTask(db);
  assert.throws(() => act(db, user('a', 'a'), () => act(db, user('b', 'b'), () => 1, deps()), deps()), (e) => e instanceof JournalError && e.code === 'nested');
  // and the database can act again
  assert.ok(act(db, user('c', 'c'), () => db.prepare("UPDATE tasks SET title = 'y'").run(), deps()).journal);
});

test('an act inside the caller\'s transaction rolls back with it', () => {
  const db = fresh();
  addTask(db);
  assert.throws(() => db.transaction(() => {
    act(db, user('task.update', 'x'), () => db.prepare("UPDATE tasks SET title = 'y'").run(), deps());
    throw new Error('outer');
  })(), /outer/);
  assert.equal(count(db, 'journal'), 0);
  assert.equal(db.prepare('SELECT title FROM tasks').get().title, 'Report');
});

test(`${MAX_CHANGES + 1} rows: the line stays, the images go, and it says too large`, () => {
  const db = fresh();
  const out = act(db, user('task.create', 'many'), () => {
    for (let i = 0; i <= MAX_CHANGES; i++) addTask(db, `t${i}`, `T${i}`);
  }, deps());
  assert.equal(out.journal.undoable, false);
  assert.equal(count(db, 'journal_changes'), 0);
  assert.equal(getLine(db, out.journal.id).why_not, 'too_large');
});

test('an image too large in bytes is not kept either', () => {
  const db = fresh();
  const out = act(db, user('task.create', 'big'), () => db.prepare('INSERT INTO tasks (id, title, description, created_at) VALUES (?, ?, ?, 1)').run('t', 'Big', 'x'.repeat(300 * 1024)), deps());
  assert.equal(getLine(db, out.journal.id).why_not, 'too_large');
});

test('images: false records a line that cannot be undone and says why, only when rows changed', () => {
  const db = fresh();
  const out = act(db, user('event.update', 'Gym changed', { images: false, whyNot: 'repeating' }), () => {
    db.prepare("INSERT INTO event_series (id, title, start_minute, duration_minutes, freq, interval, days, start_day, created_at) VALUES ('s', 'Gym', 420, 60, 'daily', 1, '', '2030-01-07', 4)").run();
  }, deps());
  assert.deepEqual(out.journal, { id: out.journal.id, summary: 'Gym changed', undoable: false });
  assert.equal(getLine(db, out.journal.id).why_not, 'repeating');
  assert.equal(count(db, 'journal_changes'), 0);
  const audit = act(db, user('settings', 'Settings changed', { images: false }), () => db.prepare("INSERT INTO settings (key, value) VALUES ('a', '1')").run(), deps());
  assert.equal(getLine(db, audit.journal.id).why_not, 'audit');
  assert.equal(act(db, user('settings', 'nothing', { images: false }), () => db.prepare("UPDATE settings SET value = '1' WHERE key = 'none'").run(), deps()).journal, null);
});

test('a plan-only act is kept with its plan before, and an undo is never undoable', () => {
  const db = fresh();
  const out = act(db, user('day.reset', 'Reset', { planBefore: { blocks: [] }, planOnly: true }), () => 1, deps());
  assert.equal(act(db, user('task.update', 'x', { planBefore: { blocks: [] } }), () => 1, deps()).journal, null, 'a plan before alone keeps no line');
  assert.equal(out.journal.undoable, true);
  assert.equal(db.prepare('SELECT plan_before FROM journal').get().plan_before, '{"blocks":[]}');
  addTask(db);
  const undo = act(db, user('journal.undo', 'Took back', { undoOf: out.journal.id }), () => db.prepare("UPDATE tasks SET title = 'z'").run(), deps());
  assert.deepEqual([undo.journal.undoable, getLine(db, undo.journal.id).why_not, getLine(db, undo.journal.id).undo_of], [false, 'is_undo', out.journal.id]);
});

test('a note is a failure with its reason', () => {
  const db = fresh();
  const out = note(db, { actor: 'integration:k1', verb: 'time.off', summary: 'Not taken', reason: { verdict: 'no' }, captureId: 'c1' }, deps());
  assert.deepEqual(out, { id: out.id, summary: 'Not taken', undoable: false });
  const line = getLine(db, out.id);
  assert.deepEqual([line.kind, line.actor, line.capture_id, line.why_not], ['failure', 'integration:k1', 'c1', 'audit']);
  assert.equal(db.prepare('SELECT reason FROM journal').get().reason, '{"verdict":"no"}');
});

test('the plan an act caused is linked to its line', () => {
  const db = fresh();
  addTask(db);
  const { journal } = act(db, user('task.update', 'x'), () => db.prepare("UPDATE tasks SET title = 'y'").run(), deps());
  setPlan(db, journal.id, 'p9');
  assert.equal(getLine(db, journal.id).plan_id, 'p9');
});

test('the list is newest first, pages by before and filters by entity', () => {
  const db = fresh();
  for (let i = 0; i < 5; i++) {
    addTask(db, `t${i}`, `T${i}`);
    act(db, user('task.update', `T${i}`, { entity: { type: 'task', id: `t${i}` } }), () => db.prepare('UPDATE tasks SET title = ? WHERE id = ?').run(`U${i}`, `t${i}`), deps(NOW + i * 1000));
  }
  const first = listEntries(db, { limit: 2 });
  assert.deepEqual(first.entries.map((e) => e.summary), ['T4', 'T3']);
  assert.equal(first.more, true);
  const next = listEntries(db, { limit: 2, before: first.entries[1].ts });
  assert.deepEqual(next.entries.map((e) => e.summary), ['T2', 'T1']);
  assert.deepEqual(listEntries(db, { limit: 10, before: next.entries[1].ts }), { entries: [listEntries(db, { entity: 'task:t0' }).entries[0]], more: false });
  assert.deepEqual(listEntries(db, { entity: 'task:t3' }).entries.map((e) => e.summary), ['T3']);
  assert.equal(listEntries(db).entries.length, 5);
});

test("an entry's changes name the fields that differ, never the bookkeeping ones", () => {
  const db = fresh();
  addTask(db);
  const { journal } = act(db, user('task.update', 'x'), () => {
    db.prepare("UPDATE tasks SET deadline_ts = 99, duration_minutes = 90, version = version + 1, updated_at = 5 WHERE id = 't1'").run();
    db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('p1', 'Home', '#fff', 1)").run();
    db.prepare("DELETE FROM projects WHERE id = 'p1'").run();
  }, deps());
  const entry = getEntry(db, journal.id, NOW);
  assert.deepEqual(entry.changes, [
    { table: 'tasks', row_id: 't1', op: 'update', title: 'Report', fields: [{ name: 'duration_minutes', before: 30, after: 90 }, { name: 'deadline_ts', before: null, after: 99 }] },
    { table: 'projects', row_id: 'p1', op: 'insert', title: 'Home', fields: [] },
    { table: 'projects', row_id: 'p1', op: 'delete', title: 'Home', fields: [] },
  ]);
  assert.equal(getEntry(db, 'nope', NOW), null);
  assert.deepEqual(getEntry(db, journal.id, NOW + IMAGES_KEPT_MS + 1).changes, []);
  assert.deepEqual([titleOf('day_state', { day: '2030-01-07' }), titleOf('x', null)], ['2030-01-07', null]);
});

test('images older than seven days are pruned and the line stays; lines older than ninety days go', () => {
  const db = fresh();
  addTask(db);
  const old = act(db, user('task.update', 'old'), () => db.prepare("UPDATE tasks SET title = 'a'").run(), deps(NOW - ENTRIES_KEPT_MS - 1));
  const week = act(db, user('task.update', 'week', { planBefore: { blocks: [] }, planOnly: true }), () => db.prepare("UPDATE tasks SET title = 'b'").run(), deps(NOW - IMAGES_KEPT_MS - 1));
  const recent = act(db, user('task.update', 'recent'), () => db.prepare("UPDATE tasks SET title = 'c'").run(), deps(NOW - 1000));
  assert.deepEqual(prune(db, NOW), { images: 2, entries: 1 });
  assert.equal(getLine(db, old.journal.id), null);
  assert.ok(getLine(db, week.journal.id));
  assert.equal(db.prepare('SELECT plan_before FROM journal WHERE id = ?').get(week.journal.id).plan_before, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal_changes WHERE entry_id = ?').get(recent.journal.id).n, 1);
});

test(`beyond ${ENTRIES_KEPT} lines, the oldest of those past 28 days go`, () => {
  const db = fresh();
  const insert = db.prepare("INSERT INTO journal (id, ts, actor, verb, summary) VALUES (?, ?, 'user', 'x', 'x')");
  const floor = NOW - 28 * DAY;
  db.transaction(() => { for (let i = 0; i < ENTRIES_KEPT + 3; i++) insert.run(`l${i}`, floor - 10_000 + i); })();
  assert.deepEqual(prune(db, NOW), { images: 0, entries: 3 });
  assert.equal(getLine(db, 'l2'), null);
  assert.ok(getLine(db, 'l3'));
});

test('a line of the last seven days is never dropped by the cap, so an undo still offered stays whole', () => {
  for (const keys of ['OFF', 'ON']) {
    const db = fresh();
    db.pragma(`foreign_keys = ${keys}`);
    const insert = db.prepare("INSERT INTO journal (id, ts, actor, verb, summary, undoable) VALUES (?, ?, 'user', 'x', 'x', ?)");
    const image = db.prepare("INSERT INTO journal_changes (entry_id, tbl, row_id, op, before, after) VALUES (?, 'tasks', 't1', 'update', '{}', '{}')");
    const old = NOW - 28 * DAY - 10_000;
    db.transaction(() => {
      for (let i = 0; i < 5; i++) insert.run(`old${i}`, old + i, 0);
      for (let i = 0; i < ENTRIES_KEPT + 1; i++) { insert.run(`l${i}`, NOW - 10_000 + i, 1); image.run(`l${i}`); }
    })();
    // Over the cap by 6: the 5 older lines go, and no line of the week, though the total stays over.
    assert.deepEqual(prune(db, NOW), { images: 0, entries: 5 }, keys);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal').get().n, ENTRIES_KEPT + 1, keys);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal_changes').get().n, ENTRIES_KEPT + 1, keys);
    assert.equal(getLine(db, 'l0', NOW).undoable, true, keys);
  }
});

test('6,000 lines inside 28 days: none is dropped, so the readings of the last 28 days stay whole (R1)', () => {
  const db = fresh();
  const insert = db.prepare("INSERT INTO journal (id, ts, actor, verb, summary) VALUES (?, ?, 'user', 'block.pin', 'x')");
  db.transaction(() => { for (let i = 0; i < 6000; i++) insert.run(`l${i}`, NOW - 28 * DAY + 10_000 + i * 60_000 * 6); })();
  assert.deepEqual(prune(db, NOW), { images: 0, entries: 0 });
  assert.equal(count(db, 'journal'), 6000);
});

test('6,000 lines of which 2,000 are past 28 days: 1,000 of those go, oldest first (R1)', () => {
  const db = fresh();
  const insert = db.prepare("INSERT INTO journal (id, ts, actor, verb, summary) VALUES (?, ?, 'user', 'x', 'x')");
  db.transaction(() => {
    for (let i = 0; i < 2000; i++) insert.run(`past${String(i).padStart(4, '0')}`, NOW - 60 * DAY + i * 60_000);
    for (let i = 0; i < 4000; i++) insert.run(`in${i}`, NOW - 20 * DAY + i * 60_000);
  })();
  assert.deepEqual(prune(db, NOW), { images: 0, entries: 1000 });
  assert.equal(count(db, 'journal'), ENTRIES_KEPT);
  assert.equal(getLine(db, 'past0999'), null);
  assert.ok(getLine(db, 'past1000'));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM journal WHERE id LIKE 'in%'").get().n, 4000);
});

test('pruning an empty journal writes nothing', () => {
  const db = fresh();
  const total = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = total();
  assert.deepEqual(prune(db, NOW), { images: 0, entries: 0 });
  assert.equal(total(), before);
});

test('the summary is cut, and a title in it at eighty', () => {
  const db = fresh();
  addTask(db);
  const long = 'x'.repeat(120);
  assert.equal(quoted(long), `‘${'x'.repeat(79)}…’`);
  assert.equal(quoted('Short'), '‘Short’');
  const { journal } = act(db, user('task.update', `${quoted(long)} ${'y'.repeat(300)}`), () => db.prepare("UPDATE tasks SET title = 'q'").run(), deps());
  assert.equal(journal.summary.length, 200);
  assert.ok(journal.summary.endsWith('…'));
});

// ---------- what the revision counts; the words of an audit line (P6 Task 5) ----------

test('the rows the journal writes itself are not counted as changes', () => {
  const db = fresh();
  addTask(db);
  const start = dataChanges(db);
  // Changed nothing: its line was written and dropped, and the total is as it was.
  act(db, user('task.update', 'x'), () => db.prepare("UPDATE tasks SET title = 'Report' WHERE id = 'nobody'").run(), deps());
  assert.equal(dataChanges(db), start);
  // Changed one row: one change, whatever the line and its image wrote.
  act(db, user('task.update', 'x'), () => db.prepare("UPDATE tasks SET title = 'Report v2' WHERE id = 't1'").run(), deps());
  assert.equal(dataChanges(db), start + 1);
  note(db, { actor: 'user', verb: 'audit', summary: 'Settings changed', kind: 'action' }, deps());
  setPlan(db, 'nobody', 'p1');
  prune(db, NOW);
  assert.equal(dataChanges(db), start + 1);
});

test('a plan-only act that says nothing changed leaves no line', () => {
  const db = fresh();
  const plan = { blocks: [], plan_id: null };
  assert.equal(act(db, user('plan.fresh', 'x', { planOnly: true, planBefore: plan, changed: () => false }), () => 'same', deps()).journal, null);
  assert.equal(act(db, user('plan.fresh', 'x', { planOnly: true, planBefore: plan, changed: () => true }), () => 'moved', deps()).journal.undoable, true);
  assert.equal(count(db, 'journal'), 1);
});

test('an audit line has words for what changed, and the writes left out have none', () => {
  assert.equal(auditSummary('PUT', '/settings'), 'Settings changed');
  assert.equal(auditSummary('DELETE', '/day-profiles/d1'), 'Day types changed');
  assert.equal(auditSummary('POST', '/tokens'), 'An access token was made');
  assert.equal(auditSummary('DELETE', '/tokens/t1'), 'An access token was revoked');
  assert.equal(auditSummary('POST', '/something/new'), 'Something was changed (POST /api/something/new)');
  for (const [method, path] of [['POST', '/auth/login'], ['POST', '/ai/task'], ['POST', '/capture'], ['POST', '/say'], ['POST', '/notifications/read'],
    ['DELETE', '/notifications'], ['POST', '/journal/j1/undo']]) {
    assert.equal(auditSummary(method, path), null, `${method} ${path}`);
  }
  // Each exclusion says why.
  for (const [, , why] of NOT_AUDITED) assert.ok(why.length > 5);
});

test('who acted, and when, as a line says it', () => {
  assert.equal(actorOf({ kind: 'token', id: 'tok1', scopes: ['say'] }), 'integration:tok1');
  assert.equal(actorOf({ kind: 'session', via: 'header' }), 'user');
  assert.equal(actorOf({ kind: 'open' }), 'user');
  assert.equal(actorOf(undefined), 'user');
  assert.equal(clockOf(Date.UTC(2030, 0, 7, 9, 5)), '9:05 AM');
});

test('a line says the time on the clock voice uses: 2:49 PM, 3 PM, 12:15 AM', () => {
  assert.equal(clockOf(Date.UTC(2030, 0, 7, 14, 49)), '2:49 PM');
  assert.equal(clockOf(Date.UTC(2030, 0, 7, 15)), '3 PM');
  assert.equal(clockOf(Date.UTC(2030, 0, 7, 12)), '12 PM');
  assert.equal(clockOf(Date.UTC(2030, 0, 7, 0, 15)), '12:15 AM');
  // One clock for every sentence: what a line says and what voice says are the same words.
  for (const h of [0, 9, 12, 15, 23]) assert.equal(clockOf(Date.UTC(2030, 0, 7, h, 30)), sayTime(Date.UTC(2030, 0, 7, h, 30)));
});

test('hours of a day are said on the same clock, and the end of the day is midnight', () => {
  assert.equal(clockOfMinute(0), '12 AM');
  assert.equal(clockOfMinute(5 * 60), '5 AM');
  assert.equal(clockOfMinute(17 * 60 + 30), '5:30 PM');
  assert.equal(clockOfMinute(12 * 60), '12 PM');
  assert.equal(clockOfMinute(1440), '12 AM');
});

test('a line older than seven days is no longer offered for undo: pruned or not, it says too_old', () => {
  const db = fresh();
  addTask(db);
  const old = act(db, user('task.update', 'old'), () => db.prepare("UPDATE tasks SET title = 'a'").run(), deps(NOW - IMAGES_KEPT_MS - 1));
  const kept = act(db, user('task.update', 'kept'), () => db.prepare("UPDATE tasks SET title = 'b'").run(), deps(NOW - IMAGES_KEPT_MS));
  // Read before any prune: the time alone decides.
  const listed = () => Object.fromEntries(listEntries(db, { now: NOW }).entries.map((l) => [l.summary, [l.undoable, l.why_not]]));
  assert.deepEqual(listed(), { old: [false, 'too_old'], kept: [true, null] });
  assert.deepEqual([getLine(db, old.journal.id, NOW).undoable, getEntry(db, old.journal.id, NOW).why_not], [false, 'too_old']);
  prune(db, NOW);
  assert.deepEqual(listed(), { old: [false, 'too_old'], kept: [true, null] });
  // Stored so: a reader without a clock is told the same.
  assert.deepEqual([getLine(db, old.journal.id).undoable, getLine(db, old.journal.id).why_not], [false, 'too_old']);
  assert.equal(getLine(db, kept.journal.id).undoable, true);
});

test("a task's history holds every line that changed it, under whatever entity it was written", () => {
  const db = fresh();
  addTask(db);
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('p1', 'Home', '#fff', 1)").run();
  const own = act(db, user('task.update', 'own', { entity: { type: 'task', id: 't1' } }), () => db.prepare("UPDATE tasks SET project_id = 'p1' WHERE id = 't1'").run(), deps(NOW - 3000));
  // A project deleted unassigns the task: the line is the project's.
  const project = act(db, user('project.delete', 'project', { entity: { type: 'project', id: 'p1' } }), () => {
    db.prepare("UPDATE tasks SET project_id = NULL WHERE id = 't1'").run();
    db.prepare("DELETE FROM projects WHERE id = 'p1'").run();
  }, deps(NOW - 2000));
  // Something said made it, with another task: no entity.
  const sorted = act(db, { actor: 'system', verb: 'capture.sort', policy: 'capture.create_task', summary: 'sorted' }, () => {
    db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t2', 'Other', 1)").run();
    db.prepare("UPDATE tasks SET title = 'Report!' WHERE id = 't1'").run();
  }, deps(NOW - 1000));
  act(db, user('task.update', 'other', { entity: { type: 'task', id: 't2' } }), () => db.prepare("UPDATE tasks SET title = 'Other!' WHERE id = 't2'").run(), deps(NOW));
  assert.deepEqual(listEntries(db, { entity: 'task:t1', now: NOW }).entries.map((l) => l.id), [sorted.journal.id, project.journal.id, own.journal.id]);
  assert.deepEqual(listEntries(db, { entity: 'project:p1', now: NOW }).entries.map((l) => l.id), [project.journal.id]);
});

test('paging by the last line read loses no line that shares its millisecond', () => {
  const db = fresh();
  const insert = db.prepare("INSERT INTO journal (id, ts, actor, verb, summary) VALUES (?, ?, 'user', 'x', 'x')");
  db.transaction(() => { for (let i = 0; i < 120; i++) insert.run(`l${i}`, NOW - 3 + (i % 3)); })();
  const seen = new Set();
  let page = listEntries(db, { limit: 50 });
  for (;;) {
    for (const l of page.entries) seen.add(l.id);
    if (!page.more) break;
    const last = page.entries.at(-1);
    page = listEntries(db, { limit: 50, before: last.ts, beforeId: last.id });
  }
  assert.equal(seen.size, 120);
  // A line no longer stored (pruned meanwhile): its time alone is the cursor.
  assert.equal(listEntries(db, { limit: 200, before: NOW - 1, beforeId: 'gone' }).entries.length, 80);
});

test('closing open acts clears a row left in journal_open, and says whether there was one', () => {
  const db = fresh();
  assert.equal(closeOpenActs(db), false);
  db.prepare("INSERT INTO journal (id, ts, actor, verb, summary) VALUES ('x', 1, 'user', 'x', 'x')").run();
  db.prepare("INSERT INTO journal_open (one, entry_id) VALUES (1, 'x')").run();
  assert.equal(closeOpenActs(db), true);
  assert.equal(count(db, 'journal_open'), 0);
});
