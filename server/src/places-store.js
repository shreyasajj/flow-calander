// The ways there remembered (Phase 12a): the places table as a memo, filled as a side effect the
// first time the owner gives travel to an event at a place, changed only by the owner's explicit act,
// and cleared for real. A way is never stored on an event from its place: it is derived when the
// planner's input is read (places.js waysOf). Takes db and now (and deps); never imports ./db.js.
import { placeKey, isPlace, cleanLocation, waysOf, PLACE_LINES } from './places.js';
import { NOT_GOING_SQL } from './attendance.js';
import { profileValues, writeProfile } from './profile.js';
import { actOn, replan } from './scheduler.js';
import { readPlan } from './plan-store.js';
import { placesInUse } from './places-read.js';

export { readPlaces, placesInUse } from './places-read.js';

/**
 * The way of every event the planner reads (timed, attended: scheduler.js planInput), as it reads it,
 * for those who say where a way came from (Today, the leave nudge). → Map(event id → way)
 */
export function waysNow(db) {
  const events = db.prepare(`SELECT id, start_ts, end_ts, travel_before_minutes, travel_after_minutes, location, travel_set FROM events WHERE all_day = 0 AND NOT ${NOT_GOING_SQL}`).all();
  return waysOf(events, placesInUse(db));
}

/** The events at `key` that start after `now` (their location folded to it). → [{ id, travel_set, start_ts }] */
export function eventsAt(db, key, now) {
  return db.prepare('SELECT id, location, travel_set, start_ts FROM events WHERE location IS NOT NULL AND start_ts > ? ORDER BY start_ts, id').all(now)
    .filter((e) => placeKey(e.location) === key)
    .map(({ location: _l, ...e }) => e);
}

/**
 * Inside the act of a write that stated an event's travel (`event`: its row after the write, with
 * travel_set 1): the first statement at a place remembers it. → the reply's `place`, or null when the
 * event has no place (or the owner switched places off):
 * { key, label, before_minutes, after_minutes, learned: true, also } (a row made; `also`: the other
 * events ahead at that place that go by it now), or { …the row, learned: false, differs }.
 */
export function teach(db, now, event) {
  if (!isPlace(event.location) || !profileValues(db).places.enabled) return null;
  const key = placeKey(event.location);
  const row = db.prepare('SELECT * FROM places WHERE key = ?').get(key);
  if (row) {
    const differs = row.before_minutes !== event.travel_before_minutes || row.after_minutes !== event.travel_after_minutes;
    return { key, label: row.label, before_minutes: row.before_minutes, after_minutes: row.after_minutes, learned: false, differs };
  }
  const made = { key, label: cleanLocation(event.location), before_minutes: event.travel_before_minutes, after_minutes: event.travel_after_minutes };
  db.prepare('INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at) VALUES (@key, @label, @before_minutes, @after_minutes, @now, @now)').run({ ...made, now });
  const also = eventsAt(db, key, now).filter((e) => e.id !== event.id && !e.travel_set).length;
  return { ...made, learned: true, also };
}

const TRAVEL = ['travel_before_minutes', 'travel_after_minutes'];

/**
 * What a write to an event says of its travel (`travel`: its numbers as normalizeTravel read them,
 * `existing`: the stored row, {} for a new event). A write states its travel when it holds
 * `travel_set: true`, or a number that differs from the stored one: an older page sends both numbers
 * on every save, and sending what is stored states nothing. `travel_set: false` gives the event back
 * to its place: both numbers 0, not stated.
 * → { travel_before_minutes, travel_after_minutes, travel_set, states }; throws Error on a travel_set that is not true or false.
 */
export function statedTravel(body, existing, travel) {
  if (body.travel_set !== undefined && typeof body.travel_set !== 'boolean') throw new Error('Invalid travel set');
  if (body.travel_set === false) return { travel_before_minutes: 0, travel_after_minutes: 0, travel_set: 0, states: false };
  const states = body.travel_set === true || TRAVEL.some((k) => body[k] !== undefined && body[k] !== (existing[k] ?? 0));
  if (!states) return { ...travel, travel_set: existing.travel_set ?? 0, states: false };
  return { ...travel, travel_set: 1, states: true };
}

/**
 * Where an event Flow owns is, from a write: not mentioned, as stored; null or empty, none; text,
 * cleaned (places.js), or none while the owner has places switched off. → string | null; throws
 * Error on anything else.
 */
export function locationFrom(db, body, existing) {
  if (body.location === undefined) return existing.location ?? null;
  if (body.location !== null && typeof body.location !== 'string') throw new Error('Invalid location');
  return profileValues(db).places.enabled ? cleanLocation(body.location) : null;
}

/**
 * The travel the owner gives an event its calendar owns (PATCH /api/events/:id), inside the caller's act:
 * its numbers and whether they are stated written, and the first statement at a place teaches it.
 * `stated`: statedTravel's answer. → teach's answer, or null when nothing was stated.
 */
export function writeImportedTravel(db, now, existing, stated) {
  const { states, ...travel } = stated;
  db.prepare(`UPDATE events SET travel_before_minutes=@travel_before_minutes, travel_after_minutes=@travel_after_minutes, travel_set=@travel_set,
    version = version + 1, updated_at = @now WHERE id=@id`).run({ ...travel, now, id: existing.id });
  return states ? teach(db, now, { ...existing, ...travel }) : null;
}

/** GET /api/status: whether places are kept, and how many ways there are remembered; never a text. */
export const placesStatus = (db) => ({ enabled: profileValues(db).places.enabled, known: db.prepare('SELECT COUNT(*) AS n FROM places').get().n });

// ---------- The owner's acts on what is remembered (GET, PUT /api/places, POST /api/places/clear) ----------

/** A refused request: `status`, `code` and `fields` (by name) for the reply. Nothing was written. */
export class PlaceError extends Error {
  constructor(code, message, status, fields) {
    super(message);
    this.name = 'PlaceError';
    this.code = code;
    this.status = status;
    if (fields) this.fields = fields;
  }
}

const shown = (row, ahead) => ({ key: row.key, label: row.label, before_minutes: row.before_minutes, after_minutes: row.after_minutes, updated_at: row.updated_at, events_ahead: ahead });
const shownOne = (row, now, db) => shown(row, eventsAt(db, row.key, now).length);
const clockFor = (deps, now) => ({ makeId: deps.makeId, now: () => now });

/**
 * GET /api/places: whether places are kept, and each remembered way by label, with how many events
 * ahead are at it (each location ahead folded once for the whole list). Reads only.
 */
export function listPlaces(db, now) {
  const rows = db.prepare('SELECT * FROM places ORDER BY label COLLATE NOCASE, key').all();
  const keys = new Map();
  const ahead = new Map();
  for (const { location } of db.prepare('SELECT location FROM events WHERE location IS NOT NULL AND start_ts > ?').all(now)) {
    if (!keys.has(location)) keys.set(location, placeKey(location));
    const key = keys.get(location);
    ahead.set(key, (ahead.get(key) ?? 0) + 1);
  }
  return { enabled: profileValues(db).places.enabled, places: rows.map((r) => shown(r, ahead.get(r.key) ?? 0)) };
}

const minutesOk = (value) => Number.isInteger(value) && value >= 0 && value <= 240;

/**
 * PUT /api/places: the owner changes a remembered way, as one act (`place.set`, undoable) and one
 * replan (reason `place.changed`). The same numbers: nothing written, `journal: null`.
 * → { place, changed_events (the events ahead at it that go by it), schedule, journal }; throws PlaceError.
 * deps = replan's deps      who = { actor }
 */
export function setPlace(db, now, deps, body, who) {
  const fields = {};
  if (typeof body.key !== 'string' || !body.key) fields.key = 'required';
  for (const k of ['before_minutes', 'after_minutes']) if (!minutesOk(body[k])) fields[k] = 'a whole number of minutes from 0 to 240';
  if (Object.keys(fields).length) throw new PlaceError('invalid_request', 'The way was not changed', 400, fields);
  const row = db.prepare('SELECT * FROM places WHERE key = ?').get(body.key);
  if (!row) throw new PlaceError('not_found', 'Not found', 404);
  const unstated = eventsAt(db, row.key, now).filter((e) => !e.travel_set).length;
  if (row.before_minutes === body.before_minutes && row.after_minutes === body.after_minutes) {
    return { place: shownOne(row, now, db), changed_events: 0, schedule: readPlan(db), journal: null };
  }
  const { journal, link } = actOn(db, { actor: who.actor, verb: 'place.set', summary: PLACE_LINES.set },
    () => db.prepare('UPDATE places SET before_minutes = ?, after_minutes = ?, updated_at = ? WHERE key = ?').run(body.before_minutes, body.after_minutes, now, row.key), clockFor(deps, now));
  const schedule = link(replan(db, 'place.changed', now, deps, { inputsChanged: true }));
  return { place: shownOne(db.prepare('SELECT * FROM places WHERE key = ?').get(row.key), now, db), changed_events: unstated, schedule, journal };
}

/**
 * POST /api/places/clear: `{ key }` one remembered way, `{ all: true }` every one, `{ all: true,
 * locations: true }` also where every event is, and places switched off. One act (`place.clear`)
 * recorded without images: it cannot be taken back, because what it removes is removed for real:
 * every image of a removed place in the journal, and with `locations` the location key of every
 * event's image (removed: an undo of an older act then compares and restores no location). A line whose only images were of
 * a removed place can no longer be taken back. Then one replan. Nothing to clear: nothing written.
 * With `locations`, the write-ahead log is then checkpointed and emptied (outside any transaction;
 * with db.js's secure_delete, no unused page or log frame keeps a location).
 * → { ok: true, removed, schedule, journal }, and for one place `changed_events` (the events ahead at it
 * with nothing stated, which went by it); throws PlaceError.
 */
export function clearPlaces(db, now, deps, body, who) {
  const one = typeof body.key === 'string' && body.key !== '' && body.all === undefined && body.locations === undefined;
  const all = body.all === true && body.key === undefined && (body.locations === undefined || typeof body.locations === 'boolean');
  if (!one && !all) throw new PlaceError('invalid_request', 'Give the key of a place, or all: true', 400, { key: 'required' });
  const locations = all && body.locations === true;
  const out = db.transaction(() => {
    const keys = (one ? db.prepare('SELECT key FROM places WHERE key = ?').all(body.key) : db.prepare('SELECT key FROM places').all()).map((r) => r.key);
    const said = one ? { changed_events: keys.length ? eventsAt(db, keys[0], now).filter((e) => !e.travel_set).length : 0 } : {};
    const located = locations ? db.prepare('SELECT COUNT(*) AS n FROM events WHERE location IS NOT NULL').get().n : 0;
    const switching = locations && profileValues(db).places.enabled;
    if (!keys.length && !located && !switching) return { ok: true, removed: 0, ...said, schedule: readPlan(db), journal: null };
    const summary = locations ? PLACE_LINES.clearLocations : one ? PLACE_LINES.clearOne : PLACE_LINES.clearAll;
    const { journal, link } = actOn(db, { actor: who.actor, verb: 'place.clear', summary, images: false, whyNot: 'cleared', reason: { removed: keys.length, all, locations } }, () => {
      const remove = db.prepare('DELETE FROM places WHERE key = ?');
      for (const key of keys) remove.run(key);
      if (locations) {
        db.prepare('UPDATE events SET location = NULL WHERE location IS NOT NULL').run();
        writeProfile(db, { values: { 'places.enabled': false } }, { now });
      }
    }, clockFor(deps, now));
    scrub(db, keys, locations);
    const schedule = link(replan(db, 'place.changed', now, deps, { inputsChanged: true }));
    return { ok: true, removed: keys.length, ...said, schedule, journal };
  })();
  if (locations && !db.inTransaction) forgetFreed(db);
  return out;
}

/** The write-ahead log copied into the database and emptied, so its frames hold nothing cleared. */
export const forgetFreed = (db) => db.pragma('wal_checkpoint(TRUNCATE)');

/** The journal's images of the removed places removed (and with `locations`, the location key of every event image). */
function scrub(db, keys, locations) {
  const lines = new Set();
  const imagesOf = db.prepare("SELECT entry_id FROM journal_changes WHERE tbl = 'places' AND row_id = ?");
  const remove = db.prepare("DELETE FROM journal_changes WHERE tbl = 'places' AND row_id = ?");
  for (const key of keys) {
    for (const { entry_id: id } of imagesOf.all(key)) lines.add(id);
    remove.run(key);
  }
  const cleared = db.prepare("UPDATE journal SET undoable = 0, why_not = 'cleared' WHERE id = ? AND undoable = 1 AND NOT EXISTS (SELECT 1 FROM journal_changes WHERE entry_id = ?)");
  for (const id of lines) cleared.run(id, id);
  if (locations) {
    db.prepare(`UPDATE journal_changes SET before = json_remove(before, '$.location'), after = json_remove(after, '$.location')
      WHERE tbl = 'events' AND (json_type(before, '$.location') IS NOT NULL OR json_type(after, '$.location') IS NOT NULL)`).run();
  }
}
