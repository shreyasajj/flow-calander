// Component: day types over HTTP on a real server (TZ=UTC, the real clock): a day type for a date,
// per weekday, custom day types, and what a day looks like. Work hours are 08:00–20:00 every day so
// the outcome does not depend on the day the suite runs.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed, overlaps } from '../support/server.js';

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
  server = await startServer({ APP_PASSWORD: PASSWORD }, { dayShape: true });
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
    for (const [method, p] of [['GET', '/day'], ['GET', '/day-profiles'], ['POST', '/day-profiles'], ['PATCH', '/day-profiles/usual'], ['DELETE', '/day-profiles/x'], ['PUT', '/weekdays'], ['PUT', '/day/2030-01-07/profile']]) {
      const res = await server.api(p, { method, auth: false, body: ['GET', 'DELETE'].includes(method) ? undefined : {} });
      assert.equal(res.status, 401, `${method} ${p}`);
    }
  });
});
