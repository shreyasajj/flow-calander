# ◆ Flow Calendar

A **self-hosted auto-scheduling calendar and task manager**, inspired by [Motion](https://www.usemotion.com/).

Give Flow your tasks (how long they take, when they're due, how important they are), your meetings, and your work hours — and it automatically timeblocks your week for you. Every time anything changes (a task is added, a meeting moves, a deadline slips), the entire schedule is replanned in milliseconds.

![Flow Calendar](docs/screenshot.png)

## Features

- **Auto-scheduling** — tasks are packed into free slots between your meetings, inside your work hours, earliest-deadline-first with priority tie-breaking (ASAP → High → Medium → Low).
- **Dynamic replanning** — the whole schedule is rebuilt on every change and re-synced every few minutes, so the plan always starts from *now*. Miss a block? It just gets rescheduled.
- **Deadline risk detection** — tasks that can't finish before their deadline (or don't fit in the planning horizon at all) are flagged with ⚠ on the calendar and in the task list.
- **Task chunking** — long tasks are split across free slots, never smaller than the "min block size" you set per task.
- **Week calendar** — meetings/events plus auto-scheduled task blocks, current-time indicator, click any empty slot to add an event.
- **Projects** — color-coded, reflected on calendar blocks.
- **Work hours** — per-weekday windows; the scheduler never books outside them.
- **Optional password protection** — set one env var to gate the whole app.
- **Single container, single SQLite file** — trivial to run, backup, and migrate. No external services, no accounts, no telemetry.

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
| `PORT` | `3000` | HTTP port. |
| `DATA_DIR` | `/data` | Where `flow.db` (SQLite) lives. Mounted as a volume. |

**Backup** = copy one file: `docker cp flow-calendar:/data/flow.db ./backup.db` (or back up the `flow-data` volume).

If you expose Flow to the internet, put it behind HTTPS (Caddy, Traefik, nginx, or a Cloudflare Tunnel) and set `APP_PASSWORD`.

## Running without Docker

Requires Node.js 20+.

```bash
npm run install:all   # installs server + web deps
npm run build         # builds the frontend into web/dist
npm start             # serves app + API on :3000
```

For development (hot reload): `npm run dev:server` in one terminal, `npm run dev:web` in another, then open the Vite URL (it proxies `/api` to :3000).

## How the scheduler works

1. Compute free slots for the next *N* days (default 14): work hours minus events minus time that's already passed, on a 15-minute grid.
2. Order open tasks: in-progress first, then ASAP priority, then earliest deadline, then priority, then creation time.
3. Greedily pack each task into the earliest free slots, splitting into chunks no smaller than its min block size.
4. Flag anything that lands past its deadline or doesn't fit at all.

It's deterministic and instant — the same "AI scheduling" behavior Motion is built around, without a subscription.

## API

Everything the UI does goes through a small JSON API (`/api/tasks`, `/api/events`, `/api/projects`, `/api/settings`, `/api/schedule`), so it's easy to script — e.g. create tasks from a shell:

```bash
curl -X POST localhost:3000/api/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"Write report","duration_minutes":120,"priority":"high","deadline_ts":1760000000000}'
```

If `APP_PASSWORD` is set, add `-H 'x-auth-token: <password>'`.

## Tech stack

- **Server**: Node.js + Express + better-sqlite3 (WAL mode)
- **Web**: React 18 + Vite, no UI framework — ~1k lines of hand-rolled dark UI
- **Deploy**: multi-stage Dockerfile, single ~150 MB image
