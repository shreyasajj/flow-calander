// Unit: the named scenarios of docs/SCHEDULING.md §11 that belong to this phase, as fixtures in code.
// Runs in UTC.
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
