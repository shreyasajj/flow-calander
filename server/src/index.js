import express from 'express';
import { createOidc } from './oidc.js';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, uid, newSecret, getSettings, saveSettings, repairSettings, seedIfEmpty, notify, getFeedToken, rotateFeedToken, applyTimeZone } from './db.js';
import { replan, computePlan, replanIfDue, startMyDay, changeDays, changedDay, actOn } from './scheduler.js';
import { actorOf, quoted, prune, dataChanges } from './journal.js';
import { bumpRevision, readPlan } from './plan-store.js';
import { createDispatcher } from './events.js';
import { startTick, every } from './tick.js';
import { tickNudges, legacyList, markRead, clearList, pruneNudges, answerNudge, setQuiet, waitOn, endWait } from './nudge-store.js';
import { trustProxySetting, listenOptions, tickOptions } from './config.js';
import { givenAddress } from './attendance.js';
import { syncSource, syncAllSources, pushToSource, cleanupPushedBlocks, toIcsUtc, icsEscape, blockUid } from './sync.js';
import { parseTaskFromText, assist, testOllama, transcribeAudio, synthesizeSpeech, testWhisper, aiSettings, localNow } from './ai.js';
import { listEvents, getSeries, repeatInfo, seriesFromEvent, seriesDay, createSeries, updateSeries, deleteSeries, detachOccurrence, regenerateSeries, refreshSeries } from './series.js';
import { trimTrailingSlashes } from './url.js';
import { normalizeTask, normalizePlanning, normalizeTravel, normalizeContext, insertTask } from './tasks.js';
import { waitFields, WaitError, waitSummary, followUpSummary, releaseSummary } from './waiting.js';
import { installCapture } from './routes/capture.js';
import { installAuth, installTokens } from './routes/auth.js';
import { installSchedule } from './routes/schedule.js';
import { installDay } from './routes/day.js';
import { installProfile } from './routes/profile.js';
import { installToday } from './routes/today.js';
import { installJournal } from './routes/journal.js';
import { installFocus } from './routes/focus.js';
import { installNudges } from './routes/nudges.js';
import { installProjects } from './routes/projects.js';
import { installLoops } from './routes/loops.js';
import { addCheckpoint, changeProject, releaseTaskNotes, withNotPlanned } from './projects-store.js';
import { closeFor, advanceSessions, startSession, changeSession, extendSession } from './focus-sessions.js';
import { resetMyDay } from './reset.js';
import { insertEvent, takeTime } from './time-off.js';
import { undo } from './undo.js';
import { installGuard, policyOf, LEVELS } from './autonomy.js';
import { safeEqual } from './auth.js';
import { validateSettings, notifyNotReady } from './settings.js';
import { deliver, channelToken, addressChanged, originOf } from './nudge-channels.js';
import { hoursFromWindows, applyHours } from './day-profiles.js';
import { findOrCreateProject } from './projects.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

const oidc = createOidc(process.env, db);

// Behind a reverse proxy (Caddy, Traefik, nginx, Cloudflare Tunnel) set TRUST_PROXY=1
// so rate limits apply per client instead of per proxy.
const trustProxy = trustProxySetting(process.env.TRUST_PROXY);
if (trustProxy !== undefined) app.set('trust proxy', trustProxy);

// Generous global limit (a phone polling + a busy UI stays far below it) and a
// strict one on login so the password can't be brute-forced.
app.use(rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.RATE_LIMIT_PER_MINUTE || 600),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
}));
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.LOGIN_ATTEMPTS_PER_15_MIN || 20),
  skipSuccessfulRequests: true, // only failed attempts count; signing in on many devices is fine
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { ok: false, error: 'Too many login attempts — try again later' },
});

// ---------- CORS (for the standalone Flow app: PWA hosted elsewhere + Android) ----------
// Standalone clients use header tokens. OIDC cookies are same-origin only;
// credentialed cross-origin requests are not enabled. The Capacitor Android/iOS origins are always
// allowed; add more with CORS_ORIGINS (comma-separated, or "*" for any).
const NATIVE_ORIGINS = ['https://localhost', 'http://localhost', 'capacitor://localhost', 'ionic://localhost'];
const EXTRA_ORIGINS = (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
function originAllowed(origin) {
  if (!origin) return false;
  if (EXTRA_ORIGINS.includes('*')) return true;
  return NATIVE_ORIGINS.includes(origin) || EXTRA_ORIGINS.includes(origin);
}
app.use('/api', (req, res, next) => {
  const origin = req.headers.origin;
  if (originAllowed(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Headers', 'Content-Type, x-auth-token, Idempotency-Key');
    res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.set('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(originAllowed(origin) ? 204 : 403);
  next();
});

// Only below /api, where the error handler at the end answers a body that is not JSON without
// repeating or logging it; no other path reads a body.
app.use('/api', express.json());

// Sign-in, sign-out and the guard for the rest of /api; before oidc.install, so a password
// session's sign-out is handled first.
const { required: authRequired } = installAuth(app, { db, env: process.env, oidc, loginLimiter });
oidc?.install(app, loginLimiter);

// Lets the app's "connect to server" screen verify it found a Flow server.
app.get('/api/health', (req, res) => res.json({ app: 'flow-calendar', ok: true, authRequired }));

// Stored settings an earlier version could not have read are put right (and the owner told) before
// anything uses them. Then the planning zone: the capture loop's first pass runs at once and reads local times.
repairSettings();
applyTimeZone(getSettings().timeZone);
// Background changes (a replan, a calendar sync, a capture sorted after its reply) move the
// revision; HTTP writes move it through the counter installSchedule adds.
const events = createDispatcher();
for (const type of ['plan.changed', 'events.changed', 'calendar.synced', 'capture.processed', 'focus.changed', 'nudges.changed']) events.on(type, () => bumpRevision(db));
// Every replan goes through here, naming why it ran (stored with the plan).
const planDeps = { getSettings, refreshSeries, makeId: uid, emit: events.emit };
const replanNow = (reason, options) => replan(db, reason, Date.now(), planDeps, options);
const journalClock = { makeId: uid, now: () => Date.now() };
// Every act that is not the owner's is held to the autonomy table (autonomy.js).
installGuard(db, { getSettings });
/**
 * Run `fn`, the write of a request, as one act of the request's actor (the owner, or an
 * integration by its token), with the plan before it kept for its undo (scheduler.js actOn). Marks
 * the request as journaled, so it leaves no audit line. → { value, journal, link(schedule) }
 */
function acting(req, res, meta, fn) {
  res.locals.journaled = true;
  return actOn(db, { actor: actorOf(req.principal), ...meta }, fn, journalClock);
}
// First below the sign-in, so its revision counter sees every route after it.
installSchedule(app, { db, replan: replanNow, acting, ...journalClock });
installTokens(app, { db, required: authRequired, uid });
installDay(app, { db, uid, replan: replanNow, acting, changeDays: (change, options) => changeDays(db, Date.now(), planDeps, change, options), now: () => Date.now(), startDay: (options) => startMyDay(db, Date.now(), planDeps, options), resetDay: (options) => resetMyDay(db, Date.now(), planDeps, options) });
installProfile(app, { db, replan: replanNow, now: () => Date.now() });
installToday(app, { db, deps: planDeps, now: () => Date.now(), take: (query, who) => takeTime(db, Date.now(), planDeps, query, who), actorOf: (req) => actorOf(req.principal) });
installFocus(app, { db, deps: planDeps, now: () => Date.now(), actorOf: (req) => actorOf(req.principal) });
installNudges(app, { db, deps: { ...planDeps, fetch, log: console.warn }, now: () => Date.now(), actorOf: (req) => actorOf(req.principal) });
installJournal(app, { db, now: () => Date.now(), deps: planDeps, actorOf: (req) => actorOf(req.principal), autonomy: () => ({ levels: LEVELS, classes: policyOf(db, { getSettings }) }) });
installCapture(app, { db, uid, getSettings, aiSettings, localNow, replan: replanNow, emit: events.emit, env: process.env, acting, startDay: (now, options) => startMyDay(db, now, planDeps, options),
  // The commands of P6 said aloud: each one act of the speaker, linked to the sentence.
  voice: {
    reset: (now, who) => resetMyDay(db, now, planDeps, who),
    take: (now, query, who) => takeTime(db, now, planDeps, query, who),
    undo: (id, now, who) => undo(db, id, now, { ...planDeps, ...who }),
    // A focus session by voice: never with force ("anyway" is the page's).
    focus: (now, verb, options, who) => (verb === 'start' ? startSession(db, now, planDeps, { ...options, ...who })
      : verb === 'extend' ? extendSession(db, now, planDeps, { ...options, ...who }) : changeSession(db, now, planDeps, verb, who)),
    // 7b: an answer to the nudge just said, and quiet, by voice.
    answerNudge: (now, answer, who) => answerNudge(db, now, planDeps, { ...answer, via: 'voice', ...who }),
    quiet: (now, body, who) => setQuiet(db, now, planDeps, body, who),
    // 8a: a note kept, and a project paused or activated, by voice.
    checkpoint: (now, body, who) => addCheckpoint(db, now, planDeps, body, who),
    projectState: (now, id, body, who) => changeProject(db, now, planDeps, id, body, who),
    // 8b: a wait said, and ended, by voice.
    wait: (now, id, body, who) => waitOn(db, now, planDeps, id, body, who),
    release: (now, id, who) => endWait(db, now, planDeps, id, who),
  } });

/** The rows a new after_task_id is checked against, read by primary key (waiting.js chainRefusal). */
const taskByKey = { get: (id) => db.prepare('SELECT id, status, after_task_id FROM tasks WHERE id = ?').get(id) };
/**
 * Every task field a client may set: normalizeTask's, the planning fields, travel, the kind of
 * activity and what it waits on (Phase 8b: waiting.js waitFields; a body naming none of the four
 * changes none of them), validated. Throws Error, or WaitError with `fields`.
 */
function taskFromBody(body, existing = {}) {
  const t = normalizeTask(body, existing);
  return {
    ...t, ...normalizePlanning(body, existing, t.deadline_ts), ...normalizeTravel(body, existing), ...normalizeContext(body, existing),
    ...waitFields(existing, body, Date.now(), taskByKey),
  };
}
/** A refused task write: 400, with `code` and `fields` when one field says why (a wait). */
const refusedTask = (res, e) => res.status(400).json({ error: e.message, ...(e instanceof WaitError ? { code: e.code, fields: e.fields } : {}) });

/**
 * Whether an edit was made from an older copy of `row`: the request names a `version` and it is
 * not the stored one. No version (absent or null: an older client, a one-field quick action) is
 * never stale; a version of another type never matches. Checked and written in one synchronous
 * handler, so two requests cannot interleave between the check and the write.
 */
const isStale = (body, row) => body.version !== undefined && body.version !== null && body.version !== row.version;
/** 409 for a stale edit, with the row as it is now (docs/API.md §4.2). */
const conflict = (res, error, current) => res.status(409).json({ error, code: 'conflict', current });

/**
 * Answer a write with the plan made after it. The write is already stored: when the replan fails,
 * it is still answered as saved, with the stored plan; replan has set kv plan_dirty, so the tick
 * plans again. `acted` (the write's act, from acting): the reply gains its `journal`, and the plan
 * the replan stored is linked to its line.
 */
function respondWithSchedule(res, extra, reason, options = {}, acted = undefined) {
  let schedule;
  try {
    schedule = replanNow(reason, { inputsChanged: true, ...options });
    acted?.link(schedule);
  } catch (e) {
    console.warn(`replan after ${reason} failed:`, e.name);
    schedule = readPlan(db);
  }
  res.json({ ...extra, schedule, ...(acted ? { journal: acted.journal } : {}) });
}

/** A task's fields as a line names them when they change. */
const FIELD_WORDS = {
  title: 'title', description: 'notes', project_id: 'project', priority: 'priority', duration_minutes: 'estimate',
  min_chunk_minutes: 'smallest piece', deadline_ts: 'deadline', deadline_kind: 'deadline', earliest_start_ts: 'start date',
  category: 'category', commitment: 'commitment', done_minutes: 'time done', travel_before_minutes: 'travel',
  travel_after_minutes: 'travel', context: 'kind of activity', status: 'status',
  waiting_on: 'waiting', follow_up_ts: 'waiting', after_task_id: 'waiting',
};
const WAIT_FIELDS = new Set(['waiting_on', 'follow_up_ts', 'after_task_id']);
/**
 * What a task edit was, as a verb and a summary: marked done, open again; a change of what it waits on
 * alone (Phase 8b): task.release when nothing waits after it, else task.wait; or the fields changed in
 * words ("waiting" among them when a wait rode along).
 */
function taskEdit(existing, next) {
  if (next.status === 'done' && existing.status !== 'done') return { verb: 'task.done', summary: `${quoted(next.title)} marked done` };
  if (existing.status === 'done' && next.status !== 'done') return { verb: 'task.reopen', summary: `${quoted(next.title)} open again` };
  const changed = Object.keys(FIELD_WORDS).filter((k) => k in next && (existing[k] ?? null) !== (next[k] ?? null));
  if (changed.length && changed.every((k) => WAIT_FIELDS.has(k))) return waitEdit(existing, next);
  const words = [...new Set(changed.map((k) => FIELD_WORDS[k]))];
  return { verb: 'task.update', summary: `${quoted(next.title)} changed${words.length ? `: ${words.join(', ')}` : ''}` };
}
/** The title of the task `id` names while that one is open (a wait on it is in force), else null. */
const awaitedTitle = (id) => (id == null ? null : db.prepare("SELECT title FROM tasks WHERE id = ? AND status IN ('todo', 'in_progress')").get(id)?.title ?? null);
/**
 * A change of the wait alone: "‘Report’ waits on Sam", "Follow-up for ‘Report’ on Friday 18 December",
 * "‘Report’ no longer waits" (also when the task it was after is done or deleted: nothing waits after it).
 */
function waitEdit(existing, next) {
  const after = awaitedTitle(next.after_task_id);
  if (next.waiting_on === null && after === null) return { verb: 'task.release', summary: releaseSummary(next.title) };
  const same = (existing.waiting_on ?? null) === next.waiting_on && (existing.after_task_id ?? null) === next.after_task_id;
  if (same) return { verb: 'task.wait', summary: next.follow_up_ts === null ? `No follow-up for ${quoted(next.title)}` : followUpSummary(next.title, next.follow_up_ts) };
  return { verb: 'task.wait', summary: waitSummary({ title: next.title, on: next.waiting_on, after }) };
}

// ---------- Projects ----------
installProjects(app, { db, deps: planDeps, now: () => Date.now(), actorOf: (req) => actorOf(req.principal) });
installLoops(app, { db, deps: planDeps, now: () => Date.now() });

// ---------- Tasks ----------
app.get('/api/tasks', (req, res) => {
  res.json(withNotPlanned(db, db.prepare('SELECT * FROM tasks ORDER BY created_at').all()));
});
app.post('/api/tasks', (req, res) => {
  const body = req.body || {};
  // new_project: a project the assistant proposed, created together with the task (or not at all).
  if (body.new_project !== undefined && typeof body.new_project !== 'string') return res.status(400).json({ error: 'Invalid project name' });
  const newProject = body.new_project?.trim().slice(0, 80);
  const id = uid();
  try {
    const acted = acting(req, res, { verb: 'task.create', summary: (t) => `${quoted(t.title)} added`, entity: { type: 'task', id } }, () => {
      const fields = taskFromBody(body);
      if (newProject && !fields.project_id) {
        fields.project_id = findOrCreateProject(db, newProject, { makeId: uid, now: Date.now() }).id;
      }
      return insertTask(db, fields, { id, now: Date.now() });
    });
    respondWithSchedule(res, { task: withNotPlanned(db, acted.value) }, 'task.changed', {}, acted);
  } catch (e) {
    refusedTask(res, e);
  }
});
app.patch('/api/tasks/:id', (req, res) => {
  let existing = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  if (isStale(req.body || {}, existing)) return conflict(res, 'This task was changed somewhere else', existing);
  try {
    let body = req.body || {};
    taskFromBody(body, existing); // a request refused counts nothing
    // One transaction: a refused act leaves the session as it was.
    const out = db.transaction(() => {
      // Marked done while its focus session runs: the minutes it ran are counted first, as a fact
      // with its own line before this act (an undo of "done" never takes them back), and the session ends.
      if (body.status === 'done' && existing.status !== 'done' && closeFor(db, Date.now(), existing.id, { deps: planDeps, actor: actorOf(req.principal) })) {
        const settled = db.prepare('SELECT * FROM tasks WHERE id = ?').get(existing.id);
        if (body.done_minutes === undefined || body.done_minutes === existing.done_minutes) body = { ...body, done_minutes: settled.done_minutes };
        existing = settled;
      }
      const t = taskFromBody(body, existing);
      const completed_at = t.status === 'done' ? existing.completed_at ?? Date.now() : null;
      // done_minutes is what was done as of done_at: the planner counts a block in progress from then on.
      const done_at = t.done_minutes !== existing.done_minutes ? Date.now() : existing.done_at;
      // The same task again (a save of what is stored): nothing is written, no version moves (§4c.1).
      if (Object.keys(t).every((k) => (existing[k] ?? null) === (t[k] ?? null)) && completed_at === existing.completed_at) return { same: existing };
      const written = { completed_at, done_at, updated_at: Date.now(), version: existing.version + 1 };
      const acted = acting(req, res, { ...taskEdit(existing, t), entity: { type: 'task', id: existing.id } }, () => db.prepare(`UPDATE tasks SET title=@title, description=@description, project_id=@project_id,
        priority=@priority, duration_minutes=@duration_minutes, min_chunk_minutes=@min_chunk_minutes,
        deadline_ts=@deadline_ts, status=@status, category=@category, completed_at=@completed_at,
        deadline_kind=@deadline_kind, earliest_start_ts=@earliest_start_ts, commitment=@commitment,
        done_minutes=@done_minutes, done_at=@done_at, travel_before_minutes=@travel_before_minutes,
        travel_after_minutes=@travel_after_minutes, context=@context, waiting_on=@waiting_on, waiting_since=@waiting_since,
        follow_up_ts=@follow_up_ts, after_task_id=@after_task_id, updated_at=@updated_at, version=@version WHERE id=@id`)
        .run({ ...t, ...written, id: existing.id }));
      return { task: { ...existing, ...t, ...written }, acted };
    })();
    if (out.same) {
      res.locals.journaled = true;
      return res.json({ task: withNotPlanned(db, out.same), schedule: readPlan(db), journal: null });
    }
    respondWithSchedule(res, { task: withNotPlanned(db, out.task) }, 'task.changed', {}, out.acted);
  } catch (e) {
    refusedTask(res, e);
  }
});
app.delete('/api/tasks/:id', (req, res) => {
  const task = db.prepare('SELECT title FROM tasks WHERE id = ?').get(req.params.id);
  // Its open session ends first, a fact with its own line: the delete's undo brings the task and its
  // sessions back, never a running one (one transaction, so nothing ends if the delete does not happen).
  const acted = db.transaction(() => {
    closeFor(db, Date.now(), req.params.id, { deps: planDeps, how: 'deleted', actor: actorOf(req.principal) });
    return acting(req, res, { verb: 'task.delete', summary: () => `${quoted(task.title)} deleted`, entity: { type: 'task', id: req.params.id } }, () => {
      releaseTaskNotes(db, req.params.id);
      db.prepare('DELETE FROM tasks WHERE id = ?').run(req.params.id);
    });
  })();
  respondWithSchedule(res, {}, 'task.changed', {}, acted);
});

// ---------- Events ----------
// An event may repeat: `repeat: { freq: daily|weekly|monthly, interval, days, until }`.
// Repeats slide to the nearest free time when something else is booked,
// unless `fixed` says this event has to happen at exactly that time.
app.get('/api/events', (req, res) => {
  res.json(listEvents());
});
const eventRow = (id) => listEvents().find((e) => e.id === id);
/** The series' occurrence on `day`, or its first one (null if it has none left). */
const occurrenceOf = (seriesId, day) => {
  const all = listEvents().filter((e) => e.series_id === seriesId);
  return all.find((e) => e.occurrence_day === day) ?? all[0] ?? null;
};

// A fixed repeat may keep the zone it is made in (`keep_zone: true`): it keeps its real moment when
// the planning zone changes. The zone recorded is the planning zone when it is switched on.
app.post('/api/events', (req, res) => {
  const { title, start_ts, end_ts, color = '#0984e3', repeat = null, fixed = false, keep_zone: keepZone } = req.body || {};
  // Times are whole milliseconds, as every stored time is.
  if (!title?.trim() || !Number.isInteger(start_ts) || !Number.isInteger(end_ts) || end_ts <= start_ts) {
    return res.status(400).json({ error: 'Title, start and end (after start, in whole milliseconds) are required' });
  }
  const now = Date.now();
  const summary = `${quoted(title.trim())} added`;
  let travel;
  try {
    travel = normalizeTravel(req.body);
    const fields = seriesFromEvent({ title: title.trim(), start_ts, end_ts, color, repeat, fixed, keep_zone: keepZone === true, zone: getSettings().timeZone, ...travel });
    if (fields) {
      // A repeat is recorded and cannot be undone here (it would have to undo every occurrence).
      const acted = acting(req, res, { verb: 'event.create', summary, images: false, whyNot: 'repeating' }, () => createSeries(fields, now));
      const series = acted.value;
      const info = { id: series.id, ...repeatInfo(series), fixed: series.fixed, keep_zone: series.keep_zone };
      return respondWithSchedule(res, { event: occurrenceOf(series.id, fields.start_day), series: info }, 'event.changed', {}, acted);
    }
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  const event = { id: uid(), title: title.trim(), start_ts, end_ts, color, created_at: now, updated_at: now, version: 1, ...travel };
  const acted = acting(req, res, { verb: 'event.create', summary, entity: { type: 'event', id: event.id } }, () => insertEvent(db, event));
  respondWithSchedule(res, { event }, 'event.changed', {}, acted);
});

/** The fields of an event that are Flow's own, not its calendar's: an imported event accepts a change of these. */
const TRAVEL_FIELDS = ['travel_before_minutes', 'travel_after_minutes'];

// PATCH on an occurrence edits just that one (it becomes a one-off event)
// unless `scope: 'series'`, which edits it and every later occurrence.
app.patch('/api/events/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM events WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const body = req.body || {};
  if (existing.source_id) {
    // Its calendar owns it; only the travel around it is Flow's (it is carried across syncs).
    const keys = Object.keys(body).filter((k) => k !== 'version');
    if (!keys.length || !keys.every((k) => TRAVEL_FIELDS.includes(k))) return res.status(400).json({ error: 'Synced events are managed by their calendar feed' });
    if (isStale(body, existing)) return conflict(res, 'This event was changed somewhere else', eventRow(existing.id));
    let travel;
    try {
      travel = normalizeTravel(body, existing);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    // Its calendar owns the row: recorded, not undone here.
    const acted = acting(req, res, { verb: 'event.update', summary: `${quoted(existing.title)} changed: travel`, entity: { type: 'event', id: existing.id }, images: false, whyNot: 'calendar' },
      () => db.prepare(`UPDATE events SET travel_before_minutes=@travel_before_minutes, travel_after_minutes=@travel_after_minutes,
      version = version + 1, updated_at = @now WHERE id=@id`).run({ ...travel, now: Date.now(), id: existing.id }));
    return respondWithSchedule(res, { event: eventRow(existing.id) }, 'event.changed', {}, acted);
  }
  // An occurrence regenerated by a series edit is a new row: a device holding the old one got 404 above.
  if (isStale(body, existing)) return conflict(res, 'This event was changed somewhere else', eventRow(existing.id));
  const series = existing.series_id ? getSeries(existing.series_id) : null;
  let travel;
  try {
    // A series edit starts from the series' travel; an edit of one event from that event's.
    travel = normalizeTravel(body, series && body.scope === 'series' ? series : existing);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  for (const k of ['start_ts', 'end_ts']) {
    if (body[k] !== undefined && body[k] !== null && !Number.isInteger(body[k])) return res.status(400).json({ error: 'Start and end are whole milliseconds' });
  }
  const e = {
    title: body.title?.trim() || existing.title,
    start_ts: Number.isInteger(body.start_ts) ? body.start_ts : existing.start_ts,
    end_ts: Number.isInteger(body.end_ts) ? body.end_ts : existing.end_ts,
    color: body.color || existing.color,
    ...travel,
  };
  if (e.end_ts <= e.start_ts) return res.status(400).json({ error: 'End must be after start' });
  // A one-off event saved as it is stored: nothing is written, no version moves (§4c.1).
  if (!series && !body.repeat && Object.keys(e).every((k) => existing[k] === e[k])) {
    res.locals.journaled = true;
    return res.json({ event: eventRow(existing.id), schedule: readPlan(db), journal: null });
  }
  const now = Date.now();
  // An edit through the API is a new version; moves the repeat layout makes are not.
  const update = () => db.prepare(`UPDATE events SET title=@title, start_ts=@start_ts, end_ts=@end_ts, color=@color,
    travel_before_minutes=@travel_before_minutes, travel_after_minutes=@travel_after_minutes,
    version = version + 1, updated_at = @now WHERE id=@id`).run({ ...e, now, id: existing.id });
  let acted;
  try {
    // A one-off event that starts repeating, as a series.
    const starts = !series && body.repeat ? seriesFromEvent({ ...e, repeat: body.repeat, fixed: body.fixed, keep_zone: body.keep_zone === true, zone: getSettings().timeZone }) : null;
    // Anything to do with a repeat is recorded and cannot be undone here.
    const repeating = series || starts ? { images: false, whyNot: 'repeating' } : {};
    acted = acting(req, res, { verb: 'event.update', summary: `${quoted(e.title)} changed`, entity: { type: 'event', id: existing.id }, ...repeating }, () => {
      if (series && body.scope === 'series') {
        const fields = seriesFromEvent({
          ...e,
          repeat: body.repeat !== undefined ? body.repeat : repeatInfo(series),
          fixed: body.fixed !== undefined ? body.fixed : series.fixed,
          // Not mentioned (an older client): unchanged. A series that keeps a zone keeps that zone.
          keep_zone: body.keep_zone !== undefined ? body.keep_zone === true : Boolean(series.keep_zone),
          zone: series.zone ?? getSettings().timeZone,
        });
        if (!fields) { // no longer repeats: keep this one as a one-off, drop the rest
          detachOccurrence(existing, { keep: true });
          update();
          deleteSeries(series.id);
          return eventRow(existing.id);
        }
        // Only the time changed: keep the series' anchor so its rhythm is unchanged.
        if (fields.start_day === existing.occurrence_day) fields.start_day = series.start_day;
        updateSeries(series.id, fields, now);
        return occurrenceOf(series.id, seriesDay(fields, e.start_ts));
      }
      if (series) {
        detachOccurrence(existing, { keep: true });
      } else if (starts) {
        db.prepare('DELETE FROM events WHERE id = ?').run(existing.id);
        const created = createSeries(starts, now);
        return occurrenceOf(created.id, starts.start_day);
      }
      update();
      return eventRow(existing.id);
    });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  respondWithSchedule(res, { event: acted.value }, 'event.changed', {}, acted);
});

// DELETE on an occurrence skips just that day, or with ?scope=series removes the whole series.
app.delete('/api/events/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM events WHERE id = ?').get(req.params.id);
  if (existing?.source_id) return res.status(400).json({ error: 'Synced events are managed by their calendar feed' });
  const repeating = existing?.series_id ? { images: false, whyNot: 'repeating' } : {};
  const acted = acting(req, res, { verb: 'event.delete', summary: () => `${quoted(existing.title)} deleted`, entity: { type: 'event', id: req.params.id }, ...repeating }, () => {
    if (existing?.series_id && req.query.scope === 'series') deleteSeries(existing.series_id);
    else if (existing?.series_id) detachOccurrence(existing, { keep: false });
    else db.prepare('DELETE FROM events WHERE id = ?').run(req.params.id);
  });
  respondWithSchedule(res, {}, 'event.changed', {}, acted);
});

// ---------- Calendar sources (ICS / CalDAV import) ----------
// What is shown of a source: never its password.
const SOURCE_SHOWN = 'id, name, type, url, username, push_enabled, last_sync_ts, last_error, created_at, own_address, own_address_given';
app.get('/api/sources', (req, res) => {
  res.json(db.prepare(`SELECT ${SOURCE_SHOWN} FROM calendar_sources ORDER BY created_at`).all());
});
// Whose calendar it is, as the owner says (review M9): an address, "none" (nothing from it is taken
// as declined) or null (found from the source again); the source is synced at once so what is
// announced follows.
app.patch('/api/sources/:id', async (req, res) => {
  const body = req.body ?? {};
  if (!Object.hasOwn(body, 'own_address')) return res.status(400).json({ error: 'Nothing to change: give own_address' });
  const given = givenAddress(body.own_address);
  if (given.error) return res.status(400).json({ error: given.error });
  if (!db.prepare('UPDATE calendar_sources SET own_address_given = ? WHERE id = ?').run(given.value, req.params.id).changes) return res.status(404).json({ error: 'Not found' });
  const source = db.prepare('SELECT * FROM calendar_sources WHERE id = ?').get(req.params.id);
  const { changed: _, ...result } = await syncSource(source);
  const schedule = replanNow('calendar.synced', { inputsChanged: true });
  res.json({ source: db.prepare(`SELECT ${SOURCE_SHOWN} FROM calendar_sources WHERE id = ?`).get(req.params.id), sync: result, schedule });
});
app.post('/api/sources', async (req, res) => {
  const { name, type = 'ics', url, username = null, password = null, push_enabled = false } = req.body || {};
  if (!name?.trim() || !url?.trim()) return res.status(400).json({ error: 'Name and URL are required' });
  if (!['ics', 'caldav'].includes(type)) return res.status(400).json({ error: 'Type must be ics or caldav' });
  const source = {
    id: uid(), name: name.trim(), type, url: url.trim(), username, password,
    push_enabled: type === 'caldav' && push_enabled ? 1 : 0, created_at: Date.now(),
  };
  db.prepare(`INSERT INTO calendar_sources (id, name, type, url, username, password, push_enabled, created_at)
    VALUES (@id, @name, @type, @url, @username, @password, @push_enabled, @created_at)`).run(source);
  const fresh = db.prepare('SELECT * FROM calendar_sources WHERE id = ?').get(source.id);
  const { changed: _, ...result } = await syncSource(fresh);
  const schedule = replanNow('calendar.synced', { inputsChanged: true }); // pushed blocks reflect the busy time just imported
  const push = await pushToSource(fresh);
  res.json({ source: { ...source, password: undefined }, sync: result, push, schedule });
});
app.post('/api/sources/:id/sync', async (req, res) => {
  const source = db.prepare('SELECT * FROM calendar_sources WHERE id = ?').get(req.params.id);
  if (!source) return res.status(404).json({ error: 'Not found' });
  const { changed, ...result } = await syncSource(source);
  const schedule = replanNow('calendar.synced', { inputsChanged: Boolean(changed) });
  const push = await pushToSource(source);
  res.json({ sync: result, push, schedule });
});
app.delete('/api/sources/:id', async (req, res) => {
  await cleanupPushedBlocks(req.params.id).catch(() => {});
  db.prepare('DELETE FROM events WHERE source_id = ?').run(req.params.id);
  db.prepare('DELETE FROM calendar_sources WHERE id = ?').run(req.params.id);
  respondWithSchedule(res, {}, 'calendar.synced');
});

// ---------- Publish: secret ICS feed of Flow's schedule ----------
app.get('/api/feed-info', (req, res) => res.json({ token: getFeedToken() }));
app.post('/api/feed-info/rotate', (req, res) => res.json({ token: rotateFeedToken() }));
app.get('/api/feed/:token', (req, res) => {
  const token = req.params.token.replace(/\.ics$/, '');
  if (!safeEqual(token, getFeedToken())) return res.status(404).send('Not found');
  const blocks = db.prepare(`
    SELECT b.start_ts, b.end_ts, b.task_id, b.seq, t.title FROM schedule_blocks b
    JOIN tasks t ON t.id = b.task_id ORDER BY b.start_ts`).all();
  const events = db.prepare('SELECT * FROM events WHERE source_id IS NULL ORDER BY start_ts').all();
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Flow Calendar//EN',
    'X-WR-CALNAME:Flow Calendar',
    'CALSCALE:GREGORIAN',
  ];
  const stamp = toIcsUtc(Date.now());
  for (const b of blocks) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:${blockUid(b)}`, // the same entry when the block moves
      `DTSTAMP:${stamp}`,
      `DTSTART:${toIcsUtc(b.start_ts)}`,
      `DTEND:${toIcsUtc(b.end_ts)}`,
      `SUMMARY:${icsEscape(b.title)} · Flow`,
      'END:VEVENT',
    );
  }
  for (const e of events) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:flow-event-${e.id}`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${toIcsUtc(e.start_ts)}`,
      `DTEND:${toIcsUtc(e.end_ts)}`,
      `SUMMARY:${icsEscape(e.title)}`,
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR', '');
  res.set('Content-Type', 'text/calendar; charset=utf-8').send(lines.join('\r\n'));
});

// ---------- Notifications ----------
// The old list, served from Flow's list of nudges (nudge-store.js) in its old shape: every line said,
// messages among them; read and clear work as before (clearing deletes no nudge's key).
app.get('/api/notifications', (req, res) => {
  res.json(legacyList(db, Date.now()));
});
app.post('/api/notifications/read', (req, res) => {
  markRead(db, Date.now());
  res.json({ ok: true });
});
app.delete('/api/notifications', (req, res) => {
  clearList(db, Date.now());
  res.json({ ok: true });
});

// ---------- AI (Ollama) ----------
app.post('/api/ai/task', async (req, res) => {
  const text = req.body?.text?.trim();
  if (!text) return res.status(400).json({ error: 'Text is required' });
  try {
    const draft = await parseTaskFromText(text);
    res.json({ draft });
  } catch (e) {
    res.status(502).json({ error: `Could not reach the AI model: ${e.message}` });
  }
});
// Conversational capture: { messages: [{ role: 'user' | 'assistant', content }] }, ending
// with the user. Answers with a question, a task or event draft, or changes to an event.
app.post('/api/ai/assist', async (req, res) => {
  const messages = req.body?.messages;
  const valid = Array.isArray(messages) && messages.length > 0 && messages.length <= 20
    && messages.every((m) => ['user', 'assistant'].includes(m?.role) && typeof m.content === 'string' && m.content.trim() && m.content.length <= 4000)
    && messages.at(-1).role === 'user';
  if (!valid) return res.status(400).json({ error: 'A conversation ending with your message is required' });
  try {
    res.json(await assist(messages.map((m) => ({ role: m.role, content: m.content.trim(), kind: m.kind === 'answer' ? 'answer' : undefined }))));
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    res.status(502).json({ error: `Could not reach the AI model: ${e.message}` });
  }
});
// Spoken replies: read `text` aloud with the Whisper server's text-to-speech. Answers with audio.
app.post('/api/ai/speech', async (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text || text.length > 2000) return res.status(400).json({ error: 'Text (up to 2000 characters) is required' });
  try {
    const { audio, type } = await synthesizeSpeech(text);
    res.set('Content-Type', type).send(audio);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});
app.post('/api/ai/test', async (req, res) => {
  try {
    res.json(await testOllama());
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message });
  }
});
app.post('/api/ai/whisper-test', async (req, res) => {
  try {
    res.json(await testWhisper());
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message });
  }
});
app.post('/api/ai/transcribe', express.raw({ type: () => true, limit: '30mb' }), async (req, res) => {
  try {
    if (!req.body?.length) return res.status(400).json({ error: 'No audio received' });
    const mime = req.headers['content-type'] || 'audio/webm';
    const ext = mime.includes('mp4') ? 'm4a' : mime.includes('mpeg') ? 'mp3' : mime.includes('wav') ? 'wav' : mime.includes('ogg') ? 'ogg' : 'webm';
    const text = await transcribeAudio(req.body, mime, `speech.${ext}`);
    res.json({ text });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// ---------- Buddies (federation with a friend's Flow instance) ----------
app.get('/api/buddies', (req, res) => {
  // The secret is shown once, when the buddy is added; it is never listed.
  res.json(db.prepare('SELECT id, name, url, created_at FROM buddies ORDER BY created_at').all());
});
app.post('/api/buddies', (req, res) => {
  const { name, url, secret } = req.body || {};
  if (!name?.trim() || !url?.trim()) return res.status(400).json({ error: 'Name and URL are required' });
  const buddy = {
    id: uid(),
    name: name.trim(),
    url: trimTrailingSlashes(url.trim()),
    secret: secret?.trim() || newSecret(),
    created_at: Date.now(),
  };
  db.prepare('INSERT INTO buddies (id, name, url, secret, created_at) VALUES (@id, @name, @url, @secret, @created_at)').run(buddy);
  res.json(buddy);
});
app.delete('/api/buddies/:id', (req, res) => {
  db.prepare('DELETE FROM buddies WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// Outgoing: ask a buddy's Flow instance to find time for a task.
app.post('/api/buddies/:id/propose', async (req, res) => {
  const buddy = db.prepare('SELECT * FROM buddies WHERE id = ?').get(req.params.id);
  if (!buddy) return res.status(404).json({ error: 'Not found' });
  const { title, description = '', duration_minutes = 30, priority = 'medium', deadline_ts = null, category = 'work' } = req.body || {};
  if (!title?.trim()) return res.status(400).json({ error: 'Title is required' });
  try {
    const r = await fetch(`${buddy.url}/api/federation/propose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-flow-secret': buddy.secret },
      body: JSON.stringify({ title: title.trim(), description, duration_minutes, priority, deadline_ts, category }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data.ok) {
      notify(`“${title.trim()}” was scheduled on ${buddy.name}'s calendar${data.scheduled_start ? ` starting ${new Date(data.scheduled_start).toLocaleString()}` : ''}.`, 'success');
      return res.json({ ok: true, scheduled_start: data.scheduled_start ?? null });
    }
    const reason = data.reason === 'no_room'
      ? 'their schedule has no room before the deadline'
      : data.error || `their instance responded ${r.status}`;
    notify(`Couldn't add “${title.trim()}” to ${buddy.name}'s calendar — ${reason}.`, 'error');
    return res.json({ ok: false, reason });
  } catch (e) {
    notify(`Couldn't reach ${buddy.name}'s Flow instance to propose “${title.trim()}” (${e.message}).`, 'error');
    return res.json({ ok: false, reason: 'unreachable' });
  }
});

const NO_ROOM = new Error('no room');
// Incoming: a buddy's instance asks us to find time. Authenticated by shared secret.
app.post('/api/federation/propose', (req, res) => {
  // Compared in constant time against each buddy (there are a handful), never looked up by value.
  const secret = req.headers['x-flow-secret'];
  const buddy = db.prepare('SELECT * FROM buddies').all().find((b) => safeEqual(secret, b.secret));
  if (!buddy) return res.status(401).json({ ok: false, error: 'Unknown buddy secret' });
  res.locals.journaled = true;
  const id = uid();
  const fields = () => normalizeTask({
    title: req.body?.title,
    description: [req.body?.description, `(Requested by ${buddy.name})`].filter(Boolean).join('\n'),
    priority: req.body?.priority,
    duration_minutes: req.body?.duration_minutes,
    deadline_ts: Number.isFinite(req.body?.deadline_ts) ? req.body.deadline_ts : null,
    category: req.body?.category,
  });
  try {
    // One act of the buddy (autonomy.js buddy.create_task). Planned before anything is kept: a task
    // that does not fit is rolled back with its line, and nothing moved.
    refreshSeries(Date.now());
    let task;
    let acted;
    try {
      acted = actOn(db, {
        actor: `buddy:${buddy.id}`, verb: 'buddy.task', policy: 'buddy.create_task', entity: { type: 'task', id },
        summary: (t) => `${quoted(t.title)} added by ${buddy.name}`,
      }, () => {
        task = insertTask(db, fields(), { id, now: Date.now() });
        if (computePlan(db, Date.now(), planDeps).health[task.id].atRisk) throw NO_ROOM;
        return task;
      }, journalClock);
    } catch (e) {
      if (e !== NO_ROOM) throw e;
      notify(`${buddy.name} tried to add “${task.title}” but it couldn't fit in your schedule${task.deadline_ts ? ' before the deadline' : ''}.`, 'error');
      return res.json({ ok: false, reason: 'no_room' });
    }
    // The task is kept from here on: whatever the replan does, it is answered as added.
    let schedule;
    try {
      schedule = acted.link(replanNow('federation'));
    } catch (e) {
      console.warn('replan after federation failed:', e.name);
      schedule = readPlan(db);
    }
    const firstBlock = schedule.blocks
      .filter((b) => b.task_id === task.id)
      .sort((a, b) => a.start_ts - b.start_ts)[0];
    notify(`${buddy.name} added “${task.title}” to your schedule${firstBlock ? `, starting ${new Date(firstBlock.start_ts).toLocaleString()}` : ''}.`, 'success');
    return res.json({ ok: true, scheduled_start: firstBlock?.start_ts ?? null });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// ---------- Settings & schedule ----------
/**
 * The settings as served: the hours are read from the usual week (availability_windows), where the
 * planner reads them; a day without a window shows the times the settings row remembers.
 */
function servedSettings() {
  const settings = getSettings();
  return {
    ...settings,
    workHours: hoursFromWindows(db, 'work', settings.workHours),
    personalHours: hoursFromWindows(db, 'personal', settings.personalHours),
  };
}

app.get('/api/settings', (req, res) => res.json(servedSettings()));
app.put('/api/settings', (req, res) => {
  // Checked whole before anything is saved: a refused request leaves no trace.
  const checked = validateSettings(req.body, getSettings());
  if (checked.fields) return res.status(400).json({ error: checked.error, code: 'invalid_request', fields: checked.fields });
  const changes = checked.value;
  const current = servedSettings();
  const next = { ...current, ...changes };
  // Hours merge per weekday, services per field.
  for (const key of ['workHours', 'personalHours', 'ollama', 'whisper', 'capture']) next[key] = { ...current[key], ...changes[key] };
  // Where Flow may reach you, per part and field; a switch is never on over nothing (Phase 7b).
  next.notify = Object.fromEntries(Object.keys(current.notify).map((part) => [part, { ...current.notify[part], ...changes.notify?.[part] }]));
  // A new origin for Home Assistant: the token entered for the old one is forgotten, and the switch goes off with it.
  const moved = originOf(current.notify.homeAssistant.url) !== null && originOf(next.notify.homeAssistant.url) !== originOf(current.notify.homeAssistant.url);
  if (changes.notify) {
    // The switch asked for over the new address is refused: there is no token for it.
    const asked = { ...next.notify, homeAssistant: { ...next.notify.homeAssistant, enabled: moved ? changes.notify.homeAssistant?.enabled === true : next.notify.homeAssistant.enabled } };
    const notReady = notifyNotReady(asked, channelToken(db) !== null && !moved);
    if (notReady) return res.status(400).json({ error: 'Invalid setting: notify', code: 'invalid_request', fields: notReady });
  }
  if (moved) next.notify.homeAssistant.enabled = false;
  // The hours sent go to the usual week too, in one transaction with the rest: a body without hours
  // touches no window, and hours sent unchanged write nothing (an older Settings page saving its
  // model name sends them all).
  // Hours that change a day release kept positions from that day, as every route that changes hours
  // does (scheduler.js changeDays).
  const now = Date.now();
  const wrote = { get: () => ({ n: dataChanges(db) }) };
  const before = wrote.get().n;
  const { releasedFrom } = changedDay(db, now, planDeps, () => db.transaction(() => {
    // Only what was sent is saved: settings sent unchanged, or none, write nothing.
    saveSettings(Object.fromEntries(Object.keys(changes).map((key) => [key, next[key]])));
    if (changes.workHours) applyHours(db, 'work', changes.workHours, { now, makeId: uid });
    if (changes.personalHours) applyHours(db, 'personal', changes.personalHours, { now, makeId: uid });
    // A new address or service: a new origin forgets the token; any change is worth trying again after a refusal.
    if (changes.notify) addressChanged(db, now, current.notify.homeAssistant, next.notify.homeAssistant);
  })());
  if (next.timeZone !== current.timeZone) {
    // Work hours and repeats follow you: same local times, in the new zone.
    applyTimeZone(next.timeZone);
    regenerateSeries(Date.now());
  }
  // Nothing written (settings sent unchanged, or none): nothing to plan.
  if (wrote.get().n === before) return res.json({ settings: servedSettings(), schedule: readPlan(db) });
  respondWithSchedule(res, { settings: servedSettings() }, 'settings.changed', releasedFrom ? { releaseDay: releasedFrom } : {});
});

// Errors no route answered (a body that is not valid JSON, or something unexpected): answered
// without repeating the request and logged by kind only, since body-parser's messages quote the
// body, which can hold a password.
app.use('/api', (err, req, res, _next) => {
  console.warn('request failed:', err.name);
  const status = err.status ?? 500;
  const readable = status < 500;
  res.status(status).json({ error: readable ? 'The request could not be read' : 'Something went wrong', code: readable ? 'invalid_request' : 'internal' });
});

// ---------- Static frontend ----------
const webDist = path.resolve(__dirname, '../../web/dist');
app.use(express.static(webDist));
app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile(path.join(webDist, 'index.html')));

seedIfEmpty();
// The journal is kept within its bounds at start-up and then once a day (journal.js prune).
prune(db, Date.now());
// A plan exists before the first request, and blocks left by an older version are adopted (their
// ids kept where still valid). If it fails, the stored plan is served, kv plan_dirty records it,
// and the next replan tries again.
try {
  replanNow('startup');
} catch (e) {
  console.warn('startup replan failed:', e.name);
}
// The tick: calendars sync every 15 minutes (and at once), and the plan follows the clock with no
// client connected. A pass with nothing due only reads.
const { tickMs, syncEveryMs } = tickOptions(process.env);
startTick([
  {
    name: 'calendar',
    run: every(syncEveryMs, async () => {
      if (await syncAllSources((changed) => replanNow('calendar.synced', { inputsChanged: changed }))) events.emit('calendar.synced');
    }),
  },
  // A session at its until goes on or ends, and a long pause gives its time back, before the plan follows the clock.
  { name: 'focus', run: (now) => { db.transaction(() => advanceSessions(db, now, planDeps))(); } },
  { name: 'plan', run: (now) => { replanIfDue(db, now, planDeps); } },
  { name: 'journal', run: every(24 * 60 * 60 * 1000, (now) => { prune(db, now); pruneNudges(db, now); }) },
  // Last: what the plan calls for saying, once the plan follows the clock. Nothing owed: two kv reads and one query.
  {
    name: 'nudges',
    run: async (now) => {
      tickNudges(db, now, planDeps);
      await deliver(db, now, { ...planDeps, fetch, notify, log: console.warn });
    },
  },
], { intervalMs: tickMs });
const { port, host } = listenOptions(process.env);
const httpServer = app.listen(port, host, () => {
  // PORT=0 picks a free port; report the real one (the integration tests read this line).
  console.log(`Flow Calendar running on http://localhost:${httpServer.address().port}`);
});
const shutdown = () => httpServer.close(() => process.exit(0));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
