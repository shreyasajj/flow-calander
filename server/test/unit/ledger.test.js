// Unit: the ledger the property suites judge through (test/support/ledger.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ledger, NOT_JUDGED } from '../support/ledger.js';
import { checkRuleCounts } from '../support/plan-corpus.js';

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

test('a case that returns NOT_JUDGED is not counted: neither judged nor in the digest', () => {
  const L = ledger();
  L.check('r', 'kept', () => {});
  const digest = L.digest('r');
  assert.equal(L.check('r', 'left early', () => NOT_JUDGED), undefined);
  assert.equal(L.judged('r'), 1);
  assert.equal(L.digest('r'), digest);
  assert.equal(L.check('never', 'left early', () => NOT_JUDGED), undefined);
  assert.equal(L.judged('never'), 0);
  assert.deepEqual(Object.keys(L.rules()), ['r']);
  assert.throws(() => L.expect('never'), /0 judged, fewer than 1/);
});

test('expect asks for at least one case judged unless told otherwise', () => {
  const L = ledger();
  assert.throws(() => L.expect('never'), /0 judged, fewer than 1/);
  L.expect('never', { atLeast: 0 });
});

/** checkRuleCounts against a file of our own, with UPDATE_RULE_COUNTS unset. → what fn returns */
const withCounts = (content, fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'rule-counts-'));
  const file = pathToFileURL(join(dir, 'counts.json'));
  const had = process.env.UPDATE_RULE_COUNTS;
  delete process.env.UPDATE_RULE_COUNTS;
  try {
    if (content !== undefined) writeFileSync(file, JSON.stringify(content));
    return fn(file);
  } finally {
    if (had !== undefined) process.env.UPDATE_RULE_COUNTS = had;
    rmSync(dir, { recursive: true, force: true });
  }
};

test('checkRuleCounts fails when nothing is recorded, rather than judging nothing', () => {
  const L = ledger();
  L.check('r', 'a', () => {});
  const zone = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  withCounts(undefined, (file) => assert.throws(() => checkRuleCounts('suite', L, [], { file }), /suite .*: nothing recorded; UPDATE_RULE_COUNTS=1/));
  withCounts({ [`other ${zone}`]: { r: [1, L.digest('r')] } }, (file) => assert.throws(() => checkRuleCounts('suite', L, [], { file }), /nothing recorded/));
  withCounts({ [`suite ${zone}`]: {} }, (file) => assert.throws(() => checkRuleCounts('suite', ledger(), [], { file }), /nothing compared/));
  assert.equal(withCounts({ [`suite ${zone}`]: { r: [1, L.digest('r')] } }, (file) => checkRuleCounts('suite', L, [], { file })), 1);
  withCounts({ [`suite ${zone}`]: { r: [2, L.digest('r')] } }, (file) => assert.throws(() => checkRuleCounts('suite', L, [], { file }), /r is judged on other cases than before/));
});
