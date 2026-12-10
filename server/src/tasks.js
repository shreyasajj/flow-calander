// Task validation and insertion, shared by the task API, federation and captures.

export const PRIORITIES = new Set(['asap', 'high', 'medium', 'low']);
export const STATUSES = new Set(['todo', 'in_progress', 'done']);
export const CATEGORIES = new Set(['work', 'personal']);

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

/** Insert a task row. Returns the stored task ({ id, …fields, completed_at: null, created_at }). */
export function insertTask(db, fields, { id, now }) {
  const task = { id, ...fields, completed_at: null, created_at: now };
  db.prepare(`INSERT INTO tasks (id, title, description, project_id, priority, duration_minutes,
      min_chunk_minutes, deadline_ts, status, category, completed_at, created_at)
      VALUES (@id, @title, @description, @project_id, @priority, @duration_minutes,
      @min_chunk_minutes, @deadline_ts, @status, @category, @completed_at, @created_at)`).run(task);
  return task;
}
