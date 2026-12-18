process.env.TZ = process.env.TIME_OFF_TZ ?? 'UTC';
// Unit: taking time off (src/time-off.js takeTime) without force, over generated plans, by the real
// scheduler on an in-memory database. Whatever the check answered, the plan stored after the take
// never leaves a task with a hard date shorter of it than the plan before: a `no` takes nothing, and
// a yes or yes-but only costs soft dates and undated work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { reuseStatements } from '../support/statements.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { readPlan } from '../../src/plan-store.js';
import { takeTime } from '../../src/time-off.js';
import { CheckError } from '../../src/today.js';
import { horizonEndOf } from '../../src/plan.js';
import { leftOf, timeBefore, countedFrom } from '../../src/plan-issues.js';
import { seeded } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 2030-01-07 at 00:00 local. */
const MONDAY = new Date(2030, 0, 7).getTime();
const SEEDS = Number(process.env.TIME_OFF_SEEDS ?? 100);
const SPANS = [{ minutes: 60 }, { minutes: 120 }, { span: 'tonight' }];

let n = 0;
const uid = () => `id${++n}`;
const deps = () => ({ getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: uid, emit: () => {} });

/** A database with a generated week: tasks of both areas, about half with a hard date in the next three days, some events. */
function world(rnd, now) {
  const db = reuseStatements(new Database(':memory:'));
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const task = db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, priority, created_at, updated_at, version)
    VALUES (?, ?, ?, ?, 30, ?, ?, ?, 0, 0, 1)`);
  for (let i = int(2, 12); i > 0; i--) {
    const dated = rnd() < 0.6;
    task.run(uid(), `Task ${i}`, rnd() < 0.5 ? 'work' : 'personal', int(1, 10) * 30,
      dated ? now + int(2, 72) * H : null, dated && rnd() < 0.7 ? 'hard' : 'soft', ['low', 'medium', 'high'][int(0, 2)]);
  }
  const event = db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at, updated_at, version) VALUES (?, ?, ?, ?, 0, 0, 1)');
  for (let i = int(0, 4); i > 0; i--) {
    const start = now + int(0, 48) * 30 * MIN;
    event.run(uid(), `Event ${i}`, start, start + int(1, 4) * 30 * MIN);
  }
  return db;
}

/** For each task with a hard date inside the horizon: its shortfall in the stored plan, in ms, as the check counts it. */
function shortfalls(db, now) {
  const horizon = horizonEndOf({ horizonDays: 7 }, now);
  const { blocks } = readPlan(db);
  const out = {};
  for (const t of db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress') AND deadline_kind = 'hard' AND deadline_ts > ? AND deadline_ts <= ?").all(now, horizon)) {
    out[t.id] = Math.max(0, leftOf(t) - timeBefore(blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countedFrom(t, now)));
  }
  return out;
}

test(`time off taken without force never leaves a hard date shorter (${SEEDS} seeds × 60 min, 120 min, tonight)`, async () => {
  const worse = [];
  const taken = { yes: 0, yes_but: 0, refused: 0, none: 0 };
  for (let s = 1; s <= SEEDS; s++) {
    for (const [k, query] of SPANS.entries()) {
      const rnd = seeded(5000 + s * 7 + k);
      // Any minute of a weekday, Monday to Friday.
      const now = MONDAY + Math.floor(rnd() * 5) * DAY + Math.floor(rnd() * 24 * 60) * MIN;
      const db = world(rnd, now);
      try {
        replan(db, 'tick', now, deps());
        const before = shortfalls(db, now);
        let reply;
        try {
          reply = takeTime(db, now, deps(), query);
        } catch (e) {
          // Tonight asked when the evening is over or there is none: nothing to take.
          if (!(e instanceof CheckError)) throw e;
          taken.none += 1;
          continue;
        }
        if (!reply.body.ok) {
          taken.refused += 1;
          assert.equal(reply.body.code, 'not_feasible');
          continue;
        }
        taken[reply.body.verdict] += 1;
        const after = shortfalls(db, now);
        for (const [id, ms] of Object.entries(after)) {
          if (ms > before[id]) worse.push(`seed ${s} ${JSON.stringify(query)} (${reply.body.verdict}): ${id} ${before[id] / MIN} → ${ms / MIN} min short`);
        }
      } finally {
        db.close();
      }
    }
    // better-sqlite3 releases a closed database's statements and buffers only from the event loop.
    await new Promise(setImmediate);
  }
  if (process.env.TIME_OFF_SEEN) console.log(JSON.stringify(taken));
  // The corpus reaches every answer: taken plainly, taken with a cost, and refused.
  assert.ok(taken.yes > 0 && taken.yes_but > 0 && taken.refused > 0, JSON.stringify(taken));
  assert.deepEqual(worse, [], `${worse.length} takes left a hard date shorter (${JSON.stringify(taken)})`);
});
