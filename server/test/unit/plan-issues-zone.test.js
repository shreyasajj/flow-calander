process.env.TZ = 'Australia/Lord_Howe';
// Unit: options are offered only when nobody else pays for them, on an input the fuzzer found in a
// zone 10½ hours ahead whose clocks move by 30 minutes (seed 378, step 9). Set before any Date is made.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSchedule } from '../../src/plan.js';
import { applyOption, minutesBefore, countsFrom } from '../support/plan-corpus.js';

const settings = {horizonDays: 4, workHours: {sun: {enabled: false, start: "08:00", end: "17:30"}, mon: {enabled: true, start: "08:00", end: "12:30"}, tue: {enabled: true, start: "09:30", end: "09:30"}, wed: {enabled: true, start: "08:30", end: "08:30"}, thu: {enabled: true, start: "08:30", end: "17:00"}, fri: {enabled: true, start: "08:00", end: "13:15"}, sat: {enabled: true, start: "10:45", end: "16:15"}}, personalHours: {sun: {enabled: true, start: "18:30", end: "24:00"}, mon: {enabled: false, start: "18:00", end: "20:00"}, tue: {enabled: true, start: "17:00", end: "20:30"}, wed: {enabled: true, start: "17:30", end: "17:30"}, thu: {enabled: false, start: "17:30", end: "24:30"}, fri: {enabled: true, start: "17:30", end: "22:30"}, sat: {enabled: true, start: "18:00", end: "21:30"}}};
const now = 1793883660000;
const tasks = [
  {id: "t0000", title: "T", status: "todo", priority: "asap", category: "work", duration_minutes: 870, min_chunk_minutes: 90, deadline_ts: 1794054146613, deadline_kind: "hard", earliest_start_ts: 1793585636414, created_at: 1793596900000},
  {id: "t0001", title: "T", status: "todo", priority: "high", category: "work", duration_minutes: 20, min_chunk_minutes: 15, done_minutes: 15, deadline_ts: 1794122100000, deadline_kind: "hard", earliest_start_ts: 1793757076570, created_at: 1793596811000},
  {id: "t0002", title: "T", status: "todo", priority: "asap", category: "work", duration_minutes: 180, min_chunk_minutes: 120, done_minutes: 30, deadline_ts: 1794109354897, deadline_kind: "hard", earliest_start_ts: 1793838010701, created_at: 1793597087000, done_at: 1793702730000},
  {id: "t0006", title: "T", status: "todo", priority: "medium", category: "work", duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: 1793849610050, deadline_kind: "hard", earliest_start_ts: 1793736930698, created_at: 1793701153000},
  {id: "t0007", title: "T", status: "todo", priority: "asap", category: "work", duration_minutes: 150, min_chunk_minutes: 30, done_minutes: 35, deadline_kind: "soft", created_at: 1793788320000, done_at: 1793789160000},
];
const events = [
  {id: "e3", title: "E", start_ts: 1793819020295, end_ts: 1793827840295},
  {id: "e4", title: "X", start_ts: 1793930136287, end_ts: 1793938116287},
  {id: "e8", title: "X", start_ts: 1794008994171, end_ts: 1794013674171},
];
const previous = [
  {id: "b378-21", task_id: "t0006", start_ts: 1793828700000, end_ts: 1793832300000, seq: 0, locked: 0},
  {id: "b378-0", task_id: "t0000", start_ts: 1793832300000, end_ts: 1793856600000, seq: 0, locked: 0},
  {id: "b378-35", task_id: "t0007", start_ts: 1793856600000, end_ts: 1793858400000, seq: 0, locked: 0},
  {id: "b378-1", task_id: "t0000", start_ts: 1793912400000, end_ts: 1793929500000, seq: 1, locked: 0},
  {id: "b378-2", task_id: "t0001", start_ts: 1793929500000, end_ts: 1793929800000, seq: 0, locked: 0},
  {id: "b378-12", task_id: "t0000", start_ts: 1794008700000, end_ts: 1794014100000, seq: 2, locked: 0},
  {id: "b378-13", task_id: "t0002", start_ts: 1794014100000, end_ts: 1794023100000, seq: 0, locked: 0},
  {id: "b378-28", task_id: "t0000", start_ts: 1794023100000, end_ts: 1794028500000, seq: 3, locked: 0},
];
const input = { tasks, events, settings, now, previous };
let n = 0;
const plan = (p) => planSchedule({ ...p, makeId: () => `x${++n}` });
const left = (t) => Math.max(0, t.duration_minutes - (t.done_minutes ?? 0));
const late = (t, r) => t.deadline_ts != null && minutesBefore(r.blocks.filter((b) => b.task_id === t.id), t.deadline_ts, countsFrom(t, now)) < left(t);

test('moving a deadline is not offered when another task would then miss its own (fuzzer seed 378)', () => {
  const r = plan(input);
  const issue = r.issues.find((i) => i.task_id === 't0006');
  assert.equal(issue.kind, 'hard_deadline_miss');
  // Moving t0006's deadline to when its work ends would make t0002 and t0001 miss theirs.
  const to = Math.max(...r.blocks.filter((b) => b.task_id === 't0006').map((b) => b.end_ts));
  const after = plan(applyOption(input, r, issue, { action: 'extend_deadline', to }));
  assert.equal(after.issues.some((i) => i.task_id === 't0006'), false, 'it would fix t0006');
  assert.equal(late(tasks.find((t) => t.id === 't0002'), r), false);
  assert.equal(late(tasks.find((t) => t.id === 't0002'), after), true, 'and make t0002 late');
  assert.equal(issue.options.some((o) => o.action === 'extend_deadline'), false);
});

test('every option offered here leaves every other task no worse', () => {
  const r = plan(input);
  for (const issue of r.issues) {
    for (const option of issue.options) {
      const after = plan(applyOption(input, r, issue, option));
      for (const t of tasks.filter((x) => x.id !== issue.task_id)) {
        assert.ok(late(t, r) || !late(t, after), `${JSON.stringify(option)} makes ${t.id} late`);
        assert.ok(after.health[t.id].unscheduledMinutes <= r.health[t.id].unscheduledMinutes, `${JSON.stringify(option)} plans less of ${t.id}`);
      }
    }
  }
});
