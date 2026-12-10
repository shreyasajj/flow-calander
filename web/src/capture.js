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
