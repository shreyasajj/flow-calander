// Unit: the operating profile (migration 7): each number with its default, its range and where it
// came from, written all or nothing with a version; and the transition costs between kinds of activity.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import {
  CONTEXTS, PROFILE_KEYS, SHAPE_KEYS, NOT_SHAPING, readProfile, profileValues, writeProfile, ProfileError,
} from '../../src/profile.js';

const NOW = 1_900_000_000_000;
const fresh = () => {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  return db;
};
const write = (db, change) => writeProfile(db, change, { now: NOW });
const refused = (db, change) => {
  try {
    write(db, change);
  } catch (e) {
    assert.ok(e instanceof ProfileError, e.message);
    return e.fields;
  }
  return assert.fail('accepted');
};

test('with no rows every key reads as its default', () => {
  const { version, values } = readProfile(fresh());
  assert.equal(version, 1);
  assert.deepEqual(Object.keys(values), Object.keys(PROFILE_KEYS));
  for (const [key, entry] of Object.entries(values)) {
    assert.deepEqual(entry, { value: PROFILE_KEYS[key].default, source: 'default', default: PROFILE_KEYS[key].default }, key);
  }
});

test('the defaults are the spec\'s numbers', () => {
  // R-03-02: 2½-hour sessions (1 to 3 hours), 45-minute breaks, 65% of personal time, bed at 23:30 for eight hours.
  const d = (key) => PROFILE_KEYS[key].default;
  assert.deepEqual([d('focus.preferred_minutes'), d('focus.min_minutes'), d('focus.max_minutes')], [150, 60, 180]);
  assert.deepEqual([d('recovery.minutes'), d('recovery.min_minutes')], [45, 15]);
  assert.equal(d('utilisation.percent'), 65);
  assert.equal(d('sleep.bedtime_minute'), 23 * 60 + 30);
  assert.equal(d('sleep.minutes'), 8 * 60);
  assert.equal(d('small_task.minutes'), 30);
  assert.equal(d('day.rollover_minute'), 4 * 60);
  assert.deepEqual([d('transition.same_context_minutes'), d('transition.default_minutes')], [10, 15]);
  assert.equal(d('day_shape'), true);
  assert.deepEqual(CONTEXTS, ['work_computer', 'personal_computer', 'admin', 'household', 'exercise', 'errand', 'social', 'travel', 'eating', 'rest']);
});

test('an existing database reads day shape as off, from the migration', () => {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS.slice(0, 6));
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t', 'x', 1)").run();
  migrate(db, MIGRATIONS);
  assert.deepEqual(readProfile(db).values.day_shape, { value: false, source: 'migrated', default: true });
  assert.equal(profileValues(db).day_shape, false);
});

test('a stated value replaces the default and says so', () => {
  const db = fresh();
  assert.deepEqual(write(db, { values: { 'focus.preferred_minutes': 120, 'sleep.bedtime_minute': 1380 } }), { changed: ['focus.preferred_minutes', 'sleep.bedtime_minute'], version: 2 });
  const { values } = readProfile(db);
  assert.deepEqual(values['focus.preferred_minutes'], { value: 120, source: 'stated', default: 150 });
  assert.deepEqual(values['sleep.bedtime_minute'], { value: 1380, source: 'stated', default: 1410 });
  assert.deepEqual(db.prepare("SELECT value, source, updated_at FROM profile WHERE key = 'focus.preferred_minutes'").get(), { value: '120', source: 'stated', updated_at: NOW });
});

test('null goes back to the default', () => {
  const db = fresh();
  write(db, { values: { 'utilisation.percent': 80 } });
  assert.deepEqual(write(db, { values: { 'utilisation.percent': null } }), { changed: ['utilisation.percent'], version: 3 });
  assert.deepEqual(readProfile(db).values['utilisation.percent'], { value: 65, source: 'default', default: 65 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM profile WHERE key = 'utilisation.percent'").get().n, 0);
});

test('each key refuses what is outside its range', () => {
  const outside = {
    day_shape: ['yes', 1, 'true'],
    'focus.preferred_minutes': [15, 255, 100, 150.5, '150'],
    'focus.min_minutes': [0, 135, 50],
    'focus.max_minutes': [45, 315, 200],
    'recovery.minutes': [0, 135, 40],
    'recovery.min_minutes': [0, 10, 20],
    'small_task.minutes': [0, 75, 20],
    'utilisation.percent': [5, 101, 65.5],
    'sleep.bedtime_minute': [1079, 1801, 1410.5],
    'sleep.minutes': [225, 735, 470],
    'day.rollover_minute': [-15, 735, 250],
    'transition.same_context_minutes': [-1, 121, 2.5],
    'transition.default_minutes': [-1, 121, 'none'],
    'obligation.margin_percent': [-1, 101, 12.5],
    'focus.extension_minutes': [0, 135, 20, '30'],
    'focus.restart_minutes': [-1, 31, 2.5],
    'focus.auto_continue': ['yes', 1, 'true'],
    'nudge.enabled': ['yes', 1, 'true'],
    'nudge.lead_minutes': [-1, 31, 2.5, '5'],
    'projects.active_limit': [0, 21, 2.5, '3'],
    'upkeep.minutes': [0, 125, 7, '25'],
    'learning.enabled': ['yes', 1, 'true'],
    'places.enabled': ['yes', 1, 'true'],
    'signals.start_day': ['yes', 1, 'true'],
  };
  assert.deepEqual(Object.keys(outside), Object.keys(PROFILE_KEYS), 'every key is tried');
  const db = fresh();
  for (const [key, values] of Object.entries(outside)) {
    for (const value of values) {
      const fields = refused(db, { values: { [key]: value } });
      assert.deepEqual(Object.keys(fields), [key], `${key} = ${JSON.stringify(value)}`);
    }
  }
  // And the edges are accepted.
  write(db, { values: { 'focus.min_minutes': 15, 'focus.preferred_minutes': 30, 'focus.max_minutes': 60, 'sleep.bedtime_minute': 1800, 'day.rollover_minute': 0, 'transition.default_minutes': 0 } });
});

test('preferred above maximum, minimum above preferred and a minimum break above the break are refused as a set', () => {
  const db = fresh();
  assert.deepEqual(refused(db, { values: { 'focus.preferred_minutes': 210 } }), { 'focus.preferred_minutes': 'above focus.max_minutes' });
  assert.deepEqual(refused(db, { values: { 'focus.min_minutes': 90, 'focus.preferred_minutes': 75 } }), { 'focus.min_minutes': 'above focus.preferred_minutes' });
  assert.deepEqual(refused(db, { values: { 'recovery.min_minutes': 60 } }), { 'recovery.min_minutes': 'above recovery.minutes' });
  // Judged on the result: moving both together is fine.
  write(db, { values: { 'focus.preferred_minutes': 210, 'focus.max_minutes': 240 } });
  assert.deepEqual(refused(db, { values: { 'focus.max_minutes': null } }), { 'focus.preferred_minutes': 'above focus.max_minutes' }, 'going back to a default is judged too');
});

test('an unknown key is refused', () => {
  assert.deepEqual(refused(fresh(), { values: { 'focus.colour': 'blue' } }), { 'focus.colour': 'unknown' });
});

test('nothing is written when any part is refused', () => {
  const db = fresh();
  const before = db.prepare('SELECT COUNT(*) AS n FROM profile').get().n;
  refused(db, { values: { 'utilisation.percent': 70, 'sleep.minutes': 1 }, transitions: [{ from: 'admin', to: 'rest', minutes: 5 }] });
  refused(db, { values: { 'utilisation.percent': 70 }, transitions: [{ from: 'admin', to: 'nap', minutes: 5 }] });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM profile').get().n, before);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM transition_costs WHERE from_context = 'admin'").get().n, 0);
  assert.equal(readProfile(db).version, 1);
});

test('the version moves once per change and not for a write that changes nothing', () => {
  const db = fresh();
  assert.equal(write(db, { values: { 'utilisation.percent': 70, 'sleep.minutes': 450 } }).version, 2);
  assert.deepEqual(write(db, { values: { 'utilisation.percent': 70 } }), { changed: [], version: 2 });
  assert.deepEqual(write(db, { values: { 'small_task.minutes': null } }), { changed: [], version: 2 }, 'already the default');
  assert.deepEqual(write(db, {}), { changed: [], version: 2 });
  assert.equal(write(db, { values: { 'small_task.minutes': 30 } }).version, 3, 'stating the default is a change of source');
});

test('a transition pair can be stated, restated and returned to its seed', () => {
  const db = fresh();
  const pair = (from, to) => readProfile(db).transitions.find((t) => t.from === from && t.to === to);
  assert.deepEqual(pair('household', 'work_computer'), { from: 'household', to: 'work_computer', minutes: 15, source: 'default' });
  assert.deepEqual(write(db, { transitions: [{ from: 'household', to: 'work_computer', minutes: 30 }] }), { changed: ['transition:household>work_computer'], version: 2 });
  assert.deepEqual(pair('household', 'work_computer'), { from: 'household', to: 'work_computer', minutes: 30, source: 'stated' });
  write(db, { transitions: [{ from: 'household', to: 'work_computer', minutes: 20 }] });
  assert.equal(pair('household', 'work_computer').minutes, 20);
  write(db, { transitions: [{ from: 'household', to: 'work_computer', minutes: null }] });
  assert.deepEqual(pair('household', 'work_computer'), { from: 'household', to: 'work_computer', minutes: 15, source: 'default' });
  // A pair that was never seeded is added and removed.
  write(db, { transitions: [{ from: 'admin', to: '*', minutes: 5 }] });
  assert.deepEqual(pair('admin', '*'), { from: 'admin', to: '*', minutes: 5, source: 'stated' });
  write(db, { transitions: [{ from: 'admin', to: '*', minutes: null }] });
  assert.equal(pair('admin', '*'), undefined);
  assert.deepEqual(write(db, { transitions: [{ from: 'admin', to: '*', minutes: null }] }).changed, [], 'removing what is not there changes nothing');
  assert.equal(profileValues(db).transition.pairs['household>work_computer'], 15);
});

test('an unknown kind of activity in a pair is refused', () => {
  const db = fresh();
  assert.deepEqual(refused(db, { transitions: [{ from: 'nap', to: 'rest', minutes: 0 }] }), { 'transitions.0.from': 'not allowed' });
  assert.deepEqual(refused(db, { transitions: [{ from: 'admin', to: 'rest', minutes: 0 }, { from: '*', to: '*', minutes: 5 }] }), { 'transitions.1': 'invalid' });
  assert.deepEqual(refused(db, { transitions: [{ from: 'admin', to: 'rest', minutes: 300 }] }), { 'transitions.0.minutes': 'out of range' });
  assert.deepEqual(refused(db, { transitions: 'all' }), { transitions: 'invalid' });
  assert.deepEqual(refused(db, { values: [] }), { values: 'invalid' });
});

test('profileValues is what the planner is given', () => {
  const values = profileValues(fresh());
  assert.deepEqual({ ...values, transition: { ...values.transition, pairs: undefined } }, {
    day_shape: true,
    focus: { preferred: 150, min: 60, max: 180 },
    recovery: { minutes: 45, min: 15 },
    smallTask: 30,
    utilisation: 65,
    sleep: { bedtime: 1410, minutes: 480 },
    rollover: 240,
    transition: { sameContext: 10, fallback: 15, pairs: undefined },
    margin: 25,
    session: { extension: 30, restart: 10, autoContinue: true },
    nudge: { enabled: true, lead: 5 },
    projects: { limit: 3 },
    upkeep: { minutes: 25 },
    learning: { enabled: true },
    places: { enabled: true },
    signals: { startDay: true },
  });
  assert.equal(Object.keys(values.transition.pairs).length, 11);
  assert.equal(values.transition.pairs['errand>*'], 55);
});

test('every key either changes where blocks may go or is listed as not doing so', () => {
  // A key missing from SHAPE_KEYS would make a change to it look ignored: kept blocks hide it.
  assert.deepEqual([...SHAPE_KEYS, ...NOT_SHAPING].sort(), Object.keys(PROFILE_KEYS).sort());
  assert.equal(SHAPE_KEYS.filter((k) => NOT_SHAPING.includes(k)).length, 0);
  // The margin is what Flow says about a deadline, not where a block goes; the three keys of a focus
  // session say how a session goes, and a session is planned from its own row, not from the profile.
  // The two keys of nudges (Phase 7) say when Flow speaks, never where a block goes.
  // The limit on active projects (8a) says when Flow asks, never where a block goes.
  // The daily budget at home (Phase 10) is said beside the plan; it takes no planned time.
  // Whether a margin is learned (Phase 11) moves recommended starts only, never a block.
  // Whether two devices may start the day (Phase 12b) says who starts it, never where a block goes.
  assert.deepEqual(NOT_SHAPING, ['obligation.margin_percent', 'focus.extension_minutes', 'focus.restart_minutes', 'focus.auto_continue', 'nudge.enabled', 'nudge.lead_minutes',
    'projects.active_limit', 'upkeep.minutes', 'learning.enabled', 'places.enabled', 'signals.start_day']);
});

test('the limit on active projects: 3 unless stated, from 1 to 20; no row until stated; it moves no block (8a)', () => {
  const db = fresh();
  assert.deepEqual(profileValues(db).projects, { limit: 3 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM profile WHERE key = 'projects.active_limit'").get().n, 0);
  write(db, { values: { 'projects.active_limit': 1 } });
  assert.deepEqual(profileValues(db).projects, { limit: 1 });
  write(db, { values: { 'projects.active_limit': 20 } });
  assert.equal(readProfile(db).values['projects.active_limit'].source, 'stated');
  assert.ok(!SHAPE_KEYS.includes('projects.active_limit'));
});

test('the daily budget at home: 25 unless stated, from 5 to 120 by 5; no row until stated; it moves no block (Phase 10)', () => {
  const db = fresh();
  assert.deepEqual(profileValues(db).upkeep, { minutes: 25 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM profile WHERE key = 'upkeep.minutes'").get().n, 0);
  write(db, { values: { 'upkeep.minutes': 5 } });
  assert.deepEqual(profileValues(db).upkeep, { minutes: 5 });
  write(db, { values: { 'upkeep.minutes': 120 } });
  assert.equal(readProfile(db).values['upkeep.minutes'].source, 'stated');
  assert.ok(!SHAPE_KEYS.includes('upkeep.minutes'));
});

test('more time where work runs over: on unless stated; no row until stated; it moves no block (Phase 11)', () => {
  const db = fresh();
  assert.deepEqual(profileValues(db).learning, { enabled: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM profile WHERE key = 'learning.enabled'").get().n, 0);
  write(db, { values: { 'learning.enabled': false } });
  assert.deepEqual(profileValues(db).learning, { enabled: false });
  assert.equal(readProfile(db).values['learning.enabled'].source, 'stated');
  assert.ok(!SHAPE_KEYS.includes('learning.enabled'));
});

test('where events are is kept unless stated otherwise; no row until stated; it moves no block (Phase 12a)', () => {
  const db = fresh();
  assert.deepEqual(profileValues(db).places, { enabled: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM profile WHERE key = 'places.enabled'").get().n, 0);
  write(db, { values: { 'places.enabled': false } });
  assert.deepEqual(profileValues(db).places, { enabled: false });
  assert.equal(readProfile(db).values['places.enabled'].source, 'stated');
  assert.ok(!SHAPE_KEYS.includes('places.enabled'));
});

test('two devices may start the day unless stated otherwise; no row until stated; it moves no block (Phase 12b)', () => {
  const db = fresh();
  assert.deepEqual(profileValues(db).signals, { startDay: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM profile WHERE key = 'signals.start_day'").get().n, 0);
  write(db, { values: { 'signals.start_day': false } });
  assert.deepEqual(profileValues(db).signals, { startDay: false });
  assert.equal(readProfile(db).values['signals.start_day'].source, 'stated');
  assert.ok(!SHAPE_KEYS.includes('signals.start_day'));
});

test('the safety margin is a share of the work left, 25 unless stated, from 0 to 100', () => {
  const db = fresh();
  assert.equal(profileValues(db).margin, 25);
  write(db, { values: { 'obligation.margin_percent': 0 } });
  assert.equal(profileValues(db).margin, 0);
  write(db, { values: { 'obligation.margin_percent': 100 } });
  assert.equal(readProfile(db).values['obligation.margin_percent'].source, 'stated');
  assert.equal(profileValues(db).margin, 100);
});

test('a focus session: +30 minutes, a restart of 10, going on by itself; each from its range', () => {
  const db = fresh();
  assert.deepEqual(profileValues(db).session, { extension: 30, restart: 10, autoContinue: true });
  write(db, { values: { 'focus.extension_minutes': 120, 'focus.restart_minutes': 0, 'focus.auto_continue': false } });
  assert.deepEqual(profileValues(db).session, { extension: 120, restart: 0, autoContinue: false });
  write(db, { values: { 'focus.extension_minutes': 15, 'focus.restart_minutes': 30 } });
  assert.deepEqual(profileValues(db).session, { extension: 15, restart: 30, autoContinue: false });
  // None of the three changes where blocks may go, so a change to them never replans from scratch.
  for (const key of ['focus.extension_minutes', 'focus.restart_minutes', 'focus.auto_continue']) assert.ok(!SHAPE_KEYS.includes(key), key);
});

test('nudges: on, five minutes ahead, 0 to 30; neither moves a block', () => {
  const db = fresh();
  assert.deepEqual(profileValues(db).nudge, { enabled: true, lead: 5 });
  write(db, { values: { 'nudge.enabled': false, 'nudge.lead_minutes': 0 } });
  assert.deepEqual(profileValues(db).nudge, { enabled: false, lead: 0 });
  write(db, { values: { 'nudge.lead_minutes': 30 } });
  assert.equal(profileValues(db).nudge.lead, 30);
  for (const key of ['nudge.enabled', 'nudge.lead_minutes']) assert.ok(!SHAPE_KEYS.includes(key), key);
});
