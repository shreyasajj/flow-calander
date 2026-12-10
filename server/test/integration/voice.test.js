// Integration: the voice front door end to end on a real server with no AI model running. Signs
// in, creates a token, speaks through it with the Home Assistant check script, and revokes it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { startServer } from './helpers.js';

const serverDir = path.resolve(import.meta.dirname, '../..');
let server;
after(() => server?.stop());

const runCheck = (url, token) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['scripts/ha-check.mjs'], { cwd: serverDir, env: { FLOW_URL: url, FLOW_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.on('exit', (code) => resolve({ code, stdout }));
});

test('sign in, create a token, speak through it, be refused outside its scope, revoke it', async () => {
  // No model anywhere: a thought must still be saved and said to be saved.
  server = await startServer({ APP_PASSWORD: 'voice-it-secret', OLLAMA_URL: 'http://127.0.0.1:9' });
  const login = await server.api('/auth/login', { method: 'POST', body: { password: 'voice-it-secret' }, auth: false });
  assert.equal(login.status, 200);
  const session = { 'x-auth-token': login.data.token };
  const created = await server.api('/tokens', { method: 'POST', body: { name: 'Home Assistant', scopes: ['say', 'read', 'signals', 'notify'] }, auth: false, headers: session });
  assert.equal(created.status, 200);

  const run = await runCheck(server.url, created.data.token);
  assert.equal(run.code, 0, run.stdout);
  assert.match(run.stdout, /^ok +3 .*Saved/m);

  const captures = (await server.api('/captures', { auth: false, headers: session })).data.captures;
  assert.equal(captures.filter((c) => c.text === 'Home Assistant check: remember to water the plants').length, 1);

  assert.equal((await server.api(`/tokens/${created.data.id}`, { method: 'DELETE', auth: false, headers: session })).status, 200);
  const revoked = await runCheck(server.url, created.data.token);
  assert.equal(revoked.code, 1);
  assert.match(revoked.stdout, /^FAILED +1 .*401/m);
});
