// Every sentence of Phase 9's question and references (docs/superpowers/plans/2026-12-17-phase-9.md,
// Tasks 4, 5, 8): which one, the answers to it, "that", a day said, what was worked on. Pure but for
// the local-day arithmetic on the server's clock (the planning zone), as intents.js askAt does.
import { q } from './words.js';

export const UNCHANGED = 'Nothing was changed.';
export const GO_BACK = 'Say ‘undo that’ to go back.';
const ORDINALS = ['first', 'second', 'third'];
/** The most words of a title said in a question: three options stay under 60 words. */
export const TITLE_WORDS = 10;

/** "‘A’ or ‘B’", "‘A’, ‘B’ or ‘C’". */
const orList = (xs) => `${xs.slice(0, -1).join(', ')} or ${xs.at(-1)}`;
/** A title as a question says it: quoted, cut at TITLE_WORDS words (and at q's length). */
const titleSaid = (title) => {
  const words = String(title ?? '').trim().split(/\s+/);
  return q(words.length > TITLE_WORDS ? `${words.slice(0, TITLE_WORDS).join(' ')}…` : words.join(' '));
};

/** The question for two or three records: their titles, and how to answer. */
export function whichWords(titles) {
  const answers = titles.map((_, i) => `‘the ${ORDINALS[i]} one’`);
  return `Which one: ${orList(titles.map(titleSaid))}? Say ${orList(answers)}.`;
}
/** Four or more fit. */
export const manyWords = (n, what = 'task') => (what === 'project' ? `${n} projects are called that. Say its whole name.` : `${n} tasks are called that. Say its whole title.`);
export const CANCELLED = `OK. ${UNCHANGED}`;
export const GONE = `That one is no longer open. ${UNCHANGED}`;
