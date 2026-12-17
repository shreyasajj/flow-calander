// What a name said names (docs/superpowers/plans/2026-12-17-phase-9.md, Task 2): the rule every
// sentence that may write uses to find its record. Pure: no clock, no database.

/** A task's name as said: "the report" is the report. */
export const bare = (name) => name.replace(/^(?:the|my) /, '');
/** Words that name nothing by themselves: a title's other words are its content (review H1). */
export const SMALL = new Set(['the', 'a', 'an', 'my', 'our', 'your', 'his', 'her', 'their', 'its', 'this', 'that', 'some', 'to', 'for', 'with', 'of', 'on', 'in', 'at', 'by', 'and', 'or', 'from', 'about', 'up', 'me', 'i', 'it']);
export const contentWords = (words) => words.split(' ').filter((w) => w && !SMALL.has(w));
/**
 * How a name said names a title (both as words): 'whole' when it is the title, or when its content
 * words, at least two or all of the title's, are a run of the title's content words in order ("paint
 * fence" names "Paint the fence": a decision taken by default after the 9a review); 'part' when the
 * title only holds it as whole words ("the dog" in "Walk the dog"); else null. Only 'whole' may cause
 * a write from an ordinary sentence (review H1: "the dog is waiting for a walk" names no task).
 */
export function nameFit(title, name) {
  const n = bare(name);
  const said = contentWords(n);
  const own = contentWords(title);
  if ((said.length >= 2 || (said.length && said.length === own.length)) && runOf(own, said)) return 'whole';
  if (title !== n && !` ${title} `.includes(` ${n} `)) return null;
  return said.join(' ') === own.join(' ') || said.length >= 2 ? 'whole' : 'part';
}
/** Whether `said` is a run of `own`: the same words, next to each other, in order. */
const runOf = (own, said) => ` ${own.join(' ')} `.includes(` ${said.join(' ')} `);
/** A name as words: lower case, apostrophes removed, punctuation to spaces (no leading word dropped: a project may be called "Flow"). */
export const plainWords = (text) => String(text).toLowerCase().replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// ---------- one decision for every name said (Phase 9) ----------

/** The most records a question names: with more, "say its whole title". */
export const ASK_MAX = 3;
const byAge = (a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * What to do with the records a name fits whole: { one } act on it; { ask: [records, oldest first,
 * ties by id] } for two or three; { many: n, first } for more; { none: true, part } for none (what the
 * sentence did before: `part` says whether a title held the name only in part).
 */
export function decide(whole, part = false) {
  if (whole.length === 1) return { one: whole[0] };
  const sorted = [...whole].sort(byAge);
  if (whole.length > ASK_MAX) return { many: whole.length, first: sorted[0] };
  if (whole.length) return { ask: sorted };
  return { none: true, part };
}

/** The words that mean the one thing Flow last named. */
export const REFERENCE = ['that', 'it', 'this', 'that one', 'this one'];
/** Whether the name said (as words) is a reference. */
export const refersTo = (name) => REFERENCE.includes(name);

const ORDINAL = [/^(?:the )?first(?: one)?$|^number one$|^1$/, /^(?:the )?second(?: one)?$|^number two$|^2$/, /^(?:the )?third(?: one)?$|^number three$|^3$/];
const CANCEL = /^(?:neither(?: of them)?|none(?: of them)?|never ?mind|cancel|no thanks)$/;
/** Lower case, apostrophes dropped, punctuation to spaces, a leading "hey", "ok", "flow", "please" or "actually" and a trailing "please" dropped. */
const answerWords = (text) => {
  const words = plainWords(text).split(' ').filter(Boolean);
  while (words.length && ['hey', 'ok', 'okay', 'flow', 'please', 'actually'].includes(words[0])) words.shift();
  if (words.at(-1) === 'please') words.pop();
  return words.join(' ');
};

/**
 * The answer a sentence gives to a question with `options` ([{ n, title }]): { n } (an ordinal, a
 * digit, "number two", or the words of exactly one option: its content words hold every content word
 * said and no other option's do), { cancel: true } ("neither", "never mind", "cancel"), or null (not an
 * answer).
 */
export function chosen(sentence, options) {
  const said = answerWords(sentence);
  if (CANCEL.test(said)) return { cancel: true };
  const at = ORDINAL.findIndex((re) => re.test(said));
  if (at >= 0) return at < options.length ? { n: options[at].n } : null;
  const words = contentWords(bare(said));
  if (!words.length) return null;
  const holds = options.filter((o) => {
    const own = new Set(contentWords(plainWords(o.title)));
    return words.every((w) => own.has(w));
  });
  return holds.length === 1 ? { n: holds[0].n } : null;
}
