#!/usr/bin/env node
// Puts a copy of Flow's database back (Phase 14, B2), with the server stopped:
//   node server/scripts/restore.mjs <copy> [data dir]          (data dir: DATA_DIR, then /data)
// The copy is checked first; what it replaces (flow.db and the -wal and -shm beside it) is moved to
// restored-over/<time>/ in the data dir, never deleted; then the copy is copied to flow.db, readable by
// its owner only, and the copy itself stays where it is. If that copy fails, what was moved is moved
// back. It starts no server, opens no socket and reads no secret. Exits 0 after three lines; 2, with
// one sentence, when there is nothing to do; 1 when the copy could not be put in place.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { checkCopy, inspect, CHECK_BYTES } from '../src/backup.js';
import { MIGRATIONS } from '../src/migrations/index.js';

const FILES = ['flow.db', 'flow.db-wal', 'flow.db-shm'];
const USAGE = 'Give the path of a copy to put back: node server/scripts/restore.mjs <copy of flow.db> [data directory].';

/** A copy over the size checkCopy reads in memory: checked again from a temporary copy of it, opened in a temporary directory. */
function checkLarge(copy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-restore-'));
  try {
    const file = path.join(dir, 'copy.db');
    fs.copyFileSync(copy, file);
    const db = new Database(file);
    try {
      return { ...inspect(db), how: 'header' };
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Put `copy` in place as `dataDir`/flow.db. `latest`: the schema this Flow writes; `now`: names the
 * folder what is replaced goes to; `put(from, to)`: the copy step (a test may make it fail).
 * → { code, lines }
 */
export function restore(copy, dataDir, { now = Date.now(), latest = MIGRATIONS.length, maxBytes = CHECK_BYTES, put = fs.copyFileSync } = {}) {
  if (!copy) return { code: 2, lines: [USAGE] };
  let checked = checkCopy(copy, { maxBytes });
  if (checked.ok && checked.how === 'header') checked = checkLarge(copy);
  if (!checked.ok) return { code: 2, lines: ['That file is not a whole Flow database. Nothing was changed.'] };
  if (checked.schema > latest) return { code: 2, lines: [`This copy was written by a newer Flow (schema ${checked.schema}). Use that version's image. Nothing was changed.`] };
  fs.mkdirSync(dataDir, { recursive: true });
  // A folder of its own, also for a second restore in the same millisecond: nothing moved aside before is touched.
  const base = path.join(dataDir, 'restored-over', new Date(now).toISOString().replace(/[:.]/g, '-'));
  let aside = base;
  for (let n = 2; fs.existsSync(aside); n += 1) aside = `${base}-${n}`;
  const present = FILES.filter((f) => fs.existsSync(path.join(dataDir, f)));
  const moved = [];
  const target = path.join(dataDir, 'flow.db');
  try {
    if (present.length) fs.mkdirSync(aside, { recursive: true });
    for (const f of present) {
      fs.renameSync(path.join(dataDir, f), path.join(aside, f));
      moved.push(f);
    }
    put(copy, target);
    fs.chmodSync(target, 0o600);
  } catch {
    fs.rmSync(target, { force: true });
    for (const f of moved) fs.renameSync(path.join(aside, f), path.join(dataDir, f));
    if (present.length) fs.rmdirSync(aside);
    return { code: 1, lines: ['The copy could not be put in place. The database that was there is back where it was. Nothing else was changed.'] };
  }
  return {
    code: 0,
    lines: [
      `Put in place: ${copy} is now ${target} (schema ${checked.schema}).`,
      present.length ? `The database it replaced is in ${aside}.` : 'There was no database there before.',
      'Start Flow.',
    ],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, lines } = restore(process.argv[2], process.argv[3] || process.env.DATA_DIR || '/data');
  (code === 0 ? console.log : console.error)(lines.join('\n'));
  process.exitCode = code;
}
