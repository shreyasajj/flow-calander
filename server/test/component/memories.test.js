// Component: what the owner says to remember, over HTTP on a real server (Phase 9 Task 6): the routes'
// contract; "remember that …" through /api/say, /api/capture and an hour-old capture alike; never from
// shared text; an inbox note kept; deleted, found again by undo; a project's deletion lets go of its
// memories; reading writes nothing (AS12). The model is down throughout: none of it needs one.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed } from '../support/server.js';
import { UNREACHABLE } from '../support/fakes.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

let server;
const send = (method, p, body) => server.api(p, { method, body });
const look = (sql, ...args) => {
  const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
  try {
    return db.prepare(sql).all(...args);
  } finally {
    db.close();
  }
};
const revision = async () => (await server.api('/revision')).data.revision;
const counts = () => look("SELECT (SELECT COUNT(*) FROM memories) AS m, (SELECT COUNT(*) FROM journal) AS j, (SELECT COUNT(*) FROM captures) AS c, (SELECT COUNT(*) FROM kv WHERE key != 'said_context') AS k")[0];

before(async () => {
  server = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'memories-secret' });
  await clearSeed(server);
  assert.equal((await send('PUT', '/settings', { ollama: { url: UNREACHABLE, model: 'none' } })).status, 200);
});
after(async () => {
  await server?.stop();
});

describe('the routes', () => {
  test('add, list, find, change, delete and forget: each as its contract says', async () => {
    const added = await send('POST', '/memories', { text: '  The stopcock is under the sink  ', kind: 'note' });
    assert.equal(added.status, 200);
    const { memory, journal } = added.data;
    assert.deepEqual(Object.keys(memory).sort(), ['created_at', 'id', 'kind', 'project_id', 'source', 'text', 'updated_at']);
    assert.deepEqual([memory.text, memory.kind, memory.source, journal.summary], ['The stopcock is under the sink', 'note', 'typed', 'A note remembered']);
    assert.equal((await send('POST', '/memories', { text: '' })).status, 400);
    assert.equal((await send('POST', '/memories', { text: 'x', project_id: 'nope' })).data.fields.project_id, 'invalid');
    const list = await send('GET', '/memories');
    assert.equal(list.data.memories[0].id, memory.id);
    assert.ok(list.data.count >= 1);
    assert.deepEqual((await send('GET', '/memories?q=stopcock')).data.memories.map((m) => m.id), [memory.id]);
    assert.equal((await send('GET', '/memories?limit=x')).status, 400);
    assert.equal((await send('GET', '/memories?q=x&limit=50')).status, 400);
    const changed = await send('PATCH', `/memories/${memory.id}`, { kind: 'decision' });
    assert.deepEqual([changed.data.memory.kind, changed.data.journal.summary], ['decision', 'A remembered decision changed']);
    assert.equal((await send('PATCH', `/memories/${memory.id}`, { kind: 'decision' })).data.journal, null, 'the same values write nothing');
    assert.equal((await send('PATCH', '/memories/nope', {})).status, 404);
    const deleted = await send('DELETE', `/memories/${memory.id}`);
    assert.deepEqual([deleted.data.ok, deleted.data.journal.summary], [true, 'A remembered decision deleted']);
    assert.equal((await send('GET', '/memories?q=stopcock')).data.count, 0, 'a deleted memory is not found');
    const undone = await send('POST', `/journal/${deleted.data.journal.id}/undo`);
    assert.equal(undone.status, 200);
    assert.equal((await send('GET', '/memories?q=stopcock')).data.count, 1, 'undone, it is (S-26)');
    const forgot = await send('DELETE', `/memories/${memory.id}?forget=1`);
    assert.equal(forgot.data.journal.summary, 'Something remembered was forgotten for good');
    assert.equal((await send('DELETE', `/memories/${memory.id}`)).status, 404);
    assert.equal(look("SELECT COUNT(*) AS n FROM journal_changes WHERE tbl = 'memories' AND row_id = ?", memory.id)[0].n, 0);
  });

  test('AS12: reading writes nothing and moves no revision', async () => {
    await send('POST', '/memories', { text: 'the gate code is 4471' });
    const [r, c] = [await revision(), counts()];
    await send('GET', '/memories');
    await send('GET', '/memories?q=gate');
    await send('GET', '/memories?q=nothing+like+it');
    assert.deepEqual([await revision(), counts()], [r, c]);
  });
});

describe('"remember that …" on every path', () => {
  test('the same words through /say, /capture and a capture said an hour ago: one memory each time, the same reply', async () => {
    const replies = [];
    for (const [route, body] of [['/say', { text: 'Remember that the van is booked for Saturday.', source: 'voice' }],
      ['/capture', { text: 'Remember that the van key is with Ann.', source: 'app' }],
      ['/capture', { text: 'Remember that the van needs fuel first.', source: 'offline', captured_at: clock() - 60 * 60 * 1000 }]]) {
      const before = counts().m;
      const out = await send('POST', route, body);
      assert.equal(out.status, 200, route);
      assert.equal(counts().m, before + 1, route);
      replies.push([out.data.spoken, out.data.results[0].type, out.data.results[0].action, out.data.results[0].kind, out.data.results[0].data.journal.summary, out.data.results[0].data.journal.undoable]);
    }
    // The line rides with the memory, so the dialog can offer Undo beside the answer (Task 11).
    assert.deepEqual(replies, Array(3).fill(['Remembered.', 'memory', 'created', 'note', 'A note remembered', true]));
    const said = look("SELECT text, source FROM memories WHERE text LIKE 'the van%' ORDER BY created_at");
    assert.deepEqual(said, [{ text: 'the van is booked for Saturday.', source: 'said' }, { text: 'the van key is with Ann.', source: 'typed' }, { text: 'the van needs fuel first.', source: 'typed' }]);
    const decided = await send('POST', '/say', { text: 'I decided that we rent the bigger van' });
    assert.equal(decided.data.spoken, 'Remembered as a decision.');
    // Decision 3 (taken by default): a need kept as a memory says it is not a task, and no task is made.
    const tasks = look('SELECT COUNT(*) AS n FROM tasks')[0].n;
    for (const text of ['Remember that I need to renew the passport', 'remember that I have to call the bank back', "Remember that I must feed the ferns"]) {
      assert.equal((await send('POST', '/say', { text })).data.spoken, 'Remembered. It is not a task.', text);
    }
    assert.equal(look('SELECT COUNT(*) AS n FROM tasks')[0].n, tasks);
    assert.equal((await send('POST', '/say', { text: 'remember that' })).data.spoken, 'Say ‘remember that’ and then what to keep.');
    const long = await send('POST', '/say', { text: `remember that ${'word '.repeat(500)}`, wait_ms: 0 });
    assert.deepEqual([long.status, long.data.spoken], [201, 'That is too long to remember whole, so I kept it as a thought.']);
  });

  test('from source share it is a thought', async () => {
    const before = counts().m;
    const shared = await send('POST', '/capture', { text: 'Remember that the meeting moved to Tuesday', source: 'share', wait_ms: 0 });
    assert.equal(shared.status, 201);
    const viaSay = await send('POST', '/say', { text: 'Remember that the shared quote is here', source: 'share', wait_ms: 0 });
    assert.equal(viaSay.status, 201);
    assert.equal(counts().m, before);
  });

  test('an inbox note remembered: the item is applied in the same act, and one undo gives both back', async () => {
    const db = new Database(path.join(server.dataDir, 'flow.db'));
    try {
      db.prepare("INSERT INTO captures (id, text, source, status, attempts, bad_outputs, next_attempt_at, created_at, kind) VALUES ('cap-n', 'ann has the key', 'app', 'processed', 1, 0, 1, 1, 'capture')").run();
      db.prepare("INSERT INTO capture_items (id, capture_id, position, kind, title, detail, fields, status, created_at) VALUES ('item-n', 'cap-n', 0, 'note', 'Ann has the key', '', '{}', 'open', 1)").run();
    } finally {
      db.close();
    }
    const kept = await send('POST', '/memories', { item_id: 'item-n' });
    assert.deepEqual([kept.data.memory.text, kept.data.memory.source], ['Ann has the key', 'inbox']);
    assert.equal(look("SELECT status FROM capture_items WHERE id = 'item-n'")[0].status, 'applied');
    const item = (await send('GET', '/captures/cap-n')).data.items[0];
    assert.deepEqual([item.status, item.entity_type ?? item.entity?.type], ['applied', 'memory']);
    assert.equal((await send('POST', `/journal/${kept.data.journal.id}/undo`)).status, 200);
    assert.equal(look("SELECT status FROM capture_items WHERE id = 'item-n'")[0].status, 'open');
    assert.equal(look('SELECT COUNT(*) AS n FROM memories WHERE id = ?', kept.data.memory.id)[0].n, 0);
  });

  test('a project deleted releases its memories, and the undo files them again', async () => {
    const project = (await send('POST', '/projects', { name: 'Kitchen' })).data;
    const { memory } = (await send('POST', '/memories', { text: 'tiles from the yard', project_id: project.id })).data;
    const gone = await send('DELETE', `/projects/${project.id}`);
    assert.equal(look('SELECT project_id FROM memories WHERE id = ?', memory.id)[0].project_id, null);
    assert.equal((await send('POST', `/journal/${gone.data.journal.id}/undo`)).status, 200);
    assert.equal(look('SELECT project_id FROM memories WHERE id = ?', memory.id)[0].project_id, project.id);
    // Deleted with the project gone since: it comes back with no project, and the note holds none of its words.
    const deleted = (await send('DELETE', `/memories/${memory.id}`)).data;
    await send('DELETE', `/projects/${project.id}`);
    const back = await send('POST', `/journal/${deleted.journal.id}/undo`);
    assert.equal(look('SELECT project_id FROM memories WHERE id = ?', memory.id)[0].project_id, null);
    assert.deepEqual(back.data.notes, ['Something remembered came back without its project, which was deleted since.']);
  });
});

describe('a capture named when remembering (review L4)', () => {
  test('one that is not a string, or not a thought of the inbox, is refused with 400 and writes nothing', async () => {
    const before = look('SELECT COUNT(*) AS n FROM memories')[0].n;
    for (const bad of [5, 'nope']) {
      const r = await send('POST', '/memories', { text: 'Some words to keep', capture_id: bad });
      assert.deepEqual([r.status, r.data.code, r.data.fields], [400, 'invalid', { capture_id: 'invalid' }]);
    }
    assert.equal(look('SELECT COUNT(*) AS n FROM memories')[0].n, before);
  });
});

describe('a page after the last one seen (review L8)', () => {
  test('before and before_id read on from that memory; before alone as before; before_id alone is refused', async () => {
    for (const t of ['tie alpha', 'tie bravo', 'tie charlie']) await send('POST', '/memories', { text: t });
    const first = await send('GET', '/memories?limit=1');
    const last = first.data.memories[0];
    const next = await send('GET', `/memories?limit=1&before=${last.created_at}&before_id=${encodeURIComponent(last.id)}`);
    assert.equal(next.status, 200);
    assert.notEqual(next.data.memories[0].id, last.id);
    assert.ok(next.data.memories[0].created_at <= last.created_at);
    assert.equal((await send('GET', `/memories?before=${last.created_at}`)).status, 200);
    assert.equal((await send('GET', `/memories?before_id=${encodeURIComponent(last.id)}`)).status, 400);
  });
});

describe('the page searches as it is typed (review M6)', () => {
  test('the last word, typed but not ended, is the start of a word; a word ended by a space is whole; small words do not count', async () => {
    await send('POST', '/memories', { text: 'The water meter is behind the hall cupboard.' });
    const count = async (q) => (await send('GET', `/memories?q=${encodeURIComponent(q)}`)).data.count;
    assert.equal(await count('met'), 1, 'mid-word');
    assert.equal(await count('water met'), 1);
    assert.equal(await count('cupb'), 1);
    assert.equal(await count('met '), 0, 'a word ended is whole');
    assert.equal(await count('meters'), 1, 'by stem, as before');
    assert.equal(await count('th'), 0, 'a small word of the text is not reached by its start');
    const said = await send('POST', '/say', { text: 'what do I know about the met' });
    assert.equal(said.data.spoken, 'Nothing remembered matches that.', 'a search said is by whole words');
  });
});

describe('what the server says about itself (Task 10)', () => {
  test('a search that finds nothing is counted, and its words are in no reply, table or log line', async () => {
    const status = async () => (await server.api('/status')).data.memory;
    const before = await status();
    assert.deepEqual(Object.keys(before).sort(), ['count', 'misses', 'searches']);
    await send('POST', '/memories', { text: 'The meter reader comes in March.' });
    const word = 'quixotic-marmalade-4417';
    const missed = await send('GET', `/memories?q=${word}`);
    assert.equal(missed.data.count, 0);
    assert.ok(!JSON.stringify(missed.data).includes(word));
    await send('GET', '/memories?q=meter');
    const said = await send('POST', '/say', { text: `what do I know about ${word}` });
    assert.equal(said.data.spoken, 'Nothing remembered matches that.');
    const after = await status();
    // Review M6: only the search said counts; the page's searches, typed a letter at a time, do not.
    assert.deepEqual([after.searches - before.searches, after.misses - before.misses, after.count - before.count], [1, 1, 1]);
    assert.ok(!JSON.stringify(await server.api('/status')).includes(word));
    assert.ok(!server.logs.join('').includes(word), 'no log line');
    // The sentence asked is the command row's own text (the owner's words, as any sentence); no other table holds the words.
    const tables = look("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'captures'").map((t) => t.name);
    for (const t of tables) assert.ok(!JSON.stringify(look(`SELECT * FROM "${t}"`)).includes(word), t);
    assert.deepEqual(look('SELECT COUNT(*) AS n FROM captures WHERE text LIKE ?', `%${word}%`), [{ n: 1 }]);
  });

  test('the status says whether the model\'s address is on the network; what is sent is the manifest', async () => {
    assert.equal((await server.api('/status')).data.ai.address_local, true, '127.0.0.1');
    assert.equal((await send('PUT', '/settings', { ollama: { url: 'https://models.example.com', model: 'none' } })).status, 200);
    assert.equal((await server.api('/status')).data.ai.address_local, false);
    const sent = await server.api('/ai/sent');
    assert.equal(sent.status, 200);
    const { PROMPTS, NEVER } = await import('../../src/prompt-manifest.js');
    assert.deepEqual(sent.data, {
      prompts: Object.entries(PROMPTS).map(([id, p]) => ({ id, said: p.said, holds: p.items })),
      never: NEVER, address_local: false, speech_local: null,
    });
    // Review M7: the speech address is judged too, so no page says nothing leaves when speech does.
    assert.equal((await send('PUT', '/settings', { whisper: { url: 'https://speech.example.com' } })).status, 200);
    assert.equal((await server.api('/ai/sent')).data.speech_local, false);
    assert.equal((await send('PUT', '/settings', { whisper: { url: 'http://192.168.1.20:8000' } })).status, 200);
    assert.equal((await server.api('/ai/sent')).data.speech_local, true);
    assert.equal((await send('PUT', '/settings', { whisper: { url: '' } })).status, 200);
    assert.equal((await server.api('/ai/sent', { auth: false })).status, 401);
    assert.equal((await send('PUT', '/settings', { ollama: { url: UNREACHABLE, model: 'none' } })).status, 200);
  });
});

describe('reading writes nothing (AS12)', () => {
  test('a search, "what do I know", "what was I working on" and "what is open" store their command row and nothing else; only "command" on a thought stores nothing at all', async () => {
    const everything = () => look("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('captures', 'kv') ORDER BY name")
      .map(({ name }) => [name, look(`SELECT * FROM "${name}" ORDER BY rowid`)]);
    const before = everything();
    const rev = await revision();
    const captures = look('SELECT COUNT(*) AS n FROM captures')[0].n;
    await send('GET', '/memories');
    await send('GET', '/memories?q=meter');
    for (const text of ['what do I know about the meter', 'what was I working on today', 'what is open']) assert.equal((await send('POST', '/say', { text })).status, 200, text);
    assert.equal(look('SELECT COUNT(*) AS n FROM captures')[0].n, captures + 3);
    const thought = await send('POST', '/say', { text: 'buy oat milk on the way home', only: 'command' });
    assert.deepEqual(thought.data, { ok: true, not_command: true, capture: null, results: [], spoken: '' });
    assert.equal(look('SELECT COUNT(*) AS n FROM captures')[0].n, captures + 3, 'nothing stored');
    assert.deepEqual(everything(), before);
    assert.equal(await revision(), rev);
    const odd = await send('POST', '/say', { text: 'buy oat milk', only: 'commands' });
    assert.deepEqual([odd.status, odd.data.code, odd.data.fields], [400, 'invalid_request', { only: 'invalid' }]);
  });
});

describe('searches are counted across a restart (Phase 11, E4)', () => {
  test('a search that finds nothing is counted, and the count is there after a restart on the same data directory', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-memory-counts-'));
    try {
      let own = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'memories-secret' }, { dataDir });
      try {
        await own.api('/memories', { method: 'POST', body: { text: 'The bins go out on Tuesday.' } });
        for (const text of ['what do I know about the bins', 'what do I know about the zeppelin']) assert.equal((await own.api('/say', { method: 'POST', body: { text } })).status, 200, text);
        assert.deepEqual((({ searches, misses }) => ({ searches, misses }))((await own.api('/status')).data.memory), { searches: 2, misses: 1 });
      } finally {
        await own.stop();
      }
      own = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'memories-secret' }, { dataDir });
      try {
        assert.deepEqual((({ searches, misses }) => ({ searches, misses }))((await own.api('/status')).data.memory), { searches: 2, misses: 1 }, 'kept over the restart');
      } finally {
        await own.stop();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('counting moves no revision and leaves no line', async () => {
    const rev = await revision();
    const lines = look('SELECT COUNT(*) AS n FROM journal')[0].n;
    const before = (await server.api('/status')).data.memory;
    assert.equal((await send('POST', '/say', { text: 'what do I know about the gazebo' })).status, 200);
    const after = (await server.api('/status')).data.memory;
    assert.deepEqual([after.searches - before.searches, after.misses - before.misses], [1, 1]);
    assert.deepEqual(look("SELECT key FROM kv WHERE key LIKE 'memory_%' ORDER BY key").map((r) => r.key), ['memory_misses', 'memory_searches']);
    assert.equal(look('SELECT COUNT(*) AS n FROM journal')[0].n, lines, 'no line');
    assert.equal(await revision(), rev, 'no revision moved');
  });
});
