// Unit: integration tokens (create, list, revoke, find) against an in-memory database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { createToken, listTokens, revokeToken, findToken, SCOPES, TOKEN_PREFIX } from '../../src/tokens.js';

const T0 = 1_800_000_000_000;

function setup() {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  let n = 0;
  const deps = { makeId: () => `t${++n}`, now: T0 };
  const create = (over = {}, at = T0) => createToken(db, { name: 'Home Assistant', scopes: ['say'], ...over }, { ...deps, now: at });
  const row = (id) => db.prepare('SELECT * FROM api_tokens WHERE id = ?').get(id);
  return { db, create, row };
}
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const rejects = (fn, field) => assert.throws(fn, (e) => {
  assert.equal(e.status, 400);
  assert.ok(e.fields[field], `field ${field} is named`);
  assert.ok(e.message);
  return true;
});

test('a new token starts with flow_ and is returned once', () => {
  const { db, create } = setup();
  const created = create({ name: '  Home Assistant  ', scopes: ['say', 'read'] });
  assert.deepEqual(Object.keys(created).sort(), ['created_at', 'id', 'name', 'scopes', 'token']);
  assert.equal(created.name, 'Home Assistant');
  assert.deepEqual(created.scopes, ['say', 'read']);
  assert.equal(created.created_at, T0);
  assert.ok(created.token.startsWith(TOKEN_PREFIX));
  assert.equal(created.token.length, 48);
  assert.match(created.token, /^flow_[A-Za-z0-9_-]{43}$/);
  const listed = listTokens(db);
  assert.deepEqual(listed, [{ id: created.id, name: 'Home Assistant', scopes: ['say', 'read'], created_at: T0, last_used_at: null, revoked_at: null }]);
});

test('the token is stored only as a hash', () => {
  const { db, create, row } = setup();
  const { id, token } = create();
  const stored = row(id);
  assert.equal(stored.hash, sha256(token));
  for (const value of Object.values(stored)) assert.ok(!String(value).includes(token.slice(TOKEN_PREFIX.length)), 'no column holds the token');
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM api_tokens').all()).includes(token));
});

test('two tokens never collide', () => {
  const { create } = setup();
  const tokens = new Set(Array.from({ length: 50 }, () => create().token));
  assert.equal(tokens.size, 50);
});

test('a name is required and scopes must be known', () => {
  const { db, create } = setup();
  rejects(() => create({ name: '' }), 'name');
  rejects(() => create({ name: '   ' }), 'name');
  rejects(() => create({ name: 'x'.repeat(61) }), 'name');
  rejects(() => create({ name: 42 }), 'name');
  rejects(() => create({ name: undefined }), 'name');
  rejects(() => create({ scopes: [] }), 'scopes');
  rejects(() => create({ scopes: ['admin'] }), 'scopes');
  rejects(() => create({ scopes: ['say', 'admin'] }), 'scopes');
  rejects(() => create({ scopes: 'say' }), 'scopes');
  rejects(() => create({ scopes: undefined }), 'scopes');
  assert.throws(() => createToken(db, undefined, { makeId: () => 'x', now: T0 }), (e) => e.status === 400 && Boolean(e.fields.name && e.fields.scopes));
  assert.equal(create({ name: 'x'.repeat(60) }).name.length, 60, '60 characters are allowed');
  assert.equal(listTokens(db).length, 1, 'nothing invalid was stored');
});

test('scopes are stored once each, in a fixed order', () => {
  const { db, create } = setup();
  assert.deepEqual(create({ scopes: ['read', 'say', 'say'] }).scopes, ['say', 'read']);
  assert.deepEqual(create({ scopes: [...SCOPES].reverse() }).scopes, SCOPES);
  assert.deepEqual(listTokens(db).map((t) => t.scopes), [SCOPES, ['say', 'read']]);
});

test('tokens are listed newest first', () => {
  const { db, create } = setup();
  const older = create({ name: 'Older' }, T0);
  const newer = create({ name: 'Newer' }, T0 + 1000);
  assert.deepEqual(listTokens(db).map((t) => t.id), [newer.id, older.id]);
});

test('a live token is found and its use is recorded at most once a minute', () => {
  const { db, create, row } = setup();
  const { id, token } = create({ scopes: ['say', 'read'] });
  assert.deepEqual(findToken(db, token, T0 + 1000), { id, scopes: ['say', 'read'] });
  assert.equal(row(id).last_used_at, T0 + 1000);
  findToken(db, token, T0 + 31_000);
  assert.equal(row(id).last_used_at, T0 + 1000, 'unchanged 30 seconds later');
  findToken(db, token, T0 + 62_000);
  assert.equal(row(id).last_used_at, T0 + 62_000, 'moved after a minute');
  assert.equal(listTokens(db)[0].last_used_at, T0 + 62_000);
});

test('a revoked token is not found, and stays listed with the time', () => {
  const { db, create } = setup();
  const { id, token } = create();
  const other = create({ name: 'Other' });
  assert.equal(revokeToken(db, id, T0 + 5), true);
  assert.equal(findToken(db, token, T0 + 10), null);
  assert.deepEqual(findToken(db, other.token, T0 + 10), { id: other.id, scopes: ['say'] }, 'other tokens keep working');
  assert.equal(listTokens(db).find((t) => t.id === id).revoked_at, T0 + 5);
});

test('revoking an unknown id reports it', () => {
  const { db } = setup();
  assert.equal(revokeToken(db, 'nope', T0), false);
});

test('revoking twice keeps the first time', () => {
  const { db, create, row } = setup();
  const { id } = create();
  assert.equal(revokeToken(db, id, T0 + 5), true);
  assert.equal(revokeToken(db, id, T0 + 99), true);
  assert.equal(row(id).revoked_at, T0 + 5);
});

test('things that are not tokens are not found', () => {
  const { db, create } = setup();
  const { token } = create();
  for (const value of [undefined, null, '', 42, {}, 'flow_', 'flow_nope', token.slice(TOKEN_PREFIX.length), 'A'.repeat(43), `${token}x`, token.toUpperCase()]) {
    assert.equal(findToken(db, value, T0), null, String(value));
  }
});
