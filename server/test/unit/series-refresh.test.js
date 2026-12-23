process.env.TZ = 'America/New_York';
// Unit: repeating events topped up as the clock moves, across midnight, the owner's day rollover
// (04:00), both clock changes in New York (where the server plans here) and occurrences longer
// than a day. The expected occurrences are counted here, day by day on the local clock, apart
// from series.js. series.js uses the server's database module, so this file gives it a database
// of its own in a temporary directory before loading it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-series-refresh-'));
process.env.DATA_DIR = dataDir;
const { db } = await import('../../src/db.js');
const { createSeries, seriesFromEvent, refreshSeries, detachOccurrence, SERIES_DAYS } = await import('../../src/series.js');
after(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY_MS = 24 * H;
const pad = (n) => String(n).padStart(2, '0');
const keyOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** Local calendar days from `from` to `to` (both 'YYYY-MM-DD'), counted on Date's own calendar. */
function localDays(from, to) {
  const out = [];
  const [y, m, d] = from.split('-').map(Number);
  for (let i = 0; ; i += 1) {
    const key = keyOf(new Date(y, m - 1, d + i));
    if (key > to) return out;
    out.push(key);
  }
}
const startOn = (key, minute) => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d, 0, minute).getTime();
};

/**
 * The occurrences a daily series must have once refreshed at `now`: every local day from the day of
 * `now` to the horizon's, and any earlier day's occurrence still under way at `now`.
 */
function expected(s, now) {
  const from = keyOf(new Date(now - s.duration_minutes * MIN - DAY_MS));
  const today = keyOf(new Date(now));
  return localDays(from < s.start_day ? s.start_day : from, keyOf(new Date(now + SERIES_DAYS * DAY_MS)))
    .filter((day) => day >= today || startOn(day, s.start_minute) + s.duration_minutes * MIN > now);
}

const rows = (id) => db.prepare('SELECT * FROM events WHERE series_id = ? ORDER BY start_ts').all(id);

/**
 * Daily fixed series at awkward times, refreshed every `step` from `from` for `hours`: after each
 * refresh, every occurrence expected is there exactly once, each on its own day at its own local
 * time (or the first valid minute after it, when the clock skips it), and none has two rows.
 */
function sweep(label, from, hours, step = H) {
  db.exec('DELETE FROM events; DELETE FROM event_series; DELETE FROM series_exceptions');
  const shapes = [
    ['just before midnight', 23 * 60 + 30, 60], ['at midnight', 0, 30], ['in the night, before the rollover', 90, 45],
    ['inside the skipped hour', 2 * 60 + 30, 60], ['at the rollover', 4 * 60, 15], ['a day and two hours long', 22 * 60, 26 * 60],
    ['three days long', 9 * 60, 3 * 24 * 60],
  ];
  const first = keyOf(new Date(from - 4 * DAY_MS));
  const series = shapes.map(([title, minute, minutes]) => {
    const start = startOn(first, minute);
    return createSeries(seriesFromEvent({ title, color: '#000', repeat: { freq: 'daily' }, fixed: true, start_ts: start, end_ts: start + minutes * MIN }), from);
  });
  // One occurrence taken out stays out.
  const out = rows(series[0].id).find((e) => e.start_ts > from + 2 * DAY_MS);
  detachOccurrence(out, { keep: false });
  for (let now = from; now <= from + hours * H; now += step) {
    refreshSeries(now);
    for (const s of series) {
      const all = rows(s.id);
      const days = all.map((e) => e.occurrence_day);
      assert.equal(new Set(days).size, days.length, `${label}, ${s.title}: a day twice at ${new Date(now).toString()}`);
      assert.equal(new Set(all.map((e) => e.start_ts)).size, all.length, `${label}, ${s.title}: two at one moment at ${new Date(now).toString()}`);
      const have = new Set(days);
      for (const day of expected(s, now)) {
        if (s.id === series[0].id && day === out.occurrence_day) {
          assert.ok(!have.has(day), `${label}: an occurrence taken out came back`);
          continue;
        }
        assert.ok(have.has(day), `${label}, ${s.title}: ${day} is missing at ${new Date(now).toString()}`);
      }
      for (const e of all) {
        assert.equal(e.start_ts, startOn(e.occurrence_day, s.start_minute), `${label}, ${s.title}: ${e.occurrence_day} starts at another time`);
        assert.equal(e.end_ts - e.start_ts, s.duration_minutes * MIN, `${label}, ${s.title}: ${e.occurrence_day} has another length`);
        assert.ok(keyOf(new Date(e.start_ts)) === e.occurrence_day, `${label}, ${s.title}: ${e.occurrence_day} starts on another day`);
      }
    }
  }
}

test('across the spring clock change, every occurrence is made once, minute by minute around midnight and the rollover', () => {
  // 10 March 2030: New York skips 02:00–03:00.
  sweep('spring, hourly', new Date(2030, 2, 8, 0).getTime(), 5 * 24);
  sweep('spring, by the minute', new Date(2030, 2, 9, 23, 50).getTime(), 5, 5 * MIN);
  sweep('spring rollover', new Date(2030, 2, 10, 3, 45).getTime(), 1, MIN);
});

test('across the autumn clock change, the repeated hour makes no second occurrence', () => {
  // 3 November 2030: New York repeats 01:00–02:00.
  sweep('autumn, hourly', new Date(2030, 10, 1, 0).getTime(), 5 * 24);
  sweep('autumn, by the minute', new Date(2030, 10, 3, 0, 50).getTime(), 2, 5 * MIN);
});

test('refreshing again at the same moment adds nothing; after the clock goes back, only what is under way then, once', () => {
  sweep('steady', new Date(2030, 5, 1, 12).getTime(), 1, H);
  const now = new Date(2030, 5, 1, 13).getTime();
  assert.equal(refreshSeries(now), 0);
  const back = now - 6 * H;
  const before = new Set(db.prepare('SELECT id FROM events').all().map((e) => e.id));
  refreshSeries(back);
  const added = db.prepare('SELECT * FROM events').all().filter((e) => !before.has(e.id));
  // The three-day series' occurrence of 29 May (09:00 to 09:00 on 1 June) is under way at 07:00.
  assert.deepEqual(added.map((e) => [e.title, e.occurrence_day]), [['three days long', '2030-05-29']]);
  for (const e of added) assert.ok(e.start_ts <= back && e.end_ts > back);
  assert.equal(refreshSeries(back), 0, 'and refreshed again there, nothing more');
  assert.equal(refreshSeries(now), 0);
});
