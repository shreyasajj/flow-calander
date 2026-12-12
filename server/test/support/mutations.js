// Named breaks of the planner and the answers read from it, each with the property tests that must
// catch it. Run one at a time with `node test/support/mutate.mjs <name>` (never in the suites): it
// applies the edits, runs the named property file in one process, requires every listed test to be
// reported `not ok`, and writes the sources back.

/**
 * name → { file: the property file to run, edits: [[source file, exact text, replacement]], must: [test names] }
 * Each text must occur exactly once in its source.
 */
export const MUTATIONS = {
  // Replaces the plan's "a kept block is not cut to what is left" (end = b.end_ts), which no test
  // catches: in this corpus a kept block never runs past what its task has left (a report during a
  // block lowers what is left by exactly the minutes that passed), so the cut never binds.
  'a block in progress counts from its start, not from the last report': {
    file: 'plan-properties.test.js',
    edits: [['src/plan.js', 'const counts = Math.max(b.start_ts, countedFrom(task, now));', 'const counts = b.start_ts;']],
    must: ['work reported during a block is counted once', 'every plan is the plan it was before this phase'],
  },
  'a pin is judged like any block': {
    file: 'plan-properties.test.js',
    edits: [['src/plan.js', 'if (cls !== PINNED && (\n', 'if ((\n']],
    must: ['a pinned block stays where it is'],
  },
  'no freeze window': {
    file: 'plan-properties.test.js',
    edits: [['src/plan.js', 'export const FREEZE_MINUTES = 120;', 'export const FREEZE_MINUTES = 0;']],
    must: ['an unrelated new task moves nothing that starts in the next two hours', 'every plan is the plan it was before this phase'],
  },
  // Replaces the plan's "the two cut(free.…, windowsFrom, startFrom) lines removed": placement
  // starts no task before startFrom or now by itself, so without the cuts no plan changes (not
  // caught). Here the planner's own clock for new work runs a quarter hour behind.
  'new work may start a quarter hour in the past': {
    file: 'plan-properties.test.js',
    edits: [
      ['src/plan.js', '  const startFrom = ceilGrid(now);\n', '  const startFrom = ceilGrid(now) - 15 * 60 * 1000;\n'],
      ['src/plan.js', 'ceilGrid(task.earliest_start_ts ?? startFrom), ceilGrid(now + travel.before));', 'ceilGrid(task.earliest_start_ts ?? startFrom), ceilGrid(now - 15 * 60 * 1000 + travel.before));'],
    ],
    must: ['nothing starts in the past or off the grid'],
  },
  'a kept block no longer has to fit': {
    file: 'plan-properties.test.js',
    edits: [['src/plan.js', '        || !fits\n', '']],
    must: ['every rule holds on every variation'],
  },
  'placement ignores the earliest start': {
    file: 'plan-properties.test.js',
    edits: [['src/plan.js', 'const start = Math.max(startFrom, ceilGrid(task.earliest_start_ts ?? startFrom), ceilGrid(now + travel.before));', 'const start = Math.max(startFrom, ceilGrid(now + travel.before));']],
    must: ['nothing starts before a task\'s earliest start'],
  },
  'a kept position may cost a hard deadline': {
    file: 'plan-properties-shape.test.js',
    edits: [['src/plan.js', 'function keptCostsNothing(input, settled, makeId, rounds = roundsOf(input)) {\n', 'function keptCostsNothing(input, settled, makeId, rounds = roundsOf(input)) {\n  return settled;\n']],
    must: ['a kept position never costs a hard deadline still ahead that a plan from scratch would meet'],
  },
  'a reset also lets go of pins': {
    file: 'plan-properties.test.js',
    edits: [
      ['src/plan.js', '(rebuildDay.ahead || b.start_ts <= args.now) && !b.locked;', '(rebuildDay.ahead || b.start_ts <= args.now);'],
      ['src/plan.js', 'const inDay = (x) => rebuildDay && x.start_ts >= rebuildDay.from && x.start_ts < rebuildDay.to && !x.locked;', 'const inDay = (x) => rebuildDay && x.start_ts >= rebuildDay.from && x.start_ts < rebuildDay.to;'],
    ],
    must: ['reset: a reset moves no event and no pin'],
  },
  'the break after a long streak is fifteen minutes shorter': {
    file: 'plan-properties-shape.test.js',
    edits: [['src/plan-shape.js', '    recovery: shape.recovery.minutes * MIN,', '    recovery: (shape.recovery.minutes - 15) * MIN,']],
    must: ['a long streak is followed by a break'],
  },
  'an option is listed without its trial plan': {
    file: 'plan-properties.test.js',
    edits: [['src/plan-issues.js', '    return holds(after) && holds(after.replanned());', '    return Boolean(after) || holds(after);']],
    must: ['every option offered, once taken, removes the issue'],
  },
  'the latest start is fifteen minutes later': {
    file: 'plan-properties.test.js',
    edits: [['src/obligations.js', '      ...base, latest_start: latest, recommended_start: recommended,', '      ...base, latest_start: latest + 15 * 60 * 1000, recommended_start: recommended,']],
    must: ['answers: the time from the latest start to the deadline holds what is left'],
  },
  'a check ignores a hard date made shorter': {
    file: 'plan-properties.test.js',
    edits: [['src/today.js', '    if (after > shortIn(task, base.blocks, now)) late.push(', '    if (after > shortIn(task, base.blocks, now) && !isHard(task)) late.push(']],
    must: ['check: a check that says yes, taken as busy time, makes no deadline late that was not'],
  },
  'the event rung is skipped': {
    file: 'plan-properties.test.js',
    edits: [['src/next-action.js', '  if (event) return say(', '  if (event && false) return say(']],
    must: ['answers: in an event the answer is the event; on the way to one, the way; in a break, the break'],
  },
  // 6b Task 15: the planner holds a running session.
  'the session\'s block is cut to the estimate': {
    file: 'plan-properties.test.js',
    edits: [['src/plan.js', '      blocks.push({ ...block });\n', '      blocks.push({ ...block, end_ts: Math.max(block.start_ts + 60 * 1000, Math.min(block.end_ts, Math.max(block.start_ts, countedFrom(task, now)) + remaining.get(task.id))) });\n']],
    must: ['session: a running session\'s time is held: one block of its task covers now to until, whatever the task has left'],
  },
  'the lists are not cut for the session': {
    file: 'plan-properties.test.js',
    edits: [['src/plan.js', '      for (const list of [free.work, free.personal]) cut(list, block.start_ts, block.end_ts);\n      for (const list of [pads.work, pads.personal]) cutExact(list, block.start_ts, block.end_ts);\n', '']],
    must: ['session: nothing else is planned inside a running session'],
  },
  // 6b Task 19: another half hour.
  'an extension is granted on a no': {
    file: 'plan-properties.test.js',
    edits: [['src/today.js', 'return { verdict, stop: null, late, moved: moved.slice(0, MOVED_LISTED)', 'return { verdict: verdict === \'no\' ? \'yes_but\' : verdict, stop: null, late, moved: moved.slice(0, MOVED_LISTED)']],
    must: ['session: an extension granted without "anyway" makes no hard date late that was not'],
  },
  'the extension is judged as an event': {
    file: 'plan-properties.test.js',
    edits: [['src/today.js', 'const longer = (m) => judge(input, plan, base, { session: { ...session, until: session.until + m * MIN }, own });', 'const longer = (m) => judge(input, plan, base, { span: { from: session.until, to: session.until + m * MIN }, own });']],
    must: ['session: the session\'s own task is not called late by its own extension'],
  },
  // 6b Task 22: free time is never said inside a session.
  'free is said inside a session past its estimate': {
    file: 'plan-properties.test.js',
    edits: [['src/freedom.js', '  if (held) return { free: false,', '  if (held && false) return { free: false,']],
    must: ['session: free is never said while a session is held'],
  },
};
