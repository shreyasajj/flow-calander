// Sign-in, sign-out and the guard in front of everything else under /api. Who is calling is
// decided by identify() in ../auth.js; this module only turns the answer into HTTP.
// Nothing here writes a password, a session token or an integration token to the log.
import { SessionStore, sessionTtl } from '../sessions.js';
import { findToken, createToken, listTokens, revokeToken } from '../tokens.js';
import { relayForgotten } from '../nudge-channels.js';
import { safeEqual, isPublicPath, syncPasswordSessions, identify, tokenMayCall } from '../auth.js';

const BAD_TOKEN = {
  error: 'Unauthorized', code: 'unauthorized', spoken: 'Flow did not accept this device. Its token may have been revoked.',
};
const FORBIDDEN = { error: 'This token is not allowed to do that', code: 'forbidden', spoken: 'This device is not allowed to do that in Flow.' };
const OPEN_WARNING = 'Flow is running without sign-in: anyone who can reach it can read and change everything. Set APP_PASSWORD or OIDC_*.';

/**
 * Installs /api/auth, sign-in, sign-out and the guard for everything else under /api. Install it
 * before oidc.install, so its sign-out sees password sessions first.
 * @param {{ db, env, oidc, loginLimiter }} deps   @returns {{ required: boolean }}
 */
export function installAuth(app, { db, env, oidc, loginLimiter }) {
  const password = env.APP_PASSWORD || '';
  const required = Boolean(password || oidc);
  // Password sessions stay alive while they are used; Authelia sessions keep their fixed lifetime.
  const sessions = new SessionStore(db, sessionTtl(env), { renew: ['password'] });
  syncPasswordSessions(db, password, sessions);
  if (!required) console.warn(OPEN_WARNING);

  const who = (req) => identify(req, { db, password, oidc, sessions, findToken, now: Date.now() });
  const passwordSession = (req) => {
    const token = req.headers['x-auth-token'];
    return password && sessions.get(token) === 'password' ? token : undefined;
  };

  // A sign-in reply carries a token: never cached, never sent on as a referrer.
  app.use('/api/auth', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });

  app.get('/api/auth', (req, res) => {
    const caller = who(req);
    const authenticated = caller?.kind === 'open' || caller?.kind === 'session';
    res.json(oidc
      ? { required, oidc: true, password: Boolean(password), authenticated }
      : { required, authenticated });
  });

  app.post('/api/auth/login', loginLimiter, (req, res) => {
    if (!password) return oidc
      ? res.status(401).json({ error: 'Sign in with Authelia' })
      : res.json({ ok: true });
    if (safeEqual(req.body?.password, password)) return res.json({ ok: true, token: sessions.add('password') });
    res.status(401).json({ ok: false, error: 'Wrong password' });
  });

  app.post('/api/auth/logout', (req, res, next) => {
    const token = passwordSession(req);
    if (token) sessions.delete(token);
    // With Authelia, its own handler also ends an app or browser session sent with the request.
    res.locals.signedOut = Boolean(token);
    if (oidc) return next();
    res.json({ ok: true });
  });

  app.use('/api', (req, res, next) => {
    if (isPublicPath(req.path)) return next();
    const caller = who(req);
    if (caller === null) return res.status(401).json({ error: 'Unauthorized' });
    if (caller.kind === 'open' || (caller.kind === 'session' && caller.via === 'header')) {
      req.principal = caller;
      return next();
    }
    if (caller.kind === 'session') {
      // A cookie is sent by the browser on its own: only same-origin requests may use it.
      if (!oidc.safeRequest(req)) return res.status(403).json({ error: 'Invalid request origin' });
      req.principal = caller;
      return next();
    }
    // An integration token: only the routes its scopes list, whatever else is sent with it. The
    // header is not sent by a browser on its own, so no origin check is needed.
    if (caller.kind === 'bad_token') return res.status(401).json(BAD_TOKEN);
    if (!tokenMayCall(caller.scopes, req.method, req.path)) return res.status(403).json(FORBIDDEN);
    req.principal = caller;
    next();
  });

  return { required };
}

/**
 * Integration tokens. Reachable with a full sign-in only: no scope lists these routes. Installed
 * below installSchedule, so making or revoking one leaves an audit line (with no values) like any
 * other write.
 * @param {{ db, required: boolean, uid }} deps
 */
export function installTokens(app, { db, required, uid }) {
  app.get('/api/tokens', (req, res) => res.json(listTokens(db)));
  app.post('/api/tokens', (req, res) => {
    if (!required) return res.status(400).json({ error: 'Set APP_PASSWORD or OIDC before creating tokens', code: 'invalid_request' });
    try {
      const made = createToken(db, req.body ?? {}, { makeId: uid, now: Date.now() });
      // A new notify token: the relay is not known to work with it until the test's button is pressed again.
      if (made.scopes.includes('notify')) relayForgotten(db);
      res.json(made);
    } catch (e) {
      if (e.status !== 400) throw e;
      res.status(400).json({ error: e.message, code: 'invalid_request', fields: e.fields });
    }
  });
  app.delete('/api/tokens/:id', (req, res) => {
    const notify = listTokens(db).find((t) => t.id === req.params.id)?.scopes.includes('notify');
    if (!revokeToken(db, req.params.id, Date.now())) return res.status(404).json({ error: 'Token not found', code: 'not_found' });
    if (notify) relayForgotten(db);
    res.json({ ok: true });
  });
}
