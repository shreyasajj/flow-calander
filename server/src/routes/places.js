// The ways there remembered, over HTTP (Phase 12a, Task 5). Full sign-in only: no token scope reaches
// these routes (auth.js). A place's text is never in a path: the key travels in the body.
import { listPlaces, setPlace, clearPlaces, PlaceError } from '../places-store.js';

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, now, planDeps, actorOf }} deps
 */
export function installPlaces(app, { db, now, planDeps, actorOf }) {
  const refused = (res, e) => {
    if (!(e instanceof PlaceError)) throw e;
    res.status(e.status).json({ error: e.message, code: e.code, ...(e.fields ? { fields: e.fields } : {}) });
  };
  app.get('/api/places', (req, res) => res.json(listPlaces(db, now())));
  app.put('/api/places', (req, res) => {
    res.locals.journaled = true;
    try {
      res.json(setPlace(db, now(), planDeps, req.body ?? {}, { actor: actorOf(req) }));
    } catch (e) {
      refused(res, e);
    }
  });
  app.post('/api/places/clear', (req, res) => {
    res.locals.journaled = true;
    try {
      res.json(clearPlaces(db, now(), planDeps, req.body ?? {}, { actor: actorOf(req) }));
    } catch (e) {
      refused(res, e);
    }
  });
}
