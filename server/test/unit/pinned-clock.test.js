// Unit: the clock a test pins in a server process it starts (test/support/pinned-clock.mjs, clock.js
// pinnedClock). Review L11: `Date()` called without `new` works as it does unpinned (a string of now,
// on the pinned clock), and the server's own NODE_OPTIONS (a heap cap) are kept, the preload added.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pinnedClock, runningFrom } from '../support/clock.js';

const AT = Date.UTC(2030, 0, 7, 9, 30);
/** The child's own reading of its clock, as code it runs. */
const NOW = 'Date.now()';

/** What `code` prints in a node process started with `env` added to this one's. */
const run = (env, code) => execFileSync(process.execPath, ['-e', code], { env: { ...process.env, ...env }, encoding: 'utf8' }).trim();

test('review L11: pinned, new Date(), Date.now() and Date() all read the pinned clock; a date given is that date; instanceof holds', () => {
  const out = JSON.parse(run(pinnedClock(AT), `console.log(JSON.stringify({
    now: ${NOW}, made: new Date().getTime(), called: Date(), given: new Date(5).getTime(), parsed: Date.parse('2030-01-07T09:30:00Z'),
    utc: Date.UTC(2030, 0, 7), is: new Date() instanceof Date, type: typeof Date(),
  }))`));
  assert.ok(out.now >= AT && out.now < AT + 60_000, `now ${out.now}`);
  assert.ok(out.made >= AT && out.made < AT + 60_000, `made ${out.made}`);
  assert.equal(typeof out.called, 'string');
  assert.ok(Math.abs(Date.parse(out.called) - AT) < 60_000, `Date() said ${out.called}`);
  assert.deepEqual([out.given, out.parsed, out.utc, out.is, out.type], [5, AT, Date.UTC(2030, 0, 7), true, 'string']);
});

test('review L11: the server\'s own NODE_OPTIONS are kept, the preload added after them', () => {
  const before = process.env.NODE_OPTIONS;
  try {
    process.env.NODE_OPTIONS = '--max-old-space-size=384';
    const env = pinnedClock(AT);
    assert.match(env.NODE_OPTIONS, /^--max-old-space-size=384 --import=file:\/\/.+pinned-clock\.mjs$/);
    assert.equal(run(env, 'console.log(require("node:v8").getHeapStatistics().heap_size_limit < 600 * 1024 * 1024)'), 'true');
    delete process.env.NODE_OPTIONS;
    assert.match(pinnedClock(AT).NODE_OPTIONS, /^--import=file:\/\/.+pinned-clock\.mjs$/);
  } finally {
    if (before === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = before;
  }
});

test('a server pinned with a test\'s running clock reads what that clock reads, not behind it by its start-up', () => {
  const clock = runningFrom(AT);
  const env = pinnedClock(clock);
  // A wait between the pin and the start, as a server's own start-up takes: with the number only,
  // the child would start its clock at AT when it starts, 200 ms behind the test's.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  const before = clock();
  const child = Number(run(env, `console.log(${NOW})`));
  const after = clock();
  assert.ok(child >= before && child <= after, `the child read ${child - AT} ms after AT; the test, ${before - AT} to ${after - AT}`);
  assert.deepEqual([clock.at, typeof clock.from], [AT, 'number']);
});
