// Unit: the sentences of Phase 9's question (src/said-words.js; Task 4): which one, many, never mind,
// gone. AS15 over generated option titles: no word of the list outside a quoted title, no exclamation
// mark, under 60 words with three options.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { whichWords, optionDetails, manyWords, CANCELLED, GONE, UNCHANGED, GO_BACK, TITLE_WORDS, dayOf, DAY_SAID, NO_SUBJECT, EVENT_SUBJECT, pastDateWords, deferWords, fileWords, doneWords, deferSummary, fileSummary, workedWords, WORKED_NAMED } from '../../src/said-words.js';
import { NEVER } from '../../src/nudge-words.js';
import { seeded } from '../support/plan-corpus.js';

test('review M3: options of one title are told apart by a detail: the project, then the date, then the day added, then the order made', () => {
  const D = Date.UTC(2030, 0, 7, 12);
  const DAY = 24 * 60 * 60 * 1000;
  const task = (title, more = {}) => ({ title, project: null, due: null, added: D, ...more });
  assert.deepEqual(optionDetails([task('A'), task('B')]), [null, null], 'titles that differ need none');
  assert.deepEqual(optionDetails([task('Book flights', { project: 'Garden' }), task('Book flights')]), ['in ‘Garden’', 'with no project']);
  assert.deepEqual(optionDetails([task('Book flights', { due: D + DAY }), task('Book flights', { due: D + 3 * DAY })]), ['due Tuesday 8 January', 'due Thursday 10 January']);
  assert.deepEqual(optionDetails([task('Book flights'), task('Book flights', { added: D + DAY })]), ['added Monday 7 January', 'added Tuesday 8 January']);
  assert.deepEqual(optionDetails([task('Book flights'), task('book flights'), task('Other')]), ['made first', 'made second', null], 'the same as words');
  assert.deepEqual(optionDetails([{ title: 'Kitchen', status: 'active', added: D }, { title: 'Kitchen', status: 'paused', added: D }]), ['active', 'paused']);
  assert.deepEqual(optionDetails([{ title: 'Kitchen', status: 'idea', added: D }, { title: 'Kitchen', status: 'idea', added: D }]), ['made first', 'made second']);
  assert.equal(whichWords([{ title: 'Book flights', detail: 'in ‘Garden’' }, { title: 'Book flights', detail: 'with no project' }]),
    'Which one: ‘Book flights’ (in ‘Garden’) or ‘Book flights’ (with no project)? Say ‘the first one’ or ‘the second one’.');
});

test('the question names each, in order, and says how to answer', () => {
  assert.equal(whichWords(['Report draft', 'Report review']), 'Which one: ‘Report draft’ or ‘Report review’? Say ‘the first one’ or ‘the second one’.');
  assert.equal(whichWords(['A', 'B', 'C']), 'Which one: ‘A’, ‘B’ or ‘C’? Say ‘the first one’, ‘the second one’ or ‘the third one’.');
  assert.equal(whichWords(['one two three four five six seven eight nine ten eleven', 'B']), 'Which one: ‘one two three four five six seven eight nine ten…’ or ‘B’? Say ‘the first one’ or ‘the second one’.');
  assert.equal(TITLE_WORDS, 10);
  assert.equal(manyWords(4), '4 tasks are called that. Say its whole title.');
  assert.equal(manyWords(5, 'project'), '5 projects are called that. Say its whole name.');
  assert.equal(CANCELLED, 'OK. Nothing was changed.');
  assert.equal(GONE, 'That one is no longer open. Nothing was changed.');
  assert.equal(UNCHANGED, 'Nothing was changed.');
  assert.equal(GO_BACK, 'Say ‘undo that’ to go back.');
});

test('AS15: over 300 generated option titles, no word of the list outside a title, no exclamation mark, under 60 words', () => {
  const never = new RegExp(`\\b(?:${NEVER.join('|')})\\b`, 'i');
  const outside = (text) => text.replace(/‘[^’]*’/g, '‘’');
  const titles = ['Report', 'x'.repeat(200), 'a b c d e f g h i j k l m n o p q r s t u v w x y z', NEVER.join(' '), 'Wow!', ''];
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(9100 + seed);
    const n = 2 + Math.floor(rnd() * 2);
    // Review M3: the same title twice is told apart, by a project of any name among them.
    const pick = () => titles[Math.floor(rnd() * titles.length)];
    const options = Array.from({ length: n }, () => ({ title: rnd() < 0.5 ? 'Report' : pick(), project: rnd() < 0.5 ? pick() : null, due: null, added: 0 }));
    const details = optionDetails(options);
    const said = whichWords(options.map((o, i) => ({ title: o.title, detail: details[i] })));
    for (const s of [said, manyWords(4 + Math.floor(rnd() * 50)), manyWords(4, 'project'), CANCELLED, GONE]) {
      assert.ok(s.split(/\s+/).length < 60, `seed ${seed}: ${s}`);
      assert.ok(!never.test(outside(s)) && !outside(s).includes('!'), `seed ${seed}: ${s}`);
    }
  }
});

test('a day said: tomorrow, a weekday is the next such day, next week, in 3 days; today clears; in 400 days is none', () => {
  process.env.TZ = 'UTC';
  const MONDAY = Date.UTC(2030, 0, 7, 15);
  const day = (d) => Date.UTC(2030, 0, d);
  assert.deepEqual(dayOf('tomorrow', MONDAY), { ts: day(8) });
  assert.deepEqual(dayOf('friday', MONDAY), { ts: day(11) });
  assert.deepEqual(dayOf('on monday', MONDAY), { ts: day(14) }, 'never today');
  assert.deepEqual(dayOf('next week', MONDAY), { ts: day(14) });
  assert.deepEqual(dayOf('in 3 days', MONDAY), { ts: day(10) });
  assert.deepEqual(dayOf('in one day', MONDAY), { ts: day(8) });
  assert.deepEqual(dayOf('in 366 days', MONDAY), { ts: Date.UTC(2031, 0, 8) });
  assert.deepEqual(dayOf('today', MONDAY), { ts: null });
  assert.equal(dayOf('in 400 days', MONDAY), null);
  assert.equal(dayOf('in 0 days', MONDAY), null);
  assert.ok(new RegExp(`^(?:${DAY_SAID})$`).test('in twelve days'));
});

test('the words of "that" and the three changes', () => {
  process.env.TZ = 'UTC';
  const NOW = Date.UTC(2030, 0, 7, 15);
  const task = (fields) => ({ title: 'Report', earliest_start_ts: null, ...fields });
  assert.equal(NO_SUBJECT, 'I do not know what ‘that’ is. Nothing was changed.');
  assert.equal(EVENT_SUBJECT, 'That is an event. By voice I change tasks, not events. Nothing was changed.');
  assert.equal(pastDateWords('Report', Date.UTC(2030, 0, 10, 12), NOW), '‘Report’ is due Thursday. I have not moved it past that.');
  assert.equal(pastDateWords('Report', Date.UTC(2030, 0, 7, 18), NOW), '‘Report’ is due today. I have not moved it past that.');
  assert.equal(deferWords(task({ earliest_start_ts: Date.UTC(2030, 0, 8) }), NOW, null), '‘Report’ will not be planned before tomorrow. Say ‘undo that’ to go back.');
  assert.equal(deferWords(task({ earliest_start_ts: Date.UTC(2030, 0, 21) }), NOW, 'hard_deadline_miss'), '‘Report’ will not be planned before Monday 21 January. It does not fit before its date. Say ‘undo that’ to go back.');
  assert.equal(deferWords(task(), NOW, 'no_room_in_horizon'), '‘Report’ may start any day. No free time is left for it in the plan. Say ‘undo that’ to go back.');
  assert.equal(deferWords(task(), NOW, 'locked_conflict'), '‘Report’ may start any day. Say ‘undo that’ to go back.');
  assert.equal(fileWords(task(), 'Flow', ''), '‘Report’ is now in ‘Flow’. Say ‘undo that’ to go back.');
  assert.equal(doneWords(task()), 'Marked ‘Report’ done. Say ‘undo that’ to go back.');
  assert.equal(deferSummary('Report', Date.UTC(2030, 0, 18)), '‘Report’ not before Friday 18 January');
  assert.equal(deferSummary('Report', null), '‘Report’ may start any day');
  assert.equal(fileSummary('Report', 'Flow'), '‘Report’ filed under ‘Flow’');
  const never = new RegExp(`\\b(?:${NEVER.join('|')})\\b`, 'i');
  for (const s of [NO_SUBJECT, EVENT_SUBJECT, pastDateWords('x', NOW, NOW), deferWords(task(), NOW, 'hard_deadline_miss'), fileWords(task(), 'x', ''), doneWords(task())]) {
    assert.ok(!never.test(s.replace(/‘[^’]*’/g, '‘’')) && !s.includes('!'), s);
  }
});

test('what was worked on: each shape; at most three named in each part; no word of the list, no exclamation mark, under 60 words', () => {
  const w = (title, minutes) => ({ title, minutes });
  assert.equal(workedWords({ day: 'yesterday', worked: [], finished: [] }), 'Nothing was recorded for yesterday.');
  assert.equal(workedWords({ day: 'today', worked: [w('A', 60)], finished: [] }), 'Today you worked on ‘A’ for an hour.');
  assert.equal(workedWords({ day: 'today', worked: [], finished: ['C', 'D'] }), 'Today you finished ‘C’ and ‘D’.');
  assert.equal(workedWords({ day: 'yesterday', worked: [w('A', 120), w('B', 30)], finished: ['C'] }), 'Yesterday you worked on ‘A’ for 2 hours and ‘B’ for 30 minutes, and finished ‘C’.');
  assert.equal(workedWords({ day: 'today', worked: [], finished: ['A', 'B', 'C', 'D', 'E'] }), 'Today you finished ‘A’, ‘B’, ‘C’ and 2 more.');
  assert.equal(WORKED_NAMED, 3);
  const never = new RegExp(`\\b(?:${NEVER.join('|')})\\b`, 'i');
  const rnd = seeded(91);
  for (let i = 0; i < 200; i++) {
    const many = (n) => Array.from({ length: n }, (_, k) => `Task ${k} ${'word '.repeat(Math.floor(rnd() * 3))}`.trim());
    const said = workedWords({ day: rnd() < 0.5 ? 'today' : 'yesterday', worked: many(Math.floor(rnd() * 6)).map((t) => w(t, 15 * (1 + Math.floor(rnd() * 12)))), finished: many(Math.floor(rnd() * 6)) });
    assert.doesNotMatch(said, never, said);
    assert.doesNotMatch(said, /!/, said);
    assert.ok(said.split(/\s+/).length < 60, said);
  }
});
