process.env.TZ = 'America/New_York';
// Unit: the planner on the two days a year the clocks change, in a zone that has them. Set before
// any Date is made; node --test runs each file in its own process, so the zone does not leak.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayWindows, computeFreeSlots, planSchedule } from '../../src/plan.js';

const H = 60 * 60 * 1000;
const local = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const everyDay = (start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: true, start, end }]));
const clock = (ts) => { const d = new Date(ts); return d.getHours() * 60 + d.getMinutes(); };

test('on the day the clocks go forward, work still starts at nine', () => {
  const day = [local(2030, 3, 10), local(2030, 3, 11)];
  const windows = dayWindows(everyDay('09:00', '17:00'), ...day);
  assert.deepEqual(windows, [[local(2030, 3, 10, 9), local(2030, 3, 10, 17)]]);
  assert.equal(windows[0][1] - windows[0][0], 8 * H);
  // The free time the planner uses follows the same clock.
  assert.deepEqual(computeFreeSlots(everyDay('09:00', '17:00'), [], ...day), [{ start: local(2030, 3, 10, 9), end: local(2030, 3, 10, 17) }]);
});

test('on the day the clocks go back, work still starts at nine', () => {
  const day = [local(2030, 11, 3), local(2030, 11, 4)];
  const windows = dayWindows(everyDay('09:00', '17:00'), ...day);
  assert.deepEqual(windows, [[local(2030, 11, 3, 9), local(2030, 11, 3, 17)]]);
  assert.equal(windows[0][1] - windows[0][0], 8 * H);
  assert.deepEqual(computeFreeSlots(everyDay('09:00', '17:00'), [], ...day), [{ start: local(2030, 11, 3, 9), end: local(2030, 11, 3, 17) }]);
});

test('a task planned across the spring change lands inside local hours', () => {
  const settings = { horizonDays: 7, workHours: everyDay('09:00', '17:00'), personalHours: everyDay('18:00', '20:00') };
  // Saturday 16:00: one hour left today, then all of Sunday (the change) and some of Monday.
  const task = { id: 't', priority: 'medium', status: 'todo', category: 'work', duration_minutes: 600, min_chunk_minutes: 30, deadline_ts: null, created_at: 1 };
  let n = 0;
  const { blocks } = planSchedule({ tasks: [task], events: [], settings, now: local(2030, 3, 9, 16), makeId: () => `b${++n}` });
  assert.equal(blocks.reduce((sum, b) => sum + b.end_ts - b.start_ts, 0), 10 * H);
  assert.ok(blocks.some((b) => new Date(b.start_ts).getDate() === 10), 'Sunday is used');
  for (const b of blocks) {
    assert.ok(clock(b.start_ts) >= 9 * 60, `starts ${new Date(b.start_ts).toString()}`);
    assert.ok(clock(b.end_ts) <= 17 * 60 && new Date(b.end_ts).getDate() === new Date(b.start_ts).getDate(), `ends ${new Date(b.end_ts).toString()}`);
  }
});

test('a window that starts in the skipped hour starts when the clock resumes', () => {
  const [[start, end]] = dayWindows(everyDay('02:30', '04:00'), local(2030, 3, 10), local(2030, 3, 11));
  assert.ok(start >= local(2030, 3, 10, 3), new Date(start).toString());
  assert.equal(end, local(2030, 3, 10, 4));
});

// A window edge the clock skips is the moment the clock resumes; one it shows twice is the first time.
const onlySaturday = (start, end) => ({ ...everyDay('09:00', '09:00'), sat: { enabled: true, start, end } });
const onlySunday = (start, end) => ({ ...everyDay('09:00', '09:00'), sun: { enabled: true, start, end } });

test('a window that ends in the skipped hour ends when the clock resumes', () => {
  // Saturday 18:30 to 02:30, and Sunday has no 02:30: the clock goes from 01:59 to 03:00.
  const windows = dayWindows(onlySaturday('18:30', '26:30'), local(2030, 3, 9), local(2030, 3, 11));
  assert.deepEqual(windows, [[local(2030, 3, 9, 18, 30), local(2030, 3, 10, 3)]]);
  assert.equal(new Date(windows[0][1]).getHours(), 3);
});

test('a window that starts in the skipped hour starts exactly when the clock resumes', () => {
  assert.deepEqual(dayWindows(onlySunday('02:30', '04:00'), local(2030, 3, 10), local(2030, 3, 11)), [[local(2030, 3, 10, 3), local(2030, 3, 10, 4)]]);
});

test('a window edge in the repeated hour is the first time the clock reads it', () => {
  // On 3 November 01:00–01:59 happens twice; new Date(…, 1, 30) is the first (daylight) time.
  const firstHalfPast = local(2030, 11, 3, 1, 30);
  assert.equal(new Date(firstHalfPast + H).getHours(), 1, 'the clock reads 01:30 again an hour later');
  assert.deepEqual(dayWindows(onlySaturday('22:00', '25:30'), local(2030, 11, 2), local(2030, 11, 4)), [[local(2030, 11, 2, 22), firstHalfPast]]);
  assert.deepEqual(dayWindows(onlySunday('01:30', '03:00'), local(2030, 11, 3), local(2030, 11, 4)), [[firstHalfPast, local(2030, 11, 3, 3)]]);
});

test('nothing is planned after a window that ends in the skipped hour (seed 1356 of the fuzzer)', () => {
  const settings = { horizonDays: 2, workHours: everyDay('09:00', '09:00'), personalHours: onlySaturday('18:30', '26:30') };
  const task = { id: 't', priority: 'medium', status: 'todo', category: 'personal', duration_minutes: 600, min_chunk_minutes: 15, deadline_ts: null, created_at: 1 };
  let n = 0;
  const { blocks, health } = planSchedule({ tasks: [task], events: [], settings, now: local(2030, 3, 9, 18), makeId: () => `b${++n}` });
  assert.deepEqual(blocks.map((b) => [b.start_ts, b.end_ts]), [[local(2030, 3, 9, 18, 30), local(2030, 3, 10, 3)]]);
  assert.equal(health.t.unscheduledMinutes, 600 - 7.5 * 60);
});
