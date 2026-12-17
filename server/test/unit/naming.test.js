// Unit: what a name said names, and the one decision every name said leads to (src/naming.js; Phase 9
// Task 2): act on one, ask about two or three, say "its whole title" for four or more, and leave
// everything else as it was. The answer to a question asked: an ordinal, a digit, the words of one
// option, or "never mind". Pure; over generated title sets as well.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nameFit, contentWords, plainWords, bare, SMALL, decide, ASK_MAX, chosen, REFERENCE, refersTo } from '../../src/naming.js';
import { seeded } from '../support/plan-corpus.js';

const row = (id, title, created_at = 0) => ({ id, title, created_at });

test('two content words in order name it; in another order, or one, do not', () => {
  assert.equal(nameFit('write the report', 'the report'), 'part');
  assert.equal(nameFit('write the report', 'write the report'), 'whole');
  assert.equal(nameFit('write the quarterly report', 'quarterly report'), 'whole');
  assert.equal(nameFit('write the quarterly report', 'report quarterly'), null);
  assert.equal(nameFit('write the quarterly report', 'report'), 'part');
  assert.equal(nameFit('report', 'the report'), 'whole');
  assert.equal(nameFit('walk the dog', 'the dog'), 'part');
  assert.equal(nameFit('walk the dog', 'cat'), null);
  assert.deepEqual(contentWords('the report for sam'), ['report', 'sam']);
  assert.equal(bare('my report'), 'report');
  assert.equal(plainWords('  Sam’s “Report”, v2! '), 'sams report v2');
  assert.ok(SMALL.has('the') && !SMALL.has('report'));
});

test('Decision (by default): the content words said, two or more or all of the title\'s, name a title when they are a run of its content words', () => {
  assert.equal(nameFit('paint the fence', 'paint fence'), 'whole');
  assert.equal(nameFit('paint the fence', 'paint my fence'), 'whole', 'small words said are not read');
  assert.equal(nameFit('call sam about the quarterly report', 'quarterly report'), 'whole');
  assert.equal(nameFit('call sam about the quarterly report', 'sam quarterly'), 'whole', 'adjacent once the small words are left out');
  assert.equal(nameFit('call sam about the quarterly report', 'call quarterly'), null, 'not adjacent');
  assert.equal(nameFit('paint the fence', 'fence paint'), null, 'not in order');
  assert.equal(nameFit('the report', 'a report'), 'whole', 'all of the title\'s content words');
  assert.equal(nameFit('paint the fence', 'fence'), 'part', 'one of two: in part, as before');
  assert.equal(nameFit('paint the fence', 'the garden fence'), null);
  assert.equal(nameFit('paint the fence', 'the'), 'part', 'no content word: in part at most, as before');
  // The walk's judge and this rule agree on generated names (both written from the rule's words).
  const WORDS = ['paint', 'the', 'fence', 'my', 'report', 'to', 'sam', 'call'];
  const judge = (title, name) => {
    const own = contentWords(title);
    const said = contentWords(bare(name));
    const at = said.length ? own.findIndex((_, i) => said.every((w, k) => own[i + k] === w)) : -1;
    return at >= 0 && (said.length >= 2 || said.length === own.length);
  };
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(7000 + seed);
    const words = (n) => Array.from({ length: n }, () => WORDS[Math.floor(rnd() * WORDS.length)]).join(' ');
    const title = words(1 + Math.floor(rnd() * 5));
    const name = words(1 + Math.floor(rnd() * 4));
    if (judge(title, name)) assert.equal(nameFit(title, name), 'whole', `${seed}: ${name} in ${title}`);
  }
});

test('one fit acts, two and three ask oldest first, four are many, none says whether a part fitted', () => {
  assert.equal(ASK_MAX, 3);
  const a = row('t2', 'A', 5);
  const b = row('t1', 'B', 5);
  const c = row('t3', 'C', 1);
  const d = row('t4', 'D', 9);
  assert.deepEqual(decide([a]), { one: a });
  assert.deepEqual(decide([a, c]), { ask: [c, a] });
  assert.deepEqual(decide([a, b, c]), { ask: [c, b, a] }, 'ties by id');
  assert.deepEqual(decide([a, b, c, d]), { many: 4, first: c });
  assert.deepEqual(decide([]), { none: true, part: false });
  assert.deepEqual(decide([], true), { none: true, part: true });
});

test('an ordinal, a digit and "number two" choose; the words of one option choose it; words two options share choose none; "never mind" cancels', () => {
  const options = [{ n: 1, title: 'Report draft' }, { n: 2, title: 'Report review' }, { n: 3, title: 'Tax return' }];
  for (const [said, n] of [['the first one', 1], ['First', 1], ['the second', 2], ['number two', 2], ['2', 2], ['the third one please', 3], ['Flow, number three', 3], ['3.', 3]]) {
    assert.deepEqual(chosen(said, options), { n }, said);
  }
  assert.equal(chosen('the third one', options.slice(0, 2)), null, 'no third of two');
  assert.equal(chosen('4', options), null);
  assert.deepEqual(chosen('the review', options), { n: 2 });
  assert.deepEqual(chosen('report review', options), { n: 2 });
  assert.deepEqual(chosen('tax', options), { n: 3 });
  assert.equal(chosen('report', options), null, 'two options share it');
  assert.equal(chosen('the report draft and the tax return', options), null);
  assert.equal(chosen('the', options), null, 'no content word');
  assert.equal(chosen('move the sofa', options), null);
  for (const said of ['never mind', 'Neither', 'none', 'cancel', 'Never mind.']) assert.deepEqual(chosen(said, options), { cancel: true }, said);
  assert.equal(chosen('', options), null);
});

test('a reference is "that", "it", "this" or "that one"', () => {
  assert.deepEqual(REFERENCE, ['that', 'it', 'this', 'that one', 'this one']);
  for (const x of ['that', 'it', 'this', 'that one', 'this one']) assert.equal(refersTo(x), true, x);
  for (const x of ['the report', 'that report', '', 'them']) assert.equal(refersTo(x), false, x);
});

test('over 300 generated title sets, decide never answers one for a name that fits two', () => {
  const WORDS = ['report', 'draft', 'review', 'tax', 'return', 'sam', 'call', 'the', 'my', 'invoice', 'plan'];
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(5000 + seed);
    const pick = () => WORDS[Math.floor(rnd() * WORDS.length)];
    const titles = Array.from({ length: 1 + Math.floor(rnd() * 6) }, (_, i) => row(`t${i}`, Array.from({ length: 1 + Math.floor(rnd() * 4) }, pick).join(' '), Math.floor(rnd() * 3)));
    const name = Array.from({ length: 1 + Math.floor(rnd() * 3) }, pick).join(' ');
    const whole = titles.filter((t) => nameFit(t.title, name) === 'whole');
    const out = decide(whole, titles.some((t) => nameFit(t.title, name) === 'part'));
    if (whole.length >= 2) assert.ok(!out.one, `seed ${seed}: ${name}`);
    if (out.one) assert.equal(whole.length, 1);
    if (out.ask) assert.ok(out.ask.length >= 2 && out.ask.length <= ASK_MAX && out.ask.every((t, i) => i === 0 || out.ask[i - 1].created_at <= t.created_at));
    if (out.many) assert.ok(out.many > ASK_MAX);
  }
});
