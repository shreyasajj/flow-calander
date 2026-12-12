# Database migration strategy

Replaces the current mechanism (`CREATE TABLE IF NOT EXISTS` plus `ensureColumn()` in `server/src/db.js:13-120`). The mechanism is built in P1; the implementation tasks are in `docs/superpowers/plans/2026-12-09-phase-1.md`.

## 1. Mechanism

| Piece | Design |
|---|---|
| Migration files | `server/src/migrations/NNN-name.js`, each exporting `{ version, name, up(db) }`. `version` is a positive integer; files are listed in order in `server/src/migrations/index.js` (an explicit array, no directory scanning, so the list is visible to the linter and to coverage) |
| Bookkeeping | Table `schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)`, created by the runner if absent |
| Runner | `migrate(db, migrations, { backupDir, now, log })` in `server/src/migrate.js`. Takes the connection as a parameter so it can be unit-tested against in-memory and temporary databases |
| When | Once at startup, from `db.js`, before anything else reads the database |
| Atomicity | Each migration runs in its own transaction together with its `schema_migrations` row. SQLite DDL is transactional, so a failing migration leaves no trace |
| Order | Strictly ascending. A gap or a duplicate version in the list is a startup error |
| Language | SQL through `db.exec` for schema; JavaScript in the same `up` for backfills |

Why a table and not `PRAGMA user_version`: both are transactional, but the table records names and times, which the status endpoint shows and which make a support question ("what did the last update change?") answerable.

Why not a migration library: the runner is about sixty lines; a library would add a dependency to audit and a CLI the Docker image does not need.

## 2. Bringing existing databases under it

Migration `001-baseline` contains the current schema statements **verbatim**: the `CREATE TABLE IF NOT EXISTS` block, the nine `ensureColumn` calls (the helper moves into the migration file) and the `CREATE UNIQUE INDEX IF NOT EXISTS`.

Because every statement in it is idempotent:

| Database found at startup | What happens |
|---|---|
| New, empty | 001 creates everything; later migrations follow |
| Existing, any earlier Flow version | 001 adds whatever that version lacked and changes nothing else; version 1 is recorded; later migrations follow |
| Already migrated | Nothing before the first pending version runs |

No detection of "which old version is this" is needed, which is the point of making the baseline idempotent.

`oidc_sessions` is no longer created by code. Before P2, `SessionStore` created it lazily, so it exists only on a server that once had OIDC configured. Migration 003 copies its live rows into `sessions` when the table is present and leaves it in place (it holds hashes only); a later release drops it (§5 rule 3).

## 3. Backup before migrating

- If at least one migration is pending **and** the database already holds user tables (the `tasks` table exists), the runner first writes a consistent copy with `VACUUM INTO '<DATA_DIR>/backups/flow-pre-v<next>-<timestamp>.db'`. `VACUUM INTO` is a single synchronous statement, includes the write-ahead log's content, and works on a live connection.
- A new empty database is not backed up; there is nothing to protect.
- The five most recent `flow-pre-*.db` files are kept; older ones are deleted after each upgrade attempt, successful or not, so a server that fails the same migration on every start does not fill the disk. The copy just written is the newest and is never deleted.
- If the backup cannot be written, startup stops before any migration runs.
- Later (P14): a daily backup by the tick loop into the same directory with its own retention, and `GET /api/export`.

Operator note for the README: mount `/data` on storage with room for six copies of the database.

## 4. Failure and rollback stance

| Situation | Behaviour |
|---|---|
| A migration throws | Its transaction rolls back; the process exits non-zero with the migration name, the error and the path of the backup. Earlier migrations of the same startup stay applied (each is complete in itself) |
| The database records a version higher than the code knows | Startup stops with "this database was written by a newer Flow". An older image must not write to a newer schema |
| The owner wants to go back to an older image | Stop the container, replace `flow.db` with the `flow-pre-v…` backup taken before the upgrade, start the older image. Data written after the upgrade is lost; this is stated in the release notes of any release that migrates |

There are **no down migrations**. With one database and a backup taken immediately before every schema change, restoring the file is simpler and more reliable than maintaining reverse scripts that are never exercised.

## 5. Rules for writing migrations

1. Additive within a phase: new tables, new nullable columns, new columns with defaults, new indexes.
2. Never edit a migration that has been released; add a new one.
3. Destructive steps (dropping or renaming a column, tightening a constraint) ship at least one release after the code stopped using the old shape, in their own migration.
4. A table rebuild that needs `PRAGMA foreign_keys = OFF` declares `{ foreignKeys: false }`; the runner switches the pragma outside the transaction and runs `PRAGMA foreign_key_check` before committing.
5. Backfills are deterministic and restartable; they do not call outside services.
6. Every migration has a unit test that runs it against a database built by the previous migrations plus representative rows, and asserts the resulting shape and data.
7. Settings JSON is not migrated by rewriting; new keys get defaults in `getSettings()` as today (`server/src/db.js:168-181`). When a key moves to a table (P4), a migration copies it and the old key is kept readable for one release.
8. A migration that adds, renames or drops a column of a journaled table (`JOURNALED` in `server/src/journal-triggers.js`: `tasks`, `projects`, `events`, `schedule_blocks`, `day_overrides`, `day_windows`, `day_state`, `capture_items`, and from `010` `focus_sessions`, inserts and deletes only) ends by calling `installJournalTriggers(db)`, so the journal's images hold every column. `server/test/unit/journal-triggers.test.js` (`every column of every journaled table is in its triggers`) fails when one does not. A migration that makes a new table to journal adds it to `JOURNALED` and makes the table; it need not install anything: `journalTriggers` skips a table that does not exist yet (so migration 9, which calls the live list, still runs on a fresh install and on an upgrade from 8), and the server installs every trigger once after the last migration (`upgrade` in `server/src/migrations/index.js`, called by `db.js`; the same test file's `a journaled table a later migration makes` proves both paths). No journaled table is written with `INSERT OR REPLACE` / `REPLACE INTO` (a replaced row would bypass the delete trigger; the same file searches `server/src` for it).

## 6. Schema additions per phase

Column lists are the design intent; each phase's implementation plan fixes the exact DDL. `id`, `created_at` are implied on every new table.

| Phase | Migration | Additions |
|---|---|---|
| P1 | `001-baseline` | Current schema, unchanged |
| P1 | `002-captures` | `captures(text, source, idempotency_key UNIQUE-when-present, status, attempts, bad_outputs, next_attempt_at, last_error, processed_at)`; `capture_items(capture_id → captures CASCADE, position, kind, title, detail, fields JSON, status, entity_type, entity_id)` |
| P2 | `003-tokens-sessions` (as built, `server/src/migrations/003-tokens-sessions.js`) | `sessions(hash PK, kind, expires, created_at DEFAULT 0)` with an index on `expires`, for every sign-in (`browser`, `app`, `password`); live rows of `oidc_sessions` copied when that table exists, which is left in place. `api_tokens(id PK, name, hash UNIQUE, scopes JSON, created_at, last_used_at, revoked_at)`. `captures.kind` (`capture` or `command`, default `capture`) and `captures.token_id` (the integration token that sent it). Hashes are SHA-256; no token is stored |
| P3 | `004-plans` (as built, `server/src/migrations/004-plans.js`) | `plans(id PK, created_at, reason, summary JSON, duration_ms)` with an index on `created_at` (the newest 20 are kept); `schedule_blocks` + `plan_id` (the plan that last placed or moved the block; may name a pruned plan), `seq` (default 0), `kind` (default `task`), `locked` (default 0), `status` (default `planned`); existing blocks are numbered per task in time order (ties by id) **before** the unique index `(task_id, seq)` is created; `kv(key PK, value)` seeded with `revision = 1` (also holds `plan_dirty`, `plan_day`). Calendar UIDs change from `flow-<task>-<start>` to `flow-<task>-<seq>` without migration code: the first push after the upgrade deletes the old entries and puts the new ones (`docs/API.md` §4.1) |
| P3 | `005-task-planning-fields` (as built, `server/src/migrations/005-task-planning-fields.js`) | `tasks` + `deadline_kind` (`hard`/`soft`, default and backfill `soft`), `earliest_start_ts`, `commitment` (`self`/`external`, default `self`), `done_minutes` (default 0), `updated_at` (backfilled from `created_at`), `version` (default 1); `events` + `updated_at` (backfilled from `created_at`), `version` (default 1); `event_series` + `zone` (IANA name, null), `keep_zone` (default 0). No `events.locked`: nothing reads it |
| P3 | `006-task-done-at` (as built) | `tasks.done_at`: when `done_minutes` was last changed |
| P4 | `007-profile` (as built, `server/src/migrations/007-profile.js`) | `profile(key PK, value JSON, source, updated_at)` (an existing database gets `day_shape = false`, source `migrated`); `day_profiles(id, name, kind, inherit_id, inherit_areas, commute_before_minutes, commute_after_minutes, utilisation_percent)` seeded with `usual`, `office`, `day_off`, `travel`, `recovery`; `availability_windows(day_profile_id, weekday NULL = every day, start_minute, end_minute ≤ 2880, area, discretionary)`; `weekday_profiles(weekday PK, day_profile_id)` (all `usual`); `day_overrides(day PK, day_profile_id)`; `day_state(day PK, started_at, start_source)`; `transition_costs(from_context, to_context, minutes, source)` seeded with the spec's midpoints; `tasks` + `context`, `travel_before_minutes`, `travel_after_minutes`; `events` and `event_series` + `travel_before_minutes`, `travel_after_minutes`; `kv.profile_version = 1`. The settings row's hours become windows of `usual` (exactly the days the planner gave time), read the way the planner read them (`09:00:00` and `9:5` are accepted; an end past 48:00 is cut there; a start at or after 24:00 is kept on its weekday, as the planner placed it, but is not shown among the Settings hours); rows are dated by the runner's clock; the row is not rewritten. With `day_shape` off the database then plans identically to Phase 3 with the three planner fixes of this phase (054b5b2, ca8dd32, 62f63f6). Breaks and travel are a `shape` list on the plan, not `schedule_blocks` kinds |
| P4 (design, superseded by `007-profile` above) | `006-profile` | `profile(key PK, value JSON, source, updated_at)`; `day_profiles(name, kind)`; `availability_windows(day_profile_id, weekday, start_minute, end_minute, area, discretionary)`; `day_overrides(day PK, day_profile_id)`; `day_state(day PK, started_at, start_source, ended_at)`; `transition_costs(from_context, to_context, minutes, source)`; `tasks` + `context`, `travel_before_minutes`, `travel_after_minutes`; `events` + `travel_before_minutes`, `travel_after_minutes`; `schedule_blocks.kind` gains `recovery`, `transition`, `travel` |
| P5 | `008-day-windows` (as built, `server/src/migrations/008-day-windows.js`) | `day_windows(id PK, day 'YYYY-MM-DD', start_minute, end_minute ≤ 2880, area, discretionary default 0, source 'option' \| 'manual' default 'option', created_at)` with an index on `day`: extra hours for one date, next to its day type's own. One empty table: nothing is seeded and no row of any other table is touched, so a database from before plans the same block ids at the same times (`server/test/unit/day-windows-compat.test.js`: the stored blocks at the moment of the upgrade, and the same blocks, health and issues later, day shape off and on; `migrate.test.js`: every other table's rows unchanged). The runner backs up (`flow-pre-v8-…`) before it, as for every migration |
| P6 (6a) | `009-journal` (as built, `server/src/migrations/009-journal.js`) | `journal(id PK, ts, actor, kind default 'action', verb, policy, entity_type, entity_id, summary, reason JSON, plan_before JSON, capture_id, plan_id, undoable default 0, why_not, undone_at, undo_of)` with indexes on `ts`, `capture_id` and `(entity_type, entity_id)`; `journal_changes(seq PK, entry_id → journal CASCADE, tbl, row_id, op, before JSON, after JSON)` with an index on `entry_id`; `journal_open(one PK CHECK one = 1, entry_id)`; then the journal triggers (rule 8), which record nothing while `journal_open` is empty. Three empty tables: no row of any other table is touched and no block moves (`server/test/unit/migrate.test.js`, `server/test/component/journal-compat.test.js`: a schema-8 data directory started on this version keeps every row and block and reads the revision start-up gives the same data at schema 9). The runner backs up (`flow-pre-v9-…`) first; a failure leaves schema 8, the rows and a backup that opens (`migrate.test.js`) |
| P6 (6b) | `010-focus-sessions` (as built, `server/src/migrations/010-focus-sessions.js`) | `focus_sessions(…)` as the Phase 6 plan's Task 14 fixes it, journaled for inserts and deletes (a start and a delete of a task can be undone; the steps between are records); three profile keys with defaults and no row (`focus.extension_minutes`, `focus.restart_minutes`, `focus.auto_continue`). No `time_log`: one session is one task and one row. Its `block_id` column is not written (nothing reads it; dropping it would rebuild the table for nothing): `null` on every row. No block moves on upgrade (`server/test/component/journal-compat.test.js`, F17) |
| P6 (design, superseded by `009-journal` and `010-focus-sessions` above) | `009-focus-journal` | `focus_sessions(task_id, project_id, planned_start, planned_end, started_at, ended_at, state, paused_ms, extended_minutes, interruptions JSON)`; `journal(...)` as in `ARCHITECTURE.md` §7.2; `time_log(task_id, session_id, start_ts, end_ts, source)` |
| P7 (7a) | `011-nudges` (as built, `server/src/migrations/011-nudges.js`) | `nudges(id PK, key UNIQUE, kind, subject_type, subject_id, fact, level, estimated, due_at, expires_at, title, body, detail, reason JSON, status, why, held_until, held JSON, quiet, sent_at, answer, answered_at, answered_via, silenced_until, read_at, cleared_at, created_at, updated_at)` with indexes on `(status, due_at)`, `(subject_type, subject_id)` and `sent_at`; `nudge_deliveries(nudge_id → nudges CASCADE, channel, status, attempts, next_attempt_at, sent_at, withdrawn_at, error, PK (nudge_id, channel))`. Neither is journaled. The rows of `notifications` are copied once as nudges of kind `message` (said, quiet, read as they were, in the same order) with an `in_app` delivery each; `notifications` is left in place and no longer written. Note for a later migration: its rows stay after **Clear all** (which clears only `nudges`), so a message cleared from the list is still in `notifications`; a later migration drops the table once no server older than 7a has to be rolled back to. Two profile keys with defaults and no row (`nudge.enabled`, `nudge.lead_minutes`). No row of any other table is touched and no block moves (`server/test/unit/migrate.test.js` "migration 11", `server/test/component/nudges-compat.test.js`: `a database from before plans the same blocks after 011`, day shape off and on, and `the messages that were in the list are in it after, in the same order, read or not as they were`). The runner backs up (`flow-pre-v11-…`) first |
| P7 (design, superseded by `011-nudges` above) | `011-notifications` | `notification_outbox(...)` as in `ARCHITECTURE.md` §8.1; `notification_deliveries(outbox_id, channel, status, sent_at, error)`; `notifications` + `outbox_id` |
| P8 | `012-portfolio` | `goals(title, outcome, motivation, importance, target_day, success_criteria, review_every_days, status)`; `projects` + `status` (backfilled `active`), `description`, `motivation`, `definition_of_done`, `goal_id`, `priority`, `last_activity_at`; `milestones(project_id, title, position, done_at)`; `tasks` + `milestone_id`, `capture_id`, `checklist JSON`, `waiting_on`, `follow_up_ts`; `task_dependencies(task_id, depends_on_id)`; `checkpoints(project_id, task_id, session_id, capture_id, done, state, remaining, blockers, next_action, resources, decisions, questions, ideas)` |
| P9 | `013-assistant-memory` | `conversations(title, last_turn_at)`; `conversation_turns(conversation_id, role, content, channel, capture_id)`; `memories(kind, content, source, confidence, status, capture_id, conversation_id, supersedes_id, valid_until, updated_at)`; `memory_links(memory_id, entity_type, entity_id)`; `memories_fts` (FTS5 external-content table with triggers) |
| P10 | `014-upkeep-energy` | `maintenance_items(title, prefer_every_days, max_every_days, minutes, location_id, supplies, season)`; `maintenance_log(item_id, done_at, source, capture_id)`; `tasks` + `energy`, `maintenance_item_id`; `day_state` + `energy` |
| P11 | `015-learning` | `observations(kind, key, planned, actual, ts, excluded)`; `learned_params(key PK, value, n, updated_at, active)` |
| P12 | `016-context` | `locations(name, kind, address, lat, lon, hours JSON)`; `travel_estimates(from_id, to_id, mode, minutes, source, updated_at)`; `signals(source, key, value, observed_at, expires_at)`; `activity_log(start_ts, end_ts, category, confidence, source, corrected)`; `tasks.location_id`, `events.location_id`, `projects.location_id` |
| P13 | as needed | `memory_embeddings` only if the trigger in `ARCHITECTURE.md` §12 item 6 is met |
| P14 | as needed | Retention settings in `profile`; optional encrypted secret columns |

Indexes are added with the table that needs them. Foreign keys are declared on all new tables; SQLite enforces them on this connection (verified: `PRAGMA foreign_keys` returns 1).
