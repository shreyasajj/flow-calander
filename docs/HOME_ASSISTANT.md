# Home Assistant integration strategy

Goal: Home Assistant is the voice surface; Flow is the brain. Home Assistant holds no scheduling logic, no task data and no prompts. It forwards words to Flow, speaks what Flow answers, relays notifications and their button presses, and reports a few sensor states.

Built in P2 (voice in), P7 (notifications out) and P12 (sensors in). Endpoints are specified in `docs/API.md`.

Each Home Assistant behaviour this design relies on is marked:

- **[documented]** read in the Home Assistant documentation on 2026-12-09, and nothing more: not seen on the owner's Home Assistant, and not exercised by any Flow test (it is Home Assistant's side of the wiring, which Flow's tests cannot run; they run against a fake that behaves as the documentation says).
- **[assumed]** believed true, and not even read in the documentation as stated here; to be confirmed on the owner's Home Assistant version before relying on it.

Nothing in this file has been seen on the owner's Home Assistant. Until the owner's checks (§2.4, `scripts/ha-check.mjs` in §5.5 and §6.5) are run and recorded, every row below is at most documented.

## 1. What is used, and nothing else

| Need | Built-in Home Assistant feature | Status |
|---|---|---|
| Call Flow | `rest_command` with `url`, `method`, `headers`, `payload`, `content_type`, `timeout` (default 10 s) | [documented] |
| Keep the token out of YAML under version control | `!secret` in `headers` | [documented] (shown in the documentation's example) |
| Read Flow's answer | The action returns `status`, `content` and `headers`; captured with `response_variable`; `content` is the body "as text or JSON" | [documented] |
| Hear a free-form sentence | A sentence trigger with a wildcard: `"flow {text}"`; the captured text is in `trigger.slots.text`. Wildcards match greedily; surrounding words make the match specific | [documented] |
| Flow sentences take priority over built-in ones | "Home Assistant checks sentence triggers before the built-in sentences" | [documented] |
| Speak Flow's answer | `set_conversation_response` in the automation's actions | [assumed] |
| One idempotency key per spoken sentence | `context.id`, fixed in a `variables` step before the call, so a retry inside the same run sends the same key | [assumed] |
| A device id for the sentence | `trigger.device_id`, which can be missing; `default('unknown', true)` turns a missing or empty value into text | [assumed] |
| Assist waits for a slow answer | Assist keeps listening for the answer while Flow waits up to `wait_ms` (6 s) for the model; if it gives up sooner, lower `wait_ms` to 3000 | [assumed] |
| Alternative wiring | `intent_script` with `action` and a `speech` template that can read the action's result as `action_response` | [documented]; wildcard lists in `custom_sentences` YAML are [assumed] |
| Actionable phone notifications | `notify.mobile_app_<device>` with `data.actions: [{ action, title }]`; a tap fires the event `mobile_app_notification_action` with `action` (and on Android the notification's other data, including `tag`) | [assumed] (read in the documentation; not yet seen on the owner's instance: §5.6) |
| Replace or withdraw a notification | `tag` to replace; `message: clear_notification` with the same `tag` to withdraw | [assumed] (§5.6) |
| Speak on a speaker | `tts.speak` or `assist_satellite.announce` | [assumed] (§5.6) |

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
- From 7b the nudges answer by voice (`API.md` §3): "Flow, anything I should know" (or "what did I miss") reads the unanswered nudges of level 1 or more, at most two, and "and 2 more in Flow"; with none, "Nothing needs you right now.", and "The rest of today is yours." when nothing more is owed today. "What did you say" and "why did you say that" read the nudge said with sound in the last 15 minutes ("the one"). Only while there is one: "not now" (on a last call it answers nothing and says how to let the date go), "got it", "let it slip" (one line, taken back by "undo that"), "start it", "why", and "quiet" alone (also while a session is open); without one each of these answers "I have not said anything in the last 15 minutes." and is not kept as a thought (review L6); a longer sentence that only starts with such a word is a thought. Always: "be quiet", "quiet please", "do not disturb", "no interruptions", "quiet for an hour", "quiet until tomorrow" (until the end of your day; it ends by itself) and "you can talk again". "Brief me" and "how did today go" say the day in brief and in review, under 60 words; they change nothing.
- From 9a (`API.md` §3 point 6g), with no model: "Flow, move that to tomorrow" (or "push the report to Friday", "not today"), "Flow, add that to the Flow project", "Flow, mark that done" change the one task Flow last named or made in the last 15 minutes ("that"), or the task the sentence names whole; each is one act "undo that" takes back, and none moves an event, a date or a priority. "Flow, remember that the stopcock is under the sink" and "I decided that …" keep the words ("Remembered."); "Flow, what do I know about the stopcock" reads back the newest that matches ("You said, on 3 December: …, and 2 more in Flow."); "Flow, what did I do yesterday" says the focus time and what was finished; "Flow, what is open" is "am I forgetting anything". "I changed my mind" is "undo that"; "let's continue where we left off" is "where was I". **A question asked is answered by a second sentence.** When a name fits two or three tasks or projects ("Flow, start working on the report" with two reports), Flow writes nothing and asks aloud: "Which one: ‘Report draft’ or ‘Report review’? Say ‘the first one’ or ‘the second one’." The answer is a new sentence through the same trigger, "Flow, the first one" (or "Flow, the second one", "Flow, number two", the title, "Flow, never mind"), within two minutes, from the speaker or any other device; after that it says "That question is no longer open." when answered in the app, and a spoken answer is handled as a sentence of its own. Home Assistant needs no change: no conversation id is passed and none is kept. Whether the owner's speaker gets the second sentence to Flow within two minutes of the first is not known (the 9a device checklist).
- From P10 (`API.md` §3 point 6h, §4j), with no model: "Flow, I cleaned the kitchen and did the laundry" (or "the dishes are done") records each chore done, as one act "undo that" takes back ("Kitchen and laundry done."), but only when every part names one item kept under *Tasks → Home* whole; anything else stays the thought it was before ("I cleaned the car" with no such item). "Flow, what needs doing at home" says today's few ("At home today: trash and dishes, about 10 minutes."). "Flow, I'm tired" (or "I didn't sleep well") makes today a tired day, said once ("Taking it easy today. What has a date stays where it is." and what to do now); "I'm feeling productive" or "back to normal" ends it; it is over by itself at the day's rollover. "Flow, I want something easy" names at most two light tasks and changes nothing. "Flow, I need a break" and "I'm not ready to start yet" take time off for the profile's break length (45 minutes by default), as "clear the next hour" does; with a focus session running, either pauses it, and with one paused either says so ("‘Report’ is paused since 10:15 AM. Nothing was changed.") and takes no time off. Nothing about chores ever rings or is said unasked.
- **Who is in the room, for a `say` token (P10).** A speaker with a `say` token is heard by whoever is in the room. Anyone there can ask what needs doing at home, say a chore done and say that the day is a tired one; each such write is one act with the token as its actor, seen in Changes and taken back with "undo that" or the Undo there. There is no second person in Flow: no member, no assignment, no sign-in for anyone else. A `capture` token can record a chore said (never from shared text); no token reaches `/api/upkeep` or `/api/day/energy`.
- **A possible sensor (P10, described, not seen).** A `read` token's `GET /api/status` holds `upkeep: { items, due, past }`, three counts (items kept and not paused, due today including those past their longest gap, and past it), never a name and nothing about energy. A Home Assistant `rest` sensor could read `due` from it; this has not been set up or tried on a real Home Assistant, and maintenance sensors in Home Assistant itself stay out of scope until P12.
- **What a `say` token can change, exactly:** start the day ("good morning"), reset it ("reset my day"), take time off that the check allows ("clear my evening"; never past a hard date), start, pause, resume, interrupt, stop, finish and extend a focus session (the sentences above), take back what was said in the last 15 minutes ("undo that"), and (7b) answer the nudge said in the last 15 minutes (not now, got it, let it slip, start it) and turn quiet on and off. From 9a it can also, by voice: set a task's not-before day, file a task under an existing project, mark a task done (each only for "that" or a task named whole), answer a question Flow asked, and keep and hear a memory ("remember that …", "what do I know about …"); a `capture` token can keep a memory. No token reaches `/api/memories` (Phase 9 Decision 9). From P10 it can also say a chore done, ask what needs doing at home and what is easy, say the day is a tired one or back to normal, and take a break (the sentences above); a `capture` token can record a chore said. No token reaches `/api/upkeep` or `/api/day/energy`. From P11 it can also ask how the last seven days went ("how did my week go", "weekly review", "review my week"; `API.md` §3 point 6i): the answer is said and nothing is written, and a `read` token's `GET /api/status` gains two counts, `learning.enabled` and `learning.in_force` (how many learned margins are in use, no name or number). No token reaches `/api/learning` or `/api/learning/reset`: what was learned is seen and cleared on the page only. **Described, not seen:** checked against the tests' fake caller only, not on the owner's Home Assistant. Everything else said is a thought for the inbox, sorted as usual: "delete the shelf task" or "mark the report done" deletes or completes nothing. The token reaches none of the routes behind these commands (`/api/day/reset`, `/api/freedom/take`, `/api/journal`, `/api/focus/*`, `/api/nudges/*`, `/api/briefing`, `/api/memories`).
- The answer arrives within `wait_ms` plus a small margin; `rest_command`'s 10-second timeout is above the 6-second wait.

### 2.4 Checking on the real instance (owner step, outstanding)

The automated checks (`server/test/component/ha-check.test.js`, `server/test/integration/voice.test.js`) run `ha-check.mjs` against a real Flow server, but no Home Assistant takes part in them. Until the steps below are done and recorded, the Home Assistant rows of `docs/REQUIREMENTS_TRACEABILITY.md` stay **Partial**.

- [ ] Deploy this version of Flow. In Flow's **Settings → Home Assistant and other voice devices**, press **Create token**; put the shown `flow_token: "Bearer flow_…"` line into `secrets.yaml`; add the `rest_command` and the automation of §2.1; restart Home Assistant.
- [ ] From any machine on the network, run `FLOW_URL=… FLOW_TOKEN=flow_… node server/scripts/ha-check.mjs` with that token: eight lines `ok`. Delete the capture it names from the inbox.
- [ ] In Assist, typed first, then by voice, then through the phone's default-assistant gesture: "Flow, what's my plan today" (Flow's answer is spoken); "Flow, remind me to order an Ethernet cable" (spoken "Saved…", and the task or inbox item appears once); "turn off the kitchen light" (stays with Home Assistant, nothing reaches Flow).
- [ ] Confirm or correct each **[assumed]** item of §1 on the installed version: `set_conversation_response` speaks the text; `context.id` stays the same when the action is retried inside one run; `trigger.device_id` is present; Assist waits long enough for a 6-second `wait_ms` (if it gives up sooner, lower `wait_ms` in the payload to 3000).
- [ ] Revoke the token in Settings and say "Flow, what's next": Home Assistant speaks "Flow did not accept this device…". Create a new token afterwards.
- [ ] Record the Home Assistant version and the outcome in the pull request, mark each row of §1 as seen on that version (with the version) or correct it, and set the Home Assistant rows of the traceability matrix to Implemented.

## 3. Credentials and transport

- One integration token per Home Assistant instance, created in Flow's Settings, scopes `say`, `read`, `signals`, `notify`. It cannot read memories, change settings, delete anything or create tokens.
- The token is shown once and stored hashed. Revoking it in Flow cuts Home Assistant off immediately.
- The token lives in `secrets.yaml`, never in automations.
- For notifications Flow needs a Home Assistant long-lived access token with which it calls `notify` services (and, with a speaker, `assist_satellite.announce` or `tts.speak`). It is used for nothing else. Flow must send it as it is, so it is kept as the calendar passwords are: in a settings row of its own (`nudge_channel_token`), never in the settings Flow returns, never in a reply of any route (`GET /api/nudges/channel` says only `token_set`), never in a log line, never in the journal (saving it leaves the line "The Home Assistant token was changed"). It is set with `PUT /api/nudges/channel-token`. **It is stored in clear**: the database file (`flow.db` and its `-wal`), every `backups/flow-pre-v*` copy and every backup the owner takes hold it, and are what to protect (README, "What to protect"). The backups' names and paths and the messages that name them do not hold it (`migrate.test.js`, `ha-notify.test.js` "the stored token is in no reply to any GET…"). A copy that may have leaked: revoke the token in Home Assistant and make a new one.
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

**Status (7b): built on Flow's side, against a fake; nothing about Home Assistant itself is verified.** Every Home Assistant path, field and behaviour Flow relies on is in `server/src/ha-adapter.js` and in the table of §5.6, each **assumed, to be checked on the owner's instance**. Flow's tests run against `fakeHomeAssistant` (`server/test/support/fakes.js`), which behaves as that table says: it proves Flow against the assumption, never the assumption.

### 5.1 What Flow gives Home Assistant

- **Only what sounds.** A nudge is always in Flow's own list. Outside Flow it goes to at most one phone-class channel, decided once, by the pass, when the nudge is said: when the Flow app on the phone has said it holds an alarm for it, the phone rings it; otherwise, when the channel is **active**, the nudge was said with sound (level 1 or more, not over the budget) and is not a message, one notification through Home Assistant; otherwise nothing. Quiet, holds, the night and the budget are decided only by the pass; the channel never decides again.
- **Active** means: nudges are on (`nudge.send` at `auto`), the switch `notify.homeAssistant.enabled` is on, an address, a phone's notify service and a token are stored, and the channel is not blocked: Home Assistant has not refused the token (`401`, `403`) and still lists the phone. While it is active, `GET /api/nudges/pending` answers `alarms: false` and every `alarm` is `null`, so the Flow app on the phone sets none.
- **The request** (built by `notifyRequest`):

```
POST <address>/api/services/notify/<service>
Authorization: Bearer <long-lived token>
{ "title": "Time to leave",
  "message": "<the nudge's detail with titles on; its body with them off>",
  "data": { "tag": "flow-<nudge id>", "group": "flow", "channel": "Flow fixed dates", "importance": "high",
            "ttl": 0, "priority": "high", "timeout": <seconds until the nudge's time passes>,
            "actions": [ { "action": "FLOW_ACK_<nudge id>", "title": "OK" } ] } }
```

  `title` is always the safe one (it names no task or event). The message names the task or event only while **Show titles in notifications** (`notify.homeAssistant.titles`, on by default) is on. `actions` are the nudge's own buttons (OK; Start, Not now, Done; Start, Let it slip; OK, Let it slip; from 8b, a follow-up's **It's here** and **Ask in a week**, `FLOW_ARRIVED_<id>` and `FLOW_LATER_<id>`), **attached only once the relay was seen to work** (the test's button pressed, §5.3): a button that does nothing is worse than none.
- **Once.** A delivery is `pending`, then `sending` (the attempt counted in a committed write before the request), then `sent` (Home Assistant answered `2xx`, which is not that the phone showed it). No answer, a timeout or a `5xx`: `failed`, tried again after 30 seconds, 2 minutes, then every 5 minutes, never at or after the nudge's time, always with the same tag; a gentle nudge (below level 3 and not a time to leave) is not given to Home Assistant more than 15 minutes after it was said (it stays in Flow's list), so an outage does not end in a stack of stale reminders. A request left without its outcome by a restart is tried again, with the same tag, after 10 seconds. `401` or `403` (the token): the channel is `refused` and nothing more is sent, and nothing is asked, until the address, the service or the token is saved again or the owner presses **Send a test** (from 8a, E4). A `400` or `404` fails that delivery alone (it is tried again as a failure) and Flow asks Home Assistant for its list of phones (`GET /api/services`); only when the list no longer holds the phone is the channel `no_service`, and nothing more is sent until the phone is chosen again or a probe is answered. While `no_service` and switched on, Flow asks `GET <address>/api/` once every 15 minutes (the one health probe; that request carries a token Home Assistant accepted); an answer makes the channel untested again and what still stands is sent. **Changed in 8a (E4, Decision 5): a refused token is not tried again by itself.** In 7b the probe was also sent while `refused`, with the token Home Assistant had refused: 96 failed sign-ins a day from Flow's address, which Home Assistant can answer with a ban of that address (its `http` integration's `ip_ban_enabled` and `login_attempts_threshold`: documented, not seen; the default sets no threshold). Now `refused` ends only when the owner saves the address, the service or the token, or presses **Send a test**; the message already says a new token is needed. **The accepted leftover:** a token that starts working again by itself (for example one Home Assistant refused for a moment behind a proxy's sign-in) is not noticed until the owner presses **Send a test** or saves the channel; until then nothing reaches the phone through Home Assistant and the phone keeps its own alarms. The channel walk judges this as rule H3, "while the state is refused no request is made until the owner changes the channel or tests it". At most three requests a tick, clears first, with one kept for a level 3 send whenever one is owed.
- **Withdrawn when it stops applying.** When a nudge that reached Home Assistant is answered (in Flow, by voice or by its button), resolved, withdrawn, or its time passes (Flow checks the clock itself), Flow asks Home Assistant to clear its tag (`{ "message": "clear_notification", "data": { "tag": "flow-<id>" } }`); one that fails is asked again after 30 seconds, 2 minutes, then every 5 minutes, until the nudge's own time has passed and at least three were tried. One that never left, or whose every attempt got an HTTP status that was not a success, is cancelled, never cleared; one whose last attempt got no status back (a timeout, the connection dropped) may have been shown, and is cleared like a sent one. The clear is sent while the switch is off too (it takes away what Flow put there); with no address or token stored nothing is sent at all.
- **Failures are told once.** A refused token (`401` or `403` only): one message in Flow's list, "Home Assistant refused Flow's token. Nothing reaches your phone through it until a new one is entered.", and `GET /api/nudges/pending` gives the phone its alarms back (the Flow app sets them once it is opened on the phone; closed, it sets nothing). A phone Home Assistant no longer lists: "Home Assistant does not know that phone.", the same way. Home Assistant not answering for 15 minutes: Flow then probes it once, and only when that probe fails too is the state `failing` and one message said per outage, "Flow has not reached Home Assistant since 2:10 PM."; the channel stays the channel meanwhile (flipping to the phone's alarms and back is the way to ring twice). Log lines carry the outcome and an error class or status (`nudge home_assistant failed: TimeoutError`), never a title, the address or a token.
- **Requests go only to the address stored**, follow no redirect, give up after four seconds, and are not made at all while no address and token are stored.

### 5.2 The long-lived token, the address and the phone

1. In Home Assistant: your profile → **Security** → **Long-lived access tokens** → **Create token**. Copy it once.
2. In Flow's Settings ("When Flow is closed", `web/src/components/Reach.jsx`; `API.md` §4f.7 says what it shows): type the address and paste the token, then **Find my phone**, **Send a test**, press **It arrived** on the phone, copy the YAML the fold shows (§5.3) and turn the switch on. Underneath, the address of Home Assistant as Flow's server reaches it (`http://homeassistant.local:8123`; `http` or `https`, no user, password, query or fragment; from 8a (E5) accepted only in the form it will be used: scheme and host in lower case, an optional port that is not the default, an optional path, nothing a browser would repair such as spaces, tabs, `http:host` or backslashes; an address already stored is served and accepted as stored, so an upgrade never switches the channel off), `PUT /api/settings { "notify": { "homeAssistant": { "url": "…" } } }`; the token, `PUT /api/nudges/channel-token { "token": "…" }`.
3. The phone (the fold chooses it by itself when there is one): `POST /api/nudges/channel/devices {}` answers `{ "services": ["mobile_app_pixel_9"] }` (the `notify` services that begin `mobile_app_`); save one as `notify.homeAssistant.service`.
4. `POST /api/nudges/test {}` sends "Flow can reach this device." with one button, **It arrived**, and answers `{ "ok": true }` or `{ "ok": false, "error": "not_set" | "unreachable" | "refused" | "no_service" }`.
5. The switch: `notify.homeAssistant.enabled: true` is refused (`fields['notify.homeAssistant.enabled']: 'not_ready'`) until the address, the service and the token are stored.

### 5.3 Button presses back to Flow

A `notify` token (Flow's Settings, or `POST /api/tokens { "name": "Home Assistant buttons", "scopes": ["notify"] }`) reaches exactly one route, `POST /api/nudges/answer`, and of its two forms only `{ "action": "FLOW_<VERB>_<nudge id>" }`, for a nudge Flow sent through Home Assistant (any other is `404`; a body with `id`, `verb` or `via` is `400`). It is answered `{ "ok", "already", "said" }` and nothing else; `said` never names a task, whatever "Show titles" says ("Started this.", "OK. Nothing more about this unless its date changes."), since it goes back to Home Assistant (review L1). The answer is the same answer as in Flow (the same act, journaled where it changes something, undoable in Changes, idempotent: a second press reports the first), with `answered_via: home_assistant` and the actor `integration:<token id>`. It reads nothing.

`secrets.yaml`:

```yaml
flow_notify_token: "Bearer flow_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
```

`configuration.yaml`:

```yaml
rest_command:
  flow_nudge_answer:
    url: "http://flow.lan:3000/api/nudges/answer"
    method: post
    content_type: "application/json"
    timeout: 10
    headers:
      authorization: !secret flow_notify_token
    payload: '{{ {"action": action} | tojson }}'
```

One automation:

```yaml
alias: Flow notification buttons
triggers:
  - trigger: event
    event_type: mobile_app_notification_action
conditions:
  - condition: template
    value_template: "{{ trigger.event.data.action.startswith('FLOW_') }}"
actions:
  - action: rest_command.flow_nudge_answer
    data:
      action: "{{ trigger.event.data.action }}"
```

The payload is built with `tojson`, so an action holding a quote or a backslash still reaches Flow as valid JSON (Flow then refuses what is not its own, `400` or `404`). The automation is written in the syntax of Home Assistant 2024.10 and later (`triggers:`, `trigger: event`, `conditions:`, `actions:` with `action:`); that this is the minimum version is **[assumed]**, not tried; on an older version write `trigger:` with `platform: event`, `condition:`, and `action:` with `service:`.

**The follow-up's two buttons (8b).** A follow-up (`API.md` §4h.3) said with sound while the channel is active goes to Home Assistant like any gentle nudge, with its safe title "A follow-up you asked for" and, with titles off, the body "Something you are waiting for: has it come?". Its buttons are `{ "action": "FLOW_ARRIVED_<id>", "title": "It's here" }` and `{ "action": "FLOW_LATER_<id>", "title": "Ask in a week" }`. The automation above needs no change: its condition `startswith('FLOW_')` passes both, and Flow answers them as the page's **It's here** and **Ask in a week**, with `said` naming no task (`server/test/component/ha-notify.test.js`, `a follow-up said through Home Assistant: FLOW_ARRIVED_<id> with a notify token answers it as the page does, with three fields and no title (N35)`). **Documented, not seen:** this was checked against the fake of §5 only; that the companion app shows the two buttons and that the relay passes a press is on the device checklist of the Phase 8 plan, unchecked.

`FLOW_TEST_OK` (the test's button) answers `{ "ok": true, "already": false, "said": "Flow heard that." }` (`already: true` when the relay had been seen before), records that the relay works (`relay_ok_at` in `GET /api/nudges/channel`), and the test notification is cleared at the next tick. From then on nudges carry their buttons. The fold keeps the YAML within reach afterwards ("The set-up for the buttons"): a new server address or a new notify token needs it again, and a new notify token (or one revoked) or another phone makes Flow forget that the buttons work until It arrived is pressed again. The next tick after any answer clears the nudge's tag on every device that showed it.

### 5.4 A speaker (off by default)

`notify.speaker: { "enabled", "entity", "tts" }`. An `assist_satellite.*` entity is asked to announce; any other entity is a media player spoken to through the `tts` entity (both are needed then). Only a real departure is said: a time to leave with a way there (not "Starting soon", not a pin with no way there, never level 3), said with sound, that also went to Home Assistant, and never while the night, quiet or time off holds. What is said is the nudge's `body` and nothing else, whatever **Show titles** says. At most once, ever: the delivery is marked sent before the request; a failure is recorded and never tried again. Nothing on a speaker is withdrawn.

### 5.5 Checking it

`server/scripts/ha-check.mjs` has two parts for this (beside the voice steps of §2.1):

```sh
# Flow's side: what a notify token reaches (with FLOW_TOKEN, a say token, one step more)
FLOW_URL=http://flow.lan:3000 FLOW_NOTIFY_TOKEN=flow_… node server/scripts/ha-check.mjs
# Your Home Assistant: sends real notifications to the real phone, and says so first
HA_URL=http://homeassistant.local:8123 HA_TOKEN=… HA_SERVICE=mobile_app_pixel_9 [HA_SPEAKER=assist_satellite.kitchen] [HA_CHECK_WRONG_TOKEN=1] node server/scripts/ha-check.mjs
```

The first: an action for a nudge never sent is `404`; the id and verb form is `400`; `GET /api/nudges/pending` is `403`; a `say` token on the answer route is `403`; an action with no nudge in it is `400`. It never sends `FLOW_TEST_OK`: that would tell Flow the buttons work when only the press on the phone proves it, so the relay is confirmed by pressing **It arrived** on the phone after **Send a test**. A server with no sign-in configured hears that press too. The second reports what Home Assistant **answered** to each request of §5.6's last column; what the phone **showed** it cannot see, so after each step it prints the one thing you should now see. It never prints a token.

Owner steps, outstanding:

- [ ] Run both parts; record the Home Assistant and companion app versions.
- [ ] With alarms set on the phone and Flow closed there, switch the channel on: each of the next nudges rings once (from the phone); after opening Flow on the phone, the following ones arrive through Home Assistant, once.
- [ ] A nudge answered in Flow disappears from the phone within a minute; one left alone disappears by itself when its time has passed.
- [ ] Mark each row of §5.6 seen or corrected.

### 5.6 What is assumed about Home Assistant — assumed, to be checked on the owner's instance

Nothing in this table is verified. Reading Home Assistant's documentation is not seeing the owner's version do it.

| # | Assumed | In `ha-adapter.js` | If it is otherwise | What `ha-check.mjs` does, and what only the owner can see |
|---|---|---|---|---|
| 1 | `GET <address>/api/` with the token answers `200`, and `401` for a bad token | `pingRequest`, `outcomeOf` | The "refused" wording is wrong; `outcomeOf` changes | Calls it with the token. Only with `HA_CHECK_WRONG_TOKEN=1` also with one character changed, and reports both; it says before it runs that Home Assistant may log that as a failed login, and with `ip_ban_enabled` and `login_attempts_threshold: 1` ban the machine's address (assumed) |
| 2 | `GET <address>/api/services` lists each domain's services; a phone with the companion app is `notify` → `mobile_app_<device>` | `devicesRequest`, `devicesOf` | The service name is typed in instead | Lists the phones found; fails when `HA_SERVICE` is not among them |
| 2a | That list is under 4 MB, and a phone's service name is at most 100 characters (review L2: Flow reads no more than 4 MB of any answer, and keeps at most 50 phones) | `send` (`BODY_LIMIT`), `devicesOf` (`PHONES_LISTED`, `PHONE_NAME_MAX`) | A larger list is a failure (`TooLarge`): the phones cannot be listed and are typed in; a longer name is not offered | The size of `/api/services` on the owner's instance |
| 3 | `POST /api/services/notify/<service>` with `{ title, message, data }` shows a notification; `2xx` means accepted, not shown | `notifyRequest`, `outcomeOf` | – | "Flow check 1 of 4". **Owner:** it arrived |
| 4 | An unknown service answers `400` or `404`; a bad token `401`; a token without rights `403` | `outcomeOf` | A wrong service would look like a failure and be retried until the nudge's time | Calls a service that cannot exist; reports the status |
| 5 | A second notification with the same `data.tag` replaces the first | `notifyRequest` (`tag`) | A resend after a restart shows twice: "once" is then "at most one request per recorded attempt" | "2 of 4" with the tag of 1. **Owner:** one notification, with the new text |
| 6 | `{ "message": "clear_notification", "data": { "tag" } }` removes it (Android; iOS may differ) | `clearRequest` | Withdrawal cannot be done that way | Clears the tag. **Owner:** it is gone |
| 7 | `data.actions: [{ action, title }]` shows buttons; a press fires `mobile_app_notification_action` with `data.action` the string sent, from the lock screen and a watch too | `notifyRequest` (`actions`), the YAML of §5.3 | Buttons are not attached; answers are given in Flow or by voice | Sends the test notification with It arrived. **Owner:** presses it; Flow then shows the relay seen |
| 8 | A press dismisses the notification on that device | – (Flow clears the tag after any answer) | Nothing: the clear covers it | – |
| 9 | `data.timeout` (seconds) removes the notification by itself | `notifyRequest` (`timeout`) | Only Flow's clear removes it; with Flow down a stale one stays | "4 of 4" with 20 seconds. **Owner:** it disappears by itself |
| 10 | `data.channel` names an Android channel made at first use; its importance cannot be changed by Flow afterwards | `notifyRequest` (channel "Flow", importance `default`, for what is gentle) | Sound and vibration are what the owner sets for that channel in Android | Check 2 goes there. **Owner:** the channel "Flow" exists in Android's settings; set its sound |
| 10b | A second channel, "Flow fixed dates", made the same way at its first use with importance `high`, carries a time to leave and every level 3 (a confirmed last call, a date at risk; a last call said with "about" is level 2 and goes to "Flow", review E9), so the owner can give fixed dates a louder sound than the rest. A channel "Flow" made by an earlier build at importance `high` keeps it: Android does not lower it | `notifyRequest` (`FIXED_CHANNEL`) | Both arrive alike; the owner sets them apart by hand | Check 1 goes there. **Owner:** "Flow fixed dates" exists; set its sound and whether it may break through Do Not Disturb |
| 11 | `data.ttl: 0` and `data.priority: "high"` make it arrive at once while the phone sleeps | `notifyRequest` | A nudge may arrive minutes late | **Owner:** with the screen off, check 1's arrival against the time printed |
| 12 | By default the push travels through Home Assistant's relay and Google's messaging; with "persistent connection" it stays on the local network | – | The privacy sentence is corrected | **Owner:** records which was on |
| 13 | `rest_command` with a templated JSON payload and a header from `!secret`, called by an automation on the event of row 7 | The YAML of §5.3 | The YAML is corrected; Flow's side does not change | The first part proves Flow's side; row 7 proves the loop |
| 14 | `assist_satellite.announce { entity_id, message }` speaks on a voice satellite; `tts.speak { entity_id: <tts>, media_player_entity_id, message }` on a media player | `speakRequest` | The speaker is not offered for that kind of entity | With `HA_SPEAKER`: "Flow check." once. **Owner:** heard it, once |
| 15 | A sentence trigger passes "flow be quiet" and "flow not now" on as text (§2.4, itself unchecked) | – (`POST /api/say`) | Shorter sentences are added to the trigger | The voice steps |

## 6. Sensors in (P12b)

**Built on Flow's side; nothing of it has been seen on a real Home Assistant.** Every sentence below about what Home Assistant does is **assumed, to be checked on the owner's instance**; the owner's checklist is at the end of this section. Flow's side is `API.md` §4m.

**What Phase 12a changes for Home Assistant: nothing it is sent holds a location.** An event's location is never in a nudge's title, body or detail, so it never reaches Home Assistant's notification service, a relay, a speaker or a lock screen (`places-privacy.test.js`; `API.md` §4l.6). A time to leave from a remembered way rings as "Leave by" for a typed one did, with the event's title only while **Show titles in notifications** is on. **Navigate** is a link on Flow's own Today page, never a notification button (Decision 12).

**Flow installs nothing** and collects nothing: Home Assistant pushes, Flow never polls, and the Flow app reports nothing (Home Assistant's companion app is the phone's sensor). Never wire a sensor of an employer-managed device (a work laptop's activity, a work phone): Flow has no way to tell, and it is not Flow's to know (R-16-08).

### 6.1 What each key lets Flow do

| Key | Values | What Flow does with it |
|---|---|---|
| `presence.home` | `home`, `away` | While freshly `away`, the speaker (§5.4) stays quiet; the phone still gets the nudge. Never evidence that you are up |
| `bed.occupied` | `on`, `off` | A change to `off` is evidence from the bed |
| `phone.charging` | `on`, `off` | A change to `off` is evidence from the phone |
| `phone.active` | `on`, `off` | A change to `on` is evidence from the phone (the same device: the phone alone never starts the day) |
| `computer.active` | `on`, `off` | A change to `on` is evidence from the computer |

The day is started when two **different** devices give evidence within 20 minutes of each other, within the last 20 minutes, inside the waking hours (90 minutes before your night ends, by your profile, to 6 hours after), with day shape on, on a day not already started and not started once by readings. Today then shows "Day started at 7:42 AM, from two signals" with **Undo**; nothing sounds. "Good morning", the widget or the shortcut on that day replaces the sensor's start with yours. A reading is believed for 12 hours after it was last heard; then it is unknown, and unknown behaves exactly as no sensor. Nothing is shared by default: wire only what you choose.

### 6.2 The token and the command

The token made in Settings → "Home Assistant and other voice devices" already holds the scope `signals` (§3), which reaches `POST /api/signals` and nothing else of what this section needs; a separate token with only `signals` works as well. `configuration.yaml`:

```yaml
rest_command:
  flow_signal:
    url: "http://flow.lan:3000/api/signals"
    method: post
    content_type: "application/json"
    headers:
      authorization: !secret flow_token
    payload: '{{ {"signals": [{"key": key, "value": value, "observed_at": observed_at | int}]} | tojson }}'
```

`key`, `value` and `observed_at` are the data each automation below passes (assumed, to be checked on the owner's instance: a `rest_command` template sees the call's data as variables, and not the automation's `trigger`). Flow answers `200 { "ok": true, "accepted": 1, "ignored": 0 }` and nothing else, whether or not a day started.

### 6.3 One automation per sensor

One automation per key you wire, on a state change only, never on Home Assistant's own restart states (`not_from` and `not_to` `unavailable` and `unknown`). The entity ids are made up; use your own. `observed_at` is when the state changed, in milliseconds: the parentheses matter, because in Jinja a filter binds tighter than `*` (`as_timestamp(x) * 1000 | int` would multiply by `1000 | int` and send seconds with a fraction, which Flow refuses).

```yaml
automation:
  - alias: "Flow: bed"
    triggers:
      - trigger: state
        entity_id: binary_sensor.bedroom_bed_occupied
        not_from: ["unavailable", "unknown"]
        not_to: ["unavailable", "unknown"]
    actions:
      - action: rest_command.flow_signal
        data:
          key: "bed.occupied"
          value: "{{ trigger.to_state.state }}"
          observed_at: "{{ (as_timestamp(trigger.to_state.last_changed) * 1000) | int }}"
  - alias: "Flow: phone charging"
    triggers:
      - trigger: state
        entity_id: binary_sensor.example_phone_is_charging
        not_from: ["unavailable", "unknown"]
        not_to: ["unavailable", "unknown"]
    actions:
      - action: rest_command.flow_signal
        data:
          key: "phone.charging"
          value: "{{ trigger.to_state.state }}"
          observed_at: "{{ (as_timestamp(trigger.to_state.last_changed) * 1000) | int }}"
  - alias: "Flow: phone in use"
    triggers:
      - trigger: state
        entity_id: binary_sensor.example_phone_interactive
        not_from: ["unavailable", "unknown"]
        not_to: ["unavailable", "unknown"]
    actions:
      - action: rest_command.flow_signal
        data:
          key: "phone.active"
          value: "{{ trigger.to_state.state }}"
          observed_at: "{{ (as_timestamp(trigger.to_state.last_changed) * 1000) | int }}"
  - alias: "Flow: computer in use"
    triggers:
      - trigger: state
        entity_id: binary_sensor.desk_computer_active
        not_from: ["unavailable", "unknown"]
        not_to: ["unavailable", "unknown"]
    actions:
      - action: rest_command.flow_signal
        data:
          key: "computer.active"
          value: "{{ trigger.to_state.state }}"
          observed_at: "{{ (as_timestamp(trigger.to_state.last_changed) * 1000) | int }}"
  - alias: "Flow: home or away"
    triggers:
      - trigger: state
        entity_id: person.example_owner
        not_from: ["unavailable", "unknown"]
        not_to: ["unavailable", "unknown"]
    actions:
      - action: rest_command.flow_signal
        data:
          key: "presence.home"
          value: "{{ 'home' if trigger.to_state.state == 'home' else 'away' }}"
          observed_at: "{{ (as_timestamp(trigger.to_state.last_changed) * 1000) | int }}"
```

Each of these is assumed, to be checked on the owner's instance: that the companion app gives a phone an `on`/`off` charging sensor and an `on`/`off` "interactive" (screen in use) sensor; that a bed or computer sensor of your own is `on`/`off`; that a person's state is `home` or something else (`not_home`, or a zone's name), which the presence automation turns into `away`; that `not_from`/`not_to` keep a restart's `unavailable` out; and that `last_changed` is when the state really changed. Screen time and app usage are not read (R-16-09). Presence is Home Assistant's own zone: Flow receives no coordinate. On a shared bed, wire your own side; someone else getting up reads as you (assumed: that your bed sensor can tell the two sides apart).

**Optional, presence only:** a reading is believed 12 hours. If you are often away longer than that without a change, an hourly automation that sends the current `presence.home` (a refresh) keeps it believed; nothing else needs a refresh, and none is required.

### 6.4 When it goes wrong

| What happens | What Flow does |
|---|---|
| Home Assistant is down, never wired, or the token is revoked | Nothing: the button and "good morning" as always |
| A reading not heard for 12 hours | Unknown: the speaker speaks; an old change is not evidence |
| Home Assistant's clock more than two minutes ahead of Flow's (assumed, as the rest of this table) | Every reading it dates is ignored (`ignored: 1` for each in the reply) |
| Home Assistant's clock more than twenty minutes behind Flow's (assumed) | Readings are stored, but no change is evidence: each reads as older than the twenty minutes two changes must fall in. Presence still quiets the speaker, for twelve hours from the time it carries |
| After **Clear**, or a device not heard for more than a week | Its next change does not count; the one after does |
| One device, or the phone's two keys together, at any hour | No start |
| Two devices before the waking hours (03:00) or after them (15:00) | No start |
| Home Assistant restarts and sends every state again, a retry, or out of order | The same value is a refresh, never evidence; an older `observed_at` is ignored |
| Home Assistant restarts after a night down and its states carry the restart's time (assumed, to be checked on the owner's instance: `last_changed` is not kept across a restart) | Two keys can read as changed "now": the day starts at the restart, if that is inside the waking hours. Today's line says when; **Undo** or "good morning" corrects it |
| A time in seconds, not milliseconds | `400`, `"milliseconds expected"`; part four of `ha-check.mjs` (below) shows it before any automation runs |
| A wrong "away" while you are home | The speaker stays quiet for up to 12 hours; the phone still rings. **That's wrong** in Settings ends it |
| A start too early (the phone and the laptop at 5:50, then back to sleep) | Nothing had begun, so no block moved; the line says 5:50. "Good morning" later replaces it, or **Undo** |

**Two cases added in Phase 14 (as designed, not seen on a real Home Assistant):**

| What happens | What Flow does |
|---|---|
| A reading arrives long after its sensor changed (Home Assistant was down, or the phone was offline, and the state is sent when it returns) | Stored as any reading; in `GET /api/signals` it carries `late_minutes` once it arrived 20 minutes or more after the time it carries (`API.md` §4n.3), so the list can say so. It is still believed or not by the rules above |
| A sender whose clock is ahead of Flow's by more than two minutes | Every reading it dates is refused as from the future (`ignored`); the list shows the key as not heard |

What Flow knows is in Settings → "Home Assistant and other voice devices" → **What Flow knows right now**, once a reading has arrived: each reading, how old, from which token; **That's wrong**; **Clear**. Turning off "Starts the day when two of your devices say you are up" (Settings → Changes → What Flow does by itself) stops starts and keeps the readings.

### 6.5 Checking Flow's side first

`ha-check.mjs` part four sends, as the `signals` token, every key and value with `dry: true` (checked and counted, never stored), one time in seconds to see it refused, and one read of `/api/status` to see it out of reach (`403`). It stores nothing and says so.

```sh
FLOW_URL=http://flow.lan:3000 FLOW_SIGNALS_TOKEN=flow_… node server/scripts/ha-check.mjs
```

Owner steps, outstanding (none done; every item is unchecked and not verified):

- [ ] Part four with a `signals` token: every key accepted with `dry`, a time in seconds refused, the token refused on `/api/status`.
- [ ] One automation per sensor fires once per change, and not when Home Assistant restarts.
- [ ] `observed_at` arrives in milliseconds (Settings → What Flow knows right now shows the right time).
- [ ] Two mornings with the day started by itself: was the time right, to within twenty minutes?
- [ ] One morning with only the phone picked up: nothing started.
- [ ] One morning with Home Assistant stopped: the button and "good morning" as before.
- [ ] One restart of Home Assistant in the morning: did a start appear at the restart's time?
- [ ] **Undo** on Today's line on the phone; then the widget's tap.
- [ ] **That's wrong** on a wrong reading; **Clear**.
- [ ] Out of the house with the speaker on: a time to leave reaches the phone and the speaker is silent; in Home Assistant's history no call from Flow holds a sensor's name or value.
- [ ] A week of use: on how many mornings was the day started by itself, and how many were wrong?

## 7. What lives where

| Concern | Home Assistant | Flow |
|---|---|---|
| Speech to text, wake word, text to speech | Yes | No (Flow's own dialog keeps its Whisper path) |
| Deciding what a sentence means | Only "does it start with Flow" | Everything else |
| Tasks, plan, memory | Nothing | Everything |
| Device control | Everything | Nothing |
| Notification transport | Yes | Decides content, timing, escalation, withdrawal |
| Sensor collection | Yes (12b) | Stores the few current readings it is sent, one per key, no history (12b) |

## 8. Later options, and when they would be justified

| Option | What it adds | Justified when |
|---|---|---|
| Flow as a conversation agent through a small custom integration | No prefix needed; a dedicated Assist pipeline whose agent is Flow, with Home Assistant's "prefer handling commands locally" keeping device control | The prefix is used many times a day and is felt as friction |
| Exposing an Ollama-compatible chat endpoint from Flow so Home Assistant's built-in Ollama integration can use Flow as its model | Same as above without a custom integration | Only if the built-in integration can send an authorisation header and tolerates non-streamed replies; both [assumed] unknown. Evaluate before the custom integration |
| Flow entities in Home Assistant (next action, free-until as sensors) | Dashboards and automations on Flow state | The owner wants a wall display or automations such as "dim the lights when a focus session starts" |

None of these is planned. The REST approach is expected to be sufficient.
