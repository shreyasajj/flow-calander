// What is kept up at home, over HTTP (docs/superpowers/plans/2026-12-18-phase-10.md, Task 3). Full
// sign-in only: no token scope reaches these routes (auth.js ALLOWED); a chore said through a `say` or
// `capture` token goes through POST /api/say or /api/capture. Every write is one act of the journal
// (upkeep-store.js) and none plans.
import { listUpkeep, addItems, changeItem, deleteItem, markDone, UpkeepError } from '../upkeep-store.js';

/** A refused request as its status and body. */
function refusal(res, e) {
  if (!(e instanceof UpkeepError)) throw e;
  return res.status(e.status).json({ error: e.message, code: e.code, ...(e.fields ? { fields: e.fields } : {}) });
}

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, now, makeId, actorOf }} deps
 */
export function installUpkeep(app, { db, now, makeId, actorOf }) {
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

  app.get('/api/upkeep', run((req, res) => res.json(listUpkeep(db, now()))));
  app.post('/api/upkeep', run((req, res) => res.status(201).json(addItems(db, now(), req.body ?? {}, who(req), deps))));
  app.patch('/api/upkeep/:id', run((req, res) => res.json(changeItem(db, now(), req.params.id, req.body ?? {}, who(req), deps))));
  app.delete('/api/upkeep/:id', run((req, res) => res.json({ ok: true, ...deleteItem(db, now(), req.params.id, who(req), deps) })));
  app.post('/api/upkeep/:id/done', run((req, res) => {
    const { items: [item], today, journal, already } = markDone(db, now(), [req.params.id], { at: req.body?.at ?? undefined }, who(req), deps);
    res.json({ item, today, journal, ...(already ? { already: true } : {}) });
  }));
}
