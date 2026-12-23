// The routes the real server registers, read from Express's own router stack (tokens.test.js,
// journal.test.js: every route is in their tables).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** Public paths below /api: they authenticate themselves or are open. */
export const PUBLIC = /^\/api\/(health|auth|auth\/.*|federation\/.*|feed\/.*)$/;

/**
 * The routes in an Express router stack: those added with app.<method>, app.all, app.route or a
 * mounted Router. Self-contained, so its source also runs in the child process below.
 * → [{ method: 'GET' | … | 'ALL', path, regexp }]; a pattern route's path is its source.
 */
export function walkRoutes(stack, prefix = '') {
  const found = [];
  for (const layer of stack) {
    for (const p of [layer.rawPath].flat()) {
      const full = typeof p === 'string' ? prefix + (p === '/' ? '' : p) : null;
      if (layer.route) {
        for (const m of Object.keys(layer.route.methods)) {
          found.push({ method: m === '_all' ? 'ALL' : m.toUpperCase(), path: full ?? String(p), regexp: full === null });
        }
      } else if (Array.isArray(layer.handle?.stack)) {
        found.push(...walkRoutes(layer.handle.stack, full ?? prefix));
      }
    }
  }
  return found;
}

/**
 * Every route the real app registers, read from Express's own router stack: the server is loaded
 * in a child process whose app.listen() walks the stack and prints it instead of listening. OIDC
 * is configured so its routes are registered too.
 */
export function expressRoutes() {
  const script = `
    import express from 'express';
    ${walkRoutes.toString()}
    express.application.listen = function listRoutes() {
      process.stdout.write(JSON.stringify(walkRoutes(this.router.stack)));
      process.exit(0);
    };
    await import(${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, '../../src/index.js')).href)});
  `;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-routes-'));
  try {
    const { NODE_TEST_CONTEXT, NODE_OPTIONS, ...env } = process.env;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.resolve(import.meta.dirname, '../..'),
      env: {
        ...env, TZ: 'UTC', DATA_DIR: dir, PORT: '0', HOST: '127.0.0.1', APP_PASSWORD: 'x',
        OIDC_ISSUER: 'https://127.0.0.1:9', OIDC_CLIENT_ID: 'flow', OIDC_CLIENT_SECRET: 'secret',
        OIDC_REDIRECT_URI: 'https://flow.example.com/api/auth/oidc/callback',
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return JSON.parse(out.toString());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Every route below /api that is not public, as 'METHOD /path below /api' with parameters as x. */
export function registeredRoutes(routes = expressRoutes()) {
  return [...new Set(routes.filter((r) => !r.regexp && /^\/api(\/|$)/i.test(r.path) && !PUBLIC.test(r.path))
    .map((r) => `${r.method} ${r.path.slice(4).replace(/:\w+/g, 'x')}`))].sort();
}
