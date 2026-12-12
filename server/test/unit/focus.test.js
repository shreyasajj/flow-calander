// Unit: the states of a focus session and what each one counts (src/focus.js). Pure: no clock, no zone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VERBS, SUBSTANTIAL_MS, activeMs, settle, step, stateOf } from '../../src/focus.js';

const MIN = 60 * 1000;
const T = 1_900_000_000_000 - (1_900_000_000_000 % (15 * MIN));
const at = (minutes) => T + minutes * MIN;
/** A session started at T, held for two hours. */
const running = (fields = {}) => ({
  id: 'f1', task_id: 't1', state: 'running', open: 1, pause_kind: null, ended_how: null, started_at: T, planned_end: at(120), held_from: T, until: at(120),
  ended_at: null, paused_at: null, paused_ms: 0, interruptions: 0, held_left_ms: null, active_ms: 0, settled_at: T, counted_minutes: 0,
  extended_minutes: 0, continued_minutes: 0, planned: 1, block_id: null, continues_id: null, rest_until: null, created_at: T, ...fields,
});
const ctx = (now, fields = {}) => ({ now, taskDoneAt: null, restartMs: 10 * MIN, ...fields });
/** Apply verbs in turn: [[verb, minute, ctx fields]] → { session, added } */
const run = (session, steps) => {
  let added = 0;
  for (const [verb, minute, fields] of steps) {
    const r = step(session, verb, ctx(at(minute), fields));
    assert.ok(!r.error, `${verb} at ${minute}: ${r.error}`);
    added += r.add_minutes - r.take_back_minutes;
    session = r.session;
  }
  return { session, added };
};

test('the table: every state and verb, the next state or invalid_transition', () => {
  const states = {
    running: running(),
    pause: running({ state: 'paused', pause_kind: 'pause', paused_at: at(10) }),
    interruption: running({ state: 'paused', pause_kind: 'interruption', paused_at: at(10), until: null, held_left_ms: 110 * MIN }),
    ended: running({ state: 'ended', open: null, ended_how: 'stopped', ended_at: at(10) }),
  };
  const expected = {
    running: { pause: 'pause', resume: null, interrupt: 'interruption', extend: 'running', continue: 'running', stop: 'ended', complete: 'ended', abandon: 'ended', lapse: 'ended', switch: 'ended' },
    pause: { pause: null, resume: 'running', interrupt: 'interruption', extend: null, continue: null, stop: 'ended', complete: 'ended', abandon: 'ended', lapse: 'ended', switch: 'ended' },
    interruption: { pause: null, resume: 'running', interrupt: null, extend: null, continue: null, stop: 'ended', complete: 'ended', abandon: 'ended', lapse: 'ended', switch: 'ended' },
    ended: Object.fromEntries(VERBS.map((v) => [v, null])),
  };
  for (const [name, session] of Object.entries(states)) {
    for (const verb of VERBS) {
      const r = step(session, verb, ctx(at(20), { until: at(150) }));
      const want = expected[name][verb];
      if (want === null) assert.deepEqual(r, { error: 'invalid_transition' }, `${name} ${verb}`);
      else assert.equal(stateOf(r.session), want, `${name} ${verb}`);
    }
  }
  assert.deepEqual(step(running(), 'fly', ctx(at(1))), { error: 'invalid_transition' });
  const ends = { stop: 'stopped', switch: 'switched', complete: 'done', abandon: 'abandoned', lapse: 'lapsed' };
  for (const [verb, how] of Object.entries(ends)) assert.equal(step(running(), verb, ctx(at(130))).session.ended_how, how);
});

test('forty minutes running, ten paused, twenty running count sixty', () => {
  const { session, added } = run(running(), [['pause', 40], ['resume', 50], ['stop', 70]]);
  assert.equal(added, 60);
  assert.equal(session.counted_minutes, 60);
  assert.equal(session.paused_ms, 10 * MIN);
  assert.equal(activeMs(session, at(200)), 60 * MIN);
});

test('nothing is counted past until', () => {
  const { added } = run(running(), [['stop', 200]]);
  assert.equal(added, 120);
  assert.equal(activeMs(running(), at(500)), 120 * MIN);
  assert.equal(step(running(), 'lapse', ctx(at(400))).session.ended_at, at(120));
});

test('a manual report at 14:20 means the next settlement counts from 14:20', () => {
  // Started at 14:00, the owner reported by hand at 14:20, stopped at 14:40: twenty more.
  const r = step(running(), 'stop', ctx(at(40), { taskDoneAt: at(20) }));
  assert.equal(r.add_minutes, 20);
  assert.equal(r.done_at, at(40));
  // A report after the moment asked counts nothing.
  assert.equal(settle(running(), at(10), at(30)).add_minutes, 0);
});

test('whole minutes: three settlements of 90 seconds count four minutes, not three', () => {
  let session = running();
  let added = 0;
  for (const minute of [1.5, 3, 4.5]) {
    const r = step(session, 'extend', ctx(T + minute * MIN, { until: session.until }));
    added += r.add_minutes;
    session = r.session;
  }
  assert.equal(added, 4);
  assert.equal(session.counted_minutes, 4);
});

test('abandon takes back exactly what the session added', () => {
  const { session } = run(running(), [['pause', 25]]);
  const r = step(session, 'abandon', ctx(at(30)));
  assert.equal(r.take_back_minutes, 25);
  assert.equal(r.add_minutes, 0);
  assert.equal(r.trim_to, at(30));
  assert.equal(r.session.ended_how, 'abandoned');
});

test('after an interruption of twenty minutes counting starts after the buffer; after five, at once', () => {
  const long = run(running(), [['interrupt', 30], ['resume', 50, { until: at(150) }]]).session;
  assert.equal(long.settled_at, at(60));
  assert.equal(long.held_from, at(50), 'the time held now begins at the resume');
  assert.equal(step(long, 'stop', ctx(at(55))).add_minutes, 0);
  assert.equal(step(long, 'stop', ctx(at(70))).add_minutes, 10);
  const short = run(running(), [['interrupt', 30], ['resume', 35, { until: at(150) }]]).session;
  assert.equal(short.settled_at, at(35));
  assert.equal(short.paused_ms, 5 * MIN);
});

test('a buffer of zero is none', () => {
  const s = run(running(), [['interrupt', 30], ['resume', 60, { until: at(150), restartMs: 0 }]]).session;
  assert.equal(s.settled_at, at(60));
});

test('an interruption gives the time back and remembers what was held', () => {
  const r = step(running(), 'interrupt', ctx(at(30)));
  assert.equal(r.session.until, null);
  assert.equal(r.session.held_left_ms, 90 * MIN);
  assert.equal(r.session.interruptions, 1);
  assert.equal(r.trim_to, at(30));
  assert.equal(r.add_minutes, 30);
});

test('a pause released by the clock is an interruption that began at the pause', () => {
  const paused = run(running(), [['pause', 30]]).session;
  const r = step(paused, 'interrupt', ctx(at(60), { by: 'system' }));
  assert.equal(r.session.paused_at, at(30));
  assert.equal(r.trim_to, at(45));
  assert.equal(r.done_at, at(45));
  assert.equal(r.session.held_left_ms, 90 * MIN);
  assert.equal(r.add_minutes, 0);
  // Back at 15:00 (an hour after the pause): the buffer applies, measured from the pause.
  assert.equal(step(r.session, 'resume', ctx(at(60), { until: at(160) })).session.settled_at, at(70));
  // With ten minutes held, released when they run out.
  const near = run(running({ until: at(35) }), [['pause', 30]]).session;
  assert.equal(step(near, 'interrupt', ctx(at(40), { by: 'system' })).trim_to, at(35));
  assert.equal(SUBSTANTIAL_MS, 15 * MIN);
});

test('stop, switch and interrupt say until when the task rests; resume and done do not', () => {
  for (const verb of ['stop', 'switch', 'interrupt']) assert.equal(step(running(), verb, ctx(at(30))).session.rest_until, at(120), verb);
  assert.equal(step(running(), 'complete', ctx(at(30))).session.rest_until, null);
  const interrupted = step(running(), 'interrupt', ctx(at(30))).session;
  assert.equal(step(interrupted, 'stop', ctx(at(40))).session.rest_until, at(120));
  assert.equal(step(interrupted, 'resume', ctx(at(40), { until: at(140) })).session.rest_until, null);
});

test('extend and continue move until and count the minutes asked', () => {
  const e = step(running(), 'extend', ctx(at(100), { until: at(150) }));
  assert.equal(e.session.until, at(150));
  assert.equal(e.session.extended_minutes, 30);
  assert.equal(e.add_minutes, 100);
  const c = step(running(), 'continue', ctx(at(120), { until: at(150) }));
  assert.equal(c.session.continued_minutes, 30);
  assert.equal(c.session.extended_minutes, 0);
});

test('a lapse of an interruption ends now and counts nothing more', () => {
  const interrupted = step(running(), 'interrupt', ctx(at(30))).session;
  const r = step(interrupted, 'lapse', ctx(at(600)));
  assert.equal(r.session.ended_at, at(600));
  assert.equal(r.add_minutes, 0);
  assert.equal(r.trim_to, null);
});

test('asked twice at the same instant, the same answer, and the row passed in is untouched', () => {
  const session = Object.freeze(running());
  for (const verb of VERBS) {
    const c = Object.freeze(ctx(at(45), { until: at(150) }));
    assert.deepEqual(step(session, verb, c), step(session, verb, c), verb);
  }
  assert.deepEqual(settle(session, at(45), null), settle(session, at(45), null));
});
