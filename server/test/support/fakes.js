// Fake HTTP dependencies for component tests: a stand-in for Ollama, Whisper,
// a calendar feed, a CalDAV server or a buddy's Flow instance. Each test sets
// exactly what the dependency answers, so failures (500s, garbage, timeouts)
// can be produced on demand. Integration tests use the real services instead.
import http from 'node:http';

/**
 * routes: { 'METHOD /path': handler }, where handler is a reply object
 * { status = 200, headers, json | body, hang } or (req) => reply. A route
 * ending in * matches any path with that prefix. Unknown routes → 404.
 * Every request is recorded in `calls`.
 */
export async function startFake(routes = {}) {
  let table = { ...routes };
  const lookup = (key) => table[key] ?? Object.entries(table)
    .find(([k]) => k.endsWith('*') && key.startsWith(k.slice(0, -1)))?.[1];
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const text = raw.toString('utf8');
    let json;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    const path = new URL(req.url, 'http://fake').pathname;
    const call = { method: req.method, path, headers: req.headers, raw, text, json };
    calls.push(call);

    const handler = lookup(`${req.method} ${path}`);
    const reply = typeof handler === 'function' ? await handler(call) : handler;
    if (!reply) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      return;
    }
    if (reply.hang) return; // never answer: for timeout tests
    const status = reply.status ?? 200;
    if (reply.json !== undefined) {
      res.writeHead(status, { 'Content-Type': 'application/json', ...reply.headers }).end(JSON.stringify(reply.json));
    } else {
      res.writeHead(status, reply.headers || {}).end(reply.body ?? '');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  // Never what holds the test process open (see startServer in server.js).
  server.unref();
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    calls,
    /** Replace or add a route. */
    on(route, handler) { table[route] = handler; },
    /** Forget recorded calls and go back to the routes given at start. */
    reset() { calls.length = 0; table = { ...routes }; },
    stop: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

/** A URL nothing listens on (port 9 = discard, closed on CI and dev machines). */
export const UNREACHABLE = 'http://127.0.0.1:9';

/**
 * A Home Assistant as Flow assumes it to be (docs/HOME_ASSISTANT.md §5): it answers the ping and the
 * list of services, and keeps what each notify call would show, by tag (a second with the same tag
 * replaces the first; `clear_notification` removes it). `answer` is what every request gets now:
 * 'ok', 'down' (502), 'refuse' (401), 'missing' (the phone is gone: a notify is 404 and the list of
 * services lacks it; the ping answers), 'echo' (a proxy that fails with 500 and repeats the request's
 * Authorization header and body in its answer) or 'hang'. With `token`, any other token is
 * refused (401); a notify service it does not list is not found (404).
 * → startFake's handle + { shown (tag → the last notification shown), notifications (every notify
 *   body that was not a clear), clears (tags asked to clear), spoken (what a satellite was asked to say), set(answer) }
 */
export async function fakeHomeAssistant({ services = ['mobile_app_pixel_9'], token = null } = {}) {
  let answer = 'ok';
  const shown = new Map();
  const notifications = [];
  const clears = [];
  const spoken = [];
  const reply = (ok, call, { notifies = false } = {}) => {
    if (answer === 'hang') return { hang: true };
    if (token !== null && call.headers.authorization !== `Bearer ${token}`) return { status: 401, json: { message: 'Unauthorized' } };
    if (answer === 'down') return { status: 502, body: 'Bad Gateway' };
    if (answer === 'echo') return { status: 500, json: { message: `Refused: ${call.headers.authorization}`, request: call.text } };
    if (answer === 'refuse') return { status: 401, json: { message: 'Unauthorized' } };
    if (answer === 'missing' && notifies) return { status: 404, json: { message: 'Service not found.' } };
    return ok();
  };
  const listed = () => (answer === 'missing' ? [] : services);
  const fake = await startFake({
    'GET /api/': (call) => reply(() => ({ json: { message: 'API running.' } }), call),
    'GET /api/services': (call) => reply(() => ({ json: [{ domain: 'notify', services: Object.fromEntries([...listed(), 'persistent_notification'].map((s) => [s, {}])) }] }), call),
    'POST /api/services/notify/*': (call) => reply(() => {
      if (!services.includes(call.path.split('/').pop())) return { status: 400, json: { message: 'Service not found.' } };
      const body = call.json ?? {};
      if (body.message === 'clear_notification') {
        clears.push(body.data?.tag);
        shown.delete(body.data?.tag);
      } else {
        notifications.push(body);
        shown.set(body.data?.tag, body);
      }
      return { json: [] };
    }, call, { notifies: true }),
    'POST /api/services/assist_satellite/announce': (call) => reply(() => {
      spoken.push(call.json);
      return { json: [] };
    }, call),
  });
  return {
    ...fake, shown, notifications, clears, spoken,
    set(next) { answer = next; },
  };
}
