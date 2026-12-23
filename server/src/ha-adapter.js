// Home Assistant as Flow assumes it to be (docs/HOME_ASSISTANT.md §5.6, "What is assumed about Home Assistant"): the only file
// that knows a Home Assistant path, field or status. Nothing here is verified: every request and
// every reading of an answer is an assumption, to be checked on the owner's instance (the numbers in
// the comments are the rows of that table). The builders are pure; `send` is the one caller, and it
// sends only to the address it is given, follows no redirect and gives up after four seconds.
import { trimTrailingSlashes } from './url.js';

/** How long one request may take. */
export const TIMEOUT_MS = 4000;
/**
 * The most of an answer read (review L2): Home Assistant's list of services is the largest answer
 * read, and grows with its integrations; an answer past this is given up as `TooLarge`, a failure,
 * never read as an empty list. An assumption: a list this large has not been seen.
 */
export const BODY_LIMIT = 4 * 1024 * 1024;
/** The most phones read from the list, and the longest name of one (review L2). */
export const PHONES_LISTED = 50;
export const PHONE_NAME_MAX = 100;
/**
 * The two Android channels (row 10: each made at its first use with the importance it is sent with,
 * which Android then keeps; its sound is the owner's to set): "Flow" for what is gentle, "Flow fixed
 * dates" for a time to leave and every level 3 (a confirmed last call, a date at risk).
 */
export const CHANNEL = 'Flow';
export const FIXED_CHANNEL = 'Flow fixed dates';
/** The tag and the button of the test notification. */
export const TEST_TAG = 'flow-test';
export const TEST_ACTION = 'FLOW_TEST_OK';
export const TEST_MESSAGE = 'Flow can reach this device.';
/** A nudge's tag: a resend replaces, a clear removes (rows 5, 6). */
export const tagOf = (id) => `flow-${id}`;
/** A button's action: what the relay automation posts back (row 7). */
export const actionOf = (verb, id) => `FLOW_${verb.toUpperCase()}_${id}`;

const base = (url) => trimTrailingSlashes(url);
const auth = (token) => ({ authorization: `Bearer ${token}` });
const post = (url, token, body) => ({ url, method: 'POST', headers: { ...auth(token), 'content-type': 'application/json' }, body: JSON.stringify(body) });
/** What every notification carries: one group, its channel, at once (rows 10, 11). */
const delivery = { group: 'flow', channel: CHANNEL, importance: 'default', ttl: 0, priority: 'high' };
const fixed = { ...delivery, channel: FIXED_CHANNEL, importance: 'high' };
/** The channel of a nudge: a time to leave or a level 3 is a fixed date at stake. */
const deliveryOf = (nudge) => (nudge.kind === 'leave' || nudge.level >= 3 ? fixed : delivery);

/** Row 1: is the token good? */
export const pingRequest = (url, token) => ({ url: `${base(url)}/api/`, method: 'GET', headers: auth(token) });

/** Row 2: the services Home Assistant offers. */
export const devicesRequest = (url, token) => ({ url: `${base(url)}/api/services`, method: 'GET', headers: auth(token) });

/**
 * Row 2: the phones among them: the services of `notify` that begin `mobile_app_`, sorted; a name
 * longer than PHONE_NAME_MAX is not a phone's, and at most PHONES_LISTED are kept.
 */
export function devicesOf(body) {
  const notify = Array.isArray(body) ? body.find((d) => d?.domain === 'notify') : null;
  const services = notify && typeof notify.services === 'object' && notify.services !== null ? Object.keys(notify.services) : [];
  return services.filter((s) => s.startsWith('mobile_app_') && s.length <= PHONE_NAME_MAX).sort().slice(0, PHONES_LISTED);
}

/**
 * Row 3: one nudge as a notification. `words` = { title, body, detail } made at `now`; `title` is
 * always the safe one, the message is `detail` with titles on and `body` without (D24). Buttons
 * (row 7) only with `buttons` (the relay was seen to work, D26). It removes itself at its time (row 9).
 * nudge = { id, expires_at, kind, level, actions: [{ verb, title }] }
 */
export function notifyRequest({ url, service, titles }, token, nudge, words, { now, buttons }) {
  const data = { tag: tagOf(nudge.id), ...deliveryOf(nudge), timeout: Math.max(1, Math.ceil((nudge.expires_at - now) / 1000)) };
  if (buttons && nudge.actions.length) data.actions = nudge.actions.map((a) => ({ action: actionOf(a.verb, nudge.id), title: a.title }));
  return post(`${base(url)}/api/services/notify/${service}`, token, { title: words.title, message: titles ? words.detail : words.body, data });
}

/** Row 6: take a notification away by its tag. */
export const clearRequest = ({ url, service }, token, tag) => post(`${base(url)}/api/services/notify/${service}`, token, { message: 'clear_notification', data: { tag } });

/** Rows 3 and 7: the test, with the one button whose press proves the relay. */
export const testRequest = ({ url, service }, token) => post(`${base(url)}/api/services/notify/${service}`, token, {
  title: 'Flow', message: TEST_MESSAGE, data: { tag: TEST_TAG, ...delivery, actions: [{ action: TEST_ACTION, title: 'It arrived' }] },
});

/**
 * Row 14: a sentence said aloud: an `assist_satellite.*` entity announces it; any other entity is a
 * media player spoken to through the `tts` entity. → the request, or null when it cannot be said.
 */
export function speakRequest(url, token, { entity, tts }, message) {
  if (entity.startsWith('assist_satellite.')) return post(`${base(url)}/api/services/assist_satellite/announce`, token, { entity_id: entity, message });
  if (!tts) return null;
  return post(`${base(url)}/api/services/tts/speak`, token, { entity_id: tts, media_player_entity_id: entity, message });
}

/**
 * Rows 1, 3, 4: what an answer means. `2xx` → ok (Home Assistant accepted it, which is not that the
 * phone showed it); `401`, `403` → refused (the token); `400`, `404` → no_service (the service or the
 * payload); anything else, a timeout or no answer → failed.
 */
export function outcomeOf(result) {
  if (result.status >= 200 && result.status < 300) return 'ok';
  if (result.status === 401 || result.status === 403) return 'refused';
  if (result.status === 400 || result.status === 404) return 'no_service';
  return 'failed';
}

/** What an outcome is called in a log or a status: an error's class or the status, never text. */
export const errorOf = (result) => result.error ?? `status_${result.status}`;

const TOO_LARGE = Symbol('too large');

/** The JSON of an answer, read no further than BODY_LIMIT bytes: the value, null (not JSON), or TOO_LARGE. */
async function bodyOf(res) {
  // A stand-in answer with no stream (the tests' fetches) is read whole.
  if (!res.body?.getReader) return res.json().catch(() => null);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.byteLength;
    if (size > BODY_LIMIT) {
      await reader.cancel().catch(() => {});
      return TOO_LARGE;
    }
    chunks.push(part.value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * Make one request. → { status, body } (body: the JSON answered, or null), or { error: the error's
 * class } when there was no answer (refused connection, timeout, a redirect), or `TooLarge` past
 * BODY_LIMIT. Never throws.
 */
export async function send(fetch, { url, method, headers, body }) {
  try {
    const res = await fetch(url, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const answer = await bodyOf(res);
    return answer === TOO_LARGE ? { error: 'TooLarge' } : { status: res.status, body: answer };
  } catch (e) {
    return { error: e?.name ?? 'Error' };
  }
}
