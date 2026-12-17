// Focus sessions over HTTP (docs/API.md §4d): start, the owner's steps, and another half hour. Full
// sign-in only: no token scope reaches these routes (the spoken door is POST /api/say). Every reply
// carries `journal` and `schedule`; every route is journaled (no audit line).
import { startSession, changeSession, extendSession, SessionError } from '../focus-sessions.js';
import { readResume } from '../projects-store.js';

const STEPS = ['pause', 'resume', 'interrupt', 'stop', 'complete', 'abandon'];
const STATUS = { no_session: 409, invalid_transition: 409, not_current: 409, task_closed: 409, not_found: 404, nothing_to_start: 400, invalid: 400 };

/** A refused call as its status and body: { error, code, state?, current?, fields? } */
function refusal(res, e) {
  if (!(e instanceof SessionError)) throw e;
  const { code, state, current, fields } = e;
  return res.status(STATUS[code]).json({ error: e.message, code, ...(state ? { state } : {}), ...(current ? { current } : {}), ...(fields ? { fields } : {}) });
}
/** An optional string, or SessionError naming the field. */
const optional = (body, key) => {
  const value = body[key];
  if (value !== undefined && value !== null && typeof value !== 'string') throw new SessionError('invalid', `Invalid ${key}`, { fields: { [key]: 'invalid' } });
  return value ?? undefined;
};
const optionalNumber = (body, key) => {
  const value = body[key];
  if (value !== undefined && value !== null && !Number.isInteger(value)) throw new SessionError('invalid', `Invalid ${key}`, { fields: { [key]: 'invalid' } });
  return value ?? undefined;
};

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, deps, now, actorOf }} deps   deps = replan's deps; now() → ms; actorOf(req) → the actor of the request
 */
export function installFocus(app, { db, deps, now, actorOf }) {
  app.post('/api/focus/start', (req, res) => {
    res.locals.journaled = true;
    const body = req.body ?? {};
    try {
      const out = startSession(db, now(), deps, {
        taskId: optional(body, 'task_id'), minutes: optionalNumber(body, 'minutes'), since: optional(body, 'since'), force: body.force ?? false, actor: actorOf(req),
      });
      // 8a: where the started task was left, or null (two indexed reads).
      res.status(out.already_running ? 200 : 201).json({ ...out, resume: readResume(db, now(), { taskId: out.session.task_id }) });
    } catch (e) {
      refusal(res, e);
    }
  });
  for (const verb of STEPS) {
    app.post(`/api/focus/${verb}`, (req, res) => {
      res.locals.journaled = true;
      try {
        res.json(changeSession(db, now(), deps, verb, { sessionId: optional(req.body ?? {}, 'session_id'), actor: actorOf(req) }));
      } catch (e) {
        refusal(res, e);
      }
    });
  }
  app.post('/api/focus/extend', (req, res) => {
    res.locals.journaled = true;
    const body = req.body ?? {};
    try {
      res.json(extendSession(db, now(), deps, {
        minutes: optionalNumber(body, 'minutes'), force: body.force ?? false, sessionId: optional(body, 'session_id'), until: optionalNumber(body, 'until'), actor: actorOf(req),
      }));
    } catch (e) {
      refusal(res, e);
    }
  });
}
