// Day types over HTTP: the day types and their windows, which day type each weekday uses, a day type
// for one date, extra hours for one date, and what a day looks like. Every write replans (reason `day.profile`) and answers
// with the schedule; one that changes hours releases kept positions from the first day it changed
// (scheduler.js changeDays). Choosing the type a day already has writes nothing and plans nothing.
// Full sign-in only: no token scope reaches these routes.
import { describeDays, todayOf, DayStartError } from '../day.js';
import { quoted, actorOf, clockOfMinute } from '../journal.js';
import { setEnergy, LEVELS } from '../energy-store.js';
import { readDayModel, createDayProfile, updateDayProfile, deleteDayProfile, setWeekdays, setOverride, isDay, DayProfileError, addDayWindow, removeDayWindow } from '../day-profiles.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** A date's day type may be set from yesterday to this many days ahead. */
export const OVERRIDE_DAYS_AHEAD = 60;
/** The most days GET /api/day describes at once. */
export const MAX_DAYS = 14;

const invalid = (res, fields) => res.status(400).json({ error: `Invalid ${Object.keys(fields)[0] || 'request'}`, code: 'invalid_request', fields });
/** Midnight UTC of a 'YYYY-MM-DD': for counting whole days between dates. */
const utcOf = (day) => Date.UTC(...day.split('-').map((n, i) => Number(n) - (i === 1 ? 1 : 0)));
const notFound = (res, what) => res.status(404).json({ error: `${what} not found`, code: 'not_found' });

/**
 * Run `fn` and answer with what it gives, or 400 with the fields of a refused change.
 */
function refused(res, fn) {
  try {
    return fn();
  } catch (e) {
    if (!(e instanceof DayProfileError)) throw e;
    invalid(res, e.fields);
    return undefined;
  }
}

/** A date as a line names it: "Thursday 10 January". */
const dateWords = (day) => new Date(utcOf(day)).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });

/** The kv key of the plan remembered when the extra window `id` was added. */
const windowPlanKey = (id) => `day_window_plan:${id}`;

/**
 * @param app  Express app (sign-in already required under /api)
 * @param {{ db, uid, replan, acting, changeDays, now, startDay }} deps   replan(reason, options?) → the stored schedule;
 *   acting(req, res, meta, fn) → { value, journal, link(schedule) } (one act of the request, index.js);
 *   changeDays(change, { release, remember, restore }?) → { value, schedule } (scheduler.js changeDays); now() → ms;
 *   startDay({ at, source, actor }) → { day, started_at, start_source, already_started, schedule, journal } (scheduler.js startMyDay);
 *   resetDay({ actor }) → Reset My Day's answer (reset.js resetMyDay)
 */
export function installDay(app, { db, uid, replan, acting, changeDays, now, startDay, resetDay }) {
  /** changeDays with `write` as one act of the request: → { value, schedule, journal } */
  const changeAsAct = (req, res, meta, write, options) => {
    let acted;
    const changed = changeDays(() => {
      acted = acting(req, res, meta, write);
      return acted.value;
    }, options);
    return { ...changed, schedule: acted.link(changed.schedule), journal: acted.journal };
  };

  app.get('/api/day', (req, res) => {
    const { day, count } = req.query;
    const fields = {};
    if (day !== undefined && !isDay(day)) fields.day = 'invalid';
    const n = count === undefined ? 1 : Number(count);
    if (count !== undefined && (typeof count !== 'string' || !/^\d+$/.test(count) || n < 1 || n > MAX_DAYS)) fields.count = 'out of range';
    if (Object.keys(fields).length) return invalid(res, fields);
    res.json(describeDays(db, now(), { day, count: n }));
  });

  app.get('/api/day-profiles', (req, res) => res.json(readDayModel(db, { fromDay: todayOf(db, now()) })));

  app.post('/api/day-profiles', (req, res) => {
    const profile = refused(res, () => createDayProfile(db, req.body ?? {}, { id: uid(), now: now(), makeId: uid }));
    if (!profile) return undefined;
    res.status(201).json({ profile, schedule: replan('day.profile') });
  });

  app.patch('/api/day-profiles/:id', (req, res) => {
    const changed = refused(res, () => changeDays(() => updateDayProfile(db, req.params.id, req.body ?? {}, { now: now(), makeId: uid }) ?? false));
    if (!changed) return undefined;
    if (changed.value === false) return notFound(res, 'Day type');
    res.json({ profile: changed.value, schedule: changed.schedule });
  });

  app.delete('/api/day-profiles/:id', (req, res) => {
    const result = deleteDayProfile(db, req.params.id, { fromDay: todayOf(db, now()) });
    if (result === 'missing') return notFound(res, 'Day type');
    if (result !== 'deleted') return res.status(409).json({ error: 'This day type is in use', code: 'conflict' });
    res.json({ ok: true, schedule: replan('day.profile') });
  });

  app.put('/api/weekdays', (req, res) => {
    const changed = refused(res, () => changeDays(() => setWeekdays(db, req.body)));
    if (!changed) return undefined;
    res.json({ weekdays: changed.value, schedule: changed.schedule });
  });

  // Start my day: once per day; a retry answers the same and writes nothing.
  app.post('/api/day/start', (req, res) => {
    const body = req.body ?? {};
    let started;
    // The store's own source is never a caller's (Phase 12b): only two devices that agree start a day so.
    if (body.source === 'signals') return invalid(res, { source: 'invalid' });
    try {
      res.locals.journaled = true;
      started = startDay({ at: body.at, source: body.source, actor: actorOf(req.principal) });
    } catch (e) {
      if (!(e instanceof DayStartError)) throw e;
      return invalid(res, e.fields);
    }
    res.json({ ok: true, day: describeDays(db, now(), { day: started.day }).days[0], already_started: started.already_started, schedule: started.schedule, journal: started.journal });
  });

  // Phase 10: a tired day, said by a tap: low for the owner's day, or back to normal; one act, no
  // replan (energy-store.js). The level already held writes nothing.
  app.post('/api/day/energy', (req, res) => {
    const level = req.body?.level;
    if (!LEVELS.includes(level)) return invalid(res, { level: 'invalid' });
    res.locals.journaled = true;
    res.json(setEnergy(db, now(), level, { actor: actorOf(req.principal) }, { makeId: uid }));
  });

  // Reset My Day: the rest of today planned again from now, as one act; with day shape on or off.
  app.post('/api/day/reset', (req, res) => {
    const body = req.body ?? {};
    if (body.scope !== undefined && body.scope !== 'today') return invalid(res, { scope: 'invalid' });
    res.locals.journaled = true;
    res.json({ ok: true, ...resetDay({ actor: actorOf(req.principal) }) });
  });

  app.put('/api/day/:day/profile', (req, res) => {
    const { day } = req.params;
    const body = req.body ?? {};
    if (!isDay(day)) return invalid(res, { day: 'invalid' });
    const at = now();
    // From yesterday (a day is not over until the rollover) to OVERRIDE_DAYS_AHEAD days ahead.
    const ahead = Math.round((utcOf(day) - utcOf(todayOf(db, at))) / DAY_MS);
    if (ahead < -1 || ahead > OVERRIDE_DAYS_AHEAD) return invalid(res, { day: 'out of range' });
    if (!('day_profile_id' in body) || (body.day_profile_id !== null && typeof body.day_profile_id !== 'string')) return invalid(res, { day_profile_id: 'invalid' });
    let changed;
    try {
      // From that day on the plan is made again, so taking a day off back gives its work back; the
      // type the day already has writes nothing, and a day before today is history.
      const name = body.day_profile_id === null ? null : db.prepare('SELECT name FROM day_profiles WHERE id = ?').get(body.day_profile_id)?.name;
      changed = changeAsAct(req, res, {
        verb: 'day.type', entity: { type: 'day', id: day },
        summary: name ? `${dateWords(day)} is now ${quoted(name)}` : `${dateWords(day)} is back to its usual type`,
      }, () => setOverride(db, day, body.day_profile_id, { now: at }));
    } catch (e) {
      if (!(e instanceof DayProfileError)) throw e;
      return notFound(res, 'Day type'); // the date and the value were checked above: only the day type can be unknown
    }
    res.json({ day: describeDays(db, now(), { day }).days[0], schedule: changed.schedule, journal: changed.journal });
  });

  // Extra hours for one date, from today to OVERRIDE_DAYS_AHEAD days ahead: taken from an issue's
  // add_window option, or by hand. Both ways replan with every kept position kept (no release), the
  // same plan the option was tried with (plan.js): only work with no place takes the new time. The
  // plan before is remembered; taking the window away plans from it again, so the plan comes back
  // as it was (pins and a block in progress as they are then).
  app.post('/api/day/:day/windows', (req, res) => {
    const { day } = req.params;
    if (!isDay(day)) return invalid(res, { day: 'invalid' });
    const at = now();
    const ahead = Math.round((utcOf(day) - utcOf(todayOf(db, at))) / DAY_MS);
    if (ahead < 0 || ahead > OVERRIDE_DAYS_AHEAD) return invalid(res, { day: 'out of range' });
    const id = uid();
    const changed = refused(res, () => changeAsAct(req, res, {
      verb: 'day.hours', entity: { type: 'day', id: day },
      summary: (w) => `${dateWords(day)}: ${w.area} ${clockOfMinute(w.start_minute)}–${clockOfMinute(w.end_minute)} added`,
    }, () => addDayWindow(db, day, req.body ?? {}, { id, now: at }), { release: false, remember: windowPlanKey(id) }));
    if (!changed) return undefined;
    // The same window again is the one there: 200, nothing written or planned.
    res.status(changed.value.id === id ? 201 : 200).json({ day: describeDays(db, now(), { day }).days[0], schedule: changed.schedule, journal: changed.journal });
  });

  app.delete('/api/day/:day/windows/:id', (req, res) => {
    const { day, id } = req.params;
    const window = db.prepare('SELECT area, start_minute, end_minute FROM day_windows WHERE id = ? AND day = ?').get(id, day);
    if (!window) return notFound(res, 'Window');
    const changed = changeAsAct(req, res, {
      verb: 'day.hours', entity: { type: 'day', id: day },
      summary: `${dateWords(day)}: ${window.area} ${clockOfMinute(window.start_minute)}–${clockOfMinute(window.end_minute)} taken away`,
    }, () => removeDayWindow(db, day, id), { release: false, restore: windowPlanKey(id) });
    res.json({ day: describeDays(db, now(), { day }).days[0], schedule: changed.schedule, journal: changed.journal });
  });
}
