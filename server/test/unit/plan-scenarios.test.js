process.env.TZ = 'UTC'; // These examples are written on the UTC clock; the *-zone files cover other zones.
// Unit: the named scenarios of docs/SCHEDULING.md §11 that belong to this phase, as fixtures in code.
// Runs in UTC.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';
import { applyOption, placements } from '../support/plan-corpus.js';
import { obligationsOf } from '../../src/obligations.js';
import { freedomOf } from '../../src/freedom.js';
import { nextAction } from '../../src/next-action.js';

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

test('S-20: a task that cannot fit before its deadline is reported, never shown as fine', () => {
  // Friday 14:00; three hours of work due at 17:00; a 90-minute meeting at 15:00.
  const report = task({ title: 'Quarterly report', duration_minutes: 180, deadline_ts: at(4, 17), deadline_kind: 'hard' });
  const meeting = { id: 'm', title: 'Board meeting', start_ts: at(4, 15), end_ts: at(4, 16, 30) };
  const input = { tasks: [report], events: [meeting], settings, now: at(4, 14) };
  const r = plan(input);
  assert.equal(r.issues.length, 1);
  const [issue] = r.issues;
  assert.equal(issue.kind, 'hard_deadline_miss');
  assert.equal(issue.shortfall_minutes, 90);
  assert.deepEqual(issue.because[0], { type: 'event', id: 'm', title: 'Board meeting', minutes: 90 });
  assert.ok(issue.options.length >= 1);
  assert.equal(r.health[report.id].atRisk, true);
  for (const option of issue.options) {
    assert.deepEqual(plan(applyOption(input, r, issue, option)).issues, [], option.action);
  }
});

test('S-20: a task that cannot fit before its deadline is behind, by the planner\'s own shortfall', () => {
  const report = task({ title: 'Quarterly report', duration_minutes: 180, deadline_ts: at(4, 17), deadline_kind: 'hard' });
  const meeting = { id: 'm', title: 'Board meeting', start_ts: at(4, 15), end_ts: at(4, 16, 30) };
  const input = { tasks: [report], events: [meeting], settings, now: at(4, 14) };
  const r = plan(input);
  const [o] = obligationsOf(input, r);
  assert.deepEqual([o.state, o.latest_start, o.recommended_start], ['behind', null, null]);
  // The walk is never stricter than the planner: it finds no less time than the plan does.
  assert.ok(o.short_minutes <= r.issues[0].shortfall_minutes, `${o.short_minutes} > ${r.issues[0].shortfall_minutes}`);
  assert.equal(o.short_minutes, 90);
});

test('S-29: more obligations than time — each one reported with options that hold', () => {
  // Monday 09:00: five hard four-hour tasks, all due at 17:00 today.
  const tasks = Array.from({ length: 5 }, (_, i) => task({ id: `o${i + 1}`, title: `Obligation ${i + 1}`, duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: at(0, 17), deadline_kind: 'hard' }));
  const input = { tasks, events: [], settings, now: at(0, 9) };
  const r = plan(input);
  assert.deepEqual(r.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]), [
    ['o1', at(0, 9), at(0, 13)], ['o2', at(0, 13), at(0, 17)], ['o3', at(1, 9), at(1, 13)], ['o4', at(1, 13), at(1, 17)], ['o5', at(2, 9), at(2, 13)],
  ]);
  const inTheWay = [{ type: 'task', id: 'o1', title: 'Obligation 1', minutes: 240 }, { type: 'task', id: 'o2', title: 'Obligation 2', minutes: 240 }];
  assert.deepEqual(r.issues.map((i) => [i.kind, i.task_id, i.shortfall_minutes, i.because, i.options]), [
    ['hard_deadline_miss', 'o3', 240, inTheWay, [{ action: 'extend_deadline', to: at(1, 13) }]],
    ['hard_deadline_miss', 'o4', 240, inTheWay, [{ action: 'extend_deadline', to: at(1, 17) }]],
    ['hard_deadline_miss', 'o5', 240, inTheWay, [{ action: 'extend_deadline', to: at(2, 13) }]],
  ]);
  // Deferring one of the two that fit is not offered: it would only move the miss.
  for (const issue of r.issues) {
    const after = plan(applyOption(input, r, issue, issue.options[0]));
    assert.equal(after.issues.some((i) => i.task_id === issue.task_id), false, issue.task_id);
  }
});

test('S-29: more obligations than time — working longer on one day is among the trade-offs when it helps', () => {
  // Monday 09:00: two four-hour obligations and one of ninety minutes, all due at 18:30 today.
  const tasks = [
    task({ id: 'w1', title: 'Board pack', duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: at(0, 18, 30), deadline_kind: 'hard' }),
    task({ id: 'w2', title: 'Budget', duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: at(0, 18, 30), deadline_kind: 'hard' }),
    task({ id: 'w3', title: 'Minutes', duration_minutes: 90, min_chunk_minutes: 30, deadline_ts: at(0, 18, 30), deadline_kind: 'hard' }),
  ];
  // The evening's personal hours from 19:00: work may run on until then (never into them).
  const input = { tasks, events: [], settings: { ...settings, personalHours: weekdays('19:00', '21:00') }, now: at(0, 9) };
  const r = plan(input);
  const [issue] = r.issues;
  assert.deepEqual([issue.kind, issue.task_id, issue.shortfall_minutes], ['hard_deadline_miss', 'w3', 90]);
  const extra = issue.options.at(-1);
  assert.deepEqual(extra, { action: 'add_window', day: '2030-01-07', start_minute: 1020, end_minute: 1110, area: 'work', minutes: 90 });
  assert.ok(issue.options.length > 1, 'among the other trade-offs');
  const after = plan(applyOption(input, r, issue, extra));
  assert.deepEqual(after.issues, [], 'taken, every date is met');
});

test('S-29 with day shape: more obligations than time — reported with options that hold under the rules', () => {
  // The same five obligations with sessions of at most four hours and breaks of 30 minutes (15 at
  // the least): the breaks may be shortened, the work still does not fit, and every option offered
  // is tried the way the replan after it runs, ladder and all.
  const tasks = Array.from({ length: 5 }, (_, i) => task({ id: `s${i + 1}`, title: `Obligation ${i + 1}`, duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: at(0, 17), deadline_kind: 'hard' }));
  const shape = { focus: { preferred: 240, min: 60, max: 240 }, recovery: { minutes: 30, min: 15 } };
  const input = { tasks, events: [], settings, now: at(0, 9), shape };
  const r = plan(input);
  // The second gets three hours after a full break: a shorter one would leave it 15 minutes, less
  // than its minimum block, so no rung helps and nothing is relaxed; the break is said.
  assert.deepEqual(r.relaxed, []);
  assert.deepEqual(r.issues.map((i) => [i.kind, i.task_id, i.shortfall_minutes]), [
    ['window_too_small', 's2', 60], ['hard_deadline_miss', 's3', 240], ['hard_deadline_miss', 's4', 240], ['hard_deadline_miss', 's5', 240],
  ]);
  assert.ok(r.issues.every((i) => i.because.some((b) => b.type === 'breaks' && b.minutes === 30)));
  // The first three issues carry options (as without rules); each, once taken, removes its issue.
  const offered = r.issues.slice(0, 3);
  assert.ok(offered.every((i) => i.options.length > 0), 'each of the first three has an option');
  for (const issue of offered) {
    const after = plan(applyOption(input, r, issue, issue.options[0]));
    assert.equal(after.issues.some((i) => i.task_id === issue.task_id), false, issue.task_id);
  }
});

test('S-23: a meeting that moves onto planned work moves only that work', () => {
  const [a, b, c] = ['A', 'B', 'C'].map((title, i) => task({ id: title, title, created_at: i }));
  const before = plan({ tasks: [a, b, c], events: [], settings, now: at(0, 8) });
  const [ba, bb, bc] = before.blocks;
  assert.deepEqual([ba, bb, bc].map((x) => [x.task_id, x.start_ts]), [['A', at(0, 9)], ['B', at(0, 10)], ['C', at(0, 11)]]);
  const imported = { id: 'imported', title: 'Moved client call', start_ts: at(0, 10), end_ts: at(0, 11) };
  const after = plan({ tasks: [a, b, c], events: [imported], settings, now: at(0, 8), previous: before.blocks });
  assert.deepEqual(after.blocks, [ba, bc, { ...bb, start_ts: at(0, 12), end_ts: at(0, 13) }]);
  assert.deepEqual(after.issues, []);
  // Had B been pinned, it stays and the clash is reported, naming the event.
  const pinned = before.blocks.map((x) => (x.task_id === 'B' ? { ...x, locked: 1 } : x));
  const kept = plan({ tasks: [a, b, c], events: [imported], settings, now: at(0, 8), previous: pinned });
  assert.deepEqual(kept.blocks, pinned);
  assert.deepEqual(kept.issues.map((i) => [i.kind, i.block_id, i.because]), [
    ['locked_conflict', bb.id, [{ type: 'event', id: 'imported', title: 'Moved client call', minutes: 60 }]],
  ]);
});

test('S-22: work finished early — the rest of fixed hours is not offered to personal projects', () => {
  // Monday 11:00, no open work task, two personal tasks; work 09:00–17:00, personal 17:30–21:30.
  const win = (area, start_ts, end_ts, discretionary = false) => ({ start_ts, end_ts, area, discretionary });
  const personal = [1, 2].map((i) => task({ id: `p${i}`, title: `Project ${i}`, category: 'personal', created_at: i }));
  const fixed = [win('work', at(0, 9), at(0, 17)), win('personal', at(0, 17, 30), at(0, 21, 30))];
  const r = plan({ tasks: personal, events: [], settings, now: at(0, 11), windows: fixed });
  assert.deepEqual(r.blocks.map((b) => [b.task_id, b.start_ts]), [['p1', at(0, 17, 30)], ['p2', at(0, 18, 30)]]);
  // 15:00–17:00 marked discretionary: personal work may go there.
  const loose = [win('work', at(0, 9), at(0, 15)), win('work', at(0, 15), at(0, 17), true), win('personal', at(0, 17, 30), at(0, 21, 30))];
  const d = plan({ tasks: personal, events: [], settings, now: at(0, 11), windows: loose });
  assert.deepEqual(d.blocks.map((b) => [b.task_id, b.start_ts]), [['p1', at(0, 15)], ['p2', at(0, 16)]]);
  // A work task added later, due at 17:00 and not before 15:00, still takes that time first.
  const urgent = task({ id: 'w', title: 'Release notes', duration_minutes: 120, min_chunk_minutes: 60, earliest_start_ts: at(0, 15), deadline_ts: at(0, 17), deadline_kind: 'hard' });
  const after = plan({ tasks: [...personal, urgent], events: [], settings, now: at(0, 11), windows: loose, previous: d.blocks });
  assert.deepEqual(after.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]), [['w', at(0, 15), at(0, 17)], ['p1', at(0, 17, 30), at(0, 18, 30)], ['p2', at(0, 18, 30), at(0, 19, 30)]]);
  assert.deepEqual(after.issues, []);
});

test('S-22: work finished early — the rest of fixed hours is neither free time nor open time', () => {
  // Monday 14:00, no open work task, two personal tasks; work 09:00–17:00, personal 17:30–21:30.
  const win = (area, start_ts, end_ts, discretionary = false) => ({ start_ts, end_ts, area, discretionary });
  const personal = [1, 2].map((i) => task({ id: `p${i}`, title: `Project ${i}`, category: 'personal', created_at: i }));
  const input = { tasks: personal, events: [], settings, now: at(0, 14), windows: [win('work', at(0, 9), at(0, 17)), win('personal', at(0, 17, 30), at(0, 21, 30))] };
  const r = plan(input);
  const f = freedomOf(input, r, obligationsOf(input, r), { dayEnd: at(1, 4) });
  assert.deepEqual([f.free, f.context], [false, 'work_hours']);
  assert.deepEqual(f.because, { kind: 'work_hours', at: at(0, 17), firm: true });
  // The evening: four hours, two of them planned for projects nothing is owed for.
  assert.deepEqual([f.open_minutes_today, f.flexible_minutes_today], [120, 120]);
});

test('S-22: a discretionary afternoon inside work hours is free time', () => {
  const win = (area, start_ts, end_ts, discretionary = false) => ({ start_ts, end_ts, area, discretionary });
  const windows = [win('work', at(0, 9), at(0, 15)), win('work', at(0, 15), at(0, 17), true), win('personal', at(0, 17, 30), at(0, 21, 30)), win('work', at(1, 9), at(1, 17))];
  const input = { tasks: [], events: [], settings, now: at(0, 15, 30), windows };
  const r = plan(input);
  const f = freedomOf(input, r, obligationsOf(input, r), { dayEnd: at(1, 4) });
  assert.deepEqual([f.free, f.context, f.until], [true, 'own_time', at(1, 9)]);
  assert.equal(f.open_minutes_today, 90 + 240);
});

test('S-22: work finished early — the next action is not a personal project', () => {
  const win = (area, start_ts, end_ts) => ({ start_ts, end_ts, area, discretionary: false });
  const personal = [1, 2].map((i) => task({ id: `p${i}`, title: `Project ${i}`, category: 'personal', project_id: 'garden', created_at: i }));
  const input = { tasks: personal, events: [], settings, now: at(0, 14), windows: [win('work', at(0, 9), at(0, 17)), win('personal', at(0, 12), at(0, 21, 30))] };
  const r = plan(input);
  const obligations = obligationsOf(input, r);
  const f = freedomOf(input, r, obligations, { dayEnd: at(1, 4) });
  const a = nextAction(input, r, obligations, f);
  assert.deepEqual([a.kind, a.until, a.alternatives], ['idle', at(0, 17), []]);
  assert.deepEqual(a.reason, [{ term: 'work_hours', end_ts: at(0, 17) }]);
});

test('S-29: more obligations than time — the plan\'s work goes on, and the rest are named in the caution', () => {
  const tasks = Array.from({ length: 5 }, (_, i) => task({ id: `o${i + 1}`, title: `Obligation ${i + 1}`, duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: at(0, 17), deadline_kind: 'hard' }));
  const input = { tasks, events: [], settings, now: at(0, 9) };
  const r = plan(input);
  const obligations = obligationsOf(input, r);
  assert.deepEqual(obligations.map((o) => [o.id, o.state]), [['o3', 'behind'], ['o4', 'at_risk'], ['o5', 'at_risk'], ['o1', 'protected'], ['o2', 'protected']]);
  assert.equal(obligations.find((o) => o.id === 'o2').latest_start, at(0, 13), 'the walk gave its time to another: the plan\'s start');
  const f = freedomOf(input, r, obligations, { dayEnd: at(1, 4) });
  assert.deepEqual(f.caution.map((c) => [c.task_id, c.short_minutes]), [['o3', 240], ['o4', 240], ['o5', 240]]);
  const a = nextAction(input, r, obligations, f);
  assert.deepEqual([a.kind, a.task_id, a.reason[0].term, a.until], ['task', 'o1', 'planned_now', at(0, 13)], 'until o2, whose plan is kept');
  assert.deepEqual(a.alternatives.map((x) => [x.task_id, x.reason[0].term]), [['o3', 'at_risk'], ['o4', 'at_risk']]);
});

test('S-04: an appointment across town — nothing planned on the way there, on the way back, or in between', () => {
  // Monday 12:00. A 14:00–15:00 appointment with 45 minutes there and 30 back (the scheduler turns an
  // event's buffers into busy time with its id); a day full of work; a two-hour report due at 15:00.
  const appointment = { id: 'dentist', title: 'Dentist', start_ts: at(0, 14), end_ts: at(0, 15) };
  const busy = [
    { start_ts: at(0, 13, 15), end_ts: at(0, 14), type: 'travel', event_id: 'dentist' },
    { start_ts: at(0, 15), end_ts: at(0, 15, 30), type: 'travel', event_id: 'dentist' },
  ];
  const report = task({ id: 'report', title: 'Report', duration_minutes: 120, deadline_ts: at(0, 15), deadline_kind: 'hard' });
  const backlog = task({ id: 'backlog', title: 'Backlog', duration_minutes: 600 });
  const r = plan({ tasks: [report, backlog], events: [appointment], busy, settings, now: at(0, 12) });
  for (const b of r.blocks) assert.ok(b.end_ts <= at(0, 13, 15) || b.start_ts >= at(0, 15, 30), `${b.task_id} at ${new Date(b.start_ts).toISOString()}`);
  assert.ok(r.blocks.some((b) => b.start_ts === at(0, 15, 30)), 'the next block starts when the way back ends');
  assert.deepEqual(r.shape, [
    { kind: 'travel', start_ts: at(0, 13, 15), end_ts: at(0, 14), event_id: 'dentist' },
    { kind: 'travel', start_ts: at(0, 15), end_ts: at(0, 15, 30), event_id: 'dentist' },
  ]);
  const issue = r.issues.find((i) => i.task_id === 'report');
  assert.equal(issue.kind, 'hard_deadline_miss');
  assert.equal(issue.shortfall_minutes, 45);
  assert.deepEqual(issue.because.slice(0, 2), [{ type: 'event', id: 'dentist', title: 'Dentist', minutes: 60 }, { type: 'travel', minutes: 45 }]);
});

test('S-01: I wake hours late — a realistic plan, fixed work untouched', () => {
  // Work 09:00–17:00 on weekdays, a personal evening 17:30–23:30 at 65%, sleep 23:30–07:30, days
  // from 04:00. The plan was made for 09:00; the owner starts the day later and today is planned again.
  const win = (area, start_ts, end_ts, discretionary = false) => ({ start_ts, end_ts, area, discretionary });
  const shape = { focus: { preferred: 90, min: 25, max: 120 }, recovery: { minutes: 15, min: 10 }, smallTask: 15, transition: { sameContext: 0, fallback: 15, pairs: {} } };
  const make = (dayOff) => {
    const windows = [];
    const busy = [];
    const days = [];
    for (let d = 0; d < 8; d++) {
      if (d === 0 && dayOff) windows.push(win('personal', at(d, 9), at(d, 19), true));
      else {
        if (d < 5) windows.push(win('work', at(d, 9), at(d, 17)));
        windows.push(win('personal', at(d, 17, 30), at(d, 23, 30)));
      }
      busy.push({ start_ts: at(d, 23, 30), end_ts: at(d + 1, 7, 30), type: 'sleep' });
      days.push({ day: `d${d}`, from: at(d, 4), to: at(d + 1, 4), percent: 65 });
    }
    return { windows, busy, days, shape, events: [], settings };
  };
  const today = { from: at(0, 4), to: at(1, 4) };
  const tasks = [
    task({ id: 'slides', title: 'Slides', duration_minutes: 330, deadline_ts: at(0, 17), deadline_kind: 'hard', created_at: 1 }),
    task({ id: 'report', title: 'Report', duration_minutes: 120, created_at: 2 }),
    task({ id: 'garden', title: 'Garden', category: 'personal', duration_minutes: 600, created_at: 3 }),
  ];
  const wake = (base, woken, list = tasks) => {
    const before = plan({ ...base, tasks: list, now: at(0, 9) });
    const after = plan({ ...base, tasks: list, now: woken, previous: before.blocks, previousShape: before.shape, rebuildDay: today });
    return { before, after, on: (id, from, to) => after.blocks.filter((b) => b.task_id === id && b.start_ts >= from && b.start_ts < to) };
  };
  const span = (list) => list.map((b) => [b.start_ts, b.end_ts]);
  const minutes = (list) => list.reduce((sum, b) => sum + (b.end_ts - b.start_ts) / MIN, 0);

  // (a) A workday, woken at 11:40: the blocks that "began" at 09:00 and 10:45 are gone; the blocks
  // still ahead keep their places (12:30, 14:15), as in any replan; the half hour before the first
  // of them is used, and the deadline takes 15:15–15:45 and 16:00–17:00 too. Work runs 11:45–17:00
  // in sessions with breaks, nothing of work after 17:00, the evening to 65% of what it has.
  const a = wake(make(false), at(0, 11, 40));
  assert.deepEqual(span(a.before.blocks.filter((b) => b.task_id === 'slides' && b.start_ts < at(0, 17))), [[at(0, 9), at(0, 10, 30)], [at(0, 10, 45), at(0, 12, 15)], [at(0, 12, 30), at(0, 14)], [at(0, 14, 15), at(0, 15, 15)]]);
  assert.deepEqual(span(a.on('slides', today.from, today.to)), [[at(0, 11, 45), at(0, 12, 15)], [at(0, 12, 30), at(0, 14)], [at(0, 14, 15), at(0, 15, 45)], [at(0, 16), at(0, 17)]]);
  assert.deepEqual(a.after.shape.filter((r) => r.start_ts < at(0, 17)).map((r) => [r.kind, r.start_ts]), [['recovery', at(0, 12, 15)], ['recovery', at(0, 14)], ['recovery', at(0, 15, 45)]]);
  assert.equal(a.after.blocks.some((b) => b.start_ts < at(0, 11, 45)), false, 'nothing before the start');
  assert.deepEqual(span(a.on('garden', today.from, today.to)), [[at(0, 17, 30), at(0, 19)], [at(0, 19, 15), at(0, 20, 45)], [at(0, 21), at(0, 21, 45)]]);
  assert.equal(minutes(a.on('garden', today.from, today.to)), 225, '65% of six hours, to the quarter hour');
  assert.equal(a.after.blocks.some((b) => b.end_ts > at(0, 23, 30) && b.start_ts < at(1, 7, 30)), false, 'nothing at night');
  // The two hours of the report that no longer fit today are on Tuesday.
  assert.deepEqual(a.on('report', today.from, today.to), []);
  assert.equal(minutes(a.on('report', at(1, 4), at(2, 4))), 120);
  // The slides due at 17:00 cannot fit: an issue that names what is in the way.
  assert.deepEqual(a.after.issues.map((i) => [i.kind, i.task_id, i.shortfall_minutes, i.because]), [
    ['hard_deadline_miss', 'slides', 60, [{ type: 'fragments', minutes: 45 }, { type: 'breaks', minutes: 30 }, { type: 'too_late', minutes: 15 }]],
  ]);
  // Later days keep their positions.
  for (const b of a.before.blocks.filter((x) => x.start_ts >= at(1, 17))) assert.ok(a.after.blocks.some((x) => x.id === b.id && x.start_ts === b.start_ts), b.task_id);

  // (b) A day off, woken at 13:10: the first block is at 13:15 and the target applies to 13:15–19:00.
  const b = wake(make(true), at(0, 13, 10), tasks.slice(2));
  const offToday = b.after.blocks.filter((x) => x.start_ts < at(0, 19));
  assert.equal(Math.min(...offToday.map((x) => x.start_ts)), at(0, 13, 15));
  assert.equal(minutes(offToday.filter((x) => x.task_id === 'garden')), 210, '65% of 5h45, to the quarter hour');

  // (c) Woken at 16:45 with fifteen minutes of work hours left: no work today, none in the evening.
  const c = wake(make(false), at(0, 16, 45));
  assert.deepEqual(c.after.blocks.filter((x) => x.task_id !== 'garden' && x.start_ts < today.to), []);
  assert.equal(c.after.blocks.some((x) => x.start_ts < at(0, 17, 30)), false);
});

test('S-01 at night: a session that runs past the end of the day does not leave the rest of today empty', () => {
  // A night owl: evenings 19:00–06:00, sleep 06:00–14:00, days from 04:00. The plan made at 10:00
  // has a session 01:30–04:00 of tomorrow's date (still today) and its break 04:00–04:45 (the next
  // day). Started at 14:00, today is planned again: at least as much of it as an ordinary replan
  // plans, and the break of a session that was dropped holds nothing.
  const D = (d, h, m = 0) => at(d, h, m);
  const windows = [0, 1, 2, 3].map((d) => ({ start_ts: D(d, 19), end_ts: D(d + 1, 6), area: 'personal', discretionary: false }));
  const busy = [0, 1, 2, 3].map((d) => ({ start_ts: D(d + 1, 6), end_ts: D(d + 1, 14), type: 'sleep' }));
  const days = [0, 1, 2, 3].map((d) => ({ day: `d${d}`, from: D(d, 4), to: D(d + 1, 4), percent: 100 }));
  const shape = { focus: { preferred: 150, min: 60, max: 180 }, recovery: { minutes: 45, min: 15 }, smallTask: 30 };
  const thesis = task({ id: 'thesis', category: 'personal', duration_minutes: 1500, min_chunk_minutes: 30 });
  const base = { tasks: [thesis], events: [], settings: { ...settings, horizonDays: 3 }, windows, busy, shape, days };
  const first = plan({ ...base, now: D(0, 10) });
  assert.ok(first.shape.some((r) => r.kind === 'recovery' && r.start_ts === D(1, 4)), 'a break begins as the day ends');
  const stored = { previous: first.blocks, previousShape: first.shape, past: first.past, previousRelaxed: first.relaxed };
  const today = (r) => r.blocks.filter((b) => b.start_ts < D(1, 4)).reduce((sum, b) => sum + b.end_ts - Math.max(b.start_ts, D(0, 14)), 0) / MIN;
  const ordinary = plan({ ...base, ...stored, now: D(0, 14) });
  const started = plan({ ...base, ...stored, now: D(0, 14), rebuildDay: { from: D(0, 4), to: D(1, 4) } });
  assert.equal(today(ordinary), 450);
  assert.ok(today(started) >= today(ordinary), `${today(started)} minutes of today planned after the start, ${today(ordinary)} by an ordinary replan`);
  assert.equal(started.blocks[0].start_ts, D(0, 19));
  // The next look plans the same.
  const again = plan({ ...base, previous: started.blocks, previousShape: started.shape, past: started.past, previousRelaxed: started.relaxed, now: D(0, 14) + 30 * 1000 });
  assert.deepEqual(placements(again), placements(started));
});
