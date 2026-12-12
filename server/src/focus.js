// A focus session's states and its arithmetic (docs/superpowers/plans/2026-12-11-phase-6.md, Task 16
// and the 6b addendum): pure, no clock, no database. A session row goes in; the next row and what to
// add to (or take back from) its task come out. Counting is in one place, `settle`: the whole minutes
// the session actively ran, never past `until`, never before the task's last report, never while
// paused, never inside a restart buffer.

const MIN = 60 * 1000;
export const VERBS = ['pause', 'resume', 'interrupt', 'extend', 'continue', 'stop', 'complete', 'abandon', 'lapse', 'switch'];
/** An interruption this long earns the restart buffer; a pause this long is given back by the clock. */
export const SUBSTANTIAL_MS = 15 * MIN;

/** Which states each verb may start from: a pause is a paused session with pause_kind 'pause'. */
const FROM = {
  pause: ['running'],
  resume: ['pause', 'interruption'],
  interrupt: ['running', 'pause'],
  extend: ['running'],
  continue: ['running'],
  stop: ['running', 'pause', 'interruption'],
  switch: ['running', 'pause', 'interruption'],
  complete: ['running', 'pause', 'interruption'],
  abandon: ['running', 'pause', 'interruption'],
  lapse: ['running', 'pause', 'interruption'],
};
/** A session's state as the table reads it: running, pause, interruption or ended. */
export const stateOf = (s) => (s.state === 'paused' ? s.pause_kind : s.state);

/** What the session has actively run as of `at`, in ms, never past `until` (a buffer not yet over counts nothing). */
export function activeMs(session, at) {
  if (session.state !== 'running') return session.active_ms;
  const to = session.until == null ? at : Math.min(at, session.until);
  return session.active_ms + Math.max(0, to - session.settled_at);
}

/**
 * What to add to the task now: the time run since the later of the last settlement and the task's
 * report (`taskDoneAt`), in whole minutes of the session's total. → { active_ms, settled_at, add_minutes }
 */
export function settle(session, at, taskDoneAt) {
  const from = Math.max(session.settled_at, taskDoneAt ?? -Infinity);
  const ran = session.state === 'running' ? activeMs({ ...session, settled_at: from }, at) : session.active_ms;
  const active = Math.max(session.active_ms, ran);
  const add = Math.floor(active / MIN) - Math.floor(session.active_ms / MIN);
  return { active_ms: active, settled_at: Math.max(at, session.settled_at), add_minutes: add };
}

/**
 * One transition. ctx = { now, taskDoneAt, until? (extend, continue, the resume of an interruption),
 * restartMs, by? ('system': the clock releasing a pause) }.
 * → { session: next row, add_minutes, take_back_minutes, done_at, trim_to: ts | null } or { error: 'invalid_transition' }
 */
export function step(session, verb, ctx) {
  const from = stateOf(session);
  if (!FROM[verb]?.includes(from)) return { error: 'invalid_transition' };
  const { now } = ctx;
  const out = (next, extra = {}) => ({ session: { ...session, ...next }, add_minutes: 0, take_back_minutes: 0, done_at: now, trim_to: null, ...extra });
  // Settle as of `at`: the counters of the next row, and what to add.
  const settled = (at = now) => {
    const s = settle(session, at, ctx.taskDoneAt);
    return [{ active_ms: s.active_ms, settled_at: s.settled_at, counted_minutes: session.counted_minutes + s.add_minutes }, s.add_minutes];
  };
  const end = (how, at = now, extra = {}) => {
    const [counters, add] = settled(at);
    return out({ ...counters, state: 'ended', open: null, ended_how: how, ended_at: at, paused_at: null, ...extra }, { add_minutes: add, done_at: at, trim_to: how === 'lapsed' ? null : at });
  };
  switch (verb) {
    case 'pause': {
      const [counters, add] = settled();
      return out({ ...counters, state: 'paused', pause_kind: 'pause', paused_at: now }, { add_minutes: add });
    }
    case 'interrupt': {
      // By the owner: now. By the clock (a pause released): at the earlier of fifteen minutes into
      // the pause and `until`; the interruption itself began at the pause.
      const at = ctx.by === 'system' ? Math.min(session.paused_at + SUBSTANTIAL_MS, session.until) : now;
      const began = from === 'pause' ? session.paused_at : at;
      const [counters, add] = settled(at);
      return out({
        ...counters, state: 'paused', pause_kind: 'interruption', paused_at: began, held_left_ms: Math.max(0, session.until - began),
        until: null, interruptions: session.interruptions + 1, rest_until: session.until,
      }, { add_minutes: add, done_at: at, trim_to: at });
    }
    case 'resume': {
      const paused = now - session.paused_at;
      if (from === 'pause') return out({ state: 'running', pause_kind: null, paused_at: null, paused_ms: session.paused_ms + paused, settled_at: now });
      // Back from an interruption: held again until ctx.until; counting starts after the buffer when it lasted long enough.
      const buffer = paused >= SUBSTANTIAL_MS ? ctx.restartMs : 0;
      return out({ state: 'running', pause_kind: null, paused_at: null, paused_ms: session.paused_ms + paused, settled_at: now + buffer, held_from: now, until: ctx.until, held_left_ms: null, rest_until: null });
    }
    case 'extend':
    case 'continue': {
      const [counters, add] = settled();
      const minutes = Math.round((ctx.until - session.until) / MIN);
      const field = verb === 'extend' ? 'extended_minutes' : 'continued_minutes';
      return out({ ...counters, until: ctx.until, [field]: session[field] + minutes }, { add_minutes: add });
    }
    case 'stop':
      return end('stopped', now, { rest_until: session.until ?? session.rest_until });
    case 'switch':
      return end('switched', now, { rest_until: session.until ?? session.rest_until });
    case 'complete':
      return end('done', now, { rest_until: null });
    case 'abandon': {
      // Everything this session added is taken back (the service caps it at what the task has).
      return out({ state: 'ended', open: null, ended_how: 'abandoned', ended_at: now, paused_at: null, rest_until: null }, { take_back_minutes: session.counted_minutes, trim_to: now });
    }
    default: {
      // lapse: a held session ends at its `until`, counted to there; an interruption at `now`, counting nothing more.
      const at = from === 'interruption' ? now : session.until;
      return end('lapsed', at);
    }
  }
}
