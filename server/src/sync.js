import { db, uid } from './db.js';
import { parseICS } from './ics.js';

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

    const apply = db.transaction(() => {
      db.prepare('DELETE FROM events WHERE source_id = ?').run(source.id);
      const insert = db.prepare(`INSERT INTO events
        (id, title, start_ts, end_ts, color, all_day, source_id, external_uid, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const seen = new Set();
      for (const o of occurrences) {
        if (seen.has(o.uid)) continue;
        seen.add(o.uid);
        insert.run(uid(), o.title, o.start, o.end, '#636e72', o.allDay ? 1 : 0, source.id, o.uid, Date.now());
      }
      db.prepare('UPDATE calendar_sources SET last_sync_ts = ?, last_error = NULL WHERE id = ?')
        .run(Date.now(), source.id);
    });
    apply();
    return { ok: true, imported: occurrences.length };
  } catch (e) {
    db.prepare('UPDATE calendar_sources SET last_error = ? WHERE id = ?').run(e.message, source.id);
    return { ok: false, error: e.message };
  }
}

// ---------- Two-way: push Flow's scheduled blocks to a CalDAV calendar ----------

export function toIcsUtc(ts) {
  return new Date(ts).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

export function icsEscape(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

export function buildVEvent(uid, startTs, endTs, summary) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Flow Calendar//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${toIcsUtc(Date.now())}`,
    `DTSTART:${toIcsUtc(startTs)}`,
    `DTEND:${toIcsUtc(endTs)}`,
    `SUMMARY:${icsEscape(summary)}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

function desiredBlockEvents() {
  const blocks = db.prepare(`
    SELECT b.start_ts, b.end_ts, b.task_id, t.title FROM schedule_blocks b
    JOIN tasks t ON t.id = b.task_id`).all();
  const map = new Map();
  for (const b of blocks) {
    const uid = `flow-${b.task_id}-${b.start_ts}`;
    map.set(uid, { uid, start_ts: b.start_ts, end_ts: b.end_ts, title: b.title });
  }
  return map;
}

export async function pushToSource(source) {
  if (!source.push_enabled || source.type !== 'caldav') return { ok: true, pushed: 0, removed: 0 };
  const base = normalizeUrl(source.url).replace(/\/+$/, '');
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

export async function syncAllSources(rebuild) {
  const sources = db.prepare('SELECT * FROM calendar_sources').all();
  for (const s of sources) await syncSource(s);
  // Rebuild first so the pushed blocks reflect the freshly imported busy time.
  if (sources.length > 0) rebuild?.();
  for (const s of sources) {
    if (s.push_enabled) await pushToSource(s);
  }
  return sources.length;
}

export function startSyncLoop(rebuild) {
  const run = () => syncAllSources(rebuild);
  run().catch(() => {});
  setInterval(() => run().catch(() => {}), 15 * 60 * 1000);
}
