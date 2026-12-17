process.env.TZ = 'UTC';
// Unit: what is easy on a tired day (docs/superpowers/plans/2026-12-18-phase-10.md, Task 6): a task is
// light when what is left of it is short, or when it is admin, household or an errand of at most an
// hour. Derived, never stored, never asked of the model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lightOf, LIGHT_KINDS, LIGHT_KIND_MAX, SMALL_DEFAULT } from '../../src/energy.js';

test('the table of light and not', () => {
  assert.deepEqual([LIGHT_KINDS, LIGHT_KIND_MAX, SMALL_DEFAULT], [['admin', 'household', 'errand'], 60, 30]);
  const rows = [
    ['work_computer', 30, true, '30 left of any kind'],
    ['exercise', 30, true, '30 left of any kind'],
    ['work_computer', 31, false, '31 of work_computer'],
    ['admin', 60, true, '60 of admin'],
    ['household', 60, true, '60 of household'],
    ['errand', 45, true, '45 of an errand'],
    ['admin', 61, false, '61 of admin'],
    ['exercise', 45, false, 'exercise of 45'],
    [undefined, 30, true, 'an unknown kind by size alone'],
    [undefined, 31, false, 'an unknown kind by size alone'],
    ['something new', 45, false, 'a kind not known by size alone'],
  ];
  for (const [context, left, light, why] of rows) assert.equal(lightOf({ context }, left), light, `${why}: ${context} ${left}`);
  // The profile's small task sets the size: 15 makes 20 minutes of work not light, 45 makes 40 light.
  assert.equal(lightOf({ context: 'work_computer' }, 20, { small: 15 }), false);
  assert.equal(lightOf({ context: 'work_computer' }, 40, { small: 45 }), true);
  assert.equal(lightOf({ context: 'admin' }, 50, { small: 15 }), true, 'a light kind up to an hour, whatever the small task');
});
