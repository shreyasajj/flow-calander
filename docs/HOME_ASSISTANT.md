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
| Alternative wiring | `intent_script` with `action` and a `speech` template that can read the action's result as `action_response` | [verified]; wildcard lists in `custom_sentences` YAML are [assumed] |
| Actionable phone notifications | `notify.mobile_app_<device>` with `data.actions: [{ action, title }]`; a tap fires the event `mobile_app_notification_action` with `action` (and on Android the notification's other data, including `tag`) | [verified] |
| Replace or withdraw a notification | `tag` to replace; `message: clear_notification` with the same `tag` to withdraw | [assumed] |
| Speak on a speaker | `tts.speak` or `assist_satellite.announce` | [assumed] |

No custom integration, no add-on, no HACS component.

## 2. Voice in (P2)

### 2.1 Configuration on the Home Assistant side

`secrets.yaml`:

```yaml
flow_token: "Bearer flow_xxxxxxxxxxxxxxxxxxxxxxxx"
```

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
      device: "{{ trigger.device_id | default('unknown') }}"
      key: "{{ key }}"
    response_variable: flow
    continue_on_error: true
  - set_conversation_response: >-
      {% if flow is defined and flow.status in [200, 201] %}{{ flow.content.spoken }}
      {% elif flow is defined and flow.content is mapping and flow.content.spoken is defined %}{{ flow.content.spoken }}
      {% else %}I couldn't reach Flow. Please say that again in a moment.{% endif %}
```

`context.id` is unique per automation run and identical across Home Assistant's own retry of the same run [assumed]; if it proves otherwise the key is generated once in the `variables` step.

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
- A repeat with the same `Idempotency-Key` creates nothing and returns the original answer (scenario 14).
- `spoken` never says something was created unless the transaction committed.
- The answer arrives within `wait_ms` plus a small margin; `rest_command`'s 10-second timeout is above the 6-second wait.

## 3. Credentials and transport

- One integration token per Home Assistant instance, created in Flow's Settings, scopes `say`, `read`, `signals`, `notify`. It cannot read memories, change settings, delete anything or create tokens.
- The token is shown once and stored hashed. Revoking it in Flow cuts Home Assistant off immediately.
- The token lives in `secrets.yaml`, never in automations.
- For notifications Flow needs a Home Assistant long-lived access token (stored in Flow's settings, write-only in the API) with which it calls `notify` services. It is used for nothing else.
- Transport: plain HTTP on the same host or a trusted LAN is acceptable; otherwise the owner's existing reverse proxy with TLS. Flow is not exposed to the internet for this integration: Home Assistant reaches Flow on the local network, and the phone reaches Home Assistant through whatever remote access Home Assistant already has.
- Flow's rate limit (600 requests per minute per address, `server/src/index.js:29-34`) is far above what a voice surface produces.

## 4. Retries and failure behaviour

| Failure | What the user hears | What happened |
|---|---|---|
| Flow unreachable | "I couldn't reach Flow…" from the automation's fallback | Nothing stored. The only loss case; mitigated by the phone app's own offline capture queue (P1) |
| Flow slow, Home Assistant times out at 10 s | The fallback sentence | The capture **was** stored. Saying it again within two minutes is recognised as a duplicate |
| Model unavailable | "Saved. … I'll sort it out when it's back." | Stored, queued, retried by Flow |
| Token revoked | "I couldn't reach Flow…" | `401`; visible in Home Assistant's log |

Home Assistant does not retry `rest_command` by itself. An optional `repeat` block (up to two more attempts when `flow.status` is undefined) is safe because of the idempotency key.

## 5. Notifications out (P7)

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
