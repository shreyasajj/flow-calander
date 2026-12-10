// The stored plan over HTTP, and the revision clients compare to learn whether anything changed.
// Reading never plans: the plan is made on every write and by the server's own tick, and
// GET /api/schedule returns it as stored.
import { readPlan, revision, bumpRevision, countsAsWrite } from '../plan-store.js';

/**
 * @param app  Express app (auth middleware already installed; nothing else under /api yet, so the
 *   revision counter sees every route installed after it)
 * @param {{ db }} deps
 */
export function installSchedule(app, { db }) {
  // Every change that succeeds moves the revision, so a route nobody remembered still counts. It
  // moves as the status is written, before the reply leaves: a client that reads the revision
  // after its own write sees the new number.
  app.use('/api', (req, res, next) => {
    if (countsAsWrite(req.method, req.path)) {
      const writeHead = res.writeHead;
      res.writeHead = function countedWriteHead(status, ...rest) {
        if (status < 400) bumpRevision(db);
        return writeHead.call(this, status, ...rest);
      };
    }
    next();
  });

  app.get('/api/revision', (req, res) => res.json({ revision: revision(db) }));
  app.get('/api/schedule', (req, res) => res.json(readPlan(db)));
}
