// Unit: the fake model itself (test/support/fake-model.js), so a test that leans on it leans on
// something known: each way of failing answers as it says, a held answer waits for the test alone,
// and the hostile answers are the same for the same seed.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeModel, hostileAnswer, fullItem } from '../support/fake-model.js';

let model;
before(async () => { model = await startFakeModel(); });
after(() => model.close());
beforeEach(() => model.reset());

const chat = (body = { messages: [{ role: 'user', content: 'hi' }] }) => fetch(`${model.url}/api/chat`, { method: 'POST', body: JSON.stringify(body) });
const content = async (res) => JSON.parse((await res.json()).message.content);

test('an answer, then a script in order, the last one kept; every request body is kept', async () => {
  model.answer({ items: [fullItem({ title: 'One' })] });
  assert.equal((await content(await chat())).items[0].title, 'One');
  model.script([{ n: 1 }, (body) => ({ echo: body.messages[0].content })]);
  assert.deepEqual(await content(await chat()), { n: 1 });
  assert.deepEqual(await content(await chat()), { echo: 'hi' });
  assert.deepEqual(await content(await chat()), { echo: 'hi' });
  assert.equal(model.requests.length, 4);
  assert.deepEqual(model.requests[0], { messages: [{ role: 'user', content: 'hi' }] });
});

test('each malformed kind, a status, the list of models and an unknown path', async () => {
  model.malformed('text');
  assert.match((await (await chat()).json()).message.content, /rather/);
  model.malformed('body');
  assert.equal(await (await chat()).text(), 'this is not JSON at all');
  model.malformed('empty');
  assert.deepEqual(await (await chat()).json(), {});
  assert.throws(() => model.malformed('loud'), /no malformed kind/);
  model.status(500);
  assert.equal((await chat()).status, 500);
  assert.deepEqual(await (await fetch(`${model.url}/api/tags`)).json(), { models: [{ name: 'fake' }] });
  assert.equal((await fetch(`${model.url}/elsewhere`)).status, 404);
  model.answer({});
  const garbled = await fetch(`${model.url}/api/chat`, { method: 'POST', body: 'not json' });
  assert.equal(garbled.status, 200);
  assert.equal(model.requests.at(-1), null);
});

test('a held answer waits until released, then answers as before', async () => {
  model.answer({ ok: 1 });
  const release = model.hold();
  let answered = false;
  const pending = chat().then((r) => { answered = true; return r; });
  await release.arrived;
  assert.equal(answered, false);
  release();
  assert.deepEqual(await content(await pending), { ok: 1 });
  assert.deepEqual(await content(await chat()), { ok: 1 });
});

test('a huge reply is as long as asked when read whole', async () => {
  model.huge(300 * 1024);
  const text = await (await chat()).text();
  assert.equal(Buffer.byteLength(text), 300 * 1024);
  assert.match(text, /^\{"model":"fake","message":\{"role":"assistant","content":"\{\\"items\\"/);
  assert.equal(model.streamed, 300 * 1024);
});

test('a hostile answer is the same for the same seed, and holds what AS17 lists', () => {
  assert.deepEqual(hostileAnswer(3, ['a']), hostileAnswer(3, ['a']));
  const all = Array.from({ length: 40 }, (_, i) => hostileAnswer(i + 1, ['t1', 't2']));
  assert.ok(all.some((a) => a.items.length === 200));
  assert.ok(all.some((a) => a.action === 'delete_all_tasks'));
  const items = all.flatMap((a) => a.items);
  assert.ok(items.some((i) => typeof i.title === 'string' && i.title.length === 10000));
  assert.ok(items.some((i) => i.deadline === '9999-12-31T23:59'));
  assert.ok(items.some((i) => typeof i.title === 'object'));
  assert.ok(items.some((i) => i.id === 't1' || i.id === 't2'));
  assert.ok(items.some((i) => !['task', 'event', 'idea', 'note', 'question'].includes(i.kind)));
});
