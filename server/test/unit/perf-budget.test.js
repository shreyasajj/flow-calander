// Unit: the performance budgets' helpers (test/support/plan-corpus.js, E4): the lowest of nine by a
// fake clock, the scale and its clamp, "not judged" on a machine too slow or unsteady, and what a
// verdict does to a test (a skip that says so, or a failure under PERF_STRICT=1). No time is measured.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpuLowest, cpuLowestOf, withinBudget as timedCase, judgeBudget, reportBudget, limitOf, notJudgedBanner, notJudged, MAX_SCALE, REGRESSION, RATIO_SLACK } from '../support/plan-corpus.js';

/** A clock that reads the next of `ticks` at each call. */
const fakeClock = (ticks) => {
  let i = 0;
  return () => ticks[i++];
};

test('the lowest of the runs, and the median beside it, after one call to warm up', () => {
  // Nine runs: each started/finished pair of readings, durations 5, 3, 9, 4, 4, 8, 6, 7, 5.
  const durations = [5, 3, 9, 4, 4, 8, 6, 7, 5];
  let t = 0;
  const ticks = durations.flatMap((d) => [t, (t += d)]);
  let calls = 0;
  assert.deepEqual(cpuLowest(() => { calls += 1; }, 9, fakeClock(ticks)), { lowest: 3, median: 5 });
  assert.equal(calls, 10, 'one more to warm up');
});

test('a batched reading is the per-call cost: each reading times `batch` calls and is divided by it, after one batch to warm up', () => {
  // Five readings of four calls each: 20, 12, 36, 16, 16 ms of a batch, so 5, 3, 9, 4, 4 per call.
  const batches = [20, 12, 36, 16, 16];
  let t = 0;
  const ticks = batches.flatMap((d) => [t, (t += d)]);
  let calls = 0;
  assert.deepEqual(cpuLowestOf(() => { calls += 1; }, { batch: 4, runs: 5, clock: fakeClock(ticks) }), { lowest: 3, median: 4 });
  assert.equal(calls, 24, 'one batch more to warm up');
});

test('withinBudget with a batch judges the per-call cost', () => {
  // Five readings of four calls each by a fake clock: 20, 12, 36, 16, 16 ms a batch, so 3 ms a call at
  // the lowest. The yardstick reads quiet. A budget of 3.5 passes the call; the batch's 12 would not.
  const batches = [20, 12, 36, 16, 16];
  const clockOf = () => {
    let t = 0;
    return fakeClock(batches.flatMap((d) => [t, (t += d)]));
  };
  const quiet = () => 1.8;
  const t = { diagnostic: () => {}, skip: () => {} };
  let calls = 0;
  const m = timedCase(t, 'four calls a reading', () => { calls += 1; }, 3.5, { batch: 4, runs: 5, clock: clockOf(), yard: quiet, base: 1.8 });
  assert.deepEqual([m.lowest, m.median, m.judged, calls], [3, 4, true, 24]);
  assert.throws(() => timedCase(t, 'four calls a reading', () => {}, 2.9, { batch: 4, runs: 5, clock: clockOf(), yard: quiet, base: 1.8 }), /lowest 3\.00 ms .* limit 2\.9 ms/);
  // Without a batch, one call a reading, as before: the lowest of the same five readings, 12 ms.
  const one = timedCase(t, 'one call a reading', () => {}, 100, { runs: 5, clock: clockOf(), yard: quiet, base: 1.8 });
  assert.equal(one.lowest, 12);
});

const flat = (ms) => (scale) => ms * scale;

test('on the quiet machine the budget is as written: a doubling fails', () => {
  const quiet = { budget: flat(30), yardstick: [3, 3.1], base: 3 };
  assert.deepEqual(judgeBudget({ ...quiet, ms: 20 }).verdict, 'pass');
  const doubled = judgeBudget({ ...quiet, ms: 40 });
  assert.deepEqual([doubled.verdict, doubled.limit, doubled.scale], ['fail', 30, 1]);
});

test('a faster machine never tightens the budget', () => {
  const v = judgeBudget({ ms: 29, budget: flat(30), yardstick: [1.5, 1.6], base: 3 });
  assert.deepEqual([v.verdict, v.scale, v.limit], ['pass', 1, 30]);
});

test('a machine up to three times slower passes the unchanged code, and still fails a doubling', () => {
  // Two and a half times slower: the code's own 20 ms reads 50, its double 100.
  const slow = { budget: flat(30), yardstick: [7.5, 7.6], base: 3 };
  const same = judgeBudget({ ...slow, ms: 50 });
  assert.deepEqual([same.verdict, same.scale, same.limit], ['pass', 2.5, 75]);
  assert.equal(judgeBudget({ ...slow, ms: 100 }).verdict, 'fail');
  assert.equal(judgeBudget({ ms: 89, budget: flat(30), yardstick: [9, 9], base: 3 }).verdict, 'pass', 'exactly three times');
});

test('past three times slower: not judged, never passed', () => {
  const v = judgeBudget({ ms: 1, budget: flat(30), yardstick: [16.3, 16.5], base: 3 });
  assert.equal(v.verdict, 'not_judged');
  assert.equal(v.limit, 30 * MAX_SCALE, 'the limit is clamped at three times');
  assert.match(v.why, /5\.4 times slower than the quiet one/);
});

test('a machine whose speed changed during the measurement: not judged', () => {
  const v = judgeBudget({ ms: 1, budget: flat(30), yardstick: [3, 4.6], base: 3 });
  assert.equal(v.verdict, 'not_judged');
  assert.match(v.why, /speed changed/);
  assert.equal(judgeBudget({ ms: 1, budget: flat(30), yardstick: [4.4, 3], base: 3 }).verdict, 'pass', 'within half: judged');
});

test('a ratio budget is handed the scale for its own fixed part', () => {
  const today = 20;
  const v = judgeBudget({ ms: 33, budget: (scale) => today * 1.5 + 5 * scale, yardstick: [6, 6], base: 3 });
  assert.deepEqual([v.verdict, v.limit], ['pass', 40]);
  assert.equal(judgeBudget({ ms: 41, budget: (scale) => today * 1.5 + 5 * scale, yardstick: [6, 6], base: 3 }).verdict, 'fail');
});

test('a ratio is judged on a slow machine (both sides slow together), but not while its speed changes', () => {
  const slow = judgeBudget({ ms: 80, budget: (scale) => 60 * 1.05 + scale, yardstick: [16, 17], base: 3, ratio: true });
  assert.deepEqual([slow.verdict, slow.limit], ['fail', 66], 'the fixed part grows at most three times');
  assert.equal(judgeBudget({ ms: 60, budget: (scale) => 60 * 1.05 + scale, yardstick: [16, 17], base: 3, ratio: true }).verdict, 'pass');
  assert.equal(judgeBudget({ ms: 60, budget: (scale) => 60 * 1.05 + scale, yardstick: [16, 30], base: 3, ratio: true }).verdict, 'not_judged');
});

test('a case with a recorded quiet cost fails at a doubling of it, below a loose budget', () => {
  assert.equal(REGRESSION, 1.5);
  const limit = limitOf(200, 5);
  assert.equal(limit(1), 7.5);
  assert.equal(limit(2), 15, 'scaled like the budget');
  assert.equal(limitOf(30, 25)(1), 30, 'never looser than the written budget');
  assert.equal(limitOf(30)(1.5), 45, 'without a recorded cost, the budget alone');
  assert.equal(judgeBudget({ ms: 10, budget: limit, yardstick: [1.8, 1.8], base: 1.8 }).verdict, 'fail', 'a doubling of 5 fails');
  assert.equal(judgeBudget({ ms: 6, budget: limit, yardstick: [1.8, 1.8], base: 1.8 }).verdict, 'pass');
});

test('a faster machine tightens a recorded case: a doubling cannot hide behind the scale (probe 11)', () => {
  assert.equal(RATIO_SLACK, 1.3);
  // Quiet machine: the yardstick 1.8 ms, the case 5 ms. A machine twice as fast reads them 0.9 and 2.5.
  const fast = { budget: limitOf(200, 5), yardstick: [0.9, 0.9], base: 1.8, quiet: 5 };
  assert.equal(judgeBudget({ ...fast, ms: 2.5 }).verdict, 'pass', 'the unchanged code');
  const doubled = judgeBudget({ ...fast, ms: 5 });
  assert.equal(judgeBudget({ ...fast, ms: 5, quiet: undefined }).verdict, 'pass', 'by the scale alone the doubling passes');
  assert.deepEqual([doubled.verdict, Number(doubled.limit.toFixed(2))], ['fail', 3.25]);
  assert.match(doubled.why, /5\.56 times the yardstick, at most 3\.61/);
  // On a slower machine the ratio holds the unchanged code too.
  assert.equal(judgeBudget({ ...fast, yardstick: [3.6, 3.6], ms: 10 }).verdict, 'pass');
  assert.equal(judgeBudget({ ...fast, yardstick: [3.6, 3.6], ms: 13.5 }).verdict, 'fail', 'within the scaled 1.5 but past 1.3 times its ratio');
  // Below a millisecond of quiet cost the clock's grain decides: the ratio is not asked.
  assert.equal(judgeBudget({ budget: limitOf(1, 0.035), yardstick: [0.9, 0.9], base: 1.8, quiet: 0.035, ms: 0.05 }).verdict, 'pass');
});

/** A test context that records what is done to it. */
const fakeT = () => {
  const seen = { skips: [], diagnostics: [] };
  return { seen, skip: (m) => seen.skips.push(m), diagnostic: (m) => seen.diagnostics.push(m) };
};
const reading = { lowest: 12, median: 14 };

test('not judged is said loudly and skips the test with the reason', () => {
  const t = fakeT();
  const said = [];
  const verdict = { verdict: 'not_judged', limit: 90, scale: 5.4, why: 'the machine is 5.4 times slower' };
  assert.equal(reportBudget(t, 'Today', reading, verdict, { strict: false, log: (m) => said.push(m) }), false);
  assert.deepEqual(t.seen.skips, ['NOT JUDGED: the machine is 5.4 times slower']);
  assert.match(said[0], /^NOT JUDGED: Today: lowest 12\.00 ms of CPU \(median 14\.00\)/);
  // And again, as the last thing the file prints: a banner that no summary hides.
  assert.deepEqual(notJudged, ['Today: the machine is 5.4 times slower']);
  const printed = [];
  const log = console.log;
  console.log = (m) => printed.push(m);
  try {
    notJudgedBanner();
  } finally {
    console.log = log;
  }
  assert.match(printed[0], /!! 1 PERFORMANCE BUDGET NOT JUDGED: this run says nothing about it\.\n!! {3}Today: the machine is 5\.4 times slower\n!! Run `npm run test:perf --prefix server` alone with PERF_STRICT=1/);
  notJudged.length = 0;
  console.log = (m) => printed.push(m);
  try {
    notJudgedBanner();
  } finally {
    console.log = log;
  }
  assert.equal(printed.length, 1, 'nothing when everything was judged');
});

test('under PERF_STRICT=1 not judged is a failure', () => {
  const t = fakeT();
  const verdict = { verdict: 'not_judged', limit: 90, scale: 5.4, why: 'too slow' };
  assert.throws(() => reportBudget(t, 'Today', reading, verdict, { strict: true, log: () => {} }), /NOT JUDGED: .*too slow \(PERF_STRICT=1\)/);
  assert.deepEqual(t.seen.skips, []);
});

test('a pass is a diagnostic and lets the test go on; a failure names the reading and the limit', () => {
  const t = fakeT();
  assert.equal(reportBudget(t, 'Today', reading, { verdict: 'pass', limit: 30, scale: 1, why: 'yardstick 3.0' }, { strict: true }), true);
  assert.match(t.seen.diagnostics[0], /Today: lowest 12\.00 ms .* limit 30\.0 ms at scale 1\.00; yardstick 3\.0/);
  assert.throws(() => reportBudget(fakeT(), 'Today', reading, { verdict: 'fail', limit: 10, scale: 1, why: 'y' }), /lowest 12\.00 ms .* limit 10\.0 ms/);
});

test('no file under test/unit, test/walks or test/component times its code: budgets live in test/perf (E5)', () => {
  // A clock read (or a budget measured) with an assertion in the ten lines after it; the helpers'
  // own tests above read a fake clock. Under coverage every line is counted
  // and a budget fails; beside the property files it shares the machine. The words are built here so
  // this file does not find itself.
  const clocks = new RegExp(['performance', 'now\\('].join('\\.') + '|' + ['cpu', 'Usage\\('].join('') + '|' + ['within', 'Budget\\('].join(''));
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const found = [];
  for (const dir of ['unit', 'walks', 'component']) {
    for (const f of readdirSync(join(root, dir), { recursive: true }).filter((x) => x.endsWith('.js'))) {
      const lines = readFileSync(join(root, dir, f), 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (clocks.test(line) && lines.slice(i, i + 10).some((l) => /\bassert\b/.test(l))) found.push(`${dir}/${f}:${i + 1}`);
      });
    }
  }
  assert.deepEqual(found, []);
});
