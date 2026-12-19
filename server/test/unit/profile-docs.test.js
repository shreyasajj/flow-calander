// docs/OPERATING_PROFILE.md names every key of the operating profile (Phase 14, D-b): a key added to
// PROFILE_KEYS without a row in §2 fails here. Reads files only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PROFILE_KEYS } from '../../src/profile.js';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const doc = fs.readFileSync(path.join(ROOT, 'docs/OPERATING_PROFILE.md'), 'utf8');

test('every key of PROFILE_KEYS has its row in OPERATING_PROFILE.md §2', () => {
  const keys = Object.keys(PROFILE_KEYS);
  assert.ok(keys.length > 0);
  const rows = new Set(doc.split('\n').filter((line) => line.startsWith('| `')).map((line) => line.slice(3, line.indexOf('`', 3))));
  assert.deepEqual(keys.filter((key) => !rows.has(key)), []);
});

test('the file says Phase 14 adds no key: retention is not a setting', () => {
  assert.match(doc, /Phase 14 adds no key/);
});
