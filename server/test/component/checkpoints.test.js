// Component: what the owner says when stopping, over HTTP (8a Task 5): kept word for word, the next
// step picked from it by rule, read back newest first, each change one act that can be undone, and
// reading writes nothing (PJ10).
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, settled } from '../support/server.js';

const MIN = 60 * 1000;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-checkpoints-'));
let server;

before(async () => {
  server = await startServer({ TICK_MS: String(60 * MIN) }, { dataDir });
  await clearSeed(server);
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
const everything = async () => {
  await settled(server);
  const tables = read((db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => t.name));
  return { rows: read((db) => Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all()]))), revision: (await server.api('/revision')).data };
};

describe('checkpoints', () => {
  let project;
  let task;
  before(async () => {
    project = (await send('POST', '/projects', { name: 'Docker' })).data;
    task = (await send('POST', '/tasks', { title: 'Proxy', project_id: project.id, duration_minutes: 60 })).data.task;
  });

  test('add, read, change, delete, each undone', async () => {
    const text = '  Got the containers building. Next time I need to check the reverse proxy configuration.  ';
    const added = await send('POST', '/checkpoints', { text, task_id: task.id });
    assert.equal(added.status, 201, JSON.stringify(added.data));
    assert.deepEqual([added.data.text, added.data.next, added.data.project_id, added.data.task_id, added.data.source],
      [text.trim(), 'Next time I need to check the reverse proxy configuration', project.id, task.id, 'typed']);
    assert.equal(read((db) => db.prepare('SELECT verb, summary FROM journal WHERE id = ?').get(added.data.journal.id)).summary, 'Note kept for ‘Docker’');
    const listed = (await server.api(`/checkpoints?project_id=${project.id}`)).data.checkpoints;
    assert.deepEqual(listed.map((c) => c.id), [added.data.id]);
    const resume = (await server.api(`/resume?task_id=${task.id}`)).data.resume;
    assert.equal(resume.checkpoint_id, added.data.id);
    assert.match(resume.said, /: Next time I need to check the reverse proxy configuration$/);
    const changed = await send('PATCH', `/checkpoints/${added.data.id}`, { text: 'Done with the proxy. Then I need to write the docs.' });
    assert.equal(changed.status, 200);
    assert.equal(changed.data.next, 'Then I need to write the docs');
    assert.equal((await send('POST', `/journal/${changed.data.journal.id}/undo`)).status, 200);
    assert.equal(read((db) => db.prepare('SELECT next FROM checkpoints WHERE id = ?').get(added.data.id)).next, 'Next time I need to check the reverse proxy configuration');
    const removed = await send('DELETE', `/checkpoints/${added.data.id}`);
    assert.equal(removed.status, 200);
    assert.equal(removed.data.ok, true);
    assert.equal((await server.api(`/resume?task_id=${task.id}`)).data.resume, null);
    assert.equal((await send('POST', `/journal/${removed.data.journal.id}/undo`)).status, 200);
    assert.equal((await server.api(`/resume?task_id=${task.id}`)).data.resume.checkpoint_id, added.data.id, 'back with its id');
    assert.equal((await send('POST', `/journal/${added.data.journal.id}/undo`)).status, 200);
    assert.deepEqual((await server.api(`/checkpoints?task_id=${task.id}`)).data.checkpoints, []);
  });

  test('text of 4001 characters is refused; of spaces only is refused', async () => {
    const before = await everything();
    for (const text of ['x'.repeat(4001), '   \n ', '', 7, null]) {
      const r = await send('POST', '/checkpoints', { text, project_id: project.id });
      assert.equal(r.status, 400, JSON.stringify(text));
      assert.equal(r.data.code, 'invalid_request');
    }
    assert.deepEqual(await everything(), before);
    const longest = await send('POST', '/checkpoints', { text: ` ${'x'.repeat(4000)} `, project_id: project.id });
    assert.equal(longest.status, 201);
    await send('DELETE', `/checkpoints/${longest.data.id}`);
  });

  test('a subject that does not exist is 404 and nothing is written', async () => {
    const before = await everything();
    assert.equal((await send('POST', '/checkpoints', { text: 'Next: x', project_id: 'nope' })).status, 404);
    assert.equal((await send('POST', '/checkpoints', { text: 'Next: x', task_id: 'nope' })).status, 404);
    assert.equal((await send('PATCH', '/checkpoints/nope', { text: 'x' })).status, 404);
    assert.equal((await send('DELETE', '/checkpoints/nope')).status, 404);
    assert.deepEqual(await everything(), before);
  });

  test('with nothing named and no session: needs_subject, and nothing is written', async () => {
    const before = await everything();
    const r = await send('POST', '/checkpoints', { text: 'Next: x' });
    assert.deepEqual([r.status, r.data.code], [400, 'needs_subject']);
    assert.deepEqual(await everything(), before);
  });

  test('a note sent again with its id after a lost reply is kept once; another text under that id is refused (review M9)', async () => {
    const before = read((db) => db.prepare('SELECT COUNT(*) AS n FROM checkpoints').get().n);
    const body = { id: 'note-7f3a9c21', text: 'Halfway through the proxy.', task_id: task.id };
    const first = await send('POST', '/checkpoints', body);
    assert.equal(first.status, 201, JSON.stringify(first.data));
    assert.equal(first.data.id, 'note-7f3a9c21');
    const again = await send('POST', '/checkpoints', { ...body, text: '  Halfway through the proxy. ' });
    assert.equal(again.status, 200, JSON.stringify(again.data));
    assert.deepEqual([again.data.id, again.data.journal, again.data.repeated], ['note-7f3a9c21', null, true]);
    const other = await send('POST', '/checkpoints', { ...body, text: 'Something else.' });
    assert.deepEqual([other.status, other.data.code], [409, 'id_taken']);
    const bad = await send('POST', '/checkpoints', { ...body, id: 'x' });
    assert.deepEqual([bad.status, bad.data.code, bad.data.fields], [400, 'invalid_request', { id: 'invalid' }]);
    assert.equal(read((db) => db.prepare('SELECT COUNT(*) AS n FROM checkpoints').get().n), before + 1);
    await send('DELETE', `/checkpoints/${first.data.id}`);
  });

  test('reading writes nothing (PJ10)', async () => {
    const kept = (await send('POST', '/checkpoints', { text: 'Next step: the docs.', project_id: project.id })).data;
    const before = await everything();
    for (const p of [`/checkpoints?project_id=${project.id}`, `/checkpoints?task_id=${task.id}&limit=1`, `/resume?project_id=${project.id}`, `/resume?task_id=${task.id}`, '/projects', '/today']) {
      assert.equal((await server.api(p)).status, 200, p);
    }
    for (const p of ['/checkpoints', '/checkpoints?limit=0&project_id=x', '/checkpoints?limit=101&project_id=x', '/resume', `/resume?task_id=${task.id}&project_id=${project.id}`]) {
      assert.equal((await server.api(p)).status, 400, p);
    }
    assert.deepEqual(await everything(), before);
    await send('DELETE', `/checkpoints/${kept.id}`);
  });

  test('a task\'s deletion keeps a note that has a project and removes one that has not; its undo gives both back (PJ14)', async () => {
    const mine = (await send('POST', '/tasks', { title: 'Mine', project_id: project.id, duration_minutes: 30 })).data.task;
    const lone = (await send('POST', '/tasks', { title: 'Lone', duration_minutes: 30 })).data.task;
    const kept = (await send('POST', '/checkpoints', { text: 'On mine.', task_id: mine.id })).data;
    const gone = (await send('POST', '/checkpoints', { text: 'On lone.', task_id: lone.id })).data;
    const deleted = [];
    for (const t of [mine, lone]) deleted.push((await send('DELETE', `/tasks/${t.id}`)).data.journal.id);
    const row = (id) => read((db) => db.prepare('SELECT project_id, task_id FROM checkpoints WHERE id = ?').get(id));
    assert.deepEqual({ ...row(kept.id) }, { project_id: project.id, task_id: null }, 'the project keeps it');
    assert.equal(row(gone.id), undefined, 'it went with its task');
    const images = read((db) => db.prepare("SELECT row_id FROM journal_changes WHERE tbl = 'checkpoints' AND entry_id IN (?, ?)").all(...deleted)).map((i) => i.row_id).sort();
    assert.deepEqual(images, [kept.id, gone.id].sort(), 'each change is in a line');
    for (const id of deleted.reverse()) assert.equal((await send('POST', `/journal/${id}/undo`)).status, 200);
    assert.deepEqual({ ...row(kept.id) }, { project_id: project.id, task_id: mine.id });
    assert.deepEqual({ ...row(gone.id) }, { project_id: null, task_id: lone.id });
    assert.deepEqual(read((db) => db.prepare('PRAGMA foreign_key_check').all()), []);
    for (const t of [mine, lone]) await send('DELETE', `/tasks/${t.id}`);
  });

  test('undoing a task\'s creation takes its own notes with it and releases its project\'s, in the same act; nothing is left with no subject (review: orphan note)', async () => {
    const lone = (await send('POST', '/tasks', { title: 'Lonely', duration_minutes: 30 }));
    const mine = (await send('POST', '/tasks', { title: 'Shared', project_id: project.id, duration_minutes: 30 }));
    const gone = (await send('POST', '/checkpoints', { text: 'On the lonely one.', task_id: lone.data.task.id })).data;
    const kept = (await send('POST', '/checkpoints', { text: 'On the shared one.', task_id: mine.data.task.id })).data;
    for (const made of [lone, mine]) {
      const undone = await send('POST', `/journal/${made.data.journal.id}/undo`);
      assert.equal(undone.status, 200, JSON.stringify(undone.data));
    }
    const row = (id) => read((db) => db.prepare('SELECT project_id, task_id FROM checkpoints WHERE id = ?').get(id));
    assert.equal(row(gone.id), undefined, 'it went with its task');
    assert.deepEqual({ ...row(kept.id) }, { project_id: project.id, task_id: null }, 'the project keeps it');
    assert.deepEqual(read((db) => db.prepare('SELECT COUNT(*) AS n FROM checkpoints WHERE project_id IS NULL AND task_id IS NULL').get().n), 0);
    // Each is still read, changed and deleted (none answers 500).
    const changed = await send('PATCH', `/checkpoints/${kept.id}`, { text: 'Still on the shared one.' });
    assert.equal(changed.status, 200, JSON.stringify(changed.data));
    assert.equal((await send('DELETE', `/checkpoints/${kept.id}`)).status, 200);
  });

  test('the evening review names the project a note was left for today (8a)', async () => {
    const shop = (await send('POST', '/projects', { name: 'Workshop' })).data;
    const named = async () => (await server.api('/briefing?kind=evening')).data.lines.find((l) => l.term === 'notes')?.projects ?? [];
    assert.ok(!(await named()).includes('Workshop'));
    await send('POST', '/checkpoints', { text: 'Wired the bench. Next: the vice.', project_id: shop.id });
    assert.ok((await named()).includes('Workshop'));
    await send('DELETE', `/projects/${shop.id}`);
  });
});
