process.env.TZ = 'UTC'; // These examples are written on the UTC clock.
// Unit: Reset My Day in the planner (docs/SCHEDULING.md §9): `rebuildDay.ahead` lets go of every
// unpinned block of the day, begun or ahead, and plans the rest of the day again from now.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';
import { placements } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const MONDAY = Date.UTC(2030, 0, 7);
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;
const allOff = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: false, start: '09:00', end: '17:00' }]));
const weekdays = (start, end) => ({ ...allOff, ...Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, { enabled: true, start, end }])) });
const settings = { horizonDays: 7, workHours: weekdays('09:00', '17:00'), personalHours: weekdays('18:00', '20:00') };

let n = 0;
const task = (over = {}) => ({
  id: `t${++n}`, title: `Task ${n}`, priority: 'medium', status: 'todo', category: 'work',
  duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: 1, ...over,
});
const plan = (input) => planSchedule({ ...input, makeId: () => `b${++n}` });

// Work 09:00–17:00 on weekdays, a personal evening 17:30–23:30 at 65%, sleep 23:30–07:30, days from 04:00.
const shape = { focus: { preferred: 90, min: 25, max: 120 }, recovery: { minutes: 15, min: 10 }, smallTask: 15, transition: { sameContext: 0, fallback: 15, pairs: {} } };
const win = (area, start_ts, end_ts) => ({ start_ts, end_ts, area, discretionary: false });
const shaped = {
  windows: Array.from({ length: 8 }, (_, d) => [...(d < 5 ? [win('work', at(d, 9), at(d, 17))] : []), win('personal', at(d, 17, 30), at(d, 23, 30))]).flat(),
  busy: Array.from({ length: 8 }, (_, d) => ({ start_ts: at(d, 23, 30), end_ts: at(d + 1, 7, 30), type: 'sleep' })),
  days: Array.from({ length: 8 }, (_, d) => ({ day: `d${d}`, from: at(d, 4), to: at(d + 1, 4), percent: 65 })),
  shape, events: [], settings,
};
const today = { from: at(0, 4), to: at(1, 4) };
const tasks = [
  task({ id: 'report', title: 'Report', duration_minutes: 300, created_at: 1 }),
  task({ id: 'review', title: 'Review', duration_minutes: 240, created_at: 2 }),
  task({ id: 'garden', title: 'Garden', category: 'personal', duration_minutes: 600, created_at: 3 }),
];
/** The plan made at 09:00, stored as the server stores it at `now` (ended blocks are gone), with `pin` pinned. */
const storedAt = (base, now, { pin = () => false, list = tasks } = {}) => {
  const before = plan({ ...base, tasks: list, now: at(0, 9) });
  const blocks = before.blocks.filter((b) => b.end_ts > now).map((b) => (pin(b) ? { ...b, locked: 1 } : b));
  return { before, stored: { previous: blocks, previousShape: before.shape, past: before.past, previousRelaxed: before.relaxed } };
};
const reset = (base, now, options = {}) => {
  const { before, stored } = storedAt(base, now, options);
  const input = { ...base, tasks: options.list ?? tasks, ...stored, now };
  return { before, stored, after: plan({ ...input, rebuildDay: { ...today, ahead: true } }), ordinary: plan(input) };
};
const on = (r, id, from, to) => r.blocks.filter((b) => b.task_id === id && b.start_ts >= from && b.start_ts < to);
const minutes = (list) => list.reduce((sum, b) => sum + (b.end_ts - b.start_ts) / MIN, 0);

test('at 15:00 with a morning not done: the evening holds its share and the rest goes to tomorrow', () => {
  const { stored, after } = reset(shaped, at(0, 15));
  assert.ok(stored.previous.some((b) => b.start_ts > at(0, 15) && b.start_ts < at(0, 17)), 'the stored plan had work ahead today');
  assert.equal(after.blocks.some((b) => b.start_ts < at(0, 15)), false, 'nothing before now');
  // 65% of the six hours of the evening, to the quarter hour.
  assert.equal(minutes(on(after, 'garden', at(0, 17, 30), today.to)), 225);
  assert.equal(after.blocks.some((b) => b.end_ts > at(0, 23, 30) && b.start_ts < today.to), false, 'nothing at night');
  // One session of 90 minutes fits from now (its break leaves 15 minutes, less than a block); what
  // is left of the morning's work is on Tuesday.
  assert.equal(minutes(after.blocks.filter((b) => b.task_id !== 'garden' && b.start_ts < today.to)), 90);
  assert.ok(minutes(after.blocks.filter((b) => b.task_id !== 'garden' && b.start_ts >= today.to && b.start_ts < at(2, 4))) > 0, 'work on Tuesday');
  assert.deepEqual(after.issues, []);
});

test('the block the plan thought in progress is let go and its task planned again from now', () => {
  const now = at(0, 10, 15);
  const { stored, after, ordinary } = reset(shaped, now);
  const running = stored.previous.find((b) => b.start_ts <= now && b.end_ts > now);
  assert.ok(running, 'a block in progress was stored');
  assert.ok(ordinary.blocks.some((b) => b.id === running.id && b.start_ts === running.start_ts), 'an ordinary replan keeps it');
  assert.equal(after.blocks.some((b) => b.start_ts === running.start_ts), false, 'the reset lets it go');
  assert.equal(after.blocks.some((b) => b.start_ts < now), false);
  assert.ok(after.blocks.some((b) => b.task_id === running.task_id && b.start_ts >= now && b.start_ts < today.to), 'its task is planned again today');
});

test('work still ahead today is planned again: an urgent task added since takes the first hours', () => {
  // Stored at 09:00: Report 09:00–…, Review after it. At 15:00 an urgent task due at 17:00 is added.
  const urgent = task({ id: 'urgent', title: 'Urgent', priority: 'asap', duration_minutes: 90, deadline_ts: at(0, 17), deadline_kind: 'hard', created_at: 9 });
  const now = at(0, 15);
  const { stored } = storedAt(shaped, now);
  const ahead = stored.previous.filter((b) => b.start_ts > now && b.start_ts < at(0, 17) && b.task_id !== 'garden');
  assert.ok(ahead.length > 0, 'work was planned ahead today');
  const input = { ...shaped, tasks: [...tasks, urgent], ...stored, now };
  const ordinary = plan(input);
  const after = plan({ ...input, rebuildDay: { ...today, ahead: true } });
  // An ordinary replan keeps the positions ahead and fits the urgent task where they are not.
  for (const b of ahead) assert.ok(ordinary.blocks.some((x) => x.id === b.id && x.start_ts === b.start_ts), `${b.id} kept by an ordinary replan`);
  // The reset lets them go: the urgent task is planned first, from now.
  assert.equal(Math.min(...after.blocks.filter((b) => b.task_id === 'urgent').map((b) => b.start_ts)), now);
  assert.equal(minutes(on(after, 'urgent', now, at(0, 17))), 90);
  for (const b of ahead) assert.equal(after.blocks.some((x) => x.id === b.id && x.start_ts === b.start_ts && x.end_ts === b.end_ts), false, `${b.id} let go`);
});

test('a pinned block at 17:30 stays and work is planned around it', () => {
  const pinned = (b) => b.task_id === 'garden' && b.start_ts === at(0, 17, 30);
  const { stored, after } = reset(shaped, at(0, 15), { pin: pinned });
  const pin = stored.previous.find((b) => b.locked);
  assert.ok(pin, 'the 17:30 block is pinned');
  assert.ok(after.blocks.some((b) => b.id === pin.id && b.start_ts === pin.start_ts && b.end_ts === pin.end_ts && b.locked));
  assert.equal(after.blocks.filter((b) => b.id !== pin.id && b.start_ts < pin.end_ts && b.end_ts > pin.start_ts).length, 0, 'nothing else inside it');
});

test("tomorrow's blocks keep their ids and times", () => {
  const { stored, after, ordinary } = reset(shaped, at(0, 15));
  const later = stored.previous.filter((b) => b.start_ts >= at(1, 17));
  assert.ok(later.length > 0);
  for (const b of later) {
    const kept = ordinary.blocks.some((x) => x.id === b.id && x.start_ts === b.start_ts);
    if (kept) assert.ok(after.blocks.some((x) => x.id === b.id && x.start_ts === b.start_ts && x.end_ts === b.end_ts), b.id);
  }
});

test('day shape off: today is planned again and every window may fill', () => {
  const plain = { events: [], settings };
  const now = at(0, 10, 15);
  const { stored, after, ordinary } = reset(plain, now);
  assert.ok(stored.previous.some((b) => b.start_ts <= now && b.end_ts > now), 'a block in progress was stored');
  assert.equal(after.blocks.some((b) => b.start_ts < now), false, 'the block in progress is let go');
  // From 10:15 (on the grid) the work hours fill to 17:00 and the evening to 20:00: no target.
  const todayWork = minutes(after.blocks.filter((b) => b.start_ts < today.to && b.start_ts < at(0, 17)));
  assert.equal(todayWork, 405);
  assert.equal(minutes(after.blocks.filter((b) => b.start_ts >= at(0, 18) && b.start_ts < today.to)), 120);
  // An ordinary replan keeps the block in progress, counted from 09:00.
  assert.equal(minutes(ordinary.blocks.filter((b) => b.start_ts < at(0, 17))), 480);
});

test('ahead: false is the day start it was', () => {
  for (const now of [at(0, 11, 40), at(0, 15), at(0, 16, 45)]) {
    const { stored } = storedAt(shaped, now);
    const input = { ...shaped, tasks, ...stored, now };
    const started = plan({ ...input, rebuildDay: today });
    const flagged = plan({ ...input, rebuildDay: { ...today, ahead: false } });
    assert.deepEqual(placements(flagged), placements(started));
    assert.deepEqual(flagged.shape, started.shape);
    assert.deepEqual(flagged.issues, started.issues);
  }
});

test('a reset with nothing to let go is an ordinary replan', () => {
  const { after, ordinary } = reset(shaped, at(0, 15), { pin: (b) => b.start_ts < today.to });
  assert.deepEqual(placements(after), placements(ordinary));
});
