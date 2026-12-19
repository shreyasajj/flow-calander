#!/usr/bin/env node
// Puts a copy of Flow's database back (Phase 14, B2), with the server stopped:
//   node server/scripts/restore.mjs <copy> [data dir]          (data dir: the second argument, then DATA_DIR)
// The copy, with the -wal beside it if there is one, is copied to flow.db.restoring in the data dir,
// its changes merged and checked there; the copy itself is never opened, so nothing is written beside
// it. Only a copy that checks goes on: what it replaces (flow.db and the -wal and -shm beside it) is
// moved to restored-over/<time>/ in the data dir, never deleted, and the checked file is renamed to
// flow.db, readable by its owner only. If that fails, what was moved is moved back. It starts no
// server, opens no socket and reads no secret. Exits 0 after three lines; 2, with one sentence, when
// there is nothing to do; 1 when the copy could not be put in place.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { inspect } from '../src/backup.js';
import { MIGRATIONS } from '../src/migrations/index.js';

const FILES = ['flow.db', 'flow.db-wal', 'flow.db-shm'];
const USAGE = 'Give the path of a copy to put back: node server/scripts/restore.mjs <copy of flow.db> [data directory].';
const NO_DIR = `${USAGE} Name the data directory (the folder that holds flow.db), or set DATA_DIR.`;
const NOT_WHOLE = 'That file is not a whole Flow database. Nothing was changed.';

/**
 * The staged file with its -wal merged in, checked: { ok, schema }. Any throw is not a whole Flow
 * database, but a full disk while merging (full: true).
 */
function checkStaged(staging, open) {
  let db;
  try {
    db = open(staging);
    db.pragma('wal_checkpoint(TRUNCATE)');
    return inspect(db);
  } catch (e) {
    return { ok: false, schema: null, full: e?.code === 'SQLITE_FULL' };
  } finally {
    db?.close();
    for (const f of [`${staging}-wal`, `${staging}-shm`]) fs.rmSync(f, { force: true });
  }
}

/**
 * Put `copy` in place as `dataDir`/flow.db. `latest`: the schema this Flow writes; `now`: names the
 * folder what is replaced goes to; `put(from, to)`: the copy step, `rename(from, to)`: the moves (a
 * test may make either fail); `open(file)`: opens the staged file.
 * → { code, lines }
 */
export function restore(copy, dataDir, { now = Date.now(), latest = MIGRATIONS.length, put = fs.copyFileSync, rename = fs.renameSync, open = (file) => new Database(file) } = {}) {
  if (!copy) return { code: 2, lines: [USAGE] };
  // No guess: the server's own default (./data) depends on where it was started.
  if (!dataDir) return { code: 2, lines: [NO_DIR] };
  if (!fs.statSync(copy, { throwIfNoEntry: false })?.isFile()) return { code: 2, lines: [NOT_WHOLE] };
  const target = path.join(dataDir, 'flow.db');
  const staging = `${target}.restoring`;
  let made;
  /** Nothing was changed: the staged files go, and the data dir if this run made it. */
  const unstage = () => {
    for (const f of [staging, `${staging}-wal`, `${staging}-shm`]) fs.rmSync(f, { force: true });
    if (made) fs.rmSync(made, { recursive: true, force: true });
  };
  const COULD_NOT = { code: 1, lines: ['The copy could not be put in place. Nothing was changed.'] };
  try {
    made = fs.mkdirSync(dataDir, { recursive: true });
    // What an earlier run left half-staged.
    for (const f of [staging, `${staging}-wal`, `${staging}-shm`]) fs.rmSync(f, { force: true });
    put(copy, staging);
    // Changes not yet merged into the copy are in the -wal beside it: they are taken too.
    if (fs.statSync(`${copy}-wal`, { throwIfNoEntry: false })?.size > 0) fs.copyFileSync(`${copy}-wal`, `${staging}-wal`);
  } catch {
    unstage();
    return COULD_NOT;
  }
  const checked = checkStaged(staging, open);
  const refuse = !checked.ok ? NOT_WHOLE
    : checked.schema > latest ? `This copy was written by a newer Flow (schema ${checked.schema}). Use that version's image. Nothing was changed.` : null;
  if (refuse) {
    unstage();
    return checked.full ? COULD_NOT : { code: 2, lines: [refuse] };
  }
  // A folder of its own, also for a second restore in the same millisecond: nothing moved aside before is touched.
  const base = path.join(dataDir, 'restored-over', new Date(now).toISOString().replace(/[:.]/g, '-'));
  let aside = base;
  for (let n = 2; fs.existsSync(aside); n += 1) aside = `${base}-${n}`;
  const present = FILES.filter((f) => fs.existsSync(path.join(dataDir, f)));
  const moved = [];
  try {
    fs.chmodSync(staging, 0o600);
    if (present.length) fs.mkdirSync(aside, { recursive: true });
    for (const f of present) {
      rename(path.join(dataDir, f), path.join(aside, f));
      moved.push(f);
    }
    rename(staging, target);
  } catch {
    for (const f of moved) fs.renameSync(path.join(aside, f), path.join(dataDir, f));
    if (present.length) fs.rmdirSync(aside);
    fs.rmSync(staging, { force: true });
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
  const { code, lines } = restore(process.argv[2], process.argv[3] || process.env.DATA_DIR);
  (code === 0 ? console.log : console.error)(lines.join('\n'));
  process.exitCode = code;
}
