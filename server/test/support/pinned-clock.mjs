// Loaded with --import into a server process a test starts (clock.js pinnedClock): its clock reads
// FLOW_TEST_NOW when the process starts and runs on from there at the real pace, so what the server
// plans and says does not depend on the date or the hour the test is run at. `Date()` called without
// `new` gives the pinned now as a string, as it gives the real one unpinned (review L11).
const at = Number(process.env.FLOW_TEST_NOW);
if (Number.isFinite(at)) {
  // FLOW_TEST_FROM: the origin of the test's own clock (clock.js runningFrom), on the timer both
  // processes read alike; without it, the clock starts when this process does.
  const elapsedOrigin = () => performance.timeOrigin + performance.now();
  const from = Number(process.env.FLOW_TEST_FROM);
  const started = Number.isFinite(from) ? from : elapsedOrigin();
  const Real = Date;
  const now = () => at + Math.floor(elapsedOrigin() - started);
  function Pinned(...args) {
    if (!new.target) return new Real(now()).toString();
    return Reflect.construct(Real, args.length ? args : [now()], new.target);
  }
  Object.setPrototypeOf(Pinned, Real);
  Pinned.prototype = Real.prototype;
  Pinned.now = now;
  globalThis.Date = Pinned;
}
