import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trimTrailingSlashes } from '../../src/url.js';

test('trimTrailingSlashes removes any number of trailing slashes only', () => {
  assert.equal(trimTrailingSlashes('https://flow.example.com/'), 'https://flow.example.com');
  assert.equal(trimTrailingSlashes('https://flow.example.com/dav///'), 'https://flow.example.com/dav');
  assert.equal(trimTrailingSlashes('http://x/a/b'), 'http://x/a/b');
  assert.equal(trimTrailingSlashes('///'), '');
  assert.equal(trimTrailingSlashes(''), '');
  assert.equal(trimTrailingSlashes(undefined), '');
});

test('trimTrailingSlashes stays linear on hostile input', () => {
  const hostile = `${'/'.repeat(200_000)}x`;
  const start = process.hrtime.bigint();
  assert.equal(trimTrailingSlashes(hostile), hostile);
  assert.equal(trimTrailingSlashes(`x${'/'.repeat(200_000)}`), 'x');
  assert.ok(Number(process.hrtime.bigint() - start) / 1e6 < 100, 'well under 100ms');
});
