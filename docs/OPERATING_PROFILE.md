# The operating profile

What Flow assumes about how its owner works, in one place. Every number here is a starting assumption the owner can change (Settings → Day shape → Advanced, or `PUT /api/profile`, `API.md` §4a.6). Nothing here is learned. From P11 one thing is learned beside it: a larger margin before a date for a project or kind of activity whose finished work kept running over its estimates (§4, `API.md` §4k); it never replaces a number here and is never below `obligation.margin_percent`.

Built in P4 (`docs/superpowers/plans/2026-12-10-phase-4.md`). Code: `server/src/profile.js` (keys, ranges, validation), `server/src/day-profiles.js` (day types), `server/src/day-windows.js` (a day's windows by the local clock), `server/src/day.js` (the day and day start), `server/src/migrations/007-profile.js` (tables and seeds).

## 1. The switch: day shape

`day_shape` turns every rule of §2 on or off.

- **Off:** the plan is block for block the plan of P3. Availability still comes from the day types (§3), and travel buffers and an office day's commute are still busy time; there are no sessions, breaks, transitions, utilisation target or night.
- **On:** the plan has sessions and breaks, transitions between kinds of activity, a share of personal time kept free, and a night nothing is planned in (`SCHEDULING.md` §8).
- **Default:** on for a new database. A database from before P4 starts with it off (source `migrated`), so it plans identically to Phase 3 with the three planner fixes of this phase (054b5b2, ca8dd32, 62f63f6), and nothing else moves on the day of the upgrade; the calendar shows one offer ("Turn on" / "Not now") until the owner answers. "Not now" states `false` and moves nothing.

Turning it on or off, or changing any number below, plans again from scratch: pins and a block in progress stay, everything else is placed under the new rules. So turning it off again does not bring back the plan from before it was turned on: that plan carried positions kept from earlier replans, and the new one is placed from scratch under the old rules (the same hours, the same order of tasks). Flow keeps no copy of an earlier plan to return to; a block that matters where it is can be pinned first.

## 2. The keys

Minutes are on the 15-minute grid unless the row says otherwise. `null` returns a key to its default. Each value has a `source`: `default` (never written), `migrated` or `stated`.

| Key | Default | Range | From the spec | What it changes |
|---|---|---|---|---|
| `day_shape` | on (off after an upgrade) | boolean | §3 "designed around my personal working style" | Every rule below |
| `focus.preferred_minutes` | 150 | 30–240 | §3, §13: "focus sessions of approximately two to three hours" | How long a session is filled; a session passes it only to finish a task |
| `focus.min_minutes` | 60 | 15–120 | §13 "minimum useful focus duration" | A session this long earns a break; shorter free time goes to small tasks |
| `focus.max_minutes` | 180 | 60–300 | §13 "maximum suggested continuous focus duration" | A session never passes it, not even to finish a task |
| `recovery.minutes` | 45 | 15–120 | §3, §13: "recovery breaks of approximately 45 minutes" | The break after a session of at least the minimum |
| `recovery.min_minutes` | 15 | 15–120 | §9: breaks are soft constraints; an obligation is not | The shortest a break becomes when a hard deadline would otherwise be missed (`SCHEDULING.md` §8.4) |
| `small_task.minutes` | 30 | 15–60 | §13 "do not fragment meaningful work merely to fit small unrelated tasks" | Tasks with less than this left (no deadline, not ASAP) wait until everything else is placed, then fill what is left |
| `utilisation.percent` | 65 | 10–100, any integer | §21 "plan approximately 65% of discretionary time" | The share of each day's personal and discretionary time planned; the rest stays free. A day type may set its own |
| `sleep.bedtime_minute` | 1410 (23:30) | 1080–1800, any integer (above 1440 is after midnight) | §9, §10 "necessary sleep opportunity", "do not encourage sacrificing necessary sleep" | When the night starts |
| `sleep.minutes` | 480 | 240–720 | as above | How long the night is; nothing is planned in it, and no rule relaxes it |
| `day.rollover_minute` | 240 (04:00) | 0–720 | §10 "days that extend past midnight" | When one day ends and the next begins (§4) |
| `transition.same_context_minutes` | 10 | 0–120, any integer | §14 "similar computer activities: 5–10 minutes" | The gap between two tasks of the same kind of activity (different projects) |
| `transition.default_minutes` | 15 | 0–120, any integer | §14 | The gap between two kinds of activity no pair names |
| `obligation.margin_percent` | 25 | 0–100, any integer | §21 "uncertainty"; §11 recommended start | The safety margin before a date: this share of the work left (at least 15 minutes) is added when the recommended start is worked out, counted in time the task could be worked on (`SCHEDULING.md` §9). It moves no block: a change replans nothing from scratch (`NOT_SHAPING`). From P11 a margin learned for a task's project or kind may be larger; P11 never goes below this one (`SCHEDULING.md` §9e) |

From P6b three more keys change how a focus session behaves, not where blocks go (`NOT_SHAPING`, `server/src/profile.js`). They have **no Settings row** (owner decision for 6b: no new rows); the one the owner can switch is under Settings → Changes → What Flow does by itself.

| Key | Default | Range | What it changes |
|---|---|---|---|
| `focus.extension_minutes` | 30 | 15–120, on the quarter hour | What **+30 min** and the session going on by itself ask for (`step_minutes`) |
| `focus.restart_minutes` | 10 | 0–30 | The restart buffer: after an interruption of 15 minutes or more, counting starts this long after Resume |
| `focus.auto_continue` | on | boolean | Whether a running session goes on by itself at its `until` while nothing owed is in the way (class `session.continue`) |

From P7 (7a) two more keys change when Flow speaks up, not where blocks go (`NOT_SHAPING`). They have no Settings row of their own either: the switch is under Settings → Changes → What Flow does by itself ("Flow speaks up when something needs you"), and the Flow app hands its own "Minutes before" over to the lead once, then hides that setting (`API.md` §4e.5).

| Key | Default | Range | What it changes |
|---|---|---|---|
| `nudge.enabled` | on | boolean | Whether Flow speaks up by itself (class `nudge.send`). Off: every waiting nudge is withdrawn and nothing is made or said; on again starts afresh, saying nothing about what was already true (`API.md` §4e.4) |
| `nudge.lead_minutes` | 5 | 0–30 | How long before the time to leave, and before a block starts, the nudge is said |

From 8a one more key, with no Settings row (set it through `PUT /api/profile { values: { "projects.active_limit": 4 } }`). It is not shaping (`NOT_SHAPING`): a change plans nothing again; it is read when a project is activated (`API.md` §4g.3).

| Key | Default | Range | What it changes |
|---|---|---|---|
| `projects.active_limit` | 3 | 1–20 | How many projects may be active before activating one more, or making a new one from the Projects tab, asks first (keep it as an idea, activate it instead of one, or anyway). Every active project counts; projects that were active before the upgrade are not asked about. `GET /api/today` `projects.limit` and `profileValues` `projects.limit` read it |

From P11 one more key, with no Settings row of its own: the switch is under Settings → Changes → What Flow does by itself ("Flow allows more time where work has run over"). It is not shaping (`NOT_SHAPING`): a margin moves no block.

| Key | Default | Range | What it changes |
|---|---|---|---|
| `learning.enabled` | on | boolean | Whether Flow works out, once a day, a larger margin before a date from finished work that ran over its estimates (class `learning.adjust`), and uses it. Off: every margin is `obligation.margin_percent` again; what was learned is kept, not used, and nothing more is worked out. On again uses it the next morning (`API.md` §4k.2) |
| `places.enabled` | on | boolean | Whether Flow keeps where events are (an event's `LOCATION` from its calendar, or **Where** on an event made in Flow) and remembers a way there per place (Phase 12a, `API.md` §4l). Shapes no window, but a change replans, because the ways it gives or takes are the planner's input. Off always clears: turned off by `PUT /api/profile` or by the page's switch (`POST /api/places/clear { all: true, locations: true }`), nothing more is stored and every stored location and remembered way is cleared for real, in the same request. On again: the next sync stores locations |
| `signals.start_day` | on | boolean | Whether two of the owner's devices that agree start the day (Phase 12b, class `day.start_signals`, `API.md` §4m.3): two different devices of bed, phone and computer changed to "up" within 20 minutes, inside the waking hours (90 minutes before the night ends to 6 hours after), on a day not started, with day shape on. Does nothing until a `signals` token posts readings. Shapes nothing; a change plans nothing. Off stops starts and **keeps the readings** (they still quiet the speaker); it does not clear as `places.enabled` does |

From P10 one more key, changed under *Tasks → Home* (**Change** beside the daily budget). It is not shaping (`NOT_SHAPING`): upkeep is shown on Today, never planned, so a change plans nothing (`API.md` §4j).

| Key | Default | Range | What it changes |
|---|---|---|---|
| `upkeep.minutes` | 25 | 5–120, in fives | The daily budget for home upkeep: Today's few never pass what is left of it today (R-19-02) |

Phase 14 adds no key: what is kept and for how long is not a setting (`README.md` "What is kept, and for how long"; `ARCHITECTURE.md` §12 item 93). `server/test/unit/profile-docs.test.js` holds that every key of `PROFILE_KEYS` has its row here.

Rules that hold across keys: `focus.min_minutes` ≤ `focus.preferred_minutes` ≤ `focus.max_minutes`, and `recovery.min_minutes` ≤ `recovery.minutes`. A save that would break them is refused and names the fields.

### 2.1 Transitions between kinds of activity

A task may have a kind of activity (`context`): `work_computer`, `personal_computer`, `admin`, `household`, `exercise`, `errand`, `social`, `travel`, `eating`, `rest`, or none (§14's list). The assistant may guess one from a spoken capture; the owner can change it in the task form under "More".

Seeded pairs (the spec's §14 ranges at their midpoint, rounded up to five minutes), each editable or removable; `*` is any kind:

| From | To | Minutes |
|---|---|---|
| household | work_computer, personal_computer | 15 |
| work_computer | personal_computer (and back) | 25 |
| exercise | work_computer, personal_computer | 40 |
| errand, travel, social | anything | 55 |
| anything | rest, eating | 0 |

The cost from A to B: 0 within one project; 0 when either kind is unknown and both are in one area; else the pair `A → B`, then `A → *`, then `* → B`; else the same-kind minutes when the kinds match; else the default. Between two blocks the gap is the **largest** of the transition, the break and any travel, never their sum (§14 "avoid double-counting").

## 3. Day types and a day's windows

A **day type** (day profile) is a set of windows: work time, personal time, and discretionary time either may use. Seeded:

| Day type | Kind | Windows |
|---|---|---|
| Usual | `usual` | The hours Settings had (by default work Monday to Friday 09:00–17:00; personal 17:30–21:30 on weekdays and 09:00–19:00 at weekends) |
| Office day | `office_workday` | Usual's work and personal windows, plus a commute before and after work (0 minutes until set) |
| Day off | `day_off` | Usual's personal windows, plus personal 09:00–17:00 |
| Travel | `travel_day` | None |
| Recovery | `recovery_day` | Usual's personal windows; plans 30% of personal time |

More can be made (`POST /api/day-profiles`); the seeded ones and any in use cannot be deleted.

Which day type a date has: the date's own override (`PUT /api/day/:day/profile`, the calendar's day-header menu), else its weekday's (`PUT /api/weekdays`, "Office days" in Settings), else Usual. A window's minutes count from its date's midnight and may run to 48:00, so hours that end after midnight belong to the day they started on. Windows are read on the local clock of the configured time zone, so a clock change moves nothing.

Personal work is never placed in work time, even when work is done early (§3 "do not assume that completing assigned work early…"); only a discretionary window lets it in.

## 4. The day, the rollover and the night

- A **day** runs from the rollover (04:00) on its date to the rollover on the next: 01:30 on Tuesday still belongs to Monday.
- The **night** begins on each date at the bedtime and lasts `sleep.minutes`. With day shape on it is busy time; with it off there is none.
- The utilisation target is counted per day, rollover to rollover.

## 5. Starting the day

"Start my day" (the calendar button, `POST /api/day/start`) or "good morning" / "I'm awake" by voice (`/api/say`) records when the day began, once per day.

- **It does:** with day shape on, plan today again from now, so work planned while the owner slept is placed in what is left of the day (pins stay); later days keep their blocks.
- **It does not:** move fixed work hours or the night (a late start makes the day shorter), or run when the app is merely opened. With day shape off it only records the time.
- **From two devices (12b).** With `signals.start_day` and day shape on, the same start is made by the system when two different devices say the owner is up (`API.md` §4m.3), with `start_source` `signals` and the line "Day started at 7:42 AM, from two signals". The owner's own start on that day ("Start my day" on the widget or shortcut, "good morning") replaces its time and source and plans as a first start; an undo of it brings the button back and no reading starts that day again. The waking hours are read from this section's night: the night that begins on the date before the owner's day ends that morning.

## 6. Deferred

| What | Phase |
|---|---|
| A start of the day from sensors (phone activity, computer login, presence) | Built in 12b (§5, `signals.start_day`): two different devices, no confidence threshold; presence is not waking evidence |
| Values learned from what really happened beyond the margin before a date: session length, transitions, a corrected estimate, the start of the day (P11 learns only the margin, `ARCHITECTURE.md` §12 items 55–64) | Not planned yet |
| Energy states ("I'm tired", "something easy") | P10 |
| A weekly floor for goals without deadlines | P8 |
| Interruption tolerance and coaching intensity (focus-session extensions are P6b; when a nudge is held during a session, at night, in time off or while quiet is fixed in code in 7a, `API.md` §4e.4) | Not planned yet |
| Travel time from locations (instead of minutes typed in) | Built in 12a as remembered, not computed: the first travel the owner gives an event at a place is that place's way for every later event there, until the owner changes or clears it (`API.md` §4l). No travel table, mode or routing |
