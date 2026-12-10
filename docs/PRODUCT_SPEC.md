# FLOW — Autonomous Personal Operating System

## Master Product Specification and Engineering Instructions

### 1. Mission and product vision

Transform my existing Flow Calendar application into a highly personalized, self-hosted, voice-first personal operating system that manages my obligations, projects, ideas, schedule, personal knowledge and day-to-day decision-making.

This is not intended to be another traditional productivity application, calendar, to-do list, habit tracker or generic AI chatbot.

It should function as a combination of:

- Personal executive assistant
- Autonomous scheduling system
- Second brain
- Personal project manager
- Context-aware productivity coach
- Long-term memory system
- Attention and focus guardian
- Personal knowledge manager
- Household maintenance coordinator
- Intelligent decision-support system

The central philosophy is **Structured Spontaneity**.

I want the freedom to pursue whatever interests me while the system intelligently manages the consequences, protects my responsibilities and ensures meaningful progress toward my long-term goals.

The system should reduce the amount of mental energy I spend remembering obligations, deciding what to do, organizing tasks, estimating time and worrying about unfinished responsibilities.

Do not optimize solely for productivity, task completion counts or maximum utilization of available time. Optimize for a sustainable combination of responsibility, creativity, enjoyment, progress, rest and reduced mental overhead.

The ultimate experience should be that I can speak a thought aloud, trust the system to capture and manage it appropriately, and immediately return to whatever I was doing.

---

## 2. Existing repositories and architecture

Review both existing repositories in detail before making architectural decisions.

Mobile application and PWA:

https://github.com/shreyasajj/flow-calendar-app

Backend server:

https://github.com/shreyasajj/flow-calander

The documented existing system includes:

- Self-hosted backend.
- Node.js and Express.
- SQLite persistence.
- React-based interface.
- Android application using Capacitor.
- Installable PWA.
- Docker deployment.
- Automatic deterministic task scheduling.
- Dynamic replanning.
- Work and personal scheduling windows.
- Task priorities and deadlines.
- Task chunking.
- Projects and sprints.
- Ollama-powered conversational AI.
- Voice task capture.
- Optional Whisper transcription.
- Text-to-speech.
- Repeating events.
- Calendar feeds and CalDAV synchronization.
- Native Android notifications.
- Home-screen widgets.
- Quick voice capture shortcuts.
- Existing REST APIs.
- Authentication and OIDC support.
- Offline schedule viewing.
- Automated tests and strict CI requirements.

Verify these capabilities against the current source code rather than relying exclusively on this description.

Preserve existing functionality wherever possible.

Do not unnecessarily rewrite the application or introduce incompatible architecture. Prefer incremental improvements, reusable modules and backward-compatible database migrations.

Keep the backend as the authoritative source of truth shared by the Android app, PWA, Home Assistant and any future integrations.

---

## 3. Understand me as the primary user

The system is initially designed around my personal working style.

### My working style

- I am highly interest-driven.
- I enjoy spontaneous decisions.
- I frequently wake up at different times.
- When I wake up, I often immediately start working.
- My personal technical projects are usually more exciting to me than routine responsibilities.
- I enjoy working in long, uninterrupted bursts.
- I prefer focus sessions of approximately two to three hours.
- I prefer larger recovery breaks of approximately 45 minutes.
- I dislike frequent context switching.
- I often become deeply immersed in projects.
- External interruptions and remembering unrelated obligations frequently disrupt my concentration.
- I often underestimate how long tasks will take.
- I have numerous ideas and projects I want to pursue.
- I sometimes start projects without finishing previous ones.
- I enjoy speaking freely about ideas instead of manually writing and organizing them.
- I want to interact with the system primarily through natural voice conversations.

### My professional responsibilities

I work in a hybrid arrangement with fixed working hours.

I sometimes log in for work and become interested in my own personal projects instead. I know that I can often complete my professional responsibilities later, but this creates unnecessary mental pressure.

I generally manage to get my responsibilities completed by the end of the day, but the mental cost of constantly remembering, negotiating and reprioritizing everything is substantial.

Flow must respect my actual working hours, availability requirements, meetings, commute and employment obligations.

Do not assume that completing assigned work early automatically makes the remainder of fixed working hours available for personal projects.

Support explicit configuration of permitted discretionary time, legitimate breaks and flexible work arrangements.

### My household responsibilities

I need to maintain my living environment, clean, do laundry and complete everyday responsibilities.

I prefer small daily maintenance sessions rather than allowing everything to accumulate into a large cleaning session.

I want household tasks to be managed automatically and intelligently.

### My psychological and productivity preferences

I sometimes feel excited about working on personal projects while simultaneously feeling guilty about other obligations.

I want the system to remove that background mental burden.

I want active coaching throughout the day.

I want reminders to become increasingly assertive when I ignore important responsibilities.

I want the AI to warn me when I am taking on too many projects.

I want high scheduling autonomy, meaning the system should automatically manage most decisions without requiring my constant approval.

When I am enjoying a productive session, let me continue unless doing so creates a meaningful conflict or violates a hard constraint.

These preferences should be stored in an editable personal operating profile, not permanently hardcoded.

---

## 4. Fundamental system design

Separate the system into logical components with clearly defined responsibilities.

1. Universal capture engine.
2. Conversational AI assistant.
3. Personal memory engine.
4. Personal knowledge and relationship engine.
5. Goals and project management engine.
6. Deterministic scheduling engine.
7. Obligation guardian.
8. Focus and attention manager.
9. Activity recognition engine.
10. Context and location engine.
11. Travel planning engine.
12. Personal learning engine.
13. Household maintenance engine.
14. Capacity and overload manager.
15. Proactive coaching engine.
16. Notification orchestration engine.
17. Home Assistant integration layer.
18. Decision auditing and recovery system.

These are logical responsibilities, not a requirement to deploy eighteen microservices or eighteen separate AI agents.

Prefer a modular monolith using the existing architecture unless there is a demonstrated reason to introduce additional services.

Use shared typed or validated data contracts between components.

The system must support event-driven updates when tasks, activities, locations, deadlines, projects, preferences or commitments change.

All components should operate on consistent application state.

---

## 5. Universal voice-first capture engine

I should be able to speak naturally without deciding whether my input is a task, appointment, goal, idea, observation or project.

Example:

"I need to clean the kitchen later, finish my work assignment, and I've been thinking about building a local AI system that connects to Home Assistant. Maybe I should upgrade the server first. Also remind me to order a new Ethernet cable."

The system should intelligently identify multiple independent items within one conversation.

Supported capture categories should include:

- Actionable tasks.
- Fixed appointments.
- Flexible appointments.
- Commitments.
- Recurring responsibilities.
- Projects.
- Project milestones.
- Long-term goals.
- Ideas.
- Brainstorms.
- Research topics.
- Questions.
- Preferences.
- Decisions.
- Progress updates.
- Problems and blockers.
- Shopping items.
- Household maintenance updates.
- Reminders.
- Notes.
- Future possibilities.
- Requests for advice.
- Requests to change existing information.

### Capture reliability

Persist the original input before attempting AI processing.

If the AI model is unavailable, the system must still save the input into a durable inbox and process it when the service becomes available.

Never silently lose a captured thought.

Implement duplicate detection and idempotency for retried requests.

Retain the original text and its relationship to generated tasks, projects and memories.

Where appropriate, support audio retention as an optional user-controlled setting.

### Automatic interpretation

Extract relevant fields when available:

- Title.
- Description.
- Intended outcome.
- Deadline.
- Estimated duration.
- Priority.
- Life area.
- Project relationship.
- Goal relationship.
- Task dependencies.
- Required location.
- Required equipment.
- Energy requirements.
- Context category.
- Flexibility.
- Recurrence.
- Commitment strength.
- Confidence in interpretation.

Distinguish between explicitly provided values and AI-inferred values.

If information is missing, use reasonable editable defaults when consequences are low.

Only interrupt me with questions when uncertainty materially affects the outcome.

For nonurgent ambiguities, save the item and resolve the question later at an appropriate moment.

Do not treat every idea as a commitment.

---

## 6. Conversational AI assistant

The assistant should support ongoing conversations instead of isolated single-turn commands.

It should understand references such as:

- "Move that to tomorrow."
- "Actually, give me another hour."
- "Add that to the server project."
- "What was I working on yesterday?"
- "Do the same thing next week."
- "I changed my mind."
- "Let's continue where we left off."

Maintain conversation identifiers and relevant conversation history across supported devices.

Allow me to switch between voice and text without losing conversational context.

Support natural-language questions about my schedule, projects, memories, progress, obligations, decisions and preferences.

The assistant should be able to reason about my situation before responding.

Give it structured tools for retrieving and modifying application state. Do not rely on stuffing the entire database into the model's context window.

Use validated structured AI outputs and explicit tool execution.

The AI must never claim that something was successfully saved, scheduled or completed unless the backend confirms it.

Do not confuse suggestions with executed actions.

Support interchangeable AI providers through a reasonable abstraction. Preserve existing Ollama support and local operation.

Do not require a particular expensive cloud model for ordinary scheduling and capture.

Use smaller or faster models for routine extraction when practical, and stronger reasoning models for complex planning when configured.

---

## 7. Persistent personal memory and second brain

Create a persistent, searchable and editable personal memory system.

The system should remember:

- My interests.
- Working preferences.
- Long-term ambitions.
- Current projects.
- Previous conversations.
- Ideas.
- Commitments.
- Important decisions.
- Reasons behind decisions.
- Project progress.
- Recurring challenges.
- Personal routines.
- Frequently visited places.
- Preferred working environments.
- Learned scheduling preferences.
- Previously attempted solutions.
- Unresolved questions.

### Memory structure

Distinguish between:

- Explicitly stated facts.
- User preferences.
- Temporary states.
- Inferred behavioral patterns.
- Conversation summaries.
- Project-specific memories.
- Decisions.
- Observations.
- Historical activity records.
- Unconfirmed assumptions.

Every memory should support relevant provenance, timestamps, confidence, modification history and relationships to other records.

New information should not silently overwrite important historical context.

Handle conflicting memories intelligently.

Preferences should support updates over time.

Provide an interface for viewing, editing, disabling and deleting memories.

### Semantic retrieval

Support retrieval based on meaning, not only exact keywords.

Evaluate SQLite full-text search, local embeddings and hybrid retrieval before introducing additional infrastructure.

Retrieve the most relevant context for the current conversation or decision.

The assistant should be able to connect a new idea to previous conversations and existing projects.

Example:

"This new smart home project is related to your earlier idea about running a local AI server. You may be able to reuse the same infrastructure."

Memory retrieval should have relevance thresholds and appropriate limits.

Avoid repeatedly retrieving irrelevant or obsolete memories.

### Memory lifecycle

Support configurable retention policies.

Maintain a clear distinction between active information, historical records and archived information.

Treat personal memories as sensitive data.

Do not send private memories to external AI providers without the user's configured consent.

---

## 8. Goals, projects and personal portfolio management

Tasks should not exist in isolation.

Support a hierarchy such as:

Life area → Goal → Project → Milestone → Task → Subtask.

Allow relationships across projects where appropriate.

### Goals

Goals may have:

- A desired outcome.
- Motivation.
- Importance.
- Target date.
- Success criteria.
- Relevant projects.
- Progress indicators.
- Review frequency.
- Current status.

Goals without deadlines should still receive meaningful scheduling consideration.

Do not allow deadline-driven work to indefinitely crowd out important long-term goals.

### Projects

Support:

- Project description.
- Motivation.
- Definition of done.
- Scope.
- Milestones.
- Task dependencies.
- Estimated remaining effort.
- Priority.
- Required resources.
- Current blockers.
- Last activity.
- Progress notes.
- Related ideas.
- Completion criteria.
- Project status.

Suggested statuses:

- Idea.
- Incubating.
- Proposed.
- Active.
- Blocked.
- Paused.
- Completed.
- Archived.
- Abandoned.

Do not infer reliable project completion percentages merely by counting completed tasks. Use milestone completion or other meaningful indicators.

### Project decomposition

When I describe a substantial project, the assistant should be able to propose an executable plan.

Break large ambiguous projects into concrete next actions.

Identify prerequisites and dependencies.

Do not create hundreds of speculative tasks unnecessarily.

Use progressive planning: detailed near-term work, higher-level future milestones.

### Work-in-progress limits

Implement a configurable active project limit.

An initial suggested default is three major personal projects.

New ideas can be captured without activating them.

If I want to activate another project, show what will be delayed and recommend whether I should finish, pause or replace an existing project.

Allow deliberate overrides.

### Project completion coaching

Detect:

- Projects that receive frequent attention but never finish.
- Projects with repeated scope expansion.
- Projects without clear next actions.
- Projects blocked for extended periods.
- Projects close to completion.
- Projects that have become irrelevant.

Encourage finishing meaningful milestones before continually activating new projects.

Support minimum viable completion so that every project does not become an endless pursuit of perfection.

---

## 9. Intelligent deterministic scheduling engine

Extend the existing scheduling engine.

Do not replace deterministic scheduling with unconstrained LLM-generated calendar entries.

The AI should understand intentions and provide structured planning inputs. The scheduling engine must enforce feasibility.

### Scheduling constraint hierarchy

Implement clearly differentiated hard and soft constraints.

Hard constraints may include:

- Fixed appointments.
- Professional availability requirements.
- Required commute and travel.
- Confirmed external commitments.
- User-locked blocks.
- Task prerequisites.
- Location restrictions.
- Necessary sleep opportunity.
- Incompatible simultaneous activities.
- Explicitly non-negotiable deadlines.

If a hard constraint cannot be satisfied, report infeasibility rather than silently moving or ignoring it.

Soft constraints may include:

- Preferred focus duration.
- Preferred recovery duration.
- User interest.
- Preferred working location.
- Energy suitability.
- Project continuity.
- Transition preferences.
- Flexible deadlines.
- Scheduling stability.
- Preferred routines.
- Discretionary time targets.

### Scheduling objectives

Find feasible schedules that balance:

1. Fulfillment of obligations.
2. Deadline risk reduction.
3. Long-term goal progress.
4. Sustained focus.
5. Reduced context switching.
6. Project completion.
7. Realistic workload.
8. Current interest.
9. Recovery.
10. Discretionary freedom.
11. Schedule stability.

Implement explainable, configurable scoring.

Do not display arbitrary confidence or productivity percentages as though they were calibrated probabilities.

### Scheduling horizon

Support near-term and longer-term planning.

Maintain greater scheduling detail and stability for the immediate future.

Future plans may remain more flexible.

Protect fixed commitments and current activities across replanning.

Do not require every task to have an artificial deadline.

### Deadline handling

Distinguish between:

- Hard deadline.
- Preferred completion date.
- Earliest possible start.
- Externally promised delivery date.
- Flexible target.
- No deadline.

If a task is at risk, explain why.

Show which constraints or estimates make the task difficult to complete.

### Scheduler implementation

Inspect the existing greedy scheduling algorithm and determine which requirements it can reasonably support through incremental improvements.

Evaluate constraint optimization or more advanced scheduling techniques only when justified by measurable limitations.

Avoid introducing a computationally expensive system without evidence that it is necessary.

Use deterministic tie-breaking and reproducible results where practical.

Preserve acceptable performance as tasks, projects and memories grow.

---

## 10. Dynamic waking-day planning

My days do not always begin at the same time.

Support a dynamically activated day.

Possible signals include:

- Explicit "I'm awake" voice command.
- Phone activity.
- Computer login.
- Home Assistant presence.
- Sleep data, when available.
- Manual activation.

Use multiple signals or confidence thresholds before automatically concluding that the day has started.

Do not treat a single overnight phone interaction as the beginning of a productive day.

Allow the system to plan around my actual waking time while respecting fixed work requirements.

If I wake up late, replan realistically rather than pretending the original schedule is still feasible.

Consider:

- Working hours.
- Commute.
- Appointments.
- Essential routines.
- Current obligations.
- Household responsibilities.
- Sleep opportunity.
- Available discretionary time.
- Previous unfinished work.

Support days that extend past midnight, time-zone changes and daylight saving transitions.

Do not encourage sacrificing necessary sleep to recover from unrealistic scheduling.

---

## 11. Professional obligation guardian

Create a dedicated system that protects my employment and other important responsibilities.

Support different day profiles:

- Remote workday.
- Office workday.
- Day off.
- Weekend.
- Travel day.
- Recovery day.
- Custom day type.

Professional responsibilities must remain distinct from personal projects even when both involve similar technical activities.

Respect configured:

- Fixed working hours.
- Availability expectations.
- Meetings.
- Work deadlines.
- Office days.
- Commute requirements.
- Permitted break windows.
- Legitimate personal flexibility.

### Obligation categorization

Separate:

- Non-negotiable commitments.
- Important flexible responsibilities.
- Professional work.
- Household maintenance.
- Personal projects.
- Optional tasks.
- Ideas.
- Rest and recreation.

Prevent exciting personal projects from repeatedly displacing important responsibilities.

### Latest feasible start calculation

For every important upcoming obligation, calculate a realistic latest feasible start time.

Account for:

- Remaining work.
- Duration uncertainty.
- Prerequisites.
- Travel.
- Preparation.
- Context switching.
- Recovery.
- Other commitments.
- Available work windows.

Provide earlier recommended start times when uncertainty is significant.

Do not wait until the mathematically last possible moment to intervene.

Example:

"You can continue your project for another 75 minutes. After that, you need to transition to your work assignment to avoid putting the deadline at risk."

This should be continuously updated as reality changes.

---

## 12. Freedom Mode and structured spontaneity

Create a Freedom Mode that gives me confidence to pursue my interests.

It should answer:

- What can I safely do right now?
- How long can I continue?
- What obligations are protected?
- What is the next necessary transition?
- What changes if I spend another hour on this?
- Is there enough room for a spontaneous activity?
- What would need to move?

The system should calculate discretionary freedom using actual schedule constraints, not a simple subtraction of total task durations.

Allow me to spontaneously start another activity.

Automatically replan flexible responsibilities when appropriate.

Support voice commands such as:

- "I want to work on something else."
- "Give me another hour."
- "Clear my evening."
- "I want to go somewhere."
- "I have two hours free."
- "I want to spend the rest of today on this project."
- "Do I have time to do this?"

If a request would jeopardize commitments, explain the trade-offs and offer feasible alternatives.

Allow me to override soft recommendations.

Do not provide false reassurance when important information is missing.

Clearly distinguish between confirmed freedom and estimated freedom.

---

## 13. Deep-work and focus-session management

My preferred working style is two-to-three-hour bursts with approximately 45-minute recovery periods.

Support configurable:

- Preferred focus duration.
- Minimum useful focus duration.
- Maximum suggested continuous focus duration.
- Recovery duration.
- Focus-session extensions.
- Context-switching preferences.
- Interruption tolerance.
- Notification suppression.

Group tasks from the same project and similar contexts into uninterrupted sessions.

Do not fragment meaningful work merely to fit small unrelated tasks into the schedule.

Allow multiple related tasks to share a focus block.

### Focus-session lifecycle

Support:

- Start.
- Pause.
- Resume.
- Extend.
- Interrupt.
- Complete.
- Abandon.
- Recover.

Track planned and actual duration.

If a session runs longer than expected, determine whether extending it is feasible.

Do not automatically interrupt productive work just because a tentative calendar block has ended.

Do not automatically extend sessions when doing so threatens a hard obligation or necessary recovery.

### Interruption recovery

When interrupted:

1. Record the current activity.
2. Preserve remaining work and context.
3. Determine whether the interruption is urgent.
4. Account for its duration.
5. Recalculate the remaining day.
6. Resume the previous activity when feasible.

Create a configurable restart buffer after substantial interruptions.

Protect near-term focus sessions against unrelated automatic replanning.

---

## 14. Context-switching intelligence

Do not use one universal transition buffer.

Different activities require different preparation and mental switching costs.

Represent activities using context categories such as:

- Professional computer work.
- Personal programming.
- Administrative work.
- Household chores.
- Exercise.
- Errands.
- Social activities.
- Travel.
- Eating.
- Rest.

Initial suggested transition preferences:

- Same project: 0–5 minutes.
- Similar computer activities: 5–10 minutes.
- Cleaning to computer work: 10–15 minutes.
- Unrelated complex projects: 20–30 minutes.
- Exercise to focused work: 30–45 minutes.
- Returning home to focused work: 45–60 minutes.
- Long focus session to recovery: approximately 45 minutes.

Treat these values as editable starting assumptions.

Learn from actual transitions over time.

Allow task-specific overrides.

Avoid double-counting recovery, preparation, travel and transition time when one activity legitimately satisfies multiple needs.

Prefer batching tasks that share locations, tools, environments or mental contexts.

---

## 15. Mental checkpoints and resume context

Stopping a project should not require me to mentally preserve everything until I return.

Support voice-based project checkpoints.

Example:

"I got Docker working, but authentication is broken. Next time I need to check the reverse proxy configuration. I was looking at the middleware file."

Extract and retain:

- Completed work.
- Current state.
- Remaining work.
- Blockers.
- Next recommended action.
- Relevant files or resources.
- Important decisions.
- Unresolved questions.
- New ideas.

Associate checkpoints with projects, tasks and focus sessions.

When I resume a project, provide a concise briefing.

Example:

"Last time you finished the Docker configuration. Authentication is still failing. Your next step is to inspect the reverse proxy middleware."

Support manual notes and links.

Do not require monitoring private file contents or screen recordings to provide this feature.

---

## 16. Real-world activity awareness

Integrate optional activity signals from my computer, phone and Home Assistant.

The goal is to understand what I am likely doing, not to create invasive surveillance.

### Computer awareness

Evaluate ActivityWatch or equivalent local integrations.

Support appropriate information such as:

- Active application.
- Application category.
- Active project or workspace when explicitly available.
- Idle status.
- Active session duration.
- Context changes.

Support user-defined mappings between applications, repositories, workspaces and activity categories.

Distinguish professional programming from personal programming where reliable signals exist.

Do not assume that an application being open proves active work.

Do not collect keystrokes, screenshots, credentials or private document contents by default.

Do not install monitoring on employer-managed devices without appropriate authorization.

### Phone awareness

Use supported, permission-based phone signals.

Potential inputs include:

- Screen activity.
- Device location.
- Charging state.
- Movement.
- Driving state.
- Explicit activity declarations.
- Supported application-usage signals.

Do not assume continuous real-time access to every signal.

### Home Assistant awareness

Support optional signals such as:

- Home or away status.
- Room presence.
- Computer power state.
- Desk occupancy.
- Sleep-related signals.
- Movement.
- Device activity.
- Existing automation states.

### Activity classification

Classify likely activities into useful categories.

Every inferred activity should support confidence, signal freshness and manual correction.

If evidence is weak, ask or remain uncertain.

Do not mark tasks complete solely because a related application or sensor was active.

Use activity recognition to improve planning and coaching, not to judge me.

---

## 17. Location and travel-aware scheduling

The scheduler must understand that changing locations consumes time.

Support optional location fields for tasks, appointments and projects.

Support saved locations, addresses, coordinates, location categories and opening hours where relevant.

Examples:

- Home.
- Office.
- Grocery store.
- Gym.
- Appointment location.
- Remote-work location.

### Travel planning

Account for:

- Current or expected starting location.
- Destination.
- Travel mode.
- Estimated traffic.
- Preparation before departure.
- Parking.
- Walking to the destination.
- Arrival buffer.
- Appointment duration.
- Return journey.
- Required return time.
- Post-travel recovery.
- Subsequent activity location.

Do not assume that travel begins from home if the previous activity ends elsewhere.

Consider location sequences across the entire schedule.

Use configurable routing providers with a self-hosted or manual-estimate option where practical.

Handle unavailable routing data and stale traffic estimates gracefully.

Use conservative fallback estimates and disclose uncertainty.

### Location-based optimization

Group errands geographically when doing so is beneficial.

Respect store opening hours and appointment constraints.

Recalculate departure times when travel estimates meaningfully change.

Avoid excessive replanning from small GPS fluctuations.

Support geofence-based events such as leaving home or arriving at work.

Location collection must be optional, permission-controlled and privacy-conscious.

---

## 18. Energy-aware planning and recovery

Time availability is not equivalent to mental availability.

Support optional self-reported energy levels and activity requirements.

Suggested task energy categories:

- High cognitive effort.
- Moderate cognitive effort.
- Low cognitive effort.
- Physical effort.
- Social effort.
- Recovery.

Use these to improve recommendations.

Support commands such as:

- "I'm tired."
- "I'm feeling productive."
- "I want something easy."
- "I need a break."
- "I didn't sleep well."
- "I'm not ready to start yet."

Optional sleep or activity signals may inform suggestions, but do not claim to accurately determine my mental state from sensors alone.

Support meal opportunities, recovery periods and unstructured personal time.

Do not interpret rest as failed productivity.

---

## 19. Household maintenance management

Create a rolling household maintenance system.

I prefer small daily cleaning sessions.

Start with an editable daily maintenance budget of approximately 20–30 minutes.

Support maintenance items such as:

- Dishes.
- Kitchen cleanup.
- Laundry.
- Bedroom cleanup.
- Vacuuming.
- Bathroom cleaning.
- Trash.
- General organization.
- Periodic deep cleaning.
- Household equipment maintenance.

Each maintenance item should support:

- Preferred frequency.
- Maximum acceptable interval.
- Last completion.
- Estimated duration.
- Current urgency.
- Location.
- Required supplies.
- Seasonal or recurring rules.

Generate maintenance sessions based on what needs attention rather than blindly scheduling every individual chore.

If I spontaneously complete household work, allow voice updates.

Example:

"I already cleaned the kitchen and did the laundry."

Update maintenance state and future scheduling accordingly.

Avoid duplicate chores and unnecessary reminders.

Integrate relevant Home Assistant maintenance signals when explicitly configured.

---

## 20. Open loops and mental workload management

Create an Open Loops Tracker.

An open loop is any unresolved item that may require future attention.

Examples include:

- Unfinished responsibilities.
- Promises.
- Unanswered questions.
- Blocked projects.
- Unprocessed thoughts.
- Pending decisions.
- Future ideas.
- Unsatisfied dependencies.

Every open loop should have an appropriate state.

Examples:

- Captured.
- Processing.
- Scheduled.
- Waiting.
- Delegated.
- Incubating.
- Needs clarification.
- Needs decision.
- Completed.
- Archived.

The objective is not to force every open loop to be completed immediately.

The objective is to ensure every meaningful item has a reliable home in the system.

Provide a simple answer to:

"Am I forgetting anything?"

The answer should identify known commitments, risks, unscheduled tasks, unresolved decisions and incomplete information.

Do not claim that all responsibilities are covered when unprocessed or unknown items remain.

Support optional follow-up reminders for delegated or waiting items.

---

## 21. Capacity and overload management

Prevent the schedule from becoming unrealistic.

Account for:

- Professional obligations.
- Fixed appointments.
- Sleep.
- Necessary routines.
- Travel.
- Transition costs.
- Recovery.
- Household maintenance.
- Remaining project effort.
- Duration uncertainty.

Introduce a configurable utilization target for discretionary time.

An initial proposed default is to plan approximately 65% of discretionary time and leave approximately 35% available for flexibility.

Do not apply this percentage blindly to required commitments.

Protected discretionary time should not automatically be consumed merely because unscheduled tasks exist.

### Overload detection

Identify when:

- Deadlines cannot realistically be met.
- Too many projects are active.
- Too many responsibilities are accepted.
- Estimated work exceeds available capacity.
- Recovery is repeatedly sacrificed.
- Task durations are persistently underestimated.
- The schedule requires unrealistic context switching.

Explain the problem and offer practical choices.

Recommend postponing, reducing scope, delegating or pausing lower-priority work when appropriate.

Do not silently delete responsibilities.

---

## 22. Personal learning and behavioral adaptation

The system should learn from planned versus actual behavior.

Track relevant observations such as:

- Estimated task duration.
- Actual task duration.
- Focus-session duration.
- Task overruns.
- Transition duration.
- Interruption frequency.
- Preferred project contexts.
- Completion patterns.
- Missed or deferred tasks.
- Notification responses.
- Explicit user corrections.

### Duration learning

Learn more realistic estimates for different task categories and projects.

For example, if a programming task estimated at one hour repeatedly takes three hours, future comparable estimates should reflect that.

Use robust statistical methods and sufficient observations.

Avoid overreacting to one unusual event.

Distinguish active work duration from time spent waiting, idle or interrupted.

### Preference learning

Learn scheduling preferences through a combination of explicit feedback and observed behavior.

Do not automatically interpret every repeated behavior as a desirable preference.

For example, repeatedly neglecting recovery does not mean I prefer an unhealthy workload.

Keep learned assumptions visible, editable and reversible.

Provide explanations for meaningful automatic adjustments.

Support resetting learned preferences.

---

## 23. Proactive personal coaching

The assistant should proactively guide me throughout the day.

It should not require me to ask what to do every time.

Use event-driven coaching rather than constant arbitrary interruptions.

Relevant coaching events include:

- Waking up.
- Starting work.
- Beginning a focus session.
- Approaching a necessary transition.
- Approaching a deadline.
- Running over a planned session.
- Ignoring an important reminder.
- Leaving home.
- Returning home.
- Completing a project milestone.
- Accumulating excessive obligations.
- Experiencing unexpected interruptions.
- Finishing the day's important responsibilities.

### Coaching style

Be direct, practical, supportive and increasingly assertive when justified.

Do not use guilt, insults, manipulation or unnecessary pressure.

Explain why an action is recommended.

Protect my concentration by suppressing nonurgent coaching during deep work.

### Escalation system

Suggested escalation levels:

0. Informational awareness.
1. Gentle reminder.
2. Direct instruction.
3. Consequence warning.
4. Explicit acknowledgment or override.

Escalation should be determined by actual urgency and consequences.

Ignoring a flexible cleaning reminder should not trigger the same escalation as missing a professional commitment.

Avoid duplicate reminders.

Support acknowledgment, snooze, completion and explicit override.

Stop escalating once the obligation has been resolved, legitimately rescheduled or appropriately acknowledged.

Provide configurable notification intensity and quiet periods.

---

## 24. Notification orchestration

Notifications should tell me what matters, when it matters and why it matters.

Support channels such as:

- Android native notifications.
- In-app notifications.
- Home Assistant Companion notifications.
- Desktop notifications.
- Home Assistant speakers.
- Compatible wearable notifications.

Coordinate channels so I do not receive the same unnecessary notification on every device.

Support actionable notifications:

- Start task.
- Mark complete.
- Extend focus.
- Snooze.
- Reschedule.
- Save checkpoint.
- Acknowledge.
- Open project.
- Reset day.

Support appropriate spoken notifications.

Avoid exposing sensitive information through public speakers or lock-screen previews.

Do not require the Flow app to remain open for important server-generated coaching events.

Investigate platform restrictions and implement reliable mechanisms rather than assuming unrestricted background execution.

Rescheduled blocks must invalidate obsolete reminders.

Handle notification acknowledgment consistently across devices.

Maintain delivery and acknowledgment state where technically possible.

---

## 25. Home Assistant integration

Home Assistant should become my primary universal voice interface.

Flow should remain the authoritative intelligence, memory and scheduling backend.

The integration should support Android's default assistant workflow where available.

I should be able to pull out my phone, invoke Home Assistant, speak naturally and have Flow understand my intentions.

### Integration architecture

Start with a minimal authenticated REST-based implementation using existing Home Assistant capabilities.

Evaluate a dedicated Home Assistant integration for richer functionality later.

Avoid creating separate scheduling logic inside Home Assistant.

Both Flow's native interface and Home Assistant should call the same underlying backend services.

### Voice interaction examples

- "Add a task to clean my bedroom."
- "I have an idea."
- "Remember this."
- "I'm awake."
- "What's my plan today?"
- "What should I do next?"
- "How long can I keep working?"
- "Give me another hour."
- "I want to work on my home server."
- "I'm heading home."
- "Do I have time to go somewhere?"
- "I finished cleaning."
- "Save my project progress."
- "What am I forgetting?"
- "Reset my day."
- "Why are you recommending this?"
- "What projects should I finish?"
- "Am I taking on too much?"

### Voice routing

Support explicit Flow commands and natural-language routing where feasible.

Home-control requests should remain available to Home Assistant.

Productivity, memory, scheduling and project requests should route to Flow.

Ambiguous requests should be clarified or routed according to configurable behavior.

Do not accidentally execute unrelated home-control actions when interpreting a productivity conversation.

### API design

Inspect existing endpoints before introducing new ones.

Potential endpoints or equivalent service capabilities include:

- Capture input.
- Continue conversation.
- Retrieve next action.
- Retrieve schedule.
- Start or update activity.
- Manage focus session.
- Replan day.
- Save project checkpoint.
- Update location/context.
- Retrieve obligations.
- Acknowledge notification.
- Retrieve coaching events.

These are proposed capabilities, not mandatory exact endpoint names.

Use validated request and response schemas.

Responses should support a concise spoken summary and structured action results.

Example response information:

- Success or failure.
- Capture identifier.
- Conversation identifier.
- Created or updated records.
- Schedule changes.
- Follow-up question.
- Spoken response.
- Warnings.
- Whether user approval is required.

### Authentication and reliability

Support scoped integration credentials.

Keep secrets out of source control.

Support secure transport, retries, timeouts, rate limits and idempotency.

Never confirm a task was created unless persistence succeeded.

Handle unavailable servers and AI services gracefully.

Support secure remote access without requiring unnecessary public exposure of the Flow server.

---

## 26. Next best action recommendation engine

The main interface should answer:

"What should I do right now?"

Recommend an action using:

- Professional obligations.
- Deadline risk.
- Available time.
- Current activity.
- User interest.
- Goal alignment.
- Project continuity.
- Project completion proximity.
- Energy suitability.
- Location.
- Required equipment.
- Transition costs.
- Recovery needs.
- Expected interruptions.

The system should provide one primary recommendation and, when useful, a small number of alternatives.

Explain the recommendation concisely.

Example:

"Continue the home server project. You have a two-hour uninterrupted window and this milestone is close to completion."

Sometimes the best recommendation may be to rest, prepare for an appointment or handle a small obligation.

Do not require me to choose among dozens of tasks every time.

Support spontaneous overrides and automatic replanning.

---

## 27. Reset My Day and recovery planning

Create a simple feature that reconstructs the remainder of my day when plans diverge from reality.

Voice command:

"Reorganize the rest of my day."

The system should:

1. Determine current time and context.
2. Identify remaining obligations.
3. Preserve fixed commitments.
4. Account for actual completed work.
5. Identify available capacity.
6. Recalculate travel and transitions.
7. Reserve necessary recovery.
8. Replan flexible tasks.
9. Identify risks and infeasible commitments.
10. Recommend immediate next actions.

Do not penalize me for deviating from the original plan.

Do not attempt to cram an entire missed morning into the remaining evening.

Maintain a record of meaningful changes and support undo where feasible.

---

## 28. Daily and weekly reviews

Provide lightweight, useful reviews.

### Morning briefing

When my day starts, summarize:

- Important commitments.
- Required professional availability.
- Appointment and travel requirements.
- Highest-priority work.
- Available discretionary time.
- Suggested focus opportunities.
- Household maintenance.

### Evening review

Summarize:

- Meaningful progress.
- Completed obligations.
- Unresolved important tasks.
- Project checkpoints.
- Tomorrow's key commitments.

Offer an opportunity to capture anything still occupying my thoughts.

### Weekly review

Review:

- Progress toward goals.
- Project completion.
- Stagnant projects.
- Repeated overruns.
- Excessive context switching.
- Household maintenance.
- Overcommitment.
- Changes to learned preferences.

Recommend adjustments rather than merely displaying statistics.

Make these reviews optional, concise and available through voice.

---

## 29. User experience and interface design

Despite the system's complexity, the everyday experience must remain simple.

The primary interface should not require constant configuration or manual planning.

### Today dashboard

Prioritize:

- Current activity.
- Next recommended action.
- Time until the next necessary transition.
- Remaining safe focus time.
- Upcoming important commitment.
- Active focus session.
- Relevant coaching message.
- Voice capture.
- Remaining discretionary time.
- Reset My Day.

### Calendar

Preserve the existing calendar functionality.

Visually distinguish:

- Fixed commitments.
- Flexible tasks.
- Focus sessions.
- Work availability.
- Household maintenance.
- Travel.
- Transition buffers.
- Recovery.
- Unallocated time.

Indicate which blocks are protected, tentative or automatically generated.

### Memory and inbox

Provide easy access to:

- Captured thoughts.
- Unprocessed items.
- Ideas.
- Personal memories.
- Decisions.
- Items needing clarification.

### Project and goal interface

Show:

- Active projects.
- Current next actions.
- Meaningful milestones.
- Blocked projects.
- Incubating ideas.
- Recently completed work.
- Relevant progress checkpoints.

### Simplicity requirements

Use progressive disclosure.

Keep advanced settings available but hidden from ordinary interactions.

Do not force me to maintain elaborate categorization, tags, task metadata or project structures manually.

Provide intelligent defaults.

Support easy corrections.

The interface should remain useful when AI services are offline.

Maintain mobile-first usability, accessibility and existing Android/PWA compatibility.

---

## 30. AI autonomy and decision boundaries

I want high autonomy, but the system must have explicit boundaries.

### Automatically permitted actions

When consistent with my configured rules:

- Capture thoughts.
- Create tasks from clear commitments.
- Organize notes and ideas.
- Suggest project decomposition.
- Reschedule flexible tasks.
- Adjust task estimates.
- Group related tasks.
- Reserve breaks.
- Calculate travel time.
- Protect focus sessions.
- Extend sessions when feasible.
- Generate reminders.
- Recommend next actions.
- Update inferred preferences.
- Identify project overload.
- Replan the remainder of the day.

### Actions requiring notification or explanation

- Significant schedule changes.
- Important deadline risks.
- Overcommitment.
- Changes that delay major goals.
- Repeatedly missed responsibilities.
- Major learned preference adjustments.
- Significant conflicts between current activities and obligations.

### Actions requiring explicit authorization

- Canceling important external commitments.
- Deleting projects or important memories permanently.
- Sending communications to other people.
- Making purchases.
- Changing employment availability.
- Making consequential external changes.
- Enabling new sensitive monitoring capabilities.
- Sharing sensitive personal information with external services.

The assistant must not circumvent these boundaries through indirect actions.

Support configurable autonomy policies.

Keep every significant action auditable.

---

## 31. Data model and persistence

Inspect the existing SQLite schema before introducing new records.

Evaluate whether the following entities require new tables or extensions to existing structures:

- User operating profile.
- Preferences.
- Captures.
- Conversations.
- Memories.
- Memory relationships.
- Goals.
- Projects.
- Milestones.
- Tasks.
- Task dependencies.
- Commitments.
- Focus sessions.
- Activity observations.
- Activity classifications.
- Project checkpoints.
- Locations.
- Travel estimates.
- Day profiles.
- Availability windows.
- Maintenance items.
- Maintenance completions.
- Scheduling constraints.
- Schedule versions.
- Learning observations.
- Coaching events.
- Notifications.
- Decision records.
- Integration credentials.

Do not create duplicate structures where existing entities can be extended cleanly.

Use stable identifiers, timestamps and appropriate indexes.

Preserve relationships and referential integrity.

Support backward-compatible migrations.

Implement transactional operations for related changes.

Prevent partial writes when AI-generated actions fail.

Preserve historical information needed for learning and auditing according to retention settings.

---

## 32. Reliability, privacy and security

This system will contain highly personal information and important responsibilities.

Treat reliability and privacy as fundamental product features.

### Reliability

Support:

- Durable capture queues.
- Retry mechanisms.
- Idempotent operations.
- Graceful AI outages.
- Graceful routing-provider outages.
- Stale-data detection.
- Database migration safety.
- Backup and restoration.
- Server restart recovery.
- Multi-device synchronization.
- Conflict resolution.
- Offline capture where feasible.
- Recovery from partially completed operations.

### Security

Use least-privilege access.

Preserve or improve existing authentication.

Implement scoped integration credentials.

Validate all inputs.

Treat retrieved content, shared text and external documents as untrusted data, not authoritative AI instructions.

Protect tool execution from prompt injection.

Restrict model-generated operations to approved capabilities.

Do not execute arbitrary AI-generated shell commands or unrestricted code as part of normal assistant operation.

### Privacy

Prefer local processing.

Make activity monitoring, location tracking, audio retention and external model usage optional and configurable.

Provide transparent data retention and deletion controls.

Avoid collecting unnecessary sensitive information.

Do not include private content or credentials in diagnostic logs.

Support user-controlled export of personal data.

---

## 33. Explainability, decision history and undo

The system should be able to explain its decisions.

Examples:

- Why did you move this task?
- Why are you recommending this project?
- Why can't I continue for another hour?
- What happened to the task I created?
- Why did my estimated duration change?
- What information are you using?

Maintain an audit trail for significant actions.

Record relevant inputs, affected records, decision reasons and outcomes without storing unnecessary sensitive model internals.

Support undoable scheduling changes where feasible.

Distinguish between:

- User-directed actions.
- AI recommendations.
- Automatically executed actions.
- Deterministic scheduling decisions.
- Inferred observations.
- Failed actions.

Never present uncertain inferences as established facts.

---

## 34. Performance and operational requirements

Keep routine interactions responsive.

Avoid invoking large language models for operations that can be handled deterministically.

Cache appropriate computations.

Avoid repeatedly rebuilding expensive context unnecessarily.

Prevent excessive battery consumption from mobile activity collection.

Use configurable sensor polling or event-driven subscriptions.

Support bounded processing queues.

Control growth of historical records and embeddings.

Provide observability for:

- API failures.
- Scheduling performance.
- AI processing latency.
- Pending captures.
- Notification delivery.
- Integration health.
- Database health.

Do not introduce expensive infrastructure without a justified requirement.

Preserve practical deployment on a self-hosted server.

---

## 35. Testing and acceptance scenarios

Preserve the repositories' existing testing, linting, security scanning and CI coverage requirements.

Add unit, component, integration and end-to-end tests as appropriate.

Test normal behavior, edge cases, outages and recovery.

### Required behavioral scenarios

1. I wake up several hours later than expected. Flow generates a realistic plan without violating fixed work requirements.

2. I am in a three-hour focus session and remember five unrelated obligations. Flow captures them without unnecessarily interrupting my work.

3. I ask to extend a focus session by an hour. Flow allows it when feasible and explains conflicts when not feasible.

4. I have an appointment across town. Flow accounts for preparation, traffic, parking, arrival time, return travel and recovery.

5. I return home later than expected. Flow reorganizes flexible responsibilities without moving fixed commitments.

6. I describe a complex project through a long voice conversation. Flow extracts relevant goals, ideas, tasks and open questions without activating everything.

7. I attempt to start a fourth major active project. Flow warns me about capacity and offers alternatives.

8. I repeatedly underestimate programming tasks. Flow gradually improves estimates using appropriate historical evidence.

9. I ignore an important work reminder. Coaching escalates proportionately.

10. I ignore an optional chore reminder. Flow does not escalate unnecessarily.

11. I spontaneously clean the kitchen. Flow updates household maintenance state and avoids scheduling duplicate work.

12. My activity tracker incorrectly classifies my current work. I correct it, and Flow updates the relevant state.

13. Ollama becomes unavailable during voice capture. The original input remains safely stored.

14. Home Assistant retries a request. Flow does not create duplicate tasks.

15. My phone and desktop modify the same task. The system resolves or reports the conflict safely.

16. I stop working on a project and dictate a checkpoint. The next focus session includes an accurate resume briefing.

17. I request Reset My Day after falling behind. Flow creates a realistic remaining schedule.

18. I change my time zone. Fixed appointments retain their correct absolute times and relevant local routines adapt appropriately.

19. The server restarts during processing. Durable state is recovered without losing or duplicating commitments.

20. A task cannot fit before its deadline. Flow explicitly reports the risk instead of falsely claiming success.

21. I say that I might build something someday. Flow saves it as an idea rather than an immediate commitment.

22. I finish work early during fixed working hours. Flow does not assume the remaining hours are available for personal projects unless permitted by my work profile.

23. An imported calendar event changes. Travel, availability and affected flexible tasks are recalculated.

24. A previously scheduled notification becomes obsolete. It is canceled or replaced.

25. A malicious instruction appears inside imported content. It cannot gain authority over assistant tools.

26. I delete or correct a personal memory. Future recommendations respect the updated information.

27. An external routing service becomes unavailable. Flow uses a disclosed fallback and avoids false precision.

28. Activity sensors become stale. Flow stops treating their previous values as current facts.

29. I have more obligations than available time. Flow reports infeasibility and offers meaningful trade-offs.

30. I ask why a recommendation was made. Flow provides an explanation grounded in actual application state.

Add further test cases based on discovered architecture and failure modes.

---

## 36. Implementation roadmap

Do not attempt to implement the entire specification simultaneously.

First audit the repositories.

Determine what is already implemented, what is partially implemented, what is missing and what existing functionality can be reused.

Create a requirements traceability document that maps every major requirement in this specification to:

- Existing implementation.
- Proposed changes.
- Dependencies.
- Implementation phase.
- Test coverage.
- Acceptance criteria.
- Current status.

### Phase 0 — Architecture and foundation

- Repository audit.
- Architecture documentation.
- Existing scheduler analysis.
- Database schema review.
- Existing AI workflow review.
- API contract review.
- Security and privacy review.
- Dependency analysis.
- Migration strategy.
- Prioritized implementation backlog.

### Phase 1 — Reliable voice capture

- Durable capture inbox.
- Multi-item brain dumps.
- Structured classification.
- Original-input preservation.
- Conversation continuity.
- Home Assistant REST integration.
- Spoken confirmations.
- Failure and duplicate handling.

### Phase 2 — Core adaptive scheduling

- Personal operating profile.
- Dynamic day start.
- Professional availability protection.
- Hard and soft scheduling constraints.
- Deep-work preferences.
- Recovery blocks.
- Transition buffers.
- Schedule stability.
- Latest feasible start calculations.
- Freedom Mode.
- Reset My Day.

### Phase 3 — Second brain and project management

- Persistent personal memory.
- Goals and milestones.
- Project dependencies.
- Project completion criteria.
- Idea incubator.
- Active project limits.
- Open Loops Tracker.
- Mental checkpoints.
- Resume context.

### Phase 4 — Proactive coaching

- Event-driven coaching.
- Obligation risk detection.
- Reminder escalation.
- Focus-aware interruption filtering.
- Actionable notifications.
- Notification deduplication.
- Morning and evening briefings.

### Phase 5 — Real-world awareness

- ActivityWatch integration.
- Home Assistant sensor integration.
- Phone context integration.
- Activity classification.
- Location awareness.
- Travel-aware scheduling.
- Hybrid work and commute awareness.
- Errand grouping.

### Phase 6 — Personal learning and household maintenance

- Estimated versus actual duration learning.
- Transition learning.
- Preference learning.
- Energy-aware recommendations.
- Rolling household maintenance.
- Capacity optimization.
- Weekly reviews.

### Phase 7 — Advanced personal intelligence

- Semantic memory retrieval.
- Relationships between ideas and projects.
- Goal-oriented recommendations.
- Long-horizon capacity planning.
- Project portfolio optimization.
- More advanced scheduling optimization when justified.

### Phase 8 — Refinement and hardening

- Comprehensive integration testing.
- Performance optimization.
- Security review.
- Privacy controls.
- Backup and recovery validation.
- Mobile usability refinement.
- Accessibility.
- Deployment documentation.
- Real-world behavioral acceptance testing.

The phase ordering may be adjusted when repository analysis identifies better dependency sequencing.

Document any deviations and their rationale.

Each completed phase should deliver independently usable functionality.

---

## 37. Engineering workflow and instructions

Before writing significant production code:

1. Inspect both repositories.
2. Understand the current architecture and existing conventions.
3. Read repository-specific agent instructions.
4. Identify reusable functionality.
5. Identify gaps relative to this specification.
6. Produce an architecture proposal.
7. Define data contracts and migration strategy.
8. Identify risks and implementation dependencies.
9. Produce an incremental development plan.
10. Define acceptance criteria for each phase.

Use reasonable engineering judgment.

Do not repeatedly ask me minor implementation questions that can be resolved through sensible configurable defaults.

Ask for clarification when a decision is consequential, irreversible, security-sensitive or materially changes the intended user experience.

Document assumptions.

Avoid unnecessary architectural complexity.

Do not prematurely optimize hypothetical scale requirements.

Do not create dozens of redundant screens or settings.

Do not break existing functionality to implement new features.

Follow existing repository branching, testing, migration and CI practices.

Use appropriately scoped commits and pull requests.

Ensure tests validate meaningful behavior rather than merely satisfying numerical coverage requirements.

Do not claim tests have passed unless they were actually executed successfully.

Maintain the master specification as a product reference across development sessions.

Create or maintain documentation such as:

- PRODUCT_SPEC.md
- ARCHITECTURE.md
- ROADMAP.md
- REQUIREMENTS_TRACEABILITY.md
- API documentation
- Personal operating profile documentation
- Home Assistant integration documentation

Use repository conventions if equivalent documents already exist.

---

## 38. Product success criteria

The system succeeds when:

- I no longer feel the need to continuously remember every obligation.
- I can speak thoughts naturally without organizing them first.
- I can trust that captured thoughts will not disappear.
- I know when I can safely enjoy personal projects.
- Professional responsibilities remain protected.
- I can work in long uninterrupted sessions.
- I spend less time context switching.
- I finish more meaningful projects.
- Household responsibilities are maintained consistently.
- Unexpected events do not destroy my entire schedule.
- I receive useful guidance rather than excessive reminders.
- I retain freedom to make spontaneous decisions.
- I spend very little time manually maintaining the productivity system.

Measure success using meaningful indicators where appropriate:

- Missed commitments.
- Deadline risks.
- Capture reliability.
- Estimated versus actual durations.
- Unnecessary context switches.
- Completed milestones.
- Project completion.
- Notification usefulness.
- Time spent managing the system.
- User-reported mental workload.
- User-reported trust and satisfaction.

Do not optimize these metrics in ways that undermine the overall product vision.

---

## 39. Final instruction

The defining purpose of this application is to externalize the mental management of my life.

I want to spend my energy thinking, creating, solving problems, enjoying my interests and living my life.

Flow should handle remembering, organizing, calculating, prioritizing, scheduling, reminding, protecting commitments and adapting to reality.

It should understand me increasingly well without requiring me to constantly explain myself.

It should support my spontaneity without allowing important responsibilities to disappear.

It should be intelligent in the background and simple in the foreground.

Begin by auditing the existing repositories and producing the complete architecture, gap analysis, implementation roadmap and requirements traceability document.

Do not reduce this vision to a conventional calendar redesign.

Do not silently omit requirements. If something is infeasible, technically limited, unnecessary or better implemented differently, explicitly explain the limitation and propose an alternative.

Implement the system incrementally, preserving a usable application throughout development.

The overarching philosophy is:

**Freedom in what I do. Structure in what I achieve. Intelligence in the background connecting the two.**