// What is learned about how long work takes, over HTTP (docs/superpowers/plans/2026-12-18-phase-11.md,
// Task 5). Full sign-in only: no token scope reaches these routes (auth.js). Reading writes nothing;
// Forget is one act of the owner's that can be taken back, and neither stores a plan.
import { readLearning, resetLearned, LearningError } from '../learning-store.js';

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, now, makeId, actorOf }} deps
 */
export function installLearning(app, { db, now, makeId, actorOf }) {
  app.get('/api/learning', (req, res) => res.json(readLearning(db, now())));
  app.post('/api/learning/reset', (req, res) => {
    res.locals.journaled = true;
    try {
      res.json(resetLearned(db, now(), req.body ?? {}, { actor: actorOf(req) }, { makeId }));
    } catch (e) {
      if (!(e instanceof LearningError)) throw e;
      res.status(e.status).json({ error: e.message, code: e.code, fields: e.fields });
    }
  });
}
