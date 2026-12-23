// Starts a real Flow server process with its own fresh SQLite database.
// Shared by the component tests (server + fake dependencies) and the
// integration tests (server + real dependencies).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export async function waitFor(fn, { timeout = 15000, interval = 100, what = 'condition' } = {}) {
  // Elapsed time, not the clock: a wait is measured on the monotonic timer.
  const deadline = performance.now() + timeout;
  let lastErr;
  while (performance.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`Timed out waiting for ${what}${lastErr ? `: ${lastErr.message}` : ''}`);
}

/**
 * Start a real Flow server. With `dataDir`, it uses (and keeps) that data
 * directory, so a test can restart a server on the same database.
 *
 * A new database has day shape on (P4). Unless `dayShape` is true, a database that has not said
 * (no day_shape row: a new one) has it turned off before the first request, as on a database from
 * before P4, so the tests of what came before keep testing exactly that; the tests of day shape
 * ask for it. A database that has said (an upgraded one, or a restart) is left as it is.
 */
export async function startServer(env = {}, { dataDir: keptDir, dayShape = false } = {}) {
  const dataDir = keptDir || fs.mkdtempSync(path.join(os.tmpdir(), 'flow-test-'));
  const logs = [];
  // Don't leak the test runner's own context into the server process.
  const { NODE_TEST_CONTEXT, NODE_OPTIONS, ...baseEnv } = process.env;
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: serverDir,
    // Port 0 + loopback: the server binds a free port itself (no find-then-bind race).
    env: { ...baseEnv, TZ: 'UTC', DATA_DIR: dataDir, PORT: '0', HOST: '127.0.0.1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => logs.push(String(d)));
  child.stderr.on('data', (d) => logs.push(String(d)));
  child.on('exit', (code, signal) => logs.push(`[flow server exited code=${code} signal=${signal}]\n`));
  // The server must never hold the test process open, nor outlive it. When every test of a file is
  // filtered out (--test-name-pattern), node:test runs the file's `after` hooks before an async
  // `before` has finished starting the server: `stop` is then never called on it. So the child and
  // its pipes do not keep the process alive (stop takes them back), and it is killed on exit.
  const holds = [child, child.stdout, child.stderr];
  for (const h of holds) h.unref();
  const killOnExit = () => child.kill('SIGKILL');
  process.once('exit', killOnExit);

  let port;
  try {
    // A server that exits (for example, refusing its database) is reported at once, not after the timeout.
    port = await waitFor(() => (child.exitCode !== null ? 'exited'
      : Number(logs.join('').match(/running on http:\/\/localhost:(\d+)/)?.[1]) || null), { what: 'Flow server to start' });
    if (port === 'exited') throw new Error('server exited during startup');
  } catch (e) {
    child.kill('SIGKILL');
    throw new Error(`${e.message}\n${logs.join('')}`, { cause: e });
  }
  const url = `http://127.0.0.1:${port}`;
  if (!dayShape) {
    // Straight into the table, beside the running server (WAL): no request, no replan, no revision.
    const db = new Database(path.join(dataDir, 'flow.db'));
    try {
      db.prepare("INSERT OR IGNORE INTO profile (key, value, source, updated_at) VALUES ('day_shape', 'false', 'migrated', 0)").run();
    } finally {
      db.close();
    }
  }

  let token = null;
  const api = async (p, { method = 'GET', body, headers = {}, auth = true } = {}) => {
    const res = await fetch(`${url}/api${p}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(auth && token ? { 'x-auth-token': token } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, headers: res.headers, data };
  };

  const health = await fetch(`${url}/api/health`).then((r) => r.json());
  if (health.app !== 'flow-calendar') throw new Error(`Port ${port} is not our Flow server`);

  // Sign in the way a client does: the token is whatever the login answers.
  if (env.APP_PASSWORD) {
    const login = await api('/auth/login', { method: 'POST', body: { password: env.APP_PASSWORD }, auth: false });
    if (login.status !== 200 || !login.data?.token) {
      child.kill('SIGKILL');
      throw new Error(`Signing in to the test server failed (${login.status})\n${logs.join('')}`);
    }
    token = login.data.token;
  }

  return {
    url,
    port,
    api,
    logs,
    dataDir,
    setToken: (t) => { token = t; },
    async stop() {
      process.removeListener('exit', killOnExit);
      if (child.exitCode === null) {
        for (const h of holds) h.ref();
        const exited = new Promise((r) => child.once('exit', r));
        child.kill('SIGTERM');
        await exited;
      }
      if (!keptDir) fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/**
 * Wait until nothing in the server can move the revision by itself: no capture queued, retried or
 * being sorted (GET /api/status `captures.pending`), and the start-up tick's nudge pass done (kv
 * `nudges_armed_at`, read beside the server). A test that reads the revision, makes a call and
 * expects it unmoved awaits this before its first read, on a server whose tick (TICK_MS) is longer
 * than its file's run. Throws, naming what is still moving, after `timeout`.
 */
export async function settled(server, { timeout = 15000 } = {}) {
  let last = '';
  try {
    await waitFor(async () => {
      const { data } = await server.api('/status');
      const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
      let armed;
      try {
        armed = db.prepare("SELECT 1 FROM kv WHERE key = 'nudges_armed_at'").get();
      } finally {
        db.close();
      }
      last = `${data.captures.pending} capture(s) queued (last error: ${data.captures.last_error}); start-up pass ${armed ? 'done' : 'not done'}`;
      return data.captures.pending === 0 && Boolean(armed);
    }, { timeout, interval: 50, what: 'the server to settle' });
  } catch (e) {
    // What the server said failed (a tick's job, a nudge pass), so a run that cannot be repeated still names it.
    const failed = server.logs.join('').split('\n').filter((l) => l.includes('failed')).join('; ');
    throw new Error(`${e.message}: ${last}${failed && `; the server said: ${failed}`}`, { cause: e });
  }
}

/**
 * After a test: drop every capture not yet sorted, waiting or being sorted (written beside the
 * server; one deleted while the model thinks writes nothing, capture.js), until none is left, then
 * wait for the start-up pass (settled). A thought left queued by one test (a retry backing off, a
 * capture sent with wait_ms 0) is otherwise sorted while a later test counts the journal or the
 * model's calls, and its `capture.sort` line lands in that count.
 */
export async function quiet(server) {
  // Again until none is left: one the loop picked up between the purge and the reading.
  await waitFor(async () => {
    const db = new Database(path.join(server.dataDir, 'flow.db'));
    try {
      db.prepare("DELETE FROM captures WHERE status != 'processed'").run();
    } finally {
      db.close();
    }
    return (await server.api('/status')).data.captures.pending === 0;
  }, { timeout: 15000, interval: 50, what: 'no capture left to sort' });
  await settled(server);
}

/**
 * What can move the revision, read beside the server: kv, the journal, the plans, the captures and
 * the nudges. Taken with the first reading of the revision, so a test that finds it moved can name
 * what moved it (a call that must move nothing; the tick and the capture loop run beside it).
 */
export function movers(server) {
  const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
  try {
    return {
      kv: Object.fromEntries(db.prepare('SELECT key, value FROM kv').all().map((r) => [r.key, r.value])),
      journal: db.prepare('SELECT id, actor, verb, summary FROM journal ORDER BY ts, rowid').all(),
      plans: db.prepare('SELECT id, reason, created_at FROM plans').all(),
      captures: db.prepare('SELECT id, status, attempts, processed_at FROM captures').all(),
      nudges: db.prepare('SELECT id, key, status, updated_at FROM nudges').all(),
    };
  } finally {
    db.close();
  }
}

/** What differs between two readings of movers(), in words; '' when nothing does. */
export function whatMoved(a, b) {
  const kv = [...new Set([...Object.keys(a.kv), ...Object.keys(b.kv)])].filter((k) => a.kv[k] !== b.kv[k]).map((k) => `${k}: ${a.kv[k]} → ${b.kv[k]}`);
  const fresh = (x, y) => y.filter((r) => !x.some((o) => JSON.stringify(o) === JSON.stringify(r)));
  const parts = [
    kv.length && `kv ${kv.join(', ')}`,
    fresh(a.journal, b.journal).length && `journal ${JSON.stringify(fresh(a.journal, b.journal))}`,
    fresh(a.plans, b.plans).length && `plans ${JSON.stringify(fresh(a.plans, b.plans))}`,
    fresh(a.captures, b.captures).length && `captures ${JSON.stringify(fresh(a.captures, b.captures))}`,
    fresh(a.nudges, b.nudges).length && `nudges ${JSON.stringify(fresh(a.nudges, b.nudges))}`,
  ];
  return parts.filter(Boolean).join('; ');
}

/** Tasks the seed data creates on a fresh database; most tests clear them. */
export async function clearSeed(server) {
  const { data: tasks } = await server.api('/tasks');
  for (const t of tasks) await server.api(`/tasks/${t.id}`, { method: 'DELETE' });
}

export const overlaps = (a, b) => a.start_ts < b.end_ts && b.start_ts < a.end_ts;
