import { describe, it, expect, vi } from 'vitest';
import { apiUrl, serverOrigin, setServerUrl, getServerUrl, get, post, patch, put, del, setJournalListener } from '../../src/api.js';
import { installFakeServer, fail } from '../fakeServer.js';

describe('api client', () => {
  it('uses same-origin /api when no server is configured', () => {
    expect(getServerUrl()).toBe('');
    expect(apiUrl('/tasks')).toBe('/api/tasks');
    expect(serverOrigin()).toBe(window.location.origin);
  });

  it('targets the configured server, without trailing slashes', () => {
    setServerUrl('https://flow.example.com///');
    expect(apiUrl('/tasks')).toBe('https://flow.example.com/api/tasks');
    expect(serverOrigin()).toBe('https://flow.example.com');
    setServerUrl('');
    expect(getServerUrl()).toBe('');
  });

  it('sends the auth token and clears it on 401', async () => {
    localStorage.setItem('flow_token', 'secret');
    const { calls } = installFakeServer({ routes: { 'GET /tasks': () => new Response('{}', { status: 401 }) } });
    const onUnauthorized = vi.fn();
    window.addEventListener('flow:unauthorized', onUnauthorized);
    await expect(get('/tasks')).rejects.toMatchObject({ message: 'Unauthorized', status: 401 });
    expect(calls[0].headers['x-auth-token']).toBe('secret');
    expect(localStorage.getItem('flow_token')).toBeNull();
    expect(onUnauthorized).toHaveBeenCalledOnce();
    window.removeEventListener('flow:unauthorized', onUnauthorized);
  });

  it('an error names the fields the server refused', async () => {
    installFakeServer({ routes: { 'POST /capture': () => new Response(JSON.stringify({ error: 'bad', fields: { text: 'too_long' } }), { status: 400 }) } });
    await expect(post('/capture', {})).rejects.toMatchObject({ status: 400, fields: { text: 'too_long' } });
  });

  it('a conflict carries the row the server has now', async () => {
    const current = { id: 't1', title: 'Changed elsewhere', version: 3 };
    installFakeServer({ routes: { 'PATCH /tasks/t1': () => new Response(JSON.stringify({ error: 'This task was changed somewhere else', code: 'conflict', current }), { status: 409 }) } });
    const error = await patch('/tasks/t1', { title: 'Mine', version: 2 }).catch((e) => e);
    expect(error).toMatchObject({ message: 'This task was changed somewhere else', status: 409, code: 'conflict', current });
  });

  it('surfaces server error messages', async () => {
    installFakeServer({ routes: { 'GET /tasks': () => new Response(JSON.stringify({ error: 'Title is required' }), { status: 400 }) } });
    await expect(get('/tasks')).rejects.toThrow('Title is required');
  });

  it('a failed request reports its HTTP status', async () => {
    installFakeServer({ routes: { 'POST /x': fail(502, 'Could not reach the AI model') } });
    const error = await post('/x', {}).catch((e) => e);
    expect(error.message).toBe('Could not reach the AI model');
    expect(error.status).toBe(502);
  });

  it('falls back to the status code when the error body is not JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>Bad gateway</html>', { status: 502 })));
    await expect(get('/tasks')).rejects.toThrow('Request failed (502)');
  });

  it('lets network failures through so callers can go offline', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await expect(get('/tasks')).rejects.toBeInstanceOf(TypeError);
  });

  it('post, patch, put and del send their method and JSON body, and return the reply', async () => {
    const echo = (req) => ({ method: req.method, body: req.body ?? null });
    const { calls } = installFakeServer({ routes: { 'POST /tasks': echo, 'PATCH /tasks/t1': echo, 'PUT /settings': echo, 'DELETE /tasks/t1': echo } });
    expect(await post('/tasks', { title: 'A' })).toEqual({ method: 'POST', body: { title: 'A' } });
    expect(await patch('/tasks/t1', { status: 'done' })).toEqual({ method: 'PATCH', body: { status: 'done' } });
    expect(await put('/settings', { horizonDays: 7 })).toEqual({ method: 'PUT', body: { horizonDays: 7 } });
    expect(await del('/tasks/t1')).toEqual({ method: 'DELETE', body: null });
    expect(calls.every((c) => c.headers['Content-Type'] === 'application/json')).toBe(true);
  });

  it('one listener hears every write that can be taken back, and nothing else (a server from 6a on)', async () => {
    const line = (undoable) => ({ id: 'j1', summary: '‘Report’ deleted', undoable });
    installFakeServer({ routes: {
      'DELETE /tasks/t1': { ok: true, journal: line(true) },
      'PUT /settings': { settings: {}, journal: line(false) },
      'POST /tasks': { task: { id: 't2' }, journal: null },
      'PATCH /tasks/t2': { task: { id: 't2' } }, // a server before 6a: no journal at all
      'GET /journal': { entries: [], more: false, journal: line(true) }, // a read is never an act
      'POST /journal/j9/undo': () => new Response(JSON.stringify({ error: 'This was already taken back', code: 'already_undone' }), { status: 409 }),
    } });
    const heard = vi.fn();
    setJournalListener(heard);
    await del('/tasks/t1');
    await put('/settings', {});
    await post('/tasks', {});
    await patch('/tasks/t2', {});
    await get('/journal');
    await post('/journal/j9/undo').catch(() => {});
    expect(heard.mock.calls).toEqual([[line(true)]]);
    setJournalListener(null);
    await del('/tasks/t1');
    expect(heard).toHaveBeenCalledOnce();
  });
});
