// Unit: the named mutations (test/support/mutations.js) still fit the code. Each is run by hand, one
// at a time (mutate.mjs, which refuses a text it does not find exactly once); a source changed since a
// mutation was written leaves its text missing, and that is found only when someone runs it. Here,
// without running any, every edit's text is found exactly once in its file (after the edits before
// it in the same mutation, as mutate.mjs applies them) and the property file it runs exists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MUTATIONS } from '../support/mutations.js';

const server = path.resolve(import.meta.dirname, '..', '..');
const fromDisk = (file) => fs.readFileSync(path.join(server, file), 'utf8');

/** What does not fit in `mutations`, read through `read(file)` → text; one line each. */
function staleOf(mutations, read = fromDisk, exists = (file) => fs.existsSync(path.join(server, 'test', 'unit', file))) {
  const stale = [];
  for (const [name, mutation] of Object.entries(mutations)) {
    if (!exists(mutation.file)) stale.push(`${name}: no test/unit/${mutation.file}`);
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

test('every mutation\'s text to change is in its source exactly once, and its property file exists', () => {
  assert.ok(Object.keys(MUTATIONS).length > 0);
  assert.deepEqual(staleOf(MUTATIONS), []);
});

test('a text that is missing, one found twice, one an earlier edit removed and a missing file are each named', () => {
  const sources = { 'src/a.js': 'const a = 1;\nconst b = 2;\nconst b2 = 2;\n' };
  const stale = staleOf({
    fits: { file: 'x.test.js', edits: [['src/a.js', 'const a = 1;', 'const a = 0;'], ['src/a.js', 'const a = 0;', 'const a = 9;']] },
    missing: { file: 'x.test.js', edits: [['src/a.js', 'const c = 3;', '']] },
    twice: { file: 'x.test.js', edits: [['src/a.js', ' = 2;', ' = 3;']] },
    removed: { file: 'x.test.js', edits: [['src/a.js', 'const a = 1;', ''], ['src/a.js', 'const a = 1;', '']] },
    unrun: { file: 'gone.test.js', edits: [['src/a.js', 'const a = 1;', 'const a = 2;']] },
  }, (file) => sources[file], (file) => file === 'x.test.js');
  assert.deepEqual(stale, [
    'missing: src/a.js does not hold "const c = 3;"',
    'twice: src/a.js holds " = 2;" more than once',
    'removed: src/a.js does not hold "const a = 1;"',
    'unrun: no test/unit/gone.test.js',
  ]);
});
