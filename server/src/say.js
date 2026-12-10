// POST /api/say: one spoken or typed sentence. It is stored first, then answered as a known
// command ("what's my plan today", "what's next") or treated exactly like POST /api/capture.
// What is said back names only what was read or written in this request.
// Takes the database as an argument; never imports ./db.js.
import { parseCaptureRequest, createCapture, captureReply, replyEnvelope } from './capture.js';
import { matchIntent, runIntent } from './intents.js';

const DEFAULT_WAIT_MS = 5000;

/**
 * One spoken or typed sentence. Stores it, then answers a known command or treats it as a capture.
 * `device` and `conversation_id` in the body are accepted and ignored, whatever their type.
 * deps = { makeId, now(), replan(), interpret(id, waitMs): Promise<void> }
 * @returns {Promise<{ status: number, body: object }>}   never throws for a valid request
 * @throws the 400 of parseCaptureRequest for an invalid one
 */
export async function say(db, body, headerKey, principal, deps) {
  const request = parseCaptureRequest({ ...body, wait_ms: body?.wait_ms ?? DEFAULT_WAIT_MS }, headerKey, deps.now());
  // Matching is pure, so deciding before the insert loses nothing, and a command is never
  // visible as pending work.
  const intent = matchIntent(request.text);
  const tokenId = principal?.kind === 'token' ? principal.id : null;
  // Committed before anything that can fail runs: from here the sentence cannot be lost.
  const { capture, duplicate } = createCapture(db, { ...request, kind: intent ? 'command' : 'capture', tokenId }, { makeId: deps.makeId, now: deps.now() });

  // The stored row decides: a repeat (same key and same words, or the same words just now) is
  // answered as what was stored.
  if (capture.kind === 'command') {
    const stored = { id: capture.id, status: 'processed', duplicate };
    try {
      const { spoken, results } = runIntent(db, matchIntent(capture.text), { now: deps.now(), replan: deps.replan });
      return { status: 200, body: replyEnvelope({ spoken, capture: stored, results }) };
    } catch {
      return {
        status: 500,
        body: { ...replyEnvelope({ spoken: "I couldn't read your plan just now.", capture: stored, results: [] }), ok: false, error: 'Could not read the plan', code: 'internal' },
      };
    }
  }
  if (duplicate) return { status: 200, body: captureReply(db, capture.id, { duplicate: true }) };
  await deps.interpret(capture.id, request.waitMs);
  return { status: 201, body: captureReply(db, capture.id) };
}
