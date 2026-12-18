// Component: undo never makes things worse, over HTTP on a real server, for generated acts (run in
// UTC by test:component, and under other zones by the release checks). Each act is taken back at
// once: every task, event and block ahead is as it was, or the undo is refused and nothing changes.
// The same undo sent again (a retried request) is refused and changes nothing.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from '../support/server.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const MIN = 60 * 1000;
const SEQUENCES = 12;
const ACTS = 8;
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end) => Object.fromEntries(WEEK.map((d) => [d, { enabled: true, start, end }]));
let server;
const send = (method, p, body) => server.api(p, { method, body });

/** A small seeded generator (mulberry32), so a failure can be run again. */
function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const plain = (row) => Object.fromEntries(Object.entries(row).filter(([k]) => !['version', 'updated_at'].includes(k)));
/** Everything the owner sees: tasks, Flow's own events, and the blocks ahead of `now`. */
async function state(now) {
  const tasks = (await server.api('/tasks')).data.map(plain).sort((a, b) => (a.id < b.id ? -1 : 1));
  const events = (await server.api('/events')).data.filter((e) => !e.source_id).map(plain).sort((a, b) => (a.id < b.id ? -1 : 1));
  const blocks = (await server.api('/schedule')).data.blocks.filter((b) => b.end_ts > now).map((b) => [b.id, b.task_id, b.start_ts, b.end_ts, b.seq, b.locked]).sort();
  return { tasks, events, blocks };
}

/** One act chosen by `r` among those possible now. → { journal } of its reply, or null when none applies */
async function anAct(r) {
  const tasks = (await server.api('/tasks')).data.filter((t) => t.status !== 'done');
  const events = (await server.api('/events')).data.filter((e) => !e.source_id && !e.series_id);
  const blocks = (await server.api('/schedule')).data.blocks.filter((b) => b.start_ts > clock());
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const start = Math.ceil((clock() + (2 + Math.floor(r() * 30)) * 60 * MIN) / (15 * MIN)) * 15 * MIN;
  const kinds = ['task.create', 'event.create'];
  if (tasks.length) kinds.push('task.update', 'task.done', 'task.delete');
  if (events.length) kinds.push('event.update', 'event.delete');
  if (blocks.length) kinds.push('block.pin');
  const kind = pick(kinds);
  const task = pick(tasks);
  const event = pick(events);
  const reply = await {
    'task.create': () => send('POST', '/tasks', { title: `Task ${Math.floor(r() * 1000)}`, duration_minutes: 30 + 15 * Math.floor(r() * 6), ...(r() < 0.4 ? { deadline_ts: start + 24 * 60 * MIN, deadline_kind: r() < 0.5 ? 'hard' : 'soft' } : {}) }),
    'event.create': () => send('POST', '/events', { title: `Event ${Math.floor(r() * 1000)}`, start_ts: start, end_ts: start + 60 * MIN }),
    'task.update': () => send('PATCH', `/tasks/${task.id}`, { duration_minutes: 30 + 15 * Math.floor(r() * 6), priority: pick(['low', 'medium', 'high']) }),
    'task.done': () => send('PATCH', `/tasks/${task.id}`, { status: 'done' }),
    'task.delete': () => send('DELETE', `/tasks/${task.id}`),
    'event.update': () => send('PATCH', `/events/${event.id}`, { start_ts: start, end_ts: start + 45 * MIN }),
    'event.delete': () => send('DELETE', `/events/${event.id}`),
    'block.pin': () => send('PATCH', `/blocks/${pick(blocks).id}`, { locked: true }),
  }[kind]();
  assert.ok(reply.status < 300, `${kind}: ${reply.status} ${JSON.stringify(reply.data)}`);
  return { kind, journal: reply.data.journal ?? null };
}

before(async () => {
  // The server runs in the zone of the run (the harness defaults to UTC), and is not rate limited.
  server = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'undo-properties-secret', TZ: process.env.TZ ?? 'UTC', RATE_LIMIT_PER_MINUTE: '100000' });
  await clearSeed(server);
  await send('PUT', '/settings', { workHours: every('00:00', '24:00') });
});
after(() => server?.stop());

describe('undo over HTTP', () => {
  test(`each act taken back at once gives back what the owner sees, or is refused and changes nothing (${SEQUENCES} sequences of ${ACTS})`, async () => {
    let undone = 0;
    for (let seed = 1; seed <= SEQUENCES; seed++) {
      const r = random(seed);
      for (const t of (await server.api('/tasks')).data) await send('DELETE', `/tasks/${t.id}`);
      for (const e of (await server.api('/events')).data.filter((x) => !x.source_id)) await send('DELETE', `/events/${e.id}`);
      for (let i = 0; i < ACTS; i++) {
        const start = clock();
        const before = await state(start);
        const { kind, journal } = await anAct(r);
        if (!journal) continue;
        const after = await state(start);
        const back = await send('POST', `/journal/${journal.id}/undo`);
        const quarter = Math.floor(start / (15 * MIN)) === Math.floor(clock() / (15 * MIN));
        if (back.status === 200) {
          undone += 1;
          const now = await state(start);
          assert.deepEqual([now.tasks, now.events], [before.tasks, before.events], `seed ${seed} act ${i} ${kind}: rows given back`);
          // The plan is given back exactly, or made again with a note that says how many things have new times.
          if (quarter && !back.data.notes.some((n) => /new times?\.$/.test(n))) assert.deepEqual(now.blocks, before.blocks, `seed ${seed} act ${i} ${kind}: blocks given back`);
        } else {
          assert.equal(back.status, 409, `seed ${seed} act ${i} ${kind}: ${JSON.stringify(back.data)}`);
          assert.match(back.data.error, /Nothing was changed\.$/);
          const now = await state(start);
          assert.deepEqual([now.tasks, now.events], [after.tasks, after.events], `seed ${seed} act ${i} ${kind}: a refusal changes nothing`);
        }
        // The same request again (a retry): refused, and nothing changes.
        const mid = await state(start);
        const retried = await send('POST', `/journal/${journal.id}/undo`);
        assert.equal(retried.status, 409);
        assert.deepEqual(await state(start), mid, `seed ${seed} act ${i} ${kind}: a retried undo changes nothing`);
        // Leave the act in place for the next one to build on, half of the time.
        if (back.status === 200 && r() < 0.5) await anAct(r);
      }
    }
    assert.ok(undone >= SEQUENCES * ACTS / 2, `most acts were taken back (${undone})`);
  });
});
