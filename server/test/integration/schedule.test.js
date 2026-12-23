// Integration: the stored plan end to end on a real server — happy path only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from './helpers.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

let clock = runningFrom(MONDAY_9);

const H = 60 * 60 * 1000;
const everyDay = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '00:00', end: '23:59' }]));
let server;

before(async () => {
  clock = runningFrom(MONDAY_9);
  server = await startServer({ ...pinnedClock(MONDAY_9), APP_PASSWORD: 'it-secret' });
  await clearSeed(server);
  await server.api('/settings', { method: 'PUT', body: { workHours: everyDay, personalHours: everyDay } });
});
after(() => server?.stop());

test('the plan holds still: read twice, add a task, the next two hours do not move', async () => {
  for (const title of ['Draft the proposal', 'Answer email']) {
    await server.api('/tasks', { method: 'POST', body: { title, duration_minutes: 45 } });
  }
  const first = (await server.api('/schedule')).data;
  assert.deepEqual((await server.api('/schedule')).data, first);
  const soon = first.blocks.filter((b) => b.start_ts < clock() + 2 * H);
  assert.ok(soon.length >= 1);
  const { data } = await server.api('/tasks', { method: 'POST', body: { title: 'Urgent call', duration_minutes: 30, priority: 'asap' } });
  for (const b of soon) assert.deepEqual(data.schedule.blocks.find((x) => x.id === b.id), b);
  assert.ok(data.schedule.blocks.some((b) => b.task_id === data.task.id));
});

test('a hard deadline that cannot be met is reported with a reason', async () => {
  const quarter = Math.ceil(clock() / (15 * 60 * 1000)) * 15 * 60 * 1000;
  // The deadline is two hours away and the work takes five: three hours do not fit.
  const { data } = await server.api('/tasks', { method: 'POST', body: { title: 'Grant application', duration_minutes: 300, deadline_ts: quarter + 2 * H, deadline_kind: 'hard' } });
  assert.equal(data.task.deadline_kind, 'hard');
  const issue = data.schedule.issues.find((i) => i.task_id === data.task.id);
  assert.equal(issue.kind, 'hard_deadline_miss');
  assert.ok(issue.shortfall_minutes >= 180);
  assert.ok(issue.because.length >= 1);
  assert.equal(data.schedule.health[data.task.id].atRisk, true);
  assert.deepEqual((await server.api('/schedule')).data.issues, data.schedule.issues);
  await server.api(`/tasks/${data.task.id}`, { method: 'DELETE' });
});

test('two devices, one task: the second is told', async () => {
  const { data } = await server.api('/tasks', { method: 'POST', body: { title: 'Shared list', duration_minutes: 30 } });
  const first = await server.api(`/tasks/${data.task.id}`, { method: 'PATCH', body: { title: 'Shared list (phone)', version: data.task.version } });
  assert.equal(first.status, 200);
  const second = await server.api(`/tasks/${data.task.id}`, { method: 'PATCH', body: { title: 'Shared list (laptop)', version: data.task.version } });
  assert.equal(second.status, 409);
  assert.equal(second.data.code, 'conflict');
  assert.equal(second.data.current.title, 'Shared list (phone)');
  const again = await server.api(`/tasks/${data.task.id}`, { method: 'PATCH', body: { title: 'Shared list (laptop)', version: second.data.current.version } });
  assert.equal(again.status, 200);
  await server.api(`/tasks/${data.task.id}`, { method: 'DELETE' });
});

test('pin a block, add a task, the pin holds', async () => {
  const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Pinned work', duration_minutes: 60 } });
  const block = created.schedule.blocks.find((b) => b.task_id === created.task.id);
  const { status, data } = await server.api(`/blocks/${block.id}`, { method: 'PATCH', body: { locked: true } });
  assert.equal(status, 200);
  assert.equal(data.block.locked, 1);
  const { data: other } = await server.api('/tasks', { method: 'POST', body: { title: 'Urgent and unrelated', duration_minutes: 120, priority: 'asap' } });
  assert.deepEqual(other.schedule.blocks.find((b) => b.id === block.id), { ...block, locked: 1 });
  const fresh = await server.api('/schedule/replan', { method: 'POST', body: { fresh: true } });
  assert.deepEqual(fresh.data.schedule.blocks.find((b) => b.id === block.id), { ...block, locked: 1 }, 'even a fresh replan leaves it');
  for (const id of [created.task.id, other.task.id]) await server.api(`/tasks/${id}`, { method: 'DELETE' });
});

test('a deadline the hours cannot hold: take the offer to work longer that day, and the deadline is met', async () => {
  const own = await startServer({ ...pinnedClock(MONDAY_9), APP_PASSWORD: 'it-longer' });
  try {
    await clearSeed(own);
    const nineToFive = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '09:00', end: '17:00' }]));
    const off = Object.fromEntries(Object.keys(nineToFive).map((d) => [d, { enabled: false, start: '09:00', end: '17:00' }]));
    await own.api('/settings', { method: 'PUT', body: { workHours: nineToFive, personalHours: off } });
    const [today] = (await own.api('/day')).data.days;
    const day = new Date(Date.parse(`${today.day}T00:00:00Z`) + 3 * 24 * H).toISOString().slice(0, 10);
    const at = (h) => Date.parse(`${day}T00:00:00Z`) + h * H;
    const { data } = await own.api('/tasks', { method: 'POST', body: { title: 'Tender', duration_minutes: 540, earliest_start_ts: at(9), deadline_ts: at(18), deadline_kind: 'hard' } });
    const option = data.schedule.issues.find((i) => i.task_id === data.task.id).options.find((o) => o.action === 'add_window');
    assert.deepEqual([option.day, option.start_minute, option.end_minute, option.minutes], [day, 1020, 1080, 60]);
    const taken = await own.api(`/day/${option.day}/windows`, { method: 'POST', body: { start_minute: option.start_minute, end_minute: option.end_minute, area: option.area, source: 'option' } });
    assert.equal(taken.status, 201);
    assert.deepEqual((await own.api('/schedule')).data.issues, []);
  } finally {
    await own.stop();
  }
});

// Phase 8b Task 15b: at the real time, so it asserts what holds at any hour (in the owner's sleep there
// may be no block today: the whole horizon is read, and a block or an issue naming the task will do).
test('wait, read, release over HTTP', async () => {
  const { data } = await server.api('/tasks', { method: 'POST', body: { title: 'Insurance claim', duration_minutes: 30 } });
  const id = data.task.id;
  const waited = await server.api(`/tasks/${id}`, { method: 'PATCH', body: { waiting_on: 'the insurer' } });
  assert.equal(waited.status, 200);
  assert.deepEqual(waited.data.task.not_planned, { reason: 'waiting' });
  assert.equal(waited.data.schedule.blocks.some((b) => b.task_id === id), false, 'no block while it waits');
  const listed = (await server.api('/tasks')).data.find((t) => t.id === id);
  assert.deepEqual([listed.not_planned, listed.waiting.on], [{ reason: 'waiting' }, 'the insurer']);
  const released = await server.api(`/tasks/${id}`, { method: 'PATCH', body: { waiting_on: null } });
  assert.equal(released.status, 200);
  assert.equal(released.data.task.not_planned, undefined);
  const { blocks, issues } = released.data.schedule;
  assert.ok(blocks.some((b) => b.task_id === id) || issues.some((i) => i.task_id === id), 'planned again, or named by an issue');
  await server.api(`/tasks/${id}`, { method: 'DELETE' });
});
