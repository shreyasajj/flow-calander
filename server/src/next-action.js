// The one next action — pure, like plan.js: reads no clock and touches no database. One fixed rule
// read top to bottom over the stored plan, its input, the obligations and freedom; no weights
// (docs/SCHEDULING.md §9 "The next action").
import { areaLists, mergeIntervals, taskOrder } from './plan.js';
import { classOf, isOwed, leftAt, windowsOf, minus } from './obligations.js';
import { boundaries, breakAt, travelBefore, workableAt } from './freedom.js';
import { lightOf } from './energy.js';

const MIN = 60 * 1000;
/** A leaving time this close is time to get ready. */
const LEAVE_SOON_MS = 15 * MIN;
/** A block that ended this long ago still sets the project a tie goes to. */
const RECENT_MS = 15 * MIN;

/** Every reason a recommendation may give, each with the fields its words need. */
export const TERMS = ['event_now', 'leave_by', 'break_due', 'sleep', 'at_risk', 'past_recommended_start', 'deadline', 'planned_now',
  'planned_next', 'in_progress', 'asap', 'continues_project', 'fits_before', 'time_is_yours', 'work_hours', 'nothing_fits', 'in_session', 'paused', 'easy_now'];

const covers = (x, at) => x.start_ts <= at && at < x.end_ts;
const fixedWork = (input) => windowsOf(input).filter((w) => w.area === 'work' && !w.discretionary);

/**
 * The one thing to do now. → { kind: 'event'|'prepare'|'rest'|'task'|'free'|'idle', task_id?,
 * event_id?, title, until, minutes, reason: [term, …] (one or two), alternatives: [same without
 * alternatives] (at most two) }. The first rung that applies decides:
 * 1 an event covers now; 2 on the way to an event or a pin, or its leaving time within 15 minutes;
 * 2½ a focus session holds its time (input.session): its task, until the earlier of its until and
 * the next boundary the owner cannot move (`in_session`, or `paused` with `since`), and what the rule
 * would otherwise have said first as its first alternative; 3 a break of the plan; (the night); 4 an obligation that can be done now and is at risk, behind or
 * due to start (hard before soft; behind, then at risk, each by date; then due to start by the
 * latest start) — before a block of the plan running now for something owed, only a hard date the
 * plan cannot meet, and nothing while that block is itself of a hard date (the plan is not
 * interrupted for another); 5 the
 * planned block that covers now, if its task has work left and can be worked on here (however
 * little of the block is left, and even past its date); 6 in fixed work hours with nothing planned now, the work
 * task with the earliest planned start, else idle until the window ends, the next boundary or the
 * next block of the plan (then named: `planned_next`), whichever comes first; 7 own time with
 * nothing planned now: free.
 * A task can be done now when now is in its workable time (a personal one never in fixed work
 * hours; a date that has passed does not stop it), it has work left, and its minimum block ends
 * before the end of its stretch and the next boundary the owner cannot move (an event, a pin, work
 * hours, bedtime): another obligation's recommended start is not one, so the answer does not flip
 * as the clock nears it; one short of its date (at risk or behind) needs no more than a minute. Its `until` is the first of those, its date, and the next obligation's
 * start or planned block of another dated task (a soft one's never ends a hard one).
 * Ties between tasks: the project of the block covering now or just ended, the earlier planned
 * start, the planner's taskOrder (which ends on id).
 * Phase 10, `energy` = { low, small? } (a tired day; small: the profile's small task): with low, a
 * light task (energy.js lightOf, on what is left of it) is put first among what could be started;
 * the block planned now gives way to one (`easy_now`, the block the first alternative) unless it is
 * light itself, has a date, is owed, or is rest, a meal or time with others (classOf 'rest'); in fixed work hours with nothing planned, light work comes
 * first. Rungs 1 to 4 are unchanged. With low false or absent, the answer is what it was.
 */
export function nextAction(input, plan, obligations, freedom, energy = {}) {
  const { now } = input;
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  const minutesTo = (until) => (until === null ? null : Math.max(0, Math.round((until - now) / MIN)));
  const say = (fields, reason, alternatives = []) => ({ ...fields, minutes: minutesTo(fields.until), reason, alternatives });
  const inWork = fixedWork(input).some((w) => covers(w, now));

  // 1. In an event.
  const event = input.events.filter((e) => covers(e, now)).sort((a, b) => b.end_ts - a.end_ts)[0];
  if (event) return say({ kind: 'event', event_id: event.id, title: event.title, until: event.end_ts }, [{ term: 'event_now', end_ts: event.end_ts }]);

  // 2. On the way, or time to leave.
  const all = boundaries(input, plan, obligations);
  const way = travelBefore(input, plan, now);
  if (way) {
    const target = way.event_id ? input.events.find((e) => e.id === way.event_id) : null;
    const task = way.task_id ? taskById.get(way.task_id) : null;
    const until = target && target.start_ts >= way.end_ts ? target.start_ts : way.end_ts;
    const fields = target ? { event_id: target.id, title: target.title } : task ? { task_id: task.id, title: task.title } : { title: null };
    return say({ kind: 'prepare', ...fields, until }, [{ term: 'leave_by', at: now, start_ts: until }]);
  }
  const leave = all.find((b) => (b.kind === 'event' || b.kind === 'pin') && b.at - now <= LEAVE_SOON_MS);
  if (leave) {
    const start = leave.kind === 'event' ? input.events.find((e) => e.id === leave.id).start_ts : plan.blocks.find((b) => b.id === leave.id).start_ts;
    const fields = leave.kind === 'event' ? { event_id: leave.id } : { task_id: plan.blocks.find((b) => b.id === leave.id).task_id };
    return say({ kind: 'prepare', ...fields, title: leave.title, until: start }, [{ term: 'leave_by', at: leave.at, start_ts: start }]);
  }

  // 2½. In a focus session: its task, whatever else the rule would say (that is its first alternative).
  const session = input.session && input.session.until > now ? taskById.get(input.session.task_id) && input.session : null;
  if (session) {
    const task = taskById.get(session.task_id);
    const firm = boundaries(input, plan, obligations, { except: task.id }).find((b) => b.firm && b.kind !== 'obligation' && b.kind !== 'planned');
    const until = Math.min(session.until, firm?.at ?? Infinity);
    const { alternatives: _a, ...other } = nextAction({ ...input, session: undefined }, plan, obligations, freedom, energy);
    const reason = session.state === 'paused' ? [{ term: 'paused', since: session.paused_at }] : [{ term: 'in_session', until }];
    return say({ kind: 'task', task_id: task.id, title: task.title, until }, reason, other.task_id === task.id ? [] : [other]);
  }

  // 3. A break, or the night.
  const rest = breakAt(plan, now);
  if (rest) return say({ kind: 'rest', title: null, until: rest.end_ts }, [{ term: 'break_due', end_ts: rest.end_ts }]);
  const night = (input.busy ?? []).find((x) => x.type === 'sleep' && covers(x, now));
  if (night) return say({ kind: 'rest', title: null, until: night.end_ts }, [{ term: 'sleep', end_ts: night.end_ts }]);

  const areas = areaLists(windowsOf(input));
  const { doable, untilFor } = doableRule(input, plan, obligations);

  const { current, nextBlock, carried, plannedStart, tie } = tiesOf(input, plan);
  // A tired day: light before other, then the ties (with low off, the ties alone).
  const low = energy.low === true;
  const light = lightRule(input, plan, energy);
  const order = low ? (a, b) => light(b) - light(a) || tie(a, b) : tie;
  const asTask = (task, reason) => ({ kind: 'task', task_id: task.id, title: task.title, until: doable(task).until, minutes: minutesTo(doable(task).until), reason });
  const plannedReason = (task) => (Number.isFinite(plannedStart(task)) ? [{ term: 'planned_next', start_ts: plannedStart(task) }] : [{ term: 'fits_before', at: doable(task).until }]);
  const owedReason = (o) => [
    o.state === 'due_to_start' ? { term: 'past_recommended_start', at: o.recommended_start } : { term: 'at_risk', short_minutes: o.short_minutes, deadline_kind: o.deadline_kind },
    { term: 'deadline', deadline_ts: o.deadline_ts, deadline_kind: o.deadline_kind },
  ];
  /** Whether a task is of the time now: in fixed work hours, work; else a task whose area's time covers now. */
  const own = (t) => (inWork ? t.category !== 'personal' : areas[t.category === 'personal' ? 'personal' : 'work'].some(([s, e]) => s <= now && now < e));
  /** Up to two alternatives, never `primary`, each a task that can be done now: `first` in order, then the rest by the ties. */
  const alternativesTo = (primary, first) => {
    const rest = input.tasks.filter((t) => own(t) && doable(t)).sort(order).map((t) => [t, plannedReason(t)]);
    const seen = new Set([primary]);
    const out = [];
    for (const [task, reason] of [...first, ...rest]) {
      if (out.length === 2 || seen.has(task.id) || !doable(task)) continue;
      seen.add(task.id);
      out.push(asTask(task, reason));
    }
    return out;
  };

  // Something owed that is due now: a hard date before a soft one; behind before at risk, each by
  // its date; then due to start, by the latest start; then the ties.
  const rank = (o) => (o.deadline_kind === 'hard' ? 0 : 2) + (o.state === 'due_to_start' ? 1 : 0);
  const owed = obligations.filter((o) => ['at_risk', 'behind', 'due_to_start'].includes(o.state) && doable(taskById.get(o.id)))
    .sort((a, b) => rank(a) - rank(b)
      || (a.state === 'behind' ? 0 : 1) - (b.state === 'behind' ? 0 : 1)
      || (a.state === 'due_to_start' ? a.latest_start - b.latest_start : a.deadline_ts - b.deadline_ts)
      || tie(taskById.get(a.id), taskById.get(b.id)));
  // The plan's block running now: its task, whatever is left of the block, and even when its date
  // has passed, as long as it has work left and can be worked on here.
  const planned = current && taskById.get(current.task_id);
  const running = (task) => leftAt(task, plan, now) > 0 && !(task.category === 'personal' && inWork) && workableAt(input, plan, task, now, { overdue: true });
  const plannedNow = planned && running(planned) ? planned : null;
  const nowReason = (task) => {
    const also = [
      task.deadline_ts != null && { term: 'deadline', deadline_ts: task.deadline_ts, deadline_kind: task.deadline_kind === 'hard' ? 'hard' : 'soft' },
      task.status === 'in_progress' && { term: 'in_progress' },
      task.priority === 'asap' && { term: 'asap' },
      carried && task.project_id === carried && { term: 'continues_project', project_id: carried },
    ].find(Boolean);
    return [{ term: 'planned_now', start_ts: current.start_ts, end_ts: current.end_ts }, ...(also ? [also] : [])];
  };
  // 4. What is owed and due comes before a block of the plan for something chosen (R-11-06); before a
  // block of something owed, only a hard date the plan cannot meet; and never before a block of a
  // hard date (the plan is not interrupted for another).
  const short = (o) => o.deadline_kind === 'hard' && (o.state === 'at_risk' || o.state === 'behind');
  const plannedHard = plannedNow && plannedNow.deadline_ts != null && plannedNow.deadline_kind === 'hard';
  const plannedOwed = plannedNow && isOwed(classOf({ type: 'task', ...plannedNow }));
  const pressing = plannedOwed ? owed.filter(short) : owed;
  if (pressing.length && !plannedHard) {
    const [first] = pressing;
    const task = taskById.get(first.id);
    const before = [...owed.filter((o) => o !== first).map((o) => [taskById.get(o.id), owedReason(o)]), ...(plannedNow ? [[plannedNow, nowReason(plannedNow)]] : [])];
    return { ...asTask(task, owedReason(first)), alternatives: alternativesTo(task.id, before) };
  }

  // 5. The block planned now, until the end of its session or the next boundary: the plan is
  // followed; what is owed and due is offered beside it.
  // On a tired day a block of something heavy and not owed (every dated task is owed:
  // obligations.js classOf) gives way to something light that can be done now (in the area the
  // alternatives come from); the block is the first alternative.
  // A block of rest, a meal or time with others never gives way (review M5): it is no work to ease.
  const plannedRest = plannedNow && classOf({ type: 'task', ...plannedNow }) === 'rest';
  const easy = low && plannedNow && !light(plannedNow) && !plannedOwed && !plannedRest
    ? input.tasks.filter((t) => own(t) && light(t) && doable(t)).sort(tie)[0]
    : undefined;
  if (plannedNow) {
    let end = current.end_ts;
    for (const b of [...plan.blocks].sort((a, c) => a.start_ts - c.start_ts)) if (b.task_id === current.task_id && b.start_ts === end) end = b.end_ts;
    const until = Math.min(end, untilFor(plannedNow) ?? end);
    const first = owed.map((o) => [taskById.get(o.id), owedReason(o)]);
    const block = { kind: 'task', task_id: plannedNow.id, title: plannedNow.title, until, minutes: minutesTo(until), reason: nowReason(plannedNow) };
    // The block, as it would have been said, is the first alternative, whether or not its minimum
    // block still fits before what comes next (it is running: rung 5 holds it all the same).
    if (easy) return { ...asTask(easy, [{ term: 'easy_now' }, ...plannedReason(easy)]), alternatives: [block, ...alternativesTo(easy.id, first).filter((a) => a.task_id !== plannedNow.id)].slice(0, 2) };
    return { ...block, alternatives: alternativesTo(plannedNow.id, first) };
  }

  // 6. Fixed work hours with nothing planned now.
  if (inWork) {
    const work = input.tasks.filter((t) => t.category !== 'personal' && doable(t)).sort(order)[0];
    const why = work && [...plannedReason(work).filter((r) => r.term === 'planned_next'), { term: 'fits_before', at: doable(work).until }];
    if (work) return { ...asTask(work, low && light(work) ? [{ term: 'easy_now' }, why[0]] : why), alternatives: alternativesTo(work.id, []) };
    const end = fixedWork(input).filter((w) => covers(w, now)).reduce((e, w) => Math.max(e, w.end_ts), now);
    // Until the next block of the plan, when one comes first: it is what happens next (a personal
    // one inside fixed work hours is never offered there, S-22).
    const inFixed = (t) => fixedWork(input).some((w) => covers(w, t));
    const nextBlock = plan.blocks.filter((b) => b.start_ts > now && !(taskById.get(b.task_id)?.category === 'personal' && inFixed(b.start_ts)))
      .sort((a, b) => a.start_ts - b.start_ts || (a.id < b.id ? -1 : 1))[0] ?? null;
    const coming = nextBlock && nextBlock.start_ts < end ? [{ term: 'planned_next', start_ts: nextBlock.start_ts, task_id: nextBlock.task_id, title: taskById.get(nextBlock.task_id)?.title ?? null }] : [];
    return say({ kind: 'idle', title: null, until: Math.min(end, all[0]?.at ?? end, nextBlock?.start_ts ?? end) }, [{ term: 'work_hours', end_ts: end }, ...coming]);
  }

  // 7. Own time with nothing planned now: the owner's, with what could be started as alternatives.
  const later = plan.blocks.some((b) => b.start_ts > now);
  const alternatives = alternativesTo(null, []);
  const fits = later && !alternatives.length ? [{ term: 'nothing_fits' }] : [];
  if (!freedom.free) {
    // Something is due that cannot be started before the next boundary.
    const ends = [all[0]?.at, nextBlock?.start_ts].filter((x) => x != null);
    return say({ kind: 'idle', title: null, until: ends.length ? Math.min(...ends) : null }, [{ term: 'nothing_fits' }], alternatives);
  }
  return say({ kind: 'free', title: null, until: freedom.until }, [{ term: 'time_is_yours', until: freedom.until }, ...fits], alternatives);
}

/**
 * The tie-breaks between tasks (nextAction's): the project worked on now or just now, the planned
 * start, the planner's order. → { current, nextBlock, carried (the project of the block just before
 * the one planned now), plannedStart(task), tie(a, b) }
 */
function tiesOf(input, plan) {
  const { now } = input;
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  const current = plan.blocks.find((b) => covers(b, now)) ?? null;
  const nextBlock = plan.blocks.filter((b) => b.start_ts > now).sort((a, b) => a.start_ts - b.start_ts || (a.id < b.id ? -1 : 1))[0] ?? null;
  const endedBefore = (t) => plan.blocks.filter((b) => b.end_ts <= t && t - b.end_ts <= RECENT_MS).sort((a, b) => b.end_ts - a.end_ts)[0];
  const projectOf = (b) => (b ? taskById.get(b.task_id)?.project_id ?? null : null);
  const project = projectOf(current ?? endedBefore(now));
  const carried = current ? projectOf(endedBefore(current.start_ts)) : null;
  const plannedStart = (task) => Math.min(Infinity, ...plan.blocks.filter((b) => b.task_id === task.id && b.end_ts > now).map((b) => b.start_ts));
  const tie = (a, b) => (project ? (b.project_id === project) - (a.project_id === project) : 0)
    || plannedStart(a) - plannedStart(b) || taskOrder(a, b);
  return { current, nextBlock, carried, plannedStart, tie };
}

/**
 * Whether a task is light now (energy.js lightOf on what is left of it, the profile's small task).
 * Read once per task and call (review flagged 8): a sort asks it in every comparison.
 */
const lightRule = (input, plan, energy) => {
  const seen = new Map();
  return (task) => {
    if (!seen.has(task.id)) seen.set(task.id, lightOf(task, leftAt(task, plan, input.now) / MIN, { small: energy.small }));
    return seen.get(task.id);
  };
};

/**
 * Phase 10: the light tasks that can be done now (nextAction's own rule, in the area the time now is
 * for: in fixed work hours, work), in the order of the ties. → [{ id, title, minutes (left) }]
 */
export function easyNow(input, plan, obligations, energy = {}) {
  const { now } = input;
  const inWork = fixedWork(input).some((w) => covers(w, now));
  const areas = areaLists(windowsOf(input));
  const own = (t) => (inWork ? t.category !== 'personal' : areas[t.category === 'personal' ? 'personal' : 'work'].some(([s, e]) => s <= now && now < e));
  const { doable } = doableRule(input, plan, obligations);
  const { tie } = tiesOf(input, plan);
  const light = lightRule(input, plan, energy);
  return input.tasks.filter((t) => own(t) && light(t) && doable(t)).sort(tie)
    .map((t) => ({ id: t.id, title: t.title, minutes: Math.ceil(leftAt(t, plan, now) / MIN) }));
}

/**
 * The rule of "can be done now" (nextAction's), for one reading: → { doable(task) → { until } | null
 * (memoised), untilFor(task, { fit }) → until | null }. A task can be done now when now is in its
 * workable time (a personal one never in fixed work hours; a date that has passed does not stop it),
 * it has work left, and its minimum block ends before the end of its stretch and the next boundary the
 * owner cannot move; one short of its date needs no more than a minute.
 */
function doableRule(input, plan, obligations) {
  const { now } = input;
  const inWork = fixedWork(input).some((w) => covers(w, now));
  // What can be done now, and until when.
  const areas = areaLists(windowsOf(input));
  const blocked = mergeIntervals([...input.events, ...(input.busy ?? []), ...(plan.shape ?? []).filter((r) => r.kind === 'travel')].map((x) => [x.start_ts, x.end_ts]));
  // Until when a task can go on: the end of its stretch, its date, and the next boundary other than
  // its own, except that a soft date's start never ends work on a hard one. `fit`: only what the
  // owner cannot move (no other obligation's start, no date of its own), the time its minimum block
  // must fit in for it to be startable at all.
  const untilFor = (task, { fit = false } = {}) => {
    const area = task.category === 'personal' ? 'personal' : 'work';
    const stretch = minus(areas[area], blocked).find(([s, e]) => s <= now && now < e);
    const hard = task.deadline_ts != null && task.deadline_kind === 'hard';
    const movable = (b) => b.kind === 'obligation' || b.kind === 'planned';
    const next = boundaries(input, plan, obligations, { except: task.id }).find((b) => !movable(b) || (!fit && (b.firm || !hard)));
    const ends = [stretch?.[1], next?.at, fit ? null : task.deadline_ts].filter((x) => x != null && x > now);
    return ends.length ? Math.min(...ends) : null;
  };
  const canDo = new Map();
  const lateIds = new Set(obligations.filter((o) => o.state === 'at_risk' || o.state === 'behind').map((o) => o.id));
  const doable = (task) => {
    if (!canDo.has(task.id)) {
      const left = leftAt(task, plan, now);
      // Work whose date has passed is still work to do.
      const ok = left > 0 && !(task.category === 'personal' && inWork) && workableAt(input, plan, task, now, { overdue: true });
      const room = ok ? untilFor(task, { fit: true }) : null;
      // Something short of its date is worth any time there is; anything else needs its minimum block.
      const need = lateIds.has(task.id) ? 0 : Math.min((task.min_chunk_minutes ?? 0) * MIN, left);
      canDo.set(task.id, ok && (room === null || now + need <= room) ? { until: untilFor(task) } : null);
    }
    return canDo.get(task.id);
  };

  return { doable, untilFor };
}

/** Whether `task` can be worked on now and its minimum block fits before the next thing the owner cannot move (nextAction's own rule). → { until } | null */
export function doableNow(input, plan, obligations, task) {
  return doableRule(input, plan, obligations).doable(task);
}

/** The ids of those of `tasks` that doableNow would say can be done now, read once. → Set */
export function doableTasks(input, plan, obligations, tasks) {
  const { doable } = doableRule(input, plan, obligations);
  return new Set(tasks.filter((t) => doable(t)).map((t) => t.id));
}
