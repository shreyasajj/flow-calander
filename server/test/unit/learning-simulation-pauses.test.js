process.env.TZ = 'UTC'; // The simulated weeks are written on the UTC clock.
// Unit: six weeks of an owner, simulated (Phase 11, Task 6): S8, pauses and interruptions that double
// the time on the clock teach nothing, with S10 at every working-out (support/learning-sim.js).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { simulate, adjustLines, flat, closeAll } from '../support/learning-sim.js';

afterEach(closeAll);

test('S8: as estimated in running time, with pauses and interruptions that double the time on the clock: as S1', () => {
  // Six weeks: twice the session calls of the others, under 500 MB alone.
  const sim = simulate({ bias: flat(1.0), slack: 0.5, weeks: 6 });
  assert.ok(sim.ledger.every((x) => x.done === x.ran), 'only running time is counted');
  assert.deepEqual([...new Set(sim.mornings.map((m) => m.percent))], [0]);
  assert.deepEqual(adjustLines(sim.db), []);
});
