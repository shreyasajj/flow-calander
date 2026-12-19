// What would reopen each parked item (docs/ROADMAP.md, "Parked, and what reopens each"; SCHEDULING.md
// §10), read from rows Flow already keeps. Reads only: every query is a SELECT, and nothing here starts
// a server, plans, says anything or reaches the network. Numbers only: no title, name, note, place or
// reason text is returned, so a reading can be shown to anyone. A table or column this schema lacks makes
// that reading unavailable, never a throw (an older database, or a newer one).

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
/** The window of every "in the last N days" reading. */
export const WINDOW_DAYS = 28;
/** recall_misses: enough with this many searches; fired at this share of misses. */
export const RECALL_SEARCHES = 20;
export const RECALL_MISS_SHARE = 0.25;
/** memory_size: fired at this many memories. */
export const MEMORY_SIZE = 5000;
/** Candidate 2 (links between ideas) needs recall_misses fired and this many project ideas or memories. */
export const IDEAS_TO_LINK = 20;
export const MEMORIES_TO_LINK = 200;
/** untold_give_ups: fired (candidate 6) at this many; one or more is read beside the last call's named residual causes. */
export const UNTOLD_FIRES = 2;
/** plan_cost, plan_churn, hard_misses: enough with this many plans kept. */
export const PLANS_ENOUGH = 10;
/** plan_cost: fired when the highest but one is over this. */
export const PLAN_COST_MS = 200;
/** plan_churn: a plan that moved more than this many minutes; fired when more than this share did. */
export const CHURN_MINUTES = 60;
export const CHURN_SHARE = 0.2;
/** pins: fired above this many in the window (twice a week). */
export const PINS_FIRE = 8;
/** session_length: enough with this many; fired when the median is under or over these shares of the preferred length. */
export const SESSIONS_ENOUGH = 12;
export const SESSION_LOW = 0.7;
export const SESSION_HIGH = 1.3;
/** kept_blocks_cost: fired at this many fixed dates lost after a "now" that was not firm. */
export const KEPT_BLOCKS_FIRES = 2;
/** db_size: fired at this many bytes (64 MB): from here the daily check reads only the copy's header (backup.js CHECK_BYTES). */
export const DB_SIZE_BYTES = 64 * 1024 * 1024;
/** margin_at_cap: a learned margin at or above this percent. */
export const MARGIN_CAP = 150;
/** Days ahead within which a project has time planned (portfolio.js, the mark no_time_ahead). */
const AHEAD_DAYS = 7;
const HARD_MISSES = new Set(['hard_deadline_miss', 'window_too_small']);
/** A plan's reason that is Flow's own: a dotted word (task.changed), or one of the dotless ones replan is called with. */
const REASON = /^[a-z_]+\.[a-z_.]+$/;
export const DOTLESS_REASONS = new Set(['manual', 'federation', 'startup', 'tick', 'retry']);
/** The start of the window that ends at `now`. */
const since = (now) => now - WINDOW_DAYS * DAY;

/** The ids, in the order they are read and printed. */
export const TRIGGER_IDS = ['recall_misses', 'memory_size', 'untold_give_ups', 'plan_cost', 'plan_churn', 'hard_misses', 'pins', 'session_length', 'margin_at_cap', 'no_time_ahead', 'resets', 'model_reached', 'kept_blocks_cost', 'db_size'];

const UNAVAILABLE = { unavailable: true };
/** Whether `table` has every one of `columns`. */
const has = (db, table, columns) => {
  const present = new Set(db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table).map((c) => c.name));
  return present.size > 0 && columns.every((c) => present.has(c));
};
const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
/** Each task and date said "no longer fits" in the window, with when it was first said; read once per reading of all (two readings use it). */
const atRiskSaid = (db, now, shared) => {
  shared.atRisk ??= db.prepare("SELECT subject_id, fact, MIN(sent_at) AS at FROM nudges WHERE kind = 'at_risk' AND sent_at IS NOT NULL AND sent_at >= ? GROUP BY subject_id, fact").all(since(now));
  return shared.atRisk;
};
const dateKey = (r) => JSON.stringify([r.subject_id, r.fact]);
/** Every last call said, by task and date: [{ sent_at, n, reason }] (n: the row's order of writing). Read once, as above. */
const lastCallsSaid = (db, shared) => {
  if (!shared.calls) {
    shared.calls = new Map();
    for (const r of db.prepare("SELECT subject_id, fact, sent_at, rowid AS n, reason FROM nudges WHERE kind = 'last_call' AND sent_at IS NOT NULL").all()) {
      const key = dateKey(r);
      if (!shared.calls.has(key)) shared.calls.set(key, []);
      shared.calls.get(key).push(r);
    }
  }
  return shared.calls;
};
/** The kept plans' summaries, oldest first: { ms, reason, moved, issues }. A summary that does not read is skipped. */
const plansOf = (db) => db.prepare('SELECT reason, summary, duration_ms FROM plans ORDER BY created_at').all().flatMap((p) => {
  try {
    const s = JSON.parse(p.summary);
    return [{ ms: p.duration_ms, reason: p.reason, moved: Number(s.moved_minutes) || 0, issues: Array.isArray(s.issues) ? s.issues : [] }];
  } catch {
    return [];
  }
});

/** Each reading: [id, parks, needs ({ table: [columns] }), read(db, now, options) → { value, enough, fired }, reopens]. */
const READINGS = [
  ['recall_misses', [1, 2], { kv: ['key', 'value'] }, (db) => {
    const get = (key) => Number(db.prepare('SELECT value FROM kv WHERE key = ?').get(key)?.value) || 0;
    const value = { searches: get('memory_searches'), misses: get('memory_misses') };
    const enough = value.searches >= RECALL_SEARCHES;
    return { value, enough, fired: enough && value.misses / value.searches >= RECALL_MISS_SHARE };
  }, `a quarter of the memory searches find nothing, over ${RECALL_SEARCHES} searches`],
  ['memory_size', [1, 2], { memories: ['id'], projects: ['status'] }, (db) => {
    const memories = db.prepare('SELECT COUNT(*) AS n FROM memories').get().n;
    // Project ideas, for candidate 2 (links between a new idea and earlier ones): read beside recall_misses.
    const ideas = db.prepare("SELECT COUNT(*) AS n FROM projects WHERE status = 'idea'").get().n;
    return { value: { memories, ideas }, enough: true, fired: memories >= MEMORY_SIZE };
  }, `${MEMORY_SIZE} memories; for candidate 2, ${IDEAS_TO_LINK} project ideas or ${MEMORIES_TO_LINK} memories once recall_misses fired`],
  ['untold_give_ups', [6, 12], { nudges: ['kind', 'subject_id', 'fact', 'sent_at'] }, (db, now, { shared }) => {
    // An upper bound: a task made already too late for its date is counted too.
    const said = atRiskSaid(db, now, shared);
    // The first last call said for each task and date: one said before the at-risk told it.
    const calls = lastCallsSaid(db, shared);
    const untold = said.filter((r) => !(calls.get(dateKey(r)) ?? []).some((c) => c.sent_at < r.at)).length;
    return { value: { at_risk_said: said.length, untold }, enough: true, fired: untold >= UNTOLD_FIRES };
  }, `${UNTOLD_FIRES} dates given up with no last call before (an upper bound); 1 or more: read beside the last call's named residual causes`],
  ['plan_cost', [4], { plans: ['summary', 'duration_ms', 'created_at'] }, (db) => {
    const ms = plansOf(db).map((p) => p.ms).sort((a, b) => b - a);
    const enough = ms.length >= PLANS_ENOUGH;
    return { value: { plans: ms.length, second_highest_ms: ms[1] ?? 0 }, enough, fired: enough && ms[1] > PLAN_COST_MS };
  }, `the highest plan time but one over ${PLAN_COST_MS} ms, over ${PLANS_ENOUGH} plans`],
  ['plan_churn', [4], { plans: ['summary', 'reason', 'created_at'] }, (db) => {
    const plans = plansOf(db);
    const over = plans.filter((p) => p.moved > CHURN_MINUTES);
    const by = {};
    // A reason is Flow's own word (task.changed, tick): any other is counted as other, so no text leaves.
    for (const p of over) {
      const reason = REASON.test(p.reason) || DOTLESS_REASONS.has(p.reason) ? p.reason : 'other';
      by[reason] = (by[reason] ?? 0) + 1;
    }
    const enough = plans.length >= PLANS_ENOUGH;
    return { value: { plans: plans.length, over: over.length, over_by_reason: by }, enough, fired: enough && over.length > plans.length * CHURN_SHARE };
  }, `more than one plan in five moving over ${CHURN_MINUTES} minutes (an upper bound: the owner's own changes count too)`],
  ['hard_misses', [4], { plans: ['summary', 'created_at'] }, (db) => {
    const plans = plansOf(db);
    const missed = plans.filter((p) => p.issues.some((i) => HARD_MISSES.has(i?.kind))).length;
    return { value: { plans: plans.length, with_hard_miss: missed }, enough: plans.length >= PLANS_ENOUGH, fired: false };
  }, 'never by itself: read beside the corpus count of false infeasibility'],
  ['pins', [4], { journal: ['verb', 'ts', 'undone_at'] }, (db, now) => {
    const pins = db.prepare("SELECT COUNT(*) AS n FROM journal WHERE verb = 'block.pin' AND ts >= ? AND undone_at IS NULL").get(since(now)).n;
    return { value: { pins }, enough: true, fired: pins > PINS_FIRE };
  }, `more than ${PINS_FIRE} pins in ${WINDOW_DAYS} days (block moves are not journaled apart)`],
  ['session_length', [9, 10], { focus_sessions: ['ended_how', 'interruptions', 'ended_at', 'active_ms'] }, (db, now, { preferredFocusMinutes }) => {
    // Stopped by the owner, uninterrupted: not ended by marking the task done (the work ran out, not the
    // owner's length; counted apart), nor lapsed, abandoned or closed by the clock.
    const minutes = db.prepare("SELECT active_ms FROM focus_sessions WHERE ended_how = 'ended' AND interruptions = 0 AND ended_at >= ?").all(since(now)).map((s) => s.active_ms / MIN);
    const done = db.prepare("SELECT COUNT(*) AS n FROM focus_sessions WHERE ended_how = 'done' AND interruptions = 0 AND ended_at >= ?").get(since(now)).n;
    const enough = minutes.length >= SESSIONS_ENOUGH;
    const m = minutes.length ? Math.round(median(minutes)) : 0;
    return { value: { sessions: minutes.length, median_minutes: m, preferred_minutes: preferredFocusMinutes, ended_by_done: done }, enough, fired: enough && (m < preferredFocusMinutes * SESSION_LOW || m > preferredFocusMinutes * SESSION_HIGH) };
  }, `the median uninterrupted session under ${SESSION_LOW * 100}% or over ${SESSION_HIGH * 100}% of the preferred length, over ${SESSIONS_ENOUGH} sessions`],
  ['margin_at_cap', [8, 10], { learned: ['percent'] }, (db) => {
    const row = db.prepare('SELECT COUNT(*) AS rows, SUM(percent >= ?) AS at_cap FROM learned').get(MARGIN_CAP);
    return { value: { rows: row.rows, at_cap: row.at_cap ?? 0 }, enough: row.rows > 0, fired: (row.at_cap ?? 0) > 0 };
  }, `a learned margin at ${MARGIN_CAP}%`],
  ['no_time_ahead', [3], { projects: ['id', 'status'], tasks: ['project_id', 'status', 'deadline_ts', 'waiting_since', 'duration_minutes', 'done_minutes'], schedule_blocks: ['task_id', 'start_ts', 'end_ts'] }, (db, now) => {
    // portfolio.js marksOf, read here: an active project with open undated work not waiting and no stored block from now to seven days ahead.
    const active = db.prepare("SELECT id FROM projects WHERE status = 'active'").all();
    const free = db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE project_id = ? AND status IN ('todo', 'in_progress') AND deadline_ts IS NULL AND waiting_since IS NULL
      AND duration_minutes > done_minutes`);
    const ahead = db.prepare(`SELECT 1 FROM schedule_blocks b JOIN tasks t ON t.id = b.task_id WHERE t.project_id = ? AND b.end_ts > ? AND b.start_ts < ? LIMIT 1`);
    const none = active.filter((p) => free.get(p.id).n > 0 && !ahead.get(p.id, now, now + AHEAD_DAYS * DAY)).length;
    return { value: { active_projects: active.length, no_time_ahead: none }, enough: active.length > 0, fired: false };
  }, 'never by itself: compare two readings a week apart'],
  ['resets', [7], { journal: ['verb', 'ts'] }, (db, now) => {
    const resets = db.prepare("SELECT COUNT(*) AS n FROM journal WHERE verb = 'day.reset' AND ts >= ?").get(since(now)).n;
    return { value: { resets }, enough: true, fired: false };
  }, 'never by itself: context for the owner\'s report'],
  ['model_reached', [5], { journal: ['verb', 'ts'] }, (db, now) => {
    // The last answer of the model is kept in memory only; a capture sorted is the trace that stays.
    const sorted = db.prepare("SELECT COUNT(*) AS n FROM journal WHERE verb = 'capture.sort' AND ts >= ?").get(since(now)).n;
    return { value: { sorted }, enough: true, fired: false };
  }, `never by itself: whether a model sorted a capture in ${WINDOW_DAYS} days; 0 can also mean auto-create is off`],
  ['kept_blocks_cost', [12], { nudges: ['kind', 'subject_id', 'fact', 'sent_at', 'reason'] }, (db, now, { shared }) => {
    // A fixed date said "no longer fits" in the window whose newest last call before it was a "now"
    // that was not firm: the freeze window kept other blocks where they were (an upper bound: the
    // planner is not asked again whether moving them would have kept the date).
    const lost = atRiskSaid(db, now, shared);
    const calls = lastCallsSaid(db, shared);
    const terms = (reason) => {
      const list = JSON.parse(reason);
      if (!Array.isArray(list)) throw new TypeError('not a list of terms');
      return list;
    };
    let cost = 0;
    for (const r of lost) {
      // The newest said before the date was given up (of two said at once, the one written last).
      let last = null;
      for (const c of calls.get(dateKey(r)) ?? []) if (c.sent_at < r.at && (!last || c.sent_at > last.sent_at || (c.sent_at === last.sent_at && c.n > last.n))) last = c;
      if (!last) continue;
      const latest = terms(last.reason).find((t) => t?.term === 'latest_start');
      if (latest?.now === true && latest.firm === false) cost += 1;
    }
    return { value: { at_risk_said: lost.length, lost_after_now_not_firm: cost }, enough: true, fired: cost >= KEPT_BLOCKS_FIRES };
  }, `${KEPT_BLOCKS_FIRES} fixed dates in ${WINDOW_DAYS} days given up after a last call "start now" that was not firm (an upper bound)`],
  ['db_size', [13], {}, (db) => {
    const bytes = db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true });
    return { value: { bytes }, enough: true, fired: bytes >= DB_SIZE_BYTES };
  }, `the database at ${DB_SIZE_BYTES / 1024 / 1024} MB`],
];

/**
 * What each parked item's trigger reads on this database, from rows Flow already keeps. Reads only.
 * → [{ id, parks, value: { … numbers only … }, enough: boolean, fired: boolean, reopens: string }]
 */
export function readTriggers(db, now, { preferredFocusMinutes }) {
  const shared = {};
  return READINGS.map(([id, parks, needs, read, reopens]) => {
    const ready = Object.entries(needs).every(([table, columns]) => has(db, table, columns));
    let got = { value: UNAVAILABLE, enough: false, fired: false };
    // A column or a reason that does not read makes the reading unavailable, never a throw.
    try {
      if (ready) got = read(db, now, { preferredFocusMinutes, shared });
    } catch {
      got = { value: UNAVAILABLE, enough: false, fired: false };
    }
    return { id, parks, value: got.value, enough: got.enough, fired: got.fired, reopens };
  });
}

const said = (value) => Object.entries(value).map(([k, v]) => (v && typeof v === 'object' ? `${k.replace(/_/g, ' ')} ${JSON.stringify(v)}` : v === true ? k : `${k.replace(/_/g, ' ')} ${v}`)).join(', ');

/** One line per reading: "fired" | "not fired" | "not enough to say", the item, the numbers, the threshold. */
export function triggerLines(readings) {
  return readings.map((r) => `${r.fired ? 'fired' : r.enough ? 'not fired' : 'not enough to say'}: ${r.id} (parks ${r.parks.join(', ')}): ${said(r.value)}; reopens at: ${r.reopens}`);
}
