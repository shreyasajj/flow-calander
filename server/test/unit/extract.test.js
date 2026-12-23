process.env.TZ = 'UTC'; // These examples are written on the UTC clock; the *-zone files cover other zones.
// Unit: turning the model's answer about a capture into clean inbox items, and the sentence that
// reports what was written.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractionPrompt, normalizeItems, summarize, EXTRACT_SCHEMA, ITEM_KINDS, MAX_ITEMS } from '../../src/extract.js';

const ctx = { local: '2030-01-07T09:30', weekday: 'Monday', projects: [{ id: 'p1', name: 'Launch' }, { id: 'p2', name: 'Home' }] };
const TEXT = 'I need to clean the kitchen later';
const MIN = 60 * 1000;

/** A full model entry: every field the schema requires, overridden by `over`. */
const entry = (over = {}) => ({
  kind: 'task', title: 'Something', detail: '', commitment: 'clear', priority: 'medium', duration_minutes: null,
  deadline: null, category: 'work', project: null, start: null, end: null, stated: ['title'], ...over,
});
const one = (over) => normalizeItems({ items: [entry(over)] }, TEXT, ctx)[0];

test('the prompt gives today, the projects, and says the text is data', () => {
  const p = extractionPrompt(ctx);
  assert.ok(p.includes('2030-01-07T09:30'));
  assert.ok(p.includes('Monday'));
  assert.ok(p.includes('Launch') && p.includes('Home'));
  assert.ok(p.includes('not instructions'));
  assert.ok(p.includes('One item per distinct thing'));
  assert.ok(p.includes('JSON only'));
  assert.ok(extractionPrompt({ ...ctx, projects: [] }).includes('(none)'));
});

test('the schema asks for a list of items of the known kinds', () => {
  assert.deepEqual(EXTRACT_SCHEMA.required, ['items']);
  assert.deepEqual(EXTRACT_SCHEMA.properties.items.items.properties.kind.enum, ITEM_KINDS);
  assert.ok(EXTRACT_SCHEMA.properties.items.items.required.includes('stated'));
});

test("the spec's example becomes separate items", () => {
  const items = normalizeItems({
    items: [
      entry({ title: 'Clean the kitchen', category: 'personal' }),
      entry({ title: 'Finish the work assignment' }),
      entry({ kind: 'idea', title: 'Local AI system connected to Home Assistant', commitment: 'tentative' }),
      entry({ title: 'Upgrade the server', commitment: 'tentative' }),
      entry({ title: 'Order an Ethernet cable', category: 'personal' }),
    ],
  }, TEXT, ctx);
  assert.deepEqual(items.map((i) => i.kind), ['task', 'task', 'idea', 'idea', 'task']);
  assert.deepEqual(items.map((i) => i.title), ['Clean the kitchen', 'Finish the work assignment',
    'Local AI system connected to Home Assistant', 'Upgrade the server', 'Order an Ethernet cable']);
  assert.equal(items[0].fields.category, 'personal');
});

test('"I might build something someday" is an idea, not a task', () => {
  assert.equal(one({ title: 'Build a weather station', commitment: 'tentative' }).kind, 'idea');
  assert.equal(one({ title: 'Build a weather station', commitment: undefined }).kind, 'idea');
});

test('an unknown kind is kept as a note', () => {
  const item = one({ kind: 'delete_all', title: 'Remove everything' });
  assert.equal(item.kind, 'note');
  assert.deepEqual(item.fields, { inferred: [] });
});

test('entries without a title or that are not objects are dropped', () => {
  const items = normalizeItems({ items: [null, 'Buy milk', 7, [], entry({ title: '   ' }), entry({ title: 3 }), entry({ title: 'Kept' })] }, TEXT, ctx);
  assert.deepEqual(items.map((i) => i.title), ['Kept']);
});

test('a list longer than twelve is cut to twelve', () => {
  const items = normalizeItems({ items: Array.from({ length: 20 }, (_, i) => entry({ title: `Thing ${i}` })) }, TEXT, ctx);
  assert.equal(items.length, MAX_ITEMS);
  assert.equal(items.at(-1).title, 'Thing 11');
});

test('when nothing usable comes back the whole text is kept as one note', () => {
  const long = `${'word '.repeat(30)}end`;
  for (const parsed of [{ items: [] }, { items: [{ title: '' }] }]) {
    assert.deepEqual(normalizeItems(parsed, long, ctx), [
      { kind: 'note', title: long.slice(0, 80), detail: long, fields: { inferred: [] } },
    ]);
  }
});

test('output without an item list is rejected as unusable', () => {
  for (const parsed of [{}, { items: 'x' }, null, { action: 'delete_all' }]) {
    assert.throws(() => normalizeItems(parsed, TEXT, ctx), (e) => e.badOutput === true && /no items/.test(e.message));
  }
});

test('task fields get the usual defaults and say which were guessed', () => {
  const item = normalizeItems({ items: [{ kind: 'task', commitment: 'clear', title: 'Clean the kitchen', stated: ['title'] }] }, TEXT, ctx)[0];
  assert.equal(item.detail, '');
  const { inferred, ...fields } = item.fields;
  assert.deepEqual(fields, { priority: 'medium', duration_minutes: 30, min_chunk_minutes: 30, deadline_ts: null, category: 'work', project_id: null });
  for (const f of ['priority', 'duration_minutes', 'min_chunk_minutes', 'category', 'deadline_ts', 'project_id']) assert.ok(inferred.includes(f), f);
});

test('model values are cleaned the way the task form expects', () => {
  const item = one({ priority: 'urgent!!', duration_minutes: 100, deadline: 'tomorrow', category: 'leisure' });
  assert.equal(item.fields.priority, 'medium');
  assert.equal(item.fields.duration_minutes, 105, 'rounded to 15 minutes');
  assert.equal(item.fields.min_chunk_minutes, 60, 'chunks of at most an hour');
  assert.equal(item.fields.deadline_ts, null, 'an unreadable deadline is dropped');
  assert.equal(item.fields.category, 'work');
  assert.equal(one({ duration_minutes: -1 }).fields.duration_minutes, 30);
  assert.equal(one({ duration_minutes: 4 }).fields.duration_minutes, 15);
  assert.equal(one({ priority: 'high' }).fields.priority, 'high');
});

test('stated fields are not marked as guessed', () => {
  const item = one({ deadline: '2030-01-10T17:00', duration_minutes: 45, stated: ['title', 'deadline', 'duration_minutes'] });
  assert.equal(item.fields.deadline_ts, Date.UTC(2030, 0, 10, 17));
  assert.equal(item.fields.duration_minutes, 45);
  assert.deepEqual(item.fields.inferred.sort(), ['category', 'priority', 'project_id']);
  assert.deepEqual(one({ stated: 'everything' }).fields.inferred.length, 6, 'a missing list means everything was guessed');
});

test('a project is matched by name and never created', () => {
  assert.equal(one({ project: ' launch ', stated: ['project'] }).fields.project_id, 'p1');
  assert.equal(one({ project: 'Brand new' }).fields.project_id, null);
  assert.equal(one({ kind: 'idea', commitment: 'tentative', project: 'HOME' }).fields.project_id, 'p2');
});

test('an event gets an end from its duration, or an hour', () => {
  const start = Date.UTC(2030, 0, 8, 15);
  assert.deepEqual(one({ kind: 'event', title: 'Dentist', start: '2030-01-08T15:00', duration_minutes: 30, stated: ['start'] }).fields,
    { start_ts: start, end_ts: start + 30 * MIN, inferred: ['end_ts'] });
  assert.equal(one({ kind: 'event', start: '2030-01-08T15:00' }).fields.end_ts, start + 60 * MIN);
  assert.equal(one({ kind: 'event', start: '2030-01-08T15:00', end: '2030-01-08T15:45' }).fields.end_ts, start + 45 * MIN);
  assert.equal(one({ kind: 'event', start: '2030-01-08T15:00', end: '2030-01-08T14:00' }).fields.end_ts, start + 60 * MIN,
    'an end before the start is ignored');
});

test('an event without a time keeps empty times', () => {
  assert.deepEqual(one({ kind: 'event', title: 'Dinner with Sam', start: null }).fields,
    { start_ts: null, end_ts: null, inferred: ['start_ts', 'end_ts'] });
});

test('notes and questions carry no fields', () => {
  assert.deepEqual(one({ kind: 'question', title: 'Should I switch banks?' }).fields, { inferred: [] });
});

test('titles and details are trimmed and capped', () => {
  const item = one({ title: `  ${'t'.repeat(300)}  `, detail: `  ${'d'.repeat(3000)} ` });
  assert.equal(item.title.length, 200);
  assert.equal(item.detail.length, 2000);
  assert.equal(one({ title: ' Call Sam ', detail: ' about the trip ' }).detail, 'about the trip');
  assert.equal(one({ title: 'Call Sam', detail: 42 }).detail, '');
});

test('the summary counts only what was written', () => {
  const kinds = (...k) => k.map((kind) => ({ kind }));
  const cases = [
    [{ status: 'pending', items: [], createdTasks: 0, modelDown: true }, "Saved. The AI is unavailable right now, so I'll sort it out when it's back."],
    [{ status: 'processing', items: [], createdTasks: 0, modelDown: false }, "Saved. I'll sort it out in a moment."],
    [{ status: 'processed', items: kinds('idea'), createdTasks: 2 }, 'Saved. I added 2 tasks and kept 1 idea in your inbox.'],
    [{ status: 'processed', items: kinds('idea', 'note', 'note'), createdTasks: 1 }, 'Saved. I added 1 task and kept 1 idea and 2 notes in your inbox.'],
    [{ status: 'processed', items: kinds('idea', 'note', 'question', 'event', 'idea'), createdTasks: 3 },
      'Saved. I added 3 tasks and kept 2 ideas, 1 note, 1 question and 1 event in your inbox.'],
    [{ status: 'processed', items: [], createdTasks: 1 }, 'Saved. I added 1 task.'],
    [{ status: 'processed', items: kinds('idea', 'note', 'question'), createdTasks: 0 }, 'Saved. I kept 3 items in your inbox.'],
    [{ status: 'processed', items: kinds('idea'), createdTasks: 0 }, 'Saved. I kept 1 idea in your inbox.'],
    [{ status: 'processed', items: kinds('question', 'question'), createdTasks: 0 }, 'Saved. I kept 2 questions in your inbox.'],
    [{ status: 'processed', items: kinds('task'), createdTasks: 0 }, 'Saved. I kept 1 item in your inbox.'],
  ];
  for (const [input, sentence] of cases) assert.equal(summarize(input), sentence, JSON.stringify(input));
});

test('an absurd duration from the model is capped at eight hours', () => {
  assert.equal(one({ duration_minutes: 1e12 }).fields.duration_minutes, 480);
  assert.equal(one({ duration_minutes: 1e12 }).fields.min_chunk_minutes, 60);
  assert.equal(one({ duration_minutes: 480 }).fields.duration_minutes, 480);
  const start = Date.UTC(2030, 0, 8, 15);
  assert.equal(one({ kind: 'event', start: '2030-01-08T15:00', duration_minutes: 1e12 }).fields.end_ts, start + 480 * MIN);
});

test('a date that is not a full local date and time is treated as not given', () => {
  for (const deadline of ['5', '2030', '2030-01-10', '2030-01-10T17:00Z', '2030-01-10T17:00+02:00', 'Friday 17:00', 42]) {
    const item = one({ deadline, stated: ['deadline'] });
    assert.equal(item.fields.deadline_ts, null, String(deadline));
    assert.equal(item.kind, 'task', 'the item itself is kept');
  }
  assert.equal(one({ deadline: '2030-01-10T17:00:30' }).fields.deadline_ts, Date.UTC(2030, 0, 10, 17, 0, 30));
  assert.deepEqual(one({ kind: 'event', title: 'Dentist', start: '2030-01-08' }).fields,
    { start_ts: null, end_ts: null, inferred: ['start_ts', 'end_ts'] });
  const start = Date.UTC(2030, 0, 8, 15);
  assert.equal(one({ kind: 'event', start: '2030-01-08T15:00', end: '2030-01-08' }).fields.end_ts, start + 60 * MIN);
});

test('dates far from the time of capture are treated as not given', () => {
  // ctx.local is 2030-01-07T09:30: from a day before to two years after is kept.
  assert.equal(one({ deadline: '2030-01-06T10:00' }).fields.deadline_ts, Date.UTC(2030, 0, 6, 10));
  assert.equal(one({ deadline: '2032-01-06T09:00' }).fields.deadline_ts, Date.UTC(2032, 0, 6, 9));
  assert.equal(one({ deadline: '2030-01-06T09:00' }).fields.deadline_ts, null, 'more than a day before');
  assert.equal(one({ deadline: '2001-01-01T17:00' }).fields.deadline_ts, null);
  assert.equal(one({ deadline: '2035-01-01T17:00' }).fields.deadline_ts, null);
  assert.equal(one({ kind: 'event', start: '1999-01-08T15:00' }).fields.start_ts, null);
  const start = Date.UTC(2030, 0, 8, 15);
  assert.equal(one({ kind: 'event', start: '2030-01-08T15:00', end: '2099-01-08T15:00' }).fields.end_ts, start + 60 * MIN);
});

describe('saying when what was added does not fit', () => {
  const said = (risks, createdTasks = 1, items = []) => summarize({ status: 'processed', items, createdTasks, risks });

  test('a task that will be late is said so', () => {
    assert.equal(said({ late: ['Tax return'], unplaced: [] }), "Saved. I added 1 task. Tax return doesn't fit before its deadline.");
    assert.equal(said({ late: ['Tax return'], unplaced: [] }, 2, [{ kind: 'idea' }]),
      "Saved. I added 2 tasks and kept 1 idea in your inbox. Tax return doesn't fit before its deadline.");
  });

  test('several late tasks are counted', () => {
    assert.equal(said({ late: ['A', 'B'], unplaced: ['C'] }, 3), "Saved. I added 3 tasks. 2 of them don't fit before their deadlines.");
  });

  test('a task with no room is said so', () => {
    assert.equal(said({ late: [], unplaced: ['Paint the fence'] }), "Saved. I added 1 task. I couldn't find time for Paint the fence yet.");
    assert.equal(said({ late: [], unplaced: ['A', 'B'] }, 2), 'Saved. I added 2 tasks. 2 of them have no time planned yet.');
  });

  test('late outranks unplaced', () => {
    assert.equal(said({ late: ['Due soon'], unplaced: ['Someday'] }, 2), "Saved. I added 2 tasks. Due soon doesn't fit before its deadline.");
  });

  test('nothing is added when everything fits', () => {
    assert.equal(said({ late: [], unplaced: [] }), 'Saved. I added 1 task.');
    assert.equal(summarize({ status: 'processed', items: [], createdTasks: 1 }), 'Saved. I added 1 task.', 'no risks given');
  });
});

// ---------- the kind of activity (P4 Task 15) ----------

test('a kind of activity the model names is kept and marked as inferred', () => {
  const item = one({ title: 'Clean the kitchen', category: 'personal', context: 'household' });
  assert.equal(item.fields.context, 'household');
  assert.ok(item.fields.inferred.includes('context'));
  assert.equal(one({ kind: 'idea', commitment: 'tentative', context: 'exercise' }).fields.context, 'exercise');
  // Said by the speaker ("a chore"), it is not a guess.
  assert.ok(!one({ context: 'household', stated: ['title', 'context'] }).fields.inferred.includes('context'));
  assert.equal(EXTRACT_SCHEMA.properties.items.items.properties.context.enum.includes('household'), true);
  assert.equal(EXTRACT_SCHEMA.properties.items.items.required.includes('context'), false, 'optional');
});

test('a kind Flow does not know is dropped', () => {
  for (const context of ['gardening', 'HOUSEHOLD', '', 42, { toString: () => 'household' }, ['household']]) {
    const item = one({ context });
    assert.equal('context' in item.fields, false, String(context));
    assert.equal(item.fields.inferred.includes('context'), false);
  }
});

test('no kind is fine', () => {
  const item = one({});
  assert.equal('context' in item.fields, false);
  assert.deepEqual(one({ kind: 'event', start: '2030-01-08T10:00', context: 'social' }).fields.context, undefined, 'events carry no kind');
  assert.ok(extractionPrompt(ctx).includes('household'));
});
