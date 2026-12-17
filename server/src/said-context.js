// What "that" is, and a question Flow asked (docs/superpowers/plans/2026-12-17-phase-9.md, Task 3):
// one small value in kv (`said_context`), on any device. Bookkeeping, not the owner's data: written
// uncounted (it moves no revision and is no line of the journal). Takes db and now.
import { getKv, setKv } from './plan-store.js';
import { uncounted } from './journal.js';
import { theOne } from './nudge-voice.js';

export const KEY = 'said_context';
/** How long the thing last named is "that": the window "undo that" has (intents.js SAID_UNDO_MS). */
export const SUBJECT_MS = 15 * 60 * 1000;
/** How long a question waits for its answer. */
export const PENDING_MS = 2 * 60 * 1000;

/** The context as stored, or null. */
export function readContext(db) {
  const raw = getKv(db, KEY);
  if (raw === undefined) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const OPEN = "status IN ('todo', 'in_progress')";

/**
 * The thing "that" means now: { type: 'task', id, title } (an open task), { type: 'event', id } (said
 * only to refuse), or null. A nudge said with sound after the newest sentence, while it is the one a
 * short answer answers: its task, or none. Else the stored subject while now − at ≤ SUBJECT_MS; for a
 * thought, the one task it made once it is sorted.
 */
export function subjectOf(db, now) {
  const ctx = readContext(db);
  // A nudge said with sound after the newest sentence (nudge-voice.js theOne) is what was last named
  // (review H2): its task, or, when it is about no task, nothing.
  const one = theOne(db, now);
  if (one && (!ctx || one.sent_at > ctx.at)) return one.subject_type === 'task' ? openTask(db, one.subject_id) : null;
  if (!ctx || now - ctx.at > SUBJECT_MS || now < ctx.at) return null;
  let subject = ctx.subject;
  if (!subject && ctx.capture_id) {
    const made = db.prepare("SELECT entity_id AS id FROM capture_items WHERE capture_id = ? AND status = 'applied' AND entity_type = 'task'").all(ctx.capture_id);
    subject = made.length === 1 ? { type: 'task', id: made[0].id } : null;
  }
  if (!subject) return null;
  if (subject.type === 'event') return db.prepare('SELECT 1 FROM events WHERE id = ?').get(subject.id) ? { type: 'event', id: subject.id } : null;
  return openTask(db, subject.id);
}

/** The open task `id` as a subject, or null. */
function openTask(db, id) {
  const task = db.prepare(`SELECT id, title FROM tasks WHERE id = ? AND ${OPEN}`).get(id);
  return task ? { type: 'task', id: task.id, title: task.title } : null;
}

/** The question waiting for its answer: { intent, text, options, until }, or null once it has lapsed. */
export function pendingOf(db, now) {
  const pending = readContext(db)?.pending;
  return pending && now <= pending.until ? pending : null;
}

/** Store the context of the newest sentence (uncounted). */
export function remember(db, now, { captureId, subject = null, pending = null }) {
  uncounted(db, () => setKv(db, KEY, JSON.stringify({ capture_id: captureId, at: now, subject, pending })));
}

/** Forget the question, keep the rest (uncounted). */
export function clearPending(db) {
  const ctx = readContext(db);
  if (!ctx?.pending) return;
  uncounted(db, () => setKv(db, KEY, JSON.stringify({ ...ctx, pending: null })));
}

/** Intents whose one named item is "that" (the answer names one task, or acts on one). */
const NAMES_ONE = new Set(['next_action', 'whats_next', 'resume', 'energy_low', 'energy_normal', 'easy_now']);

/**
 * The subject an answer sets: the task of the act's line when the command wrote; the one task (or
 * event) its items name when it names exactly one; else null.
 */
export function subjectOfAnswer(intent, results, line) {
  if (line?.entity?.type === 'task') return { type: 'task', id: line.entity.id };
  const answer = results?.find((r) => r.type === 'answer');
  if (!answer || !(NAMES_ONE.has(intent) || intent.startsWith('focus_') || intent.startsWith('wait_') || intent.startsWith('task_'))) return null;
  if (intent === 'resume') return answer.data?.task_id ? { type: 'task', id: answer.data.task_id } : null;
  const items = answer.items ?? [];
  return items.length === 1 ? { type: items[0].type, id: items[0].id } : null;
}
