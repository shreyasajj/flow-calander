import { describe, it, expect, vi } from 'vitest';
import {
  sendCapture, newKey, captureOrQueue, flushCaptureQueue, queuedCaptures, QUEUE_KEY, unsentCaptures, discardUnsent, UNSENT_KEY,
  holdCapture, heldCaptures, releaseHeld, dropHeld,
} from '../../src/capture.js';
import { installFakeServer, fail, offline } from '../fakeServer.js';

const status = (code) => () => new Response('<html>Bad Gateway</html>', { status: code });

const envelope = (spoken = 'Saved. I added 1 task.') => ({
  ok: true, spoken, capture: { id: 'c1', status: 'processed', duplicate: false }, conversation_id: null,
  results: [], schedule_changes: { plan_id: null, moved_minutes: 0, issues: [] }, follow_up: null, warnings: [], approval_required: null,
});

describe('sending a capture', () => {
  it('a capture is sent with its source, a key and a short wait', async () => {
    const server = installFakeServer({ routes: { 'POST /capture': envelope() } });
    const result = await sendCapture('buy milk', 'app');
    expect(result).toEqual({ where: 'server', reply: envelope() });
    const { body } = server.calls[0];
    expect(body).toMatchObject({ text: 'buy milk', source: 'app', wait_ms: 6000 });
    expect(typeof body.idempotency_key).toBe('string');
    expect(body.idempotency_key.length).toBeGreaterThan(0);
  });

  it('a given key is used as it is', async () => {
    const server = installFakeServer({ routes: { 'POST /capture': envelope() } });
    await sendCapture('buy milk', 'offline', 'k-1');
    expect(server.calls[0].body.idempotency_key).toBe('k-1');
  });

  it('two keys are never the same', () => {
    expect(newKey()).not.toBe(newKey());
    expect(newKey()).toMatch(/^[0-9a-f]{32}$/);
  });

  it('a refusal from the server is passed on with its status', async () => {
    installFakeServer({ routes: { 'POST /capture': fail(400, 'Text is required') } });
    await expect(sendCapture('', 'app')).rejects.toMatchObject({ message: 'Text is required', status: 400 });
  });
});

const queue = (...entries) => localStorage.setItem(QUEUE_KEY, JSON.stringify(entries));
const entry = (text, key) => ({ text, source: 'app', key, queued_at: 1 });
/** Answers each POST /capture with the next handler in the list. */
const inTurn = (...handlers) => (req) => handlers.shift()(req);

describe('captures while the server cannot be reached', () => {
  it('when the server cannot be reached the capture waits on the device', async () => {
    installFakeServer({ routes: { 'POST /capture': offline() } });
    expect(await captureOrQueue('call the plumber', 'app')).toEqual({ where: 'device' });
    const [waiting] = queuedCaptures();
    expect(waiting).toMatchObject({ text: 'call the plumber', source: 'app' });
    expect(waiting.key).toMatch(/^[0-9a-f]{32}$/);
    expect(waiting.queued_at).toBeGreaterThan(0);
  });

  it('a capture that reaches the server is not queued', async () => {
    const server = installFakeServer({ routes: { 'POST /capture': envelope() } });
    expect(await captureOrQueue('buy milk', 'app')).toEqual({ where: 'server', reply: envelope() });
    expect(queuedCaptures()).toEqual([]);
    expect(server.calls[0].body.source).toBe('app');
  });

  it('a refusal is not queued', async () => {
    installFakeServer({ routes: { 'POST /capture': fail(400, 'Text is required') } });
    await expect(captureOrQueue('', 'app')).rejects.toMatchObject({ status: 400 });
    expect(queuedCaptures()).toEqual([]);
  });

  it('the queued copy has the key that was tried, so a lost answer cannot make a duplicate', async () => {
    const server = installFakeServer({ routes: { 'POST /capture': offline() } });
    await captureOrQueue('call the plumber', 'app');
    expect(queuedCaptures()[0].key).toBe(server.calls[0].body.idempotency_key);
  });

  it('waiting captures are sent oldest first with their original keys', async () => {
    queue(entry('first', 'k1'), entry('second', 'k2'));
    const server = installFakeServer({ routes: { 'POST /capture': envelope() } });
    expect(await flushCaptureQueue()).toBe(2);
    expect(server.calls.map((c) => [c.body.text, c.body.idempotency_key, c.body.source])).toEqual([['first', 'k1', 'app'], ['second', 'k2', 'app']]);
    expect(queuedCaptures()).toEqual([]);
  });

  it('a command answered from the queue (a chore said while out of reach) hands on what the server said; a thought does not', async () => {
    queue(entry('the dishes are done', 'k1'), entry('call the plumber', 'k2'));
    const answer = { ...envelope(), spoken: 'Dishes done. Next due tomorrow.', results: [{ type: 'answer', action: 'none', topic: 'upkeep_done', items: [], data: { journal: { id: 'j1', summary: '‘Dishes’ done' } } }] };
    installFakeServer({ routes: { 'POST /capture': inTurn(() => answer, () => envelope()) } });
    const said = [];
    expect(await flushCaptureQueue((words) => said.push(words))).toBe(2);
    expect(said).toEqual(['Dishes done. Next due tomorrow.']);
  });

  it('sending stops at the first failure and keeps the rest', async () => {
    queue(entry('first', 'k1'), entry('second', 'k2'), entry('third', 'k3'));
    const server = installFakeServer({ routes: { 'POST /capture': inTurn(() => envelope(), offline()) } });
    expect(await flushCaptureQueue()).toBe(1);
    expect(server.calls).toHaveLength(2);
    expect(queuedCaptures().map((q) => q.key)).toEqual(['k2', 'k3']);
  });

  it('a capture the server refuses as invalid is dropped so the rest can go', async () => {
    queue(entry('', 'k1'), entry('second', 'k2'));
    installFakeServer({ routes: { 'POST /capture': inTurn(fail(400, 'Text is required'), () => envelope()) } });
    expect(await flushCaptureQueue()).toBe(1);
    expect(queuedCaptures()).toEqual([]);
  });

  it('a queued "remember that …" answered 200 with a memory is sent; one the server failed to keep (500) stays queued to try again', async () => {
    const remembered = { ...envelope('Remembered.'), results: [{ type: 'memory', id: 'm1', action: 'created', kind: 'note', data: { journal: { id: 'j1' } } }] };
    queue(entry('remember that the key is with Ann', 'k1'));
    installFakeServer({ routes: { 'POST /capture': () => new Response(JSON.stringify(remembered), { status: 200, headers: { 'Content-Type': 'application/json' } }) } });
    expect(await flushCaptureQueue()).toBe(1);
    expect(queuedCaptures()).toEqual([]);
    queue(entry('remember that the gate code is 4471', 'k2'));
    installFakeServer({ routes: { 'POST /capture': fail(500, 'Could not do that') } });
    expect(await flushCaptureQueue()).toBe(0);
    expect(queuedCaptures().map((q) => q.key)).toEqual(['k2']);
  });

  it('a server without the endpoint keeps the queue', async () => {
    queue(entry('first', 'k1'));
    installFakeServer({ routes: { 'POST /capture': fail(404, 'not found') } });
    expect(await flushCaptureQueue()).toBe(0);
    expect(queuedCaptures()).toEqual([entry('first', 'k1')]);
  });

  it('an empty queue sends nothing', async () => {
    const server = installFakeServer();
    expect(await flushCaptureQueue()).toBe(0);
    expect(server.calls).toHaveLength(0);
  });

  it('a full queue reports the failure instead of pretending', async () => {
    queue(...Array.from({ length: 100 }, (_, i) => entry(`n${i}`, `k${i}`)));
    installFakeServer({ routes: { 'POST /capture': offline() } });
    await expect(captureOrQueue('one more', 'app')).rejects.toBeInstanceOf(TypeError);
    expect(queuedCaptures()).toHaveLength(100);
  });

  it('a device whose storage is full reports the failure instead of pretending', async () => {
    installFakeServer({ routes: { 'POST /capture': offline() } });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    await expect(captureOrQueue('call the plumber', 'app')).rejects.toBeInstanceOf(TypeError);
  });

  it('a delivered capture leaves the queue even if storage misbehaves', async () => {
    queue(entry('first', 'k1'), entry('second', 'k2'));
    installFakeServer({ routes: { 'POST /capture': envelope() } });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    expect(await flushCaptureQueue()).toBe(2);
    expect(queuedCaptures()).toEqual([]);
  });

  it('a corrupt queue is treated as empty', () => {
    localStorage.setItem(QUEUE_KEY, '{');
    expect(queuedCaptures()).toEqual([]);
    localStorage.setItem(QUEUE_KEY, '{"text":"not a list"}');
    expect(queuedCaptures()).toEqual([]);
  });
});

describe('nothing is claimed saved that the server will refuse', () => {
  it('text over 8,000 characters is refused at once, not kept on the device', async () => {
    const server = installFakeServer({ routes: { 'POST /capture': offline() } });
    await expect(captureOrQueue('x'.repeat(8001), 'assist_fallback')).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/too long/) });
    await expect(captureOrQueue('   ', 'app')).rejects.toMatchObject({ status: 400 });
    expect(queuedCaptures()).toEqual([]);
    expect(server.calls).toHaveLength(0);
    expect(await captureOrQueue(` ${'x'.repeat(8000)} `, 'app')).toEqual({ where: 'device' });
  });

  it('a capture the server refuses while the queue is sent is kept to copy or discard', async () => {
    queue(entry('first', 'k1'), entry('second', 'k2'));
    installFakeServer({ routes: { 'POST /capture': inTurn(fail(400, 'Text is longer than 8000 characters'), () => envelope()) } });
    expect(await flushCaptureQueue()).toBe(1);
    expect(queuedCaptures()).toEqual([]);
    expect(unsentCaptures()).toEqual([{ ...entry('first', 'k1'), error: 'Text is longer than 8000 characters' }]);
    discardUnsent('k1');
    expect(unsentCaptures()).toEqual([]);
    expect(localStorage.getItem(UNSENT_KEY)).toBeNull();
  });

  it('a corrupt list of unsent captures is treated as empty', () => {
    localStorage.setItem(UNSENT_KEY, '{');
    expect(unsentCaptures()).toEqual([]);
    localStorage.setItem(UNSENT_KEY, '{"text":"x"}');
    expect(unsentCaptures()).toEqual([]);
  });

  it('a capture refused while storage is full stays in the queue rather than vanish', async () => {
    queue(entry('first', 'k1'));
    installFakeServer({ routes: { 'POST /capture': fail(400, 'Text is required') } });
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key === UNSENT_KEY) throw new DOMException('full', 'QuotaExceededError');
      return setItem.call(this, key, value);
    });
    expect(await flushCaptureQueue()).toBe(0);
    expect(queuedCaptures()).toEqual([entry('first', 'k1')]);
    expect(unsentCaptures()).toEqual([]);
  });
});

describe('captures that cannot get through right now are kept', () => {
  it('an expired sign-in keeps the capture on the device', async () => {
    installFakeServer({ routes: { 'POST /capture': () => new Response('{}', { status: 401 }) } });
    expect(await captureOrQueue('call the plumber', 'app')).toEqual({ where: 'device' });
    expect(queuedCaptures()[0]).toMatchObject({ text: 'call the plumber' });
  });

  it('a proxy that cannot reach the server keeps the capture on the device', async () => {
    for (const code of [502, 503, 504]) {
      localStorage.clear();
      installFakeServer({ routes: { 'POST /capture': status(code) } });
      expect(await captureOrQueue(`call ${code}`, 'app')).toEqual({ where: 'device' });
      expect(queuedCaptures().map((q) => q.text)).toEqual([`call ${code}`]);
    }
  });

  it('sending the queue stops, keeping everything, at an expired sign-in or a proxy error', async () => {
    for (const handler of [() => new Response('{}', { status: 401 }), status(503)]) {
      queue(entry('first', 'k1'));
      installFakeServer({ routes: { 'POST /capture': handler } });
      expect(await flushCaptureQueue()).toBe(0);
      expect(queuedCaptures()).toEqual([entry('first', 'k1')]);
      expect(unsentCaptures()).toEqual([]);
    }
  });

  it('queued captures are sent with the time they were said', async () => {
    queue({ text: 'first', source: 'app', key: 'k1', queued_at: 1_700_000_000_000 });
    const server = installFakeServer({ routes: { 'POST /capture': envelope() } });
    await flushCaptureQueue();
    expect(server.calls[0].body).toMatchObject({ text: 'first', captured_at: 1_700_000_000_000, source: 'app' });
  });

  it('a device clock the server does not accept does not hold the words back', async () => {
    queue(entry('first', 'k1'));
    const refused = () => new Response(JSON.stringify({ error: 'captured_at must be…', fields: { captured_at: 'invalid' } }), { status: 400 });
    const server = installFakeServer({ routes: { 'POST /capture': inTurn(refused, () => envelope()) } });
    expect(await flushCaptureQueue()).toBe(1);
    expect(server.calls[1].body).toMatchObject({ text: 'first', idempotency_key: 'k1' });
    expect(server.calls[1].body).not.toHaveProperty('captured_at');
    expect(unsentCaptures()).toEqual([]);
  });
});

describe('text handed over by another app is kept before anything can go wrong', () => {
  it('is kept on the device at once, waiting for the user to choose', () => {
    const key = holdCapture('article about sourdough', 'share');
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(heldCaptures()).toEqual([{ text: 'article about sourdough', source: 'share', key, queued_at: expect.any(Number), review: true }]);
  });

  it('is not sent with the queue while the user has not chosen', async () => {
    queue(entry('first', 'k1'));
    const key = holdCapture('article about sourdough', 'share');
    const server = installFakeServer({ routes: { 'POST /capture': envelope() } });
    expect(await flushCaptureQueue()).toBe(1);
    expect(server.calls.map((c) => c.body.idempotency_key)).toEqual(['k1']);
    expect(queuedCaptures().map((q) => q.key)).toEqual([key]);
  });

  it('saved with its key, it is sent once and leaves the device', async () => {
    const key = holdCapture('article about sourdough', 'share');
    const server = installFakeServer({ routes: { 'POST /capture': envelope() } });
    await captureOrQueue('article about sourdough, to read', 'share', key);
    expect(server.calls.map((c) => c.body)).toMatchObject([{ text: 'article about sourdough, to read', idempotency_key: key }]);
    expect(queuedCaptures()).toEqual([]);
  });

  it('saved while the server cannot be reached, it waits once, under the same key, with the time it arrived', async () => {
    queue(entry('first', 'k1'));
    const key = holdCapture('article about sourdough', 'share');
    const { queued_at } = heldCaptures()[0];
    installFakeServer({ routes: { 'POST /capture': offline() } });
    expect(await captureOrQueue('article about sourdough, to read', 'share', key)).toEqual({ where: 'device' });
    expect(queuedCaptures()).toEqual([entry('first', 'k1'), { text: 'article about sourdough, to read', source: 'share', key, queued_at }]);
  });

  it('refused when saved, it stays held so nothing is lost', async () => {
    const key = holdCapture('article about sourdough', 'share');
    installFakeServer({ routes: { 'POST /capture': fail(400, 'Unknown source') } });
    await expect(captureOrQueue('article about sourdough', 'share', key)).rejects.toMatchObject({ status: 400 });
    expect(heldCaptures().map((h) => h.key)).toEqual([key]);
  });

  it('released, it is sent with the queue; discarded, it is gone', async () => {
    const kept = holdCapture('keep this', 'share');
    const gone = holdCapture('throw this away', 'share');
    expect(releaseHeld(kept)).toMatchObject({ text: 'keep this', key: kept });
    expect(releaseHeld('unknown')).toBeNull();
    dropHeld(gone);
    const server = installFakeServer({ routes: { 'POST /capture': envelope() } });
    expect(await flushCaptureQueue()).toBe(1);
    expect(server.calls.map((c) => c.body.text)).toEqual(['keep this']);
    expect(queuedCaptures()).toEqual([]);
  });

  it('nothing is held for empty text, a full queue or a device that cannot store it', () => {
    expect(holdCapture('   ', 'share')).toBeNull();
    queue(...Array.from({ length: 100 }, (_, i) => entry(`n${i}`, `k${i}`)));
    expect(holdCapture('one more', 'share')).toBeNull();
    localStorage.clear();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    expect(holdCapture('one more', 'share')).toBeNull();
  });

  it('storage that fails while releasing or discarding is not an error', () => {
    const key = holdCapture('keep this', 'share');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    expect(releaseHeld(key)).toBeNull();
    expect(() => dropHeld(key)).not.toThrow();
  });
});
