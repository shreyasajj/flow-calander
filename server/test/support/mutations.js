// Named breaks of the planner and the answers read from it, each with the property tests that must
// catch it. Run one at a time with `node test/support/mutate.mjs <name>` (never in the suites): it
// applies the edits, runs the named property file in one process, requires every listed test to be
// reported `not ok`, and writes the sources back.

/**
 * name → { file: the property file to run, edits: [[source file, exact text, replacement]], must: [test names] }
 * Each text must occur exactly once in its source.
 */
/**
 * The walk of Phase 9a, in two files since Phase 10 (E1): each file's one test judges every rule.
 * A mutation names the half whose seeds catch it (seeds 1 to 40, else 41 to 80).
 */
const WALK = 'the assistant, as a service (seeds 1 to 40 × 80 steps)';
const WALK_B = 'the assistant, as a service (seeds 41 to 80 × 80 steps)';
/** The two walks of Phase 10 (Task 9): each judges every rule inside one test. */
const UPKEEP_WALK = 'what is kept up at home and a tired day, as a service (seeds 1 to 20 × 80 steps)';
const ENERGY_CORPUS = 'a tired day over the corpus (seeds 1 to 300, both shapes, 16 moments)';
/** The walk and the corpus file of Phase 11 (Task 9): each judges every rule inside one test. */
const LEARNING_WALK = 'what is learned, as a service (seeds 1 to 16 × 80 steps)';
/** The walk and the corpus file of Phase 12a (Task 8), and the component test named by two mutations. */
const WALK_12A = 'where events are and the ways there, as a service (seeds 1 to 48 × 80 steps)';
const ROOM_12A = 'what a remembered way moves, over the plan corpus (seeds 1 to 300, both shapes)';
const PL12 = 'PL12: a clear of one place leaves its text only where events are; all with where events are leaves none, the switch is off and the next sync stores none; on again, it does';
const LEARNING_ROOM = 'what a learned margin moves, over the plan corpus (seeds 1 to 300, both shapes)';
/** The walk and the simulation of Phase 12b (B7, B6): each judges every rule inside one test. */
const SIGNALS_WALK = 'signals, as a service (seeds 1 to 24 × 80 steps)';
const SIGNALS_SIM = 'six simulated weeks: two devices start the day, a phone alone never does (W1 to W7)';
/** The corpus file of Phase 13 (L3): each judges every rule inside one test. */
const LAST_CALL_ROOM = 'a last call is told in time, over the plan corpus (every 1th seed, both shapes)';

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
    edits: [['src/plan.js', '      for (const list of [free.work, free.personal]) cut(list, from, to);\n      for (const list of [pads.work, pads.personal]) cutExact(list, from, to);\n', '']],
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
  // Phase 7 Task 7: what Flow says (nudge-properties.test.js).
  'a gentle nudge is said in a session': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', "const holding = (atStake(nudge) ? ['night'] : CONTEXTS)", "const holding = (atStake(nudge) ? ['night'] : nudge.level === 1 ? ['night', 'time_off', 'quiet'] : CONTEXTS)"]],
    must: ['N2 not while it cannot matter: nothing at night but a leave at level 2, nothing gentle (a gentle leave too) in a session, time off or quiet, level 0 never sounds'],
  },
  'every event is announced at level 2': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', '  if (eventTravel(input, e) > 0) return 2;', '  return 2;']],
    must: ['N2 the time to leave is worth saying: an event with a way there, after free time or while a session holds its time at level 2, after planned work at level 1; a pin at level 2 only with a way there, else 1; never for an event or a pin with no way there that starts inside an event or a quarter hour after one ends'],
  },
  'a gentle leave passes every context': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', "  if (nudge.kind === 'leave' && nudge.level >= 2) return null;", "  if (nudge.kind === 'leave') return null;"]],
    must: ['N2 not while it cannot matter: nothing at night but a leave at level 2, nothing gentle (a gentle leave too) in a session, time off or quiet, level 0 never sounds'],
  },
  'the budget has no gap between two about one subject': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', '    || about.some((x) => x.at > now - BUDGET.subjectGapMs);', '    || false;']],
    must: ['N1 the budget: six sounding in an hour, two gentle, eight gentle a day, two a day about one subject, three hours apart, one gentle a pass'],
  },
  'a said nudge is said again': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', "} else if (r.status === 'pending' || r.status === 'held') {", "} else if (r.status === 'pending' || r.status === 'held' || r.status === 'sent') {"]],
    must: ['N5 once: a key is made once and said once, and deciding again on the result changes nothing'],
  },
  'a nudge no longer wanted is never withdrawn': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', "      else out.withdraw.push({ id: r.id, why: 'gone' });", '      else void r;']],
    must: ['N8 obsolete means gone: a row no longer wanted is withdrawn or resolved in that pass, and a moved block is announced at its new time'],
  },
  '"Not now" is forgotten': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', '    if (!unsilenced(r) && silent > now) {', '    if (false) {']],
    must: ['N6 a dismissed nudge stays dismissed: no answered key said again, nothing gentle but a leave while silenced, nothing about a date let slip'],
  },
  // Phase 7a review: a fact that comes back speaks again.
  'a withdrawn row is never revived': {
    file: 'nudge-store.test.js',
    edits: [['src/nudges.js', "} else if (r.status === 'withdrawn' && REVIVES.has(r.why)", "} else if (false && REVIVES.has(r.why)"]],
    must: ['an event moved and moved back is said at its time', 'the undo of an event moved: its time to leave is said', 'a session on a task with a fixed date, stopped with work left: its last call is said'],
  },
  'a row said more than a day ago is not read': {
    file: 'nudge-store.test.js',
    edits: [['src/nudge-store.js', "AND (status IN ('pending', 'held', 'sent') OR sent_at >= ?", "AND (status IN ('pending', 'held') OR sent_at >= ?"]],
    must: ['a row said more than a day ago is cleared when its task is done, and expires at its time'],
  },
  'a last call waits for its task to be workable': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', '    if (HELD_UNWORKABLE.has(r.kind) && !doable.has(r.subject_id)) {', "    if ((HELD_UNWORKABLE.has(r.kind) || r.kind === 'last_call') && !doable.has(r.subject_id)) {"]],
    must: ['N3 a last call is said at its time: once due, it waits for nothing but the night'],
  },
  'a Not now silences a last call': {
    file: 'nudge-store.test.js',
    edits: [['src/nudges.js', '    if (!unsilenced(r) && silent > now) {', "    if (r.kind !== 'leave' && silent > now) {"]],
    must: ['Not now on an up-next, then a meeting moves the latest start an hour earlier: the last call is said'],
  },
  'a Not now silences the time to leave': {
    file: 'nudge-store.test.js',
    edits: [['src/nudges.js', '    if (!unsilenced(r) && silent > now) {', "    if (r.level < 3 && r.kind !== 'last_call' && silent > now) {"]],
    must: ['Not now on a task: the time to leave for its pinned block is still said; what it silences waits and is judged again'],
  },
  'a start is said with its last call': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', ' && !(call && o.recommended_start > call.due_at - START_GAP_MS)) {', ') {']],
    must: ['a start and a last call about one date are never said within a quarter hour (targeted)'],
  },
  // Phase 7 Task 8: the words.
  'an up-next says still': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudge-words.js', "body: `Your next block starts at ${sayTime(block.start_ts)}.`,", "body: `Your next block still starts at ${sayTime(block.start_ts)}.`,"]],
    must: ['N13 words: no listed word, no exclamation mark, nothing longer than its limit, in what is said or said back'],
  },
  'a last call says still': {
    file: 'nudge-words.test.js',
    edits: [['src/nudge-words.js', 'keeps a fixed date. After that it does not fit.`,', 'still keeps a fixed date. After that it does not fit.`,']],
    must: ['no sentence uses a word of the list, an exclamation mark, or more than its length'],
  },
  'a nudge names its task in its body': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudge-words.js', "body: 'Something with a date is best started now.',", 'body: `${capital(name)} is best started now.`,']],
    must: ['N12 safe text: no title or body holds the title of a task or event'],
  },
  // Phase 7 Task 9: the pass.
  'the switch is not read': {
    file: 'nudge-service-properties.test.js',
    edits: [['src/nudge-store.js', "  if (levelOf(db, deps, 'nudge.send') === 'confirm') {", '  if (levelOf(db, deps, \'nudge.send\') === \'never\') {']],
    must: ['what Flow says, as a service (45 seeds × 30 steps)'],
  },
  'a restart forgets what is due': {
    file: 'nudge-service-properties.test.js',
    edits: [['src/nudge-store.js', '  return somethingDue(db, now) || now - Number', '  return now - Number']],
    must: ['what Flow says, as a service (45 seeds × 30 steps)'],
  },
  // Phase 7 Task 10: the tick asks before it passes.
  'a pass is owed on every tick': {
    file: 'nudge-store.test.js',
    edits: [['src/nudge-store.js', '  return somethingDue(db, now) || now - Number', '  return true || now - Number']],
    must: ['a pass with nothing changed and nothing due writes nothing, and is not owed'],
  },
  // Phase 7b E1: what the owner is not going to.
  'a declined event is announced': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', '      if (e.title === TIME_OFF || unattended.has(e.id)) continue;', '      if (e.title === TIME_OFF) continue;']],
    must: ["N19 not going, not announced: no leave for an event marked free or declined, and removing such events changes no other leave's level"],
  },
  'a declined event still hides the next': {
    file: 'nudges.test.js',
    edits: [['src/nudges.js', "x.title !== TIME_OFF && !unattended.has(x.id) && x.start_ts < start", 'x.title !== TIME_OFF && x.start_ts < start']],
    must: ['no leave for a declined event; the meeting beside it is announced as if it were not there (N19)'],
  },
  // Phase 7b E2: a pin with no way there is gentle.
  'every pin is level 2': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', 'level: way ? 2 : 1, estimated: false', 'level: 2, estimated: false']],
    must: ['N21 level 2 is earned: each sounding level-2 delivery is a leave with a way there, after free time or in a session, or a pin with a way there, or a last call the planner has not confirmed (review E9) or whose now is not firm (review M4), and a day has at most one per event or pin start or date'],
  },
  // Phase 7b E6: the phone's prediction knows when a task cannot be worked on, and is what the pass says.
  'the prediction ignores whether the task can be worked on': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', 'const judged = workable && HELD_UNWORKABLE.has(r.kind);', 'const judged = false;']],
    must: ['N22 the phone is not told to ring while the task cannot be worked on: no up-next or start is predicted at a moment its task is not workable'],
  },
  'the prediction ignores the budget': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', 'const sound = r.level > 0 && !quietBy(log, r, at, dayOf(at));', 'const sound = r.level > 0;']],
    must: ['N23 what is predicted is what is said: with nothing changed, each leave, last call and at-risk is delivered at its predicted time, sounding as predicted, and one predicted none is not delivered'],
  },
  // Review of 7b: the phone's alarm is held by the night as the pass holds it.
  'the prediction ignores the night': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', 'const holdAt = (t) => passes(r, contextOf({ input: { events }, night, session, quietUntil }, t));', 'const holdAt = (t) => passes(r, contextOf({ input: { events }, night: [], session, quietUntil }, t));']],
    must: ['N23 no alarm rings in the night for what the night holds: every predicted time of a row other than a leave at level 2 or more is outside the night'],
  },
  // Phase 7b E7: what waits moves a number (N24, judged inside the service walk).
  'a pass that changes what waits moves no number': {
    file: 'nudge-service-properties.test.js',
    edits: [['src/nudge-store.js', "  if (['create', 'revive', 'move', 'hold', 'withdraw'].some((k) => decision[k].length) || expiredWaiting) moveWaiting(db);", '']],
    must: ['what Flow says, as a service (45 seeds × 30 steps)'],
  },
  // Phase 7b E8: a phone's alarm is armed only for what waits (N25, judged inside the service walk).
  'a phone arms what no longer waits': {
    file: 'nudge-service-properties.test.js',
    edits: [['src/nudge-store.js', "WHERE id IN (SELECT value FROM json_each(?)) AND status IN ('pending', 'held')", 'WHERE id IN (SELECT value FROM json_each(?))']],
    must: ['what Flow says, as a service (45 seeds × 30 steps)'],
  },
  // Phase 7 Task 11: why a date does not fit.
  'an issue is explained from another task': {
    file: 'today.test.js',
    edits: [['src/today.js', 'const issue = readPlan(db).issues.find((i) => i.task_id === taskId);', 'const issue = readPlan(db).issues[0];']],
    must: ["explain an issue: the stored plan's own issue for the task, its reasons and options, and no plan made"],
  },
  // Phase 7b Task 16: Home Assistant (N20, N25–N28, N30, N32, judged in the channel walk).
  'Home Assistant is given what was said quietly': {
    file: 'nudge-channel-properties.test.js',
    edits: [['src/nudge-channels.js', "if (!ch.active || quiet || row.level < 1 || row.kind === 'message') return null;", "if (!ch.active || row.kind === 'message') return null;"]],
    must: ['what Flow says outside Flow (60 seeds × 40 steps)'],
  },
  'Home Assistant is given what a phone holds': {
    file: 'nudge-channel-properties.test.js',
    edits: [['src/nudge-channels.js', "return armed ? null : 'home_assistant';", "return 'home_assistant';"]],
    must: ['what Flow says outside Flow (60 seeds × 40 steps)'],
  },
  'a message is sent with the switch off': {
    file: 'nudge-channel-properties.test.js',
    edits: [['src/nudge-channels.js', 'const sending = ch.on && ch.ready;', 'const sending = ch.ready;']],
    must: ['what Flow says outside Flow (60 seeds × 40 steps)'],
  },
  'a nudge that ended is never cleared': {
    file: 'nudge-channel-properties.test.js',
    edits: [['src/nudge-channels.js', "        if (!live) {\n          set(r.id, { status: 'withdrawn', withdrawn_at: null, next_attempt_at: null, error: 'clear:0' });\n          clears.push({ ...r, tries: 0 });\n        } else", '        if (false) {\n        } else']],
    must: ['what Flow says outside Flow (60 seeds × 40 steps)'],
  },
  'what Home Assistant accepted is sent again': {
    file: 'nudge-channel-properties.test.js',
    edits: [['src/nudge-channels.js', "set(r.id, { status: 'sent', sent_at: now, next_attempt_at: null });", "set(r.id, { status: 'pending', sent_at: now, next_attempt_at: null });"]],
    must: ['what Flow says outside Flow (60 seeds × 40 steps)'],
  },
  'titles reach the phone with titles off': {
    file: 'nudge-channel-properties.test.js',
    edits: [['src/ha-adapter.js', 'message: titles ? words.detail : words.body', 'message: words.detail']],
    must: ['what Flow says outside Flow (60 seeds × 40 steps)'],
  },
  'a speaker says what is not a departure': {
    file: 'nudge-channel-properties.test.js',
    edits: [['src/nudge-channels.js', "  if (!row.reason.some((t) => t.term === 'leave_by')) return false;\n", '']],
    must: ['what Flow says outside Flow (60 seeds × 40 steps)'],
  },
  'a speaker is tried again after a failure': {
    file: 'nudge-channels.test.js',
    edits: [['src/nudge-channels.js', "speakSet(r.id, { status: 'failed', error: errorOf(result) });", "speakSet(r.id, { status: 'pending', error: errorOf(result) });"]],
    must: ['a speaker is given body and nothing else, once, even when the server stops in the middle; a failure is never tried again'],
  },
  // The review of 7b: one per rule it added or changed.
  'an unconfirmed last call is said at level 3': {
    file: 'nudges.test.js',
    edits: [['src/nudges.js', 'level: confirmed === null || !firm ? 2 : 3, estimated: confirmed === null,', 'level: !firm ? 2 : 3, estimated: confirmed === null,']],
    must: ['a hard date\'s last call is fifteen minutes before its latest start when confirmed; unconfirmed, at level 2 with about, fifteen earlier still'],
  },
  'an unconfirmed last call is not said earlier': {
    file: 'nudges.test.js',
    edits: [['src/nudges.js', 'due_at: atOnce ? now : latest - LAST_CALL_MS - (confirmed === null ? ABOUT_EARLIER_MS : 0), expires_at: latest,', 'due_at: atOnce ? now : latest - LAST_CALL_MS, expires_at: latest,']],
    must: ['a hard date\'s last call is fifteen minutes before its latest start when confirmed; unconfirmed, at level 2 with about, fifteen earlier still'],
  },
  'the owner\'s address for a calendar is ignored': {
    file: 'attendance.test.js',
    edits: [['src/attendance.js', '  if (source.own_address_given) return source.own_address_given;\n', '']],
    must: ['the owner\'s own answer about a calendar comes first: an address, or nobody (review M9)'],
  },
  'a relayed reply names the task': {
    file: 'nudge-store.test.js',
    edits: [['src/nudge-store.js', 'const words = named ? titles : {};', 'const words = titles;']],
    must: ['an answer for a notify token names no task: Start that stops another says the one before (review L1)'],
  },
  'a silent phone is forgotten only when another reports': {
    file: 'nudge-store.test.js',
    edits: [['src/nudge-store.js', '  forgetSilentPhones(db, now);\n', '']],
    must: ['a phone silent for three days is forgotten by the next pass, though no other phone reports (review L3)'],
  },
  'Home Assistant\'s answer is read whatever its size': {
    file: 'ha-adapter.test.js',
    edits: [['src/ha-adapter.js', 'export const BODY_LIMIT = 4 * 1024 * 1024;', 'export const BODY_LIMIT = Infinity;']],
    must: ['an answer is read no further than its limit; past it, a failure and never an empty list (review L2)'],
  },
  'a success at the old address is trusted at the new one': {
    file: 'nudge-channels.test.js',
    edits: [['src/nudge-channels.js', "      saveState(db, { ...st, state: 'untested', since: now, last_ok_at: null, failing_since: null, failing_checked: null, told_failing: null });\n", '']],
    must: ['a success at another address or phone is not trusted: the last success and the failing go, the state is untested (review L4)'],
  },
  'quiet alone with nothing said is taken as a thought': {
    file: 'intents.test.js',
    edits: [['src/intents.js', "return !alone || one || open ? intent : 'nudge_none';", 'return !alone || one || open ? intent : null;']],
    must: ['7b: reading is always a question; the short answers are commands only in context'],
  },
  'the work hours are said after work has ended': {
    file: 'briefing.test.js',
    edits: [['src/briefing.js', 'if (f.workHours && f.workHours.to > now) lines.push(', 'if (f.workHours) lines.push(']],
    must: ['review L7: no work hours once work has ended; a long title shortened, never dropped; the caution always said; the question once a day'],
  },
  'a relayed answer is answered a moment later': {
    file: 'nudge-channel-properties.test.js',
    edits: [['src/nudge-store.js', 'const set = answerFields(all, row, verb, now, { via, dayEnd });', "const set = answerFields(all, row, verb, via === 'home_assistant' ? now + 1 : now, { via, dayEnd });"]],
    must: ['N32 a relayed answer is the same answer: every table equal but for answered_via and the actor; idempotent; the same undo'],
  },
  // E8: the rule counts of the walks can fail. The service walk never pins a block: the rules judged
  // on pinned blocks are judged on other cases than recorded.
  'the service walk loses an op': {
    file: 'nudge-service-properties.test.js',
    edits: [['test/walks/nudge-service-properties.test.js', "'unevent', 'pin', 'start',", "'unevent', 'start',"]],
    must: ['every rule is judged on the cases it was judged on before'],
  },
  // E1: a moment found by searching forward is never later than the truth.
  'the forward search answers a step late': {
    file: 'nudge-properties.test.js',
    edits: [['src/obligations.js', "{ at: at + lo * GRID_MS, why: 'confirmed' }", "{ at: at + (lo + 1) * GRID_MS, why: 'confirmed' }"]],
    must: ['N18 a last call said without "about" is true: the plan from now meets the date, and with the task not startable before a step after its latest start it does not; a now at level 3 holds with the rest of the plan let go (review M4)'],
  },
  // E2: what the owner is not going to is not handed to the planner.
  'a declined meeting holds time': {
    file: 'scheduler.test.js',
    edits: [['src/scheduler.js', 'WHERE all_day = 0 AND NOT ${NOT_GOING_SQL}`', 'WHERE all_day = 0`']],
    must: ["a declined meeting and one marked free are not in the planner's input; a tentative one, one not answered and one from a calendar with no address are (E2)"],
  },
  // E4: a refused token is never sent again by itself. The walk's rules are judged inside the walk's
  // test: it fails with H3's words ("refused, and asked by itself").
  'a refused token is probed': {
    file: 'nudge-channel-properties.test.js',
    edits: [['src/nudge-channels.js', "const probing = st.state === 'no_service' ? now", 'const probing = BLOCKED.has(st.state) ? now']],
    must: ['what Flow says outside Flow (60 seeds × 40 steps)'],
  },
  // Phase 8a (Task 9): what a project's state does to the plan, the limit, the notes and the resume.
  // Each is caught by the walk (project-properties.test.js), whose rules are judged inside its test.
  // Caught by PJ2 and by PJ3; run with only PJ3's failures kept (`alone`), PJ3's twin (every project
  // active) is shown to catch it by itself (review).
  'a date no longer keeps a paused task planned': {
    file: 'project-properties.test.js',
    edits: [['src/portfolio.js', "=> held.has(task.id) || task.deadline_ts != null\n", "=> held.has(task.id)\n"]],
    must: ['projects as a portfolio, as a service (30 seeds × 40 steps)'],
    rules: ['PJ3 a date is never hidden'],
    alone: 'PJ3',
  },
  'a paused project is planned': {
    file: 'project-properties.test.js',
    edits: [['src/portfolio.js', "project.status === 'active'));", "project.status !== 'dropped'));"]],
    must: ['projects as a portfolio, as a service (30 seeds × 40 steps)'],
    rules: ['PJ2 one rule decides'],
  },
  'a session no longer holds its task in the plan': {
    file: 'project-properties.test.js',
    edits: [['src/portfolio.js', "=> held.has(task.id) || task.deadline_ts != null", "=> task.deadline_ts != null"]],
    must: ['projects as a portfolio, as a service (30 seeds × 40 steps)'],
    rules: ['PJ2 one rule decides'],
  },
  // Review H1: a task resting after a stop is held again, so a paused project's task stopped early is
  // planned from the end of its rest, and nothing plans it again when that rest runs out.
  'a resting task of a paused project is planned': {
    file: 'project-properties.test.js',
    edits: [['src/scheduler.js', "const held = new Set(db.prepare('SELECT task_id FROM focus_sessions WHERE open = 1').all().map((s) => s.task_id));",
      "const held = new Set([...db.prepare('SELECT task_id FROM focus_sessions WHERE open = 1').all().map((s) => s.task_id), ...Object.keys(rested)]);"]],
    must: ['projects as a portfolio, as a service (30 seeds × 40 steps)'],
    rules: ['PJ2 one rule decides'],
  },
  // Review H2(c): a task made with a project's name is filed under a finished or dropped one again.
  'a finished project is found by its name': {
    file: 'projects.test.js',
    edits: [['src/projects.js', '.find((p) => openByName(p) && sameProjectName(p.name, name));', '.find((p) => sameProjectName(p.name, name));']],
    must: ['a finished or dropped project is never attached to by name: a new active one is made (review H2)'],
  },
  'the limit is off by one': {
    file: 'project-properties.test.js',
    edits: [['src/portfolio.js', 'over: active.length >= limit,', 'over: active.length > limit,']],
    must: ['projects as a portfolio, as a service (30 seeds × 40 steps)'],
    rules: ['PJ5 the limit asks'],
  },
  // The state is written, then the limit asked: a refusal leaves the write behind.
  'a refused activation writes': {
    file: 'project-properties.test.js',
    edits: [['src/projects-store.js', "const { reason, instead } = stateChange && f.status === 'active' ? asked(db, now, deps, project, f) : {};",
      "const { reason, instead } = stateChange && f.status === 'active' ? (db.prepare('UPDATE projects SET status = ? WHERE id = ?').run(f.status, id), asked(db, now, deps, project, f)) : {};"]],
    must: ['projects as a portfolio, as a service (30 seeds × 40 steps)'],
    rules: ['PJ5 the limit asks', 'PJ4 a change of state is one act'],
  },
  // Asked whenever the stored state would be active, so a rename of an active project is asked too.
  'an older client is checked': {
    file: 'project-properties.test.js',
    edits: [['src/projects-store.js', "const { reason, instead } = stateChange && f.status === 'active' ? asked(", "const { reason, instead } = next.status === 'active' ? asked("]],
    must: ['projects as a portfolio, as a service (30 seeds × 40 steps)'],
    rules: ['no step throws'],
  },
  'the next step is made up': {
    file: 'project-properties.test.js',
    edits: [['src/portfolio.js', 'return found && found.length <= NEXT_MAX ? found : null;', 'return found && found.length <= NEXT_MAX ? found.trim().toLowerCase() : null;']],
    must: ['projects as a portfolio, as a service (30 seeds × 40 steps)'],
    rules: ['PJ7 a note is the owner'],
  },
  // Review M1: a dot inside a file name or an address ends the next step again; "next" anywhere is a step.
  'a dot inside a word ends the next step': {
    file: 'portfolio.test.js',
    edits: [['src/portfolio.js', 'export const sentencesOf = (text) => String(text).split(SENTENCE_END)', 'export const sentencesOf = (text) => String(text).split(/[.!?;\\r\\n]+/)']],
    must: ['a dot inside a word, an address or a version does not end the next step (review M1)', 'a sentence ends at . ! ? ; followed by a space or the end, or at a line end (review M1)'],
  },
  'any "next" is a next step': {
    file: 'portfolio.test.js',
    edits: [['src/portfolio.js', 'export const NEXT_RULE = /^next\\s*[:,]|', 'export const NEXT_RULE = /\\bnext\\b|^next\\s*[:,]|']],
    must: ['"next" as a plain word is not a next step (review M1)'],
  },
  // Caught by the pure part of PJ9: over HTTP readResume hands resumeOf only the task's newest note and
  // its project's newest, so the walk cannot see this one (it is not caught there).
  'the resume is another project\'s': {
    file: 'portfolio.test.js',
    edits: [['src/portfolio.js', '(task.project_id != null && c.project_id === task.project_id)', 'c.project_id != null']],
    must: ['the resume is the newest note of the task or of its project, never of another project', 'PJ6, PJ7, PJ9 and PJ15 hold on 300 generated cases'],
  },
  // With foreign keys on (db.js) removing the explicit delete alone changes nothing: the cascade fires
  // the journal's triggers, so each note is still in the line (run, not caught). The break kept here
  // is the notes outliving their project, detached from it.
  'a project\'s notes survive it unjournaled': {
    file: 'project-properties.test.js',
    edits: [['src/projects-store.js', "    db.prepare('DELETE FROM checkpoints WHERE project_id = ?').run(id);\n", "    db.prepare('UPDATE checkpoints SET project_id = NULL WHERE project_id = ?').run(id);\n"]],
    must: ['projects as a portfolio, as a service (30 seeds × 40 steps)'],
    rules: ['PJ14 a project'],
  },
  // Phase 13 L7: N18's first clause, judged at the planner's grain (planCoversLeft), still bites: a
  // last call formed for a date the stored plan already misses fails it by that clause's own message.
  'a last call is said for a date the plan already misses': {
    file: 'nudge-properties.test.js',
    edits: [
      ['src/nudges.js', "const meets = o.state === 'due_to_start' || o.state === 'protected';", "const meets = o.state === 'due_to_start' || o.state === 'protected' || o.state === 'at_risk';"],
      ['src/obligations.js', 'const storedMeets = !(plan.issues ?? []).some((i) => i.task_id === task.id && MISSES.has(i.kind));', 'const storedMeets = true;'],
    ],
    must: ['N18 a last call said without "about" is true: the plan from now meets the date, and with the task not startable before a step after its latest start it does not; a now at level 3 holds with the rest of the plan let go (review M4)'],
    messages: ['the plan from now does not meet the date'],
  },
  // Phase 13 T1: the test's own witness is the only thing in plan-triggers-room.test.js that could lie.
  'the witness ignores a task\'s earliest start': {
    file: 'plan-triggers-room.test.js',
    edits: [['test/unit/plan-triggers-room.test.js', 'workableOf(input, plan, t, Math.max(input.now, t.earliest_start_ts ?? input.now), t.deadline_ts)', 'workableOf(input, plan, t, input.now, t.deadline_ts)']],
    must: ['two planner triggers, over the plan corpus (seeds 1 to 300, both shapes)'],
    rules: ['FI1 the witness is a schedule'],
    alone: 'FI1',
  },
  // The review of Phase 13: CH1 is shown to bite. An added task releases every kept block (classOf
  // never answers KEPT: a block past the freeze is planned again from nothing).
  'an added task releases every kept block': {
    file: 'plan-triggers-room.test.js',
    edits: [['src/plan.js', '      const cls = classOf(b);\n', '      const cls = classOf(b);\n      if (cls === KEPT) continue;\n']],
    must: ['two planner triggers, over the plan corpus (seeds 1 to 300, both shapes)'],
    rules: ['CH1 churn from an unrelated change does not grow'],
    alone: 'CH1',
  },
  // Phase 13 T2: what would reopen each parked item, read from a copy of the database.
  'a last call said after the at-risk counts as before it': {
    file: 'triggers.test.js',
    edits: [['src/triggers.js', '.some((c) => c.sent_at < r.at)', '.some(() => true)']],
    must: ['an at-risk with a last call said before it is not counted; one said after it is'],
  },
  'the 28-day window is not applied': {
    file: 'triggers.test.js',
    edits: [['src/triggers.js', 'const since = (now) => now - WINDOW_DAYS * DAY;', 'const since = () => -Infinity;']],
    must: ['a row older than 28 days is not counted'],
  },
  'a reading returns a title': {
    file: 'triggers.test.js',
    edits: [['src/triggers.js', 'return { value: { at_risk_said: said.length, untold }, enough: true', "return { value: { at_risk_said: said.length, untold, title: db.prepare('SELECT title FROM nudges LIMIT 1').get()?.title ?? null }, enough: true"]],
    must: ['no value is a string but for unavailable'],
  },
  // Phase 13 L3 (L1 to L6 of the plan): the question asked once a task's planned start is near or has
  // begun, each break caught by its rule of last-call-room.test.js alone (`alone`).
  'the question is never asked': {
    file: 'last-call-room.test.js',
    edits: [['src/nudges.js', 'const soon = ahead && !near && o.planned_start !== null', 'const soon = false && ahead && !near && o.planned_start !== null']],
    must: [LAST_CALL_ROOM],
    rules: ['LC1 told in time, or untold for a named cause'],
    alone: 'LC1',
  },
  // D2's alternative, measured: the guard of the earlier patch (no question while a block of the task
  // is in progress). Its count of untold give-ups is recorded in the commit.
  'the question is not asked while a block of the task is in progress': {
    file: 'last-call-room.test.js',
    edits: [['src/nudges.js', 'const soon = ahead && !near && o.planned_start !== null && o.planned_start <= now + SOON_AHEAD_MS', 'const soon = ahead && !near && o.planned_start !== null && o.planned_start > now && o.planned_start <= now + SOON_AHEAD_MS']],
    must: [LAST_CALL_ROOM],
    rules: ['LC1 told in time, or untold for a named cause'],
    alone: 'LC1',
  },
  // The plan named LC3 for this one; it cannot catch it: searched back, a start that holds gives the
  // step before the probe, due 15 minutes before that, which is never due at the pass that asks (the
  // probe is 45 minutes past the next grid step). LC2 catches it: a step later still meets the date.
  'a start that holds is treated as one that does not': {
    file: 'last-call-room.test.js',
    edits: [['src/obligations.js', "    if (meets(at)) {\n      if (!forward) return { at: null, why: 'holds' };\n", "    if (meets(at) && forward) {\n"]],
    must: [LAST_CALL_ROOM],
    rules: ['LC2 never stated loosely'],
    alone: 'LC2',
  },
  'the option not to look forward is ignored': {
    file: 'last-call-room.test.js',
    edits: [['src/obligations.js', "if (!forward) return { at: null, why: 'holds' };", ''],
      ['src/obligations.js', 'export function confirmLatestWhy(input, plan, task, at, budget = { plans: Infinity }, { forward = true } = {}) {', 'export function confirmLatestWhy(input, plan, task, at, budget = { plans: Infinity }) {']],
    must: [LAST_CALL_ROOM],
    rules: ['LC4 one question when it holds'],
    alone: 'LC4',
  },
  'the probe is now, not 45 minutes ahead': {
    file: 'last-call-room.test.js',
    edits: [['src/nudges.js', 'const probe = ceilGrid(now) + SOON_AHEAD_MS;', 'const probe = ceilGrid(now);']],
    must: [LAST_CALL_ROOM],
    rules: ['LC1 told in time, or untold for a named cause'],
    alone: 'LC1',
  },
  'the moment found is said one grid step later': {
    file: 'last-call-room.test.js',
    edits: [['src/nudges.js', '      const confirmed = answer.at;', '      const confirmed = soon && answer.why === \'confirmed\' ? answer.at + GRID_MS : answer.at;']],
    must: [LAST_CALL_ROOM],
    rules: ['LC2 never stated loosely'],
    alone: 'LC2',
  },
  // A start that holds rung at once: the unconfirmed call said now while waiting is still safe.
  'a start that holds is rung at once': {
    file: 'last-call-room.test.js',
    edits: [['src/nudges.js', "const atOnce = answer.why === 'now';", "const atOnce = answer.why === 'now' || answer.why === 'holds';"]],
    must: [LAST_CALL_ROOM],
    rules: ['LC3 not rung early'],
    alone: 'LC3',
  },
  // L8: with the quick latest start now and the block begun, "now, firm" is said without asking the planner.
  'with the quick latest start now, now firm is said without asking the planner': {
    file: 'last-call-room.test.js',
    edits: [['src/nudges.js', "begun ? confirmSafely(input, plan, task, ceilGrid(now + 1), budget, facts, { forward: false }) : { at: null }", "begun ? { at: ceilGrid(now + 1), why: 'now', firm: true } : { at: null }"]],
    must: [LAST_CALL_ROOM],
    rules: ['LC6 a call said now is true'],
    alone: 'LC6',
  },
  // The search back tries now itself (the floor of the step count): on the grid it names now, and no row is formed.
  'the search back tries now itself': {
    file: 'obligations.test.js',
    edits: [['src/obligations.js', 'const reach = Math.ceil((at - input.now) / GRID_MS) - 1;', 'const reach = Math.floor((at - input.now) / GRID_MS);']],
    must: ['on the grid, the search back never names now: a start that only now keeps is answered now'],
  },
  // Review M4: "any later and it does not fit" asked with the other tasks' blocks kept, not let go:
  // every now is firm, and said at level 3 when moving the rest would let a later start fit.
  'a now last call is firm without letting the rest go': {
    file: 'nudge-properties.test.js',
    edits: [['src/obligations.js', '      firm = !meets(first, true);', '      firm = !meets(first);']],
    must: ['N18 a last call said without "about" is true: the plan from now meets the date, and with the task not startable before a step after its latest start it does not; a now at level 3 holds with the rest of the plan let go (review M4)'],
  },
  // Review M3: the phone's Note names its session; without the branch the note goes to what runs now.
  'a note naming its session goes to what runs now': {
    file: 'projects-store.test.js',
    edits: [['src/projects-store.js', '  } else if (body.session_id != null) {', '  } else if (false) {']],
    must: ['a note naming its session is filed on that session\'s task, however long ago it ended, whatever runs now (review M3)'],
  },
  // Phase 8b F1 (Decision 24): the what-if's misses compared with the stored plan's again, so `late`
  // fills with a date the stored plan never saw (a plan made now misses it).
  'the limit says a task is delayed': {
    file: 'projects-store.test.js',
    edits: [
      ['src/projects-store.js', "import { planSchedule } from './plan.js';\n", "import { planSchedule } from './plan.js';\nimport { readPlan } from './plan-store.js';\n"],
      ['src/projects-store.js', "return { added_minutes: Math.round(added / MIN), late: [], unplaced_minutes",
        "const misses = (issues) => new Set(issues.filter((i) => ['hard_deadline_miss', 'window_too_small'].includes(i.kind)).map((i) => i.task_id));\n  const before = misses(readPlan(db).issues ?? []);\n  const after = misses(plan.issues);\n  const late = all.tasks.filter((t) => t.deadline_ts != null && ['todo', 'in_progress'].includes(t.status) && !before.has(t.id) && after.has(t.id)).map((t) => ({ task_id: t.id, title: t.title, deadline_ts: t.deadline_ts }));\n  return { added_minutes: Math.round(added / MIN), late, unplaced_minutes"],
    ],
    must: ['in a full fortnight the impact says how much of the new project finds no room, and late is empty'],
  },
  // Phase 8b (Task 16): the follow-up. Each is caught by the rule it names.
  'a follow-up is said twice': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', "key: `follow_up:${w.task_id}:${w.follow_up_ts}`,", "key: `follow_up:${w.task_id}:${now}`,"]],
    must: ['N33 a follow-up is said once, at its time or after, and only for a wait that holds; no follow-up for a task never given a time'],
  },
  'a follow-up is said for a finished task': {
    file: 'nudge-store.test.js',
    edits: [['src/nudge-store.js', "WHERE waiting_since IS NOT NULL AND status IN ('todo', 'in_progress') AND waiting_on", 'WHERE waiting_since IS NOT NULL AND waiting_on']],
    must: ['a follow-up is made from an open task that waits on a person with a time given, and from no other'],
  },
  // Review L10: the same break, caught by the walk over the store (its N33; the nudge walk is pure: it is
  // given the waits, and never reads the rows this edit changes).
  'a follow-up is said for a finished task, in the walk': {
    file: 'waiting-properties.test.js',
    edits: [['src/nudge-store.js', "WHERE waiting_since IS NOT NULL AND status IN ('todo', 'in_progress') AND waiting_on", 'WHERE waiting_since IS NOT NULL AND waiting_on']],
    must: ['what waits, as a service (24 seeds × 40 steps)'],
    rules: ['N33 a follow-up is said once, at its time or after, and only for a wait that holds'],
  },
  'a follow-up takes another\'s sound': {
    file: 'nudges.test.js',
    edits: [['src/nudges.js', "return overBudget(sounding.filter((x) => x.kind !== 'follow_up'), row, now, day);", 'return overBudget(sounding, row, now, day);']],
    must: ['removing every follow-up from wanted and rows changes no other row\'s status, time, level or quiet (N34\'s twin, 300 cases)'],
  },
  'a follow-up takes another\'s sound, in the walk': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', "return overBudget(sounding.filter((x) => x.kind !== 'follow_up'), row, now, day);", 'return overBudget(sounding, row, now, day);']],
    must: ['N34 a follow-up costs nothing else its sound: without the follow-ups every other row is as it is; at most one sounds a pass and FOLLOW_UP.perDay a day, never where a context holds it'],
    alone: 'N34',
  },
  'a third follow-up sounds': {
    file: 'nudge-properties.test.js',
    edits: [['src/nudges.js', '.length >= FOLLOW_UP.perDay', '.length > FOLLOW_UP.perDay']],
    must: ['N34 a follow-up costs nothing else its sound: without the follow-ups every other row is as it is; at most one sounds a pass and FOLLOW_UP.perDay a day, never where a context holds it'],
  },
  'It\'s here answers another wait': {
    file: 'nudge-store.test.js',
    edits: [['src/nudge-store.js', 'task.waiting_since !== named?.since || ', '']],
    must: ['the wait released and begun again since: "That one no longer applies." and nothing written'],
  },
  // Phase 8b (Task 24): what waits, caught by its walk (waiting-properties.test.js), whose rules are
  // judged inside its test; with `alone`, the rule named is shown to catch it by itself.
  'a waiting task is planned': {
    file: 'waiting-properties.test.js',
    edits: [['src/portfolio.js', "  || (!waiting.has(task.id) && (!task.project_id", "  || ((!task.project_id"]],
    must: ['what waits, as a service (24 seeds × 40 steps)'],
    rules: ['PJ17 one rule decides'],
    alone: 'PJ17',
  },
  'a wait hides a date': {
    file: 'waiting-properties.test.js',
    edits: [['src/portfolio.js', "=> held.has(task.id) || task.deadline_ts != null\n  || (!waiting.has(task.id) && (!task.project_id",
      "=> held.has(task.id)\n  || (!waiting.has(task.id) && (task.deadline_ts != null || !task.project_id"]],
    must: ['what waits, as a service (24 seeds × 40 steps)'],
    rules: ['PJ3 a date is never hidden'],
    alone: 'PJ3',
  },
  'a session no longer holds a waiting task': {
    file: 'waiting-properties.test.js',
    edits: [['src/portfolio.js', "=> held.has(task.id) || task.deadline_ts != null\n  || (!waiting.has(task.id) && (!task.project_id",
      "=> task.deadline_ts != null\n  || (!waiting.has(task.id) && (held.has(task.id) || !task.project_id"]],
    must: ['what waits, as a service (24 seeds × 40 steps)'],
    rules: ['PJ17 one rule decides'],
  },
  // waitingOf takes no clock; the planner's input gives it one: a person's wait lapses at its follow-up.
  'a wait ends by the clock': {
    file: 'waiting-properties.test.js',
    edits: [['src/scheduler.js', '  const waiting = waitingOf(open);', '  const waiting = waitingOf(open.map((t) => (t.follow_up_ts != null && t.follow_up_ts <= now ? { ...t, waiting_on: null } : t)));']],
    must: ['what waits, as a service (24 seeds × 40 steps)'],
    rules: ['PJ18 a wait ends only by an act'],
    alone: 'PJ18',
  },
  'the awaited task done releases nothing': {
    file: 'waiting-properties.test.js',
    edits: [['src/waiting.js', "!circle.has(t.id) ? byId.get(t.after_task_id) : undefined;", "!circle.has(t.id) ? byId.get(t.after_task_id) ?? { id: t.after_task_id, title: '' } : undefined;"]],
    must: ['what waits, as a service (24 seeds × 40 steps)'],
    rules: ['PJ18 the plan follows in the act that ends a wait'],
  },
  'a circle is stored': {
    file: 'waiting-properties.test.js',
    edits: [
      ['src/waiting.js', "  if (afterId === taskId) return 'circular';", '  if (afterId === taskId) return null;'],
      ['src/waiting.js', "    if (at.after_task_id === taskId) return 'circular';", '    if (at.after_task_id === taskId) return null;'],
    ],
    must: ['what waits, as a service (24 seeds × 40 steps)'],
    rules: ['PJ23 no circle is made'],
  },
  'a circle waits for ever': {
    file: 'waiting-properties.test.js',
    edits: [['src/waiting.js', "const awaited = t.after_task_id != null && !circle.has(t.id) ? byId", 'const awaited = t.after_task_id != null ? byId']],
    must: ['what waits, as a service (24 seeds × 40 steps)'],
    rules: ['PJ23 no circle is made but by an undo'],
    alone: 'PJ23',
  },
  'not planned without a reason': {
    file: 'waiting-properties.test.js',
    edits: [['src/projects-store.js', '    const why = notPlannedOf(t, project, held, waiting);', "    const why = [notPlannedOf(t, project, held, waiting)].find((x) => x?.reason !== 'waiting') ?? null;"]],
    must: ['what waits, as a service (24 seeds × 40 steps)'],
    rules: ['PJ19 it says why, on the task'],
  },
  // The walk sorts no thought: the generator of loops.test.js judges PJ21's pure part.
  'the answer says complete with a thought unsorted': {
    file: 'loops.test.js',
    edits: [['src/loops.js', 'complete: unknowns.length === 0,', "complete: unknowns.filter((u) => u.type !== 'captures_pending').length === 0,"]],
    must: ['under 60 words whatever is given; no word of the list; begins "I cannot be sure" iff not complete (PJ15, PJ21) — 300 generated cases',
      'with a thought unsorted the sentence begins "I cannot be sure" and never says nothing is open'],
  },
  'a finished task is listed as waiting': {
    file: 'waiting-properties.test.js',
    edits: [['src/loops-store.js', `"SELECT * FROM tasks WHERE status IN ('todo', 'in_progress') ORDER BY created_at, id"`, `"SELECT * FROM tasks WHERE waiting_since IS NOT NULL OR status IN ('todo', 'in_progress') ORDER BY created_at, id"`]],
    must: ['what waits, as a service (24 seeds × 40 steps)'],
    rules: ['PJ22 what is listed is there'],
  },
  'a waiting task has no home': {
    file: 'waiting-properties.test.js',
    edits: [['src/loops.js', "  if (why?.reason === 'waiting') return 'waiting';\n", '']],
    must: ['what waits, as a service (24 seeds × 40 steps)'],
    rules: ['PJ20 nothing has no home'],
    alone: 'PJ20',
  },
  'a mark from the wrong date': {
    file: 'waiting-properties.test.js',
    edits: [['src/portfolio.js', '(now - (view.last_activity_at ?? view.created_at)) / DAY', '(now - view.created_at) / DAY']],
    must: ['what waits, as a service (24 seeds × 40 steps)'],
    rules: ['PJ24 a mark'],
  },
  'the waiting walk loses an op': {
    file: 'waiting-properties.test.js',
    edits: [['test/walks/waiting-properties.test.js', "'unafter', 'loop',", "'unafter',"]],
    must: ['every rule is judged on the cases it was judged on before'],
  },
  // 8b review: each finding's break, caught by the test that pins its fix.
  'a word of a title names a task': {
    file: 'intents.test.js',
    edits: [['src/naming.js', "said.length >= 2 ? 'whole' : 'part'", "said.length >= 1 ? 'whole' : 'part'"]],
    must: ['8b review H1: an ordinary sentence with one word of a title changes nothing; the whole title or two of its words do'],
  },
  'a task with no time left is listed nowhere': {
    file: 'loops.test.js',
    edits: [['src/loops.js', "    group('nothing_left', tasks", "    null && group('nothing_left', tasks"]],
    must: ['review M1: no open task is left out of the answer, and nothing is said to be open-free unless every open task is planned'],
  },
  'a start past the plan\'s days is unplaced': {
    file: 'loops.test.js',
    edits: [['src/loops.js', "  if (task.earliest_start_ts != null && task.earliest_start_ts >= horizonEnd) return 'starts_later';\n", '']],
    must: ['review M2: a date that cannot fit, a start past the plan\'s days and a plan made before a block ended each have a home of their own'],
  },
  // Phase 9 E3: the same edit, caught by the walk that makes such starts (loops-properties.test.js).
  'a start past the plan\'s days is unplaced, in the loops walk': {
    file: 'loops-properties.test.js',
    edits: [['src/loops.js', "  if (task.earliest_start_ts != null && task.earliest_start_ts >= horizonEnd) return 'starts_later';\n", '']],
    must: ['the open loops\' homes, as a service (12 seeds × 30 steps)'],
    rules: ['PJ20 nothing has no home'],
  },
  'the loops walk loses an op': {
    file: 'loops-properties.test.js',
    edits: [['test/unit/loops-properties.test.js', "const OPS = ['task', 'dated', 'later', 'later', ", "const OPS = ['task', 'dated', "]],
    must: ['the walk is not trivial'],
  },
  'a follow-up about Sam releases a wait on Bob': {
    file: 'nudge-store.test.js',
    edits: [['src/nudge-store.js', ' || personOf(task.waiting_on) !== personOf(named.on)', '']],
    must: ['review M3: a follow-up said for Sam does not release a wait changed to Bob'],
  },
  'a wait on a finished task keeps its time': {
    file: 'waiting.test.js',
    edits: [['src/waiting.js', "  const before = was('waiting_on') !== null || inForce(was('after_task_id'));", "  const before = was('waiting_on') !== null || was('after_task_id') !== null;"]],
    must: ['review M3: a wait on a task that is done or gone is no wait: a person named after it begins a wait now'],
  },
  'It\'s here on an expired row does nothing': {
    file: 'nudge-store.test.js',
    edits: [['src/nudge-store.js', '    if (gone && !acts && !waitVerb) return', '    if (gone && !acts) return']],
    must: ['review M4: It\'s here pressed after the row expired or was withdrawn is carried out while the wait holds, and undone whole',
      'review M4: Ask in a week on an expired row is carried out while its time is the one it named; moved since, it says it waits and to open Flow'],
  },
  'a task that waits is up next': {
    file: 'nudges.test.js',
    edits: [['src/nudges.js', " || resting[task.id] !== undefined || waits.has(task.id)) continue;", " || resting[task.id] !== undefined) continue;"],
      ['src/nudges.js', '    if (!wait && meets && o.recommended_start', '    if (meets && o.recommended_start']],
    must: ['review M5: a task that waits is not up next and not "a good time to start"; its last call and "no longer fits" say what it waits on'],
  },
  // ---------- Phase 9a (docs/superpowers/plans/2026-12-17-phase-9.md, "Mutations to add") ----------
  'one word of a title names it': {
    file: 'assistant-properties.test.js',
    edits: [['src/naming.js', "said.length >= 2 ? 'whole' : 'part'", "said.length >= 1 ? 'whole' : 'part'"]],
    must: [WALK],
    rules: ['AS1'],
  },
  // A decision taken by default after the 9a review: content words name a title only as a run, in order.
  'content words in any order name it': {
    file: 'naming.test.js',
    edits: [['src/naming.js', "const runOf = (own, said) => ` ${own.join(' ')} `.includes(` ${said.join(' ')} `);", 'const runOf = (own, said) => said.every((w) => own.includes(w));']],
    must: ['Decision (by default): the content words said, two or more or all of the title\'s, name a title when they are a run of its content words'],
  },
  'two that fit: the first is taken': {
    file: 'assistant-properties.test.js',
    edits: [['src/naming.js', '  if (whole.length) return { ask: sorted };', '  if (whole.length) return { one: sorted[0] };']],
    must: [WALK],
    rules: ['AS2'],
  },
  'four that fit are asked about': {
    file: 'assistant-properties.test.js',
    edits: [['src/naming.js', 'export const ASK_MAX = 3;', 'export const ASK_MAX = 9;']],
    must: [WALK],
    rules: ['AS2'],
  },
  'a question asked writes': {
    file: 'assistant-properties.test.js',
    edits: [['src/intents.js', "    if (whole.length > 1) return askOrMany(db, intent, whole, 'task');",
      "    if (whole.length > 1) {\n      deps.changeTask(now, whole[0], { earliest_start_ts: now + 86400000 }, { verb: 'task.defer', summary: 'Moved' });\n      return askOrMany(db, intent, whole, 'task');\n    }"]],
    must: [WALK],
    rules: ['AS2'],
  },
  // Review H1: "the first one" said to a second question within two minutes was taken for the answer
  // to the first one (the same words from the same device: one capture), and nothing acted.
  'an answer to a second question is taken for the first': {
    file: 'assistant-properties-b.test.js',
    edits: [['src/say.js', 'const fresh = Boolean(pick) && !asked.answered;', 'const fresh = false;']],
    must: [WALK_B],
    rules: ['AS3 an answer to a live question acts'],
    alone: 'AS3 an answer to a live question acts',
  },
  'an answer never acts': {
    file: 'assistant-properties.test.js',
    edits: [['src/intents.js', '  if (pick.cancel) return none(CANCELLED, { cancelled: true });', '  if (pick) return none(CANCELLED, { cancelled: true });']],
    must: [WALK],
    rules: ['AS3 an answer to a live question acts'],
    alone: 'AS3 an answer to a live question acts',
  },
  // Review H2: a nudge said after the newest sentence was not "that".
  '"that" ignores a nudge said since': {
    file: 'assistant-properties.test.js',
    edits: [['src/said-context.js', "  if (one && (!ctx || one.sent_at > ctx.at)) return one.subject_type === 'task' ? openTask(db, one.subject_id) : null;\n", '']],
    must: [WALK],
    rules: ['AS4 after a nudge said'],
    alone: 'AS4 after a nudge said',
  },
  // Review, flagged item 5: a filing is read only at its first "to", "under", "in" or "into".
  'a filing is read at its first connective': {
    file: 'assistant-properties.test.js',
    edits: [['src/intents.js', 'const fileTarget = (db, said) => said.splits.findLast(', 'const fileTarget = (db, said) => said.splits.slice(0, 1).findLast(']],
    must: [WALK],
    rules: ['AS2 a filing is read where'],
  },
  'a question never lapses': {
    file: 'assistant-properties-b.test.js',
    edits: [['src/said-context.js', 'return pending && now <= pending.until ? pending : null;', 'return pending ? pending : null;']],
    must: [WALK_B],
    rules: ['AS3'],
  },
  'an answer acts twice': {
    file: 'assistant-properties.test.js',
    edits: [['src/say.js', "const ONCE = new Set(['choice', 'day_start',", "const ONCE = new Set(['day_start',"]],
    must: [WALK],
    rules: ['AS3'],
  },
  'words two options share choose the first': {
    file: 'naming.test.js',
    edits: [['src/naming.js', 'return holds.length === 1 ? { n: holds[0].n } : null;', 'return holds.length >= 1 ? { n: holds[0].n } : null;']],
    must: ['an ordinal, a digit and "number two" choose; the words of one option choose it; words two options share choose none; "never mind" cancels'],
  },
  '"that" never lapses': {
    file: 'assistant-properties.test.js',
    edits: [['src/said-context.js', 'if (!ctx || now - ctx.at > SUBJECT_MS || now < ctx.at) return null;', 'if (!ctx || now < ctx.at) return null;']],
    must: [WALK],
    rules: ['AS4'],
  },
  // The walk makes no answer that names several tasks; the unit case does.
  '"that" is the first of several': {
    file: 'said-context.test.js',
    edits: [['src/said-context.js', 'return items.length === 1 ? { type: items[0].type, id: items[0].id } : null;', 'return items.length >= 1 ? { type: items[0].type, id: items[0].id } : null;']],
    must: ['the subject is the task of the line; of the one item; none for several; an event is kept only to say so'],
  },
  'a reference with no subject is a thought': {
    file: 'assistant-properties.test.js',
    edits: [['src/intents.js', '    if (said.ref || tasksNamed(db, said.name, true).length) return intent;', '    if ((said.ref && subjectOf(db, now)) || tasksNamed(db, said.name, true).length) return intent;']],
    must: [WALK],
    rules: ['AS4 a reference with no subject'],
  },
  'a defer also clears the wait': {
    file: 'assistant-properties.test.js',
    edits: [['src/intents.js', '    body = { earliest_start_ts: start.ts };', '    body = { earliest_start_ts: start.ts, waiting_on: null };']],
    must: [WALK],
    rules: ['AS6'],
  },
  'a defer passes the date': {
    file: 'assistant-properties.test.js',
    edits: [['src/intents.js', 'start.ts > midnight(task.deadline_ts)) return', 'start.ts > Infinity) return']],
    must: [WALK],
    rules: ['AS7'],
  },
  'a filing makes the project': {
    file: 'assistant-properties.test.js',
    edits: [
      ['src/intents.js', "    if (intent === 'task_file') return fileTarget(db, said) ? intent : null;\n", ''],
      ['src/intents.js', '    const called = deps.target?.projectId ? [{ id: deps.target.projectId }] : projectsCalled(db, said.project);',
        "    const found = projectsCalled(db, said.project);\n    const called = deps.target?.projectId ? [{ id: deps.target.projectId }] : found.length ? found : [findOrCreateProject(db, said.project, { makeId: () => `made-${now}`, now })];"],
      ['src/intents.js', "import { memorySaid, foundWords,", "import { findOrCreateProject } from './projects.js';\nimport { memorySaid, foundWords,"],
    ],
    must: [WALK],
    rules: ['AS1 a filing under no project named whole'],
  },
  'a memory is tidied': {
    file: 'assistant-properties.test.js',
    edits: [['src/memory-store.js', 'id: deps.makeId(), kind: kindOf(kind), text, project_id', 'id: deps.makeId(), kind: kindOf(kind), text: text.charAt(0).toLowerCase() + text.slice(1), project_id']],
    must: [WALK],
    rules: ['AS8'],
  },
  'remember to is a memory': {
    file: 'memory.test.js',
    edits: [['src/memory.js', '[/^(?:remember that|remember this|keep in mind', '[/^(?:remember that|remember to|remember this|keep in mind']],
    must: ['what a sentence asks to remember: each command, each kind; the words kept as said'],
  },
  'shared text is a command': {
    file: 'assistant-properties.test.js',
    edits: [
      ['src/say.js', "return source === 'share' && NOT_SHARED.has(matched) ? null : resolveIntent(db, matched, text, now);", 'return resolveIntent(db, matched, text, now);'],
      ['src/memory.js', "  if (source === 'share') return null;\n", ''],
    ],
    must: [WALK],
    rules: ['a shared sentence is never a memory'],
  },
  'a final e is kept, so "notes" is not "note"': {
    file: 'assistant-properties.test.js',
    edits: [['src/memory.js', "if (b.endsWith('e') && b.length - 1 >= 3) {", "if (b.endsWith('e') && b.length - 1 >= 30) {"]],
    must: [WALK],
    rules: ['AS9'],
  },
  'a task whose date has passed is never put off': {
    file: 'assistant-properties.test.js',
    edits: [['src/intents.js', 'task.deadline_ts != null && task.deadline_ts > now && start.ts > midnight(task.deadline_ts)', 'task.deadline_ts != null && start.ts > midnight(task.deadline_ts)']],
    must: [WALK],
    rules: ['AS7 a task whose date has passed may be put off'],
  },
  'one word in five is enough': {
    file: 'assistant-properties.test.js',
    edits: [['src/memory.js', 'const floor = Math.ceil(want.length / 2);', 'const floor = 1;']],
    must: [WALK],
    rules: ['AS9'],
  },
  'a deleted memory is found': {
    file: 'assistant-properties.test.js',
    edits: [['src/memory-store.js', "const { rows: memories, count } = recall(rows, String(query ?? ''), { limit, partial });",
      "const { rows: memories, count } = recall([...rows, ...db.prepare(\"SELECT before FROM journal_changes WHERE tbl = 'memories' AND op = 'delete'\").all().map((r) => JSON.parse(r.before))], String(query ?? ''), { limit });"]],
    must: [WALK],
    rules: ['AS9'],
  },
  'forget leaves the images': {
    file: 'assistant-properties.test.js',
    edits: [['src/memory-store.js', "    db.prepare(\"DELETE FROM journal_changes WHERE tbl = 'memories' AND row_id = ?\").run(id);\n", '']],
    must: [WALK],
    rules: ['AS10'],
  },
  'a line quotes a memory': {
    file: 'memory-store.test.js',
    edits: [['src/memory-store.js', "verb: 'memory.add', summary: SUMMARIES.add(memory.kind),", "verb: 'memory.add', summary: `${SUMMARIES.add(memory.kind)}: ${memory.text}`,"]],
    must: ['add: one act whose line holds none of the words; the text trimmed, as given; refusals write nothing'],
  },
  'the prompt gains who is waited on': {
    file: 'component/prompts.test.js',
    edits: [
      ['src/ai.js', 't.priority, t.deadline_ts FROM schedule_blocks b', 't.priority, t.deadline_ts, (SELECT group_concat(waiting_on) FROM tasks) AS waits FROM schedule_blocks b'],
      ['src/ai.js', '${hm(b.end_ts)} ${b.title} (', '${hm(b.end_ts)} ${b.title} ${b.waits ?? \'\'} ('],
    ],
    must: ['AS11: a thought sorted and a dialog turn hold only what the manifest allows'],
  },
  'an imported title goes whole': {
    file: 'component/prompts.test.js',
    edits: [['src/ai.js', '`"${cleanTitle(e.title)}" ${day}', '`"${e.title}" ${day}']],
    must: ['an imported title with an instruction, 300 characters and a newline arrives as one clean line of 80'],
  },
  'a reply is read whole': {
    file: 'llm.test.js',
    edits: [['src/llm.js', '    if (size > max) {', '    if (false) {']],
    must: ['a reply over 256 KB is unreadable, and the read stops'],
  },
  'a dialog call has no timeout': {
    file: 'component/ai-assist.test.js',
    edits: [['src/ai.js', 'return chatJson({ base, model, system, messages, format, timeoutMs });', 'return chatJson({ base, model, system, messages, format });']],
    must: ['a model that never answers: 502 after the timeout, and the page\'s fallback keeps the words'],
  },
  'a search writes its words': {
    file: 'component/memories.test.js',
    edits: [['src/memory-store.js', "  const { rows: memories, count } = recall(rows, String(query ?? ''), { limit, partial });",
      "  db.prepare(\"INSERT OR REPLACE INTO kv (key, value) VALUES ('search ' || ?, ?)\").run(String(query ?? ''), String(query ?? ''));\n  const { rows: memories, count } = recall(rows, String(query ?? ''), { limit, partial });"]],
    must: ['a search that finds nothing is counted, and its words are in no reply, table or log line'],
  },
  'an older client is asked the limit': {
    file: 'component/projects.test.js',
    edits: [['src/index.js', 'const limit = made && body.ask_limit && !body.as_idea ?', 'const limit = made && !body.as_idea ?']],
    must: ['with ask_limit at the limit: refused with the limit\'s answer, nothing written; as_idea makes an idea; force makes it active and says so; without ask_limit, as before'],
  },
  'an undo past the limit is refused': {
    file: 'component/projects.test.js',
    edits: [['src/projects-store.js', '  return n > limit ? overLimitNote(n, limit) : null;', "  if (n > limit) throw new Error('over the limit');\n  return null;"]],
    must: ['undoing a pause past the limit succeeds and says the count; under it, says nothing'],
  },
  '"what is open" counts for itself': {
    file: 'say.test.js',
    edits: [['src/intents.js', '    const answer = deps.loops(deps.now);\n', "    const answer = /open|plate/.test(normalizeUtterance(text)) ? { ...deps.loops(deps.now), said: 'You have open tasks.' } : deps.loops(deps.now);\n"]],
    must: ['"what is open" is the open-loops answer, character for character'],
  },
  'a note with nowhere goes to the model': {
    file: 'say.test.js',
    edits: [['src/intents.js', "  if (intent === 'checkpoint') return checkpointSaid(db, text, now) ? intent : null;", "  if (intent === 'checkpoint') return checkpointSaid(db, text, now) && checkpointSaid(db, text, now).why !== 'unnamed' ? intent : null;"]],
    must: ['a note with no session and no project is remembered, from the words after the command, as one act linked to the sentence; undone, it is gone'],
  },

  // Phase 10 (Task 9): what is kept up at home and a tired day. The walk of the service and the
  // corpus judge their rules inside one test each (named in `rules`); the pure rules by their tests.
  'the session skips an item that does not fit and goes on': {
    file: 'upkeep.test.js',
    edits: [['src/upkeep.js', '    if (used + x.minutes > room) break;', '    if (used + x.minutes > room) continue;']],
    must: ['a tick leaves the rest of the session as it was (UP4, 300 seeds)'],
  },
  'the room ignores the minutes done today': {
    file: 'upkeep-properties.test.js',
    edits: [['src/upkeep.js', '  const room = Math.max(0, budget - doneToday.filter(', '  const room = budget + 0 * Math.max(0, budget - doneToday.filter(']],
    must: [UPKEEP_WALK],
    rules: ['UP1 within the budget'],
  },
  // Review M3: an item longer than the budget was never asked of it, so its minutes leave the room as it was.
  'an item longer than the budget takes its minutes off the room': {
    file: 'upkeep-properties.test.js',
    edits: [['src/upkeep.js', "doneToday.filter((x) => x.minutes <= budget).reduce(", 'doneToday.filter((x) => x.minutes > 0).reduce(']],
    must: [UPKEEP_WALK],
    rules: ['UP16 a tick never lengthens the past line'],
    alone: 'UP16',
  },
  'an item past its gap that does not fit is listed nowhere': {
    file: 'upkeep-properties.test.js',
    edits: [['src/upkeep.js', "  const past = owing.filter((x) => x.state === 'over' && !inSession.has(x.id));", "  const past = owing.filter((x) => x.state === 'over' && !inSession.has(x.id) && x.minutes <= room - used);"]],
    must: [UPKEEP_WALK],
    rules: ['UP3 past the gap is never hidden'],
  },
  'a paused item is a candidate': {
    file: 'upkeep-properties.test.js',
    edits: [['src/upkeep.js', "  if (item.paused) return { state: 'paused', ...out };\n", '']],
    must: [UPKEEP_WALK],
    rules: ['UP1 within the budget'],
  },
  // Review L5: an item resumed counts from the day it is resumed.
  'a resumed item counts from its last done': {
    file: 'upkeep-properties.test.js',
    edits: [['src/upkeep-store.js', '  const counted = row.paused && !next.paused ? now : row.created_at;', '  const counted = row.created_at;']],
    must: [UPKEEP_WALK],
    rules: ['UP17 a resumed item counts from its resumption'],
    alone: 'UP17',
  },
  'an item never done counts from the day it was made': {
    file: 'upkeep.test.js',
    edits: [['src/upkeep.js', '  const counted = addDays(dayOf(item.created_at, rollover), -item.every_days);', '  const counted = dayOf(item.created_at, rollover);']],
    must: ['an item never done is due the day it is made and past its gap max − every days later'],
  },
  'days are counted as 24-hour spans': {
    file: 'upkeep.test.js',
    edits: [['src/upkeep.js', 'export const daysBetween = (a, b) => dayNumber(b) - dayNumber(a);', 'export const daysBetween = (a, b) => Math.floor((new Date(`${b}T00:00`) - new Date(`${a}T00:00`)) / DAY);']],
    must: ['across a daylight-saving change a day is a day'],
  },
  'a part named in part records a chore': {
    file: 'upkeep-properties.test.js',
    edits: [['src/upkeep.js', "    const whole = open.filter((x) => nameFit(plainWords(x.name), name) === 'whole');", "    const whole = open.filter((x) => ['whole', 'part'].includes(nameFit(plainWords(x.name), name)));"]],
    must: [UPKEEP_WALK],
    rules: ['UP9 named whole, by a verb of the list, every part'],
  },
  'any verb is accepted in form A': {
    file: 'upkeep-properties.test.js',
    edits: [['src/upkeep.js', '  const verb = VERBS.find((v) => said === v || said.startsWith(`${v} `)) ?? null;', "  const verb = VERBS.find((v) => said === v || said.startsWith(`${v} `)) ?? (first ? said.split(' ')[0] : null);"]],
    must: [UPKEEP_WALK],
    rules: ['UP9 named whole, by a verb of the list, every part'],
  },
  'a part that names nothing leaves the others recorded': {
    file: 'upkeep-properties.test.js',
    edits: [['src/intents.js', '  return fits.every((f) => f.length) ? { said, fits } : null;', '  return fits.some((f) => f.length) ? { said: { ...said, parts: said.parts.filter((p, i) => fits[i].length) }, fits: fits.filter((f) => f.length) } : null;']],
    must: [UPKEEP_WALK],
    rules: ['UP9 named whole, by a verb of the list, every part'],
  },
  'an item of the name wins over a task': {
    file: 'intents.test.js',
    edits: [
      ['src/intents.js', "  if (!said || (said.form === 'C' && said.parts.some((p) => tasksNamed(db, bare(p.name)).length))) return null;", '  if (!said) return null;'],
      ['src/intents.js', '    if (said.ref || tasksNamed(db, said.name, true).length) return intent;', "    if (intent === 'task_done' && !said.ref && choresNamed(db, sentence)) return 'upkeep_done';\n    if (said.ref || tasksNamed(db, said.name, true).length) return intent;"],
    ],
    must: ['Phase 10: a chore is said done when every part names one item whole; a task named whole wins'],
  },
  // Review M1: a chore said in form A or B is recorded whatever tasks exist.
  'a task of a chore\'s name stops form A or B': {
    file: 'upkeep-properties.test.js',
    edits: [['src/intents.js', "  if (!said || (said.form === 'C' && said.parts.some(", '  if (!said || (said.parts.some(']],
    must: [UPKEEP_WALK],
    rules: ['UP9 named whole, by a verb of the list, every part'],
    alone: 'UP9',
  },
  // Review M2: in the task forms, a task that holds the name in part keeps the sentence a thought.
  'a task holding the name in part does not stop the task forms': {
    file: 'upkeep-properties.test.js',
    edits: [['src/intents.js', "said.parts.some((p) => tasksNamed(db, bare(p.name)).length)", 'said.parts.some((p) => tasksNamed(db, p.name, true).length)']],
    must: [UPKEEP_WALK],
    rules: ['UP9 named whole, by a verb of the list, every part'],
    alone: 'UP9',
  },
  'the upkeep form is tried before the pattern table': {
    file: 'intents.test.js',
    edits: [['src/intents.js', "  return found ?? (upkeepSaid(sentence) ? 'upkeep_done' : null);", "  return (upkeepSaid(sentence) ? 'upkeep_done' : null) ?? found;"]],
    must: ['UP12: every existing sentence keeps its intent, with no item and with colliding items'],
  },
  'a chore done replans': {
    file: 'upkeep-properties.test.js',
    edits: [
      ['src/upkeep-store.js', "import { act } from './journal.js';", "import { act } from './journal.js';\nimport { replan } from './scheduler.js';"],
      ['src/upkeep-store.js', '    for (const x of write) done.run(at, now, x.id);\n  }, clock(deps, now));\n',
        "    for (const x of write) done.run(at, now, x.id);\n  }, clock(deps, now));\n  replan(db, 'upkeep.done', now, { getSettings: () => ({ horizonDays: 5 }), refreshSeries: () => 0, makeId: deps.makeId, emit: () => {} }, { inputsChanged: true });\n"],
    ],
    must: [UPKEEP_WALK],
    rules: ['UP8 the plan is untouched'],
  },
  'a chore said offline is dated now': {
    file: 'upkeep-properties.test.js',
    edits: [['src/intents.js', '  const at = Math.min(deps.capturedAt ?? deps.now, deps.now);', '  const at = deps.now;']],
    must: [UPKEEP_WALK],
    rules: ['UP14 said offline, dated when said'],
  },
  'a second done of the day writes': {
    file: 'upkeep-properties.test.js',
    edits: [['src/upkeep-store.js', '    if (x.last_done_at !== null && (at <= x.last_done_at || dayOf(at, rollover) === dayOf(x.last_done_at, rollover))) skipped.push(x.id);', '    if (x.last_done_at !== null && at <= x.last_done_at) skipped.push(x.id);']],
    must: [UPKEEP_WALK],
    rules: ['UP6 one act, the owner\'s, back whole'],
  },
  'low is any row of day_energy, not today\'s': {
    file: 'upkeep-properties.test.js',
    edits: [['src/energy-store.js', "db.prepare('SELECT said_at FROM day_energy WHERE day = ?').get(day);", "db.prepare('SELECT said_at FROM day_energy WHERE day <= ? ORDER BY day DESC').get(day);"]],
    must: [UPKEEP_WALK],
    rules: ['EN5 low ends with the owner\'s day, by itself'],
  },
  'low is the default': {
    file: 'energy-properties.test.js',
    edits: [['src/next-action.js', 'export function nextAction(input, plan, obligations, freedom, energy = {}) {', 'export function nextAction(input, plan, obligations, freedom, energy = { low: true }) {']],
    must: [ENERGY_CORPUS],
    rules: ['EN1 off is as before'],
  },
  'low is applied before rung 4': {
    file: 'energy-properties.test.js',
    edits: [['src/next-action.js', '  if (pressing.length && !plannedHard) {', '  if (pressing.length && !plannedHard && !low) {']],
    must: [ENERGY_CORPUS],
    rules: ['EN3 what is owed keeps its place'],
  },
  // Every task with a date is owed (obligations.js classOf), so the easy rule tests only the owed
  // class (the date's own test was removed after the review as covered). Here a dated block gives
  // way, owed or not.
  'a planned block with a date gives way': {
    file: 'energy-properties.test.js',
    edits: [['src/next-action.js', '!light(plannedNow) && !plannedOwed', '!light(plannedNow) && (plannedNow.deadline_ts != null || !plannedOwed)']],
    must: [ENERGY_CORPUS],
    rules: ['EN3 what is owed keeps its place'],
  },
  // Review M5: a block of rest, a meal or time with others never gives way on a tired day.
  'a block of rest gives way': {
    file: 'energy-properties.test.js',
    edits: [['src/next-action.js', " && !plannedOwed && !plannedRest\n", ' && !plannedOwed\n']],
    must: [ENERGY_CORPUS],
    rules: ['EN3 what is owed keeps its place'],
    alone: 'EN3',
  },
  'the planned task is dropped from the alternatives': {
    file: 'energy-properties.test.js',
    edits: [['src/next-action.js', 'alternatives: [block, ...alternativesTo(easy.id, first)', 'alternatives: [...alternativesTo(easy.id, first)']],
    must: [ENERGY_CORPUS],
    rules: ['EN7 the plan is one tap away'],
  },
  'everything is light': {
    file: 'energy-properties.test.js',
    edits: [['src/energy.js', '  return leftMinutes <= small;', '  return true || leftMinutes <= small;']],
    must: [ENERGY_CORPUS],
    rules: ['EN2 low puts light first', 'EN6 easy is real and is in the plan\'s input'],
  },
  // The last two edits only keep the answer whole for a task that cannot be done now (its until, now).
  'a light task is offered without being doable now': {
    file: 'energy-properties.test.js',
    edits: [
      ['src/next-action.js', "[{ term: 'fits_before', at: doable(task).until }]", "[{ term: 'fits_before', at: doable(task)?.until ?? now }]"],
      ['src/next-action.js', '    ? input.tasks.filter((t) => own(t) && light(t) && doable(t)).sort(tie)[0]', '    ? input.tasks.filter((t) => own(t) && light(t) && t.status !== \'done\').sort(tie)[0]'],
      ['src/next-action.js', "const asTask = (task, reason) => ({ kind: 'task', task_id: task.id, title: task.title, until: doable(task).until, minutes: minutesTo(doable(task).until), reason });",
        "const asTask = (task, reason) => ({ kind: 'task', task_id: task.id, title: task.title, until: doable(task)?.until ?? now, minutes: minutesTo(doable(task)?.until ?? now), reason });"],
    ],
    must: [ENERGY_CORPUS],
    rules: ['EN6 easy is real and is in the plan\'s input'],
  },
  'setting low replans': {
    file: 'upkeep-properties.test.js',
    edits: [
      ['src/energy-store.js', "import { act } from './journal.js';", "import { act } from './journal.js';\nimport { replan } from './scheduler.js';"],
      ['src/energy-store.js', "  }, { makeId: deps.makeId, now: () => now });\n  return { energy: readEnergy(db, now), journal };",
        "  }, { makeId: deps.makeId, now: () => now });\n  replan(db, 'energy.set', now, { getSettings: () => ({ horizonDays: 5 }), refreshSeries: () => 0, makeId: deps.makeId, emit: () => {} }, { inputsChanged: true });\n  return { energy: readEnergy(db, now), journal };"],
    ],
    must: [UPKEEP_WALK],
    rules: ['EN4 low moves nothing', 'UP8 the plan is untouched'],
  },
  '"I need a break" asks for an hour': {
    file: 'intents.test.js',
    edits: [['src/intents.js', '{ minutes: profileValues(db).recovery.minutes, limited: null }', '{ minutes: 60, limited: null }']],
    must: ['Phase 10: "I need a break" and "I\'m not ready" take the break\'s length from the profile'],
  },
  'the brief counts chores not done': {
    file: 'briefing.test.js',
    edits: [['src/upkeep.js', '  return `At home: ${names(today.done_today)} done.`;', '  return `At home: ${names(today.done_today)} done, ${today.session.length + today.past.length} not yet.`;']],
    must: ['Phase 10: an evening names what was done at home and never what was not'],
  },
  // ---------- Phase 11 (docs/superpowers/plans/2026-12-18-phase-11.md, "Mutations to add") ----------
  'the mean in place of the median': {
    file: 'learning.test.js',
    edits: [['src/learning.js', 'const median = values.length % 2 ? values[mid] : Math.round((values[mid - 1] + values[mid]) / 2);',
      'const median = mid >= 0 ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : 0;']],
    must: ['LR6: one extreme is nothing (300 seeds)'],
  },
  'four observations are evidence': {
    file: 'learning.test.js',
    edits: [['src/learning.js', 'export const MIN_OBSERVED = 5;', 'export const MIN_OBSERVED = 4;']],
    must: ['four finished tasks are no evidence; five are'],
  },
  'all history, not the newest twelve': {
    file: 'learning.test.js',
    edits: [['src/learning.js', '(a.task_id < b.task_id ? 1 : a.task_id > b.task_id ? -1 : 0)).slice(0, WINDOW);', '(a.task_id < b.task_id ? 1 : a.task_id > b.task_id ? -1 : 0));']],
    must: ['the newest twelve decide'],
  },
  'the step is rounded up': {
    file: 'learning.test.js',
    edits: [['src/learning.js', 'Math.max(0, Math.floor((median - 100) / STEP) * STEP)', 'Math.max(0, Math.ceil((median - 100) / STEP) * STEP)']],
    must: ['the table of medians and steps', 'LR7: no swing (300 seeds)'],
  },
  'a fall follows the step at once (no dead band)': {
    file: 'learning-simulation.test.js',
    edits: [['src/learning.js', '  if (evidence.median_x100 - 100 <= current - STEP) return evidence.step;\n  return current;', '  return evidence.step;']],
    must: ['S4: 1.5 times, at a step\'s edge: few changes, never two in a day, 25 or 50 after the first'],
  },
  'the percent is not capped': {
    file: 'learning.test.js',
    edits: [['src/learning.js', 'Math.min(MAX_PERCENT, Math.max(0, Math.floor((median - 100) / STEP) * STEP))', 'Math.max(0, Math.floor((median - 100) / STEP) * STEP)']],
    must: ['LR8: every percent is a step between 0 and 200, from evidence of at most twelve and at least five (300 seeds)'],
  },
  'the estimate is the task\'s now, not the first session\'s': {
    file: 'learning-simulation.test.js',
    edits: [['src/learning.js', 'ratio_x100: Math.round((100 * minutes) / first.estimate_minutes), minutes, estimate: first.estimate_minutes,',
      'ratio_x100: Math.round((100 * minutes) / task.duration_minutes), minutes, estimate: task.duration_minutes,']],
    must: ['S9: 1.6 times, with the estimate raised after each first session: as S2 (LR17)'],
  },
  // The minutes stay the counted ones for rule 3 (else no task would be an observation at all): the
  // ratio is made from the time between each session's start and end.
  'wall-clock time between start and end in place of minutes run': {
    file: 'learning-simulation.test.js',
    edits: [['src/learning.js', 'ratio_x100: Math.round((100 * minutes) / first.estimate_minutes),',
      'ratio_x100: Math.round((100 * kept.reduce((sum, s) => sum + (s.ended_at - s.started_at) / 60000, 0)) / first.estimate_minutes),']],
    must: ['S8: as estimated in running time, with pauses and interruptions that double the time on the clock: as S1'],
  },
  'a task with time reported by hand is an observation': {
    file: 'learning-properties.test.js',
    edits: [
      ['src/learning.js', ' || first.done_before_minutes !== 0) return null;', ') return null;'],
      ['src/learning.js', '  if (whole && (task.done_minutes ?? 0) !== minutes) return null;\n', ''],
    ],
    must: [LEARNING_WALK],
    rules: ['LR16 idle and paused time teach nothing'],
  },
  'a session that lapsed after going on by itself counts': {
    file: 'learning-properties.test.js',
    edits: [['src/learning.js', "  if (sessions.some((s) => s.ended_how === 'lapsed')) return null;\n", '']],
    must: [LEARNING_WALK],
    rules: ['LR16 idle and paused time teach nothing'],
  },
  // Review M4: the walk judges that a task that should teach does, the week's focus against its own
  // record, and the suggestion as true now.
  'a task needs an hour to teach': {
    file: 'learning-properties.test.js',
    edits: [['src/learning.js', '  if (minutes < LEAST_MINUTES) return null;', '  if (minutes < 60) return null;']],
    must: [LEARNING_WALK],
    rules: ['LR16 a task that should teach does'],
  },
  'the week\'s focus counts abandoned sessions': {
    file: 'learning-properties.test.js',
    edits: [['src/today.js', "FROM focus_sessions WHERE ended_how IS NOT 'abandoned' AND started_at > ? AND started_at <= ?\").get(from, now).ms;", "FROM focus_sessions WHERE started_at > ? AND started_at <= ?\").get(from, now).ms;"]],
    must: [LEARNING_WALK],
    rules: ['WK1 the week is the window'],
  },
  'the suggestion names the last task done': {
    file: 'learning-properties.test.js',
    edits: [['src/week.js', "if (date) return { term: 'suggest_date', task_id: date.task_id,", "if (date) return { term: 'suggest_date', task_id: f.done.at(-1)?.id ?? date.task_id,"]],
    must: [LEARNING_WALK],
    rules: ['WK3 the suggestion is true now'],
  },
  'a session that lapsed at its first end counts': {
    file: 'learning-properties.test.js',
    edits: [['src/learning.js', "  if (sessions.some((s) => s.ended_how === 'lapsed')) return null;", "  if (sessions.some((s) => s.ended_how === 'lapsed' && (s.continued_minutes ?? 0) > 0)) return null;"]],
    must: [LEARNING_WALK],
    rules: ['LR16 idle and paused time teach nothing'],
  },
  'an abandoned session\'s minutes count': {
    file: 'learning-store.test.js',
    edits: [['src/learning.js', "const kept = sessions.filter((s) => s.ended_how !== 'abandoned').sort(byStart);", 'const kept = [...sessions].sort(byStart);']],
    must: ['a task ticked done with no session, one reported by hand, one abandoned, one that lapsed after going on by itself: none counts'],
  },
  // The walk's first tick of a day comes before most of that day's work; work finished in the half
  // minute between the rollover and the tick is the store test's (the walk's LR5 rules judge it too,
  // but its groups seldom have their figures written on such a morning).
  'tasks finished today are read': {
    file: 'learning-store.test.js',
    edits: [['src/learning-store.js', 'readObservations(db, { before: daySpan(day, rollover).from })', 'readObservations(db, { before: now + 1 })']],
    must: ['work finished after the rollover, before the day\'s first tick, waits for the next day (rule 7)'],
  },
  // Review M1, L5: a change that leaves the margin in force as it was is written as a change, with its line.
  'a change that moves nothing in force has its line': {
    file: 'learning-store.test.js',
    edits: [['src/learning-store.js', '      if (next !== current && Math.max(margin, next) === Math.max(margin, current)) {', '      if (next !== current && margin < 0) {']],
    must: ['review M1: a rise that does not pass the stated margin is kept as bookkeeping: no line, and the brief and the week say nothing',
      'review L5: a fall that leaves the margin in force as it was writes no line, and the brief and the week say nothing'],
  },
  // Review M3: a project's Clear leaves the kind its tasks alone taught, which goes on applying to them.
  'Clear of a project leaves its kind': {
    file: 'learning-store.test.js',
    edits: [['src/learning-store.js', '        if ((byGroup.get(keyOf(\'context\', context)) ?? []).every(ofProject)) kinds.cleared.push(context);', '        if (row.percent < 0) kinds.cleared.push(context);']],
    must: ['review M3: Clear of a project also clears its kind where that was learned from its tasks alone, and the undo puts both back'],
  },
  'the working-out runs on every tick': {
    file: 'learning-properties.test.js',
    edits: [['src/learning-store.js', "  if (stored != null && day <= stored) return null;\n", '']],
    must: [LEARNING_WALK],
    rules: ['LR4 once a day, at its first tick'],
  },
  'a day moved back by the rollover is worked out again': {
    file: 'learning-store.test.js',
    edits: [['src/learning-store.js', '  if (stored != null && day <= stored) return null;', '  if (stored === day) return null;']],
    must: ['review L1: a rollover moved later after the working-out puts the owner back in the day before; that is not a new day'],
  },
  'the learned margin replaces the stated one (no max)': {
    file: 'learning-room.test.js',
    edits: [['src/learning.js', '  if (!row || row.percent <= margin) return { percent: margin, learned: null };', '  if (!row) return { percent: margin, learned: null };']],
    must: [LEARNING_ROOM],
    // Since review H1 a smaller learned margin cannot shorten what is said as allowed below the stated
    // one's start; it shows as a start made later, and as a row that differs with nothing in force.
    rules: ['LR2 a learned margin never makes the start later'],
  },
  'the learned margin is added to the walk of the latest start': {
    file: 'learning-room.test.js',
    edits: [['src/obligations.js', '  const exactNeed = (t) => left.get(t.id);', '  const exactNeed = (t) => left.get(t.id) + (marginFor ? margin.get(t.id) : 0);']],
    must: [LEARNING_ROOM],
    rules: ['LR3 the last call is the same'],
  },
  // Review H1: the stated margin is no longer walked beside a larger one, so the reading is made with
  // the larger margin alone: where it does not fit, the plan's own later block is said.
  'the stated walk is left out': {
    file: 'learning-room.test.js',
    edits: [
      ['src/obligations.js', '    if (margin.get(task.id) > stated.get(task.id)) atStated.set(task.id, walk(left.get(task.id) + stated.get(task.id)));\n', ''],
    ],
    must: [LEARNING_ROOM],
    rules: ['LR2 a learned margin never makes the start later'],
    alone: 'LR2 a learned margin never makes the start later',
  },
  // In the walk the tick plans first at the same instant, so a replan in the working-out stores nothing
  // new: the store test's plan is older than the tick.
  'the working-out replans': {
    file: 'learning-store.test.js',
    edits: [
      ['src/learning-store.js', "import { levelOf } from './autonomy.js';", "import { levelOf } from './autonomy.js';\nimport { replan } from './scheduler.js';"],
      ['src/learning-store.js', "  if (changes.length) deps.emit?.('learning.changed');", "  if (changes.length) deps.emit?.('learning.changed');\n  replan(db, 'learning.adjust', now, deps, { inputsChanged: true });"],
    ],
    must: ['no plan is stored and no block moves (LR3)'],
  },
  'the kind\'s row is used although the project has five that hold': {
    file: 'learning.test.js',
    edits: [['src/learning.js', "const row = (task.project_id ? find('project', task.project_id) : undefined) ?? (task.context ? find('context', task.context) : undefined);",
      "const row = (task.context ? find('context', task.context) : undefined) ?? (task.project_id ? find('project', task.project_id) : undefined);"]],
    must: ['a project with five that hold is not padded by its kind; one with none takes its kind\'s'],
  },
  'switched off, the rows are still used': {
    file: 'learning-simulation.test.js',
    edits: [['src/learning.js', '  if (!enabled) return { percent: margin, learned: null };\n', '']],
    must: ['S7: switched off in week three and on in week five'],
  },
  'Forget deletes the row and keeps no since': {
    file: 'learning-simulation.test.js',
    edits: [['src/learning-store.js', '      upsert(db, { scope, key, percent: 0, observed: 0, median_x100: 0, previous: row?.previous ?? null, changed_at: row?.changed_at ?? null, since: now, updated_at: now });',
      "      if (row) db.prepare('DELETE FROM learned WHERE scope = ? AND key = ?').run(scope, key);"]],
    must: ['S6: Forget in week four: the stated margin from that instant, 0 through four more, 50 the morning after the fifth'],
  },
  // A pure sentence cannot count tasks: the recount is the sentence saying the window it would count
  // over (twelve) in place of the count stored with the row.
  'the learned sentence recounts from the tasks now': {
    file: 'learning.test.js',
    edits: [['src/learning.js', 'when this was set on ${dayName(row.changed_at, when)}, the last ${row.observed} finished tasks', 'when this was set on ${dayName(row.changed_at, when)}, the last ${WINDOW} finished tasks']],
    must: ['LR14: every sentence keeps the word rules, and a learned sentence\'s figures are the row\'s, on the day it was set (300 seeds)'],
  },
  // The window and the chores are read in readWeekFacts (today.js): the test that reads them through
  // the database is today.test.js's; week.test.js's generated weeks are given their facts.
  'the week\'s window is the last seven owner\'s days': {
    file: 'today.test.js',
    edits: [['src/today.js', '  const from = now - WEEK_HOURS * 60 * MIN;', '  const from = Math.floor((now - 4 * 60 * MIN) / (24 * 60 * MIN)) * 24 * 60 * MIN + 4 * 60 * MIN - 6 * 24 * 60 * MIN;']],
    must: ['the week reads the 168 hours ending now: done, focus, dates, projects, home, learned, and today\'s caution'],
  },
  'the week counts dates not met': {
    file: 'week.test.js',
    edits: [['src/week.js', 'const met = f.dated.filter((t) => t.completed_at != null && t.completed_at <= t.deadline_ts).length;', 'const met = f.dated.length;']],
    must: ['WK1, WK2, WK4 and LR14 over 300 generated weeks', 'dates met: done at or before the date; a date not met is never counted'],
  },
  'two suggestions are said': {
    file: 'week.test.js',
    edits: [['src/week.js', "  const spoken = [...said, ...(suggestion ? [suggestion.said] : [])].join(' ') || EMPTY_WEEK;",
      "  const second = suggestion ? suggestionOf({ ...f, caution: [], overload: f.overload && suggestion.term !== 'overload' }) : null;\n  const spoken = [...said, ...(suggestion ? [suggestion.said] : []), ...(second && second.term !== suggestion.term ? [second.said] : [])].join(' ') || EMPTY_WEEK;"]],
    must: ['each suggestion, and the first that applies is the one'],
  },
  'the week counts each time a chore was done, from the journal': {
    file: 'today.test.js',
    edits: [['src/today.js', "const home = db.prepare('SELECT COUNT(*) AS n FROM upkeep_items WHERE last_done_at > ? AND last_done_at <= ?').get(from, now).n;",
      "const home = db.prepare(\"SELECT COUNT(*) AS n FROM journal WHERE verb = 'upkeep.done' AND ts > ? AND ts <= ?\").get(from, now).n;"]],
    must: ['the week reads the 168 hours ending now: done, focus, dates, projects, home, learned, and today\'s caution'],
  },
  '"growing" is said of a project nearly done': {
    file: 'portfolio.test.js',
    edits: [['src/portfolio.js', "  } else if (!out.some((m) => m.kind === 'nearly_done') && added >= GROWING_ADDED", '  } else if (added >= GROWING_ADDED']],
    must: ['nearly done is never growing; either new mark stands beside one of the first four'],
  },
  // Phase 12a (Task 8): where events are and the ways there remembered. The walk
  // (places-properties.test.js) and the corpus file (places-room.test.js) judge their rules inside one
  // test; each such mutation names the rule its failure must name.
  'an unknown place gets 30 minutes': {
    file: 'places-properties.test.js',
    edits: [['src/places.js', "  return { before_minutes: 0, after_minutes: 0, from: null, key, label: null, known: false };", "  return { before_minutes: 30, after_minutes: 0, from: null, key, label: null, known: false };"]],
    must: [WALK_12A],
    rules: ['PL2 a way is the owner\'s number'],
    alone: 'PL2',
  },
  'the place\'s number overrides a stated one': {
    file: 'places.test.js',
    edits: [['src/places.js', '  if (event.travel_set || before > 0 || after > 0 || !place) {',
      "  if (row) return { before_minutes: row.before_minutes, after_minutes: row.after_minutes, from: 'place', key, label, known: true };\n  if (event.travel_set || before > 0 || after > 0 || !place) {"]],
    must: ['wayOf: stated wins; a place when not stated; nothing when unknown, and it says so (PL3)'],
  },
  'a later statement overwrites the place': {
    file: 'places-simulation.test.js',
    edits: [['src/places-store.js', "  const row = db.prepare('SELECT * FROM places WHERE key = ?').get(key);\n  if (row) {", "  const row = db.prepare('SELECT * FROM places WHERE key = ?').get(key);\n  if (row && !row) {"],
      ['src/places-store.js', "db.prepare('INSERT INTO places (key, label", "db.prepare('INSERT OR REPLACE INTO places (key, label"]],
    must: ['W1: travel typed in six weeks = the places met + the one-off + the one change; every other located event had its way with nothing typed',
      'W4: the one-off number stayed on its event; the next event at that place had the place\'s number'],
  },
  'any body with travel fields counts as a statement': {
    file: 'places-properties.test.js',
    edits: [['src/places-store.js', 'TRAVEL.some((k) => body[k] !== undefined && body[k] !== (existing[k] ?? 0))', 'TRAVEL.some((k) => body[k] !== undefined)']],
    must: [WALK_12A],
    rules: ['PL15 an older page teaches nothing'],
    alone: 'PL15',
  },
  'keys match by prefix': {
    file: 'places.test.js',
    edits: [['src/places.js', '  const row = key === null ? undefined : places.get(key);', '  const row = key === null ? undefined : places.get(key) ?? [...places.values()].find((p) => key.startsWith(p.key));']],
    must: ['PL16 in the way: a remembered number goes to its own key only, never to a key it begins'],
  },
  'the key is not folded for case': {
    file: 'places.test.js',
    edits: [['src/places.js', "clean.normalize('NFKC').toLowerCase().replace(", "clean.normalize('NFKC').replace("]],
    must: ['the fixture table: sixty made-up locations and their keys, equal exactly where the table says (PL16)'],
  },
  '"home" and a URL are places': {
    file: 'places.test.js',
    edits: [['src/places.js', "  if (key === null || key.includes('://') || key.startsWith('www.') || NOT_PLACES.includes(key)) return null;", '  if (key === null) return null;']],
    must: ['a URL, an online word and "home" are not places: the table'],
  },
  'a way is copied into the event\'s columns when the place is taught': {
    file: 'places-properties.test.js',
    edits: [['src/places-store.js', '  const also = eventsAt(db, key, now).filter((e) => e.id !== event.id && !e.travel_set).length;',
      "  for (const e of eventsAt(db, key, now)) if (!e.travel_set) db.prepare('UPDATE events SET travel_before_minutes = ?, travel_after_minutes = ? WHERE id = ?').run(made.before_minutes, made.after_minutes, e.id);\n  const also = eventsAt(db, key, now).filter((e) => e.id !== event.id && !e.travel_set).length;"]],
    must: [WALK_12A],
    rules: ['PL2 a way is the owner\'s number'],
    alone: 'PL2',
  },
  // PL12 is judged in places-privacy.test.js (the scan of every table), not in places.test.js.
  'a clear leaves the journal\'s images': {
    file: 'component/places-privacy.test.js',
    edits: [['src/places-store.js', '    scrub(db, keys, locations);\n', '']],
    must: [PL12],
  },
  'the switch off stops storing and keeps what is stored': {
    file: 'component/places-privacy.test.js',
    edits: [['src/places-store.js', "      for (const key of keys) remove.run(key);\n      if (locations) {\n        db.prepare('UPDATE events SET location = NULL WHERE location IS NOT NULL').run();",
      "      if (!locations) for (const key of keys) remove.run(key);\n      if (locations) {"],
    ['src/places-store.js', '    scrub(db, keys, locations);\n', '    if (!locations) scrub(db, keys, locations);\n']],
    must: [PL12],
  },
  // Off always clears (review): through the profile as through the page's switch.
  'the profile\'s switch off clears nothing': {
    file: 'component/places.test.js',
    edits: [['src/routes/profile.js', '        if (wasKept && !profileValues(db).places.enabled) cleared = clearPlaces(req);\n', '']],
    must: ['the switch turned off through the profile leaves nothing stored'],
  },
  'the location is added to a nudge\'s detail': {
    file: 'places-properties.test.js',
    edits: [['src/nudge-store.js', "(t.term === 'leave_by' ? { ...t, remembered: true } : t)", "(t.term === 'leave_by' ? { ...t, remembered: true, where: db.prepare('SELECT location FROM events WHERE id = ?').get(w.subject.id).location } : t)"],
      ['src/nudge-words.js', "${leave.remembered ? ', as last time' : ''}", "${leave.where ? ` to ${leave.where}` : ''}${leave.remembered ? ', as last time' : ''}"]],
    must: [WALK_12A],
    rules: ['PL10 the text goes nowhere'],
    alone: 'PL10',
  },
  '"as last time" is said for a typed way': {
    file: 'nudge-words.test.js',
    edits: [['src/nudge-words.js', "${leave.remembered ? ', as last time' : ''}", ", as last time"]],
    must: ['a remembered way: the detail says "as last time"; a typed one does not; neither the body nor the title changes (Phase 12a, PL17)'],
  },
  'a location with no way makes the leave a departure': {
    file: 'places-properties.test.js',
    edits: [['src/nudge-store.js', '  if (!leaving.length) return wanted;\n  const ways = waysNow(db);',
      "  const ways = waysNow(db);\n  wanted = wanted.map((w) => (w.kind === 'leave' && w.subject?.type === 'event' && ways.get(w.subject.id)?.known === false ? { ...w, level: 2 } : w));\n  if (!leaving.length) return wanted;"]],
    must: [WALK_12A],
    rules: ['PL7 never louder on a guess'],
    alone: 'PL7',
  },
  'same place back to back keeps both ways': {
    file: 'places.test.js',
    edits: [['src/places.js', "        ways.set(a.id, { ...ways.get(a.id), after_minutes: 0 });\n        ways.set(b.id, { ...ways.get(b.id), before_minutes: 0 });\n", '']],
    must: ['PL9: the first way there and the last way back stay; at 60 minutes they are shared, at 61 not; stated pairs keep theirs'],
  },
  'the same-place rule also drops a stated way': {
    file: 'places.test.js',
    edits: [['src/places.js', "    if (way.from !== 'place') continue;", '    if (way.from === null) continue;']],
    must: ['PL9: the first way there and the last way back stay; at 60 minutes they are shared, at 61 not; stated pairs keep theirs'],
  },
  'a sync that changes a location leaves the stated number behind': {
    file: 'component/sources.test.js',
    edits: [['src/sync-apply.js', '      const travel = old ?? moved;',
      '      const was = old ?? moved;\n      const travel = was && placeKey(was.location) !== null && placeKey(location) !== null && placeKey(was.location) !== placeKey(location) ? undefined : was;']],
    must: ['a number the owner typed survives a respelling, a relocation, and TBD → an address'],
  },
  // Through the server a sync always replans (index.js), and a relocation that moves a way moves
  // blocks, so S-23's count of plans cannot see this: the shape decides only whether that replan's
  // issues are compared exactly. The walk replans only when the sync says it changed something, as a
  // caller of applySync may, and finds work planned inside the new way (PL5).
  'the sync\'s shape ignores location': {
    file: 'places-properties.test.js',
    edits: [['src/sync-apply.js', ', notGoing(r), placeKey(r.location)]', ', notGoing(r)]']],
    must: [WALK_12A],
    rules: ['PL5 nothing is planned inside a way'],
    alone: 'PL5',
  },
  // A cache of the ways, kept while the same events are read: a statement, a set or a clear is not
  // seen until an event comes or goes.
  'the ways are read on a tick from a cache': {
    file: 'places-properties.test.js',
    edits: [['src/scheduler.js', '  const ways = waysOf(events, placesInUse(db));',
      "  const seen = events.map((e) => e.id).join();\n  if (seen !== WAYS_CACHE.seen) Object.assign(WAYS_CACHE, { seen, ways: waysOf(events, placesInUse(db)) });\n  const { ways } = WAYS_CACHE;"],
    ['src/scheduler.js', 'function eventTravel(events, ways) {', 'const WAYS_CACHE = {};\nfunction eventTravel(events, ways) {']],
    must: [WALK_12A],
    rules: ['PL4 a way changes only at its three moments'],
    alone: 'PL4',
  },
  'travel is added to the events handed to the planner': {
    file: 'places-room.test.js',
    edits: [['src/scheduler.js', '    events: events.map(({ travel_before_minutes: _b, travel_after_minutes: _a, location: _l, travel_set: _s, ...e }) => e),',
      '    events: events.map(({ location: _l, travel_set: _s, ...e }) => ({ ...e, travel_before_minutes: ways.get(e.id).before_minutes, travel_after_minutes: ways.get(e.id).after_minutes })),']],
    must: [ROOM_12A],
    rules: ['PL1 nothing remembered, nothing different'],
    alone: 'PL1',
  },
  // PL6a: the input from a database with the ways remembered is the twin's with them typed; a planner
  // input that reads no remembered way differs wherever a case has one.
  'the planner\'s input reads no remembered way': {
    file: 'places-room.test.js',
    edits: [['src/scheduler.js', '  const ways = waysOf(events, placesInUse(db));', '  const ways = waysOf(events, new Map());']],
    must: [ROOM_12A],
    rules: ['PL6a remembered equals typed'],
    alone: 'PL6a',
  },
  'an unattended event\'s place is hinted': {
    file: 'today.test.js',
    edits: [['src/scheduler.js', '...eventTravel(events, ways)],',
      "...eventTravel(db.prepare('SELECT id, start_ts, end_ts, travel_before_minutes, travel_after_minutes, location, travel_set FROM events WHERE all_day = 0').all(), waysOf(db.prepare('SELECT id, start_ts, end_ts, travel_before_minutes, travel_after_minutes, location, travel_set FROM events WHERE all_day = 0').all(), placesInUse(db)))],"]],
    must: ['an event not attended has no way and no hint'],
  },
  // ---------- Phase 12b: signals (B7), S1 to S18 ----------
  'S1 one device starts the day': {
    file: 'signals-properties.test.js',
    edits: [['src/signals.js', '  let best = null;\n  for (let i = 0; i < ev.length; i++) {', '  let best = ev.length === 1 ? { later: ev[0].since, keys: [ev[0].key] } : null;\n  for (let i = 0; i < ev.length; i++) {']],
    must: [SIGNALS_WALK],
    rules: ['SG4 two devices to start'],
    alone: 'SG4',
  },
  'S2 the phone\'s two keys count as two devices': {
    file: 'signals-simulation.test.js',
    edits: [['src/signals.js', 'if (a.device === b.device || Math.abs(a.since - b.since) > AGREE_MS) continue;', 'if (Math.abs(a.since - b.since) > AGREE_MS) continue;']],
    must: [SIGNALS_SIM],
  },
  'S3 a refresh counts as a change': {
    file: 'signals.test.js',
    edits: [['src/signals.js', '&& r.since >= now - AGREE_MS && r.since <= now + AHEAD_MS)', '&& r.observed_at >= now - AGREE_MS && r.observed_at <= now + AHEAD_MS)']],
    must: ['a first reading, a refresh and a change older than twenty minutes are never evidence'],
  },
  'S4 a first reading counts as a change': {
    file: 'signals-properties.test.js',
    edits: [['src/signals.js', "changed: 0, doubted: 0 }, outcome: 'accepted' };", "changed: 1, doubted: 0 }, outcome: 'accepted' };"]],
    must: [SIGNALS_WALK],
    rules: ['SG1 silent or stale is no sensor'],
    alone: 'SG1',
  },
  'S5 a sensor\'s start survives the owner\'s': {
    file: 'signals-properties.test.js',
    edits: [['src/day.js', 'if (existing?.start_source === SIGNALS_SOURCE && START_SOURCES.includes(source)) {', "if (existing?.start_source === SIGNALS_SOURCE && START_SOURCES.includes(source) && source === 'never') {"]],
    must: [SIGNALS_WALK],
    rules: ['SG5 the owner outranks; a doubt holds'],
    alone: 'SG5',
  },
  'S6 the once-a-day mark is not written': {
    file: 'signals-properties.test.js',
    edits: [['src/signals-store.js', "    setKv(db, 'signals_start_day', day);\n", '']],
    must: [SIGNALS_WALK],
    rules: ['SG11 once a day'],
    alone: 'SG11',
  },
  'S7 the waking hours are ignored': {
    file: 'signals-simulation.test.js',
    edits: [['src/signals-store.js', '  if (found.at < from || found.at > to) return null;\n', '']],
    must: [SIGNALS_SIM],
  },
  'S8 a start with day shape off': {
    file: 'signals-properties.test.js',
    edits: [['src/signals-store.js', '  if (!profile.signals.startDay || profile.day_shape !== true) return null;', '  if (!profile.signals.startDay) return null;']],
    must: [SIGNALS_WALK],
    rules: ['SG1 silent or stale is no sensor'],
    alone: 'SG1',
  },
  'S9 the speaker reads a stale away': {
    file: 'nudge-store.test.js',
    edits: [['src/signals-read.js', "return Boolean(row && row.value === 'away' && isFresh(row, now));", "return Boolean(row && row.value === 'away');"]],
    must: ['away and stale, away and doubted, home: spoken (Phase 12b)'],
  },
  'S10 the reply holds the readings': {
    file: 'component/signals.test.js',
    edits: [['src/signals-store.js', '  return { ok: true, ...counts, ...(dry ? { dry: true } : {}) };', '  return { ok: true, ...counts, ...(dry ? { dry: true } : {}), readings: readSignals(db) };']],
    must: ['SG8: with a start made and presence away, no outward surface holds a key name, and the token is told two counts'],
  },
  'S11 a signals token reaches /api/status': {
    file: 'component/signals.test.js',
    edits: [['src/auth.js', "  ['GET /status', ['read']],", "  ['GET /status', ['read', 'signals']],"]],
    must: ['a token with only signals gets 403 from every route of the table but one'],
  },
  'S12 That\'s wrong is lifted by a refresh': {
    file: 'signals-properties.test.js',
    edits: [['src/signals.js', "  if (row.value === entry.value) return { row: { ...row, ...heard }, outcome: 'accepted' };", "  if (row.value === entry.value) return { row: { ...row, ...heard, doubted: 0 }, outcome: 'accepted' };"]],
    must: [SIGNALS_WALK],
    rules: ['SG5 the owner outranks; a doubt holds'],
    alone: 'SG5',
  },
  'S13 a refused entry stores the others': {
    file: 'signals-store.test.js',
    edits: [['src/signals-store.js', '  if (checked.fields) throw new SignalError(checked.fields);\n  const { entries, dry } = checked;',
      '  const { entries = [], dry } = checked.fields ? validate({ signals: (Array.isArray(body?.signals) ? body.signals : []).filter((e) => !validate({ signals: [e] }).fields) }) : checked;'],
    ['src/signals-store.js', '  if (!dry) {\n    try {\n', '  if (checked.fields) throw new SignalError(checked.fields);\n  if (!dry) {\n    try {\n']],
    must: ['a request is stored whole or not at all'],
  },
  'S14 a signal starts a day the owner started': {
    file: 'signals-properties.test.js',
    edits: [['src/signals-store.js', "  if (db.prepare('SELECT 1 FROM day_state WHERE day = ?').get(day)) return null;\n", ''],
      ['src/day.js', 'if (existing?.start_source === SIGNALS_SOURCE && START_SOURCES.includes(source)) {', 'if (existing && (existing.start_source === SIGNALS_SOURCE ? START_SOURCES.includes(source) : source === SIGNALS_SOURCE)) {']],
    must: [SIGNALS_WALK],
    rules: ['SG5 the owner outranks; a doubt holds'],
    alone: 'SG5',
  },
  'S15 presence also withholds the phone\'s nudge': {
    file: 'signals-properties.test.js',
    edits: [['src/nudge-store.js', '    if (!routeFor(db, ch, byId.get(id), quiet)) continue;', '    if (!routeFor(db, ch, byId.get(id), quiet) || speakerContext().away) continue;']],
    must: [SIGNALS_WALK],
    rules: ['SG3c never louder'],
    alone: 'SG3c',
  },
  'S19 the speaker ignores away': {
    file: 'signals-properties.test.js',
    edits: [['src/nudge-store.js', '  const speakerContext = () => (speakerCtx ??= { ...context, away: awayNow(db, now) });', '  const speakerContext = () => (speakerCtx ??= { ...context, away: false });']],
    must: [SIGNALS_WALK],
    rules: ['SG3c never louder'],
    alone: 'SG3c',
  },
  'S16 the start is judged on the tick too': {
    file: 'signals-properties.test.js',
    edits: [['src/signals-store.js', 'export function pruneSignals(db, now) {\n',
      'export function pruneSignals(db, now, deps = { getSettings: () => ({ horizonDays: 5 }), refreshSeries: () => 0, makeId: () => `tick${Math.random()}`, emit: () => {} }) {\n  judgeStart(db, now, deps);\n']],
    must: [SIGNALS_WALK],
    rules: ['SG3a a step with no request changed the day'],
    alone: 'SG3a',
  },
  'S17 dry stores': {
    file: 'signals-store.test.js',
    edits: [['src/signals-store.js', "      if (outcome === 'accepted' && !dry) write.run(row);", "      if (outcome === 'accepted') write.run(row);"]],
    must: ['dry stores nothing and counts the same'],
  },
  'S18 the hourly job deletes at expiry, not a week after': {
    file: 'signals-store.test.js',
    edits: [['src/signals-store.js', 'run(now - KEPT_AFTER_MS).changes', 'run(now).changes']],
    must: ['pruned a week after expiry, not before'],
  },
  // Phase 14: each mutation of the plan's table, run once, alone.
  'P14 S-1 a log line prints the error\'s message': {
    file: 'component/log-privacy.test.js',
    edits: [['src/index.js', "  console.warn('request failed:', err.name);\n  const status = err.status ?? 500;", "  console.warn('request failed:', err.message);\n  const status = err.status ?? 500;"]],
    must: ['the marker, sent every way to every route, is in no line the server wrote; each failure wrote one line, with a kind'],
  },
  'P14 S-2 a POST with no content type is let through': {
    file: 'component/cross-site.test.js',
    edits: [['src/cross-site.js', "  if (type === undefined || type === '') return true;", "  if (type === undefined || type === '') return false;"]],
    must: ['CS1: a form post from another site changes nothing, on every route; the twin: Flow\'s own page\'s request is let through'],
  },
  'P14 S-3 the gate lets two run': {
    file: 'one-at-a-time.test.js',
    edits: [['src/one-at-a-time.js', '      const run = tail.then(() => {', '      const run = Promise.resolve().then(() => {']],
    must: ['two tasks never run together'],
  },
  'P14 R-1 over the cap, lines past 7 days go': {
    file: 'retention-properties.test.js',
    edits: [['src/journal.js', '.run(now - Math.max(IMAGES_KEPT_MS, 28 * 24 * 60 * 60 * 1000), excess)).changes;', '.run(now - IMAGES_KEPT_MS, excess)).changes;']],
    must: ['the day\'s deletes over the corpus (seeds 1 to 200): the floor, the readings, the owner\'s rows, undo, a second run, and the copy'],
    messages: ['RT1: '],
  },
  'P14 R-2 what Flow said is deleted 27 days after its time': {
    file: 'retention-properties.test.js',
    edits: [['src/nudge-store.js', 'export const PRUNE_AFTER_MS = 90 * DAY;', 'export const PRUNE_AFTER_MS = 27 * DAY;']],
    must: ['the day\'s deletes over the corpus (seeds 1 to 200): the floor, the readings, the owner\'s rows, undo, a second run, and the copy'],
    messages: ['RT1: ', 'RT2: '],
  },
  'P14 B-1 a copy is kept without being checked': {
    file: 'backup.test.js',
    edits: [['src/backup.js', '      if (!checkCopy(part, { maxBytes }).ok) {', '      if (false) {']],
    must: ['a copy that does not check is removed and the seven before it stay'],
  },
  'P14 B-2 the oldest copies are removed before the new one is checked': {
    file: 'backup-properties.test.js',
    edits: [['src/backup.js', '      await copy(db, part);', '      for (const old of dailyCopies(dir).slice(DAILY_KEPT - 1)) fs.rmSync(path.join(dir, old.name));\n      await copy(db, part);']],
    must: ['the day\'s copy over 30 seeds × 40 days: the copy is the database, a good copy is never lost to a bad one, seven at most, one message per run without a copy'],
    messages: ['BK2: '],
  },
  'P14 B-3 the removal also takes flow-pre files': {
    file: 'backup-properties.test.js',
    edits: [['src/backup.js', '.slice(DAILY_KEPT - 1)) fs.rmSync(path.join(dir, old.name));', '.slice(DAILY_KEPT - 1)) fs.rmSync(path.join(dir, old.name));\n        for (const f of fs.readdirSync(dir).filter((n) => n.startsWith(\'flow-pre-\'))) fs.rmSync(path.join(dir, f));']],
    must: ['the day\'s copy over 30 seeds × 40 days: the copy is the database, a good copy is never lost to a bad one, seven at most, one message per run without a copy'],
    messages: ['BK3: '],
  },
  'P14 RS-1 the old -wal is left in place': {
    file: 'restore.test.js',
    edits: [['scripts/restore.mjs', "const FILES = ['flow.db', 'flow.db-wal', 'flow.db-shm'];", "const FILES = ['flow.db', 'flow.db-shm'];"]],
    must: ['a stale -wal beside the old database is moved with it, and none is beside the new one'],
  },
  'P14 RS-2 a copy of a newer schema is accepted': {
    file: 'restore.test.js',
    edits: [['scripts/restore.mjs', '    : checked.schema > latest ?', '    : false ?']],
    must: ['rule 2: a file that is not a Flow database, or one of a newer schema, is refused and nothing is touched'],
  },
  'P14 RS-3 the copy\'s -wal is not taken': {
    file: 'restore.test.js',
    edits: [['scripts/restore.mjs', "    if (fs.statSync(`${copy}-wal`, { throwIfNoEntry: false })?.size > 0) fs.copyFileSync(`${copy}-wal`, `${staging}-wal`);\n", '']],
    must: ['a copy with unmerged changes beside it (-wal) is put back with them'],
  },
  'P14 D-1 a day before the one done is skipped': {
    file: 'component/startup.test.js',
    edits: [['src/index.js', '  if (done === day) return;', '  if (done != null && day <= done) return;']],
    must: ['after one start with the clock far ahead, the day\'s job runs again on the right day'],
  },
  'P14 X-1 calendar_sources.password is exported': {
    file: 'export.test.js',
    edits: [['src/export.js', "omit: ['url', 'username', 'password', 'last_error']", "omit: ['url', 'username', 'last_error']"]],
    must: ['X-never: no secret is in the file; the twin: everything of mine is, once per row (60 seeded databases)'],
  },
  'P14 X-2 a table is skipped without being listed': {
    file: 'export.test.js',
    edits: [['src/export.js', '  day_energy: WHOLE,\n', '']],
    must: ['every table of the schema is in TABLES, and TABLES names no table the schema lacks', 'X-never: no secret is in the file; the twin: everything of mine is, once per row (60 seeded databases)'],
  },
  'P14 X-3 a read token may call the export': {
    file: 'component/export.test.js',
    edits: [['src/auth.js', "  ['GET /status', ['read']],\n", "  ['GET /status', ['read']],\n  ['GET /export', ['read']],\n"]],
    must: ['a token of each scope is refused; nobody is refused'],
  },
  'P14 T-1 a firm now counts for kept_blocks_cost': {
    file: 'triggers.test.js',
    edits: [['src/triggers.js', 'if (latest?.now === true && latest.firm === false) cost += 1;', 'if (latest?.now === true) cost += 1;']],
    must: ['kept_blocks_cost (T1): a firm now is not counted; a last call that was not now is not counted'],
  },
};
