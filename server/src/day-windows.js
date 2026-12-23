// Concrete availability windows, sleep and commute for any span of days, from the day model
// (day-profiles.js readDayModel), by the local clock; and the day a moment belongs to. Pure, like
// plan.js: no database, no clock; imports only the planner.
//
// A window belongs to the calendar date it starts on, and its edges are the moments the local clock
// reads them on that date (plan.js localAt: a reading the clock skips is the moment it resumes, one
// it shows twice is the first time), so minutes past 24:00 run into the next date and a clock
// change moves nothing. The rollover only decides which *day* a moment counts towards.
import { localAt, mergeIntervals } from './plan.js';

const MIN = 60 * 1000;
const pad = (n) => String(n).padStart(2, '0');
/** 'YYYY-MM-DD' of the local date (y, m, d); d may overflow the month. */
const nameOf = (y, m, d) => {
  const t = new Date(y, m, d);
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
};
const partsOf = (day) => {
  const [y, m, d] = day.split('-').map(Number);
  return [y, m - 1, d];
};

/** The day a moment belongs to: its local date, or the date before while the local clock has not reached the rollover. → 'YYYY-MM-DD' */
export function dayOf(ts, rolloverMinute) {
  const t = new Date(ts);
  const [y, m, d] = [t.getFullYear(), t.getMonth(), t.getDate()];
  return ts < localAt(y, m, d, rolloverMinute) ? nameOf(y, m, d - 1) : nameOf(y, m, d);
}

/** [from, to) of a day: when the local clock reads the rollover on its date, to the same on the next date (23 or 25 hours when the clocks change). */
export function daySpan(day, rolloverMinute) {
  const [y, m, d] = partsOf(day);
  return { from: localAt(y, m, d, rolloverMinute), to: localAt(y, m, d + 1, rolloverMinute) };
}

/** The days that overlap [from, to), in order, each whole. → [{ day, from, to }] */
export function daysBetween(from, to, rolloverMinute) {
  const days = [];
  let day = dayOf(from, rolloverMinute);
  while (from < to) {
    const span = daySpan(day, rolloverMinute);
    days.push({ day, ...span });
    if (span.to >= to) break;
    const [y, m, d] = partsOf(day);
    day = nameOf(y, m, d + 1);
  }
  return days;
}

/** The day type used on `day`: its override, else its weekday's. → profile object */
export function profileFor(model, day) {
  const [y, m, d] = partsOf(day);
  const id = model.overrides[day] ?? model.weekdays[new Date(y, m, d).getDay()];
  return model.profiles.find((p) => p.id === id);
}

/** The windows a date has (minutes from its midnight): its day type's own for that weekday, and the inherited ones of the allowed areas. */
function windowsOfDate(model, byId, y, m, d) {
  const profile = profileFor(model, nameOf(y, m, d));
  const weekday = new Date(y, m, d).getDay();
  const forDay = (w) => w.weekday === null || w.weekday === weekday;
  const own = profile.windows.filter(forDay);
  const areas = profile.inherit_areas ? profile.inherit_areas.split(',') : [];
  const inherited = profile.inherit_id && byId.has(profile.inherit_id)
    ? byId.get(profile.inherit_id).windows.filter((w) => forDay(w) && areas.includes(w.area)) : [];
  return { profile, windows: [...own, ...inherited] };
}

/** Each local date from the one before `from` until one that starts at or after `to`: fn(y, m, d). */
function eachDate(from, to, fn) {
  const first = new Date(from);
  for (let i = -1; ; i++) {
    const [y, m, d] = [first.getFullYear(), first.getMonth(), first.getDate() + i];
    if (localAt(y, m, d, 0) >= to) break;
    fn(y, m, d);
  }
}

const byStart = (a, b) => a.start_ts - b.start_ts || a.end_ts - b.end_ts;

/**
 * Concrete windows of [from, to): for each date from the one before `from`, the windows of its day
 * type (and the inherited ones) and its extra windows (`model.extra`, when there are any), each edge
 * set by the local clock on that date, clipped to [from, to); windows of one area and one flag that
 * touch or overlap are merged.
 * → [{ start_ts, end_ts, area, discretionary }] in start order
 */
export function expandWindows(model, from, to) {
  const byId = new Map(model.profiles.map((p) => [p.id, p]));
  const groups = new Map();
  eachDate(from, to, (y, m, d) => {
    for (const w of [...windowsOfDate(model, byId, y, m, d).windows, ...(model.extra?.[nameOf(y, m, d)] ?? [])]) {
      const s = Math.max(from, localAt(y, m, d, w.start_minute));
      const e = Math.min(to, localAt(y, m, d, w.end_minute));
      if (e <= s) continue;
      const key = `${w.area}:${w.discretionary ? 1 : 0}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push([s, e]);
    }
  });
  const out = [];
  for (const [key, list] of groups) {
    const [area, flag] = key.split(':');
    for (const [start_ts, end_ts] of mergeIntervals(list)) out.push({ start_ts, end_ts, area, discretionary: flag === '1' });
  }
  return out.sort((a, b) => byStart(a, b) || (a.area < b.area ? -1 : a.area > b.area ? 1 : 0) || a.discretionary - b.discretionary);
}

/**
 * Hard time of [from, to), clipped to it: with `sleep` ({ bedtime: minutes from midnight, up to
 * 1800 for 06:00 the next morning; minutes }), one interval per date from bedtime for that many
 * minutes of elapsed time; and the day type's commute before the first and after the last work
 * window of each date. → [{ start_ts, end_ts, type: 'sleep' | 'commute' }] in start order
 */
export function expandBusy(model, { sleep } = {}, from, to) {
  const byId = new Map(model.profiles.map((p) => [p.id, p]));
  const out = [];
  const add = (start, end, type) => {
    const s = Math.max(from, start);
    const e = Math.min(to, end);
    if (e > s) out.push({ start_ts: s, end_ts: e, type });
  };
  eachDate(from, to, (y, m, d) => {
    if (sleep) {
      const bed = localAt(y, m, d, sleep.bedtime);
      add(bed, bed + sleep.minutes * MIN, 'sleep');
    }
    const { profile, windows } = windowsOfDate(model, byId, y, m, d);
    const work = windows.filter((w) => w.area === 'work');
    if (!work.length) return;
    const first = localAt(y, m, d, Math.min(...work.map((w) => w.start_minute)));
    const last = localAt(y, m, d, Math.max(...work.map((w) => w.end_minute)));
    if (profile.commute_before_minutes) add(first - profile.commute_before_minutes * MIN, first, 'commute');
    if (profile.commute_after_minutes) add(last, last + profile.commute_after_minutes * MIN, 'commute');
  });
  return out.sort((a, b) => byStart(a, b) || (a.type < b.type ? -1 : 1));
}
