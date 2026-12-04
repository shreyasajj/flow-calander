import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import * as client from 'openid-client';

const TRANSACTION_TTL = 10 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const APP_CODE_TTL = 60 * 1000;
// The Android app's deep link. The app proves it started the sign-in by
// presenting the verifier whose SHA-256 it sent as app_challenge (PKCE-style),
// so a code intercepted on its way back to the app is useless on its own.
export const APP_REDIRECT = 'com.flowcalendar.app://auth';
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const randomToken = () => randomBytes(32).toString('base64url');

function sameChallenge(verifier, challenge) {
  const actual = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const expected = Buffer.from(challenge);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function parseUrl(value, name) {
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTPS URL (HTTP is allowed on loopback for development)`);
  }
  return url;
}

/** A bounded store for expiring, unguessable browser credentials. */
export class TokenStore {
  constructor(ttl, capacity) {
    this.ttl = ttl;
    this.capacity = capacity;
    this.entries = new Map();
  }
  add(value) {
    for (const [key, entry] of this.entries) if (entry.expires <= Date.now()) this.entries.delete(key);
    if (this.entries.size >= this.capacity) throw new Error('Too many active sign-ins');
    const token = randomToken();
    this.entries.set(token, { value, expires: Date.now() + this.ttl });
    return token;
  }
  get(token) {
    const entry = this.entries.get(token);
    if (!entry || entry.expires <= Date.now()) return undefined;
    return entry.value;
  }
  delete(token) {
    this.entries.delete(token);
  }
}

/**
 * Signed-in sessions, kept in SQLite so they survive restarts and updates. Only a
 * SHA-256 of each token is stored, so a copy of the database can't be used to sign in.
 * `kind` keeps browser (cookie) and app (x-auth-token) sessions apart.
 */
export class SessionStore {
  constructor(db, ttl) {
    this.db = db;
    this.ttl = ttl;
    db.exec('CREATE TABLE IF NOT EXISTS oidc_sessions (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, expires INTEGER NOT NULL)');
  }
  static hash(token) {
    return createHash('sha256').update(token).digest('hex');
  }
  add(kind) {
    this.db.prepare('DELETE FROM oidc_sessions WHERE expires <= ?').run(Date.now());
    const token = randomToken();
    this.db.prepare('INSERT INTO oidc_sessions (hash, kind, expires) VALUES (?, ?, ?)').run(SessionStore.hash(token), kind, Date.now() + this.ttl);
    return token;
  }
  /** The session's kind, or undefined when the token is unknown or expired. */
  get(token) {
    if (typeof token !== 'string' || !token) return undefined;
    const row = this.db.prepare('SELECT kind, expires FROM oidc_sessions WHERE hash = ?').get(SessionStore.hash(token));
    return row && row.expires > Date.now() ? row.kind : undefined;
  }
  delete(token) {
    if (typeof token === 'string') this.db.prepare('DELETE FROM oidc_sessions WHERE hash = ?').run(SessionStore.hash(token));
  }
}

/** OIDC_SESSION_DAYS: how long a sign-in lasts (default 30 days). */
export function sessionTtl(env) {
  const days = env.OIDC_SESSION_DAYS === undefined ? 30 : Number(env.OIDC_SESSION_DAYS);
  if (!(days > 0 && days <= 365)) throw new Error('OIDC_SESSION_DAYS must be a number of days between 1 and 365');
  return days * DAY;
}

/** Opaque, server-side sessions stored in `db` (see SessionStore). */
export function createOidc(env, db) {
  const keys = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_REDIRECT_URI'];
  if (!keys.some((key) => env[key])) return null;
  if (!keys.every((key) => env[key])) throw new Error(`OIDC requires ${keys.join(', ')}`);
  const issuer = parseUrl(env.OIDC_ISSUER, 'OIDC_ISSUER');
  const redirect = parseUrl(env.OIDC_REDIRECT_URI, 'OIDC_REDIRECT_URI');
  if (redirect.pathname !== '/api/auth/oidc/callback') throw new Error('OIDC_REDIRECT_URI path must be /api/auth/oidc/callback');
  const secure = redirect.protocol === 'https:';
  const cookieName = secure ? '__Host-flow_session' : 'flow_session';
  const transactionName = secure ? '__Host-flow_oidc' : 'flow_oidc';
  const cookieOptions = { httpOnly: true, secure, sameSite: 'lax', path: '/' };
  const transactions = new TokenStore(TRANSACTION_TTL, 1000);
  const ttl = sessionTtl(env);
  const sessions = new SessionStore(db, ttl);
  const appCodes = new TokenStore(APP_CODE_TTL, 1000);
  let configuration;

  function cookie(req, name) {
    return req.headers.cookie?.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${name}=`))?.slice(name.length + 1);
  }
  function appToken(req) {
    const token = req.headers['x-auth-token'];
    return sessions.get(token) === 'app' ? token : undefined;
  }
  /** Bearer sessions of the native app: no ambient credentials, so no CSRF checks. */
  function appAuthenticated(req) {
    return Boolean(appToken(req));
  }
  function authenticated(req) {
    return sessions.get(cookie(req, cookieName)) === 'browser' || appAuthenticated(req);
  }
  async function config() {
    if (!configuration) {
      configuration = client.discovery(issuer, env.OIDC_CLIENT_ID, undefined, client.ClientSecretBasic(env.OIDC_CLIENT_SECRET), {
        execute: [client.enableNonRepudiationChecks, ...(issuer.protocol === 'http:' ? [client.allowInsecureRequests] : [])],
        timeout: 10,
      }).catch((error) => { configuration = undefined; throw error; });
    }
    return configuration;
  }
  function failure(res) {
    res.status(400).type('html').send('<p>Authelia sign-in failed or expired. <a href="/">Return to Flow and try again</a>.</p>');
  }
  function install(app, limiter) {
    app.use('/api/auth', (_req, res, next) => {
      res.set('Cache-Control', 'no-store');
      res.set('Referrer-Policy', 'no-referrer');
      next();
    });
    app.get('/api/auth/oidc/login', limiter, async (req, res) => {
      try {
        const provider = await config();
        const state = client.randomState();
        const nonce = client.randomNonce();
        const verifier = client.randomPKCECodeVerifier();
        const appChallenge = req.query.app_challenge;
        if (appChallenge !== undefined && (typeof appChallenge !== 'string' || !CHALLENGE.test(appChallenge))) {
          return res.status(400).json({ error: 'Invalid app_challenge' });
        }
        const binding = transactions.add({ state, nonce, verifier, appChallenge });
        res.cookie(transactionName, binding, { ...cookieOptions, maxAge: TRANSACTION_TTL });
        const url = client.buildAuthorizationUrl(provider, {
          redirect_uri: redirect.href, scope: 'openid profile email', response_type: 'code',
          state, nonce, code_challenge: await client.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
        });
        res.redirect(url.href);
      } catch {
        res.status(503).json({ error: 'Unable to reach Authelia. Try again later.' });
      }
    });
    app.get('/api/auth/oidc/callback', limiter, async (req, res) => {
      const binding = cookie(req, transactionName);
      const transaction = transactions.get(binding);
      transactions.delete(binding);
      res.clearCookie(transactionName, cookieOptions);
      if (!transaction) return failure(res);
      try {
        // Never derive the callback origin from attacker-controlled Host/proxy headers.
        const callback = new URL(redirect);
        callback.search = new URL(req.originalUrl, redirect).search;
        const tokens = await client.authorizationCodeGrant(await config(), callback, {
          pkceCodeVerifier: transaction.verifier, expectedState: transaction.state, expectedNonce: transaction.nonce,
        });
        if (!tokens.claims()?.sub) return failure(res);
        if (transaction.appChallenge) return returnToApp(res, appCodes.add(transaction.appChallenge));
        const token = sessions.add('browser');
        sessions.delete(cookie(req, cookieName));
        res.cookie(cookieName, token, { ...cookieOptions, maxAge: ttl });
        res.redirect('/');
      } catch {
        failure(res);
      }
    });
    app.post('/api/auth/oidc/token', limiter, (req, res) => {
      const { code, verifier } = req.body || {};
      const challenge = typeof code === 'string' ? appCodes.get(code) : undefined;
      if (challenge) appCodes.delete(code);
      if (!challenge || typeof verifier !== 'string' || !sameChallenge(verifier, challenge)) {
        return res.status(400).json({ error: 'Sign-in expired. Try again.' });
      }
      res.json({ token: sessions.add('app') });
    });
    app.post('/api/auth/logout', (req, res) => {
      const token = appToken(req);
      if (token) {
        sessions.delete(token);
        return res.json({ ok: true });
      }
      if (!safeRequest(req)) return res.status(403).json({ error: 'Invalid request origin' });
      sessions.delete(cookie(req, cookieName));
      res.clearCookie(cookieName, cookieOptions);
      res.json({ ok: true });
    });
  }
  function returnToApp(res, code) {
    const target = `${APP_REDIRECT}?code=${code}`;
    // A page rather than a 302: browsers may refuse to leave for an app without a tap.
    res.type('html').send(`<!DOCTYPE html><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Return to Flow</title><body style="font-family:sans-serif;text-align:center;padding:48px 16px">
<p>Signed in with Authelia.</p><p><a href="${target}" style="font-size:18px">Return to the Flow app</a></p>
<script>location.replace(${JSON.stringify(target)})</script></body>`);
  }
  function safeRequest(req) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
    // JSON requests without an Origin support same-origin clients and CLI tools.
    // Cross-origin forms cannot supply this content type without a CORS preflight.
    return req.headers.origin === redirect.origin || (!req.headers.origin && Boolean(req.is('application/json')));
  }
  return { authenticated, appAuthenticated, install, safeRequest };
}
