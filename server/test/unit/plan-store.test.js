// Unit: the plan store — what is stored for a plan, and that only differences are ever written.
// In-memory databases after every migration; tasks inserted directly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import {
  PLANS_KEPT, getKv, setKv, deleteKv, revision, bumpRevision, diffBlocks, readPlan, storePlan,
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
    health: {}, issues: [], generatedAt: null, planId: null,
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
