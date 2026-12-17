// What a name said names (docs/superpowers/plans/2026-12-17-phase-9.md, Task 2): the rule every
// sentence that may write uses to find its record. Pure: no clock, no database.

/** A task's name as said: "the report" is the report. */
export const bare = (name) => name.replace(/^(?:the|my) /, '');
/** Words that name nothing by themselves: a title's other words are its content (review H1). */
export const SMALL = new Set(['the', 'a', 'an', 'my', 'our', 'your', 'his', 'her', 'their', 'its', 'this', 'that', 'some', 'to', 'for', 'with', 'of', 'on', 'in', 'at', 'by', 'and', 'or', 'from', 'about', 'up', 'me', 'i', 'it']);
export const contentWords = (words) => words.split(' ').filter((w) => w && !SMALL.has(w));
/**
 * How a name said names a title (both as words): 'whole' when it is the title, or holds at least two
 * of the title's content words in order; 'part' when the title only holds it as whole words ("the
 * dog" in "Walk the dog"); else null. Only 'whole' may cause a write from an ordinary sentence (review
 * H1: "the dog is waiting for a walk" names no task).
 */
export function nameFit(title, name) {
  const n = bare(name);
  if (title !== n && !` ${title} `.includes(` ${n} `)) return null;
  const said = contentWords(n);
  return said.join(' ') === contentWords(title).join(' ') || said.length >= 2 ? 'whole' : 'part';
}
/** A name as words: lower case, apostrophes removed, punctuation to spaces (no leading word dropped: a project may be called "Flow"). */
export const plainWords = (text) => String(text).toLowerCase().replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
