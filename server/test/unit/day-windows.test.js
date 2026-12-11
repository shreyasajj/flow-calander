process.env.TZ = 'UTC'; // These examples are written on the UTC clock; the *-zone files cover other zones.
// Unit: concrete availability windows, sleep and commute for any span of days, from the day model
// (day-windows.js), and the day a moment belongs to. Runs in UTC; the zone files repeat the clock
// changes in New York and in Lord Howe (a 30-minute change).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayOf, daySpan, daysBetween, profileFor, expandWindows, expandBusy } from '../../src/day-windows.js';
import { seededModel, modelWith, profile } from '../support/day-model.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
const at = (date, hh = 0, mm = 0) => Date.UTC(2030, 0, date, hh, mm); // January 2030: the 7th is a Monday
const span = (w) => [w.start_ts, w.end_ts];

test('a week of the usual profile gives each weekday its own hours', () => {
  const windows = expandWindows(seededModel(), at(7), at(14));
  const work = windows.filter((w) => w.area === 'work').map(span);
  assert.deepEqual(work, [7, 8, 9, 10, 11].map((d) => [at(d, 9), at(d, 17)]));
  const personal = windows.filter((w) => w.area === 'personal').map(span);
  assert.deepEqual(personal, [
    ...[7, 8, 9, 10, 11].map((d) => [at(d, 17, 30), at(d, 21, 30)]), [at(12, 9), at(12, 19)], [at(13, 9), at(13, 19)],
  ]);
  assert.ok(windows.every((w) => w.discretionary === false));
  // In start order, whatever the area.
  assert.deepEqual(windows.map((w) => w.start_ts), [...windows.map((w) => w.start_ts)].sort((a, b) => a - b));
});

test('a window past midnight runs into the next date and is not cut at midnight', () => {
  const model = modelWith([{ weekday: 5, start_minute: 22 * 60, end_minute: 25 * 60 + 30, area: 'personal' }]);
  assert.deepEqual(expandWindows(model, at(7), at(14)).map(span), [[at(11, 22), at(12, 1, 30)]]);
});

test('a span starting at 01:00 still gets the part of last night\'s window', () => {
  const model = modelWith([{ weekday: null, start_minute: 22 * 60, end_minute: 26 * 60, area: 'personal' }]);
  const windows = expandWindows(model, at(8, 1), at(9));
  assert.deepEqual(windows.map(span), [[at(8, 1), at(8, 2)], [at(8, 22), at(9)]]);
});

test('an override replaces the weekday\'s profile for that date only', () => {
  const model = seededModel();
  model.overrides = { '2030-01-08': 'travel' };
  const work = expandWindows(model, at(7), at(10)).filter((w) => w.area === 'work').map(span);
  assert.deepEqual(work, [[at(7, 9), at(7, 17)], [at(9, 9), at(9, 17)]]);
  assert.equal(profileFor(model, '2030-01-08').id, 'travel');
  assert.equal(profileFor(model, '2030-01-09').id, 'usual');
});

test('an inheriting profile takes the usual windows of that weekday, filtered by area', () => {
  const model = seededModel();
  model.weekdays[2] = 'recovery'; // Tuesdays: personal time only
  const tuesday = expandWindows(model, at(8), at(9));
  assert.deepEqual(tuesday.map((w) => [w.area, ...span(w)]), [['personal', at(8, 17, 30), at(8, 21, 30)]]);
  model.weekdays[2] = 'office';
  assert.deepEqual(expandWindows(model, at(8), at(9)).map((w) => w.area), ['work', 'personal'], 'both areas');
});

test('a day off has no work window and gains its own', () => {
  const model = seededModel();
  model.overrides = { '2030-01-07': 'day_off' };
  const monday = expandWindows(model, at(7), at(8));
  // Its own 09:00–17:00 personal window and the usual evening, which touch at nothing and stay apart.
  assert.deepEqual(monday.map((w) => [w.area, ...span(w)]), [['personal', at(7, 9), at(7, 17)], ['personal', at(7, 17, 30), at(7, 21, 30)]]);
});

test('a travel day has no window', () => {
  const model = seededModel();
  model.overrides = { '2030-01-07': 'travel' };
  assert.deepEqual(expandWindows(model, at(7), at(8)), []);
});

test('two windows that touch become one; a discretionary one stays separate', () => {
  const model = modelWith([
    { weekday: 1, start_minute: 540, end_minute: 720 }, { weekday: 1, start_minute: 720, end_minute: 1020 },
    { weekday: 1, start_minute: 600, end_minute: 660, discretionary: true }, { weekday: 1, start_minute: 660, end_minute: 780, discretionary: true },
    { weekday: 1, start_minute: 1020, end_minute: 1080, area: 'personal' },
  ]);
  assert.deepEqual(expandWindows(model, at(7), at(8)), [
    { start_ts: at(7, 9), end_ts: at(7, 17), area: 'work', discretionary: false },
    { start_ts: at(7, 10), end_ts: at(7, 13), area: 'work', discretionary: true },
    { start_ts: at(7, 17), end_ts: at(7, 18), area: 'personal', discretionary: false },
  ]);
});

test('commute sits before the first and after the last work window of the day', () => {
  const model = modelWith([{ weekday: 1, start_minute: 540, end_minute: 720 }, { weekday: 1, start_minute: 780, end_minute: 1020 }]);
  model.profiles.push(profile('commuter', { inherit_id: 'usual', inherit_areas: 'work', commute_before_minutes: 45, commute_after_minutes: 30 }));
  model.overrides = { '2030-01-07': 'commuter' };
  assert.deepEqual(expandBusy(model, {}, at(7), at(8)), [
    { start_ts: at(7, 8, 15), end_ts: at(7, 9), type: 'commute' },
    { start_ts: at(7, 17), end_ts: at(7, 17, 30), type: 'commute' },
  ]);
  assert.deepEqual(expandBusy(model, {}, at(7, 8, 30), at(7, 17, 15)).map(span), [[at(7, 8, 30), at(7, 9)], [at(7, 17), at(7, 17, 15)]], 'clipped to the span');
});

test('a day with no work window has no commute', () => {
  const model = seededModel();
  model.profiles.find((p) => p.id === 'usual').commute_before_minutes = 30;
  assert.deepEqual(expandBusy(model, {}, at(12), at(14)), [], 'a weekend');
  assert.equal(expandBusy(model, {}, at(7), at(8)).length, 1);
});

test('sleep starts at bedtime and lasts the given minutes', () => {
  const busy = expandBusy(seededModel(), { sleep: { bedtime: 23 * 60 + 30, minutes: 480 } }, at(7), at(9));
  assert.deepEqual(busy.map((b) => [b.type, ...span(b)]), [
    ['sleep', at(7), at(7, 7, 30)], // the night before, clipped
    ['sleep', at(7, 23, 30), at(8, 7, 30)],
    ['sleep', at(8, 23, 30), at(9)],
  ]);
});

test('a bedtime after midnight belongs to the evening before', () => {
  const busy = expandBusy(seededModel(), { sleep: { bedtime: 25 * 60, minutes: 480 } }, at(7, 12), at(8, 12));
  assert.deepEqual(busy.map(span), [[at(8, 1), at(8, 9)]]);
});

test('01:30 belongs to yesterday, 04:00 to today', () => {
  assert.equal(dayOf(at(8, 1, 30), 240), '2030-01-07');
  assert.equal(dayOf(at(8, 3, 59), 240), '2030-01-07');
  assert.equal(dayOf(at(8, 4), 240), '2030-01-08');
  assert.deepEqual(daySpan('2030-01-08', 240), { from: at(8, 4), to: at(9, 4) });
});

test('a rollover of zero is the calendar day', () => {
  assert.equal(dayOf(at(8), 0), '2030-01-08');
  assert.equal(dayOf(at(8) - 1, 0), '2030-01-07');
  assert.deepEqual(daySpan('2030-01-31', 0), { from: Date.UTC(2030, 0, 31), to: Date.UTC(2030, 1, 1) });
});

test('days between two moments cover them without gaps', () => {
  const days = daysBetween(at(7, 2), at(10, 4), 240);
  assert.deepEqual(days.map((d) => d.day), ['2030-01-06', '2030-01-07', '2030-01-08', '2030-01-09']);
  assert.equal(days[0].from <= at(7, 2), true);
  for (let i = 1; i < days.length; i++) assert.equal(days[i].from, days[i - 1].to);
  assert.equal(days.at(-1).to, at(10, 4));
  assert.deepEqual(daysBetween(at(7, 5), at(7, 5), 240), [], 'an empty span has no days');
});

test('sixty days are expanded within the budget', () => {
  // Plan budget (phase 4): expanding windows for 60 days takes under 5 ms.
  const model = seededModel();
  const times = [];
  for (let i = 0; i < 7; i++) {
    const started = performance.now();
    expandWindows(model, at(7), at(7) + 60 * DAY);
    expandBusy(model, { sleep: { bedtime: 1410, minutes: 480 } }, at(7), at(7) + 60 * DAY);
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  assert.ok(times[3] < 5, `median ${times[3].toFixed(2)} ms`);
});

// ---------- extra hours for one date (P5) ----------

const extra = (day, ...windows) => ({ [day]: windows.map((w, i) => ({ id: `e${i}`, discretionary: false, source: 'option', ...w })) });

test('an extra window is expanded on its date and no other', () => {
  const model = { ...seededModel(), extra: extra('2030-01-10', { start_minute: 17 * 60, end_minute: 18 * 60 + 30, area: 'work' }) };
  const work = expandWindows(model, at(7), at(14)).filter((w) => w.area === 'work').map(span);
  assert.deepEqual(work, [[at(7, 9), at(7, 17)], [at(8, 9), at(8, 17)], [at(9, 9), at(9, 17)], [at(10, 9), at(10, 18, 30)], [at(11, 9), at(11, 17)]], 'it joins the day\'s own window');
  const saturday = { ...seededModel(), extra: extra('2030-01-12', { start_minute: 20 * 60, end_minute: 26 * 60, area: 'work', discretionary: true }) };
  const late = expandWindows(saturday, at(7), at(14)).filter((w) => w.discretionary);
  assert.deepEqual(late.map(span), [[at(12, 20), at(13, 2)]], 'past midnight it runs into the next date, and keeps its flag');
});

test('with no extra windows the expansion is what it was', () => {
  const base = seededModel();
  const before = expandWindows(base, at(7), at(21));
  assert.deepEqual(expandWindows({ ...base, extra: {} }, at(7), at(21)), before);
  assert.deepEqual(expandWindows({ ...base, extra: extra('2030-02-01', { start_minute: 600, end_minute: 700, area: 'work' }) }, at(7), at(21)), before, 'a window of a date outside the span');
});
