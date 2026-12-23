#!/usr/bin/env node
// What would reopen each parked item, read from a COPY of the owner's database (docs/ROADMAP.md,
// "Parked, and what reopens each"; src/triggers.js):
//   with the server stopped: cp data/flow.db <copy> && node server/scripts/triggers.mjs <copy>
//   or, while it runs: sqlite3 data/flow.db ".backup '<copy>'" && node server/scripts/triggers.mjs <copy>
// The file is read into memory and never opened, so nothing is written beside it (a Flow database is in
// WAL mode, kept in its header; opened from disk, even read-only, it would leave a -wal and a -shm). A
// copy with a -wal file of changes beside it is refused: they are not in the file. It prints numbers
// only: no title, name, note, place or reason. It starts no server, reads no secret and opens no socket.
// Exits 0 after the lines; 2, with one sentence, with no path or on a file that is not a Flow database.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { readTriggers, triggerLines } from '../src/triggers.js';
import { PROFILE_KEYS } from '../src/profile.js';

const KEY = 'focus.preferred_minutes';
const IN_USE = 'That database has changes not yet merged into it (a -wal file is beside it): it is open in a running server, or was copied while one ran. Stop the server and copy flow.db, or make the copy with: sqlite3 flow.db ".backup \'copy.db\'".';

/** → { code, lines } */
export function run(file, now = Date.now()) {
  if (!file) return { code: 2, lines: ['Give the path of a copy of your database: node server/scripts/triggers.mjs <copy of flow.db>.'] };
  if (fs.existsSync(`${file}-wal`) && fs.statSync(`${file}-wal`).size > 0) return { code: 2, lines: [IN_USE] };
  let db;
  try {
    const bytes = fs.readFileSync(file);
    // The header's read and write versions (bytes 18, 19) say WAL with 2: read in memory, it is a journal one.
    if (bytes[18] === 2 || bytes[19] === 2) {
      bytes[18] = 1;
      bytes[19] = 1;
    }
    db = new Database(bytes, { readonly: true });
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
