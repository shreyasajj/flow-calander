// Projects found by name or created on demand. Takes the database as an argument; never imports ./db.js.

export const PROJECT_COLORS = ['#6c5ce7', '#00b894', '#e17055', '#0984e3', '#e84393', '#fdcb6e', '#00cec9', '#a29bfe'];

/**
 * Whether two project names are the same, whatever the capitalisation, also of non-ASCII letters
 * (SQLite's lower() changes ASCII letters only). The assistant matches names the same way.
 */
export const sameProjectName = (a, b) => a.toLowerCase() === b.toLowerCase();

/** The project named `name` (see sameProjectName), created when there is none (active). → the stored row */
export function findOrCreateProject(db, name, { makeId, now, pick = Math.random }) {
  const existing = db.prepare('SELECT * FROM projects ORDER BY created_at').all().find((p) => sameProjectName(p.name, name));
  if (existing) return existing;
  const project = { id: makeId(), name, color: PROJECT_COLORS[Math.floor(pick() * PROJECT_COLORS.length)], created_at: now };
  db.prepare('INSERT INTO projects (id, name, color, created_at) VALUES (@id, @name, @color, @created_at)').run(project);
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(project.id);
}
