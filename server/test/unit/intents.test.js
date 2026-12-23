process.env.TZ = 'UTC'; // These examples are written on the UTC clock; the *-zone files cover other zones.
// Unit: the two spoken commands answered without a model — recognising them, and answering from
// the database. Runs in UTC (set on the first line).
import { test } from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { normalizeUtterance, matchIntent, resolveIntent, sayTime, runIntent, lengthOf, SAID_UNDO_MS, checkpointSaid, thoughtWords, taskSaid } from '../../src/intents.js';
import { ProjectError } from '../../src/projects-store.js';
import { UndoError } from '../../src/undo.js';
import { readUpkeep, markDone } from '../../src/upkeep-store.js';
import { readEnergy, setEnergy } from '../../src/energy-store.js';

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
  "what's next for the kitchen project is to order tiles", "remind me what's next week", 'next I need to call the bank',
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
  assert.equal(answer.spoken, 'Right now: Team sync, until 2 PM. Later today: Write report at 3:30 PM and Dinner at 6 PM.');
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
  assert.equal(ask('plan_today').spoken, 'Later today: Call the bank at 2 PM.');
});

test('more than three things are counted, not all read out', () => {
  const { task, ask } = setup();
  for (const [i, h] of [14, 15, 16, 17, 18].entries()) task(`Thing ${i + 1}`, at(0, h), at(0, h, 30));
  const answer = ask('plan_today');
  assert.equal(answer.spoken, 'Later today: Thing 1 at 2 PM, Thing 2 at 3 PM, Thing 3 at 4 PM and 2 more.');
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
  assert.equal(answer.spoken, 'Later today: Pack at 3 PM. All day: Holiday, Bin day and 1 more.');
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
  assert.equal(answer.spoken, 'Later today: Still to do at 5 PM.');
});

test('the stored plan is read as it is', () => {
  const { db, task, ask } = setup();
  task('Write the report', at(0, 15), at(0, 16));
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const n = changes();
  assert.equal(ask('plan_today').spoken, 'Later today: Write the report at 3 PM.');
  assert.equal(ask('whats_next').spoken, 'Next is Write the report at 3 PM.');
  assert.equal(changes(), n, 'answering wrote nothing');
});

test('long titles are shortened', () => {
  const { task, ask } = setup();
  task(`A${'b'.repeat(120)}`, at(0, 15), at(0, 16));
  const answer = ask('plan_today');
  assert.equal(titles(answer)[0].length, 80);
  assert.equal(answer.spoken, `Later today: ${titles(answer)[0]} at 3 PM.`);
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
  assert.equal(answer.spoken, 'Good morning. Your day started at 10:40 AM. Later today: Quarterly numbers at 2 PM.');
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

// ---------- the questions of P5 ----------

const QUESTIONS = {
  next_action: ['what should I do now', 'what should I do next', 'what should I do right now', 'what now', 'what should I be doing',
    'what should I be doing right now', 'what should I work on', 'what should I work on now', 'what do I do now', 'Flow, what now?'],
  freedom: ['am I free', 'am I free now', 'am I free right now', 'how long can I keep going', 'how long can I keep working', 'how long do I have',
    'how much time do I have', 'how much time do I have left', 'when do I have to stop', 'do I have time to call the plumber',
    'do I have time for a walk', 'do I have time to finish the slides before the meeting starts'],
  time_for: ['do I have an hour', 'do I have time for two hours', 'do I have 30 minutes free', 'do I have half an hour', 'do I have twelve hours to spare',
    'can I have another hour', 'can I take 2 hours', 'can I take another 30 minutes', 'can I take two hours off', 'is there room for another hour',
    'give me another hour', 'give me another 45 minutes', 'do I have time for a 30 minute walk', 'do I have time for an 2 hour nap before dinner',
    // A length said anywhere in "do I have time to …" is the length asked about.
    'do I have time to go out for two hours', 'can I go out for two hours', 'could I go out for an hour', 'could I take an hour off', 'could I have another hour'],
  evening_off: ['can I take tonight off', 'can I take the evening off', 'can I have this evening off', 'can I take the night off', 'is my evening free tonight',
    'am I free tonight', 'can I have tonight off', 'is tonight free', 'is my evening free', 'is the evening free', 'is this evening free',
    'could I take tonight off', 'could I have the evening off'],
  obligations: ['what are my deadlines', 'what is at risk', "what's at risk", 'what is protected', 'what do I have to do', "what's due",
    'what is overdue', "what's overdue", 'what is past due', 'whats past its date'],
  why: ['why that', 'why this', 'why are you recommending this', 'why are you recommending that', 'why should I do that', 'Why that?', 'why now', 'Why now?'],
};
/** Near misses: each stays a thought, captured and interpreted as usual. */
const STILL_THOUGHTS = [
  'why did the build fail', 'why not go to the lake', 'why that plumber never called back is a mystery',
  'what should I do about the roof', 'what should I do next week', 'what now for the garden', 'what should I do',
  'am I free on Friday', 'how long do I have to wait for the plumber', 'free', 'I am free after the call', 'free the bike from the shed',
  'give me another idea for the hallway', 'I have two hours free', 'two hours of gardening on Sunday', 'do I have time',
  'can I take Friday off', 'I took the evening off', 'tonight off', 'take tonight off and see a film with Sam',
  "what's due on the invoice", 'deadlines for the grant are in March', "what's at risk if the roof leaks",
  "what's next week's plan for the kitchen", 'what do I have to do to renew the passport before the trip next month',
  'do I have time to call the plumber and then go to the shop and buy milk', 'am I free tonight to see Sam',
  // Another day or a recurrence: a plan for later, not a question about now (captured, interpreted as usual).
  'do I have time to call the plumber tomorrow', 'do I have time for a walk on Saturday', 'do I have time to go running every morning',
  'do I have time for a 30 minute walk tomorrow', 'can I take an hour off on Friday', 'can I go out for two hours on Sunday',
  'how much time do I have this weekend', 'am I free next week', 'do I have time to read each evening', 'do I have an hour daily',
  'what should I do tomorrow', 'what is due next Monday', 'what are my deadlines this month',
  // Near misses of the questions added in review.
  'what is overdue on the car insurance', 'overdue', 'the library books are overdue', 'is my evening free on Friday', 'my evening is free',
  'could I take an hour off work to see the doctor next week', 'could I', 'why now of all times did the boiler break', 'now why',
  'what am I behind on with the garden', 'go out for two hours',
];

test('each listed question is recognised', () => {
  for (const [intent, list] of Object.entries(QUESTIONS)) for (const s of list) assert.equal(matchIntent(s), intent, s);
});

test('a near miss of a question is a thought', () => {
  const { db } = setup();
  for (const s of STILL_THOUGHTS) assert.equal(resolveIntent(db, matchIntent(s), s, NOW), null, s);
  // "Why" alone is matched: in context the one's reason, with nothing said told so (review L6), never a thought.
  for (const s of ['why', 'Why?']) assert.equal(resolveIntent(db, matchIntent(s), s, NOW), 'nudge_why', s);
});

test('a length is read from digits and from words', () => {
  const cases = [
    ['do I have two hours', 120, false], ['do I have 90 minutes', 90, false], ['do I have half an hour', 30, false], ['do I have an hour', 60, false],
    ['do I have 10 minutes', 15, false], ['do I have 20 hours', 720, false], ['do I have a minute', 15, false], ['do I have eleven hours', 660, false],
    ['can I take another 30 minutes', 30, true], ['give me another hour', 60, true], ['do I have 2 hrs', 120, false], ['do I have 40 mins', 45, false],
    ['do I have time to go out for two hours', 120, false], ['can I go out for two hours', 120, false], ['do I have time to plan hours of work', 60, false],
  ];
  for (const [text, minutes, another] of cases) assert.deepEqual([lengthOf(text).minutes, lengthOf(text).another], [minutes, another], text);
});

test('a length beyond what is checked says the limit', () => {
  assert.equal(lengthOf('do I have 20 hours').limited, 'longest');
  assert.equal(lengthOf('do I have a minute').limited, 'shortest');
  assert.equal(lengthOf('do I have 10 minutes').limited, 'shortest');
  for (const text of ['do I have 12 hours', 'do I have 15 minutes', 'do I have 40 mins', 'give me another hour']) assert.equal(lengthOf(text).limited, null, text);
  const say = (text) => answer('time_for', text, { now: NOW, check: () => CHECKS[0] }).spoken;
  assert.equal(say('do I have 20 hours'), 'The longest I can check is 12 hours. Yes, 12 hours fits. Nothing moves. I have not changed anything.');
  assert.equal(say('do I have a minute'), 'The shortest I can check is 15 minutes. Yes, 15 minutes fits. Nothing moves. I have not changed anything.');
  assert.equal(say('do I have two hours'), 'Yes, 2 hours fits. Nothing moves. I have not changed anything.');
});

test('a length said inside "do I have time to …" is checked, not the free time now', () => {
  const asks = [];
  const deps = { now: NOW, check: (now, query) => { asks.push(query); return CHECKS[0]; } };
  const said = 'do I have time to go out for two hours';
  answer(matchIntent(said), said, deps);
  answer(matchIntent('can I go out for two hours'), 'can I go out for two hours', deps);
  assert.deepEqual(asks, [{ minutes: 120 }, { minutes: 120 }]);
});

test('property: any question said with another day or a recurrence after it is a thought', () => {
  const later = ['tomorrow', 'on Friday', 'next week', 'every morning', 'each evening', 'this weekend', 'daily', 'on Sunday'];
  for (const [, list] of Object.entries(QUESTIONS)) {
    for (const s of list) for (const when of later) assert.equal(matchIntent(`${s.replace(/[?!]$/, '')} ${when}`), null, `${s} ${when}`);
  }
});

test('property: every length said is checked on the grid, at least what was said, and the limit is said when it is not', () => {
  const say = (n, unit) => answer('time_for', `do I have time to go out for ${n} ${unit}`, { now: NOW, check: () => CHECKS[0] }).spoken;
  for (const [unit, per] of [['minutes', 1], ['hours', 60]]) {
    for (let n = 1; n <= (unit === 'hours' ? 30 : 900); n += 1) {
      const sentence = `do I have time to go out for ${n} ${unit}`;
      if (sentence.split(' ').length <= 12) assert.equal(matchIntent(sentence), 'time_for', sentence);
      const { minutes, limited } = lengthOf(sentence);
      const raw = n * per;
      assert.equal(minutes % 15, 0, sentence);
      assert.ok(minutes >= 15 && minutes <= 720, sentence);
      assert.equal(limited, raw > 720 ? 'longest' : raw < 15 ? 'shortest' : null, sentence);
      if (!limited) assert.ok(minutes >= raw && minutes - raw < 15, sentence);
      assert.equal(/^The (?:longest|shortest) I can check is/.test(say(n, unit)), limited !== null, sentence);
    }
  }
});

test('what has passed its date is said on its own, without the word "overdue"', () => {
  const passed = { now: NOW, status: 'confirmed', unknowns: [], obligations: [
    ob('t1', 'Report', 'protected'),
    ob('t2', 'Tax', 'behind', { deadline_ts: at(-1, 12), latest_start: null, recommended_start: null, short_minutes: 30 }),
    ob('t3', 'Visa', 'behind', { deadline_ts: at(-20, 9), latest_start: null, recommended_start: null, short_minutes: 60 }),
  ] };
  const a = answer('obligations', 'what is overdue', { now: NOW, obligations: () => passed });
  assert.equal(a.spoken, '‘Tax’ was due yesterday at 12 PM: it is 30 minutes behind. ‘Visa’ was due on Wednesday 19 December at 9 AM: it is 60 minutes behind.');
  assert.deepEqual(a.results[0].items.map((i) => i.id), ['t2', 't3']);
  assert.deepEqual(a.results[0].data.obligations.map((o) => o.id), ['t2', 't3']);
  assert.doesNotMatch(a.spoken, /overdue/);
  // Review M8: a date passed is said with its date, never a bare weekday (which reads as the one to come).
  const lately = { ...passed, obligations: [ob('t4', 'Rent', 'behind', { deadline_ts: at(-3, 9), latest_start: null, recommended_start: null, short_minutes: 15 })] };
  assert.match(answer('obligations', 'what is overdue', { now: NOW, obligations: () => lately }).spoken, /^‘Rent’ was due on \w+day \d+ \w+ at 9 AM: it is 15 minutes behind\.$/);
  assert.equal(answer('obligations', 'what is past due', { now: NOW, obligations: () => OBLIGATIONS[1] }).spoken, 'Nothing is past its date.');
  assert.equal(answer('obligations', 'what are my deadlines', { now: NOW, obligations: () => passed }).results[0].items.length, 3, 'the whole list otherwise');
});

// Fixtures: what today.js returns, written out, so that every way of saying it is reached.
const T = (h, m = 0) => at(0, h, m);
const TOMORROW_9 = at(1, 9);
const today = (next, over = {}) => ({
  now: NOW, status: 'confirmed', unknowns: [], current: null, next_action: next,
  freedom: { free: false, context: 'own_time', until: null, because: { kind: 'obligation', id: 't1', title: 'Report', at: T(12), firm: true }, caution: [], open_minutes_today: 0, flexible_minutes_today: 0 },
  next_transition: null, next_commitment: null, obligations: [], overload: null, firm_until: NOW + 120 * 60 * 1000, ...over,
});
const free = (until, because, caution = []) => ({ free: true, context: 'own_time', until, because, caution, open_minutes_today: 60, flexible_minutes_today: 0 });
const ACTIONS = [
  { kind: 'event', event_id: 'e1', title: 'Dentist', until: T(15), minutes: 120, reason: [{ term: 'event_now', end_ts: T(15) }], alternatives: [] },
  { kind: 'prepare', event_id: 'e2', title: 'Dinner', until: T(18), minutes: 300, reason: [{ term: 'leave_by', at: T(17, 30), start_ts: T(18) }], alternatives: [] },
  { kind: 'prepare', task_id: null, title: null, until: T(14), minutes: 60, reason: [{ term: 'leave_by', at: T(13, 45), start_ts: T(14) }], alternatives: [] },
  { kind: 'rest', until: T(13, 15), minutes: 15, reason: [{ term: 'break_due', end_ts: T(13, 15) }], alternatives: [] },
  { kind: 'rest', until: at(1, 7), minutes: 600, reason: [{ term: 'sleep', end_ts: at(1, 7) }], alternatives: [] },
  { kind: 'task', task_id: 't1', title: 'Write report', until: T(14), minutes: 60, reason: [{ term: 'past_recommended_start', at: T(12) }, { term: 'deadline', deadline_ts: at(3, 12), deadline_kind: 'hard' }],
    alternatives: [{ kind: 'task', task_id: 't2', title: 'Expenses', until: T(14), minutes: 60, reason: [] }, { kind: 'task', task_id: 't3', title: 'Slides', until: T(14), minutes: 60, reason: [] }] },
  { kind: 'task', task_id: 't4', title: 'Tax', until: T(15), minutes: 120, reason: [{ term: 'at_risk', short_minutes: 90 }, { term: 'deadline', deadline_ts: TOMORROW_9, deadline_kind: 'soft' }], alternatives: [] },
  { kind: 'task', task_id: 't5', title: 'Garden', until: T(14), minutes: 60, reason: [{ term: 'planned_now', start_ts: T(12), end_ts: T(14) }, { term: 'in_progress' }], alternatives: [] },
  { kind: 'task', task_id: 't6', title: 'Shed', until: T(14), minutes: 60, reason: [{ term: 'planned_next', start_ts: T(13, 15) }, { term: 'fits_before', at: T(14) }], alternatives: [] },
  { kind: 'task', task_id: 't7', title: 'Call', until: T(14), minutes: 60, reason: [{ term: 'planned_now', start_ts: T(13), end_ts: T(14) }, { term: 'asap' }], alternatives: [] },
  { kind: 'task', task_id: 't8', title: 'Tiles', until: T(14), minutes: 60, reason: [{ term: 'planned_now', start_ts: T(13), end_ts: T(14) }, { term: 'continues_project', project_id: 'p1' }], alternatives: [] },
  { kind: 'idle', until: T(17), minutes: 240, reason: [{ term: 'work_hours', end_ts: T(17) }], alternatives: [] },
  { kind: 'idle', until: T(16), minutes: 180, reason: [{ term: 'nothing_fits' }], alternatives: [] },
  { kind: 'free', until: T(16), minutes: 180, reason: [{ term: 'time_is_yours', until: T(16) }], alternatives: [] },
  { kind: 'free', until: null, minutes: null, reason: [{ term: 'time_is_yours', until: null }], alternatives: [] },
];
const FREEDOMS = [
  today(ACTIONS[13], { current: { kind: 'task', id: 't5', block_id: 'b5', title: 'Garden', start_ts: T(12), end_ts: T(14) } }),
  today(ACTIONS[13], { freedom: free(null, null) }),
  today(ACTIONS[13], { freedom: free(T(18), { at: T(17, 30), kind: 'event', id: 'e2', title: 'Dinner', firm: true, leave: true }, [{ task_id: 't9', title: 'Tax return', short_minutes: 90, deadline_ts: at(3, 12) }]) }),
  today(ACTIONS[13], { freedom: free(T(18), { at: T(18), kind: 'event', id: 'e2', title: 'Dinner', firm: true, leave: false }) }),
  today(ACTIONS[13], { freedom: free(T(16), { at: T(16), kind: 'pin', id: 't5', title: 'Garden', firm: true }) }),
  today(ACTIONS[13], { freedom: free(T(16), { at: T(16), kind: 'obligation', id: 't1', title: 'Report', firm: false }) }),
  today(ACTIONS[13], { freedom: free(T(16), { at: T(16), kind: 'work_hours', firm: true }) }),
  today(ACTIONS[13], { freedom: free(T(16), { at: T(16), kind: 'sleep', firm: true }) }),
  ...[['event', 'e1', 'Dentist'], ['travel', null, null], ['sleep'], ['work_hours']].map(([kind, id, title]) => today(ACTIONS[0], { freedom: { ...today(ACTIONS[0]).freedom, free: false, context: kind, because: { kind, ...(id !== undefined ? { id, title } : {}), at: T(15), firm: true } } })),
  today(ACTIONS[5]),
  today(ACTIONS[5], { freedom: { ...today(ACTIONS[5]).freedom, because: { kind: 'obligation', id: 't1', title: 'Report', at: T(16), firm: true } } }),
  today(ACTIONS[0], { freedom: { ...today(ACTIONS[0]).freedom, context: 'event', because: { kind: 'event', id: 'e1', title: 'Dentist', at: null, firm: true } } }),
];
const check = (over) => ({ ok: true, verdict: 'yes', span: { from: NOW, to: NOW + 3600000, name: null }, moved: [], moved_count: 0, late: [], unplanned_minutes: 0, pinned_inside: [], largest: null, status: 'confirmed', unknowns: [], caution: [], ...over });
const CHECKS = [
  check(),
  check({ moved: [{ task_id: 't2', title: 'Expenses', minutes: 60, to_ts: TOMORROW_9, later_day: true }, { task_id: 't3', title: 'Slides', minutes: 30, to_ts: null, later_day: false }], moved_count: 2 }),
  check({ verdict: 'yes_but', late: [{ task_id: 't4', title: 'Tax', deadline_ts: at(1, 12), deadline_kind: 'soft', short_minutes: 60 }] }),
  check({ verdict: 'yes_but', unplanned_minutes: 45 }),
  check({ verdict: 'yes_but', moved: [{ task_id: 't2', title: 'Expenses', minutes: 60, to_ts: TOMORROW_9, later_day: true }], moved_count: 1 }),
  check({ verdict: 'no', late: [{ task_id: 't1', title: 'Report', deadline_ts: at(3, 12), deadline_kind: 'hard', short_minutes: 90 }], largest: { from: NOW, to: NOW + 45 * 60000, minutes: 45 } }),
  check({ verdict: 'no', late: [{ task_id: 't1', title: 'Report', deadline_ts: at(3, 12), deadline_kind: 'hard', short_minutes: 90 }], largest: { from: NOW, to: NOW + 60 * 60000, minutes: 60 } }),
  check({ verdict: 'no', late: [{ task_id: 't1', title: 'Report', deadline_ts: at(3, 12), deadline_kind: 'hard', short_minutes: 90 }] }),
  check({ verdict: 'no', late: [{ task_id: 't1', title: 'Report', deadline_ts: at(3, 12), deadline_kind: 'hard', short_minutes: 90 }], largest: { from: NOW, to: NOW + 45 * 60000, minutes: 45, exact: true } }),
];
const ob = (id, title, state, over = {}) => ({ type: 'task', id, title, class: 'commitment', deadline_ts: at(3, 12), deadline_kind: 'hard', remaining_minutes: 60, margin_minutes: 15, latest_start: at(2, 15), recommended_start: at(2, 14, 45), planned_start: at(1, 9), planned_end: at(1, 10), state, short_minutes: 0, ...over });
const OBLIGATIONS = [
  { now: NOW, status: 'confirmed', unknowns: [], obligations: [] },
  { now: NOW, status: 'confirmed', unknowns: [], obligations: [ob('t1', 'Report', 'protected'), ob('t2', 'Tax', 'behind', { latest_start: null, recommended_start: null, short_minutes: 30 }),
    ob('t3', 'Slides', 'at_risk', { short_minutes: 45 }), ob('t4', 'Grant', 'later', { latest_start: null, recommended_start: null }), ob('t5', 'Visa', 'protected')] },
  { now: NOW, status: 'confirmed', unknowns: [], obligations: [ob('t4', 'Grant', 'later', { latest_start: null, recommended_start: null, deadline_ts: at(40, 12) })] },
  { now: NOW, status: 'confirmed', unknowns: [], obligations: [ob('t1', 'Report', 'protected', { estimated: true })] },
];
const why = (subject, reasons = []) => ({ type: 'recommendation', subject, reasons, facts: null, status: 'confirmed', unknowns: [] });
const WHYS = [
  why({ kind: 'task', task_id: 't1', title: 'Write report' }, ACTIONS[5].reason),
  why({ kind: 'event', event_id: 'e1', title: 'Dentist' }), why({ kind: 'prepare', event_id: 'e2', title: 'Dinner' }), why({ kind: 'prepare', task_id: null, title: null }),
  why({ kind: 'rest', title: null }), why({ kind: 'idle', title: null }), why({ kind: 'free', title: null }),
];
const UNKNOWNS = [[{ type: 'captures_pending', count: 1 }], [{ type: 'captures_pending', count: 2 }, { type: 'inbox_open', count: 1 }], [{ type: 'inbox_open', count: 3 }],
  [{ type: 'calendar_failed', sources: ['Work'] }], [{ type: 'calendar_failed', sources: ['Work', 'Home'] }, { type: 'plan_stale' }]];

/** Every way of asking, with the fixture it is answered from. → [[intent, text, deps]] */
function asked() {
  const out = [];
  const deps = (over) => ({ now: NOW, today: () => today(ACTIONS[13]), obligations: () => OBLIGATIONS[0], check: () => CHECKS[0], explain: () => WHYS[0], ...over });
  for (const a of ACTIONS) out.push(['next_action', 'what now', deps({ today: () => today(a) })]);
  for (const t of FREEDOMS) out.push(['freedom', 'am I free', deps({ today: () => t })]);
  for (const c of CHECKS) {
    out.push(['time_for', 'do I have an hour', deps({ check: () => c })]);
    out.push(['evening_off', 'can I take tonight off', deps({ check: () => c })]);
  }
  for (const o of OBLIGATIONS) out.push(['obligations', 'what are my deadlines', deps({ obligations: () => o })]);
  for (const w of WHYS) out.push(['why', 'why that', deps({ explain: () => w })]);
  for (const unknowns of UNKNOWNS) {
    const estimated = { status: 'estimated', unknowns };
    out.push(['next_action', 'what now', deps({ today: () => ({ ...today(ACTIONS[5]), ...estimated }) })]);
    out.push(['time_for', 'give me another hour', deps({ check: () => ({ ...CHECKS[0], ...estimated }) })]);
    out.push(['obligations', 'what are my deadlines', deps({ obligations: () => ({ ...OBLIGATIONS[0], ...estimated }) })]);
  }
  return out;
}
const answer = (intent, text, deps) => runIntent(null, intent, { ...deps, text });

test('each spoken answer names exactly what its results list', () => {
  for (const [intent, text, deps] of asked()) {
    const a = answer(intent, text, deps);
    const [result] = a.results;
    assert.deepEqual([result.type, result.action, result.topic], ['answer', 'found', intent]);
    const listed = JSON.stringify([result.items, result.data]);
    for (const [, title] of a.spoken.matchAll(/‘([^’]*)’/g)) assert.ok(listed.includes(JSON.stringify(title)), `${intent}: ‘${title}’ is said but not listed: ${a.spoken}`);
    const numbers = [];
    JSON.stringify([result.items, result.data], (k, v) => { if (typeof v === 'number') numbers.push(v); return v; });
    const times = new Set(numbers.filter((n) => n > 1e12).map(sayTime));
    for (const [said] of a.spoken.matchAll(/\d{1,2}(?::\d{2})? [AP]M/g)) assert.ok(times.has(said), `${intent}: ${said} is said but is no field: ${a.spoken}`);
    for (const item of result.items) assert.deepEqual(Object.keys(item), ['type', 'id', 'title', 'start_ts', 'end_ts']);
  }
});

test('no answer contains a percentage or a score', () => {
  for (const [intent, text, deps] of asked()) assert.doesNotMatch(answer(intent, text, deps).spoken, /%|percent|score/i, intent);
});

test('an estimate says why, once', () => {
  const said = asked().map(([intent, text, deps]) => [answer(intent, text, deps).spoken, deps]);
  for (const [spoken] of said) assert.ok((spoken.match(/This is an estimate/g) ?? []).length <= 1, spoken);
  const words = (unknowns) => answer('next_action', 'what now', { now: NOW, today: () => ({ ...today(ACTIONS[5]), status: 'estimated', unknowns }) }).spoken.split('This is an estimate: ')[1];
  assert.equal(words(UNKNOWNS[0]), '1 thing you said is not sorted yet.');
  assert.equal(words(UNKNOWNS[1]), '2 things you said are not sorted yet and 1 item in the inbox is open.');
  assert.equal(words(UNKNOWNS[2]), '3 items in the inbox are open.');
  assert.equal(words(UNKNOWNS[3]), 'the Work calendar could not be read.');
  assert.equal(words(UNKNOWNS[4]), 'the Work and Home calendars could not be read and the plan could not be brought up to date.');
  assert.doesNotMatch(answer('next_action', 'what now', { now: NOW, today: () => today(ACTIONS[5]) }).spoken, /estimate/);
});

test('what the questions say', () => {
  const say = (intent, text, over) => answer(intent, text, { now: NOW, ...over }).spoken;
  assert.equal(say('next_action', 'what now', { today: () => today(ACTIONS[5]) }), 'Start ‘Write report’ now. It should have been started by 12 PM. It is due on Friday at 12 PM. Instead, you could do ‘Expenses’ and ‘Slides’.');
  assert.equal(say('next_action', 'what now', { today: () => today(ACTIONS[13]) }), 'Nothing needs you until 4 PM.');
  assert.equal(say('next_action', 'what now', { today: () => today(ACTIONS[0]) }), 'You are in ‘Dentist’ until 3 PM.');
  assert.equal(say('next_action', 'what now', { today: () => today(ACTIONS[11]) }), 'These are working hours until 5 PM, and no work is planned.');
  assert.equal(say('freedom', 'am I free', { today: () => FREEDOMS[2] }), 'Yes. Nothing has to happen until 6 PM, when you need to leave for ‘Dinner’. But ‘Tax return’ is 90 minutes short for Friday at 12 PM.');
  assert.equal(say('freedom', 'am I free', { today: () => FREEDOMS[0] }), 'You can keep going on ‘Garden’ until 2 PM.');
  assert.equal(say('time_for', 'do I have an hour', { check: () => CHECKS[0] }), 'Yes, an hour fits. Nothing moves. I have not changed anything.');
  assert.equal(say('time_for', 'do I have two hours', { check: () => CHECKS[1] }), 'Yes, 2 hours fits. ‘Expenses’ moves to tomorrow at 9 AM and ‘Slides’ would find no room. I have not changed anything.');
  assert.equal(say('time_for', 'do I have an hour', { check: () => CHECKS[5] }), 'No. ‘Report’ would miss Friday at 12 PM by 90 minutes. 45 minutes would fit. I have not changed anything.');
  assert.equal(say('time_for', 'do I have an hour', { check: () => CHECKS[8] }), 'No. ‘Report’ would miss Friday at 12 PM by 90 minutes. At most 45 minutes would fit. I have not changed anything.', 'every longer stretch tried');
  // Tonight is one sentence: the answer and what moves.
  assert.equal(say('evening_off', 'can I take tonight off', { check: () => CHECKS[0] }), 'Yes, you can take the evening off, and nothing moves. I have not changed anything.');
  assert.equal(say('evening_off', 'can I take tonight off', { check: () => CHECKS[1] }), 'Yes, you can take the evening off: ‘Expenses’ moves to tomorrow at 9 AM and ‘Slides’ would find no room. I have not changed anything.');
  assert.equal(say('obligations', 'what are my deadlines', { obligations: () => OBLIGATIONS[1] }), '‘Report’ is due on Friday at 12 PM: start by Thursday at 2:45 PM. ‘Tax’ is due on Friday at 12 PM: it is 30 minutes behind. ‘Slides’ is due on Friday at 12 PM: the plan is 45 minutes short. … and 2 more.');
  assert.equal(say('obligations', 'what are my deadlines', { obligations: () => OBLIGATIONS[0] }), 'Nothing with a date is open.');
  assert.equal(say('obligations', 'what are my deadlines', { obligations: () => OBLIGATIONS[3] }), '‘Report’ is due on Friday at 12 PM: start by about Thursday at 2:45 PM.', 'a start not checked with the planner');
  assert.equal(say('why', 'why that', { explain: () => WHYS[0] }), 'I recommended ‘Write report’. It should have been started by 12 PM. It is due on Friday at 12 PM.');
});

test('a soft date that slips is said as later than meant; only a hard one is short', () => {
  const say = (intent, text, over) => answer(intent, text, { now: NOW, ...over }).spoken;
  assert.equal(say('next_action', 'what now', { today: () => today(ACTIONS[6]) }), 'Start ‘Tax’ now. It will be later than you meant, by 90 minutes. It is meant to be done tomorrow at 9 AM.');
  const hard = { ...ACTIONS[6], reason: [{ term: 'at_risk', short_minutes: 90, deadline_kind: 'hard' }, { term: 'deadline', deadline_ts: TOMORROW_9, deadline_kind: 'hard' }] };
  assert.equal(say('next_action', 'what now', { today: () => today(hard) }), 'Start ‘Tax’ now. It is 90 minutes short of its date. It is due tomorrow at 9 AM.');
  const soft = { ...OBLIGATIONS[0], obligations: [ob('t6', 'Paint', 'at_risk', { deadline_kind: 'soft', short_minutes: 30 }), ob('t7', 'Shed', 'behind', { deadline_kind: 'soft', short_minutes: 45, latest_start: null, recommended_start: null }), ob('t8', 'Fence', 'protected', { deadline_kind: 'soft' })] };
  assert.equal(say('obligations', 'what are my deadlines', { obligations: () => soft }),
    '‘Paint’ is meant to be done on Friday at 12 PM: it will be later than you meant, by 30 minutes. ‘Shed’ is meant to be done on Friday at 12 PM: it will be later than you meant, by 45 minutes. ‘Fence’ is meant to be done on Friday at 12 PM: start by Thursday at 2:45 PM.');
  assert.equal(say('time_for', 'do I have an hour', { check: () => CHECKS[2] }), 'Yes, but ‘Tax’ would be later than you meant, by 60 minutes. I have not changed anything.');
});

test('free past the end of today (no bedtime) is the rest of today', () => {
  const say = (f) => answer('freedom', 'am I free', { now: NOW, today: () => today(ACTIONS[13], { freedom: f }) }).spoken;
  assert.equal(say(free(null, null)), 'Yes. Nothing has to happen for the rest of today.');
  assert.equal(say(free(TOMORROW_9, { at: TOMORROW_9, kind: 'work_hours', firm: true })), 'Yes. Nothing has to happen for the rest of today.');
  assert.equal(say(free(at(1, 0, 30), { at: at(1, 0, 30), kind: 'sleep', firm: true })), 'Yes. Nothing has to happen until tomorrow at 12:30 AM, when it is bedtime.');
  assert.equal(say(free(T(18), { at: T(18), kind: 'work_hours', firm: true })), 'Yes. Nothing has to happen until 6 PM, when work starts.');
});

test('"another" asks for the time after what is happening now, and a lone length from now', () => {
  const asks = [];
  const deps = { now: NOW, check: (now, query) => { asks.push([now, query]); return CHECKS[0]; } };
  answer('time_for', 'give me another hour', deps);
  answer('time_for', 'do I have 90 minutes', deps);
  answer('evening_off', 'can I take tonight off', deps);
  assert.deepEqual(asks, [[NOW, { span: 'after_current', minutes: 60 }], [NOW, { minutes: 90 }], [NOW, { span: 'tonight' }]]);
});

test('when the evening is over it is said, and any other failure is not hidden', () => {
  const over = Object.assign(new Error('Invalid span'), { fields: { span: 'over' } });
  const a = answer('evening_off', 'can I take tonight off', { now: NOW, check: () => { throw over; } });
  assert.deepEqual([a.spoken, a.results[0].data], ['The evening is already over.', null]);
  assert.throws(() => answer('evening_off', 'can I take tonight off', { now: NOW, check: () => { throw new Error('disk'); } }), /disk/);
});

test('times are said as the server\'s zone reads them', () => {
  // Under UTC here; the -zone files run the same words in other zones (sayTime reads the local clock).
  const a = answer('next_action', 'what now', { now: NOW, today: () => today(ACTIONS[0]) });
  assert.match(a.spoken, new RegExp(sayTime(T(15))));
});

// ---------- the commands of P6: each one act ----------

const P6_COMMANDS = {
  day_reset: ['reset my day', 'Reset the day', 'replan my day', 'rebuild the day', 'reorganize my day', 'reorganise the day',
    'reorganize the rest of my day', 'replan the rest of the day', 'redo the rest of my day', 'plan the rest of my day again',
    'plan the rest of today again', 'plan the rest of the day again', 'plan today again', 'Flow, reset my day!'],
  undo: ['undo that', 'Undo that!', 'undo the last thing', 'undo my last change', 'undo the last one', 'take that back', 'undo what you did',
    'undo what you just did', "I didn't mean that", 'Hey Flow, undo that'],
  time_off: ['clear my evening', 'clear the evening', 'clear my night', "I'm taking tonight off", 'I am taking the evening off', 'take tonight off',
    'take the evening off', 'clear the next hour', 'clear the next two hours', 'clear the next 30 minutes', "I'm taking an hour off", 'I am taking 2 hours off'],
};
/** Near misses of the commands of P6: each stays a thought (or the question it was). */
const P6_THOUGHTS = [
  'reset my password', 'I need to reset the router today', 'reorganize the garage', 'plan the rest of the trip again', 'reset', 'reset the day after tomorrow',
  'undo', 'undo the damage to the fence', 'take that back to the store', 'take back the library books', "I didn't mean that as an insult",
  'clear my desk this evening', 'take the evening train', 'clear the gutters', 'I took the evening off', 'clear my evenings',
  'take tonight off and see a film with Sam', 'clear the next two hours on Friday', "I'm taking Friday off",
];

test('each listed command of P6 is recognised, and its near misses are not', () => {
  for (const [intent, list] of Object.entries(P6_COMMANDS)) for (const s of list) assert.equal(matchIntent(s), intent, s);
  for (const s of P6_THOUGHTS) assert.equal(matchIntent(s), null, s);
  // Asked, the evening is still a question: nothing is taken.
  assert.equal(matchIntent('can I take tonight off'), 'evening_off');
});

const reset = (over) => ({ day: '2030-01-08', changed: true, schedule: { blocks: [] }, moved: [], moved_count: 0, later_minutes: 0, kept: { events: 0, pins: 0 }, short: [], journal: { id: 'j1', summary: 'Planned the rest of today again from 1 PM', undoable: true }, ...over });
const RESETS = [
  reset({ changed: false, journal: null }),
  reset({
    schedule: { blocks: [{ id: 'b1', task_id: 't1', start_ts: T(12, 30), end_ts: T(17) }, { id: 'b2', task_id: 't2', start_ts: TOMORROW_9, end_ts: at(1, 10) }] },
    moved: [{ task_id: 't1', title: 'Report', minutes: 30, to_ts: T(12, 30), later_day: false }, { task_id: 't2', title: 'Expenses', minutes: 60, to_ts: TOMORROW_9, later_day: true },
      { task_id: 't3', title: 'Slides', minutes: 30, to_ts: at(1, 10), later_day: true }],
    moved_count: 3,
    short: [{ task_id: 't9', title: 'Tax return', deadline_ts: at(3, 12), short_minutes: 60 }],
  }),
  reset({
    schedule: { blocks: [{ id: 'b1', task_id: 't1', start_ts: T(15), end_ts: T(16) }] },
    moved: [{ task_id: 't2', title: 'Expenses', minutes: 60, to_ts: TOMORROW_9, later_day: true }, { task_id: 't3', title: 'Slides', minutes: 30, to_ts: at(3, 9), later_day: true },
      { task_id: 't4', title: 'Tax', minutes: 30, to_ts: null, later_day: false }],
    moved_count: 3,
  }),
];
const timeOff = { id: 'e9', title: 'Time off', start_ts: T(18), end_ts: at(0, 23, 30) };
const taken = (over) => ({ status: 201, body: { ok: true, verdict: 'yes', event: timeOff, moved: [], moved_count: 0, late: [], unplanned_minutes: 0, pinned_inside: [], schedule: { blocks: [] }, journal: { id: 'j2', summary: 'Time off 6 PM–11:30 PM', undoable: true }, ...over } });
const TAKES = [
  taken(),
  taken({ verdict: 'yes_but', moved: [{ task_id: 't2', title: 'Expenses', minutes: 60, to_ts: TOMORROW_9, later_day: true }], moved_count: 1 }),
  taken({ verdict: 'yes_but', late: [{ task_id: 't4', title: 'Tax', deadline_ts: at(1, 12), deadline_kind: 'soft', short_minutes: 60 }],
    moved: [{ task_id: 't2', title: 'Expenses', minutes: 60, to_ts: TOMORROW_9, later_day: true }, { task_id: 't3', title: 'Slides', minutes: 30, to_ts: null, later_day: false }, { task_id: 't5', title: 'Fence', minutes: 30, to_ts: at(1, 11), later_day: true }],
    moved_count: 3 }),
  taken({ verdict: 'yes_but', unplanned_minutes: 45 }),
  { status: 200, body: { ...CHECKS[5], ok: false, code: 'not_feasible' } },
  { status: 200, body: { ...CHECKS[7], ok: false, code: 'not_feasible' } },
  { status: 200, body: { ok: true, already: true, event: timeOff } },
];

/** A database with lines in the journal, and an undo that records what it was asked. */
function journaled() {
  const { db, task } = setup();
  task('Report', T(15), T(16));
  // c0: a command said aloud; ct: a thought typed in the app; cv: a thought said aloud a while ago.
  const capture = db.prepare("INSERT INTO captures (id, text, source, status, next_attempt_at, created_at, kind) VALUES (?, 'x', ?, 'processed', 0, ?, ?)");
  capture.run('c0', 'voice', NOW - 30 * 60000, 'command');
  capture.run('ct', 'app', NOW - 1000, 'capture');
  capture.run('cv', 'voice', NOW - 90000, 'capture');
  const line = (id, over = {}) => db.prepare(`INSERT INTO journal (id, ts, actor, kind, verb, summary, capture_id, undoable, undone_at, undo_of)
    VALUES (@id, @ts, 'user', @kind, 'task.create', @summary, @capture_id, 1, @undone_at, @undo_of)`)
    .run({ id, ts: NOW - 60000, kind: 'action', summary: `Created ‘${id}’`, capture_id: 'c0', undone_at: null, undo_of: null, ...over });
  const asked = [];
  const undo = (result) => (id, now) => { asked.push([id, now]); if (result instanceof Error) throw result; return { journal: { id: 'u1', summary: 'Took back', undoable: false }, undone: { id, summary: `Created ‘${id}’` }, notes: [], schedule: { blocks: [] }, ...result }; };
  return { db, line, asked, undo };
}

/** Every command of P6 with what its service did. → [[intent, text, db, deps]] */
function commanded() {
  const { db, task } = setup();
  task('Report');
  const out = [];
  for (const r of RESETS) out.push(['day_reset', 'reset my day', db, { now: NOW, reset: () => r }]);
  for (const t of TAKES) {
    out.push(['time_off', 'clear my evening', db, { now: NOW, take: () => t }]);
    out.push(['time_off', 'clear the next two hours', db, { now: NOW, take: () => t }]);
  }
  const j = journaled();
  j.line('Expenses');
  out.push(['undo', 'undo that', j.db, { now: NOW, undo: j.undo({}) }]);
  out.push(['undo', 'undo that', j.db, { now: NOW, undo: j.undo({ notes: ['‘Expenses’ came back without its project, which was deleted since.'] }) }]);
  out.push(['undo', 'undo that', j.db, { now: NOW, undo: j.undo(new UndoError('moved_on', 'x', { blocked: [{ table: 'tasks', row_id: 't1', title: 'Expenses', why: 'changed' }] })) }]);
  out.push(['undo', 'undo that', j.db, { now: NOW, undo: j.undo(new UndoError('not_undoable', 'x', { why: 'repeating' })) }]);
  out.push(['undo', 'undo that', setup().db, { now: NOW, undo: () => assert.fail('nothing to reach') }]);
  return out;
}

test('a command of P6 says what it did, and names only what its results list', () => {
  for (const [intent, text, db, deps] of commanded()) {
    const a = runIntent(db, intent, { ...deps, text });
    const [result] = a.results;
    assert.deepEqual([result.type, result.topic], ['answer', intent]);
    assert.ok(['updated', 'created', 'none'].includes(result.action), result.action);
    const listed = JSON.stringify([result.items, result.data]);
    for (const [, title] of a.spoken.matchAll(/‘([^’]*)’/g)) if (title !== 'undo that') assert.ok(listed.includes(JSON.stringify(title)) || listed.includes(title), `${intent}: ‘${title}’ is said but not listed: ${a.spoken}`);
    const numbers = [NOW];
    JSON.stringify([result.items, result.data], (k, v) => { if (typeof v === 'number') numbers.push(v); return v; });
    const times = new Set(numbers.filter((n) => n > 1e12).map(sayTime));
    for (const [said] of a.spoken.matchAll(/\d{1,2}(?::\d{2})? [AP]M/g)) assert.ok(times.has(said), `${intent}: ${said} is said but is no field: ${a.spoken}`);
    for (const item of result.items) assert.deepEqual(Object.keys(item), ['type', 'id', 'title', 'start_ts', 'end_ts']);
    assert.ok(!('schedule' in (result.data ?? {})), 'the plan itself is not in the answer');
    // What changed offers its undo; what did not says so.
    if (result.action === 'none') assert.doesNotMatch(a.spoken, /undo that/);
    // Said only when something moved.
    if (result.action !== 'none' && intent !== 'undo' && result.data.moved_count) assert.match(a.spoken, /Say ‘undo that’ to go back\.$/);
    else assert.doesNotMatch(a.spoken, /undo that/);
    // No blame, no penalty, no score.
    assert.doesNotMatch(a.spoken, /\b(?:fail\w*|overdue|lazy|should have|wasted|penalt\w*|blame|score|percent)\b|%/i, a.spoken);
  }
});

test('a refusal always says that nothing was changed', () => {
  for (const [intent, text, db, deps] of commanded()) {
    const a = runIntent(db, intent, { ...deps, text });
    if (a.results[0].action === 'none' && !/Nothing moved\.$/.test(a.spoken)) assert.match(a.spoken, /Nothing was changed\.|I have not changed anything\./, a.spoken);
  }
});

test('what the commands of P6 say', () => {
  const say = (intent, text, deps, db = setup().db) => runIntent(db, intent, { now: NOW, text, ...deps }).spoken;
  const { db, task } = setup();
  task('Report');
  assert.equal(say('day_reset', 'reset my day', { reset: () => RESETS[0] }), "Today's plan already fits from now. Nothing moved.");
  assert.equal(say('day_reset', 'reset my day', { reset: () => RESETS[1] }),
    'I planned the rest of today again from 1 PM. Next: ‘Report’ until 5 PM. ‘Expenses’ and 1 more moved to tomorrow. ‘Tax return’ is 60 minutes short for Friday at 12 PM. Say ‘undo that’ to go back.');
  assert.equal(say('day_reset', 'reset my day', { reset: () => RESETS[2] }, db),
    'I planned the rest of today again from 1 PM. Next: ‘Report’ at 3 PM. ‘Expenses’ and 1 more moved to later days. ‘Tax’ found no room. Say ‘undo that’ to go back.');
  const evening = (t) => say('time_off', 'clear my evening', { take: () => t });
  assert.equal(evening(TAKES[0]), 'Tonight is yours until 11:30 PM. Nothing moved.');
  assert.equal(evening(TAKES[1]), 'Tonight is yours until 11:30 PM. ‘Expenses’ moved to tomorrow at 9 AM. Say ‘undo that’ to go back.');
  assert.equal(evening(TAKES[2]), 'Tonight is yours until 11:30 PM. ‘Tax’ will be later than you meant, by 60 minutes. ‘Expenses’ moved to tomorrow at 9 AM, ‘Slides’ found no room and 1 more. Say ‘undo that’ to go back.');
  assert.equal(evening(TAKES[3]), 'Tonight is yours until 11:30 PM. 45 minutes of planned work found no room. Nothing moved.');
  assert.equal(evening(TAKES[4]), 'I have not changed anything. ‘Report’ would miss Friday at 12 PM by 90 minutes. 45 minutes would fit.');
  assert.equal(evening(TAKES[5]), 'I have not changed anything. ‘Report’ would miss Friday at 12 PM by 90 minutes.');
  assert.equal(evening(TAKES[6]), 'Tonight is already yours, until 11:30 PM. Nothing was changed.');
  assert.equal(say('time_off', 'clear the next two hours', { take: () => TAKES[0] }), 'The next 2 hours are yours until 11:30 PM. Nothing moved.');
  assert.equal(say('time_off', "I'm taking an hour off", { take: () => TAKES[0] }), 'The next hour is yours until 11:30 PM. Nothing moved.');
  assert.equal(say('time_off', 'clear the next 30 minutes', { take: () => TAKES[6] }), 'That time is already yours, until 11:30 PM. Nothing was changed.');
  assert.equal(say('time_off', 'clear the next 20 hours', { take: () => TAKES[0] }), 'The longest I can take is 12 hours. The next 12 hours are yours until 11:30 PM. Nothing moved.');
  const over = Object.assign(new Error('Invalid span'), { fields: { span: 'over' } });
  assert.equal(say('time_off', 'clear my evening', { take: () => { throw over; } }), 'The evening is already over. Nothing was changed.');
  assert.throws(() => say('time_off', 'clear my evening', { take: () => { throw new Error('disk'); } }), /disk/);
});

test('the evening is taken as the check reads it, a length from now; never with force', () => {
  const asks = [];
  const take = (now, query) => { asks.push([now, query]); return TAKES[0]; };
  for (const text of ['clear my evening', 'take tonight off', 'clear the next two hours', "I'm taking 90 minutes off", 'clear the next hour']) runIntent(null, 'time_off', { now: NOW, text, take });
  assert.deepEqual(asks, [[NOW, { span: 'tonight' }], [NOW, { span: 'tonight' }], [NOW, { minutes: 120 }], [NOW, { minutes: 90 }], [NOW, { minutes: 60 }]]);
});

test('"undo that" takes back the newest act said, and reaches nothing older', () => {
  const say = (j, undo) => runIntent(j.db, 'undo', { now: NOW, text: 'undo that', undo });
  const j = journaled();
  assert.equal(say(j, j.undo({})).spoken, 'Nothing you said in the last 15 minutes can be taken back. Nothing was changed.');
  j.line('too old', { ts: NOW - SAID_UNDO_MS - 1 });
  j.line('typed', { capture_id: null, ts: NOW - 1000 });
  j.line('typed thought', { capture_id: 'ct', ts: NOW - 500 });
  j.line('refused', { kind: 'failure', ts: NOW - 1000 });
  assert.equal(say(j, j.undo({})).results[0].action, 'none', 'neither a line older than 15 minutes, nor one not said, nor a thought typed, nor a failure');
  // A thought said 90 seconds ago, sorted only now, is older than a command said a minute ago.
  j.line('sorted late', { capture_id: 'cv', ts: NOW - 10 });
  j.line('Expenses', { ts: NOW - 60000 });
  j.line('the undo', { ts: NOW - 500, undo_of: 'x' });
  const a = say(j, j.undo({ notes: ['One note.'] }));
  assert.deepEqual([a.spoken, a.results[0].action, a.results[0].data.undone.id], ['Took back: Created ‘Expenses’. One note.', 'updated', 'Expenses']);
  assert.deepEqual(j.asked, [['Expenses', NOW]]);
  j.db.prepare('UPDATE journal SET undone_at = ? WHERE id = ?').run(NOW, 'Expenses');
  j.line('older', { ts: NOW - 120000 });
  assert.equal(j.asked.length, 1);
  assert.equal(say(j, j.undo({})).spoken, 'That was already taken back. Nothing was changed.', 'an undone line is not reached past');
  assert.equal(j.asked.length, 1);
  j.line('Report', { ts: NOW - 100 });
  const refused = say(j, j.undo(new UndoError('moved_on', 'x', { blocked: [{ table: 'tasks', row_id: 't1', title: 'Report', why: 'changed' }] })));
  assert.equal(refused.spoken, 'I could not take that back: ‘Report’ was changed after it. Nothing was changed.');
  assert.deepEqual(refused.results[0].data, { journal_id: 'Report', code: 'moved_on', blocked: [{ table: 'tasks', row_id: 't1', title: 'Report', why: 'changed' }] });
  assert.equal(say(j, j.undo(new UndoError('too_old', 'x'))).spoken, 'I could not take that back: it cannot be taken back. Nothing was changed.');
  assert.throws(() => say(j, j.undo(new Error('disk'))), /disk/);
});

test('a day with no evening after work: said plainly, asked or told', () => {
  const noEvening = () => { throw Object.assign(new Error('Invalid span'), { fields: { span: 'none' } }); };
  const asked = runIntent(null, 'evening_off', { now: NOW, text: 'can I take tonight off', check: noEvening });
  assert.equal(asked.spoken, 'Your hours today have no evening after work.');
  const told = runIntent(null, 'time_off', { now: NOW, text: 'clear my evening', take: noEvening });
  assert.deepEqual([told.spoken, told.results[0].action], ['Your hours today have no evening after work. Nothing was changed.', 'none']);
});

// ---------- a focus session by voice (6b) ----------

const FOCUS_COMMANDS = {
  focus_start: ['start focus', 'start a focus session', 'start working', "I'm starting", 'start it', 'start working on the report', 'I want to work on slides', "I'm working on expenses", 'let me work on the report'],
  focus_done: ["I'm done", 'I am finished', "that's done", 'it is finished', 'I finished it'],
  focus_stop: ["I'm stopping", 'stop focus', 'stop the session', "I'm done for now", "that's enough for now"],
  focus_pause: ['pause focus', 'pause the session', "I'm pausing", 'back in a minute', 'back in a moment'],
  focus_interrupt: ['I was interrupted', 'I got interrupted', 'I have to step away', 'something came up'],
  focus_resume: ['resume focus', "I'm back", 'resume the session', 'back to work'],
};
const FOCUS_THOUGHTS = ["I'm done with the garden tomorrow", 'stop focusing on the small things', 'something came up at work on Friday', 'start working out every morning', 'pause'];

test('each listed focus sentence is recognised, and its near misses are not', () => {
  for (const [intent, list] of Object.entries(FOCUS_COMMANDS)) for (const s of list) assert.equal(matchIntent(s), intent, s);
  for (const s of FOCUS_THOUGHTS) assert.notEqual(matchIntent(s)?.startsWith('focus_'), true, s);
});

test('resolveIntent: a sentence that could be a thought is a command only while a session is open; a name only when it names one open task', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('r', 'Write report', 1), ('s', 'Slides', 1), ('s2', 'Slides for Sam', 1)").run();
  assert.equal(resolveIntent(db, null, 'hello'), null);
  assert.equal(resolveIntent(db, 'next_action', 'what now'), 'next_action');
  assert.equal(resolveIntent(db, 'focus_done', "I'm done"), null);
  assert.equal(resolveIntent(db, 'focus_stop', 'stop focus'), 'focus_stop');
  assert.equal(resolveIntent(db, 'focus_start', 'start working on report'), 'focus_start');
  assert.equal(resolveIntent(db, 'focus_start', 'start working on slides'), 'focus_start', 'one task is called that whole (review M2), another holds it in part');
  assert.equal(resolveIntent(db, 'focus_start', 'start working on the garden'), null);
  assert.equal(resolveIntent(db, 'focus_start', 'start focus'), 'focus_start');
  assert.equal(resolveIntent(db, 'time_for', 'give me another hour'), 'time_for');
  db.prepare("INSERT INTO focus_sessions (id, task_id, state, open, started_at, planned_end, held_from, until, active_ms, settled_at, planned, created_at) VALUES ('f', 'r', 'running', 1, 1, 2, 1, 2, 0, 1, 0, 1)").run();
  assert.equal(resolveIntent(db, 'focus_done', "I'm done"), 'focus_done');
  assert.equal(resolveIntent(db, 'time_for', 'give me another hour'), 'focus_extend');
  assert.equal(resolveIntent(db, 'time_for', 'do I have an hour'), 'time_for');
});

test('a focus command whose service fails for a reason of its own lets the failure through', () => {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  const broken = () => { throw new Error('disk full'); };
  assert.throws(() => runIntent(db, 'focus_pause', { now: NOW, text: 'pause focus', focus: broken }), /disk full/);
  // The refusals the service names are said instead.
  const refuse = (code) => () => { throw Object.assign(new Error('That session is over'), { code }); };
  assert.equal(runIntent(db, 'focus_start', { now: NOW, text: 'start focus', focus: refuse('nothing_to_start') }).spoken, 'Nothing is ready to start right now. Nothing was changed.');
  assert.equal(runIntent(db, 'focus_resume', { now: NOW, text: "i'm back", focus: refuse('invalid_transition') }).spoken, 'I could not do that: that session is over. Nothing was changed.');
});

// ---------- 7b: nudges by voice ----------

/** A nudge said `ago` before NOW, with sound unless `quiet`. */
function saidNudge(db, { id = 'n1', kind = 'up_next', level = 1, ago = 5 * 60 * 1000, quiet = 0, status = 'sent', subject = null, expires = NOW + 60 * 60 * 1000, reason } = {}) {
  db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, level, due_at, expires_at, title, body, detail, reason, status, quiet, sent_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'T', 'B', 'D', ?, ?, ?, ?, ?, ?)`).run(id, `${kind}:${id}`, kind, subject ? 'task' : null, subject, level, NOW - ago, expires,
    JSON.stringify(reason ?? [{ term: 'planned_next', start_ts: NOW + 5 * 60 * 1000, end_ts: NOW + 65 * 60 * 1000 }]), status, quiet, NOW - ago, NOW - ago, NOW - ago);
  return id;
}
const VOICE = {
  nudges_read: ['anything I should know', 'is there anything I should know', 'what did I miss', 'Hey Flow, anything I should know?'],
  nudge_repeat: ['what did you say', 'what did you just say', 'say that again', 'repeat that'],
  nudge_why: ['why did you say that'],
  nudge_not_now: ['not now', 'later', 'Not now.'],
  nudge_ack: ['got it', 'okay got it', 'OK, got it.'],
  nudge_let_slip: ['let it slip'],
  quiet_on: ['be quiet', 'quiet please', 'do not disturb', "don't disturb", 'no interruptions', 'quiet for an hour', 'quiet for 30 minutes', 'quiet until tomorrow', 'be quiet until tomorrow morning'],
  quiet_off: ['you can talk again', 'quiet off', 'end quiet'],
  brief_morning: ['brief me', 'morning briefing', 'give me the briefing', 'what does today look like'],
  brief_evening: ['how did today go', 'how did my day go', 'evening review', 'good night', 'Goodnight!'],
};
const VOICE_THOUGHTS = ['brief me on the roof quote', 'good night out with Sam on Friday', 'a quiet evening walk idea', 'later this week call the plumber', 'why the meeting moved', 'not now but remind me about the dentist',
  "let it slip into next week's plan", 'quiet weekend at the lake', 'got it from the shop', 'repeat that recipe for Sam'];

test('7b: each nudge sentence is recognised, and its near misses stay thoughts', () => {
  for (const [intent, list] of Object.entries(VOICE)) for (const s of list) assert.equal(matchIntent(s), intent, s);
  for (const s of VOICE_THOUGHTS) assert.equal(matchIntent(s), null, s);
});

test('7b: reading is always a question; the short answers are commands only in context', () => {
  const { db, task } = setup();
  task('Report');
  const r = (s, now = NOW) => resolveIntent(db, matchIntent(s), s, now);
  for (const s of ['anything I should know', 'what did you say', 'why did you say that', 'be quiet', 'quiet please', 'quiet for an hour', 'you can talk again', 'quiet until tomorrow']) {
    assert.equal(r(s), matchIntent(s), `${s}: always`);
  }
  // With nothing said: told so, never a thought (review L6).
  for (const [s, intent] of [['not now', 'nudge_not_now'], ['later', 'nudge_not_now'], ['got it', 'nudge_ack'], ['let it slip', 'nudge_let_slip'], ['why', 'nudge_why'], ['quiet', 'nudge_none']]) {
    assert.equal(r(s), intent, `${s}: nothing was said`);
  }
  assert.equal(r('why that'), 'why', 'the recommendation, as before');
  assert.equal(r('start it'), 'focus_start', 'the focus start, as before');
  // A quiet one, one over a quarter hour ago, one answered: still no context.
  saidNudge(db, { id: 'q', quiet: 1 });
  saidNudge(db, { id: 'old', ago: 16 * 60 * 1000 });
  saidNudge(db, { id: 'done', status: 'answered' });
  assert.equal(r('not now'), 'nudge_not_now', 'answered: nothing was said');
  // An up-next said with sound four minutes ago: in context.
  saidNudge(db, { id: 'up', ago: 4 * 60 * 1000, subject: 't1' });
  assert.equal(r('not now'), 'nudge_not_now');
  assert.equal(r('got it'), 'nudge_ack');
  assert.equal(r('let it slip'), null, 'an up-next does not offer it');
  assert.equal(r('why'), 'nudge_why');
  assert.equal(r('why that'), 'nudge_why', 'no recommendation was asked for since');
  assert.equal(r('start it'), 'nudge_start');
  assert.equal(r('start working on report'), 'focus_start', 'a name is the focus start');
  assert.equal(r('quiet'), 'quiet_on');
  assert.equal(r('quiet', NOW + 12 * 60 * 1000), 'nudge_none', 'a quarter hour later nothing was said');
  db.prepare("INSERT INTO captures (id, text, kind, status, next_attempt_at, created_at) VALUES ('c1', 'what should I do now', 'command', 'processed', 0, ?)").run(NOW - 60 * 1000);
  assert.equal(r('why that'), 'why', 'a recommendation asked for since: that is what "why that" asks about');
  // A last call: not now is a command (it says how to let the date go); let it slip is offered.
  saidNudge(db, { id: 'last', kind: 'last_call', level: 3, ago: 60 * 1000 });
  assert.equal(r('not now'), 'nudge_not_now');
  assert.equal(r('let it slip'), 'nudge_let_slip');
});

test('7b: quiet alone is a command while a session is open', () => {
  const { db, task } = setup();
  const id = task('Report');
  db.prepare("INSERT INTO focus_sessions (id, task_id, state, open, started_at, planned_end, until, settled_at, created_at) VALUES ('s1', ?, 'running', 1, ?, ?, ?, ?, ?)").run(id, NOW - 60000, NOW + 3600000, NOW + 3600000, NOW, NOW);
  assert.equal(resolveIntent(db, 'quiet_on', 'quiet', NOW), 'quiet_on');
});

test('7b: what needs you, what was said and why, read; nothing written', () => {
  const { db, task } = setup();
  const said = (s, deps = {}) => runIntent(db, resolveIntent(db, matchIntent(s), s, NOW), { now: NOW, text: s, ...deps });
  assert.equal(said('anything I should know').spoken, 'Nothing needs you right now.');
  assert.equal(said('anything I should know', { dayClear: () => 'Nothing more is owed today.' }).spoken, 'Nothing needs you right now. Nothing more is owed today.');
  assert.equal(said('what did you say').spoken, 'I have not said anything in the last 15 minutes.');
  assert.equal(said('why did you say that').spoken, 'I have not said anything in the last 15 minutes.');
  const t = task('Report');
  saidNudge(db, { id: 'a', subject: t, ago: 30 * 60 * 1000 });
  saidNudge(db, { id: 'b', subject: t, kind: 'at_risk', level: 3, ago: 20 * 60 * 1000, reason: [{ term: 'at_risk', short_minutes: 30, options: 0 }, { term: 'deadline', deadline_ts: NOW + 5 * 3600000, deadline_kind: 'hard' }] });
  saidNudge(db, { id: 'c', subject: t, ago: 2 * 60 * 1000 });
  saidNudge(db, { id: 'z', level: 0, quiet: 1 });
  const changes = db.prepare('SELECT total_changes() AS n').get().n;
  const read = said('anything I should know');
  assert.match(read.spoken, /Report/);
  assert.match(read.spoken, / And 1 more in Flow\.$/);
  assert.deepEqual(read.results[0].data.nudges, ['b', 'c'], 'highest first, then the newest; at most two');
  assert.match(said('what did you say').spoken, /Report/);
  assert.equal(said('why did you say that').results[0].data.nudge, 'c');
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, changes, 'reading writes nothing');
});

test('7b: the answers by voice go through the service bound to the sentence', () => {
  const { db, task } = setup();
  const calls = [];
  const deps = {
    now: NOW,
    answerNudge: (now, a) => { calls.push(a); if (a.verb === 'start') throw Object.assign(new Error('That task is done'), { code: 'task_closed' }); return { ok: true, already: false, said: a.verb === 'let_slip' ? 'OK. Nothing more about ‘Report’ unless its date changes.' : 'OK. Nothing more about this today.', journal: null }; },
    quiet: (now, body) => { calls.push(body); return { quiet_until: body.off ? null : NOW + 3600000, said: body.off ? 'off' : 'on', journal: null }; },
  };
  const run = (s) => runIntent(db, resolveIntent(db, matchIntent(s), s, NOW), { ...deps, text: s }).results[0];
  const t = task('Report');
  saidNudge(db, { id: 'up', subject: t });
  assert.equal(run('not now').action, 'updated');
  const ok = run('got it');
  assert.equal(ok.action, 'none', 'an up-next does not offer OK: OK, and nothing answered');
  assert.equal(run('start it').data.code, 'task_closed');
  saidNudge(db, { id: 'last', kind: 'last_call', level: 3, ago: 60 * 1000, subject: t });
  const notNow = runIntent(db, 'nudge_not_now', { ...deps, text: 'not now' });
  assert.equal(notNow.spoken, 'This is the last moment for it. Say ‘let it slip’ to let the date go.');
  assert.equal(notNow.results[0].action, 'none');
  assert.equal(runIntent(db, 'nudge_let_slip', { ...deps, text: 'let it slip' }).spoken, 'OK. Nothing more about ‘Report’ unless its date changes. Say ‘undo that’ to go back.');
  assert.equal(run('quiet for 30 minutes').action, 'updated');
  run('be quiet');
  run('you can talk again');
  assert.deepEqual(calls, [{ id: 'up', verb: 'not_now' }, { id: 'up', verb: 'start' }, { id: 'last', verb: 'let_slip' }, { minutes: 30 }, {}, { off: true }]);
  db.prepare("UPDATE nudges SET status = 'answered'").run();
  assert.equal(runIntent(db, 'nudge_ack', { ...deps, text: 'got it' }).spoken, 'I have not said anything in the last 15 minutes. Nothing was changed.');
});

test('7b: the brief and the review are read through the service and said as it says them', () => {
  const { db } = setup();
  const asked = [];
  const briefing = (now, kind) => { asked.push(kind); return { kind, status: 'confirmed', lines: [{ term: 'free' }], spoken: `The ${kind} brief.` }; };
  const morning = runIntent(db, 'brief_morning', { now: NOW, briefing });
  assert.equal(morning.spoken, 'The morning brief.');
  assert.deepEqual(morning.results[0], { type: 'answer', action: 'found', topic: 'brief_morning', items: [], data: { kind: 'morning', lines: [{ term: 'free' }], status: 'confirmed' } });
  assert.equal(runIntent(db, 'brief_evening', { now: NOW, briefing }).spoken, 'The evening brief.');
  assert.deepEqual(asked, ['morning', 'evening']);
});

// ---------- 8a: projects and notes by voice ----------

const PROJECT_SAID = {
  checkpoint: ['checkpoint: got the containers building', 'Checkpoint, got the containers building.', 'checkpoint got the containers building',
    'checkpoint for docker: got the containers building', 'save my progress: the proxy is half done', 'save my progress on docker, the proxy is half done',
    'note for next time: check the reverse proxy configuration', 'Flow, checkpoint: back up the database tomorrow morning',
    'checkpoint: Next time I need to check the reverse proxy configuration. Then I need to write it down, every word of it, so nothing is lost.'],
  checkpoint_alone: ['checkpoint', 'Checkpoint.', 'save my progress'],
  resume: ['where was I', 'Where was I?', 'where was I on docker', 'where was I with the garden shed', 'where did I leave off', 'where did I leave off on docker', 'catch me up on docker'],
  projects: ['what are my projects', 'what am I working on', 'how many projects do I have', 'how many projects are active'],
  project_pause: ['pause project docker', 'pause the project garden shed', 'put docker on hold', 'Put the garden shed on hold.'],
  project_activate: ['activate project docker', 'activate the project garden shed', 'resume project docker', 'activate project docker anyway'],
};
/** Near misses: each stays a thought. */
const PROJECT_THOUGHTS = [
  'checkpoint two words', 'checkpoint the build', 'note for next time', 'the checkpoint at the border was slow', 'save my progress bar',
  'where was I born', 'where was I when the lights went out last time', 'catch me up', 'what are my projects for next week',
  'pause project', 'put it on hold for a week', 'activate the alarm', 'resume project', 'what am I working on tomorrow',
];

test('8a: each listed phrasing about projects and notes is recognised', () => {
  for (const [intent, list] of Object.entries(PROJECT_SAID)) for (const s of list) assert.equal(matchIntent(s), intent, s);
});

/** A database with two projects, a task on one, and (optionally) a session open on it. */
function portfolio({ session = false } = {}) {
  const env = setup();
  const { db } = env;
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('docker', 'Docker', '#123456', 1), ('shed', 'Garden shed', '#123456', 2), ('flowapp', 'Flow app', '#123456', 3), ('flowsrv', 'Flow server', '#123456', 4)").run();
  db.prepare("INSERT INTO tasks (id, title, project_id, created_at) VALUES ('proxy', 'Reverse proxy', 'docker', 1)").run();
  if (session) {
    db.prepare(`INSERT INTO focus_sessions (id, task_id, state, open, started_at, planned_end, held_from, until, settled_at, created_at)
      VALUES ('s1', 'proxy', 'running', 1, ?, ?, ?, ?, ?, ?)`).run(NOW - 30 * 60000, NOW + 30 * 60000, NOW - 30 * 60000, NOW + 30 * 60000, NOW - 30 * 60000, NOW - 30 * 60000);
  }
  return env;
}

test('8a: a near miss about projects and notes is a thought; 9a: a checkpoint that cannot be placed is a command (remembered, or asked about)', () => {
  const { db } = portfolio({ session: true });
  for (const s of PROJECT_THOUGHTS) assert.equal(resolveIntent(db, matchIntent(s), s, NOW), null, s);
  const lone = portfolio();
  for (const s of ['checkpoint: got the containers building', 'checkpoint for boats: got the containers building', 'checkpoint for flow: got the containers building']) {
    assert.equal(resolveIntent(lone.db, matchIntent(s), s, NOW), 'checkpoint', s);
  }
  // Too few words after the name: no note at all, so a thought as any other (it was a failed command before).
  assert.equal(resolveIntent(lone.db, matchIntent('checkpoint for docker: done it'), 'checkpoint for docker: done it', NOW), null);
  for (const s of ['checkpoint for docker: got the containers building', 'checkpoint for docker got the containers building', 'checkpoint for flow app: three more words']) {
    assert.equal(resolveIntent(lone.db, matchIntent(s), s, NOW), 'checkpoint', s);
  }
  assert.equal(resolveIntent(db, 'checkpoint', 'checkpoint: got the containers building', NOW), 'checkpoint', 'during a session');
});

test('8a: where a spoken note goes, and the words kept', () => {
  const { db } = portfolio();
  const cases = [
    ['checkpoint for docker: got the containers building', { project: 'docker', text: 'got the containers building' }],
    ['Checkpoint for Docker got the containers building.', { project: 'docker', text: 'got the containers building.' }],
    ['save my progress on garden shed, the roof is on', { project: 'shed', text: 'the roof is on' }],
    ['checkpoint for flow: got it built today', { why: 'many', names: ['Flow app', 'Flow server'] }],
    // The spaces around the mark belong to neither the name nor the words; a mark with no name before it is no mark.
    ['checkpoint for docker \t :  got it built today', { project: 'docker', text: 'got it built today' }],
    ['checkpoint for : docker got it built', { project: 'docker', text: 'got it built' }],
    ['checkpoint for boats: got it built today', { why: 'none' }],
    ['checkpoint: got it built today', { why: 'unnamed' }],
    ['note for next time: Check the proxy. Then the docs!', { why: 'unnamed' }],
  ];
  for (const [s, want] of cases) {
    const got = checkpointSaid(db, s, NOW);
    if (want.project) assert.deepEqual([got.project?.id, got.text], [want.project, want.text], s);
    else assert.deepEqual([got.why, got.names ?? undefined], [want.why, want.names], s);
  }
  const during = portfolio({ session: true });
  assert.deepEqual(checkpointSaid(during.db, 'note for next time: Check the proxy. Then the docs!', NOW), { text: 'Check the proxy. Then the docs!' });
  // A name that is no project, said during a session: the note is the session's, with every word said (review).
  assert.deepEqual(checkpointSaid(during.db, 'checkpoint for tomorrow: finish the tests', NOW), { text: 'for tomorrow: finish the tests' });
  assert.deepEqual(checkpointSaid(during.db, 'checkpoint for the parser is half done', NOW), { text: 'for the parser is half done' });
  assert.equal(resolveIntent(during.db, matchIntent('checkpoint for tomorrow: finish the tests'), 'checkpoint for tomorrow: finish the tests', NOW), 'checkpoint');
  // More than one project matching is still asked about, never guessed.
  assert.equal(checkpointSaid(during.db, 'checkpoint for flow: got it built today', NOW).why, 'many');
});

test('8a: a checkpoint said is added through the service and said back; refused shapes say why', () => {
  const { db } = portfolio({ session: true });
  const added = [];
  const checkpoint = (now, body) => {
    added.push(body);
    return { checkpoint: { id: 'k1', project_id: 'docker', task_id: 'proxy' }, journal: { id: 'j1', summary: 'Note kept for ‘Docker’', undoable: true } };
  };
  const out = runIntent(db, 'checkpoint', { now: NOW, text: 'checkpoint: got the containers building', checkpoint });
  assert.equal(out.spoken, 'Kept for ‘Docker’.');
  assert.deepEqual(added, [{ text: 'got the containers building', source: 'said' }]);
  assert.deepEqual([out.results[0].action, out.results[0].topic, out.results[0].data.checkpoint_id], ['created', 'checkpoint', 'k1']);
  const named = runIntent(db, 'checkpoint', { now: NOW, text: 'checkpoint for garden shed: the roof is on', checkpoint });
  assert.deepEqual(added.at(-1), { text: 'the roof is on', source: 'said', project_id: 'shed' });
  assert.equal(named.spoken, 'Kept for ‘Docker’.', 'said from the row kept');
  const free = runIntent(db, 'checkpoint', { now: NOW, text: 'checkpoint: on a task of no project', checkpoint: () => ({ checkpoint: { id: 'k2', project_id: null, task_id: 'proxy' }, journal: null }) });
  assert.equal(free.spoken, 'Kept for ‘Reverse proxy’.');
  assert.equal(runIntent(db, 'checkpoint_alone', { now: NOW, text: 'checkpoint' }).spoken, 'Say ‘checkpoint’ and then what to remember.');
  assert.equal(runIntent(db, 'checkpoint_alone', { now: NOW, text: 'checkpoint' }).results[0].action, 'none');
  const idle = portfolio().db;
  // 9a (Decision 11): a note with nowhere to go is no thought any more.
  for (const s of ['checkpoint: got it built today', 'checkpoint for boats: got it built today', 'checkpoint for flow: got it built today']) assert.equal(thoughtWords(idle, s, NOW), null, s);
  assert.equal(thoughtWords(db, 'what about the boats', NOW), null);
  assert.equal(thoughtWords(db, 'checkpoint for boats: done it', NOW), null, 'too short to be a note: a thought as any other');
  assert.equal(checkpointSaid(db, 'checkpoint for docker: done it', NOW), null);
});

test('8a: where was I, my projects: read and said, nothing written', () => {
  const { db } = portfolio({ session: true });
  const note = (id, fields) => db.prepare(`INSERT INTO checkpoints (id, project_id, task_id, text, next, created_at, updated_at) VALUES (@id, @project_id, @task_id, @text, @next, @at, @at)`)
    .run({ project_id: null, task_id: null, next: null, ...fields, id });
  const ask = (text) => runIntent(db, matchIntent(text), { now: NOW, text });
  assert.equal(ask('where was I').spoken, 'Nothing was noted for ‘Reverse proxy’.');
  note('k1', { project_id: 'docker', task_id: 'proxy', text: 'Got the containers building. Next time I need to check the reverse proxy configuration.', next: 'Next time I need to check the reverse proxy configuration', at: NOW - 60 * 60000 });
  assert.equal(ask('where was I').spoken, 'Last time, today at 12 PM: Next time I need to check the reverse proxy configuration');
  assert.equal(ask('where was I on docker').spoken, 'Last time, today at 12 PM: Next time I need to check the reverse proxy configuration');
  assert.equal(ask('catch me up on garden shed').spoken, 'Nothing was noted for ‘Garden shed’.');
  assert.equal(ask('where was I on boats').spoken, 'I know no project called that.');
  assert.equal(ask('where did I leave off with flow').spoken, 'More than one project matches: ‘Flow app’ and ‘Flow server’.');
  const long = Array.from({ length: 40 }, (_, i) => `w${i}`).join(' ');
  note('k2', { project_id: 'shed', text: `next ${long}`, next: `next ${long}`, at: NOW - 30 * 60000 });
  assert.equal(ask('where was I on garden shed').spoken.split(' ').length, 6 + 25, 'a spoken next step is cut at 25 words');
  assert.match(ask('where was I on garden shed').spoken, /…$/);
  assert.equal(ask('where was I on garden shed').results[0].topic, 'resume');
  const none = portfolio();
  assert.equal(runIntent(none.db, 'resume', { now: NOW, text: 'where was I' }).spoken, 'Nothing was noted.');
  none.db.prepare("INSERT INTO checkpoints (id, project_id, text, created_at, updated_at) VALUES ('n1', 'shed', 'Roof on.', ?, ?)").run(NOW - 60000, NOW - 60000);
  assert.equal(runIntent(none.db, 'resume', { now: NOW, text: 'where was I' }).spoken, 'Last time, today at 12:59 PM, you said: Roof on.', 'with no session: the newest of all');
  db.prepare("UPDATE projects SET status = 'paused' WHERE id = 'shed'").run();
  db.prepare("UPDATE projects SET status = 'idea' WHERE id = 'flowsrv'").run();
  assert.equal(ask('what are my projects').spoken, '2 active: ‘Docker’ and ‘Flow app’. 1 paused. 1 idea.');
  assert.equal(ask('what are my projects').results[0].action, 'found');
});

test('8a: pause and activate by voice go through the service; the limit\'s refusal is said with what to say next', () => {
  const { db } = portfolio();
  const calls = [];
  const projectState = (now, id, body) => {
    calls.push([id, body]);
    if (body.status === 'active' && !body.force) {
      throw Object.assign(new ProjectError('over_limit', 'That would be 4 active projects. Your limit is 3.'), { answer: { said: 'That would be 4 active projects; your limit is 3. ‘Docker’ has 45 minutes left.' } });
    }
    return { project: { id, name: id === 'docker' ? 'Docker' : 'Garden shed', status: body.status }, journal: { id: 'j' }, left: { unplanned: 2, dated: [] } };
  };
  const say = (text) => runIntent(db, matchIntent(text), { now: NOW, text, projectState });
  assert.equal(say('pause project docker').spoken, '‘Docker’ is paused. 2 tasks left the plan.');
  assert.equal(say('put the garden shed on hold').spoken, '‘Garden shed’ is paused. 2 tasks left the plan.');
  const refused = say('activate project docker');
  assert.equal(refused.spoken, 'That would be 4 active projects; your limit is 3. ‘Docker’ has 45 minutes left. Say ‘activate project Docker anyway’, or pause one first.');
  assert.equal(refused.results[0].action, 'none');
  assert.equal(say('activate project docker anyway').spoken, '‘Docker’ is active. 2 tasks left the plan.');
  assert.deepEqual(calls, [['docker', { status: 'paused' }], ['shed', { status: 'paused' }], ['docker', { status: 'active', force: false }], ['docker', { status: 'active', force: true }]]);
  assert.equal(say('pause project boats').spoken, 'I know no project called that. Nothing was changed.');
  assert.equal(say('activate project flow').spoken, 'More than one project matches: ‘Flow app’ and ‘Flow server’. Nothing was changed.');
  assert.equal(runIntent(db, 'project_pause', { now: NOW, text: 'pause project docker', projectState: () => ({ project: { id: 'docker', name: 'Docker', status: 'paused' }, journal: null }) }).results[0].action, 'none', 'already paused');
  assert.throws(() => runIntent(db, 'project_pause', { now: NOW, text: 'pause project docker', projectState: () => { throw new Error('disk full'); } }), /disk full/);
});

test('8a review: two projects of one name: pausing reaches the active one, activating the one that is not; two that fit are asked about and nothing changes', () => {
  const { db } = portfolio();
  db.prepare("INSERT INTO projects (id, name, color, created_at, status) VALUES ('k1', 'Kiln', '#123456', 5, 'done'), ('k2', 'Kiln', '#123456', 6, 'active')").run();
  const calls = [];
  const projectState = (now, id, body) => {
    calls.push([id, body.status]);
    return { project: { id, name: 'Kiln', status: body.status }, journal: { id: 'j' }, left: { unplanned: 0, dated: [] } };
  };
  const say = (text) => runIntent(db, matchIntent(text), { now: NOW, text, projectState });
  say('pause project kiln');
  say('activate project kiln');
  assert.deepEqual(calls, [['k2', 'paused'], ['k1', 'active']]);
  db.prepare("UPDATE projects SET status = 'active' WHERE id = 'k1'").run();
  // Phase 9 Task 4: two that fit whole are asked about, oldest first.
  const many = say('pause project kiln');
  assert.equal(many.spoken, 'Which one: ‘Kiln’ (made first) or ‘Kiln’ (made second)? Say ‘the first one’ or ‘the second one’.', 'review M3: told apart');
  assert.deepEqual(many.ask, [{ n: 1, type: 'project', id: 'k1', title: 'Kiln', detail: 'made first' }, { n: 2, type: 'project', id: 'k2', title: 'Kiln', detail: 'made second' }]);
  assert.equal(many.results[0].action, 'none');
  assert.equal(calls.length, 2, 'nothing asked of the service');
});

// ---------- 8b: waiting and the open loops by voice (Task 23) ----------

const WAIT_SAID = {
  open_loops: ['am I forgetting anything', 'am i forgetting something', 'What am I forgetting?', 'is anything slipping', 'Hey Flow, am I forgetting anything?'],
  waiting_list: ['what am I waiting on', 'what am i waiting for', 'who am I waiting on', 'Who am I waiting for?'],
  wait_on: ["I'm waiting on Sam for the report", 'i am waiting for Sam about the report, ask me tomorrow', 'the report is waiting on Sam', 'the report is waiting for Sam, ask me in 3 days',
    "I'm waiting on Sam for the report, ask me in a week", 'the report is waiting on sam ask me next week', 'im waiting on sam on the report ask me in two days'],
  wait_over: ['the report is back', 'the report is here', 'the report came', 'the report arrived', 'I got the report', 'i have the report back', "I'm no longer waiting on the report", 'i am no longer waiting for the report'],
  nudge_arrived: ["it's here", 'it came', 'It arrived.', "it's back"],
  nudge_later: ['ask me in a week', 'in a week', 'Ask me in a week.'],
};
const WAIT_THOUGHTS = ['i am waiting for the bus', 'what am i waiting', 'am i forgetting', 'the report is waiting', 'im waiting on sam for the report tomorrow', 'ask me in two weeks',
  'the report is waiting on sam ask me on friday', 'im waiting on sam for the report ask me in 400 days'];

test('8b: each listed phrasing about waiting and the open loops is recognised, and its near misses are not', () => {
  for (const [intent, list] of Object.entries(WAIT_SAID)) for (const s of list) assert.equal(matchIntent(s), intent, s);
  for (const s of WAIT_THOUGHTS) assert.equal(matchIntent(s), null, s);
});

/** Tasks for the waits said: the report, the milk, and (optionally) more. */
function waits(extra = []) {
  const env = setup();
  const { db } = env;
  const row = (id, title, fields = {}) => db.prepare(`INSERT INTO tasks (id, title, created_at, deadline_ts, waiting_on, waiting_since, follow_up_ts, after_task_id)
    VALUES (@id, @title, 1, @deadline_ts, @waiting_on, @waiting_since, @follow_up_ts, @after_task_id)`).run({ deadline_ts: null, waiting_on: null, waiting_since: null, follow_up_ts: null, after_task_id: null, id, title, ...fields });
  for (const [id, title, fields] of [['report', 'Report'], ['milk', 'Buy milk'], ...extra]) row(id, title, fields);
  const r = (s, now = NOW) => resolveIntent(db, matchIntent(s), s, now);
  return { ...env, row, r };
}

test('8b: a wait said is a command only when it names one open task; else a thought, said why', () => {
  const { db, row, r } = waits();
  assert.equal(r("I'm waiting on Sam for the report"), 'wait_on');
  assert.equal(r('the report is waiting for Sam, ask me tomorrow'), 'wait_on');
  // Near misses: no task of that name; a task that waits on nobody is not "back".
  for (const s of ["I'm waiting on Sam for the invoice", 'i got milk', 'the report is back', 'i am waiting for the bus']) assert.equal(r(s), null, s);
  assert.equal(thoughtWords(db, "I'm waiting on Sam for the invoice", NOW), 'Kept as a thought: I know no open task called that.');
  assert.equal(thoughtWords(db, 'i got milk', NOW), null, 'a thought like any other');
  // Two called Report: the one that does not wait yet is meant; with neither waiting it is asked about (Phase 9).
  row('report2', 'Report');
  assert.equal(r("I'm waiting on Sam for the report"), 'wait_on');
  assert.equal(thoughtWords(db, "I'm waiting on Sam for the report", NOW), null);
  db.prepare("UPDATE tasks SET waiting_on = 'Ann', waiting_since = 1 WHERE id = 'report'").run();
  assert.equal(r("I'm waiting on Sam for the report"), 'wait_on');
  // Of two called Report, the one that waits is meant by "the report is back"; with both waiting it is asked about.
  assert.equal(r('the report is back'), 'wait_over');
  db.prepare("UPDATE tasks SET waiting_on = 'Bo', waiting_since = 1 WHERE id = 'report2'").run();
  assert.equal(r('the report is back'), 'wait_over');
  assert.equal(thoughtWords(db, 'the report is back', NOW), null);
  // Waiting on a task alone is not "back": nothing was to arrive from a person.
  db.prepare("UPDATE tasks SET waiting_on = NULL, after_task_id = 'milk' WHERE id = 'report2'").run();
  assert.equal(r('the report is back'), 'wait_over');
  // When who and what can be split two ways that each name a task, it is a thought: "taxes" names the
  // one of its two that does not wait yet, and "the report on taxes" names one.
  const two = waits([['taxes', 'Taxes'], ['rot', 'Report on taxes', { waiting_on: 'Bo', waiting_since: 1 }]]);
  assert.equal(two.r('i am waiting on ann for the report on taxes'), null);
  assert.equal(thoughtWords(two.db, 'i am waiting on ann for the report on taxes', NOW), 'Kept as a thought: I cannot tell who from what. Say it as ‘the task is waiting on the person’.');
  assert.equal(two.r('the report on taxes is waiting on ann'), 'wait_on');
});

/**
 * 8b review H1: ordinary sentences that hold one common word of an open task's title (or of a
 * project's name) are thoughts. A name said is a task only when it is the whole title (its words but
 * "the", "my", …) or holds at least two of its words; the same for a project put on hold and for a
 * task said to be worked on.
 */
const ORDINARY = [
  // [sentence, the intent the words alone would match]
  ['The dog is waiting for a walk', 'wait_on'],
  ['Mum is waiting for me', 'wait_on'],
  ['the car is waiting for the buyer', 'wait_on'],
  ['time is waiting for no one', 'wait_on'],
  ["I'm waiting on the buyer for the car", 'wait_on'],
  ['I am waiting for mum about the dog', 'wait_on'],
  ['I have time', null],
  ['I have the car', null],
  ['I got the car', 'wait_over'],
  ['I got the car back', 'wait_over'],
  ['i have the car back', 'wait_over'],
  ['the car is here', 'wait_over'],
  ['the car came', 'wait_over'],
  ['time is here', 'wait_over'],
  ['the dentist arrived', 'wait_over'],
  ['the buyer is back', 'wait_over'],
  ['I got time', 'wait_over'],
  ["I'm no longer waiting for the car", 'wait_over'],
  ["I'm working on the car", 'focus_start'],
  ['I want to work on the dog', 'focus_start'],
  ['let me work on time', 'focus_start'],
  ["I'm going to work on the car", 'focus_start'],
  ['put dinner on hold', 'project_pause'],
  ['put the call on hold', 'project_pause'],
];

test('8b review H1: an ordinary sentence with one word of a title changes nothing; the whole title or two of its words do', () => {
  const { db, row, r } = waits([
    ['dog', 'Walk the dog'], ['mum', 'Call mum'], ['dentist', 'Book time with dentist', { waiting_on: 'reception', waiting_since: 1 }],
    ['car', 'Sell the car', { waiting_on: 'buyer', waiting_since: 1 }], ['lease', 'Signed lease from landlord', { waiting_on: 'Landlord', waiting_since: 1 }],
  ]);
  db.prepare("INSERT INTO projects (id, name, color, created_at) VALUES ('dinner', 'Dinner party', '#123456', 1), ('cal', 'Callisto', '#123456', 2)").run();
  for (const [s, intent] of ORDINARY) {
    assert.equal(matchIntent(s), intent, s);
    assert.equal(r(s), null, s);
    assert.equal(thoughtWords(db, s, NOW), null, `${s}: a thought like any other, nothing said about a task`);
  }
  // The whole title, or two of its words, is a command.
  for (const [s, intent] of [
    ['walk the dog is waiting on Sam', 'wait_on'], ["I'm waiting on Sam for walk the dog", 'wait_on'], ['sell the car is back', 'wait_over'],
    ['I got the signed lease back', 'wait_over'], ['the signed lease arrived', 'wait_over'], ['i got the signed lease from landlord', 'wait_over'],
    ["I'm working on sell the car", 'focus_start'], ['let me work on call mum', 'focus_start'], ['put the dinner party on hold', 'project_pause'],
  ]) assert.equal(r(s), intent, s);
  // "No longer waiting on <who>" names the one task that waits on that person.
  assert.equal(r("I'm no longer waiting on the buyer"), 'wait_over');
  assert.equal(r('i am no longer waiting for reception'), 'wait_over');
  row('van', 'Sell the van', { waiting_on: 'Buyer', waiting_since: 1 });
  assert.equal(r("I'm no longer waiting on the buyer"), null, 'two tasks wait on the buyer: a thought');
  // Released through the service, by the one waiting on that person.
  const calls = [];
  const out = runIntent(db, 'wait_over', { now: NOW, text: 'i am no longer waiting for reception', release: (now, id) => { calls.push(id); return { journal: { summary: '‘Book time with dentist’ no longer waits' } }; } });
  assert.deepEqual([calls, out.spoken], [['dentist'], '‘Book time with dentist’ no longer waits.']);
  // A project said with "project" is asked by its name as before; "start working on" one task as before.
  assert.equal(r('pause project dinner'), 'project_pause');
  assert.equal(r('start working on the dog'), 'focus_start');
});

test('8b: a wait said goes through the service bound to the sentence, the follow-up at 10 AM of the day said, the name as said', () => {
  const { db, r } = waits();
  const calls = [];
  const deps = {
    now: NOW,
    wait: (now, id, body) => {
      calls.push([id, body]);
      return { task: { id, title: 'Report', deadline_ts: null, waiting_on: body.waiting_on, follow_up_ts: body.follow_up_ts ?? null, after_task_id: null }, journal: { id: 'j1', summary: '‘Report’ waits on Sam' } };
    },
    release: (now, id) => { calls.push([id]); return { task: { id, title: 'Report' }, journal: { id: 'j2', summary: '‘Report’ no longer waits' } }; },
  };
  const run = (s) => runIntent(db, r(s), { ...deps, text: s });
  const said = run("I'm waiting on SAM Smith for the report, ask me in a week");
  assert.deepEqual(calls[0], ['report', { waiting_on: 'SAM Smith', follow_up_ts: Date.UTC(2030, 0, 15, 10) }]);
  assert.equal(said.spoken, '‘Report’ waits on SAM Smith. I\'ll ask on Tuesday 15 January.');
  assert.deepEqual([said.results[0].topic, said.results[0].action, said.results[0].data], ['wait_on', 'updated', { task_id: 'report', journal: { id: 'j1', summary: '‘Report’ waits on Sam' } }]);
  run('the report is waiting on Sam');
  assert.deepEqual(calls[1], ['report', { waiting_on: 'Sam' }], 'no follow-up said: none asked for');
  for (const [s, ts] of [['the report is waiting on Sam, ask me tomorrow', Date.UTC(2030, 0, 9, 10)], ['the report is waiting on Sam, ask me in 3 days', Date.UTC(2030, 0, 11, 10)], ['the report is waiting on Sam, ask me next week', Date.UTC(2030, 0, 15, 10)]]) {
    run(s);
    assert.equal(calls.at(-1)[1].follow_up_ts, ts, s);
  }
  db.prepare("UPDATE tasks SET waiting_on = 'Sam', waiting_since = 1, deadline_ts = ? WHERE id = 'report'").run(NOW + DAY_MS);
  const back = run('the report is back');
  assert.deepEqual(calls.at(-1), ['report']);
  assert.deepEqual([back.spoken, back.results[0].topic, back.results[0].action], ['‘Report’ no longer waits.', 'wait_over', 'updated']);
  // A dated task said to wait is said to stay in the plan.
  deps.wait = (now, id, body) => ({ task: { id, title: 'Report', deadline_ts: NOW + DAY_MS, waiting_on: body.waiting_on, follow_up_ts: null, after_task_id: null }, journal: { id: 'j3', summary: 's' } });
  assert.equal(run('the report is waiting on Sam').spoken, '‘Report’ waits on Sam. It has a date, so it stays in the plan.');
});
const DAY_MS = 24 * 60 * 60 * 1000;

test('review L2: a wait said on a task that comes after one already done says no task it waits for; an open one, it does', () => {
  const { db, r } = waits();
  db.prepare("UPDATE tasks SET after_task_id = 'milk' WHERE id = 'report'").run();
  const deps = { now: NOW, wait: (now, id, body) => ({ task: { id, title: 'Report', deadline_ts: null, waiting_on: body.waiting_on, follow_up_ts: null, after_task_id: 'milk' }, journal: { id: 'j1', summary: 's' } }) };
  const run = (s) => runIntent(db, r(s), { ...deps, text: s });
  const open = run('the report is waiting on Sam').spoken;
  assert.match(open, /Buy milk/, 'an open task it comes after is said');
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'milk'").run();
  const done = run('the report is waiting on Sam').spoken;
  assert.equal(done, '‘Report’ waits on Sam.');
  assert.doesNotMatch(done, /Buy milk/);
});

test('8b: "it\'s here" and "ask me in a week" answer the follow-up said; other short answers say what to say; with none said, so', () => {
  const { db, r } = waits();
  const calls = [];
  const deps = { now: NOW, answerNudge: (now, a) => { calls.push(a); return { ok: true, already: false, said: a.verb === 'arrived' ? 'OK. ‘Report’ no longer waits.' : 'OK. I\'ll ask on Tuesday 15 January.', journal: { id: 'j' } }; } };
  const run = (s) => runIntent(db, r(s), { ...deps, text: s });
  assert.equal(r("it's here"), 'nudge_arrived');
  assert.equal(run("it's here").spoken, 'I have not said anything in the last 15 minutes. Nothing was changed.');
  assert.equal(run('ask me in a week').spoken, 'I have not said anything in the last 15 minutes. Nothing was changed.');
  saidNudge(db, { id: 'f', kind: 'follow_up', subject: 'report', reason: [{ term: 'waiting', on: 'Sam', since: 1 }] });
  const here = run('it came');
  assert.deepEqual([here.spoken, here.results[0].topic, here.results[0].action, here.results[0].data.nudge], ['OK. ‘Report’ no longer waits.', 'nudge_arrived', 'updated', 'f']);
  assert.equal(run('in a week').spoken, 'OK. I\'ll ask on Tuesday 15 January.');
  assert.deepEqual(calls, [{ id: 'f', verb: 'arrived' }, { id: 'f', verb: 'later' }]);
  for (const s of ['got it', 'not now', 'later', 'let it slip']) {
    assert.equal(r(s), { 'got it': 'nudge_ack', 'let it slip': 'nudge_let_slip' }[s] ?? 'nudge_not_now', s);
    const a = run(s);
    assert.deepEqual([a.spoken, a.results[0].action], ['Say ‘it\'s here’ or ‘ask me in a week’.', 'none'], s);
  }
  assert.equal(calls.length, 2, 'nothing more answered');
  // Another kind said: "it's here" answers nothing it does not offer.
  saidNudge(db, { id: 'up', subject: 'milk', ago: 60 * 1000 });
  assert.deepEqual([run("it's here").spoken, calls.length], ['OK.', 2]);
});

test('8b: am I forgetting anything and what am I waiting on: read through the service, said as it says them, nothing written', () => {
  const { db, r } = waits();
  const answer = {
    at: NOW, complete: false, unknowns: [{ type: 'captures_pending', count: 1 }], homes: { planned: 1 }, said: 'I cannot be sure: 1 thought is not sorted.',
    groups: [{ kind: 'waiting', count: 3, items: [{ task_id: 'a', title: 'Invoice', on: 'Sam', after: null, flags: [] }, { task_id: 'b', title: 'Review', on: null, after: { id: 'c', title: 'Draft' }, flags: ['long'] }, { task_id: 'd', title: 'X', on: 'Y', after: null, flags: [] }] }, { kind: 'inbox', count: 2, items: [] }],
  };
  const deps = { now: NOW, loops: () => answer };
  const changes = db.prepare('SELECT total_changes() AS n').get().n;
  const run = (s) => runIntent(db, r(s), { ...deps, text: s });
  const loops = run('am I forgetting anything');
  assert.equal(loops.spoken, answer.said);
  assert.deepEqual(loops.results[0], { type: 'answer', action: 'found', topic: 'open_loops', items: [], data: { complete: false, unknowns: answer.unknowns, counts: { dates: 0, unplaced: 0, no_room: 0, nothing_left: 0, waiting: 3, closed_projects: 0, starts_later: 0, inbox: 2, projects: 0, resting_projects: 0 } } });
  const list = run('what am I waiting on');
  assert.equal(list.spoken, '3 things wait: ‘Invoice’ on Sam, ‘Review’ until ‘Draft’ is done, and 1 other.');
  assert.deepEqual(list.results[0].data, { count: 3, tasks: ['a', 'b', 'd'] });
  answer.groups = [];
  assert.equal(run('who am I waiting for').spoken, 'Nothing is waiting.');
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, changes);
});

// ---------- Phase 9 Task 4: a name that fits two or three whole is asked about ----------

test('Phase 9: for each of the seven, two that fit whole are a question, oldest first, and nothing is asked of a service; four say "its whole title"; one and none as before', () => {
  const { db } = portfolio();
  const calls = [];
  const record = (name) => () => { calls.push(name); throw new Error(`${name} was called`); };
  const deps = { now: NOW, projectState: record('state'), checkpoint: record('checkpoint'), wait: record('wait'), release: record('release'), focus: record('focus') };
  const run = (text) => {
    const intent = resolveIntent(db, matchIntent(text), text, NOW);
    return intent && runIntent(db, intent, { ...deps, text });
  };
  const project = db.prepare("INSERT INTO projects (id, name, color, created_at, status) VALUES (?, ?, '#123456', ?, ?)");
  project.run('kiln2', 'Pottery kiln', 9, 'active');
  project.run('kiln1', 'Pottery kiln', 8, 'active');
  const task = db.prepare("INSERT INTO tasks (id, title, created_at, waiting_on, waiting_since) VALUES (?, ?, ?, ?, ?)");
  task.run('w2', 'Tax return', 3, 'Ann', 1);
  task.run('w1', 'Tax return', 2, 'Bo', 1);
  task.run('f2', 'Book flights', 9, null, null);
  task.run('f1', 'Book flights', 8, null, null);
  const asked = (text, intent, ids, type) => {
    const out = run(text);
    assert.deepEqual([out.results[0].topic, out.results[0].action, out.results[0].data], [intent, 'none', { asked: true }], text);
    assert.deepEqual(out.ask.map((o) => [o.n, o.type, o.id]), ids.map((id, i) => [i + 1, type, id]), text);
    assert.match(out.spoken, /^Which one: .+\? Say ‘the first one’ or ‘the second one’\.$/, text);
  };
  asked('pause project pottery kiln', 'project_pause', ['kiln1', 'kiln2'], 'project');
  asked('put the pottery kiln on hold', 'project_pause', ['kiln1', 'kiln2'], 'project');
  asked('checkpoint for pottery kiln: glaze the second batch', 'checkpoint', ['kiln1', 'kiln2'], 'project');
  asked('where was I on pottery kiln', 'resume', ['kiln1', 'kiln2'], 'project');
  asked("I'm waiting on Sam for the book flights", 'wait_on', ['f1', 'f2'], 'task');
  asked('the tax return is back', 'wait_over', ['w1', 'w2'], 'task');
  asked('start working on book flights', 'focus_start', ['f1', 'f2'], 'task');
  asked("I'm working on book flights", 'focus_start', ['f1', 'f2'], 'task');
  db.prepare("UPDATE projects SET status = 'paused' WHERE id LIKE 'kiln%'").run();
  asked('activate project pottery kiln', 'project_activate', ['kiln1', 'kiln2'], 'project');
  assert.deepEqual(calls, [], 'nothing was asked of a service');
  // Four: say the whole title; nothing asked.
  task.run('f3', 'Book flights', 10, null, null);
  task.run('f4', 'Book flights', 11, null, null);
  project.run('kiln3', 'Pottery kiln', 10, 'paused');
  project.run('kiln4', 'Pottery kiln', 11, 'paused');
  for (const [text, said] of [['start working on book flights', '4 tasks are called that. Say its whole title.'], ['activate project pottery kiln', '4 projects are called that. Say its whole name.']]) {
    const out = run(text);
    assert.equal(out.spoken, said, text);
    assert.equal(out.ask, undefined, text);
    assert.deepEqual(out.results[0].data, { many: 4 }, text);
  }
  // None whole: what it did before (a part of two names is said, never asked).
  assert.equal(run('activate project flow').spoken, 'More than one project matches: ‘Flow app’ and ‘Flow server’. Nothing was changed.');
  assert.equal(run('start working on flights'), null, 'a part of a title: a thought, as before');
  assert.deepEqual(calls, []);
});

test('review M2: one whole fit starts, beside part fits; with no whole fit, two part fits are asked about by a command, never in passing', () => {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  const started = [];
  const deps = { now: NOW, focus: (now, verb, options) => { started.push(options.taskId); return { session: { task_id: options.taskId, title: 'x', started_at: now, until: now + 3600000 }, ended: null, overlaps: [], consequences: { short: [] } }; } };
  const run = (text) => {
    const intent = resolveIntent(db, matchIntent(text), text, NOW);
    return intent && runIntent(db, intent, { ...deps, text });
  };
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('r', 'Report', 1), ('rd', 'Report draft', 2)").run();
  assert.match(run('start working on report').spoken, /^Started /);
  assert.match(run("I'm working on report").spoken, /^Started /, 'in passing too: the whole title');
  assert.deepEqual(started, ['r', 'r']);
  db.prepare("UPDATE tasks SET title = 'Report review' WHERE id = 'r'").run();
  const asked = run('start working on report');
  assert.deepEqual(asked.ask.map((o) => o.id), ['r', 'rd']);
  assert.equal(asked.results[0].data.asked, true);
  assert.equal(run("I'm working on report"), null, 'said in passing: a thought');
  assert.equal(run('let me work on report'), null);
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('r3', 'Report notes', 3), ('r4', 'Report figures', 4)").run();
  assert.equal(run('start working on report'), null, 'four part fits: a thought, as before');
  db.prepare("DELETE FROM tasks WHERE id IN ('r', 'r3', 'r4')").run();
  assert.match(run('start working on report').spoken, /^Started /, 'one part fit, by a command: as before');
  assert.deepEqual(started, ['r', 'r', 'rd']);
});

test('Phase 9: a choice runs the asked intent with the record chosen; one gone or no longer fitting is refused; never mind changes nothing', () => {
  const { db } = portfolio();
  const calls = [];
  const deps = {
    now: NOW,
    projectState: (now, id, body) => { calls.push(['state', id, body.status]); return { project: { id, name: 'Pottery kiln', status: body.status }, journal: { id: 'j' }, left: { unplanned: 0, dated: [] } }; },
    wait: (now, id, body) => { calls.push(['wait', id, body.waiting_on]); return { task: { id, title: 'Book flights', waiting_on: body.waiting_on, after_task_id: null, follow_up_ts: null, deadline_ts: null }, journal: { id: 'j' } }; },
    focus: (now, verb, options) => { calls.push(['focus', verb, options.taskId]); return { session: { task_id: options.taskId, title: 'Book flights', started_at: now, until: now + 3600000 }, consequences: { short: [] }, overlaps: [] }; },
  };
  db.prepare("INSERT INTO projects (id, name, color, created_at, status) VALUES ('kiln1', 'Pottery kiln', '#123456', 8, 'active'), ('kiln2', 'Pottery kiln', '#123456', 9, 'active')").run();
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('f1', 'Book flights', 8), ('f2', 'Book flights', 9)").run();
  const options = (type, ids) => ids.map((id, i) => ({ n: i + 1, type, id, title: 'x' }));
  const choose = (intent, text, type, pick) => runIntent(db, 'choice', { ...deps, text: 'the second one', pending: { intent, text, options: options(type, type === 'task' ? ['f1', 'f2'] : ['kiln1', 'kiln2']) }, pick });
  const paused = choose('project_pause', 'pause project pottery kiln', 'project', { n: 2 });
  assert.equal(paused.results[0].topic, 'project_pause');
  assert.deepEqual(calls.at(-1), ['state', 'kiln2', 'paused']);
  const started = choose('focus_start', 'start working on book flights', 'task', { n: 1 });
  assert.equal(started.results[0].topic, 'focus_start');
  assert.deepEqual(calls.at(-1), ['focus', 'start', 'f1']);
  // A wait said: the person said, on the task chosen.
  const waited = choose('wait_on', "I'm waiting on Sam for the book flights", 'task', { n: 2 });
  assert.deepEqual([waited.results[0].topic, calls.at(-1)], ['wait_on', ['wait', 'f2', 'Sam']]);
  const n = calls.length;
  assert.equal(choose('focus_start', 'start working on book flights', 'task', { cancel: true }).spoken, 'OK. Nothing was changed.');
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = 'f2'").run();
  assert.equal(choose('focus_start', 'start working on book flights', 'task', { n: 2 }).spoken, 'That one is no longer open. Nothing was changed.');
  db.prepare("UPDATE projects SET status = 'paused' WHERE id = 'kiln1'").run();
  assert.deepEqual(choose('project_pause', 'pause project pottery kiln', 'project', { n: 1 }).results[0].data, { gone: { type: 'project', id: 'kiln1' } });
  assert.equal(choose('project_activate', 'activate project pottery kiln', 'project', { n: 2 }).spoken, 'That one is no longer open. Nothing was changed.', 'an active one is not activated');
  db.prepare("DELETE FROM projects WHERE id = 'kiln2'").run();
  assert.equal(choose('resume', 'where was I on pottery kiln', 'project', { n: 2 }).spoken, 'That one is no longer open. Nothing was changed.');
  assert.equal(choose('resume', 'where was I on pottery kiln', 'project', { n: 1 }).spoken, 'Nothing was noted for ‘Pottery kiln’.');
  db.prepare("INSERT INTO tasks (id, title, created_at, waiting_on, waiting_since) VALUES ('w1', 'Tax return', 1, NULL, NULL)").run();
  assert.equal(runIntent(db, 'choice', { ...deps, pending: { intent: 'wait_over', text: 'the tax return is back', options: options('task', ['w1']) }, pick: { n: 1 } }).spoken, 'That one is no longer open. Nothing was changed.', 'it no longer waits');
  assert.equal(calls.length, n);
});

// ---------- Phase 9 Task 5: "that", and three changes by voice ----------

const TASK_SAID = {
  task_defer: ['move that to tomorrow', 'push it to friday', 'postpone the report until next week', 'put off that until in 3 days', 'do that tomorrow', 'do the report on monday',
    'Not today.', 'move it till in two days', 'Actually, move that to tomorrow'],
  task_file: ['add that to the flow project', 'put it under docker', 'file the report in garden shed', 'move that into the flow project'],
  task_done: ['mark that done', 'mark the report as done', 'check it off as done', 'mark that complete', 'I finished the report', "I've finished the report", 'the report is done', 'this is finished'],
  undo: ['I changed my mind'],
  resume: ["let's continue where we left off", 'continue where I left off'],
};
const TASK_THOUGHTS = ['not today thanks I am busy', 'push it to the limit', 'do that in 400 days', 'i finished', 'mark that'];

test('Phase 9: each phrasing of "that" and the three changes is recognised, and its near misses are not', () => {
  for (const [intent, list] of Object.entries(TASK_SAID)) for (const s of list) assert.equal(matchIntent(s), intent, s);
  for (const s of TASK_THOUGHTS) assert.equal(matchIntent(s), null, s);
  // "That's done" stays the focus form; resolveIntent reads it as the subject done when no session is open.
  for (const s of ["that's done", 'it is finished', 'i finished it']) assert.equal(matchIntent(s), 'focus_done', s);
});

test('Phase 9: a reference is always a command; a name only when it fits a task whole; a filing only when a project is named whole', () => {
  const { db } = portfolio();
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('r', 'Report', 2), ('b', 'Read the book', 3)").run();
  const r = (s) => resolveIntent(db, matchIntent(s), s, NOW);
  for (const s of ['move that to tomorrow', 'mark that done', 'not today', "that's done", 'add that to the docker project']) assert.ok(r(s), s);
  for (const s of ['add that to the list', 'put that in the fridge', 'dinner is done', 'I finished the book', 'move the sofa to tomorrow', 'mark the garden done',
    'move the sofa to the garage tomorrow', 'move that to the garage at noon tomorrow']) assert.equal(r(s), null, s);
  assert.equal(r('I finished read the book'), 'task_done');
  assert.equal(r('file the report under docker'), 'task_file');
  assert.equal(r('file the report under the garden'), null, 'a part of a project name');
  const during = portfolio({ session: true });
  assert.equal(resolveIntent(during.db, 'focus_done', "that's done", NOW), 'focus_done', 'with a session open, the session ends');
});

test('review (flagged 5): a filing whose task title holds "to", "under", "in" or "into" is read where the task and the project are each named whole', () => {
  const { db } = portfolio();
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('rome', 'Book flights to Rome', 2), ('pot', 'Put soil in pots', 3)").run();
  const docker = db.prepare("SELECT id FROM projects WHERE name = 'Docker'").get().id;
  const r = (s) => resolveIntent(db, matchIntent(s), s, NOW);
  const filed = [];
  const changeTask = (now, task, body, edit) => { filed.push([task.id, body.project_id, edit.summary]); return { journal: null }; };
  const run = (s) => runIntent(db, r(s), { now: NOW, text: s, changeTask });
  assert.equal(r('file book flights to rome under docker'), 'task_file');
  run('file book flights to rome under docker');
  run('add put soil in pots to the docker project');
  assert.deepEqual(filed.map(([id, project]) => [id, project]), [['rome', docker], ['pot', docker]]);
  assert.equal(r('file book flights to rome under the moon'), null, 'no project named whole: a thought, as before');
  // Two of the title: asked; the answer files the one chosen under the project the words named.
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('rome2', 'Book flights to Rome', 4)").run();
  const asked = run('file book flights to rome under docker');
  assert.deepEqual(asked.ask.map((o) => o.id), ['rome', 'rome2']);
  runIntent(db, 'choice', { now: NOW, changeTask, pending: { intent: 'task_file', text: 'file book flights to rome under docker', options: asked.ask }, pick: { n: 2 } });
  assert.deepEqual(filed.at(-1).slice(0, 2), ['rome2', docker]);
});

test('9a: a note said with no session and no project is remembered; a name that is no project keeps every word; several partly named are not guessed', () => {
  const { db } = portfolio();
  const kept = [];
  const memoryAdd = (now, body) => {
    kept.push(body);
    return { memory: { id: `m${kept.length}`, kind: body.kind }, journal: { id: 'j1', summary: 'A note remembered', undoable: true } };
  };
  const checkpoint = () => assert.fail('no checkpoint is added');
  const run = (text) => runIntent(db, 'checkpoint', { now: NOW, text, checkpoint, memoryAdd });
  const unnamed = run('checkpoint: got it built today');
  assert.equal(unnamed.spoken, 'Remembered. No session was open, so it is not on a project.');
  // The line rides with the memory, so a page can offer Undo beside the answer (Task 11).
  assert.deepEqual(unnamed.results, [{ type: 'memory', id: 'm1', action: 'created', kind: 'note', data: { journal: { id: 'j1', summary: 'A note remembered', undoable: true } } }]);
  const none = run('Checkpoint for boats: got the hull painted.');
  assert.equal(none.spoken, 'Remembered. No session was open, so it is not on a project.');
  assert.deepEqual(kept, [{ text: 'got it built today', kind: 'note', source: 'checkpoint' }, { text: 'for boats: got the hull painted.', kind: 'note', source: 'checkpoint' }]);
  const many = run('checkpoint for flow: got it built today');
  assert.equal(many.spoken, '2 projects are called that. Say its whole name.');
  assert.deepEqual([many.results[0].action, many.results[0].topic], ['none', 'checkpoint']);
  assert.equal(kept.length, 2, 'nothing written for a name that fits none whole');
});

test('9a: what was remembered, asked for: each phrasing; alone it is a thought', () => {
  for (const [s, intent] of [
    ['what do I know about the plumber', 'memory_find'], ['What did I say about the gate code?', 'memory_find'], ['do I have anything on the boiler', 'memory_find'],
    ['what did I decide about the kitchen tiles', 'memory_find'], ['hey flow, what do I know about Tuesday', 'memory_find'],
    ['what do I know', null], ['what did I decide', null], ['what did I say', null],
  ]) assert.equal(matchIntent(s), intent, s);
  const { db } = portfolio();
  const asked = [];
  const memories = (now, query, filters) => {
    asked.push([query, filters]);
    return query === 'nothing here' ? { memories: [], count: 0 } : { memories: [{ id: 'm2', kind: 'note', text: 'The plumber is Dev, 0412 555 019.', created_at: NOW - 86400000 }], count: 3 };
  };
  const found = runIntent(db, 'memory_find', { now: NOW, text: 'what do I know about the plumber', memories });
  assert.equal(found.spoken, 'You said, on 7 January: ‘The plumber is Dev, 0412 555 019’, and 2 more in Flow.');
  assert.deepEqual(found.results, [{ type: 'answer', action: 'found', topic: 'memory_find', items: [], data: { count: 3, ids: ['m2'] } }]);
  runIntent(db, 'memory_find', { now: NOW, text: 'what did I decide about the plumber', memories });
  const none = runIntent(db, 'memory_find', { now: NOW, text: 'do I have anything on nothing here', memories });
  assert.equal(none.spoken, 'Nothing remembered matches that.');
  assert.deepEqual(none.results[0].data, { count: 0, ids: [] });
  assert.deepEqual(asked, [['the plumber', {}], ['the plumber', { kind: 'decision' }], ['nothing here', {}]]);
  assert.equal(resolveIntent(db, 'memory_find', 'what do I know about the plumber', NOW), 'memory_find');
});

test('9a: what was worked on, today or yesterday; "what is open" is the open-loops question; other days are thoughts', () => {
  for (const [s, intent] of [
    ['what was I working on yesterday', 'worked_on'], ['What was I working on today?', 'worked_on'], ['what did I work on yesterday', 'worked_on'],
    ['what did I work on today', 'worked_on'], ['what did I do yesterday', 'worked_on'],
    ['what was I working on last week', null], ['what did I do on Monday', null], ['what did I work on', null],
    ['what is open', 'open_loops'], ["what's still open", 'open_loops'], ['what is on my plate', 'open_loops'], ['what is open on Friday', null],
  ]) assert.equal(matchIntent(s), intent, s);
});

// ---------- Phase 10: a chore said, and what needs doing at home ----------

/** Each sentence of the existing tests, with its intent matched and resolved before Phase 10 (fixtures/said-before.json). */
const SAID_BEFORE = JSON.parse(fs.readFileSync(new URL('./fixtures/said-before.json', import.meta.url), 'utf8'));
/** The database said-before.json was recorded on: three open tasks and a project. */
function pinned(names = []) {
  const db = new Database(':memory:');
  migrate(db, MIGRATIONS);
  for (const [id, title] of [['t1', 'Report'], ['t2', 'Water the plants'], ['t3', 'Pay the invoice']]) db.prepare('INSERT INTO tasks (id, title, created_at) VALUES (?, ?, 1)').run(id, title);
  db.prepare("INSERT INTO projects (id, name, created_at, status) VALUES ('p1', 'Docker', 1, 'active')").run();
  names.forEach((name, i) => db.prepare('INSERT INTO upkeep_items (id, name, every_days, max_days, minutes, created_at, updated_at) VALUES (?, ?, 1, 2, 5, 1, 1)').run(`u${i}`, name));
  return db;
}
const chores = (db, ...names) => names.map((name, i) => db.prepare('INSERT INTO upkeep_items (id, name, every_days, max_days, minutes, created_at, updated_at, paused) VALUES (?, ?, 3, 6, 10, 1, 1, ?)')
  .run(`u${i + 1}`, name.replace(/^-/, ''), name.startsWith('-') ? 1 : 0));

test('UP12: every existing sentence keeps its intent, with no item and with colliding items', () => {
  assert.ok(Object.keys(SAID_BEFORE).length > 1000);
  for (const names of [[], ['Mind', 'It all', 'Focus', 'Report', 'Water the plants', 'Pay the invoice', 'Docker']]) {
    const db = pinned(names);
    for (const [sentence, [matched, resolved]] of Object.entries(SAID_BEFORE)) {
      const now = matchIntent(sentence);
      // A sentence that matched nothing may now match a chore said; it resolves only where an item is named.
      if (matched !== null) assert.equal(now, matched, sentence);
      assert.equal(resolveIntent(db, now, sentence, NOW), resolved, `${sentence} (${names.length} items)`);
    }
  }
});

/** The upkeep services as say.js binds them, on `db`, for runIntent. */
const upkeepDeps = (db, over = {}) => {
  let n = 0;
  const calls = [];
  return {
    calls,
    now: NOW,
    upkeep: (now) => readUpkeep(db, now),
    upkeepDone: (now, ids, options) => {
      calls.push([now, ids, options]);
      return markDone(db, now, ids, { ...options, older: 'skip' }, { actor: 'user' }, { makeId: () => `j${++n}` });
    },
    ...over,
  };
};
const said = (db, text, deps) => runIntent(db, resolveIntent(db, matchIntent(text), text, NOW), { ...deps, text });

test('Phase 10: a chore is said done when every part names one item whole; a task named whole wins', () => {
  const db = pinned();
  chores(db, 'Kitchen', 'Laundry', 'Report', '-Bathroom', 'Vacuuming');
  const intent = (s) => resolveIntent(db, matchIntent(s), s, NOW);
  for (const s of ['I cleaned the kitchen', 'I did the dishes and the laundry'.replace('the dishes', 'the kitchen'), 'The kitchen is clean', 'The kitchen and the laundry are done',
    'I finished the kitchen', 'mark the laundry as done', 'the kitchen is done', 'I vacuumed', 'I have just vacuumed and cleaned the kitchen']) {
    assert.equal(matchIntent(s) === 'task_done' || matchIntent(s) === 'upkeep_done', true, s);
    assert.equal(intent(s), 'upkeep_done', s);
  }
  // A task named whole wins in the task forms: "I finished the report" marks the task. A chore said
  // in form A or B is recorded whatever tasks exist (review M1).
  assert.equal(intent('I finished the report'), 'task_done');
  assert.equal(intent('the report is done'), 'task_done');
  assert.equal(intent('I did the report'), 'upkeep_done');
  assert.equal(intent('the report and the kitchen are done'), 'upkeep_done');
  // One part that names nothing makes the whole sentence a thought; so does a paused item, or another day.
  for (const s of ['I cleaned the kitchen and the car', 'I cleaned the car', 'I cleaned the bathroom', 'the bathroom is clean', 'I cleaned the kitchen yesterday',
    'I hate the kitchen', 'the kitchen is a mess', 'I did it', 'I cleaned the kitchen on Monday']) assert.equal(intent(s), null, s);
  // "That's done", "I finished it" and "I changed my mind" are what they were.
  assert.equal(intent('I changed my mind'), 'undo');
  assert.equal(intent('I finished it'), 'task_done');
});

test('review M1: an open task of a chore\'s name does not stop form A or B; the task form still completes the task', () => {
  const db = pinned();
  chores(db, 'Laundry', 'Dishes');
  for (const title of ['Laundry', 'Dishes']) db.prepare('INSERT INTO tasks (id, title, created_at) VALUES (?, ?, 1)').run(`t-${title}`, title);
  const intent = (s) => resolveIntent(db, matchIntent(s), s, NOW);
  assert.equal(intent('I did the laundry'), 'upkeep_done');
  assert.equal(intent('the dishes are done'), 'upkeep_done');
  assert.equal(intent('I washed the dishes and did the laundry'), 'upkeep_done');
  assert.equal(intent('the laundry is done'), 'task_done');
  assert.equal(said(db, 'I did the laundry', upkeepDeps(db)).spoken, 'Laundry done. Next due on Friday.');
  assert.equal(db.prepare("SELECT status FROM tasks WHERE id = 't-Laundry'").get().status, 'todo', 'the task is left as it was');
});

test('review M2: in the task forms, an open task that holds the name in part keeps the sentence a thought', () => {
  const db = pinned();
  chores(db, 'Kitchen', 'Laundry');
  db.prepare("INSERT INTO tasks (id, title, created_at) VALUES ('t-paint', 'Paint the kitchen', 1)").run();
  const intent = (s) => resolveIntent(db, matchIntent(s), s, NOW);
  for (const s of ['I finished the kitchen', 'the kitchen is done', 'mark the kitchen as done', 'I finished the laundry and the kitchen']) assert.equal(intent(s), null, s);
  // Forms A and B are not the task forms: recorded.
  for (const s of ['I cleaned the kitchen', 'the kitchen is clean']) assert.equal(intent(s), 'upkeep_done', s);
  assert.equal(intent('I finished the laundry'), 'upkeep_done');
});

test('Phase 10: a chore said is recorded, dated when it was said, once a day; two fits are asked to be said whole', () => {
  const db = pinned();
  chores(db, 'Kitchen', 'Laundry', 'Kitchen floor big', 'Kitchen floor small');
  const deps = upkeepDeps(db);
  const one = said(db, 'I cleaned the kitchen', deps);
  assert.equal(one.spoken, 'Kitchen done. Next due on Friday.');
  assert.deepEqual([one.results[0].topic, one.results[0].action, one.results[0].items], ['upkeep_done', 'updated', []]);
  assert.equal(one.results[0].data.journal.summary, '‘Kitchen’ done');
  assert.deepEqual(one.results[0].data.done, ['u1']);
  assert.equal(db.prepare("SELECT last_done_at FROM upkeep_items WHERE id = 'u1'").get().last_done_at, NOW);
  const again = said(db, 'the kitchen is clean', deps);
  assert.deepEqual([again.spoken, again.results[0].action], ['Kitchen was already done today. Nothing was changed.', 'none']);
  const both = said(db, 'I cleaned the kitchen and did the laundry', deps);
  assert.equal(both.spoken, 'Laundry done. Next due on Friday. Kitchen was already done today.');
  const two = said(db, 'I mopped the kitchen floor', deps);
  assert.deepEqual([two.spoken, two.results[0].action], ['Two fit ‘kitchen floor’. Say its whole name. Nothing was changed.', 'none']);
  assert.equal(deps.calls.length, 3, 'nothing asked of the service for two fits');
  // Said on a device three hours ago: dated then; a time in the future is now.
  const db2 = pinned();
  chores(db2, 'Kitchen', 'Laundry');
  const deps2 = upkeepDeps(db2);
  said(db2, 'I cleaned the kitchen', { ...deps2, capturedAt: NOW - 3 * 3600 * 1000 });
  said(db2, 'I did the laundry', { ...deps2, capturedAt: NOW + 5000 });
  assert.deepEqual(db2.prepare('SELECT last_done_at FROM upkeep_items ORDER BY id').all().map((r) => r.last_done_at), [NOW - 3 * 3600 * 1000, NOW]);
});

test('Phase 10 (review H1): a chore replayed from the queue is answered truly', () => {
  const DAY_MS = 24 * 3600 * 1000;
  const db = pinned();
  db.prepare("INSERT INTO upkeep_items (id, name, every_days, max_days, minutes, created_at, updated_at) VALUES ('d', 'Dishes', 1, 2, 5, 1, 1)").run();
  db.prepare("INSERT INTO upkeep_items (id, name, every_days, max_days, minutes, last_done_at, created_at, updated_at) VALUES ('k', 'Kitchen', 3, 6, 10, ?, 1, 1)").run(at(-1, 10));
  const deps = upkeepDeps(db);
  // Dishes, every day, said done yesterday: due today, not tomorrow.
  assert.equal(said(db, 'the dishes are done', { ...deps, capturedAt: NOW - DAY_MS }).spoken, 'Dishes done. Due today.');
  // Kitchen, done yesterday at 10: a sentence said three days ago is left, and said to have been done since.
  const old = said(db, 'I cleaned the kitchen', { ...deps, capturedAt: NOW - 3 * DAY_MS });
  assert.deepEqual([old.spoken, old.results[0].action], ['Kitchen was done since then. Nothing was changed.', 'none']);
  // Said later the same day it was done: already done that day.
  assert.equal(said(db, 'I cleaned the kitchen', { ...deps, capturedAt: at(-1, 12) }).spoken, 'Kitchen was already done that day. Nothing was changed.');
  // A name said as many: "were".
  said(db, 'the dishes are done', deps);
  assert.equal(said(db, 'I did the dishes', deps).spoken, 'Dishes were already done today. Nothing was changed.');
});

test('Phase 10: "what needs doing at home" in each state of the list; it writes nothing', () => {
  const db = pinned();
  const ask = (s) => said(db, s, upkeepDeps(db));
  for (const s of ['what needs doing at home', 'what needs doing around the house', 'what should i clean', 'what should I clean today', 'what chores are due', 'what chores do I have today',
    "what's due at home", 'what is due at home', 'what needs cleaning']) assert.equal(matchIntent(s), 'upkeep_list', s);
  assert.equal(ask('what needs doing at home').spoken, 'Nothing is set up to keep up at home. Add it in Flow under Tasks, Home.');
  chores(db, 'Kitchen', 'Laundry');
  const due = ask('what needs doing at home');
  assert.equal(due.spoken, 'At home today: kitchen and laundry, about 20 minutes.');
  assert.deepEqual([due.results[0].topic, due.results[0].action, due.results[0].items], ['upkeep_list', 'found', []]);
  db.prepare('INSERT INTO upkeep_items (id, name, every_days, max_days, minutes, created_at, updated_at) VALUES (?, ?, 30, 45, 60, 1, 1)').run('u9', 'Deep clean');
  assert.equal(ask('what needs doing at home').spoken, 'At home today: kitchen and laundry, about 20 minutes. Past its longest gap: deep clean.');
  db.prepare('UPDATE upkeep_items SET last_done_at = ?').run(NOW);
  assert.equal(ask('what needs doing at home').spoken, 'Nothing at home needs doing today.');
});

// ---------- Phase 10 Task 7: tired, productive, something easy, a break ----------

test('Phase 10: each sentence of R-18-04 is recognised, and its near misses are thoughts', () => {
  const forms = {
    energy_low: ["I'm tired", "I'm so tired today", 'I am exhausted', 'I feel worn out', "I'm feeling really wiped out", "I'm low on energy", "I didn't sleep well", 'I did not sleep enough last night',
      'I slept badly', 'I slept badly last night', 'I have no energy today', 'I feel very tired'],
    energy_normal: ["I'm feeling productive", 'I am feeling better', 'I feel rested', 'I feel good', "I'm full of energy", "I'm rested", "I'm not tired anymore", 'I am not tired any more', 'back to normal'],
    easy_now: ['I want something easy', 'I want to do something light', "what's something small to do", 'give me something simple', 'anything easy', 'something easy to do', "what can I do that's easy", 'what is something easy'],
    time_off: ['I need a break', "I'm not ready", 'I am not ready to start', "I'm not ready yet", "I'm not ready to start yet"],
  };
  for (const [intent, sentences] of Object.entries(forms)) for (const s of sentences) assert.equal(matchIntent(s), intent, s);
  for (const s of ["I'm tired of this project", 'I need a break from the report', "I'm good", "I'm fine", 'The kids are tired', 'I am tired of waiting for the plumber to call back', "I'm not ready for the meeting"]) {
    assert.equal(matchIntent(s), null, s);
  }
  assert.equal(matchIntent("I'm awake"), 'day_start');
  // With a session running or paused, "I need a break" and "not ready" are the session's (review L4).
  const { db, task } = setup();
  const id = task('Report');
  db.prepare("INSERT INTO focus_sessions (id, task_id, state, open, started_at, planned_end, until, settled_at, created_at) VALUES ('s1', ?, 'running', 1, ?, ?, ?, ?, ?)").run(id, NOW - 60000, NOW + 3600000, NOW + 3600000, NOW, NOW);
  assert.equal(resolveIntent(db, 'time_off', 'I need a break', NOW), 'focus_pause');
  assert.equal(resolveIntent(db, 'time_off', "I'm not ready yet", NOW), 'focus_pause');
  assert.equal(resolveIntent(db, 'time_off', 'clear the next hour', NOW), 'time_off');
  db.prepare("UPDATE focus_sessions SET state = 'paused', paused_at = ?").run(NOW - 30000);
  assert.equal(resolveIntent(db, 'time_off', 'I need a break', NOW), 'focus_pause');
  assert.equal(runIntent(db, 'focus_pause', { now: NOW, text: "I'm not ready", focus: () => assert.fail('nothing is asked of the session') }).spoken, '‘Report’ is paused since 12:59 PM. Nothing was changed.');
  db.prepare('UPDATE focus_sessions SET open = 0').run();
  assert.equal(resolveIntent(db, 'time_off', 'I need a break', NOW), 'time_off');
});

/** A next action for the energy answers: one task, no alternatives. */
const NEXT = {
  next_action: { kind: 'task', task_id: 't1', title: 'Report', until: NOW + 3600000, reason: [{ term: 'easy_now' }, { term: 'fits_before', at: NOW + 3600000 }], alternatives: [] },
  status: 'confirmed', unknowns: [], freedom: {},
};
const energyDeps = (db, over = {}) => {
  let n = 0;
  const reads = [];
  return {
    now: NOW,
    energy: (now) => readEnergy(db, now),
    setEnergy: (now, level) => setEnergy(db, now, level, { actor: 'user' }, { makeId: () => `e${++n}` }),
    today: (now) => {
      reads.push(readEnergy(db, now).low);
      return NEXT;
    },
    reads,
    ...over,
  };
};

test('Phase 10: "I\'m tired" is said once; "I\'m feeling productive" ends it, or only says what to do', () => {
  const { db } = setup();
  const deps = energyDeps(db);
  const tired = runIntent(db, 'energy_low', { ...deps, text: "I'm tired" });
  assert.equal(tired.spoken, 'Taking it easy today. What has a date stays where it is. Start ‘Report’ now. It is easy, for a tired day. It fits before 2 PM.');
  assert.deepEqual([tired.results[0].topic, tired.results[0].action, tired.results[0].items.map((i) => i.id)], ['energy_low', 'updated', ['t1']]);
  assert.equal(tired.results[0].data.journal.summary, 'Taking it easy today');
  assert.deepEqual(deps.reads, [true], 'the next action is read after low is set');
  const again = runIntent(db, 'energy_low', { ...deps, now: NOW + 600000, text: "I didn't sleep well" });
  assert.equal(again.spoken, 'You said so at 1 PM. Nothing was changed. Start ‘Report’ now. It is easy, for a tired day. It fits before 2 PM.');
  assert.equal(again.results[0].action, 'none');
  const back = runIntent(db, 'energy_normal', { ...deps, text: "I'm feeling productive" });
  assert.match(back.spoken, /^Back to the plan\. Start ‘Report’ now\./);
  assert.deepEqual([back.results[0].topic, back.results[0].action, back.results[0].data.journal.summary], ['energy_normal', 'updated', 'Back to normal']);
  const ordinary = runIntent(db, 'energy_normal', { ...deps, text: "I'm feeling productive" });
  assert.match(ordinary.spoken, /^Start ‘Report’ now\./);
  assert.deepEqual([ordinary.results[0].action, ordinary.results[0].data.journal], ['none', null]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'action'").get().n, 2);
});

test('Phase 10: "I want something easy": at most two, with their minutes; at home in own time; nothing easy, and until when it is free', () => {
  const { db } = setup();
  const ask = (easy) => runIntent(db, 'easy_now', { now: NOW, text: 'I want something easy', easy: () => easy });
  const two = ask({ tasks: [{ id: 't1', title: 'Pay the invoice', minutes: 15 }, { id: 't2', title: 'Water the plants', minutes: 10 }], home: null, free_until: null });
  assert.equal(two.spoken, 'Easy now: ‘Pay the invoice’, 15 minutes, or ‘Water the plants’, 10 minutes.');
  assert.deepEqual([two.results[0].topic, two.results[0].action, two.results[0].items.map((i) => i.id)], ['easy_now', 'found', ['t1', 't2']]);
  const one = ask({ tasks: [{ id: 't1', title: 'Pay the invoice', minutes: 15 }], home: 'At home: trash and dishes, about 10 minutes.', free_until: null });
  assert.equal(one.spoken, 'Easy now: ‘Pay the invoice’, 15 minutes. At home: trash and dishes, about 10 minutes.');
  assert.equal(ask({ tasks: [], home: null, free_until: null }).spoken, 'Nothing easy is open right now.');
  assert.equal(ask({ tasks: [], home: null, free_until: Date.UTC(2030, 0, 8, 15) }).spoken, 'Nothing easy is open right now. Nothing is due before 3 PM.');
});

test('Phase 10: "I need a break" and "I\'m not ready" take the break\'s length from the profile', () => {
  const { db } = setup();
  const asked = [];
  const take = (now, query) => {
    asked.push(query);
    throw Object.assign(new Error('x'), { fields: { span: 'none' } });
  };
  runIntent(db, 'time_off', { now: NOW, text: 'I need a break', take });
  runIntent(db, 'time_off', { now: NOW, text: "I'm not ready yet", take });
  runIntent(db, 'time_off', { now: NOW, text: 'clear the next hour', take });
  assert.deepEqual(asked, [{ minutes: 45 }, { minutes: 45 }, { minutes: 60 }]);
});

// ---------- Phase 11, Task 8: the last seven days ----------

/**
 * Pinned before brief_week was added: each sentence's intent, with a task and a project titled
 * "Weekly review" in place (resolveIntent reads them). A sentence that names them keeps its meaning.
 */
const PINNED = [
  ['weekly review is done', 'task_done'], ['mark weekly review done', 'task_done'], ['start weekly review', null], ['start the weekly review', null],
  ['how did the week go for Sam', null], ["review the week's invoices", null], ['weekly review with the team on Friday', null], ['I need a weekly review', null],
  ['add weekly review on friday', null], ['how did today go', 'brief_evening'], ['how did my day go', 'brief_evening'], ['brief me', 'brief_morning'],
  ['evening review', 'brief_evening'], ['what does today look like', 'brief_morning'], ["what's next", 'whats_next'], ['anything I should know', 'nudges_read'],
];

test('Phase 11: every pinned sentence keeps its intent, with a task and a project titled "Weekly review"', () => {
  const { db, task } = setup();
  task('Weekly review');
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('pw', 'Weekly review', 1)").run();
  for (const [s, intent] of PINNED) assert.equal(resolveIntent(db, matchIntent(s), s, NOW), intent, s);
});

const WEEK_FORMS = ['how did this week go', 'how did the week go', 'how did my week go', 'how was my week', 'weekly review', 'the weekly review', 'my weekly review', 'Weekly review?',
  'review my week', 'review the week', 'review this week', 'the week in review', 'my week in review', 'Hey Flow, how did my week go?'];

test('Phase 11: each form of the week is recognised, a question that writes nothing; whatever is titled "Weekly review"', () => {
  const { db, task } = setup();
  for (const s of WEEK_FORMS) assert.equal(matchIntent(s), 'brief_week', s);
  task('Weekly review');
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('pw', 'Weekly review', 1)").run();
  for (const s of WEEK_FORMS) assert.equal(resolveIntent(db, matchIntent(s), s, NOW), 'brief_week', `${s}: Decision 19`);
});

test('review item 6: no form of the week is a task form, so trying the week before the task forms changes nothing (mutation 25 is equivalent)', () => {
  const { task } = setup();
  task('Weekly review');
  for (const s of WEEK_FORMS) assert.equal(taskSaid(normalizeUtterance(s)), null, s);
  assert.equal(taskSaid(normalizeUtterance('weekly review is done')).intent, 'task_done', 'a task form naming it is one');
});

test('Phase 11: the week is read through the service and said as it says it, with its lines and suggestion', () => {
  const { db } = setup();
  const asked = [];
  const suggestion = { term: 'overload', said: 'There is more to do than time to do it in.' };
  const briefing = (now, kind) => { asked.push([now, kind]); return { kind, status: 'confirmed', lines: [{ term: 'week_home', count: 2, said: 'At home: 2 things done.' }], suggestion, spoken: 'At home: 2 things done. There is more to do than time to do it in.' }; };
  const week = runIntent(db, 'brief_week', { now: NOW, briefing });
  assert.equal(week.spoken, 'At home: 2 things done. There is more to do than time to do it in.');
  assert.deepEqual(week.results[0], { type: 'answer', action: 'found', topic: 'brief_week', items: [], data: { kind: 'week', lines: [{ term: 'week_home', count: 2, said: 'At home: 2 things done.' }], suggestion, status: 'confirmed' } });
  assert.deepEqual(asked, [[NOW, 'week']]);
});

// ---------- Phase 12b: no new intent; where the owner is stays the owner's word ----------

test('Voice (12b): sentences about being home or out are what they were at 1e06939, with a task, a project and a chore named Home and Out; none writes a reading', () => {
  const db = pinned();
  for (const [id, title] of [['th', 'Home'], ['to', 'Out']]) db.prepare('INSERT INTO tasks (id, title, created_at) VALUES (?, ?, 1)').run(id, title);
  db.prepare("INSERT INTO projects (id, name, created_at, status) VALUES ('ph', 'Home', 1, 'active'), ('po', 'Out', 1, 'active')").run();
  chores(db, 'Home', 'Out');
  // Matched and resolved, as recorded at 1e06939 (intents.js unchanged since).
  const PINNED = {
    "I'm home": [null, null], "I'm at home": [null, null], "I'm back home": [null, null], 'I got home': ['wait_over', null],
    "I'm heading out": [null, null], "I'm going out": [null, null], "I'm leaving": [null, null], "I'm not home": [null, null],
  };
  for (const [sentence, [matched, resolved]] of Object.entries(PINNED)) {
    const m = matchIntent(sentence);
    assert.deepEqual([m, resolveIntent(db, m, sentence, NOW)], [matched, resolved], sentence);
  }
  assert.deepEqual(db.prepare('SELECT * FROM signals').all(), [], 'no reading');
});
