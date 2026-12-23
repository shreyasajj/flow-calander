// One task at a time (Phase 14, S3): the model is asked about one thought at a time, however many
// arrive together. A task offered while `max` are already waiting is not taken; its caller leaves it
// for the next pass of the queue. Pure.

/** Runs tasks one after another. A task offered while `max` are waiting is not taken: → false. */
export function oneAtATime(max) {
  let tail = Promise.resolve();
  let waiting = 0;
  return {
    /** → a promise of the task's own result (a task that throws rejects it), or false when not taken. */
    offer(fn) {
      if (waiting >= max) return false;
      waiting += 1;
      const run = tail.then(() => {
        waiting -= 1;
        return fn();
      });
      // The next waits for this one to end, however it ends.
      tail = run.catch(() => {});
      return run;
    },
    waiting: () => waiting,
  };
}
