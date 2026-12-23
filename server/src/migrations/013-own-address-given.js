// Whose calendar it is, as the owner says (docs/superpowers/plans/2026-12-12-phase-7.md, Phase 7b E1,
// review M9): one column on calendar_sources.
// - calendar_sources.own_address_given: NULL (found from the source, attendance.js ownAddressOf, as
//   before), 'none' (nobody: nothing from this calendar is treated as declined), or the owner's
//   address in lower case, used in place of the one found.
// No row changes in any column it had: every source starts at NULL, so the next sync finds the same
// address it found before and announces exactly what it announced. calendar_sources is not journaled.
// Released: never edit; add a new migration.

export default {
  version: 13,
  name: 'own-address-given',
  up(db) {
    db.exec('ALTER TABLE calendar_sources ADD COLUMN own_address_given TEXT;');
  },
};
