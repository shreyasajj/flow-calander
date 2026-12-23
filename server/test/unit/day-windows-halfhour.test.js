process.env.TZ = 'Australia/Lord_Howe';
// Unit: day windows in a zone 10½ hours ahead of UTC whose clocks move by 30 minutes, at 02:00:
// forward to 02:30 on 6 October 2030, back to 01:30 on 7 April 2030. Set before any Date is made.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daySpan, expandWindows, expandBusy } from '../../src/day-windows.js';
import { modelWith } from '../support/day-model.js';

const MIN = 60 * 1000;
const local = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const span = (w) => [w.start_ts, w.end_ts];
const clock = (ts) => { const d = new Date(ts); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
const every = (start, end, area = 'work') => modelWith([{ weekday: null, start_minute: start, end_minute: end, area }]);

test('windows start at the local time they name in a zone 10½ hours ahead', () => {
  const [w] = expandWindows(every(540, 1020), local(2030, 1, 7), local(2030, 1, 8));
  assert.deepEqual(span(w), [Date.UTC(2030, 0, 6, 22, 0), Date.UTC(2030, 0, 7, 6, 0)], 'UTC+11 in January (summer time)');
  const [june] = expandWindows(every(540, 1020), local(2030, 6, 10), local(2030, 6, 11));
  assert.deepEqual(span(june), [Date.UTC(2030, 5, 9, 22, 30), Date.UTC(2030, 5, 10, 6, 30)], 'UTC+10:30 in June');
});

test('the half-hour clock change moves nothing by the local clock', () => {
  for (const [y, m, d, length] of [[2030, 10, 6, 23.5], [2030, 4, 7, 24.5]]) {
    const { from, to } = daySpan(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, 0);
    assert.equal((to - from) / (60 * MIN), length);
    const [w] = expandWindows(every(540, 1020), local(y, m, d), local(y, m, d + 1));
    assert.deepEqual([clock(w.start_ts), clock(w.end_ts)], ['9:00', '17:00']);
    const [sleep] = expandBusy(every(540, 1020), { sleep: { bedtime: 1410, minutes: 480 } }, local(y, m, d - 1, 12), local(y, m, d, 12));
    assert.equal(sleep.end_ts - sleep.start_ts, 480 * MIN, 'sleep is elapsed time');
  }
});

test('a window edge in the skipped half hour is the moment the clock resumes', () => {
  // 02:00–02:29 do not exist on 6 October.
  assert.deepEqual(expandWindows(every(135, 300), local(2030, 10, 6), local(2030, 10, 7)).map(span), [[local(2030, 10, 6, 2, 30), local(2030, 10, 6, 5)]]);
  const night = modelWith([{ weekday: 6, start_minute: 22 * 60, end_minute: 26 * 60 + 15, area: 'personal' }]);
  const [w] = expandWindows(night, local(2030, 10, 5), local(2030, 10, 7));
  assert.deepEqual([clock(w.start_ts), clock(w.end_ts)], ['22:00', '2:30']);
  assert.equal(w.end_ts - w.start_ts, 4 * 60 * MIN);
});

test('a window edge in the repeated half hour is the first time the clock reads it', () => {
  // 01:30–01:59 happen twice on 7 April.
  const first = local(2030, 4, 7, 1, 45);
  assert.equal(clock(first + 30 * MIN), '1:45', 'read again half an hour later');
  assert.deepEqual(expandWindows(every(105, 240), local(2030, 4, 7), local(2030, 4, 8)).map(span), [[first, local(2030, 4, 7, 4)]]);
  const night = modelWith([{ weekday: 6, start_minute: 22 * 60, end_minute: 25 * 60 + 45, area: 'personal' }]);
  assert.deepEqual(expandWindows(night, local(2030, 4, 6), local(2030, 4, 8)).map(span), [[local(2030, 4, 6, 22), first]]);
});

test('every window edge is on the planner\'s 15-minute grid', () => {
  // True for every real zone (offsets are multiples of 15 minutes); asserted here, where the offset is a half hour.
  const model = modelWith([
    { weekday: null, start_minute: 540, end_minute: 1020 }, { weekday: null, start_minute: 1080, end_minute: 1665, area: 'personal' },
  ]);
  const windows = expandWindows(model, local(2030, 3, 1), local(2030, 11, 1));
  assert.ok(windows.length > 400);
  for (const w of windows) {
    assert.equal(w.start_ts % (15 * MIN), 0, new Date(w.start_ts).toString());
    assert.equal(w.end_ts % (15 * MIN), 0, new Date(w.end_ts).toString());
  }
});
