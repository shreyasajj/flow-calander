// Component: nudges through Home Assistant (docs/superpowers/plans/2026-12-12-phase-7.md, "Phase 7b
// addendum", B and Task 16), on the real server with a short tick against a fake Home Assistant that
// encodes what Flow assumes of it (test/support/fakes.js fakeHomeAssistant; nothing here proves the
// real one). With no channel entered no request leaves Flow; set up, a meeting's time to leave arrives
// once with its buttons once the relay was confirmed; a pressed button relayed with a notify token
// answers it and the tag is cleared; an answer in the page, a moved meeting, an outage, a restart in
// the middle of a request and a refused token each do what section B says. Nothing depends on the time
// of day: a leave at level 2 passes every context, and each meeting is removed before the next is made.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, quiet, waitFor } from '../support/server.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';
import { fakeHomeAssistant, UNREACHABLE } from '../support/fakes.js';
import { seeded } from '../support/plan-corpus.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const MIN = 60 * 1000;
const PASSWORD = 'ha-notify-test-password';
const ENV = { APP_PASSWORD: PASSWORD, TICK_MS: '150' };
const HA_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.fake-long-lived.c2ln';
const ticks = (n) => new Promise((r) => setTimeout(r, n * Number(ENV.TICK_MS)));

/** A server, its data, a fake Home Assistant, and the helpers each describe uses. */
async function setUp(name) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `flow-ha-${name}-`));
  const ha = await fakeHomeAssistant();
  const server = await startServer({ ...pinnedClock(clock), ...ENV }, { dataDir });
  await clearSeed(server);
  assert.equal((await server.api('/profile', { method: 'PUT', body: { values: { 'nudge.lead_minutes': 10 } } })).status, 200);
  const read = (fn) => {
    const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  await waitFor(() => read((db) => db.prepare("SELECT value FROM kv WHERE key = 'nudges_armed_at'").get()), { what: 'the first pass' });
  return { dataDir, ha, server, read };
}
const connect = async ({ server, ha }) => {
  assert.equal((await server.api('/nudges/channel-token', { method: 'PUT', body: { token: HA_TOKEN } })).status, 200);
  const on = await server.api('/settings', { method: 'PUT', body: { notify: { homeAssistant: { enabled: true, url: ha.url, service: 'mobile_app_pixel_9' } } } });
  assert.equal(on.status, 200, JSON.stringify(on.data));
};
/** A meeting in six minutes; its time to leave is due at once (lead 10). → { event, tag (once said), nudgeId } */
async function meeting(ctx, title) {
  const start = clock() + 6 * MIN;
  const { data: { event } } = await ctx.server.api('/events', { method: 'POST', body: { title, start_ts: start, end_ts: start + 2 * MIN } });
  const id = await waitFor(() => ctx.read((db) => db.prepare("SELECT id FROM nudges WHERE kind = 'leave' AND subject_id = ? AND status = 'sent'").get(event.id)?.id), { what: `the leave for ${title}` });
  return { event, id, tag: `flow-${id}` };
}
const deliveryOf = (ctx, id) => ctx.read((db) => db.prepare("SELECT * FROM nudge_deliveries WHERE nudge_id = ? AND channel = 'home_assistant'").get(id));
const sentFor = (ha, tag) => ha.notifications.filter((n) => n.data?.tag === tag);
const cleared = (ha, tag) => ha.clears.filter((t) => t === tag).length;
const relay = (ctx, token, body) => ctx.server.api('/nudges/answer', { method: 'POST', body, auth: false, headers: { Authorization: `Bearer ${token}` } });
const tearDown = async (ctx) => {
  await ctx?.server?.stop();
  await ctx?.ha?.stop();
  if (ctx?.dataDir) fs.rmSync(ctx.dataDir, { recursive: true, force: true });
};

describe('set up, delivered, answered', () => {
  let ctx;
  let notifyToken;
  before(async () => {
    ctx = await setUp('main');
    notifyToken = (await ctx.server.api('/tokens', { method: 'POST', body: { name: 'Home Assistant', scopes: ['notify'] } })).data.token;
  });
  after(() => tearDown(ctx));

  test('with no channel entered the server makes no request', async () => {
    const { event } = await meeting(ctx, 'Before any channel');
    await ticks(4);
    assert.equal(deliveryOf(ctx, ctx.read((db) => db.prepare('SELECT id FROM nudges WHERE subject_id = ?').get(event.id).id)), undefined);
    assert.deepEqual((await ctx.server.api('/nudges/test', { method: 'POST', body: {} })).data, { ok: false, error: 'not_set' });
    assert.deepEqual((await ctx.server.api('/nudges/channel/devices', { method: 'POST', body: {} })).data, { error: 'not_set' });
    assert.equal(ctx.ha.calls.length, 0);
    assert.equal((await ctx.server.api('/nudges/pending')).data.alarms, true);
    await ctx.server.api(`/events/${event.id}`, { method: 'DELETE' });
  });

  test('set up: the phones offered, the test sent, and It arrived confirms the relay and clears the test', async () => {
    assert.equal((await ctx.server.api('/nudges/channel-token', { method: 'PUT', body: { token: HA_TOKEN } })).status, 200);
    assert.equal((await ctx.server.api('/settings', { method: 'PUT', body: { notify: { homeAssistant: { url: ctx.ha.url } } } })).status, 200);
    assert.deepEqual((await ctx.server.api('/nudges/channel/devices', { method: 'POST', body: {} })).data, { services: ['mobile_app_pixel_9'] });
    assert.equal(ctx.ha.calls[0].headers.authorization, `Bearer ${HA_TOKEN}`);
    await connect(ctx);
    const lines = (await ctx.server.api('/journal?limit=100')).data.entries.length;
    assert.deepEqual((await ctx.server.api('/nudges/test', { method: 'POST', body: {} })).data, { ok: true });
    assert.equal(ctx.ha.shown.get('flow-test').data.actions[0].action, 'FLOW_TEST_OK');
    assert.equal((await ctx.server.api('/nudges/channel')).data.home_assistant.state, 'ok');
    assert.equal((await ctx.server.api('/journal?limit=100')).data.entries.length, lines, 'a test leaves no line');
    const pressed = await relay(ctx, notifyToken, { action: 'FLOW_TEST_OK' });
    assert.deepEqual(pressed.data, { ok: true, already: false, said: 'Flow heard that.' });
    assert.ok((await ctx.server.api('/nudges/channel')).data.home_assistant.relay_ok_at > 0);
    await waitFor(() => !ctx.ha.shown.has('flow-test'), { what: 'the test to be cleared' });
    assert.equal((await relay(ctx, notifyToken, { action: 'FLOW_TEST_OK' })).data.already, true);
  });

  test('while the channel is active the phone is told to set no alarm', async () => {
    const pending = (await ctx.server.api('/nudges/pending')).data;
    assert.equal(pending.alarms, false);
    assert.ok(pending.nudges.every((x) => x.alarm === null));
  });

  test('a meeting in six minutes arrives once, with its buttons; the pressed button, relayed, answers it once and it is cleared', async () => {
    const m = await meeting(ctx, 'Standup');
    await waitFor(() => ctx.ha.shown.has(m.tag), { what: 'the notification' });
    await ticks(6);
    assert.equal(sentFor(ctx.ha, m.tag).length, 1, 'once');
    const shown = ctx.ha.shown.get(m.tag);
    assert.deepEqual(shown.data.actions, [{ action: `FLOW_ACK_${m.id}`, title: 'OK' }]);
    assert.match(shown.message, /Standup/, 'titles on');
    const first = await relay(ctx, notifyToken, { action: `FLOW_ACK_${m.id}` });
    assert.deepEqual(first.data, { ok: true, already: false, said: first.data.said });
    assert.deepEqual(Object.keys(first.data).sort(), ['already', 'ok', 'said']);
    const second = await relay(ctx, notifyToken, { action: `FLOW_ACK_${m.id}` });
    assert.equal(second.data.already, true, 'a double relay answers once');
    const row = ctx.read((db) => db.prepare('SELECT status, answer, answered_via FROM nudges WHERE id = ?').get(m.id));
    assert.deepEqual(row, { status: 'answered', answer: 'ack', answered_via: 'home_assistant' });
    await waitFor(() => !ctx.ha.shown.has(m.tag), { what: 'the clear' });
    await ticks(4);
    assert.equal(cleared(ctx.ha, m.tag), 1);
    assert.equal(deliveryOf(ctx, m.id).status, 'withdrawn');
    await ctx.server.api(`/events/${m.event.id}`, { method: 'DELETE' });
  });

  test('answered in the page: cleared on Home Assistant once', async () => {
    const m = await meeting(ctx, 'Review');
    await waitFor(() => ctx.ha.shown.has(m.tag), { what: 'the notification' });
    assert.equal((await ctx.server.api('/nudges/answer', { method: 'POST', body: { id: m.id, verb: 'ack' } })).status, 200);
    await waitFor(() => !ctx.ha.shown.has(m.tag), { what: 'the clear' });
    await ticks(4);
    assert.equal(cleared(ctx.ha, m.tag), 1);
    assert.equal(sentFor(ctx.ha, m.tag).length, 1);
    await ctx.server.api(`/events/${m.event.id}`, { method: 'DELETE' });
  });

  test('a follow-up said through Home Assistant: FLOW_ARRIVED_<id> with a notify token answers it as the page does, with three fields and no title (N35)', async () => {
    // A follow-up is gentle: the night is moved off the present so that nothing holds it (no time of
    // day matters). An hour before the night counts as in it, so that the night cannot begin while
    // the test runs.
    const minute = new Date(clock()).getUTCHours() * 60 + new Date(clock()).getUTCMinutes();
    const bedtime = minute >= 1020 && minute < 1320 ? 1560 : 1080;
    assert.equal((await ctx.server.api('/profile', { method: 'PUT', body: { values: { 'sleep.bedtime_minute': bedtime, 'sleep.minutes': 240 } } })).status, 200);
    const follow = async (title) => {
      const { data: { task } } = await ctx.server.api('/tasks', { method: 'POST', body: { title, duration_minutes: 30, waiting_on: 'Zebulon Quartermaine', follow_up_ts: clock() + 1500 } });
      const id = await waitFor(() => ctx.read((db) => db.prepare("SELECT id FROM nudges WHERE kind = 'follow_up' AND subject_id = ? AND status = 'sent'").get(task.id)?.id), { what: `the follow-up for ${title}` });
      await waitFor(() => ctx.ha.shown.has(`flow-${id}`), { what: 'the notification' });
      return { task, id };
    };
    const relayed = await follow('Invoice');
    const shown = ctx.ha.shown.get(`flow-${relayed.id}`);
    assert.deepEqual(shown.data.actions, [{ action: `FLOW_ARRIVED_${relayed.id}`, title: "It's here" }, { action: `FLOW_LATER_${relayed.id}`, title: 'Ask in a week' }]);
    const first = await relay(ctx, notifyToken, { action: `FLOW_ARRIVED_${relayed.id}` });
    assert.deepEqual(first.data, { ok: true, already: false, said: 'OK. This no longer waits.' });
    assert.equal((await relay(ctx, notifyToken, { action: `FLOW_ARRIVED_${relayed.id}` })).data.already, true);
    // The second of the day (the most that sound: FOLLOW_UP.perDay), with titles off: no request body holds the one it waits on.
    assert.equal((await ctx.server.api('/settings', { method: 'PUT', body: { notify: { homeAssistant: { titles: false } } } })).status, 200);
    const from = ctx.ha.calls.length;
    const paged = await follow('Receipt');
    assert.ok(!JSON.stringify(ctx.ha.calls.slice(from)).includes('Zebulon'), 'titles off: no waiting_on in a request');
    assert.equal((await ctx.server.api('/settings', { method: 'PUT', body: { notify: { homeAssistant: { titles: true } } } })).status, 200);
    assert.equal((await ctx.server.api('/nudges/answer', { method: 'POST', body: { id: paged.id, verb: 'arrived' } })).status, 200);
    const state = (x) => ctx.read((db) => ({
      nudge: db.prepare('SELECT status, answer FROM nudges WHERE id = ?').get(x.id),
      task: db.prepare('SELECT status, waiting_on, waiting_since, follow_up_ts FROM tasks WHERE id = ?').get(x.task.id),
      line: db.prepare("SELECT verb FROM journal WHERE entity_id = ? ORDER BY rowid DESC LIMIT 1").get(x.task.id),
    }));
    assert.deepEqual(state(relayed), state(paged));
    assert.deepEqual(state(relayed).task, { status: 'todo', waiting_on: null, waiting_since: null, follow_up_ts: null });
    assert.deepEqual(ctx.read((db) => db.prepare('SELECT answered_via FROM nudges WHERE id IN (?, ?) ORDER BY id = ?').all(relayed.id, paged.id, paged.id).map((r) => r.answered_via)), ['home_assistant', 'page']);
    for (const x of [relayed, paged]) await ctx.server.api(`/tasks/${x.task.id}`, { method: 'DELETE' });
  });

  test('a meeting moved after it was said: the old time to leave is cleared', async () => {
    const m = await meeting(ctx, 'Planning');
    await waitFor(() => ctx.ha.shown.has(m.tag), { what: 'the notification' });
    const later = m.event.start_ts + 3 * 60 * MIN;
    assert.equal((await ctx.server.api(`/events/${m.event.id}`, { method: 'PATCH', body: { start_ts: later, end_ts: later + 2 * MIN } })).status, 200);
    await waitFor(() => !ctx.ha.shown.has(m.tag), { what: 'the clear' });
    assert.equal(cleared(ctx.ha, m.tag), 1);
    await ctx.server.api(`/events/${m.event.id}`, { method: 'DELETE' });
  });

  test('switched off: nothing more is sent, and pending gives the phone its alarms back', async () => {
    assert.equal((await ctx.server.api('/settings', { method: 'PUT', body: { notify: { homeAssistant: { enabled: false } } } })).status, 200);
    const calls = ctx.ha.notifications.length;
    const m = await meeting(ctx, 'After the switch');
    await ticks(6);
    assert.equal(ctx.ha.notifications.length, calls);
    assert.equal(deliveryOf(ctx, m.id), undefined);
    assert.equal((await ctx.server.api('/nudges/pending')).data.alarms, true);
    await ctx.server.api(`/events/${m.event.id}`, { method: 'DELETE' });
  });

  test('a new origin for Home Assistant: the token is forgotten, the switch goes off, and nothing reaches the new address until a token is entered', async () => {
    const other = await fakeHomeAssistant();
    try {
      assert.equal((await ctx.server.api('/settings', { method: 'PUT', body: { notify: { homeAssistant: { enabled: true } } } })).status, 200);
      // The switch asked for with the new address is refused: there is no token for it.
      const refused = await ctx.server.api('/settings', { method: 'PUT', body: { notify: { homeAssistant: { url: other.url, enabled: true } } } });
      assert.equal(refused.status, 400);
      assert.deepEqual(refused.data.fields, { 'notify.homeAssistant.enabled': 'not_ready' });
      assert.equal(ctx.read((db) => db.prepare("SELECT value FROM settings WHERE key = 'nudge_channel_token'").get()?.value), HA_TOKEN, 'a refused request changes nothing');
      assert.equal((await ctx.server.api('/settings', { method: 'PUT', body: { notify: { homeAssistant: { url: other.url } } } })).status, 200);
      assert.equal(ctx.read((db) => db.prepare("SELECT value FROM settings WHERE key = 'nudge_channel_token'").get()), undefined, 'the token row is gone');
      const view = (await ctx.server.api('/nudges/channel')).data.home_assistant;
      assert.deepEqual([view.enabled, view.token_set, view.relay_ok_at, view.last_ok_at, view.state], [false, false, null, null, 'off']);
      assert.deepEqual((await ctx.server.api('/nudges/test', { method: 'POST', body: {} })).data, { ok: false, error: 'not_set' });
      assert.deepEqual((await ctx.server.api('/nudges/channel/devices', { method: 'POST', body: {} })).data, { error: 'not_set' });
      await ticks(4);
      assert.equal(other.calls.length, 0, 'no request reached the new address');
    } finally {
      await other.stop();
    }
    // Back to the fake, set up again as the owner would: the address, then the token, then the switch.
    assert.equal((await ctx.server.api('/settings', { method: 'PUT', body: { notify: { homeAssistant: { url: ctx.ha.url } } } })).status, 200);
    await connect(ctx);
    assert.deepEqual((await ctx.server.api('/nudges/test', { method: 'POST', body: {} })).data, { ok: true });
    assert.equal((await relay(ctx, notifyToken, { action: 'FLOW_TEST_OK' })).status, 200);
    // Another notify token made, or one revoked: the relay is not known to work until the button is pressed again.
    const relayAt = async () => (await ctx.server.api('/nudges/channel')).data.home_assistant.relay_ok_at;
    const second = (await ctx.server.api('/tokens', { method: 'POST', body: { name: 'Another', scopes: ['notify'] } })).data;
    assert.equal(await relayAt(), null);
    assert.equal((await relay(ctx, second.token, { action: 'FLOW_TEST_OK' })).status, 200);
    assert.ok(await relayAt() > 0);
    const say = (await ctx.server.api('/tokens', { method: 'POST', body: { name: 'Voice', scopes: ['say'] } })).data;
    assert.ok(await relayAt() > 0, 'a token of another scope changes nothing');
    assert.equal((await ctx.server.api(`/tokens/${say.id}`, { method: 'DELETE' })).status, 200);
    assert.ok(await relayAt() > 0);
    assert.equal((await ctx.server.api(`/tokens/${second.id}`, { method: 'DELETE' })).status, 200);
    assert.equal(await relayAt(), null);
    assert.equal((await relay(ctx, notifyToken, { action: 'FLOW_TEST_OK' })).status, 200);
  });

  test('the stored token is in no reply to any GET, no journal line and no backup name; it is in the database file', async () => {
    // Every GET route the server has, read from its source, with each :param filled in.
    const src = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../src');
    const files = [...fs.readdirSync(src).map((f) => path.join(src, f)), ...fs.readdirSync(path.join(src, 'routes')).map((f) => path.join(src, 'routes', f))].filter((f) => f.endsWith('.js'));
    const routes = [...new Set(files.flatMap((f) => [...fs.readFileSync(f, 'utf8').matchAll(/app\.get\(['`](\/api\/[^'`]*)['`]/g)].map((m) => m[1])))];
    assert.ok(routes.length >= 30 && routes.includes('/api/nudges/channel') && routes.includes('/api/settings'), routes.join());
    const queries = { '/api/briefing': '?kind=morning', '/api/freedom/check': '?minutes=30', '/api/journal': '?limit=100', '/api/nudges': '?limit=100' };
    const session = (await ctx.server.api('/auth/login', { method: 'POST', body: { password: PASSWORD }, auth: false })).data.token;
    for (const route of routes) {
      const url = `${ctx.server.url}${route.replace(/:[a-z_]+/g, 'x')}${queries[route] ?? ''}`;
      const res = await fetch(url, { headers: { 'x-auth-token': session }, redirect: 'manual' });
      assert.ok(!(await res.text()).includes(HA_TOKEN), route);
    }
    assert.equal((await ctx.server.api('/nudges/channel')).data.home_assistant.token_set, true);
    const journal = ctx.read((db) => db.prepare('SELECT * FROM journal').all());
    assert.ok(journal.length > 0 && !JSON.stringify(journal).includes(HA_TOKEN), 'no journal line holds it');
    // What a backup is called and where it goes hold no secret; the copy itself holds the token, as the database does.
    const backups = path.join(ctx.dataDir, 'backups');
    const names = fs.existsSync(backups) ? fs.readdirSync(backups) : [];
    assert.ok(names.every((n) => /^flow-pre-v\d+-\d+\.db$/.test(n) || /^flow-daily-\d{4}-\d{2}-\d{2}\.db$/.test(n)), names.join());
    assert.equal(ctx.read((db) => db.prepare("SELECT value FROM settings WHERE key = 'nudge_channel_token'").get().value), HA_TOKEN, 'stored in clear, as the calendar passwords are');
  });

  test('no log line holds a title, the address or either token', () => {
    const logs = ctx.server.logs.join('');
    for (const secret of [HA_TOKEN, notifyToken, ctx.ha.url, 'Standup', 'Review', 'Planning']) assert.ok(!logs.includes(secret), secret);
  });
});

describe('when Home Assistant fails', () => {
  let ctx;
  before(async () => {
    ctx = await setUp('fails');
    await connect(ctx);
  });
  after(() => tearDown(ctx));

  test('down, then up: delivered once, while it applies', async () => {
    ctx.ha.set('down');
    const m = await meeting(ctx, 'Outage');
    await waitFor(() => deliveryOf(ctx, m.id)?.status === 'failed', { what: 'a failed attempt' });
    assert.equal(deliveryOf(ctx, m.id).error, 'status_502');
    assert.ok(ctx.server.logs.join('').includes('nudge home_assistant failed: status_502'));
    ctx.ha.set('ok');
    // The second attempt is 30 seconds after the first.
    await waitFor(() => ctx.ha.shown.has(m.tag), { what: 'the retry', timeout: 45000 });
    await ticks(4);
    assert.equal(sentFor(ctx.ha, m.tag).length, 1);
    assert.equal(deliveryOf(ctx, m.id).attempts, 2);
    await ctx.server.api(`/events/${m.event.id}`, { method: 'DELETE' });
    await waitFor(() => !ctx.ha.shown.has(m.tag), { what: 'the clear' });
  });

  test('the server stopped between the request and its record: sent again with the same tag, and one notification is shown', async () => {
    ctx.ha.set('hang');
    const m = await meeting(ctx, 'Restart');
    await waitFor(() => deliveryOf(ctx, m.id)?.status === 'sending', { what: 'the request in flight' });
    await ctx.server.stop();
    ctx.ha.set('ok');
    ctx.server = await startServer({ ...pinnedClock(clock), ...ENV }, { dataDir: ctx.dataDir });
    await waitFor(() => deliveryOf(ctx, m.id)?.status === 'sent', { what: 'the resend', timeout: 30000 });
    assert.equal(deliveryOf(ctx, m.id).attempts, 2);
    assert.equal(ctx.ha.shown.has(m.tag), true);
    assert.equal(ctx.ha.notifications.filter((n) => n.data.tag === m.tag).length, 1, 'the hung one was never recorded by the fake: one shown');
    await ctx.server.api(`/events/${m.event.id}`, { method: 'DELETE' });
    await waitFor(() => !ctx.ha.shown.has(m.tag), { what: 'the clear' });
  });

  test('refused: one message in Flow\'s list, the phone\'s alarms back, and a new token makes it owed again', async () => {
    ctx.ha.set('refuse');
    const m = await meeting(ctx, 'Refused');
    await waitFor(() => deliveryOf(ctx, m.id)?.status === 'refused', { what: 'the refusal' });
    await ticks(4);
    const messages = (await ctx.server.api('/nudges')).data.nudges.filter((x) => x.kind === 'message' && /refused Flow's token/.test(x.detail));
    assert.equal(messages.length, 1);
    assert.equal((await ctx.server.api('/nudges/channel')).data.home_assistant.state, 'refused');
    assert.equal((await ctx.server.api('/nudges/pending')).data.alarms, true);
    ctx.ha.set('ok');
    assert.equal((await ctx.server.api('/nudges/channel-token', { method: 'PUT', body: { token: `${HA_TOKEN}2` } })).status, 200);
    await waitFor(() => ctx.ha.shown.has(m.tag), { what: 'the send after a new token' });
    assert.equal(ctx.ha.calls.at(-1).headers.authorization, `Bearer ${HA_TOKEN}2`);
    await ctx.server.api(`/events/${m.event.id}`, { method: 'DELETE' });
  });

  test('the phone no longer listed: one message that names no token, the phone\'s alarms back, and a test that goes through sends what still stands', async () => {
    ctx.ha.set('missing');
    const m = await meeting(ctx, 'Unlisted');
    await waitFor(async () => (await ctx.server.api('/nudges/channel')).data.home_assistant.state === 'no_service', { what: 'the phone found missing' });
    await ticks(4);
    const messages = (await ctx.server.api('/nudges')).data.nudges.filter((x) => x.kind === 'message' && x.detail === 'Home Assistant does not know that phone.');
    assert.equal(messages.length, 1);
    assert.equal(ctx.server.logs.join('').includes('nudge home_assistant no_service: status_404'), true);
    assert.equal((await ctx.server.api('/nudges/pending')).data.alarms, true);
    assert.equal(deliveryOf(ctx, m.id).status, 'refused');
    ctx.ha.set('ok');
    assert.deepEqual((await ctx.server.api('/nudges/test', { method: 'POST', body: {} })).data, { ok: true });
    await waitFor(() => ctx.ha.shown.has(m.tag), { what: 'the send once the phone is back' });
    await ctx.server.api(`/events/${m.event.id}`, { method: 'DELETE' });
    await waitFor(() => !ctx.ha.shown.has(m.tag), { what: 'the clear' });
  });

  test('the test: unreachable, refused, no service', async () => {
    ctx.ha.set('refuse');
    assert.deepEqual((await ctx.server.api('/nudges/test', { method: 'POST', body: {} })).data, { ok: false, error: 'refused' });
    ctx.ha.set('missing');
    assert.deepEqual((await ctx.server.api('/nudges/test', { method: 'POST', body: {} })).data, { ok: false, error: 'no_service' });
    assert.equal((await ctx.server.api('/settings', { method: 'PUT', body: { notify: { homeAssistant: { url: UNREACHABLE } } } })).status, 200);
    assert.deepEqual((await ctx.server.api('/nudges/test', { method: 'POST', body: {} })).data, { ok: false, error: 'not_set' }, 'a new address: the token is asked for again');
    assert.equal((await ctx.server.api('/nudges/channel-token', { method: 'PUT', body: { token: HA_TOKEN } })).status, 200);
    assert.deepEqual((await ctx.server.api('/nudges/test', { method: 'POST', body: {} })).data, { ok: false, error: 'unreachable' });
    assert.deepEqual((await ctx.server.api('/nudges/channel/devices', { method: 'POST', body: {} })).data, { error: 'unreachable' });
  });
});

describe('a generated walk: neither token leaks (review probe 10)', () => {
  let ctx;
  after(() => tearDown(ctx));

  test('after a seeded walk of set-up, sends, failures, answers and misuse, no reply, log line, journal row, kv value or nudge row holds either token', async () => {
    ctx = await setUp('walk');
    const notifyToken = (await ctx.server.api('/tokens', { method: 'POST', body: { name: 'Home Assistant', scopes: ['notify'] } })).data.token;
    await connect(ctx);
    const rnd = seeded(4242);
    const pick = (list) => list[Math.floor(rnd() * list.length)];
    const replies = [];
    const call = async (p, opts) => {
      const res = await ctx.server.api(p, opts);
      replies.push(`${opts?.method ?? 'GET'} ${p} ${res.status} ${JSON.stringify(res.data)}`);
      return res;
    };
    const bearer = (token, p, method = 'GET', body = undefined) => call(p, { method, body, auth: false, headers: { Authorization: `Bearer ${token}` } });
    const meetings = [];
    const ids = () => ctx.read((db) => db.prepare('SELECT id FROM nudges').all().map((r) => r.id));
    const seen = new Set();
    const OPS = ['meeting', 'meeting', 'unmeeting', 'relay', 'relay', 'page', 'ha', 'ha', 'token', 'titles', 'switch', 'test', 'devices', 'read', 'read', 'misuse', 'tick', 'tick'];
    for (let k = 0; k < 90; k++) {
      const op = pick(OPS);
      seen.add(op);
      switch (op) {
        case 'meeting': {
          if (meetings.length >= 3) await call(`/events/${meetings.shift().id}`, { method: 'DELETE' });
          const start = clock() + 6 * MIN;
          meetings.push((await call('/events', { method: 'POST', body: { title: `Walk ${k}`, start_ts: start, end_ts: start + 2 * MIN } })).data.event);
          break;
        }
        case 'unmeeting': if (meetings.length) await call(`/events/${meetings.splice(Math.floor(rnd() * meetings.length), 1)[0].id}`, { method: 'DELETE' }); break;
        case 'relay': {
          // The test's button, or a button of what was sent through Home Assistant (or of nothing).
          const sent = ctx.read((db) => db.prepare("SELECT nudge_id FROM nudge_deliveries WHERE channel = 'home_assistant'").all().map((r) => r.nudge_id));
          const action = rnd() < 0.3 ? 'FLOW_TEST_OK' : `FLOW_${pick(['ACK', 'ACK', 'START', 'NOT_NOW', 'DONE', 'LET_SLIP'])}_${pick([...sent, ...sent, 'unknown'])}`;
          await bearer(notifyToken, '/nudges/answer', 'POST', { action });
          break;
        }
        case 'page': await call('/nudges/answer', { method: 'POST', body: { action: `FLOW_${pick(['ACK', 'NOT_NOW', 'LET_SLIP'])}_${pick([...ids(), 'unknown'])}` } }); break;
        case 'ha': ctx.ha.set(pick(['ok', 'ok', 'down', 'refuse', 'missing', 'echo'])); break;
        case 'token': await call('/nudges/channel-token', { method: 'PUT', body: { token: HA_TOKEN } }); break;
        case 'titles': await call('/settings', { method: 'PUT', body: { notify: { homeAssistant: { titles: rnd() < 0.5 } } } }); break;
        case 'switch': await call('/settings', { method: 'PUT', body: { notify: { homeAssistant: { enabled: rnd() < 0.7 } } } }); break;
        case 'test': await call('/nudges/test', { method: 'POST', body: {} }); break;
        case 'devices': await call('/nudges/channel/devices', { method: 'POST', body: {} }); break;
        case 'read': await call(pick(['/nudges/channel', '/status', '/nudges?limit=100', '/nudges/pending', '/journal?limit=100', '/settings', '/revision', '/today', '/tokens'])); break;
        case 'misuse': {
          // Home Assistant's token offered to Flow, the notify token where it reaches nothing, and a channel token Flow refuses.
          await bearer(HA_TOKEN, pick(['/nudges/answer', '/status', '/nudges/channel']), 'GET');
          await bearer(notifyToken, pick(['/nudges/channel', '/settings', '/tokens', '/journal']));
          await bearer(notifyToken, '/nudges/channel-token', 'PUT', { token: HA_TOKEN });
          await call('/nudges/channel-token', { method: 'PUT', body: { token: `${HA_TOKEN} ${notifyToken}` } });
          break;
        }
        case 'tick': await ticks(2); break;
        default: throw new Error(op);
      }
    }
    // Whatever the walk drew, each answer of Home Assistant's is met at least once: the echo of a proxy that repeats the token too.
    for (const answer of ['refuse', 'missing', 'down', 'echo']) {
      ctx.ha.set(answer);
      await call('/nudges/test', { method: 'POST', body: {} });
      await call('/nudges/channel/devices', { method: 'POST', body: {} });
      await call('/nudges/channel');
      await call('/status');
      await ticks(2);
    }
    ctx.ha.set('ok');
    await call('/nudges/channel-token', { method: 'PUT', body: { token: HA_TOKEN } });
    await ticks(4);
    // The walk did what it is for: the channel sent, failed, was answered through the relay and refused.
    assert.deepEqual([...seen].sort(), [...new Set(OPS)].sort());
    assert.ok(ctx.ha.notifications.length > 0, 'something was sent');
    assert.ok(replies.some((r) => r.startsWith('POST /nudges/answer 200')), 'something was answered');
    assert.ok(ctx.ha.calls.some((c) => c.headers.authorization === `Bearer ${HA_TOKEN}`), 'Home Assistant was given its token');
    const stored = ctx.read((db) => ({
      journal: db.prepare('SELECT * FROM journal').all(),
      kv: db.prepare('SELECT * FROM kv').all(),
      nudges: db.prepare('SELECT * FROM nudges').all(),
      deliveries: db.prepare('SELECT * FROM nudge_deliveries').all(),
      tokens: db.prepare('SELECT * FROM api_tokens').all(),
    }));
    assert.ok(stored.journal.length > 0 && stored.kv.length > 0);
    const places = { replies: replies.join('\n'), logs: ctx.server.logs.join(''), ...Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, JSON.stringify(v)])) };
    for (const [where, text] of Object.entries(places)) {
      for (const [name, secret] of [['Home Assistant token', HA_TOKEN], ['notify token', notifyToken]]) {
        assert.ok(!text.includes(secret), `the ${name} is in ${where}`);
      }
    }
  });
});

describe('the speaker (off by default; not tried on a real one)', () => {
  let ctx;
  before(async () => {
    ctx = await setUp('speaker');
    // The night away from now, whatever the hour, in the plan's zone: bedtime 6 PM unless now is near it, then 6 AM (four hours each).
    const zone = (await ctx.server.api('/settings')).data.timeZone;
    const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(clock())).split(':').map(Number);
    const minute = h * 60 + m;
    const bedtime = minute >= 17 * 60 && minute < 23 * 60 ? 1800 : 1080;
    assert.equal((await ctx.server.api('/profile', { method: 'PUT', body: { values: { 'sleep.bedtime_minute': bedtime, 'sleep.minutes': 240 } } })).status, 200);
  });
  after(() => tearDown(ctx));

  test('off, nothing is spoken; on, a real departure is announced once with its words and no name, and a meeting with no way there is not', async () => {
    await connect(ctx);
    assert.equal((await ctx.server.api('/nudges/channel')).data.speaker.enabled, false, 'off by default');
    // Due at once (lead 10): twenty minutes ahead with fifteen of travel, or six ahead with none.
    const leave = async (title, travel) => {
      const start = clock() + (travel ? 20 : 6) * MIN;
      const { data: { event } } = await ctx.server.api('/events', { method: 'POST', body: { title, start_ts: start, end_ts: start + 2 * MIN, travel_before_minutes: travel } });
      const id = await waitFor(() => ctx.read((db) => db.prepare("SELECT id FROM nudges WHERE kind = 'leave' AND subject_id = ? AND status = 'sent'").get(event.id)?.id), { what: `the leave for ${title}` });
      await waitFor(() => sentFor(ctx.ha, `flow-${id}`).length === 1, { what: `${title} on the phone` });
      return { event, id };
    };
    const first = await leave('Dentist downtown', 15);
    await ticks(4);
    assert.deepEqual(ctx.ha.spoken, [], 'nothing spoken while the speaker is off');
    await ctx.server.api(`/events/${first.event.id}`, { method: 'DELETE' });

    const on = await ctx.server.api('/settings', { method: 'PUT', body: { notify: { speaker: { enabled: true, entity: 'assist_satellite.kitchen' } } } });
    assert.equal(on.status, 200, JSON.stringify(on.data));
    const second = await leave('Clinic across town', 15);
    await waitFor(() => ctx.ha.spoken.length === 1, { what: 'the announcement' });
    const said = ctx.ha.spoken[0];
    assert.equal(said.entity_id, 'assist_satellite.kitchen');
    assert.ok(!JSON.stringify(said).includes('Clinic'), 'never a name');
    assert.equal(ctx.ha.calls.filter((c) => c.path.endsWith('/assist_satellite/announce'))[0].headers.authorization, `Bearer ${HA_TOKEN}`);
    assert.equal(ctx.read((db) => db.prepare("SELECT status FROM nudge_deliveries WHERE nudge_id = ? AND channel = 'speaker'").get(second.id)).status, 'sent');
    await ticks(4);
    assert.equal(ctx.ha.spoken.length, 1, 'once, ever');
    await ctx.server.api(`/events/${second.event.id}`, { method: 'DELETE' });

    // No way there: a meeting in six minutes with no travel is a leave, but not a departure.
    await leave('Call at my desk', 0);
    await ticks(4);
    assert.equal(ctx.ha.spoken.length, 1, 'no departure, nothing spoken');
  });

  // Phase 12b: a fresh reading that nobody is home keeps the speaker quiet; the phone still rings.
  test('with the speaker on and presence away, a time to leave reaches the phone\'s service and not the speaker\'s; the body sent holds no key name; S-28: once the reading is twelve hours old, the next one is spoken', async () => {
    await connect(ctx);
    assert.equal((await ctx.server.api('/settings', { method: 'PUT', body: { notify: { speaker: { enabled: true, entity: 'assist_satellite.kitchen' } } } })).status, 200);
    const beside = (fn) => {
      const db = new Database(path.join(ctx.dataDir, 'flow.db'));
      try {
        return fn(db);
      } finally {
        db.close();
      }
    };
    const leave = async (title) => {
      const start = clock() + 20 * MIN;
      const { data: { event } } = await ctx.server.api('/events', { method: 'POST', body: { title, start_ts: start, end_ts: start + 2 * MIN, travel_before_minutes: 15 } });
      const id = await waitFor(() => ctx.read((db) => db.prepare("SELECT id FROM nudges WHERE kind = 'leave' AND subject_id = ? AND status = 'sent'").get(event.id)?.id), { what: `the leave for ${title}` });
      await waitFor(() => sentFor(ctx.ha, `flow-${id}`).length === 1, { what: `${title} on the phone` });
      return { event, id };
    };
    const spokenBefore = ctx.ha.spoken.length;
    // Told by the page (a full sign-in may post readings): nobody home, now.
    assert.equal((await ctx.server.api('/signals', { method: 'POST', body: { signals: [{ key: 'presence.home', value: 'away' }] } })).status, 200);
    const away = await leave('Pharmacy on the corner');
    await ticks(4);
    assert.equal(ctx.ha.spoken.length, spokenBefore, 'nothing spoken while a fresh reading says nobody is home');
    assert.deepEqual(ctx.read((db) => db.prepare('SELECT channel FROM nudge_deliveries WHERE nudge_id = ? ORDER BY channel').all(away.id)).map((d) => d.channel), ['home_assistant', 'in_app']);
    const level = ctx.read((db) => db.prepare('SELECT level FROM nudges WHERE id = ?').get(away.id).level);
    assert.ok(level >= 1 && level < 3, `its level is as ever: ${level}`);
    const sent = JSON.stringify(ctx.ha.calls.map((c) => c.body));
    for (const key of ['presence.home', 'bed.occupied', 'phone.charging', 'phone.active', 'computer.active', 'presence', 'away']) assert.ok(!sent.includes(key), `${key} in a body sent`);
    await ctx.server.api(`/events/${away.event.id}`, { method: 'DELETE' });
    // Twelve hours on, with no new reading: it is not believed, and the speaker speaks again.
    beside((db) => db.prepare("UPDATE signals SET observed_at = ?, expires_at = ? WHERE key = 'presence.home'").run(clock() - 12 * 60 * MIN - 1000, clock() - 1000));
    const later = await leave('Library downtown');
    await waitFor(() => ctx.ha.spoken.length === spokenBefore + 1, { what: 'the announcement once the reading is stale' });
    await ctx.server.api(`/events/${later.event.id}`, { method: 'DELETE' });
    beside((db) => db.prepare('DELETE FROM signals').run());
  });
});

test('an address stored before it was checked as now (8a E5): the page saves another field, and the address is kept as it was', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-ha-address-'));
  try {
    const stored = ' http://HA.lan:8123';
    const server = await startServer({ ...pinnedClock(clock) }, { dataDir });
    try {
      const db = new Database(path.join(dataDir, 'flow.db'));
      try {
        const app = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'app'").get()?.value ?? '{}');
        db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .run(JSON.stringify({ ...app, notify: { homeAssistant: { enabled: false, url: stored, service: '', titles: true } } }));
      } finally {
        db.close();
      }
    } finally {
      await server.stop();
    }
    const again = await startServer({ ...pinnedClock(clock) }, { dataDir });
    try {
      const { data: settings } = await again.api('/settings');
      assert.equal(settings.notify.homeAssistant.url, stored);
      // The Settings page sends the whole part back, the stored address with it.
      const saved = await again.api('/settings', { method: 'PUT', body: { horizonDays: 9, notify: { homeAssistant: { ...settings.notify.homeAssistant, titles: false } } } });
      assert.equal(saved.status, 200, JSON.stringify(saved.data));
      const after = (await again.api('/settings')).data;
      assert.deepEqual([after.horizonDays, after.notify.homeAssistant.titles, after.notify.homeAssistant.url], [9, false, stored]);
      // Typed again as it is, or changed, it is judged.
      const typed = await again.api('/settings', { method: 'PUT', body: { notify: { homeAssistant: { url: 'http://HA.lan:8123' } } } });
      assert.deepEqual([typed.status, typed.data.fields], [400, { 'notify.homeAssistant.url': 'invalid' }]);
      assert.equal((await again.api('/settings')).data.notify.homeAssistant.url, stored, 'a refused request changes nothing');
    } finally {
      await again.stop();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// Phase 13 L3, through Home Assistant: the earlier last call of test/component/nudges.test.js (a server
// pinned at Monday 9:15:30 AM local, hours open all day; an hour due 11:30 AM planned at 9:30 AM, an
// hour due 12:30 PM after it), said at level 3 because the planner was asked once its start was near.
test('the earlier last call reaches Home Assistant once, on the fixed-dates channel, with its tag, and is cleared when the task is started', async () => {
  const AT = new Date(2030, 0, 7, 9, 15, 30).getTime();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-ha-soon-'));
  const ha = await fakeHomeAssistant();
  const server = await startServer({ ...ENV, ...pinnedClock(AT) }, { dataDir });
  const ctx = { dataDir, ha, server };
  try {
    await clearSeed(server);
    ctx.read = (fn) => {
      const db = new Database(path.join(dataDir, 'flow.db'), { readonly: true });
      try {
        return fn(db);
      } finally {
        db.close();
      }
    };
    const open = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '00:00', end: '24:00' }]));
    // The server's own zone is the process's, so that its night is the night of the local 9:15 AM.
    assert.equal((await server.api('/settings', { method: 'PUT', body: { workHours: open, personalHours: open, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, autoTimeZone: false } })).status, 200);
    await connect(ctx);
    const make = async (title, due) => (await server.api('/tasks', { method: 'POST', body: { title, duration_minutes: 60, category: 'work', deadline_ts: due, deadline_kind: 'hard' } })).data.task;
    const report = await make('Report', new Date(2030, 0, 7, 11, 30).getTime());
    await make('Slides', new Date(2030, 0, 7, 12, 30).getTime());
    const id = await waitFor(() => ctx.read((db) => db.prepare("SELECT id FROM nudges WHERE kind = 'last_call' AND subject_id = ? AND status = 'sent'").get(report.id)?.id), { what: 'the last call' });
    const tag = `flow-${id}`;
    await waitFor(() => ha.shown.has(tag), { what: 'the notification' });
    await ticks(4);
    assert.equal(sentFor(ha, tag).length, 1, 'once');
    assert.deepEqual([ha.shown.get(tag).data.channel, ha.shown.get(tag).data.importance], ['Flow fixed dates', 'high']);
    assert.equal(ctx.read((db) => db.prepare('SELECT level FROM nudges WHERE id = ?').get(id).level), 3);
    // Started: the call is no longer wanted, and its notification is cleared, once.
    assert.equal((await server.api('/focus/start', { method: 'POST', body: { task_id: report.id } })).status, 201);
    await waitFor(() => !ha.shown.has(tag), { what: 'the clear' });
    await ticks(4);
    assert.equal(cleared(ha, tag), 1);
    assert.equal(sentFor(ha, tag).length, 1);
    await quiet(server);
  } finally {
    await tearDown(ctx);
  }
});
