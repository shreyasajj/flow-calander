import { db, uid } from './db.js';
import { parseICS, toIcsUtc, icsEscape, buildVEvent } from './ics.js';
import { trimTrailingSlashes } from './url.js';
import { ownAddressOf, attendanceOf, notGoing } from './attendance.js';

export { toIcsUtc, icsEscape, buildVEvent };

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

function authHeaders(source) {
  const h = { 'User-Agent': 'FlowCalendar/1.0' };
  if (source.username || source.password) {
    h.Authorization = 'Basic ' + Buffer.from(`${source.username || ''}:${source.password || ''}`).toString('base64');
  }
  return h;
}

function normalizeUrl(url) {
  return url.replace(/^webcal:\/\//i, 'https://');
}

const xmlUnescape = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#13;/g, '\r').replace(/&amp;/g, '&');

function caldavDate(ts) {
  return new Date(ts).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

async function fetchCalDav(source, windowStart, windowEnd) {
  const body = `<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><C:calendar-data/></D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VEVENT">
        <C:time-range start="${caldavDate(windowStart)}" end="${caldavDate(windowEnd)}"/>
      </C:comp-filter>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`;
  const res = await fetch(normalizeUrl(source.url), {
    method: 'REPORT',
    headers: { ...authHeaders(source), 'Content-Type': 'application/xml; charset=utf-8', Depth: '1' },
    body,
  });
  if (!res.ok) throw new Error(`CalDAV server responded ${res.status}`);
  const xml = await res.text();
  const chunks = [];
  const re = /<(?:[A-Za-z0-9_-]+:)?calendar-data[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?calendar-data>/g;
  let m;
  while ((m = re.exec(xml))) chunks.push(xmlUnescape(m[1]));
  if (!chunks.length && xml.includes('BEGIN:VCALENDAR')) chunks.push(xml);
  return chunks;
}

async function fetchIcs(source) {
  const res = await fetch(normalizeUrl(source.url), { headers: authHeaders(source) });
  if (!res.ok) throw new Error(`Feed responded ${res.status}`);
  const text = await res.text();
  if (!text.includes('BEGIN:VCALENDAR')) throw new Error('URL did not return an iCalendar file');
  return [text];
}

export async function syncSource(source) {
  const windowStart = Date.now() - 7 * DAY;
  const windowEnd = Date.now() + 90 * DAY;
  try {
    const texts = source.type === 'caldav'
      ? await fetchCalDav(source, windowStart, windowEnd)
      : await fetchIcs(source);
    const occurrences = texts
      .flatMap((t) => parseICS(t, windowStart, windowEnd))
      // Never re-import blocks Flow itself pushed or published (feedback loop).
      .filter((o) => !o.uid.startsWith('flow-'));
    // Whose calendar this is (attendance.js): from the account, the link or the feed's own name; null
    // when it cannot be known, and then nothing from it is treated as declined (D32).
    const own = ownAddressOf(source, { calname: occurrences.find((o) => o.calname)?.calname ?? null });

    // An event keeps its row id from sync to sync (by its UID), so what refers to it (an issue's
    // reasons) stays right, and the travel the owner gave it, which its calendar does not know;
    // `changed` says whether any event was added, changed or removed (a sync never changes travel).
    const apply = db.transaction(() => {
      // Whether the owner is going is part of it: a change of attendance alone starts the one replan a
      // sync starts (8a E2: what is not going holds no time).
      const shape = (rows) => JSON.stringify(rows.map((r) => [r.external_uid, r.title, r.start_ts, r.end_ts, r.all_day, notGoing(r)]).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
      const before = db.prepare(`SELECT id, external_uid, title, start_ts, end_ts, all_day, travel_before_minutes, travel_after_minutes, transparent, own_partstat
        FROM events WHERE source_id = ?`).all(source.id);
      const kept = new Map(before.map((r) => [r.external_uid, r]));
      // An imported occurrence's UID ends in its start: one that moved is a new UID. When the feed's
      // event (its UID without the start) had one occurrence and still has one, its travel moves with it.
      const baseOf = (u) => u.replace(/:-?\d+$/, '');
      const count = (uids) => uids.reduce((m, u) => m.set(baseOf(u), (m.get(baseOf(u)) ?? 0) + 1), new Map());
      const oldCount = count(before.map((r) => r.external_uid));
      const newCount = count([...new Set(occurrences.map((o) => o.uid))]);
      const single = new Map(before.filter((r) => oldCount.get(baseOf(r.external_uid)) === 1).map((r) => [baseOf(r.external_uid), r]));
      db.prepare('DELETE FROM events WHERE source_id = ?').run(source.id);
      const insert = db.prepare(`INSERT INTO events
        (id, title, start_ts, end_ts, color, all_day, source_id, external_uid, created_at, travel_before_minutes, travel_after_minutes, transparent, own_partstat)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const seen = new Set();
      const after = [];
      for (const o of occurrences) {
        if (seen.has(o.uid)) continue;
        seen.add(o.uid);
        const row = { external_uid: o.uid, title: o.title, start_ts: o.start, end_ts: o.end, all_day: o.allDay ? 1 : 0 };
        const old = kept.get(o.uid);
        const moved = !old && newCount.get(baseOf(o.uid)) === 1 ? single.get(baseOf(o.uid)) : undefined;
        const travel = old ?? moved;
        // Free or declined is stored, and never announced (nudges.js); planning reads neither (D20).
        const { transparent, own_partstat } = attendanceOf(o, own);
        insert.run(old?.id ?? uid(), row.title, row.start_ts, row.end_ts, '#636e72', row.all_day, source.id, o.uid, Date.now(), travel?.travel_before_minutes ?? 0, travel?.travel_after_minutes ?? 0, transparent, own_partstat);
        after.push({ ...row, transparent, own_partstat });
      }
      db.prepare('UPDATE calendar_sources SET last_sync_ts = ?, last_error = NULL, own_address = ? WHERE id = ?')
        .run(Date.now(), own, source.id);
      return shape(before) !== shape(after);
    });
    const changed = apply();
    return { ok: true, imported: occurrences.length, changed };
  } catch (e) {
    db.prepare('UPDATE calendar_sources SET last_error = ? WHERE id = ?').run(e.message, source.id);
    return { ok: false, error: e.message };
  }
}

// ---------- Two-way: push Flow's scheduled blocks to a CalDAV calendar ----------

/**
 * The calendar entry of a planned block: `flow-<taskId>-<seq>`, which a block keeps while it lives,
 * so a block that moves is one PUT to the same address. (Before P3 the start time was in the UID;
 * the first push after the upgrade deletes those entries as no longer wanted and puts the new
 * ones. A delete that fails leaves its row here, so the next sync tries it again.)
 */
export const blockUid = (b) => `flow-${b.task_id}-${b.seq}`;

function desiredBlockEvents() {
  const blocks = db.prepare(`
    SELECT b.start_ts, b.end_ts, b.task_id, b.seq, t.title FROM schedule_blocks b
    JOIN tasks t ON t.id = b.task_id`).all();
  const map = new Map();
  for (const b of blocks) {
    const uid = blockUid(b);
    map.set(uid, { uid, start_ts: b.start_ts, end_ts: b.end_ts, title: b.title });
  }
  return map;
}

export async function pushToSource(source) {
  if (!source.push_enabled || source.type !== 'caldav') return { ok: true, pushed: 0, removed: 0 };
  const base = trimTrailingSlashes(normalizeUrl(source.url));
  const desired = desiredBlockEvents();
  const existing = db.prepare('SELECT * FROM pushed_blocks WHERE source_id = ?').all(source.id);
  const existingByUid = new Map(existing.map((r) => [r.uid, r]));
  let pushed = 0;
  let removed = 0;
  try {
    for (const row of existing) {
      if (desired.has(row.uid)) continue;
      const res = await fetch(row.href, { method: 'DELETE', headers: authHeaders(source) });
      if (res.ok || res.status === 404) {
        db.prepare('DELETE FROM pushed_blocks WHERE uid = ? AND source_id = ?').run(row.uid, source.id);
        removed++;
      }
    }
    for (const d of desired.values()) {
      const row = existingByUid.get(d.uid);
      if (row && row.start_ts === d.start_ts && row.end_ts === d.end_ts && row.title === d.title) continue;
      const href = `${base}/${d.uid}.ics`;
      const res = await fetch(href, {
        method: 'PUT',
        headers: { ...authHeaders(source), 'Content-Type': 'text/calendar; charset=utf-8' },
        body: buildVEvent(d.uid, d.start_ts, d.end_ts, `${d.title} · Flow`),
      });
      if (!res.ok && res.status !== 204) throw new Error(`CalDAV PUT responded ${res.status}`);
      db.prepare(`INSERT INTO pushed_blocks (uid, source_id, href, start_ts, end_ts, title)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(uid, source_id) DO UPDATE SET href=excluded.href, start_ts=excluded.start_ts,
        end_ts=excluded.end_ts, title=excluded.title`)
        .run(d.uid, source.id, href, d.start_ts, d.end_ts, d.title);
      pushed++;
    }
    return { ok: true, pushed, removed };
  } catch (e) {
    db.prepare('UPDATE calendar_sources SET last_error = ? WHERE id = ?').run(`push: ${e.message}`, source.id);
    return { ok: false, error: e.message, pushed, removed };
  }
}

// Best-effort removal of everything Flow pushed to a source (used when a source is deleted).
export async function cleanupPushedBlocks(sourceId) {
  const source = db.prepare('SELECT * FROM calendar_sources WHERE id = ?').get(sourceId);
  const rows = db.prepare('SELECT * FROM pushed_blocks WHERE source_id = ?').all(sourceId);
  if (source) {
    await Promise.allSettled(rows.map((r) => fetch(r.href, { method: 'DELETE', headers: authHeaders(source) })));
  }
  db.prepare('DELETE FROM pushed_blocks WHERE source_id = ?').run(sourceId);
}

/**
 * Sync every source, replan once if there is one (`rebuild(changed)`: whether any source's events
 * changed), then push. Run by the server tick. → the number of sources
 */
export async function syncAllSources(rebuild) {
  const sources = db.prepare('SELECT * FROM calendar_sources').all();
  let changed = false;
  for (const s of sources) changed = Boolean((await syncSource(s)).changed) || changed;
  // Rebuild first so the pushed blocks reflect the freshly imported busy time.
  if (sources.length > 0) rebuild?.(changed);
  for (const s of sources) {
    if (s.push_enabled) await pushToSource(s);
  }
  return sources.length;
}
