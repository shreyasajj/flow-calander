process.env.TZ = 'UTC';
// What a remembered way moves, over the plan corpus (docs/superpowers/plans/2026-12-19-phase-12.md,
// Task 8). Each case of the corpus (seeds 1 to SEEDS, day shape off and on) is given places: an event
// with the corpus's travel gets a text of its own numbers, remembered for it; of the others, half are at
// one of four places with numbers drawn for the case, a fifth at a place nothing is known of. The case
// is planned with those ways (places.js waysOf, as planInput derives them) and with every way removed:
//   PL1  with nothing remembered, planInput (on a database holding the case's events, their typed
//        travel in the columns and a location) gives the planner the events and the travel rows the test
//        builds from the columns alone;
//   PL6a remembered equals typed: planInput from a database with the ways remembered is deeply equal to
//        planInput from a twin with no place remembered and each event's way (waysOf) typed on it
//        (travel_set 1), day shape off and on;
//   PL5  no block of the plan with ways overlaps a way;
//   PL8  with no place remembered, every location removed changes no travel row.
// PL6 as the plan wrote it ("never later for a fixed date") is not a property of the latest start: it
// is the walk's guess checked against the planner (obligations.js), and neither is monotonic in busy
// time. Over the 600 cases 73 of 3386 dated tasks read a later latest start with the ways (14 made only
// with them, 59 a later number: mostly 15 to 60 minutes, three about 42 to 45 hours), 12 even when one
// and the same plan is read with and without them. The three far ones (seed 128 t14, seed 135 shaped t2,
// seed 194 shaped t13) are printed: in each the whole planner keeps the latest start said with the ways
// (confirmLatestWhy: `confirmed` at it, or `later_also_meets`), and the number without them is the walk's
// earlier guess, which the planner also beats: the no-ways number is the conservative one (bisect or
// plan fallback). PL6a says a remembered way is the same input as the number typed, so what the ways
// move is what typed travel moves.
// PL6b as asked ("each latest start said is one the planner makes the date from") does not hold, and
// not because of the ways: it is measured as M2 (d), every third seed, with the ways and without. From
// about a fifth of the latest starts said (checked, not estimated) the whole planner, the rest of the
// plan kept where it is, finds the date met only from an earlier start or from none; the share is the
// same with the ways as without (the latest start is checked with the task planned alone, makesIt).
// Reported, not changed: obligations.js is not edited in this phase.
// Phase 12b E3 (M-E3 b) splits that fifth by population, with the ways (without in parentheses): soft
// dates 0 of 166 (0 of 179): the check looks for a hard miss, so a soft date never fails it, and no
// last call is wanted for one; at risk or behind 50 of 50 (51 of 51): the plan already misses that
// date, so there is no last call and Today says it is short; the last call's own population (hard,
// protected or due to start, latest start ahead, work left) 50 of 210 (56 of 224), about a quarter. A
// latest start is the last moment with everything else dropped, said with "about" until confirmed. Since
// Phase 13 (L3) the last call does not wait for the quick one once the task's own planned start is 45
// minutes ahead or has begun: the planner is asked then whether waiting that long keeps the date
// (nudges.js SOON_AHEAD_MS; last-call-room.test.js LC1).
// M2: (a) as above; (b) the share whose recommended start is later with, and of those the share where
// now lies inside a way; (c) the share of wanted leave rows whose level differs; (d) as above. Per task
// and per row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { reuseStatements } from '../support/statements.js';
import { scenario, seeded, checkRuleCounts, buffersOf } from '../support/plan-corpus.js';
import { ledger, NOT_JUDGED } from '../support/ledger.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { planSchedule } from '../../src/plan.js';
import { planInput } from '../../src/scheduler.js';
import { obligationsOf, walksOf, confirmLatestWhy } from '../../src/obligations.js';
import { wantedNudges } from '../../src/nudges.js';
import { waysOf } from '../../src/places.js';
import { writeProfile } from '../../src/profile.js';

const MIN = 60 * 1000;
const SEEDS = Number(process.env.ROOM_SEEDS ?? 300);
const L = ledger();
const TALLIES = ['cases', 'events at a remembered place', 'events at a place not known', 'travel rows with', 'dated tasks', 'leave rows', 'latest starts said',
  'latest starts said: soft', 'latest starts said: at risk', 'latest starts said: last call', 'latest starts said: other'];
const M2 = { said: { with: 0, without: 0 }, notKept: { with: 0, without: 0 }, split: {}, whys: {}, dated: 0, latestLater: 0, madeOnlyWith: 0, laterBy: [], samePlanLater: [], recommendedLater: 0, insideAWay: 0, leaves: 0, levelDiffers: 0 };
const NUMBERS = [0, 10, 15, 20, 30, 45, 60, 90];

/** The case's events with places: → { events (columns zeroed, a location), places (Map key → row) } */
function located(input, r) {
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const places = new Map();
  const remember = (key, before, after) => places.set(key, { key, label: key, before_minutes: before, after_minutes: after });
  const drawn = ['mill lane', 'harbour offices', 'north library', 'old mill studio'];
  for (const key of drawn) remember(key, pick(NUMBERS), pick(NUMBERS));
  const events = input.events.map((e) => {
    const typed = (e.travel_before_minutes ?? 0) > 0 || (e.travel_after_minutes ?? 0) > 0;
    const plain = { id: e.id, title: e.title, start_ts: e.start_ts, end_ts: e.end_ts, travel_before_minutes: 0, travel_after_minutes: 0, travel_set: 0 };
    if (typed) {
      // The corpus's travel, as remembered for a place of its own numbers.
      const key = `place ${e.travel_before_minutes ?? 0} ${e.travel_after_minutes ?? 0}`;
      remember(key, e.travel_before_minutes ?? 0, e.travel_after_minutes ?? 0);
      L.tally('events at a remembered place');
      return { ...plain, location: key };
    }
    const roll = r();
    if (roll < 0.5) {
      L.tally('events at a remembered place');
      return { ...plain, location: pick(drawn) };
    }
    if (roll < 0.7) {
      L.tally('events at a place not known');
      return { ...plain, location: 'riverside physio' };
    }
    return { ...plain, location: null };
  });
  return { events, places };
}

/** The planner's travel rows of `events` by their ways. */
const travelOf = (events, places) => {
  const ways = waysOf(events, places);
  return events.flatMap((e) => buffersOf({ ...e, travel_before_minutes: ways.get(e.id).before_minutes, travel_after_minutes: ways.get(e.id).after_minutes }));
};

const db = reuseStatements(new Database(':memory:'));
migrate(db, MIGRATIONS);
/** PL6a's twin: no place remembered, each event's way typed on it. */
const twin = reuseStatements(new Database(':memory:'));
migrate(twin, MIGRATIONS);
/** The three dated tasks whose latest start read about 42 to 45 hours later with the ways (before PL6b). */
const BIG = new Set(['seed 128 t14', 'seed 135 shaped t2', 'seed 194 shaped t13']);
const BIG_SEEN = [];
const deps = { getSettings: () => ({ horizonDays: 7 }), makeId: () => 'x' };

function room(seed, day) {
  const label = `seed ${seed}${day ? ' shaped' : ''}`;
  const input = scenario(seed, { with: { hard: 0.5, earliest: 0.15, done: 0.15 }, rules: true, ...(day ? { day } : {}) });
  const r = seeded(seed * 7727 + (day ? 3 : 0));
  L.tally('cases');
  const { events, places } = located(input, r);

  // PL1: the case's events stored with their typed travel and a location, nothing remembered.
  db.prepare('DELETE FROM events').run();
  db.prepare('DELETE FROM places').run();
  const insert = db.prepare(`INSERT INTO events (id, title, start_ts, end_ts, created_at, travel_before_minutes, travel_after_minutes, travel_set, location)
    VALUES (@id, @title, @start_ts, @end_ts, 1, @travel_before_minutes, @travel_after_minutes, @travel_set, @location)`);
  const stored = input.events.map((e, i) => ({ id: e.id, title: e.title, start_ts: e.start_ts, end_ts: e.end_ts, travel_before_minutes: e.travel_before_minutes ?? 0,
    travel_after_minutes: e.travel_after_minutes ?? 0, travel_set: (e.travel_before_minutes ?? 0) > 0 || (e.travel_after_minutes ?? 0) > 0 ? 1 : 0, location: events[i].location }));
  for (const e of stored) insert.run(e);
  L.check('PL1 nothing remembered, nothing different', label, () => {
    const read = planInput(db, input.now, deps);
    const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    assert.deepEqual([...read.events].sort(byId), stored.map((e) => ({ id: e.id, title: e.title, start_ts: e.start_ts, end_ts: e.end_ts })).sort(byId));
    const rows = (xs) => xs.map((b) => `${b.event_id} ${b.start_ts} ${b.end_ts}`).sort();
    assert.deepEqual(rows(read.busy.filter((b) => b.type === 'travel')), rows(stored.flatMap(buffersOf)));
  });

  // PL6a: a remembered way gives the planner exactly the input the same numbers typed give.
  const derived = waysOf(events, places);
  for (const d of [db, twin]) writeProfile(d, { values: { day_shape: Boolean(day) } }, { now: 1 });
  db.prepare('DELETE FROM events').run();
  twin.prepare('DELETE FROM events').run();
  const remembered = db.prepare(`INSERT INTO places (key, label, before_minutes, after_minutes, created_at, updated_at)
    VALUES (@key, @label, @before_minutes, @after_minutes, 1, 1)`);
  for (const row of places.values()) remembered.run(row);
  const typedIn = twin.prepare(`INSERT INTO events (id, title, start_ts, end_ts, created_at, travel_before_minutes, travel_after_minutes, travel_set, location)
    VALUES (@id, @title, @start_ts, @end_ts, 1, @travel_before_minutes, @travel_after_minutes, @travel_set, @location)`);
  for (const e of events) {
    insert.run(e);
    typedIn.run({ ...e, travel_before_minutes: derived.get(e.id).before_minutes, travel_after_minutes: derived.get(e.id).after_minutes, travel_set: 1 });
  }
  L.check('PL6a remembered equals typed', label, () => assert.deepEqual(planInput(db, input.now, deps), planInput(twin, input.now, deps)));

  // The case with the ways, and with none.
  const others = (input.busy ?? []).filter((b) => b.type !== 'travel');
  const ways = travelOf(events, places);
  L.tally('travel rows with', ways.length);
  const withWays = { ...input, busy: [...others, ...ways].sort((a, b) => a.start_ts - b.start_ts || a.end_ts - b.end_ts) };
  const without = { ...input, busy: others };
  const plan = planSchedule(withWays);
  const plain = planSchedule(without);

  L.check('PL5 nothing is planned inside a way', label, () => {
    for (const b of plan.blocks) {
      const inside = ways.filter((w) => b.start_ts < w.end_ts && b.end_ts > w.start_ts);
      assert.deepEqual(inside, [], `${b.task_id} ${(b.start_ts - input.now) / MIN} to ${(b.end_ts - input.now) / MIN}`);
    }
  });
  const read = obligationsOf(withWays, plan);
  const readPlain = obligationsOf(without, plain);
  // M2 (d), PL6b as asked ("each latest start said is one the planner makes the date from"), measured
  // with the ways and without: from each latest start said (checked, not an estimate), does the whole
  // planner, the rest of the plan kept where it is (obligations.js confirmLatestWhy), meet the date?
  // Kept: it meets it from there (`confirmed` at or after it, or `later_also_meets`); not kept: it
  // finds a start only earlier (`confirmed` before it) or none (`none_back`). Every third seed only:
  // each answer is up to fifteen whole plans, and the whole corpus took the file from 8 s to 18 s.
  for (const [name, inp, pl, rows] of seed % 3 ? [] : [['with', withWays, plan, read], ['without', without, plain, readPlain]]) {
    for (const o of rows) {
      if (o.deadline_ts == null || o.latest_start == null || o.estimated) continue;
      const { at, why } = confirmLatestWhy(inp, pl, inp.tasks.find((t) => t.id === o.id), o.latest_start);
      const kept = why === 'later_also_meets' || (why === 'confirmed' && at >= o.latest_start);
      if (name === 'with') L.tally('latest starts said');
      M2.said[name] += 1;
      if (!kept) M2.notKept[name] += 1;
      // Phase 12b E3, M-E3 (b): by population. A soft date's last call is never wanted; an at-risk or
      // behind row's plan already misses that date; the last call rings only for the third.
      const population = o.deadline_kind !== 'hard' ? 'soft' : o.state === 'at_risk' || o.state === 'behind' ? 'at risk'
        : (o.state === 'protected' || o.state === 'due_to_start') && o.latest_start > inp.now && o.remaining_minutes > 0 ? 'last call' : 'other';
      const split = (M2.split[`${name} ${population}`] ??= { said: 0, notKept: 0 });
      split.said += 1;
      if (!kept) split.notKept += 1;
      if (name === 'with') L.tally(`latest starts said: ${population}`);
      const k = `${name} ${why}${why === 'confirmed' ? (at === o.latest_start ? ' at it' : at > o.latest_start ? ' later' : ' earlier') : ''}`;
      M2.whys[k] = (M2.whys[k] ?? 0) + 1;
    }
  }
  for (const o of read) {
    if (!BIG.has(`${label} ${o.id}`)) continue;
    const task = withWays.tasks.find((t) => t.id === o.id);
    const p = readPlain.find((x) => x.id === o.id);
    const at = (t) => (t == null ? null : (t - input.now) / MIN);
    const one = (inp, pl, row) => ({ walk: at(walksOf(inp, pl).exact.get(o.id)?.start), latest: at(row.latest_start), planned: at(row.planned_start),
      follows_plan: Boolean(row.follows_plan), estimated: Boolean(row.estimated), confirmed: ((c) => `${c.why} ${at(c.at)}`)(confirmLatestWhy(inp, pl, task, o.latest_start)),
      own: ((c) => `${c.why} ${at(c.at)}`)(confirmLatestWhy(inp, pl, task, row.latest_start)) });
    BIG_SEEN.push(`${label} ${o.id}: with ${JSON.stringify(one(withWays, plan, o))}; without ${JSON.stringify(one(without, plain, p))}`);
  }
  const samePlan = obligationsOf(without, plan);
  for (const o of read) {
    if (o.deadline_ts == null) continue;
    const p = readPlain.find((x) => x.id === o.id);
    L.tally('dated tasks');
    M2.dated += 1;
    const earliest = (t) => t ?? -Infinity;
    if (earliest(o.latest_start) > earliest(p.latest_start)) {
      M2.latestLater += 1;
      // Which: made with the ways where the plan without them misses the date, or a later number.
      if (p.latest_start == null) M2.madeOnlyWith += 1;
      else M2.laterBy.push((o.latest_start - p.latest_start) / MIN);
    }
    // The same plan read with and without the ways (the reading alone, not the planner's other choices).
    const q = samePlan.find((x) => x.id === o.id);
    if (earliest(o.latest_start) > earliest(q.latest_start)) M2.samePlanLater.push(`${q.latest_start == null ? 'none' : (o.latest_start - q.latest_start) / MIN} (${label} ${o.id})`);
    if (o.recommended_start != null && p.recommended_start != null && o.recommended_start > p.recommended_start) {
      M2.recommendedLater += 1;
      if (ways.some((w) => w.start_ts <= input.now && w.end_ts > input.now)) M2.insideAWay += 1;
    }
  }
  // M2 (c): the leave rows wanted with and without, by key: how many differ in level.
  const facts = (inp, pl, obl) => ({ input: inp, plan: pl, obligations: obl, unknowns: [], lead: 5 * MIN, session: null, resting: {}, unattended: new Set(), waiting: [], waits: new Map() });
  const leaves = (rows) => new Map(rows.filter((w) => w.kind === 'leave').map((w) => [w.key, w.level]));
  const was = leaves(wantedNudges(facts(without, plain, readPlain)));
  for (const [key, level] of leaves(wantedNudges(facts(withWays, plan, read)))) {
    if (!was.has(key)) continue;
    L.tally('leave rows');
    M2.leaves += 1;
    if (was.get(key) !== level) M2.levelDiffers += 1;
  }
  // PL8: with no place remembered, where events are changes no travel row.
  L.check('PL8 location alone changes nothing', label, () => {
    if (!events.some((e) => e.location)) return NOT_JUDGED;
    assert.deepEqual(travelOf(events, new Map()), travelOf(events.map((e) => ({ ...e, location: null })), new Map()));
  });
}

test(`what a remembered way moves, over the plan corpus (seeds 1 to ${SEEDS}, both shapes)`, () => {
  for (let seed = 1; seed <= SEEDS; seed++) for (const day of [undefined, {}]) room(seed, day);
  const share = (n, of) => `${n} of ${of} (${((100 * n) / Math.max(1, of)).toFixed(1)}%)`;
  const by = [...M2.laterBy].sort((x, y) => x - y);
  console.log(`M2: (a) dated tasks whose latest start is later with the ways ${share(M2.latestLater, M2.dated)}: made only with them (none without) ${M2.madeOnlyWith}, `
    + `a later number ${by.length} (minutes: ${by.join(', ')}); the same plan read without the ways: later ${M2.samePlanLater.length} (${M2.samePlanLater.join(', ')}); (b) whose recommended start is later ${share(M2.recommendedLater, M2.dated)}, `
    + `of those with now inside a way ${share(M2.insideAWay, M2.recommendedLater)}; (c) leave rows whose level differs ${share(M2.levelDiffers, M2.leaves)}`);
  console.log(`M2 (d): latest starts said that the whole planner does not keep: with the ways ${share(M2.notKept.with, M2.said.with)}, without ${share(M2.notKept.without, M2.said.without)}; by answer ${JSON.stringify(M2.whys)}`);
  console.log(`M2 (d) by population: ${Object.entries(M2.split).sort().map(([k, v]) => `${k} ${share(v.notKept, v.said)}`).join('; ')}`);
  console.log(`the three far-later latest starts (minutes from now; confirmed: confirmLatest at the with-ways latest start):\n${BIG_SEEN.join('\n')}`);
  console.log(`tallies: ${JSON.stringify(Object.fromEntries(TALLIES.map((t) => [t, L.count(t)])))}`);
  const broken = L.broken();
  assert.equal(broken.length, 0, `${broken.length} rules break:\n${broken.join('\n')}`);
  for (const name of L.names()) L.expect(name);
});

/** Floors, a little under the measured run (in parentheses). */
const FLOORS = {
  cases: 600, // (600)
  'events at a remembered place': 7000, // (7767)
  'events at a place not known': 2500, // (2757)
  'travel rows with': 11000, // (12360)
  'dated tasks': 3000, // (3386)
  'leave rows': 4000, // (4392)
  'latest starts said': 400, // (426)
};

test('the corpus is not trivial', (t) => {
  if (process.env.ROOM_SEEDS) return t.skip('a run of other than the default seeds is not held to the floors');
  for (const [name, floor] of Object.entries(FLOORS)) assert.ok(L.count(name) >= floor, `${name}: ${L.count(name)} < ${floor}`);
});

test('every rule is judged on the cases it was judged on before', (t) => {
  if (process.env.ROOM_SEEDS) return t.skip('a run of other than the default seeds is not recorded');
  checkRuleCounts('places-room', L, TALLIES);
});
