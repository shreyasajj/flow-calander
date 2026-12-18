// Readings arrive (docs/superpowers/plans/2026-12-20-phase-12b.md, B2): a request is checked whole and
// its entries stored in the table's key order, one transaction, or nothing is stored; `dry` counts as
// it would and stores nothing. The hourly job deletes rows a day past their expiry. A reading is not
// the owner's data: nothing here says anything or journals a reading. Once two devices agree the owner
// is up, the day is started as the owner's own start is (judgeStart), the one act a reading may cause.
import { validate, store, startFrom, wakingOf, KEPT_AFTER_MS } from './signals.js';
import { readSignals } from './signals-read.js';
import { startMyDay } from './scheduler.js';
import { profileValues } from './profile.js';
import { getKv, setKv } from './plan-store.js';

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
  if (!dry) judgeStart(db, now, deps);
  return { ok: true, ...counts, ...(dry ? { dry: true } : {}) };
}

/** The hourly job: rows a day past their expiry are deleted. → how many */
export function pruneSignals(db, now) {
  return db.prepare('DELETE FROM signals WHERE expires_at <= ?').run(now - KEPT_AFTER_MS).changes;
}

/**
 * Judged after the entries of a request that is not dry are stored, and at no other moment: the day
 * is started when all hold (the plan's conditions 1 to 5): the switch on and day shape on; two pieces
 * of evidence from different devices within AGREE_MS of each other (startFrom); their moment inside
 * the waking hours of its owner-day (wakingOf, by the profile); that day not started, and not already
 * started once by readings (kv signals_start_day, which is not journaled, so an undone start stays
 * undone). Then, in one transaction, the kv and the owner's own start (startMyDay) as the system under
 * its class, the reason naming the two keys and no value. → startMyDay's result, or null
 */
export function judgeStart(db, now, deps) {
  const profile = profileValues(db);
  if (!profile.signals.startDay || profile.day_shape !== true) return null;
  const found = startFrom(readSignals(db), now);
  if (!found) return null;
  const { day, from, to } = wakingOf(found.at, profile.rollover, profile.sleep);
  if (found.at < from || found.at > to) return null;
  if (db.prepare('SELECT 1 FROM day_state WHERE day = ?').get(day)) return null;
  if (getKv(db, 'signals_start_day') === day) return null;
  return db.transaction(() => {
    setKv(db, 'signals_start_day', day);
    return startMyDay(db, now, deps, { at: found.at, source: 'signals', actor: 'system', policy: 'day.start_signals', reason: { keys: found.keys } });
  })();
}
