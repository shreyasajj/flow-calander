// The stored plan over HTTP. Reading never plans: the plan is made on every write and by the
// server's own tick, and GET /api/schedule returns it as stored.
import { readPlan } from '../plan-store.js';

/**
 * @param app  Express app (auth middleware already installed)
 * @param {{ db }} deps
 */
export function installSchedule(app, { db }) {
  app.get('/api/schedule', (req, res) => res.json(readPlan(db)));
}
