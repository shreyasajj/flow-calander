// Sending what the user said or typed to the capture inbox (docs/API.md §2).
import { post } from './api.js';

/** A fresh idempotency key. Uses getRandomValues, which works on plain-HTTP servers too. */
export function newKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Send text to the capture endpoint.
 * @returns {Promise<{ where: 'server', reply: object }>}  reply = the envelope
 * @throws the API error (with `status`) when the server refuses or does not know the endpoint;
 *         a TypeError when the server cannot be reached.
 */
export async function sendCapture(text, source, key = newKey()) {
  const reply = await post('/capture', { text, source, idempotency_key: key, wait_ms: 6000 });
  return { where: 'server', reply };
}

// Captures that could not reach the server wait here, in this device's storage. The queue is kept
// on sign-out and when switching servers: it goes to whichever server is connected next.
export const QUEUE_KEY = 'flow_capture_queue';
const MAX_QUEUED = 100;

/** Captures waiting on this device: [{ text, source, key, queued_at }], oldest first. */
export function queuedCaptures() {
  try {
    const queue = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
    return Array.isArray(queue) ? queue : [];
  } catch {
    return [];
  }
}

function saveQueue(queue) {
  if (queue.length) localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  else localStorage.removeItem(QUEUE_KEY);
}

/**
 * Send now; if the server cannot be reached, keep it on this device.
 * @returns {Promise<{ where: 'server', reply } | { where: 'device' }>}  other errors are thrown
 */
export async function captureOrQueue(text, source) {
  // One key for this attempt and the queued copy: if the server got it but the answer was lost,
  // sending the copy later is recognised as the same capture.
  const key = newKey();
  try {
    return await sendCapture(text, source, key);
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
    const queue = queuedCaptures();
    if (queue.length >= MAX_QUEUED) throw e;
    try {
      saveQueue([...queue, { text, source, key, queued_at: Date.now() }]);
    } catch {
      throw e; // not kept: say so rather than pretend
    }
    return { where: 'device' };
  }
}

/**
 * Send what is waiting, oldest first. Stops at the first one that cannot be sent.
 * @returns {Promise<number>} how many were delivered
 */
export async function flushCaptureQueue() {
  let delivered = 0;
  const handled = new Set();
  for (const entry of queuedCaptures()) {
    try {
      await sendCapture(entry.text, entry.source, entry.key);
      delivered += 1;
    } catch (e) {
      // A capture the server calls invalid will never be accepted: drop it so the rest can go.
      if (e.status !== 400) break;
    }
    handled.add(entry.key);
    // Read again: something may have been queued meanwhile.
    try {
      saveQueue(queuedCaptures().filter((q) => !handled.has(q.key)));
    } catch { /* storage trouble: it is sent again next time, and the key makes that harmless */ }
  }
  return delivered;
}
