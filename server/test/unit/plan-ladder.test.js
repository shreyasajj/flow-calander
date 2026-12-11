// Unit: the relaxation ladder — a hard deadline shortens breaks (then transitions) before it is
// missed, and the plan says so. Runs in UTC; Monday 2030-01-07, work 09:00–17:00 unless a test says
// otherwise. Sessions of 150 minutes (180 to finish a task), breaks of 45, at least 15.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule, SOFT_INPUTS } from '../../src/plan.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const MONDAY = Date.UTC(2030, 0, 7);
const at = (day, hh, mm = 0) => MONDAY + day * 24 * H + hh * H + mm * MIN;
const off = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: false, start: '09:00', end: '17:00' }]));
const settings = { horizonDays: 7, workHours: off, personalHours: off };
const win = (area, start_ts, end_ts) => ({ start_ts, end_ts, area, discretionary: false });
const week = (area, from, to) => Array.from({ length: 7 }, (_, d) => win(area, at(d, from), at(d, to)));
const RULES = {
  focus: { preferred: 150, min: 60, max: 180 }, recovery: { minutes: 45, min: 15 }, smallTask: 30,
  transition: { sameContext: 10, fallback: 15, pairs: { 'exercise>work_computer': 40 } },
};

let n = 0;
const task = (over = {}) => ({
  id: `t${++n}`, title: `Task ${n}`, priority: 'medium', status: 'todo', category: 'work',
  duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, created_at: n, ...over,
});
const plan = (input) => planSchedule({ settings, events: [], busy: [], windows: week('work', 9, 17), now: at(0, 9), shape: RULES, ...input, makeId: () => `b${++n}` });
const spans = (r, id) => r.blocks.filter((b) => !id || b.task_id === id).map((b) => [b.task_id, b.start_ts, b.end_ts]);
const rows = (r) => r.shape.filter((x) => x.kind === 'recovery').map(({ kind: _, ...x }) => x);
// A 150-minute block of another task, under way since 09:00: frozen until 11:30.
const other = task({ id: 'other', duration_minutes: 150 });
const running = { id: 'run', task_id: 'other', start_ts: at(0, 9), end_ts: at(0, 11, 30), seq: 0, locked: 0 };
const report = (over = {}) => task({ id: 'report', duration_minutes: 240, min_chunk_minutes: 60, deadline_ts: at(0, 16), deadline_kind: 'hard', ...over });

test('a hard deadline relaxes breaks before it is missed and says so', () => {
  // ROADMAP acceptance: with full breaks the report would run 12:15–14:45 and 15:30–17:00 and miss
  // by an hour; with breaks of 15 minutes it runs 11:45–14:15 and 14:30–16:00 and is on time.
  const r = plan({ tasks: [other, report()], previous: [running] });
  assert.deepEqual(spans(r, 'report'), [['report', at(0, 11, 45), at(0, 14, 15)], ['report', at(0, 14, 30), at(0, 16)]]);
  assert.deepEqual(r.relaxed, [{ rule: 'recovery', task_ids: ['report'] }]);
  assert.deepEqual(rows(r).slice(0, 2), [
    { start_ts: at(0, 11, 30), end_ts: at(0, 11, 45), task_id: 'other', relaxed: true },
    { start_ts: at(0, 14, 15), end_ts: at(0, 14, 30), task_id: 'report', relaxed: true },
  ]);
  assert.deepEqual(r.issues, []);
  // Planning again from it keeps it, and says the same.
  const again = plan({ tasks: [other, report()], previous: r.blocks, previousShape: r.shape, past: r.past, previousRelaxed: r.relaxed });
  assert.deepEqual(spans(again), spans(r));
  assert.deepEqual(again.relaxed, r.relaxed);
});

test('when shorter breaks are not enough, transitions go too', () => {
  // An hour of exercise until 10:00, then a report of 165 minutes due 13:00, the end of the morning's
  // window: after exercise a computer task waits 40 minutes. Without the transition the report
  // continues the session, then takes the shortest break.
  const windows = week('work', 9, 13);
  const gym = task({ id: 'gym', context: 'exercise' });
  const r = plan({
    windows, tasks: [gym, report({ duration_minutes: 165, context: 'work_computer', deadline_ts: at(0, 13) })],
    previous: [{ id: 'g', task_id: 'gym', start_ts: at(0, 9), end_ts: at(0, 10), seq: 0, locked: 0 }],
  });
  assert.deepEqual(spans(r, 'report'), [['report', at(0, 10), at(0, 11, 30)], ['report', at(0, 11, 45), at(0, 13)]]);
  assert.deepEqual(r.relaxed, [{ rule: 'recovery', task_ids: ['report'] }, { rule: 'transitions', task_ids: ['report'] }]);
});

test('when nothing is enough the task is reported and the breaks keep their full length', () => {
  // Due at 11:45: even after the shortest break, nothing of it is done by then.
  const r = plan({ tasks: [other, report({ deadline_ts: at(0, 11, 45) })], previous: [running] });
  assert.deepEqual(r.relaxed, []);
  assert.deepEqual(rows(r)[0], { start_ts: at(0, 11, 30), end_ts: at(0, 12, 15), task_id: 'other' });
  const issue = r.issues.find((i) => i.task_id === 'report');
  assert.equal(issue.kind, 'hard_deadline_miss');
  assert.ok(issue.because.some((b) => b.type === 'breaks' && b.minutes === 15), JSON.stringify(issue.because));
});

test('a soft deadline does not shorten a break', () => {
  const r = plan({ tasks: [other, report({ deadline_kind: 'soft' })], previous: [running] });
  assert.equal(spans(r, 'report')[0][1], at(0, 12, 15));
  assert.deepEqual(r.relaxed, []);
});

test('the night is not used', () => {
  // R-10-11: personal time 18:00–02:00, sleep from 23:30: six hours due at 08:00 do not fit, even with short breaks.
  const windows = Array.from({ length: 7 }, (_, d) => win('personal', at(d, 18), at(d + 1, 2)));
  const busy = Array.from({ length: 7 }, (_, d) => ({ start_ts: at(d, 23, 30), end_ts: at(d + 1, 7, 30), type: 'sleep' }));
  const r = plan({ windows, busy, now: at(0, 18), tasks: [report({ category: 'personal', duration_minutes: 360, deadline_ts: at(1, 8) })] });
  assert.ok(r.blocks.every((b) => b.end_ts <= at(0, 23, 30) || b.start_ts >= at(1, 7, 30)));
  const issue = r.issues.find((i) => i.task_id === 'report');
  assert.ok(issue.because.some((b) => b.type === 'sleep'));
});

test('a session still ends at the maximum', () => {
  // Four hours due at 13:00 from 09:00: shorter breaks help (225 minutes by then instead of 195), a
  // longer session never: the second runs on to 13:15 to finish.
  const r = plan({ tasks: [report({ deadline_ts: at(0, 13), min_chunk_minutes: 15 })] });
  assert.deepEqual(spans(r).slice(0, 2), [['report', at(0, 9), at(0, 11, 30)], ['report', at(0, 11, 45), at(0, 13, 15)]]);
  assert.deepEqual(r.relaxed, [{ rule: 'recovery', task_ids: ['report'] }]);
  assert.equal(r.issues[0].shortfall_minutes, 15);
});

test('the ladder is in the order of the soft inputs', () => {
  assert.deepEqual(SOFT_INPUTS.slice(0, 3), ['previous_position', 'recovery', 'transition']);
});

test('no rung is tried for a deadline that has already passed', () => {
  // The old task was due yesterday and was worked 07:00–09:00 (a session that ended before its date
  // passed). It is short whatever the plan: its sessions keep their full breaks and nothing is named.
  const windows = Array.from({ length: 7 }, (_, d) => win('work', at(d, 7), at(d, 23)));
  const old = task({ id: 'old', duration_minutes: 300, min_chunk_minutes: 30, deadline_ts: at(0, 9, 30), deadline_kind: 'hard' });
  const past = [{ id: 'p', task_id: 'old', start_ts: at(0, 7), end_ts: at(0, 9) }];
  const r = plan({ tasks: [old], windows, now: at(0, 10), past });
  assert.deepEqual(spans(r, 'old').slice(0, 2), [['old', at(0, 10), at(0, 12, 30)], ['old', at(0, 13, 15), at(0, 15, 45)]]);
  assert.deepEqual(r.relaxed, []);
});

test('a rung tried for a deadline still ahead eases the gaps of every obligation', () => {
  // The report is due at 17:00 and short by ten minutes with full breaks: rung 1 is taken for it, and
  // pass 1 is planned under it as a whole, so the overdue task's break is shortened too.
  const windows = Array.from({ length: 7 }, (_, d) => win('work', at(d, 9), at(d, 23)));
  const due = task({ id: 'due', duration_minutes: 400, min_chunk_minutes: 30, deadline_ts: at(0, 17), deadline_kind: 'hard' });
  const old = task({ id: 'old', duration_minutes: 300, min_chunk_minutes: 30, deadline_ts: at(-1, 17), deadline_kind: 'hard', earliest_start_ts: at(0, 18) });
  const r = plan({ tasks: [due, old], windows });
  assert.deepEqual(spans(r, 'due'), [['due', at(0, 9), at(0, 11, 30)], ['due', at(0, 11, 45), at(0, 14, 15)], ['due', at(0, 14, 30), at(0, 16, 10)]]);
  assert.deepEqual(spans(r, 'old').slice(0, 2), [['old', at(0, 18), at(0, 20, 30)], ['old', at(0, 20, 45), at(0, 22, 45)]]);
  assert.deepEqual(r.relaxed, [{ rule: 'recovery', task_ids: ['due', 'old'] }]);
});
