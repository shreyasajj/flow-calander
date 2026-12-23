process.env.TZ = 'UTC'; // These examples are written on the UTC clock.
// Unit: the channel outside Flow (src/nudge-channels.js) on an in-memory database: the token, the
// channel's state, what the Settings fold reads, and deliver with a recording fetch: every transition
// of the delivery states (7b section B), the requests it makes and the ones it never makes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { writeProfile } from '../../src/profile.js';
import { setKv } from '../../src/plan-store.js';
import { pendingNudges, waitingOf } from '../../src/nudge-store.js';
import { DEFAULT_NOTIFY } from '../../src/settings.js';
import {
  channelToken, setChannelToken, channelOf, channelView, channelStatus, channelChanged, stateOf, saveState, sentThrough, ChannelError, FAILING_AFTER_MS, RELAY_KEY,
  deliver, routeFor, speakFor, relaySeen, sendTest, listDevices, REFUSED_MESSAGE, NO_SERVICE_MESSAGE, STALE_SENDING_MS, addressChanged, relayForgotten,
} from '../../src/nudge-channels.js';

const MIN = 60 * 1000;
const T0 = Date.UTC(2030, 0, 7, 10);
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.long-lived';

function setup() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  return db;
}
/** Settings with Home Assistant as given over the defaults. */
const settings = (ha = {}, speaker = {}) => ({ getSettings: () => ({ notify: { homeAssistant: { ...DEFAULT_NOTIFY.homeAssistant, ...ha }, speaker: { ...DEFAULT_NOTIFY.speaker, ...speaker } } }) });
const ON = { enabled: true, url: 'http://ha.lan:8123', service: 'mobile_app_pixel_9' };
function sentNudge(db, id, { status = 'sent', expires = T0 + 30 * MIN } = {}) {
  db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, fact, level, due_at, expires_at, title, body, detail, reason, status, quiet, sent_at, created_at, updated_at)
    VALUES (?, ?, 'leave', 'event', 'e1', '1', 2, ?, ?, 't', 'b', 'd', ?, ?, 0, ?, ?, ?)`).run(id, `leave:${id}`, T0, expires, JSON.stringify([{ term: 'starts', start_ts: expires, end_ts: expires + MIN }]), status, T0, T0, T0);
}

test('a token is not a setting and is never read back by anything but the channel', () => {
  const db = setup();
  assert.equal(channelToken(db), null);
  assert.deepEqual(setChannelToken(db, T0, TOKEN), { set: true });
  assert.equal(channelToken(db), TOKEN);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'app'").get(), undefined, 'not in the settings row');
  // What the fold reads says only whether one is set.
  const view = channelView(db, T0, settings(ON));
  assert.equal(view.home_assistant.token_set, true);
  assert.ok(!JSON.stringify(view).includes(TOKEN));
  assert.ok(!JSON.stringify(channelStatus(db, T0, settings(ON))).includes(TOKEN));
  assert.deepEqual(setChannelToken(db, T0, null), { set: false });
  assert.equal(channelToken(db), null);
  for (const bad of [undefined, '', 'has space', 'x'.repeat(4097), 7, { token: 'x' }, 'line\nbreak']) {
    assert.throws(() => setChannelToken(db, T0, bad), (e) => e instanceof ChannelError && e.fields.token === 'invalid', String(bad));
  }
  assert.equal(channelToken(db), null, 'a refused token changes nothing');
});

test('the channel is active only when switched on, with an address, a service and a token, nudges on, and not refused', () => {
  const db = setup();
  assert.equal(channelOf(db, undefined).active, false, 'no settings: off');
  assert.equal(channelOf(db, settings(ON)).active, false, 'no token');
  setChannelToken(db, T0, TOKEN);
  const ch = channelOf(db, settings(ON));
  assert.deepEqual([ch.configured, ch.ready, ch.on, ch.active], [true, true, true, true]);
  assert.equal(channelOf(db, settings({ ...ON, service: '' })).active, false, 'no service');
  assert.equal(channelOf(db, settings({ ...ON, service: '' })).configured, true, 'a request may still be made');
  assert.equal(channelOf(db, settings({ ...ON, enabled: false })).active, false, 'switched off');
  writeProfile(db, { values: { 'nudge.enabled': false } }, { now: T0 });
  assert.equal(channelOf(db, settings(ON)).active, false, 'nudges off');
  writeProfile(db, { values: { 'nudge.enabled': true } }, { now: T0 });
  saveState(db, { ...stateOf(db), state: 'refused' });
  assert.equal(channelOf(db, settings(ON)).active, false, 'refused');
});

test('the state said: off, untested, ok, failing after 15 minutes, refused', () => {
  const db = setup();
  const word = (ha = ON, at = T0) => channelStatus(db, at, settings(ha)).home_assistant.state;
  assert.equal(word({ ...ON, enabled: false }), 'off');
  assert.equal(word(), 'untested');
  saveState(db, { ...stateOf(db), state: 'ok', last_ok_at: T0 - MIN, failing_since: T0 });
  assert.equal(word(ON, T0 + FAILING_AFTER_MS), 'ok', 'not answered for 15 minutes is not failing until a probe failed');
  saveState(db, { ...stateOf(db), failing_checked: T0 });
  assert.equal(word(ON, T0 + FAILING_AFTER_MS), 'failing');
  saveState(db, { ...stateOf(db), state: 'no_service' });
  assert.equal(word(), 'no_service');
  saveState(db, { ...stateOf(db), state: 'refused' });
  assert.equal(word(), 'refused');
  assert.deepEqual(channelStatus(db, T0, settings(ON)), { home_assistant: { enabled: true, state: 'refused', since: null, last_ok_at: T0 - MIN, last_error: null } });
});

test('a saved token, address or service makes a refused channel untested, and what it refused and still stands owed again', () => {
  const db = setup();
  sentNudge(db, 'n1');
  sentNudge(db, 'n2', { expires: T0 - 1 });
  sentNudge(db, 'n3', { status: 'answered' });
  for (const id of ['n1', 'n2', 'n3']) db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status, attempts, error) VALUES (?, 'home_assistant', 'refused', 1, 'status_401')").run(id);
  channelChanged(db, T0);
  assert.equal(stateOf(db).state, 'untested', 'not refused: nothing to do');
  assert.deepEqual(db.prepare("SELECT status FROM nudge_deliveries ORDER BY nudge_id").all().map((r) => r.status), ['refused', 'refused', 'refused']);
  saveState(db, { ...stateOf(db), state: 'refused', last_error: 'status_401', told_refused: true });
  setChannelToken(db, T0, TOKEN);
  assert.deepEqual(stateOf(db), { state: 'untested', since: T0, last_ok_at: null, last_error: null, failing_since: null, failing_checked: null, told_failing: null, told_refused: false, probed_at: null, check_service: false });
  assert.deepEqual(db.prepare('SELECT nudge_id, status, error FROM nudge_deliveries ORDER BY nudge_id').all(),
    [{ nudge_id: 'n1', status: 'pending', error: null }, { nudge_id: 'n2', status: 'refused', error: 'status_401' }, { nudge_id: 'n3', status: 'refused', error: 'status_401' }]);
});

test('a new origin for Home Assistant forgets the token, the relay and what was learnt of the old one; a new service forgets the relay', () => {
  const db = setup();
  setChannelToken(db, T0, TOKEN);
  setKv(db, RELAY_KEY, String(T0));
  saveState(db, { ...stateOf(db), state: 'ok', since: T0, last_ok_at: T0 });
  // The same origin, another path: the token stays.
  assert.deepEqual(addressChanged(db, T0 + MIN, ON, { ...ON, url: 'http://ha.lan:8123/' }), { moved: false });
  assert.equal(channelToken(db), TOKEN);
  assert.equal(channelView(db, T0, settings(ON)).home_assistant.relay_ok_at, T0);
  // No address before: nothing to forget (the token may be entered first).
  assert.deepEqual(addressChanged(db, T0 + MIN, { ...ON, url: '' }, ON), { moved: false });
  assert.equal(channelToken(db), TOKEN);
  for (const url of ['https://ha.lan:8123', 'http://ha.lan:8124', 'http://other.test:8123', '']) {
    setChannelToken(db, T0, TOKEN);
    setKv(db, RELAY_KEY, String(T0));
    saveState(db, { ...stateOf(db), state: 'ok', since: T0, last_ok_at: T0 });
    assert.deepEqual(addressChanged(db, T0 + 2 * MIN, ON, { ...ON, url }), { moved: true }, url);
    assert.equal(channelToken(db), null, url);
    const view = channelView(db, T0 + 2 * MIN, settings({ ...ON, url, enabled: false })).home_assistant;
    assert.deepEqual([view.token_set, view.relay_ok_at, view.state, view.last_ok_at, view.since], [false, null, 'off', null, T0 + 2 * MIN], url);
  }
  setChannelToken(db, T0, TOKEN);
  setKv(db, RELAY_KEY, String(T0));
  assert.deepEqual(addressChanged(db, T0 + 3 * MIN, ON, { ...ON, service: 'mobile_app_other' }), { moved: false });
  assert.equal(channelToken(db), TOKEN);
  assert.equal(channelView(db, T0, settings(ON)).home_assistant.relay_ok_at, null, 'another phone: the relay is not known to work there');
  setKv(db, RELAY_KEY, String(T0));
  relayForgotten(db);
  assert.equal(channelView(db, T0, settings(ON)).home_assistant.relay_ok_at, null);
});

test('a success at another address or phone is not trusted: the last success and the failing go, the state is untested (review L4)', () => {
  const db = setup();
  setChannelToken(db, T0, TOKEN);
  const was = { ...stateOf(db), state: 'ok', since: T0, last_ok_at: T0, failing_since: T0 + MIN, failing_checked: T0 + MIN, told_failing: T0 + MIN };
  for (const after of [{ ...ON, service: 'mobile_app_other' }, { ...ON, url: 'http://ha.lan:8123/path' }]) {
    saveState(db, was);
    assert.deepEqual(addressChanged(db, T0 + 5 * MIN, ON, after), { moved: false });
    const st = stateOf(db);
    assert.deepEqual([st.state, st.since, st.last_ok_at, st.failing_since, st.failing_checked, st.told_failing], ['untested', T0 + 5 * MIN, null, null, null, null], JSON.stringify(after));
    assert.equal(channelToken(db), TOKEN, 'the same origin keeps the token');
  }
  // Nothing learnt: nothing written.
  saveState(db, { ...stateOf(db), since: T0 });
  addressChanged(db, T0 + 6 * MIN, ON, { ...ON, service: 'mobile_app_third' });
  assert.equal(stateOf(db).since, T0);
  // The same address and phone: nothing forgotten.
  saveState(db, was);
  addressChanged(db, T0 + 7 * MIN, ON, { ...ON, titles: false });
  assert.equal(stateOf(db).last_ok_at, T0);
});

test('the fold reads whether Flow speaks up at all (review L4)', () => {
  const db = setup();
  assert.equal(channelView(db, T0, settings(ON)).home_assistant.nudges_on, true);
  writeProfile(db, { values: { 'nudge.enabled': false } }, { now: T0 });
  assert.equal(channelView(db, T0, settings(ON)).home_assistant.nudges_on, false);
});

test('what the fold reads: the settings, whether a token is set, the state, the relay and the phones', () => {
  const db = setup();
  setKv(db, 'nudges_phones', JSON.stringify({ phone0001: T0 }));
  sentNudge(db, 'w1', { status: 'pending' });
  sentNudge(db, 'w2', { status: 'sent' });
  db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status) VALUES ('w1', 'phone:phone0001', 'armed'), ('w2', 'phone:phone0001', 'armed')").run();
  assert.deepEqual(channelView(db, T0, settings({ url: 'http://ha.lan' }, { entity: 'assist_satellite.k' })), {
    home_assistant: { enabled: false, url: 'http://ha.lan', service: '', titles: true, token_set: false, state: 'off', since: null, last_ok_at: null, last_error: null, relay_ok_at: null, nudges_on: true },
    speaker: { enabled: false, entity: 'assist_satellite.k', tts: '' },
    phones: { reporting: 1, armed: 1 },
  });
  setKv(db, RELAY_KEY, String(T0 - MIN));
  assert.equal(channelView(db, T0, settings()).home_assistant.relay_ok_at, T0 - MIN);
  assert.deepEqual(channelView(db, T0, settings()).phones.reporting, 1);
});

test('only a nudge given to Home Assistant can be answered through it', () => {
  const db = setup();
  sentNudge(db, 'n1');
  sentNudge(db, 'n2');
  db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status) VALUES ('n1', 'home_assistant', 'sent'), ('n2', 'in_app', 'sent')").run();
  assert.equal(sentThrough(db, 'n1'), true);
  assert.equal(sentThrough(db, 'n2'), false);
  assert.equal(sentThrough(db, 'nope'), false);
});

/**
 * A recording fetch: each call is kept with its body read back; `answer(n, req)` says what the n-th
 * call gets: { status, body } or { throw: an error class }. `onCall` sees the database at the moment of the call.
 */
function recorder(answer = () => ({ status: 200 }), onCall = () => {}) {
  const calls = [];
  const fetch = async (url, init) => {
    const req = { url, method: init.method, headers: init.headers, redirect: init.redirect, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(req);
    onCall(req);
    const a = answer(calls.length, req);
    if (a.throw) throw Object.assign(new Error('no answer'), { name: a.throw });
    return { status: a.status, json: async () => a.body ?? {} };
  };
  return { calls, fetch };
}
/** A channel set up (token stored) and its deps: what it logs and the messages it puts in Flow's list. */
function channel(db, { ha = ON, answer, onCall } = {}) {
  setChannelToken(db, T0 - MIN, TOKEN);
  const rec = recorder(answer, onCall);
  const logs = [];
  const told = [];
  const emitted = [];
  const deps = { ...settings(ha), fetch: rec.fetch, log: (line) => logs.push(line), notify: (message, kind) => told.push([message, kind]), emit: (e) => emitted.push(e) };
  return { ...rec, logs, told, emitted, deps };
}
const owe = (db, id, status = 'pending', fields = {}) => {
  const row = { nudge_id: id, channel: 'home_assistant', status, attempts: 0, next_attempt_at: null, sent_at: null, withdrawn_at: null, error: null, ...fields };
  db.prepare(`INSERT INTO nudge_deliveries (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((k) => `@${k}`).join(', ')})`).run(row);
};
const delivery = (db, id) => db.prepare("SELECT status, attempts, next_attempt_at, sent_at, withdrawn_at, error FROM nudge_deliveries WHERE nudge_id = ? AND channel = 'home_assistant'").get(id);
const nudgesOf = (db) => db.prepare('SELECT * FROM nudges ORDER BY id').all();

test('with no channel entered, delivering asks no host', async () => {
  const db = setup();
  sentNudge(db, 'n1');
  sentNudge(db, 'n2', { status: 'answered' });
  owe(db, 'n1');
  owe(db, 'n2', 'sent', { sent_at: T0 });
  const fetch = () => { throw new Error('no request may be made'); };
  assert.deepEqual(await deliver(db, T0, { ...settings(ON), fetch }), { sent: 0, failed: 0, withdrawn: 1 });
  assert.equal(delivery(db, 'n1').status, 'cancelled');
  assert.deepEqual(delivery(db, 'n2'), { status: 'withdrawn', attempts: 0, next_attempt_at: null, sent_at: T0, withdrawn_at: T0, error: 'not_set' });
  // Nothing owed: nothing read past the one query, nothing written.
  const before = db.prepare('SELECT COUNT(*) AS n FROM kv').get().n;
  assert.deepEqual(await deliver(db, T0, { ...settings(ON), fetch }), { sent: 0, failed: 0, withdrawn: 0 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kv').get().n, before);
});

test('a delivery owed is sent once, with its tag and its words at now; buttons only once the relay was seen', async () => {
  const db = setup();
  sentNudge(db, 'n1');
  owe(db, 'n1');
  const nudges = nudgesOf(db);
  const { calls, deps, logs } = channel(db);
  assert.deepEqual(await deliver(db, T0, deps), { sent: 1, failed: 0, withdrawn: 0 });
  assert.equal(calls.length, 1);
  const [req] = calls;
  assert.equal(req.url, 'http://ha.lan:8123/api/services/notify/mobile_app_pixel_9');
  assert.equal(req.redirect, 'error');
  assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(req.body.data.tag, 'flow-n1');
  assert.equal(req.body.data.actions, undefined, 'no button before the relay was seen');
  assert.equal(req.body.data.timeout, 30 * 60);
  assert.deepEqual(delivery(db, 'n1'), { status: 'sent', attempts: 1, next_attempt_at: null, sent_at: T0, withdrawn_at: null, error: null });
  assert.equal(stateOf(db).state, 'ok');
  assert.equal(stateOf(db).last_ok_at, T0);
  assert.deepEqual(nudgesOf(db), nudges, 'the channel changes no column of nudges (N20)');
  // Sent: however often it is called again, nothing more is asked while it stands.
  for (let i = 1; i <= 5; i++) await deliver(db, T0 + i * MIN, deps);
  assert.equal(calls.length, 1);
  assert.deepEqual(logs, []);
  // With the relay seen, the next one carries the nudge's own buttons.
  sentNudge(db, 'n2');
  owe(db, 'n2');
  setKv(db, RELAY_KEY, String(T0));
  await deliver(db, T0 + 6 * MIN, deps);
  assert.deepEqual(calls[1].body.data.actions, [{ action: 'FLOW_ACK_n2', title: 'OK' }]);
});

test('titles off: the message is the safe body and names no title; titles on: the detail', async () => {
  const db = setup();
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at, updated_at) VALUES ('e1', 'Dentist with Dr Rao', ?, ?, ?, ?)").run(T0 + 30 * MIN, T0 + 60 * MIN, T0, T0);
  sentNudge(db, 'n1');
  sentNudge(db, 'n2');
  owe(db, 'n1');
  const off = channel(db, { ha: { ...ON, titles: false } });
  await deliver(db, T0, off.deps);
  assert.ok(!JSON.stringify(off.calls[0].body).toLowerCase().includes('dentist'));
  owe(db, 'n2');
  const on = channel(db);
  await deliver(db, T0, on.deps);
  assert.ok(on.calls[0].body.message.includes('Dentist with Dr Rao'));
  assert.ok(!on.calls[0].body.title.includes('Dentist'), 'the title is always the safe one');
});

test('the attempt is counted before the request; one left in doubt is sent again with the same tag', async () => {
  const db = setup();
  sentNudge(db, 'n1');
  owe(db, 'n1');
  const seen = [];
  const { calls, deps } = channel(db, { onCall: () => seen.push(delivery(db, 'n1')) });
  await deliver(db, T0, deps);
  assert.deepEqual(seen[0], { status: 'sending', attempts: 1, next_attempt_at: T0, sent_at: null, withdrawn_at: null, error: null });
  // A restart between the request and its record leaves it sending: in flight, nothing is asked; past STALE_SENDING_MS it is tried again.
  db.prepare("UPDATE nudge_deliveries SET status = 'sending', sent_at = NULL, next_attempt_at = ? WHERE nudge_id = 'n1'").run(T0);
  await deliver(db, T0 + STALE_SENDING_MS - 1, deps);
  assert.equal(calls.length, 1);
  await deliver(db, T0 + STALE_SENDING_MS, deps);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.data.tag, calls[0].body.data.tag);
  assert.deepEqual(delivery(db, 'n1'), { status: 'sent', attempts: 2, next_attempt_at: null, sent_at: T0 + STALE_SENDING_MS, withdrawn_at: null, error: null });
  // In doubt and no longer standing: a clear, not a send.
  sentNudge(db, 'n2', { status: 'answered' });
  owe(db, 'n2', 'sending', { attempts: 1, next_attempt_at: T0 });
  await deliver(db, T0 + STALE_SENDING_MS, deps);
  assert.deepEqual(calls[2].body, { message: 'clear_notification', data: { tag: 'flow-n2' } });
});

test('a send that timed out may have been shown: once the nudge is answered it is cleared, exactly once', async () => {
  const db = setup();
  sentNudge(db, 'n1', { expires: T0 + 60 * MIN });
  owe(db, 'n1');
  // Home Assistant took the request and its answer never came back.
  const { calls, deps } = channel(db, { answer: (n) => (n === 1 ? { throw: 'TimeoutError' } : { status: 200 }) });
  await deliver(db, T0, deps);
  assert.deepEqual(delivery(db, 'n1'), { status: 'failed', attempts: 1, next_attempt_at: T0 + 30 * 1000, sent_at: null, withdrawn_at: null, error: 'TimeoutError' });
  db.prepare("UPDATE nudges SET status = 'answered' WHERE id = 'n1'").run();
  for (let t = T0 + 31 * 1000; t < T0 + 10 * MIN; t += 30 * 1000) await deliver(db, t, deps);
  const clears = calls.filter((c) => c.body?.message === 'clear_notification');
  assert.deepEqual(clears.map((c) => c.body.data.tag), ['flow-n1']);
  assert.equal(calls.filter((c) => c.body?.data?.tag === 'flow-n1' && c.body.message !== 'clear_notification').length, 1, 'not sent again');
  assert.equal(delivery(db, 'n1').status, 'withdrawn');
  assert.equal(delivery(db, 'n1').withdrawn_at, T0 + 31 * 1000);
  // Cancelled while in doubt (the switch turned off), then answered: cleared too.
  sentNudge(db, 'n2', { expires: T0 + 60 * MIN });
  owe(db, 'n2', 'failed', { attempts: 1, next_attempt_at: T0 + 11 * MIN, error: 'TypeError' });
  const off = channel(db, { ha: { ...ON, enabled: false } });
  await deliver(db, T0 + 11 * MIN, off.deps);
  assert.equal(delivery(db, 'n2').status, 'cancelled');
  await deliver(db, T0 + 12 * MIN, off.deps);
  assert.equal(off.calls.length, 0, 'it still stands: nothing to clear');
  db.prepare("UPDATE nudges SET status = 'answered' WHERE id = 'n2'").run();
  await deliver(db, T0 + 13 * MIN, off.deps);
  assert.deepEqual(off.calls.map((c) => c.body), [{ message: 'clear_notification', data: { tag: 'flow-n2' } }]);
  assert.equal(delivery(db, 'n2').status, 'withdrawn');
  // In doubt, then answered with a status: still in doubt (the first may have been shown).
  sentNudge(db, 'n5', { expires: T0 + 60 * MIN });
  owe(db, 'n5', 'failed', { attempts: 1, next_attempt_at: T0, error: 'TimeoutError' });
  const later = channel(db, { answer: (n) => (n === 1 ? { status: 502 } : { status: 200 }) });
  await deliver(db, T0 + 13 * MIN, later.deps);
  assert.equal(delivery(db, 'n5').error, 'status_502+doubt');
  db.prepare("UPDATE nudges SET status = 'answered' WHERE id = 'n5'").run();
  await deliver(db, T0 + 13 * MIN, later.deps);
  assert.deepEqual(later.calls[1].body, { message: 'clear_notification', data: { tag: 'flow-n5' } });
  // A delivery that got an HTTP status, or never left, is never cleared.
  for (const [id, fields] of [['n3', { attempts: 1, error: 'status_502' }], ['n4', { attempts: 0 }]]) {
    sentNudge(db, id, { status: 'answered' });
    owe(db, id, 'failed', { next_attempt_at: T0, ...fields });
  }
  const after = channel(db);
  await deliver(db, T0 + 14 * MIN, after.deps);
  assert.equal(after.calls.length, 0);
  assert.deepEqual([delivery(db, 'n3').status, delivery(db, 'n4').status], ['cancelled', 'cancelled']);
});

test('a gentle nudge is not given to Home Assistant more than 15 minutes after it was said; a time to leave, a level 3 and a last call of any level are, until their time', async () => {
  const db = setup();
  const kinds = { gentle: ['up_next', 1], leave: ['leave', 2], last: ['last_call', 3], about: ['last_call', 2] };
  for (const [id, [kind, level]] of Object.entries(kinds)) {
    sentNudge(db, id, { expires: T0 + 6 * 60 * MIN });
    db.prepare('UPDATE nudges SET kind = ?, level = ? WHERE id = ?').run(kind, level, id);
    owe(db, id);
  }
  // Home Assistant fails at T, through the night, and is back five hours later.
  const { calls, deps, clock } = timed(db, (n, req, at) => (at < T0 + 5 * 60 * MIN ? { throw: 'TypeError' } : { status: 200 }));
  for (clock.now = T0; clock.now < T0 + 6 * 60 * MIN - MIN; clock.now += MIN) await deliver(db, clock.now, deps);
  const notifies = (id) => calls.filter((c) => c.body?.data?.tag === `flow-${id}` && c.body.message !== 'clear_notification');
  assert.ok(notifies('gentle').length > 0);
  assert.ok(notifies('gentle').every((c) => c.at <= T0 + 15 * MIN), 'no notify for the gentle one after 15 minutes');
  assert.equal(delivery(db, 'gentle').status, 'cancelled');
  assert.deepEqual([delivery(db, 'leave').status, delivery(db, 'last').status, delivery(db, 'about').status], ['sent', 'sent', 'sent']);
  assert.ok(delivery(db, 'leave').sent_at >= T0 + 5 * 60 * MIN && delivery(db, 'leave').sent_at <= T0 + 5 * 60 * MIN + 5 * MIN, 'at its next try once Home Assistant is back');
  // Its attempts got no answer, so it may have been shown: once it stops standing it is cleared.
  db.prepare("UPDATE nudges SET status = 'answered' WHERE id = 'gentle'").run();
  await deliver(db, clock.now, deps);
  assert.deepEqual(calls.at(-1).body, { message: 'clear_notification', data: { tag: 'flow-gentle' } });
});

test('unreachable is tried again after 30 seconds, 2 minutes, 5 minutes, and never at or after expires_at', async () => {
  const db = setup();
  sentNudge(db, 'n1', { expires: T0 + 13 * MIN });
  owe(db, 'n1');
  const { calls, deps, logs } = channel(db, { answer: () => ({ throw: 'TimeoutError' }) });
  const at = [];
  for (let t = T0; t < T0 + 20 * MIN; t += 10 * 1000) {
    const before = calls.length;
    await deliver(db, t, deps);
    if (calls.length > before) at.push((t - T0) / 1000);
  }
  const sends = calls.map((c, i) => [c, at[i]]).filter(([c]) => c.method === 'POST' && c.body.message !== 'clear_notification').map(([, t]) => t);
  assert.deepEqual(sends, [0, 30, 150, 450, 750], 'then every 5 minutes; a sixth would be at 17.5 minutes, past expires_at');
  assert.ok(calls.some((c, i) => c.method === 'GET' && at[i] === 900), 'at 15 minutes, the probe');
  // Every attempt timed out, so each may have been shown: once the nudge's time passed, it is cleared.
  assert.ok(calls.every((c, i) => c.body?.message !== 'clear_notification' || at[i] >= 780));
  assert.equal(delivery(db, 'n1').status, 'withdrawn');
  assert.deepEqual(logs.slice(0, 5), Array(5).fill('nudge home_assistant failed: TimeoutError'));
});

test('a 5xx is a failure; the channel is failing after 15 minutes and says so once per outage', async () => {
  const db = setup();
  sentNudge(db, 'n1', { expires: T0 + 60 * MIN });
  owe(db, 'n1');
  let up = false;
  const { deps, told, emitted, logs } = channel(db, { answer: () => (up ? { status: 200 } : { status: 502 }) });
  for (let t = T0; t <= T0 + 16 * MIN; t += MIN) await deliver(db, t, deps);
  assert.equal(logs[0], 'nudge home_assistant failed: status_502');
  assert.deepEqual(told, [['Flow has not reached Home Assistant since 10 AM.', 'warning']]);
  assert.deepEqual(emitted, ['nudges.changed']);
  assert.equal(channelStatus(db, T0 + 16 * MIN, deps).home_assistant.state, 'failing');
  up = true;
  await deliver(db, T0 + 21 * MIN, deps);
  assert.equal(delivery(db, 'n1').status, 'sent');
  assert.equal(stateOf(db).failing_since, null);
  assert.equal(told.length, 1);
});

test('at most three requests a call, clears first, then the highest level and the soonest', async () => {
  const db = setup();
  for (const id of ['a', 'b', 'c', 'd']) {
    sentNudge(db, id);
    owe(db, id);
  }
  db.prepare("UPDATE nudges SET level = 3 WHERE id = 'd'").run();
  db.prepare("UPDATE nudges SET due_at = due_at - 1 WHERE id = 'c'").run();
  sentNudge(db, 'gone', { status: 'withdrawn' });
  owe(db, 'gone', 'sent', { sent_at: T0 - MIN });
  const { calls, deps } = channel(db);
  await deliver(db, T0, deps);
  assert.deepEqual(calls.map((c) => c.body.data.tag), ['flow-gone', 'flow-d', 'flow-c']);
  await deliver(db, T0, deps);
  assert.deepEqual(calls.slice(3).map((c) => c.body.data.tag), ['flow-a', 'flow-b']);
});

test('a row answered, or the switch turned off, between the pass and the send: cancelled and never sent', async () => {
  const db = setup();
  sentNudge(db, 'n1', { status: 'answered' });
  sentNudge(db, 'n2');
  owe(db, 'n1');
  owe(db, 'n2');
  const off = channel(db, { ha: { ...ON, enabled: false } });
  await deliver(db, T0, off.deps);
  assert.equal(off.calls.length, 0);
  assert.deepEqual([delivery(db, 'n1').status, delivery(db, 'n2').status], ['cancelled', 'cancelled']);
  // nudge.send at confirm is off too.
  sentNudge(db, 'n3');
  owe(db, 'n3');
  writeProfile(db, { values: { 'nudge.enabled': false } }, { now: T0 });
  const on = channel(db);
  await deliver(db, T0, on.deps);
  assert.equal(on.calls.length, 0);
  assert.equal(delivery(db, 'n3').status, 'cancelled');
  // Answered after the settle and before its turn: read again, not sent.
  writeProfile(db, { values: { 'nudge.enabled': true } }, { now: T0 });
  sentNudge(db, 'n4');
  sentNudge(db, 'n5');
  owe(db, 'n4');
  owe(db, 'n5');
  const racing = channel(db, { onCall: () => db.prepare("UPDATE nudges SET status = 'answered' WHERE id = 'n5'").run() });
  await deliver(db, T0, racing.deps);
  assert.deepEqual(racing.calls.map((c) => c.body.data.tag), ['flow-n4']);
  await deliver(db, T0, racing.deps);
  assert.equal(delivery(db, 'n5').status, 'cancelled');
});

test('a clear that fails for three minutes and then goes through: cleared, while the notification may still be up', async () => {
  const db = setup();
  sentNudge(db, 'n1', { expires: T0 + 60 * MIN });
  owe(db, 'n1', 'sent', { attempts: 1, sent_at: T0 });
  db.prepare("UPDATE nudges SET status = 'answered' WHERE id = 'n1'").run();
  const clock = { now: T0 };
  const { calls, deps } = channel(db, { answer: () => (clock.now < T0 + 3 * MIN ? { throw: 'TimeoutError' } : { status: 200 }) });
  for (clock.now = T0; clock.now < T0 + 20 * MIN; clock.now += 10 * 1000) await deliver(db, clock.now, deps);
  assert.equal(delivery(db, 'n1').status, 'withdrawn');
  assert.equal(delivery(db, 'n1').error, null, 'cleared, not given up');
  assert.equal(calls.length, 4, 'at 0, 30 seconds, 2.5 and 7.5 minutes');
  assert.equal(delivery(db, 'n1').withdrawn_at, T0 + 450 * 1000);
});

test('one request of a tick is kept for a level 3 send: clears never crowd out a fixed date', async () => {
  const db = setup();
  for (const id of ['c1', 'c2', 'c3']) {
    sentNudge(db, id, { status: 'answered' });
    owe(db, id, 'sent', { attempts: 1, sent_at: T0 - MIN });
  }
  sentNudge(db, 'last');
  db.prepare("UPDATE nudges SET kind = 'last_call', level = 3 WHERE id = 'last'").run();
  owe(db, 'last');
  const { calls, deps } = channel(db);
  await deliver(db, T0, deps);
  assert.deepEqual(calls.map((c) => c.body.data.tag), ['flow-c1', 'flow-c2', 'flow-last']);
  await deliver(db, T0 + 1000, deps);
  assert.deepEqual(calls.slice(3).map((c) => c.body.data.tag), ['flow-c3'], 'no level 3 owed: the clears have every request');
});

test('a nudge that ended, by an answer or by the clock with no pass run, is cleared: tried again as a send is, one success, none after', async () => {
  const db = setup();
  sentNudge(db, 'n1', { expires: T0 + 5 * MIN });
  owe(db, 'n1', 'sent', { attempts: 1, sent_at: T0 });
  let fails = 2;
  const { calls, deps } = channel(db, { answer: () => (fails-- > 0 ? { throw: 'TypeError' } : { status: 200 }) });
  await deliver(db, T0 + 4 * MIN, deps);
  assert.equal(calls.length, 0, 'it stands: nothing is cleared');
  const at = [];
  for (let t = T0 + 5 * MIN; t < T0 + 15 * MIN; t += 10 * 1000) {
    const n = calls.length;
    await deliver(db, t, deps);
    if (calls.length > n) at.push((t - T0 - 5 * MIN) / 1000);
  }
  assert.deepEqual(at, [0, 30, 150], 'its time passed: three tries, 30 seconds and 2 minutes apart');
  assert.ok(calls.every((c) => c.body.message === 'clear_notification' && c.body.data.tag === 'flow-n1'));
  assert.deepEqual(delivery(db, 'n1'), { status: 'withdrawn', attempts: 1, next_attempt_at: null, sent_at: T0, withdrawn_at: T0 + 5 * MIN + 150 * 1000, error: null });
  // Failing past its time and three tries: given up.
  sentNudge(db, 'n2', { status: 'resolved', expires: T0 + 5 * MIN });
  owe(db, 'n2', 'sent', { attempts: 1, sent_at: T0 });
  const down = channel(db, { answer: () => ({ status: 500 }) });
  for (let t = T0 + 6 * MIN; t < T0 + 30 * MIN; t += 10 * 1000) await deliver(db, t, down.deps);
  assert.equal(down.calls.filter((c) => c.body?.message === 'clear_notification').length, 3);
  assert.equal(delivery(db, 'n2').error, 'clear_failed');
  // Refused: no request; withdrawn as it is.
  sentNudge(db, 'n3', { status: 'resolved' });
  owe(db, 'n3', 'sent', { attempts: 1, sent_at: T0 });
  saveState(db, { ...stateOf(db), state: 'refused', told_refused: true });
  const refused = channel(db);
  saveState(db, { ...stateOf(db), state: 'refused', told_refused: true });
  await deliver(db, T0 + 7 * MIN, refused.deps);
  assert.equal(refused.calls.length, 0);
  assert.equal(delivery(db, 'n3').error, 'refused');
});

test('refused: said once in Flow\'s list, what is owed waits refused, and a new token makes what still stands owed again', async () => {
  const db = setup();
  for (const id of ['n1', 'n2']) {
    sentNudge(db, id);
    owe(db, id);
  }
  const { calls, deps, told, logs } = channel(db, { answer: () => ({ status: 401 }) });
  await deliver(db, T0, deps);
  await deliver(db, T0 + MIN, deps);
  assert.equal(calls.length, 1, 'one refusal stops every send');
  assert.deepEqual(told, [[REFUSED_MESSAGE, 'warning']]);
  assert.deepEqual(logs, ['nudge home_assistant refused: status_401']);
  assert.deepEqual([delivery(db, 'n1').status, delivery(db, 'n2').status], ['refused', 'refused']);
  assert.equal(channelOf(db, deps).active, false);
  setChannelToken(db, T0 + 2 * MIN, 'a-new-token');
  assert.deepEqual([delivery(db, 'n1').status, delivery(db, 'n2').status], ['pending', 'pending']);
});

/** The longest stretch between `from`, the requests made and `to`. */
const longestSilence = (calls, from, to) => {
  const at = [from, ...calls.map((c) => c.at), to];
  return Math.max(...at.slice(1).map((t, i) => t - at[i]));
};
/** A recorder that notes when each request was made (`clock.now`). */
function timed(db, answer) {
  const clock = { now: T0 };
  const c = channel(db, { answer: (n, req) => answer(n, req, clock.now), onCall: (req) => { req.at = clock.now; } });
  return { ...c, clock };
}

test('a single 400 or 404 fails that row only and names no token; the phone still listed, it is sent at the next try', async () => {
  const db = setup();
  sentNudge(db, 'n1', { expires: T0 + 2 * 60 * MIN });
  owe(db, 'n1');
  const services = [{ domain: 'notify', services: { mobile_app_pixel_9: {} } }];
  const { calls, deps, told, clock } = timed(db, (n, req) => (n === 1 ? { status: 404 } : req.method === 'GET' ? { status: 200, body: services } : { status: 200 }));
  for (clock.now = T0; clock.now < T0 + 2 * 60 * MIN; clock.now += 30 * 1000) await deliver(db, clock.now, deps);
  assert.deepEqual(calls.map((c) => [c.method, c.url.replace('http://ha.lan:8123', ''), (c.at - T0) / 1000]),
    [['POST', '/api/services/notify/mobile_app_pixel_9', 0], ['GET', '/api/services', 0], ['POST', '/api/services/notify/mobile_app_pixel_9', 30]]);
  assert.equal(delivery(db, 'n1').status, 'sent');
  assert.deepEqual(told, [], 'nothing said: Home Assistant still lists the phone');
  assert.equal(stateOf(db).state, 'ok');
  assert.equal(channelOf(db, deps).active, true);
});

test('a 400 or 404 on the last request of a tick: the list is asked at the next tick, and a refused list is the token refused', async () => {
  const db = setup();
  for (const id of ['n1', 'n2', 'n3']) {
    sentNudge(db, id, { expires: T0 + 2 * 60 * MIN });
    owe(db, id);
  }
  let posts = 0;
  const { calls, deps, clock } = timed(db, (n, req) => {
    if (req.method === 'GET') return { status: 401 };
    posts += 1;
    return posts === 3 ? { status: 404 } : { status: 200 };
  });
  await deliver(db, clock.now, deps);
  assert.equal(calls.length, 3, 'three requests a tick, the last a 404');
  assert.equal(stateOf(db).check_service, true, 'the list is still to be asked');
  assert.equal(calls.some((c) => c.method === 'GET'), false, 'no request was left this tick');
  clock.now += 30 * 1000;
  await deliver(db, clock.now, deps);
  assert.deepEqual(calls.slice(3).map((c) => [c.method, c.url]), [['GET', 'http://ha.lan:8123/api/services']]);
  assert.equal(stateOf(db).state, 'refused', 'the list refused: the token');
  assert.equal(stateOf(db).check_service, false);
  assert.equal(delivery(db, 'n3').status, 'refused', 'what waits is held');
});

test('the phone no longer listed: no_service, said once without naming the token, a probe every 15 minutes, and back once Home Assistant answers', async () => {
  const db = setup();
  sentNudge(db, 'n1', { expires: T0 + 3 * 60 * MIN });
  owe(db, 'n1');
  let listed = false;
  const { calls, deps, told, clock } = timed(db, (n, req) => {
    if (req.method === 'GET' && req.url.endsWith('/api/services')) return { status: 200, body: [{ domain: 'notify', services: listed ? { mobile_app_pixel_9: {} } : {} }] };
    if (req.method === 'GET') return { status: 200, body: { message: 'API running.' } };
    return listed ? { status: 200 } : { status: 404 };
  });
  for (clock.now = T0; clock.now <= T0 + 60 * MIN; clock.now += 30 * 1000) await deliver(db, clock.now, deps);
  assert.deepEqual(told, [[NO_SERVICE_MESSAGE, 'warning']]);
  assert.ok(told.every(([m]) => !/token/i.test(m)));
  assert.equal(channelStatus(db, clock.now, deps).home_assistant.state, 'no_service');
  assert.equal(channelOf(db, deps).active, false, 'the phone\'s own alarms are back');
  assert.ok(longestSilence(calls, T0, T0 + 60 * MIN) <= 15 * MIN, 'never more than 15 minutes with no request');
  listed = true;
  for (; clock.now <= T0 + 2 * 60 * MIN; clock.now += 30 * 1000) await deliver(db, clock.now, deps);
  assert.equal(delivery(db, 'n1').status, 'sent');
  assert.equal(stateOf(db).state, 'ok');
  assert.equal(told.length, 1);
  assert.ok(longestSilence(calls.filter((c) => c.at <= T0 + 60 * MIN + 15 * MIN), T0, T0 + 60 * MIN + 15 * MIN) <= 15 * MIN);
});

test('the phone gone, and the probe answered badly: a 500 leaves it gone and is asked again; a 401 makes it refused, asked no more', async () => {
  const db = setup();
  sentNudge(db, 'n1', { expires: T0 + 3 * 60 * MIN });
  owe(db, 'n1');
  const PROBE = 'http://ha.lan:8123/api/';
  let health = { status: 500 };
  const { calls, deps, told, clock } = timed(db, (n, req) => {
    if (req.method === 'GET' && req.url.endsWith('/api/services')) return { status: 200, body: [{ domain: 'notify', services: {} }] };
    return req.method === 'GET' ? health : { status: 404 };
  });
  const run = async (until) => {
    for (; clock.now <= until; clock.now += 30 * 1000) await deliver(db, clock.now, deps);
  };
  const probes = () => calls.filter((c) => c.method === 'GET' && c.url === PROBE).length;
  await run(T0 + 40 * MIN);
  assert.equal(stateOf(db).state, 'no_service');
  assert.equal(stateOf(db).last_error, 'status_500');
  assert.equal(probes(), 2, 'asked every 15 minutes');
  health = { status: 401 };
  await run(T0 + 60 * MIN);
  assert.equal(stateOf(db).state, 'refused');
  const asked = calls.length;
  await run(T0 + 120 * MIN);
  assert.equal(calls.length, asked, 'a refused channel is never asked by itself');
  assert.equal(delivery(db, 'n1').status, 'refused', 'what waited is still held');
  assert.ok(told.some(([m]) => m === REFUSED_MESSAGE));
});

test('refused (401 or 403): never asked again by itself, however long; a new token, or a test that passes, and what still stands is sent (E4)', async () => {
  const db = setup();
  sentNudge(db, 'n1', { expires: T0 + 30 * 60 * MIN });
  owe(db, 'n1');
  let good = false;
  const { calls, deps, told, clock } = timed(db, () => (good ? { status: 200 } : { status: 403 }));
  for (clock.now = T0; clock.now <= T0 + 24 * 60 * MIN; clock.now += 60 * 1000) await deliver(db, clock.now, deps);
  assert.deepEqual(told, [[REFUSED_MESSAGE, 'warning']]);
  assert.deepEqual(calls.map((c) => [c.method, (c.at - T0) / MIN]), [['POST', 0]], 'the one refused send, and no request after it in a day');
  assert.equal(stateOf(db).state, 'refused');
  assert.equal(delivery(db, 'n1').status, 'refused');
  // Home Assistant would answer again (the owner fixed it there): still nothing is asked by itself.
  good = true;
  for (let t = clock.now; t <= clock.now + 60 * MIN; t += 60 * 1000) await deliver(db, t, deps);
  assert.equal(calls.length, 1, 'not noticed until the owner acts');
  // The owner tests it: answered, untested no more, and what still stands is sent at the next tick.
  clock.now += 61 * MIN;
  assert.deepEqual(await sendTest(db, clock.now, deps), { ok: true });
  clock.now += 30 * 1000;
  await deliver(db, clock.now, deps);
  assert.equal(delivery(db, 'n1').status, 'sent');
  assert.equal(stateOf(db).state, 'ok');
});

test('refused, then a new token is saved: the channel is untested and asked at once (E4)', async () => {
  const db = setup();
  sentNudge(db, 'n1', { expires: T0 + 3 * 60 * MIN });
  owe(db, 'n1');
  let good = false;
  const { calls, deps, clock } = timed(db, () => (good ? { status: 200 } : { status: 401 }));
  for (clock.now = T0; clock.now <= T0 + 60 * MIN; clock.now += 30 * 1000) await deliver(db, clock.now, deps);
  assert.equal(calls.length, 1);
  good = true;
  setChannelToken(db, clock.now, TOKEN);
  assert.equal(stateOf(db).state, 'untested');
  await deliver(db, clock.now, deps);
  assert.equal(delivery(db, 'n1').status, 'sent');
  assert.equal(calls.length, 2);
});

test('not reached is said only after a failed probe: one timeout, then Home Assistant answers, and nothing is said', async () => {
  const db = setup();
  const { calls, deps, told, clock } = timed(db, (n) => (n === 1 ? { throw: 'TimeoutError' } : { status: 200 }));
  assert.deepEqual(await sendTest(db, T0, deps), { ok: false, error: 'unreachable' });
  assert.equal(stateOf(db).failing_since, T0);
  for (clock.now = T0 + MIN; clock.now <= T0 + 16 * MIN; clock.now += 30 * 1000) {
    await deliver(db, clock.now, deps);
    assert.notEqual(channelStatus(db, clock.now, deps).home_assistant.state, 'failing');
  }
  assert.deepEqual(told, []);
  assert.deepEqual(calls.slice(1).map((c) => [c.method, c.url, c.at]), [['GET', 'http://ha.lan:8123/api/', T0 + 15 * MIN]], 'the one probe, at 15 minutes');
  assert.equal(stateOf(db).failing_since, null);
  // The send that timed out and was then answered: its clear goes through, and nothing is said either.
  sentNudge(db, 'n1', { expires: T0 + 60 * MIN });
  owe(db, 'n1');
  const again = timed(db, (n) => (n === 1 ? { throw: 'TimeoutError' } : { status: 200 }));
  await deliver(db, T0 + 20 * MIN, again.deps);
  db.prepare("UPDATE nudges SET status = 'answered' WHERE id = 'n1'").run();
  for (let t = T0 + 21 * MIN; t <= T0 + 40 * MIN; t += 30 * 1000) await deliver(db, t, again.deps);
  assert.deepEqual(again.told, []);
});

test('the route: Home Assistant only for what sounds, when active, and never beside an armed phone (N25)', () => {
  const db = setup();
  sentNudge(db, 'n1');
  sentNudge(db, 'n2');
  db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status) VALUES ('n2', 'phone:phone0001', 'armed')").run();
  setChannelToken(db, T0, TOKEN);
  const active = channelOf(db, settings(ON));
  const row = (id, extra = {}) => ({ id, kind: 'leave', level: 2, ...extra });
  assert.equal(routeFor(db, active, row('n1'), false), 'home_assistant');
  assert.equal(routeFor(db, active, row('n1'), true), null, 'quiet');
  assert.equal(routeFor(db, active, row('n1', { level: 0 }), false), null, 'level 0');
  assert.equal(routeFor(db, active, row('n1', { kind: 'message' }), false), null, 'a message');
  assert.equal(routeFor(db, active, row('n2'), false), null, 'the phone holds it');
  assert.equal(routeFor(db, channelOf(db, settings({ ...ON, enabled: false })), row('n1'), false), null, 'off');
});

test('the test: not set, ok, unreachable, refused, no service; its button proves the relay and clears it', async () => {
  const db = setup();
  const none = recorder();
  assert.deepEqual(await sendTest(db, T0, { ...settings(ON), fetch: none.fetch }), { ok: false, error: 'not_set' });
  assert.deepEqual(await listDevices(db, { ...settings(ON), fetch: none.fetch }), { error: 'not_set' });
  assert.equal(none.calls.length, 0);
  const answers = [{ status: 200 }, { throw: 'TypeError' }, { status: 403 }, { status: 400 }];
  const { calls, deps, logs } = channel(db, { answer: (n) => answers[n - 1] });
  const replies = [];
  for (let i = 0; i < 4; i++) replies.push(await sendTest(db, T0, deps));
  assert.deepEqual(replies, [{ ok: true }, { ok: false, error: 'unreachable' }, { ok: false, error: 'refused' }, { ok: false, error: 'no_service' }]);
  assert.deepEqual(calls[0].body.data.actions, [{ action: 'FLOW_TEST_OK', title: 'It arrived' }]);
  assert.deepEqual(logs, ['nudge home_assistant test failed: TypeError', 'nudge home_assistant test refused: status_403', 'nudge home_assistant test no_service: status_400']);
  assert.equal(stateOf(db).told_refused, 'refused', 'the owner saw the refusal in the reply: no message as well');
  // The relay is seen: buttons from now on, and the test notification is cleared at the next deliver.
  setChannelToken(db, T0, TOKEN);
  assert.equal(relaySeen(db, T0 + MIN), false);
  assert.equal(relaySeen(db, T0 + 2 * MIN), true, 'a second press reports the first');
  const after = channel(db);
  await deliver(db, T0 + 3 * MIN, after.deps);
  await deliver(db, T0 + 4 * MIN, after.deps);
  assert.deepEqual(after.calls.map((c) => c.body), [{ message: 'clear_notification', data: { tag: 'flow-test' } }]);
});

test('blocked or unblocked moves waiting, as pending.alarms changes then; nothing else the state records does', async () => {
  const db = setup();
  const { deps } = channel(db, { answer: (n) => [{ status: 200 }, { status: 401 }, { throw: 'TimeoutError' }, { status: 200 }][n - 1] });
  const alarms = () => pendingNudges(db, T0, deps).alarms;
  const w0 = waitingOf(db);
  assert.equal(alarms(), false);
  await sendTest(db, T0, deps);
  assert.equal(waitingOf(db), w0, 'ok: nothing for a phone changed');
  await sendTest(db, T0, deps);
  assert.equal(alarms(), true);
  assert.equal(waitingOf(db), w0 + 1, 'a test refused');
  saveState(db, { ...stateOf(db), last_error: 'x' });
  assert.equal(waitingOf(db), w0 + 1);
  saveState(db, { ...stateOf(db), state: 'no_service' });
  assert.equal(waitingOf(db), w0 + 1, 'still blocked');
  saveState(db, { ...stateOf(db), state: 'untested' });
  assert.equal([alarms(), waitingOf(db)].join(), `false,${w0 + 2}`);
});

test('the phones Home Assistant can notify, or why not', async () => {
  const db = setup();
  const services = [{ domain: 'notify', services: { mobile_app_pixel_9: {}, persistent_notification: {}, mobile_app_a: {} } }];
  const { calls, deps } = channel(db, { ha: { ...ON, service: '' }, answer: (n) => [{ status: 200, body: services }, { throw: 'TimeoutError' }, { status: 401 }][n - 1] });
  assert.deepEqual(await listDevices(db, deps), { services: ['mobile_app_a', 'mobile_app_pixel_9'] });
  assert.equal(calls[0].url, 'http://ha.lan:8123/api/services');
  assert.deepEqual(await listDevices(db, deps), { error: 'unreachable' });
  assert.deepEqual(await listDevices(db, deps), { error: 'refused' });
});

test('a row whose reason cannot be read is sent with the words it was stored with', async () => {
  const db = setup();
  sentNudge(db, 'n1');
  db.prepare("UPDATE nudges SET reason = 'not json', title = 'Stored title', body = 'Stored body', detail = 'Stored detail' WHERE id = 'n1'").run();
  owe(db, 'n1');
  const { calls, deps } = channel(db);
  await deliver(db, T0, deps);
  assert.deepEqual([calls[0].body.title, calls[0].body.message], ['Stored title', 'Stored detail']);
});

// ---------- a speaker (Task 17) ----------

const SPEAKER = { enabled: true, entity: 'assist_satellite.kitchen', tts: '' };
const departure = (db, id, { level = 2, leaveBy = true } = {}) => {
  sentNudge(db, id);
  const reason = leaveBy ? [{ term: 'leave_by', at: T0 + 10 * MIN, start_ts: T0 + 30 * MIN }] : [{ term: 'starts', start_ts: T0 + 30 * MIN, end_ts: T0 + 60 * MIN }];
  db.prepare('UPDATE nudges SET reason = ?, level = ? WHERE id = ?').run(JSON.stringify(reason), level, id);
};

test('a speaker says only a real departure, with sound, below level 3, never at night, in quiet or in time off, and only when set', () => {
  const db = setup();
  setChannelToken(db, T0, TOKEN);
  const ch = channelOf(db, settings(ON, SPEAKER));
  const free = { night: null, session: null, time_off: null, quiet: null };
  const leave = { kind: 'leave', level: 2, reason: [{ term: 'leave_by', at: T0, start_ts: T0 + MIN }] };
  assert.equal(speakFor(ch, leave, false, free), true);
  assert.equal(speakFor(ch, leave, false, { ...free, session: { until: T0 } }), true, 'a session does not hold a departure');
  for (const c of ['night', 'quiet', 'time_off']) assert.equal(speakFor(ch, leave, false, { ...free, [c]: { until: T0 } }), false, c);
  assert.equal(speakFor(ch, leave, true, free), false, 'said quietly');
  // Phase 12b: a fresh reading that nobody is home; the context says so, and nothing else reads presence.
  assert.equal(speakFor(ch, leave, false, { ...free, away: true }), false, 'nobody home');
  assert.equal(speakFor(ch, leave, false, { ...free, away: false }), true, 'home, or not known');
  assert.equal(speakFor(ch, { ...leave, level: 3 }, false, free), false, 'level 3');
  assert.equal(speakFor(ch, { ...leave, reason: [{ term: 'starts', start_ts: T0, end_ts: T0 + MIN }] }, false, free), false, 'starting soon');
  assert.equal(speakFor(ch, { ...leave, kind: 'last_call' }, false, free), false, 'not a departure');
  assert.equal(speakFor(channelOf(db, settings(ON, { ...SPEAKER, enabled: false })), leave, false, free), false, 'off by default');
  assert.equal(speakFor(channelOf(db, settings(ON, { enabled: true, entity: 'media_player.den', tts: '' })), leave, false, free), false, 'a media player with no voice');
});

test('a speaker is given body and nothing else, once, even when the server stops in the middle; a failure is never tried again', async () => {
  const db = setup();
  db.prepare("INSERT INTO events (id, title, start_ts, end_ts, created_at, updated_at) VALUES ('e1', 'Dentist with Dr Rao', ?, ?, ?, ?)").run(T0 + 30 * MIN, T0 + 60 * MIN, T0, T0);
  for (const id of ['s1', 's2', 's3']) {
    departure(db, id);
    db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status, attempts) VALUES (?, 'speaker', 'pending', 0)").run(id);
  }
  const seen = [];
  const { calls, deps, logs } = channel(db, { ha: ON, onCall: () => seen.push(db.prepare("SELECT status FROM nudge_deliveries WHERE nudge_id = 's1' AND channel = 'speaker'").get().status),
    answer: (n) => (n === 2 ? { status: 500 } : { status: 200 }) });
  deps.getSettings = settings(ON, SPEAKER).getSettings;
  await deliver(db, T0, deps);
  assert.equal(seen[0], 'sent', 'marked sent before the request');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, 'http://ha.lan:8123/api/services/assist_satellite/announce');
  assert.deepEqual(calls[0].body, { entity_id: 'assist_satellite.kitchen', message: 'Leave by 10:10 AM for your 10:30 AM appointment.' });
  assert.ok(calls.every((c) => !JSON.stringify(c.body).includes('Dentist')), 'never a title on a speaker');
  const states = db.prepare("SELECT nudge_id, status, error FROM nudge_deliveries WHERE channel = 'speaker' ORDER BY nudge_id").all();
  assert.deepEqual(states, [{ nudge_id: 's1', status: 'sent', error: null }, { nudge_id: 's2', status: 'failed', error: 'status_500' }, { nudge_id: 's3', status: 'sent', error: null }]);
  assert.deepEqual(logs, ['nudge speaker failed: status_500']);
  await deliver(db, T0 + MIN, deps);
  assert.equal(calls.length, 3, 'nothing is said twice, a failure included');
  // Switched off, or no longer standing, before its turn: never said.
  departure(db, 's4');
  departure(db, 's5');
  db.prepare("UPDATE nudges SET status = 'answered' WHERE id = 's5'").run();
  db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status, attempts) VALUES ('s4', 'speaker', 'pending', 0), ('s5', 'speaker', 'pending', 0)").run();
  deps.getSettings = settings(ON, { ...SPEAKER, enabled: false }).getSettings;
  await deliver(db, T0 + 2 * MIN, deps);
  assert.equal(calls.length, 3);
  assert.deepEqual(db.prepare("SELECT status FROM nudge_deliveries WHERE channel = 'speaker' AND nudge_id IN ('s4', 's5') ORDER BY nudge_id").all().map((r) => r.status), ['cancelled', 'cancelled']);
});
