process.env.TZ = 'UTC';
// Unit: the answer to "am I forgetting anything" (loops.js; Phase 8b Task 14), pure: the homes, the
// groups and the words, by case and over a generator of facts (PJ20 and PJ21 in their pure parts, PJ15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homeOf, loopsOf, loopsWords, HOMES, GROUPS, ITEMS_MAX } from '../../src/loops.js';
import { NEVER } from '../../src/nudge-words.js';
import { seeded } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const NOW = Date.UTC(2030, 0, 7, 10);
const task = (id, fields = {}) => ({ id, title: id, created_at: 1, deadline_ts: null, duration_minutes: 60, done_minutes: 0, waiting_since: null, after_task_id: null, ...fields });
const facts = (fields = {}) => ({
  now: NOW, unknowns: [], tasks: [], planned: new Set(), notPlanned: new Map(), noRoom: new Map(), waits: new Map(), circular: new Set(), dates: [],
  inbox: { count: 0, items: [] }, projects: [], over: null, ...fields,
});

test('each home in its order: planned, waiting, a project not active, no room, nothing left, else unplaced', () => {
  const f = { planned: new Set(['a']), notPlanned: new Map([['b', { reason: 'waiting' }], ['c', { reason: 'project_paused', project: { id: 'p', name: 'P' } }], ['a', { reason: 'waiting' }]]), noRoom: new Map([['d', 30], ['c', 10]]) };
  const homes = ['a', 'b', 'c', 'd'].map((id) => homeOf(task(id), f));
  assert.deepEqual(homes, ['planned', 'waiting', 'project_not_active', 'no_room']);
  assert.equal(homeOf(task('e', { done_minutes: 60 }), f), 'nothing_left');
  assert.equal(homeOf(task('f'), f), 'unplaced');
  assert.deepEqual(HOMES, ['planned', 'waiting', 'project_not_active', 'starts_later', 'no_room', 'nothing_left', 'plan_due', 'date_does_not_fit', 'unplaced']);
});

test('review M1: no open task is left out of the answer, and nothing is said to be open-free unless every open task is planned', () => {
  const project = (id, status) => ({ reason: `project_${status}`, project: { id, name: id.toUpperCase() } });
  const tasks = [task('a'), task('spent', { done_minutes: 60 }), task('d1'), task('d2'), task('p1'), task('i1'), task('i2')];
  const notPlanned = new Map([['d1', project('fin', 'done')], ['d2', project('gone', 'dropped')], ['p1', project('rest', 'paused')], ['i1', project('idea', 'idea')], ['i2', project('idea', 'idea')]]);
  const a = loopsOf(facts({ tasks, planned: new Set(['a']), notPlanned }));
  assert.deepEqual([a.complete, a.homes.nothing_left, a.homes.project_not_active], [true, 1, 5]);
  assert.deepEqual(a.groups.map((g) => [g.kind, g.count, g.items.map((x) => x.task_id)]), [['nothing_left', 1, ['spent']], ['closed_projects', 2, ['d1', 'd2']], ['resting_projects', 3, []]]);
  assert.deepEqual(a.groups[1].items[0], { task_id: 'd1', title: 'd1', project: { id: 'fin', name: 'FIN', status: 'done' } });
  assert.ok(!a.said.includes('Nothing I know of is open'), a.said);
  assert.equal(a.said, '1 task has no time left and is not marked done: ‘spent’. 2 open tasks are in finished or dropped projects: ‘d1’. 3 tasks are in paused projects or ideas. More in Flow.');
  assert.equal(loopsOf(facts({ tasks: [task('spent', { done_minutes: 60 })] })).said, '1 task has no time left and is not marked done: ‘spent’.');
});

test('review M2: a date that cannot fit, a start past the plan\'s days and a plan made before a block ended each have a home of their own', () => {
  const horizonEnd = NOW + 14 * DAY;
  const f = { planned: new Set(), notPlanned: new Map(), noRoom: new Map([['later', 60]]), issued: new Map([['due', { kind: 'hard_deadline_miss', shortfall_minutes: 60 }], ['undated', { kind: 'locked_conflict', shortfall_minutes: 0 }]]), ended: new Set(['ran']), horizonEnd };
  assert.equal(homeOf(task('due', { deadline_ts: NOW - DAY }), f), 'date_does_not_fit');
  assert.equal(homeOf(task('undated'), f), 'unplaced', 'an issue on an undated task is no date');
  assert.equal(homeOf(task('later', { earliest_start_ts: horizonEnd }), f), 'starts_later', 'before no room: the plan stops before its start');
  assert.equal(homeOf(task('soon', { earliest_start_ts: horizonEnd - 1 }), f), 'unplaced');
  assert.equal(homeOf(task('ran'), f), 'plan_due');
  assert.equal(homeOf(task('ran', { deadline_ts: NOW - DAY }), { ...f, issued: new Map([['ran', { kind: 'hard_deadline_miss', shortfall_minutes: 60 }]]) }), 'plan_due');
  const tasks = [task('due', { deadline_ts: NOW - DAY, deadline_kind: 'hard' }), task('later', { earliest_start_ts: horizonEnd + DAY })];
  const a = loopsOf(facts({ tasks, ...f, ended: new Set() }));
  assert.deepEqual([a.complete, a.unknowns], [true, []]);
  assert.deepEqual(a.groups.map((g) => [g.kind, g.count]), [['dates', 1], ['starts_later', 1]]);
  assert.deepEqual(a.groups[0].items, [{ task_id: 'due', title: 'due', deadline_ts: NOW - DAY, deadline_kind: 'hard', short_minutes: 60, waiting: false }], 'listed among the dates though the obligations missed it');
  assert.deepEqual(a.groups[1].items, [{ task_id: 'later', title: 'later', earliest_start_ts: horizonEnd + DAY }]);
  assert.equal(a.said, '1 date does not fit: ‘due’, yesterday. 1 task starts after the days the plan covers: ‘later’.');
  // One the obligations already list is listed once.
  const once = loopsOf(facts({ tasks, ...f, ended: new Set(), dates: [{ id: 'due', title: 'due', deadline_ts: NOW - DAY, deadline_kind: 'hard', short_minutes: 45 }] }));
  assert.deepEqual(once.groups[0].items.map((x) => [x.task_id, x.short_minutes]), [['due', 45]]);
  // A block that ended before the plan was made again: the plan is not up to date, said first.
  const due = loopsOf(facts({ tasks: [task('ran')], ...f }));
  assert.deepEqual([due.complete, due.unknowns, due.homes.plan_due], [false, [{ type: 'plan_stale' }], 1]);
  assert.equal(loopsOf(facts({ tasks: [task('ran')], ...f, unknowns: [{ type: 'plan_stale' }] })).unknowns.length, 1, 'said once');
});

test('complete only with no unknown and nothing unplaced; the answer with nothing open', () => {
  const planned = loopsOf(facts({ tasks: [task('a'), task('b')], planned: new Set(['a', 'b']) }));
  assert.deepEqual([planned.complete, planned.unknowns, planned.groups, planned.homes.planned], [true, [], [], 2]);
  assert.equal(planned.said, 'Nothing I know of is open. 2 tasks are planned.');
  const one = loopsOf(facts({ tasks: [task('a')] }));
  assert.deepEqual([one.complete, one.unknowns], [false, [{ type: 'unplaced', count: 1 }]]);
  assert.equal(one.said, 'I cannot be sure: 1 task has no place in the plan. 1 task has no place in the plan: ‘a’.');
});

test('with a thought unsorted the sentence begins "I cannot be sure" and never says nothing is open', () => {
  const a = loopsOf(facts({ unknowns: [{ type: 'captures_pending', count: 2 }, { type: 'plan_stale' }] }));
  assert.equal(a.complete, false);
  assert.equal(a.said, 'I cannot be sure: 2 thoughts are not sorted and the plan is not up to date.');
  const b = loopsOf(facts({ unknowns: [{ type: 'calendar_failed', sources: ['Work', 'Home'] }, { type: 'inbox_open', count: 1 }] }));
  assert.equal(b.said, 'I cannot be sure: 2 calendars did not update and 1 item in the inbox is not sorted.');
  const alone = loopsOf(facts({ unknowns: [{ type: 'captures_pending', count: 1 }] }));
  assert.deepEqual([alone.complete, alone.said], [false, 'I cannot be sure: 1 thought is not sorted.']);
  assert.equal(loopsOf(facts({ unknowns: [{ type: 'calendar_failed', sources: ['Work'] }] })).said, 'I cannot be sure: a calendar did not update.');
});

test('groups in order, empty ones left out, five items and the true count', () => {
  const tasks = Array.from({ length: 8 }, (_, i) => task(`t${i}`, { created_at: 10 - i }));
  const a = loopsOf(facts({
    tasks, noRoom: new Map([['t0', 45]]), planned: new Set(['t1']),
    inbox: { count: 7, items: Array.from({ length: 5 }, (_, i) => ({ id: `i${i}`, kind: 'idea', title: `i${i}`, created_at: i })) },
    dates: [{ id: 't1', title: 't1', deadline_ts: NOW + DAY, deadline_kind: 'hard', short_minutes: 30 }],
  }));
  assert.deepEqual(a.groups.map((g) => g.kind), ['dates', 'unplaced', 'no_room', 'inbox']);
  const unplaced = a.groups[1];
  assert.deepEqual([unplaced.count, unplaced.items.length, unplaced.items[0].task_id], [6, ITEMS_MAX, 't7'], 'oldest first');
  assert.deepEqual(a.groups[3], { kind: 'inbox', count: 7, items: a.groups[3].items });
  assert.deepEqual(a.groups[0].items[0], { task_id: 't1', title: 't1', deadline_ts: NOW + DAY, deadline_kind: 'hard', short_minutes: 30, waiting: false });
  assert.deepEqual(a.groups[2].items, [{ task_id: 't0', title: 't0', short_minutes: 45 }]);
  assert.equal(GROUPS.length, 10);
  assert.match(a.said, /^I cannot be sure: 6 tasks have no place in the plan\. 1 date does not fit: ‘t1’, tomorrow\. 6 tasks have no place in the plan: ‘t7’\. 1 task finds no room: ‘t0’\. More in Flow\.$/);
});

test('the waiting group puts a dated one first, then a follow-up that passed, then the longest; a circle is listed with its flag', () => {
  const tasks = [
    task('old', { waiting_since: NOW - 20 * DAY }), task('newer', { waiting_since: NOW - 2 * DAY }), task('passed', { waiting_since: NOW - DAY }),
    task('dated', { waiting_since: NOW - DAY, deadline_ts: NOW + DAY }), task('c1', { waiting_since: 1, after_task_id: 'c2' }), task('c2', { waiting_since: 1, after_task_id: 'c1' }),
  ];
  const w = (on, follow = null) => ({ on, after: null, since: 0, follow_up_ts: follow });
  const waits = new Map([['old', w('Ann')], ['newer', w('Bo')], ['passed', w('Sam', NOW - MIN)], ['dated', w('the bank')]]);
  const a = loopsOf(facts({ tasks, waits, circular: new Set(['c1', 'c2']), planned: new Set(['dated', 'c1', 'c2']), notPlanned: new Map(['old', 'newer', 'passed'].map((id) => [id, { reason: 'waiting' }])) }));
  const g = a.groups.find((x) => x.kind === 'waiting');
  assert.deepEqual(g.items.map((x) => [x.task_id, x.flags]), [['dated', ['dated']], ['passed', ['follow_up_passed']], ['c1', ['long', 'circular']], ['c2', ['long', 'circular']], ['old', ['long']]]);
  assert.equal(g.count, 6);
  assert.deepEqual(g.items[2].after, { id: 'c2', title: 'c2' });
  assert.deepEqual(a.homes, { planned: 3, waiting: 3, project_not_active: 0, starts_later: 0, no_room: 0, nothing_left: 0, plan_due: 0, date_does_not_fit: 0, unplaced: 0 });
  assert.equal(a.said, '6 things wait, the first ‘dated’ on the bank. More in Flow.');
});

test('over the limit is the first project line; marks follow, the first four before nearly done', () => {
  const p = (id, marks) => ({ id, name: id, marks });
  const a = loopsOf(facts({
    over: { active: 4, limit: 3 },
    projects: [p('near', [{ kind: 'nearly_done', said: 'Nearly done: 1 task left.' }]), p('none', []), p('garden', [{ kind: 'no_next', said: 'No next step.' }])],
  }));
  assert.deepEqual(a.groups[0].items, [{ mark: 'over_limit', active: 4, limit: 3 }, { project_id: 'garden', name: 'garden', mark: 'no_next', said: 'No next step.' }, { project_id: 'near', name: 'near', mark: 'nearly_done', said: 'Nearly done: 1 task left.' }]);
  assert.equal(a.said, '4 projects are active, over the limit of 3. More in Flow.');
  assert.equal(loopsOf(facts({ projects: [p('garden', [{ kind: 'no_next', said: 'No next step.' }])] })).said, '‘garden’: no next step.');
});

test('Phase 11: a project marked only for time with nothing finished, or for growing, is not a loose end here, as before those marks', () => {
  const p = (id, marks) => ({ id, name: id, marks });
  const a = loopsOf(facts({
    projects: [p('kiln', [{ kind: 'no_finish', said: 'Time has gone in and nothing was finished in two weeks.', focus_minutes: 320 }]),
      p('seeds', [{ kind: 'growing', said: 'Growing: 6 tasks added in two weeks, none done.', added: 6, done: 0 }]),
      p('garden', [{ kind: 'no_next', said: 'No next step.' }, { kind: 'growing', said: 'Growing: 5 tasks added in two weeks, 2 done.', added: 5, done: 2 }])],
  }));
  assert.deepEqual(a.groups.find((g) => g.kind === 'projects').items, [{ project_id: 'garden', name: 'garden', mark: 'no_next', said: 'No next step.' }]);
});

test('under 60 words whatever is given; no word of the list; begins "I cannot be sure" iff not complete (PJ15, PJ21) — 300 generated cases', () => {
  const never = new RegExp(`\\b(?:${NEVER.join('|')})\\b`, 'i');
  const outside = (text) => text.replace(/‘[^’]*’/g, '‘’');
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(14000 + seed);
    const pick = (list) => list[Math.floor(rnd() * list.length)];
    const titles = ['Report', 'x'.repeat(200), 'a b c d e f g h i j k l m n o p q r s t u v w x y z', NEVER.join(' ')];
    const tasks = Array.from({ length: Math.floor(rnd() * 12) }, (_, i) => task(`t${i}`, {
      title: pick(titles), created_at: Math.floor(rnd() * 100), deadline_ts: rnd() < 0.3 ? NOW + Math.floor(rnd() * 5) * DAY : null,
      done_minutes: rnd() < 0.1 ? 60 : 0, waiting_since: rnd() < 0.4 ? NOW - Math.floor(rnd() * 30) * DAY : null,
    }));
    const waits = new Map(tasks.filter((t) => t.waiting_since != null).map((t) => [t.id, { on: pick(['Sam', 'w '.repeat(60)]), after: null, since: t.waiting_since, follow_up_ts: rnd() < 0.5 ? NOW - MIN : null }]));
    const f = facts({
      tasks, waits,
      planned: new Set(tasks.filter(() => rnd() < 0.4).map((t) => t.id)),
      notPlanned: new Map(tasks.flatMap((t) => {
        if (waits.has(t.id)) return rnd() < 0.7 ? [[t.id, { reason: 'waiting' }]] : [];
        return rnd() < 0.2 ? [[t.id, { reason: pick(['project_done', 'project_dropped', 'project_paused', 'project_idea']), project: { id: 'p', name: pick(titles) } }]] : [];
      })),
      noRoom: new Map(tasks.filter(() => rnd() < 0.15).map((t) => [t.id, 30])),
      unknowns: [
        ...(rnd() < 0.3 ? [{ type: 'captures_pending', count: 1 + Math.floor(rnd() * 3) }] : []), ...(rnd() < 0.2 ? [{ type: 'inbox_open', count: 2 }] : []),
        ...(rnd() < 0.2 ? [{ type: 'calendar_failed', sources: ['A'] }] : []), ...(rnd() < 0.2 ? [{ type: 'plan_stale' }] : []),
      ],
      dates: tasks.filter((t) => t.deadline_ts != null && rnd() < 0.5).map((t) => ({ id: t.id, title: t.title, deadline_ts: t.deadline_ts, deadline_kind: 'hard', short_minutes: 20 })),
      inbox: rnd() < 0.3 ? { count: 3, items: [{ id: 'i', kind: 'task', title: 'x', created_at: 1 }] } : { count: 0, items: [] },
      projects: rnd() < 0.5 ? [{ id: 'p', name: pick(titles), marks: [{ kind: 'untouched', said: 'Not touched for 3 weeks.', days: 21 }] }] : [],
      over: rnd() < 0.2 ? { active: 5, limit: 3 } : null,
    });
    const a = loopsOf(f);
    // PJ20 (pure): one home each; the counts sum to the open tasks; unplaced listed is what has that home.
    assert.equal(Object.values(a.homes).reduce((x, y) => x + y, 0), tasks.length, `seed ${seed}`);
    const unplaced = tasks.filter((t) => homeOf(t, f) === 'unplaced').map((t) => t.id).sort();
    const listed = a.groups.find((g) => g.kind === 'unplaced');
    assert.equal(listed?.count ?? 0, unplaced.length);
    if (unplaced.length) assert.equal(a.complete, false);
    // PJ21 (pure): complete iff no unknown; the words begin so iff not complete.
    assert.equal(a.complete, a.unknowns.length === 0);
    assert.equal(a.said.startsWith('I cannot be sure:'), !a.complete, `seed ${seed}: ${a.said}`);
    if (!a.complete) assert.ok(!a.said.includes('Nothing I know of is open'));
    // PJ22 (pure part): at most five items, no empty group, groups in order.
    for (const g of a.groups) assert.ok(g.count > 0 && g.items.length <= ITEMS_MAX && g.items.length <= g.count);
    assert.deepEqual(a.groups.map((g) => g.kind), GROUPS.filter((k) => a.groups.some((g) => g.kind === k)));
    // PJ15: under 60 words, no word of the list outside a quoted title, no exclamation mark.
    assert.ok(a.said.split(/\s+/).length < 60, `seed ${seed}: ${a.said.split(/\s+/).length} words`);
    assert.ok(!never.test(outside(a.said)) && !a.said.includes('!'), `seed ${seed}: ${a.said}`);
    assert.equal(loopsWords(a, NOW), a.said);
  }
});
