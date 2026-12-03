#!/usr/bin/env node
// Builds the CI report that is posted on every pull request (and shown on the
// run's summary page) from the files the CI jobs upload:
//
//   lint/*.json                        ESLint JSON output
//   lint/*.xml                         Android lint XML
//   tests/<suite>.xml or tests/<dir>/  JUnit XML
//   coverage/<suite>/coverage-final.json  Istanbul JSON (c8 / Vitest)
//
// Usage: node ci-report.mjs <config.json> <reports dir> > report.md
// Env:   NEEDS (toJSON(needs) of the report job), HEAD_SHA, RUN_URL, GITHUB_WORKSPACE
import fs from 'node:fs';
import path from 'node:path';

export const MARKER = '<!-- ci-report -->';

// ---------- inputs ----------

const readText = (dir, p) => {
  try {
    return fs.readFileSync(path.join(dir, p), 'utf8');
  } catch {
    return null;
  }
};

/** A file, or every .xml file in a directory when the path ends with "/". */
const readXmlFiles = (dir, p) => {
  if (!p.endsWith('/')) return [readText(dir, p)].filter((x) => x != null);
  try {
    return fs
      .readdirSync(path.join(dir, p))
      .filter((f) => f.endsWith('.xml'))
      .map((f) => readText(dir, p + f));
  } catch {
    return [];
  }
};

const unescapeXml = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');

const attrs = (s) => Object.fromEntries([...s.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, k, v]) => [k, unescapeXml(v)]));

/** Count JUnit test cases; with `filter`, only those whose classname or file contains it. */
export function parseJunit(xmls, filter) {
  const r = { found: false, passed: 0, failed: 0, skipped: 0, failures: [] };
  for (const xml of xmls) {
    for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const a = attrs(m[1]);
      if (filter && !`${a.classname} ${a.file}`.includes(filter)) continue;
      r.found = true;
      const body = m[2] || '';
      if (/<(failure|error)\b/.test(body)) {
        r.failed++;
        r.failures.push([a.classname, a.name].filter(Boolean).join(' › '));
      } else if (/<skipped\b/.test(body)) r.skipped++;
      else r.passed++;
    }
  }
  return r;
}

export function parseEslint(text) {
  const r = { found: text != null, errors: 0, warnings: 0, files: 0, problems: [] };
  if (text == null) return r;
  for (const f of JSON.parse(text)) {
    r.files++;
    r.errors += f.errorCount + (f.fatalErrorCount || 0);
    r.warnings += f.warningCount;
    for (const m of f.messages) {
      r.problems.push({ file: f.filePath, line: m.line, rule: m.ruleId || 'parse', message: m.message, error: m.severity === 2 });
    }
  }
  return r;
}

export function parseAndroidLint(text) {
  const r = { found: text != null, errors: 0, warnings: 0, files: null, problems: [] };
  if (text == null) return r;
  for (const m of text.matchAll(/<issue\b([^>]*)>([\s\S]*?)<\/issue>/g)) {
    const a = attrs(m[1]);
    const loc = attrs(m[2].match(/<location\b([^>]*)\/?>/)?.[1] || '');
    const error = a.severity === 'Error' || a.severity === 'Fatal';
    if (error) r.errors++;
    else r.warnings++;
    r.problems.push({ file: loc.file || '', line: Number(loc.line) || 0, rule: a.id, message: a.message, error });
  }
  return r;
}

// ---------- coverage ----------

/**
 * A JaCoCo XML report in the shape mergeCoverage() returns. Each source line is
 * one statement (covered if any instruction on it ran); branches and methods
 * come from JaCoCo's own counters. Files are keyed sourceRoot/package/file.
 */
export function jacocoToMerged(xml, sourceRoot) {
  const out = {};
  for (const pkg of xml.matchAll(/<package\b([^>]*)>([\s\S]*?)<\/package>/g)) {
    const pkgName = attrs(pkg[1]).name;
    const methods = {};
    for (const cls of pkg[2].matchAll(/<class\b([^>]*)>([\s\S]*?)<\/class>/g)) {
      const src = attrs(cls[1]).sourcefilename;
      for (const m of cls[2].matchAll(/<method\b[^>]*>([\s\S]*?)<\/method>/g)) {
        const c = m[1].match(/<counter type="METHOD" missed="\d+" covered="(\d+)"/);
        if (c) (methods[src] ||= []).push(Number(c[1]));
      }
    }
    for (const sf of pkg[2].matchAll(/<sourcefile\b([^>]*)>([\s\S]*?)<\/sourcefile>/g)) {
      const name = attrs(sf[1]).name;
      const statements = [];
      const branches = [];
      for (const l of sf[2].matchAll(/<line\b([^>]*)\/>/g)) {
        const a = attrs(l[1]);
        statements.push({ line: Number(a.nr), count: Number(a.ci) });
        branches.push(...Array(Number(a.cb)).fill(1), ...Array(Number(a.mb)).fill(0));
      }
      out[`${sourceRoot}/${pkgName}/${name}`] = { statements, functions: methods[name] || [], branches };
    }
  }
  return out;
}

/** Every coverage file of one suite: Istanbul JSON maps and/or a JaCoCo report (jacoco.xml). */
function loadSuiteCoverage(dir, suite, jacocoRoot) {
  const base = path.join(dir, 'coverage', suite);
  let names;
  try {
    names = fs.readdirSync(base).sort();
  } catch {
    return null;
  }
  const istanbul = names
    .filter((n) => n.endsWith('.json') && n !== 'coverage-summary.json')
    .map((n) => JSON.parse(fs.readFileSync(path.join(base, n), 'utf8')));
  const jacoco = names.includes('jacoco.xml') ? jacocoToMerged(fs.readFileSync(path.join(base, 'jacoco.xml'), 'utf8'), jacocoRoot) : {};
  // An empty report (e.g. a coverage glob that matched nothing) is no data, not "nothing to cover".
  const files = istanbul.reduce((n, c) => n + Object.keys(c).length, 0) + Object.keys(jacoco).length;
  return files ? { istanbul, jacoco } : null;
}

/** Merge several suites' coverage (Istanbul by location; JaCoCo files are added as they are). */
const mergeSuites = (list) => Object.assign(mergeCoverage(list.flatMap((c) => c.istanbul)), ...list.map((c) => c.jacoco));

const MEASURES = ['lines', 'statements', 'functions', 'branches'];

/** One message per measure below its threshold, e.g. "branches 97.2% < 100%". */
export function checkThresholds(total, thresholds = {}) {
  return MEASURES.filter((k) => thresholds[k] != null && total[k].pct < thresholds[k]).map(
    // Rounded down, so a value just under the threshold never prints as equal to it.
    (k) => `${k} ${Math.floor(total[k].pct * 10) / 10}% < ${thresholds[k]}%`,
  );
}

const locKey = (l) => (l ? `${l.start.line}:${l.start.column}-${l.end.line}:${l.end.column}` : '?');
const hasHits = (fc) => Object.values(fc.s).some((n) => n > 0);

/**
 * Merge Istanbul file coverage from several suites. Entries are matched by
 * source location (not by index): different suites may see different
 * functions/branches of the same file. A suite that never ran a file adds
 * nothing to it.
 */
export function mergeCoverage(maps) {
  const byFile = new Map();
  for (const map of maps) {
    for (const [file, fc] of Object.entries(map)) {
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push(fc);
    }
  }
  const out = {};
  for (const [file, list] of byFile) {
    const used = list.filter(hasHits);
    const sources = used.length ? used : [list[0]];
    const s = new Map();
    const f = new Map();
    const b = new Map();
    for (const fc of sources) {
      for (const [k, st] of Object.entries(fc.statementMap)) {
        const key = locKey(st);
        const prev = s.get(key) || { line: st.start.line, count: 0 };
        prev.count += fc.s[k] || 0;
        s.set(key, prev);
      }
      for (const [k, fn] of Object.entries(fc.fnMap)) {
        const key = `${fn.name}@${locKey(fn.loc || fn.decl)}`;
        f.set(key, (f.get(key) || 0) + (fc.f[k] || 0));
      }
      for (const [k, br] of Object.entries(fc.branchMap)) {
        const key = `${locKey(br.loc)}|${(br.locations || []).map(locKey).join(',')}`;
        const counts = fc.b[k] || [];
        const prev = b.get(key) || counts.map(() => 0);
        b.set(key, prev.map((v, i) => v + (counts[i] || 0)));
      }
    }
    out[file] = { statements: [...s.values()], functions: [...f.values()], branches: [...b.values()].flat() };
  }
  return out;
}

const ratio = (covered, total) => ({ covered, total, pct: total ? (100 * covered) / total : 100 });

export function summarize(merged) {
  const files = {};
  const sum = { lines: [0, 0], statements: [0, 0], functions: [0, 0], branches: [0, 0], files: [0, 0] };
  for (const [file, c] of Object.entries(merged)) {
    const lines = new Map();
    for (const st of c.statements) lines.set(st.line, Math.max(lines.get(st.line) || 0, st.count));
    const uncovered = [...lines].filter(([, n]) => n === 0).map(([l]) => l).sort((x, y) => x - y);
    const m = {
      lines: ratio(lines.size - uncovered.length, lines.size),
      statements: ratio(c.statements.filter((x) => x.count > 0).length, c.statements.length),
      functions: ratio(c.functions.filter((n) => n > 0).length, c.functions.length),
      branches: ratio(c.branches.filter((n) => n > 0).length, c.branches.length),
      uncovered,
    };
    files[file] = m;
    for (const k of ['lines', 'statements', 'functions', 'branches']) {
      sum[k][0] += m[k].covered;
      sum[k][1] += m[k].total;
    }
    sum.files[1]++;
    if (m.lines.covered > 0) sum.files[0]++;
  }
  const total = Object.fromEntries(Object.entries(sum).map(([k, [c, t]]) => [k, ratio(c, t)]));
  return { total, files };
}

// ---------- rendering ----------

const icon = (ok) => (ok == null ? '⚪' : ok ? '✅' : '❌');
const resultIcon = (r) => ({ success: '✅', failure: '❌', cancelled: '⏹️', skipped: '⏭️' })[r] || '⚪';
const pct = (p) => `${p.toFixed(1).replace(/\.0$/, '')}%`;
const dot = (p) => (p >= 80 ? '🟢' : p >= 60 ? '🟡' : '🔴');
const cov = (r) => (r.total ? `${dot(r.pct)} ${pct(r.pct)} <sub>${r.covered}/${r.total}</sub>` : '—');
/**
 * The Tests table's coverage cell. A suite that owns files shows how fully it covers them
 * (green only when its thresholds are met); any other suite shows, without a colour, how
 * much code it reaches on its own: a partial number there is expected, not a problem.
 */
function suiteCoverage(s) {
  if (s.owned) {
    const low = Math.min(...MEASURES.map((k) => s.owned[k].pct));
    const met = !checkThresholds(s.owned, s.thresholds).length;
    const n = s.owned.files.total;
    return `${met ? '🟢' : low >= 60 ? '🟡' : '🔴'} ${pct(s.owned.lines.pct)} lines · ${pct(s.owned.branches.pct)} branches<br><sub>of the ${n} file${n === 1 ? '' : 's'} it owns</sub>`;
  }
  if (s.coverageSummary) return `reaches ${pct(s.coverageSummary.lines.pct)} <sub>${s.coverageSummary.lines.covered}/${s.coverageSummary.lines.total} lines</sub>`;
  return '—';
}
// Safe inside a markdown table cell: escape backslashes and pipes, neutralise HTML, one line.
export const cell = (s) =>
  String(s)
    .replace(/[\\|]/g, (c) => `\\${c}`)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r?\n/g, ' ');

/** 1,2,3,7,9,10 → "1-3, 7, 9-10" */
export function ranges(lines, max = 12) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    let j = i;
    while (j + 1 < lines.length && lines[j + 1] === lines[j] + 1) j++;
    out.push(i === j ? `${lines[i]}` : `${lines[i]}-${lines[j]}`);
    i = j;
  }
  return out.length > max ? `${out.slice(0, max).join(', ')}, …` : out.join(', ');
}

export function buildReport(config, dir, env = process.env) {
  const needs = JSON.parse(env.NEEDS || '{}');
  const workspace = (env.GITHUB_WORKSPACE || process.cwd()).replace(/\/?$/, '/');
  const strip = [workspace, ...(config.stripPrefixes || [])];
  const rel = (p) => {
    let s = p;
    for (const pre of strip) if (s.startsWith(pre)) s = s.slice(pre.length);
    return s;
  };

  const lint = (config.lint || []).map((l) => ({
    ...l,
    ...(l.eslint ? parseEslint(readText(dir, l.eslint)) : parseAndroidLint(readText(dir, l.androidLint))),
  }));
  const jacocoRoot = path.resolve(workspace, config.jacocoSourceRoot || 'android/app/src/main/java');
  const coverageIds = new Set([...(config.suites || []).map((s) => s.coverage), ...(config.coverage || []).flatMap((a) => a.from)]);
  const coverageBySuite = Object.fromEntries(
    [...coverageIds].filter(Boolean).map((id) => [id, loadSuiteCoverage(dir, id, jacocoRoot)]),
  );
  // A suite with `scope` owns those files (paths, or folders ending in "/") and is measured on them alone.
  const inScope = (scope, file) => scope.some((p) => (p.endsWith('/') ? rel(file).startsWith(p) : rel(file) === p));
  const suites = (config.suites || []).map((s) => {
    const c = s.coverage && coverageBySuite[s.coverage];
    const merged = c ? mergeSuites([c]) : null;
    const r = { ...s, ...parseJunit(readXmlFiles(dir, s.junit), s.filter), hasCoverage: Boolean(merged), coverageSummary: null, owned: null, ownedMissing: [] };
    if (merged && s.scope) {
      const files = Object.keys(merged).filter((f) => inScope(s.scope, f));
      r.ownedMissing = s.scope.filter((p) => !files.some((f) => inScope([p], f)));
      if (files.length) r.owned = summarize(Object.fromEntries(files.map((f) => [f, merged[f]]))).total;
    } else if (merged) r.coverageSummary = summarize(merged).total;
    return r;
  });
  const coverageAreas = (config.coverage || []).map((a) => {
    const present = a.from.filter((id) => coverageBySuite[id]);
    const missing = a.from.filter((id) => !coverageBySuite[id]);
    const summary = present.length ? summarize(mergeSuites(present.map((id) => coverageBySuite[id]))) : null;
    return { ...a, summary, missing: missing.length, missingIds: missing };
  });

  // The coverage gate: every suite with thresholds must meet them on the files it owns, and
  // every area with thresholds must meet them, with data from every suite it names.
  const suiteFailures = suites
    .filter((s) => s.thresholds)
    .flatMap((s) => {
      if (!s.hasCoverage) return [`${s.label}: no coverage data`];
      if (s.ownedMissing.length) return s.ownedMissing.map((p) => `${s.label}: no coverage data for ${p}`);
      return checkThresholds(s.owned || s.coverageSummary, s.thresholds).map((m) => `${s.label}: ${m}`);
    });
  const areaFailures = coverageAreas
    .filter((a) => a.thresholds)
    .flatMap((a) =>
      a.missingIds.length
        ? a.missingIds.map((id) => `${a.label}: no coverage data from ${id}`)
        : checkThresholds(a.summary.total, a.thresholds).map((m) => `${a.label}: ${m}`),
    );
  const failures = [...suiteFailures, ...areaFailures];
  const gated = suites.some((s) => s.thresholds) || coverageAreas.some((a) => a.thresholds);
  const gateLine = failures.length ? `Coverage gate: ❌ ${failures.map(cell).join('; ')}` : 'Coverage gate: ✅ every threshold met';

  const jobResults = Object.values(needs).map((n) => n.result);
  const lintOk = lint.every((l) => l.found && l.errors === 0);
  const testsOk = suites.every((s) => s.failed === 0 && (s.found || s.optional));
  const allOk = jobResults.every((r) => r === 'success' || r === 'skipped') && lintOk && testsOk && !failures.length;
  const sha = (env.HEAD_SHA || '').slice(0, 7);

  const md = [MARKER];
  md.push(`## ${allOk ? '✅' : '❌'} ${config.title || 'CI'} report${sha ? ` · \`${sha}\`` : ''}`, '');

  // Checks
  if (config.checks?.length) {
    md.push('| | Check | Result |', '|---|---|---|');
    for (const c of config.checks) {
      const r = needs[c.job]?.result;
      md.push(`| ${resultIcon(r)} | ${c.label} | ${r || 'not run'} |`);
    }
    md.push('');
  }

  // Lint
  if (lint.length) {
    md.push('### Lint', '', '| | Linter | Errors | Warnings | Files |', '|---|---|--:|--:|--:|');
    for (const l of lint) {
      if (!l.found) md.push(`| ⚪ | ${l.label} | — | — | no report |`);
      else md.push(`| ${icon(l.errors === 0)} | ${l.label} | ${l.errors} | ${l.warnings} | ${l.files ?? '—'} |`);
    }
    md.push('');
  }

  // Tests
  if (suites.length) {
    md.push('### Tests', '', '| | Suite | Passed | Failed | Skipped | Coverage |', '|---|---|--:|--:|--:|---|');
    const tot = { passed: 0, failed: 0, skipped: 0 };
    for (const s of suites) {
      const label = s.note ? `${s.label}<br><sub>${s.note}</sub>` : s.label;
      if (!s.found) {
        md.push(`| ${s.optional ? '⚪' : '❌'} | ${label} | — | — | — | ${s.optional ? 'not run' : 'no results'} |`);
        continue;
      }
      for (const k of Object.keys(tot)) tot[k] += s[k];
      md.push(`| ${icon(s.failed === 0)} | ${label} | ${s.passed} | ${s.failed} | ${s.skipped} | ${suiteCoverage(s)} |`);
    }
    md.push(`| | **Total** | **${tot.passed}** | **${tot.failed}** | **${tot.skipped}** | |`, '');
    if (suites.some((s) => s.scope)) {
      md.push(
        '<sub>Unit tests must fully cover the files they own (`scope` in .github/ci-report.json). Other suites show how much of the code they reach on their own; the Coverage table adds every suite up.</sub>',
        '',
      );
    }
    if (gated && !coverageAreas.length) md.push(gateLine, '');
  }

  // Coverage
  if (coverageAreas.length) {
    md.push('### Coverage', '', 'Measured over **every source file**, tested or not.', '');
    md.push('| Area | Lines | Statements | Branches | Functions | Files covered |', '|---|---|---|---|---|---|');
    for (const a of coverageAreas) {
      const label = a.bold ? `**${a.label}**` : a.label;
      if (!a.summary) {
        md.push(`| ${label} | no coverage data | | | | |`);
        continue;
      }
      const t = a.summary.total;
      const partial = a.missing ? ' <sub>(partial: a suite has no data)</sub>' : '';
      md.push(`| ${label}${partial} | ${cov(t.lines)} | ${cov(t.statements)} | ${cov(t.branches)} | ${cov(t.functions)} | ${t.files.covered} of ${t.files.total} |`);
    }
    if (gated) md.push('', gateLine);
    if (config.coverageNote) md.push('', `<sub>${config.coverageNote}</sub>`);
    md.push('');

    const detail = coverageAreas.find((a) => a.details && a.summary);
    if (detail) {
      md.push(`<details><summary>Coverage by file</summary>`, '');
      md.push('| File | Lines | Branches | Functions | Uncovered lines |', '|---|--:|--:|--:|---|');
      const rows = Object.entries(detail.summary.files).sort(([x], [y]) => rel(x).localeCompare(rel(y)));
      for (const [file, m] of rows) {
        md.push(`| \`${rel(file)}\` | ${dot(m.lines.pct)} ${pct(m.lines.pct)} | ${pct(m.branches.pct)} | ${pct(m.functions.pct)} | ${ranges(m.uncovered)} |`);
      }
      md.push('', '</details>', '');
    }
  }

  // Details of what went wrong
  const failedTests = suites.flatMap((s) => s.failures.map((f) => `- **${s.label}:** ${cell(f)}`));
  if (failedTests.length) {
    md.push(`<details open><summary>❌ Failed tests (${failedTests.length})</summary>`, '', ...failedTests.slice(0, 50), '', '</details>', '');
  }
  const problems = lint.flatMap((l) => l.problems.map((p) => ({ ...p, linter: l.label })));
  if (problems.length) {
    const errorsFirst = problems.sort((x, y) => Number(y.error) - Number(x.error));
    md.push(`<details${lintOk ? '' : ' open'}><summary>Lint problems (${problems.length})</summary>`, '');
    md.push('| | Where | Rule | Message |', '|---|---|---|---|');
    for (const p of errorsFirst.slice(0, 50)) {
      md.push(`| ${p.error ? '❌' : '⚠️'} | \`${rel(p.file)}:${p.line}\` | \`${p.rule}\` | ${cell(p.message.slice(0, 160))} |`);
    }
    if (problems.length > 50) md.push(`| | … and ${problems.length - 50} more | | |`);
    md.push('', '</details>', '');
  }

  md.push(`<sub>Updated on every push${env.RUN_URL ? ` · [full run](${env.RUN_URL})` : ''}</sub>`);
  return { markdown: md.join('\n'), failures };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [configPath, dir] = process.argv.slice(2);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const { markdown, failures } = buildReport(config, dir);
  process.stdout.write(`${markdown}\n`);
  if (failures.length) {
    console.error(`Coverage gate failed:\n- ${failures.join('\n- ')}`);
    process.exitCode = 1;
  }
}
