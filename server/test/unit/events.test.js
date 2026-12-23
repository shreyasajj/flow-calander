// Unit: the in-process dispatcher. Handlers hear what is emitted, in order; one that fails is
// logged by event type and stops nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDispatcher } from '../../src/events.js';

test('handlers hear what is emitted, in order', () => {
  const heard = [];
  const events = createDispatcher();
  events.on('plan.changed', (p) => heard.push(['first', p]));
  events.on('plan.changed', (p) => heard.push(['second', p]));
  events.on('calendar.synced', () => heard.push(['other']));
  events.emit('plan.changed', { planId: 'p1' });
  assert.deepEqual(heard, [['first', { planId: 'p1' }], ['second', { planId: 'p1' }]]);
});

test('an event nobody listens to is fine', () => {
  const logged = [];
  const events = createDispatcher({ log: (...a) => logged.push(a) });
  assert.doesNotThrow(() => events.emit('capture.processed'));
  assert.deepEqual(logged, []);
});

test('a failing handler is logged and the next one still runs', () => {
  const logged = [];
  const heard = [];
  const events = createDispatcher({ log: (...a) => logged.push(a.join(' ')) });
  events.on('plan.changed', () => { throw new TypeError('secret detail'); });
  events.on('plan.changed', () => heard.push('ran'));
  assert.doesNotThrow(() => events.emit('plan.changed', {}));
  assert.deepEqual(heard, ['ran']);
  assert.deepEqual(logged, ['event plan.changed handler failed: TypeError']);
});

test('the default log is the console', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const events = createDispatcher();
  events.on('x', () => { throw new Error('boom'); });
  events.emit('x');
  assert.equal(warn.mock.callCount(), 1);
});
