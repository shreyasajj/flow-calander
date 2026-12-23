// Unit: the named mutations (test/support/mutations.js) still fit the code. Each is run by hand, one
// at a time (mutate.mjs, which refuses a text it does not find exactly once); a source changed since a
// mutation was written leaves its text missing, and that is found only when someone runs it. Here,
// without running any, every edit's text is found exactly once in its file (after the edits before
// it in the same mutation, as mutate.mjs applies them), the property file it runs exists, and each
// test it must fail (`must`) and each rule it must name (`rules`) is written in that file or in the
// rule lists of test/support (review L10): a title renamed since leaves the mutation unable to pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MUTATIONS } from '../support/mutations.js';
import { isWalk } from '../support/walks.mjs';

const server = path.resolve(import.meta.dirname, '..', '..');
const fromDisk = (file) => fs.readFileSync(path.join(server, file), 'utf8');

/** A source's string literals as written, their escapes undone ("It\\'s" → "It's"). */
const plain = (src) => src.replace(/\\(['"`\\])/g, '$1');
/** The titles a test file builds from a template (test(`… ${n} seeds …`)), each as a pattern; a template of under eight letters of its own is no pattern. */
const templatesOf = (src) => [...src.matchAll(/\btest\(\s*`((?:[^`\\]|\\.)*)`/g)].map((m) => plain(m[1]).split(/\$\{[^}]*\}/))
  .filter((parts) => parts.length > 1 && parts.join('').length >= 8)
  .map((parts) => new RegExp(`^${parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+?')}$`));
const supportText = () => fs.readdirSync(path.join(server, 'test', 'support')).filter((f) => /\.m?js$/.test(f)).map((f) => fromDisk(path.join('test', 'support', f))).join('\n');

/** Where a mutation's file is: test/walks or test/unit, unless it is named with its folder (component/…). */
const testPath = (file) => (file.includes('/') ? path.join('test', file) : path.join('test', isWalk(file) ? 'walks' : 'unit', file));

/**
 * What does not fit in `mutations`, read through `read(file)` → text, `tests(file)` → the text of the
 * unit file, `support` the text of the rule lists; one line each.
 */
function staleOf(mutations, read = fromDisk, exists = (file) => fs.existsSync(path.join(server, testPath(file))),
  tests = (file) => fromDisk(testPath(file)), support = supportText()) {
  const stale = [];
  for (const [name, mutation] of Object.entries(mutations)) {
    if (!exists(mutation.file)) stale.push(`${name}: no ${testPath(mutation.file)}`);
    else {
      const src = tests(mutation.file);
      const written = plain(src) + plain(support);
      const built = templatesOf(src);
      for (const title of mutation.must ?? []) if (!written.includes(title) && !built.some((re) => re.test(title))) stale.push(`${name}: no test ${JSON.stringify(title)} in ${mutation.file}`);
      for (const rule of mutation.rules ?? []) if (!written.includes(rule)) stale.push(`${name}: no rule ${JSON.stringify(rule)} in ${mutation.file} or test/support`);
      for (const text of mutation.messages ?? []) if (!written.includes(text)) stale.push(`${name}: no message ${JSON.stringify(text)} in ${mutation.file} or test/support`);
    }
    const texts = new Map();
    for (const [file, from, to] of mutation.edits) {
      const text = texts.get(file) ?? read(file);
      const at = text.indexOf(from);
      if (at < 0) stale.push(`${name}: ${file} does not hold ${JSON.stringify(from)}`);
      else if (text.indexOf(from, at + 1) >= 0) stale.push(`${name}: ${file} holds ${JSON.stringify(from)} more than once`);
      else texts.set(file, text.slice(0, at) + to + text.slice(at + from.length));
    }
  }
  return stale;
}

test('every mutation\'s text to change is in its source exactly once, its property file exists, and what it must fail is written there', () => {
  assert.ok(Object.keys(MUTATIONS).length > 0);
  assert.deepEqual(staleOf(MUTATIONS), []);
});

test('a text that is missing, one found twice, one an earlier edit removed, a missing file, and a test or rule not written are each named', () => {
  const sources = { 'src/a.js': 'const a = 1;\nconst b = 2;\nconst b2 = 2;\n' };
  const stale = staleOf({
    fits: { file: 'x.test.js', edits: [['src/a.js', 'const a = 1;', 'const a = 0;'], ['src/a.js', 'const a = 0;', 'const a = 9;']] },
    missing: { file: 'x.test.js', edits: [['src/a.js', 'const c = 3;', '']] },
    twice: { file: 'x.test.js', edits: [['src/a.js', ' = 2;', ' = 3;']] },
    removed: { file: 'x.test.js', edits: [['src/a.js', 'const a = 1;', ''], ['src/a.js', 'const a = 1;', '']] },
    unrun: { file: 'gone.test.js', edits: [['src/a.js', 'const a = 1;', 'const a = 2;']] },
    named: { file: 'x.test.js', edits: [], must: ['it\'s one', 'a walk of 24 seeds', 'renamed since'], rules: ['R1 kept', 'R2 in support', 'R3 gone'] },
  }, (file) => sources[file], (file) => file === 'x.test.js',
  () => "test('it\\'s one', () => {});\ntest(`a walk of ${SEEDS} seeds`, () => {});\nL.check('R1 kept: always', label, () => {});\ntest(`${x}`, () => {});", "export const RULES = ['R2 in support of it'];");
  assert.deepEqual(stale, [
    'missing: src/a.js does not hold "const c = 3;"',
    'twice: src/a.js holds " = 2;" more than once',
    'removed: src/a.js does not hold "const a = 1;"',
    'unrun: no test/unit/gone.test.js',
    'named: no test "renamed since" in x.test.js',
    'named: no rule "R3 gone" in x.test.js or test/support',
  ]);
});
