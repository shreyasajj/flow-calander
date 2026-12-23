// The journal (docs/ARCHITECTURE.md §7.2): one line per act — a request that writes, a spoken
// command, a capture sorted, something Flow did on its clock — with the images of the rows it
// changed, recorded by the triggers of journal-triggers.js while the act is open. Takes db; never
// imports ./db.js.
import { BOOKKEEPING } from './journal-triggers.js';

const DAY = 24 * 60 * 60 * 1000;
/** Images per act; more and the act is recorded without them. */
export const MAX_CHANGES = 200;
export const MAX_IMAGE_BYTES = 256 * 1024;
/** After that an entry stays as a line and cannot be undone. */
export const IMAGES_KEPT_MS = 7 * DAY;
export const ENTRIES_KEPT_MS = 90 * DAY;
export const ENTRIES_KEPT = 5000;
const SUMMARY_MAX = 200;
const TITLE_MAX = 80;

export class JournalError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

/** A title as a line quotes it: cut at eighty characters. */
export const quoted = (title) => `‘${String(title).length > TITLE_MAX ? `${String(title).slice(0, TITLE_MAX - 1)}…` : title}’`;
/** The actor of a request (its principal, routes/auth.js): an integration by its token, else the owner. */
export const actorOf = (principal) => (principal?.kind === 'token' ? `integration:${principal.id}` : 'user');
/** A moment and a minute of the day as a line says them (words.js). */
export { clockOf, clockOfMinute } from './words.js';
const cut = (text) => (text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX - 1)}…` : text);

/** The databases with an act running now: an act inside an act is a wiring mistake. */
const acting = new WeakSet();
/**
 * Checks every act passes (autonomy.js adds the guard): { before?(db, meta) before it runs,
 * after?(db, meta, changes: [{ tbl, row_id, op }]) before its line is kept }; one that throws refuses
 * the act and everything it wrote is rolled back.
 */
export const GUARDS = [];

/** Rows the journal wrote itself, per database: they are no change of the owner's data. */
const overhead = new WeakMap();
const own = (db, info) => {
  overhead.set(db, (overhead.get(db) ?? 0) + info.changes);
  return info;
};

/**
 * Run `fn`, and count what it writes as bookkeeping, not a change of the owner's data (it moves no
 * revision and leaves no audit line): the day the review's closing question was said (today.js). → fn's result
 */
export function uncounted(db, fn) {
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  const out = fn();
  own(db, { changes: db.prepare('SELECT total_changes() AS n').get().n - before });
  return out;
}

/**
 * The connection's total of changed rows (SQLite total_changes), less the rows the journal wrote
 * itself: what the revision counter and "did this write change anything" compare. An act that
 * changed nothing leaves this total as it was, though its line was written and dropped.
 */
export function dataChanges(db) {
  return db.prepare('SELECT total_changes() AS n').get().n - (overhead.get(db) ?? 0);
}

/** A line as read at `now` (undefined: as stored): one whose images are past their time is not undoable. */
const line = (row, now) => {
  if (!row) return null;
  const old = now !== undefined && row.undoable && row.ts < now - IMAGES_KEPT_MS;
  return view(old ? { ...row, undoable: 0, why_not: 'too_old' } : row);
};
const view = (row) => ({
  id: row.id,
  ts: row.ts,
  actor: row.actor,
  kind: row.kind,
  verb: row.verb,
  summary: row.summary,
  entity: row.entity_type ? { type: row.entity_type, id: row.entity_id } : null,
  undoable: Boolean(row.undoable),
  why_not: row.why_not,
  undone_at: row.undone_at,
  undo_of: row.undo_of,
  plan_id: row.plan_id,
  policy: row.policy,
  capture_id: row.capture_id,
});

/**
 * Run `fn` as one act, synchronously, in one transaction (nested in the caller's when there is one).
 * meta = { actor, verb, kind = 'action', policy?, entity?: { type, id } | (value) => ({ type, id }) | undefined, summary: string | (value) => string,
 *          reason?, captureId?, images = true, whyNot?, planBefore? (the plan before the act, kept for
 *          its undo), planOnly? (the act changes only the plan: kept, and undone, by its plan before),
 *          changed?: (value) => boolean (a plan-only act whose value says nothing changed leaves no line), undoOf? }
 * → { value: fn's result, journal: { id, summary, undoable } | null }
 * No image (and not planOnly): no line is left and `journal` is null (nothing happened); `images:
 * false` keeps the line (undoable 0, why_not = whyNot ?? 'audit') when the act changed any row.
 * fn throws → everything is rolled back, the journal included, and the error is rethrown.
 */
export function act(db, meta, fn, { makeId, now }) {
  if (acting.has(db)) throw new JournalError('nested', 'An act inside an act');
  const images = meta.images !== false;
  const id = makeId();
  const total = db.prepare('SELECT total_changes() AS n');
  acting.add(db);
  try {
    return db.transaction(() => {
      const ts = now();
      // An entity known only from what the act made (a function of its value) is written at the end.
      const named = typeof meta.entity === 'function' ? undefined : meta.entity;
      own(db, db.prepare(`INSERT INTO journal (id, ts, actor, kind, verb, policy, entity_type, entity_id, summary, reason, plan_before, capture_id, undo_of)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`)
        .run(id, ts, meta.actor, meta.kind ?? 'action', meta.verb, meta.policy ?? null, named?.type ?? null, named?.id ?? null,
          meta.reason === undefined ? null : JSON.stringify(meta.reason), meta.planBefore ? JSON.stringify(meta.planBefore) : null, meta.captureId ?? null, meta.undoOf ?? null));
      for (const guard of GUARDS) guard.before?.(db, meta);
      const start = total.get().n;
      if (images) own(db, db.prepare('INSERT INTO journal_open (one, entry_id) VALUES (1, ?)').run(id));
      let value;
      try {
        value = fn();
      } finally {
        if (images) own(db, db.prepare('DELETE FROM journal_open').run());
      }
      const wrote = total.get().n - start - (images ? 2 : 0);
      const counted = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(LENGTH(before), 0) + COALESCE(LENGTH(after), 0)), 0) AS bytes FROM journal_changes WHERE entry_id = ?').get(id);
      // The images the triggers wrote are the journal's own rows, not a change of the owner's data.
      own(db, { changes: counted.n });
      for (const guard of GUARDS) guard.after?.(db, meta, db.prepare('SELECT tbl, row_id, op FROM journal_changes WHERE entry_id = ?').all(id));
      // A plan-only act (planOnly: a reset, a fresh replan) is undone by its plan before; an undo is kept as a line whatever it wrote.
      let undoable = counted.n > 0 || Boolean(meta.planOnly && meta.planBefore && (meta.changed?.(value) ?? true));
      let whyNot = meta.whyNot ?? null;
      if (!images) {
        undoable = false;
        whyNot = meta.whyNot ?? 'audit';
        if (wrote <= 0) return drop(db, id, value);
      } else if (!undoable && !meta.undoOf) {
        return drop(db, id, value);
      } else if (counted.n > MAX_CHANGES || counted.bytes > MAX_IMAGE_BYTES) {
        own(db, db.prepare('DELETE FROM journal_changes WHERE entry_id = ?').run(id));
        undoable = false;
        whyNot = 'too_large';
      }
      if (meta.undoOf) {
        undoable = false;
        whyNot = 'is_undo';
      }
      const summary = cut(typeof meta.summary === 'function' ? meta.summary(value) : meta.summary);
      own(db, db.prepare('UPDATE journal SET summary = ?, undoable = ?, why_not = ? WHERE id = ?').run(summary, undoable ? 1 : 0, undoable ? null : whyNot, id));
      const made = typeof meta.entity === 'function' ? meta.entity(value) : undefined;
      if (made) own(db, db.prepare('UPDATE journal SET entity_type = ?, entity_id = ? WHERE id = ?').run(made.type, made.id, id));
      return { value, journal: { id, summary, undoable } };
    })();
  } finally {
    acting.delete(db);
  }
}

function drop(db, id, value) {
  own(db, db.prepare('DELETE FROM journal WHERE id = ?').run(id));
  return { value, journal: null };
}

/** A line without changes: a refusal or a failure. meta = { actor, verb, summary, kind = 'failure', reason?, captureId?, entity? } → { id, summary, undoable: false } */
export function note(db, meta, { makeId, now }) {
  const id = makeId();
  const summary = cut(meta.summary);
  // A line with no images is undone only by the compensator its verb registers (undo.js COMPENSATORS): `undoable` says there is one.
  const undoable = Boolean(meta.undoable);
  own(db, db.prepare(`INSERT INTO journal (id, ts, actor, kind, verb, entity_type, entity_id, summary, reason, capture_id, undoable, why_not)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, now(), meta.actor, meta.kind ?? 'failure', meta.verb, meta.entity?.type ?? null, meta.entity?.id ?? null, summary,
      meta.reason === undefined ? null : JSON.stringify(meta.reason), meta.captureId ?? null, undoable ? 1 : 0, undoable ? null : 'audit'));
  return { id, summary, undoable };
}

/**
 * At start-up, no act is running: a row left in journal_open (an act is always closed in its own
 * transaction, so only a hand edit or a fault leaves one) would make every act fail and every
 * write record into it. → whether one was cleared
 */
export function closeOpenActs(db) {
  // Read first: start-up writes nothing when there is nothing to close.
  if (!db.prepare('SELECT 1 FROM journal_open').get()) return false;
  return own(db, db.prepare('DELETE FROM journal_open').run()).changes > 0;
}

/** Link the plan an act caused to its line. */
export function setPlan(db, journalId, planId) {
  own(db, db.prepare('UPDATE journal SET plan_id = ? WHERE id = ?').run(planId, journalId));
}

/** The table of each entity a line can name, for the images that changed its row. */
const ENTITY_TABLES = { task: 'tasks', event: 'events', project: 'projects' };

/**
 * → { entries: [line], more }  newest first; `entity` = 'task:<id>' filters; `before` a ts, with
 * `beforeId` the id of the last line read (older lines, and those of its millisecond after it); `now`:
 * a line older than IMAGES_KEPT_MS is read as not undoable (`too_old`), pruned yet or not.
 */
export function listEntries(db, { limit = 50, before, beforeId, entity, now } = {}) {
  const [type, id] = entity ? [entity.slice(0, entity.indexOf(':')), entity.slice(entity.indexOf(':') + 1)] : [];
  // A line is the entity's when it names it, or when it changed its row under another name (a
  // project deleted unassigns its tasks; something said makes several; an undo of either).
  // The cursor is (ts, rowid) of the last line read: lines of the same millisecond are not skipped.
  const rows = db.prepare(`SELECT * FROM journal WHERE (? IS NULL OR ts < ? OR (ts = ? AND rowid < (SELECT rowid FROM journal WHERE id = ?)))
      AND (? IS NULL OR (entity_type = ? AND entity_id = ?)
      OR EXISTS (SELECT 1 FROM journal_changes c WHERE c.entry_id = journal.id AND c.tbl = ? AND c.row_id = ?))
    ORDER BY ts DESC, rowid DESC LIMIT ?`).all(before ?? null, before ?? null, before ?? null, beforeId ?? null,
    type ?? null, type ?? null, id ?? null, ENTITY_TABLES[type] ?? null, id ?? null, limit + 1);
  return { entries: rows.slice(0, limit).map((row) => line(row, now)), more: rows.length > limit };
}

/** One line, or null; read at `now` as listEntries reads it (undefined: as stored). */
export function getLine(db, id, now) {
  return line(db.prepare('SELECT * FROM journal WHERE id = ?').get(id), now);
}

/** The title a row is known by, from an image. */
export const titleOf = (table, row) => row?.title ?? row?.name ?? row?.day ?? null;

/**
 * → line + { changes: [{ table, row_id, op, title, fields: [{ name, before, after }] }] } or null.
 * Images older than IMAGES_KEPT_MS are not read: `changes` is then empty.
 */
export function getEntry(db, id, now) {
  const entry = getLine(db, id, now);
  if (!entry) return null;
  const rows = entry.ts >= now - IMAGES_KEPT_MS ? db.prepare('SELECT tbl, row_id, op, before, after FROM journal_changes WHERE entry_id = ? ORDER BY seq').all(id) : [];
  const changes = rows.map((c) => {
    const before = JSON.parse(c.before);
    const after = JSON.parse(c.after);
    const names = Object.keys(after ?? before).filter((k) => !BOOKKEEPING.includes(k));
    const fields = names.filter((k) => c.op !== 'update' || before[k] !== after[k]).map((k) => ({ name: k, before: before?.[k] ?? null, after: after?.[k] ?? null }));
    return { table: c.tbl, row_id: c.row_id, op: c.op, title: titleOf(c.tbl, after ?? before), fields: c.op === 'update' ? fields : [] };
  });
  return { ...entry, changes };
}

/**
 * Delete images past their time, then lines past theirs, then, while there are more than
 * ENTRIES_KEPT, the oldest lines past 28 days (and past IMAGES_KEPT_MS). A line still offered for undo is never
 * deleted, nor any of its images. On an empty journal it writes nothing. → { images, entries }
 */
export function prune(db, now) {
  return db.transaction(() => {
    const images = own(db, db.prepare(`DELETE FROM journal_changes WHERE entry_id IN (SELECT id FROM journal WHERE ts < ?)`).run(now - IMAGES_KEPT_MS)).changes;
    // Without its images a line cannot be taken back: stored so, not offered.
    own(db, db.prepare(`UPDATE journal SET undoable = 0, why_not = 'too_old' WHERE undoable = 1 AND ts < ?`).run(now - IMAGES_KEPT_MS));
    own(db, db.prepare(`UPDATE journal SET plan_before = NULL WHERE plan_before IS NOT NULL AND ts < ?`).run(now - IMAGES_KEPT_MS));
    const old = own(db, db.prepare('DELETE FROM journal WHERE ts < ?').run(now - ENTRIES_KEPT_MS)).changes;
    // The cap counts every line but drops only lines past 28 days (triggers.js WINDOW_DAYS, the floor
    // retention.js holds), oldest first: their images are already gone, so nothing still offered for
    // undo is lost, the readings of the last four weeks lose no line, and a busy month may run over it.
    const excess = Math.max(0, db.prepare('SELECT COUNT(*) AS n FROM journal').get().n - ENTRIES_KEPT);
    const over = excess && own(db, db.prepare(`DELETE FROM journal WHERE id IN (SELECT id FROM journal WHERE ts < ? ORDER BY ts, rowid LIMIT ?)`).run(now - Math.max(IMAGES_KEPT_MS, 28 * 24 * 60 * 60 * 1000), excess)).changes;
    return { images, entries: old + over };
  })();
}

/**
 * Writes that are not the owner's data, or that are recorded otherwise, and leave no audit line:
 * [method or '*', path pattern, why]. Paths are below /api.
 */
export const NOT_AUDITED = [
  ['*', /^\/(auth|ai)(\/|$)/, 'not a change of the owner\'s data'],
  ['POST', /^\/capture$/, 'the words are their own record; what they cause is an act'],
  ['POST', /^\/say$/, 'the words are their own record; what they cause is an act'],
  ['*', /^\/notifications(\/|$)/, 'read marks'],
  ['POST', /^\/nudges\/read$/, 'read marks'],
  ['POST', /^\/nudges\/alarms$/, 'which alarms a phone holds: bookkeeping'],
  ['POST', /^\/nudges\/test$/, 'a test notification: sends, changes nothing of the owner\'s'],
  ['POST', /^\/nudges\/channel\/devices$/, 'a read of Home Assistant\'s services'],
  ['DELETE', /^\/nudges$/, 'read marks'],
  ['POST', /^\/journal\/[^/]+\/undo$/, 'an undo journals itself'],
  ['POST', /^\/signals(\/(doubt|clear))?$/, 'a reading is not the owner\'s data and keeps no image; a day it starts is an act of its own'],
];

/** Words for a write recorded only as an audit line: [method, path pattern, summary]. They name no value. */
const AUDITED = [
  ['PUT', /^\/settings$/, 'Settings changed'],
  ['PUT', /^\/profile$/, 'Day shape settings changed'],
  ['PUT', /^\/weekdays$/, 'The usual week changed'],
  ['*', /^\/day-profiles(\/|$)/, 'Day types changed'],
  ['POST', /^\/sources$/, 'A calendar was added'],
  ['POST', /^\/sources\/[^/]+\/sync$/, 'A calendar was read again'],
  ['PATCH', /^\/sources\/[^/]+$/, 'Whose calendar it is was changed'],
  ['DELETE', /^\/sources\/[^/]+$/, 'A calendar was removed'],
  ['*', /^\/buddies(\/|$)/, 'Buddies changed'],
  ['POST', /^\/feed-info\/rotate$/, 'The calendar feed link was renewed'],
  ['DELETE', /^\/captures\/[^/]+$/, 'A captured thought was deleted'],
  ['POST', /^\/captures\/[^/]+\/retry$/, 'A captured thought was sorted again'],
  ['POST', /^\/tokens$/, 'An access token was made'],
  ['DELETE', /^\/tokens\/[^/]+$/, 'An access token was revoked'],
  ['PUT', /^\/nudges\/channel-token$/, 'The Home Assistant token was changed'],
];

const matches = (method, path) => ([m, pattern]) => (m === '*' || m === method) && pattern.test(path);

/** The summary of the audit line a write that was not an act leaves, or null when it leaves none. */
export function auditSummary(method, path) {
  if (NOT_AUDITED.some(matches(method, path))) return null;
  return AUDITED.find(matches(method, path))?.[2] ?? `Something was changed (${method} /api${path})`;
}
