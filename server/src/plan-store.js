// The stored plan: blocks in schedule_blocks, one row in `plans` per plan that changed something,
// and the kv table (revision, plan_day, plan_dirty). A new plan is written as its differences
// from the stored one; when there are none, nothing at all is written. Takes the database as an
// argument; never imports ./db.js.

const MIN = 60 * 1000;
/** Plan rows kept for history; older ones are deleted when a new plan is stored. */
export const PLANS_KEPT = 20;

/** The value of `key`, or undefined. */
export function getKv(db, key) {
  return db.prepare('SELECT value FROM kv WHERE key = ?').get(key)?.value;
}

/** Store `value` under `key`; writes only when it differs. → whether anything was written */
export function setKv(db, key, value) {
  if (getKv(db, key) === value) return false;
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  return true;
}

/** → whether a row was removed */
export function deleteKv(db, key) {
  return db.prepare('DELETE FROM kv WHERE key = ?').run(key).changes > 0;
}

/** The number clients compare to learn whether anything changed. */
export function revision(db) {
  return Number(getKv(db, 'revision'));
}

/**
 * Pure. Whether an HTTP request below /api (`path` without the /api prefix) is a change that moves
 * the revision when it succeeds: any method but GET, HEAD and OPTIONS, outside /auth and /ai.
 */
export function countsAsWrite(method, path) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return false;
  return !/^\/(auth|ai)(\/|$)/.test(path);
}

/** → the new revision */
export function bumpRevision(db) {
  const next = revision(db) + 1;
  setKv(db, 'revision', String(next));
  return next;
}

/**
 * Pure. What turns `stored` into `planned`, compared by id. A row is updated when its start, end,
 * seq or locked differ. → { insert: block[], update: block[], remove: id[], moved_minutes }
 * moved_minutes: the minutes of updated blocks whose start changed.
 */
export function diffBlocks(stored, planned) {
  const before = new Map(stored.map((b) => [b.id, b]));
  const kept = new Set(planned.map((b) => b.id));
  const insert = [];
  const update = [];
  let moved = 0;
  for (const b of planned) {
    const old = before.get(b.id);
    if (!old) insert.push(b);
    else if (old.start_ts !== b.start_ts || old.end_ts !== b.end_ts || old.seq !== b.seq || Number(old.locked) !== Number(b.locked)) {
      update.push(b);
      if (old.start_ts !== b.start_ts) moved += b.end_ts - b.start_ts;
    }
  }
  return { insert, update, remove: stored.filter((b) => !kept.has(b.id)).map((b) => b.id), moved_minutes: Math.round(moved / MIN) };
}

/**
 * What an issue says apart from the passage of time. Kept: kind, task, block, shortfall, the end of
 * a deadline's window, the work required, and each option with the values the plan decides (a new
 * deadline at the end of a block, an estimate that fits, a task to defer). Dropped: whatever
 * follows from the window's edges, which move with the clock: where it starts (now), the end of
 * the horizon (now plus its days), what is in the way inside that window and for how many
 * minutes (an event that has passed leaves it; the top five change as minutes shrink), the
 * available minutes and the minutes a deferral frees.
 */
function substance(issue) {
  return {
    kind: issue.kind,
    task_id: issue.task_id,
    block_id: issue.block_id,
    shortfall_minutes: issue.shortfall_minutes,
    to: issue.kind === 'no_room_in_horizon' ? null : issue.window?.to,
    required_minutes: issue.window?.required_minutes,
    options: (issue.options ?? []).map(({ frees_minutes, ...o }) => o),
  };
}

/**
 * Pure. Whether two lists of issues say the same thing apart from the passage of time (see
 * `substance`), in the same order.
 */
export function sameIssues(a, b) {
  return a.length === b.length && JSON.stringify(a.map(substance)) === JSON.stringify(b.map(substance));
}

const latestPlan = (db) => db.prepare('SELECT * FROM plans ORDER BY created_at DESC, rowid DESC LIMIT 1').get();

/**
 * The stored plan, as GET /api/schedule returns it.
 * → { blocks: [{ id, task_id, start_ts, end_ts, seq, kind, locked, status }], health, issues, generatedAt, planId, shape, relaxed }
 * Blocks in start order (then id). Before any plan row exists: health {}, issues [], generatedAt and
 * planId null. `shape` and `relaxed` as the planner gave them; [] for a plan stored before P4.
 */
export function readPlan(db) {
  const blocks = db.prepare('SELECT id, task_id, start_ts, end_ts, seq, kind, locked, status FROM schedule_blocks ORDER BY start_ts, id').all();
  const plan = latestPlan(db);
  if (!plan) return { blocks, health: {}, issues: [], generatedAt: null, planId: null, shape: [], relaxed: [] };
  const { health, issues, shape = [], relaxed = [] } = JSON.parse(plan.summary);
  return { blocks, health, issues, generatedAt: plan.created_at, planId: plan.id, shape, relaxed };
}

/**
 * What the next plan with day shape on reads from the newest stored plan: its shape rows (a break
 * in progress is kept), the blocks that had ended a short while ago when it was made, and what it
 * relaxed. → { shape, past, relaxed }, each [] when there is none
 */
export function planMemory(db) {
  const plan = latestPlan(db);
  const { shape = [], past = [], relaxed = [] } = plan ? JSON.parse(plan.summary) : {};
  return { shape, past, relaxed };
}

/**
 * The current plan, as GET /api/status describes it. Every value is null before the first plan.
 * → { id, generated_at, reason, duration_ms, moved_minutes, issues: <count> }
 */
export function planStatus(db) {
  const plan = latestPlan(db);
  if (!plan) return { id: null, generated_at: null, reason: null, duration_ms: null, moved_minutes: null, issues: null };
  const summary = JSON.parse(plan.summary);
  return {
    id: plan.id, generated_at: plan.created_at, reason: plan.reason, duration_ms: plan.duration_ms,
    moved_minutes: summary.moved_minutes, issues: summary.issues.length,
  };
}

/** Shape rows that have not ended by `now`, as text: a row that only ended changes nothing. */
const liveShape = (shape = [], now) => JSON.stringify(shape.filter((r) => r.end_ts > now));

/**
 * Write `plan` ({ blocks, health, issues, shape?, relaxed?, past? }) in one transaction. When no block
 * differs and health, issues, the shape rows that have not ended and what was relaxed equal the
 * current plan's, nothing is written at all. With `clock` (a replan nothing
 * but the clock asked for: the tick, a calendar sync, start-up) issues only need to say the same
 * apart from the passage of time (`sameIssues`), and the stored issues are kept as they were; so a
 * plan that only grew older is not stored again every time the clock is looked at. After a change
 * made through the API they are compared exactly, so the reply shows every reason as it is now. Otherwise: one `plans` row;
 * removed rows deleted, then changed rows updated (plan_id only when start or end changed), then
 * new rows inserted; plans beyond the newest PLANS_KEPT deleted.
 * → { changed, planId, counts: { blocks, inserted, updated, removed }, moved_minutes }
 */
export function storePlan(db, plan, { reason, now, durationMs, makeId, clock = false }) {
  return db.transaction(() => {
    const stored = db.prepare('SELECT id, task_id, start_ts, end_ts, seq, locked FROM schedule_blocks').all();
    const diff = diffBlocks(stored, plan.blocks);
    const counts = { blocks: plan.blocks.length, inserted: diff.insert.length, updated: diff.update.length, removed: diff.remove.length };
    const current = latestPlan(db);
    const summary = current && JSON.parse(current.summary);
    const same = current && !diff.insert.length && !diff.update.length && !diff.remove.length
      && JSON.stringify(summary.health) === JSON.stringify(plan.health)
      && liveShape(summary.shape, now) === liveShape(plan.shape, now)
      && JSON.stringify(summary.relaxed ?? []) === JSON.stringify(plan.relaxed ?? [])
      && (clock ? sameIssues(summary.issues, plan.issues) : JSON.stringify(summary.issues) === JSON.stringify(plan.issues));
    if (same) return { changed: false, planId: current.id, counts, moved_minutes: 0 };

    const planId = makeId();
    db.prepare('INSERT INTO plans (id, created_at, reason, summary, duration_ms) VALUES (?, ?, ?, ?, ?)').run(
      planId, now, reason, JSON.stringify({
        health: plan.health, issues: plan.issues, counts, moved_minutes: diff.moved_minutes,
        // Written only when there is something: a plan without them reads as before P4.
        ...(plan.shape?.length ? { shape: plan.shape } : {}), ...(plan.relaxed?.length ? { relaxed: plan.relaxed } : {}),
        // The blocks that ended a short while ago, with day shape on: once no longer stored, the
        // next plan still counts them in their session. Not compared: they only age.
        ...(plan.past?.length ? { past: plan.past } : {}),
      }), durationMs,
    );
    const remove = db.prepare('DELETE FROM schedule_blocks WHERE id = ?');
    for (const id of diff.remove) remove.run(id);
    const before = new Map(stored.map((b) => [b.id, b]));
    const update = db.prepare('UPDATE schedule_blocks SET start_ts = @start_ts, end_ts = @end_ts, seq = @seq, locked = @locked WHERE id = @id');
    const placed = db.prepare('UPDATE schedule_blocks SET plan_id = ? WHERE id = ?');
    for (const b of diff.update) {
      update.run({ id: b.id, start_ts: b.start_ts, end_ts: b.end_ts, seq: b.seq, locked: Number(b.locked) });
      const old = before.get(b.id);
      if (old.start_ts !== b.start_ts || old.end_ts !== b.end_ts) placed.run(planId, b.id);
    }
    const insert = db.prepare(`INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq, locked, plan_id)
      VALUES (@id, @task_id, @start_ts, @end_ts, @seq, @locked, @plan_id)`);
    for (const b of diff.insert) insert.run({ id: b.id, task_id: b.task_id, start_ts: b.start_ts, end_ts: b.end_ts, seq: b.seq, locked: Number(b.locked), plan_id: planId });
    db.prepare(`DELETE FROM plans WHERE id NOT IN (SELECT id FROM plans ORDER BY created_at DESC, rowid DESC LIMIT ${PLANS_KEPT})`).run();
    return { changed: true, planId, counts, moved_minutes: diff.moved_minutes };
  })();
}
