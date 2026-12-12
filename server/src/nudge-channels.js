// Where a nudge goes besides Flow's own list (docs/superpowers/plans/2026-12-12-phase-7.md, Task 10).
// In 7a the list is the only channel: the nudges table is what the page and the app read, so there is
// nothing to send and deliver returns at once. Its shape is here so 7b adds Home Assistant and a
// speaker without touching the tick. Takes db and now; never imports ./db.js.

/** The channels, in the order a nudge is offered to them. */
export const CHANNELS = ['in_app'];

/**
 * Send what is owed (delivery rows pending or due for another attempt), at most `limit`; withdraw what
 * was cleared. deps = { fetch, getSettings, getToken, log } → { sent, failed, withdrawn }
 */
export async function deliver(db, now, deps, _options = {}) {
  return { sent: 0, failed: 0, withdrawn: 0 };
}
