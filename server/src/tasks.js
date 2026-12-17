// Task validation and insertion, shared by the task API, federation and captures.
import { CONTEXTS } from './profile.js';

export const PRIORITIES = new Set(['asap', 'high', 'medium', 'low']);
export const STATUSES = new Set(['todo', 'in_progress', 'done']);
export const CATEGORIES = new Set(['work', 'personal']);
export const DEADLINE_KINDS = new Set(['hard', 'soft']);
export const COMMITMENTS = new Set(['self', 'external']);

/** Validate and default task fields. Throws Error('Title is required' | 'Invalid priority' | 'Invalid status' | 'Invalid category'). */
export function normalizeTask(body, existing = {}) {
  const t = {
    title: body.title?.trim() ?? existing.title,
    description: body.description ?? existing.description ?? '',
    project_id: body.project_id !== undefined ? body.project_id : existing.project_id ?? null,
    priority: body.priority ?? existing.priority ?? 'medium',
    duration_minutes: Math.max(15, Number(body.duration_minutes ?? existing.duration_minutes ?? 30)),
    min_chunk_minutes: Math.max(15, Number(body.min_chunk_minutes ?? existing.min_chunk_minutes ?? 30)),
    deadline_ts: body.deadline_ts !== undefined ? body.deadline_ts : existing.deadline_ts ?? null,
    status: body.status ?? existing.status ?? 'todo',
    category: body.category ?? existing.category ?? 'work',
  };
  if (!t.title) throw new Error('Title is required');
  if (!PRIORITIES.has(t.priority)) throw new Error('Invalid priority');
  if (!STATUSES.has(t.status)) throw new Error('Invalid status');
  if (!CATEGORIES.has(t.category)) throw new Error('Invalid category');
  t.min_chunk_minutes = Math.min(t.min_chunk_minutes, t.duration_minutes);
  return t;
}

/**
 * Validate and default the planning fields, from the body or the existing row; `deadline` is the
 * task's deadline after this change (a deadline kind means nothing without one, so it is then
 * soft). A field the body does not mention keeps its stored value, so an older client's edit
 * changes none of them. Throws Error('Invalid deadline kind' | 'Invalid earliest start' |
 * 'Invalid commitment' | 'Invalid done minutes').
 * → { deadline_kind, earliest_start_ts, commitment, done_minutes }
 */
export function normalizePlanning(body, existing, deadline) {
  const pick = (key, fallback) => (body[key] !== undefined ? body[key] : existing[key] ?? fallback);
  const p = {
    deadline_kind: pick('deadline_kind', 'soft'),
    earliest_start_ts: pick('earliest_start_ts', null),
    commitment: pick('commitment', 'self'),
    done_minutes: pick('done_minutes', 0),
  };
  if (!DEADLINE_KINDS.has(p.deadline_kind)) throw new Error('Invalid deadline kind');
  if (p.earliest_start_ts !== null && !Number.isFinite(p.earliest_start_ts)) throw new Error('Invalid earliest start');
  // Stored for later phases (P7); it changes nothing in planning yet.
  if (!COMMITMENTS.has(p.commitment)) throw new Error('Invalid commitment');
  if (!Number.isInteger(p.done_minutes) || p.done_minutes < 0) throw new Error('Invalid done minutes');
  if (deadline == null) p.deadline_kind = 'soft';
  return p;
}

/** The most minutes of travel before or after a task or an event. */
export const MAX_TRAVEL_MINUTES = 240;

/**
 * The way there and back of a task or an event, in whole minutes 0–240: a field not mentioned keeps
 * its value (or 0). → { travel_before_minutes, travel_after_minutes }; throws on anything else.
 */
export function normalizeTravel(body, existing = {}) {
  const out = {};
  for (const key of ['travel_before_minutes', 'travel_after_minutes']) {
    const value = body[key] !== undefined ? body[key] : existing[key] ?? 0;
    if (!Number.isInteger(value) || value < 0 || value > MAX_TRAVEL_MINUTES) throw new Error(`Invalid ${key.replace(/_/g, ' ')}`);
    out[key] = value;
  }
  return out;
}

/**
 * The kind of activity of a task: one of CONTEXTS, or null (unknown). A field not mentioned keeps its
 * value (or null). → { context }; throws Error('Invalid context') on anything else.
 */
export function normalizeContext(body, existing = {}) {
  const context = body.context !== undefined ? body.context : existing.context ?? null;
  if (context !== null && !CONTEXTS.includes(context)) throw new Error('Invalid context');
  return { context };
}

/**
 * Insert a task row. `fields` from normalizeTask, with or without normalizePlanning's, travel and a
 * context (missing ones get their defaults). Returns the stored task: every column of the row.
 */
export function insertTask(db, fields, { id, now }) {
  const task = {
    id, ...fields, ...normalizePlanning({}, fields, fields.deadline_ts), ...normalizeTravel({}, fields), ...normalizeContext({}, fields),
    completed_at: null, created_at: now, updated_at: now, version: 1, done_at: null,
    // What it waits on (Phase 8b, waiting.js waitFields): nothing unless the request named it.
    waiting_on: fields.waiting_on ?? null, waiting_since: fields.waiting_since ?? null, follow_up_ts: fields.follow_up_ts ?? null, after_task_id: fields.after_task_id ?? null,
  };
  db.prepare(`INSERT INTO tasks (id, title, description, project_id, priority, duration_minutes,
      min_chunk_minutes, deadline_ts, status, category, completed_at, created_at, deadline_kind,
      earliest_start_ts, commitment, done_minutes, updated_at, version, done_at, travel_before_minutes, travel_after_minutes, context,
      waiting_on, waiting_since, follow_up_ts, after_task_id)
      VALUES (@id, @title, @description, @project_id, @priority, @duration_minutes,
      @min_chunk_minutes, @deadline_ts, @status, @category, @completed_at, @created_at, @deadline_kind,
      @earliest_start_ts, @commitment, @done_minutes, @updated_at, @version, @done_at, @travel_before_minutes, @travel_after_minutes, @context,
      @waiting_on, @waiting_since, @follow_up_ts, @after_task_id)`).run(task);
  return task;
}
