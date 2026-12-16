// Projects over HTTP: the list, a project added, renamed or recoloured, and deleted (its tasks are
// kept, without it). Full sign-in only. Every write is one act of the journal (`acting`, index.js).
import { quoted } from '../journal.js';

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, uid, acting }} deps   uid() → a new id; acting(req, res, meta, fn) → { journal } (index.js)
 */
export function installProjects(app, { db, uid, acting }) {
  app.get('/api/projects', (req, res) => {
    res.json(db.prepare('SELECT * FROM projects ORDER BY created_at').all());
  });
  app.post('/api/projects', (req, res) => {
    const { name, color = '#6c5ce7' } = req.body || {};
    if (!name?.trim()) return res.status(400).json({ error: 'Name is required' });
    const project = { id: uid(), name: name.trim(), color, created_at: Date.now() };
    const { journal } = acting(req, res, { verb: 'project.create', summary: `Project ${quoted(project.name)} added`, entity: { type: 'project', id: project.id } },
      () => db.prepare('INSERT INTO projects (id, name, color, created_at) VALUES (?, ?, ?, ?)').run(project.id, project.name, project.color, project.created_at));
    res.json({ ...project, journal });
  });
  app.patch('/api/projects/:id', (req, res) => {
    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.id);
    if (!project) return res.status(404).json({ error: 'Not found' });
    const name = req.body?.name?.trim() || project.name;
    const color = req.body?.color || project.color;
    if (name === project.name && color === project.color) {
      res.locals.journaled = true;
      return res.json({ ...project, journal: null });
    }
    const { journal } = acting(req, res, { verb: 'project.update', summary: `Project ${quoted(name)} changed`, entity: { type: 'project', id: project.id } },
      () => db.prepare('UPDATE projects SET name = ?, color = ? WHERE id = ?').run(name, color, project.id));
    res.json({ ...project, name, color, journal });
  });
  app.delete('/api/projects/:id', (req, res) => {
    const project = db.prepare('SELECT name FROM projects WHERE id = ?').get(req.params.id);
    const { journal } = acting(req, res, { verb: 'project.delete', summary: () => `Project ${quoted(project.name)} deleted`, entity: { type: 'project', id: req.params.id } }, () => {
      // Unassigning is a change to each task: a device holding the old version is told.
      db.prepare('UPDATE tasks SET project_id = NULL, version = version + 1, updated_at = ? WHERE project_id = ?').run(Date.now(), req.params.id);
      db.prepare('DELETE FROM projects WHERE id = ?').run(req.params.id);
    });
    res.json({ ok: true, journal });
  });
}
