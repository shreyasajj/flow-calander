process.env.TZ = 'UTC';
// Unit: a place, a key and a way, as pure rules (src/places.js; Phase 12a, Task 2). The fixture
// table of made-up locations is the judge of the keys (PL16); generated events judge the way (PL3)
// and the same-place rule (PL9) by the test's own reading of the rule; every new sentence passes the
// word rules of Phase 7 (PL17).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanLocation, placeKey, isPlace, wayOf, waysOf, MAX_LOCATION, SAME_PLACE_GAP_MS, NOT_PLACES,
  learnedWords, useForEveryWords, rememberedWhy, PLACE_LINES,
} from '../../src/places.js';
import { NEVER } from '../../src/nudge-words.js';
import { seeded } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const T0 = Date.UTC(2030, 0, 7, 8);

// PL16: made-up locations and the key each must have. Rows with the same key are one place; any two
// rows with different keys are two places (no fuzzy match, no prefix match).
const KEYS = [
  ['Greenway Dental, 4 Mill Lane, Anytown', 'greenway dental, 4 mill lane, anytown'],
  ['greenway dental, 4 mill lane, anytown', 'greenway dental, 4 mill lane, anytown'],
  ['GREENWAY DENTAL, 4 MILL LANE, ANYTOWN', 'greenway dental, 4 mill lane, anytown'],
  ['  Greenway   Dental,  4 Mill Lane,   Anytown  ', 'greenway dental, 4 mill lane, anytown'],
  ['Greenway Dental, 4 Mill Lane, Anytown.', 'greenway dental, 4 mill lane, anytown'],
  ['"Greenway Dental, 4 Mill Lane, Anytown"', 'greenway dental, 4 mill lane, anytown'],
  ['Greenway Dental,\n4 Mill Lane,\tAnytown', 'greenway dental, 4 mill lane, anytown'],
  ['Greenway Dental', 'greenway dental'],
  ['Greenway Dental.', 'greenway dental'],
  ['greenway dental', 'greenway dental'],
  ['Greenway  Dental', 'greenway dental'],
  ['(Greenway Dental)', 'greenway dental'],
  ['Greenway Dental, 4 Mill Lane', 'greenway dental, 4 mill lane'],
  ['Mill Lane 4', 'mill lane 4'],
  ['Mill Lane 40', 'mill lane 40'],
  ['mill lane 4.', 'mill lane 4'],
  ['4 Mill Lane', '4 mill lane'],
  ['40 Mill Lane', '40 mill lane'],
  ['14 Mill Lane', '14 mill lane'],
  ['4 Mill Lanes', '4 mill lanes'],
  ['Harbour Offices, Room 2', 'harbour offices, room 2'],
  ['Harbour Offices, Room 20', 'harbour offices, room 20'],
  ['harbour offices, room 2', 'harbour offices, room 2'],
  ['Harbour Offices , Room 2', 'harbour offices , room 2'],
  ['Harbour Offices', 'harbour offices'],
  ['Harbour Office', 'harbour office'],
  ['Room 2', 'room 2'],
  ['Room 2!', 'room 2'],
  ['ROOM 2', 'room 2'],
  ['Room 12', 'room 12'],
  ['Riverside Physio, Unit 3, Elm Park', 'riverside physio, unit 3, elm park'],
  ['Riverside Physio Unit 3 Elm Park', 'riverside physio unit 3 elm park'],
  ['Riverside Physio, Unit 3, Elm Park...', 'riverside physio, unit 3, elm park'],
  ['Riverside Physio, Unit 3, Elm Park?', 'riverside physio, unit 3, elm park'],
  ['Café Lumen', 'café lumen'],
  ['CAFÉ LUMEN', 'café lumen'],
  ['Café Lumen', 'café lumen'],
  ['Cafe Lumen', 'cafe lumen'],
  ['Ｃａｆé Ｌｕｍｅｎ', 'café lumen'],
  ['The Old Library, 12 Bridge Street', 'the old library, 12 bridge street'],
  ['the old library, 12 bridge street', 'the old library, 12 bridge street'],
  ['Old Library, 12 Bridge Street', 'old library, 12 bridge street'],
  ['The Old Library, 12 Bridge St', 'the old library, 12 bridge st'],
  ['The Old Library, 12 Bridge St.', 'the old library, 12 bridge st'],
  ['Northgate Clinic – Floor 2', 'northgate clinic – floor 2'],
  ['Northgate Clinic - Floor 2', 'northgate clinic - floor 2'],
  ['Northgate Clinic – Floor 2 –', 'northgate clinic – floor 2'],
  ['Hillcrest School Hall', 'hillcrest school hall'],
  ['Hillcrest School Hall ', 'hillcrest school hall'],
  ['\tHillcrest School Hall', 'hillcrest school hall'],
  ['Hillcrest School', 'hillcrest school'],
  ['Unit 7, Quarry Road Industrial Estate', 'unit 7, quarry road industrial estate'],
  ['Unit 70, Quarry Road Industrial Estate', 'unit 70, quarry road industrial estate'],
  ['Platform 9, Anytown Station', 'platform 9, anytown station'],
  ['Anytown Station', 'anytown station'],
  ['Maple Court Surgery (Dr Lee)', 'maple court surgery (dr lee'],
  ['Maple Court Surgery', 'maple court surgery'],
  ['Ἀθῆναι Square', 'ἀθῆναι square'],
  ['Ἀθῆναι Square.', 'ἀθῆναι square'],
  ['Kiosk İ', 'kiosk i̇'],
];

test('the fixture table: sixty made-up locations and their keys, equal exactly where the table says (PL16)', () => {
  assert.equal(KEYS.length, 60);
  for (const [text, key] of KEYS) assert.equal(placeKey(text), key, JSON.stringify(text));
  for (const [a, ka] of KEYS) {
    for (const [b, kb] of KEYS) assert.equal(placeKey(a) === placeKey(b), ka === kb, `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
  }
  // No prefix match: "Mill Lane 4" is not "Mill Lane 40", nor "Room 2" "Room 20".
  assert.notEqual(placeKey('Mill Lane 4'), placeKey('Mill Lane 40'));
  assert.notEqual(placeKey('Harbour Offices, Room 2'), placeKey('Harbour Offices, Room 20'));
});

test('a URL, an online word and "home" are not places: the table', () => {
  const not = [
    null, undefined, '', '   ', '\n\t', 42, '…', '.', ...NOT_PLACES, 'Zoom', 'ZOOM.', ' zoom ', 'Microsoft Teams Meeting', 'Google Meet', 'Home', 'HOME', 'home.', 'TBD', 'tba',
    'https://meet.example/abc', 'http://calls.example.org/room/7', 'HTTPS://EXAMPLE.TEST', 'zoommtg://zoom.example/join?x=1', 'www.example.test/room', 'WWW.Example.Test',
    'Video call', 'Phone', 'Remote', 'Online', 'Webex', 'Meet', 'Call', 'Teams',
  ];
  for (const text of not) assert.equal(isPlace(text), false, JSON.stringify(text));
  const are = ['Greenway Dental, 4 Mill Lane, Anytown', 'Room 2', '4 Mill Lane', '40 Mill Lane', 'Harbour Offices, Room 2', 'Home Farm Shop', 'Zoom Studio, 3 Dock Road',
    'Phone repair kiosk', 'Meeting room B', 'example.test office', 'Café Lumen'];
  for (const text of are) assert.equal(isPlace(text), true, JSON.stringify(text));
});

test('a location is kept cleaned: control characters and runs of spaces as one space, trimmed, at most 200 characters; none is null', () => {
  assert.equal(cleanLocation(null), null);
  assert.equal(cleanLocation(undefined), null);
  assert.equal(cleanLocation(7), null);
  assert.equal(cleanLocation(''), null);
  assert.equal(cleanLocation(' \n\t\u0000 '), null);
  assert.equal(cleanLocation('  Greenway\u0007Dental,\r\n4 Mill  Lane  '), 'Greenway Dental, 4 Mill Lane');
  assert.equal(cleanLocation('Harbour Offices, Room 2'), 'Harbour Offices, Room 2');
  const long = 'abcd '.repeat(50);
  assert.equal(cleanLocation(long).length, MAX_LOCATION - 1); // cut at 200, the space it ends on trimmed
  assert.equal(cleanLocation('x'.repeat(250)), 'x'.repeat(MAX_LOCATION));
  // Whole code points: a character outside the basic plane is not split.
  const astral = `${'𝔸'.repeat(MAX_LOCATION + 5)}`;
  assert.equal([...cleanLocation(astral)].length, MAX_LOCATION);
  assert.equal(cleanLocation(astral), '𝔸'.repeat(MAX_LOCATION));
});

const ROWS = new Map([
  ['greenway dental', { key: 'greenway dental', label: 'Greenway Dental', before_minutes: 40, after_minutes: 30 }],
  ['harbour offices, room 2', { key: 'harbour offices, room 2', label: 'Harbour Offices, Room 2', before_minutes: 25, after_minutes: 0 }],
]);
const ev = (fields) => ({ id: 'e', start_ts: T0, end_ts: T0 + H, travel_before_minutes: 0, travel_after_minutes: 0, travel_set: 0, location: null, ...fields });

test('wayOf: stated wins; a place when not stated; nothing when unknown, and it says so (PL3)', () => {
  assert.deepEqual(wayOf(ev({ location: 'Greenway Dental', travel_set: 1, travel_before_minutes: 60, travel_after_minutes: 10 }), ROWS),
    { before_minutes: 60, after_minutes: 10, from: 'own', key: 'greenway dental', label: 'Greenway Dental', known: true });
  // Stated as none: 0 and 0 is the owner's word, the place's 40 is not used.
  assert.deepEqual(wayOf(ev({ location: 'GREENWAY DENTAL.', travel_set: 1 }), ROWS),
    { before_minutes: 0, after_minutes: 0, from: null, key: 'greenway dental', label: 'Greenway Dental', known: true });
  assert.deepEqual(wayOf(ev({ location: 'greenway  dental' }), ROWS),
    { before_minutes: 40, after_minutes: 30, from: 'place', key: 'greenway dental', label: 'Greenway Dental', known: true });
  assert.deepEqual(wayOf(ev({ location: 'Riverside Physio' }), ROWS),
    { before_minutes: 0, after_minutes: 0, from: null, key: 'riverside physio', label: null, known: false });
  // Not a place: its own columns, known (there is nothing to ask).
  assert.deepEqual(wayOf(ev({ location: 'Zoom', travel_before_minutes: 5 }), ROWS),
    { before_minutes: 5, after_minutes: 0, from: 'own', key: null, label: null, known: true });
});

test('PL16 in the way: a remembered number goes to its own key only, never to a key it begins', () => {
  for (const text of ['Harbour Offices, Room 20', 'Greenway Dental Annex', 'Harbour Offices, Room 2B']) {
    assert.deepEqual(wayOf(ev({ location: text }), ROWS), { before_minutes: 0, after_minutes: 0, from: null, key: placeKey(text), label: null, known: false }, text);
  }
  assert.equal(wayOf(ev({ location: 'harbour offices, room 2.' }), ROWS).before_minutes, 25);
});

test('an event with no location is as before: its own columns, whatever is remembered', () => {
  assert.deepEqual(wayOf(ev({}), ROWS), { before_minutes: 0, after_minutes: 0, from: null, key: null, label: null, known: true });
  assert.deepEqual(wayOf(ev({ travel_before_minutes: 15, travel_after_minutes: 20 }), ROWS),
    { before_minutes: 15, after_minutes: 20, from: 'own', key: null, label: null, known: true });
  // An older row with no location or travel_set key at all.
  assert.deepEqual(wayOf({ id: 'x', start_ts: T0, end_ts: T0 + H, travel_before_minutes: 10, travel_after_minutes: 0 }, ROWS),
    { before_minutes: 10, after_minutes: 0, from: 'own', key: null, label: null, known: true });
});

const LOCATIONS = ['Greenway Dental', 'greenway dental.', 'Harbour Offices, Room 2', 'Riverside Physio', 'Zoom', null, 'https://meet.example/x', 'Home'];

/** A generated day of events: random places, stated and not, gaps of −30 to 120 minutes between neighbours. */
function generated(rnd) {
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const out = [];
  let at = T0;
  for (let i = int(3, 12); i > 0; i--) {
    const stated = rnd() < 0.3;
    const start = at;
    const end = start + int(1, 8) * 15 * MIN;
    // Half the time at the place of the event before (a morning at one office), else anywhere.
    const location = out.length && rnd() < 0.5 ? out.at(-1).location : LOCATIONS[int(0, LOCATIONS.length - 1)];
    out.push(ev({ id: `e${out.length}`, start_ts: start, end_ts: end, location, travel_set: stated ? 1 : 0,
      travel_before_minutes: stated || rnd() < 0.1 ? int(0, 6) * 10 : 0, travel_after_minutes: stated || rnd() < 0.1 ? int(0, 6) * 10 : 0 }));
    at = end + int(-2, 8) * 15 * MIN;
  }
  // In any order: the rule reads events by start.
  return out.sort(() => rnd() - 0.5);
}

/** The test's own reading of the rule: the key of a remembered way, or null. */
const ownNumbers = (e) => e.travel_set || e.travel_before_minutes > 0 || e.travel_after_minutes > 0;
const rememberedKey = (e) => {
  if (ownNumbers(e) || !e.location) return null;
  const k = e.location.toLowerCase().replace(/\.$/, '').replace(/\s+/g, ' ');
  return ROWS.has(k) ? k : null;
};

test('PL3 and PL9 over 300 generated days: a stated way is never changed; two remembered ways at one place back to back have no way between them', () => {
  let pairs = 0;
  let stated = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(1200 + seed);
    const events = generated(rnd);
    const ways = waysOf(events, ROWS);
    assert.equal(ways.size, events.length);
    for (const e of events) {
      const way = ways.get(e.id);
      const k = rememberedKey(e);
      if (ownNumbers(e)) {
        stated += 1;
        assert.deepEqual([way.before_minutes, way.after_minutes], [e.travel_before_minutes, e.travel_after_minutes], `seed ${seed} ${e.id}: stated`);
        continue;
      }
      if (k === null) {
        // Not remembered: what it would be alone.
        assert.deepEqual(way, wayOf(e, ROWS), `seed ${seed} ${e.id}`);
        continue;
      }
      const row = ROWS.get(k);
      const sharesBefore = events.some((a) => a.id !== e.id && rememberedKey(a) === k && e.start_ts - a.end_ts >= 0 && e.start_ts - a.end_ts <= SAME_PLACE_GAP_MS);
      const sharesAfter = events.some((b) => b.id !== e.id && rememberedKey(b) === k && b.start_ts - e.end_ts >= 0 && b.start_ts - e.end_ts <= SAME_PLACE_GAP_MS);
      if (sharesBefore || sharesAfter) pairs += 1;
      assert.equal(way.from, 'place', `seed ${seed} ${e.id}`);
      assert.equal(way.before_minutes, sharesBefore ? 0 : row.before_minutes, `seed ${seed} ${e.id}: the way there`);
      assert.equal(way.after_minutes, sharesAfter ? 0 : row.after_minutes, `seed ${seed} ${e.id}: the way back`);
    }
  }
  if (process.env.PLACES_SEEN) console.log({ pairs, stated });
  assert.ok(pairs >= 100, `${pairs} events of a same-place pair`);
  assert.ok(stated >= 300, `${stated} stated events`);
});

test('PL9: the first way there and the last way back stay; at 60 minutes they are shared, at 61 not; stated pairs keep theirs', () => {
  const at = (id, startMin, endMin, fields = {}) => ev({ id, start_ts: T0 + startMin * MIN, end_ts: T0 + endMin * MIN, location: 'Greenway Dental', ...fields });
  const shared = waysOf([at('a', 0, 60), at('b', 120, 180), at('c', 300, 360)], ROWS);
  assert.deepEqual([...shared.values()].map((w) => [w.before_minutes, w.after_minutes]), [[40, 0], [0, 30], [40, 30]]);
  const apart = waysOf([at('a', 0, 60), at('b', 121, 180)], ROWS);
  assert.deepEqual([...apart.values()].map((w) => [w.before_minutes, w.after_minutes]), [[40, 30], [40, 30]]);
  // Overlapping (the second starts before the first ends): not back to back.
  const overlap = waysOf([at('a', 0, 60), at('b', 30, 90)], ROWS);
  assert.deepEqual([...overlap.values()].map((w) => [w.before_minutes, w.after_minutes]), [[40, 30], [40, 30]]);
  // Back to back at once (0 minutes apart).
  const touching = waysOf([at('b', 60, 90), at('a', 0, 60)], ROWS);
  assert.deepEqual([touching.get('a'), touching.get('b')].map((w) => [w.before_minutes, w.after_minutes]), [[40, 0], [0, 30]]);
  // Stated: the owner's numbers, both of them.
  const stated = waysOf([at('a', 0, 60, { travel_set: 1, travel_before_minutes: 40, travel_after_minutes: 30 }), at('b', 90, 120, { travel_set: 1, travel_before_minutes: 40, travel_after_minutes: 30 })], ROWS);
  assert.deepEqual([...stated.values()].map((w) => [w.before_minutes, w.after_minutes]), [[40, 30], [40, 30]]);
  // One stated beside one remembered: each keeps its own.
  const mixed = waysOf([at('a', 0, 60, { travel_set: 1, travel_before_minutes: 50, travel_after_minutes: 20 }), at('b', 90, 120)], ROWS);
  assert.deepEqual([...mixed.values()].map((w) => [w.before_minutes, w.after_minutes]), [[50, 20], [40, 30]]);
  // Two places: no sharing across them.
  const two = waysOf([at('a', 0, 60), at('b', 90, 120, { location: 'Harbour Offices, Room 2' })], ROWS);
  assert.deepEqual([...two.values()].map((w) => [w.before_minutes, w.after_minutes]), [[40, 30], [25, 0]]);
});

test('waysOf with no place is the stored columns (PL1, the pure half)', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const events = generated(seeded(4400 + seed));
    const ways = waysOf(events, new Map());
    for (const e of events) {
      assert.deepEqual([ways.get(e.id).before_minutes, ways.get(e.id).after_minutes], [e.travel_before_minutes, e.travel_after_minutes], `seed ${seed} ${e.id}`);
    }
  }
});

/** The sentences of a way with no way there, with only a way back, and an offer whose way back differs. */
const wordCases = () => [
  learnedWords({ label: 'Greenway Dental', before_minutes: 0, after_minutes: 0 }, 0),
  learnedWords({ label: 'Greenway Dental', before_minutes: 0, after_minutes: 30 }, 1),
  useForEveryWords({ travel_before_minutes: 40, travel_after_minutes: 20 }, { label: 'Greenway Dental', after_minutes: 30 }),
];

test('words for 0 and 0, for 0 there and 30 back, and an offer of 40 and 20 against 40 and 30 say what was given', () => {
  assert.deepEqual(wordCases(), [
    'Flow will allow no travel time for ‘Greenway Dental’ from now on.',
    'Flow will allow 30 minutes to get back from ‘Greenway Dental’ from now on. One other event now has it.',
    'Use 40 minutes there and 20 back for every event at ‘Greenway Dental’',
  ]);
});

test('every sentence of Phase 12a passes the word rules, and only the page names a place (PL17)', () => {
  const page = [
    learnedWords({ label: 'Greenway Dental', before_minutes: 40 }, 0),
    learnedWords({ label: 'Greenway Dental', before_minutes: 40 }, 1),
    learnedWords({ label: 'Greenway Dental', before_minutes: 40 }, 2),
    useForEveryWords({ travel_before_minutes: 45, travel_after_minutes: 30 }, { label: 'Greenway Dental', after_minutes: 30 }),
  ];
  assert.deepEqual(page, [
    'Flow will allow 40 minutes to get to ‘Greenway Dental’ from now on.',
    'Flow will allow 40 minutes to get to ‘Greenway Dental’ from now on. One other event now has it.',
    'Flow will allow 40 minutes to get to ‘Greenway Dental’ from now on. 2 other events now have it.',
    'Use 45 minutes for every event at ‘Greenway Dental’',
  ]);
  assert.equal(learnedWords({ label: 'Greenway Dental', before_minutes: 1 }, 0), 'Flow will allow 1 minute to get to ‘Greenway Dental’ from now on.');
  page.push(...wordCases());
  const placeless = [rememberedWhy(40), ...Object.values(PLACE_LINES)];
  assert.deepEqual(placeless, [
    'The way there is 40 minutes, as you gave it the last time for this place.',
    'A remembered way there changed', 'Cleared a remembered way there', 'Cleared every remembered way there', 'Cleared every remembered way there and where events are',
  ]);
  for (const s of [...page, ...placeless]) {
    for (const word of NEVER) assert.ok(!new RegExp(`\\b${word}\\b`, 'i').test(s), `${s}: ${word}`);
  }
  for (const s of placeless) assert.ok(!/Greenway|‘/.test(s), s);
});
