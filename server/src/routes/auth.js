// Sign-in, sign-out and the guard in front of everything else under /api. Who is calling is
// decided by identify() in ../auth.js; this module only turns the answer into HTTP.
// Nothing here writes a password, a session token or an integration token to the log.
import { SessionStore, sessionTtl } from '../sessions.js';
import { findToken } from '../tokens.js';
import { safeEqual, isPublicPath, syncPasswordSessions, identify } from '../auth.js';

const OPEN_WARNING = 'Flow is running without sign-in: anyone who can reach it can read and change everything. Set APP_PASSWORD or OIDC_*.';

/**
 * Installs /api/auth, sign-in, sign-out and the guard for everything else under /api. Install it
 * before oidc.install, so its sign-out sees password sessions first.
 * @param {{ db, env, oidc, loginLimiter, uid }} deps   @returns {{ required: boolean }}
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
    if (token) {
      sessions.delete(token);
      return res.json({ ok: true });
    }
    // With Authelia, its own handler ends an app or browser session.
    if (oidc) return next();
    res.json({ ok: true }); // nothing to end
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
    res.status(401).json({ error: 'Unauthorized' });
  });

  return { required };
}
