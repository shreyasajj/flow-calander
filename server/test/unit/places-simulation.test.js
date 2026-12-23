process.env.TZ = 'UTC'; // The simulated weeks are written on the UTC clock.
// Unit: six weeks of a calendar, simulated (docs/superpowers/plans/2026-12-19-phase-12.md, Task 7,
// W1 to W6). An in-memory database, the real sync apply (fed occurrences directly, no network), the
// store calls of the event routes, the tick's jobs in their order (calendar, plan, nudges), a seeded
// owner and the test's own clock. The calendar: five made-up places recurring through six weeks,
// three to six located events a week, two online meetings a week, one place respelled in week four,
// one new place in week five. The owner reads Today every hour of the day; the first time it shows
// "Add the way there" for a place (way_unknown), gives the event its travel; once gives a one-off
// number; once changes a place's number. A twin world, fed the same calendar, has every way typed on
// its event instead (W6). The test knows what it generated: that is its judge.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { reuseStatements } from '../support/statements.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan, replanIfDue, actOn, planInput } from '../../src/scheduler.js';
import { writeProfile } from '../../src/profile.js';
import { applySync } from '../../src/sync-apply.js';
import { statedTravel, writeImportedTravel, setPlace } from '../../src/places-store.js';
import { tickNudges } from '../../src/nudge-store.js';
import { readToday } from '../../src/today.js';
import { seeded } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 7 January 2030, 00:00 UTC. */
const START = Date.UTC(2030, 0, 7);
const WEEKS = 6;
const SEED = 12;

/** The places, as the calendar spells them, and the way there the owner knows for each. */
const PLACES = {
  dental: { text: 'Greenway Dental, 4 Mill Lane', way: [40, 30] },
  office: { text: 'Harbour Offices, Room 2', way: [20, 15] },
  physio: { text: 'Riverside Physio, Unit 3', way: [25, 25] },
  // Week four on: the calendar spells it without the comma (another text, another place).
  physio2: { text: 'Riverside Physio Unit 3', way: [25, 25] },
  school: { text: 'Hillcrest School Hall', way: [15, 15] },
  library: { text: 'Northgate Library', way: [30, 20] },
  // Week five on.
  studio: { text: 'Old Mill Studio', way: [35, 10] },
};
const ONLINE = ['https://meet.example/abc-defg', 'Online'];
/** The one change of a place's number (week four, Monday 8 AM), and the one one-off (week three, at the dental place). */
const CHANGE = { place: 'office', at: START + 21 * DAY + 8 * H, way: [30, 15] };
const ONE_OFF = { place: 'dental', week: 2, way: [60, 30] };

/** The six weeks of the calendar: { uid, title, start, end, place (a key of PLACES) | null, online, week }. */
function calendar() {
  const rand = seeded(SEED);
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const out = [];
  let n = 0;
  for (let week = 0; week < WEEKS; week += 1) {
    const physio = week >= 3 ? 'physio2' : 'physio';
    const here = ['dental', 'office', physio, 'school', 'library', ...(week >= 4 ? ['studio'] : [])];
    // Each place at least every other week; the respelled and the new one every week they exist.
    const must = [[['dental', 'office', 'physio'], ['school', 'library', 'dental']][week % 2], week >= 3 ? ['physio2'] : [], week >= 4 ? ['studio'] : []].flat();
    const count = Math.max(must.length, 3 + Math.floor(rand() * 4));
    const located = [...new Set(must)];
    while (located.length < count) located.push(pick(here));
    // A weekday and an hour from 9:30 to 16:30, three hours from any other event that day (no two back to back).
    const taken = [];
    const slot = () => {
      for (;;) {
        const day = Math.floor(rand() * 5);
        const hour = 9 + Math.floor(rand() * 8);
        if (!taken.some((t) => t.day === day && Math.abs(t.hour - hour) < 3)) {
          taken.push({ day, hour });
          return START + (week * 7 + day) * DAY + hour * H + 30 * MIN;
        }
      }
    };
    for (const place of located) {
      const start = slot();
      out.push({ uid: `ev${++n}:${start}`, title: `Visit ${n}`, start, end: start + H, place, online: false, week });
    }
    for (const link of ONLINE) {
      const start = slot();
      out.push({ uid: `ev${++n}:${start}`, title: `Call ${n}`, start, end: start + H, place: null, online: link, week });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** The feed as the calendar serves it at `now`: everything, the respelled place spelled anew from week four, the new place from week five. */
const feedAt = (events, now) => events.filter((e) => e.place !== 'studio' || now >= START + 28 * DAY)
  .filter((e) => (e.place === 'physio2' ? now >= START + 21 * DAY : true))
  .map((e) => ({ uid: e.uid, title: e.title, start: e.start, end: e.end, location: e.online || PLACES[e.place].text }));

function world() {
  const db = reuseStatements(new Database(':memory:'));
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  writeProfile(db, { values: { day_shape: false } }, { now: 0 });
  let n = 0;
  const deps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: () => `id${String(++n).padStart(6, '0')}`, emit: () => {}, actor: 'user' };
  db.prepare("INSERT INTO calendar_sources (id, name, type, url, created_at) VALUES ('cal', 'Mine', 'ics', 'http://calendar.test/feed.ics', 1)").run();
  db.prepare("INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, created_at) VALUES ('t1', 'Quarterly report', 'work', 2400, 30, 1), ('t2', 'Garden', 'personal', 1200, 30, 1)").run();
  replan(db, 'test', START, deps, { inputsChanged: true });
  const source = db.prepare("SELECT * FROM calendar_sources WHERE id = 'cal'").get();
  return {
    db,
    deps,
    sync(occurrences, now) {
      const changed = applySync(db, now, deps, source, occurrences, null);
      if (changed) replan(db, 'calendar.synced', now, deps, { inputsChanged: true });
      return changed;
    },
    tick(now) {
      replanIfDue(db, now, deps);
      tickNudges(db, now, deps, { log: () => {} });
    },
    eventByUid: (uid) => db.prepare('SELECT * FROM events WHERE external_uid = ?').get(uid),
    /** Sounding deliveries per day index. */
    sounding() {
      const rows = db.prepare("SELECT n.sent_at FROM nudge_deliveries d JOIN nudges n ON n.id = d.nudge_id WHERE n.quiet = 0 AND d.status = 'sent'").all();
      const days = new Array(WEEKS * 7).fill(0);
      for (const r of rows) days[Math.floor((r.sent_at - START) / DAY)] += 1;
      return days;
    },
    close: () => db.close(),
  };
}

/** The owner's travel given to an imported event, as PATCH /api/events/:id does it. → the reply's place */
function give(w, now, event, [before, after]) {
  const body = { travel_before_minutes: before, travel_after_minutes: after };
  const stated = statedTravel(body, event, body);
  const { value } = actOn(w.db, { actor: 'user', verb: 'event.update', summary: 'travel', entity: { type: 'event', id: event.id }, images: false, whyNot: 'calendar' },
    () => writeImportedTravel(w.db, now, event, stated), { makeId: w.deps.makeId, now: () => now });
  replan(w.db, 'event.changed', now, w.deps, { inputsChanged: true });
  return value;
}

/** The planner's travel rows, by event id: [before, after] minutes. */
function waysIn(db, now, deps) {
  const out = new Map();
  for (const b of planInput(db, now, deps).busy.filter((x) => x.type === 'travel')) {
    const e = db.prepare('SELECT start_ts, end_ts FROM events WHERE id = ?').get(b.event_id);
    const way = out.get(b.event_id) ?? [0, 0];
    if (b.end_ts === e.start_ts) way[0] = (b.end_ts - b.start_ts) / MIN;
    else way[1] = (b.end_ts - b.start_ts) / MIN;
    out.set(b.event_id, way);
  }
  return out;
}

const run = {};

before(() => {
  const events = calendar();
  const main = world();
  const twin = world();
  const known = new Map(); // place key of PLACES → its number, as the owner gave it (the test's ledger)
  const own = new Map(); // uid → the numbers typed on that event
  const typed = [];
  const shown = []; // every read of Today that showed "Add the way there": { at, uid, place }
  const onlineShown = [];
  const seenAt = new Map(); // uid → the planner's way just before it starts
  const breaches = [];
  const unequal = [];
  let oneOffDone = false;
  let changeDone = false;
  let oldPlace = null;
  let lastFeed = '';
  let prevBlocks = null;
  const ticks = [];
  for (let now = START; now < START + WEEKS * 7 * DAY; now += ((now - START) % DAY >= 6 * H && (now - START) % DAY < 22 * H ? 15 * MIN : H)) ticks.push(now);
  for (const now of ticks) {
    let acted = false;
    // The calendar, every hour (and at once).
    let synced = false;
    if ((now - START) % H === 0) {
      const feed = feedAt(events, now);
      const text = JSON.stringify(feed);
      if (text !== lastFeed) {
        synced = main.sync(feed, now) || synced;
        twin.sync(feed, now);
        lastFeed = text;
      }
    }
    // The owner, once an hour from 7 AM to 9 PM: reads Today, and answers what it asks.
    const hour = ((now - START) % DAY) / H;
    if (Number.isInteger(hour) && hour >= 7 && hour <= 21) {
      const next = readToday(main.db, now, main.deps).next_commitment;
      const generated = next && events.find((e) => e.uid === main.db.prepare('SELECT external_uid FROM events WHERE id = ?').get(next.id)?.external_uid);
      if (generated?.online && (next.way_unknown || next.location)) onlineShown.push(generated.uid);
      if (next?.way_unknown) {
        shown.push({ at: now, uid: generated.uid, place: generated.place });
        const reply = give(main, now, main.eventByUid(generated.uid), PLACES[generated.place].way);
        typed.push({ at: now, kind: 'first', place: generated.place, learned: reply?.learned });
        own.set(generated.uid, PLACES[generated.place].way);
        if (reply?.learned) known.set(generated.place, PLACES[generated.place].way);
        acted = true;
      }
      // The one-off: the first event at the dental place in week three, given an hour before it.
      const oneOff = !oneOffDone && events.find((e) => e.place === ONE_OFF.place && e.week === ONE_OFF.week && e.start - now <= 2 * H && e.start > now);
      if (oneOff) {
        const reply = give(main, now, main.eventByUid(oneOff.uid), ONE_OFF.way);
        typed.push({ at: now, kind: 'one-off', place: oneOff.place, uid: oneOff.uid, differs: reply?.differs });
        own.set(oneOff.uid, ONE_OFF.way);
        oneOffDone = true;
        acted = true;
      }
    }
    // The one change of a place's number.
    if (!changeDone && now >= CHANGE.at) {
      const key = main.db.prepare('SELECT key FROM places WHERE label = ?').get(PLACES[CHANGE.place].text).key;
      oldPlace = main.db.prepare("SELECT * FROM places WHERE label = ?").get(PLACES.physio.text);
      setPlace(main.db, now, main.deps, { key, before_minutes: CHANGE.way[0], after_minutes: CHANGE.way[1] }, { actor: 'user' });
      typed.push({ at: now, kind: 'change', place: CHANGE.place });
      known.set(CHANGE.place, CHANGE.way);
      changeDone = true;
      acted = true;
    }
    // The twin: every way typed on its event, as main has it now.
    if (synced || acted) {
      const ways = waysIn(main.db, now, main.deps);
      let changed = false;
      for (const e of main.db.prepare('SELECT id, external_uid FROM events').all()) {
        const [before, after] = ways.get(e.id) ?? [0, 0];
        changed = twin.db.prepare('UPDATE events SET travel_before_minutes = ?, travel_after_minutes = ?, travel_set = 1 WHERE external_uid = ? AND (travel_before_minutes <> ? OR travel_after_minutes <> ? OR travel_set = 0)')
          .run(before, after, e.external_uid, before, after).changes > 0 || changed;
      }
      if (changed) replan(twin.db, 'event.changed', now, twin.deps, { inputsChanged: true });
    }
    main.tick(now);
    twin.tick(now);
    // W1, W3, W4: the planner's way of each event at the last tick before it starts.
    const ways = waysIn(main.db, now, main.deps);
    for (const e of events.filter((x) => x.start > now && x.start - now <= 15 * MIN)) {
      const row = main.eventByUid(e.uid);
      if (row) seenAt.set(e.uid, ways.get(row.id) ?? [0, 0]);
    }
    // W5: no unpinned block inside a way the test computes (its own numbers), and the blocks ahead as they were across a tick nothing preceded.
    const blocks = main.db.prepare('SELECT task_id, start_ts, end_ts, locked FROM schedule_blocks ORDER BY start_ts').all();
    for (const e of events) {
      const row = main.eventByUid(e.uid);
      if (!row) continue;
      const [before, after] = own.get(e.uid) ?? (e.place ? known.get(e.place) : null) ?? [0, 0];
      for (const [from, to] of [[e.start - before * MIN, e.start], [e.end, e.end + after * MIN]]) {
        if (to > from) for (const b of blocks) if (!b.locked && b.start_ts < to && b.end_ts > from) breaches.push({ at: now, uid: e.uid, block: b });
      }
    }
    // Every block that was ahead at the last tick is where it was, across a tick nothing preceded. (The
    // work of a block that ended unreported is planned again, later: a block may be added, none moves.)
    const key = (x) => `${x.task_id} ${x.start_ts} ${x.end_ts}`;
    const now2 = new Set(blocks.map(key));
    if (prevBlocks !== null && !synced && !acted && prevBlocks.some((x) => x.start_ts > now && !now2.has(key(x)))) unequal.push(now);
    prevBlocks = blocks;
  }
  Object.assign(run, { events, main, twin, typed, shown, onlineShown, seenAt, breaches, unequal, oldPlace, known, own, ticks: ticks.length });
  run.mainSounding = main.sounding();
  run.twinSounding = twin.sounding();
  run.places = main.db.prepare('SELECT * FROM places ORDER BY label').all();
});
after(() => {
  run.main?.close();
  run.twin?.close();
});

/** The places the calendar met in six weeks (a respelling is another text). */
const met = () => [...new Set(run.events.filter((e) => e.place).map((e) => e.place))];

test('W1: travel typed in six weeks = the places met + the one-off + the one change; every other located event had its way with nothing typed', () => {
  if (process.env.PLACES_SIM_SEEN) console.log(JSON.stringify({ main: run.mainSounding.join(''), twin: run.twinSounding.join(''), ticks: run.ticks, events: run.events.length, typed: run.typed.length, shown: run.shown.length, sounding: run.mainSounding.reduce((a, b) => a + b, 0) }));
  assert.equal(met().length, 7);
  assert.equal(run.typed.length, met().length + 2, JSON.stringify(run.typed));
  assert.deepEqual(run.typed.filter((t) => t.kind === 'first').map((t) => t.learned), met().map(() => true), 'each first answer taught its place');
  for (const e of run.events.filter((x) => x.place)) {
    const expected = run.own.get(e.uid) ?? (e.place === CHANGE.place && e.start >= CHANGE.at ? CHANGE.way : PLACES[e.place].way);
    assert.deepEqual(run.seenAt.get(e.uid), expected, `${e.uid} at ${e.place}`);
  }
  const untyped = run.events.filter((x) => x.place && !run.own.has(x.uid));
  assert.ok(untyped.length >= 15, `${untyped.length} located events went by their place with nothing typed`);
  for (const e of run.events.filter((x) => x.online)) assert.deepEqual(run.seenAt.get(e.uid), [0, 0], `${e.uid} online`);
});

test('W2: "Add the way there" was shown for each place until answered and never after; never for an online meeting', () => {
  assert.deepEqual(run.shown.map((s) => s.place).sort(), met().sort(), 'once per place: the owner answered at once');
  for (const s of run.shown) assert.ok(!run.shown.some((o) => o.place === s.place && o.at > s.at), `${s.place} shown after its answer`);
  assert.deepEqual(run.onlineShown, []);
});

test('W3: after the respelling the new spelling had no way until typed once; the old place is untouched', () => {
  const first = run.shown.find((s) => s.place === 'physio2');
  assert.ok(first && first.at >= START + 21 * DAY);
  const old = run.places.find((p) => p.label === PLACES.physio.text);
  assert.deepEqual(old, run.oldPlace, 'the old place as it was');
  assert.deepEqual([old.before_minutes, old.after_minutes], PLACES.physio.way);
  assert.ok(run.places.some((p) => p.label === PLACES.physio2.text));
});

test('W4: the one-off number stayed on its event; the next event at that place had the place\'s number', () => {
  const oneOff = run.typed.find((t) => t.kind === 'one-off');
  assert.equal(oneOff.differs, true);
  assert.deepEqual(run.seenAt.get(oneOff.uid), ONE_OFF.way);
  const start = run.events.find((e) => e.uid === oneOff.uid).start;
  const next = run.events.find((e) => e.place === ONE_OFF.place && e.start > start);
  assert.deepEqual(run.seenAt.get(next.uid), PLACES[ONE_OFF.place].way);
  assert.deepEqual(run.places.filter((p) => p.label === PLACES.dental.text).map((p) => [p.before_minutes, p.after_minutes]), [PLACES.dental.way]);
});

test('W5: at every tick no unpinned block lies inside a way; no block ahead moves across a tick nothing preceded', () => {
  assert.deepEqual(run.breaches.slice(0, 3), []);
  assert.deepEqual(run.unequal.slice(0, 3), []);
});

test('W6: sounding deliveries per day equal those of the twin world where every way was typed on its event', () => {
  // Floor from the seeded run (14 sounding in six weeks: a leave sounds only where its context lets it).
  assert.ok(run.mainSounding.reduce((a, b) => a + b, 0) >= 12, 'the leaves were said');
  assert.deepEqual(run.mainSounding, run.twinSounding);
});
