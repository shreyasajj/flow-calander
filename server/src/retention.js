// What Flow keeps and for how long, in one table, and the day's deletes (Phase 14, R1). What the
// owner said, did and timed is never deleted by a clock; Flow's own by-products keep fixed bounds,
// each a constant of the module that writes them, named here. Takes `db` and `now`; never imports
// ./db.js, and imports nothing that plans, says or sends.
import { prune } from './journal.js';
import { pruneNudges } from './nudge-store.js';
import { WINDOW_DAYS } from './triggers.js';

/** What the trigger readings need kept, whatever else changes (triggers.js WINDOW_DAYS; plan-store.js). */
export const FLOOR_DAYS = WINDOW_DAYS;
export const FLOOR_PLANS = 20;

const NEVER = 'never by a clock';
/**
 * Every kind of record, what is kept and by which bound: the one table README.md shows and the tests
 * read. Between them, `tables` names every table of the schema exactly once.
 */
export const KEEPS = [
  {
    what: 'Tasks, events, projects, notes, thoughts and their items, memories, home upkeep, places, what was learned, focus sessions, your days and hours, settings, calendars, friends and tokens',
    tables: ['tasks', 'events', 'event_series', 'series_exceptions', 'projects', 'checkpoints', 'captures', 'capture_items', 'memories', 'upkeep_items', 'day_energy', 'places', 'learned', 'focus_sessions',
      'profile', 'day_profiles', 'availability_windows', 'weekday_profiles', 'day_overrides', 'day_windows', 'day_state', 'transition_costs', 'settings', 'calendar_sources', 'buddies', 'api_tokens', 'schema_migrations'],
    kept: 'Until you delete them (a session goes with its task)',
    by: [NEVER],
  },
  { what: 'Questions Flow answered', tables: [], kept: '7 days', by: ['COMMAND_KEEP_MS'] },
  { what: 'The list of changes', tables: ['journal', 'journal_open'], kept: '90 days; over 5,000 lines the oldest past 28 days go', by: ['ENTRIES_KEPT_MS', 'ENTRIES_KEPT', 'FLOOR_DAYS'] },
  { what: 'What a change can be undone from', tables: ['journal_changes'], kept: '7 days', by: ['IMAGES_KEPT_MS'] },
  { what: 'What Flow said', tables: ['nudges', 'nudge_deliveries', 'notifications'], kept: '90 days after its time; messages until cleared', by: ['PRUNE_AFTER_MS'] },
  { what: 'Plans', tables: ['plans', 'schedule_blocks', 'pushed_blocks'], kept: 'The last 20; the blocks of the plan in force', by: ['PLANS_KEPT'] },
  { what: 'Sensor readings', tables: ['signals'], kept: '12 hours believed, a week kept', by: ['SIGNAL_TTL_MS', 'KEPT_AFTER_MS'] },
  { what: 'Sign-ins and Flow\'s own bookkeeping', tables: ['sessions', 'kv'], kept: 'Until they end', by: ['sessions.expires'] },
  { what: 'Daily copies; copies before an upgrade', tables: [], kept: '7; 5', by: ['DAILY_KEPT', 'migrate.js keep'] },
];

/**
 * The day's deletes, after the day's copy: only Flow's own records past their bounds (the journal,
 * then what Flow said). → { journal: { images, entries }, nudges }
 */
export function keepWithinBounds(db, now) {
  return { journal: prune(db, now), nudges: pruneNudges(db, now) };
}
