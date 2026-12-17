process.env.TZ = 'UTC'; // The simulated weeks are written on the UTC clock.
// Unit: an owner's weeks, simulated twice (Phase 11, Task 6): S5, one task that took ten times its
// estimate changes nothing, with S10 at every working-out (support/learning-sim.js).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { simulate, work, flat, closeAll } from '../support/learning-sim.js';

afterEach(closeAll);

test('S5: one task that took ten times its estimate, in week four, changes nothing', () => {
  // Six weeks each (two simulations in one file stay under 500 MB): two after the extreme.
  const plain = simulate({ bias: flat(1.6), weeks: 6 });
  const extreme = simulate({
    bias: flat(1.6),
    weeks: 6,
    events: { 24: (sim, at) => work(sim, { id: 'extreme', estimate: 30, dated: false, ran: 300, pause: 0, restate: false, at, day: 24 }) },
  });
  assert.ok(extreme.ledger.some((x) => x.id === 'extreme' && x.done === 300));
  assert.deepEqual(extreme.mornings.map((m) => m.percent), plain.mornings.map((m) => m.percent));
});
