// A few signals over HTTP (Phase 12b). POST /api/signals is the one route a `signals` token reaches
// (auth.js); a full sign-in may call it too. The reply holds two counts and nothing else. The list,
// That's wrong and Clear are for a full sign-in only. None of them leaves a journal line (journal.js
// NOT_AUDITED): a reading is not the owner's data and keeps no image.
import { takeSignals, doubtSignal, clearSignals, SignalError } from '../signals-store.js';
import { listSignals } from '../signals-read.js';

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, now, deps }} deps
 */
export function installSignals(app, { db, now, deps }) {
  const answer = (res, fn) => {
    try {
      res.json(fn());
    } catch (e) {
      if (!(e instanceof SignalError)) throw e;
      res.status(e.status).json({ error: e.message, code: e.code, ...(e.fields ? { fields: e.fields } : {}) });
    }
  };
  app.post('/api/signals', (req, res) => {
    const source = req.principal?.kind === 'token' ? `token:${req.principal.id}` : 'session';
    answer(res, () => takeSignals(db, now(), deps, req.body, { source }));
  });
  app.get('/api/signals', (req, res) => res.json(listSignals(db, now())));
  app.post('/api/signals/doubt', (req, res) => answer(res, () => doubtSignal(db, now(), req.body ?? {})));
  app.post('/api/signals/clear', (req, res) => res.json(clearSignals(db)));
}
