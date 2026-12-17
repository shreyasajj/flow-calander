// Nudges by voice (docs/superpowers/plans/2026-12-12-phase-7.md, "Phase 7b addendum", Task 18): what
// needs the owner, what was just said and why, read; and the answers and quiet, through the services
// bound to the sentence. "In context" means a nudge was said with sound in the last 15 minutes and is
// not yet answered or past its time; the newest such row is "the one". A sentence that is a command
// only in context is a thought without one (intents.js resolveIntent). Reads write nothing.
// Takes the database as an argument; never imports ./db.js.
import { explainNudge, PRESENT } from './nudge-store.js';
import { ANSWERS } from './nudges.js';
import { SAY_ARRIVED_OR_LATER } from './waiting.js';

const MIN = 60 * 1000;
/** How long after it was said a nudge is "the one" a short sentence answers. */
export const CONTEXT_MS = 15 * MIN;
/** At most this many are read out; the rest are counted. */
const READ_OUT = 2;
export const NONE_SAID = 'I have not said anything in the last 15 minutes.';
export const NOTHING_NEEDS_YOU = 'Nothing needs you right now.';
export const LAST_MOMENT = 'This is the last moment for it. Say ‘let it slip’ to let the date go.';
const GO_BACK = 'Say ‘undo that’ to go back.';

/** The one: the newest nudge said with sound in the last 15 minutes, unanswered and still true (its task or event still in Flow), or null. */
export function theOne(db, now) {
  return db.prepare(`SELECT * FROM nudges WHERE kind <> 'message' AND status = 'sent' AND quiet = 0 AND level >= 1 AND sent_at >= ? AND expires_at > ? AND ${PRESENT}
    ORDER BY sent_at DESC, rowid DESC LIMIT 1`).get(now - CONTEXT_MS, now) ?? null;
}
/** Whether the one offers `verb`. */
export const offers = (row, verb) => Boolean(row) && ANSWERS[row.kind].includes(verb);

const answer = (spoken, topic, data = null) => ({ spoken, topic, action: 'found', items: [], data });
const none = (spoken, topic, data = null) => ({ spoken, topic, action: 'none', items: [], data });

/**
 * "Anything I should know": the unanswered said nudges of level 1 or more, highest first, at most
 * two, each as its detail, and how many more; with none, that nothing needs the owner, and, when
 * `dayClear(now)` gives a sentence (briefing.js), that sentence.
 */
export function needsYou(db, now, { dayClear = () => null } = {}) {
  const rows = db.prepare(`SELECT id FROM nudges WHERE kind <> 'message' AND status = 'sent' AND level >= 1 AND expires_at > ? AND ${PRESENT}
    ORDER BY level DESC, sent_at DESC, rowid DESC`).all(now);
  if (!rows.length) {
    const clear = dayClear(now);
    return answer([NOTHING_NEEDS_YOU, ...(clear ? [clear] : [])].join(' '), 'nudges_read', { nudges: [] });
  }
  const read = rows.slice(0, READ_OUT).map((r) => explainNudge(db, now, r.id).nudge);
  const more = rows.length - read.length;
  return answer([...read.map((x) => x.detail), ...(more ? [`And ${more} more in Flow.`] : [])].join(' '), 'nudges_read', { nudges: read.map((x) => x.id), more });
}

/** "What did you say": the one, as its detail (the owner asked: titles are said). */
export function repeatOne(db, now) {
  const one = theOne(db, now);
  if (!one) return none(NONE_SAID, 'nudge_repeat');
  const { nudge } = explainNudge(db, now, one.id);
  return answer(nudge.detail, 'nudge_repeat', { nudge: nudge.id });
}

/** "Quiet" alone with nothing said and no session (review L6): nothing was said to answer. */
export const noneSaid = () => none(NONE_SAID, 'nudge_none');

/** "Why did you say that", and "why" in context: the one's reason in one sentence. */
export function whyOne(db, now) {
  const one = theOne(db, now);
  if (!one) return none(NONE_SAID, 'nudge_why');
  const { because, nudge } = explainNudge(db, now, one.id);
  return answer(because, 'nudge_why', { nudge: nudge.id });
}

const VERB_OF = { nudge_not_now: 'not_now', nudge_ack: 'ack', nudge_let_slip: 'let_slip', nudge_start: 'start', nudge_arrived: 'arrived', nudge_later: 'later' };

/**
 * An answer to the one, by voice: deps.answerNudge(now, { id, verb }) (nudge-store answerNudge with
 * via 'voice', bound to the sentence). Not now on a last call answers nothing and says how to let
 * the date go; OK where the one does not offer it says OK and answers nothing.
 */
export function answerOne(db, intent, deps) {
  const { now } = deps;
  const one = theOne(db, now);
  if (!one) return none(`${NONE_SAID} Nothing was changed.`, intent);
  const verb = VERB_OF[intent];
  if (verb === 'not_now' && one.kind === 'last_call') return none(LAST_MOMENT, intent, { nudge: one.id });
  // 8b: a follow-up offers two answers, and says which.
  if (one.kind === 'follow_up' && !offers(one, verb)) return none(SAY_ARRIVED_OR_LATER, intent, { nudge: one.id });
  if (!offers(one, verb)) return none('OK.', intent, { nudge: one.id });
  let out;
  try {
    out = deps.answerNudge(now, { id: one.id, verb });
  } catch (e) {
    if (!e.code) throw e;
    return none(`I could not do that: ${e.message.charAt(0).toLowerCase()}${e.message.slice(1)}. Nothing was changed.`, intent, { nudge: one.id, code: e.code });
  }
  const spoken = verb === 'let_slip' && !out.already ? `${out.said} ${GO_BACK}` : out.said;
  const items = out.session ? [{ type: 'task', id: out.session.task_id, title: out.session.title, start_ts: out.session.started_at, end_ts: out.session.until }] : [];
  return { spoken, topic: intent, action: out.already ? 'none' : 'updated', items, data: { nudge: one.id, verb, already: out.already, journal: out.journal ?? null } };
}

/**
 * Quiet by voice: deps.quiet(now, body) (nudge-store setQuiet, bound to the sentence). `minutes`: the
 * length said ("quiet for an hour"), else null: until the end of the owner's day; off ends it.
 */
export function quietByVoice(intent, minutes, deps) {
  const body = intent === 'quiet_off' ? { off: true } : minutes ? { minutes } : {};
  const out = deps.quiet(deps.now, body);
  return { spoken: out.said, topic: intent, action: 'updated', items: [], data: { quiet_until: out.quiet_until, journal: out.journal } };
}
