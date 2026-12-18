import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataDir, isValidTimeZone } from './config.js';
import { upgrade } from './migrations/index.js';
import { closeOpenActs } from './journal.js';
import { addMessage } from './nudge-store.js';
import { DEFAULT_WORK_HOURS, DEFAULT_PERSONAL_HOURS, DEFAULT_NOTIFY, readSettings } from './settings.js';

const DATA_DIR = dataDir(process.env, process.cwd());
fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new Database(path.join(DATA_DIR, 'flow.db'));
db.pragma('journal_mode = WAL');
// What is deleted is overwritten, not left in unused pages (a clear of where events are, Phase 12a,
// is removed for real; places-store.js clearPlaces also empties the write-ahead log).
db.pragma('secure_delete = ON');
// Foreign keys are enforced (better-sqlite3's default too; said here so no one has to know that).
db.pragma('foreign_keys = ON');
// Throws (and so stops startup) when the database is from a newer Flow or a migration fails. The
// journal triggers are installed again afterwards (docs/MIGRATIONS.md §5 rule 8).
upgrade(db, undefined, { backupDir: path.join(DATA_DIR, 'backups') });
// No act runs before anything else does: one left open is closed (journal.js closeOpenActs).
closeOpenActs(db);

export const uid = () => crypto.randomBytes(8).toString('hex');
export const newSecret = () => crypto.randomBytes(16).toString('hex');

const DEFAULT_SETTINGS = {
  // The zone Flow plans in (work hours, repeat times, "today"). Starts as the server's TZ;
  // with autoTimeZone, the app switches it to the zone of the device you're using.
  // (Node reports "Etc/Unknown" when it can't tell, hence the UTC fallback.)
  timeZone: [process.env.TZ, Intl.DateTimeFormat().resolvedOptions().timeZone, 'UTC'].find(isValidTimeZone),
  autoTimeZone: true,
  horizonDays: 14,
  workHours: DEFAULT_WORK_HOURS,
  personalHours: DEFAULT_PERSONAL_HOURS,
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
  capture: {
    // Clear commitments in a capture ("I need to…") become tasks without a review step.
    autoCreateTasks: true,
  },
  // Where Flow may reach you when it is closed: Home Assistant and a speaker, both off (Phase 7b).
  notify: structuredClone(DEFAULT_NOTIFY),
};

/** The settings a fresh install starts with (from env vars where set). */
export function defaultSettings() {
  return structuredClone(DEFAULT_SETTINGS);
}

/** The settings row as stored (parsed), or undefined. Keys Flow no longer knows stay in it. */
function storedSettings() {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('app');
  return row ? JSON.parse(row.value) : undefined;
}

/** The settings, known keys only, over the defaults; a stored value that cannot be read is served as a safe default (settings.js readSettings). */
export function getSettings() {
  return readSettings(storedSettings(), DEFAULT_SETTINGS).value;
}

/**
 * At startup: when the stored settings hold values that cannot be read (an earlier version stored
 * them unchecked), write what is served in their place, keep every other key of the row, and tell
 * the owner which fields. → the paths repaired
 */
export function repairSettings() {
  const stored = storedSettings();
  const { value, repaired } = readSettings(stored, DEFAULT_SETTINGS);
  if (!repaired.length) return repaired;
  saveSettings(value);
  notify(`Some settings could not be read and are back to a safe default: ${repaired.map((p) => p || 'all').join(', ')}. Check them in Settings.`, 'warning');
  return repaired;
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

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/**
 * Store `settings` (known keys) over the stored row: keys an earlier version stored are kept, unread,
 * at the top level and inside the hours and service objects; a weekday's hours are replaced whole.
 */
export function saveSettings(settings) {
  const stored = storedSettings();
  const row = isObject(stored) ? { ...stored } : {};
  for (const [key, value] of Object.entries(settings)) row[key] = isObject(value) && isObject(row[key]) ? { ...row[key], ...value } : value;
  // The same settings again (or none, over none stored) write nothing.
  if (JSON.stringify(row) === JSON.stringify(stored ?? {})) return;
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run('app', JSON.stringify(row));
}

/** A message for Flow's list (a buddy's answer, a setting repaired): a nudge of kind message, said at once and quietly. */
export function notify(message, kind = 'info') {
  addMessage(db, Date.now(), message, kind, uid);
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
    (id, title, description, project_id, priority, duration_minutes, min_chunk_minutes, deadline_ts, status, category, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'todo', ?, ?, ?)`);
  insertTask.run(uid(), 'Explore Flow Calendar', 'Click a task block on the calendar to edit it. The scheduler replans your week automatically after every change.', projectId, 'high', 30, 30, now + day, 'work', now, now);
  insertTask.run(uid(), 'Set your work & personal hours', 'Open Settings and tell Flow when you work and when you have personal time — work tasks go into work hours, home tasks into evenings and weekends.', projectId, 'medium', 30, 30, now + 2 * day, 'work', now, now);
  insertTask.run(uid(), 'Try a personal task', 'This one is 🏠 Personal, so Flow schedules it in your evening or weekend hours — grocery runs, workouts, family time all live here.', projectId, 'medium', 60, 30, now + 3 * day, 'personal', now, now);

  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('seeded', '1');
}
