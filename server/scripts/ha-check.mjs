#!/usr/bin/env node
// Checks the Home Assistant set-up in up to four parts, each run when its settings are given:
//
// 1. Voice (docs/HOME_ASSISTANT.md §2.1): sends Flow what Home Assistant's rest_command sends and
//    checks each answer, without Home Assistant.
//      FLOW_URL=http://flow.lan:3000 FLOW_TOKEN=flow_… node server/scripts/ha-check.mjs
//    Optional: HA_CHECK_TEXT, the thought to capture. It creates one capture (named at the end).
// 2. Answers relayed from the phone, against Flow (§5): what a notify token reaches and what it does not.
//    It never presses It arrived (FLOW_TEST_OK): only the button pressed on the phone proves the relay.
//      … FLOW_NOTIFY_TOKEN=flow_… (with FLOW_URL; FLOW_TOKEN, a say token, adds one step)
// 3. The owner's Home Assistant (§5, the table of what is assumed): sends real notifications to the
//    real phone, and says so first. It reports what Home Assistant answered; what the phone showed it
//    cannot see, so after each step it prints what the owner should now see.
//      HA_URL=http://homeassistant.local:8123 HA_TOKEN=… HA_SERVICE=mobile_app_pixel_9 [HA_SPEAKER=assist_satellite.kitchen] [HA_TTS=tts.piper]
//    Only with HA_CHECK_WRONG_TOKEN=1 does it also send one deliberately wrong token (the token with its
//    last character changed) to see that Home Assistant refuses it. Home Assistant may log that as a
//    failed login and notify about it, and with `ip_ban_enabled` and a `login_attempts_threshold` of 1
//    it bans this machine's address (review L8): it says so before it runs.
// 4. Sensors in (Phase 12b, §6): what a signals token may send, against Flow. Every key and value is sent
//    with dry: true (checked and counted, never stored), one time in seconds to see it refused, and one
//    read of the status to see it out of reach. It stores nothing.
//      … FLOW_SIGNALS_TOKEN=flow_… (with FLOW_URL)
//
// Exits 1 when a step fails, 2 when nothing is configured. It never prints a token.
import { randomUUID } from 'node:crypto';
import {
  pingRequest, devicesRequest, devicesOf, notifyRequest, clearRequest, testRequest, speakRequest, send as sendToHa, outcomeOf, tagOf, TEST_ACTION,
} from '../src/ha-adapter.js';

const url = (process.env.FLOW_URL ?? '').replace(/\/+$/, '');
const token = process.env.FLOW_TOKEN ?? '';
const notifyToken = process.env.FLOW_NOTIFY_TOKEN ?? '';
const signalsToken = process.env.FLOW_SIGNALS_TOKEN ?? '';
const ha = { url: process.env.HA_URL ?? '', token: process.env.HA_TOKEN ?? '', service: process.env.HA_SERVICE ?? '', speaker: process.env.HA_SPEAKER ?? '', tts: process.env.HA_TTS ?? '' };
const thought = process.env.HA_CHECK_TEXT || 'Home Assistant check: remember to water the plants';
const wrongToken = process.env.HA_CHECK_WRONG_TOKEN === '1';
const voice = Boolean(url && token);
const relay = Boolean(url && notifyToken);
const home = Boolean(ha.url && ha.token && ha.service);
const sensors = Boolean(url && signalsToken);
if (!voice && !relay && !home && !sensors) {
  console.error('Usage: FLOW_URL=http://flow.lan:3000 FLOW_TOKEN=flow_… [FLOW_NOTIFY_TOKEN=flow_…] [FLOW_SIGNALS_TOKEN=flow_…] node server/scripts/ha-check.mjs');
  console.error('   or: HA_URL=http://homeassistant.local:8123 HA_TOKEN=… HA_SERVICE=mobile_app_… node server/scripts/ha-check.mjs');
  process.exit(2);
}

/** One request shaped like Home Assistant's. → { status, data } or { status: 0, error } */
async function send({ method = 'POST', path = '/api/say', text, key = randomUUID(), device = 'ha-check', bearer = token }) {
  try {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(method === 'POST' ? { 'idempotency-key': key, 'content-type': 'application/json' } : {}),
      },
      body: method === 'POST' ? JSON.stringify({ text, source: 'home_assistant', device, wait_ms: 6000 }) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  } catch (e) {
    return { status: 0, error: e.name };
  }
}

const spokenOf = (r) => (typeof r.data?.spoken === 'string' ? r.data.spoken : '');
const isAnswer = (r) => r.status === 200 && spokenOf(r).length > 0 && r.data?.results?.[0]?.type === 'answer';
const changedLast = (t) => t.slice(0, -1) + (t.at(-1) === 'A' ? 'B' : 'A');

let failed = 0;
function report(n, name, passed, r) {
  if (!passed) failed += 1;
  const outcome = r.status ? `${r.status} "${spokenOf(r)}"` : `no answer (${r.error})`;
  console.log(`${passed ? 'ok    ' : 'FAILED'} ${n} ${name}: ${outcome}`);
}

const key = randomUUID();
let first;
const steps = [
  ["what's my plan today", async () => {
    const r = await send({ text: "what's my plan today" });
    return [isAnswer(r), r];
  }],
  ["what's next", async () => {
    const r = await send({ text: "what's next" });
    return [isAnswer(r), r];
  }],
  ['a thought is saved', async () => {
    const r = await send({ text: thought, key });
    first = r.data?.capture;
    return [r.status === 201 && first?.duplicate === false && spokenOf(r).startsWith('Saved'), r];
  }],
  ['a retry with the same key is the same capture', async () => {
    const r = await send({ text: thought, key });
    return [r.status === 200 && r.data?.capture?.duplicate === true && Boolean(first) && r.data.capture.id === first.id, r];
  }],
  ['the same words with a new key are the same capture', async () => {
    const r = await send({ text: thought });
    return [r.status === 200 && r.data?.capture?.duplicate === true && Boolean(first) && r.data.capture.id === first.id, r];
  }],
  ['settings are out of reach', async () => {
    const r = await send({ method: 'GET', path: '/api/settings' });
    return [r.status === 403, r];
  }],
  ['a wrong token is refused with something to say', async () => {
    const r = await send({ text: "what's my plan today", bearer: changedLast(token) });
    return [r.status === 401 && spokenOf(r).length > 0, r];
  }],
  ['a device Home Assistant cannot name is accepted', async () => {
    const r = await send({ text: "what's my plan today", device: null });
    return [r.status === 200, r];
  }],
];

/** A request to Flow's answer route, as Home Assistant's rest_command sends it. */
async function relayed(body, bearer = notifyToken, { method = 'POST', path = '/api/nudges/answer' } = {}) {
  try {
    const res = await fetch(`${url}${path}`, {
      method, headers: { authorization: `Bearer ${bearer}`, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
      body: method === 'POST' ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10_000),
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  } catch (e) {
    return { status: 0, error: e.name };
  }
}
const relaySteps = [
  ['an action for a nudge Flow never sent is not found', async () => {
    const r = await relayed({ action: `FLOW_ACK_ha-check-${randomUUID().slice(0, 8)}` });
    return [r.status === 404, r];
  }],
  ['the id and verb form is refused for a notify token', async () => {
    const r = await relayed({ id: 'ha-check', verb: 'ack' });
    return [r.status === 400, r];
  }],
  ['what waits is out of reach of a notify token', async () => {
    const r = await relayed(null, notifyToken, { method: 'GET', path: '/api/nudges/pending' });
    return [r.status === 403, r];
  }],
  ...(token ? [['a say token cannot answer a nudge', async () => {
    const r = await relayed({ action: TEST_ACTION }, token);
    return [r.status === 403, r];
  }]] : []),
  ['an action with no nudge in it is refused', async () => {
    const r = await relayed({ action: 'FLOW_ACK_' });
    return [r.status === 400, r];
  }],
];

/** The keys and values Flow takes (src/signals.js KEYS), each sent as dry: nothing is stored. */
const SIGNALS = [['presence.home', 'home'], ['presence.home', 'away'], ['bed.occupied', 'on'], ['bed.occupied', 'off'], ['phone.charging', 'on'], ['phone.charging', 'off'],
  ['phone.active', 'on'], ['phone.active', 'off'], ['computer.active', 'on'], ['computer.active', 'off']];
const sensed = (body, opts) => relayed(body, signalsToken, opts);
const signalOutcome = (r) => (r.status ? `${r.status}${r.data?.fields ? ` (${Object.values(r.data.fields).join(', ')})` : ''}` : `no answer (${r.error})`);
const sensorSteps = [
  ...SIGNALS.map(([key, value]) => [`${key} ${value}`, async () => {
    const r = await sensed({ signals: [{ key, value, observed_at: Date.now() }], dry: true }, { path: '/api/signals' });
    return [r.status === 200 && r.data?.dry === true && r.data?.accepted + r.data?.ignored === 1, r];
  }]),
  ['a time in seconds is refused', async () => {
    const r = await sensed({ signals: [{ key: 'presence.home', value: 'home', observed_at: Math.floor(Date.now() / 1000) }], dry: true }, { path: '/api/signals' });
    return [r.status === 400 && r.data?.fields?.['signals.0.observed_at'] === 'milliseconds expected', r];
  }],
  ['status is out of reach of a signals token', async () => {
    const r = await sensed(null, { method: 'GET', path: '/api/status' });
    return [r.status === 403, r];
  }],
];

/** What Home Assistant answered, said as a status: never judged beyond it. */
const haOutcome = (r) => (r.error ? `no answer (${r.error})` : `${r.status} (${outcomeOf(r)})`);
const words = (n, text) => ({ title: 'Flow check', body: `Flow check ${n} of 4. ${text}`, detail: `Flow check ${n} of 4. ${text}` });
/** A check notification; the first goes on the channel of fixed dates (level 3), the rest on the gentle one, so both exist in Android's settings. */
const check = (n, text, expiresIn = 10 * 60 * 1000) => {
  const now = Date.now();
  return notifyRequest({ url: ha.url, service: ha.service, titles: false }, ha.token, { id: 'check', expires_at: now + expiresIn, actions: [], kind: 'check', level: n === 1 ? 3 : 1 }, words(n, text), { now, buttons: false });
};
const homeSteps = [
  [wrongToken ? 'the token is good, and one changed is refused' : 'the token is good', async () => {
    const good = await sendToHa(fetch, pingRequest(ha.url, ha.token));
    if (!wrongToken) return [outcomeOf(good) === 'ok', `${haOutcome(good)} (no wrong token sent: HA_CHECK_WRONG_TOKEN=1 sends one)`, null];
    const bad = await sendToHa(fetch, pingRequest(ha.url, changedLast(ha.token)));
    return [outcomeOf(good) === 'ok' && outcomeOf(bad) === 'refused', `${haOutcome(good)}; with one character changed: ${haOutcome(bad)}`, null];
  }],
  ['the phone is among the services', async () => {
    const r = await sendToHa(fetch, devicesRequest(ha.url, ha.token));
    const found = outcomeOf(r) === 'ok' ? devicesOf(r.body) : [];
    return [found.includes(ha.service), `${haOutcome(r)}; phones: ${found.join(', ') || 'none'}`, null];
  }],
  ['a notification is accepted', async () => {
    const r = await sendToHa(fetch, check(1, 'Sent at ' + new Date().toLocaleTimeString() + '.'));
    return [outcomeOf(r) === 'ok', haOutcome(r), `one notification, "Flow check 1 of 4", on the phone (with the screen off, note when it arrived against ${new Date().toLocaleTimeString()}); Android's settings for the companion app now list a channel "Flow fixed dates"`];
  }],
  ['a service that cannot exist is refused, not failed', async () => {
    const r = await sendToHa(fetch, notifyRequest({ url: ha.url, service: 'flow_check_no_such_service', titles: false }, ha.token, { id: 'none', expires_at: Date.now() + 60000, actions: [], kind: 'check', level: 1 }, words(0, ''), { now: Date.now(), buttons: false }));
    return [outcomeOf(r) === 'no_service', haOutcome(r), null];
  }],
  ['the same tag again is accepted', async () => {
    const r = await sendToHa(fetch, check(2, 'This replaces 1 of 4.'));
    return [outcomeOf(r) === 'ok', haOutcome(r), 'still one notification, now saying "Flow check 2 of 4" (Android may keep the first one\'s channel or move it to "Flow": note which)'];
  }],
  ['the clear is accepted', async () => {
    const r = await sendToHa(fetch, clearRequest({ url: ha.url, service: ha.service }, ha.token, tagOf('check')));
    return [outcomeOf(r) === 'ok', haOutcome(r), 'the notification is gone'];
  }],
  ['the test notification with its button is accepted', async () => {
    const r = await sendToHa(fetch, testRequest({ url: ha.url, service: ha.service }, ha.token));
    return [outcomeOf(r) === 'ok', haOutcome(r), '"Flow can reach this device." with a button "It arrived" (Flow check 3 of 4); pressing it, with the automation of §5 in place, makes Flow\'s Settings say "The buttons work."'];
  }],
  ['a notification that removes itself is accepted', async () => {
    const r = await sendToHa(fetch, check(4, 'This goes by itself in 20 seconds.', 20 * 1000));
    return [outcomeOf(r) === 'ok', haOutcome(r), '"Flow check 4 of 4", which disappears by itself after about 20 seconds'];
  }],
  ...(ha.speaker ? [['the speaker is asked to say "Flow check."', async () => {
    const req = speakRequest(ha.url, ha.token, { entity: ha.speaker, tts: ha.tts }, 'Flow check.');
    if (!req) return [false, 'a media player needs HA_TTS', null];
    const r = await sendToHa(fetch, req);
    return [outcomeOf(r) === 'ok', haOutcome(r), '"Flow check." said once on the speaker'];
  }]] : []),
];

let count = 0;
if (voice) {
  console.log('Voice: what Home Assistant sends Flow');
  for (const [name, run] of steps) {
    const [passed, r] = await run();
    report(++count, name, passed, r);
  }
}
if (relay) {
  console.log('\nAnswers relayed from the phone: what a notify token reaches. Flow is not told the buttons work: press It arrived on the phone for that.');
  for (const [name, run] of relaySteps) {
    const [passed, r] = await run();
    report(++count, name, passed, r);
  }
}
if (home) {
  console.log('\nYour Home Assistant: this sends real notifications to your phone now. Nothing here is verified until you have seen it.');
  if (wrongToken) {
    console.log('It also sends one deliberately wrong token (yours with its last character changed), once. Home Assistant may log it as a failed login and notify you of it;');
    console.log('with ip_ban_enabled and login_attempts_threshold: 1 in its http settings it bans this machine\'s address (remove it from ip_bans.yaml to undo).');
  }
  for (const [name, run] of homeSteps) {
    const [passed, answered, see] = await run();
    count += 1;
    if (!passed) failed += 1;
    console.log(`${passed ? 'ok    ' : 'FAILED'} ${count} ${name}: Home Assistant answered ${answered}`);
    if (see) console.log(`       You should now see: ${see}.`);
  }
}

if (sensors) {
  console.log('\nSensors in: what a signals token may send. Every reading is sent as dry: nothing was stored.');
  for (const [name, run] of sensorSteps) {
    const [passed, r] = await run();
    count += 1;
    if (!passed) failed += 1;
    console.log(`${passed ? 'ok    ' : 'FAILED'} ${count} ${name}: ${signalOutcome(r)}`);
  }
}

if (first?.id) console.log(`\nThis check created capture ${first.id}; delete it from the inbox when you are done.`);
console.log(failed ? `\n${failed} of ${count} steps failed.` : `\nAll ${count} steps passed.`);
process.exitCode = failed ? 1 : 0;
