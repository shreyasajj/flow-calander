// The shape of a day (docs/SCHEDULING.md §8): sessions of focused work with a break after each, and
// what a plan holds that is not work — rows the calendar shows between and around blocks (travel,
// recovery). Pure, like plan.js: no database, no clock.
//
// With rules, the planner keeps a timeline: every block in start order, whatever its area (one
// person, one timeline), including blocks that ended a short while ago. Blocks less than 15 minutes
// apart form a streak (a session). Where a piece may go is narrowed by its neighbours on the
// timeline, by rules on the gap between blocks; carried blocks are never judged by them.
import { horizonEndOf, mergeIntervals, subtractBusy, firstEndingAfter, cut, contains, clipWindows, GRID_MS } from './plan.js';

const MIN = 60 * 1000;
/** Blocks closer than this are one streak. */
export const STREAK_GAP_MS = 15 * MIN;
const ceilGrid = (t) => Math.ceil(t / GRID_MS) * GRID_MS;

/** A task's way there and back, in ms. → { before, after } */
export const travelOf = (task) => ({ before: (task?.travel_before_minutes ?? 0) * MIN, after: (task?.travel_after_minutes ?? 0) * MIN });

/**
 * The rules of a day's shape in ms, from the planner's `shape` input (minutes):
 * { focus: { preferred, min, max }, recovery: { minutes, min } } → { preferred, min, max, recovery, recoveryMin }
 */
export function rulesOf(shape) {
  return {
    preferred: shape.focus.preferred * MIN,
    min: shape.focus.min * MIN,
    max: shape.focus.max * MIN,
    recovery: shape.recovery.minutes * MIN,
    recoveryMin: shape.recovery.min * MIN,
    // Absent: no transition gaps, no small-task pass. `group: false` turns grouping off and
    // `ladder: false` the relaxation ladder (tests).
    transition: shape.transition,
    smallTask: (shape.smallTask ?? 0) * MIN,
    group: shape.group !== false,
    ladder: shape.ladder !== false,
  };
}

const areaOf = (task) => (task.category === 'personal' ? 'personal' : 'work');

/**
 * The transition from task A to task B, in minutes, by the costs `transition` ({ sameContext,
 * fallback, pairs: { 'from>to': minutes } }): 0 between two blocks of one task (the activity goes
 * on); else 0 when they share a project; else 0 when either kind
 * is unknown and they share an area; else the pair A>B; else A>*; else *>B; else `sameContext` when
 * the kinds are equal; else `fallback`. No costs: 0.
 */
export function transitionMinutes(transition, a, b) {
  if (!transition) return 0;
  if (a.id !== undefined && a.id === b.id) return 0;
  if (a.project_id != null && a.project_id === b.project_id) return 0;
  const ka = a.context ?? null;
  const kb = b.context ?? null;
  if ((ka === null || kb === null) && areaOf(a) === areaOf(b)) return 0;
  // By the two kinds alone from here, so it is worked out once per pair of kinds (the planner asks
  // for every neighbour of every piece it tries).
  let byFrom = kindCosts.get(transition);
  if (!byFrom) kindCosts.set(transition, (byFrom = new Map()));
  let byTo = byFrom.get(ka);
  if (!byTo) byFrom.set(ka, (byTo = new Map()));
  let minutes = byTo.get(kb);
  if (minutes === undefined) {
    const { pairs = {} } = transition;
    const pair = (k) => pairs[k] ?? null;
    minutes = (ka && kb && pair(`${ka}>${kb}`)) ?? (ka && pair(`${ka}>*`)) ?? (kb && pair(`*>${kb}`)) ?? (ka && ka === kb ? transition.sameContext : transition.fallback);
    byTo.set(kb, minutes);
  }
  return minutes;
}

/** Transition costs by pair of kinds, per transition table. */
const kindCosts = new WeakMap();

/** Remove [s, e) from a sorted, disjoint list exactly (no rounding to the grid). */
export function cutExact(list, s, e) {
  let i = firstEndingAfter(list, s);
  while (i < list.length && list[i][0] < e) {
    const [a, b] = list[i];
    const parts = [];
    if (a < s) parts.push([a, s]);
    if (e < b) parts.push([e, b]);
    list.splice(i, 1, ...parts);
    i += parts.length;
  }
}

/** Index of the first entry of the timeline that starts at or after `t`. */
function lowerBound(timeline, t) {
  let lo = 0;
  let hi = timeline.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (timeline[mid].start_ts < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Index of the first block of the streak holding entry `i`. */
function streakFirst(timeline, i) {
  let j = i;
  while (j > 0 && timeline[j].start_ts - timeline[j - 1].end_ts < STREAK_GAP_MS) j -= 1;
  return j;
}

/** Index of the last block of the streak holding entry `i`. */
function streakLast(timeline, i) {
  let j = i;
  while (j + 1 < timeline.length && timeline[j + 1].start_ts - timeline[j].end_ts < STREAK_GAP_MS) j += 1;
  return j;
}

/** Streaks of a sorted timeline: [{ first, last (indexes), start, end, blocks }]. */
export function streaksOf(timeline) {
  const out = [];
  for (let i = 0; i < timeline.length; i = out.at(-1).last + 1) {
    const last = streakLast(timeline, i);
    out.push({ first: i, last, start: timeline[i].start_ts, end: timeline[last].end_ts, blocks: timeline.slice(i, last + 1) });
  }
  return out;
}

/**
 * The gap two neighbouring blocks need apart from any break, in ms: the largest of the way back
 * from A, the way to B and the transition from A's kind of activity to B's. Never a sum.
 */
export function needBetween(rules, a, b) {
  // Read in place rather than through travelOf: the planner asks this for every piece it tries.
  const transition = a.task && b.task ? transitionMinutes(rules.transition, a.task, b.task) * MIN : 0;
  return Math.max((a.task?.travel_after_minutes ?? 0) * MIN, (b.task?.travel_before_minutes ?? 0) * MIN, transition);
}

/**
 * The planner's working state for one run with rules: the free lists (`free`, on the grid, less
 * events and every kind of busy time; `pads`, exact, where a way there or back may lie), the
 * timeline and what each task has left.
 * → ctx used by placeShaped and occupy
 */
export function shapeContext({ rules, free, pads, remaining, days }) {
  return { rules, free, pads, remaining, days, timeline: [], lastEnd: new Map(), rec: rules.recovery };
}

/** Put a block on the timeline (carried, past or placed): it is cut from the free lists. */
export function occupy(ctx, task, s, e, { past = false } = {}) {
  ctx.timeline.splice(lowerBound(ctx.timeline, s), 0, { start_ts: s, end_ts: e, task });
  if (past || !task) return;
  for (const list of [ctx.free.work, ctx.free.personal]) cut(list, s, e);
  for (const list of [ctx.pads.work, ctx.pads.personal]) cutExact(list, s, e);
  ctx.lastEnd.set(task.id, Math.max(ctx.lastEnd.get(task.id) ?? -Infinity, e));
}

/** Whether the task of a timeline entry has nothing left after it. */
const finishedAt = (ctx, entry) => entry.task !== undefined && ctx.remaining.get(entry.task.id) === 0 && ctx.lastEnd.get(entry.task.id) <= entry.end_ts;

/**
 * Whether a piece [s, e) of `task` keeps the rules with its neighbours: `start` is the first start
 * of its streak (L's when it continues it), N the next block on the timeline (index `n`), `needN`
 * the gap the piece needs before N (needBetween). Positional: it runs for every piece tried.
 */
function keeps(ctx, task, s, e, start, n, finishing, pads, before, after, needN) {
  const { rules, timeline } = ctx;
  if (!contains(pads, s - before, e + after)) return false;
  const finished = finishing && !(ctx.lastEnd.get(task.id) > e);
  const N = timeline[n];
  if (N && N.start_ts - e < STREAK_GAP_MS) {
    // It joins N's streak: the whole is within the maximum, past the preferred length only to
    // finish a task, and the block after it still gets its break.
    if (N.start_ts - e < needN) return false;
    const last = streakLast(timeline, n);
    const len = timeline[last].end_ts - start;
    if (len > rules.max || (len > rules.preferred && !finishedAt(ctx, timeline[last]))) return false;
    const M = timeline[last + 1];
    return !(M && len >= rules.min && M.start_ts - timeline[last].end_ts < ctx.rec);
  }
  const len = e - start;
  if (len > rules.max || (len > rules.preferred && !finished)) return false;
  return !(N && N.start_ts - e < Math.max(needN, len >= rules.min ? ctx.rec : 0));
}

/**
 * The piece of `task` that may go in the free interval [a, b), from `from` on: continuing the
 * streak before it when the rules allow, else starting a new one after the gap it needs; capped
 * at the preferred length (the maximum when that finishes the task); leaving the block after it
 * its gap; at most `cap` long and ending by `until` (a day's budget). The minimum-block arithmetic is
 * applied inside. → [s, e] or null
 */
function pieceIn(ctx, task, [a, b], from, need, m, pads, { before, after }, { cap = Infinity, until = Infinity } = {}) {
  const { rules, timeline } = ctx;
  let s0 = ceilGrid(Math.max(a, from));
  if (s0 >= b) return null;
  const [pa, pb] = pads[firstEndingAfter(pads, s0)]; // the free list lies inside the padding list
  s0 = Math.max(s0, ceilGrid(pa + before));
  // Every end tried lies within `room`: a start from which the minimum block does not fit there
  // cannot give a piece. Ruled out before anything is asked of the neighbours (most intervals a
  // task with no room left walks are the breaks between sessions, which end before it would start).
  const room = Math.min(b, pb - after, until);
  if (room - s0 < m) return null;
  const n = lowerBound(timeline, s0);
  const self = { task };
  // The starts to try (at most two: continuing the streak before, then a new one), each with the
  // first start of its streak (null: its own). Scratch arrays, not new ones: this runs for every
  // piece the planner tries.
  let tries = 0;
  if (n > 0) {
    const L = timeline[n - 1];
    const first = streakFirst(timeline, n - 1);
    const long = L.end_ts - timeline[first].start_ts >= rules.min;
    // Continue L's streak only while it stays within the preferred length with this piece's minimum block.
    const near = s0 - L.end_ts < STREAK_GAP_MS && s0 + m - timeline[first].start_ts <= rules.preferred;
    // A new streak starts no earlier than the streak gap after L (and its break, after a long one).
    if (!near && room - Math.max(s0, ceilGrid(L.end_ts + Math.max(STREAK_GAP_MS, long ? ctx.rec : 0))) < m) return null;
    const need0 = needBetween(rules, L, self);
    if (near && s0 - L.end_ts >= need0) {
      STARTS[tries] = s0;
      FIRSTS[tries++] = timeline[first].start_ts;
    }
    STARTS[tries] = Math.max(s0, ceilGrid(L.end_ts + Math.max(STREAK_GAP_MS, need0, long ? ctx.rec : 0)));
    FIRSTS[tries++] = null;
  } else {
    STARTS[tries] = s0;
    FIRSTS[tries++] = null;
  }
  if (room - STARTS[0] < m) return null; // the starts only grow
  const N = timeline[n];
  const needN = N ? needBetween(rules, self, N) : 0;
  for (let i = 0; i < tries; i++) {
    const s = STARTS[i];
    const start = FIRSTS[i] ?? s;
    let eMax = Math.min(b, pb - after, s + need);
    eMax = Math.min(eMax, s + need <= start + rules.max ? start + rules.max : start + rules.preferred, until, s + cap);
    // When the free time ends before the task can be finished, the preferred length is the cap.
    ENDS[0] = eMax;
    ENDS[1] = Math.min(eMax, start + rules.preferred);
    let ends = 2;
    if (N) {
      const apart = Math.min(eMax, N.start_ts - Math.max(STREAK_GAP_MS, needN));
      ENDS[2] = Math.min(eMax, N.start_ts - Math.max(STREAK_GAP_MS, needN, ctx.rec));
      ENDS[3] = apart;
      ENDS[4] = Math.min(apart, start + rules.min - GRID_MS);
      ends = 5;
    }
    for (let j = 0; j < ends; j++) {
      let take = Math.min(ENDS[j] - s, need);
      if (take < need && need - take < m) take = need - m;
      if (take < m) continue;
      if (keeps(ctx, task, s, s + take, start, n, take === need, pads, before, after, needN)) return [s, s + take];
    }
  }
  return null;
}
/** pieceIn's scratch: the starts it tries, their streaks' first starts, and the ends. */
const STARTS = [0, 0];
const FIRSTS = [null, null];
const ENDS = [0, 0, 0, 0, 0];

/**
 * Place `need` ms of `task` by the rules, from `from` on, into its area's free time: each piece as
 * pieceIn finds it, put on the timeline and cut from both areas' lists.
 * → { pieces, left }
 */
export function placeShaped(ctx, task, need, from, limited = false) {
  const pieces = [];
  let left = need;
  for (let piece = left > 0 && nextPiece(ctx, task, left, from, limited); piece; piece = left > 0 && nextPiece(ctx, task, left, piece[1], limited)) {
    const [s, e] = piece;
    pieces.push(piece);
    left -= e - s;
    ctx.remaining.set(task.id, left);
    occupy(ctx, task, s, e);
  }
  return { pieces, left };
}

/**
 * The next piece of `task` placeShaped would place, from `from` on, without placing it. `limited`:
 * each piece takes at most what is left of its day's budget and ends with the day; a day whose
 * budget is below the minimum block is skipped. → [s, e] or null
 */
export function nextPiece(ctx, task, need, from, limited = false) {
  const area = task.category === 'personal' ? 'personal' : 'work';
  const own = ctx.free[area];
  const m = Math.min(task.min_chunk_minutes * MIN, need);
  let at = from;
  for (let i = firstEndingAfter(own, at); i < own.length;) {
    let limits;
    if (limited) {
      const day = dayAt(ctx, ceilGrid(Math.max(own[i][0], at)));
      const budget = day && budgetOf(ctx, day);
      if (day && budget < m) {
        at = day.to;
        i = firstEndingAfter(own, at);
        continue;
      }
      if (day) limits = { cap: budget, until: day.to };
    }
    // An interval shorter than the minimum block cannot hold a piece, whatever its neighbours.
    const piece = own[i][1] - ceilGrid(Math.max(own[i][0], at)) >= m && pieceIn(ctx, task, own[i], at, need, m, ctx.pads[area], travelOf(task), limits);
    if (piece) return piece;
    if (limits && limits.until < own[i][1]) at = limits.until; // the rest of the interval is another day
    else i += 1;
  }
  return null;
}

// ---------- the utilisation target ----------

const floor15 = (ms) => Math.floor(ms / (15 * MIN)) * 15 * MIN;

/**
 * The days of the target, each with the discretionary time still ahead in it: personal and
 * discretionary windows (`personal`, the area list of personal tasks) from the grid-rounded now,
 * less events and busy time. Days at 100% have no target and are left out.
 * → [{ from, to, percent, disc: [[s, e]], open (ms) }] in time order
 */
export function targetDays({ days, personal, hard, now }) {
  return days.filter((d) => d.percent < 100).map((d) => {
    const disc = clipWindows(personal, Math.max(d.from, ceilGrid(now)), d.to).flatMap(([s, e]) => subtractBusy(s, e, hard).map((f) => [f.start, f.end]));
    return { from: d.from, to: d.to, percent: d.percent, disc, open: disc.reduce((sum, [s, e]) => sum + e - s, 0) };
  }).sort((a, b) => a.from - b.from);
}

/** The target day holding `t`, or undefined. */
function dayAt(ctx, t) {
  return ctx.days?.find((d) => d.from <= t && t < d.to);
}

/** What is left of a day's budget: its share of the open time, less every block planned in it. In ms. */
export function budgetOf(ctx, day) {
  let planned = 0;
  for (let i = lowerBound(ctx.timeline, day.from - 12 * 60 * MIN); i < ctx.timeline.length && ctx.timeline[i].start_ts < day.to; i++) {
    const b = ctx.timeline[i];
    for (const [s, e] of day.disc) planned += Math.max(0, Math.min(e, b.end_ts) - Math.max(s, b.start_ts));
  }
  return floor15(day.open * day.percent / 100) - planned;
}

/**
 * Where the streak ending with the last placed block of a task could take one more task right
 * after it: the streak's end and the room left to the preferred length. → { task, end, room } or null
 */
export function sessionAfter(ctx, piece) {
  const i = lowerBound(ctx.timeline, piece[0]);
  const last = streakLast(ctx.timeline, i);
  const end = ctx.timeline[last].end_ts;
  return { task: ctx.timeline[last].task, end, room: ctx.rules.preferred - (end - ctx.timeline[streakFirst(ctx.timeline, i)].start_ts) };
}

/**
 * Blocks of `previous` that ended within the last maximum session and break (their break may still
 * be due), each once, in start order. → [{ id, task_id, start_ts, end_ts, locked? }]
 */
export function pastBlocks({ previous, now, shape }) {
  const since = now - shape.max - shape.recovery;
  const seen = new Set();
  return previous.filter((b) => b.end_ts <= now && b.end_ts > since && !seen.has(b.id) && seen.add(b.id))
    // A pin stays one: a day started later keeps it as having happened.
    .map(({ id, task_id, start_ts, end_ts, locked }) => ({ id, task_id, start_ts, end_ts, ...(locked ? { locked } : {}) }))
    .sort((a, b) => a.start_ts - b.start_ts || (a.id < b.id ? -1 : 1));
}

/**
 * Breaks in progress: recovery rows of the last plan that have not ended and whose session is no
 * longer stored (its blocks were removed once they ended). A row whose session is still stored is
 * worked out again from it (or dropped with it, when a fresh plan drops it). A row that has not
 * begun counts only while its task is open: one of a task deleted since (its session with it) holds
 * nothing.
 */
export function breaksInProgress({ previousShape, previous, now, shape, tasks }) {
  const open = new Set(tasks.map((t) => t.id));
  return previousShape.filter((r) => r.kind === 'recovery' && r.end_ts > now && (r.start_ts <= now || open.has(r.task_id))
    && !previous.some((b) => b.end_ts <= r.start_ts && b.end_ts >= r.start_ts - shape.recovery));
}

const KIND_ORDER = ['recovery', 'transition', 'travel'];
const idOf = (row) => row.task_id ?? row.event_id ?? '';

/**
 * The rows of a recovery after each streak of at least the minimum session: from the streak's end
 * for the break's length, ending at the next block at the latest (then it is `relaxed`), less events,
 * busy time and ways there and back; the first piece that is left. Breaks in progress of the last
 * plan whose streak is gone are kept, ending at the next block at the latest. With them, the rows
 * of transitions (transitionRows).
 */
function recoveryRows(input, blocks, paddings) {
  const { shape, events, busy, now } = input;
  const timeline = [...input.past, ...blocks].sort((a, b) => a.start_ts - b.start_ts || a.end_ts - b.end_ts);
  const hard = mergeIntervals([...events, ...busy, ...paddings].map((x) => [x.start_ts, x.end_ts]));
  const rows = transitionRows(input, timeline, hard);
  for (const streak of streaksOf(timeline)) {
    if (streak.end - streak.start < shape.min) continue;
    const next = timeline[streak.last + 1];
    let end = streak.end + shape.recovery;
    const relaxed = next !== undefined && next.start_ts < end;
    if (relaxed) end = next.start_ts;
    const [piece] = subtractBusy(streak.end, end, hard);
    if (!piece || piece.end <= now) continue;
    rows.push({ kind: 'recovery', start_ts: piece.start, end_ts: piece.end, task_id: timeline[streak.last].task_id, ...(relaxed ? { relaxed: true } : {}) });
  }
  for (const r of input.breaks) {
    const next = timeline.find((b) => b.start_ts >= now && b.start_ts < r.end_ts);
    // A way there may be spent in it: the first stretch that is left is shown.
    const [piece] = subtractBusy(r.start_ts, next ? Math.max(next.start_ts, r.start_ts) : r.end_ts, hard);
    if (piece) rows.push({ ...r, start_ts: piece.start, end_ts: piece.end, ...(next ? { relaxed: true } : {}) });
  }
  return rows.filter((r) => r.end_ts > r.start_ts);
}

/**
 * The rows of a transition: between two neighbouring streaks, when the first is shorter than the
 * minimum session (else the gap is a break), the gap is at most an hour, and the transition between
 * the two tasks is above zero and above either's way there or back (else the gap is travel): from
 * the first's end to the second's start, less events, busy time and ways there and back; the first
 * piece that is left, named after the block it leads to.
 */
function transitionRows(input, timeline, hard) {
  const { shape } = input;
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  const rows = [];
  const streaks = streaksOf(timeline);
  streaks.forEach((streak, k) => {
    const next = streaks[k + 1];
    if (!next || streak.end - streak.start >= shape.min || next.start - streak.end > 60 * MIN) return;
    const a = taskById.get(timeline[streak.last].task_id);
    const b = taskById.get(timeline[next.first].task_id);
    if (!a || !b) return;
    const cost = transitionMinutes(shape.transition, a, b) * MIN;
    if (cost <= Math.max(travelOf(a).after, travelOf(b).before)) return;
    const [piece] = subtractBusy(streak.end, next.start, hard);
    if (piece) rows.push({ kind: 'transition', start_ts: piece.start, end_ts: piece.end, task_id: b.id });
  });
  return rows;
}

/**
 * The shape rows of a plan: one `travel` row per event buffer (busy time of type travel, with its
 * `event_id` when it has one) and per task's way there or back around each of its blocks (with
 * `task_id`); rows of one owner that touch or overlap are one; each ends at the horizon at the
 * latest; rows that have ended are left out. With rules (`input.shape`), a `recovery` row after each
 * long streak and a `transition` row where a change of activity is the gap (recoveryRows).
 * → [{ kind, start_ts, end_ts, task_id? | event_id?, relaxed? }] in start order (ties: kind, then id)
 */
export function shapeRows(input, blocks) {
  const { tasks, busy, settings, now } = input;
  const horizonEnd = horizonEndOf(settings, now);
  const owners = new Map();
  const add = (key, owner, s, e) => {
    if (!owners.has(key)) owners.set(key, { owner, spans: [] });
    owners.get(key).spans.push([s, e]);
  };
  for (const b of busy.filter((x) => x.type === 'travel')) add(`e:${b.event_id ?? ''}`, b.event_id === undefined ? {} : { event_id: b.event_id }, b.start_ts, b.end_ts);
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const paddings = [];
  for (const b of blocks) {
    const { before, after } = travelOf(taskById.get(b.task_id));
    if (before) add(`t:${b.task_id}`, { task_id: b.task_id }, b.start_ts - before, b.start_ts);
    if (after) add(`t:${b.task_id}`, { task_id: b.task_id }, b.end_ts, b.end_ts + after);
    if (before) paddings.push({ start_ts: b.start_ts - before, end_ts: b.start_ts });
    if (after) paddings.push({ start_ts: b.end_ts, end_ts: b.end_ts + after });
  }
  const rows = [];
  for (const { owner, spans } of owners.values()) {
    for (const [s, e] of mergeIntervals(spans)) {
      const end = Math.min(e, horizonEnd);
      if (end > now && end > s) rows.push({ kind: 'travel', start_ts: s, end_ts: end, ...owner });
    }
  }
  if (input.shape) {
    for (const r of recoveryRows(input, blocks, paddings)) {
      const end = Math.min(r.end_ts, horizonEnd);
      if (end > now && end > r.start_ts) rows.push({ ...r, end_ts: end });
    }
  }
  return rows.sort((a, b) => a.start_ts - b.start_ts || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0));
}
