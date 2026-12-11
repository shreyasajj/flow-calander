// Unit: the plan store — what is stored for a plan, and that only differences are ever written.
// In-memory databases after every migration; tasks inserted directly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import {
  PLANS_KEPT, getKv, setKv, deleteKv, revision, bumpRevision, diffBlocks, readPlan, storePlan, countsAsWrite, sameIssues,
} from '../../src/plan-store.js';
import { ids } from '../support/plan-corpus.js';

const H = 60 * 60 * 1000;
const NOW = Date.UTC(2030, 0, 7, 8);

function setup() {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  for (const id of ['a', 'b', 'c']) db.prepare("INSERT INTO tasks (id, title, created_at) VALUES (?, 'x', 1)").run(id);
  const makeId = ids('plan');
  const store = (plan, over = {}) => storePlan(db, plan, { reason: 'task.changed', now: NOW, durationMs: 3, makeId, ...over });
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const rows = () => db.prepare('SELECT * FROM schedule_blocks ORDER BY id').all();
  return { db, store, changes, rows };
}
const block = (id, taskId, start, end, over = {}) => ({ id, task_id: taskId, start_ts: start, end_ts: end, seq: 0, locked: 0, ...over });
const health = { a: { unscheduledMinutes: 0, atRisk: false, missesDeadline: false } };
const plan = (blocks, over = {}) => ({ blocks, health, issues: [], ...over });
const three = () => [block('x1', 'a', NOW + H, NOW + 2 * H), block('x2', 'b', NOW + 3 * H, NOW + 4 * H), block('x3', 'c', NOW + 5 * H, NOW + 6 * H)];

test('the first plan is stored with a plan row', () => {
  const { db, store } = setup();
  const issue = { kind: 'no_room_in_horizon', task_id: 'c', shortfall_minutes: 30, window: {}, because: [], options: [] };
  const result = store(plan([...three()].reverse(), { issues: [issue] }));
  assert.deepEqual(result, { changed: true, planId: 'plan1', counts: { blocks: 3, inserted: 3, updated: 0, removed: 0 }, moved_minutes: 0 });
  const read = readPlan(db);
  assert.deepEqual(read.blocks.map((b) => b.id), ['x1', 'x2', 'x3']);
  assert.deepEqual(read.blocks[0], { id: 'x1', task_id: 'a', start_ts: NOW + H, end_ts: NOW + 2 * H, seq: 0, kind: 'task', locked: 0, status: 'planned' });
  assert.deepEqual(read.health, health);
  assert.deepEqual(read.issues, [issue]);
  assert.equal(read.generatedAt, NOW);
  assert.equal(read.planId, 'plan1');
  const row = db.prepare('SELECT * FROM plans').get();
  assert.deepEqual({ ...row, summary: JSON.parse(row.summary) }, {
    id: 'plan1', created_at: NOW, reason: 'task.changed', duration_ms: 3,
    summary: { health, issues: [issue], counts: { blocks: 3, inserted: 3, updated: 0, removed: 0 }, moved_minutes: 0 },
  });
  assert.deepEqual(db.prepare('SELECT DISTINCT plan_id FROM schedule_blocks').all(), [{ plan_id: 'plan1' }]);
});

test('an unchanged plan rewrites zero rows', () => {
  const { db, store, changes } = setup();
  store(plan(three()));
  const before = readPlan(db);
  const n = changes();
  const result = store(plan(three()), { now: NOW + H, reason: 'tick' });
  assert.deepEqual(result, { changed: false, planId: 'plan1', counts: { blocks: 3, inserted: 0, updated: 0, removed: 0 }, moved_minutes: 0 });
  assert.equal(changes(), n);
  assert.deepEqual(readPlan(db), before);
});

test('only the block that moved is written', () => {
  const { store, rows } = setup();
  store(plan(three()));
  const moved = three();
  moved[1] = { ...moved[1], start_ts: NOW + 7 * H, end_ts: NOW + 8 * H + 30 * 60 * 1000 };
  const result = store(plan(moved));
  assert.deepEqual(result.counts, { blocks: 3, inserted: 0, updated: 1, removed: 0 });
  assert.equal(result.moved_minutes, 90);
  assert.deepEqual(rows().map((r) => [r.id, r.plan_id, r.start_ts]), [['x1', 'plan1', NOW + H], ['x2', 'plan2', NOW + 7 * H], ['x3', 'plan1', NOW + 5 * H]]);
});

test('a block that only lost its pin is updated without counting as moved', () => {
  const { store, rows } = setup();
  const pinned = three();
  pinned[0] = { ...pinned[0], locked: 1 };
  store(plan(pinned));
  const result = store(plan(three()));
  assert.deepEqual(result.counts, { blocks: 3, inserted: 0, updated: 1, removed: 0 });
  assert.equal(result.moved_minutes, 0);
  assert.deepEqual(rows()[0], { ...rows()[0], locked: 0, plan_id: 'plan1' }, 'the plan that placed it is still named');
});

test('a removed block is deleted and a new one inserted', () => {
  const { store, rows } = setup();
  store(plan(three()));
  const next = [...three().slice(0, 2), block('x4', 'c', NOW + 9 * H, NOW + 10 * H, { seq: 1 })];
  assert.deepEqual(store(plan(next)).counts, { blocks: 3, inserted: 1, updated: 0, removed: 1 });
  assert.deepEqual(rows().map((r) => r.id), ['x1', 'x2', 'x4']);
});

test('a block may take the seq of one removed in the same plan', () => {
  const { store, rows } = setup();
  store(plan(three()));
  const next = [...three().slice(0, 2), block('x5', 'c', NOW + 9 * H, NOW + 10 * H, { seq: 0 })];
  store(plan(next));
  assert.deepEqual(rows().map((r) => [r.id, r.task_id, r.seq]), [['x1', 'a', 0], ['x2', 'b', 0], ['x5', 'c', 0]]);
});

test('health that changed with the same blocks is a new plan', () => {
  const { db, store, rows } = setup();
  store(plan(three()));
  const before = rows();
  const result = store(plan(three(), { health: { a: { unscheduledMinutes: 30, atRisk: true, missesDeadline: false } } }));
  assert.equal(result.changed, true);
  assert.equal(result.planId, 'plan2');
  assert.deepEqual(rows(), before, 'no block row touched');
  assert.equal(readPlan(db).planId, 'plan2');
  // Issues count too.
  assert.equal(store(plan(three(), { health: readPlan(db).health, issues: [{ kind: 'x' }] })).changed, true);
});

test('only the newest twenty plans are kept', () => {
  const { db, store } = setup();
  for (let i = 0; i < PLANS_KEPT + 5; i++) {
    const blocks = three().map((b) => ({ ...b, start_ts: b.start_ts + i * 15 * 60 * 1000 }));
    store(plan(blocks), { now: NOW + i });
  }
  assert.equal(PLANS_KEPT, 20);
  const kept = db.prepare('SELECT id FROM plans ORDER BY created_at').all().map((r) => r.id);
  assert.equal(kept.length, 20);
  assert.equal(kept[0], 'plan6');
  assert.equal(readPlan(db).planId, 'plan25');
});

test('a failed write leaves the old plan whole', () => {
  const { db, store, rows } = setup();
  store(plan(three()));
  const before = { blocks: rows(), plans: db.prepare('SELECT * FROM plans').all() };
  const clash = [...three(), block('x9', 'a', NOW + 9 * H, NOW + 10 * H, { seq: 0 })];
  assert.throws(() => store(plan(clash)), /UNIQUE/);
  assert.deepEqual({ blocks: rows(), plans: db.prepare('SELECT * FROM plans').all() }, before);
});

test('diffBlocks: equal lists differ in nothing', () => {
  assert.deepEqual(diffBlocks(three(), three()), { insert: [], update: [], remove: [], moved_minutes: 0 });
  assert.deepEqual(diffBlocks([], []), { insert: [], update: [], remove: [], moved_minutes: 0 });
});

test('diffBlocks: start, end, seq and locked each count as a change', () => {
  const [x] = three();
  for (const change of [{ start_ts: x.start_ts - H }, { end_ts: x.end_ts + H }, { seq: 4 }, { locked: 1 }]) {
    const changed = { ...x, ...change };
    assert.deepEqual(diffBlocks([x], [changed]).update, [changed], JSON.stringify(change));
  }
  // Other fields of a stored row (kind, status, plan_id) are not the planner's to compare.
  assert.deepEqual(diffBlocks([{ ...x, kind: 'task', status: 'planned', plan_id: 'p' }], [x]).update, []);
});

test('diffBlocks: moved minutes count starts only', () => {
  const [x, y] = three();
  const result = diffBlocks([x, y], [{ ...x, start_ts: x.start_ts - H }, { ...y, end_ts: y.end_ts + H }]);
  assert.equal(result.update.length, 2);
  assert.equal(result.moved_minutes, 120);
  assert.deepEqual(diffBlocks([x], [y]), { insert: [y], update: [], remove: [x.id], moved_minutes: 0 });
});

test('kv: a value is written once and not rewritten when equal', () => {
  const { db, changes } = setup();
  assert.equal(getKv(db, 'plan_day'), undefined);
  assert.equal(setKv(db, 'plan_day', '2030-01-07'), true);
  const n = changes();
  assert.equal(setKv(db, 'plan_day', '2030-01-07'), false);
  assert.equal(changes(), n);
  assert.equal(setKv(db, 'plan_day', '2030-01-08'), true);
  assert.equal(getKv(db, 'plan_day'), '2030-01-08');
});

test('kv: revision starts at 1 and counts up', () => {
  const { db } = setup();
  assert.equal(revision(db), 1);
  assert.equal(bumpRevision(db), 2);
  assert.equal(bumpRevision(db), 3);
  assert.equal(revision(db), 3);
});

test('kv: deleting a missing key reports false', () => {
  const { db } = setup();
  setKv(db, 'plan_dirty', '1');
  assert.equal(deleteKv(db, 'plan_dirty'), true);
  assert.equal(deleteKv(db, 'plan_dirty'), false);
  assert.equal(getKv(db, 'plan_dirty'), undefined);
});

test('reading before any plan exists returns the blocks and empty health', () => {
  const { db } = setup();
  db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts) VALUES ('old', 'a', 10, 20)").run();
  assert.deepEqual(readPlan(db), {
    blocks: [{ id: 'old', task_id: 'a', start_ts: 10, end_ts: 20, seq: 0, kind: 'task', locked: 0, status: 'planned' }],
    health: {}, issues: [], generatedAt: null, planId: null, shape: [], relaxed: [],
  });
});

test('a database with blocks but no plan gets a plan row on its first replan, even when nothing moves', () => {
  const { db, store, rows } = setup();
  db.prepare("INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts) VALUES ('x1', 'a', ?, ?)").run(NOW + H, NOW + 2 * H);
  const result = store(plan([three()[0]]));
  assert.deepEqual(result, { changed: true, planId: 'plan1', counts: { blocks: 1, inserted: 0, updated: 0, removed: 0 }, moved_minutes: 0 });
  assert.equal(rows()[0].plan_id, null, 'the block was not rewritten');
  assert.equal(readPlan(db).planId, 'plan1');
});

/** An issue as the planner makes it at `now`: the window starts then, and the reasons are measured from it. */
const issueAt = (now, over = {}) => ({
  kind: 'hard_deadline_miss',
  task_id: 'a',
  shortfall_minutes: 90,
  window: { from: now, to: NOW + 9 * H, available_minutes: (NOW + 9 * H - now) / 60000 - 60, required_minutes: 180 },
  because: [
    { type: 'event', id: 'meeting', title: 'Board meeting', minutes: 90 },
    { type: 'outside_hours', minutes: Math.round((NOW + 9 * H - now) / 60000) - 120 },
  ],
  options: [{ action: 'extend_deadline', to: NOW + 10 * H }, { action: 'defer_task', task_id: 'b', until: NOW + 9 * H, frees_minutes: 60 }],
  ...over,
});
const roomless = (now) => ({
  kind: 'no_room_in_horizon', task_id: 'c', shortfall_minutes: 60,
  window: { from: now, to: now + 14 * 24 * H, available_minutes: 0, required_minutes: 60 },
  because: [{ type: 'outside_hours', minutes: Math.round(14 * 24 * 60 - 15) }, { type: 'too_late', minutes: 5 }], options: [],
});

test('issues that differ only by the passage of time are the same plan, and nothing is written', () => {
  const { db, store, changes } = setup();
  const first = [issueAt(NOW), roomless(NOW)];
  store(plan(three(), { issues: first }));
  const n = changes();
  for (const later of [NOW + 15 * 60 * 1000, NOW + 3 * H, NOW + 30 * H]) {
    const moved = issueAt(later, { because: [
      { type: 'outside_hours', minutes: 200 }, { type: 'event', id: 'meeting', title: 'Board meeting', minutes: 45 },
    ], options: [{ action: 'extend_deadline', to: NOW + 10 * H }, { action: 'defer_task', task_id: 'b', until: NOW + 9 * H, frees_minutes: 30 }] });
    const result = store(plan(three(), { issues: [moved, roomless(later)] }), { now: later, reason: 'tick', clock: true });
    assert.equal(result.changed, false, `at +${(later - NOW) / H}h`);
  }
  assert.equal(changes(), n, 'not a row written');
  assert.deepEqual(readPlan(db).issues, first, 'the stored issues are served as they were');
});

test('an issue that changed in substance is a new plan', () => {
  const base = issueAt(NOW);
  const variants = {
    'another shortfall': { shortfall_minutes: 120 },
    'another kind': { kind: 'window_too_small' },
    'another task': { task_id: 'b' },
    'a moved deadline': { window: { ...base.window, to: NOW + 10 * H } },
    'more work required': { window: { ...base.window, required_minutes: 240 } },
    'an option gone': { options: base.options.slice(1) },
    'an option with another value': { options: [{ action: 'extend_deadline', to: NOW + 11 * H }, base.options[1]] },
    'a pinned block': { block_id: 'x1' },
  };
  for (const [name, over] of Object.entries(variants)) {
    assert.equal(sameIssues([base], [{ ...base, ...over }]), false, name);
  }
  assert.equal(sameIssues([base], [base, roomless(NOW)]), false, 'one more issue');
  assert.equal(sameIssues([base, roomless(NOW)], [roomless(NOW), base]), false, 'the order is part of the plan');
  assert.equal(sameIssues([base], [issueAt(NOW + H)]), true);
  // An event that has passed leaves the window: that is time too.
  assert.equal(sameIssues([base], [{ ...base, because: base.because.slice(1) }]), true);
  assert.equal(sameIssues([], []), true);
});

test('changes count, reads and AI calls do not', () => {
  for (const [method, path] of [['POST', '/tasks'], ['PATCH', '/tasks/x'], ['DELETE', '/tasks/x'], ['PUT', '/settings'], ['POST', '/projects'],
    ['POST', '/capture'], ['POST', '/say'], ['PATCH', '/blocks/x'], ['POST', '/federation/propose'], ['POST', '/authors'], ['POST', '/aid']]) {
    assert.equal(countsAsWrite(method, path), true, `${method} ${path}`);
  }
  for (const [method, path] of [['GET', '/tasks'], ['GET', '/revision'], ['HEAD', '/schedule'], ['OPTIONS', '/tasks'],
    ['POST', '/ai/assist'], ['POST', '/ai/transcribe'], ['POST', '/ai'], ['POST', '/auth/login'], ['POST', '/auth/logout'], ['POST', '/auth']]) {
    assert.equal(countsAsWrite(method, path), false, `${method} ${path}`);
  }
});

test('after a change made through the API, issues are compared exactly', () => {
  const { db, store } = setup();
  store(plan(three(), { issues: [issueAt(NOW)] }));
  const later = NOW + 15 * 60 * 1000;
  const result = store(plan(three(), { issues: [issueAt(later)] }), { now: later, reason: 'task.changed' });
  assert.equal(result.changed, true, 'the reply shows every reason as it is now');
  assert.deepEqual(readPlan(db).issues, [issueAt(later)]);
});

// ---------- the shape of the plan (P4) ----------

const row = (start, end, over = {}) => ({ kind: 'travel', start_ts: start, end_ts: end, event_id: 'e', ...over });

test('the shape and what was relaxed are stored and read back', () => {
  const { db, store } = setup();
  const shape = [row(NOW + H, NOW + 2 * H), row(NOW + 3 * H, NOW + 4 * H, { event_id: undefined, task_id: 'a' })].map((r) => JSON.parse(JSON.stringify(r)));
  const relaxed = [{ rule: 'recovery', task_ids: ['a'] }];
  assert.equal(store(plan(three(), { shape, relaxed })).changed, true);
  const read = readPlan(db);
  assert.deepEqual(read.shape, shape);
  assert.deepEqual(read.relaxed, relaxed);
});

test('a plan stored before this phase reads with an empty shape', () => {
  const { db } = setup();
  db.prepare("INSERT INTO plans (id, created_at, reason, summary, duration_ms) VALUES ('old', 1, 'tick', ?, 1)").run(JSON.stringify({ health: {}, issues: [], counts: {}, moved_minutes: 0 }));
  const read = readPlan(db);
  assert.deepEqual([read.shape, read.relaxed, read.planId], [[], [], 'old']);
});

test('a shape row that only ended does not make a new plan', () => {
  const { db, store, changes } = setup();
  const blocks = three();
  store(plan(blocks, { shape: [row(NOW - 2 * H, NOW - H / 2), row(NOW + H, NOW + 2 * H)] }));
  const n = changes();
  // Later, the first row has ended and the planner no longer lists it.
  const later = store(plan(blocks, { shape: [row(NOW + H, NOW + 2 * H)] }), { now: NOW });
  assert.equal(later.changed, false);
  assert.equal(changes(), n);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM plans').get().n, 1);
});

test('a new shape row with the same blocks is a new plan', () => {
  const { db, store } = setup();
  const blocks = three();
  store(plan(blocks, { shape: [row(NOW + H, NOW + 2 * H)] }));
  assert.equal(store(plan(blocks, { shape: [row(NOW + H, NOW + 2 * H), row(NOW + 7 * H, NOW + 8 * H)] })).changed, true);
  assert.equal(readPlan(db).shape.length, 2);
  assert.equal(store(plan(blocks, { shape: [row(NOW + H, NOW + 2 * H), row(NOW + 7 * H, NOW + 8 * H)], relaxed: [{ rule: 'transitions', task_ids: ['b'] }] })).changed, true, 'what was relaxed counts too');
});
