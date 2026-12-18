// The operating profile: the numbers that shape a day (sessions, breaks, the share of personal time
// planned, sleep, the day's rollover, transition gaps), each with a default from the spec, a range
// and where its value came from: `default` (no row), `migrated`, `stated`. What P11 learns is not a
// profile value: it is its own row (learning-store.js), and a stated value always wins when higher.
// Takes `db` and `now` as arguments; never imports db.js.
import { check, v } from './validate.js';
import { SEEDED_TRANSITIONS } from './migrations/007-profile.js';

/** The kinds of activity a task may have (tasks.context); null is unknown. */
export const CONTEXTS = ['work_computer', 'personal_computer', 'admin', 'household', 'exercise', 'errand', 'social', 'travel', 'eating', 'rest'];

const minutes = (min, max) => v.integer({ min, max, step: 15 });
/** Every key: its default and what a value must be. */
export const PROFILE_KEYS = {
  day_shape: { default: true, spec: v.boolean },
  'focus.preferred_minutes': { default: 150, spec: minutes(30, 240) },
  'focus.min_minutes': { default: 60, spec: minutes(15, 120) },
  'focus.max_minutes': { default: 180, spec: minutes(60, 300) },
  'recovery.minutes': { default: 45, spec: minutes(15, 120) },
  'recovery.min_minutes': { default: 15, spec: minutes(15, 120) },
  'small_task.minutes': { default: 30, spec: minutes(15, 60) },
  'utilisation.percent': { default: 65, spec: v.integer({ min: 10, max: 100 }) },
  'sleep.bedtime_minute': { default: 1410, spec: v.integer({ min: 1080, max: 1800 }) },
  'sleep.minutes': { default: 480, spec: minutes(240, 720) },
  'day.rollover_minute': { default: 240, spec: minutes(0, 720) },
  'transition.same_context_minutes': { default: 10, spec: v.integer({ min: 0, max: 120 }) },
  'transition.default_minutes': { default: 15, spec: v.integer({ min: 0, max: 120 }) },
  // The safety margin before a date: a share of the work left (at least 15 minutes), counted in
  // time the task could be worked on (obligations.js). It moves no block.
  'obligation.margin_percent': { default: 25, spec: v.integer({ min: 0, max: 100 }) },
  // A focus session (focus-sessions.js): how much "+30 min" and going on by itself add, the minutes
  // after a long interruption that are held but not counted (0: none), and whether a session goes on
  // by itself while nothing is in the way (the autonomy class session.continue). No Settings row.
  'focus.extension_minutes': { default: 30, spec: minutes(15, 120) },
  'focus.restart_minutes': { default: 10, spec: v.integer({ min: 0, max: 30 }) },
  'focus.auto_continue': { default: true, spec: v.boolean },
  // Nudges (Phase 7): whether Flow speaks up by itself (the autonomy class nudge.send), and how many
  // minutes before a moment it says so. No Settings row.
  'nudge.enabled': { default: true, spec: v.boolean },
  'nudge.lead_minutes': { default: 5, spec: v.integer({ min: 0, max: 30 }) },
  // Projects (8a): how many may be active before Flow asks first. No Settings row.
  'projects.active_limit': { default: 3, spec: v.integer({ min: 1, max: 20 }) },
  // What is kept up at home (Phase 10): the minutes a day today's few may take. It takes no planned
  // time: it is said beside the plan. Changed on Tasks, Home; no Settings row.
  'upkeep.minutes': { default: 25, spec: v.integer({ min: 5, max: 120, step: 5 }) },
  // Phase 11: whether Flow allows more time before a date where finished work has kept running over
  // (the autonomy class learning.adjust). It moves recommended starts, never a block. No Settings row.
  'learning.enabled': { default: true, spec: v.boolean },
  // Phase 12a: whether Flow keeps where events are (their location text) and the ways there remembered
  // for them. Off: none is stored, and every way is the event's own. It gates storing; it shapes nothing.
  'places.enabled': { default: true, spec: v.boolean },
  // Phase 12b: whether two devices that agree the owner is up may start the day (the autonomy class
  // day.start_signals). It says who starts the day, never where a block goes; no reading is cleared.
  'signals.start_day': { default: true, spec: v.boolean },
};
/** Keys that change nothing about where blocks go: what is said about the plan, not the plan. */
export const NOT_SHAPING = ['obligation.margin_percent', 'focus.extension_minutes', 'focus.restart_minutes', 'focus.auto_continue', 'nudge.enabled', 'nudge.lead_minutes',
  'projects.active_limit', 'upkeep.minutes', 'learning.enabled', 'places.enabled', 'signals.start_day'];
/** Keys whose change alters where blocks may go: a change to one of them replans from scratch (Task 12). */
export const SHAPE_KEYS = Object.keys(PROFILE_KEYS).filter((key) => !NOT_SHAPING.includes(key));

/** A refused profile write: `fields` names each mistake by key. Nothing was written. */
export class ProfileError extends Error {
  constructor(fields) {
    super('The profile was not changed');
    this.name = 'ProfileError';
    this.fields = fields;
  }
}

const pairKey = (from, to) => `${from}>${to}`;
const kind = v.oneOf([...CONTEXTS, '*']);
const pairSpec = v.object({ from: kind, to: kind, minutes: (value, path) => (value === null ? { value: null } : v.integer({ min: 0, max: 240 })(value, path)) });

const version = (db) => Number(db.prepare("SELECT value FROM kv WHERE key = 'profile_version'").get().value);
const rows = (db) => new Map(db.prepare('SELECT key, value, source FROM profile').all().map((r) => [r.key, { value: JSON.parse(r.value), source: r.source }]));

/** → { version, values: { key: { value, source, default } }, transitions: [{ from, to, minutes, source }] } */
export function readProfile(db) {
  const stored = rows(db);
  const values = {};
  for (const [key, { default: def }] of Object.entries(PROFILE_KEYS)) {
    values[key] = stored.has(key) ? { ...stored.get(key), default: def } : { value: def, source: 'default', default: def };
  }
  const transitions = db.prepare('SELECT from_context AS "from", to_context AS "to", minutes, source FROM transition_costs ORDER BY rowid').all();
  return { version: version(db), values, transitions };
}

/**
 * Plain values for code: { day_shape, focus: { preferred, min, max }, recovery: { minutes, min },
 * smallTask, utilisation, sleep: { bedtime, minutes }, rollover, transition: { sameContext, fallback,
 * pairs: { 'from>to': minutes } }, margin (percent), session: { extension, restart (minutes),
 * autoContinue }, nudge: { enabled, lead (minutes) }, projects: { limit }, upkeep: { minutes }, learning: { enabled } }
 */
export function profileValues(db) {
  const { values, transitions } = readProfile(db);
  const get = (key) => values[key].value;
  return {
    day_shape: get('day_shape'),
    focus: { preferred: get('focus.preferred_minutes'), min: get('focus.min_minutes'), max: get('focus.max_minutes') },
    recovery: { minutes: get('recovery.minutes'), min: get('recovery.min_minutes') },
    smallTask: get('small_task.minutes'),
    utilisation: get('utilisation.percent'),
    sleep: { bedtime: get('sleep.bedtime_minute'), minutes: get('sleep.minutes') },
    rollover: get('day.rollover_minute'),
    transition: {
      sameContext: get('transition.same_context_minutes'),
      fallback: get('transition.default_minutes'),
      pairs: Object.fromEntries(transitions.map((t) => [pairKey(t.from, t.to), t.minutes])),
    },
    margin: get('obligation.margin_percent'),
    session: { extension: get('focus.extension_minutes'), restart: get('focus.restart_minutes'), autoContinue: get('focus.auto_continue') },
    nudge: { enabled: get('nudge.enabled'), lead: get('nudge.lead_minutes') },
    projects: { limit: get('projects.active_limit') },
    upkeep: { minutes: get('upkeep.minutes') },
    learning: { enabled: get('learning.enabled') },
    places: { enabled: get('places.enabled') },
    signals: { startDay: get('signals.start_day') },
  };
}

/** Seeded pairs ('from>to' → minutes): what a stated pair returns to when it is removed. */
const SEEDS = new Map(SEEDED_TRANSITIONS.map(([from, to, m]) => [pairKey(from, to), m]));

/**
 * Validate and write. `values`: key → value, or null to go back to the default (the row is
 * deleted). `transitions`: [{ from, to, minutes }] stated (source 'stated'); minutes null removes a
 * stated pair, and a seeded pair returns to its seed. Cross-field rules (min ≤ preferred ≤ max,
 * recovery.min ≤ recovery) are judged on the result. Bumps kv profile_version once when anything
 * changed. → { changed: keys (pairs as 'transition:from>to'), version }. Throws ProfileError and
 * writes nothing when any part is refused.
 */
export function writeProfile(db, { values = {}, transitions = [] }, { now }) {
  const fields = {};
  if (values === null || typeof values !== 'object' || Array.isArray(values)) fields.values = 'invalid';
  if (!Array.isArray(transitions)) fields.transitions = 'invalid';
  if (Object.keys(fields).length) throw new ProfileError(fields);

  const current = readProfile(db);
  const result = Object.fromEntries(Object.entries(current.values).map(([k, e]) => [k, e.value]));
  for (const [key, value] of Object.entries(values)) {
    if (!PROFILE_KEYS[key]) {
      fields[key] = 'unknown';
      continue;
    }
    if (value === null) {
      result[key] = PROFILE_KEYS[key].default;
      continue;
    }
    const checked = check(value, PROFILE_KEYS[key].spec, key);
    if (checked.fields) Object.assign(fields, checked.fields);
    else result[key] = checked.value;
  }
  const pairs = [];
  transitions.forEach((t, i) => {
    const checked = check(t, pairSpec, `transitions.${i}`);
    if (checked.fields) Object.assign(fields, checked.fields);
    else if (t.from === '*' && t.to === '*') fields[`transitions.${i}`] = 'invalid';
    else pairs.push(checked.value);
  });
  if (!Object.keys(fields).length) {
    if (result['focus.min_minutes'] > result['focus.preferred_minutes']) fields['focus.min_minutes'] = 'above focus.preferred_minutes';
    if (result['focus.preferred_minutes'] > result['focus.max_minutes']) fields['focus.preferred_minutes'] = 'above focus.max_minutes';
    if (result['recovery.min_minutes'] > result['recovery.minutes']) fields['recovery.min_minutes'] = 'above recovery.minutes';
  }
  if (Object.keys(fields).length) throw new ProfileError(fields);

  const changed = [];
  db.transaction(() => {
    for (const [key, value] of Object.entries(values)) {
      const before = current.values[key];
      if (value === null) {
        if (db.prepare('DELETE FROM profile WHERE key = ?').run(key).changes) changed.push(key);
      } else if (before.source !== 'stated' || before.value !== value) {
        db.prepare(`INSERT INTO profile (key, value, source, updated_at) VALUES (?, ?, 'stated', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, source = excluded.source, updated_at = excluded.updated_at`).run(key, JSON.stringify(value), now);
        changed.push(key);
      }
    }
    for (const { from, to, minutes: m } of pairs) {
      const before = current.transitions.find((t) => t.from === from && t.to === to);
      const seed = SEEDS.get(pairKey(from, to));
      let after;
      if (m !== null) after = { minutes: m, source: 'stated' };
      else if (seed !== undefined) after = { minutes: seed, source: 'default' };
      if (before?.minutes === after?.minutes && before?.source === after?.source) continue;
      if (after) {
        db.prepare(`INSERT INTO transition_costs (from_context, to_context, minutes, source) VALUES (?, ?, ?, ?)
          ON CONFLICT(from_context, to_context) DO UPDATE SET minutes = excluded.minutes, source = excluded.source`).run(from, to, after.minutes, after.source);
      } else {
        db.prepare('DELETE FROM transition_costs WHERE from_context = ? AND to_context = ?').run(from, to);
      }
      changed.push(`transition:${pairKey(from, to)}`);
    }
    if (changed.length) db.prepare("UPDATE kv SET value = ? WHERE key = 'profile_version'").run(String(current.version + 1));
  })();
  return { changed, version: changed.length ? current.version + 1 : current.version };
}
