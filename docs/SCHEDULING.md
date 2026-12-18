# Scheduling algorithm: how the planner evolves

The planner stays deterministic and greedy. This document says exactly what changes, in what order, and what evidence would justify a different class of algorithm. Phases refer to `docs/ROADMAP.md`.

## 1. Starting point

`server/src/plan.js` (`planSchedule`, pure) and `server/src/scheduler.js` (`rebuildSchedule`, database wrapper). Behaviour today:

1. `startFrom` = now rounded up to 15 minutes; `horizonEnd` = now + `horizonDays`.
2. Busy = merged intervals of all timed events.
3. Two pools of free slots (work hours, personal hours) minus busy.
4. Tasks sorted: in progress, `asap`, earliest deadline, priority, age.
5. Each task placed as early as possible in its pool, around everything placed before it.
6. Per task: `unscheduledMinutes`, `missesDeadline`, `atRisk`.
7. All rows of `schedule_blocks` deleted and reinserted with new ids, on every write **and every read**.

## 2. Why greedy remains the right core

Tasks can be split into chunks. For splittable work on a single timeline with release times and deadlines, placing work in earliest-deadline-first order is optimal for feasibility: if any arrangement meets all deadlines, that one does. The existing sort is already close to that order.

What the spec asks for beyond feasibility (focus blocks, recovery, stability, interest) are preferences. They are handled by how free time is shaped before placement and by tie-breaking, not by search.

Two things make the real problem harder than the textbook one, and both are handled explicitly rather than by a solver: the minimum chunk size (§7) and the two overlapping pools of work and personal time (§8).

## 3. Step 1 (P3): reading stops writing

| Change | Detail |
|---|---|
| Split the wrapper | `computePlan(db, now)` gathers inputs and calls the pure planner; `storePlan(db, plan, reason)` writes; `replan(db, reason)` does both |
| `GET /api/schedule` | Returns the stored plan: `{ blocks, health, generatedAt, planId, issues }`. It no longer calls the planner |
| Who replans | Every write handler (as today, through `respondWithSchedule`), the calendar sync, and the tick loop when the plan is dirty or the clock has crossed a block boundary since `generatedAt` |
| Plan record | One `plans` row per replan: reason (`task.changed`, `tick`, `reset_day`, …), a summary (counts, minutes moved versus the previous plan, issues), and `duration_ms` |
| Health storage | `health` and `issues` are stored in `plans.summary` so a read returns exactly what the replan computed |

Behaviour preserved: the response shape gains fields and loses none; a write still returns the fresh schedule.

## 4. Step 2 (P3): hard and soft inputs

Every input is classified once, in one table in the code, so that the answer to "can the planner move this?" is never implicit.

| Hard (never violated; if impossible, reported) | Soft (preferred; relaxed in the order of §8.4) |
|---|---|
| Timed events, local and imported | Focus-session length |
| Blocks the user locked | Recovery after a session |
| Availability windows for the task's life area | Transition gaps between contexts |
| Sleep window (P4) | Utilisation target for discretionary time |
| Travel buffers attached to events (P4) | Keeping the previous plan's placement |
| `earliest_start_ts` | Soft deadlines |
| (Dependencies between tasks: not built; P8 chose waiting, not a graph, `ARCHITECTURE.md` §12 item 31; a waiting task is left out of the input, below) | Project continuity; interest; energy fit (P10: not a planner input; a tired day changes the next action only, §9d, `ARCHITECTURE.md` §12 item 50) |
| Hard deadlines | Preferred routines |
| The current focus session and blocks inside the freeze window (§6) | |

Deadline kinds. The spec lists six; the planner needs two behaviours and two extra fields.

| Spec term | Stored as |
|---|---|
| Hard deadline | `deadline_ts`, `deadline_kind = 'hard'` |
| Externally promised delivery date | `deadline_kind = 'hard'`, `commitment = 'external'` (drives stronger coaching in P7, same planning) |
| Preferred completion date | `deadline_kind = 'soft'` |
| Flexible target | `deadline_kind = 'soft'` with `priority = 'low'` |
| Earliest possible start | `earliest_start_ts` |
| No deadline | `deadline_ts IS NULL` |

Existing tasks are backfilled as `soft`, which preserves today's behaviour (a deadline that orders and warns). The task form gains one switch, "must be done by then".

**What is handed to the planner (from 8a).** `planInput` decides which rows the planner sees at all, before any of the above:

- **Tasks:** a task is handed over when it has no project, its project is `active`, it has a date (`deadline_ts`), or the open session (running or paused) is on it (`server/src/portfolio.js` `plannable`); a task of a project that is not active, resting after a stop, is not planned (`scheduler.test.js`, `a stopped session on a paused project's task plants no block …`). A project paused, finished, dropped or kept as an idea takes its undated work out; a date is planned, owed and announced whatever the state (PJ3, `server/test/unit/project-properties.test.js`). The replan that follows drops the blocks of a task that left, as for a task marked done, a pinned block included; undo gives them back through the plan before. `planInput` `options.active` plans one project as if active: the limit's one what-if plan (`API.md` §4g.3).
- **Waiting (from 8b).** The rule now reads: a task is handed over when the open session is on it, **or** it has a date, **or** no wait is in force and it has no project or an active one (`plannable(task, project, held, waiting)`; `waiting` defaults to an empty set, so every 8a caller reads as before). `planInput` computes `waiting` with `waitingOf` (`server/src/waiting.js`) from the open tasks it already reads, with no further query and no clock: a task waits on a person while `waiting_on` holds text, and on a task while `after_task_id` names an open task; a task on a circle waits on no task. So a waiting task **with a date stays in the input**, planned, protected and announced (Decision 21: `obligations.js` is not edited), and so does the open session's task; every other waiting task has no block, and the act that ends its wait (cleared, **It's here**, the awaited task done or deleted by any path, an undo) replans inside itself. The planner (`plan.js`) is not edited in Phase 8: no ordering between tasks, no reserved minutes. Tests: `server/test/unit/portfolio.test.js`, `server/test/unit/scheduler.test.js`, `server/test/component/waiting.test.js`, and the walk `server/test/unit/waiting-properties.test.js` (PJ17: after every step the input is exactly what a second, plain implementation of the rule gives; PJ3: the dated tasks are those of a twin where nothing waits). §9c is unchanged: no figure of it moved (the noise of every existing nudge kind is the same digit for digit with follow-ups seeded).
- **Events:** every timed event except those marked free (`TRANSP:TRANSPARENT`) or declined by the owner's own address (E2, `server/src/attendance.js` `NOT_GOING_SQL`); tentative, unanswered and events of a calendar with no known address hold time. The rows handed over keep exactly `id, title, start_ts, end_ts`.

Placement order becomes two passes over the same free time:

1. **Obligations.** Tasks with a hard deadline, earliest deadline first; ties by priority, then age. Placed as early as their windows and `earliest_start_ts` allow.
2. **Everything else.** Ordered by a score (§9), placed into what remains.

`in_progress` and `asap` no longer jump ahead of hard deadlines; they sort first within their own pass.

## 5. Step 3 (P3): reporting infeasibility

A hard input that cannot be honoured is never moved or dropped silently. The plan carries a list of issues:

```
issue = {
  kind: 'hard_deadline_miss' | 'no_room_in_horizon' | 'blocked_by_dependency' | 'window_too_small' | 'locked_conflict',
  task_id,
  shortfall_minutes,                // how much does not fit before the deadline
  window: { from, to, available_minutes, required_minutes },
  because: [                        // what is using the time, largest first
    { type: 'event' | 'task' | 'sleep' | 'outside_hours', id?, title?, minutes }
  ],
  options: [                        // each one computed, not guessed
    { action: 'extend_deadline', to },            // earliest time at which it would fit
    { action: 'reduce_estimate', minutes },       // the estimate at which it would fit
    { action: 'defer_task', task_id, frees_minutes },
    { action: 'add_window', day, minutes }
  ]
}
```

- The task is still placed as well as possible (as today), and `health[task].atRisk` stays for existing clients.
- `because` is produced by intersecting the task's allowed windows before the deadline with the busy list and with earlier-deadline placements.
- `options` are produced by re-running the pure planner with one input changed, which costs one extra plan per option and is done only for the first three issues.
- Scenarios 20 and 29 are tested on this structure.

## 6. Step 4 (P3): stability and pinning

| Mechanism | Rule |
|---|---|
| Stable identity | A block's identity is `(task_id, seq)` where `seq` counts the task's chunks in time order. `storePlan` updates rows whose times changed, inserts new ones, deletes surplus ones. Row ids survive when the chunk survives |
| Stable calendar UIDs | Pushed and published UIDs become `flow-<taskId>-<seq>`. One migration-time resynchronisation removes the old start-time-based UIDs from CalDAV calendars |
| Locked blocks | The user can lock a block ("keep this here"). A locked block is a hard input: its time is removed from free time and its minutes are subtracted from the task's remainder before placement. A lock that collides with a new fixed event produces a `locked_conflict` issue instead of moving |
| Freeze window | Blocks that start within the next 120 minutes (profile value), and any block in progress, are kept exactly if they are still valid: the time is still free of hard inputs and the task is still open. They are treated like locked blocks for this replan |
| Keep-if-valid pass | Beyond the freeze window, each task is first offered the positions it held in the previous plan. A position is kept if it is still free and keeping it does not make any hard deadline miss; otherwise the task is placed normally |
| Churn measure | `plans.summary.moved_minutes` = minutes of blocks whose start changed versus the previous plan. Shown in the status endpoint; a "significant schedule change" for the autonomy policy is defined on it |

**A pin and the work left.** A pin fixes *when* a task is worked on; how long follows the work. Every carried block, a pin included, is cut to what its task has left (`plan.js` `run`), and the stored row follows. Three cases: (1) a smaller estimate: a pin of two hours on a task with one hour left becomes one hour; (2) work reported (by hand or a focus session's minutes): the pin shrinks by what was done, and goes when nothing is left; (3) the estimate grown again afterwards: the pin does **not** grow back, and the extra work is planned elsewhere like any other work. Keeping the length the owner first gave would reserve empty time, break the planner invariant "a task never gets more minutes than it has left" (a property, a mutation and the fingerprints stand behind it), and move blocks on the day it shipped. To give a pin its length back, pin the block again at the length wanted (Phase 7 decision 14; test `plan.test.js` "a pin shortened to what was left does not grow back when the estimate grows; the rest is planned elsewhere").

Protecting the current activity (§9 "protect … current activities across replanning") is the freeze window. Protecting fixed commitments is the hard list of §4.

## 7. Step 5 (P3): correctness repairs

Each has a failing unit test first.

| Defect | Repair |
|---|---|
| Daylight-saving days: window computed as midnight plus a millisecond offset (`plan.js:50-52`) | Build window edges with local `Date` setters (`setHours(h, m, 0, 0)`), which honour the clock change. Unit tests run the pure functions with `TZ` set to a zone with a transition, in a separate test file started with that `TZ` |
| Only the first start is on the 15-minute grid | Round every free-window start up to the grid |
| Minimum chunk leaks (60 + 30 for a 90-minute task with a 60-minute minimum) | When a chunk would leave a remainder smaller than the minimum, either take the whole remainder in this window if it fits, or shorten this chunk so the remainder equals the minimum. A task shorter than its minimum is one chunk |
| No progress | `tasks.done_minutes`. Remaining = `duration_minutes − done_minutes`, never below zero. Set manually in P3 ("I did an hour of this"); maintained by focus sessions in P6 |
| Windows that cross midnight yield nothing | Windows are stored as start and end minute where the end may exceed 1440; the day loop handles the overflow (needed by P4's waking-day model) |
| Cost grows with placements because they are re-merged per slot (`plan.js:109`) | Maintain one merged busy list and insert into it; no behaviour change |

## 7a. What P3 built, against §3–§7

Built by `docs/superpowers/plans/2026-12-10-phase-3.md`. Where the code differs from the sections above, the code is right and this list says how.

| Planned (§3–§7) | Built |
|---|---|
| `computePlan`, `storePlan`, `replan` | As planned, in `server/src/scheduler.js` (takes `db` and `now`; no import of `db.js`) and `server/src/plan-store.js`. `planDue` says why the tick should plan (`block_ended`, `new_day`, `dirty`) |
| `GET /api/schedule` returns the stored plan | Yes (`server/src/routes/schedule.js`). It no longer calls the planner. Start-up replans once, so a plan always exists |
| Who replans | Every write handler; the calendar sync; a 30-second server tick when a stored block has ended, the local day changed, or the last replan failed. No client needs to be connected. A replan that changes nothing writes nothing (blocks, health and issues compared) |
| `plans` row per replan, `health` and `issues` stored in the summary | Yes; the newest 20 are kept. `moved_minutes` is in the summary and in `/api/status.plan` |
| Classification table in the code | `HARD_INPUTS` and `SOFT_INPUTS` in `server/src/plan.js`, read by a unit test |
| Deadline kinds | `deadline_kind` (`hard`/`soft`), `earliest_start_ts`, `commitment` (stored; no planning effect yet), `done_minutes`. Existing tasks became `soft` |
| Two passes | Pass 1: hard deadlines, earliest first (`hardOrder`); pass 2: the existing order. The score of §9 is P5 |
| Issue kinds | `hard_deadline_miss`, `window_too_small`, `no_room_in_horizon`, `locked_conflict`. `blocked_by_dependency` waits for P8 |
| `because` types `event`, `task`, `sleep`, `outside_hours` | `event`, `task`, `outside_hours`, plus `too_late` (what is left exceeds the whole window) and `fragments` (free time in pieces below the minimum block), so every issue has at least one reason. `sleep` is P4 |
| Options `extend_deadline`, `reduce_estimate`, `defer_task`, `add_window` | `extend_deadline`, `reduce_estimate`, `reduce_min_chunk`, `defer_task` (made real through the other task's `earliest_start_ts`; the option carries `until`), `unlock`. Each is checked by planning again with the plan just made as the previous plan, for the first three issues. `add_window` waits for P4's availability tables |
| Stable identity `(task_id, seq)`, `seq` in time order | `seq` is a number a row keeps for life; a new row takes the smallest number its task is not using. Renumbering in time order would change every UID of a task whenever its first chunk ends |
| One migration-time resynchronisation of CalDAV UIDs | None needed: the existing push deletes every entry whose UID is no longer wanted, so the first push after the upgrade replaces the old entries once |
| Locked blocks | `PATCH /api/blocks/:id { locked }`, in place only (no dragging, no pinning at another time). A pinned block under a later event stays and raises `locked_conflict` |
| Freeze window, keep-if-valid | As planned, 120 minutes, no setting. **Decision (owner to confirm):** a deadline of *either* kind can release kept positions beyond the freeze window, never a pinned or frozen block; the released plan is used only when it misses strictly fewer deadlines. Release repeats while each round is strictly better, at most once per task (each round releases from a later point). If a hard deadline is still short after that, every kept position beyond the freeze window is released, so keeping never costs a hard deadline that planning afresh (pins and the freeze window held) would meet. With the rules of P4 a single run is not enough (settling is greedy, and a plan made from scratch settles elsewhere): when the settled plan is short of a hard deadline still ahead and kept positions beyond the freeze window were offered, the plan made again from the end of the freeze window and settled is taken if it misses fewer of those minutes and no more for any one task. Where it would trade one task's deadline for another's, the kept positions decide. An option is tried on both plans the replan after it could make (the one that keeps, and the one made again from the end of the freeze window), and is offered only when it holds on both, so it still costs nobody once taken. A frozen block that has not started and ends after its own task's new hard deadline is planned again before the deadline, when that shortens the task's own shortfall and misses no more elsewhere; a block in progress always stays. The planner then plans again from its own result, at most three rounds, until nothing moves, so an immediate replan with nothing changed moves nothing and adds or removes no issue. Only hard deadlines were meant to (§6); with every existing task soft, that would have queued a new task due tomorrow behind older work |
| `asap` | **Decision:** no longer pre-empts the next two hours; it takes the first free time after them |
| Counting a block in progress | **Rule:** a block in progress counts from its start until work on its task is reported during it (`PATCH` of `done_minutes`, recorded as `tasks.done_at`), and from the report on afterwards. Time passing alone changes nothing (no counting by the minute, which would move the plan every tick). So planned + done + unscheduled is the task's duration, and no block that has ended is counted or offered. A block in progress that its task no longer needs is not kept |
| Minimum block next to a kept one | A task's latest kept position is released while what is left would be below the minimum block (or the kept block itself is below it), so the remainder is never a sliver. Next to only pinned, frozen or running blocks, what is left may be one block shorter than the minimum: it is the whole of what is left |
| Horizon | Ends at now plus `horizonDays`, down to the quarter hour, so a block at its edge holds still between replans. A hard deadline after the end of the horizon is not judged yet: work that does not fit is `no_room_in_horizon` with no `reduce_estimate` |
| `defer_task` | Offered only when the other task then has no fewer minutes planned and misses no deadline it meets now |
| Revision and exact issues | A replan that changes only repeat occurrences (a new day topping up a series, a flexible repeat sliding) moves the revision. A calendar sync that added, changed or removed an event compares issues exactly; imported events keep their ids from sync to sync |
| Finishing early | **Decision:** leaves a gap (stability wins). `POST /api/schedule/replan { "fresh": true }` repacks everything except pins and a block in progress; no button until P6 |
| Correctness repairs | Local-clock windows (both clock-change days tested in `America/New_York`), every start on the grid, a real minimum block (a 90-minute task with a 60-minute minimum is never 60 + 30), `done_minutes`, windows past midnight accepted by `dayWindows` (the settings still cannot express them; P4), one free list per area |
| Performance | Budgets tested: 200 tasks over 30 days plan in under 200 ms (the lowest CPU time of nine, judged against a yardstick; `README.md`, Testing), an overloaded plan with reasons and options too, and a whole replan (plan and store) in under 300 ms. Not yet measured on the owner's data (`/api/status` `plan.duration_ms`) |
| Fixtures | Scenario fixtures are named tests in code (`server/test/unit/plan-scenarios.test.js`: S-20, S-29, S-23); the corpus of §11 is a seeded generator (`server/test/support/plan-corpus.js`) with property tests over 300 seeds |
| UI | One checkbox ("Must be done by then"), reasons and one-tap options on a task that does not fit, a pin on each planned block, a notice when another device changed what is being edited, one checkbox on a fixed repeat ("Stays in its original time zone"); revision polling instead of the five-minute reload |

Known limits: issues are as of the last replan that changed something (the minute counts of an issue are not refreshed as the clock moves); `because` attributes time by overlap, not by cause; with overlapping work and personal hours "outside your hours" is counted for the task's own area; deadlines captured by voice are soft.

## 8. Step 6 (P4): the shape of a day

### 8.1 Availability

`workHours` and `personalHours` become rows of `availability_windows` attached to a day profile (remote workday, office workday, day off, weekend, travel day, recovery day, custom). Each window has an `area` (`work`, `personal`) and a `discretionary` flag. A task may be placed in a window when its life area matches, or when the window is discretionary. This is the whole implementation of "finishing work early does not free working hours" (scenario 22): personal tasks have no window there unless the profile grants one.

The day's profile is chosen by weekday default, overridden per date (`day_overrides`).

### 8.2 The waking day

- `day_state.started_at` is set by "I'm awake" (voice, button, the widget, or from P12 a sensor rule), once a day: the day `now` belongs to by the rollover. Until it is set, the planner assumes the day starts with its first window: nothing is clipped and nothing is guessed.
- When it is set (and day shape is on), the replan passes `rebuildDay: { from, to }`, the edges of that day. A block of the stored plan that starts inside it **before now** did not happen (the owner was asleep): it is not carried, not a kept one, not a frozen one and not one "in progress", and its work is planned again from now; pins stay. The day's stored rows and the blocks that "ended" in it are dropped too, so the break of a session that did not happen holds nothing, even when it runs past the day's end (a bedtime after the rollover). Blocks still ahead today are kept as in any replan, and today is planned under every rule (scenario 1). A start that drops nothing (nothing of the day began before now, or all of it is pinned) is an ordinary replan.
- Later days are left alone: a block of a later day that an ordinary replan at the same moment keeps is held in the first run, as a frozen one is. The rounds of settling that follow are ordinary replans, so what is stored is what the next look keeps; they let such a block go only where a deadline needs it, or where the work planned again from the morning comes first in the planner's order (or both are past their dates). If planning the start without holding later days meets deadlines better (fewer hard minutes short, then fewer dates missed), that plan is taken. Starting the day never plans less of today, from now, than an ordinary replan at the same moment. Work windows are **not** shifted: fixed hours are fixed.
- A pin that ended stays a pin among the blocks kept as ended: starting the day again keeps it as having happened.

*Built (P4 Task 13).* Checked by `S-01` (a workday woken at 11:40, a day off woken at 13:10, a wake with fifteen minutes of work left, "awake" after midnight on a day already started, and a night owl whose session runs past the end of the day) and over the seeded corpus: pairs of a plan made at the day's first window and the day started at a late `now` (hours after work started, after every window, 00:30 of the day before, 04:01 of a new day; one in two with a pin before and after the start), also on the days the clocks change and the days before them, on overridden days, and with a hard task due an hour before the day ends. There every rule holds, nothing starts before now except pins, pins do not move, what lost time is reported or moved, starting twice is starting once, today from now has at least the minutes of an ordinary replan, and, per start, a block of a later day that an ordinary replan keeps moves only for one of the reasons above.
- The sleep window (profile: target bedtime and minimum sleep opportunity) is a hard busy interval. A late start therefore shortens the day; it does not push work into the night.

### 8.3 Focus blocks, recovery, transitions

The placement loop changes from "fill each free window with the next task" to "build sessions":

1. Take the next free window of at least the minimum useful focus length (profile, default 60 minutes). Shorter windows go to a **small-task pass** at the end (tasks under 30 minutes, same-context batches).
2. Choose the session's anchor: the first task in the current pass order that is allowed in this window.
3. Fill the session up to the preferred focus length (default 150 minutes, maximum 180) with the anchor, then other tasks of the same project, then tasks of the same context, each still in pass order.
4. Close the session. If it lasted at least the minimum focus length, reserve a **recovery** block after it (default 45 minutes). Recovery is a block of kind `recovery`: visible on the calendar, soft.
5. Between consecutive blocks of different contexts, insert a **transition** gap from `transition_costs` (defaults from §14 of the spec).
6. One gap serves several needs: the gap between two blocks is the **maximum** of recovery, transition and travel buffer, never the sum. This is the rule that prevents double counting.

Travel buffers on events (`travel_before_minutes`, `travel_after_minutes`) are hard busy time adjacent to the event, entered by hand or, since P12a, filled from the way remembered for the event's place when the event has no travel of its own (`scheduler.js` `planInput` through `places.js` `waysOf`; §9f).

**Settled for sessions (built in P4, Task 8).** These rules apply only when the planner is given the rules of a day's shape; without them the plan is the P3 plan, unchanged.

- A **session** is a run of blocks whose gaps are under 15 minutes. It may pass the preferred length (N) only to finish a task, and never the maximum. A block continues a session only while the session stays within N.
- When a session reached the minimum (default 60), the next block starts at least the recovery length after it. An event or busy time already in that gap counts as the break: nothing extra is added after it.
- A shorter tail is planned rather than nothing: 8 hours of work becomes 150, 150 and 90 minutes, each followed by its break.
- Each session of at least the minimum shows a `recovery` row of the plan's shape, `[end, end + recovery)`, clipped at the next block (then `relaxed: true`) and left out where an event, busy time or a task's travel already is.
- The plan remembers blocks that ended within the maximum plus the recovery length (`past`), so a session that began before now still counts, and a break that has begun keeps its time after its blocks are gone: nothing new starts before it ends.
- A block kept from the last plan is never shortened to fit these rules; when the session it ends cannot otherwise finish its task, it is placed again.
- A task's travel before its block may lie inside an event's travel after (one journey); it is never inside the event.

**Settled for transitions, grouping and small tasks (built in P4, Task 9).**

- **Transition cost** from task A to task B: 0 between two blocks of the same task (the activity goes on; no transition row either); else 0 when they share a project; else 0 when either kind of activity (`tasks.context`) is unknown and both are in one area; else the pair `A>B` of `transition_costs`; else `A>*`; else `*>B`; else the same-kind cost when the kinds are equal; else the default.
- **One gap, the largest need.** The gap before a block is the largest of: the transition into it, the way back from the block before, its own way there, and the break when the session before reached the minimum. Never a sum. A block continues a session only when that need is zero. Travel buffers of events are busy time; the gap is measured from the last *block*, so a way there may lie in an event's way back.
- **Grouping** (second pass only). After a task is placed, while the session it ends has at least 15 minutes left to the preferred length, the first later task that shares its project (failing that, its known kind of activity) and can start right after the session is placed there, if it is finished before its deadline (when it has one). The search stops at the first task in the way that has a deadline, is ASAP or in progress: grouping never jumps over something urgent. Obligations stay in deadline order.
- **Small tasks.** A second-pass task with less than the small-task length left (default 30), no deadline, not ASAP and not in progress waits until every other task is placed, then goes into what is left, grouped by kind of activity. Grouping may still pull one into a session of its own project.
- **Rows.** Between two sessions, when the first is shorter than the minimum (otherwise the gap is a break), the gap is at most an hour and the transition is the largest need above zero, the plan's shape shows a `transition` row over the gap, named after the block it leads to. Rows never overlap, except two travel rows (one journey).

### 8.4 Relaxation ladder

When pass 1 (obligations) cannot fit with all soft rules applied, soft rules are dropped in a fixed order and pass 1 is retried:

1. Keep-if-valid positions beyond the freeze window.
2. Utilisation target.
3. Recovery after sessions shortened to the profile minimum (default 15 minutes).
4. Focus-session grouping (tasks may interleave).
5. Transition gaps reduced to 5 minutes.

Sleep, fixed events, locked blocks, availability and travel buffers are never relaxed. If the obligation still does not fit, it is an issue (§5). The plan records which rungs were used, so the explanation "I shortened your break because the report is due at five" comes from data.

**Settled (P4 Task 11).** What was built differs from the list above where the list met the rules of §8.3 and §8.5:

- The whole of the planning (carry, release of kept positions, both passes) is one **attempt**. Attempts, in order: every rule; **recovery** (the breaks of obligations at `recovery.min`); **recovery and transitions** (the transitions of obligations at zero as well; travel and lead-ins stay). Rungs 1, 2 and 4 of the list are not rungs: releasing kept positions is already part of every attempt (§6), the target never applies to obligations (§8.5), and grouping never moves an obligation (§8.3).
- A rung eases only pass 1: the gaps of a session that holds an obligation (the break after it), of the block of an obligation and the one after it. Work without a hard deadline keeps every break and transition, so a soft deadline never shortens a break.
- The next attempt is made only while a hard deadline **still ahead** is short and a gap next to such an obligation that rung would shorten lies before the latest of those deadlines. **Rule (found in review):** a hard deadline that has already passed is short whatever the plan, so no rung is tried on its behalf; a rung tried for an obligation still ahead plans pass 1 as a whole, so the gaps of an overdue obligation are eased with it (and it is named with the others). An attempt is taken only when it leaves strictly less hard work short and makes no hard task short that was not; otherwise the plan with every rule stands (on a tie, the unrelaxed plan). A rung plans keeping every valid position, and also with the positions the plan with every rule released, and takes the one with less work short.
- Every round of settling and every option tried runs the whole ladder, so the plan stored is the one the next replan makes and an option is tried as the replan after it will run. Settling stops when a round puts the same tasks in the same places.
- **Never relaxed:** events, pinned and frozen blocks, windows, sleep, travel and commute, earliest starts, the maximum focus length, the minimum break.
- `relaxed` is read from the plan's own blocks, so the same blocks always say the same: `{ rule: 'recovery', task_ids }` lists the obligations of every session followed by a break shorter than the profile's (and of the block after it), `{ rule: 'transitions', task_ids }` the obligations either side of a gap shorter than its transition. A shortened break kept from an earlier plan (frozen since) is therefore still said. Its recovery row carries `relaxed: true` and its shortened length.
- A hard miss that remains gets the reason `breaks`: the minutes inside the task's window that the shortest breaks after its long sessions still hold (the maximum focus length is not counted).
- A kept block closer to its neighbour than the transition between them is released (so a rung's positions do not outlive the rung), as one inside a break already was.

**Inputs from the profile (P4 Task 12).** With `day_shape` off the service gives the planner exactly what P3 built (windows from the day types, the commute, travel): no rules, no days, no sleep. With it on it adds the rules (`focus`, `recovery`, small tasks, the transition table), the owner's days by the rollover each with its day type's own target or the profile's, the night's sleep as busy time, and from the newest stored plan its rows (a break in progress: a recovery row that has not ended and whose session is no longer stored; one that has not begun counts only while its task is open, so the break of a deleted task's session holds nothing), the blocks that ended a short while ago and what it relaxed. A new day by the rollover is a reason for the tick to plan, as a new calendar date is. A change to a value that shapes the plan replans from scratch (pins and a block in progress stay).

### 8.5 Utilisation target

Discretionary time is planned up to a target share (default 65%) per day: pass 2 stops placing into a day's personal windows when the share is reached and moves to the next day. Pass 1 ignores the target. The unplanned remainder is shown as free time, not as failure.

**Settled (built in P4, Task 10).** Only with the rules of a day's shape and the owner's days (rollover to rollover, each with its share: the day profile's own, else `utilisation.percent`):

- For each day, `open` is its discretionary time still ahead (personal and discretionary windows from the grid-rounded now, less events and busy time), and `planned` the minutes of every block of the plan inside that time, whoever placed it. The day's budget is `floor15(open × percent / 100) − planned`.
- Only new pieces of personal tasks in the second pass are limited: a piece takes at most the day's budget and ends with the day; a day whose budget is below the piece's minimum block is skipped. Obligations (hard deadlines), work tasks (their minutes in discretionary time still count as planned) and carried blocks are never limited. A day at 100% has no target.
- A soft deadline is not made late by the target: a personal task with a deadline still ahead is placed with the budget first; if it then ends after its deadline or is not wholly placed, it is placed again without the budget, and that placement is taken only when it has more of the task done by its deadline. Then the plan lists it under `relaxed` as `{ rule: 'utilisation', task_ids }`, and keeps listing it while its blocks are kept. **Rule (found in review):** a task is named only for time over the target that met, or came closer to, its own date; one late whatever the target (its date has passed, or no time before it is free) is planned inside the budget like any personal task and is not named. A task the target makes late only because the tasks before it were held back (the plan is greedy) is not named either: nothing was relaxed for it.
- A soft personal task left without room gets the reason `kept_free` (listed first) for the free time in its window that it could not use; time held back is not an issue by itself.
- **Known limit:** the budget is measured on the time still ahead, because nothing records how much of the elapsed day was really worked (P6's time log). When planned work ends on time, a long day can be topped up late by roughly a tenth of the elapsed time. So with day shape on, **the plan can change when only the clock moves**: as the day goes on, its budget may admit a block it did not before (a replan by the tick then adds it). Nothing already planned is moved by this. `Reset My Day` in P6 uses the same function with the time log.
- **Rule (found in review):** a task whose date has passed is not named under `utilisation`, even while blocks placed past the target for it are kept: nothing is relaxed on behalf of a date already gone. An overdue soft personal task is planned inside the budget like any other, before its date passes and after, so the moment it passes moves nothing.

Goals without deadlines (§8 of the spec) get a floor: each active goal's top task receives at least a weekly minimum (profile value) in pass 2 before deadline-free tasks are ordered by score.

## 8a. What P4 built, against §8

Built by `docs/superpowers/plans/2026-12-10-phase-4.md`. Where the code differs from §8, the code is right and this list says how. With `day_shape` off every rule below except availability, the commute and travel buffers is absent, and the plan is block for block the plan of P3.

| Planned (§8) | Built |
|---|---|
| Availability windows per day profile (§8.1) | Migration 007: `day_profiles`, `availability_windows`, `weekday_profiles`, `day_overrides`, `day_state`, `profile`, `transition_costs`. The settings' hours became the `usual` day type, so an existing database plans the same blocks with the same ids. Day types inherit areas from one other; an office day has a commute (busy time). Windows are local minutes of a date, up to 48:00, read on the local clock (both clock-change days tested) |
| Day chosen by weekday, overridden per date | `PUT /api/weekdays`, `PUT /api/day/:day/profile`. **Rule (found after the plan):** every write that changes the hours of a day (a date's day type, the weekday map, a day type's windows or commute, the hours of the settings; an extra window of one date is the exception, §7a) replans with the positions from the start of the first day it changed on released (pins and a block in progress stay; earlier days keep theirs; `scheduler.js changeDays`), so a day taken off and given back gets its work back whichever way it was done. Releasing only the changed day would not: the work that left it sits on later days. A write that changes no day from today on (the type a day already has, a past day) releases nothing |
| The waking day (§8.2) | As written: `POST /api/day/start`, "I'm awake" through `/api/say`, `rebuildDay` with day shape on; with it off the start is only recorded. The day runs from `day.rollover_minute` (04:00) to the next |
| Sleep window | `sleep.bedtime_minute` (23:30) for `sleep.minutes` (480), hard busy time with day shape on; never relaxed; reason `sleep` |
| Sessions and recovery (§8.3 steps 1–4) | **The gap rule in place of the sweep.** No separate session-building loop: the greedy placement of P3 stays, and each placement asks for the largest need before it (break, transition, travel). A session is a run of blocks with gaps under 15 minutes; see "Settled for sessions" |
| Transitions (§8.3 step 5) | `transition_costs` with seeded pairs and the profile's same-kind and default minutes; unknown kind of activity in one area costs 0. Rows of kind `transition` in the plan's shape |
| One gap, the maximum (§8.3 step 6) | As written, and also for travel of tasks and events |
| Travel buffers | `travel_before_minutes`, `travel_after_minutes` on events (imported ones too, kept through syncs) and tasks; busy time; rows of kind `travel` |
| Small-task pass, grouping | As "Settled for transitions…": grouping only in pass 2 and never past something urgent |
| Relaxation ladder (§8.4), five rungs | **Three attempts:** every rule; breaks at their minimum; breaks at their minimum and no transitions. Only for hard deadlines, and only the gaps around them. Recorded in `schedule.relaxed`; a remaining miss names `breaks` |
| Utilisation target (§8.5) | Per day, on the time still ahead; personal tasks of pass 2 only; a soft deadline is met past the target and listed (`relaxed` rule `utilisation`); reason `kept_free`. **Known limit:** measured on the time still ahead (no time log until P6) |
| Goal floor (§8.5, last paragraph) | Not built; moved to P8, where goals exist |
| `add_window` option (§7a) | Built in P5: the day nearest the deadline on which extra time can follow a window of the task's area (ending by the deadline, at most 180 minutes, no event, busy time or pin in it, and none of the other area's fixed hours: **rule (P5 review)** personal time is never offered inside work hours nor work inside personal hours, and `POST /api/day/:day/windows` refuses the same; 9 of 57 plain and 5 of 24 rules-corpus options broke it before), sized by planning with it: the shortfall up to the grid first, then, while the task is still short, the minutes it still lacks added (with rules a longer day needs its breaks too), then the day before; at most three plans per issue, offered only when the deadline is then met and nobody is worse off, listed after the others; taken as a window of that date (`day_windows`, migration 8). **Rule (P5 review):** each try is the computation taking it makes (`plan.js` `trial.withWindow`: the plan just made as the stored plan with its breaks, the window added, `planSchedule` with nothing released and no options), and `POST /api/day/:day/windows` replans with nothing released (`changeDays` `release: false`); before, the server released the day and 13 of 57 plain and 2 of 24 rules-corpus options left the task short or another worse off once taken. Taking the window away plans from the plan remembered when it was added (`remember` / `restore`, kv), so the plan before comes back (checked over the corpus, both modes: exactly the plan before, every case); releasing the day instead was worse for some task in some cases, and keeping every position in others. Measured: offered in 41 of 47 plain-corpus issues and 10 of 11 rules-corpus issues where some single window within the limits clears it (it was 32 of 47 and 8 of 11 when sized by the shortfall alone) |
| Plan summary | The stored plan carries `shape` (recovery, transition and travel rows) and `relaxed`; a plan stored before P4 reads both empty |
| Operating profile | `GET`/`PUT /api/profile`, keys and ranges in `API.md` §4a.6 and `OPERATING_PROFILE.md`. A change that shapes the plan replans from scratch (pins and a block in progress stay) |
| Turning it on | Off on a database from before P4, with a single offer; on for a new database |
| Performance | The budgets of P3 hold with day shape on (`plan-performance.test.js`, 200 ms; a whole replan in 300 ms). Under coverage instrumentation the planning budget is five times larger, because instrumentation alone made the cases take up to 2.5 times as long |

Known limits: a break is shown only after a session of at least the minimum length; the target cannot know what was really worked earlier in the day; a kind of activity guessed by the assistant is stored like one the owner chose.

**Room in the budget (P5 Task 1).** The heaviest case (half the deadlines hard, every rule on) took 175–185 ms of CPU at 30 days, at the budget once the unit suite ran beside it. A profile showed 70% of the time in option trials (each a whole settle with the ladder) and a third of all time in `pieceIn`, where a task with no room left walks every free interval to the horizon; most of those intervals are the breaks between sessions, which end before the task could start. Nothing about placement changed; five things are no longer done twice:

- `pieceIn` rules out an interval before asking anything of its neighbours when the minimum block cannot fit after the earliest start it could take (the break after a long session, or the streak gap, already ends past the interval).
- The pass order is sorted once per list of tasks and plan, not once per run.
- The free lists a run starts from are made once per plan and start, and copied.
- An issue's reasons read events, busy time and blocks merged once per plan, not once per issue.
- Two options asking for the same change (the same task deferred to the same moment by two issues) are planned once.

`planSchedule({ options: false })` plans without trying any option (every issue lists none; everything else is identical): for a plan that is only compared, never stored (P5's "could I take this off?").

The fingerprints of every plan of the property corpus (all variations and day starts, in UTC, `America/New_York` and `Asia/Kolkata`; `server/test/unit/fixtures/plan-fingerprints.json`) are those recorded from the planner before the change. CPU medians on the development machine, `TZ=UTC`, without coverage (before → after):

| Case (200 tasks, 120 events) | 30 days: plan / replan | 60 days: plan / replan |
|---|---|---|
| Plain | 10 / 10 → 5 / 4 | 14 / 14 → 8 / 8 |
| Plain, forty extra obligations | 19 / 19 → 11 / 9 | 26 / 26 → 14 / 13 |
| Rules | 15 / 16 → 6 / 6 | 34 / 47 → 16 / 22 |
| Rules, forty extra obligations | 77 / 84 → 38 / 38 | 177 / 193 → 79 / 86 |
| Half the deadlines hard, rules | 176 / 183 → 92 / 95 | 257 / 301 → 142 / 162 |
| The same, forty extra obligations | 133 / 142 → 67 / 71 | 232 / 256 → 113 / 124 |
| One more plan without options, two hours taken (rules / half hard) | 15 / 136 → 6 / 26 | 45 / 302 → 17 / 45 |

At 60 days every case is now inside the 200 ms budget; the heaviest replan (162 ms) is the bound. What remains is the release loop of a run with many kept positions (each released block plans the carried blocks again from the start), which only a restructuring of `run` would remove.

## 9. Step 7 (P5): latest feasible start, freedom, what-if

**Score for pass 2: not built** (P5 Decision 2). A weighted score of priority, deadline, goal, milestone, continuity, age and interest would be seven numbers nobody tunes, would move blocks on every database on the day of the upgrade, and no measurement of §10 asks for it. Pass 2 keeps its order (`taskOrder`: in progress, ASAP, deadline, priority, age). What the score was for is served otherwise: continuity by P4's grouping and the next action's tie-break below; goals and milestones arrive with P8, interest with P6. No percentage or score is ever shown; explanations name facts.

**The next action** (built in P5 as `next-action.js`, pure): one fixed rule read top to bottom, no weights. A task *can be done now* when now is in its workable time (a personal task never inside fixed work hours; a date that has passed does not stop it), it has work left, and its minimum block ends before the end of its stretch and the next boundary the owner cannot move (an event or its leaving time, a pin, fixed work hours, bedtime). Another obligation's recommended start is not such a boundary, and its date is not either, so the answer does not change as the clock merely nears one; an obligation short of its date (`at_risk`, `behind`) is worth any minute there is. Its `until` is the first of those, its date and the next recommended start of another obligation the plan meets (a soft one's never ends work on a hard one).

| # | When | Recommendation | Reason terms |
|---|---|---|---|
| 1 | A timed event covers now | `event`, until its end | `event_now` |
| 2 | On the way (busy travel or commute, or a travel row of the plan), or an event's or a pin's leaving time within 15 minutes | `prepare`, until that start | `leave_by` |
| 3 | A break of the plan covers now (the night: `sleep`) | `rest`, until it ends | `break_due` / `sleep` |
| 4 | An obligation that can be done now is `at_risk`, `behind` or `due_to_start`: hard before soft; behind, then at risk, each by date; then due to start by the earliest latest start. Before a block of the plan running now for something owed (a date, ASAP, owed to someone) only a hard date the plan cannot meet comes first; before a block of a hard date nothing does (the plan is not interrupted for another date); before a block of something chosen, anything due does (R-11-06) | `task` | `at_risk` or `past_recommended_start`, then `deadline` |
| 5 | A planned block covers now and its task has work left and can be worked on here (however little of the block is left, even below its minimum block, and even when its date has passed) | `task`, until the end of its session or the next boundary; said "keep going on …" once the block has begun | `planned_now`, then the first of `deadline`, `in_progress`, `asap`, `continues_project` |
| 6 | Fixed work hours, nothing planned now | the work task that can be done now with the earliest planned start; none: `idle` until the window ends, the next boundary or the next block of the plan, whichever is first (a block is named) | `planned_next` + `fits_before`; or `work_hours` (+ `planned_next`) |
| 7 | Own time, nothing planned now | `free`, until free time ends; when something is due that cannot start before the next boundary, `idle` (until that boundary or the next block of the plan) | `time_is_yours` (+ `nothing_fits`); `nothing_fits` |

**Stable while nothing happens.** Read every five minutes with nothing changed, the recommendation changes only when something the owner can see happens (a block, event, window or break begins or ends, a quarter hour before leaving, a date or an earliest start passes, an obligation changes state), and never goes A → B → A within an hour otherwise (property `the recommendation never flips back and forth`).

Ties among tasks: the project of the block covering now or ended in the last 15 minutes, the earlier planned start, `taskOrder`, id. At most two alternatives, never the primary, each a task that can be done now (in work hours only work tasks): the rest of rung 4, then the task of rung 5, then by the ties. So time the plan left open is offered as the owner's, with tasks only as alternatives: protected time is not consumed merely because tasks exist (spec §21).

**The answer follows the plan.** Where the walk and the plan disagree, the plan wins: an obligation the plan meets is never `at_risk` or `behind` (when the walk gave its time to another of the same date, its planned start is its latest and recommended start, `follows_plan`), one it misses always is; and only the recommended starts of obligations the plan meets are boundaries (a start the plan does not keep ends nothing; the obligation is in the caution).

**Latest feasible start (LFS)** for each obligation (an open task with a date, hard or soft, inside the horizon; a timed event is a commitment with a start and the travel before it, not an LFS). Built in P5 as `obligations.js` (`walksOf`, `obligationsOf`), pure, from the planner's input and the stored plan:

1. **Workable time** of the task: its area list (its area's windows and discretionary windows), less timed events, busy time (sleep, commute, travel buffers) and the pinned blocks of other tasks with their way there and back, from the later of now and its earliest start; each stretch starts on the 15-minute grid (a stretch beginning now, while a block of the task is in progress, goes on from now).
2. **The walk goes the other way from the one this section first gave.** Hard obligations first, then soft ones; in each group the one that may start latest first, then the **latest deadline first** (ties: the planner's `hardOrder` reversed). Walking backwards, the time that is taken from an obligation is what obligations due *later* need before its deadline; work due earlier lies earlier and takes nothing from it. The one that may only start late goes first because, taking time back from its deadline, it leaves time that only others can use to them (in reverse time this is the earliest-due-date rule). Minutes taken by one are cut for every later one, both areas (one person, one timeline): so a soft date never takes time from a hard one.
3. **Repair for shared time.** When that order leaves an obligation short that could be met (time both areas may use, taken by one that had other time), the one left short is walked first in its group (`promoted`), as long as that leaves fewer hard minutes short (then fewer soft ones) in all. The property suite checks that the order is this one exactly.
4. Each obligation walks back from its deadline and takes minutes, as late as possible, until what is left (`leftOf` less a block in progress since `countedFrom`) is covered. **The instant reached is the LFS**; if the workable time back to the later of now and the earliest start does not hold it, the LFS is `null`, the obligation is `behind`, and `short_minutes` says by how much. A task's way there and back is needed once in every stretch it uses. With rules, no more than `focus.max` minutes are taken in one run without `recovery.min` left free before it (a quarter hour of gap ends a run, as for the planner). Each piece is at least the task's minimum block (or all that is left when that is less), and no piece leaves a remainder below it (a block in progress goes on from now, however short). No transitions, no target. The walk is a first guess, not the answer:
5. **Checked with the planner.** The walk's start is then tested with the planner itself: run from that moment with the task alone (its blocks from then on kept, the other tasks' blocks still counting for the breaks, no options), does it make the date? If not, the start moves earlier (halving over the grid points of the workable time) to the latest one from which it does; if none does, the plan's own start when the plan meets the date, else `behind`. So a latest start said is one the planner makes the date from, alone (checked over the corpus: "started at its latest start, an obligation alone still makes its date", zero failures in both modes). Each check is a one-task plan, well under a millisecond; a reading makes at most `checks` of them (most urgent dates first; Today 40, the list 400), and a row past the budget keeps the walk's guess and carries `estimated: true`.
6. **`recommended_start`**: the same walk through what the rest of the plan leaves (other tasks' blocks with their way there and back are busy) with need = left + margin, where margin = left × `obligation.margin_percent` (default 25), at least 15 minutes, up to the grid. The margin is thus counted in time the task could really be worked on (never in the night). Never after the LFS; when the margin does not fit, the first moment the task can be worked on ("now"). It is checked like the LFS with the rest of the plan held where it is (earlier until it holds; when nothing holds, the rest would have to move, which a replan does: the first workable moment, `estimated`). Then the first rows a reading shows are **confirmed by the whole planner**, the rest of the plan followed until then (every other task's blocks up to that moment reported done) and planned again from it: Today confirms the first row it shows, the list the first ones within 8 whole plans (each a few milliseconds on 200 tasks). A row it cannot confirm is `estimated: true` and is said with "about". Checked over the corpus: "started at its recommended start, with the rest of the plan followed, a protected obligation still makes its date", for every row not `estimated`, zero failures in both modes. Measured on 200 tasks over 30 days: Today about 21 ms, the whole list about 44 ms (CPU, median). From P11 a task's margin may be larger than the stated one: the larger of `obligation.margin_percent` and a margin learned for its project or kind of activity (`marginFor`, §9e); never smaller, and the latest start never reads it.
7. **State**: `protected` (the plan meets it), `due_to_start` (protected, the recommended start has passed and no block of it is running), `at_risk` (the plan holds any issue for it — `hard_deadline_miss`, `window_too_small`, `no_room_in_horizon`, `locked_conflict` — or does not place every minute left before its date; a task the plan does not know yet is judged by the walk alone, and the answer is `estimated`), `behind` (no LFS), `later` (due after the horizon: not judged, like the planner).

**Not stored.** The values are worked out when read, from `planInput` and `readPlan`, so they change as time passes with no client (R-11-11) and an upgraded database plans nothing new. `storePlan` writes nothing when the plan says the same; a stored LFS would either be compared (a new plan row on every database after the upgrade) or go stale as `done_minutes` and the clock move. Cost: obligations × stretches per walk, two walks, plus a walk per repair, plus the planner checks of steps 5 and 6 within their budgets.

Known limit: `tasks.duration_minutes` is `NOT NULL DEFAULT 30`, so "an obligation without an estimate" cannot be told from a 30-minute task and is not an unknown.

**Freedom** (built in P5 as `freedom.js`, pure; read from the planner's input, the stored plan and the obligations above):

- **The moment** (`contextAt`), first that applies: `event` (a timed event covers it), `travel` (busy travel or commute, or a travel row of the plan's shape), `sleep` (the night, day shape on), `work_hours` (a window of area work that is not discretionary), else `own_time`. A discretionary window inside work hours is own time.
- **Boundaries** (`boundaries`): the coming moments that are not the owner's to move, in time order (ties: event, pin, obligation, work hours, sleep): an event's start less its way there (`leave`), a pinned block's start less its task's way there, each obligation's recommended start (firm when hard; a soft date ends free time too, said more softly), the start of each planned block of a task with a date, hard or soft (`planned`: where the plan has chosen to work on it, which may be well before its recommended start), the start of each fixed work window, each bedtime. A planned block of an undated task that is not pinned ends nothing: it can move, and is counted as flexible time.
- **Free** means the moment is own time, no block of the plan with work left is running now (whatever it is for, pinned or not: `because` is then `block`, until its session ends), and nothing owed that could be worked on now is `due_to_start`, `at_risk` or `behind`. The rule is checked by an oracle over the corpus: an owner who does nothing until `free_until` and then follows the plan (replanned at that moment) loses no hard date the plan met and a replan right now would still meet. Then `free_until` is the first boundary and `because` names it; otherwise `because` names what holds the moment (the event and its end, the way there, the night, the end of the work window, or the obligation with the earliest latest start).
- **Caution**: hard obligations the plan cannot meet, most urgent first, at most three, whatever `free` says. One that cannot be worked on now (a work task on a personal evening) does not make the evening unfree, but is said with it: never a bare "free".
- **Open time today**: from now to the end of the owner's day (tonight's bedtime with day shape on, else the rollover), the minutes of personal and discretionary windows outside fixed work hours with no event, busy time, block or shape row in them. **Flexible time today**: the minutes of blocks there whose task is not owed (`obligations.js` `classOf`) and not pinned. Fixed work hours count for neither, with or without work in them (S-22).
- `status` is `confirmed` when nothing is unknown, else `estimated` with the unknowns (P5 Task 7: captures not processed, an inbox item still open, a calendar whose last sync failed, a plan that could not be made). This is how "do not give false reassurance" is implemented.

**Tonight** (`today.js` `tonightOf`; P5 review): the evening of the owner's day by the rollover, so at 01:00 before a 04:00 rollover it is the day before's (and usually over). It starts at the latest of now and the end of the day's last fixed work window, or at 17:00 of the day when it has no fixed work (a day off is not "tonight" from the morning on), so it never spans work; it ends at bedtime with day shape on (the first night that starts in the day or after it and has not ended by the evening's start: a late sleeper's bedtime after the rollover ends the evening, and last night's, which then starts inside the day, is passed over), else at the end of the day's last window.

**Could I take this time off?** (built in P5 as `today.js` `checkSpan`, pure; `GET /api/freedom/check`). The question "give me another hour", "can I take tonight off", "do I have two hours?" is answered by planning twice in memory, with no option tried: the plan the next replan would make (the stored blocks as `previous`, positions kept as in any replan), and the same plan with the span taken as a hard event. Both are compared, not the stored plan and the second: a plan made earlier may have drifted since (a block has ended, a kept position is no longer offered), and that drift is not the span's doing; when the stored plan is fresh, the first is the stored plan.

- **Shortfalls** are counted as the planner counts them: what is left less the task's blocks before the date since work was last reported (`countedFrom`), so time off that stops a block in progress loses what the plan had counted as done.
- **Verdict**: `no` when a hard date inside the horizon is shorter with the span taken (also one already short that becomes shorter); `yes_but` when only a soft date is, or minutes planned without the span are planned nowhere with it (`unplanned_minutes`); `yes` otherwise. A hard date short before and no shorter after is not a `no`; it is in `caution`, as everywhere.
- **`moved`**: the tasks whose blocks in the span are not where they were, largest first, each with where it goes next and whether that is a later day; pins in the span stay and are named (`pinned_inside`): the time is not free while they stand.
- **`largest`**, only with `no`: the planner is not monotone (a shorter stretch can be a `no` where a longer one is not: a greedy plan places work differently), so halving alone does not find the largest. The search goes downward from the span asked, a quarter hour at a time, at most two tries (`LARGEST_DOWN`): the first that is not a `no` is the largest, `exact: true`, every longer one up to the span asked having been tried. Past those, halving on the grid between nothing and the last length tried (a `no`) finds one that is not a `no` while fifteen minutes more is, `exact: false`. Checked over the corpus: "a largest stretch said to be exact is the largest" (1 of 1012 shaped checks said a largest that was not, before; 0 after). At most two plus ⌈log₂(steps − 2)⌉ more plans: eight for twelve hours, seven for a five-hour evening (the halving alone was six and five).
- **Tonight** runs from the later of now and the end of today's last fixed work window to the end of the owner's day (bedtime with day shape on, else the end of today's last window).
- Nothing is written: no plan row, no revision, no event. Taking the time off is the owner's act (an event, a pin), and the replan it causes is the plan the check showed.
- **Taking it** (P6, `POST /api/freedom/take`, `src/time-off.js`): the same check at the same moment, then one act: an ordinary event "Time off" over the span (listed, editable and deletable like any event Flow owns), and a replan with reason `time.off`. The reply is the check's own figures. A `yes` or `yes_but` is taken (the soft date that slips, or the minutes no longer planned, are said); a `no` is refused and nothing is written, unless asked with `force` ("anyway"): then the plan's issues report the hard date as short, as for any overload. The same span taken again answers that it is already taken. Undo takes the event back and gives the time back to the plan.

**Reset My Day** (P6, built in the planner as `rebuildDay: { from, to, ahead: true }`) is the day start of §8.2 with one flag: every unpinned block of the day is let go, begun **or still ahead**, including the block the plan thinks in progress (the owner who resets is saying the plan is not what is happening), with the day's shape rows and the blocks it kept as ended. `done_minutes` is read as it is (there is no time log to read). Pins and events stay. With rules the utilisation target already counts only discretionary time still ahead today, so what is left of today is planned to its share and no further, and the overflow goes to later days; without rules there is no target and the hours fill as they always do. Later days are held as for a day start. **Letting go never costs a deadline:** the plan is compared, by hard minutes short from the grid after now and then dates missed, with the day start that keeps what was ahead, and with that plus the block in progress kept from the grid after now; the first that meets more is taken (pure greed can give an overdue task the hours another date needed). Nothing to let go: an ordinary replan. Its rules (`RESET_RULES`, test/support/plan-corpus.js): a reset moves no event and no pin; every rule of a plan holds after it (the target among them); what leaves today is planned later or reported; it never plans less of a hard obligation than an ordinary replan at the same moment, beyond what the block in progress let go held; a reset twice is a reset once, or no worse for a deadline; nothing to let go is the ordinary replan; a later day's block moves only where the ordinary replan moves it or a deadline needs its time. It is recorded as one journal entry whose undo gives back the plan before (P6 Task 4: a reset changes no stored input, only blocks). A block placed again takes the row of its task that was let go (its id), so work placed again where it was is no change: a reset that places everything where it was stores no plan and leaves no line, and a second reset at once changes nothing. Over HTTP it is `POST /api/day/reset` (`src/reset.js` `resetMyDay`), with day shape on **and off** (off: no target; the day's unpinned blocks are let go and its work placed again from now in its hours), reason `day.reset`, and its reply says what moved today (largest first, at most five, and where each went), how many minutes left today for later days, what was kept (today's events and pins) and which hard dates the new plan cannot meet. An undo at once gives back the plan of before, ids and times; a later undo gives back what is still valid and says how many things have new times (a block that has begun since stays).

## 9a. What P5 built, against §9

Built by `docs/superpowers/plans/2026-12-11-phase-5.md`. Where the code differs from §9 as first written, the code is right and this list says how. Everything here is read: nothing is stored, nothing is planned for real, the revision does not move.

| Planned (§9) | Built |
|---|---|
| A weighted score for pass 2, weights configurable | **Not built** (P5 Decision 2; `ARCHITECTURE.md` §12). Pass 2 keeps its order; explanations name the terms that decided (`GET /api/explain`), so the plan is explainable but not configurable (R-09-09 stays Partial) |
| LFS walking back "skipping the time owed to obligations with earlier deadlines" | The walk goes the **latest deadline first** (time taken from an obligation is what those due later need before its deadline), hard before soft, with a repair for time both areas may use (`obligations.js` `walksOf`) |
| One walk | **Two walks**: one for the latest start (what is left), one for the recommended start (left plus the margin, `obligation.margin_percent`, at least 15 minutes, in workable time) |
| Rules in the walk | Breaks at their shortest (`recovery.min` after `focus.max`), the most the planner's last rung may do, so the walk is never stricter than the plan; no transitions, no minimum block, no target |
| LFS "computed with every plan and stored in `plans.summary`" | **Computed on read** from `planInput` and `readPlan` (`today.js`); it changes as time passes with no client, and an upgraded database plans nothing new. P7's coach will call the same pure function from the tick |
| The answer and the plan | The plan wins where they disagree: an obligation the plan meets is never `at_risk` or `behind`; every "N minutes short" for a task with a deadline issue is that issue's `shortfall_minutes` |
| Freedom | As §9 (`freedom.js`): context, boundaries (a soft date ends free time too, said more softly), free, caution, open and flexible time; `status` `estimated` with named unknowns |
| What-if: `POST /api/schedule/what-if { busy, remove_task_ids }` | **One check**, `GET /api/freedom/check` (`today.js` `checkSpan`): one more plan **without options** (`planSchedule({ options: false })`) with the span taken as a hard event, compared with the plan the next replan would make; `largest` searched downward, then by halving on the grid (`exact` says which). Nothing is written |
| The next action | One fixed rule read top to bottom (the table above), `next-action.js`; at most two alternatives; asked twice, the same answer |
| `add_window` option (moved from P3/P4) | Sized by planning with it (at most three plans per issue), offered only when the deadline is then met and nobody is worse off; a window of that date only (`day_windows`, migration 8). See §8a |
| Explanations | `GET /api/explain` for the recommendation (its reason terms and its obligation row) and for a block (up to two of `pinned`, `in_progress`, `deadline_first`, `relaxed`, `earliest_start`, `kept`, `order`, `tentative`). `type=issue` is **not built**: an issue already carries its `because` and options |

**The eleven objectives of spec §9, each with what serves it** (R-09-08; no weighted score):

| # | Objective | Mechanism |
|---|---|---|
| 1 | Fulfilment of obligations | Pass 1 places hard deadlines first (`hardOrder`); issues with options when a date cannot be met (§5); the obligations list with latest and recommended starts (§9) |
| 2 | Deadline risk reduction | Recommended start with a margin; `due_to_start`, `at_risk`, `behind` lead the next action (rung 4); the relaxation ladder only for hard dates (§8.4); `add_window` |
| 3 | Long-term goal progress | Not yet: goals exist from P8 (the weekly floor moved there) |
| 4 | Sustained focus | Sessions of `focus.preferred_minutes` built by the gap rule (§8.3); the next action stays with the block planned now until its session ends |
| 5 | Reduced context switching | Transition costs by kind of activity (§8.3); grouping in pass 2; the next action's tie-break prefers the project just worked on |
| 6 | Project completion | Pass order: in progress first; `continues_project` reason. Project status and limits arrive with P8 |
| 7 | Realistic workload | Utilisation target (§8.5); overload detection on Today (work left against time available, per area); infeasibility reported, never hidden |
| 8 | Current interest | Not yet: stated interest is an act and arrives with sessions (P6) |
| 9 | Recovery | Breaks after sessions, the night as busy time (§8.3, §8.2); `rest` is a recommendation (rung 3) |
| 10 | Discretionary freedom | Freedom and open time (§9): own time nothing needs is offered as the owner's, with tasks only as alternatives; fixed work hours are never free (S-22) |
| 11 | Schedule stability | Keep-if-valid positions, the freeze window, pins (§6); a check never writes; "may still move" marks only what is past `firm_until` |

**Measured** (CPU medians on the development machine, `TZ=UTC`, no coverage; `test/perf/plan-performance.test.js`, run one file at a time after the unit files: beside the property files the same cases took up to three times as long and the 250 ms case failed now and then): a check on the day-shape corpus 10.8 ms (budget 50 ms, test `a check on the day-shape corpus stays within 50 ms`); a `no` with its largest stretch 144 ms (budget 250 ms; 180 ms with the downward search of P5's review, run alone after the unit files); one more plan without options from a stored plan 5.4 ms, on the half-hard corpus 25 ms; `GET /api/today` for 200 tasks over 30 days within 30 ms, `GET /api/obligations` within 150 ms (`test/perf/today-performance.test.js`); after `add_window` was sized by planning, the heaviest case (half the deadlines hard, rules, 30 days) 89 ms and an overloaded plan with rules and the ladder 65 ms (both were 92 and 67 before).

## 9b. What P6 built: focus sessions in the plan

Built by `docs/superpowers/plans/2026-12-11-phase-6.md` (6b and its addendum). A session is the owner saying what they are working on now; the planner's part is small and the rest is the service (`src/focus-sessions.js`).

| Planned | Built |
|---|---|
| An active session as a hard input | `planInput` (`src/scheduler.js`) reads `sessionsForPlan`: the open session of an open task while it holds its time (`running`, or a pause not yet released) becomes `input.session = { task_id, from, until }`. The planner places one block of that task from `from` (or the unpinned block in progress) to `until`, plans nothing else inside it (the session is its own unpinned block: the task's own pins in that time stay exactly as stored and the block is that time less them, never two blocks at once; a pin is never rewritten, nor cut by Stop or by the undo of an extension; a pin of the task after the session may end sooner once its minutes leave less to do, as any block takes at most what its task has left, and the undo of the start gives it back as set), and moves nothing in the next two hours that it does not overlap. An event that starts inside is not moved; the session still reaches `until`. Its break comes after it, by its real length |
| Cut the session to the task's estimate | **Not cut.** The session holds to `until` even when the task's estimate ran out an hour ago (`plan-focus.test.js`, `the estimate ran out an hour ago and the block is still there, and no other block of the task`): the owner is working on it, which is better evidence than the estimate, and cutting it would free time the owner is not free in. Freedom follows: `free` is never said while a session holds its time |
| Counting the work | Once, through `done_minutes` and `done_at`: each step that ends running time adds the whole minutes run since the last settlement and moves `done_at` to it (`src/focus.js`); a manual report during a session moves `done_at` too, so the next settlement counts from there and nothing is counted twice; nothing is counted past `until`. The planner reads `done_minutes` as before, and a block in progress counts from `done_at` |
| The extension as a what-if | **Two plans**, compared: the plan the next replan makes with the session as it is, and the same with `until` later (`checkExtension`, `src/today.js`). `no` when the later `until` runs into a stop (an event less its way there, another task's pin, bedtime, fixed work hours for a personal task; one rule, `firstStop`, for start, resume, extend and going on: what begins inside the span, or is already under way at its start, except that a start or resume does not stop at what covers now, which the owner works through and `overlaps` names) or makes another task's hard date late that the first plan met; the session's own date is never called late by its own extension. `largest` is the longest shorter extension, a quarter hour at a time, that is not a no (up to the stop when there is one) |
| Going on by itself | At `until` the clock (`advanceSessions`, every tick and before every focus call) lets a running session go on by `step_minutes` when the extension's check is `yes`, with the session's own date counted too (`own`: going on by itself must not make its own task late), and the switch is on (`focus.auto_continue`, class `session.continue`). The check is made with the task as going on would leave it (the minutes run so far on it, as of now): judged with them unsettled, the plan without the extra time still owed them while the plan with it counted the block as worked, and almost nothing went on (`focus-sessions.test.js`, `started on the planned block with nothing in the way, it goes on by itself at until`). **Two limits:** it is reached within two minutes of `until` (a server that was down does not go on for time that has passed), and it never passes the longest focus length (`focus.max_minutes`). Otherwise it ends at `until` (`lapsed`), counted to `until` |
| Resting | Stop for now, an interruption (by the owner, or a pause the clock released) and a switch set `rest_until` (the end of the time the session held). Until then the task's blocks start no earlier (`rested`, read as an earliest start; a block of it that starts at now is not taken for work under way), so a stopped task is not offered again at once, except that a task with a hard date rests only until the latest quarter hour that still meets it (or not at all) when resting the whole time would make it short (`focus-sessions.js` fairRest, a few plans in memory); another session on it, or resuming the interrupted one, lifts the rest. (An interrupted session is still open; the rest first matched it against itself and never applied: `focus-sessions.test.js`, `an interrupted, stopped, switched or released task rests`) |
| Release of a pause | A pause holds the time for 15 minutes; then the clock turns it into an interruption that began at the pause and gives the time back. Resume holds the rest again after the restart buffer (`focus.restart_minutes`) |
| Reset My Day during a session | A reset keeps the session and its block to `until`, and plans nothing else inside it; a paused session stays held; a task resting after Stop for now is not planned before `rest_until` (`reset.test.js`). A record of the block a stopped session ran is **not** kept in `schedule_blocks`: Stop reuses its block's id for the task's next placement; the session row keeps the times |

**Measured (9b):** no separate performance test for sessions. `test/perf/plan-performance.test.js` (`the same plans with sessions and breaks stay within the budget`) covers sessions of the plan's shape, not focus sessions; an extension check costs two plans, as a span check does (§9a).

## 9c. What P7 (7a) reads from the plan: nudges

Built by `docs/superpowers/plans/2026-12-12-phase-7.md` (Tasks 1–11). A nudge changes nothing in the plan: the planner has no input from nudges, and a pass of the tick writes only `nudges`, `nudge_deliveries` and `kv` (`API.md` §4e.4). What it reads, in `wantedNudges` (`server/src/nudges.js`, pure: no clock, no database):

| Nudge | Read from |
|---|---|
| `leave` | `boundaries` (`src/freedom.js`): an event less its way there (never a "Time off" event; all-day events are not in the input), or a pinned block. Due `lead` before the time to leave; expires when it starts |
| `up_next` | `plan.blocks`: an unpinned block starting ahead, or at most 15 minutes ago; not the continuation of a block of the same task, not a resting task's, not inside the time a session holds. Due `lead` before it |
| `start` | `GET /api/obligations` (§9a): `recommended_start` of an obligation that is `due_to_start` or `protected` with work left, when no block of its own already covers that moment. Expires at the latest start |
| `last_call` | The obligation's `latest_start` of a hard date, said 15 minutes before it. At full strength (level 3) only when, within 30 minutes of it, `confirmLatest` (`src/obligations.js`) confirms with two plans that starting at the latest start meets the date and a quarter hour later does not; otherwise level 1 with `estimated: true` |
| `at_risk` | A hard date whose obligation is `at_risk` or `behind`, with the plan's issue (`hard_deadline_miss` or `window_too_small`) for the number of options; not while the plan is stale (`unknowns` `plan_stale`) |

Nothing is said about a task that is closed, whose date has passed, or whose session holds its time. Whether a nudge is said now (night, session, time off, quiet; a task that cannot be worked on now, Today's rule of §9a) and the budget are decided after, by `passes` and `decide`, from the same facts.

**Measured:** `server/test/perf/nudge-performance.test.js` (`a tick with nothing due costs under 1 ms; a full pass on 200 tasks is within 15 ms of reading Today`); `no write route runs a pass: only the tick calls it`. An upgraded database plans the same blocks (`nudges-compat.test.js`).

**Changed in 8a (E1, Decision 4): a last call that knows its moment.** In 7b a last call was at full strength only when `confirmLatest` confirmed, with two plans, that starting at the quick latest start met the date and a quarter hour later did not; otherwise it was said with "about". Counting why (`confirmLatestWhy`, `server/src/obligations.js`, commit `ae320f0`) found two causes, not one: the planner still met the date one grid step later (the quick latest start was early: `later_also_meets`), and no start up to three steps back met it while the stored plan did (the moment was now or already past: `none_back`). The budget of eight plans per pass ran out in none of the walk's calls, so it is unchanged. As built (`93b4e2b`): when the planner also meets the date a step later, a forward search (halving, at most 63 steps, never past the date less the work left) finds the last start that still meets it, and that one is confirmed; the call moves to its own time under the same key. When nothing back meets it but the stored plan does, the answer is "now": the call is due at once and says "Starting now keeps …". N18 judges every call that is not "now": not startable before L meets, L + 15 minutes does not, due no later than L − 15 minutes. Two fixed dates near at once share the budget: the sooner is confirmed and the other is said with "about" when the plans run out (the plan's test asked for both confirmed; it is kept as what the code does at the limit).

Last calls said in the nudge walk (`server/test/unit/nudge-properties.test.js`), by cause, UTC (America/New_York in brackets where it differs), before → after:

| Cause | Day shape off | Day shape on |
|---|---|---|
| Last calls said | 69 → 65 | 50 → 45 |
| Confirmed | 37 (36) → 36 | 32 (31) → 32 |
| `later_also_meets` | 21 (21) → 12 | 12 (13) → 4 |
| `none_back` | 11 (11) → 0 (15 said as now) | 6 (5) → 0 (6 said as now) |
| `out_of_plans` | 0 → 2 | 0 → 3 |
| **Said with "about"** | **32 (46%) → 14 (22%)**; Asia/Kolkata after 14/65 (22%) | **18 (36%) → 7 (16%)**; Asia/Kolkata after 7/43 (16%) |

The target, at most one in five said with "about", is **met with day shape on (16%) and not met with it off (22%)**. What remains is `later_also_meets`: the true last moment is more than 63 search steps away (overnight) or past the date bound, so the call is still said with "about". The noise figure is unchanged (median 3, worst 16; at level 3 median 0, worst 9). A pass at which a last call is confirmed costs 2.6–2.9 ms more than before (about eight or nine what-if plans of 0.33–0.37 ms each).

**Changed after 8a's review (M4): "now" said as firm only when it is.** The "now" answer's what-ifs keep the other tasks' blocks where they are, so "Any later and it does not fit" overclaimed when moving the rest would have let a later start fit. When the answer is "now", `confirmLatestWhy` asks one plan more: from the first grid step after now, with the other tasks' blocks let go but for pins and what has begun. Only when that also misses the date is the answer `firm` (level 3, "Starting now keeps a fixed date. Any later and it does not fit."); otherwise, or when the reading's budget has no plan left for it, the moment is kept and said at level 2 as the surest one ("Best started now: Start now to be sure of a fixed date."), the reason's `latest_start` term carrying `now: true, firm: false`. The extra plan comes from the same budget of eight: `out_of_plans` stayed at 2 (off) and 3 (on). N18 gained the clause: a now at level 3 does not meet its date from that step with the rest let go; N9 and N21 count a now that is not firm as level 2. In the walk, UTC (America/New_York, Asia/Kolkata): of the "now" calls, firm 6 (6, 6) and not firm 9 (11, 9) with day shape off, firm 3 (2, 3) and not firm 3 (3, 2) on. Last calls at level 3 against level 2: day shape off 51/14 (78%) → 42/23 (65%) (New York 41/24, 63%; Kolkata 42/23, 65%); on 38/7 (84%) → 35/10 (78%) (New York 33/12, 73%; Kolkata 34/9, 79%). The noise figure is unchanged: per day with a sound, median 3, worst 16; level 2 median 1, worst 16; level 3 median 0, worst 9; the phone's predicted alarms median 4, worst 22 (Kolkata 20 at level 2).

## 9d. What P10 reads: energy changes the recommendation, never the plan

The planner is not changed by P10: no file of it is edited, no input is added to `planInput`, no fingerprint is regenerated, and no write of upkeep or energy (or its undo) stores a plan. Upkeep is beside the plan (a reading on Today, `API.md` §4j.1) and takes no block: it uses the time the utilisation target (§8.5) keeps free.

**Measured (M3), and what it measured:** the upkeep walk compared the personal time left from the reading's moment to the end of the day (`freedom.open_minutes_today`, personal hours 18:00 to 22:00) with the session's minutes at whatever hour the walk had reached, so a reading late in the evening was short whatever the day held: its 287 of 1600 readings (about 18%; 373 once the review's changes to the walk) are an artefact of the time of day, not a share of days (corrected after the Phase 10 review). Read once at the start of each owner-day of the plan corpus (`upkeep-room.test.js`), 499 of 600 days (83%) had under 25 minutes of open own time: 287 of them even with no task (their hours and events alone), 212 filled by planned tasks. The corpus is built to stress the planner, not to look like an owner's day, so neither number settles it. **Decision 3 (no time reserved for upkeep) stands by default; the owner may overturn it.** Its alternative, lowering each day's target by the budget, is an edit to `plan.js` with a new shape key, and blocks may move when the budget changes; nothing was changed in P10.

The one rule that changes is the next action: `nextAction(input, plan, obligations, freedom, energy)`, `energy = { low, small }` (pure). With `low` false or absent the answer is what it was, for every input (EN1). With `low` true, where a task is light when `energy.js` `lightOf` says so (at most `small_task.minutes`, 30, left, whatever the kind: one rule since the Phase 10 review):

| Rung | With low |
|---|---|
| 1 an event, 2 on the way or leaving, 2½ a focus session, 3 a break or the night | Unchanged |
| 4 something owed that is due, at risk or behind | Unchanged. Its alternatives: the owed ones first as before, then light before other |
| 5 the block planned now | If its task is light, has a date or is owed, or is rest, a meal or time with others (`classOf` `rest`: contexts rest, eating, social; review M5): unchanged; exercise gives way as other work does. Otherwise, if a light task can be done now (the rule's own `doable`, in the same area rule): that task, by the tie order among light ones, reason `[easy_now, fits_before or planned_next]`; the planned block is the first alternative, with the reason it had (`5beede2`: also when its minimum block no longer fits before what comes next) |
| 6 fixed work hours, nothing planned now | Light work tasks first, then the tie order; a light one chosen carries `easy_now` first |
| 7 own time, nothing planned now | Kind and reason unchanged; alternatives light first |

How it meets what exists: day shape, breaks, sessions, the target and the ladder read nothing of energy; freedom, the check and time off are unchanged ("I need a break" is the existing time off with the profile's break length); `nudges.js` reads no energy and a last call still rings on a tired day (EN4); a waiting undated task and a task of a project not active are not in the input, so never offered as easy (EN6). Today and the calendar may differ on a tired day; Today says why ("Taking it easy today", the reason "It is easy, for a tired day").

**Measured (M4):** before the numbers were fixed, over the corpus (seeds 1 to 60, day shape off and on, six moments each; 233 cases with something doable), 170 of 1168 doable tasks were light: 14.6%, inside the plan's 10% to 70%, so Decision 10's numbers stand.

## 9e. What P11 reads: a learned margin moves the recommended start, never a block

Built by `docs/superpowers/plans/2026-12-18-phase-11.md` (Tasks 1–9). **The planner is not changed:** `plan.js`, `plan-shape.js`, `freedom.js`, `nudges.js` and `next-action.js` are not edited, nothing is added to `planInput`, `plan-fingerprints.json` is not regenerated, and no act of this phase or its undo stores a plan (`undo.js` `PLANS_NOTHING`). The one thing that changes is the margin a recommended start is worked out with: `obligations.js` `walksOf` accepts `marginFor(task) → percent` beside `marginPercent`; where it is given a task's margin is `left × marginFor(task) / 100`, with the same floor of 15 minutes and the same rounding to the grid. `today.js` `readFacts` (the only caller in `src/`) passes `learning-store.js` `marginsFor`, which reads `learned` once and answers `percentFor`: the stated margin, or a larger learned one (the project's row with evidence, else the kind's), never a smaller one; switched off, the stated one. With no row above the stated margin every answer is the answer of before (LR1). A larger margin never makes a recommended start later (review H1; `learning-room.test.js` LR2 over 300 seeds, both shapes: at the stated 25 against 50, 100 and 200 for every task, 1,059 rows earlier, 2,817 the same, none later; 143 were later before the fix). What is learned, and when, is `API.md` §4k.1–§4k.2.

| It meets | What happens |
|---|---|
| The plan, stability | Nothing. No block, plan row, issue or option is read from a margin (LR3; simulation S10) |
| Latest start and last calls | Unchanged: the latest start is the walk without a margin. A last call rings when it rang (LR3) |
| The recommended start | Earlier for dated tasks of the group, never later (review H1): the stated margin is walked beside the larger one and the reading keeps the larger one's row only where its start is earlier. Where the larger margin does not fit, its guess is the plan's own first block when the plan meets the date, else the first workable moment; it is used only when that is earlier than the stated margin's start. A row says `margin_learned` (and the next action `learned_margin`) only when the larger margin was used and moved the start earlier (review H2); `margin_percent` and `margin_minutes` say the margin used |
| The next action | A dated task becomes "should have been started" sooner and takes rung 4 sooner; its reason gains `learned_margin`, said last |
| Freedom | "Free until" ends at a protected obligation's recommended start, so it can end sooner. `checkFreedom` and time off judge by a what-if plan and read obligations only for their caution, which a margin does not change |
| The `start` nudge | Said at the earlier time. Its key is `start:<task id>:<deadline_ts>`, independent of the recommended start, so a start that moves earlier moves its row and is not said twice (read in Task 4). Gentle, inside the existing budget |
| Day shape | On or off, the same: a margin is not a shaping key and reads none |
| Waiting | A task that waits gets no "good time to start", as before. Time waiting is never an observation: no session runs |
| Project limits and states | A row is per project id, whatever its state; only tasks the planner is given have obligations. A paused project's dated task keeps its learned margin. A deleted project's row is kept and ignored |
| Upkeep | Chores are not tasks and have no sessions: nothing is learned from them and they have no margin |
| A tired day | Low changes rungs 5 to 7 only. A dated task past its (learned) recommended start is owed and keeps its place (Decision 25). Work done on a tired day is an observation like any other (Decision 9) |
| Reset My Day, undo | Neither reads or writes `learned`. An undo of a task's "done" removes its observation by derivation; nothing changes until the next morning |

**Measured** (server builder's measurements, `learning-room.test.js`, over `plan-corpus.js`, both day shapes; the corpus is built to stress the planner, not to look like the owner's days, so these are for the owner to judge Decision 2 with, not settled numbers):

- **M3:** of 1,039 dated tasks protected at the stated 25%, none (0%) become `due_to_start` at a margin of 50, 100 or 200%. Within one grid step of the corpus's off-grid now it is 3.2%, 3.8% and 4.4%. The margin does not fit at all for 40.9%, 51.4% and 61.8% of them; their recommended start is then the plan's own first block when the plan meets the date, else the first workable moment, and since review H1 never later than the stated margin's start. Far under half: the cap of 200 stays.
- **M4 (Decision 2's alternative):** over 593 cases, scaling the estimates of the project with most open minutes by 1.5 and planning again with the first plan as `previous` moves 34 of 1,005 other tasks' blocks within the owner's day (3.4%, in 14 cases) and 659 of 8,304 within seven days (7.9%, in 121 cases). Nothing in this phase acts on it.
- **M5:** in the learning walk, at 90 readings with a learned margin in force, 5 `start` rows were wanted, and 0 from the same facts with learning switched off: more than twice as many, reported with Decision 2; nothing was changed.
- **M7:** the nudge walks' recorded rule counts and noise are unchanged (nudges UTC 25/25, nudge-service 3/3, nudge-channel 4/4).
- **M6, the budgets** (`test/perf/learning-performance.test.js`, CPU, lowest of nine): `obligationsOf` with `marginFor` 0.99 to 1.003 times without (budget 1.05); the day's working-out over 2,000 finished tasks with 6,000 sessions in 40 projects 6.61 ms (budget 10); a tick on a day already worked out 0.02 ms (0.03); the week's lines over 500 tasks and 40 projects 0.04 ms (0.06); what 20 learned rows add to Today 0.09 ms (0.14; it was 1.90 ms before `2a680e6`).

## 9f. What P12a reads: a way there is busy time, as typed travel is

Built by `docs/superpowers/plans/2026-12-19-phase-12.md` (Tasks 1–11). **The planner is not changed:** `plan.js`, `plan-shape.js`, `freedom.js`, `nudges.js`, `obligations.js` and `next-action.js` are not edited and no fingerprint is regenerated. The one change is which events have busy travel in `planInput` (`scheduler.js`): an event with travel of its own keeps it; an event with none, a place (`places.js` `isPlace`) and a remembered way for that place gets that way, derived at each read and never copied onto the event; two events at one place, the second within 60 minutes of the first's end and both with a remembered (not typed) way, get no way between them. What a place is, what is remembered and the routes are `API.md` §4l.

A way changes only at one of three moments, each one at which the plan is made anyway:

1. The owner writes an event's travel. If that teaches a new place, the other events ahead at that place gain the same way in the same act; the reply says how many.
2. The owner changes or clears a remembered way (`PUT /api/places`, `POST /api/places/clear`): one act, one replan; a change is undoable, a clear is not.
3. A calendar sync brings an event at a known place, or changes an event's location or time: inside the one replan a changed sync already starts. A changed location never clears the travel the owner typed for that event: a feed never removes the owner's number (an event with a typed number keeps it wherever the feed puts it; one without goes by its new place's way, or none).

**Never:** on a tick, on a read, from how long a journey really took, from another event's typed number once a place has one. No remembered number is averaged, rounded or adjusted. Switching `places.enabled` on or off plans again (`cdc5c88`).

| It meets | What happens |
|---|---|
| **The plan, stability** | A way appears or changes only inside a replan that an owner's act or a changed sync already starts. Across a tick, a read or an ordinary replan, the set of travel intervals is equal (PL4). Blocks under a new way move as blocks under any new busy time do; pins stay and are reported (`locked_conflict`) |
| **Day shape** | On or off, the same: a way is busy time; "one gap, the largest need" is untouched |
| **Latest start and last calls** | A remembered way gives exactly the planner input the same numbers typed give (PL6a, asserted over the corpus, both day shapes). ‘Never later than with no way’ is not a property of the latest start (it is a checked guess, not monotone in busy time): 73 of 3,386 in the corpus read later. In the three that read about 42 to 45 hours later (seed 128 `t14`, seed 135 shaped `t2`, seed 194 shaped `t13`) the whole planner keeps the start said with the ways, and the number with no way is the conservative one (bisect or plan fallback). A latest start said is not always one the whole planner makes the date from with the rest of the plan kept (M2 d, every third seed: 100 of 426 with the ways, 107 of 454 without): it is checked with the task planned alone, as before this phase; reported, not changed (`obligations.js` is not edited here). A last call's level and words are unchanged |
| **The recommended start** | Usually earlier. Measured (M2b): 153 of 3,386 later (4.5%). It can be later when now falls inside a way (30 of the 153 later cases): the first workable moment is after it. Of the other 123, in 108 neither reading is `estimated` and in 116 neither has `follows_plan`, and the latest start is later in only 21: they are checked starts read against a different plan (in three of ten printed, the plan with the ways puts the task's own first block later, e.g. 1,508 to 1,628 minutes from now; three of the ten are at risk, whose start is the first workable moment). They are not otherwise explained |
| **Freedom** | "Free until" ends at the time to leave, as with typed travel. `checkFreedom` and time off judge by a what-if plan built from the same input |
| **The `leave` nudge** | For an event with a remembered way: "Leave by", level 2, as typed travel (Decision 4; M3: 343 readings, each as a typed way). For an event with a location and no way: deeply equal to what it is with the location removed (PL7). Measured (M2c): 563 of 4,392 wanted `leave` rows (12.8%) differ in level with the ways. No location is in a nudge |
| **Waiting, project limits and states** | Nothing reads a way. Unchanged |
| **Upkeep** | Unchanged: chores take no planned time and have no place |
| **A tired day** | Unchanged: low changes the recommendation only |
| **Learned margins** | Unchanged rule; a margin is walked over time that now excludes the way, so a start can come earlier. No learned value reads a place and no place is learned from behaviour |
| **Reset My Day, undo** | A reset keeps events and their ways. An undo of an act that taught a place removes the place and replans from the plan before |
| **Time off, events not attended, all-day events** | No location is read for them; no way, no hint |

The corpus stresses the planner and is not the owner's days: these figures are for the owner to judge Decision 4 with, not settled numbers.

## 10. When to move beyond greedy

Greedy stays until **one** of these is measured. Each is computed from data the system already records.

| Trigger | Measurement | Threshold |
|---|---|---|
| False infeasibility | For each plan with a `hard_deadline_miss`, run a relaxed check: chunk minimums, focus grouping and gaps ignored, pure earliest-deadline-first. Count plans where the relaxed check fits everything but the real planner did not, after the relaxation ladder | More than 5% of plans with obligations over four weeks of real use |
| Cost | `plans.duration_ms` on the owner's server | 95th percentile above 200 ms, or above 50 ms per what-if, at 200 open tasks and a 30-day horizon (also checked by a benchmark test with a generated corpus; the what-if threshold is the test `a check on the day-shape corpus stays within 50 ms` since P5) |
| Soft quality | On recorded input snapshots, a simple improver (swap two sessions, shift one block) is run offline in a test | Median improvement of the soft score above 15% |
| Churn | `moved_minutes` outside the freeze window caused by a change that did not involve the moved tasks | More than 60 minutes on more than one replan in five |

Response, in order of preference: (1) fix the heuristic that caused it; (2) add a bounded local-search pass (swap and shift, fixed iteration budget, deterministic order) after the greedy placement; (3) only if local search is still insufficient, evaluate a constraint solver. A solver would be a native dependency in an image that currently has one, and its results are harder to explain, so it is the last resort.

## 11. Tests

- All planner logic stays in pure functions taking `now` and data; unit tests construct inputs directly, as `server/test/unit/plan.test.js` does.
- A fixture corpus (`server/test/unit/fixtures/plans/*.json`: inputs and expected properties) grows with each step: no overlap, hard inputs honoured, every issue has a non-empty `because`, determinism (same input, same output), stability (unrelated change moves nothing inside the freeze window).
- Each of scenarios 1, 3, 5, 17, 18, 20, 22, 23 and 29 has a named fixture.
- P6b adds `SESSION_RULES` (`server/test/support/plan-corpus.js`), judged in all six property files on every case with a running session placed in it: a running session's time is held (one block of its task covers now to `until`, whatever the task has left); nothing else is planned inside it; it moves nothing in the next two hours that it does not overlap; planning again with the same session changes nothing; an extension granted without "anyway" makes no hard date late that was not; the session's own date is not called late by its own extension; free is never said while a session is held. A reset of each case keeps the session's time. Six session shapes, two of them with the task's own pin (later in the session's time, and covering now). The service's properties (F6, F8–F10, F12–F16, F18 of the 6b addendum) are `server/test/unit/focus-properties.test.js`.
- P10 adds two walks, each in its own file, judged through the ledger with recorded rule counts (`plan-rule-counts.json` sections "upkeep UTC" and "energy UTC"; no other section changed):
  - `server/test/unit/upkeep-properties.test.js`: the service (an in-memory database, the real `say()`, the stores, the scheduler, undo and a nudge pass), 20 seeds of 80 steps, peak 452 MB alone (the plan's 24 seeds reached 504 MB, over the 500 MB ceiling). Rules UP1–UP9, UP14, EN4, EN5, EN8; M3's reading at any hour is tallied here (a time-of-day artefact, above); the reading at each day's start is `upkeep-room.test.js`.
  - `server/test/unit/energy-properties.test.js`: the corpus of `plan-corpus.js`, seeds 1 to 300, both day shapes, 16 moments each, the next action read with low off and on; peak 304 MB. Rules EN1, EN2, EN3, EN6, EN7. It found `5beede2` (a block that gave way was dropped from the alternatives when its minimum block no longer fitted).
  - Floors below the plan's starting asks, because 20 seeds is what fits under 500 MB: dones by route 120 (asked 150), two items 32 (40), off the list 16 (20), naming nothing 15 (20), lows said 57 (60), low ended by the rollover 21 (30), by a sentence 17 (30); in the corpus, a planned block gave way 55 (asked 100; only 64 of 9600 cases have one).
  - 24 mutations of the plan's table, each run once alone, all caught.
- P11 adds, each its own file with a measured peak at or under 500 MB alone (`/usr/bin/time -l`, heap cap 384 MB), judged by the test's own ledger or generated bias, never a second copy of the code; `plan-rule-counts.json` gains the sections `learning` and `learning-room` only:
  - `server/test/unit/learning-simulation.test.js`, eight simulated weeks per kind of owner (S1–S10, `docs/superpowers/plans/2026-12-18-phase-11.md` Task 6), one file, 236 MB alone. It was five files (one file of all nine peaked at 870 MB) until review found the walks' memory was better-sqlite3 statement wrappers held for a whole synchronous test body; every walk now prepares each SQL text once per database (`server/test/support/statements.js`, tests only), and the five became one again.
  - `server/test/unit/learning-properties.test.js`, the walk: an in-memory database with the real session calls, task store, scheduler, learning store, undo and nudge pass, **16 seeds** of 80 steps after a seeded history of 16 tasks each, about 245 MB alone, 1.3 s (it ran 10 seeds at 468 MB until each walk prepared a statement once per database, review). Rules LR1–LR5, LR8, LR9, LR11, LR16, LR17, WK1, WK3; since review M4 LR2 also judges the recommended start (never later with a learned margin, and said only where earlier), LR16 also that a task the walk lets teach does, WK1 the week's focus (between the time of sessions the owner ended uninterrupted and all the walk ran) and that nothing at home is said, and WK3 that the suggestion is true now by the walk's record. **Floors** (measured in parentheses): completed by the owner 300 (375; asked 300), lapsed 60 (62; 60), abandoned 20 (23; 40), marked done with no session 15 (17; 60), estimates changed after work began 9 (11; 40), reported by hand 17 (20; 30), rollovers worked out 120 (137; 120), rises 25 (37; 25), falls 8 (8; 8), Clears 20 (20; 20), of which undone 7 (8; 10), switches 30 (32; 30), readings with a learned margin 150 (241; 150), starts moved earlier 40 (63; 40), weeks read 100 (125; 100), with a suggestion 5 (6; 40). No week of the walk is empty (asked 15): its owner finishes something most days; `week.test.js` says the empty week.
  - `server/test/unit/learning-room.test.js`, the corpus: 300 seeds, both shapes, LR1–LR3 with learned rows drawn per case at a stated margin of 0, 25, 50 or 100; 303 MB, 13.7 s. M3 and M4 are read here.
  - 25 of the plan's 26 mutations are in `test/support/mutations.js`, each run once alone and caught by its named test. Mutation 25 ("Weekly review" tried before the task forms) is not added: the week's form matches whole sentences only and no form of it is a task form, so the order changes nothing a test could see (an equivalent mutation); `intents.test.js` pins why (review item 6: `taskSaid` gives nothing for every form of the week, with a task titled "Weekly review").
- P12a adds, each its own file with a measured peak alone under `/usr/bin/time -l` with the 384 MB heap cap; `plan-rule-counts.json` gains the sections `places UTC` and `places-room UTC` only:
  - `server/test/unit/places-simulation.test.js`, six simulated weeks of a made-up calendar (39 events, five places, one respelled in week four, one new in week five, two online meetings a week) through the real sync apply and the tick's jobs, with an owner who answers **Add the way there** when Today shows it. W1–W6: travel typed 9 times (7 places met, the one-off, the one change); the sounding deliveries per day equal a twin world where every way was typed (14 in six weeks). 173 MB, 3.2 s.
  - `server/test/unit/places-properties.test.js`, the walk: **48 seeds** of 80 steps (the plan's 16 left the floors short) by the real sync apply, the event routes' store calls, the places store, the scheduler, undo and the nudge pass, judged through its own ledger: PL1–PL5, PL7–PL10, PL15, M3. 372 MB, 4.5 s (325 MB, 4.9 s after the review's fixes).
  - `server/test/unit/places-room.test.js`, the corpus: 300 seeds, both day shapes; PL1, PL5, PL6a, PL8; M2 is read here, (d) every third seed. 302–307 MB, 10.7–12.9 s.
  - Budgets (`server/test/perf/`, CPU): `planInput` over 300 events with 200 at 40 places 0.43 ms, 1.12–1.15 times the same with no location (over the plan's 1.05 ceiling: a finding, reported, not changed) and 1.02–1.04 times the same ways typed; `waysOf` 0.06 ms; a place set with 500 events ahead 5.2 ms; a sync of 500 located events 1.08–1.10 times one without (`1586070`); `GET /api/places` with 40 places and 500 located events ahead 0.17 ms (budget 0.26; 19.6 ms of wall time before each location was folded once per list, not once per place).
  - Mutations 1–20 of the plan, each run once alone, all caught. Mutation 16 now puts back the rule a review removed (a changed location leaves the typed number behind) and is caught by `a number the owner typed survives a respelling, a relocation, and TBD → an address`. Added: "the planner's input reads no remembered way", caught by PL6a alone; and "the profile's switch off clears nothing", caught by `the switch turned off through the profile leaves nothing stored`. Mutation 17 (the sync's shape ignores location) guards `applySync`'s contract, for a caller that replans only on `changed` (the walk), not the product path: through the server a sync always replans (`index.js`).
  - E1 and E2 (before Task 1): `focus-properties.test.js` 905 MB to 328 MB and `time-off-properties.test.js` 638 MB to 243 MB alone, by async test bodies that yield to the event loop after each seed and close each database (better-sqlite3 releases only from the event loop); same seeds, same counts (`2ca4dd4`, `60cd886`).
