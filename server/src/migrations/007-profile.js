// The operating profile and day types (docs/superpowers/plans/2026-12-10-phase-4.md, Task 2): the
// profile's numbers, day profiles with their availability windows, the weekday map, per-date
// overrides, the day's start, transition costs, and travel and kind-of-activity fields on tasks,
// events and series. The work and personal hours of the settings row become the windows of the
// "usual" day profile, exactly the days the planner gave time before; the row is left as it is.
// An existing database starts with day shape off. Self-contained on purpose (the defaults and the
// reading of hours are copied here): a released migration must not change when other code does.
// Released: never edit; add a new migration.

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']; // index = weekday number
const day = (enabled, start, end) => ({ enabled, start, end });
const WORK = { sat: day(false, '10:00', '14:00'), sun: day(false, '10:00', '14:00') };
const PERSONAL = { sat: day(true, '09:00', '19:00'), sun: day(true, '09:00', '19:00') };
for (const d of ['mon', 'tue', 'wed', 'thu', 'fri']) {
  WORK[d] = day(true, '09:00', '17:00');
  PERSONAL[d] = day(true, '17:30', '21:30');
}

/**
 * Minutes from midnight of a stored time, read as the planner before this phase read it: the
 * numbers before and after the first colon, anything after a second one ignored ('09:00:00' is
 * 9:00, '9:5' is 9:05, '25:30' is 1:30 the next morning). Null where that gave no number.
 */
function clock(hm) {
  if (typeof hm !== 'string') return null;
  const [h, m] = hm.split(':').map(Number);
  const minutes = h * 60 + m;
  return Number.isFinite(minutes) ? minutes : null;
}

/** The window a stored hours day gave the planner, in minutes from that day's midnight, or null. */
function windowOf(hours) {
  if (hours === null || typeof hours !== 'object' || !hours.enabled) return null;
  const start = clock(hours.start);
  const end = clock(hours.end);
  if (start === null || end === null || (hours.overnight !== undefined && typeof hours.overnight !== 'boolean')) return null;
  // An end past 48:00 is cut to it: the most a window holds (the next day's midnight).
  const until = Math.min(2880, hours.overnight === true && end <= start ? end + 1440 : end);
  return until > start ? { start, end: until } : null;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Seeded transition costs in minutes: the spec's ranges at their midpoint, rounded up to five minutes. */
export const SEEDED_TRANSITIONS = [
  ['household', 'work_computer', 15], ['household', 'personal_computer', 15],
  ['work_computer', 'personal_computer', 25], ['personal_computer', 'work_computer', 25],
  ['exercise', 'work_computer', 40], ['exercise', 'personal_computer', 40],
  ['errand', '*', 55], ['travel', '*', 55], ['social', '*', 55], ['*', 'rest', 0], ['*', 'eating', 0],
];

export default {
  version: 7,
  name: 'profile',
  // `now` is the runner's clock (migrate.js), for the rows' created_at.
  up(db, { now = Date.now() } = {}) {
    const existing = Boolean(db.prepare('SELECT 1 FROM tasks LIMIT 1').get() || db.prepare('SELECT 1 FROM settings LIMIT 1').get());
    db.exec(`
CREATE TABLE profile (key TEXT PRIMARY KEY, value TEXT NOT NULL, source TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE day_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  inherit_id TEXT REFERENCES day_profiles(id) ON DELETE SET NULL,
  inherit_areas TEXT NOT NULL DEFAULT '',
  commute_before_minutes INTEGER NOT NULL DEFAULT 0,
  commute_after_minutes INTEGER NOT NULL DEFAULT 0,
  utilisation_percent INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE availability_windows (
  id TEXT PRIMARY KEY,
  day_profile_id TEXT NOT NULL REFERENCES day_profiles(id) ON DELETE CASCADE,
  weekday INTEGER,
  start_minute INTEGER NOT NULL,
  end_minute INTEGER NOT NULL,
  area TEXT NOT NULL,
  discretionary INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX availability_windows_profile ON availability_windows (day_profile_id);
CREATE TABLE weekday_profiles (weekday INTEGER PRIMARY KEY, day_profile_id TEXT NOT NULL REFERENCES day_profiles(id));
CREATE TABLE day_overrides (day TEXT PRIMARY KEY, day_profile_id TEXT NOT NULL REFERENCES day_profiles(id) ON DELETE CASCADE, created_at INTEGER NOT NULL);
CREATE TABLE day_state (day TEXT PRIMARY KEY, started_at INTEGER NOT NULL, start_source TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE transition_costs (
  from_context TEXT NOT NULL, to_context TEXT NOT NULL, minutes INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'default',
  PRIMARY KEY (from_context, to_context)
);
ALTER TABLE tasks ADD COLUMN context TEXT;
ALTER TABLE tasks ADD COLUMN travel_before_minutes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN travel_after_minutes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN travel_before_minutes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN travel_after_minutes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE event_series ADD COLUMN travel_before_minutes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE event_series ADD COLUMN travel_after_minutes INTEGER NOT NULL DEFAULT 0;
INSERT INTO kv (key, value) VALUES ('profile_version', '1');
`);
    const profile = db.prepare(`INSERT INTO day_profiles (id, name, kind, inherit_id, inherit_areas, utilisation_percent, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    profile.run('usual', 'Usual', 'usual', null, '', null, now);
    profile.run('office', 'Office day', 'office_workday', 'usual', 'work,personal', null, now);
    profile.run('day_off', 'Day off', 'day_off', 'usual', 'personal', null, now);
    profile.run('travel', 'Travel day', 'travel_day', null, '', null, now);
    profile.run('recovery', 'Recovery day', 'recovery_day', 'usual', 'personal', 30, now);
    const window = db.prepare(`INSERT INTO availability_windows (id, day_profile_id, weekday, start_minute, end_minute, area, discretionary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?)`);
    window.run('w-day_off-personal', 'day_off', null, 9 * 60, 17 * 60, 'personal', now);
    const weekday = db.prepare("INSERT INTO weekday_profiles (weekday, day_profile_id) VALUES (?, 'usual')");
    for (let w = 0; w < 7; w++) weekday.run(w);

    // The hours as the planner read them: the stored day where there is one, else the default.
    const row = db.prepare("SELECT value FROM settings WHERE key = 'app'").get();
    const stored = row ? JSON.parse(row.value) : {};
    for (const [area, key, defaults] of [['work', 'workHours', WORK], ['personal', 'personalHours', PERSONAL]]) {
      const saved = isObject(stored) && isObject(stored[key]) ? stored[key] : {};
      WEEKDAYS.forEach((name, w) => {
        const span = windowOf(Object.hasOwn(saved, name) ? saved[name] : defaults[name]);
        if (span) window.run(`w-usual-${area}-${w}`, 'usual', w, span.start, span.end, area, now);
      });
    }

    if (existing) db.prepare("INSERT INTO profile (key, value, source, updated_at) VALUES ('day_shape', 'false', 'migrated', ?)").run(now);
    const pair = db.prepare('INSERT INTO transition_costs (from_context, to_context, minutes) VALUES (?, ?, ?)');
    for (const [from, to, minutes] of SEEDED_TRANSITIONS) pair.run(from, to, minutes);
  },
};
