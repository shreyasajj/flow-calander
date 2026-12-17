// Projects found by name or created on demand. Takes the database as an argument; never imports ./db.js.

export const PROJECT_COLORS = ['#6c5ce7', '#00b894', '#e17055', '#0984e3', '#e84393', '#fdcb6e', '#00cec9', '#a29bfe'];

/**
 * Whether two project names are the same, whatever the capitalisation, also of non-ASCII letters
 * (SQLite's lower() changes ASCII letters only). The assistant matches names the same way.
 */
export const sameProjectName = (a, b) => a.toLowerCase() === b.toLowerCase();

/** States of a project that is over: a task is never filed under one by its name (review H2). */
export const CLOSED_STATES = new Set(['done', 'dropped']);
/** Whether a task may be filed under `p` by its name: it is not finished or dropped. */
export const openByName = (p) => !CLOSED_STATES.has(p.status);

/** The project named `name` (see sameProjectName) that is not finished or dropped, or undefined. */
export const openProjectNamed = (db, name) => db.prepare('SELECT * FROM projects ORDER BY created_at').all().find((p) => openByName(p) && sameProjectName(p.name, name));

/**
 * The project named `name` that is not finished or dropped, created when there is none: active, as a
 * project made with a task always was, or in `status` (Phase 9: 'idea', asked at the limit). → the stored row
 */
export function findOrCreateProject(db, name, { makeId, now, pick = Math.random, status }) {
  const existing = openProjectNamed(db, name);
  if (existing) return existing;
  const project = { id: makeId(), name, color: PROJECT_COLORS[Math.floor(pick() * PROJECT_COLORS.length)], created_at: now };
  if (status) db.prepare('INSERT INTO projects (id, name, color, created_at, status, status_at) VALUES (@id, @name, @color, @created_at, @status, @created_at)').run({ ...project, status });
  else db.prepare('INSERT INTO projects (id, name, color, created_at) VALUES (@id, @name, @color, @created_at)').run(project);
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(project.id);
}
