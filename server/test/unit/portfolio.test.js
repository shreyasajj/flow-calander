// The rules and the words of projects as a portfolio (portfolio.js; 8a Task 2): the contract's
// cases, then PJ6, PJ7, PJ9 (their pure parts) and PJ15 over 300 generated seeds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STATES, plannable, notPlannedOf, activityOf, workOf, limitFacts, nextTaskOf, nextOf, sentencesOf, resumeOf, resumeWords, resumeView, overLimitWords, stateWords, listWords,
  keptWords, KEPT_AS_THOUGHT, nothingNotedWords, NO_SUCH_PROJECT, manyWords, matchProject, FINISH_MINUTES, NEXT_MAX,
  marksOf, MARKS, UNTOUCHED_DAYS, AHEAD_DAYS, WAITING_LONG_DAYS, MARK_DAYS, NO_FINISH_MINUTES, GROWING_ADDED,
} from '../../src/portfolio.js';
import { NEVER } from '../../src/nudge-words.js';
import { seeded } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
// Monday 7 January 2030, 10 AM in the zone the suite runs in.
const NOW = new Date(2030, 0, 7, 10).getTime();
const project = (id, fields = {}) => ({ id, name: id, color: '#123456', created_at: 0, status: 'active', status_at: null, note: '', done_when: '', capture_id: null, ...fields });
const task = (id, fields = {}) => ({ id, title: id, project_id: null, status: 'todo', priority: 'medium', duration_minutes: 60, done_minutes: 0, deadline_ts: null, completed_at: null, created_at: 0, ...fields });
const checkpoint = (id, fields = {}) => ({ id, project_id: null, task_id: null, session_id: null, capture_id: null, text: 'Worked on it.', next: null, source: 'typed', created_at: 0, updated_at: 0, ...fields });

// ---------- plannable ----------

test('what is planned: no project, an active project, a date, or a session holds it; nothing else', () => {
  const none = new Set();
  const held = new Set(['t']);
  for (const status of STATES) {
    const p = project('p', { status });
    assert.equal(plannable(task('t', { project_id: 'p' }), p, none), status === 'active', status);
    assert.equal(plannable(task('t', { project_id: 'p', deadline_ts: NOW + DAY }), p, none), true, `${status}, with a date`);
    assert.equal(plannable(task('t', { project_id: 'p' }), p, held), true, `${status}, held by a session`);
  }
  assert.equal(plannable(task('t'), undefined, none), true, 'no project');
  assert.equal(plannable(task('t', { project_id: 'gone' }), undefined, none), true, 'a project no longer there');
  assert.deepEqual(STATES, ['idea', 'active', 'paused', 'done', 'dropped']);
});

// Phase 8b Task 15: the rule gains `waiting` (default empty): every 8a case reads as before.
test('with no waiting set plannable answers as it did for every generated case of 8a', () => {
  const rule8a = (t, p, held) => !t.project_id || !p || p.status === 'active' || t.deadline_ts != null || held.has(t.id);
  let cases = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const c = generated(seed);
    const held = new Set(c.tasks.filter(() => c.rnd() < 0.2).map((t) => t.id));
    for (const t of c.tasks) {
      const p = c.projects.find((x) => x.id === t.project_id);
      assert.equal(plannable(t, p, held), rule8a(t, p, held), `seed ${seed} ${t.id}`);
      assert.equal(plannable(t, p, held, new Set()), rule8a(t, p, held), `seed ${seed} ${t.id}`);
      assert.deepEqual(notPlannedOf(t, p, held, new Map()), notPlannedOf(t, p, held), `seed ${seed} ${t.id}`);
      cases += 1;
    }
  }
  assert.ok(cases > 1000, String(cases));
});

test('a waiting task is not planned; with a date it is; with its session open it is', () => {
  const waiting = new Set(['t']);
  const none = new Set();
  const active = project('p');
  const paused = project('p', { status: 'paused' });
  assert.equal(plannable(task('t'), undefined, none, waiting), false, 'no project, waiting');
  assert.equal(plannable(task('t', { project_id: 'p' }), active, none, waiting), false, 'an active project, waiting');
  assert.equal(plannable(task('t', { deadline_ts: NOW + DAY }), undefined, none, waiting), true, 'a date is never hidden by a wait');
  assert.equal(plannable(task('t', { project_id: 'p', deadline_ts: NOW + DAY }), paused, none, waiting), true);
  assert.equal(plannable(task('t'), undefined, new Set(['t']), waiting), true, 'held by its session');
  assert.equal(plannable(task('u'), undefined, none, waiting), true, 'another task');
  // Why, on the task: waiting first; with its project also not active, the project beside it.
  assert.deepEqual(notPlannedOf(task('t'), undefined, none, waiting), { reason: 'waiting' });
  assert.deepEqual(notPlannedOf(task('t', { project_id: 'p' }), active, none, waiting), { reason: 'waiting' });
  assert.deepEqual(notPlannedOf(task('t', { project_id: 'p' }), paused, none, waiting), { reason: 'waiting', project: { id: 'p', name: 'p' } });
  assert.equal(notPlannedOf(task('t', { deadline_ts: NOW }), undefined, none, waiting), null);
  assert.equal(notPlannedOf(task('t', { status: 'done' }), undefined, none, waiting), null);
  assert.deepEqual(notPlannedOf(task('u', { project_id: 'p' }), paused, none, waiting), { reason: 'project_paused', project: { id: 'p', name: 'p' } });
});

// ---------- the list's facts ----------

test('work left, open tasks and dated tasks count open tasks only, never below zero each', () => {
  const p = project('p');
  const tasks = [
    task('a', { project_id: 'p', duration_minutes: 90, done_minutes: 30 }),
    task('b', { project_id: 'p', duration_minutes: 30, done_minutes: 45, status: 'in_progress', deadline_ts: NOW }),
    task('c', { project_id: 'p', status: 'done', duration_minutes: 600 }),
    task('d', { project_id: 'q', duration_minutes: 600 }),
    task('e', { project_id: 'p', duration_minutes: null, done_minutes: null }),
  ];
  assert.deepEqual(workOf(p, tasks), { open_tasks: 3, left_minutes: 60, dated_tasks: 1 });
});

test('the last activity is the latest of a session started, a task completed, a note and a change of state; none is null', () => {
  const p = project('p', { status_at: 5 });
  const tasks = [task('a', { project_id: 'p', completed_at: 7 }), task('b', { project_id: 'q', completed_at: 99 })];
  assert.equal(activityOf(p, { tasks }), 7);
  assert.equal(activityOf(p, { tasks, sessions: [{ task_id: 'a', started_at: 8 }, { task_id: 'b', started_at: 50 }] }), 8);
  assert.equal(activityOf(p, { tasks, checkpoints: [checkpoint('c', { project_id: 'p', created_at: 9 }), checkpoint('d', { project_id: 'q', created_at: 60 })] }), 9);
  assert.equal(activityOf(project('p', { status_at: 11 }), { tasks }), 11);
  assert.equal(activityOf(project('x')), null);
});

// ---------- the limit ----------

test('the limit: over at the limit, the project being activated not counted, the facts of each active one', () => {
  const projects = [project('a', { created_at: 1 }), project('b', { created_at: 2 }), project('c', { created_at: 3, status: 'paused' }), project('d', { created_at: 4 })];
  const tasks = [task('t1', { project_id: 'a', duration_minutes: 45 }), task('t2', { project_id: 'b', duration_minutes: 600, completed_at: null })];
  const sessions = [{ task_id: 't2', started_at: NOW - DAY }];
  const facts = limitFacts({ projects, tasks, sessions, limit: 3 });
  assert.deepEqual(facts, {
    over: true, active_count: 3,
    active: [
      { id: 'a', name: 'a', open_tasks: 1, left_minutes: 45, last_activity_at: null },
      { id: 'b', name: 'b', open_tasks: 1, left_minutes: 600, last_activity_at: NOW - DAY },
      { id: 'd', name: 'd', open_tasks: 0, left_minutes: 0, last_activity_at: null },
    ],
    suggest: { finish: 'a', pause: 'd' },
  });
  assert.equal(limitFacts({ projects, tasks, limit: 3, except: 'd' }).over, false, 'the one being activated again is not counted');
  assert.equal(limitFacts({ projects, tasks, limit: 4 }).over, false);
});

test('finish is suggested only at two hours or less, and only for a project with an open task', () => {
  const projects = [project('a', { created_at: 1 }), project('b', { created_at: 2 })];
  const at = (minutes) => limitFacts({ projects, tasks: [task('t', { project_id: 'a', duration_minutes: minutes })], limit: 1 }).suggest.finish;
  assert.equal(at(FINISH_MINUTES), 'a');
  assert.equal(at(FINISH_MINUTES + 15), null);
  assert.equal(limitFacts({ projects, tasks: [], limit: 1 }).suggest.finish, null, 'nothing open: nothing to finish');
  // The least left wins; a tie goes to the older project.
  const two = [task('t1', { project_id: 'a', duration_minutes: 60 }), task('t2', { project_id: 'b', duration_minutes: 30 })];
  assert.equal(limitFacts({ projects, tasks: two, limit: 1 }).suggest.finish, 'b');
  const tie = [task('t1', { project_id: 'a', duration_minutes: 30 }), task('t2', { project_id: 'b', duration_minutes: 30 })];
  assert.equal(limitFacts({ projects, tasks: tie, limit: 1 }).suggest.finish, 'a');
});

test('pause is never the project suggested to finish: the one touched longest ago, never touched first, ties by age', () => {
  const projects = [project('a', { created_at: 1, status_at: NOW - DAY }), project('b', { created_at: 2, status_at: NOW - 2 * DAY }), project('c', { created_at: 3 })];
  assert.equal(limitFacts({ projects, limit: 1 }).suggest.pause, 'c', 'never touched');
  const tasks = [task('t', { project_id: 'c', duration_minutes: 30 })];
  assert.deepEqual(limitFacts({ projects, tasks, limit: 1 }).suggest, { finish: 'c', pause: 'b' });
  const twins = [project('x', { created_at: 5 }), project('y', { created_at: 4 })];
  assert.equal(limitFacts({ projects: twins, limit: 1 }).suggest.pause, 'y');
  const alone = [project('a')];
  assert.deepEqual(limitFacts({ projects: alone, tasks: [task('t', { project_id: 'a' })], limit: 1 }).suggest, { finish: 'a', pause: null });
  assert.deepEqual(limitFacts({ projects: [], limit: 3 }).suggest, { finish: null, pause: null });
});

test('the limit in words: the error, and said with what each suggestion rests on', () => {
  const projects = [project('Flow', { created_at: 1, status_at: NOW - 3 * H }), project('Garden', { created_at: 2, status_at: NOW - 12 * DAY }), project('Tax', { created_at: 3, status_at: NOW - DAY })];
  const facts = limitFacts({ projects, tasks: [task('t', { project_id: 'Flow', duration_minutes: 45 })], limit: 3 });
  assert.deepEqual(overLimitWords(facts, 3, NOW), {
    error: 'That would be 4 active projects. Your limit is 3.',
    said: 'That would be 4 active projects; your limit is 3. ‘Flow’ has 45 minutes left. ‘Garden’ was last touched 12 days ago.',
  });
  const fresh = limitFacts({ projects: [project('New')], limit: 1 });
  assert.equal(overLimitWords(fresh, 1, NOW).said, 'That would be 2 active projects; your limit is 1. ‘New’ has had no work on it.');
  const touched = (at) => overLimitWords(limitFacts({ projects: [project('A', { status_at: at })], limit: 1 }), 1, NOW).said;
  assert.match(touched(NOW - H), /‘A’ was last touched today\.$/);
  assert.match(touched(NOW - DAY - H), /‘A’ was last touched yesterday\.$/);
  assert.equal(overLimitWords(limitFacts({ projects: [], limit: 0 }), 0, NOW).said, 'That would be 1 active project; your limit is 0.');
});

// Phase 8b F1 (Decision 24): what a further project adds, and how much of it finds no room; never what it delays.
test('the limit in words names the minutes with no room and never a task delayed', () => {
  const facts = limitFacts({ projects: [project('A', { status_at: NOW - H })], limit: 1 });
  const base = 'That would be 2 active projects; your limit is 1. ‘A’ was last touched today.';
  const said = (impact) => overLimitWords(facts, 1, NOW, impact).said;
  assert.equal(said({ added_minutes: 300, late: [], unplaced_minutes: 180, horizon_days: 14 }), `${base} About 3 hours of it would find no room in the next 14 days.`);
  assert.equal(said({ added_minutes: 0, late: [], unplaced_minutes: 70, horizon_days: 7 }), `${base} About an hour of it would find no room in the next 7 days.`);
  assert.equal(said({ added_minutes: 0, late: [], unplaced_minutes: 45, horizon_days: 1 }), `${base} About 45 minutes of it would find no room in the next day.`);
  assert.equal(said({ added_minutes: 0, late: [], unplaced_minutes: 150, horizon_days: 7 }), `${base} About 3 hours of it would find no room in the next 7 days.`);
  assert.equal(said({ added_minutes: 480, late: [], unplaced_minutes: 0, horizon_days: 14 }), base, 'with room for all of it, nothing is said');
  assert.equal(said(null), base, 'no impact: a project with nothing to plan');
  assert.equal(said(undefined), base);
  for (const s of [said({ added_minutes: 0, late: [], unplaced_minutes: 600, horizon_days: 14 })]) {
    assert.doesNotMatch(s, /delay|late|behind/i);
    assert.ok(!NEVER_RE.test(plain(s)), s);
  }
});

// ---------- the next task ----------

test('the next task: for an active project the earliest planned, else by priority and age; none with nothing open', () => {
  const tasks = [
    task('low', { project_id: 'p', priority: 'low', created_at: 1 }),
    task('high', { project_id: 'p', priority: 'high', created_at: 3 }),
    task('asap', { project_id: 'p', priority: 'asap', created_at: 4, status: 'done' }),
    task('high2', { project_id: 'p', priority: 'high', created_at: 2 }),
    task('odd', { project_id: 'p', priority: 'whenever', created_at: 0 }),
  ];
  const blocks = [{ task_id: 'low', start_ts: NOW + H }, { task_id: 'other', start_ts: NOW }];
  assert.deepEqual(nextTaskOf(project('p'), tasks, blocks), { id: 'low', title: 'low' });
  assert.deepEqual(nextTaskOf(project('p', { status: 'paused' }), tasks, blocks), { id: 'high2', title: 'high2' }, 'paused: by priority, then age');
  assert.deepEqual(nextTaskOf(project('p'), tasks), { id: 'high2', title: 'high2' }, 'nothing planned');
  assert.equal(nextTaskOf(project('p'), [task('x', { project_id: 'p', status: 'done' })]), null);
});

// ---------- the next step of a note ----------

test('the example of the specification: the next step is "Next time I need to check the reverse proxy configuration"', () => {
  const text = 'Got the containers building. Next time I need to check the reverse proxy configuration.';
  assert.equal(nextOf(text), 'Next time I need to check the reverse proxy configuration');
});

test('a note with no next step has none', () => {
  for (const text of ['Got the containers building.', 'The next door neighbour called', 'nextcloud is up', 'I do not need to do anything', '']) assert.equal(nextOf(text), null, text);
});

test('two next steps: the last one', () => {
  assert.equal(nextOf('Next step: write the tests. Then lunch; still need to fix the build'), 'still need to fix the build');
  assert.equal(nextOf('next, the docs!\nTo do: ship it?'), 'To do: ship it');
});

test('each phrasing of the rule is a next step, in any case', () => {
  for (const s of ['Next time, the docs', 'next step is the docs', 'NEXT UP the docs', 'next thing the docs', 'next I write', 'next is the docs', 'next : the docs', 'next, the docs',
    'Next: the docs', 'I still need to write', 'still have to write', 'then I need to write', 'then i have to write', 'todo: write', 'To do: write']) {
    assert.equal(nextOf(`Done for today. ${s}.`), s, s);
  }
});

test('a dot inside a word, an address or a version does not end the next step (review M1)', () => {
  assert.equal(nextOf('Next time I need to edit docker-compose.yml and restart nginx.'), 'Next time I need to edit docker-compose.yml and restart nginx');
  assert.equal(nextOf('Next: read https://docs.example.io/guide'), 'Next: read https://docs.example.io/guide');
  assert.equal(nextOf('Next step is v1.3'), 'Next step is v1.3');
  assert.equal(nextOf('I still need to e.g. check logs'), 'I still need to e.g. check logs');
  assert.equal(nextOf('Fixed the build. I still need to e.g. check logs, i.e. the proxy ones.'), 'I still need to e.g. check logs, i.e. the proxy ones');
});

test('"next" as a plain word is not a next step (review M1)', () => {
  for (const text of ['Next week is the demo', 'what comes next is unclear', 'The next door neighbour called.', 'Next Tuesday I am away', 'It is the next one in the list.']) {
    assert.equal(nextOf(text), null, text);
  }
  assert.equal(nextOf('Next week is the demo. Next step: the slides'), 'Next step: the slides');
});

test('a sentence ends at . ! ? ; followed by a space or the end, or at a line end (review M1)', () => {
  assert.deepEqual(sentencesOf('Edit a.b and c;d. Then e!f? Done'), ['Edit a.b and c;d', 'Then e!f', 'Done']);
  assert.deepEqual(sentencesOf('One. two, e.g. three, i.e. this etc. and U.S. law\nFour'), ['One', 'two, e.g. three, i.e. this etc. and U.S. law', 'Four'], 'the dot of an abbreviation');
});

test('a next step longer than 300 characters is not one step', () => {
  const long = `Next step: ${'a'.repeat(NEXT_MAX)}`;
  assert.equal(nextOf(long), null);
  assert.equal(nextOf(`Next step: one. ${long}`), null, 'the last matching one is the step, and it is too long');
  assert.equal(nextOf(`Next: ${'a'.repeat(NEXT_MAX - 6)}`).length, NEXT_MAX);
});

test('sentences are the pieces between . ! ? ; and line ends, trimmed', () => {
  assert.deepEqual(sentencesOf(' One. Two!  Three? Four; Five\r\nSix\n\n'), ['One', 'Two', 'Three', 'Four', 'Five', 'Six']);
});

// ---------- the resume ----------

test('the resume is the newest note of the task or of its project, never of another project', () => {
  const notes = [
    checkpoint('c1', { task_id: 't', project_id: 'p', created_at: 1 }),
    checkpoint('c2', { project_id: 'p', created_at: 3 }),
    checkpoint('c3', { project_id: 'q', created_at: 9 }),
    checkpoint('c4', { task_id: 't', created_at: 2 }),
  ];
  assert.equal(resumeOf(notes, task('t', { project_id: 'p' })).id, 'c2');
  assert.equal(resumeOf(notes, task('t')).id, 'c4', 'a task with no project: its own notes only');
  assert.equal(resumeOf(notes, task('u')), null);
  assert.equal(resumeOf(notes.filter((c) => c.id !== 'c2'), task('t', { project_id: 'p' })).id, 'c4', 'after a deletion, the one before');
});

test('the resume in words: the next step, or the first thirty words; spoken, a next step is cut at 25 words', () => {
  const at = NOW - DAY + 7 * H; // yesterday at 5 PM
  assert.equal(resumeWords(checkpoint('c', { created_at: at, next: 'Next: check the proxy' }), NOW), 'Last time, yesterday at 5 PM: Next: check the proxy');
  assert.equal(resumeWords(checkpoint('c', { created_at: NOW - H, text: 'Fixed  the\nbuild.' }), NOW), 'Last time, today at 9 AM, you said: Fixed  the\nbuild.');
  const words = Array.from({ length: 40 }, (_, i) => `w${i}`);
  const long = resumeWords(checkpoint('c', { created_at: at, text: `  ${words.join(' ')}` }), NOW);
  assert.equal(long, `Last time, yesterday at 5 PM, you said: ${words.slice(0, 30).join(' ')}…`);
  const step = `next ${words.join(' ')}`;
  assert.equal(resumeWords(checkpoint('c', { created_at: at, next: step }), NOW, { spoken: true }), `Last time, yesterday at 5 PM: next ${words.slice(0, 24).join(' ')}…`);
  assert.equal(resumeWords(checkpoint('c', { created_at: at, next: step }), NOW), `Last time, yesterday at 5 PM: ${step}`, 'shown whole');
  assert.equal(resumeWords(checkpoint('c', { created_at: at, next: 'next one' }), NOW, { spoken: true }), 'Last time, yesterday at 5 PM: next one');
  assert.match(resumeWords(checkpoint('c', { created_at: NOW - 3 * DAY, next: 'next one' }), NOW), /^Last time, on Friday 4 January at 10 AM: next one$/);
  assert.deepEqual(resumeView(checkpoint('c', { created_at: at, text: 'Next: x', next: 'Next: x' }), NOW),
    { checkpoint_id: 'c', at, text: 'Next: x', next: 'Next: x', said: 'Last time, yesterday at 5 PM: Next: x' });
});

// ---------- the words said back ----------

test('a change of state said back: the state, what left the plan, and what stays because it has a date', () => {
  const p = (status) => project('Flow', { status });
  assert.equal(stateWords(p('active'), undefined, NOW), '‘Flow’ is active.');
  assert.equal(stateWords(p('idea'), undefined, NOW), '‘Flow’ is kept as an idea.');
  assert.equal(stateWords(p('done'), { unplanned: 0, dated: [] }, NOW), '‘Flow’ is finished.');
  assert.equal(stateWords(p('dropped'), { unplanned: 1, dated: [] }, NOW), '‘Flow’ is dropped. 1 task left the plan.');
  assert.equal(stateWords(p('paused'), { unplanned: 3, dated: [{ title: 'Report', deadline_ts: new Date(2030, 0, 11, 17).getTime() }] }, NOW),
    '‘Flow’ is paused. 3 tasks left the plan; ‘Report’ stays, it is due Friday at 5 PM.');
  assert.equal(stateWords(p('paused'), { unplanned: 0, dated: [{ title: 'Report', deadline_ts: NOW + 2 * H }] }, NOW), '‘Flow’ is paused. ‘Report’ stays, it is due today at 12 PM.');
  const dated = ['A', 'B', 'C', 'D'].map((title) => ({ title, deadline_ts: NOW + DAY }));
  assert.equal(stateWords(p('paused'), { unplanned: 0, dated: dated.slice(0, 2) }, NOW), '‘Flow’ is paused. ‘A’ and ‘B’ stay, each has a date.');
  assert.equal(stateWords(p('paused'), { unplanned: 0, dated }, NOW), '‘Flow’ is paused. ‘A’, ‘B’ and 2 others stay, each has a date.');
});

test('the portfolio in words', () => {
  const ps = [project('A'), project('B'), project('C'), project('D', { status: 'paused' }), project('E', { status: 'paused' }), ...['F', 'G', 'H', 'I'].map((n) => project(n, { status: 'idea' })), project('J', { status: 'done' })];
  assert.equal(listWords(ps), '3 active: ‘A’, ‘B’ and ‘C’. 2 paused. 4 ideas.');
  assert.equal(listWords([project('A', { status: 'idea' })]), 'None active. 1 idea.');
  assert.equal(listWords([]), 'There are no projects.');
  const many = Array.from({ length: 7 }, (_, i) => project(`P${i}`));
  assert.equal(listWords(many), '7 active: ‘P0’, ‘P1’, ‘P2’, ‘P3’, ‘P4’ and 2 others.');
});

test('the answers about a note and a name', () => {
  assert.equal(keptWords(project('Flow')), 'Kept for ‘Flow’.');
  assert.equal(KEPT_AS_THOUGHT, 'Kept as a thought: no session was running and no project was named.');
  assert.equal(nothingNotedWords(project('Flow')), 'Nothing was noted for ‘Flow’.');
  assert.equal(NO_SUCH_PROJECT, 'I know no project called that.');
  assert.equal(manyWords(['Flow app', 'Flow server']), 'More than one project matches: ‘Flow app’ and ‘Flow server’.');
});

test('a name said: the same name, else the only one it starts, else the only one containing it', () => {
  const ps = [project('Flow', { name: 'Flow' }), project('fa', { name: 'Flow app' }), project('fs', { name: 'Flow server' }), project('g', { name: 'Garden  shed' }), project('h', { name: 'Home server' })];
  assert.equal(matchProject(ps, ' flow ').project.id, 'Flow');
  assert.equal(matchProject(ps, 'flow a').project.id, 'fa');
  assert.deepEqual(matchProject(ps, 'flow s'), { project: ps[2] });
  assert.equal(matchProject(ps, 'garden shed').project.id, 'g');
  assert.equal(matchProject(ps, 'shed').project.id, 'g');
  assert.deepEqual(matchProject(ps, 'server'), { many: ['Flow server', 'Home server'], ids: ['fs', 'h'] });
  assert.deepEqual(matchProject(ps.slice(1), 'flow'), { many: ['Flow app', 'Flow server'], ids: ['fa', 'fs'] });
  assert.deepEqual(matchProject(ps, 'boat'), { none: true });
  assert.deepEqual(matchProject(ps, '  '), { none: true });
  assert.deepEqual(matchProject(ps, undefined), { none: true });
});

test('two projects of one name: the one whose state fits what is asked; several fitting are said, never guessed (review: duplicate names)', () => {
  const ps = [project('f1', { name: 'Flow', status: 'done' }), project('f2', { name: 'Flow', status: 'active' }), project('f3', { name: 'Flow', status: 'paused' })];
  const active = (p) => p.status === 'active';
  const notActive = (p) => p.status !== 'active';
  assert.equal(matchProject(ps, 'flow', active).project.id, 'f2');
  assert.deepEqual(matchProject(ps, 'flow', notActive), { many: ['Flow', 'Flow'], ids: ['f1', 'f3'] });
  assert.deepEqual(matchProject(ps, 'flow'), { many: ['Flow', 'Flow', 'Flow'], ids: ['f1', 'f2', 'f3'] });
  // None fits: the one of that name, or every one of it, as without a preference.
  assert.equal(matchProject(ps.slice(0, 1), 'flow', active).project.id, 'f1');
  assert.deepEqual(matchProject(ps.slice(0, 2), 'flow', () => false), { many: ['Flow', 'Flow'], ids: ['f1', 'f2'] });
  assert.equal(manyWords(['Flow', 'Flow']), 'There are 2 projects called ‘Flow’. Rename one in Flow to tell them apart.');
});

// ---------- properties over generated cases ----------

const NEVER_RE = new RegExp(`\\b(?:${NEVER.join('|')})\\b`, 'i');
const PIECES = ['Fixed the build', 'Next time I need to check the proxy', 'next, the docs', 'still need to call Sam', 'todo: ship', 'The next door neighbour called',
  'Lunch', '  ', 'Next step: ' + 'x'.repeat(320), 'then I have to rest', 'नमस्ते next: पढ़ना', 'emoji 🎉 next up 🎉🎉', 'Next'];
const SEPARATORS = ['. ', '! ', '? ', '; ', '\n', '\r\n', ' '];

/** One generated case: projects, tasks, sessions and notes, from a seed. */
function generated(seed) {
  const rnd = seeded(seed);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const projects = Array.from({ length: 1 + Math.floor(rnd() * 6) }, (_, i) => project(`p${i}`, {
    name: pick(['Flow', 'Flow app', 'Garden', 'Tax', 'Home server', 'A very long project name that goes on and on']), status: pick(STATES), created_at: Math.floor(rnd() * 10),
    status_at: rnd() < 0.5 ? null : NOW - Math.floor(rnd() * 30) * DAY,
  }));
  const tasks = Array.from({ length: Math.floor(rnd() * 12) }, (_, i) => task(`t${i}`, {
    project_id: rnd() < 0.8 ? pick(projects).id : null, status: pick(['todo', 'todo', 'in_progress', 'done']), duration_minutes: pick([15, 30, 45, 60, 120, 300]),
    done_minutes: pick([0, 0, 15, 90]), priority: pick(['asap', 'high', 'medium', 'low']), deadline_ts: rnd() < 0.3 ? NOW + Math.floor(rnd() * 9) * DAY : null,
    completed_at: rnd() < 0.3 ? NOW - Math.floor(rnd() * 20) * DAY : null, created_at: Math.floor(rnd() * 100),
  }));
  const sessions = tasks.filter(() => rnd() < 0.3).map((t) => ({ task_id: t.id, started_at: NOW - Math.floor(rnd() * 40) * DAY }));
  const checkpoints = Array.from({ length: Math.floor(rnd() * 8) }, (_, i) => {
    const text = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => pick(PIECES)).map((p) => p + pick(SEPARATORS)).join('');
    const on = pick([...tasks, null]);
    return checkpoint(`c${i}`, { text, next: nextOf(text), task_id: on?.id ?? null, project_id: on ? on.project_id : pick(projects).id, created_at: NOW - Math.floor(rnd() * 1000) * H + i });
  });
  return { projects, tasks, sessions, checkpoints, limit: 1 + Math.floor(rnd() * 4), rnd, pick };
}

/** What a sentence says outside its quoted names. */
const plain = (text) => text.replace(/‘[^’]*’/g, '‘’');

test('PJ6, PJ7, PJ9 and PJ15 hold on 300 generated cases', () => {
  const tallies = { over: 0, finish: 0, pause: 0, next: 0, resumes: 0, many: 0 };
  for (let seed = 1; seed <= 300; seed++) {
    const c = generated(seed);
    const label = `seed ${seed}`;
    // PJ6: each active entry is a recount; suggest follows its rule.
    const except = c.pick([null, ...c.projects.map((p) => p.id)]);
    const facts = limitFacts({ ...c, except });
    const active = c.projects.filter((p) => p.status === 'active' && p.id !== except);
    assert.equal(facts.active_count, active.length, label);
    assert.equal(facts.over, active.length >= c.limit, label);
    for (const entry of facts.active) {
      const mine = c.tasks.filter((t) => t.project_id === entry.id && ['todo', 'in_progress'].includes(t.status));
      assert.equal(entry.open_tasks, mine.length, label);
      assert.equal(entry.left_minutes, mine.reduce((s, t) => s + Math.max(0, t.duration_minutes - t.done_minutes), 0), label);
      const times = [...c.sessions.filter((s) => c.tasks.some((t) => t.id === s.task_id && t.project_id === entry.id)).map((s) => s.started_at),
        ...c.tasks.filter((t) => t.project_id === entry.id && t.completed_at != null).map((t) => t.completed_at),
        ...c.checkpoints.filter((k) => k.project_id === entry.id).map((k) => k.created_at), c.projects.find((p) => p.id === entry.id).status_at].filter((x) => x != null);
      assert.equal(entry.last_activity_at, times.length ? Math.max(...times) : null, label);
    }
    const { finish, pause } = facts.suggest;
    if (finish) {
      const f = facts.active.find((p) => p.id === finish);
      assert.ok(f.open_tasks > 0 && f.left_minutes <= FINISH_MINUTES, label);
      assert.ok(facts.active.every((p) => p.open_tasks === 0 || p.left_minutes >= f.left_minutes), label);
      tallies.finish += 1;
    } else assert.ok(facts.active.every((p) => p.open_tasks === 0 || p.left_minutes > FINISH_MINUTES), label);
    if (pause) {
      assert.notEqual(pause, finish, label);
      const age = (p) => p.last_activity_at ?? -Infinity;
      const pp = facts.active.find((p) => p.id === pause);
      assert.ok(facts.active.filter((p) => p.id !== finish).every((p) => age(p) >= age(pp)), label);
      tallies.pause += 1;
    } else assert.ok(facts.active.every((p) => p.id === finish), label);
    if (facts.over) tallies.over += 1;
    // PJ7: next is null or a part of the text; the resume less its frame is a prefix or a sentence of the text.
    for (const k of c.checkpoints) {
      assert.ok(k.next === null || k.text.includes(k.next), label);
      if (k.next) {
        assert.ok(sentencesOf(k.text).includes(k.next), label);
        tallies.next += 1;
      }
      for (const spoken of [false, true]) {
        const said = resumeWords(k, NOW, { spoken });
        const body = said.slice(said.indexOf(': ') + 2).replace(/…$/, '');
        const ok = k.text.trim().startsWith(body) || sentencesOf(k.text).some((s) => s.startsWith(body));
        assert.ok(ok, `${label}: ${said}`);
        if (spoken) assert.ok(said.split(/\s+/).length < 60, `${label}: ${said}`);
      }
    }
    // PJ9: the resume of every task is the newest note of the task or its project, never another project's.
    for (const t of c.tasks) {
      const r = resumeOf(c.checkpoints, t);
      const applies = c.checkpoints.filter((k) => k.task_id === t.id || (t.project_id && k.project_id === t.project_id));
      if (!applies.length) assert.equal(r, null, label);
      else {
        assert.equal(r.created_at, Math.max(...applies.map((k) => k.created_at)), label);
        assert.ok(r.task_id === t.id || r.project_id === t.project_id, label);
        tallies.resumes += 1;
      }
    }
    // PJ15: every sentence: no word of the list, no exclamation mark, under 60 words, names quoted.
    const left = { unplanned: Math.floor(c.rnd() * 5), dated: c.tasks.filter((t) => t.deadline_ts).slice(0, Math.floor(c.rnd() * 4)) };
    const said = [
      overLimitWords(facts, c.limit, NOW).error, overLimitWords(facts, c.limit, NOW).said, listWords(c.projects),
      overLimitWords(facts, c.limit, NOW, { added_minutes: 0, late: [], unplaced_minutes: left.unplanned * 97, horizon_days: 7 + left.unplanned }).said, KEPT_AS_THOUGHT, NO_SUCH_PROJECT,
      ...c.projects.flatMap((p) => [stateWords(p, left, NOW), stateWords(p, undefined, NOW), keptWords(p), nothingNotedWords(p)]),
      manyWords(c.projects.map((p) => p.name)),
    ];
    const match = matchProject(c.projects, c.pick(['flow', 'server', 'garden', 'nothing', 'a very']));
    if (match.many) tallies.many += 1;
    for (const s of said) {
      assert.ok(!NEVER_RE.test(plain(s)), `${label}: ${s}`);
      assert.ok(!plain(s).includes('!'), `${label}: ${s}`);
      assert.ok(s.split(/\s+/).length < 60, `${label}: ${s}`);
      for (const p of c.projects) if (s.includes(p.name)) assert.ok(s.includes('‘'), `${label}: ${s}`);
    }
    for (const k of c.checkpoints) {
      // The frame only: what follows it is the owner's own words.
      const s = resumeWords(k, NOW, { spoken: true });
      assert.ok(!NEVER_RE.test(s.slice(0, s.indexOf(': '))), `${label}: ${s}`);
    }
  }
  // The cases are not trivial.
  assert.ok(tallies.over >= 40 && tallies.finish >= 40 && tallies.pause >= 80 && tallies.next >= 100 && tallies.resumes >= 200 && tallies.many >= 20, JSON.stringify(tallies));
});

// ---------- marks (Phase 8b Task 18) ----------

/** A project's view as marksOf reads it: active, two hours left over two open tasks, planned tomorrow. */
const view = (fields = {}) => ({
  status: 'active', created_at: NOW - 30 * DAY, last_activity_at: NOW - DAY, open_tasks: 3, left_minutes: 300, waiting_tasks: 0, free_left_minutes: 300, next_block_at: NOW + DAY, worked: true,
  focus_minutes_14d: 0, done_14d: 0, added_14d: 0, ...fields,
});
const marks = (fields, stale = false) => marksOf(view(fields), { now: NOW, stale });

test('the constants of the marks', () => {
  assert.deepEqual([UNTOUCHED_DAYS, AHEAD_DAYS, WAITING_LONG_DAYS, FINISH_MINUTES], [21, 7, 14, 120]);
  assert.deepEqual(MARKS, ['blocked', 'no_next', 'no_time_ahead', 'untouched', 'nearly_done', 'no_finish', 'growing']);
  assert.deepEqual(marks({}), []);
});

// Phase 11, Task 7: two more marks.
test('the constants of the two marks', () => {
  assert.deepEqual([MARK_DAYS, NO_FINISH_MINUTES, GROWING_ADDED], [14, 300, 4]);
});

test('no finish: five hours or more in focus in two weeks, nothing of it done, something open', () => {
  const said = 'Time has gone in and nothing was finished in two weeks.';
  assert.deepEqual(marks({ focus_minutes_14d: 300 }), [{ kind: 'no_finish', said, focus_minutes: 300 }]);
  assert.deepEqual(marks({ focus_minutes_14d: 299 }), []);
  assert.deepEqual(marks({ focus_minutes_14d: 600, done_14d: 1 }), []);
  assert.deepEqual(marks({ focus_minutes_14d: 600, open_tasks: 0, left_minutes: 0, free_left_minutes: 0, next_block_at: null }).map((m) => m.kind), ['no_next']);
});

test('growing: four or more added in two weeks and at least twice as many as done', () => {
  assert.deepEqual(marks({ added_14d: 6, done_14d: 2 }), [{ kind: 'growing', said: 'Growing: 6 tasks added in two weeks, 2 done.', added: 6, done: 2 }]);
  assert.deepEqual(marks({ added_14d: 4 })[0].said, 'Growing: 4 tasks added in two weeks.', 'none done is not said (review L8)');
  assert.deepEqual(marks({ added_14d: 3 }), []);
  assert.deepEqual(marks({ added_14d: 6, done_14d: 4 }), []);
  // At most one of the two, no finish first.
  assert.deepEqual(marks({ added_14d: 6, focus_minutes_14d: 400 }).map((m) => m.kind), ['no_finish']);
});

test('nearly done is never growing; either new mark stands beside one of the first four', () => {
  assert.deepEqual(marks({ open_tasks: 1, left_minutes: 45, free_left_minutes: 45, added_14d: 8, done_14d: 1 }).map((m) => m.kind), ['nearly_done']);
  assert.deepEqual(marks({ last_activity_at: NOW - 40 * DAY, added_14d: 5 }).map((m) => m.kind), ['untouched', 'growing']);
});

test('blocked: open tasks and every one waits; one that does not wait is not blocked', () => {
  assert.deepEqual(marks({ waiting_tasks: 3, free_left_minutes: 0 }), [{ kind: 'blocked', said: 'Everything in it waits.', waiting_tasks: 3 }]);
  assert.deepEqual(marks({ waiting_tasks: 2 }), []);
});

test('no next step: no open task', () => {
  assert.deepEqual(marks({ open_tasks: 0, left_minutes: 0, free_left_minutes: 0, next_block_at: null }), [{ kind: 'no_next', said: 'No next step.' }]);
});

test('no time ahead: a block on the eighth day is none; on the seventh there is; a stale plan says nothing; nothing free left says nothing', () => {
  const none = [{ kind: 'no_time_ahead', said: 'No time planned in the next seven days.', left_minutes: 300 }];
  assert.deepEqual(marks({ next_block_at: NOW + 7 * DAY + MIN }), none);
  assert.deepEqual(marks({ next_block_at: null }), none);
  assert.deepEqual(marks({ next_block_at: NOW + 7 * DAY - MIN }), []);
  assert.deepEqual(marks({ next_block_at: null }, true), [], 'a stale plan gives no no_time_ahead');
  assert.deepEqual(marks({ next_block_at: null, free_left_minutes: 0 }), [], 'only dated or waiting work left');
});

test('untouched: 21 days or more, in whole weeks; twenty days is not untouched; with no activity, from its making', () => {
  assert.deepEqual(marks({ last_activity_at: NOW - 21 * DAY }), [{ kind: 'untouched', said: 'Not touched for 3 weeks.', days: 21 }]);
  assert.deepEqual(marks({ last_activity_at: NOW - 30 * DAY }), [{ kind: 'untouched', said: 'Not touched for 4 weeks.', days: 30 }]);
  assert.deepEqual(marks({ last_activity_at: NOW - 20 * DAY }), []);
  assert.deepEqual(marks({ last_activity_at: null, created_at: NOW - 22 * DAY }), [{ kind: 'untouched', said: 'Not touched for 3 weeks.', days: 22 }]);
  assert.deepEqual(marks({ last_activity_at: null, created_at: NOW - 2 * DAY }), []);
});

test('nearly done: one or two open tasks and two hours or less; three open tasks are not; a blocked project is not', () => {
  assert.deepEqual(marks({ open_tasks: 1, left_minutes: 45, free_left_minutes: 45 }), [{ kind: 'nearly_done', said: 'Nearly done: 45 minutes left in 1 task.', open_tasks: 1, left_minutes: 45 }]);
  assert.deepEqual(marks({ open_tasks: 2, left_minutes: 120, free_left_minutes: 120 })[0].said, 'Nearly done: 2 hours left in 2 tasks.');
  assert.deepEqual(marks({ open_tasks: 1, left_minutes: 0, free_left_minutes: 0 })[0].said, 'Nearly done: 1 task left.');
  assert.deepEqual(marks({ open_tasks: 3, left_minutes: 90, free_left_minutes: 90 }), []);
  assert.deepEqual(marks({ open_tasks: 2, left_minutes: 121, free_left_minutes: 121 }), []);
  assert.deepEqual(marks({ open_tasks: 2, left_minutes: 60, waiting_tasks: 2, free_left_minutes: 0 }).map((m) => m.kind), ['blocked']);
});

test('review L5: nearly done only once some of its work was done', () => {
  assert.deepEqual(marks({ open_tasks: 1, left_minutes: 45, free_left_minutes: 45, worked: false }), []);
  assert.deepEqual(marks({ open_tasks: 1, left_minutes: 45, free_left_minutes: 45, worked: true }).map((m) => m.kind), ['nearly_done']);
});

test('at most one of the first four, in order; nearly done may stand beside it', () => {
  // Untouched and no time ahead together: no time ahead first.
  assert.deepEqual(marks({ last_activity_at: NOW - 40 * DAY, next_block_at: null }).map((m) => m.kind), ['no_time_ahead']);
  // Blocked over untouched.
  assert.deepEqual(marks({ last_activity_at: NOW - 40 * DAY, waiting_tasks: 3, free_left_minutes: 0 }).map((m) => m.kind), ['blocked']);
  // Untouched and nearly done.
  assert.deepEqual(marks({ last_activity_at: NOW - 40 * DAY, open_tasks: 1, left_minutes: 30, free_left_minutes: 30 }).map((m) => m.kind), ['untouched', 'nearly_done']);
});

test('a paused project, an idea and a finished one have no marks', () => {
  for (const status of STATES.filter((x) => x !== 'active')) assert.deepEqual(marks({ status, open_tasks: 0, last_activity_at: NOW - 90 * DAY }), [], status);
  // Neither of Phase 11's two.
  for (const status of STATES.filter((x) => x !== 'active')) assert.deepEqual(marks({ status, focus_minutes_14d: 900, added_14d: 9 }), [], status);
});

test('every mark\'s facts equal a recount, and its words pass the list (PJ24, PJ15), over 300 generated views', () => {
  const never = new RegExp(`\\b(?:${NEVER.join('|')})\\b`, 'i');
  let judged = 0;
  const seen = { no_finish: 0, growing: 0 };
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(18000 + seed);
    const open = Math.floor(rnd() * 5);
    const waiting = Math.floor(rnd() * (open + 1));
    const left = open ? Math.floor(rnd() * 400) : 0;
    const free = waiting === open ? 0 : Math.floor(rnd() * (left + 1));
    const v = view({
      status: rnd() < 0.8 ? 'active' : STATES[Math.floor(rnd() * STATES.length)], open_tasks: open, waiting_tasks: waiting, left_minutes: left, free_left_minutes: free,
      last_activity_at: rnd() < 0.2 ? null : NOW - Math.floor(rnd() * 40) * DAY, created_at: NOW - Math.floor(rnd() * 60) * DAY,
      next_block_at: rnd() < 0.3 ? null : NOW + Math.floor(rnd() * 10 * 24) * H, worked: rnd() < 0.7,
      focus_minutes_14d: Math.floor(rnd() * 900), done_14d: rnd() < 0.4 ? 0 : 1 + Math.floor(rnd() * 3), added_14d: Math.floor(rnd() * 9),
    });
    const stale = rnd() < 0.2;
    const got = marksOf(v, { now: NOW, stale });
    // The recount, plainly from the view.
    const expect = [];
    if (v.status === 'active') {
      const days = Math.floor((NOW - (v.last_activity_at ?? v.created_at)) / DAY);
      const blocked = v.open_tasks > 0 && v.waiting_tasks === v.open_tasks;
      const first = blocked ? 'blocked' : v.open_tasks === 0 ? 'no_next'
        : v.free_left_minutes > 0 && !stale && (v.next_block_at == null || v.next_block_at >= NOW + 7 * DAY) ? 'no_time_ahead' : days >= 21 ? 'untouched' : null;
      if (first) expect.push(first);
      const nearly = v.open_tasks >= 1 && v.open_tasks <= 2 && v.left_minutes <= 120 && !blocked && v.worked;
      if (nearly) expect.push('nearly_done');
      if (v.focus_minutes_14d >= 300 && v.done_14d === 0 && v.open_tasks >= 1) expect.push('no_finish');
      else if (!nearly && v.added_14d >= 4 && v.added_14d >= 2 * v.done_14d) expect.push('growing');
    }
    assert.deepEqual(got.map((m) => m.kind), expect, `seed ${seed}`);
    for (const k of expect) if (k in seen) seen[k] += 1;
    for (const m of got) {
      assert.ok(!never.test(m.said) && !m.said.includes('!') && m.said.length <= 80, m.said);
      if (m.kind === 'nearly_done') assert.deepEqual([m.open_tasks, m.left_minutes], [v.open_tasks, v.left_minutes]);
      if (m.kind === 'blocked') assert.equal(m.waiting_tasks, v.waiting_tasks);
      if (m.kind === 'no_time_ahead') assert.equal(m.left_minutes, v.left_minutes);
      if (m.kind === 'no_finish') assert.equal(m.focus_minutes, v.focus_minutes_14d);
      if (m.kind === 'growing') assert.deepEqual([m.added, m.done], [v.added_14d, v.done_14d]);
    }
    judged += 1;
  }
  assert.equal(judged, 300);
  assert.ok(seen.no_finish >= 20 && seen.growing >= 20, JSON.stringify(seen));
});
