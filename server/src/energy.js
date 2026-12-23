// What is easy, for a tired day (docs/superpowers/plans/2026-12-18-phase-10.md, Task 6, trimmed after
// its review): derived, never stored, never asked of the model. A task is light when what is left of it
// is at most the profile's small task, whatever its kind: one rule. Pure: no clock, no database. And
// the words of a tired day.
import { q, sayTime } from './words.js';

/** The profile's small task (small_task.minutes) when none is given. */
export const SMALL_DEFAULT = 30;

/** Whether `task` is light with `leftMinutes` left: at most `small` minutes. */
export function lightOf(task, leftMinutes, { small = SMALL_DEFAULT } = {}) {
  return leftMinutes <= small;
}

// ---------- the words (Task 7) ----------

/** Said when low is set. */
export const LOW_WORDS = 'Taking it easy today. What has a date stays where it is.';
/** Said when low was set already, at `since`. */
export const lowAgainWords = (since) => `You said so at ${sayTime(since)}. Nothing was changed.`;
/** Said when low is ended by a sentence. */
export const NORMAL_WORDS = 'Back to the plan.';
export const NOTHING_EASY = 'Nothing easy is open right now.';

/**
 * The answer to "I want something easy": `tasks` (at most two light tasks that can be done now:
 * [{ title, minutes }]), `home` (the line at home, when said), `freeUntil` (when the time is the
 * owner's and nothing is due before then). → a sentence
 */
export function easyWords(tasks, { home = null, freeUntil = null } = {}) {
  const first = tasks.length
    ? `Easy now: ${tasks.map((t) => `${q(t.title)}, ${t.minutes} minute${t.minutes === 1 ? '' : 's'}`).join(', or ')}.`
    : `${NOTHING_EASY}${freeUntil ? ` Nothing is due before ${sayTime(freeUntil)}.` : ''}`;
  return home ? `${first} ${home}` : first;
}
