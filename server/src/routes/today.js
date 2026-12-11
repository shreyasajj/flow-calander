// Today and the obligations over HTTP: read from the stored plan and its input at the moment of the
// request. Reading writes nothing and never runs the planner. Full sign-in only: no token scope
// reaches these routes (the spoken door is POST /api/say).
import { readToday, readObligations } from '../today.js';

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, deps, now }} deps   deps = { getSettings(), makeId() } (as planInput); now() → ms
 */
export function installToday(app, { db, deps, now }) {
  app.get('/api/today', (req, res) => res.json(readToday(db, now(), deps)));
  app.get('/api/obligations', (req, res) => res.json(readObligations(db, now(), deps)));
}
