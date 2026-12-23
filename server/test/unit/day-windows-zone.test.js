process.env.TZ = 'America/New_York';
// Unit: day windows, sleep and the day itself on the two days a year New York's clocks change (by an
// hour, at 02:00). Set before any Date is made; node --test runs each file in its own process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayOf, daySpan, expandWindows, expandBusy } from '../../src/day-windows.js';
import { seededModel, modelWith } from '../support/day-model.js';

const H = 60 * 60 * 1000;
const local = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const span = (w) => [w.start_ts, w.end_ts];
const clock = (ts) => { const d = new Date(ts); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
// 10 March 2030: 01:59 is followed by 03:00. 3 November 2030: 01:00–01:59 happens twice.
const FORWARD = [2030, 3, 10];
const BACK = [2030, 11, 3];

test('on the day the clocks go forward the day is 23 hours and work still starts at nine', () => {
  // With the 04:00 rollover the change at 02:00 falls in the day of the 9th.
  const { from, to } = daySpan('2030-03-09', 240);
  assert.equal(to - from, 23 * H);
  assert.equal(daySpan('2030-03-10', 0).to - daySpan('2030-03-10', 0).from, 23 * H, 'and in the calendar day of the 10th');
  assert.equal(clock(from), '4:00');
  const model = modelWith([{ weekday: null, start_minute: 540, end_minute: 1020 }]);
  assert.deepEqual(expandWindows(model, local(...FORWARD), local(2030, 3, 11)).map(span), [[local(...FORWARD, 9), local(...FORWARD, 17)]]);
  assert.equal(dayOf(local(...FORWARD, 3, 59), 240), '2030-03-09');
  assert.equal(dayOf(local(...FORWARD, 4), 240), '2030-03-10');
});

test('on the day they go back it is 25', () => {
  const { from, to } = daySpan('2030-11-02', 240);
  assert.equal(to - from, 25 * H);
  const model = modelWith([{ weekday: null, start_minute: 540, end_minute: 1020 }]);
  const [w] = expandWindows(model, local(...BACK), local(2030, 11, 4));
  assert.deepEqual(span(w), [local(...BACK, 9), local(...BACK, 17)]);
  assert.equal(w.end_ts - w.start_ts, 8 * H);
});

test('sleep is eight elapsed hours on both nights', () => {
  const sleep = { bedtime: 23 * 60 + 30, minutes: 480 };
  const forward = expandBusy(seededModel(), { sleep }, local(2030, 3, 9, 12), local(2030, 3, 10, 12));
  assert.deepEqual(forward.map((b) => [clock(b.start_ts), clock(b.end_ts)]), [['23:30', '8:30']]);
  const back = expandBusy(seededModel(), { sleep }, local(2030, 11, 2, 12), local(2030, 11, 3, 12));
  assert.deepEqual(back.map((b) => [clock(b.start_ts), clock(b.end_ts)]), [['23:30', '6:30']]);
  for (const b of [...forward, ...back]) assert.equal(b.end_ts - b.start_ts, 8 * H);
});

test('a window that would start in the skipped hour starts when the clock resumes', () => {
  const model = modelWith([{ weekday: 0, start_minute: 150, end_minute: 300 }]);
  assert.deepEqual(expandWindows(model, local(...FORWARD), local(2030, 3, 11)).map(span), [[local(...FORWARD, 3), local(...FORWARD, 5)]]);
});

test('a window that would end in the skipped hour ends when the clock resumes', () => {
  // Saturday 18:30 to "02:30" on Sunday, a time that does not exist: the window ends at 03:00.
  const model = modelWith([{ weekday: 6, start_minute: 18 * 60 + 30, end_minute: 26 * 60 + 30, area: 'personal' }]);
  const [w] = expandWindows(model, local(2030, 3, 9), local(2030, 3, 11));
  assert.deepEqual(span(w), [local(2030, 3, 9, 18, 30), local(...FORWARD, 3)]);
  assert.equal(w.end_ts - w.start_ts, 7.5 * H);
});

test('a window past midnight across the change ends at the local time it names', () => {
  const model = modelWith([{ weekday: 6, start_minute: 22 * 60, end_minute: 30 * 60, area: 'personal' }]);
  const [forward] = expandWindows(model, local(2030, 3, 9), local(2030, 3, 11));
  assert.deepEqual([clock(forward.start_ts), clock(forward.end_ts)], ['22:00', '6:00']);
  assert.equal(forward.end_ts - forward.start_ts, 7 * H);
  const [back] = expandWindows(model, local(2030, 11, 2), local(2030, 11, 4));
  assert.deepEqual([clock(back.start_ts), clock(back.end_ts)], ['22:00', '6:00']);
  assert.equal(back.end_ts - back.start_ts, 9 * H);
});

test('a window edge in the repeated hour is the first time the clock reads it', () => {
  const firstHalfPast = local(...BACK, 1, 30);
  assert.equal(clock(firstHalfPast + H), '1:30', 'the clock reads 01:30 again an hour later');
  const ends = modelWith([{ weekday: 6, start_minute: 22 * 60, end_minute: 25 * 60 + 30, area: 'personal' }]);
  assert.deepEqual(expandWindows(ends, local(2030, 11, 2), local(2030, 11, 4)).map(span), [[local(2030, 11, 2, 22), firstHalfPast]]);
  const starts = modelWith([{ weekday: 0, start_minute: 90, end_minute: 180 }]);
  assert.deepEqual(expandWindows(starts, local(...BACK), local(2030, 11, 4)).map(span), [[firstHalfPast, local(...BACK, 3)]]);
  // A rollover in the repeated hour: the day starts the first time, and the second 01:00 still belongs to it.
  const { from } = daySpan('2030-11-03', 90);
  assert.equal(from, firstHalfPast);
  assert.equal(dayOf(firstHalfPast + 40 * 60 * 1000, 90), '2030-11-03');
  assert.equal(dayOf(firstHalfPast - 60 * 1000, 90), '2030-11-02');
});

test('an extra window keeps its local times on the day the clocks change', () => {
  for (const [y, m, d] of [FORWARD, BACK]) {
    const day = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const model = { ...modelWith([]), extra: { [day]: [{ id: 'x', start_minute: 60, end_minute: 18 * 60, area: 'personal', discretionary: false, source: 'manual' }] } };
    const [w] = expandWindows(model, local(y, m, d), local(y, m, d + 1));
    assert.deepEqual([clock(w.start_ts), clock(w.end_ts)], ['1:00', '18:00'], day);
    assert.equal(w.end_ts - w.start_ts, (y === FORWARD[0] && m === FORWARD[1] ? 16 : 18) * H, `${day}: elapsed time follows the clock`);
  }
});
