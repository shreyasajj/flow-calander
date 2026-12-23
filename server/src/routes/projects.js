// Projects and the notes left on them over HTTP (docs/API.md; 8a Tasks 4, 5). Full sign-in only: no
// token scope reaches these routes (routes.js); a spoken checkpoint goes through POST /api/say. Every
// write is one act of the journal (projects-store.js).
import {
  listProjects, createProject, changeProject, deleteProject, ProjectError,
  addCheckpoint, changeCheckpoint, removeCheckpoint, listCheckpoints, readResume,
} from '../projects-store.js';

const STATUS = { invalid_request: 400, needs_subject: 400, not_found: 404, over_limit: 409, id_taken: 409 };

/** A refused request as its status and body. */
function refusal(res, e) {
  if (!(e instanceof ProjectError)) throw e;
  if (e.code === 'over_limit') return res.status(409).json(e.answer);
  return res.status(STATUS[e.code]).json({ error: e.message, code: e.code, ...(e.fields ? { fields: e.fields } : {}) });
}

/** One optional id of a query string, or ProjectError. */
const queryId = (query, key) => {
  const value = query[key];
  if (value !== undefined && (typeof value !== 'string' || !value)) throw new ProjectError('invalid_request', `Invalid ${key}`, { fields: { [key]: 'invalid' } });
  return value;
};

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

  app.get('/api/checkpoints', run((req, res) => {
    const projectId = queryId(req.query, 'project_id');
    const taskId = queryId(req.query, 'task_id');
    if ((projectId === undefined) === (taskId === undefined)) throw new ProjectError('invalid_request', 'Name a project_id or a task_id', { fields: { project_id: 'invalid' } });
    const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ProjectError('invalid_request', 'Invalid limit', { fields: { limit: 'invalid' } });
    res.json({ checkpoints: listCheckpoints(db, { project_id: projectId, task_id: taskId, limit }) });
  }));
  app.post('/api/checkpoints', run((req, res) => {
    const { checkpoint, journal, repeated } = addCheckpoint(db, now(), deps, req.body, who(req));
    res.status(repeated ? 200 : 201).json({ ...checkpoint, journal, ...(repeated ? { repeated } : {}) });
  }));
  app.patch('/api/checkpoints/:id', run((req, res) => {
    const { checkpoint, journal } = changeCheckpoint(db, now(), deps, req.params.id, req.body, who(req));
    res.json({ ...checkpoint, journal });
  }));
  app.delete('/api/checkpoints/:id', run((req, res) => res.json({ ok: true, ...removeCheckpoint(db, now(), deps, req.params.id, who(req)) })));
  app.get('/api/resume', run((req, res) => {
    const taskId = queryId(req.query, 'task_id');
    const projectId = queryId(req.query, 'project_id');
    if ((projectId === undefined) === (taskId === undefined)) throw new ProjectError('invalid_request', 'Name a task_id or a project_id', { fields: { task_id: 'invalid' } });
    res.json({ resume: readResume(db, now(), { taskId, projectId }) });
  }));
}
