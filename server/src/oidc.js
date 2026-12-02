import { randomBytes } from 'node:crypto';
import * as client from 'openid-client';

const TRANSACTION_TTL = 10 * 60 * 1000;
const SESSION_TTL = 12 * 60 * 60 * 1000;
const randomToken = () => randomBytes(32).toString('base64url');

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

/** Opaque, server-side sessions. Restarting Flow signs out all OIDC sessions. */
export function createOidc(env) {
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
  const sessions = new TokenStore(SESSION_TTL, 10000);
  let configuration;

  function cookie(req, name) {
    return req.headers.cookie?.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${name}=`))?.slice(name.length + 1);
  }
  function authenticated(req) {
    return Boolean(sessions.get(cookie(req, cookieName)));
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
        const binding = transactions.add({ state, nonce, verifier });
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
        const token = sessions.add(true);
        sessions.delete(cookie(req, cookieName));
        res.cookie(cookieName, token, { ...cookieOptions, maxAge: SESSION_TTL });
        res.redirect('/');
      } catch {
        failure(res);
      }
    });
    app.post('/api/auth/logout', (req, res) => {
      if (!safeRequest(req)) return res.status(403).json({ error: 'Invalid request origin' });
      sessions.delete(cookie(req, cookieName));
      res.clearCookie(cookieName, cookieOptions);
      res.json({ ok: true });
    });
  }
  function safeRequest(req) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
    // JSON requests without an Origin support same-origin clients and CLI tools.
    // Cross-origin forms cannot supply this content type without a CORS preflight.
    return req.headers.origin === redirect.origin || (!req.headers.origin && Boolean(req.is('application/json')));
  }
  return { authenticated, install, safeRequest };
}
