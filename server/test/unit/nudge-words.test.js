process.env.TZ = 'UTC';
// Unit: what a nudge says (src/nudge-words.js), from its kind, its reason and its subject's title.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nudgeWords, saidBack, quietWords, becauseWords, quote, NEVER, LIMITS, NO_LONGER, movedWords } from '../../src/nudge-words.js';
import { KINDS } from '../../src/nudges.js';
import { dayWords } from '../../src/words.js';

/** Monday 7 January 2030 is day 0; times in UTC. */
const at = (day, h, m = 0) => Date.UTC(2030, 0, 7 + day, h, m);
const NOW = at(0, 14, 15);
const FRIDAY = { term: 'deadline', deadline_ts: at(4, 12), deadline_kind: 'hard' };
const task = (id) => ({ type: 'task', id });
const TITLES = { e: 'Dentist', gym: 'Gym', r: 'Report', shelf: 'Shelf' };
const say = (kind, reason, fields = {}) => {
  const { title, body, detail } = nudgeWords(kind, reason, { now: NOW, titles: TITLES, ...fields });
  return [title, body, detail];
};

test('each row of the table of words', () => {
  assert.deepEqual(say('leave', [{ term: 'leave_by', at: at(0, 14, 20), start_ts: at(0, 15) }], { subject: { type: 'event', id: 'e' } }),
    ['Time to leave', 'Leave by 2:20 PM for your 3 PM appointment.', '‘Dentist’ at 3 PM. Leave by 2:20 PM.']);
  assert.deepEqual(say('leave', [{ term: 'starts', start_ts: at(0, 14, 20), end_ts: at(0, 15) }], { subject: { type: 'event', id: 'e' } }),
    ['Starting soon', 'Your appointment starts at 2:20 PM.', '‘Dentist’ at 2:20 PM.']);
  assert.deepEqual(say('leave', [{ term: 'pinned' }, { term: 'starts', start_ts: at(0, 18), end_ts: at(0, 19) }], { subject: task('gym') }),
    ['Up next', 'Your pinned block starts at 6 PM.', '‘Gym’ at 6 PM, as you pinned it.']);
  assert.deepEqual(say('leave', [{ term: 'pinned' }, { term: 'leave_by', at: at(0, 17, 30), start_ts: at(0, 18) }], { subject: task('gym') }),
    ['Time to leave', 'Leave by 5:30 PM for your pinned block at 6 PM.', '‘Gym’ at 6 PM, as you pinned it. Leave by 5:30 PM.']);
  assert.deepEqual(say('up_next', [{ term: 'planned_next', start_ts: at(0, 14), end_ts: at(0, 16) }, { ...FRIDAY, deadline_kind: 'soft' }], { subject: task('r') }),
    ['Up next', 'Your next block starts at 2 PM.', '‘Report’ 2 PM to 4 PM. Due Friday 12 PM.']);
  assert.deepEqual(say('up_next', [{ term: 'planned_next', start_ts: at(0, 19), end_ts: at(0, 20) }], { subject: task('shelf') }),
    ['Up next', 'Your next block starts at 7 PM.', '‘Shelf’ 7 PM to 8 PM.']);
  assert.deepEqual(say('start', [{ term: 'past_recommended_start', at: NOW }, FRIDAY], { subject: task('r') }),
    ['A good time to start', 'Something with a date is best started now.', '‘Report’ is due Friday 12 PM.']);
  assert.deepEqual(say('last_call', [{ term: 'latest_start', at: at(0, 15, 40) }, FRIDAY], { subject: task('r') }),
    ['The last moment to start', 'Starting by 3:40 PM keeps a fixed date. After that it does not fit.', 'Starting ‘Report’ by 3:40 PM keeps Friday 12 PM. After that it does not fit.']);
  assert.deepEqual(say('at_risk', [{ term: 'at_risk', short_minutes: 90, options: 2 }, FRIDAY], { subject: task('r') }),
    ['A date no longer fits', 'A fixed date is 90 minutes short. Flow has ways to fix it.', '‘Report’ is 90 minutes short of Friday 12 PM. Open Flow for 2 ways to fix it.']);
  assert.deepEqual(say('at_risk', [{ term: 'at_risk', short_minutes: 30, options: 1 }, FRIDAY], { subject: task('r') }).slice(1),
    ['A fixed date is 30 minutes short. Flow has a way to fix it.', '‘Report’ is 30 minutes short of Friday 12 PM. Open Flow for a way to fix it.']);
  assert.deepEqual(say('at_risk', [{ term: 'at_risk', short_minutes: 1, options: 0 }, { ...FRIDAY, deadline_ts: at(0, 17) }], { subject: task('r') }).slice(1),
    ['A fixed date no longer fits. Open Flow to see what is in the way.', '‘Report’ no longer fits before today 5 PM. Open Flow to see what is in the way.']);
  // A shortfall of a minute or less is the planner's way of saying "it does not fit": said so; over an hour and a half, in hours.
  assert.deepEqual(say('at_risk', [{ term: 'at_risk', short_minutes: 2400, options: 0 }, FRIDAY], { subject: task('r') }).slice(1),
    ['A fixed date is 40 hours short. Open Flow to see what is in the way.', '‘Report’ is 40 hours short of Friday 12 PM. Open Flow to see what is in the way.']);
  assert.equal(say('at_risk', [{ term: 'at_risk', short_minutes: 100, options: 1 }, FRIDAY], { subject: task('r') })[2], '‘Report’ is about 2 hours short of Friday 12 PM. Open Flow for a way to fix it.');
  // Review M5: a dated task that waits is told so after its last call and its "no longer fits"; the body names nobody.
  const SAM = { term: 'waits', on: 'Sam', after: null };
  assert.deepEqual(say('last_call', [{ term: 'latest_start', at: at(0, 15, 40) }, FRIDAY, SAM], { subject: task('r') }),
    ['The last moment to start', 'Starting by 3:40 PM keeps a fixed date. After that it does not fit.', 'Starting ‘Report’ by 3:40 PM keeps Friday 12 PM. After that it does not fit. It waits on Sam.']);
  assert.equal(say('at_risk', [{ term: 'at_risk', short_minutes: 30, options: 1 }, FRIDAY, { term: 'waits', on: null, after: 'Draft' }], { subject: task('r') })[2],
    '‘Report’ is 30 minutes short of Friday 12 PM. Open Flow for a way to fix it. It waits until ‘Draft’ is done.');
  const crowded = nudgeWords('last_call', [{ term: 'latest_start', at: at(0, 15, 40) }, FRIDAY, { term: 'waits', on: 'Dr Ann Smith-Jones of the county planning office', after: null }], { now: NOW, titles: { r: 'y'.repeat(200) }, subject: task('r'), estimated: true });
  assert.ok(crowded.detail.length <= LIMITS.detail && / It waits(?: on .*…)?\.$/.test(crowded.detail), crowded.detail);
  assert.ok(nudgeWords('at_risk', [{ term: 'at_risk', short_minutes: 30, options: 1 }, FRIDAY, SAM], { now: NOW, titles: { r: 'y'.repeat(200) }, subject: task('r') }).detail.length <= LIMITS.detail);
  assert.deepEqual(say('day_clear', []), ['Nothing more is owed today', 'The rest of today is yours.', 'The rest of today is yours.']);
  assert.deepEqual(say('day_clear', [{ term: 'inbox_open', count: 2 }])[2], 'The rest of today is yours. 2 things in the inbox are not sorted.');
  assert.deepEqual(say('day_clear', [{ term: 'inbox_open', count: 1 }])[2], 'The rest of today is yours. One thing in the inbox is not sorted.');
  assert.deepEqual(say('message', [{ tone: 'info' }]), ['Flow', 'A message is in Flow.', 'A message is in Flow.']);
  // An event that starts now, and a date tomorrow.
  assert.equal(say('leave', [{ term: 'starts', start_ts: NOW, end_ts: at(0, 15) }], { subject: { type: 'event', id: 'e' } })[1], 'Your appointment starts at 2:15 PM.');
  assert.equal(say('start', [{ term: 'past_recommended_start', at: NOW, margin_minutes: 30 }, { ...FRIDAY, deadline_ts: at(1, 9) }], { subject: task('r') })[2], '‘Report’ is due tomorrow 9 AM. Starting now leaves room to spare.');
  // With no margin (or a row from before the margin was kept), nothing is said of room to spare.
  assert.equal(say('start', [{ term: 'past_recommended_start', at: NOW, margin_minutes: 0 }, FRIDAY], { subject: task('r') })[2], '‘Report’ is due Friday 12 PM.');
});

test('the answers each kind offers, with their buttons', () => {
  const actions = (kind) => nudgeWords(kind, kind === 'leave' ? [{ term: 'starts', start_ts: NOW, end_ts: NOW }] : [{ term: 'planned_next', start_ts: NOW, end_ts: NOW }, { term: 'latest_start', at: NOW }, { term: 'at_risk', short_minutes: 1, options: 0 }, FRIDAY], { now: NOW }).actions;
  assert.deepEqual(actions('leave'), [{ verb: 'ack', title: 'OK' }]);
  assert.deepEqual(actions('start'), [{ verb: 'start', title: 'Start' }, { verb: 'not_now', title: 'Not now' }, { verb: 'done', title: 'Done' }]);
  assert.deepEqual(actions('last_call'), [{ verb: 'start', title: 'Start' }, { verb: 'let_slip', title: 'Let it slip' }]);
  assert.deepEqual(actions('at_risk'), [{ verb: 'ack', title: 'OK' }, { verb: 'let_slip', title: 'Let it slip' }]);
});

test('a last call that only now keeps says now (E1)', () => {
  assert.deepEqual(say('last_call', [{ term: 'latest_start', at: at(0, 14, 30), now: true }, FRIDAY], { subject: task('r') }),
    ['The last moment to start', 'Starting now keeps a fixed date. Any later and it does not fit.', 'Starting ‘Report’ now keeps Friday 12 PM. Any later and it does not fit.']);
  assert.equal(becauseWords('last_call', [{ term: 'latest_start', at: at(0, 14, 30), now: true }, FRIDAY], { now: NOW, titles: TITLES, subject: task('r') }), 'Started any later than now, ‘Report’ does not fit before Friday 12 PM.');
  // Firm (nothing later fits however the rest moves, review M4): the same words.
  assert.deepEqual(say('last_call', [{ term: 'latest_start', at: at(0, 14, 30), now: true, firm: true }, FRIDAY], { subject: task('r') })[1], 'Starting now keeps a fixed date. Any later and it does not fit.');
  // Not firm: the surest moment, said as that; never "any later".
  assert.deepEqual(say('last_call', [{ term: 'latest_start', at: at(0, 14, 30), now: true, firm: false }, FRIDAY], { subject: task('r') }),
    ['Best started now', 'Start now to be sure of a fixed date.', 'Start ‘Report’ now to be sure of Friday 12 PM.']);
  assert.equal(becauseWords('last_call', [{ term: 'latest_start', at: at(0, 14, 30), now: true, firm: false }, FRIDAY], { now: NOW, titles: TITLES, subject: task('r') }),
    'Started now, ‘Report’ is sure to fit before Friday 12 PM.');
});

test('a last call said now and not firm: under 140 characters with a 40-character title and a date next year, in every part', () => {
  const reason = [{ term: 'latest_start', at: at(0, 14, 30), now: true, firm: false }, { ...FRIDAY, deadline_ts: at(400, 12) }];
  const fields = { now: NOW, titles: { r: 'T'.repeat(40) }, subject: task('r') };
  for (const estimated of [false, true]) {
    const w = nudgeWords('last_call', reason, { ...fields, estimated });
    for (const part of ['title', 'body', 'detail']) assert.ok(w[part].length <= LIMITS.detail, `${part}: ${w[part]}`);
  }
  const because = becauseWords('last_call', reason, fields);
  assert.ok(because.length <= LIMITS.detail, `${because.length}: ${because}`);
  assert.ok(!/any later/i.test(because), because);
});

test('an estimate says about, and says it should keep the date, not that after it nothing fits (Phase 12b E3, the fallback)', () => {
  // The quick latest start is the last moment with everything else dropped; the whole planner may need
  // an earlier one (last-call-room.test.js): unconfirmed, it is said for what it is.
  const [, body, detail] = say('last_call', [{ term: 'latest_start', at: at(0, 15, 40) }, FRIDAY], { subject: task('r'), estimated: true });
  assert.equal(body, 'Starting by about 3:40 PM should keep a fixed date.');
  assert.equal(detail, 'Starting ‘Report’ by about 3:40 PM should keep Friday 12 PM.');
});

test('a title with quotes, of 200 characters, or empty is cut and never breaks a sentence', () => {
  assert.equal(quote('a ‘quoted’ "title"'), '‘a ‘quoted’ "title"’');
  assert.equal(quote('x'.repeat(200)), `‘${'x'.repeat(39)}…’`);
  assert.equal(quote(''), 'this');
  assert.equal(quote(null), 'this');
  assert.equal(quote('  two\n lines  '), '‘two lines’');
  const reason = [{ term: 'past_recommended_start', at: NOW }, FRIDAY];
  assert.equal(nudgeWords('start', reason, { now: NOW, titles: {}, subject: task('gone') }).detail, 'A task that was removed is due Friday 12 PM.');
  assert.equal(nudgeWords('start', reason, { now: NOW, titles: { gone: '' }, subject: task('gone') }).detail, 'This is due Friday 12 PM.');
  assert.equal(nudgeWords('leave', [{ term: 'starts', start_ts: NOW, end_ts: NOW }], { now: NOW, titles: {}, subject: { type: 'event', id: 'e' } }).detail, 'An event that was removed at 2:15 PM.');
  const long = nudgeWords('last_call', [{ term: 'latest_start', at: at(0, 15, 40) }, FRIDAY], { now: NOW, titles: { r: 'y'.repeat(200) }, subject: task('r'), estimated: true });
  assert.ok(long.detail.length <= LIMITS.detail, long.detail);
});

/** Every sentence the templates make, over generated reasons and titles made of the listed words. */
function* everySentence() {
  const titles = ['Report', ...NEVER, NEVER.join(' '), 'x'.repeat(200), ''];
  const times = [NOW, at(0, 23, 59), at(1, 0), at(3, 9, 5), at(12, 12)];
  for (const [i, title] of titles.entries()) {
    const t = times[i % times.length];
    const deadline = { term: 'deadline', deadline_ts: t + 3600000, deadline_kind: i % 2 ? 'hard' : 'soft' };
    const reasons = {
      leave: [[{ term: 'leave_by', at: t, start_ts: t + 600000 }], [{ term: 'starts', start_ts: t, end_ts: t + 600000 }], [{ term: 'pinned' }, { term: 'starts', start_ts: t + 60000, end_ts: t }], [{ term: 'pinned' }, { term: 'leave_by', at: t, start_ts: t }]],
      up_next: [[{ term: 'planned_next', start_ts: t, end_ts: t + 7200000 }, deadline], [{ term: 'planned_next', start_ts: t, end_ts: t + 60000 }]],
      start: [[{ term: 'past_recommended_start', at: t }, deadline]],
      last_call: [[{ term: 'latest_start', at: t }, deadline], [{ term: 'latest_start', at: t }, deadline, { term: 'waits', on: 'Sam', after: null }],
        [{ term: 'latest_start', at: t + 60000 }, deadline, { term: 'waits', on: null, after: title || 'Draft' }],
        // Said now and not firm, with a date in another year (the case the generator left out).
        [{ term: 'latest_start', at: t, now: true, firm: false }, deadline], [{ term: 'latest_start', at: t, now: true, firm: false }, { ...deadline, deadline_ts: at(400, 12) }]],
      at_risk: [0, 1, 2, 12].map((options) => [{ term: 'at_risk', short_minutes: 1 + i * 37, options }, deadline, ...(options === 2 ? [{ term: 'waits', on: 'w '.repeat(60), after: null }] : [])]),
      day_clear: [[], [{ term: 'inbox_open', count: i }]],
      message: [[{ tone: 'info' }]],
      follow_up: [[{ term: 'waiting', on: 'Sam', since: t - 86400000 }]],
    };
    for (const kind of KINDS) {
      for (const reason of reasons[kind]) {
        for (const estimated of [false, true]) {
          const subject = kind === 'leave' && !reason.some((r) => r.term === 'pinned') ? { type: 'event', id: 'x' } : task('x');
          const w = nudgeWords(kind, reason, { now: NOW, titles: { x: title }, subject, estimated });
          yield { kind, part: 'title', text: w.title, title };
          yield { kind, part: 'body', text: w.body, title };
          yield { kind, part: 'detail', text: w.detail, title };
          yield { kind, part: 'because', text: becauseWords(kind, reason, { now: NOW, titles: { x: title }, subject }), title };
          const row = { subject_id: 'x', reason };
          for (const verb of ['start', 'done', 'ack', 'let_slip']) yield { kind, part: `said ${verb}`, text: saidBack(verb, row, { now: NOW, titles: { x: title } }), title };
          yield { kind, part: 'said not_now', text: saidBack('not_now', row, { now: NOW, silencedUntil: t, dayEnd: at(1, 0), titles: { x: title } }), title };
          yield { kind, part: 'said not_now today', text: saidBack('not_now', row, { now: NOW, silencedUntil: at(1, 0), dayEnd: at(1, 0) }), title };
        }
      }
    }
  }
  for (const until of [null, NOW + 60000, at(0, 23, 30), at(2, 9)]) yield { kind: 'quiet', part: 'said', text: quietWords(until, NOW), title: '' };
  yield { kind: 'gone', part: 'said', text: NO_LONGER, title: '' };
  for (const title of ['Report', '']) yield { kind: 'gone', part: 'said moved', text: movedWords(quote(title)), title };
}

/** The sentence with every quoted title taken out. */
const outside = (text) => text.replace(/‘[^’]*(’|…’)/g, '‘’').replace(/‘.*’/g, '‘’');
const NEVER_RE = new RegExp(`\\b(?:${NEVER.map((w) => w.replace(/'/g, "['’]")).join('|')})\\b`, 'i');

test('a word of the list is found with either apostrophe', () => {
  for (const text of ["Don't forget the report", 'Don’t forget the report']) assert.ok(NEVER_RE.test(outside(text)), text);
});

test('no sentence uses a word of the list, an exclamation mark, or more than its length', () => {
  let n = 0;
  for (const { kind, part, text } of everySentence()) {
    n += 1;
    const plain = outside(text);
    assert.ok(!NEVER_RE.test(plain), `${kind} ${part}: ${text}`);
    assert.ok(!plain.includes('!'), `${kind} ${part}: ${text}`);
    const limit = part === 'title' ? LIMITS.title : LIMITS.body;
    assert.ok(text.length <= limit, `${kind} ${part} is ${text.length} long: ${text}`);
  }
  assert.ok(n > 1000, `${n} sentences`);
});

test('title and body never contain a title', () => {
  for (const { kind, part, text, title } of everySentence()) {
    if ((part !== 'title' && part !== 'body') || title.length < 3) continue;
    assert.ok(!text.toLowerCase().includes(title.toLowerCase()), `${kind} ${part}: ${text}`);
  }
});

test('the words made again from a stored reason are the stored words', () => {
  const reason = JSON.parse(JSON.stringify([{ term: 'latest_start', at: at(0, 15, 40) }, FRIDAY]));
  const stored = nudgeWords('last_call', reason, { now: NOW, titles: TITLES, subject: task('r'), estimated: true });
  assert.deepEqual(nudgeWords('last_call', JSON.parse(JSON.stringify(reason)), { now: NOW, titles: TITLES, subject: task('r'), estimated: true }), stored);
});

test('said back: not now, let it slip, ok, start, done, a row that no longer applies, quiet', () => {
  const row = { subject_id: 'r', reason: [{ term: 'latest_start', at: at(4, 9, 40) }, FRIDAY] };
  assert.equal(saidBack('not_now', row, { now: NOW, silencedUntil: at(0, 15, 25), dayEnd: at(1, 0), titles: TITLES }), "OK. I'll say it once more at 3:25 PM, the last moment that keeps Friday.");
  assert.equal(saidBack('not_now', row, { now: NOW, silencedUntil: at(4, 9, 25), dayEnd: at(1, 0), titles: TITLES }), "OK. I'll say it once more on Friday at 9:25 AM, the last moment that keeps Friday.");
  assert.equal(saidBack('not_now', { subject_id: 'r', reason: [] }, { now: NOW, silencedUntil: at(0, 15), dayEnd: at(1, 0) }), "OK. I'll say it once more at 3 PM, the last moment that keeps its date.");
  assert.equal(saidBack('not_now', row, { now: NOW, silencedUntil: at(1, 0), dayEnd: at(1, 0), titles: TITLES }), 'OK. Nothing more about this today.');
  assert.equal(saidBack('let_slip', row, { now: NOW, titles: TITLES }), 'OK. Nothing more about ‘Report’ unless its date changes.');
  assert.equal(saidBack('ack', row, { now: NOW }), 'OK.');
  assert.equal(saidBack('start', row, { now: NOW, titles: TITLES }), 'Started ‘Report’.');
  assert.equal(saidBack('done', row, { now: NOW, titles: TITLES }), '‘Report’ is done.');
  assert.equal(saidBack('let_slip', { subject_id: null, reason: [] }, { now: NOW }), 'OK. Nothing more about this unless its date changes.');
  assert.equal(NO_LONGER, 'That one no longer applies.');
  assert.equal(quietWords(at(0, 23, 30), NOW), 'Quiet until 11:30 PM, except when it is time to leave or a fixed date is at stake.');
  assert.equal(quietWords(null, NOW), "I'll speak up when something needs you.");
});

test('why, in one sentence, from the reason alone', () => {
  const because = (kind, reason, id = 'r') => becauseWords(kind, reason, { now: NOW, titles: TITLES, subject: { type: kind === 'leave' && id === 'e' ? 'event' : 'task', id } });
  assert.equal(because('leave', [{ term: 'leave_by', at: at(0, 14, 20), start_ts: at(0, 15) }], 'e'), '‘Dentist’ starts at 3 PM, and getting there takes from 2:20 PM.');
  assert.equal(because('leave', [{ term: 'starts', start_ts: at(0, 15), end_ts: at(0, 16) }], 'e'), '‘Dentist’ starts at 3 PM.');
  assert.equal(because('leave', [{ term: 'pinned' }, { term: 'starts', start_ts: at(0, 18), end_ts: at(0, 19) }], 'gym'), 'You pinned ‘Gym’ for 6 PM.');
  assert.equal(because('leave', [{ term: 'pinned' }, { term: 'leave_by', at: at(0, 17, 30), start_ts: at(0, 18) }], 'gym'), 'You pinned ‘Gym’ for 6 PM, and it takes until then to get there from 5:30 PM.');
  assert.equal(because('up_next', [{ term: 'planned_next', start_ts: at(0, 16), end_ts: at(0, 17) }]), '‘Report’ is the next thing planned, at 4 PM.');
  assert.equal(because('start', [{ term: 'past_recommended_start', at: NOW, margin_minutes: 15 }, FRIDAY]), '‘Report’ is due Friday 12 PM, and starting now leaves room to spare.');
  assert.equal(because('start', [{ term: 'past_recommended_start', at: NOW, margin_minutes: 0 }, FRIDAY]), '‘Report’ is due Friday 12 PM, and now is a good time to start.');
  assert.equal(because('last_call', [{ term: 'latest_start', at: at(0, 15, 40) }, FRIDAY]), 'Started after 3:40 PM, ‘Report’ does not fit before Friday 12 PM.');
  assert.equal(because('at_risk', [{ term: 'at_risk', short_minutes: 90, options: 0 }, FRIDAY]), '‘Report’ is 90 minutes short of Friday 12 PM.');
  assert.equal(because('at_risk', [{ term: 'at_risk', short_minutes: 1, options: 0 }, FRIDAY]), '‘Report’ no longer fits before Friday 12 PM.');
  assert.equal(because('day_clear', []), 'Nothing owed is left for today.');
  assert.equal(because('message', [{ tone: 'info' }]), 'A message for you.');
});

// ---------- the follow-up (Phase 8b Task 16) ----------

test('the follow-up: its words, its buttons, why it was said and what is said back', () => {
  const reason = [{ term: 'waiting', on: 'Sam', since: at(-6, 10) }];
  assert.deepEqual(say('follow_up', reason, { subject: task('r') }), ['A follow-up you asked for', 'Something you are waiting for: has it come?', '‘Report’ waits on Sam since Tuesday 1 January. Has it come?']);
  assert.equal(say('follow_up', [{ term: 'waiting', on: 'Sam', since: at(-1, 10) }], { subject: task('r') })[2], '‘Report’ waits on Sam since yesterday. Has it come?');
  assert.equal(say('follow_up', [{ term: 'waiting', on: 'Sam', since: at(0, 9) }], { subject: task('r') })[2], '‘Report’ waits on Sam since today. Has it come?');
  assert.equal(say('follow_up', [{ term: 'waiting', on: 'Sam', since: at(-20, 9) }], { subject: task('r') })[2], '‘Report’ waits on Sam since Tuesday 18 December. Has it come?');
  // Review L9: over a year ago, with its year; within the year, without.
  assert.equal(say('follow_up', [{ term: 'waiting', on: 'Sam', since: at(-400, 9) }], { subject: task('r') })[2], `‘Report’ waits on Sam since ${new Date(at(-400, 9)).toLocaleDateString('en-US', { weekday: 'long' })} ${new Date(at(-400, 9)).getDate()} ${new Date(at(-400, 9)).toLocaleDateString('en-US', { month: 'long' })} ${new Date(at(-400, 9)).getFullYear()}. Has it come?`);
  assert.doesNotMatch(say('follow_up', [{ term: 'waiting', on: 'Sam', since: at(-360, 9) }], { subject: task('r') })[2], /\b20\d\d\b/);
  // The one it waits on is cut at 40 characters.
  assert.equal(say('follow_up', [{ term: 'waiting', on: 'y'.repeat(120), since: at(-1, 10) }], { subject: task('r') })[2], `‘Report’ waits on ${'y'.repeat(39)}… since yesterday. Has it come?`);
  assert.deepEqual(nudgeWords('follow_up', reason, { now: NOW, titles: TITLES, subject: task('r') }).actions, [{ verb: 'arrived', title: "It's here" }, { verb: 'later', title: 'Ask in a week' }]);
  assert.equal(becauseWords('follow_up', reason, { now: NOW, titles: TITLES, subject: task('r') }), 'You asked to be told now about ‘Report’, which waits on Sam.');
  const row = { subject_id: 'r', reason };
  assert.equal(saidBack('arrived', row, { now: NOW, titles: TITLES }), 'OK. ‘Report’ no longer waits.');
  // Ask in a week: seven days on, the same minute; a second press says the day of the first.
  assert.equal(saidBack('later', row, { now: at(2, 9, 30), titles: TITLES }), "OK. I'll ask on Wednesday 16 January.");
  assert.equal(saidBack('later', { ...row, answered_at: at(2, 9, 30) }, { now: at(3, 9), titles: TITLES }), "OK. I'll ask on Wednesday 16 January.");
  // Titles off: no task named.
  assert.equal(saidBack('arrived', row, { now: NOW }), 'OK. This no longer waits.');
});

test('a follow-up: no word of the list; title and body name nobody; detail under 140 characters with a waiting_on of 120', () => {
  const ons = ['Sam', 'the bank', 'x'.repeat(120), 'Dr Ann Smith-Jones of the county planning office, third floor'];
  const titles = ['Report', 'x'.repeat(200), '', NEVER.join(' ')];
  let n = 0;
  for (const on of ons) {
    for (const title of titles) {
      for (const since of [NOW, at(-1, 9), at(-5, 9), at(-30, 9), at(-400, 9)]) {
        const reason = [{ term: 'waiting', on, since }];
        const w = nudgeWords('follow_up', reason, { now: NOW, titles: { x: title }, subject: task('x') });
        const said = [w.title, w.body, w.detail, becauseWords('follow_up', reason, { now: NOW, titles: { x: title }, subject: task('x') }),
          saidBack('arrived', { subject_id: 'x', reason }, { now: NOW, titles: { x: title } }), saidBack('later', { subject_id: 'x', reason }, { now: NOW, titles: { x: title } })];
        for (const text of said) {
          assert.ok(!NEVER_RE.test(outside(text)), text);
          assert.ok(!text.includes('!'), text);
          assert.ok(text.length <= LIMITS.body, `${text.length}: ${text}`);
          n += 1;
        }
        assert.ok(w.title.length <= LIMITS.title);
        for (const part of [w.title, w.body]) {
          assert.ok(!part.includes(on.slice(0, 10)), part);
          if (title.length >= 3) assert.ok(!part.toLowerCase().includes(title.toLowerCase()), part);
        }
      }
    }
  }
  assert.equal(n, 4 * 4 * 5 * 6);
});

test('a remembered way: the detail says "as last time"; a typed one does not; neither the body nor the title changes (Phase 12a, PL17)', () => {
  const event = { subject: { type: 'event', id: 'e' } };
  const typed = say('leave', [{ term: 'leave_by', at: at(0, 14, 20), start_ts: at(0, 15) }], event);
  const remembered = say('leave', [{ term: 'leave_by', at: at(0, 14, 20), start_ts: at(0, 15), remembered: true }], event);
  assert.deepEqual(typed, ['Time to leave', 'Leave by 2:20 PM for your 3 PM appointment.', '‘Dentist’ at 3 PM. Leave by 2:20 PM.']);
  assert.deepEqual(remembered, ['Time to leave', 'Leave by 2:20 PM for your 3 PM appointment.', '‘Dentist’ at 3 PM. Leave by 2:20 PM, as last time.']);
  // Starting soon (no way at all) never says it.
  assert.ok(!say('leave', [{ term: 'starts', start_ts: at(0, 14, 20), end_ts: at(0, 15) }], event).join(' ').includes('as last time'));
  for (const s of remembered) for (const word of NEVER) assert.ok(!new RegExp(`\\b${word}\\b`, 'i').test(s), `${s}: ${word}`);
  // Why: the minutes, and no place.
  assert.equal(becauseWords('leave', [{ term: 'leave_by', at: at(0, 14, 20), start_ts: at(0, 15), remembered: true }], { now: NOW, titles: TITLES, subject: event.subject }),
    '‘Dentist’ starts at 3 PM, and getting there takes from 2:20 PM. The way there is 40 minutes, as you gave it the last time for this place.');
  assert.equal(becauseWords('leave', [{ term: 'leave_by', at: at(0, 14, 20), start_ts: at(0, 15) }], { now: NOW, titles: TITLES, subject: event.subject }),
    '‘Dentist’ starts at 3 PM, and getting there takes from 2:20 PM.');
});

test('the remembered detail stays within its length with a title of 40 characters', () => {
  const long = 'An appointment with a very long title xy';
  assert.equal(long.length, 40);
  const [title, body, detail] = say('leave', [{ term: 'leave_by', at: at(0, 11, 50), start_ts: at(0, 12, 45), remembered: true }], { subject: { type: 'event', id: 'x' }, titles: { x: long } });
  assert.ok(title.length <= LIMITS.title && body.length <= LIMITS.body && detail.length <= LIMITS.detail, detail);
  assert.ok(detail.endsWith('Leave by 11:50 AM, as last time.'), detail);
});

test('a day is named as the system names it, every day of a leap year', () => {
  const now = new Date(2027, 11, 1, 12).getTime();
  for (let d = 0; d < 366; d++) {
    const day = new Date(2028, 0, 1 + d, 12);
    const [weekday, month] = ['weekday', 'month'].map((part) => day.toLocaleDateString('en-US', { [part]: 'long' }));
    assert.equal(dayWords(day.getTime(), now), `on ${weekday} ${day.getDate()} ${month}`);
  }
});
