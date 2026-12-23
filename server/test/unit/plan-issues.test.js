process.env.TZ = 'UTC'; // These examples are written on the UTC clock; the *-zone files cover other zones.
// Unit: what the planner says when something does not fit — the kind, the exact shortfall, what is
// in the way, and options that were each checked by planning again. Runs in UTC.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';
import { applyOption } from '../support/plan-corpus.js';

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
  duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: n, ...over,
});
const hard = (minutes, deadline, over = {}) => task({ duration_minutes: minutes, deadline_ts: deadline, deadline_kind: 'hard', ...over });
const event = (title, start, end) => ({ id: `e-${title}`, title, start_ts: start, end_ts: end });
const plan = (tasks, events = [], now = at(0, 8), previous = []) =>
  planSchedule({ tasks, events, settings, now, previous, makeId: () => `b${++n}` });
const issueOf = (r, t) => r.issues.find((i) => i.task_id === t.id);
const kinds = (r) => r.issues.map((i) => i.kind);

/** Take `option` of `issue` and plan again from the plan that offered it, as the server will. */
function take(input, result, issue, option) {
  const changed = applyOption(input, result, issue, option);
  return planSchedule({ ...changed, makeId: () => `x${++n}` });
}

test('a hard deadline that cannot be met is reported with the exact shortfall', () => {
  const t = hard(360, at(0, 12));
  const r = plan([t]);
  assert.deepEqual(r.issues, [{
    kind: 'hard_deadline_miss',
    task_id: t.id,
    shortfall_minutes: 180,
    window: { from: at(0, 8), to: at(0, 12), available_minutes: 180, required_minutes: 360 },
    because: [{ type: 'too_late', minutes: 120 }, { type: 'outside_hours', minutes: 60 }],
    options: [{ action: 'extend_deadline', to: at(0, 15) }, { action: 'reduce_estimate', minutes: 180 }],
  }]);
  assert.equal(r.health[t.id].atRisk, true);
});

test('without options, the same issue lists none and the plan is the same', () => {
  const t = hard(360, at(0, 12));
  const input = { tasks: [t], events: [], settings, now: at(0, 8), previous: [] };
  const withOptions = planSchedule({ ...input, makeId: () => 'b' });
  const without = planSchedule({ ...input, makeId: () => 'b', options: false });
  assert.deepEqual(without.issues, withOptions.issues.map((i) => ({ ...i, options: [] })));
  assert.deepEqual(without.blocks, withOptions.blocks);
  assert.equal(withOptions.issues[0].options.length, 2);
});

test('the reasons name the meeting and the task in the way, largest first', () => {
  const first = hard(60, at(0, 12), { title: 'Call notes' });
  const t = hard(240, at(0, 13));
  const r = plan([t, first], [event('Planning', at(0, 9), at(0, 10, 30))]);
  assert.equal(issueOf(r, first), undefined);
  assert.equal(issueOf(r, t).shortfall_minutes, 150);
  assert.deepEqual(issueOf(r, t).because, [
    { type: 'event', id: 'e-Planning', title: 'Planning', minutes: 90 },
    { type: 'outside_hours', minutes: 60 },
    { type: 'task', id: first.id, title: 'Call notes', minutes: 60 },
  ]);
});

test('time outside working hours is named as a reason', () => {
  const t = hard(60, at(0, 17), { category: 'personal' });
  const r = plan([t]);
  assert.deepEqual(issueOf(r, t).because, [{ type: 'outside_hours', minutes: 9 * 60 }]);
  assert.equal(issueOf(r, t).window.available_minutes, 0);
});

test('a deadline that has passed is too late, by the whole task', () => {
  const t = hard(45, at(0, 7));
  const issue = issueOf(plan([t]), t);
  assert.equal(issue.kind, 'hard_deadline_miss');
  assert.equal(issue.shortfall_minutes, 45);
  assert.deepEqual(issue.because, [{ type: 'too_late', minutes: 45 }]);
  assert.deepEqual(issue.window, { from: at(0, 8), to: at(0, 7), available_minutes: 0, required_minutes: 45 });
});

test('a task longer than the time to its deadline is too late by the difference', () => {
  const t = hard(300, at(0, 12));
  const issue = issueOf(plan([t]), t);
  assert.deepEqual(issue.because.find((b) => b.type === 'too_late'), { type: 'too_late', minutes: 60 });
});

test('free time in pieces below the minimum block is a window that is too small, and allowing shorter blocks is offered', () => {
  // Free before noon: three pieces of 45 minutes; the task needs 90 in blocks of at least 60.
  const t = hard(90, at(0, 12), { min_chunk_minutes: 60 });
  const events = [event('a', at(0, 9, 45), at(0, 10)), event('b', at(0, 10, 45), at(0, 11)), event('c', at(0, 11, 45), at(0, 12))];
  const input = { tasks: [t], events, settings, now: at(0, 8) };
  const r = plan(input.tasks, events);
  const issue = issueOf(r, t);
  assert.equal(issue.kind, 'window_too_small');
  assert.equal(issue.shortfall_minutes, 90);
  assert.deepEqual(issue.because[0], { type: 'fragments', minutes: 135 });
  assert.deepEqual(issue.options, [{ action: 'extend_deadline', to: at(0, 13, 30) }, { action: 'reduce_min_chunk', minutes: 15 }]);
  for (const option of issue.options) assert.equal(issueOf(take(input, r, issue, option), t), undefined, option.action);
});

test('moving the deadline to when the work ends is offered, and works', () => {
  const t = hard(360, at(0, 12));
  const input = { tasks: [t], events: [], settings, now: at(0, 8) };
  const r = plan(input.tasks);
  const option = issueOf(r, t).options.find((o) => o.action === 'extend_deadline');
  const after = take(input, r, issueOf(r, t), option);
  assert.deepEqual(after.issues, []);
  assert.deepEqual(after.blocks, r.blocks, 'nothing moved');
});

test('cutting the estimate to what fits is offered, and works', () => {
  const t = hard(360, at(0, 12), { done_minutes: 30 });
  const input = { tasks: [t], events: [], settings, now: at(0, 8) };
  const r = plan(input.tasks);
  const option = issueOf(r, t).options.find((o) => o.action === 'reduce_estimate');
  assert.deepEqual(option, { action: 'reduce_estimate', minutes: 30 + 180 });
  assert.deepEqual(take(input, r, issueOf(r, t), option).issues, []);
});

test('no estimate is offered when nothing fits', () => {
  const t = hard(60, at(0, 8, 50));
  const options = issueOf(plan([t]), t).options.map((o) => o.action);
  assert.deepEqual(options, ['extend_deadline']);
});

test('starting another task after the deadline is offered only when that frees enough', () => {
  // The long task holds the next two hours; the new one is due at 11:30.
  const long = task({ title: 'Long', duration_minutes: 120, min_chunk_minutes: 120 });
  const first = plan([long], [], at(0, 8, 30));
  const t = hard(120, at(0, 11, 30), { min_chunk_minutes: 120 });
  const input = { tasks: [long, t], events: [], settings, now: at(0, 8, 30), previous: first.blocks };
  const r = plan(input.tasks, [], input.now, first.blocks);
  const issue = issueOf(r, t);
  assert.deepEqual(issue.because, [{ type: 'task', id: long.id, title: 'Long', minutes: 120 }, { type: 'outside_hours', minutes: 30 }]);
  const defer = issue.options.find((o) => o.action === 'defer_task');
  assert.deepEqual(defer, { action: 'defer_task', task_id: long.id, until: at(0, 11, 30), frees_minutes: 120 });
  assert.equal(issueOf(take(input, r, issue, defer), t), undefined);

  // A short task in the way frees too little: deferring it is not offered.
  const short = task({ title: 'Short', duration_minutes: 30 });
  const before = plan([short], [], at(0, 8, 30));
  const big = hard(180, at(0, 11), { min_chunk_minutes: 30 });
  const r2 = plan([short, big], [], at(0, 8, 30), before.blocks);
  assert.ok(issueOf(r2, big).because.some((b) => b.type === 'task' && b.id === short.id));
  assert.equal(issueOf(r2, big).options.some((o) => o.action === 'defer_task'), false);
});

test('starting another task after the deadline is not offered when it would make that task late', () => {
  const other = hard(120, at(0, 11), { title: 'Also due' });
  const first = plan([other], [], at(0, 8, 30));
  const t = hard(120, at(0, 11, 30), { min_chunk_minutes: 120 });
  const r = plan([other, t], [], at(0, 8, 30), first.blocks);
  const issue = issueOf(r, t);
  assert.ok(issue.because.some((b) => b.id === other.id));
  assert.equal(issue.options.some((o) => o.action === 'defer_task'), false);
  // Nor when that task would miss a soft deadline it meets now.
  const soft = task({ title: 'Soft', duration_minutes: 120, min_chunk_minutes: 120, deadline_ts: at(0, 12) });
  const before = plan([soft], [], at(0, 8, 30));
  const r2 = plan([soft, t], [], at(0, 8, 30), before.blocks);
  assert.equal(issueOf(r2, t).options.some((o) => o.action === 'defer_task'), false);
});

test('a task that does not fit in the horizon says what fills its hours', () => {
  const t = task({ duration_minutes: 100 * 60, min_chunk_minutes: 60 });
  const other = task({ priority: 'asap', title: 'Urgent', duration_minutes: 120 });
  const r = plan([t, other], [event('Offsite', at(1, 9), at(1, 17))]);
  const issue = issueOf(r, t);
  assert.equal(issue.kind, 'no_room_in_horizon');
  assert.equal(issue.shortfall_minutes, r.health[t.id].unscheduledMinutes);
  assert.deepEqual(issue.window, { from: at(0, 8), to: at(7, 8), available_minutes: 4 * 8 * 60, required_minutes: 6000 });
  assert.deepEqual(issue.because.map((b) => [b.type, b.minutes]), [['outside_hours', 7 * 24 * 60 - 5 * 8 * 60], ['event', 480], ['task', 120]]);
  assert.deepEqual(issue.options, [{ action: 'reduce_estimate', minutes: 4 * 8 * 60 - 120 }]);
});

test('a pinned block under a new meeting is reported and stays', () => {
  const t = task();
  const pinned = { id: 'pin', task_id: t.id, start_ts: at(0, 13), end_ts: at(0, 14), seq: 0, locked: 1 };
  const r = plan([t], [event('Dentist', at(0, 13, 30), at(0, 14, 30))], at(0, 8), [pinned]);
  assert.deepEqual(r.blocks, [pinned]);
  assert.deepEqual(r.issues, [{
    kind: 'locked_conflict',
    task_id: t.id,
    block_id: 'pin',
    shortfall_minutes: 30,
    window: { from: at(0, 13), to: at(0, 14), available_minutes: 30, required_minutes: 60 },
    because: [{ type: 'event', id: 'e-Dentist', title: 'Dentist', minutes: 30 }],
    options: [{ action: 'unlock', block_id: 'pin' }],
  }]);
});

test('unpinning is the option', () => {
  const t = task();
  const pinned = { id: 'pin', task_id: t.id, start_ts: at(0, 13), end_ts: at(0, 14), seq: 0, locked: 1 };
  const input = { tasks: [t], events: [event('Dentist', at(0, 13, 30), at(0, 14, 30))], settings, now: at(0, 8), previous: [pinned] };
  const r = planSchedule({ ...input, makeId: () => 'x' });
  const after = take(input, r, r.issues[0], r.issues[0].options[0]);
  assert.deepEqual(after.issues, []);
  assert.deepEqual(after.blocks, [{ ...pinned, start_ts: at(0, 9), end_ts: at(0, 10), locked: 0 }]);
});

test('a soft deadline that is missed is flagged in health and raises no issue', () => {
  const t = task({ duration_minutes: 120, deadline_ts: at(0, 10) });
  const r = plan([t]);
  assert.equal(r.health[t.id].missesDeadline, true);
  assert.deepEqual(r.issues, []);
});

test('only the first three issues carry options; all carry reasons', () => {
  const tasks = Array.from({ length: 6 }, () => hard(240, at(0, 17), { min_chunk_minutes: 60 }));
  const r = plan(tasks);
  assert.deepEqual(kinds(r), ['hard_deadline_miss', 'hard_deadline_miss', 'hard_deadline_miss', 'hard_deadline_miss']);
  assert.deepEqual(r.issues.map((i) => i.options.length > 0), [true, true, true, false]);
  for (const issue of r.issues) assert.ok(issue.because.length >= 1 && issue.because.length <= 5);
});

test('issues come in a fixed order: deadlines, then pins, then work that has no room', () => {
  const pinnedTask = task();
  const pinned = { id: 'pin', task_id: pinnedTask.id, start_ts: at(0, 9), end_ts: at(0, 10), seq: 0, locked: 1 };
  const huge = task({ duration_minutes: 100 * 60, created_at: 0 });
  const later = hard(60, at(0, 8, 45));
  const sooner = hard(60, at(0, 8, 30));
  const r = plan([huge, later, sooner, pinnedTask], [event('Clash', at(0, 9), at(0, 9, 30))], at(0, 8), [pinned]);
  assert.deepEqual(r.issues.map((i) => [i.kind, i.task_id]), [
    ['hard_deadline_miss', sooner.id], ['hard_deadline_miss', later.id], ['locked_conflict', pinnedTask.id], ['no_room_in_horizon', huge.id],
  ]);
});

test('a healthy plan has no issues', () => {
  assert.deepEqual(plan([task(), hard(60, at(0, 17)), task({ category: 'personal' })]).issues, []);
});

test('CASE 4: work beyond the horizon, due after it, is not yet planned rather than missed', () => {
  const thesis = hard(60 * 60, at(20, 0));
  const r = plan([thesis]);
  const issue = issueOf(r, thesis);
  assert.equal(issue.kind, 'no_room_in_horizon');
  assert.equal(issue.shortfall_minutes, 20 * 60);
  assert.equal(issue.window.to, at(7, 8), 'the window ends at the horizon');
  assert.equal(issue.because.some((b) => b.type === 'fragments'), false);
  assert.deepEqual(issue.options, [], 'nothing to cut: the deadline can be met');
  assert.equal(r.health[thesis.id].missesDeadline, false);
});

test('a hard deadline inside the horizon is still a hard miss', () => {
  const t = hard(60 * 60, at(6, 0));
  assert.equal(issueOf(plan([t]), t).kind, 'hard_deadline_miss');
});

test('deferring another task is not offered when that task would lose planned time', () => {
  // Deferring Other to noon frees the morning for the hard task, but Other has no room after noon.
  const other = task({ title: 'Other', duration_minutes: 180, min_chunk_minutes: 180 });
  const s = { ...settings, horizonDays: 1, workHours: weekdays('09:00', '14:00') };
  const first = planSchedule({ tasks: [other], events: [], settings: s, now: at(0, 8, 30), makeId: () => `d${++n}` });
  const t = hard(180, at(0, 12, 0), { min_chunk_minutes: 180 });
  const r = planSchedule({ tasks: [other, t], events: [], settings: s, now: at(0, 8, 30), previous: first.blocks, makeId: () => `d${++n}` });
  const issue = issueOf(r, t);
  assert.ok(issue, 'the hard task is short');
  assert.equal(issue.options.some((o) => o.action === 'defer_task'), false);
});

test('deferring a task whose block is running is not offered: a block in progress stays', () => {
  // Long started at 09:30 and runs to 13:30; the hard task due at noon needs two hours in one piece.
  const long = task({ title: 'Long', duration_minutes: 240, min_chunk_minutes: 30 });
  const running = { id: 'run', task_id: long.id, start_ts: at(0, 9, 30), end_ts: at(0, 13, 30), seq: 0, locked: 0 };
  const t = hard(120, at(0, 12), { min_chunk_minutes: 120 });
  const r = plan([long, t], [], at(0, 10), [running]);
  assert.deepEqual(r.blocks.find((b) => b.id === 'run'), running);
  const issue = issueOf(r, t);
  assert.ok(issue.because.some((b) => b.type === 'task' && b.id === long.id), 'the running task is in the way');
  assert.equal(issue.options.some((o) => o.action === 'defer_task'), false);
  // And a later start set on that task anyway (an option shown before the block began) keeps it.
  const input = { tasks: [long, t], events: [], settings, now: at(0, 10), previous: r.blocks };
  const deferred = take(input, r, issue, { action: 'defer_task', task_id: long.id, until: t.deadline_ts, frees_minutes: 120 });
  assert.deepEqual(deferred.blocks.find((b) => b.id === 'run'), running);
});

// ---------- working longer on one day (P5: add_window) ----------

const extraOf = (r, t) => issueOf(r, t)?.options.find((o) => o.action === 'add_window');

test('ninety minutes short with a free evening before the deadline: working until 18:30 on Thursday is offered', () => {
  const t = hard(570, at(3, 18, 30), { earliest_start_ts: at(3, 9) });
  // Personal hours from 18:00: work is never offered inside them, and an hour is not enough.
  assert.equal(extraOf(planSchedule({ tasks: [t], events: [], settings, now: at(0, 8), previous: [], makeId: () => `b${++n}` }), t), undefined, 'not inside personal hours');
  const later = { ...settings, personalHours: weekdays('19:00', '21:00') };
  const input = { tasks: [t], events: [], settings: later, now: at(0, 8), previous: [] };
  const r = planSchedule({ ...input, makeId: () => `b${++n}` });
  assert.equal(issueOf(r, t).shortfall_minutes, 90);
  assert.deepEqual(extraOf(r, t), { action: 'add_window', day: '2030-01-10', start_minute: 1020, end_minute: 1110, area: 'work', minutes: 90 });
  const after = take(input, r, issueOf(r, t), extraOf(r, t));
  assert.equal(issueOf(after, t), undefined, 'taken, the deadline is met');
  assert.ok(after.blocks.some((b) => b.task_id === t.id && b.end_ts === at(3, 18, 30)), 'the work lies in the new hours');
});

test('the evening holds a concert: not offered', () => {
  const t = hard(570, at(3, 18, 30), { earliest_start_ts: at(3, 9) });
  const r = plan([t], [event('Concert', at(3, 17, 30), at(3, 19))]);
  assert.ok(issueOf(r, t));
  assert.equal(extraOf(r, t), undefined);
});

test('it would need four hours: not offered', () => {
  const t = hard(720, at(3, 21), { earliest_start_ts: at(3, 9) });
  const r = plan([t]);
  assert.equal(issueOf(r, t).shortfall_minutes, 240);
  assert.equal(extraOf(r, t), undefined);
});

test('the only room is after bedtime: not offered', () => {
  const t = hard(180, at(3, 23), { category: 'personal', earliest_start_ts: at(3, 18) });
  const input = { tasks: [t], events: [], settings, now: at(0, 8), previous: [] };
  const awake = planSchedule({ ...input, makeId: () => `b${++n}` });
  assert.deepEqual(extraOf(awake, t), { action: 'add_window', day: '2030-01-10', start_minute: 1200, end_minute: 1260, area: 'personal', minutes: 60 }, 'without a night it would be');
  const night = planSchedule({ ...input, busy: [{ start_ts: at(3, 20), end_ts: at(4, 4), type: 'sleep' }], makeId: () => `b${++n}` });
  assert.ok(issueOf(night, t));
  assert.equal(extraOf(night, t), undefined);
});

test('the deadline is at 17:00 on the day itself: the day before is offered, after the other options', () => {
  const t = hard(1020, at(3, 17), { earliest_start_ts: at(2, 9) });
  const r = plan([t]);
  const { options } = issueOf(r, t);
  assert.deepEqual(options.at(-1), { action: 'add_window', day: '2030-01-09', start_minute: 1020, end_minute: 1080, area: 'work', minutes: 60 });
  assert.ok(options.length > 1 && options.slice(0, -1).every((o) => o.action !== 'add_window'), 'it is listed after the other options');
});

test('a pinned block right after work, or the task\'s own hours going on, leaves no day to offer', () => {
  const t = hard(570, at(3, 18, 30), { earliest_start_ts: at(3, 9) });
  const other = task({ category: 'personal' });
  const pin = { id: 'pin', task_id: other.id, start_ts: at(3, 17, 30), end_ts: at(3, 18), seq: 0, locked: 1 };
  const pinned = planSchedule({ tasks: [t, other], events: [], settings, now: at(0, 8), previous: [pin], makeId: () => `b${++n}` });
  assert.ok(issueOf(pinned, t));
  assert.equal(extraOf(pinned, t), undefined);
  const long = { ...settings, workHours: weekdays('09:00', '17:00'), personalHours: weekdays('17:00', '20:00') };
  const own = planSchedule({ tasks: [{ ...t, category: 'personal', earliest_start_ts: at(3, 17), deadline_ts: at(3, 18), duration_minutes: 90 }], events: [], settings: long, now: at(0, 8), previous: [], makeId: () => `b${++n}` });
  assert.equal(own.issues[0]?.options.find((o) => o.action === 'add_window'), undefined, 'the evening runs on past the deadline');
});

// With the rules of a day, the extra time must hold the breaks a longer day needs, not only the
// shortfall: sized by the plan made with it.
const RULES = { focus: { preferred: 150, min: 60, max: 180 }, recovery: { minutes: 45, min: 15 } };
const workWeek = Array.from({ length: 7 }, (_, d) => ({ start_ts: at(d, 9), end_ts: at(d, 17), area: 'work', discretionary: false }));
const shaped = (t, now) => ({ tasks: [t], events: [], busy: [], settings: { horizonDays: 7, workHours: allOff, personalHours: allOff }, windows: workWeek, now, previous: [], shape: RULES });

test('with sessions and breaks, the extra time holds the break a longer day needs, and taken it meets the date', () => {
  // 8½ hours from Monday 13:00, due Tuesday noon: two hours short. Tried as the server takes it (the
  // plan stored, the window added, the next replan with its breaks), two hours more on Monday are
  // enough: the replan lays the sessions out around the break the longer day needs.
  const t = hard(510, at(1, 12));
  const input = shaped(t, at(0, 13));
  const r = planSchedule({ ...input, makeId: () => `b${++n}` });
  assert.equal(issueOf(r, t).shortfall_minutes, 120);
  const option = extraOf(r, t);
  assert.deepEqual(option, { action: 'add_window', day: '2030-01-07', start_minute: 1020, end_minute: 1140, area: 'work', minutes: 120 });
  assert.equal(issueOf(take(input, r, issueOf(r, t), option), t), undefined, 'taken, the deadline is met');
});

test('pieces too short for a block: the extra time that lets one in is offered', () => {
  const t = hard(420, at(1, 12));
  const input = shaped(t, at(0, 13));
  const r = planSchedule({ ...input, makeId: () => `b${++n}` });
  assert.deepEqual([issueOf(r, t).kind, issueOf(r, t).shortfall_minutes], ['window_too_small', 30]);
  const option = extraOf(r, t);
  // Half an hour more on Monday lets the last block in, as the replan that takes it plans.
  assert.deepEqual(option, { action: 'add_window', day: '2030-01-07', start_minute: 1020, end_minute: 1050, area: 'work', minutes: 30 });
  assert.equal(issueOf(take(input, r, issueOf(r, t), option), t), undefined);
});

test('when no extra time within three hours on one day meets the date, none is offered', () => {
  // Nine and a half hours from 13:00: even three more hours on Monday leave it short.
  const t = hard(600, at(1, 12));
  const r = planSchedule({ ...shaped(t, at(0, 13)), makeId: () => `b${++n}` });
  assert.ok(issueOf(r, t).because.some((b) => b.type === 'outside_hours'));
  assert.equal(extraOf(r, t), undefined);
});
