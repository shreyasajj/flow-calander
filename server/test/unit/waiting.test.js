process.env.TZ = 'UTC'; // The sentences' days are written on the UTC clock.
// Unit: what waits (waiting.js; Phase 8b Task 15): the rule of section B over cases, then over a seeded
// generator of open and done tasks with random columns, chains and circles (no planner): a wait on a
// person while waiting_on holds text, a wait on a task only while that task is open, a circle waits on
// no task, a chain that leads back is refused, and no clock value changes what waitingOf answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  waitingOf, circularOf, chainRefusal, waitFields, waitView, WaitError, CHAIN_MAX, WAITING_ON_MAX, FOLLOW_UP_AHEAD_DAYS,
  waitSummary, followUpSummary, releaseSummary, waitSaid, waitingListWords, releasedSaid, NO_OPEN_TASK, manyTasksWords, SAY_ARRIVED_OR_LATER, NOTHING_WAITING, TWO_WAYS,
} from '../../src/waiting.js';
import { NEVER } from '../../src/nudge-words.js';
import { seeded } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
// Tuesday 15 December 2026, 2 PM UTC.
const NOW = Date.UTC(2026, 11, 15, 14);
const task = (id, fields = {}) => ({
  id, title: id, status: 'todo', waiting_on: null, waiting_since: null, follow_up_ts: null, after_task_id: null, deadline_ts: null, ...fields,
});
const byId = (tasks) => new Map(tasks.map((t) => [t.id, t]));
const NEVER_RE = new RegExp(`\\b(?:${NEVER.join('|')})\\b`, 'i');
const plain = (text) => text.replace(/‘[^’]*’/g, '‘’');

test('a task waits on a person while waiting_on holds text', () => {
  const w = waitingOf([task('a', { waiting_on: 'Sam', waiting_since: 5, follow_up_ts: 9 }), task('b'), task('c', { waiting_on: '   ' })]);
  assert.deepEqual([...w.keys()], ['a']);
  assert.deepEqual(w.get('a'), { on: 'Sam', after: null, since: 5, follow_up_ts: 9 });
});

test('a task waits on a task only while that task is open', () => {
  const tasks = [task('draft', { title: 'Draft' }), task('review', { after_task_id: 'draft', waiting_since: 7 }), task('sent', { status: 'done' }),
    task('reply', { after_task_id: 'sent', waiting_since: 7 }), task('lost', { after_task_id: 'gone', waiting_since: 7 })];
  const w = waitingOf(tasks);
  assert.deepEqual([...w.keys()], ['review']);
  assert.deepEqual(w.get('review'), { on: null, after: { id: 'draft', title: 'Draft' }, since: 7, follow_up_ts: null });
  // The awaited task in progress is still open; done, the wait ends (derived: nothing written).
  assert.ok(waitingOf([task('draft', { status: 'in_progress' }), tasks[1]]).has('review'));
  assert.equal(waitingOf([task('draft', { status: 'done' }), tasks[1]]).size, 0);
  // A done task waits on nothing.
  assert.equal(waitingOf([task('x', { status: 'done', waiting_on: 'Sam' })]).size, 0);
});

test('a task on a circle does not wait, and circularOf names every member', () => {
  const tasks = [task('a', { after_task_id: 'b' }), task('b', { after_task_id: 'c' }), task('c', { after_task_id: 'a' }),
    task('d', { after_task_id: 'a' }), task('self', { after_task_id: 'self' }), task('e', { after_task_id: 'f' }), task('f', { after_task_id: 'e', status: 'done' })];
  assert.deepEqual([...circularOf(tasks)].sort(), ['a', 'b', 'c', 'self']);
  const w = waitingOf(tasks);
  // A task into a circle, not on it, waits on the open task it names; one after a done task waits on nothing.
  assert.deepEqual([...w.keys()].sort(), ['d']);
  // On a circle and waiting on a person: the person's wait holds, the task's does not.
  const both = waitingOf([task('a', { after_task_id: 'b', waiting_on: 'Ann' }), task('b', { after_task_id: 'a' })]);
  assert.deepEqual(both.get('a'), { on: 'Ann', after: null, since: null, follow_up_ts: null });
  assert.equal(both.has('b'), false);
});

test('a chain that leads back, that is longer than fifty, that names itself, a done task or no task is refused, each with its word', () => {
  const tasks = byId([task('a'), task('b', { after_task_id: 'a' }), task('c', { after_task_id: 'b' }), task('done', { status: 'done' })]);
  assert.equal(chainRefusal(tasks, 'a', 'c'), 'circular', 'c after b after a: a after c leads back');
  assert.equal(chainRefusal(tasks, 'a', 'a'), 'circular', 'itself');
  assert.equal(chainRefusal(tasks, 'a', 'done'), 'closed');
  assert.equal(chainRefusal(tasks, 'a', 'nope'), 'invalid');
  assert.equal(chainRefusal(tasks, 'a', 7), 'invalid');
  assert.equal(chainRefusal(tasks, 'c', 'a'), null);
  assert.equal(chainRefusal(tasks, 'a', null), null);
  // A chain of exactly CHAIN_MAX open tasks is followed; one more is too long.
  const chain = (n) => byId([task('me'), ...Array.from({ length: n }, (_, i) => task(`k${i}`, { after_task_id: i + 1 < n ? `k${i + 1}` : null }))]);
  assert.equal(chainRefusal(chain(CHAIN_MAX), 'me', 'k0'), null);
  assert.equal(chainRefusal(chain(CHAIN_MAX + 1), 'me', 'k0'), 'too_long');
  // A chain that runs into an older circle the task is not on ends there; a chain stops at a done task.
  const old = byId([task('me'), task('x', { after_task_id: 'y' }), task('y', { after_task_id: 'z' }), task('z', { after_task_id: 'y' })]);
  assert.equal(chainRefusal(old, 'me', 'x'), null);
  const stops = byId([task('me'), task('x', { after_task_id: 'd' }), task('d', { status: 'done', after_task_id: 'me' })]);
  assert.equal(chainRefusal(stops, 'me', 'x'), null);
  // Reads by key: a lookup with get() is enough.
  let reads = 0;
  const lookup = { get: (id) => { reads += 1; return tasks.get(id); } };
  assert.equal(chainRefusal(lookup, 'a', 'c'), 'circular');
  assert.ok(reads <= CHAIN_MAX + 1);
});

test('clearing waiting_on clears the follow-up; a follow-up without waiting_on is refused; one in the past is refused', () => {
  const waiting = task('t', { waiting_on: 'Sam', waiting_since: NOW - DAY, follow_up_ts: NOW + DAY });
  assert.deepEqual(waitFields(waiting, { waiting_on: null }, NOW), { waiting_on: null, waiting_since: null, follow_up_ts: null, after_task_id: null });
  const refused = (existing, body, word, field = 'follow_up_ts') => assert.throws(() => waitFields(existing, body, NOW, byId([])),
    (e) => e instanceof WaitError && e.code === 'invalid_request' && e.fields[field] === word, JSON.stringify(body));
  refused(task('t'), { follow_up_ts: NOW + H }, 'needs_waiting_on');
  refused(waiting, { waiting_on: null, follow_up_ts: NOW + H }, 'needs_waiting_on');
  refused(waiting, { follow_up_ts: NOW - MIN }, 'invalid');
  refused(waiting, { follow_up_ts: NOW }, 'invalid');
  refused(waiting, { follow_up_ts: NOW + FOLLOW_UP_AHEAD_DAYS * DAY + 1 }, 'invalid');
  refused(waiting, { follow_up_ts: 'Friday' }, 'invalid');
  refused(waiting, { follow_up_ts: NOW + 0.5 }, 'invalid');
  refused(task('t'), { waiting_on: '' }, 'invalid', 'waiting_on');
  refused(task('t'), { waiting_on: '   ' }, 'invalid', 'waiting_on');
  refused(task('t'), { waiting_on: 'x'.repeat(WAITING_ON_MAX + 1) }, 'invalid', 'waiting_on');
  refused(task('t'), { waiting_on: 42 }, 'invalid', 'waiting_on');
  refused(task('t'), { after_task_id: 'nope' }, 'invalid', 'after_task_id');
  assert.equal(waitFields(task('t'), { waiting_on: ` ${'x'.repeat(WAITING_ON_MAX)} `, follow_up_ts: NOW + FOLLOW_UP_AHEAD_DAYS * DAY }, NOW).waiting_on.length, WAITING_ON_MAX);
  // A value sent as stored is kept, though it would be refused new (a follow-up now past, an awaited task now done).
  const past = task('t', { waiting_on: 'Sam', waiting_since: 1, follow_up_ts: NOW - H, after_task_id: 'd' });
  assert.deepEqual(waitFields(past, { follow_up_ts: NOW - H, after_task_id: 'd', title: 'x' }, NOW, byId([task('d', { status: 'done' })])),
    { waiting_on: 'Sam', waiting_since: 1, follow_up_ts: NOW - H, after_task_id: 'd' });
  // waiting_since is never read from a body.
  assert.equal(waitFields(task('t'), { waiting_since: 3 }, NOW).waiting_since, null);
});

test('review M3: a wait on a task that is done or gone is no wait: a person named after it begins a wait now', () => {
  const tasks = byId([task('done', { status: 'done' }), task('open')]);
  const stale = (after) => task('t', { after_task_id: after, waiting_since: NOW - 10 * DAY });
  assert.equal(waitFields(stale('done'), { waiting_on: 'Sam' }, NOW, tasks).waiting_since, NOW, 'the awaited task is done');
  assert.equal(waitFields(stale('gone'), { waiting_on: 'Sam' }, NOW, tasks).waiting_since, NOW, 'the awaited task was deleted');
  assert.equal(waitFields(stale('open'), { waiting_on: 'Sam' }, NOW, tasks).waiting_since, NOW - 10 * DAY, 'a wait in force keeps its time');
  assert.equal(waitFields(stale('done'), { title: 'x' }, NOW, tasks).waiting_since, null, 'nothing in force: no time');
  assert.equal(waitFields(stale('open'), { title: 'x' }, NOW, tasks).waiting_since, NOW - 10 * DAY);
});

test('waiting_since is set when the first wait begins and cleared when the last ends', () => {
  const tasks = byId([task('draft')]);
  const one = waitFields(task('t'), { waiting_on: 'Sam' }, NOW, tasks);
  assert.equal(one.waiting_since, NOW);
  const two = waitFields({ ...task('t'), ...one }, { after_task_id: 'draft' }, NOW + H, tasks);
  assert.equal(two.waiting_since, NOW, 'a second wait keeps the first one\'s time');
  const three = waitFields({ ...task('t'), ...two }, { waiting_on: null }, NOW + 2 * H, tasks);
  assert.deepEqual(three, { waiting_on: null, waiting_since: NOW, follow_up_ts: null, after_task_id: 'draft' });
  const four = waitFields({ ...task('t'), ...three }, { after_task_id: null }, NOW + 3 * H, tasks);
  assert.equal(four.waiting_since, null);
  assert.equal(waitFields(task('t'), { after_task_id: 'draft' }, NOW, tasks).waiting_since, NOW);
  // A body naming none of the four changes none of them.
  const kept = task('t', { waiting_on: 'Sam', waiting_since: 9, follow_up_ts: NOW + H, after_task_id: 'draft' });
  assert.deepEqual(waitFields(kept, { title: 'New' }, NOW, tasks), { waiting_on: 'Sam', waiting_since: 9, follow_up_ts: NOW + H, after_task_id: 'draft' });
});

test('the view of a wait on the task', () => {
  const t = task('t', { waiting_on: 'Sam', waiting_since: 5, follow_up_ts: 9 });
  const w = waitingOf([t]).get('t');
  assert.deepEqual(waitView(t, w, { planned: false }), { on: 'Sam', after: null, since: 5, follow_up_ts: 9, planned: false, circular: false });
  assert.equal(waitView(task('x'), undefined, { planned: true }), null);
  assert.deepEqual(waitView(task('c', { after_task_id: 'd', waiting_since: 4 }), undefined, { planned: true, circular: true, after: { id: 'd', title: 'D' } }),
    { on: null, after: { id: 'd', title: 'D' }, since: 4, follow_up_ts: null, planned: true, circular: true });
});

test('the sentences of waiting', () => {
  const at = Date.UTC(2026, 11, 18, 10); // Friday 18 December
  assert.equal(waitSummary({ title: 'Report', on: 'Sam' }), '‘Report’ waits on Sam');
  assert.equal(waitSummary({ title: 'Review', after: 'Draft' }), '‘Review’ waits until ‘Draft’ is done');
  assert.equal(waitSummary({ title: 'Review', on: 'Sam', after: 'Draft' }), '‘Review’ waits on Sam and until ‘Draft’ is done');
  assert.equal(followUpSummary('Report', at), 'Follow-up for ‘Report’ on Friday 18 December');
  assert.equal(releaseSummary('Report'), '‘Report’ no longer waits');
  assert.equal(releasedSaid('Report'), '‘Report’ no longer waits.');
  assert.equal(waitSaid({ title: 'Report', on: 'Sam' }, NOW), '‘Report’ waits on Sam.');
  assert.equal(waitSaid({ title: 'Report', on: 'Sam', follow_up_ts: at }, NOW), '‘Report’ waits on Sam. I\'ll ask on Friday.');
  assert.equal(waitSaid({ title: 'Report', on: 'Sam', follow_up_ts: NOW + 9 * DAY }, NOW), '‘Report’ waits on Sam. I\'ll ask on Thursday 24 December.');
  assert.equal(waitSaid({ title: 'Report', on: 'Sam', follow_up_ts: NOW + DAY }, NOW), '‘Report’ waits on Sam. I\'ll ask tomorrow.');
  assert.equal(waitSaid({ title: 'Report', on: 'Sam', follow_up_ts: NOW + H }, NOW), '‘Report’ waits on Sam. I\'ll ask today.');
  assert.equal(waitSaid({ title: 'Report', on: 'Sam', dated: true }, NOW), '‘Report’ waits on Sam. It has a date, so it stays in the plan.');
  assert.equal(waitingListWords([]), 'Nothing is waiting.');
  assert.equal(NOTHING_WAITING, 'Nothing is waiting.');
  const items = [{ title: 'Invoice', on: 'Sam' }, { title: 'Review', after: { title: 'Draft' } }, { title: 'Other', on: 'Ann' }];
  assert.equal(waitingListWords(items), '3 things wait: ‘Invoice’ on Sam, ‘Review’ until ‘Draft’ is done, and 1 other.');
  assert.equal(waitingListWords(items.slice(0, 2)), '2 things wait: ‘Invoice’ on Sam and ‘Review’ until ‘Draft’ is done.');
  assert.equal(waitingListWords(items.slice(0, 1)), '1 thing waits: ‘Invoice’ on Sam.');
  assert.equal(waitingListWords([...items, ...items], 6), '6 things wait: ‘Invoice’ on Sam, ‘Review’ until ‘Draft’ is done, and 4 others.');
  assert.equal(waitingListWords([{ title: 'Loop', after: { title: 'Back' }, circular: true }]), '1 thing waits: ‘Loop’ after ‘Back’, which is after it.');
  assert.equal(NO_OPEN_TASK, 'Kept as a thought: I know no open task called that.');
  assert.equal(manyTasksWords(2, 'Report'), 'Kept as a thought: 2 tasks are called ‘Report’.');
  assert.equal(SAY_ARRIVED_OR_LATER, 'Say ‘it\'s here’ or ‘ask me in a week’.');
  assert.equal(TWO_WAYS, 'Kept as a thought: I cannot tell who from what. Say it as ‘the task is waiting on the person’.');
  for (const s of [NO_OPEN_TASK, NOTHING_WAITING, SAY_ARRIVED_OR_LATER, TWO_WAYS]) assert.ok(!NEVER_RE.test(plain(s)) && !s.includes('!'), s);
});

// ---------- over a generator ----------

/** Open and done tasks with random columns, chains and circles. */
function generated(seed) {
  const rnd = seeded(15000 + seed);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const n = 2 + Math.floor(rnd() * 12);
  const ids = Array.from({ length: n }, (_, i) => `t${i}`);
  const tasks = ids.map((id) => task(id, {
    status: pick(['todo', 'todo', 'todo', 'in_progress', 'done']),
    waiting_on: rnd() < 0.3 ? pick(['Sam', 'the bank', 'Ann', '  ']) : null,
    after_task_id: rnd() < 0.4 ? pick([...ids, 'gone']) : null,
    waiting_since: rnd() < 0.5 ? NOW - Math.floor(rnd() * 30) * DAY : null,
    follow_up_ts: rnd() < 0.3 ? NOW + Math.floor(rnd() * 20 - 10) * DAY : null,
    deadline_ts: rnd() < 0.3 ? NOW + Math.floor(rnd() * 9) * DAY : null,
  }));
  return { tasks, rnd, pick };
}

/** A circle, recounted plainly: following after_task_id among open tasks from t comes back to t. */
function onCircle(tasks, id) {
  const open = new Map(tasks.filter((t) => t.status !== 'done').map((t) => [t.id, t]));
  let at = open.get(id)?.after_task_id;
  for (let i = 0; i <= open.size && at != null && open.has(at); i++) {
    if (at === id) return true;
    at = open.get(at).after_task_id;
  }
  return false;
}

test('over 300 generated cases: the rule of section B, circles, chains, and no clock value changes what waitingOf answers', () => {
  assert.equal(waitingOf.length, 1, 'waitingOf takes the open tasks and nothing else');
  const tallies = { person: 0, task: 0, circle: 0, refusedCircular: 0, accepted: 0 };
  for (let seed = 1; seed <= 300; seed++) {
    const { tasks, rnd, pick } = generated(seed);
    const label = `seed ${seed}`;
    const w = waitingOf(tasks);
    const circle = circularOf(tasks);
    const open = new Map(tasks.filter((t) => t.status !== 'done').map((t) => [t.id, t]));
    for (const t of tasks) {
      assert.equal(circle.has(t.id), t.status !== 'done' && onCircle(tasks, t.id), `${label}: ${t.id} on a circle`);
      const person = t.status !== 'done' && typeof t.waiting_on === 'string' && t.waiting_on.trim() !== '';
      const onTask = t.status !== 'done' && t.after_task_id != null && open.has(t.after_task_id) && !circle.has(t.id);
      assert.equal(w.has(t.id), person || onTask, `${label}: ${t.id}`);
      if (!w.has(t.id)) continue;
      const got = w.get(t.id);
      assert.equal(got.on, person ? t.waiting_on : null, label);
      assert.deepEqual(got.after, onTask ? { id: t.after_task_id, title: open.get(t.after_task_id).title } : null, label);
      assert.equal(got.since, t.waiting_since, label);
      if (person) tallies.person += 1;
      if (onTask) tallies.task += 1;
    }
    tallies.circle += circle.size;
    // Moving every time field changes nothing waitingOf answers but the times it carries.
    const moved = tasks.map((t) => ({ ...t, waiting_since: t.waiting_since && t.waiting_since + 77 * DAY, follow_up_ts: t.follow_up_ts && t.follow_up_ts - 99 * DAY, deadline_ts: t.deadline_ts && t.deadline_ts + DAY }));
    const strip = (map) => [...map].map(([id, x]) => [id, x.on, x.after]);
    assert.deepEqual(strip(waitingOf(moved)), strip(w), label);
    // A link the check accepts makes no circle through the task; one it calls circular does.
    const me = pick(tasks);
    const target = pick([...tasks.map((t) => t.id), 'gone']);
    const why = chainRefusal(byId(tasks), me.id, target);
    const linked = tasks.map((t) => (t.id === me.id ? { ...t, after_task_id: target } : t));
    if (me.status !== 'done' && why === null && target !== null) {
      assert.equal(circularOf(linked).has(me.id), false, `${label}: ${me.id} after ${target} accepted makes a circle`);
      tallies.accepted += 1;
    }
    if (me.status !== 'done' && why === 'circular') {
      assert.equal(circularOf(linked).has(me.id), true, `${label}: ${me.id} after ${target} refused but no circle`);
      tallies.refusedCircular += 1;
    }
    // The sentences: no word of the list, names quoted, under 60 words.
    const items = [...w].map(([id, x]) => ({ title: open.get(id).title, on: x.on, after: x.after }));
    const said = [waitingListWords(items, items.length + Math.floor(rnd() * 3)), ...items.map((x) => waitSaid({ ...x, after: x.after?.title, follow_up_ts: NOW + Math.floor(rnd() * 20) * DAY, dated: rnd() < 0.5 }, NOW)),
      ...items.map((x) => waitSummary({ ...x, after: x.after?.title })), ...items.map((x) => releaseSummary(x.title))];
    for (const s of said) {
      assert.ok(!NEVER_RE.test(plain(s)), `${label}: ${s}`);
      assert.ok(s.split(/\s+/).length < 60, `${label}: ${s}`);
    }
  }
  assert.ok(tallies.person >= 200 && tallies.task >= 100 && tallies.circle >= 30 && tallies.refusedCircular >= 5 && tallies.accepted >= 60, JSON.stringify(tallies));
});
