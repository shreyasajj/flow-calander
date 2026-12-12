# Home Assistant integration strategy

Goal: Home Assistant is the voice surface; Flow is the brain. Home Assistant holds no scheduling logic, no task data and no prompts. It forwards words to Flow, speaks what Flow answers, relays notifications and their button presses, and reports a few sensor states.

Built in P2 (voice in), P7 (notifications out) and P12 (sensors in). Endpoints are specified in `docs/API.md`.

Each Home Assistant behaviour this design relies on is marked:

- **[verified]** read in the Home Assistant documentation on 2026-12-09.
- **[assumed]** believed true; the P2 plan must confirm it on the owner's Home Assistant version before relying on it.

## 1. What is used, and nothing else

| Need | Built-in Home Assistant feature | Status |
|---|---|---|
| Call Flow | `rest_command` with `url`, `method`, `headers`, `payload`, `content_type`, `timeout` (default 10 s) | [verified] |
| Keep the token out of YAML under version control | `!secret` in `headers` | [verified] (shown in the documentation's example) |
| Read Flow's answer | The action returns `status`, `content` and `headers`; captured with `response_variable`; `content` is the body "as text or JSON" | [verified] |
| Hear a free-form sentence | A sentence trigger with a wildcard: `"flow {text}"`; the captured text is in `trigger.slots.text`. Wildcards match greedily; surrounding words make the match specific | [verified] |
| Flow sentences take priority over built-in ones | "Home Assistant checks sentence triggers before the built-in sentences" | [verified] |
| Speak Flow's answer | `set_conversation_response` in the automation's actions | [assumed] |
| One idempotency key per spoken sentence | `context.id`, fixed in a `variables` step before the call, so a retry inside the same run sends the same key | [assumed] |
| A device id for the sentence | `trigger.device_id`, which can be missing; `default('unknown', true)` turns a missing or empty value into text | [assumed] |
| Assist waits for a slow answer | Assist keeps listening for the answer while Flow waits up to `wait_ms` (6 s) for the model; if it gives up sooner, lower `wait_ms` to 3000 | [assumed] |
| Alternative wiring | `intent_script` with `action` and a `speech` template that can read the action's result as `action_response` | [verified]; wildcard lists in `custom_sentences` YAML are [assumed] |
| Actionable phone notifications | `notify.mobile_app_<device>` with `data.actions: [{ action, title }]`; a tap fires the event `mobile_app_notification_action` with `action` (and on Android the notification's other data, including `tag`) | [verified] |
| Replace or withdraw a notification | `tag` to replace; `message: clear_notification` with the same `tag` to withdraw | [assumed] |
| Speak on a speaker | `tts.speak` or `assist_satellite.announce` | [assumed] |

No custom integration, no add-on, no HACS component.

## 2. Voice in (P2)

### 2.1 Configuration on the Home Assistant side

`secrets.yaml`:

```yaml
flow_token: "Bearer flow_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
```

Create the token in Flow under Settings → "Home Assistant and other voice devices" (or `POST /api/tokens` with `{"name": "Home Assistant", "scopes": ["say", "read", "signals", "notify"]}`). It is shown once. On a server without sign-in no token can be created; leave the `authorization` header out there.

`configuration.yaml`:

```yaml
rest_command:
  flow_say:
    url: "http://flow.lan:3000/api/say"
    method: post
    content_type: "application/json"
    timeout: 10
    headers:
      authorization: !secret flow_token
      idempotency-key: "{{ key }}"
    payload: '{{ {"text": text, "source": "home_assistant", "device": device, "wait_ms": 6000} | tojson }}'
```

One automation:

```yaml
alias: Flow voice
triggers:
  - trigger: conversation
    command:
      - "flow {text}"
      - "tell flow {text}"
      - "ask flow {text}"
actions:
  - variables:
      key: "{{ context.id }}"
  - action: rest_command.flow_say
    data:
      text: "{{ trigger.slots.text }}"
      device: "{{ trigger.device_id | default('unknown', true) }}"
      key: "{{ key }}"
    response_variable: flow
    continue_on_error: true
  - set_conversation_response: >-
      {% if flow is defined and flow.content is mapping and flow.content.spoken is defined %}{{ flow.content.spoken }}
      {% else %}I couldn't reach Flow. Please say that again in a moment.{% endif %}
```

Every answer from Flow, success or refusal, carries `spoken`, so the first branch also speaks Flow's own errors ("This device is not allowed to do that in Flow.", "Flow did not accept this device…"). The fallback is used only when Flow did not answer at all.

The key is fixed in the `variables` step before the call, so a retry inside the same run reuses it. `context.id` is unique per automation run [assumed].

Optional retry, not enabled by default because each attempt can take up to ten seconds: wrap the `rest_command` step in a `repeat` that runs up to two more times `while` `flow is not defined`. It is safe because the key does not change: Flow answers a repeat with the first capture and creates nothing new.

**Checking the set-up without Home Assistant.** `server/scripts/ha-check.mjs` sends exactly these requests and checks each answer (eight steps: both commands, a thought, a retry with the same key, the same words with a new key, a refused route, a wrong token, a missing device id):

```sh
FLOW_URL=http://flow.lan:3000 FLOW_TOKEN=flow_… node server/scripts/ha-check.mjs
```

It prints `ok` or `FAILED` per step with Flow's status and spoken answer, exits `1` when a step failed, never prints the token, and names the one capture it created so it can be deleted from the inbox.

That is the whole integration for voice. Adding capabilities in later phases changes nothing here, because Flow decides what a sentence means.

### 2.2 Routing between home control and Flow

| Sentence | Goes to | Why |
|---|---|---|
| "Flow, I have an idea: …", "tell Flow I finished cleaning", "ask Flow what I should do next" | Flow | Starts with the word that the sentence trigger requires |
| "Turn off the kitchen light" | Home Assistant | Does not match the trigger; Flow never sees it |
| Shortcuts the owner chooses to add (for example "what should I do next", "I'm awake", "reset my day") | Flow | Listed as additional exact sentences in the same trigger; exact sentences cannot collide with device names |
| Something ambiguous said without the prefix | Home Assistant | Default. Flow is never guessed |

Consequences:

- A productivity conversation can never operate a device, because Flow has no tool that calls Home Assistant services for home control (`ARCHITECTURE.md` §6.4).
- A home-control request is never swallowed by Flow unless it starts with "Flow".
- The prefix is configurable by editing the trigger sentences.

Android default-assistant workflow: Home Assistant's companion app can be set as the device's assistant; long-pressing the home or power button opens Assist; the sentence goes through the same pipeline and the same trigger. Nothing Flow-specific is needed [assumed for the owner's device].

### 2.3 What Flow guarantees to this caller

- The text is stored before anything else happens. If the model is down the answer is still `201` with a truthful sentence ("Saved. The AI is unavailable right now…").
- A repeat with the same `Idempotency-Key` and the same sentence creates nothing and returns the original answer (scenario 14).
- A different sentence with a key already used is never dropped: it is stored and answered as a new sentence. So a template that renders a constant key, or an empty one, or `None`, loses nothing (an empty key or `None`/`null`/`undefined` counts as no key; only the two-minute repeat rule applies then).
- "Flow, my plan for today …" cut off by the speech recogniser is kept as a thought; only a question or a request ("what's my plan today", "tell me / read / show my plan") is answered as the plan.
- `spoken` never says something was created unless the transaction committed.
- From P5 the questions below are answered from the plan, with no model, and **change nothing** (`API.md` §3): "Flow, what should I do now" ("Start ‘Write report’ now. It should have been started by 2 PM. …"), "Flow, am I free" / "how long can I keep going" ("Nothing needs you until 4:15 PM." / "These are working hours until 5 PM, and no work is planned."), "Flow, can I take tonight off" and "Flow, give me another hour" ("No. ‘Report’ would miss Friday at 12 PM by 90 minutes. 45 minutes would fit. I have not changed anything."), "Flow, what are my deadlines", "Flow, what is overdue" (only what has passed its date), and "Flow, why" or "why now" (the reasons of the last recommendation). A question that names another day or a recurrence ("do I have time to call the plumber tomorrow") is kept as a thought, not answered for today. While something is not yet known (a thought not yet sorted, an inbox item still open, a calendar that failed to sync) the answer ends by saying it is an estimate and why, once. A `say` token can ask these and nothing else new.
- From P6 three commands **change something**, each as one act that can be taken back (`API.md` §3, point 6b): "Flow, reset my day" plans the rest of today again from now and says what moved ("I planned the rest of today again from 3 PM. Next: ‘Report’ until 5 PM. ‘Expenses’ and 1 more moved to tomorrow. Say ‘undo that’ to go back."); "Flow, clear my evening" (or "I'm taking tonight off", "clear the next two hours") adds a "Time off" event when the check allows it, and changes nothing when it would make a hard date be missed ("I have not changed anything. ‘Report’ would miss Friday at 12 PM by 90 minutes."); "Flow, undo that" takes back the last thing said to Flow (in the last 15 minutes, by when it was said), and nothing typed; older things are taken back in Changes. A sentence repeated (a retry, or the same words within two minutes) is done once: "I did that a moment ago: … Nothing more was changed." "Undo that" said again takes back the thing said before it, or answers "That was already taken back."
- From P6b the focus sessions answer by voice (`API.md` §3): "Flow, start working on the report" (or "I want to work on the report", "start focus" for what Flow recommends) starts a session on the open task it names; "pause focus", "I'm back", "something came up", "I'm done for now" and "I'm done" pause, resume, interrupt, stop and finish it; "Flow, give me another hour" extends a running session when nothing owed is in the way, and otherwise says what is in the way and how much would fit and changes nothing ("Extend anyway" is never said by voice). A sentence that could be an ordinary thought ("I'm done", "I'm back", "something came up") is a command only while a session is open; otherwise it goes to the inbox. "Undo that" takes back a start, an extension or "I'm done"; a pause or a stop stays (time worked is a record).
- **What a `say` token can change, exactly:** start the day ("good morning"), reset it ("reset my day"), take time off that the check allows ("clear my evening"; never past a hard date), start, pause, resume, interrupt, stop, finish and extend a focus session (the sentences above), and take back what was said in the last 15 minutes ("undo that"). Everything else said is a thought for the inbox, sorted as usual: "delete the shelf task" or "mark the report done" deletes or completes nothing. The token reaches none of the routes behind these commands (`/api/day/reset`, `/api/freedom/take`, `/api/journal`, `/api/focus/*`).
- The answer arrives within `wait_ms` plus a small margin; `rest_command`'s 10-second timeout is above the 6-second wait.

### 2.4 Checking on the real instance (owner step, outstanding)

The automated checks (`server/test/component/ha-check.test.js`, `server/test/integration/voice.test.js`) run `ha-check.mjs` against a real Flow server, but no Home Assistant takes part in them. Until the steps below are done and recorded, the Home Assistant rows of `docs/REQUIREMENTS_TRACEABILITY.md` stay **Partial**.

- [ ] Deploy this version of Flow. In Flow's **Settings → Home Assistant and other voice devices**, press **Create token**; put the shown `flow_token: "Bearer flow_…"` line into `secrets.yaml`; add the `rest_command` and the automation of §2.1; restart Home Assistant.
- [ ] From any machine on the network, run `FLOW_URL=… FLOW_TOKEN=flow_… node server/scripts/ha-check.mjs` with that token: eight lines `ok`. Delete the capture it names from the inbox.
- [ ] In Assist, typed first, then by voice, then through the phone's default-assistant gesture: "Flow, what's my plan today" (Flow's answer is spoken); "Flow, remind me to order an Ethernet cable" (spoken "Saved…", and the task or inbox item appears once); "turn off the kitchen light" (stays with Home Assistant, nothing reaches Flow).
- [ ] Confirm or correct each **[assumed]** item of §1 on the installed version: `set_conversation_response` speaks the text; `context.id` stays the same when the action is retried inside one run; `trigger.device_id` is present; Assist waits long enough for a 6-second `wait_ms` (if it gives up sooner, lower `wait_ms` in the payload to 3000).
- [ ] Revoke the token in Settings and say "Flow, what's next": Home Assistant speaks "Flow did not accept this device…". Create a new token afterwards.
- [ ] Record the Home Assistant version and the outcome in the pull request, change the markers in §1 to [verified] or correct them, and set the Home Assistant rows of the traceability matrix to Implemented.

## 3. Credentials and transport

- One integration token per Home Assistant instance, created in Flow's Settings, scopes `say`, `read`, `signals`, `notify`. It cannot read memories, change settings, delete anything or create tokens.
- The token is shown once and stored hashed. Revoking it in Flow cuts Home Assistant off immediately.
- The token lives in `secrets.yaml`, never in automations.
- For notifications Flow needs a Home Assistant long-lived access token (stored in Flow's settings, write-only in the API) with which it calls `notify` services. It is used for nothing else.
- Transport: plain HTTP on the same host or a trusted LAN is acceptable; otherwise the owner's existing reverse proxy with TLS. Flow is not exposed to the internet for this integration: Home Assistant reaches Flow on the local network, and the phone reaches Home Assistant through whatever remote access Home Assistant already has.
- Flow's rate limit (600 requests per minute per address, `server/src/index.js:32-37`) is far above what a voice surface produces.

## 4. Retries and failure behaviour

| Failure | What the user hears | What happened |
|---|---|---|
| Flow unreachable | "I couldn't reach Flow…" from the automation's fallback | Nothing stored. The only loss case; mitigated by the phone app's own offline capture queue (P1) |
| Flow slow, Home Assistant times out at 10 s | The fallback sentence | The capture **was** stored. Saying it again within two minutes is recognised as a duplicate |
| Model unavailable | "Saved. … I'll sort it out when it's back." | Stored, queued, retried by Flow |
| Token revoked | "Flow did not accept this device. Its token may have been revoked." | Flow's `401` carries that sentence; nothing stored |
| Token lacks the scope | "This device is not allowed to do that in Flow." | Flow's `403`; nothing stored |

Home Assistant does not retry `rest_command` by itself. The optional `repeat` block of §2.1 (up to two more attempts while `flow` is undefined) is safe because of the idempotency key.

## 5. Notifications out (P7)

**Status (7a): not built.** 7a built the server's nudges and Flow's own list (`API.md` §4e); Flow sends nothing to Home Assistant, and no token scope reaches the nudge routes. Everything in this section is still the design for 7b (Phase 7 plan, Tasks 15–17), and none of it has been tried against a real Home Assistant. What is already settled by 7a: the relay will post `POST /api/nudges/answer { "action": "FLOW_<VERB>_<id>" }` (built, full sign-in only until 7b adds the `notify` scope), not `/api/notifications/ack-action`; the verbs are `START`, `NOT_NOW`, `DONE`, `ACK`, `LET_SLIP` (there is no snooze); `title` and `body` of a nudge hold no titles and are the only text meant for a speaker or a locked screen.

Flow's dispatcher calls Home Assistant's REST API:

```
POST <ha>/api/services/notify/mobile_app_<device>
Authorization: Bearer <long-lived token>
{ "title": "Time to switch", "message": "Work assignment in 10 minutes",
  "data": { "tag": "flow-<outbox id>",
            "actions": [ { "action": "FLOW_ACK_<id>", "title": "Got it" },
                         { "action": "FLOW_SNOOZE_<id>", "title": "Snooze 10" } ] } }
```

One automation relays button presses:

```yaml
alias: Flow notification actions
triggers:
  - trigger: event
    event_type: mobile_app_notification_action
conditions: "{{ trigger.event.data.action.startswith('FLOW_') }}"
actions:
  - action: rest_command.flow_ack
    data:
      action: "{{ trigger.event.data.action }}"
```

`rest_command.flow_ack` posts to `/api/notifications/ack-action`, which parses the verb and id. Acknowledgement is idempotent in Flow, so a double tap or relay retry is harmless.

- Withdrawing an obsolete notification: Flow sends `message: clear_notification` with the same `tag`.
- Speakers: only notifications whose rule marks them speakable are sent to `tts`, and only with the lock-screen-safe `body`. Which speaker follows a profile setting; presence-based speaker choice can use Home Assistant state in P12.
- Wearables and desktops receive what the companion app or Home Assistant forwards to them; Flow does not address them directly.

## 6. Sensors in (P12)

Home Assistant pushes; Flow does not poll.

```yaml
rest_command:
  flow_signal:
    url: "http://flow.lan:3000/api/signals"
    method: post
    content_type: "application/json"
    headers: { authorization: !secret flow_token }
    payload: '{{ {"signals": [{"key": key, "value": value}]} | tojson }}'
```

One automation per signal the owner chooses to share, triggered on state change: `presence.home` (home or away), `desk.occupied`, `computer.on`, `sleep.in_bed`. Flow stores each with an expiry; a signal that has not been refreshed within its expiry is treated as unknown (scenario 28). Nothing is shared by default.

## 7. What lives where

| Concern | Home Assistant | Flow |
|---|---|---|
| Speech to text, wake word, text to speech | Yes | No (Flow's own dialog keeps its Whisper path) |
| Deciding what a sentence means | Only "does it start with Flow" | Everything else |
| Tasks, plan, memory | Nothing | Everything |
| Device control | Everything | Nothing |
| Notification transport | Yes | Decides content, timing, escalation, withdrawal |
| Sensor collection | Yes | Stores the few readings it is sent |

## 8. Later options, and when they would be justified

| Option | What it adds | Justified when |
|---|---|---|
| Flow as a conversation agent through a small custom integration | No prefix needed; a dedicated Assist pipeline whose agent is Flow, with Home Assistant's "prefer handling commands locally" keeping device control | The prefix is used many times a day and is felt as friction |
| Exposing an Ollama-compatible chat endpoint from Flow so Home Assistant's built-in Ollama integration can use Flow as its model | Same as above without a custom integration | Only if the built-in integration can send an authorisation header and tolerates non-streamed replies; both [assumed] unknown. Evaluate before the custom integration |
| Flow entities in Home Assistant (next action, free-until as sensors) | Dashboards and automations on Flow state | The owner wants a wall display or automations such as "dim the lights when a focus session starts" |

None of these is planned. The REST approach is expected to be sufficient.
