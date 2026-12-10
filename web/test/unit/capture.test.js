import { describe, it, expect } from 'vitest';
import { sendCapture, newKey } from '../../src/capture.js';
import { installFakeServer, fail } from '../fakeServer.js';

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
