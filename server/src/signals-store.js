// Readings arrive (docs/superpowers/plans/2026-12-20-phase-12b.md, B2): a request is checked whole and
// its entries stored in the table's key order, one transaction, or nothing is stored; `dry` counts as
// it would and stores nothing. The hourly job deletes rows a day past their expiry. Nothing here plans,
// says or journals: a reading is not the owner's data.
import { validate, store, KEPT_AFTER_MS } from './signals.js';

/** A refused request: `fields` names each mistake. Nothing was stored. */
export class SignalError extends Error {
  constructor(fields) {
    super('The readings were not taken');
    this.name = 'SignalError';
    this.status = 400;
    this.code = 'invalid_request';
    this.fields = fields;
  }
}

const COLUMNS = ['key', 'value', 'since', 'observed_at', 'received_at', 'expires_at', 'source', 'changed', 'doubted'];

/**
 * POST /api/signals. `source` is 'token:<id>' or 'session'. → { ok: true, accepted, ignored } (with
 * `dry: true` when sent), and nothing else: no reading, no day, no plan. Throws SignalError.
 */
export function takeSignals(db, now, deps, body, { source }) {
  const checked = validate(body);
  if (checked.fields) throw new SignalError(checked.fields);
  const { entries, dry } = checked;
  const read = db.prepare('SELECT * FROM signals WHERE key = ?');
  const write = db.prepare(`INSERT INTO signals (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map((c) => `@${c}`).join(', ')})
    ON CONFLICT(key) DO UPDATE SET ${COLUMNS.slice(1).map((c) => `${c} = excluded.${c}`).join(', ')}`);
  const counts = { accepted: 0, ignored: 0 };
  db.transaction(() => {
    for (const entry of entries) {
      const { row, outcome } = store(read.get(entry.key) ?? null, entry, now, source);
      counts[outcome] += 1;
      if (outcome === 'accepted' && !dry) write.run(row);
    }
  })();
  return { ok: true, ...counts, ...(dry ? { dry: true } : {}) };
}

/** The hourly job: rows a day past their expiry are deleted. → how many */
export function pruneSignals(db, now) {
  return db.prepare('DELETE FROM signals WHERE expires_at <= ?').run(now - KEPT_AFTER_MS).changes;
}
