# Roadmap

Dependency-ordered phases for turning Flow into the system in `docs/PRODUCT_SPEC.md`. Each phase ships on its own, leaves every existing feature working, and is useful without the phases after it.

Scenario numbers (`S-13`) are the thirty acceptance scenarios of spec §35; requirement IDs are in `docs/REQUIREMENTS_TRACEABILITY.md`.

Rules for every phase:

- Test-first; the single required check `report / CI passed` stays green; combined line coverage of the server and the web UI stays at 100% with no ignore comments.
- Schema changes go through migrations (`docs/MIGRATIONS.md`), additive only.
- New UI calls tolerate an older server (the Android app compiles the server's `web/src` and ships separately).
- Before merging, the app's suites (`npm test`, `npx playwright test` in `flow_calendar_app`) are run against the server branch.
- The phase updates `docs/REQUIREMENTS_TRACEABILITY.md`, `docs/API.md` and `README.md`.
- Each phase gets its own implementation plan in `docs/superpowers/plans/` before code is written.

## Overview

| Phase | Name | In one sentence | Depends on |
|---|---|---|---|
| P0 | Foundation documents | Audit, architecture, roadmap, traceability | – |
| P1 | Durable capture inbox | Anything typed or spoken is stored first, sorted into items, and never lost | – |
| P2 | Voice front door | Home Assistant can talk to Flow with a scoped token through one endpoint | P1 |
| P3 | Truthful, stable scheduler | The plan stops changing when read, says why something does not fit, and holds still | P1 (migrations only) |
| P4 | Operating profile and day shape | The plan follows the real day: when I woke, what kind of day it is, focus blocks and breaks | P3 |
| P5 | Freedom and next action | "What now?" and "how long can I keep going?" answered by calculation | P4 |
| P6 | Focus sessions, Reset My Day, undo | Start, extend and recover sessions; rebuild the day; take a change back | P5 |
| P7 | Server-driven notifications and coaching | Flow speaks up at the right moment without the app open | P5 (P6 for session rules) |
| P8 | Projects, goals, open loops, checkpoints | Work has structure, a limit, and a resume note | P1, P3 |
| P9 | Conversational assistant and memory | Ongoing conversations that can change things, and a memory to draw on | P2, P6, P8 |
| P10 | Household upkeep and energy | Rolling chores within a daily budget; plans that respect how I feel | P4, P8 |
| P11 | Learning and weekly review | Estimates and buffers adjust from what really happened | P6 |
| P12 | Real-world awareness | Location, travel time and a few sensors inform the plan | P4, P7 |
| P13 | Advanced intelligence | Semantic retrieval, portfolio advice, better optimisation, each only on evidence | P9, P11 |
| P14 | Hardening | Export, retention, restore drills, accessibility, deployment notes | continuous |

## Deviations from spec §36 and why

| Spec ordering | This roadmap | Reason from the audit |
|---|---|---|
| Phase 1 holds capture, conversation continuity and Home Assistant together | Split into P1 (capture) and P2 (voice front door); conversation continuity moves to P9 | Capture needs only a table, a processor and a migration runner. Home Assistant needs scoped credentials first, because today the only header token is the master password. Continuity needs server-side conversations and tools, which need the things they would operate on |
| Migration strategy is a Phase 0 document | The runner itself ships inside P1 | Nothing can add a table safely until it exists, and it is small |
| Phase 2 is one block of eleven scheduling features | Split into P3, P4, P5, P6 | `GET /api/schedule` rewrites the plan on every read. Stability and honest reporting (P3) must exist before day shape (P4); latest-feasible-start and freedom (P5) are read-outs of that plan; sessions and reset (P6) write to it |
| Second brain and projects (spec Phase 3) before coaching (spec Phase 4) | Coaching (P7) before projects (P8) and memory (P9) | Coaching depends only on the plan and obligations, and the largest daily-overhead gap after capture is that nothing reaches the owner unless an app is open. Memory has the most open design questions and the least effect on the day |
| Memory and projects together | Projects in P8, memory with the assistant in P9 | Projects feed the planner; memory feeds only the assistant |
| Real-world awareness (spec Phase 5) before learning and household (spec Phase 6) | Household (P10) and learning (P11) before awareness (P12) | Household and learning need no new integrations. A per-event travel buffer in P4 covers most of scenario 4 without location data |
| Explainability and undo unplaced in §36 | Explanations in P5, journal and undo in P6 | They need stable plans and a first set of automatic actions to record |
| Hardening last | Backup in P1, authentication in P2, the rest continuous, final pass P14 | Reliability and security items are cheapest when the feature they protect is built |

---

## P0: Foundation documents (this change)

- **Goal:** a shared picture of what exists, what is wanted and in what order.
- **Scope:** `GAP_ANALYSIS.md`, `ARCHITECTURE.md`, `MIGRATIONS.md`, `SCHEDULING.md`, `API.md`, `HOME_ASSISTANT.md`, `ROADMAP.md`, `REQUIREMENTS_TRACEABILITY.md`, the P1 plan.
- **Non-goals:** code.
- **Acceptance:** every spec requirement has a row in the traceability file; the owner has answered or accepted the defaults for the five decisions in `ARCHITECTURE.md` §13.

## P1: Durable capture inbox

- **Goal:** I can say or type several things at once, walk away, and trust they are kept, even with the AI down or the phone offline.
- **Scope:** migration runner with backup; `captures` and `capture_items`; `POST /api/capture` with idempotency and duplicate detection; background interpretation with retry and restart recovery; multi-item extraction (task, event, idea, note, question); tasks created automatically for clear commitments (switchable); Inbox panel in the UI; "Save for later" and automatic fallback in the voice dialog; offline capture queue on the device; `GET /api/status`.
- **Non-goals:** Home Assistant; tokens; editing existing records by voice; conversations; new item kinds (checkpoint, maintenance, preference); recurring events from captures; changes to the planner.
- **Dependencies:** none.
- **Acceptance:** S-13, S-19 (for captures), S-21, S-14 (at the API), S-02 (capture part: one utterance with five items produces five items without a review form), S-06 (extraction part: ideas are stored, not activated), S-25 (capture path: hostile text cannot change or delete anything).
- **Independently usable because:** the existing dialog, share sheet, widget microphone and tile all gain a reliable "save it" path, and the Inbox shows everything said.
- **Plan:** `docs/superpowers/plans/2026-12-09-phase-1.md`.

## P2: Voice front door

- **Goal:** I pull out my phone, invoke Home Assistant, say "Flow, …", and hear a truthful confirmation.
- **Scope:** `api_tokens` with scopes; session tokens replacing the password-as-token; constant-time comparison; buddy secrets no longer listed; `POST /api/say` (capture plus a first table of deterministic intents: today's plan, what is next); token management in Settings; Home Assistant configuration as in `docs/HOME_ASSISTANT.md` §2, to be checked on the owner's instance (outstanding: §2.4); small defect fix: the assistant no longer inserts a project before the user confirms (`server/src/ai.js:83-103`, done).
- **Non-goals:** notifications through Home Assistant (P7); sensors (P12); a custom integration; conversations.
- **Dependencies:** P1.
- **Acceptance:** S-14 (Home Assistant retry with the same key creates one task), S-02 (five obligations captured by voice during a session), spoken replies truthful with Ollama down; a token with scope `say` gets `403` on `/api/settings`.
- **Independently usable because:** voice capture works from any room or the lock screen without opening Flow.
- **Plan:** `docs/superpowers/plans/2026-12-10-phase-2.md`. Verification on the owner's Home Assistant instance is outstanding (`docs/HOME_ASSISTANT.md` §2.4).

## P3: Truthful, stable scheduler

- **Goal:** the plan I look at is the plan; when something cannot fit I am told what is in the way and what my options are.
- **Scope:** `docs/SCHEDULING.md` §3–§7: non-mutating read; `plans`; replan on change and on a server tick that runs without calendar sources; hard and soft deadlines, earliest start, external-commitment flag; issues with reasons and computed options; stable block identity and calendar UIDs; locked blocks; freeze window; keep-if-valid; daylight-saving, grid and minimum-chunk repairs; `done_minutes`; row versions with `409`; `GET /api/revision` and revision polling in the UI; in-process dispatcher; README correction and per-series "stays in its original time zone".
- **Non-goals:** focus blocks, recovery, day profiles (P4); latest feasible start (P5); undo (P6).
- **Dependencies:** P1 for the migration runner only.
- **Acceptance:** S-20, S-29 (reporting and options), S-18, S-23 (availability and affected tasks; travel part in P12), S-15; a replan caused by an unrelated task moves nothing inside the next two hours; reading the schedule twice returns identical block ids.
- **Independently usable because:** every existing screen becomes more trustworthy with no new concepts to learn except "lock" and "must be done by".
- **Plan:** `docs/superpowers/plans/2026-12-10-phase-3.md`. **Status:** built on `feat/stable-scheduler` (server) and `feat/stable-scheduler` (app, end-to-end tests); every suite passes and coverage is 100% of lines. Outstanding owner step: the manual check on a copy of the owner's database (start this version on a copy of the data directory; confirm the backup was written, the blocks keep their times, a second start writes no new plan, and with a two-way CalDAV source each block shows once after the first sync; then mark a deadline as hard, take an option, pin a block and edit one task in two windows). Five decisions for the owner to confirm are listed in `docs/SCHEDULING.md` §7a and the plan.

## P4: Operating profile and day shape

- **Goal:** the plan fits how I actually work: late starts, long sessions, real breaks, protected working hours.
- **Scope:** `profile` with defaults from spec §3 and §13; day profiles and availability windows (existing hours migrated); day start by voice or button; sleep window; discretionary flag for windows inside working hours; focus-block building, recovery blocks, transition gaps by context; utilisation target; per-event and per-task travel buffers; block kinds on the calendar; settings validation. The goal floor moved to P8 (goals exist only there); the `add_window` option moved to P5.
- **Non-goals:** automatic wake detection (P12); learning of durations and gaps (P11); energy (P10); locations (P12).
- **Dependencies:** P3.
- **Acceptance:** S-01, S-22, S-04 (with manually entered buffers); a three-hour free morning yields one session and a break, not six small blocks; a hard deadline relaxes breaks before it is missed and says so.
- **Independently usable because:** the calendar alone shows the benefit.
- **Plan:** `docs/superpowers/plans/2026-12-10-phase-4.md`. **Status:** server Tasks 1–21 and app tasks A1, A2 and A5 built on `feat/day-shape` in both repositories; every suite passes with 100% of lines covered. What was built against `SCHEDULING.md` §8 is in its §8a; the profile is described in `docs/OPERATING_PROFILE.md`. **Open:** app tasks A3 and A4 (Java: the widget's "Start my day" line and a start with Flow closed; no JDK on the development machine, and A4 needs the catch-up plan's native session), A6 (app release) and the device checklist; the manual check on a copy of the owner's database (start this version on a copy of the data directory; the backup `flow-pre-v7-…` exists; every block keeps its id and time, except where the three planner fixes of this phase (054b5b2, ca8dd32, 62f63f6) move it; Settings shows the same hours; the offer appears once; then turn it on, say "good morning", mark tomorrow as a day off, give a meeting travel time, and turn it off again).

## P5: Freedom and next action

- **Goal:** one glance or one question tells me what to do now, how long I may keep going, and why.
- **Scope:** latest feasible start and recommended start per obligation; freedom calculation with confirmed or estimated status; what-if; next-best-action with one recommendation and up to two alternatives; overload detection from the plan; Today dashboard as the first screen; `GET /api/today`, `/obligations`, `/freedom/check`, `/explain`; matching intents on `/api/say`; the `add_window` option on an issue (moved from P3/P4); obligation classes derived from area, deadline kind, commitment and priority (R-11-05, moved from P4).
- **Non-goals:** acting on the answer (sessions, extension, reset are P6); notifications (P7).
- **Dependencies:** P4.
- **Acceptance:** S-30 (explanation lists stored reasons), S-29 (trade-offs offered), S-22 (freedom never includes non-discretionary work hours); "another hour?" answered without writing anything; status is "estimated" while a capture is unprocessed.
- **Independently usable because:** it answers the two questions the owner asks most, by voice and on screen.
- **Plan:** `docs/superpowers/plans/2026-12-11-phase-5.md`. **Status:** server Tasks 1–17 and app tasks A1, A2 and A5 built on `feat/freedom` in both repositories; every suite passes with 100% of lines covered, and the app's end-to-end suite passes against this branch and against the P4 server (`d032015`). What was built against `SCHEDULING.md` §9 is in its §9a. No weighted score (Decision 2): pass 2 keeps its order, the next action is one fixed rule, and explanations name the facts; stated interest moved to P6, delegate and pause to P8. `POST /api/schedule/what-if` and `GET /api/explain?type=issue` are not built (one check covers the first; an issue carries its own reasons). **Open:** app tasks A3 and A4 (Java: the widget as the Today glance and the tile's line, and a glance that stays true with Flow closed; no JDK on the development machine, and A4 needs the catch-up plan's native session), A6 (app release) and the device checklist; the manual check on a copy of the owner's database (start this version on a copy of the data directory; the backup `flow-pre-v8-…` exists; every block keeps its id and time and the start writes no plan row the previous version would not; Flow opens on Today; the next action is something the owner agrees can be done now; each deadline shows a start the owner finds plausible; ask "can I take tonight off" through `/api/say` and with the button and confirm the plan id is unchanged; say "why"; add a thought and see "Estimate" until it is sorted; note `GET /api/status` `plan.duration_ms`).

## P6: Focus sessions, Reset My Day, undo

- **Goal:** I start working and Flow keeps score; when the day falls apart, one command rebuilds it; any automatic change can be taken back.
- **Scope:** stated interest ("I want to work on X", moved from P5: it is an act that starts a session); focus-session lifecycle (start, pause, resume, extend, interrupt, complete, abandon); planned versus actual time in `time_log`, feeding `done_minutes`; extension granted only when feasible, with the reason and the largest feasible alternative otherwise; interruption recovery with restart buffer; Reset My Day; `journal`; undo; autonomy policy table with the three levels.
- **Non-goals:** activity sensing (P12); learning from the time log (P11).
- **Dependencies:** P5.
- **Acceptance:** S-03, S-05 (triggered by voice), S-17; reset never moves a fixed commitment and moves overflow to later days; undo after reset restores the previous inputs.
- **Independently usable because:** the Today screen gains Start, Extend and Reset buttons that work by themselves.
- **Plan:** `docs/superpowers/plans/2026-12-11-phase-6.md`, in two halves (Decision 1: undo first). **6a** is the journal, undo, Reset My Day, taking time off and the autonomy table; **6b** is focus sessions and stated interest. **Status (6a):** server Tasks 1–13 and app tasks A1–A3 built on `feat/undo` in both repositories; every suite passes with 100% of lines covered, and the app's end-to-end suite passes against this branch and against the P5 server (`44540cc`). What was built is in `API.md` §4c, `ARCHITECTURE.md` §7, `SCHEDULING.md` §9 and `MIGRATIONS.md` §6 (`009-journal`). Undo is all or nothing (Decision 2); by voice, "undo that" reaches only what was said in the last 15 minutes (Decision 3); there is no stored table of action classes (Decision 9). `POST /api/schedule/what-if` stays unbuilt: an act answers with what it moved and cost, and can be undone. **Open (6a):** the Java parts of A2 (a launcher shortcut "Reset my day" and `FlowIntentPlugin` accepting `reset-day`; the page and PWA shortcut work), A4 (app release) and the device checklist; the manual check on a copy of the owner's database (start this version on a copy of the data directory; the backup `flow-pre-v9-…` exists; every block has the id and time it had; `journal` is empty; delete a task and undo it; mark one done from the list and undo it; say "I need to call the plumber" and then "undo that"; set a day off for Friday and undo it; reset the day in the afternoon, read what moved, undo it; take tonight off and undo it; open "What Flow does by itself"; note `GET /api/status` `plan.duration_ms` before and after). **Status (6b):** server Tasks 14–25 and app tasks A5, A6 and the page side of A9 built on `feat/focus` in both repositories (the addendum after 6a governs where it differs from the plan). What was built is in `API.md` §4d, `SCHEDULING.md` §9b, `ARCHITECTURE.md` §7.1, `MIGRATIONS.md` §6 (`010-focus-sessions`) and `OPERATING_PROFILE.md` (three keys with no Settings row). On Today: Start, the running session with Done, +30 min and Pause (Stop for now and Discard behind More), a refused extension with its reason and, only when a hard date is the cost, Extend anyway as a separate step; the one switch ("Lets a running session go on") is in "What Flow does by itself". By voice: the focus sentences of `API.md` §3. On the phone (drawn by the page): one session notification and Start on a task's reminder. Not built, by choice: a record of the block a stopped session ran (Stop reuses the block's id; the session row keeps the times); stated interest beyond one session ("rest of today on this project"); `time_log`. **Open (6b):** A7 and A8 (Java; no JDK on the development machine; they need catch-up tasks 3, 4, 8 and 12), A10 (app release) and the 6b device checklist; the manual check on a copy of the owner's database (start this version on a copy of the data directory; the backup `flow-pre-v10-…` exists; every block has the id and time it had; start the recommended task, pause, resume, ask for 30 minutes, finish; the task's minutes equal the minutes run; start something unplanned and read what moved; ask for an hour into an appointment and read the refusal; let a session run to its end with a free afternoon and see it go on, then with something due and see it end; say "I'm done" and "undo that"; reset the day during a session; start and undo within a minute; pause and wait 15 minutes; stop and see the task not under "Now"; delete a task with sessions and undo). Neither the manual check nor anything on a device has been done.

## P7: Server-driven notifications and coaching

- **Goal:** Flow tells me what matters when it matters, with the app closed, and backs off when I am concentrating or have answered.
- **Scope:** `notification_outbox` and dispatcher; channels: in-app, Home Assistant companion (or the owner's choice, `ARCHITECTURE.md` §13), Flow app alarms fed from the server with background refresh; coaching rules for the events in spec §23; escalation levels by obligation kind; focus-aware suppression; quiet hours; acknowledgement across channels; withdrawal on replan; morning and evening briefing.
- **Non-goals:** weekly review (P11); speaker selection by presence (P12).
- **Dependencies:** P5; P6 for session-related rules. In `flow_calendar_app`: reminders read the server's list; a background refresh worker.
- **Acceptance:** S-09, S-10, S-24, S-19 (a restart neither loses nor repeats a due notification); the same notification acknowledged on the phone disappears from the in-app list.
- **Independently usable because:** reminders become correct even if only this phase's "block starts" and "time to switch" rules are enabled.
- **Plan:** `docs/superpowers/plans/2026-12-12-phase-7.md`, in two halves. **7a** is the nudge rule, its record and Flow's own surfaces; **7b** is reaching the owner with Flow closed (Home Assistant, a speaker), voice and the day's brief and review. **Status (7a):** server Tasks 1–14 and app tasks A1 and A2 built on `feat/nudges` in both repositories; the results of every suite are in the commit that adds this line, and the app's end-to-end suite runs against this branch and against the 6b server (`da48ffb`). What was built is in `API.md` §4e, `ARCHITECTURE.md` §7.1 and §8.3, `SCHEDULING.md` §9c, `MIGRATIONS.md` §6 (`011-nudges`), `OPERATING_PROFILE.md` (two keys with no Settings row) and `APP.md` §4. A nudge exists because a fact of the plan is true and is said once; there is no outbox table, no escalation timer and no level 4: the level is the fact's (Decision 13 for the budget, Decision 18 for the last call). Flow's own list is the only channel in 7a; the phone's alarms are set by the page from `GET /api/nudges/pending` and ring only what was known when the page last ran. **The 7a review fixes** (on `feat/nudges`, both repositories; the addendum at the end of the plan): a last call is always level 3 (since the 7b review, E9: level 3 once confirmed, level 2 with "about" before) and is said through a Not now and while its task cannot be worked on; a withdrawn row comes back when its fact does; a said row is cleared whenever it stops being true; the time to leave is said only when it is worth it (a way there or free time before it, gentle after planned work, not after another event); words are made when read; the bell counts only what is waiting to be answered; Let it slip can be undone; a pass that fails is recorded under `GET /api/status` `nudges.last_failure`; the revision moves only when something is said, cleared or answered; each waiting nudge carries the alarm the server predicts, which the phone follows, and the phone resets only the alarms that changed. Not done in the fixes: declined and transparent calendar events are still imported as busy and announced (that needs a column and a migration; cancelled ones are dropped by the import). Departures from the plan, by the web and app tasks: the phone's acknowledging button is titled "OK" (the server's title), not "Got it"; when the waiting list cannot be read from a 7a server the phone keeps the alarms it has rather than setting its own reminders beside them; the lead is handed over to `nudge.lead_minutes` on any load, not only from Settings. **Status (7b):** built on `feat/channels` in both repositories: the early tasks E1–E9 (among them the phone's report of the alarms it holds and `waiting` on `GET /api/revision`), where Flow may reach the owner and a `notify` token that can only answer what was sent (Tasks 15–16), Home Assistant delivery, retries and withdrawal by tag (17), voice answers and quiet (18), the day in brief and in review and "The rest of today is yours." (19), a speaker for the time to leave (20), Settings → "When Flow is closed" and Today's "Today in brief" link (21, `web/src/components/Reach.jsx`), the check script's second and third parts (22, which went in with the speaker commit `2c17e96`, its documents with `f0142db`), and app A4 and A5 (the phone sets no nudge alarm while Home Assistant delivers, and the end-to-end pairs against this server and the 7a one). The 7b review fixes: a nudge whose task or event was removed is never read out or shown; what was read in Home Assistant's documentation is marked documented, not verified; the long-lived token is stored in clear in the database and is in no reply, log line or backup name (`README.md` says what to protect). What was built is in `API.md` §4f, `ARCHITECTURE.md` §8.4, `HOME_ASSISTANT.md` §5, `MIGRATIONS.md` (`012-event-attendance`) and `APP.md` §4. Dropped or changed from the plan: `day_clear` is an answer, never a nudge row (the kind stays reserved); a `notify` token reaches only `POST /api/nudges/answer` and reads nothing (no pending route for tokens); a declined or free event is never announced but still holds its time (D20, not built unless the owner asks). **Not built:** app tasks AJ1–AJ4 (Java: background refresh of the alarms, buttons that answer without opening Flow, a lock-screen version of each notification, the widget's line; no JDK on the development machine, and they need catch-up tasks 3, 4, 12 and 13). **Open (7a):** A3 (app release, the owner's); the 7a device checklist in the plan (unrun: nothing of 7a has been tried on a phone); the manual check on a copy of the owner's database (start this version on a copy of the data directory; the backup `flow-pre-v11-…` exists; every block has the id and time it had; the bell list shows the messages it showed; for ten minutes nothing new appears about what was already true; add a meeting fifteen minutes ahead and see it in the list at its time; answer it; turn "Flow speaks up" off and see nothing more; note `GET /api/status` `plan.duration_ms` and `nudges`). Neither the manual check nor anything on a device or a Home Assistant has been done. **Open (7b), the owner's steps:** run `server/scripts/ha-check.mjs` against the real Home Assistant (`HA_URL`, `HA_TOKEN`, `HA_SERVICE`; it sends real notifications to the phone and says what to look for) and mark each row of `HOME_ASSISTANT.md` §5.6 seen or corrected; the 7b device checklist in the plan (alarms handed over to Home Assistant, a nudge answered in the page gone from the phone within a minute, one left alone gone at its time, a button pressed on the phone answering it in Flow); the database-copy check again on 7b (the backup `flow-pre-v12-…` exists; with the channel off nothing is sent anywhere); A6 (app release). Until the first two are done, nothing about Home Assistant is more than documented.
- **Before relying on Home Assistant (the review of 7b), the owner checks by hand, in this order** (each is assumed, not seen; record the outcome and the Home Assistant and companion app versions against the row of `HOME_ASSISTANT.md` §5.6 named):
  1. **Replace by tag** (row 5): send two notifications with one tag (`ha-check.mjs` steps 3 and 5); the phone shows one, with the second text. If it shows two, a resend after a restart shows twice.
  2. **Clear and timeout** (rows 6 and 9): the clear removes it (step 6); "Flow check 4 of 4" disappears by itself after about 20 seconds (step 8).
  3. **Status codes of the owner's instance and any proxy in front of it** (rows 1–4): a good token 200, a wrong one 401 or 403 (`HA_CHECK_WRONG_TOKEN=1`, once: it may count as a failed login), a service that does not exist 400 or 404, and what an outage gives (stop Home Assistant behind the proxy: a 502 or 504 is `failed` and retried; a 401 from a proxy's own sign-in would be read as the token refused).
  4. **The button pressed on the phone itself, and from the lock screen** (row 7): It arrived after Settings' Send a test makes Settings say the buttons work; then a nudge's OK pressed from the lock screen answers it in Flow.
  5. **Update the app first**: the Flow app on the phone at this version before the switch goes on, so it sets no alarm while Home Assistant delivers (an older app keeps the alarms it set for up to two days beside Home Assistant).
  6. **A ten-minute outage**: with the channel on and a nudge due, stop Home Assistant for ten minutes. As built, nothing is said in Flow's list (that waits for 15 minutes and a failed probe) and the phone's alarms do not come back (the channel stays the channel); after it returns, what still stands arrives once, with its tag, and a gentle nudge said more than 15 minutes before is not sent. Note whether anything arrived twice or not at all.
  7. **Android channel settings** (rows 10 and 10a): "Flow" and "Flow fixed dates" exist in the companion app's notification settings with the sound and importance wanted; change them there if not (Flow cannot after the first use).
  8. **`own_address` per calendar** (D32, M9): on each synced calendar in Settings, the address shown is the owner's own (or "none"); on a shared or partner's feed, give the owner's address, or an accepted event may be read as declined and not announced.
- **CI, the owner's change** (workflow files are not edited here): in `.github/workflows/ci.yml`, job step "Unit and component tests", replace the line `          npm test` with `          PERF_STRICT=1 npm test`, so a performance budget that could not be judged fails CI instead of being skipped. Risk: on a runner more than three times slower than the yardstick a budget is "not judged", which then fails.

## P8: Projects, goals, open loops, checkpoints

- **Goal:** ideas stay ideas until I activate them; I am warned when I take on a fourth project; stopping a project costs one sentence and resuming costs none.
- **Scope:** project fields and statuses; goals; milestones; task dependencies in the planner; WIP limit with impact preview and override; project detectors (stalled, no next action, scope growth, nearly done); checkpoints from voice, resume briefing; capture kinds `project`, `checkpoint`, `progress`, `blocker`; waiting and delegated items with follow-up; open-loops answer; project and goal views; a weekly floor for goals without deadlines in pass 2 (moved from P4); delegate and pause as options on an issue (moved from P5, where projects had no status and tasks no "waiting on").
- **Non-goals:** automatic decomposition beyond a proposed short list (the assistant in P9 refines it); memory.
- **Dependencies:** P1, P3.
- **Acceptance:** S-06 (complete), S-07, S-16; "am I forgetting anything" reports `complete: false` while a capture is unprocessed.
- **Independently usable because:** the project list and the open-loops answer work without the assistant.
- **Plan:** `docs/superpowers/plans/2026-12-16-phase-8.md`, in two halves. **8a** is state and memory: project states, the limit, checkpoints and the resume, with the fixes carried from 7b first (E1–E8). **8b** is open loops, waiting, milestones and the detectors (not started).
- **Status (8a):** built on `feat/projects` in both repositories. The carried fixes: E1 (a last call confirmed at the planner's own last moment, `SCHEDULING.md` §9c), E2 (a meeting marked free or declined no longer holds time, `API.md` §4e.6), E3 (the review's closing question only aloud, §4f.6), E4 (a refused Home Assistant token is not tried again by itself, `HOME_ASSISTANT.md` §5.1), E5 (Home Assistant's address accepted only as it will be used), E6 (two tests that failed once: the causes found, and a web defect fixed, `627948f`), E7 (a reset says what it did, not the time), E8 (the night as the store builds it; rule counts shown to fail). Then server Tasks 1–9 (migration `014`, `MIGRATIONS.md` §6; the states and the limit, checkpoints and the resume, by voice, an idea kept as a project, the evening review's notes line, the walk; `API.md` §4g and §3 point 6e), web Tasks 10–12 (the Projects tab, a project's notes, Today and the session; `API.md` §4g.6), and app A1 (Note on the paused session's notification, "Last time" on the running one) and A2 (end-to-end, and the pair against the 7b server `c240bc7`). Every existing project starts active, so nothing moves or is said on the day of the upgrade.
  - **E1, measured:** last calls said with "about" went from 46% to **22%** with day shape off (target one in five: **not met**) and from 36% to **16%** with it on (met). What remains is a true last moment more than 63 search steps away (overnight) or past the date bound; those calls are still said with "about".
  - **Built differently from the plan:** five project states, three stored fields and no goals table, as the plan decided; `impact.late` of the limit's answer is always empty, because hard dates are planned first (`API.md` §4g.3); a note that cannot be placed is kept as a thought, and said so; "Nothing was noted for ‘X’." without the plan's "yet" (on Phase 7's list of words never used), and counts are plural-aware; E1's budget of eight plans is unchanged (it ran out in no call), and two near dates share it; E5 does not judge an address already stored; the walk's floors are lower than the plan's (more seeds would not fit under 600 MB); the service walk runs 45 seeds, not 60, and peaks at 538 MiB (60 seeds peaked at 602 MiB, over the 600 MB budget). A walk's floors are measured from its seeded run, not derived: they only say the walk reached each kind of step, and the pinned rule counts (`plan-rule-counts.json`) say how often each rule was checked; each mutation names the rule that must catch it. The limit is not asked when an undo brings a paused project back, nor when a project is made by naming it in a task (left for Phase 9); a spoken note with nothing to attach to goes to the model as a thought. On the web, `?do=checkpoint` (the shortcut **Leave a note**) opens Today's note field when a session ended in the last 30 minutes, else the Projects tab, not a note form of its own; the inbox's **Open** opens the project's form. In the app, "Kept for ‘X’." names the task, and the Note listener lives in `src/reminders.js`.
  - **Not built:** AJ5 and AJ6 (Java: a launcher shortcut "Leave a note" and `FlowIntentPlugin` accepting `checkpoint`; the widget's line and Note through the phone's outbox; no JDK on the development machine, `APP.md` §8).
  - **Open (8a), the owner's steps, none done:** A3 (the app release); the 8a device checklist in the plan (nothing of 8a has been tried on a phone); the manual check on a copy of the owner's database (start this version on a copy of the data directory; the backup `flow-pre-v14-…` exists; every block keeps its id and time; Settings → Calendar feeds shows the right address for each calendar before trusting E2; `GET /api/status` `plan.events_not_held`; the Projects tab lists every project as active; nothing new is said); every earlier owner step of P5–P7 above. Nothing of 8a has been checked on a real Home Assistant, a phone or the owner's database.

## P9: Conversational assistant and memory

- **Goal:** I can continue a conversation, refer to "that", change things by voice, and Flow remembers what I told it.
- **Scope:** server-side conversations; assistant turn with the tool registry and approval ids (`ARCHITECTURE.md` §6.3); provider abstraction with tiers and consent per data class; memories with kinds, provenance, confidence, supersession, FTS5 retrieval with thresholds; memory view (edit, disable, delete); assistant replaces the current dialog; removal of `/api/ai/task`.
- **Non-goals:** embeddings (P13); proactive use of memory in coaching beyond retrieval.
- **Dependencies:** P2, P6 (journal, autonomy), P8.
- **Acceptance:** S-25 (complete), S-26, S-30 (conversational form); a conversation started in Home Assistant continues in the app; with an external provider configured and consent off, no memory text leaves the server.
- **Independently usable because:** it upgrades the existing dialog in place.

## P10: Household upkeep and energy

- **Goal:** the home stays in order in twenty to thirty minutes a day without my tracking it.
- **Scope:** maintenance items with preferred and maximum intervals; daily budget; session generation from what is most due; voice "I already did X"; no duplicates; energy categories on tasks, energy and "not ready" declarations, easy-task suggestions; rest and meal windows shown as such.
- **Non-goals:** Home Assistant maintenance sensors (P12).
- **Dependencies:** P4, P8.
- **Acceptance:** S-11; S-10 remains true for chore reminders; "I'm tired" changes the next recommendation.
- **Independently usable because:** it replaces hand-made repeating chore events.

## P11: Learning and weekly review

- **Goal:** estimates stop being wrong in the same direction.
- **Scope:** observations from the time log; robust per-project and per-context overrun ratio (median of at least five observations, outliers excluded, idle and paused time excluded); learned transition gaps; learned values visible, switchable and resettable; explanation and `notify` when a value changes materially; weekly review.
- **Non-goals:** learning preferences from behaviour that conflicts with stated preferences (never automatic).
- **Dependencies:** P6.
- **Acceptance:** S-08; one extreme overrun does not change the estimate; resetting restores defaults.
- **Independently usable because:** it only adjusts numbers that already exist.

## P12: Real-world awareness

- **Goal:** the plan knows where I am and how long it takes to get somewhere, and uses sensors only as far as they are fresh.
- **Scope:** `POST /api/signals` with expiry; locations and a manual travel table; travel blocks computed from the previous activity's location; geofence events through Home Assistant; automatic day start from two agreeing signals; location declarations by voice; errand grouping by location; activity log with confidence and manual correction; optional routing adapter with fallback to the manual table; optional ActivityWatch adapter (only if still wanted).
- **Non-goals:** any monitoring of an employer device; keystrokes, screenshots, content.
- **Dependencies:** P4, P7.
- **Acceptance:** S-04 (complete), S-05 (automatic), S-12, S-23 (travel part), S-27, S-28.
- **Independently usable because:** the manual travel table works with no sensor at all.

## P13: Advanced intelligence (each item needs its trigger)

- **Scope and triggers:** embeddings and hybrid retrieval (logged retrieval misses); links between ideas and projects suggested from memory; goal-oriented recommendations and long-horizon capacity; local-search improver for the planner (`docs/SCHEDULING.md` §10).
- **Dependencies:** P9, P11.
- **Acceptance:** each item ships with the measurement that justified it and a test on recorded inputs.

## P14: Hardening (continuous, with a final pass)

- **Scope:** export; retention jobs; daily backups and a restore drill in CI (start a server on a backup file); optional encryption of stored secrets; accessibility review of new views; performance benchmark at 200 tasks; deployment and operating-profile documentation; a behavioural run-through of all thirty scenarios on the owner's instance.
- **Acceptance:** all thirty scenarios have an automated test and a recorded manual check.

---

## Fixes that can ship at any time

Small, independent, and worth doing whenever a phase touches the file:

| Fix | Where |
|---|---|
| README corrections listed in `GAP_ANALYSIS.md` §3 | `README.md` |
| Assistant inserts a project before confirmation | `server/src/ai.js:83-103` (done in P2: drafts propose `new_project`, created with the task) |
| Timeout on model calls | `server/src/ai.js:64-90` (P1 adds it for captures) |
| `DELETE /api/tasks/:id` answers 200 for an unknown id | `server/src/index.js:187-190` |
| Calendar times drawn in the device's zone when it differs from the plan's (noted in P7; a nudge's times are written by the server on the plan's clock, and the phone's alarm is an instant, so nudges are not affected) | `web/src/utils.js` (`fmtWhen` and the calendar views) |
