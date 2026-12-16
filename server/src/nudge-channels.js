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
import { notifyRequest, clearRequest, testRequest, devicesRequest, devicesOf, speakRequest, send, outcomeOf, errorOf, tagOf, TEST_TAG, TEST_ACTION } from './ha-adapter.js';

const MIN = 60 * 1000;

/** The channels, in the order a nudge is offered to them: Flow's list always; outside it, at most one phone-class channel. */
export const CHANNELS = ['in_app', 'home_assistant'];
/** Where the long-lived token is kept: a settings row of its own, never the `app` row, never returned. */
const TOKEN_KEY = 'nudge_channel_token';
/** What a token may be: printable characters with no space (it goes into a header), at most this long. */
const TOKEN = /^[\x21-\x7e]{1,4096}$/;
/** The channel's state (kv): { state: 'untested' | 'ok' | 'refused', since, last_ok_at, last_error, failing_since, told_failing, told_refused }. */
const STATE_KEY = 'nudges_ha';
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
  return { state: 'untested', since: null, last_ok_at: null, last_error: null, failing_since: null, told_failing: null, told_refused: false, ...JSON.parse(getKv(db, STATE_KEY) ?? '{}') };
}
/** Write the state; only what changed is written (a pass that changes nothing writes nothing). */
export function saveState(db, state) {
  const text = JSON.stringify(state);
  if (getKv(db, STATE_KEY) !== text) setKv(db, STATE_KEY, text);
}

/**
 * The address, the service or the token was saved: a refused channel is untested again, and what it
 * refused and still stands is owed again. Writes nothing when the channel was not refused.
 */
export function channelChanged(db, now) {
  const st = stateOf(db);
  if (st.state !== 'refused') return;
  saveState(db, { ...st, state: 'untested', since: now, last_error: null, told_refused: false });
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
 * service forgets the relay (the buttons were seen on another phone). Any other change of the address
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
  if (before.url !== after.url || before.service !== after.service) channelChanged(db, now);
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
  return { ha, speaker: notify.speaker, token, record, configured, ready, on, active: on && ready && record.state !== 'refused' };
}

/** The state said: off, untested, ok, failing (not reached for FAILING_AFTER_MS), refused. */
function stateWord(ch, now) {
  if (!ch.ha.enabled) return 'off';
  if (ch.record.state === 'refused') return 'refused';
  return ch.record.failing_since != null && now - ch.record.failing_since >= FAILING_AFTER_MS ? 'failing' : ch.record.state;
}

/** GET /api/status `nudges.channels`. → { home_assistant: { enabled, state, since, last_ok_at, last_error } } */
export function channelStatus(db, now, deps) {
  const ch = channelOf(db, deps);
  return { home_assistant: { enabled: ch.ha.enabled, state: stateWord(ch, now), since: ch.record.since, last_ok_at: ch.record.last_ok_at, last_error: ch.record.last_error } };
}

/**
 * GET /api/nudges/channel: one read for the Settings fold, no secret in it.
 * → { home_assistant: { enabled, url, service, titles, token_set, state, since, last_ok_at, last_error, relay_ok_at }, speaker: { enabled, entity, tts },
 *     phones: { reporting (phones known to report), armed (alarms they hold for what waits) } }
 */
export function channelView(db, now, deps) {
  const ch = channelOf(db, deps);
  const { enabled, url, service, titles } = ch.ha;
  const relay = getKv(db, RELAY_KEY);
  return {
    home_assistant: {
      enabled, url, service, titles, token_set: ch.token !== null, ...channelStatus(db, now, deps).home_assistant, relay_ok_at: relay === undefined ? null : Number(relay),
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

/** How long an attempt may stay `sending` before it is taken to have failed (a restart, a crash): past the request's own timeout. */
export const STALE_SENDING_MS = 10 * 1000;
/** After a failed attempt, the next one: 30 seconds, 2 minutes, then every 5 minutes. */
export const BACKOFF_MS = [30 * 1000, 2 * MIN, 5 * MIN];
/** A clear is asked for at most this many times. */
export const CLEAR_TRIES = 3;
/** The test notification's clear is owed (kv, its attempts so far) once its button was pressed. */
const TEST_CLEAR_KEY = 'nudges_test_clear';
export const REFUSED_MESSAGE = 'Home Assistant refused Flow\'s token. Nothing reaches your phone through it until a new one is entered.';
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
  return !context.night && !context.quiet && !context.time_off;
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

/** What a request to Home Assistant came to, recorded in the channel's state. */
function recordOutcome(db, now, result, { quietly = false } = {}) {
  const st = stateOf(db);
  const outcome = outcomeOf(result);
  if (outcome === 'ok') {
    saveState(db, { ...st, state: 'ok', since: st.state === 'ok' ? st.since : now, last_ok_at: now, last_error: null, failing_since: null, told_failing: null });
  } else if (outcome === 'failed') {
    saveState(db, { ...st, last_error: errorOf(result), failing_since: st.failing_since ?? now });
  } else {
    saveState(db, { ...st, state: 'refused', since: st.state === 'refused' ? st.since : now, last_error: errorOf(result), told_refused: st.told_refused || quietly });
  }
  return outcome;
}

/** The open deliveries of the channel, with their nudge: one indexed read. */
const OPEN_ROWS = `SELECT d.nudge_id, d.status AS delivery, d.attempts, d.next_attempt_at, d.error, n.* FROM nudge_deliveries d JOIN nudges n ON n.id = d.nudge_id
  WHERE d.channel = 'home_assistant' AND (d.status IN ('pending', 'sending', 'failed', 'refused', 'sent') OR (d.status = 'withdrawn' AND d.withdrawn_at IS NULL))`;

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
  if (!rows.length && !speak.length && testClear === undefined && !(st.failing_since != null && st.told_failing !== st.failing_since)) return out;
  const ch = channelOf(db, deps);
  const set = (id, fields) => db.prepare(`UPDATE nudge_deliveries SET ${Object.keys(fields).map((k) => `${k} = @${k}`).join(', ')} WHERE nudge_id = @id AND channel = 'home_assistant'`).run({ ...fields, id });
  // A request may be made only to an address with a token, and a message only while the channel is on.
  const reachable = ch.ready && ch.record.state !== 'refused';
  const sending = ch.on && ch.ready;

  // (1) Settle, without a request.
  const clears = [];
  const sends = [];
  db.transaction(() => {
    for (const r of rows) {
      const live = stands(r, now);
      const stale = r.delivery === 'sending' && now - r.next_attempt_at >= STALE_SENDING_MS;
      if (r.delivery === 'withdrawn') clears.push({ ...r, tries: Number(r.error?.slice('clear:'.length)) || 0 });
      else if (r.delivery === 'sent' || stale) {
        // It reached Home Assistant, or may have: a clear is owed once it no longer stands; one in doubt that stands is tried again, same tag.
        if (!live) {
          set(r.id, { status: 'withdrawn', withdrawn_at: null, error: 'clear:0' });
          clears.push({ ...r, tries: 0 });
        } else if (stale) {
          set(r.id, { status: 'failed', next_attempt_at: now });
          sends.push(r);
        }
      } else if (r.delivery === 'sending') continue;
      else if (!live || !sending || (r.delivery === 'failed' && r.next_attempt_at >= r.expires_at)) set(r.id, { status: 'cancelled', next_attempt_at: null });
      else if (ch.record.state === 'refused') {
        if (r.delivery !== 'refused') set(r.id, { status: 'refused', next_attempt_at: null });
      } else if (r.delivery === 'refused') {
        set(r.id, { status: 'pending', next_attempt_at: null });
        sends.push(r);
      } else if (r.delivery === 'pending' || r.next_attempt_at <= now) sends.push(r);
    }
  })();
  let left = limit;
  const request = async (req) => {
    left -= 1;
    return send(deps.fetch, req);
  };
  const log = (outcome, result) => deps.log?.(`nudge home_assistant ${outcome}: ${errorOf(result)}`);

  // (2) Clears: each marked before its request; three tries, then given up.
  for (const r of clears) {
    if (!reachable) {
      set(r.id, { withdrawn_at: now, error: ch.ready ? 'refused' : 'not_set' });
      out.withdrawn += 1;
      continue;
    }
    if (left <= 0) break;
    const tries = r.tries + 1;
    set(r.id, { error: `clear:${tries}` });
    const result = await request(clearRequest(ch.ha, ch.token, tagOf(r.id)));
    const outcome = recordOutcome(db, now, result);
    if (outcome === 'ok' || tries >= CLEAR_TRIES) {
      set(r.id, { withdrawn_at: now, error: outcome === 'ok' ? null : 'clear_failed' });
      out.withdrawn += 1;
    }
    if (outcome !== 'ok') log(outcome, result);
  }
  // The test notification is taken away once its button was pressed.
  if (testClear !== undefined && left > 0) {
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
    if (left <= 0) break;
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
    if (!again || !stands(again, now) || !sending || ch.record.state === 'refused' || !['pending', 'failed'].includes(again.delivery)) continue;
    db.transaction(() => set(r.id, { status: 'sending', attempts: again.attempts + 1, next_attempt_at: now, error: null }))();
    const words = wordsAt(db, again, now);
    const result = await request(notifyRequest(ch.ha, ch.token, { id: again.id, expires_at: again.expires_at, actions: actionsOf(again.kind) }, words, { now, buttons }));
    const outcome = recordOutcome(db, now, result);
    if (outcome === 'ok') {
      set(r.id, { status: 'sent', sent_at: now, next_attempt_at: null });
      out.sent += 1;
      continue;
    }
    log(outcome, result);
    if (outcome === 'failed') {
      const next = now + BACKOFF_MS[Math.min(again.attempts, BACKOFF_MS.length - 1)];
      set(r.id, next >= again.expires_at ? { status: 'cancelled', next_attempt_at: null, error: errorOf(result) } : { status: 'failed', next_attempt_at: next, error: errorOf(result) });
      out.failed += 1;
      // Home Assistant did not answer: the rest wait for the next tick rather than each waiting out a timeout.
      break;
    }
    set(r.id, { status: 'refused', next_attempt_at: null, error: errorOf(result) });
    db.prepare("UPDATE nudge_deliveries SET status = 'refused', next_attempt_at = NULL WHERE channel = 'home_assistant' AND status IN ('pending', 'failed')").run();
    break;
  }
  tell(db, now, deps);
  return out;
}

/** The two messages of the channel, each said once: refused (once per refusal), not reached for 15 minutes (once per outage). */
function tell(db, now, deps) {
  const st = stateOf(db);
  let told = null;
  if (st.state === 'refused' && !st.told_refused) {
    told = { ...st, told_refused: true };
    deps.notify?.(REFUSED_MESSAGE, 'warning');
  } else if (st.state !== 'refused' && st.failing_since != null && now - st.failing_since >= FAILING_AFTER_MS && st.told_failing !== st.failing_since) {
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
