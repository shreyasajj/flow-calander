// Tests for the CI report: node --test .github/scripts/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseJunit, mergeCoverage, summarize, jacocoToMerged, checkThresholds, buildReport, cell } from './ci-report.mjs';

const loc = (line, col = 0, endCol = 10) => ({ start: { line, column: col }, end: { line, column: endCol } });

/** Minimal Istanbul file coverage: one statement per given line, one function, one if/else. */
function fileCov(file, { lineHits, fnHits = 0, branchHits = [0, 0] }) {
  const statementMap = {};
  const s = {};
  Object.entries(lineHits).forEach(([line, n], i) => {
    statementMap[i] = loc(Number(line));
    s[i] = n;
  });
  return {
    path: file,
    statementMap,
    s,
    fnMap: { 0: { name: 'f', decl: loc(1), loc: loc(1) } },
    f: { 0: fnHits },
    branchMap: { 0: { type: 'if', loc: loc(2), locations: [loc(2), loc(3)] } },
    b: { 0: branchHits },
  };
}

function tmpReports(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-report-'));
  for (const [p, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

test('parseJunit counts passed, failed and skipped test cases', () => {
  const xml = `<testsuites><testsuite>
    <testcase name="a" classname="s"/>
    <testcase name="b" classname="s"><failure message="boom"/></testcase>
    <testcase name="c &amp; d" classname="s"><skipped/></testcase>
    <testcase name="e" classname="s"><error/></testcase>
  </testsuite></testsuites>`;
  const r = parseJunit([xml]);
  assert.deepEqual({ passed: r.passed, failed: r.failed, skipped: r.skipped }, { passed: 1, failed: 2, skipped: 1 });
  assert.deepEqual(r.failures, ['s › b', 's › e']);
  assert.equal(parseJunit([]).found, false);
});

test('mergeCoverage sums counts by location across suites', () => {
  const a = { '/x.js': fileCov('/x.js', { lineHits: { 1: 1, 2: 0 }, fnHits: 1, branchHits: [1, 0] }) };
  const b = { '/x.js': fileCov('/x.js', { lineHits: { 1: 0, 2: 3 }, fnHits: 0, branchHits: [0, 2] }) };
  const t = summarize(mergeCoverage([a, b])).total;
  assert.equal(t.lines.pct, 100);
  assert.equal(t.branches.pct, 100);
  assert.equal(t.functions.pct, 100);
});

test('mergeCoverage ignores a suite that never ran a file', () => {
  const ran = { '/x.js': fileCov('/x.js', { lineHits: { 1: 1 }, fnHits: 1, branchHits: [1, 1] }) };
  const placeholder = { '/x.js': { ...fileCov('/x.js', { lineHits: { 1: 0 } }), fnMap: { 0: { name: '(empty)', loc: loc(1, 0, 99) } } } };
  assert.equal(summarize(mergeCoverage([ran, placeholder])).total.functions.pct, 100);
});

test('jacocoToMerged maps LINE, BRANCH and METHOD counters per source line', () => {
  const xml = `<?xml version="1.0"?><report name="app"><package name="com/flow/app">
    <class name="com/flow/app/A" sourcefilename="A.java">
      <method name="&lt;init&gt;" desc="()V" line="3"><counter type="METHOD" missed="0" covered="1"/></method>
      <method name="go" desc="()V" line="5"><counter type="METHOD" missed="1" covered="0"/></method>
    </class>
    <sourcefile name="A.java">
      <line nr="3" mi="0" ci="2" mb="0" cb="0"/>
      <line nr="5" mi="4" ci="0" mb="1" cb="1"/>
    </sourcefile>
  </package></report>`;
  const merged = jacocoToMerged(xml, '/repo/android/app/src/main/java');
  const file = '/repo/android/app/src/main/java/com/flow/app/A.java';
  assert.deepEqual(Object.keys(merged), [file]);
  const t = summarize(merged).files[file];
  assert.deepEqual([t.lines.covered, t.lines.total], [1, 2]);
  assert.deepEqual([t.branches.covered, t.branches.total], [1, 2]);
  assert.deepEqual([t.functions.covered, t.functions.total], [1, 2]);
  assert.deepEqual(t.uncovered, [5]);
});

test('checkThresholds lists each measure below its threshold', () => {
  const total = { lines: { pct: 100 }, statements: { pct: 99.5 }, functions: { pct: 100 }, branches: { pct: 97.25 } };
  assert.deepEqual(checkThresholds(total, { lines: 100, statements: 100, functions: 100, branches: 100 }), [
    'statements 99.5% < 100%',
    'branches 97.2% < 100%', // rounded down: never shows 100% while below it
  ]);
  assert.deepEqual(checkThresholds(total, { lines: 100 }), []);
});

const gateConfig = {
  suites: [
    { label: 'Unit', junit: 'tests/unit.xml', coverage: 'unit' },
    { label: 'Integration', junit: 'tests/integration.xml', coverage: 'integration' },
  ],
  coverage: [{ label: 'Overall', from: ['unit', 'integration'], thresholds: { lines: 100, statements: 100, functions: 100, branches: 100 } }],
};
const fullFile = { '/x.js': fileCov('/x.js', { lineHits: { 1: 1, 2: 1 }, fnHits: 1, branchHits: [1, 1] }) };

test('the gate passes when every measure is 100%', () => {
  const dir = tmpReports({ 'tests/unit.xml': '<testcase name="a"/>', 'tests/integration.xml': '<testcase name="b"/>', 'coverage/unit/coverage-final.json': fullFile, 'coverage/integration/coverage-final.json': fullFile });
  const { markdown, failures } = buildReport(gateConfig, dir, {});
  assert.deepEqual(failures, []);
  assert.match(markdown, /Coverage gate: ✅/);
});

test('the gate fails when a measure is below its threshold', () => {
  const half = { '/x.js': fileCov('/x.js', { lineHits: { 1: 1, 2: 1 }, fnHits: 1, branchHits: [1, 0] }) };
  const dir = tmpReports({ 'coverage/unit/coverage-final.json': half, 'coverage/integration/coverage-final.json': half });
  const { markdown, failures } = buildReport(gateConfig, dir, {});
  assert.deepEqual(failures, ['Overall: branches 50% < 100%']);
  assert.match(markdown, /Coverage gate: ❌/);
});

test('gate fails when a suite in a threshold area has no data', () => {
  const dir = tmpReports({ 'coverage/unit/coverage-final.json': fullFile });
  const { failures } = buildReport(gateConfig, dir, {});
  assert.deepEqual(failures, ['Overall: no coverage data from integration']);
});

test('a suite directory may hold several Istanbul files and a JaCoCo report', () => {
  const jacoco = '<report><package name="p"><sourcefile name="B.java"><line nr="1" mi="0" ci="1" mb="0" cb="0"/></sourcefile></package></report>';
  const dir = tmpReports({
    'coverage/unit/one.json': fullFile,
    'coverage/unit/two.json': { '/y.js': fileCov('/y.js', { lineHits: { 1: 1 }, fnHits: 1, branchHits: [1, 1] }) },
    'coverage/unit/coverage-summary.json': { total: {} },
    'coverage/integration/jacoco.xml': jacoco,
  });
  const config = { ...gateConfig, jacocoSourceRoot: '/src' };
  const { markdown, failures } = buildReport(config, dir, {});
  assert.deepEqual(failures, []);
  assert.match(markdown, /3 of 3/); // /x.js, /y.js and /src/p/B.java
});

test('cell escapes backslash, pipe and HTML', () => {
  assert.equal(cell('a|b\\c <App> & x\ny'), 'a\\|b\\\\c &lt;App&gt; &amp; x y');
});

test('parseJunit can keep only the test cases from one folder', () => {
  const xml = `<testcase classname="test/unit/api.test.js" name="a"/>
    <testcase classname="test/components/App.test.jsx" name="b"><failure/></testcase>
    <testcase classname="x" file="/repo/test/components/Tasks.test.jsx" name="c"/>`;
  const r = parseJunit([xml], 'test/components/');
  assert.deepEqual([r.passed, r.failed], [1, 1]);
  assert.equal(parseJunit([xml], 'test/e2e/').found, false, 'no matching test cases means no results');
});

test('gate fails when a suite in a threshold area has an empty coverage file', () => {
  const dir = tmpReports({ 'coverage/unit/coverage-final.json': fullFile, 'coverage/integration/coverage-final.json': {} });
  const { markdown, failures } = buildReport(gateConfig, dir, {});
  assert.deepEqual(failures, ['Overall: no coverage data from integration']);
  assert.match(markdown, /Coverage gate: ❌/);
});

// Unit suites own a list of files (`scope`) and are gated on those alone.
const all100 = { lines: 100, statements: 100, functions: 100, branches: 100 };
const unitConfig = (scope) => ({ suites: [{ label: 'Unit', junit: 'tests/unit.xml', coverage: 'unit', scope, thresholds: all100 }] });
const repoFile = (rel, opts) => ({ [`/repo/${rel}`]: fileCov(`/repo/${rel}`, opts) });
const full = { lineHits: { 1: 1, 2: 1 }, fnHits: 1, branchHits: [1, 1] };
const untouched = { lineHits: { 1: 0, 2: 0 } };
const env = { GITHUB_WORKSPACE: '/repo' };
const testsRow = (markdown, label) => markdown.split('\n').find((l) => l.includes(`| ${label}`));

test('a unit suite is gated on the files it owns, not on everything', () => {
  const dir = tmpReports({
    'tests/unit.xml': '<testcase name="a"/>',
    'coverage/unit/coverage-final.json': { ...repoFile('src/a.js', full), ...repoFile('lib/b.js', full), ...repoFile('src/c.js', untouched) },
  });
  const { markdown, failures } = buildReport(unitConfig(['src/a.js', 'lib/']), dir, env);
  assert.deepEqual(failures, []);
  const row = testsRow(markdown, 'Unit');
  assert.match(row, /🟢 100% lines · 100% branches<br><sub>of the 2 files it owns<\/sub>/);
  assert.match(markdown, /Unit tests must fully cover the files they own/);
});

test('the unit gate fails when a file it owns is not fully covered', () => {
  const dir = tmpReports({
    'tests/unit.xml': '<testcase name="a"/>',
    'coverage/unit/coverage-final.json': { ...repoFile('src/a.js', full), ...repoFile('lib/b.js', { ...full, branchHits: [1, 0] }) },
  });
  const { markdown, failures } = buildReport(unitConfig(['src/a.js', 'lib/']), dir, env);
  assert.deepEqual(failures, ['Unit: branches 75% < 100%']);
  assert.match(testsRow(markdown, 'Unit'), /🟡 100% lines · 75% branches/);
  assert.match(markdown, /Coverage gate: ❌ Unit: branches 75% &lt; 100%/);
});

test('the unit gate fails when a file it owns has no coverage data', () => {
  const dir = tmpReports({ 'tests/unit.xml': '<testcase name="a"/>', 'coverage/unit/coverage-final.json': repoFile('src/a.js', full) });
  assert.deepEqual(buildReport(unitConfig(['src/a.js', 'src/gone.js']), dir, env).failures, ['Unit: no coverage data for src/gone.js']);
  const empty = tmpReports({ 'tests/unit.xml': '<testcase name="a"/>' });
  assert.deepEqual(buildReport(unitConfig(['src/a.js']), empty, env).failures, ['Unit: no coverage data']);
});

test('other suites show how much code they reach, with no red/yellow/green', () => {
  const half = { '/x.js': fileCov('/x.js', { lineHits: { 1: 1, 2: 0 } }) };
  const dir = tmpReports({ 'tests/unit.xml': '<testcase name="a"/>', 'tests/integration.xml': '<testcase name="b"/>', 'coverage/unit/coverage-final.json': half, 'coverage/integration/coverage-final.json': half });
  const { markdown } = buildReport(gateConfig, dir, {});
  const row = testsRow(markdown, 'Integration');
  assert.match(row, /reaches 50% <sub>1\/2 lines<\/sub>/);
  assert.doesNotMatch(row, /[🟢🟡🔴]/u);
  assert.match(markdown, /\| Suite \| Passed \| Failed \| Skipped \| Coverage \|/);
});
