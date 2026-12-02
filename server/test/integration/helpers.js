// Integration-test helpers: everything here is real — a real Flow server
// process with its own SQLite file, real HTTP, real peer services.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  const deadline = Date.now() + timeout;
  let lastErr;
  while (Date.now() < deadline) {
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

/** Start a real Flow server. Returns { url, api, stop, logs }. */
export async function startServer(env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-it-'));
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

  let port;
  try {
    port = await waitFor(() => {
      if (child.exitCode !== null) throw new Error('server exited during startup');
      return Number(logs.join('').match(/running on http:\/\/localhost:(\d+)/)?.[1]) || null;
    }, { what: 'Flow server to start' });
  } catch (e) {
    child.kill('SIGKILL');
    throw new Error(`${e.message}\n${logs.join('')}`);
  }
  const url = `http://127.0.0.1:${port}`;

  let token = env.APP_PASSWORD || null;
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

  return {
    url,
    port,
    api,
    logs,
    setToken: (t) => { token = t; },
    async stop() {
      if (child.exitCode === null) {
        const exited = new Promise((r) => child.once('exit', r));
        child.kill('SIGTERM');
        await exited;
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** Tasks the seed data creates on a fresh database; most tests clear them. */
export async function clearSeed(server) {
  const { data: tasks } = await server.api('/tasks');
  for (const t of tasks) await server.api(`/tasks/${t.id}`, { method: 'DELETE' });
}

/**
 * A real CalDAV server. Uses RADICALE_URL if set (e.g. a CI service), otherwise
 * starts the `radicale` binary (pip install radicale) on a free port.
 * Returns null when neither is available so the suite can skip.
 */
export async function startRadicale() {
  if (process.env.RADICALE_URL) return { url: process.env.RADICALE_URL.replace(/\/+$/, ''), stop: async () => {} };
  const bin = process.env.RADICALE_BIN || 'radicale';
  if (spawnSync(bin, ['--version']).status !== 0) return null;
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-radicale-'));
  const port = await freePort();
  const child = spawn(bin, [
    '--server-hosts', `127.0.0.1:${port}`,
    '--auth-type', 'none',
    '--rights-type', 'authenticated',
    '--storage-filesystem-folder', storage,
  ], { stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}`;
  await waitFor(async () => (await fetch(`${url}/.web/`)).status < 500, { what: 'Radicale to start' });
  return {
    url,
    async stop() {
      child.kill('SIGTERM');
      fs.rmSync(storage, { recursive: true, force: true });
    },
  };
}

export const overlaps = (a, b) => a.start_ts < b.end_ts && b.start_ts < a.end_ts;
