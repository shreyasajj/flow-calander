// Unit: the sentences of Phase 9's question (src/said-words.js; Task 4): which one, many, never mind,
// gone. AS15 over generated option titles: no word of the list outside a quoted title, no exclamation
// mark, under 60 words with three options.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { whichWords, manyWords, CANCELLED, GONE, UNCHANGED, GO_BACK, TITLE_WORDS } from '../../src/said-words.js';
import { NEVER } from '../../src/nudge-words.js';
import { seeded } from '../support/plan-corpus.js';

test('the question names each, in order, and says how to answer', () => {
  assert.equal(whichWords(['Report draft', 'Report review']), 'Which one: ‘Report draft’ or ‘Report review’? Say ‘the first one’ or ‘the second one’.');
  assert.equal(whichWords(['A', 'B', 'C']), 'Which one: ‘A’, ‘B’ or ‘C’? Say ‘the first one’, ‘the second one’ or ‘the third one’.');
  assert.equal(whichWords(['one two three four five six seven eight nine ten eleven', 'B']), 'Which one: ‘one two three four five six seven eight nine ten…’ or ‘B’? Say ‘the first one’ or ‘the second one’.');
  assert.equal(TITLE_WORDS, 10);
  assert.equal(manyWords(4), '4 tasks are called that. Say its whole title.');
  assert.equal(manyWords(5, 'project'), '5 projects are called that. Say its whole name.');
  assert.equal(CANCELLED, 'OK. Nothing was changed.');
  assert.equal(GONE, 'That one is no longer open. Nothing was changed.');
  assert.equal(UNCHANGED, 'Nothing was changed.');
  assert.equal(GO_BACK, 'Say ‘undo that’ to go back.');
});

test('AS15: over 300 generated option titles, no word of the list outside a title, no exclamation mark, under 60 words', () => {
  const never = new RegExp(`\\b(?:${NEVER.join('|')})\\b`, 'i');
  const outside = (text) => text.replace(/‘[^’]*’/g, '‘’');
  const titles = ['Report', 'x'.repeat(200), 'a b c d e f g h i j k l m n o p q r s t u v w x y z', NEVER.join(' '), 'Wow!', ''];
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(9100 + seed);
    const n = 2 + Math.floor(rnd() * 2);
    const said = whichWords(Array.from({ length: n }, () => titles[Math.floor(rnd() * titles.length)]));
    for (const s of [said, manyWords(4 + Math.floor(rnd() * 50)), manyWords(4, 'project'), CANCELLED, GONE]) {
      assert.ok(s.split(/\s+/).length < 60, `seed ${seed}: ${s}`);
      assert.ok(!never.test(outside(s)) && !outside(s).includes('!'), `seed ${seed}: ${s}`);
    }
  }
});
