// A tiny in-memory stand-in for the Flow API, installed as global fetch.
// Component tests check what the UI sends and renders; the real server is
// covered by server/test/integration.
import { vi } from 'vitest';

export const H = 60 * 60 * 1000;

export function sampleData(now = Date.now()) {
  const tasks = [
    { id: 't1', title: 'Write report', status: 'todo', priority: 'high', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, project_id: 'p1', description: '' },
    { id: 't2', title: 'Mow the lawn', status: 'todo', priority: 'low', category: 'personal', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: now + 2 * H, project_id: null, description: '' },
    { id: 't3', title: 'Old chore', status: 'done', priority: 'medium', category: 'work', duration_minutes: 30, min_chunk_minutes: 30, deadline_ts: null, project_id: null, description: '' },
  ];
  const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '09:00', end: '17:00' }]));
  return {
    tasks,
    projects: [{ id: 'p1', name: 'Launch', color: '#6c5ce7' }],
    events: [],
    schedule: {
      blocks: [{ id: 'b1', task_id: 't1', start_ts: now + H, end_ts: now + 2 * H }],
      health: { t1: { atRisk: false, unscheduledMinutes: 0 }, t2: { atRisk: true, unscheduledMinutes: 60, missesDeadline: false } },
    },
    settings: {
      horizonDays: 14, workHours: hours, personalHours: hours, ollama: { url: '', model: '' }, whisper: { url: '', model: '' },
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, autoTimeZone: true,
    },
    buddies: [],
    notifications: [{ id: 'n1', message: 'Bob added a task', kind: 'success', read: 0, created_at: now }],
    inbox: { captures: [], counts: { pending: 0, open_items: 0 } },
  };
}

/**
 * Install a fake fetch. `routes` maps "METHOD /path" (path after /api) to a
 * value or (req) => value | Response. Unmatched requests → 404.
 */
export function installFakeServer({ data = sampleData(), routes = {}, authRequired = false } = {}) {
  const calls = [];
  const defaults = {
    'GET /auth': { required: authRequired },
    'GET /tasks': () => data.tasks,
    'GET /projects': () => data.projects,
    'GET /events': () => data.events,
    'GET /schedule': () => data.schedule,
    'GET /settings': () => data.settings,
    'GET /buddies': () => data.buddies,
    'GET /notifications': () => data.notifications,
    'GET /captures': () => data.inbox,
    'GET /sources': [],
    'GET /feed-info': { token: 'feedtoken' },
    'GET /tokens': [],
    // Since P3 the server says whether anything changed; `data.revision` moves it in a test.
    'GET /revision': () => ({ revision: data.revision ?? 1 }),
  };
  const table = { ...defaults, ...routes };
  const fetchMock = vi.fn(async (input, init = {}) => {
    const url = new URL(String(input), 'http://ui.test');
    const method = (init.method || 'GET').toUpperCase();
    const apiPath = url.pathname.replace(/^\/api/, '');
    let body = init.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* raw */ } }
    const req = { method, url: url.href, path: apiPath, headers: init.headers || {}, body };
    calls.push(req);
    const handler = table[`${method} ${apiPath}`];
    if (handler === undefined) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    const out = typeof handler === 'function' ? await handler(req) : handler;
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, data, fetch: fetchMock };
}

/** A route handler that answers with an API error, e.g. fail(400, 'Title is required'). */
export const fail = (status, error) => () =>
  new Response(JSON.stringify({ error }), { status, headers: { 'Content-Type': 'application/json' } });

/** A route handler that behaves like a dropped connection (fetch rejects). */
export const offline = () => () => { throw new TypeError('Failed to fetch'); };
