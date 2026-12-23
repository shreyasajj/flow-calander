// The task update of PATCH /api/tasks/:id (docs/superpowers/plans/2026-12-17-phase-9.md, Task 5),
// moved here from index.js unchanged so that the route and a sentence make the same write. Takes db,
// now and deps; never imports ./db.js.
import { normalizeTask, normalizePlanning, normalizeTravel, normalizeContext } from './tasks.js';
import { waitFields, WaitError, waitSummary, followUpSummary, releaseSummary } from './waiting.js';
import { quoted } from './journal.js';
import { closeFor } from './focus-sessions.js';
import { actOn, replan } from './scheduler.js';

export { WaitError };

/**
 * Every task field a client may set: normalizeTask's, the planning fields, travel, the kind of
 * activity and what it waits on (Phase 8b: waiting.js waitFields; a body naming none of the four
 * changes none of them), validated. Throws Error, or WaitError with `fields`.
 */
export function taskFromBody(db, body, existing = {}, now = Date.now()) {
  /** The rows a new after_task_id is checked against, read by primary key (waiting.js chainRefusal). */
  const taskByKey = { get: (id) => db.prepare('SELECT id, status, after_task_id FROM tasks WHERE id = ?').get(id) };
  const t = normalizeTask(body, existing);
  return {
    ...t, ...normalizePlanning(body, existing, t.deadline_ts), ...normalizeTravel(body, existing), ...normalizeContext(body, existing),
    ...waitFields(existing, body, now, taskByKey),
  };
}

/** A task's fields as a line names them when they change. */
const FIELD_WORDS = {
  title: 'title', description: 'notes', project_id: 'project', priority: 'priority', duration_minutes: 'estimate',
  min_chunk_minutes: 'smallest piece', deadline_ts: 'deadline', deadline_kind: 'deadline', earliest_start_ts: 'start date',
  category: 'category', commitment: 'commitment', done_minutes: 'time done', travel_before_minutes: 'travel',
  travel_after_minutes: 'travel', context: 'kind of activity', status: 'status',
  waiting_on: 'waiting', follow_up_ts: 'waiting', after_task_id: 'waiting',
};
const WAIT_FIELDS = new Set(['waiting_on', 'follow_up_ts', 'after_task_id']);
/**
 * What a task edit was, as a verb and a summary: marked done, open again; a change of what it waits on
 * alone (Phase 8b): task.release when nothing waits after it, else task.wait; or the fields changed in
 * words ("waiting" among them when a wait rode along).
 */
export function taskEdit(db, existing, next) {
  if (next.status === 'done' && existing.status !== 'done') return { verb: 'task.done', summary: `${quoted(next.title)} marked done` };
  if (existing.status === 'done' && next.status !== 'done') return { verb: 'task.reopen', summary: `${quoted(next.title)} open again` };
  const changed = Object.keys(FIELD_WORDS).filter((k) => k in next && (existing[k] ?? null) !== (next[k] ?? null));
  if (changed.length && changed.every((k) => WAIT_FIELDS.has(k))) return waitEdit(db, existing, next);
  const words = [...new Set(changed.map((k) => FIELD_WORDS[k]))];
  return { verb: 'task.update', summary: `${quoted(next.title)} changed${words.length ? `: ${words.join(', ')}` : ''}` };
}
/** The title of the task `id` names while that one is open (a wait on it is in force), else null. */
const awaitedTitle = (db, id) => (id == null ? null : db.prepare("SELECT title FROM tasks WHERE id = ? AND status IN ('todo', 'in_progress')").get(id)?.title ?? null);
/**
 * A change of the wait alone: "‘Report’ waits on Sam", "Follow-up for ‘Report’ on Friday 18 December",
 * "‘Report’ no longer waits" (also when the task it was after is done or deleted: nothing waits after it).
 */
function waitEdit(db, existing, next) {
  const after = awaitedTitle(db, next.after_task_id);
  if (next.waiting_on === null && after === null) return { verb: 'task.release', summary: releaseSummary(next.title) };
  const same = (existing.waiting_on ?? null) === next.waiting_on && (existing.after_task_id ?? null) === next.after_task_id;
  if (same) return { verb: 'task.wait', summary: next.follow_up_ts === null ? `No follow-up for ${quoted(next.title)}` : followUpSummary(next.title, next.follow_up_ts) };
  return { verb: 'task.wait', summary: waitSummary({ title: next.title, on: next.waiting_on, after }) };
}

/**
 * The update of a task from `body`, as PATCH /api/tasks/:id makes it, in one transaction: marked done
 * while its focus session runs, the session is closed first (a fact with its own line before this
 * act) and the minutes it ran counted; the same task again writes nothing. `act(meta, write)` writes
 * the act (the route's acting, or actOn for a sentence) and returns its { value, journal, link, owe }.
 * deps: the planner's deps (closeFor's). `actor`: whose session close it is. `edit` (Phase 9): the
 * line's { verb, summary } when the caller names the change (else taskEdit's).
 * → { same: task } | { task, acted }. Throws Error or WaitError for a value refused (nothing written).
 */
export function changeTask(db, now, deps, existing, body, { act, actor, edit }) {
  taskFromBody(db, body, existing, now); // a request refused counts nothing
  // One transaction: a refused act leaves the session as it was.
  return db.transaction(() => {
    let task = existing;
    let given = body;
    // Marked done while its focus session runs: the minutes it ran are counted first, as a fact
    // with its own line before this act (an undo of "done" never takes them back), and the session ends.
    if (given.status === 'done' && task.status !== 'done' && closeFor(db, now, task.id, { deps, actor })) {
      const settled = db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
      if (given.done_minutes === undefined || given.done_minutes === task.done_minutes) given = { ...given, done_minutes: settled.done_minutes };
      task = settled;
    }
    const t = taskFromBody(db, given, task, now);
    const completed_at = t.status === 'done' ? task.completed_at ?? now : null;
    // done_minutes is what was done as of done_at: the planner counts a block in progress from then on.
    const done_at = t.done_minutes !== task.done_minutes ? now : task.done_at;
    // The same task again (a save of what is stored): nothing is written, no version moves (§4c.1).
    if (Object.keys(t).every((k) => (task[k] ?? null) === (t[k] ?? null)) && completed_at === task.completed_at) return { same: task };
    const written = { completed_at, done_at, updated_at: now, version: task.version + 1 };
    const acted = act({ ...(edit ?? taskEdit(db, task, t)), entity: { type: 'task', id: task.id } }, () => db.prepare(`UPDATE tasks SET title=@title, description=@description, project_id=@project_id,
      priority=@priority, duration_minutes=@duration_minutes, min_chunk_minutes=@min_chunk_minutes,
      deadline_ts=@deadline_ts, status=@status, category=@category, completed_at=@completed_at,
      deadline_kind=@deadline_kind, earliest_start_ts=@earliest_start_ts, commitment=@commitment,
      done_minutes=@done_minutes, done_at=@done_at, travel_before_minutes=@travel_before_minutes,
      travel_after_minutes=@travel_after_minutes, context=@context, waiting_on=@waiting_on, waiting_since=@waiting_since,
      follow_up_ts=@follow_up_ts, after_task_id=@after_task_id, updated_at=@updated_at, version=@version WHERE id=@id`)
      .run({ ...t, ...written, id: task.id }));
    return { task: { ...task, ...t, ...written }, acted };
  })();
}

/**
 * changeTask as one act of `who` ({ actor, captureId }: a sentence), planned again at once as the
 * page's edit is (a replan that fails leaves the plan marked to be made again by the tick).
 * → { task, journal } (journal null: the same task again, nothing written)
 */
export function changeTaskBy(db, now, deps, existing, body, who, edit) {
  const out = changeTask(db, now, deps, existing, body, { act: (meta, write) => actOn(db, { ...meta, actor: who.actor, captureId: who.captureId }, write, { makeId: deps.makeId, now: () => now }), actor: who.actor, edit });
  if (out.same) return { task: out.same, journal: null };
  try {
    out.acted.link(replan(db, 'task.changed', now, deps, { inputsChanged: true }));
  } catch {
    // replan has marked the plan to be made again (kv plan_dirty), as after the page's edit.
  }
  return { task: out.task, journal: out.acted.journal };
}
