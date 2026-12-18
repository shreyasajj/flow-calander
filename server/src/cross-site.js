// A write from another website (Phase 14, S2). A browser sends three kinds of body to another site
// without asking it first (a form, a multipart form, plain text) and adds an `Origin` header to it; a
// write that is all three of those is refused before anything reads it. Flow's own page always sends
// JSON, the voice upload an audio type, and tools and Home Assistant send no Origin. It never compares
// the origin with the host, so a reverse proxy that rewrites either cannot lock the owner out; any
// other cross-site request needs a preflight, which the CORS code refuses. Pure.

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SIMPLE = new Set(['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain']);

/** Whether a browser could have sent this write from another site without asking first. */
export function simpleCrossSite(method, headers) {
  if (READS.has(String(method).toUpperCase())) return false;
  if (headers.origin === undefined) return false;
  const type = headers['content-type'];
  if (type === undefined || type === '') return true;
  return SIMPLE.has(String(type).split(';')[0].trim().toLowerCase());
}

/** The middleware: 403 `cross_site` for such a write, before any body is read. */
export const refuseCrossSite = (req, res, next) => {
  if (simpleCrossSite(req.method, req.headers)) return res.status(403).json({ error: 'Invalid request origin', code: 'cross_site' });
  next();
};
