// Unit: what Flow says, over a walk through the plan corpus (src/nudges.js, pure). Every second
// scenario of the plain corpus and of the shaped one, one at a time: planned, then up to 24 moments,
// each (seeded) the next due_at or the end of a hold, a minute either side, or a jump of up to six
// hours, to two days ahead. At each moment a seeded change (half the time none): a context on or off, an answer to a said row, a fact changed, or
// a restart (the rows through JSON). The plan is made again from the stored blocks, the facts read,
// wantedNudges → decide → applyDecision, and every rule of NUDGE_RULES judged through the ledger.
// Phase 8b (Task 16, step 2): follow-ups are seeded as facts only (facts.waiting; the planner's input is
// left as it was), by a random source of their own, and the moments are chosen from the other rows as
// before, so every other row meets the same moments and the same changes it met without them.
// A failure names the scenario, its seed and the step; `scenario(seed, options)` rebuilds it. Runs
// in UTC here and in America/New_York in nudge-properties-zone.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scenario, seeded, NUDGE_RULES, checkRuleCounts } from '../support/plan-corpus.js';
import { ledger } from '../support/ledger.js';
import { planSchedule } from '../../src/plan.js';
import { obligationsOf } from '../../src/obligations.js';
import { doableTasks } from '../../src/next-action.js';
import { TODAY_CHECKS } from '../../src/today.js';
import { wantedNudges, decide, applyDecision, contextOf, answerFields, alarmsOf, workableFacts, askAgainAt, ANSWERS, HELD_UNWORKABLE, TIME_OFF, TERMS, CONTEXTS } from '../../src/nudges.js';
import { nudgeWords, saidBack, NEVER, LIMITS } from '../../src/nudge-words.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const L = ledger();
const FIELDS = { hard: 0.5, earliest: 0.15, done: 0.15, beyond: 0.03 };
/** The plan suites' corpus, as [seed, options]: every fourth of the plain one, every third of the shaped one. */
const CORPUS = [
  ...[...range(1, 300).map((seed) => [seed, { with: FIELDS }]), ...range(1001, 1100).map((seed) => [seed, { tasks: 60, events: 40, horizonDays: 10, with: FIELDS }])].filter((_, i) => i % 2 === 0),
  ...[...range(1, 300).map((seed) => [seed, { with: FIELDS, day: {} }]), ...range(1001, 1100).map((seed) => [seed, { tasks: 60, events: 40, horizonDays: 10, with: FIELDS, day: {} }])].filter((_, i) => i % 2 === 0),
];
const MOMENTS = 24;
/** The frozen walk (N23): every FROZEN_EVERY-th scenario, from its FROZEN_AT-th moment. */
const FROZEN_EVERY = 4;
const FROZEN_AT = 6;

const LEAD = 5 * MIN;

/** Block ids are new across the whole walk, as the store's are. */
let blockIds = 0;
const plan = (input) => planSchedule({ ...input, makeId: () => `w${++blockIds}` });
const localDay = (t) => {
  const d = new Date(t);
  const from = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return { from, to: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() };
};
const subjectKey = (r) => (r.subject_type == null ? null : `${r.subject_type}:${r.subject_id}`);

/** facts.waits from the seeded follow-ups: each task waits on its person (review M5). */
const inForce = (waits) => new Map(waits.map((w) => [w.task_id, { on: w.on, after: null }]));
/** Sounding deliveries per seed and owner's day, by level: the noise figure, over rows other than follow-ups (as before Phase 8b). */
const noise = { 0: [], 1: [], 2: [], 3: [], all: [] };
/** The same over every row, follow-ups included (Task 16, step 2). */
const noiseAll = { 0: [], 1: [], 2: [], 3: [], all: [] };
/** The same, of the phone's alarms: what the server predicted at each moment, rung before the next (the app synced at every moment). */
const phone = { 0: [], 1: [], 2: [], 3: [], all: [] };
let walked = false;
/**
 * The time to leave by cause (Phase 7b E2): sounding `leave` deliveries said by the server and rung by
 * the phone, each `${level} ${cause}`; and the worst day of each (most level 2), with its events and pins.
 */
const causes = { said: new Map(), rung: new Map() };
const worst = { said: null, rung: null };
const causeOf = (r, session) => {
  const pinned = r.reason.some((x) => x.term === 'pinned');
  const way = r.reason.some((x) => x.term === 'leave_by');
  if (pinned) return way ? 'pin with a way there' : 'pin with none';
  if (way) return 'way there';
  if (session && session.until > r.due_at) return 'after a session';
  return r.level === 2 ? 'after free time' : 'after planned work';
};
/**
 * Last calls with "about" (Phase 7b E9, measured): said in the walk, by day shape; and, for every
 * fourth scenario at each moment, those due then as Today reads its obligations (TODAY_CHECKS,
 * confirm included) — a reading beside the walk that changes nothing in it.
 */
const lastCalls = { said: { off: [0, 0], on: [0, 0] }, today: { off: [0, 0], on: [0, 0] } };
/**
 * The last calls said in the walk, by why the whole planner answered as it did (E1:
 * obligations.js confirmLatestWhy), by day shape; `none_back` split by whether the quick latest start
 * was under three grid steps ahead.
 */
const lastCallWhy = { off: new Map(), on: new Map() };
/** Last calls said in the walk at level 3 and at level 2, by day shape (review M4). */
const lastCallLevels = { off: [0, 0], on: [0, 0] };
const THREE_STEPS = 45 * MIN;
const countCause = (map, level, cause) => map.set(`level ${level}: ${cause}`, (map.get(`level ${level}: ${cause}`) ?? 0) + 1);

function walk() {
  if (walked) return;
  walked = true;
  for (const [i, [seed, options]] of CORPUS.entries()) walkOne(i, seed, options);
}

function walkOne(i, seed, options) {
  const base = scenario(seed, options);
  const rnd = seeded(seed * 7907 + (options.day ? 3 : 1));
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const label0 = `${i} seed ${seed}${options.day ? ' shaped' : ''}${options.tasks ? ' dense' : ''}`;
  // The follow-ups' own random source: drawing from it changes nothing the walk drew before.
  const frnd = seeded(seed * 104729 + (options.day ? 7 : 5));
  const fpick = (list) => list[Math.floor(frnd() * list.length)];
  const night = (base.busy ?? []).filter((x) => x.type === 'sleep');
  let n = 0;
  const makeId = () => `n${++n}`;
  // The state carried from moment to moment.
  let input = { ...base, tasks: base.tasks.map((t) => ({ ...t })), events: [...base.events] };
  let blocks = [];
  let rows = [];
  let session = null;
  let quietUntil = null;
  let offs = 0;
  const log = [];
  const answered = new Map();
  const silenced = new Map();
  const slipped = new Set();
  const done = new Set();
  const changed = new Set();
  const heldBy = new Map();
  const days = new Map();
  const daysAll = new Map();
  const rings = new Map();
  // facts.waiting: [{ task_id, on, since, follow_up_ts }], and every task that was ever given a follow-up time (N33).
  let waits = [];
  const everWaited = new Set();
  let ahead = [];
  let said = [];
  // Per owner's day: each sounding leave said, and each ring, with its cause (and, for a ring, whether its subject changed at the next moment).
  const saidLeaves = new Map();
  const rungAll = new Map();

  // The moments: from the scenario's now, each next one is (seeded) the soonest due_at still ahead, a
  // minute before it or a minute after, or a jump of up to six hours; never past two days ahead.
  const end = input.now + 2 * DAY;
  let next = [];
  // On about one day in three of the walk, one or two follow-ups at seeded times (some fall in the
  // night, some in a session); a few more are given at the moment a session holds (below).
  for (let from = localDay(input.now).from; from < end; from = localDay(from).to) {
    if (frnd() >= 1 / 3) continue;
    for (let j = 1 + Math.floor(frnd() * 2); j > 0; j--) giveFollowUp(input.now, from + Math.floor(frnd() * 96) * 15 * MIN);
  }
  for (let k = 0, now = input.now; k < MOMENTS && now <= end; k++, now = nextMoment(now)) {
    const label = `${label0} step ${k}`;
    input = { ...input, now };
    // The phone rings what was predicted at the last moment, up to now.
    const fresh = [];
    for (const a of ahead.filter((x) => x.at <= now && x.sound)) {
      const d = `${localDay(a.at).from}`;
      rings.set(d, [...(rings.get(d) ?? []), a.level]);
      const ring = { ...a, changed: false };
      if (a.kind === 'leave') countCause(causes.rung, a.level, a.cause);
      rungAll.set(d, [...(rungAll.get(d) ?? []), ring]);
      fresh.push(ring);
    }
    if (session && session.until <= now) session = null;
    if (k > 0) change(now);
    if (k > 0) changeFollowUps(now);
    const held = session && session.until > now ? session : null;
    const result = plan({ ...input, previous: blocks, options: false, ...(held ? { session: held } : {}) });
    blocks = result.blocks;
    const obligations = obligationsOf(input, result, { checks: 8, wholePlans: 0, confirm: 0 });
    const whys = new Map();
    // The seeded waits are waits in force too (review M5): their tasks are not up next nor "a good time to start".
    const facts = { input, plan: result, obligations, unknowns: [], lead: LEAD, session: held, resting: {}, waiting: waits, waits: inForce(waits), onConfirm: (x) => whys.set(x.task_id, x) };
    const wanted = wantedNudges(facts);
    const again = wantedNudges(facts);
    if (i % 4 === 0) {
      // Only what is due now: one further ahead is "about" until it nears its moment, when it is confirmed.
      const asToday = wantedNudges({ ...facts, onConfirm: undefined, obligations: obligationsOf(input, result, TODAY_CHECKS) });
      for (const w of asToday.filter((x) => x.kind === 'last_call' && x.due_at <= now)) lastCalls.today[options.day ? 'on' : 'off'][w.estimated ? 1 : 0]++;
    }
    // A ring since the last moment whose subject this moment changed: its event or pin moved or went, or (another kind) it is no longer wanted before its time ran out.
    const wantedKeys = new Set(wanted.map((w) => w.key));
    for (const ring of fresh) {
      if (ring.kind !== 'leave') ring.changed = ring.expires_at > now && !wantedKeys.has(ring.key);
      else if (ring.subject_type === 'event') ring.changed = !input.events.some((e) => e.id === ring.subject_id && String(e.start_ts) === ring.fact);
      else ring.changed = !blocks.some((b) => b.locked && `leave:${b.id}:${b.start_ts}` === ring.key);
    }
    const due = new Set(wanted.filter((w) => w.due_at <= now && HELD_UNWORKABLE.has(w.kind)).map((w) => w.subject.id));
    const doable = doableTasks(input, result, obligations, input.tasks.filter((t) => due.has(t.id)));
    const context = contextOf({ input, night, session: held, quietUntil }, now);
    const day = localDay(now);
    const before = rows;
    const decision = decide(wanted, rows, context, now, { armed: k > 0, doable, day, makeId });
    const titles = Object.fromEntries([...input.tasks, ...input.events].map((x) => [x.id, x.title]));
    const words = (r) => {
      const { title, body, detail } = nudgeWords(r.kind, r.reason, { now: r.due_at, titles, subject: r.subject_type ? { type: r.subject_type, id: r.subject_id } : null, estimated: Boolean(r.estimated) });
      return { title, body, detail };
    };
    rows = applyDecision(rows, decision, now, { words });
    const redecided = decide(wanted, rows, context, now, { armed: true, doable, day, makeId: () => 'again' });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const delivered = decision.deliver.map(({ id, quiet }) => ({ row: byId.get(id), quiet }));
    for (const { row, quiet } of delivered) {
      if (row.kind === 'follow_up') {
        // A follow-up is tallied on its own, so that every tally of the other kinds reads as before.
        if (!quiet) {
          log.push({ at: now, level: row.level, kind: row.kind, subject: subjectKey(row), key: row.key, fact: row.fact });
          const d = `${day.from}`;
          daysAll.set(d, [...(daysAll.get(d) ?? []), row.level]);
        }
        L.tally(quiet ? 'a follow-up said quietly' : 'a follow-up said aloud');
        if (heldBy.has(row.id)) L.tally(`a follow-up held by ${heldBy.get(row.id)}, then said`);
        continue;
      }
      if (!quiet) {
        log.push({ at: now, level: row.level, kind: row.kind, subject: subjectKey(row), key: row.key, fact: row.fact });
        L.tally(`said aloud: ${row.kind}`);
        const d = `${day.from}`;
        days.set(d, [...(days.get(d) ?? []), row.level]);
        daysAll.set(d, [...(daysAll.get(d) ?? []), row.level]);
        if (row.kind === 'last_call') {
          lastCalls.said[options.day ? 'on' : 'off'][row.estimated ? 1 : 0]++;
          const w = whys.get(row.subject_id);
          const why = !w ? 'not asked' : w.why === 'none_back' ? `none_back, ${w.asked - now < THREE_STEPS ? 'under' : 'not under'} three steps` : w.why === 'now' ? `now, ${w.firm ? 'firm' : 'not firm'}` : w.why;
          lastCallLevels[options.day ? 'on' : 'off'][row.level === 3 ? 0 : 1]++;
          const map = lastCallWhy[options.day ? 'on' : 'off'];
          map.set(why, (map.get(why) ?? 0) + 1);
        }
        if (row.kind === 'leave') {
          const cause = causeOf(row, held);
          countCause(causes.said, row.level, cause);
          saidLeaves.set(d, [...(saidLeaves.get(d) ?? []), { level: row.level, cause }]);
        }
      } else if (row.level > 0) L.tally('said quietly by the budget');
      if (heldBy.has(row.id)) {
        L.tally(`held by ${heldBy.get(row.id)}, then said`);
        if (CONTEXTS.includes(heldBy.get(row.id))) L.tally('held by a context, then said');
      }
      if (row.subject_type === 'task' && changed.has(row.subject_id)) L.tally('said after its date changed');
    }
    for (const h of decision.hold) if (CONTEXTS.includes(h.why) || h.why === 'not_workable') heldBy.set(h.id, h.why);
    for (const x of decision.withdraw) {
      const r = byId.get(x.id);
      if (r.kind === 'follow_up') {
        L.tally('a follow-up withdrawn before it was said');
        continue;
      }
      if (heldBy.has(x.id)) L.tally('held, then dropped as no longer true');
      if (r.kind === 'up_next' && wanted.some((w) => w.kind === 'up_next' && w.subject.id === r.subject_id)) L.tally('withdrawn by a moved block');
    }
    for (const id of decision.expire) if (heldBy.has(id) && byId.get(id).kind !== 'follow_up') L.tally('held, then dropped as no longer true');
    // What the phone is told (as GET /api/nudges/pending tells it: with the plan's workable facts).
    const waiting = rows.filter((r) => r.status === 'pending' || r.status === 'held');
    const predicted = alarmsOf(waiting, {
      night, events: input.events, quietUntil, session: held, silenced, dayOf: localDay,
      sounding: log.filter((x) => x.at >= now - DAY).map((x) => ({ at: x.at, level: x.level, subject: x.subject, kind: x.kind })),
      ...workableFacts(input, result),
    }, now);
    // A frozen walk for a share of the seeds (N23): nothing changes from here, the clock is stepped to each predicted time.
    const frozen = i % FROZEN_EVERY === 0 && k === FROZEN_AT ? freeze(now, predicted) : null;
    const c = { seed, label, input, plan: result, obligations, wanted, again, before, after: rows, decision, redecided, context, delivered, log, answered, silenced, slipped, done, session: held, doable, day, titles, words, said, waiting, predicted, frozen, night, waits, everWaited, armed: k > 0 };
    said = [];
    for (const [name, fn] of Object.entries(NUDGE_RULES)) L.check(name, label, () => fn(c, { TERMS, plan, NEVER, LIMITS }));
    ahead = waiting.filter((r) => r.kind !== 'follow_up').flatMap((r) => (predicted.get(r.id)
      ? [{ ...predicted.get(r.id), level: r.level, kind: r.kind, key: r.key, fact: r.fact, expires_at: r.expires_at, subject_type: r.subject_type, subject_id: r.subject_id, ...(r.kind === 'leave' ? { cause: causeOf(r, held) } : {}) }]
      : []));
    for (const a of ahead) if (a.sound) L.tally('the phone rings a prediction');
    // What is next: a due_at ahead, or the end of what holds a row (a follow-up's own time is not a moment of the walk: it is said at the next).
    next = rows.filter((r) => r.kind !== 'follow_up').flatMap((r) => (r.status === 'pending' && r.due_at > now ? [r.due_at] : r.status === 'held' && r.held_until > now ? [r.held_until] : []));
  }
  for (const levels of days.values()) {
    noise.all.push(levels.length);
    for (const l of [0, 1, 2, 3]) noise[l].push(levels.filter((x) => x === l).length);
  }
  for (const levels of daysAll.values()) {
    noiseAll.all.push(levels.length);
    for (const l of [0, 1, 2, 3]) noiseAll[l].push(levels.filter((x) => x === l).length);
  }
  for (const levels of rings.values()) {
    phone.all.push(levels.length);
    for (const l of [0, 1, 2, 3]) phone[l].push(levels.filter((x) => x === l).length);
  }
  // The worst day of this walk, by level-2 sounds, against the worst so far: what that day held (as the walk ended).
  const dayHeld = (d) => {
    const from = Number(d);
    const to = localDay(from).to;
    return {
      events: input.events.filter((e) => e.title !== TIME_OFF && e.start_ts >= from && e.start_ts < to).length,
      pins: blocks.filter((b) => b.locked && b.start_ts >= from && b.start_ts < to).length,
    };
  };
  const byCause = (list) => Object.fromEntries([...new Set(list.map((x) => x.cause))].sort().map((c) => [c, list.filter((x) => x.cause === c).length]));
  for (const [d, list] of saidLeaves) {
    const two = list.filter((x) => x.level === 2);
    if (!worst.said || two.length > worst.said.level2) worst.said = { label: label0, day: new Date(Number(d)).toISOString().slice(0, 10), level2: two.length, ...dayHeld(d), causes: byCause(two) };
  }
  for (const [d, list] of rungAll) {
    const two = list.filter((x) => x.level === 2);
    if (!worst.rung || two.length > worst.rung.level2) {
      worst.rung = { label: label0, day: new Date(Number(d)).toISOString().slice(0, 10), level2: two.length, ...dayHeld(d), causes: byCause(two.filter((x) => x.kind === 'leave')),
        changed: list.filter((x) => x.changed).length, changedLevel2: two.filter((x) => x.changed).length, rings: list.length };
    }
  }

  /**
   * From `now`, with no change made: step the clock to each predicted time (the first dozen), plan,
   * decide and apply as the pass does, and compare what is delivered with what was predicted for the
   * kinds that are never held for workability (leave, last_call, at_risk). A row the passes moved or
   * withdrew (its facts changed as time went by) is set aside, and so is any prediction at or after
   * the time a moved row was predicted to sound (its budget counted that row). → { judged, moved, failures: [text] }
   */
  function freeze(now, predicted) {
    let fid = 0;
    let fRows = rows;
    let fBlocks = blocks;
    const tracked = rows.filter((r) => (r.status === 'pending' || r.status === 'held') && ['leave', 'last_call', 'at_risk', 'follow_up'].includes(r.kind));
    // Every predicted time is stepped to (what rings between counts against the hour's budget); only the tracked kinds are judged.
    const times = [...new Set([...predicted.values()].flatMap((p) => (p ? [p.at] : [])))].filter((t) => t > now).sort((a, b) => a - b).slice(0, 12);
    const moved = new Set();
    const seen = new Map();
    const failures = [];
    for (const t of times) {
      const fInput = { ...input, now: t };
      const fHeld = session && session.until > t ? session : null;
      const fPlan = planSchedule({ ...fInput, previous: fBlocks, options: false, ...(fHeld ? { session: fHeld } : {}), makeId: () => `f${++fid}` });
      fBlocks = fPlan.blocks;
      const fObl = obligationsOf(fInput, fPlan, { checks: 8, wholePlans: 0, confirm: 0 });
      const fWanted = wantedNudges({ input: fInput, plan: fPlan, obligations: fObl, unknowns: [], lead: LEAD, session: fHeld, resting: {}, waiting: waits, waits: inForce(waits) });
      const dueIds = new Set(fWanted.filter((w) => w.due_at <= t && HELD_UNWORKABLE.has(w.kind)).map((w) => w.subject.id));
      const fDoable = doableTasks(fInput, fPlan, fObl, fInput.tasks.filter((x) => dueIds.has(x.id)));
      const fContext = contextOf({ input: fInput, night, session: fHeld, quietUntil }, t);
      const d = decide(fWanted, fRows, fContext, t, { armed: true, doable: fDoable, day: localDay(t), makeId: () => `fn${++fid}` });
      for (const x of [...d.move, ...d.withdraw, ...d.revive]) moved.add(x.id);
      for (const { id, quiet } of d.deliver) seen.set(id, { at: t, quiet });
      fRows = applyDecision(fRows, d, t, {});
    }
    let judged = 0;
    const last = times.at(-1) ?? now;
    // A row moved or withdrawn before a prediction's time also changes that prediction's budget: set aside too.
    const movedAt = Math.min(...rows.filter((r) => moved.has(r.id) && predicted.get(r.id)?.sound).map((r) => predicted.get(r.id).at));
    for (const r of tracked) {
      const p = predicted.get(r.id);
      if (moved.has(r.id) || (p && p.at >= movedAt)) continue;
      const got = seen.get(r.id);
      if (p === null) {
        judged++;
        if (got) failures.push(`${r.key} predicted no alarm, delivered at ${got.at}`);
      } else if (p.at <= last) {
        judged++;
        if (!got || got.at !== p.at || got.quiet !== !p.sound) failures.push(`${r.key} predicted ${JSON.stringify(p)}, delivered ${JSON.stringify(got ?? null)}`);
      }
    }
    return { judged, moved: moved.size, failures };
  }

  function nextMoment(now) {
    const soonest = next.length ? Math.min(...next) : null;
    const roll = rnd();
    if (soonest === null || roll < 0.2) return now + (1 + Math.floor(rnd() * 360)) * MIN;
    return Math.max(now + MIN, soonest + (roll < 0.3 ? -MIN : roll < 0.9 ? 0 : MIN));
  }

  /** One seeded change at `now`, half the time none. */
  function change(now) {
    const roll = rnd();
    if (roll < 0.5) return;
    if (roll < 0.62) {
      const what = pick(['quiet', 'session', 'time_off']);
      if (what === 'quiet') quietUntil = quietUntil > now ? null : now + (1 + Math.floor(rnd() * 8)) * 15 * MIN;
      else if (what === 'time_off') {
        input = { ...input, events: [...input.events, { id: `off${++offs}`, title: TIME_OFF, start_ts: now, end_ts: now + 2 * HOUR }] };
      } else if (session) session = null;
      else startSession(pick(input.tasks.filter((t) => t.status !== 'done')), now);
      return;
    }
    if (roll < 0.77) {
      const said = rows.filter((r) => r.status === 'sent' && ANSWERS[r.kind].length && r.kind !== 'follow_up');
      if (!said.length) return;
      const row = pick(said);
      const verb = pick(ANSWERS[row.kind]);
      const fields = answerFields(rows, row, verb, now, { dayEnd: localDay(now).to });
      rows = rows.map((r) => (r.id === row.id ? { ...r, ...fields } : r));
      said.push(saidBack(verb, row, { now, silencedUntil: fields.silenced_until, dayEnd: localDay(now).to, titles: Object.fromEntries(input.tasks.map((t) => [t.id, t.title])) }));
      answered.set(row.key, { verb, at: now });
      L.tally(`answered ${verb}`);
      const s = subjectKey(row);
      if (fields.silenced_until != null) silenced.set(s, Math.max(silenced.get(s) ?? -Infinity, fields.silenced_until));
      if (verb === 'let_slip') slipped.add(`${s}:${row.fact}`);
      if (verb === 'done') finish(row.subject_id);
      if (verb === 'start') startSession(input.tasks.find((t) => t.id === row.subject_id), now);
      return;
    }
    if (roll < 0.92) {
      const what = pick(['done', 'date', 'event', 'pin']);
      if (what === 'done') {
        const open = input.tasks;
        if (open.length) {
          const id = pick(open).id;
          if (waits.some((w) => w.task_id === id)) L.tally('a task with a follow-up done');
          finish(id);
        }
      } else if (what === 'date') {
        const dated = input.tasks.filter((t) => t.deadline_ts != null && t.deadline_ts > now);
        if (!dated.length) return;
        const t = pick(dated);
        changed.add(t.id);
        input = { ...input, tasks: input.tasks.map((x) => (x.id === t.id ? { ...x, deadline_ts: x.deadline_ts + (1 + Math.floor(rnd() * 48)) * 30 * MIN } : x)) };
      } else if (what === 'event') {
        const ahead = input.events.filter((e) => e.start_ts > now && e.title !== TIME_OFF);
        if (!ahead.length) return;
        const e = pick(ahead);
        const by = (1 + Math.floor(rnd() * 4)) * 30 * MIN;
        input = { ...input, events: input.events.map((x) => (x.id === e.id ? { ...x, start_ts: x.start_ts + by, end_ts: x.end_ts + by } : x)) };
      } else {
        const ahead = blocks.filter((b) => !b.locked && b.start_ts > now);
        if (!ahead.length) return;
        const b = pick(ahead);
        blocks = blocks.map((x) => (x.id === b.id ? { ...x, locked: 1 } : x));
      }
      return;
    }
    // A restart: what was stored is what is read back.
    rows = JSON.parse(JSON.stringify(rows));
    if (rows.some((r) => r.kind !== 'follow_up' && (r.status === 'pending' || r.status === 'held') && r.due_at <= now)) L.tally('restarts with a row due');
  }

  /** A follow-up given at `ts` on an open task (facts only), from `now` on; none when no task is open or the time has passed. */
  function giveFollowUp(now, ts) {
    const open = input.tasks.filter((t) => t.status !== 'done' && !done.has(t.id));
    if (!open.length || ts <= now) return;
    const t = fpick(open);
    const was = waits.find((w) => w.task_id === t.id);
    waits = [...waits.filter((w) => w.task_id !== t.id), { task_id: t.id, on: fpick(['Sam', 'the bank', 'Dr Ann Smith-Jones of the county planning office']), since: was?.since ?? now - Math.floor(frnd() * 20) * DAY, follow_up_ts: ts }];
    everWaited.add(t.id);
    L.tally(was ? 'a follow-up moved to another time' : 'a follow-up given');
  }

  /** The follow-ups' own changes at `now` (their own random source): one answered, moved, given in a session, or the wait cleared. */
  function changeFollowUps(now) {
    // A task done or gone waits no more (wantedAt reads open tasks only).
    waits = waits.filter((w) => input.tasks.some((t) => t.id === w.task_id));
    const roll = frnd();
    const sent = rows.filter((r) => r.kind === 'follow_up' && r.status === 'sent');
    if (roll < 0.3 && sent.length) {
      const row = fpick(sent);
      const verb = fpick(ANSWERS.follow_up);
      const fields = answerFields(rows, row, verb, now, { dayEnd: localDay(now).to });
      rows = rows.map((r) => (r.id === row.id ? { ...r, ...fields } : r));
      said.push(saidBack(verb, row, { now, titles: Object.fromEntries(input.tasks.map((t) => [t.id, t.title])) }));
      answered.set(row.key, { verb, at: now });
      L.tally(`a follow-up answered ${verb}`);
      const w = waits.find((x) => x.task_id === row.subject_id && String(x.follow_up_ts) === row.fact);
      if (!w) return;
      if (verb === 'arrived') waits = waits.filter((x) => x !== w);
      else waits = waits.map((x) => (x === w ? { ...x, follow_up_ts: askAgainAt(now) } : x));
    } else if (roll < 0.4 && waits.length) {
      giveFollowUp(now, now + (1 + Math.floor(frnd() * 16)) * 15 * MIN);
    } else if (roll < 0.47 && session && session.until > now) {
      giveFollowUp(now, now + Math.floor((session.until - now) / 2));
      L.tally('a follow-up given inside a session');
    } else if (roll < 0.52 && waits.length) {
      const w = fpick(waits);
      waits = waits.filter((x) => x !== w);
      L.tally('a wait cleared');
    }
  }

  function finish(id) {
    done.add(id);
    input = { ...input, tasks: input.tasks.filter((t) => t.id !== id) };
    if (session?.task_id === id) session = null;
  }

  function startSession(task, now) {
    if (!task) return;
    session = { task_id: task.id, from: now, until: now + (2 + Math.floor(rnd() * 3)) * 30 * MIN };
  }
}

for (const name of Object.keys(NUDGE_RULES)) {
  test(name, () => {
    walk();
    L.expect(name);
  });
}

/**
 * The floors of "the corpus is not trivial", as this walk reaches them (about three quarters of what
 * it reached when written). Lower than the plan's for three reasons, each a property of Flow and not
 * of the walk: a start is rarely said, because the planner puts a block at a recommended start and
 * its up-next says it; nothing is planned inside a session or time off, so little is held there; and
 * a held up-next expires a quarter hour after its block starts, so what quiet holds is mostly let go.
 * A start said aloud has no floor here (Phase 13 L2): the walk said one, and with the last call asked
 * once a task's planned start is near, that one is said by an earlier last call for the same date. It
 * is held by the targeted test "a start and a last call about one date are never said within a quarter
 * hour (targeted)", which requires 50; its count in this walk stays pinned in the fixture (below).
 */
const FLOORS = {
  'said aloud: leave': 1500, 'said aloud: up_next': 400, 'said aloud: last_call': 45, 'said aloud: at_risk': 250,
  'held by night, then said': 12, 'held by a context, then said': 15, 'held, then dropped as no longer true': 400, 'withdrawn by a moved block': 800,
  'answered not_now': 25, 'answered let_slip': 40, 'said after its date changed': 50, 'said quietly by the budget': 20, 'restarts with a row due': 250,
};

/** The follow-ups' floors (Task 16, step 2), about three quarters of what the seeded walk reached. */
const FOLLOW_UP_FLOORS = {
  'a follow-up given': 940, 'a follow-up said aloud': 460, 'a follow-up said quietly': 180, 'a follow-up held by night, then said': 43, 'a follow-up withdrawn before it was said': 275,
  'a follow-up answered arrived': 186, 'a follow-up answered later': 155, 'a follow-up moved to another time': 160, 'a follow-up given inside a session': 57, 'a wait cleared': 309,
};

test('the corpus is not trivial', () => {
  walk();
  const short = Object.entries({ ...FLOORS, ...FOLLOW_UP_FLOORS }).filter(([name, floor]) => L.count(name) < floor).map(([name, floor]) => `${name}: ${L.count(name)} < ${floor}`);
  assert.deepEqual(short, []);
});

test('every rule is judged on the cases it was judged on before', () => {
  walk();
  checkRuleCounts('nudges', L, [...Object.keys(FLOORS), 'said aloud: start', 'held by session, then said', 'held by time_off, then said', 'held by quiet, then said', 'held by not_workable, then said',
    'answered ack', 'answered start', 'answered done', ...Object.keys(FOLLOW_UP_FLOORS), 'a follow-up held by session, then said', 'a follow-up held by time_off, then said',
    'a follow-up held by quiet, then said', 'a task with a follow-up done']);
});

test('the noise figure: sounding deliveries per simulated day, median and worst, by level', (t) => {
  walk();
  const stat = (list) => {
    const s = [...list].sort((a, b) => a - b);
    return s.length ? `median ${s[Math.floor(s.length / 2)]}, worst ${s[s.length - 1]}` : 'none';
  };
  // The sounds in all, the mean a day and how many days had at most 3, exactly 4, and 5 or more sounds (all levels).
  const spread = (list) => `, total ${list.reduce((a, b) => a + b, 0)}, mean ${(list.reduce((a, b) => a + b, 0) / list.length).toFixed(3)}, days ≤3 ${list.filter((x) => x <= 3).length}, 4 ${list.filter((x) => x === 4).length}, ≥5 ${list.filter((x) => x >= 5).length}`;
  for (const n of ['said aloud: start', 'said aloud: last_call', 'said aloud: at_risk']) t.diagnostic(`${n}: ${L.count(n)}`);
  t.diagnostic(`noise over ${noise.all.length} days with a sound: all ${stat(noise.all)}${spread(noise.all)}; level 1 ${stat(noise[1])}; level 2 ${stat(noise[2])}; level 3 ${stat(noise[3])}`);
  t.diagnostic(`noise with follow-ups over ${noiseAll.all.length} days with a sound: all ${stat(noiseAll.all)}${spread(noiseAll.all)}; level 1 ${stat(noiseAll[1])}; level 2 ${stat(noiseAll[2])}; level 3 ${stat(noiseAll[3])}`);
  t.diagnostic(`follow-ups: given ${L.count('a follow-up given')}, said aloud ${L.count('a follow-up said aloud')}, said quietly ${L.count('a follow-up said quietly')}, withdrawn unsaid ${L.count('a follow-up withdrawn before it was said')}`);
  t.diagnostic(`the phone's predicted alarms over ${phone.all.length} days with a sound: all ${stat(phone.all)}; level 1 ${stat(phone[1])}; level 2 ${stat(phone[2])}; level 3 ${stat(phone[3])}`);
  for (const [who, map] of Object.entries(causes)) t.diagnostic(`the time to leave ${who}, by cause: ${[...map].sort().map(([k, v]) => `${k} ${v}`).join('; ')}`);
  for (const [who, w] of Object.entries(worst)) t.diagnostic(`the worst day ${who}: ${JSON.stringify(w)}`);
  const share = ([sure, about]) => `${about} of ${sure + about} with "about"${sure + about ? ` (${Math.round((100 * about) / (sure + about))}%)` : ''}`;
  for (const [how, by] of Object.entries(lastCalls)) t.diagnostic(`last calls ${how === 'said' ? 'said in the walk' : 'read as Today reads them'}: day shape off ${share(by.off)}; on ${share(by.on)}`);
  for (const [shape, map] of Object.entries(lastCallWhy)) t.diagnostic(`last calls said in the walk by why, day shape ${shape}: ${[...map].sort().map(([k, v]) => `${k} ${v}`).join('; ')}`);
  for (const [shape, [three, two]] of Object.entries(lastCallLevels)) t.diagnostic(`last calls said in the walk by level, day shape ${shape}: level 3 ${three}, level 2 ${two}${three + two ? ` (level 3 ${Math.round((100 * three) / (three + two))}%)` : ''}`);
  assert.ok(noise[0].every((x) => x === 0), 'level 0 sounded');
  assert.ok(phone[0].every((x) => x === 0), 'a level 0 alarm sounded');
  assert.ok(phone.all.length > 0, 'the phone rang somewhere');
});

/**
 * Targeted: a start is rarely said over the corpus (the planner puts a block at a recommended start,
 * and its up-next says it). Here obligations are made by hand, a fixed date each, with a recommended
 * start up to four hours before its latest start and a margin or none, and time walks from one due
 * moment to the next: a start and a last call about one date are never said within a quarter hour of
 * each other, a start is never said after its last call, and "room to spare" only with a margin.
 */
test('a start and a last call about one date are never said within a quarter hour (targeted)', (t) => {
  const rnd = seeded(7717);
  const T0 = new Date(2030, 0, 7, 9).getTime();
  const windows = Array.from({ length: 6 }, (_, d) => ({ start_ts: new Date(2030, 0, 7 + d, 0).getTime(), end_ts: new Date(2030, 0, 8 + d, 0).getTime(), area: 'work', discretionary: false }));
  let starts = 0;
  for (let k = 0; k < 300; k++) {
    const latest = T0 + (2 + Math.floor(rnd() * 100)) * 15 * MIN;
    // Off the quarter-hour grid as well: a start due now (the owner late) can fall within a quarter hour of the call.
    const rec = latest - (rnd() < 0.5 ? Math.floor(rnd() * 17) * 15 : Math.floor(rnd() * 250)) * MIN;
    const margin = rnd() < 0.5 ? 0 : 15 * (1 + Math.floor(rnd() * 4));
    const task = { id: 't', title: 'Report', priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: latest + 60 * MIN, deadline_kind: 'hard', created_at: 0 };
    let rows = [];
    let n = 0;
    const said = [];
    for (let now = T0, step = 0; now < latest && step < 12; step++) {
      const o = { type: 'task', id: 't', title: 'Report', deadline_ts: task.deadline_ts, deadline_kind: 'hard', remaining_minutes: 60, margin_minutes: margin,
        state: rec <= now ? 'due_to_start' : 'protected', latest_start: latest, recommended_start: rec, short_minutes: 0, planned_start: null, planned_end: null };
      const inp = { tasks: [task], events: [], settings: { horizonDays: 7 }, now, windows, busy: [] };
      const wanted = wantedNudges({ input: inp, plan: { blocks: [], issues: [], health: {} }, obligations: [o], unknowns: [], lead: LEAD });
      const decision = decide(wanted, rows, { night: null, session: null, time_off: null, quiet: null }, now, { armed: true, doable: new Set(['t']), day: localDay(now), makeId: () => `r${++n}` });
      rows = applyDecision(rows, decision, now, { words: (r) => nudgeWords(r.kind, r.reason, { now, titles: { t: 'Report' }, subject: { type: 'task', id: 't' } }) });
      for (const { id, quiet } of decision.deliver) {
        const r = rows.find((x) => x.id === id);
        if (!quiet) said.push({ kind: r.kind, at: now, detail: r.detail });
      }
      const ahead = rows.filter((r) => r.status === 'pending' && r.due_at > now).map((r) => r.due_at);
      if (!ahead.length) break;
      now = Math.min(...ahead);
    }
    const start = said.find((x) => x.kind === 'start');
    const call = said.find((x) => x.kind === 'last_call');
    if (start) starts += 1;
    if (start && call) assert.ok(call.at - start.at >= 15 * MIN, `case ${k}: a start at ${start.at} and a last call at ${call.at}`);
    if (start) assert.equal(start.detail.includes('room to spare'), margin > 0, `case ${k}: ${start.detail}`);
  }
  assert.ok(starts >= 50, `starts said: ${starts}`);
  t.diagnostic(`starts said: ${starts}`);
});
