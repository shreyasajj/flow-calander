// Sending what the user said or typed to the capture inbox (docs/API.md §2).
import { post } from './api.js';

/** The server's limit, after trimming (docs/API.md §2). */
export const MAX_TEXT = 8000;

/** A fresh idempotency key. Uses getRandomValues, which works on plain-HTTP servers too. */
export function newKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Send text to the capture endpoint. `capturedAt` (epoch ms) is when the words were said, for a
 * capture that waited on this device.
 * @returns {Promise<{ where: 'server', reply: object }>}  reply = the envelope
 * @throws the API error (with `status`) when the server refuses or does not know the endpoint;
 *         a TypeError when the server cannot be reached.
 */
export async function sendCapture(text, source, key = newKey(), capturedAt = undefined) {
  const reply = await post('/capture', { text, source, idempotency_key: key, captured_at: capturedAt, wait_ms: 6000 });
  return { where: 'server', reply };
}

/**
 * Did the request not get through, for now? No connection, a proxy in front of a server that is
 * down (502, 503, 504), or a sign-in that expired (401: the app asks to sign in again).
 */
export function notThroughYet(e) {
  return e instanceof TypeError || [401, 502, 503, 504].includes(e?.status);
}

// Captures that could not reach the server wait here, in this device's storage. The queue is kept
// on sign-out and when switching servers: it goes to whichever server is connected next.
export const QUEUE_KEY = 'flow_capture_queue';
// Captures the server refused when the queue was sent: kept so the user can copy the words.
export const UNSENT_KEY = 'flow_capture_unsent';
const MAX_QUEUED = 100;

function readList(key) {
  try {
    const list = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function saveList(key, list) {
  if (list.length) localStorage.setItem(key, JSON.stringify(list));
  else localStorage.removeItem(key);
}

/** Captures waiting on this device: [{ text, source, key, queued_at }], oldest first. */
export const queuedCaptures = () => readList(QUEUE_KEY);

/** Captures the server refused: [{ text, source, key, queued_at, error }], oldest first. */
export const unsentCaptures = () => readList(UNSENT_KEY);

/** Forget a refused capture (after the user copied or gave up on it). */
export function discardUnsent(key) {
  saveList(UNSENT_KEY, unsentCaptures().filter((u) => u.key !== key));
}

/** The server's rule for the text, applied before anything is kept, so a refusal is said at once. */
function checkText(text) {
  const trimmed = text.trim();
  if (!trimmed) throw Object.assign(new Error('There is nothing to save.'), { status: 400 });
  if (trimmed.length > MAX_TEXT) {
    throw Object.assign(new Error(`That is too long to save in one go: at most ${MAX_TEXT.toLocaleString('en-US')} characters.`), { status: 400 });
  }
}

/**
 * Send now; if it cannot get through (see notThroughYet), keep it on this device.
 * @returns {Promise<{ where: 'server', reply } | { where: 'device' }>}  other errors are thrown
 */
export async function captureOrQueue(text, source) {
  checkText(text);
  // One key for this attempt and the queued copy: if the server got it but the answer was lost,
  // sending the copy later is recognised as the same capture.
  const key = newKey();
  try {
    return await sendCapture(text, source, key);
  } catch (e) {
    if (!notThroughYet(e)) throw e;
    const queue = queuedCaptures();
    if (queue.length >= MAX_QUEUED) throw e;
    try {
      saveList(QUEUE_KEY, [...queue, { text, source, key, queued_at: Date.now() }]);
    } catch {
      throw e; // not kept: say so rather than pretend
    }
    return { where: 'device' };
  }
}

/** Send a queued capture with the time it was said; without it if the server finds that time unusable (a device clock far off). */
async function sendQueued(entry) {
  try {
    return await sendCapture(entry.text, entry.source, entry.key, entry.queued_at);
  } catch (e) {
    if (e.status !== 400 || !e.fields?.captured_at) throw e;
    return sendCapture(entry.text, entry.source, entry.key);
  }
}

/**
 * Send what is waiting, oldest first. Stops at the first one that cannot be sent now. One the
 * server refuses (400) is moved to the unsent list, never dropped, so the rest can go.
 * @returns {Promise<number>} how many were delivered
 */
export async function flushCaptureQueue() {
  let delivered = 0;
  const handled = new Set();
  for (const entry of queuedCaptures()) {
    try {
      await sendQueued(entry);
      delivered += 1;
    } catch (e) {
      if (e.status !== 400) break;
      try {
        saveList(UNSENT_KEY, [...unsentCaptures(), { ...entry, error: e.message }]);
      } catch {
        continue; // could not be set aside: it stays in the queue and is tried again next time
      }
    }
    handled.add(entry.key);
    // Read again: something may have been queued meanwhile.
    try {
      saveList(QUEUE_KEY, queuedCaptures().filter((q) => !handled.has(q.key)));
    } catch { /* storage trouble: it is sent again next time, and the key makes that harmless */ }
  }
  return delivered;
}
