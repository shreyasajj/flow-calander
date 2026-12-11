// POST /api/say: one spoken or typed sentence. It is stored first, then answered as a known
// command ("what's my plan today", "what's next", "good morning", "what should I do now", "am I
// free", "can I take tonight off", …) or treated exactly like POST /api/capture.
// What is said back names only what was read or written in this request.
// Takes the database as an argument; never imports ./db.js.
import { parseCaptureRequest, createCapture, captureReply, replyEnvelope } from './capture.js';
import { matchIntent, runIntent } from './intents.js';
import { readPlan, planStatus } from './plan-store.js';
import { actorOf, dataChanges } from './journal.js';

const DEFAULT_WAIT_MS = 5000;
/** The questions of P5: answered from today.js. */
const QUESTIONS = new Set(['next_action', 'freedom', 'time_for', 'evening_off', 'obligations', 'why']);

/**
 * One spoken or typed sentence. Stores it, then answers a known command or treats it as a capture.
 * `device` and `conversation_id` in the body are accepted and ignored, whatever their type.
 * deps = { makeId, now(), interpret(id, waitMs): Promise<void>, startDay(now, { source, actor, captureId }), today(now),
 *   obligations(now), check(now, query), explain(now) } (the last four: today.js, bound to the database)
 * @returns {Promise<{ status: number, body: object, changesFrom?: number }>}   never throws for a valid
 *   request. `changesFrom` (a command): the connection's total of changed rows once the command row
 *   was stored; only what was written after it (a day started) is a change clients need to learn of.
 *   A question asked writes only that row, so it moves no revision; a thought captured does.
 * @throws the 400 of parseCaptureRequest for an invalid one
 */
export async function say(db, body, headerKey, principal, deps) {
  const request = parseCaptureRequest({ ...body, wait_ms: body?.wait_ms ?? DEFAULT_WAIT_MS }, headerKey, deps.now());
  // Matching is pure, so deciding before the insert loses nothing, and a command is never
  // visible as pending work.
  const intent = matchIntent(request.text);
  const tokenId = principal?.kind === 'token' ? principal.id : null;
  // A command that writes is an act of whoever said it, linked to the sentence.
  const actor = actorOf(principal);
  // Committed before anything that can fail runs: from here the sentence cannot be lost.
  const { capture, duplicate } = createCapture(db, { ...request, kind: intent ? 'command' : 'capture', tokenId }, { makeId: deps.makeId, now: deps.now() });

  // The stored row decides: a repeat (same key and same words, or the same words just now) is
  // answered as what was stored.
  if (capture.kind === 'command') {
    const changesFrom = dataChanges(db);
    const stored = { id: capture.id, status: 'processed', duplicate };
    const commanded = matchIntent(capture.text);
    try {
      const { spoken, results } = runIntent(db, commanded, { now: deps.now(), startDay: (now, options) => deps.startDay(now, { ...options, actor, captureId: capture.id }), today: deps.today, obligations: deps.obligations, check: deps.check, explain: deps.explain, text: capture.text });
      return { status: 200, changesFrom, body: replyEnvelope({ spoken, capture: stored, results, ...(commanded === 'day_start' ? { scheduleChanges: dayChanges(db, results[0]) } : {}) }) };
    } catch {
      const [spoken, error] = commanded === 'day_start' ? ["I couldn't start your day just now.", 'Could not start the day']
        : QUESTIONS.has(commanded) ? ["I couldn't work that out just now.", 'Could not answer the question'] : ["I couldn't read your plan just now.", 'Could not read the plan'];
      return { status: 500, body: { ...replyEnvelope({ spoken, capture: stored, results: [] }), ok: false, error, code: 'internal' } };
    }
  }
  if (duplicate) return { status: 200, body: captureReply(db, capture.id, { duplicate: true }) };
  await deps.interpret(capture.id, request.waitMs);
  return { status: 201, body: captureReply(db, capture.id) };
}

/**
 * schedule_changes of a day start, as a capture's reply gives them: the plan now served and, when
 * this request started the day, the minutes its replan moved. No task was created, so no issue is
 * its own.
 */
function dayChanges(db, started) {
  const status = planStatus(db);
  const own = started.action === 'started' && status.reason === 'day.started';
  return { plan_id: readPlan(db).planId, moved_minutes: own ? status.moved_minutes : 0, issues: [] };
}
