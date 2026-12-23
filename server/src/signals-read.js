// Readings as everything outside the store reads them (docs/superpowers/plans/2026-12-20-phase-12b.md):
// only fresh rows reach anything that acts (freshOf, awayNow); the list and status read every row and
// say which are fresh. Read-only; imports only the rules, so the planner, the nudges and the routes may
// import it without a cycle.
import { KEYS, KEY_ORDER, AGREE_MS, isFresh, saidOf } from './signals.js';

const order = (a, b) => KEY_ORDER.indexOf(a.key) - KEY_ORDER.indexOf(b.key);

/** Every stored row of a key in the list, in the table's key order. → rows */
export function readSignals(db) {
  return db.prepare('SELECT * FROM signals').all().filter((r) => Object.hasOwn(KEYS, r.key)).sort(order);
}

/** The rows believed at `now`: not past their expiry, not said to be wrong. → rows */
export const freshOf = (db, now) => readSignals(db).filter((r) => isFresh(r, now));

/** Does a fresh reading say nobody is home? The speaker is quiet while it does. → boolean */
export function awayNow(db, now) {
  const row = db.prepare("SELECT * FROM signals WHERE key = 'presence.home'").get();
  return Boolean(row && row.value === 'away' && isFresh(row, now));
}

/** Two counts for GET /api/status: no key, no value. → { fresh, stale } */
export function signalsStatus(db, now) {
  const all = readSignals(db);
  const fresh = all.filter((r) => isFresh(r, now)).length;
  return { fresh, stale: all.length - fresh };
}

/** Who sent a row: the token's name, "this page" for a full sign-in. */
function fromOf(db, source) {
  if (source === 'session') return 'this page';
  return db.prepare('SELECT name FROM api_tokens WHERE id = ?').get(source.slice('token:'.length))?.name ?? 'a token no longer kept';
}

/** One row as the list shows it. → { key, value, since, observed_at, expires_at, fresh, doubted, from, said } */
export function readingOf(db, row, now) {
  // A reading that arrived long after its sensor changed (AGREE_MS or more: the time two devices must
  // agree within) says by how many whole minutes; nothing is stored for it.
  const late = row.received_at == null ? 0 : row.received_at - row.observed_at;
  return {
    key: row.key, value: row.value, since: row.since, observed_at: row.observed_at, expires_at: row.expires_at,
    fresh: isFresh(row, now), doubted: row.doubted === 1, from: fromOf(db, row.source), said: saidOf(row, now),
    ...(late >= AGREE_MS ? { late_minutes: Math.floor(late / 60000) } : {}),
  };
}

/** GET /api/signals: every row, in the table's key order, and which are believed. → { readings } */
export const listSignals = (db, now) => ({ readings: readSignals(db).map((r) => readingOf(db, r, now)) });

