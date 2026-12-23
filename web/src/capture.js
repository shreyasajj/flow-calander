// Sending what the user said or typed to the capture inbox (docs/API.md §2).
import { post } from './api.js';

/** What is said when a capture could not be sent and waits on this device. */
// The device queue is sent only while Flow is open (after a successful load), so this says so.
export const KEPT_ON_DEVICE = 'Saved on this device. Flow sends it the next time it is open and can reach the server.';

/** The server's limit, after trimming (docs/API.md §2). */
export const MAX_TEXT = 8000;

/** A fresh idempotency key. Uses getRandomValues, which works on plain-HTTP servers too. */
export function newKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The id a note is sent with (review M9): the same while its words are, so a note sent again after a
 * lost reply is kept once; new words, a new id. `last`: { text, id } of the last sending, or null.
 */
export const noteIdFor = (last, text) => (last?.text === text ? last : { text, id: newKey() });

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
    // Anything that is not an entry (damaged storage) is passed over, so the rest can still be read.
    return Array.isArray(list) ? list.filter((entry) => entry !== null && typeof entry === 'object') : [];
  } catch {
    return [];
  }
}

function saveList(key, list) {
  if (list.length) localStorage.setItem(key, JSON.stringify(list));
  else localStorage.removeItem(key);
}

/**
 * Captures waiting on this device: [{ text, source, key, queued_at, review? }], oldest first.
 * `review`: text handed over by another app, kept here at once and not sent until the user has
 * chosen what to do with it (see holdCapture).
 */
export const queuedCaptures = () => readList(QUEUE_KEY);

/** Captures on this device that will be sent when Flow can reach the server. */
export const waitingCaptures = () => queuedCaptures().filter((q) => !q.review);

/** Text another app handed over that the user has not yet seen through the voice dialog. */
export const heldCaptures = () => queuedCaptures().filter((q) => q.review);

/**
 * Keep text that arrived from another app (the share sheet, a launch) on this device at once,
 * before a sign-in, a reload or a failed request can lose it. It waits for the user's choice in
 * the voice dialog and is not sent with the queue until then: saving it sends it once under the
 * key returned here; releaseHeld lets the queue send it as it is; dropHeld throws it away.
 * @returns {string | null} its key, or null when it could not be kept (nothing to keep, the queue
 *   is full or the device cannot store it); the text is then only on screen, as before
 */
export function holdCapture(text, source) {
  if (!text.trim()) return null;
  const queue = queuedCaptures();
  if (queue.length >= MAX_QUEUED) return null;
  const key = newKey();
  try {
    saveList(QUEUE_KEY, [...queue, { text, source, key, queued_at: Date.now(), review: true }]);
  } catch {
    return null;
  }
  return key;
}

/** Let the queue send held text as it is. @returns the entry, or null when it was not released */
export function releaseHeld(key) {
  const queue = queuedCaptures();
  const held = queue.find((q) => q.key === key);
  if (!held) return null;
  const { review: _review, ...entry } = held;
  try {
    saveList(QUEUE_KEY, queue.map((q) => (q.key === key ? entry : q)));
  } catch {
    return null; // still held: it is offered again, never lost
  }
  return entry;
}

/** Throw held text away (the user chose Discard). */
export function dropHeld(key) {
  try {
    saveList(QUEUE_KEY, queuedCaptures().filter((q) => q.key !== key));
  } catch { /* still held: it is offered again */ }
}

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
 * Send now; if it cannot get through (see notThroughYet), keep it on this device. `key`: the key
 * of text already kept here (holdCapture); it is replaced, never kept twice.
 * @returns {Promise<{ where: 'server', reply } | { where: 'device' }>}  other errors are thrown,
 *   and held text then stays held
 */
export async function captureOrQueue(text, source, key = newKey()) {
  checkText(text);
  // One key for this attempt and the queued copy: if the server got it but the answer was lost,
  // sending the copy later is recognised as the same capture.
  try {
    const sent = await sendCapture(text, source, key);
    try {
      saveList(QUEUE_KEY, queuedCaptures().filter((q) => q.key !== key));
    } catch { /* storage trouble: a copy left behind is sent again later, and the key makes that harmless */ }
    return sent;
  } catch (e) {
    if (!notThroughYet(e)) throw e;
    const queue = queuedCaptures();
    const kept = queue.find((q) => q.key === key);
    if (!kept && queue.length >= MAX_QUEUED) throw e;
    const entry = { text, source, key, queued_at: kept?.queued_at ?? Date.now() };
    try {
      saveList(QUEUE_KEY, kept ? queue.map((q) => (q.key === key ? entry : q)) : [...queue, entry]);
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
 * server refuses (400) is moved to the unsent list, never dropped, so the rest can go. A sentence the
 * server answered as a command (a chore done, a memory kept: a result of type `answer`) hands what
 * it said to `onAnswer`, so the owner hears it once it is sent; a thought kept for the inbox does not.
 * @returns {Promise<number>} how many were delivered; it never rejects
 */
export async function flushCaptureQueue(onAnswer) {
  let delivered = 0;
  const handled = new Set();
  for (const entry of queuedCaptures().filter((q) => !q.review)) {
    try {
      const { reply } = await sendQueued(entry);
      delivered += 1;
      if (reply?.results?.some((r) => r.type === 'answer') && reply.spoken) onAnswer?.(reply.spoken);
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
