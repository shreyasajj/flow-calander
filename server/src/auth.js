// Authentication decisions as plain functions: who is calling, what an integration token may
// reach, and when password sessions end. Takes the database as an argument; never imports ./db.js.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const BLOCK = 4096;

/** `bytes` with their length in front, filled with zeros to `size`. */
function framed(bytes, size) {
  const frame = Buffer.alloc(size);
  frame.writeUInt32BE(bytes.length);
  bytes.copy(frame, 4);
  return frame;
}

/** Constant-time equality of two strings. false unless both are non-empty strings. */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  // Both are compared in frames of one size, a whole number of blocks: the time depends neither on
  // where they differ nor on the length of a secret that fits a block. Nothing is hashed or kept.
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  const size = Math.ceil((Math.max(left.length, right.length) + 4) / BLOCK) * BLOCK;
  return timingSafeEqual(framed(left, size), framed(right, size));
}

/**
 * The token in an `Authorization: Bearer <token>` header; '' (no valid token) for a malformed header
 * that starts with "Bearer"; null when the header is missing or of another scheme.
 */
export function bearerOf(header) {
  if (typeof header !== 'string' || !/^bearer/i.test(header)) return null;
  return /^Bearer\s+(\S+)\s*$/i.exec(header)?.[1] ?? '';
}

/**
 * What an integration token may call: exact method and path below /api, and the scopes that
 * allow it. Everything else is refused, including routes added later.
 */
const ALLOWED = new Map([
  ['POST /say', ['say']],
  ['POST /capture', ['capture', 'say']],
  ['GET /schedule', ['read']],
  ['GET /status', ['read']],
  // A button pressed on the phone, relayed by Home Assistant: the `{ action }` form only, for a nudge
  // sent through it (routes/nudges.js). It reads nothing.
  ['POST /nudges/answer', ['notify']],
  // Phase 12b: current readings from Home Assistant. It reads nothing and its reply holds two counts.
  ['POST /signals', ['signals']],
]);

/** May a token with `scopes` call `method` on `path` (the path below /api)? Default: no. */
export function tokenMayCall(scopes, method, path) {
  const needs = ALLOWED.get(`${method} ${path}`);
  return Boolean(needs && Array.isArray(scopes) && needs.some((s) => scopes.includes(s)));
}

/** Paths the /api guard lets through: they authenticate themselves or are public. */
export function isPublicPath(path) {
  return path === '/health' || path === '/auth' || path.startsWith('/auth/')
    || path === '/federation' || path.startsWith('/federation/') || path.startsWith('/feed/');
}

const CHECK_KEY = 'password_check';

function checkValue(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 32).toString('hex')}`;
}

function verifies(stored, password) {
  const [scheme, salt, hash] = stored.split('$');
  const expected = Buffer.from(hash ?? '', 'hex');
  if (scheme !== 'scrypt' || expected.length !== 32) return false;
  return timingSafeEqual(scryptSync(password, Buffer.from(salt, 'hex'), 32), expected);
}

/**
 * End password sessions when the password changed or was removed; remember the current one as a
 * salted scrypt check value in settings key 'password_check'. → number of sessions ended
 */
export function syncPasswordSessions(db, password, sessions) {
  const stored = db.prepare('SELECT value FROM settings WHERE key = ?').get(CHECK_KEY)?.value;
  if (!password) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(CHECK_KEY);
    return sessions.deleteKind('password');
  }
  if (stored && verifies(stored, password)) return 0;
  const ended = sessions.deleteKind('password');
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(CHECK_KEY, checkValue(password));
  return ended;
}

/**
 * Who is calling. → one of
 *   { kind: 'open' }                                  no authentication configured
 *   { kind: 'token', id, scopes }                     a live integration token
 *   { kind: 'bad_token' }                             an Authorization: Bearer header that is not a live token
 *   { kind: 'session', via: 'header' }                x-auth-token: a password or app session
 *   { kind: 'session', via: 'cookie' }                a browser OIDC session
 *   null                                              nobody
 * A request that presents a bearer token is judged by that token alone: a cookie or a session
 * header sent with it never upgrades it.
 * deps = { db, password, oidc, sessions, findToken, now }
 */
export function identify(req, { db, password, oidc, sessions, findToken, now }) {
  if (!password && !oidc) return { kind: 'open' };
  const bearer = bearerOf(req.headers.authorization);
  if (bearer !== null) {
    const token = findToken(db, bearer, now);
    return token ? { kind: 'token', ...token } : { kind: 'bad_token' };
  }
  const kind = sessions.get(req.headers['x-auth-token']);
  if ((kind === 'password' && password) || (kind === 'app' && oidc)) return { kind: 'session', via: 'header' };
  if (oidc?.authenticated(req)) return { kind: 'session', via: 'cookie' };
  return null;
}
