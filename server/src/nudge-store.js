// What Flow says, kept (docs/superpowers/plans/2026-12-12-phase-7.md, Tasks 9–11): the pass that
// reads what the plan calls for and writes what was decided (nudges.js decide), the answers, quiet,
// and the readings of the list. The two tables are bookkeeping, not the owner's data: no journal
// line for a pass; an answer that changes the owner's data is an ordinary act with its own line.
// Takes the database as an argument; never imports ./db.js. deps = planInput's deps + { emit }.
import { waysNow } from './places-store.js';
import { wantedNudges, decide, applyDecision, contextOf, answerFields, alarmsOf, workableFacts, askAgainAt, ANSWERS, HELD_UNWORKABLE, FINAL, TIME_OFF } from './nudges.js';
import { nudgeWords, actionsOf, saidBack, quietWords, becauseWords, quote, movedWords, NO_LONGER } from './nudge-words.js';
import { readFacts, dayEndOf } from './today.js';
import { planInput, sessionsForPlan, actOn } from './scheduler.js';
import { getKv, setKv, deleteKv, revision, readPlan } from './plan-store.js';
import { NOT_GOING_SQL } from './attendance.js';
import { profileValues } from './profile.js';
import { readDayModel } from './day-profiles.js';
import { expandBusy, dayOf, daySpan } from './day-windows.js';
import { doableTasks } from './next-action.js';
import { levelOf } from './autonomy.js';
import { note, quoted, clockOf } from './journal.js';
import { UndoError, COMPENSATORS } from './undo.js';
import { startSession, closeFor, planAfter, SessionError } from './focus-sessions.js';
import { dayWords } from './words.js';
import { channelStatus, channelOf, routeFor, speakFor, waitingOf, moveWaiting } from './nudge-channels.js';
import { awayNow } from './signals-read.js';
import { waitFields, waitSummary, releaseSummary, followUpSummary, waitingOf as waitsInForce } from './waiting.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** A full pass at least this often, even with nothing due and nothing changed (a task becomes workable as time passes). */
export const PASS_EVERY_MS = 15 * MIN;
/** How far ahead the pending list reaches, and how many it holds. */
export const PENDING_AHEAD_MS = 48 * HOUR;
export const PENDING_MAX = 60;
/** A row whose time passed this long ago is pruned (a key whose time passed cannot be wanted again). */
export const PRUNE_AFTER_MS = 90 * DAY;
/** Where an answer may come from. */
export const VIAS = ['page', 'phone', 'home_assistant', 'voice'];
export const VERBS = ['start', 'done', 'ack', 'not_now', 'let_slip', 'arrived', 'later'];
/** The columns of a row, in the order they are written. */
const COLUMNS = ['id', 'key', 'kind', 'subject_type', 'subject_id', 'fact', 'level', 'estimated', 'due_at', 'expires_at', 'title', 'body', 'detail', 'reason',
  'status', 'why', 'held_until', 'held', 'quiet', 'sent_at', 'answer', 'answered_at', 'answered_via', 'silenced_until', 'read_at', 'cleared_at', 'created_at', 'updated_at'];

export class NudgeError extends Error {
  /** code: invalid | not_found | not_offered */
  constructor(code, message, { fields } = {}) {
    super(message);
    this.code = code;
    if (fields) this.fields = fields;
  }
}

/** A stored row as the pure functions read it. */
const fromDb = (r) => ({ ...r, reason: JSON.parse(r.reason), held: r.held ? JSON.parse(r.held) : [], estimated: Boolean(r.estimated), quiet: Boolean(r.quiet) });
/** And back. */
const toDb = (r) => Object.fromEntries(COLUMNS.map((c) => [c, c === 'reason' ? JSON.stringify(r.reason) : c === 'held' ? (r.held?.length ? JSON.stringify(r.held) : null)
  : c === 'estimated' || c === 'quiet' ? (r[c] ? 1 : 0) : r[c] ?? null]));
const clock = (deps, now) => ({ makeId: deps.makeId, now: () => now });

/** The cheap read: is anything due, released, or past its time at `now`? */
export function somethingDue(db, now) {
  return Boolean(db.prepare(`SELECT 1 FROM nudges WHERE kind <> 'message' AND (
    (status = 'pending' AND due_at <= ?) OR (status = 'held' AND held_until IS NOT NULL AND held_until <= ?) OR (status IN ('pending', 'held', 'sent') AND expires_at <= ?)) LIMIT 1`).get(now, now, now));
}

/** Whether a full pass is owed: not armed, the revision moved since the last, something due, or PASS_EVERY_MS passed. */
export function passOwed(db, now) {
  if (getKv(db, 'nudges_armed_at') === undefined) return true;
  if (String(revision(db)) !== getKv(db, 'nudges_rev')) return true;
  return somethingDue(db, now) || now - Number(getKv(db, 'nudges_at') ?? 0) >= PASS_EVERY_MS;
}

/**
 * One pass, in one transaction: the facts Today reads → wantedNudges → decide → the rows written, their
 * words made, an in_app delivery for each row said. With the switch off (nudge.send at confirm): what
 * waits is withdrawn and the next pass on arms afresh. After the transaction, when something was said
 * or something said was cleared (only then: a row that waits is not news): deps.emit('nudges.changed'),
 * and the revision that moves is the one the pass remembers, so it does not wake itself. → { said: [nudge], cleared: [nudge], full }
 * It takes the write lock as it begins (immediate): it reads before it writes, and a write by another
 * connection in between would fail it at once, with no wait, until the next tick.
 */
export function pass(db, now, deps) {
  const out = db.transaction(() => passIn(db, now, deps)).immediate();
  if (out.news) {
    deps.emit('nudges.changed');
    setKv(db, 'nudges_rev', String(revision(db)));
  }
  return { said: out.said, cleared: out.cleared, full: out.full };
}

/**
 * What waits changed (GET /api/revision `waiting`, Phase 7b E7): kv nudges_waiting, moved once by a
 * pass that made, revived, moved, held, withdrew or expired a waiting row, and by an answer that
 * changed what waits, and by the channel whenever it is blocked or unblocked (nudge-channels.js
 * saveState: `pending.alarms` follows it). The revision is not moved for these: it would reload every
 * open page for what only a phone needs.
 */
export { waitingOf };

/** The events the owner is not going to: marked free, or declined (migration 012; Phase 7b E1). */
const unattendedOf = (db) => new Set(db.prepare(`SELECT id FROM events WHERE ${NOT_GOING_SQL}`).all().map((r) => r.id));

/**
 * The open tasks that wait on a person with a follow-up time (Phase 8b), read through the index of
 * migration 016 (a wait in force has waiting_since). → [{ task_id, on, since, follow_up_ts }]
 */
const followUpsOf = (db) => db.prepare(`SELECT id AS task_id, waiting_on AS "on", waiting_since AS since, follow_up_ts FROM tasks
  WHERE waiting_since IS NOT NULL AND status IN ('todo', 'in_progress') AND waiting_on IS NOT NULL AND follow_up_ts IS NOT NULL`).all();

/** What the facts call for at `now`: Today's facts, the session, the follow-ups, and wantedNudges of them. → { input, plan, profile, obligations, unknowns, session, wanted } */
export function wantedAt(db, now, deps, { onError } = {}) {
  const facts = readFacts(db, now, deps);
  const { session, rested } = sessionsForPlan(db, now);
  const { input, plan, profile, obligations, unknowns } = facts;
  const unattended = unattendedOf(db);
  const waiting = followUpsOf(db);
  const waits = waitsOf(db);
  const wanted = wantedNudges({ input, plan, obligations, unknowns, lead: profile.nudge.lead * MIN, session, resting: rested, unattended, waiting, waits, onError });
  return { ...facts, session, wanted: remembered(db, wanted) };
}

/**
 * Phase 12a: a leave row whose event's way there is the one remembered for its place says so on its
 * leave_by term (`remembered: true`), read beside the facts (places-store.js waysNow). Its level, due
 * time, key and expiry are what nudges.js gave for that busy time; only the words differ.
 */
function remembered(db, wanted) {
  const leaving = wanted.filter((w) => w.kind === 'leave' && w.subject?.type === 'event' && w.reason.some((t) => t.term === 'leave_by'));
  if (!leaving.length) return wanted;
  const ways = waysNow(db);
  const from = (w) => ways.get(w.subject.id);
  return wanted.map((w) => (leaving.includes(w) && from(w)?.from === 'place' && from(w).before_minutes > 0
    ? { ...w, reason: w.reason.map((t) => (t.term === 'leave_by' ? { ...t, remembered: true } : t)) } : w));
}

/** The waits in force (waiting.js waitingOf over the open tasks): task id → { on, after: the awaited title | null }. */
function waitsOf(db) {
  const open = db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')").all();
  return new Map([...waitsInForce(open)].map(([id, w]) => [id, { on: w.on, after: w.after?.title ?? null }]));
}

/** The last failure of a pass, or of a plan inside one, kept for GET /api/status: kv nudges_failed = { at, error (its class) }. */
const failed = (db, now, e) => setKv(db, 'nudges_failed', JSON.stringify({ at: now, error: e?.name ?? 'Error' }));

/**
 * The tick's job: a pass when one is owed. A pass that throws writes nothing of its own (its
 * transaction is rolled back), is recorded and logged by its error class, and is owed again at the
 * next tick. → whether a pass ran
 */
export function tickNudges(db, now, deps, { log = console.warn } = {}) {
  try {
    if (!passOwed(db, now)) return false;
    pass(db, now, deps);
    return true;
  } catch (e) {
    failed(db, now, e);
    log(`nudges pass failed: ${e?.name ?? 'Error'}`);
    return false;
  }
}

function passIn(db, now, deps) {
  if (levelOf(db, deps, 'nudge.send') === 'confirm') {
    const waiting = db.prepare("UPDATE nudges SET status = 'withdrawn', why = 'off', updated_at = ? WHERE status IN ('pending', 'held')").run(now).changes;
    const disarmed = deleteKv(db, 'nudges_armed_at');
    // What waited is withdrawn: nothing that was said changes, so the revision stays.
    if (waiting > 0 || disarmed) setKv(db, 'nudges_rev', String(revision(db)));
    if (waiting > 0) moveWaiting(db);
    return { said: [], cleared: [], full: false, news: false };
  }
  // The pass's first write (its transaction's mark: what follows, to the next tick, is the pass's).
  setKv(db, 'nudges_at', String(now));
  forgetSilentPhones(db, now);
  const { input, plan, profile, obligations, session, wanted } = wantedAt(db, now, deps, { onError: (e) => failed(db, now, e) });
  // Every row still open (a said one is cleared when it is no longer true, however long ago it was
  // said), what the budget counts (said in the last day), what an answer holds, and every row of a key wanted.
  const rows = db.prepare(`SELECT * FROM nudges WHERE kind <> 'message' AND (status IN ('pending', 'held', 'sent') OR sent_at >= ? OR silenced_until > ? OR answer = 'let_slip'
    OR key IN (SELECT value FROM json_each(?)))`).all(now - DAY, now, JSON.stringify(wanted.map((w) => w.key))).map(fromDb);
  const due = new Set(wanted.filter((w) => w.due_at <= now && HELD_UNWORKABLE.has(w.kind)).map((w) => w.subject.id));
  const doable = due.size ? doableTasks(input, plan, obligations, input.tasks.filter((t) => due.has(t.id))) : new Set();
  const night = expandBusy(readDayModel(db), { sleep: profile.sleep }, now - DAY, now + DAY).filter((x) => x.type === 'sleep');
  const quietUntil = quietOf(db, now);
  const context = contextOf({ input, night, session, quietUntil }, now);
  const armed = getKv(db, 'nudges_armed_at') !== undefined;
  const decision = decide(wanted, rows, context, now, { armed, doable, day: daySpan(dayOf(now, profile.rollover), profile.rollover), makeId: deps.makeId });
  const titles = titlesOf(db);
  const after = applyDecision(rows, decision, now, { words: (r) => wordsOf(r, titles) });
  const before = new Map(rows.map((r) => [r.id, r]));
  const insert = db.prepare(`INSERT INTO nudges (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map((c) => `@${c}`).join(', ')})`);
  const update = db.prepare(`UPDATE nudges SET ${COLUMNS.filter((c) => c !== 'id').map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`);
  for (const r of after) {
    const old = before.get(r.id);
    if (r === old) continue; // the decision left it alone (applyDecision copies what it changes)
    if (!old) insert.run(toDb(r));
    else if (JSON.stringify(toDb(old)) !== JSON.stringify(toDb(r))) update.run(toDb(r));
  }
  const deliver = db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status, attempts, sent_at) VALUES (?, 'in_app', 'sent', 1, ?)");
  const byId = new Map(after.map((r) => [r.id, r]));
  // Outside Flow, decided here and once (7b section B): Home Assistant, for what sounds and no phone holds.
  const ch = decision.deliver.length ? channelOf(db, deps) : null;
  const route = db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status, attempts) VALUES (?, ?, 'pending', 0)");
  // Phase 12b: whether a fresh reading says nobody is home, read once and only for the speaker (signals-read.js).
  let speakerCtx;
  const speakerContext = () => (speakerCtx ??= { ...context, away: awayNow(db, now) });
  for (const { id, quiet } of decision.deliver) {
    deliver.run(id, now);
    if (!routeFor(db, ch, byId.get(id), quiet)) continue;
    route.run(id, 'home_assistant');
    // A speaker, the one deliberate second sound: only beside a Home Assistant delivery (Task 17).
    if (speakFor(ch, byId.get(id), quiet, speakerContext())) route.run(id, 'speaker');
  }
  if (!armed) setKv(db, 'nudges_armed_at', String(now));
  setKv(db, 'nudges_rev', String(revision(db)));
  // A waiting row expired is gone from the list too, and its place in the budget the alarms were predicted under.
  const expiredWaiting = decision.expire.some((id) => before.get(id)?.status !== 'sent');
  if (['create', 'revive', 'move', 'hold', 'withdraw'].some((k) => decision[k].length) || expiredWaiting) moveWaiting(db);
  const said = decision.deliver.map(({ id }) => viewOf(byId.get(id), titles, now));
  const cleared = [...decision.resolve, ...decision.expire].filter((id) => before.get(id)?.status === 'sent').map((id) => viewOf(byId.get(id), titles, now));
  // News: something said, or something said no longer standing. What only waits is not.
  const news = said.length > 0 || rows.some((r) => r.status === 'sent' && byId.get(r.id).status !== 'sent');
  return { said, cleared, full: true, news };
}

/** Every title a nudge may name: tasks (open or not) and events. */
const titlesOf = (db) => Object.fromEntries([...db.prepare('SELECT id, title FROM tasks').all(), ...db.prepare('SELECT id, title FROM events').all()].map((x) => [x.id, x.title]));
const subjectOf = (r) => (r.subject_type ? { type: r.subject_type, id: r.subject_id } : null);
/** The words of a row, made from its reason (for the moment it is due). */
function wordsOf(r, titles) {
  const { title, body, detail } = nudgeWords(r.kind, r.reason, { now: r.due_at, titles, subject: subjectOf(r), estimated: r.estimated });
  return { title, body, detail };
}

/** The quiet in force at `now`, or null (it ends by itself). */
function quietOf(db, now) {
  const until = Number(getKv(db, 'nudges_quiet_until'));
  return until > now ? until : null;
}

/** What may still be answered on a row. */
const OPEN = new Set(['pending', 'held', 'sent']);

/**
 * The words of a row as read at `now`, made from its reason: titles as they are now, and the day
 * ("today", "tomorrow") from now, or, for a row that waits, from the moment it is due. A message
 * keeps its text; a row whose reason cannot be read keeps the words it was stored with.
 */
function wordsNow(r, titles, now) {
  if (r.kind === 'message') return { title: r.title, body: r.body, detail: r.detail };
  try {
    const waits = r.status === 'pending' || r.status === 'held';
    return wordsOf({ ...r, due_at: waits ? Math.max(r.due_at, now) : now }, titles);
  } catch {
    return { title: r.title, body: r.body, detail: r.detail };
  }
}

/** A row as every route returns it. */
function viewOf(r, titles, now) {
  const subject = subjectOf(r);
  const open = OPEN.has(r.status) && now < r.expires_at;
  return {
    id: r.id, kind: r.kind, level: r.level, status: r.status, quiet: Boolean(r.quiet),
    subject: subject && { ...subject, title: titles[subject.id] ?? null },
    ...wordsNow(r, titles, now), reason: Array.isArray(r.reason) ? r.reason : [],
    actions: open ? actionsOf(r.kind) : [],
    due_at: r.due_at, expires_at: r.expires_at, sent_at: r.sent_at ?? null,
    answered_at: r.answered_at ?? null, answer: r.answer ?? null, answered_via: r.answered_via ?? null,
    read: r.read_at != null, estimated: Boolean(r.estimated),
    ...(r.status === 'held' ? { held: { why: r.why, until: r.held_until ?? null } } : {}),
  };
}

const rowOf = (db, id) => {
  const r = db.prepare('SELECT * FROM nudges WHERE id = ?').get(id);
  return r && fromDb(r);
};
const nudgeOf = (db, id, now) => viewOf(rowOf(db, id), titlesOf(db), now);

/**
 * An answer to a nudge. → { ok, already, said, nudge, journal, session?, task?, schedule? }. Throws
 * NudgeError (invalid, not_found, not_offered) or the focus service's SessionError; when the act
 * throws, nothing is answered. `named: false`: `said` names no task (a reply to a notify token, which
 * goes back to Home Assistant: review L1), as titles off would have it.
 */
export function answerNudge(db, now, deps, { id, verb, via = 'page', actor = 'user', captureId, named = true } = {}) {
  const fields = {};
  if (typeof id !== 'string' || !id) fields.id = 'invalid';
  if (!VERBS.includes(verb)) fields.verb = 'invalid';
  if (!VIAS.includes(via)) fields.via = 'invalid';
  if (Object.keys(fields).length) throw new NudgeError('invalid', 'Invalid answer', { fields });
  return db.transaction(() => {
    const row = rowOf(db, id);
    if (!row) throw new NudgeError('not_found', 'Nudge not found');
    if (!ANSWERS[row.kind].includes(verb)) throw new NudgeError('not_offered', `A ${row.kind} nudge does not offer ${verb}`);
    const titles = titlesOf(db);
    const words = named ? titles : {};
    const dayEnd = dayEndOf(planInput(db, now, deps), profileValues(db));
    // A button that names a task (Start, Done) is carried out whatever became of the row: answered
    // with another verb (the first answer stands), withdrawn, resolved, expired or never said.
    const acts = verb === 'start' || verb === 'done';
    if (row.status === 'answered' && !(acts && row.answer !== verb)) {
      return { ok: true, already: true, said: saidBack(row.answer, row, { now, silencedUntil: row.silenced_until, dayEnd, titles: words }), nudge: viewOf(row, titles, now), journal: null };
    }
    // It's here and Ask in a week name a wait, not a moment: carried out whatever became of the row
    // (expired, withdrawn, resolved) while that wait holds (review M4); judged below.
    const waitVerb = verb === 'arrived' || verb === 'later';
    const gone = FINAL.has(row.status) || now >= row.expires_at;
    if (gone && !acts && !waitVerb) return { ok: true, already: false, said: NO_LONGER, nudge: viewOf(row, titles, now), journal: null };
    let extra = {};
    let journal = null;
    if (waitVerb) {
      // Only for the wait the row named (rule 7): else nothing is written. Ask in a week for a wait that
      // holds but whose follow-up was moved since says so, and where to change it.
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(row.subject_id);
      if (!holdsWait(task, row, verb)) {
        const said = verb === 'later' && holdsWait(task, row, 'arrived') ? movedWords(quote(words[row.subject_id])) : NO_LONGER;
        return { ok: true, already: false, said, nudge: viewOf(row, titles, now), journal: null };
      }
      ({ journal, ...extra } = (verb === 'arrived' ? releaseWait : askLater)(db, now, deps, task, { actor, captureId }));
    } else if (verb === 'start') {
      const r = startSession(db, now, deps, { taskId: row.subject_id, actor, captureId });
      extra = { session: r.session, ended: r.ended, schedule: r.schedule };
      journal = r.journal;
    } else if (verb === 'done') {
      ({ journal, ...extra } = markDone(db, now, deps, row.subject_id, { actor, captureId }));
    }
    if (row.status === 'answered') {
      deps.emit('nudges.changed');
      return { ok: true, already: false, said: saidAfter(verb, row, extra, { now, dayEnd, titles: words, named }), nudge: viewOf(row, titles, now), journal, ...extra };
    }
    return answerRow(db, now, deps, row, verb, { via, actor, captureId, dayEnd, titles, words, named, journal, extra });
  })();
}

/** What is said back to an answer; to a Start that stopped another session, which one. */
function saidAfter(verb, row, extra, { now, silencedUntil = null, dayEnd, titles, named = true }) {
  const said = saidBack(verb, row, { now, silencedUntil, dayEnd, titles });
  if (!extra.ended) return said;
  return `${said} Stopped ${named ? quote(titles[extra.ended.task_id]) : 'the one before'}.`;
}

/** The answer written on an open (or withdrawn) row, and what it does beyond the act: a silence, a let-slip. */
function answerRow(db, now, deps, row, verb, { via, actor, captureId, dayEnd, titles, words, named, journal: acted, extra }) {
  let journal = acted;
  const all = db.prepare("SELECT * FROM nudges WHERE subject_type IS ? AND subject_id IS ? AND kind <> 'message'").all(row.subject_type, row.subject_id).map(fromDb);
  const set = answerFields(all, row, verb, now, { via, dayEnd });
  db.prepare('UPDATE nudges SET status = @status, answer = @answer, answered_at = @answered_at, answered_via = @answered_via, silenced_until = @silenced_until, updated_at = @now WHERE id = @id')
    .run({ ...set, now, id: row.id });
  // What waits changed: the row itself waited, a silence holds others, or (below) a let-slip withdraws them.
  let moved = row.status === 'pending' || row.status === 'held' || set.silenced_until != null;
  if (verb === 'let_slip') {
    // Every waiting nudge about that date goes with it; none is made while the date is the same.
    moved = db.prepare("UPDATE nudges SET status = 'withdrawn', why = 'let_slip', updated_at = ? WHERE subject_type IS ? AND subject_id IS ? AND fact IS ? AND status IN ('pending', 'held')")
      .run(now, row.subject_type, row.subject_id, row.fact).changes > 0 || moved;
    const deadline = row.reason.find((t) => t.term === 'deadline');
    journal = note(db, {
      actor, captureId, verb: 'nudge.let_slip', kind: 'action', entity: { type: 'task', id: row.subject_id }, undoable: true,
      summary: `Let ${quoted(titles[row.subject_id] ?? 'a task')} slip${deadline ? ` past ${whenOf(deadline.deadline_ts, now)}` : ''}`,
      reason: { nudge_id: row.id, deadline_ts: deadline?.deadline_ts ?? null },
    }, clock(deps, now));
  }
  if (moved) moveWaiting(db);
  const said = saidAfter(verb, row, extra, { now, silencedUntil: set.silenced_until, dayEnd, titles: words, named });
  deps.emit('nudges.changed');
  return { ok: true, already: false, said, nudge: nudgeOf(db, row.id, now), journal, ...extra };
}

/**
 * The undo of Let it slip (undo.js COMPENSATORS): the row is as it was before the answer (said, or,
 * never said, withdrawn as no longer wanted so that the next pass judges it again), and every row
 * the let-slip withdrew is withdrawn as no longer wanted: the next pass makes again what is still true.
 * Refused when the row was answered otherwise since.
 */
function undoLetSlip(db, entry, now) {
  const { nudge_id: id } = JSON.parse(entry.reason);
  const row = rowOf(db, id);
  if (!row || row.status !== 'answered' || row.answer !== 'let_slip') throw new UndoError('moved_on', 'Not taken back: that nudge has been answered since. Nothing was changed.');
  db.prepare(`UPDATE nudges SET status = CASE WHEN sent_at IS NULL THEN 'withdrawn' ELSE 'sent' END, why = CASE WHEN sent_at IS NULL THEN 'gone' ELSE NULL END,
    answer = NULL, answered_at = NULL, answered_via = NULL, silenced_until = NULL, updated_at = ? WHERE id = ?`).run(now, id);
  db.prepare("UPDATE nudges SET why = 'gone', updated_at = ? WHERE subject_type IS ? AND subject_id IS ? AND fact IS ? AND status = 'withdrawn' AND why = 'let_slip'")
    .run(now, row.subject_type, row.subject_id, row.fact);
  return [];
}
COMPENSATORS.set('nudge.let_slip', undoLetSlip);

/** "Friday 12 PM", "today 5 PM". */
const whenOf = (ts, now) => `${dayWords(ts, now).replace(/^on /, '') || 'today'} ${clockOf(ts)}`;

/**
 * The task marked done: the write PATCH /api/tasks/:id { status: 'done' } makes (its open session ended
 * first, as a fact of its own; the act task.done, undone as any task marked done), then the plan.
 * → { task, schedule, journal }
 */
function markDone(db, now, deps, taskId, { actor, captureId }) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task || !['todo', 'in_progress'].includes(task.status)) throw new SessionError('task_closed', 'That task is done');
  closeFor(db, now, taskId, { deps, actor, captureId });
  const { journal, ...after } = actOn(db, { actor, captureId, verb: 'task.done', summary: `${quoted(task.title)} marked done`, entity: { type: 'task', id: taskId } },
    () => db.prepare("UPDATE tasks SET status = 'done', completed_at = COALESCE(completed_at, ?), updated_at = ?, version = version + 1 WHERE id = ?").run(now, now, taskId), clock(deps, now));
  const schedule = planAfter(db, 'task.changed', now, deps, after);
  return { task: db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId), schedule, journal };
}

/** A person's name as compared: "Sam" and " sam" are one person. */
const personOf = (on) => String(on ?? '').trim().toLowerCase();

/**
 * Whether the wait a follow-up named still holds (Phase 8b rule 7): its task open, waiting on the person
 * the row named (review M3: a follow-up about Sam does not release a wait on Bob) since the `since` of
 * the row's reason; for `later`, with the follow-up time the row was made for.
 */
function holdsWait(task, row, verb) {
  if (!task || !['todo', 'in_progress'].includes(task.status) || task.waiting_on == null) return false;
  const named = row.reason.find((t) => t.term === 'waiting');
  if (task.waiting_since !== named?.since || personOf(task.waiting_on) !== personOf(named.on)) return false;
  return verb !== 'later' || String(task.follow_up_ts) === row.fact;
}

/** The four columns written as an act on a task, then the plan (as markDone). → { task, schedule, journal } */
function waitAct(db, now, deps, task, fields, { verb, summary, actor, captureId }) {
  const { journal, ...after } = actOn(db, { actor, captureId, verb, summary, entity: { type: 'task', id: task.id } },
    () => db.prepare(`UPDATE tasks SET waiting_on = @waiting_on, waiting_since = @waiting_since, follow_up_ts = @follow_up_ts, after_task_id = @after_task_id,
      updated_at = @now, version = version + 1 WHERE id = @id`).run({ ...fields, now, id: task.id }), clock(deps, now));
  const schedule = planAfter(db, 'task.changed', now, deps, after);
  return { task: db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id), schedule, journal };
}

/** It's here: the person's wait cleared (task.release; task.wait when it still waits on a task). */
function releaseWait(db, now, deps, task, { actor, captureId }) {
  const byId = db.prepare('SELECT * FROM tasks WHERE id = ?');
  const fields = waitFields(task, { waiting_on: null }, now, { get: (id) => byId.get(id) });
  const after = fields.after_task_id && db.prepare("SELECT title FROM tasks WHERE id = ? AND status IN ('todo', 'in_progress')").get(fields.after_task_id)?.title;
  const summary = after ? waitSummary({ title: task.title, after }) : releaseSummary(task.title);
  return waitAct(db, now, deps, task, fields, { verb: after ? 'task.wait' : 'task.release', summary, actor, captureId });
}

/**
 * A change of a task's wait as one act (8b Task 23: a wait said by voice), as the task route names it:
 * `body` holds any of waiting_on, follow_up_ts, after_task_id (checked against the open tasks: a
 * circle is refused). task.release when nothing waits after it; task.wait otherwise, its line the
 * follow-up alone when only that changed. Then the plan. Throws WaitError for a value refused.
 * → { task, schedule, journal }
 */
export function waitOn(db, now, deps, taskId, body, { actor = 'user', captureId } = {}) {
  return db.transaction(() => {
    const byId = db.prepare('SELECT * FROM tasks WHERE id = ?');
    const task = byId.get(taskId);
    const fields = waitFields(task, body, now, { get: (id) => byId.get(id) });
    // The task it is after, named only while that one is open (a done or deleted one holds nothing).
    const awaited = fields.after_task_id && byId.get(fields.after_task_id);
    const after = awaited && ['todo', 'in_progress'].includes(awaited.status) ? awaited.title : null;
    if (fields.waiting_on === null && after === null) return waitAct(db, now, deps, task, fields, { verb: 'task.release', summary: releaseSummary(task.title), actor, captureId });
    const same = (task.waiting_on ?? null) === fields.waiting_on && (task.after_task_id ?? null) === fields.after_task_id;
    const summary = !same ? waitSummary({ title: task.title, on: fields.waiting_on, after })
      : fields.follow_up_ts === null ? `No follow-up for ${quoted(task.title)}` : followUpSummary(task.title, fields.follow_up_ts);
    return waitAct(db, now, deps, task, fields, { verb: 'task.wait', summary, actor, captureId });
  })();
}

/** A wait ended by voice: the person's wait cleared, as It's here clears it. → { task, schedule, journal } */
export function endWait(db, now, deps, taskId, { actor = 'user', captureId } = {}) {
  return db.transaction(() => releaseWait(db, now, deps, db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId), { actor, captureId }))();
}

/** Ask in a week: the follow-up moved seven days on, the same minute (task.wait); its new key makes a new row. */
function askLater(db, now, deps, task, { actor, captureId }) {
  const ts = askAgainAt(now);
  return waitAct(db, now, deps, task, waitFields(task, { follow_up_ts: ts }, now), { verb: 'task.wait', summary: followUpSummary(task.title, ts), actor, captureId });
}

/**
 * Quiet: {} until the end of the owner's day, { minutes } (15–1440, a multiple of 15), { until } (ahead,
 * at most 7 days) or { off: true }. Stored as kv nudges_quiet_until; one audit line.
 * → { quiet_until, said, journal }. Throws NudgeError('invalid').
 */
export function setQuiet(db, now, deps, body = {}, { actor = 'user', captureId } = {}) {
  const given = ['minutes', 'until', 'off'].filter((k) => body[k] !== undefined);
  const bad = (field) => new NudgeError('invalid', 'Invalid quiet', { fields: { [field]: 'invalid' } });
  if (given.length > 1) throw bad(given[1]);
  let until = null;
  if (given[0] === 'minutes') {
    const m = body.minutes;
    if (!Number.isInteger(m) || m < 15 || m > 1440 || m % 15) throw bad('minutes');
    until = now + m * MIN;
  } else if (given[0] === 'until') {
    if (!Number.isInteger(body.until) || body.until <= now || body.until > now + 7 * DAY) throw bad('until');
    until = body.until;
  } else if (given[0] === 'off') {
    if (body.off !== true) throw bad('off');
  } else {
    // Until tonight; asked in the night (the owner's day over), until the coming night.
    const input = planInput(db, now, deps);
    until = dayEndOf(input, profileValues(db));
    if (until <= now) until = input.busy.filter((x) => x.type === 'sleep' && x.start_ts > now).reduce((a, x) => Math.min(a, x.start_ts), now + DAY);
  }
  return db.transaction(() => {
    if (until === null) deleteKv(db, 'nudges_quiet_until');
    else setKv(db, 'nudges_quiet_until', String(until));
    const journal = note(db, { actor, captureId, verb: 'nudge.quiet', kind: 'action', summary: until === null ? 'Quiet turned off' : `Quiet until ${clockOf(until)}`, reason: { until } }, clock(deps, now));
    return { quiet_until: until, said: quietWords(until, now), journal };
  })();
}

/**
 * A row whose task or event is still in Flow, or that has no subject (SQL over `nudges`, no parameter).
 * One whose subject was removed is not read out or shown anywhere (list, Today, what waits, voice):
 * within a tick of the removal the pass has not yet settled it, and after, it is not history worth
 * showing ("a task that was removed").
 */
export const PRESENT = `(nudges.subject_id IS NULL OR NOT ((nudges.subject_type IS 'task' AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.id = nudges.subject_id))
  OR (nudges.subject_type IS 'event' AND NOT EXISTS (SELECT 1 FROM events WHERE events.id = nudges.subject_id))))`;

/** What the bell counts while unread: a message, or a nudge of level 1 or more said, unanswered and still true at `now` (SQL over nudges, one bound parameter: now). */
const COUNTS = "(kind = 'message' OR (level >= 1 AND status = 'sent' AND expires_at > ?))";

/** What was said and not cleared, newest first. → { nudges, more, unread, quiet_until } */
export function listNudges(db, now, { limit = 50, before } = {}) {
  const listed = `sent_at IS NOT NULL AND cleared_at IS NULL AND status IN ('sent', 'answered', 'resolved', 'expired') AND ${PRESENT}`;
  const rows = db.prepare(`SELECT * FROM nudges WHERE ${listed} AND (? IS NULL OR sent_at < ?) ORDER BY sent_at DESC, rowid DESC LIMIT ?`).all(before ?? null, before ?? null, limit + 1);
  const titles = titlesOf(db);
  return {
    nudges: rows.slice(0, limit).map((r) => viewOf(fromDb(r), titles, now)), more: rows.length > limit,
    unread: db.prepare(`SELECT COUNT(*) AS n FROM nudges WHERE ${listed} AND read_at IS NULL AND ${COUNTS}`).get(now).n, quiet_until: quietOf(db, now),
  };
}

/**
 * The old list (GET /api/notifications): [{ id, message, kind, read, created_at }], newest first, at
 * most 100; the message is the detail as read at `now`, and what the bell would not count is read.
 */
export function legacyList(db, now) {
  const titles = titlesOf(db);
  return db.prepare(`SELECT *, ${COUNTS} AS counts FROM nudges WHERE sent_at IS NOT NULL AND cleared_at IS NULL AND status IN ('sent', 'answered', 'resolved', 'expired')
    AND ${PRESENT} ORDER BY sent_at DESC, rowid DESC LIMIT 100`).all(now).map((r) => {
    const tone = JSON.parse(r.reason)?.tone;
    return { id: r.id, message: wordsNow(fromDb(r), titles, now).detail, kind: typeof tone === 'string' ? tone : 'info', read: r.read_at == null && r.counts ? 0 : 1, created_at: r.sent_at };
  });
}

/** A message for the list (db.js notify): said at once, quiet, with its in_app delivery. */
export function addMessage(db, now, message, kind, makeId) {
  const id = makeId();
  db.transaction(() => {
    db.prepare(`INSERT INTO nudges (id, key, kind, level, due_at, expires_at, title, body, detail, reason, status, quiet, sent_at, created_at, updated_at)
      VALUES (?, ?, 'message', 0, ?, ?, 'Flow', 'A message is in Flow.', ?, ?, 'sent', 1, ?, ?, ?)`).run(id, `message:${id}`, now, now, String(message), JSON.stringify({ tone: kind }), now, now, now);
    db.prepare("INSERT INTO nudge_deliveries (nudge_id, channel, status, attempts, sent_at) VALUES (?, 'in_app', 'sent', 1, ?)").run(id, now);
  })();
  return id;
}

/**
 * What waits: pending and held rows due within 48 hours, soonest first, at most 60. With `deps`
 * (planInput's), each alarm also waits for its task to be workable (workableFacts: the input and the
 * stored plan, read; no plan is made). → { now, alarms, lead_minutes, nudges }
 */
export function pendingNudges(db, now, deps) {
  // Past PENDING_MAX, level 0 (never sounding) is dropped first, then the latest.
  const rows = db.prepare(`SELECT * FROM (SELECT *, rowid AS n FROM nudges WHERE status IN ('pending', 'held') AND due_at <= ? AND expires_at > ? AND ${PRESENT}
    ORDER BY level = 0, due_at, rowid LIMIT ?) ORDER BY due_at, n`).all(now + PENDING_AHEAD_MS, now, PENDING_MAX);
  const titles = titlesOf(db);
  const profile = profileValues(db);
  const waiting = rows.map(fromDb);
  // While Home Assistant is the channel, the phone sets no alarm (7b section B): the pass is the only decider.
  if (deps && channelOf(db, deps).active) return { now, alarms: false, lead_minutes: profile.nudge.lead, nudges: waiting.map((r) => ({ ...viewOf(r, titles, now), alarm: null })) };
  const workable = deps && waiting.some((r) => HELD_UNWORKABLE.has(r.kind)) ? workableFacts(planInput(db, now, deps), readPlan(db)) : {};
  const alarms = alarmsOf(waiting, { ...alarmFacts(db, now, profile), ...workable }, now);
  return { now, alarms: true, lead_minutes: profile.nudge.lead, nudges: waiting.map((r) => ({ ...viewOf(r, titles, now), alarm: alarms.get(r.id) })) };
}

/** What alarmsOf reads: the nights, time off, quiet, the session, the silences and what was said aloud in the last day. */
function alarmFacts(db, now, profile) {
  const silenced = new Map(db.prepare(`SELECT subject_type || ':' || subject_id AS s, MAX(silenced_until) AS until FROM nudges
    WHERE silenced_until > ? AND subject_id IS NOT NULL GROUP BY s`).all(now).map((x) => [x.s, x.until]));
  const sounding = db.prepare(`SELECT sent_at AS at, level, CASE WHEN subject_type IS NULL THEN NULL ELSE subject_type || ':' || subject_id END AS subject, kind
    FROM nudges WHERE kind <> 'message' AND sent_at >= ? AND quiet = 0`).all(now - DAY);
  return {
    night: expandBusy(readDayModel(db), { sleep: profile.sleep }, now - DAY, now + PENDING_AHEAD_MS + DAY).filter((x) => x.type === 'sleep'),
    events: db.prepare('SELECT title, start_ts, end_ts FROM events WHERE title = ? AND end_ts > ?').all(TIME_OFF, now),
    quietUntil: quietOf(db, now), session: sessionsForPlan(db, now).session, silenced, sounding,
    dayOf: (at) => daySpan(dayOf(at, profile.rollover), profile.rollover),
  };
}

/** The one to show at the top of Today: the unanswered said leave, start, last call or at-risk of the highest level (1 or more), newest first, then an unread message. → { nudge, waiting, quiet_until } */
export function coachingOf(db, now) {
  // An up-next is not said again here: it is in the list and on the phone, and Today shows the plan.
  const rows = db.prepare(`SELECT * FROM nudges WHERE status = 'sent' AND cleared_at IS NULL AND ${PRESENT}
    AND ((kind = 'message' AND read_at IS NULL) OR (kind <> 'up_next' AND level >= 1 AND expires_at > ?))
    ORDER BY level DESC, sent_at DESC, rowid DESC`).all(now);
  return { nudge: rows.length ? viewOf(fromDb(rows[0]), titlesOf(db), now) : null, waiting: rows.length, quiet_until: quietOf(db, now) };
}

/** Why a nudge, from its row alone. → { nudge, reasons, because, level: { level, why }, held, sent } | null */
export function explainNudge(db, now, id) {
  const row = rowOf(db, id);
  if (!row) return null;
  const titles = titlesOf(db);
  const reasons = Array.isArray(row.reason) ? row.reason : [];
  const deadline = reasons.find((t) => t.term === 'deadline');
  const why = row.kind === 'message' ? 'message' : row.kind === 'leave' ? 'leave' : row.kind === 'at_risk' ? 'at_risk'
    : row.kind === 'last_call' ? (row.estimated ? 'unconfirmed' : 'confirmed') : deadline ? `${deadline.deadline_kind}_date` : 'no_date';
  return {
    nudge: viewOf(row, titles, now), reasons,
    because: becauseWords(row.kind, reasons, { now, titles, subject: subjectOf(row) }),
    level: { level: row.level, why },
    held: row.held,
    // A phone's row names no device: { channel: 'phone', status: 'armed' } (7b E8).
    sent: db.prepare('SELECT channel, status, sent_at AS at FROM nudge_deliveries WHERE nudge_id = ? ORDER BY channel').all(id)
      .map((d) => (d.channel.startsWith(PHONE) ? { ...d, channel: 'phone' } : d)),
  };
}

/** A phone's channel in nudge_deliveries: `phone:<device>`. */
const PHONE = 'phone:';
/** Phones remembered (kv nudges_phones: { device: when it last reported }), and how long one is kept without a report. */
export const PHONES_MAX = 8;
export const PHONE_FORGOTTEN_MS = 3 * DAY;
/** What a device id is: made once by the app and kept in its storage. */
const DEVICE = /^[a-z0-9]{8,32}$/;

/**
 * A phone says which alarms it holds (POST /api/nudges/alarms, Phase 7b E8). Replaces that device's
 * set: an `armed` row (channel phone:<device>) for each id that is pending or held and has no
 * home_assistant row; every other row of that device is deleted. When each device last reported is
 * kept in kv nudges_phones: at most PHONES_MAX (the longest silent go first), and one silent for
 * PHONE_FORGOTTEN_MS is forgotten, its rows with it. Writes only nudge_deliveries and kv; moves
 * neither the revision nor waiting. → { ok, drop: ids the phone must cancel now }
 * Throws NudgeError('invalid') for a device or ids that are not as above.
 */
export function reportAlarms(db, now, { device, ids } = {}) {
  const fields = {};
  if (typeof device !== 'string' || !DEVICE.test(device)) fields.device = 'invalid';
  if (!Array.isArray(ids) || ids.length > PENDING_MAX || !ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 64)) fields.ids = 'invalid';
  if (Object.keys(fields).length) throw new NudgeError('invalid', 'Invalid report', { fields });
  return db.transaction(() => {
    const channel = `${PHONE}${device}`;
    const asked = [...new Set(ids)];
    const armed = new Set(db.prepare(`SELECT id FROM nudges WHERE id IN (SELECT value FROM json_each(?)) AND status IN ('pending', 'held')
      AND NOT EXISTS (SELECT 1 FROM nudge_deliveries d WHERE d.nudge_id = nudges.id AND d.channel = 'home_assistant')`).all(JSON.stringify(asked)).map((r) => r.id));
    db.prepare('DELETE FROM nudge_deliveries WHERE channel = ? AND nudge_id NOT IN (SELECT value FROM json_each(?))').run(channel, JSON.stringify([...armed]));
    const arm = db.prepare("INSERT OR IGNORE INTO nudge_deliveries (nudge_id, channel, status, attempts) VALUES (?, ?, 'armed', 0)");
    for (const id of armed) arm.run(id, channel);
    // The phones known: this one now; the silent forgotten; past the cap, the longest silent.
    const phones = { ...JSON.parse(getKv(db, 'nudges_phones') ?? '{}'), [device]: now };
    const kept = Object.entries(phones).filter(([, at]) => at > now - PHONE_FORGOTTEN_MS).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, PHONES_MAX);
    const keep = new Set(kept.map(([d]) => d));
    for (const d of Object.keys(phones).filter((x) => !keep.has(x))) db.prepare('DELETE FROM nudge_deliveries WHERE channel = ?').run(`${PHONE}${d}`);
    setKv(db, 'nudges_phones', JSON.stringify(Object.fromEntries(kept)));
    return { ok: true, drop: asked.filter((id) => !armed.has(id)) };
  })();
}

/**
 * Phones silent for PHONE_FORGOTTEN_MS are forgotten, with the alarms they were said to hold (review
 * L3): by the clock, at each pass, and not only when another phone reports, so a phone that was
 * thrown away stops keeping its nudges from Home Assistant. → how many were forgotten
 */
export function forgetSilentPhones(db, now) {
  const phones = JSON.parse(getKv(db, 'nudges_phones') ?? '{}');
  const silent = Object.keys(phones).filter((d) => phones[d] <= now - PHONE_FORGOTTEN_MS);
  if (!silent.length) return 0;
  for (const d of silent) {
    db.prepare('DELETE FROM nudge_deliveries WHERE channel = ?').run(`${PHONE}${d}`);
    delete phones[d];
  }
  setKv(db, 'nudges_phones', JSON.stringify(phones));
  return silent.length;
}

/** Marks what is listed as read. */
export function markRead(db, now) {
  return db.prepare('UPDATE nudges SET read_at = ? WHERE read_at IS NULL AND sent_at IS NOT NULL AND cleared_at IS NULL').run(now).changes;
}

/** Clears the list: every row listed is cleared (its key stays, so it is never said again); messages are deleted. */
export function clearList(db, now) {
  return db.transaction(() => {
    db.prepare("DELETE FROM nudges WHERE kind = 'message'").run();
    return db.prepare('UPDATE nudges SET cleared_at = ? WHERE cleared_at IS NULL AND sent_at IS NOT NULL').run(now).changes;
  })();
}

/** Rows whose time passed PRUNE_AFTER_MS ago and that can no longer change (messages stay until cleared). */
export function pruneNudges(db, now) {
  return db.prepare("DELETE FROM nudges WHERE kind <> 'message' AND expires_at < ? AND status NOT IN ('pending', 'held')").run(now - PRUNE_AFTER_MS).changes;
}

/**
 * For GET /api/status. → { pending, held, last_sent_at, failed (deliveries outside Flow now failed),
 * last_failure: { at, error } | null, channels: { home_assistant: { enabled, state, since, last_ok_at, last_error } } }
 */
export function nudgeStatus(db, now, deps) {
  const count = (status) => db.prepare('SELECT COUNT(*) AS n FROM nudges WHERE status = ?').get(status).n;
  return {
    pending: count('pending'), held: count('held'),
    last_sent_at: db.prepare("SELECT MAX(sent_at) AS t FROM nudges WHERE kind <> 'message'").get().t ?? null,
    failed: db.prepare("SELECT COUNT(*) AS n FROM nudge_deliveries WHERE status = 'failed'").get().n,
    last_failure: JSON.parse(getKv(db, 'nudges_failed') ?? 'null'),
    channels: channelStatus(db, now, deps),
  };
}
