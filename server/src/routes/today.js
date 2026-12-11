// Today, the obligations and "could I take this time off?" over HTTP: read from the stored plan and
// its input at the moment of the request. Reading writes nothing; the check plans in memory and
// stores nothing. Full sign-in only: no token scope reaches these routes (the spoken door is POST
// /api/say).
import { readToday, readObligations, checkFreedom, CheckError } from '../today.js';

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, deps, now }} deps   deps = { getSettings(), makeId() } (as planInput); now() → ms
 */
export function installToday(app, { db, deps, now }) {
  app.get('/api/today', (req, res) => res.json(readToday(db, now(), deps)));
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
}
