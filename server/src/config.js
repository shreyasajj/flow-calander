// Settings read from environment variables, as plain functions so they can be unit-tested.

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
