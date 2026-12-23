// Unit: the suites' concurrency and memory caps (package.json). The machine these run on has run
// out of memory; the numbers are part of how the suites are kept safe to run, so a change to them
// is a decision, not an edit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { scripts } = JSON.parse(readFileSync(join(here, '../../package.json'), 'utf8'));
const WHY = 'see Memory safety in the phase plan';

/** The `--test-concurrency` and `--max-old-space-size` a script names, or null. */
const capsOf = (script) => ({
  concurrency: Number(/--test-concurrency=(\d+)/.exec(script)?.[1] ?? NaN),
  heap: Number(/--max-old-space-size=(\d+)/.exec(script)?.[1] ?? NaN),
});

test('the unit and coverage scripts run three files at once under 384 MB, and the component script four', () => {
  assert.deepEqual(capsOf(scripts.test), { concurrency: 3, heap: 384 }, `npm test: ${WHY}`);
  assert.deepEqual(capsOf(scripts.coverage), { concurrency: 3, heap: 384 }, `npm run coverage: ${WHY}`);
  assert.deepEqual(capsOf(scripts['test:unit']), { concurrency: 3, heap: 384 }, `npm run test:unit: ${WHY}`);
  assert.deepEqual(capsOf(scripts['test:walks']), { concurrency: 3, heap: 384 }, `npm run test:walks: ${WHY}`);
  assert.equal(capsOf(scripts['test:component']).concurrency, 4, `npm run test:component: ${WHY}`);
  assert.equal(capsOf(scripts['test:perf']).concurrency, 1, `npm run test:perf: ${WHY}`);
  assert.equal(capsOf(scripts['test:integration']).concurrency, 1, `npm run test:integration: ${WHY}`);
});

test('the whole suite, the zone run and the coverage run take the walks with the unit files; CI\'s two halves are one each', () => {
  const folders = (script) => ['test/unit/', 'test/walks/'].filter((dir) => script.includes(`'${dir}**/*.test.js'`));
  for (const name of ['test', 'test:zone', 'coverage']) assert.deepEqual(folders(scripts[name]), ['test/unit/', 'test/walks/'], name);
  assert.deepEqual(folders(scripts['test:unit']), ['test/unit/']);
  assert.deepEqual(folders(scripts['test:walks']), ['test/walks/']);
});

test('the zone scripts keep the suites\' caps and refuse to run without a zone', () => {
  assert.deepEqual(capsOf(scripts['test:zone'] ?? ''), { concurrency: 3, heap: 384 }, `npm run test:zone: ${WHY}`);
  assert.equal(capsOf(scripts['test:zone:component'] ?? '').concurrency, 4, `npm run test:zone:component: ${WHY}`);
  for (const name of ['test:zone', 'test:zone:component']) {
    assert.ok((scripts[name] ?? '').includes('TZ=${ZONE:?'), `${name}: a run with no zone is refused`);
    assert.ok(!(scripts[name] ?? '').includes('test/perf'), `${name}: the budgets are judged under UTC only`);
  }
});

test('a script with no cap reads as none', () => {
  assert.deepEqual(capsOf('node --test'), { concurrency: NaN, heap: NaN });
});

test('the strict perf script is the perf script with PERF_STRICT=1 and nothing else', () => {
  // A judged run has one name, so "judged" is never a flag someone forgot to set.
  assert.equal(scripts['test:perf:strict'], 'PERF_STRICT=1 npm run test:perf');
});
