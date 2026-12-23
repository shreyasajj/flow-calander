// The tables the journal records (docs/ARCHITECTURE.md §7.2): while an act is open (a row in
// journal_open, journal.js), a trigger on each writes one image per row changed to journal_changes.
// The triggers are generated from each table's own columns, so a column added later is recorded as
// soon as installJournalTriggers runs again (docs/MIGRATIONS.md §5: a migration that changes a
// journaled table's columns ends by calling it). Takes db; never imports ./db.js.

/** Columns never compared and never restored: an undo raises them like any write. */
export const BOOKKEEPING = ['version', 'updated_at'];

/**
 * The closed list: table → { key, ops, when?: { insert?, update?, delete? } (SQL over NEW/OLD),
 * only?: column (an update is recorded only when this column changed) }.
 * - events: only an event Flow owns, neither imported (source_id) nor an occurrence of a series
 *   (series_id): their truth is a calendar or a rule, rebuilt on its own clock.
 * - schedule_blocks: only pinning and unpinning; every other block write is the planner's.
 * - capture_items: updates only (an item is made with its capture; sorting it is the act).
 * - focus_sessions: inserts and deletes only (below).
 */
export const JOURNALED = {
  tasks: { key: 'id', ops: ['insert', 'update', 'delete'] },
  projects: { key: 'id', ops: ['insert', 'update', 'delete'] },
  events: {
    key: 'id',
    ops: ['insert', 'update', 'delete'],
    when: {
      insert: 'NEW.source_id IS NULL AND NEW.series_id IS NULL',
      update: 'COALESCE(OLD.source_id, NEW.source_id) IS NULL AND COALESCE(OLD.series_id, NEW.series_id) IS NULL',
      delete: 'OLD.source_id IS NULL AND OLD.series_id IS NULL',
    },
  },
  schedule_blocks: { key: 'id', ops: ['update'], only: 'locked' },
  day_overrides: { key: 'day', ops: ['insert', 'update', 'delete'] },
  day_windows: { key: 'id', ops: ['insert', 'update', 'delete'] },
  day_state: { key: 'day', ops: ['insert', 'update', 'delete'] },
  capture_items: { key: 'id', ops: ['update'] },
  // A start is an insert; a deleted task takes its sessions with it and an undo brings them back.
  // Every other change of a session is a fact (time worked) and leaves no image.
  focus_sessions: { key: 'id', ops: ['insert', 'delete'] },
  // What the owner says when stopping (8a): each added, changed or removed in an act of its own, or
  // with the project or task it goes with.
  checkpoints: { key: 'id', ops: ['insert', 'update', 'delete'] },
  // What the owner said to remember (Phase 9): added, changed and deleted each as an act; a line
  // about one holds none of its words, only its images do (forgetting removes those).
  memories: { key: 'id', ops: ['insert', 'update', 'delete'] },
  // What is kept up at home and a tired day (Phase 10): each write one act of the owner's, undone by its images.
  upkeep_items: { key: 'id', ops: ['insert', 'update', 'delete'] },
  day_energy: { key: 'day', ops: ['insert', 'update', 'delete'] },
  // A way there remembered (Phase 12a): taught inside the owner's act that stated an event's travel, so
  // that act's undo takes the place back with it; set as an act of its own. A clear removes its images.
  places: { key: 'key', ops: ['insert', 'update', 'delete'] },
};

/** A table's columns, in order. */
export const columnsOf = (db, table) => db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table).map((c) => c.name);

const image = (side, columns) => `json_object(${columns.map((c) => `'${c}', ${side}."${c}"`).join(', ')})`;

/**
 * The SQL of every journal trigger, from the tables' columns as they are now. → [{ name, sql }]
 * A table that does not exist yet (a later migration makes it; migration 9 runs before it) has no
 * columns and gets no trigger: the triggers are installed again once every migration has run.
 */
export function journalTriggers(db) {
  const out = [];
  for (const [table, spec] of Object.entries(JOURNALED)) {
    const columns = columnsOf(db, table);
    if (!columns.length) continue;
    const compared = columns.filter((c) => !BOOKKEEPING.includes(c));
    for (const op of spec.ops) {
      const conditions = ['EXISTS (SELECT 1 FROM journal_open)'];
      if (spec.when?.[op]) conditions.push(`(${spec.when[op]})`);
      if (op === 'update') {
        // Only a change the owner could see: a write that moves nothing but bookkeeping is not one.
        conditions.push(spec.only ? `OLD."${spec.only}" IS NOT NEW."${spec.only}"` : `(${compared.map((c) => `OLD."${c}" IS NOT NEW."${c}"`).join(' OR ')})`);
      }
      const side = op === 'delete' ? 'OLD' : 'NEW';
      const before = op === 'insert' ? 'NULL' : image('OLD', columns);
      const after = op === 'delete' ? 'NULL' : image('NEW', columns);
      const name = `journal_${table}_${op}`;
      out.push({
        name,
        sql: `CREATE TRIGGER ${name} AFTER ${op.toUpperCase()}${spec.only ? ` OF "${spec.only}"` : ''} ON ${table} WHEN ${conditions.join(' AND ')}
BEGIN
  INSERT INTO journal_changes (entry_id, tbl, row_id, op, before, after)
  VALUES ((SELECT entry_id FROM journal_open), '${table}', ${side}."${spec.key}", '${op}', ${before}, ${after});
END`,
      });
    }
  }
  return out;
}

/**
 * Drop and create every journal trigger from each table's own columns. Idempotent; when the
 * triggers installed are already those, it writes nothing (start-up calls it every time).
 */
export function installJournalTriggers(db) {
  const installed = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'journal\\_%' ESCAPE '\\' ORDER BY name").all();
  const wanted = journalTriggers(db).sort((a, b) => (a.name < b.name ? -1 : 1));
  if (JSON.stringify(installed.map((t) => [t.name, t.sql])) === JSON.stringify(wanted.map((t) => [t.name, t.sql]))) return;
  db.transaction(() => {
    for (const { name } of installed) db.exec(`DROP TRIGGER "${name}"`);
    for (const { sql } of wanted) db.exec(sql);
  })();
}
