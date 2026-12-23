// Whom a calendar belongs to, and whether its owner is going (docs/superpowers/plans/
// 2026-12-12-phase-7.md, Phase 7b E1; D32). Pure: no database, no clock.
//
// The owner's address is found from exact sources only, never asked and never guessed. Not used, and
// why: "the address that appears as attendee most often" would, on a shared or delegated calendar,
// be somebody else's, and their declines would silence the owner's meetings. Unknown (null), nothing
// from that calendar is treated as declined: the failure is the behaviour before E1, never a meeting
// silently dropped.

/**
 * The events the owner is not going to, as SQL over `events` (8a E2, Decision 2): marked free, or
 * declined by the owner's own address. They are imported, drawn and never announced, and the planner
 * is not given them: they hold no time. Tentative, not answered, and a calendar with no known address
 * hold time as any event does.
 */
// IS, not =: an event with no answer (own_partstat NULL) is one the owner is going to, also under NOT.
export const NOT_GOING_SQL = "(transparent = 1 OR own_partstat IS 'DECLINED')";
/** Whether an event row (with `transparent`, `own_partstat`) is one the owner is not going to (NOT_GOING_SQL). */
export const notGoing = (row) => row.transparent === 1 || row.own_partstat === 'DECLINED';

/** What the owner may give as a calendar's own address: nobody. */
export const NONE = 'none';

const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** A calendar of Google's own (shared, public, imported), not a person's. */
const NOT_A_PERSON = /@([a-z0-9.-]+\.)?calendar\.google\.com$/;

/** `text` as a person's address in lower case, or null. */
function personal(text) {
  const address = typeof text === 'string' ? text.trim().toLowerCase() : '';
  return ADDRESS.test(address) && !NOT_A_PERSON.test(address) ? address : null;
}

/** The address in a Google link `…/calendar/ical/<address>/…`, percent-decoded, or null. */
function googleAddress(url) {
  const m = typeof url === 'string' ? url.match(/^https:\/\/(?:www\.)?(?:calendar\.)?google\.com\/calendar\/ical\/([^/]+)\//i) : null;
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

/**
 * The owner's address for a calendar source, in lower case, or null; the first of: the source's
 * `username` when it is an address (a CalDAV account is usually signed in to by its address); the
 * address in a Google link `…/calendar/ical/<address>/…`; the feed's X-WR-CALNAME when it is an
 * address. The owner's own answer (`own_address_given`: an address, or NONE for nobody) comes before
 * all of them (review M9: a partner's feed is named for the partner). A calendar of Google's own (`…@group.calendar.google.com`, `…@import.calendar.google.com`)
 * is nobody's.
 */
export function ownAddressOf(source, { calname = null } = {}) {
  if (source.own_address_given === NONE) return null;
  if (source.own_address_given) return source.own_address_given;
  return personal(source.username) ?? personal(googleAddress(source.url)) ?? personal(calname);
}

/**
 * The owner's answer to "whose calendar is it" for `PATCH /api/sources/:id` (review M9): null (find
 * it from the source), NONE (nobody: nothing from it is treated as declined), or an address of at most
 * 254 characters, trimmed and in lower case. → { value } or { error }
 */
export function givenAddress(value) {
  if (value === null) return { value: null };
  const text = typeof value === 'string' ? value.trim().toLowerCase() : null;
  if (text === NONE) return { value: NONE };
  if (text === null || text.length > 254 || !ADDRESS.test(text)) return { error: 'The calendar\'s own address must be an email address, "none", or null' };
  return { value: text };
}

/**
 * What an occurrence says about the owner: { transparent: 1 | 0 (marked free), own_partstat: the
 * PARTSTAT of the attendee whose address is `own`, or null (no address, not an attendee, no answer) }.
 */
export function attendanceOf(occurrence, own) {
  const mine = own ? (occurrence.attendees ?? []).find((a) => a.address === own) : null;
  return { transparent: occurrence.transparent ? 1 : 0, own_partstat: mine?.partstat ?? null };
}
