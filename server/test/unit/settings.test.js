// Unit: what PUT /api/settings accepts, and how stored settings are read: known keys only, and a
// value an earlier version stored that cannot be read is served as a safe default and named.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WEEKDAYS, DEFAULT_WORK_HOURS, DEFAULT_PERSONAL_HOURS, minutesOf, endMinutesOf, dayWindow, validateSettings, readSettings,
} from '../../src/settings.js';

const DEFAULTS = {
  timeZone: 'UTC',
  autoTimeZone: true,
  horizonDays: 14,
  workHours: DEFAULT_WORK_HOURS,
  personalHours: DEFAULT_PERSONAL_HOURS,
  ollama: { url: 'http://localhost:11434', model: 'llama3.2' },
  whisper: { url: '', model: 'whisper-1', ttsModel: 'speaches-ai/Kokoro-82M-v1.0-ONNX', ttsVoice: 'af_heart' },
  capture: { autoCreateTasks: true },
};
const fieldsOf = (body) => validateSettings(body).fields;

test('every key the Settings page sends today is accepted', () => {
  // web/src/components/Settings.jsx save(), with what GET /api/settings returned, and the time-zone follower.
  const body = {
    workHours: DEFAULT_WORK_HOURS, personalHours: DEFAULT_PERSONAL_HOURS, horizonDays: 14,
    ollama: DEFAULTS.ollama, whisper: DEFAULTS.whisper, timeZone: 'Europe/London', autoTimeZone: true,
  };
  assert.deepEqual(validateSettings(body), { value: body });
  assert.deepEqual(validateSettings({ timeZone: 'Asia/Tokyo' }), { value: { timeZone: 'Asia/Tokyo' } });
  // A cleared horizon field is sent as null (Number('') is 0, NaN becomes null in JSON): it keeps the stored value.
  assert.deepEqual(validateSettings({ horizonDays: null }), { value: {} });
  assert.deepEqual(validateSettings({}), { value: {} });
  assert.deepEqual(validateSettings(undefined), { value: {} });
});

test('an hours day without a time is refused', () => {
  assert.deepEqual(fieldsOf({ workHours: { mon: { enabled: true } } }), { 'workHours.mon.start': 'required', 'workHours.mon.end': 'required' });
  assert.deepEqual(fieldsOf({ personalHours: { sat: { start: '09:00', end: '12:00' } } }), { 'personalHours.sat.enabled': 'required' });
  assert.deepEqual(fieldsOf({ workHours: { mon: null } }), { 'workHours.mon': 'invalid' });
  assert.equal(validateSettings({ workHours: { mon: { enabled: true } } }).error, 'Invalid setting: workHours.mon.start');
});

test('"25:00", "9:5", "abc" and a number are not times', () => {
  for (const bad of ['25:00', '24:00', '9:5', '09:60', 'abc', '', 900, null, '09:00:00']) {
    assert.equal(minutesOf(bad), null, JSON.stringify(bad));
    assert.deepEqual(fieldsOf({ workHours: { tue: { enabled: true, start: bad, end: '17:00' } } }), { 'workHours.tue.start': 'invalid' }, JSON.stringify(bad));
  }
  assert.equal(minutesOf('09:30'), 570);
  assert.equal(minutesOf('9:30'), 570, 'one digit for the hour is read, as the planner always read it');
  assert.equal(minutesOf('00:00'), 0);
  assert.equal(minutesOf('23:59'), 1439);
});

test('an end past midnight in the old form is still accepted', () => {
  // The planner has always read an end such as "26:00" as 02:00 the next morning; an older client may
  // have saved one and sends it back.
  assert.equal(endMinutesOf('26:00'), 1560);
  assert.equal(endMinutesOf('47:59'), 2879);
  assert.equal(endMinutesOf('48:00'), null);
  assert.equal(endMinutesOf('17:00'), 1020);
  assert.deepEqual(validateSettings({ personalHours: { fri: { enabled: true, start: '20:00', end: '26:00' } } }).fields, undefined);
  assert.deepEqual(fieldsOf({ personalHours: { fri: { enabled: true, start: '20:00', end: '48:00' } } }), { 'personalHours.fri.end': 'invalid' });
});

test('an end before the start is accepted and flagged as no window', () => {
  const day = { enabled: true, start: '17:00', end: '09:00' };
  assert.deepEqual(validateSettings({ workHours: { wed: day } }), { value: { workHours: { wed: day } } });
  assert.equal(dayWindow(day), null);
  assert.equal(dayWindow({ ...day, end: '17:00' }), null, 'an end at the start is no window either');
  assert.equal(dayWindow({ ...day, enabled: false, end: '18:00' }), null, 'nor is a day switched off');
  assert.deepEqual(dayWindow({ enabled: true, start: '09:00', end: '17:00' }), { start: 540, end: 1020 });
  assert.deepEqual(dayWindow({ enabled: true, start: '20:00', end: '26:00' }), { start: 1200, end: 1560 }, 'the old form past midnight');
  assert.deepEqual(dayWindow({ ...day, overnight: true }), { start: 1020, end: 1980 }, 'overnight: ends the next day');
});

test('overnight must be a boolean', () => {
  assert.deepEqual(fieldsOf({ workHours: { thu: { enabled: true, start: '22:00', end: '02:00', overnight: 'yes' } } }), { 'workHours.thu.overnight': 'invalid' });
  assert.equal(validateSettings({ workHours: { thu: { enabled: true, start: '22:00', end: '02:00', overnight: true } } }).fields, undefined);
  assert.deepEqual(fieldsOf({ workHours: { thu: { enabled: 'yes', start: '09:00', end: '17:00' } } }), { 'workHours.thu.enabled': 'invalid' });
});

test('unknown keys are refused at both levels', () => {
  assert.deepEqual(validateSettings({ theme: 'dark' }), { error: 'Unknown setting: theme', fields: { theme: 'unknown' } });
  assert.deepEqual(fieldsOf({ ollama: { url: 'http://x', key: 'secret' } }), { 'ollama.key': 'unknown' });
  assert.deepEqual(fieldsOf({ workHours: { monday: { enabled: false, start: '09:00', end: '17:00' } } }), { 'workHours.monday': 'unknown' });
  assert.deepEqual(fieldsOf({ workHours: { mon: { enabled: false, start: '09:00', end: '17:00', label: 'x' } } }), { 'workHours.mon.label': 'unknown' });
  assert.deepEqual(validateSettings([1]), { error: 'The settings must be an object', fields: { '': 'invalid' } });
});

test('the horizon is clamped, not refused', () => {
  assert.deepEqual(validateSettings({ horizonDays: 999 }).value, { horizonDays: 60 });
  assert.deepEqual(validateSettings({ horizonDays: -5 }).value, { horizonDays: 1 });
  assert.deepEqual(validateSettings({ horizonDays: '7' }).value, { horizonDays: 7 });
  assert.deepEqual(fieldsOf({ horizonDays: 'soon' }), { horizonDays: 'invalid' }, 'but a number it must be');
  assert.deepEqual(fieldsOf({ horizonDays: true }), { horizonDays: 'invalid' });
  assert.deepEqual(fieldsOf({ horizonDays: 7.5 }), { horizonDays: 'invalid' }, 'whole days only');
  assert.deepEqual(fieldsOf({ horizonDays: '2.25' }), { horizonDays: 'invalid' });
  assert.deepEqual(validateSettings({ horizonDays: 99.5 }).value, { horizonDays: 60 }, 'clamped first: past the limit is the limit');
});

test('a capture switch that is not a boolean is dropped, not refused', () => {
  for (const value of ['true', 'false', 0, null]) assert.deepEqual(validateSettings({ capture: { autoCreateTasks: value } }), { value: { capture: {} } }, JSON.stringify(value));
  assert.deepEqual(validateSettings({ capture: { autoCreateTasks: false } }), { value: { capture: { autoCreateTasks: false } } });
  assert.deepEqual(fieldsOf({ capture: 'on' }), { capture: 'invalid' });
});

test('following the device is coerced, as it always was', () => {
  assert.deepEqual(validateSettings({ autoTimeZone: 0 }).value, { autoTimeZone: false });
  assert.deepEqual(validateSettings({ autoTimeZone: 'yes' }).value, { autoTimeZone: true });
});

test('an unknown time zone is refused with its own message', () => {
  assert.deepEqual(validateSettings({ timeZone: 'Mars/Olympus' }), { error: 'Unknown time zone: Mars/Olympus', fields: { timeZone: 'unknown zone' } });
  assert.deepEqual(fieldsOf({ timeZone: 5 }), { timeZone: 'unknown zone' });
});

test('strings are capped', () => {
  assert.deepEqual(fieldsOf({ ollama: { url: `http://${'a'.repeat(2000)}` } }), { 'ollama.url': 'too long' });
  assert.deepEqual(fieldsOf({ whisper: { ttsVoice: 'v'.repeat(201) } }), { 'whisper.ttsVoice': 'too long' });
  assert.deepEqual(fieldsOf({ whisper: { model: null } }), { 'whisper.model': 'invalid' });
  assert.equal(validateSettings({ ollama: { model: 'm'.repeat(200) } }).fields, undefined);
});

test('the default hours are the ones a new installation has always had', () => {
  const work = (enabled, start, end) => ({ enabled, start, end });
  assert.deepEqual(DEFAULT_WORK_HOURS, {
    mon: work(true, '09:00', '17:00'), tue: work(true, '09:00', '17:00'), wed: work(true, '09:00', '17:00'),
    thu: work(true, '09:00', '17:00'), fri: work(true, '09:00', '17:00'), sat: work(false, '10:00', '14:00'), sun: work(false, '10:00', '14:00'),
  });
  assert.deepEqual(DEFAULT_PERSONAL_HOURS, {
    mon: work(true, '17:30', '21:30'), tue: work(true, '17:30', '21:30'), wed: work(true, '17:30', '21:30'),
    thu: work(true, '17:30', '21:30'), fri: work(true, '17:30', '21:30'), sat: work(true, '09:00', '19:00'), sun: work(true, '09:00', '19:00'),
  });
  assert.deepEqual(Object.keys(DEFAULT_WORK_HOURS), WEEKDAYS);
});

// ---------- reading what is stored ----------

test('nothing stored reads as the defaults', () => {
  assert.deepEqual(readSettings(undefined, DEFAULTS), { value: DEFAULTS, repaired: [] });
});

test('stored values are merged over the defaults, per weekday and per service, and only known keys are read', () => {
  const stored = {
    horizonDays: 9, theme: 'dark', workHours: { mon: { enabled: true, start: '08:30', end: '16:00', label: 'early' }, someday: {} },
    ollama: { model: 'big' }, capture: { autoCreateTasks: false, extra: 1 },
  };
  const { value, repaired } = readSettings(stored, DEFAULTS);
  assert.deepEqual(repaired, []);
  assert.equal(value.theme, undefined);
  assert.equal(value.horizonDays, 9);
  assert.deepEqual(value.workHours.mon, { enabled: true, start: '08:30', end: '16:00' });
  assert.deepEqual(value.workHours.tue, DEFAULT_WORK_HOURS.tue, 'a missing day is the default day');
  assert.equal(value.workHours.someday, undefined);
  assert.deepEqual(value.ollama, { url: 'http://localhost:11434', model: 'big' });
  assert.deepEqual(value.capture, { autoCreateTasks: false });
  assert.equal(stored.theme, 'dark', 'the stored object is not changed');
});

test('odd values the planner always read are kept as they are', () => {
  const odd = {
    horizonDays: '7',
    workHours: { mon: { enabled: true, start: '17:00', end: '09:00' }, tue: { enabled: true, start: '9:00', end: '17:00' } },
    personalHours: { fri: { enabled: true, start: '20:00', end: '26:00' }, sat: { enabled: false, start: '09:00', end: '19:00' } },
    autoTimeZone: 1,
  };
  const { value, repaired } = readSettings(odd, DEFAULTS);
  assert.deepEqual(repaired, []);
  assert.equal(value.horizonDays, 7);
  assert.equal(value.autoTimeZone, true);
  assert.deepEqual(value.workHours.mon, odd.workHours.mon);
  assert.deepEqual(value.workHours.tue, odd.workHours.tue);
  assert.deepEqual(value.personalHours.fri, odd.personalHours.fri);
  assert.deepEqual(value.personalHours.sat, odd.personalHours.sat);
});

test('stored values that cannot be read are served as safe defaults and named', () => {
  const broken = {
    timeZone: 'Mars/Olympus', horizonDays: null,
    workHours: { mon: { enabled: true }, tue: { enabled: true, start: '', end: '17:00' }, wed: 'all day', thu: { enabled: 'yes', start: '09:00', end: '17:00' }, fri: { enabled: false, start: 'x', end: '17:00', overnight: 'no' } },
    personalHours: 'evenings',
    ollama: { url: 5 }, whisper: { model: 'w'.repeat(201) }, capture: { autoCreateTasks: 'sometimes' },
  };
  const { value, repaired } = readSettings(broken, DEFAULTS);
  assert.deepEqual(repaired, [
    'timeZone', 'horizonDays', 'workHours.mon', 'workHours.tue', 'workHours.wed', 'workHours.thu', 'workHours.fri', 'personalHours',
    'ollama.url', 'whisper.model', 'capture.autoCreateTasks',
  ]);
  assert.equal(value.timeZone, 'UTC', 'the zone the server ran in when it could not read the name');
  assert.equal(value.horizonDays, 14);
  // A day whose times cannot be read had no window (or stopped every plan): it is off, with the default times.
  assert.deepEqual(value.workHours.mon, { enabled: false, start: '09:00', end: '17:00' });
  assert.deepEqual(value.workHours.tue, { enabled: false, start: '09:00', end: '17:00' });
  assert.deepEqual(value.workHours.wed, { enabled: false, start: '09:00', end: '17:00' });
  assert.deepEqual(value.workHours.thu, { enabled: true, start: '09:00', end: '17:00' }, 'a truthy switch was on for the planner');
  assert.deepEqual(value.workHours.fri, { enabled: false, start: '09:00', end: '17:00' });
  assert.deepEqual(value.personalHours, DEFAULT_PERSONAL_HOURS);
  assert.equal(value.ollama.url, 'http://localhost:11434');
  assert.equal(value.whisper.model, 'whisper-1');
  assert.equal(value.capture.autoCreateTasks, true);
  assert.deepEqual(readSettings('not json object', DEFAULTS), { value: DEFAULTS, repaired: [''] });
});

test('whatever is stored, what is read can be saved again', () => {
  // GET then PUT of the same body must never be refused: an older Settings page does exactly that.
  const samples = [
    {}, { horizonDays: 'x' }, { workHours: { mon: { enabled: true } } }, { personalHours: { sun: { enabled: true, start: '10:00', end: '30:00' } } },
    { whisper: { url: null, ttsVoice: 7 } }, { timeZone: '' }, { capture: null }, { ollama: 'none' }, { workHours: null },
  ];
  for (const stored of samples) {
    const { value } = readSettings(stored, DEFAULTS);
    assert.deepEqual(validateSettings(value), { value }, JSON.stringify(stored));
  }
});
