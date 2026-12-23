process.env.TZ = 'UTC';
// Unit: what the moment is, the coming moments that are not the owner's to move, whether now is
// free and until when, and how much of today is open (freedom.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contextAt, boundaries, freedomOf, breakAt, travelBefore } from '../../src/freedom.js';
import { obligationsOf } from '../../src/obligations.js';

/** Monday 7 January 2030 is day 0; times in UTC. */
const at = (day, h, m = 0) => Date.UTC(2030, 0, 7 + day, h, m);
const days = Array.from({ length: 21 }, (_, i) => i - 7);
const weekday = (d) => ![5, 6].includes(((d % 7) + 7) % 7);
/** Work 09:00–17:00 on weekdays, personal 18:00–22:00 every day. */
const WINDOWS = [
  ...days.filter(weekday).map((d) => ({ start_ts: at(d, 9), end_ts: at(d, 17), area: 'work', discretionary: false })),
  ...days.map((d) => ({ start_ts: at(d, 18), end_ts: at(d, 22), area: 'personal', discretionary: false })),
].sort((a, b) => a.start_ts - b.start_ts);
/** Nights from 23:00 to 07:00. */
const NIGHTS = days.map((d) => ({ start_ts: at(d, 23), end_ts: at(d + 1, 7), type: 'sleep' }));
const task = (id, fields = {}) => ({
  id, title: id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30,
  deadline_ts: null, created_at: 0, ...fields,
});
const input = (fields = {}) => ({ tasks: [], events: [], settings: { horizonDays: 7 }, now: at(0, 10), windows: WINDOWS, busy: NIGHTS, shape: { focus: { preferred: 120, min: 60, max: 180 }, recovery: { minutes: 45, min: 15 } }, ...fields });
const EMPTY = { blocks: [], issues: [], health: {}, shape: [] };
const answer = (inp, plan = EMPTY, dayEnd = at(0, 23)) => freedomOf(inp, plan, obligationsOf(inp, plan), { dayEnd });
const dentist = { id: 'd', title: 'Dentist', start_ts: at(0, 19), end_ts: at(0, 20) };
const dentistTravel = { start_ts: at(0, 18, 30), end_ts: at(0, 19), type: 'travel', event_id: 'd' };

test('in a meeting: not free, until its end', () => {
  const meeting = { id: 'm', title: 'Review', start_ts: at(0, 9, 30), end_ts: at(0, 11) };
  const f = answer(input({ events: [meeting] }));
  assert.equal(contextAt(input({ events: [meeting] }), at(0, 10)), 'event');
  assert.deepEqual([f.free, f.context, f.until], [false, 'event', null]);
  assert.deepEqual(f.because, { kind: 'event', id: 'm', title: 'Review', at: at(0, 11), firm: true });
});

test('on the way to the dentist: not free', () => {
  const inp = input({ now: at(0, 18, 40), events: [dentist], busy: [...NIGHTS, dentistTravel] });
  const f = answer(inp);
  assert.deepEqual([f.free, f.context], [false, 'travel']);
  assert.deepEqual(f.because, { kind: 'travel', id: 'd', title: 'Dentist', at: at(0, 19), firm: true });
  assert.deepEqual(travelBefore(inp, EMPTY, at(0, 18, 40)), dentistTravel);
  assert.equal(travelBefore(inp, EMPTY, at(0, 18, 20)), null);
});

test('a task\'s own way there is travel too', () => {
  const plan = { ...EMPTY, shape: [{ kind: 'travel', start_ts: at(0, 18), end_ts: at(0, 18, 30), task_id: 'shop' }] };
  const inp = input({ now: at(0, 18, 10), tasks: [task('shop', { category: 'personal' })] });
  assert.equal(contextAt(inp, at(0, 18, 10), plan), 'travel');
  const f = answer(inp, plan);
  assert.deepEqual(f.because, { kind: 'travel', id: 'shop', title: 'shop', at: at(0, 18, 30), firm: true });
});

test('at 02:00 with day shape on: night', () => {
  const f = answer(input({ now: at(1, 2) }), EMPTY, at(1, 2));
  assert.deepEqual([f.free, f.context], [false, 'sleep']);
  assert.deepEqual(f.because, { kind: 'sleep', at: at(1, 7), firm: true });
  assert.equal(f.open_minutes_today, 0);
});

test('at 14:00 on a workday: working hours until 17:00', () => {
  const f = answer(input({ now: at(0, 14) }));
  assert.deepEqual([f.free, f.context], [false, 'work_hours']);
  assert.deepEqual(f.because, { kind: 'work_hours', at: at(0, 17), firm: true });
});

test('at 19:00: free until 21:15, when ‘Tax return’ should be started', () => {
  // Half an hour due at 23:00, the evening ending at 22:00: latest 21:30; with 15 minutes of margin, 21:15.
  const tax = task('tax', { title: 'Tax return', category: 'personal', duration_minutes: 30, deadline_ts: at(0, 23), deadline_kind: 'hard' });
  const inp = input({ now: at(0, 19), tasks: [tax] });
  const f = answer(inp);
  assert.deepEqual([f.free, f.context, f.until], [true, 'own_time', at(0, 21, 15)]);
  assert.deepEqual(f.because, { at: at(0, 21, 15), kind: 'obligation', id: 'tax', title: 'Tax return', firm: true });
  assert.deepEqual(f.caution, []);
});

test('a soft date ends free time and is marked as not firm', () => {
  const tax = task('tax', { title: 'Tax return', category: 'personal', duration_minutes: 30, deadline_ts: at(0, 23), deadline_kind: 'soft' });
  const f = answer(input({ now: at(0, 19), tasks: [tax] }));
  assert.deepEqual([f.free, f.until, f.because.firm], [true, at(0, 21, 15), false]);
});

test('a pinned block ends free time at its start less the way there', () => {
  const shop = task('shop', { category: 'personal', travel_before_minutes: 30 });
  const plan = { ...EMPTY, blocks: [{ id: 'b', task_id: 'shop', start_ts: at(0, 20), end_ts: at(0, 21), locked: 1 }] };
  const f = answer(input({ now: at(0, 18, 15), tasks: [shop] }), plan);
  assert.deepEqual([f.free, f.until], [true, at(0, 19, 30)]);
  assert.deepEqual(f.because, { at: at(0, 19, 30), kind: 'pin', id: 'b', title: 'shop', firm: true, leave: true });
});

test('an event with a way there ends free time when it is time to leave', () => {
  const f = answer(input({ now: at(0, 18, 5), events: [dentist], busy: [...NIGHTS, dentistTravel] }));
  assert.deepEqual([f.free, f.until], [true, at(0, 18, 30)]);
  assert.deepEqual(f.because, { at: at(0, 18, 30), kind: 'event', id: 'd', title: 'Dentist', firm: true, leave: true });
});

test('tomorrow\'s work hours end tonight\'s free time when nothing comes before', () => {
  const evening = answer(input({ now: at(0, 18, 5) }));
  assert.deepEqual([evening.free, evening.until, evening.because.kind], [true, at(0, 23), 'sleep']);
  // With day shape off there is no night: the boundary is 09:00.
  const { shape: _, ...off } = input({ now: at(0, 18, 5), busy: [] });
  const f = answer(off, EMPTY, at(1, 4));
  assert.deepEqual([f.free, f.until], [true, at(1, 9)]);
  assert.deepEqual(f.because, { at: at(1, 9), kind: 'work_hours', firm: true });
});

test('the task being worked on does not end its own free time', () => {
  const tax = task('tax', { title: 'Tax return', category: 'personal', duration_minutes: 30, deadline_ts: at(0, 23), deadline_kind: 'hard' });
  const inp = input({ now: at(0, 19), tasks: [tax] });
  const list = boundaries(inp, EMPTY, obligationsOf(inp, EMPTY), { except: 'tax' });
  assert.equal(list[0].kind, 'sleep');
  assert.equal(boundaries(inp, EMPTY, obligationsOf(inp, EMPTY))[0].kind, 'obligation');
});

test('boundaries come in time order, ties by kind', () => {
  const inp = input({ now: at(0, 7, 30), events: [{ id: 'e', title: 'Stand-up', start_ts: at(0, 9), end_ts: at(0, 9, 15) }] });
  const list = boundaries(inp, EMPTY, []);
  assert.deepEqual(list.slice(0, 3).map((b) => [b.kind, b.at]), [['event', at(0, 9)], ['work_hours', at(0, 9)], ['sleep', at(0, 23)]]);
  assert.ok(list.every((b, i) => i === 0 || list[i - 1].at <= b.at));
});

test('an obligation due now makes now not free, even in own time', () => {
  const tax = task('tax', { title: 'Tax return', category: 'personal', duration_minutes: 120, deadline_ts: at(0, 22), deadline_kind: 'hard' });
  const f = answer(input({ now: at(0, 20, 30), tasks: [tax] }));
  assert.deepEqual([f.free, f.context, f.until], [false, 'own_time', null]);
  assert.equal(f.because.kind, 'obligation');
  assert.equal(f.because.id, 'tax');
  assert.deepEqual(f.caution.map((c) => c.task_id), ['tax'], 'behind: 90 minutes left of the evening for 120');
  assert.equal(f.caution[0].short_minutes, 30);
});

test('with a hard deadline short, free time the task could use is not called free', () => {
  const tax = task('tax', { title: 'Tax return', category: 'personal', duration_minutes: 60, deadline_ts: at(1, 22), deadline_kind: 'hard' });
  const plan = { ...EMPTY, issues: [{ kind: 'hard_deadline_miss', task_id: 'tax' }], blocks: [{ id: 'b', task_id: 'tax', start_ts: at(1, 18), end_ts: at(1, 18, 30) }] };
  const f = answer(input({ now: at(0, 18, 5), tasks: [tax] }), plan);
  assert.equal(f.free, false);
  assert.equal(f.because.id, 'tax');
});

test('a work task short on a personal evening is said, but the evening stays free', () => {
  const report = task('report', { title: 'Report', duration_minutes: 600, deadline_ts: at(1, 12), deadline_kind: 'hard' });
  const f = answer(input({ now: at(0, 18, 5), tasks: [report] }));
  assert.equal(f.free, true);
  assert.deepEqual(f.caution, [{ task_id: 'report', title: 'Report', short_minutes: 420, deadline_ts: at(1, 12) }]);
});

test('open time counts only personal and discretionary windows', () => {
  // 10:00 on a workday until 23:00: the evening's four hours; work hours count for nothing.
  assert.equal(answer(input()).open_minutes_today, 240);
  const withEvent = answer(input({ events: [dentist], busy: [...NIGHTS, dentistTravel] }));
  assert.equal(withEvent.open_minutes_today, 240 - 90);
  const discretionary = [...WINDOWS, { start_ts: at(0, 12), end_ts: at(0, 13), area: 'work', discretionary: true }];
  assert.equal(answer(input({ windows: discretionary })).open_minutes_today, 240, 'inside fixed work hours it is still work');
  const lunch = [...WINDOWS.filter((w) => !(w.area === 'work' && w.start_ts === at(0, 9))), { start_ts: at(0, 9), end_ts: at(0, 12), area: 'work', discretionary: false },
    { start_ts: at(0, 12), end_ts: at(0, 13), area: 'work', discretionary: true }, { start_ts: at(0, 13), end_ts: at(0, 17), area: 'work', discretionary: false }];
  const f = answer(input({ windows: lunch, now: at(0, 12, 10) }));
  assert.deepEqual([f.context, f.free], ['own_time', true], 'a discretionary hour between work windows is the owner\'s');
  assert.equal(f.open_minutes_today, 50 + 240);
});

test('flexible time is planned time nothing is owed for', () => {
  const plan = {
    ...EMPTY,
    blocks: [
      { id: 'a', task_id: 'guitar', start_ts: at(0, 18), end_ts: at(0, 19) },
      { id: 'b', task_id: 'tax', start_ts: at(0, 19), end_ts: at(0, 20) },
      { id: 'c', task_id: 'pinned', start_ts: at(0, 20), end_ts: at(0, 20, 30), locked: 1 },
      { id: 'd', task_id: 'mail', start_ts: at(0, 10), end_ts: at(0, 11) },
    ],
    shape: [{ kind: 'recovery', start_ts: at(0, 20, 30), end_ts: at(0, 21) }],
  };
  const tasks = [task('guitar', { category: 'personal' }), task('tax', { category: 'personal', deadline_ts: at(2, 12) }), task('pinned', { category: 'personal' }), task('mail')];
  const f = answer(input({ tasks }), plan);
  assert.equal(f.flexible_minutes_today, 60, 'guitar only: tax is owed, the pin is fixed, mail is in work hours');
  assert.equal(f.open_minutes_today, 60, '21:00–22:00');
  assert.deepEqual(breakAt(plan, at(0, 20, 45)), plan.shape[0]);
  assert.equal(breakAt(plan, at(0, 21)), null);
});

test('day shape off: the day ends at the rollover', () => {
  const { shape: _, ...off } = input({ busy: [], windows: [...WINDOWS, { start_ts: at(0, 23), end_ts: at(1, 2), area: 'personal', discretionary: false }] });
  // Until 04:00 the next day: 18:00–22:00 and 23:00–02:00.
  assert.equal(answer(off, EMPTY, at(1, 4)).open_minutes_today, 240 + 180);
});

test('no boundary at all: free, with nothing that ends it', () => {
  const f = answer({ tasks: [], events: [], settings: { horizonDays: 7 }, now: at(0, 10), windows: [{ start_ts: at(0, 9), end_ts: at(0, 12), area: 'personal', discretionary: false }], busy: [] }, EMPTY, at(1, 4));
  assert.deepEqual([f.free, f.until, f.because], [true, null, null]);
  assert.equal(f.open_minutes_today, 120);
});

test('another task pinned now keeps a short obligation from claiming the moment, and it is still said', () => {
  const tax = task('tax', { title: 'Tax return', category: 'personal', duration_minutes: 120, deadline_ts: at(0, 22), deadline_kind: 'hard' });
  const guitar = task('guitar', { category: 'personal', travel_after_minutes: 15 });
  const plan = { ...EMPTY, blocks: [{ id: 'g', task_id: 'guitar', start_ts: at(0, 20), end_ts: at(0, 20, 30), locked: 1 }] };
  const f = answer(input({ now: at(0, 20, 35), tasks: [tax, guitar] }), plan);
  assert.equal(f.free, true, 'the way back from the pinned lesson');
  assert.deepEqual(f.caution.map((c) => c.task_id), ['tax']);
});

test('in a focus session in own time: not free until its until, also when its task has nothing left; past its until it is not read', () => {
  const done = task('a', { category: 'personal', duration_minutes: 30, done_minutes: 30 });
  const now = at(0, 19);
  const held = { task_id: 'a', from: at(0, 18, 30), until: at(0, 20), state: 'running', paused_at: null };
  const f = answer(input({ now, tasks: [done], session: held }));
  assert.deepEqual([f.free, f.context, f.until], [false, 'own_time', null]);
  assert.deepEqual(f.because, { kind: 'block', id: 'a', title: 'a', at: at(0, 20), firm: true });
  assert.equal(answer(input({ now, tasks: [done], session: { ...held, until: now } })).free, true);
  assert.equal(answer(input({ now, tasks: [], session: held })).free, true, 'a session of a task gone');
});
