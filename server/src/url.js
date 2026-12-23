/**
 * "https://x.example///" → "https://x.example". A loop, not /\/+$/: that regex
 * backtracks polynomially on long runs of slashes in user-supplied URLs.
 */
export function trimTrailingSlashes(value) {
  const s = String(value ?? '');
  let end = s.length;
  while (end > 0 && s[end - 1] === '/') end--;
  return s.slice(0, end);
}

/** The four numbers of a dotted IPv4 address, or null. */
const ipv4 = (host) => {
  const parts = host.split('.');
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255) ? parts.map(Number) : null;
};
/** Host names that only resolve on the owner's own network. */
const LOCAL_SUFFIXES = ['.local', '.lan', '.home.arpa', '.internal'];

/**
 * Whether `url` names a place on the owner's own network: loopback, a private or link-local IPv4
 * range, an IPv6 loopback, unique-local or link-local address, a host with no dot, or one ending
 * .local, .lan, .home.arpa or .internal. Anything else, and anything that does not parse, is false.
 * Pure: no name is resolved. It words a line in Settings and gates nothing.
 */
export function isLocalAddress(url) {
  let host;
  try {
    host = new URL(String(url ?? '')).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!host) return false;
  if (host.startsWith('[')) {
    const v6 = host.slice(1, -1);
    return v6 === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(v6) || /^fe[89ab][0-9a-f]?:/.test(v6);
  }
  const v4 = ipv4(host);
  if (v4) {
    const [a, b] = v4;
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return !host.includes('.') || LOCAL_SUFFIXES.some((s) => host.endsWith(s));
}
