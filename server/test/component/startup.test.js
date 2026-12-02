// Component: what happens when the server restarts on an existing database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, waitFor } from '../support/server.js';
import { startFake } from '../support/fakes.js';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'flow-restart-'));

test('restarting keeps your data and does not add the sample tasks again', async () => {
  const dataDir = tempDir();
  let server = await startServer({}, { dataDir });
  try {
    await server.api('/tasks', { method: 'POST', body: { title: 'Survives restarts' } });
    const before = (await server.api('/tasks')).data.map((t) => t.title).sort();
    await server.stop();
    server = await startServer({}, { dataDir });
    assert.deepEqual((await server.api('/tasks')).data.map((t) => t.title).sort(), before);
  } finally {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('on startup, calendars sync and blocks that failed to push are pushed', async () => {
  const dataDir = tempDir();
  const cal = await startFake({ 'REPORT /dav/home': { status: 207, body: '<d:multistatus xmlns:d="DAV:"/>' }, 'PUT /dav/home/*': { status: 503 } });
  let server = await startServer({}, { dataDir });
  try {
    await server.api('/tasks', { method: 'POST', body: { title: 'Push me later', duration_minutes: 30 } });
    const { data } = await server.api('/sources', { method: 'POST', body: { name: 'Home', type: 'caldav', url: `${cal.url}/dav/home`, push_enabled: true } });
    assert.equal(data.push.ok, false, 'the first push fails');
    await server.stop();

    cal.reset();
    cal.on('PUT /dav/home/*', { status: 201 });
    server = await startServer({}, { dataDir });
    await waitFor(() => cal.calls.some((c) => c.method === 'PUT' && /SUMMARY:Push me later · Flow/.test(c.text)) || null, { what: 'the startup push' });
    assert.ok(cal.calls.some((c) => c.method === 'REPORT'), 'the calendar was synced too');
  } finally {
    await server.stop();
    await cal.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('settings saved by an older version get defaults for newer options', async () => {
  const dataDir = tempDir();
  let server = await startServer({}, { dataDir });
  try {
    await server.stop();
    const db = new Database(path.join(dataDir, 'flow.db'));
    db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify({ horizonDays: 9 }));
    db.close();
    server = await startServer({}, { dataDir });
    const { data } = await server.api('/settings');
    assert.equal(data.horizonDays, 9);
    assert.equal(data.workHours.mon.start, '09:00');
    assert.equal(data.personalHours.sat.enabled, true);
    assert.equal(data.whisper.model, 'whisper-1');
    assert.match(data.ollama.url, /^http/);
  } finally {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
