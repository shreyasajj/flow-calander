process.env.TZ = 'UTC'; // These examples are written on the UTC clock; the *-zone files cover other zones.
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

// ---- Dates, defaults and malformed input ----

const YEAR_END = Date.UTC(2035, 0, 1);
const starts = (text, from = WIN_START, to = WIN_END) => parseICS(text, from, to).map((e) => e.start);

test('an unknown TZID falls back to server-local time', () => {
  const [e] = parse(cal(ev('UID:a', 'DTSTART;TZID=Mars/Olympus_Mons:20300107T090000', 'DTEND;TZID=Mars/Olympus_Mons:20300107T100000')));
  assert.equal(e.start, Date.UTC(2030, 0, 7, 9)); // tests run with TZ=UTC
});

test('a floating local time (no TZID, no Z) uses server-local time', () => {
  assert.deepEqual(starts(cal(ev('UID:a', 'DTSTART:20300107T090000'))), [Date.UTC(2030, 0, 7, 9)]);
});

test('a local time skipped by a DST jump lands on the shifted wall-clock time', () => {
  // New York springs forward at 02:00 on 10 March 2030; 03:30 local is then EDT (UTC-4).
  const text = cal(ev('UID:a', 'DTSTART;TZID=America/New_York:20300310T033000'));
  assert.deepEqual(starts(text, WIN_START, YEAR_END), [Date.UTC(2030, 2, 10, 7, 30)]);
});

test('times without seconds are accepted', () => {
  assert.deepEqual(starts(cal(ev('UID:a', 'DTSTART:20300107T0900Z'))), [Date.UTC(2030, 0, 7, 9)]);
});

test('events with a missing or unreadable start are skipped', () => {
  const out = parse(cal(
    ev('UID:none', 'SUMMARY:No start'),
    ev('UID:empty', 'DTSTART:'),
    ev('UID:words', 'DTSTART:tomorrow'),
    ev('UID:baddate', 'DTSTART;VALUE=DATE:soon'),
    ev('UID:ok', 'SUMMARY:Fine', 'DTSTART:20300107T090000Z'),
  ));
  assert.deepEqual(out.map((e) => e.title), ['Fine']);
});

test('VALUE=DATE with a date-time value is read as that whole day', () => {
  const [e] = parse(cal(ev('UID:a', 'DTSTART;VALUE=DATE:20300107T120000')));
  assert.equal(e.allDay, true);
  assert.equal(e.start, Date.UTC(2030, 0, 7));
  assert.equal(e.end - e.start, DAY);
});

test('without DTEND or a readable DURATION, timed events last 30 minutes', () => {
  const [plain, badDuration] = parse(cal(
    ev('UID:a', 'DTSTART:20300107T090000Z'),
    ev('UID:b', 'DTSTART:20300108T090000Z', 'DURATION:about an hour'),
  ));
  assert.equal(plain.end - plain.start, 30 * 60 * 1000);
  assert.equal(badDuration.end - badDuration.start, 30 * 60 * 1000);
});

test('events without a title or UID get a placeholder title and a stable id', () => {
  const [e] = parse(cal(ev('DTSTART:20300107T090000Z')));
  assert.equal(e.title, '(untitled)');
  assert.equal(e.uid, `(untitled)-${e.start}:${e.start}`);
});

test('lines without a colon inside an event are ignored', () => {
  const [e] = parse(cal(ev('UID:a', 'SUMMARY:Kept', 'this line is junk', 'DTSTART:20300107T090000Z')));
  assert.equal(e.title, 'Kept');
});

// ---- Recurrence ----

const series = (rrule, dtstart = 'DTSTART:20300107T090000Z', from, to) =>
  starts(cal(ev('UID:r', 'SUMMARY:Series', dtstart, `RRULE:${rrule}`)), from, to);
const at = (m, d, h = 9) => Date.UTC(2030, m - 1, d, h);

test('a daily series stops at a date-time UNTIL', () => {
  assert.deepEqual(series('FREQ=DAILY;UNTIL=20300110T090000Z'), [at(1, 7), at(1, 8), at(1, 9), at(1, 10)]);
});

test('an all-day UNTIL includes that whole day', () => {
  assert.deepEqual(series('FREQ=DAILY;UNTIL=20300110'), [at(1, 7), at(1, 8), at(1, 9), at(1, 10)]);
});

test('an unreadable UNTIL is ignored', () => {
  assert.deepEqual(series('FREQ=DAILY;COUNT=2;UNTIL=someday'), [at(1, 7), at(1, 8)]);
});

test('a weekly BYDAY series lists each chosen weekday from DTSTART on', () => {
  // 9 January 2030 is a Wednesday.
  assert.deepEqual(series('FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=5', 'DTSTART:20300109T090000Z'), [at(1, 9), at(1, 11), at(1, 14), at(1, 16), at(1, 18)]);
});

test('a fortnightly BYDAY series stops at UNTIL', () => {
  // Tuesday 8 January; every other week on Tuesday and Thursday until 1 February.
  assert.deepEqual(
    series('FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH;UNTIL=20300201T000000Z', 'DTSTART:20300108T090000Z'),
    [at(1, 8), at(1, 10), at(1, 22), at(1, 24)],
  );
});

test('BYDAY ordinals are read as plain weekdays and unknown days are ignored', () => {
  assert.deepEqual(series('FREQ=WEEKLY;BYDAY=1MO,XX;COUNT=2'), [at(1, 7), at(1, 14)]);
});

test('an endless weekly BYDAY series stops at the window end', () => {
  assert.equal(series('FREQ=WEEKLY;BYDAY=MO').length, 8); // Mondays 7 Jan – 25 Feb
});

test('a monthly series repeats every INTERVAL months', () => {
  assert.deepEqual(
    series('FREQ=MONTHLY;INTERVAL=2', 'DTSTART:20300115T090000Z', WIN_START, Date.UTC(2030, 11, 31)),
    [at(1, 15), at(3, 15), at(5, 15), at(7, 15), at(9, 15), at(11, 15)],
  );
});

test('a monthly series stops at UNTIL', () => {
  assert.deepEqual(series('FREQ=MONTHLY;UNTIL=20300401T000000Z', 'DTSTART:20300115T090000Z', WIN_START, YEAR_END), [at(1, 15), at(2, 15), at(3, 15)]);
});

test('a yearly series stops at COUNT', () => {
  assert.deepEqual(
    series('FREQ=YEARLY;COUNT=2', 'DTSTART:20290201T090000Z', Date.UTC(2029, 0, 1), YEAR_END),
    [Date.UTC(2029, 1, 1, 9), Date.UTC(2030, 1, 1, 9)],
  );
});

test('an unsupported FREQ keeps only the first occurrence', () => {
  assert.deepEqual(series('FREQ=HOURLY;COUNT=5'), [at(1, 7)]);
});

// ---------- Attendance (Phase 7b, E1): what the owner is not going to ----------

test('TRANSP:TRANSPARENT is read; absent or OPAQUE is not', () => {
  const [free, busy, plain] = parse(cal(
    ev('UID:a', 'SUMMARY:Free', 'TRANSP:TRANSPARENT', 'DTSTART:20300107T090000Z', 'DTEND:20300107T100000Z'),
    ev('UID:b', 'SUMMARY:Busy', 'TRANSP:OPAQUE', 'DTSTART:20300107T110000Z', 'DTEND:20300107T120000Z'),
    ev('UID:c', 'SUMMARY:Plain', 'DTSTART:20300107T130000Z', 'DTEND:20300107T140000Z'),
  ));
  assert.deepEqual([free.transparent, busy.transparent, plain.transparent], [true, false, false]);
  assert.equal(parse(cal(ev('UID:d', 'SUMMARY:x', 'transp:transparent', 'DTSTART:20300107T090000Z')))[0].transparent, true, 'case aside');
});

test('every ATTENDEE line is returned with its PARTSTAT, mailto and case aside', () => {
  const [e] = parse(cal(ev('UID:a', 'SUMMARY:Review', 'DTSTART:20300107T090000Z', 'DTEND:20300107T100000Z',
    'ATTENDEE;CN="Me, Myself";PARTSTAT=declined;ROLE=REQ-PARTICIPANT:MAILTO:Me@Example.COM',
    'ATTENDEE;DELEGATED-FROM="mailto:boss@example.com";PARTSTAT=ACCEPTED:mailto:other@example.com',
    'ATTENDEE:mailto:nobody@example.com',
    'ORGANIZER:mailto:boss@example.com')));
  assert.deepEqual(e.attendees, [
    { address: 'me@example.com', partstat: 'DECLINED' },
    { address: 'other@example.com', partstat: 'ACCEPTED' },
    { address: 'nobody@example.com', partstat: null },
  ]);
  assert.deepEqual(parse(cal(ev('UID:b', 'SUMMARY:x', 'DTSTART:20300107T090000Z')))[0].attendees, [], 'none');
});

test('a declined override of one occurrence marks that occurrence alone', () => {
  const out = parse(cal(
    ev('UID:s', 'SUMMARY:Weekly', 'DTSTART:20300107T090000Z', 'DTEND:20300107T100000Z', 'RRULE:FREQ=WEEKLY;COUNT=3', 'ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.com'),
    ev('UID:s', 'SUMMARY:Weekly', 'RECURRENCE-ID:20300114T090000Z', 'DTSTART:20300114T090000Z', 'DTEND:20300114T100000Z', 'ATTENDEE;PARTSTAT=DECLINED:mailto:me@example.com'),
  ));
  const byStart = Object.fromEntries(out.map((e) => [e.start, e.attendees[0].partstat]));
  assert.deepEqual(byStart, { [Date.UTC(2030, 0, 7, 9)]: 'ACCEPTED', [Date.UTC(2030, 0, 14, 9)]: 'DECLINED', [Date.UTC(2030, 0, 21, 9)]: 'ACCEPTED' });
});

test('X-WR-CALNAME is returned on each occurrence, or null', () => {
  const text = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-CALNAME:Me@Example.com', ...ev('UID:a', 'SUMMARY:x', 'DTSTART:20300107T090000Z'), 'END:VCALENDAR'].join('\r\n');
  assert.equal(parse(text)[0].calname, 'Me@Example.com');
  assert.equal(parse(cal(ev('UID:a', 'SUMMARY:x', 'DTSTART:20300107T090000Z')))[0].calname, null);
});

test('LOCATION is read, unescaped, cleaned and cut at 200 characters; none is null (Phase 12a)', () => {
  const out = parse(cal(
    ev('UID:l1', 'SUMMARY:Dentist', 'LOCATION:Greenway Dental\\, 4 Mill Lane\\nAnytown', 'DTSTART:20300107T100000Z', 'DTEND:20300107T110000Z'),
    ev('UID:l2', 'SUMMARY:Standup', 'DTSTART:20300107T120000Z', 'DTEND:20300107T121500Z'),
    ev('UID:l3', 'SUMMARY:Review', 'LOCATION;LANGUAGE=en:  Harbour Offices\\;', '  Room 2  ', 'DTSTART:20300107T130000Z', 'DTEND:20300107T140000Z'),
    ev('UID:l4', 'SUMMARY:Long', `LOCATION:${'x'.repeat(250)}`, 'DTSTART:20300107T150000Z', 'DTEND:20300107T160000Z'),
    ev('UID:l5', 'SUMMARY:Blank', 'LOCATION:   ', 'DTSTART:20300107T170000Z', 'DTEND:20300107T180000Z'),
    ev('UID:l6', 'SUMMARY:Weekly', 'LOCATION:Riverside Physio', 'RRULE:FREQ=WEEKLY;COUNT=2', 'DTSTART:20300108T090000Z', 'DTEND:20300108T100000Z'),
  ));
  const at = Object.fromEntries(out.map((o) => [o.uid.replace(/:\d+$/, ''), o.location]));
  assert.equal(at.l1, 'Greenway Dental, 4 Mill Lane Anytown');
  assert.equal(at.l2, null);
  assert.equal(at.l3, 'Harbour Offices; Room 2');
  assert.equal(at.l4, 'x'.repeat(200));
  assert.equal(at.l5, null);
  assert.deepEqual(out.filter((o) => o.uid.startsWith('l6')).map((o) => o.location), ['Riverside Physio', 'Riverside Physio']);
});

test('the entry Flow writes for a block holds no LOCATION line (Phase 12a)', () => {
  const text = buildVEvent('flow-t1-1', Date.UTC(2030, 0, 7, 9), Date.UTC(2030, 0, 7, 10), 'Report · Flow');
  assert.ok(!/^LOCATION/m.test(text), text);
});
