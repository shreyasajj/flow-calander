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
