// Unit: whom a calendar belongs to, and whether its owner is going (src/attendance.js, pure; Phase 7b
// E1, D32). The owner's address is found from two exact sources, never asked and never guessed by
// frequency; unknown, nothing is treated as declined.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownAddressOf, attendanceOf } from '../../src/attendance.js';

test('the account a CalDAV calendar is signed in to, when it is an address', () => {
  assert.equal(ownAddressOf({ type: 'caldav', username: 'Me@Example.com', url: 'https://dav.example.com/cal/' }), 'me@example.com');
  assert.equal(ownAddressOf({ type: 'caldav', username: ' me@example.com ', url: 'https://dav.example.com/cal/' }), 'me@example.com', 'trimmed');
  assert.equal(ownAddressOf({ type: 'caldav', username: 'me', url: 'https://dav.example.com/cal/' }), null, 'a user name that is not an address');
});

test('the address in a Google calendar link, percent-decoded, when it is a person\'s', () => {
  const google = (who) => ({ type: 'ics', username: null, url: `https://calendar.google.com/calendar/ical/${who}/private-abc123/basic.ics` });
  assert.equal(ownAddressOf(google('me%40example.com')), 'me@example.com');
  assert.equal(ownAddressOf(google('Me.Someone%40gmail.com')), 'me.someone@gmail.com');
  assert.equal(ownAddressOf(google('abcd1234%40group.calendar.google.com')), null, 'a shared calendar');
  assert.equal(ownAddressOf(google('en.usa%23holiday%40group.v.calendar.google.com')), null, 'a public calendar');
  assert.equal(ownAddressOf(google('xyz%40import.calendar.google.com')), null, 'an imported calendar');
  assert.equal(ownAddressOf(google('%E0%A4%A')), null, 'a link that does not decode');
  assert.equal(ownAddressOf({ type: 'ics', url: 'https://example.com/calendar/ical/me%40example.com/basic.ics' }), null, 'only Google\'s links');
});

test('the feed\'s own name, when it is an address, with the same exclusions', () => {
  const feed = { type: 'ics', username: null, url: 'https://example.com/feed.ics' };
  assert.equal(ownAddressOf(feed, { calname: 'Me@Example.com' }), 'me@example.com');
  assert.equal(ownAddressOf(feed, { calname: 'Work' }), null);
  assert.equal(ownAddressOf(feed, { calname: 'team@group.calendar.google.com' }), null);
  assert.equal(ownAddressOf(feed, { calname: 'a b@example.com' }), null, 'not one address');
});

test('the sources in order: the account first, then the link, then the name', () => {
  const both = { type: 'caldav', username: 'login@example.com', url: 'https://calendar.google.com/calendar/ical/link%40example.com/private-x/basic.ics' };
  assert.equal(ownAddressOf(both, { calname: 'name@example.com' }), 'login@example.com');
  assert.equal(ownAddressOf({ ...both, username: 'login' }, { calname: 'name@example.com' }), 'link@example.com');
  assert.equal(ownAddressOf({ type: 'ics', url: 'https://example.com/x.ics' }, { calname: 'name@example.com' }), 'name@example.com');
});

test('no address: nothing is declined', () => {
  assert.equal(ownAddressOf({ type: 'ics', username: null, url: 'https://example.com/x.ics' }), null);
  assert.equal(ownAddressOf({ type: 'ics', url: 'not a url' }, {}), null);
  const declined = { transparent: false, attendees: [{ address: 'me@example.com', partstat: 'DECLINED' }] };
  assert.deepEqual(attendanceOf(declined, null), { transparent: 0, own_partstat: null });
});

test('the owner\'s own answer is read from the attendee with the owner\'s address, and free is read alone', () => {
  const occ = { transparent: false, attendees: [{ address: 'other@example.com', partstat: 'DECLINED' }, { address: 'me@example.com', partstat: 'TENTATIVE' }] };
  assert.deepEqual(attendanceOf(occ, 'me@example.com'), { transparent: 0, own_partstat: 'TENTATIVE' });
  assert.deepEqual(attendanceOf(occ, 'third@example.com'), { transparent: 0, own_partstat: null }, 'not among the attendees');
  assert.deepEqual(attendanceOf({ transparent: true, attendees: [] }, null), { transparent: 1, own_partstat: null });
  assert.deepEqual(attendanceOf({ transparent: false, attendees: [{ address: 'me@example.com', partstat: null }] }, 'me@example.com'), { transparent: 0, own_partstat: null });
  assert.deepEqual(attendanceOf({}, 'me@example.com'), { transparent: 0, own_partstat: null }, 'an occurrence without the fields');
});
