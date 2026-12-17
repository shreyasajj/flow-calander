process.env.TZ = 'UTC'; // The simulated weeks are written on the UTC clock.
// Unit: eight weeks of an owner, simulated (Phase 11, Task 6): S7 (the switch) and S9 (an estimate
// raised after work began, LR17), with S10 at every working-out (support/learning-sim.js).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeProfile, profileValues } from '../../src/profile.js';
import { marginsFor } from '../../src/learning-store.js';
import { simulate, adjustLines, flat, after, closeAll } from '../support/learning-sim.js';

afterEach(closeAll);

test('S7: switched off in week three and on in week five', () => {
  let off;
  let on;
  const sim = simulate({
    bias: flat(1.6),
    events: {
      14: (s, at) => { off = at; writeProfile(s.db, { values: { 'learning.enabled': false } }, { now: at }); },
      28: (s, at) => {
        on = at;
        writeProfile(s.db, { values: { 'learning.enabled': true } }, { now: at });
        assert.equal(marginsFor(s.db, profileValues(s.db)).marginFor({ project_id: 'p1', context: null }), 50, 'on: the rows as they stand, at once');
      },
    },
  });
  const between = sim.mornings.filter((m) => m.at > off && m.at < on);
  assert.ok(between.length >= 13);
  assert.ok(between.every((m) => m.margin === 25), 'off: the stated margin');
  assert.ok(adjustLines(sim.db).every((l) => l.ts < off || l.ts > on), 'no line while off');
  const next = sim.mornings.find((m) => m.at > on);
  assert.deepEqual([next.worked?.day, next.margin], ['2030-02-05', 50], 'on: the next morning is worked out');
});

test('S9: 1.6 times, with the estimate raised after each first session: as S2 (LR17)', () => {
  const sim = simulate({ bias: flat(1.6), restate: true });
  const fifth = after(sim, 5);
  for (const m of sim.mornings) assert.equal(m.percent, m.at < fifth.at ? 0 : 50, `day ${m.day}`);
  assert.equal(adjustLines(sim.db).length, 1);
});
