// Integration: undo through the API as a client uses it, signed in: a task deleted is gone from the
// plan, and taking the deletion back gives the task and its blocks back.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from './helpers.js';

let server;

before(async () => {
  server = await startServer({ APP_PASSWORD: 'it-secret' });
  await clearSeed(server);
});
after(() => server?.stop());

test('delete a task, see it gone from the plan, undo it, see it back', async () => {
  const { data: created } = await server.api('/tasks', { method: 'POST', body: { title: 'Quarterly numbers', duration_minutes: 90 } });
  const id = created.task.id;
  const planned = (await server.api('/schedule')).data.blocks.filter((b) => b.task_id === id);
  assert.ok(planned.length > 0);

  const { data: deleted } = await server.api(`/tasks/${id}`, { method: 'DELETE' });
  assert.deepEqual([deleted.journal.summary, deleted.journal.undoable], ['‘Quarterly numbers’ deleted', true]);
  assert.equal((await server.api('/schedule')).data.blocks.some((b) => b.task_id === id), false);

  const { status, data } = await server.api(`/journal/${deleted.journal.id}/undo`, { method: 'POST' });
  assert.equal(status, 200);
  assert.ok((await server.api('/tasks')).data.some((t) => t.id === id && t.title === 'Quarterly numbers'));
  const back = (await server.api('/schedule')).data.blocks.filter((b) => b.task_id === id);
  assert.deepEqual(back.map((b) => [b.id, b.start_ts, b.end_ts]), planned.map((b) => [b.id, b.start_ts, b.end_ts]));
  assert.deepEqual(data.schedule.blocks.filter((b) => b.task_id === id).map((b) => b.id), back.map((b) => b.id));

  const listed = (await server.api(`/journal?entity=task:${id}`)).data.entries;
  assert.deepEqual(listed.map((e) => [e.verb, e.undone_at !== null]), [['journal.undo', false], ['task.delete', true], ['task.create', false]]);
});
