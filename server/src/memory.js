// What the owner tells Flow to remember (docs/superpowers/plans/2026-12-17-phase-9.md, Tasks 6, 7):
// what a sentence asks to keep, the small stemmer, recall by words, and every sentence Flow says about
// memories. Pure: no clock, no database. Nothing here writes, shortens, infers or reads a memory for
// anything but finding it again.
import { SMALL, plainWords } from './naming.js';

/** The most characters a memory holds, after trimming. */
export const MEMORY_MAX = 2000;
/** The fewest words after the command for a sentence to be a memory. */
export const MEMORY_WORDS = 3;
/** The kinds of memory. */
export const KINDS = ['note', 'decision'];
/** Where a memory came from. */
export const SOURCES = ['said', 'typed', 'inbox', 'share', 'checkpoint'];
/** How many a search returns unless asked, and at most. */
export const RECALL_LIMIT = 5;
export const RECALL_MAX = 20;
/** The most words of a memory said aloud. */
export const SAID_WORDS = 40;

/** The leading words a sentence may begin with before its command (intents.js normalizeUtterance drops them too). */
const LEADING = '(?:(?:hey|ok|okay|flow|please|actually)\\b[\\s,.!]*)*';
/** The command, its kind. "Decision:" only with its colon as typed. */
const COMMANDS = [
  [/^(?:remember that|remember this|keep in mind(?: that)?|for the record)\b/i, 'note'],
  [/^(?:i decided that|i['’]?ve decided that|i have decided that|we decided that)\b/i, 'decision'],
  [/^decision\s*:/i, 'decision'],
];
const ALONE = /^(?:remember that|remember this)$/;

/**
 * What a sentence asks to remember, read from the words as said (the text keeps its punctuation).
 * → { kind, text } | { alone: true } ("remember that" with nothing after) | { tooLong: true, kind } |
 * null (not a memory: no command, fewer than three words after it, or shared from elsewhere).
 */
export function memorySaid(text, { source } = {}) {
  if (source === 'share') return null;
  const lead = String(text ?? '').match(new RegExp(`^\\s*${LEADING}`, 'i'))[0];
  const rest = String(text ?? '').slice(lead.length);
  if (ALONE.test(plainWords(rest))) return { alone: true };
  for (const [command, kind] of COMMANDS) {
    const m = rest.match(command);
    if (!m) continue;
    const words = rest.slice(m[0].length).replace(/^[\s:,.;-]+/, '').trim();
    if (plainWords(words).split(' ').filter(Boolean).length < MEMORY_WORDS) return null;
    return words.length > MEMORY_MAX ? { tooLong: true, kind } : { kind, text: words };
  }
  return null;
}

/** A word as the stemmer reads it: lower case, apostrophes dropped, one ending of four taken off when three letters stay. */
export const stem = (word) => stemPlain(String(word).toLowerCase().replace(/['’`]/g, ''));
/** The stem of a word already plain (plainWords: lower case, no apostrophe). */
const stemPlain = (w) => {
  for (const end of ['ing', 'ed', 'es', 's']) if (w.endsWith(end) && w.length - end.length >= 3) return w.slice(0, -end.length);
  return w;
};
/** The stems of the content words of a query, each once. */
export const queryStems = (query) => [...new Set(plainWords(query).split(' ').filter((w) => w && !SMALL.has(w)).map(stem))];

/**
 * The rows that match `query`: each holds at least half (rounded up) of its content words, by stem.
 * Ordered by words matched, then newest; at most `limit` (5 unless asked, at most 20). A query with no
 * content word matches nothing. → { rows, count } (count: how many matched before the cut)
 */
export function recall(rows, query, { kind, limit = RECALL_LIMIT } = {}) {
  const want = queryStems(query);
  if (!want.length) return { rows: [], count: 0 };
  const floor = Math.ceil(want.length / 2);
  const wanted = new Set(want);
  const found = rows.filter((r) => !kind || r.kind === kind).map((r) => {
    const own = plainWords(r.text);
    // A stem is the start of its word, so a text that holds fewer of them than the floor cannot match.
    if (want.filter((s) => own.includes(s)).length < floor) return { r, n: 0 };
    const held = new Set();
    for (const word of own.split(' ')) {
      const s = stemPlain(word);
      if (wanted.has(s)) held.add(s);
    }
    return { r, n: held.size };
  }).filter((x) => x.n >= floor)
    .sort((a, b) => b.n - a.n || b.r.created_at - a.r.created_at || (a.r.id < b.r.id ? 1 : -1));
  return { rows: found.slice(0, Math.min(RECALL_MAX, Math.max(1, limit))).map((x) => x.r), count: found.length };
}

// ---------- words ----------

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "3 December", with the year when it is not this one (the server's clock, the planning zone). */
const dayOf = (ts, now) => {
  const d = new Date(ts);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === new Date(now).getFullYear() ? '' : ` ${d.getFullYear()}`}`;
};
/** A memory's words said back: cut at a word within SAID_WORDS words, an ellipsis when cut. */
export function saidText(text) {
  const words = String(text).trim().split(/\s+/);
  return words.length > SAID_WORDS ? `${words.slice(0, SAID_WORDS).join(' ')}…` : words.join(' ');
}

export const REMEMBERED = { note: 'Remembered.', decision: 'Remembered as a decision.' };
export const ASK_WORDS = 'Say ‘remember that’ and then what to keep.';
export const TOO_LONG = 'That is too long to remember whole, so I kept it as a thought.';
export const NOTHING_MATCHES = 'Nothing remembered matches that.';
export const NO_SESSION = 'Remembered. No session was open, so it is not on a project.';

/** What is said for a search by voice: the best match, and how many more there are. */
export function foundWords({ rows, count }, now) {
  if (!rows.length) return NOTHING_MATCHES;
  const more = count - 1;
  return `You said, on ${dayOf(rows[0].created_at, now)}: ‘${saidText(rows[0].text)}’${more > 0 ? `, and ${more} more in Flow` : ''}.`;
}

/** The summary of a journal line about a memory: none of its words. */
export const SUMMARIES = {
  add: (kind) => (kind === 'decision' ? 'A decision remembered' : 'A note remembered'),
  change: (kind) => (kind === 'decision' ? 'A remembered decision changed' : 'A remembered note changed'),
  delete: (kind) => (kind === 'decision' ? 'A remembered decision deleted' : 'A remembered note deleted'),
  forget: () => 'Something remembered was forgotten for good',
};
