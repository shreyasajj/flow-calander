# Gap analysis: Flow today versus the product specification

Audit date: 2026-12-09. Audited code: `flow_calendar_server` at `49361ca` (branch `docs/flow-os-foundation`, same tree as `origin/master`) and `flow_calendar_app` at `c300fe3`.

Baseline test run on that code (this audit, Node 24, macOS): server unit 73 passed, server component 168 passed, web UI suite passed. Integration, Android and app suites were not re-run.

How to read this document:

- **Exists** means the code does it today; a file reference follows.
- **Partial** means something related exists but does not meet the spec's wording.
- **Missing** means nothing in either repo does it.
- Paths are relative to `flow_calendar_server` unless prefixed `app:` (`flow_calendar_app`).
- Section numbers are those of `docs/PRODUCT_SPEC.md`. Requirement IDs (`R-05-03`) are defined in `docs/REQUIREMENTS_TRACEABILITY.md`; this file is the narrative, that file is the complete list.
- The phase column (`P1`…`P14`) refers to `docs/ROADMAP.md`.

---

## 1. Summary table

| Spec § | Topic | Exists | Partial | Missing | Phase |
|---|---|---|---|---|---|
| 2 | Existing capabilities to preserve | Nearly all of the list | "Sprints" are only a project label; "two-way" CalDAV pushes task blocks only | – | all |
| 3 | Editable operating profile | Work and personal hours per weekday | – | Profile for focus, recovery, WIP limit, coaching, autonomy | P4 |
| 4 | Modular design, event-driven updates | A modular set of 12 small files | Replan-on-write is a form of event handling | Dispatcher, server clock tick independent of calendar sources, validated contracts | P1, P3 |
| 5 | Universal capture | Voice and text into one task or one event draft | Follow-up questions capped at three | Durable inbox, multi-item, idempotency, ideas vs commitments, explicit vs inferred | P1 |
| 6 | Conversational assistant | Multi-turn dialog held by the client; plan questions answered | Reference to events by `E1…` refs | Server-side conversations, tools, task edits, provider abstraction | P2, P9 |
| 7 | Memory | – | – | Everything | P9, P13 (P13: semantic retrieval parked with what reopens it, `ROADMAP.md` P13 "Parked, and what reopens each") |
| 8 | Goals, projects, portfolio | Projects with name and colour | – | Hierarchy, status, milestones, WIP limit, coaching | P8 |
| 9 | Deterministic scheduling | Greedy deterministic planner; LLM never writes the calendar | Deadlines produce a warning flag; priority ordering | Hard vs soft, infeasibility reasons, stability, deadline kinds, scoring | P3, P4 (P13: false infeasibility and churn read on the corpus and held as ceilings; advanced optimisation parked with what reopens it, `ROADMAP.md` P13 "Parked, and what reopens each") |
| 10 | Dynamic waking day | – | – | Everything | P4, P12 |
| 11 | Obligation guardian | Work tasks only in work hours | – | Day profiles, latest feasible start | P4, P5 |
| 12 | Freedom Mode | – | "When am I free" answered by the model from a text dump | Everything deterministic | P5, P6 |
| 13 | Focus sessions | Minimum chunk size per task | – | Sessions, lifecycle, recovery, protection | P4, P6 |
| 14 | Context switching | – | – | Everything | P4, P11 (P11: transitions not learned, Decision 13) |
| 15 | Checkpoints | – | – | Everything | P8 |
| 16 | Activity awareness | P12b: five current readings from Home Assistant (home or away, bed, phone charging, phone in use, computer in use), believed 12 hours; the day started when two devices agree; the speaker quiet while away; **What Flow knows right now** with **That's wrong** and **Clear** | No history, activity log, classification, ActivityWatch, motion or rooms (challenged, `ARCHITECTURE.md` §12 items 72–73, 79–86) | Nothing seen on a real Home Assistant | P12b built |
| 17 | Location and travel | P4: travel typed by hand. P12a: an event's location stored; a way there remembered per place from the owner's first numbers, in the plan as typed travel; **Add the way there**; **Navigate** on Today on a phone; Ways there with Clear and a switch | No routing, coordinates, saved places, kinds, opening hours, errand grouping by place, travel from the previous location, location on tasks (challenged, `ARCHITECTURE.md` §12 items 65–71) | – | P12a built; 12b (signals) built |
| 18 | Energy | P10: low or not for the owner's day, said or tapped; light work first in the next action; a break as time off | Six categories and meal windows not built (challenged) | Activity requirement learned from use; sensors (P12) | P10 |
| 19 | Household maintenance | P10: items with every / at most days, a daily budget, today's few derived, said done by rule, a starter list | Location (P12); no log, no seasons, no reminders (challenged) | – | P10 |
| 20 | Open loops | At-risk badge on tasks | – | Tracker, "am I forgetting anything" | P8 |
| 21 | Capacity and overload | `unscheduledMinutes` per task | – | Utilisation target, overload detection, trade-offs | P3, P4, P5 |
| 22 | Learning | `completed_at` is stored | – | Everything | P11 (built: the margin before a date only, §22 below) |
| 23 | Coaching | – | – | Everything | P7 |
| 24 | Notifications | In-app list; Android local reminders with actions | Reminders are rebuilt when the app refreshes | Server-generated notifications, channels, dedupe, invalidation | P7 |
| 25 | Home Assistant | REST API usable with a header token | Spoken text field on assistant replies | Scoped tokens, single voice endpoint, idempotency, docs | P2 |
| 26 | Next best action | – | – | Everything | P5 |
| 27 | Reset My Day | Full replan from "now" on every write | – | Reset with completed work, recovery, undo | P6 |
| 28 | Reviews | "What's my plan today?" quick ask | – | Morning, evening, weekly | P7, P11 (P11: the last seven days, when asked) |
| 29 | UX | Calendar, task list, settings, offline read view | Mobile layout | Today dashboard, inbox, memory, project views, block kinds | P1, P5, P8, P14 (built: every dialog a named dialog that keeps Tab and closes with Escape; every control named in words; landmarks and jump links in Settings; statuses and alerts; a focus ring and readable accent text, `ROADMAP.md` P14; TalkBack, large fonts and the native surfaces are the owner's and Java's; folds in Settings parked, row 19) |
| 30 | Autonomy boundaries | Every AI result goes through a review form | – | Policy, audit, tiers | P1 (capture), P6, P9 |
| 31 | Data model | 12 tables | Add-column upgrades | Versioned migrations, most entities | P1 onward |
| 32 | Reliability, privacy, security | OIDC, rate limits, hashed sessions, offline read snapshot | Password login | Backups, idempotency, scoped credentials, export, retention | P1, P2, P14 (built: a checked copy every day, seven kept, and `restore.mjs`; `GET /api/export` and Settings → Your data; what is kept in one table, no setting; writes from other websites refused; every token POST safe to repeat, `ROADMAP.md` P14; parked: encryption of secrets, keys on other POSTs, loading an export, rows 14, 15 and 17) |
| 33 | Explainability and undo | Health flags per task | – | Audit trail, explanations, undo | P5, P6 |
| 34 | Performance and operations | Planner is fast and LLM-free | – | Observability, bounded queues | P1, P14 (built: log lines name an error by its kind only; `GET /api/status` `database`; one model call at a time for captures, five waiting; a judged benchmark script, `ROADMAP.md` P14; a failed request is a log line, not a counter; the benchmark's soon pass on 200 tasks not built) |
| 35 | Tests and scenarios | Three server suites, UI suite, 100% combined line gate | 3 of 30 scenarios are partly true today (18, 20, 22) | 27 scenarios | per phase |

---

## 2. Section by section

### §2 Existing architecture (verify, preserve)

Every capability the spec lists was found in code. Details and file references are in the inventory that this audit started from; the items below are the ones where the label promises more than the code delivers.

| Listed capability | Reality | Reference |
|---|---|---|
| Dynamic replanning | Full rebuild from "now" on every write, on every `GET /api/schedule`, and after each 15-minute calendar sync when at least one source exists | `server/src/scheduler.js:6-23`, `server/src/index.js:104-107,557`, `server/src/sync.js:162-178` |
| Task priorities and deadlines | Deadline orders tasks and raises a flag; it does not constrain placement | `server/src/plan.js:60-71,120-125` |
| Task chunking | The minimum chunk rule leaks: a 90-minute task with a 60-minute minimum becomes 60 + 30 | `server/src/plan.js:105-117` |
| Projects and sprints | A project is a name and a colour | `server/src/db.js:14-19` |
| Ollama conversational AI | One structured-output call per turn; five outcomes; no tools | `server/src/ai.js:144-170,243-326` |
| CalDAV synchronisation | Import of events; push of task blocks only | `server/src/sync.js:64-151` |
| Native Android notifications | Local alarms computed in the WebView at refresh time, 48 h ahead | `app:src/reminders.js` |
| Offline schedule viewing | Read-only snapshot in `localStorage`; no offline writes | `web/src/App.jsx:53-61,191-230` |

### §3 Operating profile

- Exists: `settings.app` JSON with `workHours` and `personalHours` per weekday, `horizonDays`, time zone (`server/src/db.js:125-161`).
- Missing: focus and recovery durations, WIP limit, utilisation target, coaching intensity, quiet periods, autonomy policy, discretionary-time rules inside working hours, day profiles.
- Constraint from the code: one window per weekday per category, and a window whose end is not after its start yields nothing, so days that run past midnight cannot be expressed (`server/src/plan.js:43-58`).

*Status after P4:* an editable operating profile (`profile`, `GET`/`PUT /api/profile`, Settings → Day shape) holds focus, recovery, small-task, utilisation, sleep, rollover and transition values with their source; day types with work, personal and discretionary windows, a weekday map and per-date overrides; hours past midnight (`overnight`). WIP limit, coaching intensity, quiet periods and the autonomy policy remain (P7, P8, P6). See `docs/OPERATING_PROFILE.md`.

### §4 System design

- Exists: a modular monolith in practice. `plan.js` and `recurrence.js` are pure; `scheduler.js` and `series.js` wrap them with the database.
- Partial: "event-driven" today means each write handler calls `rebuildSchedule()` synchronously.
- Missing: a clock-driven tick that runs when no calendar source exists (the only timer is the sync loop, and it replans only `if (sources.length > 0)`, `server/src/sync.js:166`); validated request contracts (validation is hand-written per route and absent on `PUT /api/settings`, `server/src/index.js:535-555`).
- Structural obstacle: `db.js` opens the database at import time and `index.js` runs the server at import time. Anything that imports `db.js` cannot be unit-tested without a real data directory. `oidc.js` shows the pattern to follow instead: it receives `db` as an argument and is unit-tested with `new Database(':memory:')` (`server/test/unit/oidc.test.js:6`).

### §5 Capture

- Exists: text or speech → `POST /api/ai/assist` → one draft → review form (`server/src/ai.js:243-326`, `web/src/components/Voice.jsx:160-184`). Share-sheet text, the widget mic, the quick-settings tile and launcher shortcuts all open that dialog.
- Missing:
  - Nothing is stored before the model is called. If Ollama is down the route answers 502 and the text exists only in the dialog's text box (`server/src/index.js:394-406`).
  - One action per turn; a brain dump with five items yields one draft.
  - No idempotency key and no duplicate detection anywhere in the API.
  - No notion of idea versus commitment; everything becomes a task or an event.
  - No record of which fields the user stated and which the model guessed.
  - No link from a created task back to the words that produced it.
- Defect: when the model names an unknown project, the server inserts the project while building the draft, before the user confirms anything (`server/src/ai.js:111-116`).

### §6 Conversational assistant

- Exists: multi-turn conversation whose history is held by the client and re-sent in full each turn (max 20 messages of 4,000 characters); plan questions answered from a prompt containing up to 60 events and 60 blocks (`server/src/ai.js:183-198`).
- Partial: references ("move my dentist appointment") resolve only to events, through short refs `E1…` that the server maps back to rows (`server/src/ai.js:183-188,292`). This ref technique is sound and is reused in the target design.
- Missing: conversation ids and server-side history, so a conversation cannot continue on another device; any way to change or complete a task, delete anything, or change settings by voice; tools; provider abstraction (Ollama `/api/chat` is called directly, `server/src/ai.js:64-90`); model tiers; a timeout on the model call.
- Good property to keep: the assistant never claims success, because it never writes. Every result is a draft.

### §7 Memory

Nothing exists. SQLite FTS5 is available in the bundled SQLite (verified: `better-sqlite3` 13.2, SQLite 3.54.1, an FTS5 table was created and queried in this audit), so full-text retrieval needs no new dependency.

### §8 Goals and projects

- Exists: `projects(id, name, color, created_at)`; tasks have `project_id`; `category` (`work|personal`) is the only life-area concept.
- Missing: goals, milestones, statuses, definition of done, dependencies, WIP limit, coaching detectors, decomposition.

### §9 Scheduling engine

Exists (`server/src/plan.js`, 128 lines, pure, deterministic apart from generated ids):

1. Round "now" up to 15 minutes; horizon = now + `horizonDays`.
2. Busy list = all timed events (local, series occurrences, imported).
3. Two pools of free slots: work hours and personal hours minus busy time.
4. Sort tasks: in-progress, then `asap`, then earliest deadline, then priority, then age.
5. Place each task as early as possible in its pool, never overlapping earlier placements.
6. Report per task `unscheduledMinutes`, `missesDeadline`, `atRisk`.

Gaps against §9:

| Requirement | State |
|---|---|
| Hard and soft constraints differentiated | Missing. Everything is either a busy interval or a sort key |
| Report infeasibility with reasons | Partial. A flag and a number, no reason, no list of competing work |
| Deadline kinds | Missing. One nullable `deadline_ts` |
| Earliest start, prerequisites, user-locked blocks | Missing |
| Stability | Missing. Every replan deletes all rows and issues new ids (`server/src/scheduler.js:15-19`); CalDAV UIDs embed the start time, so a shift is a delete plus a put (`server/src/sync.js:107`) |
| Explainable scoring | Missing |
| Near-term detail versus long-term flexibility | Missing |
| Goals without deadlines get time | Missing. No-deadline tasks sort last and starve |
| Deterministic tie-breaking | Exists (`created_at`) |
| Performance | Adequate; cost is tasks × slots × placements because placements are re-merged per slot (`server/src/plan.js:109`). Not measured at scale |

*Status after P3:* hard and soft deadlines, earliest start, user-locked blocks, stability (freeze window, keep-if-valid, ids and calendar UIDs that survive a move), infeasibility reported with reasons and checked options, and a measured performance budget are built (`docs/SCHEDULING.md` §7a). Prerequisites, scoring, and goals without deadlines remain (P5, P8). The four defects below are fixed and each has a test.

Defects that matter for the spec (all fixed in P3):

- `GET /api/schedule` rewrites `schedule_blocks` (`server/src/index.js:557`). Every client polls it every five minutes. Any feature that attaches meaning to a block id (reminders, focus sessions, pins) is impossible until this stops.
- No progress: a task's full `duration_minutes` is replanned until it is marked done.
- Daylight saving: day windows are local midnight plus a fixed millisecond offset (`server/src/plan.js:50-52`), so on a clock-change day the window is an hour off. Inferred from the code; the tests run in UTC and cannot see it.
- Only the first block start is on the 15-minute grid.

### §10 Waking day, §11 Obligation guardian

- Exists: work tasks are confined to work hours and personal tasks to personal hours (`server/src/plan.js:103`). A consequence worth keeping: finishing work early does **not** release working hours to personal tasks, which is what scenario 22 asks for.
- Missing: day start signal, day profiles, commute, sleep window, latest feasible start, any continuous re-evaluation while no client is connected.

*Status after P4:* day start by button, voice ("I'm awake") and, once A3 is built, the widget; day types with a commute; a sleep window; a day that ends at the rollover (04:00). A late start replans the rest of the day (scenario 1). Continuous re-evaluation exists since P3 (the server tick). Latest feasible start remains (P5); sensor-based wake detection (P12).

*Status after P12b (§10):* the day is started by itself when two different devices of bed, phone and computer say the owner is up within 20 minutes, inside the waking hours (90 minutes before the night ends to 6 hours after), with day shape on (`API.md` §4m.3, `SCHEDULING.md` §9g). It is the owner's own start made by someone else: the same rebuild and the same undo; the owner's own start replaces it; a phone alone, a replay, a reading before the waking hours or a 3 PM pair start nothing. Today says it in one quiet line with **Undo**. Simulated (eight worlds, six weeks): 94 of 96 two-device mornings started by themselves, a median 14 minutes from the true waking. Not seen on a real Home Assistant or phone.

*Status after P5:* every open task with a date has a latest feasible start and a recommended start (with a safety margin), worked out on read from the plan's own input so they follow time with no client (`GET /api/obligations`, `server/src/obligations.js`); classes (commitment, responsibility, rest, household, professional, personal project, optional) are derived, never stored. An obligation past its recommended start leads the next action. Escalation (P7) and prerequisites (P8) remain.

### §12 Freedom Mode, §26 Next action, §27 Reset My Day

Missing. The only related behaviour is the model answering "when am I free tomorrow?" from a text rendering of the plan (`server/src/ai.js:215`), which is not a calculation and cannot be trusted for "can I safely continue".

*Status after P5:* "what now", "am I free and until when", "could I take this time off" and "why" are calculations (`GET /api/today`, `/api/freedom/check`, `/api/explain`; `freedom.js`, `next-action.js`, `today.js`), answered on the Today screen (the first screen) and by voice through `/api/say`, with no model. Fixed work hours are never free (scenario 22); every answer says `estimated` while something is unknown; a check writes nothing. Acting on an answer (sessions, extension, Reset My Day) is P6.

### §13 Focus, §14 Context switching, §15 Checkpoints, §18 Energy

Missing. Blocks are packed back to back with each other and with events; there is no buffer, no session entity and no context category.

*Status after P4:* with day shape on, blocks form sessions of a preferred length with a break after each, gaps between kinds of activity follow a transition table (context categories of §14 on tasks), small tasks wait for what is left, and a hard deadline may shorten breaks and says so. The focus-session lifecycle (start, extend, interrupt) is P6; checkpoints P8; energy P10.

*Status after P10 (§18):* energy is low or not, for the owner's day, said ("I'm tired", "I didn't sleep well") or tapped (**Something easier** under a task recommended on Today), and over by itself at the rollover (`energy-store.js`). Low changes the next action only: light work first, a planned block of undated, unowed work gives way to a light task and stays one tap away, anything owed keeps its place; no block moves (`SCHEDULING.md` §9d). "I want something easy" names light tasks; "I need a break" and "I'm not ready to start yet" are time off for the break length. Not built, each recorded against its requirement (`ARCHITECTURE.md` §12 items 49–52, 54): six energy categories (light or not is derived), energy in placement, a "high" state, meal windows. Activity sensors are P12.

*Status after P11 (§14):* transition gaps are not learned (Phase 11 Decision 13): the seeded table and its two profile defaults stay the owner's numbers (`ARCHITECTURE.md` §12 item 58). Session length is not learned either (Decision 14).

### §16 Activity, §17 Location and travel

Missing. No location field exists on any table.

*Status after P4:* travel minutes before and after an event or a task, typed in by hand, are kept free (scenario 4 with manual buffers). Locations and estimated travel time remain (P12).

*Status after P12a (§17):* an event knows where it is (the calendar's location text, or **Where** on a one-off event made in Flow) and Flow remembers, per place, the first travel the owner gives an event there; every other event ahead at that place then has the same way, in the plan exactly as typed travel (`API.md` §4l, `SCHEDULING.md` §9f). A later different number on one event stays that event's, with one tap to use it for the place. A place with no number gets no invented minutes, only **Add the way there** on Today's next commitment. **Navigate** is a link on Today on a phone. Settings → Ways there lists, changes and clears; one switch stops storing locations and clears them for real. Not built, each with its reason in `ARCHITECTURE.md` §12 items 65–71, 77: saved places with coordinates and kinds, a travel matrix, a routing service, defaults per kind, opening hours, errand grouping by place, a location on tasks, chores or repeats, geofencing, Navigate on a notification.

*Status after P12a (§16):* nothing.

*Status after P12b (§16):* one table of current readings (`signals`, migration `021`), one row per key of five, pushed by Home Assistant with a `signals` token that reaches only `POST /api/signals`; believed 12 hours after it was last heard, deleted a day after that; **That's wrong** makes one unknown until it changes; **Clear** removes all. Two things read it: the day start from two devices, and a quiet speaker while a fresh reading says away (the phone still rings). Not built, each with its reason in `ARCHITECTURE.md` §12 items 79–86: an arrival replan, "I'm home" and "I'm heading out", `motion.home`, an expiry per key, a classification or log of activity, a journal line for That's wrong. Nothing of it was seen on a real Home Assistant.

### §19 Household maintenance

Missing as a model. A flexible repeating event ("clean kitchen, daily, flexible") is the nearest existing tool (`server/src/recurrence.js:101-133`), but it has no notion of "done early", last completion or urgency.

*Status after P10:* a rolling model built (`upkeep.js`, `upkeep-store.js`, `API.md` §4j): an item is a name, every N days, at most M days, minutes, a note and Pause, with its last date; what is due and today's few (the most due that fit the daily budget, 25 minutes by default) are derived when read and shown on Today, in the morning brief and when asked; "I cleaned the kitchen" and "the dishes are done" are recorded by rule on every path, dated when said; a tick removes a chore and never brings another in (S-11). Ten starter items are offered while none exists. Not built, each recorded against its requirement (`ARCHITECTURE.md` §12 items 45–48, 53): a log (one date per item), a block or calendar row for a session, time reserved in the plan (Decision 3, standing by default: M3's 18% was a time-of-day artefact of the walk's reading, and the plan corpus read at each day's start, 83% short, is built to stress the planner, not to look like an owner's day), reminders, seasons (Pause instead), supplies (one note). Location is P12.

### §20 Open loops, §21 Capacity

- Exists: at-risk count badge in the navigation (`web/src/App.jsx:238-241`).
- Missing: everything else, including a utilisation target (the planner fills all available time).

*Status after P4:* with day shape on, a share of each day's personal time (65% by default) is planned and the rest left free; a soft deadline may pass the target and says so. Overload detection and trade-offs remain (P5).

*Status after P5:* overload is detected from the plan (work left against free time to the horizon, per area, and the deadline issues) and said in one sentence on Today; working longer on one day is offered as a checked option (`add_window`, extra hours of one date). Delegating and pausing (P8) and the project count (P8) remain.

### §22 Learning

Missing. There is no record of actual time spent, so there is nothing to learn from yet. This is why focus sessions (P6) must precede learning (P11).

*Status after P11:* one thing is learned: the margin before a date, per project and per kind of activity, from finished tasks timed in focus sessions begun on this version (the median of the newest 12, at least 5; steps of 25 points, 0 to 200; worked out once a day at the first tick of the owner's day; never below the owner's own margin). It moves the recommended start, and so the next action and the `start` reminder, never a block, estimate, last call or date (`SCHEDULING.md` §9e, `API.md` §4k). It is said on the deadline's row, by "why", in the brief on the day it changes and in the last seven days; it is seen and cleared under Settings → Changes → What Flow does by itself, one switch and **Clear**, which can be taken back. Not built, each recorded against its requirement (`ARCHITECTURE.md` §12 items 55–64): an observations table (derived when read), rescaled estimates and block sizes (Decision 2's alternative; M4 measured what it would move), the 3× band, learned transitions and session length, preference suggestions, a learning view or editable number, a notification of a change, backfill from sessions before `019`.

### §23 Coaching, §24 Notifications

- Exists: `notifications` table and in-app list (`server/src/index.js:369-379`); the only writers are the five buddy-flow `notify()` calls (`server/src/index.js:480-526`). Android local notifications with "Mark done" and "Snooze 10 min" (`app:src/reminders.js`).
- Missing: any server-generated reminder or coaching event; delivery when the app is closed; escalation; deduplication across devices; invalidation when a block moves (the app cancels and rebuilds, but only when it is open); acknowledgement state.
- Platform fact: no push channel is configured (`google-services.json` is absent, `app:android/app/build.gradle:109-114`).

### §25 Home Assistant

- Exists: every route accepts `x-auth-token`. Assistant replies already carry `spoken`.
- Missing: scoped credentials (the only header token for a non-OIDC server is the master password), a single natural-language endpoint, idempotency, a response envelope, documentation.

### §28 Reviews, §29 UX

- Exists: calendar (1, 3 or 7 days by width), task list, settings, alerts, offline banner, PWA, Android widget.
- Missing: Today dashboard, inbox, memory view, project and goal views, visual distinction between block kinds (there is only one kind of generated block).

*Status after P5:* the Today screen is the first screen on a server that has it (current activity, next action with why, free or not and until when, next commitment, open time, deadlines and the check behind folds); blocks that may still move are drawn lighter. Inbox (P1) and block kinds (P4) exist; memory (P9), project and goal views (P8) and reviews (P11) remain.

*Status after P11 (§28):* the weekly review is built as **The last seven days**: an answer when asked (from the brief on Today, `/?do=week`, or "how did my week go" by voice), never pushed or stored, over the 168 hours ending at the reading. It says, each only when there is something to say, tasks done, time in focus, dates met, projects finished, things done at home and what Flow learned, with at most one suggestion (a date no longer fits, a project to pause, finish or give time); it counts nothing not done and holds no score, streak, target, percentage or comparison (`API.md` §4k.6). Not built: the evening review (P7's brief stands), goals in the review (none exist), switching counts and the review's three questions (`ARCHITECTURE.md` §12 item 62).

### §30 Autonomy, §33 Explainability and undo

- Exists: a strict "review everything" stance, which is the opposite end from the spec's "high autonomy".
- Missing: policy, audit trail, undo, the distinction between user, assistant and scheduler actions.

*Status after P5:* "why was this recommended" and "why is this block here" are answered from stored and current facts (`GET /api/explain`, "Why here" on a block, "why" by voice); nothing is shown as a percentage or a score. An explanation of an issue is its `because` (no `type=issue`). The audit trail, undo and the autonomy policy remain (P6).

### §31 Data model

- Exists: 12 tables (`projects`, `tasks`, `events`, `event_series`, `series_exceptions`, `schedule_blocks`, `settings`, `calendar_sources`, `pushed_blocks`, `buddies`, `notifications`, `oidc_sessions`).
- Upgrade mechanism: `CREATE TABLE IF NOT EXISTS` plus an `ensureColumn()` helper (`server/src/db.js:13-120`); one table is created by `SessionStore`'s constructor (`server/src/oidc.js:62`). No version is recorded (`PRAGMA user_version` is 0). Nothing can be renamed, retyped or backfilled, and nothing takes a backup first.
- Referential integrity: foreign keys are enforced, but `events.series_id`, `events.source_id` and `series_exceptions.series_id` are plain text columns without constraints.

### §32 Reliability, privacy, security

| Area | State | Reference |
|---|---|---|
| Authentication modes | Open, password, OIDC (PKCE, state, nonce, hashed sessions) | `server/src/index.js:18-98`, `server/src/oidc.js` |
| Password login | **The token returned is the password itself**, stored by clients in `localStorage`, compared with `===` | `server/src/index.js:81,89` |
| Default | No environment variables set means an unauthenticated API | `server/src/index.js:20` |
| Secrets at rest | CalDAV passwords and buddy secrets in clear text; buddy secrets also returned by `GET /api/buddies` | `server/src/db.js:51-68`, `server/src/index.js:445-447` |
| Input validation | Absent on `PUT /api/settings` (arbitrary keys persisted) | `server/src/index.js:535-555` |
| Backups, export, retention | Missing | – |
| Idempotency, retries | Missing | – |
| Restart recovery | Sessions survive; nothing else needs recovery today because nothing is asynchronous | `server/src/oidc.js:58-82` |
| Prompt injection | Imported event titles are placed in the prompt verbatim (`server/src/ai.js:172-180,206`). Impact today is limited to a wrong draft, because the model cannot write | – |
| Multi-device conflicts | Last write wins, silently | `server/src/index.js:172-186` |

### §34 Operations

Missing: metrics, queue bounds (there are no queues), health beyond `GET /api/health`. The AI call has no timeout.

### §35 Tests

Exists and must be preserved: test-first development; unit, component (real server process, fake dependencies) and integration suites; one required check `report / CI passed`; **100% combined line coverage** across the server and the web UI (`.github/workflows/ci.yml`, `gates: combined=100`); no coverage-ignore comments; unhappy paths in unit and component tests only.

---

## 3. README claims that the code does not match

| Claim (README.md) | Reality | Matters because |
|---|---|---|
| ~~Fixed-time repeats "keep their real moment" after a time-zone change~~ | ~~Fixed series are regenerated at the same local time, like flexible ones; only one-off events keep their instant~~ | Resolved in P3: the README now says every repeat follows the local clock, and a fixed repeat marked "Stays in its original time zone" keeps its moment (`server/test/component/time-zone.test.js` `S-18: …`) |
| "Signed out after an update: expected, sessions are in memory" | Sessions are in SQLite and survive restarts | Documentation only |
| "Two-way sync" | Task blocks are pushed; Flow events are not; remote events are read-only | Sets expectations for §17 and §24 |
| ~~"Never smaller than the min block size"~~ | ~~The last chunk can be smaller~~ | Resolved in P3: a real minimum block (`server/test/unit/plan.test.js` `a 90-minute task with a 60-minute minimum is never left a 30-minute tail`, property `no block is shorter than the minimum unless it is the whole task`) |
| "In-app alerts for … scheduling outcomes" | Only buddy proposals create notifications | §24 starts from almost nothing |
| "Hands-free planning" | Each turn needs a tap on the microphone | Home Assistant becomes the hands-free path |
| API section says the UI uses `/api/ai/task` | The UI calls only `/api/ai/assist`; `/api/ai/task` is still served | Candidate for removal in P9 |
| "React 18"; `DATA_DIR` default `/data` | React 19; `./data` outside Docker | Documentation only |

---

## 4. Findings that most shape the design

1. **Nothing is durable until a form is submitted.** A thought spoken while the model is down, or abandoned at the review form, is gone. The spec's first promise ("never silently lose a captured thought") therefore needs storage before interpretation, which is the first phase.
2. **Reading the schedule rewrites it.** Block ids are meaningless and the plan has no history. Pins, focus sessions, reminders, undo and explanations all need stable blocks, so the scheduler must be made truthful and stable (P3) before anything is built on top of it.
3. **There is no server-side clock.** Without a calendar source the server does nothing between requests. Coaching, capture retries and reminder delivery all need one tick loop that runs regardless of clients.
4. **There is no migration mechanism and no backup.** The roadmap adds roughly thirty tables. A versioned, backed-up migration runner is the one piece of foundation that every phase needs, so it ships with P1.
5. **The greedy planner is closer to correct than it looks.** Tasks are splittable, so earliest-deadline-first placement is the textbook-optimal policy for meeting deadlines on one timeline. What is missing is the classification of inputs (hard or soft), honest reporting, and stability, not a different class of algorithm.
6. **The only off-device notification path is alarms scheduled by an open app.** "Must not need the app open" cannot be met inside the current app without adding a push service. Home Assistant's companion app already has one. This is an owner decision (`ARCHITECTURE.md` §13).
7. **The password is the token and the default is open.** Before Home Assistant holds a credential, Flow needs scoped tokens; before memory holds sensitive notes, the password scheme should issue real session tokens.
8. **The app ships separately from the server but compiles the server's UI source.** Any new call the shared UI makes must tolerate an older server, or a newer app will break against an older server.
9. **New modules must not import `db.js` directly.** The 100% line gate plus test-first development is practical only if new logic takes `db` as a parameter and can run against an in-memory database.
