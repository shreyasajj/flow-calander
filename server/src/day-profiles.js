// Day types (day profiles) and their availability windows, which day type each weekday uses, a day
// type for one date, and the old hours shape (settings workHours / personalHours) read from and
// written to the usual week. Takes `db` as an argument; never imports db.js.
import { check, v } from './validate.js';
import { expandWindows } from './day-windows.js';
import { localAt } from './plan.js';
import { WEEKDAYS, DEFAULT_WORK_HOURS, DEFAULT_PERSONAL_HOURS, dayWindow } from './settings.js';

/** The day types migration 7 seeded: never deleted. */
export const SEEDED_PROFILES = ['usual', 'office', 'day_off', 'travel', 'recovery'];
export const PROFILE_KINDS = ['usual', 'remote_workday', 'office_workday', 'day_off', 'weekend', 'travel_day', 'recovery_day', 'custom'];
const INHERIT_AREAS = ['', 'work', 'personal', 'work,personal'];
/** settings.js names weekdays from Monday; the tables number them from Sunday (Date#getDay). */
const NUMBER_OF = Object.fromEntries(WEEKDAYS.map((d, i) => [d, (i + 1) % 7]));

/** A refused change: `fields` names each mistake. Nothing was written. */
export class DayProfileError extends Error {
  constructor(fields) {
    super('The day types were not changed');
    this.name = 'DayProfileError';
    this.fields = fields;
  }
}

const windowSpec = v.object({
  weekday: (value, path) => (value === null ? { value } : v.integer({ min: 0, max: 6 })(value, path)),
  start_minute: v.integer({ min: 0, max: 1439 }),
  end_minute: v.integer({ min: 1, max: 2880 }),
  area: v.oneOf(['work', 'personal']),
  discretionary: v.optional(v.boolean),
});
const windowsSpec = (value, path) => {
  if (!Array.isArray(value)) return { fields: { [path]: 'invalid' } };
  const fields = {};
  // A window as read back (with its id) may be sent again: the id is not kept, windows are replaced.
  const withoutId = (w) => {
    if (w === null || typeof w !== 'object') return w;
    const { id: _id, ...rest } = w;
    return rest;
  };
  const out = value.map((w, i) => {
    const result = check(withoutId(w), windowSpec, `${path}.${i}`);
    if (result.fields) Object.assign(fields, result.fields);
    else if (result.value.end_minute <= result.value.start_minute) fields[`${path}.${i}.end_minute`] = 'not after start_minute';
    return result.value;
  });
  return Object.keys(fields).length ? { fields } : { value: out };
};
const name = (value, path) => {
  if (typeof value !== 'string' || !value.trim()) return { fields: { [path]: 'required' } };
  return value.trim().length > 100 ? { fields: { [path]: 'too long' } } : { value: value.trim() };
};
const nullable = (spec) => (value, path) => (value === null ? { value: null } : spec(value, path));
const PROFILE_FIELDS = {
  name,
  kind: v.oneOf(PROFILE_KINDS),
  inherit_id: nullable(v.string({ max: 100 })),
  inherit_areas: v.oneOf(INHERIT_AREAS),
  commute_before_minutes: v.integer({ min: 0, max: 240 }),
  commute_after_minutes: v.integer({ min: 0, max: 240 }),
  utilisation_percent: nullable(v.integer({ min: 10, max: 100 })),
  windows: windowsSpec,
};

const rowOf = (db, id) => db.prepare('SELECT * FROM day_profiles WHERE id = ?').get(id);
const windowRows = (db) => db.prepare(`SELECT id, day_profile_id, weekday, start_minute, end_minute, area, discretionary
  FROM availability_windows ORDER BY COALESCE(weekday, -1), start_minute, area, id`).all();
const toWindow = (w) => ({ id: w.id, weekday: w.weekday, start_minute: w.start_minute, end_minute: w.end_minute, area: w.area, discretionary: Boolean(w.discretionary) });
const toProfile = (p, windows) => ({
  id: p.id, name: p.name, kind: p.kind, inherit_id: p.inherit_id, inherit_areas: p.inherit_areas,
  commute_before_minutes: p.commute_before_minutes, commute_after_minutes: p.commute_after_minutes, utilisation_percent: p.utilisation_percent,
  windows: windows.filter((w) => w.day_profile_id === p.id).map(toWindow),
});

const toExtra = (w) => ({ id: w.id, start_minute: w.start_minute, end_minute: w.end_minute, area: w.area, discretionary: Boolean(w.discretionary), source: w.source });

/** The extra windows of each date from `fromDay` on. → { 'YYYY-MM-DD': [{ id, start_minute, end_minute, area, discretionary, source }] } */
function extraWindows(db, fromDay) {
  const extra = {};
  for (const w of db.prepare('SELECT * FROM day_windows WHERE day >= ? ORDER BY day, start_minute, id').all(fromDay ?? '')) (extra[w.day] ??= []).push(toExtra(w));
  return extra;
}

/**
 * → { profiles: [{ id, name, kind, inherit_id, inherit_areas, commute_before_minutes,
 *     commute_after_minutes, utilisation_percent, windows: [{ id, weekday, start_minute, end_minute,
 *     area, discretionary }] }], weekdays: { 0: id, … 6: id }, overrides: { 'YYYY-MM-DD': id },
 *     extra: { 'YYYY-MM-DD': [{ id, start_minute, end_minute, area, discretionary, source }] } }
 * Profiles in the order they were made; overrides and extra windows of days before `fromDay` are left out.
 */
export function readDayModel(db, { fromDay } = {}) {
  const windows = windowRows(db);
  const profiles = db.prepare('SELECT * FROM day_profiles ORDER BY rowid').all().map((p) => toProfile(p, windows));
  const weekdays = Object.fromEntries(db.prepare('SELECT weekday, day_profile_id FROM weekday_profiles ORDER BY weekday').all().map((r) => [r.weekday, r.day_profile_id]));
  const overrides = Object.fromEntries(db.prepare('SELECT day, day_profile_id FROM day_overrides WHERE day >= ? ORDER BY day').all(fromDay ?? '').map((r) => [r.day, r.day_profile_id]));
  return { profiles, weekdays, overrides, extra: extraWindows(db, fromDay) };
}

/** The most extra windows one date may have. */
export const MAX_EXTRA_WINDOWS = 4;
const EXTRA_SOURCES = ['option', 'manual'];
/** The longest extra window an add_window option offers (plan-issues.js MAX_EXTRA_MINUTES). */
const MAX_OPTION_MINUTES = 180;
const extraSpec = v.object({
  start_minute: v.integer({ min: 0, max: 1439 }),
  end_minute: v.integer({ min: 1, max: 1440 }),
  area: v.oneOf(['work', 'personal']),
  discretionary: v.optional(v.boolean),
  source: v.optional(v.oneOf(EXTRA_SOURCES)),
});

/**
 * Add a window to one date (`day`), validated as a day type's window is (without a weekday), at
 * most MAX_EXTRA_WINDOWS a date. Throws DayProfileError. → the row as readDayModel lists it
 */
export function addDayWindow(db, day, fields, { id, now }) {
  if (!isDay(day)) throw new DayProfileError({ day: 'invalid' });
  const result = check(fields, extraSpec);
  if (result.fields) throw new DayProfileError(result.fields);
  const w = result.value;
  if (w.end_minute <= w.start_minute) throw new DayProfileError({ end_minute: 'not after start_minute' });
  // On the planner's quarter hours, within the date.
  if (w.start_minute % 15) throw new DayProfileError({ start_minute: 'off step' });
  if (w.end_minute % 15) throw new DayProfileError({ end_minute: 'off step' });
  const source = w.source ?? 'option';
  if (source === 'option' && w.end_minute - w.start_minute > MAX_OPTION_MINUTES) throw new DayProfileError({ end_minute: 'too long' });
  // The same window again: the one there, nothing written.
  const same = db.prepare('SELECT * FROM day_windows WHERE day = ? AND start_minute = ? AND end_minute = ? AND area = ? AND discretionary = ? AND source = ?')
    .get(day, w.start_minute, w.end_minute, w.area, w.discretionary ? 1 : 0, source);
  if (same) return toExtra(same);
  const [y, m, d] = day.split('-').map(Number);
  const windows = expandWindows(readDayModel(db), localAt(y, m - 1, d, w.start_minute), localAt(y, m - 1, d, w.end_minute));
  // Time its area already has that date (its own hours, a discretionary window, another extra window) is not added again.
  if (windows.some((x) => x.area === w.area || x.discretionary)) throw new DayProfileError({ start_minute: `overlaps ${w.area} hours` });
  // Never inside the other area's fixed hours: personal time is not taken out of work hours, nor
  // work out of personal ones (the planner offers none such either).
  const other = w.area === 'work' ? 'personal' : 'work';
  if (windows.some((x) => x.area === other && !x.discretionary)) throw new DayProfileError({ area: `inside ${other} hours` });
  if (db.prepare('SELECT COUNT(*) AS n FROM day_windows WHERE day = ?').get(day).n >= MAX_EXTRA_WINDOWS) throw new DayProfileError({ day: 'too many' });
  db.prepare(`INSERT INTO day_windows (id, day, start_minute, end_minute, area, discretionary, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, day, w.start_minute, w.end_minute, w.area, w.discretionary ? 1 : 0, source, now);
  return toExtra(db.prepare('SELECT * FROM day_windows WHERE id = ?').get(id));
}

/** Remove the extra window `id` of `day`. → 'deleted' | 'missing' */
export function removeDayWindow(db, day, id) {
  return db.prepare('DELETE FROM day_windows WHERE id = ? AND day = ?').run(id, day).changes ? 'deleted' : 'missing';
}

/** Check the fields of a profile `id` (null when new); a new one needs a name. → clean fields */
function checkProfile(db, id, fields, { partial }) {
  const result = check(fields, v.object(PROFILE_FIELDS, { partial: true }));
  if (result.fields) throw new DayProfileError(result.fields);
  const clean = result.value;
  if (!partial && clean.name === undefined) throw new DayProfileError({ name: 'required' });
  if (clean.inherit_id) {
    const parent = rowOf(db, clean.inherit_id);
    if (!parent) throw new DayProfileError({ inherit_id: 'not found' });
    if (id === 'usual') throw new DayProfileError({ inherit_id: 'not allowed' });
    if (parent.inherit_id || parent.id === id) throw new DayProfileError({ inherit_id: 'inherits itself' });
    if (id && db.prepare('SELECT 1 FROM day_profiles WHERE inherit_id = ?').get(id)) throw new DayProfileError({ inherit_id: 'inherited from' });
  }
  return clean;
}

function insertWindows(db, profileId, windows, { now, makeId }) {
  const insert = db.prepare(`INSERT INTO availability_windows (id, day_profile_id, weekday, start_minute, end_minute, area, discretionary, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const w of windows) insert.run(makeId(), profileId, w.weekday, w.start_minute, w.end_minute, w.area, w.discretionary ? 1 : 0, now);
}

const profileById = (db, id) => toProfile(rowOf(db, id), windowRows(db));

/** Create a day type (kind `custom` unless given), with its windows. → the profile. Throws DayProfileError. */
export function createDayProfile(db, fields, { id, now, makeId }) {
  const clean = checkProfile(db, null, fields, { partial: false });
  db.transaction(() => {
    db.prepare(`INSERT INTO day_profiles (id, name, kind, inherit_id, inherit_areas, commute_before_minutes, commute_after_minutes, utilisation_percent, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, clean.name, clean.kind ?? 'custom', clean.inherit_id ?? null, clean.inherit_areas ?? '',
      clean.commute_before_minutes ?? 0, clean.commute_after_minutes ?? 0, clean.utilisation_percent ?? null, now);
    insertWindows(db, id, clean.windows ?? [], { now, makeId });
  })();
  return profileById(db, id);
}

/**
 * Change a day type; `windows`, when given, replaces all of its windows (none is a day with no fixed
 * time). A seeded one keeps its kind. → the profile, or null when unknown. Throws DayProfileError.
 */
export function updateDayProfile(db, id, fields, { now, makeId }) {
  const row = rowOf(db, id);
  if (!row) return null;
  const { windows, ...clean } = checkProfile(db, id, fields, { partial: true });
  // A seeded day type keeps its kind: clients find it by its kind.
  if (SEEDED_PROFILES.includes(id) && clean.kind !== undefined && clean.kind !== row.kind) throw new DayProfileError({ kind: 'not allowed' });
  db.transaction(() => {
    for (const [key, value] of Object.entries(clean)) db.prepare(`UPDATE day_profiles SET ${key} = ? WHERE id = ?`).run(value, id);
    if (windows) {
      db.prepare('DELETE FROM availability_windows WHERE day_profile_id = ?').run(id);
      insertWindows(db, id, windows, { now, makeId });
    }
  })();
  return profileById(db, id);
}

/**
 * Delete a custom day type nothing uses: no weekday, and no date from `fromDay` on (an override of
 * an earlier date goes with it). → 'deleted' | 'missing' | 'seeded' | 'in_use'
 */
export function deleteDayProfile(db, id, { fromDay } = {}) {
  if (!rowOf(db, id)) return 'missing';
  if (SEEDED_PROFILES.includes(id)) return 'seeded';
  if (db.prepare('SELECT 1 FROM weekday_profiles WHERE day_profile_id = ?').get(id)
    || db.prepare('SELECT 1 FROM day_overrides WHERE day_profile_id = ? AND day >= ?').get(id, fromDay ?? '')) return 'in_use';
  db.prepare('DELETE FROM day_profiles WHERE id = ?').run(id);
  return 'deleted';
}

/** Which day type each weekday uses, in part: { weekday (0 Sunday … 6): profileId }. → the whole map */
export function setWeekdays(db, map) {
  if (map === null || typeof map !== 'object' || Array.isArray(map)) throw new DayProfileError({ '': 'invalid' });
  const fields = {};
  for (const [weekday, profileId] of Object.entries(map)) {
    if (!/^[0-6]$/.test(weekday)) fields[weekday] = 'unknown';
    else if (typeof profileId !== 'string' || !rowOf(db, profileId)) fields[weekday] = 'not found';
  }
  if (Object.keys(fields).length) throw new DayProfileError(fields);
  const set = db.prepare('UPDATE weekday_profiles SET day_profile_id = ? WHERE weekday = ?');
  db.transaction(() => {
    for (const [weekday, profileId] of Object.entries(map)) set.run(profileId, Number(weekday));
  })();
  return readDayModel(db).weekdays;
}

/** Whether `day` is a real date written 'YYYY-MM-DD'. */
export function isDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const [y, m, d] = day.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/**
 * Use `profileId` on `day` instead of its weekday's day type; null, or the weekday's own type, removes
 * that. Choosing the type the day already has changes nothing. → whether anything was written
 */
export function setOverride(db, day, profileId, { now = 0 } = {}) {
  if (!isDay(day)) throw new DayProfileError({ day: 'invalid' });
  if (profileId !== null && (typeof profileId !== 'string' || !rowOf(db, profileId))) throw new DayProfileError({ day_profile_id: 'not found' });
  const [y, m, d] = day.split('-').map(Number);
  const weekday = db.prepare('SELECT day_profile_id AS id FROM weekday_profiles WHERE weekday = ?').get(new Date(Date.UTC(y, m - 1, d)).getUTCDay()).id;
  const stored = db.prepare('SELECT day_profile_id AS id FROM day_overrides WHERE day = ?').get(day)?.id;
  const wanted = profileId ?? weekday;
  if (wanted === (stored ?? weekday)) return false;
  if (wanted === weekday) db.prepare('DELETE FROM day_overrides WHERE day = ?').run(day);
  else db.prepare(`INSERT INTO day_overrides (day, day_profile_id, created_at) VALUES (?, ?, ?)
    ON CONFLICT(day) DO UPDATE SET day_profile_id = excluded.day_profile_id`).run(day, profileId, now);
  return true;
}

const hm = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
/**
 * The usual week's first non-discretionary window of `area` on each weekday (one for every day counts
 * too) that the old hours shape can show: one that starts after its day's midnight (an old row such
 * as 25:30–27:00, the small hours of the next day, kept from before P4) is left out.
 */
function shownWindows(db, area) {
  const rows = db.prepare(`SELECT id, weekday, start_minute, end_minute FROM availability_windows
    WHERE day_profile_id = 'usual' AND area = ? AND discretionary = 0 AND start_minute < 1440 ORDER BY start_minute, id`).all(area);
  return Object.fromEntries(WEEKDAYS.map((d) => [d, rows.find((r) => r.weekday === NUMBER_OF[d] || r.weekday === null) ?? null]));
}

/**
 * The old hours shape of `area`, from the usual week: per weekday its first non-discretionary window
 * as { enabled: true, start, end } (an end past midnight as the next day's time with overnight: true);
 * a weekday without one is { enabled: false, start, end } with the times `remembered` (the settings
 * blob's hours) holds for it, or the defaults.
 */
export function hoursFromWindows(db, area, remembered = {}) {
  const shown = shownWindows(db, area);
  const defaults = area === 'work' ? DEFAULT_WORK_HOURS : DEFAULT_PERSONAL_HOURS;
  return Object.fromEntries(WEEKDAYS.map((d) => {
    const w = shown[d];
    if (!w) {
      const kept = remembered[d] ?? defaults[d];
      return [d, { enabled: false, start: kept.start, end: kept.end }];
    }
    const out = { enabled: true, start: hm(w.start_minute), end: hm(w.end_minute > 1440 ? w.end_minute - 1440 : w.end_minute) };
    if (w.end_minute > 1440) out.overnight = true;
    return [d, out];
  }));
}

/**
 * Apply the old hours shape (validated, any subset of weekdays) to the usual week: for each weekday
 * whose window differs from what hoursFromWindows shows, replace that weekday's non-discretionary
 * windows of the area with the one sent (none when the day is off, or its end is not after its start
 * without overnight). Discretionary windows and other day types are not touched. → the weekdays changed
 */
export function applyHours(db, area, hours, { now, makeId }) {
  const shown = shownWindows(db, area);
  const changed = [];
  db.transaction(() => {
    for (const d of WEEKDAYS.filter((w) => hours[w])) {
      const wanted = dayWindow(hours[d]);
      const current = shown[d];
      if (wanted ? current && current.start_minute === wanted.start && current.end_minute === wanted.end : !current) continue;
      db.prepare(`DELETE FROM availability_windows WHERE day_profile_id = 'usual' AND area = ? AND discretionary = 0 AND weekday = ?`).run(area, NUMBER_OF[d]);
      if (wanted) insertWindows(db, 'usual', [{ weekday: NUMBER_OF[d], start_minute: wanted.start, end_minute: wanted.end, area }], { now, makeId });
      changed.push(d);
    }
  })();
  return changed;
}
