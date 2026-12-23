// Unit: the shape checker every request body goes through: a clean value, or each mistake named
// by its path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, v } from '../../src/validate.js';

const person = v.object({
  name: v.string({ max: 5 }),
  age: v.integer({ min: 0, max: 120 }),
  minutes: v.optional(v.integer({ min: 15, max: 240, step: 15 })),
  kind: v.oneOf(['work', 'personal']),
  likes: v.object({ tea: v.boolean }),
});

test('a value of the right shape comes back clean', () => {
  const value = { name: 'Ann', age: 40, minutes: 45, kind: 'work', likes: { tea: true } };
  assert.deepEqual(check(value, person), { value });
  assert.deepEqual(check(true, v.boolean), { value: true });
  assert.deepEqual(check(0, v.integer()), { value: 0 });
});

test('each kind of mistake names its path', () => {
  const ok = { name: 'Ann', age: 40, kind: 'work', likes: { tea: true } };
  const mistake = (change) => check({ ...ok, ...change }, person).fields;
  assert.deepEqual(mistake({ age: '40' }), { age: 'invalid' }, 'wrong type');
  assert.deepEqual(mistake({ age: 40.5 }), { age: 'invalid' }, 'not whole');
  assert.deepEqual(mistake({ age: 121 }), { age: 'out of range' });
  assert.deepEqual(mistake({ age: -1 }), { age: 'out of range' });
  assert.deepEqual(mistake({ minutes: 50 }), { minutes: 'off step' });
  assert.deepEqual(mistake({ kind: 'play' }), { kind: 'not allowed' });
  assert.deepEqual(mistake({ name: 'Annabel' }), { name: 'too long' });
  assert.deepEqual(mistake({ name: 5 }), { name: 'invalid' });
  assert.deepEqual(mistake({ colour: 'red' }), { colour: 'unknown' });
  assert.deepEqual(mistake({ likes: { tea: 'yes', cake: true } }), { 'likes.tea': 'invalid', 'likes.cake': 'unknown' }, 'nested paths');
  assert.deepEqual(mistake({ likes: null }), { likes: 'invalid' });
  assert.deepEqual(mistake({ likes: [] }), { likes: 'invalid' }, 'an array is not an object');
  assert.deepEqual(check({ name: 'Ann' }, person).fields, { age: 'required', kind: 'required', likes: 'required' });
  assert.deepEqual(check('x', person, 'body').fields, { body: 'invalid' }, 'the path given is the root');
  assert.deepEqual(check(1, v.boolean).fields, { '': 'invalid' });
});

test('a partial object keeps only what was sent', () => {
  const partial = v.object({ a: v.boolean, b: v.integer(), c: v.string() }, { partial: true });
  assert.deepEqual(check({ b: 3 }, partial), { value: { b: 3 } });
  assert.deepEqual(check({}, partial), { value: {} });
  assert.deepEqual(check({ d: 1 }, partial).fields, { d: 'unknown' });
});

test('an optional part may be absent but not wrong', () => {
  const spec = v.object({ a: v.optional(v.boolean) });
  assert.deepEqual(check({}, spec), { value: {} });
  assert.deepEqual(check({ a: false }, spec), { value: { a: false } });
  assert.deepEqual(check({ a: 'no' }, spec).fields, { a: 'invalid' });
});

test('a check of its own may drop a value instead of refusing it', () => {
  // undefined from a checker means "leave it out", as for a switch that only a real boolean moves.
  const onlyBoolean = (value) => ({ value: typeof value === 'boolean' ? value : undefined });
  const spec = v.object({ on: onlyBoolean }, { partial: true });
  assert.deepEqual(check({ on: 'true' }, spec), { value: {} });
  assert.deepEqual(check({ on: false }, spec), { value: { on: false } });
});
