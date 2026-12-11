// Today, the obligations, "could I take this time off?" and why, over HTTP: read from the stored plan and
// its input at the moment of the request. Reading writes nothing; the check plans in memory and
// stores nothing; taking the time it found is one act. Full sign-in only: no token scope reaches these routes (the spoken door is POST
// /api/say).
import { readToday, readObligations, checkFreedom, CheckError, explainRecommendation, explainBlock } from '../today.js';

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, deps, now, take, actorOf }} deps   deps = { getSettings(), makeId() } (as planInput); now() → ms;
 *   take(query, { actor }) → { status, body } (time-off.js takeTime); actorOf(req) → the actor of the request
 */
/**
 * What this server can do beyond reading, said with Today so a page knows without asking again:
 * take a change back (POST /api/journal/:id/undo), plan the rest of the day again (POST
 * /api/day/reset) and take time off (POST /api/freedom/take). A server without `can` has none of them.
 */
export const CAN = Object.freeze({ undo: true, reset: true, take: true });

export function installToday(app, { db, deps, now, take, actorOf }) {
  app.get('/api/today', (req, res) => res.json({ ...readToday(db, now(), deps), can: CAN }));
  app.get('/api/obligations', (req, res) => res.json(readObligations(db, now(), deps)));
  app.get('/api/freedom/check', (req, res) => {
    const { minutes, from, span } = req.query;
    try {
      res.json(checkFreedom(db, now(), deps, { minutes, from, span }));
    } catch (e) {
      if (!(e instanceof CheckError)) throw e;
      res.status(400).json({ error: e.message, code: 'invalid_request', fields: e.fields });
    }
  });
  // Take the time a check found: the same check, then one act (an ordinary "Time off" event).
  app.post('/api/freedom/take', (req, res) => {
    const { minutes, from, span, force } = req.body ?? {};
    res.locals.journaled = true;
    try {
      const { status, body } = take({ minutes, from, span, force }, { actor: actorOf(req) });
      res.status(status).json(body);
    } catch (e) {
      if (!(e instanceof CheckError)) throw e;
      res.status(400).json({ error: e.message, code: 'invalid_request', fields: e.fields });
    }
  });

  app.get('/api/explain', (req, res) => {
    const { type = 'recommendation', id } = req.query;
    const invalid = (fields) => res.status(400).json({ error: `Invalid ${Object.keys(fields)[0]}`, code: 'invalid_request', fields });
    if (type === 'recommendation') return res.json(explainRecommendation(db, now(), deps));
    if (type !== 'block') return invalid({ type: 'invalid' });
    if (typeof id !== 'string' || !id) return invalid({ id: 'required' });
    const answer = explainBlock(db, now(), deps, id);
    if (!answer) return res.status(404).json({ error: 'Block not found', code: 'not_found' });
    return res.json(answer);
  });
}
