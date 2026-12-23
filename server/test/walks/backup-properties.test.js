process.env.TZ = 'UTC';
// Walk (Phase 14, B1): 30 seeds × 40 simulated days, a small database on disk per seed, writes
// between days, and by seed a failing copy, a copy that does not check, a `.part` left, a restart on
// the same day and a day skipped. Each property is judged on every day (BK1 to BK4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { upgrade } from '../../src/migrations/index.js';
import { backupIfDue, checkCopy, DAILY_KEPT, DAILY_NAME, COULD_NOT_COPY } from '../../src/backup.js';
import { seeded } from '../support/plan-corpus.js';

const SEEDS = 30;
const DAYS = 40;
const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2030, 2, 4, 9);
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

/** Every table's rows, digested. */
const digest = (db) => {
  const h = createHash('sha256');
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()) {
    h.update(name);
    for (const r of db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()) h.update(JSON.stringify(r));
  }
  return h.digest('hex');
};
const read = (file) => {
  const bytes = fs.readFileSync(file);
  bytes[18] = 1;
  bytes[19] = 1;
  return new Database(bytes, { readonly: true });
};

test(`the day's copy over ${SEEDS} seeds × ${DAYS} days: the copy is the database, a good copy is never lost to a bad one, seven at most, one message per run without a copy`, async () => {
  const broken = { BK1: [], BK2: [], BK3: [], BK4: [] };
  const tally = { written: 0, failed: 0, unchecked: 0, parts: 0, restarts: 0, skipped: 0 };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-backup-walk-'));
  try {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rnd = seeded(seed);
      const dir = path.join(root, String(seed));
      const backups = path.join(dir, 'backups');
      fs.mkdirSync(backups, { recursive: true });
      // Copies before an upgrade sit beside the daily ones; never read, counted or changed here.
      const pre = { 'flow-pre-v20-100.db': `pre ${seed}`, 'flow-pre-v21-200.db': `pre2 ${seed}` };
      for (const [n, text] of Object.entries(pre)) fs.writeFileSync(path.join(backups, n), text);
      const db = new Database(path.join(dir, 'flow.db'));
      db.pragma('journal_mode = WAL');
      upgrade(db);
      const said = [];
      const tell = (s) => said.push(s);
      let goodBefore = 0;
      let succeededDays = 0;
      let runStart = null;
      try {
        for (let d = 0; d < DAYS; d++) {
          const now = START + d * DAY;
          // Writes between days.
          for (let i = 0; i < 1 + Math.floor(rnd() * 5); i++) db.prepare('INSERT INTO tasks (id, title, created_at) VALUES (?, ?, ?)').run(`t${d}-${i}`, `Task ${d} ${i}`, now);
          if (rnd() < 0.1) {
            tally.skipped += 1;
            continue;
          }
          const roll = rnd();
          if (roll < 0.06) {
            fs.writeFileSync(path.join(backups, `flow-daily-${dayOf(now)}.db.part`), 'cut short');
            tally.parts += 1;
          }
          let liveDigest = null;
          const copy = roll > 0.92 ? async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); }
            : roll > 0.86 ? (_db, file) => fs.writeFileSync(file, 'not a database')
              : async (source, file) => {
                liveDigest = digest(source);
                await source.backup(file);
              };
          const saidBefore = said.length;
          let out = await backupIfDue(db, now, { dir: backups, day: dayOf(now), copy, tell });
          if (rnd() < 0.1) {
            // A restart the same day: a copy already written is not written again; one that could not be, is tried again.
            const again = await backupIfDue(db, now + 60_000, { dir: backups, day: dayOf(now), tell, copy: async (source, file) => { liveDigest = digest(source); await source.backup(file); } });
            if (out.wrote && again.wrote) broken.BK3.push(`seed ${seed} day ${d}: a second copy the same day`);
            if (again.wrote) out = again;
            tally.restarts += 1;
          }
          if (out.wrote) {
            tally.written += 1;
            succeededDays += 1;
            const copyDb = read(path.join(backups, out.wrote));
            try {
              if (digest(copyDb) !== liveDigest) broken.BK1.push(`seed ${seed} day ${d}: the copy differs from the database it was taken from`);
            } finally {
              copyDb.close();
            }
            runStart = null;
          } else {
            if (out.error === 'check') tally.unchecked += 1;
            else tally.failed += 1;
            if (runStart === null) runStart = saidBefore;
            if (said.length - runStart !== 1) broken.BK4.push(`seed ${seed} day ${d}: ${said.length - runStart} messages in one run of days without a copy`);
          }
          const names = fs.readdirSync(backups);
          const daily = names.filter((n) => DAILY_NAME.test(n));
          const good = daily.filter((n) => checkCopy(path.join(backups, n)).ok).length;
          if (good < Math.min(DAILY_KEPT, succeededDays)) broken.BK2.push(`seed ${seed} day ${d}: ${good} good copies, ${Math.min(DAILY_KEPT, succeededDays)} expected`);
          if (good < goodBefore && !out.wrote) broken.BK2.push(`seed ${seed} day ${d}: a good copy went on a day none was written`);
          goodBefore = good;
          if (daily.length > DAILY_KEPT) broken.BK3.push(`seed ${seed} day ${d}: ${daily.length} daily copies`);
          if (names.some((n) => n.endsWith('.part'))) broken.BK3.push(`seed ${seed} day ${d}: a .part left`);
          for (const [n, text] of Object.entries(pre)) if (!fs.existsSync(path.join(backups, n)) || fs.readFileSync(path.join(backups, n), 'utf8') !== text) broken.BK3.push(`seed ${seed} day ${d}: ${n} changed`);
          if (said.some((s) => s !== COULD_NOT_COPY)) broken.BK4.push(`seed ${seed} day ${d}: another sentence`);
        }
      } finally {
        db.close();
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  const said = Object.entries(broken).filter(([, list]) => list.length).map(([rule, list]) => `${rule}: ${list.length} of ${SEEDS * DAYS} break it (${list.slice(0, 3).join('; ')})`);
  assert.deepEqual(said, []);
  console.log(`backup walk: ${JSON.stringify(tally)}`);
  // Not trivial: every kind of day happens.
  for (const [k, n] of Object.entries(tally)) assert.ok(n >= FLOORS[k], `${k}: ${n}`);
});

/**
 * Under the run that added this file (in parentheses): copies written (957), copies that failed (80),
 * copies that did not check (54), .part files left (78), restarts the same day (118), days skipped (109).
 */
const FLOORS = { written: 850, failed: 65, unchecked: 45, parts: 65, restarts: 100, skipped: 90 };
