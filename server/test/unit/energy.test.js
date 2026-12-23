process.env.TZ = 'UTC';
// Unit: what is easy on a tired day (docs/superpowers/plans/2026-12-18-phase-10.md, Task 6; trimmed
// after its review): a task is light when what is left of it is at most the profile's small task,
// whatever its kind. Derived, never stored, never asked of the model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lightOf, SMALL_DEFAULT, LOW_WORDS, lowAgainWords, NORMAL_WORDS, NOTHING_EASY, easyWords } from '../../src/energy.js';
import { NEVER } from '../../src/nudge-words.js';

test('the table of light and not: one rule, at most the small task left, whatever the kind', () => {
  assert.equal(SMALL_DEFAULT, 30);
  const rows = [
    ['work_computer', 30, true], ['exercise', 30, true], ['admin', 30, true], [undefined, 30, true],
    ['work_computer', 31, false], ['admin', 45, false], ['household', 60, false], ['errand', 45, false], [undefined, 31, false],
  ];
  for (const [context, left, light] of rows) assert.equal(lightOf({ context }, left), light, `${context} ${left}`);
  // The profile's small task sets the size: 15 makes 20 minutes not light, 45 makes 40 light.
  assert.equal(lightOf({ context: 'work_computer' }, 20, { small: 15 }), false);
  assert.equal(lightOf({ context: 'work_computer' }, 40, { small: 45 }), true);
  assert.equal(lightOf({ context: 'admin' }, 50, { small: 15 }), false, 'no kind is light beyond the small task');
});

test('the words of a tired day obey the word rules (UP13)', () => {
  const neverIn = (sentence) => NEVER.filter((w) => new RegExp(`(^|[^a-z’'])${w.replace(/'/g, '[\'’]')}([^a-z]|$)`, 'i').test(sentence.replace(/‘[^’]*’/g, '')));
  const at = Date.UTC(2030, 0, 8, 9);
  const sentences = [LOW_WORDS, lowAgainWords(at), NORMAL_WORDS, NOTHING_EASY, easyWords([]), easyWords([], { freeUntil: at }),
    easyWords([{ title: 'Pay the invoice', minutes: 15 }]), easyWords([{ title: 'A', minutes: 5 }, { title: 'B', minutes: 30 }], { home: 'At home: trash, about 5 minutes.' })];
  for (const s of sentences) {
    assert.deepEqual(neverIn(s), [], s);
    assert.match(s, /^[A-Z‘].*\.$/, s);
    assert.doesNotMatch(s, /!/, s);
  }
  assert.equal(lowAgainWords(at), 'You said so at 9 AM. Nothing was changed.');
  // One minute is one minute (review L3).
  assert.equal(easyWords([{ title: 'Reply to Sam', minutes: 1 }, { title: 'Pay the invoice', minutes: 15 }]), 'Easy now: ‘Reply to Sam’, 1 minute, or ‘Pay the invoice’, 15 minutes.');
});
