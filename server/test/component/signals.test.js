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
import { startServer, clearSeed } from '../support/server.js';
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
