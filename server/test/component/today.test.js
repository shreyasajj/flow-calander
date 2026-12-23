// Component: today and the obligations over HTTP on a real server (TZ=UTC, the real clock). Work
// hours are the whole day, every day, and there is no personal time, so what is said does not
// depend on the hour the suite runs: every moment is fixed work hours.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, movers, whatMoved, settled } from '../support/server.js';
import { pinnedClock, runningFrom } from '../support/clock.js';

/** A Monday, 9 AM UTC: the server runs on from here (pinnedClock), and the fixtures' dates are read from the same clock. */
const NOW = Date.UTC(2030, 2, 4, 9);
/** The test's reading of the pinned server's clock (set where the server is started). */
let clock = runningFrom(NOW);

const PASSWORD = 'today-secret';
const MIN = 60 * 1000;
const GRID = 15 * MIN;
let server;
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end, enabled = true) => Object.fromEntries(WEEK.map((d) => [d, { enabled, start, end }]));

const get = (p) => server.api(p);
const post = (p, body) => server.api(p, { method: 'POST', body });
const del = (p) => server.api(p, { method: 'DELETE' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/**
 * The revision now and what could move it, read together (`read`: the client asking), once nothing
 * else can move it: no capture being sorted and the start-up pass done (E6).
 */
const still = async (read = get) => {
  await settled(server);
  return { rev: (await read('/revision')).data.revision, seen: movers(server) };
};
/** Fails, naming what was written meanwhile, when the revision is not `at.rev` (E6). */
const assertStill = async (at, why, read = get) => {
  const now = (await read('/revision')).data.revision;
  if (now !== at.rev) assert.fail(`${why}: the revision moved ${at.rev} → ${now}; written meanwhile: ${whatMoved(at.seen, movers(server)) || 'nothing seen'}`);
};
/** The tasks and events a test did not make, in words: what an earlier test left behind (E6). */
const leftBehind = async (made) => {
  const tasks = (await get('/tasks')).data.filter((t) => !made.includes(t.id) && t.status !== 'done').map((t) => `task ‘${t.title}’ due ${t.deadline_ts}`);
  const events = (await get('/events')).data.filter((e) => !made.includes(e.id)).map((e) => `event ‘${e.title}’ ${e.start_ts}–${e.end_ts}`);
  return `left by an earlier test: ${[...tasks, ...events].join(', ') || 'nothing'}`;
};

before(async () => {
  // The tick runs once at start-up and not again during the file: its nudge pass wrote between two
  // readings of the revision (a leave nudge for the event of "a value changes …"), and what that test
  // then left behind failed S-29 and S-30 (E6).
  clock = runningFrom(NOW);
  server = await startServer({ APP_PASSWORD: PASSWORD, TICK_MS: String(60 * MIN), ...pinnedClock(NOW) });
  await clearSeed(server);
  assert.equal((await server.api('/settings', { method: 'PUT', body: { workHours: every('00:00', '24:00'), personalHours: every('06:00', '23:00', false) } })).status, 200);
});
after(() => server?.stop());

describe('today', () => {
  test('S-22 over HTTP: work done in fixed hours is not free, the answer is idle and no time is open', async () => {
    const { status, data } = await get('/today');
    assert.equal(status, 200);
    assert.deepEqual([data.freedom.free, data.freedom.context, data.next_action.kind], [false, 'work_hours', 'idle']);
    assert.deepEqual([data.freedom.open_minutes_today, data.freedom.flexible_minutes_today], [0, 0]);
    assert.deepEqual(data.next_action.reason.map((r) => r.term), ['work_hours']);
    assert.equal(data.status, 'confirmed');
    for (const key of ['now', 'day', 'status', 'unknowns', 'current', 'next_action', 'freedom', 'next_transition', 'next_commitment', 'obligations', 'overload', 'firm_until']) {
      assert.ok(key in data, key);
    }
  });

  test('Today says what this server can do (6a, 6b, 7a, 7b, 8a, 8b): take a change back, plan the day again, take time off, focus, speak up, brief, projects, waiting', async () => {
    const { data } = await get('/today');
    assert.deepEqual(data.can, { undo: true, reset: true, take: true, focus: true, nudges: true, brief: true, projects: true, projects_dated: true, waiting: true, loops: true, assistant: true, memory: true, upkeep: true, energy: true, learning: true, week: true, places: true, signals: true, export: true });
  });

  test('the next action says when its task waits (8b): a dated task that waits is recommended and says so', async () => {
    const { data: created } = await post('/tasks', { title: 'Tax return', duration_minutes: 60, deadline_ts: clock() + 26 * 60 * 60 * 1000, deadline_kind: 'hard', priority: 'asap' });
    assert.equal((await get('/today')).data.next_action.waiting, undefined, 'nothing waits: no key');
    const waited = await server.api(`/tasks/${created.task.id}`, { method: 'PATCH', body: { waiting_on: 'the accountant' } });
    assert.equal(waited.status, 200);
    const next = (await get('/today')).data.next_action;
    assert.equal(next.task_id, created.task.id);
    assert.deepEqual(next.waiting, { on: 'the accountant', after: null, since: waited.data.task.waiting_since, follow_up_ts: null, planned: true, circular: false });
    await del(`/tasks/${created.task.id}`);
  });

  test('today says can.nudges and the nudge that is waiting: none yet', async () => {
    const { data } = await get('/today');
    assert.equal(data.can.nudges, true);
    assert.deepEqual(data.coaching, { nudge: null, waiting: 0, quiet_until: null });
  });

  test('what now, before and after a task is added', async () => {
    assert.equal((await get('/today')).data.next_action.kind, 'idle');
    const { data: created } = await post('/tasks', { title: 'Write report', duration_minutes: 60 });
    const after = (await get('/today')).data;
    assert.deepEqual([after.next_action.kind, after.next_action.task_id, after.next_action.title], ['task', created.task.id, 'Write report']);
    await del(`/tasks/${created.task.id}`);
    assert.equal((await get('/today')).data.next_action.kind, 'idle');
  });

  test('the latest start moves when a meeting is put in the way', async () => {
    const now = clock();
    const deadline = Math.ceil(now / GRID) * GRID + 8 * 60 * MIN;
    const { data: created } = await post('/tasks', { title: 'Slides', duration_minutes: 120, deadline_ts: deadline, deadline_kind: 'hard' });
    const id = created.task.id;
    const first = (await get('/obligations')).data.obligations.find((o) => o.id === id);
    assert.equal(first.latest_start, deadline - 120 * MIN);
    assert.equal(first.state, 'protected');
    const { data: meeting } = await post('/events', { title: 'Review', start_ts: deadline - 60 * MIN, end_ts: deadline });
    const second = (await get('/obligations')).data.obligations.find((o) => o.id === id);
    assert.equal(second.latest_start, deadline - 180 * MIN, 'an hour earlier');
    const today = (await get('/today')).data;
    assert.deepEqual(today.obligations.map((o) => o.id), [id]);
    assert.deepEqual([today.next_commitment.id, today.next_commitment.title], [meeting.event.id, 'Review']);
    await del(`/events/${meeting.event.id}`);
    await del(`/tasks/${id}`);
  });

  test('a value changes after time passes with no client writing anything', async () => {
    // An event starting three seconds from now: once it has begun, it is what is happening, and the
    // answer changes with nothing written in between.
    const start = clock() + 3000;
    const { data } = await post('/events', { title: 'Call', start_ts: start, end_ts: start + 30 * MIN });
    const { id } = data.event;
    try {
      const rev = await still();
      const before = (await get('/today')).data;
      assert.notEqual(before.next_action.kind, 'event');
      await sleep(Math.max(0, start - clock()) + 300);
      const later = (await get('/today')).data;
      assert.deepEqual([later.current?.kind, later.current?.id, later.next_action.kind, later.next_action.event_id], ['event', id, 'event', id]);
      await assertStill(rev, 'nothing was written');
    } finally {
      await del(`/events/${id}`);
    }
  });

  test('free until is not cut by a declined meeting (8a E2): the next thing ahead is not it', async () => {
    const start = Math.ceil((clock() + 30 * MIN) / GRID) * GRID;
    const { data } = await post('/events', { title: 'Declined sync', start_ts: start, end_ts: start + 30 * MIN });
    const { id } = data.event;
    try {
      const before = (await get('/today')).data;
      assert.deepEqual([before.next_transition?.id, before.next_commitment?.id], [id, id], 'accepted, it is what comes next');
      const db = new Database(path.join(server.dataDir, 'flow.db'));
      try {
        db.prepare("UPDATE events SET own_partstat = 'DECLINED' WHERE id = ?").run(id);
      } finally {
        db.close();
      }
      const after = (await get('/today')).data;
      assert.notEqual(after.next_transition?.id, id);
      assert.notEqual(after.next_commitment?.id, id);
      assert.ok(after.freedom.because?.id !== id, 'not what ends the time');
    } finally {
      await del(`/events/${id}`);
    }
  });

  test('asking writes nothing', async () => {
    const { data: created } = await post('/tasks', { title: 'Expenses', duration_minutes: 30, deadline_ts: clock() + 26 * 60 * MIN, deadline_kind: 'soft' });
    const rev = await still();
    const { data: plan } = await get('/schedule');
    for (let i = 0; i < 5; i++) {
      assert.equal((await get('/today')).status, 200);
      assert.equal((await get('/obligations')).status, 200);
    }
    await assertStill(rev, 'nothing was written');
    assert.equal((await get('/schedule')).data.planId, plan.planId);
    await del(`/tasks/${created.task.id}`);
  });

  test('the obligations list every open task with a date, with what is not known', async () => {
    const { data: a } = await post('/tasks', { title: 'Tax', duration_minutes: 60, deadline_ts: clock() + 48 * 60 * MIN, deadline_kind: 'hard' });
    const { status, data } = await get('/obligations');
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(data).sort(), ['now', 'obligations', 'status', 'unknowns']);
    const o = data.obligations.find((x) => x.id === a.task.id);
    // Phase 11: margin_percent, and margin_learned only where a learned row decided the margin.
    assert.deepEqual(Object.keys(o).sort(), ['class', 'deadline_kind', 'deadline_ts', 'id', 'latest_start', 'margin_minutes', 'margin_percent', 'planned_end', 'planned_start', 'recommended_start', 'remaining_minutes', 'short_minutes', 'state', 'title', 'type']);
    assert.deepEqual([o.class, o.deadline_kind, o.remaining_minutes, o.margin_minutes, o.margin_percent], ['commitment', 'hard', 60, 15, 25]);
    await del(`/tasks/${a.task.id}`);
  });

  test('the day in brief and in review: read when asked, writing nothing; another kind is refused (7b)', async () => {
    const { data: created } = await post('/tasks', { title: 'Expenses', duration_minutes: 30, deadline_ts: clock() + 2 * 60 * MIN, deadline_kind: 'hard' });
    const rev = await still();
    for (const kind of ['morning', 'evening']) {
      const { status, data } = await get(`/briefing?kind=${kind}`);
      assert.equal(status, 200, kind);
      if (kind === 'evening') assert.ok(!data.spoken.includes('Anything on your mind?'), 'the page is not asked (8a E3)');
      assert.deepEqual(Object.keys(data).sort(), ['day', 'kind', 'lines', 'spoken', 'status', 'unknowns']);
      assert.equal(data.kind, kind);
      assert.ok(data.spoken.split(/\s+/).length < 60, data.spoken);
      assert.ok(data.lines.every((l) => typeof l.term === 'string'));
    }
    assert.ok((await get('/briefing?kind=morning')).data.lines.some((l) => l.term === 'work_hours'));
    for (const p of ['/briefing', '/briefing?kind=weekly', '/briefing?kind=']) {
      const { status, data } = await get(p);
      assert.equal(status, 400, p);
      assert.deepEqual(data, { error: 'Invalid kind', code: 'invalid_request', fields: { kind: 'invalid' } });
    }
    for (const text of ['brief me', 'how did today go']) {
      const { status, data } = await post('/say', { text });
      assert.equal(status, 200, text);
      assert.equal(data.results[0].topic, text === 'brief me' ? 'brief_morning' : 'brief_evening');
      assert.equal(typeof data.spoken, 'string');
      if (text === 'how did today go') assert.ok(data.spoken.includes('Anything on your mind?'), 'asked aloud the first time');
    }
    await assertStill(rev, 'asking moves no revision');
    // The closing question was said aloud by "how did today go": not again this day, aloud or read (review L7).
    for (let i = 0; i < 2; i++) assert.ok(!(await get('/briefing?kind=evening')).data.spoken.includes('Anything on your mind?'));
    assert.ok(!(await post('/say', { text: 'how did today go' })).data.spoken.includes('Anything on your mind?'));
    await del(`/tasks/${created.task.id}`);
  });

  test('the review read on the page never ends with the question, before or after it was said aloud (8a E3)', async () => {
    const asks = (spoken) => spoken.includes('Anything on your mind?');
    const db = new Database(path.join(server.dataDir, 'flow.db'));
    try {
      db.prepare("DELETE FROM kv WHERE key = 'briefing_asked'").run();
    } finally {
      db.close();
    }
    for (let i = 0; i < 2; i++) assert.equal(asks((await get('/briefing?kind=evening')).data.spoken), false, 'before');
    assert.equal(asks((await post('/say', { text: 'how did today go' })).data.spoken), true, 'said aloud, once that day');
    assert.equal(asks((await get('/briefing?kind=evening')).data.spoken), false, 'after');
    assert.equal(asks((await post('/say', { text: 'how did today go' })).data.spoken), false, 'not aloud a second time');
  });

  test('the routes need a sign-in', async () => {
    for (const p of ['/today', '/obligations', '/freedom/check?minutes=60', '/explain', '/briefing?kind=morning']) {
      assert.equal((await server.api(p, { auth: false })).status, 401, p);
    }
  });
});

describe('could I take this time off?', () => {
  test('"another hour?" is answered without writing anything', async () => {
    const { data: created } = await post('/tasks', { title: 'Expenses', duration_minutes: 60 });
    const { data: login } = await server.api('/auth/login', { method: 'POST', body: { password: PASSWORD }, auth: false });
    const other = (p) => server.api(p, { auth: false, headers: { 'x-auth-token': login.token } });
    const rev = await still(other);
    const { data: plan } = await get('/schedule');
    const { status, data } = await get('/freedom/check?span=after_current&minutes=60');
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(data).sort(), ['caution', 'largest', 'late', 'moved', 'moved_count', 'ok', 'pinned_inside', 'span', 'status', 'unknowns', 'unplanned_minutes', 'verdict']);
    assert.deepEqual([data.ok, data.span.name], [true, 'after_current']);
    assert.ok(['yes', 'yes_but'].includes(data.verdict), data.verdict);
    assert.equal(data.span.to - data.span.from, 60 * MIN);
    assert.equal((await get('/freedom/check?minutes=120')).status, 200);
    await assertStill(rev, 'no client is woken', other);
    const after = (await get('/schedule')).data;
    assert.equal(after.planId, plan.planId);
    assert.deepEqual(after.blocks, plan.blocks);
    await del(`/tasks/${created.task.id}`);
  });

  test('S-29 over HTTP: time off with more obligations than time is a no that names them', async () => {
    const now = clock();
    const deadline = Math.ceil(now / GRID) * GRID + 4 * 60 * MIN;
    const made = [];
    for (const title of ['Report', 'Slides', 'Budget', 'Review']) {
      made.push((await post('/tasks', { title, duration_minutes: 60, deadline_ts: deadline, deadline_kind: 'hard' })).data.task.id);
    }
    const { status, data } = await get('/freedom/check?minutes=120');
    assert.equal(status, 200);
    assert.equal(data.verdict, 'no', await leftBehind(made));
    assert.ok(data.late.length >= 1 && data.late.every((x) => made.includes(x.task_id) && x.deadline_kind === 'hard' && x.deadline_ts === deadline && x.short_minutes > 0), `${JSON.stringify(data.late)}; ${await leftBehind(made)}`);
    assert.ok(data.largest === null || data.largest.minutes < 120);
    for (const id of made) await del(`/tasks/${id}`);
  });

  test('a malformed check names its field', async () => {
    const cases = [
      ['', { minutes: 'invalid' }],
      ['?minutes=10', { minutes: 'out of range' }],
      ['?minutes=50', { minutes: 'off step' }],
      ['?minutes=60&from=1', { from: 'out of range' }],
      ['?span=weekend', { span: 'invalid' }],
    ];
    for (const [query, fields] of cases) {
      const { status, data } = await get(`/freedom/check${query}`);
      assert.deepEqual([status, data.code, data.fields], [400, 'invalid_request', fields], query);
    }
  });
});

describe('why', () => {
  test('S-30: why was this recommended — the answer cites what is stored, and changing the task changes the answer', async () => {
    const deadline = Math.ceil(clock() / GRID) * GRID + 6 * 60 * MIN;
    const { data: created } = await post('/tasks', { title: 'Board pack', duration_minutes: 120, deadline_ts: deadline, deadline_kind: 'hard' });
    const id = created.task.id;
    const why = (await get('/explain')).data;
    const today = (await get('/today')).data;
    assert.deepEqual(why.subject, { kind: 'task', task_id: id, title: 'Board pack' }, await leftBehind([id]));
    assert.deepEqual(why.reasons, today.next_action.reason);
    // Every time it names is stored: the planned start, the deadline (the hour of the run decides which terms apply).
    const cites = (answer, kind) => {
      for (const r of answer.reasons) {
        if (r.term === 'deadline') assert.deepEqual(r, { term: 'deadline', deadline_ts: deadline, deadline_kind: kind });
        if (r.start_ts !== undefined) assert.equal(r.start_ts, answer.facts?.planned_start ?? r.start_ts);
      }
    };
    cites(why, 'hard');
    assert.deepEqual([why.facts.deadline_ts, why.facts.deadline_kind, why.facts.remaining_minutes], [deadline, 'hard', 120]);
    assert.equal((await server.api(`/tasks/${id}`, { method: 'PATCH', body: { deadline_kind: 'soft' } })).status, 200);
    const soft = (await get('/explain')).data;
    cites(soft, 'soft');
    assert.equal(soft.facts.deadline_kind, 'soft');
    assert.equal((await server.api(`/tasks/${id}`, { method: 'PATCH', body: { deadline_ts: null } })).status, 200);
    const undated = (await get('/explain')).data;
    assert.equal(undated.reasons.some((r) => r.term === 'deadline'), false);
    assert.equal(undated.facts, null);
    const block = (await get('/schedule')).data.blocks.find((b) => b.task_id === id);
    const of = (await get(`/explain?type=block&id=${block.id}`)).data;
    assert.deepEqual([of.type, of.subject.block_id, of.subject.task_id], ['block', block.id, id]);
    assert.ok(of.reasons.length <= 2);
    await del(`/tasks/${id}`);
  });

  test('an unknown block is not found, and a malformed question names its field', async () => {
    assert.deepEqual([(await get('/explain?type=block&id=nope')).status, (await get('/explain?type=block&id=nope')).data.code], [404, 'not_found']);
    for (const [query, fields] of [['?type=week', { type: 'invalid' }], ['?type=block', { id: 'required' }], ['?type=issue', { id: 'required' }], ['?type=nudge', { id: 'required' }]]) {
      const { status, data } = await get(`/explain${query}`);
      assert.deepEqual([status, data.code, data.fields], [400, 'invalid_request', fields], query);
    }
  });

  test('asking why writes nothing', async () => {
    const { data: created } = await post('/tasks', { title: 'Expenses', duration_minutes: 30 });
    const rev = await still();
    const { data: plan } = await get('/schedule');
    const block = plan.blocks.find((b) => b.task_id === created.task.id);
    assert.equal((await get('/explain?type=recommendation')).status, 200);
    assert.equal((await get(`/explain?type=block&id=${block.id}`)).status, 200);
    await assertStill(rev, 'nothing was written');
    assert.equal((await get('/schedule')).data.planId, plan.planId);
    await del(`/tasks/${created.task.id}`);
  });
});

describe('taking the time a check found', () => {
  const at = (minutes) => Math.ceil((clock() + minutes * MIN) / GRID) * GRID;

  test('the reply of taking equals the check asked a moment before, and undo gives the time back to the plan', async () => {
    for (const t of (await get('/tasks')).data) await del(`/tasks/${t.id}`);
    const { data: created } = await post('/tasks', { title: 'Inbox', duration_minutes: 60 });
    const from = (created.schedule.blocks.find((b) => b.task_id === created.task.id)).start_ts;
    const before = (await get('/schedule')).data;
    const asked = (await get(`/freedom/check?minutes=60&from=${from}`)).data;
    const { status, data } = await post('/freedom/take', { minutes: 60, from });
    assert.equal(status, 201);
    for (const key of ['verdict', 'moved', 'moved_count', 'late', 'unplanned_minutes', 'pinned_inside']) assert.deepEqual(data[key], asked[key], key);
    assert.deepEqual([data.event.title, data.event.start_ts, data.event.end_ts], ['Time off', from, from + 60 * MIN]);
    assert.ok((await get('/events')).data.some((e) => e.id === data.event.id && e.title === 'Time off'), 'an ordinary event, listed');
    assert.ok(data.schedule.blocks.every((b) => b.end_ts <= from || b.start_ts >= from + 60 * MIN), 'nothing planned in it');
    const { status: undoStatus, data: undone } = await post(`/journal/${data.journal.id}/undo`);
    assert.equal(undoStatus, 200);
    assert.equal((await get('/events')).data.some((e) => e.id === data.event.id), false);
    const ahead = (blocks) => blocks.filter((b) => b.end_ts > clock()).map((b) => [b.id, b.start_ts, b.end_ts]);
    assert.deepEqual(ahead(undone.schedule.blocks), ahead(before.blocks));
  });

  test('a refusal leaves the revision; anyway takes it', async () => {
    for (const t of (await get('/tasks')).data) await del(`/tasks/${t.id}`);
    const due = at(120);
    await post('/tasks', { title: 'Filing', duration_minutes: 90, deadline_ts: due, deadline_kind: 'hard' });
    const rev = await still();
    const { status, data } = await post('/freedom/take', { minutes: 120, from: at(0) });
    assert.deepEqual([status, data.ok, data.code, data.verdict], [200, false, 'not_feasible', 'no']);
    await assertStill(rev, 'a refusal writes nothing');
    const forced = await post('/freedom/take', { minutes: 120, from: at(0), force: true });
    assert.deepEqual([forced.status, forced.data.forced, forced.data.verdict], [201, true, 'no']);
    await post(`/journal/${forced.data.journal.id}/undo`);
  });

  test('after_current and other fields are refused with their field', async () => {
    for (const [body, field] of [[{ span: 'after_current', minutes: 60 }, 'span'], [{ minutes: 60, force: 1 }, 'force'], [{}, 'minutes'], [{ span: 'week' }, 'span']]) {
      const { status, data } = await post('/freedom/take', body);
      assert.deepEqual([status, data.code, Object.keys(data.fields)], [400, 'invalid_request', [field]], JSON.stringify(body));
    }
  });
});

describe('at home, and a tired day (Phase 10 Task 8)', () => {
  test('Today carries upkeep and energy; with no item, null; status counts items, due and past, and holds no name and no energy (UP11)', async () => {
    for (const x of (await server.api('/upkeep')).data.items) await server.api(`/upkeep/${x.id}`, { method: 'DELETE' });
    const before = (await server.api('/today')).data;
    assert.deepEqual([before.upkeep, before.energy], [null, { low: false, since: null, until: null }]);
    const status0 = (await server.api('/status')).data;
    assert.deepEqual(status0.upkeep, { items: 0, due: 0, past: 0 });
    await server.api('/upkeep', { method: 'POST', body: { items: [{ name: 'Marker chore alpha', every_days: 3, minutes: 5 }, { name: 'Marker chore beta', every_days: 7, minutes: 10 }, { name: 'Marker chore gamma', every_days: 2, minutes: 5, paused: true }] } });
    await server.api('/day/energy', { method: 'POST', body: { level: 'low' } });
    const today = (await server.api('/today')).data;
    assert.ok(!today.upkeep.session.some((x) => x.name === 'Marker chore gamma'), 'a paused item is never in the session');
    assert.equal(today.upkeep.session.length + today.upkeep.more_due + today.upkeep.past.length, 2);
    assert.equal(today.energy.low, true);
    const { data: token } = await server.api('/tokens', { method: 'POST', body: { name: 'Reader', scopes: ['read'] } });
    const status = await server.api('/status', { auth: false, headers: { Authorization: `Bearer ${token.token}` } });
    assert.equal(status.status, 200);
    assert.deepEqual(status.data.upkeep, { items: 2, due: 2, past: 0 }, 'a paused item is not counted; never done, the others are due');
    assert.doesNotMatch(JSON.stringify(status.data), /Marker chore|energy|"low"/);
    await server.api('/day/energy', { method: 'POST', body: { level: 'normal' } });
    for (const x of (await server.api('/upkeep')).data.items) await server.api(`/upkeep/${x.id}`, { method: 'DELETE' });
  });
});
