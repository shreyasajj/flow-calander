process.env.TZ = 'UTC'; // The simulated weeks are written on the UTC clock.
// Unit: the simulated weeks of signals-simulation.test.js (test/support/signals-sim.js) with a computer
// asleep from Friday evening to Monday morning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulate, dayName } from '../support/signals-sim.js';

test('a weekend with the computer untouched: Monday\'s pair still starts the day', () => {
  // The computer is put to sleep on Friday evening and nothing is heard of it until Monday morning. A
  // morning lost is one where the owner made a pair inside the waking hours (bed or phone, and the
  // computer's change) and nothing started.
  const worlds = [['bed', 'computer'], ['phone', 'computer']];
  const all = worlds.map((wired, i) => simulate(100 + i, wired, { weekend: true }));
  const mondays = all.flatMap((f) => f.mornings).filter((m) => new Date(`${m.day}T12:00:00Z`).getUTCDay() === 1 && m.day !== dayName(0));
  const made = mondays.filter((m) => m.made);
  const lost = made.filter((m) => m.started === null);
  console.log(`a weekend with the computer untouched: Mondays ${mondays.length}, with a pair made ${made.length}, lost ${lost.length}: ${lost.map((m) => m.day).join(', ')}`);
  assert.deepEqual(all.flatMap((f) => f.violations), []);
  assert.ok(made.length >= 4, `${made.length} Mondays with a pair made`);
  assert.equal(lost.length, 0, `${lost.length} Mondays lost`);
});
