// Every acceptance scenario names tests that exist (docs/superpowers/plans/2026-12-22-phase-14.md, Q1).
// The §35 scenarios' table of docs/REQUIREMENTS_TRACEABILITY.md is read row by row: the Tests cell's
// files are found (server and page here; the app's beside this repository, or skipped and counted),
// every quoted title after a file is found in that file as a test's title (after `test(`, `it(` or
// `check(`, on the line that opens it), every row quotes at least one, and every scenario is in
// ROADMAP.md's run-through list exactly once. A rule of a corpus is named in words, not quoted. A
// drifted title is fixed in the row, never by renaming a test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const APP = path.resolve(ROOT, '../flow_calendar_app');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const IDS = Array.from({ length: 30 }, (_, i) => `S-${String(i + 1).padStart(2, '0')}`);

/** A table line's cells (a `|` inside backticks or escaped is not a border). */
function cells(line) {
  const out = [];
  let cell = '';
  let code = false;
  for (let i = 1; i < line.length; i++) {
    const c = line[i];
    if (c === '`') code = !code;
    if (c === '|' && !code && line[i - 1] !== '\\') {
      out.push(cell.trim());
      cell = '';
    } else cell += c;
  }
  return out;
}

/** The scenarios' rows: { id, tests, status }, read by position (ID … Tests, Acceptance criteria, Status). */
function scenarioRows() {
  const text = read('docs/REQUIREMENTS_TRACEABILITY.md');
  const from = text.indexOf('\n## §35 Acceptance scenarios');
  assert.ok(from >= 0, 'the scenarios section');
  const rest = text.slice(from + 1);
  const section = rest.slice(0, rest.slice(1).search(/\n## /) + 1);
  return section.split('\n').filter((l) => /^\| S-\d\d /.test(l)).map((l) => {
    const c = cells(l);
    return { id: c[0], tests: c[6], status: c.at(-1) };
  });
}

/**
 * The file groups of a Tests cell: { kind, files: [name], titles: [title] }. A group is one or more
 * files in backticks joined by "and", after its kind letter (U, T, C, I, W, A); the titles are the
 * backticked strings in the parentheses that follow it.
 */
function groups(cell) {
  const out = [];
  let kind = null;
  let current = null;
  let i = 0;
  while (i < cell.length) {
    const c = cell[i];
    if (c === '`') {
      const end = cell.indexOf('`', i + 1);
      const span = cell.slice(i + 1, end);
      if (/^(app:)?[\w./-]+\.(m?js|jsx)$/.test(span)) {
        const joined = current && !current.closed && /^\s+and\s+$/.test(cell.slice(current.end, i));
        if (!joined) {
          current = { kind: span.startsWith('app:') ? 'A' : kind, files: [], titles: [], closed: false };
          out.push(current);
        }
        current.files.push(span);
        current.end = end + 1;
      }
      i = end + 1;
    } else if (c === '(' && current && !current.closed && /^\s*$/.test(cell.slice(current.end, i))) {
      let depth = 1;
      let j = i + 1;
      while (j < cell.length && depth > 0) {
        if (cell[j] === '`') {
          const end = cell.indexOf('`', j + 1);
          current.titles.push(cell.slice(j + 1, end));
          j = end + 1;
          continue;
        }
        if (cell[j] === '(') depth++;
        if (cell[j] === ')') depth--;
        j++;
      }
      current.closed = true;
      i = j;
    } else {
      const k = cell.slice(i).match(/^\b([UTCIWA]) (?=`)/);
      if (k && (i === 0 || /[\s,;:(]/.test(cell[i - 1]))) {
        kind = k[1];
        if (current) current.closed = true;
      }
      i++;
    }
  }
  return out;
}

/** Where each kind's files are; the walks are unit tests in a folder of their own. */
const SUITES = { U: ['server/test/unit', 'server/test/walks'], T: ['server/test/perf'], C: ['server/test/component'], I: ['server/test/integration'], W: ['web/test'] };

/** Every file under `dir` (relative paths), read once. */
const listings = new Map();
function filesUnder(dir) {
  if (!listings.has(dir)) listings.set(dir, fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String) : []);
  return listings.get(dir);
}

/**
 * The absolute path of a named file, or null when it is not there. A bare name is looked for in its
 * suite; a path is the app's from its root, or the server's from `server/test` (`support/plan-corpus.js`,
 * where the walks' rules and so their tests' titles are written).
 */
function locate(kind, name) {
  const bare = name.replace(/^app:/, '');
  if (bare.includes('/')) {
    const at = kind === 'A' ? path.join(APP, bare) : path.join(ROOT, 'server/test', bare);
    return fs.existsSync(at) ? at : null;
  }
  const dirs = kind === 'A' ? [path.join(APP, 'test')] : SUITES[kind].map((dir) => path.join(ROOT, dir));
  const hits = dirs.flatMap((dir) => filesUnder(dir).filter((f) => path.basename(f) === bare).map((f) => path.join(dir, f)));
  return hits.length === 1 ? hits[0] : null;
}

/** A file's text with escaped quotes undone, as a test's title reads. */
const sources = new Map();
function source(file) {
  if (!sources.has(file)) sources.set(file, fs.readFileSync(file, 'utf8').replace(/\\(['"`])/g, '$1'));
  return sources.get(file);
}

/** Where a test's title opens: `test(`, `it(` or `check(` and a quote. */
const OPENER = /(?:test|it|check)\(\s*['"`]/g;

/**
 * A title is in a source when one line opens a test there and holds each piece between the title's
 * `…` cuts, in order: the first right after the opening quote (anywhere after it when the title starts
 * with a cut). A string in a comment or elsewhere is not a test's title, and a title split across
 * lines is not matched.
 */
function holds(text, title) {
  const pieces = title.split('…').map((p) => p.trim()).filter(Boolean);
  const cut = title.trim().startsWith('…');
  return text.split('\n').some((line) => [...line.matchAll(OPENER)].some((m) => {
    if (/\/\/|\/\*/.test(line.slice(0, m.index)) || /^\s*\*/.test(line)) return false; // in a comment
    let at = m.index + m[0].length;
    if (!cut && !line.startsWith(pieces[0], at)) return false;
    for (const piece of pieces) {
      const found = line.indexOf(piece, at);
      if (found < 0) return false;
      at = found + piece.length;
    }
    return true;
  }));
}

const rows = scenarioRows();
const appBeside = fs.existsSync(path.join(APP, 'package.json'));

test('rule 1: S-01 to S-30 each have a row whose Tests cell names at least one file', () => {
  assert.deepEqual(rows.map((r) => r.id), IDS);
  const bad = rows.filter((r) => groups(r.tests).length === 0).map((r) => r.id);
  assert.deepEqual(bad, []);
  const unkinded = rows.flatMap((r) => groups(r.tests).filter((g) => !g.kind).map((g) => `${r.id}: ${g.files.join(', ')}`));
  assert.deepEqual(unkinded, []);
});

test('rule 2: every file named exists (the app\'s when it is beside this repository)', (t) => {
  const missing = [];
  let skipped = 0;
  for (const r of rows) {
    for (const g of groups(r.tests)) {
      for (const f of g.files) {
        if (g.kind === 'A' && !appBeside) skipped++;
        else if (!locate(g.kind, f)) missing.push(`${r.id}: ${g.kind} ${f}`);
      }
    }
  }
  if (skipped) t.diagnostic(`${skipped} app files skipped: flow_calendar_app is not beside this repository`);
  assert.deepEqual(missing, []);
});

test('rule 3: every quoted title after a file is found in that file (up to a … cut)', (t) => {
  const drifted = [];
  let skipped = 0;
  for (const r of rows) {
    for (const g of groups(r.tests)) {
      for (const f of g.files) {
        if (g.kind === 'A' && !appBeside) {
          skipped += g.titles.length;
          continue;
        }
        const at = locate(g.kind, f);
        if (!at) continue;
        for (const title of g.titles) if (!holds(source(at), title)) drifted.push(`${r.id}: ${f}: ${title}`);
      }
    }
  }
  if (skipped) t.diagnostic(`${skipped} app titles skipped: flow_calendar_app is not beside this repository`);
  assert.deepEqual(drifted, []);
});

test('rule 4: a Challenged scenario names, by file and title, the test of what was built instead', () => {
  const challenged = rows.filter((r) => r.status.startsWith('Challenged'));
  assert.ok(challenged.length >= 1);
  const bad = challenged.filter((r) => !groups(r.tests).some((g) => g.titles.length > 0)).map((r) => r.id);
  assert.deepEqual(bad, []);
});

test('rule 5: every scenario appears exactly once in ROADMAP.md\'s run-through list', () => {
  const roadmap = read('docs/ROADMAP.md');
  const at = roadmap.search(/\n#+ The thirty scenarios, a run-through on the owner's instance\n/);
  assert.ok(at >= 0, 'the run-through list');
  const rest = roadmap.slice(at + 1);
  const next = rest.slice(1).search(/\n#{1,4} /);
  const list = (next < 0 ? rest : rest.slice(0, next + 1)).split('\n').filter((l) => /^- \[ \] S-\d\d /.test(l));
  const named = list.map((l) => l.match(/S-\d\d/)[0]);
  assert.deepEqual([...named].sort(), IDS);
});

test('the reader of a Tests cell: kinds, "and", titles in parentheses, the app\'s prefix', () => {
  const g = groups('E: U `a.test.js` and `b.test.js` (`one (1)`, `two …`), C `c.test.js`, A `app:test/e2e/d.spec.js` (`x`); W `E.test.jsx` (PJ2)');
  assert.deepEqual(g.map(({ kind, files, titles }) => ({ kind, files, titles })), [
    { kind: 'U', files: ['a.test.js', 'b.test.js'], titles: ['one (1)', 'two …'] },
    { kind: 'C', files: ['c.test.js'], titles: [] },
    { kind: 'A', files: ['app:test/e2e/d.spec.js'], titles: ['x'] },
    { kind: 'W', files: ['E.test.jsx'], titles: [] },
  ]);
  assert.ok(holds('test(\'S-15: two devices\', …)', 'S-15: …'));
  assert.ok(holds('it(`a b c d`, () => {})', '… b … d'));
  assert.ok(!holds('test(\'a b\')', 'b … a'));
});

test('the reader of a source: a title is a test\'s, on one line, never a comment or a string elsewhere', () => {
  // A title found only in a comment, or as a string that is not a test's first argument, is no test.
  assert.ok(!holds('// test(\'one\') was renamed\ntest(\'two\', () => {});', 'one'));
  assert.ok(!holds('const said = \'the sentence\';\ntest(\'other\', () => {});', 'the sentence'));
  assert.ok(holds('  check(\'a long title, and more\', () => {});', 'a long title, …'));
  // Every piece on the one line that opens the test.
  assert.ok(!holds('test(\'a b \' +\n  \'c d\', () => {});', 'a b … c d'));
  assert.ok(holds('test(\'a b c d\', () => {});', 'a b … c d'));
});

test('rule 6: every scenario row quotes at least one test title', () => {
  const bad = rows.filter((r) => !groups(r.tests).some((g) => g.titles.length > 0)).map((r) => r.id);
  assert.deepEqual(bad, []);
});
