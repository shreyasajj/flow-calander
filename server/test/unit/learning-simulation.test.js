process.env.TZ = 'UTC'; // The simulated weeks are written on the UTC clock.
// Unit: eight weeks of an owner, simulated (docs/superpowers/plans/2026-12-18-phase-11.md, Task 6):
// S1 to S9, with S10 at every working-out (support/learning-sim.js). The test knows the bias it
// generated: that is its judge. One file again since the simulation reuses one statement per SQL text
// (support/statements.js): the five files it was split into peaked at 354 to 468 MB each.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeProfile, profileValues } from '../../src/profile.js';
import { marginsFor, resetLearned } from '../../src/learning-store.js';
import { simulate, adjustLines, flat, after, ledgerMedian, work, closeAll, H, MIN } from '../support/learning-sim.js';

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

test('S5: one task that took ten times its estimate, in week four, changes nothing', () => {
  const plain = simulate({ bias: flat(1.6) });
  const extreme = simulate({
    bias: flat(1.6),
    events: { 24: (sim, at) => work(sim, { id: 'extreme', estimate: 30, dated: false, ran: 300, pause: 0, restate: false, at, day: 24 }) },
  });
  assert.ok(extreme.ledger.some((x) => x.id === 'extreme' && x.done === 300));
  assert.deepEqual(extreme.mornings.map((m) => m.percent), plain.mornings.map((m) => m.percent));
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

test('S8: as estimated in running time, with pauses and interruptions that double the time on the clock: as S1', () => {
  const sim = simulate({ bias: flat(1.0), slack: 0.5 });
  assert.ok(sim.ledger.every((x) => x.done === x.ran), 'only running time is counted');
  assert.deepEqual([...new Set(sim.mornings.map((m) => m.percent))], [0]);
  assert.deepEqual(adjustLines(sim.db), []);
});

test('S9: 1.6 times, with the estimate raised after each first session: as S2 (LR17)', () => {
  const sim = simulate({ bias: flat(1.6), restate: true });
  const fifth = after(sim, 5);
  for (const m of sim.mornings) assert.equal(m.percent, m.at < fifth.at ? 0 : 50, `day ${m.day}`);
  assert.equal(adjustLines(sim.db).length, 1);
});
