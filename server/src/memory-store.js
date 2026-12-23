// What the owner said to remember, stored (docs/superpowers/plans/2026-12-17-phase-9.md, Task 6): added,
// listed, found, changed, deleted (each one act of the owner's, undone like any other) and forgotten
// for good (the row, its images and the sentence that made it, at once; not undoable). A line about a
// memory holds none of its words. Takes db, now and deps; never imports ./db.js.
import { act, note } from './journal.js';
import { recall, KINDS, SOURCES, MEMORY_MAX, SUMMARIES, RECALL_MAX } from './memory.js';

export class MemoryError extends Error {
  /** code: 'invalid' | 'not_found' | 'handled'; status; fields? */
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.status = { invalid: 400, not_found: 404, handled: 409 }[code];
    Object.assign(this, extra);
  }
}

const COLUMNS = 'id, kind, text, project_id, capture_id, source, created_at, updated_at';
/** What a client sees of a memory (not the sentence it came from). */
const VIEW = 'id, kind, text, project_id, source, created_at, updated_at';
/** The inbox kinds a memory may be kept from. */
const FROM_ITEM = new Set(['idea', 'note', 'question']);
/** How many a page lists. */
export const PAGE = 50;

const invalid = (field, message = `Invalid ${field}`) => new MemoryError('invalid', message, { fields: { [field]: 'invalid' } });
const rowOf = (db, id) => db.prepare(`SELECT ${VIEW} FROM memories WHERE id = ?`).get(id);
const clock = (deps, now) => ({ makeId: deps.makeId, now: () => now });

function textOf(value) {
  if (typeof value !== 'string') throw invalid('text', 'Text is required');
  const text = value.trim();
  if (!text || text.length > MEMORY_MAX) throw invalid('text', `Text must be 1 to ${MEMORY_MAX} characters`);
  return text;
}
const kindOf = (value) => {
  if (!KINDS.includes(value)) throw invalid('kind');
  return value;
};
/** A project to file under: an existing one's id, or null. */
function projectOf(db, value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !db.prepare('SELECT 1 FROM projects WHERE id = ?').get(value)) throw invalid('project_id', 'Unknown project');
  return value;
}

/**
 * Add a memory as one act (memory.add). With `item_id` (an open inbox item of kind idea, note or
 * question) the item is marked applied in the same act and `text` defaults to its title and detail.
 * who = { actor, captureId }. → { memory, journal }
 */
export function addMemory(db, now, body, who, deps) {
  const { kind = 'note', project_id: project = null, source = 'typed', capture_id: given, item_id: itemId } = body ?? {};
  // A capture named in the body is a thought of the owner's inbox (one with an item), never a command
  // or anything else (review L4); the sentence said is the caller's own (who.captureId).
  if (given !== undefined && (typeof given !== 'string' || !db.prepare("SELECT 1 FROM captures c WHERE c.id = ? AND c.kind != 'command' AND EXISTS (SELECT 1 FROM capture_items i WHERE i.capture_id = c.id)").get(given))) throw invalid('capture_id');
  const captureId = given ?? who.captureId ?? null;
  let item = null;
  if (itemId !== undefined) {
    item = typeof itemId === 'string' ? db.prepare('SELECT * FROM capture_items WHERE id = ?').get(itemId) : undefined;
    if (!item) throw new MemoryError('not_found', 'Item not found');
    if (item.status !== 'open') throw new MemoryError('handled', 'This item was already handled');
    if (!FROM_ITEM.has(item.kind)) throw invalid('item_id', 'Only an idea, a note or a question is remembered');
  }
  const text = textOf(body?.text ?? (item ? [item.title, item.detail].filter((x) => x && x.trim()).join('\n') : undefined));
  if (!SOURCES.includes(source)) throw invalid('source');
  const memory = {
    id: deps.makeId(), kind: kindOf(kind), text, project_id: projectOf(db, project), capture_id: item ? item.capture_id : captureId,
    source: item ? 'inbox' : source, created_at: now, updated_at: now,
  };
  const { journal } = act(db, { actor: who.actor, captureId: who.captureId, verb: 'memory.add', summary: SUMMARIES.add(memory.kind), entity: { type: 'memory', id: memory.id } }, () => {
    db.prepare(`INSERT INTO memories (${COLUMNS}) VALUES (@id, @kind, @text, @project_id, @capture_id, @source, @created_at, @updated_at)`).run(memory);
    if (item) db.prepare("UPDATE capture_items SET status = 'applied', entity_type = 'memory', entity_id = ? WHERE id = ?").run(memory.id, item.id);
  }, clock(deps, now));
  return { memory: rowOf(db, memory.id), journal };
}

const filters = (db, { kind, project_id: project } = {}) => {
  const where = [];
  const args = [];
  if (kind !== undefined) {
    where.push('kind = ?');
    args.push(kindOf(kind));
  }
  if (project !== undefined) {
    where.push('project_id = ?');
    args.push(projectOf(db, project));
  }
  return { where, args };
};

/**
 * The newest first, PAGE a page. `before`: created_at of the last one seen; with `before_id`, its id,
 * so memories kept in one moment are read on from it, not skipped (review L8). → { memories, count }
 */
export function listMemories(db, { kind, project_id: project, limit = PAGE, before, before_id: beforeId } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw invalid('limit');
  if (before !== undefined && !Number.isInteger(before)) throw invalid('before');
  if (beforeId !== undefined && (typeof beforeId !== 'string' || before === undefined)) throw invalid('before_id');
  const { where, args } = filters(db, { kind, project_id: project });
  const count = db.prepare(`SELECT COUNT(*) AS n FROM memories${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`).get(...args).n;
  if (beforeId !== undefined) {
    // An id no longer there reads by the time alone (its rowid is NULL, so the second half is never true).
    where.push('(created_at < ? OR (created_at = ? AND rowid < (SELECT rowid FROM memories WHERE id = ?)))');
    args.push(before, before, beforeId);
  } else if (before !== undefined) {
    where.push('created_at < ?');
    args.push(before);
  }
  const memories = db.prepare(`SELECT ${VIEW} FROM memories${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...args, limit);
  return { memories, count };
}

/** The rows that match `query` by words (memory.js recall; `partial`: the last word as typed). Reading writes nothing. → { memories, count } */
export function findMemories(db, query, { kind, project_id: project, limit, partial } = {}) {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > RECALL_MAX)) throw invalid('limit');
  const { where, args } = filters(db, { kind, project_id: project });
  const rows = db.prepare(`SELECT ${VIEW} FROM memories${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`).all(...args);
  const { rows: memories, count } = recall(rows, String(query ?? ''), { limit, partial });
  return { memories, count };
}

/** Change a memory's text, kind or project as one act (memory.change); the same values write nothing. → { memory, journal | null } */
export function changeMemory(db, now, id, body, who, deps) {
  const row = rowOf(db, id);
  if (!row) throw new MemoryError('not_found', 'Not found');
  const next = {
    text: body?.text === undefined ? row.text : textOf(body.text),
    kind: body?.kind === undefined ? row.kind : kindOf(body.kind),
    project_id: body?.project_id === undefined ? row.project_id : projectOf(db, body.project_id),
  };
  if (next.text === row.text && next.kind === row.kind && next.project_id === row.project_id) return { memory: row, journal: null };
  const { journal } = act(db, { actor: who.actor, verb: 'memory.change', summary: SUMMARIES.change(next.kind), entity: { type: 'memory', id } },
    () => db.prepare('UPDATE memories SET text = @text, kind = @kind, project_id = @project_id, updated_at = @now WHERE id = @id').run({ ...next, now, id }), clock(deps, now));
  return { memory: rowOf(db, id), journal };
}

/** Delete a memory as one act (memory.delete), undone like any other. → { journal } */
export function deleteMemory(db, now, id, who, deps) {
  const row = rowOf(db, id);
  if (!row) throw new MemoryError('not_found', 'Not found');
  const { journal } = act(db, { actor: who.actor, verb: 'memory.delete', summary: SUMMARIES.delete(row.kind), entity: { type: 'memory', id } },
    () => db.prepare('DELETE FROM memories WHERE id = ?').run(id), clock(deps, now));
  return { journal };
}

/**
 * Forget a memory for good, in one transaction: the row (when it is still there: forgetting works after
 * a delete, or after its add was taken back), every image of it in journal_changes, and the sentence of
 * kind command it came from. A line about this memory alone (its add, change or delete, or the undo of
 * one) stays and says `forgotten` (not undoable); a line that also changed other rows (a project's
 * delete that released it) stays undoable, and its undo gives back the rest without it (review M4).
 * One audit line with no words. An inbox thought it came from is left. Not undoable.
 * → { journal } (the audit line)
 */
export function forgetMemory(db, now, id, who, deps) {
  return db.transaction(() => {
    const row = db.prepare('SELECT capture_id FROM memories WHERE id = ?').get(id);
    const images = db.prepare("SELECT entry_id, before, after FROM journal_changes WHERE tbl = 'memories' AND row_id = ?").all(id);
    if (!row && !images.length) throw new MemoryError('not_found', 'Not found');
    const sentences = new Set([row?.capture_id, ...images.flatMap((i) => [JSON.parse(i.before)?.capture_id, JSON.parse(i.after)?.capture_id])].filter(Boolean));
    db.prepare('DELETE FROM memories WHERE id = ?').run(id);
    db.prepare("DELETE FROM journal_changes WHERE tbl = 'memories' AND row_id = ?").run(id);
    const forgotten = db.prepare("UPDATE journal SET undoable = 0, why_not = 'forgotten' WHERE id = ? AND (verb LIKE 'memory.%' OR NOT EXISTS (SELECT 1 FROM journal_changes WHERE entry_id = ?))");
    for (const line of new Set(images.map((i) => i.entry_id))) forgotten.run(line, line);
    // Only a sentence that made or changed this memory (a line about it names it): never another command (review L4).
    for (const captureId of sentences) db.prepare("DELETE FROM captures WHERE id = ? AND kind = 'command' AND id IN (SELECT capture_id FROM journal WHERE entity_type = 'memory' AND entity_id = ?)").run(captureId, id);
    const journal = note(db, { actor: who.actor, kind: 'action', verb: 'memory.forget', summary: SUMMARIES.forget(), entity: { type: 'memory', id } }, clock(deps, now));
    return { journal };
  })();
}
