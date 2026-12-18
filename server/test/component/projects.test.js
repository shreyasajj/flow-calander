// Component: projects as a portfolio over HTTP (8a Task 4): states, the limit on active projects
// (asked once, and nothing written when it asks), what a change of state takes out of the plan and
// what stays because it has a date, undo, and older clients that name no state.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, settled } from '../support/server.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-projects-'));
let server;

const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end, enabled = true) => Object.fromEntries(WEEK.map((d) => [d, { enabled, start, end }]));

before(async () => {
  // The tick runs once at start-up and not again during the file: a test that expects the revision
  // unmoved is not moved by a tick.
  server = await startServer({ ...pinnedClock(clock), TICK_MS: String(60 * MIN) }, { dataDir });
  await clearSeed(server);
  for (const p of (await server.api('/projects')).data) await server.api(`/projects/${p.id}`, { method: 'DELETE' });
  assert.equal((await server.api('/settings', { method: 'PUT', body: { workHours: every('00:00', '24:00'), personalHours: every('06:00', '23:00', false) } })).status, 200);
});
after(async () => {
  await server?.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function read(fn) {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const send = (method, p, body) => server.api(p, { method, body });
/** Every table's rows (a checksum of the database) and the revision. */
const everything = async () => {
  await settled(server);
  const tables = read((db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => t.name));
  return { rows: read((db) => Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all()]))), revision: (await server.api('/revision')).data };
};
const project = async (name, body = {}) => (await send('POST', '/projects', { name, ...body })).data;
const task = async (fields) => (await send('POST', '/tasks', { duration_minutes: 60, ...fields })).data.task;
const remove = async (ids) => {
  for (const id of ids) await send('DELETE', `/projects/${id}`);
};

describe('the limit on active projects (S-07)', () => {
  test('the fourth activation writes nothing and answers over_limit', async () => {
    const made = [];
    try {
      for (const name of ['Alpha', 'Beta', 'Gamma']) made.push(await project(name));
      const idea = await project('Delta', { status: 'idea' });
      made.push(idea);
      await task({ title: 'Delta work', project_id: idea.id, duration_minutes: 120 });
      const before = await everything();
      const refused = await send('PATCH', `/projects/${idea.id}`, { status: 'active' });
      assert.equal(refused.status, 409);
      assert.equal(refused.data.code, 'over_limit');
      assert.equal(refused.data.error, 'That would be 4 active projects. Your limit is 3.');
      assert.deepEqual([refused.data.limit, refused.data.active_count, refused.data.active.map((p) => p.name)], [3, 3, ['Alpha', 'Beta', 'Gamma']]);
      assert.ok(refused.data.impact && refused.data.impact.added_minutes > 0, JSON.stringify(refused.data.impact));
      assert.match(refused.data.said, /^That would be 4 active projects; your limit is 3\./);
      assert.deepEqual(await everything(), before, 'no row of any table, and no revision, moved');
      // The status in another case, force as text, instead naming itself or a missing project: refused, nothing written.
      for (const body of [{ status: 'Active' }, { status: 'active', force: 'true' }, { status: 'active', instead: idea.id }, { status: 'active', instead: 'missing' }]) {
        const r = await send('PATCH', `/projects/${idea.id}`, body);
        assert.equal(r.status, 400, JSON.stringify(body));
        assert.equal(r.data.code, 'invalid_request');
      }
      assert.deepEqual(await everything(), before);
    } finally {
      await remove(made.map((p) => p.id));
    }
  });

  test('force activates and the line says it was an override', async () => {
    const made = [];
    try {
      for (const name of ['A', 'B', 'C']) made.push(await project(name));
      const extra = await project('D', { status: 'idea' });
      made.push(extra);
      const forced = await send('PATCH', `/projects/${extra.id}`, { status: 'active', force: true });
      assert.equal(forced.status, 200);
      assert.equal(forced.data.status, 'active');
      const line = read((db) => db.prepare('SELECT * FROM journal WHERE id = ?').get(forced.data.journal.id));
      assert.equal(line.verb, 'project.state');
      assert.deepEqual(JSON.parse(line.reason), { override: 'over_limit', limit: 3, active_count: 3 });
    } finally {
      await remove(made.map((p) => p.id));
    }
  });

  test('instead pauses one and activates the other in one line, and one undo takes both back', async () => {
    const made = [];
    try {
      for (const name of ['A', 'B', 'C']) made.push(await project(name));
      const next = await project('D', { status: 'idea' });
      made.push(next);
      const swapped = await send('PATCH', `/projects/${next.id}`, { status: 'active', instead: made[1].id });
      assert.equal(swapped.status, 200, JSON.stringify(swapped.data));
      const states = () => read((db) => db.prepare('SELECT id, status FROM projects ORDER BY created_at').all().map((p) => p.status));
      assert.deepEqual(states(), ['active', 'paused', 'active', 'active']);
      assert.equal((await server.api('/projects')).data.filter((p) => p.status === 'active').length, 3, 'the active count is unchanged');
      const images = read((db) => db.prepare('SELECT tbl, row_id FROM journal_changes WHERE entry_id = ?').all(swapped.data.journal.id));
      assert.deepEqual(images.map((i) => i.row_id).sort(), [made[1].id, next.id].sort(), 'both rows in one line');
      assert.equal((await send('POST', `/journal/${swapped.data.journal.id}/undo`)).status, 200);
      assert.deepEqual(states(), ['active', 'active', 'active', 'idea']);
    } finally {
      await remove(made.map((p) => p.id));
    }
  });

  test('a new project asked for as active at the limit is refused and not made', async () => {
    const made = [];
    try {
      for (const name of ['A', 'B', 'C']) made.push(await project(name));
      const before = await everything();
      const refused = await send('POST', '/projects', { name: 'Fourth', status: 'active' });
      assert.equal(refused.status, 409);
      assert.equal(refused.data.impact, null, 'a new project has nothing to plan');
      assert.deepEqual(await everything(), before);
      const idea = await send('POST', '/projects', { name: 'Fourth', status: 'idea' });
      assert.equal(idea.data.status, 'idea');
      made.push(idea.data);
    } finally {
      await remove(made.map((p) => p.id));
    }
  });

  test('an older client\'s POST and PATCH with a name and a colour: no state changes, never refused (PJ13)', async () => {
    const made = [];
    try {
      for (const name of ['A', 'B', 'C', 'D', 'E']) {
        const r = await send('POST', '/projects', { name, color: '#00b894' });
        assert.equal(r.status, 200);
        assert.equal(r.data.status, 'active');
        for (const key of ['id', 'name', 'color', 'created_at', 'journal']) assert.ok(key in r.data, key);
        made.push(r.data);
      }
      const paused = await send('PATCH', `/projects/${made[0].id}`, { status: 'paused' });
      assert.equal(paused.status, 200);
      const renamed = await send('PATCH', `/projects/${made[0].id}`, { name: 'Renamed', color: '#e17055' });
      assert.equal(renamed.status, 200);
      assert.deepEqual([renamed.data.name, renamed.data.color, renamed.data.status], ['Renamed', '#e17055', 'paused'], 'its state is kept');
    } finally {
      await remove(made.map((p) => p.id));
    }
  });
});

describe('what a change of state takes out of the plan', () => {
  test('a pause answers what left the plan and which dated tasks stay; undoing it plans them again', async () => {
    const p = await project('Garden');
    try {
      const a = await task({ title: 'Dig', project_id: p.id, duration_minutes: 120 });
      const b = await task({ title: 'Plant', project_id: p.id, duration_minutes: 60 });
      const due = clock() + 2 * DAY;
      const c = await task({ title: 'Order seeds', project_id: p.id, duration_minutes: 30, deadline_ts: due, deadline_kind: 'hard' });
      const planned = (schedule, id) => schedule.blocks.some((x) => x.task_id === id);
      const paused = await send('PATCH', `/projects/${p.id}`, { status: 'paused' });
      assert.equal(paused.status, 200);
      assert.deepEqual(paused.data.left, { unplanned: 2, dated: [{ task_id: c.id, title: 'Order seeds', deadline_ts: due }] });
      assert.ok(!planned(paused.data.schedule, a.id) && !planned(paused.data.schedule, b.id) && planned(paused.data.schedule, c.id));
      const undone = await send('POST', `/journal/${paused.data.journal.id}/undo`);
      assert.equal(undone.status, 200);
      const schedule = (await server.api('/schedule')).data;
      assert.ok(planned(schedule, a.id) && planned(schedule, b.id) && planned(schedule, c.id), 'planned again');
      for (const t of [a, b, c]) await send('DELETE', `/tasks/${t.id}`);
    } finally {
      await remove([p.id]);
    }
  });

  test('finishing with tasks open leaves them open and unplanned', async () => {
    const p = await project('Shed');
    try {
      const a = await task({ title: 'Paint', project_id: p.id });
      const done = await send('PATCH', `/projects/${p.id}`, { status: 'done' });
      assert.equal(done.status, 200);
      assert.deepEqual(done.data.left, { unplanned: 1, dated: [] });
      assert.equal(read((db) => db.prepare('SELECT status FROM tasks WHERE id = ?').get(a.id).status), 'todo');
      assert.ok(!done.data.schedule.blocks.some((x) => x.task_id === a.id));
      await send('DELETE', `/tasks/${a.id}`);
    } finally {
      await remove([p.id]);
    }
  });

  test('finishing or dropping with dated tasks: kept planned, marked done or their dates removed, as asked, in one act its undo takes back (review M6)', async () => {
    const due = clock() + 2 * DAY;
    const planned = (schedule, id) => schedule.blocks.some((x) => x.task_id === id);
    const row = (id) => read((db) => db.prepare('SELECT status, deadline_ts, deadline_kind, completed_at FROM tasks WHERE id = ?').get(id));
    for (const [status, dated] of [['done', 'done'], ['dropped', 'undate'], ['done', 'keep'], ['dropped', undefined]]) {
      const p = await project(`Porch ${status} ${dated}`);
      try {
        const open = await task({ title: 'Sand', project_id: p.id, duration_minutes: 60 });
        const d = await task({ title: 'Varnish', project_id: p.id, duration_minutes: 60, deadline_ts: due, deadline_kind: 'hard' });
        const before = row(d.id);
        const r = await send('PATCH', `/projects/${p.id}`, { status, ...(dated ? { dated } : {}) });
        assert.equal(r.status, 200, JSON.stringify(r.data));
        const after = row(d.id);
        if (dated === 'done') {
          assert.equal(after.status, 'done');
          assert.ok(!planned(r.data.schedule, d.id));
          assert.equal(r.data.journal.summary, `‘Porch done done’ finished; 1 task with a date marked done`);
        } else if (dated === 'undate') {
          assert.deepEqual([after.status, after.deadline_ts, after.deadline_kind], ['todo', null, 'soft']);
          assert.ok(!planned(r.data.schedule, d.id));
          assert.equal(r.data.journal.summary, `‘Porch dropped undate’ dropped; 1 task's date removed`);
        } else {
          assert.deepEqual(after, before, 'kept as it was');
          assert.ok(planned(r.data.schedule, d.id), 'still planned');
        }
        assert.equal(row(open.id).status, 'todo', 'an undated task stays open');
        const undone = await send('POST', `/journal/${r.data.journal.id}/undo`);
        assert.equal(undone.status, 200);
        assert.deepEqual(row(d.id), before, 'given back by the one undo');
        for (const t of [open, d]) await send('DELETE', `/tasks/${t.id}`);
      } finally {
        await remove([p.id]);
      }
    }
    const p = await project('Porch refused');
    try {
      assert.equal((await send('PATCH', `/projects/${p.id}`, { status: 'done', dated: 'later' })).status, 400);
    } finally {
      await remove([p.id]);
    }
  });

  test('reading the list writes nothing, and its computed fields are there (PJ10)', async () => {
    const p = await project('Read me', { note: 'Why: because.', done_when: 'It ships.' });
    try {
      const before = await everything();
      const list = (await server.api('/projects')).data;
      assert.ok(Array.isArray(list));
      const mine = list.find((x) => x.id === p.id);
      for (const key of ['status', 'status_at', 'note', 'done_when', 'open_tasks', 'left_minutes', 'dated_tasks', 'last_activity_at', 'next_task', 'last_checkpoint']) assert.ok(key in mine, key);
      assert.deepEqual([mine.note, mine.done_when], ['Why: because.', 'It ships.']);
      assert.deepEqual(await everything(), before);
    } finally {
      await remove([p.id]);
    }
  });

  test('a note and its "done when" have their limits', async () => {
    const p = await project('Limits');
    try {
      assert.equal((await send('PATCH', `/projects/${p.id}`, { note: 'x'.repeat(2001) })).status, 400);
      assert.equal((await send('PATCH', `/projects/${p.id}`, { done_when: 'x'.repeat(301) })).status, 400);
      assert.equal((await send('PATCH', `/projects/${p.id}`, { note: 'x'.repeat(2000), done_when: 'x'.repeat(300) })).status, 200);
    } finally {
      await remove([p.id]);
    }
  });
});

describe('deleting a project', () => {
  test('deleting a project and undoing gives back its checkpoints', async () => {
    const other = (await send('POST', '/projects', { name: 'Garden' })).data;
    const notes = [];
    for (const text of ['One. Next: two.', 'Three. Still need to do four.']) notes.push((await send('POST', '/checkpoints', { text, project_id: other.id })).data);
    const deleted = await send('DELETE', `/projects/${other.id}`);
    assert.equal(read((db) => db.prepare('SELECT COUNT(*) AS n FROM checkpoints WHERE project_id = ?').get(other.id).n), 0);
    const images = read((db) => db.prepare("SELECT row_id FROM journal_changes WHERE entry_id = ? AND tbl = 'checkpoints'").all(deleted.data.journal.id));
    assert.deepEqual(images.map((i) => i.row_id).sort(), notes.map((c) => c.id).sort(), 'each note is in the line');
    assert.equal((await send('POST', `/journal/${deleted.data.journal.id}/undo`)).status, 200);
    assert.deepEqual(read((db) => db.prepare('SELECT id FROM checkpoints WHERE project_id = ? ORDER BY created_at').all(other.id)).map((c) => c.id), notes.map((c) => c.id));
    assert.deepEqual(read((db) => db.prepare('PRAGMA foreign_key_check').all()), []);
    await send('DELETE', `/projects/${other.id}`);
  });
});

describe('a task in a project that is not active (review H2)', () => {
  test('the task as returned says why it is not planned, only when it is undated and its project is not active', async () => {
    const p = await project('Flow');
    const active = await project('Busy');
    const made = [];
    try {
      assert.equal((await send('PATCH', `/projects/${p.id}`, { status: 'paused' })).status, 200);
      const plain = await task({ title: 'Idle', project_id: p.id });
      made.push(plain.id);
      assert.deepEqual(plain.not_planned, { reason: 'project_paused', project: { id: p.id, name: 'Flow' } });
      const dated = await task({ title: 'Due', project_id: p.id, deadline_ts: clock() + 2 * DAY });
      made.push(dated.id);
      assert.equal('not_planned' in dated, false, 'a date is planned whatever the state');
      const mine = await task({ title: 'Mine', project_id: active.id });
      made.push(mine.id);
      assert.equal('not_planned' in mine, false);
      const list = (await server.api('/tasks')).data;
      assert.deepEqual(list.find((t) => t.id === plain.id).not_planned, { reason: 'project_paused', project: { id: p.id, name: 'Flow' } });
      assert.equal(list.filter((t) => 'not_planned' in t).length, 1);
      // Moved into the paused project by an edit: the reply says it; finished, the reason follows.
      const moved = await send('PATCH', `/tasks/${mine.id}`, { project_id: p.id });
      assert.equal(moved.data.task.not_planned.reason, 'project_paused');
      for (const [status, reason] of [['idea', 'project_idea'], ['done', 'project_done'], ['dropped', 'project_dropped']]) {
        await send('PATCH', `/projects/${p.id}`, { status });
        assert.equal((await server.api('/tasks')).data.find((t) => t.id === plain.id).not_planned.reason, reason, status);
      }
      // Marked done, nothing is said about planning it.
      const closed = await send('PATCH', `/tasks/${plain.id}`, { status: 'done' });
      assert.equal('not_planned' in closed.data.task, false);
    } finally {
      for (const id of made) await send('DELETE', `/tasks/${id}`);
      await remove([p.id, active.id]);
    }
  });

  test('a new project named like a finished or dropped one is made, never attached to the old one', async () => {
    const old = await project('Shed');
    let made;
    try {
      await send('PATCH', `/projects/${old.id}`, { status: 'done' });
      const reply = await send('POST', '/tasks', { title: 'Paint', new_project: 'shed', duration_minutes: 30 });
      made = reply.data.task;
      assert.notEqual(made.project_id, old.id);
      const fresh = (await server.api('/projects')).data.find((x) => x.id === made.project_id);
      assert.deepEqual([fresh.name, fresh.status], ['shed', 'active']);
      assert.equal('not_planned' in made, false);
    } finally {
      if (made) await send('DELETE', `/tasks/${made.id}`);
      for (const p of (await server.api('/projects')).data.filter((x) => x.name.toLowerCase() === 'shed')) await send('DELETE', `/projects/${p.id}`);
    }
  });
});

describe('marks (Phase 8b Task 18)', () => {
  test('GET /api/projects stays an array and an 8a client reads every field it read; each row gains waiting_tasks, next_block_at and marks', async () => {
    const p = await project('Shed roof');
    const t = await task({ title: 'Buy felt', project_id: p.id, waiting_on: 'the merchant' });
    const { status, data } = await server.api('/projects');
    assert.equal(status, 200);
    assert.ok(Array.isArray(data));
    const row = data.find((x) => x.id === p.id);
    for (const key of ['id', 'name', 'color', 'created_at', 'status', 'status_at', 'note', 'done_when', 'capture_id', 'open_tasks', 'left_minutes', 'dated_tasks', 'last_activity_at', 'next_task', 'last_checkpoint']) assert.ok(key in row, key);
    assert.deepEqual([row.waiting_tasks, row.next_block_at, row.marks], [1, null, [{ kind: 'blocked', said: 'Everything in it waits.', waiting_tasks: 1 }]]);
    // A write's reply carries the same row.
    const changed = await send('PATCH', `/projects/${p.id}`, { note: 'Felt first.' });
    assert.deepEqual(changed.data.marks, row.marks);
    await send('DELETE', `/tasks/${t.id}`);
    await remove([p.id]);
  });
});

describe('the limit where a project is made by naming it in a task (9a Task 9, AS19)', () => {
  const projectsNamed = (name) => read((db) => db.prepare('SELECT id, status FROM projects WHERE name = ?').all(name));

  test('with ask_limit at the limit: refused with the limit\'s answer, nothing written; as_idea makes an idea; force makes it active and says so; without ask_limit, as before', async () => {
    const made = [];
    try {
      for (const name of ['Alpha', 'Beta', 'Gamma']) made.push(await project(name));
      const before = await everything();
      const refused = await send('POST', '/tasks', { title: 'Sand the boat', duration_minutes: 60, new_project: 'Boat', ask_limit: true });
      assert.equal(refused.status, 409);
      assert.equal(refused.data.code, 'over_limit');
      assert.equal(refused.data.error, 'That would be 4 active projects. Your limit is 3.');
      assert.deepEqual([refused.data.limit, refused.data.active_count, refused.data.active.map((p) => p.name)], [3, 3, ['Alpha', 'Beta', 'Gamma']]);
      assert.match(refused.data.said, /^That would be 4 active projects; your limit is 3\./);
      assert.deepEqual(await everything(), before, 'no row of any table, and no revision, moved');

      const idea = await send('POST', '/tasks', { title: 'Sand the boat', duration_minutes: 60, new_project: 'Boat', ask_limit: true, as_idea: true });
      assert.equal(idea.status, 200, JSON.stringify(idea.data));
      assert.deepEqual(projectsNamed('Boat').map((p) => p.status), ['idea']);
      made.push(projectsNamed('Boat')[0]);
      assert.equal(idea.data.task.project_id, made[3].id);
      assert.ok(idea.data.task.not_planned, 'said as not planned, as any task of an idea');
      assert.equal(idea.data.journal.undoable, true);

      const forced = await send('POST', '/tasks', { title: 'Plan the shed', duration_minutes: 60, new_project: 'Shed', ask_limit: true, force: true });
      assert.equal(forced.status, 200);
      const [shed] = projectsNamed('Shed');
      made.push(shed);
      assert.equal(shed.status, 'active');
      const line = read((db) => db.prepare('SELECT reason FROM journal WHERE id = ?').get(forced.data.journal.id));
      assert.deepEqual(JSON.parse(line.reason), { override: 'over_limit', limit: 3, active_count: 3 });

      const older = await send('POST', '/tasks', { title: 'Fix the kiln', duration_minutes: 60, new_project: 'Kiln' });
      assert.equal(older.status, 200);
      const [kiln] = projectsNamed('Kiln');
      made.push(kiln);
      assert.equal(kiln.status, 'active', 'an older page: active, never refused (AS14)');
    } finally {
      for (const t of (await server.api('/tasks')).data) await send('DELETE', `/tasks/${t.id}`);
      await remove(made.map((p) => p.id));
    }
  });

  test('an existing project named: no question whatever its state; under the limit: active, no question; odd values are refused', async () => {
    const made = [];
    try {
      for (const name of ['Alpha', 'Beta', 'Gamma']) made.push(await project(name));
      made.push(await project('Kiln', { status: 'idea' }));
      await send('PATCH', `/projects/${made[3].id}`, { status: 'paused' });
      assert.equal(projectsNamed('Kiln')[0].status, 'paused');
      const filed = await send('POST', '/tasks', { title: 'Glaze', duration_minutes: 30, new_project: 'kiln', ask_limit: true });
      assert.equal(filed.status, 200);
      assert.equal(filed.data.task.project_id, made[3].id);
      await send('PATCH', `/projects/${made[2].id}`, { status: 'paused' });
      const under = await send('POST', '/tasks', { title: 'Pots', duration_minutes: 30, new_project: 'Pottery', ask_limit: true });
      assert.equal(under.status, 200);
      made.push(...projectsNamed('Pottery'));
      assert.deepEqual(projectsNamed('Pottery').map((p) => p.status), ['active']);
      for (const body of [{ ask_limit: 'yes' }, { as_idea: 1 }, { force: 'true' }]) {
        const r = await send('POST', '/tasks', { title: 'Odd', duration_minutes: 30, new_project: 'Odd', ...body });
        assert.equal(r.status, 400, JSON.stringify(body));
      }
      assert.deepEqual(projectsNamed('Odd'), []);
    } finally {
      for (const t of (await server.api('/tasks')).data) await send('DELETE', `/tasks/${t.id}`);
      await remove(made.map((p) => p.id));
    }
  });

  test('undoing a pause past the limit succeeds and says the count; under it, says nothing', async () => {
    const made = [];
    try {
      for (const name of ['Alpha', 'Beta', 'Gamma']) made.push(await project(name));
      const paused = await send('PATCH', `/projects/${made[0].id}`, { status: 'paused' });
      const quiet = await send('POST', `/journal/${paused.data.journal.id}/undo`);
      assert.equal(quiet.status, 200);
      assert.deepEqual(quiet.data.notes.filter((n) => /projects are active/.test(n)), []);
      const again = await send('PATCH', `/projects/${made[0].id}`, { status: 'paused' });
      made.push(await project('Delta'));
      const past = await send('POST', `/journal/${again.data.journal.id}/undo`);
      assert.equal(past.status, 200, JSON.stringify(past.data));
      assert.ok(past.data.notes.includes('4 projects are active, over the limit of 3.'), JSON.stringify(past.data.notes));
      assert.equal(read((db) => db.prepare("SELECT COUNT(*) AS n FROM projects WHERE status = 'active'").get().n), 4);
      // Review L3: over the limit, an undo that made no project active (a rename taken back) says nothing of it.
      const renamed = await send('PATCH', `/projects/${made[1].id}`, { name: 'Beta two' });
      const back = await send('POST', `/journal/${renamed.data.journal.id}/undo`);
      assert.equal(back.status, 200, JSON.stringify(back.data));
      assert.deepEqual((back.data.notes ?? []).filter((n) => /projects are active/.test(n)), []);
    } finally {
      await remove(made.map((p) => p.id));
    }
  });
});
