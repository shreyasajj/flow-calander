// Nudges over HTTP (docs/API.md §4e, §4f): Flow's list, what waits, an answer, quiet, read and clear,
// and the channel outside Flow (its token, its state). Each route is a thin call into nudge-store.js or
// nudge-channels.js. Reading writes nothing (no GET makes or says a nudge: that is the tick's). An
// answer and quiet are journaled (an act's line, or one audit line); read and clear are bookkeeping.
// Full sign-in, except one form of one route: a `notify` token may post `{ action }` to
// POST /api/nudges/answer for a nudge Flow sent through Home Assistant, and is answered in three fields.
import { listNudges, pendingNudges, answerNudge, setQuiet, markRead, clearList, reportAlarms, NudgeError, VERBS } from '../nudge-store.js';
import { channelView, setChannelToken, sentThrough, ChannelError, relaySeen, sendTest, listDevices, TEST_ACTION } from '../nudge-channels.js';
import { SessionError } from '../focus-sessions.js';

const STATUS = { invalid: 400, not_found: 404, not_offered: 409 };
const FOCUS_STATUS = { not_found: 404, invalid: 400 };

/** A refused call as its status and body (API.md §1.2): { error, code, fields? }. */
function refusal(res, e) {
  if (e instanceof NudgeError) {
    const code = e.code === 'invalid' ? 'invalid_request' : e.code;
    return res.status(STATUS[e.code]).json({ error: e.message, code, ...(e.fields ? { fields: e.fields } : {}) });
  }
  // The focus service refused the act (a task that is done, a session that cannot start): nothing was answered.
  if (!(e instanceof SessionError)) throw e;
  return res.status(FOCUS_STATUS[e.code] ?? 409).json({ error: e.message, code: e.code, ...(e.fields ? { fields: e.fields } : {}) });
}
const invalid = (res, fields) => res.status(400).json({ error: `Invalid ${Object.keys(fields)[0]}`, code: 'invalid_request', fields });

/** A whole number in [min, max] from a query string, the default when absent, or undefined when not one. */
function queryInt(value, { min, max, absent }) {
  if (value === undefined) return absent;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined;
  const n = Number(value);
  return n >= min && n <= max ? n : undefined;
}

/** `FLOW_START_n1` (a Home Assistant action) → { verb, id }, or null. */
export function actionOf(action) {
  if (typeof action !== 'string') return null;
  const verb = VERBS.find((v) => action.startsWith(`FLOW_${v.toUpperCase()}_`));
  const id = verb && action.slice(`FLOW_${verb.toUpperCase()}_`.length);
  return id ? { verb, id } : null;
}

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, deps, now, actorOf }} deps   deps = replan's deps + { emit }; now() → ms; actorOf(req) → the actor of the request
 */
export function installNudges(app, { db, deps, now, actorOf }) {
  app.get('/api/nudges', (req, res) => {
    const limit = queryInt(req.query.limit, { min: 1, max: 100, absent: 50 });
    if (limit === undefined) return invalid(res, { limit: 'invalid' });
    const before = queryInt(req.query.before, { min: 0, max: Number.MAX_SAFE_INTEGER, absent: null });
    if (before === undefined) return invalid(res, { before: 'invalid' });
    return res.json(listNudges(db, now(), { limit, before }));
  });

  app.get('/api/nudges/pending', (req, res) => res.json(pendingNudges(db, now(), deps)));

  app.post('/api/nudges/answer', (req, res) => {
    res.locals.journaled = true;
    const body = req.body ?? {};
    // The test's one button, from whoever relays it (a notify token, a session, or a server with no
    // sign-in at all): the relay works, and buttons are attached from now on (D26).
    if (body.action === TEST_ACTION && Object.keys(body).length === 1) return res.json({ ok: true, already: relaySeen(db, now()), said: 'Flow heard that.' });
    if (req.principal?.kind === 'token') return relayed(req, res, body);
    let answer = { id: body.id, verb: body.verb, via: body.via ?? 'page' };
    if (body.action !== undefined) {
      const parsed = actionOf(body.action);
      if (!parsed) return invalid(res, { action: 'invalid' });
      answer = { ...parsed, via: 'home_assistant' };
    }
    try {
      return res.json(answerNudge(db, now(), deps, { ...answer, actor: actorOf(req) }));
    } catch (e) {
      return refusal(res, e);
    }
  });

  /**
   * A button pressed on the phone, relayed by Home Assistant with a notify token (D23): `{ action }`
   * and nothing else, for a nudge Flow sent through Home Assistant (any other is not found: a token
   * answers only what was sent through it), answered as the page's answer is (the same act, journaled,
   * undoable, idempotent) and replied to in three fields; nothing is read back.
   */
  function relayed(req, res, body) {
    const others = Object.keys(body).filter((k) => k !== 'action');
    if (others.length) return invalid(res, Object.fromEntries(others.map((k) => [k, 'not_allowed'])));
    const parsed = actionOf(body.action);
    if (!parsed) return invalid(res, { action: 'invalid' });
    if (!sentThrough(db, parsed.id)) return res.status(404).json({ error: 'Nudge not found', code: 'not_found' });
    try {
      // Its reply goes back to Home Assistant: it names no task, whatever titles says (review L1).
      const { ok, already, said } = answerNudge(db, now(), deps, { ...parsed, via: 'home_assistant', actor: actorOf(req), named: false });
      return res.json({ ok, already, said });
    } catch (e) {
      return refusal(res, e);
    }
  }

  // The channel outside Flow, for the Settings fold: one read, no secret in it.
  app.get('/api/nudges/channel', (req, res) => res.json(channelView(db, now(), deps)));

  // A test notification, and the phones Home Assistant can notify: requests to the address stored and
  // nowhere else; nothing of the owner's changes, so no line and no revision.
  app.post('/api/nudges/test', async (req, res) => {
    res.locals.revisionChangesFrom = Infinity;
    res.json(await sendTest(db, now(), deps));
  });
  app.post('/api/nudges/channel/devices', async (req, res) => {
    res.locals.revisionChangesFrom = Infinity;
    res.json(await listDevices(db, deps));
  });

  // Home Assistant's long-lived token: kept in a row of its own, never returned, never logged, and its
  // audit line names no value (journal.js AUDITED).
  app.put('/api/nudges/channel-token', (req, res) => {
    const body = req.body ?? {};
    const others = Object.keys(body).filter((k) => k !== 'token');
    if (others.length) return invalid(res, Object.fromEntries(others.map((k) => [k, 'unknown'])));
    try {
      return res.json(setChannelToken(db, now(), body.token));
    } catch (e) {
      if (!(e instanceof ChannelError)) throw e;
      return res.status(400).json({ error: 'Invalid token', code: 'invalid_request', fields: e.fields });
    }
  });

  app.post('/api/nudges/quiet', (req, res) => {
    res.locals.journaled = true;
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body)) return invalid(res, { request: 'invalid' });
    const unknown = Object.keys(body).filter((k) => !['minutes', 'until', 'off'].includes(k));
    if (unknown.length) return invalid(res, Object.fromEntries(unknown.map((k) => [k, 'unknown'])));
    try {
      const { quiet_until, said, journal } = setQuiet(db, now(), deps, body, { actor: actorOf(req) });
      return res.json({ quiet_until, said, journal });
    } catch (e) {
      return refusal(res, e);
    }
  });

  // A phone says which alarms it holds (7b E8): bookkeeping, no journal line, and neither the revision
  // nor waiting moves (a report is not news to any page). The count of changed rows starts past anything.
  app.post('/api/nudges/alarms', (req, res) => {
    res.locals.revisionChangesFrom = Infinity;
    const body = req.body ?? {};
    try {
      return res.json(reportAlarms(db, now(), { device: body.device, ids: body.ids }));
    } catch (e) {
      return refusal(res, e);
    }
  });

  app.post('/api/nudges/read', (req, res) => {
    markRead(db, now());
    res.json({ ok: true });
  });

  app.delete('/api/nudges', (req, res) => {
    clearList(db, now());
    res.json({ ok: true });
  });
}
