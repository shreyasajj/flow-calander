// Integration tokens: credentials for servers such as Home Assistant that may call a few routes
// (see tokenMayCall in auth.js). A token carries 256 random bits, so one SHA-256 is the right
// storage: there is nothing to guess, and a slow hash would only slow every request. The token
// itself exists only in the reply that created it. Takes the database as an argument; never
// imports ./db.js.
import { randomBytes, createHash } from 'node:crypto';

/** `signals` is accepted now and grants nothing until a later phase; `notify` reaches one route (auth.js). */
export const SCOPES = ['say', 'capture', 'read', 'signals', 'notify'];
export const TOKEN_PREFIX = 'flow_';
const MAX_NAME = 60;
const USE_RECORD_MS = 60_000;

const hash = (token) => createHash('sha256').update(token).digest('hex');
const view = (row) => ({
  id: row.id, name: row.name, scopes: JSON.parse(row.scopes),
  created_at: row.created_at, last_used_at: row.last_used_at, revoked_at: row.revoked_at,
});

/**
 * Create a token. → { id, name, scopes, created_at, token }; `token` exists only in this value.
 * Throws Object.assign(new Error(message), { status: 400, fields }) for a bad name or scopes.
 */
export function createToken(db, { name, scopes } = {}, { makeId, now }) {
  const fields = {};
  const messages = [];
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || trimmed.length > MAX_NAME) {
    fields.name = trimmed ? 'too_long' : 'required';
    messages.push(`A name of 1 to ${MAX_NAME} characters is required`);
  }
  if (!Array.isArray(scopes) || !scopes.length || !scopes.every((s) => SCOPES.includes(s))) {
    fields.scopes = 'invalid';
    messages.push(`Scopes must be a list drawn from ${SCOPES.join(', ')}`);
  }
  if (messages.length) throw Object.assign(new Error(messages.join('; ')), { status: 400, fields });

  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const created = { id: makeId(), name: trimmed, scopes: SCOPES.filter((s) => scopes.includes(s)), created_at: now };
  db.prepare('INSERT INTO api_tokens (id, name, hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(created.id, created.name, hash(token), JSON.stringify(created.scopes), now);
  return { ...created, token };
}

/** Every token, revoked ones included, newest first. Never the token or its hash. */
export function listTokens(db) {
  return db.prepare('SELECT * FROM api_tokens ORDER BY created_at DESC, rowid DESC').all().map(view);
}

/** Revoke. → false when the id is unknown; true otherwise (revoking twice keeps the first time). */
export function revokeToken(db, id, now) {
  if (!db.prepare('SELECT 1 FROM api_tokens WHERE id = ?').get(id)) return false;
  db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, id);
  return true;
}

/** The live token `presented` belongs to, or null. Records last_used_at at most once a minute. → { id, scopes } */
export function findToken(db, presented, now) {
  if (typeof presented !== 'string' || !presented.startsWith(TOKEN_PREFIX) || presented.length === TOKEN_PREFIX.length) return null;
  const row = db.prepare('SELECT * FROM api_tokens WHERE hash = ? AND revoked_at IS NULL').get(hash(presented));
  if (!row) return null;
  if (row.last_used_at === null || now - row.last_used_at >= USE_RECORD_MS) {
    db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(now, row.id);
  }
  return { id: row.id, scopes: JSON.parse(row.scopes) };
}
