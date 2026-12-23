process.env.TZ = 'UTC';
// Is a last call told in time? Over the plan corpus (docs/superpowers/plans/2026-12-20-phase-12b.md,
// E3; docs/superpowers/plans/2026-12-21-phase-13.md, L3). For each case (seeds 1 to 300, or every
// LC_SEED_STEP-th, day shape off and on) and each fixed-date task the plan meets and a last call can
// ring for (hard, protected or due to start, its latest start ahead, work left), an owner who never
// starts it: the clock moves from the case's now in steps of five minutes for at most 36 hours; at each
// step, when a stored block has ended, the plan is made again as the tick makes it (planSchedule with
// the stored blocks as previous); every 15 minutes, and at every replan, obligationsOf and wantedNudges
// are read as a pass reads them. A run ends when the task's state first leaves protected and due to
// start (the plan gave the date up), or at the horizon. The judge of every rule is the test's own
// what-if plan (planSchedule with the task's earliest start moved), not obligations.js confirmLatestWhy.
//   LC1  told in time, or untold for a named cause: in every run in which the plan came to miss the
//        date, a last call for the task was due at a pass before that one, or the give-up went untold
//        for one of the causes of CAUSES, each at most its ceiling (measured, and only ever lowered);
//        "unexplained" is 0 and a cause the table does not hold fails. Each untold run is printed with
//        what its last two passes knew;
//   LC2  never stated loosely: a last call said without "about" and not "now" names a moment from which
//        the what-if meets the date, and from a grid step later does not;
//   LC3  not rung early: no last call is due while the what-if still meets the date from 45 minutes
//        after the next grid step and the quick latest start is more than 45 minutes ahead;
//   LC4  one question when it holds: a question asked at the probe whose what-if meets the date from
//        there is answered `holds` (one plan, nothing searched);
//   LC5  the twin: the same passes read with every planned start set to null (the question switched
//        off) leave BEFORE give-ups untold, the count measured on the tree before the change;
//   LC6  a call said "now" is true: (a) the stored plan covers what is left as the planner counts it
//        (planCoversLeft, exact); (b) from the first grid step after now the what-if does not meet the
//        date; (c) firm: not even with the other tasks' blocks let go (but for pins and what has begun),
//        and level 3; not firm: level 2, and let go it does meet, or the answer had no plan left (not
//        judged); (d) no session holds the task;
//   LC7  no answer names a moment at or before now: every answer heard, for any task, has no moment or
//        one after the pass's now (a moment at now forms no row: nudges.js wants one ahead).
// Also: no row of obligationsOf differs from the rows read before E3 (a digest per case, stored).
// A run is cheap only while it is far from its moment: far from both the task's planned start and its
// quick latest start (more than FAR), the facts are read once an hour, not every 15 minutes (nothing
// is due then: a last call is wanted from 30 minutes before the quick latest start, the question from
// 45 minutes before the planned start).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { scenario, planCoversLeft } from '../support/plan-corpus.js';
import { ledger, NOT_JUDGED } from '../support/ledger.js';
import { planSchedule, GRID_MS } from '../../src/plan.js';
import { obligationsOf } from '../../src/obligations.js';
import { wantedNudges } from '../../src/nudges.js';
import { TODAY_CHECKS } from '../../src/today.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const STEP = 5 * MIN;
const HORIZON = 36 * HOUR;
const AHEAD = 45 * MIN;
const LAST_CALL = 15 * MIN;
/**
 * LC1: the give-ups left untold, by the cause the last pass before each knew, over the whole corpus
 * (ceilings: the counts measured on 2026-12-18 with the question, only ever lowered; with L4, the
 * planner asked when even the quick latest start is now, the second and third measured 0: lowered to 0).
 */
const CAUSES = {
  'lost at one replan: its own planned start was more than 45 minutes ahead': 24,
  'the quick latest start is now: no last call is formed': 0,
  'out of plans': 0,
  'lost at one replan: the planner had said waiting was safe': 3,
};
/** Two tallies held from above (they are not in plan-rule-counts.json): only ever lowered. */
const TALLY_CEILINGS = {
  'calls confirmed that are not firm': 266,
  'given up only because other blocks were kept': 82,
};
const UNEXPLAINED = 'unexplained';
const FAR = 2 * HOUR;
const SEED_STEP = Number(process.env.LC_SEED_STEP ?? 1);
const FIELDS = { hard: 0.5, earliest: 0.15, done: 0.15 };
const MISSES = new Set(['hard_deadline_miss', 'window_too_small']);
const DIGESTS = new URL('../unit/fixtures/last-call-obligations.json', import.meta.url);
const L = ledger();
const TALLIES = ['cases', 'runs', 'passes', 'runs the plan gave up', 'questions held', 'questions found a moment', 'said now', 'said now, firm', 'said now, not firm for want of a plan', 'calls confirmed', 'calls confirmed that are not firm', 'given up only because other blocks were kept'];
/** LC5: LC1's give-ups untold with the question switched off, measured on the tree before E3 (M-E3 d) and again before Phase 13 L3. */
const BEFORE = 153;
const ceilGrid = (t) => Math.ceil(t / GRID_MS) * GRID_MS;
const meets = (row) => row && (row.state === 'protected' || row.state === 'due_to_start');
const inPopulation = (o, now) => o.deadline_kind === 'hard' && meets(o) && o.latest_start !== null && o.latest_start > now && o.remaining_minutes > 0;
const at = (t, t0) => `+${(t - t0) / MIN}`;

/**
 * The test's own what-if: does `task`, not started before `from`, meet its date (the stored blocks kept,
 * as the planner keeps them; `released`: the other tasks' blocks let go, but for pins and what has begun)?
 */
function meetsFrom(input, plan, task, from, released = false) {
  const tasks = input.tasks.map((t) => (t.id === task.id ? { ...t, earliest_start_ts: Math.max(t.earliest_start_ts ?? from, from) } : t));
  const kept = (b) => (b.task_id === task.id ? b.start_ts >= from : !released || b.locked || b.start_ts < input.now);
  const result = planSchedule({ ...input, tasks, previous: plan.blocks.filter(kept), options: false, makeId: () => 'what-if',
    ...(input.shape ? { previousShape: plan.shape ?? [], previousRelaxed: plan.relaxed ?? [], past: plan.past ?? input.past } : {}) });
  return !result.issues.some((i) => i.task_id === task.id && MISSES.has(i.kind));
}

/** Whether `task` meets its date in a plan that keeps only pins and what has begun (a tally, not a rule). */
function meetsReleased(input, plan, task) {
  const result = planSchedule({ ...input, previous: plan.blocks.filter((b) => b.locked || b.start_ts < input.now), options: false, makeId: () => 'released',
    ...(input.shape ? { previousShape: plan.shape ?? [], previousRelaxed: plan.relaxed ?? [], past: plan.past ?? input.past } : {}) });
  return !result.issues.some((i) => i.task_id === task.id && MISSES.has(i.kind));
}

const digests = existsSync(DIGESTS) ? JSON.parse(readFileSync(DIGESTS, 'utf8')) : {};
const seen = {};
const lc1 = { with: [], twin: [], causes: {}, printed: [] };

/** One owner who never starts `id`. */
function run(label, input0, plan0, id) {
  L.tally('runs');
  let blocks = plan0.blocks;
  let plan = plan0;
  let n = 0;
  const makeId = () => `b${++n}`;
  const task = input0.tasks.find((t) => t.id === id);
  const due = { with: false, twin: false };
  let lastRead = -Infinity;
  let far = false;
  const cache = new Map();
  // What the last pass before a give-up knew: whether a question for the task ran out of plans, and
  // what the last pass asked about it (LC1's causes); the last two passes, printed for an untold run.
  let outOfPlans = false;
  let last = 'no pass';
  const passes = [];

  for (let t = input0.now; t <= input0.now + HORIZON; t += STEP) {
    const input = { ...input0, now: t };
    const ended = t > input0.now && blocks.some((b) => b.end_ts <= t);
    if (ended) {
      plan = planSchedule({ ...input, previous: blocks, options: false, makeId });
      blocks = plan.blocks;
    }
    const every = far ? HOUR : 15 * MIN;
    if (!ended && t - lastRead < every && t !== input0.now) continue;
    lastRead = t;
    cache.clear();
    L.tally('passes');
    const obligations = obligationsOf(input, plan, TODAY_CHECKS);
    const o = obligations.find((x) => x.id === id);
    if (!meets(o)) {
      L.tally('runs the plan gave up');
      if (meetsReleased(input, plan, task)) L.tally('given up only because other blocks were kept');
      const cause = outOfPlans ? 'out of plans' : last;
      if (!due.with) {
        lc1.with.push(`${label} ${at(t, input0.now)} (${cause})`);
        lc1.causes[cause] = (lc1.causes[cause] ?? 0) + 1;
        lc1.printed.push([`${label}: given up at ${at(t, input0.now)} min (${o?.state ?? 'gone'}), ${cause}`, ...passes.slice(-2).map((p) => `  ${p}`)].join('\n'));
      }
      if (!due.twin) lc1.twin.push(label);
      return;
    }
    far = (o.planned_start === null || o.planned_start > t + FAR) && o.latest_start - t > FAR;
    const asked = [];
    const session = null;
    const facts = { input, plan, obligations, unknowns: [], lead: 5 * MIN, session, resting: {}, unattended: new Set(), waiting: [], waits: new Map(), onConfirm: (x) => asked.push(x) };
    const wanted = wantedNudges(facts);
    const twin = wantedNudges({ ...facts, obligations: obligations.map((x) => ({ ...x, planned_start: null })), onConfirm: undefined });
    const callOf = (rows) => rows.find((w) => w.kind === 'last_call' && w.subject.id === id);
    const call = callOf(wanted);
    if (callOf(twin)?.due_at <= t) due.twin = true;
    const probe = ceilGrid(t) + AHEAD;
    const what = (from, released = false) => {
      const k = `${from}:${released}`;
      if (!cache.has(k)) cache.set(k, meetsFrom(input, plan, task, from, released));
      return cache.get(k);
    };
    const mine = asked.filter((x) => x.task_id === id);
    if (mine.some((a) => a.why === 'out_of_plans')) outOfPlans = true;
    // Why a give-up at the next pass could go untold: no last call can be formed while the quick latest
    // start is now (its block running, "start now" every pass: nudges.js asks latest_start > now); or
    // the pass before had good reason to say waiting was safe (the stored plan had the task's own start
    // more than 45 minutes ahead, or the planner's own answer held or named a moment not yet due) and the
    // date was lost at one replan. Anything else is unexplained.
    if (o.latest_start <= t) last = 'the quick latest start is now: no last call is formed';
    else if (o.planned_start === null || o.planned_start > t + AHEAD) last = 'lost at one replan: its own planned start was more than 45 minutes ahead';
    else if (mine.some((a) => a.why === 'holds' || (a.why === 'confirmed' && a.at - LAST_CALL > t))) last = 'lost at one replan: the planner had said waiting was safe';
    else last = UNEXPLAINED;
    const running = plan.blocks.some((b) => b.task_id === id && b.start_ts <= t && b.end_ts > t);
    passes.push(`pass ${at(t, input0.now)}: ${o.state}, latest ${o.latest_start - t > 0 ? '+' : ''}${(o.latest_start - t) / MIN}, planned ${o.planned_start === null ? 'none' : `${o.planned_start - t >= 0 ? '+' : ''}${(o.planned_start - t) / MIN}`}`
      + `, ${running ? 'its block running' : 'no block running'}; heard ${JSON.stringify(mine.map((a) => ({ asked: (a.asked - t) / MIN, at: a.at === null ? null : (a.at - t) / MIN, why: a.why, ...(a.why === 'now' ? { firm: a.firm } : {}) })))}`
      + `; questions this pass ${asked.length} (out of plans ${asked.filter((a) => a.why === 'out_of_plans').length})`
      + `; wanted ${call ? JSON.stringify({ due: (call.due_at - t) / MIN, expires: (call.expires_at - t) / MIN, level: call.level, estimated: call.estimated }) : 'none'}`);
    for (const a of asked) {
      L.check('LC7 no answer names a moment at or before now', label, () => {
        assert.ok(a.at === null || a.at > t, `at ${at(t, input0.now)} min, task ${a.task_id} asked at ${at(a.asked, input0.now)} min answered ${a.why} at ${at(a.at, input0.now)} min`);
      });
    }
    for (const a of mine) {
      if (a.why === 'holds') L.tally('questions held');
      if (a.asked === probe && a.why === 'confirmed' && a.at < probe) L.tally('questions found a moment');
      L.check('LC4 one question when it holds', label, () => {
        if (a.asked !== probe || a.asked === o.latest_start || a.why === 'out_of_plans') return NOT_JUDGED;
        if (what(probe)) assert.equal(a.why, 'holds', `asked at ${at(probe, input0.now)} min, it meets from there, answered ${a.why}`);
        return undefined;
      });
    }
    if (!call) continue;
    const moment = call.reason.find((x) => x.term === 'latest_start');
    if (moment.now) L.tally('said now');
    if (moment.now && moment.firm) L.tally('said now, firm');
    L.check('LC2 never stated loosely', label, () => {
      if (call.estimated || moment.now) return NOT_JUDGED;
      L.tally('calls confirmed');
      if (what(moment.at + GRID_MS, true)) L.tally('calls confirmed that are not firm');
      assert.ok(what(moment.at), `the call names ${at(moment.at, input0.now)} min, from which the date is not met`);
      assert.ok(!what(moment.at + GRID_MS), `the call names ${at(moment.at, input0.now)} min, and a step later still meets the date`);
    });
    L.check('LC6 a call said now is true', label, () => {
      if (!moment.now) return NOT_JUDGED;
      const first = ceilGrid(t + 1);
      const where = `at ${at(t, input0.now)} min`;
      assert.ok(planCoversLeft(task, plan.blocks, t), `${where}: said now, and the stored plan does not cover what is left`);
      assert.equal(moment.at, first, `${where}: said now for ${at(moment.at, input0.now)} min, not the first step after now`);
      assert.ok(!what(first), `${where}: said now, yet from the first step after now the date is met`);
      assert.ok(facts.session?.task_id !== id, `${where}: said now while a session holds the task`);
      if (moment.firm) {
        assert.equal(call.level, 3, `${where}: firm, at level ${call.level}`);
        assert.ok(!what(first, true), `${where}: said that nothing later fits, yet with the rest let go it fits from the first step after now`);
        return undefined;
      }
      assert.equal(call.level, 2, `${where}: not firm, at level ${call.level}`);
      // Not firm because the pass had no plan left to ask it with the rest let go: not judged.
      if (!what(first, true) && asked.some((a) => a.why === 'out_of_plans')) {
        L.tally('said now, not firm for want of a plan');
        return NOT_JUDGED;
      }
      assert.ok(what(first, true), `${where}: said now, not firm, yet with the rest let go it does not fit from the first step after now`);
      return undefined;
    });
    if (call.due_at <= t) {
      due.with = true;
      L.check('LC3 not rung early', label, () => {
        if (o.latest_start - t <= AHEAD) return NOT_JUDGED;
        assert.ok(!what(probe), `due at ${at(t, input0.now)} min, yet the date is met from ${at(probe, input0.now)} min and the quick latest start is ${at(o.latest_start, input0.now)} min`);
      });
    }
  }
}

function room(seed, day) {
  const label = `seed ${seed}${day ? ' shaped' : ''}`;
  const input = scenario(seed, { with: FIELDS, ...(day ? { day } : {}) });
  L.tally('cases');
  let n = 0;
  const plan = planSchedule({ ...input, makeId: () => `s${++n}` });
  const rows = obligationsOf(input, plan, TODAY_CHECKS);
  seen[label] = createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
  if (digests[label] !== undefined) L.check('the rows of obligationsOf are the rows before E3', label, () => assert.equal(seen[label], digests[label]));
  for (const o of rows.filter((x) => inPopulation(x, input.now))) run(`${label} ${o.id}`, input, plan, o.id);
}

test(`a last call is told in time, over the plan corpus (every ${SEED_STEP}th seed, both shapes)`, async () => {
  for (let seed = SEED_STEP; seed <= 300; seed += SEED_STEP) {
    for (const day of [undefined, {}]) room(seed, day);
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (process.env.LC_RECORD_DIGESTS === '1') writeFileSync(DIGESTS, `${JSON.stringify(seen, null, 1)}\n`);
  console.log(`LC1: give-ups untold ${lc1.with.length} by cause ${JSON.stringify(lc1.causes)}; the twin, switched off, ${lc1.twin.length}`);
  console.log(`LC1, each untold run and its last two passes (minutes from the run's start; at each pass, minutes from it):\n${lc1.printed.join('\n')}`);
  console.log(`tallies: ${JSON.stringify(Object.fromEntries(TALLIES.map((x) => [x, L.count(x)])))}`);
  console.log(`judged: ${JSON.stringify(Object.fromEntries(L.names().map((x) => [x, L.judged(x)])))}`);
  L.check('LC1 told in time, or untold for a named cause', 'the corpus', () => {
    assert.equal(lc1.causes[UNEXPLAINED] ?? 0, 0, `${lc1.causes[UNEXPLAINED]} give-ups untold for no named cause`);
    for (const cause of Object.keys(lc1.causes)) assert.ok(cause in CAUSES || cause === UNEXPLAINED, `a cause the table does not hold: ${cause}`);
    if (SEED_STEP !== 1) return NOT_JUDGED;
    for (const [cause, ceiling] of Object.entries(CAUSES)) assert.ok((lc1.causes[cause] ?? 0) <= ceiling, `${cause}: ${lc1.causes[cause]}, over its ceiling of ${ceiling}`);
    // Only ever lowered: the counts measured over the whole corpus on 2026-12-18 (266 and 82).
    for (const [name, ceiling] of Object.entries(TALLY_CEILINGS)) assert.ok(L.count(name) <= ceiling, `${name}: ${L.count(name)}, over its ceiling of ${ceiling}`);
    return undefined;
  });
  const broken = L.broken();
  assert.equal(broken.length, 0, `${broken.length} rules break:\n${broken.join('\n')}`);
  for (const name of L.names()) L.expect(name);
});

test('LC5: with the question switched off, LC1 fails as often as before the change', (t) => {
  if (SEED_STEP !== 1) return t.skip('measured over the whole corpus');
  assert.equal(lc1.twin.length, BEFORE);
  return undefined;
});

/** Floors, under the measured run over the whole corpus (in parentheses). */
const FLOORS = {
  'runs the plan gave up': 250, // (281)
  'questions held': 8000, // (8466)
  'questions found a moment': 250, // (300)
  'said now': 600, // (760)
};

test('the file is not trivial', (t) => {
  if (SEED_STEP !== 1) return t.skip('a run of other than the whole corpus is not held to the floors');
  for (const [name, floor] of Object.entries(FLOORS)) assert.ok(L.count(name) >= floor, `${name}: ${L.count(name)} < ${floor}`);
  return undefined;
});
