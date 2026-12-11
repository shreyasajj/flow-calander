process.env.TZ = 'America/New_York';
// Unit: repeating events that keep the time zone they were made in, generated with an injected
// clock across the days the clocks change in New York (where the server plans here) and in Berlin
// and Tokyo (where the series keep their time). series.js uses the server's database module, so
// this file gives it a database of its own in a temporary directory before loading it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-series-zone-'));
process.env.DATA_DIR = dataDir;
const { db } = await import('../../src/db.js');
const { createSeries, seriesFromEvent, regenerateSeries, listEvents, getSeries, SERIES_DAYS } = await import('../../src/series.js');
after(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const H = 60 * 60 * 1000;
const clock = (zone) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
const timeIn = (ts, zone) => clock(zone).format(ts);
const dayIn = (ts, zone) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ts);
const occurrences = (seriesId) => listEvents().filter((e) => e.series_id === seriesId);
const make = (fields, now) => createSeries(seriesFromEvent({ color: '#000', repeat: { freq: 'daily' }, fixed: true, ...fields }), now);

test('an appointment kept in Berlin is at nine Berlin time across both clock changes there and in New York', () => {
  for (const [first, changes] of [['2030-03-01T08:00:00Z', ['2030-03-10', '2030-03-31']], ['2030-10-01T07:00:00Z', ['2030-10-27', '2030-11-03']]]) {
    const start = Date.parse(first); // 09:00 Berlin
    const now = start - 12 * H;
    const series = make({ title: 'Standup', start_ts: start, end_ts: start + H / 4, keep_zone: true, zone: 'Europe/Berlin' }, now);
    assert.equal(getSeries(series.id).keep_zone, 1);
    assert.equal(getSeries(series.id).zone, 'Europe/Berlin');
    const all = occurrences(series.id);
    assert.ok(all.length >= SERIES_DAYS - 1, `${all.length} occurrences`);
    for (const day of changes) assert.ok(all.some((e) => e.occurrence_day === day), `an occurrence on ${day}`);
    for (const e of all) {
      assert.equal(timeIn(e.start_ts, 'Europe/Berlin'), '09:00', e.occurrence_day);
      assert.equal(e.occurrence_day, dayIn(e.start_ts, 'Europe/Berlin'));
      assert.equal(e.end_ts - e.start_ts, H / 4);
      assert.equal(e.keep_zone, 1);
      assert.equal(e.zone, 'Europe/Berlin');
    }
    // In UTC it moves by an hour when Berlin's clocks do, and not when New York's do.
    const utcHour = (day) => new Date(all.find((e) => e.occurrence_day === day).start_ts).getUTCHours();
    if (first.startsWith('2030-03')) assert.deepEqual([utcHour('2030-03-09'), utcHour('2030-03-11'), utcHour('2030-03-30'), utcHour('2030-03-31')], [8, 8, 8, 7]);
    else assert.deepEqual([utcHour('2030-10-26'), utcHour('2030-10-27'), utcHour('2030-11-03')], [7, 8, 8]);
  }
});

test('a routine follows the local clock across the change, as before', () => {
  const start = new Date(2030, 2, 1, 7).getTime(); // 07:00 New York
  const series = make({ title: 'Gym', start_ts: start, end_ts: start + H }, start - 12 * H);
  assert.equal(getSeries(series.id).keep_zone, 0);
  assert.equal(getSeries(series.id).zone, null);
  for (const e of occurrences(series.id)) assert.equal(timeIn(e.start_ts, 'America/New_York'), '07:00', e.occurrence_day);
});

test("an appointment's days are its own zone's days", () => {
  // 07:00 in Tokyo is 17:00 or 18:00 the day before in New York.
  const start = Date.parse('2030-03-04T22:00:00Z'); // Tuesday 07:00 in Tokyo, Monday in New York
  const series = make({ title: 'Call with Tokyo', start_ts: start, end_ts: start + H, keep_zone: true, zone: 'Asia/Tokyo', repeat: { freq: 'weekly', days: ['tue'] } }, start - 24 * H);
  assert.equal(getSeries(series.id).start_day, '2030-03-05');
  assert.deepEqual(getSeries(series.id).days, ['tue']);
  for (const e of occurrences(series.id)) {
    assert.equal(timeIn(e.start_ts, 'Asia/Tokyo'), '07:00');
    assert.equal(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo', weekday: 'short' }).format(e.start_ts), 'Tue');
    assert.equal(e.occurrence_day, dayIn(e.start_ts, 'Asia/Tokyo'));
  }
});

test('keeping the zone needs a fixed time', () => {
  const start = Date.parse('2030-03-01T08:00:00Z');
  const fields = seriesFromEvent({ title: 'Flexible', start_ts: start, end_ts: start + H, color: '#000', repeat: { freq: 'daily' }, fixed: false, keep_zone: true, zone: 'Europe/Berlin' });
  assert.deepEqual([fields.keep_zone, fields.zone, fields.fixed], [0, null, 0]);
  assert.equal(fields.start_minute, 3 * 60, 'read on the local (New York) clock');
});

test('when the planning zone changes, a kept series keeps its moments and a routine moves to the new local time', () => {
  const now = Date.parse('2030-05-01T00:00:00Z');
  const kept = make({ title: 'Kept', start_ts: Date.parse('2030-05-02T13:00:00Z'), end_ts: Date.parse('2030-05-02T13:30:00Z'), keep_zone: true, zone: 'America/New_York' }, now);
  const routine = make({ title: 'Routine', start_ts: Date.parse('2030-05-02T11:00:00Z'), end_ts: Date.parse('2030-05-02T12:00:00Z') }, now);
  const before = occurrences(kept.id).map((e) => e.start_ts);
  process.env.TZ = 'Asia/Tokyo';
  try {
    regenerateSeries(now);
    assert.deepEqual(occurrences(kept.id).map((e) => e.start_ts), before, 'the same instants');
    for (const e of occurrences(routine.id)) assert.equal(timeIn(e.start_ts, 'Asia/Tokyo'), '07:00');
  } finally {
    process.env.TZ = 'America/New_York';
  }
});

test('a series made while its first occurrence is under way since the day before has that occurrence', () => {
  // 00:05 in New York: a daily shift that began at 23:35 yesterday and runs to 00:35.
  const now = Date.parse('2030-05-15T04:05:00Z');
  const start = now - H / 2;
  const series = make({ title: 'Night shift', start_ts: start, end_ts: start + H }, now);
  const all = occurrences(series.id);
  assert.deepEqual([all[0].occurrence_day, all[0].start_ts, all[0].end_ts], ['2030-05-14', start, start + H], 'the one under way');
  assert.equal(all[1].occurrence_day, '2030-05-15');
  // One that already ended the day before is not made, as before.
  const morning = make({ title: 'Morning run', start_ts: now - 18 * H, end_ts: now - 17 * H }, now);
  assert.equal(occurrences(morning.id)[0].occurrence_day, '2030-05-15');
});
