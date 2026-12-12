// The stored plan over HTTP, and the revision clients compare to learn whether anything changed.
// Reading never plans: the plan is made on every write and by the server's own tick, and
// GET /api/schedule returns it as stored.
import { readPlan, revision, bumpRevision, countsAsWrite } from '../plan-store.js';
import { waitingOf } from '../nudge-store.js';
import { dataChanges, note, auditSummary, actorOf, quoted, clockOf } from '../journal.js';

const invalid = (res, name) => res.status(400).json({ error: `${name} must be true or false`, code: 'invalid_request', fields: { [name]: 'invalid' } });

/**
 * @param app  Express app (auth middleware already installed; nothing else under /api yet, so the
 *   revision counter sees every route installed after it)
 * @param {{ db, replan, acting, makeId, now }} deps   replan(reason, { fresh }) → the stored schedule;
 *   acting(req, res, meta, fn) → { value, journal, link(schedule) } (one act of the request, index.js)
 */
export function installSchedule(app, { db, replan, acting, makeId, now }) {
  // Every change that succeeds moves the revision, so a route nobody remembered still counts. It
  // moves as the status is written, before the reply leaves: a client that reads the revision
  // after its own write sees the new number. A request that wrote nothing to the database (a day
  // started again, settings or weekdays sent unchanged, the type a day already has) leaves it: what
  // it wrote is counted by the connection's total of changed rows (a write by something else in the
  // meantime only moves it once more). A route may set `res.locals.revisionChangesFrom` to count
  // only what it wrote after that total (POST /api/say: a question's command row is not a change).
  // Rows the journal writes itself are not counted (journal.js dataChanges).
  // Beside it, the audit: a write that changed rows and was not an act (no route marked it
  // `res.locals.journaled`) leaves one line that says what kind of thing changed and names no value,
  // except the writes journal.js NOT_AUDITED lists.
  app.use('/api', (req, res, next) => {
    if (countsAsWrite(req.method, req.path)) {
      const writeHead = res.writeHead;
      const before = dataChanges(db);
      // The path below /api, as it is here: by the time the status is written Express has put the prefix back.
      const below = req.path;
      res.writeHead = function countedWriteHead(status, ...rest) {
        if (status < 400 && dataChanges(db) > Math.max(before, res.locals.revisionChangesFrom ?? before)) {
          const summary = res.locals.journaled ? null : auditSummary(req.method, below);
          if (summary) note(db, { actor: actorOf(req.principal), kind: 'action', verb: 'audit', summary }, { makeId, now });
          bumpRevision(db);
        }
        return writeHead.call(this, status, ...rest);
      };
    }
    next();
  });

  // `waiting` (Phase 7b E7): moves when what waits changed (nudge-store.js waitingOf), for the app's alarms.
  app.get('/api/revision', (req, res) => res.json({ revision: revision(db), waiting: waitingOf(db) }));
  app.get('/api/schedule', (req, res) => res.json(readPlan(db)));

  // Replan now. With fresh, previous positions are dropped except pins and a block in progress:
  // the gap a task finished early left is closed. That is an act (`plan.fresh`), undone by the plan
  // before it; without fresh it is what the tick does, and no act.
  app.post('/api/schedule/replan', (req, res) => {
    const fresh = req.body?.fresh;
    if (fresh !== undefined && typeof fresh !== 'boolean') return invalid(res, 'fresh');
    res.locals.journaled = true;
    if (!fresh) return res.json({ schedule: replan('manual', { fresh: false }) });
    const before = readPlan(db).planId;
    const { value: schedule, journal, link } = acting(req, res, {
      verb: 'plan.fresh', summary: 'Planned again from scratch', planOnly: true, changed: (s) => s.planId !== before,
    }, () => replan('manual', { fresh: true }));
    res.json({ schedule: link(schedule), journal });
  });

  // Pin a block where it is, or let Flow move it again. A pinned block is never moved, keeps its
  // time out of everyone else's plan, and goes when its task is done or its end has passed.
  app.patch('/api/blocks/:id', (req, res) => {
    const locked = req.body?.locked;
    if (typeof locked !== 'boolean') return invalid(res, 'locked');
    const block = db.prepare('SELECT b.id, b.task_id, b.start_ts, t.title FROM schedule_blocks b LEFT JOIN tasks t ON t.id = b.task_id WHERE b.id = ?').get(req.params.id);
    // Unknown: the plan moved on since the client loaded it; it reloads.
    if (!block) return res.status(404).json({ error: 'Block not found', code: 'not_found' });
    const { journal, link } = acting(req, res, {
      verb: locked ? 'block.pin' : 'block.unpin',
      summary: `${quoted(block.title)} ${clockOf(block.start_ts)} ${locked ? 'pinned' : 'free to move again'}`,
      entity: { type: 'task', id: block.task_id },
    }, () => db.prepare('UPDATE schedule_blocks SET locked = ? WHERE id = ?').run(Number(locked), block.id));
    const schedule = link(replan('block.locked'));
    res.json({ block: schedule.blocks.find((b) => b.id === req.params.id) ?? null, schedule, journal });
  });
}
