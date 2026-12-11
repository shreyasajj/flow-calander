// What kind of thing each record is, and when everything with a date must be started — pure, like
// plan.js: reads no clock and touches no database (docs/SCHEDULING.md §9).

/** The kinds of obligation (docs/PRODUCT_SPEC.md §11), owed first. */
export const CLASSES = ['commitment', 'responsibility', 'rest', 'household', 'professional', 'personal_project', 'optional', 'idea'];

const REST = new Set(['rest', 'eating', 'social']);
const HOUSEHOLD = new Set(['household', 'errand']);

/**
 * The class of a record: { type: 'event' } | { type: 'task', ...task row } | { type: 'idea' }.
 * First match wins: a timed event or a hard deadline is a commitment; a task owed to someone else,
 * with a soft date or ASAP is a responsibility; then by the kind of activity, then by area. Derived,
 * never stored: nothing for the owner to keep up to date.
 */
export function classOf(record) {
  if (record.type === 'event') return 'commitment';
  if (record.type === 'idea') return 'idea';
  const dated = record.deadline_ts != null;
  if (dated && record.deadline_kind === 'hard') return 'commitment';
  if (record.commitment === 'external' || dated || record.priority === 'asap') return 'responsibility';
  if (REST.has(record.context)) return 'rest';
  if (HOUSEHOLD.has(record.context)) return 'household';
  if (record.category === 'work') return 'professional';
  return record.project_id ? 'personal_project' : 'optional';
}

/** Whether a class is something owed (commitment or responsibility), as opposed to something chosen. */
export const isOwed = (cls) => cls === 'commitment' || cls === 'responsibility';
