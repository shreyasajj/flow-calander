process.env.TZ = 'UTC'; // The simulated weeks are written on the UTC clock.
// Unit: eight weeks of an owner, simulated (Phase 11, Task 6): S4 (a step's edge: no swing) and S6
// (Forget in week four), with S10 at every working-out (support/learning-sim.js).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { profileValues } from '../../src/profile.js';
import { marginsFor, resetLearned } from '../../src/learning-store.js';
import { simulate, adjustLines, flat, after, ledgerMedian, closeAll, H, MIN } from '../support/learning-sim.js';

afterEach(closeAll);

test('S4: 1.5 times, at a step\'s edge: few changes, never two in a day, 25 or 50 after the first', () => {
  const sim = simulate({ bias: flat(1.5) });
  const lines = adjustLines(sim.db);
  const changes = lines.flatMap((l) => JSON.parse(l.reason).changes);
  // The movement of the median over the mornings, as the test counts it from what it ran (LR7's
  // bound as Task 2 corrected it: a rise and a fall back can each be one step of movement).
  const medians = sim.mornings.map((m) => ledgerMedian(sim, m.at - 4 * H - MIN)).filter((x) => x !== null);
  let up = 0;
  let down = 0;
  for (let i = 1; i < medians.length; i++) {
    up += Math.max(0, medians[i] - medians[i - 1]);
    down += Math.max(0, medians[i - 1] - medians[i]);
  }
  assert.ok(changes.length <= 2 + (up + 3 * down) / 25, `${changes.length} changes, up ${up}, down ${down}`);
  assert.equal(new Set(lines.map((l) => JSON.parse(l.reason).day)).size, lines.length, 'no day holds two changes');
  assert.ok(lines.every((l) => JSON.parse(l.reason).changes.length === 1));
  const first = sim.mornings.findIndex((m) => m.percent > 0);
  assert.ok(first > 0);
  assert.ok(sim.mornings.slice(first).every((m) => m.percent === 25 || m.percent === 50), JSON.stringify(sim.mornings.slice(first).map((m) => m.percent)));
  // LR7 from each line's own evidence: a fall only when the median is a full step under what was in
  // force; a rise never above the median's own whole steps.
  for (const c of changes) {
    if (c.to < c.from) assert.ok(c.median_x100 - 100 <= c.from - 25, `a fall inside the dead band: ${JSON.stringify(c)}`);
    else assert.ok(c.to <= c.median_x100 - 100, `a rise above the evidence: ${JSON.stringify(c)}`);
  }
});

test('S6: Forget in week four: the stated margin from that instant, 0 through four more, 50 the morning after the fifth', () => {
  let forgotAt;
  let count;
  const sim = simulate({
    bias: flat(1.6),
    events: { 24: (s, at) => {
      forgotAt = at;
      count = s.ledger.length;
      resetLearned(s.db, at, { scope: 'project', key: 'p1' }, { actor: 'user' }, s.deps);
      assert.equal(marginsFor(s.db, profileValues(s.db)).marginFor({ project_id: 'p1', context: null }), 25, 'at once');
    } },
  });
  const fifth = after(sim, count + 5);
  for (const m of sim.mornings.filter((x) => x.at > forgotAt)) assert.equal(m.percent, m.at < fifth.at ? 0 : 50, `day ${m.day}`);
});
