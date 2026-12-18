process.env.TZ = 'UTC';
// Unit: when Flow speaks and when it stays quiet (src/nudges.js): what the facts call for
// (wantedNudges), each kind with a fixture built by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wantedNudges, decide, applyDecision, passes, contextOf, answerFields, alarmsOf, workableFacts, KINDS, CONTEXTS, TIME_OFF, LAST_CALL_MS, ABOUT_EARLIER_MS, FOLLOW_UP, FOLLOW_UP_STANDS_MS } from '../../src/nudges.js';
import { obligationsOf, confirmLatestWhy } from '../../src/obligations.js';
import { nudgeWords } from '../../src/nudge-words.js';
import { planSchedule } from '../../src/plan.js';
import { TIME_OFF_TITLE } from '../../src/time-off.js';
import { seeded, planCoversLeft } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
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

test('the time to leave: level 2 with a way there or after free time; level 1 after planned work; nothing for one that follows another event', () => {
  const ev = (id, h, m, len = 60) => ({ id, title: id, start_ts: at(0, h, m), end_ts: at(0, h, m) + len * MIN });
  const levels = (inp, p) => Object.fromEntries(want(inp, p).filter((n) => n.kind === 'leave').map((n) => [n.subject.id, n.level]));
  // After free time, alone: level 2. Starting inside another event, or within a quarter hour of one
  // ending: the owner is there already, nothing is said. Twenty minutes after one ends: free time again.
  const events = [ev('free', 11, 0), ev('inside', 11, 30), ev('after', 12, 40), ev('gap', 14, 0)];
  assert.deepEqual(levels(input({ events })), { free: 2, gap: 2 });
  assert.deepEqual(levels(input({ events: [ev('a', 11, 0), ev('b', 12, 15), ev('c', 13, 35)] })), { a: 2, c: 2 });
  // With a way there, always level 2, even straight after another event.
  const busy = [{ start_ts: at(0, 12, 20), end_ts: at(0, 12, 40), type: 'travel', event_id: 'after' }];
  assert.deepEqual(levels(input({ events, busy })), { free: 2, after: 2, gap: 2 });
  // After planned work (a block ending within a quarter hour of its start): level 1, held like anything gentle.
  const work = task('work');
  assert.deepEqual(levels(input({ tasks: [work], events: [ev('m', 15, 0)] }), plan({ blocks: [block('w1', 'work', at(0, 14), at(0, 14, 50))] })), { m: 1 });
  assert.deepEqual(levels(input({ tasks: [work], events: [ev('m', 15, 0)] }), plan({ blocks: [block('w1', 'work', at(0, 14), at(0, 14, 30))] })), { m: 2 });
  // Time off is not an appointment the owner is at.
  assert.deepEqual(levels(input({ events: [{ ...ev('off', 11, 0), title: TIME_OFF }, ev('x', 12, 5)] })), { x: 2 });
});

test('no leave for a declined event; the meeting beside it is announced as if it were not there (N19)', () => {
  const ev = (id, h, m, len = 60) => ({ id, title: id, start_ts: at(0, h, m), end_ts: at(0, h, m) + len * MIN });
  const levels = (inp, p, extra) => Object.fromEntries(want(inp, p, extra).filter((n) => n.kind === 'leave').map((n) => [n.subject.id, n.level]));
  // 'declined' runs 11:00–12:00; 'next' starts at 12:05: beside an attended meeting it would not be
  // announced (the owner is there already); beside one the owner declined it is said after free time.
  const events = [ev('declined', 11, 0), ev('next', 12, 5), ev('free', 15, 0)];
  assert.deepEqual(levels(input({ events })), { declined: 2, free: 2 }, 'as before E1, all attended');
  const unattended = new Set(['declined', 'free']);
  assert.deepEqual(levels(input({ events }), plan(), { unattended }), { next: 2 });
  assert.deepEqual(levels(input({ events: [ev('next', 12, 5)] })), { next: 2 }, 'the same as with the declined one removed');
  // With a way there it is still never announced.
  const busy = [{ start_ts: at(0, 10, 20), end_ts: at(0, 11), type: 'travel', event_id: 'declined' }];
  assert.deepEqual(levels(input({ events, busy }), plan(), { unattended }), { next: 2 });
  // Without the set (an older caller): every event is attended.
  assert.deepEqual(levels(input({ events }), plan(), { unattended: undefined }), { declined: 2, free: 2 });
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

test('a pinned block with no way there after planned work is gentle; with a way there it is level 2', () => {
  const gym = task('gym', { title: 'Gym', category: 'personal' });
  const work = task('work');
  const pin = block('p1', 'gym', at(0, 18), at(0, 19), { locked: 1 });
  const before = block('w1', 'work', at(0, 17), at(0, 17, 55));
  const leaves = (t, blocks) => want(input({ tasks: [t, work] }), plan({ blocks })).filter((n) => n.kind === 'leave').map((n) => n.level);
  assert.deepEqual(leaves(gym, [before, pin]), [1], 'after planned work');
  assert.deepEqual(leaves(gym, [pin]), [1], 'after free time too: an up-next the owner fixed');
  const far = { ...gym, travel_before_minutes: 20 };
  assert.deepEqual(leaves(far, [before, pin]), [2], 'with a way there');
});

test('a pin that starts as a meeting ends is not announced', () => {
  const gym = task('gym', { title: 'Gym', category: 'personal' });
  const pin = block('p1', 'gym', at(0, 18), at(0, 19), { locked: 1 });
  const meeting = (start, end) => ({ id: 'm', title: 'm', start_ts: start, end_ts: end });
  const leaves = (events, t = gym) => want(input({ tasks: [t], events }), plan({ blocks: [pin] })).filter((n) => n.kind === 'leave' && n.subject.type === 'task').map((n) => n.level);
  assert.deepEqual(leaves([meeting(at(0, 17), at(0, 18))]), [], 'as the meeting ends');
  assert.deepEqual(leaves([meeting(at(0, 17), at(0, 17, 50))]), [], 'ten minutes after');
  assert.deepEqual(leaves([meeting(at(0, 17, 30), at(0, 18, 30))]), [], 'inside it');
  assert.deepEqual(leaves([meeting(at(0, 16), at(0, 17, 40))]), [1], 'twenty minutes after: free again, gentle');
  assert.deepEqual(leaves([meeting(at(0, 17), at(0, 18))], { ...gym, travel_before_minutes: 20 }), [2], 'with a way there it is said');
  assert.deepEqual(leaves([{ ...meeting(at(0, 17), at(0, 18)), title: TIME_OFF }]), [1], 'time off is not a meeting');
  assert.deepEqual(want(input({ tasks: [gym], events: [meeting(at(0, 17), at(0, 18))] }), plan({ blocks: [pin] }), { unattended: new Set(['m']) })
    .filter((n) => n.kind === 'leave').map((n) => n.level), [1], 'nor one the owner is not going to');
});

test('a meeting right after a session that holds its time is level 2, and level 1 again once the session was stopped an hour before', () => {
  const work = task('work');
  const m = { id: 'm', title: 'm', start_ts: at(0, 15), end_ts: at(0, 16) };
  const p = plan({ blocks: [block('w1', 'work', at(0, 14), at(0, 14, 55))] });
  const level = (now, session) => want(input({ tasks: [work], events: [m], now }), p, { session }).filter((n) => n.kind === 'leave').map((n) => n.level);
  assert.deepEqual(level(at(0, 14), { task_id: 'work', until: at(0, 15, 30) }), [2], 'the session holds the time to leave');
  assert.deepEqual(level(at(0, 14), { task_id: 'work', until: at(0, 14, 50) }), [1], 'the session ends before it is due');
  assert.deepEqual(level(at(0, 14), null), [1], 'no session: after planned work');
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
  assert.deepEqual(start.reason, [{ term: 'past_recommended_start', at: o.recommended_start, margin_minutes: o.margin_minutes }, { term: 'deadline', deadline_ts: at(1, 9), deadline_kind: 'soft' }]);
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

test('a last call confirmed later moves to its own time and keeps its key (E1)', () => {
  // Four dates on Monday: at 9 AM the quick check says 11:30 AM for the one due at 2 PM, unconfirmed
  // (about, level 2, at 11 AM). At 11:15 AM the planner, asked near it, finds 1:30 PM: the row moves to
  // 1:15 PM at level 3 and keeps its key.
  const tasks = [
    task('t0', { deadline_ts: at(0, 15), deadline_kind: 'hard' }), task('t1', { duration_minutes: 120, deadline_ts: at(0, 15), deadline_kind: 'hard' }),
    task('t2', { duration_minutes: 30, deadline_ts: at(0, 12), deadline_kind: 'hard' }), task('t3', { duration_minutes: 30, deadline_ts: at(0, 14), deadline_kind: 'hard' }),
  ];
  const callOf = (wanted) => wanted.find((n) => n.kind === 'last_call' && n.subject.id === 't3');
  const day = { from: at(0, 0), to: at(1, 0) };
  const morning = input({ tasks, now: at(0, 9) });
  const early = callOf(planned(morning).wanted);
  assert.deepEqual([early.level, early.estimated, early.due_at, early.expires_at], [2, true, at(0, 11), at(0, 11, 30)]);
  const made = decide([early], [], contextOf({ input: morning }, morning.now), morning.now, { armed: true, doable: new Set(), day, makeId: () => 'row' });
  const rows = applyDecision([], made, morning.now, { words: () => ({ title: 'T', body: 'B', detail: 'D' }) });
  const later = input({ tasks, now: at(0, 11, 15) });
  const close = callOf(planned(later).wanted);
  assert.deepEqual([close.key, close.level, close.estimated, close.due_at, close.expires_at], [early.key, 3, false, at(0, 13, 15), at(0, 13, 30)]);
  const moved = decide([close], rows, contextOf({ input: later }, later.now), later.now, { armed: true, doable: new Set(), day, makeId: () => 'new' });
  assert.deepEqual([moved.create, moved.move.map((m) => [m.id, m.due_at, m.expires_at, m.level])], [[], [['row', at(0, 13, 15), at(0, 13, 30), 3]]]);
});

test('now keeps a date: the last call is said at once, until the first grid step after now (E1); at level 3 only when nothing later fits however the rest moves (review M4)', () => {
  // An hour due 11:30 AM whose block has run since 9 AM; ninety minutes due 12:15 PM after it. At 9:20 AM.
  const tasks = [task('r', { deadline_ts: at(0, 11, 30), deadline_kind: 'hard' }), task('s', { duration_minutes: 90, deadline_ts: at(0, 12, 15), deadline_kind: 'hard' })];
  const inp = input({ tasks, now: at(0, 9, 20) });
  const p = planSchedule({ ...inp, previous: [block('b0', 'r', at(0, 9), at(0, 10)), block('b1', 's', at(0, 10), at(0, 11, 30))], makeId: () => 'x' });
  const call = want(inp, p).find((n) => n.kind === 'last_call' && n.subject.id === 'r');
  // With 's' let go it would fit from 9:30 AM too: the surest moment, level 2, not "any later".
  assert.deepEqual([call.level, call.estimated, call.due_at, call.expires_at, call.reason[0]], [2, false, at(0, 9, 20), at(0, 9, 30), { term: 'latest_start', at: at(0, 9, 30), now: true, firm: false }]);
  const said = nudgeWords('last_call', call.reason, { now: inp.now, titles: { r: 'Report' }, subject: call.subject, estimated: false });
  assert.deepEqual([said.title, said.body], ['Best started now', 'Start now to be sure of a fixed date.']);
  assert.match(said.detail, /^Start ‘Report’ now to be sure of .*11:30 AM\.$/);
});

test('a hard date\'s last call is fifteen minutes before its latest start when confirmed; unconfirmed, at level 2 with about, fifteen earlier still', () => {
  const report = task('report', { duration_minutes: 120, deadline_ts: at(1, 12), deadline_kind: 'hard' });
  const inp = input({ tasks: [report] });
  const { plan: p, wanted } = planned(inp);
  const o = obligationsOf(inp, p, { checks: 8, wholePlans: 0, confirm: 0 })[0];
  const call = wanted.find((n) => n.kind === 'last_call');
  assert.deepEqual([call.key, call.due_at, call.expires_at], [`last_call:report:${at(1, 12)}`, o.latest_start - LAST_CALL_MS - ABOUT_EARLIER_MS, o.latest_start]);
  assert.equal(ABOUT_EARLIER_MS, LAST_CALL_MS, 'one margin earlier');
  assert.deepEqual(call.reason, [{ term: 'latest_start', at: o.latest_start }, { term: 'deadline', deadline_ts: at(1, 12), deadline_kind: 'hard' }]);
  // Far from its moment it is not yet confirmed: said all the same, its time an estimate, one level lower and earlier.
  assert.deepEqual([call.level, call.estimated], [2, true]);
  // Read near its moment, the planner confirms it: level 3, a margin before.
  const near = { ...inp, now: o.latest_start - 40 * MIN };
  const close = want(near, planSchedule({ ...near, previous: p.blocks, makeId: () => 'x' })).find((n) => n.kind === 'last_call');
  assert.deepEqual([close.level, close.estimated, close.due_at], [3, false, close.expires_at - LAST_CALL_MS]);
});

test('a start only well before its last call, and expiring at it; room to spare only with a margin', () => {
  const report = task('report', { duration_minutes: 120, deadline_ts: at(3, 12), deadline_kind: 'hard' });
  const inp = input({ tasks: [report] });
  const o = (rec, margin) => ({ type: 'task', id: 'report', title: 'report', deadline_ts: at(3, 12), deadline_kind: 'hard', remaining_minutes: 120, margin_minutes: margin,
    state: 'protected', latest_start: at(3, 10), recommended_start: rec, short_minutes: 0, planned_start: null, planned_end: null });
  const wanted = (rec, margin = 0) => wantedNudges({ input: inp, plan: plan(), obligations: [o(rec, margin)], unknowns: [], lead: 5 * MIN }, { horizonMs: 4 * 24 * HOUR });
  // Unconfirmed (three days ahead), the last call is due at 9:30 AM: a start at 9:30 or 9:16 is the last call's to say.
  for (const rec of [at(3, 9, 30), at(3, 9, 16)]) assert.deepEqual(kinds(wanted(rec)), ['last_call'], new Date(rec).toISOString());
  const [start, call] = wanted(at(3, 9, 15));
  assert.deepEqual([start.kind, start.due_at, start.expires_at, call.kind, call.due_at, call.level], ['start', at(3, 9, 15), at(3, 9, 30), 'last_call', at(3, 9, 30), 2]);
  assert.deepEqual(start.reason[0], { term: 'past_recommended_start', at: at(3, 9, 15), margin_minutes: 0 });
  assert.equal(wanted(at(3, 8), 30)[0].reason[0].margin_minutes, 30);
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

test('review M5: a task that waits is not up next and not "a good time to start"; its last call and "no longer fits" say what it waits on', () => {
  const sam = new Map([['report', { on: 'Sam', after: null }]]);
  // Up next: held while it waits.
  const blocks = [block('r1', 'report', at(0, 14), at(0, 15))];
  const dated = task('report', { deadline_ts: at(4, 12), deadline_kind: 'soft' });
  assert.deepEqual(kinds(want(input({ tasks: [dated] }), plan({ blocks }))), ['up_next']);
  assert.deepEqual(want(input({ tasks: [dated] }), plan({ blocks }), { waits: sam }), []);
  // A good time to start: held; the last call stays, with the wait in its reason.
  const report = task('report', { duration_minutes: 120, deadline_ts: at(3, 12), deadline_kind: 'hard' });
  const o = { type: 'task', id: 'report', title: 'report', deadline_ts: at(3, 12), deadline_kind: 'hard', remaining_minutes: 120, margin_minutes: 0,
    state: 'protected', latest_start: at(3, 10), recommended_start: at(3, 8), short_minutes: 0, planned_start: null, planned_end: null };
  const of = (waits) => wantedNudges({ input: input({ tasks: [report] }), plan: plan(), obligations: [o], unknowns: [], lead: 5 * MIN, waits }, { horizonMs: 4 * 24 * HOUR });
  assert.deepEqual(kinds(of(new Map())), ['start', 'last_call']);
  const [call] = of(sam);
  assert.equal(call.kind, 'last_call');
  assert.deepEqual(call.reason.at(-1), { term: 'waits', on: 'Sam', after: null });
  assert.deepEqual(of(new Map([['report', { on: null, after: 'Draft' }]]))[0].reason.at(-1), { term: 'waits', on: null, after: 'Draft' });
  // No longer fits: said, with the wait.
  const big = task('report', { duration_minutes: 600, deadline_ts: at(0, 15), deadline_kind: 'hard' });
  const { plan: p } = planned(input({ tasks: [big] }));
  const risk = want(input({ tasks: [big] }), p, { waits: sam }).filter((n) => n.kind !== 'up_next');
  assert.deepEqual(kinds(risk), ['at_risk']);
  assert.deepEqual(risk[0].reason.at(-1), { term: 'waits', on: 'Sam', after: null });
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

// ---------- whether, when and how (decide, passes, applyDecision) ----------

const T = at(0, 12);
const NONE = { night: null, session: null, time_off: null, quiet: null };
const DAY = { from: at(0, 0), to: at(1, 0) };
/** A wanted nudge about task (or event, for a leave) `id`. */
const w = (kind, id, { level = 1, due = T, expires = T + 60 * MIN, fact = String(at(4, 12)), estimated = false, key } = {}) => ({
  key: key ?? `${kind}:${id}:${fact}`, kind, subject: { type: kind === 'leave' ? 'event' : 'task', id }, fact, level, estimated,
  due_at: due, expires_at: expires, reason: [{ term: 'deadline', deadline_ts: Number(fact), deadline_kind: 'soft' }],
});
const ids2 = () => { let n = 0; return () => `n${++n}`; };
/** One pass: decide, then apply. → { decision, rows } */
const step = (wanted, rows, now, { context = NONE, armed = true, doable = new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g']), makeId = ids2() } = {}) => {
  // As wantedNudges says it: a due_at before now is now.
  const decision = decide(wanted.map((x) => ({ ...x, due_at: Math.max(x.due_at, now) })), rows, context, now, { armed, doable, day: DAY, makeId });
  return { decision, rows: applyDecision(rows, decision, now) };
};
const statusOf = (rows, key) => rows.find((r) => r.key === key)?.status;
const EMPTY = { create: [], revive: [], move: [], withdraw: [], resolve: [], expire: [], hold: [], deliver: [] };

test('passes: every kind × 4 levels × the 16 contexts, against the table', () => {
  const UNTIL = { night: 420, session: 60, time_off: 120, quiet: 180 };
  // For each set of contexts (n night, s session, t time off, q quiet): what holds a nudge below
  // level 3 that is not a leave, and what holds one at level 3. A leave at level 2 is never held; one
  // at level 1 (no way there, after planned work) is held like anything gentle. A last call at any
  // level is held as level 3 is (review E9: unconfirmed, it is quieter, never held more).
  const TABLE = {
    '': [null, null], n: ['night', 'night'], s: ['session', null], t: ['time_off', null], q: ['quiet', null],
    ns: ['session', 'night'], nt: ['time_off', 'night'], nq: ['quiet', 'night'], st: ['session', null], sq: ['session', null], tq: ['time_off', null],
    nst: ['session', 'night'], nsq: ['session', 'night'], ntq: ['time_off', 'night'], stq: ['session', null], nstq: ['session', 'night'],
  };
  const LETTERS = { night: 'n', session: 's', time_off: 't', quiet: 'q' };
  let judged = 0;
  for (let mask = 0; mask < 16; mask++) {
    const on = CONTEXTS.filter((_, i) => mask & (1 << i));
    const context = { ...NONE, ...Object.fromEntries(on.map((c) => [c, { until: T + UNTIL[c] * MIN }])) };
    const [gentle, strong] = TABLE[on.map((c) => LETTERS[c]).join('')];
    for (const kind of KINDS) {
      for (const level of [0, 1, 2, 3]) {
        const why = kind === 'leave' && level >= 2 ? null : level === 3 || kind === 'last_call' ? strong : gentle;
        assert.deepEqual(passes({ kind, level }, context), why && { why, until: context[why].until }, `${kind} ${level} ${on}`);
        judged += 1;
      }
    }
  }
  assert.equal(judged, 16 * KINDS.length * 4);
  assert.equal(KINDS.length, 8);
});

test('contextOf: a night, a session, time off and quiet that cover now, each with its end', () => {
  const inp = input({ now: T, events: [{ id: 'off', title: TIME_OFF, start_ts: T - HOUR, end_ts: T + HOUR }, { id: 'x', title: 'Lunch', start_ts: T, end_ts: T + 2 * HOUR }] });
  assert.deepEqual(contextOf({ input: inp, night: [{ start_ts: T - HOUR, end_ts: T + 5 * HOUR }], session: { until: T + 30 * MIN }, quietUntil: T + 2 * HOUR }, T), {
    night: { until: T + 5 * HOUR }, session: { until: T + 30 * MIN }, time_off: { until: T + HOUR }, quiet: { until: T + 2 * HOUR },
  });
  assert.deepEqual(contextOf({ input: inp, session: { until: T }, quietUntil: T }, T + HOUR), NONE);
});

test('a row past its time is expired and never said', () => {
  const { rows } = step([w('start', 'a', { due: T + 10 * MIN, expires: T + 20 * MIN })], [], T);
  const later = step([], rows, T + 20 * MIN);
  assert.deepEqual(later.decision.expire, ['n1']);
  assert.deepEqual(later.decision.deliver, []);
  assert.equal(later.rows[0].status, 'expired');
});

test('a key no longer wanted: withdrawn before it was said, resolved after', () => {
  const a = w('start', 'a');
  const b = w('start', 'b', { due: T + 30 * MIN });
  const { rows } = step([a, b], [], T);
  assert.deepEqual([statusOf(rows, a.key), statusOf(rows, b.key)], ['sent', 'pending']);
  const gone = step([], rows, T + 10 * MIN);
  assert.deepEqual(gone.decision.resolve, ['n1']);
  assert.deepEqual(gone.decision.withdraw, [{ id: 'n2', why: 'gone' }]);
  assert.deepEqual(gone.rows.map((r) => r.status), ['resolved', 'withdrawn']);
});

test('held at night until the night ends, then said if still wanted, dropped if not', () => {
  const night = { ...NONE, night: { until: T + 2 * HOUR } };
  const a = w('start', 'a', { expires: T + 5 * HOUR });
  const b = w('start', 'b', { expires: T + 5 * HOUR });
  const { rows } = step([a, b], [], T, { context: night });
  assert.deepEqual(rows.map((r) => [r.status, r.why, r.held_until]), [['held', 'night', T + 2 * HOUR], ['held', 'night', T + 2 * HOUR]]);
  // Still night: nothing written.
  assert.deepEqual(step([{ ...a, due_at: T + HOUR }, { ...b, due_at: T + HOUR }], rows, T + HOUR, { context: night }).decision, EMPTY);
  const morning = step([{ ...a, due_at: T + 2 * HOUR }], rows, T + 2 * HOUR);
  assert.deepEqual(morning.decision.deliver, [{ id: 'n1', quiet: false }]);
  assert.deepEqual(morning.decision.withdraw, [{ id: 'n2', why: 'gone' }]);
  assert.deepEqual(morning.rows[0].held, [{ why: 'night', from: T, until: T + 2 * HOUR }]);
});

test('held in a session and released when it ends: in order, one sound', () => {
  const session = { ...NONE, session: { until: T + HOUR } };
  const wanted = [w('up_next', 'a', { level: 0 }), w('start', 'b', { due: T + 5 * MIN }), w('up_next', 'c', { due: T + 10 * MIN })];
  const { rows } = step(wanted, [], T + 10 * MIN, { context: session });
  assert.deepEqual(rows.map((r) => r.why), ['session', 'session', 'session']);
  const after = step(wanted.map((x) => ({ ...x, due_at: T + HOUR })), rows, T + HOUR);
  // Level 3 first, then 2, then the rest by due_at (here all due at once: by key); one gentle sound a pass.
  assert.deepEqual(after.decision.deliver, [{ id: 'n2', quiet: false }, { id: 'n1', quiet: true }, { id: 'n3', quiet: true }]);
});

test('a task that cannot be worked on now is held, and said when it can', () => {
  const a = w('start', 'a');
  const { rows } = step([a], [], T, { doable: new Set() });
  assert.deepEqual([rows[0].status, rows[0].why, rows[0].held_until], ['held', 'not_workable', null]);
  assert.deepEqual(step([a], rows, T + MIN, { doable: new Set() }).decision, EMPTY);
  assert.deepEqual(step([a], rows, T + 2 * MIN).decision.deliver, [{ id: 'n1', quiet: false }]);
  // An event's leave does not ask whether a task can be worked on.
  assert.deepEqual(step([w('leave', 'e', { level: 2 })], [], T, { doable: new Set() }).decision.deliver, [{ id: 'n1', quiet: false }]);
});

test('a third gentle nudge within the hour is said quietly', () => {
  let rows = [];
  const quiet = [];
  for (const [i, id] of ['a', 'b', 'c'].entries()) {
    const now = T + i * 20 * MIN;
    const r = step([w('start', id, { due: now })], rows, now, { makeId: () => id });
    rows = r.rows;
    quiet.push(r.decision.deliver[0].quiet);
  }
  assert.deepEqual(quiet, [false, false, true]);
  // An hour after the first, a gentle one sounds again.
  assert.deepEqual(step([w('start', 'd', { due: T + 61 * MIN })], rows, T + 61 * MIN, { makeId: () => 'd' }).decision.deliver, [{ id: 'd', quiet: false }]);
});

test('a second about the same task within three hours is said quietly', () => {
  const first = step([w('start', 'a')], [], T);
  const call = w('last_call', 'a', { due: T + 2 * HOUR, expires: T + 3 * HOUR });
  const second = step([call], first.rows, T + 2 * HOUR, { makeId: () => 'x' });
  assert.deepEqual(second.decision.deliver, [{ id: 'x', quiet: true }]);
  // Three hours on, it sounds.
  const later = step([{ ...call, key: 'k2', due_at: T + 3 * HOUR, expires_at: T + 4 * HOUR }], first.rows, T + 3 * HOUR, { makeId: () => 'y' });
  assert.deepEqual(later.decision.deliver, [{ id: 'y', quiet: false }]);
});

test('six in the hour: the seventh is quiet whatever its level', () => {
  let rows = [];
  const quiet = [];
  for (let i = 0; i < 7; i++) {
    const now = T + i * 5 * MIN;
    const r = step([w('leave', `e${i}`, { level: 2, due: now, expires: now + 10 * MIN })], rows, now, { makeId: () => `e${i}` });
    rows = r.rows;
    quiet.push(r.decision.deliver[0].quiet);
  }
  assert.deepEqual(quiet, [false, false, false, false, false, false, true]);
});

test('level 0 is never sounded, and does not count against the budget', () => {
  let rows = [];
  for (const [i, id] of ['a', 'b', 'c'].entries()) {
    const r = step([w('up_next', id, { level: 0, due: T + i * MIN })], rows, T + i * MIN, { makeId: () => id });
    assert.deepEqual(r.decision.deliver, [{ id, quiet: true }]);
    rows = r.rows;
  }
  assert.deepEqual(step([w('start', 'd', { due: T + 3 * MIN })], rows, T + 3 * MIN, { makeId: () => 'd' }).decision.deliver, [{ id: 'd', quiet: false }]);
});

test('not now on a soft date: nothing about it today; on a hard date: nothing until its last call, which is said', () => {
  // Soft: silenced to the end of the owner's day.
  const start = w('start', 'a', { expires: T + 10 * HOUR });
  const first = step([start], [], T);
  const soft = first.rows.map((r) => ({ ...r, ...answerFields(first.rows, r, 'not_now', T + MIN, { dayEnd: DAY.to }) }));
  assert.equal(soft[0].silenced_until, DAY.to);
  const upNext = w('up_next', 'a', { key: 'up_next:blk:1', due: T + 3 * HOUR, expires: T + 4 * HOUR });
  // What it silences waits until the silence ends, and is judged again then.
  const waits = step([upNext], soft, T + 3 * HOUR);
  assert.deepEqual(waits.decision.hold, [{ id: 'n1', why: 'silenced', until: DAY.to }]);
  assert.deepEqual(step([{ ...upNext, expires_at: DAY.to + HOUR }], waits.rows, DAY.to).decision.deliver, [{ id: 'n1', quiet: false }]);
  // A leave about it is not silenced.
  const pin = { ...w('leave', 'a', { level: 2, key: 'leave:p1:1', due: T + 3 * HOUR, expires: T + 4 * HOUR }), subject: { type: 'task', id: 'a' } };
  assert.deepEqual(step([pin], soft, T + 3 * HOUR, { makeId: () => 'p' }).decision.deliver, [{ id: 'p', quiet: false }]);
  // Hard: silenced until the last call's due_at; the last call is said then.
  const call = w('last_call', 'a', { level: 3, due: T + 2 * HOUR, expires: T + 2 * HOUR + 15 * MIN });
  const both = step([start, call], [], T);
  const sent = both.rows.find((r) => r.kind === 'start');
  const hard = both.rows.map((r) => (r === sent ? { ...r, ...answerFields(both.rows, r, 'not_now', T + MIN, { dayEnd: DAY.to }) } : r));
  assert.equal(hard.find((r) => r.kind === 'start').silenced_until, T + 2 * HOUR);
  assert.deepEqual(step([{ ...upNext, due_at: T + HOUR }, call], hard, T + HOUR).decision.hold, [{ id: 'n1', why: 'silenced', until: T + 2 * HOUR }]);
  assert.deepEqual(step([call], hard, T + 2 * HOUR).decision.deliver, [{ id: 'n2', quiet: false }]);
  // An unconfirmed last call (level 2, about) is not silenced either, nor held as not workable, nor by quiet (review E9).
  const about = { ...w('last_call', 'a', { level: 2, due: T + 3 * HOUR, expires: T + 4 * HOUR }), estimated: true };
  const quiet = { ...NONE, quiet: { until: DAY.to }, session: { until: DAY.to } };
  assert.deepEqual(step([about], soft, T + 3 * HOUR, { makeId: () => 'u', doable: new Set(), context: quiet }).decision.deliver, [{ id: 'u', quiet: false }]);
  // The night holds it, as it holds a confirmed one.
  assert.deepEqual(step([about], soft, T + 3 * HOUR, { makeId: () => 'u', context: { ...NONE, night: { until: DAY.to } } }).decision.hold, [{ id: 'u', why: 'night', until: DAY.to }]);
});

test('let slip: nothing about that task while its date is the same; a new date speaks', () => {
  const first = step([w('at_risk', 'a', { level: 3 }), w('last_call', 'a', { due: T + HOUR, expires: T + 2 * HOUR })], [], T);
  const slipped = first.rows.map((r) => (r.kind === 'at_risk' ? { ...r, ...answerFields(first.rows, r, 'let_slip', T + MIN, { dayEnd: DAY.to }) } : r));
  const same = step([w('last_call', 'a', { due: T + HOUR, expires: T + 2 * HOUR }), w('up_next', 'a', { key: 'up_next:blk:1', due: T + HOUR })], slipped, T + HOUR);
  assert.deepEqual(same.decision.create, []);
  assert.deepEqual(same.decision.withdraw, [{ id: 'n2', why: 'let_slip' }]);
  const moved = String(at(5, 12));
  const later = step([w('start', 'a', { fact: moved, due: T + 2 * HOUR, expires: T + 3 * HOUR })], same.rows, T + 2 * HOUR, { makeId: () => 'new' });
  assert.deepEqual(later.decision.deliver, [{ id: 'new', quiet: false }]);
});

test('arming: what is already due is recorded and not said', () => {
  const { decision, rows } = step([w('leave', 'e', { level: 2 }), w('start', 'a', { due: T + HOUR, expires: T + 2 * HOUR })], [], T, { armed: false });
  assert.deepEqual(decision.deliver, []);
  assert.deepEqual(rows.map((r) => r.status), ['baseline', 'pending']);
  // Armed, the later one is said at its time and the first never.
  assert.deepEqual(step([w('start', 'a', { due: T + HOUR, expires: T + 2 * HOUR })], rows, T + HOUR).decision.deliver, [{ id: 'n2', quiet: false }]);
});

test('a wanted change moves a waiting row; a held one whose time moved ahead waits again', () => {
  const a = w('up_next', 'a', { due: T + HOUR, expires: T + 2 * HOUR });
  const { rows } = step([a], [], T);
  const moved = step([{ ...a, due_at: T + 90 * MIN }], rows, T);
  assert.deepEqual(moved.decision.move, [{ id: 'n1', due_at: T + 90 * MIN, expires_at: T + 2 * HOUR, level: 1, estimated: false, reason: a.reason }]);
  const held = step([{ ...a, due_at: T + HOUR }], rows, T + HOUR, { doable: new Set() }).rows;
  assert.equal(held[0].status, 'held');
  assert.equal(applyDecision(held, { ...EMPTY, move: [{ id: 'n1', due_at: T + 2 * HOUR, expires_at: T + 3 * HOUR, level: 1, estimated: false, reason: a.reason }] }, T + HOUR)[0].status, 'pending');
  // Words are made again for a created or moved row.
  const words = (r) => ({ title: 'T', body: `due ${r.due_at}`, detail: 'D' });
  assert.equal(applyDecision(rows, moved.decision, T, { words })[0].body, `due ${T + 90 * MIN}`);
});

test('deciding again on the result changes nothing', () => {
  const wanted = [w('leave', 'e', { level: 2 }), w('start', 'a'), w('start', 'b'), w('up_next', 'c', { due: T + HOUR }), w('start', 'd', { due: T - HOUR })];
  const once = step(wanted, [], T, { context: { ...NONE, quiet: { until: T + 30 * MIN } }, doable: new Set(['a', 'c']) });
  const again = decide(wanted.map((x) => ({ ...x, due_at: Math.max(x.due_at, T) })), once.rows, { ...NONE, quiet: { until: T + 30 * MIN } }, T, { armed: true, doable: new Set(['a', 'c']), day: DAY, makeId: ids2() });
  assert.deepEqual(again, EMPTY);
});

test('a pin of a task whose date has passed calls for nothing', () => {
  const late = task('late', { deadline_ts: at(0, 9), deadline_kind: 'hard' });
  assert.deepEqual(want(input({ tasks: [late] }), plan({ blocks: [block('p1', 'late', at(0, 18), at(0, 19), { locked: 1 })] })), []);
});

test('an up-next due while its task cannot be worked on is held until its block starts', () => {
  const next = { ...w('up_next', 'a', { due: T - 5 * MIN, expires: T + 15 * MIN }), reason: [{ term: 'planned_next', start_ts: T, end_ts: T + HOUR }] };
  const { rows } = step([next], [], T - 5 * MIN, { doable: new Set() });
  assert.deepEqual([rows[0].status, rows[0].why, rows[0].held_until], ['held', 'not_workable', T]);
  assert.deepEqual(step([next], rows, T).decision.deliver, [{ id: 'n1', quiet: false }]);
});

test('a row withdrawn as no longer wanted, or by the switch, and never said, comes back when its key is wanted again; an answer is final', () => {
  const a = w('leave', 'e', { level: 2, due: T + HOUR, expires: T + 2 * HOUR });
  const { rows } = step([a], [], T);
  // The event moves away: withdrawn; it moves back: the same row waits again, with its words.
  const away = step([], rows, T + MIN).rows;
  assert.deepEqual(away.map((r) => [r.status, r.why]), [['withdrawn', 'gone']]);
  const back = step([a], away, T + 2 * MIN);
  assert.deepEqual(back.decision.revive, [{ id: 'n1', status: 'pending', due_at: T + HOUR, expires_at: T + 2 * HOUR, level: 2, estimated: false, reason: a.reason }]);
  assert.deepEqual(back.decision.create, []);
  assert.deepEqual(back.rows.map((r) => [r.status, r.why, r.held_until]), [['pending', null, null]]);
  assert.deepEqual(step([a], back.rows, T + HOUR).decision.deliver, [{ id: 'n1', quiet: false }]);
  // Switched off and on (not armed): what is due by then is recorded, not said; what is ahead waits.
  const off = rows.map((r) => ({ ...r, status: 'withdrawn', why: 'off' }));
  assert.deepEqual(step([a], off, T + HOUR, { armed: false }).rows.map((r) => r.status), ['baseline']);
  assert.deepEqual(step([a], off, T + 30 * MIN, { armed: false }).rows.map((r) => r.status), ['pending']);
  // Revived and due at once: judged in the same pass.
  assert.deepEqual(step([a], away, T + HOUR).decision.deliver, [{ id: 'n1', quiet: false }]);
  // Withdrawn by an answer: final.
  for (const why of ['silenced', 'let_slip']) assert.deepEqual(step([a], rows.map((r) => ({ ...r, status: 'withdrawn', why })), T + 2 * MIN).decision, EMPTY, why);
});

test('alarmsOf: when the phone rings what waits, through silence, night, time off, quiet and the session, and whether it sounds by the budget', () => {
  const row = (id, fields = {}) => ({
    id, key: `up_next:${id}:`, kind: 'up_next', subject_type: 'task', subject_id: id, level: 1, status: 'pending', due_at: T, expires_at: T + 4 * HOUR, held_until: null, ...fields,
  });
  const dayOf = (t) => ({ from: t - (t % (24 * HOUR)), to: t - (t % (24 * HOUR)) + 24 * HOUR });
  const facts = (extra = {}) => ({ night: [], events: [], quietUntil: null, session: null, silenced: new Map(), sounding: [], dayOf, ...extra });
  const one = (r, extra, now = T - HOUR) => alarmsOf([r], facts(extra), now).get(r.id);
  // Nothing holds it: at its time, sounding; level 0 shown without a sound.
  assert.deepEqual(one(row('a')), { at: T, sound: true });
  assert.deepEqual(one(row('a', { level: 0 })), { at: T, sound: false });
  // Quiet to 1 PM, then a session to 2 PM: rings at 2 PM. Time off to 3 PM after that: at 3 PM.
  const quietThenSession = { quietUntil: T + HOUR, session: { until: T + 2 * HOUR } };
  assert.deepEqual(one(row('a'), quietThenSession), { at: T + 2 * HOUR, sound: true });
  assert.deepEqual(one(row('a'), { ...quietThenSession, events: [{ id: 'off', title: TIME_OFF, start_ts: T + HOUR, end_ts: T + 3 * HOUR }] }), { at: T + 3 * HOUR, sound: true });
  // The session ends past its time: no alarm. A night holds it; a leave at level 2 and a last call are not held by quiet.
  assert.equal(one(row('a', { expires_at: T + HOUR }), quietThenSession), null);
  const night = [{ start_ts: T - HOUR, end_ts: T + 2 * HOUR }];
  assert.deepEqual(one(row('a'), { night }), { at: T + 2 * HOUR, sound: true });
  assert.deepEqual(one(row('e', { kind: 'leave', level: 2 }), { night, quietUntil: T + HOUR }), { at: T, sound: true });
  assert.deepEqual(one(row('e', { kind: 'leave', level: 1 }), { quietUntil: T + HOUR }), { at: T + HOUR, sound: true });
  assert.deepEqual(one(row('c', { kind: 'last_call', level: 3 }), { quietUntil: T + HOUR, session: { until: T + 2 * HOUR } }), { at: T, sound: true });
  assert.deepEqual(one(row('c', { kind: 'last_call', level: 3 }), { night }), { at: T + 2 * HOUR, sound: true });
  // Silenced by a Not now: after the silence; a leave is not silenced.
  const silenced = new Map([['task:a', T + 30 * MIN]]);
  assert.deepEqual(one(row('a'), { silenced }), { at: T + 30 * MIN, sound: true });
  // Held: when it is released; held with no end known (not workable, no block ahead), no alarm.
  assert.deepEqual(one(row('a', { status: 'held', held_until: T + 20 * MIN })), { at: T + 20 * MIN, sound: true });
  assert.equal(one(row('a', { status: 'held', held_until: null })), null);
  // A time already passed is now.
  assert.deepEqual(one(row('a'), {}, T + MIN), { at: T + MIN, sound: true });
  // The budget: two gentle an hour, one gentle at one instant; what was said counts.
  const three = alarmsOf([row('a'), row('b'), row('c', { due_at: T + 10 * MIN }), row('d', { due_at: T + 70 * MIN })], facts(), T - HOUR);
  assert.deepEqual([...three.values()].map((x) => x.sound), [true, false, true, true]);
  const after = alarmsOf([row('a')], facts({ sounding: [{ at: T - 10 * MIN, level: 1, subject: 'task:x' }, { at: T - 5 * MIN, level: 1, subject: 'task:y' }] }), T - MIN);
  assert.deepEqual(after.get('a'), { at: T, sound: false });
  // A gentle leave counts as gentle; level 2 is not counted against the gentle budget.
  const mixed = alarmsOf([row('e', { kind: 'leave', level: 2 }), row('a'), row('b', { due_at: T + MIN })], facts(), T - HOUR);
  assert.deepEqual([...mixed.values()].map((x) => x.sound), [true, true, true]);
});

test('alarmsOf with the plan: an up-next not workable at its time rings at its block; a start rings when it first can be worked on, or not at all (E6, N22)', () => {
  const dayOf = (t) => ({ from: t - (t % (24 * HOUR)), to: t - (t % (24 * HOUR)) + 24 * HOUR });
  const now = at(0, 10);
  const report = task('report', { deadline_ts: at(0, 20), deadline_kind: 'hard' });
  const meeting = { id: 'm', title: 'Meeting', start_ts: at(0, 11), end_ts: at(0, 12, 30) };
  const inp = input({ tasks: [report], events: [meeting], now });
  const p = plan({ blocks: [block('r1', 'report', at(0, 12, 30), at(0, 13, 30))] });
  const facts = { night: [], events: [], quietUntil: null, session: null, silenced: new Map(), sounding: [], dayOf, ...workableFacts(inp, p) };
  const row = (id, fields) => ({ id, key: id, subject_type: 'task', subject_id: 'report', level: 1, status: 'pending', held_until: null, why: null, expires_at: at(0, 19), ...fields });
  const upNext = row('u', { kind: 'up_next', due_at: at(0, 12, 25), expires_at: at(0, 12, 45), reason: [{ term: 'planned_next', start_ts: at(0, 12, 30), end_ts: at(0, 13, 30) }] });
  const start = row('s', { kind: 'start', due_at: at(0, 11, 15), reason: [] });
  const held = row('h', { kind: 'start', status: 'held', why: 'not_workable', held_until: null, due_at: at(0, 10, 30), reason: [] });
  const leave = row('l', { kind: 'leave', subject_type: 'event', subject_id: 'm', level: 2, due_at: at(0, 10, 55), expires_at: at(0, 11), reason: [] });
  // Each alone: two gentle rows about one task at one moment would be the budget's to judge.
  const got = new Map([upNext, start, held, leave].map((r) => [r.id, alarmsOf([r], facts, now).get(r.id)]));
  assert.deepEqual(got.get('u'), { at: at(0, 12, 30), sound: true }, 'at its block, as the pass holds it');
  assert.deepEqual(got.get('s'), { at: at(0, 12, 30), sound: true }, 'when the meeting ends');
  assert.deepEqual(got.get('h'), { at: now, sound: true }, 'held with no end known, workable now: rings now');
  assert.deepEqual(got.get('l'), { at: at(0, 10, 55), sound: true }, 'a leave is not judged so');
  // Not workable before it expires: no alarm. A block's start past its own time: none either.
  assert.equal(alarmsOf([{ ...start, expires_at: at(0, 12, 30) }], facts, now).get('s'), null);
  assert.equal(alarmsOf([{ ...upNext, due_at: at(0, 12, 40), reason: [{ term: 'planned_next', start_ts: at(0, 12, 30), end_ts: at(0, 13, 30) }] }], { ...facts, workable: () => false }, now).get('u'), null);
  // A task that is gone is never workable; without the plan's facts (an older caller), as before.
  assert.equal(alarmsOf([{ ...start, subject_id: 'gone' }], facts, now).get('s'), null);
  const plain = { ...facts, workable: undefined, moments: undefined };
  assert.deepEqual(alarmsOf([start], plain, now).get('s'), { at: at(0, 11, 15), sound: true });
  assert.equal(alarmsOf([held], plain, now).get('h'), null);
  // The moments are what ends or starts ahead: the meeting's end, the windows' starts, an earliest start.
  const later = { ...report, earliest_start_ts: at(0, 15, 10) };
  const m = workableFacts({ ...inp, tasks: [later] }, p).moments;
  assert.ok(m.includes(at(0, 12, 30)) && m.includes(at(0, 18)) && m.includes(at(0, 15, 10)) && m.every((x) => x > now), m.join());
  assert.deepEqual(alarmsOf([{ ...start, due_at: at(0, 14) }], { ...facts, ...workableFacts({ ...inp, tasks: [later] }, p) }, now).get('s'), { at: at(0, 15, 10), sound: true });
});

// ---------- the follow-up (Phase 8b Task 16) ----------

/** A wanted follow-up about task `id`, at `ts` (said from `due`, standing a day). */
const fu = (id, { ts = T, due = ts, since = at(-3, 9), on = 'Sam' } = {}) => ({
  key: `follow_up:${id}:${ts}`, kind: 'follow_up', subject: { type: 'task', id }, fact: String(ts), level: 1, estimated: false,
  due_at: due, expires_at: ts + FOLLOW_UP_STANDS_MS, reason: [{ term: 'waiting', on, since }],
});

test('a follow-up is wanted at its time, for 24 hours, at level 1, once per time given', () => {
  const since = at(-2, 9);
  const waiting = [{ task_id: 'r', on: 'Sam', since, follow_up_ts: at(0, 15) }];
  const wanted = want(input(), plan(), { waiting });
  assert.deepEqual(wanted, [{
    key: `follow_up:r:${at(0, 15)}`, kind: 'follow_up', subject: { type: 'task', id: 'r' }, fact: String(at(0, 15)), level: 1, estimated: false,
    due_at: at(0, 15), expires_at: at(0, 15) + 24 * HOUR, reason: [{ term: 'waiting', on: 'Sam', since }],
  }]);
  assert.equal(FOLLOW_UP_STANDS_MS, 24 * HOUR);
  // Its time passed: due now, until a day after it; a day after: nothing.
  assert.equal(want(input({ now: at(1, 9) }), plan(), { waiting })[0].due_at, at(1, 9));
  assert.deepEqual(want(input({ now: at(1, 15) }), plan(), { waiting }), []);
  // Beyond the horizon: not yet. The same time read again is the same key: said once.
  assert.deepEqual(want(input(), plan(), { waiting: [{ ...waiting[0], follow_up_ts: at(3, 15) }] }), []);
  assert.equal(want(input({ now: at(0, 11) }), plan(), { waiting })[0].key, wanted[0].key);
  // Another time given: another key.
  assert.notEqual(want(input(), plan(), { waiting: [{ ...waiting[0], follow_up_ts: at(0, 16) }] })[0].key, wanted[0].key);
  // It names nobody's plan: no planner input is needed for it.
  assert.deepEqual(kinds(want(input({ tasks: [] }), plan(), { waiting })), ['follow_up']);
});

test('none for a task that is done, that no longer waits, or with no time given', () => {
  // facts.waiting holds open tasks only (wantedAt reads them so); an entry without a person or a time asks nothing.
  const since = at(-2, 9);
  assert.deepEqual(want(input(), plan(), { waiting: [{ task_id: 'r', on: 'Sam', since, follow_up_ts: null }] }), []);
  assert.deepEqual(want(input(), plan(), { waiting: [{ task_id: 'r', on: null, since, follow_up_ts: at(0, 15) }] }), []);
  assert.deepEqual(want(input(), plan(), { waiting: [] }), []);
  assert.deepEqual(want(input(), plan()), []);
});

test('held by the night, a session, time off and Quiet, and released at their end', () => {
  for (const c of CONTEXTS) {
    const context = { ...NONE, [c]: { until: T + HOUR } };
    const { rows } = step([fu('a')], [], T, { context });
    assert.deepEqual([rows[0].status, rows[0].why, rows[0].held_until], ['held', c, T + HOUR], c);
    assert.deepEqual(step([fu('a', { due: T + HOUR })], rows, T + HOUR).decision.deliver, [{ id: 'n1', quiet: false }], c);
  }
  // A Not now on the same task holds it too, until the silence ends.
  const first = step([w('start', 'a')], [], T);
  const silenced = first.rows.map((r) => ({ ...r, ...answerFields(first.rows, r, 'not_now', T + MIN, { dayEnd: DAY.to }) }));
  assert.deepEqual(step([fu('a', { ts: T + HOUR })], silenced, T + HOUR, { makeId: () => 'f' }).decision.hold, [{ id: 'f', why: 'silenced', until: DAY.to }]);
  // Never past its day: expired, never said.
  const held = step([fu('a')], [], T, { context: { ...NONE, quiet: { until: T + 2 * DAY.to } } }).rows;
  assert.deepEqual(step([], held, T + FOLLOW_UP_STANDS_MS).decision.expire, ['n1']);
});

test('a third follow-up in one day is said quietly; two in one pass: one sounds', () => {
  assert.equal(FOLLOW_UP.perDay, 2);
  const both = step([fu('a'), fu('b')], [], T);
  assert.deepEqual(both.decision.deliver, [{ id: 'n1', quiet: false }, { id: 'n2', quiet: true }]);
  // Three hours apart, three in a day: the third is quiet, whatever the hour.
  let rows = [];
  const quiet = [];
  for (const [i, id] of ['a', 'b', 'c'].entries()) {
    const now = T - 9 * HOUR + i * 3 * HOUR;
    const r = step([fu(id, { ts: now })], rows, now, { makeId: () => id });
    rows = r.rows;
    quiet.push(r.decision.deliver[0].quiet);
  }
  assert.deepEqual(quiet, [false, false, true]);
  // The next owner's day: it sounds again.
  const next = { from: DAY.to, to: DAY.to + 24 * HOUR };
  const tomorrow = decide([fu('d', { ts: DAY.to + HOUR })], rows, NONE, DAY.to + HOUR, { armed: true, doable: new Set(), day: next, makeId: () => 'd' });
  assert.deepEqual(tomorrow.deliver, [{ id: 'd', quiet: false }]);
  // Six sounds of any kind in the last hour: quiet.
  let loud = [];
  for (let i = 0; i < 6; i++) loud = step([w('leave', `e${i}`, { level: 2, due: T - 50 * MIN + i * MIN, expires: T + HOUR })], loud, T - 50 * MIN + i * MIN, { makeId: () => `e${i}` }).rows;
  assert.deepEqual(step([fu('a')], loud, T, { makeId: () => 'f' }).decision.deliver, [{ id: 'f', quiet: true }]);
});

test('a start due in the same pass sounds exactly as it would with no follow-up', () => {
  // A follow-up said an hour ago, and one due now: the gentle start is judged as if neither were there.
  const earlier = step([fu('x', { ts: T - 30 * MIN })], [], T - 30 * MIN, { makeId: () => 'x' }).rows;
  const withIt = step([w('start', 'a'), fu('b')], earlier, T);
  const without = step([w('start', 'a')], [], T);
  assert.deepEqual(withIt.decision.deliver[0], without.decision.deliver[0]);
  assert.deepEqual(withIt.decision.deliver, [{ id: 'n1', quiet: false }, { id: 'n2', quiet: false }], 'the follow-up after it, by its own budget');
  // A follow-up first in time is still judged after every other row of the pass.
  const order = step([fu('b', { ts: T - 5 * MIN, due: T }), w('start', 'a')], [], T);
  assert.deepEqual(order.decision.deliver.map((d) => order.rows.find((r) => r.id === d.id).kind), ['start', 'follow_up']);
});

/** A seeded case for the two generators below: rows of every kind but messages, follow-ups among them, contexts and what was said before. */
function followUpCase(seed) {
  const rnd = seeded(16000 + seed);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const between = (from, to) => from + Math.floor(rnd() * ((to - from) / MIN)) * MIN;
  const start = T - 6 * HOUR;
  const subjects = ['a', 'b', 'c', 'd'];
  const others = Array.from({ length: 3 + Math.floor(rnd() * 6) }, (_, i) => {
    const kind = pick(['up_next', 'start', 'last_call', 'at_risk', 'leave']);
    const level = kind === 'up_next' ? pick([0, 1]) : kind === 'start' ? 1 : kind === 'last_call' ? pick([2, 3]) : kind === 'at_risk' ? 3 : pick([1, 2]);
    const due = between(start, start + 12 * HOUR);
    return { ...w(kind, kind === 'leave' ? `e${i}` : pick(subjects), { level, due, expires: due + between(15 * MIN, 3 * HOUR) }), key: `${kind}:${i}` };
  });
  const ups = Array.from({ length: 1 + Math.floor(rnd() * 4) }, (_, i) => ({ ...fu(pick(subjects), { ts: between(start, start + 12 * HOUR) }), key: `follow_up:${i}` }));
  const interval = (p) => {
    if (rnd() >= p) return null;
    const from = between(start - HOUR, start + 12 * HOUR);
    return { start_ts: from, end_ts: from + between(15 * MIN, 4 * HOUR) };
  };
  const night = [interval(0.5)].filter(Boolean);
  const off = interval(0.3);
  const session = interval(0.4);
  const quiet = interval(0.3);
  const history = Array.from({ length: Math.floor(rnd() * 6) }, (_, i) => {
    const kind = pick(['start', 'up_next', 'leave', 'follow_up']);
    const sent = between(start - 20 * HOUR, start);
    return {
      id: `h${i}`, key: `${kind}:old${i}`, kind, subject_type: 'task', subject_id: pick(subjects), fact: '1', level: kind === 'leave' ? 2 : 1, estimated: false,
      due_at: sent, expires_at: sent + MIN, reason: [], status: 'resolved', why: null, held_until: null, quiet: rnd() < 0.3, sent_at: sent, answer: null, silenced_until: null,
    };
  });
  const doable = new Set(subjects.filter(() => rnd() < 0.8));
  return { start, others, ups, night, off, session, quiet, history, doable };
}
/** The context of a case at `now`, as contextOf reads it. */
const contextAt = (c, now) => contextOf({
  input: { events: c.off ? [{ id: 'off', title: TIME_OFF, ...c.off }] : [] }, night: c.night,
  session: c.session && c.session.start_ts <= now ? { until: c.session.end_ts } : null, quietUntil: c.quiet && c.quiet.start_ts <= now ? c.quiet.end_ts : null,
}, now);
const dayAt = (t) => ({ from: t - (((t % (24 * HOUR)) + 24 * HOUR) % (24 * HOUR)), to: t - (((t % (24 * HOUR)) + 24 * HOUR) % (24 * HOUR)) + 24 * HOUR });
/** Passes every quarter hour for twelve hours over what is wanted. → { rows, passes: [decision] } */
function played(c, wanted, history) {
  let rows = history;
  let n = 0;
  const passes = [];
  for (let now = c.start; now <= c.start + 12 * HOUR; now += 15 * MIN) {
    const live = wanted.filter((x) => Math.max(x.due_at, now) < x.expires_at).map((x) => ({ ...x, due_at: Math.max(x.due_at, now) }));
    const decision = decide(live, rows, contextAt(c, now), now, { armed: true, doable: c.doable, day: dayAt(now), makeId: () => `n${++n}` });
    rows = applyDecision(rows, decision, now);
    passes.push({ now, decision, rows });
  }
  return { rows, passes };
}

test('removing every follow-up from wanted and rows changes no other row\'s status, time, level or quiet (N34\'s twin, 300 cases)', () => {
  const fields = (r) => [r.status, r.due_at, r.level, Boolean(r.quiet), r.sent_at];
  let judged = 0;
  let sounded = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const c = followUpCase(seed);
    const all = played(c, [...c.others, ...c.ups], c.history);
    const none = played(c, c.others, c.history.filter((r) => r.kind !== 'follow_up'));
    const others = (rows) => Object.fromEntries(rows.filter((r) => r.kind !== 'follow_up').map((r) => [r.key, fields(r)]));
    assert.deepEqual(others(all.rows), others(none.rows), `seed ${seed}`);
    for (const [i, p] of all.passes.entries()) {
      assert.deepEqual(others(p.rows), others(none.passes[i].rows), `seed ${seed} at ${p.now}`);
      // At most one follow-up sounds in a pass, at most perDay in the owner's day, none while a context holds it.
      const loud = p.decision.deliver.filter((d) => !d.quiet && p.rows.find((r) => r.id === d.id).kind === 'follow_up');
      assert.ok(loud.length <= 1, `seed ${seed}`);
      if (loud.length) assert.equal(passes({ kind: 'follow_up', level: 1 }, contextAt(c, p.now)), null);
      sounded += loud.length;
    }
    const day = dayAt(c.start + 12 * HOUR);
    const byDay = all.rows.filter((r) => r.kind === 'follow_up' && r.sent_at != null && !r.quiet && r.sent_at >= day.from && r.sent_at < day.to);
    assert.ok(byDay.length <= FOLLOW_UP.perDay, `seed ${seed}`);
    judged += 1;
  }
  assert.equal(judged, 300);
  assert.ok(sounded >= 150, `follow-ups sounded in the cases: ${sounded}`);
});

test('what alarmsOf predicts for a follow-up is what decide does when the passes are played forward (300 cases)', () => {
  let compared = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const c = followUpCase(seed);
    // Every row waits from the start: made by a first pass with nothing holding and nothing due.
    const wanted = [...c.others, ...c.ups].map((x) => ({ ...x, due_at: Math.max(x.due_at, c.start + MIN) }));
    const doable = new Set(['a', 'b', 'c', 'd']);
    let n = 0;
    const first = decide(wanted.map((x) => ({ ...x, due_at: Math.max(x.due_at, c.start) })), c.history, NONE, c.start, { armed: true, doable, day: dayAt(c.start), makeId: () => `n${++n}` });
    let rows = applyDecision(c.history, first, c.start);
    const sounding = rows.filter((r) => r.sent_at != null && !r.quiet).map((r) => ({ at: r.sent_at, level: r.level, subject: `${r.subject_type}:${r.subject_id}`, kind: r.kind }));
    const waiting = rows.filter((r) => r.status === 'pending');
    const facts = {
      night: c.night, events: c.off ? [{ id: 'off', title: TIME_OFF, ...c.off }] : [], quietUntil: null, session: null, silenced: new Map(), sounding, dayOf: dayAt,
    };
    // Contexts that begin later are not known to alarmsOf: the case keeps those it can know (the night, time off).
    const known = { ...c, session: null, quiet: null };
    const predicted = alarmsOf(waiting, facts, c.start + MIN);
    // Played forward: a pass at every moment something can change.
    const moments = [...new Set([
      ...wanted.map((x) => x.due_at), ...wanted.map((x) => x.expires_at), ...c.night.map((x) => x.end_ts), ...(c.off ? [c.off.end_ts] : []),
      ...[...predicted.values()].filter(Boolean).map((x) => x.at),
    ])].filter((t) => t >= c.start + MIN && t <= c.start + 2 * 24 * HOUR).sort((a, b) => a - b);
    const actual = new Map();
    for (const now of moments) {
      const live = wanted.filter((x) => Math.max(x.due_at, now) < x.expires_at).map((x) => ({ ...x, due_at: Math.max(x.due_at, now) }));
      const decision = decide(live, rows, contextAt(known, now), now, { armed: true, doable, day: dayAt(now), makeId: () => `n${++n}` });
      rows = applyDecision(rows, decision, now);
      for (const d of decision.deliver) actual.set(d.id, { at: now, sound: !d.quiet });
    }
    for (const r of waiting.filter((x) => x.kind === 'follow_up')) {
      assert.deepEqual(actual.get(r.id) ?? null, predicted.get(r.id), `seed ${seed} ${r.key}`);
      compared += 1;
    }
  }
  assert.ok(compared >= 300, `follow-ups compared: ${compared}`);
});

// ---------- Phase 13 L3: the question asked once a task's planned start is near or has begun ----------

/** Monday 9 AM, a standup until 9:30 AM: the plan puts the first date's hour at 9:30 AM. → { inp, p, asked, wanted } */
function soonCase(tasks, { now = at(0, 9), events = [{ id: 'e', title: 'Standup', start_ts: at(0, 9), end_ts: at(0, 9, 30) }], plannedAt = null, extra = {} } = {}) {
  let n = 0;
  const base = { ...input({ tasks, events }) };
  const first = planSchedule({ ...base, now: plannedAt ?? now, makeId: () => `b${++n}` });
  const inp = { ...base, now };
  const p = plannedAt === null ? first : planSchedule({ ...inp, previous: first.blocks, makeId: () => `b${++n}` });
  const asked = [];
  const wanted = want(inp, p, { onConfirm: (x) => asked.push(x), ...extra });
  return { inp, p, asked, wanted };
}
const callFor = (wanted, id) => wanted.find((w) => w.kind === 'last_call' && w.subject.id === id);
/** The same pass with every planned start unknown: the question switched off. */
const unasked = (inp, p, extra = {}) => wantedNudges({ input: inp, plan: p, obligations: obligationsOf(inp, p, { checks: 8, wholePlans: 0, confirm: 0 }).map((o) => ({ ...o, planned_start: null })), unknowns: [], lead: 5 * MIN, session: null, resting: {}, ...extra });

test('a fixed date whose planned block is 30 minutes ahead and whose slack is gone gets its last call for the planner\'s moment, not the quick one', () => {
  // An hour due 11 AM planned 9:30 to 10:30, an hour due noon after it. Alone, the first could start at
  // 10 AM (the quick latest start, its call due at 9:30 with about); with the other kept where it is,
  // not started by 9:45 it no longer fits: the planner's moment is 9:30 AM.
  const { inp, p, asked, wanted } = soonCase([task('r', { deadline_ts: at(0, 11), deadline_kind: 'hard' }), task('s', { deadline_ts: at(0, 12), deadline_kind: 'hard' })]);
  assert.deepEqual(asked.filter((x) => x.task_id === 'r'), [{ task_id: 'r', asked: at(0, 9, 45), at: at(0, 9, 30), why: 'confirmed' }]);
  const call = callFor(wanted, 'r');
  assert.deepEqual([call.level, call.estimated, call.due_at, call.expires_at, call.reason[0]], [3, false, at(0, 9, 15), at(0, 9, 30), { term: 'latest_start', at: at(0, 9, 30) }]);
  // Without the question: the quick one, with about.
  const before = callFor(unasked(inp, p), 'r');
  assert.deepEqual([before.level, before.estimated, before.due_at], [2, true, at(0, 9, 30)]);
});

test('the same with slack to spare gets no new row and costs one plan', () => {
  // Due 3 PM and 4 PM: from 9:45 AM the first still meets its date; the one plan says so and nothing is searched.
  const tasks = [task('r', { deadline_ts: at(0, 15), deadline_kind: 'hard' }), task('s', { deadline_ts: at(0, 16), deadline_kind: 'hard' })];
  const { inp, p, asked, wanted } = soonCase(tasks);
  assert.deepEqual(asked.filter((x) => x.task_id === 'r'), [{ task_id: 'r', asked: at(0, 9, 45), at: null, why: 'holds' }]);
  // The rows are those of a pass that asks nothing (every planned start unknown).
  assert.deepEqual(wanted, unasked(inp, p));
  const call = callFor(wanted, 'r');
  assert.deepEqual([call.level, call.estimated, call.due_at], [2, true, at(0, 13, 30)]);
  // One plan: asked alone with a budget of one, it is answered all the same, and the budget is spent.
  const budget = { plans: 1 };
  assert.deepEqual(confirmLatestWhy(inp, p, tasks[0], at(0, 9, 45), budget, { forward: false }), { at: null, why: 'holds' });
  assert.equal(budget.plans, 0);
});

test('planned two hours ahead: no question is asked', () => {
  const tasks = [task('r', { deadline_ts: at(0, 13), deadline_kind: 'hard' }), task('s', { deadline_ts: at(0, 14), deadline_kind: 'hard' })];
  const { p, asked } = soonCase(tasks, { events: [{ id: 'e', title: 'Standup', start_ts: at(0, 9), end_ts: at(0, 11) }] });
  assert.equal(p.blocks.find((b) => b.task_id === 'r').start_ts, at(0, 11));
  assert.deepEqual(asked, []);
});

test('a session on the task: no question, no call', () => {
  const tasks = [task('r', { deadline_ts: at(0, 11), deadline_kind: 'hard' }), task('s', { deadline_ts: at(0, 12), deadline_kind: 'hard' })];
  const { asked, wanted } = soonCase(tasks, { extra: { session: { task_id: 'r', until: at(0, 10, 30) } } });
  assert.deepEqual(asked.filter((x) => x.task_id === 'r'), []);
  assert.equal(callFor(wanted, 'r'), undefined);
});

test('the block in progress and no session: the question is asked', () => {
  // An hour due 11:45 AM planned at 9 AM and running since; ninety minutes due 1 PM after it. At 9:40 AM
  // the quick latest start is 10:45 AM: not near yet, but the block has begun and nobody said it is
  // being worked on. Off the minute, at 9:40:30, the same: no guard on a block in progress.
  const tasks = [task('r', { deadline_ts: at(0, 11, 45), deadline_kind: 'hard' }), task('s', { duration_minutes: 90, deadline_ts: at(0, 13), deadline_kind: 'hard' })];
  for (const now of [at(0, 9, 40), at(0, 9, 40) + 30 * 1000]) {
    const { inp, p, asked } = soonCase(tasks, { now, events: [], plannedAt: at(0, 9) });
    assert.equal(p.blocks.find((b) => b.task_id === 'r').start_ts, at(0, 9));
    assert.equal(obligationsOf(inp, p, { checks: 8, wholePlans: 0, confirm: 0 }).find((o) => o.id === 'r').latest_start, at(0, 10, 45));
    assert.deepEqual(asked.filter((x) => x.task_id === 'r').map((x) => x.asked), [at(0, 10, 30)], new Date(now).toISOString());
  }
});

test('the block in progress, no room left, off the minute: the call says now, and the plan covers exactly what is left', () => {
  // The case above at 9:40:30: the hour due 11:45 AM running since 9 AM, ninety minutes due 1 PM after
  // it. Not started for 45 more minutes it no longer fits, and no step back does either (the ninety
  // minutes are kept where they are): now keeps it, said at once, until the first step after now.
  const tasks = [task('r', { deadline_ts: at(0, 11, 45), deadline_kind: 'hard' }), task('s', { duration_minutes: 90, deadline_ts: at(0, 13), deadline_kind: 'hard' })];
  const now = at(0, 9, 40) + 30 * 1000;
  const { inp, p, asked, wanted } = soonCase(tasks, { now, events: [], plannedAt: at(0, 9) });
  const o = obligationsOf(inp, p, { checks: 8, wholePlans: 0, confirm: 0 }).find((x) => x.id === 'r');
  assert.deepEqual([o.latest_start, o.remaining_minutes], [at(0, 10, 45), 20]);
  assert.deepEqual(asked.filter((x) => x.task_id === 'r'), [{ task_id: 'r', asked: at(0, 10, 30), at: at(0, 9, 45), why: 'now', firm: false }]);
  const call = callFor(wanted, 'r');
  // Not firm (with the ninety minutes let go a later start would fit): level 2, "start now to be sure".
  assert.deepEqual([call.level, call.estimated, call.due_at, call.expires_at, call.reason[0]], [2, false, now, at(0, 9, 45), { term: 'latest_start', at: at(0, 9, 45), now: true, firm: false }]);
  // The stored plan covers exactly what is left as the planner counts it (N18 at exact grain): the hour
  // from 9 AM against the hour of work, though from now it is 19.5 minutes against a rounded-up 20.
  assert.deepEqual(p.blocks.filter((b) => b.task_id === 'r').map((b) => [b.start_ts, b.end_ts]), [[at(0, 9), at(0, 10)]]);
  assert.equal(planCoversLeft(tasks[0], p.blocks, now), true);
});

test('a block beginning this very moment, on the grid, with no room left: the call says now', () => {
  // The case above at 9:00:00.000, the hour's block 9 to 10 AM beginning now. Only a start now keeps
  // the date; now is not a moment the search back names, so the call is "now", as a millisecond later.
  const tasks = [task('r', { deadline_ts: at(0, 11, 45), deadline_kind: 'hard' }), task('s', { duration_minutes: 90, deadline_ts: at(0, 13), deadline_kind: 'hard' })];
  const callAt = (now) => callFor(soonCase(tasks, { now, events: [], plannedAt: at(0, 9) }).wanted, 'r');
  const call = callAt(at(0, 9));
  assert.ok(call, 'a last call is wanted');
  assert.deepEqual([call.level, call.due_at, call.expires_at, call.reason[0]], [2, at(0, 9), at(0, 9, 15), { term: 'latest_start', at: at(0, 9, 15), now: true, firm: false }]);
  const later = callAt(at(0, 9) + 1);
  assert.deepEqual([later.level, later.expires_at], [call.level, call.expires_at]);
});

// ---------- Phase 13 L4: when even the quick check says "now" ----------

/** An hour due 10 AM, planned 9 to 10 AM and begun: from 9 AM on the quick latest start is now. */
const hourDueTen = () => [task('r', { deadline_ts: at(0, 10), deadline_kind: 'hard' })];
/** The hand-made obligation of task `id` whose quick latest start is now and whose planned time has begun. */
const begunNow = (id, now, fields = {}) => ({ type: 'task', id, title: id, deadline_ts: at(0, 10), deadline_kind: 'hard', remaining_minutes: 60, margin_minutes: 0,
  latest_start: now, recommended_start: now, planned_start: at(0, 9), planned_end: at(0, 10), state: 'protected', short_minutes: 0, ...fields });

test('the quick latest start is now, the block begun, no session, and no later step fits: said now, once, at the planner\'s level', () => {
  for (const now of [at(0, 9), at(0, 9) + 30 * 1000, at(0, 9, 5)]) {
    const { inp, p, asked, wanted } = soonCase(hourDueTen(), { now, events: [], plannedAt: at(0, 9) });
    const o = obligationsOf(inp, p, { checks: 8, wholePlans: 0, confirm: 0 }).find((x) => x.id === 'r');
    assert.deepEqual([o.state, o.latest_start, o.planned_start], ['protected', now, at(0, 9)], new Date(now).toISOString());
    assert.deepEqual(asked, [{ task_id: 'r', asked: at(0, 9, 15), at: at(0, 9, 15), why: 'now', firm: true }]);
    const calls = wanted.filter((w) => w.kind === 'last_call');
    assert.equal(calls.length, 1);
    assert.deepEqual([calls[0].level, calls[0].estimated, calls[0].due_at, calls[0].expires_at, calls[0].reason[0]], [3, false, now, at(0, 9, 15), { term: 'latest_start', at: at(0, 9, 15), now: true, firm: true }]);
    // With every planned start unknown nothing is asked and no call is formed, as before.
    assert.equal(callFor(unasked(inp, p), 'r'), undefined);
  }
});

test('the quick latest start is now, the block begun, with a session: nothing', () => {
  const { asked, wanted } = soonCase(hourDueTen(), { now: at(0, 9, 5), events: [], plannedAt: at(0, 9), extra: { session: { task_id: 'r', until: at(0, 10) } } });
  assert.deepEqual(asked, []);
  assert.equal(callFor(wanted, 'r'), undefined);
});

test('the quick latest start is now, the block begun, but the planner holds from the next step: no row', () => {
  // A hand-made obligation says now; the task, due at 3 PM, still fits from 9:15 AM: nothing is said on the quick check's word alone.
  const now = at(0, 9, 5);
  const r = task('r', { deadline_ts: at(0, 15), deadline_kind: 'hard' });
  const inp = input({ tasks: [r], now });
  const p = plan({ blocks: [block('b1', 'r', at(0, 9), at(0, 10))] });
  const asked = [];
  const wanted = wantedNudges({ input: inp, plan: p, obligations: [begunNow('r', now, { deadline_ts: at(0, 15) })], unknowns: [], lead: 5 * MIN, session: null, resting: {}, onConfirm: (x) => asked.push(x) });
  assert.deepEqual(asked, [{ task_id: 'r', asked: at(0, 9, 15), at: null, why: 'holds' }]);
  assert.equal(callFor(wanted, 'r'), undefined);
});

test('the quick latest start is now, the block begun, with no plan left in the budget: no row', () => {
  // Four like it first, each answered now (two plans each), spend the reading's eight plans.
  const now = at(0, 9, 5);
  const ids = ['a', 'b', 'c', 'd', 'r'];
  const inp = input({ tasks: ids.map((id) => task(id, { deadline_ts: at(0, 10), deadline_kind: 'hard' })), now });
  const p = plan({ blocks: [block('b1', 'r', at(0, 9), at(0, 10))] });
  const pass = (list) => {
    const asked = [];
    const wanted = wantedNudges({ input: inp, plan: p, obligations: list.map((id) => begunNow(id, now)), unknowns: [], lead: 5 * MIN, session: null, resting: {}, onConfirm: (x) => asked.push(x) });
    return { asked, wanted };
  };
  const alone = pass(['r']);
  assert.equal(callFor(alone.wanted, 'r').due_at, now);
  const { asked, wanted } = pass(ids);
  assert.deepEqual(asked.map((x) => [x.task_id, x.why]), [['a', 'now'], ['b', 'now'], ['c', 'now'], ['d', 'now'], ['r', 'out_of_plans']]);
  assert.equal(callFor(wanted, 'r'), undefined);
});

test('a task with no block begun whose quick latest start is now: nothing new', () => {
  const now = at(0, 9, 5);
  const inp = input({ tasks: hourDueTen(), now });
  const p = plan({ blocks: [block('b1', 'r', at(0, 9, 30), at(0, 10, 30))] });
  for (const planned_start of [null, at(0, 9, 30)]) {
    const asked = [];
    const wanted = wantedNudges({ input: inp, plan: p, obligations: [begunNow('r', now, { planned_start })], unknowns: [], lead: 5 * MIN, session: null, resting: {}, onConfirm: (x) => asked.push(x) });
    assert.deepEqual(asked, [], String(planned_start));
    assert.equal(callFor(wanted, 'r'), undefined);
  }
});

test('the budget spent: the row is what it was, said with about', () => {
  // Three quarter hours due at 10, 10:15 and 10:30 AM are asked first (their dates are sooner) and spend
  // the pass's plans; the hour due at 3 PM, planned at 9:45 AM, is then not answered: its last call is the quick one's.
  const early = ['a', 'b', 'c'].map((id, i) => task(id, { duration_minutes: 15, deadline_ts: at(0, 10) + i * 15 * MIN, deadline_kind: 'hard' }));
  const tasks = [...early, task('r', { duration_minutes: 60, deadline_ts: at(0, 15), deadline_kind: 'hard' })];
  const { inp, p, asked, wanted } = soonCase(tasks, { events: [] });
  assert.ok(asked.some((x) => x.why === 'out_of_plans'), JSON.stringify(asked));
  assert.deepEqual(asked.filter((x) => x.task_id === 'r').map((x) => [x.asked, x.why]), [[at(0, 9, 45), 'out_of_plans']]);
  const call = callFor(wanted, 'r');
  assert.deepEqual(call, callFor(unasked(inp, p), 'r'));
  assert.deepEqual([call.level, call.estimated], [2, true]);
});

test('a start that would come within a quarter hour of the planner\'s own last call is not said; the call says it', () => {
  // The walk's one start said aloud, made small. An hour due 11 AM, planned 9:30 to 10:30, an hour due
  // noon kept after it (10:30 to 11:30); at 9:05 AM its recommended start (9:05) has come and the quick
  // latest start is 10:15 AM. The quick check alone would have the start said now and an unconfirmed
  // last call at 9:45. Asked at 10 AM, the planner says no later than 9:30 AM: the last call is due at
  // 9:15, within a quarter hour of the start, so the start is not said and the last call says it.
  const r = task('r', { deadline_ts: at(0, 11), deadline_kind: 'hard' });
  const inp = input({ tasks: [r, task('s', { deadline_ts: at(0, 12), deadline_kind: 'hard' })], now: at(0, 9, 5) });
  const p = plan({ blocks: [block('b1', 'r', at(0, 9, 30), at(0, 10, 30)), block('b2', 's', at(0, 10, 30), at(0, 11, 30))] });
  const o = { type: 'task', id: 'r', title: 'r', deadline_ts: at(0, 11), deadline_kind: 'hard', remaining_minutes: 60, margin_minutes: 15, latest_start: at(0, 10, 15),
    recommended_start: at(0, 9, 5), planned_start: at(0, 9, 30), planned_end: at(0, 10, 30), state: 'due_to_start', short_minutes: 0 };
  const facts = { input: inp, plan: p, obligations: [o], unknowns: [], lead: 5 * MIN, session: null, resting: {} };
  const kindsOf = (list) => list.filter((w) => w.subject?.id === 'r' && w.kind !== 'up_next').map((w) => [w.kind, w.due_at, w.level]);
  assert.deepEqual(kindsOf(wantedNudges({ ...facts, obligations: [{ ...o, planned_start: null }] })), [['start', at(0, 9, 5), 1], ['last_call', at(0, 9, 45), 2]]);
  const asked = [];
  assert.deepEqual(kindsOf(wantedNudges({ ...facts, onConfirm: (x) => asked.push(x) })), [['last_call', at(0, 9, 15), 3]]);
  assert.deepEqual(asked, [{ task_id: 'r', asked: at(0, 10), at: at(0, 9, 30), why: 'confirmed' }]);
});
