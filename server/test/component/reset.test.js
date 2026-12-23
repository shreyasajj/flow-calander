// Component: Reset My Day over HTTP on a real server (TZ=UTC, a clock pinned to a Monday at 9:00). Work hours span the
// whole day every day, so the outcome does not depend on when the suite runs. A gap left by a task
// deleted is closed by a reset; pins and events stay; the reply says what moved; undo gives back the
// plan of before; a reset that moves nothing leaves no line. With day shape off, and on.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from '../support/server.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const MIN = 60 * 1000;
const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const every = (start, end, enabled = true) => Object.fromEntries(WEEK.map((d) => [d, { enabled, start, end }]));
/** Words a reply about a reset never uses: it says what moved, not what was not done. */
const BLAME = /\b(failed|missed|behind|didn't|did not|overdue|lazy|should have)\b/i;

for (const dayShape of [false, true]) {
  describe(`Reset My Day, day shape ${dayShape ? 'on' : 'off'}`, () => {
    let server;
    const send = (method, p, body) => server.api(p, { method, body });
    const placed = (blocks) => blocks.map((b) => [b.id, b.task_id, b.start_ts, b.end_ts]).sort();
    const ahead = (blocks) => placed(blocks.filter((b) => b.end_ts > clock()));

    before(async () => {
      server = await startServer({ ...pinnedClock(clock), APP_PASSWORD: 'reset-secret' }, { dayShape });
      await clearSeed(server);
      assert.equal((await send('PUT', '/settings', { workHours: every('00:00', '24:00'), personalHours: every('06:00', '23:00', false) })).status, 200);
      if (dayShape) assert.equal((await send('PUT', '/profile', { values: { 'utilisation.percent': 100, 'day.rollover_minute': 0 } })).status, 200);
    });
    after(() => server?.stop());

    /** Three tasks planned one after another, the first deleted: the others keep their places behind a gap. */
    async function gap() {
      for (const t of (await server.api('/tasks')).data) await send('DELETE', `/tasks/${t.id}`);
      const first = (await send('POST', '/tasks', { title: 'First', duration_minutes: 60, priority: 'high' })).data.task;
      const second = (await send('POST', '/tasks', { title: 'Second', duration_minutes: 45, priority: 'medium' })).data.task;
      const third = (await send('POST', '/tasks', { title: 'Third', duration_minutes: 30, priority: 'low' })).data.task;
      await send('DELETE', `/tasks/${first.id}`);
      return { second, third, schedule: (await server.api('/schedule')).data };
    }

    /**
     * Whether a reset that moved nothing was right to: with day shape on, late at night (past
     * bedtime) nothing is left to plan today; with it off, today ends at the rollover (04:00 by
     * default, not midnight), so in the hours before it the work left may all lie past today's end,
     * and a reset plans only today.
     */
    async function nothingLeftToday(data, second, before) {
      if (dayShape) return true;
      const { data: days } = await server.api(`/day?day=${data.day}`);
      return before.blocks.filter((b) => b.task_id === second.id).every((b) => b.start_ts >= days.days[0].to);
    }

    test('the rest of today is planned again from now; pins and events stay; it says what moved', async () => {
      const { second, third, schedule } = await gap();
      const pin = schedule.blocks.find((b) => b.task_id === third.id);
      assert.equal((await send('PATCH', `/blocks/${pin.id}`, { locked: true })).status, 200);
      const before = (await server.api('/schedule')).data;
      const { status, data } = await send('POST', '/day/reset', {});
      assert.equal(status, 200);
      assert.equal(data.ok, true);
      // Late in the owner's day nothing may be left to plan today (see nothingLeftToday).
      if (!data.changed) return assert.ok(await nothingLeftToday(data, second, before), 'a gap today is closed');
      assert.deepEqual(data.journal.undoable, true);
      assert.match(data.journal.summary, /^Planned the rest of today again from \d{1,2}(:\d\d)? [AP]M$/);
      // Step 3: the pin is where it was; step 8: the work left is planned from now.
      const still = data.schedule.blocks.find((b) => b.id === pin.id);
      assert.deepEqual([still.start_ts, still.end_ts, still.locked], [pin.start_ts, pin.end_ts, 1]);
      // Today ends at the rollover (GET /day gives its edges), not at midnight.
      const { data: days } = await server.api(`/day?day=${data.day}`);
      assert.equal(data.kept.pins, pin.start_ts < days.days[0].to ? 1 : 0);
      const was = before.blocks.find((b) => b.task_id === second.id);
      const now = data.schedule.blocks.find((b) => b.task_id === second.id);
      assert.ok(now.start_ts <= was.start_ts, 'the gap is closed');
      assert.deepEqual(data.moved.map((m) => m.task_id), now.start_ts < was.start_ts ? [second.id] : []);
      assert.equal(data.moved_count, data.moved.length);
      assert.deepEqual(data.short, []);
      // Step 10: Today, read right after, follows the new plan: it names one of its tasks, or, when the
      // plan holds no work until later (late at night: past the work hours, or asleep with day shape
      // on), it says idle, free or rest until a time no planned task starts before.
      const today = (await server.api('/today')).data;
      const named = today.next_action.task_id ?? today.current?.id;
      const first = data.schedule.blocks.filter((b) => [second.id, third.id].includes(b.task_id) && b.end_ts > today.now).sort((a, b) => a.start_ts - b.start_ts)[0];
      if (named !== undefined) assert.ok([second.id, third.id].includes(named), JSON.stringify(today.next_action));
      else {
        assert.ok(['idle', 'free', 'rest'].includes(today.next_action.kind), JSON.stringify(today.next_action));
        assert.ok(first.start_ts > today.now && first.start_ts >= today.next_action.until, `${JSON.stringify(today.next_action)} with ${first.start_ts}`);
      }
      assert.doesNotMatch(JSON.stringify(data.moved) + data.journal.summary, BLAME);
    });

    test('an event and work already reported are kept: the event is not planned over, reported time is not planned again', async () => {
      const { second } = await gap();
      const start = Math.ceil((clock() + 30 * MIN) / (15 * MIN)) * 15 * MIN;
      await send('POST', '/events', { title: 'Dentist', start_ts: start, end_ts: start + 30 * MIN });
      await send('PATCH', `/tasks/${second.id}`, { done_minutes: 15 });
      const { data } = await send('POST', '/day/reset', {});
      const own = data.schedule.blocks.filter((b) => b.task_id === second.id && b.end_ts > clock());
      assert.ok(own.reduce((m, b) => m + (b.end_ts - b.start_ts) / MIN, 0) <= 30, 'only the 30 minutes left');
      assert.ok(data.schedule.blocks.every((b) => b.end_ts <= start || b.start_ts >= start + 30 * MIN), 'nothing over the event');
    });

    test('undo after a reset gives back the plan of before; a second reset at once leaves no line', async () => {
      const { second } = await gap();
      const before = (await server.api('/schedule')).data;
      const { data } = await send('POST', '/day/reset', {});
      if (!data.changed) return assert.ok(await nothingLeftToday(data, second, before), 'a gap today is closed');
      const again = await send('POST', '/day/reset', {});
      assert.deepEqual([again.data.changed, again.data.journal], [false, null]);
      const { status, data: undone } = await send('POST', `/journal/${data.journal.id}/undo`);
      assert.equal(status, 200);
      assert.deepEqual(ahead(undone.schedule.blocks), ahead(before.blocks));
      // Everything back: nothing more is said.
      assert.deepEqual(undone.notes, []);
    });

    test('a scope other than today is refused, and nothing is written', async () => {
      const { data: rev } = await server.api('/revision');
      const r = await send('POST', '/day/reset', { scope: 'week' });
      assert.deepEqual([r.status, r.data.code, r.data.fields], [400, 'invalid_request', { scope: 'invalid' }]);
      assert.equal((await server.api('/revision')).data.revision, rev.revision);
    });
  });
}
