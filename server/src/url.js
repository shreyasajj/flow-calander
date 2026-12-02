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
