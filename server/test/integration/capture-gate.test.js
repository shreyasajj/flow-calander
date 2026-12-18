// Integration: thoughts are sorted one model call at a time (Phase 14, S3). The model is stood in for
// at Flow's HTTP boundary and counts the requests it holds open at once. The never: twenty thoughts
// posted together, two retries and the tick, and the model never has two open; every thought ends
// sorted. The twin, so the count cannot pass by a model too quick to overlap: with the gate widened in
// the test's server (CAPTURE_GATES, a test-only setting), the same posts reach it more than one at a time.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer, waitFor, quiet } from './helpers.js';
import { startFake } from '../support/fakes.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

const clock = runningFrom(MONDAY_9);
const servers = [];
const fakes = [];
after(async () => {
  for (const s of servers) {
    await quiet(s);
    await s.stop();
  }
  for (const f of fakes) await f.stop();
});

/** A model that takes `ms` to answer each request and records the most it held open at once. */
async function countingModel(ms = 40) {
  let open = 0;
  const seen = { most: 0, asked: 0 };
  const model = await startFake({
    'POST /api/chat': async (call) => {
      open += 1;
      seen.asked += 1;
      seen.most = Math.max(seen.most, open);
      await delay(ms);
      open -= 1;
      const text = call.json.messages.at(-1).content;
      const item = { kind: 'task', title: text, detail: '', commitment: 'clear', priority: 'medium', duration_minutes: 30, deadline: null, category: 'work', project: null, start: null, end: null, stated: ['title'] };
      return { json: { message: { role: 'assistant', content: JSON.stringify({ items: [item] }) } } };
    },
  });
  fakes.push(model);
  return { model, seen };
}

async function serverWith(model, env = {}) {
  const s = await startServer({ ...pinnedClock(clock), CAPTURE_TICK_MS: '100', CAPTURE_RETRY_BASE_MS: '50', ...env });
  servers.push(s);
  assert.equal((await s.api('/settings', { method: 'PUT', body: { ollama: { url: model.url, model: 'test-model' } } })).status, 200);
  return s;
}

/** Twenty thoughts at once, then two retries, and the tick until each is sorted. → the captures */
async function twenty(s) {
  const posted = await Promise.all(Array.from({ length: 20 }, (_, i) => s.api('/capture', { method: 'POST', body: { text: `thought ${i}`, wait_ms: 200 } })));
  for (const r of posted) assert.equal(r.status, 201);
  const ids = posted.map((r) => r.data.capture.id);
  await Promise.all(ids.slice(0, 2).map((id) => s.api(`/captures/${id}/retry`, { method: 'POST', body: { wait_ms: 100 } })));
  await waitFor(async () => {
    const all = (await s.api('/captures')).data.captures;
    const mine = all.filter((c) => ids.includes(c.id));
    return mine.length === 20 && mine.every((c) => c.status === 'processed') && mine;
  }, { what: 'every thought sorted', timeout: 30_000 });
  return ids;
}

test('twenty thoughts posted together, two retries and the tick: the model never has two requests open, and every thought ends sorted', async () => {
  const { model, seen } = await countingModel();
  const s = await serverWith(model);
  await twenty(s);
  assert.ok(seen.asked >= 20, `the model was asked ${seen.asked} times`);
  assert.equal(seen.most, 1, `the model held ${seen.most} requests open at once`);
});

test('the twin: with the gate widened to twenty, the model sees more than one at a time', async () => {
  const { model, seen } = await countingModel();
  const s = await serverWith(model, { CAPTURE_GATES: '20' });
  await twenty(s);
  assert.ok(seen.most > 1, `the model held at most ${seen.most} open`);
});

test('a thought posted while another is being sorted is answered within its wait and sorted after', async () => {
  const { model, seen } = await countingModel(300);
  const s = await serverWith(model);
  const first = s.api('/capture', { method: 'POST', body: { text: 'the first', wait_ms: 2000 } });
  await waitFor(() => seen.asked >= 1, { what: 'the first being sorted' });
  const started = clock();
  const second = await s.api('/capture', { method: 'POST', body: { text: 'the second', wait_ms: 2000 } });
  assert.equal(second.status, 201);
  assert.ok(clock() - started < 2000 + 500, 'answered within its wait');
  assert.equal(second.data.capture.status, 'processed', 'sorted after the first, inside its wait');
  assert.equal((await first).data.capture.status, 'processed');
  assert.equal(seen.most, 1);
});
