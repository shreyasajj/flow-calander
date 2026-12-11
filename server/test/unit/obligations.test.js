process.env.TZ = 'UTC';
// Unit: what kind of thing each record is (obligations.js classOf), and the latest and recommended
// start of everything with a date (obligationsOf).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLASSES, classOf, isOwed } from '../../src/obligations.js';
import { CONTEXTS } from '../../src/profile.js';

const task = (fields = {}) => ({ type: 'task', id: 't', category: 'work', priority: 'medium', commitment: 'self', context: null, project_id: null, deadline_ts: null, deadline_kind: 'soft', ...fields });

test('the classification table', () => {
  const rows = [
    [{ type: 'event' }, 'commitment', 'a timed event'],
    [task({ deadline_ts: 1, deadline_kind: 'hard' }), 'commitment', 'a hard deadline'],
    [task({ deadline_ts: 1, deadline_kind: 'hard', category: 'personal', context: 'household' }), 'commitment', 'a hard personal chore is a commitment, not household'],
    [task({ deadline_ts: null, deadline_kind: 'hard' }), 'professional', 'hard without a date is no commitment'],
    [task({ commitment: 'external' }), 'responsibility', 'owed to someone else'],
    [task({ commitment: 'external', category: 'work' }), 'responsibility', 'an external work task is a responsibility, not professional'],
    [task({ deadline_ts: 1 }), 'responsibility', 'a soft date'],
    [task({ priority: 'asap' }), 'responsibility', 'as soon as possible'],
    [task({ priority: 'asap', context: 'rest' }), 'responsibility', 'an ASAP rest task is a responsibility'],
    [task({ context: 'rest' }), 'rest', 'rest'],
    [task({ context: 'eating', category: 'personal' }), 'rest', 'eating'],
    [task({ context: 'social' }), 'rest', 'social'],
    [task({ context: 'household', category: 'personal', project_id: 'p' }), 'household', 'household before a project'],
    [task({ context: 'errand' }), 'household', 'an errand'],
    [task({ context: 'admin' }), 'professional', 'work by category'],
    [task({ category: 'personal', project_id: 'p' }), 'personal_project', 'personal with a project'],
    [task({ category: 'personal' }), 'optional', 'a personal task without project or date is optional'],
    [task({ category: 'personal', context: 'exercise' }), 'optional', 'exercise is chosen'],
    [{ type: 'idea' }, 'idea', 'an idea'],
  ];
  for (const [record, expected, why] of rows) assert.equal(classOf(record), expected, why);
});

test('every task has exactly one class', () => {
  let n = 0;
  for (const deadline_kind of ['hard', 'soft']) {
    for (const deadline_ts of [null, 1, 2]) {
      for (const commitment of ['self', 'external']) {
        for (const priority of ['asap', 'high', 'medium', 'low']) {
          for (const context of [null, ...CONTEXTS]) {
            for (const category of ['work', 'personal']) {
              for (const project_id of [null, 'p']) {
                const cls = classOf(task({ deadline_kind, deadline_ts, commitment, priority, context, category, project_id }));
                assert.ok(CLASSES.includes(cls) && cls !== 'idea', `${cls}`);
                n += 1;
              }
            }
          }
        }
      }
    }
  }
  assert.equal(n, 2 * 3 * 2 * 4 * 11 * 2 * 2);
});

test('what is owed and what is chosen', () => {
  assert.deepEqual(CLASSES.filter(isOwed), ['commitment', 'responsibility']);
});
