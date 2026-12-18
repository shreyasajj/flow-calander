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
import focusSessions from './010-focus-sessions.js';
import nudges from './011-nudges.js';
import eventAttendance from './012-event-attendance.js';
import ownAddressGiven from './013-own-address-given.js';
import projectsCheckpoints from './014-projects-checkpoints.js';
import checkpointsSession from './015-checkpoints-session.js';
import waiting from './016-waiting.js';
import memories from './017-memories.js';
import upkeepEnergy from './018-upkeep-energy.js';
import learning from './019-learning.js';
import places from './020-places.js';
import signals from './021-signals.js';
import { migrate } from '../migrate.js';
import { installJournalTriggers } from '../journal-triggers.js';

export const MIGRATIONS = [baseline, captures, tokensSessions, plans, taskPlanningFields, taskDoneAt, profile, dayWindows, journal, focusSessions, nudges, eventAttendance, ownAddressGiven, projectsCheckpoints, checkpointsSession, waiting, memories, upkeepEnergy, learning, places, signals];

/**
 * Bring `db` up to the newest migration (migrate.js), then install the journal triggers from the
 * tables as they are now: a journaled table a later migration made has its triggers even when an
 * earlier migration installed them before it existed. → migrate's result
 */
export function upgrade(db, migrations = MIGRATIONS, options = {}) {
  const result = migrate(db, migrations, options);
  installJournalTriggers(db);
  return result;
}
