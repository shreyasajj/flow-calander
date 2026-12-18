// A fixed clock for a server process a test starts on a data directory it built with a stored plan
// (the tests of an upgrade). Built and started at the real time, such a test depends on the hour and
// the weekday it is run at; pinned, it answers the same whenever it is run.
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const PRELOAD = pathToFileURL(path.resolve(import.meta.dirname, 'pinned-clock.mjs')).href;

/**
 * The instant a test pins a server to when nothing else is asked of the date: a Monday at 9:00 in
 * UTC (4 March 2030), inside the default working hours, with the whole week ahead.
 */
export const MONDAY_9 = Date.UTC(2030, 2, 4, 9);

/**
 * The environment that starts a server (startServer's env) with its clock at `at`, running on from there.
 * This process's NODE_OPTIONS (a heap cap) are kept, the preload added after them (review L11).
 */
export function pinnedClock(at) {
  return { FLOW_TEST_NOW: String(at), NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${PRELOAD}`].filter(Boolean).join(' ') };
}


/**
 * The test's own reading of a server started with pinnedClock(at) at about the same moment: `at` now,
 * running on at the real pace. A fixture's dates made from it fall on the same weekday and hour
 * whenever the test is run. → () => ms
 */
export function runningFrom(at) {
  const started = performance.now();
  return () => at + Math.floor(performance.now() - started);
}
