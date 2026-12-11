// Unit: the clock of a named time zone, without a library. Runs with TZ=UTC; every zone is passed
// explicitly, so nothing here depends on the zone the server plans in. The last test compares
// against the runtime's own local clock in New York for every quarter hour of a year.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayKeyIn, minuteOfDayIn, atMinuteIn } from '../../src/recurrence.js';

const MIN = 60 * 1000;
const utc = (y, m, d, h = 0, min = 0) => Date.UTC(y, m - 1, d, h, min);

test('seven in the morning in New York is noon UTC in winter and eleven in summer', () => {
  assert.equal(atMinuteIn('2030-01-15', 7 * 60, 'America/New_York'), utc(2030, 1, 15, 12));
  assert.equal(atMinuteIn('2030-07-15', 7 * 60, 'America/New_York'), utc(2030, 7, 15, 11));
  assert.equal(atMinuteIn('2030-07-15', 7 * 60, 'UTC'), utc(2030, 7, 15, 7));
});

test("the day and the minute are read on the zone's clock", () => {
  const ts = utc(2030, 1, 16, 3, 30); // 22:30 the evening before, in New York
  assert.equal(dayKeyIn(ts, 'America/New_York'), '2030-01-15');
  assert.equal(minuteOfDayIn(ts, 'America/New_York'), 22 * 60 + 30);
  assert.equal(dayKeyIn(ts, 'UTC'), '2030-01-16');
  assert.equal(minuteOfDayIn(ts, 'UTC'), 3 * 60 + 30);
  // Midnight is minute 0, not 24 × 60.
  assert.equal(minuteOfDayIn(utc(2030, 1, 16, 5), 'America/New_York'), 0);
  assert.equal(dayKeyIn(utc(2030, 1, 16, 5), 'America/New_York'), '2030-01-16');
});

test('on both days the clocks change, a time of day is where the zone clock shows it', () => {
  // New York: 2030-03-10 the clocks go forward at 02:00; 2030-11-03 they go back at 02:00.
  assert.equal(atMinuteIn('2030-03-09', 9 * 60, 'America/New_York'), utc(2030, 3, 9, 14));
  assert.equal(atMinuteIn('2030-03-10', 9 * 60, 'America/New_York'), utc(2030, 3, 10, 13));
  assert.equal(atMinuteIn('2030-11-02', 9 * 60, 'America/New_York'), utc(2030, 11, 2, 13));
  assert.equal(atMinuteIn('2030-11-03', 9 * 60, 'America/New_York'), utc(2030, 11, 3, 14));
  // Berlin: 2030-03-31 and 2030-10-27.
  assert.equal(atMinuteIn('2030-03-30', 9 * 60, 'Europe/Berlin'), utc(2030, 3, 30, 8));
  assert.equal(atMinuteIn('2030-03-31', 9 * 60, 'Europe/Berlin'), utc(2030, 3, 31, 7));
  assert.equal(atMinuteIn('2030-10-27', 9 * 60, 'Europe/Berlin'), utc(2030, 10, 27, 8));
  assert.equal(minuteOfDayIn(utc(2030, 3, 31, 7), 'Europe/Berlin'), 9 * 60);
});

test('a time the clock skips is taken after the gap', () => {
  // 02:30 does not exist in New York on 2030-03-10; the clock shows 03:30 an hour after 01:30.
  assert.equal(atMinuteIn('2030-03-10', 2 * 60 + 30, 'America/New_York'), utc(2030, 3, 10, 7, 30));
  assert.equal(minuteOfDayIn(utc(2030, 3, 10, 7, 30), 'America/New_York'), 3 * 60 + 30);
});

test('a time the clock shows twice is the first one', () => {
  // 01:30 happens twice in New York on 2030-11-03: first at 05:30 UTC (daylight time), then 06:30.
  assert.equal(atMinuteIn('2030-11-03', 90, 'America/New_York'), utc(2030, 11, 3, 5, 30));
  assert.equal(minuteOfDayIn(utc(2030, 11, 3, 6, 30), 'America/New_York'), 90);
});

test('a zone east of the date line and one with a half-hour offset', () => {
  // Apia is UTC+13 all year (no daylight time since 2021); Kolkata is UTC+5:30.
  assert.equal(atMinuteIn('2030-01-15', 7 * 60, 'Pacific/Apia'), utc(2030, 1, 14, 18));
  assert.equal(dayKeyIn(utc(2030, 1, 14, 18), 'Pacific/Apia'), '2030-01-15');
  assert.equal(atMinuteIn('2030-01-15', 9 * 60, 'Asia/Kolkata'), utc(2030, 1, 15, 3, 30));
  assert.equal(minuteOfDayIn(utc(2030, 1, 15, 3, 30), 'Asia/Kolkata'), 9 * 60);
  // Lord Howe moves its clocks by half an hour.
  assert.equal(atMinuteIn('2030-01-15', 9 * 60, 'Australia/Lord_Howe'), utc(2030, 1, 14, 22));
  assert.equal(atMinuteIn('2030-07-15', 9 * 60, 'Australia/Lord_Howe'), utc(2030, 7, 14, 22, 30));
});

test('agrees with the local clock for every quarter hour of a year', () => {
  const before = process.env.TZ;
  const offset = new Date(0).getTimezoneOffset();
  try {
    for (const zone of ['America/New_York', 'Europe/Berlin', 'Australia/Lord_Howe']) {
      process.env.TZ = zone;
      const failures = [];
      for (let day = new Date(2030, 0, 1); day.getFullYear() === 2030; day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1)) {
        const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
        for (let minute = 0; minute < 24 * 60; minute += 15) {
          const local = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minute).getTime();
          if (atMinuteIn(key, minute, zone) !== local) failures.push(`${key} ${minute}`);
        }
        const noon = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 12, 15).getTime();
        if (dayKeyIn(noon, zone) !== key || minuteOfDayIn(noon, zone) !== 12 * 60 + 15) failures.push(`${key} read back`);
      }
      assert.deepEqual(failures, [], zone);
    }
  } finally {
    process.env.TZ = before;
  }
  assert.equal(new Date(0).getTimezoneOffset(), offset, 'the zone it ran in again');
});

test('the same instant reads the same in every call (the zone clock is cached, not stale)', () => {
  const ts = utc(2030, 6, 1, 12) + 7 * MIN;
  assert.equal(minuteOfDayIn(ts, 'Europe/Berlin'), 14 * 60 + 7);
  assert.equal(minuteOfDayIn(ts, 'Europe/Berlin'), 14 * 60 + 7);
  assert.equal(minuteOfDayIn(ts, 'Asia/Tokyo'), 21 * 60 + 7);
});
