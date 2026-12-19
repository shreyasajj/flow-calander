// Component: what happens when the server restarts on an existing database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, waitFor } from '../support/server.js';
import { pinnedClock, MONDAY_9 } from '../support/clock.js';
import { startFake } from '../support/fakes.js';
import baseline from '../../src/migrations/001-baseline.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { migrate } from '../../src/migrate.js';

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

/**
 * Stop `server` and start again on a database an earlier version left: schema 6 (before the hours
 * became day profiles), holding the settings row `app` as that version stored it.
 */
async function withStoredSettings(dataDir, server, stored) {
  await server.stop();
  for (const file of ['flow.db', 'flow.db-wal', 'flow.db-shm']) fs.rmSync(path.join(dataDir, file), { force: true });
  const db = new Database(path.join(dataDir, 'flow.db'));
  migrate(db, MIGRATIONS.slice(0, 6));
  db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?)").run(JSON.stringify(stored));
  db.close();
  return startServer({}, { dataDir });
}
const storedSettings = (dataDir) => {
  const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
  const row = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'app'").get().value);
  db.close();
  return row;
};

test('a key an older version stored is not returned and not lost', async () => {
  const dataDir = tempDir();
  let server = await startServer({}, { dataDir });
  try {
    server = await withStoredSettings(dataDir, server, { horizonDays: 9, theme: 'dark', ollama: { model: 'big', key: 'kept' } });
    const { data } = await server.api('/settings');
    assert.equal(data.theme, undefined);
    assert.deepEqual(Object.keys(data.ollama).sort(), ['model', 'url']);
    assert.equal((await server.api('/settings', { method: 'PUT', body: { horizonDays: 10 } })).status, 200);
    const row = storedSettings(dataDir);
    assert.equal(row.horizonDays, 10);
    assert.equal(row.theme, 'dark', 'still in the row, unread');
    assert.equal(row.ollama.key, 'kept');
  } finally {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('settings an earlier version stored that cannot be read are served safely, and the owner is told which', async () => {
  const dataDir = tempDir();
  let server = await startServer({}, { dataDir });
  try {
    // Accepted before validation: a day without times stopped every plan; a horizon that is not a number planned nothing.
    server = await withStoredSettings(dataDir, server, {
      horizonDays: 'soon', workHours: { mon: { enabled: true }, tue: { enabled: true, start: '08:00', end: '16:00' } }, theme: 'dark',
    });
    const { data: settings } = await server.api('/settings');
    assert.deepEqual(settings.workHours.mon, { enabled: false, start: '09:00', end: '17:00' });
    assert.deepEqual(settings.workHours.tue, { enabled: true, start: '08:00', end: '16:00' }, 'what could be read is kept');
    assert.equal(settings.horizonDays, 14);
    const notes = (await server.api('/notifications')).data.filter((n) => /could not be read/.test(n.message));
    assert.equal(notes.length, 1);
    assert.match(notes[0].message, /: horizonDays, workHours\.mon\. /);
    assert.equal(notes[0].kind, 'warning');
    // The row now holds what is served; unknown keys stay.
    const row = storedSettings(dataDir);
    assert.deepEqual(row.workHours.mon, settings.workHours.mon);
    assert.equal(row.theme, 'dark');
    // The plan is made, and an older Settings page can save what it was shown.
    const task = (await server.api('/tasks', { method: 'POST', body: { title: 'Planned', duration_minutes: 30 } })).data;
    assert.equal(task.schedule.blocks.filter((b) => b.task_id === task.task.id).length, 1);
    const { workHours, personalHours, horizonDays, ollama, whisper, timeZone, autoTimeZone } = settings;
    assert.equal((await server.api('/settings', { method: 'PUT', body: { workHours, personalHours, horizonDays, ollama, whisper, timeZone, autoTimeZone } })).status, 200);
    // Told once: a restart finds nothing to repair.
    await server.stop();
    server = await startServer({}, { dataDir });
    assert.equal((await server.api('/notifications')).data.filter((n) => /could not be read/.test(n.message)).length, 1);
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
    // The copies before an upgrade; the day's copy (B1) is written beside them by the first tick.
    const backups = fs.readdirSync(path.join(dataDir, 'backups')).filter((f) => f.startsWith('flow-pre-'));
    assert.equal(backups.length, 1);
    assert.match(backups[0], /^flow-pre-v1-\d+\.db$/);
    await waitFor(() => fs.readdirSync(path.join(dataDir, 'backups')).some((f) => /^flow-daily-\d{4}-\d{2}-\d{2}\.db$/.test(f)), { what: 'the day\'s copy' });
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
  // The copies before an upgrade only: the day's copy (B1) is not one.
  const backups = () => (fs.existsSync(path.join(dataDir, 'backups')) ? fs.readdirSync(path.join(dataDir, 'backups')).filter((f) => f.startsWith('flow-pre-')).length : 0);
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

test('the server enforces foreign keys: a day type deleted takes the past dates set to it with it', async () => {
  const dataDir = tempDir();
  const server = await startServer({}, { dataDir });
  try {
    const { data } = await server.api('/day-profiles', { method: 'POST', body: { name: 'Conference', windows: [] } });
    const id = data.profile.id;
    // A date long past set to it, beside the running server (WAL): it does not keep the type in use.
    const side = new Database(path.join(dataDir, 'flow.db'));
    side.prepare("INSERT INTO day_overrides (day, day_profile_id, created_at) VALUES ('2001-01-01', ?, 1)").run(id);
    side.close();
    assert.equal((await server.api(`/day-profiles/${id}`, { method: 'DELETE' })).status, 200);
    // ON DELETE CASCADE ran on the server's own connection: only with foreign keys on.
    const after = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM day_overrides WHERE day = '2001-01-01'").get().n, 0);
    after.close();
  } finally {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('an act left open by a crash is closed at start-up: writes work and record nothing into it', async () => {
  const dataDir = tempDir();
  let server = await startServer({}, { dataDir });
  try {
    await server.stop();
    const side = new Database(path.join(dataDir, 'flow.db'));
    side.prepare("INSERT INTO journal (id, ts, actor, verb, summary) VALUES ('crashed', 1, 'user', 'x', 'x')").run();
    side.prepare("INSERT INTO journal_open (one, entry_id) VALUES (1, 'crashed')").run();
    side.close();
    server = await startServer({}, { dataDir });
    const made = await server.api('/tasks', { method: 'POST', body: { title: 'After the crash' } });
    assert.equal(made.status, 200, JSON.stringify(made.data));
    assert.equal(made.data.journal.undoable, true);
    const after = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM journal_changes WHERE entry_id = 'crashed'").get().n, 0);
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM journal_open').get().n, 0);
    after.close();
  } finally {
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the day\'s job runs once on the first tick and not again that day; on the next day it runs once (R1)', async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const MON = MONDAY_9;
  const dataDir = tempDir();
  const open = (fn) => {
    const db = new Database(path.join(dataDir, 'flow.db'));
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const kv = (key) => open((db) => db.prepare('SELECT value FROM kv WHERE key = ?').get(key)?.value ?? null);
  /** A line past every bound (100 days old), put in while the server is stopped; and the start-up tick's mark taken away. */
  const stale = (id, now) => open((db) => {
    db.prepare("INSERT INTO journal (id, ts, actor, verb, summary) VALUES (?, ?, 'user', 'x', 'x')").run(id, now - 100 * DAY);
    db.prepare("DELETE FROM kv WHERE key = 'nudges_armed_at'").run();
  });
  const line = (id) => open((db) => db.prepare('SELECT id FROM journal WHERE id = ?').get(id)?.id ?? null);
  /** Started at `at`; resolved when its first tick has run every job (the nudges job is the last). */
  const startAt = async (at) => {
    const s = await startServer({ ...pinnedClock(at), TICK_MS: String(60 * 60 * 1000) }, { dataDir });
    await waitFor(() => kv('nudges_armed_at') !== null, { what: 'the first tick' });
    return s;
  };

  let s = await startAt(MON);
  assert.equal(kv('daily_day'), '2030-03-04');
  await s.stop();

  stale('monday-again', MON);
  s = await startAt(MON + 3 * 60 * 60 * 1000);
  assert.equal(line('monday-again'), 'monday-again', 'not run again the same day');
  assert.equal(kv('daily_day'), '2030-03-04');
  await s.stop();

  stale('tuesday', MON + DAY);
  s = await startAt(MON + DAY);
  assert.equal(kv('daily_day'), '2030-03-05');
  assert.deepEqual([line('monday-again'), line('tuesday')], [null, null], 'run once on the next day');
  await s.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('after one start with the clock far ahead, the day\'s job runs again on the right day', async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const dataDir = tempDir();
  const dir = path.join(dataDir, 'backups');
  const marked = () => {
    const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
    try {
      return Boolean(db.prepare("SELECT 1 FROM kv WHERE key = 'nudges_armed_at'").get());
    } finally {
      db.close();
    }
  };
  /** Started at `at`, stopped once its first tick has run every job (the nudges job is the last). */
  const runAt = async (at) => {
    if (fs.existsSync(path.join(dataDir, 'flow.db'))) {
      const db = new Database(path.join(dataDir, 'flow.db'));
      db.prepare("DELETE FROM kv WHERE key = 'nudges_armed_at'").run();
      db.close();
    }
    const s = await startServer({ ...pinnedClock(at), TICK_MS: String(60 * 60 * 1000) }, { dataDir });
    try {
      await waitFor(marked, { what: 'the first tick' });
    } finally {
      await s.stop();
    }
  };
  try {
    await runAt(MONDAY_9 + DAY);
    await runAt(MONDAY_9 + 400 * DAY);
    await runAt(MONDAY_9 + 2 * DAY);
    assert.ok(fs.existsSync(path.join(dir, 'flow-daily-2030-03-06.db')), `Wednesday's copy is written (${fs.readdirSync(dir).join(', ')})`);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the day\'s deletes fail: one line names the kind, and the day is still marked done', async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const dataDir = tempDir();
  const file = path.join(dataDir, 'flow.db');
  const kv = (key) => {
    const db = new Database(file, { readonly: true });
    try {
      return db.prepare('SELECT value FROM kv WHERE key = ?').get(key)?.value ?? null;
    } finally {
      db.close();
    }
  };
  let s = await startServer({ ...pinnedClock(MONDAY_9), TICK_MS: String(60 * 60 * 1000) }, { dataDir });
  try {
    await waitFor(() => kv('nudges_armed_at') !== null, { what: 'the first tick' });
    await s.stop();
    // A line past every bound, and a delete of it that cannot be done.
    const db = new Database(file);
    db.prepare("INSERT INTO journal (id, ts, actor, verb, summary) VALUES ('old', ?, 'user', 'x', 'x')").run(MONDAY_9 - 100 * DAY);
    db.exec("CREATE TRIGGER refuse_delete BEFORE DELETE ON journal BEGIN SELECT RAISE(ABORT, 'refused'); END;");
    db.prepare("DELETE FROM kv WHERE key = 'nudges_armed_at'").run();
    db.close();
    s = await startServer({ ...pinnedClock(MONDAY_9 + DAY), TICK_MS: String(60 * 60 * 1000) }, { dataDir });
    await waitFor(() => kv('nudges_armed_at') !== null, { what: 'the second start\'s first tick' });
    assert.equal(kv('daily_day'), '2030-03-05');
    assert.ok(fs.existsSync(path.join(dataDir, 'backups', 'flow-daily-2030-03-05.db')), 'the copy was written');
    const lines = s.logs.join('').split('\n').filter((l) => l.includes('daily deletes failed'));
    assert.deepEqual(lines, ['daily deletes failed: SqliteError']);
  } finally {
    await s.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a start writes the day\'s copy on its first tick; a second start the same day writes none; the status says when (B1)', async () => {
  const dataDir = tempDir();
  const dir = path.join(dataDir, 'backups');
  const daily = () => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith('flow-daily-')).sort() : []);
  let s = await startServer({ ...pinnedClock(MONDAY_9), TICK_MS: String(60 * 60 * 1000) }, { dataDir });
  try {
    await waitFor(() => daily().length === 1, { what: 'the day\'s copy' });
    assert.deepEqual(daily(), ['flow-daily-2030-03-04.db']);
    assert.equal(fs.statSync(path.join(dir, daily()[0])).mode & 0o777, 0o600, 'readable by its owner only');
    const status = await waitFor(async () => {
      const { data } = await s.api('/status');
      return data.database.backup.last_at !== null && data.database;
    }, { what: 'the status' });
    assert.equal(status.backup.ok, true);
    assert.equal(status.backup.kept, 1);
    assert.ok(status.backup.last_at >= MONDAY_9 && status.backup.last_at < MONDAY_9 + 60 * 60 * 1000);
    assert.ok(Number.isInteger(status.bytes) && status.bytes > 0);
    assert.deepEqual(Object.keys(status.backup).sort(), ['failing_since', 'kept', 'last_at', 'ok'], 'no path, no name');
    assert.equal(status.backup.failing_since, null, 'a copy was written: no run of failed days');
    await s.stop();
    const before = fs.statSync(path.join(dir, daily()[0])).mtimeMs;
    // The start-up tick's mark taken away, so its return says the second start's first tick has run.
    const db = new Database(path.join(dataDir, 'flow.db'));
    db.prepare("DELETE FROM kv WHERE key = 'nudges_armed_at'").run();
    db.close();
    s = await startServer({ ...pinnedClock(MONDAY_9 + 2 * 60 * 60 * 1000), TICK_MS: String(60 * 60 * 1000) }, { dataDir });
    await waitFor(() => {
      const look = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
      try {
        return Boolean(look.prepare("SELECT 1 FROM kv WHERE key = 'nudges_armed_at'").get());
      } finally {
        look.close();
      }
    }, { what: 'the second start\'s first tick' });
    assert.deepEqual(daily(), ['flow-daily-2030-03-04.db'], 'none more the same day');
    assert.equal(fs.statSync(path.join(dir, daily()[0])).mtimeMs, before, 'the copy is not written again');
  } finally {
    await s.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
