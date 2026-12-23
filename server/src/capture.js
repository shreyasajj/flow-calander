// The capture inbox. Text is stored before it is interpreted, so nothing said is lost when the
// model is down, the server restarts or a request is retried.
//
// captures.status: pending (waiting for the model) → processing (claimed by one worker) →
// processed (items written). capture_items.kind: task | event | idea | note | question;
// capture_items.status: open | applied (linked to a task or event) | dismissed.
//
// Functions take the database connection as an argument; this module never imports ./db.js.
import { normalizeItems, summarize } from './extract.js';
import { readPlan, planStatus } from './plan-store.js';
import { sameProjectName, PROJECT_COLORS } from './projects.js';
import { NOTE_MAX, withNotPlanned } from './projects-store.js';

export const SOURCES = new Set(['app', 'voice', 'share', 'assist_fallback', 'offline', 'api', 'home_assistant']);
export const MAX_TEXT = 8000;
export const DUPLICATE_WINDOW_MS = 120_000;
/** How long an answered question ("what's next") is kept. */
export const COMMAND_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_KEY = 200;
const MEANINGLESS_KEYS = new Set(['none', 'null', 'undefined']);
export const MAX_WAIT_MS = 8000;
const MAX_ERROR = 300;
/** captured_at may be this far ahead of the server's clock (device clocks drift)… */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
/** …and at most this old (a device that was offline for a long time). */
const MAX_CAPTURE_AGE_MS = 365 * 24 * 60 * 60 * 1000;
const BACKOFF_STEPS = [1, 5, 15, 30];

/** After this many unusable answers the text is kept as a note instead of being retried again. */
const MAX_BAD_OUTPUTS = 3;
const MODEL_DOWN_WARNING = 'The AI model is unavailable; this will be sorted later.';

/**
 * What is stored as last_error (and shown by the inbox and /api/status): a short reason, never the
 * error's message, which can quote the model's answer and through it the captured text.
 */
export const FAILURES = {
  unreachable: 'model unreachable',
  timeout: 'model timed out',
  failed: 'model failed',
  unreadable: 'model answer unreadable',
  save: 'could not save',
};
/** The reasons that mean the model itself is out of service. */
export const MODEL_DOWN = new Set([FAILURES.unreachable, FAILURES.timeout, FAILURES.failed]);

/** The reason for an error thrown while asking the model. */
function modelFailure(e) {
  if (e.badOutput) return FAILURES.unreadable;
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return FAILURES.timeout;
  if (e.upstreamStatus) return FAILURES.failed;
  return FAILURES.unreachable;
}

const failure = (status, message) => Object.assign(new Error(message), { status });
const invalid = (message, fields) => Object.assign(new Error(message), { status: 400, fields });

/**
 * A key as sent, or undefined for none: missing, blank, or what a template renders for a missing
 * value ("None", "null", "undefined"). A key like that would be the same for every request.
 */
function presentKey(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return value;
  const key = value.trim();
  return key && !MEANINGLESS_KEYS.has(key.toLowerCase()) ? key : undefined;
}

/**
 * Validate a capture request. Returns { text, source, idempotencyKey, waitMs, capturedAt } or throws
 * Object.assign(new Error(message), { status: 400, fields: { <name>: 'required'|'too_long'|'invalid' } }).
 * capturedAt (from captured_at, epoch ms) is when the words were said on a device that could not
 * send them at once; null when not given.
 */
export function parseCaptureRequest(body, headerKey, now = Date.now()) {
  const b = body || {};
  const fields = {};
  const messages = [];
  const fail = (name, code, message) => { fields[name] = code; messages.push(message); };

  const text = typeof b.text === 'string' ? b.text.trim() : '';
  if (!text) fail('text', 'required', 'Text is required');
  else if (text.length > MAX_TEXT) fail('text', 'too_long', `Text is longer than ${MAX_TEXT} characters`);

  const source = b.source ?? 'api';
  if (!SOURCES.has(source)) fail('source', 'invalid', `Unknown source: ${[...SOURCES].join(', ')} are allowed`);

  const key = presentKey(headerKey) ?? presentKey(b.idempotency_key) ?? null;
  if (key !== null && typeof key !== 'string') fail('idempotency_key', 'invalid', 'The idempotency key must be text');
  else if (key !== null && key.length > MAX_KEY) fail('idempotency_key', 'too_long', `The idempotency key is longer than ${MAX_KEY} characters`);

  const waitMs = b.wait_ms ?? 0;
  if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS) {
    fail('wait_ms', 'invalid', `wait_ms must be a whole number from 0 to ${MAX_WAIT_MS}`);
  }

  const capturedAt = b.captured_at ?? null;
  if (capturedAt !== null && (!Number.isInteger(capturedAt) || capturedAt > now + MAX_CLOCK_SKEW_MS || capturedAt < now - MAX_CAPTURE_AGE_MS)) {
    fail('captured_at', 'invalid', 'captured_at must be a time in milliseconds, not in the future and at most a year ago');
  }

  if (messages.length) throw invalid(messages.join('; '), fields);
  return { text, source, idempotencyKey: key, waitMs, capturedAt };
}

/**
 * Store a capture, or find the one this request repeats. created_at is capturedAt when given (the
 * time the words were said), otherwise now. kind 'command' is a question Flow answered itself
 * (see say.js): stored already processed, so it is never interpreted. tokenId is the integration
 * token that sent it. A key repeats a capture only together with the same text: other words sent
 * with a key already used are stored as a new capture without the key, so they are never lost.
 * `fresh`: the same words just now are not a repeat (an answer to a question not answered yet: the
 * same words answered another question before it, say.js).
 * @returns {{ capture: object, duplicate: boolean }}
 */
export function createCapture(db, { text, source, idempotencyKey, capturedAt = null, kind = 'capture', tokenId = null, fresh = false }, { makeId, now }) {
  return db.transaction(() => {
    let key = idempotencyKey;
    const byKey = key && db.prepare('SELECT * FROM captures WHERE idempotency_key = ?').get(key);
    if (byKey?.text === text) return { capture: byKey, duplicate: true };
    if (byKey) key = null;
    // Saying the same thing twice in a row (a double tap, a client retry without a key) is one capture.
    // A command is compared by when the server received it (processed_at: the server's clock), not
    // by when the device says it was said.
    const repeat = db.prepare(`SELECT * FROM captures WHERE text = ? AND source = ? AND kind = ?
      AND (CASE WHEN kind = 'command' THEN processed_at ELSE created_at END) >= ?
      ORDER BY created_at DESC LIMIT 1`).get(text, source, kind, now - DUPLICATE_WINDOW_MS);
    if (repeat && !fresh) return { capture: repeat, duplicate: true };
    const id = makeId();
    const command = kind === 'command';
    db.prepare(`INSERT INTO captures (id, text, source, idempotency_key, status, attempts, bad_outputs, next_attempt_at, created_at,
      processed_at, kind, token_id) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)`)
      .run(id, text, source, key, command ? 'processed' : 'pending', now, capturedAt ?? now, command ? now : null, kind, tokenId);
    return { capture: db.prepare('SELECT * FROM captures WHERE id = ?').get(id), duplicate: false };
  })();
}

const ENTITY_TABLES = new Map([['task', 'tasks'], ['event', 'events'], ['project', 'projects'], ['memory', 'memories']]);

function itemView(db, row) {
  const table = ENTITY_TABLES.get(row.entity_type);
  return {
    id: row.id,
    position: row.position,
    kind: row.kind,
    title: row.title,
    detail: row.detail,
    fields: JSON.parse(row.fields),
    status: row.status,
    entity: table
      ? { type: row.entity_type, id: row.entity_id, exists: Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(row.entity_id)) }
      : null,
  };
}

function captureView(db, row) {
  const items = db.prepare('SELECT * FROM capture_items WHERE capture_id = ? ORDER BY position').all(row.id);
  return {
    id: row.id,
    text: row.text,
    source: row.source,
    status: row.status,
    attempts: row.attempts,
    last_error: row.last_error,
    created_at: row.created_at,
    processed_at: row.processed_at,
    items: items.map((i) => itemView(db, i)),
  };
}

/** One capture with its items (fields parsed, entity existence resolved), or null. */
export function getCapture(db, id) {
  const row = db.prepare('SELECT * FROM captures WHERE id = ?').get(id);
  return row ? captureView(db, row) : null;
}

/** An existing item in the shape the API shows. */
function getItem(db, id) {
  return itemView(db, db.prepare('SELECT * FROM capture_items WHERE id = ?').get(id));
}

/**
 * Newest first, of one kind: the inbox lists thoughts ('capture'), not questions asked ('command').
 * @returns {{ captures: object[], counts: { pending: number, open_items: number } }}
 */
export function listCaptures(db, { limit = 50, status, kind = 'capture' } = {}) {
  const rows = status
    ? db.prepare('SELECT * FROM captures WHERE kind = ? AND status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(kind, status, limit)
    : db.prepare('SELECT * FROM captures WHERE kind = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(kind, limit);
  return {
    captures: rows.map((r) => captureView(db, r)),
    counts: {
      pending: db.prepare("SELECT COUNT(*) AS n FROM captures WHERE status != 'processed'").get().n,
      open_items: db.prepare("SELECT COUNT(*) AS n FROM capture_items WHERE status = 'open'").get().n,
    },
  };
}

/** Delete a capture and its items; tasks and events created from it stay. → false when unknown. */
export function deleteCapture(db, id) {
  return db.transaction(() => {
    db.prepare('DELETE FROM capture_items WHERE capture_id = ?').run(id);
    return db.prepare('DELETE FROM captures WHERE id = ?').run(id).changes === 1;
  })();
}

/** Mark a pending capture as being worked on. → boolean: true when this caller got it. */
export function claimCapture(db, id) {
  return db.prepare("UPDATE captures SET status = 'processing', attempts = attempts + 1 WHERE id = ? AND status = 'pending'")
    .run(id).changes === 1;
}

/** Delay before attempt n+1: base × 1, 5, 15, then 30 for every later attempt. */
export function backoffMs(attempts, baseMs) {
  return baseMs * BACKOFF_STEPS[Math.min(attempts, BACKOFF_STEPS.length) - 1];
}

/** Put a claimed capture back in the queue after a failure. */
export function releaseCapture(db, id, { error, badOutput, retryBaseMs, now }) {
  const row = db.prepare('SELECT attempts FROM captures WHERE id = ?').get(id);
  if (!row) return; // deleted while it was being worked on
  db.prepare(`UPDATE captures SET status = 'pending', last_error = ?, bad_outputs = bad_outputs + ?, next_attempt_at = ?
    WHERE id = ?`).run(String(error).slice(0, MAX_ERROR), badOutput ? 1 : 0, now + backoffMs(row.attempts, retryBaseMs), id);
}

/** Captures whose turn has come, oldest first. */
export function dueCaptures(db, now, limit = 5) {
  return db.prepare("SELECT * FROM captures WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY created_at, rowid LIMIT ?")
    .all(now, limit);
}

/** After a restart: anything left "processing" goes back to "pending". → number reset */
export function recoverInterrupted(db, now) {
  return db.prepare("UPDATE captures SET status = 'pending', next_attempt_at = ? WHERE status = 'processing'").run(now).changes;
}

// ---------- Processing ----------

/**
 * Interpret one capture. Safe to call concurrently and repeatedly: only the caller that claims the
 * capture works on it, and items, created tasks and the processed status are written in one
 * transaction after the model has answered.
 * deps = { extract(text, ctx), context(capture), settings(), createTask(fields), replan(id), onFailure?(id, error, reason),
 *          onChange?(), makeId(), now(), retryBaseMs, act?(capture, write) → write's value }
 * act, when given, runs the write as one act of Flow's own (routes/capture.js: `capture.sort`):
 * items are stored open and then marked applied, so the act's images hold the tasks made and the
 * items they came from, and its undo puts them back in the inbox.
 * onChange is called after a capture was processed or put back for a retry: the inbox changed.
 * @returns {Promise<{ outcome: 'processed' | 'retry' | 'skipped', createdTasks: number }>}
 */
export async function processCapture(db, id, deps) {
  if (!claimCapture(db, id)) return { outcome: 'skipped', createdTasks: 0 };
  const capture = db.prepare('SELECT * FROM captures WHERE id = ?').get(id);
  const retry = (e, reason) => {
    releaseCapture(db, id, { error: reason, badOutput: reason === FAILURES.unreadable, retryBaseMs: deps.retryBaseMs, now: deps.now() });
    deps.onFailure?.(id, e, reason);
    deps.onChange?.();
    return { outcome: 'retry', createdTasks: 0 };
  };

  let ctx;
  try {
    // Relative dates ("tomorrow") are meant from when the words were said, not from now.
    ctx = deps.context(capture);
  } catch (e) {
    return retry(e, FAILURES.save);
  }
  let items;
  try {
    items = normalizeItems(await deps.extract(capture.text, ctx), capture.text, ctx);
  } catch (e) {
    // Retrying a model that keeps answering nonsense achieves nothing: keep the words as a note.
    if (!e.badOutput || capture.bad_outputs + 1 < MAX_BAD_OUTPUTS) return retry(e, modelFailure(e));
    items = normalizeItems({ items: [] }, capture.text, ctx);
  }

  let createdTasks;
  try {
    const write = () => {
      // Deleted while the model was thinking: nothing to write.
      if (!db.prepare("SELECT 1 FROM captures WHERE id = ? AND status = 'processing'").get(id)) return null;
      const autoCreate = deps.settings().capture.autoCreateTasks;
      const now = deps.now();
      const insert = db.prepare(`INSERT INTO capture_items
        (id, capture_id, position, kind, title, detail, fields, status, entity_type, entity_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      let created = 0;
      items.forEach((item, position) => {
        const itemId = deps.makeId();
        insert.run(itemId, id, position, item.kind, item.title, item.detail, JSON.stringify(item.fields), 'open', null, null, now);
        if (item.kind === 'task' && autoCreate) {
          const { inferred, ...fields } = item.fields;
          const taskId = deps.createTask({ title: item.title, description: item.detail, ...fields }).id;
          db.prepare("UPDATE capture_items SET status = 'applied', entity_type = 'task', entity_id = ? WHERE id = ?").run(taskId, itemId);
          created += 1;
        }
      });
      db.prepare("UPDATE captures SET status = 'processed', processed_at = ?, last_error = NULL WHERE id = ?").run(now, id);
      return created;
    };
    createdTasks = deps.act ? deps.act(capture, write) : db.transaction(write)();
  } catch (e) {
    return retry(e, FAILURES.save);
  }
  if (createdTasks === null) return { outcome: 'skipped', createdTasks: 0 };
  if (createdTasks) deps.replan(id);
  deps.onChange?.();
  return { outcome: 'processed', createdTasks };
}

/**
 * Forget answered questions (kind 'command') said more than COMMAND_KEEP_MS ago. Thoughts are
 * never pruned. → number removed
 */
export function pruneCommands(db, now) {
  return db.prepare("DELETE FROM captures WHERE kind = 'command' AND created_at < ?").run(now - COMMAND_KEEP_MS).changes;
}

/** Process what is due (at most five), one after another. → number processed */
export async function processDue(db, deps) {
  let processed = 0;
  for (const { id } of dueCaptures(db, deps.now())) {
    if ((await processCapture(db, id, deps)).outcome === 'processed') processed += 1;
  }
  return processed;
}

const NO_SCHEDULE_CHANGES = Object.freeze({ plan_id: null, moved_minutes: 0, issues: Object.freeze([]) });
const TITLE_SAID = 80;
const LATE_KINDS = new Set(['hard_deadline_miss', 'window_too_small']);

/**
 * What the current plan says about the tasks a processed capture created: schedule_changes of
 * docs/API.md §1.3 (the plan, the minutes its own replan moved, the issues of those tasks only)
 * and the titles of those that will be late or have no time planned, for the spoken reply.
 */
function planNews(db, capture, taskIds) {
  if (!taskIds.length) return { scheduleChanges: NO_SCHEDULE_CHANGES, risks: { late: [], unplaced: [], notPlanned: [] } };
  const plan = readPlan(db);
  const status = planStatus(db);
  const mine = new Set(taskIds);
  const issues = plan.issues.filter((i) => mine.has(i.task_id));
  const ownReplan = status.reason === 'capture.processed' && status.generated_at >= capture.processed_at;
  const risks = { late: [], unplaced: [], notPlanned: [] };
  const title = db.prepare('SELECT * FROM tasks WHERE id = ?');
  for (const id of taskIds) {
    const task = title.get(id);
    // Filed under a project that is not active, with no date: not planned, and said so (review H2).
    const why = task && withNotPlanned(db, task).not_planned;
    if (why) risks.notPlanned.push({ title: task.title.slice(0, TITLE_SAID), not_planned: why });
    const health = plan.health[id];
    if (!task || !health) continue;
    const said = task.title.slice(0, TITLE_SAID);
    if (health.missesDeadline || issues.some((i) => i.task_id === id && LATE_KINDS.has(i.kind))) risks.late.push(said);
    else if (health.unscheduledMinutes > 0) risks.unplaced.push(said);
  }
  return {
    scheduleChanges: { plan_id: plan.planId, moved_minutes: ownReplan ? status.moved_minutes : 0, issues },
    risks,
  };
}

/** The fixed reply envelope of docs/API.md §1.3. */
export function replyEnvelope({ spoken, capture, results, warnings = [], scheduleChanges = NO_SCHEDULE_CHANGES }) {
  return {
    ok: true,
    spoken,
    capture,
    conversation_id: null,
    results,
    schedule_changes: scheduleChanges,
    follow_up: null,
    warnings,
    approval_required: null,
  };
}

/**
 * The reply envelope of docs/API.md §1.3 for a capture as it is now. A capture deleted meanwhile
 * (while the request waited for the model) is reported with status 'deleted'.
 */
export function captureReply(db, id, { duplicate = false } = {}) {
  const capture = db.prepare('SELECT * FROM captures WHERE id = ?').get(id);
  const items = db.prepare('SELECT * FROM capture_items WHERE capture_id = ? ORDER BY position').all(id);
  const isTask = (i) => i.status === 'applied' && i.entity_type === 'task';
  const status = capture?.status ?? 'deleted';
  const modelDown = status !== 'processed' && MODEL_DOWN.has(capture?.last_error);
  const taskIds = status === 'processed' ? items.filter(isTask).map((i) => i.entity_id) : [];
  const { scheduleChanges, risks } = planNews(db, capture, taskIds);
  return replyEnvelope({
    spoken: summarize({
      status,
      items: items.filter((i) => !isTask(i) && i.status !== 'dismissed'),
      createdTasks: items.filter(isTask).length,
      modelDown,
      risks,
    }),
    scheduleChanges,
    capture: { id, status, duplicate },
    results: items.map((i) => (isTask(i)
      ? { type: 'task', id: i.entity_id, action: 'created', title: i.title }
      : { type: 'capture_item', id: i.id, action: 'stored', kind: i.kind, title: i.title })),
    warnings: modelDown ? [MODEL_DOWN_WARNING] : [],
  });
}

/**
 * Create a task from an open item (kinds task, idea, note, question). deps = { createTask(fields), replan(),
 * act?(title, write) → write's value (the write as one act) } → { item, task }
 */
export function applyItem(db, itemId, overrides, deps) {
  const row = db.prepare('SELECT * FROM capture_items WHERE id = ?').get(itemId);
  if (!row) throw failure(404, 'Item not found');
  if (row.status !== 'open') throw Object.assign(failure(409, 'This item was already handled'), { current: itemView(db, row) });
  if (row.kind === 'event') throw failure(400, 'Review events in the event form');
  const { inferred, ...fields } = JSON.parse(row.fields);
  // The project it was matched to may have been deleted since: the task is made without it.
  if (fields.project_id && !db.prepare('SELECT 1 FROM projects WHERE id = ?').get(fields.project_id)) fields.project_id = null;
  let task;
  const write = () => {
    const created = deps.createTask({ title: row.title, description: row.detail, ...fields, ...overrides });
    db.prepare("UPDATE capture_items SET status = 'applied', entity_type = 'task', entity_id = ? WHERE id = ?").run(created.id, itemId);
    return created;
  };
  try {
    task = deps.act ? deps.act(row.title, write) : db.transaction(write)();
  } catch (e) {
    throw failure(400, e.message); // the task's own validation
  }
  deps.replan();
  return { item: getItem(db, itemId), task };
}

/** The kinds of item that may be kept as a project idea (8a). */
const PROJECT_KINDS = new Set(['idea', 'note', 'question']);
const PROJECT_NAME_MAX = 80;

/**
 * Keep an open item (kinds idea, note, question) as a project in state `idea` (8a): its name the
 * item's title cut to 80 characters, its note the detail, `capture_id` the thought it came from.
 * Nothing is planned, so nothing replans. A name already used (sameProjectName) is refused with the
 * project it names. deps = { makeId, now, act(write) → write's value (the write as one act) }
 * → { item, project }
 */
export function keepAsProject(db, itemId, { makeId, now, act }) {
  const row = db.prepare('SELECT * FROM capture_items WHERE id = ?').get(itemId);
  if (!row) throw failure(404, 'Item not found');
  if (row.status !== 'open') throw Object.assign(failure(409, 'This item was already handled'), { current: itemView(db, row) });
  if (!PROJECT_KINDS.has(row.kind)) throw failure(400, 'Only an idea, a note or a question is kept as a project');
  const name = row.title.trim().slice(0, PROJECT_NAME_MAX);
  const same = db.prepare('SELECT * FROM projects ORDER BY created_at, rowid').all().find((p) => sameProjectName(p.name, name));
  if (same) throw Object.assign(failure(409, 'A project with that name exists'), { current: same });
  const project = {
    id: makeId(), name, color: PROJECT_COLORS[0], created_at: now, status: 'idea', status_at: now, note: row.detail.slice(0, NOTE_MAX), done_when: '', capture_id: row.capture_id,
  };
  const kept = act(() => {
    db.prepare(`INSERT INTO projects (id, name, color, created_at, status, status_at, note, done_when, capture_id)
      VALUES (@id, @name, @color, @created_at, @status, @status_at, @note, @done_when, @capture_id)`).run(project);
    db.prepare("UPDATE capture_items SET status = 'applied', entity_type = 'project', entity_id = ? WHERE id = ?").run(project.id, itemId);
    return db.prepare('SELECT * FROM projects WHERE id = ?').get(project.id);
  });
  return { item: getItem(db, itemId), project: kept };
}

/** Dismiss, reopen, or link an item to an existing task or event. → item */
export function updateItem(db, itemId, patch) {
  if (!db.prepare('SELECT 1 FROM capture_items WHERE id = ?').get(itemId)) throw failure(404, 'Item not found');
  const { status, entity_type: type, entity_id: entityId } = patch || {};
  const set = (sql, ...args) => db.prepare(`UPDATE capture_items SET ${sql} WHERE id = ?`).run(...args, itemId);
  if (status === 'dismissed') set("status = 'dismissed'");
  else if (status === 'open') set("status = 'open', entity_type = NULL, entity_id = NULL");
  else if (status === 'applied') {
    const table = ENTITY_TABLES.get(type);
    if (!table || !db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(entityId)) throw failure(400, 'Unknown task or event');
    set("status = 'applied', entity_type = ?, entity_id = ?", type, entityId);
  } else {
    throw failure(400, 'Status must be open, dismissed or applied');
  }
  return getItem(db, itemId);
}
