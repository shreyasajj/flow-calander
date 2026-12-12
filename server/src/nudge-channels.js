// Where a nudge goes besides Flow's own list (docs/superpowers/plans/2026-12-12-phase-7.md, "Phase 7b
// addendum", B and Task 16): Home Assistant's companion app, set up by the owner (an address, a phone's
// notify service and a long-lived token), and nothing until then. This module knows outcomes (ok,
// refused, failed), never Home Assistant itself: every path and field is in ha-adapter.js. Quiet, holds
// and the budget are decided by the pass (nudges.js decide); a channel is given what was said with a
// sound and never decides again. Takes db and now (and deps with fetch); never imports ./db.js.
import { getKv, setKv } from './plan-store.js';
import { levelOf } from './autonomy.js';
import { DEFAULT_NOTIFY } from './settings.js';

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

/**
 * Send what is owed, at most `limit` requests; clear what no longer stands. Filled in by Task 16.
 * deps = { fetch, getSettings, log, notify, emit } → { sent, failed, withdrawn }
 */
export async function deliver(db, now, deps, _options = {}) {
  return { sent: 0, failed: 0, withdrawn: 0 };
}
