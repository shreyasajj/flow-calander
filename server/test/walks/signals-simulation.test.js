process.env.TZ = 'UTC'; // The simulated weeks are written on the UTC clock.
// Unit: six weeks of mornings, simulated (docs/superpowers/plans/2026-12-20-phase-12b.md, B6, W1 to
// W7). An in-memory database, day shape on, the real store (takeSignals, judgeStart), scheduler, day
// start, undo and nudge pass, the tick's jobs in their order, the test's own clock, a seeded owner and
// a seeded house. Eight worlds: none, each one, each two and all three of bed, phone and computer
// wired. The owner wakes between 6:30 and 12:00 (the profile's night ends at 7:00); each wired device
// fires 0 to 25 minutes after. Twice a week the phone is picked up in the night; twice a week Home
// Assistant sends every state again (a replay); once a week after a night down, with the restart's
// time; one day a week nothing is sent; presence flaps daily and the owner is out from noon twice a
// week; once a week the laptop and the phone at 3 PM on a day not started; once a week a sensor's
// start is undone; once a week "good morning" an hour after one. Beside each world runs its twin, fed
// no reading at all, whose owner starts by button at the instants the world was started by readings
// (and undoes as the world's owner does). On the week's "good morning" day the twin's start at that
// instant is the same act as the world's (startMyDay, source signals, by the system, under its class),
// fed no reading, so that the owner's word replaces it in both: a button's start is never replaced, and
// an undo then a start gives back the plan before (it is not a replace). The test knows what it generated:
// that is its judge (the ledger computes the waking hours and pairs itself; it calls no rule of
// signals.js). SIM_WEEKS and SIM_WORLDS shorten it while building.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulate, WORLDS, WEEKS, DAYS, MIN } from '../support/signals-sim.js';

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};

test('six simulated weeks: two devices start the day, a phone alone never does (W1 to W7)', () => {
  const all = WORLDS.map((wired, i) => simulate(i, wired));
  const violations = all.flatMap((f) => f.violations);
  const mornings = all.flatMap((f) => f.mornings);
  const two = mornings.filter((m) => m.devices >= 2 && m.kind === 'morning');
  const self = two.filter((m) => m.started !== null && m.started === m.pair);
  const distance = self.map((m) => (m.started - m.wake) / MIN);
  const w7 = all.flatMap((f) => f.w7);
  const w6 = all.flatMap((f) => f.w6);
  const figures = {
    worlds: WORLDS.length, days: DAYS, sensor_starts: all.reduce((n, f) => n + f.starts.length, 0), sg2_compared: all.reduce((n, f) => n + f.sg2, 0),
    two_device_mornings: two.length, started_by_itself: self.length, share: two.length ? Math.round((1000 * self.length) / two.length) / 10 : null,
    pair_outside_20_min: two.filter((m) => m.pair === null).length, minutes_from_waking: { median: median(distance), worst: distance.length ? Math.max(...distance) : null },
    w7_starts: w7.length, w7_inside: w7.filter((x) => x.inside).length, w4: all.flatMap((f) => f.w4).length, days_compared_with_no_sensor: all.reduce((n, f) => n + f.silentChecked, 0), w6_days_differing: w6.length,
  };
  console.log(`M2 ${JSON.stringify(figures)}`);
  assert.deepEqual(violations, []);
  assert.deepEqual(w6, [], 'W6: sounding deliveries per day equal the twin\'s');
  // Not trivial.
  assert.ok(figures.sensor_starts >= 60 * WEEKS / 6, `${figures.sensor_starts} sensor starts`);
  assert.ok(figures.w4 >= 2 * WEEKS * (WORLDS.length > 4 ? 2 : 0) || WORLDS.length < 5);
  assert.ok(figures.w7_starts >= 1 || WORLDS.length < 5);
});
