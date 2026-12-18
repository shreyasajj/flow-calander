// Component: a few signals over HTTP (Phase 12b), on a real server whose clock is pinned. A token with
// the scope `signals` posts current readings and reaches nothing else (SG9); the reply holds two counts
// and nothing else; a refused request stores nothing; a flood of identical requests writes one row and
// plans nothing.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, quiet } from '../support/server.js';
import { pinnedClock } from '../support/clock.js';
import { expressRoutes, registeredRoutes } from '../support/routes.js';

const PASSWORD = 'signals-test-password';
/** Monday 7 January 2030, 7:30 AM UTC, running on. */
const AT = Date.UTC(2030, 0, 7, 7, 30);
const MIN = 60 * 1000;
// The route table is walked as several kinds of token: past the default 600 a minute.
const ENV = { ...pinnedClock(AT), APP_PASSWORD: PASSWORD, RATE_LIMIT_PER_MINUTE: '100000' };

let server;
const besideIt = (fn) => {
  const db = new Database(path.join(server.dataDir, 'flow.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
const rows = () => besideIt((db) => db.prepare('SELECT key, value, since, observed_at, source, changed, doubted FROM signals ORDER BY key').all());
const plans = () => besideIt((db) => db.prepare('SELECT COUNT(*) AS n FROM plans').get().n);
const create = async (name, scopes) => {
  const { status, data } = await server.api('/tokens', { method: 'POST', body: { name, scopes } });
  assert.equal(status, 200, JSON.stringify(data));
  return data;
};
/** A request with only `Authorization: Bearer <token>`. */
const as = (token, p, { method = 'GET', body } = {}) => server.api(p, { method, body, auth: false, headers: { Authorization: `Bearer ${token}` } });
const send = (token, body) => as(token, '/signals', { method: 'POST', body });

let sensor;
before(async () => {
  server = await startServer(ENV);
  await clearSeed(server);
  sensor = await create('Kitchen display', ['signals']);
});
after(async () => {
  await server?.stop();
});
beforeEach(() => besideIt((db) => db.prepare('DELETE FROM signals').run()));

describe('POST /api/signals', () => {
  test('the reply holds two counts and nothing else; dry is echoed and stores nothing', async () => {
    // The server's clock is pinned at AT and runs on: a minute before AT is past, an hour after it ahead.
    const now = AT;
    const r = await send(sensor.token, { signals: [{ key: 'presence.home', value: 'away', observed_at: now - MIN }, { key: 'computer.active', value: 'on', observed_at: now + 60 * MIN }] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { ok: true, accepted: 1, ignored: 1 });
    assert.deepEqual(rows(), [{ key: 'presence.home', value: 'away', since: now - MIN, observed_at: now - MIN, source: `token:${sensor.id}`, changed: 0, doubted: 0 }]);
    const dry = await send(sensor.token, { signals: [{ key: 'bed.occupied', value: 'off' }], dry: true });
    assert.deepEqual([dry.status, dry.data], [200, { ok: true, accepted: 1, ignored: 0, dry: true }]);
    assert.equal(rows().length, 1, 'dry stored nothing');
    // From the page, with a full sign-in: the same route, the same reply; its source is the page's.
    const page = await server.api('/signals', { method: 'POST', body: { signals: [{ key: 'bed.occupied', value: 'off' }] } });
    assert.deepEqual([page.status, page.data], [200, { ok: true, accepted: 1, ignored: 0 }]);
    assert.equal(rows().find((x) => x.key === 'bed.occupied').source, 'session');
  });

  test('every refusal names its fields, and a refused request stores nothing', async () => {
    const cases = [
      [{ signals: [{ key: 'motion.home', value: 'on' }] }, { 'signals.0.key': 'unknown' }],
      [{ signals: [{ key: 'bed.occupied', value: 'home' }] }, { 'signals.0.value': 'invalid' }],
      [{ signals: [{ key: 'bed.occupied', value: 'on' }, { key: 'bed.occupied', value: 'off' }] }, { 'signals.1.key': 'duplicate' }],
      [{ signals: [{ key: 'bed.occupied', value: 'on', observed_at: 1893916800.5 }] }, { 'signals.0.observed_at': 'invalid' }],
      [{ signals: [{ key: 'bed.occupied', value: 'on', observed_at: 1893916800 }] }, { 'signals.0.observed_at': 'milliseconds expected' }],
      [{ signals: [] }, { signals: 'out of range' }],
      [{ signals: Array.from({ length: 21 }, () => ({ key: 'bed.occupied', value: 'on' })) }, { signals: 'out of range' }],
      [{ signals: [{ key: 'bed.occupied', value: 'on', room: 'hall' }] }, { 'signals.0.room': 'unknown' }],
      [{ signals: [{ key: 'bed.occupied', value: 'on' }], ttl: 60 }, { ttl: 'unknown' }],
      [{ signals: [{ key: 'bed.occupied', value: 'on' }], dry: 'yes' }, { dry: 'invalid' }],
      [[{ key: 'bed.occupied', value: 'on' }], { body: 'invalid' }],
      [{ signals: [{ key: 'presence.home', value: 'away' }, { key: 'phone.active', value: 'maybe' }] }, { 'signals.1.value': 'invalid' }],
    ];
    for (const [body, fields] of cases) {
      const r = await send(sensor.token, body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.deepEqual([r.data.code, r.data.fields], ['invalid_request', fields], JSON.stringify(body));
    }
    assert.deepEqual(rows(), [], 'nothing stored');
  });

  test('a hundred identical requests write one row and store no plan', async () => {
    const plansBefore = plans();
    const body = { signals: [{ key: 'presence.home', value: 'away', observed_at: AT - MIN }] };
    const counts = { accepted: 0, ignored: 0 };
    for (let i = 0; i < 100; i++) {
      const r = await send(sensor.token, body);
      assert.equal(r.status, 200);
      counts.accepted += r.data.accepted;
      counts.ignored += r.data.ignored;
    }
    assert.deepEqual(counts, { accepted: 1, ignored: 99 });
    assert.equal(rows().length, 1);
    assert.equal(plans(), plansBefore, 'no plan stored');
  });

  test('a revoked token is refused and nothing is stored', async () => {
    const gone = await create('Old hallway tablet', ['signals']);
    assert.equal((await server.api(`/tokens/${gone.id}`, { method: 'DELETE' })).status, 200);
    const r = await send(gone.token, { signals: [{ key: 'presence.home', value: 'home' }] });
    assert.equal(r.status, 401);
    assert.deepEqual(rows(), []);
  });
});

describe('SG9: what the signals scope reaches, and what reaches it', () => {
  test('a token with only signals gets 403 from every route of the table but one', async () => {
    const routes = registeredRoutes(expressRoutes()).map((r) => r.split(' '));
    assert.ok(routes.length > 90, `the walk found ${routes.length} routes`);
    assert.ok(routes.some(([m, p]) => m === 'POST' && p === '/signals'));
    const reached = [];
    for (const [method, p] of routes) {
      const res = await as(sensor.token, p, { method, body: ['POST', 'PUT', 'PATCH'].includes(method) ? {} : undefined });
      if (res.status !== 403) reached.push(`${method} ${p} ${res.status}`);
    }
    // The one route, sent an empty body: refused as a request, not as a caller.
    assert.deepEqual(reached, ['POST /signals 400']);
    assert.deepEqual(rows(), []);
  });

  test('no other scope, alone or all four together, reaches any /api/signals route', async () => {
    const others = [['say'], ['capture'], ['read'], ['notify'], ['say', 'capture', 'read', 'notify']];
    const body = { signals: [{ key: 'presence.home', value: 'away' }] };
    for (const scopes of others) {
      const { token } = await create(`Not a sensor ${scopes.join('+')}`, scopes);
      for (const [method, p] of [['POST', '/signals'], ['GET', '/signals'], ['POST', '/signals/doubt'], ['POST', '/signals/clear']]) {
        assert.equal((await as(token, p, { method, body: method === 'POST' ? body : undefined })).status, 403, `${scopes} ${method} ${p}`);
      }
    }
    assert.deepEqual(rows(), []);
  });
});

// ---------- B3: two devices that agree start the day ----------

describe('the day started by two devices', () => {
  const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const every = (start, end) => Object.fromEntries(WEEK.map((d) => [d, { enabled: true, start, end }]));
  /** A server of its own pinned at `at`, day shape on, open hours, the sensor's token; its night ends at 7:30. */
  async function own(at, dataDir, { setup = true } = {}) {
    const s = await startServer({ ...pinnedClock(at), APP_PASSWORD: PASSWORD, RATE_LIMIT_PER_MINUTE: '100000' }, { dayShape: true, ...(dataDir ? { dataDir } : {}) });
    if (setup) {
      await clearSeed(s);
      assert.equal((await s.api('/settings', { method: 'PUT', body: { workHours: every('00:00', '24:00'), personalHours: every('00:00', '24:00') } })).status, 200);
    }
    const made = await s.api('/tokens', { method: 'POST', body: { name: 'Bedroom sensors', scopes: ['signals'] } });
    return { s, token: made.data.token };
  }
  const beside = (s, fn) => {
    const db = new Database(path.join(s.dataDir, 'flow.db'));
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const tell = (s, token, entries) => s.api('/signals', { method: 'POST', auth: false, headers: { Authorization: `Bearer ${token}` }, body: { signals: entries } });
  /** All night, every device as it was: first readings, so none is a change. */
  const night = (s, token, at) => tell(s, token, [['bed.occupied', 'on'], ['phone.charging', 'on'], ['phone.active', 'off'], ['computer.active', 'off']]
    .map(([key, value]) => ({ key, value, observed_at: at })));
  const started = (s) => beside(s, (db) => db.prepare('SELECT day, started_at, start_source FROM day_state').all());

  test('R-10-03: one signal alone does not start the day', async () => {
    const { s, token } = await own(AT);
    try {
      await night(s, token, AT - 6 * 60 * MIN);
      const r = await tell(s, token, [{ key: 'computer.active', value: 'on', observed_at: AT }]);
      assert.deepEqual(r.data, { ok: true, accepted: 1, ignored: 0 });
      assert.deepEqual(started(s), []);
    } finally {
      await s.stop();
    }
  });

  test('R-10-04: a phone picked up at 03:00 does not start the day, with both its keys, nor with the computer', async () => {
    const three = Date.UTC(2030, 0, 7, 3);
    const { s, token } = await own(three);
    try {
      await night(s, token, three - 3 * 60 * MIN);
      await tell(s, token, [{ key: 'phone.charging', value: 'off', observed_at: three }, { key: 'phone.active', value: 'on', observed_at: three }]);
      await tell(s, token, [{ key: 'computer.active', value: 'on', observed_at: three + MIN }]);
      assert.deepEqual(started(s), [], 'before the waking hours (from 6:00)');
    } finally {
      await s.stop();
    }
  });

  test('S-01 from two signals: the day\'s begun blocks are planned from the start, fixed work untouched, and nothing sounded; the reply is the same as when no day starts', async () => {
    const { s, token } = await own(AT);
    try {
      const { data: created } = await s.api('/tasks', { method: 'POST', body: { title: 'Report', duration_minutes: 240, min_chunk_minutes: 30 } });
      const meeting = (await s.api('/events', { method: 'POST', body: { title: 'Standup', start_ts: AT + 3 * 60 * MIN, end_ts: AT + 3.5 * 60 * MIN } })).data.event;
      // The block of the report as planned before anyone got up: it begins before the start.
      beside(s, (db) => db.prepare("UPDATE schedule_blocks SET start_ts = ?, end_ts = ? WHERE task_id = ? AND start_ts = (SELECT MIN(start_ts) FROM schedule_blocks WHERE task_id = ?)")
        .run(AT - 60 * MIN, AT, created.task.id, created.task.id));
      await night(s, token, AT - 6 * 60 * MIN);
      const sounded = () => beside(s, (db) => db.prepare("SELECT COUNT(*) AS n FROM nudge_deliveries WHERE status <> 'pending'").get().n);
      const before = sounded();
      const one = await tell(s, token, [{ key: 'bed.occupied', value: 'off', observed_at: AT - 6 * MIN }]);
      const two = await tell(s, token, [{ key: 'computer.active', value: 'on', observed_at: AT }]);
      assert.deepEqual([one.data, two.data], [{ ok: true, accepted: 1, ignored: 0 }, { ok: true, accepted: 1, ignored: 0 }], 'the same reply, a start or none');
      assert.deepEqual(started(s), [{ day: '2030-01-07', started_at: AT, start_source: 'signals' }]);
      const { data: plan } = await s.api('/schedule');
      const work = plan.blocks.filter((b) => b.task_id === created.task.id);
      assert.ok(work.length > 0 && work.every((b) => b.start_ts >= AT), 'nothing of the report before the start');
      const { data: events } = await s.api('/events');
      const kept = events.find((e) => e.id === meeting.id) ?? events.events?.find((e) => e.id === meeting.id);
      assert.deepEqual([kept.start_ts, kept.end_ts], [meeting.start_ts, meeting.end_ts], 'fixed work untouched');
      assert.equal(sounded(), before, 'nothing sounded');
      const { data: journal } = await s.api('/journal');
      const line = (journal.entries ?? journal.lines ?? journal).find((l) => l.verb === 'day.start');
      assert.equal(line.summary, 'Day started at 7:30 AM, from two signals');
    } finally {
      await s.stop();
    }
  });

  test('good morning an hour after a sensor\'s start answers as a first start', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-signals-morning-'));
    try {
      const first = await own(AT, dataDir);
      try {
        await night(first.s, first.token, AT - 6 * 60 * MIN);
        await tell(first.s, first.token, [{ key: 'bed.occupied', value: 'off', observed_at: AT - 2 * MIN }, { key: 'phone.active', value: 'on', observed_at: AT }]);
        assert.equal(started(first.s)[0].start_source, 'signals');
      } finally {
        await first.s.stop();
      }
      const later = await own(AT + 60 * MIN, dataDir, { setup: false });
      try {
        const said = await later.s.api('/say', { method: 'POST', body: { text: 'good morning' } });
        assert.equal(said.status, 200);
        assert.match(said.data.spoken, /^Good morning\. Your day started at 8:30 AM\./);
        assert.equal(started(later.s)[0].start_source, 'voice');
      } finally {
        await later.s.stop();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('the route refuses signals as a source', async () => {
    const r = await server.api('/day/start', { method: 'POST', body: { source: 'signals' } });
    assert.deepEqual([r.status, r.data.fields], [400, { source: 'invalid' }]);
  });
});

// ---------- B5: what Flow knows, That's wrong, Clear, and what the page needs ----------

describe('what Flow knows: the list, That\'s wrong, Clear, status, can and the day', () => {
  const KEY_NAMES = ['presence.home', 'bed.occupied', 'phone.charging', 'phone.active', 'computer.active'];
  let s;
  let token;
  const beside = (fn) => {
    const db = new Database(path.join(s.dataDir, 'flow.db'));
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const tell = (entries, as = token) => s.api('/signals', { method: 'POST', auth: false, headers: { Authorization: `Bearer ${as}` }, body: { signals: entries } });
  const page = (p, body) => s.api(p, body === undefined ? {} : { method: 'POST', body });
  before(async () => {
    s = await startServer({ ...pinnedClock(AT), APP_PASSWORD: PASSWORD, RATE_LIMIT_PER_MINUTE: '100000' }, { dayShape: true });
    await clearSeed(s);
    const open = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }]));
    assert.equal((await s.api('/settings', { method: 'PUT', body: { workHours: open, personalHours: open } })).status, 200);
    token = (await s.api('/tokens', { method: 'POST', body: { name: 'Kitchen display', scopes: ['signals'] } })).data.token;
  });
  after(async () => {
    await s?.stop();
  });
  beforeEach(() => beside((db) => {
    db.prepare('DELETE FROM signals').run();
    db.prepare('DELETE FROM day_state').run();
    db.prepare("DELETE FROM kv WHERE key = 'signals_start_day'").run();
  }));

  test('the three routes\' shapes and refusals', async () => {
    assert.deepEqual((await page('/signals')).data, { readings: [] });
    await tell([{ key: 'presence.home', value: 'away', observed_at: AT - 5 * MIN }]);
    const list = (await page('/signals')).data;
    assert.deepEqual(list, { readings: [{ key: 'presence.home', value: 'away', since: AT - 5 * MIN, observed_at: AT - 5 * MIN, expires_at: AT - 5 * MIN + 12 * 60 * MIN, fresh: true, doubted: false, from: 'Kitchen display', said: 'Away since 7:25 AM' }] });
    const doubted = await page('/signals/doubt', { key: 'presence.home' });
    assert.deepEqual([doubted.status, doubted.data], [200, { ok: true, reading: { ...list.readings[0], fresh: false, doubted: true } }]);
    assert.deepEqual([(await page('/signals/doubt', { key: 'bed.occupied' })).status, (await page('/signals/doubt', { key: 'bed.occupied' })).data.code], [404, 'not_found']);
    const odd = await page('/signals/doubt', { key: 'motion.home' });
    assert.deepEqual([odd.status, odd.data.code, odd.data.fields], [400, 'invalid_request', { key: 'unknown' }]);
    const cleared = await page('/signals/clear', {});
    assert.deepEqual([cleared.status, cleared.data], [200, { ok: true, removed: 1 }]);
    assert.deepEqual((await page('/signals')).data, { readings: [] });
    // No journal line for any of them.
    const { data: journal } = await s.api('/journal');
    assert.ok(!journal.entries.some((l) => /signal|reading|sensor/i.test(`${l.verb} ${l.summary}`)), JSON.stringify(journal.entries.slice(0, 3)));
  });

  test('S-12: a wrong reading, corrected, is unknown at once: it is no evidence', async () => {
    await tell(['bed.occupied', 'computer.active'].map((key) => ({ key, value: key === 'bed.occupied' ? 'on' : 'off', observed_at: AT - 6 * 60 * MIN })));
    await tell([{ key: 'bed.occupied', value: 'off', observed_at: AT - 3 * MIN }]);
    await page('/signals/doubt', { key: 'bed.occupied' });
    await tell([{ key: 'computer.active', value: 'on', observed_at: AT }]);
    assert.deepEqual(beside((db) => db.prepare('SELECT * FROM day_state').all()), []);
    const bed = (await page('/signals')).data.readings.find((r) => r.key === 'bed.occupied');
    assert.deepEqual([bed.fresh, bed.doubted], [false, true]);
  });

  test('SG10: after Clear the table and the write-ahead log are empty', async () => {
    await tell(KEY_NAMES.map((key) => ({ key, value: key === 'presence.home' ? 'home' : 'on' })));
    assert.equal((await page('/signals/clear', {})).data.removed, 5);
    assert.equal(beside((db) => db.prepare('SELECT COUNT(*) AS n FROM signals').get().n), 0);
    // The server writes its own bookkeeping between requests, so the log is read for what it holds: no
    // key name remains in the database file or its write-ahead log (secure_delete overwrote the pages).
    const bytes = ['flow.db', 'flow.db-wal'].map((f) => path.join(s.dataDir, f)).filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f).toString('latin1'));
    for (const k of KEY_NAMES) assert.ok(bytes.every((b) => !b.includes(k)), k);
  });

  test('status counts and names nothing; can says signals', async () => {
    await tell([{ key: 'presence.home', value: 'away' }, { key: 'bed.occupied', value: 'off', observed_at: AT - 13 * 60 * MIN }]);
    const { data } = await s.api('/status');
    assert.deepEqual(data.signals, { fresh: 1, stale: 1 });
    for (const k of KEY_NAMES) assert.ok(!JSON.stringify(data).includes(k), k);
    assert.equal((await s.api('/today')).data.can.signals, true);
    // A read token sees the two counts.
    const read = (await s.api('/tokens', { method: 'POST', body: { name: 'Wall clock', scopes: ['read'] } })).data.token;
    assert.deepEqual((await s.api('/status', { auth: false, headers: { Authorization: `Bearer ${read}` } })).data.signals, { fresh: 1, stale: 1 });
  });

  test('the day says how to undo a sensor\'s start, and stops saying it once undone or replaced', async () => {
    const start = async () => {
      await tell(['bed.occupied', 'computer.active'].map((key) => ({ key, value: key === 'bed.occupied' ? 'on' : 'off', observed_at: AT - 6 * 60 * MIN })));
      await tell([{ key: 'bed.occupied', value: 'off', observed_at: AT - 4 * MIN }, { key: 'computer.active', value: 'on', observed_at: AT - MIN }]);
      return (await s.api('/day')).data.days[0];
    };
    const day = await start();
    assert.equal(day.start_source, 'signals');
    const line = (await s.api('/journal')).data.entries.find((l) => l.verb === 'day.start');
    assert.equal(day.start_undo, line.id);
    assert.equal(line.summary, 'Day started at 7:29 AM, from two signals');
    assert.equal((await s.api(`/journal/${line.id}/undo`, { method: 'POST', body: {} })).status, 200);
    const undone = (await s.api('/day')).data.days[0];
    assert.deepEqual([undone.start_source, 'start_undo' in undone], [null, false]);
    // Replaced by the owner's start: the day is the owner's, and says nothing of undoing a sensor.
    beside((db) => db.prepare("DELETE FROM kv WHERE key = 'signals_start_day'").run());
    beside((db) => db.prepare('DELETE FROM signals').run());
    assert.equal((await start()).start_source, 'signals');
    assert.equal((await s.api('/day/start', { method: 'POST', body: {} })).data.already_started, false);
    const owners = (await s.api('/day')).data.days[0];
    assert.deepEqual([owners.start_source, 'start_undo' in owners], ['button', false]);
    // A day not started by readings never has it.
    assert.ok((await s.api('/day?count=3')).data.days.slice(1).every((d) => !('start_undo' in d)));
  });

  test('SG8: with a start made and presence away, no outward surface holds a key name, and the token is told two counts', async () => {
    await tell(['bed.occupied', 'computer.active'].map((key) => ({ key, value: key === 'bed.occupied' ? 'on' : 'off', observed_at: AT - 6 * 60 * MIN })));
    const reply = await tell([{ key: 'bed.occupied', value: 'off', observed_at: AT - 4 * MIN }, { key: 'computer.active', value: 'on', observed_at: AT - MIN }, { key: 'presence.home', value: 'away' }]);
    assert.deepEqual(reply.data, { ok: true, accepted: 3, ignored: 0 });
    assert.equal(beside((db) => db.prepare('SELECT start_source FROM day_state').get()?.start_source), 'signals');
    const { data: { event } } = await s.api('/events', { method: 'POST', body: { title: 'Dentist', start_ts: AT + 40 * MIN, end_ts: AT + 100 * MIN, travel_before_minutes: 30 } });
    await quiet(s);
    const surfaces = {
      nudges: beside((db) => db.prepare('SELECT title, body, detail FROM nudges').all()),
      journal: (await s.api('/journal?limit=200')).data.entries.map((l) => l.summary),
      brief: (await s.api('/briefing')).data,
      say: (await s.api('/say', { method: 'POST', body: { text: "what's my plan today" } })).data,
      today: (await s.api('/today')).data,
      day: (await s.api('/day')).data,
      status: (await s.api('/status')).data,
      feed: await (await fetch(`${s.url}/api/feed/${(await s.api('/feed-info')).data.token}`)).text(),
      log: s.logs.join(''),
    };
    for (const [where, what] of Object.entries(surfaces)) {
      const text = typeof what === 'string' ? what : JSON.stringify(what);
      for (const k of KEY_NAMES) assert.ok(!text.includes(k), `${k} in ${where}`);
    }
    assert.deepEqual(surfaces.status.signals, { fresh: 3, stale: 0 });
    await s.api(`/events/${event.id}`, { method: 'DELETE' });
  });
});
