# API contracts for new and changed endpoints

Existing endpoints are documented in `README.md` and stay as they are unless listed under "Changed". Contracts marked **firm** are implemented by the named phase's plan exactly as written. Contracts marked **provisional** fix the shape and intent; the phase's own plan may refine field names and must then update this file.

All paths are under `/api`. JSON in and out. Times are epoch milliseconds unless a field name ends in `_day` (`YYYY-MM-DD`, in the planning time zone).

## 1. Conventions

### 1.1 Authentication and scopes

| Credential | Sent as | Scope |
|---|---|---|
| Session token (password login from P2, or app OIDC session) | `x-auth-token` | Full |
| Browser OIDC session | Cookie, with the existing origin check on writes | Full |
| Integration token (P2) | `Authorization: Bearer flow_…` | Only the scopes granted to the token |
| No authentication configured | – | Full (existing behaviour) |

Scopes: `capture` (create captures), `say` (natural-language endpoint; implies `capture`), `read` (plan, today, status), `signals` (post sensor readings), `notify` (acknowledge notifications). An integration token never has access to settings, tokens, memories, or deletion of anything. A token used outside its scopes gets `403`.

Until P2 there are no integration tokens; new P1 endpoints use the existing check (`server/src/index.js:85-98`).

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
| `schedule_changes` | From P3; summarises the replan caused by this request |
| `follow_up` | `{ "question": "…", "expects": "text" }` when the server needs an answer to proceed; the client replies on the same endpoint with `conversation_id` |
| `warnings` | Strings such as "The AI model is unavailable; I'll sort this later." |
| `approval_required` | `{ "id": "…", "summary": "…", "expires_at": … }` when an action needs explicit confirmation; nothing was written for that action |

### 1.4 Idempotency

- Any `POST` that creates something accepts `Idempotency-Key: <string up to 200 characters>` (or `idempotency_key` in the body, for clients that cannot set headers).
- The first request with a key is processed and its outcome is tied to the key. A repeat with the same key returns the original outcome with status `200` and `duplicate: true`; nothing is created again. The body of the repeat is ignored.
- Keys are remembered for as long as the row they created exists (captures keep theirs permanently, with a unique index).
- Captures additionally detect accidental repeats without a key: identical text from the same source within 120 seconds is treated as a duplicate.
- From P3, `PATCH` on tasks and events is safe to repeat because of `version` (§4.2).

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
| `source` | Optional: `app`, `voice`, `share`, `assist_fallback`, `offline`, `api` (default `api`). Anything else is `400` |
| `idempotency_key` | Optional; header `Idempotency-Key` takes precedence |
| `wait_ms` | Optional integer 0–8000, default 0. How long to wait for interpretation before answering |
| `captured_at` | Optional: when the words were said, in milliseconds since 1970, for a capture a device kept while it could not send it. A whole number, at most five minutes ahead of the server's clock and at most a year old; anything else is `400`. Stored as the capture's `created_at`; relative dates ("tomorrow") are read from this time, in the planning time zone. Without it, the time the request arrives |

Behaviour, in this order:

1. Validate. Look up the idempotency key, then the 120-second duplicate rule. A duplicate returns `200` with the existing capture and `duplicate: true`.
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

When every kept item is of one kind other than `task`, `spoken` names it ("kept 1 idea"); otherwise, and for clear tasks kept in the inbox because `capture.autoCreateTasks` is off, it says "item" ("Saved. I kept 1 item in your inbox.").

Browsers and the app may send the `Idempotency-Key` header cross-origin (it is listed in `Access-Control-Allow-Headers`).

### `GET /api/captures`

Query: `limit` (1–200, default 50), `status` (optional filter).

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

Later phases add keys (`plan`, `notifications`, `integrations`). Clients must ignore unknown keys.

### Settings addition

`GET /api/settings` and `PUT /api/settings` gain `capture: { "autoCreateTasks": true }`. Only `true` or `false` changes it; any other value is ignored.

---

## 3. P2: voice front door and tokens (firm for shapes, provisional for intent list)

### `POST /api/say`

The single natural-language entry point for Home Assistant and any other voice surface. Scope `say`.

Request: `{ "text": "what should I do next", "source": "home_assistant", "device": "phone", "conversation_id": null, "idempotency_key": "…", "wait_ms": 5000 }`.

Behaviour:

1. Store the text as a capture (so nothing said is ever lost, and every command is traceable).
2. Try the deterministic intent table. On a match, run it, mark the capture `kind = 'command'`, and answer.
3. Otherwise interpret as a capture, exactly as `POST /api/capture`.
4. From P9, questions and change requests that extraction identifies go to the assistant, with `conversation_id` continuity.

Response: the envelope. `results[].type` may also be `answer` (`{ "type": "answer", "action": "found", "topic": "plan_today" }`).

Intents available by phase:

| Phase | Utterances (patterns, not exact strings) | Service called |
|---|---|---|
| P2 | "what's my plan today", "what's next" | Stored plan summary |
| P4 | "I'm awake", "good morning" | Day start |
| P5 | "what should I do next/now", "how long can I keep working", "do I have time to/for …", "why are you recommending this" | Next action, freedom, what-if, explanation |
| P6 | "give me another hour/N minutes", "I'm starting/stopping/pausing …", "reset/reorganise my day", "clear my evening", "undo that" | Focus sessions, reset, undo |
| P7 | "snooze that", "got it" (acknowledge latest) | Notification acknowledgement |
| P8 | "what am I forgetting", "save my progress …", "what projects should I finish", "am I taking on too much" | Open loops, checkpoint, portfolio review |
| P10 | "I cleaned the …", "I'm tired", "I want something easy" | Maintenance log, energy state |
| P12 | "I'm heading home", "I'm at the office" | Location declaration |

### Tokens

| Endpoint | Auth | Request | Response |
|---|---|---|---|
| `GET /api/tokens` | Full | – | `[{ id, name, scopes, created_at, last_used_at, revoked_at }]` (never the secret) |
| `POST /api/tokens` | Full | `{ name, scopes: ["say","read"] }` | `{ id, name, scopes, created_at, token: "flow_…" }`; the token is shown once. `400` with `fields` for a bad name or scope; `400` on an open server (no authentication configured) |
| `DELETE /api/tokens/:id` | Full | – | `{ ok: true }` (revokes; revoking again keeps the first time); `404 { error: "Token not found", code: "not_found" }` for an unknown id |

### Changed in P2

| Endpoint | Change | Compatibility |
|---|---|---|
| `POST /api/auth/login` | `token` in the response is a random session token, not the password | Clients holding the old value get `401` once and sign in again |
| `POST /api/auth/logout` | Available in password mode as well | Additive |
| `GET /api/buddies` | `secret` omitted | The UI shows the secret only when the buddy is created |
| Any `/api` route, errors no handler answers (a body that is not valid JSON, an unexpected failure) | `{ "error": "The request could not be read", "code": "invalid_request" }` with the original 4xx, or `{ "error": "Something went wrong", "code": "internal" }` with 500, instead of Express's HTML page. The request body is never repeated or logged. On `/api/say` the reply also has `spoken` | Clients that read `error` keep working |

---

## 4. P3: schedule (firm for the changed read, provisional for the rest)

### 4.1 Changed: `GET /api/schedule`

No longer replans. Returns the stored plan with additional fields:

```json
{ "blocks": [ { "id": "…", "task_id": "…", "start_ts": 0, "end_ts": 0, "seq": 0, "kind": "task", "locked": 0, "status": "planned" } ],
  "health": { "<taskId>": { "unscheduledMinutes": 0, "atRisk": false, "missesDeadline": false } },
  "generatedAt": 1765300000000,
  "planId": "…",
  "issues": [ ] }
```

`issues` has the structure in `docs/SCHEDULING.md` §5. Existing fields are unchanged.

### 4.2 Changed: tasks and events carry `version`

`PATCH /api/tasks/:id` and `PATCH /api/events/:id` accept optional `version`. If present and not equal to the stored value: `409` with `{ "error": "…", "code": "conflict", "current": { …row… } }`. If absent, the write proceeds as today. Responses include the new `version`. The shared UI always sends it.

New task fields accepted by `POST` and `PATCH`: `deadline_kind` (`hard`, `soft`), `earliest_start_ts`, `commitment` (`self`, `external`), `done_minutes`.

### 4.3 New

| Endpoint | Purpose | Response |
|---|---|---|
| `GET /api/revision` | Cheap change check | `{ "revision": 1234 }` |
| `POST /api/schedule/replan` | Explicit replan | `{ schedule }` |
| `PATCH /api/blocks/:id` | `{ "locked": true }` or `{ "locked": true, "start_ts": … }` to pin a block at a time | `{ block, schedule }`; `409` when the time collides with a hard input |
| `POST /api/schedule/what-if` | `{ "busy": [{ "start_ts", "end_ts" }], "remove_task_ids": [] }`; nothing is written | `{ "moved": [...], "issues": [...], "free_until": … }` (free_until from P5) |

---

## 5. P4–P8: day, freedom, focus, coaching, portfolio (provisional)

All return the envelope when called by voice surfaces; the UI reads the structured part.

| Phase | Endpoint | Request | Structured result |
|---|---|---|---|
| P4 | `GET /api/profile`, `PUT /api/profile` | Partial map of known keys | `{ profile: { key: { value, source } } }`; unknown keys are `400` |
| P4 | `GET /api/day?day=YYYY-MM-DD` | – | `{ day, profile, started_at, windows: [...], sleep: { from, to } }` |
| P4 | `POST /api/day/start` | `{ at?: ts, source?: "voice" }` | `{ day, schedule_changes }`; idempotent per day (second call reports the existing start) |
| P4 | `PUT /api/day/:day/profile` | `{ day_profile_id }` | `{ day }` |
| P5 | `GET /api/today` | – | `{ now, current: { block?, session? }, next_action: { task, reason: [terms], alternatives: [] }, free_until, freedom: { status, unknowns: [] }, next_transition: { at, what, why }, next_commitment, discretionary_minutes_left, coaching: [] }` |
| P5 | `GET /api/obligations` | – | `[{ task or event, deadline_ts, latest_start, recommended_start, margin_minutes, at_risk }]` |
| P5 | `POST /api/freedom/check` | `{ minutes, starting?: ts, label? }` | `{ fits: bool, moved: [], issues: [], free_until }`; writes nothing |
| P5 | `GET /api/explain?type=block|recommendation|issue&id=` | – | `{ reasons: [{ term, detail }], sources: [journal ids] }` |
| P6 | `POST /api/focus/start` | `{ task_id? , project_id?, minutes? }` | `{ session, schedule_changes }` |
| P6 | `POST /api/focus/:id/extend` | `{ minutes }` | `{ session, granted_minutes, issues }`; when it does not fit: `ok: false` with `spoken` explaining the conflict and `results` offering the largest extension that does fit |
| P6 | `POST /api/focus/:id/pause`, `/resume`, `/complete`, `/abandon`, `/interrupt` | `{ note?, done_minutes? }` | `{ session }` |
| P6 | `POST /api/day/reset` | `{ scope?: "today" }` | `{ schedule, moved_to_later_days: [], issues, journal_id }` |
| P6 | `GET /api/journal?limit=&entity=` | – | `[{ id, ts, actor, kind, verb, summary, undoable }]` |
| P6 | `POST /api/journal/:id/undo` | – | `{ journal_id, schedule_changes }`; `409` when no longer undoable |
| P7 | `GET /api/notifications/pending` | – | Outbox rows due or upcoming in the next 48 hours, for the app's local alarms |
| P7 | `POST /api/notifications/:id/ack` | `{ action: "ack"|"done"|"snooze"|"start"|"extend"|"reschedule"|"override", minutes? }` | Envelope; idempotent (a second acknowledgement reports the first). Scope `notify` |
| P7 | `POST /api/notifications/ack-action` | `{ action: "FLOW_ACK_<id>" }` (the string a Home Assistant notification button reports; verbs `ACK`, `DONE`, `SNOOZE`, `START`) | Same as the endpoint above; exists so the relay needs no templating. Scope `notify` |
| P7 | `GET /api/briefing?kind=morning|evening` | – | Envelope with `spoken` and a structured summary |
| P8 | Goals, milestones, checkpoints: `GET/POST/PATCH/DELETE /api/goals`, `/api/projects/:id/milestones`, `/api/projects/:id/checkpoints` | Row fields | Row |
| P8 | `POST /api/projects/:id/activate` | `{ replace_id?, override?: true }` | `ok: false`, `approval_required` and the list of what would be delayed when the limit is exceeded and no `override` |
| P8 | `GET /api/open-loops` | – | `{ commitments: [], at_risk: [], unscheduled: [], waiting: [], decisions: [], unprocessed: [], complete: bool, unknowns: [] }` |
| P8 | `GET /api/projects/:id/resume` | – | `{ briefing, checkpoint }` |

---

## 6. P9–P12 (provisional)

| Phase | Endpoint | Notes |
|---|---|---|
| P9 | `GET /api/conversations`, `GET /api/conversations/:id` | History for continuing on another device |
| P9 | `POST /api/say` with `conversation_id` | Same endpoint; the envelope's `conversation_id` is returned on every turn |
| P9 | `POST /api/approvals/:id` | `{ accept: true }` executes the held action; expires after 5 minutes |
| P9 | `GET/POST/PATCH/DELETE /api/memories`, `GET /api/memories/search?q=` | `PATCH { status: "disabled" }` hides a memory from retrieval; `DELETE` needs an approval id |
| P10 | `GET/POST/PATCH/DELETE /api/maintenance`, `POST /api/maintenance/:id/done` | `done` is idempotent per item per hour |
| P10 | `POST /api/day/energy` | `{ level: "low"|"normal"|"high", note? }` |
| P11 | `GET /api/learning`, `PATCH /api/learning/:key` (`{ active: false }`), `POST /api/learning/reset` | Learned values with the observations behind them |
| P11 | `GET /api/review?kind=weekly` | Envelope |
| P12 | `POST /api/signals` | `{ signals: [{ key, value, observed_at? }] }`, scope `signals`; idempotent by `(key, observed_at)` |
| P12 | `GET/POST/PATCH/DELETE /api/locations`, `PUT /api/travel-estimates` | Manual travel table |
| P12 | `GET /api/activity`, `PATCH /api/activity/:id` | Correction of a classified span (scenario 12) |
| P14 | `GET /api/export` | Database copy plus JSON |

---

## 7. Deprecations

| Endpoint | Plan |
|---|---|
| `POST /api/ai/task` | Unused by the UI. Kept until P9, removed when `/api/say` covers it |
| `POST /api/ai/assist` | Kept until the P9 assistant replaces the dialog; then it becomes a thin wrapper for one release |
| `GET /api/schedule` replanning as a side effect | Removed in P3; no client depends on the side effect, only on a fresh answer, which the tick and write-time replans provide |
