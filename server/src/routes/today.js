// Today, the obligations, "could I take this time off?" and why, over HTTP: read from the stored plan and
// its input at the moment of the request. Reading writes nothing; the check plans in memory and
// stores nothing; taking the time it found is one act. Full sign-in only: no token scope reaches these routes (the spoken door is POST
// /api/say).
import { readToday, readObligations, checkFreedom, CheckError, explainRecommendation, explainBlock, explainIssue, readBriefing } from '../today.js';
import { KINDS as BRIEFINGS } from '../briefing.js';
import { coachingOf, explainNudge } from '../nudge-store.js';
import { currentSession, endedSession } from '../focus-sessions.js';
import { readResume } from '../projects-store.js';

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, deps, now, take, actorOf }} deps   deps = { getSettings(), makeId() } (as planInput); now() → ms;
 *   take(query, { actor }) → { status, body } (time-off.js takeTime); actorOf(req) → the actor of the request
 */
/**
 * What this server can do beyond reading, said with Today so a page knows without asking again:
 * take a change back (POST /api/journal/:id/undo), plan the rest of the day again (POST
 * /api/day/reset), take time off (POST /api/freedom/take), keep focus sessions (POST /api/focus/*)
 * and speak up (GET /api/nudges, POST /api/nudges/answer; `coaching` on Today), and say the day in
 * brief and in review when asked (GET /api/briefing, 7b), and keep projects in states with notes left
 * when stopping (GET /api/projects, /api/checkpoints, /api/resume, 8a), and ask what becomes of a
 * project's dated tasks when it is finished or dropped (`projects_dated`, PATCH /api/projects/:id `dated`), and keep what a task
 * waits on (`waiting`, Phase 8b: the four fields of a task, `waiting` and `not_planned.reason: 'waiting'`). `loops`: GET /api/open-loops (8b). A server without `can` has none of them.
 */
export const CAN = Object.freeze({ undo: true, reset: true, take: true, focus: true, nudges: true, brief: true, projects: true, projects_dated: true, waiting: true, loops: true, assistant: true, memory: true, upkeep: true, energy: true, learning: true, week: true, places: true, signals: true, export: true });

/**
 * GET /api/today: readToday, with the open session (`session`, or null), a session that lapsed in the
 * last hour with none started since (`session_ended`, or null), and `current.session_id` when what
 * covers now is the session's block. Reading writes nothing: the clock's due work is the tick's.
 * 8a: `session.resume`, where its task was left (absent when nothing was noted); `session_ended.noted`,
 * whether a note names that session.
 */
function todayWithSession(db, now, deps) {
  const today = readToday(db, now, deps);
  const open = currentSession(db, now);
  const resume = open ? readResume(db, now, { taskId: open.task_id }) : null;
  const session = open && resume ? { ...open, resume } : open;
  const current = today.current && session && today.current.kind === 'task' && today.current.id === session.task_id ? { ...today.current, session_id: session.id } : today.current;
  const ended = endedSession(db, now);
  const sessionEnded = ended ? { ...ended, noted: Boolean(db.prepare('SELECT 1 FROM checkpoints WHERE session_id = ?').get(ended.id)) } : null;
  return { ...today, current, session, session_ended: sessionEnded };
}

/** GET /api/explain?type=…&id=…: what each type reads, and what it is called when it is not found. */
const EXPLAIN = new Map([
  ['block', { name: 'Block', read: explainBlock }],
  ['nudge', { name: 'Nudge', read: (db, now, deps, id) => explainNudge(db, now, id) }],
  ['issue', { name: 'Issue', read: explainIssue }],
]);

export function installToday(app, { db, deps, now, take, actorOf }) {
  app.get('/api/today', (req, res) => {
    const at = now();
    res.json({ ...todayWithSession(db, at, deps), can: CAN, coaching: coachingOf(db, at) });
  });
  app.get('/api/obligations', (req, res) => res.json(readObligations(db, now(), deps)));
  // The day in brief (morning) or in review (evening): an answer, read when asked, never pushed (7b, N31).
  app.get('/api/briefing', (req, res) => {
    const { kind } = req.query;
    if (!BRIEFINGS.includes(kind)) return res.status(400).json({ error: 'Invalid kind', code: 'invalid_request', fields: { kind: 'invalid' } });
    return res.json(readBriefing(db, now(), deps, kind));
  });
  app.get('/api/freedom/check', (req, res) => {
    const { minutes, from, span } = req.query;
    try {
      res.json(checkFreedom(db, now(), deps, { minutes, from, span }));
    } catch (e) {
      if (!(e instanceof CheckError)) throw e;
      res.status(400).json({ error: e.message, code: 'invalid_request', fields: e.fields });
    }
  });
  // Take the time a check found: the same check, then one act (an ordinary "Time off" event).
  app.post('/api/freedom/take', (req, res) => {
    const { minutes, from, span, force } = req.body ?? {};
    res.locals.journaled = true;
    try {
      const { status, body } = take({ minutes, from, span, force }, { actor: actorOf(req) });
      res.status(status).json(body);
    } catch (e) {
      if (!(e instanceof CheckError)) throw e;
      res.status(400).json({ error: e.message, code: 'invalid_request', fields: e.fields });
    }
  });

  app.get('/api/explain', (req, res) => {
    const { type = 'recommendation', id } = req.query;
    const invalid = (fields) => res.status(400).json({ error: `Invalid ${Object.keys(fields)[0]}`, code: 'invalid_request', fields });
    if (type === 'recommendation') return res.json(explainRecommendation(db, now(), deps));
    const explain = EXPLAIN.get(type);
    if (!explain) return invalid({ type: 'invalid' });
    if (typeof id !== 'string' || !id) return invalid({ id: 'required' });
    const answer = explain.read(db, now(), deps, id);
    if (!answer) return res.status(404).json({ error: `${explain.name} not found`, code: 'not_found' });
    return res.json(answer);
  });
}
