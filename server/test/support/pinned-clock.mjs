// Loaded with --import into a server process a test starts (clock.js pinnedClock): its clock reads
// FLOW_TEST_NOW when the process starts and runs on from there at the real pace, so what the server
// plans and says does not depend on the date or the hour the test is run at.
const at = Number(process.env.FLOW_TEST_NOW);
if (Number.isFinite(at)) {
  const started = performance.now();
  const Real = Date;
  class Pinned extends Real {
    constructor(...args) {
      super(...(args.length ? args : [Pinned.now()]));
    }

    static now() {
      return at + Math.floor(performance.now() - started);
    }
  }
  globalThis.Date = Pinned;
}
