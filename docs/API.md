# API contracts for new and changed endpoints

Existing endpoints are documented in `README.md` and stay as they are unless listed under "Changed". Contracts marked **firm** are implemented by the named phase's plan exactly as written. Contracts marked **provisional** fix the shape and intent; the phase's own plan may refine field names and must then update this file.

All paths are under `/api`. JSON in and out. Times are epoch milliseconds unless a field name ends in `_day` (`YYYY-MM-DD`, in the planning time zone).

## 1. Conventions

### 1.1 Authentication and scopes

| Credential | Sent as | Scope |
|---|---|---|
| Session token from `POST /api/auth/login` (password) or from the app's Authelia sign-in | `x-auth-token` | Full |
| Browser OIDC session | Cookie, with the existing origin check on writes | Full |
| Integration token | `Authorization: Bearer flow_…` | Only the routes its scopes list (table below) |
| No authentication configured | – | Full (existing behaviour) |

The password itself is not a credential: it is sent only to `POST /api/auth/login`, which answers with a random session token (stored by the server as a SHA-256 only). A device that still sends the password as `x-auth-token` gets `401 { "error": "Unauthorized" }` and signs in again. Password sessions are renewed while they are used and end after `SESSION_DAYS` (default 30; an empty value counts as not set) unused; signing out ends one at once, and starting the server with a changed or removed `APP_PASSWORD` ends all of them. Authelia sessions keep their fixed lifetime.

A request with an `Authorization` header starting with `Bearer` is judged by that header alone: a cookie or `x-auth-token` sent with it is never consulted. A malformed bearer header (`Bearer` with no token, or with more than one word) is not a live token, so it is the `401` below, never a fall-through to the session. A bearer value that is not a live integration token is `401 { "error": "Unauthorized", "code": "unauthorized", "spoken": "Flow did not accept this device. Its token may have been revoked." }`; a live token on a route its scopes do not list is `403 { "error": "This token is not allowed to do that", "code": "forbidden", "spoken": "This device is not allowed to do that in Flow." }`. `Authorization` is not in `Access-Control-Allow-Headers`: integration tokens are for servers such as Home Assistant, not for web pages.

What each scope reaches (exact method and path; anything else, including routes added later, is `403` for a token):

| Method | Path | Scope |
|---|---|---|
| `POST` | `/api/say` | `say` |
| `POST` | `/api/capture` | `capture` or `say` |
| `GET` | `/api/schedule` | `read` |
| `GET` | `/api/status` | `read` |
| `POST` | `/api/nudges/answer`, body `{ "action": "…" }` only (7b, §4f.3) | `notify` |
| `POST` | `/api/signals` (12b, §4m) | `signals` |

`signals` (12b, built) reaches `POST /api/signals` and nothing else: not `/api/say`, `/api/capture`, `/api/status`, `/api/schedule`, `/api/nudges/answer`, any `GET`, or the other three `/api/signals*` routes, which are for a full sign-in only (§4m.5). No other scope reaches any `/api/signals*` route. A token made before 12b with `signals` among its scopes needs no change. `notify` (7b) reaches only the relayed form of `POST /api/nudges/answer`: a body with `action` and nothing else, for a nudge Flow gave to Home Assistant; every other route is `403` for it, and any other body on that route is `400` (§4f.3). A `say` or `read` token is `403` on `POST /api/nudges/answer`. An integration token never has access to settings, tokens, memories, or deletion of anything.

`/api/health`, `/api/auth` and below, `/api/federation` and below, and `/api/feed/…` authenticate themselves or are public.

### 1.2 Errors

Existing routes return `{ "error": "message" }` with a 4xx or 5xx status. That stays valid. New routes add fields:

```json
{ "error": "Text is required", "code": "invalid_request", "fields": { "text": "required" }, "spoken": "I didn't catch anything to save." }
```

| Status | `code` | When |
|---|---|---|
| 400 | `invalid_request` | Body fails validation; `fields` names what |
| 401 | `unauthorized` | Missing or invalid credential |
| 403 | `forbidden` | Valid credential, insufficient scope, or failed origin check |
| 404 | `not_found` | |
| 409 | `conflict` | Stale `version`, or a state that does not allow the action (item already applied); body includes `current` |
| 422 | `needs_input` | Understood but cannot proceed without more information |
| 429 | `rate_limited` | Existing limiter |
| 502 | `upstream_unavailable` | A model or outside service failed and nothing useful could be done. **Never returned by capture**, which succeeds as soon as the text is stored |
| 503 | `unavailable` | Server starting or migrating |

`spoken` is present on errors from voice-facing endpoints so a voice client always has something to say.

### 1.3 The reply envelope

Every voice-facing endpoint (`/capture`, `/say`, and the action endpoints Home Assistant calls) returns this shape. Fields that do not apply are present with empty values so templates never fail on a missing key.

```json
{
  "ok": true,
  "spoken": "Saved. I added two tasks and kept one idea in your inbox.",
  "capture": { "id": "9f2c…", "status": "processed", "duplicate": false },
  "conversation_id": null,
  "results": [
    { "type": "task", "id": "a1b2…", "action": "created", "title": "Order an Ethernet cable" },
    { "type": "capture_item", "id": "c3d4…", "action": "stored", "kind": "idea", "title": "Local AI system connected to Home Assistant" }
  ],
  "schedule_changes": { "plan_id": null, "moved_minutes": 0, "issues": [] },
  "follow_up": null,
  "warnings": [],
  "approval_required": null
}
```

| Field | Meaning |
|---|---|
| `ok` | The request was accepted and whatever `results` lists is committed. `ok: true` with a pending capture means "stored, not yet interpreted" |
| `spoken` | One to three short sentences, composed by the server from `results`. Safe to read aloud: no private detail beyond titles |
| `capture` | Present when the input was stored as a capture |
| `conversation_id` | From P9; `null` before |
| `results` | What was actually written or found. `action` is one of `created`, `updated`, `deleted`, `stored`, `found`, `none` |
| `schedule_changes` | From P3. For a processed capture that created tasks: `plan_id` is the current plan (as `planId` of `GET /api/schedule`), `moved_minutes` the minutes moved by the replan this capture caused (`0` when the current plan came from something else or is older than the capture), and `issues` those of the current plan (§4.1) that concern the tasks it created, nobody else's. Otherwise (no task created, not yet processed, a command) `{ "plan_id": null, "moved_minutes": 0, "issues": [] }` |
| `follow_up` | From 9a: a question Flow asked, `{ "question": "Which one?", "expects": "choice", "until": 1797430120000, "options": [{ "n": 1, "type": "task", "id": "t3", "title": "Report draft" }, …] }` (two or three options, oldest first; §3 point 6g). `spoken` asks the same question. The answer is the next sentence, from any device or token, sent to `/api/say` or `/api/capture` as any sentence is ("the first one", "the second one", "the third one", "number two", "2", the words of one option, or "never mind") before `until` (2 minutes). There is no `conversation_id`: one owner has one thread. Otherwise `null` |
| `warnings` | Strings such as "The AI model is unavailable; I'll sort this later." |
| `approval_required` | `{ "id": "…", "summary": "…", "expires_at": … }` when an action needs explicit confirmation; nothing was written for that action |

### 1.4 Idempotency

- What takes a key: `POST /api/capture` and `POST /api/say` accept `Idempotency-Key: <string up to 200 characters>` (or `idempotency_key` in the body, for clients that cannot set headers). These are the requests an integration resends (a phone shortcut, Home Assistant).
- Every `POST` an integration token can reach is safe to repeat, and a test sends each twice: `/api/capture` and `/api/say` by their key (and the 120-second rule below); `/api/nudges/answer` by the nudge it answers (a second answer to the same nudge is answered as already done and changes nothing); `/api/signals` by the reading (the same value from the same sensor is the same row).
- `PATCH` with `version` is safe to repeat (§4.2).
- The other creating `POST`s (a task, an event, a project, a memory and the rest) take no key: only Flow's own page and the app send them, and neither resends a request on its own. What would reopen this: a client that retries those requests without the owner asking.
- The first request with a key is processed and its outcome is tied to the key. A repeat with the same key returns the original outcome with status `200` and `duplicate: true`; nothing is created again.
- For captures (`/api/capture`, `/api/say`) a repeat is the same key **and** the same text (after trimming). Other text sent with a key already used is never dropped: it is stored as a new capture without the key and handled as any new request (`201`, or answered as a command), so a client whose key does not change between sentences loses nothing.
- A key that is empty, only spaces, or `None`, `null` or `undefined` (any case) — what a template renders for a missing value — counts as no key. A blank header falls back to `idempotency_key` in the body.
- Keys are remembered for as long as the row they created exists (captures keep theirs permanently, with a unique index).
- Captures additionally detect accidental repeats without a key: identical text from the same source within 120 seconds is treated as a duplicate.

### 1.5 Timeouts and retries for clients

- Clients should time out at 10 seconds and retry up to three times with the same idempotency key (1 s, 3 s, 10 s).
- Endpoints that involve a model accept `wait_ms` (0–8000). The server answers within that time with whatever is known, and finishes the work in the background.

---

## 2. P1: capture (firm)

### `POST /api/capture`

Stores text durably, then interprets it.

Request:

```json
{ "text": "I need to clean the kitchen later, and maybe someday build a weather station. Also order an Ethernet cable.",
  "source": "voice",
  "idempotency_key": "b7b1c0de-…",
  "wait_ms": 6000 }
```

| Field | Rules |
|---|---|
| `text` | Required string, 1–8,000 characters after trimming |
| `source` | Optional: `app`, `voice`, `share`, `assist_fallback`, `offline`, `api`, `home_assistant` (default `api`). Anything else is `400` |
| `idempotency_key` | Optional; header `Idempotency-Key` takes precedence |
| `wait_ms` | Optional integer 0–8000, default 0. How long to wait for interpretation before answering |
| `captured_at` | Optional: when the words were said, in milliseconds since 1970, for a capture a device kept while it could not send it. A whole number, at most five minutes ahead of the server's clock and at most a year old; anything else is `400`. Stored as the capture's `created_at`; relative dates ("tomorrow") are read from this time, in the planning time zone. Without it, the time the request arrives |

Behaviour, in this order:

1. Validate. Look up the idempotency key (a repeat only with the same text, see §1.4), then the 120-second duplicate rule. A duplicate returns `200` with the existing capture and `duplicate: true`.
2. Insert the `captures` row (`status = 'pending'`). From here the text cannot be lost.
3. Start interpretation. Wait up to `wait_ms`.
4. Answer `201` with the envelope.

Response `spoken` by outcome:

| Outcome when the answer is sent | `capture.status` | `spoken` (pattern) |
|---|---|---|
| Interpreted | `processed` | "Saved. I added 2 tasks and kept 1 idea in your inbox." |
| Still working | `pending` or `processing` | "Saved. I'll sort it out in a moment." |
| Model unreachable, timed out or failing | `pending` | "Saved. The AI is unavailable right now, so I'll sort it out when it's back." plus a warning |
| Deleted (by another request) while this one waited | `deleted` | "Saved, then deleted from your inbox." |
| Interpreted, and every item since dismissed (a repeat) | `processed` | "Saved. Nothing from it is left in your inbox." |

Dismissed items are not counted in `spoken`. A failure to write the result (`last_error` "could not save") is not reported as the AI being unavailable.

Errors: `400` (`text` missing, too long, bad `source`, bad `wait_ms`, over-long `idempotency_key`, bad `captured_at`), `401`. Never `502`. A `400` names every offending field in `fields` and carries `spoken`: "I didn't catch anything to save." (no text), "That was too long to save in one go." (too long), otherwise "I couldn't save that.". A body that is not valid JSON is `400` with `code: "invalid_request"` and no `fields`; the reply and the server log never repeat the body.

When every kept item is of one kind other than `task`, `spoken` names it ("kept 1 idea"); otherwise, and for clear tasks kept in the inbox because `capture.autoCreateTasks` is off, it says "item" ("Saved. I kept 1 item in your inbox."). When a task it created will end after its deadline (`health.missesDeadline`, or a `hard_deadline_miss` or `window_too_small` issue) one sentence follows: "Saved. I added 1 task. Tax return doesn't fit before its deadline." (several: "2 of them don't fit before their deadlines."). Otherwise, when one has minutes with no time planned (`unscheduledMinutes > 0`): "I couldn't find time for Paint the fence yet." (several: "2 of them have no time planned yet."). A task filed under a project that is not active, with no date, is said after that: "‘Flow’ is paused: Paint the fence is not planned." (§4g.1). Titles are cut to 80 characters.

Browsers and the app may send the `Idempotency-Key` header cross-origin (it is listed in `Access-Control-Allow-Headers`).

A capture sent with an integration token records that token's id (`captures.token_id`), so it can be traced to the device; the id is not part of the capture view.

### `GET /api/captures`

Query: `limit` (1–200, default 50), `status` (optional filter), `kind` (`command` lists the questions `/api/say` answered, such as "what's next"; anything else lists the inbox, which leaves commands out). `counts` are unchanged in meaning.

```json
{
  "captures": [
    { "id": "9f2c…", "text": "…", "source": "voice", "status": "processed", "attempts": 1,
      "last_error": null, "created_at": 1765300000000, "processed_at": 1765300004000,
      "items": [
        { "id": "c3d4…", "position": 0, "kind": "task", "title": "Clean the kitchen", "detail": "",
          "fields": { "priority": "medium", "duration_minutes": 30, "category": "personal", "deadline_ts": null, "inferred": ["duration_minutes", "priority", "category"] },
          "status": "applied", "entity": { "type": "task", "id": "a1b2…", "exists": true } }
      ] }
  ],
  "counts": { "pending": 0, "open_items": 2 }
}
```

Newest first. `entity.exists` is `false` when the linked task or event has since been deleted.

`last_error` is why the last attempt failed, as a short reason, never an error message (messages can quote the model's answer and through it the text): `model unreachable`, `model timed out`, `model failed` (the model server answered with an error), `model answer unreadable` (not JSON, or no item list; after three such answers the text is kept as one note), `could not save`. `null` once processed.

From P4 a task or idea may carry `context` in its `fields`: the kind of activity the model named (one of the kinds of §4a.5), listed in `inferred` unless the speaker said it; a kind Flow does not know is dropped, and no kind is the same as none. A task created from the item gets it; a capture never sets travel minutes.

The model's values are bounded before they are stored: a duration is at most 8 hours (480 minutes); a deadline, start or end must be a full local date and time (`YYYY-MM-DDTHH:MM`, seconds allowed, no zone) between a day before the capture and two years after it. Anything else counts as not given; the item is kept.

### `GET /api/captures/:id`

One capture in the same shape; `404` if unknown.

### `POST /api/captures/:id/retry`

For a capture that is not yet processed: tries interpretation now and answers `200` with the envelope. Body: optional `wait_ms` (integer 0–8000, default 6000; anything else is `400`). If the capture is already being interpreted (`processing`), nothing new starts and the envelope shows the current state. `409` (with `current`: the capture) if it is already processed; `404` if unknown.

### `DELETE /api/captures/:id`

Deletes the capture and its items. Tasks and events created from it are kept. `{ "ok": true }`; `404` if unknown.

### `POST /api/capture-items/:id/apply`

Turns an open item of kind `task`, `idea`, `note` or `question` into a task, using the item's fields and the same validation as `POST /api/tasks`. Optional body overrides any task field. If the project the item was matched to has since been deleted, the task is made without a project.

Response `200`: `{ "item": {…}, "task": {…}, "schedule": {…} }`. Errors: `404`; `409` if the item is not `open` (with `current`: the item); `400` for kind `event` (events are reviewed in the event form, then linked with the next endpoint) or when the resulting task fails validation (for example an unknown `priority` override).

### `PATCH /api/capture-items/:id`

```json
{ "status": "dismissed" }
{ "status": "open" }
{ "status": "applied", "entity_type": "event", "entity_id": "e5f6…" }
```

`applied` requires an existing event or task id. `open` clears the link; `dismissed` keeps it. Response: the item. Errors: `400`, `404`.

### `GET /api/status`

```json
{ "schema_version": 2,
  "captures": { "pending": 1, "oldest_pending_at": 1765300000000, "last_error": "model failed" },
  "ai": { "last_ok_at": 1765299000000, "last_latency_ms": 5400 } }
```

`captures.pending` counts captures not yet processed (`pending` or `processing`); `last_error` is the reason (see `GET /api/captures`) of the most recently failed one still waiting, or `null`. `ai.last_ok_at` and `ai.last_latency_ms` stay `null` until the first successful extraction since the server started.

From P3 it also has `plan`, the plan currently stored (every value `null` before the first plan):

```json
"plan": { "id": "…", "generated_at": 1765300000000, "reason": "task.changed", "duration_ms": 4, "moved_minutes": 0, "issues": 0 }
```

`reason` is why that plan was made (`task.changed`, `event.changed`, `settings.changed`, `calendar.synced`, `capture.processed`, `federation`, `startup`, `tick`, `retry`, `manual`, `block.locked`; from P4 also `day.profile`, `profile.changed`, `day.started`). `issues` is a count. A replan that changes nothing stores no plan, so these describe the last plan that changed something.

From P4 it also has `profile: { "version": 7, "day_shape": true }`: the operating profile's version and whether day shape is on (§4a.6).

From P7a it also has `nudges` (§4e.3).

From 9a it also has `memory: { "count": 12, "searches": 30, "misses": 4 }` (memories kept; searches said since the server started (by voice: `POST /api/say`, `/api/capture`; the page's `GET /api/memories?q=`, run as the owner types, is not counted), and how many found nothing; never a query's words) and `ai.address_local`: whether the configured model address is on the owner's network (`true`, `false`, or `null` with none; it gates nothing, §4i).

From 8a `plan` also has `events_not_held`: the timed events from now to the horizon that hold no time because the calendar marks them free or the owner declined them (§4e.6), or `0`.

Later phases add keys (`plan`, `notifications`, `integrations`). Clients must ignore unknown keys.

### Settings addition

`GET /api/settings` and `PUT /api/settings` gain `capture: { "autoCreateTasks": true }`. Only `true` or `false` changes it; any other value is ignored.

---

## 3. P2: voice front door and tokens (firm)

### `POST /api/say`

The single natural-language entry point for Home Assistant and any other voice surface. Scope `say`, or a full sign-in.

Request: `{ "text": "what's next", "source": "home_assistant", "device": "phone", "conversation_id": null, "idempotency_key": "…", "wait_ms": 5000 }`. The fields and their rules are those of `POST /api/capture`, except that `wait_ms` defaults to 5000. `device` and `conversation_id` are accepted and ignored whatever their type (`null` included); nothing uses them before P9.

Behaviour:

1. Validate (a `400` carries `spoken`, as for `/api/capture`). Match the sentence against the intent table below; matching is a pure function, so it happens before anything is stored.
2. Store the sentence as a capture, `kind = 'command'` (stored already processed, so it never waits for the AI) or `kind = 'capture'`. From here it cannot be lost. Idempotency and the 120-second repeat rule work as for `/api/capture`; the repeat rule also compares `kind`.
3. The stored row decides what is answered: a repeat (same key and same text, or the 120-second rule) is answered as what was stored first. A key reused with other text is a new sentence (§1.4): a thought after a command with the same key is captured, a command after a thought is answered.
4. A command is answered from the calendar as it is now, without a model: `200` with the envelope, `capture.status` `processed`, and `results: [{ "type": "answer", "action": "found", "topic": "plan_today" | "whats_next", "items": [{ "type": "task" | "event", "id", "title", "start_ts", "end_ts" }] }]`. `items` lists exactly the entries named in `spoken` plus those counted as "and N more". A repeated command answers again from the current plan and writes nothing new.
5. If the plan cannot be read: `500` with the full envelope, `ok: false`, `error: "Could not read the plan"`, `code: "internal"`, `spoken: "I couldn't read your plan just now."`. The sentence is already stored. For the questions of P5 (point 6a): `error: "Could not answer the question"`, `spoken: "I couldn't work that out just now."`.
6. From P4, `day_start` ("good morning", "I'm awake") is the one command that writes: it starts the day as `POST /api/day/start` does (§4a.7) with `source: "voice"`, then reads today's plan. `spoken` is `Good morning. Your day started at 10:40 AM.` followed by the sentences of `plan_today`; said again the same day, `Your day started at 10:40 AM.` followed by the same, and nothing is written. `results`: `[{ "type": "day", "action": "started" | "already_started", "day", "started_at" }, { "type": "answer", "action": "found", "topic": "plan_today", "items" }]`. `schedule_changes` gives `plan_id` (the plan now served), the minutes this start's replan moved (`0` when it moved nothing or the day had started) and `issues: []`. A `say` token may do this: one row per day, nothing from the speaker is stored in it. If the start cannot be written: `500` with the envelope, `error: "Could not start the day"`, `spoken: "I couldn't start your day just now."`; the sentence is already stored.
6a. From P5, six questions are answered from §4b, as the full sign-in reads it, and write nothing but the command row: `results: [{ "type": "answer", "action": "found", "topic", "items", "data" }]`. Every quoted title and every time in `spoken` is a field of `items` or `data`; no percentage or score is said. When the answer is an estimate (§4b `status`), `spoken` ends with one sentence that says why ("This is an estimate: 2 things you said are not sorted yet."). A `say` token may ask them all; it still reaches none of the routes of §4b.
   - `next_action`: `data: { next_action, freedom }` (§4b.1); `items`: the recommendation and its alternatives that are a task or an event (`start_ts` now, `end_ts` its `until`). "Start ‘Write report’ now. It should have been started by 2 PM. It is due on Friday at 12 PM. Instead, you could do ‘Expenses’." / a block of the plan that began before now: "Keep going on ‘Report’. It is planned now, until 5 PM." / "Nothing needs you until 4:15 PM." / "You are in ‘Dentist’ until 3 PM." / "These are working hours until 5 PM, and no work is planned." / with a block of the plan before they end: "These are working hours. Nothing is planned until ‘Review’ at 11 AM."
   - `freedom`: `data: { freedom, next_transition, current }`, `items: []`. "Yes. Nothing has to happen until 6:30 PM, when you need to leave for ‘Dinner’. But ‘Report’ is 90 minutes short for Friday at 12 PM." / free with nothing ending it today but bedtime (day shape off, it may run into tomorrow): "Yes. Nothing has to happen for the rest of today." / "No: these are working hours until 5 PM." / while a planned task runs: "You can keep going on ‘Report’ until 4:15 PM." A soft date that slips is never "short" or "behind": "It will be later than you meant, by 30 minutes."
   - `time_for`: `data`: the answer of `GET /api/freedom/check` (§4b.3) for the length said (digits or one to twelve, "half an hour", "an hour"; rounded up to the quarter hour, 15 to 720 minutes); "another" asks `span=after_current`. A length said anywhere in "do I have time to …" is the length asked ("do I have time to go out for two hours" checks two hours). A length outside 15 to 720 minutes is said with the limit used, before the answer: "The longest I can check is 12 hours. Yes, 12 hours fits. …" / "The shortest I can check is 15 minutes. …". `items`: what moves (`start_ts`: where it goes, or `null`; `end_ts: null`). "Yes, an hour fits. Nothing moves. I have not changed anything." / "Yes, but ‘Tax’ would miss tomorrow at 12 PM. I have not changed anything." / a soft date: "Yes, but ‘Paint’ would be later than you meant, by 60 minutes. …" / "No. ‘Report’ would miss Friday at 12 PM by 90 minutes. 45 minutes would fit. I have not changed anything."
   - `evening_off`: as `time_for` with `span=tonight`, its yes in one sentence: "Yes, you can take the evening off, and nothing moves. I have not changed anything." / "Yes, you can take the evening off: ‘Expenses’ moves to tomorrow at 9 AM. I have not changed anything."; when tonight is over: "The evening is already over." with `data: null`; on a day whose hours end with its work: "Your hours today have no evening after work."
   - `obligations`: `data: { obligations }` (the first three, §4b.2), the same in `items` (`start_ts`: the recommended start, `end_ts`: the date). "‘Report’ is due on Friday at 12 PM: start by Thursday at 4:15 PM. … and 2 more." / "Nothing with a date is open." A date that has passed is said "was due": "‘Tax’ was due yesterday at 12 PM: it is 30 minutes behind." A soft date is "meant to be done", and one that slips is later than meant, never short or behind: "‘Paint’ is meant to be done on Friday at 12 PM: it will be later than you meant, by 30 minutes." Asked "what is overdue" (or "past due"), only the open tasks whose date has passed are listed and said (never the word "overdue"); with none: "Nothing is past its date."
   - `why`: `data`: `GET /api/explain` (§4b.4) for the recommendation at that moment. "I recommended ‘Write report’. It should have been started by 2 PM. It is due on Friday at 12 PM."
6b. From P6, three commands change something, each as one act of whoever said it (`user`, or `integration:<token id>` for a token), linked to the sentence (`capture_id` of its journal line, §4c.1), and taken back by undo. No model is asked. `results: [{ "type": "answer", "action": "updated" | "created" | "none", "topic", "items", "data" }]`: `action` is `none` when nothing was changed. Every quoted title and time in `spoken` is a field of `items` or `data`; a refusal always says that nothing was changed; no word of blame. `schedule_changes` gives the plan now served and the minutes this act's replan moved. `data` never carries the plan itself (read `GET /api/schedule`).
   - `day_reset` ("reset my day", "replan my day", "reorganize the rest of my day", "plan today again"; not "reset", not "reset my password"): `POST /api/day/reset` (§4c.4); `data`: its reply without `schedule`. "I planned the rest of today again from 3 PM. Next: ‘Report’ until 5 PM. ‘Expenses’ and 1 more moved to tomorrow. ‘Tax return’ is 60 minutes short for Friday at 12 PM. Say ‘undo that’ to go back." ("Say ‘undo that’ to go back." only when something moved) / with nothing to change: "Today's plan already fits from now. Nothing moved." (`action: none`, no line written).
   - `time_off` ("clear my evening", "I'm taking tonight off", "take the evening off", "clear the next two hours", "I'm taking an hour off"; not "can I take tonight off", which stays the question `evening_off`): `POST /api/freedom/take` (§4c.5) with `span=tonight`, or the length said from now; **never `force`** — a hard date is never given up by voice. `data`: its reply without `schedule`. "Tonight is yours until 11:30 PM. Nothing moved." / "Tonight is yours until 11:30 PM. ‘Expenses’ moved to tomorrow at 9 AM. Say ‘undo that’ to go back." / a soft date: "… ‘Tax’ will be later than you meant, by 60 minutes. …" / refused: "I have not changed anything. ‘Report’ would miss Friday at 12 PM by 90 minutes. 75 minutes would fit." / "Tonight is already yours, until 11:30 PM. Nothing was changed." / "The evening is already over. Nothing was changed." / "Your hours today have no evening after work. Nothing was changed." A length outside 15 to 720 minutes is said with the limit used: "The longest I can take is 12 hours. …".
   - `undo` ("undo that", "undo my last change", "take that back", "undo what you just did", "I didn't mean that"; not "undo", not "take that back to the store"): takes back **the last thing said**, as `POST /api/journal/:id/undo` does (§4c.2): the act of the newest sentence spoken aloud (`source` `voice`, `home_assistant` or `assist_fallback`) in the last 15 minutes, chosen by when the sentence was said (a command: when it was carried out; a thought: when it was said, not when the model sorted it), never an undo itself. It never reaches past it: when that act cannot be taken back, nothing older is tried. Older things, and anything typed (in the app, shared, or sent with another `source`), are taken back in Changes. `data`: `{ journal, undone, notes }`, or for a refusal `{ journal_id, code, blocked? }`. "Took back: Planned the rest of today again from 3 PM." / when the plan could not be given back exactly, with the note: "Took back: ‘Report’ deleted. 2 things have new times." / "I could not take that back: ‘Report’ was changed after it. Nothing was changed." / "That was already taken back. Nothing was changed." / "Nothing you said in the last 15 minutes can be taken back. Nothing was changed."
   - **Once per sentence.** For `day_reset`, `time_off` and `day_start`: when the sentence is a repeat (point 3: the same key, or the same words within 120 seconds) and its act left a journal line that is not taken back, the act is not run again: "I did that a moment ago: planned the rest of today again from 3 PM. Nothing more was changed." with `results: [{ "type": "answer", "action": "none", "topic", "items": [], "data": { "journal": { "id", "summary" } } }]`, and no revision moves. Without such a line (nothing was changed, it failed, or it was taken back since), the command is carried out again. `undo` is not done once: said again, it takes back the newest thing said that still stands, and with nothing newer it answers "That was already taken back. Nothing was changed." (so a retried "undo that" never takes back two things).
   - **Said too long ago.** A command that changes something (these three and `day_start`) whose `captured_at` is more than 2 minutes before the server received it is not carried out: "That was said too long ago for me to act on it now. Nothing was changed." (`action: "none"`, `data: { captured_at }`). Questions are still answered. A command is the same sentence again when the server received the same words within 120 seconds by its own clock, whatever `captured_at` says.
   - If the act cannot be carried out: `500` with the envelope, `error: "Could not do that"`, `code: "internal"`, `spoken: "I couldn't do that just now. Nothing was changed."`; the sentence is stored and a journal line of kind `failure` with the verb (`day.reset`, `time.off`, `journal.undo`) is left.
   - A `say` token may say all three. It still reaches none of their routes (`POST /api/day/reset`, `POST /api/freedom/take`, `/api/journal`), and a sentence that asks to delete, edit or complete something is a thought, sorted as usual.
6c. From P6b, a focus session (§4d) by voice, under the rules of point 6b (one act of whoever said it, linked to the sentence; once per sentence; not carried out when said more than 2 minutes before it arrived; never `force`). `results: [{ "type": "answer", "action", "topic", "items", "data" }]`, `data`: the route's reply without `schedule`.
   - `focus_start` ("start focus", "start working", "I'm starting", "start working on X", "I want to work on X", "I'm working on X", "let me work on X"): `POST /api/focus/start`, with the task whose title is X (or holds X as whole words) when exactly one open task does; otherwise the sentence is a thought. Without a name: Today's next action. "Started ‘Report’ until 5 PM." (and "‘Tax’ is now short for Friday at 12 PM." / "‘Dentist’ starts at 4 PM." when so).
   - `focus_done` ("I'm done", "I'm finished", "that's done"), `focus_pause` ("pause focus", "back in a minute"), `focus_resume` ("I'm back", "back to work", "resume focus"), `focus_interrupt` ("something came up", "I was interrupted"), `focus_stop` ("stop focus", "I'm done for now"): the steps of §4d.2. "Marked ‘Report’ done after 50 minutes. Say ‘undo that’ if it isn't finished." / "Paused ‘Report’ at 3:10 PM." / "Back to ‘Report’ until 5 PM." / "Stopped ‘Report’ after 1 hour 5 minutes; 55 minutes are left." A sentence that could be a thought ("I'm done", "I'm back", "something came up", "back in a minute") is a command only while a session is open; otherwise it is kept as a thought. One that names the session ("stop focus", "pause the session", "resume focus") is always a command, and with none open answers "Nothing is running, so I changed nothing."
   - `focus_extend` ("give me another hour", "give me another 30 minutes", "can / could I have another hour (more)": only these `time_for` phrasings, never one with "off") only while a session runs; otherwise, and for "can I take another hour off" or "is there room for another hour", it is the question `time_for` as before, which writes nothing. "Done. You have until 5:30 PM. Nothing moved." / refused: "I have not changed anything. ‘Dentist’ is at 5 PM. 30 minutes would fit." A length outside 15 minutes to 4 hours: "I can add 15 minutes to 4 hours, in quarter hours. Nothing was changed." (a length between is rounded up to the quarter hour).
   - A start while another session runs says what it stopped first: "Stopped ‘Report’ after 25 minutes. Started ‘Slides’ until 5 PM."
   - Said again within 120 seconds, a focus sentence is answered from its line only when no focus step was taken since: "pause focus", "I'm back", "pause focus" is three steps. A sentence kept as a thought when nothing ran ("I'm done") and said again once a session is open is a command (the thought and the command are separate rows).
   - `undo` reaches a spoken start (within 15 minutes, before it was paused or extended), a spoken "I'm done" and a spoken extension. After a spoken pause, stop or interruption: "That is a record of time worked, so it stays. Nothing was changed.", and nothing older is tried.
   - A `say` token may say all of these; it reaches none of the routes of §4d.
6d. From P7b, nudges (§4e, §4f) and the day in brief by voice. The answers and quiet are acts under the rules of point 6b (one act of whoever said it, linked to the sentence; once per sentence; not carried out when said more than 2 minutes before it arrived); the reads write nothing but the command row. **The one** a short sentence answers is the newest nudge said with sound (level 1 or more, not quiet) in the last 15 minutes that is unanswered and not past its time. A sentence that is a command only in context is kept as a thought when there is no such nudge. Voice never forces, and a fixed date is let slip only by "let it slip" said to the nudge about it. `results: [{ "type": "answer", "action", "topic", "items", "data" }]`.
   - `nudges_read` ("anything I should know", "is there anything I should know", "what did I miss"): the unanswered said nudges of level 1 or more, highest first, at most two, each as its `detail`, then "And N more in Flow."; with none: "Nothing needs you right now." followed, when nothing more is owed today, by the `day_clear` sentence of §4f.6. `data: { nudges: [id…], more }`.
   - `nudge_repeat` ("what did you say", "say that again", "repeat that"): the one's `detail`; with none: "I have not said anything in the last 15 minutes." `nudge_why` ("why did you say that"; "why" alone, and "why that" unless a `next_action` question was asked since the one was said, in context): the one's `because` (§4e.3).
   - `nudge_not_now` ("not now", "later"), `nudge_ack` ("got it"), `nudge_let_slip` ("let it slip"), `nudge_start` ("start it", "start that", when the one offers Start): the answer of `POST /api/nudges/answer` with `via: "voice"`, its `said` spoken; `data: { nudge, verb, already, journal }`. "Let it slip" adds "Say ‘undo that’ to go back." "Not now" on a last call answers nothing: "This is the last moment for it. Say ‘let it slip’ to let the date go." "Got it" to one that does not offer OK says "OK." and answers nothing. Without the one (review L6) "not now", "later", "got it" and "let it slip" answer "I have not said anything in the last 15 minutes. Nothing was changed.", and "why" and "quiet" alone (no session open) "I have not said anything in the last 15 minutes." (topics `nudge_why`, `nudge_none`; `action: "none"`); none of them is kept as a thought (the sentence is stored as a command, as every command is). A longer sentence that starts with such a word ("later I need to call the plumber") is a thought. With the one, a verb it does not offer ("not now" on a nudge without it, "let it slip" on an up-next) is a thought; "start it" without the one is the P6b `focus_start`.
   - `quiet_on` ("be quiet", "do not disturb", "no interruptions", "quiet for two hours", "quiet until tomorrow (morning)"; "quiet" alone only in context, in a session, or said with "please"), `quiet_off` ("you can talk again", "quiet off", "end quiet"): `POST /api/nudges/quiet` with `{}` (until the end of the owner's day), `{ minutes }` or `{ off: true }`; `said` spoken; `data: { quiet_until, journal }`.
   - `brief_morning` ("brief me", "(give me) the / my / a (morning) briefing", "morning briefing", "what does today look like"), `brief_evening` ("how did today / the day / my day go", "evening review", "good night"): `GET /api/briefing` (§4f.6) as it reads now; its `spoken`; `data: { kind, lines, status }`.
   - A `say` token may say all of these. It still reaches none of the routes of §4e and §4f (`/api/nudges…`, `/api/briefing`).
6e. From 8a, projects and notes (§4g) by voice. The acts are under the rules of point 6b (one act of whoever said it, linked to the sentence; once per sentence, so a repeat is answered from its line and "undo that" reaches them; not carried out when said more than 2 minutes before it arrived); the reads write nothing but the command row.
   - `checkpoint` ("checkpoint[ for <name>][:,] <words>", "save my progress[ on <name>][:,] <words>", "note for next time[:,] <words>"; at least three words after the command, and no length limit on the sentence): `POST /api/checkpoints` with `source: "said"` and the words as said (punctuation kept). A name ends at ":" or ","; with neither it is the longest project name the words begin with. Names are compared as plain words (a project may be called Flow). With no name, the note belongs to the open session's task, else to the session that ended within the last 30 minutes; so does one whose name matches no project while there is such a session ("checkpoint for tomorrow: finish the tests" keeps "for tomorrow: finish the tests", every word as said; review). "Kept for ‘X’." A note that cannot be placed (no name and no such session; a name matching no project and no such session; a name matching several) is **stored as a thought** (`kind = 'capture'`, in the inbox) and said so: "Kept as a thought: no session was running and no project was named.", "Kept as a thought. I know no project called that." or "Kept as a thought. More than one project matches: …". "checkpoint" alone asks for the words and writes nothing beyond its command row.
   - `resume` ("where was I", "where did I leave off", each also with "on" or "with" a name, "catch me up on X"): the resume of §4g.4 for the named project; with no name, the open session's task's, else the newest note of all ("Nothing was noted." with none). "Nothing was noted for ‘X’." when the project or task has none (the plan's "… yet" is on Phase 7's list of words never used). A name matching none or several: "I know no project called that." or "More than one project matches: …".
   - `projects` ("what are my projects", "what am I working on", "how many projects …"): "3 active: ‘A’, ‘B’ and ‘C’. 2 paused. 4 ideas." (counts plural-aware).
   - `project_pause` ("pause (the) project X", "put X on hold"), `project_activate` ("activate project X", "resume (the) project X"; "… anyway" activates past the limit, as `force`): `PATCH /api/projects/:id { status }` (§4g.2). At the limit the refusal is the limit's `said` and "Say ‘activate project X anyway’, or pause one first." Of projects sharing a name, the one whose state fits is meant (pausing: an active one; activating: one that is not; a note or "where was I": one not finished or dropped); with several fitting, nothing changes and it says so ("There are 2 projects called ‘Kiln’. Rename one in Flow to tell them apart. Nothing was changed."; review).
   - A `say` token may say all of these; it reaches none of the routes of §4g.
6f. From 8b, waiting and the open loops (§4h) by voice (`server/src/intents.js`, the phrasings in `WAIT_ON`, `WAIT_OVER`, `NUDGE_LATER` and the table of patterns). The acts are under the rules of point 6b (one act of whoever said it, linked to the sentence; once per sentence; "undo that" reaches them; not carried out when said more than 2 minutes before it arrived); the reads write nothing but the command row. A wait said may hold up to 20 words; the day to ask is the only day it may name.
   - `open_loops` ("am I forgetting anything / something", "what am I forgetting", "is anything slipping"): `GET /api/open-loops` as it reads now; `spoken` is its `said`; `data: { complete, unknowns, counts }` (`counts`: every group by kind, `0` when absent).
   - `waiting_list` ("what / who am I waiting on / for"): the waiting group of the same answer. "Nothing is waiting." / "3 things wait: ‘Invoice’ on Sam, ‘Review’ until ‘Draft’ is done, and 1 other."; `data: { count, tasks: [id…] }`.
   - `wait_on` ("I'm waiting on Sam for the report", "the report is waiting on Sam", each optionally ending "ask me tomorrow / in N days / in a week / next week"): `waiting_on` set as said on the one open task of that name (of several, the one that waits on nothing), and the follow-up at 10 AM of the day said, on the server's clock (the planning zone); one act (`task.wait`). A task is named by its whole title, or by two of its words that are not small words ("the", "a", "for", …); one word of a title alone names nothing, and such a sentence ("the dog is waiting for a walk", with a task "Walk the dog") is a thought like any other, said nothing about (8b review H1). A task it also comes after is named only while that one is open (L2). "‘Report’ waits on Sam." / "‘Report’ waits on Sam. I'll ask on Friday." / "‘Report’ waits on Sam. It has a date, so it stays in the plan." A sentence that names no open task, several, or splits two ways that each name one, is a thought, said why: "Kept as a thought: I know no open task called that.", "Kept as a thought: 2 tasks are called ‘Report’.", "Kept as a thought: I cannot tell who from what. Say it as ‘the task is waiting on the person’." (`TWO_WAYS`, added by the builder for "waiting on Sam for the report" read two ways).
   - `wait_over` ("the report is back / is here / came / arrived", "I got the report (back)", "I have the report back", "I'm no longer waiting on / for the report"): the one open task of that name (as `wait_on` names it) that waits on a person is released (`task.release`): "‘Report’ no longer waits." "I'm no longer waiting on Sam" also releases the one open task that waits on Sam, when exactly one does. A bare "I have …" is no longer a release (8b review H1: "I have a meeting at 3" released a task).
   - `nudge_arrived` ("it's here", "it came", "it arrived", "it's back") and `nudge_later` ("(ask me) in a week"), in context after a follow-up (point 6d's **the one**): the answers `arrived` and `later` of `POST /api/nudges/answer` by its id, `via: "voice"`; a second saying reports the first. When the one is a follow-up and another answer is said to it ("got it", "not now", "start it"): "Say ‘it's here’ or ‘ask me in a week’." and nothing is changed.
   - A `say` token may say all of these; it reaches none of the routes of §4h (Decision 28: `/api/open-loops` needs a full sign-in, a spoken question is answered through `say`).
7. Anything else is exactly `POST /api/capture`: `201` with the envelope, or `200` with `capture.duplicate: true` for a repeat.
6g. From 9a, one rule for what a sentence does (`server/src/naming.js`, `said-context.js`, `said-words.js`, `memory.js`), the same on every path (`/say`, `/capture`, the dialog, the phone's queue). No model is asked for any of it. The acts are under the rules of point 6b (one act of whoever said it, linked to the sentence; once per sentence; "undo that" reaches them; not carried out when said more than 2 minutes before it arrived, except a memory, which only adds); the reads write nothing but the command row.
   - **A name, and when Flow asks.** A record is touched from free text only when the sentence names it **whole** (its whole title, or two of its content words in order), or it is **the subject** ("that", "it", "this", "that one": the one task Flow last named or made, for 15 minutes, on any device), or it is **the option chosen** in answer to a question. One whole fit acts. **Two or three** (a start, a pause, an activation, "where was I on", a note for a named project, a wait said, a wait ended): nothing is written and Flow asks once: "Which one: ‘Report draft’ or ‘Report review’? Say ‘the first one’ or ‘the second one’.", with `follow_up` (§1.3). The answer runs the asked act with the chosen record as one act of the answering sentence and its speaker; "never mind" (or "neither", "none", "cancel"): "OK. Nothing was changed."; an option done, deleted or no longer fitting since: "That one is no longer open. Nothing was changed."; the same answer again: "I did that a moment ago: …". Any other sentence clears the question and is handled as itself. **Four or more:** "4 tasks are called that. Say its whole title." (projects: "its whole name"). **None:** exactly what the sentence did before 9a (a thought, or "No project is called that."). A sentence that shares one word with a title stays a thought.
   - `task_defer` ("move / push / postpone / put off X to / until D", "do X D", "not today"): the task's `earliest_start_ts` set to the start of day D (tomorrow, a weekday: the next such day, next week, in N days for 1–366; today: cleared). "‘Report’ will not be planned before Friday. Say ‘undo that’ to go back." Refused, nothing written, past the day of the task's own date: "‘Report’ is due Thursday. I have not moved it past that." Line "‘Report’ not before Friday 18 December" (`task.defer`).
   - `task_file` ("add / put / file / move X to / under / in / into (the) P (project)"), only when an open project is named whole (two or three: asked): `project_id` set. A project that is not active is said as not planned. Line "‘Report’ filed under ‘Flow’" (`task.file`). Never a new project.
   - `task_done` ("mark / check X (as / off as) done / finished / complete", "I('ve) finished X", "X is done", and "that's done", "I finished it" with no session open): marked done through the page's own update (an open session of it is closed first). "Marked ‘Report’ done."
   - In each, X is a reference word or a name that fits a task whole. A reference with no subject: "I do not know what ‘that’ is. Nothing was changed." (no thought is stored); the subject is an event: "That is an event. By voice I change tasks, not events. Nothing was changed." Each sets exactly one thing: never a wait, a follow-up, a date or a priority. Near misses that stay thoughts: "move the sofa to the garage tomorrow", "add that to the list", "put that in the fridge", "dinner is done", "I finished the book" (no such task), "not today thanks I am busy", "what was I working on last week".
   - `memory_add` ("remember that …", "remember this …", "keep in mind (that) …", "for the record …" (before a stop or the start of a clause: "for the record player I need a needle" is not one): a note; "I decided that …", "I've / I have / we decided that …", "decision: …": a decision; at least three words after, or two when one is a number of three digits or more ("remember that code 4512"), at most 2000 characters): the words after the command, as said (punctuation kept), kept in `memories` (§4i). "Remembered." / "Remembered as a decision."; a note whose words begin "I need to", "I have to", "I must", "I ought to" or "I should" is "Remembered. It is not a task." (no task is made); `results: [{ "type": "memory", "id", "action": "created", "kind", "data": { "journal" } }]` (the line rides on the result so a page can offer Undo). "Remember that" or "remember this" alone: "Say ‘remember that’ and then what to keep." Over 2000 characters: kept as a thought, "That is too long to remember whole, so I kept it as a thought." Not from `source: "share"` (shared text is never a command). "Remember to …", "remind me to …", "I decided to …" are thoughts, sorted as before.
   - `memory_find` ("what do I know about X", "what did I say about X", "do I have anything on X"; "what did I decide about X" reads decisions only): the newest that matches by words (§4i) and how many more. "You said, on 3 December: ‘The kitchen tiles are the grey ones’, and 2 more in Flow." / "Nothing remembered matches that."; `data: { count, ids }`. "What do I know" alone is a thought.
   - A note said with no session open and no project named ("checkpoint: …"), or naming no project: remembered as a note (`source: "checkpoint"`), not sorted by the model: "Remembered. No session was open, so it is not on a project." (was a thought in 8a).
   - `worked_on` ("what was I working on (today / yesterday)", "what did I work on (today / yesterday)", "what did I do yesterday"): focus minutes by task and the tasks finished that local day. "Yesterday you worked on ‘A’ for 2 hours and ‘B’ for 30 minutes, and finished ‘C’." (at most three named, then "and N more"); "Nothing was recorded for yesterday."; `data: { day, worked: [{ task_id, minutes }], finished: [ids] }`.
   - `open_loops` gains "what is open", "what's still open", "what is on my plate": the same answer, word for word.
   - Aliases: `undo` gains "I changed my mind"; `resume` gains "let's continue where we left off", "continue where I left off"; a leading "actually" is dropped as "please" is.
   - A `say` token may say all of these (it reaches no route of §4i); a `capture` token's "remember that …" is a memory.
6h. From P10, the home kept up and a tired day (§4j), by rule on every path; no model is asked. The acts are under the rules of point 6b (one act of whoever said it; once per sentence; "undo that" reaches them), except that a chore said is never too late: it is dated when it was said (`captured_at`, never later than now). The reads write nothing but the command row. The table of forms and answers is §4j.5.
   - `energy_low` ("I'm tired", "I'm exhausted", "I didn't sleep well", "I slept badly", "I have no energy"): low for the owner's day, then the next action as read after it. `energy_normal` ("I'm feeling productive", "I'm not tired anymore", "back to normal"): ends low, or, when not low, only says the next action.
   - `easy_now` ("I want something easy", "anything easy", "what can I do that's easy"): at most two light tasks that can be done now; writes nothing.
   - `time_off` gains "I need a break" and "I'm not ready (to start) (yet)": time off for the profile's `recovery.minutes` (45 by default), checked and undone as "clear the next hour" is; with a focus session open, both are `focus_pause`: a running one is paused, a paused one is said to be paused ("‘Report’ is paused since 10:15 AM. Nothing was changed.") and nothing is written or taken off (review L4).
   - `upkeep_done` ("I cleaned the kitchen and did the laundry", "the dishes are done", and the task forms "mark X as done", "I finished X", "X is done" when X names no open task): tried last, only where the sentence would otherwise be a thought, after the rule that keeps a sentence naming another day a thought. `upkeep_list` ("what needs doing at home", "what should I clean", "what chores are due", "what's due at home", "what needs cleaning").
   - A `say` token may say all of these; a `capture` token's chore said is recorded (never from shared text), and is only ever a chore: while a question Flow asked waits, a `capture` token's sentence is never taken as its answer (a probe after the Phase 10 review found "I emptied the kitchen trash" marking the task ‘Emptied kitchen trash’ done when the owner had been asked which of two tasks); no token reaches the routes of §4j.
6i. From P11, the last seven days (§4k.6), by rule on every path; no model is asked. `brief_week` is a question: it writes nothing but the command row and names no task, so it sets no "that".
   - `brief_week` ("how did this / the / my week go", "how was my week", "(the / my) weekly review", "review my / the / this week", "the / my week in review"; whole sentences, tried before the rule that leaves a sentence naming "week" a thought): the week's `spoken`; `data: { kind: "week", lines, suggestion, status }`. "Weekly review" said bare is the review whatever task or project is so titled (Decision 19). Near misses that stay thoughts: "how did the week go for Sam", "review the week's invoices", "weekly review with the team on Friday", "I need a weekly review"; "start weekly review", "weekly review is done" and "work on weekly review" keep their meaning with a task of that name (a pin test recorded every existing sentence's intent before the form was added).
   - Nothing new about learning is said by voice except that "why" names it (§4k.4). A `say` token may say `brief_week`; a `capture` token gains nothing.
7a. From 9a, `only: "command"` (the dialog's first step): when the sentence is not a command now (after the question that lives is tried), `200 { "ok": true, "not_command": true, "capture": null, "results": [], "spoken": "" }`, and nothing is stored or written; a command is answered as ever. Any other value of `only` is `400` with `fields: { only: "invalid" }`.
8. There is no assistant turn and no `conversation_id` continuity (9a: one thread, the context of point 6g; `ARCHITECTURE.md` §6).

Commands are left out of `GET /api/captures` (the inbox); `GET /api/captures?kind=command` lists them. Commands are kept for seven days after they were said, then removed by the background loop; thoughts (`kind = 'capture'`) are never removed by it.

The intent table (whole-sentence matches only, at most eight words unless said, after lower-casing, removing punctuation and a leading "hey", "ok", "flow" or "please" and a trailing "please"; a sentence with more in it is captured, and so is any sentence that names another day or a recurrence: "tomorrow", "yesterday", a weekday, "week", "weekend", "month", "year", "every", "each", "daily", "weekly", "monthly", "mornings", "evenings", "nights" — "do I have time to call the plumber tomorrow", "can I take an hour off on Friday", "do I have time to go running every morning"):

| Intent | Examples that match | Examples that are captured instead |
|---|---|---|
| `plan_today` | "what's my plan today", "what does my day look like", "what do I have today", "tell me my plan", "read my plan for today", "show me my schedule" | "my plan for today" (no question word: often a thought cut off by the speech recogniser), "my plan today is to finish the report", "what's my plan tomorrow" |
| `whats_next` | "what's next", "what's up next", "what's next on my calendar" | "remind me what's next week", "what's next week's plan for the kitchen" |
| `day_start` (P4) | "I'm awake", "I am awake", "I'm up", "I am up" (each also with "now"), "I just woke up", "I woke up", "good morning", "start my day", "start the day", "let's start my day", "let's start the day", "I'm starting my day", "I am starting the day" | "morning" alone (too little to write on: it is kept as a thought), "good morning call with Sam at nine", "I woke up thinking about the report", "I'm up for review next week", "start my day with a run tomorrow" |
| `next_action` (P5) | "what should I do now / next / right now", "what now", "what should I be doing", "what should I work on (now)", "what do I do now" | "what should I do about the roof", "what should I do next week", "what should I do" (no "now": may be cut off), "what now for the garden" |
| `evening_off` (P5) | "can / could I take tonight / the evening / this evening / the night off", "can I have tonight off", "am I free tonight", "is my evening free (tonight)", "is tonight / this evening / the evening free" | "can I take Friday off", "I took the evening off", "am I free tonight to see Sam", "is my evening free on Friday", "my evening is free" |
| `time_for` (P5; up to twelve words) | "do I have (time for) an hour / 30 minutes / half an hour (free / to spare)", "can / could I have / take another hour / 2 hours (off)", "could I take an hour off", "can / could I go out for two hours", "is there room for another hour", "give me another hour / 45 minutes", "do I have time for a 30 minute walk", "do I have time to go out for two hours" | "give me another idea for the hallway", "I have two hours free" (a statement: P6), "do I have time", "go out for two hours", "could I take an hour off work to see the doctor next week" |
| `freedom` (P5; up to twelve words) | "am I free (now)", "how long can I keep going / working", "how long do I have", "how much time do I have (left)", "when do I have to stop", "do I have time to / for …" without a length | "am I free on Friday", "how long do I have to wait for the plumber", "I am free after the call", "free" alone |
| `obligations` (P5) | "what are my deadlines", "what's at risk", "what is protected", "what do I have to do", "what's due", "what is overdue", "what's past due" | "what's due on the invoice", "what's at risk if the roof leaks", "deadlines for the grant are in March", "what is overdue on the car insurance", "the library books are overdue" |
| `why` (P5) | "why that", "why this", "why now", "why are you recommending this / that", "why should I do that" | "why" alone (often a thought cut off), "why did the build fail", "why not go to the lake", "why now of all times did the boiler break" |

Intents available by phase:

| Phase | Utterances (patterns, not exact strings) | Service called |
|---|---|---|
| P2 | "what's my plan today", "what's next" | The plan as `GET /api/schedule` returns it (replanned on read until P3) |
| P5 | Built: the six questions of point 6a | `today.js`: next action, freedom, the check, the obligations, the explanation |
| P6a | Built: "reset my day", "clear my evening" (and the other `time_off` phrasings), "undo that": the three commands of point 6b | `reset.js`, `time-off.js`, `undo.js` |
| P6b | Built: the focus sentences of point 6c ("start working on X", "I'm done", "pause focus", "I'm back", "something came up", "stop focus", "give me another hour") | `focus-sessions.js` |
| P7 | Built (7b): the sentences of point 6d ("anything I should know", "what did you say", "why did you say that", "not now", "got it", "let it slip", "start it", "be quiet", "you can talk again", "brief me", "how did today go") | `nudge-voice.js`, `briefing.js` |
| P8 | Built (8a): the sentences of point 6e ("checkpoint: …", "save my progress …", "where was I", "what are my projects", "pause project X", "activate project X"). Built (8b): the sentences of point 6f ("am I forgetting anything", "what am I waiting on", "I'm waiting on Sam for the report", "the report is back", "it's here", "ask me in a week"). Not built: "what projects should I finish", "am I taking on too much" (the marks and the limit's line in the answer to "am I forgetting anything" stand in) | `projects-store.js`, `portfolio.js` (8a); `loops.js`, `loops-store.js`, `waiting.js`, `nudge-voice.js` (8b) |
| P9 | Built (9a): the sentences of point 6g ("move that to tomorrow", "add that to the Flow project", "mark that done", "the second one", "remember that …", "what do I know about …", "what did I do yesterday", "what is open", "I changed my mind") | `naming.js`, `said-context.js`, `tasks-store.js`, `memory-store.js` |
| P10 | Built: the sentences of point 6h ("I cleaned the kitchen", "the dishes are done", "what needs doing at home", "I'm tired", "I'm feeling productive", "I want something easy", "I need a break", "I'm not ready to start yet"). No maintenance log and no energy scale (§4j) | `upkeep.js`, `upkeep-store.js`, `energy.js`, `energy-store.js`, `next-action.js` |
| P11 | Built: the sentences of point 6i ("how did my week go", "weekly review", "review my week"). Nothing about learning by voice but "why" | `week.js`, `today.js` `readWeekFacts`, `briefing.js` |
| P12 | Not built (12b, `ARCHITECTURE.md` §12 item 80): no sentence declares where the owner is. "I'm home", "I'm heading out", "I'm at the office" stay what they were (thoughts, or a task's or chore's name), and none writes a reading (`intents.test.js`, the pin of 12b). "Good morning" (`day_start`) on a day two devices started replaces their start and answers as a first start (§4m.3) | – |

### Tokens

| Endpoint | Auth | Request | Response |
|---|---|---|---|
| `GET /api/tokens` | Full | – | `[{ id, name, scopes, created_at, last_used_at, revoked_at }]`, newest first, revoked ones included (never the secret or its hash). `last_used_at` is recorded at most once a minute |
| `POST /api/tokens` | Full | `{ name, scopes: ["say","read"] }`: `name` 1–60 characters after trimming; `scopes` a non-empty list drawn from `say`, `capture`, `read`, `signals`, `notify` (stored once each, in that order) | `{ id, name, scopes, created_at, token: "flow_…" }`; the token is shown once and only its SHA-256 is stored. `400 { error, code: "invalid_request", fields }` for a bad name or scope; `400 { error: "Set APP_PASSWORD or OIDC before creating tokens", code: "invalid_request" }` on an open server (no authentication configured) |
| `DELETE /api/tokens/:id` | Full | – | `{ ok: true }` (revokes; revoking again keeps the first time); `404 { error: "Token not found", code: "not_found" }` for an unknown id |

### Changed in P2

| Endpoint | Change | Compatibility |
|---|---|---|
| `POST /api/auth/login` | `token` in the response is a random session token, not the password | Clients holding the old value get `401` once and sign in again. Replies under `/api/auth` carry `Cache-Control: no-store` and `Referrer-Policy: no-referrer` in every mode |
| `POST /api/auth/logout` | Available in every mode. Ends every session the request presents: a password or app session in `x-auth-token`, and with OIDC the browser cookie too. The cookie is ended only by a request from Flow's own origin (or a JSON request without `Origin`), the same check as every cookie request; `200 { ok: true }`, also when there was nothing to end. A request that presents only the cookie, from another origin, is `403 { "error": "Invalid request origin" }` | Additive; an older server answers `404`, which the UI treats as signed out |
| `GET /api/auth` | `authenticated` in every mode: `true` on an open server and for a session (header or cookie), `false` otherwise (an integration token is not a sign-in). Without OIDC `{ required, authenticated }`; with OIDC `{ required, oidc: true, password, authenticated }` | Additive |
| `GET /api/buddies` | `secret` omitted. `POST /api/buddies` still returns it, the only time it is shown | The UI shows the secret only when the buddy is created |
| `POST /api/ai/task`, `POST /api/ai/assist` | A project name that matches no project is no longer created; the draft has `project_id: null` and `new_project: "<name>"` (trimmed, at most 80 characters) | Additive; an older UI ignores `new_project` and saves the task without a project |
| `POST /api/tasks` | Optional `new_project` (string): with no `project_id`, the project of that name (case-insensitive, also for non-ASCII letters, as the assistant matches names) is found or created together with the task, in one transaction. Not a string: `400 Invalid project name`. Response unchanged | Additive |
| Any `/api` route, errors no handler answers (a body that is not valid JSON, an unexpected failure) | `{ "error": "The request could not be read", "code": "invalid_request" }` with the original 4xx, or `{ "error": "Something went wrong", "code": "internal" }` with 500, instead of Express's HTML page. The request body is never repeated or logged. On `/api/say` the reply also has `spoken`. JSON bodies are read only below `/api`; on any other path the body is not read at all | Clients that read `error` keep working |

---

## 4. P3: schedule (built, firm)

### 4.1 Changed: `GET /api/schedule`

No longer replans. Returns the stored plan with additional fields:

```json
{ "blocks": [ { "id": "…", "task_id": "…", "start_ts": 0, "end_ts": 0, "seq": 0, "kind": "task", "locked": 0, "status": "planned" } ],
  "health": { "<taskId>": { "unscheduledMinutes": 0, "atRisk": false, "missesDeadline": false } },
  "generatedAt": 1765300000000,
  "planId": "…",
  "issues": [ ] }
```

Built (firm). `blocks` are ordered by `start_ts`, then `id`. A block keeps its `id` and `seq` while it lives: when it moves, the same row moves. `seq` is unique per task and never changes for a row; a new block takes the smallest number its task is not using. `kind` is `task` and `status` is `planned` in P3. `locked` is `0` or `1`. `generatedAt` is when the stored plan was made (it changes only when the plan changes), `planId` the plan's id; both are `null` on a database that has not been planned yet. Every `{ schedule }` in a write response has the same shape.

An issue, as built:

```json
{ "kind": "hard_deadline_miss",          // | window_too_small | no_room_in_horizon | locked_conflict
  "task_id": "…",
  "block_id": "…",                       // locked_conflict only
  "shortfall_minutes": 90,               // minutes that do not fit (locked_conflict: minutes under events)
  "window": { "from": 0, "to": 0, "available_minutes": 90, "required_minutes": 180 },
  "because": [                           // largest first, at most 5, never empty
    { "type": "event", "id": "…", "title": "Board meeting", "minutes": 90 },
    { "type": "task", "id": "<taskId>", "title": "…", "minutes": 60 },
    { "type": "outside_hours", "minutes": 60 },   // the part of the window outside the task's hours
    { "type": "too_late", "minutes": 30 },        // what is left exceeds the whole window by this much
    { "type": "fragments", "minutes": 40 }        // free time in the window the task could not use
  ],
  "options": [                           // only on the first three issues; each was checked by planning again
    { "action": "extend_deadline", "to": 0 },
    { "action": "reduce_estimate", "minutes": 90 },        // the task's new duration_minutes
    { "action": "reduce_min_chunk", "minutes": 15 },       // window_too_small only
    { "action": "defer_task", "task_id": "…", "until": 0, "frees_minutes": 60 },   // that task's earliest_start_ts
    { "action": "unlock", "block_id": "…" },               // locked_conflict only
    { "action": "add_window", "day": "2030-01-09", "start_minute": 1020, "end_minute": 1110, "area": "work", "minutes": 90 }   // P5: work longer that day
  ] }
```

`hard_deadline_miss` and `window_too_small` are raised for a task with `deadline_kind: 'hard'` and a deadline inside the planning horizon whose minutes before its deadline fall short of what is left (`window_too_small`: free time it could not use, because of its minimum block, would have covered the shortfall); `window` runs from the later of now and its earliest start to the deadline. The minutes of a block in progress count from when work on the task was last reported (`done_at`, see the task fields) or its start, whichever is later. `no_room_in_horizon` is any other task with `unscheduledMinutes > 0`, including a hard task due after the end of the horizon (work that is simply not planned yet: it is no deadline miss, and it carries no `reduce_estimate`); `window` runs to the end of the horizon, which is now plus `horizonDays`, down to the quarter hour. A `defer_task` option is offered only when the other task then has no fewer minutes planned and misses no deadline it meets now. From P5, `add_window` (last, after the other options, for a deadline issue whose reasons include `outside_hours`): work longer on one date, right after the end of a window of the task's area, on the date nearest the deadline where extra time can follow it (ending by the deadline, holding no event, no busy time (never the night), no pinned block and none of the other area's fixed hours: personal time is never offered inside work hours, nor work inside personal hours), at most 180 minutes. It is sized by planning with it, like every option is checked: first the shortfall up to the quarter hour; when the task is still short with it (a longer day needs its breaks too, with day shape on), the minutes still missing are added and it is tried again while that date allows, then the date before; at most three plans per issue. Each try is the same computation as taking it: the plan just made is stored, the window is added to that date and the next replan reads them with nothing released (as `POST /api/day/<day>/windows` replans), so the plan the option promises is the plan taking it gives. It is offered only when that plan meets the deadline and no other task is worse off; when no single stretch within those limits does, none is offered. So `minutes` may be more than `shortfall_minutes`. Taking it is `POST /api/day/<day>/windows` with `start_minute`, `end_minute`, `area` and `source: "option"` (§4a.4); it is removed from the day's menu with `DELETE /api/day/<day>/windows/<id>`. `locked_conflict` is a pinned block under an event; the block stays. Order: the deadline kinds by deadline, then pins by start, then the rest in planning order. A soft deadline that is missed shows in `health` only. Clients ignore an unknown kind, reason type or action.

**Calendar entries of planned blocks** (built). The published feed (`GET /api/feed/:token`) and the two-way CalDAV push name a planned block `flow-<taskId>-<seq>` (before P3: `flow-<taskId>-<start_ts>`). A block that moves keeps its UID, so a calendar shows the same entry at the new time and a CalDAV push is one `PUT` to the same address. The first push after the upgrade deletes each entry pushed under the old name and puts each block under its new one, once; a delete the calendar server refuses (anything but a success or `404`) is remembered and tried again at the next sync, so an old entry can show beside its replacement until then, never for good.

From P4 the plan also carries `shape` and `relaxed` (§4a.5), and `because` has more types (§4a.3, §4a.5).

### 4.2 Changed: tasks and events carry `version`

Built (firm). Every task and every event has `version` (a whole number, `1` when created) and `updated_at`.

- `PATCH /api/tasks/:id` and `PATCH /api/events/:id` accept an optional `version`: the version the client's copy has. If it is present and not strictly equal to the stored number (so `"1"` for `1` is a conflict too), the reply is `409` and nothing is written: `{ "error": "This task was changed somewhere else", "code": "conflict", "current": { …the task as GET /api/tasks shows it… } }`, or for an event `"This event was changed somewhere else"` with `current` as `GET /api/events` shows it. The check comes after the `404` (and, for events, the "synced events" `400`) and before validation.
- Absent, or `null`: the write proceeds exactly as before. Older clients and one-field quick actions (`{ "status": "done" }` from a notification) send none; `PATCH` merges, so they cannot overwrite anything else.
- Every successful `PATCH` sets `version` to the next number and `updated_at` to now; the reply's `task` or `event` carries them. A refused edit (`400`, `404`, `409`) changes neither. `DELETE /api/projects/:id` raises the version of each task it unassigns.
- Moves Flow makes itself (a flexible repeat sliding out of the way, the planner placing blocks) do not change a version.
- `PATCH /api/events/:id` with `scope: "series"` checks the version of the occurrence it names; the future occurrences it regenerates are new rows at version 1, so a device holding one of the old ones gets `404` and reloads. The occurrences a series edit keeps (one under way or past) show the new rule, so each gets the next version: a device that edits the series through one of them with the version it held gets `409` with `current`, as for any stale edit; without a version it is never refused.

**New task fields** (built, firm). Every task (`GET /api/tasks`, and `task` in the replies of `POST` and `PATCH /api/tasks`) has:

| Field | Values | Default | Meaning |
|---|---|---|---|
| `deadline_kind` | `hard`, `soft` | `soft` | `hard`: the task must be done by `deadline_ts`; it is planned before everything else and a shortfall is an issue (§4.1). `soft`: the deadline orders and warns, as before. Always `soft` when `deadline_ts` is `null` (clearing the deadline of a hard task makes it soft) |
| `earliest_start_ts` | epoch ms or `null` | `null` | Nothing of the task is planned before this (rounded up to the quarter hour) |
| `commitment` | `self`, `external` | `self` | Whether someone else is relying on it. Stored for P7; it changes nothing in planning yet |
| `done_minutes` | whole number ≥ 0 | `0` | Work already done; what is planned is `duration_minutes − done_minutes` (nothing when it is more) |
| `done_at` | epoch ms or `null` | `null` | Read only: when a `PATCH` last changed `done_minutes`. A block in progress counts from then on (before it, `done_minutes` says what was done), so work reported in the middle of a block is not counted twice. Until work is reported during a block, the time it has run is taken as being worked |
| `updated_at` | epoch ms | | When the task was written through the API (existing tasks: their `created_at`) |
| `version` | whole number | `1` | See above |

`POST` and `PATCH` accept the first four. A field the request does not mention keeps its stored value, so an older client's edit leaves a hard deadline hard. Invalid values are `400` with `{ "error": "Invalid deadline kind" | "Invalid earliest start" | "Invalid commitment" | "Invalid done minutes" }` and nothing is saved. Every existing task becomes `soft`, `self`, nothing done. Tasks made from a capture, or proposed by a buddy, are always `soft` and `self`: the model's own word `commitment` (`clear`/`tentative`) never reaches a task.

### 4.4 Changed: a fixed repeat can keep its time zone (built, firm)

`POST /api/events` with `repeat`, and `PATCH /api/events/:id` with `repeat` (a one-off that starts repeating) or `scope: "series"`, accept an optional `keep_zone` (boolean; only `true` switches it on). It is honoured only together with `fixed`; otherwise the series is stored with `keep_zone: 0`.

- A series that keeps its zone records `zone`, the planning zone (`settings.timeZone`) at the moment it was switched on, and keeps that zone through later edits. Its days and time of day are read and placed on that zone's clock, including across that zone's own clock changes, whatever zone Flow plans in. When the planning zone changes, its occurrences keep their instants: an appointment with other people keeps its real moment when you travel.
- Every other repeat follows the local clock of the planning zone, as before (a routine like the gym stays at 07:00 wherever you are). One-off and imported events keep their instant, as before.
- On a series edit, `keep_zone` not sent (an older client) leaves it as it is; `false` makes it a routine from then on.
- Every occurrence in `GET /api/events` carries `keep_zone` (`0`/`1`) and `zone` (IANA name or `null`) beside `fixed`; `series` in the `POST` reply gains `keep_zone`.

### 4.3 New

#### `GET /api/revision` (built, firm)

`{ "revision": 1234 }`: a number that changes whenever anything a client shows may have changed, so a client can ask "did anything change?" with one small request and reload only when the number differs from the one it last saw. Only a difference means anything; the number is not a count of changes and may move by more than one for a single change.

It moves:

- on every `/api` request that is not `GET`, `HEAD` or `OPTIONS`, outside `/api/auth` and `/api/ai`, that is answered with a status below `400` (so a refused write does not move it) and wrote something. It moves before the reply is sent: a client that reads the revision after its own write already sees the new number. A question answered through `POST /api/say` (any intent of §3 but a day started) writes only its command row, which no client shows: it moves nothing; a day started by voice and a thought captured do;
- when the server changes something by itself: a replan that changed the plan (the tick, a capture sorted in the background), a replan that changed no task block but added or moved repeat occurrences (a new day topping up a series, a flexible repeat sliding), a calendar sync with at least one source, a capture sorted or put back for a retry after its reply was sent.

Reading moves nothing. Needs a full sign-in: integration tokens are refused (`403`), whatever their scopes.

**`waiting` (added in 7b, E7).** The reply is `{ "revision": 1234, "waiting": 7 }`. `waiting` moves when what `GET /api/nudges/pending` lists may have changed without anything being said: a nudge pass that made, brought back, moved, held, withdrew or expired a waiting nudge (once per pass; an expired one also gave back its place in the budget the other alarms were predicted under), and an answer that changed what waits (the answered row was waiting, a **Not now** set a silence, or a **Let it slip** withdrew rows), and the Home Assistant channel blocked or unblocked by a tick, a probe or a test (`refused` or `no_service` entered or left: `alarms` then changes; every other change of `alarms` comes from a write that moves the revision). It does not move the revision, so open pages do not reload for what only the phone's alarms need. Between two readings where neither number moved, the list and `alarms` read the same but for what the clock alone ran out (`N24`). A pass that changes nothing moves neither. An older server sends no `waiting`; an older client ignores it.

**The server tick.** Every `TICK_MS` milliseconds (default 30 000) the server runs, in order: calendar sync (at start-up and then every 15 minutes, as before: sync every source, replan if there is one, push), then the plan check, which replans (`reason: "tick"`, or `"retry"` after a replan that failed) only when a stored block has ended, the local day has changed since the last plan, or the last replan failed. Otherwise it only reads. A replan that changes nothing stores nothing: blocks, health and issues are compared. For a replan only the clock asked for (`tick`, `retry`, `startup`, and `calendar.synced` when the sync changed no event: an imported event keeps its `id` from sync to sync, by its calendar UID) issues are compared apart from what only the passage of time changes (where their window starts, the end of the horizon, the minutes each reason takes, `available_minutes`, `frees_minutes`). Those numbers are therefore as of the last plan that changed something. After a change made through the API (`task.changed`, `manual`, `block.locked`, …), and after a sync that added, changed or removed an event, issues are compared exactly, so the reply to that request shows every number as it is now.

**A write whose replan fails.** Every write is stored before the plan is made. When the replan after it fails, the write is still answered as saved (`200`, with the stored `task`, `event`, …) and `schedule` is the plan as stored before the write; the server records that a replan is due and the tick makes it within `TICK_MS`.

#### `POST /api/schedule/replan` (built, firm)

Body optional: `{ "fresh": true | false }`. Replans now (`reason: "manual"`) and answers `{ "schedule": … }` in the shape of `GET /api/schedule`. Without `fresh` the plan keeps every block that is still valid, as after any change; when nothing changed, nothing is stored and the same plan comes back. With `"fresh": true` previous positions are dropped except pinned blocks and a block in progress, so the gap a task finished early left is closed. `fresh` of any other type: `400 { "error": "fresh must be true or false", "code": "invalid_request", "fields": { "fresh": "invalid" } }`. Full sign-in only.

#### `PATCH /api/blocks/:id` (built, firm)

Body `{ "locked": true | false }`. Pins a planned block where it is, or lets Flow move it again; replans (`reason: "block.locked"`) and answers `{ "block": <the block as it is now, or null if the replan removed it>, "schedule": … }`. A pinned block (`locked: 1`) is never moved by the planner, keeps its time out of every other task's plan, counts towards its task, and goes when its task is done or deleted or when its end has passed; it is shortened if its task shrinks below it, and does not grow back when the estimate grows again: a pin fixes when a task is worked on, never more time than it has left (docs/SCHEDULING.md §6). Under an event added later it stays, and the plan has a `locked_conflict` issue naming the event, with the option `unlock`. Unpinning makes it an ordinary block again: it stays where it is until something needs the time (or is moved at once when it sits on an event). Pinning at another time is not built.

- `404 { "error": "Block not found", "code": "not_found" }`: no such block. The plan has moved on since the client loaded it; reload.
- `400 { "error": "locked must be true or false", "code": "invalid_request", "fields": { "locked": "invalid" } }`: `locked` missing or not a boolean. Nothing changes.

Full sign-in only: integration tokens are refused both routes.

`POST /api/schedule/what-if` was planned here, then for P5; it is not built: `GET /api/freedom/check` (§4b.3) answers every question it was for without a write.

#### How the web UI and the app use these (built)

- **Revision polling.** Every 30 seconds while the page is visible, and at once when it comes back into view, the UI reads `GET /api/revision` and reloads everything only when the number differs from the one it saw with its last full load, or when that load is an hour old. Nothing is asked while the page is hidden. A server without the route (`404`) is reloaded every five minutes and on coming back, as before P3. A reload replaces the lists only; an open form keeps what was typed.
- **Issues.** The UI treats `Array.isArray(schedule.issues)` as "a server from P3 on"; without it there is no "Must be done by then", no reasons panel, no pin and no time-zone checkbox. An option is applied with an ordinary request: `extend_deadline`, `reduce_estimate`, `reduce_min_chunk` as a `PATCH` of the task with the version the form holds; `defer_task` as a `PATCH` of the other task's `earliest_start_ts` (with its version when the client has one); `unlock` as `PATCH /api/blocks/:id { "locked": false }`; `add_window` (P5) as `POST /api/day/:day/windows`. There is no "apply option" endpoint. A client that does not know an action does not show it.
- **Conflicts.** On `409` with `current`, the form stays open: fields the user did not touch take the current values, fields the user changed keep what was typed, the changes made elsewhere are listed, and saving again sends `current.version`. One-field quick actions (complete, reopen, the app's "Mark done") send no version.

---

## 4a. P4: day shape (built, firm)

The whole of P4's interface; it replaces the provisional P4 rows that §5 held.

### 4a.1 Changed: `PUT /api/settings` is validated; `GET /api/settings` returns known keys only

- The whole body is checked **before** anything is saved; a refused request changes nothing and does not move the revision. Every mistake is named:
  `400 { "error": "Unknown setting: theme", "code": "invalid_request", "fields": { "theme": "unknown" } }`. Field messages: `unknown`, `required`, `invalid`, `too long`, `unknown zone`. The `error` names the first field (`Unknown setting: <path>`, `Invalid setting: <path>`, `Unknown time zone: <name>`, or `The settings must be an object`).
- Known keys: `timeZone`, `autoTimeZone`, `horizonDays`, `workHours`, `personalHours`, `ollama` (`url`, `model`), `whisper` (`url`, `model`, `ttsModel`, `ttsVoice`), `capture` (`autoCreateTasks`). Any other key, at either level (also a weekday name that is not `mon`…`sun`, or a key inside a day), is refused.
- An hours day sent must be whole: `{ "enabled": bool, "start": "HH:MM", "end": "HH:MM", "overnight"?: bool }`. `start` is `00:00`–`23:59` (one digit for the hour is read too, `9:30`); `end` is a time of day or the old form past midnight up to `47:59` (`26:00` is 02:00 the next morning, which the planner has always read and an older client may send back). A partial map of weekdays is still merged per day. An end not after the start (without `overnight`) is accepted and still means "no time that day".
- Kept as before: `horizonDays` is clamped to 1–60 (a numeric string is read; `null` keeps the stored value; anything that is not a number is `invalid`, and so is a number of days that is not whole once clamped, such as `7.5`); `capture.autoCreateTasks` changes only for a real boolean and is otherwise ignored; `autoTimeZone` is coerced to a boolean; an empty body changes nothing and answers `200`. Strings are capped: URLs 2000 characters, model and voice names 200.
- `GET /api/settings` returns only these keys. Keys an earlier version stored stay in the stored row, unread, and survive later saves.
- **Stored values that cannot be read.** Before validation a client could store values the planner could not read (a day without times stopped every replan; a horizon that is not a number planned nothing). At start-up such a value is replaced by a safe default, every other key of the row is kept, and one notification (kind `warning`) names the fields: "Some settings could not be read and are back to a safe default: horizonDays, workHours.mon. Check them in Settings." An unreadable hours day becomes switched off with the default times (it gave the planner no time before), an unreadable zone becomes `UTC` (what the server ran in), anything else its default. Odd values the planner always read (an end before the start, `26:00`, `9:00`, a horizon stored as text) are kept. So everything `GET` returns is accepted by `PUT`.

### 4a.2 Changed: the hours are the usual week of the day profiles

- Since migration 007 the planner reads availability from the day profiles (`availability_windows`, the weekday map and per-date overrides), not from the settings row. The migration copied the hours the planner used into the `usual` day profile, so an existing database plans identically to Phase 3 with the three planner fixes of this phase (054b5b2, ca8dd32, 62f63f6): a block those fixes do not touch keeps its time and its id after the upgrade.
- `GET /api/settings`: `workHours` and `personalHours` are read from the usual week. A day without a window reads `{ "enabled": false, "start", "end" }` with the times the settings row remembers (or the defaults). A window past midnight reads `{ "enabled": true, "start": "20:00", "end": "02:00", "overnight": true }` (an old `26:00` end reads this way); an end of exactly midnight reads `24:00`. A day that ended before it started was never given time; it now reads as switched off, with its times.
- `PUT /api/settings`: the hours sent are stored in the row as before **and** written to the usual week, in one transaction with the rest of the save, per weekday sent: a day that is unchanged writes nothing (an older Settings page saving its model name rewrites no window), a changed day replaces that weekday's fixed window of that area (discretionary windows and other day profiles are not touched), a day switched off or ending before its start without `overnight` removes it. `overnight: true` with an end at or before the start means the end is the next morning. A body without hours touches no window. The reply's `settings` is what `GET` would return.
- A change of time zone rewrites nothing: windows are local minutes, read on the new zone's clock.

### 4a.3 Changed: the reasons of an issue (`because`)

- New types: `sleep`, `travel` and `commute`, each `{ "type", "minutes" }` (no id): hard busy time inside the task's own windows before its deadline, merged per type. With day shape off only `travel` (a buffer of §4a.5) and `commute` (office days with commute minutes) can appear; `sleep` needs day shape on, which makes the night busy time. With day shape on two more can appear, `kept_free` and `breaks` (§4a.5).
- `locked_conflict` is raised for a pinned block in hard busy time too, with a reason of that type next to any `event` reasons. Nothing unpinned is ever planned in busy time.

### 4a.4 New: day types, the weekday map, a day type for one date, and what a day looks like

Full sign-in only: no token scope reaches these routes. Every write replans (reason `day.profile`) and answers with `schedule` (as `GET /api/schedule`). A refused write is `400 { error, code: "invalid_request", fields }` and changes nothing.

A **day** runs from the rollover (`day.rollover_minute` of the profile, default 04:00) on its date to the rollover on the next date: 01:30 on Tuesday belongs to Monday. A window belongs to the date it starts on; its minutes count from that date's midnight and may run to 2880 (48:00).

A **day type** (day profile):

```json
{ "id": "office", "name": "Office day", "kind": "office_workday", "inherit_id": "usual", "inherit_areas": "work,personal",
  "commute_before_minutes": 0, "commute_after_minutes": 0, "utilisation_percent": null,
  "windows": [{ "id": "…", "weekday": 1, "start_minute": 540, "end_minute": 1020, "area": "work", "discretionary": false }] }
```

`kind`: `usual`, `remote_workday`, `office_workday`, `day_off`, `weekend`, `travel_day`, `recovery_day`, `custom`. `weekday` is 0 (Sunday) to 6, or `null` for every day. A window of `area` `work` or `personal` is fixed time for that area; `discretionary: true` is time either area may use. A day type uses its own windows and, from `inherit_id` (which must not itself inherit), the windows of the areas in `inherit_areas` (`""`, `"work"`, `"personal"`, `"work,personal"`). An office day's commute (minutes before its first work window and after its last) is busy time nothing is planned in. Seeded: `usual` (the hours the settings had), `office` (inherits both areas), `day_off` (inherits personal, plus personal 09:00–17:00), `travel` (nothing), `recovery` (inherits personal, utilisation 30). The seeded ones and any in use cannot be deleted; `usual` cannot inherit; a seeded one keeps its `kind` (`PATCH` with another is `400`, `fields.kind` `not allowed`). A day type with no windows at all is allowed: a day with no fixed time (as `travel` is seeded).

| Route | Request | Reply |
|---|---|---|
| `GET /api/day?day=YYYY-MM-DD&count=N` | `day` defaults to today; `count` 1–14, default 1 | see below; `400` with `fields.day` `invalid` or `fields.count` `out of range` |
| `GET /api/day-profiles` | – | `{ profiles: [day type], weekdays: { "0": id, …, "6": id }, overrides: { "YYYY-MM-DD": id }, extra: { "YYYY-MM-DD": [extra window] } }` (overrides and, from P5, extra windows from today on) |
| `POST /api/day-profiles` | `{ name, kind?, inherit_id?, inherit_areas?, commute_before_minutes?, commute_after_minutes?, utilisation_percent?, windows? }` | `201 { profile, schedule }` |
| `PATCH /api/day-profiles/:id` | any of the same; `windows` replaces all of them (ids sent back are ignored) | `{ profile, schedule }`; `404` unknown |
| `DELETE /api/day-profiles/:id` | – | `{ ok: true, schedule }`; `404`; `409 { code: "conflict", error: "This day type is in use" }` when seeded or used by a weekday or a date from today on |
| `PUT /api/weekdays` | `{ "2": "office", "4": "office" }` (only the weekdays sent change) | `{ weekdays, schedule }`; `fields` `unknown` (not 0–6) or `not found` |
| `POST /api/day/:day/windows` (P5) | `{ start_minute, end_minute, area, discretionary?, source? }` (`source`: `option`, the default, when taken from an issue's `add_window` option; `manual`) | `201 { day, schedule }`; the date from today to 60 days ahead (`400`, `fields.day` `out of range`); a window refused as a day type's is (`400` with `fields`); on the quarter hours of the date, `0 ≤ start_minute < end_minute ≤ 1440` (`fields.start_minute` / `end_minute` `off step` or `out of range`); from an option (`source: "option"`) at most three hours (`fields.end_minute` `too long`); no time its area already has that date, its own hours, a discretionary window or another extra window (`fields.start_minute` `overlaps work hours` / `overlaps personal hours`); the same window again (date, minutes, area, flag and source) is `200` with the one there, nothing written or planned; inside the other area's fixed hours that date (`400`, `fields.area` `inside work hours` or `inside personal hours`; touching them is fine, a discretionary window is not fixed hours); at most four per date (`400`, `fields.day` `too many`). Replans with every kept position kept (nothing is released: only work with no place takes the new time), exactly as the `add_window` option was tried, and remembers the plan from before (kv `day_window_plan:<id>`). Sleep, commute and travel stay busy time: extra hours never open the night |
| `DELETE /api/day/:day/windows/:id` (P5) | – | `{ day, schedule }`; `404` for a window that date does not have. Replans from the plan remembered when the window was added (its blocks as kept positions, pins and a block in progress as they are now, nothing released), so with nothing else changed the plan is the one from before the window; a window added before this rule has no plan remembered and replans keeping every position |
| `PUT /api/day/:day/profile` | `{ "day_profile_id": "day_off" }`, or `null` to go back to the weekday's | `{ day, schedule }` with `day` one entry as `GET /api/day` gives it; the date must be from yesterday to 60 days ahead (`400`, `fields.day` `out of range`); unknown day type `404`. The type the day already has (by its weekday, or its own), or `null` on a day without its own, writes nothing, plans nothing and leaves the revision; the weekday's own type removes the date's override. Otherwise, from the start of that day on, the plan is made again (pins and a block in progress stay; blocks before that day keep their places), so a day taken off and given back gets its work back. Yesterday is accepted as history: it changes no day from today on and releases nothing |

Every write that changes the hours of a day (`PATCH /api/day-profiles/:id`, `PUT /api/weekdays`, `PUT /api/day/:day/profile`, and the hours of `PUT /api/settings`; not an extra window of one date, above) replans the same way: the positions are released from the first day, today or later, whose windows or commute it changed, through the horizon (pins and a block in progress stay; earlier days keep their blocks). So a day taken off and given back gets its work back whichever way it was done. A write that leaves every day as it was releases nothing.

Field messages: `required`, `invalid`, `too long`, `out of range`, `off step`, `not allowed`, `unknown`, `not found`, `not after start_minute` (a window must end after it starts), `inherits itself`, `inherited from` (a day type that others inherit from cannot inherit).

`GET /api/day` answers:

```json
{ "today": "2030-01-07", "shape": { "on": false, "offer": true },
  "days": [{ "day": "2030-01-07", "from": 0, "to": 0, "profile": { "id": "usual", "name": "Usual", "kind": "usual" },
             "override": false, "started_at": null, "start_source": null,
             "windows": [{ "start_ts": 0, "end_ts": 0, "area": "work", "discretionary": false }],
             "extra_windows": [{ "id": "w1", "start_minute": 1020, "end_minute": 1110, "area": "work", "discretionary": false, "source": "option" }],
             "busy": [{ "start_ts": 0, "end_ts": 0, "type": "commute" }], "sleep": null }] }
```

`extra_windows` (P5): the date's extra hours as they were added; `windows` already hold them. A client before P5 ignores the field and still sees the hours in `windows`.

`from`/`to` are the day's edges; `windows` and `busy` are clipped to them. `override` is true when the date has its own day type. `shape.on` is the profile's `day_shape`; `offer` is true while it is off because an existing database was migrated and the owner has not answered. `sleep` is the night that begins on that date (`sleep.bedtime_minute` for `sleep.minutes`) and `null` while day shape is off; while it is on, sleep is also in `busy`. `started_at`/`start_source` say when and how the day was started (`button`, `voice` or `widget`; §4a.7; from 12b also `signals`, two devices that agreed, with `start_undo` while that start can be taken back, §4m.3), `null` until it is. Reading writes nothing.

### 4a.5 New: travel before and after events and tasks; the plan lists what is not work

- **Fields.** Tasks and events carry `travel_before_minutes` and `travel_after_minutes`: whole minutes 0–240, default 0. `POST`/`PATCH /api/tasks` and `POST`/`PATCH /api/events` accept them; a field not sent keeps its value; anything else is `400` (`"Invalid travel before minutes"`). With `scope: "series"` they are stored on the series and copied to every occurrence it makes; an occurrence edited alone keeps its own. Every task and event read returns both.
- **Kind of activity.** Tasks carry `context`: one of `work_computer`, `personal_computer`, `admin`, `household`, `exercise`, `errand`, `social`, `travel`, `eating`, `rest`, or `null` (unknown, the default). `POST`/`PATCH /api/tasks` accept it; a field not sent keeps its value; `null` clears it; anything else is `400 { "error": "Invalid context" }` and nothing is saved. Every task read returns it. With day shape on, it decides the transition gap between tasks (SCHEDULING.md §8.3).
- **Imported events** accept a `PATCH` of these two fields (and `version`) and nothing else; any other field still answers `400 { "error": "Synced events are managed by their calendar feed" }`. A sync keeps them: by the event's UID, and when the feed moved a single event (its occurrence UID changes with its start), the travel moves with it. A sync never changes them, and they are not part of what decides whether a sync changed anything.
- **Planning.** An event's buffers, `[start − before, start)` and `[end, end + after)`, are busy time nothing is planned in (merged with everything else, never added up). A task's way there and back are kept free around each of its blocks, inside that task's windows, and the way there never starts before now. A pin is never moved; one inside a buffer is reported as `locked_conflict` with a reason of type `travel`. A block kept from the last plan that a new buffer covers is planned again.
- **`GET /api/schedule`** (and every reply's `schedule`) gains `shape` and `relaxed`:

```json
"shape": [
  { "kind": "travel", "start_ts": 0, "end_ts": 0, "event_id": "e1" },
  { "kind": "travel", "start_ts": 0, "end_ts": 0, "task_id": "t1" }
],
"relaxed": []
```

`shape` lists what is not work, in start order (ties: kind, then id): for now one `travel` row per event buffer (with `event_id`; busy travel of no event has neither id) and per task's way there or back (with `task_id`). Rows of one owner that touch are one; a row ends at the horizon at the latest; rows that have ended are left out. When day shape is on, a `recovery` row follows each focus session of at least the minimum length (`{ "kind": "recovery", "start_ts", "end_ts", "task_id" }`, where `task_id` is the session's last task); a row cut short by the next block also has `"relaxed": true`. See SCHEDULING.md §8.3. A `transition` row (`{ "kind": "transition", "start_ts", "end_ts", "task_id" }`, naming the block it leads to) covers a gap that a change of kind of activity decides. `relaxed` lists what a deadline relaxed, as `[{ "rule": "utilisation", "task_ids": ["t1"] }]`: with day shape on, a personal task with a soft deadline that used time the day's target keeps free, listed only when that time has more of it done by its deadline (SCHEDULING.md §8.5). When an obligation (a hard deadline) would otherwise be missed, the plan may shorten breaks to the profile's shortest, then drop transitions (SCHEDULING.md §8.4): `{ "rule": "recovery", "task_ids" }` names the obligations of each session followed by a break shorter than the profile's (and of the block after it), `{ "rule": "transitions", "task_ids" }` the obligations either side of a gap shorter than its transition. `relaxed` is in the order recovery, transitions, utilisation; a rule with no task is left out. An issue for a missed deadline may give `{ "type": "breaks", "minutes" }`: the time the shortest breaks still hold in the task's window. An issue's `because` may then hold `{ "type": "kept_free", "minutes" }`, listed first: free time in the task's window that the target holds back. A plan stored before this phase reads with both empty; a row that only ended does not count as a change of plan. The block objects are unchanged.

### 4a.6 New: the operating profile, and turning day shape on

Full sign-in only; no token scope reaches these routes.

| Route | Request | Response |
|---|---|---|
| `GET /api/profile` | – | `{ version, values: { key: { value, source, default } }, transitions: [{ from, to, minutes, source }] }` |
| `PUT /api/profile` | `{ version?, values?: { key: value \| null }, transitions?: [{ from, to, minutes \| null }] }` | the profile as `GET` gives it, plus `schedule`; any other key of the body is `400` with `fields: { key: "unknown" }` and nothing is written |

Keys and ranges (minutes on the 15-minute grid unless said): `day_shape` (boolean; `true` on a new database, `false` with source `migrated` on one from before P4), `focus.preferred_minutes` 30–240 (default 150), `focus.min_minutes` 15–120 (60), `focus.max_minutes` 60–300 (180), `recovery.minutes` 15–120 (45), `recovery.min_minutes` 15–120 (15), `small_task.minutes` 15–60 (30), `utilisation.percent` 10–100 (65, any integer), `sleep.bedtime_minute` 1080–1800 (1410 = 23:30; above 1440 is after midnight, any integer), `sleep.minutes` 240–720 (480), `day.rollover_minute` 0–720 (240 = 04:00), `transition.same_context_minutes` 0–120 (10, any integer), `transition.default_minutes` 0–120 (15, any integer), `obligation.margin_percent` 0–100 (25, any integer; the safety margin before a date, P5: it moves no block, so a change to it never replans from scratch). `source` is `default` (never written), `migrated` or `stated`. `null` returns a key to its default. A transition pair (`from`, `to`: a kind of activity or `*`, not both `*`; `minutes` 0–240) is stated; `minutes: null` removes a stated pair, and a seeded pair goes back to its seed.

- `400 { code: "invalid_request", fields }` names every mistake (`unknown` for a key Flow does not know; `above focus.max_minutes` and the like when min ≤ preferred ≤ max or `recovery.min_minutes` ≤ `recovery.minutes` would not hold on the result); nothing is written.
- `409 { code: "conflict", current }` when `version` is sent and is not the current one; without `version` a write is never stale (§4.2).
- Every write replans (reason `profile.changed`), except one that changes only keys that do not shape the plan (`profile.js` `NOT_SHAPING`: the margin before a date, the focus session's extension, restart and going on, nudges, the active project limit, the budget at home): it makes and stores no plan and answers with `schedule` as stored (review M6). When a value that shapes the plan changes (any key above, or a transition), the replan is fresh: pins and a block in progress stay, everything else is planned again under the new rules. Stating the value a key already has (as "Not now" on the offer does with `day_shape: false`) moves nothing.
- With `day_shape` on the plan uses sessions, breaks, transitions, the share of personal time and the night's sleep (SCHEDULING.md §8); with it off the plan is block for block the plan of P3. `GET /api/day` reports `shape: { on, offer }`, `offer` being true while the value is `false` with source `migrated`.

### 4a.7 New: Start my day

Full sign-in only; no token scope reaches this route (a spoken "good morning" through `/api/say` starts the day too, `POST /api/say` item 6).

| Route | Request | Response |
|---|---|---|
| `POST /api/day/start` | `{ at?, source? }` | `{ ok: true, day, already_started, schedule }` |

- **The day** is the one `at` belongs to by the rollover (`day.rollover_minute`, 04:00): at 01:00 it is the day before, and up at 03:50 but sent at 04:20 starts the day before too. `day` is that day's entry as `GET /api/day` gives it, with `started_at` and `start_source` set.
- `at` (epoch ms, default now) is when the owner got up: not in the future and not more than six hours ago. `source` is `button` (default), `voice` or `widget`. Anything else is `400 { code: "invalid_request", fields }` (`at`: `out of range`; `source`: `invalid`) and nothing is written.
- **Once a day.** The first start writes the day's `day_state` row. Any later start the same day answers `200` with `already_started: true`, the stored `started_at` and `start_source`, and the current plan; it writes nothing.
- **With day shape on** the first start replans (reason `day.started`): a block of that day that began before now is not kept, except pins: it was planned while the owner slept, and its work is planned again from now under every rule. Blocks still ahead keep their places as in any replan, and a later day's block moves only where an ordinary replan at that moment would move it, or for a deadline (docs/SCHEDULING.md §8.2). Today, from now, is never planned with less than an ordinary replan would plan. Work windows and the night do not move: a late start makes the day shorter. **With day shape off** the start is recorded and nothing is planned.
- Nothing starts the day by itself: opening the app or reading the day never writes it.

### 4a.8 How the web UI and the app use these (built)

- **Is this a P4 server?** The UI reads `GET /api/day?count=7` with every full load; a `404` (or any failure) means "a server before P4": no offer, no "Start my day", no day-type menu, no "Day shape" settings, no "More" fields for kind of activity or travel, and Settings saves hours as before (no `overnight`). A plan without `shape` or `relaxed` and a task without `context` read as empty.
- **The offer.** While `shape.offer` is true the calendar shows one card (sessions, breaks, the share of personal time, the night) with "Turn on" and "Not now"; each sends `PUT /api/profile { values: { day_shape } }` once. Nothing else about day shape asks for attention while it is off.
- **Start my day.** Shown in the calendar header while `shape.on` and today's `started_at` is `null`; it sends `POST /api/day/start { source: "button" }`. The app's own launches (its widget, and the "Start my day" shortcut of its PWA) open `/?action=start-day` and tell the shared UI so (`platform.launch`), or send the running page a `flow:open` event with `{ modal: "start-day" }`; once the page has loaded, both do what the button does, and only when the button would be shown (otherwise nothing happens), and the address loses `?action=start-day` once acted on. The address alone starts nothing: a link to `/?action=start-day` from anywhere else is removed from the address and the day is not started.
- **Day types.** Each day header of the calendar names its day type and opens a menu of them (from today on); a choice is `PUT /api/day/:day/profile`, "Back to usual" sends `null`.
- **Drawing.** `shape` rows are drawn as breaks, transitions and travel; event titles add their travel minutes. With day shape on, the day's windows and the night are tinted (`GET /api/day`), and blocks less than 15 minutes apart are drawn joined as one session.
- **Settings.** "Day shape" shows `GET /api/profile` as a switch, a sentence and an "Advanced" fold (the numbers with their defaults, office days through `PUT /api/weekdays`, the office commute through `PATCH /api/day-profiles/office`, and the transition pairs). A `400` marks the fields named in `fields`; a `409` shows the current values. Hours whose end is not after their start are sent with `overnight: true` when the server is from P4 on.
- **Forms.** The task form's "More" holds the kind of activity and the travel minutes; an imported event's form accepts travel only. `schedule.relaxed` is shown as one sentence on each task it names; the new `because` types have their own words.
- **The phone.** The widget's items gain `kind: "break"` rows from `shape` (`recovery` rows only); reminders never announce a break. The page passes the widget `day: { can_start, started, day, until }` (`{ can_start: false }` on an older server); see `APP.md` §1.2.

---

## 4b. P5: freedom and the next action (built, firm)

Everything here is **read**: worked out at the moment of the request from the planner's input (`planInput`) and the stored plan (`readPlan`), with one `now`. Nothing is stored, nothing is planned, the revision does not move. No percentage or score appears anywhere. Full sign-in only: no token scope reaches these routes (the spoken door is `POST /api/say`, §3). Clients ignore fields and values they do not know.

**Status and unknowns** (every reply below): `status` is `confirmed` when `unknowns` is empty, else `estimated`. Unknown types: `captures_pending` (`count`: spoken or typed captures not yet sorted; commands are never counted), `inbox_open` (`count`: inbox items of kind task or event still open), `calendar_failed` (`sources`: names of calendars whose last sync failed), `plan_stale` (the last replan failed, or there is no plan yet). A client that does not know a type still treats the answer as an estimate.

### 4b.1 New: `GET /api/today`

```json
{ "now": 1893999600000, "day": "2030-01-07", "status": "estimated",
  "unknowns": [ { "type": "captures_pending", "count": 2 } ],
  "current": { "kind": "task", "id": "t1", "block_id": "b1", "title": "Write report", "start_ts": 0, "end_ts": 0 },
  "next_action": {
    "kind": "task", "task_id": "t1", "title": "Write report", "until": 0, "minutes": 90,
    "reason": [ { "term": "past_recommended_start", "at": 0 }, { "term": "deadline", "deadline_ts": 0, "deadline_kind": "hard" } ],
    "alternatives": [ { "kind": "task", "task_id": "t2", "title": "Expenses", "until": 0, "minutes": 30, "reason": [ { "term": "planned_next", "start_ts": 0 } ] } ] },
  "freedom": { "free": false, "context": "own_time", "until": null,
               "because": { "kind": "obligation", "id": "t1", "title": "Write report", "at": 0, "firm": true },
               "caution": [ { "task_id": "t9", "title": "Tax return", "short_minutes": 90, "deadline_ts": 0 } ],
               "open_minutes_today": 135, "flexible_minutes_today": 60 },
  "next_transition": { "at": 0, "kind": "event", "id": "e1", "title": "Dentist", "firm": true, "leave": true },
  "next_commitment": { "type": "event", "id": "e1", "title": "Dentist", "start_ts": 0, "leave_at": 0 },
  "obligations": [ "the first three of GET /api/obligations" ],
  "overload": null,
  "firm_until": 0 }
```

- `200` always for a signed-in owner, also before any plan (`plan_stale`; the next action is then `free` or `idle` by the windows alone).
- `current`: what covers now, first of: a timed event (`event`: `id`, `title`, `start_ts`, `end_ts`), travel (`travel`: busy travel or commute, or a travel row of the plan; `id`/`title` of its event or task, else `null`), a break (`break`: a recovery row; `start_ts`, `end_ts`), a planned block (`task`: `id` is the task, `block_id`, `title`); else `null`. All-day events are never here, nor anywhere in this section.
- `next_action.kind`: `event` (stay in it), `prepare` (on the way, or time to leave within 15 minutes: `event_id` or `task_id`, `title`; a commute has `title: null`), `rest` (a break, or the night), `task` (`task_id`, `title`), `free` (own time nothing needs), `idle` (fixed work hours with no work that fits, or something due that cannot start before the next boundary). `until`: when this recommendation stops holding (`null` when nothing ends it); `minutes`: from now to then. `alternatives`: at most two tasks, never for `event`, `prepare`, `rest`. The rule is in `SCHEDULING.md` §9.
- `reason`: one or two terms, each with the fields its words need: `event_now` (`end_ts`), `leave_by` (`at`, `start_ts`), `break_due` (`end_ts`), `sleep` (`end_ts`), `at_risk` (`short_minutes`; `deadline_kind`, added after P5's first release — an older server's is the kind of the `deadline` term with it), `past_recommended_start` (`at`), `deadline` (`deadline_ts`, `deadline_kind`), `planned_now` (`start_ts`, `end_ts`), `planned_next` (`start_ts`; on an `idle` answer also `task_id` and `title`: the block of the plan that comes before the working hours end, which ends the answer), `in_progress`, `asap`, `continues_project` (`project_id`), `fits_before` (`at`), `time_is_yours` (`until`), `work_hours` (`end_ts`), `nothing_fits`, and in 6b `in_session` (`until`) and `paused` (`since`) (§4d.3). A client that does not know a term leaves it out.
- `freedom.context`: `event`, `travel`, `sleep`, `work_hours`, `own_time`. `free` is true only in own time with no block of the plan running now and nothing owed due now; `until` is then the next boundary and `because` that boundary (`{ at, kind: event|pin|obligation|planned|work_hours|sleep, id?, title?, firm, leave? }`; `planned`, added after P5's first release: the next planned block of a task with a date, hard or soft — a block of an undated task does not end free time and is counted in `flexible_minutes_today`); when not free, `until` is `null` and `because` says why (`{ kind: event|travel|sleep|work_hours|obligation|block, id?, title?, at (when it ends, or the obligation's recommended start), firm }`; `block`: a block of the plan is running now, `at` the end of its session). A client that does not know a kind says nothing for it. `caution`: hard obligations the plan cannot meet, at most three, whatever `free` says. `open_minutes_today`: personal and discretionary time to the end of the owner's day (bedtime with day shape on, else the rollover) with nothing in it; `flexible_minutes_today`: the minutes of blocks there nothing is owed for and not pinned. Fixed work hours count for neither.
- `next_transition`: the first boundary (shape as `because` above, `title` and `leave` always present), or `null`. `next_commitment`: the next timed event, with `leave_at` (its start less its way there), or `null`. `next_block` (added after P5's first release): the first block of the plan that starts after now, `{ block_id, task_id, title, start_ts, end_ts }`, or `null`; a glance of Today holds no longer than its start.
- `overload`: `null`, or `{ "work": { "needed_minutes", "available_minutes" }, "personal": { … }, "at_risk", "unplanned_minutes" }` when an area has more work left than free time to the horizon (personal time counted at each day's target with day shape on), or the plan holds a deadline issue: `at_risk` counts `hard_deadline_miss` and `window_too_small` issues, `unplanned_minutes` sums the shortfalls of `no_room_in_horizon`.
- `firm_until`: now plus the freeze window (120 minutes): a block that starts after it, is not pinned and has no hard deadline may still move.
- `can` (added in 6a): what this server can do beyond reading, `{ "undo": true, "reset": true, "take": true, "focus": true, "nudges": true }`: take a change back (§4c.2), plan the rest of the day again (§4c.4), take time off (§4c.5), keep focus sessions (§4d, added in 6b), speak up (§4e, added in 7a; with `coaching`). A server without `can` has none of them; a client shows a part only when its key is `true`.
- `session`, `session_ended`, `current.session_id` (added in 6b): §4d.3.
- `zone` (added after P5's first release): the IANA zone the plan is made in (`settings.timeZone`), or `null` when none is set. A client says every time and "today" of this answer on that zone's clock; without it (an older server), on its own.

### 4b.2 New: `GET /api/obligations`

`{ now, status, unknowns, obligations: [...] }`, every open task with a date (events are commitments, not in this list):

```json
{ "type": "task", "id": "t1", "title": "Write report", "class": "commitment",
  "deadline_ts": 0, "deadline_kind": "hard", "remaining_minutes": 180, "margin_minutes": 45,
  "latest_start": 0, "recommended_start": 0, "planned_start": 0, "planned_end": 0,
  "state": "protected", "short_minutes": 0 }
```

- `class`: `commitment` (a hard date), `responsibility` (owed to someone else, a soft date, or ASAP), `rest`, `household`, `professional`, `personal_project`, `optional`; derived, never stored.
- `latest_start`: the latest moment from which the planner, given the task alone, still makes the date: walked back through the time the task can be worked on, then checked with the planner and moved earlier until it holds (`SCHEDULING.md` §9); `recommended_start` adds the safety margin (`obligation.margin_percent`, default 25%, at least 15 minutes) in what the rest of the plan leaves, and is confirmed with the whole planner, the rest of the plan followed until then. `estimated: true` (optional; absent when false) marks a row whose starts could not all be checked within the reading's budget (Today checks the nearest dates and confirms the first row it shows; `GET /api/obligations` checks more and confirms the first rows within eight whole-planner checks): its starts are the walk's guess, said as "about". A client that does not know the field shows the starts as they are. `planned_start` / `planned_end`: the first and last of its blocks, or `null`.
- `state`: `protected` (the plan meets it: it places every minute left before the date, counted as the planner counts it, and holds no issue of any kind for the task), `due_to_start` (protected, its recommended start has passed and nothing of it is running), `at_risk` (the plan misses it: a deadline issue, any other issue for the task such as `no_room_in_horizon`, or minutes left unplaced before the date, hard or soft), `behind` (what is left no longer fits: `latest_start` and `recommended_start` are `null`, `short_minutes` says by how much), `later` (due after the horizon; not judged, starts `null`). `short_minutes` is also set for `at_risk` (what the plan falls short). Where the stored plan holds a deadline issue for the task (`hard_deadline_miss` or `window_too_small`, §4.1), `short_minutes` is that issue's `shortfall_minutes` (at least 1: a plan short by under a minute rounds its issue to 0, and Flow says it as the minute it is), whatever the backward walk found: where the two disagree, the answer follows the plan. Every "N minutes short" Flow returns or says for such a task (the obligation, `freedom.caution`, the `at_risk` reason term, the facts of `GET /api/explain`, the spoken answers of §3) is that number. The answer follows the plan: one the plan meets is never `at_risk` or `behind`; when the walk gave its time to another due at the same moment, its planned start is its latest start and the row carries `follows_plan: true`.
- **From P11** (§4k.4) each row gains `margin_percent`, the margin its recommended start was worked out with (the stated `obligation.margin_percent`, or a larger learned one), and, only when a learned row was used and moved the recommended start earlier than the stated margin does (review H2), `margin_learned: { scope, key, name, percent, observed, median_x100, changed_at, said, short }` (`short` since the review: "Earlier because work in ‘Shed repairs’ has run about 1.5 times over."; a kind: "Earlier because admin work has run …"). A larger margin never makes the start later (review H1); where it moves nothing, the row is the stated margin's, with `margin_percent` the stated one. `latest_start` never reads a margin. A client that does not know the fields shows the row as before.
- Order: `behind` and `at_risk` first by deadline, then by recommended start, `later` last.

### 4b.3 New: `GET /api/freedom/check`

"Could I take this time off?" Exactly one of: `?minutes=120` (from now), `?minutes=60&from=<ms>`, `?span=tonight`, `?span=after_current&minutes=60` (from the end of the event or planned block covering now, else now). A GET: it plans twice in memory and writes nothing (no plan row, no revision, no client woken).

```json
{ "ok": true, "verdict": "no", "span": { "from": 0, "to": 0, "name": "tonight" },
  "moved": [ { "task_id": "t2", "title": "Expenses", "minutes": 60, "to_ts": 0, "later_day": true } ], "moved_count": 1,
  "late": [ { "task_id": "t1", "title": "Write report", "deadline_ts": 0, "deadline_kind": "hard", "short_minutes": 90 } ],
  "unplanned_minutes": 0,
  "pinned_inside": [ { "block_id": "b7", "task_id": "t7", "title": "Call", "start_ts": 0, "end_ts": 0 } ],
  "largest": { "from": 0, "to": 0, "minutes": 75, "exact": true },
  "status": "confirmed", "unknowns": [], "caution": [] }
```

- `verdict`: `no` (a hard date is shorter with the time taken), `yes_but` (only a soft date is shorter, or `unplanned_minutes` of planned work find no room), `yes`. Compared with the plan the next replan would make without the span (`SCHEDULING.md` §9).
- `span=tonight` is the evening of the owner's day by the rollover (after midnight and before the rollover it is still the day before): from the latest of now and the end of the day's last fixed work window (on a day without fixed work, 17:00 of the day), so it never spans work, to the end of the owner's day (bedtime with day shape on: the first night that has not ended by the evening's start, so a bedtime after the rollover counts; else the end of the day's last window).
- `span.name`: `tonight`, `after_current`, or `null` for a plain length. `moved`: at most five, largest first; `moved_count` is how many there are; `to_ts` is where the work goes next (`null`: nowhere in the horizon), `later_day` whether that is after the owner's day of `from`. `late`: hard first, then by date; `short_minutes` is the shortfall with the time taken. `pinned_inside`: pinned blocks in the span; they stay.
- `largest`: only with `no`, a stretch from `from` that is not a `no` while fifteen minutes more is, or `null` when none was found. The planner is not monotone (a shorter stretch can be a `no` where a longer one is not), so it is searched downward from the span asked, a quarter hour at a time, at most two tries: the first that fits is the largest, `exact: true` (every longer one up to the span asked was tried and is a `no`; said "at most"). Past those tries a halving finds one that fits, `exact: false`: it fits, but a longer one might too. `null` means none was found by that search. At most two plus about log₂ of the quarter hours asked more what-if plans (eight for twelve hours). A client that does not know `exact` reads the stretch as one that fits.
- `caution`, `status`, `unknowns`: as `GET /api/today`.
- Errors: `400 { "error", "code": "invalid_request", "fields" }`: `minutes` `invalid` (missing or not a whole number), `out of range` (15–720), `off step` (not on the 15-minute grid); `from` `invalid`, `out of range` (more than a minute ago, or past the horizon), `invalid` with `span=after_current`; `span` `invalid` (unknown, or `tonight` with `minutes` or `from`), `over` (tonight has ended: after the last window, or in the night), `none` (the day's hours end with its work, or it has none: there is no evening to take).
- Full sign-in only.

### 4b.4 New: `GET /api/explain`

Why. `?type=recommendation` (the default) or `?type=block&id=<block id>`; from P7a also `?type=nudge` and `?type=issue` (§4e.3). Reads only.

```json
{ "type": "recommendation", "subject": { "kind": "task", "task_id": "t1", "title": "Write report" },
  "reasons": [ { "term": "past_recommended_start", "at": 0 }, { "term": "deadline", "deadline_ts": 0, "deadline_kind": "hard" } ],
  "facts": { "remaining_minutes": 180, "latest_start": 0, "recommended_start": 0, "planned_start": 0, "deadline_ts": 0, "deadline_kind": "hard", "state": "due_to_start", "short_minutes": 0 },
  "status": "confirmed", "unknowns": [] }
```

- **Recommendation**: `subject` is today's next action (`kind` as `next_action.kind`, with `task_id` or `event_id` when it has one, `title` or `null`); `reasons` are its reason terms as `GET /api/today` gives them at the same moment (one function: they cannot disagree); `facts` is its obligation row (§4b.2, the fields above) when it is one, else `null`.
- **Block**: `subject` is `{ kind: "block", block_id, task_id, title, start_ts, end_ts }`; `reasons` are up to two terms, the first that apply in this order: `pinned` (the owner put it there), `in_progress`, `deadline_first` (`deadline_ts`: its task has a hard date), `relaxed` (`rule`: `recovery`, `transitions` or `utilisation`; the plan went over that rule for its task), `earliest_start` (it starts at its task's earliest start), `kept` (`since`: it has stood there since the plan made then), `order` (`by`: `in_progress`, `asap`, `deadline`, `priority` or `age`, the first field of the planner's order that puts it before `task_id`: the task of the next block after it that competes with it, of the same area, without a hard date, free to use this block's time; none such, no `order`), then, only when none of those applies, `first_free` (no stretch of its hours from now, or its earliest start, to it was free and as long as its minimum block) or else `placed` (the plan fitted it around what it placed first: added after P5's first release, so every block has a reason), and last `tentative` (after `firm_until`, not pinned, no hard date: it may still move). Every reason is checked over the corpus (every block has one that is not `tentative`, and none is false). A client that does not know a term leaves it out. `facts` as above for its task.
- Errors: `400 invalid_request` with `fields.type: "invalid"` (another type) or `fields.id: "required"`; `404 not_found` for an unknown block. Full sign-in only. A client that does not know a term leaves it out.


### 4b.5 How the web UI and the app use these (built)

- **Today first.** A server that answers `GET /api/today` opens on **Today**, with a Today tab before the calendar (sidebar and bottom bar); one that answers `404` opens on the calendar with no tab, as before P5. `/?view=today` (the app's "What now?" launch and PWA shortcut) and the page event `flow:open { view: "today" }` open it; on an older server they show the calendar.
- **What it shows.** What covers now (unless it is the task recommended: a task planned now is said once, as the recommendation, and the free line then says "Planned until 15:00"); the one next action in one line with one sentence of why (a task opens its form) and at most two alternatives; free or not and until when ("Free until 18:30 · 1 h 30 min left — then leave for “Dinner”", "Working hours until 17:00", never "free" in fixed work hours; free time that runs past today, which happens with day shape off, is "Free for the rest of today" with no countdown and no boundary, while free time to a bedtime after midnight still counts down); a hard date the plan cannot meet as a caution (⚠, for hard dates only); every time on the clock of `zone` when the server sends it; the next commitment; the open time left. "Start my day" is its one primary button when the day can be started. With `status: "estimated"` an "Estimate" fold says what Flow is missing. Everything else sits behind two folds: **Deadlines** (the first three of `obligations`, all of `GET /api/obligations` on asking, and the overload sentence; a soft date is said more gently: "meant for Fri 12:00" against "must be done by Fri 12:00", and one that slips is "later than you meant, by 30 min", never "short"; no row says "0 min short") and **Could I take time off?** (the next hour, the next two hours, tonight: `GET /api/freedom/check`; tonight is answered in one sentence, "Yes, you can take tonight off (18:00–23:00): nothing would be late."; the answer always ends "Nothing has been changed or reserved."). No percentage or score is shown.
- **No new polling.** Today is read with every full load (in the same `Promise.all` as the lists) and again, alone, inside the existing 30-second revision check once its answer has run out (the first of `next_action.until`, `next_transition.at`, `freedom.until`, `firm_until`). The countdown and the "until" words follow the device clock once a minute with no request. Offline, the saved answer is shown "as of" its time, without a countdown.
- **Calendar.** With Today known, a block that starts after `firm_until`, is not pinned and has no hard date is drawn with a dashed edge and its title says "may still move". A task form opened from a block reads `GET /api/explain?type=block&id=…` once and shows "Why here: …"; a `404` shows nothing.
- **Extra hours.** An `add_window` option is offered as "Work until 18:30 on Thursday (1 h 30 min more)" and taken with `POST /api/day/:day/windows` (`source: "option"`). The day's menu lists each of its `extra_windows` as "Extra hours 17:00–18:30" with **Remove** (`DELETE /api/day/:day/windows/:id`).
- **Settings.** Day shape → Advanced (shown while day shape is on) gains "Safety margin before a deadline (%)" (`obligation.margin_percent`) when the profile has the key.
- **Older servers.** Each feature hides on a `404` or a missing field: no Today tab, no folds, no "Why here", no option it does not know, no extra-hours line. An older UI against this server sees only added fields (`extra_windows`, the margin key, an option `add_window` it skips) and new routes it never calls (`server/test/component/today-compat.test.js`).
- **The phone.** The page hands the native side a glance of Today with the widget's data (`FlowWidget.update({ items, day, today })`, shape in the app's README, "What the page tells the native side"), and task reminders of today's first deadlines add "must be done by …" or "due …", and "— start now". See `APP.md` §1.2.

## 4c. P6a: the journal, undo, Reset My Day, time off (built, firm)

Everything here is additive: a client that does not know a field leaves it out, and no reply loses one.

### 4c.1 Changed: every write that is an act answers with its line

Each route below is one **act** (one line in the journal, with the rows it changed, `docs/ARCHITECTURE.md` §7.2). Its reply gains `"journal": { "id", "summary", "undoable" }`, or `"journal": null` when nothing changed (a save of what was already stored). A summary says times on the clock voice uses ("2:05 PM", "3 PM", in the planning zone), since it is also read out ("Took back: …").

| Route | Verb | Summary |
|---|---|---|
| `POST /api/tasks` | `task.create` | "‘T’ added" |
| `PATCH /api/tasks/:id` | `task.done` / `task.reopen` / `task.update` | "‘T’ marked done" / "‘T’ open again" / "‘T’ changed: deadline, estimate" |
| `DELETE /api/tasks/:id` | `task.delete` | "‘T’ deleted" |
| `POST`/`PATCH`/`DELETE /api/projects…` | `project.create` / `.update` / `.delete` | "Project ‘P’ added" … (the reply of `POST` and `PATCH` is the project with `journal` beside its fields; of `DELETE`, `{ ok, journal }`) |
| `POST`/`PATCH`/`DELETE /api/events…` | `event.create` / `.update` / `.delete` | "‘E’ added" …; a repeating event, or any change to a series, is recorded with `undoable: false` (`why_not: "repeating"`); a change to the travel of an imported event with `why_not: "calendar"` |
| `PATCH /api/blocks/:id` | `block.pin` / `block.unpin` | "‘T’ 2 PM pinned" / "… free to move again" |
| `POST /api/schedule/replan` with `fresh: true` | `plan.fresh` | "Planned again from scratch"; `journal: null` when no block moved. Without `fresh` it is not an act and the reply has no `journal` |
| `PUT /api/day/:day/profile` | `day.type` | "Thursday 10 January is now ‘Day off’" / "… is back to its usual type" |
| `POST`/`DELETE /api/day/:day/windows…` | `day.hours` | "Thursday 10 January: work 5 PM–6:30 PM added" / "… taken away" |
| `POST /api/day/start`, "good morning" by voice | `day.start` | "Day started at 10:40 AM" (a day already started: `journal: null`) |
| `POST /api/capture-items/:id/apply`, `PATCH /api/capture-items/:id` | `capture.apply`, `capture.item` | "‘T’ added from the inbox" / "‘T’ dismissed" (the item reply gains `journal`; an item applied names the task it made as its entity) |

- The actor is the owner (`user`) or the integration token (`integration:<token id>`). Tasks made from something said are Flow's own act (`actor: "system"`, `verb: "capture.sort"`, `policy: "capture.create_task"`, linked to the capture: "3 tasks from what you said at 2:05 PM: ‘A’, ‘B’, ‘C’"; when it made one task, the line names it as its entity); a task a buddy adds is the buddy's (`buddy:<id>`, `buddy.task`).
- Any other write that changes rows leaves one **audit** line (`verb: "audit"`, `undoable: false`, `why_not: "audit"`) that says what kind of thing changed and names no value ("Settings changed", "A calendar was added"; making or revoking an access token leaves "An access token was made" or "An access token was revoked", never its name, scopes or secret). Writes that leave none: sign-in and `/api/ai/*`, `POST /api/capture` and `POST /api/say` (the words are their own record; what they cause is an act), `/api/notifications` (read marks), `POST /api/nudges/read` and `DELETE /api/nudges` (read marks, §4e.2), an undo (it is its own act).
- A request that is refused (`400`, `404`, `409`) leaves no line. A write whose act changed nothing (no row differs, bookkeeping aside) does not move `GET /api/revision`, as before.

### 4c.2 New: recent changes and undo

Full sign-in only: no token scope reaches these routes.

| Route | Request | Reply |
|---|---|---|
| `GET /api/journal` | `limit` 1–200 (default 50), `before` (a `ts`: older lines), `before_id` (with `before`: the id of the last line read, so the next page starts right after it, lines of the same millisecond included; a line pruned meanwhile is ignored), `entity` (`task:<id>`, `event:<id>`, `project:<id>`: the lines that name it, and those that changed its row under another name, such as a project deleted, a capture sorted or an undo, while their images are kept) | `{ entries: [line], more }`, newest first; `400 invalid_request` with `fields` |
| `GET /api/journal/:id` | – | the line with `changes: [{ table, row_id, op, title, fields: [{ name, before, after }] }]` (`fields` for an update only; `changes` is empty once the images are older than 7 days); `404 not_found` |
| `POST /api/journal/:id/undo` | – | `200 { ok: true, journal, undone: { id, summary }, notes: [string], schedule }`; `404 not_found`; `409` with `code` and `error` (a sentence): `already_undone`, `not_undoable` (with `why`: `repeating`, `calendar`, `audit`, `too_large`, `is_undo`), `too_old` (`why: "too_old"`), `moved_on` (with `blocked: [{ table, row_id, title, why: "changed" \| "missing" \| "exists" \| "taken", fields? }]`; `taken`: a thing kept up at home would come back with a name another holds since, "Not taken back: ‘Kitchen’ has the name of another thing kept up at home. Nothing was changed." (review L1); `blocked` may be empty when the database refused the write for a reason the checks do not name, and is empty when a plan-only act (a reset, a plan made again) is asked to be taken back and its plan of before cannot be given back at all: time has moved on, or a focus session or a task resting holds every block where it is; an undo never says it took back something it did not change) |

A line: `{ id, ts, actor, kind, verb, summary, entity: { type, id } | null, undoable, why_not, undone_at, undo_of, plan_id, policy, capture_id }`. A line older than 7 days reads `undoable: false`, `why_not: "too_old"` (its images are gone or about to go).

- **All or nothing.** An undo is applied only when every row the act changed is still as the act left it; otherwise it is refused with `moved_on`, names what changed ("Not taken back: ‘Report’ was changed after it. Nothing was changed."), and writes nothing: no row, no line, no revision. The rows are given back exactly or the undo is refused. The plan of before is given back exactly when it can be (tasks, times, pieces and pins as they were: the undo comes before any other plan and the planner can place every block where it was); when it cannot, it is made again from the rows given back, the undo succeeds, and `notes` end with one plain sentence: "2 things have new times." ("1 thing has a new time."), counting the tasks whose blocks ahead differ in time, piece or pin; a block given a new id at the same time is not a new time. When everything is back, nothing more is said.
- An undo is itself a line (`verb: "journal.undo"`, `undo_of`, `undoable: false`); the line undone gets `undone_at`. A second undo of the same line (a retried request) answers `409 already_undone` and changes nothing.
- Undone rows get a new `version`: a device holding an older copy is told (`409 conflict` with the current row, §4.2).
- Time worked (`done_minutes`, `done_at`) recorded after an act is never set back: such an undo is refused.

### 4c.3 Changed: `GET /api/explain?type=block` gains `placed`

`placed: { at, reason, journal_id } | null`: the plan that last placed or moved the block (when it was made and its reason, as `GET /api/status` names reasons), and the line of the act that caused it (`null` when it was the clock, a sync or start-up). `null` once that plan is no longer stored (the newest 20 are).

### 4c.4 New: `POST /api/day/reset` (Reset My Day)

Body `{}` (optional `scope: "today"`; any other `scope` → `400 invalid_request`, `fields.scope`). Full sign-in only. With day shape on or off.

```json
{ "ok": true, "day": "2030-01-07", "changed": true, "schedule": { … },
  "moved": [{ "task_id": "t2", "title": "Expenses", "minutes": 60, "to_ts": 1894110000000, "later_day": true }],
  "moved_count": 1, "later_minutes": 60, "kept": { "events": 1, "pins": 1 },
  "short": [{ "task_id": "t1", "title": "Tax return", "deadline_ts": 1894122000000, "short_minutes": 60 }],
  "journal": { "id": "j7", "summary": "Planned the rest of today again from 3 PM", "undoable": true } }
```

- The rest of today (the owner's day by the rollover) is planned again from now: today's unpinned blocks, begun or ahead, are let go; events, pins and `done_minutes` are kept; later days move only as an ordinary replan would (`docs/SCHEDULING.md` §9). Reason `day.reset`.
- `moved`: tasks whose blocks today are not where they were, largest first (at most five; `moved_count` says how many), with where each goes next (`to_ts`, `null` when nowhere) and whether that is a later day. `later_minutes`: minutes planned for the rest of today before that are not today now. `short`: hard dates the new plan cannot meet, most urgent first (at most three).
- Nothing to change: `changed: false`, `journal: null`, no plan stored, no line, no revision. A second reset at once is that.
- Undo (`POST /api/journal/:id/undo`) gives back the plan of before; when it cannot be given back exactly (a block has begun or passed since), its `notes` end with "2 things have new times."

### 4c.5 New: `POST /api/freedom/take`

Body `{ "span": "tonight" }` or `{ "minutes": 60, "from"?: ts }`, optional `"force": true`; validated exactly as `GET /api/freedom/check` (the same resolver), except that `span: "after_current"` is refused (`400`, `fields.span`; that is an extension) and `force` must be `true` or `false` (`fields.force`). Full sign-in only.

| The check says | Reply |
|---|---|
| `yes`, `yes_but` | `201 { ok: true, verdict, event, moved, moved_count, late, unplanned_minutes, pinned_inside, schedule, journal }` |
| `no`, without `force` | `200 { ok: false, code: "not_feasible", …the check's answer (with largest) }`; nothing is written, the revision stays |
| `no`, with `force` | as `yes`, with `forced: true`; the plan's issues then report what is short |
| a "Time off" event already covers the span | `200 { ok: true, already: true, event }`; nothing is written |
| a "Time off" event runs into the span (it holds its start, not its end: another hour asked for while in one) | as `yes`: that event is made longer to the span's end (one act, `time.off`; its undo gives back the end it had) instead of a second event |

- The time is held by one ordinary event `{ title: "Time off", start_ts, end_ts }` (as `POST /api/events` makes one: listed, editable, deletable), written as one act (`verb: "time.off"`, `reason: { verdict, forced, late: [task ids] }`), then planned around (reason `time.off`). Pinned blocks inside stay and are named in `pinned_inside`.
- `verdict`, `moved`, `late`, … are those of the check at the same moment: the reply never says more or less than the check did.
- Undo (`POST /api/journal/:id/undo`) removes the event and plans again.

### 4c.6 New: `GET /api/autonomy` (what Flow does by itself)

Full sign-in only; reads only (nothing is stored).

```json
{ "levels": ["auto", "notify", "confirm"],
  "classes": [
    { "class": "plan.replan", "level": "auto", "does": "Moves blocks that are not pinned, …", "owner_can": "Pin a block. …", "changeable": false, "floor": false },
    { "class": "capture.create_task", "level": "auto", "does": "Makes a task from a clear commitment in something said", "owner_can": "Switch it", "changeable": true, "setting": { "where": "settings", "key": "capture.autoCreateTasks" }, "floor": false },
    { "class": "buddy.create_task", "level": "notify", … },
    { "class": "record.delete", "level": "confirm", "floor": true, … }, … ] }
```

- `auto`: done without asking. A change of a record (a task made from something said) is journaled and can be undone; the plan following the clock (`plan.replan`: the tick, a calendar read, start-up) leaves no line and is not undone: pin a block to keep it. `notify`: done, journaled and undoable, and a line in the in-app notification list. `confirm`: never done by Flow; it waits for the owner's own act.
- `changeable`: the owner has a switch for it, named by `setting` (`where`: `settings` or `profile`); a floor class is `confirm` whatever is stored. A client that does not know a class leaves it out.
- Every act of Flow's own or of a buddy names its class in its journal line (`policy`) and never deletes a task, an event or a project.

### 4c.7 How the web UI and the app use these

- **Knowing the server has 6a.** Today says it (`can`, §4b.1), so nothing more is asked: the reset link shows only with `can.reset`, **Take it** only with `can.take`. An older server sends no `can`, and none of them shows. Settings → Changes reads `GET /api/autonomy` when it opens (it needs the classes); a `404` there shows no Changes section. The undo line needs no check: it appears only when a write's reply carries `journal` with `undoable: true`, which an older server never sends.
- **The undo line** (`web/src/components/UndoBar.jsx`) shows the `summary` of the last undoable write for 10 seconds, held while hovered or focused; **Undo** posts `POST /api/journal/:id/undo` and loads the plan from its reply. A `409` is shown in the server's own words (`error`); when the server cannot be reached the line says that nothing was changed.
- **Recent changes** (`Changes.jsx`, Settings → Changes) reads `GET /api/journal?limit=50` when opened and pages with `before` and `before_id` (an older server ignores `before_id`). **What Flow does by itself** lists the classes of `GET /api/autonomy` that are not `floor` and whose level it knows, then says the floor in one sentence ("Flow never deletes anything, changes your hours or sends data out by itself."); a line that is only a note (`why_not: "audit"`) shows no reason beside it; the one switch shown is `capture.autoCreateTasks` (`PUT /api/settings`).
- **Reset** is `POST /api/day/reset {}` from Today's "Plan the rest of today again" (shown once the day can no longer be started), and from the launch `reset-day` (the app's `FlowIntent`, or the PWA shortcut `/?action=reset-day`, acted on only when the app launched it). **Take it** posts `POST /api/freedom/take` with the span the check asked about, and `force: true` only from **Take it anyway** under a no.
- **The phone** (`flow_calendar_app` `src/reminders.js`): after **Mark done** on a reminder succeeds, a quiet notification offers Undo for two minutes with the reply's `journal.id`.

## 4d. P6b: focus sessions (built, firm)

Everything here is additive. A session is the owner saying what they are working on now: Flow holds its time in the plan, counts the minutes it actively ran onto the task once (`done_minutes`, `done_at`), and says what holding it cost. There is at most one open session.

### 4d.1 A session

```json
{ "id": "s1", "task_id": "t1", "title": "Write report", "state": "running", "pause_kind": null, "ended_how": null,
  "started_at": 1894010400000, "planned_end": 1894014000000, "until": 1894014000000, "paused_at": null, "ended_at": null,
  "active_minutes": 25, "extended_minutes": 0, "continued_minutes": 0, "planned": true, "step_minutes": 30,
  "held": true, "rest_until": null }
```

- `state`: `running`, `paused` (`pause_kind`: `pause` or `interruption`), `ended` (`ended_how`: `done`, `stopped`, `abandoned`, `lapsed`, `switched`). `until`: the end of the time the session holds (`null` once interrupted or ended). `planned_end`: the `until` it started with. `planned`: it started on a block the plan had for that task.
- `active_minutes`: the minutes it ran, paused time excluded. They are added to the task when the session pauses, stops, ends or is marked done; never twice, and minutes reported meanwhile (`PATCH /api/tasks/:id`) are not counted again.
- `held`: the plan keeps its time (`running`, or a short pause until `until`); `false` after an interruption or a released pause.
- `rest_until`: after **Stop for now**, a switch or an interruption, the task is not planned again before the time the session held runs out (unless a session on it starts again), but never so long that its hard date becomes short: then it rests until the latest quarter hour that still meets the date, or not at all (`null`). The page says a session a start stopped ("Stopped “Email” after 25 min.") and each hard date a step made short (`consequences.short`) on Today for a minute; the phone says the first in a notification after Start.
- `step_minutes`: what **+30 min** asks for (profile `focus.extension_minutes`).

### 4d.2 Routes

Full sign-in only: no token scope reaches them (a say token reaches the spoken commands of §3 through `POST /api/say`, nothing else). Every reply that changed something carries `journal` and `schedule`; a refused extension (`ok: false`) carries `journal` (its failure line) and no `schedule`, and an `already_running` start carries the schedule as it is and `journal: null`. A refused call writes nothing and moves no revision. Every call first does what the clock has due (§4d.4).

| Route | Request | Reply |
|---|---|---|
| `POST /api/focus/start` | `{ task_id?, minutes?, since?, force? }` | `201 { session, already_running: false, ended, overlaps, schedule, consequences: { moved, short }, journal }`; the same task already running: `200` with `already_running: true`, `journal: null`, nothing written; `400 nothing_to_start` (no `task_id` and Today's next action is not a task) or `400` with `fields`; `404 not_found`; `409 task_closed` |
| `POST /api/focus/pause` \| `resume` \| `interrupt` \| `stop` \| `complete` \| `abandon` | `{ session_id? }` | `200 { session, ended, task, schedule, consequences, journal }` (`session` is `null` and `ended` is the session when the step ended it); `stop` or `complete` (without `session_id`, or with that session's) when nothing runs but a session ended at its time in the last hour: `200` with `ended` that session, `already_ended: true` and `said` ("It already ended at 3:15 PM."); `complete` then also marks its task done (`journal` the line `task.done`, undoable; `said` adds "‘…’ is marked done."), `stop` writes nothing (`journal: null`); added after 7a's first release, an older server answers `409 no_session`; `409 no_session`; `409 invalid_transition` with `state`; `409 not_current` with `current` (the open session, when `session_id` names another) |
| `POST /api/focus/extend` | `{ minutes?, force?, session_id?, until? }` | `200 { ok: true, granted_minutes, verdict, forced, session, schedule, moved, late, journal }` or `200 { ok: false, code: "not_feasible", verdict: "no", stop, late, largest, session, journal }`; `409 no_session`, `invalid_transition` (not running), `not_current` (`session_id` or `until` is not the open session's: a retried request extends once) |

- **start.** Without `task_id`: the task of Today's next action. Another session open: it is stopped first (`switched`, in `ended`). Length: `minutes` when given (15–720, on the quarter hour); else the end of the task's block planned now (`planned: true`); else the least of the preferred focus length and what the task has left, rounded up to the quarter hour (30 minutes when nothing is left); `until` is then rounded up to the quarter hour (a start at 10:07 for 45 minutes holds until 11:00), as it is after a resume. It ends no later than the first thing that is not the owner's to move and begins after now (an event less its way there, another task's pin, bedtime; for a personal task also fixed work hours), but at least 15 minutes after now. Started inside an event (or a pin, the night, work hours) the owner works through it: what covers now does not shorten the session and is named in `overlaps`. `overlaps`: `[{ type: "event"|"pin", id, title, start_ts }]` it runs into. With `force: true` none of these limits apply. `since`: the id of the newest session of this task that lapsed less than three hours ago, with no session (of any task) begun since its `until` ("I kept working"): the new session starts at its `until`; otherwise `400` with `fields.since`, so no minute is counted twice. `consequences.moved`: `[{ task_id, title }]` whose blocks moved; `short`: `[{ task_id, title, deadline_ts }]` hard dates the plan now misses.
- **pause** holds the time for up to 15 minutes (then the clock gives it back, §4d.4); **resume** goes on. **interrupt** gives the held time back at once and remembers what was left; **resume** after it holds again for the restart buffer (profile `focus.restart_minutes`, when the interruption lasted 15 minutes or more) plus what was left, at least 15 minutes, rounded up to the quarter hour, no later than the next stop. **stop** ("Stop for now") ends it with its minutes counted. **complete** ("I'm done") counts the minutes and marks the task done. **abandon** ("Discard this session") ends it and takes its minutes back from the task (never below zero).
- **extend** asks for `minutes` (15–240, on the quarter hour; default `step_minutes`). It is judged as the session's own task going on, never as an event: the plan the next replan makes with the session as it is, and with its `until` later. `yes` and `yes_but` are granted. `no` when the extra time runs into a stop (`stop: { at, kind, id?, title? }`: something not the owner's to move that begins inside it, or is already under way at `until`, then `at` is `until` and `largest` is `null`) or makes another task's hard date late that was not (`late`; the session's own date is never called late by its own extension); then `largest: { minutes } | null` is the longest extension that is not a no, and one failure line is written. With `force: true` (**Extend anyway**) a no is granted, `forced: true`.
- `PATCH /api/tasks/:id` with `status: "done"` while the task's session runs counts its minutes first (unless the request changes `done_minutes` itself) and ends the session; `DELETE /api/tasks/:id` ends it the same way. Either way the end is a record of its own (`focus.close`, before the route's act, in one transaction with it: a request refused changes nothing), so an undo of "done" or of the delete never takes those minutes back and never brings back a running session. Deleting a task deletes its sessions; an undo of the delete gives them back, ended. The clock closes the session of a task found closed by another way the same way (`actor: "system"`, `policy: "session.close"`).

### 4d.3 On Today

`GET /api/today` gains `session` (the open session of an open task, or `null`), `session_ended` (a session that lapsed in the last hour with none started since, or `null`; **I kept working** posts `start` with `since`), `current.session_id` (when what covers now is the session's task) and `can.focus: true`. While a session holds its time, `next_action` is its task until the earlier of its `until` and the next boundary the owner cannot move, with the reason `in_session` (`until`), or `paused` (`since`) during a short pause; its first alternative is what the rule would otherwise say. In own time `freedom.free` is never `true` while a session holds its time (`because.kind: "block"`, `at`: its `until`). Reading writes nothing.

### 4d.4 What the clock does, and the journal

- At `until`, a running session **goes on** by itself by `step_minutes` when nothing is in the way (the extension's check says `yes`), it is reached within two minutes, the switch is on (profile `focus.auto_continue`; class `session.continue` of `GET /api/autonomy`) and it would not pass the longest focus length; otherwise it **ends** at `until` (`lapsed`, its minutes counted to `until`; the line's `reason.why`: `off`, `late` (reached more than two minutes after `until`), `longest_session`, `stop` (something not the owner's to move is in the way), `short` (a date would be missed) or `would_move` (other work would move or be planned nowhere)). The check is made with the task as going on would leave it: the minutes run so far are on it, so neither plan still owes them. A pause becomes an interruption after 15 minutes (its time is given back; Resume is still offered); an interruption never resumed ends with the owner's day. Class `session.close`.
- Verbs, one line each: `focus.start`, `focus.complete`, `focus.extend` are acts the owner can undo; `focus.pause`, `focus.resume`, `focus.interrupt`, `focus.stop`, `focus.abandon`, `focus.switch` are records (`undoable: false`, `why_not: "fact"`: time worked stays); the clock's `focus.continue`, `focus.lapse`, `focus.release` are Flow's own records (`actor: "system"`, `policy`); `focus.close` is the record of a session ended because its task was marked done or deleted by another route (the owner's), or found closed by the clock (Flow's). A refused extension leaves one failure line (`kind: "failure"`).
- **Undo** of a start removes the session and its block and gives the plan back, with the task's own pins as the owner set them (the session's minutes may have shortened one: a block, a pin too, takes at most what its task has left); it is refused (`409 moved_on`) after a pause, an extension, its end, or 15 minutes run. Undo of an extension gives back the `until` before; refused once the extra time has begun. Undo of `complete` reopens the task; the minutes stay. Undo of a reset or a plan made again after a session step gives back the plan of before as the planner can with the session and any task resting as they are now (a note says how many things have new times), or is refused (`moved_on`) when nothing of it can go back.
- When the plan cannot be made after a step (the planner or the calendar fails), the step still stands: the reply carries the stored plan, kv `plan_dirty` makes the tick plan again, and the failure is logged. A stop or an interruption then gives a task with a hard date no rest (`rest_until: null`).
- Every change moves `GET /api/revision`.

## 4e. P7a: nudges (built, firm)

Everything here is additive. A **nudge** is one thing Flow says because of one fact of the plan: when to leave, that a block is next, that owed work is best started, the last moment that keeps a fixed date, that a fixed date no longer fits. The server's tick decides what is said and when (§4e.4); a page or an app only shows the list, the one waiting on Today, and posts answers. Nothing leaves Flow in 7a: Flow's own list is the only channel (7b adds Home Assistant, §4f).

### 4e.1 A nudge

```json
{ "id": "n1", "kind": "last_call", "level": 3, "status": "sent", "quiet": false,
  "subject": { "type": "task", "id": "t1", "title": "Report" },
  "title": "The last moment to start", "body": "Starting by 3:25 PM keeps a fixed date. After that it does not fit.",
  "detail": "Starting ‘Report’ by 3:25 PM keeps Friday 12 PM. After that it does not fit.",
  "reason": [ { "term": "latest_start", "at": 0 }, { "term": "deadline", "deadline_ts": 0, "deadline_kind": "hard" } ],
  "actions": [ { "verb": "start", "title": "Start" }, { "verb": "let_slip", "title": "Let it slip" } ],
  "due_at": 0, "expires_at": 0, "sent_at": 0, "answered_at": null, "answer": null, "answered_via": null,
  "read": false, "estimated": false }
```

- `kind` (closed in 7a; a client ignores one it does not know): `leave` (an event, or a pinned block, is about to start: leave now; level 2 for an event with a way there, one that follows free time, or one whose time to leave falls while a focus session holds its time (7b); level 1 for an event with no way there that follows planned work; a pin is level 2 with a way there (its task's `travel_before_minutes`) and level 1 without one (7b; before 7b every pin was level 2); an event or a pin with no way there that starts inside another event, or within 15 minutes of one ending, is not announced (a pin since 7b); an event marked free or declined (§4e.6) is never announced and is not counted as one the owner is in), `up_next` (the next planned block; level 1 when its task has a date, else 0), `start` (owed work is best started now; level 1), `last_call` (the last moment a hard date still fits; level 3 and said 15 minutes before it once the whole planner confirms it; unconfirmed it has `estimated: true`, words that say "about", level 2 and is said 30 minutes before it, one margin earlier (review E9: before, every last call was level 3). When only starting now keeps the date it is said at once, its reason's `latest_start` term with `now: true` and `firm`: `firm: true` (nothing later fits even with the rest of the plan moved) is level 3 and "Any later and it does not fit."; `firm: false` (a later start would fit if other work moved, or that was not asked) is level 2, "Start now to be sure of …" (8a review M4). Whatever its level it is always said: never silenced by Not now, never held as not workable, held only by the night, as level 3 is; a `start` is not wanted when its time falls within 15 minutes of its date's last call), `at_risk` (a hard date no longer fits; level 3), `message` (a line for the list, such as a buddy's answer; level 0). `day_clear` is reserved (7b).
- `level`: 0 (in the list only), 1 (gentle), 2 (time-bound), 3 (a fixed date at stake). `quiet: true` when it was put in the list without a sound (the budget, quiet, or a message).
- `status`: `pending` (waits for `due_at`), `held` (with `held: { why, until }`; `why`: `night`, `session`, `time_off`, `quiet`, `not_workable`; `until` may be `null`), `sent`, `answered`, `withdrawn` (no longer true before it was said), `resolved` (said, then no longer true), `expired`, `baseline` (already true on the first pass: recorded, never said).
- `title` and `body` hold no title of a task, an event or a project (a speaker or a locked screen may say them); `detail` holds the titles and is what Flow shows. Every sentence is built by the server from `reason` and nothing else. `subject.title` is read at the moment of the reply; `subject` is `null` for a message. A nudge whose task or event has been removed is not returned by any read (the list and its `unread`, the old list, `pending`, Today's `coaching`, and "anything I should know" by voice), from the moment of the removal: before the next pass settles it, and after.
- `reason`: the terms of `next_action.reason` (§4b.1) plus `latest_start` (`at`), `at_risk` (`short_minutes`, `options`), `starts` (`start_ts`, `end_ts`), `leave_by` (`at`, `start_ts`), `planned_next` (`start_ts`, `end_ts`), `pinned`; a message's `reason` is `[]`. A client never needs them to show a nudge.
- `actions`: what may still be answered now, in order; empty once it is answered, withdrawn, resolved, expired or past `expires_at`. Offered per kind: `leave` → `ack`; `up_next`, `start` → `start`, `not_now`, `done`; `last_call` → `start`, `let_slip`; `at_risk` → `ack`, `let_slip`; `message` → none.
- **Added in 8b (§4h.3):** kind `follow_up` (level 1, `subject` a task, `reason: [{ "term": "waiting", "on", "since" }]`), offered `arrived` ("It's here") and `later` ("Ask in a week"); as a Home Assistant action `FLOW_ARRIVED_<id>`, `FLOW_LATER_<id>`. A client that does not know the kind shows it as any nudge, with the server's `actions`; an older app rings it without buttons.

### 4e.2 Routes

Full sign-in only: no token scope reaches them in 7a (a `say` or `read` token is `403` on each; a say token's spoken commands go through `POST /api/say` only). Errors as §1.2. Reading writes nothing: no `GET` makes, holds or says a nudge.

| Route | Request | Reply |
|---|---|---|
| `GET /api/nudges?limit=&before=` | `limit` 1–100, default 50; `before` a `sent_at` (older rows) | `200 { "nudges": [nudge…], "more": false, "unread": 2, "quiet_until": null }`: what was said (`sent`, `answered`, `resolved`, `expired`) and not cleared, newest first, messages among them. `400 invalid_request` (`fields.limit` or `fields.before`: `invalid`) |
| `GET /api/nudges/pending` | – | `200 { "now": 0, "alarms": true, "lead_minutes": 5, "nudges": [nudge…] }`: `pending` and `held` rows due within 48 hours and not yet expired, soonest first, at most 60 (past 60, level 0 is left out first, then the latest). `alarms` is always `true` in 7a. Each row has `alarm` (added in the 7a fixes): `{ "at": 0, "sound": true }`, when the passes to come would say it and whether it would sound if nothing changes (from its time, or a held row's release; after a **Not now**'s silence; then held on by night, time off, quiet and the session's end, in that order of what holds it; then the budget, in time order after what was said aloud in the last day; level 0 never sounds), or `null` (it would not be said before it expires, or it is held with no end known). Since 7b (E6), an `up_next` or `start` also waits for its task to be workable, as the pass would hold it: an `up_next` whose task cannot be worked on at its time rings at its block's start (`null` when it cannot be worked on then either); a `start`, and one `held` as `not_workable` with no end known, rings at the first moment ahead its task can be worked on (an event, busy time or another pin ends, a window opens, its earliest start passes), `null` when there is none before it expires; the contexts and the budget are then applied again from that moment. Stated limit: the pass also asks that the task's smallest block fits before the next firm thing, which the prediction does not, so in that case an alarm can still ring a few minutes early. An older server predicts no workability: such an alarm may ring while the task cannot be worked on. A client that does not know `alarm` rings at `due_at` (or a held row's `held.until`) as before; a server without it is read the same way. The phone's limit: an app that is closed keeps the alarms it set when it last ran (nothing refreshes them in the background, 7a), so an alarm can ring for what has since moved or been withdrawn (a tap then says it no longer applies), and a nudge decided since does not ring until the app runs again |
| `POST /api/nudges/answer` | `{ "id": "n1", "verb": "start", "via": "page" }` or `{ "action": "FLOW_START_n1" }` (`via` is then `home_assistant`; the verb in upper case: `START`, `NOT_NOW`, `DONE`, `ACK`, `LET_SLIP`). `via`: `page` (default), `phone`, `home_assistant`, `voice` | `200 { "ok": true, "already": false, "said": "…", "nudge": nudge, "journal": line or null }`, with `session`, `ended` (the session it stopped, or `null`; added after 7a's first release) and `schedule` for `start` (as `POST /api/focus/start` answers; `said` then adds "Stopped ‘…’.") and `task` and `schedule` for `done`. **Start** and **Done** are carried out whatever became of the nudge: withdrawn, expired, or answered with another verb (the first answer stands, `already: false`); answered with the same verb, `already: true` and nothing is done. **Let it slip** leaves an undoable line (`verb: "nudge.let_slip"`): its undo says the nudge again as it was and lets the next pass make again what the let-slip withdrew and is still true; refused (`moved_on`) once the nudge was answered otherwise. `400 invalid_request` (`fields`: `id`, `verb`, `via` or `action`, each `invalid`); `404 not_found`; `409 not_offered` (a verb its kind never offers); `409` with the focus service's code (`task_closed`, `invalid_transition`, …; `404 not_found` for a task that is gone) and nothing answered |
| `POST /api/nudges/quiet` | `{}` (until the end of the owner's day; asked in the night, after it ended, until the coming night), `{ "minutes": 120 }` (15–1440, a multiple of 15), `{ "until": 0 }` (ahead, at most 7 days) or `{ "off": true }` | `200 { "quiet_until": 0 or null, "said": "Quiet until 11:30 PM, except when it is time to leave or a fixed date is at stake.", "journal": line }` (off: `"said": "I'll speak up when something needs you."`; a last call is said through quiet, so nothing is added); one line (`verb: "nudge.quiet"`, `undoable: false`). `400 invalid_request`: two of the keys, or a value out of range (`fields.<key>: "invalid"`), or another key (`fields.<key>: "unknown"`) |
| `POST /api/nudges/alarms` (7b, E8) | `{ "device": "k3f9a0b1", "ids": ["n1", "n7"] }`: `device` 8–32 characters of `[a-z0-9]`, made once by the app and kept in its storage; `ids` at most 60 | `200 { "ok": true, "drop": ["n7"] }`: the call **replaces** that device's set. Each id that is `pending` or `held` and has no `home_assistant` delivery gets an `armed` delivery on channel `phone:<device>`; every other row of that device is deleted. `drop`: the ids the phone must cancel now (no longer waiting, unknown, or already given to Home Assistant). Writes only `nudge_deliveries` and `kv` (`nudges_phones`: when each device last reported; at most 8 devices, the longest silent forgotten first, and one silent for 3 days forgotten with its rows, by the next nudge pass, whether or not another phone reports: review L3). No journal line, and neither `revision` nor `waiting` moves; nothing is emitted. `GET /api/explain?type=nudge` shows a phone's row as `{ "channel": "phone", "status": "armed", "at": null }`: no device id leaves the server. `400 invalid_request` (`fields.device`, `fields.ids`: `invalid`) |
| `POST /api/nudges/read` | – | `200 { "ok": true }`: marks what is listed as read. No line |
| `DELETE /api/nudges` | – | `200 { "ok": true }`: clears the list (a cleared nudge keeps its key, so it is never said again); messages are deleted. No line |

- **Answers.** `start` starts a session on the subject task (`focus.start`, one act); `done` marks it done (`task.done`, one act, undone as any task marked done; the nudge stays answered); `ack` and `not_now` change nothing of the owner's (`journal: null`); `let_slip` writes one line (`verb: "nudge.let_slip"`, `undoable: false`: "Let ‘Report’ slip past Friday 12 PM") and withdraws every waiting nudge about that date. `said` is the sentence to show: `not_now` on a hard date with a last call still ahead says when it will speak once more ("OK. I'll say it once more at 3:25 PM, the last moment that keeps Friday."), otherwise "OK. Nothing more about this today."; nothing else is said about that subject until then (or the end of the owner's day). A second answer to an answered nudge reports the first (`already: true`, `journal: null`, nothing written). An answer to a nudge that was withdrawn, resolved or has expired: `start` and `done` are still carried out (a button that names a task does what it says), the others answer `said: "That one no longer applies."` and change nothing.
- `GET /api/notifications`, `POST /api/notifications/read`, `DELETE /api/notifications` keep their shape: `[{ id, message, kind, read, created_at }]`, newest first, at most 100, now read from the same list (`message` is `detail`; `kind` is `info`, a message keeps its own `success`, `warning` or `error`; `read` is `0` or `1`; `created_at` is when it was said). Read and clear act on both lists. The messages a database held before (`notifications`) are in the list after the upgrade, in the same order, read or not as they were.

### 4e.3 On Today, why, and status

- `GET /api/today` gains `can.nudges: true` and `"coaching": { "nudge": nudge or null, "waiting": 1, "quiet_until": null }`: `nudge` is the one to show at the top of Today, the unanswered `sent` row of the highest level (1 or more), newest first, not expired and not cleared, and not an `up_next` (it is in the list and on the phone; Today shows the plan); after those, a message not yet read (added in the 7a fixes); `waiting` how many such rows there are; `quiet_until` as below.
- `GET /api/explain?type=nudge&id=<nudge id>`: `200 { "nudge": nudge, "reasons": [term…], "because": "‘Report’ is the next thing planned, at 2 PM.", "level": { "level": 1, "why": "soft_date" }, "held": [ { "why": "session", "from": 0, "until": 0 } ], "sent": [ { "channel": "in_app", "status": "sent", "at": 0 } ] }`. `level.why`: `message`, `leave`, `at_risk`, `confirmed` or `unconfirmed` (a last call), else `hard_date`, `soft_date` or `no_date`. `held` lists every time it was held. `404 not_found`.
- `GET /api/explain?type=issue&id=<task id>`: `200 { "issue": the stored plan's issue for that task (§4.1; the first, deadline kinds first), "reasons": its because, "options": its options or [] }`; no plan is made. `404 not_found` when the plan holds none.
- `GET /api/explain` with `type` other than `recommendation`, `block`, `nudge`, `issue`: `400` (`fields.type: "invalid"`); without `id` for the last three: `400` (`fields.id: "required"`).
- `GET /api/status` gains `"nudges": { "pending": 3, "held": 1, "last_sent_at": 0 or null, "failed": 0, "last_failure": null }` (`last_sent_at`: the last nudge said, messages aside; `failed` counts deliveries that failed, always `0` in 7a; `last_failure`, added in the 7a fixes: `{ "at": 0, "error": "TypeError" }` for the last pass that threw, or `null`. A pass that throws writes nothing, is logged by its error's name only, and is tried again at the next tick; a whole-planner confirmation that throws leaves its last call said with "about").
- Quiet is `kv` `nudges_quiet_until`; every list reply and `coaching` carry `quiet_until` (`null` when not quiet or past).

### 4e.4 What the tick does

- The tick's last job (after the plan) asks whether a pass is owed: never armed, `GET /api/revision` moved since the last pass, something due (a `pending` row at its time, a `held` row at its `until`, a row past `expires_at`), or 15 minutes since the last. Otherwise it reads one row and writes nothing.
- A pass reads what Today reads (the stored plan and its input), decides, and writes only `nudges`, `nudge_deliveries` and `kv`, in one transaction. When it said, cleared or answered something, the revision moves once (the pass remembers it, so it does not wake itself).
- **The first pass** on a database (and the first after the switch is turned back on) records what is already due as `baseline` and says nothing; only what becomes true afterwards is said. An upgraded database plans the same blocks.
- **Whether and when.** A `leave` at level 2 is said whatever the context; level 3 and any `last_call` are said except at night; a gentle nudge (below 2, a gentle `leave` too) is held at night, in a session, in time off and while quiet, and released when that ends if still true. An `up_next` or `start` about a task that cannot be worked on now (Today's rule, §4b.1) is held (`not_workable`) until its block starts, or until the next pass finds it workable; a `last_call` is not held for that (it names the moment to start by, which may follow a meeting). A **Not now** holds (`silenced`) what is below level 3 about its subject until the silence ends, never a `leave` or a `last_call`. Lead: profile `nudge.lead_minutes` (0–30, default 5) before the time to leave and before a block starts. A due time already passed is now; a nudge past `expires_at` is never said.
- **The budget.** Sounding nudges below level 2: one a pass, at most 2 an hour, 8 an owner's day, 2 a day about one subject and none within 3 hours of the last about it; of any level at most 6 an hour. Over it a nudge is put in the list quietly (`quiet: true`), never dropped. A pass says level 3 first, then level 2, then the rest by `due_at`.
- **The switch.** Profile `nudge.enabled` (default `true`; class `nudge.send` of `GET /api/autonomy`). Off: every `pending` and `held` row is withdrawn and nothing is made or said; on again arms afresh.
- **The last call, Phase 13.** The planner is also asked about a fixed date's last call once the task's own planned start is within 45 minutes or has begun with no session; when it no longer fits from 45 minutes on, the `last_call` row is due 15 minutes before the planner's moment (level 3), or at once when no later step fits (`latest_start` term `now: true`, `firm` as before). The search back never names a moment at or before now. So a `last_call` row can be due earlier than before, and can be said during the task's own planned block; its shape is unchanged. With the quick latest start already now and the task's planned block begun (no session), the planner is asked from the next grid step and a `now` row is formed only if it agrees (L4). Corpus numbers: give-ups untold 153 → 27 of 281 (`ROADMAP.md` P13, `SCHEDULING.md` §9). No route, field, kind or sentence changed.
- Each nudge is said once (its `key` is unique: a kind, a subject and the fact it is about), across ticks and restarts. Rows whose time passed 90 days ago are pruned with the journal, messages aside.
- `notify` (a buddy's answer, a setting repaired) writes a `message` row, said at once and quietly.

### 4e.6 Changed in 7b: events the owner is not going to (built, firm)

Additive (migration `012`, `MIGRATIONS.md` §6).

- Every event read (`GET /api/events`, and each event a reply carries) gains `transparent` (`1` when the calendar feed marks it free, `TRANSP:TRANSPARENT`; else `0`) and `own_partstat` (the owner's own answer to the invitation in upper case, such as `ACCEPTED`, `TENTATIVE`, `DECLINED`, `NEEDS-ACTION`, when the owner's address is known and the event lists it; else `null`). Both are written by the calendar sync only. An event made in Flow is `0` and `null`. A client that does not know them ignores them.
- `GET /api/sources` gains `own_address` on each source, the address Flow takes to be the owner's for that calendar, at each sync: the owner's own answer `own_address_given` when there is one, else inferred (the source's sign-in name when it is an address, else the address in a Google `…/calendar/ical/<address>/…` feed address, else the feed's name `X-WR-CALNAME` when it is an address; a Google group, import or public calendar address never counts), or `null`. With `null`, nothing from that calendar is treated as declined.
- `GET /api/sources` also gains `own_address_given`: what the owner said (`null`: find it as above; `"none"`: nobody, nothing from it is treated as declined; or an address in lower case). Added with the review of 7b (M9): a partner's Google feed is named for the partner, so the partner's answer was read as the owner's and a meeting the owner accepted was not announced.
- `PATCH /api/sources/:id` `{ own_address: "me@example.com" | "none" | null }` sets it (trimmed, lower case, an address of at most 254 characters), syncs that source at once and replans → `{ source, sync, schedule }` (`source` as in the list). `400` with no `own_address` or one that is not an address, `"none"` or `null`; `404` for an unknown source. The web's Calendar feeds list shows the address found and the field to give one; an imported event not announced says "Not announced: marked free." or "Not announced: declined." where it is shown.
- **The rule.** No `leave` nudge is made for an event that is free or that the owner declined, and such an event neither hides nor softens another event's `leave` (§4e.1). Tentative and unanswered invitations are announced as before. In 7b planning was unchanged (D20): a free or declined event still held its time.
- **Changed in 8a (E2, Decision 2): what is not announced is not planned around.** The planner's input (`planInput`) leaves out every timed event marked free or declined by the owner's own address (one constant, `NOT_GOING_SQL` in `server/src/attendance.js`, read by the planner's input, Today and the nudges; it uses `IS`, so an event with no answer stays held). Tentative, not answered, and every event of a calendar with no known address hold time as before. From the first replan after the upgrade, work may be placed in that time and a date reported short may fit; nothing moves on the day of the upgrade itself (the start-up replan keeps every block where it was). A wrong calendar address would put work over a meeting the owner attends; Settings shows the address. `GET /api/status` `plan.events_not_held` counts them (§2).
- **What the upgrade changes.** Nothing on the day of the upgrade: every event starts `transparent: 0`, `own_partstat: null`. At the next calendar sync the fields fill; from then on a waiting `leave` for an event marked free or declined is withdrawn and one already said is resolved, both without a sound, and a `leave` it used to hide or soften may be made or raised. In 7b a change of these fields alone started no replan; from 8a it is part of the sync's shape, so it starts the one replan a sync starts. An older page or app ignores the new fields; a newer client reading an older server finds them absent and treats every event as attended.

### 4e.5 How the web UI and the app use these (built)

- **Knowing the server has 7a.** Today says it (`can.nudges: true`). An older server sends no `can.nudges`: the page shows the bell list as before (`GET /api/notifications`) and the phone sets its own reminders from the plan as before; nothing below is shown or asked for.
- **On Today** (`web/src/components/Nudges.jsx` `NudgeLine`, region "Flow says"): `coaching.nudge`'s `detail`, at most three of its `actions` as buttons (the first is the one offered first), **Why?** (`GET /api/explain?type=nudge`: the server's `because`, each time it was held, where it was shown), for an `at_risk` nudge what is in the way (`InTheWay`, `GET /api/explain?type=issue`, with **Open the task**), "and N more" when `waiting` is more than one (opens the list), and the quiet line ("Quiet until 11:30 PM · end"). An answer posts `POST /api/nudges/answer { id, verb, via: "page" }`; `said` is shown as a passing note, and a `start` or `done` reply is taken as a session step (the page reads Today again); a refusal is said under the line and the line stays. A `404` from either explain says "That no longer applies." and the page reads again. Offline, its buttons are off. The cautions under Today (a date that no longer fits) gain the same "What is in the way" while online.
- **The list** (`NudgeList`, the bell): `GET /api/nudges` when opened, each row with the buttons that still apply, **Quiet until tonight** (`POST /api/nudges/quiet {}`) or "Quiet until X · end" (`{ off: true }`), and **Clear all** (`DELETE /api/nudges`).
- **The switch** "Flow speaks up when something needs you" is in Settings → Changes → What Flow does by itself (profile `nudge.enabled`, `PUT /api/profile` with the version that was loaded).
- **The phone** (`flow_calendar_app` `src/nudges.js`, `src/reminders.js`): on each load the page also reads `GET /api/nudges/pending` and the app sets one alarm per `pending` or `held` nudge (at its `alarm.at` when the server gives `alarm`, on the quiet channel when `alarm.sound` is false, none when `alarm` is `null`; from a server without it, a held one at `held.until`), at most 60, none after `expires_at`, on a channel by level (0 quiet, 1 and 2 reminders, 3 a new channel "Fixed dates"); a sync cancels and sets again only an alarm whose time, channel or words changed, with the server's `actions` as buttons (Start, Not now, Done, OK, Let it slip). A tap posts `POST /api/nudges/answer { id, verb, via: "phone" }` and shows `said`; a nudge that is gone, or a task that is closed, says "That one no longer applies. Nothing was changed."; Done offers Undo as before. When the list cannot be read the alarms already set are kept, and the page's own reminders are not set beside them. Since 7b (E8) the app also tells the server which nudges it holds an alarm for (`POST /api/nudges/alarms` with an id made once and kept on the phone) whenever that set changed, and cancels what the reply's `drop` names; with `alarms: false` it holds none and reports the empty set once; a failed report is tried at the next sync; an older server (404) is not asked again until the set changes. Since 7b (E7) a page in the app also reads `GET /api/nudges/pending` alone when `GET /api/revision`'s `waiting` moved and the revision did not. The first time, the app hands its "Minutes before" over to `nudge.lead_minutes` (`PUT /api/profile`, once) and hides that setting. Honest limit: an app that is closed keeps the alarms it set when it last ran; the phone rings only what was in the list then, a nudge withdrawn or moved since can still ring (its buttons then change nothing), and one decided since does not ring until the app runs again.

---

## 4f. P7b: Home Assistant, a speaker, voice and the day in brief (built)

Everything here is additive; no migration. What Flow asks of Home Assistant (services, fields, what an answer means) is **assumed, to be checked on the owner's instance**: it is listed in `docs/HOME_ASSISTANT.md` §5.6 and lives in one file, `server/src/ha-adapter.js`. Nothing in this section says Home Assistant behaves so; it says what Flow sends and how it reads the answer.

### 4f.1 Settings: where Flow may reach you when it is closed

`GET /api/settings` and `PUT /api/settings` gain `notify` (§4a.1 rules: only the keys sent change; each field is checked):

```json
"notify": {
  "homeAssistant": { "enabled": false, "url": "", "service": "", "titles": true },
  "speaker": { "enabled": false, "entity": "", "tts": "" }
}
```

- `url`: `http` or `https`, at most 2000 characters, no user or password, no query or fragment, or `""`. `service`: the part after `notify.` (`[a-z0-9_]`, 1–100), or `""`. `titles`: whether the phone is shown titles (`detail`) or only the words without them (`body`). `entity` and `tts`: an entity id (`domain.object_id`), or `""`. A field that is wrong is `400 invalid_request` with `fields["notify.homeAssistant.url"]: "invalid"` and so on.
- `homeAssistant.enabled: true` is refused unless an address, a service and a token (§4f.2) are all set: `400 { "error": "Invalid setting: notify", "code": "invalid_request", "fields": { "notify.homeAssistant.enabled": "not_ready" } }`. `speaker.enabled: true` needs an entity, and a `tts` entity unless the entity is an `assist_satellite.*` (same `not_ready`). Both default off. A stored value that cannot be read is its default, and a stored switch that is on without what it needs is turned off and reported as a repaired setting (as every other setting).
- Changing the address or the service after Home Assistant refused Flow's token makes the channel untested again, and what was refused and still stands is tried again.
- **An address with another origin** (scheme, host or port) than the one saved: in the same transaction the stored token is deleted (it was given for the old address and is never sent to the new one), `relay_ok_at` is cleared, the state becomes `untested` with `last_ok_at: null`, and the switch goes off. No request reaches the new address until a token is entered again; `enabled: true` sent with the new address is `400` (`not_ready`). The fold says "Paste the token again for the new address." A new service, or a notify token made or revoked (`POST`/`DELETE /api/tokens`), clears `relay_ok_at`: the buttons are not known to work until the test's button is pressed again. A new service or any other new address (the same origin) also clears `last_ok_at` and what was failing, and the state becomes `untested` (review L4: the fold's switch trusts a success at this address and phone only). `PUT /api/nudges/channel-token { "token": null }` removes the token; `url: ""` removes the address (an origin change: the token goes too).

### 4f.2 The token, and the channel as Settings shows it

| Route | Request | Reply |
|---|---|---|
| `PUT /api/nudges/channel-token` | `{ "token": "…" }` (printable characters, no space, 1–4096) or `{ "token": null }` (removes it) | `200 { "set": true }`. Kept like the calendar passwords, in its own settings row: never returned by any `GET`, never logged, and its journal line names no value. A new token after a refusal makes the channel untested again. `400 invalid_request` (`fields.token: "invalid"`, another key `"unknown"`) |
| `GET /api/nudges/channel` | – | `200 { "home_assistant": { "enabled", "url", "service", "titles", "token_set", "state", "since", "last_ok_at", "last_error", "relay_ok_at", "nudges_on" }, "speaker": { "enabled", "entity", "tts" }, "phones": { "reporting": 1, "armed": 3 } }`. `nudges_on` (added by the review of 7b, L4): whether Flow speaks up at all (profile `nudge.enabled`); with it false the switch sends nothing. `state`: `off` (the switch), `untested`, `ok` (Home Assistant accepted the last request), `failing` (no request accepted for 15 minutes, and a probe then failed too), `refused` (Home Assistant answered `401` or `403`), `no_service` (a notify request answered `400` or `404` and Home Assistant's list of services no longer holds the phone). While `refused` or `no_service` and switched on, `GET <address>/api/` is asked once every 15 minutes; an answer makes it `untested` again. An older page shows `no_service` as "Not known.". `last_error`: an error class (`status_500`, `TimeoutError`, …), never text from Home Assistant. `relay_ok_at`: when the test's button was last seen back in Flow (§4f.3), or `null`. `phones`: how many phones report their alarms (§4e.2 `POST /api/nudges/alarms`) and how many alarms they hold for what waits. Writes nothing |
| `POST /api/nudges/test` | `{}` | `200 { "ok": true }` (Home Assistant accepted the test notification, with one button, "It arrived") or `{ "ok": false, "error": "not_set" \| "unreachable" \| "refused" \| "no_service" }`. One request to the address stored and nowhere else; no journal line and the revision does not move. A refusal here changes the channel's state (no message is written for it: the owner is looking) |
| `POST /api/nudges/channel/devices` | `{}` | `200 { "services": ["mobile_app_pixel_8", …] }`, the `notify` services Home Assistant lists that start with `mobile_app_`, or `{ "error": "not_set" \| "unreachable" \| "refused" \| "no_service" }`. One request; writes nothing |

Full sign-in only: a token of any scope is `403` on each. `GET /api/status` `nudges` gains `"channels": { "home_assistant": { "enabled", "state", "since", "last_ok_at", "last_error" } }`, and its `failed` now counts deliveries that failed and are waiting to be tried again.

### 4f.3 A button pressed on the phone, relayed by Home Assistant

`POST /api/nudges/answer` with a `notify` token (§1.1):

- Body: `{ "action": "FLOW_<VERB>_<nudge id>" }` and nothing else (another key: `400 invalid_request`, `fields.<key>: "not_allowed"`; an `action` that cannot be read: `fields.action: "invalid"`).
- Only a nudge that Flow gave to Home Assistant can be answered this way; any other id is `404 not_found`, as an unknown one is.
- It is answered exactly as the page's answer (§4e.2) with `via: "home_assistant"`: the same act, the same journal line, undoable the same way, idempotent the same way. The reply is only `200 { "ok": true, "already": false, "said": "…" }`; nothing else of the owner's is read back, and `said` names no task whatever titles says ("Started this.", "… Stopped the one before."; review L1). Refusals are those of §4e.2 (`409 not_offered`, the focus service's codes).
- `{ "action": "FLOW_TEST_OK" }`, the test's button (handled before anything else, from a notify token, a session, or a server with no sign-in configured, where Home Assistant's header is not read): `200 { "ok": true, "already": false, "said": "Flow heard that." }` (`already: true` when it was seen before). It records `relay_ok_at`; from then on the notifications carry their buttons.
- The same `{ "action" }` body with a full sign-in is the form of §4e.2 and is not limited to nudges given to Home Assistant.

### 4f.4 What the tick gives Home Assistant

- **One channel.** A nudge the pass says with sound, at level 1 or more and not a message, is given to Home Assistant when the channel is on, set and not blocked (`refused` or `no_service`), and no phone reported an alarm for it (§4e.2 `POST /api/nudges/alarms`); otherwise the phone's alarm or Flow's own list is its only channel. While the channel is on, `GET /api/nudges/pending` answers `alarms: false` and every `alarm: null`, so an app sets no alarm beside it. Quiet, holds and the budget are decided only by the pass (§4e.4); Home Assistant is given only what sounds.
- **The request.** `POST <url>/api/services/notify/<service>` with `Authorization: Bearer <token>`: `{ "title", "message", "data": { "tag": "flow-<nudge id>", "group": "flow", "channel": "Flow" | "Flow fixed dates", "importance": "default" | "high", "ttl": 0, "priority": "high", "timeout": <seconds until it expires>, "actions": [{ "action": "FLOW_START_<id>", "title": "Start" }, …] } }`. `channel` is "Flow fixed dates" (importance `high`) for a `leave` and every level 3, "Flow" (importance `default`) for the rest: two Android channels the owner can give different sounds (assumed: Android keeps a channel's first importance). `message` is the nudge's `detail` when `titles` is on, else its `body` (no title); `title` never holds a title. `actions` are sent only once the relay was seen (§4f.3). Redirects are not followed, each request times out after 4 seconds, and no request is made with the switch off, no address or no token.
- **Delivery states** (`nudge_deliveries`, channel `home_assistant`; shown by `GET /api/explain?type=nudge` in `sent`): `pending`, `sending` (an attempt in flight; one left there more than 10 seconds, by a restart, counts as failed and is tried again), `sent` (Home Assistant accepted it: not that the phone showed it), `failed` (tried again after 30 seconds, 2 minutes, then every 5 minutes, with the same tag, so a phone shows it once; a nudge below level 3 that is not a `leave` is not given to Home Assistant more than 15 minutes after it was said, and stays in Flow's list; a `leave` or a level 3 is tried until its time), `refused` (the channel is blocked: the token refused, or the phone no longer listed; nothing more is sent until a new token, address or service, or a probe answered; a single `400` or `404` is a failure of that delivery, not a refusal), `cancelled` (it stopped standing, or the switch was turned off, before it was accepted; or its next try would be past its time; one **in doubt**, whose last attempt got no HTTP status back, such as a timeout, may have been shown and is cleared like a sent one once its nudge stops standing), `withdrawn` (it was sent and then answered, withdrawn, resolved, expired or cleared: a clear by its tag, `{ "message": "clear_notification", "data": { "tag" } }`, is owed; a clear that fails is asked for again after 30 seconds, 2 minutes, then every 5 minutes, while the notification may still be up, until its `expires_at` and at least 3 times). At most 3 requests a tick, clears first, but one is kept for a level 3 send when one is owed; sends highest level first; a failure stops the tick's sends.
- **Telling the owner.** When Home Assistant has accepted nothing for 15 minutes, Flow probes it (`GET <address>/api/`); only if that fails too is one message written to Flow's list: "Flow has not reached Home Assistant since 3:10 PM." (once per outage). When the phone is no longer listed: "Home Assistant does not know that phone." (once). No sentence names the token unless Home Assistant answered `401` or `403`. When the token is refused: "Home Assistant refused Flow's token. Nothing reaches your phone through it until a new one is entered." (once until it works again). Logs carry error classes only.

### 4f.5 A speaker (off by default)

With `notify.speaker` on and set, a `leave` that is a real departure (its reason holds `leave_by`), said with sound, below level 3, given to Home Assistant, and not at night, in quiet or in time off, is also said aloud: `assist_satellite/announce` (`{ entity_id, message }`) for an `assist_satellite.*` entity, else `tts/speak` (`{ entity_id: <tts>, media_player_entity_id: <entity>, message }`). The sentence is the nudge's `body` ("Leave by 10:10 AM for your 10:30 AM appointment."): a speaker never says a title. Delivery channel `speaker`: tried once, never again (`sent` or `failed`), `cancelled` when the nudge stopped standing or the speaker was turned off first. A speaker's failure does not change the channel's state.

### 4f.6 The day in brief, and nothing more owed today

- `GET /api/briefing?kind=morning|evening`: `200 { "kind", "day", "status", "unknowns", "lines": [{ "term", … }], "spoken" }`, read from the stored plan as Today reads it; is never pushed. `spoken` is under 60 words; lines are kept in a fixed order while they fit, a `caution` line always (review L7), and a title is cut to six words and 40 characters with "…", never left out. It writes nothing; said by voice, the day the review's closing question was said aloud is kept in kv `briefing_asked`, which moves no revision. Morning terms: `commitments` (`count`, `first: { id, title, start_ts, leave_at }`), `work_hours` (`from`, `to`; only while work hours are still ahead), `top` (`next`, `owed`), `free` (`open_minutes`), `caution` (`tasks`), `overload`, `inbox_open` (`count`), `estimate` (`unknowns`); with none, "Nothing is planned today." Evening terms: `done` (`count`, `titles`, `worked_minutes`; absent when nothing was done: a review never counts what was not done), `planned_next` (`task_id`, `title`, `at`) or `owed_done` (`task_id`, `title`; "‘Expenses’ is open."), `tomorrow` (`first_commitment`, `first_owed`), `day_clear` (`reason`); from 8a also `notes` (`projects`: up to two names of projects that got a note today, by the first note of each; said "Notes left for ‘A’ and ‘B’.", "and N more" as the done line says it; offered the room last, so it is the first line to give way when words run out). Said aloud (`POST /api/say`, "how did today go"), the review ends "Anything on your mind? Say it and I'll keep it." once a day, and not after. **Changed in 8a (E3, Decision 3):** this route never asks it, before or after it was said: on the page the capture box is already the answer. There is no stored acknowledgement and no new route; a read still writes nothing (N17). `400 invalid_request` (`fields.kind: "invalid"`). Full sign-in, or said by voice (§3 point 6d); no token scope reaches the route.
- `GET /api/today` `can` gains `brief: true`.
- **Nothing more owed today** (`day_clear`) is an answer, never a row and never a sound: said in the evening review and after "Nothing needs you right now." (§3 point 6d) only when the answer is not an estimate (an item open in the inbox aside), the rest of the day is free to its end, no fixed date is cautioned, and something was owed today (an event attended that ended today, or a task with a date done today). "The rest of today is yours." (and "One thing in the inbox is not sorted." when so; review L7: "not sorted yet" was asked for, but "yet" is on the list of words a nudge never uses, `nudge-words.js` `NEVER`). The nudge kind `day_clear` stays reserved.

### 4f.7 What a web page and the app use (built)

- Settings: `GET /api/nudges/channel` for the fold; `PUT /api/settings { notify }` (a `not_ready` field said beside its switch); `PUT /api/nudges/channel-token`; `POST /api/nudges/channel/devices` to offer the phones; `POST /api/nudges/test`, then `GET /api/nudges/channel` to see `relay_ok_at` once the button was pressed. Knowing the server has 7b: `GET /api/nudges/channel` answers (an older server is `404`), and `can.brief` on Today.
- The app: with `alarms: false` from `GET /api/nudges/pending` it holds no alarm and reports the empty set once (§4e.5); the notification and its buttons are Home Assistant's companion app's, not Flow's.
- **The web fold** (`web/src/components/Reach.jsx` `ReachSection`, Settings → "When Flow is closed", shown only when `GET /api/nudges/channel` answers): a line "Home Assistant: …": what stops anything being sent first ("Nothing is sent: Flow is set to stay silent until asked." with `nudges_on: false`, "Not set up." with no address, "No token. Paste one to use Home Assistant."), else "Home Assistant accepts Flow's messages." | "Not tested yet." | "Home Assistant has not answered since HH:MM." | "Home Assistant refused the token." | "Home Assistant does not know that phone." ("Not known." for any other state, or a reply without the parts it reads); a reload that fails after the first keeps the fold as read and says "Couldn't load how Flow reaches you just now. What is shown may be out of date." (only a first read that fails replaces it); **Remove the address and the token** (shown while either is set: `PUT /api/nudges/channel-token { token: null }`, then `PUT /api/settings` with `url: ""`, `service: ""`, `enabled: false`); the address and the token (a password field: the token is never shown, only whether one is set); **Find my phone** saves what was typed and lists the phones (one is chosen by itself; the service can be typed only when the list could not be read for another reason than the token); **Send a test**, then the page reads the channel every few seconds for two minutes until `relay_ok_at` is set; until then the relay YAML (a `rest_command` and an automation, `!secret flow_notify_token`) is shown for copying with **Make a token for the buttons** (`POST /api/tokens { name: "Home Assistant buttons", scopes: ["notify"] }`, shown once), and after it "The buttons work."; the switch "Send Flow's reminders through Home Assistant" (usable once a test went through or it is on); **Show titles in notifications**; **Say it on a speaker (not tried yet)**, off by default, with "Says only that it is time to leave, never a name, never at night or while quiet. Not yet tried on a real speaker: it may say nothing." and the speaker and voice. When phones hold alarms it says how many and to open Flow on the phone; when no phone reports, that an older app keeps the alarms it set for up to two days and they ring beside Home Assistant. Nothing else.
- **The brief on Today** (`Brief` in the same file): when `can.brief` is true, a quiet link "Today in brief" before 5 PM in the plan's zone, "The day in review" after, and until the day's rollover (`GET /api/today` `day`: at 1 AM the day before is still the owner's day, review L7); each open reads `GET /api/briefing?kind=morning|evening` and shows `spoken`. Nothing is pushed.
- **The app** (`flow_calendar_app` `src/AppSettings.jsx`): while `alarms` is `false` its Settings says "Home Assistant delivers Flow's reminders on this phone."

## 4g. P8a: projects and checkpoints (built, firm)

Built by `docs/superpowers/plans/2026-12-16-phase-8.md` (8a, Tasks 1–12) in `server/src/portfolio.js` (pure: states, what is planned, the limit's facts, the next step of a note, the words), `server/src/projects-store.js` and `server/src/routes/projects.js`. Migration `014` (`MIGRATIONS.md` §6). Every route of this section needs a full sign-in: a `say`, `read` or `notify` token is refused on each (`server/src/auth.js` `tokenMayCall` lists none of them); by voice, §3 point 6e.

### 4g.1 A project

Stored: `id, name, color, created_at, status, status_at, note, done_when, capture_id`. `GET /api/projects` stays an array, oldest first, and each row gains what is computed:

```json
{ "id": "p1", "name": "Flow", "color": "#6c5ce7", "created_at": 0,
  "status": "active", "status_at": null, "note": "", "done_when": "", "capture_id": null,
  "open_tasks": 4, "left_minutes": 315, "dated_tasks": 1,
  "last_activity_at": 1797430000000,
  "next_task": { "id": "t9", "title": "Inspect the reverse proxy" },
  "last_checkpoint": { "id": "c3", "at": 1797430000000, "text": "…", "next": "…" } }
```

- `status`: `idea`, `active`, `paused`, `done` or `dropped` (`portfolio.js` `STATES`); any state may follow any other, and `status_at` is set whenever it changes (`null`: never). Every project that existed before `014` is `active`. A client that meets a state it does not know shows it under its own word with no acts (the web does).
- `note` (at most 2000 characters) and `done_when` (at most 300): the owner's words; `''` when none.
- `left_minutes`: the sum over open tasks of `duration_minutes − done_minutes`, never below 0 each. `dated_tasks`: open tasks with a date. `last_activity_at`: the latest of a session started on one of its tasks, a task of it completed, a note on it and `status_at`; `null` when none. `next_task`: for an active project the open task with the earliest block ahead in the stored plan, else the first open task by priority and age; `null` with no open task. `last_checkpoint`: its newest note, or `null`.
- **What is planned.** A task is handed to the planner when it has no project, its project is `active`, it has a date (`deadline_ts`), or the open session (running or paused) is on it (`plannable`). So pausing, finishing or dropping a project, or keeping it as an idea, takes its **undated** work out of the plan; anything with a date stays planned, owed and announced whatever the state. A session may be started on a paused project's task; the task is planned while its session is open (running or paused), and the project stays paused. After **Stop** it is not planned: a task of a project that is not active, resting after a stop, has no block (it would stand for work put down, and no replan comes when the rest runs out).
- **Why a task is not planned** (review H2, additive). An open task with no date whose project is not `active` (and that is not the open session's) carries `not_planned: { reason, project: { id, name } }` wherever a task is returned (`GET /api/tasks`, `task` in the replies of `POST` and `PATCH /api/tasks` and of `POST /api/capture-items/:id/apply`); `reason` is `project_paused`, `project_idea`, `project_done` or `project_dropped`. Every other task has no such key, so an older client sees what it saw. The web shows it on the task's row and under the task form's fields ("“Garden” is paused: not planned."), and the form's project list names a state after each project that is not active ("Garden (paused)").
- **By name, never a finished or dropped project.** `POST /api/tasks` with `new_project`, and the assistant's draft (`/api/ai/assist`), match a name only among projects that are not `done` or `dropped`; with none, a new project of that name is made (active, as a project made with a task always was) or proposed (`new_project`). A capture's reply says when a task it filed has no date and a project that is not active: "‘Flow’ is paused: Paint the fence is not planned." (several: "2 of them are in projects that are not active and are not planned."); the same sentence is said back by voice.

### 4g.2 Routes for projects

| Route | Request | Reply |
|---|---|---|
| `GET /api/projects` | – | The array above. Writes nothing |
| `POST /api/projects` | `{ name, color?, status?: "idea" \| "active", note?, done_when?, force?, instead? }` | The project and `journal`; with `instead` also `schedule`. `409 over_limit` (§4g.3) |
| `PATCH /api/projects/:id` | `{ name?, color?, status?, note?, done_when?, force?, instead?, dated? }` | The project and `journal` (`null` when nothing changed). For a change of state also `schedule` and `left`: `{ unplanned: n, dated: [{ task_id, title, deadline_ts }] }` (what left the plan, and what stays because it has a date; `dated` is empty when the project became active). `dated` (review M6; `can.projects_dated`), read only when the change is to `done` or `dropped`: what becomes of its open tasks with a date, in the same act and undone with it: `keep` (the default, as before: they stay planned), `done` (marked done) or `undate` (their date removed, `deadline_kind` `soft`: they leave the plan). A task whose focus session is open is left as it is. The line says it: "‘Porch’ finished; 2 tasks with a date marked done", "‘Porch’ dropped; 1 task's date removed"; another value is `400 invalid_request` (`fields.dated`). `409 over_limit`; `400 invalid_request` with `fields`; `404` |
| `DELETE /api/projects/:id` | – | As before; its notes are deleted first, by statement, in the same act, so its undo gives them back |

- Name, colour and the two notes are one act `project.update`; a change of state is one act `project.state` ("‘Flow’ paused", "activated", "activated instead of ‘Garden’", "finished", "dropped", "kept as an idea") that replans inside the act and is undone with the plan before it. `project.create` says "‘X’ added" (and "instead of ‘Y’").
- **Older clients.** A request with no `status` key is never asked against the limit and never changes a state: `POST` makes an active project as it always did. The 7b app's contract against this server is held by `server/test/component/today-compat.test.js` and the unchanged array of `GET /api/projects`.

### 4g.3 The limit

`projects.active_limit` (default 3, 1–20; `OPERATING_PROFILE.md`). Only a request naming `status: "active"` (a `PATCH` of a project not active, or a `POST`) is asked, and only when the other active projects number the limit or more and neither `force: true` nor `instead` is given:

```json
409 { "error": "That would be 4 active projects. Your limit is 3.", "code": "over_limit",
  "limit": 3, "active_count": 3,
  "active": [ { "id": "p1", "name": "Flow", "open_tasks": 1, "left_minutes": 45, "last_activity_at": 1797430000000 } ],
  "suggest": { "finish": "p1", "pause": "p7" },
  "impact": { "added_minutes": 360, "late": [] },
  "said": "That would be 4 active projects; your limit is 3. ‘Flow’ has 45 minutes left. ‘Garden’ was last touched 12 days ago." }
```

- **Nothing is written:** no row, no journal line, the revision does not move.
- `suggest.finish`: the active project with an open task and the least `left_minutes`, when 120 or less, else `null`. `suggest.pause`: the one touched longest ago (never touched counts as oldest; ties by `created_at`), never the one named by `finish`.
- `impact`: `null` when the project has no open undated task. Otherwise one planner run with the project's tasks made plannable (`planInput` `options.active`): `added_minutes` is the project's minutes placed in the next seven days. **`late` is always `[]` as built:** the planner places hard dates in its first pass, before any undated work (`plan.js` `passOrder`), so making a project's undated tasks plannable cannot make late a date the stored plan meets. The key is kept so a later planner can fill it. **Changed in 8b (F1, Decision 24):** the promise of a list of what is delayed is dropped and said so; `late` stays `[]` for older pages and is never filled. `impact` gains `unplaced_minutes` (of the project's own open undated work, the minutes the same what-if plan finds no room for before its horizon: its `no_room_in_horizon` issues) and `horizon_days` (that horizon, for the sentence): `{ "added_minutes": 360, "late": [], "unplaced_minutes": 180, "horizon_days": 14 }`. When `unplaced_minutes` is above 0, `said` (not `error`) gains "About 3 hours of it would find no room in the next 14 days." No sentence says what is delayed (`server/test/unit/projects-store.test.js`, `in a full fortnight the impact says how much of the new project finds no room, and late is empty`).
- `force: true`: carried out; the line's `reason` holds `{ override: "over_limit", limit, active_count }`. `instead: "<id>"`: that project becomes `paused` and this one `active` in one act; `400` when it names no active project, or this one.

### 4g.4 Checkpoints (notes on where work was left)

A note: `{ id, project_id, task_id, session_id, capture_id, text, next, source, created_at, updated_at }`. `text` is 1–4000 characters once trimmed and stored trimmed; it is never rewritten. `source`: `typed`, `said` or `phone`. `next` is `nextOf(text)` (`portfolio.js`, rule `NEXT_RULE`): the **last** sentence that names a next step ("next time …", "next step …", "Next: …", "I still need to …", "to do: …"; "Next week is …" and "what comes next is …" are not steps), as it occurs in the text, or `null` (also over 300 characters); made again on every change. A sentence ends at `.` `!` `?` or `;` followed by a space or the end of the text, or at a line end: a dot inside a file name, an address or a version (`compose.yml`, `docs.example.io`, `v1.3`) and the dot of an abbreviation (`e.g.`, `i.e.`, `etc.`) do not end it.

| Route | Request | Reply |
|---|---|---|
| `GET /api/checkpoints` | `?project_id=` or `?task_id=` (exactly one), `&limit=` (1–100, default 20) | `{ checkpoints: [...] }`, newest first. Writes nothing |
| `POST /api/checkpoints` | `{ id?, text, project_id?, task_id?, session_id?, source? }` | `201` the note and `journal`; `id` (8–64 of `A–Z a–z 0–9 _ -`, made by the client; review M9): a note already kept under it with the same words (once trimmed) is `200` that note with `journal: null` and `repeated: true`, nothing written, so a request sent again after a lost reply keeps it once; other words under it are `409 id_taken`; an older server ignores `id`; `400 needs_subject`, `400 invalid_request`; `404` for a subject that does not exist (nothing written). With neither `project_id` nor `task_id`, a `session_id` names the subject: that session's task and its project, however long ago the session ended and whatever runs now (`404` for an unknown session); with none of the three, the subject is what runs or ended in the last hour |
| `PATCH /api/checkpoints/:id` | `{ text }` | The note (`next` made again) and `journal` |
| `DELETE /api/checkpoints/:id` | – | `{ ok: true, journal }` |
| `GET /api/resume` | `?task_id=` or `?project_id=` (exactly one) | `{ resume: { checkpoint_id, at, text, next, said } \| null }`. Writes nothing |

- **Where a note belongs** when the request names nothing: the open session's task; else the task of the session that ended most recently within 30 minutes; else `400 needs_subject`. A note on a task takes the task's project at that moment and keeps it if the task moves later.
- Acts `checkpoint.add` ("Note kept for ‘Flow’"), `checkpoint.update`, `checkpoint.delete`: each one act, each undoable; none replans. Deleting a task removes its notes that have no project and releases (`task_id: null`) those with one, in the task's act. Undoing a task's creation does the same in the undo's act, so a note kept for the task meanwhile is never left pointing at no task (a later change of a note with no subject left is summed up as "Note changed" / "Note deleted").
- **The resume** of a task: its newest note, or its project's newest when that is newer (two indexed reads, no scan); of two notes made at one instant, the later stored. `said`: "Last time, <day and time>: <next>", or without `next` "Last time, <day and time>, you said: <the first 30 words>…". Nothing else is in it.

### 4g.5 Where it shows

- `GET /api/today` gains `can.projects: true` (and, after 8a's review, `can.projects_dated: true`: `PATCH /api/projects/:id` takes `dated`), `projects: { active, limit }`, `next_action.resume` and `session.resume` (absent when nothing was noted), and `session_ended.noted` (a note names that session). `POST /api/focus/start` gains `resume` (the started task's, or `null`). An older client ignores them; `today-compat.test.js` holds that an older client reads what it read.
- `POST /api/capture-items/:id/apply` accepts `{ as: "project" }` for an item of kind `idea`, `note` or `question`: a project in state `idea`, named with the item's title (cut to 80 characters), its note the item's detail (at most 2000), `capture_id` the thought it came from; nothing is planned, so no replan and no `schedule`. Reply `{ item, project, journal }`; one undoable act ("‘X’ kept as a project idea"; its undo removes the project and opens the item again). A name already used (in any case) is `409` with the project it names in `current`; a task or event item, or another `as`, is `400`.
- The evening review's `notes` line (§4f.6). Nothing about projects is ever a nudge (PJ11).

### 4g.6 How the web UI and the app use these (built)

- **The web** (`web/src`), only with `can.projects === true`; against an older server nothing new is shown and the sidebar's project list opens a project's form as before.
  - *Tasks → Projects* (`components/Projects.jsx`): Active (with "N active · limit L"), Paused, Ideas, Finished lately (30 days), and last **Earlier**, a fold closed by default with what was finished or dropped before that (review M5: each still opens its form, with its notes and Delete, and can be activated again); each row's name opens its form; an active row shows its next task with **Start**, the last note's line, and under **More**: Note, Pause, Finish, Drop, Edit. **Finish** asks again when there is a "done when" or an open task ("N tasks stay open. They leave the plan unless they have a date."). With `can.projects_dated` and tasks with a date, **Finish** and **Drop** ask once what becomes of them ("2 tasks have a date, and stay planned unless you say otherwise."): **Keep them planned** (first, focused), **Mark them done**, **Remove their dates**, or Cancel; the choice goes with the change as `dated`. A change of state says what left the plan ("1 task left the plan."); the undo line follows, as for every act. **New project** posts `status: "active"`; the `409` opens a question whose first, focused way is **Keep as an idea** (for a project being activated, "Leave it paused/finished/dropped"), then **Activate instead** of a chosen active project (the suggested one to pause first) and **Activate anyway**. The sidebar's heading and rows open the tab; its **+** opens the new-project field.
  - A project's form gains **Note** and **Done when (optional)**, and its notes: newest first, each changed in place or deleted, and **Leave a note** (links open in a new tab).
  - The inbox gains **Keep as project idea** on an idea, note or question; once kept, **Open** opens the project's form (not the tab). A name already used says "There is a project called “X” already. Nothing was changed."
  - *Today*: under the next action, "Last time, <when>: <next or the first line>" folded, opening to the whole note; the same line in the session. After **Stop for now** or **Done** on this page, one optional field "Where did you leave “<task>”? (optional)" with **Keep** and **×** ("Not now") for 30 minutes (or under a session the clock ended, when no note names it: then that session is the only subject, never one stopped earlier; a session that starts ends the offer for the one stopped before). Words typed are kept on the device by session (`sessionStorage`) as they are typed: a field with words is never taken away by the clock, by OK, by going offline (**Keep** waits, and says so) or by the page drawn again; **×** or **Keep** ends them. The app's `flow:open { modal: "checkpoint", session_id, text }` (the phone's Note that could not be sent) puts its words in that session's field, under the session when it is still open.
  - The installed web app's shortcut **Leave a note** (`/?do=checkpoint`, and `flow:open` with `checkpoint` from the app): Today with the field focused when a session ended in the last 30 minutes and no note names it, else the Projects tab (a note goes in a project's form). The plan said "a note form"; there is no note form of its own.
- **The app** (`flow_calendar_app` A1, page side): against a server with `can.projects` the session payload carries `resume_next`; a running session's notification says "Last time: …" (else "Focus session"), and the paused one gains a third button, **Note**, a text field where the device shows one (Capacitor's `input` action; Android's plugin source supports it, its types say iOS only). The words are posted as `POST /api/checkpoints { id, session_id, text, source: "phone" }` (`id` made on the phone); a quiet notification says "Kept for ‘<task>’." (the plan said the project; the task is what the notification shows), or offline "Flow could not reach your server. Your note was not kept: <words>", the whole words in its expanded text; a tap on it opens Flow with `flow:open { modal: "checkpoint", session_id, text, note_id }`, the field holding the words, and Keep sends them with the same id. No words opens Flow at the note field. Against an older server: two buttons and the old body.

---

## 4h. P8b: waiting, the follow-up, marks and open loops (built, firm)

Built by `docs/superpowers/plans/2026-12-16-phase-8.md` ("Phase 8b addendum", Tasks F1, 14–16, 18, 20–24) in `server/src/waiting.js` (pure: what waits, chains, the view, the words), `server/src/loops.js` (pure: homes, groups, the sentence), `server/src/loops-store.js` and `server/src/routes/loops.js` (the reading), `server/src/portfolio.js` (`plannable`, `notPlannedOf`, `marksOf`), `server/src/nudges.js`, `server/src/nudge-store.js` and `server/src/nudge-words.js` (the follow-up), `server/src/intents.js` and `server/src/nudge-voice.js` (by voice, §3 point 6f). Migration `016-waiting` (`MIGRATIONS.md` §6). Everything is additive: a request that names none of the new fields changes none of them, and an older client reads what it read.

### 4h.1 What waits

A task **waits on a person or a thing** while `waiting_on` holds text, and **on a task** while `after_task_id` names a task that is open (`todo`, `in_progress`). Either is a wait in force. Nothing stored says whether a wait on a task holds: `waitingOf(openTasks)` derives it from the open tasks alone, with no clock, so marking the awaited task done (by any of its paths), deleting it, or an undo releases the task after it in that act, and the replan of that act plans it. **No time ends a wait** (Decision 22): the follow-up time only speaks.

A task on a circle (a chain of open tasks that leads back to it, which only an undo can bring back) waits on no task: it is planned when the rest of the rule allows and is marked `circular` where it is shown.

**What is handed to the planner** (`plannable`, `SCHEDULING.md` §4): a task with a date, or the open session's task, is planned whatever waits; any other task is planned only when no wait is in force and it has no project or an active one. So a waiting task **with a date stays planned, protected and announced** (Decision 21), and says that it waits.

Four columns on `tasks`, accepted on `POST /api/tasks` and `PATCH /api/tasks/:id`, each optional:

| Field | Accepted | Refused (`400`, `code: "invalid_request"`, `fields.<name>`) |
|---|---|---|
| `waiting_on` | `null`, or text of 1–120 characters once trimmed | `invalid` |
| `follow_up_ts` | `null`, or a whole number later than now and at most 366 days ahead, only while `waiting_on` holds text after this request | `invalid`; `needs_waiting_on` |
| `after_task_id` | `null`, or the id of another open task whose chain does not lead back (followed at most 50 steps) | `invalid` (no such task, or itself), `closed`, `circular`, `too_long` |
| `waiting_since` | never read from a body: the server sets it when the first wait begins and clears it when the last ends | – |

The refusal is `{ "error": "Invalid after_task_id", "code": "invalid_request", "fields": { "after_task_id": "circular" } }` and writes nothing. Clearing `waiting_on` clears `follow_up_ts` in the same statement. A change of these fields alone is one act `task.wait` ("‘Report’ waits on Sam", "‘Review’ waits until ‘Draft’ is done", "Follow-up for ‘Report’ on Friday 18 December") or `task.release` ("‘Report’ no longer waits"); mixed with other fields it is the `task.update` it was, with "waiting" among its words. Each replans inside the act and is undone whole. The same values sent again write nothing.

Every task returned (`GET /api/tasks`, the `task` of each reply) carries the four columns and:

```json
{ "waiting": { "on": "Sam", "after": null, "since": 1797430000000, "follow_up_ts": 1797900000000, "planned": false, "circular": false },
  "not_planned": { "reason": "waiting" } }
```

- `waiting`: present while a wait is in force, or on a circle (`circular: true`, `after` named, `planned: true`). `after`: `{ id, title }` of the awaited open task, else `null`. `planned`: the task is in the planner's input all the same (a date, or its session is open).
- `not_planned.reason` gains `waiting` (a wait in force keeps the task out). With a project that is not active as well, `project: { id, name }` is kept beside it, so an 8a page prints its own true sentence. Never present on a task in the input.
- `GET /api/today` gains `can.waiting: true`, `can.loops: true`, and `next_action.waiting` (the same object) when the recommended task waits.
- One task is read with its chain by key (at most 51 rows); a list reads the open tasks once.

### 4h.2 A project's marks

`GET /api/projects` stays an array; each row (and a project in a write's reply) gains `waiting_tasks` (open tasks with a wait in force), `next_block_at` (the earliest start of a stored block of its tasks ahead, or `null`) and `marks: [{ kind, said, … }]`. Only an `active` project has marks (`portfolio.js` `marksOf`, pure):

| `kind` | Holds when | `said` | Beside it |
|---|---|---|---|
| `blocked` | it has open tasks and each has a wait in force | "Everything in it waits." | `waiting_tasks` |
| `no_next` | no open task | "No next step." | – |
| `no_time_ahead` | an open task with no date and no wait, able to start within 7 days (no `earliest_start_ts` 7 days or more ahead; 8b review L6), has minutes left, no block of the project starts within 7 days, and the plan is not stale | "No time planned in the next seven days." | `left_minutes` |
| `untouched` | its last activity (else `created_at`) is 21 days or more ago | "Not touched for 3 weeks." (whole weeks) | `days` |
| `nearly_done` | one or two open tasks, 120 minutes or less left, not `blocked`, and some of its work done: a task completed, minutes done on an open task, or a focus session on one of its tasks (8b review L5: a new project with one small task is not nearly done) | "Nearly done: 45 minutes left in 1 task." | `open_tasks`, `left_minutes` |

At most one of the first four, the first that holds in that order; `nearly_done` may stand beside it. The constants (`UNTOUCHED_DAYS` 21, `AHEAD_DAYS` 7, `WAITING_LONG_DAYS` 14, `FINISH_MINUTES` 120) are not settings. **As built:** the waits among the projects' tasks are read through the two indexes of `016` in one more small read than the plan said (the tasks that wait, then the open tasks they wait on), so a wait on a closed task is not counted; then each chain is followed on by primary key up to 50 steps, so a circle through tasks of no project is seen as one (8b review L7); and one `kv` read says whether the plan is stale. Nothing about a mark is ever a nudge, a line in the brief or a badge.

### 4h.3 The follow-up

Kind `follow_up` (§4e.1), for an open task with `waiting_on` and `follow_up_ts`: level 1, due at `follow_up_ts`, standing 24 hours, key `follow_up:<task id>:<follow_up_ts>`, so it is said once per time the owner gave; a follow-up exists only when the owner gave a time or pressed **Ask in a week**. It is held by the night, a session, time off, Quiet and a **Not now** on the same task, as every gentle nudge is.

- **Its own budget** (`FOLLOW_UP.perDay` 2): it sounds when fewer than two follow-ups sounded in the owner's day, none in this pass, and fewer than `BUDGET.perHour` deliveries of any kind in the last hour; otherwise it is put in the list quietly. It is judged last in a pass, and no other nudge's budget counts it, so every other kind is said exactly as before. The phone's prediction (`alarmsOf`, `alarm` of `GET /api/nudges/pending`) applies the same rule.
- **Words** (`nudge-words.js`; `title` and `body` name nobody): title "A follow-up you asked for"; body "Something you are waiting for: has it come?"; detail "‘Report’ waits on Sam since Tuesday. Has it come?" (a wait begun more than a year ago is said with its year, "since Sunday 3 December 2028", 8b review L9); why "You asked to be told now about ‘Report’, which waits on Sam."
- **A task in a finished or dropped project** (8b review L8, a decision): its follow-up is still made and said. The owner gave that time about that wait; the project's state does not answer whether it came, and the task is still open (listed under `closed_projects` by `GET /api/open-loops`). Marking the task done, or clearing its wait, ends it.
- **The other kinds while a task waits** (8b review M5): no `up_next` and no `start` is wanted for a task with a wait in force (it cannot be started yet); its `last_call` and `at_risk` stay (its date is at stake) and their reason gains `{ "term": "waits", "on", "after" }`, said as "It waits on Sam." (or "It waits until ‘Draft’ is done.") at the end of `detail`.
- **Answers** (`POST /api/nudges/answer`, `{ id, verb }` or `{ action: "FLOW_ARRIVED_<id>" | "FLOW_LATER_<id>" }`): `arrived` clears `waiting_on` and `follow_up_ts` (`task.release`), "OK. ‘Report’ no longer waits."; `later` moves `follow_up_ts` seven days on at the same minute (`task.wait`, a new key, so a new nudge), "OK. I'll ask on Wednesday 23 December.". Each is one act by whoever answered, replans, and is undone whole (the answered row stays answered and is not said again). Both are carried out only while the wait the nudge named holds: the task is open, its `waiting_since` is the `since` of the nudge's reason and its `waiting_on` names the same person (letters and digits compared, case aside; 8b review M3), and for `later` its `follow_up_ts` is the nudge's fact; otherwise "That one no longer applies." and nothing is written. They name a wait, not a moment, so they are carried out so even after the row expired, was withdrawn or resolved (8b review M4). `later` for a wait that holds but whose follow-up was moved since says "‘Report’ waits, and its follow-up was set to another time since. Open Flow to change it." and writes nothing. A second press reports the first (`already`). For a `notify` token the reply is the usual three fields, its `said` naming no task.

### 4h.4 "Am I forgetting anything?" (`GET /api/open-loops`)

Full sign-in only: a `say`, `read` or `notify` token is refused (Decision 28; by voice through `POST /api/say`, §3 point 6f). Writes nothing and moves no revision.

```json
{ "at": 1797430000000, "complete": false,
  "unknowns": [ { "type": "captures_pending", "count": 2 } ],
  "groups": [
    { "kind": "dates", "count": 1, "items": [ { "task_id": "t4", "title": "Report", "deadline_ts": 0, "deadline_kind": "hard", "short_minutes": 45, "waiting": false } ] },
    { "kind": "waiting", "count": 3, "items": [ { "task_id": "t7", "title": "Invoice", "on": "Sam", "after": null, "since": 0, "follow_up_ts": null, "deadline_ts": null, "flags": ["long"] } ] },
    { "kind": "projects", "count": 2, "items": [ { "mark": "over_limit", "active": 4, "limit": 3 }, { "project_id": "p2", "name": "Garden", "mark": "no_next", "said": "No next step." } ] } ],
  "homes": { "planned": 14, "waiting": 3, "project_not_active": 6, "starts_later": 0, "no_room": 2, "nothing_left": 0, "plan_due": 0, "date_does_not_fit": 0, "unplaced": 0 },
  "said": "I cannot be sure: 2 thoughts are not sorted. 1 date does not fit: ‘Report’, Friday. 3 things wait, the first ‘Invoice’ on Sam. More in Flow." }
```

- `unknowns`: those of Today (`today.js` `unknownsOf`: `captures_pending`, `inbox_open` (open inbox items of kind task or event), `calendar_failed` with `sources`, `plan_stale`), plus `{ "type": "plan_stale" }` once when a task's home is `plan_due` and Today did not already say it, plus `{ "type": "unplaced", "count" }` when an open task has no home. `complete` is `true` only with no unknown.
- **`homes`:** every open task has exactly one, the first that holds: `planned` (a stored block of it ends after now, or its session is open), `waiting` (a wait keeps it out of the input), `project_not_active`, `starts_later` (its `earliest_start_ts` is at or past the end of the plan's days), `no_room` (an issue of the stored plan names it), `nothing_left` (no minutes left: it awaits **Done**), `plan_due` (a stored block of it has ended and the plan was not made again since: the next tick makes it), `date_does_not_fit` (it has a date, and another issue of the stored plan names it: the planner found it no time), else `unplaced`. The nine counts sum to the open tasks. No stored state per item: homes derived when read, not the spec's ten states (R-20-03). `starts_later`, `plan_due` and `date_does_not_fit` were added by the 8b review (M2): they are the causes the walk found behind every `unplaced` with a fresh plan. A client that knows only the first six reads the rest as it reads any key it does not know.
- **`groups`**, in this order, each left out when empty, each with its true `count` and at most 5 `items`: `dates` (obligations whose date does not fit, `behind` or `at_risk`, and the tasks whose home is `date_does_not_fit`, soonest first; `waiting` when that task waits); `unplaced` (oldest first, with `created_at`); `no_room` (with `short_minutes`; not a task that starts later); `nothing_left` (`{ task_id, title }`: no time left, not marked done); `waiting` (open tasks with a wait in force or on a circle; `flags` from `dated`, `follow_up_passed`, `long` (14 days or more), `circular`; dated first, then a passed follow-up, then the longest); `closed_projects` (`{ task_id, title, project: { id, name, status: "done" | "dropped" } }`: open tasks of a finished or dropped project); `starts_later` (`{ task_id, title, earliest_start_ts }`, soonest first); `inbox` (open inbox items of every kind, oldest first, `{ id, kind, title, created_at }`: only task and event items are also an unknown); `projects` (`{ mark: "over_limit", active, limit }` first when more projects are active than the limit, then each active project with a mark, its first mark, the first four kinds before `nearly_done`); `resting_projects` (the count of open tasks in paused projects and ideas, `items: []`: they rest on purpose). `nothing_left`, `closed_projects`, `starts_later` and `resting_projects` were added by the 8b review (M1, M2), so no open task is left out of the answer.
- **`said`** (`loopsWords`): with unknowns, "I cannot be sure:" and each in a few words, first; then the first item of at most three groups with their counts; "More in Flow." when anything was left out; at most 55 words (`WORDS_MAX`; the plan said under 60). Only when every open task is planned (and nothing is unknown): "Nothing I know of is open. 14 tasks are planned." (8b review M1: before, a task with no time left or in a closed project was left unsaid and this sentence said all the same) Never "everything", "all covered", or a word of Phase 7's list.
- **Bounded:** one `readFacts` (the cost of one Today reading), the open tasks, `listProjects`, the open session, and the inbox counted with its 5 oldest.
- **Was a known gap, closed by 8b review L7:** a circle whose middle member is a task outside any project is found when a project's marks count what waits (§4h.2, "As built").

### 4h.5 How the web UI and the app use these (built)

- **The web** (`web/src`), only with `can.waiting === true` or `can.loops === true`; against an 8a or older server nothing below is shown or asked for, and a server that sends more is read as far as the page knows.
  - *The task form* (`components/Modals.jsx`): under **More**, "Waiting on" (up to 120 characters), "Ask me on" (shown once "Waiting on" holds text) and "After" (the open tasks but this one, the same project's first); a refusal's `fields` are said under the field, in words (`utils.js` `waitRefusalWords`). An issue's options gain a group "Other ways": **Mark as waiting** (opens the field) and, for a task of an active project, **Pause “X”**.
  - *A task's row* (`components/Tasks.jsx`) and *Today's next action*: one line from `waiting` ("Waits on Sam since Wed · I'll ask Fri", "After “Draft”", "Waits on Sam · planned, it is due Fri", "the follow-up was Sun") and the `not_planned` words ("Not planned while it waits."); **It's here** on a row, and beside Today's next action, when it waits on a person (`PATCH { waiting_on: null }`; the note says what the reply's `task.waiting` says it still waits for: "“Report” no longer waits." or "“Report” no longer waits on Sam. After “Draft”."; 8b review M5, L3).
  - *Today* (`components/Loops.jsx`): a quiet link "Am I forgetting anything?" under the brief, read each time it is opened (closed by a second press; a reply to an earlier read, or one landing after it was closed, is dropped; once an item was opened from it, the next reading of Today reads it again: 8b review L4), the doubt first ("Flow cannot be sure: 2 things you said are not sorted.") or the server's `said`, then each group with its count, its items opening the task or the project, and "and N more". The installed web app's shortcut "Am I forgetting anything?" (`/?do=loops`) opens Today with it read. No count, badge or notification anywhere.
  - *Tasks → Projects* (`components/Projects.jsx`): under an active project with a mark, one quiet line, its marks' `said` and "N waiting".
- **The app** (`flow_calendar_app`): the page above arrives with the next build; a follow-up in `GET /api/nudges/pending` rings on the reminders channel with **It's here** and **Ask in a week** (A4, `APP.md` §4). With the settings' **Show titles** off (`notify.homeAssistant.titles`), every nudge alarm says the server's `body`, which names nothing, instead of its `detail` (8b review L1). With Flow closed the buttons open Flow (AJ1, AJ2 unbuilt).

## 4i. P9a: one way in, and what Flow remembers (built, firm)

No model call is added. Everything below is decided by rule, written as one act of the journal, and can be taken back (forgetting for good excepted, as said).

### 4i.1 A memory

`{ id, kind, text, project_id, source, created_at, updated_at }` (the sentence or inbox thought it came from is kept, as `capture_id`, but not shown). `kind`: `note` or `decision`. `text`: the owner's words, as given, 1 to 2000 characters once trimmed. `project_id`: the project it is filed under, or `null` (a deleted project releases it; the undo files it again). `source`: `said`, `typed`, `inbox`, `share` or `checkpoint`. A memory is made only by "remember that …" and its like (§3 point 6g), by a tap, or by a note said with nowhere to go. Nothing reads a memory but the owner: not the planner, the next action, a nudge, the brief, nor any prompt (`ARCHITECTURE.md` §6). A journal line about a memory holds none of its words: "A note remembered", "A remembered decision changed", "A remembered note deleted", "Something remembered was forgotten for good".

### 4i.2 Routes (full sign-in; no token reaches them)

| Route | Body | Reply |
|---|---|---|
| `GET /api/memories?q=&kind=&project_id=&limit=&before=&before_id=` | – | `{ memories, count }`. Without `q`: newest first, 50 a page (`limit` 1–200; `before`: the `created_at` of the last one seen, and `before_id` its id, so memories kept in the same moment are read on from it, not skipped; `before` alone reads those kept before that moment, as before; `before_id` without `before` is `400`), `count` all that match the filters. With `q`: recall by words (below), at most 5 (`limit` up to 20), `count` all that matched; the last word, when no space ends `q`, also matches any content word it begins (`?q=met` finds "meter"), as the page searches while it is typed. Not counted in `memory.searches` |
| `POST /api/memories` | `{ text, kind?, project_id?, source?, item_id?, capture_id? }` | `{ memory, journal }`, one act `memory.add`. With `item_id` (an open inbox item of kind idea, note or question) the item is applied in the same act (`entity: { type: "memory" }`) and `text` defaults to its title and detail; one undo gives both back. `capture_id`, when given, must name a thought of the inbox (a capture with an item, not a command), else `400` with `fields.capture_id`. Forgetting removes only the commands whose lines made or changed that memory |
| `PATCH /api/memories/:id` | `{ text?, kind?, project_id? }` | `{ memory, journal }`, one act `memory.change`; the same values write nothing (`journal: null`) |
| `DELETE /api/memories/:id` | – | `{ ok, journal }`, one act `memory.delete`, undone like any other |
| `DELETE /api/memories/:id?forget=1` | – | `{ ok, journal }`, verb `memory.forget`: in one transaction the row, every image of it in `journal_changes` and the sentence of kind `command` it came from are removed; the lines of those images stay and say `forgotten` (`why_not`). **It cannot be undone.** An inbox thought it came from stays; backups made before still hold it |

Refusals, each `{ error, code }` (review L5: the codes the routes send): `400` with `code: "invalid"` and `fields` (`{ "<field>": "invalid" }`: `text`, `kind`, `project_id`, `source`, `item_id`, `capture_id`, `limit`, `before`, `before_id`, `q`); `404` with `code: "not_found"` (no such memory, or no such inbox item); `409` with `code: "handled"` (an inbox item already handled). Without a sign-in, `401`; with any token, `403`.

**Recall by words** (`memory.js` `recall`): each word is stemmed (lower case, apostrophes dropped; "ing" or "ed" taken off a stem with a vowel, with an e put back or a doubled letter undone ("moving", "move"; "stopping", "stop"), else "es" after ss, x, z, ch or sh, else "s"; then a final e dropped from a longer stem, so "notes" and "note" are one stem and "not" another; three letters always remain); small words are dropped; a memory is returned only when it holds at least half of the query's content words; ordered by words matched, then newest. "Car" does not find "vehicle". Reading writes nothing.

### 4i.3 Changed: what a sentence does on every path

- `POST /api/say` and `POST /api/capture` (so the capture box and the phone's queue) answer "remember that …" with say's envelope, `200`; a capture of it that waited on a device (`captured_at` an hour old) is still a memory. Shared text (`source: "share"`) is a thought. `POST /api/say` accepts `only: "command"` (§3 point 7a).
- `POST /api/tasks` with `new_project` that names no open project accepts `ask_limit`, `as_idea` and `force` (booleans; anything else `400`). With `ask_limit: true` and the active projects at the limit, and neither `force` nor `as_idea`: `409` with the limit's answer (`code: "over_limit"`, the same body as §4g.3), and nothing written. `as_idea: true`: the project is made an idea and the task under it is not planned. `force: true`: active, the line's reason holds the override. Without `ask_limit`: exactly as before, active, never refused (an older page or app).
- An undo (`POST /api/journal/:id/undo`, "undo that") whose images bring a project back to active past the limit is never refused; its `notes` gain "4 projects are active, over the limit of 3." Only an undo that made a project active says so (review L3).
- **What a token reaches of memories** (review L13): no token reaches `/api/memories`. A `read` token sees `GET /api/status` `memory.count` (how many are kept, never their words). A `say` token hears a memory's words when it asks ("what do I know about …"), so they are in Home Assistant's own history and logs from then on, where Flow's forget cannot reach them.

### 4i.4 What the server says about itself

- `GET /api/today` `can` gains `assistant: true` (the dialog may try the rule first; `follow_up`; `ask_limit`) and `memory: true` (§4i.2).
- `GET /api/status` gains `memory` and `ai.address_local` (§2).
- `GET /api/ai/sent` (full sign-in): `{ "prompts": [{ "id": "sort" | "draft", "said", "holds": [...] }], "never": [...], "address_local": true | false | null, "speech_local": true | false | null }`, from `server/src/prompt-manifest.js`; `speech_local` (added after review M7; a page reads its absence as before) judges the speech-to-text address as `address_local` judges the model's. Sorting a thought sends the thought, the date and weekday and the names of projects; the dialog's draft sends the sentences of the dialog, the date, the names of projects, up to 60 events (title cut to 80 characters with control characters removed, day, times, how it repeats, whether it comes from another calendar) and up to 60 planned blocks (task title, times, priority, date). Never: who or what a task waits on, a note, a memory, a description or place, attendees, another thought, recent changes, tokens or settings. A test fails if a prompt holds more.

### 4i.5 How the web UI and the app use these (built)

- **The web** (`web/src`), only with `can.assistant === true` or `can.memory === true`; against an 8b or older server nothing below is shown or asked for, and no request to `/api/say` or `/api/memories` is made.
  - *The dialog* (`components/Voice.jsx`), with `can.assistant`: a sentence typed or said (never shared text) is first sent to `POST /api/say` with `only: "command"`. A sentence the rule knows joins the thread as Flow's line, read out when replies are spoken; a change shows **Undo** on that line while the dialog is open (`POST /api/journal/:id/undo`, then "Taken back" or the refusal), and the lists are loaded again; a question shows its options as buttons (sending "the first one", "the second one", "the third one"; the title is shown as what was said) and **Never mind**; a question past `until` sends nothing and says "That question is no longer open. Nothing was changed."; so does a button whose answer fails or comes back `not_command` (review M9), which then sends nothing else. A line shown with **Undo** leaves out "Say ‘undo that’ …", and a question shown with its buttons leaves out "Say ‘the first one’ …"; spoken, both are kept. An option with a `detail` reads "Title (detail)". Otherwise `not_command`, or a request that fails, goes on to `/api/ai/assist` as before, which is never sent the rule's lines. **Save for later** (the capture box) asks the rule first too, with the browser online and the words not shared and not already being asked about (Decision 2 of the 9a review, taken by default): a command carried out is said where a kept thought is said (the page's notice), a question stays in the dialog with its buttons, and anything else is kept as before; offline, for shared text or on an older server it keeps the words as before.
  - *Remembered* (`components/Remembered.jsx`), with `can.memory`: the Inbox has two tabs, **Inbox** and **Remembered**. At its head: "Your own words, kept to find again. They change nothing in the plan." A field and **Remember**; **Find** (asks `?q=…&limit=20` after a pause of 300 ms; every match it is given is listed, and when `count` is more, "3 more match. Add a word to find them."); the list, newest first, each with its day, **Decision** when it is one and its project; **Edit**, **Delete** (the undo line), and under **More**: **File under** (open projects, or No project), **Forget for good…** ("This removes it and its history now. It cannot be undone. A thought in your inbox that it came from stays there; backups made before today still hold it.", then **Forget for good** or **Keep it**). **Show earlier** reads the next page. An open note in the inbox has **Remember this** (`item_id`; the server also takes an idea or a question, which the page no longer offers); a remembered item says "✓ Remembered" with **Open**; a page from before 9a shows that item as "✓ Added to tasks", as it shows any item applied (review L6; nothing is wrong with the item). Text shared into Flow has **Remember this** beside **Save for later** (`source: "share"`); out of reach it is saved on the device as a thought, and the line says "Not remembered: Flow could not reach the server. …". A project's form lists what is remembered under it. `?do=remember` (the installed web app's shortcut **Remember…**, or a host's `{ modal: "remember" }`) opens the tab with its field focused; on an older server it opens the dialog.
  - *The task form* (`components/Modals.jsx`), with `can.assistant`: a task saved with a new project sends `ask_limit: true`; at the limit the Projects tab's question opens with **Keep “X” as an idea** (the task is saved under it; "“T” is saved under “X”, an idea for now, so it is not planned."), **Activate anyway** and **No project**.
  - *Settings → AI* (`components/Settings.jsx`), with `can.assistant`: under the model's address, **What the model is sent** (`GET /api/ai/sent`, in the server's words, and what it is never sent); with `address_local: false`, "This address is not on your network. What you say, your projects' names and the titles of your events and planned work are sent there." in place of "Nothing leaves your machines." The list is folded closed; that line stays in view. With `speech_local: false`, under the speech address, "This address is not on your network. What you say is sent there to be written down." and no "Nothing leaves your machines." Saving the settings reads `GET /api/ai/sent` again.
- **The app** (`flow_calendar_app`): the page above arrives with the next build; a native request to open `remember` becomes `/?do=remember` (A1, `APP.md` §4). The launcher shortcut and the tile's answer without opening Flow need Java (AJ8, AJ9; not built).

## 4j. P10: upkeep and a tired day (built, firm)

No model call is added, no block moves and nothing rings. Every write is one act of the journal, the owner's (or a token's, with its capture), and can be undone; none of them stores a plan, and neither does its undo (`undo.js` `NOT_PLANNED`). Neither table is in any prompt (`prompt-manifest.js` `NEVER`).

### 4j.1 An item, and its state

`{ id, name, every_days, max_days, minutes, note, paused, last_done_at, state, days_since, due_day }`. `name`: 1 to 60 characters once trimmed, with at least one content word; unique by its words (`plainWords`: "Kitchen!" and "kitchen" are one name). `every_days`: 1 to 365. `max_days`: at least `every_days`, at most 730; `2 × every_days` when not given. `minutes`: 5 to 240, in fives. `note`: up to 200 characters (`''` by default). `paused`: a boolean. `last_done_at`: ms, or `null` (never done). At most 60 items. On add only, `due_in_days` (0 to `every_days − 1`, a whole number; not stored as such): the item is counted from the start of the owner's day that many days ahead, so it is first due then (review M4).

Derived when read, never stored (`upkeep.js` `stateOf`), with days counted as calendar dates of the owner's day (the rollover), never as 24-hour spans: `state` is `paused`, `done_today`, `fresh` (not yet due), `due` (`days_since ≥ every_days`) or `over` (`days_since ≥ max_days`, past its longest gap); an item is counted from the day it is made, from the day it is resumed (review L5: a long pause does not leave it at once past its gap; `created_at` is moved to the moment of resuming, `last_done_at` kept) or, added with `due_in_days` as the starter list's are, from the day it is first due; it is due that day, and the base day is the later of that day less `every_days` and the day last done. `due_day` is the day last done plus `every_days`.

**Today's few** (`sessionOf`, a reading): `{ budget_minutes, done_minutes, session: [{ id, name, minutes }], session_minutes, past: [{ id, name, minutes }], more_due, done_today: [{ id, name, minutes }] }`. The session is the most due first (past the gap first, then the share of the interval gone, then days, name, id), stopping at the **first** item that does not fit what is left of the budget after today's done minutes (minutes of an item longer than the whole budget take nothing off it: review M3); an item longer than the whole budget is never in a session. Items past their longest gap that are not in it are listed in `past`, never added. `more_due` counts the due items in neither. A done never brings another item in (S-11, UP4). The budget is the profile key `upkeep.minutes` (default 25, 5 to 120 in fives), written with `PUT /api/profile { values: { "upkeep.minutes": n } }`; it is not a key that shapes the plan, so a change to it alone makes and stores no plan (review M6).

### 4j.2 Routes (full sign-in; no token reaches them)

| Route | Body | Reply |
|---|---|---|
| `GET /api/upkeep` | – | `{ budget_minutes, load_minutes, items, today, starter? }`: `items` in the order of urgency, then those not due by their due day, then paused; `today` as §4j.1; `load_minutes` = Σ `minutes / every_days` over items not paused, rounded up (said beside the budget, never enforced); `starter` (ten items, as every/at most/minutes/first due in days: Dishes 1/2/5/0, Trash 3/5/5/0, Kitchen 3/6/10/1, Plants 3/6/5/2, Tidying 4/8/10/3, Laundry 7/10/20/4, Vacuuming 7/14/15/5, Bathroom 7/14/20/6, Bedroom 7/14/10/2, Appliance care 90/120/20/30; each fits the default budget, load 24; review M4) only while no item exists; each starter item carries `due_in_days`. Reading writes nothing |
| `POST /api/upkeep` | one item's fields, or `{ items: [fields…] }` (1 to 20) | `201 { items, journal }`, one act `upkeep.add` for all ("‘Kitchen’ added", "10 things to keep up at home added"); any refused, none written |
| `PATCH /api/upkeep/:id` | any of `name`, `every_days`, `max_days`, `minutes`, `note`, `paused` | `{ item, journal }`, one act `upkeep.change` ("‘Kitchen’ changed"); the same values write nothing (`journal: null`) |
| `DELETE /api/upkeep/:id` | – | `{ ok: true, journal }`, one act `upkeep.delete` ("‘Kitchen’ removed") |
| `POST /api/upkeep/:id/done` | `{ at? }` (ms; now when absent; kept for a client that records a done later, but the page and the app never send it: their ticks need the server, taken by default after the Phase 10 review) | `{ item, today, journal }`, one act `upkeep.done` ("‘Kitchen’ done"). Already done on that day, or a time not after the one stored: nothing written, `{ item, today, journal: null, already: true }` |

**Refusals as the routes send them**, each `{ error, code, fields? }` (the codes are their own, as memories' are, not `invalid_request`):

| Status | `code` | When | `fields` |
|---|---|---|---|
| `400` | `invalid` | A field out of its range or of the wrong type; a body that is not an object; `{ items }` not 1 to 20; `at` not an integer | `{ "<field>": "invalid" }`; for several items keyed `items.<i>.<field>` (`items.2.minutes`); `{ items: "invalid" }` for the count; `{ at: "invalid" }` |
| `404` | `not_found` | No such item | – |
| `409` | `taken` | A name already kept (or two of one name in the same request) | `{ name: "taken" }`, or `items.<i>.name` |
| `409` | `full` | More than 60 items would be kept | `{ items: "full" }` |
| `400` | `before` | `at` on an earlier day than the one stored | `{ at: "before" }` |
| `400` | `future` | `at` after now | `{ at: "future" }` |

Without a sign-in, `401`; with any token, `403`.

### 4j.3 A tired day

`POST /api/day/energy { level: "low" | "normal" }` (full sign-in) → `{ energy: { low, since, until }, journal }`, one act `energy.set` ("Taking it easy today", "Back to normal"); the level already held writes nothing (`journal: null`). Any other `level` is `400` with `code: "invalid_request"` and `fields: { level: "invalid" }`, as the other routes of `/api/day` answer. Low belongs to the owner's day (`day_energy`, keyed by the day after the rollover) and is over by itself at the next rollover, with no write (EN5). As built, low said just before the rollover is short: said at 03:30 with the rollover at 04:00, it belongs to the day ending at 04:00 and is over 30 minutes later (`until` 04:00; probed after the Phase 10 review; no change, recorded as taken by default). `since` is when it was said, `until` the end of that day; both `null` when not low. Only the owner's sentence or tap writes it (EN8).

What low changes is the next action only (`SCHEDULING.md` §9d): light work first, and a planned block of undated, unowed work gives way to a light task, staying the first alternative; anything owed keeps its place. Its reason term is `easy_now`, said "It is easy, for a tired day." No block, nudge or date changes.

### 4j.4 What the server says about itself

- `GET /api/today` gains `upkeep` (§4j.1's reading, or `null` while no item exists) and `energy: { low, since, until }`; `can` gains `upkeep: true` and `energy: true`; `next_action.reason` may hold `{ term: "easy_now" }`.
- `GET /api/status` gains `upkeep: { items, due, past }`: counts of the items not paused (`due` includes `past`). No name, and nothing about energy. A `read` token sees these three numbers.
- `GET /api/briefing`: the morning gains `{ term: "upkeep", items: [{ id, name }], minutes, past, said }` ("At home: trash, dishes and 1 more, about 20 minutes.", at most two named) and, as a line of its own, `{ term: "upkeep_past", items, said }` ("Deep clean is past its longest gap.", at most two named, nothing counted); the evening gains `{ term: "upkeep_done", items, said }` ("At home: kitchen and laundry done."). All three give way first when words run short. Nothing about a chore not done is ever said. With no item, every brief is as it was.

### 4j.5 The sentences

| Intent | Forms | Answer |
|---|---|---|
| `energy_low` (writes once) | "I'm / I am / I feel / I'm feeling [really / so / very / too] tired / exhausted / worn out / wiped out / low on energy [today]"; "I didn't sleep well / much / enough [last night]"; "I slept badly [last night]"; "I have no energy [today]" | "Taking it easy today. What has a date stays where it is." and the next action's sentence. Already low: "You said so at 9 AM. Nothing was changed." and the same |
| `energy_normal` (writes when low) | "I'm / I am feeling productive / better / rested / good"; "I feel …"; "I'm productive / rested / full of energy"; "I'm not tired anymore"; "back to normal" | Low: "Back to the plan." and the next action's sentence. Not low: the next action's sentence; nothing written |
| `easy_now` (a question) | "I want [to do] something easy / light / small / simple"; "give me / what's something easy [to do]"; "anything / something easy [to do]"; "what can I do that's easy" | "Easy now: ‘Pay the invoice’, 15 minutes, or ‘Water the plants’, 10 minutes." (at most two light tasks that can be done now, in the tie order); in own time, the line at home; nothing: "Nothing easy is open right now." and, when the time is free, "Nothing is due before 3 PM." |
| `time_off` (two forms added) | "I need a break"; "I'm not ready [to start] [yet]" | The time-off answer for `recovery.minutes`; with a session running, either pauses it; with one paused, "‘Report’ is paused since 10:15 AM. Nothing was changed." (review L4) |
| `upkeep_done` (writes once) | A: "I [have / 've] [already / just] *verb* *item* [and [I] [*verb*] *item*]… [today / just now / this morning / earlier]"; B: "*item* is / are done / finished / clean / tidy / empty"; C: the task forms, when no open task is named whole | Only when **every** part names exactly one item whole, not paused (an equal name wins over a longer one). In form C a task named whole wins, and an open task that holds a part's name in part ("Paint the kitchen" for "I finished the kitchen") keeps the sentence a thought (review M2); a chore said in form A or B is recorded whatever tasks exist (review M1). "Kitchen done. Next due on Thursday." ("tomorrow", "in 12 days" beyond a week; said from the phone's queue at a time whose next due day is today or before: "Dishes done. Due today."); several: "Kitchen and laundry done." Done today already: "Kitchen was already done today. Nothing was changed."; left because it was done after the time said, on another day: "Kitchen was done since then. Nothing was changed."; done earlier on the day said: "Kitchen was already done that day. Nothing was changed." A name said as many takes "were" ("Dishes were already done today.") Two items fit a part: "Two fit ‘kitchen floor’. Say its whole name. Nothing was changed." Otherwise the sentence is what it was before P10 (a thought) |
| `upkeep_list` (a question) | "what needs doing at home / around the house"; "what should I clean [today]"; "what chores are due / do I have [today]"; "what's due at home"; "what needs cleaning" | "At home today: trash and dishes, about 10 minutes." and, if any, "Past its longest gap: deep clean." (at most two named, then "and 3 more"; no minutes: review M4) None due: "Nothing at home needs doing today." No item: "Nothing is set up to keep up at home. Add it in Flow under Tasks, Home." |

The verbs of form A are a closed list (`upkeep.js` `DID`): did, done, cleaned (up), tidied (up), washed, vacuumed, hoovered, mopped, swept, dusted, wiped, scrubbed, emptied, took out, put away, changed, sorted, cleared, organised, organized, folded, watered, descaled. A verb said alone ("I vacuumed") names the one item whose name is one content word of the verb's stem ("Vacuuming"). A sentence naming another day ("I did the laundry yesterday") stays a thought. Shared text never records a chore. An answer about upkeep names no task, so it sets no "that"; the energy answers and `easy_now` set "that" to the task they name.

### 4j.6 What tokens reach

| Scope | Reaches in P10 |
|---|---|
| Full sign-in | Everything |
| `say` | `POST /api/say`: every sentence of §4j.5. Whoever is in the room with the speaker can ask what needs doing at home and say a chore done (`HOME_ASSISTANT.md` §2.3) |
| `capture` | `POST /api/capture`: a chore said (`upkeep_done`) only, beyond what it reached before |
| `read` | `GET /api/status`: the three counts |
| `notify` | Nothing new |

### 4j.7 How the web UI and the app use these (built)

- **The web** (`web/src`), only with `can.upkeep === true` or `can.energy === true`; against a 9a or older server nothing below is shown and no request is made to `/api/upkeep` or `/api/day/energy`.
  - *Today* (`components/Today.jsx`), with `can.upkeep`: no line until an item exists. Then one line "At home", a tick per item of the session ("Trash · 5 min") and the total, and "Past its longest gap: …" beside it; with everything done, "At home: done for today."; offline the ticks are disabled, with no queue and no line about it (taken by default after the Phase 10 review; the line "Ticks need a connection." was removed, L10). A tick sends `POST /api/upkeep/:id/done {}` and offers Undo. With `can.energy`: a quiet link **Something easier** under the next action when it is a task (not offline, not while low; moved after the Phase 10 review from **I'm tired today** in the fold "Could I take time off?", taken by default), which sets low; while low, "Taking it easy today" with **Back to normal** above the next action. The line goes at `energy.until` (the rollover) on the page's own minute, with no new read of Today.
  - *Tasks → Home* (`components/Home.jsx`), with `can.upkeep`: a third tab. With no item, the starter list ("Flow keeps the dates and shows on Today the few that are due. Untick what you do not need; each can be changed after."): ten ticked rows, each its name and, as text, its interval and minutes ("every 3 days · 10 min"), and **Add these** (one act, each item sent as the list has it with its `due_in_days`; changed after, in its own form; trimmed after the Phase 10 review from twenty number fields). A field refused is said at its row, a name kept meanwhile on another device too ("Another thing at home has that name.", review L2). Then the list (name, its state in words: "due today", "due" (due since earlier, no count of the days: review L8), "due in 3 days", "past its longest gap", "paused", "done today"; every N days; minutes) with **Done**; a name opens the item (Name, Every … days, Minutes; under **More**: At most … days and Note; **Pause** / **Resume**, **Remove**, **Save**, **Cancel**); **Add**. The budget: "About 20 of your 25 minutes a day" (or "About 30 minutes a day; your budget is 25.") with **Change** (Minutes a day, **Save budget**).
  - The phone's queue: a command sent from the device's queue now says the server's answer as a notice (a chore said while out of reach, recorded at the time it was said). Several sent at once: the last answer, then "(and N more)"; a notice's timer clears only that notice, never a later one (review L6).
- **The app** (`flow_calendar_app`): the page above arrives with the next build. The glance handed to the widget gains `home: { line } | null` (the Today line's words, only in free time) and `easy` (A1); the widget ignores both until AJ10 (Java, not built; `APP.md` §8). No chore reminder exists.

## 4k. P11: what is learned, and the last seven days (built, firm)

No model call is added, no block moves and nothing rings. What is learned is one thing, more margin before a date, so only the recommended start of dated work moves (`SCHEDULING.md` §9e); no estimate is rewritten and no plan is stored by any act of this phase or its undo (`undo.js` `PLANS_NOTHING`). Neither what is learned nor any line of the week is in any prompt (`prompt-manifest.js` `NEVER`). Plan: `docs/superpowers/plans/2026-12-18-phase-11.md`.

### 4k.1 An observation, and the statistic

An observation is **derived, never stored** (`learning.js` `observationOf`): a task whose status is `done`, finished after any Clear that covers it and before the start of the owner's day being worked out, whose earliest session not abandoned began on this version (it remembered the task's estimate, `focus_sessions.estimate_minutes`, and that nothing was done before it, `done_before_minutes = 0`), whose `done_minutes` equals the sum of its sessions' `counted_minutes` (every minute was run in a session; M1 found no task where they differ), at least 5 minutes, with no session that lapsed (one the owner never ended, at its first end or after going on by itself; review L2). Its value is `round(100 × minutes ÷ that first estimate)`; time paused, interrupted, past a session's end or reported by hand never counts. It belongs to its project and to its kind of activity, as the task is now. Reopen, undo or delete the task and the observation is gone with it. Sessions from before migration `019` have no estimate and teach nothing (no backfill).

Per group: the newest 12 by `completed_at`, at least 5; their median (of an even count the mean of the two middle values, rounded); its step `clamp(floor((median − 100) ÷ 25) × 25, 0, 200)`. There is no 3× band: the median is the exclusion. The percent rises when the step is higher, falls only when the median is a full step below it (a dead band of one step), and otherwise stays. A project with evidence is judged by itself; a task with no such project takes its kind's row. The margin in force is the larger of the stated one and the learned one; switched off, the stated one.

### 4k.2 When it takes effect

At the first tick of an owner's day at which the server runs (the tick job `learning`, after `plan` and before `nudges`; kv `learning_day`), from tasks finished before that day: a task finished at 10 AM changes nothing until the next morning. A day already worked out costs one kv read. The groups whose percent changes are **one act of Flow's own** (`actor: "system"`, class and verb `learning.adjust`, no images, `why_not: "learned"`, `reason: { day, changes: [{ scope, key, name, from, to, observed, median_x100 }] }`), offered for no undo: Clear is the way back. Its line: "More time before a date for ‘Shed repairs’: its last 6 finished tasks took about 1.6 times their estimates." (a kind: "… for admin work: the last 6 finished tasks of that kind took …"; a fall: "Less time before a date for …"; to 0: "No extra time before a date for ‘Shed repairs’ any more: its last 8 finished tasks took about what was estimated."; several: the first, then "And 2 more."). A group with evidence whose percent stays 0 gets a row as bookkeeping (no line, no revision), so it is judged by itself; so does a change that leaves the margin in force as it was (a rise to or a fall from at most the stated margin; review M1, L5): no line, and no line in the brief or the week, which say a change only when the larger of the row's and the stated margin moved. Switched off (`learning.enabled` false, the class's level `confirm`), only the day is kept. Between two such ticks no row changes except by the owner's Clear or its undo. The act moves the revision, so an open page reads Today again.

### 4k.3 Routes (full sign-in; no token reaches them)

| Route | Body | Reply |
|---|---|---|
| `GET /api/learning` | – | `{ enabled, margin_percent, day, values: [{ scope, key, name, percent, in_force, observed, median_x100, previous, changed_at, said }] }`: `day` is kv `learning_day` or `null`; `values` are the rows with at least 5 observed and a percent above 0 and, while `enabled`, above `margin_percent` (review M2: a value the owner's own margin covers is not used, so it is not listed), a project's by name, then kinds; `in_force` is `enabled && percent > margin_percent`; a row whose project is gone is left out (its row is kept, Decision 26). Reading writes nothing |
| `POST /api/learning/reset` | `{}` (everything) or `{ scope: "project" \| "context", key }` | `{ ok: true, removed, journal }`, one act of the owner's, `learning.reset`, undoable: one group's row becomes percent 0, observed 0, median 0, `since = now` (made if absent), so only tasks finished after it teach again; everything: every row so, and `("all", "")` with `since = now`. A project's Clear also clears each kind of activity of its tasks whose observations are all of that project's tasks (the kind would otherwise go on applying to them), in the same act; a kind in force that other work taught too stays, and the reply gains `said`: "More time before a date stays for admin work: it was learned from other work too." (review M3). The undo puts back every row it cleared. Its line: "Cleared what was learned for ‘Shed repairs’." (with kinds cleared too: "Cleared what was learned for ‘Shed repairs’ and admin work.") / "Cleared what was learned for admin work." / "Cleared everything learned about how long work takes." Nothing learned in that scope: `{ ok: true, removed: 0, journal: null }`, nothing written. Refused: `400 { error, code: "invalid_request", fields }` with `body`, `scope` (`required`, `invalid`) or `key` (`required`, `invalid`, `unknown`) |

The plan called the act "Forget"; it is **Clear** as built, because "forgot" is a word of the sentence rules' `NEVER` list. The undo of a Clear (a compensator) puts the rows back when no `learned` row changed since; otherwise it is refused, `409 moved_on`: "Not taken back: what was learned has changed since. Nothing was changed." Neither stores a plan.

### 4k.4 Today, why, status, `can`, the table of what Flow does by itself

- Each row of `GET /api/today` `obligations` and of `GET /api/obligations` gains `margin_percent` and, when a learned row was used and moved the start earlier, `margin_learned` (§4b.2). Its `said`, made from the stored row alone: "Flow allows 50% more time here: when this was set on Monday 14 December, the last 6 finished tasks in ‘Shed repairs’ had taken about 1.5 times their estimates." (a kind: "… the last 6 finished tasks of admin work had taken …"). The day is the owner's day it was set on (the rollover decides), with its year when that is not this year ("Tuesday 15 December 2026").
- `next_action.reason` may hold `{ term: "learned_margin", scope, name, percent, said }` directly after `past_recommended_start`; "why" and "what now" say it as their last sentence. An older page shows nothing for the term.
- `can` gains `learning: true` and `week: true`.
- `GET /api/status` gains `learning: { enabled, in_force }` (a count; no name, no number learned); a `read` token sees these two. `memory.searches` and `memory.misses` are read from kv and survive a restart (E4).
- `GET /api/autonomy` gains the class `learning.adjust`: "Allows more time before a date where finished work has kept running over its estimates", `owner_can` "Switch it", `setting: { where: "profile", key: "learning.enabled" }`, level `auto` while on, `confirm` while off.
- `GET /api/briefing?kind=morning`, on the owner's day a margin changed and while it is in force: `{ term: "learned", changes: [{ scope, key, name, from, to }], said }` ("From today Flow allows more time before a date for ‘Shed repairs’." or "… less extra time …"), the first line to give way when words run short. With nothing learned that day every brief is what it was.

### 4k.5 Two more marks on a project

Each row of `GET /api/projects` gains `focus_minutes_14d`, `done_14d` and `added_14d` (the last 14 × 24 hours by the clock) and its `marks` may hold, beside the first four and `nearly_done`, at most one of: `no_finish` (active, 300 minutes or more in focus, nothing of it done, at least one open task: "Time has gone in and nothing was finished in two weeks.", `focus_minutes`) and `growing` (at least 4 tasks added and at least twice as many as done, never beside `nearly_done`: "Growing: 6 tasks added in two weeks, 2 done.", `added`, `done`). Read when asked, never pushed. A project with only these marks is not listed among the open loops (§4h.4), as before they existed.

### 4k.6 The last seven days (`GET /api/briefing?kind=week`, `brief_week`)

The window is the 168 hours ending at the reading, `(now − 7 × 24 h, now]`: not a calendar week, so the same data read at any hour gives the same lines except for what crossed the window's edge. `200 { kind: "week", from, to, status, unknowns, lines: [{ term, …, said }], suggestion: { term, …, said } | null, spoken }`. Every line is shown by the page; `spoken` joins them in order while the whole, with the suggestion (always kept), stays under 60 words; with nothing at all: "There is nothing to say about the last seven days." It writes nothing.

| Term | Said | From |
|---|---|---|
| `week_done` | "In the last seven days: 9 tasks done, 4 of them in ‘Flow app’." (one: "one task done"; the project with most named when two or more are in it, counted by project, not by name; `project` = `{ id, name, count }`) | Tasks with `completed_at` in the window |
| `week_focus` | "About 11 hours in focus." (under an hour as it is; from an hour up to the nearest hour, with "About" when rounded) | `active_ms` of sessions not abandoned begun in the window, 15 minutes or more |
| `week_dates` | "3 dates met." / "One date met." | Tasks whose date is in the window, done at or before it. A date not met is never counted |
| `week_projects` | "‘Tax return’ is finished." ("… and ‘Shed’ are finished."; more: "and N more") | Projects `done` with `status_at` in the window |
| `week_home` | "At home: 6 things done." | Upkeep items with `last_done_at` in the window (items, each once) |
| `week_learned` | "Flow now allows more time before a date for ‘Flow app’."; after a fall "Flow now allows less extra time before a date for ‘Flow app’."; both: "… for admin work, and less extra time for ‘Flow app’." Each of `groups` carries `from` and `to`, the margin in force before and after | `learned` rows changed in the window whose change moved the margin in force (the larger of the row's and the stated one) |
| `estimate` | "This is an estimate: some of what you told Flow is not sorted yet." | As in the day's brief |

The suggestion, at most one, the first that applies (among projects: the oldest last activity, then the name): `suggest_date` (`task_id`; "‘Report’ no longer fits before its date. Open it to see what would make room."), `suggest_pause` (`project_id`; "‘Garden plan’ has not been touched for 4 weeks. You could pause it."), `suggest_finish` (`project_id`; "Time went into ‘Flow app’ and nothing in it was finished in two weeks. You could pick one task to finish."), `suggest_time` (`project_id`; "‘Garden plan’ has no time planned in the next seven days."), `overload` ("There is more to do than time to do it in."). It compares no two weeks, holds no score, streak, target or percentage, counts nothing not done and asks nothing. Not said because the data does not exist: goals, what was planned on a past day (twenty plans are kept, past blocks are not), a chore log (one date per item), how a day felt, switching (`ended_how = 'switched'` exists; not said, Decision 16).

### 4k.7 What tokens reach

| Scope | Reaches in P11 |
|---|---|
| Full sign-in | Everything |
| `say` | `POST /api/say`: `brief_week` |
| `capture` | Nothing new |
| `read` | `GET /api/status`: `learning.enabled`, `learning.in_force` |
| `notify` | Nothing new |

No token reaches `/api/learning`, `/api/learning/reset` or `/api/briefing`.

### 4k.8 How the web UI and the app use these (built)

- **The web** (`web/src`), only with `can.week === true` for the week and only where `GET /api/autonomy` lists `learning.adjust` for what is learned; against a Phase 10 or older server nothing below is shown and no request is made to `/api/learning` or with `kind=week` (W `Today.test.jsx`, `Changes.test.jsx`, `App.test.jsx`; A `learning.spec.js` "Against a server from Phase 10").
  - *Today* (`components/Today.jsx`): in the Deadlines fold a row with `margin_learned` has the server's `short` under it (the `said` of a server before review H2), and nothing more; the next action's why says the `learned_margin` sentence last. At the foot of the **opened** brief (`components/Reach.jsx` `Brief`), a quiet link **The last seven days**: opened, it reads the week each time and shows each line as a sentence and the suggestion last; `suggest_pause` has **Pause it** (`PATCH /api/projects/:id { status: "paused" }`, its line to the undo bar; then "Paused."), `suggest_date` opens the task, `suggest_finish` and `suggest_time` open the project, `overload` is plain. A line or suggestion of a term the page does not know is left out. Offline there is no brief and so no link. `/?do=week`, and `flow:open { modal: "week" }` from the phone, open Today with the brief open and the week read, and the address is cleaned; an older server opens Flow as it would.
  - *Settings → Changes → What Flow does by itself* (`components/Changes.jsx`): the row in the server's words with its switch (`PUT /api/profile { values: { "learning.enabled": … } }`; notices "Flow allows more time where work has run over." and "Flow goes by your own margin before a date."). Opening the fold reads `GET /api/learning`; under the row, only when something is learned, one line per value ("‘Shed repairs’ · 50% more time before a date · since Monday 14 January", with "· not used: switched off" when learning is off; a value not in force while it is on, which an older server lists, is not shown) and **Clear** (`POST /api/learning/reset { scope, key }`); there is no **Clear all** on the page (trimmed after the review; `{}` stays in the API). Undo comes from the undo bar, and the list is read again after it. Nothing can be typed. A `learning.adjust` line in Recent changes says "Clear it under What Flow does by itself." instead of Undo.
- **The app** (`flow_calendar_app`): the page above arrives with the next build. A launch `{ modal: "week" }` becomes `/?do=week` (A1); the plugin does not send it until AJ11 (Java, not built; `APP.md` §8). A `start` reminder the server now says earlier rings earlier with no change in the app. No notification about learning or a review exists.

## 4l. P12a: where an event is, and the way remembered for it (built, firm)

A place is an event's own location text, as its calendar or its owner wrote it; nothing is named, merged, geocoded or categorised, and no coordinate exists anywhere. A way is the owner's number: the event's own typed travel when it gave one, else the number remembered for its place, else none. Nothing is invented: a place with no remembered way gets no minutes. No model call, nudge kind, sentence of the dialog, token scope or outside service is added; no location text is in any prompt (`prompt-manifest.js` `NEVER`: "The description or place of a task or an event"). 12b (signals) is built as §4m. Plan: `docs/superpowers/plans/2026-12-19-phase-12.md`.

### 4l.1 Where an event is, and its way

- **`events.location`** (migration `020-places`): the calendar's `LOCATION`, unescaped and cleaned (control characters as spaces, whitespace collapsed, trimmed, at most 200 characters), or what the owner typed in **Where** for an event Flow owns. Stored only while `places.enabled` (profile key, default `true`); `NULL` otherwise.
- **Its key** (`places.js` `placeKey`): the cleaned text, Unicode NFKC, lower case, punctuation and spaces at either end removed. Exact equality of keys is the only match: "Mill Lane 4" is not "Mill Lane 40"; the same place written two ways is learned twice.
- **Not a place** (`isPlace` false): empty, a text holding `://` or starting `www.`, or a key of the closed list `online`, `zoom`, `teams`, `microsoft teams meeting`, `google meet`, `meet`, `webex`, `phone`, `call`, `video call`, `remote`, `home`, `tbd`, `tba`. Such an event never gets a way, a hint or **Navigate**.
- **`events.travel_set`**: `1` when the owner gave this event's travel himself (an event that had travel before `020` is marked so).
- **Every event in a reply** (`GET /api/events`, every `PATCH`/`POST` reply) gains `location`, `travel_set` and `way: { before_minutes, after_minutes, from: "own" | "place" | null, label, known }`. `travel_before_minutes` and `travel_after_minutes` stay the stored columns. `from: "place"` means the way is the place's; `known: false` means the event has a place and nothing is remembered or stated for it; `label` is the place's label when one is remembered.
- **The same place back to back:** two events at one place, both going by the remembered way, the second starting 0 to 60 minutes after the first ends, have no way between them (the first's way back and the second's way there are 0).
- A way is busy time of type `travel` in the planner's input, exactly as typed travel was (`scheduler.js` `planInput`), derived each time the input is read and never copied onto an event. All-day events and events not attended get none.

### 4l.2 Teaching: a write that states an event's travel

A write to an event **states its travel** when its body holds `travel_set: true`, or a `travel_before_minutes` or `travel_after_minutes` that differs from the stored column. An older page sends both numbers on every save; sending what is stored states nothing. `travel_set: false` gives the event back to its place (both columns 0, not stated).

| The write | The event | `places` | The reply's `place` |
|---|---|---|---|
| States travel; the event has a place; nothing remembered for it | `travel_set = 1`, the numbers | A row is made with those numbers, in the same act | `{ key, label, before_minutes, after_minutes, learned: true, also, said }`; `also`: the other events from now on at that place with nothing stated; `said`: "Flow will allow 40 minutes to get to ‘Greenway Dental’ from now on." (with no way there and a way back: "Flow will allow 30 minutes to get back from ‘Greenway Dental’ from now on."; with neither: "Flow will allow no travel time for ‘Greenway Dental’ from now on.") + " One other event now has it." / " 2 other events now have it." |
| States travel; a row exists | `travel_set = 1`, the numbers | Untouched | `{ key, label, before_minutes, after_minutes, learned: false, differs }`, and when `differs`, `offer`: "Use 45 minutes for every event at ‘Greenway Dental’", or, when the way back differs from the place's, "Use 40 minutes there and 20 back for every event at ‘Greenway Dental’" |
| States travel; no place | `travel_set = 1` | – | absent |
| Does not state travel | as it was | – | absent |
| `places.enabled` false | `location` stored as `NULL` whatever was sent | never written | absent |

`location` is accepted on `POST /api/events` and on `PATCH` of a one-off event Flow owns; a repeat and its occurrences keep none; on an imported event it is refused ("Synced events are managed by their calendar feed"), while `travel_*` and `travel_set` are accepted there. The same statement sent twice teaches once; a stale `version` is `409` and teaches nothing. The undo of the act that taught takes the place back (an imported event's travel write is recorded without images and cannot be undone, as before). A sync never clears an event's stated travel, whatever it does to the event's location (respelled, relocated, filled in, added or dropped): the calendar knows nothing of the owner's number.

### 4l.3 Routes (full sign-in; no token reaches them; a place's text is never in a path)

| Route | Request | Answer |
|---|---|---|
| `GET /api/places` | – | `{ enabled, places: [{ key, label, before_minutes, after_minutes, updated_at, events_ahead }] }`, by label. Reads only |
| `PUT /api/places` | `{ key, before_minutes, after_minutes }` (whole minutes 0–240) | One act `place.set` ("A remembered way there changed"), undoable, and one replan (reason `place.changed`): `{ place, changed_events, schedule, journal }`. The same numbers: nothing written, `journal: null`. Unknown key: `404 not_found`. Refused: `400 invalid_request` with `fields` (`key`, `before_minutes`, `after_minutes`) |
| `POST /api/places/clear` | `{ key }`, `{ all: true }` or `{ all: true, locations: true }` | One act `place.clear` recorded without images (`why_not: "cleared"`): it cannot be taken back. Lines: "Cleared a remembered way there" / "Cleared every remembered way there" / "Cleared every remembered way there and where events are". Every image of a removed place is deleted from `journal_changes` (a line left with none is no longer undoable); with `locations`, every `events.location` becomes `NULL`, the `location` key is removed from every event image, and `places.enabled` becomes `false`. Then one replan. `{ ok: true, removed, schedule, journal }`, and for `{ key }` `changed_events` (the events ahead at that place with nothing stated, which went by it); nothing to clear: `{ ok: true, removed: 0, journal: null }`. Refused: `400 invalid_request` |

**The switch.** Off always clears. `PUT /api/profile { values: { "places.enabled": false } }`, when places were kept, stops storing and, in the same request and transaction, does what `POST /api/places/clear { all: true, locations: true }` does (the same act and line, and its replan); off when already off clears nothing. The page's switch sends `POST /api/places/clear { all: true, locations: true }` after asking (Decision 13). On again: `PUT /api/profile { values: { "places.enabled": true } }`; the next sync stores locations again.

### 4l.4 Today, status, `can`, the nudge, why

- `GET /api/today` `next_commitment` gains `location` (the text; only for a place, while places are kept), `way: { minutes, from, label }` (`minutes`: the way there, as `leave_at` was worked out from the busy travel) and `way_unknown: true` when the event has a place, nothing remembered and nothing stated.
- `can` gains `places: true`.
- `GET /api/status` gains `places: { enabled, known }` (a count; no text). A `read` token sees these two.
- A `leave` nudge whose way there is the remembered one carries `remembered: true` on its `leave_by` term (added where the wanted rows are stored, `nudge-store.js`; `nudges.js` is not edited). Its level, due time, key and expiry are those of the same way typed. Its detail: "‘Dentist’ at 3 PM. Leave by 2:20 PM, as last time." Title and body are unchanged; no place is named.
- `GET /api/explain?type=nudge` for such a row adds: "The way there is 40 minutes, as you gave it the last time for this place."

### 4l.5 What tokens reach

| Scope | Reaches in 12a |
|---|---|
| Full sign-in | Everything |
| `say` | Nothing new. An answer that says a time to leave uses the remembered way; none holds a location |
| `capture`, `notify`, `signals` | Nothing new (`signals` still reaches nothing) |
| `read` | `GET /api/status`: `places.enabled`, `places.known` |

No location text is in any nudge's title, body or detail (so not Home Assistant, a relay, a speaker or a lock screen), a journal line, a brief, `GET /api/status`, `/api/schedule`, `/api/revision`, the published ICS feed (`/api/feed/:token` writes no `LOCATION`), a buddy's payload or a log line.

### 4l.6 How the web UI and the app use these (built)

- **The web** (`web/src`), only with `can.places === true`; against a Phase 11 or older server nothing below is shown, no request is made to `/api/places`, and the event form sends what it sent (W `EventProjectModals.test.jsx`, `Today.test.jsx`, `Settings.test.jsx`, `App.test.jsx`; A `travel.spec.js` "Against a server from Phase 11").
  - *The event forms* (`components/Modals.jsx`): an imported event's travel form shows its location as a plain line; an event going by its place's way shows those numbers as the two fields' placeholders with "As last time for ‘Greenway Dental’. Type a number to use another for this event."; an event with its own way and a remembered place has **Use the remembered way** (`travel_set: false`, sent at once), on an imported event's form and on Flow's own. The travel fields are sent only when the owner changed one, with `travel_set: true` (an empty field stands for the remembered number; on an event not going by its place, an empty field is 0, so a "0" emptied states nothing); **None needed** (shown only while the event's way is not known, `way.known: false`) states 0 and 0. An imported event saved untouched sends nothing. After a save whose reply has `place.said` or `place.offer`, the form shows the server's sentence, or its offer as a link that puts the event's numbers on the place (`PUT /api/places`), with **Done**; the undo line offers what can be taken back. After a save that taught a place (`place.learned`) it also offers **Only this event**, `POST /api/places/clear { key }`: the place is cleared for good and the event keeps its own number. This is how a teaching from an imported event (whose travel write cannot be undone) is taken back. On the Changes page a line with `why_not: "cleared"` says "Cleared for good, so it cannot be taken back.", and an imported event's travel line (`why_not: "calendar"`) says that the event belongs to its calendar and that a way there it taught can be cleared under Settings, Ways there. An event made in Flow has one optional field, **Where**, under **More**, with the remembered places' labels as suggestions; never for a repeat.
  - *Today* (`components/Today.jsx`): the next commitment's "leave by" says "(40 min, as last time)" only when its way is the place's and above 0; while its place has no number (`way_unknown`) one quiet link, **Add the way there**, opens that event's travel form (not offline); with a `location` on a host that can hand it to a maps app (`platform.navigate`: the app's shell, or a browser on Android), a link **Navigate**, `geo:0,0?q=<the text, encoded>`. Never in a notification. The calendar's tooltip of an event reads its `way`.
  - *Settings → Ways there* (`components/Settings.jsx`): "Flow remembers how long it takes to get to a place the first time you say. None so far.", or one line per place with its label, two minute fields saved once when focus leaves the line (`PUT /api/places`; an emptied field changes nothing) and **Clear**, after which a status line says "Cleared. 2 events ahead no longer have a way there." (from the reply's `changed_events`; "Cleared." when a server does not say); with two or more, **Clear all**, which asks first ("This removes all 3 remembered ways. It cannot be undone."). A clear is not undoable (an owner decision, `ROADMAP.md`). One checkbox, "Keep where my events are": off asks once ("This removes every stored location and remembered way. It cannot be undone.") and posts `POST /api/places/clear { all: true, locations: true }`; on puts `places.enabled` back. There is no **Add**. Read again after an undo.
- **The app** (`flow_calendar_app`): the page above arrives with the next build; the shell sets `platform.navigate` (A1). Whether its WebView hands a `geo:` link to Android's app chooser was not seen (no device, no JDK); AJ12 (Java, not built) is the fix if it does not (`APP.md` §8). The phone's alarms follow the server's waiting list, so a time to leave from a remembered way rings with no change in the app.

## 4m. P12b: signals (built, firm)

Home Assistant pushes a few current readings; Flow never polls. A reading is one row per key from a closed list of five, believed for 12 hours after it was last heard, and read by exactly two things: the day is started when two different devices say the owner is up (day shape on), and the speaker stays quiet while a fresh reading says nobody is home. No history, no classification, no model call, no nudge kind, no new sentence; no reading, key or presence is in any prompt (`prompt-manifest.js` `NEVER`: "Where you are and what sensors said"). Plan: `docs/superpowers/plans/2026-12-20-phase-12b.md`.

### 4m.1 Keys (closed; anything else refuses the whole request)

| Key | Values | Says the owner is up | Device |
|---|---|---|---|
| `presence.home` | `home`, `away` | never (being home is not being up) | – |
| `bed.occupied` | `on`, `off` | a change to `off` | bed |
| `phone.charging` | `on`, `off` | a change to `off` | phone |
| `phone.active` | `on`, `off` | a change to `on` | phone |
| `computer.active` | `on`, `off` | a change to `on` | computer |

The phone's two keys are one device. Constants (`signals.js`): a reading is believed 12 hours after it was last heard (`SIGNAL_TTL_MS`, every key; there is no `ttl_seconds`); a row is deleted by the hourly job once it is 7 days past that (`KEPT_AFTER_MS`; until then it is believed for nothing, and kept only so that the key's next value is known to be a change); two changes agree within 20 minutes (`AGREE_MS`); a sender's clock may run 2 minutes ahead (`AHEAD_MS`); the waking hours run from 90 minutes before the profile's night ends to 6 hours after (`WAKE_BEFORE_MS`, `WAKE_AFTER_MS`); at most 20 entries a request.

### 4m.2 Routes

| Route | Who | Request | Answer |
|---|---|---|---|
| `POST /api/signals` | scope `signals`; a full sign-in | `{ signals: [{ key, value, observed_at? }], dry? }`: 1 to 20 entries; `observed_at` whole milliseconds since 1970 (default: when it arrives) | `200 { ok: true, accepted, ignored }` (with `dry: true` echoed when sent) and nothing else: no reading, no day, no plan. `400 { error, code: "invalid_request", fields }` naming every mistake: an unknown field (`unknown`); a key not in the list (`signals.<i>.key: "unknown"`); a value not the key's (`signals.<i>.value: "invalid"`); a key twice (`duplicate`); an `observed_at` that is not a whole number (`invalid`) or is below 10¹² (`"milliseconds expected"`: a time in seconds); none or more than 20 (`signals: "out of range"`). A refused request stores nothing. `dry: true` checks and counts as it would and stores and judges nothing |
| `GET /api/signals` | full sign-in only | – | `{ readings: [{ key, value, since, observed_at, expires_at, fresh, doubted, from, said }] }` in the key order above; `from` is the token's name, "this page" for a full sign-in, or "a token no longer kept"; `said` is the server's sentence ("Out of bed since 7:40 AM"; on another date "since Tue 6:40 PM"). Empty list when none |
| `POST /api/signals/doubt` | full sign-in only | `{ key }` | `{ ok: true, reading }` with `doubted: true`: the reading is not believed until its value next changes (a refresh keeps the doubt). `404 not_found` for a key with no row; `400 invalid_request` for a key not in the list. No journal line |
| `POST /api/signals/clear` | full sign-in only | `{}` | `{ ok: true, removed }`: every row deleted, then the write-ahead log emptied (`wal_checkpoint(TRUNCATE)`; `secure_delete` overwrites freed pages) |

None of the four leaves a journal line: a reading is not the owner's data and keeps no image.

**Storing one accepted entry** (`signals.js` `store`; a request's entries are applied in key order, so any order of a batch gives the same rows):

| The entry | What happens | Counted |
|---|---|---|
| `observed_at` more than 2 minutes after now | Nothing | `ignored` |
| A row exists and `observed_at` is not after its `observed_at` | Nothing (a replay, or out of order) | `ignored` |
| No row | Insert: `since = observed_at`, not a change, not doubted (a first reading) | `accepted` |
| The same value | A refresh: `observed_at`, `expires_at`, the sender; `since`, whether it was a change, and a doubt are kept | `accepted` |
| The other value | A change: the value, `since = observed_at`, a change, the doubt lifted | `accepted` |

**Fresh** means not past `expires_at` and not doubted. A doubt lives on the row: a doubted reading that is pruned (a week past its expiry) or cleared is gone with its doubt, and comes back believed at its next reading.

### 4m.3 The day started from two devices (`day.start_signals`)

Judged after the entries of a request that is not `dry` are stored, and at no other moment (never on a tick, a read, a refresh, a replay or a first reading). The day is started when all hold: `signals.start_day` (profile, default `true`) and day shape are on; two readings of different devices each changed to their "up" value, fresh, not doubted, within 20 minutes of each other and within the last 20 minutes (or up to 2 minutes ahead); their moment (the later change, or now when that is ahead) inside the waking hours of its owner-day; that day not started, and not started once by readings (kv `signals_start_day`, which is not journaled, so an undone sensor start stays undone that day). Then, in one transaction, the owner's own start (`startMyDay`) with `source: "signals"`, as the system, under the class `day.start_signals`, the reason naming the two keys and no value. The journal line: "Day started at 7:42 AM, from two signals", undoable as any start. No sound, no nudge, no notification. The token's reply is the same two counts whether or not a day started. When planning the start fails, the start is rolled back whole (no day row, no kv, no journal line), the readings stay stored, the reply is still the two counts, and the server logs one line that names no key or value.

- **The owner outranks it.** `POST /api/day/start` (button, widget, shortcut) or "good morning" on a day two devices started replaces their start (time and source) and answers `{ …, already_started: false, replaced: true }`, planned as a first start. A day the owner started is never touched by a reading. `POST /api/day/start` refuses `source: "signals"` (`400`, `fields.source: "invalid"`).
- `GET /api/day`: a day whose `start_source` is `signals` gains `start_undo: "<journal id>"` while that start's line can still be taken back; absent otherwise.
- `GET /api/autonomy` gains `{ class: "day.start_signals", does: "Starts the day when two of your devices say you are up", owner_can: "Switch it", setting: { where: "profile", key: "signals.start_day" } }`, `auto` while on, `confirm` while off. Turning it off stops starts and keeps the readings (they still quiet the speaker); no plan is made.

### 4m.4 The speaker, status, `can`

- The speaker of §5.4 of `HOME_ASSISTANT.md` is not asked while `presence.home` is freshly `away`. The nudge still goes to Home Assistant for the phone with its level and words unchanged. A stale or doubted reading, `home`, or none: spoken as before.
- `GET /api/status` gains `signals: { fresh, stale }` (two counts; no key, no value). A `read` token sees these two.
- `GET /api/today` `can` gains `signals: true`.

### 4m.5 What tokens reach

| Scope | Reaches in 12b |
|---|---|
| Full sign-in | Everything |
| `signals` | `POST /api/signals` and nothing else |
| `say`, `capture`, `notify` | Nothing new; none reaches any `/api/signals*` route |
| `read` | `GET /api/status`: `signals.fresh`, `signals.stale` |

A reading's value appears only in the `signals` table and in `GET /api/signals` (and the Settings list that reads it). Key names, never a value, appear in the journal reason of a day two devices started. Nothing else holds either: no log line, journal summary, nudge, brief, spoken answer, published feed, buddy payload, prompt or reply to a token (component `signals.test.js`, SG8).

### 4m.6 How the web UI and the app use these (built)

- **The web** (`web/src`), only with `can.signals === true`; against an older server nothing below is shown and no request is made to `/api/signals` (W `Settings.test.jsx`, `Today.test.jsx`, `App.test.jsx`; A `signals.spec.js` "Against the 12a server").
  - *Settings → Home Assistant and other voice devices* (`components/Settings.jsx`): with at least one reading, **What Flow knows right now**: one line per reading, the server's `said` and "· from ‘Kitchen display’" ("· from this page" for the page's own), and when Flow goes by nothing "· not heard for 13 hours, so Flow goes by nothing" or, doubted, "· you said this is wrong; Flow goes by nothing until it changes"; **That's wrong** on a line not doubted (`POST /api/signals/doubt`); under the list "Two of bed, phone and computer within 20 minutes start your day. Away keeps the speaker quiet." and one **Clear**, which asks first ("This removes what your sensors told Flow. Flow follows each one from its next change.") and posts `POST /api/signals/clear`. No field, no switch, no **Add**. With no reading: nothing, and nothing but the one read.
  - *Today* (`components/Today.jsx`): on a day whose `start_source` is `signals`, where the start button was, one quiet line "Day started at 7:42 AM, from two signals" (the sentence alone is the live region, `role="status"`) with **Undo** beside it while `start_undo` is present (`POST /api/journal/:id/undo`, then the day is read again and the button is back).
  - *The launch link and the widget* (`platform.launch` `start-day`, `App.jsx`): also start a day two devices started (the owner's start replaces theirs). The visible button stays hidden once any start exists.
  - *Changes → What Flow does by itself* (`components/Changes.jsx`): the row above with its switch, which says "Flow starts your day when two of your devices say you are up" on and "Flow leaves starting your day to you" off.
- **The app** (`flow_calendar_app`): the page above arrives with the next build; nothing native changes. The app sends no reading: Home Assistant's companion app is the sensor (`APP.md` §4).

---

## 4n. P14a: the daily copy, the export, and the server's edges (built, firm)

No schema change. Everything here is additive; a client ignores what it does not know.

### 4n.1 New: `GET /api/export` (everything of the owner's in one file)

A full sign-in only: no token scope lists it, so every integration token gets `403`, and no credential `401`. It writes nothing.

`200`, `Content-Type: application/json`, `Content-Disposition: attachment; filename="flow-export-<day>.json"` (`<day>` the server's local date), `Cache-Control: no-store`, `Cross-Origin-Resource-Policy: same-origin`, `X-Content-Type-Options: nosniff`, no CORS header. The body:

```json
{ "flow_export": 1, "schema_version": 21, "exported_at": 1898931600000, "zone": "Europe/Paris",
  "tables": { "tasks": [ { "id": "…", "title": "…" } ], "capture_items": [ { "capture_id": "…", "entity_id": "…" } ] },
  "left_out": [ { "table": "calendar_sources", "column": "password", "why": "…" }, { "table": "sessions", "why": "…" } ] }
```

- `tables` holds every row of each exported table as stored (JSON columns stay text), in the order written. Whole: `tasks`, `projects`, `checkpoints`, `events`, `event_series`, `series_exceptions`, `captures`, `capture_items`, `memories`, `upkeep_items`, `day_energy`, `places`, `learned`, `focus_sessions`, `schedule_blocks`, `profile`, `day_profiles`, `availability_windows`, `weekday_profiles`, `day_overrides`, `day_windows`, `day_state`, `transition_costs`, `journal`, `nudges`, `signals`. A thought and what it became are linked: `capture_items.entity_id` is the task's (or event's) id.
- Without some columns: `calendar_sources` without `url`, `username`, `password` (a feed's address is often itself the secret) and `last_error` (it can quote the address); `buddies` without `secret`; `api_tokens` without `hash`. `settings`: the row `app` only (the settings as stored; the addresses of your model, Whisper and Home Assistant are in it as you typed them); the feed token, the password check, the Home Assistant token and the seed flag are left out.
- Left out whole, each with its sentence in `left_out`: `sessions`, `kv`, `plans`, `journal_changes`, `journal_open`, `nudge_deliveries`, `pushed_blocks`, `notifications`, `schema_migrations`.
- One reading: every table is read in one transaction. Two requests give two equal files but for `exported_at`. The file is read and written at once while the server waits: measured on made-up rows, about 8.4 ms and 20 MB of memory per MB of database (a 26 MB database: about 220–245 ms and 520 MB), so it passes 300 ms at about 36 MB. It cannot be loaded back (D8); to move or restore Flow, use a copy (README, Restore).

### 4n.2 Changed: `GET /api/status` gains `database`

```json
"database": { "bytes": 1761280, "backup": { "last_at": 1898931600000, "ok": true, "kept": 7, "failing_since": null } }
```

`bytes` is the database's pages times their size; from 64 MB (`DB_SIZE_BYTES`, the `db_size` reading) the daily check reads only the copy's header. `backup` is the last attempt at the day's copy: `last_at` when it was tried (`null` before the first), `ok` whether it was written and checked (`null` before the first), `kept` how many daily copies were in `backups/` then, `failing_since` (added by the 14a fix pass; absent on a server before it) while `ok` is `false` the owner's day (`"YYYY-MM-DD"`) of the first failed attempt since the last copy written, else `null` (a failure stored before the field existed gives its own day). A failed copy also leaves one message in the list of messages, once until a copy is written: "Flow could not write today's copy of its database. Your data is as it was. Check the room on the disk." (level `warning`).

### 4n.3 Changed: a reading that arrived long after it changed carries `late_minutes`

In `GET /api/signals` (§4m.2), a reading received 20 minutes or more (`AGREE_MS`) after its `observed_at` carries `late_minutes`: whole minutes between the two. A reading received sooner carries no such key. Nothing is stored for it, and nothing Flow does by itself depends on it.

### 4n.4 Changed: a write from another website is refused (`403 cross_site`)

On every route below `/api`, also when Flow has no sign-in, a request that a browser could send from another site without asking first is refused before its body is read:

```json
403 { "error": "Invalid request origin", "code": "cross_site" }
```

That is a write (not `GET`, `HEAD` or `OPTIONS`) that carries an `Origin` header and whose `Content-Type` is a form (`application/x-www-form-urlencoded`, `multipart/form-data`), `text/plain`, or missing. The origin is never compared with the host, so a reverse proxy cannot lock the owner out. Flow's page (JSON), the voice upload (an audio type), the Android app, Home Assistant and command-line tools (no `Origin`) are not affected.

### 4n.5 Changed: `GET /api/today` `can` gains `export: true`

A client shows the download of §4n.1 only with `can.export`; an older server sends no such key.

### 4n.6 How the web UI and the app use these

Not yet (14b): Settings → Your data with **Download my data**, and the line of a late reading. The Android app does not show the export (D21).

## 5. P5–P8: freedom, focus, coaching, portfolio (provisional)

All return the envelope when called by voice surfaces; the UI reads the structured part.

| Phase | Endpoint | Request | Structured result |
|---|---|---|---|
| P5 | `GET /api/today` | Built: §4b.1 | `coaching` and `can.nudges` are built (§4e.3); the session is `session` and `current.session_id` (§4d.3) |
| P5 | `GET /api/obligations` | Built: §4b.2 | – |
| P5 | `GET /api/freedom/check` (was a POST) | Built: §4b.3 | – |
| P5 | `GET /api/explain` | Built: §4b.4; `type=nudge` and `type=issue` built in 7a (§4e.3); journal `sources` are not built | – |

`POST /api/schedule/what-if { busy, remove_task_ids }` is not built: one check (§4b.3) covers every question of `SCHEDULING.md` §9, and P6 calls the same function when it acts on an answer.
| P6b | `POST /api/focus/start` | Built: §4d.2 (`{ task_id?, minutes?, since?, force? }`; the reply names `consequences` instead of `schedule_changes`) | – |
| P6b | `POST /api/focus/extend` (was `/api/focus/:id/extend`: there is at most one open session) | Built: §4d.2 (`{ minutes?, force?, session_id?, until? }`; `200` either way, `ok: false` with `stop`, `late` and `largest` when it does not fit) | – |
| P6b | `POST /api/focus/pause`, `/resume`, `/interrupt`, `/stop`, `/complete`, `/abandon` (was `/api/focus/:id/…`) | Built: §4d.2 (`{ session_id? }`; `stop` is new) | – |
| P6a | `POST /api/day/reset` | Built: §4c.4 (body `{}`; the reply names `moved`, `later_minutes`, `short` and `journal` instead of `moved_to_later_days`, `issues`, `journal_id`) | – |
| P6a | `GET /api/journal?limit=&before=&entity=`, `GET /api/journal/:id` | Built: §4c.2 (`{ entries, more }`) | – |
| P6a | `POST /api/journal/:id/undo` | Built: §4c.2 (`409` with `code`: `already_undone`, `not_undoable`, `too_old`, `moved_on`) | – |
| P6a | `POST /api/freedom/take`, `GET /api/autonomy` | Built: §4c.5, §4c.6 | – |
| P7 | `GET /api/notifications/pending` | Built as `GET /api/nudges/pending` (§4e.2; full sign-in in 7a) | – |
| P7 | `POST /api/notifications/:id/ack` | Built as `POST /api/nudges/answer` with `{ id, verb }` (§4e.2; verbs `start`, `done`, `ack`, `not_now`, `let_slip`; a token's routes are matched exactly, so the id is in the body; full sign-in in 7a) | – |
| P7 | `POST /api/notifications/ack-action` | Built as `POST /api/nudges/answer` with `{ action: "FLOW_START_<id>" }` (§4e.2) | – |
| P7 | `GET /api/briefing?kind=morning|evening` | Not built in 7a (planned for 7b; still provisional) | Envelope with `spoken` and a structured summary |
| P8 | Goals: `/api/goals` | Not built (Decision 14: no goals table; a project's note says why) | – |
| P8 | Milestones: `/api/projects/:id/milestones` | Not built (8b Decision 18: the next task, the last note and "done when" stand in; "nearly done" is a mark, §4h.2) | – |
| P8 | Checkpoints: `/api/projects/:id/checkpoints` | Built as `GET/POST /api/checkpoints`, `PATCH/DELETE /api/checkpoints/:id` (§4g.4): the subject in the query or the body | – |
| P8 | `POST /api/projects/:id/activate` `{ replace_id?, override? }` | Built as `PATCH /api/projects/:id { status: "active", instead?, force? }` (§4g.2, §4g.3): `409 over_limit` with the facts, and nothing written | – |
| P8 | `GET /api/projects/:id/resume` | Built as `GET /api/resume?task_id=\|project_id=` → `{ resume }` (§4g.4) | – |
| P8 | `GET /api/open-loops` | Built as §4h.4: `{ at, complete, unknowns, groups, homes, said }`; the lists named here are `groups` by `kind` (`dates`, `unplaced`, `no_room`, `waiting`, `inbox`, `projects`), each with its count and at most five items; there is no list of decisions: a question kept in the inbox is listed under `inbox` | – |
| P8 | Waiting and delegated items | Built as four fields of a task (§4h.1) and the follow-up nudge (§4h.3); no table, no ordering in the planner | – |
| P8 | Project detectors | Built as `marks` on each row of `GET /api/projects` (§4h.2): four of six; no nudge | – |

---

## 6. P9–P12 (provisional)

| Phase | Endpoint | Notes |
|---|---|---|
| P9 | `GET /api/conversations`, `GET /api/conversations/:id` | Not built (9a: one owner has one thread; the context is one value in `kv`, §3 point 6g). `conversation_id` stays `null` |
| P9 | `POST /api/say` with `conversation_id` | Not built: a question asked is answered by the next sentence on any device (§1.3 `follow_up`); `only: "command"` is built (§3 point 7a) |
| P9 | `POST /api/approvals/:id` | Not built: nothing is deleted by voice or by a model, so there is nothing to approve; forgetting for good needs a second press in the page |
| P9 | `GET/POST/PATCH/DELETE /api/memories`, `GET /api/memories/search?q=` | Built as §4i.2: search is `GET /api/memories?q=`; no `status` (a memory is present or deleted); `DELETE` is the owner's tap, `?forget=1` the second one |
| P9 (9b, not built) | A proposed short list of next steps for a project; the dialog's draft on the server | Outlined in the phase plan; fixed after 9a is reviewed |
| P10 | `GET/POST/PATCH/DELETE /api/maintenance`, `POST /api/maintenance/:id/done` | Built as `/api/upkeep` and `/api/upkeep/:id/done` (§4j.2): a second done on the same day of the owner writes nothing |
| P10 | `POST /api/day/energy` | Built as §4j.3: `{ level: "low" \| "normal" }`; no "high", no note |
| P11 | `GET /api/learning`, `POST /api/learning/reset` | Built as §4k.3. `PATCH /api/learning/:key` is not built: one switch (`learning.enabled`) and Clear, no switch per value and no editable number (`ARCHITECTURE.md` §12 item 59) |
| P11 | `GET /api/review?kind=weekly` | Built as `GET /api/briefing?kind=week` (§4k.6): the last 168 hours, read when asked, never pushed or stored |
| P12 | `GET/POST/PATCH/DELETE /api/locations`, `PUT /api/travel-estimates` | Built differently as §4l (12a): no locations list and no travel table; a place is an event's own location text, and `GET/PUT /api/places`, `POST /api/places/clear` hold one remembered way per place (`ARCHITECTURE.md` §12 items 65–67) |
| P12 (12b) | `POST /api/signals`, `GET /api/signals`, `POST /api/signals/doubt`, `POST /api/signals/clear` | Built as §4m: five keys (no `motion.home`, `ARCHITECTURE.md` §12 item 81), one expiry of 12 hours for every key and no `ttl_seconds` (item 83) |
| P12 | `GET /api/activity`, `PATCH /api/activity/:id` | Not built (item 72): no activity log or classification; 12b's list of what Flow believes, each line with **That's wrong**, stands in |
| P13 | none | No route, field or sentence is added or changed. What would reopen each parked item is read by `server/scripts/triggers.mjs` from a copy of the database, not by a route (`ARCHITECTURE.md` §12 item 89) |
| P14 | `GET /api/export` | Database copy plus JSON |

---

## 7. Deprecations

| Endpoint | Plan |
|---|---|
| `POST /api/ai/task` | Removed (9b, B3): no page or app source calls it since 2026-12-03, but an app build from before then may, so the route stays and answers `410 { error: "This version of Flow no longer drafts a task this way. Use the dialog, or update the app.", code: "gone" }` without calling the model. Its prompt is gone; a test fails if any call of the model sends a prompt the manifest (`prompt-manifest.js`) lacks |
| `POST /api/ai/assist` | Kept: the dialog asks the rule first (§3 point 7a) and then this. After the 9a review (B2, reduced): a draft's `spoken` is made by the server from the draft ("I'll add the task “Write deck” in “Launch”, due on Thursday at 5 PM. Check it and save.", "I'll add “Gym” tomorrow at 7 AM, repeating. Check it and save.", "I'll change “Dentist”. Check it and save."), never the model's own sentence; an `answer` of the model carries `from: "model"` and is said "The model's reading, not checked: …", and the dialog shows that line above it (an older server's answer is shown as before). Decision 20 (which event a change may touch) is not built |
| `GET /api/schedule` replanning as a side effect | Removed in P3; no client depends on the side effect, only on a fresh answer, which the tick and write-time replans provide |
