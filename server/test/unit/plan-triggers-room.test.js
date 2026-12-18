process.env.TZ = 'UTC';
// Two of the planner's triggers (SCHEDULING.md §10), read on the plan corpus (docs/superpowers/plans/
// 2026-12-21-phase-13.md, T1): seeds 1 to 300, day shape off and on. The corpus is built to stress the
// planner, so the numbers decide no planner change; they are recorded and held as ceilings, so that a
// later planner edit cannot make them worse unseen.
//   FI1  the witness is a schedule: the test's own relaxed placement of the judged hard tasks is checked
//        before it is believed: no two pieces overlap; every piece lies in time the task may use (its
//        area's windows and the discretionary ones less events and busy time, read here from now, not
//        from the placement's own list), after its earliest start and before its date; each task's
//        pieces sum to what it has left;
//   FI2  false infeasibility is counted, and does not grow: the cases whose plan reports a hard miss of
//        a judged hard task while the witness fits every judged hard date, at most FALSE_INFEASIBLE (a
//        miss of a date already past, or past the horizon, is not counted: no witness places it);
//   CH1  churn from an unrelated change is counted, and does not grow: one undated hour is added and the
//        case planned again from its stored blocks; the minutes of other tasks' blocks whose start
//        changed, past the two-hour freeze, are summed; the cases over 60 are at most CHURNED.
// The relaxed placement: each judged hard task (hard, its date ahead and inside the horizon, work left)
// with its usable time (workableOf: its area's windows and the discretionary ones, less events, busy
// time and the ways of events, from now or its earliest start to its date); chunk minimums, focus
// grouping, breaks and gaps ignored. The merged elementary intervals are walked in time order and each
// is given to the released, unfinished task allowed there with the earliest date. It either completes
// every hard task before its date (a witness) or it does not (no claim). A case with a hard task that
// has its own way there or back makes no claim (that time is not modelled here).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scenario, checkRuleCounts, workableOf, horizonOf } from '../support/plan-corpus.js';
import { ledger } from '../support/ledger.js';
import { planSchedule } from '../../src/plan.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const SEEDS = 300;
const FIELDS = { hard: 0.5, earliest: 0.15, done: 0.15 };
const MISSES = new Set(['hard_deadline_miss', 'window_too_small']);
/** CH1: blocks starting this soon after now are inside the freeze; a move there is not churn. */
const FREEZE = 2 * HOUR;
/** CH1: a case is churned when more than this many minutes of other tasks' blocks moved. */
const CHURN_MINUTES = 60;
/**
 * FI2: the count measured over the whole corpus on 2026-12-18 (a ceiling, only ever lowered): at most
 * 25 of 361 (6.9%), of which 14 are explained by minimum pieces; at most 11 (3.0%) otherwise; none
 * shown to be a planner fault under the planner's own rules. An upper bound: the witness ignores
 * minimum pieces, the grid and breaks (the 14 are tight seeds whose minimum pieces are longer than the
 * gaps between their meetings).
 */
const FALSE_INFEASIBLE = 25;
/**
 * CH1: the count measured likewise: 0 of 600. The planner keeps every stored block, so an added hour
 * (planned in 415 cases) moved nothing outside the freeze; on this corpus CH1 cannot fail as built,
 * and holds a later planner edit that would move stored blocks to the same zero. It bites: the mutation
 * "an added task releases every kept block" is caught by CH1 alone.
 */
const CHURNED = 0;
const L = ledger();
const TALLIES = ['cases', 'plans with a hard miss', 'plans with none', 'witnesses', 'false infeasibility', 'no claim: a hard task with its own way',
  'planner meets, the witness does not', 'the added hour planned', 'the added task moved something', 'the added task moved nothing', 'churned'];
const worst = { false: [], churn: [] };

const left = (t) => Math.max(0, t.duration_minutes - (t.done_minutes ?? 0));
const judgedHard = (input) => (t) => t.deadline_kind === 'hard' && t.deadline_ts != null && t.deadline_ts > input.now && t.deadline_ts <= horizonOf(input) && left(t) > 0;
const inside = (list, a, b) => list.some(([s, e]) => s <= a && b <= e);

/** The relaxed placement of `hard` (see the header). → { pieces: [{ task_id, start_ts, end_ts }], done } */
function relaxed(input, plan, hard) {
  const usable = new Map(hard.map((t) => [t.id, workableOf(input, plan, t, Math.max(input.now, t.earliest_start_ts ?? input.now), t.deadline_ts)]));
  const edges = [...new Set([...usable.values()].flatMap((list) => list.flat()))].sort((x, y) => x - y);
  const rest = new Map(hard.map((t) => [t.id, left(t) * MIN]));
  const pieces = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const [a, b] = [edges[i], edges[i + 1]];
    let at = a;
    const allowed = hard.filter((t) => rest.get(t.id) > 0 && inside(usable.get(t.id), a, b)).sort((x, y) => x.deadline_ts - y.deadline_ts || (x.id < y.id ? -1 : 1));
    for (const t of allowed) {
      if (at >= b) break;
      const given = Math.min(rest.get(t.id), b - at);
      pieces.push({ task_id: t.id, start_ts: at, end_ts: at + given });
      rest.set(t.id, rest.get(t.id) - given);
      at += given;
    }
  }
  return { pieces, done: [...rest.values()].every((x) => x === 0) };
}

/** FI1: `pieces` judged as a schedule of `hard`, apart from how they were made. */
function judgeWitness(input, plan, hard, pieces) {
  const sorted = [...pieces].sort((x, y) => x.start_ts - y.start_ts);
  for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i].start_ts >= sorted[i - 1].end_ts, `${sorted[i - 1].task_id} and ${sorted[i].task_id} overlap`);
  for (const t of hard) {
    const free = workableOf(input, plan, t, input.now, t.deadline_ts);
    const mine = pieces.filter((p) => p.task_id === t.id);
    for (const p of mine) {
      assert.ok(p.start_ts >= input.now && p.start_ts >= (t.earliest_start_ts ?? -Infinity), `${t.id}: a piece at ${new Date(p.start_ts).toISOString()} before it may start`);
      assert.ok(p.end_ts <= t.deadline_ts, `${t.id}: a piece ends after its date`);
      assert.ok(inside(free, p.start_ts, p.end_ts), `${t.id}: a piece at ${new Date(p.start_ts).toISOString()} outside its usable time`);
    }
    assert.equal(mine.reduce((s, p) => s + p.end_ts - p.start_ts, 0), left(t) * MIN, `${t.id}: the pieces do not sum to what it has left`);
  }
}

function room(seed, day) {
  const label = `seed ${seed}${day ? ' shaped' : ''}`;
  const input = scenario(seed, { with: FIELDS, ...(day ? { day } : {}) });
  L.tally('cases');
  let n = 0;
  const makeId = () => `s${++n}`;
  const plan = planSchedule({ ...input, makeId });
  const hard = input.tasks.filter(judgedHard(input));
  // A miss of a judged hard task (a date already past, or past the horizon, is not one the witness places).
  const judged = new Set(hard.map((t) => t.id));
  const misses = plan.issues.filter((i) => MISSES.has(i.kind) && judged.has(i.task_id));
  const missed = misses.length > 0;
  L.tally(missed ? 'plans with a hard miss' : 'plans with none');

  // FI1 and FI2: the witness, checked, then counted.
  if (hard.some((t) => t.travel_before_minutes || t.travel_after_minutes)) L.tally('no claim: a hard task with its own way');
  else {
    const { pieces, done } = relaxed(input, plan, hard);
    if (done) {
      L.tally('witnesses');
      L.check('FI1 the witness is a schedule', label, () => judgeWitness(input, plan, hard, pieces));
      if (missed) {
        L.tally('false infeasibility');
        const short = misses.reduce((s, i) => s + i.shortfall_minutes, 0);
        worst.false.push({ label, short, tight: seed % 5 === 0 });
      }
    } else if (!missed && hard.length) L.tally('planner meets, the witness does not');
  }

  // CH1: one undated hour added, planned again from the stored blocks.
  const added = { id: 'added', title: 'Added', priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: 5 };
  const again = planSchedule({ ...input, tasks: [...input.tasks, added], previous: plan.blocks, makeId });
  const after = new Map(again.blocks.map((b) => [b.id, b.start_ts]));
  const moved = plan.blocks.filter((b) => b.start_ts >= input.now + FREEZE && after.get(b.id) !== b.start_ts).reduce((s, b) => s + (b.end_ts - b.start_ts), 0) / MIN;
  L.tally(moved > 0 ? 'the added task moved something' : 'the added task moved nothing');
  if (again.blocks.some((b) => b.task_id === 'added')) L.tally('the added hour planned');
  if (moved > CHURN_MINUTES) {
    L.tally('churned');
    worst.churn.push({ label, moved });
  }
}

test(`two planner triggers, over the plan corpus (seeds 1 to ${SEEDS}, both shapes)`, () => {
  for (let seed = 1; seed <= SEEDS; seed++) for (const day of [undefined, {}]) room(seed, day);
  const share = (x, of) => `${x} of ${of} (${((100 * x) / Math.max(1, of)).toFixed(1)}%)`;
  const top = (list, key) => [...list].sort((x, y) => y[key] - x[key]).slice(0, 5).map((x) => `${x.label} ${x[key]}`).join('; ');
  console.log(`M-T1 (a) plans with a hard miss whose witness fits every hard date: ${share(L.count('false infeasibility'), L.count('plans with a hard miss'))}; the most minutes short: ${top(worst.false, 'short') || 'none'}`);
  console.log(`M-T1 (a) of those, on a tight seed (minimum pieces longer than the gaps between meetings, which the witness ignores): ${worst.false.filter((x) => x.tight).length}`);
  console.log(`M-T1 (b) cases with more than ${CHURN_MINUTES} minutes of other blocks moved by an added hour: ${share(L.count('churned'), L.count('cases'))}; the most: ${top(worst.churn, 'moved') || 'none'}`);
  console.log(`tallies: ${JSON.stringify(Object.fromEntries(TALLIES.map((x) => [x, L.count(x)])))}`);
  L.check('FI2 false infeasibility does not grow', 'the corpus', () => assert.ok(L.count('false infeasibility') <= FALSE_INFEASIBLE, `${L.count('false infeasibility')} cases, more than the ${FALSE_INFEASIBLE} recorded`));
  L.check('CH1 churn from an unrelated change does not grow', 'the corpus', () => assert.ok(L.count('churned') <= CHURNED, `${L.count('churned')} cases, more than the ${CHURNED} recorded`));
  const broken = L.broken();
  assert.equal(broken.length, 0, `${broken.length} rules break:\n${broken.join('\n')}`);
  for (const name of L.names()) L.expect(name);
});

/** Floors, under the measured run (in parentheses). */
const FLOORS = {
  cases: 600, // (600)
  'plans with a hard miss': 330, // (361)
  'plans with none': 210, // (239)
  witnesses: 220, // (250)
  'the added hour planned': 370, // (415)
  'the added task moved nothing': 550, // (600; "moved something" measured 0, so it has no floor)
};

test('the corpus is not trivial', () => {
  for (const [name, floor] of Object.entries(FLOORS)) assert.ok(L.count(name) >= floor, `${name}: ${L.count(name)} < ${floor}`);
});

test('every rule is judged on the cases it was judged on before', () => {
  checkRuleCounts('plan-triggers', L, TALLIES);
});
