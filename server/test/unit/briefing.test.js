process.env.TZ = 'UTC'; // These examples are written on the UTC clock.
// Unit: the day in brief and in review, and "nothing more is owed today" (src/briefing.js), from
// facts written out by hand: a workday morning, a day off, an overloaded day, an evening with two
// things done and one moved, an evening with nothing done; when nothing more is owed and when not;
// and N31: these are answers, called from the routes and intents that ask and from nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { briefingOf, dayClearOf, dayClearWords, MAX_WORDS, q, TITLE_WORDS, TITLE_CHARS } from '../../src/briefing.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
/** Tuesday 8 January 2030, 08:00 UTC. */
const MORNING = Date.UTC(2030, 0, 8, 8);
const EVENING = Date.UTC(2030, 0, 8, 19);
const DAY_END = Date.UTC(2030, 0, 8, 23);
const words = (text) => text.split(/\s+/).length;

/** Facts as readBriefingFacts gives them, with nothing in them unless given. */
function facts(over = {}) {
  const today = { next_action: null, obligations: [], overload: null, freedom: { free: true, until: null, caution: [], open_minutes_today: 0 }, ...over.today };
  return {
    day: '2030-01-08', status: 'confirmed', unknowns: [], dayEnd: DAY_END, events: [], workHours: null, done: [], worked_minutes: 0, owedOpen: [],
    tomorrow: { first_commitment: null, first_owed: null }, attendedEndedToday: false, datedDoneToday: false, noted: [], ...over, today, freedom: today.freedom,
  };
}

test('a workday morning: the first commitment and when to leave, work hours, where to start, what is due, free time', () => {
  const brief = briefingOf('morning', facts({
    events: [{ id: 'e1', title: 'Dentist', start_ts: MORNING + 2 * H, end_ts: MORNING + 3 * H, leave_at: MORNING + 90 * MIN }, { id: 'e2', title: 'Standup', start_ts: MORNING + 5 * H, end_ts: MORNING + 5.25 * H, leave_at: MORNING + 5 * H }],
    workHours: { from: MORNING + H, to: MORNING + 9 * H },
    today: {
      next_action: { kind: 'task', task_id: 't1', title: 'Report' },
      obligations: [{ task_id: 't1', title: 'Report' }, { task_id: 't2', title: 'Expenses', deadline_ts: MORNING + 10 * H }],
      freedom: { free: false, until: null, caution: [], open_minutes_today: 120 },
    },
  }), MORNING);
  assert.equal(brief.spoken, '2 commitments: ‘Dentist’ at 10 AM, leave at 9:30 AM. Work from 9 AM to 5 PM. Start with ‘Report’; ‘Expenses’ is due at 6 PM. 2 hours of your own time today.');
  assert.deepEqual(brief.lines.map((l) => l.term), ['commitments', 'work_hours', 'top', 'free']);
  assert.ok(brief.lines.every((l) => l.said === undefined), 'the lines carry data, not words');
});

test('a day off: nothing planned, and nothing invented', () => {
  const brief = briefingOf('morning', facts(), MORNING);
  assert.equal(brief.spoken, 'Nothing is planned today.');
  assert.deepEqual(brief.lines, []);
});

test('an overloaded day: the date that no longer fits, the overload, the inbox, and that it is an estimate; under 60 words', () => {
  const brief = briefingOf('morning', facts({
    status: 'estimated', unknowns: [{ type: 'inbox_open', count: 2 }],
    events: [{ id: 'e1', title: 'Quarterly planning with the whole regional sales team', start_ts: MORNING + H, end_ts: MORNING + 4 * H, leave_at: MORNING + H }],
    workHours: { from: MORNING + H, to: MORNING + 9 * H },
    today: {
      next_action: { kind: 'task', task_id: 't1', title: 'Board deck for the annual general meeting' },
      obligations: [{ task_id: 't2', title: 'Tax return for the household and the business', deadline_ts: MORNING + 8 * H }],
      overload: { work: {} },
      freedom: { free: false, until: null, caution: [{ task_id: 't2', title: 'Tax return for the household and the business' }], open_minutes_today: 0 },
    },
  }), MORNING);
  assert.ok(words(brief.spoken) < MAX_WORDS, `${words(brief.spoken)} words`);
  assert.deepEqual(brief.lines.map((l) => l.term).slice(0, 3), ['commitments', 'work_hours', 'top']);
  assert.ok(brief.lines.length < 7, 'a line that does not fit is left out');
  const all = briefingOf('morning', facts({ status: 'estimated', unknowns: [{ type: 'inbox_open', count: 1 }], today: { overload: {}, freedom: { free: false, until: null, caution: [{ task_id: 't2', title: 'Tax' }], open_minutes_today: 0 } } }), MORNING);
  assert.equal(all.spoken, '‘Tax’ no longer fits before its date. There is more to do than time to do it in. One thing in the inbox to sort. This is an estimate: some of what you told Flow is not sorted yet.');
});

test('an evening with two things done and one moved: what was done, where the plan holds what is left, tomorrow; it asks for what is on your mind', () => {
  const review = briefingOf('evening', facts({
    done: [{ id: 't1', title: 'Report', completed_at: EVENING - 3 * H }, { id: 't2', title: 'Invoice', completed_at: EVENING - H }],
    worked_minutes: 150,
    owedOpen: [{ task_id: 't3', title: 'Expenses', planned_at: EVENING + 15 * H }],
    tomorrow: { first_commitment: { id: 'e9', title: 'Standup', start_ts: EVENING + 14 * H }, first_owed: null },
  }), EVENING);
  assert.equal(review.spoken, 'Done today: ‘Report’ and ‘Invoice’. 150 minutes in focus. ‘Expenses’ is planned for tomorrow at 10 AM. Next: ‘Standup’ tomorrow at 9 AM. Anything on your mind? Say it and I\'ll keep it.');
  assert.deepEqual(review.lines.map((l) => l.term), ['done', 'planned_next', 'tomorrow']);
});

test('an evening with nothing done: no done line at all, straight to what is owed and to tomorrow', () => {
  const review = briefingOf('evening', facts({
    owedOpen: [{ task_id: 't3', title: 'Expenses', planned_at: null }],
    tomorrow: { first_commitment: null, first_owed: { task_id: 't4', title: 'Visa form', deadline_ts: EVENING + 17 * H } },
  }), EVENING);
  assert.equal(review.spoken, '‘Expenses’ is open. Next: ‘Visa form’ due tomorrow at 12 PM. Anything on your mind? Say it and I\'ll keep it.');
  assert.ok(!review.lines.some((l) => l.term === 'done'));
});

test('nothing more is owed: only when the rest of the day is free, nothing is cautioned, the answer is not an estimate, and something was owed today', () => {
  const owed = { attendedEndedToday: true };
  assert.deepEqual(dayClearOf(facts(owed), { dayEnd: DAY_END }), { reason: [{ term: 'day_clear' }] });
  assert.equal(dayClearOf(facts(), { dayEnd: DAY_END }), null, 'a day with nothing owed says nothing');
  assert.deepEqual(dayClearOf(facts({ datedDoneToday: true }), { dayEnd: DAY_END }), { reason: [{ term: 'day_clear' }] });
  assert.equal(dayClearOf(facts({ ...owed, today: { freedom: { free: true, until: DAY_END - H, caution: [], open_minutes_today: 0 } } }), { dayEnd: DAY_END }), null, 'something before the day ends');
  assert.deepEqual(dayClearOf(facts({ ...owed, today: { freedom: { free: true, until: DAY_END, caution: [], open_minutes_today: 0 } } }), { dayEnd: DAY_END }), { reason: [{ term: 'day_clear' }] });
  assert.equal(dayClearOf(facts({ ...owed, today: { freedom: { free: false, until: null, caution: [], open_minutes_today: 0 } } }), { dayEnd: DAY_END }), null, 'not free');
  assert.equal(dayClearOf(facts({ ...owed, today: { freedom: { free: true, until: null, caution: [{ task_id: 't' }], open_minutes_today: 0 } } }), { dayEnd: DAY_END }), null, 'cautioned');
  assert.equal(dayClearOf(facts({ ...owed, status: 'estimated', unknowns: [{ type: 'captures_pending', count: 1 }] }), { dayEnd: DAY_END }), null, 'an unsorted thought: not yet');
  // An item open in the inbox is said, not a reason to stay silent.
  const inbox = facts({ ...owed, status: 'estimated', unknowns: [{ type: 'inbox_open', count: 2 }] });
  assert.equal(dayClearWords(inbox, { dayEnd: DAY_END, now: EVENING }), 'The rest of today is yours. 2 things in the inbox are not sorted.');
  assert.equal(dayClearWords(facts(), { dayEnd: DAY_END, now: EVENING }), null);
  const review = briefingOf('evening', facts(owed), EVENING);
  assert.equal(review.spoken, 'The rest of today is yours. Anything on your mind? Say it and I\'ll keep it.');
});

test('N31 answers, never alerts: briefingOf and dayClearOf are called by the readers the routes and intents use, and by nothing else; never by the tick', () => {
  const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src');
  const files = fs.readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.js') && f !== 'briefing.js');
  const callers = (name) => files.flatMap((f) => fs.readFileSync(path.join(src, f), 'utf8').split('\n')
    .filter((line) => new RegExp(`\\b${name}\\(`).test(line) && !/^\s*(?:\*|\/\/)/.test(line) && !new RegExp(`function ${name}\\(`).test(line)).map(() => f));
  assert.deepEqual([...new Set(callers('briefingOf'))], ['today.js']);
  assert.deepEqual([...new Set(callers('dayClearWords'))], ['today.js']);
  assert.deepEqual([...new Set(callers('dayClearOf'))], []);
  assert.deepEqual([...new Set(callers('readBriefing'))].sort(), ['routes/capture.js', 'routes/today.js']);
  assert.deepEqual([...new Set(callers('readDayClear'))], ['routes/capture.js']);
  const index = fs.readFileSync(path.join(src, 'index.js'), 'utf8');
  assert.ok(!/briefing|readDayClear|dayClear/i.test(index), 'the tick, and the server around it, never brief');
});

test('review L7: no work hours once work has ended; a long title shortened, never dropped; the caution always said; the question once a day', () => {
  const hours = { workHours: { from: MORNING + H, to: MORNING + 9 * H } };
  assert.ok(briefingOf('morning', facts(hours), MORNING).spoken.includes('Work from 9 AM to 5 PM.'));
  assert.ok(!briefingOf('morning', facts(hours), MORNING + 9 * H).spoken.includes('Work from'), 'not at 5 PM');
  assert.ok(!briefingOf('morning', facts(hours), MORNING + 11 * H).lines.some((l) => l.term === 'work_hours'), 'not at 7 PM');
  // Titles: at most six words and forty characters, with an ellipsis when cut.
  assert.equal(q('Dentist'), '‘Dentist’');
  assert.equal(q('one two three four five six seven'), '‘one two three four five six…’');
  assert.equal(q('x'.repeat(60)), `‘${'x'.repeat(TITLE_CHARS - 1)}…’`);
  assert.equal(q('  spaced   out  '), '‘spaced out’');
  assert.equal(q(null), '‘’');
  assert.equal(TITLE_WORDS, 6);
  const long = 'Quarterly planning with the whole regional sales team and every partner agency in the region for the coming year';
  const full = briefingOf('morning', facts({
    status: 'estimated', unknowns: [{ type: 'inbox_open', count: 2 }],
    events: [{ id: 'e1', title: long, start_ts: MORNING + H, end_ts: MORNING + 4 * H, leave_at: MORNING + H }],
    ...hours,
    today: {
      next_action: { kind: 'task', task_id: 't1', title: long },
      obligations: [{ task_id: 't2', title: long, deadline_ts: MORNING + 8 * H }],
      overload: { work: {} },
      freedom: { free: false, until: null, caution: [{ task_id: 't2', title: long }], open_minutes_today: 90 },
    },
  }), MORNING);
  assert.ok(words(full.spoken) < MAX_WORDS, `${words(full.spoken)} words`);
  assert.ok(full.lines.some((l) => l.term === 'commitments'), 'the long title is shortened, its line said');
  assert.ok(full.spoken.includes('‘Quarterly planning with the whole…’ at 9 AM'), full.spoken);
  assert.ok(full.lines.some((l) => l.term === 'caution'), 'the caution survives');
  assert.ok(full.spoken.includes('no longer fits before its date.'));
  // The caution survives even when every line before it would fill the brief.
  const crowded = briefingOf('morning', facts({
    events: Array.from({ length: 3 }, (_, i) => ({ id: `e${i}`, title: 'a b c d e f', start_ts: MORNING + H, end_ts: MORNING + 2 * H, leave_at: MORNING })),
    ...hours,
    today: {
      next_action: { kind: 'task', task_id: 't1', title: 'a b c d e f' }, obligations: [{ task_id: 't2', title: 'a b c d e f', deadline_ts: MORNING + 8 * H }],
      overload: {}, freedom: { free: false, until: null, caution: [{ task_id: 't2', title: 'g h i j k l' }], open_minutes_today: 90 },
    },
    status: 'estimated', unknowns: [{ type: 'inbox_open', count: 5 }],
  }), MORNING);
  assert.ok(crowded.lines.some((l) => l.term === 'caution'));
  assert.ok(words(crowded.spoken) < MAX_WORDS);
  // The closing question: once a day.
  const owed = facts({ attendedEndedToday: true });
  const first = briefingOf('evening', owed, EVENING);
  assert.deepEqual([first.asks, first.spoken.endsWith('Say it and I\'ll keep it.')], [true, true]);
  const again = briefingOf('evening', { ...owed, asked: true }, EVENING);
  assert.deepEqual([again.asks, again.spoken], [false, 'The rest of today is yours.']);
  assert.equal(briefingOf('morning', facts(), MORNING).asks, false);
});

test('8a: the review names up to two projects noted today, after the done line, and none when there were none', () => {
  const done = [{ id: 't1', title: 'Report', completed_at: EVENING - 3 * H }];
  const none = briefingOf('evening', facts({ done }), EVENING);
  assert.ok(!none.lines.some((l) => l.term === 'notes'));
  const two = briefingOf('evening', facts({ done, noted: ['Docker', 'Garden'] }), EVENING);
  assert.equal(two.spoken, 'Done today: ‘Report’. Notes left for ‘Docker’ and ‘Garden’. Anything on your mind? Say it and I\'ll keep it.');
  assert.deepEqual(two.lines.map((l) => l.term), ['done', 'notes']);
  assert.deepEqual(two.lines[1], { term: 'notes', projects: ['Docker', 'Garden'] });
  const three = briefingOf('evening', facts({ noted: ['Docker', 'Garden', 'Tax'] }), EVENING);
  assert.equal(three.spoken, 'Notes left for ‘Docker’ and ‘Garden’ and 1 more. Anything on your mind? Say it and I\'ll keep it.');
  assert.deepEqual(three.lines[0].projects, ['Docker', 'Garden']);
});

test('8a: under 60 words with the notes line, which is dropped first when words run out (N13)', () => {
  const long = (n) => Array.from({ length: 6 }, (_, i) => `Word${n}x${i}`).join(' ');
  const review = briefingOf('evening', facts({
    done: [{ id: 't1', title: long(1), completed_at: EVENING - 3 * H }, { id: 't2', title: long(2), completed_at: EVENING - H }, { id: 't3', title: long(3), completed_at: EVENING - H }],
    worked_minutes: 150,
    owedOpen: [{ task_id: 't4', title: long(4), planned_at: EVENING + 15 * H }, { task_id: 't5', title: long(5), planned_at: null }],
    tomorrow: { first_commitment: { id: 'e9', title: long(6), start_ts: EVENING + 14 * H }, first_owed: null },
    noted: [long(7), long(8)],
  }), EVENING);
  assert.ok(words(review.spoken) < MAX_WORDS, review.spoken);
  assert.ok(!review.lines.some((l) => l.term === 'notes'), 'the notes line gave way');
  assert.ok(review.lines.some((l) => l.term === 'tomorrow'), 'what comes after it was kept');
});

// ---------- Phase 10: at home ----------

const home = (session, past = [], doneToday = []) => ({ budget_minutes: 25, done_minutes: 0, session, session_minutes: session.reduce((s, x) => s + x.minutes, 0), past, more_due: 0, done_today: doneToday });
const chore = (id, name, minutes) => ({ id, name, minutes });

test('Phase 10: with nothing kept up at home, every brief is what it was', () => {
  const busy = {
    events: [{ id: 'e1', title: 'Dentist', start_ts: MORNING + 2 * H, end_ts: MORNING + 3 * H, leave_at: MORNING + 90 * MIN }],
    workHours: { from: MORNING + H, to: MORNING + 9 * H },
    done: [{ id: 't1', title: 'Report' }],
  };
  for (const kind of ['morning', 'evening']) {
    for (const f of [facts(), facts(busy)]) {
      assert.deepEqual(briefingOf(kind, { ...f, upkeep: null }, MORNING), briefingOf(kind, f, MORNING));
      assert.deepEqual(briefingOf(kind, { ...f, upkeep: home([]) }, MORNING), briefingOf(kind, f, MORNING), 'nothing due: nothing said');
    }
  }
});

test('Phase 10: a morning with two due is one line, the last to be kept, under 60 words; something past its gap is said when there is room', () => {
  const upkeep = home([chore('u1', 'Trash', 5), chore('u2', 'Dishes', 5), chore('u3', 'Kitchen', 10)], [chore('u4', 'Deep clean', 60)]);
  const brief = briefingOf('morning', facts({ workHours: { from: MORNING + H, to: MORNING + 9 * H }, upkeep }), MORNING);
  assert.equal(brief.spoken, 'Work from 9 AM to 5 PM. At home: trash, dishes and 1 more, about 20 minutes. Deep clean is past its longest gap.');
  assert.deepEqual(brief.lines.slice(1), [
    { term: 'upkeep', items: [{ id: 'u1', name: 'Trash' }, { id: 'u2', name: 'Dishes' }, { id: 'u3', name: 'Kitchen' }], minutes: 20, past: [{ id: 'u4', name: 'Deep clean' }] },
    { term: 'upkeep_past', items: [{ id: 'u4', name: 'Deep clean' }] },
  ]);
  // Long lines before it: the home lines give way first, the past one before the session's.
  const long = 'Quarterly planning with the whole regional sales team';
  const full = briefingOf('morning', facts({
    events: [{ id: 'e1', title: long, start_ts: MORNING + H, end_ts: MORNING + 4 * H, leave_at: MORNING + H }],
    workHours: { from: MORNING + H, to: MORNING + 9 * H },
    unknowns: [{ type: 'inbox_open', count: 2 }], status: 'estimated',
    today: { next_action: { kind: 'task', task_id: 't1', title: 'Board deck for the annual general meeting' }, obligations: [{ task_id: 't2', title: 'Tax return for the household', deadline_ts: MORNING + 8 * H }], freedom: { free: false, until: null, caution: [], open_minutes_today: 200 } },
    upkeep,
  }), MORNING);
  assert.ok(words(full.spoken) < MAX_WORDS, full.spoken);
  const terms = full.lines.map((l) => l.term);
  assert.ok(!terms.includes('upkeep_past') || terms.includes('upkeep'), terms.join());
  assert.deepEqual(terms.filter((t) => !t.startsWith('upkeep')), briefingOf('morning', facts({
    events: [{ id: 'e1', title: long, start_ts: MORNING + H, end_ts: MORNING + 4 * H, leave_at: MORNING + H }],
    workHours: { from: MORNING + H, to: MORNING + 9 * H },
    unknowns: [{ type: 'inbox_open', count: 2 }], status: 'estimated',
    today: { next_action: { kind: 'task', task_id: 't1', title: 'Board deck for the annual general meeting' }, obligations: [{ task_id: 't2', title: 'Tax return for the household', deadline_ts: MORNING + 8 * H }], freedom: { free: false, until: null, caution: [], open_minutes_today: 200 } },
  }), MORNING).lines.map((l) => l.term), 'every other line is kept as it was');
});

test('Phase 10: an evening names what was done at home and never what was not', () => {
  const upkeep = home([chore('u1', 'Trash', 5)], [chore('u4', 'Deep clean', 60)], [chore('u2', 'Kitchen', 10), chore('u3', 'Laundry', 20)]);
  const review = briefingOf('evening', facts({ done: [{ id: 't1', title: 'Report' }], upkeep, asked: true }), EVENING);
  assert.equal(review.spoken, 'Done today: ‘Report’. At home: kitchen and laundry done.');
  assert.deepEqual(review.lines.map((l) => l.term), ['done', 'upkeep_done']);
  assert.deepEqual(review.lines[1], { term: 'upkeep_done', items: [{ id: 'u2', name: 'Kitchen' }, { id: 'u3', name: 'Laundry' }] });
  const none = briefingOf('evening', facts({ upkeep: home([chore('u1', 'Trash', 5)], [chore('u4', 'Deep clean', 60)]), asked: true }), EVENING);
  assert.doesNotMatch(none.spoken, /home|trash|deep clean/i);
});

// ---------- Phase 11: the morning after Flow learned ----------

const rise = { scope: 'project', key: 'p1', name: 'Flow app', from: 0, to: 50 };

test('Phase 11: with nothing learned today, every brief is what it was', () => {
  const busy = { events: [{ id: 'e1', title: 'Dentist', start_ts: MORNING + 2 * H, end_ts: MORNING + 3 * H, leave_at: MORNING + 90 * MIN }], workHours: { from: MORNING + H, to: MORNING + 9 * H }, done: [{ id: 't1', title: 'Report' }] };
  for (const kind of ['morning', 'evening']) {
    for (const f of [facts(), facts(busy)]) assert.deepEqual(briefingOf(kind, { ...f, learned: [] }, MORNING), briefingOf(kind, f, MORNING));
  }
  assert.equal(briefingOf('evening', facts({ ...busy, learned: [rise] }), EVENING).lines.some((l) => l.term === 'learned'), false, 'the morning only');
});

test('Phase 11: the morning after a rise: one line, the last to be kept', () => {
  const brief = briefingOf('morning', facts({ workHours: { from: MORNING + H, to: MORNING + 9 * H }, learned: [rise] }), MORNING);
  assert.equal(brief.spoken, 'Work from 9 AM to 5 PM. From today Flow allows more time before a date for ‘Flow app’.');
  assert.deepEqual(brief.lines.at(-1), { term: 'learned', changes: [rise] });
  const two = briefingOf('morning', facts({ learned: [{ ...rise, from: 75, to: 50 }, { scope: 'context', key: 'admin', name: 'admin work', from: 0, to: 25 }] }), MORNING);
  assert.equal(two.spoken, 'From today Flow allows less extra time before a date for ‘Flow app’. And 1 more.');
  // Long lines before it: it gives way first.
  const long = 'Quarterly planning with the whole regional sales team';
  const full = briefingOf('morning', facts({
    events: [{ id: 'e1', title: long, start_ts: MORNING + H, end_ts: MORNING + 4 * H, leave_at: MORNING + H }], workHours: { from: MORNING + H, to: MORNING + 9 * H },
    unknowns: [{ type: 'inbox_open', count: 2 }], status: 'estimated', learned: [rise],
    today: { next_action: { kind: 'task', task_id: 't1', title: 'Board deck for the annual general meeting' }, obligations: [{ task_id: 't2', title: 'Tax return for the household', deadline_ts: MORNING + 8 * H }], freedom: { free: false, until: null, caution: [], open_minutes_today: 200 } },
  }), MORNING);
  assert.ok(words(full.spoken) < MAX_WORDS, full.spoken);
  assert.ok(!full.lines.some((l) => l.term === 'learned'), 'given way');
});
