// HTTP routes of the capture inbox (docs/API.md §2) and the loop that retries what the model
// could not interpret yet, which also forgets answered questions after a week. Captured text is
// never written to the log.
import { readToday, readObligations, checkFreedom, explainRecommendation, readBriefing, readDayClear, readEasy } from '../today.js';
import { readEnergy, setEnergy } from '../energy-store.js';
import { readOpenLoops } from '../loops-store.js';
import { chatJson } from '../llm.js';
import { extractionPrompt, EXTRACT_SCHEMA } from '../extract.js';
import { normalizeTask, normalizeContext, insertTask } from '../tasks.js';
import { schemaVersion } from '../migrate.js';
import { captureOptions } from '../config.js';
import { oneAtATime } from '../one-at-a-time.js';
import {
  parseCaptureRequest, createCapture, getCapture, listCaptures, deleteCapture, recoverInterrupted,
  processCapture, processDue, captureReply, applyItem, updateItem, pruneCommands, keepAsProject, MODEL_DOWN, MAX_WAIT_MS,
} from '../capture.js';
import { say } from '../say.js';
import { matchIntent, resolveIntent } from '../intents.js';
import { readUpkeep, markDone, upkeepCounts } from '../upkeep-store.js';
import { memorySaid } from '../memory.js';
import { clearPending } from '../said-context.js';
import { isLocalAddress } from '../url.js';
import { planStatus, getKv } from '../plan-store.js';
import { nudgeStatus } from '../nudge-store.js';
import { readProfile } from '../profile.js';
import { quoted, clockOf } from '../journal.js';
import { actOn, eventsNotHeld } from '../scheduler.js';
import { withNotPlanned } from '../projects-store.js';
import { learningStatus } from '../learning-store.js';
import { placesStatus } from '../places-store.js';
import { signalsStatus } from '../signals-read.js';
import { backupStatus } from '../backup.js';

const CODES = { 400: 'invalid_request', 404: 'not_found', 409: 'conflict' };
const PATHS = ['/api/capture', '/api/captures', '/api/capture-items', '/api/say'];
/** Resolves after `ms`, held to 0 to MAX_WAIT_MS whatever is asked: a request never keeps a timer longer. */
export const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms < MAX_WAIT_MS ? Math.max(ms, 0) : MAX_WAIT_MS); });
const notFound = () => Object.assign(new Error('Capture not found'), { status: 404 });

/**
 * What the log says of captures the model did not sort, through `warn(line)`: a model out of service
 * once per outage, by its reason (a different reason once more), and once when it answers again;
 * any other reason (an answer that cannot be read, a capture that could not be saved) each time, by
 * the capture's id. Never the error's name or message, never the words.
 * → { failed(id, reason), answered() }
 */
export function captureLog(warn) {
  let down = null;
  return {
    failed(id, reason) {
      if (!MODEL_DOWN.has(reason)) return warn(`capture ${id} not sorted: ${reason}`);
      if (reason !== down) warn(`captures wait: ${reason}; they are kept and tried later`);
      down = reason;
    },
    answered() {
      if (down) warn('captures: the model answers');
      down = null;
    },
  };
}

/** The line of a capture sorted into tasks: "3 tasks from what you said at 14:05: ‘A’, ‘B’, ‘C’". */
export function sortedSummary(db, capture) {
  const titles = db.prepare("SELECT title FROM capture_items WHERE capture_id = ? AND status = 'applied' AND entity_type = 'task' ORDER BY position").all(capture.id).map((r) => quoted(r.title));
  return `${titles.length === 1 ? '1 task' : `${titles.length} tasks`} from what you said at ${clockOf(capture.created_at)}: ${titles.join(', ')}`;
}

/** The task a capture made, when it made exactly one: the entity of its line. */
function onlyTask(db, captureId) {
  const made = db.prepare("SELECT entity_id FROM capture_items WHERE capture_id = ? AND status = 'applied' AND entity_type = 'task'").all(captureId);
  return made.length === 1 ? { type: 'task', id: made[0].entity_id } : undefined;
}

/** What a voice client says when a capture is refused. */
function spokenRefusal(fields) {
  if (fields.text === 'required') return "I didn't catch anything to save.";
  if (fields.text === 'too_long') return 'That was too long to save in one go.';
  return "I couldn't save that.";
}

/** Answer an expected failure (one with a `status`) in the shape of docs/API.md §1.2. */
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (!e.status) throw e;
    res.status(e.status).json({ error: e.message, code: CODES[e.status], fields: e.fields, current: e.current, spoken: e.spoken });
  }
};

/**
 * @param app  Express app (auth middleware already installed)
 * @param {{ db, uid, getSettings, aiSettings, localNow, replan, emit, env, acting, startDay, voice }} deps   replan(reason) → the stored schedule;
 *   voice = { reset, take, undo }: the commands of P6 said aloud (say.js deps);
 *   emit(type) tells listeners (here: 'capture.processed' when the background work changed the inbox);
 *   acting(req, res, meta, fn) → { value, journal, link(schedule) } (one act of the request, index.js)
 * Reads env.CAPTURE_TICK_MS, env.CAPTURE_RETRY_BASE_MS and env.CAPTURE_LLM_TIMEOUT_MS (see captureOptions).
 * The planning time zone must already be applied: the first pass runs at once.
 */
export function installCapture(app, { db, uid, getSettings, aiSettings, localNow, replan, emit, env, startDay, acting, voice }) {
  const { tickMs, retryBaseMs, timeoutMs } = captureOptions(env);
  // CAPTURE_GATES: for a test only (the twin of the one-at-a-time test); unset, one gate.
  const gates = Math.max(1, Number.parseInt(env.CAPTURE_GATES, 10) || 1);
  const ai = { last_ok_at: null, last_latency_ms: null };
  const log = captureLog((line) => console.warn(line));

  /** capture id → link(schedule) of its line, until its replan has run. */
  const sorted = new Map();
  // The kind of activity is copied by name; a captured task never gets travel minutes.
  const createTask = (fields) => insertTask(db, { ...normalizeTask(fields), ...normalizeContext(fields) }, { id: uid(), now: Date.now() });
  const processDeps = {
    async extract(text, ctx) {
      const { ollamaBase: base, ollamaModel: model } = aiSettings();
      const started = Date.now();
      const parsed = await chatJson({
        base, model, system: extractionPrompt(ctx), messages: [{ role: 'user', content: text }], format: EXTRACT_SCHEMA, timeoutMs,
      });
      ai.last_ok_at = Date.now();
      ai.last_latency_ms = ai.last_ok_at - started;
      log.answered();
      return parsed;
    },
    // "Tomorrow" means the day after the words were said, in the planning time zone.
    context: (capture) => ({ ...localNow(capture.created_at), projects: db.prepare('SELECT id, name FROM projects ORDER BY created_at').all() }),
    settings: getSettings,
    createTask,
    // The plan a sorted thought's replan stores is linked to its line (scheduler.js actOn).
    replan: (id) => {
      const link = sorted.get(id);
      sorted.delete(id);
      const schedule = replan('capture.processed');
      link?.(schedule);
    },
    // The stored reason only: messages can quote the model's answer, which can quote the text.
    onFailure: (id, e, reason) => log.failed(id, reason),
    // The inbox changed after (or without) an HTTP reply: clients learn it from the revision.
    onChange: () => emit('capture.processed'),
    makeId: uid,
    now: Date.now,
    retryBaseMs,
    // Tasks made from what was said are Flow's own act (autonomy.js capture.create_task), linked to the
    // words. With the setting off nothing is made: the items are stored, outside any act.
    act: (capture, write) => {
      if (!getSettings().capture.autoCreateTasks) return db.transaction(write)();
      const acted = actOn(db, {
        actor: 'system', verb: 'capture.sort', policy: 'capture.create_task', captureId: capture.id,
        summary: () => sortedSummary(db, capture), entity: () => onlyTask(db, capture.id),
      }, write, { makeId: uid, now: Date.now });
      if (acted.journal) sorted.set(capture.id, acted.link);
      return acted.value;
    },
  };

  // The model is asked about one thought at a time, however many arrive together: every request's
  // thought and the tick's pass go through one gate, with at most five waiting. (`gates` widens it,
  // for the test that shows the gate is what holds the model to one request.)
  const WAITING_MAX = 5;
  const gate = Array.from({ length: gates }, () => oneAtATime(WAITING_MAX));
  let turn = 0;
  const nextGate = () => gate[turn++ % gates];

  /**
   * Interpret now, waiting up to `waitMs`; the work goes on in the background after that. With five
   * already waiting, the thought is not taken: it stays pending, unchanged, and the tick sorts it,
   * oldest first, as it does a thought left by a restart.
   */
  const interpret = async (id, waitMs) => {
    const work = nextGate().offer(() => processCapture(db, id, processDeps));
    if (work === false) return;
    const ended = work.catch(() => {});
    if (waitMs) await Promise.race([ended, delay(waitMs)]);
  };

  // A restart may have interrupted interpretation: those captures go back in the queue.
  recoverInterrupted(db, Date.now());
  // The tick's pass waits its turn at the gate, and is offered only when nothing is waiting there.
  const tick = () => {
    if (gate[0].waiting() > 0) return Promise.resolve();
    return gate[0].offer(async () => {
      pruneCommands(db, Date.now());
      await processDue(db, processDeps);
    });
  };
  setInterval(() => tick().catch(() => {}), tickMs).unref();
  tick().catch(() => {});

  app.post('/api/capture', handle(async (req, res) => {
    let request;
    try {
      request = parseCaptureRequest(req.body, req.headers['idempotency-key']);
    } catch (e) {
      throw Object.assign(e, { spoken: spokenRefusal(e.fields) });
    }
    // Phase 9: "remember that …" is the owner's command on every path; say() keeps it, with say's reply.
    if (memorySaid(request.text, { source: request.source })?.text) return answerSaid(req, res);
    // Phase 10: so is a chore said done (never from shared text).
    if (request.source !== 'share' && resolveIntent(db, matchIntent(request.text), request.text, Date.now()) === 'upkeep_done') return answerSaid(req, res);
    const tokenId = req.principal?.kind === 'token' ? req.principal.id : null;
    const { capture, duplicate } = createCapture(db, { ...request, tokenId }, { makeId: uid, now: Date.now() });
    // A thought is no answer: a question Flow asked is answered by nothing after it (review M10).
    clearPending(db);
    if (duplicate) return res.status(200).json(captureReply(db, capture.id, { duplicate: true }));
    // The row is committed: from here the text cannot be lost, whatever the model does.
    await interpret(capture.id, request.waitMs);
    res.status(201).json(captureReply(db, capture.id));
  }));

  // Anything said to Flow: a known command is answered, anything else is captured as above.
  // "Good morning" starts the day (recorded, and replanned as POST /api/day/start does).
  // The questions of P5 are read from today.js, with the planner's deps; they write nothing.
  const planDeps = { getSettings, makeId: uid };
  const sayDeps = {
    makeId: uid, now: Date.now, interpret, startDay, ...voice,
    today: (now) => readToday(db, now, planDeps),
    obligations: (now) => readObligations(db, now, planDeps),
    check: (now, query) => checkFreedom(db, now, planDeps, query),
    explain: (now) => explainRecommendation(db, now, planDeps),
    briefing: (now, kind) => readBriefing(db, now, planDeps, kind, { remember: true }),
    dayClear: (now) => readDayClear(db, now, planDeps),
    loops: (now) => readOpenLoops(db, now, planDeps),
    // Phase 10: chores said done (a time not after the one stored is left), and what needs doing at home.
    upkeepDone: (now, ids, options, who) => markDone(db, now, ids, { ...options, older: 'skip' }, who, { makeId: uid }),
    upkeep: (now) => readUpkeep(db, now),
    // Phase 10: how the day feels, and something easy.
    energy: (now) => readEnergy(db, now),
    setEnergy: (now, level, who) => setEnergy(db, now, level, who, { makeId: uid }),
    easy: (now) => readEasy(db, now, planDeps),
  };
  /** A sentence answered by say(): its reply, and the revision counted from after its command row. */
  async function answerSaid(req, res) {
    let result;
    try {
      result = await say(db, req.body, req.headers['idempotency-key'], req.principal, sayDeps);
    } catch (e) {
      throw e.status === 400 ? Object.assign(e, { spoken: spokenRefusal(e.fields) }) : e;
    }
    // A command row alone is no change clients need to learn of (see say.js): the revision counts
    // only what was written after it.
    if (result.changesFrom !== undefined) res.locals.revisionChangesFrom = result.changesFrom;
    res.status(result.status).json(result.body);
  }
  app.post('/api/say', handle(answerSaid));

  app.get('/api/captures', (req, res) => {
    const n = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(n) ? Math.min(200, Math.max(1, n)) : 50;
    const status = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
    // ?kind=command lists the questions Flow answered; the inbox lists thoughts.
    const kind = req.query.kind === 'command' ? 'command' : 'capture';
    res.json(listCaptures(db, { limit, status, kind }));
  });

  app.get('/api/captures/:id', handle((req, res) => {
    const capture = getCapture(db, req.params.id);
    if (!capture) throw notFound();
    res.json(capture);
  }));

  app.post('/api/captures/:id/retry', handle(async (req, res) => {
    const capture = getCapture(db, req.params.id);
    if (!capture) throw notFound();
    if (capture.status === 'processed') {
      throw Object.assign(new Error('This capture was already sorted'), { status: 409, current: capture });
    }
    const waitMs = req.body?.wait_ms ?? 6000;
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS) {
      throw Object.assign(new Error(`wait_ms must be a whole number from 0 to ${MAX_WAIT_MS}`), { status: 400, fields: { wait_ms: 'invalid' } });
    }
    db.prepare('UPDATE captures SET next_attempt_at = ? WHERE id = ?').run(Date.now(), capture.id);
    await interpret(capture.id, waitMs);
    res.json(captureReply(db, capture.id));
  }));

  app.delete('/api/captures/:id', handle((req, res) => {
    if (!deleteCapture(db, req.params.id)) throw notFound();
    res.json({ ok: true });
  }));

  app.post('/api/capture-items/:id/apply', handle((req, res) => {
    // 8a: `as: 'project'` keeps an idea, a note or a question as a project idea: one act, no replan.
    const as = req.body?.as;
    if (as !== undefined) {
      if (as !== 'project') throw Object.assign(new Error('Invalid as'), { status: 400, fields: { as: 'invalid' } });
      let acted;
      const { item, project } = keepAsProject(db, req.params.id, {
        makeId: uid, now: Date.now(),
        act: (write) => {
          acted = acting(req, res, { verb: 'capture.apply', summary: (p) => `${quoted(p.name)} kept as a project idea`, entity: (p) => ({ type: 'project', id: p.id }) }, write);
          return acted.value;
        },
      });
      return res.json({ item, project, journal: acted.journal });
    }
    let schedule;
    let acted;
    const { item, task } = applyItem(db, req.params.id, req.body || {}, {
      createTask,
      replan: () => { schedule = acted.link(replan('task.changed')); },
      act: (title, write) => {
        acted = acting(req, res, { verb: 'capture.apply', summary: (t) => `${quoted(t.title)} added from the inbox`, entity: (t) => ({ type: 'task', id: t.id }) }, write);
        return acted.value;
      },
    });
    res.json({ item, task: withNotPlanned(db, task), schedule, journal: acted.journal });
  }));

  app.patch('/api/capture-items/:id', handle((req, res) => {
    const before = db.prepare('SELECT title FROM capture_items WHERE id = ?').get(req.params.id);
    const status = req.body?.status;
    const done = { dismissed: 'dismissed', open: 'back in the inbox', applied: 'linked' }[status] ?? 'changed';
    const { value, journal } = acting(req, res, {
      verb: 'capture.item', summary: () => `${quoted(before.title)} ${done}`, entity: { type: 'capture_item', id: req.params.id },
    }, () => updateItem(db, req.params.id, req.body));
    res.json({ ...value, journal });
  }));

  app.get('/api/status', (req, res) => {
    const queue = db.prepare(`SELECT COUNT(*) AS pending, MIN(created_at) AS oldest FROM captures WHERE status != 'processed'`).get();
    const failed = db.prepare(`SELECT last_error FROM captures WHERE status != 'processed' AND last_error IS NOT NULL
      ORDER BY next_attempt_at DESC LIMIT 1`).get();
    res.json({
      schema_version: schemaVersion(db),
      captures: { pending: queue.pending, oldest_pending_at: queue.oldest, last_error: failed?.last_error ?? null },
      // Whether the model's address is on the owner's own network (Phase 9: shown, never refused).
      ai: { ...ai, address_local: (({ ollamaBase: base }) => (base ? isLocalAddress(base) : null))(aiSettings()) },
      // Phase 9: how many are remembered, and the searches said and those that found nothing (never their
      // words), kept in kv across a restart (Phase 11, E4); absent, zero.
      memory: { count: db.prepare('SELECT COUNT(*) AS n FROM memories').get().n, searches: Number(getKv(db, 'memory_searches') ?? 0), misses: Number(getKv(db, 'memory_misses') ?? 0) },
      // How many events ahead, to the horizon, hold no time because the owner is not going (8a E2).
      plan: { ...planStatus(db), events_not_held: eventsNotHeld(db, Date.now(), getSettings()) },
      profile: (({ version, values }) => ({ version, day_shape: values.day_shape.value }))(readProfile(db)),
      nudges: nudgeStatus(db, Date.now(), { getSettings }),
      // Phase 10: how many are kept up at home, due (past its gap included) and past it; never a name.
      upkeep: upkeepCounts(db, Date.now()),
      // Phase 11: whether Flow learns, and how many learned margins are in force; never a name or a number learned.
      learning: learningStatus(db),
      // Phase 12a: whether Flow keeps where events are, and how many ways there it remembers; never a place.
      places: placesStatus(db),
      // Phase 12b: how many readings are believed and how many are not; never a key or a value.
      signals: signalsStatus(db, Date.now()),
      // Phase 14: the database's size and its daily copy: numbers and a boolean, never a path or a name.
      database: {
        bytes: db.pragma('page_count', { simple: true }) * db.pragma('page_size', { simple: true }),
        backup: (({ last_at, ok, kept, failing_since }) => ({ last_at, ok, kept, failing_since }))(backupStatus(db)),
      },
    });
  });

  // Errors that reach here (a body that is not valid JSON, or something unexpected) are answered
  // without repeating the request: body-parser's messages quote the body.
  app.use(PATHS, (err, req, res, _next) => {
    console.warn('capture request failed:', err.name);
    const status = err.status ?? 500;
    const readable = status < 500;
    // A voice client always has something truthful to say; nothing here claims the words were kept.
    const spoken = req.originalUrl.startsWith('/api/say') ? (readable ? "I couldn't understand that request." : 'Something went wrong in Flow.') : undefined;
    res.status(status).json({ error: readable ? 'The request could not be read' : 'Something went wrong', code: readable ? 'invalid_request' : 'internal', spoken });
  });
}
