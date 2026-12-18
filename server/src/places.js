// Where an event is, and the way there (Phase 12a). A place is an event's own location text, as its
// calendar or its owner wrote it; its key is that text folded (case, spacing, punctuation at either
// end), and exact equality of keys is the only match. Nothing is named, merged, geocoded or
// categorised, and no coordinate exists anywhere. A way is the owner's number: an event's own typed
// travel when it gave one (`travel_set`), else the number remembered for its place, else none.
// Nothing is ever invented. Pure: no clock, no database.
import { q } from './words.js';

const MIN = 60 * 1000;

/** The longest location kept, in characters. */
export const MAX_LOCATION = 200;
/** Two events at one place this close (the second's start after the first's end) share the journey: no way between them. */
export const SAME_PLACE_GAP_MS = 60 * MIN;
/** Locations that are not places (Decision 6), by key: such an event never gets a way, a hint or Navigate. */
export const NOT_PLACES = ['online', 'zoom', 'teams', 'microsoft teams meeting', 'google meet', 'meet', 'webex', 'phone', 'call', 'video call', 'remote', 'home', 'tbd', 'tba'];

/**
 * A location as it is kept: control characters as spaces, whitespace collapsed, trimmed, cut to
 * MAX_LOCATION characters (whole code points). → string | null (nothing left, or not text)
 */
export function cleanLocation(text) {
  if (typeof text !== 'string') return null;
  const flat = text.replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim();
  const cut = [...flat].slice(0, MAX_LOCATION).join('').trim();
  return cut || null;
}

/** The key of a location: cleaned, NFKC, lower case (locale-independent), punctuation at either end removed. → string | null */
export function placeKey(text) {
  const clean = cleanLocation(text);
  if (clean === null) return null;
  const key = clean.normalize('NFKC').toLowerCase().replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, '');
  return key || null;
}

/** Whether a location is a place: not empty, not a link, not one of NOT_PLACES. */
export const isPlace = (text) => placeOf(text) !== null;

/** A location's key when it is a place (isPlace), else null. */
function placeOf(text) {
  const key = placeKey(text);
  if (key === null || key.includes('://') || key.startsWith('www.') || NOT_PLACES.includes(key)) return null;
  return key;
}

/**
 * An event's way: { before_minutes, after_minutes, from: 'own' | 'place' | null, key, label, known }.
 * - stated by the owner (`travel_set`), a number on the event (the travel of the repeat it came from,
 *   also once it is detached), or no place: its own columns; `from: 'own'` when either is above 0.
 * - else its place's remembered numbers (`places`: Map key → { label, before_minutes, after_minutes }).
 * - else nothing, and `known: false`.
 */
export function wayOf(event, places, keyOf = placeOf) {
  const key = keyOf(event.location);
  const place = key !== null;
  const row = key === null ? undefined : places.get(key);
  const label = row?.label ?? null;
  const before = event.travel_before_minutes ?? 0;
  const after = event.travel_after_minutes ?? 0;
  if (event.travel_set || before > 0 || after > 0 || !place) {
    return { before_minutes: before, after_minutes: after, from: before > 0 || after > 0 ? 'own' : null, key, label, known: true };
  }
  if (row) return { before_minutes: row.before_minutes, after_minutes: row.after_minutes, from: 'place', key, label, known: true };
  return { before_minutes: 0, after_minutes: 0, from: null, key, label: null, known: false };
}

/**
 * The way of each event (wayOf), with the same-place rule: for two events A then B by start, both
 * with a remembered way (`from: 'place'`) of the same key, and 0 ≤ B.start − A.end ≤ SAME_PLACE_GAP_MS,
 * A's way back and B's way there are 0 (their `from` stays 'place'). → Map(event id → way)
 */
export function waysOf(events, places) {
  const keys = new Map(); // each location folded once
  const keyOf = (text) => {
    if (!keys.has(text)) keys.set(text, placeOf(text));
    return keys.get(text);
  };
  const ways = new Map(events.map((e) => [e.id, wayOf(e, places, keyOf)]));
  const byKey = new Map();
  for (const e of events) {
    const way = ways.get(e.id);
    if (way.from !== 'place') continue;
    if (!byKey.has(way.key)) byKey.set(way.key, []);
    byKey.get(way.key).push(e);
  }
  for (const group of byKey.values()) {
    group.sort((a, b) => a.start_ts - b.start_ts);
    for (let i = 0; i < group.length; i++) {
      const a = group[i];
      for (let j = i + 1; j < group.length && group[j].start_ts <= a.end_ts + SAME_PLACE_GAP_MS; j++) {
        const b = group[j];
        if (b.start_ts < a.end_ts) continue;
        ways.set(a.id, { ...ways.get(a.id), after_minutes: 0 });
        ways.set(b.id, { ...ways.get(b.id), before_minutes: 0 });
      }
    }
  }
  return ways;
}

/** What an event's reply and list show of its way. */
export const shownWay = ({ before_minutes, after_minutes, from, label, known }) => ({ before_minutes, after_minutes, from, label, known });

// ---------- Words (none but the page's holds a location) ----------

/** "40 minutes" (minutesWords would say "an hour", which a number typed as 60 is not shown as). */
const minutes = (n) => (n === 1 ? '1 minute' : `${n} minutes`);

/**
 * The page's sentence after a statement taught a place (full sign-in only): the way there, or with
 * none, the way back, or with neither, no travel time. `also`: the other events ahead at that place
 * that now have it.
 */
export function learnedWords({ label, before_minutes, after_minutes = 0 }, also) {
  const others = also === 0 ? '' : also === 1 ? ' One other event now has it.' : ` ${also} other events now have it.`;
  const allow = before_minutes > 0 ? `${minutes(before_minutes)} to get to ${q(label)}`
    : after_minutes > 0 ? `${minutes(after_minutes)} to get back from ${q(label)}` : `no travel time for ${q(label)}`;
  return `Flow will allow ${allow} from now on.${others}`;
}

/**
 * The page's offer when an event's own numbers differ from its place's: "Use 45 minutes for every
 * event at ‘Greenway Dental’", or, when the way back differs, "Use 40 minutes there and 20 back …".
 */
export const useForEveryWords = ({ travel_before_minutes: before, travel_after_minutes: after }, { label, after_minutes }) => (after === after_minutes
  ? `Use ${minutes(before)} for every event at ${q(label)}`
  : `Use ${minutes(before)} there and ${after} back for every event at ${q(label)}`);

/** Why a leave nudge went by a remembered way (GET /api/explain): no place is named. */
export const rememberedWhy = (before) => `The way there is ${minutes(before)}, as you gave it the last time for this place.`;

/** The journal's lines (no location). */
export const PLACE_LINES = {
  set: 'A remembered way there changed',
  clearOne: 'Cleared a remembered way there',
  clearAll: 'Cleared every remembered way there',
  clearLocations: 'Cleared every remembered way there and where events are',
};
