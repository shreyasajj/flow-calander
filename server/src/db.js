import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataDir, isValidTimeZone } from './config.js';

const DATA_DIR = dataDir(process.env, process.cwd());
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
CREATE TABLE IF NOT EXISTS calendar_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'ics',
  url TEXT NOT NULL,
  username TEXT,
  password TEXT,
  last_sync_ts INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS buddies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  message TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'info',
  read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS event_series (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#0984e3',
  start_minute INTEGER NOT NULL,
  duration_minutes INTEGER NOT NULL,
  freq TEXT NOT NULL,
  interval INTEGER NOT NULL DEFAULT 1,
  days TEXT NOT NULL DEFAULT '',
  start_day TEXT NOT NULL,
  until_day TEXT,
  fixed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS series_exceptions (
  series_id TEXT NOT NULL,
  day TEXT NOT NULL,
  PRIMARY KEY (series_id, day)
);
CREATE TABLE IF NOT EXISTS pushed_blocks (
  uid TEXT NOT NULL,
  source_id TEXT NOT NULL,
  href TEXT NOT NULL,
  start_ts INTEGER NOT NULL,
  end_ts INTEGER NOT NULL,
  title TEXT NOT NULL,
  PRIMARY KEY (uid, source_id)
);
`);

function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
ensureColumn('events', 'all_day', 'all_day INTEGER NOT NULL DEFAULT 0');
ensureColumn('events', 'source_id', 'source_id TEXT');
ensureColumn('events', 'external_uid', 'external_uid TEXT');
ensureColumn('calendar_sources', 'push_enabled', 'push_enabled INTEGER NOT NULL DEFAULT 0');
ensureColumn('tasks', 'category', "category TEXT NOT NULL DEFAULT 'work'");
// Occurrences of a repeating event are ordinary event rows tied to their series.
ensureColumn('events', 'series_id', 'series_id TEXT');
ensureColumn('events', 'occurrence_day', 'occurrence_day TEXT');
ensureColumn('events', 'preferred_start_ts', 'preferred_start_ts INTEGER');
ensureColumn('events', 'conflict', 'conflict INTEGER NOT NULL DEFAULT 0');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS events_series_day ON events (series_id, occurrence_day) WHERE series_id IS NOT NULL');

export const uid = () => crypto.randomBytes(8).toString('hex');
export const newSecret = () => crypto.randomBytes(16).toString('hex');

const DEFAULT_SETTINGS = {
  // The zone Flow plans in (work hours, repeat times, "today"). Starts as the server's TZ;
  // with autoTimeZone, the app switches it to the zone of the device you're using.
  // (Node reports "Etc/Unknown" when it can't tell, hence the UTC fallback.)
  timeZone: [process.env.TZ, Intl.DateTimeFormat().resolvedOptions().timeZone, 'UTC'].find(isValidTimeZone),
  autoTimeZone: true,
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
  personalHours: {
    mon: { enabled: true, start: '17:30', end: '21:30' },
    tue: { enabled: true, start: '17:30', end: '21:30' },
    wed: { enabled: true, start: '17:30', end: '21:30' },
    thu: { enabled: true, start: '17:30', end: '21:30' },
    fri: { enabled: true, start: '17:30', end: '21:30' },
    sat: { enabled: true, start: '09:00', end: '19:00' },
    sun: { enabled: true, start: '09:00', end: '19:00' },
  },
  ollama: {
    url: process.env.OLLAMA_URL || 'http://localhost:11434',
    model: process.env.OLLAMA_MODEL || 'llama3.2',
  },
  whisper: {
    url: process.env.WHISPER_URL || '',
    model: process.env.WHISPER_MODEL || 'whisper-1',
    // Text-to-speech on the same server (OpenAI-compatible /v1/audio/speech), for spoken replies.
    ttsModel: process.env.TTS_MODEL || 'speaches-ai/Kokoro-82M-v1.0-ONNX',
    ttsVoice: process.env.TTS_VOICE || 'af_heart',
  },
};

/** The settings a fresh install starts with (from env vars where set). */
export function defaultSettings() {
  return structuredClone(DEFAULT_SETTINGS);
}

export function getSettings() {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('app');
  const base = structuredClone(DEFAULT_SETTINGS);
  if (!row) return base;
  const saved = JSON.parse(row.value);
  return {
    ...base,
    ...saved,
    workHours: { ...base.workHours, ...(saved.workHours || {}) },
    personalHours: { ...base.personalHours, ...(saved.personalHours || {}) },
    ollama: { ...base.ollama, ...(saved.ollama || {}) },
    whisper: { ...base.whisper, ...(saved.whisper || {}) },
  };
}

/** Plan in `tz` from now on: Node re-reads TZ, so every local-time calculation follows. */
export function applyTimeZone(tz) {
  process.env.TZ = tz;
}

export function getFeedToken() {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'feed_token'").get();
  if (row) return row.value;
  const token = newSecret();
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('feed_token', token);
  return token;
}

export function rotateFeedToken() {
  const token = newSecret();
  db.prepare("INSERT INTO settings (key, value) VALUES ('feed_token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(token);
  return token;
}

export function saveSettings(settings) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run('app', JSON.stringify(settings));
}

export function notify(message, kind = 'info') {
  db.prepare('INSERT INTO notifications (id, message, kind, read, created_at) VALUES (?, ?, ?, 0, ?)')
    .run(uid(), message, kind, Date.now());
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
    (id, title, description, project_id, priority, duration_minutes, min_chunk_minutes, deadline_ts, status, category, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'todo', ?, ?)`);
  insertTask.run(uid(), 'Explore Flow Calendar', 'Click a task block on the calendar to edit it. The scheduler replans your week automatically after every change.', projectId, 'high', 30, 30, now + day, 'work', now);
  insertTask.run(uid(), 'Set your work & personal hours', 'Open Settings and tell Flow when you work and when you have personal time — work tasks go into work hours, home tasks into evenings and weekends.', projectId, 'medium', 30, 30, now + 2 * day, 'work', now);
  insertTask.run(uid(), 'Try a personal task', 'This one is 🏠 Personal, so Flow schedules it in your evening or weekend hours — grocery runs, workouts, family time all live here.', projectId, 'medium', 60, 30, now + 3 * day, 'personal', now);

  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('seeded', '1');
}
