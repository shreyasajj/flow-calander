// The writing half of a calendar sync (sync.js syncSource), moved here unchanged so it can be run
// on any database with the occurrences given (the simulation of Phase 12a feeds it directly). A
// source's events are replaced by what its feed holds now, in one transaction, outside any act: no
// journal image is written for an imported event. Takes db, now and deps; never imports ./db.js.
import { attendanceOf, notGoing } from './attendance.js';
import { profileValues } from './profile.js';
import { placeKey as foldPlace } from './places.js';

/**
 * Replace the events of `source` by `occurrences` (ics.js parseICS), `own` the address the calendar
 * is the owner's by (attendance.js). An event keeps its row id from sync to sync (by its UID), so
 * what refers to it (an issue's reasons) stays right, and the travel the owner gave it, which its
 * calendar does not know. Its location is the feed's, stored only while `places.enabled`.
 * deps = { makeId() }    → whether any event was added, changed or removed (a sync never changes travel)
 */
export function applySync(db, now, deps, source, occurrences, own) {
  return db.transaction(() => {
    // Whether the owner is going is part of it: a change of attendance alone starts the one replan a
    // sync starts (8a E2: what is not going holds no time). So is where it is, folded (Phase 12a): a
    // changed place can change its way. Each location is folded once.
    const keys = new Map();
    const placeKey = (text) => {
      if (!keys.has(text)) keys.set(text, foldPlace(text));
      return keys.get(text);
    };
    const shape = (rows) => JSON.stringify(rows.map((r) => [r.external_uid, r.title, r.start_ts, r.end_ts, r.all_day, notGoing(r), placeKey(r.location)]).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
    const before = db.prepare(`SELECT id, external_uid, title, start_ts, end_ts, all_day, travel_before_minutes, travel_after_minutes, travel_set, transparent, own_partstat, location
      FROM events WHERE source_id = ?`).all(source.id);
    const kept = new Map(before.map((r) => [r.external_uid, r]));
    // An imported occurrence's UID ends in its start: one that moved is a new UID. When the feed's
    // event (its UID without the start) had one occurrence and still has one, its travel moves with it.
    const baseOf = (u) => u.replace(/:-?\d+$/, '');
    const count = (uids) => uids.reduce((m, u) => m.set(baseOf(u), (m.get(baseOf(u)) ?? 0) + 1), new Map());
    const oldCount = count(before.map((r) => r.external_uid));
    const newCount = count([...new Set(occurrences.map((o) => o.uid))]);
    const single = new Map(before.filter((r) => oldCount.get(baseOf(r.external_uid)) === 1).map((r) => [baseOf(r.external_uid), r]));
    // Phase 12a: where it is, only while the owner lets Flow keep it.
    const keep = profileValues(db).places.enabled;
    db.prepare('DELETE FROM events WHERE source_id = ?').run(source.id);
    const insert = db.prepare(`INSERT INTO events
      (id, title, start_ts, end_ts, color, all_day, source_id, external_uid, created_at, travel_before_minutes, travel_after_minutes, travel_set, transparent, own_partstat, location)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const seen = new Set();
    const after = [];
    for (const o of occurrences) {
      if (seen.has(o.uid)) continue;
      seen.add(o.uid);
      const row = { external_uid: o.uid, title: o.title, start_ts: o.start, end_ts: o.end, all_day: o.allDay ? 1 : 0 };
      const old = kept.get(o.uid);
      const moved = !old && newCount.get(baseOf(o.uid)) === 1 ? single.get(baseOf(o.uid)) : undefined;
      const location = keep ? (o.location ?? null) : null;
      // A number the owner gave was for where the event was: when the feed now puts it at another place
      // (both known, folded keys differ: relocated or respelled), the number is left behind and the
      // event goes by its new place's way, or none. A location added or dropped keeps it.
      const was = old ?? moved;
      const [from, to] = was ? [placeKey(was.location), placeKey(location)] : [null, null];
      const elsewhere = from !== null && to !== null && from !== to;
      const travel = elsewhere ? undefined : was;
      // Free or declined is stored, and never announced (nudges.js); planning reads neither (D20).
      const { transparent, own_partstat } = attendanceOf(o, own);
      insert.run(old?.id ?? deps.makeId(), row.title, row.start_ts, row.end_ts, '#636e72', row.all_day, source.id, o.uid, now,
        travel?.travel_before_minutes ?? 0, travel?.travel_after_minutes ?? 0, travel?.travel_set ?? 0, transparent, own_partstat, location);
      after.push({ ...row, transparent, own_partstat, location });
    }
    db.prepare('UPDATE calendar_sources SET last_sync_ts = ?, last_error = NULL, own_address = ? WHERE id = ?').run(now, own, source.id);
    return shape(before) !== shape(after);
  })();
}
