// Voice/AI capture against a real Ollama model. Set OLLAMA_URL (and optionally
// OLLAMA_MODEL, default qwen2.5:0.5b) to run; skipped otherwise.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

const OLLAMA_URL = process.env.OLLAMA_URL;
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'qwen2.5:0.5b';
let server;

before(async () => {
  if (OLLAMA_URL) server = await startServer({ OLLAMA_URL, OLLAMA_MODEL });
});
after(async (t) => {
  if (process.env.DEBUG_FLOW_LOGS) console.log(server?.logs.join(''));
  await server?.stop();
});

test('Ollama connection test lists the model', { timeout: 30000 }, async (t) => {
  if (!server) return t.skip('OLLAMA_URL not set');
  const { status, data } = await server.api('/ai/test', { method: 'POST' });
  assert.equal(status, 200);
  assert.ok(data.models.some((m) => m.startsWith(OLLAMA_MODEL.split(':')[0])), `models: ${data.models}`);
});

test('natural language becomes a valid task draft', { timeout: 180000 }, async (t) => {
  if (!server) return t.skip('OLLAMA_URL not set');
  const { status, data } = await server.api('/ai/task', {
    method: 'POST',
    body: { text: 'I need to finish the pricing deck for the launch by Friday, about two hours, it is high priority' },
  });
  assert.equal(status, 200, JSON.stringify(data));
  const d = data.draft;
  // A small model's wording varies; the contract is the shape the UI relies on.
  assert.equal(typeof d.title, 'string');
  assert.ok(d.title.trim().length > 0);
  assert.ok(['asap', 'high', 'medium', 'low'].includes(d.priority));
  assert.ok(Number.isInteger(d.duration_minutes) && d.duration_minutes >= 15 && d.duration_minutes % 15 === 0);
  assert.ok(['work', 'personal'].includes(d.category));
  assert.ok(d.deadline_ts === null || Number.isFinite(d.deadline_ts));
});

test('empty text is rejected before reaching the model', async (t) => {
  if (!server) return t.skip('OLLAMA_URL not set');
  assert.equal((await server.api('/ai/task', { method: 'POST', body: { text: '  ' } })).status, 400);
});
