process.env.TZ = 'UTC'; // These examples are written on the UTC clock; the *-zone files cover other zones.
// Unit: the two spoken commands answered without a model — recognising them, and answering from
// the database. Runs in UTC (set on the first line).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { normalizeUtterance, matchIntent, sayTime, runIntent } from '../../src/intents.js';

/** Tuesday 8 January 2030, 13:00 UTC. */
const NOW = Date.UTC(2030, 0, 8, 13);
const at = (days, hours, minutes = 0) => Date.UTC(2030, 0, 8 + days, hours, minutes);

function setup() {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  let n = 0;
  const task = (title, start, end) => {
    const id = `t${++n}`;
    db.prepare('INSERT INTO tasks (id, title, created_at) VALUES (?, ?, 1)').run(id, title);
    if (start !== undefined) db.prepare('INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts) VALUES (?, ?, ?, ?)').run(`b${n}`, id, start, end);
    return id;
  };
  const event = (title, start, end, allDay = 0) => {
    const id = `e${++n}`;
    db.prepare('INSERT INTO events (id, title, start_ts, end_ts, created_at, all_day) VALUES (?, ?, ?, ?, 1, ?)').run(id, title, start, end, allDay);
    return id;
  };
  const capture = (status = 'pending', kind = 'capture') => db.prepare(`INSERT INTO captures (id, text, status, next_attempt_at, created_at, kind)
    VALUES (?, 'x', ?, 0, 1, ?)`).run(`c${++n}`, status, kind);
  const ask = (intent) => runIntent(db, intent, { now: NOW });
  return { db, task, event, capture, ask };
}
const titles = (answer) => answer.results[0].items.map((i) => i.title);

// ---------- recognising ----------

const PLAN_TODAY = [
  "what's my plan today", 'what is my plan for today', 'whats my schedule', 'what does my day look like', 'tell me my plan',
  'what do I have today', "what's on today", 'read my plan for today', 'read me the schedule', 'show me my agenda today',
  'show my plan',
];
const WHATS_NEXT = [
  "what's next", 'what is next', 'whats next today', "what's up next", 'what comes next', 'what do I have next',
  "what's next on my schedule", "what's next on my calendar",
];
const DAY_START = [
  "I'm awake", 'I am awake', "I'm awake now", "I'm up", 'I am up', "I'm up now", 'I just woke up', 'I woke up', 'good morning',
  'start my day', 'start the day', "let's start my day", "I'm starting my day", 'I am starting the day', "let's start the day",
];
const NOT_COMMANDS = [
  // "Morning" alone is too little to write anything: it may be the first word of a thought.
  'morning', 'Morning!',
  'good morning call with Sam at nine', 'I woke up thinking about the report', "I'm up for review next week", 'start my day with a run tomorrow',
  "what's my plan for the weather station", 'my plan today is to finish the report', "plan today's dinner with Sam", "what's my plan tomorrow",
  // A thought cut off by the speech recogniser is a thought, not a question.
  'my plan today', 'my plan for today', 'the schedule today', 'the plan for today',
  "what's next for the kitchen project is to order tiles", "remind me what's next week", 'next I need to call the bank', 'what should I do next',
];

test('the same words in different dress are one sentence', () => {
  assert.equal(normalizeUtterance("Flow, what's NEXT?!"), 'whats next');
  assert.equal(normalizeUtterance('what is next'), 'what is next');
  assert.equal(normalizeUtterance('  Hey   Flow… what’s my plan today, please. '), 'whats my plan today');
  assert.equal(normalizeUtterance('OK, please tell me my plan'), 'tell me my plan');
  assert.equal(matchIntent("Flow, what's NEXT?!"), matchIntent('what is next'));
});

test('each listed phrasing is recognised', () => {
  for (const s of PLAN_TODAY) assert.equal(matchIntent(s), 'plan_today', s);
  for (const s of WHATS_NEXT) assert.equal(matchIntent(s), 'whats_next', s);
  for (const s of DAY_START) assert.equal(matchIntent(s), 'day_start', s);
  assert.equal(matchIntent('Hey Flow, good morning!'), 'day_start');
  assert.equal(matchIntent('Hey Flow, what is my plan for today, please?'), 'plan_today');
  assert.equal(matchIntent('Flow: WHAT COMES NEXT'), 'whats_next');
});

test('a sentence that only contains a command is not a command', () => {
  for (const s of NOT_COMMANDS) assert.equal(matchIntent(s), null, s);
  assert.equal(matchIntent("what's next and then remind me to call the bank"), null, 'nine words that start with a command');
  assert.equal(matchIntent('remind me to buy milk and what is next'), null);
});

test('things that are not text match nothing', () => {
  for (const value of ['', '   ', '?!', 'flow', undefined, null, 42]) assert.equal(matchIntent(value), null, String(value));
});

test('times are spoken the short way', () => {
  assert.equal(sayTime(Date.UTC(2030, 0, 8, 9)), '9 AM');
  assert.equal(sayTime(Date.UTC(2030, 0, 8, 9, 30)), '9:30 AM');
  assert.equal(sayTime(Date.UTC(2030, 0, 8, 12)), '12 PM');
  assert.equal(sayTime(Date.UTC(2030, 0, 8, 0, 15)), '12:15 AM');
  assert.equal(sayTime(Date.UTC(2030, 0, 8, 18, 5)), '6:05 PM');
});

// ---------- plan for today ----------

test('an empty day is reported as empty', () => {
  const { ask } = setup();
  const answer = ask('plan_today');
  assert.equal(answer.spoken, 'Nothing else is planned for today.');
  assert.deepEqual(answer.results, [{ type: 'answer', action: 'found', topic: 'plan_today', items: [] }]);
});

test('the plan names what is running and what is left, in order', () => {
  const { task, event, ask } = setup();
  const later = task('Write report', at(0, 15, 30), at(0, 16, 30));
  const running = event('Team sync', at(0, 12, 30), at(0, 14));
  const evening = event('Dinner', at(0, 18), at(0, 19));
  task('Done this morning', at(0, 9), at(0, 10));
  const answer = ask('plan_today');
  assert.equal(answer.spoken, 'Right now: Team sync, until 2 PM. Still to come today: Write report at 3:30 PM and Dinner at 6 PM.');
  assert.deepEqual(answer.results[0].items, [
    { type: 'event', id: running, title: 'Team sync', start_ts: at(0, 12, 30), end_ts: at(0, 14) },
    { type: 'task', id: later, title: 'Write report', start_ts: at(0, 15, 30), end_ts: at(0, 16, 30) },
    { type: 'event', id: evening, title: 'Dinner', start_ts: at(0, 18), end_ts: at(0, 19) },
  ]);
});

test('something running and nothing after is said so', () => {
  const { event, ask } = setup();
  event('Workshop', at(0, 12), at(0, 17));
  assert.equal(ask('plan_today').spoken, 'Right now: Workshop, until 5 PM. Nothing after that today.');
});

test('one thing left is named alone', () => {
  const { task, ask } = setup();
  task('Call the bank', at(0, 14), at(0, 14, 30));
  assert.equal(ask('plan_today').spoken, 'Still to come today: Call the bank at 2 PM.');
});

test('more than three things are counted, not all read out', () => {
  const { task, ask } = setup();
  for (const [i, h] of [14, 15, 16, 17, 18].entries()) task(`Thing ${i + 1}`, at(0, h), at(0, h, 30));
  const answer = ask('plan_today');
  assert.equal(answer.spoken, 'Still to come today: Thing 1 at 2 PM, Thing 2 at 3 PM, Thing 3 at 4 PM and 2 more.');
  assert.deepEqual(titles(answer), ['Thing 1', 'Thing 2', 'Thing 3', 'Thing 4', 'Thing 5']);
});

test('all-day events are mentioned', () => {
  const { event, ask } = setup();
  event('Mum’s birthday', at(0, 0), at(1, 0), 1);
  const answer = ask('plan_today');
  assert.equal(answer.spoken, 'Nothing else is planned for today. All day: Mum’s birthday.');
  assert.deepEqual(titles(answer), ['Mum’s birthday']);
});

test('only two all-day events are named', () => {
  const { event, task, ask } = setup();
  event('Holiday', at(0, 0), at(1, 0), 1);
  event('Bin day', at(0, 0), at(1, 0), 1);
  event('Office closed', at(0, 0), at(1, 0), 1);
  task('Pack', at(0, 15), at(0, 16));
  const answer = ask('plan_today');
  assert.equal(answer.spoken, 'Still to come today: Pack at 3 PM. All day: Holiday, Bin day and 1 more.');
  assert.deepEqual(titles(answer), ['Pack', 'Holiday', 'Bin day', 'Office closed']);
  const two = setup();
  two.event('Holiday', at(0, 0), at(1, 0), 1);
  two.event('Bin day', at(0, 0), at(1, 0), 1);
  assert.equal(two.ask('plan_today').spoken, 'Nothing else is planned for today. All day: Holiday and Bin day.');
});

test('thoughts still waiting for the AI are mentioned', () => {
  const one = setup();
  one.capture('pending');
  one.capture('processed');
  one.capture('processed', 'command');
  assert.equal(one.ask('plan_today').spoken, 'Nothing else is planned for today. 1 thing you said is still waiting to be sorted.');
  const several = setup();
  several.capture('pending');
  several.capture('processing');
  several.capture('pending');
  assert.equal(several.ask('plan_today').spoken, 'Nothing else is planned for today. 3 things you said are still waiting to be sorted.');
});

test("tomorrow's entries are not part of today's plan", () => {
  const { task, event, ask } = setup();
  task('Tomorrow task', at(1, 9), at(1, 10));
  event('Tomorrow event', at(1, 0, 30), at(1, 1));
  event('Tomorrow all day', at(1, 0), at(2, 0), 1);
  event('Yesterday', at(-1, 9), at(-1, 10));
  const answer = ask('plan_today');
  assert.equal(answer.spoken, 'Nothing else is planned for today.');
  assert.deepEqual(answer.results[0].items, []);
});

// ---------- what is next ----------

test('what is next: something running and something after', () => {
  const { task, event, ask } = setup();
  event('Team sync', at(0, 12, 30), at(0, 14));
  task('Write report', at(0, 15, 30), at(0, 16, 30));
  task('Later still', at(0, 17), at(0, 18));
  const answer = ask('whats_next');
  assert.equal(answer.spoken, 'Right now: Team sync, until 2 PM. Next is Write report at 3:30 PM.');
  assert.deepEqual(titles(answer), ['Team sync', 'Write report']);
  assert.equal(answer.results[0].topic, 'whats_next');
});

test('what is next: nothing running', () => {
  const { task, ask } = setup();
  task('Write report', at(0, 15, 30), at(0, 16, 30));
  assert.equal(ask('whats_next').spoken, 'Next is Write report at 3:30 PM.');
});

test('what is next: tomorrow', () => {
  const { task, ask } = setup();
  task('Early start', at(1, 9), at(1, 10));
  assert.equal(ask('whats_next').spoken, 'Next is Early start tomorrow at 9 AM.');
});

test('what is next: later this week names the weekday', () => {
  const { task, event, ask } = setup();
  task('Friday review', at(3, 10), at(3, 11));
  event('All-day thing is not "next"', at(1, 0), at(2, 0), 1);
  const answer = ask('whats_next');
  assert.equal(answer.spoken, 'Next is Friday review on Friday at 10 AM.');
  assert.deepEqual(titles(answer), ['Friday review']);
});

test('what is next: nothing in seven days', () => {
  const { task, ask } = setup();
  task('Far away', at(8, 10), at(8, 11));
  const answer = ask('whats_next');
  assert.equal(answer.spoken, 'Nothing is planned for the next 7 days.');
  assert.deepEqual(answer.results[0].items, []);
});

test('what is next: running now and nothing after', () => {
  const { event, ask } = setup();
  event('Conference', at(0, 9), at(1, 17));
  assert.equal(ask('whats_next').spoken, 'Right now: Conference, until tomorrow at 5 PM. Nothing is planned after that.');
});

// ---------- truthfulness ----------

test('the spoken plan names exactly what the results list', () => {
  const { db, task, event, capture, ask } = setup();
  for (const [i, h] of [14, 15, 16, 17, 18, 19].entries()) task(`Block ${i + 1}`, at(0, h), at(0, h, 30));
  event('Running meeting', at(0, 12), at(0, 13, 30));
  event('Holiday', at(0, 0), at(1, 0), 1);
  event('Bin day', at(0, 0), at(1, 0), 1);
  event('Extra all day', at(0, 0), at(1, 0), 1);
  task('Unplanned task');
  task('Done earlier', at(0, 8), at(0, 9));
  event('Next week', at(7, 10), at(7, 11));
  capture('pending');
  for (const intent of ['plan_today', 'whats_next']) {
    const answer = ask(intent);
    const listed = titles(answer);
    const named = listed.filter((t) => answer.spoken.includes(t));
    const counted = (answer.spoken.match(/and (\d+) more/g) ?? []).reduce((s, m) => s + Number(/\d+/.exec(m)[0]), 0);
    assert.equal(named.length + counted, listed.length, `${intent}: every item is named or counted`);
    const everyTitle = db.prepare('SELECT title FROM tasks UNION SELECT title FROM events').all().map((r) => r.title);
    for (const title of everyTitle.filter((t) => !listed.includes(t))) {
      assert.ok(!new RegExp(`\\b${title}\\b`).test(answer.spoken), `${intent}: "${title}" is said but not listed`);
    }
  }
});

test('a done or deleted task is not mentioned', () => {
  const { db, task, ask } = setup();
  // Completing a task replans, which removes its block from the stored plan.
  const done = task('Finished already');
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(done);
  task('Still to do', at(0, 17), at(0, 18));
  const answer = ask('plan_today');
  assert.equal(answer.spoken, 'Still to come today: Still to do at 5 PM.');
});

test('the stored plan is read as it is', () => {
  const { db, task, ask } = setup();
  task('Write the report', at(0, 15), at(0, 16));
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const n = changes();
  assert.equal(ask('plan_today').spoken, 'Still to come today: Write the report at 3 PM.');
  assert.equal(ask('whats_next').spoken, 'Next is Write the report at 3 PM.');
  assert.equal(changes(), n, 'answering wrote nothing');
});

test('long titles are shortened', () => {
  const { task, ask } = setup();
  task(`A${'b'.repeat(120)}`, at(0, 15), at(0, 16));
  const answer = ask('plan_today');
  assert.equal(titles(answer)[0].length, 80);
  assert.equal(answer.spoken, `Still to come today: ${titles(answer)[0]} at 3 PM.`);
});

test('a far-off day is named with its date', () => {
  const { event, ask } = setup();
  event('Sabbatical', at(-1, 9), at(9, 17));
  assert.equal(ask('whats_next').spoken, 'Right now: Sabbatical, until Thursday 17 January at 5 PM. Nothing is planned after that.');
  const trip = setup();
  trip.event('Short trip', at(-1, 9), at(3, 18));
  assert.equal(trip.ask('whats_next').spoken, 'Right now: Short trip, until Friday at 6 PM. Nothing is planned after that.');
});

test('two things running at once are both named', () => {
  const { event, task, ask } = setup();
  event('Call', at(0, 12, 30), at(0, 13, 30));
  task('Focus block', at(0, 12, 45), at(0, 14));
  const answer = ask('plan_today');
  assert.equal(answer.spoken, 'Right now: Call, until 1:30 PM and Focus block, until 2 PM. Nothing after that today.');
  assert.deepEqual(titles(answer), ['Call', 'Focus block']);
});

// ---------- the day starts (P4 Task 14) ----------

/** A startDay that keeps one row per day in memory, as the scheduler's does in the database. */
function starter() {
  const started = new Map();
  const calls = [];
  const startDay = (now, options) => {
    calls.push([now, options]);
    const day = new Date(now - 4 * 3600 * 1000).toISOString().slice(0, 10);
    const row = started.get(day);
    if (row) return { day, ...row, already_started: true };
    started.set(day, { started_at: now, start_source: options.source });
    return { day, started_at: now, start_source: options.source, already_started: false };
  };
  return { startDay, calls };
}

test('good morning starts the day once and reads the plan', () => {
  const { db, task } = setup();
  task('Quarterly numbers', at(0, 14), at(0, 15));
  const { startDay, calls } = starter();
  const answer = runIntent(db, 'day_start', { now: at(0, 10, 40), startDay });
  assert.deepEqual(calls, [[at(0, 10, 40), { source: 'voice' }]]);
  assert.equal(answer.spoken, 'Good morning. Your day started at 10:40 AM. Still to come today: Quarterly numbers at 2 PM.');
  assert.deepEqual(answer.results, [
    { type: 'day', action: 'started', day: '2030-01-08', started_at: at(0, 10, 40) },
    { type: 'answer', action: 'found', topic: 'plan_today', items: [{ type: 'task', id: 't1', title: 'Quarterly numbers', start_ts: at(0, 14), end_ts: at(0, 15) }] },
  ]);
});

test('said again, it says when the day started and starts nothing', () => {
  const { db } = setup();
  const { startDay } = starter();
  runIntent(db, 'day_start', { now: at(0, 10, 40), startDay });
  const again = runIntent(db, 'day_start', { now: at(0, 11), startDay });
  assert.equal(again.spoken, 'Your day started at 10:40 AM. Nothing else is planned for today.');
  assert.deepEqual(again.results[0], { type: 'day', action: 'already_started', day: '2030-01-08', started_at: at(0, 10, 40) });
});

test('the words of a day start name only what the results list', () => {
  const { db, task, event } = setup();
  for (const [i, h] of [14, 15, 16, 17].entries()) task(`Block ${i + 1}`, at(0, h), at(0, h, 30));
  event('Holiday', at(0, 0), at(1, 0), 1);
  task('Unplanned task');
  event('Next week', at(7, 10), at(7, 11));
  const answer = runIntent(db, 'day_start', { now: NOW, startDay: starter().startDay });
  const listed = answer.results[1].items.map((i) => i.title);
  const counted = (answer.spoken.match(/and (\d+) more/g) ?? []).reduce((sum, m) => sum + Number(/\d+/.exec(m)[0]), 0);
  assert.equal(listed.filter((t) => answer.spoken.includes(t)).length + counted, listed.length);
  for (const title of ['Unplanned task', 'Next week']) assert.ok(!answer.spoken.includes(title), title);
});
