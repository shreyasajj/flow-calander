process.env.TZ = 'UTC';
// M3, read again after the Phase 10 review: how often a day has less open own time than the upkeep
// budget, as the owner meets it. The walk's own reading (upkeep-properties.test.js reading()) compares
// what is left of the day from now, at any hour of the walk, so a reading late in the evening counts as
// short whatever the day held. Here each owner-day of the plan corpus (seeds 1 to SEEDS, day shape off
// and on) is planned from the start of that day (the rollover, 04:00) and read once there:
// `freedom.open_minutes_today` against the default budget, 25 minutes; and the same day planned with no
// task, to tell a day its hours and events leave no own time from one its tasks fill. Reported, not
// judged: the corpus is built to stress the planner, not to look like an owner's day, so Decision 3
// (no time reserved for upkeep) is the owner's to revisit with this number.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scenario } from '../support/plan-corpus.js';
import { planSchedule } from '../../src/plan.js';
import { obligationsOf } from '../../src/obligations.js';
import { freedomOf } from '../../src/freedom.js';
import { dayEndOf } from '../../src/today.js';
import { BUDGET_DEFAULT } from '../../src/upkeep.js';

const H = 60 * 60 * 1000;
const SEEDS = Number(process.env.ROOM_SEEDS ?? 300);
const ROLLOVER = 4 * H;

/** The start of the owner's day `now` falls in (UTC, the rollover at 04:00). */
const dayStartOf = (now) => {
  const d = new Date(now - ROLLOVER);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + ROLLOVER;
};

test(`M3 at the start of each owner-day of the corpus (seeds 1 to ${SEEDS}, both shapes): open own time under the budget`, () => {
  let days = 0;
  let short = 0;
  let none = 0;
  let noOwn = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    for (const day of [undefined, {}]) {
      const made = scenario(seed, { with: { hard: 0.5, earliest: 0.15, done: 0.15 }, ...(day ? { day } : {}) });
      const input = { ...made, now: dayStartOf(made.now) };
      const openOf = (x) => {
        const plan = planSchedule(x);
        return freedomOf(x, plan, obligationsOf(x, plan), { dayEnd: dayEndOf(x, { rollover: 240 }) }).open_minutes_today;
      };
      const open = openOf(input);
      days += 1;
      if (open < BUDGET_DEFAULT) short += 1;
      if (open === 0) none += 1;
      if (open < BUDGET_DEFAULT && openOf({ ...input, tasks: [] }) < BUDGET_DEFAULT) noOwn += 1;
    }
  }
  console.log(`M3 at the day's start: ${short} of ${days} owner-days (${((100 * short) / days).toFixed(1)}%) had under ${BUDGET_DEFAULT} minutes of open own time (${none} none); ${noOwn} of them had under ${BUDGET_DEFAULT} even with no task, ${short - noOwn} were filled by planned tasks`);
  assert.equal(days, 2 * SEEDS);
});
