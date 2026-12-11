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
const cut = (text) => (text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX - 1)}…` : text);

/** The databases with an act running now: an act inside an act is a wiring mistake. */
const acting = new WeakSet();
/** Checks run on every act before its line is kept (autonomy.js adds the guard). (db, meta, changes) => void | throws */
export const GUARDS = [];

const line = (row) => (row ? {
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
} : null);

/**
 * Run `fn` as one act, synchronously, in one transaction (nested in the caller's when there is one).
 * meta = { actor, verb, kind = 'action', policy?, entity?: { type, id }, summary: string | (value) => string,
 *          reason?, captureId?, images = true, whyNot?, planBefore? (the plan before the act, kept for
 *          its undo), planOnly? (the act changes only the plan: kept, and undone, by its plan before), undoOf? }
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
      db.prepare(`INSERT INTO journal (id, ts, actor, kind, verb, policy, entity_type, entity_id, summary, reason, plan_before, capture_id, undo_of)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`)
        .run(id, ts, meta.actor, meta.kind ?? 'action', meta.verb, meta.policy ?? null, meta.entity?.type ?? null, meta.entity?.id ?? null,
          meta.reason === undefined ? null : JSON.stringify(meta.reason), meta.planBefore ? JSON.stringify(meta.planBefore) : null, meta.captureId ?? null, meta.undoOf ?? null);
      const start = total.get().n;
      if (images) db.prepare('INSERT INTO journal_open (one, entry_id) VALUES (1, ?)').run(id);
      let value;
      try {
        value = fn();
      } finally {
        if (images) db.prepare('DELETE FROM journal_open').run();
      }
      const wrote = total.get().n - start - (images ? 2 : 0);
      const counted = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(LENGTH(before), 0) + COALESCE(LENGTH(after), 0)), 0) AS bytes FROM journal_changes WHERE entry_id = ?').get(id);
      for (const guard of GUARDS) guard(db, meta, db.prepare('SELECT tbl, row_id, op FROM journal_changes WHERE entry_id = ?').all(id));
      // A plan-only act (planOnly: a reset, a fresh replan) is undone by its plan before; an undo is kept as a line whatever it wrote.
      let undoable = counted.n > 0 || Boolean(meta.planOnly && meta.planBefore);
      let whyNot = meta.whyNot ?? null;
      if (!images) {
        undoable = false;
        whyNot = meta.whyNot ?? 'audit';
        if (wrote <= 0) return drop(db, id, value);
      } else if (!undoable && !meta.undoOf) {
        return drop(db, id, value);
      } else if (counted.n > MAX_CHANGES || counted.bytes > MAX_IMAGE_BYTES) {
        db.prepare('DELETE FROM journal_changes WHERE entry_id = ?').run(id);
        undoable = false;
        whyNot = 'too_large';
      }
      if (meta.undoOf) {
        undoable = false;
        whyNot = 'is_undo';
      }
      const summary = cut(typeof meta.summary === 'function' ? meta.summary(value) : meta.summary);
      db.prepare('UPDATE journal SET summary = ?, undoable = ?, why_not = ? WHERE id = ?').run(summary, undoable ? 1 : 0, undoable ? null : whyNot, id);
      return { value, journal: { id, summary, undoable } };
    })();
  } finally {
    acting.delete(db);
  }
}

function drop(db, id, value) {
  db.prepare('DELETE FROM journal WHERE id = ?').run(id);
  return { value, journal: null };
}

/** A line without changes: a refusal or a failure. meta = { actor, verb, summary, kind = 'failure', reason?, captureId?, entity? } → { id, summary, undoable: false } */
export function note(db, meta, { makeId, now }) {
  const id = makeId();
  const summary = cut(meta.summary);
  db.prepare(`INSERT INTO journal (id, ts, actor, kind, verb, entity_type, entity_id, summary, reason, capture_id, undoable, why_not)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'audit')`)
    .run(id, now(), meta.actor, meta.kind ?? 'failure', meta.verb, meta.entity?.type ?? null, meta.entity?.id ?? null, summary,
      meta.reason === undefined ? null : JSON.stringify(meta.reason), meta.captureId ?? null);
  return { id, summary, undoable: false };
}

/** Link the plan an act caused to its line. */
export function setPlan(db, journalId, planId) {
  db.prepare('UPDATE journal SET plan_id = ? WHERE id = ?').run(planId, journalId);
}

/** → { entries: [line], more }  newest first; `entity` = 'task:<id>' filters; `before` a ts. */
export function listEntries(db, { limit = 50, before, entity } = {}) {
  const [type, id] = entity ? [entity.slice(0, entity.indexOf(':')), entity.slice(entity.indexOf(':') + 1)] : [];
  const rows = db.prepare(`SELECT * FROM journal WHERE (? IS NULL OR ts < ?) AND (? IS NULL OR (entity_type = ? AND entity_id = ?))
    ORDER BY ts DESC, rowid DESC LIMIT ?`).all(before ?? null, before ?? null, type ?? null, type ?? null, id ?? null, limit + 1);
  return { entries: rows.slice(0, limit).map(line), more: rows.length > limit };
}

/** One line as stored, or null. */
export function getLine(db, id) {
  return line(db.prepare('SELECT * FROM journal WHERE id = ?').get(id));
}

/** The title a row is known by, from an image. */
export const titleOf = (table, row) => row?.title ?? row?.name ?? row?.day ?? null;

/**
 * → line + { changes: [{ table, row_id, op, title, fields: [{ name, before, after }] }] } or null.
 * Images older than IMAGES_KEPT_MS are not read: `changes` is then empty.
 */
export function getEntry(db, id, now) {
  const entry = getLine(db, id);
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
 * Delete images past their time, then lines past theirs or beyond ENTRIES_KEPT (oldest first).
 * An image still offered for undo (younger than IMAGES_KEPT_MS) is never deleted while its line
 * stays. On an empty journal it writes nothing. → { images, entries }
 */
export function prune(db, now) {
  return db.transaction(() => {
    const images = db.prepare(`DELETE FROM journal_changes WHERE entry_id IN (SELECT id FROM journal WHERE ts < ?)`).run(now - IMAGES_KEPT_MS).changes;
    db.prepare(`UPDATE journal SET plan_before = NULL WHERE plan_before IS NOT NULL AND ts < ?`).run(now - IMAGES_KEPT_MS);
    const old = db.prepare('DELETE FROM journal WHERE ts < ?').run(now - ENTRIES_KEPT_MS).changes;
    const over = db.prepare(`DELETE FROM journal WHERE id IN (SELECT id FROM journal ORDER BY ts DESC, rowid DESC LIMIT -1 OFFSET ?)`).run(ENTRIES_KEPT).changes;
    return { images, entries: old + over };
  })();
}
