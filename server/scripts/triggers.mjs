#!/usr/bin/env node
// What would reopen each parked item, read from a COPY of the owner's database (docs/ROADMAP.md,
// "Parked, and what reopens each"; src/triggers.js):
//   cp data/flow.db /tmp/flow-copy.db && node server/scripts/triggers.mjs /tmp/flow-copy.db
// The file is opened read-only and must exist; one with a -wal file beside it is in use, and is refused
// (copy it with the server stopped, or with sqlite3's .backup). It prints numbers only: no title, name,
// note, place or reason. It starts no server, reads no secret and opens no socket.
// Exits 0 after the lines; 2, with one sentence, with no path or on a file that is not a Flow database.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { readTriggers, triggerLines } from '../src/triggers.js';
import { PROFILE_KEYS } from '../src/profile.js';

const KEY = 'focus.preferred_minutes';

/** → { code, lines } */
export function run(file, now = Date.now()) {
  if (!file) return { code: 2, lines: ['Give the path of a copy of your database: node server/scripts/triggers.mjs <copy of flow.db>.'] };
  if (fs.existsSync(`${file}-wal`)) return { code: 2, lines: ['That database is in use (a -wal file is beside it). Read a copy taken with the server stopped.'] };
  let db;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name));
    if (!['kv', 'tasks', 'nudges', 'profile'].every((t) => tables.has(t))) return { code: 2, lines: ['That file is not a Flow database.'] };
    const stored = db.prepare('SELECT value FROM profile WHERE key = ?').get(KEY);
    const preferred = Number(stored ? JSON.parse(stored.value) : PROFILE_KEYS[KEY].default) || PROFILE_KEYS[KEY].default;
    return { code: 0, lines: ['Read from a copy of your database. Nothing was written or sent.', ...triggerLines(readTriggers(db, now, { preferredFocusMinutes: preferred }))] };
  } catch {
    return { code: 2, lines: ['That file could not be read as a Flow database.'] };
  } finally {
    db?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, lines } = run(process.argv[2]);
  (code === 0 ? console.log : console.error)(lines.join('\n'));
  process.exitCode = code;
}
