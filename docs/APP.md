# Android app: current state, and what each phase adds

The phone is where most of Flow's promise is kept or broken: a thought is spoken there, a reminder arrives there, the next thing to do is glanced at there. Until now each phase treated the app as "it inherits the web UI; keep it compatible". This document changes that. It records what the app does today, where a thought can still be lost or the phone can mislead, what each roadmap phase must add **natively**, and the rule every later phase plan follows.

The measure for every item is the owner's own (spec §1, §29, §38): does it reduce what has to be remembered, decided or tapped? Intelligent in the background, simple in the foreground.

Audited on 2026-12-10 against `flow_calendar_app` branch `feat/session-tokens` (commit `9a23c4e`) and `flow_calendar_server` branch `feat/stable-scheduler` (commit `d3aeea9`). Paths starting `app:` are in `flow_calendar_app`; all others are in this repository. The implementation plan for the first batch is `app:docs/plans/2026-12-10-app-catch-up.md`.

Statements about Android are marked **[doc]** when they come from the platform's documented behaviour and were not checked on a device, and **[device]** when they must be confirmed on the owner's phone before being relied on. This machine has no JDK, so nothing native was built or run for this audit; the app's JavaScript suites were run (132 tests, 100% coverage).

---

## 1. What the app is today

### 1.1 Shape

A Capacitor shell. `app:vite.config.js` compiles this repository's `web/src` through the `@flow` alias, so the whole UI is the server's UI. The app adds a connect screen, three small Capacitor plugins written in Java, a widget and a quick-settings tile, and registers itself with the shared UI through the hooks in `web/src/platform.js` (`speech`, `onData`, `SettingsExtra`, `onSignOut`, `oidcLogin`).

Two facts shape everything below:

1. **No native code talks to the Flow server.** The only network call in `app:android/app/src/main/java` is the APK download from GitHub (`Updates.java:34`). The server address and the session token live in the WebView's `localStorage` (`flow_server_url`, `flow_token`), which Java cannot read. Every native surface therefore works by starting the WebView and letting the page do it.
2. **Everything the page knows reaches the phone only while the page is running.** The widget's data and the reminder alarms are written from `platform.onData`, which the shared UI calls after a successful full load (`web/src/App.jsx:143`).

### 1.2 Per surface

| Surface | What it does today | Server calls and credential | Offline | App process dead |
|---|---|---|---|---|
| **Connect screen** (`app:src/ConnectScreen.jsx`) | Checks the address is a Flow server, stores it, reloads into the shared UI. On an Authelia-only server starts the app sign-in in the browser | `GET /api/health`, `GET /api/auth`, no credential; `POST /api/auth/logout` with the old `x-auth-token` when switching server (`app:src/AppSettings.jsx:15-31`) | Says it cannot connect | – |
| **Sign-in** | Password: the shared `Login` screen stores the session token. Authelia: `app:src/oidc.js` opens the browser with a challenge, receives `com.flowcalendar.app://auth?code=…`, trades it at `POST /api/auth/oidc/token` | As listed | Error text | The deep link relaunches the app and the sign-in finishes (`app:src/native.js:117-127`) |
| **The shared UI in the WebView** | Calendar, tasks, Inbox, voice dialog, settings; a five-minute reload while visible (30-second revision polling once P3's UI is built in) | Everything through `web/src/api.js` with `x-auth-token`. A `401` removes the token and shows the sign-in screen (`web/src/api.js:38-42`) | Shows the last saved plan read-only (`flow_snapshot`); captures made in the voice dialog are queued in `localStorage` (`web/src/capture.js`, at most 100) | Nothing runs |
| **Voice dialog** (`web/src/components/Voice.jsx`, speech from `app:src/native.js:47-93`) | Tap the microphone, speak, then choose **Create with AI** or **Save for later**. Speech is the phone's recogniser through `@capacitor-community/speech-recognition`, or, if the server has Whisper configured, a recording sent to `POST /api/ai/transcribe` | `POST /api/ai/assist`, `POST /api/capture`, `POST /api/ai/transcribe`, session token | Typed or recognised text can be saved to the device queue. A Whisper recording cannot be transcribed and is dropped (see F3) | – |
| **Share → "Add to Flow"** (`app:android/…/FlowIntentPlugin.java:45-81`, manifest `SEND text/plain` on `MainActivity`) | Starts the app, which opens the voice dialog with the shared text in the text box. Nothing is stored until a button in the dialog is pressed | None by itself | As the voice dialog, once it is on screen | Starts the app first (WebView, sign-in check, eight requests), then the dialog |
| **Quick-settings tile "Flow voice"** (`VoiceTileService.java`), **widget microphone**, **launcher shortcut "Voice add"** | Start the app with `flow-action://voice`; the voice dialog opens empty. The owner then taps the microphone, speaks, and taps a save button | None | As the voice dialog | As share. On a locked phone Android asks for the unlock first **[doc]** |
| **Widget "Next up"** (`NextUpWidget.java`, `WidgetPlugin.java`, `app:src/upcoming.js`) | Shows up to three lines, `time · title` (or `Now · title`), from a list of the next 48 hours (at most 20 items) that the page pushed at its last full load; a microphone and a "+" (new task form). Android redraws it every 30 minutes (`widget_next_up_info.xml`), which only drops items that have ended | None | Shows what it has | Shows what it has, with no sign of how old it is. After 48 hours without opening Flow: "Nothing scheduled soon. Open Flow to sync." |
| **Reminders** (`app:src/reminders.js`, `@capacitor/local-notifications`) | On every full load, cancels and re-creates one alarm per upcoming block (and event, optional) for the next 48 hours, at most 60, a chosen number of minutes before the start. Task reminders carry **✓ Mark done** and **Snooze 10 min** | `PATCH /api/tasks/:id { status: "done" }` with the session token, sent by the page (`app:src/reminders.js:124`) | Alarms already set still fire. "Mark done" fails and posts "Couldn't mark … done" | Alarms already set fire (exact alarms, allowed in Doze; re-armed after a reboot by the plugin's boot receiver). **Both buttons open the app**: the plugin builds them as activity intents, so the WebView must start before anything happens |
| **Self-update** (`app:src/updates.js`, `UpdaterPlugin.java`, `Updates.java`) | At start, on return to the app and every six hours while it runs: reads the latest GitHub release, compares its build number with the installed one, downloads the APK, refuses it unless it is signed with the same key, and installs it (silently on Android 12+ once Flow installed itself) | GitHub only | Tries again later | Does nothing |
| **Back button, safe areas** | Back closes the top dialog, else leaves the app | – | – | – |

The standalone PWA (`flow-pwa.zip`) has the connect screen, the shared UI, a service worker for the shell and a `share_target`; none of the native surfaces.

### 1.3 Release path

`app:.github/workflows/release.yml` runs on every push to the app's `master` (and by hand). It checks out **the server's `master`**, builds the PWA and a signed APK, and publishes `v1.0.<run number>`; the run number is also the APK's `versionCode`. The installed app finds a newer build by reading the third number of the latest tag (`app:src/updates.js:24-27`, `:52`).

---

## 2. Findings that matter

Ordered by how directly they can lose a thought or mislead. "Fix" names where the remedy is planned.

| # | Finding | Evidence | Consequence | Fix |
|---|---|---|---|---|
| F1 | **The phone may not have P1–P3 at all.** An app build is cut only when the *app* repository's `master` changes, and it compiles the *server's* `master`. In the local clones the server's `master` contains neither the capture inbox, nor session tokens, nor the stable scheduler (they are on `feat/capture-inbox`, `feat/voice-front-door`, `feat/stable-scheduler`), and the app's `master` is three commits behind `feat/session-tokens` | `app:.github/workflows/release.yml:11-14`, `:39`; `git branch` in both clones | Until the server branches are merged and an app build is cut afterwards, the installed app has the old dialog: the AI being down is an error, and nothing said offline is kept. Not verified against GitHub (no network use in this audit) | Catch-up task 2; standing rule §7 |
| F2 | **Text handed to the app by another app is not stored until a button is pressed, and can vanish before the button exists.** The native side consumes the share intent and passes the text as a URL parameter or an event; the shared UI turns it into dialog state. If the session has expired, the sign-in screen is shown instead and signing in reloads the page: the text is gone. The same happens on the "Could not reach the server" screen (Retry reloads) and on the connect screen | `FlowIntentPlugin.java:75-79`; `app:src/native.js:131-136`; `web/src/App.jsx:70-76`, `:168-169`, `:272`, `:276` | A shared article, message or address is silently lost exactly when the owner did the right thing. With P2's sessions this is now reachable on a normal day (session ended, server restarted with a new password, Authelia session at the end of its life) | Catch-up tasks 4 and 6 (native path); shared-UI fix S1 for the PWA |
| F3 | **With Whisper configured, a spoken thought cannot survive a failed transcription.** The recording is posted to `/api/ai/transcribe`; on any failure (no network, Whisper down, `401`) the error is shown and the audio is discarded. A `401` here does not lead to the sign-in screen, because this call does not go through `api()` | `web/src/components/Voice.jsx:30`, `:71-86` | Offline, or with Whisper down, voice capture does not work at all on a Whisper server; the owner must notice and type it again | Catch-up task 9 (quick capture keeps the recording); shared-UI fix S2 |
| F4 | **"Flow will send it when the server is reachable" is true only while the app is open.** The device queue is sent after a successful full load of the page and at no other time | `web/src/App.jsx:144-151`; `web/src/components/Voice.jsx:8` | A thought captured offline and followed by closing the app stays on the phone until Flow is next opened. A task with a deadline inside it is not planned meanwhile, and Home Assistant's "what am I forgetting" cannot know about it | Catch-up tasks 4 and 5 |
| F5 | **Nothing shows what is waiting on the phone.** The Inbox badge counts captures the server refused, not captures still queued | `web/src/App.jsx:255` | The owner cannot tell "sent" from "still here" | Catch-up tasks 5 and 10; shared-UI fix S3 |
| F6 | **The widget and reminders are only as fresh as the last time Flow was on screen, and do not say so.** Nothing refreshes them in the background. A block moved from another device, a task added through Home Assistant, a calendar import or the server's own replanning is unknown to the phone until the app is opened. After 48 hours reminders stop without notice | `app:src/native.js:110-113`; `app:src/reminders.js:12`, `:98-116`; `NextUpWidget.java:60-82` (stores `updated`, never shows it) | The better capture gets without opening the app, the less often the app is opened, and the staler these become. A reminder can fire for a block that has moved | Catch-up tasks 10–13 |
| F7 | **"Mark done" and "Snooze" open the app.** They are activity intents; the action is carried out by the page after the WebView has started | `@capacitor/local-notifications` `LocalNotificationManager.kt:243-262`; `app:src/reminders.js:119-153` | A one-tap action becomes "app comes to the front, loads, maybe asks for sign-in". They do not work from a watch **[doc]** | Catch-up task 12 |
| F8 | **Signing out or switching server leaves the old plan on the phone.** Both sign-out paths clear the token and the saved plan; neither clears the widget's list nor the pending alarms | `app:src/AppSettings.jsx:34-39`; `web/src/App.jsx:287-296` | Reminders for the previous server's tasks keep firing for up to 48 hours; the widget keeps showing them | Catch-up task 1 |
| F9 | **No native surface can handle a `401`, because none makes a request.** The session token is invisible to Java | §1.1 | Not a defect today; it becomes the first design question as soon as anything native talks to the server | Catch-up task 3 |
| F10 | **Everything the app captures is marked `app`.** The sources `share` and `voice` exist in the API and are never sent | `web/src/components/Voice.jsx:187`, `:224`; `docs/API.md` §2 | Shared text (someone else's words) cannot be told from the owner's own. P9's rule that imported content has no authority over tools (scenario 25) needs that distinction | Catch-up tasks 6 and 7; shared-UI fix S4 |
| F11 | **Self-update depends on the shape of the tag.** The build number is the third number of the tag. If the app adopts the server's semantic versions, `v1.1.0` reads as build 0 and the phone never updates again | `app:src/updates.js:24-27`, `:52` | A silent end to updates | Catch-up task 2 |
| F12 | **Voice from the tile costs three taps and a full app start**, and a phone unlock | §1.2 | Not a loss; it is the overhead the owner asked to remove | Catch-up task 7 |
| F13 | **Reminder text on the lock screen is the task title.** No lock-screen-safe version is set | `app:src/reminders.js:76-79` | Requirement R-24-06 is unmet on the phone | Catch-up task 12 (safe public version); P7 (`body` and `private_body`) |

### Fixes that belong in the shared UI (`web/src`, this repository)

They help the PWA and the in-app dialog and are too small to wait for a phase. Each needs its own tests in `web/test`.

| # | Fix | Where |
|---|---|---|
| S1 | Keep text that arrived by share or launch across the sign-in reload (hold it in `sessionStorage` until the dialog has shown it) | `web/src/App.jsx:70-76`, `:168-169` |
| S2 | When transcription fails, keep the recording in the dialog and offer **Try again**; treat `401` as every other call does | `web/src/components/Voice.jsx:71-86` |
| S3 | Show "Waiting on this device (n)" in the Inbox and count it in the badge | `web/src/App.jsx:255`, `web/src/components/Inbox.jsx` |
| S4 | Send `source: "voice"` when the words came from the microphone and `"share"` when they arrived by share | `web/src/components/Voice.jsx:187` |

---

## 3. How the native side is built from now on

Four small pieces carry every enhancement below. They are built once, in the catch-up plan, and reused by each phase.

1. **A session the phone can read.** The page copies the server address, the session token and what the server supports into app-private native storage whenever they change. Native requests send the same `x-auth-token`. A `401` sets "sign-in needed": native surfaces keep accepting input, say so on the widget, and never ask for a password themselves.
2. **An outbox.** Captures (and later one-tap actions) are written to the phone's storage first, each with an idempotency key and the time it was said, then delivered by a background job when a network is present. The server's idempotency rules (`docs/API.md` §1.4) make every retry harmless.
3. **A plan cache.** The data the widget and reminders are computed from, refreshed by the page when it loads and by a background job otherwise, with the time it was fetched.
4. **One Java client** for the few endpoints these need. It is the only native code that knows URLs.

The Capacitor page stays the only place with screens for reviewing, editing and settings. Native code captures, shows a glance, and carries out one-tap actions; it never grows a second UI.

Two rules keep the two sides from drifting:

- **Older servers.** Before using a new endpoint the native side knows, from what the page last loaded, whether the server has it; otherwise it falls back to today's behaviour (open the dialog). A `404` at run time is treated the same way and remembered.
- **One source of logic.** When a calculation is needed with the app closed, it moves to Java and the JavaScript copy is deleted. From P7 the server supplies the reminder list ready-made and the calculation disappears from the app altogether.

---

## 4. What each phase gives the phone

"Inherited" arrives through `web/src` at the next app build with no app work. "Native enhancement" is app work the phase's plan must contain. Requirement and scenario IDs are from `docs/REQUIREMENTS_TRACEABILITY.md`.

| Phase | Inherited through `web/src` | Missing on the phone without native work | Native enhancement | IDs | Acceptance on the phone |
|---|---|---|---|---|---|
| **P1** Durable capture inbox | Inbox panel; **Save for later**; automatic fallback when the AI is down; device queue with `captured_at` | F2, F3, F4, F5, F10, F12: durable only after a button inside a running WebView; delivery only while open; nothing visible; unmarked source | **Outbox** with background delivery. **Share saves at once** (source `share`), shows "Saved", returns to the app the owner was in. **Quick capture**: tile, widget microphone and launcher shortcut open a small sheet that listens immediately, stores natively (source `voice`) and closes; typing as fallback; works over the lock screen, write-only. The page's own queue is handed to the outbox. With Whisper configured, quick capture keeps the recording until the owner's server has transcribed it | R-05-06, R-05-07, R-05-08, R-05-09, R-32-12, R-29-12, R-38-01; S-13, S-19 (captures) | Airplane mode, Flow force-stopped: share a text and speak a thought from the tile; each says "Saved on this phone". Restore the network **without opening Flow**: both appear in the server's inbox within the background job's delay, once each, with their source and the time they were said. Repeat with the session ended: both wait, the widget says "Sign in to Flow · 2 waiting", and they arrive after signing in |
| **P2** Voice front door | Session sign-in and sign-out; the token section in Settings | F9; no way to ask Flow something on the phone without Home Assistant (whose set-up is still unverified, `docs/HOME_ASSISTANT.md` §2.4); F1, F11 | **Session copy** and "sign-in needed" handling in every native surface. **Quick capture goes through `POST /api/say`** when the phone is unlocked, so "what's next" is answered on the sheet and a thought gets the server's own confirmation; locked or unreachable, it is a plain capture. **Release path**: a build is cut when the shared UI changes; the update check no longer depends on the tag's shape | R-25-02 (as the fallback door), R-32-14, R-32-15, R-24-06; S-14 (a retried delivery from the phone creates one capture) | Unlocked: tile → "what's next" shows the server's sentence. Locked: the same words are saved and nothing from the plan is shown. A capture whose reply was lost is delivered again by the job and exists once. After a server release, the phone installs a build carrying its UI without anyone pushing to the app repository |
| **P3** Truthful, stable scheduler | Revision polling; pin; "Must be done by then"; reasons and options; the two-devices notice | F6, F7, F8: the widget is a plan the owner looks at, and it can be days old without saying so | **Plan cache and background refresh** (one small `GET /api/revision`, a full fetch only when it changed) feeding the widget and the alarms. **Widget says how old it is** when it could not refresh, and **when something cannot meet its deadline** (count from `issues`). **Reminders set natively**; **Done** and **Snooze** act without opening Flow, queue when offline, and send no `version` so they cannot overwrite another device's edit. Sign-out clears the phone | R-32-10, R-34-03, R-24-07 and R-24-09 (first part), R-21-05, R-29-05; S-15, S-24 (first part), S-20 (visible on the widget) | Flow closed: add a task from another device; within the refresh delay the widget and the next reminder reflect it. Move a block: the old alarm does not fire. No network for three hours: the widget says "as of 14:05". Tap **Done** on a reminder with Flow force-stopped: the task is done on the server and Flow never comes to the front |
| **P4** Operating profile and day shape | Day profiles, availability, block kinds on the calendar, the day-start button | The widget and reminders treat every block alike; starting the day needs the app or Home Assistant | Widget and reminder wording follow the block kind ("Break until 15:15"; no "up next" alarm for a recovery block). **"Start my day"** is the widget's one line until the day has started (`POST /api/day/start`, idempotent per day). "I'm awake" by quick capture needs no app work (it is a `/api/say` intent) | R-10-01, R-10-02 (voice and manual), R-29-04, R-13-08 (first part); S-01 | Before the day is started the widget offers exactly one thing; one tap starts it and the plan appears. A break is shown as a break and does not buzz as work |
| **P5** Freedom and next action | Today dashboard as first screen; explanations | The two questions asked most ("what now", "how long can I keep going") need the app opened | **The widget becomes the Today glance** from `GET /api/today`: the one next action, a live countdown to the next necessary transition, the next commitment. It says "estimated" when the server does, and also whenever the phone's own outbox is not empty (the server cannot know about those thoughts). The questions by quick capture need no app work | R-26-01, R-26-03, R-12-01, R-29-02; S-30 (in the app) | A glance at the home screen answers both questions without a tap. With two thoughts still on the phone the widget says the answer is an estimate |
| **P6** Focus sessions, Reset My Day, undo | Start, Extend, Reset buttons; journal and undo | A session lives on a screen that is closed while working | Reminder gains **Start**. A running session is **one ongoing notification** with a system-drawn timer and **+30 min**, **Done**, **Pause**; when an extension does not fit, the notification shows the server's reason and the largest extension that does. No foreground service. "Reset my day" and "undo that" by quick capture only | R-13 (session rows), R-12-03, R-24-04 (start, extend, complete), R-33 (undo by voice); S-03, S-05, S-17 | Start from the reminder, extend from the lock screen, finish from the watch **[device]**, never opening Flow. A refused extension says why in the same notification |
| **P7** Server-driven notifications and coaching | The in-app list becomes a view of the outbox; quiet-hours settings | Everything in this phase is a phone promise | The alarm list comes from `GET /api/notifications/pending`; the Java reminder calculation is deleted. Buttons post acknowledgement verbs through the outbox (idempotent). A row cancelled or moved on the server is withdrawn at the next refresh. `body` is the lock-screen text, `private_body` the unlocked text. One Android notification channel per escalation level, so sound and vibration are set in Android, not in Flow. Rows that the Home Assistant channel delivers are not also alarmed locally (the server marks the channel). Honest limit: something decided after the last refresh cannot arrive without push; that is Home Assistant's job (owner decision 2) | R-23-10, R-23-11, R-23-12, R-24-01 to R-24-11, R-13-08, R-05-17; S-09, S-10, S-24, S-19 | Flow force-stopped for a day: block reminders still arrive; a moved block's old reminder does not; acknowledging on the phone removes it from the in-app list and from Home Assistant; the locked screen shows only the safe text |
| **P8** Projects, goals, open loops, checkpoints | Project and goal views; capacity warning; open-loops answer | Dictating a checkpoint at the moment of stopping; "am I forgetting anything" cannot see the phone's outbox | The session notification gains **Save checkpoint**, which opens quick capture for one sentence. A checkpoint queued offline carries `captured_at` so the server attaches it to the session that was running then (the P8 plan must define this). Quick capture adds "and N thoughts on this phone are not sent yet" to any open-loops answer while its outbox is not empty. "Open project" from a notification needs a new open-view hook in the shared UI | R-15 (checkpoint rows), R-20 (open loops), R-24-04 (save checkpoint, open project); S-16, S-06, S-07 | Stop work, tap, say one sentence, pocket the phone; the next session's start notification carries the resume line |
| **P9** Conversational assistant and memory | The assistant replaces the dialog; conversations; memory view | A follow-up question from the server needs a second turn | Quick capture keeps `conversation_id` for one follow-up turn (the sheet listens again). An action that needs approval shows **Confirm** and **Cancel**, only when unlocked. Share stays a capture and is always marked `share`, which the injection boundary relies on. `/api/ai/assist` is removed one release after an app build that no longer calls it is out (§7 rule 4) | R-06 (continuity), R-30 (approvals); S-25, S-26 | A follow-up is answered by voice on the same sheet. A shared page containing instructions is stored as content and changes nothing |
| **P10** Household upkeep and energy | Maintenance views; energy declarations | Nothing new; it rides on P7 | Chore reminders use a quiet channel and never escalate; **Done** is "I already did it". "I'm tired" by quick capture. No widget controls for energy | R-19, R-18; S-10, S-11 | A chore reminder is silent, has one button, and stops when ignored |
| **P11** Learning and weekly review | Review view; learned values | – | The weekly review arrives as one P7 notification that opens the view. Nothing else | R-22, R-28; S-08 | – |
| **P12** Real-world awareness | Locations, travel table, travel blocks | Leaving on time is a phone moment | "Leave by 14:20" through P7 with a **Navigate** button that hands the address to the maps app (no location permission). The Flow app still collects no location, movement or usage data: those come from the Home Assistant companion app. "I'm heading home" by quick capture | R-17, R-16-09, R-10-02, R-10-04, R-34-05, R-34-06; S-04, S-27, S-28 | A travel reminder leads to navigation in one tap; Flow's permission list is unchanged |
| **P13** Advanced intelligence | Whatever views it adds | – | None | – | – |
| **P14** Hardening | Accessibility of new views; export | The phone's own reliability evidence | TalkBack and large-font pass for the widget, the quick-capture sheet and notifications; the device checklist of the catch-up plan becomes a recorded check per release; measured battery use of the background jobs; the emulator workflow becomes a required check once stable; a stated minimum server version; removal of the leftover notification plugin | R-29-13, R-34-05, R-35 | All phone steps of the thirty scenarios have a recorded check on the owner's device |

### Phone-specific requirements and where they live

| Requirement | Home |
|---|---|
| Existing native notifications, widget, quick voice shortcuts, offline schedule viewing are preserved (spec §2) | Every phase; the catch-up plan keeps each and changes how three of them work |
| Never silently lose a captured thought; offline capture (R-05-08, R-32-12) | P1 native (outbox, share, quick capture) |
| Android's default-assistant workflow (R-25-02) | Home Assistant keeps the assistant gesture (P2). Flow's own door is the tile and widget; see §6 for why Flow does not take the assistant role |
| Notifications: native channel, actions, acknowledgement, withdrawal, no app open (R-23-10, R-24-01 to R-24-11) | Groundwork in the P3 batch (native alarms, receiver actions, background refresh); complete in P7 |
| Wearables (R-24-02) | Not built separately. A paired watch mirrors Android notifications and their buttons once the buttons are receivers rather than activities **[doc]**, **[device]**; otherwise through Home Assistant |
| Nothing sensitive on the lock screen (R-24-06) | Quick capture is write-only when locked (P1); a safe public version of each reminder (P3 batch); `body` and `private_body` (P7) |
| Platform restrictions investigated, reliable mechanisms (R-24-08) | §5 of this document; confirmed on the device in P7 |
| Phone activity as a day-start signal; one overnight touch is not morning (R-10-02, R-10-04); phone signals (R-16-09) | P12, from the Home Assistant companion app. The Flow app reports nothing |
| No excessive battery use (R-34-05) | No collection at all; two system-scheduled jobs and exact alarms only (§5); measured in P14 |
| Phone and desktop edit the same task (S-15) | P3 through the shared UI; native one-tap actions send no `version` and one field |
| Today dashboard with voice capture (R-29-02) | P5 widget plus the quick-capture button it already has |
| Location and travel (spec §17) | P12: a Navigate button; no location permission in Flow |
| Mobile-first, Android and PWA compatibility (R-29-13) | Standing rule §7; P14 |

---

## 5. Android constraints that shape the design

| Constraint | What it means here |
|---|---|
| The WebView's storage is private to the page | Native code needs its own copy of the server address and token; the page writes it (§3) |
| The server's CORS list allows `x-auth-token` and `Idempotency-Key`, not `Authorization` | The page cannot use an integration token. Native code is not a browser and can send any header, but uses the session token so one sign-in covers everything |
| A session ends (`SESSION_DAYS` unused for password sessions; a fixed lifetime for Authelia) | Native use of the token renews a password session, so the phone normally stays signed in. Authelia sessions will end on schedule: native surfaces must keep accepting thoughts while signed out and say "sign in" in one place |
| Background work is scheduled by the system. A periodic job runs at most every 15 minutes; in Doze it is deferred to maintenance windows; an app the owner rarely opens is put in a bucket that delays jobs by hours **[doc]** | "Refreshed in the background" means "usually within the hour, sometimes much later". The widget therefore shows how old its data is instead of promising freshness. Having a widget on the home screen and tapping Flow's notifications keep the app in a favourable bucket **[doc]** |
| "Network available" is not "server reachable" (a LAN-only or Tailscale address) | A delivery job can run, fail and back off for a long time. The periodic refresh job also retries the outbox, opening Flow sends at once, and the widget shows the waiting count |
| Exact alarms: `USE_EXACT_ALARM` is granted without a prompt on Android 13+ to calendar and alarm apps; the manifest declares it. Alarms set to fire while idle are throttled to roughly one per 9–15 minutes per app in Doze **[doc]** | Reminders fire on time. Two reminders a few minutes apart on an idle phone may arrive together. Notification permission is still a runtime prompt on Android 13+ |
| Alarms and scheduled jobs are cleared by a reboot (alarms) or by a force stop (both) | A boot receiver re-arms alarms from the stored list (the current plugin already does). After a force stop nothing runs until Flow is opened once: state this in the README; some manufacturers force-stop on swipe-away **[device]** |
| A server cannot wake an app that is not running without a push service | Anything decided after the phone's last refresh does not arrive through Flow's app. The Home Assistant companion app is the channel for those (P7, owner decision 2). No Firebase |
| A notification button may not start an activity through a receiver on Android 12+; a button may be a receiver that does work in the background for a few seconds | One-tap actions are receivers that write to the outbox and return. They never open Flow |
| The microphone is available only to an activity on screen | Quick capture is a small activity, not a service. It may show over the lock screen (`showWhenLocked`) **[device]**; the microphone permission must have been granted once inside Flow, because a permission prompt cannot be answered while locked |
| On-device speech recognition exists only on some phones and languages (Android 12+) **[device]** | Quick capture prefers it (works with no network), falls back to the default recogniser, then to typing. With Whisper configured it records instead |
| Lock-screen shortcut slots on current Pixel phones offer a fixed list, not arbitrary apps **[doc]**, **[device]** | The lock-screen entry is the quick-settings tile, which is reachable from the locked shade |
| Widgets are static views redrawn by the app or every 30 minutes at the earliest; a countdown can be drawn by the system (`Chronometer`) without redraws | "Time until the next transition" (P5) costs no battery |
| A sideloaded app updates only to builds signed with the same key | Already handled by `Updates.java`; the release workflow refuses to publish unsigned builds |
| No JDK on the development machine | Java is compiled and tested only in CI (`android` job: lint, Robolectric tests, JaCoCo at 100%) and on the emulator workflow. Behaviour that only a real phone shows is listed as a device checklist in each plan and stays unverified until the owner runs it |

Not requested and not needed: exemption from battery optimisation, a foreground service, location, activity recognition, usage access, contacts, calendar or SMS permissions.

---

## 6. What not to build, and why

| Idea | Why not | What would change the answer |
|---|---|---|
| Flow as the phone's assistant app (the long-press gesture) | The owner wants Home Assistant as the one voice surface, including device control; taking the gesture would remove "turn off the kitchen light" from it. The tile and widget already give one-tap capture | Home Assistant's set-up (`docs/HOME_ASSISTANT.md` §2.4) fails on the owner's phone, or the "Flow, …" prefix is felt as friction. The cost is then one intent filter on the quick-capture activity |
| Firebase or any push service inside the app | A cloud dependency and an account for one user; Home Assistant's app already holds a push connection | Owner decision 2 in `ARCHITECTURE.md` §13 |
| A review step, or a second "review first" share target, when sharing | A choice at the moment the owner wants to get back to what they were doing. The inbox is the review, later, and has Delete | Shares are regularly wrong in a way the inbox cannot fix |
| A permanent "capture" notification | Permanent clutter to save one swipe; the tile is one swipe away on every screen including the lock screen | – |
| Speaking answers aloud from quick capture | Home Assistant speaks; the in-app dialog has "Speak replies". A third voice needs a setting and a rule for when to stay silent | The owner uses the tile while driving |
| Widget options, several widgets, buttons on the widget for Reset My Day, energy, pin | One glance, one capture button. Each extra control is a decision on the home screen; a destructive one-tap there is a mistake waiting | – |
| Editing tasks or events offline, with merging | `ARCHITECTURE.md` §9: the only offline write is capture. One-tap **Done** is the single queued action, and it is one field | – |
| Native versions of the Inbox, Today or any other screen | Two UIs to keep equal. Native code shows a glance and takes input; the page does the rest | – |
| Location, movement, screen or app-usage collection in Flow | Privacy and battery cost for signals Home Assistant's app already has (R-34-05) | The owner stops running the companion app |
| A Wear OS app or tile | Mirrored notifications with working buttons cover start, done and extend | – |
| Keeping audio after it has been transcribed | R-05-11 is challenged for the server; the phone keeps a recording only until its text is stored | Something needs the audio |
| A wake word or always-listening in the app | Battery, and it duplicates Home Assistant | – |
| A separate device token so captures are delivered even when the session has ended | More moving parts (create, store, revoke, show in the token list) for a case the widget already makes visible | An Authelia session's end is seen to strand captures more than rarely. Sketch: on sign-in the page creates a token with scopes `capture` and `say`, hands it to the outbox, and revokes it on sign-out |
| A new setting for any of the above | The catch-up batch adds no setting. Its whole visible surface is one status line on the widget, one small capture sheet, and one row in Settings that appears only when something is waiting | – |

---

## 7. Standing rule for every phase plan

From P4 on, a phase plan is not complete without the following. Reviewers reject a plan that says only "inherited through `web/src`; no app change".

1. **An "App" section with real tasks.** It starts from this document's row for the phase and lists: what arrives through `web/src`; each native enhancement as a task with exact files, behaviour and tests; and anything in the row that the plan drops, with the reason. If a phase truly has nothing native (P11, P13), the section says so in one sentence and names what was considered.
2. **Tests at every level that applies, named per task:** unit (Vitest), component (React Testing Library), Android JVM (Robolectric, JaCoCo), instrumented where a real intent or receiver is involved, and Playwright against the phase's server branch. Requests that native code sends are checked against the real server from the Playwright suite using the same fixture the Java tests use. The app's 100% coverage gates stay.
3. **Both directions of compatibility, as tests:** the new app against the previous server release (a new endpoint answering `404` falls back to today's behaviour), and the previous app build against the new server.
4. **Nothing the installed app calls is removed** until an app build that no longer calls it has been released and one more server release has passed.
5. **The overhead check, written down:** for each enhancement, one sentence saying what the owner no longer has to remember, decide or tap. An enhancement that adds a control states which control it replaces. No new setting without a line explaining why a default cannot serve.
6. **A device checklist** for what no automated test can show (lock screen, Doze, the real recogniser, a watch), run by the owner and recorded in the pull request. Unchecked items are listed as unverified, never implied.
7. **The phase ends with an app release step:** merge the app branch after the server release, confirm that the release workflow published a signed build compiled from that server commit, confirm on the phone that Settings → Updates shows the new build, and update this document (section 1 and the phase's row) and the traceability rows whose test column names `A`.

---

## 8. Not verified

- Whether a released APK already contains P1 or P2 (F1): judged from local branches only.
- Every **[doc]** and **[device]** statement above: no Android build or device was available.
- Whether the owner's server has Whisper configured or uses Authelia; both change which catch-up tasks matter most (tasks 9 and the "sign-in needed" path).
- Home Assistant as the phone's assistant (`docs/HOME_ASSISTANT.md` §2.4) is still an outstanding owner step; the choice in §6 not to take the assistant role assumes it will work.
- That a capture sent first through `/api/say` and again through `/api/capture` with the same key and text is recognised as one. `docs/API.md` §1.4 and §3 say so; the catch-up plan adds an end-to-end test for it.
