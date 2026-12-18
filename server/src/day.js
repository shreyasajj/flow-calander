// What a day looks like: its day type, its windows, its busy time and whether it has started, for
// one day or a few in a row. A day runs from the rollover (default 04:00) to the next. Reads only.
// Takes `db` and `now` as arguments; never imports db.js.
import { readDayModel } from './day-profiles.js';
import { readProfile } from './profile.js';
import { dayOf, daySpan, profileFor, expandWindows, expandBusy } from './day-windows.js';
import { localAt } from './plan.js';

const MIN = 60 * 1000;

/** Whether day shape is on, and whether to offer it (an existing database that has not answered). */
function shapeOf(values) {
  const on = values.day_shape.value === true;
  return { on, offer: !on && values.day_shape.source === 'migrated' };
}

/** The day `now` belongs to, by the profile's rollover. → 'YYYY-MM-DD' */
export function todayOf(db, now) {
  return dayOf(now, readProfile(db).values['day.rollover_minute'].value);
}

/**
 * `count` days from `day` (default: today).
 * → { today, shape: { on, offer }, days: [{ day, from, to, profile: { id, name, kind }, override,
 *     started_at, start_source, windows: [{ start_ts, end_ts, area, discretionary }],
 *     extra_windows: [{ id, start_minute, end_minute, area, discretionary, source }],
 *     busy: [{ start_ts, end_ts, type }], sleep: { from, to } | null }] }
 * `override` is true when the day type was set for that date. `windows` and `busy` are clipped to
 * the day; `windows` include the date's extra windows, listed as they were added in `extra_windows`. `sleep` is the night that begins on that date, and null while day shape is off (busy
 * time then holds only the commute).
 */
export function describeDays(db, now, { day, count = 1 } = {}) {
  const { values } = readProfile(db);
  const rollover = values['day.rollover_minute'].value;
  const shape = shapeOf(values);
  const sleep = shape.on ? { bedtime: values['sleep.bedtime_minute'].value, minutes: values['sleep.minutes'].value } : null;
  const today = dayOf(now, rollover);
  const model = readDayModel(db);
  const started = db.prepare('SELECT started_at, start_source FROM day_state WHERE day = ?');
  // Phase 12b: a day two devices started says how to undo that start, while its line can still be undone.
  const undoOf = db.prepare(`SELECT j.id FROM journal j JOIN journal_changes c ON c.entry_id = j.id
    WHERE j.verb = 'day.start' AND j.actor = 'system' AND j.undoable = 1 AND j.undone_at IS NULL AND c.tbl = 'day_state' AND c.row_id = ?
    ORDER BY j.ts DESC, j.rowid DESC LIMIT 1`);
  const days = [];
  let name = day ?? today;
  for (let i = 0; i < count; i++) {
    const { from, to } = daySpan(name, rollover);
    const profile = profileFor(model, name);
    const state = started.get(name);
    const [y, m, d] = name.split('-').map(Number);
    const bed = sleep && localAt(y, m - 1, d, sleep.bedtime);
    days.push({
      day: name,
      from,
      to,
      profile: { id: profile.id, name: profile.name, kind: profile.kind },
      override: model.overrides[name] !== undefined,
      started_at: state?.started_at ?? null,
      start_source: state?.start_source ?? null,
      windows: expandWindows(model, from, to),
      extra_windows: model.extra[name] ?? [],
      busy: expandBusy(model, { sleep }, from, to),
      sleep: sleep ? { from: bed, to: bed + sleep.minutes * MIN } : null,
      ...(state?.start_source === SIGNALS_SOURCE ? startUndo(undoOf.get(name)) : {}),
    });
    name = dayOf(to, rollover);
  }
  return { today, shape, days };
}

/** `start_undo` of a day two devices started, when its line can still be undone; nothing otherwise. */
const startUndo = (line) => (line ? { start_undo: line.id } : {});

/** Who started the day: the button in the app, a spoken "I'm awake", the phone's widget. A caller may send these. */
export const START_SOURCES = ['button', 'voice', 'widget'];
/** The fourth source, the store's own: two devices that agreed (signals-store.js judgeStart). No caller sends it. */
export const SIGNALS_SOURCE = 'signals';
/** How far back a start may be dated: the widget may send when it was tapped, offline. */
export const START_WITHIN_MS = 6 * 60 * MIN;

/** A refused start: `fields` names each mistake. Nothing was written. */
export class DayStartError extends Error {
  constructor(fields) {
    super('The day was not started');
    this.name = 'DayStartError';
    this.fields = fields;
  }
}

/**
 * Record that the day `at` belongs to (by the rollover) has started: the owner got up then, so up
 * at 03:50 and sent at 04:20 starts the day before. One row per day: a second call the same day
 * changes nothing and says so. `at` defaults to now and must lie within the last
 * six hours and not in the future. A start by readings is replaced by the owner's (replaced: true).
 * → { day, started_at, start_source, already_started, replaced? }
 */
export function startDay(db, now, { at, source = 'button' } = {}) {
  const fields = {};
  const when = at ?? now;
  if (!Number.isInteger(when) || when > now || when < now - START_WITHIN_MS) fields.at = 'out of range';
  if (!START_SOURCES.includes(source) && source !== SIGNALS_SOURCE) fields.source = 'invalid';
  if (Object.keys(fields).length) throw new DayStartError(fields);
  // The day of the moment the owner got up: up before the rollover is the day before.
  const day = todayOf(db, when);
  const existing = db.prepare('SELECT started_at, start_source FROM day_state WHERE day = ?').get(day);
  // The owner's start outranks one two devices made (Phase 12b): its time and source replace theirs, and
  // it is answered as a first start, so the day is planned again from the owner's moment.
  if (existing?.start_source === SIGNALS_SOURCE && START_SOURCES.includes(source)) {
    db.prepare('UPDATE day_state SET started_at = ?, start_source = ? WHERE day = ?').run(when, source, day);
    return { day, started_at: when, start_source: source, already_started: false, replaced: true };
  }
  if (existing) return { day, started_at: existing.started_at, start_source: existing.start_source, already_started: true };
  db.prepare('INSERT INTO day_state (day, started_at, start_source, created_at) VALUES (?, ?, ?, ?)').run(day, when, source, now);
  return { day, started_at: when, start_source: source, already_started: false };
}
