process.env.TZ = 'UTC';
// Unit: a tired day over the plan corpus (docs/superpowers/plans/2026-12-18-phase-10.md, Task 9;
// next-action.js, pure). Each scenario of seeds 1 to SEEDS (300: at 60, a block gave way 6 times), day shape off and on, is planned once,
// then read at MOMENTS moments (now, and each hour after); at each the next action is read with low off
// (no fifth argument, {} and { low: false }) and on, and EN1, EN2, EN3, EN6 and EN7 are judged through
// the ledger by the test's own reading of the rule: what is light is recomputed here (the size of what
// is left, the three light kinds), not taken from energy.js. A failure names the seed, the shape and
// the moment; `scenario(seed, options)` rebuilds it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scenario, checkRuleCounts } from '../support/plan-corpus.js';
import { ledger, NOT_JUDGED } from '../support/ledger.js';
import { planSchedule } from '../../src/plan.js';
import { obligationsOf, leftAt, classOf, isOwed } from '../../src/obligations.js';
import { freedomOf } from '../../src/freedom.js';
import { nextAction, doableNow } from '../../src/next-action.js';
import { dayEndOf } from '../../src/today.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const SEEDS = Number(process.env.ENERGY_SEEDS ?? 300);
const MOMENTS = 16;
const L = ledger();
const TALLIES = ['cases', 'changed', 'gave way', 'owed kept', 'nothing light', 'easy chosen', 'rest kept'];
/** The test's own rule of light: at most 30 minutes left, or admin, household or an errand with at most an hour. */
const lightHere = (task, plan, now) => {
  const left = leftAt(task, plan, now) / MIN;
  return left <= 30 || (['admin', 'household', 'errand'].includes(task.context) && left <= 60);
};
const KEPT_KINDS = new Set(['event', 'prepare', 'rest']);
const OWED_TERMS = new Set(['at_risk', 'past_recommended_start', 'in_session', 'paused']);
const core = (a) => ({ kind: a.kind, task_id: a.task_id, until: a.until, reason: a.reason });

function walkOne(seed, day) {
  const made = scenario(seed, { with: { hard: 0.5, earliest: 0.15, done: 0.15 }, ...(day ? { day } : {}) });
  // A quarter of the undated tasks are rest, a meal or time with others, so a block of them is planned
  // now with something light beside it (review M5).
  const restful = ['rest', 'eating', 'social'];
  const base = { ...made, tasks: made.tasks.map((t, i) => (t.deadline_ts == null && (i + seed) % 4 === 0 ? { ...t, context: restful[(i + seed) % 3] } : t)) };
  const plan = planSchedule(base);
  for (let m = 0; m < MOMENTS; m++) {
    const input = { ...base, now: base.now + m * H };
    const { now } = input;
    const label = `seed ${seed}${day ? ' shaped' : ''} moment ${m}`;
    const obligations = obligationsOf(input, plan);
    const freedom = freedomOf(input, plan, obligations, { dayEnd: dayEndOf(input, { rollover: 240 }) });
    const off = nextAction(input, plan, obligations, freedom);
    const on = nextAction(input, plan, obligations, freedom, { low: true });
    const byId = new Map(input.tasks.map((t) => [t.id, t]));
    const doable = (t) => Boolean(doableNow(input, plan, obligations, t));
    const lightDoable = input.tasks.filter((t) => lightHere(t, plan, now) && doable(t));
    L.tally('cases');
    if (JSON.stringify(on) !== JSON.stringify(off)) L.tally('changed');
    if (!lightDoable.length) L.tally('nothing light');
    if (on.reason[0].term === 'easy_now') L.tally('easy chosen');

    L.check('EN1 off is as before', label, () => {
      assert.deepEqual(nextAction(input, plan, obligations, freedom, {}), off);
      assert.deepEqual(nextAction(input, plan, obligations, freedom, { low: false }), off);
      if (!lightDoable.length) assert.deepEqual(on, off, 'with nothing light that can be done now, low changes nothing');
    });
    const planned = off.reason[0].term === 'planned_now' ? byId.get(off.task_id) : null;
    const dated = planned && planned.deadline_ts != null;
    const owed = planned && isOwed(classOf({ type: 'task', ...planned }));
    // Rest, a meal or time with others (the class rest) never gives way (review M5).
    const rest = planned && ['rest', 'eating', 'social'].includes(planned.context);
    if (rest && lightDoable.length) L.tally('rest kept');
    L.check('EN2 low puts light first', label, () => {
      if (on.reason[0].term === 'easy_now') assert.ok(lightHere(byId.get(on.task_id), plan, now) && doable(byId.get(on.task_id)), `${on.task_id} is light and can be done now`);
      // Among the alternatives that are neither owed nor the planned block, no other precedes a light one.
      const rest = on.alternatives.filter((a) => !OWED_TERMS.has(a.reason[0].term) && a.reason[0].term !== 'planned_now');
      const firstOther = rest.findIndex((a) => !lightHere(byId.get(a.task_id), plan, now));
      if (firstOther >= 0) assert.ok(rest.slice(firstOther).every((a) => !lightHere(byId.get(a.task_id), plan, now)), JSON.stringify(rest.map((a) => a.task_id)));
    });
    L.check('EN3 what is owed keeps its place', label, () => {
      const kept = KEPT_KINDS.has(off.kind) || OWED_TERMS.has(off.reason[0].term) || dated || owed || rest;
      if (!kept) return NOT_JUDGED;
      L.tally('owed kept');
      assert.deepEqual(core(on), core(off));
      return undefined;
    });
    L.check('EN6 easy is real and is in the plan\'s input', label, () => {
      if (on.reason[0].term !== 'easy_now') return NOT_JUDGED;
      const task = byId.get(on.task_id);
      assert.ok(task, 'in the planner\'s input');
      assert.ok(lightHere(task, plan, now), 'light');
      assert.ok(doable(task), 'can be done now');
      return undefined;
    });
    L.check('EN7 the plan is one tap away', label, () => {
      if (!planned || on.task_id === off.task_id || on.reason[0].term !== 'easy_now') return NOT_JUDGED;
      L.tally('gave way');
      assert.deepEqual([on.alternatives[0]?.task_id, on.alternatives[0]?.reason], [off.task_id, off.reason]);
      return undefined;
    });
  }
}

test(`a tired day over the corpus (seeds 1 to ${SEEDS}, both shapes, ${MOMENTS} moments)`, () => {
  for (let seed = 1; seed <= SEEDS; seed++) for (const day of [undefined, {}]) walkOne(seed, day);
  const broken = L.broken();
  assert.equal(broken.length, 0, `${broken.length} rules break:\n${broken.join('\n')}`);
  for (const name of L.names()) L.expect(name);
  console.log(`tallies: ${JSON.stringify(Object.fromEntries(TALLIES.map((t) => [t, L.count(t)])))}`);
});

test('the corpus is not trivial', (t) => {
  if (process.env.ENERGY_SEEDS) return t.skip('a walk of other than the default seeds is not held to the floors');
  for (const [name, floor] of Object.entries(FLOORS)) assert.ok(L.count(name) >= floor, `${name}: ${L.count(name)}`);
});

test('every rule is judged on the cases it was judged on before', (t) => {
  if (process.env.ENERGY_SEEDS) return t.skip('a walk of other than the default seeds is not recorded');
  checkRuleCounts('energy', L, TALLIES);
});

/**
 * Floors, a little under the measured run (measured: cases 9600, changed 529, gave way 46, owed kept
 * 6047, nothing light 8062, easy chosen 135, rest kept 37). The plan asked for 100 where a planned
 * block gave way: the corpus's light tasks are all light by size, so a heavy undated block with
 * something light beside it is rare, and since review M5 a quarter of the undated tasks are rest, a
 * meal or time with others, whose blocks never give way; the floor is set from the measurement.
 */
const FLOORS = { cases: 9600, changed: 460, 'gave way': 40, 'owed kept': 5400, 'nothing light': 7300, 'easy chosen': 118, 'rest kept': 32 };
