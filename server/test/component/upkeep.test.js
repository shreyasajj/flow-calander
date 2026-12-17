// Component: what is kept up at home, over HTTP on a real server (docs/superpowers/plans/2026-12-18-phase-10.md,
// Task 3): the routes' shapes; the starter list offered only while nothing exists; ten items in one
// act, one bad item writing none; each write one act of the owner's, taken back whole (UP6); no plan
// stored by any of it or its undo (UP8); reading writes nothing (UP10); no token reaches a route (UP11);
// the budget in the profile changes the session and plans nothing.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer, clearSeed, settled, movers, whatMoved } from '../support/server.js';
import { UNREACHABLE } from '../support/fakes.js';
import { pinnedClock } from '../support/clock.js';
import { STARTER } from '../../src/upkeep.js';

const H = 60 * 60 * 1000;
/**
 * The server's clock, pinned: Wednesday 9 January 2030, 15:00 UTC (20:30 in Kolkata, 10:00 in New
 * York), so three hours back is the same owner's day in each zone the suites run in (review H1).
 */
const AT = Date.UTC(2030, 0, 9, 15);
let started;
/** The server's now, near enough: the pinned moment and the time run since it started. */
const serverNow = () => AT + (Date.now() - started);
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
/**
 * Nothing left that moves the revision by itself: the thoughts of earlier tests that wait for the
 * model are removed, then the server is let settle (support/server.js settled).
 */
async function quiet() {
  for (const c of (await server.api('/captures?limit=200')).data.captures) {
    if (c.status !== 'processed') await server.api(`/captures/${c.id}`, { method: 'DELETE' });
  }
  await settled(server);
}
const revision = async () => (await server.api('/revision')).data.revision;
const items = () => look('SELECT * FROM upkeep_items ORDER BY rowid');
/** What a plan stored would change: the plans, the blocks and the newest plan's id. */
const plan = () => JSON.stringify([look('SELECT id FROM plans ORDER BY rowid'), look('SELECT * FROM schedule_blocks ORDER BY id')]);
const lines = () => look("SELECT * FROM journal WHERE kind = 'action' ORDER BY rowid");
const plain = (rows) => rows.map(({ updated_at: _u, ...x }) => x);

before(async () => {
  started = Date.now();
  server = await startServer({ APP_PASSWORD: 'upkeep-secret', ...pinnedClock(AT) });
  await clearSeed(server);
  assert.equal((await send('PUT', '/settings', { ollama: { url: UNREACHABLE, model: 'none' } })).status, 200);
  // Something planned, so a plan stored would show.
  assert.equal((await send('POST', '/tasks', { title: 'Write the report', duration_minutes: 120 })).status, 200);
});
after(async () => {
  await server?.stop();
});

describe('the routes', () => {
  test('the starter list is offered only while nothing exists; ten items are one act; one bad item writes none', async () => {
    const empty = await send('GET', '/upkeep');
    assert.equal(empty.status, 200);
    assert.deepEqual(Object.keys(empty.data).sort(), ['budget_minutes', 'items', 'load_minutes', 'starter', 'today']);
    assert.deepEqual([empty.data.budget_minutes, empty.data.load_minutes, empty.data.items], [25, 0, []]);
    assert.deepEqual(empty.data.starter, STARTER);
    assert.deepEqual(Object.keys(empty.data.today).sort(), ['budget_minutes', 'done_minutes', 'done_today', 'more_due', 'past', 'session', 'session_minutes']);
    const plans = plan();
    const bad = await send('POST', '/upkeep', { items: [...STARTER.slice(0, 9), { name: 'Appliance care', every_days: 90, max_days: 80, minutes: 30 }] });
    assert.deepEqual([bad.status, bad.data.code, bad.data.fields], [400, 'invalid', { 'items.9.max_days': 'below every_days' }]);
    assert.deepEqual(items(), [], 'none written');
    const lineCount = lines().length;
    const added = await send('POST', '/upkeep', { items: STARTER });
    assert.equal(added.status, 201);
    assert.equal(added.data.items.length, 10);
    assert.deepEqual(Object.keys(added.data.items[0]).sort(), ['days_since', 'due_day', 'every_days', 'id', 'last_done_at', 'max_days', 'minutes', 'name', 'note', 'paused', 'state']);
    assert.deepEqual(added.data.journal.summary, '10 things to keep up at home added');
    assert.equal(lines().length, lineCount + 1, 'one act');
    const list = (await send('GET', '/upkeep')).data;
    assert.equal(list.starter, undefined, 'not offered once something exists');
    assert.deepEqual([list.items.length, list.load_minutes], [10, 24]);
    // Everything is due the day it is made: the session is the most due that fit 25 minutes.
    assert.ok(list.today.session_minutes <= 25 && list.today.session.length > 0);
    assert.equal(plan(), plans, 'no plan stored');
    // Taken back in one undo, and no plan stored then either.
    const undone = await send('POST', `/journal/${added.data.journal.id}/undo`);
    assert.equal(undone.status, 200);
    assert.deepEqual(items(), []);
    assert.equal(plan(), plans, 'no plan stored by the undo');
    assert.equal((await send('POST', `/journal/${added.data.journal.id}/undo`)).status, 409, 'a second undo is refused');
  });

  test('one item: add, change, done, delete, each one act of the owner\'s, each taken back whole (UP6, UP8)', async () => {
    const plans = plan();
    const one = await send('POST', '/upkeep', { name: 'Kitchen', every_days: 3, minutes: 10 });
    assert.equal(one.status, 201);
    const [k] = one.data.items;
    assert.deepEqual([k.name, k.max_days, k.state, k.paused, one.data.journal.summary], ['Kitchen', 6, 'due', false, '‘Kitchen’ added']);
    assert.deepEqual((await send('POST', '/upkeep', { name: 'kitchen', every_days: 3, minutes: 10 })).data.fields, { name: 'taken' });
    assert.equal((await send('POST', '/upkeep', { name: 'kitchen', every_days: 3, minutes: 10 })).status, 409);
    assert.deepEqual((await send('POST', '/upkeep', { name: 'Hall', every_days: 3, minutes: 7 })).data.fields, { minutes: 'invalid' });
    const writes = [
      ['PATCH', `/upkeep/${k.id}`, { minutes: 15, note: 'the oven too' }, 'upkeep.change', '‘Kitchen’ changed'],
      ['POST', `/upkeep/${k.id}/done`, {}, 'upkeep.done', '‘Kitchen’ done'],
      ['DELETE', `/upkeep/${k.id}`, undefined, 'upkeep.delete', '‘Kitchen’ removed'],
    ];
    for (const [method, p, body, verb, summary] of writes) {
      const before = items();
      const r = await send(method, p, body);
      assert.equal(r.status, 200, `${method} ${p}`);
      const line = lines().at(-1);
      assert.deepEqual([line.verb, line.actor, line.summary, r.data.journal.id], [verb, 'user', summary, line.id]);
      assert.equal(plan(), plans, `${verb}: no plan stored`);
      assert.equal((await send('POST', `/journal/${line.id}/undo`)).status, 200);
      assert.deepEqual(plain(items()), plain(before), `${verb}: every row as it was`);
      assert.equal(plan(), plans, `${verb}: no plan stored by its undo`);
      assert.equal((await send('POST', `/journal/${line.id}/undo`)).status, 409);
      // Done again, for the next write to act on what it left.
      await send(method, p, body);
    }
    assert.equal((await send('PATCH', `/upkeep/${k.id}`, {})).status, 404);
  });

  test('the shapes of a change and a done; the same values again leave no line', async () => {
    const { data: { items: [x] } } = await send('POST', '/upkeep', { name: 'Laundry', every_days: 7, minutes: 20 });
    const changed = await send('PATCH', `/upkeep/${x.id}`, { paused: true });
    assert.deepEqual(Object.keys(changed.data).sort(), ['item', 'journal']);
    const count = lines().length;
    assert.deepEqual((await send('PATCH', `/upkeep/${x.id}`, { paused: true })).data.journal, null);
    assert.equal(lines().length, count);
    await send('PATCH', `/upkeep/${x.id}`, { paused: false });
    const done = await send('POST', `/upkeep/${x.id}/done`, {});
    assert.deepEqual(Object.keys(done.data).sort(), ['item', 'journal', 'today']);
    assert.equal(done.data.item.state, 'done_today');
    assert.ok(!done.data.today.session.some((y) => y.id === x.id), 'it leaves today');
    const again = await send('POST', `/upkeep/${x.id}/done`, {});
    assert.deepEqual([again.status, again.data.journal, again.data.already], [200, null, true]);
    assert.deepEqual((await send('POST', `/upkeep/${x.id}/done`, { at: serverNow() + 3600000 })).data.fields, { at: 'future' });
    assert.deepEqual((await send('POST', `/upkeep/${x.id}/done`, { at: serverNow() - 3 * 86400000 })).data.fields, { at: 'before' });
    assert.equal((await send('POST', '/upkeep/nope/done', {})).status, 404);
    assert.equal(lines().length, count + 2);
    const removed = await send('DELETE', `/upkeep/${x.id}`);
    assert.deepEqual(Object.keys(removed.data).sort(), ['journal', 'ok']);
  });

  test('reading writes nothing (UP10)', async () => {
    await send('POST', '/upkeep', { name: 'Trash', every_days: 3, minutes: 5 });
    await quiet();
    const moving = movers(server);
    const rev = await revision();
    const before = JSON.stringify([items(), lines(), plan()]);
    for (let i = 0; i < 3; i++) assert.equal((await send('GET', '/upkeep')).status, 200);
    assert.equal(await revision(), rev, whatMoved(moving, movers(server)));
    assert.equal(JSON.stringify([items(), lines(), plan()]), before);
  });

  test('changing the budget replans nothing and changes the session', async () => {
    await send('POST', '/upkeep', { name: 'Bathroom', every_days: 7, minutes: 20 });
    const plans = plan();
    const wide = (await send('GET', '/upkeep')).data.today;
    assert.equal((await send('PUT', '/profile', { values: { 'upkeep.minutes': 5 } })).status, 200);
    const narrow = (await send('GET', '/upkeep')).data;
    assert.equal(narrow.budget_minutes, 5);
    assert.ok(narrow.today.session_minutes <= 5 && narrow.today.session_minutes < wide.session_minutes, JSON.stringify([wide, narrow.today]));
    assert.equal(plan(), plans, 'no plan stored');
    assert.equal((await send('PUT', '/profile', { values: { 'upkeep.minutes': 7 } })).status, 400);
    await send('PUT', '/profile', { values: { 'upkeep.minutes': null } });
  });

  test('no token reaches a route of upkeep (UP11)', async () => {
    const { data: { items: [x] } } = await send('POST', '/upkeep', { name: 'Windows', every_days: 30, minutes: 30 });
    for (const scopes of [['say'], ['capture'], ['read'], ['notify'], ['say', 'capture', 'read', 'notify']]) {
      const { data } = await send('POST', '/tokens', { name: `Token ${scopes.join(' ')}`, scopes });
      for (const [method, p, body] of [['GET', '/upkeep'], ['POST', '/upkeep', { name: 'Hall', every_days: 3, minutes: 5 }], ['PATCH', `/upkeep/${x.id}`, { minutes: 5 }], ['DELETE', `/upkeep/${x.id}`], ['POST', `/upkeep/${x.id}/done`, {}]]) {
        const r = await server.api(p, { method, body, auth: false, headers: { Authorization: `Bearer ${data.token}` } });
        assert.equal(r.status, 403, `${scopes} ${method} ${p}`);
      }
    }
    assert.equal(items().find((y) => y.id === x.id).last_done_at, null);
  });
});

describe('a chore said (Task 4)', () => {
  const sayIt = (text, extra = {}, headers) => server.api('/say', { method: 'POST', body: { text, source: 'voice', wait_ms: 0, ...extra }, headers, auth: !headers });
  const captureIt = (text, extra = {}, headers) => server.api('/capture', { method: 'POST', body: { text, source: 'voice', wait_ms: 0, ...extra }, headers, auth: !headers });
  /** Only these items, each due. */
  const only = async (...names) => {
    for (const x of items()) await send('DELETE', `/upkeep/${x.id}`);
    return (await send('POST', '/upkeep', { items: names.map((name) => ({ name, every_days: 3, minutes: 10 })) })).data.items;
  };
  const captures = () => look('SELECT id, kind, status, text FROM captures ORDER BY rowid');

  test('two chores said are one act, and "undo that" takes both back; said again, it is answered from its line', async () => {
    await only('Kitchen', 'Laundry', 'Bathroom');
    const plans = plan();
    const before = items();
    const said = await sayIt('I cleaned the kitchen and did the laundry');
    assert.equal(said.status, 200);
    assert.equal(said.data.spoken, 'Kitchen and laundry done.');
    assert.deepEqual([said.data.results[0].topic, said.data.results[0].action], ['upkeep_done', 'updated']);
    assert.deepEqual(items().filter((x) => x.last_done_at !== null).map((x) => x.name), ['Kitchen', 'Laundry']);
    const line = lines().at(-1);
    assert.deepEqual([line.verb, line.summary, line.actor, line.entity_type], ['upkeep.done', '‘Kitchen’ and ‘Laundry’ done', 'user', null]);
    assert.ok(line.capture_id);
    const count = lines().length;
    const again = await sayIt('I cleaned the kitchen and did the laundry');
    assert.equal(again.data.spoken, 'I did that a moment ago: ‘Kitchen’ and ‘Laundry’ done. Nothing more was changed.');
    assert.equal(lines().length, count);
    const undone = await sayIt('undo that');
    assert.equal(undone.status, 200);
    assert.match(undone.data.spoken, /Kitchen/);
    assert.deepEqual(plain(items()), plain(before));
    assert.equal(plan(), plans, 'no plan stored by the chore or its undo (UP8)');
  });

  test('UP14: said three hours ago on a phone that was offline, it is dated then; a time not after the stored one writes nothing', async () => {
    await only('Kitchen');
    const then = serverNow() - 3 * H;
    const said = await sayIt('I cleaned the kitchen', { captured_at: then });
    assert.equal(said.status, 200);
    assert.equal(said.data.results[0].action, 'updated', 'a record of what happened is never too late');
    assert.equal(items()[0].last_done_at, then);
    const count = lines().length;
    const older = await sayIt('the kitchen is clean', { captured_at: then - 60 * 1000 });
    assert.equal(older.data.spoken, 'Kitchen was already done today. Nothing was changed.');
    assert.equal(items()[0].last_done_at, then);
    assert.equal(lines().length, count);
  });

  test('review H1: replayed from the queue, a chore is answered truly: due today, done since then, done today', async () => {
    const [dishes, kitchen] = await only('Dishes', 'Kitchen');
    await send('PATCH', `/upkeep/${dishes.id}`, { every_days: 1 });
    // Kitchen done yesterday at 10:00 (the server's day; the route takes a time back).
    assert.equal((await send('POST', `/upkeep/${kitchen.id}/done`, { at: serverNow() - 29 * H })).status, 200);
    const yesterday = await sayIt('the dishes are done', { captured_at: serverNow() - 24 * H });
    assert.equal(yesterday.data.spoken, 'Dishes done. Due today.');
    const count = lines().length;
    const old = await sayIt('I wiped the kitchen', { captured_at: serverNow() - 3 * 24 * H });
    assert.equal(old.data.spoken, 'Kitchen was done since then. Nothing was changed.');
    assert.equal(lines().length, count, 'nothing written');
    await sayIt('I did the dishes');
    assert.equal((await sayIt('the dishes are clean')).data.spoken, 'Dishes were already done today. Nothing was changed.');
  });

  test('a capture token records a chore through /api/capture and nothing else new; shared text that reads like a chore is a thought', async () => {
    await only('Kitchen', 'Trash');
    const { data: token } = await send('POST', '/tokens', { name: 'Phone', scopes: ['capture'] });
    const bearer = { Authorization: `Bearer ${token.token}` };
    const n = captures().length;
    const chore = await captureIt('I took out the trash', {}, bearer);
    assert.equal(chore.status, 200);
    assert.match(chore.data.spoken, /^Trash done\. Next due (?:tomorrow|on [A-Z][a-z]+day|in \d+ days)\.$/);
    assert.equal(lines().at(-1).actor, `integration:${token.id}`);
    assert.notEqual(items().find((x) => x.name === 'Trash').last_done_at, null);
    // Anything else said to /api/capture is kept as before: a question is a thought there.
    const asked = await captureIt('what needs doing at home', {}, bearer);
    assert.equal(asked.status, 201);
    // Shared text is never the owner's command, on either path.
    const shared = await captureIt('I cleaned the kitchen', { source: 'share' });
    assert.equal(shared.status, 201);
    const sharedSaid = await sayIt('The kitchen is clean', { source: 'share' });
    assert.equal(sharedSaid.status, 201);
    assert.equal(items().find((x) => x.name === 'Kitchen').last_done_at, null);
    assert.deepEqual(captures().slice(n).map((c) => c.kind), ['command', 'capture', 'capture', 'capture']);
  });

  test('a capture token\'s chore is only ever a chore: a question the owner was asked is not answered by it', async () => {
    await only('Kitchen trash');
    const tasks = [];
    for (const title of ['Emptied kitchen trash', 'Sorted kitchen trash']) tasks.push((await send('POST', '/tasks', { title, duration_minutes: 30 })).data.task);
    const { data: token } = await send('POST', '/tokens', { name: 'Phone', scopes: ['capture'] });
    const bearer = { Authorization: `Bearer ${token.token}` };
    // The owner is asked which task; the words of the chore are every word of the first one.
    const asked = await sayIt('I finished kitchen trash');
    assert.deepEqual(asked.data.follow_up.options.map((o) => o.title), ['Emptied kitchen trash', 'Sorted kitchen trash']);
    const chore = await captureIt('I emptied the kitchen trash', {}, bearer);
    assert.equal(chore.status, 200);
    assert.match(chore.data.spoken, /^Kitchen trash done\. Next due /);
    assert.deepEqual(look('SELECT status FROM tasks WHERE id IN (?, ?)', tasks[0].id, tasks[1].id).map((t) => t.status), ['todo', 'todo'], 'no task done');
    assert.deepEqual([lines().at(-1).verb, lines().at(-1).actor], ['upkeep.done', `integration:${token.id}`]);
    for (const t of tasks) await send('DELETE', `/tasks/${t.id}`);
  });

  test('"what needs doing at home" stores a command row and nothing else (UP10)', async () => {
    await only('Kitchen');
    await quiet();
    const moving = movers(server);
    const rev = await revision();
    const before = JSON.stringify([items(), lines(), plan()]);
    const asked = await sayIt('what needs doing at home');
    assert.equal(asked.data.spoken, 'At home today: kitchen, about 10 minutes.');
    assert.equal(await revision(), rev, whatMoved(moving, movers(server)));
    assert.equal(JSON.stringify([items(), lines(), plan()]), before);
  });
});
