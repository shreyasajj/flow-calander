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
 *     busy: [{ start_ts, end_ts, type }], sleep: { from, to } | null }] }
 * `override` is true when the day type was set for that date. `windows` and `busy` are clipped to
 * the day. `sleep` is the night that begins on that date, and null while day shape is off (busy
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
      busy: expandBusy(model, { sleep }, from, to),
      sleep: sleep ? { from: bed, to: bed + sleep.minutes * MIN } : null,
    });
    name = dayOf(to, rollover);
  }
  return { today, shape, days };
}
