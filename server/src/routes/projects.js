// Projects over HTTP (docs/API.md; 8a Task 4): the list with what each holds, a project made, changed,
// given a state (the limit on active projects asked first) and deleted. Full sign-in only: no token
// scope reaches these routes (routes.js). Every write is one act of the journal (projects-store.js).
import { listProjects, createProject, changeProject, deleteProject, ProjectError } from '../projects-store.js';

const STATUS = { invalid_request: 400, not_found: 404 };

/** A refused request as its status and body. */
function refusal(res, e) {
  if (!(e instanceof ProjectError)) throw e;
  if (e.code === 'over_limit') return res.status(409).json(e.answer);
  return res.status(STATUS[e.code]).json({ error: e.message, code: e.code, ...(e.fields ? { fields: e.fields } : {}) });
}

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, deps, now, actorOf }} deps   deps = replan's deps; now() → ms; actorOf(req) → the actor of the request
 */
export function installProjects(app, { db, deps, now, actorOf }) {
  const who = (req) => ({ actor: actorOf(req) });
  const run = (fn) => (req, res) => {
    res.locals.journaled = true;
    try {
      fn(req, res);
    } catch (e) {
      refusal(res, e);
    }
  };

  app.get('/api/projects', (req, res) => res.json(listProjects(db, now())));
  app.post('/api/projects', run((req, res) => {
    const { project, journal, schedule } = createProject(db, now(), deps, req.body, who(req));
    res.json({ ...project, journal, ...(schedule ? { schedule } : {}) });
  }));
  app.patch('/api/projects/:id', run((req, res) => {
    const { project, ...rest } = changeProject(db, now(), deps, req.params.id, req.body, who(req));
    res.json({ ...project, ...rest });
  }));
  app.delete('/api/projects/:id', run((req, res) => res.json({ ok: true, ...deleteProject(db, now(), deps, req.params.id, who(req)) })));
}
