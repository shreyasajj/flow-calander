// A few signals over HTTP (Phase 12b). POST /api/signals is the one route a `signals` token reaches
// (auth.js); a full sign-in may call it too. The reply holds two counts and nothing else.
import { takeSignals, SignalError } from '../signals-store.js';

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, now, deps }} deps
 */
export function installSignals(app, { db, now, deps }) {
  app.post('/api/signals', (req, res) => {
    const source = req.principal?.kind === 'token' ? `token:${req.principal.id}` : 'session';
    try {
      res.json(takeSignals(db, now(), deps, req.body, { source }));
    } catch (e) {
      if (!(e instanceof SignalError)) throw e;
      res.status(e.status).json({ error: e.message, code: e.code, fields: e.fields });
    }
  });
}
