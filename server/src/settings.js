// The settings Flow knows: what PUT /api/settings accepts, and how a stored settings row is read.
// Pure: no database, no clock.
import { check, v } from './validate.js';
import { isValidTimeZone } from './config.js';

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

const day = (enabled, start, end) => ({ enabled, start, end });
const week = (weekday, weekend) => Object.fromEntries(WEEKDAYS.map((d) => [d, d === 'sat' || d === 'sun' ? weekend() : weekday()]));
export const DEFAULT_WORK_HOURS = week(() => day(true, '09:00', '17:00'), () => day(false, '10:00', '14:00'));
export const DEFAULT_PERSONAL_HOURS = week(() => day(true, '17:30', '21:30'), () => day(true, '09:00', '19:00'));

const TIME = /^(\d{1,2}):(\d{2})$/;
/** Minutes of a clock time `H:MM` or `HH:MM` up to `maxHour`:59, or null. */
function clockMinutes(hm, maxHour) {
  const match = typeof hm === 'string' ? TIME.exec(hm) : null;
  if (!match) return null;
  const [h, m] = [Number(match[1]), Number(match[2])];
  return h <= maxHour && m <= 59 ? h * 60 + m : null;
}
/** 'HH:MM', 00:00–23:59 → minutes after midnight, or null. */
export const minutesOf = (hm) => clockMinutes(hm, 23);
/**
 * The end of an hours day: a time of day, or the old form past midnight up to 47:59 (`26:00` is
 * 02:00 the next morning), which the planner has always read and an older client may send back.
 */
export const endMinutesOf = (hm) => clockMinutes(hm, 47);

/**
 * The window an hours day gives, in minutes from that day's midnight: none when it is switched off
 * or its end is not after its start; with `overnight`, an end at or before the start is the next day.
 * → { start, end } | null
 */
export function dayWindow(hours) {
  if (!hours.enabled) return null;
  const start = minutesOf(hours.start);
  let end = endMinutesOf(hours.end);
  if (hours.overnight && end <= start) end += 24 * 60;
  return end > start ? { start, end } : null;
}

const time = (value, path) => (minutesOf(value) === null ? { fields: { [path]: 'invalid' } } : { value });
const endTime = (value, path) => (endMinutesOf(value) === null ? { fields: { [path]: 'invalid' } } : { value });
const hoursDay = v.object({ enabled: v.boolean, start: time, end: endTime, overnight: v.optional(v.boolean) });
const hoursWeek = v.object(Object.fromEntries(WEEKDAYS.map((d) => [d, hoursDay])), { partial: true });

/** 1–60 days; a number or a numeric string is clamped, null keeps the stored value. */
const horizon = (value, path) => {
  if (value === null) return { value: undefined };
  const n = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  if (value === '' || !Number.isFinite(n)) return { fields: { [path]: 'invalid' } };
  return { value: Math.min(60, Math.max(1, n)) };
};
/** A horizon sent: whole days only (a stored one that is not, the planner always read, is kept by readSettings). */
const wholeHorizon = (value, path) => {
  const read = horizon(value, path);
  return read.value === undefined || Number.isInteger(read.value) ? read : { fields: { [path]: 'invalid' } };
};
const zone = (value, path) => (isValidTimeZone(value) ? { value } : { fields: { [path]: 'unknown zone' } });
// Kept from before validation: any value switches it, by its truth.
const coerced = (value) => ({ value: Boolean(value) });
// Only a real boolean switches it: Boolean("false") would be true. Anything else is ignored.
const onlyBoolean = (value) => ({ value: typeof value === 'boolean' ? value : undefined });
const URL_MAX = 2000;
const NAME_MAX = 200;

/**
 * Where Flow may reach the owner when it is closed (Phase 7b, Task 15): Home Assistant's address, the
 * notify service of the phone (the part after "notify."), whether titles are shown, the switch; and a
 * speaker. Both off until the owner turns them on; the token is not a setting (nudge-channels.js).
 */
export const DEFAULT_NOTIFY = Object.freeze({
  homeAssistant: Object.freeze({ enabled: false, url: '', service: '', titles: true }),
  speaker: Object.freeze({ enabled: false, entity: '', tts: '' }),
});
const SERVICE = /^[a-z0-9_]{1,100}$/;
const ENTITY = /^[a-z_]{1,100}\.[a-z0-9_]{1,155}$/;
/**
 * Home Assistant's address as it was accepted up to 7b (and may be stored): whatever `new URL` parses
 * with http or https, at most 2000 characters, no user or password in it, no query or fragment. → the
 * parsed URL, or null
 */
function parsedAddress(value) {
  if (typeof value !== 'string' || value.length > URL_MAX) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash && !value.includes('#') && !value.includes('?') ? url : null;
}

/**
 * Home Assistant's address as it is given now: '' (none), or an address in the form it is used (8a
 * E5): with trailing slashes removed it is the parsed origin and path, so nothing a parser would repair
 * (spaces, tabs, line breaks, a backslash, `http:host`, a scheme or host in capitals, a default port,
 * dots in the path) is accepted. Flow adds the path.
 */
export function isAddress(value) {
  if (value === '') return true;
  const url = parsedAddress(value);
  const bare = (text) => text.replace(/\/+$/, '');
  return url !== null && bare(value) === bare(url.origin + url.pathname);
}

/** An address already stored is read as it was accepted when it was saved: never judged again (8a E5). */
const isStoredAddress = (value) => value === '' || parsedAddress(value) !== null;

const matching = (re) => (value) => value === '' || (typeof value === 'string' && re.test(value));
const NOTIFY_FIELDS = {
  homeAssistant: { enabled: (x) => typeof x === 'boolean', url: isAddress, service: matching(SERVICE), titles: (x) => typeof x === 'boolean' },
  speaker: { enabled: (x) => typeof x === 'boolean', entity: matching(ENTITY), tts: matching(ENTITY) },
};
const field = (ok) => (value, path) => (ok(value) ? { value } : { fields: { [path]: 'invalid' } });
const notifyShape = v.object(Object.fromEntries(Object.entries(NOTIFY_FIELDS).map(([part, fields]) => [part,
  v.object(Object.fromEntries(Object.entries(fields).map(([k, ok]) => [k, field(ok)])), { partial: true })])), { partial: true });

const SETTINGS = v.object({
  timeZone: zone,
  autoTimeZone: coerced,
  horizonDays: wholeHorizon,
  workHours: hoursWeek,
  personalHours: hoursWeek,
  ollama: v.object({ url: v.string({ max: URL_MAX }), model: v.string({ max: NAME_MAX }) }, { partial: true }),
  whisper: v.object({
    url: v.string({ max: URL_MAX }), model: v.string({ max: NAME_MAX }), ttsModel: v.string({ max: NAME_MAX }), ttsVoice: v.string({ max: NAME_MAX }),
  }, { partial: true }),
  capture: v.object({ autoCreateTasks: onlyBoolean }, { partial: true }),
  notify: notifyShape,
}, { partial: true });

/**
 * A PUT /api/settings body → { value } with only the keys sent (hours per weekday sent, services
 * per field sent), or { error, fields } naming every mistake. No body changes nothing. `stored`, the
 * settings saved now: Home Assistant's address sent exactly as stored is not judged again (8a E5), so
 * an address saved before the rule tightened never stops a save of another field.
 */
export function validateSettings(body, stored) {
  const url = body?.notify?.homeAssistant?.url;
  const kept = url !== undefined && url === stored?.notify?.homeAssistant?.url;
  const result = check(kept ? { ...body, notify: { ...body.notify, homeAssistant: { ...body.notify.homeAssistant, url: '' } } } : body ?? {}, SETTINGS);
  if (kept && result.value) result.value.notify.homeAssistant.url = url;
  if (!result.fields) return result;
  const [path, message] = Object.entries(result.fields)[0];
  if (path === '') return { error: 'The settings must be an object', fields: result.fields };
  if (message === 'unknown') return { error: `Unknown setting: ${path}`, fields: result.fields };
  if (message === 'unknown zone') return { error: `Unknown time zone: ${body.timeZone}`, fields: result.fields };
  return { error: `Invalid setting: ${path}`, fields: result.fields };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * A stored hours day as the planner reads it, or null when it cannot be read. A truthy switch was
 * on for the planner and stays on; `overnight` is kept only as a boolean.
 */
function readDay(stored) {
  if (!isObject(stored) || minutesOf(stored.start) === null || endMinutesOf(stored.end) === null
    || (stored.overnight !== undefined && typeof stored.overnight !== 'boolean')) return null;
  const out = day(Boolean(stored.enabled), stored.start, stored.end);
  if (stored.overnight !== undefined) out.overnight = stored.overnight;
  return { value: out, exact: typeof stored.enabled === 'boolean' };
}

/**
 * The stored settings (the parsed `app` row, or undefined) over `defaults`, with known keys only:
 * hours merged per weekday, services per field. A value that cannot be read (one the checks above
 * would refuse, which an earlier version may have stored) is served as a safe default instead and
 * its path listed: an hours day as switched off with the default times (it gave the planner no
 * time, or stopped every plan); a time zone as UTC (what the server ran in when it could not read
 * the name); anything else as its default. Values the planner has always read, odd or not (an end
 * before the start, "26:00", "9:00", a horizon as text), are kept.
 * → { value, repaired: paths in a fixed order }
 */
export function readSettings(stored, defaults) {
  const value = structuredClone(defaults);
  const repaired = [];
  if (stored === undefined) return { value, repaired };
  if (!isObject(stored)) return { value, repaired: [''] };
  const has = (key) => Object.hasOwn(stored, key);

  if (has('timeZone')) {
    value.timeZone = isValidTimeZone(stored.timeZone) ? stored.timeZone : 'UTC';
    if (!isValidTimeZone(stored.timeZone)) repaired.push('timeZone');
  }
  if (has('autoTimeZone')) value.autoTimeZone = Boolean(stored.autoTimeZone);
  if (has('horizonDays')) {
    const read = stored.horizonDays === null ? { fields: {} } : horizon(stored.horizonDays, 'horizonDays');
    if (read.fields) repaired.push('horizonDays');
    else value.horizonDays = read.value;
  }
  for (const area of ['workHours', 'personalHours']) {
    if (!has(area) || stored[area] === null) continue;
    if (!isObject(stored[area])) {
      repaired.push(area);
      continue;
    }
    for (const d of WEEKDAYS.filter((w) => Object.hasOwn(stored[area], w))) {
      const read = readDay(stored[area][d]);
      if (!read?.exact) repaired.push(`${area}.${d}`);
      value[area][d] = read ? read.value : day(false, defaults[area][d].start, defaults[area][d].end);
    }
  }
  const fields = { ollama: { url: URL_MAX, model: NAME_MAX }, whisper: { url: URL_MAX, model: NAME_MAX, ttsModel: NAME_MAX, ttsVoice: NAME_MAX } };
  for (const [service, caps] of Object.entries(fields)) {
    if (!has(service) || stored[service] === null) continue;
    if (!isObject(stored[service])) {
      repaired.push(service);
      continue;
    }
    for (const [key, max] of Object.entries(caps).filter(([k]) => Object.hasOwn(stored[service], k))) {
      const s = stored[service][key];
      if (typeof s === 'string' && s.length <= max) value[service][key] = s;
      else repaired.push(`${service}.${key}`);
    }
  }
  if (has('capture') && stored.capture !== null) {
    if (!isObject(stored.capture)) repaired.push('capture');
    else if (Object.hasOwn(stored.capture, 'autoCreateTasks')) {
      if (typeof stored.capture.autoCreateTasks === 'boolean') value.capture.autoCreateTasks = stored.capture.autoCreateTasks;
      else repaired.push('capture.autoCreateTasks');
    }
  }
  if (has('notify') && stored.notify !== null) readNotify(stored.notify, value, repaired);
  return { value, repaired };
}

/**
 * The stored notify over its defaults, field by field; a field that cannot be read is its default
 * (off, none) and named. A switch left on over an address or a service that is not there is served
 * as off: the channel is never on over nothing.
 */
function readNotify(stored, value, repaired) {
  value.notify ??= structuredClone(DEFAULT_NOTIFY);
  if (!isObject(stored)) {
    repaired.push('notify');
    return;
  }
  for (const [part, fields] of Object.entries(NOTIFY_FIELDS)) {
    if (!Object.hasOwn(stored, part) || stored[part] === null) continue;
    if (!isObject(stored[part])) {
      repaired.push(`notify.${part}`);
      continue;
    }
    for (const [key, ok] of Object.entries(fields).filter(([k]) => Object.hasOwn(stored[part], k))) {
      const readable = part === 'homeAssistant' && key === 'url' ? isStoredAddress : ok;
      if (readable(stored[part][key])) value.notify[part][key] = stored[part][key];
      else repaired.push(`notify.${part}.${key}`);
    }
  }
  const ha = value.notify.homeAssistant;
  if (ha.enabled && !(ha.url && ha.service)) {
    ha.enabled = false;
    repaired.push('notify.homeAssistant.enabled');
  }
  if (value.notify.speaker.enabled && !speakerReady(value.notify.speaker)) {
    value.notify.speaker.enabled = false;
    repaired.push('notify.speaker.enabled');
  }
}

/**
 * A switch that would be on over nothing: Home Assistant without an address, a service or a token
 * (`tokenSet`), a speaker without an entity it can be said to. → null, or the fields refused ('not_ready')
 */
export function notifyNotReady(notify, tokenSet) {
  const fields = {};
  const ha = notify.homeAssistant;
  if (ha.enabled && !(ha.url && ha.service && tokenSet)) fields['notify.homeAssistant.enabled'] = 'not_ready';
  if (notify.speaker.enabled && !speakerReady(notify.speaker)) fields['notify.speaker.enabled'] = 'not_ready';
  return Object.keys(fields).length ? fields : null;
}

/** A speaker can be said to: a voice satellite, or a media player with a text-to-speech entity. */
export const speakerReady = ({ entity, tts }) => Boolean(entity) && (entity.startsWith('assist_satellite.') || Boolean(tts));
