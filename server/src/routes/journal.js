// The journal and undo over HTTP (docs/API.md §4c.2): the recent acts, one act with what it
// changed, and taking one back; and what Flow does by itself (§4c.6). Full sign-in only: no token
// scope reaches these routes.
import { listEntries, getEntry } from '../journal.js';
import { undo, UndoError } from '../undo.js';

const MAX_LIMIT = 200;
const ENTITY = /^(task|event|project):.+$/;
const invalid = (res, fields) => res.status(400).json({ error: `Invalid ${Object.keys(fields)[0]}`, code: 'invalid_request', fields });
const whole = (value) => typeof value === 'string' && /^\d+$/.test(value);

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, now, deps, actorOf, autonomy }} deps   now() → ms; deps = replan's deps with makeId (undo.js undo);
 *   actorOf(req) → the actor of the request; autonomy() → { levels, classes } (autonomy.js policyOf)
 */
export function installJournal(app, { db, now, deps, actorOf, autonomy }) {
  // Reads only: nothing is stored, a switch is read where it is.
  app.get('/api/autonomy', (req, res) => res.json(autonomy()));

  app.get('/api/journal', (req, res) => {
    const { limit, before, before_id: beforeId, entity } = req.query;
    const fields = {};
    if (limit !== undefined && (!whole(limit) || Number(limit) < 1 || Number(limit) > MAX_LIMIT)) fields.limit = 'out of range';
    if (before !== undefined && !whole(before)) fields.before = 'invalid';
    if (entity !== undefined && (typeof entity !== 'string' || !ENTITY.test(entity))) fields.entity = 'invalid';
    if (beforeId !== undefined && (typeof beforeId !== 'string' || before === undefined)) fields.before_id = 'invalid';
    if (Object.keys(fields).length) return invalid(res, fields);
    // A parameter given twice arrives as a list: refused above, and only text is passed on.
    res.json(listEntries(db, {
      limit: limit === undefined ? 50 : Number(limit), before: before === undefined ? undefined : Number(before), beforeId,
      entity: typeof entity === 'string' ? entity : undefined, now: now(),
    }));
  });

  app.get('/api/journal/:id', (req, res) => {
    const entry = getEntry(db, req.params.id, now());
    if (!entry) return res.status(404).json({ error: 'No such change', code: 'not_found' });
    res.json(entry);
  });

  // All or nothing: a refusal (409) writes nothing and leaves the revision.
  app.post('/api/journal/:id/undo', (req, res) => {
    res.locals.journaled = true;
    try {
      res.json({ ok: true, ...undo(db, req.params.id, now(), { ...deps, actor: actorOf(req) }) });
    } catch (e) {
      if (!(e instanceof UndoError)) throw e;
      const status = e.code === 'not_found' ? 404 : 409;
      res.status(status).json({ error: e.message, code: e.code, ...(e.why ? { why: e.why } : {}), ...(e.blocked ? { blocked: e.blocked } : {}) });
    }
  });
}
