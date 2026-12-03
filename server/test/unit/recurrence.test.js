import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  dayKey, dayStart, minuteOfDay, atMinute, normalizeRepeat, occursOn, occurrenceDays, placeFlexible, layoutFlexible,
} from '../../src/recurrence.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const at = (day, hm) => atMinute(day, Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3)));
const series = (fields) => ({ freq: 'daily', interval: 1, days: [], start_day: '2030-01-07', until_day: null, ...fields });

describe('day and time helpers', () => {
  test('round-trip between timestamps, days and minutes of the day', () => {
    const ts = new Date(2030, 0, 7, 7, 30).getTime();
    assert.equal(dayKey(ts), '2030-01-07');
    assert.equal(dayStart('2030-01-07'), new Date(2030, 0, 7).getTime());
    assert.equal(minuteOfDay(ts), 450);
    assert.equal(atMinute('2030-01-07', 450), ts);
  });
});

describe('normalizeRepeat', () => {
  test('no rule, "none" or no freq means it does not repeat', () => {
    assert.equal(normalizeRepeat(null, '2030-01-07'), null);
    assert.equal(normalizeRepeat({ freq: 'none' }, '2030-01-07'), null);
    assert.equal(normalizeRepeat({}, '2030-01-07'), null);
  });

  test('an unknown frequency is rejected', () => {
    assert.throws(() => normalizeRepeat({ freq: 'hourly' }, '2030-01-07'), /daily, weekly or monthly/);
  });

  test('interval defaults to 1 and is clamped to 1–52', () => {
    assert.deepEqual(normalizeRepeat({ freq: 'daily' }, '2030-01-07'), { freq: 'daily', interval: 1, days: [] });
    assert.equal(normalizeRepeat({ freq: 'daily', interval: 0 }, '2030-01-07').interval, 1);
    assert.equal(normalizeRepeat({ freq: 'daily', interval: 500 }, '2030-01-07').interval, 52);
    assert.equal(normalizeRepeat({ freq: 'monthly', interval: '2' }, '2030-01-07').interval, 2);
  });

  test('weekly days are tidied into week order; none given means the start\'s weekday', () => {
    assert.deepEqual(normalizeRepeat({ freq: 'weekly', days: ['Friday', 'mon', 'xyz'] }, '2030-01-07').days, ['mon', 'fri']);
    assert.deepEqual(normalizeRepeat({ freq: 'weekly' }, '2030-01-09').days, ['wed']); // 2030-01-09 is a Wednesday
    assert.deepEqual(normalizeRepeat({ freq: 'daily', days: ['mon'] }, '2030-01-07').days, []);
  });
});

describe('occursOn / occurrenceDays', () => {
  test('daily, every other day, and bounded by start and until', () => {
    const s = series({ until_day: '2030-01-10' });
    assert.deepEqual(occurrenceDays(s, '2030-01-01', '2030-01-31'), ['2030-01-07', '2030-01-08', '2030-01-09', '2030-01-10']);
    assert.deepEqual(occurrenceDays(series({ interval: 2 }), '2030-01-08', '2030-01-12'), ['2030-01-09', '2030-01-11']);
  });

  test('weekly on chosen days, and every other week counted Monday to Sunday', () => {
    // 2030-01-09 is a Wednesday: its week is Mon 7th – Sun 13th.
    const s = series({ freq: 'weekly', days: ['mon', 'wed', 'sun'], start_day: '2030-01-09' });
    assert.deepEqual(occurrenceDays(s, '2030-01-01', '2030-01-16'), ['2030-01-09', '2030-01-13', '2030-01-14', '2030-01-16']);
    const biweekly = { ...s, interval: 2 };
    assert.deepEqual(occurrenceDays(biweekly, '2030-01-01', '2030-01-28'), ['2030-01-09', '2030-01-13', '2030-01-21', '2030-01-23', '2030-01-27']);
  });

  test('monthly on the same day of the month, skipping months without it', () => {
    const s = series({ freq: 'monthly', start_day: '2030-01-31' });
    assert.deepEqual(occurrenceDays(s, '2030-01-01', '2030-05-31'), ['2030-01-31', '2030-03-31', '2030-05-31']);
    assert.equal(occursOn({ ...s, interval: 2 }, '2030-02-28'), false);
    assert.equal(occursOn({ ...s, interval: 2, start_day: '2030-01-15' }, '2030-03-15'), true);
    assert.equal(occursOn({ ...s, interval: 2, start_day: '2030-01-15' }, '2030-02-15'), false);
  });
});

describe('placeFlexible', () => {
  const day = '2030-01-07';
  const now = at(day, '00:00');

  test('keeps the preferred time when it is free', () => {
    assert.deepEqual(placeFlexible(at(day, '07:00'), H, [], now), { start: at(day, '07:00'), conflict: false });
  });

  test('moves to the nearest free time, a later start winning a tie', () => {
    const busy = [[at(day, '07:00'), at(day, '08:00')]];
    assert.deepEqual(placeFlexible(at(day, '07:00'), H, busy, now), { start: at(day, '08:00'), conflict: false });
    assert.equal(placeFlexible(at(day, '07:30'), H, busy, now).start, at(day, '08:00'));
    const late = [[at(day, '07:00'), at(day, '10:00')]];
    assert.equal(placeFlexible(at(day, '07:00'), H, late, now).start, at(day, '06:00'), '06:00 is 1h away, 10:00 is 3h');
  });

  test('never starts before now, and stays within 06:00–23:00', () => {
    const busy = [[at(day, '07:00'), at(day, '08:00')]];
    assert.equal(placeFlexible(at(day, '07:00'), 2 * H, busy, at(day, '06:30')).start, at(day, '08:00'));
    const allDay = [[at(day, '06:00'), at(day, '22:30')]];
    assert.deepEqual(placeFlexible(at(day, '12:00'), H, allDay, now), { start: at(day, '12:00'), conflict: true });
  });

  test('a preferred time outside 06:00–23:00 widens the window to include it', () => {
    const busy = [[at(day, '05:00'), at(day, '05:30')]];
    assert.equal(placeFlexible(at(day, '05:00'), 30 * MIN, busy, now).start, at(day, '05:30'));
    assert.equal(placeFlexible(at(day, '04:00'), 30 * MIN, [[at(day, '04:00'), at(day, '04:30')]], now).start, at(day, '04:30'));
    assert.equal(placeFlexible(at(day, '23:00'), 30 * MIN, [[at(day, '23:00'), at(day, '23:30')]], now).start, at(day, '22:30'));
  });
});

describe('layoutFlexible', () => {
  const day = '2030-01-07';
  test('earlier occurrences claim time first and later ones avoid them', () => {
    const fixed = [{ start_ts: at(day, '07:00'), end_ts: at(day, '08:00') }];
    const flexible = [
      { id: 'b', preferred_start_ts: at(day, '07:30'), duration: H },
      { id: 'a', preferred_start_ts: at(day, '07:00'), duration: H },
    ];
    assert.deepEqual(layoutFlexible(fixed, flexible, at(day, '00:00')), [
      { id: 'a', start_ts: at(day, '08:00'), end_ts: at(day, '09:00'), conflict: false },
      { id: 'b', start_ts: at(day, '09:00'), end_ts: at(day, '10:00'), conflict: false },
    ]);
  });
});
