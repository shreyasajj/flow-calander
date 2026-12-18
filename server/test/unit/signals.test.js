process.env.TZ = 'UTC'; // These examples are written on the UTC clock; SG14's table sets its own zones below.
// Unit: the five keys and the rules that read them (src/signals.js, pure; Phase 12b B1): storing an
// entry (one test per row of the plan's table), what a request may hold, what is evidence and what is
// not, two devices, the order of a batch (SG7), the words (SG12) and the clock's edges (SG14).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KEYS, KEY_ORDER, validate, store, isFresh, evidenceOf, startFrom, wakeRange, wakingOf, saidOf, startedWords,
  SIGNAL_TTL_MS, KEPT_AFTER_MS, AGREE_MS, AHEAD_MS, WAKE_BEFORE_MS, WAKE_AFTER_MS, MAX_SIGNALS,
} from '../../src/signals.js';
import { NEVER, LIMITS } from '../../src/nudge-words.js';
import { seeded } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
/** Monday 7 January 2030, 7:30 AM UTC. */
const NOW = Date.UTC(2030, 0, 7, 7, 30);
const SRC = 'token:t1';
const row = (key, value, fields = {}) => ({ key, value, since: NOW - H, observed_at: NOW - H, received_at: NOW - H, expires_at: NOW - H + SIGNAL_TTL_MS, source: SRC, changed: 0, doubted: 0, ...fields });
/** A change to `value` at `since` (fresh, believed). */
const changed = (key, value, since) => row(key, value, { since, observed_at: since, received_at: since, expires_at: since + SIGNAL_TTL_MS, changed: 1 });

test('the constants are the plan\'s', () => {
  assert.deepEqual([SIGNAL_TTL_MS, KEPT_AFTER_MS, AGREE_MS, AHEAD_MS, WAKE_BEFORE_MS, WAKE_AFTER_MS, MAX_SIGNALS], [12 * H, 7 * 24 * H, 20 * MIN, 2 * MIN, 90 * MIN, 6 * H, 20]);
  assert.deepEqual(KEY_ORDER, ['presence.home', 'bed.occupied', 'phone.charging', 'phone.active', 'computer.active']);
  assert.deepEqual(Object.fromEntries(KEY_ORDER.map((k) => [k, [KEYS[k].values, KEYS[k].up, KEYS[k].device]])), {
    'presence.home': [['home', 'away'], null, null],
    'bed.occupied': [['on', 'off'], 'off', 'bed'],
    'phone.charging': [['on', 'off'], 'off', 'phone'],
    'phone.active': [['on', 'off'], 'on', 'phone'],
    'computer.active': [['on', 'off'], 'on', 'computer'],
  });
});

// ---------- storing one entry: one test per row of the table ----------

test('an observed_at more than two minutes after now: nothing, ignored', () => {
  const r = row('bed.occupied', 'on');
  assert.deepEqual(store(r, { key: 'bed.occupied', value: 'off', observed_at: NOW + AHEAD_MS + 1 }, NOW, SRC), { row: r, outcome: 'ignored' });
  assert.deepEqual(store(null, { key: 'bed.occupied', value: 'off', observed_at: NOW + AHEAD_MS + 1 }, NOW, SRC), { row: null, outcome: 'ignored' });
  // Two minutes ahead exactly is a sender's clock running a little fast: taken.
  assert.equal(store(null, { key: 'bed.occupied', value: 'off', observed_at: NOW + AHEAD_MS }, NOW, SRC).outcome, 'accepted');
});

test('a row exists and the entry is not newer: nothing (a replay, or out of order), ignored', () => {
  const r = row('bed.occupied', 'on');
  for (const observed of [r.observed_at, r.observed_at - 1]) {
    for (const value of ['on', 'off']) assert.deepEqual(store(r, { key: 'bed.occupied', value, observed_at: observed }, NOW, SRC), { row: r, outcome: 'ignored' });
  }
});

test('no row: inserted, since = observed_at, a first reading (changed 0), believed (doubted 0), accepted', () => {
  assert.deepEqual(store(null, { key: 'computer.active', value: 'on', observed_at: NOW - 5 * MIN }, NOW, SRC), {
    row: { key: 'computer.active', value: 'on', since: NOW - 5 * MIN, observed_at: NOW - 5 * MIN, received_at: NOW, expires_at: NOW - 5 * MIN + SIGNAL_TTL_MS, source: SRC, changed: 0, doubted: 0 },
    outcome: 'accepted',
  });
  // observed_at defaults to now.
  assert.equal(store(null, { key: 'computer.active', value: 'on' }, NOW, SRC).row.since, NOW);
});

test('a row with the same value: a refresh; since, changed and doubted are kept; accepted', () => {
  const r = row('presence.home', 'away', { changed: 1, doubted: 1 });
  const { row: next, outcome } = store(r, { key: 'presence.home', value: 'away', observed_at: NOW - MIN }, NOW, 'token:t2');
  assert.equal(outcome, 'accepted');
  assert.deepEqual(next, { ...r, observed_at: NOW - MIN, received_at: NOW, expires_at: NOW - MIN + SIGNAL_TTL_MS, source: 'token:t2' });
});

test('a row with the other value: a change; since = observed_at, changed 1, doubted lifted; accepted', () => {
  const r = row('presence.home', 'away', { doubted: 1 });
  const { row: next, outcome } = store(r, { key: 'presence.home', value: 'home', observed_at: NOW - MIN }, NOW, SRC);
  assert.equal(outcome, 'accepted');
  assert.deepEqual(next, { ...r, value: 'home', since: NOW - MIN, observed_at: NOW - MIN, received_at: NOW, expires_at: NOW - MIN + SIGNAL_TTL_MS, changed: 1, doubted: 0 });
});

test('fresh: before its expiry and not doubted', () => {
  const r = row('presence.home', 'away');
  assert.equal(isFresh(r, r.expires_at - 1), true);
  assert.equal(isFresh(r, r.expires_at), false);
  assert.equal(isFresh({ ...r, doubted: 1 }, NOW), false);
});

// ---------- what a request may hold ----------

const OK = { key: 'bed.occupied', value: 'off' };
const BODIES = [
  [null, { body: 'invalid' }],
  [[], { body: 'invalid' }],
  ['bed', { body: 'invalid' }],
  [{}, { signals: 'out of range' }],
  [{ signals: [] }, { signals: 'out of range' }],
  [{ signals: 'bed' }, { signals: 'out of range' }],
  [{ signals: Array.from({ length: 21 }, () => OK) }, { signals: 'out of range' }],
  [{ signals: [OK], extra: 1 }, { extra: 'unknown' }],
  [{ signals: [OK], dry: 'yes' }, { dry: 'invalid' }],
  [{ signals: [OK], dry: 1 }, { dry: 'invalid' }],
  [{ signals: [null] }, { 'signals.0': 'invalid' }],
  [{ signals: ['bed'] }, { 'signals.0': 'invalid' }],
  [{ signals: [{ ...OK, ttl_seconds: 60 }] }, { 'signals.0.ttl_seconds': 'unknown' }],
  [{ signals: [{ key: 'motion.home', value: 'on' }] }, { 'signals.0.key': 'unknown' }],
  [{ signals: [{ key: 'toString', value: 'on' }] }, { 'signals.0.key': 'unknown' }],
  [{ signals: [{ value: 'on' }] }, { 'signals.0.key': 'unknown' }],
  [{ signals: [{ key: 'bed.occupied', value: 'home' }] }, { 'signals.0.value': 'invalid' }],
  [{ signals: [{ key: 'presence.home', value: 'on' }] }, { 'signals.0.value': 'invalid' }],
  [{ signals: [{ key: 'bed.occupied' }] }, { 'signals.0.value': 'invalid' }],
  [{ signals: [OK, { key: 'bed.occupied', value: 'on' }] }, { 'signals.1.key': 'duplicate' }],
  [{ signals: [{ ...OK, observed_at: 1.5e12 + 0.5 }] }, { 'signals.0.observed_at': 'invalid' }],
  [{ signals: [{ ...OK, observed_at: '1893916800000' }] }, { 'signals.0.observed_at': 'invalid' }],
  [{ signals: [{ ...OK, observed_at: null }] }, { 'signals.0.observed_at': 'invalid' }],
  [{ signals: [{ ...OK, observed_at: 1893916800 }] }, { 'signals.0.observed_at': 'milliseconds expected' }],
  [{ signals: [{ ...OK, observed_at: -1 }] }, { 'signals.0.observed_at': 'milliseconds expected' }],
  // Every bad field is named at once.
  [{ signals: [{ key: 'motion.home', value: 'x', observed_at: 5, room: 'hall' }, OK, OK], dry: 0, ttl_seconds: 5 },
    { ttl_seconds: 'unknown', dry: 'invalid', 'signals.0.room': 'unknown', 'signals.0.key': 'unknown', 'signals.0.observed_at': 'milliseconds expected', 'signals.2.key': 'duplicate' }],
];

test('validate: every refusal of the route, each naming every bad field', () => {
  for (const [body, fields] of BODIES) assert.deepEqual(validate(body), { fields }, JSON.stringify(body));
});

test('validate: what is accepted comes back in key order, without anything else, with dry', () => {
  const all = KEY_ORDER.map((key) => ({ key, value: KEYS[key].values[1], observed_at: NOW }));
  assert.deepEqual(validate({ signals: [...all].reverse() }), { entries: all, dry: false });
  assert.deepEqual(validate({ signals: [OK], dry: true }), { entries: [OK], dry: true });
  assert.deepEqual(validate({ signals: [OK], dry: false }), { entries: [OK], dry: false });
  assert.deepEqual(validate({ signals: [{ ...OK, observed_at: 1e12 }] }).entries, [{ ...OK, observed_at: 1e12 }]);
  // Twenty entries is the most (each key at most once: the twenty-first is refused by count, not by key).
  assert.ok(validate({ signals: Array.from({ length: 20 }, (_, i) => ({ key: KEY_ORDER[i % 5], value: 'on' })) }).fields['signals.5.key'] === 'duplicate');
});

// ---------- what is evidence ----------

test('a first reading, a refresh and a change older than twenty minutes are never evidence', () => {
  const at = NOW - 5 * MIN;
  assert.deepEqual(evidenceOf([row('bed.occupied', 'off', { since: at, observed_at: at, changed: 0 })], NOW), [], 'a first reading');
  // A refresh: the value held since long ago, heard again just now.
  assert.deepEqual(evidenceOf([row('bed.occupied', 'off', { since: NOW - 3 * H, observed_at: at, expires_at: at + SIGNAL_TTL_MS, changed: 1 })], NOW), [], 'a refresh');
  assert.deepEqual(evidenceOf([changed('bed.occupied', 'off', NOW - AGREE_MS - 1)], NOW), [], 'older than twenty minutes');
  assert.deepEqual(evidenceOf([changed('bed.occupied', 'off', NOW - AGREE_MS)], NOW), [{ key: 'bed.occupied', device: 'bed', since: NOW - AGREE_MS }]);
  // Nor a change to the value that is not "up", a doubted one, a stale one, presence, or one too far ahead.
  assert.deepEqual(evidenceOf([changed('bed.occupied', 'on', at)], NOW), []);
  assert.deepEqual(evidenceOf([{ ...changed('bed.occupied', 'off', at), doubted: 1 }], NOW), []);
  assert.deepEqual(evidenceOf([{ ...changed('bed.occupied', 'off', at), expires_at: NOW }], NOW), []);
  assert.deepEqual(evidenceOf([changed('presence.home', 'home', at)], NOW), []);
  assert.deepEqual(evidenceOf([changed('computer.active', 'on', NOW + AHEAD_MS + 1)], NOW), []);
  assert.deepEqual(evidenceOf([changed('computer.active', 'on', NOW + AHEAD_MS)], NOW).length, 1);
  assert.deepEqual(evidenceOf([changed('toString', 'on', at)], NOW), []);
});

test('two keys of one device are one', () => {
  const rows = [changed('phone.charging', 'off', NOW - 3 * MIN), changed('phone.active', 'on', NOW - 2 * MIN)];
  assert.equal(evidenceOf(rows, NOW).length, 2);
  assert.equal(startFrom(rows, NOW), null);
  // With the bed as well: a start, of the bed and the phone.
  assert.deepEqual(startFrom([...rows, changed('bed.occupied', 'off', NOW - 10 * MIN)], NOW), { at: NOW - 3 * MIN, keys: ['bed.occupied', 'phone.charging'] });
});

test('two devices twenty-one minutes apart are not two', () => {
  assert.equal(startFrom([changed('bed.occupied', 'off', NOW - 21 * MIN), changed('computer.active', 'on', NOW)], NOW), null);
  assert.deepEqual(startFrom([changed('bed.occupied', 'off', NOW - 20 * MIN), changed('computer.active', 'on', NOW)], NOW), { at: NOW, keys: ['bed.occupied', 'computer.active'] });
});

test('at is the later, and never ahead of now', () => {
  assert.deepEqual(startFrom([changed('computer.active', 'on', NOW - 4 * MIN), changed('bed.occupied', 'off', NOW - 12 * MIN)], NOW), { at: NOW - 4 * MIN, keys: ['bed.occupied', 'computer.active'] });
  assert.deepEqual(startFrom([changed('computer.active', 'on', NOW + MIN), changed('bed.occupied', 'off', NOW - 2 * MIN)], NOW), { at: NOW, keys: ['bed.occupied', 'computer.active'] });
  // Of three devices, the pair that agreed first.
  assert.deepEqual(startFrom([changed('computer.active', 'on', NOW - MIN), changed('bed.occupied', 'off', NOW - 19 * MIN), changed('phone.active', 'on', NOW - 15 * MIN)], NOW),
    { at: NOW - 15 * MIN, keys: ['bed.occupied', 'phone.active'] });
});

// ---------- SG7: the order of a batch ----------

/** A request's entries applied as the store applies them: validated (key order), then one by one. */
const apply = (rows, body, now) => {
  const { entries } = validate(body);
  const next = new Map(rows.map((r) => [r.key, r]));
  for (const e of entries) next.set(e.key, store(next.get(e.key) ?? null, e, now, SRC).row);
  return [...next.values()].filter(Boolean).sort((a, b) => (a.key < b.key ? -1 : 1));
};

test('SG7: every permutation of a batch leaves the same rows; a request sent twice leaves the rows of once (300 seeds)', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const r = seeded(seed);
    const pick = (xs) => xs[Math.floor(r() * xs.length)];
    const keys = KEY_ORDER.filter(() => r() < 0.7);
    if (!keys.length) continue;
    const before = KEY_ORDER.filter(() => r() < 0.5).map((key) => row(key, pick(KEYS[key].values), { since: NOW - Math.floor(r() * 5) * H, observed_at: NOW - Math.floor(r() * 3) * H }));
    const entries = keys.map((key) => ({ key, value: pick(KEYS[key].values), ...(r() < 0.7 ? { observed_at: NOW - Math.floor(r() * 4) * H + Math.floor(r() * 4) * MIN } : {}) }));
    const once = apply(before, { signals: entries }, NOW);
    const shuffled = [...entries].sort(() => r() - 0.5);
    assert.deepEqual(apply(before, { signals: shuffled }, NOW), once, `seed ${seed}`);
    // The same request again a minute later (its readings carry the moment they were taken, as the
    // documented rest_command sends them, none ahead of the clock): every entry is a replay and
    // nothing moves. (A reading ahead of the clock is ignored and may be taken later: not a replay.)
    const sent = entries.map((e) => ({ ...e, observed_at: Math.min(e.observed_at ?? NOW, NOW) }));
    const first = apply(before, { signals: sent }, NOW);
    assert.deepEqual(apply(first, { signals: [...sent].reverse() }, NOW + MIN), first, `seed ${seed}: sent twice`);
  }
});

// ---------- SG12: the words ----------

const NEVER_RE = new RegExp(`\\b(?:${NEVER.join('|')})\\b`, 'i');

test('SG12: what each reading says is its key\'s and value\'s; another day names the day; no word of NEVER', () => {
  const at = Date.UTC(2030, 0, 7, 7, 40);
  const said = Object.fromEntries(KEY_ORDER.flatMap((key) => KEYS[key].values.map((value) => [`${key}=${value}`, saidOf(row(key, value, { since: at }), NOW + H)])));
  assert.deepEqual(said, {
    'presence.home=home': 'Home since 7:40 AM', 'presence.home=away': 'Away since 7:40 AM',
    'bed.occupied=on': 'In bed since 7:40 AM', 'bed.occupied=off': 'Out of bed since 7:40 AM',
    'phone.charging=on': 'Phone charging since 7:40 AM', 'phone.charging=off': 'Phone off its charger since 7:40 AM',
    'phone.active=on': 'Phone in use since 7:40 AM', 'phone.active=off': 'Phone not in use since 7:40 AM',
    'computer.active=on': 'Computer in use since 7:40 AM', 'computer.active=off': 'Computer not in use since 7:40 AM',
  });
  // Since the evening before (a Sunday): its day is named.
  assert.equal(saidOf(row('presence.home', 'home', { since: Date.UTC(2030, 0, 6, 18, 40) }), NOW), 'Home since Sun 6:40 PM');
  assert.equal(startedWords(Date.UTC(2030, 0, 7, 7, 42)), 'Day started at 7:42 AM, from two signals');
  for (const text of [...Object.values(said), startedWords(NOW)]) {
    assert.ok(!NEVER_RE.test(text), text);
    assert.ok(text.length <= LIMITS.detail, text);
  }
});

// ---------- SG14: the clock's edges ----------

test('the waking hours: from ninety minutes before the night ends to six hours after', () => {
  assert.deepEqual(wakeRange(NOW), { from: NOW - 90 * MIN, to: NOW + 6 * H });
});

/** A time on New York's clock, written as UTC: `offset` is 5 in winter, 4 in summer. */
const ny = (y, mo, d, h, mi, offset) => Date.UTC(y, mo - 1, d, h + offset, mi);
const SLEEP = { bedtime: 23 * 60, minutes: 480 };
// [what, at, rollover minute, sleep, the owner-day, the end of the night that began the date before]: every expected
// moment is written out on the clock, not computed by the code under test.
const EDGES = [
  ['a plain morning', ny(2030, 1, 8, 7, 40, 5), 240, SLEEP, '2030-01-08', ny(2030, 1, 8, 7, 0, 5)],
  ['a night that ends after the rollover is the morning\'s', ny(2030, 1, 8, 4, 30, 5), 240, SLEEP, '2030-01-08', ny(2030, 1, 8, 7, 0, 5)],
  ['a night that ends before the rollover is still the morning\'s', ny(2030, 1, 8, 5, 0, 5), 240, { bedtime: 19 * 60, minutes: 420 }, '2030-01-08', ny(2030, 1, 8, 2, 0, 5)],
  ['a start dated before the rollover belongs to the day before', ny(2030, 1, 8, 3, 30, 5), 240, SLEEP, '2030-01-07', ny(2030, 1, 7, 7, 0, 5)],
  ['a bedtime after midnight', ny(2030, 1, 8, 9, 30, 5), 240, { bedtime: 26 * 60, minutes: 420 }, '2030-01-08', ny(2030, 1, 8, 9, 0, 5)],
  ['the clocks go forward in the night (a 23-hour day): eight hours asleep end at 8', ny(2030, 3, 10, 8, 30, 4), 240, SLEEP, '2030-03-10', ny(2030, 3, 10, 8, 0, 4)],
  ['the clocks go back in the night (a 25-hour day): eight hours asleep end at 6', ny(2030, 11, 3, 6, 30, 5), 240, SLEEP, '2030-11-03', ny(2030, 11, 3, 6, 0, 5)],
  ['the evening of a 25-hour day still belongs to it', ny(2030, 11, 4, 3, 30, 5), 240, SLEEP, '2030-11-03', ny(2030, 11, 3, 6, 0, 5)],
  ['a rollover at midnight', ny(2030, 1, 8, 7, 40, 5), 0, SLEEP, '2030-01-08', ny(2030, 1, 8, 7, 0, 5)],
];

test('SG14: the waking hours of the day a start belongs to, over the rollover, a night that ends after it, a clock change and 23- and 25-hour days', () => {
  const own = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    for (const [what, at, rollover, sleep, day, end] of EDGES) {
      assert.deepEqual(wakingOf(at, rollover, sleep), { day, from: end - WAKE_BEFORE_MS, to: end + WAKE_AFTER_MS }, what);
    }
    // The day before's waking hours are over by 3:30 the next morning: no start then.
    const before = wakingOf(ny(2030, 1, 8, 3, 30, 5), 240, SLEEP);
    assert.ok(ny(2030, 1, 8, 3, 30, 5) > before.to);
  } finally {
    process.env.TZ = own;
  }
});
