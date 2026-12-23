// Signed-in sessions of every kind: browser (Authelia cookie), app (Authelia, x-auth-token) and
// password (x-auth-token). Takes the database as an argument; never imports ./db.js.
import { randomBytes, createHash } from 'node:crypto';

const DAY = 24 * 60 * 60 * 1000;

/**
 * Sessions in the `sessions` table, so they survive restarts and updates. Only a SHA-256 of each
 * token is stored, so a copy of the database can't be used to sign in. A token carries 256 random
 * bits and is never a password, so there is nothing to guess and no slow hash is needed.
 */
export class SessionStore {
  /** @param {{ renew?: string[] }} [options]  kinds whose expiry moves forward while they are used */
  constructor(db, ttl, { renew = [] } = {}) {
    this.db = db;
    this.ttl = ttl;
    this.renew = new Set(renew);
  }
  static hash(token) {
    return createHash('sha256').update(token).digest('hex');
  }
  /** Start a session of `kind`. → the token, which exists only in this return value. */
  add(kind) {
    const now = Date.now();
    this.db.prepare('DELETE FROM sessions WHERE expires <= ?').run(now);
    const token = randomBytes(32).toString('base64url');
    this.db.prepare('INSERT INTO sessions (hash, kind, expires, created_at) VALUES (?, ?, ?, ?)')
      .run(SessionStore.hash(token), kind, now + this.ttl, now);
    return token;
  }
  /**
   * The session's kind, or undefined when the token is unknown or expired. A session of a kind in
   * `renew` with less than half its lifetime left is extended to a full lifetime from now.
   */
  get(token) {
    if (typeof token !== 'string' || !token) return undefined;
    const hash = SessionStore.hash(token);
    const row = this.db.prepare('SELECT kind, expires FROM sessions WHERE hash = ?').get(hash);
    const now = Date.now();
    if (!row || row.expires <= now) return undefined;
    if (this.renew.has(row.kind) && row.expires - now < this.ttl / 2) {
      this.db.prepare('UPDATE sessions SET expires = ? WHERE hash = ?').run(now + this.ttl, hash);
    }
    return row.kind;
  }
  delete(token) {
    if (typeof token === 'string') this.db.prepare('DELETE FROM sessions WHERE hash = ?').run(SessionStore.hash(token));
  }
  /** End every session of `kind`. → number of sessions ended */
  deleteKind(kind) {
    return this.db.prepare('DELETE FROM sessions WHERE kind = ?').run(kind).changes;
  }
}

/**
 * How long a sign-in lasts: SESSION_DAYS, else OIDC_SESSION_DAYS, else 30 days; 1–365 days. An
 * empty value (as docker-compose passes `SESSION_DAYS=` on) counts as not set.
 */
export function sessionTtl(env) {
  const set = (name) => typeof env[name] === 'string' && env[name].trim() !== '';
  const name = set('SESSION_DAYS') ? 'SESSION_DAYS' : 'OIDC_SESSION_DAYS';
  const days = set(name) ? Number(env[name]) : 30;
  if (!(days > 0 && days <= 365)) throw new Error(`${name} must be a number of days between 1 and 365`);
  return days * DAY;
}
