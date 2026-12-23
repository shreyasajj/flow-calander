// Where a nudge goes besides Flow's own list (docs/superpowers/plans/2026-12-12-phase-7.md, "Phase 7b
// addendum", B and Task 16): Home Assistant's companion app, set up by the owner (an address, a phone's
// notify service and a long-lived token), and nothing until then. This module knows outcomes (ok,
// refused, failed), never Home Assistant itself: every path and field is in ha-adapter.js. Quiet, holds
// and the budget are decided by the pass (nudges.js decide); a channel is given what was said with a
// sound and never decides again. Takes db and now (and deps with fetch); never imports ./db.js.
import { getKv, setKv, deleteKv } from './plan-store.js';
import { levelOf } from './autonomy.js';
import { DEFAULT_NOTIFY, speakerReady } from './settings.js';
import { nudgeWords, actionsOf } from './nudge-words.js';
import { clockOf } from './words.js';
import { notifyRequest, clearRequest, testRequest, pingRequest, devicesRequest, devicesOf, speakRequest, send, outcomeOf, errorOf, tagOf, TEST_TAG, TEST_ACTION } from './ha-adapter.js';

const MIN = 60 * 1000;

/** The channels, in the order a nudge is offered to them: Flow's list always; outside it, at most one phone-class channel. */
export const CHANNELS = ['in_app', 'home_assistant'];
/** Where the long-lived token is kept: a settings row of its own, never the `app` row, never returned. */
const TOKEN_KEY = 'nudge_channel_token';
/** What a token may be: printable characters with no space (it goes into a header), at most this long. */
const TOKEN = /^[\x21-\x7e]{1,4096}$/;
/**
 * The channel's state (kv): { state: 'untested' | 'ok' | 'refused' | 'no_service', since, last_ok_at,
 * last_error, failing_since, failing_checked (the outage a failed probe confirmed), told_failing,
 * told_refused (the blocked state last said, so a probe that goes round says it once: 'refused' | 'no_service' | false; an older `true` is 'refused'), probed_at, check_service (a 400 or 404 asks
 * whether Home Assistant still lists the phone) }.
 */
const STATE_KEY = 'nudges_ha';
/** The states in which nothing is sent: the token refused (401, 403), or the phone not listed by Home Assistant. */
export const BLOCKED = new Set(['refused', 'no_service']);
/** While the phone is not listed, Home Assistant is asked whether it would answer again this often; failing, once after this long. */
export const PROBE_EVERY_MS = 15 * MIN;
/** When the relay was last seen to work (FLOW_TEST_OK pressed): buttons are attached from then on (D26). */
export const RELAY_KEY = 'nudges_relay_ok_at';
/** Home Assistant not reached for this long: the channel is `failing`, and Flow says so once. */
export const FAILING_AFTER_MS = 15 * MIN;

export class ChannelError extends Error {
  constructor(fields) {
    super(`Invalid ${Object.keys(fields)[0]}`);
    this.fields = fields;
  }
}

/** The long-lived token, or null. */
export function channelToken(db) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(TOKEN_KEY)?.value ?? null;
}

/**
 * Store the token (`null` removes it). Throws ChannelError for anything else. A token saved makes a
 * refused channel untested again (channelChanged). → { set }
 */
export function setChannelToken(db, now, token) {
  if (token !== null && !(typeof token === 'string' && TOKEN.test(token))) throw new ChannelError({ token: 'invalid' });
  db.transaction(() => {
    if (token === null) db.prepare('DELETE FROM settings WHERE key = ?').run(TOKEN_KEY);
    else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(TOKEN_KEY, token);
    channelChanged(db, now);
  })();
  return { set: token !== null };
}

/** The channel's state as stored, with its defaults. */
export function stateOf(db) {
  return {
    state: 'untested', since: null, last_ok_at: null, last_error: null, failing_since: null, failing_checked: null, told_failing: null, told_refused: false, probed_at: null, check_service: false,
    ...JSON.parse(getKv(db, STATE_KEY) ?? '{}'),
  };
}
/**
 * What waits changed for a phone (GET /api/revision `waiting`, Phase 7b E7): kv nudges_waiting. Moved
 * by the pass and the answers (nudge-store.js), and here whenever the channel is blocked or unblocked,
 * since `GET /api/nudges/pending` then answers another `alarms` (and no route's write moves the revision
 * for a tick or a test).
 */
export const waitingOf = (db) => Number(getKv(db, 'nudges_waiting') ?? 0);
export const moveWaiting = (db) => setKv(db, 'nudges_waiting', String(waitingOf(db) + 1));

/** Write the state; only what changed is written (a pass that changes nothing writes nothing). Blocked or unblocked moves `waiting`. */
export function saveState(db, state) {
  const text = JSON.stringify(state);
  const was = getKv(db, STATE_KEY);
  if (was === text) return;
  setKv(db, STATE_KEY, text);
  if (BLOCKED.has(JSON.parse(was ?? '{}').state) !== BLOCKED.has(state.state)) moveWaiting(db);
}

/**
 * The address, the service or the token was saved: a refused channel (or one whose phone Home
 * Assistant did not list) is untested again, and what it refused and still stands is owed again.
 * Writes nothing when the channel was not blocked.
 */
export function channelChanged(db, now) {
  const st = stateOf(db);
  if (!BLOCKED.has(st.state)) return;
  saveState(db, { ...st, state: 'untested', since: now, last_error: null, told_refused: false, probed_at: null, check_service: false });
  db.prepare(`UPDATE nudge_deliveries SET status = 'pending', next_attempt_at = NULL, error = NULL WHERE channel = 'home_assistant' AND status = 'refused'
    AND nudge_id IN (SELECT id FROM nudges WHERE status = 'sent' AND expires_at > ?)`).run(now);
}

/** The origin (scheme, host, port) of an address, or null for none. */
export function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * The owner saved Home Assistant's settings: `before` and `after` are the homeAssistant parts. When
 * the address moves to another origin, the token was given for the old one: it is forgotten, with
 * everything learnt of the old address (the relay seen, the state, the last success), so that no
 * request carries it to the new one; the caller turns the switch off in the same transaction. A new
 * service forgets the relay (the buttons were seen on another phone). A new service or any new
 * address forgets the last success and what was failing (review L4: the switch trusts a success at
 * this address and phone only), and the state is untested. Any other change of the address
 * or the service is worth trying again after a refusal (channelChanged). → { moved }
 */
export function addressChanged(db, now, before, after) {
  const was = originOf(before.url);
  const moved = was !== null && originOf(after.url) !== was;
  if (moved) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(TOKEN_KEY);
    deleteKv(db, RELAY_KEY);
    deleteKv(db, TEST_CLEAR_KEY);
    saveState(db, { ...stateOf(db), state: 'untested', since: now, last_ok_at: null, last_error: null, failing_since: null, told_failing: null, told_refused: false });
    return { moved };
  }
  if (before.service !== after.service) deleteKv(db, RELAY_KEY);
  if (before.url !== after.url || before.service !== after.service) {
    channelChanged(db, now);
    const st = stateOf(db);
    if (st.last_ok_at !== null || st.state === 'ok' || st.failing_since !== null) {
      saveState(db, { ...st, state: 'untested', since: now, last_ok_at: null, failing_since: null, failing_checked: null, told_failing: null });
    }
  }
  return { moved };
}

/** A notify token was made or revoked: the relay may now use another, or none, and is not known to work until the test's button is pressed again. */
export function relayForgotten(db) {
  deleteKv(db, RELAY_KEY);
}

/**
 * The channel as it is now. deps = { getSettings }.
 * → { ha: { enabled, url, service, titles }, speaker, token, record (the state), configured (an
 *   address and a token: a request may be made), ready (and a service), on (the switch, and nudge.send
 *   at auto), active (on, ready, not refused: a nudge said with a sound goes here) }
 */
export function channelOf(db, deps) {
  const notify = deps?.getSettings?.().notify ?? DEFAULT_NOTIFY;
  const ha = notify.homeAssistant;
  const token = channelToken(db);
  const record = stateOf(db);
  const configured = Boolean(ha.url && token);
  const ready = configured && Boolean(ha.service);
  const on = ha.enabled && levelOf(db, deps, 'nudge.send') === 'auto';
  return { ha, speaker: notify.speaker, token, record, configured, ready, on, active: on && ready && !BLOCKED.has(record.state) };
}

/** The state said: off, untested, ok, failing (not reached for FAILING_AFTER_MS, and a probe failed then), refused, no_service. */
function stateWord(ch) {
  if (!ch.ha.enabled) return 'off';
  if (BLOCKED.has(ch.record.state)) return ch.record.state;
  return ch.record.failing_since != null && ch.record.failing_checked === ch.record.failing_since ? 'failing' : ch.record.state;
}

/** GET /api/status `nudges.channels`. → { home_assistant: { enabled, state, since, last_ok_at, last_error } } */
export function channelStatus(db, now, deps) {
  const ch = channelOf(db, deps);
  return { home_assistant: { enabled: ch.ha.enabled, state: stateWord(ch), since: ch.record.since, last_ok_at: ch.record.last_ok_at, last_error: ch.record.last_error } };
}

/**
 * GET /api/nudges/channel: one read for the Settings fold, no secret in it. `nudges_on`: whether Flow
 * speaks up at all (profile nudge.enabled; review L4), without which the switch sends nothing.
 * → { home_assistant: { enabled, url, service, titles, token_set, state, since, last_ok_at, last_error, relay_ok_at, nudges_on }, speaker: { enabled, entity, tts },
 *     phones: { reporting (phones known to report), armed (alarms they hold for what waits) } }
 */
export function channelView(db, now, deps) {
  const ch = channelOf(db, deps);
  const { enabled, url, service, titles } = ch.ha;
  const relay = getKv(db, RELAY_KEY);
  return {
    home_assistant: {
      enabled, url, service, titles, token_set: ch.token !== null, ...channelStatus(db, now, deps).home_assistant, relay_ok_at: relay === undefined ? null : Number(relay),
      nudges_on: levelOf(db, deps, 'nudge.send') === 'auto',
    },
    speaker: { ...ch.speaker },
    phones: {
      reporting: Object.keys(JSON.parse(getKv(db, 'nudges_phones') ?? '{}')).length,
      armed: db.prepare("SELECT COUNT(*) AS n FROM nudge_deliveries d JOIN nudges n ON n.id = d.nudge_id WHERE d.channel LIKE 'phone:%' AND d.status = 'armed' AND n.status IN ('pending', 'held')").get().n,
    },
  };
}

/** Whether a nudge was given to Home Assistant (a delivery row of any status): only such a nudge can be answered by a notify token. */
export const sentThrough = (db, id) => Boolean(db.prepare("SELECT 1 FROM nudge_deliveries WHERE nudge_id = ? AND channel = 'home_assistant'").get(id));

/**
 * A gentle nudge (below level 3, not a time to leave) is given to Home Assistant for this long after it
 * was said, and not later: a reminder hours late is noise (it stays in Flow's list). A `leave` and a
 * level 3 and a last call (any level: review E9) are tried until their time.
 */
export const LATE_AFTER_MS = 15 * MIN;
const late = (r, now) => r.level < 3 && r.kind !== 'leave' && r.kind !== 'last_call' && now - r.sent_at > LATE_AFTER_MS;

/** How long an attempt may stay `sending` before it is taken to have failed (a restart, a crash): past the request's own timeout. */
export const STALE_SENDING_MS = 10 * 1000;
/** After a failed attempt, the next one: 30 seconds, 2 minutes, then every 5 minutes. */
export const BACKOFF_MS = [30 * 1000, 2 * MIN, 5 * MIN];
/**
 * A clear that fails is asked for again after BACKOFF_MS, as a send is, while the nudge's notification
 * may still be up (until its expires_at, when it removes itself, row 9) and at least this many times.
 */
export const CLEAR_TRIES = 3;
/** The test notification's clear is owed (kv, its attempts so far) once its button was pressed. */
const TEST_CLEAR_KEY = 'nudges_test_clear';
export const REFUSED_MESSAGE = 'Home Assistant refused Flow\'s token. Nothing reaches your phone through it until a new one is entered.';
/** Said when Home Assistant's own list of phones no longer holds the one chosen (never on a single 400 or 404). */
export const NO_SERVICE_MESSAGE = 'Home Assistant does not know that phone.';
export const failingMessage = (since) => `Flow has not reached Home Assistant since ${clockOf(since)}.`;

/**
 * Where a row the pass has just said goes besides Flow's list (section B): Home Assistant when the
 * channel is active, the row sounds (said with quiet false, level 1 or more, not a message) and no
 * phone holds an alarm for it; else nowhere. `ch` is channelOf, read once by the pass.
 */
export function routeFor(db, ch, row, quiet) {
  if (!ch.active || quiet || row.level < 1 || row.kind === 'message') return null;
  const armed = db.prepare("SELECT 1 FROM nudge_deliveries WHERE nudge_id = ? AND channel LIKE 'phone:%' AND status = 'armed'").get(row.id);
  return armed ? null : 'home_assistant';
}

/**
 * Whether a row given to Home Assistant is also said on the speaker (Task 17, D25): only a real
 * departure (a leave whose reason holds leave_by), said with sound and below level 3, with the speaker
 * on and set, and never while the night, quiet or time off holds (`context`: contextOf at the pass).
 */
export function speakFor(ch, row, quiet, context) {
  if (!ch.speaker.enabled || !speakerReady(ch.speaker) || quiet || row.kind !== 'leave' || row.level >= 3) return false;
  if (!row.reason.some((t) => t.term === 'leave_by')) return false;
  // Phase 12b: not while a fresh reading says nobody is home (context.away, nudge-store.js); the phone still rings.
  return !context.night && !context.quiet && !context.time_off && !context.away;
}

const stands = (n, now) => n.status === 'sent' && now < n.expires_at;
const subjectOf = (r) => (r.subject_type ? { type: r.subject_type, id: r.subject_id } : null);

/** A row's words at `now`, as the list would read them; the stored words when its reason cannot be read. */
function wordsAt(db, r, now) {
  const subject = subjectOf(r);
  const titles = {};
  if (subject) {
    const found = db.prepare(`SELECT title FROM ${subject.type === 'event' ? 'events' : 'tasks'} WHERE id = ?`).get(subject.id);
    if (found) titles[subject.id] = found.title;
  }
  try {
    const { title, body, detail } = nudgeWords(r.kind, JSON.parse(r.reason), { now, titles, subject, estimated: Boolean(r.estimated) });
    return { title, body, detail };
  } catch {
    return { title: r.title, body: r.body, detail: r.detail };
  }
}

/**
 * What a request to Home Assistant came to, recorded in the channel's state. Only a 401 or 403 makes
 * the channel `refused`; a 400 or 404 is that request's alone (the caller decides whether to ask for
 * the list of phones); no answer starts an outage.
 */
function recordOutcome(db, now, result, { quietly = false } = {}) {
  const st = stateOf(db);
  const outcome = outcomeOf(result);
  if (outcome === 'ok') {
    saveState(db, { ...st, state: 'ok', since: st.state === 'ok' ? st.since : now, last_ok_at: now, last_error: null, failing_since: null, failing_checked: null, told_failing: null, told_refused: false, probed_at: null });
  } else if (outcome === 'refused') {
    saveState(db, { ...st, state: 'refused', since: st.state === 'refused' ? st.since : now, last_error: errorOf(result), told_refused: quietly ? 'refused' : st.told_refused, probed_at: now });
  } else {
    saveState(db, { ...st, last_error: errorOf(result), failing_since: outcome === 'failed' ? st.failing_since ?? now : st.failing_since });
  }
  return outcome;
}

/** Every delivery that waits to be sent waits refused (the channel is blocked). */
const holdOwed = (db) => db.prepare("UPDATE nudge_deliveries SET status = 'refused', next_attempt_at = NULL WHERE channel = 'home_assistant' AND status IN ('pending', 'failed')").run();

/**
 * The one health probe (pingRequest): while the phone is not listed, every PROBE_EVERY_MS (an answer
 * makes it untested again, and what it held is owed again at the next settle; a 401 or 403 makes it
 * refused); while Home Assistant has not answered for FAILING_AFTER_MS, once, and only a failed probe
 * confirms the outage (it is then said). A refused channel is never probed (deliver).
 */
async function probe(db, now, ch, request) {
  const st = stateOf(db);
  const result = await request(pingRequest(ch.ha.url, ch.token));
  const outcome = outcomeOf(result);
  if (BLOCKED.has(st.state)) {
    if (outcome === 'ok') saveState(db, { ...st, state: 'untested', since: now, probed_at: now, last_error: null, check_service: false });
    else if (outcome === 'refused') recordOutcome(db, now, result);
    else saveState(db, { ...st, probed_at: now, last_error: errorOf(result) });
    return;
  }
  recordOutcome(db, now, result);
  if (outcome === 'failed') {
    const after = stateOf(db);
    saveState(db, { ...after, failing_checked: after.failing_since });
  }
}

/**
 * A notify service answered 400 or 404: Home Assistant's list of phones says whether the phone is
 * gone. Not listed: the channel is `no_service` and what waits is held. Listed, or the list answered
 * otherwise: nothing changes (no answer keeps the question for the next tick).
 */
async function checkService(db, now, ch, request) {
  const result = await request(devicesRequest(ch.ha.url, ch.token));
  const outcome = outcomeOf(result);
  if (outcome === 'failed') return;
  if (outcome === 'refused') {
    recordOutcome(db, now, result);
    holdOwed(db);
  }
  const st = stateOf(db);
  if (outcome === 'ok' && !devicesOf(result.body).includes(ch.ha.service)) {
    saveState(db, { ...st, state: 'no_service', since: now, probed_at: now, check_service: false });
    holdOwed(db);
  } else saveState(db, { ...st, check_service: false });
}

/**
 * A delivery in doubt: an attempt was begun and got no HTTP status back (a timeout, no connection, or
 * never recorded), so Home Assistant may have shown it; a later status does not take that back (its
 * error is then marked `+doubt`). Such a delivery is owed a clear once its nudge stops standing, as a
 * `sent` one is (SQL beside it: `IN_DOUBT`).
 */
const DOUBT = '+doubt';
const inDoubt = (r) => r.attempts > 0 && (!String(r.error ?? '').startsWith('status_') || r.error.endsWith(DOUBT));
const IN_DOUBT = `d.attempts > 0 AND (d.error IS NULL OR d.error NOT LIKE 'status\\_%' ESCAPE '\\' OR d.error LIKE '%${DOUBT}')`;
/** The error an attempt leaves on its delivery: its class or status, marked when an earlier attempt left it in doubt. */
const errorAfter = (before, result) => `${errorOf(result)}${inDoubt(before) && result.error === undefined ? DOUBT : ''}`;

/** The open deliveries of the channel, with their nudge: one indexed read. A cancelled one in doubt stays open until its clear. */
const OPEN_ROWS = `SELECT d.nudge_id, d.status AS delivery, d.attempts, d.next_attempt_at, d.error, n.* FROM nudge_deliveries d JOIN nudges n ON n.id = d.nudge_id
  WHERE d.channel = 'home_assistant' AND (d.status IN ('pending', 'sending', 'failed', 'refused', 'sent') OR (d.status = 'withdrawn' AND d.withdrawn_at IS NULL)
    OR (d.status = 'cancelled' AND d.withdrawn_at IS NULL AND ${IN_DOUBT}))`;

/** A speaker's deliveries not yet spoken, with their nudge. */
const SPEAK_ROWS = `SELECT d.nudge_id, n.* FROM nudge_deliveries d JOIN nudges n ON n.id = d.nudge_id WHERE d.channel = 'speaker' AND d.status = 'pending'`;

/**
 * Send what is owed, at most `limit` requests in all; clear what no longer stands (section B, Task 16).
 * After the pass, outside its transaction: (1) settle without a request, (2) clears, (3) sends, level
 * 3 first, then by due_at. Every attempt is counted in a committed write before its request.
 * deps = { fetch, getSettings, log, notify (a message for Flow's list), emit } → { sent, failed, withdrawn }
 */
export async function deliver(db, now, deps, { limit = 3 } = {}) {
  const out = { sent: 0, failed: 0, withdrawn: 0 };
  const testClear = getKv(db, TEST_CLEAR_KEY);
  const rows = db.prepare(OPEN_ROWS).all();
  const speak = db.prepare(SPEAK_ROWS).all();
  const st = stateOf(db);
  // The health probe is owed: the phone not listed and not asked for PROBE_EVERY_MS, or not reached for
  // FAILING_AFTER_MS and not yet checked. A refused token is never sent again by itself (8a E4: Home
  // Assistant may ban an address after failed sign-ins): refused ends when the owner saves the channel
  // (channelChanged) or tests it (sendTest).
  const probing = st.state === 'no_service' ? now - (st.probed_at ?? st.since ?? 0) >= PROBE_EVERY_MS
    : st.state !== 'refused' && st.failing_since != null && now - st.failing_since >= FAILING_AFTER_MS && st.failing_checked !== st.failing_since;
  if (!rows.length && !speak.length && testClear === undefined && !probing && !st.check_service) return out;
  let ch = channelOf(db, deps);
  const set = (id, fields) => db.prepare(`UPDATE nudge_deliveries SET ${Object.keys(fields).map((k) => `${k} = @${k}`).join(', ')} WHERE nudge_id = @id AND channel = 'home_assistant'`).run({ ...fields, id });
  let left = limit;
  const request = async (req) => {
    left -= 1;
    return send(deps.fetch, req);
  };
  // (0) The health probe, and whether the phone is still listed, only while the channel is on and set.
  if (probing && ch.on && ch.configured) {
    await probe(db, now, ch, request);
    ch = channelOf(db, deps);
  }
  if (ch.record.check_service && ch.on && ch.ready && !BLOCKED.has(ch.record.state)) {
    await checkService(db, now, ch, request);
    ch = channelOf(db, deps);
  }
  const blocked = BLOCKED.has(ch.record.state);
  // A request may be made only to an address with a token, and a message only while the channel is on.
  const reachable = ch.ready && !blocked;
  const sending = ch.on && ch.ready;

  // (1) Settle, without a request.
  const clears = [];
  const sends = [];
  db.transaction(() => {
    for (const r of rows) {
      const live = stands(r, now);
      const stale = r.delivery === 'sending' && now - r.next_attempt_at >= STALE_SENDING_MS;
      if (r.delivery === 'withdrawn') {
        if (r.next_attempt_at == null || r.next_attempt_at <= now) clears.push({ ...r, tries: Number(r.error?.slice('clear:'.length)) || 0 });
      }
      else if (r.delivery === 'sent' || stale) {
        // It reached Home Assistant, or may have: a clear is owed once it no longer stands; one in doubt that stands is tried again, same tag.
        if (!live) {
          set(r.id, { status: 'withdrawn', withdrawn_at: null, next_attempt_at: null, error: 'clear:0' });
          clears.push({ ...r, tries: 0 });
        } else if (stale && late(r, now)) set(r.id, { status: 'cancelled', next_attempt_at: null });
        else if (stale) {
          set(r.id, { status: 'failed', next_attempt_at: now });
          sends.push(r);
        }
      } else if (r.delivery === 'sending') continue;
      else if (!live && inDoubt(r)) {
        // It may have reached Home Assistant (no status came back): cleared as a sent one is.
        set(r.id, { status: 'withdrawn', withdrawn_at: null, next_attempt_at: null, error: 'clear:0' });
        clears.push({ ...r, tries: 0 });
      } else if (r.delivery === 'cancelled') continue;
      else if (!live || !sending || late(r, now) || (r.delivery === 'failed' && r.next_attempt_at >= r.expires_at)) set(r.id, { status: 'cancelled', next_attempt_at: null });
      else if (blocked) {
        if (r.delivery !== 'refused') set(r.id, { status: 'refused', next_attempt_at: null });
      } else if (r.delivery === 'refused') {
        set(r.id, { status: 'pending', next_attempt_at: null });
        sends.push(r);
      } else if (r.delivery === 'pending' || r.next_attempt_at <= now) sends.push(r);
    }
  })();
  const log = (outcome, result) => deps.log?.(`nudge home_assistant ${outcome}: ${errorOf(result)}`);
  // One request of the tick is kept for a level 3 send when one is owed (a fixed date at stake goes before any clear).
  const reserve = sends.some((r) => r.level >= 3) ? 1 : 0;

  // (2) Clears: each marked before its request; a failure is tried again after 30 seconds, 2 minutes,
  // then every 5 minutes, until the notification's own time has passed and three were tried.
  for (const r of clears) {
    if (!reachable) {
      set(r.id, { withdrawn_at: now, error: ch.ready ? 'refused' : 'not_set' });
      out.withdrawn += 1;
      continue;
    }
    if (left <= reserve) break;
    const tries = r.tries + 1;
    // Marked with its next try before the request: a restart in the middle waits as a failure would.
    const next = now + BACKOFF_MS[Math.min(tries - 1, BACKOFF_MS.length - 1)];
    set(r.id, { error: `clear:${tries}`, next_attempt_at: next });
    const result = await request(clearRequest(ch.ha, ch.token, tagOf(r.id)));
    const outcome = recordOutcome(db, now, result);
    if (outcome === 'ok' || (tries >= CLEAR_TRIES && next >= r.expires_at)) {
      set(r.id, { withdrawn_at: now, next_attempt_at: null, error: outcome === 'ok' ? null : 'clear_failed' });
      out.withdrawn += 1;
    }
    if (outcome !== 'ok') log(outcome, result);
  }
  // The test notification is taken away once its button was pressed.
  if (testClear !== undefined && left > reserve) {
    if (!reachable) deleteKv(db, TEST_CLEAR_KEY);
    else {
      const tries = Number(testClear) + 1;
      setKv(db, TEST_CLEAR_KEY, String(tries));
      const result = await request(clearRequest(ch.ha, ch.token, TEST_TAG));
      if (recordOutcome(db, now, result) === 'ok' || tries >= CLEAR_TRIES) deleteKv(db, TEST_CLEAR_KEY);
    }
  }

  // The speaker: at most once, ever. Marked sent in a committed write before its request; a failure
  // is recorded and never tried again. Only `body` is said, whatever titles says.
  const speakSet = (id, fields) => db.prepare(`UPDATE nudge_deliveries SET ${Object.keys(fields).map((k) => `${k} = @${k}`).join(', ')} WHERE nudge_id = @id AND channel = 'speaker'`).run({ ...fields, id });
  for (const r of speak) {
    if (!stands(r, now) || !sending || !reachable || !ch.speaker.enabled || !speakerReady(ch.speaker)) {
      speakSet(r.id, { status: 'cancelled' });
      continue;
    }
    if (left <= reserve) break;
    speakSet(r.id, { status: 'sent', attempts: 1, sent_at: now });
    const result = await request(speakRequest(ch.ha.url, ch.token, ch.speaker, wordsAt(db, r, now).body));
    const outcome = outcomeOf(result);
    if (outcome !== 'ok') {
      speakSet(r.id, { status: 'failed', error: errorOf(result) });
      deps.log?.(`nudge speaker ${outcome}: ${errorOf(result)}`);
    }
  }

  // (3) Sends, level 3 first, then the soonest due; each read again and marked before its request.
  sends.sort((a, b) => b.level - a.level || a.due_at - b.due_at);
  const buttons = getKv(db, RELAY_KEY) !== undefined;
  for (const r of sends) {
    if (left <= 0) break;
    const again = db.prepare(`${OPEN_ROWS} AND d.nudge_id = ?`).get(r.id);
    if (!again || !stands(again, now) || !sending || BLOCKED.has(stateOf(db).state) || !['pending', 'failed'].includes(again.delivery)) continue;
    db.transaction(() => set(r.id, { status: 'sending', attempts: again.attempts + 1, next_attempt_at: now, error: null }))();
    const words = wordsAt(db, again, now);
    const result = await request(notifyRequest(ch.ha, ch.token, { id: again.id, expires_at: again.expires_at, kind: again.kind, level: again.level, actions: actionsOf(again.kind) }, words, { now, buttons }));
    const outcome = recordOutcome(db, now, result);
    if (outcome === 'ok') {
      set(r.id, { status: 'sent', sent_at: now, next_attempt_at: null });
      out.sent += 1;
      continue;
    }
    log(outcome, result);
    if (outcome === 'refused') {
      // The token (401, 403): nothing more is sent until it is entered again or a probe is answered.
      set(r.id, { status: 'refused', next_attempt_at: null, error: errorAfter(again, result) });
      holdOwed(db);
      break;
    }
    // No answer, or this request refused (400, 404): this row is tried again later, as a failure.
    const next = now + BACKOFF_MS[Math.min(again.attempts, BACKOFF_MS.length - 1)];
    const error = errorAfter(again, result);
    set(r.id, next >= again.expires_at ? { status: 'cancelled', next_attempt_at: null, error } : { status: 'failed', next_attempt_at: next, error });
    out.failed += 1;
    if (outcome === 'no_service') {
      // Is the phone still listed? Asked now when a request is left, else at the next tick.
      saveState(db, { ...stateOf(db), check_service: true });
      if (left > 0) await checkService(db, now, ch, request);
    }
    // Home Assistant did not answer, or refused this: the rest wait for the next tick rather than each waiting out a timeout.
    break;
  }
  tell(db, now, deps);
  return out;
}

/**
 * The messages of the channel, each said once: the token refused (only after a 401 or 403), the phone
 * not listed (once per time it is found missing), not reached (once per outage, only after a failed probe).
 */
function tell(db, now, deps) {
  const st = stateOf(db);
  let told = null;
  if (BLOCKED.has(st.state) && (st.told_refused === true ? 'refused' : st.told_refused) !== st.state) {
    told = { ...st, told_refused: st.state };
    deps.notify?.(st.state === 'refused' ? REFUSED_MESSAGE : NO_SERVICE_MESSAGE, 'warning');
  } else if (!BLOCKED.has(st.state) && st.failing_since != null && st.failing_checked === st.failing_since && st.told_failing !== st.failing_since) {
    told = { ...st, told_failing: st.failing_since };
    deps.notify?.(failingMessage(st.failing_since), 'warning');
  }
  if (!told) return;
  saveState(db, told);
  deps.emit?.('nudges.changed');
}

/** FLOW_TEST_OK was relayed: the relay works (buttons are attached from now on) and the test notification is cleared. → whether it had been seen before */
export function relaySeen(db, now) {
  const already = getKv(db, RELAY_KEY) !== undefined;
  db.transaction(() => {
    setKv(db, RELAY_KEY, String(now));
    setKv(db, TEST_CLEAR_KEY, '0');
  })();
  return already;
}
export { TEST_ACTION };

/**
 * POST /api/nudges/test: one notification with the one button that proves the relay.
 * → { ok: true } | { ok: false, error: 'not_set' | 'unreachable' | 'refused' | 'no_service' }
 */
export async function sendTest(db, now, deps) {
  const ch = channelOf(db, deps);
  if (!ch.ready) return { ok: false, error: 'not_set' };
  const result = await send(deps.fetch, testRequest(ch.ha, ch.token));
  const outcome = recordOutcome(db, now, result, { quietly: true });
  if (outcome === 'ok') return { ok: true };
  deps.log?.(`nudge home_assistant test ${outcome}: ${errorOf(result)}`);
  return { ok: false, error: outcome === 'failed' ? 'unreachable' : outcome };
}

/**
 * POST /api/nudges/channel/devices: the phones Home Assistant can notify.
 * → { services: [name] } | { error: 'not_set' | 'unreachable' | 'refused' | 'no_service' }
 */
export async function listDevices(db, deps) {
  const ch = channelOf(db, deps);
  if (!ch.configured) return { error: 'not_set' };
  const result = await send(deps.fetch, devicesRequest(ch.ha.url, ch.token));
  const outcome = outcomeOf(result);
  if (outcome === 'ok') return { services: devicesOf(result.body) };
  deps.log?.(`nudge home_assistant devices ${outcome}: ${errorOf(result)}`);
  return { error: outcome === 'failed' ? 'unreachable' : outcome };
}
