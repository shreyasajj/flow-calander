// Unit: day types and their availability windows (migration 7), the weekday map, a day type for
// one date, and the old hours shape read from and written to the usual week.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { DEFAULT_WORK_HOURS, DEFAULT_PERSONAL_HOURS } from '../../src/settings.js';
import {
  readDayModel, createDayProfile, updateDayProfile, deleteDayProfile, setWeekdays, setOverride, hoursFromWindows, applyHours, DayProfileError,
  addDayWindow, removeDayWindow, MAX_EXTRA_WINDOWS,
} from '../../src/day-profiles.js';

const NOW = 1_900_000_000_000;
let n = 0;
const makeId = () => `id${++n}`;
const fresh = (app) => {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS.slice(0, 6));
  if (app) db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?)").run(JSON.stringify(app));
  migrate(db, MIGRATIONS);
  return db;
};
const refused = (fn) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof DayProfileError, e.message);
    return e.fields;
  }
  return assert.fail('accepted');
};
const windowsOf = (db, id) => readDayModel(db).profiles.find((p) => p.id === id).windows;

test('the model lists profiles with their windows, the weekday map and coming overrides', () => {
  const db = fresh();
  setOverride(db, '2030-01-06', 'day_off');
  setOverride(db, '2030-01-08', 'office');
  const model = readDayModel(db, { fromDay: '2030-01-07' });
  assert.deepEqual(model.profiles.map((p) => p.id), ['usual', 'office', 'day_off', 'travel', 'recovery']);
  const usual = model.profiles[0];
  assert.deepEqual(Object.keys(usual), ['id', 'name', 'kind', 'inherit_id', 'inherit_areas', 'commute_before_minutes', 'commute_after_minutes', 'utilisation_percent', 'windows']);
  assert.equal(usual.windows.length, 12);
  assert.deepEqual(usual.windows.find((w) => w.id === 'w-usual-work-1'), { id: 'w-usual-work-1', weekday: 1, start_minute: 540, end_minute: 1020, area: 'work', discretionary: false });
  assert.deepEqual(model.weekdays, { 0: 'usual', 1: 'usual', 2: 'usual', 3: 'usual', 4: 'usual', 5: 'usual', 6: 'usual' });
  assert.deepEqual(model.overrides, { '2030-01-08': 'office' }, 'a past override is left out');
  assert.deepEqual(readDayModel(db).overrides, { '2030-01-06': 'day_off', '2030-01-08': 'office' });
});

test('the old hours shape is read from the usual week', () => {
  const workHours = { ...DEFAULT_WORK_HOURS, mon: { enabled: true, start: '08:30', end: '16:00' } };
  const db = fresh({ workHours });
  assert.deepEqual(hoursFromWindows(db, 'work', workHours), workHours);
  assert.deepEqual(hoursFromWindows(db, 'personal', DEFAULT_PERSONAL_HOURS), DEFAULT_PERSONAL_HOURS);
});

test('a disabled day keeps the times the blob remembers', () => {
  const workHours = { ...DEFAULT_WORK_HOURS, tue: { enabled: false, start: '07:00', end: '11:00' } };
  const db = fresh({ workHours });
  assert.deepEqual(hoursFromWindows(db, 'work', workHours).tue, { enabled: false, start: '07:00', end: '11:00' });
  assert.deepEqual(hoursFromWindows(db, 'work', {}).tue, { enabled: false, start: '09:00', end: '17:00' }, 'or the defaults');
  // A day whose end was not after its start gave no time: it reads as switched off.
  const backwards = fresh({ workHours: { ...DEFAULT_WORK_HOURS, wed: { enabled: true, start: '17:00', end: '09:00' } } });
  assert.deepEqual(hoursFromWindows(backwards, 'work', { wed: { enabled: true, start: '17:00', end: '09:00' } }).wed, { enabled: false, start: '17:00', end: '09:00' });
});

test('a window past midnight reads as overnight', () => {
  const personalHours = { ...DEFAULT_PERSONAL_HOURS, fri: { enabled: true, start: '20:00', end: '26:00' } };
  const db = fresh({ personalHours });
  assert.deepEqual(hoursFromWindows(db, 'personal', personalHours).fri, { enabled: true, start: '20:00', end: '02:00', overnight: true });
  const midnight = fresh({ personalHours: { ...DEFAULT_PERSONAL_HOURS, sat: { enabled: true, start: '20:00', end: '24:00' } } });
  assert.deepEqual(hoursFromWindows(midnight, 'personal', {}).sat, { enabled: true, start: '20:00', end: '24:00' }, 'midnight itself is the same day');
});

test('saving the old shape unchanged writes nothing', () => {
  // The guard for an older Settings page saving something else: its hours come back as they were read.
  const personalHours = { ...DEFAULT_PERSONAL_HOURS, fri: { enabled: true, start: '20:00', end: '26:00' }, sun: { enabled: false, start: '09:00', end: '19:00' } };
  const db = fresh({ personalHours });
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  for (const area of ['work', 'personal']) {
    const shown = hoursFromWindows(db, area, area === 'work' ? DEFAULT_WORK_HOURS : personalHours);
    assert.deepEqual(applyHours(db, area, shown, { now: NOW, makeId }), []);
  }
  assert.deepEqual(applyHours(db, 'personal', { fri: personalHours.fri }, { now: NOW, makeId }), [], 'the old form past midnight is the same window');
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before);
});

test('changing Monday replaces Monday\'s window and nothing else', () => {
  const db = fresh();
  const others = windowsOf(db, 'usual').filter((w) => !(w.weekday === 1 && w.area === 'work'));
  assert.deepEqual(applyHours(db, 'work', { ...DEFAULT_WORK_HOURS, mon: { enabled: true, start: '10:00', end: '18:30' } }, { now: NOW, makeId }), ['mon']);
  const after = windowsOf(db, 'usual');
  assert.deepEqual(after.filter((w) => !(w.weekday === 1 && w.area === 'work')), others);
  assert.deepEqual(after.filter((w) => w.weekday === 1 && w.area === 'work').map((w) => [w.start_minute, w.end_minute, w.discretionary]), [[600, 1110, false]]);
  assert.equal(db.prepare("SELECT created_at FROM availability_windows WHERE start_minute = 600").get().created_at, NOW);
});

test('a window that starts after its day\'s midnight (kept from before P4) is not shown as that day\'s hours', () => {
  const db = fresh();
  db.prepare("DELETE FROM availability_windows WHERE day_profile_id = 'usual' AND area = 'work' AND weekday = 4").run();
  db.prepare("INSERT INTO availability_windows (id, day_profile_id, weekday, start_minute, end_minute, area, discretionary, created_at) VALUES ('late', 'usual', 4, 1530, 1620, 'work', 0, 0)").run();
  assert.deepEqual(hoursFromWindows(db, 'work', { thu: { enabled: false, start: '25:30', end: '27:00' } }).thu, { enabled: false, start: '25:30', end: '27:00' });
  assert.deepEqual(hoursFromWindows(db, 'work').thu, { enabled: false, start: '09:00', end: '17:00' });
  // Sent back as shown, nothing is rewritten.
  assert.deepEqual(applyHours(db, 'work', { thu: { enabled: false, start: '09:00', end: '17:00' } }, { now: NOW, makeId }), []);
});

test('a discretionary window survives a change to that day\'s hours', () => {
  const db = fresh();
  updateDayProfile(db, 'usual', { windows: [...windowsOf(db, 'usual'), { weekday: 1, start_minute: 720, end_minute: 780, area: 'work', discretionary: true }] }, { now: NOW, makeId });
  applyHours(db, 'work', { mon: { enabled: true, start: '08:00', end: '16:00' } }, { now: NOW, makeId });
  applyHours(db, 'work', { mon: { enabled: false, start: '08:00', end: '16:00' } }, { now: NOW, makeId });
  assert.deepEqual(windowsOf(db, 'usual').filter((w) => w.weekday === 1 && w.area === 'work').map((w) => [w.start_minute, w.end_minute, w.discretionary]), [[720, 780, true]]);
  assert.equal(hoursFromWindows(db, 'work', {}).mon.enabled, false, 'a discretionary window is not the day\'s hours');
});

test('disabling a day removes its window', () => {
  const db = fresh();
  assert.deepEqual(applyHours(db, 'personal', { sat: { enabled: false, start: '09:00', end: '19:00' } }, { now: NOW, makeId }), ['sat']);
  assert.equal(windowsOf(db, 'usual').some((w) => w.weekday === 6 && w.area === 'personal'), false);
});

test('an end before the start without overnight removes the window', () => {
  const db = fresh();
  assert.deepEqual(applyHours(db, 'work', { tue: { enabled: true, start: '17:00', end: '09:00' } }, { now: NOW, makeId }), ['tue']);
  assert.equal(windowsOf(db, 'usual').some((w) => w.weekday === 2 && w.area === 'work'), false);
  // With overnight it runs into the next day.
  applyHours(db, 'work', { tue: { enabled: true, start: '22:00', end: '02:00', overnight: true } }, { now: NOW, makeId });
  assert.deepEqual(windowsOf(db, 'usual').filter((w) => w.weekday === 2 && w.area === 'work').map((w) => [w.start_minute, w.end_minute]), [[1320, 1560]]);
});

test('windows are validated', () => {
  const db = fresh();
  const bad = (window) => refused(() => updateDayProfile(db, 'office', { windows: [window] }, { now: NOW, makeId }));
  const ok = { weekday: 1, start_minute: 540, end_minute: 1020, area: 'work', discretionary: false };
  assert.deepEqual(bad({ ...ok, start_minute: -15 }), { 'windows.0.start_minute': 'out of range' });
  assert.deepEqual(bad({ ...ok, start_minute: 1440, end_minute: 1500 }), { 'windows.0.start_minute': 'out of range' });
  assert.deepEqual(bad({ ...ok, end_minute: 2881 }), { 'windows.0.end_minute': 'out of range' });
  assert.deepEqual(bad({ ...ok, end_minute: 540 }), { 'windows.0.end_minute': 'not after start_minute' });
  assert.deepEqual(bad({ ...ok, start_minute: 540.5 }), { 'windows.0.start_minute': 'invalid' });
  assert.deepEqual(bad({ ...ok, area: 'play' }), { 'windows.0.area': 'not allowed' });
  assert.deepEqual(bad({ ...ok, weekday: 7 }), { 'windows.0.weekday': 'out of range' });
  assert.deepEqual(bad({ ...ok, colour: 'red' }), { 'windows.0.colour': 'unknown' });
  assert.deepEqual(refused(() => updateDayProfile(db, 'office', { windows: 'all' }, { now: NOW, makeId })), { windows: 'invalid' });
  // weekday null and discretionary left out are fine; the end may run to 48:00.
  updateDayProfile(db, 'office', { windows: [{ weekday: null, start_minute: 1200, end_minute: 2880, area: 'personal' }] }, { now: NOW, makeId });
  assert.deepEqual(windowsOf(db, 'office').map((w) => [w.weekday, w.end_minute, w.discretionary]), [[null, 2880, false]]);
});

test('profiles are created and changed with their fields validated', () => {
  const db = fresh();
  const created = createDayProfile(db, { name: ' Studio day ', commute_before_minutes: 30, windows: [{ weekday: null, start_minute: 600, end_minute: 900, area: 'personal', discretionary: true }] }, { id: 'studio', now: NOW, makeId });
  assert.deepEqual(created, {
    id: 'studio', name: 'Studio day', kind: 'custom', inherit_id: null, inherit_areas: '', commute_before_minutes: 30, commute_after_minutes: 0, utilisation_percent: null,
    windows: [{ id: created.windows[0].id, weekday: null, start_minute: 600, end_minute: 900, area: 'personal', discretionary: true }],
  });
  const changed = updateDayProfile(db, 'studio', { name: 'Studio', utilisation_percent: 40, inherit_id: 'usual', inherit_areas: 'work' }, { now: NOW, makeId });
  assert.deepEqual([changed.name, changed.utilisation_percent, changed.inherit_id, changed.inherit_areas, changed.windows.length], ['Studio', 40, 'usual', 'work', 1]);
  assert.equal(updateDayProfile(db, 'nope', { name: 'x' }, { now: NOW, makeId }), null);
  assert.deepEqual(refused(() => createDayProfile(db, { name: '' }, { id: 'x', now: NOW, makeId })), { name: 'required' });
  assert.deepEqual(refused(() => createDayProfile(db, {}, { id: 'x', now: NOW, makeId })), { name: 'required' });
  assert.deepEqual(refused(() => createDayProfile(db, { name: 'x', kind: 'holiday' }, { id: 'x', now: NOW, makeId })), { kind: 'not allowed' });
  assert.deepEqual(refused(() => createDayProfile(db, { name: 'x', inherit_areas: 'everything' }, { id: 'x', now: NOW, makeId })), { inherit_areas: 'not allowed' });
  assert.deepEqual(refused(() => createDayProfile(db, { name: 'x', commute_after_minutes: 500 }, { id: 'x', now: NOW, makeId })), { commute_after_minutes: 'out of range' });
  assert.deepEqual(refused(() => createDayProfile(db, { name: 'x', utilisation_percent: 5 }, { id: 'x', now: NOW, makeId })), { utilisation_percent: 'out of range' });
  assert.deepEqual(refused(() => createDayProfile(db, { name: 'x', inherit_id: 'nope' }, { id: 'x', now: NOW, makeId })), { inherit_id: 'not found' });
  assert.deepEqual(refused(() => createDayProfile(db, { name: 'x', colour: 1 }, { id: 'x', now: NOW, makeId })), { colour: 'unknown' });
  assert.deepEqual(refused(() => createDayProfile(db, 'x', { id: 'x', now: NOW, makeId })), { '': 'invalid' });
  updateDayProfile(db, 'studio', { utilisation_percent: null, inherit_id: null }, { now: NOW, makeId });
  assert.deepEqual(readDayModel(db).profiles.find((p) => p.id === 'studio').utilisation_percent, null);
  // A seeded day type keeps its kind (other clients name it by its kind); stating the same kind is fine.
  assert.deepEqual(refused(() => updateDayProfile(db, 'office', { kind: 'day_off' }, { now: NOW, makeId })), { kind: 'not allowed' });
  assert.equal(updateDayProfile(db, 'office', { kind: 'office_workday', name: 'Office' }, { now: NOW, makeId }).name, 'Office');
  assert.equal(updateDayProfile(db, 'studio', { kind: 'remote_workday' }, { now: NOW, makeId }).kind, 'remote_workday', 'one of your own may change');
  // No windows at all is a day type too: a day with no fixed time (travel is seeded so).
  assert.deepEqual(updateDayProfile(db, 'studio', { windows: [] }, { now: NOW, makeId }).windows, []);
});

test('a profile cannot inherit from one that inherits', () => {
  const db = fresh();
  assert.deepEqual(refused(() => createDayProfile(db, { name: 'x', inherit_id: 'office' }, { id: 'x', now: NOW, makeId })), { inherit_id: 'inherits itself' });
  assert.deepEqual(refused(() => updateDayProfile(db, 'office', { inherit_id: 'office' }, { now: NOW, makeId })), { inherit_id: 'inherits itself' });
  assert.deepEqual(refused(() => updateDayProfile(db, 'usual', { inherit_id: 'travel' }, { now: NOW, makeId })), { inherit_id: 'not allowed' }, 'the usual week inherits nothing');
  // One that is inherited from cannot start inheriting: that would be two levels.
  createDayProfile(db, { name: 'base' }, { id: 'base', now: NOW, makeId });
  createDayProfile(db, { name: 'child', inherit_id: 'base' }, { id: 'child', now: NOW, makeId });
  assert.deepEqual(refused(() => updateDayProfile(db, 'base', { inherit_id: 'usual' }, { now: NOW, makeId })), { inherit_id: 'inherited from' });
});

test('the usual week cannot be deleted; a seeded profile cannot; one in use by a weekday or a date cannot; a custom one can', () => {
  const db = fresh();
  assert.equal(deleteDayProfile(db, 'usual'), 'seeded');
  assert.equal(deleteDayProfile(db, 'office'), 'seeded');
  assert.equal(deleteDayProfile(db, 'nope'), 'missing');
  createDayProfile(db, { name: 'a' }, { id: 'a', now: NOW, makeId });
  createDayProfile(db, { name: 'b' }, { id: 'b', now: NOW, makeId });
  createDayProfile(db, { name: 'c', windows: [{ weekday: 1, start_minute: 0, end_minute: 60, area: 'work' }] }, { id: 'c', now: NOW, makeId });
  setWeekdays(db, { 3: 'a' });
  setOverride(db, '2030-01-09', 'b');
  setOverride(db, '2020-01-01', 'c');
  assert.equal(deleteDayProfile(db, 'a'), 'in_use');
  assert.equal(deleteDayProfile(db, 'b', { fromDay: '2030-01-07' }), 'in_use');
  assert.equal(deleteDayProfile(db, 'c', { fromDay: '2030-01-07' }), 'deleted', 'an override in the past does not hold it');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM availability_windows WHERE day_profile_id = 'c'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM day_overrides WHERE day = '2020-01-01'").get().n, 0);
});

test('the weekday map is changed in part and validated', () => {
  const db = fresh();
  assert.deepEqual(setWeekdays(db, { 1: 'office', 4: 'office' }), { 0: 'usual', 1: 'office', 2: 'usual', 3: 'usual', 4: 'office', 5: 'usual', 6: 'usual' });
  assert.deepEqual(refused(() => setWeekdays(db, { 7: 'office' })), { 7: 'unknown' });
  assert.deepEqual(refused(() => setWeekdays(db, { 1: 'nope' })), { 1: 'not found' });
  assert.deepEqual(refused(() => setWeekdays(db, [])), { '': 'invalid' });
  assert.equal(readDayModel(db).weekdays[1], 'office', 'nothing written by a refused change');
});

test('an override can be set, replaced and removed', () => {
  const db = fresh();
  assert.equal(setOverride(db, '2030-01-07', 'day_off', { now: NOW }), true);
  assert.equal(readDayModel(db).overrides['2030-01-07'], 'day_off');
  setOverride(db, '2030-01-07', 'travel', { now: NOW });
  assert.equal(readDayModel(db).overrides['2030-01-07'], 'travel');
  assert.equal(setOverride(db, '2030-01-07', null), true);
  assert.deepEqual(readDayModel(db).overrides, {});
  assert.equal(setOverride(db, '2030-01-07', null), false, 'nothing to remove');
  assert.deepEqual(refused(() => setOverride(db, '2030-01-07', 'nope')), { day_profile_id: 'not found' });
  assert.equal(setOverride(db, '2030-01-07', 'travel'), true);
  assert.equal(setOverride(db, '2030-01-07', 'travel'), false, 'the type the day already has');
  assert.equal(setOverride(db, '2030-01-07', 'usual'), true, "the weekday's own type: the override goes");
  assert.deepEqual(readDayModel(db).overrides, {});
  assert.equal(setOverride(db, '2030-01-08', 'usual'), false, "a Tuesday is the weekday's type already: nothing is stored");
  assert.deepEqual(readDayModel(db).overrides, {});
  setWeekdays(db, { 3: 'day_off' });
  assert.equal(setOverride(db, '2030-01-09', 'day_off'), false);
  assert.equal(setOverride(db, '2030-01-09', 'usual'), true, 'a weekday off made a working day');
  assert.deepEqual(readDayModel(db).overrides, { '2030-01-09': 'usual' });
  assert.deepEqual(refused(() => setOverride(db, '7 Jan', 'travel')), { day: 'invalid' });
  assert.deepEqual(refused(() => setOverride(db, '2030-02-30', 'travel')), { day: 'invalid' });
});

// ---------- extra hours for one date (P5) ----------

/** Half an hour of work after the usual day, before the evening's personal hours (17:30). */
const WINDOW = { start_minute: 1020, end_minute: 1050, area: 'work' };

test('an extra window is validated like any window', () => {
  const db = fresh();
  const cases = [
    [{ ...WINDOW, start_minute: -1 }, 'start_minute'], [{ ...WINDOW, end_minute: 2881 }, 'end_minute'], [{ ...WINDOW, area: 'play' }, 'area'],
    [{ ...WINDOW, discretionary: 'yes' }, 'discretionary'], [{ ...WINDOW, source: 'model' }, 'source'], [{ ...WINDOW, end_minute: 1020 }, 'end_minute'],
    [{ start_minute: 1020, area: 'work' }, 'end_minute'],
  ];
  for (const [fields, key] of cases) assert.ok(key in refused(() => addDayWindow(db, '2030-01-10', fields, { id: makeId(), now: NOW })), JSON.stringify(fields));
  assert.deepEqual(refused(() => addDayWindow(db, '2030-1-10', WINDOW, { id: makeId(), now: NOW })), { day: 'invalid' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM day_windows').get().n, 0, 'nothing written');
  const row = addDayWindow(db, '2030-01-10', { ...WINDOW, discretionary: true, source: 'manual' }, { id: 'w1', now: NOW });
  assert.deepEqual(row, { id: 'w1', start_minute: 1020, end_minute: 1050, area: 'work', discretionary: true, source: 'manual' });
  assert.equal(addDayWindow(db, '2030-01-11', WINDOW, { id: 'w2', now: NOW }).source, 'option', 'taken from an option unless said');
});

test('an extra window lies on the quarter hours of its date, an option is at most three hours, and it adds time its area does not have', () => {
  const db = fresh();
  const at = (fields) => refused(() => addDayWindow(db, '2030-01-12', { area: 'work', ...fields }, { id: makeId(), now: NOW }));
  // Saturday: no work hours, personal 09:00–19:00.
  assert.deepEqual(at({ start_minute: 1150, end_minute: 1200 }), { start_minute: 'off step' });
  assert.deepEqual(at({ start_minute: 1200, end_minute: 1210 }), { end_minute: 'off step' });
  assert.deepEqual(at({ start_minute: 1380, end_minute: 1500 }), { end_minute: 'out of range' }, 'not past midnight');
  assert.deepEqual(at({ start_minute: 1140, end_minute: 1440 }), { end_minute: 'too long' }, 'five hours from an option');
  assert.equal(addDayWindow(db, '2030-01-12', { start_minute: 1140, end_minute: 1440, area: 'work', source: 'manual' }, { id: 'long', now: NOW }).id, 'long', 'by hand, any length');
  assert.deepEqual(at({ start_minute: 1200, end_minute: 1260 }), { start_minute: 'overlaps work hours' }, 'inside an extra window of its area');
  // Thursday: work 09:00–17:00.
  assert.deepEqual(refused(() => addDayWindow(db, '2030-01-10', { ...WINDOW, start_minute: 960 }, { id: makeId(), now: NOW })), { start_minute: 'overlaps work hours' }, "inside the day's own work hours");
  assert.equal(addDayWindow(db, '2030-01-10', WINDOW, { id: 'x', now: NOW }).id, 'x', 'right after them');
  // The same window again is the one there: nothing is written.
  const again = addDayWindow(db, '2030-01-10', WINDOW, { id: 'y', now: NOW });
  assert.equal(again.id, 'x');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM day_windows WHERE day = '2030-01-10'").get().n, 1);
});

test("an extra window never lies in the other area's fixed hours", () => {
  const db = fresh();
  // Thursday: work 09:00–17:00, personal 17:30–21:30 (the defaults).
  assert.deepEqual(refused(() => addDayWindow(db, '2030-01-10', { start_minute: 1020, end_minute: 1110, area: 'work' }, { id: 'a', now: NOW })), { area: 'inside personal hours' });
  assert.deepEqual(refused(() => addDayWindow(db, '2030-01-10', { start_minute: 960, end_minute: 1020, area: 'personal' }, { id: 'b', now: NOW })), { area: 'inside work hours' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM day_windows').get().n, 0, 'nothing written');
  // Touching them is fine.
  assert.equal(addDayWindow(db, '2030-01-10', { start_minute: 480, end_minute: 540, area: 'personal' }, { id: 'd', now: NOW }).id, 'd');
  assert.equal(addDayWindow(db, '2030-01-10', { start_minute: 1290, end_minute: 1350, area: 'work' }, { id: 'f', now: NOW }).id, 'f');
  assert.equal(addDayWindow(db, '2030-01-12', { start_minute: 1140, end_minute: 1200, area: 'work' }, { id: 'g', now: NOW }).id, 'g', "after the weekend's personal hours");
});

test('it is listed for its date from today on', () => {
  const db = fresh();
  addDayWindow(db, '2030-01-06', { ...WINDOW, start_minute: 1200, end_minute: 1230 }, { id: 'old', now: NOW });
  addDayWindow(db, '2030-01-08', { start_minute: 1320, end_minute: 1380, area: 'personal' }, { id: 'b', now: NOW });
  addDayWindow(db, '2030-01-08', WINDOW, { id: 'a', now: NOW });
  assert.deepEqual(readDayModel(db, { fromDay: '2030-01-07' }).extra, { '2030-01-08': [
    { id: 'a', start_minute: 1020, end_minute: 1050, area: 'work', discretionary: false, source: 'option' },
    { id: 'b', start_minute: 1320, end_minute: 1380, area: 'personal', discretionary: false, source: 'option' },
  ] });
  assert.deepEqual(Object.keys(readDayModel(db).extra), ['2030-01-06', '2030-01-08'], 'the planner reads them all');
  assert.deepEqual(readDayModel(fresh()).extra, {}, 'none on a new database');
});

test('a fifth on one date is refused', () => {
  const db = fresh();
  // Saturday, after its personal hours (09:00–19:00).
  for (let i = 0; i < MAX_EXTRA_WINDOWS; i++) addDayWindow(db, '2030-01-12', { ...WINDOW, start_minute: 1140 + i * 60, end_minute: 1170 + i * 60 }, { id: `w${i}`, now: NOW });
  assert.deepEqual(refused(() => addDayWindow(db, '2030-01-12', { ...WINDOW, start_minute: 1380, end_minute: 1410 }, { id: 'w9', now: NOW })), { day: 'too many' });
  addDayWindow(db, '2030-01-11', WINDOW, { id: 'other', now: NOW });
});

test('removing it removes only it', () => {
  const db = fresh();
  addDayWindow(db, '2030-01-10', WINDOW, { id: 'a', now: NOW });
  addDayWindow(db, '2030-01-10', { start_minute: 1320, end_minute: 1380, area: 'personal' }, { id: 'b', now: NOW });
  assert.equal(removeDayWindow(db, '2030-01-11', 'a'), 'missing', 'not of that date');
  assert.equal(removeDayWindow(db, '2030-01-10', 'a'), 'deleted');
  assert.equal(removeDayWindow(db, '2030-01-10', 'a'), 'missing');
  assert.deepEqual(readDayModel(db).extra['2030-01-10'].map((w) => w.id), ['b']);
});
