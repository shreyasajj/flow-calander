// Unit: the server tick. Jobs run at once and then every interval, in order, one pass at a time; a
// job that fails is logged by name and the others still run. Timers are node:test's fake ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTick, every } from '../../src/tick.js';

/** Let every pending promise callback run (setImmediate is not faked). */
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

function recorder() {
  const runs = [];
  const job = (name, run = () => {}) => ({ name, run: async (now) => { runs.push([name, now]); await run(now); } });
  return { runs, job };
}

test('jobs run at once and then on every interval', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { runs, job } = recorder();
  let clock = 1000;
  const tick = startTick([job('plan')], { intervalMs: 30000, now: () => clock });
  await settle();
  assert.deepEqual(runs, [['plan', 1000]], 'the first pass runs at once');
  clock = 31000;
  t.mock.timers.tick(29999);
  await settle();
  assert.equal(runs.length, 1, 'not before the interval');
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(runs, [['plan', 1000], ['plan', 31000]]);
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(30000);
    await settle();
  }
  assert.equal(runs.length, 5);
  tick.stop();
});

test('jobs run in order, each finishing before the next starts', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { runs, job } = recorder();
  const order = [];
  const tick = startTick([
    job('calendar', async () => { await settle(); order.push('calendar done'); }),
    job('plan', () => { order.push('plan'); }),
  ], { intervalMs: 1000, now: () => 5 });
  await settle();
  await settle();
  assert.deepEqual(runs.map(([n]) => n), ['calendar', 'plan']);
  assert.deepEqual(order, ['calendar done', 'plan']);
  tick.stop();
});

test('a pass still running makes the next tick skip', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { runs, job } = recorder();
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const tick = startTick([job('calendar', () => slow)], { intervalMs: 1000, now: () => 0 });
  await settle();
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(runs.length, 1, 'two ticks arrived while the first pass was still running');
  await tick.pass();
  assert.equal(runs.length, 1, 'and so does a pass asked for by hand');
  release();
  await settle();
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(runs.length, 2, 'the next tick after it finished runs');
  tick.stop();
});

test('a failing job is logged by name and the others run', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const logged = [];
  const { runs, job } = recorder();
  const tick = startTick([
    job('calendar', () => { throw new TypeError('caldav said something private'); }),
    job('plan'),
  ], { intervalMs: 1000, now: () => 0, log: (...a) => logged.push(a.join(' ')) });
  await settle();
  assert.deepEqual(runs.map(([n]) => n), ['calendar', 'plan']);
  assert.deepEqual(logged, ['tick calendar failed: TypeError']);
  // The loop goes on.
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(runs.length, 4);
  tick.stop();
});

test('stop ends it', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { runs, job } = recorder();
  const tick = startTick([job('plan')], { intervalMs: 1000, now: () => 0 });
  await settle();
  tick.stop();
  t.mock.timers.tick(10000);
  await settle();
  assert.equal(runs.length, 1);
});

test('a pass can be run by hand, and the clock and log default to the real ones', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const warn = t.mock.method(console, 'warn', () => {});
  const { runs, job } = recorder();
  const before = Date.now();
  const tick = startTick([job('plan', () => { throw new Error('x'); })], { intervalMs: 1000 });
  await settle();
  await tick.pass();
  assert.equal(runs.length, 2);
  assert.ok(runs[0][1] >= before);
  assert.equal(warn.mock.callCount(), 2);
  tick.stop();
});

test('every: runs on the first call, then only once the interval has passed', async () => {
  const calls = [];
  const run = every(15 * 60000, async (now) => { calls.push(now); });
  await run(0);
  await run(60000);
  await run(15 * 60000 - 1);
  assert.deepEqual(calls, [0]);
  await run(15 * 60000);
  await run(15 * 60000 + 1);
  assert.deepEqual(calls, [0, 15 * 60000]);
});

test('every: a run that fails still counts, so it is not retried on every tick', async () => {
  let n = 0;
  const run = every(1000, () => { n += 1; throw new Error('down'); });
  await assert.rejects(run(0), /down/);
  await run(500);
  assert.equal(n, 1);
});
