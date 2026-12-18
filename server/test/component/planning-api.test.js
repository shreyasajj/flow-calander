// Component: the planning API (tasks, events, projects, settings, published
// feed) on a real server with an empty database and no external services.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed } from '../support/server.js';
import { pinnedClock, runningFrom } from '../support/clock.js';

/** A Monday, 9 AM UTC: the server runs on from here (pinnedClock), and the fixtures' dates are read from the same clock. */
const NOW = Date.UTC(2030, 2, 4, 9);
/** The test's reading of the pinned server's clock (set where the server is started). */
let clock = runningFrom(NOW);

const H = 60 * 60 * 1000;
let server;

before(async () => {
  clock = runningFrom(NOW);
  server = await startServer(pinnedClock(NOW));
  await clearSeed(server);
});
after(() => server?.stop());

const post = (p, body) => server.api(p, { method: 'POST', body });
const patch = (p, body) => server.api(p, { method: 'PATCH', body });
const del = (p) => server.api(p, { method: 'DELETE' });
const count = async (p) => (await server.api(p)).data.length;

describe('happy paths', () => {
  test('creating a task fills in defaults and plans it', async () => {
    const { status, data } = await post('/tasks', { title: '  Plan sprint  ', duration_minutes: 60, min_chunk_minutes: 90 });
    assert.equal(status, 200);
    assert.equal(data.task.title, 'Plan sprint');
    assert.equal(data.task.priority, 'medium');
    assert.equal(data.task.status, 'todo');
    assert.equal(data.task.category, 'work');
    assert.equal(data.task.min_chunk_minutes, 60, 'chunk size is capped at the duration');
    const minutes = data.schedule.blocks.filter((b) => b.task_id === data.task.id).reduce((s, b) => s + (b.end_ts - b.start_ts), 0) / 60000;
    assert.equal(minutes, 60);
    await del(`/tasks/${data.task.id}`);
  });

  test('editing a task keeps unspecified fields and replans', async () => {
    const { data: created } = await post('/tasks', { title: 'Draft', priority: 'low', duration_minutes: 30 });
    const { status, data } = await patch(`/tasks/${created.task.id}`, { title: 'Draft v2', duration_minutes: 45 });
    assert.equal(status, 200);
    assert.equal(data.task.title, 'Draft v2');
    assert.equal(data.task.priority, 'low');
    const planned = data.schedule.blocks.filter((b) => b.task_id === created.task.id).reduce((s, b) => s + (b.end_ts - b.start_ts), 0);
    assert.equal(planned, 45 * 60 * 1000);
    await del(`/tasks/${created.task.id}`);
  });

  test('completing and reopening a task sets and clears completed_at', async () => {
    const { data: created } = await post('/tasks', { title: 'Toggle me' });
    const done = (await patch(`/tasks/${created.task.id}`, { status: 'done' })).data;
    assert.ok(done.task.completed_at > 0);
    assert.equal(done.schedule.blocks.some((b) => b.task_id === created.task.id), false);
    const reopened = (await patch(`/tasks/${created.task.id}`, { status: 'todo' })).data;
    assert.equal(reopened.task.completed_at, null);
    assert.ok(reopened.schedule.blocks.some((b) => b.task_id === created.task.id));
    await del(`/tasks/${created.task.id}`);
  });

  test('deleting a task removes it and its blocks', async () => {
    const { data: created } = await post('/tasks', { title: 'Delete me' });
    const { status, data } = await del(`/tasks/${created.task.id}`);
    assert.equal(status, 200);
    assert.equal(data.schedule.blocks.some((b) => b.task_id === created.task.id), false);
    assert.equal((await server.api('/tasks')).data.some((t) => t.id === created.task.id), false);
  });

  test('events can be created, moved and deleted', async () => {
    const start = clock() + 24 * H;
    const { status, data } = await post('/events', { title: ' Dentist ', start_ts: start, end_ts: start + H });
    assert.equal(status, 200);
    assert.equal(data.event.title, 'Dentist');
    assert.equal(data.event.color, '#0984e3');
    const moved = await patch(`/events/${data.event.id}`, { start_ts: start + 2 * H, end_ts: start + 3 * H });
    assert.equal(moved.data.event.start_ts, start + 2 * H);
    assert.equal(moved.data.event.title, 'Dentist');
    await del(`/events/${data.event.id}`);
    assert.equal(await count('/events'), 0);
  });

  test('projects can be created, renamed and deleted; tasks are unassigned, not deleted', async () => {
    const { data: project } = await post('/projects', { name: 'Launch' });
    assert.equal(project.color, '#6c5ce7');
    const { data: created } = await post('/tasks', { title: 'In project', project_id: project.id });
    assert.equal((await patch(`/projects/${project.id}`, { name: 'Launch v2' })).data.name, 'Launch v2');
    await del(`/projects/${project.id}`);
    const task = (await server.api('/tasks')).data.find((t) => t.id === created.task.id);
    assert.equal(task.project_id, null);
    await del(`/tasks/${created.task.id}`);
  });

  test('saving a task with a new project creates both', async () => {
    const { status, data } = await post('/tasks', { title: 'Book venue', project_id: null, new_project: '  Offsite  ' });
    assert.equal(status, 200);
    const projects = (await server.api('/projects')).data.filter((p) => p.name === 'Offsite');
    assert.equal(projects.length, 1);
    assert.equal(data.task.project_id, projects[0].id);
    assert.ok(data.schedule.blocks.some((b) => b.task_id === data.task.id), 'the task is planned');
    await del(`/tasks/${data.task.id}`);
    await del(`/projects/${projects[0].id}`);
  });

  test('saving a second task with the same new project reuses it', async () => {
    const first = (await post('/tasks', { title: 'Draft agenda', new_project: 'Retreat' })).data.task;
    const second = (await post('/tasks', { title: 'Invite team', new_project: 'retreat' })).data.task;
    const projects = (await server.api('/projects')).data.filter((p) => p.name.toLowerCase() === 'retreat');
    assert.equal(projects.length, 1);
    assert.equal(first.project_id, projects[0].id);
    assert.equal(second.project_id, projects[0].id);
    for (const t of [first, second]) await del(`/tasks/${t.id}`);
    await del(`/projects/${projects[0].id}`);
  });

  test('a new project name that differs only in the case of a non-ASCII letter reuses the project', async () => {
    const first = (await post('/tasks', { title: 'Plan the move', new_project: 'Équipe Öst' })).data.task;
    const second = (await post('/tasks', { title: 'Book the van', new_project: 'équipe öst' })).data.task;
    const projects = (await server.api('/projects')).data.filter((p) => p.name.toLowerCase() === 'équipe öst');
    assert.equal(projects.length, 1);
    assert.equal(second.project_id, first.project_id);
    for (const t of [first, second]) await del(`/tasks/${t.id}`);
    await del(`/projects/${projects[0].id}`);
  });

  test('a project id wins over a new project name', async () => {
    const { data: project } = await post('/projects', { name: 'Existing' });
    const { data } = await post('/tasks', { title: 'Keep it here', project_id: project.id, new_project: 'Ignored' });
    assert.equal(data.task.project_id, project.id);
    assert.equal((await server.api('/projects')).data.some((p) => p.name === 'Ignored'), false);
    await del(`/tasks/${data.task.id}`);
    await del(`/projects/${project.id}`);
  });

  test('settings changes are saved, merged per day and replan the schedule', async () => {
    const { status, data } = await server.api('/settings', { method: 'PUT', body: { horizonDays: 7, workHours: { mon: { enabled: false, start: '09:00', end: '17:00' } } } });
    assert.equal(status, 200);
    assert.equal(data.settings.horizonDays, 7);
    assert.equal(data.settings.workHours.mon.enabled, false);
    assert.equal(data.settings.workHours.tue.enabled, true, 'other days untouched');
    assert.ok(data.schedule);
    const saved = (await server.api('/settings')).data;
    assert.equal(saved.horizonDays, 7);
    await server.api('/settings', { method: 'PUT', body: { horizonDays: 14, workHours: { mon: { enabled: true, start: '09:00', end: '17:00' } } } });
  });

  test("hours sent for one weekday leave the others' windows alone", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-hours-'));
    const own = await startServer(pinnedClock(clock()), { dataDir });
    try {
      const windows = () => {
        const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
        try {
          return db.prepare('SELECT * FROM availability_windows ORDER BY id').all();
        } finally {
          db.close();
        }
      };
      const before = windows();
      const { status } = await own.api('/settings', { method: 'PUT', body: { workHours: { thu: { enabled: true, start: '07:30', end: '15:00' } } } });
      assert.equal(status, 200);
      const after = windows();
      const thursdayWork = (w) => w.area === 'work' && w.weekday === 4;
      assert.deepEqual(after.filter((w) => !thursdayWork(w)), before.filter((w) => !thursdayWork(w)));
      assert.deepEqual(after.filter(thursdayWork).map((w) => [w.start_minute, w.end_minute, w.discretionary]), [[450, 900, 0]]);
      assert.deepEqual((await own.api('/settings')).data.workHours.thu, { enabled: true, start: '07:30', end: '15:00' });
    } finally {
      await own.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('capture settings have a default and can be changed', async () => {
    assert.equal((await server.api('/settings')).data.capture.autoCreateTasks, true);
    const { data } = await server.api('/settings', { method: 'PUT', body: { capture: { autoCreateTasks: false } } });
    assert.equal(data.settings.capture.autoCreateTasks, false);
    assert.equal((await server.api('/settings')).data.capture.autoCreateTasks, false);
    await server.api('/settings', { method: 'PUT', body: { horizonDays: 10 } });
    assert.equal((await server.api('/settings')).data.capture.autoCreateTasks, false, 'other changes keep it');
    await server.api('/settings', { method: 'PUT', body: { horizonDays: 14, capture: { autoCreateTasks: true } } });
    assert.equal((await server.api('/settings')).data.capture.autoCreateTasks, true);
  });

  test('the published feed is readable with its token, and a rotated token works', async () => {
    const { data: info } = await server.api('/feed-info');
    const res = await fetch(`${server.url}/api/feed/${info.token}.ics`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /^BEGIN:VCALENDAR/);
    const { data: rotated } = await post('/feed-info/rotate');
    assert.equal((await fetch(`${server.url}/api/feed/${rotated.token}`)).status, 200, '.ics suffix is optional');
  });

  test('notifications can be marked read and cleared', async () => {
    assert.equal((await post('/notifications/read')).status, 200);
    assert.equal((await del('/notifications')).status, 200);
    assert.deepEqual((await server.api('/notifications')).data, []);
  });
});

describe('unhappy paths', () => {
  test('invalid tasks are 400s with a reason, and nothing is saved', async () => {
    const before = await count('/tasks');
    const cases = [
      [{}, 'Title is required'],
      [{ title: '   ' }, 'Title is required'],
      [{ title: 'x', priority: 'urgent!!' }, 'Invalid priority'],
      [{ title: 'x', status: 'blocked' }, 'Invalid status'],
      [{ title: 'x', category: 'hobby' }, 'Invalid category'],
    ];
    for (const [body, error] of cases) {
      const res = await post('/tasks', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.data.error, error);
    }
    assert.equal(await count('/tasks'), before);
  });

  test('a task that fails validation leaves no project behind', async () => {
    const res = await post('/tasks', { title: 'Bad', priority: 'urgent!!', new_project: 'Ghost project' });
    assert.equal(res.status, 400);
    assert.equal(res.data.error, 'Invalid priority');
    assert.equal((await server.api('/projects')).data.some((p) => p.name === 'Ghost project'), false);
  });

  test('a new project name that is not text is refused', async () => {
    const before = await count('/tasks');
    for (const new_project of [42, ['a'], { name: 'x' }, true]) {
      const res = await post('/tasks', { title: 'Odd', new_project });
      assert.equal(res.status, 400, JSON.stringify(new_project));
      assert.equal(res.data.error, 'Invalid project name');
    }
    assert.equal(await count('/tasks'), before);
  });

  test('a too-short duration is raised to the 15-minute minimum', async () => {
    const { data } = await post('/tasks', { title: 'Tiny', duration_minutes: 1, min_chunk_minutes: 0 });
    assert.equal(data.task.duration_minutes, 15);
    assert.equal(data.task.min_chunk_minutes, 15);
    await del(`/tasks/${data.task.id}`);
  });

  test('an invalid edit is refused and leaves the task unchanged', async () => {
    const { data: created } = await post('/tasks', { title: 'Stable', priority: 'high' });
    const res = await patch(`/tasks/${created.task.id}`, { priority: 'whenever', title: 'Changed' });
    assert.equal(res.status, 400);
    const task = (await server.api('/tasks')).data.find((t) => t.id === created.task.id);
    assert.equal(task.title, 'Stable');
    assert.equal(task.priority, 'high');
    await del(`/tasks/${created.task.id}`);
  });

  test('editing things that do not exist is 404', async () => {
    assert.equal((await patch('/tasks/nope', { title: 'y' })).status, 404);
    assert.equal((await patch('/events/nope', { title: 'y' })).status, 404);
    assert.equal((await patch('/projects/nope', { name: 'y' })).status, 404);
  });

  test('deleting things that do not exist is harmless', async () => {
    assert.equal((await del('/tasks/nope')).status, 200);
    assert.equal((await del('/events/nope')).status, 200);
    assert.equal((await del('/projects/nope')).status, 200);
  });

  test('invalid events are 400s', async () => {
    const t = clock() + 24 * H;
    for (const body of [
      { start_ts: t, end_ts: t + H },
      { title: 'x', start_ts: t + H, end_ts: t },
      { title: 'x', start_ts: t, end_ts: t },
      { title: 'x', start_ts: 'tomorrow', end_ts: t },
      { title: 'x' },
    ]) {
      assert.equal((await post('/events', body)).status, 400, JSON.stringify(body));
    }
    assert.equal(await count('/events'), 0);
    const { data } = await post('/events', { title: 'ok', start_ts: t, end_ts: t + H });
    assert.equal((await patch(`/events/${data.event.id}`, { end_ts: t - H })).status, 400, 'cannot move the end before the start');
    await del(`/events/${data.event.id}`);
  });

  test('a project needs a name', async () => {
    assert.equal((await post('/projects', { name: ' ' })).status, 400);
    assert.equal((await post('/projects', {})).status, 400);
  });

  test('an out-of-range planning horizon is clamped to 1–60 days', async () => {
    assert.equal((await server.api('/settings', { method: 'PUT', body: { horizonDays: 999 } })).data.settings.horizonDays, 60);
    assert.equal((await server.api('/settings', { method: 'PUT', body: { horizonDays: -5 } })).data.settings.horizonDays, 1);
    await server.api('/settings', { method: 'PUT', body: { horizonDays: 14 } });
  });

  test('a setting Flow does not know is refused and nothing is saved', async () => {
    const before = (await server.api('/settings')).data;
    const revision = (await server.api('/revision')).data.revision;
    const { status, data } = await server.api('/settings', { method: 'PUT', body: { horizonDays: 9, theme: 'dark' } });
    assert.equal(status, 400);
    assert.deepEqual(data, { error: 'Unknown setting: theme', code: 'invalid_request', fields: { theme: 'unknown' } });
    assert.deepEqual((await server.api('/settings')).data, before, 'not even the horizon sent with it');
    assert.equal((await server.api('/revision')).data.revision, revision);
  });

  test('a day saved without its times is refused, and the plan still replans', async () => {
    const { status, data } = await server.api('/settings', { method: 'PUT', body: { workHours: { mon: { enabled: true } } } });
    assert.equal(status, 400);
    assert.deepEqual(data.fields, { 'workHours.mon.start': 'required', 'workHours.mon.end': 'required' });
    assert.equal(data.code, 'invalid_request');
    const { status: created, data: task } = await post('/tasks', { title: 'Still planned', duration_minutes: 30 });
    assert.equal(created, 200);
    assert.equal(task.schedule.blocks.filter((b) => b.task_id === task.task.id).length, 1);
    await del(`/tasks/${task.task.id}`);
  });

  test('the feed is 404 for a wrong token and for the old token after rotating', async () => {
    assert.equal((await fetch(`${server.url}/api/feed/guess.ics`)).status, 404);
    const { data: before } = await server.api('/feed-info');
    await post('/feed-info/rotate');
    assert.equal((await fetch(`${server.url}/api/feed/${before.token}.ics`)).status, 404);
  });

  test('malformed JSON is a 400 and the server keeps running', async () => {
    const res = await fetch(`${server.url}/api/tasks`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"title":' });
    assert.equal(res.status, 400);
    assert.equal((await server.api('/health')).status, 200);
  });
});

describe('partial updates and empty requests', () => {
  const bare = (method, p) => fetch(`${server.url}/api${p}`, { method }).then(async (r) => ({ status: r.status, data: await r.json() }));

  test('requests without a body are refused, or change nothing', async () => {
    assert.deepEqual(await bare('POST', '/tasks'), { status: 400, data: { error: 'Title is required' } });
    assert.equal((await bare('POST', '/projects')).status, 400);
    assert.equal((await bare('POST', '/events')).status, 400);
    assert.equal((await bare('POST', '/sources')).status, 400);
    assert.equal((await bare('POST', '/buddies')).status, 400);
    const { data: created } = await post('/tasks', { title: 'Unchanged' });
    const patched = await bare('PATCH', `/tasks/${created.task.id}`);
    assert.deepEqual([patched.status, patched.data.task.title], [200, 'Unchanged']);
    const before = (await server.api('/settings')).data.horizonDays;
    assert.equal((await bare('PUT', '/settings')).data.settings.horizonDays, before);
    await del(`/tasks/${created.task.id}`);
  });

  test('an event can be renamed without moving it', async () => {
    const start = clock() + 24 * H;
    const { data } = await post('/events', { title: 'Dentist', start_ts: start, end_ts: start + H });
    const { data: renamed } = await patch(`/events/${data.event.id}`, { title: '  Orthodontist ' });
    assert.deepEqual([renamed.event.title, renamed.event.start_ts], ['Orthodontist', start]);
    await del(`/events/${data.event.id}`);
  });

  test('a project can be recoloured without renaming it', async () => {
    const { data: project } = await post('/projects', { name: 'Garden' });
    const { data } = await patch(`/projects/${project.id}`, { color: '#00b894' });
    assert.deepEqual([data.name, data.color], ['Garden', '#00b894']);
    await del(`/projects/${project.id}`);
  });

  test('an event keeps its title and end when only its start moves', async () => {
    const start = clock() + 24 * H;
    const { data } = await post('/events', { title: 'Haircut', start_ts: start, end_ts: start + H });
    const { data: moved } = await patch(`/events/${data.event.id}`, { start_ts: start - H });
    assert.deepEqual([moved.event.title, moved.event.start_ts, moved.event.end_ts], ['Haircut', start - H, start + H]);
    await del(`/events/${data.event.id}`);
  });

  test('the published feed lists planned blocks and your events', async () => {
    const start = clock() + 24 * H;
    const { data: task } = await post('/tasks', { title: 'Write essay', duration_minutes: 30 });
    const { data: event } = await post('/events', { title: 'Piano; lesson', start_ts: start, end_ts: start + H });
    const { data: info } = await server.api('/feed-info');
    const feed = await (await fetch(`${server.url}/api/feed/${info.token}.ics`)).text();
    assert.match(feed, /SUMMARY:Write essay · Flow\r\n/);
    assert.ok(feed.includes(String.raw`SUMMARY:Piano\; lesson` + '\r\n'), 'the title is escaped for iCalendar');
    assert.match(feed, new RegExp(`UID:flow-event-${event.event.id}`));
    await del(`/tasks/${task.task.id}`);
    await del(`/events/${event.event.id}`);
  });
});

describe('the published feed', () => {
  test('planned blocks keep their feed UID when they move', async () => {
    // One block whatever the hour: never split where the working day ends.
    const { data } = await post('/tasks', { title: 'Feed me', duration_minutes: 60, min_chunk_minutes: 60 });
    const [block] = data.schedule.blocks.filter((b) => b.task_id === data.task.id);
    const { data: info } = await server.api('/feed-info');
    const read = async () => (await (await fetch(`${server.url}/api/feed/${info.token}.ics`)).text()).split('BEGIN:VEVENT').find((v) => v.includes('SUMMARY:Feed me'));
    const before = await read();
    assert.match(before, new RegExp(`UID:flow-${data.task.id}-0\r\n`));
    const { data: moved } = await post('/events', { title: 'In the way', start_ts: block.start_ts, end_ts: block.end_ts });
    const after = moved.schedule.blocks.find((b) => b.id === block.id);
    assert.notEqual(after.start_ts, block.start_ts);
    const now = await read();
    assert.match(now, new RegExp(`UID:flow-${data.task.id}-0\r\n`), 'the same UID');
    assert.notEqual(now.match(/DTSTART:\S+/)[0], before.match(/DTSTART:\S+/)[0], 'at the new time');
    await del(`/tasks/${data.task.id}`);
    await del(`/events/${moved.event.id}`);
  });
});

describe('planning fields', () => {
  const minutesOf = (schedule, id) => schedule.blocks.filter((b) => b.task_id === id).reduce((s, b) => s + (b.end_ts - b.start_ts), 0) / 60000;

  test('a task can be marked as having to be done by its deadline', async () => {
    const deadline = clock() + 5 * 24 * H;
    const { status, data } = await post('/tasks', { title: 'Tax return', deadline_ts: deadline, deadline_kind: 'hard', commitment: 'external' });
    assert.equal(status, 200);
    assert.equal(data.task.deadline_kind, 'hard');
    assert.equal(data.task.commitment, 'external');
    assert.equal(data.task.done_minutes, 0);
    assert.equal(data.task.earliest_start_ts, null);
    assert.equal((await server.api('/tasks')).data.find((t) => t.id === data.task.id).deadline_kind, 'hard', 'stored');
    const cleared = await patch(`/tasks/${data.task.id}`, { deadline_ts: null });
    assert.equal(cleared.data.task.deadline_kind, 'soft', 'no deadline, nothing to be hard about');
    await del(`/tasks/${data.task.id}`);
  });

  test("an older client's edit keeps the hard deadline", async () => {
    const deadline = clock() + 5 * 24 * H;
    const { data } = await post('/tasks', { title: 'Visa form', deadline_ts: deadline, deadline_kind: 'hard', done_minutes: 15, earliest_start_ts: clock() + H, commitment: 'external' });
    // Exactly what the task form sent before this phase.
    const res = await patch(`/tasks/${data.task.id}`, {
      title: 'Visa form (signed)', description: 'bring photos', project_id: null, priority: 'high', duration_minutes: 60,
      min_chunk_minutes: 30, deadline_ts: deadline, status: 'todo', category: 'work',
    });
    assert.equal(res.status, 200);
    const stored = (await server.api('/tasks')).data.find((t) => t.id === data.task.id);
    for (const task of [res.data.task, stored]) {
      assert.equal(task.deadline_kind, 'hard');
      assert.equal(task.done_minutes, 15);
      assert.equal(task.earliest_start_ts, data.task.earliest_start_ts);
      assert.equal(task.commitment, 'external');
    }
    await del(`/tasks/${data.task.id}`);
  });

  test('invalid planning fields are 400s and nothing is saved', async () => {
    const before = await count('/tasks');
    const cases = [
      [{ title: 'x', deadline_kind: 'firm' }, 'Invalid deadline kind'],
      [{ title: 'x', earliest_start_ts: 'monday' }, 'Invalid earliest start'],
      [{ title: 'x', commitment: 'clear' }, 'Invalid commitment'],
      [{ title: 'x', done_minutes: -15 }, 'Invalid done minutes'],
    ];
    for (const [body, error] of cases) {
      const res = await post('/tasks', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.data.error, error);
    }
    assert.equal(await count('/tasks'), before);
    const { data } = await post('/tasks', { title: 'Untouched' });
    for (const [body, error] of cases) {
      const res = await patch(`/tasks/${data.task.id}`, body);
      assert.equal(res.status, 400);
      assert.equal(res.data.error, error);
    }
    const stored = (await server.api('/tasks')).data.find((t) => t.id === data.task.id);
    assert.deepEqual([stored.title, stored.deadline_kind, stored.commitment, stored.done_minutes, stored.earliest_start_ts], ['Untouched', 'soft', 'self', 0, null]);
    await del(`/tasks/${data.task.id}`);
  });

  test("a task's kind of activity and travel minutes are saved and returned", async () => {
    const { status, data } = await post('/tasks', { title: 'Gym', context: 'exercise', travel_before_minutes: 20, travel_after_minutes: 15 });
    assert.equal(status, 200);
    assert.deepEqual([data.task.context, data.task.travel_before_minutes, data.task.travel_after_minutes], ['exercise', 20, 15]);
    const stored = (await server.api('/tasks')).data.find((t) => t.id === data.task.id);
    assert.deepEqual([stored.context, stored.travel_before_minutes, stored.travel_after_minutes], ['exercise', 20, 15]);
    const cleared = await patch(`/tasks/${data.task.id}`, { context: null });
    assert.equal(cleared.data.task.context, null);
    assert.equal((await server.api('/tasks')).data.find((t) => t.id === data.task.id).context, null);
    await del(`/tasks/${data.task.id}`);
  });

  test("an older client's edit leaves the kind of activity and travel alone", async () => {
    const { data } = await post('/tasks', { title: 'Shopping', context: 'errand', travel_before_minutes: 10 });
    // Exactly what the task form sent before this phase.
    const res = await patch(`/tasks/${data.task.id}`, {
      title: 'Shopping (big)', description: '', project_id: null, priority: 'high', duration_minutes: 60,
      min_chunk_minutes: 30, deadline_ts: null, status: 'todo', category: 'personal',
    });
    assert.equal(res.status, 200);
    const stored = (await server.api('/tasks')).data.find((t) => t.id === data.task.id);
    for (const task of [res.data.task, stored]) assert.deepEqual([task.context, task.travel_before_minutes], ['errand', 10]);
    await del(`/tasks/${data.task.id}`);
  });

  test('an unknown kind of activity is refused and nothing is saved', async () => {
    const before = await count('/tasks');
    const res = await post('/tasks', { title: 'x', context: 'gym' });
    assert.deepEqual([res.status, res.data.error], [400, 'Invalid context']);
    assert.equal(await count('/tasks'), before);
    const { data } = await post('/tasks', { title: 'Kept', context: 'admin' });
    const bad = await patch(`/tasks/${data.task.id}`, { context: 'Admin' });
    assert.deepEqual([bad.status, bad.data.error], [400, 'Invalid context']);
    assert.equal((await server.api('/tasks')).data.find((t) => t.id === data.task.id).context, 'admin');
    await del(`/tasks/${data.task.id}`);
  });

  test('time already done shortens what is planned', async () => {
    const { data } = await post('/tasks', { title: 'Half done', duration_minutes: 120, done_minutes: 60 });
    assert.equal(minutesOf(data.schedule, data.task.id), 60);
    const more = await patch(`/tasks/${data.task.id}`, { done_minutes: 120 });
    assert.equal(minutesOf(more.data.schedule, data.task.id), 0, 'nothing left');
    assert.equal(more.data.schedule.health[data.task.id].atRisk, false);
    await del(`/tasks/${data.task.id}`);
  });

  test('a task is not planned before its earliest start', async () => {
    const earliest = clock() + 3 * 24 * H;
    const { data } = await post('/tasks', { title: 'Later', duration_minutes: 60, earliest_start_ts: earliest });
    const blocks = data.schedule.blocks.filter((b) => b.task_id === data.task.id);
    assert.ok(blocks.length > 0);
    assert.ok(blocks.every((b) => b.start_ts >= earliest), 'every block starts after the earliest start');
    await del(`/tasks/${data.task.id}`);
  });
});

describe('versions', () => {
  const task = async (id) => (await server.api('/tasks')).data.find((t) => t.id === id);

  test("S-15: the second of two devices editing one task is told, and sees the other's change", async () => {
    const { data } = await post('/tasks', { title: 'Shared' });
    assert.equal(data.task.version, 1);
    // Both devices read version 1.
    const a = await patch(`/tasks/${data.task.id}`, { title: 'A', version: 1 });
    assert.equal(a.status, 200);
    assert.equal(a.data.task.version, 2);
    const b = await patch(`/tasks/${data.task.id}`, { title: 'B', version: 1 });
    assert.equal(b.status, 409);
    assert.equal(b.data.code, 'conflict');
    assert.equal(b.data.error, 'This task was changed somewhere else');
    assert.equal(b.data.current.title, 'A');
    assert.equal(b.data.current.version, 2);
    assert.deepEqual(b.data.current, await task(data.task.id), 'current is the row as stored');
    assert.equal((await task(data.task.id)).title, 'A');
    await del(`/tasks/${data.task.id}`);
  });

  test('after reading the current row the second device can save', async () => {
    const { data } = await post('/tasks', { title: 'Shared again' });
    await patch(`/tasks/${data.task.id}`, { title: 'A', version: 1 });
    const retry = await patch(`/tasks/${data.task.id}`, { title: 'B', version: 2 });
    assert.equal(retry.status, 200);
    assert.equal(retry.data.task.version, 3);
    assert.equal((await task(data.task.id)).title, 'B');
    await del(`/tasks/${data.task.id}`);
  });

  test('an edit without a version goes through as before', async () => {
    const { data } = await post('/tasks', { title: 'Old client' });
    await patch(`/tasks/${data.task.id}`, { title: 'Newer', version: 1 });
    for (const body of [{ title: 'From an old app' }, { title: 'From an old app, again', version: null }]) {
      const res = await patch(`/tasks/${data.task.id}`, body);
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.equal(res.data.task.title, body.title);
    }
    assert.equal((await task(data.task.id)).version, 4, 'each still counts as a change');
    await del(`/tasks/${data.task.id}`);
  });

  test('a version of the wrong type is a conflict, not a crash', async () => {
    const { data } = await post('/tasks', { title: 'Typed' });
    for (const version of ['1', 1.5, true, [1], { n: 1 }]) {
      const res = await patch(`/tasks/${data.task.id}`, { title: 'x', version });
      assert.equal(res.status, 409, JSON.stringify(version));
      assert.equal(res.data.code, 'conflict');
    }
    assert.deepEqual([(await task(data.task.id)).title, (await task(data.task.id)).version], ['Typed', 1]);
    await del(`/tasks/${data.task.id}`);
  });

  test('every edit raises the version, a refused one does not', async () => {
    const { data } = await post('/tasks', { title: 'Counting' });
    const t0 = data.task.updated_at;
    assert.ok(t0 > 0);
    const ok = await patch(`/tasks/${data.task.id}`, { priority: 'high' });
    assert.equal(ok.data.task.version, 2);
    assert.ok(ok.data.task.updated_at >= t0);
    assert.equal((await patch(`/tasks/${data.task.id}`, { priority: 'whenever' })).status, 400);
    assert.equal((await patch(`/tasks/${data.task.id}`, { priority: 'whenever', version: 2 })).status, 400);
    assert.equal((await task(data.task.id)).version, 2);
    // A stale version is checked before validation: the client learns it is behind first.
    assert.equal((await patch(`/tasks/${data.task.id}`, { priority: 'whenever', version: 1 })).status, 409);
    await del(`/tasks/${data.task.id}`);
  });

  test('the same for events', async () => {
    const start = clock() + 2 * 24 * H;
    const { data } = await post('/events', { title: 'Lunch', start_ts: start, end_ts: start + H });
    assert.equal(data.event.version, 1);
    const a = await patch(`/events/${data.event.id}`, { title: 'Lunch with Sam', version: 1 });
    assert.equal(a.status, 200);
    assert.equal(a.data.event.version, 2);
    const b = await patch(`/events/${data.event.id}`, { title: 'Lunch alone', version: 1 });
    assert.equal(b.status, 409);
    assert.equal(b.data.code, 'conflict');
    assert.equal(b.data.error, 'This event was changed somewhere else');
    const listed = (await server.api('/events')).data.find((e) => e.id === data.event.id);
    assert.deepEqual(b.data.current, listed, 'as GET /api/events shows it');
    assert.equal(listed.title, 'Lunch with Sam');
    const old = await patch(`/events/${data.event.id}`, { title: 'Lunch, older app' });
    assert.equal(old.status, 200);
    assert.equal(old.data.event.version, 3);
    assert.equal((await patch(`/events/${data.event.id}`, { end_ts: start - H, version: 3 })).status, 400);
    assert.equal((await server.api('/events')).data.find((e) => e.id === data.event.id).version, 3, 'a refused edit does not count');
    await del(`/events/${data.event.id}`);
  });

  test('unassigning a project counts as a change to its tasks', async () => {
    const { data: project } = await post('/projects', { name: 'Closing down' });
    const { data } = await post('/tasks', { title: 'In it', project_id: project.id });
    await del(`/projects/${project.id}`);
    const after = await task(data.task.id);
    assert.equal(after.project_id, null);
    assert.equal(after.version, 2);
    assert.equal((await patch(`/tasks/${data.task.id}`, { title: 'Stale', version: 1 })).status, 409);
    await del(`/tasks/${data.task.id}`);
  });

  test('completing a task from a notification still works', async () => {
    const { data } = await post('/tasks', { title: 'Mark me done' });
    await patch(`/tasks/${data.task.id}`, { priority: 'high' });
    await patch(`/tasks/${data.task.id}`, { priority: 'low' });
    assert.equal((await task(data.task.id)).version, 3);
    // What the app's "Mark done" sends.
    const res = await patch(`/tasks/${data.task.id}`, { status: 'done' });
    assert.equal(res.status, 200);
    assert.equal(res.data.task.status, 'done');
    assert.equal(res.data.task.version, 4);
    await del(`/tasks/${data.task.id}`);
  });

  test('a stale edit of a task that does not exist is still 404', async () => {
    assert.equal((await patch('/tasks/nope', { title: 'x', version: 7 })).status, 404);
    assert.equal((await patch('/events/nope', { title: 'x', version: 7 })).status, 404);
  });
});
