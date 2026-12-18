// One prepared statement per SQL text per database, for the walks (tests only; src keeps its inline
// prepare calls). In better-sqlite3 db.close() finalizes a statement in SQLite, but the wrapper object
// is released only from the event loop, never inside a synchronous test body; a walk that prepares the
// same few hundred statements tens of thousands of times holds every wrapper for the whole file.
// Measured on the learning walk at 10 seeds: 473 MB peak as it was, 178 MB with this (and 0.8 s in
// place of 2.3 s). Safe because nothing in src sets a mode on a statement (no pluck, raw, expand,
// iterate or bind), so a statement used again behaves as a new one would.

/** Make `db.prepare` answer the same statement for the same SQL text. → db */
export function reuseStatements(db) {
  const cache = new Map();
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    let statement = cache.get(sql);
    if (!statement) cache.set(sql, (statement = prepare(sql)));
    return statement;
  };
  return db;
}
