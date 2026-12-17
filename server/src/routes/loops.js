// "Am I forgetting anything?" over HTTP (8b Task 14). Full sign-in only: no token scope lists it
// (routes.js). Writes nothing.
import { readOpenLoops } from '../loops-store.js';

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, deps, now }} deps   deps = replan's deps; now() → ms
 */
export function installLoops(app, { db, deps, now }) {
  app.get('/api/open-loops', (req, res) => res.json(readOpenLoops(db, now(), deps)));
}
