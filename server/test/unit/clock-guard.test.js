// A guard on the real clock in test files (Phase 14, G1). A test that reads the real clock answers
// differently on a Saturday night than on a Monday morning; a test that plans, says or reads a day
// must start its server and its own dates at a pinned instant (test/support/clock.js). Every file of
// server/test and web/test that still reads the real clock is on a list, with how many times it does
// and why; a file not on the list fails, a count that rose fails, and a count that fell must be
// lowered, so the list only ever shrinks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const LIST = path.join(import.meta.dirname, 'fixtures', 'clock-allowlist.json');
/** Files of server/test still `pending`: only ever lowered, to 0 at the end of G2. */
const PENDING_SERVER = 0;
const WHY = new Set(['window', 'pin', 'pending']);
// Spelt in two parts, so this file's own examples are not uses of the clock.
const D = 'Date';
const P = 'performance';

/** `text` without its comments; strings and their contents are kept, so a use inside one counts. */
export function withoutComments(text) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (quote) {
      out += c;
      if (c === '\\') { out += next ?? ''; i += 2; continue; }
      if (c === quote) quote = null;
      i += 1;
    } else if (c === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      // Lines are kept, so a use is reported on the line it is on.
      out += text.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
    } else {
      if (c === '"' || c === "'" || c === '`') quote = c;
      out += c;
      i += 1;
    }
  }
  return out;
}

const USE = /new Date\(\s*\)|\bDate\.now\b|\bperformance\.timeOrigin\b/g;

/** The lines (1-based) of each reading of the real clock in `text`: `new Date()` with nothing between the brackets, `Date.now`, called or passed, or `performance.timeOrigin`. */
export function usesOf(text) {
  const lines = [];
  withoutComments(text).split('\n').forEach((line, i) => {
    for (let n = (line.match(USE) ?? []).length; n > 0; n -= 1) lines.push(i + 1);
  });
  return lines;
}

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  if (e.name === 'node_modules') return [];
  const full = path.join(dir, e.name);
  return e.isDirectory() ? walk(full) : /\.(m?js|jsx)$/.test(e.name) ? [full] : [];
});

/** Every file of `roots` (below ROOT) with uses. → { 'server/test/…': [line, …] } */
export function scan(roots, root = ROOT) {
  const found = {};
  for (const r of roots) {
    for (const file of walk(path.join(root, r))) {
      const lines = usesOf(fs.readFileSync(file, 'utf8'));
      if (lines.length) found[path.relative(root, file).split(path.sep).join('/')] = lines;
    }
  }
  return found;
}

/**
 * What is wrong with `found` against `list` ({ files: { path: { uses, why, note } } }). A directory
 * entry (a path ending in /) is allowed only while `pinned(dir)` says the directory's setup holds the
 * pin. → [sentence, …]
 */
export function judge(found, list, { exists = (p) => fs.existsSync(path.join(ROOT, p)), pinned = () => false } = {}) {
  const wrong = [];
  const dirs = Object.keys(list.files).filter((p) => p.endsWith('/'));
  for (const [file, entry] of Object.entries(list.files)) {
    if (!WHY.has(entry.why)) wrong.push(`${file}: why is ${JSON.stringify(entry.why)}, not one of ${[...WHY].join(', ')}`);
    if (typeof entry.note !== 'string' || !entry.note.trim()) wrong.push(`${file}: no note`);
    if (file.endsWith('/')) {
      if (!pinned(file)) wrong.push(`${file}: a directory is listed, but its setup does not hold the pin`);
      continue;
    }
    if (!exists(file)) wrong.push(`${file}: listed, but there is no such file; take it off the list`);
    const n = found[file]?.length ?? 0;
    if (exists(file) && n > entry.uses) wrong.push(`${file}: ${n} readings of the real clock, ${entry.uses} allowed (lines ${found[file].join(', ')})`);
    if (exists(file) && n < entry.uses) wrong.push(`${file}: lower the number to ${n}`);
  }
  for (const [file, lines] of Object.entries(found)) {
    if (list.files[file] || dirs.some((d) => file.startsWith(d))) continue;
    wrong.push(`${file}: reads the real clock and is not on the list (lines ${lines.join(', ')})`);
  }
  return wrong;
}

test('a call in a comment is not a use', () => {
  assert.deepEqual(usesOf(`// ${D}.now()\n/* new ${D}() */\nconst a = 1;`), []);
});

test(`${D}.now passed as a function is a use`, () => {
  assert.deepEqual(usesOf(`startTick(jobs, { now: ${D}.now });\nconst t = ${D}.now();`), [1, 2]);
});

test(`new ${D}(2027, 0, 4) is not a use; new ${D}() is, on its line`, () => {
  assert.deepEqual(usesOf(`const a = new ${D}(2027, 0, 4);\nconst b = new ${D}(x);\n\nconst c = new ${D}( );`), [4]);
});

test(`${P}.timeOrigin is a use: added to performance.now it is the real clock`, () => {
  assert.deepEqual(usesOf(`const a = performance.now();\nconst b = ${P}.timeOrigin + performance.now();`), [2]);
});

test('a use inside a string is still a use; a // inside a string starts no comment', () => {
  assert.deepEqual(usesOf(`const u = 'http://x'; const t = ${D}.now();\nrun(\`\${${D}.now()}\`);`), [1, 2]);
});

test('a file not on the list fails with its lines', () => {
  const wrong = judge({ 'server/test/a.test.js': [3, 9] }, { files: {} }, { exists: () => true });
  assert.deepEqual(wrong, ['server/test/a.test.js: reads the real clock and is not on the list (lines 3, 9)']);
});

test('a count that rose fails; a count that fell must be lowered; a file gone must leave the list', () => {
  const entry = (uses) => ({ uses, why: 'pending', note: 'n' });
  assert.match(judge({ 'a.js': [1, 2, 3] }, { files: { 'a.js': entry(2) } }, { exists: () => true })[0], /3 readings of the real clock, 2 allowed \(lines 1, 2, 3\)/);
  assert.deepEqual(judge({ 'a.js': [1] }, { files: { 'a.js': entry(2) } }, { exists: () => true }), ['a.js: lower the number to 1']);
  assert.deepEqual(judge({}, { files: { 'a.js': entry(2) } }, { exists: () => false }), ['a.js: listed, but there is no such file; take it off the list']);
});

test('each entry has a why of three words and a note; a directory only while its setup holds the pin', () => {
  const wrong = judge({ 'web/test/x.jsx': [1] }, { files: { 'a.js': { uses: 0, why: 'later', note: '' }, 'web/test/': { uses: 0, why: 'pin', note: 'pinned in setup' } } }, { exists: () => true });
  assert.deepEqual(wrong, ['a.js: why is "later", not one of window, pin, pending', 'a.js: no note', 'web/test/: a directory is listed, but its setup does not hold the pin']);
  assert.deepEqual(judge({ 'web/test/x.jsx': [1] }, { files: { 'web/test/': { uses: 0, why: 'pin', note: 'pinned in setup' } } }, { pinned: () => true }), []);
});

test('no test file reads the real clock outside the list, and the list holds no more than it must', () => {
  const list = JSON.parse(fs.readFileSync(LIST, 'utf8'));
  const setupPins = (dir) => /setSystemTime/.test(fs.readFileSync(path.join(ROOT, dir, 'setup.js'), 'utf8'));
  assert.deepEqual(judge(scan(['server/test', 'web/test']), list, { pinned: setupPins }), []);
});

test('the server files still pending are PENDING_SERVER, a number only ever lowered', () => {
  const list = JSON.parse(fs.readFileSync(LIST, 'utf8'));
  const pending = Object.entries(list.files).filter(([f, e]) => f.startsWith('server/test/') && e.why === 'pending').map(([f]) => f);
  assert.equal(pending.length, PENDING_SERVER, `pending: ${pending.join(', ')}`);
});
