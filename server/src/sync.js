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
    const occurrences = texts.flatMap((t) => parseICS(t, windowStart, windowEnd));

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

export async function syncAllSources() {
  const sources = db.prepare('SELECT * FROM calendar_sources').all();
  for (const s of sources) await syncSource(s);
  return sources.length;
}

export function startSyncLoop(onSynced) {
  const run = async () => {
    const n = await syncAllSources();
    if (n > 0) onSynced?.();
  };
  run().catch(() => {});
  setInterval(() => run().catch(() => {}), 15 * 60 * 1000);
}
