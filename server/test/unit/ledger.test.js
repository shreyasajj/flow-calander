// Unit: the ledger the property suites judge through (test/support/ledger.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ledger } from '../support/ledger.js';

test('a throw is counted and kept with its label, and the case still counts as judged', () => {
  const L = ledger();
  assert.equal(L.check('rule', 'case 1', () => 7), 7);
  assert.equal(L.check('rule', 'case 2', () => { throw new Error('broken'); }), undefined);
  assert.equal(L.judged('rule'), 2);
  assert.equal(L.failed('rule'), 1);
  assert.deepEqual(L.failures('rule'), ['case 2: broken']);
  assert.throws(() => L.expect('rule'), /1 of 2 break it; the first: case 2: broken/);
});

test('the digest ignores the order of the cases and changes with their set', () => {
  const a = ledger();
  const b = ledger();
  for (const label of ['0 seed 1', '1 seed 2', '2 seed 3 again']) a.check('r', label, () => {});
  for (const label of ['2 seed 3 again', '0 seed 1', '1 seed 2']) b.check('r', label, () => {});
  assert.equal(a.digest('r'), b.digest('r'));
  assert.match(a.digest('r'), /^[0-9a-f]{12}$/);
  b.check('r', '3 seed 4', () => {});
  assert.notEqual(a.digest('r'), b.digest('r'));
  assert.deepEqual(a.rules(), { r: [3, a.digest('r')] });
  assert.equal(ledger().digest('never'), '000000000000');
});

test('expect fails below the floor and on a failure, and passes otherwise', () => {
  const L = ledger();
  L.check('r', 'a', () => {});
  L.check('r', 'b', () => {});
  L.expect('r', { atLeast: 2 });
  assert.throws(() => L.expect('r', { atLeast: 3 }), /2 judged, fewer than 3/);
  assert.throws(() => L.expect('never', { atLeast: 1 }), /0 judged/);
});

test('the sixth message is counted and not kept, and a message is cut at five hundred characters', () => {
  const L = ledger();
  for (let i = 0; i < 6; i++) L.check('r', `case ${i}`, () => { throw new Error('x'.repeat(600)); });
  assert.equal(L.failed('r'), 6);
  assert.equal(L.failures('r').length, 5);
  assert.ok(L.failures('r').every((m) => m.length === 500));
  L.check('s', 'plain', () => { throw 'not an error'; });
  assert.deepEqual(L.failures('s'), ['plain: not an error']);
});

test('tallies, marks and names', () => {
  const L = ledger();
  L.tally('blocks', 3);
  L.tally('blocks');
  L.mark('kinds', 'a');
  L.mark('kinds', 'a');
  L.mark('kinds', 'b');
  L.check('second', 'x', () => {});
  L.check('first', 'x', () => {});
  assert.equal(L.count('blocks'), 4);
  assert.equal(L.count('none'), 0);
  assert.equal(L.size('kinds'), 2);
  assert.equal(L.size('none'), 0);
  L.mark('kinds', 'A');
  assert.deepEqual(L.members('kinds'), ['A', 'a', 'b']);
  assert.deepEqual(L.members('none'), []);
  assert.deepEqual(L.names(), ['second', 'first']);
});

test('a checkpoint prints the heap only when asked to and able to collect', () => {
  const L = ledger();
  const written = [];
  const write = process.stderr.write;
  const had = process.env.MEM_TRACE;
  const gc = globalThis.gc;
  process.stderr.write = (s) => written.push(s);
  try {
    delete process.env.MEM_TRACE;
    L.checkpoint('off');
    process.env.MEM_TRACE = '1';
    globalThis.gc = undefined;
    L.checkpoint('no gc');
    globalThis.gc = () => {};
    L.checkpoint('on');
  } finally {
    process.stderr.write = write;
    globalThis.gc = gc;
    if (had === undefined) delete process.env.MEM_TRACE;
    else process.env.MEM_TRACE = had;
  }
  assert.equal(written.length, 1);
  assert.match(written[0], /^# heap on: \d+ MB\n$/);
});
