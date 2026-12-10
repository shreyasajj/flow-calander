// Component: what happens when the server restarts on an existing database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, waitFor } from '../support/server.js';
import { startFake } from '../support/fakes.js';
import baseline from '../../src/migrations/001-baseline.js';
import { MIGRATIONS } from '../../src/migrations/index.js';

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

test('a database from before migrations is adopted with its data', async () => {
  const dataDir = tempDir();
  // What the server wrote before it had migrations: the tables, no schema_migrations.
  const old = new Database(path.join(dataDir, 'flow.db'));
  old.pragma('journal_mode = WAL');
  baseline.up(old);
  old.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t-old', 'Written by the old version', 1)").run();
  old.prepare("INSERT INTO settings (key, value) VALUES ('seeded', '1')").run();
  old.close();
  const server = await startServer({}, { dataDir });
  try {
    assert.deepEqual((await server.api('/tasks')).data.map((t) => t.title), ['Written by the old version']);
    const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
    assert.deepEqual(db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((r) => r.version),
      MIGRATIONS.map((m) => m.version));
    db.close();
    const backups = fs.readdirSync(path.join(dataDir, 'backups'));
    assert.equal(backups.length, 1);
    assert.match(backups[0], /^flow-pre-v1-\d+\.db$/);
    const copy = new Database(path.join(dataDir, 'backups', backups[0]), { readonly: true });
    assert.equal(copy.prepare("SELECT title FROM tasks WHERE id = 't-old'").get().title, 'Written by the old version');
    copy.close();
  } finally {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the server refuses a database from a newer version', async () => {
  const dataDir = tempDir();
  try {
    const first = await startServer({}, { dataDir });
    await first.stop();
    const db = new Database(path.join(dataDir, 'flow.db'));
    db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (999, 'future', 0)").run();
    db.close();
    await assert.rejects(startServer({}, { dataDir }), /newer Flow \(schema 999\)/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a restart with nothing to migrate makes no backup', async () => {
  const dataDir = tempDir();
  const backups = () => (fs.existsSync(path.join(dataDir, 'backups')) ? fs.readdirSync(path.join(dataDir, 'backups')).length : 0);
  let server = await startServer({}, { dataDir });
  try {
    await server.stop();
    const before = backups();
    server = await startServer({}, { dataDir });
    assert.equal(backups(), before);
  } finally {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
