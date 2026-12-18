process.env.TZ = 'UTC';
// Unit: what kind of thing each record is (obligations.js classOf), and the latest and recommended
// start of everything with a date (obligationsOf).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLASSES, classOf, isOwed, obligationsOf, confirmLatest, confirmLatestWhy, MIN_MARGIN_MINUTES } from '../../src/obligations.js';
import { CONFIRM_PLANS } from '../../src/nudges.js';
import { CONTEXTS } from '../../src/profile.js';
import { planSchedule } from '../../src/plan.js';
import { scenario } from '../support/plan-corpus.js';

const task = (fields = {}) => ({ type: 'task', id: 't', category: 'work', priority: 'medium', commitment: 'self', context: null, project_id: null, deadline_ts: null, deadline_kind: 'soft', ...fields });

test('the classification table', () => {
  const rows = [
    [{ type: 'event' }, 'commitment', 'a timed event'],
    [task({ deadline_ts: 1, deadline_kind: 'hard' }), 'commitment', 'a hard deadline'],
    [task({ deadline_ts: 1, deadline_kind: 'hard', category: 'personal', context: 'household' }), 'commitment', 'a hard personal chore is a commitment, not household'],
    [task({ deadline_ts: null, deadline_kind: 'hard' }), 'professional', 'hard without a date is no commitment'],
    [task({ commitment: 'external' }), 'responsibility', 'owed to someone else'],
    [task({ commitment: 'external', category: 'work' }), 'responsibility', 'an external work task is a responsibility, not professional'],
    [task({ deadline_ts: 1 }), 'responsibility', 'a soft date'],
    [task({ priority: 'asap' }), 'responsibility', 'as soon as possible'],
    [task({ priority: 'asap', context: 'rest' }), 'responsibility', 'an ASAP rest task is a responsibility'],
    [task({ context: 'rest' }), 'rest', 'rest'],
    [task({ context: 'eating', category: 'personal' }), 'rest', 'eating'],
    [task({ context: 'social' }), 'rest', 'social'],
    [task({ context: 'household', category: 'personal', project_id: 'p' }), 'household', 'household before a project'],
    [task({ context: 'errand' }), 'household', 'an errand'],
    [task({ context: 'admin' }), 'professional', 'work by category'],
    [task({ category: 'personal', project_id: 'p' }), 'personal_project', 'personal with a project'],
    [task({ category: 'personal' }), 'optional', 'a personal task without project or date is optional'],
    [task({ category: 'personal', context: 'exercise' }), 'optional', 'exercise is chosen'],
    [{ type: 'idea' }, 'idea', 'an idea'],
  ];
  for (const [record, expected, why] of rows) assert.equal(classOf(record), expected, why);
});

test('every task has exactly one class', () => {
  let n = 0;
  for (const deadline_kind of ['hard', 'soft']) {
    for (const deadline_ts of [null, 1, 2]) {
      for (const commitment of ['self', 'external']) {
        for (const priority of ['asap', 'high', 'medium', 'low']) {
          for (const context of [null, ...CONTEXTS]) {
            for (const category of ['work', 'personal']) {
              for (const project_id of [null, 'p']) {
                const cls = classOf(task({ deadline_kind, deadline_ts, commitment, priority, context, category, project_id }));
                assert.ok(CLASSES.includes(cls) && cls !== 'idea', `${cls}`);
                n += 1;
              }
            }
          }
        }
      }
    }
  }
  assert.equal(n, 2 * 3 * 2 * 4 * 11 * 2 * 2);
});

test('what is owed and what is chosen', () => {
  assert.deepEqual(CLASSES.filter(isOwed), ['commitment', 'responsibility']);
});

// ---------- the latest and the recommended start ----------

const MIN = 60 * 1000;
/** Monday 7 January 2030 is day 0; times in UTC. */
const at = (day, h, m = 0) => Date.UTC(2030, 0, 7 + day, h, m);
/** Work 09:00–17:00 on weekdays from the week before to two weeks on. */
const WORK = Array.from({ length: 28 }, (_, i) => i - 7).filter((d) => ![5, 6].includes(((d % 7) + 7) % 7))
  .map((d) => ({ start_ts: at(d, 9), end_ts: at(d, 17), area: 'work', discretionary: false }));
const hard = (id, minutes, deadline, fields = {}) => ({
  id, title: id, priority: 'medium', status: 'todo', category: 'work', duration_minutes: minutes, min_chunk_minutes: 30,
  deadline_ts: deadline, deadline_kind: 'hard', created_at: 0, ...fields,
});
const soft = (id, minutes, deadline, fields = {}) => hard(id, minutes, deadline, { deadline_kind: 'soft', ...fields });
const input = (tasks, fields = {}) => ({ tasks, events: [], settings: { horizonDays: 7 }, now: at(0, 8), windows: WORK, busy: [], ...fields });
const EMPTY = { blocks: [], issues: [], health: {} };
const one = (inp, plan = EMPTY, options) => (id) => obligationsOf(inp, plan, options).find((o) => o.id === id);

test('three hours due Friday noon with a free Friday morning must start by 09:00', () => {
  const o = one(input([hard('r', 180, at(4, 12))]))('r');
  assert.equal(o.latest_start, at(4, 9));
  assert.equal(o.remaining_minutes, 180);
  assert.equal(o.class, 'commitment');
  assert.equal(o.deadline_kind, 'hard');
});

test('with a quarter margin it should be started by Thursday 16:15, not Friday 08:15', () => {
  const o = one(input([hard('r', 180, at(4, 12))]))('r');
  assert.equal(o.margin_minutes, 45);
  assert.equal(o.recommended_start, at(3, 16, 15));
  assert.equal(o.state, 'protected');
});

test('a meeting in the way moves the latest start back by its length', () => {
  const o = one(input([hard('r', 180, at(4, 12))], { events: [{ id: 'm', title: 'Meeting', start_ts: at(4, 10), end_ts: at(4, 11) }] }))('r');
  assert.equal(o.latest_start, at(3, 16));
});

test('a later deadline that needs Thursday moves Wednesday\'s latest start back', () => {
  const alone = one(input([hard('a', 120, at(2, 17))]))('a');
  assert.equal(alone.latest_start, at(2, 15));
  const both = one(input([hard('a', 120, at(2, 17)), hard('b', 600, at(3, 17))]))('a');
  assert.equal(both.latest_start, at(2, 13));
});

test('what is left no longer fits: behind, with the minutes short', () => {
  const o = one(input([hard('a', 300, at(0, 12))], { now: at(0, 9) }))('a');
  assert.deepEqual([o.state, o.latest_start, o.recommended_start, o.short_minutes], ['behind', null, null, 120]);
  const passed = one(input([hard('p', 60, at(0, 7))]))('p');
  assert.deepEqual([passed.state, passed.short_minutes], ['behind', 60]);
});

test('where the plan holds an issue for a task, the minutes short are the plan\'s', () => {
  // The walk finds 120 minutes short; the plan's issue says 75: the answer follows the plan.
  const behind = { ...EMPTY, issues: [{ kind: 'hard_deadline_miss', task_id: 'a', shortfall_minutes: 75 }] };
  const o = one(input([hard('a', 300, at(0, 12))], { now: at(0, 9) }), behind)('a');
  assert.deepEqual([o.state, o.short_minutes], ['behind', 75]);
  // At risk: the plan's blocks leave 60 short, its issue says 45.
  const now = at(0, 15);
  const risky = { ...EMPTY, blocks: [{ id: 'b', task_id: 'a', start_ts: now, end_ts: now + 60 * MIN }], issues: [{ kind: 'window_too_small', task_id: 'a', shortfall_minutes: 45 }] };
  const r = one(input([hard('a', 120, at(0, 17))], { now }), risky)('a');
  assert.deepEqual([r.state, r.short_minutes], ['at_risk', 45]);
  // An issue of another kind, or for another task, is not this task's shortfall.
  const other = { ...EMPTY, issues: [{ kind: 'no_room_in_horizon', task_id: 'a', shortfall_minutes: 5 }, { kind: 'hard_deadline_miss', task_id: 'x', shortfall_minutes: 5 }] };
  assert.equal(one(input([hard('a', 300, at(0, 12))], { now: at(0, 9) }), other)('a').short_minutes, 120);
});

test('a block in progress counts from when work was last reported', () => {
  const now = at(0, 10);
  const task = hard('a', 120, at(4, 17), { done_minutes: 0, done_at: now - 30 * MIN });
  const plan = { ...EMPTY, blocks: [{ id: 'b', task_id: 'a', start_ts: now - 60 * MIN, end_ts: now + 60 * MIN }] };
  assert.equal(one(input([task], { now }), plan)('a').remaining_minutes, 90);
  assert.equal(one(input([{ ...task, done_at: null }], { now }), plan)('a').remaining_minutes, 60);
  assert.equal(one(input([{ ...task, done_minutes: 150 }], { now }), plan)('a').remaining_minutes, 0);
});

test('a task due after the horizon is not judged', () => {
  const o = one(input([hard('far', 60, at(9, 12))]))('far');
  assert.deepEqual([o.state, o.latest_start, o.recommended_start], ['later', null, null]);
});

test('nothing left: protected, with nothing to start', () => {
  const o = one(input([hard('done', 60, at(2, 12), { done_minutes: 60 })]))('done');
  assert.deepEqual([o.state, o.remaining_minutes, o.margin_minutes, o.latest_start], ['protected', 0, 0, null]);
});

test('with rules, more than the longest session needs the shortest break in between', () => {
  const shape = { focus: { preferred: 120, min: 60, max: 180 }, recovery: { minutes: 45, min: 15 } };
  const tasks = [hard('long', 480, at(4, 17))];
  assert.equal(one(input(tasks))('long').latest_start, at(4, 9));
  // Friday: 14:00–17:00, a break, 10:45–13:45, a break, 09:00–10:30; the last half hour on Thursday
  // by the minutes alone (16:30). The planner itself, started then, keeps its sessions shorter and
  // leaves half an hour unplaced: the latest start said is the one it makes the date from.
  assert.equal(one(input(tasks, { shape }))('long').latest_start, at(3, 16, 15));
  assert.equal(one(input(tasks, { shape }), EMPTY, { checks: 0 })('long').latest_start, at(3, 16, 30), 'the walk alone');
});

test('a way there and back is needed in every stretch used', () => {
  const travel = { travel_before_minutes: 30, travel_after_minutes: 30 };
  assert.equal(one(input([hard('out', 60, at(4, 12), travel)]))('out').latest_start, at(4, 10, 30));
  const split = { events: [{ id: 'm', title: 'Meeting', start_ts: at(4, 10), end_ts: at(4, 10, 30) }] };
  const o = one(input([hard('out', 120, at(4, 12), { travel_before_minutes: 15, travel_after_minutes: 15 })], split))('out');
  // Friday 10:45–11:45 and 09:15–09:45 hold 90 minutes; the last 30 on Thursday, back by 16:45: 16:15
  // by the minutes alone. The planner, started then, does not use Thursday and misses the date; from
  // 16:00 it makes it: the latest start said is the one the planner makes the date from.
  assert.equal(o.latest_start, at(3, 16));
  assert.equal(one(input([hard('out', 120, at(4, 12), { travel_before_minutes: 15, travel_after_minutes: 15 })], split), EMPTY, { checks: 0 })('out').latest_start, at(3, 16, 15), 'the walk alone');
});

test('the margin is at least fifteen minutes and zero percent still leaves fifteen', () => {
  const tasks = [hard('short', 20, at(4, 12))];
  assert.equal(one(input(tasks))('short').margin_minutes, MIN_MARGIN_MINUTES);
  assert.equal(one(input(tasks), EMPTY, { marginPercent: 0 })('short').margin_minutes, 15);
  assert.equal(one(input([hard('r', 180, at(4, 12))]), EMPTY, { marginPercent: 100 })('r').margin_minutes, 180);
  assert.equal(one(input([hard('odd', 50, at(4, 12))]), EMPTY, { marginPercent: 50 })('odd').margin_minutes, 30, 'up to the grid');
});

test('a soft date takes what hard dates leave', () => {
  const o = obligationsOf(input([hard('h', 180, at(4, 12)), soft('s', 60, at(4, 12))]), EMPTY);
  assert.equal(o.find((x) => x.id === 's').latest_start, at(3, 16));
  assert.equal(o.find((x) => x.id === 'h').latest_start, at(4, 9));
  assert.equal(o.find((x) => x.id === 's').class, 'responsibility');
});

// Phase 11, Task 4: a margin per task (`marginFor`), beside the one percent for all.
const THREE = () => [hard('r', 180, at(4, 12)), hard('w', 120, at(2, 12)), soft('s', 60, at(3, 12))];

test('LR1: without marginFor, and with one that answers the stated percent, the rows are equal', () => {
  for (const percent of [0, 25, 60, 100]) {
    const before = obligationsOf(input(THREE()), EMPTY, { marginPercent: percent });
    assert.deepEqual(obligationsOf(input(THREE()), EMPTY, { marginPercent: percent, marginFor: () => percent }), before);
  }
  assert.deepEqual(obligationsOf(input(THREE()), EMPTY, { marginFor: () => 25 }), obligationsOf(input(THREE()), EMPTY));
});

test('with 100 for one task its recommended start is earlier, its latest start is the same, and no other row changes', () => {
  const before = obligationsOf(input(THREE()), EMPTY);
  const after = obligationsOf(input(THREE()), EMPTY, { marginFor: (t) => (t.id === 'r' ? 100 : 25) });
  const r = (rows) => rows.find((o) => o.id === 'r');
  assert.equal(r(after).margin_minutes, 180);
  assert.equal(r(after).margin_learned, true, 'the larger margin decided it');
  assert.ok(r(after).recommended_start < r(before).recommended_start, 'earlier');
  assert.equal(r(after).recommended_start, at(3, 14), 'three hours before Friday 09:00');
  assert.equal(r(after).latest_start, r(before).latest_start);
  assert.deepEqual(after.filter((o) => o.id !== 'r'), before.filter((o) => o.id !== 'r'));
});

test('a margin per task that does not fit gives the first workable moment, as before, and is not said to be used', () => {
  // Due at 10:00 with an hour of work: no margin fits before the latest start, 09:00.
  const o = one(input([hard('a', 60, at(0, 10))]), EMPTY, { marginFor: () => 200 })('a');
  assert.deepEqual([o.margin_minutes, o.latest_start, o.recommended_start, o.margin_learned], [15, at(0, 9), at(0, 9), undefined]);
});

test('review H1: a larger margin never makes the start later than the stated one (two cases of the corpus)', () => {
  // Seed 3 without day shape, t3: 50% does not fit, and the plan's own first block (214 minutes on) was
  // said in place of the stated walk's 169. Seed 2 with day shape, t10: the walk with 100% started a
  // quarter hour later than the walk with 25% (a walk with rules is not monotone in what it needs).
  for (const [seed, day, id, percent] of [[3, undefined, 't3', 50], [2, {}, 't10', 100]]) {
    const inp = scenario(seed, { with: { hard: 0.5, earliest: 0.15, done: 0.15 }, rules: true, ...(day ? { day } : {}) });
    const plan = planSchedule(inp);
    const stated = obligationsOf(inp, plan, { marginPercent: 25 }).find((o) => o.id === id);
    const learned = obligationsOf(inp, plan, { marginPercent: 25, marginFor: () => percent }).find((o) => o.id === id);
    assert.ok(stated.recommended_start !== null, `seed ${seed}`);
    assert.equal(learned.recommended_start, stated.recommended_start, `seed ${seed} ${id}: the stated start`);
    assert.deepEqual([learned.margin_minutes, learned.margin_learned], [stated.margin_minutes, undefined], `seed ${seed}: the stated margin, not said to be learned`);
  }
});

test('the recommended start is never before the first moment the task can be worked on', () => {
  // Due at 10:00 with an hour of work: the latest start is 09:00, and the margin does not fit before it.
  const o = one(input([hard('a', 60, at(0, 10))]))('a');
  assert.equal(o.latest_start, at(0, 9));
  assert.equal(o.recommended_start, at(0, 9));
  assert.equal(o.state, 'protected', 'not yet: it is 08:00');
  const later = one(input([hard('a', 60, at(0, 10), { earliest_start_ts: at(0, 8, 50) })], { now: at(0, 8, 30) }))('a');
  assert.equal(later.recommended_start, at(0, 9));
});

test('the state follows the plan', () => {
  const tasks = [hard('a', 120, at(0, 17)), soft('s', 60, at(1, 12)), hard('far', 60, at(9, 12))];
  const now = at(0, 15);
  // Nothing planned at 15:00 and the recommended start has passed.
  assert.equal(one(input(tasks, { now }))('a').state, 'due_to_start');
  // A block of it covers now: protected.
  const covering = { ...EMPTY, blocks: [{ id: 'b', task_id: 'a', start_ts: now, end_ts: now + 120 * MIN }] };
  assert.equal(one(input(tasks, { now }), covering)('a').state, 'protected');
  // The plan holds an issue for it: at risk, by what the plan is short.
  const issue = { ...covering, blocks: [{ id: 'b', task_id: 'a', start_ts: now, end_ts: now + 60 * MIN }], issues: [{ kind: 'hard_deadline_miss', task_id: 'a', shortfall_minutes: 60 }] };
  const risky = one(input(tasks, { now }), issue)('a');
  assert.deepEqual([risky.state, risky.short_minutes], ['at_risk', 60]);
  // A soft date the plan misses.
  const missed = { ...EMPTY, health: { s: { missesDeadline: true } } };
  assert.equal(one(input(tasks, { now }), missed)('s').state, 'at_risk');
  // Known to the plan but left unplaced (no room in the horizon): never protected, short by what is unplaced.
  const unplaced = { ...EMPTY, health: { s: { unscheduledMinutes: 60, missesDeadline: false } }, issues: [{ kind: 'no_room_in_horizon', task_id: 's', shortfall_minutes: 60 }] };
  const s = one(input(tasks, { now }), unplaced)('s');
  assert.deepEqual([s.state, s.short_minutes, s.planned_start], ['at_risk', 60, null]);
  // Known to the plan, half placed before its date and no issue: still not protected.
  const half = { ...EMPTY, blocks: [{ id: 'h', task_id: 's', start_ts: at(1, 9), end_ts: at(1, 9, 30) }], health: { s: { unscheduledMinutes: 0, missesDeadline: false } } };
  assert.deepEqual(['state', 'short_minutes'].map((k) => one(input(tasks, { now }), half)('s')[k]), ['at_risk', 30]);
  // Placed whole before its date: protected.
  const whole = { ...EMPTY, blocks: [{ id: 'w', task_id: 's', start_ts: at(1, 9), end_ts: at(1, 10) }], health: { s: { unscheduledMinutes: 0, missesDeadline: false } } };
  assert.equal(one(input(tasks, { now }), whole)('s').state, 'protected');
});

test('the list is ordered: what is short first by deadline, then by recommended start, later last', () => {
  const tasks = [hard('far', 60, at(9, 12)), hard('fri', 60, at(4, 12)), hard('wed', 60, at(2, 12)), hard('gone', 600, at(0, 12)), soft('tue', 60, at(1, 12))];
  assert.deepEqual(obligationsOf(input(tasks), EMPTY).map((o) => o.id), ['gone', 'tue', 'wed', 'fri', 'far']);
});

test('the planned start and end are the first and last of the task\'s blocks', () => {
  const tasks = [hard('r', 180, at(4, 12)), soft('u', 60, null)];
  const inp = input(tasks.filter((t) => t.deadline_ts));
  const plan = planSchedule({ ...inp, makeId: () => 'x' });
  const o = obligationsOf(inp, plan)[0];
  assert.equal(o.planned_start, Math.min(...plan.blocks.map((b) => b.start_ts)));
  assert.equal(o.planned_end, Math.max(...plan.blocks.map((b) => b.end_ts)));
  assert.equal(obligationsOf(input([soft('u', 60, null)]), EMPTY).length, 0, 'a task with no date is no obligation');
});

test('an input given as weekday hours reads the windows the planner reads', () => {
  const hours = (start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: !['sat', 'sun'].includes(d), start, end }]));
  const { windows: _, ...plain } = input([hard('r', 180, at(4, 12))]);
  const o = obligationsOf({ ...plain, settings: { horizonDays: 7, workHours: hours('09:00', '17:00'), personalHours: hours('18:00', '18:00') } }, EMPTY)[0];
  assert.equal(o.latest_start, at(4, 9));
});

test('a pinned block of another task is not time this one can use', () => {
  const pinned = { ...EMPTY, blocks: [{ id: 'p', task_id: 'other', start_ts: at(4, 10), end_ts: at(4, 11), locked: 1 }] };
  const tasks = [hard('r', 180, at(4, 12)), { ...hard('other', 60, null), deadline_kind: null, travel_after_minutes: 30 }];
  // Friday holds 09:00–10:00 and 11:30–12:00 (the pin and its way back take the rest): Thursday the other 90 minutes.
  assert.equal(one(input(tasks), pinned)('r').latest_start, at(3, 15, 30));
  // Its own pin is its own time.
  const own = { ...EMPTY, blocks: [{ id: 'p', task_id: 'r', start_ts: at(4, 10), end_ts: at(4, 11), locked: 1 }] };
  assert.equal(one(input(tasks), own)('r').latest_start, at(4, 9));
});

test('time both areas may use goes to the one that has nothing else', () => {
  // Friday: work 09:00–10:00, then 10:00–12:00 that either area may use. The work task due later
  // would take 10:00–12:00 and leave the personal one nothing; walked first, the personal one keeps
  // 10:00–11:00 and both fit.
  const windows = [{ start_ts: at(4, 9), end_ts: at(4, 10), area: 'work', discretionary: false }, { start_ts: at(4, 10), end_ts: at(4, 12), area: 'work', discretionary: true }];
  const tasks = [hard('w', 120, at(4, 18)), hard('p', 60, at(4, 11), { category: 'personal' })];
  const list = obligationsOf(input(tasks, { windows }), EMPTY);
  const byId = Object.fromEntries(list.map((o) => [o.id, o]));
  assert.deepEqual([byId.p.state, byId.p.latest_start], ['protected', at(4, 10)]);
  assert.deepEqual([byId.w.state, byId.w.latest_start], ['protected', at(4, 9)]);
  // When walking it first helps nothing, the order stays.
  const hopeless = obligationsOf(input([hard('w', 120, at(4, 18)), hard('p', 600, at(4, 11), { category: 'personal' })], { windows }), EMPTY);
  assert.equal(hopeless.find((o) => o.id === 'p').state, 'behind');
  assert.equal(hopeless.find((o) => o.id === 'w').state, 'protected');
});

test('a stored plan read after an event covers all the time before the date: its own start is the latest', () => {
  // The plan puts the hour at 09:00; a meeting 09:00–12:00 arrives before the next replan. No start
  // the planner could check is left before noon, so the plan's own start stands as the latest.
  const r = hard('r', 60, at(0, 12));
  const base = input([r], { now: at(0, 9) });
  const plan = planSchedule({ ...base, makeId: () => 'b1' });
  assert.deepEqual(plan.blocks.map((b) => [b.start_ts, b.end_ts]), [[at(0, 9), at(0, 10)]]);
  const o = one({ ...base, events: [{ id: 'e', title: 'Meeting', start_ts: at(0, 9), end_ts: at(0, 12) }] }, plan)('r');
  assert.deepEqual([o.latest_start, o.recommended_start, o.follows_plan, o.estimated], [at(0, 9), at(0, 9), true, true]);
});


test('confirmLatest: two whole plans say the latest start is true; one the rest of the plan pulls earlier is found a step at a time', () => {
  // Three hours due at 3:45 PM, half an hour of it reported; its block began at 12:30 PM and it is 1 PM.
  // Two hours left: latest start 1:15 PM.
  const r = hard('r', 180, at(0, 15, 45), { done_minutes: 30 });
  const inp = input([r], { now: at(0, 13) });
  const p = planSchedule({ ...inp, previous: [{ id: 'b0', task_id: 'r', start_ts: at(0, 12, 30), end_ts: at(0, 14, 30), seq: 0, locked: 0 }], makeId: () => 'x' });
  assert.equal(one(inp, p)('r').latest_start, at(0, 13, 15));
  assert.equal(confirmLatest(inp, p, r, at(0, 13, 15)), at(0, 13, 15));
  // Not the latest: a quarter hour later still meets it (one earlier: the step forward finds the
  // true one, E1), or it does not meet it (one later: the step back finds the true one).
  assert.equal(confirmLatest(inp, p, r, at(0, 13)), at(0, 13, 15));
  assert.equal(confirmLatest(inp, p, r, at(0, 13, 30)), at(0, 13, 15));
  // Never before now: at 1:20 PM no step from now meets it, and its block running since 12:30 PM
  // does: only now keeps it (E1), firm: there is nothing else to move (review M4). Far later, found by halving.
  assert.deepEqual(confirmLatestWhy({ ...inp, now: at(0, 13, 20) }, p, r, at(0, 13, 30)), { at: at(0, 13, 30), why: 'now', firm: true });
  assert.equal(confirmLatest(inp, p, r, at(0, 15, 45)), at(0, 13, 15));
  // A shared budget of plans: spent by each, and when it runs out the latest start stays unconfirmed.
  const budget = { plans: 3 };
  assert.equal(confirmLatest(inp, p, r, at(0, 13, 15), budget), at(0, 13, 15));
  assert.equal(budget.plans, 1);
  assert.equal(confirmLatest(inp, p, r, at(0, 13, 15), budget), null);
  assert.equal(budget.plans, 0);
  // Anything else a plan throws is thrown on.
  assert.throws(() => confirmLatest({ ...inp, tasks: null }, p, r, at(0, 13, 15)), TypeError);
});

// ---------- E1: the true last moment, later or now ----------

/** Whether `r`, not startable before `from`, meets its date in a plan made with `p`'s blocks kept (as confirmLatest asks). */
const meetsFrom = (inp, p, r, from) => !planSchedule({
  ...inp, tasks: inp.tasks.map((t) => (t.id === r.id ? { ...t, earliest_start_ts: from } : t)),
  previous: p.blocks.filter((b) => b.task_id !== r.id || b.start_ts >= from), options: false, makeId: () => 'x',
}).issues.some((i) => i.task_id === r.id && ['hard_deadline_miss', 'window_too_small'].includes(i.kind));

/** As meetsFrom, with the blocks of other tasks let go but for pins and what has begun (review M4). */
const meetsReleased = (inp, p, r, from) => !planSchedule({
  ...inp, tasks: inp.tasks.map((t) => (t.id === r.id ? { ...t, earliest_start_ts: from } : t)),
  previous: p.blocks.filter((b) => (b.task_id === r.id ? b.start_ts >= from : b.locked || b.start_ts < inp.now)), options: false, makeId: () => 'x',
}).issues.some((i) => i.task_id === r.id && ['hard_deadline_miss', 'window_too_small'].includes(i.kind));

test('a date the planner still meets an hour after the quick latest start is confirmed at the later moment, and not a step after it', () => {
  // Three dates on one day: the quick check gives the others their time first and says 1 PM for the
  // one due at 3 PM; the whole planner puts the others earlier, so it can start as late as 2 PM.
  const tasks = [hard('u', 60, at(0, 15)), hard('s', 120, at(0, 16)), hard('r', 60, at(0, 17))];
  const inp = input(tasks, { now: at(0, 9) });
  const p = planSchedule({ ...inp, makeId: () => 'b' });
  const quick = one(inp, p)('u').latest_start;
  assert.equal(quick, at(0, 13));
  const budget = { plans: 100 };
  assert.deepEqual(confirmLatestWhy(inp, p, tasks[0], quick, budget), { at: at(0, 14), why: 'confirmed' });
  assert.ok(100 - budget.plans <= 8, `${100 - budget.plans} plans`);
  assert.deepEqual([meetsFrom(inp, p, tasks[0], at(0, 14)), meetsFrom(inp, p, tasks[0], at(0, 14, 15))], [true, false]);
});

test('forty minutes before a latest start the rest of the plan needs now: confirmed as now', () => {
  // An hour due 11:30 AM, its block running since 9 AM; ninety minutes due 12:15 PM after it. At
  // 9:20 AM the quick check says 10 AM; started at 9:30 AM or later, the other date takes the time first.
  const r = hard('r', 60, at(0, 11, 30));
  const inp = input([r, hard('s', 90, at(0, 12, 15))], { now: at(0, 9, 20) });
  const first = planSchedule({ ...inp, now: at(0, 9), makeId: (() => { let n = 0; return () => `b${++n}`; })() });
  assert.deepEqual(first.blocks.map((b) => [b.task_id, b.start_ts]), [['r', at(0, 9)], ['s', at(0, 10)]]);
  const p = planSchedule({ ...inp, previous: first.blocks, makeId: () => 'x' });
  assert.deepEqual(p.issues, []);
  assert.equal(one(inp, p)('r').latest_start, at(0, 10));
  // With the other date's block let go it would still fit from 9:30 AM (r 9:30 to 10:30, s after
  // it): now is the surest, not the only, moment (review M4).
  const budget = { plans: 100 };
  assert.deepEqual(confirmLatestWhy(inp, p, r, at(0, 10), budget), { at: at(0, 9, 30), why: 'now', firm: false });
  assert.equal(meetsFrom(inp, p, r, at(0, 9, 30)), false);
  assert.equal(meetsReleased(inp, p, r, at(0, 9, 30)), true);
  // The plan that asks it is the last one the budget has: it is not asked, and now is not firm.
  const spent = 100 - budget.plans;
  assert.deepEqual(confirmLatestWhy(inp, p, r, at(0, 10), { plans: spent - 1 }), { at: at(0, 9, 30), why: 'now', firm: false });
  // With the other date pinned where it is, nothing later fits even with the rest let go: firm.
  const pinned = { ...p, blocks: p.blocks.map((b) => (b.task_id === 's' ? { ...b, locked: true } : b)) };
  assert.deepEqual(confirmLatestWhy(inp, pinned, r, at(0, 10)), { at: at(0, 9, 30), why: 'now', firm: true });
  assert.equal(meetsReleased(inp, pinned, r, at(0, 9, 30)), false);
});

test('on the grid, the search back never names now: a start that only now keeps is answered now', () => {
  // The case above at 9 AM: r's block 9 to 10 AM begins this moment, s kept 10 to 11:30 AM. Only a
  // start at 9 AM keeps r's date; now is not a moment to name, so the answer is the first step after
  // it, as one millisecond later, when the clock is off the grid.
  const r = hard('r', 60, at(0, 11, 30));
  const inp = input([r, hard('s', 90, at(0, 12, 15))], { now: at(0, 9) });
  const first = planSchedule({ ...inp, makeId: (() => { let n = 0; return () => `b${++n}`; })() });
  assert.deepEqual(first.blocks.map((b) => [b.task_id, b.start_ts, b.end_ts]), [['r', at(0, 9), at(0, 10)], ['s', at(0, 10), at(0, 11, 30)]]);
  const p = planSchedule({ ...inp, previous: first.blocks, makeId: () => 'x' });
  assert.deepEqual(confirmLatestWhy(inp, p, r, at(0, 10)), { at: at(0, 9, 15), why: 'now', firm: false });
  assert.deepEqual(confirmLatestWhy({ ...inp, now: at(0, 9) + 1 }, p, r, at(0, 10)), { at: at(0, 9, 15), why: 'now', firm: false });
});

test('two fixed dates near at once share the budget: the sooner is confirmed, the other is said with about when the plans run out', () => {
  // At 11:15 AM the quick check says 11:30 AM for the date at 2 PM and noon for the one at 3 PM: both
  // near their last call, each found by searching forward (six plans each), soonest date first. The
  // reading's budget stays CONFIRM_PLANS: out of plans was under one in ten of the walk's last calls
  // after the forward search (E1), so the per-task budget was not built.
  const tasks = [hard('t0', 60, at(0, 15)), hard('t1', 120, at(0, 15)), hard('t2', 30, at(0, 12)), hard('t3', 30, at(0, 14))];
  const inp = input(tasks, { now: at(0, 11, 15) });
  const p = planSchedule({ ...inp, makeId: () => 'b' });
  assert.deepEqual(['t3', 't0'].map((id) => one(inp, p)(id).latest_start), [at(0, 11, 30), at(0, 12)]);
  const budget = { plans: CONFIRM_PLANS };
  const answers = ['t3', 't0'].map((id) => confirmLatestWhy(inp, p, tasks.find((t) => t.id === id), one(inp, p)(id).latest_start, budget));
  assert.deepEqual(answers, [{ at: at(0, 13, 30), why: 'confirmed' }, { at: null, why: 'out_of_plans' }]);
  // With plans enough, the other is confirmed at its own later moment.
  assert.deepEqual(confirmLatestWhy(inp, p, tasks[0], at(0, 12)), { at: at(0, 14), why: 'confirmed' });
});

test('a planner that never meets it: unconfirmed, as before', () => {
  // Ten hours due at noon: no start meets it, and the stored plan does not either.
  const r = hard('r', 600, at(0, 12));
  const inp = input([r], { now: at(0, 9) });
  const p = planSchedule({ ...inp, makeId: () => 'b' });
  assert.deepEqual(confirmLatestWhy(inp, p, r, at(0, 10)), { at: null, why: 'none_back' });
  assert.equal(confirmLatest(inp, p, r, at(0, 10)), null);
});

// ---------- Phase 13 L3: asked not to look forward ----------

test('asked not to look forward, a start that holds costs one plan and says holds', () => {
  // The three dates of the case above: from 2 PM the one due at 3 PM is met, and a step later it is
  // not; from 1 PM it holds, and with forward false that one plan is the whole answer.
  const tasks = [hard('u', 60, at(0, 15)), hard('s', 120, at(0, 16)), hard('r', 60, at(0, 17))];
  const inp = input(tasks, { now: at(0, 9) });
  const p = planSchedule({ ...inp, makeId: () => 'b' });
  const budget = { plans: 100 };
  assert.deepEqual(confirmLatestWhy(inp, p, tasks[0], at(0, 13), budget, { forward: false }), { at: null, why: 'holds' });
  assert.equal(budget.plans, 99);
  // Looking forward (the default) it is searched as before.
  assert.deepEqual(confirmLatestWhy(inp, p, tasks[0], at(0, 13)), { at: at(0, 14), why: 'confirmed' });
});

test('asked not to look forward, one that does not hold is searched back as before', () => {
  // From 2:30 PM the date at 3 PM is not met: the step back finds 2 PM, with or without the option.
  const tasks = [hard('u', 60, at(0, 15)), hard('s', 120, at(0, 16)), hard('r', 60, at(0, 17))];
  const inp = input(tasks, { now: at(0, 9) });
  const p = planSchedule({ ...inp, makeId: () => 'b' });
  const back = confirmLatestWhy(inp, p, tasks[0], at(0, 14, 30), { plans: 100 }, { forward: false });
  assert.deepEqual(back, { at: at(0, 14), why: 'confirmed' });
  assert.deepEqual(confirmLatestWhy(inp, p, tasks[0], at(0, 14, 30)), back);
});
