process.env.TZ = 'UTC';
// Unit: what a sentence asks to remember, the stemmer, recall by words, and every sentence about
// memories (src/memory.js; Phase 9 Tasks 6, 7). Pure; over generated cases as well (AS8, AS9, AS15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  memorySaid, stem, recall, queryStems, saidText, foundWords, MEMORY_MAX, MEMORY_WORDS, KINDS, SOURCES, RECALL_LIMIT, RECALL_MAX, SAID_WORDS, SAID_CHARS,
  REMEMBERED, ASK_WORDS, TOO_LONG, NOTHING_MATCHES, NO_SESSION, SUMMARIES,
} from '../../src/memory.js';
import { SMALL } from '../../src/naming.js';
import { NEVER } from '../../src/nudge-words.js';
import { seeded } from '../support/plan-corpus.js';

const NOW = Date.UTC(2030, 11, 17, 15);

test('what a sentence asks to remember: each command, each kind; the words kept as said', () => {
  assert.deepEqual([MEMORY_MAX, MEMORY_WORDS, KINDS, SOURCES], [2000, 3, ['note', 'decision'], ['said', 'typed', 'inbox', 'share', 'checkpoint']]);
  const cases = [
    ['Remember that the stopcock is under the sink.', { kind: 'note', text: 'the stopcock is under the sink.' }],
    ['remember this: Sam prefers mornings', { kind: 'note', text: 'Sam prefers mornings' }],
    ['Keep in mind that the van is booked, until Friday!', { kind: 'note', text: 'the van is booked, until Friday!' }],
    ['keep in mind the gate code is 4471', { kind: 'note', text: 'the gate code is 4471' }],
    ['For the record, we paid the deposit', { kind: 'note', text: 'we paid the deposit' }],
    ['I decided that we use Postgres', { kind: 'decision', text: 'we use Postgres' }],
    ["I've decided that the trip is off", { kind: 'decision', text: 'the trip is off' }],
    ['I have decided that Sam leads it', { kind: 'decision', text: 'Sam leads it' }],
    ['We decided that the launch moves', { kind: 'decision', text: 'the launch moves' }],
    ['Decision: no meetings on Fridays', { kind: 'decision', text: 'no meetings on Fridays' }],
    ['Hey Flow, remember that the key is with Ann', { kind: 'note', text: 'the key is with Ann' }],
    ['Actually remember that the key is with Ann', { kind: 'note', text: 'the key is with Ann' }],
  ];
  // Review L9: two words are enough when one holds a number; "for the record" is a command before a stop
  // or the start of a clause, not inside a name ("the record player").
  cases.push(['Remember that code 4512', { kind: 'note', text: 'code 4512' }], ['for the record: gate 4471', { kind: 'note', text: 'gate 4471' }],
    ['for the record the plumber is Ann', { kind: 'note', text: 'the plumber is Ann' }], ['For the record — we paid it', { kind: 'note', text: 'we paid it' }]);
  for (const [said, want] of cases) assert.deepEqual(memorySaid(said), want, said);
  for (const said of ['for the record player I need a needle', 'for the record shop on Main Street', 'remember that one 4']) assert.equal(memorySaid(said), null, said);
  for (const said of ['remember to call Sam', 'remember to call Sam about the boiler on Friday', 'remind me to call Sam', 'I decided to call Sam', 'remember that Sam', 'decision Sam leads it', 'what do I remember', 'remember that two words', '']) {
    assert.equal(memorySaid(said), null, said);
  }
  for (const said of ['remember that', 'Remember this.', 'hey flow remember that']) assert.deepEqual(memorySaid(said), { alone: true }, said);
  assert.deepEqual(memorySaid(`remember that ${'a b '.repeat(1000)}`), { tooLong: true, kind: 'note' });
  assert.equal(memorySaid(`remember that ${'x '.repeat(999)}x`).text.length, 1999);
  assert.equal(memorySaid('remember that the key is with Ann', { source: 'share' }), null, 'shared text is never a command');
});

test('stem: lower case, apostrophes dropped, one ending off when three letters stay', () => {
  const table = [['Plumbers', 'plumber'], ['calling', 'call'], ['called', 'call'], ['boxes', 'box'], ['Sam’s', 'sam'], ['is', 'is'], ['bus', 'bus'], ['sing', 'sing'], ['red', 'red'], ['shed', 'shed'], ['things', 'thing']];
  for (const [w, s] of table) assert.equal(stem(w), s, w);
  assert.deepEqual(queryStems('what about the plumbers and the plumber'), ['what', 'plumber']);
});

test('review M5: a word and its plural or past are one stem when the word ends in e; "not" is not "note"', () => {
  const same = [['note', 'notes'], ['house', 'houses'], ['price', 'prices'], ['decide', 'decided'], ['decide', 'deciding'], ['move', 'moving'], ['move', 'moved'],
    ['case', 'cases'], ['rate', 'rated'], ['trouble', 'troubled'], ['stop', 'stopping'], ['stop', 'stopped'], ['wish', 'wishes'], ['class', 'classes'], ['call', 'calling']];
  for (const [a, b] of same) assert.equal(stem(a), stem(b), `${a} ${b}`);
  for (const [a, b] of [['not', 'note'], ['hat', 'hate'], ['red', 'reed']]) assert.notEqual(stem(a), stem(b), `${a} ${b}`);
  assert.deepEqual(recall([{ id: 'n', kind: 'note', text: 'The notes are in the drawer', created_at: 1 }], 'note').rows.map((r) => r.id), ['n']);
  for (const [text, query] of [['We sold the houses', 'house'], ['Prices went up', 'price'], ['I decided on blue', 'decide'], ['Moving day is Friday', 'move']]) {
    assert.equal(recall([{ id: 'x', kind: 'note', text, created_at: 1 }], query).count, 1, `${query} in ${text}`);
  }
  // What the fast path relies on: the stem, less a final e, begins its word.
  const words = ['notes', 'moving', 'rated', 'troubled', 'stopping', 'houses', 'decided', 'boxes', 'calling', 'plumbers', 'things', 'Sam’s', 'red', 'is', 'parties', 'agreed'];
  for (const w of words) assert.ok(w.toLowerCase().replace(/[’']/g, '').startsWith(stem(w).replace(/e$/, '')), w);
});

test('review M5: the new stemmer and the old one agree on generated words, but where a word ends in e or doubles its last letter', () => {
  const old = (w) => {
    for (const end of ['ing', 'ed', 'es', 's']) if (w.endsWith(end) && w.length - end.length >= 3) return w.slice(0, -end.length);
    return w;
  };
  const BASES = ['plumb', 'paint', 'call', 'park', 'mend', 'clean', 'book', 'fix', 'push', 'water', 'pay', 'meter', 'boil', 'shelf', 'rout', 'tile', 'note', 'move', 'stop', 'plan', 'decide', 'price'];
  const ENDS = ['', 's', 'es', 'ed', 'ing', 'er', 'ers'];
  let compared = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(47000 + seed);
    const pick = (list) => list[Math.floor(rnd() * list.length)];
    const words = [[pick(BASES), pick(ENDS)], [pick(BASES), pick(ENDS)]];
    // The intended new matches: a base ending in e, or one whose last letter doubles before "ed" or "ing" (stop, plan).
    if (words.some(([base, end]) => base.endsWith('e') || (['stop', 'plan'].includes(base) && ['ed', 'ing'].includes(end)))) continue;
    const [a, b] = words.map(([base, end]) => base + end);
    compared += 1;
    assert.equal(stem(a) === stem(b), old(a) === old(b), `seed ${seed}: ${a} ${b}`);
  }
  assert.ok(compared > 100, `${compared} compared`);
});

test('the stems recall reads are kept for a bounded number of words, then begun again, and read the same', () => {
  const words = Array.from({ length: 20001 }, (_, i) => `zq${i.toString(36)}xs`);
  const rows = words.map((w, i) => ({ id: `r${i}`, kind: 'note', text: w, created_at: i }));
  assert.equal(recall(rows, 'zq', { limit: 1 }).count, 0);
  assert.equal(stem('pfffing'), 'pfffing', 'no vowel before the ending, nothing off');
  assert.equal(recall([{ id: 'n', kind: 'note', text: 'The notes are in the drawer', created_at: 1 }], 'note').count, 1);
  assert.equal(recall([{ id: 'n', kind: 'note', text: words[0], created_at: 1 }], words[0].slice(0, -1)).count, 1);
});

test('recall: at least half the content words, by stem; ordered by words matched then newest; at most the limit; no content word, nothing', () => {
  const rows = [
    { id: 'a', kind: 'note', text: 'The plumber comes on Tuesday', created_at: 1 },
    { id: 'b', kind: 'decision', text: 'We decided the plumber is Ann', created_at: 2 },
    { id: 'c', kind: 'note', text: 'The boiler was serviced', created_at: 3 },
    { id: 'd', kind: 'note', text: 'Plumbing and boiler: call Ann on Tuesday', created_at: 4 },
  ];
  assert.deepEqual(recall(rows, 'plumber').rows.map((r) => r.id), ['b', 'a']);
  assert.deepEqual(recall(rows, 'the plumber on tuesday').rows.map((r) => r.id), ['a', 'd', 'b']);
  assert.deepEqual(recall(rows, 'plumber', { kind: 'decision' }).rows.map((r) => r.id), ['b']);
  assert.deepEqual(recall(rows, 'the and of'), { rows: [], count: 0 });
  assert.deepEqual(recall(rows, 'ann boiler tuesday plumber'), { rows: [rows[3], rows[1], rows[0]], count: 3 });
  assert.equal(recall(rows, 'ann', { limit: 1 }).rows.length, 1);
  assert.equal(recall(rows, 'ann', { limit: 1 }).count, 2);
  assert.equal(RECALL_LIMIT, 5);
  assert.equal(RECALL_MAX, 20);
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, kind: 'note', text: 'ann', created_at: i }));
  assert.equal(recall(many, 'ann').rows.length, 5);
  assert.equal(recall(many, 'ann', { limit: 99 }).rows.length, 20);
});

test('what is said: the newest that matches, cut at 40 words, and how many more; nothing; the fixed sentences', () => {
  const row = (text, created_at = Date.UTC(2030, 11, 3)) => ({ text, created_at });
  // Review L1: the memory's own end stop is dropped before the closing quote, so one stop ends the sentence.
  assert.equal(foundWords({ rows: [row('The plumber is Ann.')], count: 1 }, NOW), 'You said, on 3 December: ‘The plumber is Ann’.');
  assert.equal(foundWords({ rows: [row('Is it Ann?! ')], count: 2 }, NOW), 'You said, on 3 December: ‘Is it Ann’, and 1 more in Flow.');
  assert.equal(foundWords({ rows: [row('Wait for it…')], count: 1 }, NOW), 'You said, on 3 December: ‘Wait for it’.');
  // A long text with no spaces is cut by its characters too.
  const unbroken = foundWords({ rows: [row('x'.repeat(2000))], count: 1 }, NOW);
  assert.equal(unbroken, `You said, on 3 December: ‘${'x'.repeat(SAID_CHARS)}…’.`);
  assert.equal(foundWords({ rows: [row('The plumber is Ann')], count: 4 }, NOW), 'You said, on 3 December: ‘The plumber is Ann’, and 3 more in Flow.');
  assert.equal(foundWords({ rows: [row('x', Date.UTC(2029, 0, 2))], count: 1 }, NOW), 'You said, on 2 January 2029: ‘x’.');
  assert.equal(foundWords({ rows: [], count: 0 }, NOW), NOTHING_MATCHES);
  const long = Array.from({ length: 50 }, (_, i) => `w${i}`).join(' ');
  assert.equal(saidText(long).split(' ').length, SAID_WORDS);
  assert.ok(saidText(long).endsWith('w39…'));
  assert.equal(saidText('  two   words '), 'two words');
  assert.deepEqual(REMEMBERED, { note: 'Remembered.', decision: 'Remembered as a decision.' });
  assert.equal(ASK_WORDS, 'Say ‘remember that’ and then what to keep.');
  assert.equal(TOO_LONG, 'That is too long to remember whole, so I kept it as a thought.');
  assert.equal(NO_SESSION, 'Remembered. No session was open, so it is not on a project.');
  assert.deepEqual([SUMMARIES.add('note'), SUMMARIES.add('decision'), SUMMARIES.change('note'), SUMMARIES.change('decision'), SUMMARIES.delete('note'), SUMMARIES.delete('decision'), SUMMARIES.forget()],
    ['A note remembered', 'A decision remembered', 'A remembered note changed', 'A remembered decision changed', 'A remembered note deleted', 'A remembered decision deleted', 'Something remembered was forgotten for good']);
});

test('AS8, AS9, AS15 over 300 generated cases: the words kept are what followed the command; recall is relevant, bounded and ordered; no word of the list', () => {
  const WORDS = ['plumber', 'plumbers', 'Ann', 'boiler', 'tuesday', 'the', 'gate', 'code', 'calling', 'call', 'van', 'is', 'of', 'Sam’s', 'deposit', 'paid'];
  const COMMANDS = ['Remember that ', 'remember this: ', 'Keep in mind that ', 'For the record, ', 'I decided that ', 'We decided that ', 'Decision: '];
  const never = new RegExp(`\\b(?:${NEVER.join('|')})\\b`, 'i');
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(31000 + seed);
    const pick = (list) => list[Math.floor(rnd() * list.length)];
    const words = Array.from({ length: 3 + Math.floor(rnd() * 8) }, () => pick(WORDS)).join(' ');
    const command = pick(COMMANDS);
    const said = memorySaid(`${command}${words}.`);
    // AS8: the words after the command, trimmed, as said.
    assert.equal(said.text, `${words}.`, `seed ${seed}`);
    assert.equal(said.kind, /decid|Decision/.test(command) ? 'decision' : 'note');
    const rows = Array.from({ length: Math.floor(rnd() * 12) }, (_, i) => ({ id: `r${i}`, kind: pick(KINDS), created_at: Math.floor(rnd() * 50), text: Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => pick(WORDS)).join(' ') }));
    const query = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => pick(WORDS)).join(' ');
    const limit = 1 + Math.floor(rnd() * 6);
    const out = recall(rows, query, { limit });
    // AS9 (pure): every row matches at least half the content words, recounted here; at most limit; the order.
    const want = [...new Set(query.toLowerCase().replace(/[’']/g, '').split(' ').filter((w) => w && !SMALL.has(w)).map(stem))];
    const matched = (r) => want.filter((s) => r.text.toLowerCase().replace(/[’']/g, '').split(/[^a-z0-9]+/).map(stem).includes(s)).length;
    assert.ok(out.rows.length <= limit);
    const all = rows.filter((r) => want.length && matched(r) >= Math.ceil(want.length / 2));
    assert.equal(out.count, all.length, `seed ${seed}`);
    for (const r of out.rows) assert.ok(matched(r) >= Math.ceil(want.length / 2), `seed ${seed}: ${r.text} for ${query}`);
    for (let i = 1; i < out.rows.length; i++) {
      const [a, b] = [out.rows[i - 1], out.rows[i]];
      assert.ok(matched(a) > matched(b) || (matched(a) === matched(b) && a.created_at >= b.created_at), `seed ${seed}: order`);
    }
    // AS15: what is said back holds the text or a prefix of it cut at a word; no word of the list outside it.
    const spoken = foundWords(out, NOW);
    if (out.rows.length) assert.ok(spoken.includes(`‘${saidText(out.rows[0].text)}’`));
    assert.ok(spoken.split(/\s+/).length < 60 && !never.test(spoken.replace(/‘[^’]*’/g, '‘’')) && !spoken.includes('!'), spoken);
  }
  for (const s of [...Object.values(REMEMBERED), ASK_WORDS, TOO_LONG, NOTHING_MATCHES, NO_SESSION, ...KINDS.flatMap((k) => [SUMMARIES.add(k), SUMMARIES.change(k), SUMMARIES.delete(k)]), SUMMARIES.forget()]) {
    assert.ok(!never.test(s) && !s.includes('!'), s);
  }
});
