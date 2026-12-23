# ◆ Flow Calendar

A **self-hosted auto-scheduling calendar for your whole life — work and home in one place**.

**Get it:** [server releases (Docker)](https://github.com/shreyasajj/flow-calander/releases/latest) · [Android app & PWA](https://github.com/shreyasajj/flow-calendar-app) ([download the APK](https://github.com/shreyasajj/flow-calendar-app/releases/latest/download/flow-android.apk))

Give Flow your tasks (how long they take, when they're due, how important they are), your meetings, and your hours — and it automatically timeblocks your week for you. Job tasks go into your **work hours**; chores, errands, gym and family time go into your **personal hours** (evenings and weekends). Every time anything changes, the plan is worked out again in milliseconds, and what is already planned stays where it is unless something that matters more needs the time.

![Flow Calendar](docs/screenshot.png)

## Features

- **Auto-scheduling** — tasks are packed into free slots between your meetings, earliest-deadline-first with priority tie-breaking (ASAP → High → Medium → Low).
- **💼🏠 Work & personal in one calendar** — every task has a life area: Work tasks are scheduled inside your work hours, Personal tasks inside your personal hours (weekday evenings + weekends by default, fully configurable). The windows can overlap; Flow never double-books a moment.
- **A plan that holds still** — every change replans in milliseconds, but blocks keep their place while it still works for them: nothing in the next two hours moves because of something else, and a block you pin (📌 on the calendar) never moves at all. Miss a block? Once its time has passed it is planned again, even with no app open.
- **Honest about what won't fit** — tasks that can't finish before their deadline are flagged with ⚠ on the calendar and in the task list. Tick **Must be done by then** on a task and Flow plans it before everything else; if it still can't make it, the task says how much won't fit and what is in the way (a meeting, another task, your hours), and offers choices that were checked to work — move the deadline, cut the estimate, allow shorter blocks, start another task later — one tap each.
- **☀ Day shape** — Flow plans your day the way you work: sessions of about 2½ hours with a 45-minute break after each, a short gap when you switch from one kind of activity to another, about 65% of your personal time planned and the rest left free, and nothing after 23:30. Tap **Start my day** (or say *"good morning"* / *"I'm awake"*) and today is planned again from the moment you got up; your work hours stay where they are. Each day has a type (usual, office day, day off, travel, recovery) that you pick from the day's header on the calendar. Give a meeting or a task travel time before and after under **More**, and nothing is planned on the way. One switch in **Settings → Day shape**; the numbers sit under *Advanced*, each with its default. See [docs/OPERATING_PROFILE.md](docs/OPERATING_PROFILE.md).
- **☀ Today: what now, and until when** — Flow opens on *Today*: the one thing to do now with one sentence of why (and at most two other things that also fit), whether this is your time and until when ("Free until 18:30 · 1 h 30 min left — then leave for “Dinner”"; working hours are never called free), your next appointment and the open time left today. *Deadlines* shows the first dates you owe with when each should be started (a safety margin of 25% of the work, set under *Settings → Day shape → Advanced* while day shape is on); *Could I take time off?* checks the next hour, two hours or tonight and says what would move or be late — it changes nothing and reserves nothing. While Flow is missing something (a thought not yet sorted, an inbox item still open, a calendar that failed to sync) the answer is marked **Estimate** and says what is missing. On the calendar, a block more than two hours ahead that is not pinned and has no hard date is drawn lighter: it may still move; opening it says why it is there. A deadline that only fits if you work longer one day offers exactly that ("Work until 18:30 on Thursday"), and the day's menu can take the extra hours back. By voice: *"what should I do now"*, *"am I free"*, *"how long can I keep going"*, *"can I take tonight off"*, *"give me another hour"*, *"what are my deadlines"*, *"why"*.
- **↶ Undo** — after a change you make (a task added, edited, marked done or deleted, a block pinned, a day type or extra hours set, an inbox item applied, a day started or reset, time taken off), a line at the bottom says what happened with **Undo** for 10 seconds (it stays while the pointer or keyboard is on it). **Settings → 🕘 Changes → Recent changes** lists what was changed, by whom (you, Flow by itself, a buddy, Home Assistant) and when, with **Undo** on each line that can still be taken back. An undo is all or nothing: if something the change touched has been edited since, Flow refuses, says what changed, and changes nothing. Taking a change back gives back the plan of before when nothing else has been planned since; later, the things are given back and the plan is made again. On the phone, **✓ Mark done** on a reminder is followed by a quiet notification with **Undo** for two minutes. By voice, *"undo that"* takes back only what you said to Flow in the last 15 minutes.
- **What cannot be undone** — a change to a repeating event or its series, and a change to an event that came from an imported calendar (the calendar owns it); settings, day shape, the day types themselves and the usual week (choosing a type for one date can be undone), calendars and buddies (these are listed only as "Settings changed", "A calendar was added" and the like, without their values, because some hold passwords); Home Assistant tokens (Settings lists when each was made, last used and revoked); an undo itself (there is no redo: do the thing again); a change whose details are more than 7 days old; and any change after which time worked was recorded, which is never set back. Each such line says why it cannot be undone. **What Flow does by itself** (in the same section) lists what Flow changes without asking (planning, tasks from what you say, a buddy's task) and what it never does by itself: it never deletes a task, an event or a project. Tasks made from what you say can be switched off there.
- **↻ Reset my day** — when the day has fallen apart, **Plan the rest of today again** on *Today* (or *"reset my day"* by voice, or the installed app's *Reset my day* shortcut) plans what is left of today again from now: meetings, pinned blocks and the work you already reported stay, a block you were in the middle of is let go and planned again, only today's share of free time is filled, and what does not fit goes to later days. Flow says what moved and where, names a hard deadline it can no longer meet, never counts what you did not do, and the reset can be undone. It works with day shape on or off. On *Today*, a **Could I take time off?** check that says yes (or yes with a cost, which it says) now offers **Take it**: the time is held as an ordinary event called "Time off" and the plan moves around it. A no is never taken by accident: **Take it anyway** is a separate step, and the plan then reports what is short.
- **▶ Focus sessions** — on *Today*, **Start** begins working on the recommended task (or one of the alternatives, or any open task from its form with **Start now**, or *"start working on the report"* by voice). Flow holds that time in the plan until the session's end, even past the task's estimate, and Today shows the task, the minutes run and until when, with three buttons: **Done**, **+30 min**, **Pause** (**Stop for now** and **Discard** sit behind *More*). **+30 min** (or *"give me another hour"*) is granted when nothing you owe is in the way; otherwise Flow says what is in the way and how much would fit, and only when the cost is a hard deadline does it offer **Extend anyway** as a separate step. When the time is up and nothing is in the way, the session goes on by itself half an hour at a time, never past your longest focus length (switch it off under *Settings → Changes → What Flow does by itself*). **What is counted:** the minutes the session actually ran, paused time excluded, added to the task once; minutes you report yourself meanwhile are not counted again; Discard takes its minutes back. **What is not:** a pause of more than 15 minutes gives its time back to the plan (Resume is still offered), and after **Stop for now** the task is not offered again until the time it held has passed. A start, an extension and Done can be undone from the undo line; a pause or a stop is a record of time worked and stays. On the installed app a running session is one notification with the same three buttons, and a task's reminder offers **Start**.
- **Task chunking** — long tasks are split across free slots, never smaller than the "min block size" you set per task.
- **📱 Mobile PWA** — fully responsive (1-day view on phones, 3-day on tablets, week on desktop) and installable: open it on your phone and choose *Add to Home Screen*. Bottom nav with a big mic button.
- **🎤 Voice / AI task capture (Ollama)** — tap the mic and say *"I need to finish the pricing deck by Friday afternoon, about two hours"* or *"remind me to mow the lawn this weekend"*. Your own [Ollama](https://ollama.com) server extracts the title, description, priority, duration, deadline, project/sprint (creating it if new) and whether it's work or personal — you confirm, and Flow finds a slot. The same assistant creates timed and repeating events (*"gym every weekday at 7am"*), changes existing ones (*"move my dentist appointment to Thursday afternoon"*), and asks you a short follow-up question when something essential is missing.
- **📥 Inbox: nothing you say is lost** — say or type several things at once; Flow keeps the words, sorts them into tasks, ideas and notes, and catches up by itself if the AI model was down. Clear to-dos ("I need to…", "remind me to…") become tasks straight away; ideas and notes wait in the inbox until you want them.
- **↻ Repeating events** — daily, weekly on chosen days, or monthly, every N days/weeks/months, optionally until a date. Repeats never double-book you: if an occurrence would clash with another event it moves to the nearest free time that day. Mark a repeat **Fixed time** when it has to happen at exactly that time (a class, a standing meeting) and it stays put; tick **Stays in its original time zone** as well when it is an appointment with other people, so it keeps its real moment when you travel. Edit or delete one occurrence or the whole series.
- **🔊 Spoken replies, hands-free planning** — switch on *Speak replies* in the AI dialog and Flow reads its answers out loud with your Whisper server's text-to-speech (or the device's voice), so you can plan in the car without looking at the screen. Ask about your plan too: *"what's my plan today?"*, *"when am I free tomorrow?"* — the AI answers from your events and planned work in a couple of spoken sentences.
- **🌍 Follows your time zone** — Flow plans in the time zone you're in. With *Follow this device's time zone* on (the default), opening the app somewhere new switches the plan over: work hours and repeating events ("gym at 7 AM") stay at the same local time, while one-off and imported events keep their real moment and show at the new local time. A fixed repeat marked **Stays in its original time zone** (a standing call with people elsewhere) keeps its real moment too. Turn it off in **Settings → Time zone** to pick a zone by hand.
- **🔒 Fully local speech-to-text (optional)** — by default the mic uses your browser's speech recognition; point Flow at a self-hosted Whisper server (any OpenAI-compatible `/v1/audio/transcriptions` endpoint, e.g. [speaches](https://github.com/speaches-ai/speaches) or LocalAI) and audio is recorded in the browser and transcribed on **your** hardware instead. Combined with Ollama, the entire voice→task pipeline never leaves your machines.
- **⇅ Google Calendar / CalDAV import** — subscribe to ICS feed URLs or CalDAV calendars; events sync every 15 minutes and become busy time the scheduler works around (all-day events are shown but don't block your hours). Handles timezones and recurring events.
- **⇅ Two-way sync** — for CalDAV calendars (Nextcloud, Radicale, Baïkal, Fastmail…) Flow can also **push your scheduled blocks back**, so your plan shows up in every calendar app; a block that moves keeps its calendar entry (one update, never a delete and a new entry), and blocks are removed when their work is done. Plus a **secret iCal feed URL** of your whole Flow schedule that you can subscribe to from Google Calendar (*Other calendars → From URL*), Apple Calendar or Outlook.
- **🤝 Buddy scheduling (federation)** — link a friend's Flow instance with a shared secret. When you create a task you can send it to *their* calendar: their instance automatically finds time for it. If it fits, it's booked and you're both notified; if it doesn't fit, **they get notified that you tried, and you get notified that it couldn't be added**.
- **🏠 Voice through Home Assistant** — say *"Flow, remind me to order an Ethernet cable"* or *"Flow, what's next"* to Home Assistant's Assist (on a speaker, or your phone's assistant button) and hear Flow's answer. Thoughts go to the inbox; "what's my plan today" and "what's next" are answered straight from your calendar, also when the AI is down, and *"Flow, I'm awake"* (or *"good morning"*) starts your day and reads you its plan. *"Flow, reset my day"*, *"Flow, clear my evening"* and *"Flow, undo that"* change the plan and say what moved; each can be taken back, and a hard deadline is never given up by voice. Home Assistant gets a token that can do this and nothing else. See [Home Assistant](#home-assistant).
- **🔔 Flow speaks up** — Flow says the few things worth interrupting you for, on its own, once each: when to leave for a meeting, that the next block is starting, that owed work is best started now, the last moment that still keeps a fixed date, and that a fixed date no longer fits. The one waiting is at the top of *Today* with its buttons (**Start**, **Not now**, **Done**, **OK**, **Let it slip**) and **Why?**; the bell lists what Flow said, buddy messages among it. Gentle ones wait while you are in a focus session, at night, during time off or while you asked for quiet (**Quiet until tonight**); a time to leave is always said. Nothing already true when you upgrade is said, and no more than a couple of gentle ones an hour. Switch it off under *Settings → Changes → What Flow does by itself*. From the next release of the Android app, each one is an alarm on the phone with the same buttons, set whenever the app's page runs: with Flow closed the phone rings only what was known when it last ran, and one that no longer applies says so and changes nothing. With Home Assistant set up (below), they reach your phone through its companion app with Flow closed, once each, and are taken away there when they stop applying.
- **📣 When Flow is closed** — *Settings → When Flow is closed* connects Flow to Home Assistant: the address and a long-lived token, **Find my phone**, **Send a test** (pressing **It arrived** on the phone proves the buttons come back), then one switch. Optional: hide task names in those notifications, and let a speaker say that it is time to leave (never a name, never at night). What Home Assistant does is taken from its documentation and has not yet been seen on a real instance; see [docs/HOME_ASSISTANT.md](docs/HOME_ASSISTANT.md) §5.
- **☀️ Today in brief** — a quiet link on *Today* ("The day in review" in the evening), or *"Flow, brief me"*: the day's commitments, when to leave, where to start, what is owed and the free time, or in the evening what was done and what comes tomorrow. Read only when asked.
- **Projects** ("sprints") — color-coded, reflected on calendar blocks. Each project has a state: **active** (planned), **paused**, **an idea** (never planned), **finished** or **dropped**. Only an active project's undated work is planned; anything with a date stays planned whatever the project's state, so pausing never hides a deadline. *Tasks → Projects* lists what is active (with its next task and the last note), paused, ideas and what finished lately, with older finished and dropped projects folded under *Earlier*; the sidebar's project list opens it. Activating a fourth project asks first (the limit is 3, `projects.active_limit`): keep it as an idea, activate it instead of one that is active, or activate it anyway. An idea in the inbox can be kept as a project idea in one tap.
- **📝 Where you left it** — after **Stop for now** or **Done**, one optional line on *Today* asks "Where did you leave it?"; the words are kept exactly as typed. The next time you start that task (or another task of the project), *Today* and the session say "Last time, …:" with the step you named, or the start of the note. By voice: *"checkpoint: …"*, *"where was I"*, *"what are my projects"*, *"pause project X"*, *"activate project X"*. A project's notes can be read, changed and deleted in its form.
- **⏳ Waiting, and "Am I forgetting anything?"** — mark a task as waiting on someone or on another task and it stops asking for your time until it is here (a task with a date stays planned); ask Flow to check back on a day you choose, and it asks once, with **It's here** and **Ask in a week**. One quiet link on *Today* (or *"Flow, am I forgetting anything?"*) lists what may be slipping, and says first when it cannot be sure.
- **🗣 Talk to it about "that"** — *"what should I do now"*, then *"move that to tomorrow"*, *"add that to the Flow project"* or *"mark that done"*: Flow knows which task "that" is (the one it last named or made, for 15 minutes, on any device) and changes only that one thing, with **Undo** beside its answer in the 🎤 dialog. When a name fits two or three tasks or projects, Flow asks once ("Which one: ‘Report draft’ or ‘Report review’?") and the next sentence, or a button, answers. None of this needs the AI model.
- **🧠 Remembered** — say or type *"remember that the stopcock is under the sink"* or *"I decided that we use the grey tiles"*, and Flow keeps your words exactly, as a note or a decision. *"What do I know about the stopcock?"* reads it back. *Inbox → Remembered* lists, finds, edits, files under a project, deletes (with undo) or forgets for good. What is remembered changes nothing in the plan and is never sent to the AI model.
- **🏠 Kept up at home** — *Tasks → Home* keeps the chores you choose, each with how often (every N days, at most M days) and how long. Flow keeps the dates and shows on *Today* only today's few that fit your daily minutes (25 by default), each with a tick; a tick never brings another one in. Say *"I cleaned the kitchen and did the laundry"* or *"the dishes are done"* and the dates move, also when said offline. *"What needs doing at home?"* answers. Nothing about chores ever rings, and nothing moves in the calendar.
- **😴 A tired day** — tap **Something easier** (under the task *Today* recommends) or say *"I'm tired"*: for the rest of the day easy work is recommended first, and anything with a date stays where it is. The calendar does not change. It ends by itself at the end of the day, or with **Back to normal** or *"I'm feeling productive"*. *"I want something easy"* names one or two light tasks; *"I need a break"* takes time off for your break length.
- **⏱ Start sooner where work runs over** — when the tasks of a project (or of one kind of activity) that you timed with a focus session have kept taking longer than you estimated, Flow has you start sooner before a date, from the next morning on. Your estimates are never changed and no block moves: only the "start by" of dated work comes earlier, and the deadline row says why ("Flow allows 50% more time here: …"). Nothing is learned until five tasks of one group are started and finished on this version, and nothing is shown until something is. *Settings → Changes → What Flow does by itself* has the one switch and, under it, what was learned, each with **Clear** (which can be undone).
- **🗓 The last seven days** — a quiet link at the foot of the opened brief on *Today*, or *"how did my week go"*: what was done, time in focus, dates met, projects finished, what was done at home and what Flow changed by itself, then at most one thing you could change (for an untouched project, **Pause it**). Read only when asked: never pushed, stored or scored, and nothing that was not done is counted.
- **Authelia / OIDC login** — sign in with your identity provider, or enable optional password protection. Every device gets its own session, and **Sign out** ends it.
- **Single container, single SQLite file** — trivial to run, back up, and migrate. No accounts, no telemetry.

## Install the server (Docker)

Every change merged to `master` is published as a [GitHub Release](https://github.com/shreyasajj/flow-calander/releases/latest) and a Docker image for **amd64 and arm64** (so a Raspberry Pi 4/5 works too):

```
ghcr.io/shreyasajj/flow-calendar-server:latest    # newest
ghcr.io/shreyasajj/flow-calendar-server:X.Y.Z     # a specific release
```

### Option 1: Docker Compose (recommended)

```bash
mkdir flow && cd flow
curl -LO https://github.com/shreyasajj/flow-calander/releases/latest/download/docker-compose.yml
# edit docker-compose.yml: set TZ to your timezone (the starting zone; the app can change it later), and APP_PASSWORD if it's reachable from the internet
docker compose up -d
```

Open http://localhost:3000. Done.

### Option 2: plain Docker

```bash
docker run -d --name flow-calendar --restart unless-stopped \
  -p 3000:3000 -v flow-data:/data -e TZ=America/New_York \
  ghcr.io/shreyasajj/flow-calendar-server:latest
```

### Option 3: build it yourself

```bash
git clone https://github.com/shreyasajj/flow-calander.git
cd flow-calander
docker compose up -d --build
```

### Updating

```bash
docker compose pull && docker compose up -d
```

Your tasks and settings live in the `flow-data` volume and survive updates. The release notes for each version are on the [releases page](https://github.com/shreyasajj/flow-calander/releases).

**Signing in again once, after the update that brings session tokens.** Before it, signing in with `APP_PASSWORD` handed the password back to the device as its token. Now each sign-in gets its own random session token, and the password is no longer accepted as a token. So **every device that signed in with the password is asked to sign in once more** (browser, PWA and the Android app; anything waiting on the device to be sent is kept and sent after you sign in). Devices signed in through Authelia stay signed in. Scripts that sent the password as `x-auth-token` must sign in first; see [API](#api).

**How long a password sign-in lasts.** A device stays signed in while you use it, and is signed out after `SESSION_DAYS` (default 30) without use. **Sign out** ends that device's session at once (and, with Authelia, the browser's sign-in sent with it). Changing or removing `APP_PASSWORD` signs every password device out at the next start.

**Buddy secrets in an older app build.** The server no longer lists a buddy's secret in `GET /api/buddies`; it is shown once, when the buddy is added. An app build from before this update showed a *generated* secret only from that list, so with an older build a new buddy's secret cannot be seen. Until the app is updated: type your own secret when adding the buddy (and give the same one to your friend), or add the buddy in the web UI the server hosts, which shows the secret once with a **Copy** button.

**What you will notice after the update that brings the stable plan.** It changes the database twice (schema 4 and 5, each with its automatic backup below); there is nothing to do by hand.
- **The plan holds still.** Blocks keep their place and their ids between changes; reading the plan never moves anything.
- **An ASAP task no longer pushes aside the next two hours.** A new ASAP task takes the first free time after what is already planned to start within two hours.
- **Finishing early leaves a gap.** Completing a task does not pull later work forward; the gap stays until you ask for a fresh plan (`POST /api/schedule/replan` with `{"fresh": true}`), or until a deadline needs the time.
- **Existing tasks are "soft"-deadline tasks**, which is how they behaved before: the deadline orders the work and warns. Tick **Must be done by then** on the ones that must be.
- **Two-way CalDAV calendars are rewritten once.** The first sync after the update deletes each entry Flow pushed before and puts each block under its new, lasting name; from then on a block that moves is a single update. If the calendar server refuses a delete, the old entry can show beside the new one until the next sync tries again. Subscribed feeds (Google Calendar) see each block's UID change once.
- **An app build from before this update keeps working** (it reloads every five minutes and its edits go through); update the app to get the pin, the reasons and the two new checkboxes.

**What you will notice after the update that brings day shape.** It changes the database once (schema 7, with its automatic backup `backups/flow-pre-v7-…`); there is nothing to do by hand.
- **With day shape off, the plan is made as before.** Your work and personal hours become the *Usual* day type and Settings shows the same hours. Flow plans identically to the previous version, apart from three planner fixes of this version (a window whose end the clock skips, an option another task pays for, a block in progress of a deferred task), so a block those fixes do not touch keeps its place and its id.
- **The calendar offers day shape once.** **Turn on** plans with sessions, breaks and a free night from then on; **Not now** keeps the plan as it is and the offer goes away. You can change your mind under **Settings → Day shape**.
- **Settings are checked.** A setting Flow does not know, or hours without a time, are refused with the field named, and nothing is saved. Hours whose end is before their start (20:00–02:00) now mean "until the next morning".
- **An app or a page from before this update keeps working** with the new server; it does not show breaks, day types or the start button until it is updated.

**What you will notice after the update that brings Today.** It changes the database once (schema 8, with its automatic backup `backups/flow-pre-v8-…`): one empty table for extra hours. No block moves; there is nothing to do by hand.
- **Flow opens on Today**; the calendar is one tap away.
- **An app or a page from before this update keeps working** with the new server; it opens on the calendar and does not show Today, deadlines, the check, "Why here" or extra hours until it is updated. A new app against an older server does the same.

**What you will notice after the update that brings undo.** It changes the database once (schema 9, with its automatic backup `backups/flow-pre-v9-…`): two empty tables for the list of changes. No block moves; there is nothing to do by hand.
- **Recent changes starts empty.** Only changes made after the update are listed and can be undone.
- **Every change is recorded** from then on: changes to tasks, events, projects, pins, days and the inbox with what they changed (kept 7 days, so they can be undone), anything else as a line that names no value. The list keeps 90 days or 5,000 lines.
- **An app or a page from before this update keeps working** with the new server; it shows no undo line, no Changes section, no reset and no **Take it** until it is updated. A new app against an older server does the same.

**What you will notice after the update that brings focus sessions.** It changes the database once (schema 10, with its automatic backup `backups/flow-pre-v10-…`): one empty table for sessions. No block moves; there is nothing to do by hand.
- **"Give me another hour" now acts** while a session runs: it extends the session when nothing you owe is in the way, and says what is in the way otherwise. With no session running it answers as before and changes nothing.
- **An app or a page from before this update keeps working** with the new server; it shows no Start, no session and no session switch until it is updated, and a session started elsewhere shows there as the planned block of its task. A new app against an older server does the same.

**What you will notice after the update that brings project states and notes (8a).** It changes the database once (schema 14, with its automatic backup `backups/flow-pre-v14-…`): five columns on projects and one empty table for notes. Every project you have starts **active**, so no block moves on the day of the upgrade and nothing is said; there is nothing to do by hand.
- **Nothing about projects is shown or said until you open *Tasks → Projects*.** If you have more than three projects they are all active and the tab says so ("8 active · limit 3"); Flow asks about the limit only when you activate one or make a new one there. To change the limit, set the profile key `projects.active_limit` (1–20; there is no Settings row for it).
- **A meeting you declined, or one your calendar marks free, no longer holds time.** From the first replan after the update, work may be placed in that time (Flow already did not remind you to leave for it). Tentative and unanswered invitations, and every event of a calendar whose address Flow does not know, hold time as before. If Settings shows the wrong address for a calendar, a meeting you accepted could be read as declined: check each calendar's address under *Settings → Calendar feeds*. `GET /api/status` says how many events hold no time (`plan.events_not_held`).
- **The evening review on the page no longer ends with "Anything on your mind?"**: the capture box is on the same screen. Said aloud, the question is still asked once a day.
- **A Home Assistant token that was refused stays refused** until you save the channel again or press **Send a test**; Flow no longer tries it every 15 minutes (Home Assistant can ban an address after repeated failed sign-ins).
- **A last call for a fixed date says "about" less often**, and when it is confirmed it comes at the true last moment, which may be later than before.
- **An app or a page from before this update keeps working** with the new server: the sidebar lists your projects as before, and it shows no Projects tab, no states, no notes and no "Last time" until it is updated. A new app against an older server does the same.

**What you will notice after the update that brings waiting and "Am I forgetting anything?" (8b).** It changes the database once (schema 16, with its automatic backup `backups/flow-pre-v16-…`): four empty columns on tasks. Nothing waits until you say so, so no block moves on the day of the upgrade and nothing is said; there is nothing to do by hand.
- **A task can wait on someone or on another task.** In a task's form, under **More**: "Waiting on" (who or what), "Ask me on" (when to ask whether it came) and "After" (another open task). A waiting task with no date is not planned, and its row says why ("Waits on Sam since Wed"); **It's here** on the row plans it again. A task after another is planned by itself once that one is done or deleted. By voice: *"I'm waiting on Sam for the report"*, *"the report is back"*, *"what am I waiting on"*.
- **A task with a date that waits stays planned.** A date is never hidden by a wait: Flow keeps planning it, may recommend it, and says its last call as before, with "Waits on Sam · planned, it is due Fri" on the row. If the thing has not come by then, that last call is the moment to chase it.
- **A follow-up exists only when you ask for one.** Give "Ask me on" a time (or say *"… ask me in a week"*) and Flow asks once at that time, gently, at most two a day with a sound, never at night or in a session: "A follow-up you asked for", with **It's here** and **Ask in a week**. Without a time Flow never asks, and no time ends a wait by itself.
- **"Am I forgetting anything?"** is a quiet link on *Today* (also the installed app's shortcut, and by voice). It lists dates that do not fit, work with no place or no room, what waits, the inbox, and projects that need a look, and says first when it cannot be sure (a thought the AI has not sorted, a calendar that failed). Under an active project on *Tasks → Projects*, one quiet line may say "No next step.", "Everything in it waits.", "No time planned in the next seven days.", "Not touched for 3 weeks." or "Nearly done: …". None of it is ever a notification or a badge.
- **At the project limit** the question also says how much of the new project's work would find no room in the days Flow plans ahead; it never lists anything as delayed.
- **An app or a page from before this update keeps working** with the new server: it shows no waiting fields and no question, and a follow-up rings on an older app without its buttons. A new app against an older server shows none of it.

**What you will notice after the update that brings "that", questions and Remembered (9a).** It changes the database once (schema 17, with its automatic backup `backups/flow-pre-v17-…`): one empty table for what you ask Flow to remember. No block moves on the day of the upgrade and nothing is said; there is nothing to do by hand.

- **Some sentences that were thoughts are now commands**, by rule and without the AI: "move / push X to tomorrow", "not today", "add X to the P project", "mark X done", "remember that …", "I decided that …", "what do I know about …", "what did I decide about …", "what was I working on yesterday", "what is open", "I changed my mind" (undo). "Remember to …" is still a thought, sorted by the AI as before.
- **A name that fits two or three things is asked about**, once, instead of becoming a thought or "say the whole name": answer within two minutes with "the first one", "the second one", its name, or "never mind". With four or more Flow asks for the whole title.
- **A note said with no session open and no project named** ("checkpoint: …") is remembered, not sent to the AI as a thought.
- **The 🎤 dialog answers a command at once**, before the AI is asked, and shows **Undo** beside what it changed. A question shows its options as buttons.
- **A task saved with a new project at the limit asks first** (keep the project as an idea, activate it anyway, or no project). An undo that brings a project back past the limit is done and says so.
- **Settings → AI shows what the model is sent**, and says so plainly when its address is not on your network.
- **An app or a page from before this update keeps working** with the new server: the dialog goes to the AI as before (its replies are unchanged), there is no Remembered tab, and a new project from the task form is made active as before. A new app against an older server shows none of it.

**What you will notice after the update that brings home upkeep and a tired day (Phase 10).** It changes the database once (schema 18, with its automatic backup `backups/flow-pre-v18-…`): two empty tables, for what is kept up at home and for a tired day. No block moves on the day of the upgrade and nothing is said; there is nothing to do by hand.

- **Tasks has a third tab, Home**, offering ten common chores to confirm once. Until one exists, *Today* shows nothing about home.
- **Some sentences that were thoughts are now answers or commands**, by rule and without the AI: "I'm tired", "I didn't sleep well", "I'm feeling productive", "back to normal", "I want something easy", "I need a break", "I'm not ready to start yet". "I cleaned the kitchen" and "the dishes are done" stay thoughts until a chore of that name is kept under Home.
- **The morning brief** gains one line about home when something is due; the evening says what was done at home, never what was not.
- **An app or a page from before this update keeps working** with the new server: it shows no Home tab, no line at home and no tired button. A new app against an older server shows none of it.

**What you will notice after the update that learns where work runs over and answers "how did my week go" (Phase 11).** It changes the database once (schema 19, with its automatic backup `backups/flow-pre-v19-…`): one empty table for what is learned, and two columns on focus sessions (the task's estimate and what was already done when a session starts). No block moves on the day of the upgrade and nothing is said; there is nothing to do by hand.

- **Nothing changes until something is learned**: five tasks of one project (or kind of activity) started in a focus session and finished on this version. Sessions from before the update teach nothing. From the morning after, a dated task of that group may say an earlier start, with one sentence of why on its deadline row and as the last sentence of why on *Today*. No estimate, block, last call or date moves.
- **Settings → Changes → What Flow does by itself** has one more row with its switch, on. A list appears under it only once something is learned.
- **Today's brief, once opened, ends with a quiet link "The last seven days".** "How did my week go", "weekly review" and "review my week" are now answers (they were thoughts); "start weekly review" and "weekly review is done" keep their meaning for a task of that name.
- **Projects can say two more things**: time has gone in and nothing was finished in two weeks, or the project is growing faster than it is done.
- **An app or a page from before this update keeps working** with the new server: it shows none of this. A new app against an older server shows none of it either, and asks for nothing it cannot answer.

**What you will notice after the update that remembers the way there (Phase 12a).** It changes the database once (schema 20, with its automatic backup `backups/flow-pre-v20-…`): two columns on events (where it is, and whether you gave its travel) and one empty table for the ways there. Every event's travel stays as it was; no block moves on the day of the upgrade and nothing is said; there is nothing to do by hand.

- **From the next sync, an event knows where it is**: the location your calendar wrote. An event's travel form shows it. Events made in Flow gain **Where** under More (not on a repeat).
- **The first time you give an event at a place its travel, Flow remembers it for that place**, and every event ahead there has the same way, said "as last time". A different number on one event stays on that event, with one tap to use it for every event there. Flow never invents minutes: a place with no number gets one link on *Today*, **Add the way there**. Online meetings, "home" and the like are not places.
- **On a phone, *Today* has Navigate** beside the next commitment that has a place: it opens your maps app at the place. It is never on a notification.
- **Settings → Ways there** lists each place with its two numbers, **Clear** and **Clear all**, and the switch **Keep where my events are** (on).
- **What is stored about places, and what a backup holds.** `flow.db` holds each event's location as the calendar wrote it (and **Where** for your own) and, per place, the text as first seen and two numbers. No coordinates. A location goes into no notification, prompt to the AI, published feed, buddy's answer, log line or line in the list of changes; no token reaches it. The list of changes keeps, as it keeps titles, a copy of an event you made in Flow, location included, until you turn the switch off. **Clear** removes a remembered way (the events keep their locations); the switch off (on the page, or `places.enabled` off through the profile) removes every location and remembered way, the list of changes' copies included. Both are for real and cannot be undone: Flow overwrites what it deletes (SQLite's `secure_delete`), and after the switch off it empties the write-ahead log, so no unused page of `flow.db` keeps the text. A backup taken before (yours, or `backups/flow-pre-v…`) still holds what was there when it was taken: delete those copies too if that matters. The automatic backup the next database upgrade writes, `backups/flow-pre-v21-…` (migration `021`, the update that brings signals), holds the locations stored at that moment as well, and so does every one after it.

**What you will notice after the update that brings signals (Phase 12b).** It changes the database once (schema 21, with its automatic backup `backups/flow-pre-v21-…`): one empty table for what your sensors last said. **That backup, and every one after it, holds where your events are and the ways remembered** (stored since 12a): keep it where your backups are kept, or delete it if that matters. No block moves on the day of the upgrade and nothing is said; there is nothing to do by hand. Until you wire Home Assistant, nothing else changes.

- **Settings → Changes → What Flow does by itself** has one more row, "Starts the day when two of your devices say you are up", with its switch, on. It does nothing until two sensors are wired.
- **To wire it:** one Home Assistant automation per sensor you choose, each calling one `rest_command` with the token you already made in Settings (it holds the scope `signals`): the bed, the phone (charging, or in use: one device), the computer, and home or away. The YAML is in [docs/HOME_ASSISTANT.md](docs/HOME_ASSISTANT.md) §6; check Flow's side first with `FLOW_URL=… FLOW_SIGNALS_TOKEN=flow_… node server/scripts/ha-check.mjs` (it stores nothing).
- **On a morning two different devices say you are up** within 20 minutes of each other, inside your waking hours (90 minutes before your night ends to 6 hours after), with day shape on, Flow starts your day as "Start my day" would. *Today* shows one quiet line, "Day started at 7:42 AM, from two signals", with **Undo**; nothing sounds. "Good morning", the widget or the shortcut that day replaces the sensor's time with yours. A phone alone never starts the day.
- **While a fresh reading says you are away,** the speaker stays quiet; your phone still gets the nudge.
- **Settings → Home Assistant** shows **What Flow knows right now** once a reading has arrived: each reading, how old and from which token, **That's wrong** (Flow goes by nothing until it changes) and **Clear**.
- **What is stored:** at most five rows, one per key: one of two words, when it took that value, when it was last heard, when it stops being believed (12 hours on), and which token sent it. No history. A row is kept a week after it stops being believed, used for nothing but knowing that the sensor's next value is a change (so a computer untouched over a weekend still counts on Monday), then deleted; **Clear** removes all at once and empties the write-ahead log. No reading goes into a notification, a prompt to the AI, the published feed, a buddy's answer or a log line; a token with the scope `signals` can post readings and read nothing. The line of a day two devices started names the two sensors, not what they said.
- **Not verified:** nothing of this has been tried with a real Home Assistant, phone or sensor, or on your database.
- **An app or a page from before this update keeps working** with the new server: it shows none of this. A new app against an older server shows none of it either, and asks for nothing it cannot answer.

**What you will notice after the update that brings Phase 13.** It does not change the database (no new schema, no backup is written). No block moves. One thing can ring earlier than it did: at the first pass after the update, a fixed date already inside the planner's own last 45 minutes may ring its last call at once (it can ring earlier than before, never later).

- **The last call:** A last call for a fixed date now rings before the planner's own last moment, not only before the quick estimate. When a task with a fixed date has no room left, it can ring during the task's own planned time if no session is running; tap **Start** if you are already on it. When even the quick estimate says there is no time left and the task's planned time has begun, the planner is asked, and the last call rings at once only if it agrees. In the stress corpus the give-ups you hear nothing about first fall from 153 to 27 of 281, for about one more last call every eight simulated days. Not seen on a real phone, Home Assistant or your own data.
- **What would make Flow build the parked items** (better search, a smarter planner, learned session lengths and the rest) is listed in [docs/ROADMAP.md](docs/ROADMAP.md), "Parked, and what reopens each". After about four weeks of use, read it from your own data: stop the server first, then copy `flow.db` out of the data volume with `cp` (or, without stopping it, make the copy with `sqlite3 flow.db ".backup 'copy.db'"`), and run `node server/scripts/triggers.mjs /path/to/the-copy.db`. It reads the copy into memory without opening the file, prints numbers only (no title, name or note), and writes nothing beside it and sends nothing; it refuses a copy with unmerged changes in a `-wal` file beside it (one taken while the server ran). **Not verified:** it has been tried only on test files of made-up rows, never on a real database.
- **For anyone running the tests:** a time zone other than UTC has two scripts of its own (`ZONE=America/New_York npm run test:zone`, then `test:zone:component`), as under Tests.

**What you will notice after the update that brings Phase 14.** It does not change the database (no new schema, so no `flow-pre` copy is written), and an older image still opens the database it leaves. No block moves, and nothing Flow plans or says changes.

- **A copy every day.** Within the first minute after the update, Flow writes `backups/flow-daily-<today>.db` beside the database, checks it, and from then on writes one a day, keeping the newest seven. The `flow-pre-v…` copies are untouched. The disk now needs room for about 13 copies of the database (seven daily, five before an upgrade, and the one being written), not 6. See [Backup](#backup).
- **The list of changes keeps more when it is long.** Over 5,000 lines, the oldest lines past 28 days go (they went past 7 days before).
- **A write from another website is refused** with `403`, also on a Flow with no sign-in. Flow's own page, the Android app, Home Assistant and command-line tools are not affected.
- **Two thoughts sent at the same moment are sorted one after the other**, not both at once; the second may answer "I'll sort it out in a moment".
- **The log names an error by its kind only**, never by its message.
- **`GET /api/status` gains `database`**: the database's size and the last daily copy.
- **For anyone running the tests:** the judged performance run is `npm run test:perf:strict --prefix server`.
- **In the page:** Settings ends with **Your data** (where the copies are, **Download my data**, and a line while the day's copy cannot be written) and opens with links to each of its blocks. A sensor reading that arrived 20 minutes or more after its sensor changed says so in its line. Dialogs, names, focus and announcements are built for the keyboard and a screen reader (held by tests; never tried with a real screen reader, TalkBack or large fonts; see [Keeping Flow running](#keeping-flow-running)); for a mouse nothing moves, but a focus ring is drawn on what the keyboard reaches, accent-coloured words are a little lighter, and text on a light event colour is black.
- **Not verified:** none of this has been tried on your database, your disk or a real device; the copies, the restore and the export were tried only on test files of made-up rows.

**Automatic backup before a database upgrade.** When a new version needs to change the database, Flow first writes a copy to `backups/flow-pre-v<N>-<time>.db` in the data volume (`<N>` is the first new schema version, `<time>` milliseconds since 1970). The five newest copies are kept, also when an upgrade fails, so a server that fails on every start does not fill the disk. A start without a schema change writes no backup. If an upgrade step fails, Flow does not start, the error names the step and the backup, and the database is left as it was before that step.

**Going back to an older version:**

```bash
docker compose down
# in the data volume: put the backup in place of flow.db, and remove the WAL files of the newer version
cp backups/flow-pre-v2-1765300000000.db flow.db && rm -f flow.db-wal flow.db-shm
# pin the older image in docker-compose.yml (e.g. ghcr.io/shreyasajj/flow-calendar-server:X.Y.Z), then
docker compose up -d
```

Anything added after the backup was taken is not in it. An older Flow refuses to open a database written by a newer one ("This database was written by a newer Flow (schema N)") instead of damaging it; restore a backup as above.

### Keeping Flow running

The deployment notes, in one place. None of it has been tried on your machine, your disk or in a container; what is measured was measured on test files of made-up rows.

- **What to copy off the machine, and how often.** Flow writes one checked copy a day into `backups/` beside `flow.db` and keeps seven ([Backup](#backup)). They sit on the same disk. If a lost disk must not lose Flow, copy `backups/` somewhere else every day with a tool of your own (a sync, `rsync`, your NAS's backup); Flow sends nothing anywhere. The copies hold your calendar passwords and tokens in clear ([What to protect](#configuration)), so copy them where only you can read them.
- **Putting a copy back.** Stop Flow, run `node server/scripts/restore.mjs <copy> <data directory>` (in Docker, `docker compose run --rm flow node server/scripts/restore.mjs …`), start Flow. The database it replaces is moved to `restored-over/`, never deleted ([Restore](#restore)).
- **Updating, and going back.** Pull the new image and start it ([Updating](#updating)). Phase 14 changes no schema, so going back to the image before it needs no restore: pin the older tag and start it. An update that changes the schema writes a `flow-pre-v…` copy first; going back past such an update means putting that copy back ("Going back to an older version" above).
- **Behind a reverse proxy.** Set `TRUST_PROXY=1` (a higher number for more than one proxy) so rate limits count per client ([Reverse proxy](#4-reverse-proxy)). The rule that refuses a write from another website reads only the request's `Origin` and body type, never the host, so a proxy that rewrites `Host` cannot lock you out and `TRUST_PROXY` does not change it.
- **A Flow with no sign-in.** Without `APP_PASSWORD` or OIDC, anyone who can reach Flow's address can read and change everything, and download [your data](#your-data). It still starts (Flow logs a warning at every start and Settings says so). Since Phase 14 a write sent from another website by someone's browser is refused (`403 cross_site`) there too; tools, Home Assistant and Flow's own page and app are not affected. Keep such a Flow on a network only you reach.
- **Room on the disk.** About 13 copies of the database: seven daily, five from before upgrades, and the one being written. `GET /api/status` `database.bytes` says how big it is. A database of one person grows by kilobytes a day. Downloading the export holds the whole file in memory: about 523 MB over the server's usual use for a 26 MB database (made-up rows, measured once); at 64 MB the triggers' reading `db_size` fires ([parked item 13](docs/ROADMAP.md#parked-and-what-reopens-each)).
- **The log.** Flow writes to standard output (`docker compose logs flow`). A failed request is one line naming the error by its kind, such as `request failed: TypeError`. No log line holds a title, a sentence you said, an address, a password or a token (`server/test/component/log-privacy.test.js` plants a marker in every route and finds it in no line).
- **One place to look.** `GET /api/status` (signed in, or with a Home Assistant token): the schema, the captures waiting and the last model error, the current plan, and `database` (its size in bytes, the last daily copy, whether it checked, how many are kept, and since when copies fail). If the daily copy cannot be written, Flow also says so once in its list of messages, and **Settings → Your data** says since when.

**With the keyboard or a screen reader.** Every control of the page is a button, a link or a field with a name in words, every dialog is announced as one, keeps Tab inside, closes with Escape and gives focus back, and Settings opens with links to each of its blocks; what appears by itself (a toast, the offline banner) is read politely and a refusal is read at once. Focus is drawn as a ring, and the page stops moving when the system asks for less motion; none of this has been tried with a real screen reader, TalkBack or large fonts on a phone.

### Backup

Flow copies its database once a day, by itself. At the first pass after the day begins it writes `backups/flow-daily-<day>.db` beside `flow.db` in the data volume (`/data/backups` in Docker), with SQLite's online backup. The copy is written in steps, so the server keeps answering; the check then reads the whole copy at once (SQLite's quick check passes and Flow's own tables are there), a pause of about 13 ms per 10 MB (measured on made-up rows), once a day at the day's first pass. Over 64 MB only the copy's header is checked (its size and its mark), not its pages. Only a copy that checks is counted, and only then are the oldest past the newest **seven** removed. A copy that fails its check is deleted and the seven already kept stay. If a day's copy cannot be written (a full disk, a folder that cannot be written), Flow says so once in its list of messages ("Flow could not write today's copy of its database. Your data is as it was. Check the room on the disk.") and tries again the next day; `GET /api/status` shows the last copy under `database.backup`. There is no setting.

- **Room.** Keep room for about 13 copies of the database: seven daily, the five kept before an upgrade, and the one being written.
- **What a copy holds.** Everything in `flow.db`, the calendar passwords, buddy secrets and the Home Assistant token included (see What to protect under [Configuration](#configuration)). For up to a week a daily copy also holds what you cleared or told Flow to forget in that week (a place, a sensor reading, a memory). The five copies kept from before upgrades hold what was there at each upgrade until five newer upgrades have passed. Delete the copies if that matters.
- **A lost disk.** The copies sit on the same disk as the database. To survive a lost disk, copy `backups/` somewhere else with your own tool; Flow sends nothing anywhere.
- **By hand.** Copy a daily copy, no need to stop: `docker cp flow-calendar:/data/backups/flow-daily-<day>.db ./`. To copy the live database instead, stop the container and copy `flow.db` together with `flow.db-wal` if it is there.

### Restore

One command puts a copy back, with Flow stopped. The command does not check that Flow is stopped. Run on a running Flow, nothing is lost (what Flow writes until it is restarted goes to the database moved aside), but the page shows the old data until the restart. It first copies the copy, with the `-wal` beside it if there is one, to `flow.db.restoring` in the data directory and checks it there, the changes in that `-wal` merged in (a file that is not a whole Flow database, or one from a newer Flow, is refused, and the data directory is left as it was). Only then does it move what it replaces (`flow.db` and the `-wal` and `-shm` beside it) to `restored-over/<time>/` in the data directory, never deleting it, and rename the checked file to `flow.db`. The copy itself stays where it is and is never opened, so nothing is written beside it. To undo a restore, run the same command on `restored-over/<time>/flow.db`; the changes still in the `-wal` beside it are taken too.

With Docker (not tried here; the command is the same script inside the image):

```bash
docker compose stop flow
docker compose run --rm flow node server/scripts/restore.mjs /data/backups/flow-daily-2030-03-04.db /data
docker compose start flow
```

Without Docker, from the repository, with the server stopped:

```bash
node server/scripts/restore.mjs /path/to/data/backups/flow-daily-2030-03-04.db /path/to/data
```

The second argument is the data directory (the folder that holds `flow.db`). Without it the command reads `DATA_DIR` (the image sets `DATA_DIR=/data`); with neither it guesses nothing, says so and exits 2.

It prints three lines (what was put in place, where the database it replaced went, "Start Flow.") and exits 0; it exits 2 with one sentence when there is nothing to do, and 1 when the copy could not be put in place (a full disk, for one), with the database that was there left or put back where it was. Anything added after the copy was taken is not in it. Tried only on test files of made-up rows (the restore drill, `server/test/component/restore-drill.test.js`), never on your database.

### Your data

`GET /api/export`, with a full sign-in (no integration token reaches it), downloads everything of yours in one readable JSON file, `flow-export-<day>.json`: your tasks, events, projects, notes, thoughts and what they became, memories, home upkeep, places, what was learned, focus sessions, your days and hours, the list of changes, what Flow said, sensor readings, and the settings as stored. Rows are as Flow stores them. It leaves out what would let someone in or is Flow's own bookkeeping, and says so inside the file under `left_out`: calendar addresses, user names and passwords, and a calendar's last error (it can quote the address); buddy secrets; token fingerprints; the feed token, the password check and the Home Assistant token; sign-in sessions, plans, undo copies and delivery records. The settings as stored are in it, so the addresses of your model, Whisper and Home Assistant are in it as you typed them. On a Flow with no sign-in, anyone who can reach its address can download this file, as they can read everything else. It writes nothing. It **cannot be loaded back**: to move or restore Flow, use a [backup](#backup). In the page: **Settings → Your data → Download my data** (drawn only by a server that offers the export; not in the Android app, where a browser is the way; it reads **Preparing…** while the file is made). The download was tried in Chromium only (the app's end-to-end suite). The same block says where the copies are and what they keep, in the words of the page: "Flow keeps a copy of its database every day for a week, in the `backups` folder beside it, and one from before each upgrade (the five newest). What you remove stays in those copies until they are replaced." While the day's copy cannot be written, it says since when. Downloading holds the whole file in the server's memory: about 20 MB for each MB of database (made-up rows, measured once).

### What is kept, and for how long

What you said, did and timed is never deleted by a clock: only you delete it. Flow's own records
(its lists of changes, what it said, its plans, sensor readings) are kept within fixed bounds, and
the bounds never go below what Flow's own readings of the last four weeks need (28 days of changes
and of what it said, the last 20 plans). Once a day, at the first pass after the day begins, what is
past its bound is deleted. There is no setting for any of this.

| What | Kept | By |
|---|---|---|
| Tasks, events, projects, notes, thoughts and their items, memories, home upkeep, places, what was learned, focus sessions, your days and hours, settings, calendars, friends and tokens | Until you delete them (a session goes with its task) | never by a clock |
| Questions Flow answered | 7 days | `COMMAND_KEEP_MS` |
| The list of changes | 90 days; over 5,000 lines the oldest past 28 days go | `ENTRIES_KEPT_MS`, `ENTRIES_KEPT`, `FLOOR_DAYS` |
| What a change can be undone from | 7 days | `IMAGES_KEPT_MS` |
| What Flow said | 90 days after its time; messages until cleared | `PRUNE_AFTER_MS` |
| Plans | The last 20; the blocks of the plan in force | `PLANS_KEPT` |
| Sensor readings | 12 hours believed, a week kept | `SIGNAL_TTL_MS`, `KEPT_AFTER_MS` |
| Sign-ins and Flow's own bookkeeping | Until they end | `sessions.expires` |
| Daily copies; copies before an upgrade | 7; 5 | `DAILY_KEPT`; `migrate.js` `keep` |

### Configuration

Set these in `docker-compose.yml` (or with `-e` on `docker run`):

| Env var | Default | Purpose |
|---|---|---|
| `TZ` | UTC | Your timezone when Flow starts for the first time. After that the zone lives in **Settings → Time zone** (and follows your device when you travel). |
| `APP_PASSWORD` | *(unset)* | Enables password login; can coexist with OIDC. Signing in returns a session token for that device (sent as `x-auth-token`); the password itself is not accepted as a token. Changing it signs every password device out. Without `APP_PASSWORD` or OIDC, anyone who can reach Flow can read and change everything: Flow logs a warning at every start, Settings says so, and Home Assistant tokens cannot be created. |
| `OIDC_ISSUER` | *(unset)* | Authelia issuer URL; enables OIDC with the three settings below. |
| `OIDC_CLIENT_ID` | *(unset)* | Registered OIDC client ID. |
| `OIDC_CLIENT_SECRET` | *(unset)* | Plaintext OIDC client secret (keep private). |
| `OIDC_REDIRECT_URI` | *(unset)* | Public callback URL: `https://flow.example.com/api/auth/oidc/callback`. |
| `SESSION_DAYS` | `30` | How long a sign-in lasts, in days (1–365). A password sign-in is renewed while the device uses it; an Authelia sign-in ends after this time. `OIDC_SESSION_DAYS` is still read when `SESSION_DAYS` is not set. An empty value (`SESSION_DAYS=`) counts as not set. |
| `OLLAMA_URL` | `http://localhost:11434` | Ollama server for voice/AI task capture (`http://host.docker.internal:11434` if Ollama runs on the Docker host). Also editable in Settings. |
| `OLLAMA_MODEL` | `llama3.2` | Model to use (`ollama pull llama3.2` first). Also editable in Settings. |
| `WHISPER_URL` | *(unset)* | Optional self-hosted Whisper server for fully local speech-to-text. Also editable in Settings. |
| `WHISPER_MODEL` | `whisper-1` | Whisper model name (e.g. `Systran/faster-whisper-small` for speaches). |
| `TTS_MODEL` | `speaches-ai/Kokoro-82M-v1.0-ONNX` | Text-to-speech model on the same server (`/v1/audio/speech`), for spoken replies. Also editable in Settings. |
| `TTS_VOICE` | `af_heart` | Voice for spoken replies (e.g. `nova` for OpenAI-style servers). Also editable in Settings. |
| `CORS_ORIGINS` | *(unset)* | Extra origins allowed to call the API, comma-separated (or `*`). Only needed if you host the [Flow app](https://github.com/shreyasajj/flow-calendar-app) PWA on its own domain; the Android app's origins are always allowed. |
| `TRUST_PROXY` | *(unset)* | Set to `1` behind a reverse proxy (Caddy, Traefik, nginx, Cloudflare Tunnel) so rate limits apply per client. See [Reverse proxy](#4-reverse-proxy). |
| `RATE_LIMIT_PER_MINUTE` | `600` | Per-IP API request limit. |
| `LOGIN_ATTEMPTS_PER_15_MIN` | `20` | Failed password attempts allowed per IP (successful sign-ins don't count). |
| `PORT` | `3000` | HTTP port (`0` = pick a free one). |
| `HOST` | *(all interfaces)* | Interface to listen on, e.g. `127.0.0.1`. |
| `DATA_DIR` | `/data` | Where `flow.db` (SQLite) lives, with `backups/` beside it. Mounted as a volume. |
| `CAPTURE_TICK_MS` | `30000` | How often captures still waiting for the AI are retried in the background, in milliseconds. |
| `CAPTURE_RETRY_BASE_MS` | `60000` | Wait before retrying a capture the AI could not sort; later retries wait 5×, 15×, then 30× this. |
| `CAPTURE_LLM_TIMEOUT_MS` | `120000` | How long one AI call for a capture may take before it is abandoned and retried later. For all three, a value that is not a positive number means the default. |

**Backup and restore:** see [Backup](#backup) and [Restore](#restore). Copies taken before each upgrade are in `/data/backups` too (see [Updating](#updating)).

**What to protect.** `flow.db`, its `-wal` file, every copy in `backups/` and every backup you take hold, in clear, the passwords of the calendars you import, the secrets shared with your buddies and the Home Assistant long-lived token Flow uses to send notifications (Flow has to send them as they are, so it cannot keep only a fingerprint). Keep the data volume and your copies where only you can read them. Flow never returns them: no reply of any route, no log line, no line in the list of changes and no backup's name holds them. Flow's own sign-in tokens (Home Assistant's voice token, sessions) are stored only as fingerprints. If a copy may have leaked, revoke the long-lived token in Home Assistant (your profile → Security) and change the calendar passwords. The daily copies are written readable by their owner only (mode 600). The export ([Your data](#your-data)) holds none of these secrets.

> **HTTPS matters for phones:** installing the PWA and using the microphone require a secure context. Put Flow behind HTTPS with Caddy, Traefik, nginx + Let's Encrypt, a Cloudflare Tunnel, or Tailscale (`tailscale serve` gives you HTTPS with zero config) — and set `APP_PASSWORD` if it's reachable from the internet.

## Phone & Android app

The built-in web UI is already a PWA you can add to your home screen. There is also a separate client app, **[Flow app](https://github.com/shreyasajj/flow-calendar-app)**: an **Android app** plus a standalone PWA that connect to this server. It adds native voice input, reminder notifications before each block, *Share → Flow*, a home-screen widget, and an offline view of your plan.

**Install it:** on your Android phone, download [`flow-android.apk`](https://github.com/shreyasajj/flow-calendar-app/releases/latest/download/flow-android.apk) from the [latest app release](https://github.com/shreyasajj/flow-calendar-app/releases/latest), open it, and allow your browser to install apps when asked. Then enter this server's address. The [app's README](https://github.com/shreyasajj/flow-calendar-app#install) has the details.

## Running without Docker

Requires Node.js 22 or newer.

```bash
npm run install:all   # installs server + web deps
npm run build         # builds the frontend into web/dist
npm start             # serves app + API on :3000
```

For development: `npm run dev:server` and `npm run dev:web` in two terminals.

## Setting up each feature

### Authelia / OpenID Connect login

**Quick answers**

- **Does it work behind a reverse proxy?** Yes, and for Authelia it has to: Flow only accepts HTTPS OIDC URLs outside localhost. Caddy, Traefik, nginx and Cloudflare Tunnel all work. See [Reverse proxy](#4-reverse-proxy) below for the rules.
- **Does Flow set up OIDC by itself?** Partly. You give Flow the issuer URL, and it reads Authelia's discovery document (`/.well-known/openid-configuration`) to find the authorize, token and key endpoints. Flow does **not** register itself with Authelia. You add Flow as a client in Authelia's config once (step 2).
- **Does it use Authelia forward-auth (`Remote-User` headers)?** No. Flow signs users in with OIDC only. You can still put forward-auth in front of it; see [Forward-auth instead of OIDC](#forward-auth-instead-of-oidc) for the caveats.
- **Multiple users?** Flow is a **single shared calendar**. Every user Authelia lets in sees and edits the same tasks and settings. Use Authelia to decide *who* gets in.

#### 1. Pick the URLs

This guide uses these two hostnames. Replace them with yours everywhere:

| | URL |
|---|---|
| Authelia (issuer) | `https://auth.example.com` |
| Flow | `https://flow.example.com` |
| Flow's callback | `https://flow.example.com/api/auth/oidc/callback` |

#### 2. Add Flow as a client in Authelia

Generate a client secret. Authelia stores the hash and Flow stores the plaintext:

```bash
docker run --rm authelia/authelia:latest authelia crypto hash generate pbkdf2 --variant sha512 --random --random.length 64 --random.charset alphanumeric
# Random Password: <plaintext>   → goes in Flow's OIDC_CLIENT_SECRET
# Digest: $pbkdf2-sha512$...     → goes in Authelia's client_secret
```

Add the client to Authelia's `configuration.yml` (Authelia 4.38 or newer). OIDC itself (`hmac_secret`, `jwks`) must already be set up in Authelia. See [Authelia's OIDC provider docs](https://www.authelia.com/configuration/identity-providers/openid-connect/provider/).

```yaml
identity_providers:
  oidc:
    # Optional: only members of the "flow" group may sign in to Flow.
    authorization_policies:
      flow_users:
        default_policy: deny
        rules:
          - policy: two_factor
            subject: 'group:flow'
    clients:
      - client_id: flow-calendar
        client_name: Flow Calendar
        client_secret: '$pbkdf2-sha512$...'      # the Digest from above
        public: false
        authorization_policy: flow_users         # or: two_factor / one_factor
        redirect_uris:
          - https://flow.example.com/api/auth/oidc/callback
        scopes:
          - openid
          - profile
          - email
        response_types:
          - code
        grant_types:
          - authorization_code
        token_endpoint_auth_method: client_secret_basic
        require_pkce: true
        pkce_challenge_method: S256
```

Restart Authelia. See the [Authelia client configuration reference](https://www.authelia.com/configuration/identity-providers/openid-connect/clients/) for all options.

#### 3. Configure Flow

```yaml
services:
  flow:
    image: ghcr.io/shreyasajj/flow-calendar-server:latest
    container_name: flow-calendar
    # Only the reverse proxy should reach Flow. Drop `ports` if the proxy shares
    # a Docker network with Flow, or bind to loopback as shown here.
    ports:
      - "127.0.0.1:3000:3000"
    volumes:
      - flow-data:/data
    environment:
      - TZ=America/New_York
      - OIDC_ISSUER=https://auth.example.com
      - OIDC_CLIENT_ID=flow-calendar
      - OIDC_CLIENT_SECRET=<plaintext from step 2>
      - OIDC_REDIRECT_URI=https://flow.example.com/api/auth/oidc/callback
      - TRUST_PROXY=1
      # Optional: also keep a password, for the Android app, scripts and the API
      # - APP_PASSWORD=change-me
    restart: unless-stopped

volumes:
  flow-data:
```

Rules Flow checks at startup (it refuses to start if one fails):

- Set all four `OIDC_*` values, or none of them.
- `OIDC_ISSUER` is Authelia's base URL, not `.../api/oidc`.
- Both URLs must be `https://`. Plain `http://` is accepted only for `localhost`, `127.0.0.1` and `[::1]`, for local development.
- The redirect URI's path must be exactly `/api/auth/oidc/callback`, and it must match the client's `redirect_uris` in Authelia character for character.

The **Flow container must be able to reach `https://auth.example.com`** itself, because it fetches discovery, tokens and keys from there. If both run on the same server, check that this hostname resolves from inside the container (for example `docker exec flow-calendar wget -qO- https://auth.example.com/.well-known/openid-configuration`). If it doesn't, use your router's split DNS or `extra_hosts` to point it at the proxy.

#### 4. Reverse proxy

Point `flow.example.com` at `flow-calendar:3000` (or `127.0.0.1:3000`) with HTTPS. No special headers or paths are needed:

**Caddy**

```caddyfile
flow.example.com {
    reverse_proxy flow-calendar:3000
}
```

**Traefik** (labels on the `flow` service)

```yaml
    labels:
      - traefik.enable=true
      - traefik.http.routers.flow.rule=Host(`flow.example.com`)
      - traefik.http.routers.flow.entrypoints=websecure
      - traefik.http.routers.flow.tls.certresolver=letsencrypt
      - traefik.http.services.flow.loadbalancer.server.port=3000
```

**nginx**

```nginx
server {
    listen 443 ssl;
    server_name flow.example.com;
    # ssl_certificate / ssl_certificate_key ...
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

What matters behind a proxy:

- **Serve Flow at the root of its own hostname** (`https://flow.example.com/`). A subpath like `https://example.com/flow/` does not work: the callback path is fixed and the session cookie uses the `__Host-` prefix, which requires `Path=/`.
- **The browser must use the same origin as `OIDC_REDIRECT_URI`.** Flow builds the callback from that setting, never from `Host` or `X-Forwarded-*` headers, and it rejects browser write requests whose `Origin` differs. If you open Flow at a different hostname, sign-in will fail or saving will return *Invalid request origin*.
- **TLS ends at the proxy.** Flow speaks plain HTTP to the proxy and still sets `Secure` cookies, because the browser sees HTTPS.
- **`TRUST_PROXY=1`** makes rate limits count per client IP instead of per proxy. Use a higher number if traffic passes through more than one proxy (for example Cloudflare and then Caddy).
- **Don't add Authelia forward-auth to the Flow router** when you use OIDC. It's redundant, and it blocks buddy instances and calendar apps from `/api/federation` and `/api/feed/`.

#### 5. Sign in

Open `https://flow.example.com` and choose **Sign in with Authelia**.

- Sessions last 30 days (`SESSION_DAYS`) and survive restarts and updates: they're stored in `flow.db`, as SHA-256 hashes only. The browser gets an HTTP-only, SameSite=Lax cookie.
- **Sign out** ends the Flow session and clears its offline snapshot. It does not end your Authelia SSO session.
- Authorization codes, provider tokens and the client secret never reach browser storage.

**Password and OIDC together.** With OIDC on and `APP_PASSWORD` unset, the API requires an OIDC session and password login is turned off. Set `APP_PASSWORD` as well to keep password sign-in for scripts: they sign in with the password and send the session token they get back as `x-auth-token` (see [API](#api)). Home Assistant does not need it; it uses its own token (see [Home Assistant](#home-assistant)). The Android app signs in with Authelia through the phone's browser and gets its own session token, so it doesn't need `APP_PASSWORD`. A separately hosted PWA does, because CORS does not enable cross-origin cookie authentication.

#### Forward-auth instead of OIDC

If you'd rather protect Flow with Authelia's forward-auth (Traefik `forwardAuth`, Caddy `forward_auth`, nginx `auth_request`) than with OIDC, it works, with caveats:

- Flow doesn't read `Remote-User`/`Remote-Groups`. It trusts whoever the proxy lets through, so leave the `OIDC_*` settings unset.
- Exclude `/api/federation` and `/api/feed/` from forward-auth. Buddy instances and calendar apps can't sign in to Authelia, and those paths have their own secrets.
- The Android app and scripts can't complete an Authelia login. Give them a separate route (or a bypass rule in Authelia) protected with `APP_PASSWORD`.

OIDC is the recommended option.

#### Troubleshooting

| Symptom | Cause |
|---|---|
| Flow exits with `OIDC requires OIDC_ISSUER, ...` | Only some of the four `OIDC_*` values are set. |
| Flow exits with `... must be an HTTPS URL` | An `http://` URL that isn't loopback, or a URL with a query string or credentials. |
| *Unable to reach Authelia* (503) when clicking sign-in | The Flow container can't fetch `OIDC_ISSUER/.well-known/openid-configuration`: DNS, firewall, or a TLS certificate it doesn't trust. |
| Authelia says *invalid redirect URI* | `redirect_uris` in Authelia doesn't exactly match `OIDC_REDIRECT_URI`. |
| *Authelia sign-in failed or expired* after login | Took longer than 10 minutes, wrong client secret, the sign-in started on a different hostname than the callback, or Flow restarted mid-login. |
| *Invalid request origin* when saving | You opened Flow at a hostname other than the one in `OIDC_REDIRECT_URI`. |
| Signed out after an update | Expected: sessions are in memory and a restart clears them. |

### Voice / AI task capture
1. Install [Ollama](https://ollama.com) and `ollama pull llama3.2` (any capable model works — set it in Settings).
2. In Flow: **Settings → AI task capture**, set the URL/model, **Save**, then *Test connection*.
3. Tap the 🎤 button and speak or type. Flow drafts a task, a (repeating) event or a change to an existing event — or asks a follow-up question first (at most three) — and you review it before anything is saved. A sentence Flow knows by rule ("what should I do now", "move that to tomorrow", "remember that …") is answered first, without the AI, with **Undo** beside it.

**What the AI is sent:** *Settings → AI → What the model is sent* lists it: for sorting a thought, the thought, the date and the names of your projects; for the dialog, its sentences, the date, project names, event titles and times and planned blocks. Never a note, something remembered, what a task waits on, a description or a token. Flow talks to one Ollama address; if it is not on your network, Settings says so.

**Fully local transcription (optional):** run a Whisper server with an OpenAI-compatible API, e.g.

```bash
docker run -d -p 8000:8000 ghcr.io/speaches-ai/speaches:latest-cpu
```

then set its URL (and a model like `Systran/faster-whisper-small`) under **Settings → Local speech-to-text**. The mic switches from browser speech recognition to recording + transcribing on your own server.

**Spoken replies:** the same server reads the AI's replies aloud (`/v1/audio/speech`). With speaches, install a voice model once (`speaches-ai/Kokoro-82M-v1.0-ONNX` is the default; see the speaches docs), then use **Settings → Spoken replies → Test voice**. Turn it on with **🔈 Speak replies** in the AI dialog; the choice is remembered on that device.

### Home Assistant

Talk to Flow through Home Assistant's Assist: *"Flow, what's my plan today"*, *"Flow, what's next"*, *"Flow, remind me to call the bank"*. Home control stays with Home Assistant; only sentences starting with "Flow" go to Flow.

1. In Flow, **Settings → Home Assistant and other voice devices → Create token**. The token is shown once, with a **Copy** button and the line to paste into Home Assistant's `secrets.yaml`. Flow keeps only a fingerprint of it.
2. Add the `rest_command` and the automation from [docs/HOME_ASSISTANT.md](docs/HOME_ASSISTANT.md) §2.1 and restart Home Assistant.
3. Check the connection without Home Assistant: `FLOW_URL=http://flow.lan:3000 FLOW_TOKEN=flow_… node server/scripts/ha-check.mjs` sends exactly what Home Assistant sends and prints `ok` or `FAILED` for each of eight steps.

**Reaching you when Flow is closed (Home Assistant's companion app):**

1. In Home Assistant: your profile → **Security** → **Long-lived access tokens** → **Create token**.
2. In Flow, **Settings → When Flow is closed**: Home Assistant's address as the server reaches it and that token, **Find my phone**, **Send a test**, and press **It arrived** on the phone.
3. Copy the YAML the fold shows (with **Make a token for the buttons**) into Home Assistant and restart it; the fold then says "The buttons work."
4. Turn on **Send Flow's reminders through Home Assistant**, and open Flow once on the phone so it hands its alarms over (an older Flow app keeps them for up to two days and they ring beside Home Assistant).

Then check it against your own Home Assistant with `server/scripts/ha-check.mjs` (`HOME_ASSISTANT.md` §5.5): nothing about Home Assistant has been tried on a real instance yet.

**Sensors (optional, Phase 12b):** one automation per sensor you choose (bed, phone, computer, home or away) lets Flow start your day when two devices agree and keep the speaker quiet while you are out; `HOME_ASSISTANT.md` §6 has the YAML and part four of `ha-check.mjs`. Nothing is shared by default.

**What the token can do:** tell Flow something (`POST /api/say`, `POST /api/capture`) and read the plan and status (`GET /api/schedule`, `GET /api/status`). By sentence only, it can change four things: start the day, reset it, take time off the check allows (never past a hard date), and take back what was said in the last 15 minutes; anything else said is a thought for the inbox. (Later phases added sentences of their own; the full list is in `docs/HOME_ASSISTANT.md` §2.3. From 9a: a task's start day, its project, done, the answer to a question Flow asked, and "remember that …" / "what do I know about …"; the token cannot open `/api/memories`. From 12b it may also post sensor readings, `POST /api/signals`, and read none.) Nothing else: no settings, no deleting, no other tokens; any other route answers `403`. **Revoke** in Settings cuts it off at once. A server without sign-in (no `APP_PASSWORD`, no OIDC) cannot create tokens.

### Capture inbox
Anything you say or type with **Save for later** in the 🎤 dialog goes to the inbox. Flow stores the words first, then asks the AI to split them into items: **tasks**, **events**, **ideas**, **notes** and **questions**. Open it with **📥 Inbox** in the sidebar, or **Inbox** at the top of the task list on a phone; the number is what is new or still waiting.

- **What becomes a task by itself:** only a clear commitment ("I need to…", "remind me to…", "I have to…"). It is scheduled like any task and shown as *✓ Added to tasks*. "Maybe", "someday" and "I've been thinking about" are kept as ideas; nothing is scheduled. The inbox notes which details the AI guessed (for example *guessed: duration, priority*), so you know what to check.
- **Ideas, notes and questions** wait with **Make it a task** and **Dismiss**. Dismissed items stay, faded, with **Restore**. An **event** opens the event form with **Review**; once you save it, the item is linked to it. **Delete** removes a capture and its items; tasks and events already made from it stay.
- **Automatic tasks:** on by default. To have every capture wait in the inbox instead, untick **Let Flow do this by itself** under **Settings → 🕘 Changes → What Flow does by itself** (or `curl -X PUT localhost:3000/api/settings -H 'Content-Type: application/json' -d '{"capture":{"autoCreateTasks":false}}'`). Tasks made this way are one change of Flow's own, so **Undo** takes them back and puts the words back in the inbox.
- **Waiting for the AI** means the words are stored but the AI has not sorted them yet: Ollama is down, slow, or answered with something unusable. Flow retries in the background (after 1, 5, 15, then every 30 minutes by default) and after a restart; **Try now** retries at once. After three unusable answers (including answers that are not JSON) the words are kept as one note, so nothing waits forever. The reason shown is short (*model unreachable*, *model timed out*, *model failed*, *model answer unreadable*, *could not save*) and never quotes what you said. Dates like "tomorrow" are read from when you said it, not from when the AI got to it. Asking the AI something in the 🎤 dialog while Ollama is down saves the request to the inbox instead of showing an error.
- **Offline:** when the server cannot be reached (no connection, a proxy answering 502, 503 or 504, or a sign-in that expired), **Save for later** (and an AI request) keeps the words on the device and says so. They are sent, oldest first, without duplicates and with the time you said them, the next time the app loads data from a server that has the inbox (after signing in again, if that was the problem). They stay on the device when you sign out or switch servers, and go to whichever server the device connects to next. A device keeps at most 100; beyond that it says the words were not kept. Text longer than 8,000 characters is refused at once rather than kept. If the server still refuses something kept on the device, it is listed under **Not sent** in the inbox, in full, with **Copy** and **Discard**.
- **Save for later while the AI is thinking:** the button stays usable, so an AI that hangs never holds your words; its late answer is then ignored.
- A server older than the inbox: the app hides the inbox and **Save for later**, and everything else works as before.

Nothing you capture is written to the server log.

### Google Calendar / CalDAV import
- **Google:** Google Calendar → Settings → *your calendar* → Integrate calendar → copy the **Secret address in iCal format** → Flow Settings → Calendar feeds → add as ICS.
- **Any .ics / webcal:// URL** works the same way (Outlook published calendars, etc.).
- **CalDAV** (Nextcloud, Radicale, Baïkal, Fastmail…): use the calendar's CalDAV URL plus username/password (or app token).

Imported events are read-only busy time; they re-sync every 15 minutes and on demand.

### Getting your Flow schedule into other calendars
- **Any CalDAV server:** when adding a CalDAV feed, tick **Two-way** — Flow pushes its scheduled blocks into that calendar and keeps them updated as the plan changes. A block that moves keeps its entry (the same UID, `flow-<task>-<n>`, in the pushed calendar and in the published feed), so other calendars show it moving rather than disappearing and reappearing. The first sync after the update that brings the stable plan replaces every entry pushed before it once (see [Updating](#updating)).
- **Google Calendar** (no CalDAV writes without OAuth): use **Settings → Publish your Flow schedule** — copy the secret feed URL and add it in Google via *Other calendars → + → From URL*. Google refreshes subscribed feeds on its own (slow-ish) schedule.

### Time zones
Flow keeps one time zone for the whole calendar, set in **Settings → Time zone**. When *Follow this device's time zone* is on, a phone or browser that shows up in a different zone switches Flow to it (you get a "Time zone changed" toast) and the plan is rebuilt:
- work and personal hours are read in the new zone, so 9–5 is 9–5 local time;
- repeating events, flexible or **Fixed time**, move to the same local time (a routine like the gym stays at 7 AM wherever you are);
- one-off and imported events keep their real moment, and so does a **Fixed time** repeat marked **Stays in its original time zone**: it is planned on the clock of the zone it was made in, including that zone's own clock changes;
- a zone you pick by hand sticks: the app only switches again when the device itself moves to another zone.

With several devices following, the last one to arrive somewhere new wins. Turn following off if one of them lives in a different zone.

### Buddy scheduling
1. You: **Settings → Buddies** → add your friend with their Flow URL (leave secret empty to generate one). The secret is shown once, right after you add them, with a **Copy** button; Flow does not show it again. Lost it? Remove the buddy and add them again.
2. Them: add you on their instance with **your URL** and the **same secret**.
3. Create a task → *Schedule on: [their] calendar* → their instance finds time or both of you get a "couldn't fit" notification. Both instances must be reachable from each other (public HTTPS or a shared tailnet/VPN).

## How the scheduler works

1. Compute free time for the next *N* days (default 14): the work and personal hours of each day's type (and discretionary time either may use), by the local clock (also on the days the clocks change), minus events and time that has passed. Every block starts on a quarter hour.
2. Keep what still works. A pinned block stays where it is. A block that starts within the next two hours, or is in progress, stays if its time is still free and its task still needs it. Later blocks are offered their previous place too; they give it up only when that lets a deadline be met that otherwise would be missed.
3. Plan in two passes over what is left: first the tasks that **must be done by** their deadline, earliest deadline first; then everything else, in progress first, then ASAP, then earliest deadline, then priority, then age. Each task goes into the earliest free time of its life area, in chunks no smaller than its min block size, never before its earliest start, and only for the time it still needs (`done_minutes`).
4. Report what does not fit. A must-do task that misses its deadline, or a task with no room at all, gets an *issue*: how much does not fit, what is in the way (meetings, other tasks, time outside your hours, time in pieces too short to use) and the options that would fix it, each checked by planning again. A missed ordinary deadline is still flagged ⚠ as before.

The plan is stored. Reading it (`GET /api/schedule`) changes nothing, so two reads return the same blocks with the same ids. A change through the app or the API replans at once; a 30-second server tick replans when a block's time has passed, when the day changes, or after a replan that failed, with no app open. A replan that changes nothing writes nothing. Finishing early does not pull later work forward: the gap stays until you ask for a fresh plan (`POST /api/schedule/replan` with `{"fresh": true}`; no button yet).

With **day shape** on, step 3 also keeps a break after each long session, a gap between different kinds of activity (the largest one needed, never a sum), leaves part of your personal time free (unless a must-do task needs it: then breaks may be shortened, and the task says so), and plans nothing in the night. **Start my day** plans today again from the moment you got up.

Deterministic and instant: no subscription and no cloud service involved. The details, and what was built against the design, are in [docs/SCHEDULING.md](docs/SCHEDULING.md).

## API

Everything the UI does goes through a small JSON API (`/api/tasks`, `/api/events`, `/api/projects`, `/api/settings`, `/api/schedule`, `/api/revision`, `/api/blocks`, `/api/sources`, `/api/buddies`, `/api/notifications`, `/api/ai/task`, `/api/ai/assist`, `/api/capture`, `/api/captures`, `/api/capture-items`, `/api/say`, `/api/tokens`, `/api/status`), so it's easy to script:

```bash
curl -X POST localhost:3000/api/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"Write report","duration_minutes":120,"priority":"high","deadline_ts":1760000000000}'

# Natural-language task creation via your Ollama:
curl -X POST localhost:3000/api/ai/task \
  -H 'Content-Type: application/json' \
  -d '{"text":"prep the demo for the sprint review on Thursday, one hour, high priority"}'

# A repeating event that moves around clashes (add "fixed": true to keep its time):
curl -X POST localhost:3000/api/events \
  -H 'Content-Type: application/json' \
  -d '{"title":"Gym","start_ts":1760000000000,"end_ts":1760003600000,"repeat":{"freq":"weekly","days":["mon","wed","fri"]}}'

# The conversational assistant: answers with a question, a draft, or changes to an event:
curl -X POST localhost:3000/api/ai/assist \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"move my dentist appointment to Thursday at 3"}]}'
```

```bash
# Capture: stored at once, sorted by the AI (wait up to 6 s for the answer). Never fails because the AI is down.
curl -X POST localhost:3000/api/capture \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: 2f6c1b8e' \
  -d '{"text":"I need to order an Ethernet cable, and maybe build a weather station someday","source":"api","wait_ms":6000}'
```

| Route | What it does |
|---|---|
| `POST /api/capture` | Store text (`text`, optional `source`, `idempotency_key` or the `Idempotency-Key` header, `wait_ms` 0–8000, `captured_at` for words said earlier on a device), then sort it. `201` with the reply envelope (`spoken`, `capture`, `results`, `warnings`, …); a repeat with the same key and the same words, or the same words from the same source within two minutes, is `200` with `capture.duplicate: true` and creates nothing. Other words sent with a key already used are stored as a new capture, never dropped; an empty key, or `None`/`null`/`undefined`, counts as no key |
| `GET /api/captures` | Newest first with their items, plus `counts: { pending, open_items }`. Query: `limit` (1–200, default 50), `status` |
| `GET /api/captures/:id` | One capture |
| `POST /api/captures/:id/retry` | Sort a waiting capture now (`409` if already sorted) |
| `DELETE /api/captures/:id` | Delete a capture and its items; tasks and events made from it stay |
| `POST /api/capture-items/:id/apply` | Make an open item a task (optional body overrides task fields) |
| `PATCH /api/capture-items/:id` | `{ "status": "dismissed" }`, `{ "status": "open" }`, or `{ "status": "applied", "entity_type": "task" \| "event", "entity_id": "…" }` |
| `GET /api/captures?kind=command` | The questions `/api/say` answered ("what's next"); the inbox leaves them out |
| `POST /api/say` | One sentence, as Home Assistant sends it: "what's my plan today" and "what's next" are answered from the calendar without the AI (`200`); "I'm awake" / "good morning" starts the day and reads its plan; "reset my day", "clear my evening" and "undo that" are carried out once, as acts that can be taken back; anything else is a capture, exactly as `POST /api/capture` |
| `GET /api/day?count=7` | The coming days: each one's type, windows, busy time, night, and when it was started; whether day shape is on |
| `POST /api/day/start` | Start my day (once a day; with day shape on, today is planned again from now) |
| `PUT /api/day/:day/profile` | Give one date another day type (`{"day_profile_id":"day_off"}`, or `null` for its weekday's) |
| `GET /api/profile`, `PUT /api/profile` | The operating profile: day shape on or off, session and break lengths, the share of personal time, the night, switching costs |
| `GET /api/tokens`, `POST /api/tokens`, `DELETE /api/tokens/:id` | List, create (`{ "name": "…", "scopes": ["say","read"] }`; the token is in this reply only) and revoke integration tokens. Needs a full sign-in |
| `GET /api/status` | Schema version, captures waiting and the last error, last successful AI call, and the current plan (`plan`: id, when, why, how long it took, minutes moved, number of issues) |
| `GET /api/schedule` | The stored plan: `blocks` (each with `id`, `task_id`, `start_ts`, `end_ts`, `seq`, `locked`, …), `health`, `issues` (what does not fit, why, and checked options), `generatedAt`, `planId`. Reading changes nothing |
| `GET /api/revision` | `{ "revision": n }`: changes whenever anything a client shows may have changed. Poll it and reload only when it moves. Needs a full sign-in |
| `POST /api/schedule/replan` | Replan now; `{ "fresh": true }` repacks everything except pinned blocks and a block in progress |
| `PATCH /api/blocks/:id` | `{ "locked": true }` pins a planned block where it is; `false` lets Flow move it again |
| `POST /api/day/reset` | Reset my day: plan the rest of today again from now (`{}`); says what moved, how many minutes went to later days and which hard dates are short |
| `POST /api/freedom/take` | Take the time a check found (`{ "span": "tonight" }` or `{ "minutes": 60 }`; `"force": true` for a no) as one "Time off" event |
| `GET /api/journal`, `GET /api/journal/:id`, `POST /api/journal/:id/undo` | Recent changes, one change with what it changed, and undo (all or nothing; `409` with the reason when it cannot). Every write that changes something answers with its `journal: { id, summary, undoable }` |
| `GET /api/autonomy` | What Flow does by itself: each class with its level (`auto`, `notify`, `confirm`) |
| `GET /api/nudges`, `GET /api/nudges/pending`, `POST /api/nudges/answer`, `POST /api/nudges/quiet`, `POST /api/nudges/read`, `DELETE /api/nudges` | What Flow said, what it will say next (for the phone's alarms), an answer (`{ "id": "…", "verb": "start" }`), quiet for a while, and the list read or cleared. Needs a full sign-in |
| `GET /api/nudges/channel`, `PUT /api/nudges/channel-token`, `POST /api/nudges/channel/devices`, `POST /api/nudges/test`, `GET /api/briefing?kind=morning\|evening` | Where Flow reaches you when it is closed (Home Assistant's address, phone, state; the token is write-only), a test notification, and the day in brief or in review. Needs a full sign-in; a `notify` token reaches only `POST /api/nudges/answer` for what was sent through Home Assistant ([docs/API.md](docs/API.md) §4f) |
| Task fields | `deadline_kind` (`hard`: must be done by `deadline_ts`; `soft`, the default: orders and warns), `earliest_start_ts`, `done_minutes` (work already done), `commitment` (`self`/`external`, stored for later). Events and tasks carry `version`: send it with a `PATCH` and a stale copy is refused with `409` and the row as it is now; leave it out and the edit goes through as before |
| `POST /api/events` | `keep_zone: true` with a fixed repeat: the series keeps the time zone it is made in |

The full contracts, errors included, are in [docs/API.md](docs/API.md) §1–§4e.

**With `APP_PASSWORD` set,** sign in once and send the session token the server returns (the password itself is not accepted as a token):

```bash
TOKEN=$(curl -s -X POST localhost:3000/api/auth/login -H 'Content-Type: application/json' -d '{"password":"…"}' | jq -r .token)
curl localhost:3000/api/tasks -H "x-auth-token: $TOKEN"
```

The session stays valid while it is used and ends after `SESSION_DAYS` without use; `POST /api/auth/logout` with the same header ends it. A script that only needs to add things or read the plan can use an integration token instead: create one in **Settings → Home Assistant and other voice devices** and send `-H "Authorization: Bearer flow_…"`. It reaches `POST /api/say`, `POST /api/capture`, `GET /api/schedule` and `GET /api/status`, nothing else.

## Tests

| Suite | Command | What it covers |
|---|---|---|
| Unit, server | `npm test --prefix server` | Pure logic: the planner, iCal parser/writer, URL helpers and config. **Must cover these files 100% on its own.** |
| Walks, server | `npm run test:walks --prefix server` (part of `npm test`, beside the unit files) | The unit files that take minutes: simulated weeks, and every rule judged over thousands of generated plans (`server/test/walks`). `npm run test:unit --prefix server` runs the others alone, in well under a minute. |
| Performance, server | `npm run test:perf --prefix server` (the end of `npm test`) | The time budgets of the planner, the check and Today (`server/test/perf`), one file at a time after the unit files, so no other suite shares the machine while they are measured. Each case is the lowest CPU time of nine, judged against a yardstick (a fixed piece of work read before and after it): a machine up to three times slower than the quiet one loosens the budget as much, and past that, or when the machine's speed changed during the measurement, the case is **not judged** (said as `NOT JUDGED`, skipped, and listed again in a banner of `!!` lines as the last thing its file prints, just above the summary). `PERF_STRICT=1` makes a case not judged a failure: use it for a measured run (`npm run test:perf:strict --prefix server` does that). The export and the day's copy have budgets of their own (`export-performance.test.js`); the day's copy is read by the wall clock, as it waits on the disk. A case also fails at 1.5 times its recorded quiet cost, so a doubling fails on a quiet machine, and, from 1 ms of recorded cost up, when its reading divided by the yardstick's is more than 1.3 times the recorded ratio: a faster machine tightens the limit, so a regression cannot hide behind a fast machine's scale. CI does not set `PERF_STRICT` (the owner's step in `docs/ROADMAP.md`, P7). |
| Unit, UI | `npx vitest run test/unit` in `web/` | The API client, date/time helpers and the app's extension points. **Must cover these files 100% on its own.** |
| Component, server | `npm run test:component --prefix server` | The real server process with a throwaway database, but with every outside service (Ollama, Whisper, calendar feeds, CalDAV, a buddy's instance) replaced by a fake that each test controls. **Happy and unhappy paths.** |
| Component, UI | `npm test --prefix web` | React components with a fake API (React Testing Library). **Happy and unhappy paths.** |
| Integration | `npm run test:integration --prefix server` | The real server against **real** services. **Happy paths only.** |

**Memory.** The suites run a few files at a time, not one per CPU: `npm test` runs three unit files or walks at once (`--test-concurrency=3`), `test:component` four (each starts a server), the performance and integration suites one, and the web UI three Vitest workers (`maxWorkers` in `web/vite.config.js`). A property file holds its seeded corpus and the plans read from it, about 400 MB live, so one process per CPU could exhaust the memory of a 16 GB machine. Each unit file's heap is also capped at 384 MB (`NODE_OPTIONS=--max-old-space-size=384`): left alone, V8 lets a property file grow to 2.5 GB before collecting; capped, it peaks near 470 MB in the same time. A property test that compares the plans after each option makes them one case at a time and lets them go (`judgeOptions`, `test/support/plan-corpus.js`), never for the whole file. Run anything by hand the same way: `--test-concurrency=3` for unit files (also under `c8`, whose counting needs more heap, so it runs without the cap), and one heavy suite at a time.

**Another time zone.** `ZONE=America/New_York npm run test:zone --prefix server` runs the unit files and the walks in that zone, with the unit suite's caps (three files at once, 384 MB each); then `ZONE=America/New_York npm run test:zone:component --prefix server` runs the component files (four at once). Without `ZONE` both refuse to start. The phases have used `America/New_York` and `Asia/Kolkata`; run one zone, and one of the two scripts, at a time. The performance files are not in a zone run: they are judged under UTC only. A file that sets `process.env.TZ` at its top keeps its own zone.

**Where a test goes.** A unit file that takes more than about ten seconds is a walk and goes in `server/test/walks`. CI splits the walks over four machines by the times in `server/test/walks/times.json` (`server/test/support/walks.mjs`); a new walk runs without being listed there, counted as an average one. The walks measure no coverage in CI, so a line only a walk reaches needs a unit test of its own. Component tests own the unhappy paths: they can make a dependency fail on demand (a 500, garbage JSON, an unreachable host, a wrong secret, a rate limit) and check that the server or UI handles it. Integration tests check that the pieces really work together, so they stick to the paths users take when everything is up. Every failure case has a component test, and integration doesn't repeat it.

The integration suite runs against real services:

- a real OIDC authorization server (`oidc-provider`), started automatically on loopback: password sign-in, consent/grants, discovery, PKCE, signed ID tokens, session cookies, calendar writes, logout, SSO re-login, and independent sessions for two users;
- a real ICS feed over HTTP;
- two separate Flow instances that schedule tasks for each other;
- the voice front door: sign in, create an integration token, run `server/scripts/ha-check.mjs` (the requests Home Assistant sends) against the server, then revoke the token and see the check refused. No Home Assistant takes part; checking a real instance is a manual step (`docs/HOME_ASSISTANT.md` §2.4);
- **CalDAV two-way sync** against a real Radicale server: `pip install radicale`, or set `RADICALE_URL`;
- **AI capture** against a real Ollama model: set `OLLAMA_URL`, and optionally `OLLAMA_MODEL` (default `qwen2.5:0.5b`).

The OIDC integration tests run automatically with `npm run test:integration --prefix server`:
the identity provider and Flow run locally with isolated in-memory provider state and
throwaway Flow databases, with no Docker or external account required. They exercise
a real protocol implementation; they do not substitute a fake token endpoint. This
checks OIDC interoperability, while deployment-specific Authelia access policies and
live credentials still need verification on your instance.

OIDC component tests use a controllable fake provider for invalid claims/signatures,
provider failures, replay and browser binding, CSRF, session rotation/revocation,
restart behavior, secure cookies, redirect spoofing, and login rate limits. Unit tests
cover configuration validation, loopback restrictions, CSRF request rules, credential
expiry and store capacity. The web component tests cover login choices, session
bootstrap, logout, logout failures and mobile sign-out.

The Radicale and Ollama tests are skipped when those services aren't available.

**Coverage.** The aim is 100% line coverage across all test suites together, for the server and the web UI; code that no test can reach is deleted rather than excluded. Each CI run's summary page shows the coverage per suite and combined, and CI fails when the combined line coverage is below 100%.

- **Server:** `cd server && npx c8 --all --include='src/**' node --test --test-concurrency=3 'test/unit/**/*.test.js'` measures the unit tests (use `test/component` or `test/integration` for the other suites; run them with `TZ=UTC`).
- **Web UI:** `npx vitest run --coverage` in `web/` measures the unit and component tests in one run; `npx vitest run test/unit --coverage` measures the unit tests alone.

**Linting.** `npm run lint` runs ESLint on the server and the web UI (also `npm run lint --prefix server` or `--prefix web`). It uses ESLint's recommended rules plus React's rules of hooks, and CI fails on any error.

## CI/CD

CI uses the shared workflows from [shreyasajj/ci](https://github.com/shreyasajj/ci). Every pull request, every push to `master` and a weekly run (to catch newly published advisories) run `.github/workflows/ci.yml`: ESLint, the unit and component tests of the server and the web UI, the server's walks (split over four machines, without coverage), the server's integration tests against a real CalDAV server, the server's unit and component tests on Node 22 (the oldest supported version; the walks run on Node 24 only), `npm audit`, dependency review, and a Docker build with a smoke test and a Trivy scan. `master` only accepts changes through pull requests whose `report / CI passed` check is green; that check fails when any of the above fails or combined line coverage is below 100%.

- **Report:** each CI run's summary page has the test results per suite, coverage per suite and combined, and the lint results.
- **Releases:** every push to `master` that passes CI publishes a [GitHub Release](https://github.com/shreyasajj/flow-calander/releases) `vX.Y.Z` and the image `ghcr.io/shreyasajj/flow-calendar-server` for amd64 and arm64, tagged `latest`, `X.Y.Z` and `sha-…`. The version follows from the conventional commit messages since the last release (`fix:` raises the patch version, `feat:` the minor version). The release has the run instructions and a `docker-compose.yml` pinned to that version.
- **Dependabot:** weekly grouped updates plus security updates. A pull request that passes CI is merged automatically (`automerge.yml`).
- **npm audit fix:** `npm-audit-fix.yml` runs nightly and opens a pull request with `npm audit fix` when that changes anything; it is merged automatically once CI passes.
- **CodeQL:** GitHub's default code scanning setup. `codeql-fix-prs.yml` opens a pull request with GitHub's Autofix patch for each open alert (or an issue when there is none); those are reviewed and merged by hand.
- **AI integration:** `ai-integration.yml` runs the Ollama tests with a real small model on every push to `master` (not a required check, since it downloads a model).

## Tech stack

- **Server**: Node.js + Express + better-sqlite3 (WAL mode); zero-dependency ICS/CalDAV parsing
- **Web**: React 19 + Vite PWA, no UI framework — hand-rolled dark UI
- **AI**: any Ollama model via structured JSON output
- **Deploy**: multi-stage Dockerfile, single image
