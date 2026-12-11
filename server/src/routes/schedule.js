// The stored plan over HTTP, and the revision clients compare to learn whether anything changed.
// Reading never plans: the plan is made on every write and by the server's own tick, and
// GET /api/schedule returns it as stored.
import { readPlan, revision, bumpRevision, countsAsWrite } from '../plan-store.js';

const invalid = (res, name) => res.status(400).json({ error: `${name} must be true or false`, code: 'invalid_request', fields: { [name]: 'invalid' } });

/**
 * @param app  Express app (auth middleware already installed; nothing else under /api yet, so the
 *   revision counter sees every route installed after it)
 * @param {{ db, replan }} deps   replan(reason, { fresh }) → the stored schedule
 */
export function installSchedule(app, { db, replan }) {
  // Every change that succeeds moves the revision, so a route nobody remembered still counts. It
  // moves as the status is written, before the reply leaves: a client that reads the revision
  // after its own write sees the new number. A request that wrote nothing to the database (a day
  // started again, settings or weekdays sent unchanged, the type a day already has) leaves it: what
  // it wrote is counted by the connection's total of changed rows (a write by something else in the
  // meantime only moves it once more). A route may set `res.locals.revisionChangesFrom` to count
  // only what it wrote after that total (POST /api/say: a question's command row is not a change).
  const changes = db.prepare('SELECT total_changes() AS n');
  app.use('/api', (req, res, next) => {
    if (countsAsWrite(req.method, req.path)) {
      const writeHead = res.writeHead;
      const before = changes.get().n;
      res.writeHead = function countedWriteHead(status, ...rest) {
        if (status < 400 && changes.get().n > Math.max(before, res.locals.revisionChangesFrom ?? before)) bumpRevision(db);
        return writeHead.call(this, status, ...rest);
      };
    }
    next();
  });

  app.get('/api/revision', (req, res) => res.json({ revision: revision(db) }));
  app.get('/api/schedule', (req, res) => res.json(readPlan(db)));

  // Replan now. With fresh, previous positions are dropped except pins and a block in progress:
  // the gap a task finished early left is closed.
  app.post('/api/schedule/replan', (req, res) => {
    const fresh = req.body?.fresh;
    if (fresh !== undefined && typeof fresh !== 'boolean') return invalid(res, 'fresh');
    res.json({ schedule: replan('manual', { fresh: Boolean(fresh) }) });
  });

  // Pin a block where it is, or let Flow move it again. A pinned block is never moved, keeps its
  // time out of everyone else's plan, and goes when its task is done or its end has passed.
  app.patch('/api/blocks/:id', (req, res) => {
    const locked = req.body?.locked;
    if (typeof locked !== 'boolean') return invalid(res, 'locked');
    // Unknown: the plan moved on since the client loaded it; it reloads.
    if (!db.prepare('UPDATE schedule_blocks SET locked = ? WHERE id = ?').run(Number(locked), req.params.id).changes) {
      return res.status(404).json({ error: 'Block not found', code: 'not_found' });
    }
    const schedule = replan('block.locked');
    res.json({ block: schedule.blocks.find((b) => b.id === req.params.id) ?? null, schedule });
  });
}
