// The operating profile over HTTP: read it, change it. A change replans (reason `profile.changed`),
// except one only of keys that shape nothing (NOT_SHAPING: no plan is made or stored, review M6);
// one that changes where blocks may go (a key of SHAPE_KEYS, or a transition) replans from scratch,
// pins and a block in progress kept, so positions made under the old rules do not hold the old
// shape in place. Turning places off (Phase 12a) always clears what is kept, as the page's switch does
// (Decision 13), in the same transaction. Full sign-in only: no token scope reaches these routes.
import { readProfile, writeProfile, profileValues, ProfileError, SHAPE_KEYS } from '../profile.js';
import { readPlan } from '../plan-store.js';
import { forgetFreed } from '../places-store.js';

const invalid = (res, fields) => res.status(400).json({ error: `Invalid ${Object.keys(fields)[0] || 'request'}`, code: 'invalid_request', fields });

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, replan, now, clearPlaces }} deps   replan(reason, { fresh }) → the stored schedule; now() → ms;
 *   clearPlaces(req) → places-store.js clearPlaces's answer for { all: true, locations: true } (it replans)
 */
export function installProfile(app, { db, replan, now, clearPlaces }) {
  app.get('/api/profile', (req, res) => res.json(readProfile(db)));

  app.put('/api/profile', (req, res) => {
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body)) return invalid(res, { request: 'invalid' });
    const unknown = Object.keys(body).filter((key) => !['version', 'values', 'transitions'].includes(key));
    if (unknown.length) return invalid(res, Object.fromEntries(unknown.map((key) => [key, 'unknown'])));
    const { version, values, transitions } = body;
    if (version !== undefined && !Number.isInteger(version)) return invalid(res, { version: 'invalid' });
    const before = readProfile(db);
    // A version sent and stale is a conflict; no version is never stale (API.md §4.2).
    if (version !== undefined && version !== before.version) {
      return res.status(409).json({ error: 'The profile changed since it was read', code: 'conflict', current: before });
    }
    // Off always clears: no location and no remembered way outlives the switch (API.md §4l.3).
    const wasKept = profileValues(db).places.enabled;
    let cleared = null;
    try {
      db.transaction(() => {
        writeProfile(db, { values: values === undefined ? {} : values, transitions: transitions === undefined ? [] : transitions }, { now: now() });
        if (wasKept && !profileValues(db).places.enabled) cleared = clearPlaces(req);
      })();
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      return invalid(res, e.fields);
    }
    if (cleared) forgetFreed(db);
    // From scratch only when a value that shapes the plan is now different: stating the value a key
    // already had ("Not now" on the offer) keeps every block where it is.
    const after = readProfile(db);
    const pairs = (p) => JSON.stringify(p.transitions.map(({ from, to, minutes }) => [from, to, minutes]));
    const changed = Object.keys(after.values).filter((key) => before.values[key].value !== after.values[key].value);
    const fresh = changed.some((key) => SHAPE_KEYS.includes(key)) || pairs(before) !== pairs(after);
    // Only keys that shape nothing changed (the budget at home, nudges, …): no plan is made or stored
    // (review M6); the reply carries the schedule as it is. Whether places are kept (Phase 12a) shapes
    // no window but gives or takes the ways remembered: the plan follows them, keeping its blocks.
    if (changed.length && !fresh && !changed.includes('places.enabled')) return res.json({ ...after, schedule: readPlan(db) });
    // Turned off: the clear planned again (or, with nothing kept, there was nothing to plan around).
    if (cleared && !fresh) return res.json({ ...after, schedule: cleared.schedule });
    const schedule = replan('profile.changed', { fresh });
    res.json({ ...after, schedule });
  });
}
