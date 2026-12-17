// POST /api/say: one spoken or typed sentence. It is stored first, then answered as a known
// command ("what's my plan today", "what's next", "good morning", "what should I do now", "am I
// free", "can I take tonight off", "reset my day", "clear my evening", "undo that", …) or treated
// exactly like POST /api/capture. A command that changes something does it once per sentence: said
// again (a retry, or the same words just now), it is answered from what was done, unless that was
// taken back since. "Undo that" said again takes back the next newest thing said, or says it was.
// What is said back names only what was read or written in this request.
// Takes the database as an argument; never imports ./db.js.
import { parseCaptureRequest, createCapture, captureReply, replyEnvelope } from './capture.js';
import { matchIntent, resolveIntent, runIntent, thoughtWords, SPOKEN_SOURCES } from './intents.js';
import { readPlan, planStatus } from './plan-store.js';
import { actorOf, dataChanges, note } from './journal.js';
import { remember, subjectOfAnswer, pendingOf, clearPending, PENDING_MS } from './said-context.js';
import { chosen } from './naming.js';

const DEFAULT_WAIT_MS = 5000;
/** The questions of P5: answered from today.js. */
const QUESTIONS = new Set(['next_action', 'freedom', 'time_for', 'evening_off', 'obligations', 'why', 'brief_morning', 'brief_evening', 'brief_week', 'resume', 'projects', 'open_loops', 'waiting_list', 'memory_find', 'worked_on', 'upkeep_list', 'easy_now']);
/** The commands of P6 and the verb of their act (a failure is noted with it), and the replan reason. */
const ACTS = {
  day_reset: 'day.reset', time_off: 'time.off', undo: 'journal.undo',
  focus_start: 'focus.start', focus_done: 'focus.complete', focus_stop: 'focus.stop', focus_pause: 'focus.pause', focus_interrupt: 'focus.interrupt', focus_resume: 'focus.resume', focus_extend: 'focus.extend',
  // 7b: an answer to the nudge just said, and quiet.
  nudge_not_now: 'nudge.not_now', nudge_ack: 'nudge.ack', nudge_let_slip: 'nudge.let_slip', nudge_start: 'focus.start', quiet_on: 'nudge.quiet', quiet_off: 'nudge.quiet',
  // 8a: a note kept, a project paused or activated.
  checkpoint: 'checkpoint.add', project_pause: 'project.state', project_activate: 'project.state',
  // 8b: a wait said and ended, and a follow-up answered.
  wait_on: 'task.wait', wait_over: 'task.release', nudge_arrived: 'task.release', nudge_later: 'task.wait',
  // Phase 9: not before a day, under a project, done.
  task_defer: 'task.defer', task_file: 'task.file', task_done: 'task.done', memory_add: 'memory.add',
  // Phase 10: chores said done; how the day feels.
  upkeep_done: 'upkeep.done', energy_low: 'energy.set', energy_normal: 'energy.set',
};
/**
 * Commands that write: done once per sentence. Not "undo that": said again it takes back the newest
 * thing said that is not taken back yet, or says that it was (it never takes back twice).
 */
const ONCE = new Set(['choice', 'day_start', 'day_reset', 'time_off', 'focus_start', 'focus_done', 'focus_stop', 'focus_pause', 'focus_interrupt', 'focus_resume', 'focus_extend',
  'nudge_not_now', 'nudge_ack', 'nudge_let_slip', 'nudge_start', 'quiet_on', 'quiet_off', 'checkpoint', 'project_pause', 'project_activate',
  'wait_on', 'wait_over', 'nudge_arrived', 'nudge_later', 'task_defer', 'task_file', 'task_done', 'memory_add', 'upkeep_done', 'energy_low', 'energy_normal']);
/** Commands that change something. */
const WRITES = new Set([...ONCE, 'undo']);
/** A command that changes something is carried out only when it was said at most this long before it arrived. */
export const LATE_COMMAND_MS = 2 * 60 * 1000;
/**
 * The commands that only add (Phase 9: a memory) or record what happened (Phase 10: a chore done,
 * dated when it was said): never too late to act on.
 */
const ONLY_ADDS = new Set(['memory_add', 'upkeep_done']);
/** What is remembered by voice is never taken from shared text (a quote is not the owner's command). */
const NOT_SHARED = new Set(['memory_add', 'memory_alone']);

/** The command a sentence is now, from its source (resolveIntent), or null: a thought. */
function commandOf(db, text, source, now) {
  const matched = matchIntent(text);
  // Phase 10: nor is a chore done, whether matched as one or as a task done that names no task.
  if (source === 'share' && resolveIntent(db, matched, text, now) === 'upkeep_done') return null;
  return source === 'share' && NOT_SHARED.has(matched) ? null : resolveIntent(db, matched, text, now);
}

/**
 * One spoken or typed sentence. Stores it, then answers a known command or treats it as a capture.
 * `device` and `conversation_id` in the body are accepted and ignored, whatever their type.
 * deps = { makeId, now(), interpret(id, waitMs): Promise<void>, startDay(now, { source, actor, captureId }), today(now),
 *   obligations(now), check(now, query), explain(now) (today.js, bound to the database),
 *   reset(now, who), take(now, query, who), undo(id, now, who) } (reset.js, time-off.js, undo.js; who = { actor, captureId }),
 *   answerNudge(now, { id, verb }, who), quiet(now, body, who) (nudge-store.js, via voice), dayClear(now) (briefing.js: a sentence or null),
 *   wait(now, id, body, who), release(now, id, who) (nudge-store.js waitOn, endWait), loops(now) (loops-store.js readOpenLoops),
 *   changeTask(now, task, body, who, edit) (tasks-store.js changeTask, planned again), memoryAdd(now, body, who) (memory-store.js addMemory),
 *   memories(now, query, filters) (memory-store.js findMemories: read only),
 *   upkeepDone(now, ids, { at }, who) (upkeep-store.js markDone, a time not after the stored one left), upkeep(now) (readUpkeep: read only),
 *   energy(now), setEnergy(now, level, who) (energy-store.js), easy(now) (today.js readEasy: read only)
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
  // A focus sentence is a command only when it can be carried out as one now (intents.js resolveIntent).
  // Phase 9: while a question Flow asked lives, the sentence is tried as its answer first (naming.js chosen).
  // Not from a token that may only capture: what it says reaches here only as a chore done or a
  // memory (routes/capture.js), and is only ever that (review probe, Phase 10).
  const asked = pendingOf(db, deps.now());
  const answers = principal?.kind !== 'token' || principal.scopes.includes('say');
  const pick = asked && answers ? chosen(request.text, asked.options) : null;
  const intent = pick ? 'choice' : commandOf(db, request.text, request.source, deps.now());
  // Phase 9 (Decision 17): the dialog tries the rule first. A sentence that is no command now is
  // left to the dialog's own path: nothing is stored and nothing is written, but a question that lived
  // is no longer answered by what comes next (review M10: any sentence that is not an answer ends it).
  if (body?.only !== undefined && body.only !== 'command') throw Object.assign(new Error('Invalid only'), { status: 400, fields: { only: 'invalid' } });
  if (body?.only === 'command' && !intent) {
    clearPending(db);
    return { status: 200, body: { ok: true, not_command: true, capture: null, results: [], spoken: '' } };
  }
  const tokenId = principal?.kind === 'token' ? principal.id : null;
  // A command that writes is an act of whoever said it, linked to the sentence.
  const actor = actorOf(principal);
  // Committed before anything that can fail runs: from here the sentence cannot be lost.
  // An answer to a question no sentence has answered yet is never the same words said just now to
  // another question (H1): it is stored anew and acts. Said again to this question, it is a repeat.
  const fresh = Boolean(pick) && !asked.answered;
  const { capture, duplicate } = createCapture(db, { ...request, kind: intent ? 'command' : 'capture', tokenId, fresh }, { makeId: deps.makeId, now: deps.now() });

  // The stored row decides: a repeat (same key and same words, or the same words just now) is
  // answered as what was stored.
  if (capture.kind === 'command') {
    const changesFrom = dataChanges(db);
    const { ask, keep, answered, ...reply } = commandReply(db, request, capture, duplicate, actor, deps, changesFrom, { asked, pick });
    // After every answer: what "that" now is (said-context.js), written uncounted; a question asked
    // waits PENDING_MS for its answer; an answer keeps the question, answered, so a second answer acts no more.
    const answer = reply.body.results ?? [];
    const line = db.prepare("SELECT entity_type AS type, entity_id AS id FROM journal WHERE capture_id = ? AND kind = 'action' AND undone_at IS NULL ORDER BY ts DESC, rowid DESC LIMIT 1").get(capture.id);
    const topic = answer.find((r) => r.type === 'answer')?.topic ?? null;
    const now = deps.now();
    const pending = ask ? { intent: topic, text: capture.text, options: ask, until: now + PENDING_MS, ...(keep ? { keep } : {}) }
      : answered ? { ...asked, answered: asked.answered ?? capture.id } : null;
    remember(db, now, { captureId: capture.id, subject: topic ? subjectOfAnswer(topic, answer, line ? { entity: line } : null) : null, pending });
    if (ask) reply.body.follow_up = { question: 'Which one?', expects: 'choice', until: pending.until, options: ask };
    return reply;
  }
  // A thought: its subject is read, when asked, from the one task it made (said-context.js subjectOf).
  remember(db, deps.now(), { captureId: capture.id });
  // A wait that names no task, a memory too long to keep whole: kept as a thought, and said so.
  const kept = thoughtWords(db, capture.text);
  const reply = (body) => (kept ? { ...body, spoken: kept } : body);
  if (duplicate) return { status: 200, body: reply(captureReply(db, capture.id, { duplicate: true })) };
  await deps.interpret(capture.id, request.waitMs);
  return { status: 201, body: reply(captureReply(db, capture.id)) };
}

/**
 * The answer to a sentence stored as a command (say's command branch). → { status, body, changesFrom,
 * ask? (the options of a question asked), answered? (an answer to the question that lives) }
 */
function commandReply(db, request, capture, duplicate, actor, deps, changesFrom, { asked, pick }) {
  const stored = { id: capture.id, status: 'processed', duplicate };
  const who = { actor, captureId: capture.id };
  // A stored command that no longer resolves (a session said "I'm done" to has ended since) is
  // answered from its line when it has one, else changes nothing.
  const commanded = pick ? 'choice' : commandOf(db, capture.text, capture.source, deps.now());
  // A question answered already, by another sentence: answered from what that one did (AS3).
  if (commanded === 'choice' && asked.answered && asked.answered !== capture.id) {
    const done = db.prepare("SELECT id, summary FROM journal WHERE capture_id = ? AND kind = 'action' AND undone_at IS NULL ORDER BY ts DESC, rowid DESC LIMIT 1").get(asked.answered);
    const spoken = done ? `I did that a moment ago: ${done.summary.charAt(0).toLowerCase()}${done.summary.slice(1)}. Nothing more was changed.` : 'Nothing was changed.';
    return { status: 200, changesFrom, answered: true, body: replyEnvelope({ spoken, capture: stored, results: [{ type: 'answer', action: 'none', topic: asked.intent, items: [], data: done ? { journal: done } : null }] }) };
  }
  if (!commanded) {
    const done = db.prepare("SELECT id, summary FROM journal WHERE capture_id = ? AND kind = 'action' ORDER BY ts DESC, rowid DESC LIMIT 1").get(capture.id);
    const spoken = done ? `I did that a moment ago: ${done.summary.charAt(0).toLowerCase()}${done.summary.slice(1)}. Nothing more was changed.` : 'Nothing was changed.';
    return { status: 200, changesFrom, body: replyEnvelope({ spoken, capture: stored, results: [{ type: 'answer', action: 'none', topic: null, items: [], data: done ? { journal: done } : null }] }) };
  }
  // Done once: a repeat of a sentence whose act still stands is answered from its line. An act
  // taken back since is not "done a moment ago": asked again, it is done again.
  // A focus step is a repeat only while no later focus step was taken: pause, resume, pause is three steps.
  const later = commanded.startsWith('focus_') ? " AND NOT EXISTS (SELECT 1 FROM journal j WHERE j.verb LIKE 'focus.%' AND j.kind = 'action' AND j.rowid > journal.rowid)" : '';
  const verb = ACTS[commanded === 'choice' ? asked.intent : commanded];
  const line = duplicate && ONCE.has(commanded)
    ? db.prepare(`SELECT id, summary FROM journal WHERE capture_id = ? AND kind = 'action' AND undone_at IS NULL${later} ORDER BY ts DESC, rowid DESC LIMIT 1`).get(capture.id)
    : undefined;
  // Said long before it arrived (a device that was offline): what it would change may no longer be meant.
  if (WRITES.has(commanded) && !ONLY_ADDS.has(commanded) && request.capturedAt !== null && deps.now() - request.capturedAt > LATE_COMMAND_MS) {
    const spoken = 'That was said too long ago for me to act on it now. Nothing was changed.';
    return { status: 200, changesFrom, body: replyEnvelope({ spoken, capture: stored, results: [{ type: 'answer', action: 'none', topic: commanded, items: [], data: { captured_at: request.capturedAt } }] }) };
  }
  if (line) {
    const spoken = `I did that a moment ago: ${line.summary.charAt(0).toLowerCase()}${line.summary.slice(1)}. Nothing more was changed.`;
    // A retry (by its key) of the answer to another question answers nothing that lives now.
    return { status: 200, changesFrom, answered: commanded === 'choice' && asked.answered === capture.id, body: replyEnvelope({ spoken, capture: stored, results: [{ type: 'answer', action: 'none', topic: commanded, items: [], data: { journal: line } }] }) };
  }
  try {
    const { spoken, results, ask, keep } = runIntent(db, commanded, {
      now: deps.now(), text: capture.text, pending: asked, pick,
      startDay: (now, options) => deps.startDay(now, { ...options, ...who }),
      today: deps.today, obligations: deps.obligations, check: deps.check, explain: deps.explain, briefing: deps.briefing,
      reset: (now) => deps.reset(now, who), take: (now, query) => deps.take(now, query, who), undo: (id, now) => deps.undo(id, now, who),
      focus: (now, verb, options) => deps.focus(now, verb, options, who),
      checkpoint: (now, body) => deps.checkpoint(now, { ...body, capture_id: capture.id }, who), projectState: (now, id, body) => deps.projectState(now, id, body, who),
      answerNudge: (now, answer) => deps.answerNudge(now, answer, who), quiet: (now, body) => deps.quiet(now, body, who), dayClear: deps.dayClear,
      wait: (now, id, body) => deps.wait(now, id, body, who), release: (now, id) => deps.release(now, id, who), loops: deps.loops,
      changeTask: (now, task, body, edit) => deps.changeTask(now, task, body, who, edit),
      memoryAdd: (now, body) => deps.memoryAdd(now, { source: SPOKEN_SOURCES.includes(capture.source) ? 'said' : 'typed', ...body }, who),
      memories: deps.memories,
      // Phase 10: a chore done is dated when it was said (upkeep-store.js markDone, readUpkeep).
      capturedAt: request.capturedAt, upkeepDone: (now, ids, options) => deps.upkeepDone(now, ids, options, who), upkeep: deps.upkeep,
      // Phase 10: how the day feels (energy-store.js), and something easy (today.js readEasy: read only).
      energy: deps.energy, setEnergy: (now, level) => deps.setEnergy(now, level, who), easy: deps.easy,
    });
    const scheduleChanges = commanded === 'day_start' ? dayChanges(db, results[0].action === 'started' && 'day.started')
      : verb ? dayChanges(db, results[0].action !== 'none' && verb) : undefined;
    return { status: 200, changesFrom, ask, keep, answered: commanded === 'choice', body: replyEnvelope({ spoken, capture: stored, results, ...(scheduleChanges ? { scheduleChanges } : {}) }) };
  } catch {
    if (verb) {
      // A line about a memory holds none of its words (AS10), not even a failed one (review L2).
      const summary = verb.startsWith('memory.') ? 'Could not remember something said' : `Could not carry out ‘${capture.text}’`;
      note(db, { actor, verb, summary, captureId: capture.id }, { makeId: deps.makeId, now: deps.now });
      return failed(stored, "I couldn't do that just now. Nothing was changed.", 'Could not do that');
    }
    const [spoken, error] = commanded === 'day_start' ? ["I couldn't start your day just now.", 'Could not start the day']
      : QUESTIONS.has(commanded) ? ["I couldn't work that out just now.", 'Could not answer the question'] : ["I couldn't read your plan just now.", 'Could not read the plan'];
    return failed(stored, spoken, error);
  }
}

const failed = (stored, spoken, error) => ({ status: 500, body: { ...replyEnvelope({ spoken, capture: stored, results: [] }), ok: false, error, code: 'internal' } });

/**
 * schedule_changes of a command that writes, as a capture's reply gives them: the plan now served
 * and, when this request's replan (reason `reason`; false: it changed nothing) made it, the minutes
 * it moved. No task was created, so no issue is its own.
 */
function dayChanges(db, reason) {
  const status = planStatus(db);
  const own = reason && status.reason === reason;
  return { plan_id: readPlan(db).planId, moved_minutes: own ? status.moved_minutes : 0, issues: [] };
}
