// The capture inbox. Text is stored before it is interpreted, so nothing said is lost when the
// model is down, the server restarts or a request is retried.
//
// captures.status: pending (waiting for the model) → processing (claimed by one worker) →
// processed (items written). capture_items.kind: task | event | idea | note | question;
// capture_items.status: open | applied (linked to a task or event) | dismissed.
//
// Functions take the database connection as an argument; this module never imports ./db.js.

export const SOURCES = new Set(['app', 'voice', 'share', 'assist_fallback', 'offline', 'api']);
export const MAX_TEXT = 8000;
export const DUPLICATE_WINDOW_MS = 120_000;
const MAX_KEY = 200;
const MAX_WAIT_MS = 8000;
const MAX_ERROR = 300;
const BACKOFF_STEPS = [1, 5, 15, 30];

const invalid = (message, fields) => Object.assign(new Error(message), { status: 400, fields });

/**
 * Validate a capture request. Returns { text, source, idempotencyKey, waitMs } or throws
 * Object.assign(new Error(message), { status: 400, fields: { <name>: 'required'|'too_long'|'invalid' } }).
 */
export function parseCaptureRequest(body, headerKey) {
  const b = body || {};
  const fields = {};
  const messages = [];
  const fail = (name, code, message) => { fields[name] = code; messages.push(message); };

  const text = typeof b.text === 'string' ? b.text.trim() : '';
  if (!text) fail('text', 'required', 'Text is required');
  else if (text.length > MAX_TEXT) fail('text', 'too_long', `Text is longer than ${MAX_TEXT} characters`);

  const source = b.source ?? 'api';
  if (!SOURCES.has(source)) fail('source', 'invalid', `Unknown source: ${[...SOURCES].join(', ')} are allowed`);

  const key = headerKey !== undefined ? headerKey : b.idempotency_key ?? null;
  if (key !== null && (typeof key !== 'string' || !key)) fail('idempotency_key', 'invalid', 'The idempotency key must be text');
  else if (key !== null && key.length > MAX_KEY) fail('idempotency_key', 'too_long', `The idempotency key is longer than ${MAX_KEY} characters`);

  const waitMs = b.wait_ms ?? 0;
  if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS) {
    fail('wait_ms', 'invalid', `wait_ms must be a whole number from 0 to ${MAX_WAIT_MS}`);
  }

  if (messages.length) throw invalid(messages.join('; '), fields);
  return { text, source, idempotencyKey: key, waitMs };
}

/** Store a capture, or find the one this request repeats. @returns {{ capture: object, duplicate: boolean }} */
export function createCapture(db, { text, source, idempotencyKey }, { makeId, now }) {
  return db.transaction(() => {
    const byKey = idempotencyKey && db.prepare('SELECT * FROM captures WHERE idempotency_key = ?').get(idempotencyKey);
    if (byKey) return { capture: byKey, duplicate: true };
    // Saying the same thing twice in a row (a double tap, a client retry without a key) is one capture.
    const repeat = db.prepare(`SELECT * FROM captures WHERE text = ? AND source = ? AND created_at >= ?
      ORDER BY created_at DESC LIMIT 1`).get(text, source, now - DUPLICATE_WINDOW_MS);
    if (repeat) return { capture: repeat, duplicate: true };
    const id = makeId();
    db.prepare(`INSERT INTO captures (id, text, source, idempotency_key, status, attempts, bad_outputs, next_attempt_at, created_at)
      VALUES (?, ?, ?, ?, 'pending', 0, 0, ?, ?)`).run(id, text, source, idempotencyKey, now, now);
    return { capture: db.prepare('SELECT * FROM captures WHERE id = ?').get(id), duplicate: false };
  })();
}

const ENTITY_TABLES = { task: 'tasks', event: 'events' };

function itemView(db, row) {
  const table = ENTITY_TABLES[row.entity_type];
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

/** Newest first. @returns {{ captures: object[], counts: { pending: number, open_items: number } }} */
export function listCaptures(db, { limit = 50, status } = {}) {
  const rows = status
    ? db.prepare('SELECT * FROM captures WHERE status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(status, limit)
    : db.prepare('SELECT * FROM captures ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit);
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
