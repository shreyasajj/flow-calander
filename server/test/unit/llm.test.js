// Unit: the structured-output call to Ollama, against a fake Ollama.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { startFake } from '../support/fakes.js';
import { startFakeModel } from '../support/fake-model.js';
import { chatJson, MAX_REPLY_BYTES } from '../../src/llm.js';

let fake;
before(async () => { fake = await startFake(); });
after(() => fake.stop());
beforeEach(() => fake.reset());

const answer = (content) => fake.on('POST /api/chat', { json: { message: { role: 'assistant', content } } });
const call = (extra = {}) => chatJson({
  base: fake.url, model: 'tiny', system: 'Be useful.', messages: [{ role: 'user', content: 'hi' }],
  format: { type: 'object' }, ...extra,
});

test('the request carries the model, the schema and temperature 0, with the system prompt first', async () => {
  answer('{}');
  await call();
  const req = fake.calls[0].json;
  assert.equal(req.model, 'tiny');
  assert.deepEqual(req.format, { type: 'object' });
  assert.equal(req.stream, false);
  assert.equal(req.options.temperature, 0);
  assert.deepEqual(req.messages, [{ role: 'system', content: 'Be useful.' }, { role: 'user', content: 'hi' }]);
});

test('a JSON answer is returned as an object', async () => {
  answer('{"items":[1,2]}');
  assert.deepEqual(await call(), { items: [1, 2] });
});

test('JSON wrapped in prose is still found', async () => {
  answer('Sure! {"a":1} done');
  assert.deepEqual(await call(), { a: 1 });
});

test('an answer with no JSON is an error', async () => {
  answer('I would rather not.');
  await assert.rejects(call(), /valid JSON/);
});

test('an answer that is not JSON is marked as unusable output', async () => {
  for (const content of ['I would rather not.', 'Sure! {"a": oops} done', '']) {
    answer(content);
    await assert.rejects(call(), (e) => e.badOutput === true && /valid JSON/.test(e.message), JSON.stringify(content));
  }
  fake.on('POST /api/chat', { body: 'not json at all' });
  await assert.rejects(call(), (e) => e.badOutput === true);
});

test('an error status is reported with the start of the body', async () => {
  fake.on('POST /api/chat', { status: 500, body: 'model not found' });
  await assert.rejects(call(), /^Error: Ollama responded 500: model not found$/);
  await assert.rejects(call(), (e) => e.upstreamStatus === 500 && !e.badOutput);
});

test('a call that takes longer than the timeout is abandoned', async () => {
  fake.on('POST /api/chat', { hang: true });
  // No clock is read: the call must give up before a one-second timer fires.
  const timer = new AbortController();
  const tooLong = delay(1000, 'still waiting', { signal: timer.signal }).catch(() => 'cancelled');
  const ended = call({ timeoutMs: 100 }).then(() => 'answered', (e) => e.name);
  assert.equal(await Promise.race([ended, tooLong]), 'TimeoutError');
  timer.abort();
});

test('a reply over 256 KB is unreadable, and the read stops', async () => {
  assert.equal(MAX_REPLY_BYTES, 256 * 1024);
  const model = await startFakeModel();
  try {
    model.huge(5 * 1024 * 1024);
    await assert.rejects(call({ base: model.url }), (e) => e.badOutput === true && /valid JSON/.test(e.message));
    // The rest was never asked for: what the fake wrote is the cap and what the sockets held, far from 5 MB.
    assert.ok(model.streamed < 2.5 * 1024 * 1024, `${model.streamed} of 5 MB written`);
    // An error status with a body of 5 MB is read no further either.
    model.status(500);
    await assert.rejects(call({ base: model.url }), (e) => e.upstreamStatus === 500);
  } finally {
    await model.close();
  }
});

test('a reply of exactly the cap is read', async () => {
  const shell = (pad) => JSON.stringify({ message: { role: 'assistant', content: JSON.stringify({ a: pad }) } });
  const pad = 'p'.repeat(MAX_REPLY_BYTES - Buffer.byteLength(shell('')));
  assert.equal(Buffer.byteLength(shell(pad)), MAX_REPLY_BYTES);
  fake.on('POST /api/chat', { body: shell(pad) });
  assert.deepEqual(await call(), { a: pad });
  fake.on('POST /api/chat', { body: shell(`${pad}q`) });
  await assert.rejects(call(), (e) => e.badOutput === true);
});

test('an error body longer than the cap is cut, not read whole', async () => {
  fake.on('POST /api/chat', { status: 503, body: `busy ${'z'.repeat(MAX_REPLY_BYTES * 2)}` });
  await assert.rejects(call(), (e) => e.upstreamStatus === 503 && e.message.length < 300);
});
