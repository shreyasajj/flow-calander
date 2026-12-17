process.env.TZ = 'UTC';
// Unit: what is due at home and today's few (docs/superpowers/plans/2026-12-18-phase-10.md, Task 2):
// the states, the order of urgency, the session, the load, the starter list, an item's fields and the
// words. Generated lists (300 seeds) are judged against the test's own reading of the contract (UP1 to
// UP5, UP13), not the module's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  stateOf, sessionOf, loadOf, STARTER, validItem, listWords, doneWords, briefLine, pastLine, eveningLine, alreadyWords, doneBeforeWords, twoFitWords,
  aboutWords, addDays, daysBetween, ordered, withStates, BUDGET_DEFAULT, NOTHING_DUE, NOTHING_SET_UP, DID, upkeepSaid, upkeepFits,
} from '../../src/upkeep.js';
import { NEVER } from '../../src/nudge-words.js';
import { seeded } from '../support/plan-corpus.js';

const H = 60 * 60 * 1000;
const DAY = 24 * H;
/** Monday 2030-01-07 at 00:00 UTC; the rollover at 04:00 (240 minutes). */
const MONDAY = Date.UTC(2030, 0, 7);
const ROLL = 240;
const at = (day, hour = 12) => Date.UTC(...day.split('-').map((x, i) => Number(x) - (i === 1 ? 1 : 0)), hour);
const item = (over) => ({ id: 'k', name: 'Kitchen', every_days: 3, max_days: 6, minutes: 10, note: '', paused: 0, last_done_at: null, created_at: at('2030-01-07'), ...over });

test('an item never done is due the day it is made and past its gap max − every days later', () => {
  const k = item({ created_at: at('2030-01-07', 9) });
  assert.deepEqual(stateOf(k, '2030-01-07', ROLL), { state: 'due', days_since: 3, due_day: '2030-01-07' });
  assert.equal(stateOf(k, '2030-01-09', ROLL).state, 'due');
  assert.equal(stateOf(k, '2030-01-10', ROLL).state, 'over', 'max 6 − every 3 = 3 days later');
  // Made at 03:00 belongs to the day before (the rollover at 04:00).
  assert.equal(stateOf(item({ created_at: at('2030-01-07', 3) }), '2030-01-06', ROLL).state, 'due');
});

test('fresh, due, over, done today, paused: the table', () => {
  const done = (day, hour = 12) => item({ last_done_at: at(day, hour) });
  const table = [
    [done('2030-01-07'), '2030-01-07', 'done_today', 0, '2030-01-10'],
    [done('2030-01-07', 2), '2030-01-06', 'done_today', 0, '2030-01-09'],
    [done('2030-01-07'), '2030-01-08', 'fresh', 1, '2030-01-10'],
    [done('2030-01-07'), '2030-01-09', 'fresh', 2, '2030-01-10'],
    [done('2030-01-07'), '2030-01-10', 'due', 3, '2030-01-10'],
    [done('2030-01-07'), '2030-01-12', 'due', 5, '2030-01-10'],
    [done('2030-01-07'), '2030-01-13', 'over', 6, '2030-01-10'],
    [done('2030-01-07'), '2030-02-13', 'over', 37, '2030-01-10'],
    [{ ...done('2030-01-01'), paused: 1, created_at: at('2029-12-01') }, '2030-02-13', 'paused', 43, '2030-01-04'],
    [{ ...done('2030-02-13'), paused: 1 }, '2030-02-13', 'paused', 0, '2030-02-16'],
  ];
  for (const [x, today, state, since, due] of table) assert.deepEqual(stateOf(x, today, ROLL), { state, days_since: since, due_day: due }, `${today} ${state}`);
});

test('review L5: an item resumed counts from the day it is resumed (the store sets created_at then), never at once past its gap', () => {
  const resumed = item({ last_done_at: at('2030-01-01'), created_at: at('2030-02-13', 15) });
  assert.deepEqual(stateOf(resumed, '2030-02-13', ROLL), { state: 'due', days_since: 3, due_day: '2030-02-13' });
  assert.equal(stateOf(resumed, '2030-02-16', ROLL).state, 'over', 'past its gap max − every days later');
  // Done since it was counted from: the day done, as always.
  assert.deepEqual(stateOf({ ...resumed, last_done_at: at('2030-02-14') }, '2030-02-15', ROLL), { state: 'fresh', days_since: 1, due_day: '2030-02-17' });
});

/** Items due on Monday 2030-01-14: their days_since chosen through last_done_at. */
const dueBy = (id, name, every, max, minutes, since) => ({ id, name, every_days: every, max_days: max, minutes, note: '', paused: 0, last_done_at: at(addDays('2030-01-14', -since)), created_at: MONDAY - 90 * DAY });
const ids = (xs) => xs.map((x) => x.id);

test('the session is the most due, in order, until one does not fit', () => {
  const items = [
    dueBy('a', 'Trash', 3, 5, 5, 4), // 4/3
    dueBy('b', 'Dishes', 1, 2, 5, 1), // 1/1
    dueBy('c', 'Laundry', 7, 10, 20, 8), // 8/7
    dueBy('d', 'Kitchen', 3, 6, 10, 3), // 3/3
    dueBy('e', 'Bathroom', 7, 14, 20, 15), // over
  ];
  const s = sessionOf(items, '2030-01-14', 25, ROLL);
  // Over first (Bathroom, 20), then Trash (4/3, 5): 25. Laundry (8/7) does not fit; nothing after it is tried.
  assert.deepEqual(ids(s.session), ['e', 'a']);
  assert.equal(s.session_minutes, 25);
  assert.deepEqual(s.past, []);
  assert.equal(s.more_due, 3);
  assert.deepEqual(s.session[0], { id: 'e', name: 'Bathroom', minutes: 20 });
  // A budget of 30: Laundry (20) does not fit after 25; Dishes (5) would, but the session stops.
  assert.deepEqual(ids(sessionOf(items, '2030-01-14', 30, ROLL).session), ['e', 'a']);
  // Equal fractions: more days first (6/6 before 3/3), then the name.
  const tie = [dueBy('x', 'Bedroom', 6, 20, 5, 6), dueBy('y', 'Kitchen', 3, 6, 5, 3), dueBy('z', 'Attic', 3, 6, 5, 3)];
  assert.deepEqual(ids(sessionOf(tie, '2030-01-14', 25, ROLL).session), ['x', 'z', 'y']);
});

test('an item longer than the budget is never in a session and is listed once past its gap', () => {
  const deep = dueBy('d', 'Deep clean', 30, 45, 60, 50);
  const trash = dueBy('t', 'Trash', 3, 5, 5, 3);
  const s = sessionOf([deep, trash], '2030-01-14', 25, ROLL);
  assert.deepEqual(ids(s.session), ['t']);
  assert.deepEqual(ids(s.past), ['d']);
  assert.equal(s.more_due, 0);
  // Due but not past its gap: counted as more due, never in the session.
  const due = sessionOf([dueBy('d', 'Deep clean', 30, 45, 60, 31), trash], '2030-01-14', 25, ROLL);
  assert.deepEqual([ids(due.session), ids(due.past), due.more_due], [['t'], [], 1]);
  // Past its gap and fitting the budget but not the room left: past, once.
  const big = sessionOf([dueBy('b', 'Bathroom', 7, 14, 20, 15), dueBy('c', 'Laundry', 7, 10, 20, 12)], '2030-01-14', 25, ROLL);
  assert.deepEqual([ids(big.session), ids(big.past)], [['b'], ['c']]);
  assert.equal(new Set(ids(s.past)).size, s.past.length, 'once');
});

test('minutes done today come off the room', () => {
  const doneToday = { ...dueBy('k', 'Kitchen', 3, 6, 10, 3), last_done_at: at('2030-01-14', 9) };
  const items = [doneToday, dueBy('l', 'Laundry', 7, 10, 20, 8), dueBy('t', 'Trash', 3, 5, 5, 3)];
  const s = sessionOf(items, '2030-01-14', 25, ROLL);
  assert.equal(s.done_minutes, 10);
  assert.deepEqual(s.done_today, [{ id: 'k', name: 'Kitchen', minutes: 10 }]);
  // Room 15: Laundry (20) does not fit, and the session stops there.
  assert.deepEqual(ids(s.session), []);
  assert.equal(s.more_due, 2);
  assert.deepEqual(sessionOf(items, '2030-01-14', 10, ROLL).session, [], 'no room at all');
});

test('a chore done outside today\'s few counts toward today\'s budget: the few that still fit stay, in order, and none is added (Phase 11, Decision 21)', () => {
  // Today's few on a budget of 25: Bathroom (over, 20), then Trash (5). Laundry and Dishes are due and wait.
  const few = [dueBy('e', 'Bathroom', 7, 14, 20, 15), dueBy('a', 'Trash', 3, 5, 5, 4)];
  const outside = [dueBy('c', 'Laundry', 7, 10, 20, 8), dueBy('b', 'Dishes', 1, 2, 5, 1)];
  const before = sessionOf([...few, ...outside], '2030-01-14', 25, ROLL);
  assert.deepEqual(ids(before.session), ['e', 'a']);
  // Dishes is done today though it was not one of the few: its 5 minutes come off the room (the budget is a ceiling).
  const ticked = [...few, outside[0], { ...outside[1], last_done_at: at('2030-01-14', 18) }];
  const after = sessionOf(ticked, '2030-01-14', 25, ROLL);
  assert.equal(after.done_minutes, 5);
  // Room 20: Bathroom still fits and stays first; Trash no longer fits and leaves the line. Nothing is added.
  assert.deepEqual(ids(after.session), ['e']);
  assert.deepEqual(ids(after.session), ids(before.session).slice(0, after.session.length), 'the few that stay are a prefix, in order (UP4: a subset of before)');
  assert.ok(ids(after.session).every((id) => ids(before.session).includes(id)));
});

// ---------- generated lists ----------

const NAMES = ['Dishes', 'Kitchen', 'Laundry', 'Bedroom', 'Vacuuming', 'Bathroom', 'Trash', 'Tidying', 'Deep clean', 'Appliance care', 'Plants', 'Windows'];
/** A list of up to 12 items on Monday 2030-01-14, with random intervals, minutes, dates done and pauses. */
function generated(seed) {
  const rnd = seeded(17000 + seed * 31);
  const n = 1 + Math.floor(rnd() * 12);
  return Array.from({ length: n }, (_, i) => {
    const every = [1, 2, 3, 4, 7, 14, 30][Math.floor(rnd() * 7)];
    const max = every + Math.floor(rnd() * (every + 3));
    const never = rnd() < 0.2;
    return {
      id: `i${i}`, name: NAMES[i], every_days: every, max_days: Math.max(every, max), minutes: 5 * (1 + Math.floor(rnd() * 8)), note: '', paused: rnd() < 0.1 ? 1 : 0,
      last_done_at: never ? null : at(addDays('2030-01-14', -Math.floor(rnd() * 3 * every)), 5 + Math.floor(rnd() * 18)),
      created_at: never ? at(addDays('2030-01-14', -Math.floor(rnd() * 20)), 10) : MONDAY - 200 * DAY,
    };
  });
}
/** The test's own reading of a state: from the dates as written in the contract. */
const ownState = (x, today) => {
  const dayOfTs = (ts) => new Date(ts - ROLL * 60 * 1000).toISOString().slice(0, 10);
  const base = x.last_done_at === null ? addDays(dayOfTs(x.created_at), -x.every_days) : dayOfTs(x.last_done_at);
  const since = Math.round((Date.parse(today) - Date.parse(base)) / DAY);
  if (x.paused) return ['paused', since];
  if (x.last_done_at !== null && dayOfTs(x.last_done_at) === today) return ['done_today', since];
  return [since < x.every_days ? 'fresh' : since < x.max_days ? 'due' : 'over', since];
};
/** The test's own order: over first, then the share of the interval gone (as a fraction), days, name, id. */
const ownOrder = (today) => (a, b) => {
  const [sa, da] = ownState(a, today);
  const [sb, db] = ownState(b, today);
  const fa = da / a.every_days;
  const fb = db / b.every_days;
  return (sa === 'over' ? 0 : 1) - (sb === 'over' ? 0 : 1) || (fa === fb ? 0 : fa > fb ? -1 : 1) || db - da || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1);
};

test('UP1, UP2, UP3, UP5 over generated lists', () => {
  let judged = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(seed);
    const items = generated(seed);
    const today = '2030-01-14';
    const budget = [5, 15, 25, 30, 60][Math.floor(rnd() * 5)];
    const s = sessionOf(items, today, budget, ROLL);
    const byId = new Map(items.map((x) => [x.id, x]));
    const doneMinutes = items.filter((x) => ownState(x, today)[0] === 'done_today').reduce((sum, x) => sum + x.minutes, 0);
    // An item longer than the budget takes nothing off the room (review M3).
    const counted = items.filter((x) => ownState(x, today)[0] === 'done_today' && x.minutes <= budget).reduce((sum, x) => sum + x.minutes, 0);
    // UP1 within the budget.
    assert.ok(s.session_minutes <= Math.max(0, budget - counted), `seed ${seed}`);
    assert.equal(s.done_minutes, doneMinutes, `seed ${seed}`);
    for (const x of s.session) {
      const own = byId.get(x.id);
      assert.ok(['due', 'over'].includes(ownState(own, today)[0]), `seed ${seed}: ${x.id}`);
      assert.ok(own.minutes <= budget, `seed ${seed}`);
    }
    // UP2 the session equals the test's own prefix over its own order.
    const room = Math.max(0, budget - counted);
    const candidates = items.filter((x) => ['due', 'over'].includes(ownState(x, today)[0]) && x.minutes <= budget).sort(ownOrder(today));
    const want = [];
    let used = 0;
    for (const x of candidates) {
      if (used + x.minutes > room) break;
      want.push(x.id);
      used += x.minutes;
    }
    assert.deepEqual(ids(s.session), want, `seed ${seed}`);
    // UP3 past the gap is never hidden.
    for (const x of items.filter((y) => ownState(y, today)[0] === 'over')) assert.ok(want.includes(x.id) || ids(s.past).includes(x.id), `seed ${seed}: ${x.id}`);
    assert.equal(s.more_due, items.filter((x) => ownState(x, today)[0] === 'due' && !want.includes(x.id)).length, `seed ${seed}`);
    // UP5 the date moves: done at t, due every_days after the day of t; done today that day; fresh until then.
    const x = items[Math.floor(rnd() * items.length)];
    const t = at(today, 5 + Math.floor(rnd() * 18));
    const after = { ...x, paused: 0, last_done_at: t };
    assert.deepEqual(stateOf(after, today, ROLL), { state: 'done_today', days_since: 0, due_day: addDays(today, x.every_days) }, `seed ${seed}`);
    for (let d = 1; d < x.every_days; d++) assert.equal(stateOf(after, addDays(today, d), ROLL).state, 'fresh', `seed ${seed}`);
    assert.notEqual(stateOf(after, addDays(today, x.every_days), ROLL).state, 'fresh', `seed ${seed}`);
    judged += 1;
  }
  assert.equal(judged, 300);
});

test('a tick leaves the rest of the session as it was (UP4, 300 seeds)', () => {
  let removedFromSession = 0;
  let lengthened = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(5000 + seed);
    const items = generated(seed);
    const today = '2030-01-14';
    const budget = [15, 25, 30, 60][Math.floor(rnd() * 4)];
    const before = sessionOf(items, today, budget, ROLL);
    const open = items.filter((x) => !x.paused);
    const x = open[Math.floor(rnd() * open.length)];
    if (!x) continue;
    const ticked = items.map((y) => (y.id === x.id ? { ...y, last_done_at: at(today, 20) } : y));
    const after = sessionOf(ticked, today, budget, ROLL);
    assert.ok(!ids(after.session).includes(x.id) && !ids(after.past).includes(x.id), `seed ${seed}`);
    const was = ids(before.session).filter((id) => id !== x.id);
    for (const id of ids(after.session)) assert.ok(was.includes(id), `seed ${seed}: ${id} came in`);
    if (ids(before.session).includes(x.id)) {
      assert.deepEqual(ids(after.session), was, `seed ${seed}`);
      removedFromSession += 1;
    }
    // A tick of an item of the session, or of one longer than the budget, never lengthens "past its
    // longest gap", and nothing of the session is said as past (review M3). (One outside the session
    // that fits the budget takes its minutes off the room: what it leaves out may be past.)
    if (ids(before.session).includes(x.id) || x.minutes > budget) {
      for (const id of ids(after.past)) assert.ok(ids(before.past).includes(id), `seed ${seed}: ${id} became past`);
      lengthened += 1;
    }
  }
  assert.ok(removedFromSession >= 50, `${removedFromSession}`);
  assert.ok(lengthened >= 60, `${lengthened}`);
});

test('review M3: ticking an item longer than the budget takes nothing off the room', () => {
  const session = [dueBy('d', 'Dishes', 1, 2, 5, 3), dueBy('k', 'Kitchen', 3, 6, 10, 7), dueBy('t', 'Trash', 3, 5, 5, 6)];
  const deep = dueBy('x', 'Deep clean', 30, 45, 60, 50);
  const before = sessionOf([...session, deep], '2030-01-14', 25, ROLL);
  assert.deepEqual([ids(before.session), ids(before.past)], [['d', 'k', 't'], ['x']]);
  const after = sessionOf([...session, { ...deep, last_done_at: at('2030-01-14', 15) }], '2030-01-14', 25, ROLL);
  assert.deepEqual([ids(after.session), ids(after.past), after.done_minutes], [['d', 'k', 't'], [], 60]);
});

test('the order is total: the same rows in any order give the same session', () => {
  for (let seed = 1; seed <= 100; seed++) {
    const rnd = seeded(9000 + seed);
    const items = generated(seed);
    const shuffled = [...items].sort(() => rnd() - 0.5);
    for (const budget of [15, 25, 60]) assert.deepEqual(sessionOf(shuffled, '2030-01-14', budget, ROLL), sessionOf(items, '2030-01-14', budget, ROLL), `seed ${seed}`);
    assert.deepEqual(ids(ordered(withStates(shuffled, '2030-01-14', ROLL))), ids(ordered(withStates(items, '2030-01-14', ROLL))), `seed ${seed}`);
  }
});

test('the list is due by urgency, then the rest by the day due, then paused', () => {
  const items = [
    { ...dueBy('p', 'Plants', 3, 6, 5, 9), paused: 1 },
    dueBy('f', 'Fridge', 7, 14, 10, 2),
    dueBy('g', 'Gutters', 7, 14, 10, 5),
    dueBy('t', 'Trash', 3, 5, 5, 4),
    dueBy('o', 'Oven', 3, 4, 5, 9),
    { ...dueBy('k', 'Kitchen', 3, 6, 10, 0), last_done_at: at('2030-01-14', 9) },
  ];
  assert.deepEqual(ids(ordered(withStates(items, '2030-01-14', ROLL))), ['o', 't', 'g', 'k', 'f', 'p']);
});

test('across a daylight-saving change a day is a day', () => {
  const own = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    // The clocks go forward on Sunday 2030-03-10: Sunday is 23 hours long.
    const local = (y, m, d, h) => new Date(y, m - 1, d, h).getTime();
    const x = item({ every_days: 1, max_days: 2, last_done_at: local(2030, 3, 10, 9) });
    assert.deepEqual(stateOf(x, '2030-03-11', ROLL), { state: 'due', days_since: 1, due_day: '2030-03-11' });
    assert.equal(stateOf(x, '2030-03-12', ROLL).state, 'over');
    const fall = item({ every_days: 1, max_days: 2, last_done_at: local(2030, 11, 3, 9) });
    assert.deepEqual(stateOf(fall, '2030-11-04', ROLL), { state: 'due', days_since: 1, due_day: '2030-11-04' });
    assert.equal(daysBetween('2030-03-09', '2030-03-12'), 3);
  } finally {
    process.env.TZ = own;
  }
});

test('the starter list\'s load is within the default budget', () => {
  assert.equal(STARTER.length, 10);
  assert.ok(loadOf(STARTER) <= BUDGET_DEFAULT, `${loadOf(STARTER)}`);
  assert.equal(loadOf(STARTER), 24);
  for (const x of STARTER) assert.ok(!validItem({ ...x, max_days: x.max_days }).fields, x.name);
  // Every starter item fits the default budget, so none is past its gap for want of room (review M4).
  assert.ok(STARTER.every((x) => x.minutes <= BUDGET_DEFAULT), JSON.stringify(STARTER.filter((x) => x.minutes > BUDGET_DEFAULT)));
  // Spread over the first days, each before its interval runs out: day one is not all of them.
  assert.ok(STARTER.every((x) => Number.isInteger(x.due_in_days) && x.due_in_days >= 0 && x.due_in_days < x.every_days), 'due_in_days');
  assert.ok(STARTER.filter((x) => x.due_in_days === 0).length <= 3);
  assert.equal(loadOf([{ minutes: 10, every_days: 3 }, { minutes: 5, every_days: 3 }, { minutes: 60, every_days: 1, paused: 1 }]), 5, 'a whole number is not rounded up; paused counts nothing');
  assert.equal(loadOf([]), 0);
});

test('review M4: sixty days of the starter list, the session done each day, never leave anything past its gap', () => {
  const made = Date.UTC(2030, 0, 14, 9);
  // As the store adds them: an item first due in N days is counted from the start of that owner's day.
  let items = STARTER.map((x, i) => ({ id: `s${i}`, note: '', paused: 0, last_done_at: null, ...x,
    created_at: x.due_in_days ? Date.parse(`${addDays('2030-01-14', x.due_in_days)}T04:00:00Z`) : made }));
  const first = sessionOf(items, '2030-01-14', BUDGET_DEFAULT, ROLL);
  assert.equal(listWords(first), 'At home today: trash and dishes, about 10 minutes.');
  for (let d = 0; d < 60; d++) {
    const today = addDays('2030-01-14', d);
    const s = sessionOf(items, today, BUDGET_DEFAULT, ROLL);
    assert.deepEqual(s.past, [], `${today}: ${listWords(s)}`);
    const done = new Set(ids(s.session));
    items = items.map((x) => (done.has(x.id) ? { ...x, last_done_at: Date.parse(`${today}T18:00:00Z`) } : x));
  }
});

test('an item\'s fields: the limits, the default of at most, and a change judged against the row', () => {
  assert.deepEqual(validItem({ name: '  Kitchen ', every_days: 3, minutes: 10 }), { value: { name: 'Kitchen', every_days: 3, minutes: 10, max_days: 6 } });
  assert.deepEqual(validItem({ name: 'Deep clean', every_days: 365, minutes: 240, note: ' vinegar ', paused: true }).value, { name: 'Deep clean', every_days: 365, minutes: 240, note: 'vinegar', paused: true, max_days: 730 });
  const refused = (body, options) => validItem(body, options).fields;
  assert.deepEqual(refused({ name: 'the', every_days: 0, minutes: 7 }), { name: 'invalid', every_days: 'invalid', minutes: 'invalid' });
  assert.deepEqual(refused({ name: 'x'.repeat(61), every_days: 366, minutes: 245 }), { name: 'invalid', every_days: 'invalid', minutes: 'invalid' });
  assert.deepEqual(refused({ name: 'Kitchen', every_days: 3, minutes: 10, max_days: 2 }), { max_days: 'below every_days' });
  assert.deepEqual(refused({ name: 'Kitchen', every_days: 3, minutes: 10, max_days: 731, note: 'n'.repeat(201), paused: 'yes' }), { note: 'invalid', paused: 'invalid', max_days: 'invalid' });
  assert.deepEqual(refused({ name: 3, every_days: 1.5, minutes: '10' }), { name: 'invalid', every_days: 'invalid', minutes: 'invalid' });
  assert.deepEqual(refused(null), { body: 'invalid' });
  assert.deepEqual(refused([]), { body: 'invalid' });
  // A change: only what is given; at most judged against the row's every.
  const current = { every_days: 3, max_days: 6 };
  assert.deepEqual(validItem({ minutes: 15 }, { partial: true, current }), { value: { minutes: 15 } });
  assert.deepEqual(refused({ max_days: 2 }, { partial: true, current }), { max_days: 'below every_days' });
  assert.deepEqual(validItem({ every_days: 7 }, { partial: true, current }), { value: { every_days: 7, max_days: 14 } }, 'at most follows when it would fall below');
  assert.deepEqual(validItem({ every_days: 2 }, { partial: true, current }), { value: { every_days: 2 } });
  assert.deepEqual(validItem({ every_days: 400 }, { partial: true, current }).fields, { every_days: 'invalid' });
});

// ---------- the words (UP13) ----------

const neverIn = (sentence) => NEVER.filter((w) => new RegExp(`(^|[^a-z’'])${w.replace(/'/g, '[\'’]')}([^a-z]|$)`, 'i').test(sentence.replace(/‘[^’]*’/g, '')));
const counted = /\b\d+ (?:more|chores?|things?|items?)\b(?! minutes)/;
function judgeWords(sentence, where) {
  assert.deepEqual(neverIn(sentence), [], `${where}: ${sentence}`);
  assert.doesNotMatch(sentence, /!/, where);
  assert.match(sentence, /^[A-Z‘].*\.$/, where);
}

test('every sentence obeys the word rules; a brief line names at most two (UP13)', () => {
  let briefs = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const items = generated(seed);
    const s = sessionOf(items, '2030-01-14', [15, 25, 60][seed % 3], ROLL);
    judgeWords(listWords(s), `seed ${seed} list`);
    const brief = briefLine(s);
    if (brief) {
      judgeWords(brief, `seed ${seed} brief`);
      const named = s.session.filter((x) => brief.toLowerCase().includes(x.name.toLowerCase()));
      assert.ok(named.length <= 2, `seed ${seed}: ${brief}`);
      // The brief and its gap line stay well within a brief of 60 words.
      assert.ok(`${brief} ${pastLine(s) ?? ''}`.split(/\s+/).length <= 30, `seed ${seed}`);
      briefs += 1;
    }
    const past = pastLine(s);
    if (past) {
      judgeWords(past, `seed ${seed} past`);
      assert.doesNotMatch(past, counted, `seed ${seed}: what was not done is never counted`);
    }
    const evening = eveningLine(s);
    if (evening) {
      judgeWords(evening, `seed ${seed} evening`);
      assert.doesNotMatch(evening, counted, `seed ${seed}`);
      for (const x of items.filter((y) => ownState(y, '2030-01-14')[0] !== 'done_today')) assert.doesNotMatch(evening.toLowerCase(), new RegExp(`\\b${x.name.toLowerCase()}\\b`), `seed ${seed}: ${evening} names ${x.name}`);
    }
    const done = items.slice(0, 1 + (seed % 3)).map((x) => ({ name: x.name, due_day: addDays('2030-01-14', x.every_days) }));
    judgeWords(doneWords(done, '2030-01-14'), `seed ${seed} done`);
  }
  assert.ok(briefs >= 100, `${briefs}`);
  for (const sentence of [alreadyWords(['Kitchen']), alreadyWords(['Dishes'], 'since'), alreadyWords(['Kitchen'], 'that_day'), doneWords([{ name: 'Dishes', due_day: '2030-01-14' }], '2030-01-14'), twoFitWords('kitchen floor'), NOTHING_DUE, NOTHING_SET_UP]) judgeWords(sentence, sentence);
});

test('the sentences, as said', () => {
  const s = (session, past = [], doneToday = []) => ({ session, session_minutes: session.reduce((a, x) => a + x.minutes, 0), past, done_today: doneToday });
  const trash = { id: 't', name: 'Trash', minutes: 5 };
  const dishes = { id: 'd', name: 'Dishes', minutes: 5 };
  const laundry = { id: 'l', name: 'Laundry', minutes: 20 };
  const deep = { id: 'x', name: 'Deep clean', minutes: 60 };
  assert.equal(listWords(s([trash, dishes])), 'At home today: trash and dishes, about 10 minutes.');
  assert.equal(listWords(s([trash], [deep])), 'At home today: trash, about 5 minutes. Past its longest gap: deep clean.');
  assert.equal(listWords(s([], [deep])), 'Past its longest gap: deep clean.');
  // At most two named, and no minutes for what is past (review M4).
  assert.equal(listWords(s([], [deep, laundry, trash, dishes])), 'Past its longest gap: deep clean, laundry and 2 more.');
  assert.equal(listWords(s([])), NOTHING_DUE);
  assert.equal(NOTHING_DUE, 'Nothing at home needs doing today.');
  assert.equal(listWords(null), 'Nothing is set up to keep up at home. Add it in Flow under Tasks, Home.');
  assert.equal(briefLine(s([trash, dishes])), 'At home: trash and dishes, about 10 minutes.');
  assert.equal(briefLine(s([trash, dishes, laundry])), 'At home: trash, dishes and 1 more, about 30 minutes.');
  assert.equal(briefLine(s([])), null);
  assert.equal(briefLine(null), null);
  assert.equal(pastLine(s([], [deep])), 'Deep clean is past its longest gap.');
  assert.equal(pastLine(s([], [deep, laundry, trash])), 'Deep clean and laundry are past their longest gap.');
  assert.equal(pastLine(s([trash])), null);
  assert.equal(pastLine(null), null);
  assert.equal(eveningLine(s([], [], [{ id: 'k', name: 'Kitchen', minutes: 10 }, laundry])), 'At home: kitchen and laundry done.');
  assert.equal(eveningLine(s([trash])), null);
  assert.equal(eveningLine(null), null);
  // Thursday 2030-01-17 seen from Monday the 14th.
  assert.equal(doneWords([{ name: 'Kitchen', due_day: '2030-01-17' }], '2030-01-14'), 'Kitchen done. Next due on Thursday.');
  assert.equal(doneWords([{ name: 'Dishes', due_day: '2030-01-15' }], '2030-01-14'), 'Dishes done. Next due tomorrow.');
  assert.equal(doneWords([{ name: 'Deep clean', due_day: '2030-02-13' }], '2030-01-14'), 'Deep clean done. Next due in 30 days.');
  // Done at a time said earlier (a phone's queue): a due day at or before today is today, never tomorrow (review H1).
  assert.equal(doneWords([{ name: 'Dishes', due_day: '2030-01-14' }], '2030-01-14'), 'Dishes done. Due today.');
  assert.equal(doneWords([{ name: 'Kitchen', due_day: '2030-01-12' }], '2030-01-14'), 'Kitchen done. Due today.');
  assert.equal(doneWords([{ name: 'Kitchen' }, { name: 'Laundry' }], '2030-01-14'), 'Kitchen and laundry done.');
  assert.equal(alreadyWords(['Kitchen']), 'Kitchen was already done today. Nothing was changed.');
  // Left as it was because it was done after the time said, on another day than today (review H1).
  assert.equal(alreadyWords(['Kitchen'], 'since'), 'Kitchen was done since then. Nothing was changed.');
  assert.equal(alreadyWords(['Kitchen'], 'that_day'), 'Kitchen was already done that day. Nothing was changed.');
  assert.equal(doneBeforeWords(['Kitchen', 'Laundry'], 'since'), 'Kitchen and laundry were done since then.');
  // A name said as many is said with "were", "are" and "their".
  assert.equal(alreadyWords(['Dishes']), 'Dishes were already done today. Nothing was changed.');
  assert.equal(pastLine(s([], [dishes])), 'Dishes are past their longest gap.');
  assert.equal(alreadyWords(['Glass']), 'Glass was already done today. Nothing was changed.');
  assert.equal(twoFitWords('kitchen floor'), 'Two fit ‘kitchen floor’. Say its whole name. Nothing was changed.');
  assert.deepEqual([aboutWords(5), aboutWords(60), aboutWords(90), aboutWords(120), aboutWords(150)],
    ['about 5 minutes', 'about an hour', 'about 1 hour 30 minutes', 'about 2 hours', 'about 2 hours 30 minutes']);
  assert.equal(listWords(s([{ id: 'v', name: 'TV stand', minutes: 5 }])), 'At home today: TV stand, about 5 minutes.', 'a capital run keeps its capitals');
});

// ---------- a chore said (Task 4) ----------

test('the verbs a chore is said done by are a closed list', () => {
  assert.deepEqual(DID, ['did', 'done', 'cleaned', 'cleaned up', 'tidied', 'tidied up', 'washed', 'vacuumed', 'hoovered', 'mopped', 'swept', 'dusted', 'wiped', 'scrubbed',
    'emptied', 'took out', 'put away', 'changed', 'sorted', 'cleared', 'organised', 'organized', 'folded', 'watered', 'descaled']);
  for (const verb of DID) assert.deepEqual(upkeepSaid(`i ${verb} the kitchen`), { form: 'A', parts: [{ verb, name: 'the kitchen' }] }, verb);
});

test('the forms and their parts', () => {
  const A = (...parts) => ({ form: 'A', parts: parts.map(([verb, name]) => ({ verb, name })) });
  assert.deepEqual(upkeepSaid('i cleaned the kitchen'), A(['cleaned', 'the kitchen']));
  assert.deepEqual(upkeepSaid('ive just cleaned up the kitchen today'), A(['cleaned up', 'the kitchen']));
  assert.deepEqual(upkeepSaid('i have already done the dishes this morning'), A(['done', 'the dishes']));
  assert.deepEqual(upkeepSaid('i did the dishes and the laundry'), A(['did', 'the dishes'], [null, 'the laundry']));
  assert.deepEqual(upkeepSaid('i cleaned the kitchen and i took out the trash earlier'), A(['cleaned', 'the kitchen'], ['took out', 'the trash']));
  assert.deepEqual(upkeepSaid('i vacuumed just now'), A(['vacuumed', null]));
  assert.deepEqual(upkeepSaid('i did the dishes and vacuumed'), A(['did', 'the dishes'], ['vacuumed', null]));
  assert.deepEqual(upkeepSaid('the kitchen is clean'), { form: 'B', parts: [{ verb: null, name: 'the kitchen' }] });
  assert.deepEqual(upkeepSaid('the dishes and the laundry are done'), { form: 'B', parts: [{ verb: null, name: 'the dishes' }, { verb: null, name: 'the laundry' }] });
  assert.deepEqual(upkeepSaid('the bin is empty'), { form: 'B', parts: [{ verb: null, name: 'the bin' }] });
  for (const s of ['mark the kitchen as done', 'i finished the kitchen', 'the kitchen is done', 'check the kitchen off as done']) {
    assert.deepEqual(upkeepSaid(s), { form: 'C', parts: [{ verb: null, name: 'the kitchen' }] }, s);
  }
});

test('near misses say no chore', () => {
  for (const s of ['i hate the kitchen', 'the kitchen is a mess', 'i', 'i have', 'and the kitchen is clean and', '',
    `i cleaned ${'the very big kitchen '.repeat(5)}`]) assert.equal(upkeepSaid(s), null, s);
  // Read as words they may say one; which item they name is read from the rows (upkeepFits).
  assert.deepEqual(upkeepSaid('i cleaned the car'), { form: 'A', parts: [{ verb: 'cleaned', name: 'the car' }] });
  assert.deepEqual(upkeepSaid('i did it'), { form: 'A', parts: [{ verb: 'did', name: 'it' }] });
});

test('which items each part names: whole only, not paused, an equal name over a longer one, a verb alone by its stem', () => {
  const rows = [['k', 'Kitchen'], ['kf', 'Kitchen floor'], ['kw', 'Kitchen windows'], ['v', 'Vacuuming'], ['w', 'Washing'], ['w2', 'The car', 1], ['l', 'Laundry'], ['t', 'Tidy up']]
    .map(([id, name, paused = 0]) => item({ id, name, paused }));
  const ids = (sentence) => upkeepFits(rows, upkeepSaid(sentence)).map((fit) => fit.map((x) => x.id));
  assert.deepEqual(ids('i cleaned the kitchen'), [['k']], 'the name equal to the words said wins');
  assert.deepEqual(ids('i cleaned the kitchen floor and the laundry'), [['kf'], ['l']]);
  assert.deepEqual(ids('i cleaned the floor'), [[]], 'a part of a name names nothing');
  assert.deepEqual(ids('i vacuumed'), [['v']]);
  assert.deepEqual(ids('i washed'), [['w']]);
  assert.deepEqual(ids('i tidied'), [[]], 'tidied and tidy are two stems (M6): left a thought');
  assert.deepEqual(ids('i washed the car'), [[]], 'a paused item is not named');
  const two = [item({ id: 'a', name: 'Kitchen floor' }), item({ id: 'b', name: 'Floor kitchen' }), item({ id: 'c', name: 'Kitchen floor tiles' })];
  assert.deepEqual(upkeepFits(two, upkeepSaid('i mopped kitchen floor')).map((f) => f.map((x) => x.id)), [['a']]);
  assert.deepEqual(upkeepFits(two, upkeepSaid('i mopped the floor tiles')).map((f) => f.map((x) => x.id)), [['c']]);
  const fits = [item({ id: 'a', name: 'Kitchen floor big' }), item({ id: 'b', name: 'Kitchen floor small' })];
  assert.deepEqual(upkeepFits(fits, upkeepSaid('i mopped the kitchen floor')).map((f) => f.map((x) => x.id)), [['a', 'b']]);
});

test('several already done are said together', () => {
  assert.equal(alreadyWords(['Kitchen', 'Laundry']), 'Kitchen and laundry were already done today. Nothing was changed.');
});
