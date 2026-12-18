// Component: repeating events on a real server. Flexible repeats move out of
// the way of other events; fixed repeats keep their time. Runs in UTC.
import { describe, test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, clearSeed } from '../support/server.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

// The test's own clock: every server of this file starts at its reading (a Monday, 9:00 UTC).
const clock = runningFrom(MONDAY_9);

const H = 60 * 60 * 1000;
const DAY = 24 * H;
let server;

before(async () => {
  server = await startServer(pinnedClock(clock));
  await clearSeed(server);
});
after(() => server?.stop());

const post = (p, body) => server.api(p, { method: 'POST', body });
const patch = (p, body) => server.api(p, { method: 'PATCH', body });
const del = (p) => server.api(p, { method: 'DELETE' });
const events = async () => (await server.api('/events')).data;
const today = () => { const d = new Date(clock()); d.setUTCHours(0, 0, 0, 0); return d.getTime(); };
/** UTC timestamp `days` from today at hour `h`. */
const at = (days, h) => today() + days * DAY + h * H;
const key = (ts) => new Date(ts).toISOString().slice(0, 10);
const ofSeries = async (seriesId) => (await events()).filter((e) => e.series_id === seriesId);

afterEach(async () => {
  // Delete one-off events and whole series (one request each) so every test starts empty.
  const seen = new Set();
  for (const e of await events()) {
    if (e.series_id && seen.has(e.series_id)) continue;
    seen.add(e.series_id);
    await del(`/events/${e.id}?scope=series`);
  }
});

describe('creating repeating events', () => {
  test('a daily repeat fills the next 90 days with occurrences that carry the rule', async () => {
    const { status, data } = await post('/events', {
      title: ' Gym ', start_ts: at(1, 7), end_ts: at(1, 8), repeat: { freq: 'daily' },
    });
    assert.equal(status, 200);
    assert.deepEqual(data.series.freq, 'daily');
    assert.equal(data.series.fixed, 0);
    assert.equal(data.event.start_ts, at(1, 7));
    assert.equal(data.event.title, 'Gym');
    const occ = await ofSeries(data.event.series_id);
    assert.equal(occ.length, 90); // tomorrow … today + 90
    assert.ok(occ.every((e) => new Date(e.start_ts).getUTCHours() === 7 && e.end_ts - e.start_ts === H));
    assert.deepEqual(occ[0].repeat, { freq: 'daily', interval: 1, days: [], until: null });
    assert.equal(occ[0].fixed, 0);
  });

  test('weekly on chosen days until a date', async () => {
    const until = key(at(14, 0));
    const { data } = await post('/events', {
      title: 'Class', start_ts: at(0, 23), end_ts: at(0, 23) + H / 2, repeat: { freq: 'weekly', days: ['mon', 'thu'], until }, fixed: true,
    });
    const occ = await ofSeries(data.event.series_id);
    assert.ok(occ.length >= 3 && occ.length <= 5, `${occ.length} occurrences`);
    assert.ok(occ.every((e) => [1, 4].includes(new Date(e.start_ts).getUTCDay()) && key(e.start_ts) <= until));
    assert.equal(occ[0].fixed, 1);
  });

  test('a series that started in the past answers with its next occurrence, or none if it is over', async () => {
    const { data: running } = await post('/events', { title: 'Run', start_ts: at(-3, 6), end_ts: at(-3, 7), repeat: { freq: 'daily' } });
    assert.equal(key(running.event.start_ts), key(at(0, 0)), 'occurrences start today');
    const { data: over } = await post('/events', {
      title: 'Old', start_ts: at(-3, 6), end_ts: at(-3, 7), repeat: { freq: 'daily', until: key(at(-2, 0)) },
    });
    assert.equal(over.event, null);
    assert.ok(over.series.id);
  });

  test('bad repeat rules are 400s and create nothing', async () => {
    for (const repeat of [{ freq: 'hourly' }, { freq: 'daily', until: 'next year' }, { freq: 'daily', until: key(at(-1, 0)) }]) {
      const { status, data } = await post('/events', { title: 'x', start_ts: at(1, 9), end_ts: at(1, 10), repeat });
      assert.equal(status, 400, JSON.stringify(repeat));
      assert.ok(data.error);
    }
    assert.equal((await events()).length, 0);
  });

  test('repeat "none" creates a one-off event', async () => {
    const { data } = await post('/events', { title: 'Once', start_ts: at(1, 9), end_ts: at(1, 10), repeat: { freq: 'none' } });
    assert.equal(data.event.series_id, undefined);
    assert.equal((await events()).length, 1);
  });
});

describe('repeats do not collide unless they are fixed', () => {
  test('a flexible occurrence moves to the nearest free time, and back when the clash is gone', async () => {
    const { data: meeting } = await post('/events', { title: 'Meeting', start_ts: at(2, 7), end_ts: at(2, 8) });
    const { data } = await post('/events', { title: 'Gym', start_ts: at(1, 7), end_ts: at(1, 8), repeat: { freq: 'daily' } });
    const onDay2 = async () => (await ofSeries(data.event.series_id)).find((e) => e.occurrence_day === key(at(2, 0)));
    let gym = await onDay2();
    assert.equal(gym.start_ts, at(2, 8), 'moved to right after the meeting');
    assert.equal(gym.preferred_start_ts, at(2, 7));
    assert.equal(gym.conflict, 0);

    // A new one-off event pushes the next day's occurrence too.
    const { data: dentist } = await post('/events', { title: 'Dentist', start_ts: at(3, 7), end_ts: at(3, 9) });
    const day3 = (await ofSeries(data.event.series_id)).find((e) => e.occurrence_day === key(at(3, 0)));
    assert.equal(day3.start_ts, at(3, 6), '06:00 is nearer than 09:00');

    await del(`/events/${meeting.event.id}`);
    gym = await onDay2();
    assert.equal(gym.start_ts, at(2, 7), 'back at its usual time');
    await del(`/events/${dentist.event.id}`);
  });

  test('two flexible repeats at the same time take turns instead of overlapping', async () => {
    const { data: a } = await post('/events', { title: 'Walk', start_ts: at(1, 12), end_ts: at(1, 13), repeat: { freq: 'daily' } });
    const { data: b } = await post('/events', { title: 'Read', start_ts: at(1, 12), end_ts: at(1, 13), repeat: { freq: 'daily' } });
    const all = (await events()).filter((e) => e.occurrence_day === key(at(1, 0)));
    const [x, y] = all.sort((p, q) => p.start_ts - q.start_ts);
    assert.ok(x.end_ts <= y.start_ts, 'no overlap');
    assert.ok([a.event.series_id, b.event.series_id].includes(x.series_id));
  });

  test('a fixed repeat keeps its time even when it clashes', async () => {
    await post('/events', { title: 'Meeting', start_ts: at(2, 7), end_ts: at(2, 8) });
    const { data } = await post('/events', { title: 'Class', start_ts: at(1, 7), end_ts: at(1, 8), repeat: { freq: 'daily' }, fixed: true });
    const day2 = (await ofSeries(data.event.series_id)).find((e) => e.occurrence_day === key(at(2, 0)));
    assert.equal(day2.start_ts, at(2, 7));
  });

  test('when the day has no room the occurrence stays put and is flagged', async () => {
    await post('/events', { title: 'Conference', start_ts: at(2, 5), end_ts: at(2, 23) + H / 2 });
    const { data } = await post('/events', { title: 'Gym', start_ts: at(1, 7), end_ts: at(1, 8), repeat: { freq: 'daily' } });
    const day2 = (await ofSeries(data.event.series_id)).find((e) => e.occurrence_day === key(at(2, 0)));
    assert.equal(day2.start_ts, at(2, 7));
    assert.equal(day2.conflict, 1);
  });

  test('occurrences that already started are not moved', async () => {
    const { data } = await post('/events', { title: 'Early', start_ts: at(0, 0), end_ts: at(0, 2), repeat: { freq: 'daily' } });
    await post('/events', { title: 'Lunch', start_ts: at(0, 1), end_ts: at(0, 1) + H / 2 });
    const todayOcc = (await ofSeries(data.event.series_id)).find((e) => e.occurrence_day === key(at(0, 0)));
    assert.equal(todayOcc.start_ts, at(0, 0));
  });

  test('task blocks are planned around repeating events', async () => {
    const { data } = await post('/events', { title: 'Gym', start_ts: at(1, 9), end_ts: at(1, 12), repeat: { freq: 'daily' }, fixed: true });
    const { data: task } = await post('/tasks', { title: 'Work' });
    const occ = await ofSeries(data.event.series_id);
    assert.ok(task.schedule.blocks.length > 0);
    for (const b of task.schedule.blocks) {
      assert.ok(!occ.some((e) => b.start_ts < e.end_ts && b.end_ts > e.start_ts), 'no block inside a repeat');
    }
    await del(`/tasks/${task.task.id}`);
  });
});

describe('editing and deleting repeating events', () => {
  test('editing one occurrence turns it into a one-off and leaves the rest', async () => {
    const { data } = await post('/events', { title: 'Gym', start_ts: at(1, 7), end_ts: at(1, 8), repeat: { freq: 'daily' } });
    const occ = await ofSeries(data.event.series_id);
    const { status, data: edited } = await patch(`/events/${occ[1].id}`, { start_ts: at(2, 18), end_ts: at(2, 19) });
    assert.equal(status, 200);
    assert.equal(edited.event.series_id, null);
    assert.equal(edited.event.start_ts, at(2, 18));
    await server.api('/schedule'); // a replan must not bring the old occurrence back
    const after = await ofSeries(data.event.series_id);
    assert.equal(after.length, occ.length - 1);
    assert.ok(!after.some((e) => e.occurrence_day === key(at(2, 0))));
    await del(`/events/${edited.event.id}`);
  });

  test('editing the series moves every future occurrence', async () => {
    const { data } = await post('/events', { title: 'Gym', start_ts: at(1, 7), end_ts: at(1, 8), repeat: { freq: 'weekly', interval: 2, days: ['mon', 'wed', 'fri'] } });
    const before = await ofSeries(data.event.series_id);
    const second = before[1];
    const start = second.start_ts + H;
    const { data: edited } = await patch(`/events/${second.id}`, { scope: 'series', title: 'Gym (evening)', start_ts: start, end_ts: start + 2 * H });
    assert.equal(edited.event.title, 'Gym (evening)');
    const after = await ofSeries(data.event.series_id);
    assert.deepEqual(after.map((e) => e.occurrence_day), before.map((e) => e.occurrence_day), 'same days: the rhythm is kept');
    assert.ok(after.every((e) => new Date(e.start_ts).getUTCHours() === 8 && e.end_ts - e.start_ts === 2 * H));
  });

  test('moving the series to another day starts it from there; fixed can be switched on', async () => {
    const { data } = await post('/events', { title: 'Swim', start_ts: at(1, 7), end_ts: at(1, 8), repeat: { freq: 'daily', interval: 3 } });
    const [first] = await ofSeries(data.event.series_id);
    const { data: edited } = await patch(`/events/${first.id}`, { scope: 'series', start_ts: at(2, 7), end_ts: at(2, 8), fixed: true });
    assert.equal(edited.event.occurrence_day, key(at(2, 0)));
    assert.equal(edited.event.fixed, 1);
    const days = (await ofSeries(data.event.series_id)).map((e) => e.occurrence_day);
    assert.deepEqual(days.slice(0, 2), [key(at(2, 0)), key(at(5, 0))]);
  });

  test('changing the rule of the series', async () => {
    const { data } = await post('/events', { title: 'Standup', start_ts: at(1, 9), end_ts: at(1, 10), repeat: { freq: 'daily' } });
    const [first] = await ofSeries(data.event.series_id);
    await patch(`/events/${first.id}`, { scope: 'series', repeat: { freq: 'weekly', days: ['tue'] } });
    const occ = await ofSeries(data.event.series_id);
    assert.ok(occ.every((e) => new Date(e.start_ts).getUTCDay() === 2));
    assert.equal(occ[0].repeat.freq, 'weekly');
    const bad = await patch(`/events/${occ[0].id}`, { scope: 'series', repeat: { freq: 'yearly' } });
    assert.equal(bad.status, 400);
  });

  test('stopping a series keeps the edited occurrence as a one-off', async () => {
    const { data } = await post('/events', { title: 'Gym', start_ts: at(1, 7), end_ts: at(1, 8), repeat: { freq: 'daily' } });
    const [first] = await ofSeries(data.event.series_id);
    const { data: stopped } = await patch(`/events/${first.id}`, { scope: 'series', repeat: null, title: 'Last gym' });
    assert.equal(stopped.event.series_id, null);
    assert.equal(stopped.event.title, 'Last gym');
    assert.equal((await ofSeries(data.event.series_id)).length, 0);
    assert.equal((await events()).length, 1);
  });

  test('a one-off event can start repeating', async () => {
    const { data } = await post('/events', { title: 'Piano', start_ts: at(1, 17), end_ts: at(1, 18) });
    const { data: once } = await patch(`/events/${data.event.id}`, { repeat: { freq: 'none' }, title: 'Piano lesson' });
    assert.equal(once.event.series_id, null, 'repeat none keeps it a one-off');
    const { data: repeating } = await patch(`/events/${data.event.id}`, { repeat: { freq: 'weekly' }, fixed: true });
    assert.ok(repeating.event.series_id);
    assert.equal(repeating.event.start_ts, at(1, 17));
    assert.equal(repeating.event.title, 'Piano lesson');
    assert.equal(repeating.event.fixed, 1);
    assert.equal((await events()).filter((e) => e.id === data.event.id).length, 0, 'the one-off became the series');
    assert.equal((await patch(`/events/${repeating.event.id}`, { repeat: { freq: 'daily', until: 'soon' } })).status, 200, 'without scope only this occurrence is edited');
  });

  test('a one-off with a bad repeat rule is a 400; no body changes nothing', async () => {
    const { data } = await post('/events', { title: 'Piano', start_ts: at(1, 17), end_ts: at(1, 18) });
    const { data: same } = await server.api(`/events/${data.event.id}`, { method: 'PATCH' });
    assert.equal(same.event.start_ts, at(1, 17));
    assert.equal((await patch(`/events/${data.event.id}`, { repeat: { freq: 'hourly' } })).status, 400);
  });

  test('deleting one occurrence skips that day; scope=series deletes them all', async () => {
    const { data } = await post('/events', { title: 'Gym', start_ts: at(1, 7), end_ts: at(1, 8), repeat: { freq: 'daily' } });
    const occ = await ofSeries(data.event.series_id);
    await del(`/events/${occ[0].id}`);
    await server.api('/schedule');
    const after = await ofSeries(data.event.series_id);
    assert.equal(after.length, occ.length - 1);
    assert.notEqual(after[0].occurrence_day, occ[0].occurrence_day);
    await del(`/events/${after[0].id}?scope=series`);
    assert.equal((await events()).length, 0);
  });

  test('the published feed includes repeating events', async () => {
    await post('/events', { title: 'Gym', start_ts: at(1, 7), end_ts: at(1, 8), repeat: { freq: 'daily' } });
    const { data: info } = await server.api('/feed-info');
    const ics = await (await fetch(`${server.url}/api/feed/${info.token}.ics`)).text();
    assert.ok((ics.match(/SUMMARY:Gym\r\n/g) || []).length >= 90);
  });
});

describe('versions of repeating events', () => {
  test('a stale edit of one occurrence is refused', async () => {
    const { data } = await post('/events', { title: 'Standup', start_ts: at(1, 9), end_ts: at(1, 9) + H / 4, repeat: { freq: 'daily' }, fixed: true });
    const [first, second] = await ofSeries(data.event.series_id);
    assert.equal(first.version, 1);
    const ok = await patch(`/events/${first.id}`, { title: 'Standup (moved)', start_ts: at(1, 10), end_ts: at(1, 10) + H / 4, version: 1 });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.event.version, 2);
    const stale = await patch(`/events/${first.id}`, { title: 'Other device', version: 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.current.title, 'Standup (moved)');
    assert.equal((await ofSeries(data.event.series_id)).find((e) => e.id === second.id).version, 1, 'the rest are untouched');
  });

  test('editing a series gives its new occurrences a fresh version', async () => {
    const { data } = await post('/events', { title: 'Gym', start_ts: at(1, 7), end_ts: at(1, 8), repeat: { freq: 'daily' } });
    const [first] = await ofSeries(data.event.series_id);
    assert.equal((await patch(`/events/${first.id}`, { title: 'Gym', scope: 'series', version: 2 })).status, 409, 'the version of the occurrence addressed is checked');
    const res = await patch(`/events/${first.id}`, { title: 'Gym', start_ts: at(1, 6), end_ts: at(1, 7), scope: 'series', version: 1 });
    assert.equal(res.status, 200);
    const after = await ofSeries(data.event.series_id);
    assert.ok(after.every((e) => e.version === 1), 'regenerated occurrences are new rows at version 1');
    assert.equal((await patch(`/events/${first.id}`, { title: 'Regenerated away', version: 1 })).status, 404, 'a second device holding a regenerated occurrence gets 404');
  });

  test('editing a series through an occurrence another device has since changed is refused', async () => {
    // Today's occurrence is under way, so a series edit keeps it: its version says the series changed.
    const now = clock();
    const { data } = await post('/events', { title: 'Shift', start_ts: now - H / 2, end_ts: now + H / 2, repeat: { freq: 'daily' }, fixed: true });
    const [running, next] = await ofSeries(data.event.series_id);
    assert.ok(running.start_ts <= now && next.start_ts > now);
    const edited = await patch(`/events/${next.id}`, { title: 'Late shift', start_ts: next.start_ts + H, end_ts: next.end_ts + H, scope: 'series', version: 1 });
    assert.equal(edited.status, 200);
    const stale = await patch(`/events/${running.id}`, { title: 'Early shift', scope: 'series', version: running.version });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'conflict');
    assert.equal(stale.data.current.repeat.freq, 'daily');
    assert.equal(stale.data.current.version, running.version + 1);
    assert.ok((await ofSeries(data.event.series_id)).filter((e) => e.start_ts > now).every((e) => e.title === 'Late shift'), 'nothing was written');
    // With the current version, or with none, the edit goes through.
    assert.equal((await patch(`/events/${running.id}`, { title: 'Early shift', scope: 'series', version: stale.data.current.version })).status, 200);
    assert.equal((await patch(`/events/${running.id}`, { title: 'Any shift', scope: 'series' })).status, 200);
  });

  test('an occurrence that moved to avoid a clash keeps its version', async () => {
    const { data } = await post('/events', { title: 'Walk', start_ts: at(2, 12), end_ts: at(2, 13), repeat: { freq: 'daily' } });
    const before = (await ofSeries(data.event.series_id))[0];
    await post('/events', { title: 'Lunch meeting', start_ts: at(2, 12), end_ts: at(2, 13) });
    const moved = (await ofSeries(data.event.series_id)).find((e) => e.id === before.id);
    assert.notEqual(moved.start_ts, before.start_ts, 'it slid out of the way');
    assert.equal(moved.version, 1);
  });
});

describe('the zone of a series', () => {
  test('the series tells the client whether it keeps its zone', async () => {
    const { data: kept } = await post('/events', { title: 'Standup', start_ts: at(1, 9), end_ts: at(1, 9) + H / 4, repeat: { freq: 'daily' }, fixed: true, keep_zone: true });
    assert.deepEqual(kept.series, { id: kept.event.series_id, freq: 'daily', interval: 1, days: [], until: null, fixed: 1, keep_zone: 1 });
    const { data: routine } = await post('/events', { title: 'Gym', start_ts: at(1, 7), end_ts: at(1, 8), repeat: { freq: 'daily' } });
    assert.equal(routine.series.keep_zone, 0);
    const listed = await events();
    assert.ok(listed.filter((e) => e.series_id === kept.event.series_id).every((e) => e.keep_zone === 1 && e.zone === 'UTC'));
    assert.ok(listed.filter((e) => e.series_id === routine.event.series_id).every((e) => e.keep_zone === 0 && e.zone === null));
  });
});

describe('travel around repeating events', () => {
  test("a repeating event's buffers apply to every occurrence", async () => {
    const { status, data } = await post('/events', {
      title: 'Swimming', start_ts: at(1, 18), end_ts: at(1, 19), repeat: { freq: 'weekly' }, fixed: true, travel_before_minutes: 20, travel_after_minutes: 25,
    });
    assert.equal(status, 200);
    const occ = await ofSeries(data.event.series_id);
    assert.ok(occ.length >= 12);
    assert.ok(occ.every((e) => e.travel_before_minutes === 20 && e.travel_after_minutes === 25));
    const rows = data.schedule.shape.filter((r) => occ.some((e) => e.id === r.event_id));
    assert.ok(rows.some((r) => r.start_ts === at(1, 18) - 20 * 60 * 1000 && r.end_ts === at(1, 18)), 'the way there of the first one');
    // Changed for the series: every occurrence to come follows; a field not sent keeps its value.
    const res = await patch(`/events/${occ[1].id}`, { scope: 'series', travel_before_minutes: 40 });
    assert.equal(res.status, 200);
    const after = await ofSeries(data.event.series_id);
    assert.ok(after.every((e) => e.travel_before_minutes === 40 && e.travel_after_minutes === 25));
    assert.equal((await post('/events', { title: 'Bad', start_ts: at(1, 9), end_ts: at(1, 10), repeat: { freq: 'daily' }, travel_before_minutes: 300 })).status, 400);
  });

  test('an occurrence edited alone keeps its own', async () => {
    const { data } = await post('/events', { title: 'Lesson', start_ts: at(2, 16), end_ts: at(2, 17), repeat: { freq: 'weekly' }, fixed: true, travel_after_minutes: 30 });
    const [first, second] = await ofSeries(data.event.series_id);
    const res = await patch(`/events/${second.id}`, { travel_after_minutes: 0, travel_before_minutes: 15 });
    assert.equal(res.status, 200);
    assert.deepEqual([res.data.event.series_id, res.data.event.travel_before_minutes, res.data.event.travel_after_minutes], [null, 15, 0]);
    assert.equal(res.data.event.id, second.id);
    const rest = await ofSeries(data.event.series_id);
    assert.ok(rest.every((e) => e.travel_after_minutes === 30 && e.travel_before_minutes === 0));
    assert.ok(rest.some((e) => e.id === first.id));
    // A one-off event takes travel too, and a later edit without it keeps it.
    const { data: once } = await post('/events', { title: 'Notary', start_ts: at(3, 11), end_ts: at(3, 12), travel_before_minutes: 35 });
    assert.equal(once.event.travel_before_minutes, 35);
    const renamed = await patch(`/events/${once.event.id}`, { title: 'Notary (signing)' });
    assert.deepEqual([renamed.data.event.travel_before_minutes, renamed.data.event.travel_after_minutes], [35, 0]);
    assert.equal((await patch(`/events/${once.event.id}`, { travel_after_minutes: 'later' })).status, 400);
  });
});
