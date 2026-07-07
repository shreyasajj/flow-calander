# ◆ Flow Calendar

A **self-hosted auto-scheduling calendar and task manager**, inspired by [Motion](https://www.usemotion.com/).

Give Flow your tasks (how long they take, when they're due, how important they are), your meetings, and your work hours — and it automatically timeblocks your week for you. Every time anything changes (a task is added, a meeting moves, a deadline slips), the entire schedule is replanned in milliseconds.

![Flow Calendar](docs/screenshot.png)

## Features

- **Auto-scheduling** — tasks are packed into free slots between your meetings, inside your work hours, earliest-deadline-first with priority tie-breaking (ASAP → High → Medium → Low).
- **Dynamic replanning** — the whole schedule is rebuilt on every change, so the plan always starts from *now*. Miss a block? It just gets rescheduled.
- **Deadline risk detection** — tasks that can't finish before their deadline are flagged with ⚠ on the calendar and in the task list.
- **Task chunking** — long tasks are split across free slots, never smaller than the "min block size" you set per task.
- **📱 Mobile PWA** — fully responsive (1-day view on phones, 3-day on tablets, week on desktop) and installable: open it on your phone and choose *Add to Home Screen*. Bottom nav with a big mic button.
- **🎤 Voice / AI task capture (Ollama)** — tap the mic and say *"I need to finish the pricing deck for the launch sprint by Friday afternoon, it's important, about two hours"*. Your own [Ollama](https://ollama.com) server extracts the title, description, priority, duration, deadline and project/sprint (creating the project if it's new), you confirm, and Flow finds a slot. 100% local — nothing leaves your machines.
- **⇅ Google Calendar / CalDAV import** — subscribe to ICS feed URLs or CalDAV calendars; events sync every 15 minutes and become busy time the scheduler works around (all-day events are shown but don't block your hours). Handles timezones and recurring events.
- **🤝 Buddy scheduling (federation)** — link a friend's Flow instance with a shared secret. When you create a task you can send it to *their* calendar: their instance automatically finds time for it. If it fits, it's booked and you're both notified; if it doesn't fit, **they get notified that you tried, and you get notified that it couldn't be added**.
- **🔔 Notifications** — in-app alerts for buddy activity and scheduling outcomes.
- **Projects** ("sprints") — color-coded, reflected on calendar blocks.
- **Optional password protection** — set one env var to gate the whole app.
- **Single container, single SQLite file** — trivial to run, back up, and migrate. No accounts, no telemetry.

## Self-hosting (Docker, recommended)

```bash
git clone https://github.com/shreyasajj/flow-calander.git
cd flow-calander
docker compose up -d --build
```

Open http://localhost:3000. Done.

Configuration (edit `docker-compose.yml`):

| Env var | Default | Purpose |
|---|---|---|
| `TZ` | UTC | **Set this to your timezone** — work hours and scheduling use the server clock. |
| `APP_PASSWORD` | *(unset)* | If set, the UI and API require this password. |
| `OLLAMA_URL` | `http://localhost:11434` | Ollama server for voice/AI task capture (`http://host.docker.internal:11434` if Ollama runs on the Docker host). Also editable in Settings. |
| `OLLAMA_MODEL` | `llama3.2` | Model to use (`ollama pull llama3.2` first). Also editable in Settings. |
| `PORT` | `3000` | HTTP port. |
| `DATA_DIR` | `/data` | Where `flow.db` (SQLite) lives. Mounted as a volume. |

**Backup** = copy one file: `docker cp flow-calendar:/data/flow.db ./backup.db`.

> **HTTPS matters for phones:** installing the PWA and using the microphone require a secure context. Put Flow behind HTTPS with Caddy, Traefik, nginx + Let's Encrypt, a Cloudflare Tunnel, or Tailscale (`tailscale serve` gives you HTTPS with zero config) — and set `APP_PASSWORD` if it's reachable from the internet.

## Running without Docker

Requires Node.js 20+.

```bash
npm run install:all   # installs server + web deps
npm run build         # builds the frontend into web/dist
npm start             # serves app + API on :3000
```

For development: `npm run dev:server` and `npm run dev:web` in two terminals.

## Setting up each feature

### Voice / AI task capture
1. Install [Ollama](https://ollama.com) and `ollama pull llama3.2` (any capable model works — set it in Settings).
2. In Flow: **Settings → AI task capture**, set the URL/model, **Save**, then *Test connection*.
3. Tap the 🎤 button, speak, review the parsed task, hit *Add & schedule*.

### Google Calendar / CalDAV import
- **Google:** Google Calendar → Settings → *your calendar* → Integrate calendar → copy the **Secret address in iCal format** → Flow Settings → Calendar feeds → add as ICS.
- **Any .ics / webcal:// URL** works the same way (Outlook published calendars, etc.).
- **CalDAV** (Nextcloud, Radicale, Baïkal, Fastmail…): use the calendar's CalDAV URL plus username/password (or app token).

Imported events are read-only busy time; they re-sync every 15 minutes and on demand.

### Buddy scheduling
1. You: **Settings → Buddies** → add your friend with their Flow URL (leave secret empty to generate one).
2. Them: add you on their instance with **your URL** and the **same secret**.
3. Create a task → *Schedule on: [their] calendar* → their instance finds time or both of you get a "couldn't fit" notification. Both instances must be reachable from each other (public HTTPS or a shared tailnet/VPN).

## How the scheduler works

1. Compute free slots for the next *N* days (default 14): work hours minus events minus time that's already passed, on a 15-minute grid.
2. Order open tasks: in-progress first, then ASAP priority, then earliest deadline, then priority, then creation time.
3. Greedily pack each task into the earliest free slots, splitting into chunks no smaller than its min block size.
4. Flag anything that lands past its deadline or doesn't fit at all.

Deterministic and instant — the same "AI scheduling" behavior Motion is built around, without a subscription.

## API

Everything the UI does goes through a small JSON API (`/api/tasks`, `/api/events`, `/api/projects`, `/api/settings`, `/api/schedule`, `/api/sources`, `/api/buddies`, `/api/notifications`, `/api/ai/task`), so it's easy to script:

```bash
curl -X POST localhost:3000/api/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"Write report","duration_minutes":120,"priority":"high","deadline_ts":1760000000000}'

# Natural-language task creation via your Ollama:
curl -X POST localhost:3000/api/ai/task \
  -H 'Content-Type: application/json' \
  -d '{"text":"prep the demo for the sprint review on Thursday, one hour, high priority"}'
```

If `APP_PASSWORD` is set, add `-H 'x-auth-token: <password>'`.

## Tech stack

- **Server**: Node.js + Express + better-sqlite3 (WAL mode); zero-dependency ICS/CalDAV parsing
- **Web**: React 18 + Vite PWA, no UI framework — hand-rolled dark UI
- **AI**: any Ollama model via structured JSON output
- **Deploy**: multi-stage Dockerfile, single image
