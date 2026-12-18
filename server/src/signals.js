// A few signals, believed only while fresh (docs/superpowers/plans/2026-12-20-phase-12b.md): the five
// keys Home Assistant may tell Flow, and the rules that read them. Pure: no clock, no database. A
// reading is one row per key (migration 021): its value, since when it holds it, when it was last
// heard and when it stops being believed. Two things read a reading: the day started when two
// different devices say the owner is up (signals-store.js), and the speaker kept quiet while a fresh
// reading says nobody is home (nudge-store.js through signals-read.js).
import { clockOf } from './words.js';
import { dayOf } from './day-windows.js';
import { localAt } from './plan.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/** How long a reading is believed after it was last heard: one expiry, every key. */
export const SIGNAL_TTL_MS = 12 * HOUR;
/**
 * A row is deleted once it is this long past its expiry (the hourly job). Kept, it is believed for
 * nothing (never away, never evidence): it is there only so that the key's next value is known to be a
 * change, so a device left untouched over a weekend still counts on Monday morning.
 */
export const KEPT_AFTER_MS = 7 * 24 * HOUR;
/** Two changes agree when they are this close to each other, and evidence is a change this recent. */
export const AGREE_MS = 20 * MIN;
/** How far a sender's clock may run ahead of Flow's. */
export const AHEAD_MS = 2 * MIN;
/** The waking hours: from this long before the night ends (by the profile) ... */
export const WAKE_BEFORE_MS = 90 * MIN;
/** ... to this long after it. Later than that, the owner says it. */
export const WAKE_AFTER_MS = 6 * HOUR;
/** The most entries one request may hold. */
export const MAX_SIGNALS = 20;
/** Below this an observed_at is a time in seconds, not milliseconds. */
const MIN_MS = 1e12;

/**
 * The closed list, in its order: each key's two values, the value that says the owner is up (a change
 * to it), and the device it comes from (the phone's two keys are one device). Presence is never
 * evidence of waking: being home is not being up.
 */
export const KEYS = {
  'presence.home': { values: ['home', 'away'], up: null, device: null },
  'bed.occupied': { values: ['on', 'off'], up: 'off', device: 'bed' },
  'phone.charging': { values: ['on', 'off'], up: 'off', device: 'phone' },
  'phone.active': { values: ['on', 'off'], up: 'on', device: 'phone' },
  'computer.active': { values: ['on', 'off'], up: 'on', device: 'computer' },
};
export const KEY_ORDER = Object.keys(KEYS);
const ENTRY_FIELDS = ['key', 'value', 'observed_at'];
const BODY_FIELDS = ['signals', 'dry'];
const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/**
 * A request's body, checked whole. → { entries: [{ key, value, observed_at? }] in key order, dry } or
 * { fields } naming every mistake: an unknown field (`unknown`), a key not in the list
 * (`signals.<i>.key: 'unknown'`), a value not the key's (`signals.<i>.value: 'invalid'`), a key twice
 * (`signals.<i>.key: 'duplicate'`), an observed_at that is not a whole number (`invalid`) or is in
 * seconds (`milliseconds expected`), none or more than MAX_SIGNALS (`signals: 'out of range'`).
 */
export function validate(body) {
  const fields = {};
  if (!isObject(body)) return { fields: { body: 'invalid' } };
  for (const k of Object.keys(body)) if (!BODY_FIELDS.includes(k)) fields[k] = 'unknown';
  if (body.dry !== undefined && typeof body.dry !== 'boolean') fields.dry = 'invalid';
  const list = body.signals;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_SIGNALS) {
    fields.signals = 'out of range';
    return { fields };
  }
  const seen = new Set();
  list.forEach((entry, i) => {
    const at = `signals.${i}`;
    if (!isObject(entry)) {
      fields[at] = 'invalid';
      return;
    }
    for (const k of Object.keys(entry)) if (!ENTRY_FIELDS.includes(k)) fields[`${at}.${k}`] = 'unknown';
    const spec = Object.hasOwn(KEYS, entry.key) ? KEYS[entry.key] : null;
    if (!spec) fields[`${at}.key`] = 'unknown';
    else if (seen.has(entry.key)) fields[`${at}.key`] = 'duplicate';
    else seen.add(entry.key);
    if (spec && !spec.values.includes(entry.value)) fields[`${at}.value`] = 'invalid';
    if (entry.observed_at !== undefined) {
      if (!Number.isSafeInteger(entry.observed_at)) fields[`${at}.observed_at`] = 'invalid';
      else if (entry.observed_at < MIN_MS) fields[`${at}.observed_at`] = 'milliseconds expected';
    }
  });
  if (Object.keys(fields).length) return { fields };
  const entries = [...list].sort((a, b) => KEY_ORDER.indexOf(a.key) - KEY_ORDER.indexOf(b.key))
    .map((e) => ({ key: e.key, value: e.value, ...(e.observed_at !== undefined ? { observed_at: e.observed_at } : {}) }));
  return { entries, dry: body.dry === true };
}

/**
 * One accepted entry against the stored row of its key (null when none), as a pure step.
 * → { row (the next row, or the same one), outcome: 'accepted' | 'ignored' }:
 * ahead of now by more than AHEAD_MS, or not newer than the row: ignored (a replay, out of order); no
 * row: the first reading (changed 0); the same value: a refresh (since, changed, doubted kept); the
 * other value: a change (since = observed_at, changed 1, doubted lifted).
 */
export function store(row, entry, now, source) {
  const observed = entry.observed_at ?? now;
  if (observed > now + AHEAD_MS) return { row, outcome: 'ignored' };
  if (row && observed <= row.observed_at) return { row, outcome: 'ignored' };
  const heard = { observed_at: observed, received_at: now, expires_at: observed + SIGNAL_TTL_MS, source };
  if (!row) return { row: { key: entry.key, value: entry.value, since: observed, ...heard, changed: 0, doubted: 0 }, outcome: 'accepted' };
  if (row.value === entry.value) return { row: { ...row, ...heard }, outcome: 'accepted' };
  return { row: { ...row, value: entry.value, since: observed, ...heard, changed: 1, doubted: 0 }, outcome: 'accepted' };
}

/** Believed now: not past its expiry, and not said to be wrong. */
export const isFresh = (row, now) => now < row.expires_at && !row.doubted;

/**
 * The rows that say the owner is up at `now`: a key with an "up" value, holding it, reached by a change
 * (never a first reading or a refresh), fresh, and changed within AGREE_MS before now (or up to
 * AHEAD_MS after it). → [{ key, device, since }] in key order
 */
export function evidenceOf(rows, now) {
  return rows.filter((r) => Object.hasOwn(KEYS, r.key) && KEYS[r.key].up !== null && r.value === KEYS[r.key].up && r.changed === 1 && isFresh(r, now)
    && r.since >= now - AGREE_MS && r.since <= now + AHEAD_MS)
    .sort((a, b) => KEY_ORDER.indexOf(a.key) - KEY_ORDER.indexOf(b.key))
    .map((r) => ({ key: r.key, device: KEYS[r.key].device, since: r.since }));
}

/**
 * A day start from the rows at `now`: two pieces of evidence from different devices whose changes are
 * at most AGREE_MS apart. Of several such pairs, the one that agreed first (the earliest later change).
 * → { at: the later change (never after now), keys: the two keys in key order } or null
 */
export function startFrom(rows, now) {
  const ev = evidenceOf(rows, now);
  let best = null;
  for (let i = 0; i < ev.length; i++) {
    for (let j = i + 1; j < ev.length; j++) {
      const [a, b] = [ev[i], ev[j]];
      if (a.device === b.device || Math.abs(a.since - b.since) > AGREE_MS) continue;
      const later = Math.max(a.since, b.since);
      if (!best || later < best.later) best = { later, keys: [a.key, b.key] };
    }
  }
  return best && { at: Math.min(best.later, now), keys: best.keys };
}

/** The waking hours around a night's end. → { from, to } */
export const wakeRange = (nightEnd) => ({ from: nightEnd - WAKE_BEFORE_MS, to: nightEnd + WAKE_AFTER_MS });

/**
 * The owner-day a moment belongs to (by the rollover) and its waking hours: around the end of the
 * night that ends on that day's morning, the profile's night that begins on the date before (as
 * day.js describeDays gives a date's `sleep`), its length elapsed time, so a clock change in the night
 * moves the end on the clock and not the length. `sleep` is { bedtime, minutes } as the profile has it.
 * → { day: 'YYYY-MM-DD', from, to }
 */
export function wakingOf(at, rolloverMinute, sleep) {
  const day = dayOf(at, rolloverMinute);
  const [y, m, d] = day.split('-').map(Number);
  const bed = localAt(y, m - 1, d - 1, sleep.bedtime);
  return { day, ...wakeRange(bed + sleep.minutes * MIN) };
}

/** What a reading says, by key and value. */
const SAID = {
  'presence.home': { home: 'Home', away: 'Away' },
  'bed.occupied': { on: 'In bed', off: 'Out of bed' },
  'phone.charging': { on: 'Phone charging', off: 'Phone off its charger' },
  'phone.active': { on: 'Phone in use', off: 'Phone not in use' },
  'computer.active': { on: 'Computer in use', off: 'Computer not in use' },
};
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const sameDate = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();

/** "Out of bed since 7:40 AM"; on another date than now's, "since Tue 6:40 PM" (in the planning zone, the process's). */
export function saidOf(row, now) {
  const when = sameDate(row.since, now) ? clockOf(row.since) : `${WEEKDAYS[new Date(row.since).getDay()]} ${clockOf(row.since)}`;
  return `${SAID[row.key][row.value]} since ${when}`;
}

/** The journal line of a day a sensor started. */
export const startedWords = (at) => `Day started at ${clockOf(at)}, from two signals`;
