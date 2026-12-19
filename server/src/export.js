// Everything of the owner's in one readable file (Phase 14, X1): every table of their data as it is
// stored, without passwords, tokens, fingerprints or calendar addresses. One consistent reading,
// nothing written. Not re-importable: the way to move or restore Flow is a backup file. Takes `db`
// and `now`; never imports ./db.js, and imports nothing that plans, says or sends.

export const EXPORT_VERSION = 1;

const WHOLE = { omit: [] };
/** Every table: exported (with the columns left out), or left out whole, each with its reason. */
export const TABLES = {
  tasks: WHOLE,
  projects: WHOLE,
  checkpoints: WHOLE,
  events: WHOLE,
  event_series: WHOLE,
  series_exceptions: WHOLE,
  captures: WHOLE,
  capture_items: WHOLE,
  memories: WHOLE,
  upkeep_items: WHOLE,
  day_energy: WHOLE,
  places: WHOLE,
  learned: WHOLE,
  focus_sessions: WHOLE,
  schedule_blocks: WHOLE,
  profile: WHOLE,
  day_profiles: WHOLE,
  availability_windows: WHOLE,
  weekday_profiles: WHOLE,
  day_overrides: WHOLE,
  day_windows: WHOLE,
  day_state: WHOLE,
  transition_costs: WHOLE,
  journal: WHOLE,
  nudges: WHOLE,
  signals: WHOLE,
  calendar_sources: { omit: ['url', 'username', 'password', 'last_error'], why: 'a calendar\'s address and sign-in: a feed\'s address is often itself the secret, and the last error can quote it' },
  buddies: { omit: ['secret'], why: 'the secret shared with a friend\'s Flow' },
  api_tokens: { omit: ['hash'], why: 'the fingerprint of an integration token' },
  settings: { rows: ['app'], why: 'the feed token, the password check and the Home Assistant token are left out; the settings as stored are in, and the addresses of your model, Whisper and Home Assistant are in it as you typed them' },
  sessions: { leftOut: 'sign-in sessions: fingerprints of what lets a device in' },
  kv: { leftOut: 'Flow\'s own bookkeeping' },
  plans: { leftOut: 'the plans Flow made and their timings; the plan in force is in schedule_blocks' },
  journal_changes: { leftOut: 'copies of rows already in the file, kept for undo' },
  journal_open: { leftOut: 'Flow\'s own bookkeeping of an act in progress' },
  nudge_deliveries: { leftOut: 'when each nudge was delivered, and where' },
  pushed_blocks: { leftOut: 'which blocks were written to a calendar: delivery bookkeeping' },
  notifications: { leftOut: 'a table no longer written' },
  schema_migrations: { leftOut: 'Flow\'s own bookkeeping; the schema version is at the top of the file' },
};

/** The columns of `table` as this database has them. */
const columnsOf = (db, table) => db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map((c) => c.name);
const quoteId = (name) => `"${name.replace(/"/g, '""')}"`;

/** What the file says it leaves out, in order. → [{ table, column?, why }] */
function leftOutOf() {
  return Object.entries(TABLES).flatMap(([table, t]) => {
    if (t.leftOut) return [{ table, why: t.leftOut }];
    if (t.rows) return [{ table, why: t.why }];
    return t.omit.map((column) => ({ table, column, why: t.why }));
  });
}

/**
 * One consistent reading of every table of TABLES this database has (a table it lacks is an empty
 * list). Rows are as stored (JSON columns stay text), in rowid order.
 * → { flow_export, schema_version, exported_at, zone, tables: { name: [row, …] }, left_out: [{ table, column?, why }] }
 */
export function exportData(db, now, { zone }) {
  return db.transaction(() => {
    const present = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name));
    const tables = {};
    for (const [table, t] of Object.entries(TABLES)) {
      if (t.leftOut) continue;
      if (!present.has(table)) {
        tables[table] = [];
        continue;
      }
      const columns = columnsOf(db, table).filter((c) => !t.omit?.includes(c));
      const where = t.rows ? ` WHERE key IN (${t.rows.map(() => '?').join(', ')})` : '';
      tables[table] = db.prepare(`SELECT ${columns.map(quoteId).join(', ')} FROM ${quoteId(table)}${where} ORDER BY rowid`).all(...(t.rows ?? []));
    }
    const schema = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v ?? 0;
    return { flow_export: EXPORT_VERSION, schema_version: schema, exported_at: now, zone, tables, left_out: leftOutOf() };
  }).deferred();
}
