# Requirements traceability

Maps every requirement in `docs/PRODUCT_SPEC.md` to what exists, what is planned, where it is tested and how it is accepted.

## How to keep this file current

Every implementation session must do the following before its pull request is opened.

1. **Find the rows.** Each phase plan lists the requirement and scenario IDs it covers. Update exactly those rows.
2. **Update four cells.** *Existing implementation* (add `file:line` references), *Test coverage* (move planned tests to existing, naming the test file), *Status*, and *Proposed change* (delete what is done, keep what remains).
3. **Status values.** `Implemented` (meets the requirement as worded, with tests), `Partial` (some of it works; the row says what remains), `Missing`, `Deferred` (deliberately later; the row says what would trigger it), `Challenged` (the spec's approach is replaced by another; the row names it and `ARCHITECTURE.md` §12 explains why). A row about code becomes `Implemented` only when its tests exist and pass in CI; rows about documents or process are `Implemented` when the document or practice exists.
4. **Never delete or renumber a row.** IDs are stable. If the spec gains a requirement, append the next free number in that section.
5. **If a phase drops or changes a requirement,** set `Challenged` or `Deferred` with the reason in the row; do not leave it `Missing`.
6. **If the spec file changes,** re-run the coverage check at the end of this file and add rows for new text.
7. **Phase moved?** Change the Phase cell here and the phase's scope in `ROADMAP.md` in the same commit.

## Legend

- **ID:** `R-<section>-<n>` for requirements, `S-<n>` for the acceptance scenarios of §35.
- **Phase:** `P0`…`P14` from `docs/ROADMAP.md`. Several phases means the requirement is delivered in parts; the first is where it becomes usable.
- **Tests:** `E:` existing, `P:` planned. `U` server unit, `C` server component, `I` server integration, `W` web UI, `A` app repo.
- **Deps:** other rows or phases that must exist first.
- Paths are relative to `flow_calendar_server`; `app:` means `flow_calendar_app`.

---

## §1 Mission and vision

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-01-01 | One system acting as assistant, scheduler, second brain, project manager, coach, memory, focus guardian, knowledge manager, household coordinator, decision support | Scheduler, calendar, single-item AI drafting | Delivered across P1–P12; each role maps to a module in `ARCHITECTURE.md` §3 | – | P1–P12 | P: per phase | Every role has at least one `Implemented` row in its section | Partial |
| R-01-02 | Structured Spontaneity: freedom to choose while consequences are managed | None | Freedom calculation, what-if, sessions, reset | R-12-* | P5, P6 | P: U, C | S-03, S-17 pass | Missing |
| R-01-03 | Optimise for sustainable balance, not utilisation or completion counts | Planner fills all free time | Utilisation target, recovery blocks, no productivity scores in UI | R-21-02 | P4 | P: U | A free day is planned to at most the target share | Missing |
| R-01-04 | Speak a thought, trust it is kept, return to work | Durable capture with a spoken confirmation (P1); `POST /api/say` stores every sentence before anything else (`server/src/say.js:17-41`, route `server/src/routes/capture.js:108`); Home Assistant configuration and scripted check (`docs/HOME_ASSISTANT.md` §2.1, `server/scripts/ha-check.mjs`) | Home Assistant entry not yet verified on a real Home Assistant instance (owner step, `docs/HOME_ASSISTANT.md` §2.4) | – | P1, P2 | E: C `say.test.js` (`a thought spoken through /say becomes a task, as through /capture`), C `ha-check.test.js` (`the Home Assistant check passes against this server`), I `voice.test.js` | S-02, S-13 pass | Partial |

## §2 Existing repositories and architecture

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-02-01 | Review both repositories before architectural decisions | `docs/GAP_ANALYSIS.md` | – | – | P0 | – | Document exists with file references | Implemented |
| R-02-02 | Preserve the 27 listed existing capabilities | All present (see `GAP_ANALYSIS.md` §2) | Every phase keeps existing suites green; no route removed before `API.md` §7 says so | – | all | E: `server/test/**`, `web/test/**`, `app:test/**` | Existing suites pass unchanged except where a plan names the test it changes | Implemented |
| R-02-03 | Verify capabilities against source, not the description | `GAP_ANALYSIS.md` §2–§3 | – | – | P0 | – | Discrepancies listed | Implemented |
| R-02-04 | No unnecessary rewrite; incremental, reusable modules, backward-compatible migrations | Versioned migration runner `server/src/migrate.js:30-65`; baseline and captures migrations `server/src/migrations/001-baseline.js`, `002-captures.js`; new modules (`tasks.js`, `llm.js`, `extract.js`, `capture.js`, `routes/capture.js`) sit beside the existing files | – | – | P1 | E: U `migrate.test.js`, C `startup.test.js` (`a database from before migrations is adopted with its data`) | An existing database starts under the runner with data intact | Implemented |
| R-02-05 | Backend is the single source of truth for app, PWA, Home Assistant, future clients | True for app and PWA (`web/src/api.js`); Home Assistant calls the same `/api/say` and `/api/capture` services as the UI (`server/src/say.js`, `server/src/capture.js`) | Home Assistant side not yet verified on a real Home Assistant instance (owner step, `docs/HOME_ASSISTANT.md` §2.4) | R-25-03 | P2 | E: C `say.test.js` (`a thought spoken through /say becomes a task, as through /capture`), C `ha-check.test.js` | No scheduling logic outside the server | Partial |

## §3 The primary user

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-03-01 | Preferences live in an editable operating profile, not in code | `settings.app` holds hours only (`server/src/db.js:125-161`) | `profile` table, `GET/PUT /api/profile`, Settings section | – | P4 | P: U, C, W | Changing a profile value changes the next plan | Missing |
| R-03-02 | Working-style facts (interest-driven, variable wake time, 2–3 h bursts, 45 min recovery, dislikes switching, underestimates, many ideas, voice-first) are represented | None | Profile defaults for focus 150/60/180, recovery 45, transitions; underestimation via learning; ideas via inbox | R-03-01 | P4, P8, P11 | P: U | Defaults match spec values and are editable | Missing |
| R-03-03 | Respect actual working hours, availability, meetings, commute, employment obligations | Work hours and events block time (`server/src/plan.js:94-97`) | Day profiles, availability windows, travel buffers | R-11-02 | P4 | E: U `plan.test.js`; P: U | Work tasks never leave work windows; meetings never overlapped | Partial |
| R-03-04 | Finishing work early does not free fixed hours for personal projects | True by construction: personal tasks use only personal hours (`server/src/plan.js:103`) | Keep; make explicit with the `discretionary` window flag and a test | – | P4 | P: U fixture `s22` | S-22 | Partial |
| R-03-05 | Configure permitted discretionary time, legitimate breaks, flexible arrangements | None | `availability_windows.discretionary`, break windows in day profile | R-03-01 | P4 | P: U, W | A discretionary window inside work hours accepts personal tasks; others do not | Missing |
| R-03-06 | Household: small daily sessions, managed automatically | None | See §19 rows | – | P10 | P: U, C | S-11 | Missing |
| R-03-07 | Remove background guilt: I can see obligations are protected | At-risk badge only | Freedom view lists protected obligations | R-12-01 | P5 | P: U, W | Today shows each obligation with its recommended start | Missing |
| R-03-08 | Active coaching throughout the day | None | See §23 rows | – | P7 | P: U, C | S-09 | Missing |
| R-03-09 | Reminders grow more assertive when important things are ignored | None | Escalation levels by obligation kind | R-23-07 | P7 | P: U | S-09, S-10 | Missing |
| R-03-10 | Warn when taking on too many projects | None | WIP limit | R-08-12 | P8 | P: C, W | S-07 | Missing |
| R-03-11 | High autonomy: most decisions without constant approval | Opposite: every AI result is reviewed | Capture auto-creates clear tasks (setting); autonomy policy | Owner decision 1 | P1, P6 | P: U, C | A clear commitment becomes a task with no form | Missing |
| R-03-12 | Let a productive session continue unless there is a real conflict or hard constraint | None | Session overrun rule; extension check | R-13-07 | P6 | P: U | S-03 | Missing |

## §4 System design

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-04-01 | Eighteen logical components with clear responsibilities | Twelve source files, some pure | Seven modules and two shared pieces covering all eighteen (`ARCHITECTURE.md` §3) | – | P1–P12 | – | Each engine appears in the module table | Challenged |
| R-04-02 | Modular monolith; no microservices or agent swarm | One process | Keep | – | all | – | Docker compose still defines one service | Implemented |
| R-04-03 | Shared typed or validated contracts | Hand-written checks per route | In-repo validator for requests and model output; no TypeScript | – | P1 onward | P: U `validate` | Invalid bodies get `400` with `fields` | Challenged |
| R-04-04 | Event-driven updates when tasks, activities, locations, deadlines, projects, preferences or commitments change | Synchronous replan in each write handler | Dispatcher, state tables as queues, tick loop, revision counter (`ARCHITECTURE.md` §5) | – | P1 (capture loop), P3 | P: U, C | A change with no client connected still updates the plan within one tick | Challenged |
| R-04-05 | All components operate on consistent state | Single SQLite connection; some multi-statement writes are not in a transaction (`server/src/index.js:129-132`) | Service functions wrap related writes in transactions | – | P1 onward | P: U | A failing step leaves no partial rows | Partial |

## §5 Universal capture

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-05-01 | Speak without deciding the type of input | `POST /api/capture` (`server/src/routes/capture.js:90-102`); extraction assigns a kind per item (`server/src/extract.js:113-129`); **Save for later** in the voice dialog (`web/src/components/Voice.jsx:164-180`) | – | – | P1 | E: U `extract.test.js`, C `capture.test.js` (`a brain dump becomes several items in one request`), I `ai.test.js` (`a spoken list is split by a real model`), W `Voice.test.jsx` | Mixed input yields items of several kinds | Implemented |
| R-05-02 | Several independent items in one input | Up to 12 items per capture (`server/src/extract.js:5`, `:113-129`) | – | – | P1 | E: U `extract.test.js` (`the spec's example becomes separate items`, `a list longer than twelve is cut to twelve`), C `capture.test.js` (`a brain dump becomes several items in one request`), I `ai.test.js` | The spec's five-part example yields at least four items | Implemented |
| R-05-03 | Capture categories handled first: actionable tasks, fixed and flexible appointments, reminders, shopping items, ideas, brainstorms, research topics, future possibilities, notes, questions, requests for advice | Kinds `task`, `event`, `idea`, `note`, `question` (`server/src/extract.js:4`); the prompt maps reminders and things to buy to tasks and advice requests to questions (`server/src/extract.js:48`) | Table-driven test mapping every listed category (reminders, shopping, brainstorms, research topics, future possibilities, questions, advice) to its kind. The mapping is made by the model following the prompt, so the test can only check the prompt wording and the normalisation | – | P1 | E: U `extract.test.js` (prompt and kinds; the spec's example); P: U table-driven category test | Each listed category maps to a kind in a table-driven test | Partial |
| R-05-04 | Categories needing portfolio: commitments, projects, milestones, long-term goals, progress updates, problems and blockers | None | Kinds `project`, `goal`, `progress`, `blocker`; commitment flag on tasks | R-08-* | P3 (commitment), P8 | P: U, C | S-06 | Missing |
| R-05-05 | Categories needing later modules: recurring responsibilities, household updates, preferences, decisions, requests to change existing information | Repeating events through the assistant dialog only | Kinds `maintenance_update` (P10), `preference`, `decision`, `change` (P9); until then stored as `note` with the original text | R-19-*, R-07-* | P9, P10 | P: U | Until its phase, such input is kept as a note and never dropped | Missing |
| R-05-06 | Persist the original input before AI processing | The `captures` row is committed before the model is called (`server/src/routes/capture.js:97-100`, `server/src/capture.js:57-103`) | – | – | P1 | E: C `capture.test.js` (`the text is stored before the model answers`) | Row exists while the fake model hangs | Implemented |
| R-05-07 | Model unavailable: save to a durable inbox and process later | Pending captures are retried with backoff by a background loop and after a restart (`server/src/routes/capture.js:75-88`, `server/src/capture.js:145-166`); `201` with a truthful `spoken` while the model is down | – | R-05-06 | P1 | E: U `capture-store.test.js`, `capture-process.test.js`, C `capture.test.js` (`with the model down the capture is kept and sorted when it returns`, `a slow model is abandoned and retried`) | S-13 | Implemented |
| R-05-08 | Never silently lose a captured thought | Server stores before interpreting; the voice dialog keeps the request in the inbox when the AI or the server is out of reach, including an expired sign-in (`401`) and a proxy error (`502`, `503`, `504`) (`web/src/capture.js:28-30`, `web/src/components/Voice.jsx:170-192`, `:218-229`); **Save for later** stays usable while the AI is thinking, so a hung AI does not hold the words (`web/src/components/Voice.jsx:180-192`); device queue sent after the next successful load, including after signing in again (`web/src/capture.js:77-134`, `web/src/App.jsx:146-151`). Text over 8,000 characters is refused at once instead of being kept; a capture the server refuses when the queue is sent is moved to **Not sent** in the Inbox, shown in full to copy or discard (`web/src/capture.js:65-72`, `:112-134`, `web/src/components/Inbox.jsx:74-89`). A full device queue or failed device storage is reported, not hidden | Text typed in the dialog is still discarded on **Cancel** (a deliberate choice by the user); a server older than the inbox shows the AI error as before | – | P1 | E: C `capture.test.js` (S-13), W `Voice.test.jsx` (`when the AI is down the request is saved to the inbox instead of being lost`, `offline, an AI request is kept on the device instead of failing`, `a sign-in that expired while saving keeps the words on the device`, `a proxy error from the AI and the inbox keeps the request on the device`, `"Save for later" works while the AI is still thinking, and its late answer is ignored`), W `capture.test.js` (`a capture the server refuses while the queue is sent is kept to copy or discard`, `text over 8,000 characters is refused at once, not kept on the device`), W `App.test.jsx` (`captures waiting on the device are sent after the next refresh`, `words the server refused are listed in the inbox to copy or discard`) | S-13; offline capture is sent after reconnect | Partial |
| R-05-09 | Duplicate detection and idempotency for retries | Idempotency key (header or body) with a unique index, a repeat only with the same text: other text with a used key is stored as a new capture, never dropped; a blank key or `None`/`null`/`undefined` is no key (`server/src/capture.js` `parseCaptureRequest`, `createCapture`); the 120 s same-text-same-source rule; the device queue reuses the key of the failed attempt (`web/src/capture.js:44-61`) | – | – | P1, P2 | E: U `capture-store.test.js` (`the same key with other text is a new capture, stored without the key`, `a blank or meaningless key is no key`), U `say.test.js` (`a key reused with other words never drops them`), C `capture.test.js` (`a repeated request with the same key creates nothing new`, `other words sent with a key already used are a new capture, never dropped`, `a blank or meaningless key is treated as no key`, `saying the same thing twice in a row is one capture`), C `say.test.js` (`a key reused with other words never loses them`, `a key rendered empty or as "None" is no key`), W `capture.test.js` (`the queued copy has the key that was tried…`) | S-14 | Implemented |
| R-05-10 | Keep original text and its relationship to generated tasks, projects, memories | Original text kept in `captures.text`; each item links to the task or event it became (`capture_items.entity_type`, `entity_id`; `server/src/capture.js:178-234`, `:272-307`), shown in the Inbox with whether the record still exists (`web/src/components/Inbox.jsx:17-21`) | Lookup from a task back to its capture (no API yet; only via `capture_items.entity_id`); `capture_id` on projects (P8) and memories (P9) | – | P1, P8, P9 | E: U `capture-store.test.js` (`an item's link reports whether its task still exists`), C `capture.test.js`, W `Inbox.test.jsx` (`a deleted task is reported as such`) | A created task can be traced to its capture and back | Partial |
| R-05-11 | Optional audio retention, user-controlled | Audio is forwarded to Whisper and discarded (`server/src/ai.js:330-346`) | Not built; transcript only. Revisit when something needs audio | – | – | – | Documented as a non-feature | Challenged |
| R-05-12 | Extract title, description, deadline, estimated duration, priority, life area, project relationship, commitment strength | Per item: title, detail, priority, duration, deadline, category, project (matched, never created), and `commitment` (`server/src/extract.js:12-38`, `:82-106`); a tentative task becomes an idea (`:123`) | – | – | P1 | E: U `extract.test.js` (`task fields get the usual defaults and say which were guessed`, `a project is matched by name and never created`) | Fields present on a task item | Implemented |
| R-05-13 | Extract intended outcome, goal relationship, dependencies, location, equipment, energy, context category, flexibility, recurrence, confidence | Recurrence for events in the dialog | Added with the module that consumes each: context, flexibility P4; outcome, goal, dependencies P8; recurrence P9; energy P10; location, equipment P12. Confidence is expressed as the `inferred` list and `commitment`, not a number | per field | P4–P12 | P: U | Each field appears when its phase ships | Missing |
| R-05-14 | Distinguish stated values from inferred ones | `fields.inferred` per item from the model's `stated` list (`server/src/extract.js:72-80`); the Inbox shows *guessed: …* for inferred fields that have a value (`web/src/components/Inbox.jsx:12-15`, `:30`) | – | – | P1 | E: U `extract.test.js` (`stated fields are not marked as guessed`), W `Inbox.test.jsx` (`guessed fields are pointed out`) | Inferred fields are marked in the Inbox | Implemented |
| R-05-15 | Editable defaults when consequences are low | Same defaults applied per item (`server/src/extract.js:82-95`); created tasks are edited in the usual task form; `POST /api/capture-items/:id/apply` accepts overrides | – | – | P1 | E: C `ai-assist.test.js`, U `extract.test.js` (`task fields get the usual defaults and say which were guessed`), U `capture-process.test.js` (`overrides change the task that is created`) | Missing duration becomes 30 minutes and is marked inferred | Implemented |
| R-05-16 | Ask only when uncertainty materially affects the outcome | Capture never asks: `follow_up` is always `null` (`server/src/capture.js:246-269`); the assistant dialog still asks at most three questions (`server/src/ai.js:118`) | – | – | P1 | E: U `capture-process.test.js` (`every envelope field is present`) | Capture response has `follow_up: null` | Implemented |
| R-05-17 | Non-urgent ambiguity: save now, resolve later at a good moment | Unclear items wait as open items in the Inbox; an event without a time is stored with empty times and reviewed in the event form (`server/src/extract.js:96-106`, `web/src/App.jsx:430-441`) | Surfacing open items at a good moment (P7) | R-23-02 | P1, P7 | E: U `extract.test.js` (`an event without a time keeps empty times`), W `App.test.jsx` (`an event item without a time opens the form at the usual default`); P: P7 tests | An event without a time is an open item, not an error | Partial |
| R-05-18 | Do not treat every idea as a commitment | Tentative wording yields `idea` (`server/src/extract.js:123`); only `task` items become tasks (`server/src/capture.js:216-221`) | – | – | P1 | E: U `extract.test.js`, C `capture.test.js` (S-21) | S-21 | Implemented |

## §6 Conversational assistant

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-06-01 | Ongoing conversations with references ("move that to tomorrow", "another hour", "add that to the server project", "what was I working on yesterday", "same thing next week", "I changed my mind", "continue where we left off") | Multi-turn, client-held, events only (`web/src/components/Voice.jsx:160-184`) | Server conversations, turn refs, tools; "another hour" also as a deterministic intent | P6, P8 | P6, P9 | P: C | Each example sentence has a test | Partial |
| R-06-02 | Conversation identifiers and history across devices | None | `conversations`, `conversation_turns` | – | P9 | P: C | A conversation started with one token continues with another | Missing |
| R-06-03 | Switch between voice and text without losing context | Same dialog accepts both | Channel recorded per turn | R-06-02 | P9 | E: W `Voice.test.jsx`; P: C | Voice turn then text turn share history | Partial |
| R-06-04 | Questions about schedule, projects, memories, progress, obligations, decisions, preferences | Schedule questions answered without a model: "what's my plan today", "what's next" (`server/src/intents.js:40`, `:134`); other questions through the assistant (`server/src/ai.js`) | Obligations (P5), projects and progress (P8), memories and decisions (P9) | – | P2, P5, P8, P9 | E: U `intents.test.js` (`each listed phrasing is recognised`, `the spoken plan names exactly what the results list`), C `say.test.js` (`"what's my plan today" is answered from the calendar without asking the model`) | One test per topic | Partial |
| R-06-05 | Reason about my situation before responding | Single call with a fixed context | Context built per intent; strong tier when configured | R-06-12 | P9 | P: C | Context contains only what the intent needs | Missing |
| R-06-06 | Structured tools for reading and changing state; no whole-database prompt | Bounded context (60 events, 60 blocks); no tools | Tool registry | – | P9 | P: U, C | A change request results in a validated tool call | Partial |
| R-06-07 | Validated structured outputs and explicit tool execution | JSON schema passed to Ollama; light coercion | Validator on every model output; executor separate from model | – | P1, P9 | P: U | Malformed output is rejected, not coerced into a write | Partial |
| R-06-08 | Never claim something was saved unless the backend confirms | `spoken` is composed from the rows committed for the capture, leaving out dismissed items (`server/src/capture.js:280-309`, `server/src/extract.js:156-172`); a failed write rolls back and leaves the capture pending, and the reply then says only that the words are saved; the web client checks the server's text rule before saying anything was kept on the device (`web/src/capture.js:65-72`) | – | – | P1 | E: U `capture-process.test.js` (`nothing is written when applying items throws`, `the reply says the AI is unavailable only when the model is the problem`, `dismissed items are not counted as kept in the inbox`), U `extract.test.js` (`the summary counts only what was written`), W `capture.test.js` (`text over 8,000 characters is refused at once, not kept on the device`) | With the write forced to fail, `spoken` does not say "added" | Implemented |
| R-06-09 | Do not confuse suggestions with executed actions | Drafts are clearly drafts | `results[].action`; journal `kind` | – | P1, P6 | P: U | A recommendation never appears with `action: created` | Partial |
| R-06-10 | Interchangeable providers; keep Ollama and local operation | `chatJson` seam with a timeout (`server/src/llm.js:9`), used by the assistant (`server/src/ai.js:65-68`) and capture (`server/src/routes/capture.js:48-57`) | Second adapter in P9 | – | P1, P9 | E: U `llm.test.js`; C `ai.test.js`, `ai-assist.test.js` unchanged and passing | Existing Ollama tests pass through the seam | Partial |
| R-06-11 | No expensive cloud model required | Local only | Keep | – | all | E: I `ai.test.js` | Works with a small local model | Implemented |
| R-06-12 | Smaller models for extraction, stronger for planning when configured | One model | Tiers `fast` and `strong` | R-06-10 | P9 | P: U | Extraction calls the fast tier | Missing |

## §7 Memory

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-07-01 | Persistent, searchable, editable memory | None | `memories` with FTS5 | – | P9 | P: U, C | Create, find, edit | Missing |
| R-07-02 | Remember interests, working preferences, ambitions, current projects, previous conversations, ideas, commitments, decisions and reasons, project progress, recurring challenges, routines, places, preferred environments, learned scheduling preferences, attempted solutions, unresolved questions | None | Memory kinds for facts, preferences, decisions, summaries, observations. Stored elsewhere and linked, not duplicated: projects and progress (P8), ideas (P1 inbox), commitments (tasks), places (P12), learned preferences (P11), unresolved questions (P8 open loops) | P8, P11, P12 | P9 | P: U | Each list item has a home named in a table-driven test | Missing |
| R-07-03 | Distinguish stated facts, preferences, temporary states, inferred patterns, conversation summaries, project memories, decisions, observations, activity records, unconfirmed assumptions | None | `memories.kind` and `source`, `confidence`, `valid_until` | – | P9 | P: U | Kind is required and validated | Missing |
| R-07-04 | Provenance, timestamps, confidence, modification history, relationships | None | `capture_id`, `conversation_id`, `updated_at`, `supersedes_id`, `memory_links` | – | P9 | P: U | Editing keeps the previous version reachable | Missing |
| R-07-05 | New information does not silently overwrite history | None | Supersede, never update in place | – | P9 | P: U | Old version still listed as historical | Missing |
| R-07-06 | Handle conflicting memories | None | A newer stated memory supersedes; an inferred one never overrides a stated one; conflicts are shown | – | P9 | P: U | Conflict test | Missing |
| R-07-07 | Preferences update over time | None | Profile `source` and memory supersession | R-03-01 | P4, P9 | P: U | – | Missing |
| R-07-08 | View, edit, disable, delete memories | None | Memory view; delete requires approval | – | P9 | P: W, C | S-26 | Missing |
| R-07-09 | Retrieval by meaning, not only keywords | None | FTS5 with stemming, recency and link boosts first; embeddings on evidence | – | P9, P13 | P: U | Query with a synonym in the stem set finds the memory; misses are logged | Challenged |
| R-07-10 | Evaluate FTS, local embeddings and hybrid before adding infrastructure | FTS5 verified available in the bundled SQLite | Decision recorded in `ARCHITECTURE.md` §12 item 6; retrieval-miss log decides P13 | – | P0, P9 | – | Decision documented | Partial |
| R-07-11 | Retrieve the most relevant context for the conversation or decision | None | Retrieval step in the context builder | R-07-01 | P9 | P: U | Top results relate to the turn | Missing |
| R-07-12 | Connect a new idea to earlier conversations and projects | None | On capture, search memories and projects; suggest a link | R-07-01, P8 | P9, P13 | P: C | Spec example reproduced with seeded data | Missing |
| R-07-13 | Relevance thresholds and limits | None | Score floor and a cap of 8 memories per turn | – | P9 | P: U | Nothing below the floor is included | Missing |
| R-07-14 | Avoid irrelevant or obsolete memories | None | Status, `valid_until`, superseded rows excluded | – | P9 | P: U | S-26 | Missing |
| R-07-15 | Configurable retention | None | Retention per kind in profile; daily job | – | P14 | P: U | Expired temporary states are archived | Missing |
| R-07-16 | Active, historical, archived are distinct | None | `memories.status` | – | P9 | P: U | – | Missing |
| R-07-17 | Sensitive: never sent to external providers without consent | No external providers | Consent flag per data class; default off | R-06-10 | P9 | P: C | With consent off the external fake receives no memory text | Missing |

## §8 Goals, projects, portfolio

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-08-01 | Hierarchy life area → goal → project → milestone → task → subtask | `category` on tasks; `projects` | Goals, milestones as entities; life area as enumeration; subtask as checklist line | – | P8 | P: U, C | A task resolves to its goal | Challenged |
| R-08-02 | Relationships across projects | None | Dependencies may cross projects; memory links | – | P8, P9 | P: U | – | Missing |
| R-08-03 | Goals have outcome, motivation, importance, target date, success criteria, projects, progress indicators, review frequency, status | None | `goals` | – | P8 | P: C | Fields round-trip | Missing |
| R-08-04 | Goals without deadlines still get scheduling consideration | No-deadline tasks sort last (`server/src/plan.js:66`) | Weekly floor per active goal in pass 2 | P4 planner | P8 | P: U | A goal task is planned in a week full of soft-deadline work | Missing |
| R-08-05 | Deadline work must not crowd out long-term goals indefinitely | None | Same floor; weekly review flags starved goals | R-08-04 | P8, P11 | P: U | – | Missing |
| R-08-06 | Projects have description, motivation, definition of done, scope, milestones, dependencies, remaining effort, priority, resources, blockers, last activity, progress notes, related ideas, completion criteria, status | Name and colour | Extend `projects`; remaining effort computed from open tasks; blockers and notes from checkpoints | – | P8 | P: C, W | Fields round-trip | Missing |
| R-08-07 | Statuses idea, incubating, proposed, active, blocked, paused, completed, archived, abandoned | None | `projects.status`; existing rows become `active` | – | P8 | P: U migration | Existing projects are active after upgrade | Missing |
| R-08-08 | No completion percentage from task counts; use milestones | No percentage shown | Progress = milestones done of total | – | P8 | P: W | No task-count percentage anywhere | Missing |
| R-08-09 | Propose an executable plan for a substantial project | None | Extraction proposes milestones and next actions as open items | P1 | P8, P9 | P: C | S-06 | Missing |
| R-08-10 | Concrete next actions; identify prerequisites and dependencies | None | `task_dependencies`; "no next action" detector | – | P8 | P: U | Dependent task never planned before its prerequisite | Missing |
| R-08-11 | No hundreds of speculative tasks; progressive planning | None | Proposal capped at 7 near-term tasks; later work stays as milestones | – | P8 | P: U | Cap enforced | Missing |
| R-08-12 | Configurable active-project limit, default 3 | None | Profile value; enforced on activation | R-03-01 | P8 | P: C | S-07 | Missing |
| R-08-13 | Capture ideas without activating them | None | Ideas in Inbox (P1); project status `idea` (P8) | – | P1, P8 | P: C | S-21 | Missing |
| R-08-14 | On activation show what is delayed; recommend finish, pause or replace | None | What-if with the project's tasks added | P3 what-if | P8 | P: C | Response lists delayed tasks | Missing |
| R-08-15 | Deliberate overrides | None | `override: true`, journalled | – | P8 | P: C | Override succeeds and is recorded | Missing |
| R-08-16 | Detect: attention without finishing, scope growth, no next action, long blocked, close to done, irrelevant | None | Six detectors over tasks, time log and checkpoints | P6 | P8 | P: U | One test per detector | Missing |
| R-08-17 | Encourage finishing milestones before activating new projects | None | Coaching rule and wording at activation | P7 | P8 | P: U | – | Missing |
| R-08-18 | Minimum viable completion | None | `definition_of_done` prompt; "good enough" completion marks remaining tasks optional | – | P8 | P: W | – | Missing |

## §9 Scheduling engine

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-09-01 | Extend the existing engine; no LLM-written calendar | Deterministic planner (`server/src/plan.js`) | Keep | – | all | E: U `plan.test.js` | No model call in any planner path | Implemented |
| R-09-02 | AI provides structured inputs; engine enforces feasibility | Drafts go through validation and the planner | Same for captures and tools | – | P1, P9 | P: C | Model-supplied times never bypass the planner for tasks | Partial |
| R-09-03 | Hard constraints, first set: fixed appointments, confirmed external commitments, user-locked blocks, incompatible simultaneous activities, non-negotiable deadlines | Events block time; no overlaps | `deadline_kind`, `commitment`, `locked` | – | P3 | E: U; P: U | Fixture per constraint | Partial |
| R-09-04 | Hard constraints, day set: professional availability, commute and travel, sleep opportunity | Work hours | Availability windows, travel buffers, sleep window | P3 | P4 | P: U | Nothing planned in the sleep window or a travel buffer | Partial |
| R-09-05 | Hard constraints, later set: task prerequisites, location restrictions | None | Dependencies (P8); location and opening hours (P12) | – | P8, P12 | P: U | – | Missing |
| R-09-06 | When a hard constraint cannot be met, report it; never silently move or ignore | `atRisk` flag only | `issues` with `because` and `options` (`SCHEDULING.md` §5) | – | P3 | P: U, C | S-20, S-29 | Partial |
| R-09-07 | Soft constraints: focus duration, recovery, interest, working location, energy, continuity, transitions, flexible deadlines, stability, routines, discretionary targets | Min chunk only | Stability and soft deadlines P3; focus, recovery, transitions, targets P4; interest and continuity P5; energy and routines P10; location P12 | – | P3–P12 | P: U | Each soft rule has a fixture and a place in the relaxation ladder | Missing |
| R-09-08 | Balance the eleven objectives (obligations, deadline risk, goals, focus, switching, completion, workload, interest, recovery, freedom, stability) | Deadline order only | Two passes plus score terms | – | P3–P5 | P: U | Each objective names the mechanism that serves it in `SCHEDULING.md` | Missing |
| R-09-09 | Explainable, configurable scoring | None | Score terms stored per placement; weights in profile | R-03-01 | P5 | P: U | Explanation lists the top two terms | Missing |
| R-09-10 | No arbitrary confidence or productivity percentages | None shown today | UI rule: explanations name terms, never percentages | – | P5 | P: W | No percentage in Today or explanations | Partial |
| R-09-11 | Near-term and long-term planning; more detail and stability near term | One horizon (1–60 days) | Freeze window; keep-if-valid | – | P3 | P: U | Unrelated change moves nothing in the next 2 h | Partial |
| R-09-12 | Protect fixed commitments and current activities across replanning | Events never move; current activity unknown | Freeze window; active session is hard | – | P3, P6 | P: U | – | Partial |
| R-09-13 | No artificial deadline required | `deadline_ts` nullable | Keep | – | – | E: U | – | Implemented |
| R-09-14 | Distinguish hard deadline, preferred date, earliest start, promised delivery, flexible target, none | One nullable field | Two kinds plus `earliest_start_ts` plus `commitment` (`SCHEDULING.md` §4) | – | P3 | P: U | Mapping table tested | Challenged |
| R-09-15 | Explain why a task is at risk and which constraints or estimates cause it | Text "doesn't fit" or "misses deadline" (`web/src/components/Tasks.jsx:41-47`) | Issue `because` list shown on the task | R-09-06 | P3 | P: U, W | S-20 | Partial |
| R-09-16 | Inspect the greedy algorithm; prefer incremental improvement | `docs/SCHEDULING.md` | – | – | P0 | – | Document exists | Implemented |
| R-09-17 | Consider optimisation only on measured limits; avoid expensive systems without evidence | – | Four measured triggers (`SCHEDULING.md` §10) | P3 metrics | P13 | P: U benchmark | Trigger values visible in status | Deferred |
| R-09-18 | Deterministic tie-breaking, reproducible results | `created_at` tie-break; ids injected | Keep; block identity `(task, seq)` | – | P3 | E: U; P: U | Same input twice gives identical output | Implemented |
| R-09-19 | Acceptable performance as data grows | Not measured | `plans.duration_ms`; benchmark at 200 tasks, 30 days | – | P3, P14 | P: U benchmark | Under 200 ms | Missing |

## §10 Waking day

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-10-01 | Dynamically activated day | None | `day_state`, `POST /api/day/start` | P3 | P4 | P: U, C | S-01 | Missing |
| R-10-02 | Signals: explicit voice command, manual activation, phone activity, computer login, Home Assistant presence, sleep data | None | Voice and button P4; the rest as signals P12 | – | P4, P12 | P: C | – | Missing |
| R-10-03 | Several signals or thresholds before concluding automatically | None | Two agreeing fresh signals inside the usual wake range | R-16-12 | P12 | P: U | One signal alone does not start the day | Missing |
| R-10-04 | A single overnight phone interaction is not the start of the day | None | Same rule; ignored before the earliest wake time in the profile | – | P12 | P: U | Fixture at 03:00 | Missing |
| R-10-05 | Plan around actual waking time while respecting fixed work | None | Personal windows start at wake; work windows do not shift | – | P4 | P: U | S-01 | Missing |
| R-10-06 | Late wake leads to a realistic replan | Replan from "now" exists | Plus sleep window and utilisation so the day is not overfilled | – | P4 | P: U | S-01 | Partial |
| R-10-07 | Consider working hours, commute, appointments, routines, obligations, household, sleep, discretionary time, unfinished work | Hours, appointments, open tasks | Add sleep, buffers, discretionary share P4; routines and household P10 | – | P4, P10 | P: U | – | Partial |
| R-10-08 | Days extending past midnight | Windows cannot cross midnight (`server/src/plan.js:51-53`) | Windows with end beyond 24:00; a day runs from wake to sleep | – | P4 | P: U | Window 20:00–02:00 yields slots | Missing |
| R-10-09 | Time-zone changes | Zone follows the device; one-off events keep their instant (`server/src/index.js:549-553`) | Per-series "keep original zone"; README corrected | – | P3 | E: C `time-zone.test.js`; P: C | S-18 | Partial |
| R-10-10 | Daylight-saving transitions | Windows off by an hour on change days (inferred, `server/src/plan.js:50-52`) | Local setters; test under a zone with a transition | – | P3 | P: U (separate `TZ`) | Window starts at 09:00 local on a change day | Missing |
| R-10-11 | Never encourage sacrificing sleep | None | Sleep window is hard; never relaxed | – | P4 | P: U | Overload produces an issue, not a block at night | Missing |

## §11 Obligation guardian

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-11-01 | A dedicated mechanism protecting employment and other responsibilities | Work pool | Obligations list with latest and recommended start | – | P5 | P: U, C | – | Missing |
| R-11-02 | Day profiles: remote workday, office workday, day off, weekend, travel day, recovery day, custom | Weekday hours only | `day_profiles`, per-date override | – | P4 | P: U, W | Switching today's profile replans | Missing |
| R-11-03 | Professional and personal stay distinct even when technically similar | `category` (`work`, `personal`) | Keep; never inferred from tools used | – | – | E: U | – | Implemented |
| R-11-04 | Respect fixed hours, availability expectations, meetings, work deadlines, office days, commute, break windows, personal flexibility | Hours, meetings | Office days and commute via day profile and buffers; breaks and flexibility via windows; deadlines hard | – | P3, P4 | P: U | – | Partial |
| R-11-05 | Separate non-negotiable, important flexible, professional, household, personal projects, optional, ideas, rest | Work or personal | Derived class from area, deadline kind, commitment, priority and record type; no new field to maintain | P3, P4 | P4 | P: U | Classification table tested | Missing |
| R-11-06 | Personal projects must not repeatedly displace responsibilities | Separate pools | Recommended start plus escalation | R-11-07 | P5, P7 | P: U | S-09 | Partial |
| R-11-07 | Latest feasible start for every important obligation | None | Backward pass (`SCHEDULING.md` §9) | P4 | P5 | P: U | Fixture with known answer | Missing |
| R-11-08 | Account for remaining work, uncertainty, prerequisites, travel, preparation, switching, recovery, other commitments, windows | None | All except prerequisites (P8) and computed travel (P12) | – | P5, P8, P12 | P: U | – | Missing |
| R-11-09 | Earlier recommended start when uncertainty is significant | None | Margin = remaining × uncertainty (25%, learned in P11) | – | P5 | P: U | – | Missing |
| R-11-10 | Intervene before the last possible moment | None | Coaching fires at recommended start | P7 | P7 | P: U | – | Missing |
| R-11-11 | Continuously updated as reality changes | Replans only on requests and sync | Tick replans; stored with each plan | P3 | P3, P5 | P: C | Value changes after time passes with no client | Missing |

## §12 Freedom Mode

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-12-01 | Answer: what can I do now, how long, what is protected, next transition, effect of another hour, room for something spontaneous, what would move | Model answers "when am I free" from text | `GET /api/today`, `POST /api/freedom/check` | P4 | P5 | P: U, C | One test per question | Missing |
| R-12-02 | Freedom from actual constraints, not subtraction of durations | None | From recommended starts, events, sleep | R-11-07 | P5 | P: U | – | Missing |
| R-12-03 | Spontaneously start another activity | None | `POST /api/focus/start` without a planned block | – | P6 | P: C | – | Missing |
| R-12-04 | Replan flexible responsibilities automatically | Replan on write | Replan on session events | – | P6 | P: C | – | Partial |
| R-12-05 | Voice commands: work on something else, another hour, clear my evening, go somewhere, two hours free, rest of today on this project, do I have time | None | Intents on `/api/say` | P2 | P5, P6, P12 | P: U `intents`, C | One test per command | Missing |
| R-12-06 | When a request jeopardises commitments, explain trade-offs and offer alternatives | None | What-if result with issues and options | P3 | P5 | P: C | S-03 (not feasible case) | Missing |
| R-12-07 | Override soft recommendations | None | Override recorded; soft rules relaxed for that request | – | P6 | P: C | – | Missing |
| R-12-08 | No false reassurance when information is missing | None | Status `estimated` with unknowns | – | P5 | P: U | Unprocessed capture downgrades status | Missing |
| R-12-09 | Distinguish confirmed and estimated freedom | None | Same | – | P5 | P: U, W | Shown differently | Missing |

## §13 Focus sessions

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-13-01 | Configurable preferred, minimum and maximum focus duration, recovery duration, extensions, switching preferences, interruption tolerance, notification suppression | `min_chunk_minutes` per task | Profile values: durations and switching P4; extension step P6; tolerance and suppression P7 | R-03-01 | P4, P6, P7 | P: U | Each value changes behaviour in a fixture | Missing |
| R-13-02 | Group tasks of the same project and similar context into uninterrupted sessions | None | Session building (`SCHEDULING.md` §8.3) | P3 | P4 | P: U | Three same-project tasks form one session | Missing |
| R-13-03 | Do not fragment meaningful work to fit small unrelated tasks | Small tasks interleave freely | Small-task pass after sessions | – | P4 | P: U | A 15-minute task is not placed inside a session window | Missing |
| R-13-04 | Several related tasks may share one focus block | One block per chunk | Session groups blocks; UI draws one session | – | P4 | P: U, W | – | Missing |
| R-13-05 | Lifecycle: start, pause, resume, extend, interrupt, complete, abandon, recover | None | `focus_sessions` state machine | P5 | P6 | P: U, C | Every transition tested, invalid ones rejected | Missing |
| R-13-06 | Track planned and actual duration | None | Session rows and `time_log` | – | P6 | P: U | Actual excludes paused time | Missing |
| R-13-07 | When a session runs long, determine whether extending is feasible | None | What-if at the planned end | P5 | P6 | P: U, C | S-03 | Missing |
| R-13-08 | Do not interrupt productive work just because a tentative block ended | Android reminder fires for the next block | End-of-block message only if the next item is hard or past its recommended start | P7 | P6, P7 | P: U | No message when nothing hard follows | Missing |
| R-13-09 | Do not auto-extend when that threatens a hard obligation or necessary recovery | None | Extension granted up to the largest feasible amount | – | P6 | P: U | S-03 | Missing |
| R-13-10 | Interruption recovery: record activity, preserve remaining work, judge urgency, account for duration, recalculate, resume when feasible | None | `interrupt` stores the session state; resume replans with the elapsed time | – | P6 | P: C | Remaining minutes preserved across an interruption | Missing |
| R-13-11 | Configurable restart buffer after substantial interruptions | None | Profile value (default 10 min after interruptions over 15 min) | – | P6 | P: U | – | Missing |
| R-13-12 | Protect near-term focus sessions from unrelated replanning | None | Freeze window; active session is hard | – | P3, P6 | P: U | – | Missing |

## §14 Context switching

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-14-01 | No universal buffer; costs differ by activity | No buffers | `transition_costs` matrix | – | P4 | P: U | Two pairs give different gaps | Missing |
| R-14-02 | Context categories: professional computer work, personal programming, administrative, household chores, exercise, errands, social, travel, eating, rest | None | `tasks.context` enumeration, inferred at capture | – | P4 | P: U | – | Missing |
| R-14-03 | Initial values: same project 0–5, similar computer work 5–10, cleaning to computer 10–15, unrelated complex projects 20–30, exercise to focus 30–45, returning home to focus 45–60, long focus to recovery about 45 | None | Seeded defaults (midpoints) | – | P4 | P: U migration | Seed matches the list | Missing |
| R-14-04 | Values are editable starting assumptions | None | Profile UI under advanced settings | – | P4 | P: W | – | Missing |
| R-14-05 | Learn from actual transitions | None | Median observed gap per pair replaces the default after 5 observations | P6 | P11 | P: U | – | Missing |
| R-14-06 | Task-specific overrides | None | Optional `prep_minutes` on a task | – | P4 | P: U | – | Missing |
| R-14-07 | No double counting of recovery, preparation, travel, transition | None | Gap is the maximum of the applicable buffers | – | P4 | P: U | Gap equals the largest single buffer | Missing |
| R-14-08 | Prefer batching tasks sharing location, tools, environment, context | None | Session fill by project then context; location batches in P12 | – | P4, P12 | P: U | – | Missing |

## §15 Checkpoints

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-15-01 | Voice-based project checkpoints | None | Capture kind `checkpoint`; intent "save my progress" | P1, P2 | P8 | P: U, C | S-16 | Missing |
| R-15-02 | Extract completed work, current state, remaining work, blockers, next action, files or resources, decisions, questions, new ideas | None | `checkpoints` columns filled by extraction | – | P8 | P: U | Spec example yields the expected fields | Missing |
| R-15-03 | Associate with projects, tasks, focus sessions | None | Foreign keys; default to the active session's project | P6 | P8 | P: C | – | Missing |
| R-15-04 | Concise briefing on resume | None | `GET /api/projects/:id/resume`; shown and spoken at session start | – | P8 | P: C | S-16 | Missing |
| R-15-05 | Manual notes and links | Task description only | Editable checkpoint and project notes | – | P8 | P: W | – | Missing |
| R-15-06 | No monitoring of file contents or screens required | Nothing monitors | Keep | – | – | – | No such collector exists | Implemented |

## §16 Activity awareness

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-16-01 | Optional activity signals from computer, phone, Home Assistant; understanding, not surveillance | None | `POST /api/signals`, off by default, allow-list of keys | P2 | P12 | P: C | Unknown keys rejected | Missing |
| R-16-02 | Evaluate ActivityWatch or equivalent | None | Evaluated: deferred behind explicit declarations and Home Assistant sensors (`ARCHITECTURE.md` §12 item 7); optional adapter | – | P12 | – | Decision recorded; adapter only if requested | Deferred |
| R-16-03 | Computer information: active application, category, project or workspace, idle, session duration, context changes | None | Via Home Assistant: computer on, idle. Application-level data only with the optional adapter | R-16-02 | P12 | P: U | – | Deferred |
| R-16-04 | User-defined mappings from applications, repositories, workspaces to categories | None | Mapping table, only with the adapter | R-16-02 | P12 | – | – | Deferred |
| R-16-05 | Distinguish professional from personal programming where signals are reliable | None | From the declared session; otherwise uncertain | P6 | P12 | P: U | Without a declaration the class is "unknown" | Missing |
| R-16-06 | An open application does not prove active work | None | Classification needs non-idle plus a session or a second signal | – | P12 | P: U | – | Missing |
| R-16-07 | No keystrokes, screenshots, credentials or document contents | None collected | Keep; no endpoint accepts them | – | – | – | Signal schema has no free-text content field | Implemented |
| R-16-08 | No monitoring on employer-managed devices without authorisation | None | Documentation; nothing is installed by Flow | – | P12 | – | Stated in the integration guide | Missing |
| R-16-09 | Phone signals: screen activity, location, charging, movement, driving, explicit declarations, app usage | None | Declarations P6; location, charging, activity, driving via the Home Assistant companion app P12; screen and app usage not planned | – | P6, P12 | P: C | – | Missing |
| R-16-10 | Do not assume continuous access to every signal | None | Expiry per signal; missing means unknown | – | P12 | P: U | S-28 | Missing |
| R-16-11 | Home Assistant signals: home or away, room presence, computer power, desk occupancy, sleep, movement, device activity, automation states | None | Each is an allow-listed key the owner may forward | – | P12 | P: C | – | Missing |
| R-16-12 | Classify activity with confidence, freshness, manual correction | None | `activity_log` with confidence, source, `corrected` | – | P12 | P: U, C | S-12 | Missing |
| R-16-13 | Weak evidence: ask or stay uncertain | None | Below threshold the activity is "unknown"; a question is queued for a quiet moment | P7 | P12 | P: U | – | Missing |
| R-16-14 | Never mark a task complete from sensors alone | None | No code path completes a task from a signal | – | P12 | P: U | Test asserts no completion | Missing |
| R-16-15 | Use recognition for planning and coaching, not judgement | None | Coaching wording rule; no "time wasted" figures | – | P7, P12 | P: U (template review) | – | Missing |

## §17 Location and travel

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-17-01 | Changing location consumes time in the plan | None | Manual travel buffers on events and tasks P4; computed travel P12 | P3 | P4, P12 | P: U | Nothing planned in a buffer | Missing |
| R-17-02 | Optional location on tasks, appointments, projects | None | `location_id` columns | – | P12 | P: C | – | Missing |
| R-17-03 | Saved locations, addresses, coordinates, categories, opening hours | None | `locations` | – | P12 | P: C | – | Missing |
| R-17-04 | Account for start location, destination, mode, traffic, preparation, parking, walking, arrival buffer, duration, return, required return time, recovery, next location | None | Travel block = preparation + table minutes × margin + parking and walking allowance + arrival buffer; return and recovery likewise. Live traffic replaced by a margin unless a routing adapter is configured | R-17-07 | P12 | P: U | S-04 | Missing |
| R-17-05 | Travel does not always start from home | None | Origin is the previous located activity, else current location signal, else home | – | P12 | P: U | – | Missing |
| R-17-06 | Consider location sequences across the schedule | None | Planner carries "current location" through the day | – | P12 | P: U | – | Missing |
| R-17-07 | Configurable routing providers with self-hosted or manual option | None | Manual table first; adapter interface for a provider later | – | P12 | P: U | Works with no provider | Challenged |
| R-17-08 | Handle unavailable routing data and stale traffic | None | Fallback to table, then to a default per location kind | – | P12 | P: U | S-27 | Missing |
| R-17-09 | Conservative fallback; disclose uncertainty | None | Result marked `estimated`; said in `spoken` | – | P12 | P: U | S-27 | Missing |
| R-17-10 | Group errands geographically when useful | None | Small-task pass groups by location | – | P12 | P: U | – | Missing |
| R-17-11 | Respect opening hours and appointment constraints | None | Opening hours as availability for located tasks | – | P12 | P: U | – | Missing |
| R-17-12 | Recalculate departure when estimates change meaningfully | None | Replan when a travel estimate changes by more than 10 minutes | – | P12 | P: U | S-23 | Missing |
| R-17-13 | No excessive replanning from small GPS fluctuations | None | Flow receives zone changes, never coordinates streams | – | P12 | P: U | Repeated identical zone signal causes no replan | Missing |
| R-17-14 | Geofence events such as leaving home or arriving at work | None | Home Assistant zone automations post signals | P2 | P12 | P: C | S-05 | Missing |
| R-17-15 | Location collection optional, permission-controlled, privacy-conscious | None | Off by default; zone names only; retention 30 days | – | P12 | P: C | – | Missing |

## §18 Energy

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-18-01 | Optional self-reported energy and activity requirements | None | `day_state.energy`, `tasks.energy` | P4 | P10 | P: U, C | – | Missing |
| R-18-02 | Task energy categories: high, moderate, low cognitive, physical, social, recovery | None | Enumeration inferred at capture | – | P10 | P: U | – | Missing |
| R-18-03 | Use energy to improve recommendations | None | Score term and filter in next action | P5 | P10 | P: U | Low energy prefers low-effort tasks unless an obligation is due | Missing |
| R-18-04 | Commands: I'm tired, feeling productive, want something easy, need a break, didn't sleep well, not ready to start | None | Intents setting energy or inserting a break | P2 | P10 | P: U, C | One test per command | Missing |
| R-18-05 | Sensors may inform; never claim to know my mental state | None | Sensor-derived hints are labelled as hints and never set energy | – | P10, P12 | P: U | – | Missing |
| R-18-06 | Meal opportunities, recovery periods, unstructured time | None | Recovery and unallocated time P4; meal windows in the day profile P10 | – | P4, P10 | P: U | – | Missing |
| R-18-07 | Rest is not failed productivity | None | Wording rule; rest blocks count as planned | – | P7, P11 | P: U (templates) | – | Missing |

## §19 Household maintenance

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-19-01 | Rolling household maintenance system | Flexible repeating events as a workaround | `maintenance_items`, `maintenance_log` | P4, P8 | P10 | P: U, C | – | Missing |
| R-19-02 | Editable daily budget of about 20–30 minutes | None | Profile value, default 25 | – | P10 | P: U | Daily session never exceeds the budget unless an item passed its maximum interval | Missing |
| R-19-03 | Items such as dishes, kitchen, laundry, bedroom, vacuuming, bathroom, trash, organisation, deep cleaning, equipment maintenance | None | Offered as a starter list the owner confirms once | – | P10 | P: W | – | Missing |
| R-19-04 | Each item: preferred frequency, maximum interval, last completion, duration, urgency, location, supplies, seasonal rules | None | Columns; urgency computed from the intervals | – | P10 | P: U | – | Missing |
| R-19-05 | Sessions generated from what needs attention, not every chore | None | Daily session picks most urgent items up to the budget | – | P10 | P: U | – | Missing |
| R-19-06 | Voice updates for spontaneous completion | None | Capture kind `maintenance_update`; intent "I cleaned …" | P1, P2 | P10 | P: C | S-11 | Missing |
| R-19-07 | Update state and future scheduling | None | Log entry resets urgency and removes today's planned item | – | P10 | P: U | S-11 | Missing |
| R-19-08 | Avoid duplicate chores and unnecessary reminders | None | One open task per item; reminders withdrawn on completion | P7 | P10 | P: U | S-11, S-24 | Missing |
| R-19-09 | Home Assistant maintenance signals when configured | None | Allow-listed signals mark an item done or due | P12 | P12 | P: C | – | Missing |

## §20 Open loops

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-20-01 | Open Loops Tracker | None | A view computed over existing tables, not a new store | P1, P3 | P8 | P: U, C | – | Missing |
| R-20-02 | Covers unfinished responsibilities, promises, unanswered questions, blocked projects, unprocessed thoughts, pending decisions, future ideas, unsatisfied dependencies | None | Sources: open tasks, external commitments, question items, blocked projects, pending captures, decision items, ideas, dependency edges | – | P8 | P: U | One fixture per type | Missing |
| R-20-03 | States: captured, processing, scheduled, waiting, delegated, incubating, needs clarification, needs decision, completed, archived | Capture statuses arrive in P1 | State derived per item; `waiting_on` and delegation fields on tasks | – | P1, P8 | P: U | Mapping table tested | Missing |
| R-20-04 | Every meaningful item has a reliable home; no forced completion | None | Inbox keeps items indefinitely; ideas are never scheduled | – | P1, P8 | P: C | – | Missing |
| R-20-05 | "Am I forgetting anything?" lists commitments, risks, unscheduled tasks, unresolved decisions, incomplete information | None | `GET /api/open-loops`; intent | P2 | P8 | P: C | – | Missing |
| R-20-06 | Do not claim everything is covered when unprocessed or unknown items remain | None | `complete: false` with reasons | – | P8 | P: U | Pending capture makes the answer incomplete | Missing |
| R-20-07 | Optional follow-up reminders for delegated or waiting items | None | `follow_up_ts` creates an outbox row | P7 | P8 | P: U | – | Missing |

## §21 Capacity and overload

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-21-01 | Keep the schedule realistic, accounting for work, appointments, sleep, routines, travel, transitions, recovery, household, remaining effort, uncertainty | Hours and events only | Each becomes a planner input in its phase (sleep, transitions, recovery, buffers P4; uncertainty P5; household P10; travel P12) | – | P4–P12 | P: U | – | Partial |
| R-21-02 | Utilisation target for discretionary time, default about 65% | Fills everything | Profile value; pass 2 stops at the target | – | P4 | P: U | – | Missing |
| R-21-03 | Target not applied to required commitments | – | Pass 1 ignores the target | – | P4 | P: U | A hard deadline uses protected time when needed | Missing |
| R-21-04 | Protected free time is not consumed just because tasks exist | – | Same; unplanned time shown as free | – | P4 | P: U, W | – | Missing |
| R-21-05 | Detect: deadlines unmeetable, too many projects, too many responsibilities, work exceeds capacity, recovery repeatedly sacrificed, persistent underestimation, unrealistic switching | `atRisk` | Issues and capacity check P3 and P5; project count P8; repeated relaxation and underestimation P11 | – | P3, P5, P8, P11 | P: U | One test per condition | Partial |
| R-21-06 | Explain and offer choices: postpone, reduce scope, delegate, pause | None | Issue `options`, each computed | – | P3, P5 | P: U | S-29 | Missing |
| R-21-07 | Never silently delete responsibilities | No automatic deletion except the buddy flow, which notifies (`server/src/index.js:516-520`) | Keep; deletions are journalled | – | P6 | P: U | No planner path deletes a task | Partial |

## §22 Learning

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-22-01 | Learn from planned versus actual behaviour | None | `observations`, `learned_params` | P6 | P11 | P: U | – | Missing |
| R-22-02 | Track estimated and actual duration, session length, overruns, transitions, interruptions, preferred contexts, completion patterns, missed or deferred tasks, notification responses, corrections | `completed_at` only | Time log and sessions P6; notification responses P7; the rest derived in P11 | – | P6, P7, P11 | P: U | – | Missing |
| R-22-03 | Better estimates per task category and project | None | Overrun ratio per project, falling back to context | – | P11 | P: U | S-08 | Missing |
| R-22-04 | Robust statistics and enough observations | None | Median of at least 5, values beyond 3× the median excluded | – | P11 | P: U | – | Missing |
| R-22-05 | Do not overreact to one unusual event | None | Same rule | – | P11 | P: U | One outlier changes nothing | Missing |
| R-22-06 | Separate active work from waiting, idle, interrupted time | None | Time log excludes paused and interrupted spans | – | P6 | P: U | – | Missing |
| R-22-07 | Learn preferences from explicit feedback and behaviour | None | Suggestions shown for confirmation; stated preferences always win | – | P11 | P: U | – | Missing |
| R-22-08 | Repeated behaviour is not automatically a preference (neglected recovery is not a wish) | None | Learned values can never reduce recovery, sleep or utilisation margins | – | P11 | P: U | Guard tested | Missing |
| R-22-09 | Learned assumptions visible, editable, reversible | None | Learning view with observations behind each value | – | P11 | P: W | – | Missing |
| R-22-10 | Explain meaningful automatic adjustments | None | Journal entry and `notify` when a value changes by more than 20% | P6 | P11 | P: U | – | Missing |
| R-22-11 | Reset learned preferences | None | `POST /api/learning/reset` | – | P11 | P: C | – | Missing |

## §23 Coaching

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-23-01 | Proactive guidance without my asking | None | Coach rules write to the outbox | P5 | P7 | P: U, C | – | Missing |
| R-23-02 | Event-driven, not arbitrary interruptions | None | Rules run on dispatcher events and the tick | P3 | P7 | P: U | No message without a triggering event | Missing |
| R-23-03 | Events: waking, starting work, starting focus, approaching transition, approaching deadline, overrunning, ignored reminder, leaving home, returning home, milestone complete, excessive obligations, interruptions, finishing the day's responsibilities | None | Rules per event; milestone in P8; leaving and returning home in P12 | – | P7, P8, P12 | P: U | One test per event | Missing |
| R-23-04 | Direct, practical, supportive, assertive when justified; no guilt, insults, manipulation, pressure | None | Fixed templates per level, reviewed against a word list in a test | – | P7 | P: U | Template test | Missing |
| R-23-05 | Explain why an action is recommended | None | Every message carries its reason from the rule's inputs | – | P7 | P: U | – | Missing |
| R-23-06 | Suppress non-urgent coaching during deep work | None | Level below 2 held during a session | P6 | P7 | P: U | S-02 | Missing |
| R-23-07 | Escalation levels 0 informational, 1 gentle, 2 direct, 3 consequence warning, 4 acknowledgement or override | None | `notification_outbox.level` | – | P7 | P: U | S-09 | Missing |
| R-23-08 | Escalation follows real urgency and consequences | None | Ceiling by obligation class (chore 1, soft 2, hard 4) | R-11-05 | P7 | P: U | S-09, S-10 | Missing |
| R-23-09 | Avoid duplicate reminders | App cancels and rebuilds its own | `dedupe_key` | – | P7 | P: U | – | Missing |
| R-23-10 | Acknowledge, snooze, complete, override | Mark done and snooze in the Android app (`app:src/reminders.js`) | `POST /api/notifications/:id/ack` with verbs | – | P7 | P: C, A | – | Partial |
| R-23-11 | Stop escalating once resolved, rescheduled or acknowledged | None | Pending levels cancelled on those events | – | P7 | P: U | – | Missing |
| R-23-12 | Configurable intensity and quiet periods | None | Profile values | P4 | P7 | P: U | Nothing below level 3 in quiet hours | Missing |

## §24 Notifications

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-24-01 | Say what matters, when, and why | Title and time in the Android reminder | Outbox rows carry reason text | – | P7 | P: U | – | Partial |
| R-24-02 | Channels: Android native, in-app, Home Assistant companion, desktop, Home Assistant speakers, wearables | Android local and in-app list | Add Home Assistant companion and speakers; desktop and wearables are reached through Home Assistant, not built separately | Owner decision 2 | P7 | P: C | Delivery to the fake Home Assistant | Partial |
| R-24-03 | Coordinate channels to avoid duplicates | None | One outbox row, one primary channel by presence and priority | – | P7 | P: U | – | Missing |
| R-24-04 | Actions: start task, mark complete, extend focus, snooze, reschedule, save checkpoint, acknowledge, open project, reset day | Mark complete, snooze | The rest as acknowledgement verbs and deep links; checkpoint and open project after P8 | – | P7, P8 | P: C, A | – | Partial |
| R-24-05 | Spoken notifications where appropriate | Spoken replies in the dialog only | Speakable rules sent to text-to-speech through Home Assistant | – | P7 | P: C | – | Missing |
| R-24-06 | No sensitive information on speakers or lock screens | Reminder shows the task title | `body` (safe) and `private_body` | – | P7 | P: U | Speaker payload never contains `private_body` | Missing |
| R-24-07 | Important server-generated coaching must not need the app open | App must have run recently | Home Assistant channel; background refresh in the app | Owner decision 2 | P7 | P: C, A | Delivered with no client connected | Missing |
| R-24-08 | Investigate platform restrictions; use reliable mechanisms | `ARCHITECTURE.md` §8.2 | Confirm on the owner's device in P7 | – | P0, P7 | – | Findings recorded | Partial |
| R-24-09 | Rescheduled blocks invalidate obsolete reminders | App rebuilds on refresh only | Outbox cancellation and channel withdrawal | – | P7 | P: U, C | S-24 | Partial |
| R-24-10 | Acknowledgement consistent across devices | None | Single `acked_at`; other channels withdrawn | – | P7 | P: C | – | Missing |
| R-24-11 | Keep delivery and acknowledgement state where possible | None | `notification_deliveries` | – | P7 | P: U | – | Missing |

## §25 Home Assistant

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-25-01 | Home Assistant is the primary voice interface; Flow remains the brain | `docs/HOME_ASSISTANT.md` §2 (configuration as delivered), `POST /api/say`, integration tokens; `server/scripts/ha-check.mjs` sends what Home Assistant sends | Use on the owner's instance: not yet verified on a real Home Assistant instance (owner step, `docs/HOME_ASSISTANT.md` §2.4) | P1 | P2 | E: C `ha-check.test.js` (`the Home Assistant check passes against this server`), I `voice.test.js` (`sign in, create a token, speak through it, be refused outside its scope, revoke it`) | – | Partial |
| R-25-02 | Works with Android's default-assistant workflow | Home Assistant companion app as the device assistant, same sentence trigger (`docs/HOME_ASSISTANT.md` §2.2) | Manual check on the owner's phone: not yet verified on a real Home Assistant instance (owner step, `docs/HOME_ASSISTANT.md` §2.4) | – | P2 | Manual check (owner step, `docs/HOME_ASSISTANT.md` §2.4) | Verified on the owner's phone | Partial |
| R-25-03 | Start with minimal authenticated REST using built-in features | REST with an integration token (`Authorization: Bearer flow_…`, `server/src/routes/auth.js:67-87`), `POST /api/say`, one `rest_command` and one automation (`docs/HOME_ASSISTANT.md` §2.1) | The built-in Home Assistant features not yet verified on a real Home Assistant instance (owner step, `docs/HOME_ASSISTANT.md` §2.4) | – | P2 | E: C `tokens.test.js`, C `say.test.js`, C `ha-check.test.js`, I `voice.test.js` | – | Partial |
| R-25-04 | Evaluate a dedicated integration later | – | `HOME_ASSISTANT.md` §8 with conditions | – | – | – | – | Deferred |
| R-25-05 | No scheduling logic in Home Assistant; both interfaces call the same services | `/api/say` stores and interprets through the same functions as `/api/capture` and the UI (`server/src/say.js:17-41` calls `createCapture`, `captureReply`, the shared interpreter); the Home Assistant configuration only forwards the sentence and speaks `spoken` | – | – | P2 | E: C `say.test.js` (`a thought spoken through /say becomes a task, as through /capture`, `five things in one sentence become five items in one request`) | – | Implemented |
| R-25-06 | The eighteen example utterances work | P2 utterances: "what's my plan today" and "what's next" with their phrasings (`server/src/intents.js:28-44`) | Later utterances by phase (`API.md` §3), P4–P12 | – | P2–P12 | E: U `intents.test.js` (`each listed phrasing is recognised`, `a sentence that only contains a command is not a command`), C `say.test.js` (`a thought cut off after "my plan for today" is kept as a thought`) | One test per utterance in its phase | Partial |
| R-25-07 | Explicit Flow commands and natural-language routing where feasible | Prefix "Flow …" (and "tell flow", "ask flow") as a conversation trigger (`docs/HOME_ASSISTANT.md` §2.1, §2.2) | Full natural-language routing only through a later conversation agent; the trigger not yet verified on a real Home Assistant instance (owner step, `docs/HOME_ASSISTANT.md` §2.4) | – | P2 | Manual check (owner step, `docs/HOME_ASSISTANT.md` §2.4) | – | Challenged |
| R-25-08 | Home control stays with Home Assistant; productivity goes to Flow | The sentence trigger decides: only sentences starting with the Flow prefix reach Flow (`docs/HOME_ASSISTANT.md` §2.2) | "turn off the kitchen light" staying with Home Assistant not yet verified on a real Home Assistant instance (owner step, `docs/HOME_ASSISTANT.md` §2.4) | – | P2 | Manual check (owner step, `docs/HOME_ASSISTANT.md` §2.4) | – | Partial |
| R-25-09 | Ambiguous requests clarified or routed by configuration | Default documented: without the prefix Home Assistant handles the sentence; the sentences are editable (`docs/HOME_ASSISTANT.md` §2.2) | Routing not yet verified on a real Home Assistant instance (owner step, `docs/HOME_ASSISTANT.md` §2.4) | – | P2 | Manual check (owner step, `docs/HOME_ASSISTANT.md` §2.4) | – | Partial |
| R-25-10 | Never trigger home-control actions from a productivity conversation | True by construction: nothing in `server/src` calls Home Assistant, and an integration token reaches only `/say`, `/capture`, `/schedule`, `/status` (`server/src/auth.js:24-35`) | The test that the tool registry contains no Home Assistant device service arrives with the registry (P9) | – | P2, P9 | E: U `auth.test.js` (`a token reaches only the listed routes`); P: U tool registry (P9) | Tool registry contains none | Partial |
| R-25-11 | Inspect existing endpoints before adding new ones | `GAP_ANALYSIS.md`, inventory | – | – | P0 | – | – | Implemented |
| R-25-12 | Capabilities: capture, continue conversation, next action, schedule, activity, focus, replan, checkpoint, location, obligations, acknowledge, coaching events | Schedule read exists | Endpoints in `API.md` by phase | – | P1–P12 | P: C | Each capability has an endpoint or intent | Partial |
| R-25-13 | Validated request and response schemas | Partial hand validation | Validator on new endpoints | – | P1 onward | P: C | – | Partial |
| R-25-14 | Responses carry a spoken summary and structured results: success, capture id, conversation id, records, schedule changes, follow-up, spoken, warnings, approval needed | Envelope of `API.md` §1.3 on `POST /api/capture` and retry (`server/src/capture.js:246-269`) | `/say` and the action endpoints (P2) return the same envelope | – | P1 | E: U `capture-process.test.js` (`every envelope field is present`), C `capture.test.js` | Every field present on every envelope response | Implemented |
| R-25-15 | Scoped integration credentials | `api_tokens` with scopes `say`, `capture`, `read`, `signals`, `notify` (`server/src/tokens.js:24`, `:58`); default-deny allow-list (`server/src/auth.js:24-35`); create, list and revoke in Settings (`web/src/components/Settings.jsx:249`) | – | – | P2 | E: U `tokens.test.js`, U `auth.test.js` (`a token reaches only the listed routes`), C `tokens.test.js` (`a say token can speak and capture, and nothing else`, `a say token is refused on every existing route`, `a route that does not exist is 403 for a token, not 404`), W `Settings.test.jsx` (`a token for Home Assistant is created with one button and shown once`), A e2e `app.spec.js` (`a token created in Settings is accepted by the server and refused on settings`) | Out-of-scope call gets 403 | Implemented |
| R-25-16 | Secrets out of source control | Environment variables for server secrets; tokens and sessions stored as SHA-256 only, the password as a salted scrypt check value only (`server/src/tokens.js`, `server/src/sessions.js`, `server/src/auth.js:61`); the Home Assistant side keeps the token in `secrets.yaml` through `!secret` (`docs/HOME_ASSISTANT.md` §2.1); the UI shows a new token once and stores it nowhere | – | – | P2 | E: U `tokens.test.js` (`the token is stored only as a hash`), C `tokens.test.js` (`tokens survive a restart and stay hashed on disk`), C `auth.test.js` (`the password never appears in the database`), W `App.test.jsx` (`a token created in Settings is kept nowhere on the device`) | – | Implemented |
| R-25-17 | Secure transport, retries, timeouts, rate limits, idempotency | Rate limits (`server/src/index.js:32-44`); idempotency on `/capture` and `/say`; `wait_ms` below Home Assistant's 10 s timeout; client guidance in `API.md` §1.5 | Home Assistant's retry with the same key not yet verified on a real Home Assistant instance (owner step, `docs/HOME_ASSISTANT.md` §2.4) | – | P1, P2 | E: C `say.test.js` (`the same key twice creates one task`), C `ha-check.test.js` (`a retry with the same key creates one task`), I `voice.test.js` | S-14 | Partial |
| R-25-18 | Never confirm creation unless persistence succeeded | Envelope built from committed rows after the transaction (`server/src/capture.js:206-234`, `:246-269`) | – | – | P1 | E: U `capture-process.test.js` (`the reply lists what was written and nothing else`), U `extract.test.js` (`the summary counts only what was written`) | – | Implemented |
| R-25-19 | Handle unavailable servers and AI gracefully | Capture and `/say` succeed while the model is down and say so; the plan is answered without a model; Home Assistant's fallback sentence distinguishes "Flow did not answer" (`docs/HOME_ASSISTANT.md` §2.1, §4) | The fallback sentence not yet verified on a real Home Assistant instance (owner step, `docs/HOME_ASSISTANT.md` §2.4) | – | P1, P2 | E: C `say.test.js` (`with the AI down, the plan is still answered and a new thought is reported as saved, not sorted`), C `ha-check.test.js` (`a server that cannot be reached is reported, not thrown`) | S-13 | Partial |
| R-25-20 | Secure remote access without public exposure of Flow | Documented: Home Assistant reaches Flow on the LAN, the phone reaches Home Assistant through its own remote access (`docs/HOME_ASSISTANT.md` §3) | Set-up not yet verified on a real Home Assistant instance (owner step, `docs/HOME_ASSISTANT.md` §2.4) | – | P2 | – | Documented | Partial |

## §26 Next best action

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-26-01 | The main interface answers "what should I do right now?" | Calendar is the first view | Today dashboard; `GET /api/today` | P4 | P5 | P: U, C, W | – | Missing |
| R-26-02 | Uses obligations, deadline risk, available time, current activity, interest, goal alignment, continuity, completion proximity, energy, location, equipment, transition costs, recovery, expected interruptions | None | Obligations, risk, time, interest, continuity, transitions, recovery P5; current activity P6; goals and completion P8; energy P10; location, equipment P12. Expected interruptions = upcoming events | – | P5–P12 | P: U | Each input changes the result in a fixture | Missing |
| R-26-03 | One primary recommendation and a few alternatives | None | Primary plus at most two | – | P5 | P: U | – | Missing |
| R-26-04 | Concise explanation | None | Top two score terms as a sentence | – | P5 | P: U | – | Missing |
| R-26-05 | May recommend rest, preparation or a small obligation | None | Recovery due, travel buffer approaching, and small-task windows are candidates | – | P5 | P: U | – | Missing |
| R-26-06 | Do not make me choose among dozens of tasks | Task list | Today shows three at most | – | P5 | P: W | – | Missing |
| R-26-07 | Spontaneous overrides and automatic replanning | None | "I want to work on X" sets interest and starts a session | – | P6 | P: C | – | Missing |

## §27 Reset My Day

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-27-01 | One feature and voice command that rebuilds the rest of the day | Every replan starts from now | `POST /api/day/reset`; intent | P5 | P6 | P: U, C | S-17 | Partial |
| R-27-02 | Steps: time and context, remaining obligations, keep fixed commitments, count completed work, capacity, travel and transitions, recovery, replan flexible, risks, next actions | Replan only | All steps (`SCHEDULING.md` §9); travel recalculation in P12 | – | P6, P12 | P: U | One assertion per step | Missing |
| R-27-03 | No penalty for deviating | – | No "missed" counters or wording | – | P6 | P: U (templates) | – | Missing |
| R-27-04 | Do not cram a missed morning into the evening | Would fill all remaining hours | Utilisation applied to the remainder; overflow to later days | P4 | P6 | P: U | S-17 | Missing |
| R-27-05 | Record meaningful changes; undo where feasible | None | Journal entry with undo | – | P6 | P: C | Undo restores inputs | Missing |

## §28 Reviews

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-28-01 | Lightweight, useful reviews | "What's my plan today?" quick ask | Briefing endpoints | – | P7, P11 | P: C | – | Partial |
| R-28-02 | Morning briefing: commitments, availability, appointments and travel, top work, discretionary time, focus opportunities, household | None | Composed from the plan at day start; household P10; travel P12 | P5 | P7 | P: U | Each element present when data exists | Missing |
| R-28-03 | Evening review: progress, completed obligations, unresolved tasks, checkpoints, tomorrow; offer to capture what is on my mind | None | Composed from journal and time log; checkpoints P8; ends with a capture prompt | P6 | P7 | P: U | – | Missing |
| R-28-04 | Weekly review: goals, completion, stagnant projects, overruns, switching, household, overcommitment, learned changes | None | Composed from P8, P10, P11 data | – | P11 | P: U | – | Missing |
| R-28-05 | Recommend adjustments, not statistics | None | Each section ends with at most one proposed change | – | P11 | P: U | – | Missing |
| R-28-06 | Optional, concise, available by voice | None | Profile switches; `spoken` under 60 words | – | P7 | P: U | – | Missing |

## §29 User experience

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-29-01 | Simple everyday experience; no constant configuration or manual planning | Automatic planning exists | Each phase adds at most one primary surface | – | all | Review per phase | – | Partial |
| R-29-02 | Today dashboard: current activity, next action, time to transition, safe focus time, next commitment, active session, coaching message, voice capture, discretionary time, Reset My Day | None | Today view; session P6; coaching P7 | – | P5, P6, P7 | P: W | Each element rendered from `/api/today` | Missing |
| R-29-03 | Preserve the calendar | `web/src/components/Calendar.jsx` | Keep | – | all | E: W `Calendar.test.jsx` | – | Implemented |
| R-29-04 | Distinguish fixed commitments, flexible tasks, focus sessions, work availability, household, travel, transition buffers, recovery, unallocated time | Events and task blocks | Block kinds and availability shading P4; household P10; computed travel P12 | – | P4, P10, P12 | P: W | – | Partial |
| R-29-05 | Show which blocks are protected, tentative, generated | None | Lock mark P3; kind styling P4 | – | P3, P4 | P: W | – | Missing |
| R-29-06 | Easy access to captured thoughts, unprocessed items, ideas, memories, decisions, items needing clarification | None | Inbox P1; memories and decisions P9 | – | P1, P9 | P: W | – | Missing |
| R-29-07 | Projects view: active projects, next actions, milestones, blocked, incubating ideas, recently completed, checkpoints | Sidebar list of names | Projects view | – | P8 | P: W | – | Missing |
| R-29-08 | Progressive disclosure; advanced settings hidden | Settings is one long page | New settings go under an "Advanced" fold | – | P4 onward | P: W | – | Missing |
| R-29-09 | No forced manual categorisation, tags, metadata, project structures | Forms require category and duration choices | Capture infers; forms keep defaults | – | P1 | P: C | A capture needs no field input | Partial |
| R-29-10 | Intelligent defaults | Defaults in forms and prompts | Keep; profile defaults | – | all | E: C | – | Partial |
| R-29-11 | Easy corrections | Edit forms | Inbox apply and dismiss P1; memory edit P9; activity correction P12 | – | P1, P9, P12 | P: W | – | Partial |
| R-29-12 | Useful when AI services are offline | Calendar, tasks and forms work without a model; capture stores while the model is down; the two P2 questions are answered without a model (`server/src/say.js`, `server/src/intents.js`) | – | – | P1, P2 | E: C `capture.test.js` (S-13), C `say.test.js` (`with the AI down, the plan is still answered and a new thought is reported as saved, not sorted`) | S-13 | Implemented |
| R-29-13 | Mobile-first, accessible, compatible with Android and PWA | Responsive layout; app shares the UI | New views follow the same layout; accessibility pass | – | all, P14 | E: A e2e; P: W | App suites pass against each phase | Partial |

## §30 Autonomy

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-30-01 | High autonomy with explicit boundaries | Everything reviewed | Policy with three levels (`ARCHITECTURE.md` §7.1) | – | P6 | P: U | – | Missing |
| R-30-02 | Automatic when rules allow: capture, tasks from clear commitments, organise notes, suggest decomposition, reschedule flexible tasks, adjust estimates, group tasks, reserve breaks, travel time, protect focus, extend when feasible, reminders, next actions, inferred preferences, overload, replan the day | Rescheduling flexible tasks is automatic | Each arrives with its feature: P1 (first three), P3, P4, P5, P6, P7, P8, P11, P12 | – | P1–P12 | P: U per action | Each action has a policy class | Partial |
| R-30-03 | Notify or explain: significant schedule changes, deadline risks, overcommitment, delayed goals, repeatedly missed responsibilities, major learned adjustments, conflicts between activity and obligations | In-app at-risk badge | `notify` level writes an outbox row with the reason | P7 | P6, P7 | P: U | – | Missing |
| R-30-04 | Explicit authorisation: cancel external commitments, delete projects or memories permanently, send communications, purchases, change employment availability, consequential external changes, enable monitoring, share sensitive data externally | Deletions are direct user actions | `confirm` floor in code; approval ids; no tool exists for communications, purchases or external changes | – | P6, P9 | P: U | The assistant cannot delete without an approval id | Missing |
| R-30-05 | No circumvention through indirect actions | – | Capability by channel; refs; no outward tools (`ARCHITECTURE.md` §6.4) | – | P9 | P: C | S-25 | Missing |
| R-30-06 | Configurable autonomy policies | None | Setting for capture in P1; policy table in P6 | – | P1, P6 | P: U, W | – | Missing |
| R-30-07 | Every significant action auditable | None | Capture links P1; journal P6 | – | P1, P6 | P: U | – | Missing |

## §31 Data model

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-31-01 | Inspect the existing schema first | `GAP_ANALYSIS.md` §31 | – | – | P0 | – | – | Implemented |
| R-31-02 | Decide for each of the 29 listed entities whether it needs a table or an extension | `ARCHITECTURE.md` §4 | Tables per phase in `MIGRATIONS.md` §6 | – | P0, then per phase | P: U migrations | Every listed entity has a decision | Implemented |
| R-31-03 | No duplicate structures where existing ones extend cleanly | – | `projects`, `tasks`, `events`, `notifications` extended; commitments and constraints are not tables | – | per phase | – | – | Partial |
| R-31-04 | Stable identifiers, timestamps, indexes | `uid()`, `created_at` | Same conventions; `updated_at`, `version` from P3 | – | P1 onward | P: U | – | Partial |
| R-31-05 | Relationships and referential integrity | Foreign keys on, but three link columns are unconstrained (`server/src/db.js:116`) | Foreign keys on all new tables; old ones left | – | P1 onward | P: U | Deleting a capture removes its items | Partial |
| R-31-06 | Backward-compatible migrations | Migration runner with an idempotent baseline (`server/src/migrate.js:30-65`, `server/src/migrations/001-baseline.js`) | – | – | P1 | E: U `migrate.test.js` (`the baseline changes nothing in an existing database`), C `startup.test.js` | Old database starts with data intact | Implemented |
| R-31-07 | Transactions for related changes | Some (`server/src/scheduler.js:15-20`, `server/src/sync.js:76-91`) | All new service functions | – | P1 onward | P: U | – | Partial |
| R-31-08 | No partial writes when AI-generated actions fail | Capture items, created tasks and the `processed` status are written in one transaction (`server/src/capture.js`); the assistant no longer inserts a project: drafts carry `new_project` (`server/src/ai.js:83-103`), created with the task in one transaction (`server/src/index.js:120-136`, `server/src/projects.js:6`); the task form offers it (`web/src/components/Modals.jsx:22-30`) | – | – | P1 | E: U `capture-process.test.js` (`nothing is written when applying items throws`), U `projects.test.js`, C `ai.test.js` (`a named project is matched; a new one is only proposed`), C `ai-assist.test.js` (`a new project named in conversation is proposed, not created`), C `planning-api.test.js` (`a task that fails validation leaves no project behind`), W `TaskModal.test.jsx` (`a project the AI proposes is offered and created only on save`) | Throw mid-way leaves no rows | Implemented |
| R-31-09 | Keep history needed for learning and audit, subject to retention | None | Time log, journal, observations; retention jobs | – | P6, P11, P14 | P: U | – | Missing |

## §32 Reliability, privacy, security

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-32-01 | Durable capture queues | `captures` and `capture_items` tables (`server/src/migrations/002-captures.js`) | – | – | P1 | E: U `capture-store.test.js`, C `capture.test.js` (S-13) | S-13 | Implemented |
| R-32-02 | Retry mechanisms | Capture backoff 1×, 5×, 15×, then 30× `CAPTURE_RETRY_BASE_MS` (`server/src/capture.js:145-155`); calendar push retried at the next sync | Notification retries (P7) | – | P1, P7 | E: U `capture-store.test.js` (`a released capture waits longer after each failure`), C `capture.test.js` | – | Partial |
| R-32-03 | Idempotent operations | `POST /api/capture` accepts `Idempotency-Key` or `idempotency_key` (`server/src/capture.js:30-103`) | Keys on the other creating POSTs (`/api/tasks`, `/api/events`, …) as `API.md` §1.4 describes; versions on PATCH (P3) | – | P1, P3 | E: C `capture.test.js` (S-14) | S-14 | Partial |
| R-32-04 | Graceful AI outages | Capture succeeds while the model is down (`201`, pending); the voice dialog keeps the request in the inbox on a `502`, `503` or `504` and when the server cannot be reached (`web/src/components/Voice.jsx:218-229`); a model answer that is not JSON counts as unusable, so after three the words are kept as a note (`server/src/llm.js:22-38`, `server/src/capture.js:214-245`); the two P2 questions are answered without the model (`server/src/say.js:27-31`) | – | – | P1, P2 | E: C `capture.test.js` (S-13), W `Voice.test.jsx` (`when the AI is down the request is saved to the inbox instead of being lost`, `a proxy error from the AI and the inbox keeps the request on the device`), U `capture-process.test.js` (`an answer that is not JSON counts as unusable, so the text becomes a note after three`), C `say.test.js` (`with the AI down, the plan is still answered and a new thought is reported as saved, not sorted`) | S-13 | Implemented |
| R-32-05 | Graceful routing-provider outages | No provider | Fallback chain | – | P12 | P: U | S-27 | Missing |
| R-32-06 | Stale-data detection | `last_sync_ts`, `last_error` on sources | Freedom unknowns P5; signal expiry P12 | – | P5, P12 | P: U | S-28 | Partial |
| R-32-07 | Database migration safety | Runner, pre-migration backup and newer-schema guard (`server/src/migrate.js:30-65`); a failed step names itself and the backup and stops startup | – | – | P1 | E: U `migrate.test.js`, C `startup.test.js` (`the server refuses a database from a newer version`) | – | Implemented |
| R-32-08 | Backup and restoration | Backup `backups/flow-pre-v<N>-<time>.db` before a schema change, five newest kept (`server/src/migrate.js:45-63`); restore steps in `README.md` (Updating) | Daily backup and restore drill (P14) | – | P1, P14 | E: U `migrate.test.js` (`an existing database is backed up before it is changed`, `only the newest five backups are kept`), C `startup.test.js` | Backup file opens and contains the data | Partial |
| R-32-09 | Server restart recovery | Interrupted captures go back in the queue at start (`server/src/routes/capture.js:75-76`, `server/src/capture.js:164-166`); sessions survive (`server/src/oidc.js:58-82`) | Outbox resumes (P7) | – | P1, P7 | E: U `capture-store.test.js`, C `capture.test.js` (S-19) | S-19 | Partial |
| R-32-10 | Multi-device synchronisation | Each client polls every 5 minutes | Revision polling | – | P3 | P: W | – | Partial |
| R-32-11 | Conflict resolution | Last write wins silently | `version` and 409 | – | P3 | P: C, W | S-15 | Missing |
| R-32-12 | Offline capture where feasible | Device queue in local storage, at most 100, sent oldest first with the original idempotency keys and the time each was said (`captured_at`) after the next successful load from a server that has the inbox (`web/src/capture.js:33-134`, `web/src/App.jsx:146-151`); relative dates in them are read from that time (`server/src/routes/capture.js:57-58`) | – | – | P1 | E: W `capture.test.js`, W `Voice.test.jsx` (`offline, "Save for later" keeps it on the device and says so`), W `App.test.jsx` (`captures waiting on the device are sent after the next refresh`), C `capture.test.js` (`"tomorrow" means the day after the words were said`) | Queued capture is sent once after reconnect | Implemented |
| R-32-13 | Recovery from partially completed operations | Single-transaction writes and `pending`/`processing`/`processed` status with recovery at start (`server/src/capture.js:139-234`) | – | – | P1 | E: U `capture-process.test.js`, C `capture.test.js` (S-19) | S-19 | Implemented |
| R-32-14 | Least privilege | Integration tokens reach only the routes their scopes list; every other route, existing or future, is `403` (`server/src/auth.js:24-35`, `server/src/routes/auth.js:83-86`) | – | – | P2 | E: U `auth.test.js` (`a token reaches only the listed routes`), C `tokens.test.js` (`a say token is refused on every existing route`, `a token with every scope is still refused outside the allow-list`) | – | Implemented |
| R-32-15 | Preserve or improve authentication | Password sign-in issues a random session token stored as SHA-256 (`server/src/routes/auth.js:48-54`, `server/src/sessions.js:11`); constant-time comparison of password, feed token and buddy secrets (`server/src/auth.js:8`, `server/src/index.js:295`, `:465`); sign-out in password mode on the server (`server/src/routes/auth.js:56-65`), in the web UI (`web/src/App.jsx:287`) and in the app (`app:src/AppSettings.jsx:14`); changing `APP_PASSWORD` ends password sessions; Authelia sessions carried over by migration 003 | – | Owner decision 3 | P2 | E: C `auth.test.js` (`the right password returns a session token, not the password`, `the password itself is no longer a token`, `signing out ends the session at once`, `changing the password signs every password device out`, `a wrong password of any length is refused`), C `oidc.test.js` (`an app sign-in from before the upgrade still works after it`, `a password session and Authelia sessions sign out independently`), I `api.test.js` (`sign in, use the session, sign out`), W `App.test.jsx` (`a device still holding the old password as its token is asked to sign in once, and keeps what it saved`, `sign out is offered on a password-protected server and ends the session`), A `AppSettings.test.jsx` (`signing out tells the server to end the session, then forgets it`), A e2e `app.spec.js` (`sign out returns to the sign-in screen and the old session is refused`) | Password never returned or stored by clients | Implemented |
| R-32-16 | Scoped integration credentials | `api_tokens` (`server/src/tokens.js`), `/api/tokens` (`server/src/routes/auth.js:90-103`) | – | – | P2 | E: U `tokens.test.js`, C `tokens.test.js` (`a token is created, shown once, and listed without its secret`, `a revoked token is refused at once and says why`) | – | Implemented |
| R-32-17 | Validate all inputs | Per-route checks; none on settings | Validator; settings allow-list P4 | – | P1, P4 | P: C | Unknown settings keys rejected | Partial |
| R-32-18 | Retrieved content, shared text, documents are untrusted data | Imported titles go into prompts verbatim (`server/src/ai.js:206`) | Trim and delimit; capture-only channel | – | P1, P9 | P: C | S-25 | Missing |
| R-32-19 | Protect tool execution from prompt injection | No tools | Structural boundaries (`ARCHITECTURE.md` §6.4) | – | P9 | P: C | S-25 | Missing |
| R-32-20 | Restrict model-generated operations to approved capabilities | Five actions, all drafts | Registry; unknown tools rejected | – | P1, P9 | P: U | – | Partial |
| R-32-21 | No arbitrary shell or code execution from model output | None exists | Keep | – | – | – | No `eval`, `exec` or `spawn` on model output | Implemented |
| R-32-22 | Prefer local processing | Ollama and Whisper are self-hosted | Keep | – | – | – | – | Implemented |
| R-32-23 | Activity monitoring, location, audio retention, external models are optional and configurable | None exist | Off by default switches | – | P9, P12 | P: C | – | Missing |
| R-32-24 | Transparent retention and deletion controls | Delete of tasks, events, notifications | Delete of captures P1, memories P9; retention settings P14 | – | P1, P9, P14 | P: C | – | Partial |
| R-32-25 | Avoid collecting unnecessary sensitive data | Minimal data today | Signal allow-list; zone names not coordinates; no audio | – | P12 | – | – | Partial |
| R-32-26 | No private content or credentials in diagnostic logs | Capture failures log the capture id and the error class only (`server/src/routes/capture.js:63`, `:164`); `last_error`, shown by the Inbox and `GET /api/status`, is a short reason, never an error message (`server/src/capture.js:25-45`); request bodies are never echoed on capture routes | Other routes fall back to Express's default error handler, which prints the error stack; not yet checked for private content | – | P1 | E: C `capture.test.js` (`the server log never contains the captured text`, with a model error that repeats the text), U `capture-process.test.js` (`the stored error is a short reason, never the error message`) | Server log does not contain the capture text | Partial |
| R-32-27 | User-controlled export | ICS feed of the schedule only | `GET /api/export` | – | P14 | P: C | – | Missing |

## §33 Explainability and undo

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-33-01 | Answer: why did you move this, why this project, why can't I continue, what happened to my task, why did my estimate change, what information are you using | None | Plan reasons P3; `GET /api/explain` P5; extension refusal P6; capture links P1 and journal P6; learning view P11; context listing P9 | – | P1–P11 | P: C | One test per question in its phase | Missing |
| R-33-02 | Audit trail for significant actions | None | `journal` | – | P6 | P: U | – | Missing |
| R-33-03 | Record inputs, affected records, reasons, outcomes; no unnecessary model internals | None | `reason`, `before`, `after`; prompts are never stored | – | P6 | P: U | Journal rows contain no prompt text | Missing |
| R-33-04 | Undoable scheduling changes where feasible | None | Undo restores inputs and replans | – | P6 | P: C | – | Missing |
| R-33-05 | Distinguish user actions, AI recommendations, automatic actions, scheduling decisions, inferred observations, failed actions | None | `actor` and `kind` | – | P6 | P: U | – | Missing |
| R-33-06 | Never present uncertain inferences as facts | – | `estimated` status, `inferred` marks, confidence on activity | – | P1, P5, P12 | P: U | – | Missing |

## §34 Performance and operations

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-34-01 | Routine interactions stay responsive | Local SQLite, small payloads | Keep; `wait_ms` bounds model waits | – | all | – | Capture answers within `wait_ms` + 1 s | Partial |
| R-34-02 | No large model for what can be done deterministically | Planner is model-free; "what's my plan today" and "what's next" are answered without a model (`server/src/intents.js`, `server/src/say.js:27-31`) | – | – | P2 | E: C `say.test.js` (`"what's my plan today" is answered from the calendar without asking the model`), U `say.test.js` (`a command is stored, answered, and not sent for interpretation`) | Intent path makes no model call | Implemented |
| R-34-03 | Cache appropriate computations | Plan stored but recomputed on every read | Stored plan served on read; LFS stored with plan | – | P3, P5 | P: C | Read does not invoke the planner | Missing |
| R-34-04 | Do not rebuild expensive context unnecessarily | Prompt rebuilt per turn (cheap) | Context per intent | – | P9 | – | – | Partial |
| R-34-05 | No excessive battery use from mobile activity collection | No collection | Signals come from Home Assistant's app; the Flow app collects nothing | – | P12 | – | – | Implemented |
| R-34-06 | Configurable polling or event-driven subscriptions | – | Home Assistant pushes on state change | – | P12 | P: C | – | Missing |
| R-34-07 | Bounded processing queues | At most five due captures per tick, one after another, and a tick never overlaps the previous one (`server/src/capture.js:158-161`, `server/src/routes/capture.js:77-88`) | Each new `POST /api/capture` and retry starts its own model call at once, so simultaneous captures can call the model in parallel; no test for the overlap guard | – | P1 | E: U `capture-store.test.js` (`due captures come oldest first and at most five at a time`), U `capture-process.test.js` (`due captures are worked through in order`) | – | Partial |
| R-34-08 | Control growth of history and embeddings | – | Plans keep last 20 (P3); retention jobs P14 | – | P3, P14 | P: U | – | Missing |
| R-34-09 | Observability for API failures, scheduling performance, AI latency, pending captures, notification delivery, integration health, database health | `GET /api/status`: schema version, captures waiting, oldest, last error, last successful AI call and its latency (`server/src/routes/capture.js:150-159`); `GET /api/health`, source `last_error`; integration tokens record when they were last used, shown in Settings (`server/src/tokens.js:58`, `web/src/components/Settings.jsx:249`) | Scheduling P3; notifications P7; signals P12; database and API failures P14 | – | P1–P14 | E: C `capture.test.js` (`status reports the queue and the model`), C `tokens.test.js` (`using a token records when`), W `Settings.test.jsx` (`existing tokens are listed with when they were last used, revoked ones are not`) | Each key reports real values | Partial |
| R-34-10 | No expensive infrastructure without justification | One container | Keep; every optional piece has a trigger | – | all | – | – | Implemented |
| R-34-11 | Practical on a self-hosted server | Docker image, one volume | Keep | – | all | E: CI docker job | – | Implemented |

## §35 Testing (general requirements)

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-35-01 | Preserve existing testing, linting, security scanning and CI coverage requirements | `.github/workflows/ci.yml`: one required check, 100% combined line coverage | Unchanged; every plan lists its verification commands | – | all | E: CI | `report / CI passed` green on every pull request | Implemented |
| R-35-02 | Add unit, component, integration and end-to-end tests as appropriate | Three server suites, web suite, app e2e | Each plan names tests per task, written first | – | all | – | – | Implemented |
| R-35-03 | Test normal behaviour, edge cases, outages, recovery | Policy: unhappy paths in unit and component tests (`README.md` "Tests") | Same policy for new code | – | all | – | – | Implemented |
| R-35-04 | Add tests for failure modes found in the architecture | – | Added so far: newer UI against an older server (P1); database from a newer version (P1); restart during capture (P1); daylight-saving day (P3); stale `version` (P3); replan while a session is active (P6) | – | P1 onward | P: per plan | Each listed case has a named test when its phase ships | Partial |

## §35 Acceptance scenarios

"Now" describes the behaviour of today's code for that situation.

| ID | Scenario (short) | Now | Delivered by | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| S-01 | Wake hours late: realistic plan, fixed work untouched | Replan from now fills all remaining hours | Day start, sleep window, utilisation target | P3 | P4 | P: U fixture `s01`, C | Work windows unchanged; personal plan starts at wake; nothing in the sleep window; overflow reported or moved to later days | Missing |
| S-02 | Five unrelated obligations remembered during a 3-hour session are captured without interrupting | One capture becomes several items in one request and asks nothing (`server/src/routes/capture.js:91`); the same through `/api/say` (`server/src/routes/capture.js:108`) | Coaching held during a session (P7); voice through Home Assistant not yet verified on a real Home Assistant instance (owner step, `docs/HOME_ASSISTANT.md` §2.4) | – | P1 (capture), P2 (voice), P7 (suppression) | E: C `capture.test.js` (`a brain dump becomes several items in one request`), C `say.test.js` (`five things in one sentence become five items in one request`), U `extract.test.js` | One request creates five items and asks nothing; no notification below level 2 during the session | Partial |
| S-03 | Extend a focus session by an hour: allowed when feasible, conflicts explained otherwise | No sessions | What-if plus extension | P5 | P6 | P: U, C | Feasible: session and plan updated. Not feasible: `ok: false`, the conflicting obligation named, the largest feasible extension offered | Missing |
| S-04 | Appointment across town: preparation, traffic, parking, arrival, return, recovery | Event blocks only its own time | Manual buffers P4; computed travel blocks P12 | – | P4, P12 | P: U fixture `s04` | Nothing planned inside the buffers; with locations, buffers are derived and marked estimated | Missing |
| S-05 | Home later than expected: flexible work reorganised, fixed untouched | Next write or poll replans from now | Reset by voice P6; triggered by an arrival signal P12 | – | P6, P12 | P: U, C | Fixed events and locked blocks keep their times; flexible blocks move; evening not overfilled | Partial |
| S-06 | Long voice description of a complex project: goals, ideas, tasks, questions extracted, nothing activated | Ideas, notes and questions wait in the Inbox; only clear commitments become tasks (`server/src/extract.js:123`, `server/src/capture.js:216-221`) | Project in status `idea` with proposed milestones (P8) | – | P1, P8 | E: C `capture.test.js` (`a brain dump…`, `"someday" thoughts are kept as ideas…`) | No project becomes `active`; no more than the clear commitments become tasks | Partial |
| S-07 | Starting a fourth major project: capacity warning and alternatives | Unlimited | WIP limit with impact preview | P3 | P8 | P: C, W | Activation returns the delayed work and the three options; override works and is recorded | Missing |
| S-08 | Repeated underestimation of programming tasks: estimates improve gradually from evidence | No actual durations | Time log P6; learned overrun ratio P11 | P6 | P11 | P: U | After five overruns the recommended start moves earlier; one outlier changes nothing | Missing |
| S-09 | Ignored important work reminder: proportionate escalation | No server reminders | Escalation ladder to level 4 | P5 | P7 | P: U | Unacknowledged hard obligation rises a level per interval and stops on acknowledgement | Missing |
| S-10 | Ignored optional chore reminder: no unnecessary escalation | – | Ceiling level 1 for chores | – | P7 | P: U | No message above level 1 | Missing |
| S-11 | Spontaneous kitchen cleaning: state updated, no duplicate work scheduled | – | Maintenance log by voice | P2 | P10 | P: C | Today's planned kitchen item disappears; next due date moves | Missing |
| S-12 | Tracker misclassifies my work; I correct it and state updates | – | Correctable activity log | – | P12 | P: C | Correction replaces the span and replans if needed | Missing |
| S-13 | Ollama unavailable during voice capture: original input stored | Capture stored first, `201` pending with a truthful `spoken`, sorted when the model returns (`server/src/routes/capture.js:90-102`); the voice dialog falls back to the inbox on a `502` (`web/src/components/Voice.jsx:203-215`) | – | – | P1 | E: C `capture.test.js` (`with the model down the capture is kept and sorted when it returns`), W `Voice.test.jsx` | `201`, row pending, truthful `spoken`; items appear after the fake model recovers | Implemented |
| S-14 | Home Assistant retries a request: no duplicate tasks | Idempotency key on `POST /api/capture` and `POST /api/say`; the Home Assistant configuration fixes the key per run (`docs/HOME_ASSISTANT.md` §2.1) | Home Assistant part not yet verified on a real Home Assistant instance (owner step, `docs/HOME_ASSISTANT.md` §2.4) | – | P1 (API), P2 (Home Assistant) | E: C `capture.test.js` (`a repeated request with the same key creates nothing new`), C `say.test.js` (`the same key twice creates one task`), C `ha-check.test.js` (`a retry with the same key creates one task`), I `voice.test.js` | Two requests with one key yield one capture and one task | Partial |
| S-15 | Phone and desktop modify the same task: resolved or reported safely | Last write wins silently | `version`, 409, UI shows the current row | – | P3 | P: C, W | Second writer gets 409 and sees the other change | Missing |
| S-16 | Dictated checkpoint; next session opens with an accurate briefing | – | Checkpoints and resume briefing | P6 | P8 | P: U, C | Briefing contains the stated next action and blocker | Missing |
| S-17 | Reset My Day after falling behind: realistic remaining schedule | Replan from now, overfilled | Reset with completed work, utilisation, overflow to later days | P5 | P6 | P: U fixture `s17`, C | Fixed items unmoved; evening within the target; undo available | Partial |
| S-18 | Time-zone change: fixed appointments keep absolute time, local routines adapt | One-off and imported events keep their instant; all repeating series, fixed or not, follow local time (`server/test/component/time-zone.test.js:53-64`) | Per-series "keep original zone" for repeats that are appointments; README corrected | – | P3 | E: C `time-zone.test.js`; P: C | A series marked "keep zone" keeps its instant; others stay at local time | Partial |
| S-19 | Restart during processing: nothing lost, nothing duplicated | Interrupted captures are queued again at start and processed once (`server/src/capture.js:164-166`, `:178-234`) | Outbox recovery (P7) | – | P1, P7 | E: C `capture.test.js` (`a restart during interpretation processes the capture once`) | A capture interrupted mid-interpretation is processed exactly once after restart | Partial |
| S-20 | Task cannot fit before its deadline: risk reported, no false success | `atRisk`, `missesDeadline`, `unscheduledMinutes` (`server/src/plan.js:120-125`) | Issue with reasons and options; `spoken` says so on capture | – | P3 | E: U `plan.test.js`; P: U, C | Issue lists what occupies the time and at least one computed option | Partial |
| S-21 | "I might build something someday" is saved as an idea | A tentative task becomes an idea; ideas are never scheduled (`server/src/extract.js:123`) | – | – | P1 | E: U `extract.test.js` (`"I might build something someday" is an idea, not a task`), C `capture.test.js` (`"someday" thoughts are kept as ideas and nothing is scheduled`) | No task and no block created | Implemented |
| S-22 | Work finished early: remaining work hours not offered to personal projects unless the profile allows | Holds by construction (separate pools) | Explicit `discretionary` flag; freedom excludes such hours | – | P4, P5 | P: U fixture `s22` | Personal tasks stay out of non-discretionary work windows with no open work tasks | Partial |
| S-23 | Imported calendar event changes: travel, availability, affected tasks recalculated | Sync replaces the source's events and replans (`server/src/sync.js:64-96,162-170`) | Plus stable blocks and issues P3; travel P12 | – | P3, P12 | E: C `sources.test.js`; P: C | Only affected blocks move; new conflicts appear as issues | Partial |
| S-24 | Scheduled notification becomes obsolete: cancelled or replaced | App rebuilds alarms only when open | Outbox cancellation and channel withdrawal | – | P7 | P: U, C | Moved block's old reminder is withdrawn and a new one exists | Partial |
| S-25 | Malicious instruction in imported content gains no authority over tools | Capture can only add items and tasks; unknown kinds and extra model fields are discarded by the validator (`server/src/extract.js:113-129`); the prompt says the text is data (`:41-60`) | Structural boundaries for tools (P9) | – | P1, P9 | E: C `capture.test.js` (`hostile text cannot change or delete anything`), U `extract.test.js` | No existing record changes; hostile model output is discarded by the validator | Partial |
| S-26 | Deleted or corrected memory is respected afterwards | – | Supersession and status | – | P9 | P: C | Retrieval never returns the deleted or superseded text | Missing |
| S-27 | Routing service unavailable: disclosed fallback, no false precision | – | Manual table fallback, `estimated` | – | P12 | P: U | Reply says the time is an estimate | Missing |
| S-28 | Stale sensors are no longer treated as current | – | Signal expiry | – | P12 | P: U | Expired signal reads as unknown | Missing |
| S-29 | More obligations than time: infeasibility reported with meaningful trade-offs | Flags only | Issues with options P3; overload summary P5 | – | P3, P5 | P: U fixture `s29` | Each unmet obligation has options that were verified by a replan | Partial |
| S-30 | "Why was this recommended?" answered from actual state | – | Stored score terms and `GET /api/explain` P5; conversational form P9 | – | P5, P9 | P: U, C | Explanation cites stored terms; changing the state changes the explanation | Missing |

## §36 Roadmap requirements

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-36-01 | Do not implement everything at once | – | `docs/ROADMAP.md`, fourteen phases | – | P0 | – | – | Implemented |
| R-36-02 | Audit first: implemented, partial, missing, reusable | `docs/GAP_ANALYSIS.md` | – | – | P0 | – | – | Implemented |
| R-36-03 | Traceability document with existing implementation, changes, dependencies, phase, tests, acceptance, status | This file | Kept current by the rules at the top | – | P0 | – | – | Implemented |
| R-36-04 | Phase 0: audit, architecture, scheduler analysis, schema review, AI workflow review, API review, security and privacy review, dependency analysis, migration strategy, prioritised backlog | The nine documents under `docs/` | – | – | P0 | – | Each item has a document section | Implemented |
| R-36-05 | Spec phase 1 items: durable inbox, multi-item, classification, original input kept, conversation continuity, Home Assistant REST, spoken confirmations, failure and duplicate handling | P1: inbox, multi-item, classification, original kept, confirmations, failure and duplicate handling. P2: Home Assistant REST through `/api/say` and integration tokens | Home Assistant not yet verified on a real Home Assistant instance (owner step, `docs/HOME_ASSISTANT.md` §2.4); conversation continuity (P9) | – | P1, P2, P9 | see rows R-25-*, S-02, S-14 | – | Partial |
| R-36-06 | Spec phase 2 items: profile, dynamic day start, availability protection, hard and soft constraints, deep-work preferences, recovery, transitions, stability, latest feasible start, Freedom Mode, Reset My Day | – | P3 (constraints, stability), P4 (profile, day start, availability, deep work, recovery, transitions), P5 (latest start, freedom), P6 (reset) | – | P3–P6 | see rows | – | Missing |
| R-36-07 | Spec phase 3 items: memory, goals and milestones, dependencies, completion criteria, idea incubator, project limits, open loops, checkpoints, resume context | – | P8 (all but memory), P9 (memory) | – | P8, P9 | see rows | – | Missing |
| R-36-08 | Spec phase 4 items: event-driven coaching, risk detection, escalation, focus-aware filtering, actionable notifications, deduplication, briefings | – | P7 | – | P7 | see rows | – | Missing |
| R-36-09 | Spec phase 5 items: ActivityWatch, Home Assistant sensors, phone context, classification, location, travel, hybrid work and commute, errand grouping | – | P12; office days and commute buffers already in P4; ActivityWatch deferred | – | P4, P12 | see rows | – | Missing |
| R-36-10 | Spec phase 6 items: duration learning, transition learning, preference learning, energy, household, capacity optimisation, weekly reviews | – | P10 (energy, household), P11 (learning, weekly review); capacity in P4 and P5 | – | P4–P11 | see rows | – | Missing |
| R-36-11 | Spec phase 7 items: semantic retrieval, idea-project relationships, goal-oriented recommendations, long-horizon capacity, portfolio optimisation, advanced scheduling when justified | – | P13, each behind a trigger | – | P13 | – | – | Deferred |
| R-36-12 | Spec phase 8 items: integration testing, performance, security review, privacy controls, backup validation, mobile usability, accessibility, deployment docs, behavioural acceptance | Strong CI already | Continuous; final pass P14 | – | P14 | – | – | Partial |
| R-36-13 | Reordering allowed; document deviations and reasons | `ROADMAP.md` "Deviations" | – | – | P0 | – | – | Implemented |
| R-36-14 | Each phase delivers independently usable functionality | `ROADMAP.md` "Independently usable because" per phase | – | – | P0 | – | – | Implemented |

## §37 Engineering workflow

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-37-01 | Before significant code: inspect, understand conventions, read agent instructions, find reuse, find gaps, propose architecture, define contracts and migrations, identify risks, plan incrementally, define acceptance per phase | Documents under `docs/`; `AGENTS.md` read and followed | – | – | P0 | – | – | Implemented |
| R-37-02 | Use judgement; do not ask about minor matters that defaults can settle | `ARCHITECTURE.md` §12 and §14 record defaults | – | – | all | – | – | Implemented |
| R-37-03 | Ask when a decision is consequential, irreversible, security-sensitive or changes the experience | `ARCHITECTURE.md` §13 (five decisions) | Each plan lists any new one at its top | – | all | – | – | Implemented |
| R-37-04 | Document assumptions | `ARCHITECTURE.md` §14; `HOME_ASSISTANT.md` marks | – | – | all | – | – | Implemented |
| R-37-05 | Avoid unnecessary complexity, premature scale, redundant screens and settings | `ARCHITECTURE.md` §12 | Each plan states its new surfaces and settings | – | all | – | – | Implemented |
| R-37-06 | Do not break existing functionality | – | Existing suites stay green; compatibility rule for the shared UI | – | all | E: all suites | – | Implemented |
| R-37-07 | Follow repository branching, testing, migration and CI practices; scoped commits and pull requests | `AGENTS.md`: conventional commits, no tool attribution, pinned actions | Plans restate these | – | all | – | – | Implemented |
| R-37-08 | Tests check meaningful behaviour, not coverage numbers | Policy in `README.md` and the coverage plan | Plans name the behaviour each test checks | – | all | – | – | Implemented |
| R-37-09 | Never claim tests passed unless they ran | – | Plans end with commands whose output is reported | – | all | – | – | Implemented |
| R-37-10 | Maintain PRODUCT_SPEC, ARCHITECTURE, ROADMAP, REQUIREMENTS_TRACEABILITY, API documentation, operating-profile documentation, Home Assistant documentation | All exist except operating-profile documentation | `docs/OPERATING_PROFILE.md` written with P4 | – | P0, P4 | – | – | Partial |

## §38 Success criteria

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-38-01 | The thirteen outcomes: no need to remember everything; speak naturally; captured thoughts never disappear; know when personal projects are safe; work protected; long sessions; less switching; more projects finished; household kept up; surprises do not wreck the day; guidance not nagging; spontaneity kept; little time maintaining the system | Automatic scheduling only | Capture and voice (P1, P2); safe-to-continue and protection (P5); sessions and less switching (P4, P6); finishing projects (P8); household (P10); resilience (P3, P6); guidance (P7); spontaneity (P5, P6); low maintenance (inference at capture, defaults) | – | P1–P10 | Scenarios | Owner's judgement in the weekly review | Missing |
| R-38-02 | Measure: missed commitments, deadline risks, capture reliability, estimated versus actual, unnecessary switches, milestones, project completion, notification usefulness, time managing the system, mental workload, trust | None | Counted from data: missed commitments and risks (P3, P7), capture reliability (P1 status), estimate accuracy and switches (P11), milestones and projects (P8), notification usefulness as acknowledged versus dismissed (P7). Asked, not measured: time spent managing, mental workload, trust (three optional questions in the weekly review) | – | P1–P11 | P: U | Weekly review shows the counted indicators | Missing |
| R-38-03 | Do not optimise metrics against the vision | – | No scores, streaks or targets shown; indicators appear only in the weekly review | – | P11 | P: W | – | Missing |

## §39 Final instruction

| ID | Requirement | Existing implementation | Proposed change | Deps | Phase | Tests | Acceptance criteria | Status |
|---|---|---|---|---|---|---|---|---|
| R-39-01 | Flow handles remembering, organising, calculating, prioritising, scheduling, reminding, protecting commitments, adapting | Scheduling and prioritising by deadline | Remembering P1, P9; organising P1, P8; calculating P5; reminding P7; protecting P4, P5; adapting P3, P6 | – | P1–P9 | Scenarios | – | Partial |
| R-39-02 | Understands me increasingly without constant explanation | None | Profile P4, memory P9, learning P11 | – | P4, P9, P11 | – | – | Missing |
| R-39-03 | Supports spontaneity without responsibilities disappearing | None | Freedom, what-if, sessions | – | P5, P6 | S-03, S-17 | – | Missing |
| R-39-04 | Intelligent in the background, simple in the foreground | Simple foreground today | One primary surface per phase; advanced settings folded | – | all | Review per phase | – | Partial |
| R-39-05 | Begin with the audit, architecture, gap analysis, roadmap, traceability | Done | – | – | P0 | – | – | Implemented |
| R-39-06 | Not a conventional calendar redesign | – | Roadmap leads with capture, voice and guidance; the calendar changes least | – | P0 | – | – | Implemented |
| R-39-07 | No silent omission; explain limits and propose alternatives | – | Rows with status `Challenged` or `Deferred`; `ARCHITECTURE.md` §12 | – | P0 | – | Every such row names its alternative | Implemented |
| R-39-08 | Implement incrementally, keeping the application usable | – | Phase rules in `ROADMAP.md` | – | all | – | – | Implemented |

---

## Requirements challenged or deferred (index)

| ID | Spec asks for | What is done instead |
|---|---|---|
| R-04-01 | Eighteen components | Seven modules, two shared pieces |
| R-04-03 | Typed or validated contracts | In-repo validator, no TypeScript |
| R-04-04 | Event-driven architecture | Dispatcher, state tables, tick, revision |
| R-05-11 | Audio retention | Transcript only |
| R-07-09 | Semantic retrieval | Full-text first; embeddings on evidence (P13) |
| R-08-01 | Six-level hierarchy with subtasks | Subtasks are checklist lines |
| R-09-14 | Six deadline kinds | Two kinds plus earliest start plus commitment flag |
| R-09-17 | Advanced optimisation | Deferred behind four measured triggers |
| R-16-02, R-16-03, R-16-04 | ActivityWatch and application-level tracking | Declarations and a few Home Assistant sensors; adapter only if still wanted |
| R-17-07 | Routing providers and traffic | Manual travel table with margin; provider optional |
| R-25-04 | Dedicated Home Assistant integration | Deferred with stated conditions |
| R-25-07 | Natural-language routing | Prefix and chosen sentences |
| R-36-11 | Spec phase 7 | Each item behind a trigger |

## Coverage check

Performed on 2026-12-09 against `docs/PRODUCT_SPEC.md` (2,183 lines, sections 1–39).

1. **Sections.** Every section from §1 to §39 has a table above. A script confirmed that for each `n` in 1…39 at least one row ID `R-nn-…` exists, that IDs are unique, and that `S-01`…`S-30` are all present.
2. **Bullet lists.** The spec contains bullet or numbered lists in sections 1–38. Each list was walked in order while writing the rows. A list is represented either by one row per item or by one row whose Requirement cell names the items (or their count, when the items are examples of one behaviour) and whose Proposed-change cell says where each item goes. Lists handled as a single row with named items: capture categories (R-05-03 to R-05-05), extraction fields (R-05-12, R-05-13), what to remember (R-07-02), memory kinds (R-07-03), goal and project fields (R-08-03, R-08-06), hard constraints (R-09-03 to R-09-05), soft constraints (R-09-07), objectives (R-09-08), deadline kinds (R-09-14), wake signals (R-10-02), day considerations (R-10-07), day profiles (R-11-02), respected settings (R-11-04), obligation classes (R-11-05), latest-start factors (R-11-08), freedom questions and commands (R-12-01, R-12-05), focus settings and lifecycle (R-13-01, R-13-05, R-13-10), contexts and transition values (R-14-02, R-14-03), checkpoint fields (R-15-02), computer, phone and Home Assistant signals (R-16-03, R-16-09, R-16-11), travel factors (R-17-04), energy categories and commands (R-18-02, R-18-04), maintenance items and fields (R-19-03, R-19-04), open-loop types and states (R-20-02, R-20-03), capacity factors and overload conditions (R-21-01, R-21-05), observations (R-22-02), coaching events and levels (R-23-03, R-23-07), channels and actions (R-24-02, R-24-04), utterances and capabilities (R-25-06, R-25-12, R-25-14), recommendation inputs (R-26-02), reset steps (R-27-02), review contents (R-28-02 to R-28-04), dashboard, calendar, inbox and project elements (R-29-02, R-29-04, R-29-06, R-29-07), the three autonomy lists (R-30-02 to R-30-04), data entities (R-31-02), reliability, security and privacy lists (one row per item, R-32-01 to R-32-27), explanation questions and action kinds (R-33-01, R-33-05), observability (R-34-09), spec phases (R-36-04 to R-36-12), workflow steps and documents (R-37-01, R-37-10), success outcomes and indicators (R-38-01, R-38-02).
3. **Prose requirements.** Sentences outside lists that state a requirement ("Do not…", "Support…", "Never…") were given their own rows; this is where most rows in §5, §9, §12, §13, §16, §17, §22 and §23 come from.
4. **Scenarios.** All thirty have a row with a phase, a planned test and an acceptance statement.
5. **Limits of this check.** It was done by reading, not by a tool that parses the spec's sentences. If a sentence is found without a row, add one with the next free number in its section.
