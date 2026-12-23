// A tired day, kept (docs/superpowers/plans/2026-12-18-phase-10.md, Task 5): a row of day_energy for
// the owner's day means "low". It is said or tapped by the owner only, one act each way, and it ends
// by itself at the day's rollover with no write (a row of another day is simply not today's). No
// write here plans: energy changes what is recommended (next-action.js), never where a block is.
// Takes db and now; never imports ./db.js.
import { act } from './journal.js';
import { profileValues } from './profile.js';
import { dayOf, daySpan } from './day-windows.js';

export class EnergyError extends Error {
  constructor(message, fields) {
    super(message);
    this.status = 400;
    this.code = 'invalid';
    this.fields = fields;
  }
}

/** The journal's words for a level set. */
export const SET_SUMMARY = { low: 'Taking it easy today', normal: 'Back to normal' };

/** The levels said: low, and back to normal (no row). */
export const LEVELS = ['low', 'normal'];

/** How the owner's day feels now. → { low, since (when it was said), until (the end of the owner's day) }, both null when not low. Reads only. */
export function readEnergy(db, now) {
  const { rollover } = profileValues(db);
  const day = dayOf(now, rollover);
  const row = db.prepare('SELECT said_at FROM day_energy WHERE day = ?').get(day);
  return row ? { low: true, since: row.said_at, until: daySpan(day, rollover).to } : { low: false, since: null, until: null };
}

/**
 * Set today's level as one act (energy.set) of `who` ({ actor, captureId }): low inserts the day's
 * row, normal deletes it. The level already held writes nothing (`journal: null`). → { energy, journal }
 */
export function setEnergy(db, now, level, who, deps) {
  if (!LEVELS.includes(level)) throw new EnergyError('Level must be low or normal', { level: 'invalid' });
  const current = readEnergy(db, now);
  if (current.low === (level === 'low')) return { energy: current, journal: null };
  const day = dayOf(now, profileValues(db).rollover);
  const { journal } = act(db, { actor: who.actor, captureId: who.captureId, verb: 'energy.set', summary: SET_SUMMARY[level], entity: { type: 'day', id: day } }, () => {
    if (level === 'low') db.prepare("INSERT INTO day_energy (day, level, said_at) VALUES (?, 'low', ?)").run(day, now);
    else db.prepare('DELETE FROM day_energy WHERE day = ?').run(day);
  }, { makeId: deps.makeId, now: () => now });
  return { energy: readEnergy(db, now), journal };
}
