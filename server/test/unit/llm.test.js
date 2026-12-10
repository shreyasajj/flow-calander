// Unit: the structured-output call to Ollama, against a fake Ollama.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startFake } from '../support/fakes.js';
import { chatJson } from '../../src/llm.js';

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
  const started = Date.now();
  await assert.rejects(call({ timeoutMs: 100 }), (e) => e.name === 'TimeoutError');
  assert.ok(Date.now() - started < 1000);
});
