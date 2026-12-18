// Minimal iCalendar (RFC 5545) parsing: enough for busy-time import from
// Google Calendar secret URLs, generic .ics feeds, and CalDAV calendar-data.
import { cleanLocation } from './places.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

function tzOffset(tz, utcMs) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(dtf.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - utcMs;
}

function zonedToUtc(y, mo, d, h, mi, s, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const off = tzOffset(tz, guess);
  let ts = guess - off;
  const off2 = tzOffset(tz, ts);
  if (off2 !== off) ts = guess - off2;
  return ts;
}

// Returns { ts, allDay } or null.
function parseIcsDate(value, params) {
  if (!value) return null;
  const tzid = params.TZID;
  let m = value.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m || params.VALUE === 'DATE') {
    m = m || value.match(/^(\d{4})(\d{2})(\d{2})/);
    if (!m) return null;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return { ts: d.getTime(), allDay: true };
  }
  m = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/);
  if (!m) return null;
  const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  const s = Number(m[6] || 0);
  if (m[7]) return { ts: Date.UTC(y, mo - 1, d, h, mi, s), allDay: false };
  if (tzid) {
    try {
      return { ts: zonedToUtc(y, mo, d, h, mi, s, tzid), allDay: false };
    } catch {
      // unknown TZID: fall through to server-local
    }
  }
  return { ts: new Date(y, mo - 1, d, h, mi, s).getTime(), allDay: false };
}

function parseDuration(value) {
  const m = value?.match(/^-?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return null;
  const [w, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5]].map((x) => Number(x || 0));
  return ((w * 7 + d) * 24 * 60 + h * 60 + mi) * MIN + s * 1000;
}

function unfold(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '');
}

/** The first `ch` of `line` outside a quoted parameter value, or -1. */
function unquotedIndex(line, ch, from = 0) {
  let quoted = false;
  for (let i = from; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ch && !quoted) return i;
  }
  return -1;
}

function parseLine(line) {
  // A parameter's quoted value may hold a colon (DELEGATED-FROM="mailto:…"): the value starts after the first colon outside quotes.
  const idx = unquotedIndex(line, ':');
  if (idx === -1) return null;
  const left = line.slice(0, idx);
  const value = line.slice(idx + 1);
  const [name, ...paramParts] = left.split(';');
  const params = {};
  for (const p of paramParts) {
    const eq = p.indexOf('=');
    if (eq > -1) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: name.toUpperCase(), params, value };
}

const unescapeText = (v) => v.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');

// Expand RRULE occurrences (FREQ=DAILY/WEEKLY/MONTHLY/YEARLY, INTERVAL, COUNT,
// UNTIL, BYDAY for WEEKLY). Best-effort; exotic rules fall back to first occurrence.
function expandRRule(rrule, dtstart, windowStart, windowEnd, exdates) {
  const rule = {};
  for (const part of rrule.split(';')) {
    const [k, v] = part.split('=');
    if (k && v) rule[k.toUpperCase()] = v.toUpperCase();
  }
  const freq = rule.FREQ;
  const interval = Math.max(1, Number(rule.INTERVAL || 1));
  const count = rule.COUNT ? Number(rule.COUNT) : Infinity;
  let until = Infinity;
  if (rule.UNTIL) {
    const u = parseIcsDate(rule.UNTIL, {});
    if (u) until = u.ts + (u.allDay ? DAY : 0);
  }

  const DOW = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
  const byday = rule.BYDAY
    ? rule.BYDAY.split(',').map((x) => DOW[x.replace(/^[+-]?\d+/, '')]).filter((x) => x !== undefined)
    : null;

  const out = [];
  const pushIfInWindow = (ts) => {
    if (ts >= windowStart && ts <= windowEnd && !exdates.has(ts)) out.push(ts);
  };

  if (freq === 'DAILY' || freq === 'WEEKLY') {
    const stepDays = freq === 'DAILY' ? interval : 7 * interval;
    let occurrences = 0;
    const cursor = new Date(dtstart);
    for (let i = 0; i < 1000 && occurrences < count; i++) {
      if (freq === 'WEEKLY' && byday) {
        // walk each day of this week block, keeping the DTSTART time of day
        const weekAnchor = new Date(cursor);
        for (let d = 0; d < 7 && occurrences < count; d++) {
          const day = new Date(weekAnchor);
          day.setDate(day.getDate() + d);
          if (!byday.includes(day.getDay())) continue;
          const ts = day.getTime();
          if (ts > until || ts > windowEnd) return out;
          occurrences++;
          pushIfInWindow(ts);
        }
        cursor.setDate(cursor.getDate() + stepDays);
      } else {
        const ts = cursor.getTime();
        if (ts > until || ts > windowEnd) return out;
        occurrences++;
        pushIfInWindow(ts);
        cursor.setDate(cursor.getDate() + stepDays);
      }
    }
    return out;
  }

  if (freq === 'MONTHLY' || freq === 'YEARLY') {
    const cursor = new Date(dtstart);
    let occurrences = 0;
    for (let i = 0; i < 400 && occurrences < count; i++) {
      const ts = cursor.getTime();
      if (ts > until || ts > windowEnd) return out;
      occurrences++;
      pushIfInWindow(ts);
      if (freq === 'MONTHLY') cursor.setMonth(cursor.getMonth() + interval);
      else cursor.setFullYear(cursor.getFullYear() + interval);
    }
    return out;
  }

  // Unsupported FREQ: keep just the base occurrence.
  pushIfInWindow(dtstart);
  return out;
}

/** An ATTENDEE's address: its value without `mailto:`, in lower case. */
const addressOf = (value) => value.trim().replace(/^mailto:/i, '').toLowerCase();

/**
 * Parse an ICS document into flat occurrences within [windowStart, windowEnd]:
 * [{ uid, title, start, end, allDay, transparent, attendees: [{ address, partstat }], calname }]
 * transparent: TRANSP:TRANSPARENT (the entry is marked free). attendees: every ATTENDEE line, its
 * address without mailto: and in lower case, its PARTSTAT in upper case or null; a RECURRENCE-ID
 * override carries its own. calname: the calendar's X-WR-CALNAME, or null.
 */
export function parseICS(text, windowStart, windowEnd) {
  const lines = unfold(text).split('\n');
  const events = [];
  let cur = null;
  let calname = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (line === 'BEGIN:VEVENT') { cur = { props: [] }; continue; }
    if (line === 'END:VEVENT') { if (cur) events.push(cur); cur = null; continue; }
    if (!cur) {
      const top = parseLine(line);
      if (top?.name === 'X-WR-CALNAME' && calname === null) calname = unescapeText(top.value.trim());
      continue;
    }
    const parsed = parseLine(line);
    if (parsed) cur.props.push(parsed);
  }

  const out = [];
  for (const ev of events) {
    const prop = (n) => ev.props.find((p) => p.name === n);
    const status = prop('STATUS')?.value?.toUpperCase();
    if (status === 'CANCELLED') continue;
    const dtstartProp = prop('DTSTART');
    const start = dtstartProp && parseIcsDate(dtstartProp.value, dtstartProp.params);
    if (!start) continue;

    const dtendProp = prop('DTEND');
    let end = dtendProp && parseIcsDate(dtendProp.value, dtendProp.params);
    if (!end) {
      const dur = parseDuration(prop('DURATION')?.value);
      end = { ts: start.ts + (dur ?? (start.allDay ? DAY : 30 * MIN)), allDay: start.allDay };
    }
    const durationMs = Math.max(end.ts - start.ts, start.allDay ? DAY : 15 * MIN);
    const title = unescapeText(prop('SUMMARY')?.value || '(untitled)');
    // Where it is, as the calendar wrote it (Phase 12a): cleaned and cut (places.js); none is null.
    const location = cleanLocation(unescapeText(prop('LOCATION')?.value ?? ''));
    const baseUid = prop('UID')?.value || `${title}-${start.ts}`;

    const exdates = new Set();
    for (const p of ev.props.filter((x) => x.name === 'EXDATE')) {
      for (const v of p.value.split(',')) {
        const d = parseIcsDate(v.trim(), p.params);
        if (d) exdates.add(d.ts);
      }
    }

    const rrule = prop('RRULE')?.value;
    const starts = rrule
      ? expandRRule(rrule, start.ts, windowStart - durationMs, windowEnd, exdates)
      : (start.ts + durationMs > windowStart && start.ts < windowEnd ? [start.ts] : []);

    // RECURRENCE-ID rows override a single occurrence of another VEVENT;
    // treat them as standalone occurrences and drop the overridden slot.
    const recurrenceId = prop('RECURRENCE-ID');
    const uidSuffix = recurrenceId ? `:override-${recurrenceId.value}` : '';
    const transparent = prop('TRANSP')?.value?.trim().toUpperCase() === 'TRANSPARENT';
    const attendees = ev.props.filter((p) => p.name === 'ATTENDEE')
      .map((p) => ({ address: addressOf(p.value), partstat: p.params.PARTSTAT ? p.params.PARTSTAT.toUpperCase() : null }));

    for (const s of starts) {
      out.push({
        uid: `${baseUid}${uidSuffix}:${s}`,
        overrides: recurrenceId ? `${baseUid}:${parseIcsDate(recurrenceId.value, recurrenceId.params)?.ts}` : null,
        title,
        start: s,
        end: s + durationMs,
        allDay: start.allDay,
        transparent,
        attendees,
        calname,
        location,
      });
    }
  }

  // Apply RECURRENCE-ID overrides: remove the base occurrence they replace.
  const overridden = new Set(out.filter((e) => e.overrides).map((e) => e.overrides));
  return out.filter((e) => !overridden.has(e.uid));
}

// ---------- Writing ----------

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
