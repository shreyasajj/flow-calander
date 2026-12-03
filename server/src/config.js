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
