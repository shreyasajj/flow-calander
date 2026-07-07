import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, uid, getSettings, saveSettings, seedIfEmpty } from './db.js';
import { rebuildSchedule } from './scheduler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());

const PASSWORD = process.env.APP_PASSWORD || '';

app.get('/api/auth', (req, res) => res.json({ required: Boolean(PASSWORD) }));
app.post('/api/auth/login', (req, res) => {
  if (!PASSWORD) return res.json({ ok: true });
  if (req.body?.password === PASSWORD) return res.json({ ok: true, token: PASSWORD });
  res.status(401).json({ ok: false, error: 'Wrong password' });
});

app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/auth')) return next();
  if (PASSWORD && req.headers['x-auth-token'] !== PASSWORD) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
});

const PRIORITIES = new Set(['asap', 'high', 'medium', 'low']);
const STATUSES = new Set(['todo', 'in_progress', 'done']);

function respondWithSchedule(res, extra = {}) {
  const schedule = rebuildSchedule();
  res.json({ ...extra, schedule });
}

// ---------- Projects ----------
app.get('/api/projects', (req, res) => {
  res.json(db.prepare('SELECT * FROM projects ORDER BY created_at').all());
});
app.post('/api/projects', (req, res) => {
  const { name, color = '#6c5ce7' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'Name is required' });
  const project = { id: uid(), name: name.trim(), color, created_at: Date.now() };
  db.prepare('INSERT INTO projects (id, name, color, created_at) VALUES (?, ?, ?, ?)')
    .run(project.id, project.name, project.color, project.created_at);
  res.json(project);
});
app.patch('/api/projects/:id', (req, res) => {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.id);
  if (!project) return res.status(404).json({ error: 'Not found' });
  const name = req.body?.name?.trim() || project.name;
  const color = req.body?.color || project.color;
  db.prepare('UPDATE projects SET name = ?, color = ? WHERE id = ?').run(name, color, project.id);
  res.json({ ...project, name, color });
});
app.delete('/api/projects/:id', (req, res) => {
  db.prepare('UPDATE tasks SET project_id = NULL WHERE project_id = ?').run(req.params.id);
  db.prepare('DELETE FROM projects WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// ---------- Tasks ----------
function normalizeTask(body, existing = {}) {
  const t = {
    title: body.title?.trim() ?? existing.title,
    description: body.description ?? existing.description ?? '',
    project_id: body.project_id !== undefined ? body.project_id : existing.project_id ?? null,
    priority: body.priority ?? existing.priority ?? 'medium',
    duration_minutes: Math.max(15, Number(body.duration_minutes ?? existing.duration_minutes ?? 30)),
    min_chunk_minutes: Math.max(15, Number(body.min_chunk_minutes ?? existing.min_chunk_minutes ?? 30)),
    deadline_ts: body.deadline_ts !== undefined ? body.deadline_ts : existing.deadline_ts ?? null,
    status: body.status ?? existing.status ?? 'todo',
  };
  if (!t.title) throw new Error('Title is required');
  if (!PRIORITIES.has(t.priority)) throw new Error('Invalid priority');
  if (!STATUSES.has(t.status)) throw new Error('Invalid status');
  t.min_chunk_minutes = Math.min(t.min_chunk_minutes, t.duration_minutes);
  return t;
}

app.get('/api/tasks', (req, res) => {
  res.json(db.prepare('SELECT * FROM tasks ORDER BY created_at').all());
});
app.post('/api/tasks', (req, res) => {
  try {
    const t = normalizeTask(req.body || {});
    const task = { id: uid(), ...t, completed_at: null, created_at: Date.now() };
    db.prepare(`INSERT INTO tasks (id, title, description, project_id, priority, duration_minutes,
      min_chunk_minutes, deadline_ts, status, completed_at, created_at)
      VALUES (@id, @title, @description, @project_id, @priority, @duration_minutes,
      @min_chunk_minutes, @deadline_ts, @status, @completed_at, @created_at)`).run(task);
    respondWithSchedule(res, { task });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.patch('/api/tasks/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  try {
    const t = normalizeTask(req.body || {}, existing);
    const completed_at = t.status === 'done' ? existing.completed_at ?? Date.now() : null;
    db.prepare(`UPDATE tasks SET title=@title, description=@description, project_id=@project_id,
      priority=@priority, duration_minutes=@duration_minutes, min_chunk_minutes=@min_chunk_minutes,
      deadline_ts=@deadline_ts, status=@status, completed_at=@completed_at WHERE id=@id`)
      .run({ ...t, completed_at, id: existing.id });
    respondWithSchedule(res, { task: { ...existing, ...t, completed_at } });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.delete('/api/tasks/:id', (req, res) => {
  db.prepare('DELETE FROM tasks WHERE id = ?').run(req.params.id);
  respondWithSchedule(res);
});

// ---------- Events ----------
app.get('/api/events', (req, res) => {
  res.json(db.prepare('SELECT * FROM events ORDER BY start_ts').all());
});
app.post('/api/events', (req, res) => {
  const { title, start_ts, end_ts, color = '#0984e3' } = req.body || {};
  if (!title?.trim() || !Number.isFinite(start_ts) || !Number.isFinite(end_ts) || end_ts <= start_ts) {
    return res.status(400).json({ error: 'Title, start and end (after start) are required' });
  }
  const event = { id: uid(), title: title.trim(), start_ts, end_ts, color, created_at: Date.now() };
  db.prepare('INSERT INTO events (id, title, start_ts, end_ts, color, created_at) VALUES (@id, @title, @start_ts, @end_ts, @color, @created_at)').run(event);
  respondWithSchedule(res, { event });
});
app.patch('/api/events/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM events WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const e = {
    title: req.body?.title?.trim() || existing.title,
    start_ts: Number.isFinite(req.body?.start_ts) ? req.body.start_ts : existing.start_ts,
    end_ts: Number.isFinite(req.body?.end_ts) ? req.body.end_ts : existing.end_ts,
    color: req.body?.color || existing.color,
  };
  if (e.end_ts <= e.start_ts) return res.status(400).json({ error: 'End must be after start' });
  db.prepare('UPDATE events SET title=@title, start_ts=@start_ts, end_ts=@end_ts, color=@color WHERE id=@id')
    .run({ ...e, id: existing.id });
  respondWithSchedule(res, { event: { ...existing, ...e } });
});
app.delete('/api/events/:id', (req, res) => {
  db.prepare('DELETE FROM events WHERE id = ?').run(req.params.id);
  respondWithSchedule(res);
});

// ---------- Settings & schedule ----------
app.get('/api/settings', (req, res) => res.json(getSettings()));
app.put('/api/settings', (req, res) => {
  const current = getSettings();
  const next = {
    ...current,
    ...(req.body || {}),
    horizonDays: Math.min(60, Math.max(1, Number(req.body?.horizonDays ?? current.horizonDays))),
    workHours: { ...current.workHours, ...(req.body?.workHours || {}) },
  };
  saveSettings(next);
  respondWithSchedule(res, { settings: next });
});

app.get('/api/schedule', (req, res) => res.json(rebuildSchedule()));

// ---------- Static frontend ----------
const webDist = path.resolve(__dirname, '../../web/dist');
app.use(express.static(webDist));
app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile(path.join(webDist, 'index.html')));

seedIfEmpty();
const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => console.log(`Flow Calendar running on http://localhost:${PORT}`));
