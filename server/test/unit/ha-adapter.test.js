// Unit: what Flow asks of Home Assistant (src/ha-adapter.js), field by field. These are Flow's side of
// the assumptions in docs/HOME_ASSISTANT.md §5: they prove what Flow sends and how it reads an answer,
// never what Home Assistant does with it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pingRequest, devicesRequest, devicesOf, notifyRequest, clearRequest, testRequest, speakRequest, outcomeOf, errorOf, send,
  tagOf, actionOf, TIMEOUT_MS, TEST_ACTION, TEST_TAG, BODY_LIMIT, PHONES_LISTED, PHONE_NAME_MAX,
} from '../../src/ha-adapter.js';
import { nudgeWords, actionsOf } from '../../src/nudge-words.js';
import { KINDS } from '../../src/nudges.js';

const NOW = Date.UTC(2030, 0, 7, 10);
const HA = { url: 'http://ha.lan:8123/', service: 'mobile_app_pixel_9', titles: true };
const TOKEN = 'eyJ.long.lived';
const TITLES = { t1: 'Quarterly report', e1: 'Dentist appointment' };
/** A reason of each kind that can be sent, as the rule writes it. */
const REASONS = {
  leave: [{ term: 'leave_by', at: NOW + 5 * 60000, start_ts: NOW + 35 * 60000 }],
  up_next: [{ term: 'planned_next', start_ts: NOW + 5 * 60000, end_ts: NOW + 65 * 60000 }, { term: 'deadline', deadline_ts: NOW + 86400000, deadline_kind: 'soft' }],
  start: [{ term: 'past_recommended_start', at: NOW, margin_minutes: 30 }, { term: 'deadline', deadline_ts: NOW + 86400000, deadline_kind: 'hard' }],
  last_call: [{ term: 'latest_start', at: NOW + 15 * 60000 }, { term: 'deadline', deadline_ts: NOW + 86400000, deadline_kind: 'hard' }],
  at_risk: [{ term: 'at_risk', short_minutes: 90, options: 2 }, { term: 'deadline', deadline_ts: NOW + 86400000, deadline_kind: 'hard' }],
  follow_up: [{ term: 'waiting', on: 'Sam', since: NOW - 3 * 86400000 }],
};
const subjectOf = (kind) => (kind === 'leave' ? { type: 'event', id: 'e1' } : { type: 'task', id: 't1' });
const LEVELS = { leave: 2, up_next: 1, start: 2, last_call: 3, at_risk: 3, follow_up: 1 };
const nudgeOf = (kind) => ({ id: `n-${kind}`, expires_at: NOW + 30 * 60000 + 500, actions: actionsOf(kind), kind, level: LEVELS[kind] });
const wordsOf = (kind) => nudgeWords(kind, REASONS[kind], { now: NOW, titles: TITLES, subject: subjectOf(kind) });

test('a nudge of each kind, field by field', () => {
  for (const kind of Object.keys(REASONS)) {
    const words = wordsOf(kind);
    const r = notifyRequest(HA, TOKEN, nudgeOf(kind), words, { now: NOW, buttons: true });
    assert.equal(r.url, 'http://ha.lan:8123/api/services/notify/mobile_app_pixel_9', kind);
    assert.equal(r.method, 'POST');
    assert.deepEqual(r.headers, { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' });
    assert.deepEqual(JSON.parse(r.body), {
      title: words.title, message: words.detail,
      data: {
        tag: `flow-n-${kind}`, group: 'flow', ...(kind === 'leave' || LEVELS[kind] === 3 ? { channel: 'Flow fixed dates', importance: 'high' } : { channel: 'Flow', importance: 'default' }),
        ttl: 0, priority: 'high', timeout: 1801,
        actions: actionsOf(kind).map((a) => ({ action: `FLOW_${a.verb.toUpperCase()}_n-${kind}`, title: a.title })),
      },
    }, kind);
  }
});

test('two Android channels: a time to leave and a level 3 on "Flow fixed dates", every gentle one on "Flow"', () => {
  const channelOf = (kind, level) => JSON.parse(notifyRequest(HA, TOKEN, { ...nudgeOf(kind), level }, wordsOf(kind), { now: NOW, buttons: false }).body).data;
  assert.deepEqual([channelOf('leave', 1).channel, channelOf('leave', 2).channel], ['Flow fixed dates', 'Flow fixed dates'], 'a leave whatever its level');
  assert.deepEqual([channelOf('start', 3).channel, channelOf('start', 2).channel, channelOf('up_next', 1).channel], ['Flow fixed dates', 'Flow', 'Flow']);
  assert.deepEqual([channelOf('start', 2).importance, channelOf('at_risk', 3).importance], ['default', 'high']);
  assert.equal(JSON.parse(testRequest(HA, TOKEN).body).data.channel, 'Flow', 'the test makes the gentle channel');
});

test('titles off sends the safe text and no title of the database', () => {
  for (const kind of Object.keys(REASONS)) {
    const r = notifyRequest({ ...HA, titles: false }, TOKEN, nudgeOf(kind), wordsOf(kind), { now: NOW, buttons: true });
    const body = JSON.parse(r.body);
    assert.equal(body.message, wordsOf(kind).body, kind);
    for (const title of Object.values(TITLES)) assert.ok(!r.body.toLowerCase().includes(title.toLowerCase()), `${kind}: ${title}`);
  }
  // With titles on, the title line is still the safe one.
  const on = JSON.parse(notifyRequest(HA, TOKEN, nudgeOf('start'), wordsOf('start'), { now: NOW, buttons: false }).body);
  assert.equal(on.title, 'A good time to start');
});

test('no buttons before the relay was seen, and none for a nudge that offers none', () => {
  const r = JSON.parse(notifyRequest(HA, TOKEN, nudgeOf('leave'), wordsOf('leave'), { now: NOW, buttons: false }).body);
  assert.equal('actions' in r.data, false);
  const none = JSON.parse(notifyRequest(HA, TOKEN, { ...nudgeOf('leave'), actions: [] }, wordsOf('leave'), { now: NOW, buttons: true }).body);
  assert.equal('actions' in none.data, false);
  // At its time it removes itself; a moment before, one second.
  const late = JSON.parse(notifyRequest(HA, TOKEN, { ...nudgeOf('leave'), expires_at: NOW + 10 }, wordsOf('leave'), { now: NOW, buttons: false }).body);
  assert.equal(late.data.timeout, 1);
});

test('the clear names the same tag, on the same service', () => {
  const r = clearRequest(HA, TOKEN, tagOf('n1'));
  assert.equal(r.url, 'http://ha.lan:8123/api/services/notify/mobile_app_pixel_9');
  assert.deepEqual(JSON.parse(r.body), { message: 'clear_notification', data: { tag: 'flow-n1' } });
  assert.equal(actionOf('not_now', 'n1'), 'FLOW_NOT_NOW_n1');
});

test('the test has its own tag and one button', () => {
  const r = testRequest(HA, TOKEN);
  const body = JSON.parse(r.body);
  assert.equal(body.message, 'Flow can reach this device.');
  assert.equal(body.data.tag, TEST_TAG);
  assert.deepEqual(body.data.actions, [{ action: TEST_ACTION, title: 'It arrived' }]);
});

test('the token is checked at /api/, and the phones are read from the services', () => {
  assert.deepEqual(pingRequest('https://ha.example', TOKEN), { url: 'https://ha.example/api/', method: 'GET', headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(devicesRequest('https://ha.example//', TOKEN).url, 'https://ha.example/api/services');
  const services = [{ domain: 'light', services: { turn_on: {} } }, { domain: 'notify', services: { mobile_app_tablet: {}, persistent_notification: {}, mobile_app_pixel_9: {} } }];
  assert.deepEqual(devicesOf(services), ['mobile_app_pixel_9', 'mobile_app_tablet']);
  for (const odd of [null, {}, [], [{ domain: 'notify' }], [{ domain: 'notify', services: null }], [null]]) assert.deepEqual(devicesOf(odd), [], JSON.stringify(odd));
});

test('a speaker: a satellite announces, a media player speaks through its tts entity, nothing else', () => {
  const sat = speakRequest(HA.url, TOKEN, { entity: 'assist_satellite.kitchen', tts: '' }, 'Leave by 9:05 AM.');
  assert.equal(sat.url, 'http://ha.lan:8123/api/services/assist_satellite/announce');
  assert.deepEqual(JSON.parse(sat.body), { entity_id: 'assist_satellite.kitchen', message: 'Leave by 9:05 AM.' });
  const player = speakRequest(HA.url, TOKEN, { entity: 'media_player.hall', tts: 'tts.piper' }, 'Leave by 9:05 AM.');
  assert.equal(player.url, 'http://ha.lan:8123/api/services/tts/speak');
  assert.deepEqual(JSON.parse(player.body), { entity_id: 'tts.piper', media_player_entity_id: 'media_player.hall', message: 'Leave by 9:05 AM.' });
  assert.equal(speakRequest(HA.url, TOKEN, { entity: 'media_player.hall', tts: '' }, 'x'), null);
});

test('each status mapped to its outcome, and named by its class or number only', () => {
  for (const [status, outcome] of [[200, 'ok'], [201, 'ok'], [204, 'ok'], [401, 'refused'], [403, 'refused'], [400, 'no_service'], [404, 'no_service'], [500, 'failed'], [502, 'failed'], [302, 'failed'], [429, 'failed']]) {
    assert.equal(outcomeOf({ status }), outcome, String(status));
  }
  assert.equal(outcomeOf({ error: 'TimeoutError' }), 'failed');
  assert.equal(errorOf({ error: 'TimeoutError' }), 'TimeoutError');
  assert.equal(errorOf({ status: 503 }), 'status_503');
});

test('one request: to that address only, no redirect followed, a time limit, and never a throw', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return { status: 200, json: async () => [{ domain: 'notify', services: {} }] };
  };
  const r = await send(fetch, devicesRequest(HA.url, TOKEN));
  assert.deepEqual(r, { status: 200, body: [{ domain: 'notify', services: {} }] });
  assert.equal(calls[0].url, 'http://ha.lan:8123/api/services');
  assert.equal(calls[0].init.redirect, 'error');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(TIMEOUT_MS, 4000);
  // A body that is not JSON is no body; a request that throws is its class.
  assert.deepEqual(await send(async () => ({ status: 500, json: async () => { throw new SyntaxError('x'); } }), pingRequest(HA.url, TOKEN)), { status: 500, body: null });
  assert.deepEqual(await send(async () => { throw Object.assign(new Error('secret text'), { name: 'TimeoutError' }); }, pingRequest(HA.url, TOKEN)), { error: 'TimeoutError' });
  assert.deepEqual(await send(async () => { throw null; }, pingRequest(HA.url, TOKEN)), { error: 'Error' });
});

test('an answer is read no further than its limit; past it, a failure and never an empty list (review L2)', async () => {
  const answer = (text) => async () => new Response(text, { status: 200 });
  assert.deepEqual(await send(answer('[{"domain":"notify","services":{"mobile_app_a":{}}}]'), devicesRequest(HA.url, TOKEN)), { status: 200, body: [{ domain: 'notify', services: { mobile_app_a: {} } }] });
  assert.deepEqual(await send(answer('not json'), pingRequest(HA.url, TOKEN)), { status: 200, body: null });
  assert.deepEqual(await send(answer(''), pingRequest(HA.url, TOKEN)), { status: 200, body: null });
  // Past the limit in a stream of parts: the rest is not read.
  let pulled = 0;
  // 64 MB in all, so a reader with no limit ends too; the limit is 4 MB whatever the constant says.
  const huge = new ReadableStream({ pull(c) { pulled += 1; if (pulled > 64) c.close(); else c.enqueue(new Uint8Array(1024 * 1024)); } });
  assert.deepEqual(await send(async () => new Response(huge, { status: 200 }), devicesRequest(HA.url, TOKEN)), { error: 'TooLarge' });
  assert.equal(BODY_LIMIT, 4 * 1024 * 1024);
  assert.ok(pulled <= 6, `read ${pulled} MB`);
  assert.equal(outcomeOf({ error: 'TooLarge' }), 'failed');
});

test('the phones read from the list: at most 50, none with a name over 100 characters (review L2)', () => {
  const list = (names) => [{ domain: 'notify', services: Object.fromEntries(names.map((n) => [n, {}])) }];
  const many = Array.from({ length: 80 }, (_, i) => `mobile_app_${String(i).padStart(3, '0')}`);
  assert.deepEqual(devicesOf(list(many)), many.slice(0, PHONES_LISTED));
  const long = `mobile_app_${'x'.repeat(PHONE_NAME_MAX)}`;
  const edge = `mobile_app_${'y'.repeat(PHONE_NAME_MAX - 11)}`;
  assert.deepEqual(devicesOf(list([long, edge, 'mobile_app_pixel'])), ['mobile_app_pixel', edge]);
  assert.equal(edge.length, PHONE_NAME_MAX);
});

test('every kind that can sound has words a phone can show', () => {
  // day_clear and message are never sent (D21, D28): an answer and a line in Flow's list.
  assert.deepEqual(KINDS.filter((k) => !(k in REASONS)), ['day_clear', 'message']);
});
