import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new Database(path.join(DATA_DIR, 'flow.db'));
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#6c5ce7',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  priority TEXT NOT NULL DEFAULT 'medium',
  duration_minutes INTEGER NOT NULL DEFAULT 30,
  min_chunk_minutes INTEGER NOT NULL DEFAULT 30,
  deadline_ts INTEGER,
  status TEXT NOT NULL DEFAULT 'todo',
  completed_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  start_ts INTEGER NOT NULL,
  end_ts INTEGER NOT NULL,
  color TEXT NOT NULL DEFAULT '#0984e3',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS schedule_blocks (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  start_ts INTEGER NOT NULL,
  end_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

export const uid = () => crypto.randomBytes(8).toString('hex');

const DEFAULT_SETTINGS = {
  horizonDays: 14,
  workHours: {
    mon: { enabled: true, start: '09:00', end: '17:00' },
    tue: { enabled: true, start: '09:00', end: '17:00' },
    wed: { enabled: true, start: '09:00', end: '17:00' },
    thu: { enabled: true, start: '09:00', end: '17:00' },
    fri: { enabled: true, start: '09:00', end: '17:00' },
    sat: { enabled: false, start: '10:00', end: '14:00' },
    sun: { enabled: false, start: '10:00', end: '14:00' },
  },
};

export function getSettings() {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('app');
  if (!row) return structuredClone(DEFAULT_SETTINGS);
  const saved = JSON.parse(row.value);
  return { ...structuredClone(DEFAULT_SETTINGS), ...saved, workHours: { ...DEFAULT_SETTINGS.workHours, ...(saved.workHours || {}) } };
}

export function saveSettings(settings) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run('app', JSON.stringify(settings));
}

export function seedIfEmpty() {
  const seeded = db.prepare('SELECT value FROM settings WHERE key = ?').get('seeded');
  if (seeded) return;
  const now = Date.now();
  const projectId = uid();
  db.prepare('INSERT INTO projects (id, name, color, created_at) VALUES (?, ?, ?, ?)')
    .run(projectId, 'Getting Started', '#6c5ce7', now);

  const day = 24 * 60 * 60 * 1000;
  const insertTask = db.prepare(`INSERT INTO tasks
    (id, title, description, project_id, priority, duration_minutes, min_chunk_minutes, deadline_ts, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'todo', ?)`);
  insertTask.run(uid(), 'Explore Flow Calendar', 'Click a task block on the calendar to edit it. The scheduler replans your week automatically after every change.', projectId, 'high', 30, 30, now + day, now);
  insertTask.run(uid(), 'Set your work hours', 'Open Settings and tell Flow when you work — tasks are only scheduled inside these hours.', projectId, 'medium', 30, 30, now + 2 * day, now);
  insertTask.run(uid(), 'Add your first real task', 'Give it a duration, a deadline and a priority. Flow finds the best slot for it.', projectId, 'medium', 60, 30, now + 3 * day, now);

  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('seeded', '1');
}
