process.env.TZ = 'UTC';
// Unit: the one next action (next-action.js): one rule, read top to bottom, with its reasons.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextAction, doableNow, doableTasks, TERMS, easyNow } from '../../src/next-action.js';
import { obligationsOf } from '../../src/obligations.js';
import { freedomOf } from '../../src/freedom.js';

/** Monday 7 January 2030 is day 0; times in UTC. */
const at = (day, h, m = 0) => Date.UTC(2030, 0, 7 + day, h, m);
const days = Array.from({ length: 21 }, (_, i) => i - 7);
const weekday = (d) => ![5, 6].includes(((d % 7) + 7) % 7);
/** Work 09:00–17:00 on weekdays, personal 18:00–22:00 every day, nights 23:00–07:00. */
const WINDOWS = [
  ...days.filter(weekday).map((d) => ({ start_ts: at(d, 9), end_ts: at(d, 17), area: 'work', discretionary: false })),
  ...days.map((d) => ({ start_ts: at(d, 18), end_ts: at(d, 22), area: 'personal', discretionary: false })),
].sort((a, b) => a.start_ts - b.start_ts);
const NIGHTS = days.map((d) => ({ start_ts: at(d, 23), end_ts: at(d + 1, 7), type: 'sleep' }));
const task = (id, fields = {}) => ({
  id, title: id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: 60, min_chunk_minutes: 30,
  deadline_ts: null, created_at: 0, project_id: null, ...fields,
});
const block = (id, task_id, start_ts, end_ts, fields = {}) => ({ id, task_id, start_ts, end_ts, locked: 0, ...fields });
const input = (fields = {}) => ({ tasks: [], events: [], settings: { horizonDays: 7 }, now: at(0, 18, 15), windows: WINDOWS, busy: NIGHTS, shape: { focus: { preferred: 120, min: 60, max: 180 }, recovery: { minutes: 45, min: 15 } }, ...fields });
const plan = (fields = {}) => ({ blocks: [], issues: [], health: {}, shape: [], ...fields });
const ask = (inp, p = plan(), ...energy) => {
  const obligations = obligationsOf(inp, p);
  return nextAction(inp, p, obligations, freedomOf(inp, p, obligations, { dayEnd: at(0, 23) }), ...energy);
};
const terms = (a) => a.reason.map((r) => r.term);

/** Fields each term must carry for its words. */
const FIELDS = {
  event_now: ['end_ts'], leave_by: ['at', 'start_ts'], break_due: ['end_ts'], sleep: ['end_ts'], at_risk: ['short_minutes', 'deadline_kind'],
  past_recommended_start: ['at'], deadline: ['deadline_ts', 'deadline_kind'], planned_now: ['start_ts', 'end_ts'], planned_next: ['start_ts'],
  in_progress: [], asap: [], continues_project: ['project_id'], fits_before: ['at'], time_is_yours: ['until'], work_hours: ['end_ts'], nothing_fits: [],
  in_session: ['until'], paused: ['since'], easy_now: [],
};
const seen = [];
const checked = (a) => {
  seen.push(a);
  return a;
};

test('the order of the rule is the order of the table: own time', () => {
  const tax = task('tax', { title: 'Tax return', category: 'personal', duration_minutes: 120, deadline_ts: at(0, 20, 30), deadline_kind: 'hard' });
  const guitar = task('guitar', { title: 'Guitar', category: 'personal' });
  const call = { id: 'call', title: 'Call', start_ts: at(0, 18), end_ts: at(0, 18, 30) };
  const dinner = { id: 'dinner', title: 'Dinner', start_ts: at(0, 18, 25), end_ts: at(0, 19) };
  const pause = { kind: 'recovery', start_ts: at(0, 18), end_ts: at(0, 18, 30) };
  const lesson = block('g1', 'guitar', at(0, 18, 15), at(0, 19, 15));
  const steps = [
    [input({ tasks: [tax, guitar], events: [call, dinner] }), plan({ blocks: [lesson], shape: [pause] }), 'event', ['event_now']],
    [input({ tasks: [tax, guitar], events: [dinner] }), plan({ blocks: [lesson], shape: [pause] }), 'prepare', ['leave_by']],
    [input({ tasks: [tax, guitar] }), plan({ blocks: [lesson], shape: [pause] }), 'rest', ['break_due']],
    [input({ tasks: [tax, guitar] }), plan({ blocks: [lesson] }), 'task', ['past_recommended_start', 'deadline']],
    [input({ tasks: [guitar] }), plan({ blocks: [lesson] }), 'task', ['planned_now']],
    [input({ tasks: [guitar] }), plan(), 'free', ['time_is_yours']],
  ];
  for (const [inp, p, kind, why] of steps) {
    const a = checked(ask(inp, p));
    assert.deepEqual([a.kind, terms(a)], [kind, why], kind);
  }
  const owed = ask(steps[3][0], steps[3][1]);
  assert.deepEqual([owed.task_id, owed.until, owed.minutes], ['tax', at(0, 20, 30), 135]);
  assert.deepEqual(owed.alternatives.map((x) => [x.task_id, x.reason[0].term]), [['guitar', 'planned_now']]);
  assert.deepEqual(ask(...steps[0].slice(0, 2)), { kind: 'event', event_id: 'call', title: 'Call', until: at(0, 18, 30), minutes: 15, reason: [{ term: 'event_now', end_ts: at(0, 18, 30) }], alternatives: [] });
  assert.deepEqual(ask(...steps[1].slice(0, 2)).until, at(0, 18, 25));
  assert.deepEqual(ask(...steps[5].slice(0, 2)).alternatives.map((x) => x.task_id), ['guitar']);
});

test('the order of the rule is the order of the table: work hours', () => {
  const report = task('report', { title: 'Report', duration_minutes: 150, deadline_ts: at(0, 17), deadline_kind: 'hard' });
  const mail = task('mail', { title: 'Mail' });
  const notes = task('notes', { title: 'Notes' });
  const now = at(0, 14, 15);
  const blocks = [block('m', 'mail', at(0, 14), at(0, 15)), block('n', 'notes', at(0, 16), at(0, 17))];
  const steps = [
    [input({ now, tasks: [report, mail, notes] }), plan({ blocks }), 'task', 'report', ['past_recommended_start', 'deadline']],
    [input({ now, tasks: [mail, notes] }), plan({ blocks }), 'task', 'mail', ['planned_now']],
    [input({ now, tasks: [mail, notes] }), plan({ blocks: blocks.slice(1) }), 'task', 'notes', ['planned_next', 'fits_before']],
    [input({ now, tasks: [] }), plan(), 'idle', undefined, ['work_hours']],
  ];
  for (const [inp, p, kind, id, why] of steps) {
    const a = checked(ask(inp, p));
    assert.deepEqual([a.kind, a.task_id, terms(a)], [kind, id, why], `${kind} ${id}`);
  }
  // An obligation past its recommended start goes before the block planned now (R-11-06).
  assert.deepEqual(ask(steps[0][0], steps[0][1]).alternatives.map((x) => x.task_id), ['mail', 'notes']);
  assert.equal(ask(steps[3][0], steps[3][1]).until, at(0, 17));
});

test('on the way: a busy way there, a task\'s own way there, a commute', () => {
  const dentist = { id: 'd', title: 'Dentist', start_ts: at(0, 19), end_ts: at(0, 20) };
  const way = { start_ts: at(0, 18), end_ts: at(0, 19), type: 'travel', event_id: 'd' };
  const a = checked(ask(input({ events: [dentist], busy: [...NIGHTS, way] })));
  assert.deepEqual([a.kind, a.event_id, a.title, a.until], ['prepare', 'd', 'Dentist', at(0, 19)]);
  const shop = task('shop', { title: 'Shop', category: 'personal', travel_before_minutes: 30 });
  const own = checked(ask(input({ tasks: [shop] }), plan({ blocks: [block('s', 'shop', at(0, 18, 30), at(0, 19, 30))], shape: [{ kind: 'travel', start_ts: at(0, 18), end_ts: at(0, 18, 30), task_id: 'shop' }] })));
  assert.deepEqual([own.kind, own.task_id, own.until], ['prepare', 'shop', at(0, 18, 30)]);
  const commute = checked(ask(input({ now: at(0, 8, 30), busy: [...NIGHTS, { start_ts: at(0, 8), end_ts: at(0, 9), type: 'commute' }] })));
  assert.deepEqual([commute.kind, commute.title, commute.until], ['prepare', null, at(0, 9)]);
  // A pinned block in ten minutes: time to get ready for it.
  const pin = checked(ask(input({ tasks: [shop], now: at(0, 18, 5) }), plan({ blocks: [block('s', 'shop', at(0, 18, 45), at(0, 19, 30), { locked: 1 })] })));
  assert.deepEqual([pin.kind, pin.task_id, pin.until, pin.reason[0].at], ['prepare', 'shop', at(0, 18, 45), at(0, 18, 15)]);
});

test('at night: rest until morning', () => {
  const a = checked(ask(input({ now: at(1, 2) })));
  assert.deepEqual([a.kind, terms(a), a.until], ['rest', ['sleep'], at(1, 7)]);
});

test('two obligations due: the earlier latest start first, the other is the first alternative', () => {
  const a1 = task('a1', { title: 'Taxes', category: 'personal', duration_minutes: 150, deadline_ts: at(0, 21), deadline_kind: 'hard' });
  const a2 = task('a2', { title: 'Letter', category: 'personal', duration_minutes: 30, deadline_ts: at(0, 22), deadline_kind: 'hard' });
  const a = checked(ask(input({ tasks: [a2, a1] })));
  assert.equal(a.task_id, 'a1');
  assert.deepEqual(a.alternatives.map((x) => x.task_id), ['a2']);
  // Those already behind go first, the earliest date first.
  const behind = task('b', { title: 'Overdue', category: 'personal', duration_minutes: 600, deadline_ts: at(0, 20), deadline_kind: 'hard' });
  const b = checked(ask(input({ tasks: [a1, a2, behind] })));
  assert.deepEqual([b.task_id, terms(b)], ['b', ['at_risk', 'deadline']]);
  assert.deepEqual(b.alternatives.map((x) => x.task_id), ['a1', 'a2']);
});

test('a short gap before the dentist recommends nothing to start', () => {
  const dentist = { id: 'd', title: 'Dentist', start_ts: at(0, 18, 40), end_ts: at(0, 19, 30) };
  const tasks = [task('long', { category: 'personal', min_chunk_minutes: 60 })];
  const a = checked(ask(input({ tasks, events: [dentist] }), plan({ blocks: [block('l', 'long', at(0, 19, 30), at(0, 20, 30))] })));
  assert.deepEqual([a.kind, terms(a), a.until, a.alternatives], ['free', ['time_is_yours', 'nothing_fits'], at(0, 18, 40), []]);
});

test('something due that cannot be started before the next boundary leaves the moment idle, not free', () => {
  const tax = task('tax', { title: 'Tax return', category: 'personal', duration_minutes: 120, min_chunk_minutes: 60, deadline_ts: at(0, 21), deadline_kind: 'hard' });
  const dentist = { id: 'd', title: 'Dentist', start_ts: at(0, 18, 50), end_ts: at(0, 19) };
  const a = checked(ask(input({ tasks: [tax], events: [dentist] })));
  assert.deepEqual([a.kind, terms(a), a.until], ['idle', ['nothing_fits'], at(0, 18, 50)]);
});

test('after a session on a project its next task wins a tie', () => {
  const now = at(0, 10, 5);
  const older = task('older', { title: 'Older', created_at: -5 });
  const sibling = task('sibling', { title: 'Sibling', project_id: 'p', created_at: 3 });
  const done = task('done', { title: 'Done', project_id: 'p', duration_minutes: 60, done_minutes: 60 });
  const p = plan({ blocks: [block('d', 'done', at(0, 9), at(0, 10))] });
  const a = checked(ask(input({ now, tasks: [older, sibling, done] }), p));
  assert.equal(a.task_id, 'sibling');
  assert.deepEqual(a.alternatives.map((x) => x.task_id), ['older']);
  // With no session just before, the planner's order: the older one.
  assert.equal(ask(input({ now, tasks: [older, sibling, done] }), plan()).task_id, 'older');
  // A block now that continues the project says so.
  const next = checked(ask(input({ now, tasks: [older, sibling, done] }), plan({ blocks: [block('d', 'done', at(0, 9), at(0, 10)), block('s', 'sibling', at(0, 10), at(0, 11))] })));
  assert.deepEqual([next.task_id, terms(next)], ['sibling', ['planned_now', 'continues_project']]);
});

test('a block now names what puts it first: a date, work in progress, ASAP, the project', () => {
  const now = at(0, 10, 5);
  const p = (id) => plan({ blocks: [block('x', 'prev', at(0, 9), at(0, 10)), block('b', id, at(0, 10), at(0, 11)), block('b2', id, at(0, 11), at(0, 12))] });
  const prev = task('prev', { project_id: 'p', done_minutes: 60 });
  const cases = [
    [task('d', { deadline_ts: at(3, 12) }), 'deadline'],
    [task('i', { status: 'in_progress' }), 'in_progress'],
    [task('a', { priority: 'asap' }), 'asap'],
    [task('c', { project_id: 'p' }), 'continues_project'],
  ];
  for (const [t, term] of cases) {
    const a = checked(ask(input({ now, tasks: [prev, { ...t, duration_minutes: 120 }] }), p(t.id)));
    assert.deepEqual([a.task_id, terms(a)], [t.id, ['planned_now', term]]);
    assert.equal(a.until, at(0, 12), 'until the end of its session');
  }
});

test('open time is offered as free, with what could be started as alternatives', () => {
  const tasks = [task('read', { title: 'Read', category: 'personal' }), task('write', { title: 'Write', category: 'personal', created_at: 1 }), task('third', { category: 'personal', created_at: 2 }), task('work')];
  const a = checked(ask(input({ tasks })));
  assert.deepEqual([a.kind, a.until], ['free', at(0, 23)]);
  assert.deepEqual(a.alternatives.map((x) => [x.task_id, x.reason[0].term]), [['read', 'fits_before'], ['write', 'fits_before']]);
});

test('a personal task is never recommended inside fixed work hours', () => {
  const overlap = [...WINDOWS, { start_ts: at(0, 12), end_ts: at(0, 20), area: 'personal', discretionary: false }];
  const a = checked(ask(input({ now: at(0, 14), windows: overlap, tasks: [task('home', { category: 'personal', priority: 'asap' })] })));
  assert.deepEqual([a.kind, terms(a)], ['idle', ['work_hours']]);
});

test('asked twice, the answer is the same', () => {
  const tasks = [task('read', { category: 'personal' })];
  assert.deepEqual(ask(input({ tasks })), ask(input({ tasks })));
});

test('every reason is a known term with the fields its words need', () => {
  assert.ok(seen.length > 20);
  for (const a of seen) {
    for (const r of [...a.reason, ...a.alternatives.flatMap((x) => x.reason)]) {
      assert.ok(TERMS.includes(r.term), r.term);
      for (const field of FIELDS[r.term]) assert.ok(r[field] !== undefined, `${r.term} has ${field}`);
    }
    assert.ok(a.reason.length >= 1 && a.reason.length <= 2);
    assert.ok(a.alternatives.length <= 2);
  }
  assert.deepEqual(Object.keys(FIELDS).sort(), [...TERMS].sort());
});

// ---------- a focus session (rung 2½) ----------

test('a session holds the answer: its task until its until, and what the rule would say otherwise as the alternative', () => {
  const a = task('a');
  const b = task('b', { duration_minutes: 180 });
  const now = at(0, 10);
  const p = plan({ blocks: [block('b1', 'b', at(0, 9), at(0, 12))] });
  const base = { tasks: [a, b], now };
  const out = checked(ask(input({ ...base, session: { task_id: 'a', from: now, until: at(0, 11), state: 'running', paused_at: null } }), p));
  assert.deepEqual([out.kind, out.task_id, out.until, terms(out)], ['task', 'a', at(0, 11), ['in_session']]);
  assert.equal(out.reason[0].until, at(0, 11));
  assert.deepEqual(out.alternatives.map((x) => x.task_id), ['b']);
  // A meeting before until ends it there; paused, the reason says since when.
  const meeting = { id: 'm', title: 'Meeting', start_ts: at(0, 10, 30), end_ts: at(0, 11) };
  assert.equal(checked(ask(input({ ...base, events: [meeting], session: { task_id: 'a', from: now, until: at(0, 11), state: 'running', paused_at: null } }), p)).until, at(0, 10, 30));
  const paused = checked(ask(input({ ...base, session: { task_id: 'a', from: now, until: at(0, 11), state: 'paused', paused_at: at(0, 9, 50) } }), p));
  assert.deepEqual(paused.reason, [{ term: 'paused', since: at(0, 9, 50) }]);
  // The rule's own answer is the session's task: no alternative. A session past its until, or of a task gone, is not read.
  assert.deepEqual(checked(ask(input({ ...base, session: { task_id: 'b', from: now, until: at(0, 11), state: 'running', paused_at: null } }), p)).alternatives, []);
  assert.equal(checked(ask(input({ ...base, session: { task_id: 'a', from: at(0, 9), until: now, state: 'running', paused_at: null } }), p)).task_id, 'b');
  assert.equal(checked(ask(input({ ...base, session: { task_id: 'gone', from: now, until: at(0, 11), state: 'running', paused_at: null } }), p)).task_id, 'b');
});

test('doableNow says what nextAction\'s rule says: it fits, a pin is in the way, outside its hours', () => {
  const report = task('report', { title: 'Report' });
  const gym = task('gym', { title: 'Gym', category: 'personal' });
  const morning = input({ tasks: [report, gym], now: at(0, 10) });
  const pinned = plan({ blocks: [block('g1', 'gym', at(0, 10, 15), at(0, 11), { locked: 1 })] });
  const doable = (inp, p, t) => doableNow(inp, p, obligationsOf(inp, p), t);
  // It fits: free until the end of work hours, and the moment's answer offers it.
  assert.deepEqual(doable(morning, plan(), report), { until: at(0, 17) });
  assert.equal(ask(morning).task_id, 'report');
  // A pin of another task fifteen minutes away leaves no room for its half-hour minimum.
  assert.equal(doable(morning, pinned, report), null);
  // A personal task inside fixed work hours.
  assert.equal(doable(morning, plan(), gym), null);
});

test('doableTasks reads the rule once for many tasks, as doableNow does one at a time', () => {
  const report = task('report');
  const gym = task('gym', { category: 'personal' });
  const morning = input({ tasks: [report, gym], now: at(0, 10) });
  assert.deepEqual([...doableTasks(morning, plan(), obligationsOf(morning, plan()), [report, gym])], ['report']);
});

// ---------- a tired day (Phase 10 Task 6) ----------

const TIRED = { low: true };
/** Asked with low off (no fifth argument, {} and { low: false }, all equal: EN1) and on. */
const both = (inp, p = plan()) => {
  const off = ask(inp, p);
  assert.deepEqual(ask(inp, p, {}), off);
  assert.deepEqual(ask(inp, p, { low: false }), off);
  const on = ask(inp, p, TIRED);
  for (const a of [off, on]) {
    for (const r of [...a.reason, ...a.alternatives.flatMap((x) => x.reason)]) assert.ok(TERMS.includes(r.term), r.term);
    assert.ok(a.reason.length >= 1 && a.reason.length <= 2 && a.alternatives.length <= 2);
  }
  return { off, on };
};
const same = ({ off, on }) => assert.deepEqual([on.kind, on.task_id, on.until, on.reason], [off.kind, off.task_id, off.until, off.reason]);
const mail = task('mail', { title: 'Answer the mail', context: 'admin', duration_minutes: 25 });

test('tired, with the report due at five: the report is recommended as before (R-18-03)', () => {
  const report = task('report', { title: 'Report', duration_minutes: 420, deadline_ts: at(0, 17), deadline_kind: 'hard' });
  const r = both(input({ tasks: [report, mail], now: at(0, 10) }));
  assert.deepEqual([r.off.task_id, r.off.reason[0].term], ['report', 'at_risk']);
  same(r);
  assert.deepEqual(r.on.alternatives.map((x) => x.task_id), ['mail']);
});

test('tired, a planned block of undated work gives way to something light, and is the first alternative', () => {
  const design = task('design', { title: 'Design', duration_minutes: 180 });
  const build = task('build', { title: 'Build', duration_minutes: 120 });
  const p = plan({ blocks: [block('d1', 'design', at(0, 9), at(0, 12))] });
  const r = both(input({ tasks: [design, build, mail], now: at(0, 10) }), p);
  assert.deepEqual([r.off.task_id, terms(r.off)], ['design', ['planned_now']]);
  assert.deepEqual([r.on.kind, r.on.task_id, terms(r.on)], ['task', 'mail', ['easy_now', 'fits_before']]);
  assert.deepEqual([r.on.alternatives[0].task_id, r.on.alternatives[0].reason], ['design', r.off.reason], 'the plan is one tap away, with the reason it had (EN7)');
  assert.equal(r.on.alternatives[1].task_id, 'build');
});

test('tired, a planned block that is light, has a date or is owed stays; with nothing light, nothing changes', () => {
  const design = task('design', { title: 'Design', duration_minutes: 180 });
  const p = plan({ blocks: [block('m1', 'mail', at(0, 9, 45), at(0, 10, 30))] });
  same(both(input({ tasks: [design, mail], now: at(0, 10) }), p));
  const dated = task('design', { title: 'Design', duration_minutes: 180, deadline_ts: at(3, 17), deadline_kind: 'soft' });
  same(both(input({ tasks: [dated, mail], now: at(0, 10) }), plan({ blocks: [block('d1', 'design', at(0, 9), at(0, 12))] })));
  const build = task('build', { title: 'Build', duration_minutes: 120 });
  const r = both(input({ tasks: [design, build], now: at(0, 10) }), plan({ blocks: [block('d1', 'design', at(0, 9), at(0, 12))] }));
  assert.deepEqual(r.on, r.off, 'nothing light: the whole answer as before');
});

test('review M5: tired, a planned block of rest, a meal or time with others never gives way; exercise does', () => {
  const memo = task('memo', { title: 'Send the memo', duration_minutes: 15 });
  for (const context of ['rest', 'eating', 'social']) {
    const kept = task('kept', { title: `A ${context} block`, context, duration_minutes: 180 });
    const r = both(input({ tasks: [kept, memo], now: at(0, 10) }), plan({ blocks: [block('k1', 'kept', at(0, 9), at(0, 12))] }));
    assert.deepEqual([r.off.task_id, terms(r.off)], ['kept', ['planned_now']], context);
    assert.deepEqual(r.on, r.off, `${context}: the whole answer as with low off`);
  }
  const gym = task('gym', { title: 'Gym', context: 'exercise', duration_minutes: 180 });
  const r = both(input({ tasks: [gym, memo], now: at(0, 10) }), plan({ blocks: [block('g1', 'gym', at(0, 9), at(0, 12))] }));
  assert.deepEqual([r.on.task_id, r.on.reason[0].term, r.on.alternatives[0].task_id], ['memo', 'easy_now', 'gym']);
});

test('tired, in a session: unchanged; in fixed work hours a personal light task is never offered', () => {
  const design = task('design', { title: 'Design', duration_minutes: 180 });
  const p = plan({ blocks: [block('d1', 'design', at(0, 9), at(0, 12))] });
  same(both(input({ tasks: [design, mail], now: at(0, 10), session: { task_id: 'design', from: at(0, 10), until: at(0, 11), state: 'running', paused_at: null } }), p));
  const call = task('call', { title: 'Call mum', category: 'personal', duration_minutes: 10 });
  const r = both(input({ tasks: [design, call], now: at(0, 10) }), p);
  assert.deepEqual(r.on, r.off);
  assert.ok(![r.on, ...r.on.alternatives].some((x) => x.task_id === 'call'));
});

test('tired, in work hours with nothing planned now: light work first, said as easy', () => {
  const build = task('build', { title: 'Build', duration_minutes: 120, priority: 'high' });
  const r = both(input({ tasks: [build, mail], now: at(0, 10) }));
  assert.equal(r.off.task_id, 'build');
  assert.deepEqual([r.on.task_id, r.on.reason[0].term], ['mail', 'easy_now']);
  assert.deepEqual(r.on.alternatives.map((x) => x.task_id), ['build']);
});

test('tired, in own time: free as before, the light ones first among what could be started', () => {
  const guitar = task('guitar', { title: 'Guitar', category: 'personal', priority: 'high' });
  const plants = task('plants', { title: 'Water the plants', category: 'personal', duration_minutes: 15, min_chunk_minutes: 15 });
  const r = both(input({ tasks: [guitar, plants] }));
  assert.deepEqual(r.off.alternatives.map((x) => x.task_id), ['guitar', 'plants']);
  same(r);
  assert.equal(r.on.kind, 'free');
  assert.deepEqual(r.on.alternatives.map((x) => x.task_id), ['plants', 'guitar']);
  // The profile's small task decides the size: at 10 minutes, a quarter hour is not light.
  assert.deepEqual(ask(input({ tasks: [guitar, plants] }), plan(), { low: true, small: 10 }).alternatives.map((x) => x.task_id), ['guitar', 'plants']);
});

test('easyNow: the light tasks that can be done now, of the time now, in the tie order, with what is left of each', () => {
  const plants = task('plants', { title: 'Water the plants', category: 'personal', duration_minutes: 15, min_chunk_minutes: 15, priority: 'high' });
  const call = task('call', { title: 'Call the bank', category: 'personal', duration_minutes: 25, min_chunk_minutes: 15 });
  const guitar = task('guitar', { title: 'Guitar', category: 'personal' });
  const inp = input({ tasks: [call, guitar, plants, mail] });
  const p = plan();
  const obligations = obligationsOf(inp, p);
  assert.deepEqual(easyNow(inp, p, obligations), [{ id: 'plants', title: 'Water the plants', minutes: 15 }, { id: 'call', title: 'Call the bank', minutes: 25 }]);
  assert.deepEqual(easyNow(inp, p, obligations, { small: 20 }).map((t) => t.id), ['plants']);
  const work = input({ tasks: [call, mail], now: at(0, 10) });
  assert.deepEqual(easyNow(work, p, obligationsOf(work, p)).map((t) => t.id), ['mail'], 'in work hours, work');
});

test('tired: a planned block that gave way is the first alternative even when its minimum block no longer fits before what comes next (EN7, found by the energy corpus)', () => {
  const design = task('design', { title: 'Design', duration_minutes: 180, min_chunk_minutes: 120 });
  const meeting = { id: 'm', title: 'Meeting', start_ts: at(0, 11, 30), end_ts: at(0, 12, 30) };
  const p = plan({ blocks: [block('d1', 'design', at(0, 9), at(0, 11, 30))] });
  const r = both(input({ tasks: [design, mail], events: [meeting], now: at(0, 10, 30) }), p);
  assert.deepEqual([r.off.task_id, terms(r.off)], ['design', ['planned_now']]);
  assert.deepEqual([r.on.task_id, r.on.reason[0].term], ['mail', 'easy_now']);
  assert.deepEqual([r.on.alternatives[0]?.task_id, r.on.alternatives[0]?.reason, r.on.alternatives[0]?.until], ['design', r.off.reason, r.off.until]);
});
