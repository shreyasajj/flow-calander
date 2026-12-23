// Settings read from environment variables, as plain functions so they can be unit-tested.
import path from 'node:path';

/** TRUST_PROXY → Express's "trust proxy" setting: a hop count, true, or a named range/list. */
export function trustProxySetting(value) {
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  return value === 'true' ? true : value;
}

/** Where the HTTP server listens: PORT (default 3000; 0 = any free port) and HOST (default all interfaces). */
export function listenOptions(env) {
  return { port: Number(env.PORT ?? 3000), host: env.HOST || undefined };
}

/** Where flow.db lives: DATA_DIR, or ./data under the directory the server was started from. */
export function dataDir(env, cwd) {
  return env.DATA_DIR || path.join(cwd, 'data');
}

/** Is `tz` an IANA time zone this runtime knows, like "Europe/London"? */
export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** A positive number of milliseconds from `value`, or `fallback` when unset or unusable. */
const positiveMs = (value, fallback) => {
  const n = Number(value);
  return value && Number.isFinite(n) && n > 0 ? n : fallback;
};

/**
 * Capture timings: CAPTURE_TICK_MS (background retry loop, default 30000), CAPTURE_RETRY_BASE_MS
 * (first retry delay, default 60000), CAPTURE_LLM_TIMEOUT_MS (one model call, default 120000). An
 * unusable value falls back to the default: a timeout of NaN would mean no timeout at all.
 */
export function captureOptions(env) {
  return {
    tickMs: positiveMs(env.CAPTURE_TICK_MS, 30000),
    retryBaseMs: positiveMs(env.CAPTURE_RETRY_BASE_MS, 60000),
    timeoutMs: positiveMs(env.CAPTURE_LLM_TIMEOUT_MS, 120000),
  };
}

/**
 * The dialog's model call (ai.js): ASSIST_LLM_TIMEOUT_MS (default 60000). Past it the call is given up
 * and answered as a model that cannot be reached; an unusable value falls back to the default.
 */
export function assistOptions(env) {
  return { timeoutMs: positiveMs(env.ASSIST_LLM_TIMEOUT_MS, 60000) };
}

/** The server tick: TICK_MS (default 30000; an unusable value falls back). Calendars sync every 15 minutes. */
export function tickOptions(env) {
  return { tickMs: positiveMs(env.TICK_MS, 30000), syncEveryMs: 15 * 60 * 1000 };
}
