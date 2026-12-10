#!/usr/bin/env node
// Sends Flow what Home Assistant's rest_command sends (docs/HOME_ASSISTANT.md §2.1) and checks
// each answer, so the voice set-up can be verified without Home Assistant.
//
//   FLOW_URL=http://flow.lan:3000 FLOW_TOKEN=flow_… node server/scripts/ha-check.mjs
//
// Optional: HA_CHECK_TEXT, the thought to capture. Exits 1 when a step fails, 2 when not configured.
// It creates one capture (named at the end) and never prints the token.
import { randomUUID } from 'node:crypto';

const url = (process.env.FLOW_URL ?? '').replace(/\/+$/, '');
const token = process.env.FLOW_TOKEN ?? '';
const thought = process.env.HA_CHECK_TEXT || 'Home Assistant check: remember to water the plants';
if (!url || !token) {
  console.error('Usage: FLOW_URL=http://flow.lan:3000 FLOW_TOKEN=flow_… node server/scripts/ha-check.mjs');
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

for (const [i, [name, run]] of steps.entries()) {
  const [passed, r] = await run();
  report(i + 1, name, passed, r);
}

if (first?.id) console.log(`\nThis check created capture ${first.id}; delete it from the inbox when you are done.`);
console.log(failed ? `\n${failed} of ${steps.length} steps failed.` : `\nAll ${steps.length} steps passed.`);
process.exitCode = failed ? 1 : 0;
