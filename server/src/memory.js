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
/** The most words of a memory said aloud, and the most characters (a text with no spaces; review L1). */
export const SAID_WORDS = 40;
export const SAID_CHARS = 280;

/** The leading words a sentence may begin with before its command (intents.js normalizeUtterance drops them too). */
const LEADING = '(?:(?:hey|ok|okay|flow|please|actually)\\b[\\s,.!]*)*';
/** The command, its kind. "Decision:" only with its colon as typed. */
const COMMANDS = [
  // "For the record" before a stop or the start of a clause, not inside a name: "the record player" (review L9).
  [/^(?:remember that|remember this|keep in mind(?: that)?|for the record(?=\s*[,:;—–-]|\s+(?:that|the|a|an|my|our|your|his|her|their|this|these|those|it|its|we|i|i['’]m|there|he|she|they|you)\b))\b/i, 'note'],
  [/^(?:i decided that|i['’]?ve decided that|i have decided that|we decided that)\b/i, 'decision'],
  [/^decision\s*:/i, 'decision'],
];
const ALONE = /^(?:remember that|remember this)$/;

/**
 * What a sentence asks to remember, read from the words as said (the text keeps its punctuation).
 * → { kind, text } | { alone: true } ("remember that" with nothing after) | { tooLong: true, kind } |
 * null (not a memory: no command, fewer than three words after it (two do when one is a number of three
 * digits or more), or shared from elsewhere).
 */
export function memorySaid(text, { source } = {}) {
  if (source === 'share') return null;
  const lead = String(text ?? '').match(new RegExp(`^\\s*${LEADING}`, 'i'))[0];
  const rest = String(text ?? '').slice(lead.length);
  if (ALONE.test(plainWords(rest))) return { alone: true };
  for (const [command, kind] of COMMANDS) {
    const m = rest.match(command);
    if (!m) continue;
    const words = rest.slice(m[0].length).replace(/^[\s:,.;—–-]+/, '').trim();
    // Two words do when one is a number of three digits or more: "remember that code 4512" (review L9).
    const n = plainWords(words).split(' ').filter(Boolean).length;
    if (n < MEMORY_WORDS && !(n === MEMORY_WORDS - 1 && /\d{3,}/.test(words))) return null;
    return words.length > MEMORY_MAX ? { tooLong: true, kind } : { kind, text: words };
  }
  return null;
}

/**
 * A word as the stemmer reads it: lower case, apostrophes dropped; then one ending taken off when
 * three letters stay ("ing" or "ed" from a stem with a vowel, "es" after ss, x, z, ch or sh, else
 * "s" but not "ss"), an e put back or a doubled letter undone after "ing" and "ed" (moving, move;
 * stopping, stop), and a final e dropped from a long stem (review M5: "notes" and "note" are one stem,
 * "not" another). The stem, less a final e, begins its word: recall's fast path reads that.
 */
export const stem = (word) => stemPlain(String(word).toLowerCase().replace(/['’`]/g, ''));
const VOWELS = 'aeiou';
/** Whether letter i of w is a vowel: a, e, i, o, u, or y after a consonant. */
const vowelAt = (w, i) => VOWELS.includes(w[i]) || (w[i] === 'y' && i > 0 && !vowelAt(w, i - 1));
/** How many times a vowel is followed by a consonant. */
const measure = (w) => {
  let m = 0;
  for (let i = 1; i < w.length; i++) if (!vowelAt(w, i) && vowelAt(w, i - 1)) m += 1;
  return m;
};
/** Consonant, vowel, consonant at the end, the last not w, x or y ("mov", "not"). */
const shortEnd = (w) => {
  const n = w.length;
  return n >= 3 && !vowelAt(w, n - 1) && vowelAt(w, n - 2) && !vowelAt(w, n - 3) && !'wxy'.includes(w[n - 1]);
};
const hasVowel = (w) => {
  for (let i = 0; i < w.length; i++) if (vowelAt(w, i)) return true;
  return false;
};
const STEMS = new Map();
const STEMS_KEPT = 20000;
/** The stem of a word already plain, read once and kept (at most STEMS_KEPT words, then begun again). */
const stemPlain = (w) => {
  let s = STEMS.get(w);
  if (s === undefined) {
    if (STEMS.size >= STEMS_KEPT) STEMS.clear();
    s = stemOnce(w);
    STEMS.set(w, s);
  }
  return s;
};
/** The stem of a word already plain (plainWords: lower case, no apostrophe). */
const stemOnce = (w) => {
  // Only a word ending in s, d, g or e can lose anything.
  if (!'sdge'.includes(w[w.length - 1])) return w;
  let b = w;
  const end = ['ing', 'ed'].find((e) => w.endsWith(e) && w.length - e.length >= 3 && hasVowel(w.slice(0, -e.length)));
  if (end) {
    b = w.slice(0, -end.length);
    if (/(?:at|bl|iz)$/.test(b)) b += 'e';
    else if (/([^aeioulsz])\1$/.test(b)) b = b.slice(0, -1);
    else if (measure(b) === 1 && shortEnd(b)) b += 'e';
  } else if (/(?:ss|x|z|ch|sh)es$/.test(w) && w.length - 2 >= 3) b = w.slice(0, -2);
  else if (w.endsWith('s') && !w.endsWith('ss') && w.length - 1 >= 3) b = w.slice(0, -1);
  if (b.endsWith('e') && b.length - 1 >= 3) {
    const less = b.slice(0, -1);
    const m = measure(less);
    if (m > 1 || (m === 1 && !shortEnd(less))) b = less;
  }
  return b;
};
/** The stems of the content words of a query, each once. */
export const queryStems = (query) => [...new Set(plainWords(query).split(' ').filter((w) => w && !SMALL.has(w)).map(stem))];

/**
 * The rows that match `query`: each holds at least half (rounded up) of its content words, by stem.
 * Ordered by words matched, then newest; at most `limit` (5 unless asked, at most 20). A query with no
 * content word matches nothing. → { rows, count } (count: how many matched before the cut)
 * `partial` (the page, as it is typed; review M6): the query's last content word, when no space ends
 * the query, is also held by any content word of the text that begins with it.
 */
export function recall(rows, query, { kind, limit = RECALL_LIMIT, partial = false } = {}) {
  const want = queryStems(query);
  if (!want.length) return { rows: [], count: 0 };
  const said = plainWords(query).split(' ').filter((w) => w && !SMALL.has(w));
  const typing = partial && !/\s$/.test(query) ? said[said.length - 1] : null;
  const typed = typing && stemPlain(typing);
  const floor = Math.ceil(want.length / 2);
  const wanted = new Set(want);
  const begins = want.map((s) => s.replace(/e$/, ''));
  const found = rows.filter((r) => !kind || r.kind === kind).map((r) => {
    const own = plainWords(r.text);
    // A stem, less a final e, is the start of its word, so a text that holds fewer of them than the floor cannot match.
    if (begins.filter((s) => own.includes(s)).length < floor) return { r, n: 0 };
    const held = new Set();
    for (const word of own.split(' ')) {
      const s = stemPlain(word);
      if (wanted.has(s)) held.add(s);
      // A stem, less a final e, begins the word typed, so the fast path above still holds for it.
      else if (typing && word.startsWith(typing) && !SMALL.has(word)) held.add(typed);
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
/**
 * A memory's words said back: its own end stop dropped (the sentence it is quoted in has one; review
 * L1), cut at a word within SAID_WORDS words and at SAID_CHARS characters, an ellipsis when cut.
 */
export function saidText(text) {
  const words = String(text).trim().replace(/[.!?…]+$/, '').split(/\s+/);
  const kept = words.slice(0, SAID_WORDS).join(' ');
  if (kept.length > SAID_CHARS) return `${kept.slice(0, SAID_CHARS)}…`;
  return words.length > SAID_WORDS ? `${kept}…` : kept;
}

export const REMEMBERED = { note: 'Remembered.', decision: 'Remembered as a decision.' };
/** A need kept as a note ("remember that I need to …"): it is not a task (Decision 3, taken by default). */
export const NOT_A_TASK = 'Remembered. It is not a task.';
/** Whether the words kept say something the owner needs to do. */
export const saysANeed = (words) => /^i\s+(?:need to|have to|must|ought to|should)\b/i.test(String(words).trim());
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
