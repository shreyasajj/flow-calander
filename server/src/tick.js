// The server tick: a short list of jobs run in order every few seconds, so the plan follows the
// clock (a block ending, a new day, a replan that failed) and calendars stay in sync with no client
// connected. A pass that finds nothing to do only reads.

/**
 * Run `jobs` ([{ name, run(now): Promise<void> | void }]) in order now and every `intervalMs`. One
 * pass at a time: a tick that arrives while a pass is running is skipped. A job that throws is
 * logged as `tick <name> failed: <error name>` and the rest still run.
 * → { stop(), pass(): Promise<void> }   (pass runs one round; tests call it)
 */
export function startTick(jobs, { intervalMs, now = Date.now, log = console.warn }) {
  let running = false;
  const pass = async () => {
    if (running) return;
    running = true;
    try {
      for (const job of jobs) {
        try {
          await job.run(now());
        } catch (e) {
          log(`tick ${job.name} failed: ${e.name}`);
        }
      }
    } finally {
      running = false;
    }
  };
  pass();
  const timer = setInterval(pass, intervalMs);
  return { stop: () => clearInterval(timer), pass };
}

/**
 * `run(now)` on the first call and then only once `intervalMs` has passed since the last run, for
 * a job slower than the tick (calendar sync). A run that fails still counts, so a server that is
 * down is not asked again on every tick.
 */
export function every(intervalMs, run) {
  let last = null;
  return async (now) => {
    if (last !== null && now - last < intervalMs) return;
    last = now;
    await run(now);
  };
}
