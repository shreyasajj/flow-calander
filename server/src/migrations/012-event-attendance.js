// What the owner is not going to (docs/superpowers/plans/2026-12-12-phase-7.md, Phase 7b E1): two
// columns on events and one on calendar_sources, filled by the next calendar sync (sync.js).
// - events.transparent: 1 when the calendar marks the entry free (TRANSP:TRANSPARENT), else 0.
// - events.own_partstat: the owner's own PARTSTAT in upper case (DECLINED, TENTATIVE, …) when the
//   owner's address is known and is among the attendees, else NULL.
// - calendar_sources.own_address: the owner's address for that calendar (attendance.js ownAddressOf),
//   or NULL when it cannot be known; shown read-only in GET /api/sources.
// No row changes in any column it had: every event starts as transparent = 0, own_partstat = NULL,
// so on the day of the upgrade Flow plans the same block ids at the same times and announces exactly
// what it announced before. Planning reads neither column in this phase (D20). events is journaled:
// the triggers are installed again so the journal's images hold the new columns (MIGRATIONS.md §5
// rule 8); calendar_sources is not journaled.
// Released: never edit; add a new migration.
import { installJournalTriggers } from '../journal-triggers.js';

export default {
  version: 12,
  name: 'event-attendance',
  up(db) {
    db.exec(`
ALTER TABLE events ADD COLUMN transparent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN own_partstat TEXT;
ALTER TABLE calendar_sources ADD COLUMN own_address TEXT;
`);
    installJournalTriggers(db);
  },
};
