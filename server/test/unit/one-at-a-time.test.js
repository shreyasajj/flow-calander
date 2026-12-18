// Unit: one task at a time, at most `max` waiting (src/one-at-a-time.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { oneAtATime } from '../../src/one-at-a-time.js';

/** A task that runs until released, counting how many run at once. */
function tasks() {
  let open = 0;
  let most = 0;
  const releases = [];
  const make = (value) => () => {
    open += 1;
    most = Math.max(most, open);
    return new Promise((resolve, reject) => releases.push({ resolve: () => { open -= 1; resolve(value); }, reject: (e) => { open -= 1; reject(e); } }));
  };
  return { make, releases, most: () => most };
}
const turn = () => new Promise((r) => { setImmediate(r); });

test('two tasks never run together', async () => {
  const gate = oneAtATime(5);
  const t = tasks();
  const a = gate.offer(t.make('a'));
  const b = gate.offer(t.make('b'));
  await turn();
  assert.equal(t.releases.length, 1, 'the second waits');
  t.releases[0].resolve();
  assert.equal(await a, 'a');
  await turn();
  assert.equal(t.releases.length, 2);
  t.releases[1].resolve();
  assert.equal(await b, 'b');
  assert.equal(t.most(), 1);
});

test('a task that throws does not stop the next', async () => {
  const gate = oneAtATime(5);
  const failed = gate.offer(() => { throw new Error('the model is away'); });
  const next = gate.offer(async () => 'sorted');
  await assert.rejects(failed, /the model is away/);
  assert.equal(await next, 'sorted');
});

test('the sixth waiting is not taken', async () => {
  const gate = oneAtATime(5);
  const t = tasks();
  const running = gate.offer(t.make(0));
  await turn();
  const waiting = [1, 2, 3, 4, 5].map((n) => gate.offer(t.make(n)));
  assert.ok(waiting.every((p) => p instanceof Promise));
  assert.equal(gate.offer(t.make(6)), false);
  for (let i = 0; i < 6; i++) {
    await turn();
    t.releases[i].resolve();
  }
  assert.deepEqual(await Promise.all([running, ...waiting]), [0, 1, 2, 3, 4, 5]);
});

test('waiting falls as tasks finish', async () => {
  const gate = oneAtATime(5);
  const t = tasks();
  gate.offer(t.make(0));
  gate.offer(t.make(1));
  gate.offer(t.make(2));
  await turn();
  assert.equal(gate.waiting(), 2);
  t.releases[0].resolve();
  await turn();
  await turn();
  assert.equal(gate.waiting(), 1);
  t.releases[1].resolve();
  await turn();
  await turn();
  assert.equal(gate.waiting(), 0);
  t.releases[2].resolve();
});
