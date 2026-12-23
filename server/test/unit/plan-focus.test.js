process.env.TZ = 'UTC'; // These examples are written on the UTC clock.
// Unit: the planner holds a running focus session (planSchedule `session`): its block reaches until
// whatever its task has left, nothing else is planned inside it, and without one the plan is the
// plan it was. The corpus properties are SESSION_RULES (plan-corpus.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';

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
const plan = (input) => planSchedule({ events: [], settings, ...input, makeId: () => `b${++n}` });
const shape = { focus: { preferred: 90, min: 25, max: 120 }, recovery: { minutes: 15, min: 10 }, smallTask: 15, transition: { sameContext: 0, fallback: 15, pairs: {} } };
const win = (area, start_ts, end_ts) => ({ start_ts, end_ts, area, discretionary: false });
const shaped = {
  windows: Array.from({ length: 8 }, (_, d) => [...(d < 5 ? [win('work', at(d, 9), at(d, 17))] : []), win('personal', at(d, 17, 30), at(d, 23, 30))]).flat(),
  busy: Array.from({ length: 8 }, (_, d) => ({ start_ts: at(d, 23, 30), end_ts: at(d + 1, 7, 30), type: 'sleep' })),
  shape,
};
const own = (r, id) => r.blocks.filter((b) => b.task_id === id);
const inside = (r, from, to, except) => r.blocks.filter((b) => b.task_id !== except && b.start_ts < to && b.end_ts > from);
const tasks = () => [
  task({ id: 'report', duration_minutes: 120, created_at: 1 }),
  task({ id: 'review', duration_minutes: 180, created_at: 2 }),
  task({ id: 'garden', category: 'personal', duration_minutes: 120, created_at: 3 }),
];

test('the block in progress becomes the session\'s and reaches until', () => {
  const list = tasks();
  const before = plan({ tasks: list, now: at(0, 9) });
  const block = own(before, 'report')[0];
  assert.equal(block.start_ts, at(0, 9));
  const now = at(0, 9, 20);
  const after = plan({ tasks: list, now, previous: before.blocks, session: { task_id: 'report', from: at(0, 9), until: at(0, 12) } });
  const held = own(after, 'report').filter((b) => b.end_ts > now);
  assert.deepEqual(held.map((b) => [b.id, b.start_ts, b.end_ts]), [[block.id, at(0, 9), at(0, 12)]]);
  assert.deepEqual(inside(after, now, at(0, 12), 'report'), [], 'nothing else inside');
});

test('started on a task with nothing planned now: a block from this minute, and what was planned here moves', () => {
  const list = tasks();
  const before = plan({ tasks: list, now: at(0, 9) });
  assert.ok(!own(before, 'review').some((b) => b.start_ts <= at(0, 10) && b.end_ts > at(0, 10)));
  const now = at(0, 10, 7);
  const after = plan({ tasks: list, now, previous: before.blocks, session: { task_id: 'review', from: now, until: at(0, 11, 30) } });
  const held = own(after, 'review').find((b) => b.start_ts <= now && b.end_ts > now);
  assert.deepEqual([held.start_ts, held.end_ts], [at(0, 10, 7), at(0, 11, 30)]);
  assert.deepEqual(inside(after, now, at(0, 11, 30), 'review'), []);
  assert.equal(own(after, 'review').reduce((sum, b) => sum + (b.end_ts - Math.max(b.start_ts, now)), 0), 180 * MIN, 'what is held counts against what is left');
});

test('the estimate ran out an hour ago and the block is still there, and no other block of the task', () => {
  const list = [task({ id: 'report', duration_minutes: 60, done_minutes: 60, done_at: at(0, 10) }), task({ id: 'other', duration_minutes: 120 })];
  const now = at(0, 11);
  const after = plan({ tasks: list, now, session: { task_id: 'report', from: at(0, 9), until: at(0, 12) } });
  assert.deepEqual(own(after, 'report').map((b) => [b.start_ts, b.end_ts]), [[at(0, 9), at(0, 12)]]);
  assert.equal(after.health.report.unscheduledMinutes, 0);
  assert.ok(own(after, 'other').every((b) => b.start_ts >= at(0, 12)));
});

test('a personal task at 14:00 on a workday is held where the owner is working', () => {
  const list = tasks();
  const now = at(0, 14);
  const after = plan({ tasks: list, now, session: { task_id: 'garden', from: now, until: at(0, 15) } });
  assert.deepEqual(own(after, 'garden').filter((b) => b.start_ts < at(0, 17)).map((b) => [b.start_ts, b.end_ts]), [[at(0, 14), at(0, 15)]]);
  assert.deepEqual(inside(after, now, at(0, 15), 'garden'), []);
});

test('an event that starts inside is not moved, and the session still reaches until', () => {
  const list = tasks();
  const events = [{ id: 'e1', title: 'Call', start_ts: at(0, 10, 30), end_ts: at(0, 11) }];
  const now = at(0, 10);
  const after = plan({ tasks: list, events, now, session: { task_id: 'report', from: now, until: at(0, 11, 30) } });
  assert.deepEqual(own(after, 'report').filter((b) => b.start_ts <= now).map((b) => [b.start_ts, b.end_ts]), [[at(0, 10), at(0, 11, 30)]]);
  assert.deepEqual(inside(after, now, at(0, 11, 30), 'report'), []);
});

test('another task\'s pin inside stays where it is; its unpinned block in progress gives way', () => {
  const list = tasks();
  const before = plan({ tasks: list, now: at(0, 9) });
  const review = own(before, 'review')[0];
  const previous = before.blocks.map((b) => (b.id === review.id ? { ...b, locked: 1 } : b));
  const now = at(0, 9, 30);
  const after = plan({ tasks: list, now, previous, session: { task_id: 'garden', from: now, until: at(0, 15) } });
  assert.ok(after.blocks.some((b) => b.id === review.id && b.start_ts === review.start_ts && b.end_ts === review.end_ts), 'the pin stays');
  const report = own(before, 'report')[0];
  assert.ok(report.start_ts <= now && report.end_ts > now, 'report was in progress');
  assert.ok(!own(after, 'report').some((b) => b.start_ts < at(0, 15) && b.end_ts > now), 'report gives way');
});

test('the break comes after the session, by its real length', () => {
  const list = tasks();
  const now = at(0, 9);
  const after = plan({ ...shaped, tasks: list, now, session: { task_id: 'review', from: now, until: at(0, 11) } });
  assert.deepEqual(own(after, 'review').filter((b) => b.start_ts < at(0, 11)).map((b) => [b.start_ts, b.end_ts]), [[at(0, 9), at(0, 11)]]);
  const next = after.blocks.filter((b) => b.start_ts >= at(0, 11)).sort((a, b) => a.start_ts - b.start_ts)[0];
  assert.ok(next.start_ts >= at(0, 11, 15), `a break follows a session of two hours (next at ${new Date(next.start_ts).toISOString()})`);
});

test('a replan while a session is active moves nothing inside it, and planning again changes nothing', () => {
  const list = tasks();
  const now = at(0, 9, 10);
  const session = { task_id: 'report', from: at(0, 9, 10), until: at(0, 12) };
  const first = plan({ tasks: list, now, session });
  const again = plan({ tasks: list, now, previous: first.blocks, session });
  assert.deepEqual(again.blocks.map((b) => [b.id, b.start_ts, b.end_ts]), first.blocks.map((b) => [b.id, b.start_ts, b.end_ts]));
  const later = plan({ tasks: list, now: at(0, 10, 40), previous: first.blocks, session });
  assert.deepEqual(own(later, 'report').filter((b) => b.start_ts < at(0, 12)).map((b) => [b.id, b.start_ts, b.end_ts]), own(first, 'report').filter((b) => b.start_ts < at(0, 12)).map((b) => [b.id, b.start_ts, b.end_ts]));
});

test('a session that has reached until, or on a task no longer open, holds nothing', () => {
  const list = tasks();
  const now = at(0, 10);
  const plain = plan({ tasks: list, now });
  for (const session of [{ task_id: 'report', from: at(0, 9), until: now }, { task_id: 'gone', from: at(0, 9), until: at(0, 12) }]) {
    const r = plan({ tasks: list, now, session });
    assert.deepEqual(r.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]), plain.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]));
  }
});

test('a reset during a session keeps its block to until', () => {
  const list = tasks();
  const before = plan({ ...shaped, tasks: list, now: at(0, 9) });
  const now = at(0, 9, 40);
  const session = { task_id: 'report', from: at(0, 9), until: at(0, 11, 30) };
  const after = plan({ ...shaped, tasks: list, now, previous: before.blocks, previousShape: before.shape, session, rebuildDay: { from: at(0, 4), to: at(1, 4), ahead: true } });
  const held = own(after, 'report').filter((b) => b.start_ts <= now && b.end_ts > now);
  assert.deepEqual(held.map((b) => b.end_ts), [at(0, 11, 30)]);
  assert.deepEqual(inside(after, now, at(0, 11, 30), 'report'), []);
});
