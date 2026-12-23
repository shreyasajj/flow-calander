// Notes found by their session (review of 8a: unbounded reads): every read of Today asks whether a
// note names the session that ended (`session_ended.noted`, routes/today.js), which without an index
// reads every note. One index; no row changes.
// Released: never edit; add a new migration.

export default {
  version: 15,
  name: 'checkpoints-session',
  up(db) {
    db.exec('CREATE INDEX checkpoints_session ON checkpoints (session_id);');
  },
};
