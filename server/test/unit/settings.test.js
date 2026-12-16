// Unit: what PUT /api/settings accepts, and how stored settings are read: known keys only, and a
// value an earlier version stored that cannot be read is served as a safe default and named.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WEEKDAYS, DEFAULT_WORK_HOURS, DEFAULT_PERSONAL_HOURS, DEFAULT_NOTIFY, minutesOf, endMinutesOf, dayWindow, validateSettings, readSettings, isAddress, notifyNotReady,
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
    { notify: 'x' }, { notify: { homeAssistant: { enabled: true, url: 'ftp://x' } } }, { notify: { speaker: { enabled: true, entity: 'media_player.x' } } },
  ];
  for (const stored of samples) {
    const { value } = readSettings(stored, DEFAULTS);
    assert.deepEqual(validateSettings(value), { value }, JSON.stringify(stored));
  }
});

// ---------- where Flow may reach you when it is closed (Phase 7b, Task 15) ----------

const NOTIFY = (homeAssistant = {}, speaker = {}) => ({ notify: { homeAssistant, speaker } });

test('the Home Assistant address: http or https, at most 2000 characters, no user, password, query or fragment', () => {
  for (const ok of ['', 'http://homeassistant.local:8123', 'https://ha.example.com/', 'http://10.0.0.5:8123/ha', `https://h.example/${'a'.repeat(1970)}`]) assert.equal(isAddress(ok), true, ok);
  for (const bad of ['ha.local', 'ftp://ha.local', 'https://user:pw@ha.local', 'https://user@ha.local', 'https://ha.local/?x=1', 'https://ha.local/#x', 'https://ha.local/?',
    `https://h.example/${'a'.repeat(2000)}`, 'javascript:alert(1)', 7, null, 'http://']) assert.equal(isAddress(bad), false, String(bad));
});

test('spaces, a line break, http:host, a backslash and an upper-case scheme are refused (E5)', () => {
  for (const bad of [' http://ha.lan:8123', 'http://ha.lan:8123 ', 'http://ha.lan:8123\n', 'http://ha.\tlan:8123', 'http://ha.lan\n:8123', 'http:ha.lan:8123', 'http:/ha.lan',
    'http:\\\\ha.lan', 'http://ha.lan\\api', 'HTTP://ha.lan', 'Https://ha.lan', 'http://HA.lan', 'http://ha.lan:80', 'https://ha.lan:443/', 'http://ha.lan/a/../b', 'http://ha.lan/a b',
    'http://ha.lan/./x']) {
    assert.equal(isAddress(bad), false, JSON.stringify(bad));
  }
});

test('an origin, with a port, with a path, with a trailing slash are accepted (E5)', () => {
  for (const ok of ['http://ha.lan', 'http://ha.lan:8123', 'https://ha.example.com/ha', 'http://10.0.0.5:8123/', 'https://ha.example.com/ha/', 'http://ha.lan:8123//',
    'http://[fd00::5]:8123', 'https://ha.example.com/a-b_c.d~e/%20']) {
    assert.equal(isAddress(ok), true, ok);
  }
});

test('a stored address that would now be refused is kept when another field is saved (E5)', () => {
  const stored = { notify: { homeAssistant: { url: ' http://HA.lan:8123', service: 'mobile_app_x' } } };
  // The Settings page sends the whole part back, the stored address with it.
  assert.deepEqual(validateSettings(NOTIFY({ url: ' http://HA.lan:8123', titles: false }), stored), { value: NOTIFY({ url: ' http://HA.lan:8123', titles: false }) });
  assert.deepEqual(validateSettings({ horizonDays: 7, ...NOTIFY({ url: ' http://HA.lan:8123' }) }, stored).value.horizonDays, 7);
  // Typed again, changed, or with nothing stored to compare: judged.
  assert.deepEqual(fieldsOf(NOTIFY({ url: 'http://HA.lan:8123' })), { 'notify.homeAssistant.url': 'invalid' });
  assert.deepEqual(validateSettings(NOTIFY({ url: ' http://HA.lan:8124' }), stored).fields, { 'notify.homeAssistant.url': 'invalid' });
  assert.deepEqual(validateSettings(NOTIFY({ url: ' http://HA.lan:8123' }), {}).fields, { 'notify.homeAssistant.url': 'invalid' });
  assert.deepEqual(validateSettings(NOTIFY({ url: ' http://HA.lan:8123' })).fields, { 'notify.homeAssistant.url': 'invalid' });
  // Read back from the store it is served as stored, not repaired to none.
  assert.deepEqual(readSettings({ notify: { homeAssistant: { url: ' http://HA.lan:8123' } } }, DEFAULTS).value.notify.homeAssistant.url, ' http://HA.lan:8123');
  assert.deepEqual(readSettings({ notify: { homeAssistant: { url: 'ftp://ha.lan' } } }, DEFAULTS).repaired, ['notify.homeAssistant.url'], 'what was never accepted is still repaired');
  // What was sent is not changed by being kept.
  const body = NOTIFY({ url: ' http://HA.lan:8123' });
  validateSettings(body, stored);
  assert.equal(body.notify.homeAssistant.url, ' http://HA.lan:8123');
});

test('each field of notify has its limits, and every mistake is named', () => {
  assert.deepEqual(validateSettings(NOTIFY({ enabled: true, url: 'http://ha.lan:8123', service: 'mobile_app_pixel_9', titles: false })),
    { value: NOTIFY({ enabled: true, url: 'http://ha.lan:8123', service: 'mobile_app_pixel_9', titles: false }) });
  assert.deepEqual(validateSettings({ notify: { speaker: { entity: 'assist_satellite.kitchen' } } }), { value: { notify: { speaker: { entity: 'assist_satellite.kitchen' } } } });
  assert.deepEqual(validateSettings(NOTIFY({ url: '', service: '' }, { entity: '', tts: '' })).value, NOTIFY({ url: '', service: '' }, { entity: '', tts: '' }), 'empty clears');
  assert.deepEqual(fieldsOf(NOTIFY({ enabled: 'yes', url: 'ha', service: 'notify.mobile_app_x', titles: 1 }, { enabled: 0, entity: 'kitchen', tts: 'TTS.x' })), {
    'notify.homeAssistant.enabled': 'invalid', 'notify.homeAssistant.url': 'invalid', 'notify.homeAssistant.service': 'invalid', 'notify.homeAssistant.titles': 'invalid',
    'notify.speaker.enabled': 'invalid', 'notify.speaker.entity': 'invalid', 'notify.speaker.tts': 'invalid',
  });
  assert.deepEqual(fieldsOf(NOTIFY({ service: 'x'.repeat(101), token: 'secret' })), { 'notify.homeAssistant.service': 'invalid', 'notify.homeAssistant.token': 'unknown' });
  assert.deepEqual(fieldsOf({ notify: { phone: {} } }), { 'notify.phone': 'unknown' });
  assert.deepEqual(fieldsOf({ notify: [] }), { notify: 'invalid' });
  assert.equal(validateSettings(NOTIFY({ service: 'x'.repeat(100) })).fields, undefined);
});

test('a switch is never on over nothing', () => {
  const ready = { enabled: true, url: 'http://ha.lan', service: 'mobile_app_x', titles: true };
  assert.equal(notifyNotReady({ homeAssistant: ready, speaker: DEFAULT_NOTIFY.speaker }, true), null);
  for (const missing of ['url', 'service']) {
    assert.deepEqual(notifyNotReady({ homeAssistant: { ...ready, [missing]: '' }, speaker: DEFAULT_NOTIFY.speaker }, true), { 'notify.homeAssistant.enabled': 'not_ready' }, missing);
  }
  assert.deepEqual(notifyNotReady({ homeAssistant: ready, speaker: DEFAULT_NOTIFY.speaker }, false), { 'notify.homeAssistant.enabled': 'not_ready' }, 'no token');
  assert.equal(notifyNotReady({ homeAssistant: { ...ready, enabled: false, url: '' }, speaker: DEFAULT_NOTIFY.speaker }, false), null, 'off over nothing is fine');
  // A speaker: a satellite alone, or a media player with a text-to-speech entity.
  const speaker = (entity, tts = '') => notifyNotReady({ homeAssistant: DEFAULT_NOTIFY.homeAssistant, speaker: { enabled: true, entity, tts } }, false);
  assert.equal(speaker('assist_satellite.kitchen'), null);
  assert.equal(speaker('media_player.hall', 'tts.piper'), null);
  assert.deepEqual(speaker('media_player.hall'), { 'notify.speaker.enabled': 'not_ready' });
  assert.deepEqual(speaker(''), { 'notify.speaker.enabled': 'not_ready' });
});

test('a stored notify that cannot be read is served as off and repaired', () => {
  const defaults = { ...DEFAULTS, notify: structuredClone(DEFAULT_NOTIFY) };
  assert.deepEqual(readSettings(undefined, defaults).value.notify, DEFAULT_NOTIFY, 'both off by default, titles on');
  const good = NOTIFY({ enabled: true, url: 'http://ha.lan', service: 'mobile_app_x', titles: false }, { enabled: true, entity: 'assist_satellite.k', tts: '' });
  assert.deepEqual(readSettings(good, defaults), { value: { ...defaults, ...good }, repaired: [] });
  const bad = readSettings(NOTIFY({ enabled: true, url: 'https://u:p@ha.lan', service: 'mobile_app_x', titles: 'no' }, { enabled: true, entity: 'media_player.x', extra: 1 }), defaults);
  assert.deepEqual(bad.repaired, ['notify.homeAssistant.url', 'notify.homeAssistant.titles', 'notify.homeAssistant.enabled', 'notify.speaker.enabled']);
  assert.deepEqual(bad.value.notify, { homeAssistant: { enabled: false, url: '', service: 'mobile_app_x', titles: true }, speaker: { enabled: false, entity: 'media_player.x', tts: '' } });
  assert.deepEqual(readSettings({ notify: 'on' }, defaults).repaired, ['notify']);
  assert.deepEqual(readSettings({ notify: { homeAssistant: 3, speaker: null } }, defaults).repaired, ['notify.homeAssistant']);
  assert.deepEqual(readSettings({ notify: null }, defaults), { value: defaults, repaired: [] });
  // Defaults from before 7b (no notify) still serve the safe one.
  assert.deepEqual(readSettings({ notify: {} }, DEFAULTS).value.notify, DEFAULT_NOTIFY);
});
