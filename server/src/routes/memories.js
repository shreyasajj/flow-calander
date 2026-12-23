// What the owner said to remember, over HTTP (docs/superpowers/plans/2026-12-17-phase-9.md, Task 6).
// Full sign-in only: no token scope reaches these routes (auth.js ALLOWED); "remember that …" said
// through a token goes through POST /api/say or /api/capture. Every write is one act of the journal
// (memory-store.js); forgetting for good is not undoable, and says so.
import { addMemory, listMemories, findMemories, changeMemory, deleteMemory, forgetMemory, MemoryError } from '../memory-store.js';

/** A refused request as its status and body. */
function refusal(res, e) {
  if (!(e instanceof MemoryError)) throw e;
  return res.status(e.status).json({ error: e.message, code: e.code, ...(e.fields ? { fields: e.fields } : {}) });
}

/** An integer of a query string, or undefined when absent; MemoryError when not one. */
const queryInt = (query, key) => {
  if (query[key] === undefined) return undefined;
  const n = Number(query[key]);
  if (typeof query[key] !== 'string' || !/^\d+$/.test(query[key])) throw new MemoryError('invalid', `Invalid ${key}`, { fields: { [key]: 'invalid' } });
  return n;
};
/** A string of a query string, or undefined when absent. */
const queryText = (query, key) => {
  if (query[key] === undefined) return undefined;
  if (typeof query[key] !== 'string') throw new MemoryError('invalid', `Invalid ${key}`, { fields: { [key]: 'invalid' } });
  return query[key];
};

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, now, makeId, actorOf }} deps
 */
export function installMemories(app, { db, now, makeId, actorOf }) {
  const who = (req) => ({ actor: actorOf(req) });
  const deps = { makeId };
  const run = (fn) => (req, res) => {
    res.locals.journaled = true;
    try {
      fn(req, res);
    } catch (e) {
      refusal(res, e);
    }
  };

  app.get('/api/memories', run((req, res) => {
    const filters = { kind: queryText(req.query, 'kind'), project_id: queryText(req.query, 'project_id'), limit: queryInt(req.query, 'limit') };
    const q = queryText(req.query, 'q');
    if (q === undefined) return res.json(listMemories(db, { ...filters, limit: filters.limit ?? undefined, before: queryInt(req.query, 'before'), before_id: queryText(req.query, 'before_id') }));
    // The page searches as the owner types (review M6): the last word may be half typed, and only a
    // search said is counted (index.js, the say route's memories), not each letter typed here.
    return res.json(findMemories(db, q, { ...filters, partial: true }));
  }));
  app.post('/api/memories', run((req, res) => res.json(addMemory(db, now(), req.body ?? {}, who(req), deps))));
  app.patch('/api/memories/:id', run((req, res) => res.json(changeMemory(db, now(), req.params.id, req.body ?? {}, who(req), deps))));
  app.delete('/api/memories/:id', run((req, res) => {
    const forget = req.query.forget === '1';
    res.json({ ok: true, ...(forget ? forgetMemory : deleteMemory)(db, now(), req.params.id, who(req), deps) });
  }));
}
