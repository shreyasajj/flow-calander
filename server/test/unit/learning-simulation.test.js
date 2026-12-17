process.env.TZ = 'UTC'; // The simulated weeks are written on the UTC clock.
// Unit: eight weeks of an owner, simulated (docs/superpowers/plans/2026-12-18-phase-11.md, Task 6):
// S1 to S3, with S10 at every working-out (support/learning-sim.js). The test knows the bias it
// generated: that is its judge. S4 and S5 are in learning-simulation-edges.test.js, S6 to S9 in
// learning-simulation-owner.test.js: each file alone stays under 500 MB.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { simulate, adjustLines, flat, after, closeAll } from '../support/learning-sim.js';

afterEach(closeAll);

test('S1: work that takes its estimates: 0 on every day, and no line is ever written', () => {
  const sim = simulate({ bias: flat(1.0) });
  assert.ok(sim.ledger.length >= 80, `${sim.ledger.length} tasks`);
  assert.ok(sim.ledger.every((x) => x.done === x.ran), 'every minute ran was counted');
  assert.deepEqual([...new Set(sim.mornings.map((m) => m.percent))], [0]);
  assert.deepEqual(adjustLines(sim.db), []);
});

test('S2: 1.6 times: 0 until the morning after the fifth, then 50, one line in eight weeks; every dated start from then on no later than without it', () => {
  const sim = simulate({ bias: flat(1.6), probe: true });
  const fifth = after(sim, 5);
  for (const m of sim.mornings) assert.equal(m.percent, m.at < fifth.at ? 0 : 50, `day ${m.day}`);
  assert.equal(adjustLines(sim.db).length, 1);
  for (const m of sim.mornings) {
    assert.equal(m.probe.latest[0], m.probe.latest[1], `day ${m.day}: the latest start is not moved`);
    if (m.at < fifth.at) assert.equal(m.probe.learned, m.probe.plain, `day ${m.day}: nothing learned, nothing different`);
    else assert.ok(m.probe.learned <= m.probe.plain, `day ${m.day}`);
  }
  assert.ok(sim.mornings.filter((m) => m.at >= fifth.at && m.probe.learned < m.probe.plain).length >= 10, 'earlier on most mornings');
});

test('S3: twice as long for four weeks, then as estimated: reaches 100, falls to 0 within twelve and a night, never rises after', () => {
  const sim = simulate({ bias: (day) => (day < 28 ? 2.0 : 1.0) });
  assert.ok(sim.mornings.some((m) => m.percent === 100), 'reaches 100');
  const changed = sim.ledger.findIndex((x) => x.day >= 28);
  const zero = after(sim, changed + 12);
  assert.equal(zero.percent, 0, 'within twelve finished tasks and one night');
  const firstFall = sim.mornings.findIndex((m, i) => i > 0 && m.percent < sim.mornings[i - 1].percent);
  for (let i = firstFall + 1; i < sim.mornings.length; i++) assert.ok(sim.mornings[i].percent <= sim.mornings[i - 1].percent, `no rise after the fall, day ${i}`);
});
