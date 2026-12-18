// Component: day types over HTTP on a real server (TZ=UTC, a clock pinned to a Monday at 9:00): a day type for a date,
// per weekday, custom day types, and what a day looks like. Work hours are 08:00–20:00 every day so
// the outcome does not depend on the day the suite runs.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, overlaps } from '../support/server.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const PASSWORD = 'day-secret';
let server;
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end, enabled = true) => Object.fromEntries(WEEK.map((d) => [d, { enabled, start, end }]));

const get = (p) => server.api(p);
const post = (p, body) => server.api(p, { method: 'POST', body });
const put = (p, body) => server.api(p, { method: 'PUT', body });
const patch = (p, body) => server.api(p, { method: 'PATCH', body });
const del = (p) => server.api(p, { method: 'DELETE' });
/** Today and the days after it, as GET /api/day describes them. */
const days = async (count = 2) => (await get(`/day?count=${count}`)).data.days;
const blocksOf = (schedule, id) => schedule.blocks.filter((b) => b.task_id === id);
/** 'YYYY-MM-DD' `n` days after `day`. */
const plus = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

before(async () => {
  server = await startServer({ ...pinnedClock(clock), APP_PASSWORD: PASSWORD }, { dayShape: true });
  await clearSeed(server);
  assert.equal((await put('/settings', { workHours: every('08:00', '20:00'), personalHours: every('06:00', '23:00', false) })).status, 200);
});
after(() => server?.stop());

describe('a day type for one date', () => {
  test('switching today to a day off moves today\'s work to tomorrow, and switching it back restores it', async () => {
    const { data: created } = await post('/tasks', { title: 'Report', duration_minutes: 60 });
    const id = created.task.id;
    const before = blocksOf(created.schedule, id);
    const [today, tomorrow] = await days();
    const off = await put(`/day/${today.day}/profile`, { day_profile_id: 'day_off' });
    assert.equal(off.status, 200);
    assert.deepEqual([off.data.day.day, off.data.day.profile.id, off.data.day.override], [today.day, 'day_off', true]);
    assert.ok(off.data.day.windows.every((w) => w.area === 'personal'), 'no work time on a day off');
    const moved = blocksOf(off.data.schedule, id);
    assert.ok(moved.length > 0);
    // R-11-02: no work block today; it is tomorrow.
    for (const b of moved) assert.ok(b.start_ts >= tomorrow.from, `block at ${new Date(b.start_ts).toISOString()} is not today`);
    const back = await put(`/day/${today.day}/profile`, { day_profile_id: null });
    assert.equal(back.status, 200);
    assert.equal(back.data.day.override, false);
    assert.deepEqual(blocksOf(back.data.schedule, id).map((b) => [b.start_ts, b.end_ts]), before.map((b) => [b.start_ts, b.end_ts]));
    await del(`/tasks/${id}`);
  });

  test('choosing the type a day already has writes nothing, plans nothing and moves no revision', async () => {
    const [, tomorrow] = await days();
    const { data: before } = await get('/revision');
    const { data: plan } = await get('/schedule');
    const same = await put(`/day/${tomorrow.day}/profile`, { day_profile_id: tomorrow.profile.id });
    assert.equal(same.status, 200);
    assert.deepEqual([same.data.day.override, same.data.schedule.planId], [false, plan.planId]);
    const none = await put(`/day/${tomorrow.day}/profile`, { day_profile_id: null });
    assert.deepEqual([none.status, none.data.day.override], [200, false]);
    // The revision alone: `waiting` (7b) belongs to the tick's passes, which run beside this request.
    assert.equal((await get('/revision')).data.revision, before.revision);
    assert.deepEqual((await get('/day-profiles')).data.overrides, {});
  });

  test('an office day keeps the commute free', async () => {
    const office = await patch('/day-profiles/office', { commute_before_minutes: 60, commute_after_minutes: 60 });
    assert.equal(office.status, 200);
    assert.equal(office.data.profile.commute_before_minutes, 60);
    const [today, tomorrow] = await days();
    await put(`/day/${today.day}/profile`, { day_profile_id: 'office' });
    await put(`/day/${tomorrow.day}/profile`, { day_profile_id: 'office' });
    // Personal time all day long, and a long personal task that would use the commute if it could.
    await put('/settings', { personalHours: every('06:00', '23:00') });
    const { data } = await post('/tasks', { title: 'Reading', category: 'personal', duration_minutes: 900, min_chunk_minutes: 15 });
    const commute = (await days()).flatMap((d) => d.busy.filter((b) => b.type === 'commute'));
    assert.equal(commute.length, 4, 'an hour before 08:00 and after 20:00, on both days');
    assert.deepEqual(commute.filter((c) => c.start_ts >= tomorrow.from).map((c) => [new Date(c.start_ts).getUTCHours(), new Date(c.end_ts).getUTCHours()]), [[7, 8], [20, 21]]);
    const { data: schedule } = await get('/schedule');
    for (const b of schedule.blocks) for (const c of commute) assert.ok(!overlaps(b, c), `block ${new Date(b.start_ts).toISOString()} is in the commute`);
    assert.ok(blocksOf(schedule, data.task.id).length > 0);
    await del(`/tasks/${data.task.id}`);
    await put(`/day/${today.day}/profile`, { day_profile_id: null });
    await put(`/day/${tomorrow.day}/profile`, { day_profile_id: null });
    await put('/settings', { personalHours: every('06:00', '23:00', false) });
  });

  test('a date too far away is refused, and so is a malformed one', async () => {
    const [today] = await days(1);
    const far = await put(`/day/${plus(today.day, 61)}/profile`, { day_profile_id: 'day_off' });
    assert.equal(far.status, 400);
    assert.deepEqual(far.data.fields, { day: 'out of range' });
    assert.equal((await put(`/day/${plus(today.day, -2)}/profile`, { day_profile_id: 'day_off' })).data.fields.day, 'out of range');
    assert.equal((await put(`/day/${plus(today.day, 60)}/profile`, { day_profile_id: null })).status, 200, 'sixty days ahead is allowed');
    assert.equal((await put(`/day/${plus(today.day, -1)}/profile`, { day_profile_id: null })).status, 200, 'yesterday is allowed');
    assert.deepEqual((await put('/day/2030-02-30/profile', { day_profile_id: 'day_off' })).data.fields, { day: 'invalid' });
    assert.deepEqual((await put(`/day/${today.day}/profile`, {})).data.fields, { day_profile_id: 'invalid' });
    assert.deepEqual((await put(`/day/${today.day}/profile`, { day_profile_id: 7 })).data.fields, { day_profile_id: 'invalid' });
    const unknown = await put(`/day/${today.day}/profile`, { day_profile_id: 'nope' });
    assert.deepEqual([unknown.status, unknown.data.code], [404, 'not_found']);
    assert.deepEqual((await get('/day?count=15')).data.fields, { count: 'out of range' });
    assert.deepEqual((await get('/day?count=two')).data.fields, { count: 'out of range' });
    assert.deepEqual((await get('/day?day=tomorrow')).data.fields, { day: 'invalid' });
  });
});

describe('day types and the weekday map', () => {
  test('marking Tuesday and Thursday as office days changes those weekdays from now on', async () => {
    const res = await put('/weekdays', { 2: 'office', 4: 'office' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.data.weekdays, { 0: 'usual', 1: 'usual', 2: 'office', 3: 'usual', 4: 'office', 5: 'usual', 6: 'usual' });
    assert.ok(res.data.schedule);
    for (const d of await days(7)) {
      const weekday = new Date(`${d.day}T12:00:00Z`).getUTCDay();
      assert.equal(d.profile.id, [2, 4].includes(weekday) ? 'office' : 'usual', d.day);
    }
    const { data: model } = await get('/day-profiles');
    assert.equal(model.weekdays[2], 'office');
    assert.deepEqual((await put('/weekdays', { 9: 'office', 1: 'nope' })).data.fields, { 9: 'unknown', 1: 'not found' });
    await put('/weekdays', { 2: 'usual', 4: 'usual' });
  });

  test('a custom day type with a discretionary afternoon lets a personal task in', async () => {
    // R-03-05: work 08:00–13:00, then a discretionary afternoon; no personal hours at all.
    const created = await post('/day-profiles', {
      name: 'Light day', kind: 'custom',
      windows: [{ weekday: null, start_minute: 480, end_minute: 780, area: 'work' }, { weekday: null, start_minute: 780, end_minute: 1200, area: 'work', discretionary: true }],
    });
    assert.equal(created.status, 201);
    const { profile } = created.data;
    assert.deepEqual([profile.name, profile.kind, profile.windows.length], ['Light day', 'custom', 2]);
    const [, tomorrow] = await days();
    const set = await put(`/day/${tomorrow.day}/profile`, { day_profile_id: profile.id });
    assert.equal(set.data.day.profile.id, profile.id);
    const { data } = await post('/tasks', { title: 'Guitar', category: 'personal', duration_minutes: 60 });
    const [block] = blocksOf(data.schedule, data.task.id);
    assert.ok(block, 'planned');
    const afternoon = set.data.day.windows.find((w) => w.discretionary);
    assert.ok(block.start_ts >= afternoon.start_ts && block.end_ts <= afternoon.end_ts, `planned in the discretionary afternoon, at ${new Date(block.start_ts).toISOString()}`);
    await del(`/tasks/${data.task.id}`);

    // In use by a date: it cannot be deleted; once the date is cleared it can.
    const inUse = await del(`/day-profiles/${profile.id}`);
    assert.deepEqual([inUse.status, inUse.data.code, inUse.data.error], [409, 'conflict', 'This day type is in use']);
    await put(`/day/${tomorrow.day}/profile`, { day_profile_id: null });
    const gone = await del(`/day-profiles/${profile.id}`);
    assert.deepEqual([gone.status, gone.data.ok], [200, true]);
    assert.ok(gone.data.schedule);
    assert.equal((await del(`/day-profiles/${profile.id}`)).status, 404);
    assert.equal((await patch(`/day-profiles/${profile.id}`, { name: 'Again' })).status, 404);
  });

  test('a day type in use cannot be deleted', async () => {
    for (const id of ['usual', 'office', 'day_off']) assert.equal((await del(`/day-profiles/${id}`)).status, 409, id);
    const { data: model } = await get('/day-profiles');
    assert.deepEqual(model.profiles.map((p) => p.id), ['usual', 'office', 'day_off', 'travel', 'recovery']);
  });

  test('windows that are malformed are refused with their field', async () => {
    const bad = await post('/day-profiles', { name: 'Odd', windows: [{ weekday: 1, start_minute: 600, end_minute: 500, area: 'work' }, { weekday: 8, start_minute: 0, end_minute: 60, area: 'play' }] });
    assert.equal(bad.status, 400);
    assert.equal(bad.data.code, 'invalid_request');
    assert.deepEqual(bad.data.fields, { 'windows.0.end_minute': 'not after start_minute', 'windows.1.weekday': 'out of range', 'windows.1.area': 'not allowed' });
    assert.deepEqual((await post('/day-profiles', {})).data.fields, { name: 'required' });
    assert.deepEqual((await patch('/day-profiles/usual', { inherit_id: 'office' })).status, 400);
    const { data: model } = await get('/day-profiles');
    assert.ok(!model.profiles.some((p) => p.name === 'Odd'), 'nothing was saved');
  });
});

describe('reading', () => {
  test('reading a day writes nothing', async () => {
    const before = (await get('/revision')).data.revision;
    const { data } = await get('/day?count=3');
    assert.equal(data.days.length, 3);
    assert.equal(typeof data.today, 'string');
    assert.deepEqual(data.shape, { on: true, offer: false });
    await get('/day-profiles');
    assert.equal((await get('/revision')).data.revision, before);
  });

  test('the routes need a sign-in', async () => {
    assert.equal((await server.api('/day/2030-01-10/windows', { method: 'POST', body: {}, auth: false })).status, 401);
    assert.equal((await server.api('/day/2030-01-10/windows/x', { method: 'DELETE', auth: false })).status, 401);
    for (const [method, p] of [['GET', '/day'], ['GET', '/day-profiles'], ['POST', '/day-profiles'], ['PATCH', '/day-profiles/usual'], ['DELETE', '/day-profiles/x'], ['PUT', '/weekdays'], ['PUT', '/day/2030-01-07/profile']]) {
      const res = await server.api(p, { method, auth: false, body: ['GET', 'DELETE'].includes(method) ? undefined : {} });
      assert.equal(res.status, 401, `${method} ${p}`);
    }
  });
});

describe('start my day', () => {
  // A server of its own: today's work window began three hours ago and ends five hours from now
  // (by the real clock), so a plan made at its start has work in the past by now.
  const MIN = 60 * 1000;
  const H = 60 * MIN;
  let own;
  let dataDir;
  let windowStart;
  let windowEnd;
  const call = (p, method = 'GET', body) => own.api(p, { method, body });
  /** The stored blocks of `taskId` moved to start at the window's start, one after the other. */
  const moveToStart = (taskId) => {
    const db = new Database(path.join(dataDir, 'flow.db'));
    let t = windowStart;
    for (const b of db.prepare('SELECT id, start_ts, end_ts FROM schedule_blocks WHERE task_id = ? ORDER BY start_ts').all(taskId)) {
      db.prepare('UPDATE schedule_blocks SET start_ts = ?, end_ts = ? WHERE id = ?').run(t, t + b.end_ts - b.start_ts, b.id);
      t += b.end_ts - b.start_ts;
    }
    db.close();
  };
  const count = (table) => {
    const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
    const n = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    db.close();
    return n;
  };

  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-start-'));
    own = await startServer({ ...pinnedClock(clock), APP_PASSWORD: PASSWORD }, { dayShape: true, dataDir });
    await clearSeed(own);
    windowStart = Math.floor((clock() - 3 * H) / MIN) * MIN;
    windowEnd = windowStart + 8 * H;
    // The window belongs to the date it starts on (the server runs in UTC); an end past midnight is
    // written as minutes above 1440.
    const date = new Date(windowStart);
    const start = date.getUTCHours() * 60 + date.getUTCMinutes();
    const windows = [{ weekday: date.getUTCDay(), start_minute: start, end_minute: start + 8 * 60, area: 'work' }];
    assert.equal((await call('/day-profiles/usual', 'PATCH', { windows })).status, 200);
    // A night of four hours that misses the window, whatever the hour the suite runs at.
    const apart = (b) => [-1440, 0, 1440].every((k) => b + k + 240 <= start || b + k >= start + 480);
    const bedtime = Array.from({ length: 49 }, (_, i) => 1080 + i * 15).find(apart);
    const { data: profile } = await call('/profile');
    assert.equal((await call('/profile', 'PUT', { version: profile.version, values: { 'sleep.bedtime_minute': bedtime, 'sleep.minutes': 240 } })).status, 200);
  });
  after(async () => {
    await own?.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('S-01 over HTTP: today is planned again from now, work stays in work hours, nothing at night', async () => {
    const { data: created } = await call('/tasks', 'POST', { title: 'Report', duration_minutes: 240, min_chunk_minutes: 30 });
    moveToStart(created.task.id);
    const res = await call('/day/start', 'POST', {});
    assert.equal(res.status, 200);
    assert.equal(res.data.already_started, false);
    assert.equal(typeof res.data.day.started_at, 'number');
    assert.ok(res.data.day.started_at <= clock());
    const now = clock();
    const work = res.data.schedule.blocks.filter((b) => b.task_id === created.task.id);
    assert.ok(work.length > 0);
    const night = res.data.day.busy.filter((b) => b.type === 'sleep');
    for (const b of res.data.schedule.blocks) {
      assert.ok(b.start_ts >= now - 15 * MIN && b.end_ts > now, `block at ${new Date(b.start_ts).toISOString()} is before the start`);
      for (const n of night) assert.ok(!overlaps(b, n), 'a block at night');
    }
    for (const b of work.filter((x) => x.start_ts < res.data.day.to)) assert.ok(b.start_ts >= windowStart && b.end_ts <= windowEnd, 'work outside work hours');
    assert.equal((await call('/day')).data.days[0].started_at, res.data.day.started_at);
  });

  test('starting the day twice writes one row and one plan', async () => {
    const plans = count('plans');
    const again = await call('/day/start', 'POST', { source: 'widget', at: clock() - MIN });
    assert.equal(again.status, 200);
    assert.equal(again.data.already_started, true);
    assert.deepEqual([count('day_state'), count('plans')], [1, plans]);
  });

  test('the widget\'s request is checked: a time out of range or an unknown source is refused', async () => {
    const far = await call('/day/start', 'POST', { source: 'widget', at: clock() - 7 * H });
    assert.deepEqual([far.status, far.data.fields], [400, { at: 'out of range' }]);
    const odd = await call('/day/start', 'POST', { source: 'sensor' });
    assert.deepEqual([odd.status, odd.data.fields], [400, { source: 'invalid' }]);
  });

  test('starting the day needs a sign-in', async () => {
    assert.equal((await own.api('/day/start', { method: 'POST', auth: false, body: {} })).status, 401);
  });
});

describe('start my day before the day is shaped', () => {
  let own;
  let dataDir;
  before(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-start-'));
    own = await startServer({ ...pinnedClock(clock), APP_PASSWORD: PASSWORD }, { dataDir });
    await clearSeed(own);
    await own.api('/settings', { method: 'PUT', body: { workHours: every('00:00', '24:00'), personalHours: every('00:00', '24:00') } });
  });
  after(async () => {
    await own?.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('with day shape off the start is recorded and no block moves; a pin survives either way', async () => {
    const { data } = await own.api('/tasks', { method: 'POST', body: { title: 'Report', duration_minutes: 120 } });
    const [first] = data.schedule.blocks.filter((b) => b.task_id === data.task.id);
    await own.api(`/blocks/${first.id}`, { method: 'PATCH', body: { locked: true } });
    const { data: before } = await own.api('/schedule');
    const res = await own.api('/day/start', { method: 'POST', body: { source: 'button', at: clock() - 60 * 1000 } });
    assert.equal(res.status, 200);
    assert.equal(res.data.already_started, false);
    assert.equal(typeof res.data.day.started_at, 'number');
    assert.deepEqual(res.data.schedule.blocks, before.blocks);
    assert.equal(res.data.schedule.planId, before.planId);
  });
});

describe('extra hours for one date', () => {
  const H = 60 * 60 * 1000;
  /** The local midnight of `day` (UTC here). */
  const midnight = (day) => Date.parse(`${day}T00:00:00Z`);

  test('two more hours on a date let its overflow in, and taking them away gives the work back to later days', async () => {
    const [today] = await days(1);
    const day = plus(today.day, 2);
    const at = (h) => midnight(day) + h * H;
    const { data: created } = await post('/tasks', { title: 'Late filing', duration_minutes: 60, earliest_start_ts: at(20), deadline_ts: at(22), deadline_kind: 'hard' });
    const id = created.task.id;
    assert.ok(created.schedule.issues.some((i) => i.task_id === id), 'nothing fits before its date');
    const added = await post(`/day/${day}/windows`, { start_minute: 20 * 60, end_minute: 21 * 60 + 30, area: 'work' });
    assert.equal(added.status, 201);
    const [extra] = added.data.day.extra_windows;
    assert.deepEqual({ ...extra, id: undefined }, { id: undefined, start_minute: 1200, end_minute: 1290, area: 'work', discretionary: false, source: 'option' });
    assert.ok(added.data.day.windows.some((w) => w.area === 'work' && w.end_ts === at(21.5)), 'the day\'s windows hold it');
    assert.deepEqual(blocksOf(added.data.schedule, id).map((b) => [b.start_ts, b.end_ts]), [[at(20), at(21)]]);
    assert.equal(added.data.schedule.issues.some((i) => i.task_id === id), false, 'the deadline is met');
    assert.deepEqual((await get(`/day?day=${day}`)).data.days[0].extra_windows.map((w) => w.id), [extra.id]);

    const removed = await del(`/day/${day}/windows/${extra.id}`);
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.data.day.extra_windows, []);
    const back = blocksOf(removed.data.schedule, id);
    assert.ok(back.length && back.every((b) => b.start_ts >= at(22)), 'later days');
    assert.ok(removed.data.schedule.issues.some((i) => i.task_id === id));
    assert.equal((await del(`/day/${day}/windows/${extra.id}`)).status, 404);
    await del(`/tasks/${id}`);
  });

  test('extra hours at night are still night', async () => {
    const [today] = await days(1);
    const day = plus(today.day, 3);
    const at = (h) => midnight(day) + h * H;
    const { data: created } = await post('/tasks', { title: 'Night owl', duration_minutes: 60, earliest_start_ts: at(22), deadline_ts: at(24), deadline_kind: 'hard' });
    const added = await post(`/day/${day}/windows`, { start_minute: 22 * 60, end_minute: 24 * 60, area: 'work' });
    assert.equal(added.status, 201);
    const night = added.data.day.busy.find((b) => b.type === 'sleep');
    assert.ok(night, 'the night is busy time');
    for (const b of blocksOf(added.data.schedule, created.task.id)) assert.ok(!overlaps(b, night), 'no block at night');
    await del(`/day/${day}/windows/${added.data.day.extra_windows[0].id}`);
    await del(`/tasks/${created.task.id}`);
  });

  test('a date in the past is refused, and so is a malformed or a fifth window', async () => {
    const [today] = await days(1);
    // Late in the evening, after the work hours of this suite (08:00–20:00).
    const window = { start_minute: 1320, end_minute: 1380, area: 'personal' };
    const cases = [
      [plus(today.day, -1), window, { day: 'out of range' }],
      [plus(today.day, 61), window, { day: 'out of range' }],
      ['2030-13-01', window, { day: 'invalid' }],
      [plus(today.day, 5), { ...window, area: 'play' }, { area: 'not allowed' }],
      [plus(today.day, 5), { ...window, end_minute: 600 }, { end_minute: 'not after start_minute' }],
    ];
    for (const [day, body, fields] of cases) {
      const { status, data } = await post(`/day/${day}/windows`, body);
      assert.deepEqual([status, data.code, data.fields], [400, 'invalid_request', fields], `${day} ${JSON.stringify(body)}`);
    }
    const day = plus(today.day, 6);
    const ids = [];
    for (let i = 0; i < 4; i++) ids.push((await post(`/day/${day}/windows`, { ...window, start_minute: 1200 + i * 60, end_minute: 1230 + i * 60, source: 'manual' })).data.day.extra_windows.at(-1).id);
    assert.deepEqual((await post(`/day/${day}/windows`, { ...window, start_minute: 1410, end_minute: 1440 })).data.fields, { day: 'too many' });
    // Off the quarter hours, past midnight, more than three hours from an option.
    for (const [body, fields] of [
      [{ ...window, start_minute: 1325 }, { start_minute: 'off step' }], [{ ...window, end_minute: 1500 }, { end_minute: 'out of range' }],
      [{ ...window, start_minute: 1200, end_minute: 1440 }, { end_minute: 'too long' }],
    ]) assert.deepEqual((await post(`/day/${plus(today.day, 5)}/windows`, body)).data.fields, fields, JSON.stringify(body));
    // Personal time inside work hours (08:00–20:00 here) is refused: the planner never offers it either.
    const inside = await post(`/day/${plus(today.day, 5)}/windows`, { start_minute: 600, end_minute: 660, area: 'personal' });
    assert.deepEqual([inside.status, inside.data.fields], [400, { area: 'inside work hours' }]);
    assert.deepEqual((await post(`/day/${day}/windows`, { ...window, start_minute: 1200, end_minute: 1215 })).data.fields, { start_minute: 'overlaps personal hours' }, 'time its area has');
    // The same window again: 200 with the one there, nothing more.
    const again = await post(`/day/${day}/windows`, { ...window, start_minute: 1200, end_minute: 1230, source: 'manual' });
    assert.deepEqual([again.status, again.data.day.extra_windows.length, again.data.day.extra_windows[0].id], [200, 4, ids[0]]);
    for (const id of ids) assert.equal((await del(`/day/${day}/windows/${id}`)).status, 200);
  });
});

describe('a tired day (Phase 10 Task 5)', () => {
  const look = (sql) => {
    const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  };
  const plans = () => JSON.stringify([look('SELECT id FROM plans ORDER BY rowid'), look('SELECT * FROM schedule_blocks ORDER BY id')]);
  const lines = () => look("SELECT * FROM journal WHERE kind = 'action' ORDER BY rowid");

  test('low and normal: the shapes, one act each, the same level again writing nothing, each taken back whole; no plan stored (UP6, UP8)', async () => {
    await post('/tasks', { title: 'Something planned', duration_minutes: 60 });
    const planned = plans();
    const low = await post('/day/energy', { level: 'low' });
    assert.equal(low.status, 200);
    assert.deepEqual(Object.keys(low.data).sort(), ['energy', 'journal']);
    assert.deepEqual(Object.keys(low.data.energy).sort(), ['low', 'since', 'until']);
    assert.equal(low.data.energy.low, true);
    assert.ok(low.data.energy.until > low.data.energy.since);
    assert.deepEqual([low.data.journal.summary, lines().at(-1).verb, lines().at(-1).actor], ['Taking it easy today', 'energy.set', 'user']);
    const count = lines().length;
    const again = await post('/day/energy', { level: 'low' });
    assert.deepEqual([again.status, again.data.journal, again.data.energy.since], [200, null, low.data.energy.since]);
    assert.equal(lines().length, count);
    const undone = await post(`/journal/${low.data.journal.id}/undo`, {});
    assert.equal(undone.status, 200);
    assert.deepEqual(look('SELECT * FROM day_energy'), []);
    assert.equal((await post(`/journal/${low.data.journal.id}/undo`, {})).status, 409, 'a second undo is refused');
    await post('/day/energy', { level: 'low' });
    const normal = await post('/day/energy', { level: 'normal' });
    assert.deepEqual([normal.data.energy, normal.data.journal.summary], [{ low: false, since: null, until: null }, 'Back to normal']);
    assert.deepEqual(look('SELECT * FROM day_energy'), []);
    assert.equal(plans(), planned, 'no plan stored by any of it');
  });

  test('a level that is not low or normal is refused and writes nothing; no token reaches it', async () => {
    const count = lines().length;
    for (const body of [{}, { level: 'high' }, { level: 1 }, { level: 'LOW' }]) {
      const r = await post('/day/energy', body);
      assert.deepEqual([r.status, r.data.code, r.data.fields], [400, 'invalid_request', { level: 'invalid' }], JSON.stringify(body));
    }
    for (const scopes of [['say'], ['capture'], ['read'], ['notify'], ['say', 'capture', 'read', 'notify']]) {
      const { data } = await post('/tokens', { name: `Energy ${scopes.join(' ')}`, scopes });
      const r = await server.api('/day/energy', { method: 'POST', body: { level: 'low' }, auth: false, headers: { Authorization: `Bearer ${data.token}` } });
      assert.equal(r.status, 403, scopes.join(' '));
    }
    assert.deepEqual(lines().slice(count).filter((l) => l.verb === 'energy.set'), [], 'only the tokens made are new lines');
    assert.deepEqual(look('SELECT * FROM day_energy'), []);
  });
});
