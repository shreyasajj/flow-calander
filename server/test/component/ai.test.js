// Component: AI task capture and speech-to-text, against fake Ollama and
// Whisper servers. The real model is exercised by test/integration/ai.test.js.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../support/server.js';
import { startFake, UNREACHABLE } from '../support/fakes.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

let server;
let ollama;
let whisper;

const chatReply = (content) => ({ json: { message: { role: 'assistant', content } } });
const draft = (fields = {}) => JSON.stringify({
  title: 'Finish pricing deck', description: '', priority: 'high', duration_minutes: 120,
  deadline: null, project: null, category: 'work', ...fields,
});
// The task draft is the dialog's (/ai/assist): a model reply with no other action is a task (review B3).
const aiTask = (text) => server.api('/ai/assist', { method: 'POST', body: { messages: [{ role: 'user', content: text ?? '' }] } });
const transcribe = (body, type = 'audio/webm') => fetch(`${server.url}/api/ai/transcribe`, { method: 'POST', headers: { 'Content-Type': type }, body })
  .then(async (r) => ({ status: r.status, data: await r.json() }));
const setUrls = (o, w) => server.api('/settings', { method: 'PUT', body: { ollama: { url: o, model: 'test-model' }, whisper: { url: w, model: 'small' } } });

before(async () => {
  [ollama, whisper] = await Promise.all([startFake(), startFake()]);
  server = await startServer(pinnedClock(clock));
});
after(async () => {
  await server?.stop();
  await Promise.all([ollama?.stop(), whisper?.stop()]);
});
beforeEach(async () => {
  ollama.reset();
  whisper.reset();
  await setUrls(ollama.url, whisper.url);
});

describe('happy paths', () => {
  test('review B3: the old task route answers a plain refusal and never reaches the model', async () => {
    const r = await server.api('/ai/task', { method: 'POST', body: { text: 'call mum' } });
    assert.deepEqual([r.status, r.data.code], [410, 'gone']);
    assert.match(r.data.error, /^This version of Flow no longer drafts a task this way/);
    assert.equal(ollama.calls.length, 0);
  });

  test('text becomes a task draft; the model gets the schema, the text and today\'s date', async () => {
    ollama.on('POST /api/chat', chatReply(draft()));
    const { status, data } = await aiTask('finish the pricing deck, two hours, high priority');
    assert.equal(status, 200);
    assert.deepEqual(data.draft, {
      title: 'Finish pricing deck', description: '', priority: 'high', duration_minutes: 120,
      min_chunk_minutes: 60, deadline_ts: null, project_id: null, category: 'work',
    });
    const req = ollama.calls[0].json;
    assert.equal(req.model, 'test-model');
    assert.equal(req.stream, false);
    for (const field of ['title', 'description', 'priority', 'duration_minutes', 'deadline', 'project', 'category']) assert.ok(req.format.required.includes(field), field);
    assert.equal(req.messages[1].content, 'finish the pricing deck, two hours, high priority');
    assert.match(req.messages[0].content, new RegExp(`Current local date and time: ${new Date(clock()).toISOString().slice(0, 10)}`));
  });

  test('durations are rounded to 15 minutes and deadlines parsed', async () => {
    ollama.on('POST /api/chat', chatReply(draft({ duration_minutes: 100, deadline: '2030-01-10T17:00', category: 'personal' })));
    const { data } = await aiTask('something');
    assert.equal(data.draft.duration_minutes, 105);
    assert.equal(data.draft.deadline_ts, Date.UTC(2030, 0, 10, 17)); // server runs in UTC
    assert.equal(data.draft.category, 'personal');
  });

  test('a named project is matched; a new one is only proposed', async () => {
    const { data: existing } = await server.api('/projects', { method: 'POST', body: { name: 'Launch' } });
    ollama.on('POST /api/chat', chatReply(draft({ project: 'launch' })));
    const matched = (await aiTask('for the launch')).data.draft;
    assert.equal(matched.project_id, existing.id);
    assert.equal('new_project' in matched, false);
    ollama.on('POST /api/chat', chatReply(draft({ project: `  Q3 Sprint ${'x'.repeat(100)}` })));
    const { data } = await aiTask('for the q3 sprint');
    assert.equal(data.draft.project_id, null);
    assert.equal(data.draft.new_project, `Q3 Sprint ${'x'.repeat(70)}`, 'trimmed, at most 80 characters');
    assert.equal((await server.api('/projects')).data.some((p) => p.name.startsWith('Q3 Sprint')), false, 'nothing is created before the task is saved');
  });

  test('a finished project of that name is not matched: a new one is proposed (review H2)', async () => {
    const { data: old } = await server.api('/projects', { method: 'POST', body: { name: 'Harvest' } });
    await server.api(`/projects/${old.id}`, { method: 'PATCH', body: { status: 'done' } });
    ollama.on('POST /api/chat', chatReply(draft({ project: 'harvest' })));
    const { data } = await aiTask('for the harvest');
    assert.equal(data.draft.project_id, null);
    assert.equal(data.draft.new_project, 'harvest');
  });

  test('JSON wrapped in chatter is still understood', async () => {
    ollama.on('POST /api/chat', chatReply(`Sure! Here is the task:\n${draft({ title: 'Book dentist' })}\nAnything else?`));
    assert.equal((await aiTask('book the dentist')).data.draft.title, 'Book dentist');
  });

  test('the connection test lists the installed models', async () => {
    ollama.on('GET /api/tags', { json: { models: [{ name: 'qwen2.5:0.5b' }, { name: 'llama3.2:latest' }] } });
    assert.deepEqual((await server.api('/ai/test', { method: 'POST' })).data, { ok: true, models: ['qwen2.5:0.5b', 'llama3.2:latest'] });
  });

  test('audio is forwarded to Whisper and the transcript returned', async () => {
    whisper.on('POST /v1/audio/transcriptions', { json: { text: '  book the dentist  ' } });
    const { status, data } = await transcribe(Buffer.alloc(2000, 1), 'audio/mp4');
    assert.equal(status, 200);
    assert.deepEqual(data, { text: 'book the dentist' });
    const form = whisper.calls[0].text;
    assert.match(form, /name="file"; filename="speech\.m4a"/);
    assert.match(form, /name="model"\r\n\r\nsmall/);
  });

  test('the Whisper test lists models, or passes for servers without /v1/models', async () => {
    whisper.on('GET /v1/models', { json: { data: [{ id: 'Systran/faster-whisper-small' }] } });
    assert.deepEqual((await server.api('/ai/whisper-test', { method: 'POST' })).data, { ok: true, models: ['Systran/faster-whisper-small'] });
    whisper.reset();
    assert.deepEqual((await server.api('/ai/whisper-test', { method: 'POST' })).data, { ok: true, models: [] });
  });
});

describe('unhappy paths', () => {
  test('empty text is a 400 and never reaches the model', async () => {
    for (const text of ['', '   ', undefined]) assert.equal((await aiTask(text)).status, 400);
    assert.equal(ollama.calls.length, 0);
  });

  test('an Ollama error is a 502 with the reason', async () => {
    ollama.on('POST /api/chat', { status: 500, json: { error: 'model "test-model" not found, try pulling it first' } });
    const { status, data } = await aiTask('anything');
    assert.equal(status, 502);
    assert.match(data.error, /^Could not reach the AI model: Ollama responded 500: .*not found/);
  });

  test('a reply that is not JSON is a 502', async () => {
    ollama.on('POST /api/chat', chatReply('I am not sure what you mean.'));
    const { status, data } = await aiTask('anything');
    assert.equal(status, 502);
    assert.match(data.error, /Model did not return valid JSON/);
  });

  test('nonsense values from the model fall back to safe defaults', async () => {
    ollama.on('POST /api/chat', chatReply(draft({ title: '', priority: 'urgent!!', duration_minutes: 'a while', deadline: 'someday', category: 'hobby' })));
    const { status, data } = await aiTask('do the thing soon');
    assert.equal(status, 200);
    assert.deepEqual(data.draft, {
      title: 'do the thing soon', description: '', priority: 'medium', duration_minutes: 30,
      min_chunk_minutes: 30, deadline_ts: null, project_id: null, category: 'work',
    });
  });

  test('an unreachable Ollama is a 502, for capture and for the connection test', async () => {
    await setUrls(UNREACHABLE, whisper.url);
    assert.equal((await aiTask('anything')).status, 502);
    const test = await server.api('/ai/test', { method: 'POST' });
    assert.equal(test.status, 502);
    assert.equal(test.data.ok, false);
  });

  test('transcription without audio is a 400', async () => {
    const { status, data } = await transcribe(Buffer.alloc(0));
    assert.equal(status, 400);
    assert.equal(data.error, 'No audio received');
    assert.equal(whisper.calls.length, 0);
  });

  test('transcription without a Whisper server configured explains what to set', async () => {
    await setUrls(ollama.url, '');
    const { status, data } = await transcribe(Buffer.alloc(2000, 1));
    assert.equal(status, 502);
    assert.match(data.error, /No Whisper server configured/);
  });

  test('Whisper errors and empty transcripts are 502s', async () => {
    whisper.on('POST /v1/audio/transcriptions', { status: 500, body: 'CUDA out of memory' });
    let res = await transcribe(Buffer.alloc(2000, 1));
    assert.equal(res.status, 502);
    assert.match(res.data.error, /Whisper server responded 500: CUDA out of memory/);

    whisper.on('POST /v1/audio/transcriptions', { json: { text: '   ' } });
    res = await transcribe(Buffer.alloc(2000, 1));
    assert.equal(res.status, 502);
    assert.equal(res.data.error, 'Whisper returned an empty transcript');
  });

  test('the Whisper test fails clearly when unset or unreachable', async () => {
    await setUrls(ollama.url, '');
    let res = await server.api('/ai/whisper-test', { method: 'POST' });
    assert.deepEqual([res.status, res.data.error], [502, 'No Whisper URL set']);
    await setUrls(ollama.url, UNREACHABLE);
    res = await server.api('/ai/whisper-test', { method: 'POST' });
    assert.equal(res.status, 502);
    assert.match(res.data.error, /^Could not reach http:\/\/127\.0\.0\.1:9/);
  });
});

describe('spoken replies (text-to-speech)', () => {
  const speak = (body) => fetch(`${server.url}/api/ai/speech`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, type: r.headers.get('content-type'), bytes: Buffer.from(await r.arrayBuffer()) }));

  test('text is read aloud by the Whisper server, with the default Kokoro voice', async () => {
    // Blank fields in Settings mean "use the default".
    await server.api('/settings', { method: 'PUT', body: { whisper: { url: whisper.url, model: 'small', ttsModel: '', ttsVoice: '' } } });
    whisper.on('POST /v1/audio/speech', { headers: { 'Content-Type': 'audio/mpeg' }, body: 'MP3DATA' });
    const res = await speak({ text: '  You have gym at 7.  ' });
    assert.deepEqual([res.status, res.type, res.bytes.toString()], [200, 'audio/mpeg', 'MP3DATA']);
    assert.deepEqual(whisper.calls[0].json, {
      model: 'speaches-ai/Kokoro-82M-v1.0-ONNX', voice: 'af_heart', input: 'You have gym at 7.', response_format: 'mp3',
    });
  });

  test('the model and voice come from settings; a reply without a type is taken as MP3', async () => {
    await server.api('/settings', { method: 'PUT', body: { whisper: { url: whisper.url, model: 'small', ttsModel: 'tts-1', ttsVoice: 'nova' } } });
    whisper.on('POST /v1/audio/speech', { body: 'AUDIO' });
    const res = await speak({ text: 'hi' });
    assert.equal(res.status, 200);
    assert.match(res.type, /^audio\/mpeg/);
    assert.deepEqual([whisper.calls[0].json.model, whisper.calls[0].json.voice], ['tts-1', 'nova']);
  });

  test('missing or overlong text is a 400 and never reaches the server', async () => {
    for (const body of [{}, { text: '   ' }, { text: 5 }, { text: 'x'.repeat(2001) }]) {
      assert.equal((await speak(body)).status, 400, JSON.stringify(body).slice(0, 40));
    }
    assert.equal(whisper.calls.length, 0);
  });

  test('no Whisper server, or a text-to-speech error, is a 502 with the reason', async () => {
    whisper.on('POST /v1/audio/speech', { status: 404, body: 'model not installed' });
    let res = await speak({ text: 'hi' });
    assert.equal(res.status, 502);
    assert.equal(JSON.parse(res.bytes).error, 'Text-to-speech responded 404: model not installed');
    whisper.on('POST /v1/audio/speech', { status: 500 });
    res = await speak({ text: 'hi' });
    assert.equal(JSON.parse(res.bytes).error, 'Text-to-speech responded 500');
    await setUrls(ollama.url, '');
    res = await speak({ text: 'hi' });
    assert.equal(res.status, 502);
    assert.match(JSON.parse(res.bytes).error, /No Whisper server configured/);
  });
});

describe('happy paths: formats and defaults', () => {
  test('each audio format keeps its file extension for Whisper', async () => {
    whisper.on('POST /v1/audio/transcriptions', { json: { text: 'hi' } });
    for (const [type, ext] of [['audio/mpeg', 'mp3'], ['audio/wav', 'wav'], ['audio/ogg', 'ogg'], ['audio/webm', 'webm']]) {
      await transcribe(Buffer.alloc(100, 1), type);
      assert.match(whisper.calls.at(-1).text, new RegExp(`filename="speech\\.${ext}"`), type);
    }
  });

  test('audio sent without a content type is treated as WebM', async () => {
    whisper.on('POST /v1/audio/transcriptions', { json: { text: 'hi' } });
    const res = await fetch(`${server.url}/api/ai/transcribe`, { method: 'POST', body: new Uint8Array(100) });
    assert.equal(res.status, 200);
    assert.match(whisper.calls[0].text, /filename="speech\.webm"/);
    assert.match(whisper.calls[0].text, /Content-Type: audio\/webm/i);
  });

  test('a transcript in a "transcription" field is understood', async () => {
    whisper.on('POST /v1/audio/transcriptions', { json: { transcription: ' call mum ' } });
    assert.deepEqual((await transcribe(Buffer.alloc(100, 1))).data, { text: 'call mum' });
  });

  test('the Whisper test understands model lists in the "models" format', async () => {
    whisper.on('GET /v1/models', { json: { models: [{ name: 'small' }, { id: 'tiny' }, {}] } });
    assert.deepEqual((await server.api('/ai/whisper-test', { method: 'POST' })).data, { ok: true, models: ['small', 'tiny'] });
    whisper.on('GET /v1/models', { json: {} });
    assert.deepEqual((await server.api('/ai/whisper-test', { method: 'POST' })).data, { ok: true, models: [] });
    whisper.on('GET /v1/models', { body: 'not json' });
    assert.deepEqual((await server.api('/ai/whisper-test', { method: 'POST' })).data, { ok: true, models: [] });
  });

  test('the Ollama connection test passes with no models installed', async () => {
    ollama.on('GET /api/tags', { json: {} });
    assert.deepEqual((await server.api('/ai/test', { method: 'POST' })).data, { ok: true, models: [] });
  });

  test('with no projects yet, the model is told there are none', async () => {
    for (const p of (await server.api('/projects')).data) await server.api(`/projects/${p.id}`, { method: 'DELETE' });
    ollama.on('POST /api/chat', chatReply(draft()));
    await aiTask('water the plants');
    assert.match(ollama.calls[0].json.messages[0].content, /Existing projects \(also called sprints\): \(none\)\./);
  });

  test('empty Ollama and Whisper settings fall back to the server defaults', async () => {
    const own = await startServer({ ...pinnedClock(clock), OLLAMA_URL: ollama.url, OLLAMA_MODEL: 'env-model', WHISPER_MODEL: 'env-whisper' });
    try {
      await own.api('/settings', { method: 'PUT', body: { ollama: { url: '', model: '' }, whisper: { url: whisper.url, model: '' } } });
      ollama.on('POST /api/chat', chatReply(draft()));
      whisper.on('POST /v1/audio/transcriptions', { json: { text: 'hi' } });
      assert.equal((await own.api('/ai/assist', { method: 'POST', body: { messages: [{ role: 'user', content: 'x' }] } })).status, 200);
      assert.equal(ollama.calls[0].json.model, 'env-model');
      await fetch(`${own.url}/api/ai/transcribe`, { method: 'POST', headers: { 'Content-Type': 'audio/webm' }, body: new Uint8Array(100) });
      assert.match(whisper.calls[0].text, /name="model"\r\n\r\nenv-whisper/);
    } finally {
      await own.stop();
    }
  });
});

describe('unhappy paths: terse servers', () => {
  test('an Ollama error without a body still reports the status', async () => {
    ollama.on('POST /api/chat', { status: 500, body: '' });
    const { status, data } = await aiTask('anything');
    assert.deepEqual([status, data.error], [502, 'Could not reach the AI model: Ollama responded 500']);
  });

  test('an Ollama reply without a message is a 502', async () => {
    ollama.on('POST /api/chat', { json: {} });
    assert.equal((await aiTask('anything')).status, 502);
  });

  test('the Ollama connection test reports an error status', async () => {
    ollama.on('GET /api/tags', { status: 404, body: '' });
    const res = await server.api('/ai/test', { method: 'POST' });
    assert.deepEqual([res.status, res.data.error], [502, 'Ollama responded 404']);
  });

  test('a Whisper error without a body still reports the status', async () => {
    whisper.on('POST /v1/audio/transcriptions', { status: 503, body: '' });
    const res = await transcribe(Buffer.alloc(100, 1));
    assert.deepEqual([res.status, res.data.error], [502, 'Whisper server responded 503']);
  });

  test('a Whisper reply with no transcript at all is a 502', async () => {
    whisper.on('POST /v1/audio/transcriptions', { json: {} });
    const res = await transcribe(Buffer.alloc(100, 1));
    assert.deepEqual([res.status, res.data.error], [502, 'Whisper returned an empty transcript']);
  });
});
