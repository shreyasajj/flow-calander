// Every migration, in order. An explicit list (no directory scanning) so it is visible to the
// linter and to coverage.
import baseline from './001-baseline.js';
import captures from './002-captures.js';
import tokensSessions from './003-tokens-sessions.js';
import plans from './004-plans.js';
import taskPlanningFields from './005-task-planning-fields.js';
import taskDoneAt from './006-task-done-at.js';
import profile from './007-profile.js';
import dayWindows from './008-day-windows.js';
import journal from './009-journal.js';

export const MIGRATIONS = [baseline, captures, tokensSessions, plans, taskPlanningFields, taskDoneAt, profile, dayWindows, journal];
