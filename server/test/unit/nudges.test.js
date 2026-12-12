process.env.TZ = 'UTC';
// Unit: when Flow speaks and when it stays quiet (src/nudges.js): what the facts call for
// (wantedNudges), each kind with a fixture built by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wantedNudges, TIME_OFF, LAST_CALL_MS } from '../../src/nudges.js';
import { obligationsOf } from '../../src/obligations.js';
import { planSchedule } from '../../src/plan.js';
import { TIME_OFF_TITLE } from '../../src/time-off.js';

const MIN = 60 * 1000;
/** Monday 7 January 2030 is day 0; times in UTC. */
const at = (day, h, m = 0) => Date.UTC(2030, 0, 7 + day, h, m);
const days = Array.from({ length: 14 }, (_, i) => i - 2);
const weekday = (d) => ![5, 6].includes(((d % 7) + 7) % 7);
/** Work 09:00–17:00 on weekdays, personal 18:00–22:00 every day. */
const WINDOWS = [
  ...days.filter(weekday).map((d) => ({ start_ts: at(d, 9), end_ts: at(d, 17), area: 'work', discretionary: false })),
  ...days.map((d) => ({ start_ts: at(d, 18), end_ts: at(d, 22), area: 'personal', discretionary: false })),
].sort((a, b) => a.start_ts - b.start_ts);
const task = (id, fields = {}) => ({
  id, title: id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30,
  deadline_ts: null, created_at: 0, project_id: null, ...fields,
});
const block = (id, task_id, start_ts, end_ts, fields = {}) => ({ id, task_id, start_ts, end_ts, locked: 0, seq: 0, ...fields });
const input = (fields = {}) => ({ tasks: [], events: [], settings: { horizonDays: 7 }, now: at(0, 10), windows: WINDOWS, busy: [], ...fields });
const plan = (fields = {}) => ({ blocks: [], issues: [], health: {}, shape: [], ...fields });
/** wantedNudges over a hand-made plan (its obligations read from it). */
const want = (inp, p = plan(), extra = {}) => wantedNudges({ input: inp, plan: p, obligations: obligationsOf(inp, p, { checks: 8, wholePlans: 0, confirm: 0 }), unknowns: [], lead: 5 * MIN, session: null, resting: {}, ...extra });
/** wantedNudges over the plan the planner makes. */
const planned = (inp, extra = {}) => {
  const p = planSchedule({ ...inp, makeId: (() => { let n = 0; return () => `b${++n}`; })() });
  return { plan: p, wanted: want(inp, p, extra) };
};
const kinds = (list) => list.map((n) => n.kind);

test('the title of time off is the one time-off.js writes', () => {
  assert.equal(TIME_OFF, TIME_OFF_TITLE);
});

test('an event at 3 PM with forty minutes to get there: leave at 2:15 PM, gone at 3 PM, level 2', () => {
  const dentist = { id: 'e1', title: 'Dentist', start_ts: at(0, 15), end_ts: at(0, 16) };
  const busy = [{ start_ts: at(0, 14, 20), end_ts: at(0, 15), type: 'travel', event_id: 'e1' }];
  const [leave] = want(input({ events: [dentist], busy }));
  assert.deepEqual(leave, {
    key: `leave:e1:${at(0, 15)}`, kind: 'leave', subject: { type: 'event', id: 'e1' }, fact: String(at(0, 15)), level: 2, estimated: false,
    due_at: at(0, 14, 15), expires_at: at(0, 15), reason: [{ term: 'leave_by', at: at(0, 14, 20), start_ts: at(0, 15) }],
  });
  // Without a way there: five minutes before it starts.
  const [plain] = want(input({ events: [dentist] }));
  assert.deepEqual([plain.due_at, plain.reason], [at(0, 14, 55), [{ term: 'starts', start_ts: at(0, 15), end_ts: at(0, 16) }]]);
});

test('an all-day event and a "Time off" event call for nothing', () => {
  // All-day events never reach the planner's input (scheduler.js planInput reads all_day = 0).
  const off = { id: 'off', title: TIME_OFF, start_ts: at(0, 15), end_ts: at(0, 17) };
  assert.deepEqual(want(input({ events: [off] })), []);
});

test('a pin is announced as a pin', () => {
  const gym = task('gym', { title: 'Gym', category: 'personal' });
  const pin = block('p1', 'gym', at(0, 18), at(0, 19), { locked: 1 });
  const wanted = want(input({ tasks: [gym] }), plan({ blocks: [pin] }));
  assert.deepEqual(kinds(wanted), ['leave']);
  assert.deepEqual([wanted[0].key, wanted[0].subject, wanted[0].due_at, wanted[0].expires_at], [`leave:p1:${at(0, 18)}`, { type: 'task', id: 'gym' }, at(0, 17, 55), at(0, 18)]);
  assert.deepEqual(wanted[0].reason, [{ term: 'pinned' }, { term: 'starts', start_ts: at(0, 18), end_ts: at(0, 19) }]);
});

test('a block of a task without a date: level 0; with a date: level 1', () => {
  const shelf = task('shelf');
  const report = task('report', { deadline_ts: at(4, 12), deadline_kind: 'soft' });
  const blocks = [block('s1', 'shelf', at(0, 11), at(0, 12)), block('r1', 'report', at(0, 14), at(0, 15))];
  const wanted = want(input({ tasks: [shelf, report] }), plan({ blocks })).filter((n) => n.kind === 'up_next');
  assert.deepEqual(wanted.map((n) => [n.key, n.level, n.due_at, n.expires_at]), [
    [`up_next:s1:${at(0, 11)}`, 0, at(0, 10, 55), at(0, 11, 15)],
    [`up_next:r1:${at(0, 14)}`, 1, at(0, 13, 55), at(0, 14, 15)],
  ]);
  assert.deepEqual(wanted[1].reason, [{ term: 'planned_next', start_ts: at(0, 14), end_ts: at(0, 15) }, { term: 'deadline', deadline_ts: at(4, 12), deadline_kind: 'soft' }]);
});

test('the second half of a split block is not announced', () => {
  const shelf = task('shelf', { duration_minutes: 120 });
  const blocks = [block('s1', 'shelf', at(0, 11), at(0, 12)), block('s2', 'shelf', at(0, 12), at(0, 13), { seq: 1 })];
  assert.deepEqual(want(input({ tasks: [shelf] }), plan({ blocks })).map((n) => n.key), [`up_next:s1:${at(0, 11)}`]);
});

test('no up-next inside a running session, nor for its own task; an event inside it still is', () => {
  const a = task('a', { duration_minutes: 180 });
  const b = task('b');
  const blocks = [block('a1', 'a', at(0, 10), at(0, 12)), block('b1', 'b', at(0, 11), at(0, 11, 30)), block('a2', 'a', at(0, 14), at(0, 15)), block('b2', 'b', at(0, 13), at(0, 13, 30))];
  const meeting = { id: 'm', title: 'Standup', start_ts: at(0, 11, 30), end_ts: at(0, 11, 45) };
  const wanted = want(input({ tasks: [a, b], events: [meeting] }), plan({ blocks }), { session: { task_id: 'a', until: at(0, 12) } });
  assert.deepEqual(wanted.map((n) => n.key), [`leave:m:${at(0, 11, 30)}`, `up_next:b2:${at(0, 13)}`]);
});

test('a resting task\'s block is not announced', () => {
  const a = task('a');
  const wanted = want(input({ tasks: [a] }), plan({ blocks: [block('a1', 'a', at(0, 14), at(0, 15))] }), { resting: { a: at(0, 13) } });
  assert.deepEqual(wanted, []);
});

test('recommended start at 4 PM with no block then: start at 4 PM until the latest start', () => {
  // Due tomorrow at 9; the walk's margin puts its start late today. No block of its own is planned then.
  const report = task('report', { duration_minutes: 60, deadline_ts: at(1, 9), deadline_kind: 'soft' });
  const p = plan({ blocks: [block('r1', 'report', at(0, 16), at(0, 17))], health: { report: {} } });
  const obligations = obligationsOf(input({ tasks: [report] }), p, { checks: 8, wholePlans: 0, confirm: 0 });
  const o = obligations[0];
  const wanted = wantedNudges({ input: input({ tasks: [report] }), plan: plan({ blocks: [], health: { report: {} } }), obligations, lead: 5 * MIN });
  const start = wanted.find((n) => n.kind === 'start');
  assert.ok(o.recommended_start > at(0, 10), 'ahead');
  assert.deepEqual([start.key, start.level, start.due_at, start.expires_at], [`start:report:${at(1, 9)}`, 1, o.recommended_start, o.latest_start]);
  assert.deepEqual(start.reason, [{ term: 'past_recommended_start', at: o.recommended_start }, { term: 'deadline', deadline_ts: at(1, 9), deadline_kind: 'soft' }]);
  // A block of its own covering that moment: its up-next says it instead.
  const own = want(input({ tasks: [report] }), plan({ blocks: [block('r1', 'report', o.recommended_start, o.recommended_start + 60 * MIN)], health: { report: {} } }));
  assert.deepEqual(kinds(own), ['up_next']);
});

test('already due: now', () => {
  // Two hours left, due at 4 PM; its recommended start (1:45 PM) is now and its next block is at 2 PM.
  const report = task('report', { duration_minutes: 120, deadline_ts: at(0, 16), deadline_kind: 'soft' });
  const blocks = [block('r0', 'report', at(0, 13), at(0, 13, 30)), block('r1', 'report', at(0, 14), at(0, 15, 30))];
  const wanted = want(input({ tasks: [report], now: at(0, 13, 45) }), plan({ blocks, health: { report: {} } }));
  const start = wanted.find((n) => n.kind === 'start');
  assert.deepEqual([start.due_at, start.expires_at, start.level], [at(0, 13, 45), at(0, 14), 1]);
});

test('a soft date gets no last call', () => {
  const report = task('report', { duration_minutes: 120, deadline_ts: at(1, 12), deadline_kind: 'soft' });
  assert.ok(!kinds(planned(input({ tasks: [report] })).wanted).includes('last_call'));
});

test('a hard date\'s last call is fifteen minutes before its latest start', () => {
  const report = task('report', { duration_minutes: 120, deadline_ts: at(1, 12), deadline_kind: 'hard' });
  const inp = input({ tasks: [report] });
  const { plan: p, wanted } = planned(inp);
  const o = obligationsOf(inp, p, { checks: 8, wholePlans: 0, confirm: 0 })[0];
  const call = wanted.find((n) => n.kind === 'last_call');
  assert.deepEqual([call.key, call.due_at, call.expires_at], [`last_call:report:${at(1, 12)}`, o.latest_start - LAST_CALL_MS, o.latest_start]);
  assert.deepEqual(call.reason, [{ term: 'latest_start', at: o.latest_start }, { term: 'deadline', deadline_ts: at(1, 12), deadline_kind: 'hard' }]);
  // Far from its moment it is not yet confirmed: gentle, an estimate.
  assert.deepEqual([call.level, call.estimated], [1, true]);
  // Read near its moment, the planner confirms it: level 3.
  const near = { ...inp, now: o.latest_start - 20 * MIN };
  const close = want(near, planSchedule({ ...near, previous: p.blocks, makeId: () => 'x' })).find((n) => n.kind === 'last_call');
  assert.deepEqual([close.level, close.estimated], [3, false]);
});

test('a hard date the plan misses: at_risk and no start, no last call', () => {
  const report = task('report', { duration_minutes: 600, deadline_ts: at(0, 15), deadline_kind: 'hard' });
  const { wanted } = planned(input({ tasks: [report] }));
  const risk = wanted.filter((n) => n.subject?.id === 'report' && n.kind !== 'up_next');
  assert.deepEqual(kinds(risk), ['at_risk']);
  assert.deepEqual([risk[0].level, risk[0].due_at, risk[0].expires_at], [3, at(0, 10), at(0, 15)]);
  assert.equal(risk[0].reason[0].term, 'at_risk');
  assert.ok(risk[0].reason[0].short_minutes > 0);
});

test('a date that has passed calls for nothing', () => {
  const late = task('late', { deadline_ts: at(0, 9), deadline_kind: 'hard' });
  const { wanted } = planned(input({ tasks: [late] }));
  assert.deepEqual(wanted, []);
});

test('a stale plan calls for no at_risk', () => {
  const report = task('report', { duration_minutes: 600, deadline_ts: at(0, 15), deadline_kind: 'hard' });
  const inp = input({ tasks: [report] });
  const p = planSchedule({ ...inp, makeId: () => 'x' });
  const wanted = want(inp, p, { unknowns: [{ type: 'plan_stale' }] });
  assert.ok(!kinds(wanted).includes('at_risk'));
});

test('a session\'s own task is never named, whatever its date', () => {
  const report = task('report', { duration_minutes: 600, deadline_ts: at(0, 15), deadline_kind: 'hard' });
  const inp = input({ tasks: [report] });
  const p = planSchedule({ ...inp, makeId: () => 'x' });
  assert.deepEqual(want(inp, p, { session: { task_id: 'report', until: at(0, 12) } }), []);
});

test('nothing beyond the horizon; soonest first, ties by key', () => {
  const e = (id, h) => ({ id, title: id, start_ts: at(0, h), end_ts: at(0, h + 1) });
  const wanted = wantedNudges({ input: input({ events: [e('b', 12), e('a', 12), e('c', 13)] }), plan: plan(), obligations: [], lead: 5 * MIN }, { horizonMs: 150 * MIN });
  assert.deepEqual(wanted.map((n) => n.subject.id), ['a', 'b']);
});
