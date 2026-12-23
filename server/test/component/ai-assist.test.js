// Component: the conversational assistant (/api/ai/assist) against a fake
// Ollama. It can ask a follow-up question, draft a task or a (repeating)
// event, or propose changes to an existing event. Runs in UTC.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from '../support/server.js';
import { startFake } from '../support/fakes.js';
import { startFakeModel } from '../support/fake-model.js';
import { toIcsUtc } from '../../src/ics.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const H = 60 * 60 * 1000;
const DAY = 24 * H;
let server;
let ollama;
let cal;

const today = () => { const d = new Date(clock()); d.setUTCHours(0, 0, 0, 0); return d.getTime(); };
const at = (days, h) => today() + days * DAY + h * H;
const local = (ts) => new Date(ts).toISOString().slice(0, 16); // server runs in UTC
const key = (ts) => new Date(ts).toISOString().slice(0, 10);

/** A full model answer: every field the schema requires, overridden by `fields`. */
const reply = (fields) => ({
  json: {
    message: {
      role: 'assistant',
      content: JSON.stringify({
        action: 'create_task', question: '', title: '', description: '', priority: 'medium', duration_minutes: 30,
        deadline: null, project: null, category: 'work', event_ref: null, start: null, end: null, repeat: 'none',
        repeat_days: [], repeat_interval: 1, repeat_until: null, fixed_time: false, apply_to_series: false, ...fields,
      }),
    },
  },
});
const q = (text) => ({ type: 'question', question: text, spoken: text });
const say = (...turns) => server.api('/ai/assist', {
  method: 'POST',
  body: { messages: turns.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })) },
});
const answer = (fields) => ollama.on('POST /api/chat', reply(fields));
const prompt = () => ollama.calls.at(-1).json.messages[0].content;
const post = (p, body) => server.api(p, { method: 'POST', body });
const del = (p) => server.api(p, { method: 'DELETE' });

before(async () => {
  [ollama, cal] = await Promise.all([startFake(), startFake()]);
  server = await startServer(pinnedClock(clock));
  await clearSeed(server);
  await server.api('/settings', { method: 'PUT', body: { ollama: { url: ollama.url, model: 'test-model' } } });
});
after(async () => {
  await server?.stop();
  await Promise.all([ollama?.stop(), cal?.stop()]);
});
beforeEach(async () => {
  ollama.reset();
  const seen = new Set();
  for (const e of (await server.api('/events')).data) {
    if (e.source_id || (e.series_id && seen.has(e.series_id))) continue;
    seen.add(e.series_id);
    await del(`/events/${e.id}?scope=series`);
  }
});

describe('the conversation', () => {
  test('the whole conversation goes to the model, after a prompt with today, projects and events', async () => {
    for (const p of (await server.api('/projects')).data) await del(`/projects/${p.id}`);
    answer({ action: 'create_task', title: 'Book dentist' });
    const { status, data } = await say('book the dentist', 'Which week?', 'next week');
    assert.equal(status, 200);
    assert.equal(data.type, 'task');
    assert.equal(data.draft.title, 'Book dentist');
    const req = ollama.calls[0].json;
    assert.equal(req.format.properties.action.enum.join(), 'create_task,create_event,update_event,ask,answer');
    assert.deepEqual(req.messages.slice(1), [
      { role: 'user', content: 'book the dentist' },
      { role: 'assistant', content: 'Which week?' },
      { role: 'user', content: 'next week' },
    ]);
    assert.match(prompt(), new RegExp(`Current local date and time: ${key(clock())}`));
    assert.match(prompt(), /Existing projects \(also called sprints\): \(none\)/);
    assert.match(prompt(), /Calendar events \(ref: details\):\n\(none\)/);
    assert.match(prompt(), /planned for tasks, next 7 days:\n\(none\)/);
    assert.doesNotMatch(prompt(), /do NOT use "ask"/);
  });

  test('the model can ask a follow-up question', async () => {
    answer({ action: 'ask', question: ' What time is the meeting? ' });
    assert.deepEqual((await say('meeting with Sam on Friday')).data, q('What time is the meeting?'));
    answer({ action: 'ask', question: '' });
    assert.deepEqual((await say('hmm')).data, q('Could you tell me a bit more?'));
  });

  test('after three questions the model is told to decide, and a further question is an error', async () => {
    answer({ action: 'ask', question: 'And the time?' });
    const { status, data } = await say('a', 'q1', 'b', 'q2', 'c', 'q3', 'd');
    assert.equal(status, 422);
    assert.match(data.error, /still needs more details \(And the time\?\)/);
    assert.match(prompt(), /do NOT use "ask"/);
    answer({ action: 'create_event', title: 'Call', start: null });
    assert.equal((await say('a', 'q1', 'b', 'q2', 'c', 'q3', 'd')).status, 422, 'an event without a time can\'t be asked about either');
  });

  test('a conversation that doesn\'t end with the user, or is malformed, is a 400', async () => {
    const bodies = [
      {}, { messages: [] }, { messages: 'hi' }, { messages: [{ role: 'assistant', content: 'hi' }] },
      { messages: [{ role: 'system', content: 'hi' }] }, { messages: [{ role: 'user', content: '  ' }] },
      { messages: [{ role: 'user', content: 5 }] }, { messages: [null] },
      { messages: [{ role: 'user', content: 'x'.repeat(4001) }] },
      { messages: Array.from({ length: 21 }, () => ({ role: 'user', content: 'hi' })) },
    ];
    for (const body of bodies) assert.equal((await post('/ai/assist', body)).status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(ollama.calls.length, 0);
  });

  test('Ollama errors are 502s', async () => {
    ollama.on('POST /api/chat', { status: 500, body: 'boom' });
    const { status, data } = await say('anything');
    assert.equal(status, 502);
    assert.match(data.error, /^Could not reach the AI model: Ollama responded 500: boom/);
  });
});

describe('creating', () => {
  test('a task, with its project matched like the task capture does', async () => {
    const { data: project } = await post('/projects', { name: 'Launch' });
    answer({ action: 'create_task', title: 'Write deck', duration_minutes: 120, project: 'launch', deadline: local(at(3, 17)), priority: 'high' });
    const { data } = await say('write the launch deck by Thursday');
    assert.deepEqual(data, {
      type: 'task',
      draft: { title: 'Write deck', description: '', priority: 'high', duration_minutes: 120, min_chunk_minutes: 60, deadline_ts: at(3, 17), project_id: project.id, category: 'work' },
      spoken: `I'll add the task “Write deck” in “Launch”, due on ${new Date(at(3, 17)).toLocaleDateString('en-US', { weekday: 'long' })} at 5 PM. Check it and save.`,
    });
    assert.match(prompt(), /Existing projects \(also called sprints\): Launch/);
    await del(`/projects/${project.id}`);
  });

  test('a new project named in conversation is proposed, not created', async () => {
    answer({ action: 'create_task', title: 'Plan offsite', project: 'Offsite 2031' });
    const { data } = await say('plan the offsite for the new Offsite 2031 project');
    assert.equal(data.type, 'task');
    assert.equal(data.draft.project_id, null);
    assert.equal(data.draft.new_project, 'Offsite 2031');
    assert.equal((await server.api('/projects')).data.some((p) => p.name === 'Offsite 2031'), false);
  });

  test('a one-off event', async () => {
    answer({ action: 'create_event', title: 'Lunch with Sam', start: local(at(1, 12)), end: local(at(1, 13) + H / 2) });
    assert.deepEqual((await say('lunch with sam tomorrow at noon')).data, {
      type: 'event',
      draft: { title: 'Lunch with Sam', start_ts: at(1, 12), end_ts: at(1, 13) + H / 2, repeat: null, fixed: false },
      spoken: 'I\'ll add “Lunch with Sam” tomorrow at 12 PM. Check it and save.',
    });
  });

  test('without an end the event lasts duration_minutes, or an hour', async () => {
    answer({ action: 'create_event', title: 'Call', start: local(at(1, 9)), end: null, duration_minutes: 45 });
    assert.equal((await say('call')).data.draft.end_ts, at(1, 9) + 0.75 * H);
    answer({ action: 'create_event', title: '', start: local(at(1, 9)), end: local(at(1, 8)), duration_minutes: -5 });
    const { data } = await say('a quick call tomorrow 9am');
    assert.equal(data.draft.end_ts, at(1, 10), 'an end before the start is ignored');
    assert.equal(data.draft.title, 'a quick call tomorrow 9am');
  });

  test('an event without a time makes the assistant ask for one', async () => {
    answer({ action: 'create_event', title: 'Meeting', start: 'sometime' });
    assert.deepEqual((await say('meeting with Bob')).data, q('When should it happen?'));
  });

  test('repeating events: daily, weekdays, weekly on days, monthly until a date', async () => {
    const base = { action: 'create_event', title: 'Gym', start: local(at(1, 7)), end: local(at(1, 8)) };
    answer({ ...base, repeat: 'daily', repeat_interval: 2 });
    assert.deepEqual((await say('gym every other day')).data.draft.repeat, { freq: 'daily', interval: 2, days: [], until: null });
    answer({ ...base, repeat: 'weekdays', fixed_time: true });
    const weekdays = (await say('gym every weekday at 7, it has to be then')).data.draft;
    assert.deepEqual(weekdays.repeat, { freq: 'weekly', interval: 1, days: ['mon', 'tue', 'wed', 'thu', 'fri'], until: null });
    assert.equal(weekdays.fixed, true);
    answer({ ...base, repeat: 'weekly', repeat_days: ['tue', 'someday', 'thu'], repeat_interval: 'x' });
    assert.deepEqual((await say('gym tuesdays and thursdays')).data.draft.repeat, { freq: 'weekly', interval: 1, days: ['tue', 'thu'], until: null });
    answer({ ...base, repeat: 'monthly', repeat_days: null, repeat_until: '2031-06-30' });
    assert.deepEqual((await say('monthly until june 2031')).data.draft.repeat, { freq: 'monthly', interval: 1, days: [], until: '2031-06-30' });
    answer({ ...base, repeat: 'monthly', repeat_until: 'June' });
    assert.equal((await say('monthly until june')).data.draft.repeat.until, null, 'an unreadable end date means no end');
  });
});

describe('updating events', () => {
  const addEvent = async (body) => (await post('/events', body)).data.event;

  test('the model sees your events with refs, and a move keeps the length', async () => {
    const dentist = await addEvent({ title: 'Dentist', start_ts: at(2, 10), end_ts: at(2, 11) + H / 2 });
    answer({ action: 'update_event', event_ref: 'e1', start: local(at(3, 14)), end: null, title: 'Dentist' });
    const { data } = await say('move the dentist to Thursday 2pm');
    assert.match(prompt(), new RegExp(`E1: "Dentist" \\w{3} ${key(at(2, 0))} 10:00–11:30\\n`));
    assert.equal(data.type, 'update_event');
    assert.equal(data.event.id, dentist.id);
    assert.deepEqual(data.changes, { start_ts: at(3, 14), end_ts: at(3, 15) + H / 2 });
    assert.equal(data.scope, 'this');
  });

  test('rename, a new end, or a new start and end', async () => {
    await addEvent({ title: 'Standup', start_ts: at(1, 9), end_ts: at(1, 10) });
    answer({ action: 'update_event', event_ref: 'E1', title: 'Team standup', end: local(at(1, 9) + H / 2) });
    assert.deepEqual((await say('rename it and make it 30 minutes')).data.changes, { title: 'Team standup', end_ts: at(1, 9) + H / 2 });
    answer({ action: 'update_event', event_ref: 'E1', start: local(at(1, 11)), end: local(at(1, 13)) });
    assert.deepEqual((await say('11 to 1')).data.changes, { start_ts: at(1, 11), end_ts: at(1, 13) });
    answer({ action: 'update_event', event_ref: 'E1', end: local(at(1, 8)) });
    assert.deepEqual((await say('end it before it starts')).data, q('What would you like to change about “Standup”?'));
  });

  test('an unknown ref makes the assistant ask which event', async () => {
    await addEvent({ title: 'Standup', start_ts: at(1, 9), end_ts: at(1, 10) });
    answer({ action: 'update_event', event_ref: 'E9', start: local(at(1, 9)) });
    assert.deepEqual((await say('move my thing')).data, q('Which event do you want to change?'));
    answer({ action: 'update_event', event_ref: null });
    assert.equal((await say('move my thing')).data.question, 'Which event do you want to change?');
  });

  test('repeating events: one occurrence, the whole series, the rule and fixed time', async () => {
    await addEvent({ title: 'Gym', start_ts: at(1, 7), end_ts: at(1, 8), repeat: { freq: 'weekly', days: ['mon', 'wed'] } });
    await addEvent({ title: 'Swim', start_ts: at(1, 18), end_ts: at(1, 19), repeat: { freq: 'daily' }, fixed: true });
    answer({ action: 'update_event', event_ref: 'E1', start: local(at(1, 8)) });
    await say('x');
    assert.match(prompt(), /"Gym" .* \(repeats weekly on mon,wed\)\n/);
    assert.match(prompt(), /"Swim" .* \(repeats daily, fixed time\)\n/);

    const gymRef = prompt().match(/(E\d+): "Gym"/)[1];
    const swimRef = prompt().match(/(E\d+): "Swim"/)[1];
    answer({ action: 'update_event', event_ref: gymRef, start: local(at(1, 8)), repeat: 'unchanged', apply_to_series: false });
    assert.equal((await say('just this once')).data.scope, 'this');
    answer({ action: 'update_event', event_ref: gymRef, start: local(at(1, 8)), repeat: 'unchanged', apply_to_series: true });
    assert.equal((await say('every time')).data.scope, 'series');
    answer({ action: 'update_event', event_ref: gymRef, repeat: 'daily' });
    let res = (await say('make gym daily')).data;
    assert.deepEqual([res.changes, res.scope], [{ repeat: { freq: 'daily', interval: 1, days: [], until: null } }, 'series']);
    answer({ action: 'update_event', event_ref: gymRef, repeat: 'none' });
    assert.deepEqual((await say('stop repeating gym')).data.changes, { repeat: null });
    answer({ action: 'update_event', event_ref: gymRef, repeat: 'yearly', fixed_time: true });
    res = (await say('gym has to be at 7')).data;
    assert.deepEqual([res.changes, res.scope], [{ fixed: true }, 'series']);
    answer({ action: 'update_event', event_ref: swimRef, repeat: 'unchanged', fixed_time: 'yes' });
    assert.equal((await say('swim')).data.type, 'question', 'nothing to change');
    answer({ action: 'update_event', event_ref: swimRef, repeat: 'unchanged', fixed_time: false });
    assert.deepEqual((await say('swim can move')).data.changes, { fixed: false });
  });

  test('fixed_time on a one-off event changes nothing', async () => {
    await addEvent({ title: 'Haircut', start_ts: at(1, 15), end_ts: at(1, 16) });
    answer({ action: 'update_event', event_ref: 'E1', fixed_time: true });
    assert.equal((await say('haircut must be at 3')).data.type, 'question');
  });

  test('synced events are read-only: the assistant says where to change them', async () => {
    const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:s1', 'SUMMARY:Board meeting',
      `DTSTART:${toIcsUtc(at(1, 15))}`, `DTEND:${toIcsUtc(at(1, 16))}`, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    cal.on('GET /work.ics', { headers: { 'Content-Type': 'text/calendar' }, body: ics });
    const { data: added } = await post('/sources', { name: 'Work', url: `${cal.url}/work.ics` });
    answer({ action: 'update_event', event_ref: 'E1', start: local(at(1, 16)) });
    const { data } = await say('move the board meeting');
    assert.match(prompt(), /E1: "Board meeting" .* \(synced from another calendar, read-only\)/);
    assert.deepEqual(data, q('“Board meeting” comes from a synced calendar — change it there and it will update here.'));
    await del(`/sources/${added.source.id}`);
  });
});

describe('speaking the reply', () => {
  test('review B2: what is read out is made by the server from the draft, never the model\'s own sentence', async () => {
    answer({ action: 'create_task', title: 'Call mom', spoken: ' I\'ll add calling your mom, done and saved. ' });
    assert.equal((await say('call mom')).data.spoken, 'I\'ll add the task “Call mom”. Check it and save.');
    answer({ action: 'create_task', title: 'Plan offsite', project: 'Offsite 2031', spoken: 'Saved.' });
    assert.equal((await say('plan the offsite')).data.spoken, 'I\'ll add the task “Plan offsite” in a new project “Offsite 2031”. Check it and save.');
    answer({ action: 'create_event', title: 'Gym', start: local(at(1, 7)), spoken: 'Gym is booked every day forever.' });
    assert.equal((await say('gym tomorrow 7')).data.spoken, 'I\'ll add “Gym” tomorrow at 7 AM. Check it and save.');
    answer({ action: 'create_event', title: 'Standup', start: local(at(1, 9)), repeat: 'daily', spoken: 'x' });
    assert.equal((await say('standup daily')).data.spoken, 'I\'ll add “Standup” tomorrow at 9 AM, repeating. Check it and save.');
    answer({ action: 'ask', question: 'Which day?', spoken: 'ignored for questions' });
    assert.equal((await say('lunch')).data.spoken, 'Which day?');
  });

  test('changes to an event are read out too, with a fallback', async () => {
    await post('/events', { title: 'Dentist', start_ts: at(2, 10), end_ts: at(2, 11) });
    answer({ action: 'update_event', event_ref: 'E1', start: local(at(3, 10)), repeat: 'unchanged' });
    assert.equal((await say('move the dentist')).data.spoken, 'I\'ll change “Dentist”. Check it and save.');
    answer({ action: 'update_event', event_ref: 'E1', start: local(at(3, 10)), repeat: 'unchanged', spoken: 'Deleted the dentist.' });
    assert.equal((await say('move the dentist')).data.spoken, 'I\'ll change “Dentist”. Check it and save.', 'review B2: not the model\'s sentence');
  });

  test('questions about the plan get a spoken answer from the planned work and events', async () => {
    const { data: urgent } = await post('/tasks', { title: 'Tax return', priority: 'high', duration_minutes: 60, deadline_ts: at(5, 17) });
    const { data: chore } = await post('/tasks', { title: 'Water plants', priority: 'low', duration_minutes: 30 });
    answer({ action: 'answer', spoken: ' Tax return this morning, then water the plants. ' });
    const { data } = await say('what\'s my plan?');
    // Review B2: the model's answer is said as its reading, not checked by Flow.
    assert.deepEqual(data, { type: 'answer', answer: 'Tax return this morning, then water the plants.', from: 'model', spoken: 'The model\'s reading, not checked: Tax return this morning, then water the plants.' });
    assert.match(prompt(), new RegExp(`\\w{3} \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}–\\d{2}:\\d{2} Tax return \\(high priority, due \\w{3} ${key(at(5, 0))} 17:00\\)`));
    assert.match(prompt(), /\d{2}:\d{2} Water plants \(low priority\)\n/);
    answer({ action: 'answer', spoken: '' });
    assert.equal((await say('what\'s next?')).data.answer, 'I couldn\'t work that out from your calendar.');
    await del(`/tasks/${urgent.task.id}`);
    await del(`/tasks/${chore.task.id}`);
  });

  test('answers about the plan don\'t count as follow-up questions', async () => {
    answer({ action: 'ask', question: 'Which day?' });
    const turn = (role, content, kind) => ({ role, content, ...(kind ? { kind } : {}) });
    const messages = [
      turn('user', 'plan?'), turn('assistant', 'a1', 'answer'), turn('user', 'next?'), turn('assistant', 'a2', 'answer'),
      turn('user', 'later?'), turn('assistant', 'a3', 'answer'), turn('user', 'add lunch'),
    ];
    const { status, data } = await post('/ai/assist', { messages });
    assert.equal(status, 200);
    assert.equal(data.question, 'Which day?');
    assert.doesNotMatch(prompt(), /do NOT use "ask"/);
    assert.deepEqual(ollama.calls.at(-1).json.messages[2], { role: 'assistant', content: 'a1' }, 'kind is not sent to the model');
    messages[1].kind = 'something';
    messages[3].kind = undefined;
    delete messages[5].kind;
    assert.equal((await post('/ai/assist', { messages })).status, 422, 'anything else counts as a question');
  });
});

describe('a model that fails (Phase 9 E4, against the fake at the HTTP boundary)', () => {
  test('a model that never answers: 502 after the timeout, and the page\'s fallback keeps the words', async () => {
    const model = await startFakeModel();
    const patient = await startServer({ ...pinnedClock(clock), ASSIST_LLM_TIMEOUT_MS: '300' });
    try {
      await patient.api('/settings', { method: 'PUT', body: { ollama: { url: model.url, model: 'test-model' } } });
      const release = model.hold();
      const started = clock();
      const { status, data } = await patient.api('/ai/assist', { method: 'POST', body: { messages: [{ role: 'user', content: 'book the dentist on friday' }] } });
      assert.equal(status, 502);
      assert.match(data.error, /^Could not reach the AI model/);
      assert.ok(clock() - started < 10000);
      await release.arrived;
      release();
      // What the dialog does then (Voice.jsx): the words go to the inbox as they were said.
      const kept = await patient.api('/capture', { method: 'POST', body: { text: 'book the dentist on friday', source: 'assist_fallback', wait_ms: 0 } });
      assert.equal(kept.status, 201);
      assert.equal((await patient.api(`/captures/${kept.data.capture.id}`)).data.text, 'book the dentist on friday');
    } finally {
      await patient.stop();
      await model.close();
    }
  });

  test('a reply of 5 MB, a 500, a body that is not JSON: each a 502, and the server reads no more than the cap', async () => {
    const model = await startFakeModel();
    try {
      await server.api('/settings', { method: 'PUT', body: { ollama: { url: model.url, model: 'test-model' } } });
      for (const fail of [() => model.huge(5 * 1024 * 1024), () => model.status(500), () => model.malformed('body'), () => model.malformed('empty')]) {
        fail();
        const { status } = await say('book the dentist');
        assert.equal(status, 502);
      }
      // Far more than the sockets of any system hold, so what was written shows where the reading stopped.
      model.huge(64 * 1024 * 1024);
      await say('book the dentist');
      assert.ok(model.streamed < 32 * 1024 * 1024, `${model.streamed} of 64 MB written`);
    } finally {
      await server.api('/settings', { method: 'PUT', body: { ollama: { url: ollama.url, model: 'test-model' } } });
      await model.close();
    }
  });
});
