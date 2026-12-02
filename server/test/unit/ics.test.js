import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseICS, buildVEvent, icsEscape, toIcsUtc } from '../../src/ics.js';

const H = 60 * 60 * 1000;
const DAY = 24 * H;
const WIN_START = Date.UTC(2030, 0, 1);
const WIN_END = Date.UTC(2030, 2, 1);
const cal = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events.flat(), 'END:VCALENDAR'].join('\r\n');
const ev = (...lines) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'];
const parse = (text) => parseICS(text, WIN_START, WIN_END);

test('parses a UTC event', () => {
  const [e] = parse(cal(ev('UID:a', 'SUMMARY:Standup', 'DTSTART:20300107T090000Z', 'DTEND:20300107T091500Z')));
  assert.equal(e.title, 'Standup');
  assert.equal(e.start, Date.UTC(2030, 0, 7, 9));
  assert.equal(e.end, Date.UTC(2030, 0, 7, 9, 15));
  assert.equal(e.allDay, false);
});

test('converts TZID local times to UTC', () => {
  const [e] = parse(cal(ev('UID:a', 'SUMMARY:NY', 'DTSTART;TZID=America/New_York:20300107T090000', 'DTEND;TZID=America/New_York:20300107T100000')));
  assert.equal(e.start, Date.UTC(2030, 0, 7, 14)); // EST = UTC-5 in January
  assert.equal(e.end - e.start, H);
});

test('all-day events are flagged and last a day', () => {
  const [e] = parse(cal(ev('UID:a', 'SUMMARY:Holiday', 'DTSTART;VALUE=DATE:20300107', 'DTEND;VALUE=DATE:20300108')));
  assert.equal(e.allDay, true);
  assert.equal(e.end - e.start, DAY);
});

test('DURATION is used when there is no DTEND', () => {
  const [e] = parse(cal(ev('UID:a', 'SUMMARY:Gym', 'DTSTART:20300107T180000Z', 'DURATION:PT1H30M')));
  assert.equal(e.end - e.start, 1.5 * H);
});

test('weekly RRULE with COUNT and EXDATE', () => {
  const out = parse(cal(ev(
    'UID:r', 'SUMMARY:1:1', 'DTSTART:20300107T100000Z', 'DTEND:20300107T103000Z',
    'RRULE:FREQ=WEEKLY;COUNT=4', 'EXDATE:20300114T100000Z',
  )));
  assert.deepEqual(out.map((e) => new Date(e.start).toISOString().slice(0, 10)), ['2030-01-07', '2030-01-21', '2030-01-28']);
});

test('RECURRENCE-ID overrides replace the original occurrence', () => {
  const out = parse(cal(
    ev('UID:r', 'SUMMARY:Sync', 'DTSTART:20300107T100000Z', 'DTEND:20300107T110000Z', 'RRULE:FREQ=DAILY;COUNT=2'),
    ev('UID:r', 'RECURRENCE-ID:20300108T100000Z', 'SUMMARY:Sync (moved)', 'DTSTART:20300108T150000Z', 'DTEND:20300108T160000Z'),
  ));
  const titles = out.sort((a, b) => a.start - b.start).map((e) => [e.title, new Date(e.start).toISOString()]);
  assert.deepEqual(titles, [
    ['Sync', '2030-01-07T10:00:00.000Z'],
    ['Sync (moved)', '2030-01-08T15:00:00.000Z'],
  ]);
});

test('cancelled events and events outside the window are dropped', () => {
  const out = parse(cal(
    ev('UID:c', 'SUMMARY:Cancelled', 'STATUS:CANCELLED', 'DTSTART:20300107T100000Z', 'DTEND:20300107T110000Z'),
    ev('UID:o', 'SUMMARY:Old', 'DTSTART:20200107T100000Z', 'DTEND:20200107T110000Z'),
  ));
  assert.deepEqual(out, []);
});

test('folded lines and escaped text are decoded', () => {
  const [e] = parse(cal(ev('UID:f', 'SUMMARY:Plan Q1\\, Q2 \\; and', '  more', 'DTSTART:20300107T100000Z', 'DTEND:20300107T110000Z')));
  assert.equal(e.title, 'Plan Q1, Q2 ; and more');
});

test('toIcsUtc and icsEscape format values for iCalendar', () => {
  assert.equal(toIcsUtc(Date.UTC(2030, 0, 7, 9, 5, 3)), '20300107T090503Z');
  assert.equal(icsEscape('a,b;c\\d\ne'), 'a\\,b\\;c\\\\d\\ne');
});

test('buildVEvent output round-trips through parseICS', () => {
  const start = Date.UTC(2030, 0, 9, 13);
  const text = buildVEvent('flow-x-1', start, start + H, 'Deep work, part 1; draft');
  const [e] = parse(text);
  assert.equal(e.title, 'Deep work, part 1; draft');
  assert.equal(e.start, start);
  assert.equal(e.end, start + H);
  assert.ok(e.uid.startsWith('flow-x-1'));
});
