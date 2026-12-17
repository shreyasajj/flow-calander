// What is easy, for a tired day (docs/superpowers/plans/2026-12-18-phase-10.md, Task 6): derived, never
// stored, never asked of the model. A task is light when what is left of it is short (the profile's
// small task), or when it is admin, household or an errand with at most an hour left. Pure: no clock,
// no database.

/** The kinds of activity (tasks.context) that are light with up to LIGHT_KIND_MAX minutes left. */
export const LIGHT_KINDS = ['admin', 'household', 'errand'];
export const LIGHT_KIND_MAX = 60;
/** The profile's small task (small_task.minutes) when none is given. */
export const SMALL_DEFAULT = 30;

/** Whether `task` is light with `leftMinutes` left: at most `small` minutes, or a light kind with at most an hour. */
export function lightOf(task, leftMinutes, { small = SMALL_DEFAULT } = {}) {
  return leftMinutes <= small || (LIGHT_KINDS.includes(task.context) && leftMinutes <= LIGHT_KIND_MAX);
}
