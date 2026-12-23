// Every requirement row ends with a status and a reason (docs/superpowers/plans/2026-12-21-phase-13.md,
// T3), read from docs/REQUIREMENTS_TRACEABILITY.md as signals-docs.test.js reads its document. Only the
// requirement tables are judged by the row rules (a header of nine columns ending in Status); the
// summary tables at the end are held to "no empty cell". And ROADMAP.md's "Parked, and what reopens
// each" names every reading of src/triggers.js, so the list and the code cannot drift. Phase 14 (Q2,
// docs/superpowers/plans/2026-12-22-phase-14.md), the final pass: no row is Missing, no cell promises
// a phase that is over, and every row still Partial is placed once in the closing table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TRIGGER_IDS } from '../../src/triggers.js';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const STATUSES = ['Implemented', 'Partial', 'Missing', 'Deferred', 'Challenged', 'Not built'];
const COLUMNS = ['ID', 'Requirement', 'Existing implementation', 'Proposed change', 'Deps', 'Phase', 'Tests', 'Acceptance criteria', 'Status'];
const EMPTY = new Set(['', '–', '-', '—']);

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

/** The tables of `text`: { header: [cells], rows: [{ line, cells }] }. */
function tables(text) {
  const lines = text.split('\n');
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('|') || !/^\|[\s:|-]+\|$/.test(lines[i + 1] ?? '')) continue;
    const table = { header: cells(lines[i]), rows: [] };
    for (i += 2; i < lines.length && lines[i].startsWith('|'); i++) table.rows.push({ line: i + 1, cells: cells(lines[i]) });
    found.push(table);
  }
  return found;
}

const all = tables(read('docs/REQUIREMENTS_TRACEABILITY.md'));
// The scenarios' table names its columns its own way (Scenario, Now, Delivered by): read by position.
const requirementTables = all.filter((t) => t.header.length === COLUMNS.length && t.header.at(-1) === 'Status');
const rows = requirementTables.flatMap((t) => t.rows.map(({ line, cells: c }) => ({ line, ...Object.fromEntries(COLUMNS.map((k, i) => [k, c[i] ?? ''])) })));
const where = (r) => `${r.ID} (line ${r.line})`;

/** The requirement tables and their rows, as measured (a table or a row added or lost is seen here first). */
const TABLES = 40;
const ROWS = 441;

test('the requirement tables are found, each with the nine columns', () => {
  assert.equal(requirementTables.length, TABLES);
  for (const t of requirementTables) assert.deepEqual([t.header[0], ...t.header.slice(4)], [COLUMNS[0], ...COLUMNS.slice(4)]);
  assert.equal(rows.length, ROWS);
  // A table with a Status column that is not read as a requirement table would escape every rule.
  assert.deepEqual(all.filter((t) => t.header.some((c) => /Status/.test(c)) && !requirementTables.includes(t)).map((t) => t.header.join(' | ')), []);
});

test('rule 1: every row\'s status starts with one of the six words', () => {
  const bad = rows.filter((r) => !STATUSES.some((s) => r.Status.startsWith(s)));
  assert.deepEqual(bad.map((r) => `${where(r)}: ${r.Status}`), []);
});

test('rule 2 (rule 7 of Phase 14): no row is Missing', () => {
  const bad = rows.filter((r) => r.Status.startsWith('Missing'));
  assert.deepEqual(bad.map((r) => `${where(r)}: ${r.Phase}`), []);
});

test('rule 3: every row that is not Implemented says in Proposed change what remains', () => {
  const bad = rows.filter((r) => !r.Status.startsWith('Implemented') && EMPTY.has(r['Proposed change']));
  assert.deepEqual(bad.map((r) => `${where(r)}: ${r.Status.slice(0, 30)}`), []);
});

test('rule 4: every Deferred row says what reopens it', () => {
  const bad = rows.filter((r) => r.Status.startsWith('Deferred') && !/reopens/.test(r['Proposed change']));
  assert.deepEqual(bad.map((r) => `${where(r)}: ${r['Proposed change'].slice(0, 60)}`), []);
});

test('rule 5: ids are unique; S-01 to S-30 are present; every section 1 to 39 has a row', () => {
  const ids = rows.map((r) => r.ID);
  assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), []);
  for (let n = 1; n <= 30; n++) assert.ok(ids.includes(`S-${String(n).padStart(2, '0')}`), `S-${n}`);
  for (let n = 1; n <= 39; n++) assert.ok(ids.some((id) => id.startsWith(`R-${String(n).padStart(2, '0')}-`)), `§${n}`);
});

test('the summary tables have no empty cell', () => {
  const summaries = all.filter((t) => !requirementTables.includes(t) && t.header.length === 3);
  assert.ok(summaries.length >= 1);
  const bad = summaries.flatMap((t) => t.rows.filter((r) => r.cells.length !== 3 || r.cells.some((c) => EMPTY.has(c))).map((r) => `line ${r.line}`));
  assert.deepEqual(bad, []);
});

test('rule 6: ROADMAP.md holds "Parked, and what reopens each", naming every reading of triggers.js', () => {
  const roadmap = read('docs/ROADMAP.md');
  const at = roadmap.search(/\n#+ Parked, and what reopens each\n/);
  assert.ok(at >= 0, 'the section');
  const rest = roadmap.slice(at + 1);
  const next = rest.slice(1).search(/\n#{1,3} /);
  const section = next < 0 ? rest : rest.slice(0, next + 1);
  for (const id of TRIGGER_IDS) assert.ok(section.includes(`\`${id}\``), id);
});

test('rule 8: no Proposed-change cell names P14 or "next phase": nothing is promised to a phase that is over', () => {
  const bad = rows.filter((r) => /\bP14\b|next phase/i.test(r['Proposed change']));
  assert.deepEqual(bad.map((r) => `${where(r)}: ${r['Proposed change'].slice(0, 60)}`), []);
});

const GROUPS = [
  'The owner\'s check on a real device, Home Assistant, model or database',
  'Java not built',
  'Parked, with its reading',
  'A standing deviation the owner may overturn',
];

test('rule 9: the file ends with "Still partial, and what each waits for": every Partial row in exactly one of four groups, and no other row', () => {
  const text = read('docs/REQUIREMENTS_TRACEABILITY.md');
  const at = text.search(/\n## Still partial, and what each waits for\n/);
  assert.ok(at >= 0, 'the section');
  assert.ok(!/\n## /.test(text.slice(at + 1)), 'it is the last section');
  assert.ok(text.trimEnd().split('\n').at(-1).startsWith('|'), 'the file ends with its table');
  const table = all.at(-1);
  assert.deepEqual(table.header, ['Group', 'ID', 'What it waits for']);
  assert.deepEqual(table.rows.filter((r) => !GROUPS.includes(r.cells[0])).map((r) => `line ${r.line}: ${r.cells[0]}`), []);
  assert.deepEqual(GROUPS.filter((g) => !table.rows.some((r) => r.cells[0] === g)), [], 'every group holds a row');
  const ids = table.rows.map((r) => r.cells[1]);
  assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [], 'an id in one group only');
  const partial = rows.filter((r) => r.Status.startsWith('Partial')).map((r) => r.ID);
  assert.deepEqual(partial.filter((id) => !ids.includes(id)), [], 'a Partial row not placed');
  assert.deepEqual(ids.filter((id) => !partial.includes(id)), [], 'a placed row that is not Partial');
});
