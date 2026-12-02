// Integration-test helpers: a real Flow server plus real peer services.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freePort, waitFor } from '../support/server.js';

export * from '../support/server.js';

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
