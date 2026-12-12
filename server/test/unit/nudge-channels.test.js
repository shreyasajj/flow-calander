process.env.TZ = 'UTC'; // These examples are written on the UTC clock.
// Unit: the channel outside Flow (src/nudge-channels.js) on an in-memory database: the token, the
// channel's state and what the Settings fold reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { writeProfile } from '../../src/profile.js';
import { setKv } from '../../src/plan-store.js';
import { DEFAULT_NOTIFY } from '../../src/settings.js';
import {
  channelToken, setChannelToken, channelOf, channelView, channelStatus, channelChanged, stateOf, saveState, sentThrough, ChannelError, FAILING_AFTER_MS, RELAY_KEY,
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
  assert.equal(word(ON, T0 + FAILING_AFTER_MS - 1), 'ok');
  assert.equal(word(ON, T0 + FAILING_AFTER_MS), 'failing');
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
  assert.deepEqual(stateOf(db), { state: 'untested', since: T0, last_ok_at: null, last_error: null, failing_since: null, told_failing: null, told_refused: false });
  assert.deepEqual(db.prepare('SELECT nudge_id, status, error FROM nudge_deliveries ORDER BY nudge_id').all(),
    [{ nudge_id: 'n1', status: 'pending', error: null }, { nudge_id: 'n2', status: 'refused', error: 'status_401' }, { nudge_id: 'n3', status: 'refused', error: 'status_401' }]);
});

test('what the fold reads: the settings, whether a token is set, the state, the relay and the phones', () => {
  const db = setup();
  setKv(db, 'nudges_phones', JSON.stringify({ phone0001: T0 }));
  sentNudge(db, 'w1', { status: 'pending' });
  sentNudge(db, 'w2', { status: 'sent' });
  db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status) VALUES ('w1', 'phone:phone0001', 'armed'), ('w2', 'phone:phone0001', 'armed')").run();
  assert.deepEqual(channelView(db, T0, settings({ url: 'http://ha.lan' }, { entity: 'assist_satellite.k' })), {
    home_assistant: { enabled: false, url: 'http://ha.lan', service: '', titles: true, token_set: false, state: 'off', since: null, last_ok_at: null, last_error: null, relay_ok_at: null },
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
