# Flow target architecture

This document describes where the existing server is going and why. It is a design, not a description of what exists; the current state is in `docs/GAP_ANALYSIS.md`. Companion documents:

| Document | Content |
|---|---|
| `docs/MIGRATIONS.md` | Database migration mechanism and schema additions per phase |
| `docs/SCHEDULING.md` | How the planner evolves, step by step |
| `docs/API.md` | Contracts for new and changed endpoints |
| `docs/HOME_ASSISTANT.md` | Home Assistant integration |
| `docs/ROADMAP.md` | Phases `P1`…`P14` |
| `docs/REQUIREMENTS_TRACEABILITY.md` | Every spec requirement mapped to a phase |

Phase references (`P3`) point at `docs/ROADMAP.md`.

---

## 1. Principles

1. **One user, one process, one SQLite file.** Every choice below is the simplest one that is correct at that scale.
2. **Tables are the truth; events are hints.** Anything that must survive a restart is a row with a status. In-process events only tell other modules to look.
3. **Deterministic first.** A request that can be answered by a calculation never reaches a language model. The model turns words into structured input; code decides and writes.
4. **Say only what was written.** Spoken and displayed confirmations are composed from the results of committed transactions.
5. **Capture before interpretation.** Raw input is stored before any processing that can fail.
6. **Additive change.** New tables and nullable columns; existing routes keep their shapes; the shared UI tolerates an older server.
7. **Testable by construction.** New logic takes `db`, `now` and outside services as parameters.

---

## 2. Runtime shape

One Node process, as today: Express, `better-sqlite3`, the built web UI as static files. No new services are required by any phase. Optional outside services stay optional: Ollama, a Whisper-compatible server, an OIDC provider, Home Assistant.

One addition: a **tick loop** (`server/src/tick.js`, from P3; P1 runs its one job on its own timer) that runs every 30 seconds regardless of connected clients and calls, in order, each registered job:

| Job | From | Does |
|---|---|---|
| Capture processor | P1 | Processes due rows in `captures` |
| Plan refresher | P3 | Replans when the plan is marked dirty or the clock has crossed the start or end of a block |
| Calendar sync | exists (15 min) | Moves under the tick as one more job in P3 |
| Notification dispatcher | P7 | Sends due rows in `notification_outbox`; evaluates coaching rules |
| Signal expiry | P12 (12b, built) | The job `signals`, every hour: deletes a reading 24 hours after it stops being believed (one current reading per key, no history). It judges nothing and plans nothing |

Jobs are plain functions `(now) => Promise<void>`. A failing job is logged and does not stop the others. P1 ships the capture job on its own timer; P3 introduces the shared loop when there is a second job.

---

## 3. Module layout

The spec names eighteen logical engines. They are responsibilities, and several are one thing seen from different angles. They map to **seven modules and two thin shared pieces** inside `server/src/`.

| Module (directory or file) | Spec engines it covers | Owns (tables) | Why merged |
|---|---|---|---|
| `capture` | 1 Universal capture; open-loops view of §20 | `captures`, `capture_items` | An open loop is a query over captures, tasks, projects and waiting items, not a separate store |
| `assistant` | 2 Conversational assistant; 3 Memory; 4 Knowledge and relationships | `conversations`, `conversation_turns`, `memories`, `memory_links`, `memories_fts` | Memory has exactly one consumer that needs retrieval: the assistant. "Knowledge and relationship engine" is the link table |
| `portfolio` | 5 Goals and projects; 13 Household maintenance; WIP-limit part of 14 | `goals`, `projects`, `milestones`, `task_dependencies`, `checkpoints`, `maintenance_items`, `maintenance_log` | All are "standing commitments that produce work". Maintenance items generate tasks exactly as milestones do |
| `planner` | 6 Scheduling; 7 Obligation guardian; 11 Travel planning; capacity part of 14; Freedom Mode; next action; Reset My Day | `plans`, `schedule_blocks`, `places` (12a; no `locations` or `travel_estimates`, §12 items 65–66) | Latest feasible start, freedom, overload and "what next" are all read-outs of the same plan computation. Travel is a buffer the planner inserts: an event's way, its own typed travel or its place's remembered one (`places.js`, `places-store.js`, `scheduler.js` `planInput`) |
| `context` | 8 Focus and attention; 9 Activity recognition; 10 Context and location | `day_state`, `focus_sessions`, `signals` (12b; no `activity_log`, §12 items 72, 86) | All answer "what is true right now": is the day started, what am I doing, where am I, how fresh is that knowledge |
| `coach` | 15 Proactive coaching; 16 Notification orchestration | `notification_outbox`, `notification_deliveries`; reuses `notifications` | A coaching message is a notification with a rule that produced it; separating them would only add a hand-off |
| `profile` | 12 Personal learning; operating profile of §3; autonomy policy of §30 | `profile`, `day_profiles`, `availability_windows`, `transition_costs`, `observations`, `learned_params` | Learning exists to adjust profile values; keeping both in one place keeps learned values visible and reversible |
| `journal.js` (shared) | 18 Decision auditing and recovery | `journal` | One append function and one undo function used by every module |
| `integrations` (shared) | 17 Home Assistant layer; existing sync and federation | `api_tokens`; existing `calendar_sources`, `pushed_blocks`, `buddies` | Thin adapters only; no logic of their own |

**As built in P5,** the `planner` module gained three pure files and one that composes them: `obligations.js` (class of a record, latest and recommended start: `classOf`, `walksOf`, `obligationsOf`), `freedom.js` (the moment, its boundaries, free or not: `contextAt`, `boundaries`, `freedomOf`), `next-action.js` (`nextAction`, one fixed rule), and `today.js` (reads `planInput` and `readPlan` once and composes Today, the obligations, a check and an explanation; nothing is stored). Its routes are `server/src/routes/today.js`; the spoken questions are intents in `intents.js`. Extra hours of one date live in `day_windows` (migration 8), read by `day-windows.js` `expandWindows` and written through `server/src/routes/day.js`.

**As built in P10,** the spec's engine 13 (household maintenance) is not part of `portfolio` and generates no tasks (§12 items 45–48). It is four files, none importing `db.js`: `upkeep.js` (pure: an item's state, the urgency order, `sessionOf`, `loadOf`, the starter list, what a sentence names, the words), `upkeep-store.js` (`upkeep_items`: list, add one or many, change, delete, mark done, each one act; `readUpkeep` for Today), `energy.js` (pure: `lightOf`, the words) and `energy-store.js` (`day_energy`: `readEnergy`, `setEnergy`). Routes are `server/src/routes/upkeep.js` and `POST /api/day/energy` in `routes/day.js`. The planner reads neither table; only `next-action.js` is given `{ low, small }` (`SCHEDULING.md` §9d). Undoing an act on these tables replans nothing (`undo.js` `NOT_PLANNED`).

**As built in P11,** the spec's engine 12 (personal learning) is one thing, a margin before a date per project and per kind of activity, and keeps no observations (§12 items 55–64). Five files, none importing `db.js`: `learning.js` (pure: `observationOf`, `groupsOf`, `evidenceOf`, `nextPercent`, `percentFor`, the sentences), `learning-store.js` (`learned` and kv `learning_day`: `readObservations` derives the observations from `tasks` and `focus_sessions` when the day is worked out, `learnIfDue` (the tick job `learning`), `readLearned`, `marginsFor`, `readLearning`, `resetLearned` and its compensator), `routes/learning.js` (`GET /api/learning`, `POST /api/learning/reset`), `week.js` (pure: the last seven days and the one suggestion) over `today.js` `readWeekFacts`. `obligations.js` `walksOf` gained one option, `marginFor(task)`; `today.js` `readFacts` passes `marginsFor`. The planner (`plan.js`, `plan-shape.js`), `freedom.js`, `nudges.js` and `next-action.js` are not edited. `observations` and `learned_params` of the table above are not built: `learned` is the only table, and `profile` gains no `learned` source.

**As built in 12b,** the spec's engines 9 and 10 (activity recognition, context) are one table of current readings and two uses of it (§12 items 79–86). Four files, none importing `db.js`: `signals.js` (pure: the closed list `KEYS`, `validate`, `store` (the next row from a row and a reading), `isFresh`, `evidenceOf`, `startFrom`, `wakeRange` and `wakingOf`, the words), `signals-read.js` (reads only: `readSignals`, `freshOf`, `awayNow`, `signalsStatus`, the list; imports only `signals.js`), `signals-store.js` (`takeSignals`, `judgeStart`, `doubtSignal`, `clearSignals`, `pruneSignals`; the one that may import `scheduler.js`, for `startMyDay`) and `routes/signals.js`. `nudge-store.js` imports `signals-read.js` only, for the speaker; `scheduler.js` imports no signals module; a unit test reads the import lines and holds this. `day.js` `startDay` gains the fourth source `signals` (the store's alone) and the owner's replace; `scheduler.js` `startMyDay` passes `policy` and `reason` through. The planner (`plan.js`, `plan-shape.js`), `freedom.js`, `next-action.js`, `obligations.js` and `nudges.js` read no signal.

Rules that keep the monolith modular:

- A module exposes functions; other modules call those functions and never write another module's tables.
- Functions take `db` (and `now`, and outside services) as arguments. Only `server/src/index.js` and `server/src/db.js` touch process-level state.
- HTTP routes for a module live in `server/src/routes/<module>.js` exporting `install(app, deps)`, the pattern `oidc.install(app, limiter)` already uses (`server/src/oidc.js:135`). Existing routes stay in `index.js` until a phase touches them; there is no big-bang split.
- Existing files keep their names. `plan.js`, `scheduler.js`, `series.js`, `recurrence.js` become the core of `planner`; `ai.js` becomes part of `assistant`; `sync.js` part of `integrations`. They are moved into directories only when a phase restructures them.

Validated contracts ("shared typed or validated data contracts", §4): a small in-repo `server/src/validate.js` (shape checker returning either a clean value or a list of field errors), used for request bodies and for model output. No TypeScript migration and no schema library; see §12 item 14.

---

## 4. Core data model

Conventions (unchanged from today): ids are 16 hex characters from `uid()`; times are epoch milliseconds in `INTEGER` columns; local days are `YYYY-MM-DD` text; flexible attribute bags are JSON in `TEXT` columns and are never queried by content.

New conventions:

- `created_at` on every table; `updated_at` and `version INTEGER` on user-editable rows from P3 (conflict detection, §9).
- Every row created from spoken or typed input carries `capture_id` (nullable) so "what happened to the thing I said" is always answerable.
- Fields a model inferred are listed in an `inferred` JSON array on the row or item, so the UI can mark them and learning can ignore them.

Entity map. The spec's §31 list is on the left; the decision is on the right. Full column lists are in `docs/MIGRATIONS.md`.

| Spec entity | Decision | Phase |
|---|---|---|
| User operating profile, Preferences | One `profile` table of key → JSON value with `source` (`migrated`, `stated`; `learned` from P11; a key never written reads as `default`), and a `transition_costs` table for the cost of changing kind of activity. The existing `settings.app` blob stays for infrastructure settings (URLs, models, time zone). Built in P4 (migration 007, `server/src/profile.js`; keys in `OPERATING_PROFILE.md`) | P4 (built) |
| Captures | New `captures`, `capture_items` | P1 |
| Conversations | New `conversations`, `conversation_turns` | P9 |
| Memories, Memory relationships | New `memories`, `memory_links`, FTS5 index | P9 |
| Goals | **Not a table** (P8 Decision 14; §12 item 28): a project's `note` says why; 8b reports an active project that got no time | P8 |
| Projects | **Extended** in 8a (migration `014-projects-checkpoints`, `server/src/projects-store.js`, `server/src/portfolio.js`): `status` (`idea`, `active`, `paused`, `done`, `dropped`), `status_at`, `note`, `done_when`, `capture_id`. Remaining effort, last activity and the next task are computed on read, not stored (§12 item 29) | P8a (built) |
| Milestones | **Not built** (8b Decision 18; §12 item 32): the next task, the last note and "done when" stand in; "nearly done" is a mark computed from what is left | P8b (not built) |
| Tasks | **Extend** `tasks` (see `docs/SCHEDULING.md` for planner fields; `milestone_id`, `context`, `energy`, `location_id`, `capture_id` later) | P3, P4, P8 |
| Task dependencies | **Not a table** (§12 item 31): a task can wait on a person or on one other task (8b); the planner gets no ordering graph | P8b (built) |
| Waiting (a task's wait) | **Four columns on `tasks`** (migration `016-waiting`): `waiting_on`, `waiting_since`, `follow_up_ts`, `after_task_id` (no foreign key). `server/src/waiting.js` (pure): `waitingOf` derives the waits in force from the open tasks alone, with no clock; `circularOf`, `chainRefusal` (circular, too long, closed, unknown), `waitFields` (a body's four fields, kept consistent), `waitView` and the sentences. A wait is never released by a write: the awaited task closed is enough (§12 item 33) | P8b (built) |
| Open loops | **Not a table** (§12 item 37): `server/src/loops.js` (pure: `homeOf`, `loopsOf`, `loopsWords`; nine homes, ten groups, the sentence; the homes and groups after the first six were added by the 8b review, M1 and M2) over what `server/src/loops-store.js` `readOpenLoops` reads (one Today reading, the open tasks, the projects by aggregate, the open session, the inbox counted with its five oldest); route `server/src/routes/loops.js` (`GET /api/open-loops`, full sign-in) | P8b (built) |
| Project marks | **Not stored**: `portfolio.js` `marksOf` (pure) on each row of `listProjects`, from the rows it reads plus the waits among the projects' tasks and one `kv` read (whether the plan is stale) | P8b (built) |
| Commitments | **Not a table.** A commitment is a task or event with `commitment` = `external`. See §12 item 4 | P3 |
| Focus sessions | `focus_sessions` (migration `010-focus-sessions`, built in P6b): one row per session of one task, with its planned and actual time; no `time_log` (one session is one task and one row). P11 (migration `019-learning`) adds `estimate_minutes` and `done_before_minutes`, written once when a session starts and never after; null on every row from before | P6b, P11 |
| Activity observations, Activity classifications | **Built differently in 12b** (migration `021-signals`): `signals(key, value, since, observed_at, received_at, expires_at, source, changed, doubted)`, one current reading per key of a closed list of five, believed 12 hours after it was last heard, deleted a day after that; not journaled. No history, no `activity_log`, no classification (§12 items 72, 86) | P12 (12b, built) |
| Project checkpoints | `checkpoints(project_id, task_id, session_id, capture_id, text, next, source)` (migration `014`, built in 8a): the owner's words whole, and the one sentence of them that is the next step (§12 item 30) | P8a (built) |
| Locations, Travel estimates | **Built differently in 12a** (migration `020-places`): a place is an event's own location text, `events.location` (with `events.travel_set`, whether the owner gave the event's travel); `places(key, label, before_minutes, after_minutes)` holds one remembered way each way per place, made the first time the owner gives travel to an event there (`places-store.js` `teach`), changed only by the owner (`PUT /api/places`), cleared for real (`POST /api/places/clear`). A way is derived when the planner's input is read, never copied onto an event. No `locations`, no `travel_estimates`, no coordinates, kinds, hours or mode (§12 items 65–67) | P12 (12a, built) |
| Day profiles, Availability windows | New `day_profiles`, `availability_windows`, `weekday_profiles`, `day_overrides`, `day_state`; `workHours` and `personalHours` were copied into the `usual` day type and remain readable and writable through the old settings shape. Built in P4 (migration 007, `server/src/day-profiles.js`) | P4 (built) |
| Extra hours of one date | New `day_windows(id, day, start_minute, end_minute, area, discretionary, source)`: a window that belongs to a date, next to its day type's own; added by taking an issue's `add_window` option or by hand, removed from the day's menu. Built in P5 (migration 008, `server/src/day-windows.js`, `server/src/routes/day.js`) | P5 (built) |
| Maintenance items, completions | New `maintenance_items`, `maintenance_log` | P10 |
| Scheduling constraints | **Not a table.** Constraints are columns on tasks, events and blocks plus profile values. A generic constraints table would need an interpreter and would hide what the planner does | P3, P4 |
| Schedule versions | New `plans` (one row per replan, with reason and summary); `schedule_blocks` gains `plan_id`. The last 20 plans are kept | P3 |
| Learning observations | **Not a table** (§12 item 55): derived from finished tasks and their sessions when the day is worked out (`learning-store.js` `readObservations`). What is learned is `learned(scope, key, percent, observed, median_x100, previous, changed_at, since, updated_at)` (migration `019-learning`), not journaled: Flow's own change is a line without images and a Clear carries the rows it removed | P11 (built) |
| Coaching events, Notifications | `notification_outbox` (what to send, when, why, escalation level) and `notification_deliveries` (per channel); the existing `notifications` table remains the in-app list | P7 |
| Decision records | New `journal` and `journal_changes`. Built in P6a (migration 009, `server/src/journal.js`, `server/src/journal-triggers.js`, `server/src/undo.js`; §7.2, §7.3) | P6a (built) |
| Integration credentials | New `api_tokens` | P2 |

---

## 5. How updates propagate

The spec asks for event-driven updates and consistent state. For one user on one SQLite file the simplest mechanism that works has three parts.

**5.1 Transactions.** Each service function that changes several rows runs inside `db.transaction()`. `better-sqlite3` is synchronous, so there is no interleaving inside a transaction, and a throw rolls everything back. This is the whole answer to "prevent partial writes when AI-generated actions fail": the model is called first, its output is validated, and only then does one transaction write.

**5.2 An in-process dispatcher** (`server/src/events.js`, from P3; about 20 lines).

```
emit(type, payload)        // called after commit by the function that made the change
on(type, handler)          // registered once at startup
```

Event types are a fixed list: `task.changed`, `event.changed`, `calendar.synced`, `settings.changed`, `profile.changed`, `capture.processed`, `plan.changed`, `focus.changed`, `day.changed`, `signal.changed`, `tick`. Handlers are ordinary functions: the planner marks the plan dirty and replans; the coach re-evaluates its rules; the revision counter is bumped.

There is no broker, no persisted event log and no outbox for events. Durability comes from §5.3.

*As built in P3:* `createDispatcher` exists with this contract; a handler that throws is logged by event type and the others still run. Only the three events that have a listener are emitted: `plan.changed` (after a replan that stored something), `calendar.synced` (after a sync with at least one source) and `capture.processed` (a capture sorted or put back for a retry after its reply was sent); each bumps the revision. A later phase that needs another type adds its `emit`. The 30-second tick (`server/src/tick.js`) runs the calendar sync (every 15 minutes, as before) and the plan check; the capture processor keeps its own timer and settings (`CAPTURE_TICK_MS`).

**5.3 State tables as queues.** Work that must not be lost is a row with a status column, picked up by a tick job:

| Work | Row | Recovery after restart |
|---|---|---|
| Interpret a capture | `captures.status = 'pending'` | Rows left in `processing` are reset to `pending` at startup; items and created tasks are written in the same transaction as the status change, so a crash leaves nothing half-done |
| Replan | `kv.plan_dirty = 1`: set when a replan fails (every write already replans before it answers, so it means "retry", not "a change is waiting") | Startup replans once; the tick retries a dirty plan |
| Deliver a notification | `notification_outbox.status = 'due'` | Dispatcher resumes; each delivery has a dedupe key |

**5.4 Clients learn about changes by revision.** A single integer `revision` (in a small `kv` table) is incremented in every committing service function. `GET /api/revision` returns it. Clients poll it every 30 seconds while visible and refetch only when it has changed, replacing the seven-request refresh every five minutes. Introduced in P3. *As built:* rather than each service function, one middleware counts every successful (`< 400`) non-`GET` request under `/api` outside `/auth` and `/ai`, so a write route nobody remembered still counts; background changes bump it through the dispatcher. The web UI (`web/src/App.jsx`) polls only while the page is visible, reloads at least hourly, and falls back to the five-minute reload on a server without the route.

Server-sent events are deliberately not the first choice: `EventSource` cannot send the `x-auth-token` header the app relies on, connections die behind reverse proxies without tuning, and a 30-second poll of one integer is adequate for one person. If the Today dashboard (P5) proves to need sub-minute freshness, the measurable trigger is "a block boundary or coaching message is displayed more than 30 seconds late"; the upgrade is a fetch-based stream on the same revision counter.

---

## 6. AI: one model, one rule, and the boundaries

As built in Phase 9a (`docs/superpowers/plans/2026-12-17-phase-9.md`). The design this section held before (a provider abstraction with tiers and consent per data class, an assistant turn with a tool registry and approval ids) was not built; §12 items 39–44 say why, and §13 records the decisions.

### 6.1 One model, one address

`server/src/llm.js` (`completeJson`, `chatJson`) talks to one Ollama address (`OLLAMA_URL`, Settings → AI). There is no second provider, no tier and no consent switch (Phase 9 Decision 16). A reply is read to 256 KB and every call has a timeout; a model that is down, slow, malformed or overlong costs the owner nothing: a thought is kept and said as kept, and the dialog keeps the words.

What each prompt holds is a table, `server/src/prompt-manifest.js`, that a test holds the prompts to: a prompt that holds more fails it. Sorting a thought sends the thought, the date and weekday and the names of projects; the dialog's draft sends the dialog's sentences, the date, the names of projects, events (title cut to 80 characters and cleaned of control characters) and planned blocks. A memory, a note, a wait, a description, another thought, a token or a setting is never sent. `GET /api/ai/sent` returns the table and Settings shows it; when the address is not on the owner's network (`url.js` `isLocalAddress`, which resolves no name and gates nothing) Settings and `GET /api/status` say so (Decision 15).

### 6.2 How a sentence is handled

In order; the first that applies wins. The same on every path: `/api/say`, `/api/capture`, the capture box, the phone's queue, the dialog's first step.

1. **The answer to a question Flow asked** (`said-context.js`), while it lives (2 minutes): "the first one", a title, "never mind" (`API.md` §3 point 6g).
2. **A command, by rule** (`server/src/intents.js`, `naming.js`, `memory.js`). A closed set of patterns; a match calls the service function and composes the reply from a template. No model; answers in well under a millisecond. A record is touched only when the sentence names it whole, or it is the subject ("that": the one task Flow last named or made, for 15 minutes, on any device), or it was chosen in answer to a question. Two or three that fit: Flow asks once and writes nothing. "Remember that …" keeps the words whole as a memory (§6.5).
3. **A thought.** Anything else is stored, and one structured-output call sorts it into items (task, event, idea, note, question); code decides what each item becomes. The dialog (`POST /api/ai/assist`) is the one other model call: it proposes a draft that the owner reviews in a form.

There is no assistant turn. The context is one value in `kv` (`said_context`: the last sentence, its subject, a question waiting), not a conversation with an identifier or a history: one owner has one thread, and a question asked on the speaker is answered on the phone. `conversation_id` stays `null`.

### 6.3 What the model may change

Nothing existing. There is no tool registry, no tool loop and no approval id (§12 item 40). A model's answer becomes only what it became before Phase 9: inbox items, tasks from clear commitments (when the owner's setting allows), or a draft shown in a form. Every change to an existing record comes from a rule over the owner's own sentence or from a tap, is one act of the journal and can be taken back. Nothing deletes by voice; a memory is forgotten for good only after a second press in the page.

### 6.4 Prompt-injection boundaries

Wording inside a prompt ("treat the following as data") is not a boundary. The boundaries are structural:

| Boundary | Mechanism |
|---|---|
| Capability by channel, not by content | Text that came from the share sheet or an imported calendar is never a command: the only possible effects are new inbox items and, if the policy allows, new tasks. A `capture` call of the owner's own words (not `share`) is held to the same, with one stated addition from 9a: "remember that …" adds a memory, a row nothing else reads (Phase 9 Decision 12). A memory is never put in a prompt |
| No outward tool | There is no tool that fetches a URL, sends a message, or runs code. Model output cannot leave the server except as the reply to the user |
| Refs, not ids | The draft names events only through refs issued for its prompt. No model output touches an existing record by itself (§6.3) |
| No deletion by voice or by a model | A deletion is a tap in the page (undoable); forgetting a memory for good needs a second press. There is nothing for a model to approve, so there are no approval ids |
| Clamping | Lengths, counts, enumerations and date ranges are enforced by the validator; an item list is capped at 12 |
| Untrusted text is marked and trimmed | Imported event titles and shared text are length-capped, stripped of control characters, and placed in a clearly delimited data section. This reduces confusion; it is not relied on |
| No shell, no code | The server never evaluates model output |

Scenario 25 is tested by importing an event titled with an instruction to delete all tasks and asserting that no tool call is offered, and by feeding a hostile reply from the fake model and asserting that the validator discards it. From 9a, `test/support/fake-model.js` answers over HTTP as Ollama does, and AS17 feeds 30 hostile answers: nothing that existed changes, at most 12 items, every field in range. What a real model does with an instruction in an imported title was not seen (no model was available where 9a was built).

### 6.5 Memory

A memory is the owner's words, whole (`memories`, migration `017`): kind `note` or `decision`, an optional project, where it came from, two times. It is made only when commanded ("remember that …", "I decided that …", a tap on an inbox item or on shared text, or a note said with nowhere to go) and never by Flow: nothing is extracted, summarised, inferred, merged or expired. It is found by words (`memory.js` `recall`: stemmed content words, at least half of those asked, newest first among equals, at most 5) and read by nothing else: not the planner, the next action, a nudge, the brief or any prompt. Its lines in the journal hold none of its words. Searches and misses are counted in `GET /api/status`, never their text, so the trigger for FTS5 or embeddings (P13) can be read from data.

---

## 7. Autonomy, audit, undo

### 7.1 Policy

A table in `profile` maps **action classes** to one of three levels. Defaults follow §30 of the spec.

| Level | Meaning | Default classes |
|---|---|---|
| `auto` | Do it, record it | Capture; create a task from a clear commitment; reschedule flexible work; reserve breaks; group tasks; generate reminders; replan the day on request |
| `notify` | Do it, record it, tell me | Significant schedule change (more than a configurable number of minutes moved inside today); deadline at risk; overload; learned value changed by more than 20% |
| `confirm` | Ask first | Delete a project or memory permanently; cancel or move a fixed commitment; change working availability; enable a monitoring source; allow an external provider a data class |

The owner can make any class stricter. Classes in the `confirm` row have `confirm` as a floor in code and cannot be lowered. Three items in the spec's authorisation list have **no tool at all** and stay that way: sending communications to other people, making purchases, and consequential external changes. Not building the capability is the strongest boundary.

As built (P6a, `src/autonomy.js`): the table is in code, not in `profile`, and nothing is stored. It has one row per class of thing Flow does without being asked: `plan.replan` (`auto`, not switchable: the plan must follow the clock; pin a block to keep it), `capture.create_task` (`auto` when `settings.capture.autoCreateTasks` is true, else `confirm`: the setting is read where it is), `buddy.create_task` (`notify`), and the floor classes `record.delete`, `commitment.change`, `availability.change`, `monitoring.enable`, `external.share` (`confirm` whatever is stored; Flow has no code that does them by itself). The default is what Flow did before. A guard on every act (`journal.js` `GUARDS`) holds each act that is not the owner's (`system`, `buddy:<id>`) to the table: it must name its class, a class at `confirm` is refused before it runs, and an act that would delete a task, an event or a project is rolled back whole. So every change Flow makes by itself is journaled with its class and can be undone, and nothing irreversible is done by Flow. `GET /api/autonomy` reads the table as it is now. P6b adds two classes: `session.continue` (a running session goes on by itself at its `until`, a step at a time, while nothing owed is in the way; `auto`, or `confirm` when the owner turns off profile `focus.auto_continue` under Settings → Changes, the one switch of 6b) and `session.close` (the clock ends a session whose time is up and gives back the time of a pause after 15 minutes; `auto`, not switchable). Both write records (`actor: system`, `policy`), never undoable acts. P7a adds `nudge.send` (Flow speaks up by itself: `auto`, or `confirm` when the owner turns off profile `nudge.enabled`, the switch "Flow speaks up when something needs you" under the same heading). P12b adds `day.start_signals` ("Starts the day when two of your devices say you are up": `auto`, or `confirm` when the owner turns off profile `signals.start_day`, on by default; the switch is under the same heading). Its act is the owner's own day start (`day.start`, actor `system`, the class as its `policy`), undoable as any start; turning it off stops starts and keeps the readings. The floor class `monitoring.enable` stays true: only the owner makes a `signals` token, and Flow turns nothing on. A nudge changes no data of the owner's: what a pass of the tick writes (`nudges`, `nudge_deliveries`, `kv`) is not journaled, and an answer that changes something (`start`, `done`, `let_slip`) is the owner's act with its own line (`API.md` §4e).

### 7.2 Journal

One table, append-only:

```
journal(id, ts, actor, kind, verb, entity_type, entity_id, summary,
        reason JSON, before JSON, after JSON, capture_id, conversation_id, plan_id,
        undone_at, undo_of)
```

- `actor`: `user`, `assistant`, `scheduler`, `system`, `integration:<token id>`.
- `kind`: `action` (executed), `recommendation` (suggested, not executed), `inference` (observation with confidence), `failure`.
- `reason` holds the inputs that decided the outcome (rule name, numbers), never prompts or model internals.

These two columns give the six distinctions §33 asks for. Explanations ("why did you move this?") are answered by reading the journal and the plan's stored reasons, not by asking a model to rationalise.

As built (P6a, migration 009, `src/journal.js`, `src/journal-triggers.js`):

- `journal` holds the line; `journal_changes` holds the images: one row per row changed, with `before` and `after` as JSON. They are written by triggers on the journaled tables (`tasks`, `projects`, `events` Flow owns, the `locked` column of `schedule_blocks`, `day_overrides`, `day_windows`, `day_state`, updates of `capture_items`) only while `journal_open` names an act, so a write outside an act (the planner, a calendar sync, the capture loop storing items) records nothing.
- `act(db, meta, fn)` runs `fn` in one transaction as one act; an act that changed no row leaves no line. Every write route is an act or leaves an audit line (`routes/schedule.js`, beside the revision counter; the list of writes left out is `NOT_AUDITED` in code, each with its reason). The revision counter and "did this write change anything" count the connection's changed rows less the journal's own (`dataChanges`), so an act that changed nothing moves no revision.
- Bounds: images are kept 7 days (then the line stays and cannot be undone), lines 90 days, and beyond 5,000 lines the oldest of those past 7 days go (`prune`, at start-up and once a day on the tick). The cap never drops a line of the last 7 days: a line still offered for undo keeps every image, and a busy week may run over 5,000 until its lines pass 7 days. A line the cap drops has no images left (the server enforces foreign keys, `db.js`, so the cascade would take them too).

### 7.3 Undo

- **Record changes** (create, update, delete of a task, event, project, memory): undo applies `before`. A deleted row is restored with its id.
- **Schedule changes**: blocks are never restored directly, because time has moved. Undo restores the **inputs** that changed (a pin, a focus-session extension, a "clear my evening" override) and replans. `plans` keeps the last 20 versions so the difference can be shown.
- Undo is offered for the most recent journal entries of kind `action`; an entry that later entries depend on reports that it can no longer be undone.

As built (`src/undo.js`, P6a):

- Undo is all or nothing. Before it writes anything, every image of the act is checked, newest first, against the rows as they are now: an inserted row must still be as the act left it (or gone), an updated row must still hold the act's `after`, a deleted row must still be absent. If any check fails the undo is refused with code `moved_on` and words naming what changed ("Not taken back: ‘X’ was changed after it. Nothing was changed."), and the database is untouched.
- When the checks pass, the images are applied backwards inside one new act (`journal.undo`, `undo_of` set), so the undo itself is journaled; the original line gets `undone_at`. A second undo of the same line answers `already_undone` and changes nothing.
- The plan: one rule everywhere. Rows are given back exactly or the undo is refused; the plan is given back exactly when it can be. When the act changed only the plan (a reset, a fresh replan), or when no other plan has been stored since the act, the stored blocks from before the act are given back through `changeDays(..., { plan })`; for an act that changed rows this is tried in a savepoint, and when any block ahead differs from the plan before (its id, task, time, piece or pin) the attempt is rolled back and the restored rows are replanned like any other change. Nothing is refused because of the plan: when the plan is not exactly the plan before, the undo's notes end with "N things have new times." (`thingsMoved`); when everything is back, nothing more is said.
- Time worked (`done_minutes`, `done_at`) is bookkeeping that only moves forward: a change to it after the act makes the undo refuse, and an undo never sets it back.
- A row an image points at may be gone since: a task whose project was deleted comes back without it (a note says so), whether the act deleted the task or changed its project; a date whose day type was deleted cannot be given back (`missing`). Any other constraint the database refuses rolls the undo back whole and is answered as `moved_on`, never as a failure.
- Images older than 7 days are pruned; a line without images is no longer undoable (`too_old`).

---

## 8. Notifications without an open app

### 8.1 What the server does

From P7 the server, not the client, decides what to say and when.

```
notification_outbox(id, kind, entity_type, entity_id, dedupe_key, deliver_at, level,
                    title, body, private_body, actions JSON, status, superseded_by,
                    acked_at, ack_action, created_at)
```

- The coach writes rows when rules fire (block about to start, recommended start time reached, session over-running, deadline at risk, morning briefing).
- `dedupe_key` is derived from what the notification is about (`block-start:<task>:<day>`). Writing a row with an existing key updates it instead of adding one.
- When a replan moves or removes the thing, the old row becomes `cancelled` and each channel is asked to withdraw it (scenario 24).
- Escalation is a property of the rule and the obligation's kind: an unacknowledged row at level *n* for a hard obligation schedules level *n+1*; a flexible chore never rises above level 1 (scenarios 9 and 10).
- An acknowledgement from any channel sets `acked_at` once and withdraws the notification from the other channels.
- During an active focus session only rows at level 2 or higher are delivered; the rest wait for the session to end.
- `body` is safe for a lock screen or speaker ("Time to switch"); `private_body` carries detail and is shown only in the app.

### 8.2 Channels

| Channel | Works with the app closed | New infrastructure | Actions | Notes |
|---|---|---|---|---|
| In-app list | No | None | Yes | Exists; becomes a view of the outbox |
| Home Assistant companion app (`notify.mobile_app_*` called through Home Assistant's REST API) | **Yes** | None beyond Home Assistant | Yes: a tap fires a Home Assistant event that an automation forwards to Flow | Also reaches speakers and wearables through Home Assistant |
| Android local alarms in the Flow app (exists) | Only for alarms already scheduled | None | Yes (exists) | Kept as the offline fallback for "block starts" reminders; fed from the server's list instead of being computed in the WebView. A background refresh (Android WorkManager, minimum interval 15 minutes, deferred by the system when idle) keeps alarms reasonably fresh |
| Generic webhook (for example a self-hosted ntfy server) | Yes | One small service | Depends on the target | Optional, same adapter shape |
| Firebase push inside the Flow app | Yes | A Firebase project and Google's delivery service | Yes | Not planned unless the owner chooses it; see §13 |
| Web push for the PWA | Yes on desktop browsers | Browser vendor push services | Limited | Deferred; desktop notifications are reached through Home Assistant |

Platform restriction stated plainly: an Android app that is not running cannot be woken by a server without a push service. Local alarms set in advance fire reliably; anything decided after the app last ran does not arrive. That is why the first server-driven channel is the Home Assistant companion app, which already maintains its own push connection.

### 8.3 As built in 7a

7a built the server's half and Flow's own list; no channel reaches the owner with the app closed yet. Where it differs from §8.1 and §8.2:

- **One table, `nudges`** (migration `011-nudges`), not `notification_outbox`; `nudge_deliveries(nudge_id, channel, …)` holds one `in_app` row per nudge said. `key` (a kind, a subject and the fact it is about) is unique, so a nudge is made and said once across ticks and restarts; there is no `private_body`: `title` and `body` hold no title of a task, event or project, and `detail` (what Flow shows) does. The old `notifications` rows were copied in once as messages; the old routes read the same list (`API.md` §4e.2).
- **Rules, not a timer.** A nudge exists because a fact of the plan is true (`SCHEDULING.md` §9c): when to leave, the next block, a recommended start, the last call of a hard date, a hard date that no longer fits. There is no level that rises because a nudge went unanswered (no escalation timer, no level 4): the level is the fact's (`API.md` §4e.1), and a change of plan withdraws (not said yet) or resolves (said) what is no longer true. Gentle nudges are held at night, in a session, in time off and while quiet, and released when that ends if still true; a time to leave is always said, level 3 except at night. A budget keeps gentle nudges to 2 an hour and 8 a day; over it a nudge is put in the list without a sound, never dropped.
- **Where it runs.** The tick's last job, after the plan, in one transaction (`server/src/nudge-store.js` `pass`); no `GET` and no write route runs it. The first pass on a database records what is already true and says nothing.
- **Channels.** Flow's own list only (`server/src/nudge-channels.js` `CHANNELS = ['in_app']`; `deliver` is in place and does nothing). The page shows the waiting nudge on Today and the list under the bell; the Flow app sets its local alarms from `GET /api/nudges/pending` each time the page loads (`APP.md` §8). With the app closed, the phone rings only what was in that list when the page last ran, and a nudge withdrawn since can still ring (its buttons then change nothing). Home Assistant, a speaker, the briefings, and the Java background refresh are **not built** (7b and app tasks AJ1–AJ4).

### 8.4 As built in 7b

7b added one channel outside Flow and the day's brief. What it is and what is still only assumed:

- **Home Assistant's companion app** (`server/src/nudge-channels.js`, `server/src/ha-adapter.js`, the only file that knows Home Assistant's paths). A nudge said with sound is given to Home Assistant when the channel is on, set and not refused, and no phone reported holding an alarm for it (one sound per nudge); while the channel is active `GET /api/nudges/pending` says `alarms: false` and the Flow app cancels its nudge alarms and reports none. A delivery is `pending`, `sending` (counted before the request), `sent`, `failed` (tried again after 30 s, 2 min, then every 5 min, never after the nudge's time, always with the same tag) or `refused` (401/403/400/404: nothing more until the address, service or token is saved again). A nudge that stops applying is cleared by its tag. The state the owner sees (`API.md` §4f) is off, untested, ok, failing (no answer for 15 minutes) or refused. Buttons are attached only once the relay was seen: the companion app's button fires an event, an automation forwards it with a `notify` token to `POST /api/nudges/answer`, which answers it as Flow would (`HOME_ASSISTANT.md` §5.3).
- **A speaker** says only that it is time to leave (`body`, never a name), at most once, never at night, in quiet or in time off; off by default.
- **The day in brief and in review** (`server/src/briefing.js`) are answers read when asked (`GET /api/briefing`, by voice, Today's quiet link), never pushed.
- **Settings → "When Flow is closed"** (`web/src/components/Reach.jsx`) sets all of it; it is shown only when the server answers `GET /api/nudges/channel`, so an older server shows nothing new.
- **What rests on assumption.** Every Home Assistant path, field and behaviour is read from its documentation only (`HOME_ASSISTANT.md` §5.6); Flow's tests run against `fakeHomeAssistant`, which proves Flow against the assumption, not the assumption. Nothing of 7b has been tried on the owner's Home Assistant or phone.
- **Limits.** An app older than 7b keeps the alarms it set for up to two days and they ring beside Home Assistant until it is updated and opened. Without Home Assistant the Flow app still rings only what it knew when the page last ran (AJ1–AJ4, Java, not built). Home Assistant's long-lived token is stored in clear in the database, since Flow has to send it: the database file and its backups are what to protect.

### 8.5 As built in 12b: the speaker while nobody is home

`nudge-store.js` gives `speakFor` its context with `away: awayNow(db, now)` (`signals-read.js`: `presence.home` is `away`, not past its expiry and not said to be wrong), read once a pass and only when a row reaches the speaker decision; `speakFor` answers false while `away`. The row still goes to Home Assistant for the phone, with its level and words unchanged. A stale or doubted reading, `home`, or none: spoken as before. Nothing else reads presence: a reading never creates, raises or sounds a nudge, and no nudge kind was added (§12 item 78).

---

## 9. Clients

| Client | How it uses the backend |
|---|---|
| Web UI (`web/src`) | REST with header token or session cookie. From P3, polls `GET /api/revision`. New views fetch their own data and **must tolerate a 404 from an older server** |
| Android app and standalone PWA (`flow_calendar_app`) | Compiles `web/src` through the `@flow` alias and adds native features through the hooks in `web/src/platform.js`. New native needs become new hooks; the app never calls endpoints the shared UI does not also understand, except the three it already calls |
| Home Assistant | One natural-language endpoint (`POST /api/say`), sensor webhooks (`POST /api/signals`), notification acknowledgements; authenticated with a scoped token. No scheduling logic lives in Home Assistant |
| Other calendars | Existing ICS feed and CalDAV push, unchanged; pushed UIDs become stable in P3 |

Multi-device consistency: the server is authoritative. Rows carry `version`; a write that sends a stale version gets `409` with the current row (scenario 15). The only offline write is capture, queued on the device with an idempotency key and replayed (P1). There are no offline edits of tasks or events and no merge logic; see §12 item 9.

---

## 10. Security and privacy posture

### 10.1 What changes about authentication

| Weakness today | Change | Phase |
|---|---|---|
| The login token is the password | `POST /api/auth/login` issues a random session token; only its SHA-256 is stored (one `SessionStore` for every sign-in, `server/src/sessions.js`). Clients holding the old value are asked to sign in once. Password sessions are renewed while used (once less than half the lifetime is left) and end after `SESSION_DAYS` unused; Authelia sessions keep a fixed lifetime. Changing or removing `APP_PASSWORD` ends every password session at the next start: the server keeps a salted scrypt check value of the password (never the password) to notice the change | P2 (done) |
| Password compared with `===` | Constant-time comparison (also the feed token and buddy secrets) | P2 (done) |
| No scoped credentials | `api_tokens`: named, hashed, with scopes (`say`, `capture`, `read`, `signals`, `notify`), last-used time, revocation. Shown once at creation | P2 (done) |
| Open API when no auth is configured | Unchanged for loopback and private use; the UI shows a standing warning, and integration tokens cannot be created on an open server. The owner decided it does not refuse to start (§13 item 3); it logs a warning at every start | P2 (done) |
| `GET /api/buddies` returns secrets | Secret returned only at creation | P2 (done) |
| CalDAV passwords and buddy secrets in clear text | Optional encryption of secret columns with a key from `FLOW_SECRET_KEY`; without the key, behaviour is as today | P14 |
| `PUT /api/settings` stores arbitrary keys | Known keys only, with value validation; a refused save names every field and changes nothing | P4 (done) |
| Server fetches user-supplied URLs | Accepted for a single-owner server; documented | – |

OIDC, PKCE, origin checks and rate limits are kept as they are.

### 10.2 Privacy

- Local by default: all processing is on the server and the one configured model address (Ollama). An address outside the owner's network is shown as such, with what would be sent there (Settings → AI, `GET /api/status` `ai.address_local`); it is not refused (Phase 9 Decision 15).
- What a prompt holds is a table a test holds the prompts to (`prompt-manifest.js`, §6.1). A memory, a note, a wait, a description, a token or a setting is never sent.
- A memory can be deleted (undoable for seven days, like any act) or forgotten for good: the row, its undo images and the sentence that made it are removed at once; the lines stay and say `forgotten`. An inbox thought it came from stays, and backups made before still hold it; both are said beside the button.
- Off until the owner sets them up: activity signals (12b: nothing arrives until the owner makes a token with `signals` and wires an automation; the one switch, the day start from two devices, is on by default and does nothing before that), audio retention. External providers per data class were not built (Phase 9 Decision 16).
- **Where events are (Phase 12a).** On by default (`places.enabled`, Decision 13), local only:

  | Question | Answer |
  |---|---|
  | What is stored | `events.location` (the calendar's text; for Flow's own events, the owner's **Where**) and `places` (the text as first seen and two numbers). No coordinates, anywhere |
  | For how long | An imported event's location lives and dies with the event at each sync. A place stays until cleared |
  | Who can read it | A full sign-in only. No token scope reaches an event row or a place; a `read` token sees `status.places`: whether kept, and a count |
  | Where it never goes | No prompt (`prompt-manifest.js` `NEVER`); not the published ICS feed; not a buddy's payload; not a nudge's title, body or detail (so not Home Assistant, a relay, a speaker or a lock screen); not a journal summary; not `GET /api/status`, `/api/schedule` or `/api/revision`; not a URL (no route takes a place in its path); not a log line. **Navigate** is a link on Today the owner taps; Flow itself sends the text nowhere |
  | Where else it sits | The journal's images of an event Flow owns (as its title does), until the switch is turned off (Clear and Clear all remove the place's own images, not an event's); the database file; backups made from then on (`README.md`) |
  | How it is deleted | **Clear** per place, **Clear all** (asked first), and the switch (off, on the page or through `PUT /api/profile`: every location and remembered way removed, the journal's images scrubbed, nothing stored again until it is on). Each is real and cannot be undone (component test PL12 scans every text column of every table, and after the switch the bytes of `flow.db` and its write-ahead log). The server's connection sets `secure_delete`, so deleted text is overwritten rather than left in unused pages, and a clear with `locations` checkpoints and empties the write-ahead log (`wal_checkpoint(TRUNCATE)`). Measured on a WAL file database, the pragma moved a sync of 500 located events by 1.6–2.6% and a whole replan by 0.2–3.9% (under the 5% this was allowed) |
- **What sensors said (Phase 12b).** Nothing arrives until the owner makes a `signals` token and wires Home Assistant:

  | Question | Answer |
  |---|---|
  | What is stored | At most five rows: a key, one of two words, when it took that value, when it was last heard, when it stops being believed, which token sent it |
  | For how long | Until it is a week past its expiry (deleted within the hour after), or **Clear**. Past its expiry a row is believed for nothing (never away, never evidence, shown as not heard); it is kept only so that the key's next value is known to be a change |
  | Who can read it | A full sign-in. A `read` token sees two counts (`status.signals`). The `signals` token reads nothing |
  | Where it never goes | No prompt (`prompt-manifest.js` `NEVER`: "Where you are and what sensors said"); no feed; no buddy payload; no nudge; no brief; no spoken answer; no log line; no reply to a token; no URL |
  | Where else it sits | Key names (not values) and the time of the start in the journal line of a day two devices started, kept as any line; the database file; a backup made while rows exist |
  | How it is deleted | **Clear** (all rows, then the write-ahead log is emptied; `secure_delete` is on, so freed pages are overwritten); the hourly job. The hourly job does not empty the log: what it removes is two closed words and three times, overwritten in the file by `secure_delete` and gone from the log at its next checkpoint. Revoking the token stops intake |
- Not collected at all: keystrokes, screenshots, document contents, credentials. No collector is installed anywhere by Flow; signals arrive only from sources the owner configures.
- Logs contain ids, counts, durations and error classes; never capture text, memory content or tokens. A journal line about a memory names no words of it.
- Retention: signals: 12 hours believed, a week kept after that (12b, the hourly job `signals`; not a setting). Per-table retention settings for the rest (journal 1 year, plans last 20, by default), applied by a daily tick job, are P14.
- Export: `GET /api/export` returns a consistent copy of the database and a JSON rendering (P14). Database backups exist from P1.

---

## 11. Operations

- `GET /api/health` stays public and minimal. A new authenticated `GET /api/status` (P1, extended by later phases) reports: schema version, pending and oldest capture, last model call latency and error, last plan duration and age, due and failed notifications, per-integration last success.
- Queues are bounded: at most five captures per tick, one model call at a time, capped retries with backoff.
- Scheduling cost is recorded per plan (`plans.duration_ms`) so the trigger in `docs/SCHEDULING.md` §10 can be evaluated from real data.
- No metrics server, no tracing. One person reads one status endpoint.

---

## 12. Challenged assumptions and simpler alternatives

Each item states the assumption, the problem, and the recommendation. "Spec" and "Code" say whose assumption it is.

| # | Assumption | Why it is questioned | Recommendation |
|---|---|---|---|
| 1 | Spec: eighteen components | Several are views of the same computation | Seven modules and two shared pieces (§3) |
| 2 | Spec: event-driven architecture | Implies a bus, subscriptions, delivery guarantees | In-process dispatcher, state tables as queues, one tick loop, a revision counter (§5) |
| 3 | Spec: give the assistant tools for everything | Most voice commands in the spec are a closed set; small local models are unreliable at multi-step tool use | Deterministic intents first, structured extraction second (§6.2). The tool loop was not built in P9 (item 40) |
| 4 | Spec: six deadline kinds and a "commitments" entity | Six kinds need six behaviours the planner cannot meaningfully distinguish | Two kinds (`hard`, `soft`) plus `earliest_start_ts` plus a `commitment` flag (`self`, `external`). Mapping in `docs/SCHEDULING.md` §4 |
| 5 | Spec: may need constraint optimisation | Tasks are splittable, and for splittable work on one timeline earliest-deadline-first is optimal for feasibility | Keep greedy; add classification, reporting and stability. A local-search pass is the next step, and only on the measured trigger in `docs/SCHEDULING.md` §10 |
| 6 | Spec: semantic retrieval with embeddings | Needs an embedding model, a vector index and re-indexing; a personal memory store is small | A word match in code (item 43). FTS5 and embeddings only when logged retrieval misses or the budget justify them (P13) |
| 7 | Spec: activity recognition from computer and phone | High effort, privacy cost, and unreliable inference; the scheduler needs only "what am I doing and since when" | Explicit declarations and focus sessions first (P6); two or three Home Assistant sensors next (P12); ActivityWatch only if those prove insufficient. Never on an employer-managed device |
| 8 | Spec: routing providers and traffic | A person travels between a handful of known places | A manual table of travel minutes between saved locations with a conservative margin; a per-event "travel before/after" field arrives earlier, in P4. A routing provider is an optional adapter later |
| 9 | Spec: multi-device synchronisation and conflict resolution | Suggests offline edits and merging | Server-authoritative data, row versions with `409` on conflict, offline queue for capture only |
| 10 | Spec: many notification channels | Each channel is a delivery system to operate | Home Assistant companion app as the one off-device channel; the Flow app's local alarms as fallback (§8.2) |
| 11 | Spec: a dedicated Home Assistant integration later | A custom integration is a second codebase with its own release cycle | One wildcard sentence and one REST command per direction; evaluate a custom conversation agent only if routing by prefix proves annoying (`docs/HOME_ASSISTANT.md` §8) |
| 12 | Spec: Life area → Goal → Project → Milestone → Task → Subtask | Six levels to maintain by hand contradict "do not force me to maintain structure" | Life area is an enumeration on the row; goal, project, milestone and task are entities; a subtask is a checklist line inside a task, not a schedulable row |
| 13 | Spec: schedule versions | Full history of every replan is large and rarely read | Keep the last 20 plans with reasons; older ones are deleted |
| 14 | Spec: typed or validated contracts | Suggests TypeScript or a schema library | A small in-repo validator. Revisit a library when there are more than about thirty schemas. The repository has four runtime dependencies and audits them on every build; that is worth preserving |
| 15 | Spec: audio retention | Storing audio adds sensitive data with no consumer | Keep the transcript. Audio retention stays a documented non-feature until something needs the audio |
| 16 | Spec: wearable and desktop notifications as channels | Each would be a client to build | Reached through Home Assistant; no dedicated work |
| 17 | Code: reading the schedule recomputes and rewrites it | Makes blocks unstable and reads expensive | Replan on change and on the tick; reads return the stored plan (P3) |
| 18 | Code: rebuild everything on every write | Fine for cost, bad for stability | Keep the full recompute (it is cheap) but keep valid near-term placements and write only the differences (`docs/SCHEDULING.md` §6) |
| 19 | Code: process-wide time zone through `process.env.TZ` | Would be wrong for several users | Keep. There is one user; the alternative is passing a zone through every date calculation |
| 20 | Code: fixed repeating events follow the local clock after a zone change, while the README says they keep their moment | Scenario 18 wants fixed appointments to keep absolute time and routines to adapt. A repeating local event is usually a routine | Keep current behaviour as the default, correct the README, and add a per-series option "stays in its original time zone" in P3. Imported events and one-off events already keep their instant. *Done in P3:* `keep_zone` on a fixed series (`server/src/series.js`, `server/src/recurrence.js` `atMinuteIn`), the checkbox in the event form, the README corrected |
| 21 | Code: every AI result must be reviewed in a form | Conflicts with "speak and return to what I was doing" | Capture creates tasks without review when the commitment is clear; events and changes to existing records still ask. Owner decision (§13) |
| 22 | Code: `db.js` and `index.js` do their work at import time | Blocks unit testing of anything that touches data | New modules take `db` as a parameter; existing files are left alone until touched |
| 23 | Code: the app compiles the server's UI source with no version pin | A UI change can break the app unnoticed | Keep the arrangement (one UI codebase is valuable) and add two rules: new UI calls tolerate older servers, and each phase runs the app's suites against the server branch before merging |
| 24 | Code: occurrences of repeating events are materialised 90 days ahead | Looks wasteful | Keep. It is what lets the planner, feed and push treat occurrences as ordinary events |
| 25 | Code: buddy federation can create tasks on this server | It is an external party writing to the plan | Keep, classify as `notify` in the autonomy policy; out of scope otherwise |
| 26 | Spec §9: "explainable, configurable scoring" of eleven objectives | A weighted score is seven numbers nobody tunes; it would move blocks on every database on the day of the upgrade; no measurement of `SCHEDULING.md` §10 asks for it; the heaviest planner case was already at the budget | No score (P5 Decision 2). Pass 2 keeps its order; the next action is one fixed rule; explanations name the facts that decided; each objective names the mechanism that serves it (`SCHEDULING.md` §9a). Revisit only on the "soft quality" trigger of §10 (P13) |
| 27 | Spec §33: undo restores inputs and replans | An act that changed only the plan (Reset My Day, a fresh replan) changed no input to restore; replanning after restoring inputs gives a third plan, not the one before | Images of rows for acts that change rows; the stored plan before, given back exactly, for acts that change only the plan (and for any undo before another plan was stored); when it cannot be given back exactly, the plan is made again from the rows given back and the reply says plainly how many things have new times (§7.3). After another plan, the plan before is offered as kept positions: what is still valid stays |
| 28 | Spec §8: life area → goal → project → milestone → task, with goals as entities | A goal is one more thing to file under and keep true; the planner would have to defend minutes for it against dated work | No goals table (P8 Decision 14). A project's note says why; an active project that got no time is reported (8b), no time is reserved for it |
| 29 | Spec §8: nine project statuses and fifteen project fields | A state the plan does not act on is a label to keep true; most of the fields are facts Flow can compute | Five states (`idea`, `active`, `paused`, `done`, `dropped`; built in 8a); three stored fields (`note`, `done_when`, `status`); remaining effort, last activity and the next task computed on read. "Blocked" is derived (8b) |
| 30 | Spec §15: a checkpoint is extracted into nine fields (done, state, remaining, blockers, next action, files, decisions, questions, ideas) | A local model that may be down would stand between the owner and "kept", and a wrong field is worse than a whole sentence | The words are kept whole; only the next step is picked out, by a fixed rule (`portfolio.js` `nextOf`), and it always occurs in the text as stored. A model's summary may read them in P9 |
| 31 | Spec §8, §11: task dependencies as a hard constraint in the planner | A graph in the planner is an ordering problem greedy does not solve well, and a regenerated set of fingerprints | Waiting, not a graph (built in 8b): a task waits on a person or on one other task and its undated work is not planned while the wait is in force; a task with a date stays planned (item 34) |
| 32 | Spec §8: milestones on a project | A list to write, keep in order and tick, for a count ("2 of 5") that changes nothing Flow does; by voice it needs two ambiguous names in one sentence | Not built (8b Decision 18). The next task, the last note and "done when" (8a); "nearly done" is a mark from what is left. R-08-08 keeps "no percentage anywhere" |
| 33 | Plan outline: a waiting task is released "in the act that completes or deletes" the awaited one, and a wait may end when the follow-up time arrives | Five paths mark a task done and two bring it back; a release written in each is one to forget. Nothing replans when a clock time passes (8a's H1) | A wait on a task is **derived** from whether the awaited task is open (`waitingOf`), so every path's own replan plans the released task in the same act. **No time ends a wait** (Decision 22): the follow-up time only speaks |
| 34 | Plan outline: a waiting task with a date leaves the plan and keeps an obligation row "waiting" | Obligations are computed from the planner's input: a task outside it has no row, no last call and no risk, so a promised date could pass unsaid | **A date is never hidden by a wait** (Decision 21): a dated task that waits stays planned, protected and announced, and says that it waits |
| 35 | Plan outline: the follow-up "respects the budget" shared by gentle nudges | A follow-up counted in the shared budget could take the sound of a "good time to start"; the noise of every existing kind would move | **Its own budget** (Decision 23): at most two a day with sound, one a pass, within the hourly cap of all kinds; judged last, and counted by no other nudge. Measured: the other kinds' noise is the same digit for digit |
| 36 | Spec §20: ten open-loop states stored per item | A stored state must be kept true by every write | **Six homes derived when read** (`planned`, `waiting`, `project_not_active`, `no_room`, `nothing_left`, `unplaced`); every open task has exactly one |
| 37 | Spec §20: an open-loops tracker as a store | A second store of the same facts | A reading over tasks, the stored plan, the inbox and the projects (`loops.js`), which says first when it cannot be sure |
| 38 | Spec §8 (R-08-14): on activation, list what a further project delays | As the planner works, undated work never moves a date and kept positions are kept: the list would always be empty | **No list of what is delayed** (Decision 24): the limit's answer says the minutes a project adds and how much of its own work finds no room; `impact.late` stays `[]` for older pages |
| 39 | Spec §6, roadmap P9: server-side conversations with identifiers and history, continued on another device | A second store of Flow's answers is private text with no reader; it needs retention and a delete. One owner speaks one thread | **One thread** (Phase 9 Decision 2): one value in `kv` holds the last sentence, its subject and a question waiting; any device answers it. `conversation_id` stays `null`; nothing to list, export or delete |
| 40 | Spec §6 (R-06-06, R-06-07, R-32-20): an assistant with a tool registry, a multi-round loop and approval ids | The commands worth having are a closed set a rule reads in milliseconds; a local model chooses tools unreliably; nothing needs approving when the model writes nothing and nothing deletes by voice | **No tools** (§6.3). A change is a command the rule recognises, validated by the route's own validation; a model's answer is inbox items, tasks from clear commitments or a draft in a form |
| 41 | `ARCHITECTURE.md` §6.1 (as designed), spec §6 (R-06-10, R-06-12): a provider abstraction with tiers and consent per data class | Three settings screens to keep nothing from leaving, when the one address is the owner's own | **One provider** (Decision 16, overturning §13 Decision 4): Ollama at one address; what each prompt holds is pinned and shown; an address off the owner's network is shown, not refused (Decision 15) |
| 42 | Spec §7 (R-07-02 to R-07-06, R-07-16): ten kinds of memory, confidence, supersession, states, history, relationships | Every one is a thing the owner would have to check; a wrong memory is worse than none. Everything else on the list already has a home (projects, checkpoints, tasks, the inbox, the profile) | **Memory as words** (Decisions 6, 7): the owner's words whole, made only when commanded, two kinds (`note`, `decision`), present or deleted, an optional project; it changes nothing in the plan and is in no prompt |
| 43 | Spec §7 (R-07-09 to R-07-11), `MIGRATIONS.md` (as designed): semantic retrieval; FTS5 with thresholds | A virtual table and its triggers are a migration to keep true for nothing measured; thousands of short rows are scanned under the budget (5,000 in 11.7–12.2 ms) | **Recall by words** (Decision 8): stemmed content words, at least half of those asked, at most 5; misses counted, never their text. "Car" does not find "vehicle". FTS5 or embeddings on the miss count or the budget (P13) |
| 44 | Spec §20 (R-20-02): a pending decision as an open-loop kind | A third home would have to be kept true | **No pending-decision kind** (Decision 14): a decision to take is a question in the inbox or a task, both already counted; a decision taken is a memory |
| 45 | Spec §19, roadmap P10: upkeep sessions "generated" into the plan as tasks or blocks (R-19-05, R-29-04, R-10-07, R-21-01) | A daily generated block is a row to reconcile when the chore is done early, late or not at all (the duplicate S-11 warns of), and it moves other blocks every day | **No block** (Phase 10 Decisions 2, 3): the session is a reading (`upkeep.js` `sessionOf`), shown on Today, in the brief and when asked; the target already keeps a third of own time free. Measured (M3): the upkeep walk compared the personal time left from the reading's moment to the end of the day (`freedom.open_minutes_today`, personal hours 18:00 to 22:00) with the session's minutes at whatever hour the walk had reached, so a reading late in the evening was short whatever the day held: its 287 of 1600 readings (about 18%; 373 once the review's changes to the walk) are an artefact of the time of day, not a share of days (corrected after the Phase 10 review). Read once at the start of each owner-day of the plan corpus (`upkeep-room.test.js`), 499 of 600 days (83%) had under 25 minutes of open own time: 287 of them even with no task (their hours and events alone), 212 filled by planned tasks. The corpus is built to stress the planner, not to look like an owner's day, so neither number settles it. **Decision 3 (no time reserved for upkeep) stands by default; the owner may overturn it**; nothing was changed |
| 46 | Spec §19 (R-19-01): a `maintenance_log` | A second store whose only reader would be P11's review, which can read `last_done_at` and seven days of the journal | **No log**: one date per item (`upkeep_items.last_done_at`) |
| 47 | Spec §19 (R-19-04): location, required supplies and seasonal rules per item | Three fields to keep true; location has no table until P12 | **One free-text note, and Pause** for a season. Location: P12 |
| 48 | `APP.md` row P10 (R-19-08, S-10): chore reminders on a quiet channel | A reminder that must never escalate and stops when ignored is a line on Today with extra machinery | **No nudge kind** (Decision 4): no chore ever rings. S-10 holds because there is nothing to escalate (UP7) |
| 49 | Spec §18 (R-18-02, R-05-13): six energy categories on tasks, inferred at capture | Six labels a model guesses and the owner must check; only "easy or not" changes anything Flow does | **Light or not, derived** (`energy.js` `lightOf`, Decision 10): at most `small_task.minutes` (30) left, whatever the kind: one rule (the light kinds, admin, household or an errand with at most 60 left, were removed after the Phase 10 review; in the energy corpus no case was light by kind alone, so its counts did not move). No field; nothing extracted. M4: 14.6% of doable tasks are light |
| 50 | Spec §18 (R-09-07, R-18-03): energy as a soft constraint in the planner | A self-report would reshuffle the day; stability is a prior promise; nothing measured asks for it | **Energy changes the recommendation, not the plan** (Decisions 8, 11): only `nextAction` reads it (`SCHEDULING.md` §9d); no planner input, no replan, no nudge changed (EN4) |
| 51 | Spec §18 (R-18-01): an energy level (a scale) and "high" | Two states nobody acts on differently | **Low or not**, for the owner's day, over by itself at the rollover (`energy-store.js`, EN5). "I'm feeling productive" ends low |
| 52 | Spec §18 (R-18-06): meal windows in the day profile | A window to configure per day type for a line on the calendar; a meal the owner wants held is an event | **Not built** |
| 53 | Spec §5 (R-19-06): a capture kind `maintenance_update` | It would wait on a model that may be down, for a sentence a rule reads | **By rule** (`upkeep.js` `upkeepSaid`, `intents.js` `upkeep_done`), on every path the owner's words take (`/say`, `/capture`, the dialog, the phone's queue, dated when said) |
| 54 | Spec §18 (R-18-04): "I need a break", "I'm not ready to start yet" as energy states | Both mean "not for the next while" | **The existing time off** for the profile's break length (`recovery.minutes`, 45 by default); with a focus session running "I need a break" pauses it (Decision 9) |
| 55 | Roadmap P11, spec §22 (R-22-01, R-22-02, R-31-09): an `observations` table (and the `time_log` Phase 6 left out) | A second copy of facts that `focus_sessions` and `tasks` already hold, to be kept true through reopen, undo, delete and re-filing | **Derived when the day is worked out** (`learning-store.js` `readObservations`). Two columns on `focus_sessions` (the estimate and the minutes done when a session starts); a session is deleted with its task |
| 56 | Spec §22 (R-22-03), S-08, R-11-09, R-09-07: an overrun ratio that rescales estimates | Blocks would be resized by a statistic (stability is a prior promise), a last call would ring on a guess, and the scaled estimate would be measured against itself | **A learned margin**: only the recommended start moves (`SCHEDULING.md` §9e). M4 says what the alternative would move: 3.4% of other tasks' blocks within the day, 7.9% within seven days, on the stress corpus (Decision 2) |
| 57 | Spec §22 (R-22-04, R-22-05): values beyond 3× the median excluded | A median of five or more is not carried by one value; the band makes "one more observation changes nothing" false at its edge | **The median is the exclusion**: the newest 12, at least 5 (LR6; simulation S5) |
| 58 | Spec §14, §22 (R-14-05, R-03-02 part, R-22-08): learned transition gaps | The gap between two sessions measures lunch as much as switching; transition gaps shape the plan, so each change replans; repeated behaviour is not a preference | **Not built**: the stated gaps stay the owner's |
| 59 | Spec §22 (R-22-09); `API.md` §6 provisional: a learning view with the observations behind each value, a switch per value (`PATCH /api/learning/:key`) | A page of numbers to visit and tune is upkeep of the system | **No view**: one switch in "What Flow does by itself", under it the values in force in words, each with **Clear** (the plan's "Forget"), which can be undone. No learned number can be edited |
| 60 | Spec §22 (R-22-10), roadmap P11: a `notify` when a value changes by more than 20% | A notification about Flow's own arithmetic asks for attention and needs no act | **No nudge**: one journal line with the evidence, one line in that day's brief when asked, one in the week, and the sentence on the row it changes |
| 61 | Spec §22, §7, §9 (R-22-07, R-22-08, R-07-07, R-09-07 routines): preferences learned from behaviour, shown for confirmation | A queue of suggestions to confirm is a chore; nothing measured asks for it | **Not built**: nothing is inferred but the margin, and a learned value never lowers a margin, a break, sleep or the target |
| 62 | Spec §28, §38 (R-28-04, R-28-05, R-38-02, R-38-03), `APP.md` row P11: a weekly review as a view of eight sections each with a change, delivered as a notification, with three questions and counted indicators | A ritual with a form; scores invite optimising the score | **An answer when asked**: "The last seven days", at most seven lines and one suggestion, read from what exists, nothing undone counted, no comparison of weeks, no question (`API.md` §4k.6) |
| 63 | `OPERATING_PROFILE.md` "values learned" (R-03-02 part): session length learned | Focus lengths shape the plan; how long sessions run reflects the day, not a wish | **Not built** |
| 64 | Spec §11, §21, §18 (R-11-06, R-21-05 part, R-18-07 part): escalation when personal work repeatedly displaces responsibilities; repeated relaxation of breaks; rest counted as planned in the review | Each needs a history of past plans: twenty plans are kept, past blocks are not | **Not built, and no table added to make them possible**: named in the week as data that does not exist |
| 65 | Roadmap P12, spec §17 (R-17-03, R-32-25, R-17-15): `locations(name, kind, address, lat, lon, hours)`, saved places with coordinates and categories | A list to define and keep true; the coordinates of a home are the most sensitive thing Flow could hold and nothing here needs them | **A place is an event's own location text** (12a). `places` holds the folded text, the text as first seen and two numbers. No coordinates, kinds or hours |
| 66 | Spec §17 (R-17-05, R-17-06, R-17-04 start and next location, mode): `travel_estimates(from, to, mode, minutes)`, travel from the previous activity's location | n² numbers per mode; the owner knows one number per place: how long before it starts must I stop | **One number each way per place, the owner's.** Two events at one place within an hour share no way between them; an event's own typed numbers always win |
| 67 | Spec §17 (R-17-04): a travel block built from preparation, minutes × margin, parking, walking, an arrival buffer; recovery after | Five numbers per place that all reduce to "when do I stop" | **The one number is door to door and holds all of it.** The break after is the existing rule (one gap, the largest need) |
| 68 | Spec §17 (R-17-08, R-17-09): a default per kind of location when nothing is known | An invented buffer moves blocks and turns a quiet "starts at 3" into a loud "leave by 2:30" on a guess | **No invented minutes.** One quiet link, **Add the way there**, on Today's next commitment while its place has no number |
| 69 | Spec §17, §32 (R-17-07, R-32-05, R-17-12, S-27): a routing adapter with fallback; a replan when an estimate changes by ten minutes | An outside service would be sent addresses; live traffic re-times departures by itself | **Not built.** No outside service is contacted, so none can be unavailable. A way changes only by the owner's act or the calendar's |
| 70 | Spec §17, §19, §9 (R-17-02, R-19-04, R-09-05): `location_id` on tasks, projects and chores | A field to fill on every task; tasks already carry typed travel; every chore is at home | **Events only.** Tasks keep their typed travel; chores have no field |
| 71 | Spec §17, §14 (R-17-10, R-17-11, R-14-08): errand grouping by geography; opening hours as availability | Needs coordinates and hours kept true. Errands already group by kind (`errand`), and adjacent tasks with travel share one journey | **Not built.** The existing grouping stands |
| 72 | Spec §16, §29 (R-16-12, R-16-13, R-16-05, R-16-06, S-12): `signals` with 30 days of history; an `activity_log` of classified spans with confidence | A log of presence is location history; nothing in Flow reads "what am I doing" except a focus session the owner declares | **12b (built): one current reading per key, no history, no log, no classification.** What Flow believes is one short list, each line with **That's wrong** (item 86) |
| 73 | Spec §16 (R-16-02, R-16-03, R-16-04): an ActivityWatch adapter, application mappings | Surveillance-shaped; already deferred | **Not built** |
| 74 | Spec §27, S-05 (R-17-14): Reset My Day triggered by an arrival signal | A reset moves every flexible block of today on a sensor's word | **Not built (12b, item 79)**: no arrival replan at all; "reset my day" stays the owner's act |
| 75 | Spec §25 (R-25-06 part), `API.md` §3 row P12: location by voice, "I'm at the office", "I'm heading home", named zones | Named zones are places to define on two systems; nothing would read "heading" | **No sentence in either half** (12b, item 80): "I'm home" and "I'm heading out" stay thoughts with the other two; home or away comes only from Home Assistant's own zone |
| 76 | Spec §19 (R-19-09): Home Assistant maintenance sensors mark a chore done | Completing from a sensor alone | **Not built** |
| 77 | `APP.md` row P12, spec §16, §34 (R-16-09, R-34-05): geofencing in the Flow app; **Navigate** on the notification | Needs Java and a background-location permission; a notification's payload passes through Home Assistant and, by default, a relay outside the house | **The Flow app collects nothing. Navigate is a link on Today** (`geo:0,0?q=<the text>`), in Flow's own page, never in a notification: two taps from a reminder |
| 78 | Roadmap P12, spec §23 (R-23-03 part): coaching events "leaving home", "returning home" | A nudge that fires on a sensor rings on a guess | **No nudge kind is added in either half** |
| 79 | Phase 12 plan, spec §27, S-05 automatic part (R-17-14): **arrival**: coming home after 30 minutes away plans again what was to begin while out (`day.arrival`, `signals.arrival`, an undo line, a focus exception) | The plan already follows the clock: the tick plans again whenever a stored block's end has passed (`scheduler.js` `planDue` `block_ended`), so every block that ended while the owner was out was planned again when it ended; on arrival only the block in progress is left, and it is planned again at its own end. Being late to a block for any reason is the same. Against that: a block that moves on a sensor's word, a second switch, a threshold, and a flapping sensor restarting a block | **Not built.** "Reset my day" stays the owner's act for a late return (S-05 automatic part: Partial, Challenged; R-17-14 Partial) |
| 80 | Phase 12 plan, spec §25 (R-25-06 part, R-25-12 location): **"I'm home", "I'm heading out"** as sentences that write presence | With arrival gone they would quiet a speaker that only says a time to leave; nobody says a sentence for that. Two more forms beside "I'm back" (an interruption's end) and "I'm up" (a day start) | **Not built.** Both stay what they were (thoughts); a pin test in `intents.test.js` holds it (`API.md` §3 row P12) |
| 81 | Phase 12 plan, spec §16 (R-16-11 movement, room presence, desk occupancy, automation states): **`motion.home`** as waking evidence | A partner or a pet moves: one touch of the phone at 5:40 and someone walking past would start the owner's day | **Not a key.** Evidence comes from the owner's own bed, phone and computer; the five keys close the list |
| 82 | Phase 12 plan (R-10-03, R-10-04): **any two keys agree** | `phone.charging` off and `phone.active` on are one act, picking the phone up: R-10-04's "single overnight phone interaction" | **Two different devices**: bed, phone, computer; the phone's two keys count as one (built stricter than outlined) |
| 83 | Phase 12 plan (R-16-10, R-34-06): an expiry per key (6 h, 2 h), `ttl_seconds` per request, an hourly refresh automation | Three things to decide or wire per sensor; no rule needs them: evidence is judged by how recent the change is (20 minutes), and a quiet speaker costs nothing while the phone rings | **One expiry, 12 hours, every key.** No `ttl_seconds`; no refresh automation needed (one is described as optional for presence) |
| 84 | Phase 12 plan (R-10-03): the waking range runs to bedtime | Two devices changing at 3 PM (home from an errand, laptop opened, phone off its charger) would "start" the day and plan again what had begun | **From 90 minutes before the night ends to 6 hours after it**, by the profile. Later, the owner says it |
| 85 | Phase 12 plan (R-10-02): a sensor's start with day shape off | With day shape off a start only records a time; nothing reads it and no button offers it | **Only with day shape on** |
| 86 | Phase 12 plan (R-16-12, S-12): a journal line for **That's wrong**; readings with `source: 'owner'` | Nothing is imaged, so nothing could be undone from the line; with the sentences gone the owner never writes a reading | **That's wrong** marks the row (unknown until its value next changes); the list says so. Readings come only from a token or the signed-in page's own request |

---

## 13. Decisions for the owner

Everything else has a documented default. These five change what the product feels like or how it is exposed, and are hard to reverse once data depends on them.

| # | Decision | Recommended | Alternative | Needed by |
|---|---|---|---|---|
| 1 | **May a spoken capture create tasks without a review step?** | Yes for tasks when the model marks the commitment as clear; ideas and notes stay in the inbox; events ask for one tap. A setting turns it off | Keep reviewing everything (safer, but every thought costs a form) | P1 (ships with the recommended default and the setting) |
| 2 | **Which channel delivers notifications when the Flow app is closed?** | Home Assistant companion app | Firebase push inside the Flow app (needs a Firebase project; delivery passes through Google), or a self-hosted ntfy server | P7 |
| 3 | **Authentication changes.** (a) Replace the password-as-token with session tokens, costing one sign-in per device. (b) Keep allowing a server with no authentication, with a visible warning and no integration tokens | (a) yes; (b) keep allowing | (b) refuse to start without authentication unless `FLOW_ALLOW_OPEN=1` | P2 |
| 4 | **External model providers.** Build the adapter but keep every data class local unless switched on, with memories requiring a separate switch | As stated | Local models only, no adapter | P9 (Phase 9 took the alternative: Ollama only, no adapter, Decision 16; for the owner to confirm or overturn) |
| 5 | **Personal work during fixed working hours.** Default: never scheduled or suggested there, even when work tasks are finished, unless a window is marked discretionary in the profile | As stated | Allow automatically when no work task is open | P4 (implemented as recommended: a personal task goes only into personal or discretionary windows) |

**Decisions of Phase 8, taken at their defaults** (`docs/superpowers/plans/2026-12-16-phase-8.md`, "Decisions"; each for the owner to confirm or overturn): two halves (8a state and memory, no planner change beyond what a state hands it; 8b open loops, waiting, milestones, detectors); a declined or free event holds no time (E2, Decision 2); the review's closing question only aloud (Decision 3); a last call searches for the true latest start, target at most one in five said with "about" (Decision 4: met with day shape on, 16%, not off, 22%; `SCHEDULING.md` §9c); a refused Home Assistant token is never tried again by itself (Decision 5); five project states (6); only an active project's undated work is planned, anything dated stays planned (7); a limit of 3 over every active project, asked only at an explicit activation or a new project from the new page, `force` allowed and recorded (8); a new project at the limit is offered as an idea first (9); a checkpoint is the owner's words whole, with the next step picked by rule (10), made only when commanded (11), and asked for by a quiet field after a stop for 30 minutes, never a notification (12); a session may run on a paused project's task (13). Decisions 14–17 (no goals table, waiting not a graph, one follow-up nudge, four detectors) are 8b's.

**Decisions of Phase 8b, taken at their defaults** (the same plan, "Phase 8b addendum", section I; each for the owner to confirm or overturn; 14–17 are restated by 19, 20, 23 and 25): milestones are not built (18); no goals and no minutes reserved, an active project the plan gives nothing in seven days says so (19); a task can wait on one other task and is planned once that one is no longer open, derived, with no ordering in the plan (20); a task with a date that waits stays planned, protected and announced, and says that it waits (21); only an act ends a wait, never a clock time (22); the follow-up is gentle, once, at the time given, standing a day, at most two a day with sound and counted against no other nudge, answered **It's here** or **Ask in a week**, and none unless a time was given (23); no list of what a further project delays (24); five marks on the Projects tab and in the answer, never pushed, with fixed constants (25); the question lives as a quiet link on Today, a shortcut and by voice, read only when asked (26); a session on a waiting task does not end the wait (27); a full sign-in reads the answer, a spoken question goes through a `say` token (28); a follow-up said by voice is "tomorrow", "in N days", "in a week" or "next week", at 10 AM that day (29).

**Decisions of Phase 9, taken at their defaults** (`docs/superpowers/plans/2026-12-17-phase-9.md`, "Decisions"; each for the owner to confirm or overturn; 19–21 are 9b's, not built): two halves, 9a rules and memory with no new model behaviour, 9b the model proposes (1); one thread, nothing stored but a pointer (2); Flow asks only when a whole name fits two or three, once, answered within 2 minutes, more than three "say its whole title" (3); "that" is the one task Flow last named or made, for 15 minutes, on any device (4); three changes by voice, tasks only: not before a day, filed under an existing project, marked done; never past the task's own date, never a new project, never an event (5); a memory is the owner's words whole, made only when commanded or tapped, a note or a decision (6); a memory is found again and does nothing else (7); recall by words, half of the words asked, at most 5 (8); a `say` token may add a memory and hear one, a `capture` token may add one, no token reaches `/api/memories` (9); delete is one undoable act, forget for good removes its images and the sentence at once after a second confirmation (10); a note said with nowhere to attach is remembered (11, changing Phase 8's PJ8); "remember that" works wherever the owner's own words arrive, never from shared text without the tap (12); the limit is asked where a project is made by naming it only when the request says `ask_limit`, and an undo past it is never refused but said (13); no pending-decision kind (14); a model address outside the owner's network is shown, not refused (15); Ollama only (16); the dialog tries the rule first, only the new page (17); the app's end-to-end suite refuses more than one worker (18).

**Decisions of Phase 10, taken at their defaults** (`docs/superpowers/plans/2026-12-18-phase-10.md`, "Decisions"; each for the owner to confirm or overturn): one phase, not two (1); chores are a list with dates and today's few on Today, with no block and no calendar row (2); no time reserved for upkeep, which uses the time the target keeps free (3: **stands by default**; M3's 18% of readings was a time-of-day artefact of the walk, and the plan corpus read at each day's start, 83% of days short, is no owner's day, so neither settles it; the alternative, lowering each day's target by the budget, edits `plan.js` and is the owner's to choose; nothing was changed); no reminders (4); the session is the most due first, stopping at the first that does not fit what is left of today's budget, and an item longer than the whole budget is never in one (5); an item past its longest gap is listed beside the session, never added, never rung (6); an item is a name, every N days, at most M days (2N by default), minutes, a note and Pause (7); energy is low or not, for the owner's day, set only by the owner, and changes what is recommended, never a block, a nudge or a date (8); "I need a break" and "I'm not ready to start yet" are time off for the break length, and "I need a break" pauses a running session (9); easy is at most the small task's minutes (30) left, whatever the kind (10, trimmed after the review: the light kinds were removed; M4 14.6%, inside 10% to 70%); a planned block of undated, unowed work gives way to a light task and stays the first alternative, a dated or owed one stays first (11); a chore is recorded only when every part of the sentence names one item whole, a task of the same name wins, and two items fitting write nothing (12); a chore said offline is dated when said, never refused as too old (13); a `say` token says every sentence, a `capture` token records a chore, a `read` token sees three counts, no token reaches `/api/upkeep*` or `/api/day/energy`, and energy is in no status (14); the starter list of ten is offered while no item exists and added as one act (15); a model out of reach is logged once per outage, by its reason (16); the assistant walk in two files of 40 seeds (17: M1 found no leak); statements, branches and functions are measured and written down, fixed only where one test away (18).

**Decisions of Phase 11, taken at their defaults** (`docs/superpowers/plans/2026-12-18-phase-11.md`, "Decisions"; each for the owner to confirm or overturn): one phase, not 11a and 11b (1); **what a learned value changes is the margin before a date, so only the recommended start**, never an estimate, block, last call or date (2: for the owner to judge with M3, M4 and M5 below); learning only ever gives more time, never below `obligation.margin_percent` (3); it takes effect at the first tick of the owner's day, from tasks finished before that day (4); the evidence is the median of the newest 12 finished tasks of a group, at least 5, per project, else per kind of activity (5); steps of 25 points from 0 to 200, a rise when the evidence reaches a higher step, a fall only a full step lower (6: M3 did not lower the 200); an observation is a finished task whose every counted minute ran in sessions begun on this version, with the estimate of its first session, and no backfill (7); a task whose session went on by itself and lapsed is no observation (8); a tired day counts like any other (9); the owner is told by one journal line, one brief line that day when asked, one week line and the sentence on the row, with no nudge (10); no page, one switch, the values in words each with Clear (the plan's "Forget"; "forgot" is a word the sentence rules forbid) (11); an adjustment is not offered for undo, Clear is the way back and can itself be undone (12); transition gaps are not learned (13); session length, preferences and routines are not learned (14); the review is an answer when asked, the last 168 hours, never pushed or stored, called "The last seven days" (15); it says what was done and nothing about what was not, no line about switching and no question (16); at most one suggestion by a fixed order, with a button only where an existing act does it (Pause) (17); by voice the review, and nothing about learning but what "why" says (18); "weekly review" said bare answers the review whatever is so titled (19); two more marks, `no_finish` (300 minutes in focus in 14 days, nothing done) and `growing` (4 or more added and at least twice as many as done), read when asked (20); Phase 10's Decision 19 is left as built and pinned: a chore done outside today's few counts toward the day's budget (21); searches and misses of what was remembered are kept in kv across a restart, in status, not in the review (22); nothing of this phase is in any prompt and no model call is added (23); a `say` token reaches the review, a `read` token two counts, no token `/api/learning*` or `/api/briefing` (24); a dated task past its recommended start is owed and keeps its place on a tired day, also when the start came earlier by what was learned (25); a deleted project's row is kept and ignored, so an undo of the delete brings back what was learned, and Clear all clears it (26).

**Measured for Decision 2** (server builder's measurements, `ROADMAP.md` P11; the corpus is a stress corpus built to test the planner, not the owner's days): M3, of 1,039 dated tasks protected at the stated 25%, none become due to start at 50, 100 or 200%; the margin does not fit at all for 40.9%, 51.4% and 61.8% of them, which then get the plan's own first block (or, where the plan misses the date, the first workable moment), never later than the stated margin's start (review H1). M4, scaling one project's estimates by 1.5 (the alternative) would move 3.4% of other tasks' blocks within the day and 7.9% within seven days. M5, with a learned margin in force the learning walk wanted 5 `start` nudges over 90 readings, against 0 with learning off: more than twice as many, reported here as the plan asks, and nothing changed.

**Decisions of Phase 12, taken at their defaults** (`docs/superpowers/plans/2026-12-19-phase-12.md`, "Decisions"; each for the owner to confirm or overturn; 18–24 were the outline's 12b and are replaced by the 12b addendum's D1–D17 below): two halves, 12a the way there remembered with no sensor, 12b signals (1); a place is the event's own location text, folded, matched exactly (2); what is remembered is the first numbers typed at a place; a later different number stays that event's, with one tap to use it for every event there (3); **a remembered way rings as a typed one, "Leave by" at level 2** (4); an unknown place gets no minutes and one link on Today's next commitment (5); a closed list of texts that are not places, "home" among them (6); two events at one place within 60 minutes share no way between them (7); no **Where** on a repeat (8); no location on tasks, projects or chores (9); no routing (10); no coordinates, ever (11); **Navigate** is a link on Today's next commitment on a phone, `geo:0,0?q=…`, never in a notification (12); locations are kept by default, local only, and one switch turns that off and clears every stored location and remembered way (13); Clear cannot be undone, the journal's images go with it (14); no new sentence in 12a (15); no token reaches `/api/places*` or an event row, a `read` token sees a count (16); the end-to-end harness pins the server's clock with its existing test preload and the page's with Playwright's (17); 12b: one current reading per key of six (18), two agreeing awake changes start the day (19), arrival plans again only what began while out (20), the speaker is quiet while nobody is home (21), the owner's word outranks a sensor (22), a reading is deleted a day after it expires (23), default expiries of 6 and 2 hours (24); E1 and E2 fixed by releasing memory, not by splitting (25).

**Measured for Decisions 4 and 5** (server builder's measurements, `ROADMAP.md` P12; the corpus stresses the planner and is not the owner's days): with every event's travel in the plan corpus taken as remembered, 4.5% of recommended starts are later (a fifth of them with now inside a way) and 12.8% of wanted `leave` rows differ in level; in the walk a remembered way rang exactly as the same way typed, 343 readings of 343. The plan's PL6 ("never a later latest start with ways") did not hold as stated: 2.2% of dated tasks read a later latest start with the ways; in its place it is asserted that a remembered way gives exactly the planner input the same number typed gives (PL6a); it was measured and reported, not changed (the planner itself is not edited in this phase; only `planInput` decides which events have busy travel).

**Decisions of Phase 12b, taken at their defaults** (`docs/superpowers/plans/2026-12-20-phase-12b.md`, "Decisions this addendum takes by default"; each for the owner to confirm or overturn): coming home late does nothing by itself; the plan already catches up each time a block ends and "reset my day" stays (D1, item 79); "I'm home" and "I'm heading out" are not sentences Flow knows (D2, item 80); bed, phone (charging or in use, counted once) and computer can start the day, not motion (D3, item 81); two different devices within 20 minutes of each other and of now (D4, item 82); from 90 minutes before the night ends, by the profile, to 6 hours after (D5, item 84); with day shape off a sensor starts nothing (D6, item 85); "good morning", the widget or the shortcut on a day a sensor started replaces its time with the owner's, and an undo of a sensor's start brings the button back and no sensor starts that day again (D7); one quiet line on Today on such a day, with Undo, and no sound or notification (D8); a reading is believed 12 hours, every key, with no refresh automation needed (D9, item 83); a reading is deleted within an hour of being a week past its expiry (it was 24 hours until the review of 12b: a device untouched over a weekend lost its Monday), and Clear removes all at once and empties the write-ahead log (D10); the speaker is quiet while a fresh reading says away, the phone still gets the nudge, with no switch (D11); That's wrong makes a reading unknown until the sensor next changes, with no line in Changes (D12, item 86); the switch for starting the day is on by default and does nothing until a `signals` token and two automations exist (D13); the list is under Settings → Home Assistant, shown only once a reading has arrived (D14); **the last call (D15): the timing change was built, measured and not kept; it stays as it was, and an unconfirmed last call now says it "should keep" the date** (below); the 0.14 ms budget is set by rule, 1.5 times the measured quiet cost (D16: 0.16 ms, under the 0.2 ms ceiling); turning the start switch off stops starts and keeps the readings (D17).

**Measured for D15** (server builder's measurements, `ROADMAP.md` P12b; the corpus stresses the planner and is not the owner's days): over the corpus (`last-call-room.test.js`, 600 cases, 927 runs of an owner who never starts a fixed-date task), 153 of 281 runs in which the plan came to give the date up had no last call due before it did. The plan's change (ask the planner once a task's planned start is within 45 minutes or has passed) brought that to 45 of 281, but made two existing rules of the nudge walk fail (N18, "the plan from now meets the date", in 1 of 407 cases; and the floor "said aloud: start" at 0), so it was not kept: its patch is outside the repository for the owner's decision. The review's guard (ask only while the stored plan's own blocks from now cover what is left) was not applied: in the failing case the plan was not stale, it covered exactly the time left, and N18 failed because `remaining_minutes` rounds a part minute up while the task's block runs and the pass is not on a whole minute; that guard would stop the question for a running block at almost every real pass. **The defect is open: a last call can still come after the planner's own last moment.** A fixed-date task can still be given up by the plan before you hear a last call; in the stress corpus that happened in 153 of 281 give-ups. The first thing you hear is then "A date no longer fits". What changed is words only: an unconfirmed last call says "Starting by about 3:40 PM should keep a fixed date."; a confirmed one keeps "keeps … After that it does not fit".

---

## 14. Assumptions

Recorded so that later sessions can test them instead of rediscovering them.

- One user, one server, one time zone at a time. Not designed for sharing.
- A server restart takes seconds and happens rarely (image updates).
- Ollama may be slow (tens of seconds) or absent; nothing user-facing may depend on it being up.
- Home Assistant is on the same network as Flow or reaches it over the owner's existing remote-access path; Flow is not exposed publicly for the integration.
- Data volume stays small: hundreds of open tasks, tens of projects, thousands of memories, one signal row per sensor change.
- The Home Assistant behaviours relied on in `docs/HOME_ASSISTANT.md` are marked there as verified against documentation or assumed.
- Behaviour of the shared CI workflows (`shreyasajj/ci`) was read from this repository's `ci.yml` only; the workflows themselves were not inspected.
